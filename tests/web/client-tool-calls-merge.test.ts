/**
 * mergeClientToolCalls 单调合并（终态优先）— openSession 竞态窗口回归锚。
 *
 * 背景（2026-12-03）：openSession 的 listClientToolCalls 拉取与 live 事件各有
 * 陈旧窗口，整表替换会让后写覆盖先写——切回会话时 pending/resolved 事件落在
 * 窗口内就丢卡片（文件卡/输入卡不出现，直到下次重开）。
 */
import { describe, it, expect } from 'vitest';
import {
  mergeClientToolCalls,
  pickClientToolCall,
} from '@octopi-agent/gateway/web/runtime/store.js';
import type { ClientToolCallDto } from '@octopi-agent/gateway/web/sdk/client.js';

function call(id: string, state: 'pending' | 'succeeded' | 'failed'): ClientToolCallDto {
  return { id, name: 'send_file', sessionId: 's1', state } as unknown as ClientToolCallDto;
}

describe('mergeClientToolCalls', () => {
  it('fetched 补齐 live 缺失的 call', () => {
    const merged = mergeClientToolCalls([call('a', 'pending')], [call('b', 'succeeded')]);
    expect(merged.map((c) => c.id)).toEqual(['a', 'b']);
  });

  it('live 的终态不被陈旧 pending 快照回退', () => {
    const merged = mergeClientToolCalls(
      [call('a', 'succeeded')],
      [call('a', 'pending')],
    );
    expect(merged).toHaveLength(1);
    expect(merged[0]!.state).toBe('succeeded');
  });

  it('fetched 的终态推进 live 的 pending', () => {
    const merged = mergeClientToolCalls([call('a', 'pending')], [call('a', 'failed')]);
    expect(merged[0]!.state).toBe('failed');
  });

  it('双 pending 取 fetched（更晚的持久化视角）', () => {
    const stale = { ...call('a', 'pending'), ttlAt: 1 } as ClientToolCallDto;
    const fresh = { ...call('a', 'pending'), ttlAt: 2 } as ClientToolCallDto;
    const merged = mergeClientToolCalls([stale], [fresh]);
    expect(merged[0]).toBe(fresh);
  });

  it('超过 200 条按 live 入口同口径截尾', () => {
    const live = Array.from({ length: 150 }, (_, i) => call(`l${i}`, 'succeeded'));
    const fetched = Array.from({ length: 100 }, (_, i) => call(`f${i}`, 'succeeded'));
    const merged = mergeClientToolCalls(live, fetched);
    expect(merged).toHaveLength(200);
    // 截掉的是最旧的 live 尾部之后的头部
    expect(merged[0]!.id).toBe('l50');
    expect(merged[199]!.id).toBe('f99');
  });
});

describe('pickClientToolCall（终态单调规则唯一实现）', () => {
  it('迟到 pending 不回退终态', () => {
    const terminal = call('a', 'succeeded');
    expect(pickClientToolCall(terminal, call('a', 'pending'))).toBe(terminal);
  });

  it('终态推进 pending / 后到终态覆盖', () => {
    expect(pickClientToolCall(call('a', 'pending'), call('a', 'failed'))?.state).toBe('failed');
    expect(pickClientToolCall(call('a', 'succeeded'), call('a', 'failed'))?.state).toBe('failed');
  });

  it('无既有条目取 incoming', () => {
    const incoming = call('a', 'pending');
    expect(pickClientToolCall(undefined, incoming)).toBe(incoming);
  });
});
