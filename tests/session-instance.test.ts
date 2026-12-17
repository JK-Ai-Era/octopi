/**
 * 会话实例分配（session-instance.ts）——「对话键 ≠ 会话实例 id」规则
 *
 * 契约（2026-12-17 删除卡死事故的根治面）：
 * - 同键活实例 → 续聊编号最大的活实例
 * - 键未封存 → 首实例保持键原名（可读性）
 * - 键已封存/删除中 → 递增改号（sealed id 永不复用）
 * - 显式 id 不改号：已封存/删除中一律拒绝
 */
import { describe, expect, test } from 'vitest';
import {
  allocateDerivedSessionId,
  isDerivedInstanceId,
  resolveExplicitSessionId,
  type SessionInstanceLookup,
} from '@octopi-agent/gateway/gateway/session-instance.js';

function fakeLookup(opts: {
  live?: string[];
  sealed?: string[];
  deleting?: string[];
}): SessionInstanceLookup {
  const live = new Set(opts.live ?? []);
  const sealed = new Set(opts.sealed ?? []);
  const deleting = new Set(opts.deleting ?? []);
  return {
    isLive: async (id) => live.has(id),
    isSealed: async (id) => sealed.has(id),
    isDeleting: (id) => deleting.has(id),
  };
}

describe('allocateDerivedSessionId', () => {
  test('全新键 → 键原名（首实例保持可读 id）', async () => {
    expect(await allocateDerivedSessionId('a:peer', fakeLookup({}))).toBe('a:peer');
  });

  test('键已封存 → 改号 #2；#2 也封存 → #3（sealed id 永不复用）', async () => {
    const sealedBoth = fakeLookup({ sealed: ['a:peer', 'a:peer#2'] });
    expect(await allocateDerivedSessionId('a:peer', sealedBoth)).toBe('a:peer#3');
  });

  test('同键有活实例 → 续聊活实例（取编号最大者），不新开号', async () => {
    const lookup = fakeLookup({ live: ['a:peer#2', 'a:peer#3'], sealed: ['a:peer'] });
    expect(await allocateDerivedSessionId('a:peer', lookup)).toBe('a:peer#3');
  });

  test('删除中的实例不续聊、不新占（OP-WEB-3 互斥）——绕开改号', async () => {
    const lookup = fakeLookup({ deleting: ['a:peer'], sealed: ['a:peer'] });
    expect(await allocateDerivedSessionId('a:peer', lookup)).toBe('a:peer#2');
  });

  test('显式 id：活/未用 = ok；封存 = deleted；删除中 = deleting', async () => {
    const lookup = fakeLookup({ live: ['live-1'], sealed: ['gone-1'], deleting: ['del-1'] });
    expect(await resolveExplicitSessionId('live-1', lookup)).toBe('ok');
    expect(await resolveExplicitSessionId('fresh-1', lookup)).toBe('ok');
    expect(await resolveExplicitSessionId('gone-1', lookup)).toBe('deleted');
    expect(await resolveExplicitSessionId('del-1', lookup)).toBe('deleting');
  });

  test('派生后缀命名空间保留：`#N` 结尾为派生实例形态，显式 id 不得占用', () => {
    expect(isDerivedInstanceId('a:peer#2')).toBe(true);
    expect(isDerivedInstanceId('a:peer#13')).toBe(true);
    expect(isDerivedInstanceId('a:peer')).toBe(false);
    expect(isDerivedInstanceId('a#b')).toBe(false);
    expect(isDerivedInstanceId('x#2y')).toBe(false);
  });
});
