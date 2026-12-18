/**
 * 会话打开/切换/刷新加载链回归：
 * - 打开窗口内事件进缓冲，占位缓存不得替换服务端历史（内容加载不全回归）
 * - 快照边界后的事件重放、边界前事件不重复应用
 * - 并发 openSession 最新发起胜出（旧请求迟到不得覆盖当前会话）
 * - live overlay 保留批次内已完成工具（并发工具刷新不丢卡片）
 * - 后台事件不丢历史分页游标（切回后仍可向上翻页）
 */
import { describe, expect, it } from 'vitest';
import { OctopiRuntimeStore } from '@octopi-agent/gateway/web/runtime/store.js';
import type { OctopiClient, MessageRecord } from '@octopi-agent/gateway/web/sdk/client.js';
import type { ToolConversationItem } from '@octopi-agent/gateway/web/conversation/types.js';

type Captured = {
  eventFn?: (sessionId: string | undefined, event: Record<string, unknown>) => void;
  stateFn?: (sessionId: string | undefined, state: string) => void;
};

function makeClient(overrides: Record<string, unknown> = {}): { client: OctopiClient; captured: Captured } {
  const captured: Captured = {};
  const client = {
    on(events: Record<string, unknown>) {
      captured.eventFn = events.onEvent as Captured['eventFn'];
      captured.stateFn = events.onState as Captured['stateFn'];
    },
    connect: () => undefined,
    disconnect: () => undefined,
    updateOptions: () => undefined,
    sendSubscribe: () => undefined,
    getAgents: async () => [],
    getModels: async () => ({ models: [], agents: [] }),
    listSessions: async () => [],
    getSession: async (sessionId: string) => ({
      meta: { id: sessionId, agentId: 'default', status: 'idle', updatedAt: Date.now() },
      messageCount: 0,
      stepCount: 0,
    }),
    getSessionTasks: async () => [],
    getSessionSchedules: async () => [],
    listApprovals: async () => [],
    listQuestions: async () => [],
    listClientToolCalls: async () => [],
    getSessionMessages: async () => ({ messages: [] }),
    getSessionContextLayers: async () => null,
    getAgentContextHealth: async () => null,
    getSessionModel: async () => null,
    ...overrides,
  } as unknown as OctopiClient;
  return { client, captured };
}

const historyMessages = (): MessageRecord[] => [
  { role: 'user', content: 'old question', timestamp: 100 },
  { role: 'assistant', content: 'old answer', timestamp: 200 },
];

describe('openSession 打开窗口与会话切换加载链', () => {
  it('打开窗口内的占位事件不得替换服务端历史（边界前事件已反映在快照中）', async () => {
    let releaseStarted!: () => void;
    const started = new Promise<void>((r) => {
      releaseStarted = r;
    });
    let resolvePage!: (page: unknown) => void;
    const page = new Promise((r) => {
      resolvePage = r;
    });
    const { client, captured } = makeClient({
      getSessionMessages: () => {
        releaseStarted();
        return page;
      },
    });
    const store = new OctopiRuntimeStore(client);
    const opening = store.openSession('s1');
    await started;

    // 打开窗口内到达：timestamp 早于快照边界 snapshotAt=1000 → 已反映在快照里，不再重放
    captured.eventFn?.('s1', {
      type: 'tool.exec.start',
      timestamp: 500,
      data: { toolCallId: 'tc_old', toolName: 'file_read' },
    });
    // 旧实现会把这条事件写进预建空缓存，cacheHasRuntimeActivity=true 后整段历史被替换成 [tool]
    resolvePage({
      messages: historyMessages(),
      snapshotAt: 1000,
      hasMore: false,
    });
    await opening;

    const chat = store.getState().chat;
    expect(chat.conversation.map((i) => i.role)).toEqual(['user', 'assistant']);
    expect(chat.tools).toHaveLength(0);
  });

  it('快照边界之后的事件在提交后重放（窗口内新事件不丢）', async () => {
    let releaseStarted!: () => void;
    const started = new Promise<void>((r) => {
      releaseStarted = r;
    });
    let resolvePage!: (page: unknown) => void;
    const page = new Promise((r) => {
      resolvePage = r;
    });
    const { client, captured } = makeClient({
      getSessionMessages: () => {
        releaseStarted();
        return page;
      },
    });
    const store = new OctopiRuntimeStore(client);
    const opening = store.openSession('s1');
    await started;

    captured.eventFn?.('s1', {
      type: 'tool.exec.start',
      timestamp: 1500, // 晚于快照边界，快照未覆盖
      data: { toolCallId: 'tc_new', toolName: 'file_read' },
    });
    resolvePage({
      messages: historyMessages(),
      snapshotAt: 1000,
      hasMore: false,
    });
    await opening;

    const chat = store.getState().chat;
    expect(chat.conversation.map((i) => i.role)).toEqual(['user', 'assistant', 'tool']);
    const tool = chat.conversation[2] as ToolConversationItem;
    expect(tool.toolCallId).toBe('tc_new');
    expect(tool.status).toBe('running');
    expect(chat.tools).toHaveLength(1);
    expect(chat.runStatus).toBe('tools');
  });

  it('并发 openSession：最新发起胜出，迟到的旧打开不得覆盖当前会话', async () => {
    let releaseAStarted!: () => void;
    const aStarted = new Promise<void>((r) => {
      releaseAStarted = r;
    });
    let resolveA!: (page: unknown) => void;
    const pageA = new Promise((r) => {
      resolveA = r;
    });
    const { client } = makeClient({
      getSessionMessages: (sessionId: string) => {
        if (sessionId === 's-a') {
          releaseAStarted();
          return pageA;
        }
        return Promise.resolve({
          messages: [{ role: 'user', content: 'from b', timestamp: 10 }],
          snapshotAt: 5,
          hasMore: false,
        });
      },
    });
    const store = new OctopiRuntimeStore(client);
    const openA = store.openSession('s-a');
    await aStarted;
    await store.openSession('s-b');
    expect(store.getState().chat.sessionId).toBe('s-b');

    resolveA({
      messages: [{ role: 'user', content: 'from a', timestamp: 1 }],
      snapshotAt: 5,
      hasMore: false,
    });
    await openA;

    const state = store.getState();
    expect(state.chat.sessionId).toBe('s-b');
    expect(state.currentSession?.meta?.id).toBe('s-b');
    expect(state.chat.conversation[0]).toMatchObject({ role: 'user', content: 'from b' });
  });

  it('live overlay 合成批次内已完成工具与仍在执行工具（并发工具刷新不丢卡片）', async () => {
    const { client } = makeClient({
      getSessionMessages: async () => ({
        messages: [
          { role: 'user', content: 'q', timestamp: 100 },
          {
            role: 'assistant',
            content: '',
            timestamp: 110,
            toolCalls: [
              { id: 'c1', name: 'file_read', arguments: {} },
              { id: 'c2', name: 'shell', arguments: {} },
            ],
          },
        ] as MessageRecord[],
        snapshotAt: 500,
        hasMore: false,
        live: {
          status: 'tools',
          streamingContent: '',
          streamingReasoning: '',
          runningTools: [{ toolCallId: 'c2', name: 'shell', startedAt: 120, status: 'running' }],
          completedTools: [
            {
              toolCallId: 'c1',
              name: 'file_read',
              startedAt: 115,
              status: 'success',
              result: 'ok-content',
              purpose: '读文件',
              endedAt: 118,
            },
          ],
        },
      }),
    });
    const store = new OctopiRuntimeStore(client);
    await store.openSession('s1');

    const chat = store.getState().chat;
    const tools = chat.conversation.filter((i) => i.role === 'tool') as ToolConversationItem[];
    expect(tools.map((t) => t.toolCallId)).toEqual(['c1', 'c2']);
    expect(tools[0]).toMatchObject({ status: 'success', result: 'ok-content', purpose: '读文件' });
    expect(tools[1]).toMatchObject({ status: 'running' });
    expect(chat.runStatus).toBe('tools');
  });

  it('后台事件更新缓存后切回：历史分页游标保留，仍可继续向上加载', async () => {
    let s1Page = 0;
    const { client, captured } = makeClient({
      getSessionMessages: async (sessionId: string, opts?: { cursor?: string }) => {
        if (sessionId !== 's1') return { messages: [], snapshotAt: 1, hasMore: false };
        s1Page += 1;
        if (opts?.cursor === 'older') {
          return {
            messages: [{ role: 'user', content: 'oldest', timestamp: 10 }] as MessageRecord[],
            snapshotAt: 1,
            hasMore: false,
          };
        }
        return {
          messages: [{ role: 'user', content: 'latest', timestamp: 100 }] as MessageRecord[],
          nextCursor: 'older',
          hasMore: true,
          snapshotAt: 1,
        };
      },
    });
    const store = new OctopiRuntimeStore(client);
    await store.openSession('s1');
    expect(store.hasMoreHistory()).toBe(true);

    // 切走 → 后台 s1 继续流式（更新缓存）
    await store.openSession('s2');
    captured.eventFn?.('s1', {
      type: 'llm_stream_delta',
      timestamp: 200,
      data: { delta: 'still running' },
    });

    // 切回：使用完整缓存（含运行态）并保留分页游标
    await store.openSession('s1');
    expect(store.hasMoreHistory()).toBe(true);
    const loaded = await store.loadMoreHistory();
    expect(loaded.loaded).toBe(1);
    const contents = store.getState().chat.conversation.map((i) => (i as { content?: string }).content);
    expect(contents[0]).toBe('oldest');
    expect(s1Page).toBeGreaterThanOrEqual(2);
  });
});
