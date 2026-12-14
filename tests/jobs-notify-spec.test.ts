/**
 * JobNotifySpec 形状（instance 新 / channel+target 旧）与通知路由解析
 * （arch/notification-endpoints.md §4：选端点实例、配对闸/启用闸、无隐式重写、fail-loud）。
 */

import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import {
  isLegacyNotify,
  validateJobDefinition,
} from '@octopi-agent/engine/harness/activation/jobs/types.js';
import { EndpointRegistry } from '@octopi-agent/engine/harness/activation/notifications/registry.js';
import {
  resolveJobNotifyRoute,
  resolveJobNotifyRoutes,
} from '@octopi-agent/engine/harness/activation/notifications/resolve-notify.js';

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
  it('instance 新形状解析（template 透传；id 形状早失败）', () => {
    const job = validateJobDefinition(
      { ...BASE, notify: { instance: 'endpoint-x', template: 'full' } },
      { id: 'job-a', now: Date.now() },
    );
    expect(job.notify).toEqual({ instance: 'endpoint-x', template: 'full' });
    expect(isLegacyNotify(job.notify)).toBe(false);

    // review #5：id 形状坏在 save 时失败，不等 09:00 点火
    expect(() =>
      validateJobDefinition(
        { ...BASE, notify: { instance: '../victim' } },
        { id: 'job-a', now: Date.now() },
      ),
    ).toThrow(/notify\.instance must match/);
  });

  it('instance 与 channel/target 互斥（fail-loud）', () => {
    expect(() =>
      validateJobDefinition(
        { ...BASE, notify: { instance: 'endpoint-x', channel: 'feishu', target: 'oc_1' } },
        { id: 'job-a', now: Date.now() },
      ),
    ).toThrow(/mutually exclusive/);
    expect(() =>
      validateJobDefinition(
        { ...BASE, notify: { instance: 'endpoint-x', channel: 'none' } },
        { id: 'job-a', now: Date.now() },
      ),
    ).toThrow(/mutually exclusive/);
  });

  it('形状坏的声明显式报错（不静默降级成 none）——review #4', () => {
    expect(() =>
      validateJobDefinition({ ...BASE, notify: { instance: '' } }, { id: 'job-a', now: Date.now() }),
    ).toThrow(/notify\.instance must be a non-empty string/);
    expect(() =>
      validateJobDefinition({ ...BASE, notify: { instance: 42 } }, { id: 'job-a', now: Date.now() }),
    ).toThrow(/notify\.instance must be a non-empty string/);
    expect(() =>
      validateJobDefinition({ ...BASE, notify: { target: 'oc_1' } }, { id: 'job-a', now: Date.now() }),
    ).toThrow(/notify\.target requires notify\.channel/);
  });

  it('旧形状 channel/target 只读兼容；缺 target 报错；none 缺省', () => {
    const legacy = validateJobDefinition(
      { ...BASE, notify: { channel: 'feishu', target: 'oc_1' } },
      { id: 'job-a', now: Date.now() },
    );
    expect(legacy.notify).toEqual({ channel: 'feishu', target: 'oc_1', template: 'brief' });
    expect(isLegacyNotify(legacy.notify)).toBe(true);

    expect(() =>
      validateJobDefinition({ ...BASE, notify: { channel: 'feishu' } }, { id: 'job-a', now: Date.now() }),
    ).toThrow(/notify\.target is required/);

    const none = validateJobDefinition({ ...BASE }, { id: 'job-a', now: Date.now() });
    expect(none.notify).toEqual({ channel: 'none', template: 'brief' });
    expect(isLegacyNotify(none.notify)).toBe(false);
    expect(isLegacyNotify(undefined)).toBe(false);
  });
});

describe('resolveJobNotifyRoute（启用闸 + 配对闸 + 兼容）', () => {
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

  it('缺省/none → skip；旧形状 → route（原样兼容）', () => {
    const registry = registryWith(paired);
    expect(resolveJobNotifyRoute(undefined, registry).kind).toBe('skip');
    expect(resolveJobNotifyRoute({ channel: 'none', template: 'brief' }, registry)).toEqual({
      kind: 'skip',
    });
    expect(
      resolveJobNotifyRoute({ channel: 'feishu', target: 'oc_1', template: 'brief' }, registry),
    ).toEqual({ kind: 'route', channel: 'feishu', target: 'oc_1' });
  });

  it('instance 形状：启用且已配对 → route 到端点的 channel/target', () => {
    const registry = registryWith(paired);
    expect(resolveJobNotifyRoute({ instance: 'endpoint-a', template: 'brief' }, registry)).toEqual({
      kind: 'route',
      channel: 'email-work',
      target: 'me@corp.com',
    });
  });

  it('instance 形状：停用/未配对（含 pending）/不存在/非法 id 均 fail-loud', () => {
    const disabled = registryWith((raw) => ({ ...paired(raw), enabled: false }));
    expect(resolveJobNotifyRoute({ instance: 'endpoint-a', template: 'brief' }, disabled)).toEqual({
      kind: 'error',
      error: 'endpoint_disabled: endpoint-a',
    });

    const unpaired = registryWith();
    expect(resolveJobNotifyRoute({ instance: 'endpoint-a', template: 'brief' }, unpaired)).toEqual({
      kind: 'error',
      error: 'endpoint_not_paired: endpoint-a (unpaired)',
    });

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
    expect(
      resolveJobNotifyRoute({ instance: 'endpoint-a', template: 'brief' }, pending),
    ).toEqual({ kind: 'error', error: 'endpoint_not_paired: endpoint-a (pending)' });

    const registry = registryWith(paired);
    expect(
      resolveJobNotifyRoute({ instance: 'endpoint-missing', template: 'brief' }, registry),
    ).toEqual({ kind: 'error', error: 'endpoint_not_found: endpoint-missing' });

    const bad = resolveJobNotifyRoute({ instance: '../victim', template: 'brief' }, registry);
    expect(bad.kind).toBe('error');
    expect(bad.kind === 'error' && bad.error).toMatch(/^endpoint_invalid: \.\.\/victim: /);
  });

  it('注册表缺席 → endpoint_registry_unavailable；旧形状残缺 → error（绝不静默 skip）——review #3', () => {
    expect(
      resolveJobNotifyRoute({ instance: 'endpoint-a', template: 'brief' }, undefined),
    ).toEqual({ kind: 'error', error: 'endpoint_registry_unavailable: endpoint-a' });

    const registry = registryWith(paired);
    expect(
      resolveJobNotifyRoute({ channel: 'feishu', template: 'brief' }, registry),
    ).toEqual({ kind: 'error', error: 'notify_target_missing: feishu' });
  });

  it('损坏的端点文件 → endpoint_invalid 带 id（可行动诊断）', () => {
    const registry = new EndpointRegistry(join(dir, 'notifications-corrupt'));
    writeFileSync(join(dir, 'notifications-corrupt', 'endpoint-a.json'), '{"name":"', 'utf8');
    const result = resolveJobNotifyRoute({ instance: 'endpoint-a', template: 'brief' }, registry);
    expect(result.kind).toBe('error');
    expect(result.kind === 'error' && result.error).toMatch(/^endpoint_invalid: endpoint-a: /);
  });
});

describe('notify.instances 多选（v0.147.4）', () => {
  it('instances 解析往返 + 校验：坏 id / 重复 / 与旧字段互斥均 fail-loud', () => {
    const job = validateJobDefinition(
      { ...BASE, notify: { instances: ['endpoint-a', 'endpoint-b'], template: 'full' } },
      { id: 'job-a', now: Date.now() },
    );
    expect(job.notify).toEqual({ instances: ['endpoint-a', 'endpoint-b'], template: 'full' });
    expect(isLegacyNotify(job.notify)).toBe(false);
    // 坏 id
    expect(() =>
      validateJobDefinition(
        { ...BASE, notify: { instances: ['endpoint-ok', '../evil'], template: 'brief' } },
        { id: 'job-a', now: Date.now() },
      ),
    ).toThrow(/notify\.instances\[1\]/);
    // 重复
    expect(() =>
      validateJobDefinition(
        { ...BASE, notify: { instances: ['endpoint-a', 'endpoint-a'], template: 'brief' } },
        { id: 'job-a', now: Date.now() },
      ),
    ).toThrow(/duplicate/);
    // 互斥
    expect(() =>
      validateJobDefinition(
        {
          ...BASE,
          notify: { instances: ['endpoint-a'], instance: 'endpoint-b', template: 'brief' },
        },
        { id: 'job-a', now: Date.now() },
      ),
    ).toThrow(/mutually exclusive/);
    expect(() =>
      validateJobDefinition(
        { ...BASE, notify: { instances: ['endpoint-a'], channel: 'feishu', target: 'oc', template: 'brief' } },
        { id: 'job-a', now: Date.now() },
      ),
    ).toThrow(/mutually exclusive/);
  });

  it('单数 instance 归一化为单元素数组解析（兼容），多路由独立成败', () => {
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
    // 单数归一
    expect(resolveJobNotifyRoutes({ instance: 'endpoint-a', template: 'brief' }, registry)).toEqual([
      { kind: 'route', channel: 'email-work', target: 'me@corp.com' },
    ]);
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
