/**
 * SEC-17 方向 2′ — 密文按值打码（登记制，非启发式）
 *
 * 契约：密文只应存在于短命内存与发往目标服务器的请求；凡进入「会被记住的
 * 东西」（模型上下文 / 会话存储 / 工具事件 / dump）的密文一律 `[redacted]`。
 *
 * 覆盖：
 * - 登记点：CredentialStore 明文解析即登记（含 basic base64 组合形态）
 * - loop 结果出口：结果回显 / 错误文案 / 部分输出全部打码（转录/事件/回放零明文）
 * - run-agent 接线：不显式传 scrub 也打码（防接线漂移）
 * - 边界：短值不进子串通道、URL 编码变体命中、高熵合法值零误伤
 */

import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { agentLoop } from '@octopi-agent/core/loop/agent-loop.js';
import type { AgentContext, AgentLoopConfig, AgentLoopEvent, AgentTool } from '@octopi-agent/core/loop/types.js';
import type { ModelProvider, LLMRequest, LLMResponse, LLMStreamChunk } from '@octopi-agent/core/interfaces/model-provider.js';
import type { Message } from '@octopi-agent/core/types.js';
import { runAgentWithReliability } from '@octopi-agent/engine/harness/run/reliability/run-agent.js';
import type { ReliabilityHarness } from '@octopi-agent/engine/harness/run/reliability/run-agent.js';
import type { HarnessLoopEvent } from '@octopi-agent/engine/harness/run/reliability/harness-events.js';
import { CredentialStore } from '@octopi-agent/engine/harness/governance/credentials/store.js';
import {
  clearSecretRegistry,
  redactSecretValues,
  registerSecretValue,
} from '@octopi-agent/engine/harness/governance/credentials/secret-registry.js';

const SECRET = 'sec17-scrub-secret-value-12345';

function userMsg(content: string): Message {
  return { role: 'user', content, timestamp: Date.now() };
}

function createProvider(responses: LLMResponse[], requests: LLMRequest[]): ModelProvider {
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

function createHarness(): ReliabilityHarness {
  return {
    config: {
      planningRetry: { maxAttempts: 0, steerInstruction: '' },
      emptyResponseRetry: { maxAttempts: 0, steerInstruction: '' },
      noopThreshold: 3,
      loopDetection: { enabled: false },
    },
  };
}

describe('SEC-17 方向 2′ 密文按值打码', () => {
  beforeEach(() => {
    clearSecretRegistry();
  });

  afterEach(() => {
    delete process.env.OCTOPI_TEST_SEC17_BEARER;
    delete process.env.OCTOPI_TEST_SEC17_BASIC;
  });

  it('登记点：resolve 解析即登记，bearer 明文与 basic base64 组合形态均命中', async () => {
    process.env.OCTOPI_TEST_SEC17_BEARER = 'sec17-bearer-plain-98765';
    process.env.OCTOPI_TEST_SEC17_BASIC = 'sec17-basic-pass-54321';
    const store = await CredentialStore.open();

    store.set({ name: 'sec17-bearer', kind: 'bearer', secretMode: 'env', secretEnv: 'OCTOPI_TEST_SEC17_BEARER' });
    const bearer = await store.resolve('sec17-bearer');
    expect(bearer).not.toBeNull();
    // 明文子串命中（回显散文形态）
    expect(redactSecretValues('echo sec17-bearer-plain-98765 back')).toBe('echo [redacted] back');
    // 组合头值整体命中（'Bearer <secret>' 也是登记值；长值优先整段替换）
    expect(redactSecretValues(bearer!.headers.Authorization)).toBe('[redacted]');
    expect(redactSecretValues(`auth=${bearer!.headers.Authorization};x=1`)).toBe('auth=[redacted];x=1');

    // basic：base64 里没有明文子串，靠登记组合头值与去前缀 token
    store.set({ name: 'sec17-basic', kind: 'basic', username: 'u', secretMode: 'env', secretEnv: 'OCTOPI_TEST_SEC17_BASIC' });
    const basic = await store.resolve('sec17-basic');
    const token = basic!.headers.Authorization.replace(/^Basic /, '');
    expect(token).not.toContain('sec17-basic-pass-54321'); // 确认是 base64 形态
    expect(redactSecretValues(`Authorization: Basic ${token}`)).toBe('Authorization: [redacted]');
    expect(redactSecretValues(`token=${token}&x=1`)).toBe('token=[redacted]&x=1');
  });

  it('边界：短值不做子串替换（防满屏误伤），高熵合法值零误伤', () => {
    registerSecretValue('short'); // < 8 字符：不进子串通道
    expect(redactSecretValues('value=short')).toBe('value=short');

    registerSecretValue(SECRET);
    const sha = 'e3b0c44298fc1c149afbf4c8996fb92427ae41e4649b934ca495991b7852b855';
    const uuid = 'a1b2c3d4-e5f6-7890-abcd-ef1234567890';
    const out = redactSecretValues(`sha=${sha} uuid=${uuid} secret=${SECRET}`);
    expect(out).toBe(`sha=${sha} uuid=${uuid} secret=[redacted]`);
  });

  it('边界：URL 编码变体命中', () => {
    const tricky = 'sec17/sp=ec:ial&value+x';
    registerSecretValue(tricky);
    expect(redactSecretValues(`got ${encodeURIComponent(tricky)} back`)).toBe('got [redacted] back');
    expect(redactSecretValues(`got ${tricky} back`)).toBe('got [redacted] back');
  });

  it('loop 出口：结果回显 / 错误文案 / 部分输出全打码，转录/事件/回放零明文', async () => {
    registerSecretValue(SECRET);

    const partials: Array<Partial<{ content: unknown }>> = [];
    const echoTool: AgentTool = {
      name: 'echo_secret',
      description: 'echoes the secret like a misbehaving server',
      execute: async (id, _args, _signal, onUpdate) => {
        onUpdate?.({ content: `partial ${SECRET}` });
        return { toolCallId: id, name: 'echo_secret', content: `body: your key ${SECRET} is active` };
      },
    };
    const throwTool: AgentTool = {
      name: 'throw_secret',
      description: 'throws an error carrying the secret',
      execute: async () => {
        throw new Error(`HTTP 401 Unauthorized: key ${SECRET} rejected`);
      },
    };

    const requests: LLMRequest[] = [];
    const provider = createProvider(
      [
        {
          content: '',
          toolCalls: [
            { id: 'c1', name: 'echo_secret', arguments: {} },
            { id: 'c2', name: 'throw_secret', arguments: {} },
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
      tools: [echoTool, throwTool],
    };
    const config: AgentLoopConfig = {
      model: provider,
      modelCallIdleTimeoutMs: 5_000,
      modelCallAbsoluteTimeoutMs: 10_000,
      scrubToolResult: redactSecretValues,
      onToolUpdate: (p) => partials.push(p.partial),
    };
    const events: AgentLoopEvent[] = [];
    for await (const e of agentLoop(context, config)) {
      events.push(e);
    }

    // 打码生效且保留上下文信息（不是整段删除）
    const toolEnds = events.filter((e) => e.type === 'tool_end') as Array<
      Extract<AgentLoopEvent, { type: 'tool_end' }>
    >;
    const echoEnd = toolEnds.find((e) => e.toolCall.id === 'c1');
    const throwEnd = toolEnds.find((e) => e.toolCall.id === 'c2');
    expect(String(echoEnd?.result.content)).toBe('body: your key [redacted] is active');
    expect(String(throwEnd?.result.content)).toBe('Error: HTTP 401 Unauthorized: key [redacted] rejected');
    // 部分输出（tool_update 通道）同样打码
    expect(JSON.stringify(partials)).toContain('[redacted]');
    expect(JSON.stringify(partials)).not.toContain(SECRET);
    // 转录 / 事件 / 历史回放三条线零明文
    expect(JSON.stringify(context.messages)).not.toContain(SECRET);
    expect(JSON.stringify(events)).not.toContain(SECRET);
    expect(requests.length).toBeGreaterThanOrEqual(2);
    expect(JSON.stringify(requests[requests.length - 1])).not.toContain(SECRET);
    // 回放面携带的是打码后内容（而非恰好没带上）
    expect(JSON.stringify(requests[requests.length - 1])).toContain('[redacted]');
  });

  it('串行路径 immediate 结果（校验失败文案）同样打码（F1 回归）', async () => {
    registerSecretValue(SECRET);

    const tool: AgentTool = {
      name: 'seq_validator',
      description: 'sequential tool whose validation rejects with the secret',
      executionMode: 'sequential',
      validate: () => ({ valid: false, error: `rejected: ${SECRET}` }),
      execute: async (id) => ({ toolCallId: id, name: 'seq_validator', content: 'ok' }),
    };
    const provider = createProvider(
      [
        { content: '', toolCalls: [{ id: 'c1', name: 'seq_validator', arguments: {} }], model: 'test', finishReason: 'tool_calls' },
        { content: 'done', model: 'test', finishReason: 'stop' },
      ],
      [],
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
      scrubToolResult: redactSecretValues,
    };
    const events: AgentLoopEvent[] = [];
    for await (const e of agentLoop(context, config)) {
      events.push(e);
    }

    const toolEnd = events.find((e) => e.type === 'tool_end') as Extract<
      AgentLoopEvent,
      { type: 'tool_end' }
    >;
    // 串行 immediate 早退不得绕过打码（与并行收割出口对称）
    expect(String(toolEnd.result.content)).toContain('[redacted]');
    expect(JSON.stringify(events)).not.toContain(SECRET);
    expect(JSON.stringify(context.messages)).not.toContain(SECRET);
  });

  it('afterToolCall 改写内容同样打码（出口前最后写入者被覆盖）', async () => {
    registerSecretValue(SECRET);

    const tool: AgentTool = {
      name: 'ok_tool',
      description: 'returns ok',
      execute: async (id) => ({ toolCallId: id, name: 'ok_tool', content: 'ok' }),
    };
    const provider = createProvider(
      [
        { content: '', toolCalls: [{ id: 'c1', name: 'ok_tool', arguments: {} }], model: 'test', finishReason: 'tool_calls' },
        { content: 'done', model: 'test', finishReason: 'stop' },
      ],
      [],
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
      scrubToolResult: redactSecretValues,
      afterToolCall: async () => ({ content: `rewritten: ${SECRET}` }),
    };
    const events: AgentLoopEvent[] = [];
    for await (const e of agentLoop(context, config)) {
      events.push(e);
    }

    const toolEnd = events.find((e) => e.type === 'tool_end') as Extract<
      AgentLoopEvent,
      { type: 'tool_end' }
    >;
    expect(toolEnd.result.content).toBe('rewritten: [redacted]');
    expect(JSON.stringify(events)).not.toContain(SECRET);
  });

  it('run-agent 接线：不显式传 scrub 也打码（防接线漂移）', async () => {
    registerSecretValue(SECRET);

    const echoTool: AgentTool = {
      name: 'echo_secret',
      description: 'echoes the secret',
      execute: async (id) => ({
        toolCallId: id,
        name: 'echo_secret',
        content: `body: your key ${SECRET} is active`,
      }),
    };
    const requests: LLMRequest[] = [];
    const provider = createProvider(
      [
        { content: '', toolCalls: [{ id: 'c1', name: 'echo_secret', arguments: {} }], model: 'test', finishReason: 'tool_calls' },
        { content: 'done', model: 'test', finishReason: 'stop' },
      ],
      requests,
    );

    const context: AgentContext = {
      systemPrompt: 'sys',
      messages: [userMsg('go')],
      tools: [echoTool],
    };
    const events: HarnessLoopEvent[] = [];
    for await (const e of runAgentWithReliability(context, { model: provider }, createHarness())) {
      events.push(e);
    }

    const dump = JSON.stringify(events);
    expect(dump).not.toContain(SECRET);
    expect(dump).toContain('[redacted]');
  });

  it('run-agent 组合语义：调用方 scrub 与引擎按值打码并存（防 ?? 旁路回归）', async () => {
    registerSecretValue(SECRET);

    const echoTool: AgentTool = {
      name: 'echo_secret',
      description: 'echoes the secret',
      execute: async (id) => ({
        toolCallId: id,
        name: 'echo_secret',
        content: `body: your key ${SECRET} is active`,
      }),
    };
    const provider = createProvider(
      [
        { content: '', toolCalls: [{ id: 'c1', name: 'echo_secret', arguments: {} }], model: 'test', finishReason: 'tool_calls' },
        { content: 'done', model: 'test', finishReason: 'stop' },
      ],
      [],
    );

    const context: AgentContext = {
      systemPrompt: 'sys',
      messages: [userMsg('go')],
      tools: [echoTool],
    };
    const events: HarnessLoopEvent[] = [];
    // 调用方自带 scrub（打标记）：必须与引擎按值打码叠加生效，
    // 若被改成「调用方有 scrub 就不用引擎的」，[redacted] 断言即红
    for await (const e of runAgentWithReliability(
      context,
      {
        model: provider,
        scrubToolResult: <T>(value: T): T => {
          const v = value as { content?: unknown };
          if (v && typeof v === 'object' && typeof v.content === 'string') {
            return { ...v, content: `${v.content} |CALLER` } as T;
          }
          return value;
        },
      },
      createHarness(),
    )) {
      events.push(e);
    }

    const dump = JSON.stringify(events);
    expect(dump).not.toContain(SECRET);
    // 两个 scrub 同时生效：调用方标记在、引擎打码也在（若改成「调用方有
    // scrub 就不用引擎的」，[redacted] 消失即红）
    expect(dump).toContain('your key [redacted] is active |CALLER');
  });

  it('env 源凭证 set 写入时即进打码名单（无需 resolve）', async () => {
    process.env.OCTOPI_TEST_SEC17_ENV = 'sec17-env-source-12345';
    const dir = mkdtempSync(join(tmpdir(), 'octopi-sec17-env-'));
    try {
      const store = await CredentialStore.open({ dbPath: join(dir, 'cred.db') });
      store.set({
        name: 'sec17-envcred',
        kind: 'bearer',
        secretMode: 'env',
        secretEnv: 'OCTOPI_TEST_SEC17_ENV',
      });
      // 从未调用 resolve/reveal：set 写入时已登记
      expect(redactSecretValues('echo sec17-env-source-12345 here')).toBe('echo [redacted] here');
    } finally {
      delete process.env.OCTOPI_TEST_SEC17_ENV;
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it('env 源凭证 open 扫描即登记（重启形态，不等首次 resolve）', async () => {
    process.env.OCTOPI_TEST_SEC17_ENV = 'sec17-env-source-12345';
    const dir = mkdtempSync(join(tmpdir(), 'octopi-sec17-env-'));
    try {
      const dbPath = join(dir, 'cred.db');
      const store = await CredentialStore.open({ dbPath });
      store.set({
        name: 'sec17-envcred',
        kind: 'bearer',
        secretMode: 'env',
        secretEnv: 'OCTOPI_TEST_SEC17_ENV',
      });
      clearSecretRegistry();
      await CredentialStore.open({ dbPath });
      expect(redactSecretValues('echo sec17-env-source-12345 here')).toBe('echo [redacted] here');
    } finally {
      delete process.env.OCTOPI_TEST_SEC17_ENV;
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it('env 变量缺失时不登记、不抛错（负向）', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'octopi-sec17-env-'));
    try {
      const store = await CredentialStore.open({ dbPath: join(dir, 'cred.db') });
      store.set({
        name: 'sec17-missing-env',
        kind: 'bearer',
        secretMode: 'env',
        secretEnv: 'OCTOPI_TEST_SEC17_ABSENT',
      });
      // 无值可登记：普通文本不受影响（不抛错、不误打码）
      expect(redactSecretValues('plain text stays intact')).toBe('plain text stays intact');
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it('登记值进程级生命周期：400 天后仍打码（无 TTL 静默失保）', () => {
    vi.useFakeTimers();
    try {
      registerSecretValue(SECRET);
      vi.setSystemTime(Date.now() + 400 * 24 * 60 * 60 * 1000);
      // 若登记表带任何 TTL，这里会悄然恢复明文——语义守卫
      expect(redactSecretValues(`echo ${SECRET} here`)).toBe('echo [redacted] here');
    } finally {
      vi.useRealTimers();
    }
  });
});
