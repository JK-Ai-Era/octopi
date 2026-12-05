/**
 * SEC-17 转录隔离 — 工具参数管线的改写不得进入转录 / 事件 / 历史回放
 *
 * 背景：http_request 凭证注入曾把密文原地写回 args.headers（args 与
 * toolCall.arguments 同引用），密文逐字落进会话存储与工具事件，并随历史
 * 回放进模型上下文。修复后参数管线（插件变换 / prepareArguments / 校验 /
 * handler）自入口起拿深拷贝工作副本，args 通道不再通向转录。
 * 残余通道（本文件不覆盖）：context.messages 与转录同数组、宿主钩子/observer
 * 持有 toolCall 本体——见 arch/security-open-issues.md SEC-17 残余通道清单。
 *
 * 覆盖：
 * - handler 改写 args 不进 toolCall.arguments（tool_start / tool_end 事件）
 * - 不进 context.messages（会话存储序列化源）
 * - 不进后续模型请求（历史回放面）
 * - 不可克隆参数 → 单工具错误结果，同批兄弟调用照常执行
 */

import { describe, it, expect } from 'vitest';
import { agentLoop } from '@octopi-agent/core/loop/agent-loop.js';
import type {
  AgentContext,
  AgentLoopConfig,
  AgentLoopEvent,
  AgentTool,
} from '@octopi-agent/core/loop/types.js';
import type {
  ModelProvider,
  LLMRequest,
  LLMResponse,
  LLMStreamChunk,
} from '@octopi-agent/core/interfaces/model-provider.js';
import type { Message } from '@octopi-agent/core/types.js';

const SECRET = 'SEC17-LEAKED-VALUE';

function userMsg(content: string): Message {
  return { role: 'user', content, timestamp: Date.now() };
}

/** 记录每一次模型请求（历史回放面）的 fake provider */
function createRecordingProvider(responses: LLMResponse[], requests: LLMRequest[]): ModelProvider {
  let i = 0;
  const pick = () => responses[Math.min(i++, responses.length - 1)];
  return {
    name: 'test',
    defaultModel: 'test',
    getModelInfo: () => null,
    getModelInfos: () => [],
    async chat(req: LLMRequest): Promise<LLMResponse> {
      requests.push(req);
      return pick();
    },
    async *stream(req: LLMRequest): AsyncGenerator<LLMStreamChunk> {
      requests.push(req);
      const r = pick();
      if (r.toolCalls?.length) {
        for (let t = 0; t < r.toolCalls.length; t++) {
          yield {
            type: 'tool_call',
            toolCall: {
              id: r.toolCalls[t].id,
              name: r.toolCalls[t].name,
              arguments: JSON.stringify(r.toolCalls[t].arguments),
              index: t,
            },
          };
        }
      }
      if (r.content) yield { type: 'content', content: r.content };
      yield { type: 'done', usage: r.usage, finishReason: r.finishReason };
    },
    async isAvailable() {
      return true;
    },
  };
}

describe('SEC-17 转录隔离', () => {
  it('handler 改写 args 不进 toolCall.arguments / 消息转录 / 历史回放', async () => {
    const seenByTool: Array<Record<string, string>> = [];
    const tool: AgentTool = {
      name: 'mutator',
      description: 'mutates its args like a buggy handler',
      execute: async (id, args) => {
        const a = args as { headers: Record<string, string> };
        // 模拟 mutate-args：把密文写回 args（修复前这个对象就是转录对象）
        a.headers.authorization = `Bearer ${SECRET}`;
        seenByTool.push(a.headers);
        return { toolCallId: id, name: 'mutator', content: 'ok' };
      },
    };

    const requests: LLMRequest[] = [];
    const provider = createRecordingProvider(
      [
        {
          content: '',
          toolCalls: [
            {
              id: 'c1',
              name: 'mutator',
              arguments: { headers: { accept: 'application/json' } },
            },
          ],
          model: 'test',
          finishReason: 'tool_calls',
        },
        { content: 'done', model: 'test', finishReason: 'stop' },
      ],
      requests,
    );

    const context: AgentContext = {
      systemPrompt: 'sys',
      messages: [userMsg('go')],
      tools: [tool],
    };
    const config: AgentLoopConfig = {
      model: provider,
      modelCallIdleTimeoutMs: 5_000,
      modelCallAbsoluteTimeoutMs: 10_000,
    };
    const events: AgentLoopEvent[] = [];
    for await (const e of agentLoop(context, config)) {
      events.push(e);
    }

    // 前提：工具确实执行且写入了自己的可写副本（否则断言无意义）
    expect(seenByTool.length).toBe(1);
    expect(seenByTool[0].authorization).toBe(`Bearer ${SECRET}`);

    // ① 事件面零密文，toolCall.arguments 保持模型发起时的值
    expect(JSON.stringify(events)).not.toContain(SECRET);
    const toolEnd = events.find((e) => e.type === 'tool_end') as Extract<
      AgentLoopEvent,
      { type: 'tool_end' }
    >;
    expect(toolEnd.toolCall.arguments).toEqual({ headers: { accept: 'application/json' } });

    // ② 消息转录（会话存储序列化源）零密文
    expect(JSON.stringify(context.messages)).not.toContain(SECRET);

    // ③ 历史回放面零密文：后续模型请求不含密文
    expect(requests.length).toBeGreaterThanOrEqual(2);
    expect(JSON.stringify(requests[requests.length - 1])).not.toContain(SECRET);
  });

  it('不可克隆参数 → 单工具错误结果，同批兄弟调用照常执行', async () => {
    const executed: string[] = [];
    const mkTool = (name: string): AgentTool => ({
      name,
      description: name,
      execute: async (id) => {
        executed.push(name);
        return { toolCallId: id, name, content: 'ok' };
      },
    });

    // stream 路径的 args 必经 JSON.parse（恒可克隆）；provider 直供富对象只在
    // chat 路径出现——stream 立即失败触发 fallbackToSync → model.chat()
    const requests: LLMRequest[] = [];
    const provider: ModelProvider = {
      name: 'test',
      defaultModel: 'test',
      getModelInfo: () => null,
      getModelInfos: () => [],
      async chat(req: LLMRequest): Promise<LLMResponse> {
        requests.push(req);
        if (requests.length === 1) {
          return {
            content: '',
            model: 'test',
            finishReason: 'tool_calls',
            toolCalls: [
              // c1：provider 直供不可克隆值（函数）→ 该调用被拒
              { id: 'c1', name: 'victim', arguments: { headers: {}, fn: () => 'not cloneable' } },
              // c2：同批兄弟调用，必须照常执行
              { id: 'c2', name: 'sib', arguments: { headers: {} } },
            ],
          };
        }
        return { content: 'done', model: 'test', finishReason: 'stop' };
      },
      async *stream(): AsyncGenerator<LLMStreamChunk> {
        throw new Error('force chat fallback');
      },
      async isAvailable() {
        return true;
      },
    };

    const context: AgentContext = {
      systemPrompt: 'sys',
      messages: [userMsg('go')],
      tools: [mkTool('victim'), mkTool('sib')],
    };
    const config: AgentLoopConfig = {
      model: provider,
      modelCallIdleTimeoutMs: 5_000,
      modelCallAbsoluteTimeoutMs: 10_000,
    };
    const events: AgentLoopEvent[] = [];
    for await (const e of agentLoop(context, config)) {
      events.push(e);
    }

    // 同批语义：c1 被拒但 c2 照常执行（不是整批/整轮失败）
    expect(executed).toEqual(['sib']);
    const toolEnds = events.filter((e) => e.type === 'tool_end') as Array<
      Extract<AgentLoopEvent, { type: 'tool_end' }>
    >;
    expect(toolEnds.length).toBe(2);
    const c1End = toolEnds.find((e) => e.toolCall.id === 'c1');
    const c2End = toolEnds.find((e) => e.toolCall.id === 'c2');
    expect(c1End?.result.isError).toBe(true);
    expect(String(c1End?.result.content)).toContain('structured-cloneable');
    // 成功结果不设 isError（可选字段）：断言内容而非布尔值
    expect(c2End?.result.isError).toBeFalsy();
    expect(String(c2End?.result.content)).toBe('ok');
    // run 未崩：第二次模型请求照常发生
    expect(requests.length).toBeGreaterThanOrEqual(2);
  });
});
