import { describe, expect, it } from 'vitest';
import { countRunningByAgent, type RunningCountSession } from './agent-running';

describe('countRunningByAgent（agent 卡片运行中计数）', () => {
  it('按 agent 聚合 running 会话，只返回计数 > 0 的 agent', () => {
    const sessions: RunningCountSession[] = [
      { agentId: 'a', running: true },
      { agentId: 'a', running: true },
      { agentId: 'b', running: true },
      { agentId: 'c', running: false },
    ];
    expect(countRunningByAgent(sessions)).toEqual({ a: 2, b: 1 });
  });

  it('排除委派子会话（spawnBy）——不计数', () => {
    const sessions: RunningCountSession[] = [
      { agentId: 'a', running: true },
      { agentId: 'a', running: true, spawnBy: { parentSessionId: 'p1' } },
    ];
    expect(countRunningByAgent(sessions)).toEqual({ a: 1 });
  });

  it('定时任务执行会话（jobOrigin 结构、无 spawnBy）计入', () => {
    const sessions: RunningCountSession[] = [
      { agentId: 'a', running: true, jobOrigin: { jobId: 'j1' } } as RunningCountSession & { jobOrigin: unknown },
    ];
    expect(countRunningByAgent(sessions)).toEqual({ a: 1 });
  });

  it('running 未标注（undefined）不计数——不知道就不显示', () => {
    expect(countRunningByAgent([{ agentId: 'a' }, { agentId: 'a', running: false }])).toEqual({});
  });

  it('缺 agentId 的投影行不计数', () => {
    expect(countRunningByAgent([{ agentId: '', running: true }])).toEqual({});
  });

  it('空列表返回空映射', () => {
    expect(countRunningByAgent([])).toEqual({});
  });
});
