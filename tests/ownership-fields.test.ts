import { describe, expect, it } from 'vitest';

import { validateJobDefinition } from '../packages/engine/src/harness/activation/jobs/types.js';
import { validateEndpointDefinition } from '../packages/engine/src/harness/activation/notifications/types.js';
import { validateChannelDefinition } from '../packages/engine/src/harness/activation/channels/types.js';

/**
 * 归属双字段（tenantId/ownerUserId）跨域一致性钉：
 * 判定本体唯一（activation/ownership.ts），channels/jobs/notifications 三域行为必须同形
 * ——容缺=default、显式带入、非法键拒（防路径形态）。
 */
describe('归属双字段 · 三域同形（单源 ownership.ts）', () => {
  it('jobs：容缺=default；显式带入；非法键进问题清单 fail-loud', () => {
    const minimal = {
      name: '日报',
      agentId: 'main',
      schedule: { every: '30m' },
      prompt: 'p',
    };
    const defaults = validateJobDefinition(minimal, { id: 'job-x', now: 1 });
    expect(defaults.tenantId).toBe('default');
    expect(defaults.ownerUserId).toBe('default');

    const explicit = validateJobDefinition(
      { ...minimal, tenantId: 'acme', ownerUserId: 'alice' },
      { id: 'job-y', now: 1 },
    );
    expect(explicit.tenantId).toBe('acme');
    expect(explicit.ownerUserId).toBe('alice');

    expect(() =>
      validateJobDefinition({ ...minimal, tenantId: '../evil' }, { id: 'job-z', now: 1 }),
    ).toThrow(/tenantId/);
    expect(() =>
      validateJobDefinition({ ...minimal, ownerUserId: 'a/b' }, { id: 'job-w', now: 1 }),
    ).toThrow(/ownerUserId/);
  });

  it('notifications：容缺=default；显式带入；非法键 fail-loud', () => {
    const minimal = { name: '日报→我', channel: 'email-work', target: 'me@qq.com' };
    const defaults = validateEndpointDefinition(minimal, 'endpoint-a', 1);
    expect(defaults.tenantId).toBe('default');
    expect(defaults.ownerUserId).toBe('default');

    const explicit = validateEndpointDefinition(
      { ...minimal, tenantId: 'acme', ownerUserId: 'alice' },
      'endpoint-b',
      1,
    );
    expect(explicit.tenantId).toBe('acme');
    expect(explicit.ownerUserId).toBe('alice');

    expect(() =>
      validateEndpointDefinition({ ...minimal, tenantId: '..' }, 'endpoint-c', 1),
    ).toThrow(/tenantId/);
  });

  it('channels：单源 re-export 后行为不变（容缺/显式/非法与 jobs/notifications 同形）', () => {
    const defaults = validateChannelDefinition(
      { name: 'c1', plugin: 'email', apiKeyRef: '', options: {} },
      { name: 'c1', now: 1 },
    );
    expect(defaults.tenantId).toBe('default');
    expect(defaults.ownerUserId).toBe('default');

    const explicit = validateChannelDefinition(
      { name: 'c2', plugin: 'email', apiKeyRef: '', options: {}, tenantId: 'acme', ownerUserId: 'alice' },
      { name: 'c2', now: 1 },
    );
    expect(explicit.tenantId).toBe('acme');
    expect(explicit.ownerUserId).toBe('alice');

    expect(() =>
      validateChannelDefinition(
        { name: 'c3', plugin: 'email', apiKeyRef: '', options: {}, ownerUserId: 'x y' },
        { name: 'c3', now: 1 },
      ),
    ).toThrow(/ownerUserId/);
    expect(() =>
      validateChannelDefinition(
        { name: 'c4', plugin: 'email', apiKeyRef: '', options: {}, tenantId: '..' },
        { name: 'c4', now: 1 },
      ),
    ).toThrow(/tenantId/);
  });
});
