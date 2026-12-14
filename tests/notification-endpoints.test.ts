/**
 * 通知端点注册表 + 配对授权状态机（arch/notification-endpoints.md §3/§3.1）
 *
 * 覆盖：hash 乐观锁、未知键不丢、updatedAt 回环、id containment、
 * 改目标作废重配、配对码不落盘、过期/锁定/计数语义、锁定期拒发码、
 * 发码失败回滚、fail-loud 目录扫描。
 */

import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { EndpointRegistry } from '@octopi-agent/engine/harness/activation/notifications/registry.js';
import { EndpointService } from '@octopi-agent/engine/harness/activation/notifications/service.js';
import {
  EndpointConflictError,
  EndpointValidationError,
  validateEndpointDefinition,
} from '@octopi-agent/engine/harness/activation/notifications/types.js';

describe('EndpointRegistry — notifications/ 一端点一文件', () => {
  let dir: string;
  let registry: EndpointRegistry;

  beforeEach(() => {
    dir = mkdtempSync(join(tmpdir(), 'octopi-endpoints-'));
    registry = new EndpointRegistry(dir);
  });

  afterEach(() => {
    rmSync(dir, { recursive: true, force: true });
  });

  it('create → load/read round-trip with defaults; pairing starts unpaired', () => {
    const created = registry.create({
      id: 'endpoint-daily',
      name: '日报→我',
      channel: 'email-work',
      target: 'me@corp.com',
    });
    // 职责收敛（v0.147.3）：端点纯投递、无内容模板（template 归 jobs.notify）
    expect(created.endpoint).not.toHaveProperty('template');
    expect(created.endpoint.enabled).toBe(true);
    expect(created.endpoint.pairing).toEqual({ state: 'unpaired' });
    expect(created.raw.id).toBe('endpoint-daily');
    const loaded = registry.load();
    expect(loaded.errors).toEqual([]);
    expect(loaded.records.map((r) => r.endpoint.id)).toEqual(['endpoint-daily']);
    expect(registry.read('endpoint-daily')?.endpoint.name).toBe('日报→我');
  });

  it('存量端点文件的 template 残留键被忽略（兼容：不炸、不复活字段）', () => {
    const created = registry.create({
      id: 'endpoint-legacy',
      name: 'L',
      channel: 'feishu',
      target: 'oc_1',
      template: 'x',
    } as never); // 故意含已废键的敌意夹具：模拟存量文件残留
    expect(created.endpoint).not.toHaveProperty('template');
  });

  it('updatedAt round-trips: reads never fabricate a fresh timestamp', () => {
    let clock = 5000;
    const fixed = new EndpointRegistry(join(dir, 'fixed'), () => clock);
    fixed.create({ id: 'endpoint-a', name: 'A', channel: 'feishu', target: 'oc_1' });
    clock = 9999;
    const readBack = fixed.read('endpoint-a')!;
    expect(readBack.endpoint.updatedAt).toBe(5000);
    const updated = fixed.update('endpoint-a', (r) => ({ ...r, name: 'A2' }));
    expect(updated.endpoint.updatedAt).toBe(9999);
  });

  it('rejects duplicate id, malformed id, and bad declarations without writing files', () => {
    registry.create({ id: 'endpoint-a', name: 'A', channel: 'feishu', target: 'oc_1' });
    expect(() =>
      registry.create({ id: 'endpoint-a', name: 'A2', channel: 'feishu', target: 'oc_1' }),
    ).toThrow(/endpoint_exists/);
    expect(() =>
      registry.create({ id: 'daily', name: 'A', channel: 'feishu', target: 'oc_1' }),
    ).toThrow(EndpointValidationError);
    expect(() =>
      registry.create({ id: 'endpoint-bad', name: '', channel: 'feishu', target: 'oc_1' }),
    ).toThrow(EndpointValidationError);
    expect(existsSync(join(dir, 'endpoint-bad.json'))).toBe(false);
    expect(existsSync(join(dir, 'endpoint-bad2.json'))).toBe(false);
  });

  it('read/update/delete refuse path traversal (containment single source)', () => {
    expect(() => registry.read('../victim')).toThrow(/unsafe file name/);
    expect(() => registry.update('../victim', (r) => r)).toThrow(/unsafe file name/);
    expect(() => registry.delete('../victim')).toThrow(/unsafe file name/);
    expect(() => registry.read('a/b')).toThrow(/unsafe file name/);
  });

  it('update honors the hash optimistic lock and preserves unknown keys', () => {
    const created = registry.create({ id: 'endpoint-a', name: 'A', channel: 'feishu', target: 'oc_1' });
    // 手改文件加未知键
    const raw = JSON.parse(readFileSync(created.path, 'utf8')) as Record<string, unknown>;
    writeFileSync(created.path, `${JSON.stringify({ ...raw, futureField: 42 }, null, 2)}\n`, 'utf8');
    const fresh = registry.read('endpoint-a')!;
    expect(fresh.raw.futureField).toBe(42);
    expect(() =>
      registry.update('endpoint-a', (r) => ({ ...r, name: 'A2' }), 'stale-hash'),
    ).toThrow(EndpointConflictError);
    const updated = registry.update('endpoint-a', (r) => ({ ...r, name: 'A2' }), fresh.hash);
    expect(updated.endpoint.name).toBe('A2');
    expect(updated.raw.futureField).toBe(42);
  });

  it('delete honors the optimistic lock', () => {
    const created = registry.create({ id: 'endpoint-a', name: 'A', channel: 'feishu', target: 'oc_1' });
    expect(() => registry.delete('endpoint-a', 'stale-hash')).toThrow(EndpointConflictError);
    registry.delete('endpoint-a', created.hash);
    expect(registry.read('endpoint-a')).toBeNull();
  });

  it('load() surfaces invalid files without dropping good ones (fail-loud)', () => {
    registry.create({ id: 'endpoint-good', name: 'G', channel: 'feishu', target: 'oc_1' });
    writeFileSync(join(dir, 'endpoint-broken.json'), '{ not json', 'utf8');
    // id 自描述与文件名不符 → fail-loud，不静默改写
    writeFileSync(
      join(dir, 'endpoint-mismatch.json'),
      JSON.stringify({ id: 'ep-other', name: 'M', channel: 'feishu', target: 'oc_1' }),
      'utf8',
    );
    const result = registry.load();
    expect(result.records.map((r) => r.endpoint.id)).toEqual(['endpoint-good']);
    expect(result.errors).toHaveLength(2);
    expect(result.errors[0]?.error).toContain('invalid JSON');
    expect(result.errors[1]?.error).toContain('does not match filename-derived id');
  });

  it('validateEndpointDefinition rejects corrupt pairing shapes', () => {
    expect(() =>
      validateEndpointDefinition(
        { name: 'A', channel: 'c', target: 't', pairing: { state: 'pending', codeHash: 'h', codeSalt: 's', expiresAt: 1, attempts: -1 } },
        'endpoint-x',
        10,
      ),
    ).toThrow(EndpointValidationError);
    expect(() =>
      validateEndpointDefinition(
        { name: 'A', channel: 'c', target: 't', pairing: { state: 'pending', codeHash: 'h', codeSalt: 's', attempts: 0 } },
        'endpoint-x',
        10,
      ),
    ).toThrow(EndpointValidationError);
  });
});

describe('EndpointService — 配对授权状态机', () => {
  let dir: string;
  let registry: EndpointRegistry;
  let sent: Array<{ target: string; code: string }>;
  let clock: number;

  const buildService = (
    options: { pairingTtlMs?: number; maxAttempts?: number; lockDurationMs?: number } = {},
    send?: (endpoint: { target: string }, code: string) => Promise<void>,
  ) =>
    new EndpointService(
      registry,
      send ??
        (async (endpoint, code) => {
          sent.push({ target: endpoint.target, code });
        }),
      { now: () => clock, ...options },
    );

  beforeEach(() => {
    dir = mkdtempSync(join(tmpdir(), 'octopi-endpoints-'));
    registry = new EndpointRegistry(dir);
    sent = [];
    clock = 1_000_000;
  });

  afterEach(() => {
    rmSync(dir, { recursive: true, force: true });
  });

  it('update that changes channel/target voids pairing; other fields keep it', async () => {
    const service = buildService();
    service.create({ id: 'endpoint-a', name: 'A', channel: 'feishu', target: 'oc_1' });
    await service.requestPairing('endpoint-a');
    const paired = service.verifyPairing('endpoint-a', sent[0]!.code);
    expect(paired.endpoint.pairing.state).toBe('paired');

    const kept = service.update('endpoint-a', { name: 'A2' });
    expect(kept.endpoint.pairing.state).toBe('paired');
    const voided = service.update('endpoint-a', { target: 'oc_2' });
    expect(voided.endpoint.pairing).toEqual({ state: 'unpaired' });
  });

  it('service.update honors the optimistic lock', () => {
    const service = buildService();
    service.create({ id: 'endpoint-a', name: 'A', channel: 'feishu', target: 'oc_1' });
    expect(() => service.update('endpoint-a', { name: 'A2' }, 'stale-hash')).toThrow(EndpointConflictError);
  });

  it('requestPairing delivers the code to the target and never persists the plaintext', async () => {
    const service = buildService();
    service.create({ id: 'endpoint-a', name: 'A', channel: 'email-work', target: 'me@corp.com' });
    const issued = await service.requestPairing('endpoint-a');
    expect(sent).toHaveLength(1);
    expect(sent[0]!.target).toBe('me@corp.com');
    expect(sent[0]!.code).toMatch(/^\d{6}$/);
    expect(issued.expiresAt).toBe(clock + 10 * 60_000);
    expect(issued.endpointId).toBe('endpoint-a');
    // 公共投影不含任何配对码材料
    expect(JSON.stringify(issued)).not.toContain('codeHash');
    expect(JSON.stringify(issued)).not.toContain('codeSalt');
    const fileText = readFileSync(join(dir, 'endpoint-a.json'), 'utf8');
    expect(fileText).not.toContain(sent[0]!.code);
    const record = registry.read('endpoint-a')!;
    expect(record.endpoint.pairing.state).toBe('pending');
  });

  it('verifyPairing: correct code pairs; wrong code counts attempts without extending expiry; threshold locks', async () => {
    const service = buildService({ maxAttempts: 2 });
    service.create({ id: 'endpoint-a', name: 'A', channel: 'email-work', target: 'me@corp.com' });
    await service.requestPairing('endpoint-a');
    const code = sent[0]!.code;
    const expiresAt = (registry.read('endpoint-a')!.endpoint.pairing as { expiresAt: number }).expiresAt;

    const wrong = code === '000000' ? '000001' : '000000';
    expect(() => service.verifyPairing('endpoint-a', wrong)).toThrow(/attempts 1\/2/);
    // 失败计数不推进过期时间
    expect((registry.read('endpoint-a')!.endpoint.pairing as { expiresAt: number }).expiresAt).toBe(expiresAt);
    expect(() => service.verifyPairing('endpoint-a', wrong)).toThrow(/attempts 2\/2/);
    // 已达阈值 → 锁定，正确码也不放行
    expect(() => service.verifyPairing('endpoint-a', code)).toThrow(/locked/);
  });

  it('lock cooldown refuses re-issue; lock expiry lifts it', async () => {
    const service = buildService({ maxAttempts: 1, lockDurationMs: 15 * 60_000 });
    service.create({ id: 'endpoint-a', name: 'A', channel: 'email-work', target: 'me@corp.com' });
    await service.requestPairing('endpoint-a');
    const wrong = sent[0]!.code === '000000' ? '000001' : '000000';
    expect(() => service.verifyPairing('endpoint-a', wrong)).toThrow(/attempts 1\/1/);
    // 锁定期内：重发码被拒（堵"重发重置计数"绕锁）
    await expect(service.requestPairing('endpoint-a')).rejects.toThrow(/locked/);
    // 锁过期后：可重新发码并完成配对
    clock += 15 * 60_000 + 1;
    await service.requestPairing('endpoint-a');
    expect(service.verifyPairing('endpoint-a', sent[1]!.code).endpoint.pairing.state).toBe('paired');
  });

  it('verifyPairing: correct code first try → paired', async () => {
    const service = buildService();
    service.create({ id: 'endpoint-a', name: 'A', channel: 'email-work', target: 'me@corp.com' });
    await service.requestPairing('endpoint-a');
    const result = service.verifyPairing('endpoint-a', sent[0]!.code);
    expect(result.endpoint.pairing.state).toBe('paired');
    expect(() => service.verifyPairing('endpoint-a', sent[0]!.code)).toThrow(/not_pending/);
  });

  it('expired codes are refused and re-issue replaces the code', async () => {
    const service = buildService({ pairingTtlMs: 60_000 });
    service.create({ id: 'endpoint-a', name: 'A', channel: 'email-work', target: 'me@corp.com' });
    await service.requestPairing('endpoint-a');
    const oldCode = sent[0]!.code;
    clock += 60_001;
    expect(() => service.verifyPairing('endpoint-a', oldCode)).toThrow(/expired/);
    await service.requestPairing('endpoint-a');
    expect(sent[1]!.code).not.toBe(oldCode);
    expect(service.verifyPairing('endpoint-a', sent[1]!.code).endpoint.pairing.state).toBe('paired');
  });

  it('send failure rolls pairing back to unpaired and says so', async () => {
    const service = buildService({}, async () => {
      throw new Error('smtp down');
    });
    service.create({ id: 'endpoint-a', name: 'A', channel: 'email-work', target: 'me@corp.com' });
    await expect(service.requestPairing('endpoint-a')).rejects.toThrow(/not delivered.*rolled back/s);
    expect(registry.read('endpoint-a')!.endpoint.pairing).toEqual({ state: 'unpaired' });
  });

  it('verifyPairing on a non-pending endpoint fails loud', () => {
    const service = buildService();
    service.create({ id: 'endpoint-a', name: 'A', channel: 'email-work', target: 'me@corp.com' });
    expect(() => service.verifyPairing('endpoint-a', '123456')).toThrow(/not_pending/);
  });
});
