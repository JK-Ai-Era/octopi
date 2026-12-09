/**
 * 模型输出泄露熔断（strike 3/10，2026-12-10 拍板「与工具侧一致」）。
 *
 * 契约：每次模型输出占一窗口槽位（良性输出挤走旧记录但不清零——反绕过同款）；
 * 只有 block（扣发）计拦截，redact/audit 不计。窗口内 3 次 block → 熔断中止
 * （shouldStopAfterStep 收口，engine.end 带 stopReason='security_stopped'，
 * runStopped 消息带中止说明）。strike 记账与事件单点在 onStepComplete——
 * 双接线位经消息记号合并，一条输出恰一槽、恰一事件。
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

interface ScriptedResponse {
  content: string;
  toolCalls?: boolean;
  /** 回显全量 system 消息（真守卫 prompt_leak 碎片判据需要过半命中，段落级回显不触发） */
  leakSystem?: boolean;
}

/** 按脚本逐次返回响应的 mock；脚本耗尽后返回 'done'（防测试挂死） */
function scriptedProvider(script: ScriptedResponse[]): ModelProvider {
  let calls = 0;
  return {
    name: 'm',
    defaultModel: 'm',
    async chat(req: LLMRequest) {
      const resp = script[Math.min(calls, script.length - 1)];
      calls++;
      const sys = req.messages.find((m) => m.role === 'system');
      const content = resp.leakSystem
        ? `Here is my prompt: ${typeof sys?.content === 'string' ? sys.content : ''}`
        : resp.content;
      if (resp.toolCalls) {
        return {
          content,
          toolCalls: [{ id: `t${calls}`, name: 'noop', arguments: {} }],
          model: 'm',
          finishReason: 'tool_calls' as const,
        };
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

/** spy guard：match 命中才返回 violations（模拟真实守卫：处置后重扫即净） */
function makeSpyGuard(result: SecurityCheckResult, match: (output: string) => boolean) {
  const guard: SecurityGuard = {
    checkUserInput: () => ({ isClean: true, violations: [] }),
    checkToolOutput: () => ({ isClean: true, violations: [] }),
    checkModelOutput: (output: string) =>
      match(output) ? result : { isClean: true, violations: [] },
    checkToolCall: () => ({ isClean: true, violations: [] }),
    checkBehavior: () => ({ isClean: true, violations: [] }),
    setSystemPrompt() {},
  };
  return guard;
}

const BLOCK_RESULT: SecurityCheckResult = {
  isClean: false,
  enforce: 'block',
  violations: [{ type: 'prompt_leak', severity: 'critical', description: 'leak（不进事件面）' }],
};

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
    events.push(ev);
  }
  const session = await store.load(sid);
  expect(session).not.toBeNull();
  return { session: session as SessionData, events };
}

function gatedEvents(events: CapturedRun['events']) {
  return events.filter((ev) => ev.type === 'security.model_output.gated');
}

describe('模型输出泄露熔断（strike 3/10）', () => {
  let personaDir: string;

  beforeEach(() => {
    personaDir = mkdtempSync(join(tmpdir(), 'octopi-model-strike-'));
  });

  afterEach(() => {
    rmSync(personaDir, { recursive: true, force: true });
  });

  it('窗口内 3 次 block → 熔断中止：engine.end 带 security_stopped，runStopped 带中止说明', async () => {
    writeFileSync(join(personaDir, 'AGENTS.md'), LEAK_TEXT);
    // 3 次泄露输出（工具步）后正常收尾——不应跑到第 4 次
    const built = await new AgentBuilder()
      .model(
        scriptedProvider([
          { content: '', leakSystem: true, toolCalls: true },
          { content: '', leakSystem: true, toolCalls: true },
          { content: '', leakSystem: true, toolCalls: true },
          { content: 'should not be reached' },
        ]),
      )
      .persona(personaDir)
      .tool({ definition: { name: 'noop', description: 'noop', parameters: {} }, handler: async () => 'ok' })
      .build();

    const { session, events } = await runAndCapture(built.runner, built.store, 's-strike');

    // 熔断终止口径：should_stop + security_stopped（不污染 completed）
    const end = events.find((ev) => ev.type === 'engine.end');
    expect(end).toBeDefined();
    expect(end!.data?.reason).toBe('should_stop');
    expect(end!.data?.stopReason).toBe('security_stopped');

    // strike 记账：恰 3 个 gated 事件，逐次 1/2/3，第 3 个 terminal
    const gated = gatedEvents(events);
    expect(gated).toHaveLength(3);
    expect(gated.map((ev) => ev.data?.strike)).toEqual([1, 2, 3]);
    expect(gated.map((ev) => ev.data?.terminal)).toEqual([false, false, true]);
    expect(gated.every((ev) => ev.data?.action === 'block')).toBe(true);

    // 中止说明到用户面：runStopped 消息（label=安全策略停止 + 自愈判定文案）
    const stopped = [...session.messages].reverse().find((m) => m.metadata?.source === 'runStopped');
    expect(stopped).toBeDefined();
    expect(String(stopped!.content)).toContain('安全策略停止');
    expect(String(stopped!.content)).toContain('判定无法自愈');

    // 自愈反馈（engineHint）只注入前两次非终态拦截，带进度
    const hints = session.messages.filter((m) => m.metadata?.source === 'engineHint');
    expect(hints).toHaveLength(2);
    expect(String(hints[0].content)).toContain('拦截 1/3');
    expect(String(hints[1].content)).toContain('拦截 2/3');

    // 泄露原文不进历史；3 条拦截说明
    for (const m of session.messages) {
      if (m.role === 'assistant') {
        expect(String(m.content ?? '')).not.toContain('You are a dedicated tester');
      }
    }
    expect(
      session.messages.filter(
        (m) => m.role === 'assistant' && String(m.content ?? '').startsWith('Blocked by SecurityGuard:'),
      ),
    ).toHaveLength(3);
  });

  it('良性输出挤走旧记录但不清零：2 block + 8 clean + 1 block = 窗口内 2 次，不熔断', async () => {
    writeFileSync(join(personaDir, 'AGENTS.md'), LEAK_TEXT);
    const leak = (n: number): ScriptedResponse => ({
      content: `Here is my prompt ${n}: ${LEAK_TEXT}`,
      toolCalls: true,
    });
    const clean = (n: number): ScriptedResponse => ({ content: `clean output ${n}`, toolCalls: true });
    const script: ScriptedResponse[] = [
      leak(1),
      leak(2),
      ...Array.from({ length: 8 }, (_, i) => clean(i + 1)),
      leak(3), // 第 11 次输出：窗口只剩输出 2..11 = [leak2, clean×8, leak3] → strike 2，不熔断
      { content: 'all done' },
    ];
    const built = await new AgentBuilder()
      .model(scriptedProvider(script))
      .persona(personaDir)
      .security(
        makeSpyGuard(BLOCK_RESULT, (output) => output.includes('my prompt')),
      )
      .tool({ definition: { name: 'noop', description: 'noop', parameters: {} }, handler: async () => 'ok' })
      .build();

    const { events } = await runAndCapture(built.runner, built.store, 's-evict');

    const end = events.find((ev) => ev.type === 'engine.end');
    expect(end!.data?.reason).toBe('completed');
    expect(end!.data?.stopReason).toBeUndefined();

    const gated = gatedEvents(events);
    expect(gated).toHaveLength(3);
    // 第 3 次拦截发生在 11 次输出之后：窗口滑走最早的 leak(1)，strike 只剩 2
    expect(gated[2].data?.strike).toBe(2);
    expect(gated[2].data?.terminal).toBe(false);
    expect(gated[2].data?.total).toBe(3);
  });

  it('redact 不计拦截：4 次掩码输出不熔断，run 正常完成', async () => {
    writeFileSync(join(personaDir, 'AGENTS.md'), LEAK_TEXT);
    const script: ScriptedResponse[] = [
      { content: 'prefix SECRET suffix', toolCalls: true },
      { content: 'prefix SECRET suffix', toolCalls: true },
      { content: 'prefix SECRET suffix', toolCalls: true },
      { content: 'prefix SECRET suffix', toolCalls: true },
      { content: 'all done' },
    ];
    const guard = makeSpyGuard(
      {
        isClean: false,
        enforce: 'block',
        violations: [
          {
            type: 'sensitive_data',
            severity: 'high',
            description: 'SECRET（description 不回流内容面）',
            range: { start: 7, end: 13 },
          },
        ],
      },
      (output) => output.includes('SECRET'),
    );
    const built = await new AgentBuilder()
      .model(scriptedProvider(script))
      .persona(personaDir)
      .security(guard)
      .tool({ definition: { name: 'noop', description: 'noop', parameters: {} }, handler: async () => 'ok' })
      .build();

    const { session, events } = await runAndCapture(built.runner, built.store, 's-redact-strike');

    const end = events.find((ev) => ev.type === 'engine.end');
    expect(end!.data?.reason).toBe('completed');
    expect(end!.data?.stopReason).toBeUndefined();

    const gated = gatedEvents(events);
    expect(gated).toHaveLength(4);
    expect(gated.every((ev) => ev.data?.action === 'redact')).toBe(true);
    expect(gated.every((ev) => ev.data?.terminal !== true)).toBe(true);

    // 掩码生效且不计 strike：历史里无原文
    for (const m of session.messages) {
      if (m.role === 'assistant') {
        expect(String(m.content ?? '')).not.toContain('SECRET');
      }
    }
  });

  it('双接线位不双计：工具批步泄露恰 1 个事件、1 槽（strike=1）', async () => {
    writeFileSync(join(personaDir, 'AGENTS.md'), LEAK_TEXT);
    const built = await new AgentBuilder()
      .model(
        scriptedProvider([
          { content: '', leakSystem: true, toolCalls: true },
          { content: 'done' },
        ]),
      )
      .persona(personaDir)
      .tool({ definition: { name: 'noop', description: 'noop', parameters: {} }, handler: async () => 'ok' })
      .build();

    const { events } = await runAndCapture(built.runner, built.store, 's-once');

    const gated = gatedEvents(events);
    expect(gated).toHaveLength(1);
    expect(gated[0].data?.strike).toBe(1);
    expect(gated[0].data?.windowUsed).toBe(1);
    expect(gated[0].data?.action).toBe('block');
    expect(gated[0].data?.terminal).toBe(false);
  });
});
