// @vitest-environment jsdom
/**
 * SessionCorpusMenu 自动加载：chip 的计数必须在挂载（页面打开/刷新）与会话建立时
 * 就拉取，不能等到用户点开弹层才加载（否则首屏恒显示 0）。
 */
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { render, screen, cleanup, waitFor } from '@testing-library/react';
import { SessionCorpusMenu } from './SessionCorpusMenu';

const mocks = vi.hoisted(() => ({
  listKnowledgeProjects: vi.fn(),
  getKnowledgeSessionVisibility: vi.fn(),
}));

vi.mock('@octopi-agent/gateway/web/sdk/client', () => ({
  OctopiClient: class {
    listKnowledgeProjects = mocks.listKnowledgeProjects;
    getKnowledgeSessionVisibility = mocks.getKnowledgeSessionVisibility;
  },
}));

describe('SessionCorpusMenu 自动加载', () => {
  beforeEach(() => {
    mocks.listKnowledgeProjects.mockResolvedValue([
      {
        projectKey: 'p1',
        displayName: 'P1',
        sourceCount: 2,
        assignedAgentIds: ['agent1'],
      },
    ]);
    mocks.getKnowledgeSessionVisibility.mockResolvedValue([]);
  });

  afterEach(() => {
    cleanup();
    vi.clearAllMocks();
  });

  it('挂载即加载：无需点击，chip 显示真实项目数', async () => {
    render(<SessionCorpusMenu agentId="agent1" sessionId="s1" />);

    await waitFor(() =>
      expect(screen.getByRole('button').textContent).toMatch(/(语料|Corpus) 1/),
    );
    expect(mocks.listKnowledgeProjects).toHaveBeenCalledWith('agent1');
    expect(mocks.getKnowledgeSessionVisibility).toHaveBeenCalledWith('agent1', 's1');
  });

  it('sessionId 延迟建立后自动加载', async () => {
    const { rerender } = render(<SessionCorpusMenu agentId="agent1" sessionId={null} />);
    expect(mocks.listKnowledgeProjects).not.toHaveBeenCalled();

    rerender(<SessionCorpusMenu agentId="agent1" sessionId="s2" />);

    await waitFor(() =>
      expect(screen.getByRole('button').textContent).toMatch(/(语料|Corpus) 1/),
    );
    expect(mocks.getKnowledgeSessionVisibility).toHaveBeenCalledWith('agent1', 's2');
  });
});
