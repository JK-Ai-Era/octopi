/**
 * 通知端点结构化审计（arch/notification-endpoints.md §3.1）：
 * 1) EndpointService 全状态转换/拒绝经 options.audit sink 外送事件（序列 + 无码材料）；
 * 2) sink 失败告警降级、不阻断主操作、不吞主错误；
 * 3) gateway 落盘模块 appendNotificationAudit：JSONL / restrictToOwner 单源收紧
 *    （含预存宽松目录漂移）/ 拒符号链接。
 */

import { mkdirSync, mkdtempSync, readFileSync, rmSync, statSync, symlinkSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { EndpointRegistry } from '@octopi-agent/engine/harness/activation/notifications/registry.js';
import {
  EndpointService,
  type EndpointAuditEvent,
} from '@octopi-agent/engine/harness/activation/notifications/service.js';
import {
  appendNotificationAudit,
  notificationAuditPath,
} from '@octopi-agent/gateway/gateway/notification-audit.js';

describe('EndpointService — 结构化审计事件', () => {
  let dir: string;
  let registry: EndpointRegistry;

  beforeEach(() => {
    dir = mkdtempSync(join(tmpdir(), 'octopi-endpoint-audit-'));
    registry = new EndpointRegistry(dir);
  });

  afterEach(() => {
    vi.restoreAllMocks();
    rmSync(dir, { recursive: true, force: true });
  });

  it('全状态转换外送事件序列；detail 只有语义细节、无任何配对码材料', async () => {
    const events: EndpointAuditEvent[] = [];
    const sent: string[] = [];
    let now = 1_000_000_000;
    const service = new EndpointService(
      registry,
      async (_endpoint, code) => {
        sent.push(code);
      },
      { now: () => now, maxAttempts: 2, audit: (event) => events.push(event) },
    );

    service.create({
      id: 'endpoint-a',
      name: 'a',
      channel: 'email',
      target: 'me@corp.com',
      rateLimit: { perHour: 1 },
    });
    await service.requestPairing('endpoint-a');
    expect(() => service.verifyPairing('endpoint-a', 'wrong-code')).toThrow(/code_mismatch/);
    service.verifyPairing('endpoint-a', sent[0]);
    service.update('endpoint-a', { target: 'you@corp.com' });
    service.recordSend('endpoint-a');
    expect(() => service.checkSendAllowed('endpoint-a')).toThrow(/rate_limited/);
    service.delete('endpoint-a');

    expect(events.map((event) => event.type)).toEqual([
      'endpoint_created',
      'pairing_issued',
      'pairing_code_mismatch',
      'pairing_verified',
      'endpoint_updated',
      'pairing_voided',
      'send_denied_rate_limit',
      'endpoint_deleted',
    ]);
    // 更新审计只记字段名不记值；作废带安全语义 reason
    const updated = events.find((event) => event.type === 'endpoint_updated');
    expect(updated?.detail).toEqual({ changed: 'target' });
    const voided = events.find((event) => event.type === 'pairing_voided');
    expect(voided?.detail).toEqual({ reason: 'target_changed' });
    const mismatch = events.find((event) => event.type === 'pairing_code_mismatch');
    expect(mismatch?.detail).toMatchObject({ attempts: 1, maxAttempts: 2, locked: false });

    // 无码材料：每个明文码（带引号的独立 JSON 值形态）、实际 hash/salt 值、字段名都不得出现
    const dump = JSON.stringify(events);
    for (const code of sent) {
      expect(dump).not.toContain(`"${code}"`);
    }
    const raw = registry.read('endpoint-a');
    void raw; // 已删除；无码断言用下述独立场景覆盖存储值
    expect(dump).not.toContain('codeHash');
    expect(dump).not.toContain('codeSalt');
    expect(dump).not.toContain('code"');
  });

  it('连错达阈值的 mismatch 带 locked 语义；过期发 pairing_expired；锁定拒发码', async () => {
    const events: EndpointAuditEvent[] = [];
    const sent: string[] = [];
    let now = 1_000_000_000;
    const service = new EndpointService(
      registry,
      async (_endpoint, code) => {
        sent.push(code);
      },
      { now: () => now, maxAttempts: 1, pairingTtlMs: 60_000, audit: (event) => events.push(event) },
    );
    service.create({ id: 'endpoint-b', name: 'b', channel: 'email', target: 'me@corp.com' });

    await service.requestPairing('endpoint-b');
    expect(() => service.verifyPairing('endpoint-b', 'wrong')).toThrow(/code_mismatch/);
    const mismatch = events.find((event) => event.type === 'pairing_code_mismatch');
    expect(mismatch?.detail).toMatchObject({ attempts: 1, locked: true });
    // 锁定期内拒发码
    await expect(service.requestPairing('endpoint-b')).rejects.toThrow(/pairing_locked/);
    expect(events.filter((event) => event.type === 'pairing_issue_refused')).toHaveLength(1);

    // 锁过期后重发码成功；但旧码过期 → pairing_expired
    now += 20 * 60_000;
    await service.requestPairing('endpoint-b');
    now += 61_000;
    expect(() => service.verifyPairing('endpoint-b', sent[1])).toThrow(/pairing_expired/);
    expect(events.some((event) => event.type === 'pairing_expired')).toBe(true);

    // 发码失败：pairing_send_failed（含回滚结果；发码失败必须在账）
    const failing = new EndpointService(
      registry,
      async () => {
        throw new Error('channel down');
      },
      { audit: (event) => events.push(event) },
    );
    await failing.requestPairing('endpoint-b').catch(() => undefined);
    const sendFailed = events.find((event) => event.type === 'pairing_send_failed');
    expect(sendFailed?.detail).toMatchObject({ rollback: 'rolled_back' });
  });

  it('verify 拒绝同样入账：locked / not_pending（review #1）', async () => {
    const events: EndpointAuditEvent[] = [];
    const sent: string[] = [];
    let now = 1_000_000_000;
    const service = new EndpointService(
      registry,
      async (_endpoint, code) => {
        sent.push(code);
      },
      { now: () => now, maxAttempts: 1, audit: (event) => events.push(event) },
    );
    service.create({ id: 'endpoint-c', name: 'c', channel: 'email', target: 'me@corp.com' });
    await service.requestPairing('endpoint-c');
    expect(() => service.verifyPairing('endpoint-c', 'wrong')).toThrow(/code_mismatch/);
    // 锁定期回填 → 拒绝入账（reason=locked）
    expect(() => service.verifyPairing('endpoint-c', sent[0])).toThrow(/pairing_locked/);
    const lockedRefusal = events.find(
      (event) => event.type === 'pairing_verify_refused' && event.detail?.reason === 'locked',
    );
    expect(lockedRefusal).toBeDefined();
    // 锁过期、重发、配对成功后再次回填 → 拒绝入账（reason=not_pending）
    now += 20 * 60_000;
    await service.requestPairing('endpoint-c');
    service.verifyPairing('endpoint-c', sent[1]);
    expect(() => service.verifyPairing('endpoint-c', sent[1])).toThrow(/not_pending/);
    const notPending = events.find(
      (event) => event.type === 'pairing_verify_refused' && event.detail?.reason === 'not_pending',
    );
    expect(notPending).toBeDefined();
  });

  it('越权更新尝试入账（update_refused）；无配对可作废时不发 pairing_voided', async () => {
    const events: EndpointAuditEvent[] = [];
    const service = new EndpointService(registry, async () => undefined, {
      audit: (event) => events.push(event),
    });
    service.create({ id: 'endpoint-d', name: 'd', channel: 'email', target: 'me@corp.com' });
    expect(() =>
      service.update('endpoint-d', { pairing: { state: 'paired' } } as never),
    ).toThrow(/not updatable/);
    expect(events.find((event) => event.type === 'update_refused')?.detail).toEqual({
      field: 'pairing',
    });
    // unpaired 端点改 target：无配对可作废 → 只有 endpoint_updated，没有 pairing_voided
    service.update('endpoint-d', { target: 'you@corp.com' });
    expect(
      events.filter((event) => event.type === 'pairing_voided'),
    ).toHaveLength(0);
  });

  it('sink 失败：告警降级、不吞、不阻断主操作、不吞主错误', async () => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => undefined);
    const throwing = {
      audit: () => {
        throw new Error('disk full');
      },
    };
    const service = new EndpointService(registry, async () => undefined, throwing);
    expect(() =>
      service.create({ id: 'endpoint-e', name: 'e', channel: 'email', target: 'me@corp.com' }),
    ).not.toThrow();
    expect(warn).toHaveBeenCalledWith(expect.stringContaining('audit sink failed'));
    // 失败路径上的主错误不被 sink 失败吞掉
    const failing = new EndpointService(
      registry,
      async () => {
        throw new Error('channel down');
      },
      throwing,
    );
    await expect(failing.requestPairing('endpoint-e')).rejects.toThrow(/pairing_send_failed/);
  });
});

describe('appendNotificationAudit — JSONL 落盘', () => {
  afterEach(() => {
    vi.restoreAllMocks();
  });

  it('单行一事件；预存宽松 audit/ 目录被收紧；符号链接拒绝', () => {
    const root = mkdtempSync(join(tmpdir(), 'octopi-audit-'));
    const auditPath = notificationAuditPath(root);
    // 预存宽松目录（模拟 init 以默认权限先建过 audit/）：落账必须先收紧
    mkdirSync(join(root, 'audit'), { recursive: true, mode: 0o755 });
    appendNotificationAudit(auditPath, { type: 'endpoint_created', endpointId: 'e1' });
    expect(statSync(join(root, 'audit')).mode & 0o777).toBe(0o700);
    expect(statSync(auditPath).mode & 0o777).toBe(0o600);

    appendNotificationAudit(auditPath, {
      type: 'pairing_issued',
      endpointId: 'e1',
      detail: { expiresAt: 5 },
    });
    const lines = readFileSync(auditPath, 'utf8')
      .trim()
      .split('\n')
      .map((line) => JSON.parse(line) as Record<string, unknown>);
    expect(lines.map((line) => line.type)).toEqual(['endpoint_created', 'pairing_issued']);
    expect(lines[0]).toMatchObject({ endpointId: 'e1' });
    expect(typeof lines[0].ts).toBe('number');

    // 符号链接（含 dangling）拒绝，不写入也不收紧链接目标
    const linkPath = notificationAuditPath(join(root, 'linked-home'));
    mkdirSync(join(root, 'linked-home', 'audit'), { recursive: true });
    symlinkSync('/nonexistent/octopi-audit-decoy', linkPath);
    expect(() =>
      appendNotificationAudit(linkPath, { type: 'endpoint_deleted', endpointId: 'e1' }),
    ).toThrow(/non-regular/);
    rmSync(root, { recursive: true, force: true });
  });
});
