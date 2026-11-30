/**
 * thinkingLevel 接线 — Host policy（播种 + ceiling 钳制）与 provider 方言映射
 *
 * 设计：arch/thinking-level.md
 */

import { describe, it, expect } from 'vitest';
import { Agent } from '@octopi-agent/engine/harness/run/agent/agent.js';
import { clampThinkingLevel } from '@octopi-agent/engine/harness/shared/types/thinking-level.js';
import { OpenAIProvider } from '@octopi-agent/engine/integration/providers/openai.js';
import type { ModelProvider, LLMRequest, LLMResponse, LLMStreamChunk } from '@octopi-agent/core/interfaces/model-provider.js';
import type { ReliabilityHarness } from '@octopi-agent/core/interfaces/reliability.js';
import type { AgentContext, StepUpdate } from '@octopi-agent/core/loop/types.js';
import type { Message } from '@octopi-agent/core/types.js';

function createHarness(): ReliabilityHarness {
  return {
    config: {
      planningRetry: { maxAttempts: 0, steerInstruction: '' },
      emptyResponseRetry: { maxAttempts: 0, steerInstruction: '' },
      noopThreshold: 3,
      loopDetection: { enabled: false },
    },
  } as unknown as ReliabilityHarness;
}

/** 捕获 LLM 请求的假 provider（chat/stream 双路径记录） */
function createCapturingProvider() {
  const requests: LLMRequest[] = [];
  const provider: ModelProvider = {
    name: 'capture',
    defaultModel: 'capture-model',
    getModelInfo: () => null,
    getModelInfos: () => [],
    async isAvailable() {
      return true;
    },
    async chat(request: LLMRequest): Promise<LLMResponse> {
      requests.push(request);
      return { content: 'ok', model: 'capture-model', finishReason: 'stop' };
    },
    async *stream(request: LLMRequest): AsyncGenerator<LLMStreamChunk> {
      requests.push(request);
      yield { type: 'content', content: 'ok' };
      yield { type: 'done', finishReason: 'stop' };
    },
  };
  return { provider, requests };
}

describe('clampThinkingLevel（Host policy ceiling）', () => {
  it('ceiling 未配置 = 不管理，原样放行', () => {
    expect(clampThinkingLevel(undefined, 'high')).toBe('high');
    expect(clampThinkingLevel(undefined, 'off')).toBe('off');
  });

  it('ceiling 之内允许（含收紧到 off）', () => {
    expect(clampThinkingLevel('medium', 'low')).toBe('low');
    expect(clampThinkingLevel('medium', 'medium')).toBe('medium');
    expect(clampThinkingLevel('medium', 'off')).toBe('off');
  });

  it('超过 ceiling 钳回 ceiling', () => {
    expect(clampThinkingLevel('low', 'high')).toBe('low');
    expect(clampThinkingLevel('off', 'medium')).toBe('off');
  });
});

describe('OpenAIProvider thinking 映射（标准 OpenAI 形状）', () => {
  it('档位原样发 reasoning_effort，off/undefined 不发', () => {
    const p = new OpenAIProvider({ apiKey: 'k', models: ['m'] });
    expect(p.wireBodyFor({ messages: [], thinkingLevel: 'high' }, 'chat')).toMatchObject({ reasoning_effort: 'high' });
    expect(p.wireBodyFor({ messages: [], thinkingLevel: 'low' }, 'chat')).toMatchObject({ reasoning_effort: 'low' });
    expect(p.wireBodyFor({ messages: [], thinkingLevel: 'off' }, 'chat')).not.toHaveProperty('reasoning_effort');
    expect(p.wireBodyFor({ messages: [] }, 'chat')).not.toHaveProperty('reasoning_effort');
  });

  it('模型声明 reasoning:false 时拒绝显式思考请求', () => {
    const p = new OpenAIProvider({ apiKey: 'k', models: [{ name: 'plain', reasoning: false }] });
    expect(() => p.wireBodyFor({ messages: [], thinkingLevel: 'low' }, 'chat')).toThrow(/no reasoning support/);
    // off 是关闭请求，不拒绝
    expect(() => p.wireBodyFor({ messages: [], thinkingLevel: 'off' }, 'chat')).not.toThrow();
  });
});

describe('Agent.run Host policy 接线', () => {
  it('播种：runScope.thinkingLevel 作为 loop 初始值进入首次模型调用', async () => {
    const { provider, requests } = createCapturingProvider();
    const agent = new Agent({ model: provider, systemPrompt: 'x' });
    for await (const _ev of agent.run(undefined, createHarness(), { runScope: { sessionId: 's', agentId: 'a', thinkingLevel: 'low' } })) {
      // drain
    }
    expect(requests.length).toBeGreaterThan(0);
    expect(requests[0].thinkingLevel).toBe('low');
  });

  it('ceiling 钳制：beforeStep 动态切换不得突破宿主档位', async () => {
    const { provider, requests } = createCapturingProvider();
    const agent = new Agent({
      model: provider,
      systemPrompt: 'x',
      beforeStep: async (): Promise<StepUpdate> => ({ thinkingLevel: 'high' }),
    });
    for await (const _ev of agent.run(undefined, createHarness(), { runScope: { sessionId: 's', agentId: 'a', thinkingLevel: 'low' } })) {
      // drain
    }
    expect(requests.length).toBeGreaterThan(0);
    expect(requests[0].thinkingLevel).toBe('low');
  });

  it('ceiling 之内允许收紧；未配置 ceiling 时插件/回调自由切换', async () => {
    const narrowed = createCapturingProvider();
    const agent1 = new Agent({
      model: narrowed.provider,
      systemPrompt: 'x',
      beforeStep: async (): Promise<StepUpdate> => ({ thinkingLevel: 'off' }),
    });
    for await (const _ev of agent1.run(undefined, createHarness(), { runScope: { sessionId: 's', agentId: 'a', thinkingLevel: 'medium' } })) {
      // drain
    }
    expect(narrowed.requests[0].thinkingLevel).toBe('off');

    const free = createCapturingProvider();
    const agent2 = new Agent({
      model: free.provider,
      systemPrompt: 'x',
      beforeStep: async (): Promise<StepUpdate> => ({ thinkingLevel: 'high' }),
    });
    for await (const _ev of agent2.run(undefined, createHarness(), {})) {
      // drain
    }
    expect(free.requests[0].thinkingLevel).toBe('high');
  });

  it('历史消息的思考汇总进入 LLM 请求（方言回传的素材面）', async () => {
    const { provider, requests } = createCapturingProvider();
    const history: Message = {
      role: 'assistant',
      content: '先前的回答',
      timestamp: Date.now(),
      metadata: { reasoning: '先前的思考' },
    };
    const user: Message = { role: 'user', content: '追问', timestamp: Date.now() };
    const context: AgentContext = { messages: [history, user], systemPrompt: 'x', tools: [] };
    const agent = new Agent({ model: provider, systemPrompt: 'x' });
    for await (const _ev of agent.run(undefined, createHarness(), { context })) {
      // drain
    }
    expect(requests.length).toBeGreaterThan(0);
    const assistantWire = (requests[0].messages as unknown as Array<Record<string, unknown>>).find(
      (m) => m.role === 'assistant',
    );
    expect(assistantWire?.reasoning).toBe('先前的思考');
  });
});

describe('thinkingLevelsOf（wire 档位可表达集推导）', () => {
  it('未配置 thinking = 不管理（undefined）', async () => {
    const { thinkingLevelsOf } = await import('@octopi-agent/engine/plugin-sdk/openai-compat');
    expect(thinkingLevelsOf(undefined)).toBeUndefined();
  });

  it('value/boolean/object 模式全四档可表达', async () => {
    const { thinkingLevelsOf } = await import('@octopi-agent/engine/plugin-sdk/openai-compat');
    for (const mode of ['value', 'boolean', 'object'] as const) {
      expect(thinkingLevelsOf({ mode, field: 'effort' })).toEqual(['off', 'low', 'medium', 'high']);
    }
  });

  it('fragment 模式取 values 键集；off 需显式形状才可表达', async () => {
    const { thinkingLevelsOf } = await import('@octopi-agent/engine/plugin-sdk/openai-compat');
    // DeepSeek 形状：values.off + 三档全配
    expect(
      thinkingLevelsOf({
        mode: 'fragment',
        values: {
          off: { thinking: { type: 'disabled' } },
          low: { thinking: { type: 'enabled' }, reasoning_effort: 'low' },
          medium: { thinking: { type: 'enabled' }, reasoning_effort: 'high' },
          high: { thinking: { type: 'enabled' }, reasoning_effort: 'max' },
        },
      }),
    ).toEqual(['off', 'low', 'medium', 'high']);
    // 缺 values.off（默认开启端点关不掉）→ off 不可表达
    expect(
      thinkingLevelsOf({ mode: 'fragment', values: { low: { a: 1 }, high: { a: 2 } } }),
    ).toEqual(['low', 'high']);
    // 键集保序、缺档不虚构
    expect(thinkingLevelsOf({ mode: 'fragment', values: { off: { b: 0 }, medium: { b: 1 } } })).toEqual(['off', 'medium']);
  });
});

describe('消息级 thinkingLevel 白名单桥（channel-message-source）', () => {
  it('合法档位透传为 Trigger.metadata.thinkingLevelOverride', async () => {
    const { channelMessageToTrigger } = await import(
      '@octopi-agent/engine/integration/agent-runtime/channel-message-source.js'
    );
    const trigger = channelMessageToTrigger(
      {
        id: 'm1',
        channel: 'ws',
        senderId: 'u',
        conversationId: 'c1',
        content: 'hi',
        timestamp: Date.now(),
        metadata: { thinkingLevel: 'high', model: 'p/m' },
      },
      'agent',
      'sess',
    );
    expect(trigger.metadata?.thinkingLevelOverride).toBe('high');
    expect(trigger.metadata?.modelOverride).toBe('p/m');
  });

  it('非法档位显式丢弃（warn + 不透传），不进 RunConfig', async () => {
    const { channelMessageToTrigger } = await import(
      '@octopi-agent/engine/integration/agent-runtime/channel-message-source.js'
    );
    const trigger = channelMessageToTrigger(
      {
        id: 'm2',
        channel: 'ws',
        senderId: 'u',
        conversationId: 'c1',
        content: 'hi',
        timestamp: Date.now(),
        metadata: { thinkingLevel: 'ultra' },
      },
      'agent',
      'sess',
    );
    expect(trigger.metadata?.thinkingLevelOverride).toBeUndefined();
    expect(trigger.metadata?.modelOverride).toBeUndefined();
  });
});

describe('catalog thinkingLevels 合成（resolver）', () => {
  it('reasoning=false → []（明确不支持）；其余取 provider wire 能力', async () => {
    const { resolveCatalogEntry } = await import('@octopi-agent/engine/harness/run/model/resolver.js');
    const provider = {
      name: 'p',
      defaultModel: 'm',
      models: ['m'],
      isAvailable: async () => true,
      getModelInfo: () => null,
      getModelInfos: () => [],
      getThinkingLevels: () => ['off', 'high'] as const,
      chat: async () => ({ content: '', model: 'm', finishReason: 'stop' as const }),
      stream: async function* () { yield { type: 'done' as const }; },
    };
    const providers = new Map([['p', provider as never]]);
    // provider wire 能力透传
    const entry = resolveCatalogEntry({ providerName: 'p', modelName: 'm', providers });
    expect(entry.thinkingLevels).toEqual(['off', 'high']);
    // reasoning=false 显式声明 → []
    const noThinking = {
      ...provider,
      getModelInfo: () => ({ reasoning: false }),
      getThinkingLevels: () => ['off', 'low', 'medium', 'high'] as const,
    };
    const entry2 = resolveCatalogEntry({
      providerName: 'p',
      modelName: 'm',
      providers: new Map([['p', noThinking as never]]),
    });
    expect(entry2.thinkingLevels).toEqual([]);
    // 未实现 getThinkingLevels → 字段不下发（未知不猜测）
    const unknown = { ...provider };
    delete (unknown as Record<string, unknown>).getThinkingLevels;
    const entry3 = resolveCatalogEntry({
      providerName: 'p',
      modelName: 'm',
      providers: new Map([['p', unknown as never]]),
    });
    expect(entry3.thinkingLevels).toBeUndefined();
  });
});

describe('AnthropicProvider thinking 映射（标准 Anthropic 形状）', () => {
  it('off 发显式 {type:disabled}——默认思考的端点上不发参数关不掉（mimo 实测）', async () => {
    const { AnthropicProvider } = await import('@octopi-agent/engine/integration/providers/anthropic.js');
    const p = new AnthropicProvider({ apiKey: 'k', models: [{ name: 'thinker', reasoning: true }] });
    expect(p.wireBodyFor({ messages: [], thinkingLevel: 'off', maxTokens: 4096 }, 'chat'))
      .toMatchObject({ thinking: { type: 'disabled' } });
  });

  it('off 的显式关闭仅发给声明 reasoning 的模型；reasoning:false / 未声明 / undefined 均不发', async () => {
    const { AnthropicProvider } = await import('@octopi-agent/engine/integration/providers/anthropic.js');
    // 未声明 reasoning：端点可能不认 thinking 参数，不发（未声明不猜测）
    const unknown = new AnthropicProvider({ apiKey: 'k', models: ['m'] });
    expect(unknown.wireBodyFor({ messages: [], thinkingLevel: 'off', maxTokens: 4096 }, 'chat'))
      .not.toHaveProperty('thinking');
    // 不管理（undefined）= 不发
    expect(unknown.wireBodyFor({ messages: [], maxTokens: 4096 }, 'chat')).not.toHaveProperty('thinking');
    // reasoning:false：off 不发；非 off 档 fail-loud
    const plain = new AnthropicProvider({ apiKey: 'k', models: [{ name: 'plain', reasoning: false }] });
    expect(plain.wireBodyFor({ messages: [], thinkingLevel: 'off', maxTokens: 4096 }, 'chat'))
      .not.toHaveProperty('thinking');
    expect(() => plain.wireBodyFor({ messages: [], thinkingLevel: 'low', maxTokens: 4096 }, 'chat'))
      .toThrow(/no reasoning support/);
  });

  it('档位发 enabled+budget_tokens（适配器预算映射）', async () => {
    const { AnthropicProvider } = await import('@octopi-agent/engine/integration/providers/anthropic.js');
    const p = new AnthropicProvider({ apiKey: 'k', models: [{ name: 'thinker', reasoning: true }] });
    expect(p.wireBodyFor({ messages: [], thinkingLevel: 'low', maxTokens: 4096 }, 'chat'))
      .toMatchObject({ thinking: { type: 'enabled', budget_tokens: 2048 } });
    expect(p.wireBodyFor({ messages: [], thinkingLevel: 'high', maxTokens: 65536 }, 'chat'))
      .toMatchObject({ thinking: { type: 'enabled', budget_tokens: 24576 } });
  });
});
