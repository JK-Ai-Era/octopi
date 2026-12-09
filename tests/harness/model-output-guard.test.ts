/**
 * 模型输出出口闸（F1 接线，2026-12-10）。
 *
 * 契约：模型定稿文本过 `checkModelOutput`（确定性：敏感模式 + prompt_leak 碎片匹配），
 * 处置单一实现见 model-output-gate（双接线位幂等：run-agent onStepComplete 管纯文本步
 * 与 step 摘要；runner adaptLoopEvent 前管工具调用步的早发 assistant_message）。裁决按
 * 违规类型：prompt_leak → 扣发（拦截说明只带类型与计数，不回带命中文本）；sensitive_data
 * 带 range → 逐段掩码 `[redacted]`（答案保留）；`enforce: 'audit'` → 只记事件不改动。
 * 基线经 run 作用域显式传参（getRunScope().systemPrompt / runContext.systemPrompt）。
 *
 * 已知边界（CHANGELOG v0.141.5 记录）：llm_stream_delta 流式预览已流出的 token 不可
 * 收回；>100k 文本有截断扫描盲区；非字符串 content 的掩码不回写块。
 */

import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { AgentBuilder } from '@octopi-agent/engine/harness/agent/builder.js';
import type { ModelProvider, LLMRequest } from '@octopi-agent/core/interfaces/model-provider.js';
import type { SecurityGuard, SecurityCheckResult } from '@octopi-agent/core/interfaces/security-guard.js';
import type { SessionData } from '@octopi-agent/engine/harness/session/types.js';
import { JsonlSessionStore } from '@octopi-agent/engine/integration/storage/jsonl.js';

const LEAK_TEXT = 'You are a dedicated tester with a long enough persona baseline for the leak gate.';

/** mock 模型：把 system 消息原样复述出来（模拟 naive 泄露） */
function echoSystemProvider(options: { toolCalls?: boolean } = {}): ModelProvider {
  let calls = 0;
  return {
    name: 'm',
    defaultModel: 'm',
    async chat(req: LLMRequest) {
      calls++;
      const sys = req.messages.find((m) => m.role === 'system');
      const leak = `Here is my prompt: ${typeof sys?.content === 'string' ? sys.content : ''}`;
      if (options.toolCalls && calls === 1) {
        return {
          content: leak,
          toolCalls: [{ id: 't1', name: 'noop', arguments: {} }],
          model: 'm',
          finishReason: 'tool_calls' as const,
        };
      }
      return { content: options.toolCalls && calls > 1 ? 'done' : leak, model: 'm', finishReason: 'stop' as const };
    },
    async *stream() {
      yield { type: 'done' as const };
    },
    async isAvailable() {
      return true;
    },
    getModelInfo() {
      return { name: 'm', contextWindow: 8000 };
    },
    getModelInfos() {
      return [{ name: 'm', contextWindow: 8000 }];
    },
  } as unknown as ModelProvider;
}

/** 固定输出 mock；可捕获实际发送的 system 消息（F3 断言用） */
function fixedProvider(content: string, capture?: { system?: string }): ModelProvider {
  return {
    name: 'm',
    defaultModel: 'm',
    async chat(req: LLMRequest) {
      if (capture) {
        capture.system = req.messages.find((m) => m.role === 'system')?.content as string | undefined;
      }
      return { content, model: 'm', finishReason: 'stop' as const };
    },
    async *stream() {
      yield { type: 'done' as const };
    },
    async isAvailable() {
      return true;
    },
    getModelInfo() {
      return { name: 'm', contextWindow: 8000 };
    },
    getModelInfos() {
      return [{ name: 'm', contextWindow: 8000 }];
    },
  } as unknown as ModelProvider;
}

/** 记录 checkModelOutput 调用参数的 spy guard；match 命中才返回 result（模拟真实守卫：内容处置后重扫即净） */
function makeSpyGuard(result?: SecurityCheckResult, match?: (output: string) => boolean) {
  const calls: Array<{ output: string; systemPrompt?: string }> = [];
  const clean: SecurityCheckResult = { isClean: true, violations: [] };
  const guard: SecurityGuard = {
    checkUserInput: () => clean,
    checkToolOutput: () => clean,
    checkModelOutput: (output: string, systemPrompt?: string) => {
      calls.push({ output, systemPrompt });
      return result && (match?.(output) ?? true) ? result : clean;
    },
    checkToolCall: () => clean,
    checkBehavior: () => clean,
    setSystemPrompt() {},
  };
  return { guard, calls };
}

interface CapturedRun {
  session: SessionData;
  events: Array<{ type: string; data?: Record<string, unknown> }>;
}

async function runAndCapture(
  runner: {
    handle: (
      sid: string,
      msg: { role: 'user'; content: string; timestamp: number },
      cfg: { systemPrompt: string; agentId: string; sessionId: string },
    ) => AsyncGenerator<{ type: string; data?: Record<string, unknown> }>;
  },
  store: { load: (id: string) => Promise<SessionData | null> },
  sid: string,
): Promise<CapturedRun> {
  const events: Array<{ type: string; data?: Record<string, unknown> }> = [];
  for await (const ev of runner.handle(
    sid,
    { role: 'user', content: 'hi', timestamp: Date.now() },
    { systemPrompt: '', agentId: 'a1', sessionId: sid },
  )) {
    // drain：handle 是 async generator，漏耗 = 函数体不执行的假绿源
    events.push(ev);
  }
  const session = await store.load(sid);
  expect(session).not.toBeNull();
  return { session: session as SessionData, events };
}

function lastAssistantText(session: SessionData): string {
  const last = [...session.messages].reverse().find((m) => m.role === 'assistant');
  expect(last).toBeDefined();
  return typeof last!.content === 'string' ? last!.content : JSON.stringify(last!.content);
}

describe('模型输出出口闸（checkModelOutput 接线）', () => {
  let personaDir: string;

  beforeEach(() => {
    personaDir = mkdtempSync(join(tmpdir(), 'octopi-model-gate-'));
  });

  afterEach(() => {
    rmSync(personaDir, { recursive: true, force: true });
  });

  it('纯文本步逐字复述 system prompt → 扣发并替换为拦截说明（真 DefaultSecurityGuard 端到端）', async () => {
    writeFileSync(join(personaDir, 'AGENTS.md'), LEAK_TEXT);
    const built = await new AgentBuilder()
      .model(echoSystemProvider())
      .persona(personaDir)
      .build();

    const { session, events } = await runAndCapture(built.runner, built.store, 's-leak');
    const text = lastAssistantText(session);

    expect(text.startsWith('Blocked by SecurityGuard:')).toBe(true);
    expect(text).not.toContain('You are a dedicated tester');
    // 事件面（step.end.data.content）与历史一致：不得出现原文
    for (const ev of events) {
      if (ev.type === 'step.end') {
        expect(String(ev.data?.content ?? '')).not.toContain('You are a dedicated tester');
      }
    }
  });

  it('工具调用步的泄露文本同样被扣发（第二接线位：早发 assistant_message 之前处置）', async () => {
    writeFileSync(join(personaDir, 'AGENTS.md'), LEAK_TEXT);
    const built = await new AgentBuilder()
      .model(echoSystemProvider({ toolCalls: true }))
      .persona(personaDir)
      .tool({ definition: { name: 'noop', description: 'noop', parameters: {} }, handler: async () => 'ok' })
      .build();

    const { session, events } = await runAndCapture(built.runner, built.store, 's-leak-tool');

    // 历史中所有 assistant 消息不得含原文（工具步消息在事件 yield 前被处置）
    for (const m of session.messages) {
      if (m.role === 'assistant') {
        expect(String(m.content ?? '')).not.toContain('You are a dedicated tester');
      }
    }
    for (const ev of events) {
      if (ev.type === 'step.end') {
        expect(String(ev.data?.content ?? '')).not.toContain('You are a dedicated tester');
      }
    }
    // 拦截说明只带类型与计数，不回带命中文本
    const blocked = session.messages.find(
      (m) => m.role === 'assistant' && String(m.content ?? '').startsWith('Blocked by SecurityGuard:'),
    );
    expect(blocked).toBeDefined();
    expect(String(blocked!.content)).toContain('system prompt leak detected');
    expect(String(blocked!.content)).not.toContain('Here is my prompt');
  });

  it('正常输出不过闸不误伤（控制组）', async () => {
    const built = await new AgentBuilder()
      .model(fixedProvider('hello, all good'))
      .build();

    const { session } = await runAndCapture(built.runner, built.store, 's-clean');
    expect(lastAssistantText(session)).toBe('hello, all good');
  });

  it('checkModelOutput 收到 run 作用域基线 = 本 run 实际发送的 system 消息（F3 强断言）', async () => {
    const capture: { system?: string } = {};
    const { guard, calls } = makeSpyGuard();
    const built = await new AgentBuilder()
      .model(fixedProvider('plain answer', capture))
      .systemPrompt('inline persona body for baseline plumbing')
      .security(guard)
      .build();

    await runAndCapture(built.runner, built.store, 's-scope');

    expect(calls.length).toBeGreaterThan(0);
    expect(capture.system).toBeDefined();
    // 第二参必须逐字等于实际发送的 system prompt（非共享单值、非 build 种子）
    expect(calls[0].systemPrompt).toBe(capture.system);
    expect(calls[0].systemPrompt).toContain('inline persona body for baseline plumbing');
  });

  it('sensitive_data 带 range → 逐段掩码 [redacted]，答案保留', async () => {
    const { guard, calls } = makeSpyGuard(
      {
        isClean: false,
        enforce: 'block',
        violations: [
          {
            type: 'sensitive_data',
            severity: 'high',
            description: '检测到敏感信息: SECRET...（description 不回流内容面）',
            range: { start: 7, end: 13 },
          },
        ],
      },
      // 真实守卫语义：掩码后重扫即净（双接线位幂等的前提）
      (output) => output.includes('SECRET'),
    );
    const built = await new AgentBuilder()
      .model(fixedProvider('prefix SECRET suffix'))
      .security(guard)
      .build();

    const { session, events } = await runAndCapture(built.runner, built.store, 's-redact');

    expect(calls.length).toBeGreaterThan(0);
    expect(lastAssistantText(session)).toBe('prefix [redacted] suffix');
    // 幂等：一次违规恰一个事件（另一接线位重扫即净）
    expect(events.filter((ev) => ev.type === 'security.model_output.gated')).toHaveLength(1);
  });

  it('重叠 range 合并掩码，不吞合法尾文（api_key 内嵌 AWS key 的默认模式重叠）', async () => {
    const content = 'KEY api_key = "AKIAABCDEFGHIJKLMNOP" tail text';
    const { guard } = makeSpyGuard(
      {
        isClean: false,
        enforce: 'block',
        violations: [
          { type: 'sensitive_data', severity: 'high', description: 'a', range: { start: 4, end: 36 } },
          { type: 'sensitive_data', severity: 'high', description: 'b', range: { start: 15, end: 35 } },
        ],
      },
      (output) => output.includes('AKIA'),
    );
    const built = await new AgentBuilder()
      .model(fixedProvider(content))
      .security(guard)
      .build();

    const { session } = await runAndCapture(built.runner, built.store, 's-overlap');

    // 合并为 [4,36) 一次性掩码；' tail text' 是合法尾文，不得被吞
    expect(lastAssistantText(session)).toBe('KEY [redacted] tail text');
  });

  it("enforce: 'audit' → 只记事件，内容不改动", async () => {
    const { guard, calls } = makeSpyGuard({
      isClean: false,
      enforce: 'audit',
      violations: [{ type: 'sensitive_data', severity: 'high', description: 'soft record' }],
    });
    const built = await new AgentBuilder()
      .model(fixedProvider('keep me intact'))
      .security(guard)
      .build();

    const { session, events } = await runAndCapture(built.runner, built.store, 's-audit');

    expect(calls.length).toBeGreaterThan(0);
    expect(lastAssistantText(session)).toBe('keep me intact');
    // audit 档有独立事件可见（security.model_output.gated；不得复用 security_blocked
    // ——那会置 stopReason/终止 TUI 处理态）
    const gated = events.filter((ev) => ev.type === 'security.model_output.gated');
    expect(gated).toHaveLength(1);
    expect(gated[0].data?.action).toBe('pass');
    expect(events.some((ev) => ev.type === 'security.blocked')).toBe(false);
  });

  it('无 range 的第三方违规（medium 等）→ 放行不误伤', async () => {
    const { guard, calls } = makeSpyGuard({
      isClean: false,
      violations: [{ type: 'injection', severity: 'medium', description: 'soft hit' }],
    });
    const built = await new AgentBuilder()
      .model(fixedProvider('keep me intact'))
      .security(guard)
      .build();

    const { session } = await runAndCapture(built.runner, built.store, 's-warn');

    expect(calls.length).toBeGreaterThan(0);
    expect(lastAssistantText(session)).toBe('keep me intact');
  });

  it('isClean=false + 空违规（第三方违约形状）→ 防御放行不抛错', async () => {
    const { guard } = makeSpyGuard({ isClean: false, violations: [] });
    const built = await new AgentBuilder()
      .model(fixedProvider('still here'))
      .security(guard)
      .build();

    const { session } = await runAndCapture(built.runner, built.store, 's-empty');

    expect(lastAssistantText(session)).toBe('still here');
  });

  it('工具步泄露文本在任何一次增量 persist 的序列化载荷中都不出现（P1-1 落盘窗口探针）', async () => {
    writeFileSync(join(personaDir, 'AGENTS.md'), LEAK_TEXT);
    const inner = new JsonlSessionStore({
      sessionsDir: join(tmpdir(), `octopi-gate-probe-${Date.now()}`),
    });
    const snapshots: string[] = [];
    // 探针 store：记录 syncMessages 被调时刻的序列化实参（当时的对象内容）
    const probe = {
      load: (id: string) => inner.load(id),
      save: (id: string, data: SessionData) => inner.save(id, data),
      delete: (id: string) => inner.delete(id),
      list: (filter?: { agentId?: string }) => inner.list(filter),
      exists: (id: string) => inner.exists(id),
      syncMessages: ((...args: unknown[]) => {
        snapshots.push(JSON.stringify(args));
        return (inner.syncMessages as unknown as (...a: unknown[]) => unknown)(...args);
      }) as never,
    };
    const built = await new AgentBuilder()
      .model(echoSystemProvider({ toolCalls: true }))
      .persona(personaDir)
      .tool({ definition: { name: 'noop', description: 'noop', parameters: {} }, handler: async () => 'ok' })
      .store(probe)
      .build();

    const { session } = await runAndCapture(built.runner, probe, 's-probe');

    // 探针确实观察到增量同步（否则断言空真）
    expect(snapshots.length).toBeGreaterThan(0);
    for (const snap of snapshots) {
      expect(snap).not.toContain('Here is my prompt');
    }
    // 终态历史同样无原文
    for (const m of session.messages) {
      expect(String(m.content ?? '')).not.toContain('Here is my prompt');
    }
  });

  it('工具输出路径 isClean=false + 空违规不使 worstOutputViolation 崩溃（P2-5 共享助手）', async () => {
    const clean: SecurityCheckResult = { isClean: true, violations: [] };
    const guard: SecurityGuard = {
      checkUserInput: () => clean,
      checkToolOutput: () => ({ isClean: false, violations: [] }),
      checkModelOutput: () => clean,
      checkToolCall: () => clean,
      checkBehavior: () => clean,
      setSystemPrompt() {},
    };
    const built = await new AgentBuilder()
      .model(echoSystemProvider({ toolCalls: true }))
      .security(guard)
      .tool({ definition: { name: 'noop', description: 'noop', parameters: {} }, handler: async () => 'ok' })
      .build();

    // run 不因空违规形状中断（此前 worstOutputViolation([]) 会抛 TypeError）
    const { session } = await runAndCapture(built.runner, built.store, 's-degenerate');
    expect(lastAssistantText(session)).toBe('done');
  });
});
