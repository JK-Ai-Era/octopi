import { describe, it, expect } from 'vitest';
import { mergeTimelineNodes, type TimelineNode } from './conversation-timeline';

const node = (id: string, at: number): TimelineNode => ({ id, at, node: id });

describe('mergeTimelineNodes', () => {
  it('会话条目即使时间戳乱序也保持数组顺序（截图时序回归）', () => {
    // final 的 createdAt 被客户端时钟写得比工具条目早：不得把 final 排到执行过程前面
    const conversation = [
      node('step-1', 100),
      node('tool-1', 200),
      node('final', 50),
      node('tool-2', 300),
    ];
    const merged = mergeTimelineNodes(conversation, []);
    expect(merged.map((n) => n.id)).toEqual(['step-1', 'tool-1', 'final', 'tool-2']);
  });

  it('辅助节点按时间插入，会话条目顺序不变', () => {
    const conversation = [node('a', 100), node('b', 300), node('c', 500)];
    const aux = [node('err', 400), node('approval', 50), node('question', 600)];
    const merged = mergeTimelineNodes(conversation, aux);
    expect(merged.map((n) => n.id)).toEqual(['approval', 'a', 'b', 'err', 'c', 'question']);
  });

  it('相同时间戳：辅助节点排在会话节点之前，同组内保持稳定顺序', () => {
    const conversation = [node('a', 100), node('b', 200)];
    const aux = [node('x', 100), node('y', 100)];
    const merged = mergeTimelineNodes(conversation, aux);
    expect(merged.map((n) => n.id)).toEqual(['x', 'y', 'a', 'b']);
  });

  it('非有限时间戳不破坏会话顺序', () => {
    const conversation = [node('a', 100), node('b', Number.NaN), node('c', 300)];
    const merged = mergeTimelineNodes(conversation, [node('x', 200)]);
    expect(merged.map((n) => n.id)).toEqual(['a', 'x', 'b', 'c']);
  });
});
