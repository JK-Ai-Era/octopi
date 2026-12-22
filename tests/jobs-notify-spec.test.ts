/**
 * JobNotifySpec 形状（唯一形状 = instances）与通知路由解析
 * （arch/notification-endpoints.md §4：选端点实例、配对闸/启用闸、fail-loud）。
 * 过渡形状（单数 instance / 旧 {channel,target} / 'none' 魔法值）已删净
 * （2026-12-17 拍板「不留过渡兼容」）——校验层显式拒，历史任务文件需迁移为 instances。
 */

import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { validateJobDefinition } from '@octopi-agent/engine/harness/activation/jobs/types.js';
import { JobRegistry } from '@octopi-agent/engine/harness/activation/jobs/registry.js';
import { EndpointRegistry } from '@octopi-agent/engine/harness/activation/notifications/registry.js';
import { resolveJobNotifyRoutes } from '@octopi-agent/engine/harness/activation/notifications/resolve-notify.js';

const BASE = {
  id: 'job-a',
  name: 'A',
  enabled: true,
  agentId: 'default',
  model: 'inherit',
  schedule: { cron: '0 9 * * *' },
  session: { mode: 'ephemeral' },
  prompt: 'x',
};

let dir: string;

beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), 'octopi-notify-spec-'));
});

afterEach(() => {
  rmSync(dir, { recursive: true, force: true });
});

describe('JobNotifySpec 形状（validateJobDefinition）', () => {
  it('instances 形状解析（template 透传；id 形状坏在 save 时早失败）', () => {
    const job = validateJobDefinition(
      { ...BASE, notify: { instances: ['endpoint-x'], template: 'full' } },
      { id: 'job-a', now: Date.now() },
    );
    expect(job.notify).toEqual({ instances: ['endpoint-x'], template: 'full' });

    // review #5：id 形状坏在 save 时失败，不等 09:00 点火
    expect(() =>
      validateJobDefinition(
        { ...BASE, notify: { instances: ['../victim'], template: 'brief' } },
        { id: 'job-a', now: Date.now() },
      ),
    ).toThrow(/notify\.instances\[0\]/);
  });

  it('过渡形状一律显式拒（单数 instance / channel / target / none 魔法值）——2026-12-17 删净', () => {
    expect(() =>
      validateJobDefinition({ ...BASE, notify: { instance: 'endpoint-x' } }, { id: 'job-a', now: Date.now() }),
    ).toThrow(/notify\.instance is removed/);
    expect(() =>
      validateJobDefinition({ ...BASE, notify: { channel: 'feishu', target: 'oc_1' } }, { id: 'job-a', now: Date.now() }),
    ).toThrow(/notify\.channel is removed/);
    expect(() =>
      validateJobDefinition({ ...BASE, notify: { target: 'oc_1' } }, { id: 'job-a', now: Date.now() }),
    ).toThrow(/notify\.target is removed/);
    expect(() =>
      validateJobDefinition({ ...BASE, notify: { channel: 'none' } }, { id: 'job-a', now: Date.now() }),
    ).toThrow(/notify\.channel is removed/);
    // 与 instances 共存同样拒（不是互斥协商，是旧键不该存在）
    expect(() =>
      validateJobDefinition(
        { ...BASE, notify: { instances: ['endpoint-a'], channel: 'feishu', template: 'brief' } },
        { id: 'job-a', now: Date.now() },
      ),
    ).toThrow(/notify\.channel is removed/);
    expect(() =>
      validateJobDefinition(
        { ...BASE, notify: { instances: ['endpoint-a'], instance: 'endpoint-b', template: 'brief' } },
        { id: 'job-a', now: Date.now() },
      ),
    ).toThrow(/notify\.instance is removed/);
  });

  it('形状坏的声明显式报错（不静默降级成不通知）——review #4', () => {
    expect(() =>
      validateJobDefinition({ ...BASE, notify: { instances: 42 } }, { id: 'job-a', now: Date.now() }),
    ).toThrow(/notify\.instances must be an array/);
    expect(() =>
      validateJobDefinition(
        { ...BASE, notify: { instances: ['endpoint-ok', '../evil'], template: 'brief' } },
        { id: 'job-a', now: Date.now() },
      ),
    ).toThrow(/notify\.instances\[1\]/);
    expect(() =>
      validateJobDefinition(
        { ...BASE, notify: { instances: ['endpoint-a', 'endpoint-a'], template: 'brief' } },
        { id: 'job-a', now: Date.now() },
      ),
    ).toThrow(/duplicate/);
  });

  it('缺省 = 不通知（序列化只有 template；无 channel:none 魔法值）', () => {
    const none = validateJobDefinition({ ...BASE }, { id: 'job-a', now: Date.now() });
    expect(none.notify).toEqual({ template: 'brief' });
  });
});

describe('resolveJobNotifyRoutes（启用闸 + 配对闸）', () => {
  function registryWith(mutate?: (raw: Record<string, unknown>) => Record<string, unknown>): EndpointRegistry {
    const registry = new EndpointRegistry(
      join(dir, `notifications-${Math.random().toString(36).slice(2)}`),
    );
    const created = registry.create({
      id: 'endpoint-a',
      name: '日报→我',
      channel: 'email-work',
      target: 'me@corp.com',
    });
    if (mutate) {
      registry.update('endpoint-a', (raw) => mutate(raw), created.hash);
    }
    return registry;
  }
  const paired = (raw: Record<string, unknown>) => ({
    ...raw,
    pairing: { state: 'paired', pairedAt: 2000 },
  });

  it('缺省（无 instances）→ 空数组（不通知）', () => {
    const registry = registryWith(paired);
    expect(resolveJobNotifyRoutes(undefined, registry)).toEqual([]);
    expect(resolveJobNotifyRoutes({ template: 'brief' }, registry)).toEqual([]);
    expect(resolveJobNotifyRoutes({ instances: [], template: 'brief' }, registry)).toEqual([]);
  });

  it('instances：启用且已配对 → route 到端点的 channel/target', () => {
    const registry = registryWith(paired);
    expect(resolveJobNotifyRoutes({ instances: ['endpoint-a'], template: 'brief' }, registry)).toEqual([
      { kind: 'route', channel: 'email-work', target: 'me@corp.com' },
    ]);
  });

  it('instances：停用/未配对（含 pending）/不存在/非法 id 均 fail-loud', () => {
    const disabled = registryWith((raw) => ({ ...paired(raw), enabled: false }));
    expect(resolveJobNotifyRoutes({ instances: ['endpoint-a'], template: 'brief' }, disabled)).toEqual([
      { kind: 'error', error: 'endpoint_disabled: endpoint-a' },
    ]);

    const unpaired = registryWith();
    expect(resolveJobNotifyRoutes({ instances: ['endpoint-a'], template: 'brief' }, unpaired)).toEqual([
      { kind: 'error', error: 'endpoint_not_paired: endpoint-a (unpaired)' },
    ]);

    const pending = registryWith((raw) => ({
      ...raw,
      pairing: {
        state: 'pending',
        codeHash: 'h',
        codeSalt: 's',
        expiresAt: 9999999999999,
        attempts: 0,
      },
    }));
    expect(resolveJobNotifyRoutes({ instances: ['endpoint-a'], template: 'brief' }, pending)).toEqual([
      { kind: 'error', error: 'endpoint_not_paired: endpoint-a (pending)' },
    ]);

    const registry = registryWith(paired);
    expect(resolveJobNotifyRoutes({ instances: ['endpoint-missing'], template: 'brief' }, registry)).toEqual([
      { kind: 'error', error: 'endpoint_not_found: endpoint-missing' },
    ]);

    const bad = resolveJobNotifyRoutes({ instances: ['../victim'], template: 'brief' }, registry);
    expect(bad[0]!.kind).toBe('error');
    expect(bad[0]!.kind === 'error' && bad[0]!.error).toMatch(/^endpoint_invalid: \.\.\/victim: /);
  });

  it('peer 端点：开 allowUnattended → route（任务通知=无人值守）；未开 → endpoint_unattended_denied（§3.1 拍板 A）', () => {
    const peerAuto = registryWith((raw) => ({
      ...raw,
      targetMode: 'peer',
      allowUnattended: true,
      pairing: { state: 'unpaired' },
    }));
    expect(resolveJobNotifyRoutes({ instances: ['endpoint-a'], template: 'brief' }, peerAuto)).toEqual([
      { kind: 'route', channel: 'email-work', target: 'me@corp.com' },
    ]);

    const peerManual = registryWith((raw) => ({
      ...raw,
      targetMode: 'peer',
      allowUnattended: false,
      pairing: { state: 'unpaired' },
    }));
    expect(resolveJobNotifyRoutes({ instances: ['endpoint-a'], template: 'brief' }, peerManual)).toEqual([
      {
        kind: 'error',
        error: 'endpoint_unattended_denied: endpoint-a (peer target without allowUnattended)',
      },
    ]);
  });

  it('注册表缺席 → endpoint_registry_unavailable（绝不静默 skip）——review #3', () => {
    expect(resolveJobNotifyRoutes({ instances: ['endpoint-a'], template: 'brief' }, undefined)).toEqual([
      { kind: 'error', error: 'endpoint_registry_unavailable: endpoint-a' },
    ]);
  });

  it('损坏的端点文件 → endpoint_invalid 带 id（可行动诊断）', () => {
    const registry = new EndpointRegistry(join(dir, 'notifications-corrupt'));
    writeFileSync(join(dir, 'notifications-corrupt', 'endpoint-a.json'), '{"name":"', 'utf8');
    const result = resolveJobNotifyRoutes({ instances: ['endpoint-a'], template: 'brief' }, registry);
    expect(result[0]!.kind).toBe('error');
    expect(result[0]!.kind === 'error' && result[0]!.error).toMatch(/^endpoint_invalid: endpoint-a: /);
  });
});

describe('notify.instances 多选（v0.147.4）', () => {
  it('instances 解析往返；多路由独立成败（一坏不吞好）', () => {
    const job = validateJobDefinition(
      { ...BASE, notify: { instances: ['endpoint-a', 'endpoint-b'], template: 'full' } },
      { id: 'job-a', now: Date.now() },
    );
    expect(job.notify).toEqual({ instances: ['endpoint-a', 'endpoint-b'], template: 'full' });

    const registry = new EndpointRegistry(
      join(dir, `notifications-multi-${Math.random().toString(36).slice(2)}`),
    );
    const a = registry.create({
      id: 'endpoint-a',
      name: 'A',
      channel: 'email-work',
      target: 'me@corp.com',
    });
    registry.update(
      'endpoint-a',
      (raw) => ({ ...raw, pairing: { state: 'paired', pairedAt: 1 } }),
      a.hash,
    );
    // 多选：一坏（不存在）一好——坏的 error 不吞掉好的 route（独立成败）
    const results = resolveJobNotifyRoutes(
      { instances: ['endpoint-bad', 'endpoint-a'], template: 'brief' },
      registry,
    );
    expect(results).toHaveLength(2);
    expect(results[0]!.kind).toBe('error');
    expect(results[1]).toEqual({ kind: 'route', channel: 'email-work', target: 'me@corp.com' });
  });
});

describe('create 归属显式入参（multi-tenancy §3 写入面，2026-12-17 落地）', () => {
  it('tenantId/ownerUserId 显式传入即落盘（不再恒 default）；缺省容缺 default', () => {
    const registry = new JobRegistry(join(dir, 'jobs-attr'));
    const withOwner = registry.create({
      id: 'job-x',
      name: 'X',
      agentId: 'default',
      schedule: { cron: '0 9 * * *' },
      prompt: 'p',
      tenantId: 'tenant-x',
      ownerUserId: 'u-1',
    });
    expect(withOwner.job.tenantId).toBe('tenant-x');
    expect(withOwner.job.ownerUserId).toBe('u-1');
    // 缺省容缺 default（ownership 读侧语义）
    const bare = registry.create({
      id: 'job-y',
      name: 'Y',
      agentId: 'default',
      schedule: { cron: '0 9 * * *' },
      prompt: 'p',
    });
    expect(bare.job.tenantId).toBe('default');
    expect(bare.job.ownerUserId).toBe('default');
    // notify 非对象 fail-loud（review L3：不静默降级成不通知）
    expect(() =>
      registry.create({
        id: 'job-z',
        name: 'Z',
        agentId: 'default',
        schedule: { cron: '0 9 * * *' },
        prompt: 'p',
        notify: 'oops' as never,
      }),
    ).toThrow(/notify must be an object/);
  });
});
