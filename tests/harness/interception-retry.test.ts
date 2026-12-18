/**
 * stream-guard 拦截续跑（interceptionRetry）— 回灌撤销后的自愈缝验收
 *
 * 背景：v2 语义下被拦伪块不再回灌正文（伪造模型原文 + 同形模仿污染 + run 静默断），
 * 拦截记录走结构化留痕（response.intercepted → 消息 metadata），纠错提示由
 * reliability 组装回传，让 run 自愈续跑；限次耗尽显式停止（绝不静默 completed）。
 *
 * 测试目标：
 * 1. 零调用拦截轮 → 纠错提示经 followUp 续跑，模型下一轮正常收官（任务不断）
 * 2. 污染持续、限次耗尽 → 显式停机（run_guard_stopped，可见）
 * 3. 混合轮（真调用 + 拦截）→ 提示直推上下文、计数清零、不停机
 * 4. maxAttempts=0（think executor 等子 run）→ 不接管，自然收尾
 */

import { describe, it, expect } from 'vitest';
import { makeTokenUsage } from '@octopi-agent/core/types/step.js';
import { Agent } from '@octopi-agent/engine/harness/run/agent/agent.js';
import { runAgentWithReliability } from '@octopi-agent/engine/harness/run/reliability/run-agent.js';
import type { ReliabilityHarness } from '@octopi-agent/engine/harness/run/reliability/run-agent.js';
import type { HarnessLoopEvent } from '@octopi-agent/engine/harness/run/reliability/harness-events.js';
import type { ModelProvider, LLMRequest, LLMResponse, LLMStreamChunk, InterceptedToolCall } from '@octopi-agent/core/interfaces/model-provider.js';

/** 拦截记录样本（碎片形态 name，模拟网关抽取器撕裂产物） */
const FRAGMENT: InterceptedToolCall = {
  reasons: ['unregistered-name', 'malformed-name'],
  name: 'na}me',
  argumentsJson: '{"new_text": "hello"}',
};

/**
 * 顺序 Provider：responses 依序消费（末条重复）。
 * done chunk 透传 intercepted（v2 契约）；空流 + 有拦截时 call-model 不会
 * 走 empty_stream fallback（拦截续跑归 reliability）。
 */
function createSequentialProvider(responses: LLMResponse[]): ModelProvider & { calls: LLMRequest[] } {
  let callIndex = 0;
  const calls: LLMRequest[] = [];
  return {
    name: 'test', defaultModel: 'test',
    calls,
    getModelInfo: () => null,
    getModelInfos: () => [],
    async chat(_request: LLMRequest): Promise<LLMResponse> {
      return responses[Math.min(callIndex++, responses.length - 1)];
    },
    async *stream(_request: LLMRequest): AsyncGenerator<LLMStreamChunk> {
      calls.push(_request);
      const r = responses[Math.min(callIndex++, responses.length - 1)];
      if (r.toolCalls?.length) {
        for (let i = 0; i < r.toolCalls.length; i++) {
          yield { type: 'tool_call', toolCall: { id: r.toolCalls[i].id, name: r.toolCalls[i].name, arguments: JSON.stringify(r.toolCalls[i].arguments), index: i } };
        }
      }
      if (r.content) yield { type: 'content', content: r.content };
      yield {
        type: 'done',
        usage: r.usage,
        finishReason: r.finishReason,
        ...(r.intercepted?.length ? { intercepted: r.intercepted } : {}),
      };
    },
    async isAvailable() { return true; },
  };
}

function createAgentTools(): import('@octopi-agent/core/loop/types.js').AgentTool[] {
  return [{
    name: 'shell',
    description: 'Run command',
    parameters: {
      type: 'object',
      properties: { command: { type: 'string', description: 'cmd' } },
      required: ['command'],
    },
    execute: async (_toolCallId: string, args: unknown) => ({
      toolCallId: 'c1',
      name: 'shell',
      content: `output of: ${(args as { command?: string }).command}`,
    }),
  }];
}

function createHarness(config?: Partial<import('@octopi-agent/engine/harness/run/reliability/run-agent.js').ReliabilityConfig>): ReliabilityHarness {
  return {
    config: {
      planningRetry: { maxAttempts: 0, steerInstruction: '' },
      emptyResponseRetry: { maxAttempts: 0, steerInstruction: '' },
      interceptionRetry: { maxAttempts: 2, steerInstruction: 'Re-issue the call or continue.' },
      noopThreshold: 3,
      loopDetection: { enabled: false },
      ...config,
    },
  };
}

async function collectEvents(agent: Agent, harness: ReliabilityHarness): Promise<HarnessLoopEvent[]> {
  const events: HarnessLoopEvent[] = [];
  for await (const e of runAgentWithReliability(agent.context, { model: agent.model }, harness)) {
    events.push(e);
  }
  return events;
}

describe('reliability: stream-guard 拦截续跑（interceptionRetry）', () => {
  it('零调用拦截轮 → 纠错提示经 followUp 续跑，下一轮正常收官（任务不断）', async () => {
    const provider = createSequentialProvider([
      // 第一轮：整个响应只有一个被拦的伪块（用户回归场景：以前回灌正文后 run 静默断）
      { content: '', intercepted: [FRAGMENT], usage: makeTokenUsage({ promptTokens: 100, completionTokens: 5 }), model: 'test', finishReason: 'stop' },
      // 续跑后：模型正常收官
      { content: 'Analysis complete.', usage: makeTokenUsage({ promptTokens: 100, completionTokens: 10 }), model: 'test', finishReason: 'stop' },
    ]);
    const agent = new Agent({ model: provider, systemPrompt: 'sys', tools: createAgentTools() });
    agent.context.messages = [{ role: 'user', content: 'test', timestamp: Date.now() }];

    const events = await collectEvents(agent, createHarness());
    const types = events.map(e => e.type);

    // 自愈续跑发生了：两次模型调用，正常 completed（不是静默断在第一轮）
    expect(provider.calls.length).toBe(2);
    const agentEnd = events.find(e => e.type === 'agent_end') as { reason?: string } | undefined;
    expect(agentEnd?.reason).toBe('completed');

    // 纠错提示回传给模型：第二轮请求里带 engineHint，含未执行说明 + 碎片留痕 + 纠错指令
    // （LLMMessage 无 metadata——归一化后按内容识别提示消息）
    const secondCall = provider.calls[1];
    const hint = secondCall.messages.find((m) => typeof m.content === 'string' && m.content.includes('intercepted artifact'));
    expect(hint).toBeDefined();
    expect(String(hint?.content)).toContain('Re-issue the call or continue.');
    expect(String(hint?.content)).toContain('na}me');

    // 结构化留痕：第一轮 assistant 消息 metadata 携带拦截记录（内容不伪造）
    expect(types).toContain('assistant_message');
    const firstAssistant = agent.context.messages.find((m) => m.role === 'assistant');
    const meta = firstAssistant?.metadata as { streamGuard?: { intercepted?: InterceptedToolCall[] } } | undefined;
    expect(meta?.streamGuard?.intercepted).toHaveLength(1);
    expect(meta?.streamGuard?.intercepted?.[0].name).toBe('na}me');
    expect(firstAssistant?.content).toBe(''); // 正文零伪造
    // m7：空 assistant 不进请求（严格协议端点拒收空文本）；拦截轮的空 assistant 被过滤
    expect(secondCall.messages.filter((m) => m.role === 'assistant')).toHaveLength(0);
  });

  it('污染持续、限次耗尽 → 显式停机（run_guard_stopped 可见，不静默 completed）', async () => {
    const provider = createSequentialProvider([
      { content: '', intercepted: [FRAGMENT], usage: makeTokenUsage({ promptTokens: 100, completionTokens: 5 }), model: 'test', finishReason: 'stop' },
    ]); // 末条重复：每轮都是被拦伪块
    const agent = new Agent({ model: provider, systemPrompt: 'sys', tools: createAgentTools() });
    agent.context.messages = [{ role: 'user', content: 'test', timestamp: Date.now() }];

    const events = await collectEvents(agent, createHarness({ interceptionRetry: { maxAttempts: 1, steerInstruction: 'Re-issue the call or continue.' } }));
    const types = events.map(e => e.type);

    // 限次=1：第 1 轮纠错续跑，第 2 轮仍被污染 → 显式停机
    expect(provider.calls.length).toBe(2);
    expect(types).toContain('run_guard_stopped');
    const agentEnd = events.find(e => e.type === 'agent_end') as { reason?: string } | undefined;
    expect(agentEnd?.reason).toBe('should_stop');
    // 纠错提示只发一次（第 2 轮直接停机，不再喂）
    const hintCount = agent.context.messages.filter((m) => (m.metadata as { source?: string } | undefined)?.source === 'engineHint').length;
    expect(hintCount).toBe(1);
  });

  it('混合轮（真调用 + 拦截）→ 提示直推上下文、计数清零、不停机', async () => {
    const provider = createSequentialProvider([
      // 真调用 + 一个被拦伪块
      {
        content: '',
        toolCalls: [{ id: 'c1', name: 'shell', arguments: { command: 'ls' } }],
        intercepted: [FRAGMENT],
        usage: makeTokenUsage({ promptTokens: 100, completionTokens: 5 }),
        model: 'test',
        finishReason: 'tool_calls',
      },
      { content: 'done', usage: makeTokenUsage({ promptTokens: 100, completionTokens: 10 }), model: 'test', finishReason: 'stop' },
    ]);
    const agent = new Agent({ model: provider, systemPrompt: 'sys', tools: createAgentTools() });
    agent.context.messages = [{ role: 'user', content: 'test', timestamp: Date.now() }];

    const events = await collectEvents(agent, createHarness());

    // run 在产出（真工具跑了）：正常收官
    expect(provider.calls.length).toBe(2);
    const agentEnd = events.find(e => e.type === 'agent_end') as { reason?: string } | undefined;
    expect(agentEnd?.reason).toBe('completed');

    // 提示直推上下文：第二轮请求里既有 tool 结果也有 engineHint 纠错提示
    const secondCall = provider.calls[1];
    expect(secondCall.messages.some((m) => m.role === 'tool')).toBe(true);
    const hint = secondCall.messages.find((m) => typeof m.content === 'string' && m.content.includes('intercepted artifact'));
    expect(String(hint?.content)).toContain('Re-issue the call or continue.');
  });

  it('maxAttempts=0（think executor 等子 run）→ 不接管：不提示、不停机、自然收尾', async () => {
    const provider = createSequentialProvider([
      { content: '', intercepted: [FRAGMENT], usage: makeTokenUsage({ promptTokens: 100, completionTokens: 5 }), model: 'test', finishReason: 'stop' },
    ]); // 末条重复
    const agent = new Agent({ model: provider, systemPrompt: 'sys', tools: createAgentTools() });
    agent.context.messages = [{ role: 'user', content: 'test', timestamp: Date.now() }];

    const events = await collectEvents(agent, createHarness({ interceptionRetry: { maxAttempts: 0, steerInstruction: '' } }));
    const types = events.map(e => e.type);

    // 一次调用后自然收尾：无纠错提示、无停机事件
    expect(provider.calls.length).toBe(1);
    expect(types).not.toContain('run_guard_stopped');
    const agentEnd = events.find(e => e.type === 'agent_end') as { reason?: string } | undefined;
    expect(agentEnd?.reason).toBe('completed');
    const hintCount = agent.context.messages.filter((m) => (m.metadata as { source?: string } | undefined)?.source === 'engineHint').length;
    expect(hintCount).toBe(0);
  });

  it('M2 回归：混合轮（真调用+拦截）在 maxAttempts=0 时同样不注入提示（不接管=不提示）', async () => {
    const provider = createSequentialProvider([
      {
        content: '',
        toolCalls: [{ id: 'c1', name: 'shell', arguments: { command: 'ls' } }],
        intercepted: [FRAGMENT],
        usage: makeTokenUsage({ promptTokens: 100, completionTokens: 5 }),
        model: 'test',
        finishReason: 'tool_calls',
      },
      { content: 'done', usage: makeTokenUsage({ promptTokens: 100, completionTokens: 10 }), model: 'test', finishReason: 'stop' },
    ]);
    const agent = new Agent({ model: provider, systemPrompt: 'sys', tools: createAgentTools() });
    agent.context.messages = [{ role: 'user', content: 'test', timestamp: Date.now() }];

    const events = await collectEvents(agent, createHarness({ interceptionRetry: { maxAttempts: 0, steerInstruction: '' } }));

    const hintCount = agent.context.messages.filter((m) => (m.metadata as { source?: string } | undefined)?.source === 'engineHint').length;
    expect(hintCount).toBe(0);
    const agentEnd = events.find(e => e.type === 'agent_end') as { reason?: string } | undefined;
    expect(agentEnd?.reason).toBe('completed');
  });

  it('m1 回归：干净轮次打断「连续被污染」计数（intercepted→clean→intercepted 不误触发限次停机）', async () => {
    const provider = createSequentialProvider([
      { content: '', intercepted: [FRAGMENT], usage: makeTokenUsage({ promptTokens: 100, completionTokens: 5 }), model: 'test', finishReason: 'stop' },
      { content: 'ok', usage: makeTokenUsage({ promptTokens: 100, completionTokens: 5 }), model: 'test', finishReason: 'stop' },
      { content: '', intercepted: [FRAGMENT], usage: makeTokenUsage({ promptTokens: 100, completionTokens: 5 }), model: 'test', finishReason: 'stop' },
      { content: 'final answer', usage: makeTokenUsage({ promptTokens: 100, completionTokens: 5 }), model: 'test', finishReason: 'stop' },
    ]);
    // 外部 followUp 缝：让第 2 轮（干净轮）也能续跑，构造「拦截→干净→拦截」序列
    let followUpTurn = 0;
    const agent = new Agent({ model: provider, systemPrompt: 'sys', tools: createAgentTools() });
    agent.context.messages = [{ role: 'user', content: 'test', timestamp: Date.now() }];

    const events: HarnessLoopEvent[] = [];
    for await (const e of runAgentWithReliability(agent.context, {
      model: agent.model,
      getFollowUpMessages: async () => {
        followUpTurn += 1;
        return followUpTurn === 2 ? [{ role: 'user', content: 'continue', timestamp: Date.now() }] : [];
      },
    }, createHarness({ interceptionRetry: { maxAttempts: 1, steerInstruction: 'Re-issue the call or continue.' } }))) {
      events.push(e);
    }

    // maxAttempts=1：若干净轮不打断计数，第 3 轮（再次拦截）会被误判为连续污染而停机
    expect(provider.calls.length).toBe(4);
    expect(events.map(e => e.type)).not.toContain('run_guard_stopped');
    const agentEnd = events.find(e => e.type === 'agent_end') as { reason?: string } | undefined;
    expect(agentEnd?.reason).toBe('completed');
  });

  it('M3 回归：超大 name/参数截断回显（纠错提示不被碎片撑爆）', async () => {
    const big: InterceptedToolCall = {
      reasons: ['unregistered-name', 'malformed-name', 'oversized-name'],
      name: 'a'.repeat(300),
      argumentsJson: 'x'.repeat(500),
    };
    const provider = createSequentialProvider([
      { content: '', intercepted: [big], usage: makeTokenUsage({ promptTokens: 100, completionTokens: 5 }), model: 'test', finishReason: 'stop' },
      { content: 'done', usage: makeTokenUsage({ promptTokens: 100, completionTokens: 5 }), model: 'test', finishReason: 'stop' },
    ]);
    const agent = new Agent({ model: provider, systemPrompt: 'sys', tools: createAgentTools() });
    agent.context.messages = [{ role: 'user', content: 'test', timestamp: Date.now() }];

    await collectEvents(agent, createHarness());

    const hint = agent.context.messages.find((m) => (m.metadata as { source?: string } | undefined)?.source === 'engineHint');
    const text = String(hint?.content);
    expect(text).toContain('…[truncated]');
    expect(text).not.toContain('a'.repeat(210)); // name 不再全量回显
    expect(text).not.toContain('x'.repeat(210)); // 参数同样截断
    expect(text.length).toBeLessThan(1500); // 单条提示有界
  });
});
