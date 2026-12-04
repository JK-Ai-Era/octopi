/**
 * errorOrigin / errorReason 生产发射点回归锁（v0.137.13 错误分类学）。
 *
 * 评审 F3：只测 adaptLoopEvent 的映射时，删掉发射点的来源标记照样绿——这里
 * **直驱 agentLoop** 的两个 error 终态点，断言事件载荷本身。
 *
 * 评审 F1 回归锁：model 侧的 errorReason 必须来自**分类点**（包装前的 raw 错误）。
 * 若改成事后重分类（guidance 包装会吞 name/status），结构化 status 会降级 unknown。
 */

import { describe, it, expect } from 'vitest';

import { agentLoop } from '@octopi-agent/core/loop/agent-loop.js';
import type {
  AgentContext,
  AgentLoopConfig,
  AgentLoopEvent,
} from '@octopi-agent/core/loop/types.js';
import type {
  ModelProvider,
  LLMRequest,
  LLMResponse,
  LLMStreamChunk,
} from '@octopi-agent/core/interfaces/model-provider.js';
import type { Message } from '@octopi-agent/core/types.js';

function userMsg(content: string): Message {
  return { role: 'user', content, timestamp: Date.now() };
}

/** stream + chat 都抛给定错误的 provider（LLM 彻底失败路径） */
function throwingProvider(err: unknown): ModelProvider {
  return {
    name: 'test',
    defaultModel: 'test',
    getModelInfo: () => null,
    getModelInfos: () => [],
    async chat(_req: LLMRequest): Promise<LLMResponse> {
      throw err;
    },
    async *stream(_req: LLMRequest): AsyncGenerator<LLMStreamChunk> {
      throw err;
    },
    async isAvailable() {
      return true;
    },
  };
}

async function collect(config: AgentLoopConfig): Promise<AgentLoopEvent[]> {
  const context: AgentContext = {
    systemPrompt: '',
    messages: [userMsg('hi')],
    tools: [],
  };
  const events: AgentLoopEvent[] = [];
  for await (const e of agentLoop(context, config)) events.push(e);
  return events;
}

describe('agent_end errorOrigin / errorReason（生产发射点）', () => {
  it('LLM 彻底失败 → errorOrigin=model，reason 来自包装前分类（结构化 status 保留）', async () => {
    const err = Object.assign(new Error('upstream rejected the request'), { status: 429 });
    const events = await collect({
      model: throwingProvider(err),
      modelCallIdleTimeoutMs: 5_000,
      modelCallAbsoluteTimeoutMs: 10_000,
      onError: async () => 'abort',
    });
    const end = events.find((e) => e.type === 'agent_end');
    // status:429 走 extractStatusCode → rate_limit；若分类发生在包装后会丢 status 变 unknown
    expect(end).toMatchObject({ reason: 'error', errorOrigin: 'model', errorReason: 'rate_limit' });
  });

  it('beforeStep 宿主回调抛错 → errorOrigin=host（不冒充模型层），无 errorReason', async () => {
    const events = await collect({
      model: throwingProvider(new Error('unused')),
      modelCallIdleTimeoutMs: 5_000,
      modelCallAbsoluteTimeoutMs: 10_000,
      beforeStep: async () => {
        throw new Error('host hook blew');
      },
    });
    const end = events.find((e) => e.type === 'agent_end');
    expect(end).toMatchObject({ reason: 'error', errorOrigin: 'host' });
    expect(end).not.toHaveProperty('errorReason');
  });
});
