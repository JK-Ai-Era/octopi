/**
 * 委派子 persona 接线回归钉（方案 A：§9.4 systemPrompt = 模板 persona + 编排指令）。
 *
 * 背景缺陷：`DelegatableAgent.persona` 字符串通道在 Gateway 路径恒为 undefined
 * （`AgentDefinition.persona` 是对象）、库嵌入路径拼进的是 persona **目录路径**；
 * 且编排指令占住 `RunConfig.systemPrompt` 使 runner 跳过磁盘 persona resolver
 * ——被委派的子 agent 此前跑在「无 persona」状态下。
 *
 * 钉住：
 * - `SessionAwareRunner.resolvePersonaNow()`：文件 persona 现读内容（含热更新）/ 内联 systemPrompt /
 *   热删除清空 / 从未有 persona 保留 build fallback / 解析失败抛出（不吞错）
 * - `createChildRunExecutor`：resolvePersona 内容 + 编排指令同进子 run 的 systemPrompt
 * - wiring 桥接：attach → dispatch 全链路（persona 从子 runner 派生，失败降级不整单失败）
 */

import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { AgentBuilder } from '@octopi-agent/engine/harness/agent/builder.js';
import type { ModelProvider } from '@octopi-agent/core/interfaces/model-provider.js';
import type { AgentEvent } from '@octopi-agent/core/primitives/event-bus.js';
import type { SessionData } from '@octopi-agent/engine/harness/session/types.js';
import {
  RunnerChildRunPort,
  createChildRunExecutor,
  DEFAULT_DELEGATION_DIRECTIVE,
} from '@octopi-agent/engine/harness/collaboration/delegation/child-run.js';
import {
  createDelegationRuntime,
} from '@octopi-agent/engine/harness/collaboration/delegation/wiring.js';
import {
  createDelegationTools,
} from '@octopi-agent/engine/harness/extension/plugin-ecosystem/tools/delegation.js';
import {
  DELEGATION_SCHEMA_VERSION,
} from '@octopi-agent/engine/harness/collaboration/delegation/types.js';
import { makeToolContext } from '../helpers/tool-context.js';

const stubProvider: ModelProvider = {
  name: 'stub',
  chat: async () => ({ content: 'ok' }),
  isAvailable: async () => true,
  getModelInfo: () => null,
  getModelInfos: () => [],
} as unknown as ModelProvider;

// ── SessionAwareRunner.resolvePersonaNow ──

describe('SessionAwareRunner.resolvePersonaNow', () => {
  let personaDir: string;

  beforeEach(() => {
    personaDir = mkdtempSync(join(tmpdir(), 'octopi-delegate-persona-'));
  });

  afterEach(() => {
    rmSync(personaDir, { recursive: true, force: true });
  });

  it('returns file persona content (content, never a path) and reflects hot edits', async () => {
    writeFileSync(join(personaDir, 'AGENTS.md'), 'You are a dedicated tester.');
    const built = await new AgentBuilder().model(stubProvider).persona(personaDir).build();

    expect(await built.runner.resolvePersonaNow()).toBe('You are a dedicated tester.');

    // 热更新语义与 handle 同源：改盘 → 下一次解析即新内容
    writeFileSync(join(personaDir, 'AGENTS.md'), 'You are a regression tester.');
    expect(await built.runner.resolvePersonaNow()).toBe('You are a regression tester.');
  });

  it('returns the inline systemPrompt when the agent has no persona dir', async () => {
    const built = await new AgentBuilder()
      .model(stubProvider)
      .systemPrompt('inline persona body')
      .build();

    expect(await built.runner.resolvePersonaNow()).toBe('inline persona body');
  });

  it('hot-deleted persona resolves to empty (handle parity: 曾有 → 清空)', async () => {
    writeFileSync(join(personaDir, 'AGENTS.md'), 'You are a dedicated tester.');
    const built = await new AgentBuilder().model(stubProvider).persona(personaDir).build();

    rmSync(join(personaDir, 'AGENTS.md'));
    expect(await built.runner.resolvePersonaNow()).toBe('');
  });

  it('never-had persona keeps the build fallback (handle parity: 从未有 → 默认 tools prompt)', async () => {
    // 空 persona 目录：resolver 一直在但恒读空
    const built = await new AgentBuilder().model(stubProvider).persona(personaDir).build();

    const resolved = await built.runner.resolvePersonaNow();
    // 与 handle 同语义：保留 build 时 fallback（本例 = 默认 tools prompt），不是空串
    expect(resolved).toBe(built.agent.context.systemPrompt || '');
    expect(resolved.length).toBeGreaterThan(0);
  });

  it('propagates resolver failures instead of silently degrading (调用方归因降级)', async () => {
    writeFileSync(join(personaDir, 'AGENTS.md'), 'You are a dedicated tester.');
    const built = await new AgentBuilder().model(stubProvider).persona(personaDir).build();
    built.runner.setSystemPromptResolver(async () => {
      throw new Error('disk down');
    }, 'seed');

    await expect(built.runner.resolvePersonaNow()).rejects.toThrow('disk down');
  });
});

// ── createChildRunExecutor：persona 内容 + 编排指令进子 run systemPrompt ──

function makeMemoryStore() {
  const data = new Map<string, SessionData>();
  return {
    data,
    async load(id: string) { return data.get(id) ?? null; },
    async save(id: string, session: SessionData) { data.set(id, session); },
    async list() { return [...data.values()].map((s) => s.meta); },
    async delete(id: string) { void data.delete(id); },
    async exists(id: string) { return data.has(id); },
  };
}

describe('createChildRunExecutor persona wiring', () => {
  const request = {
    delegationId: 'del-p1',
    childSessionId: 'cs-p1',
    childRunId: 'run-p1',
    from: { agentId: 'main', sessionId: 's', runId: 'r' },
    to: { agentId: 'worker' },
    task: 't',
    title: 'T-p1',
    input: 'i',
    context: 'clean' as const,
    schemaVersion: DELEGATION_SCHEMA_VERSION,
  };

  it('composes resolved persona content + directive into the child systemPrompt (§9.4)', async () => {
    const seen: { config?: { systemPrompt?: string } } = {};
    const store = makeMemoryStore();
    const port = new RunnerChildRunPort({
      resolve: () => ({
        runner: {
          async *handle(_s: string, _i: unknown, runConfig: unknown, _sig?: AbortSignal): AsyncGenerator<AgentEvent> {
            seen.config = runConfig as { systemPrompt?: string };
            yield { type: 'step.end', timestamp: Date.now(), agentId: 'worker', sessionId: 's', data: { content: 'ok' } } as never;
          },
        },
        store,
      }),
    });
    // 静态回退故意给出不同内容：resolvePersona 必须赢（回归：两通道不得混用）
    const exec = createChildRunExecutor(
      port,
      { persona: 'stale fallback' },
      async () => 'You are a dedicated tester.',
    );

    const result = await exec(request);
    expect(result.status).toBe('completed');

    const prompt = seen.config?.systemPrompt ?? '';
    expect(prompt).toContain('You are a dedicated tester.');
    expect(prompt).toContain(DEFAULT_DELEGATION_DIRECTIVE);
    expect(prompt).toContain('Delegating parent: main');
    expect(prompt).not.toContain('stale fallback');
  });

  it('falls back to options.persona when no resolver is provided', async () => {
    const seen: { config?: { systemPrompt?: string } } = {};
    const store = makeMemoryStore();
    const port = new RunnerChildRunPort({
      resolve: () => ({
        runner: {
          async *handle(_s: string, _i: unknown, runConfig: unknown, _sig?: AbortSignal): AsyncGenerator<AgentEvent> {
            seen.config = runConfig as { systemPrompt?: string };
            yield { type: 'step.end', timestamp: Date.now(), agentId: 'worker', sessionId: 's', data: { content: 'ok' } } as never;
          },
        },
        store,
      }),
    });
    const exec = createChildRunExecutor(port, { persona: 'static persona' });

    await exec(request);
    expect(seen.config?.systemPrompt).toContain('static persona');
    expect(seen.config?.systemPrompt).toContain(DEFAULT_DELEGATION_DIRECTIVE);
  });
});

// ── wiring 桥接：attach → dispatch 全链路（persona 从子 runner 派生） ──

describe('delegation wiring derives persona from the attached runner', () => {
  const CTX = makeToolContext({ agentId: 'main', sessionId: 's-parent', runId: 'r-1' });

  /** 最小 fake runner：resolvePersonaNow + handle + attach 生命周期钩子 */
  function makePersonaRunner(
    persona: () => Promise<string>,
    seen: { config?: { systemPrompt?: string } },
  ) {
    return {
      setDelegationDeliveryAck() {},
      setSteeringProvider() {},
      resolvePersonaNow: persona,
      async *handle(
        _s: string,
        _i: unknown,
        runConfig: unknown,
        _sig?: AbortSignal,
      ): AsyncGenerator<AgentEvent> {
        seen.config = runConfig as { systemPrompt?: string };
        yield {
          type: 'step.end',
          timestamp: Date.now(),
          agentId: 'worker',
          sessionId: 's',
          data: { content: 'ok' },
        } as never;
      },
    };
  }

  async function dispatchTo(runtime: ReturnType<typeof createDelegationRuntime>) {
    const tools = createDelegationTools(runtime.service);
    const byName = Object.fromEntries(tools.map((t) => [t.definition.name, t]));
    return byName.delegate_dispatch.handler(
      { agent: 'worker', title: 'T', task: 't', input: 'i' },
      CTX,
    );
  }

  it('attach → dispatch：子 handle 收到的 systemPrompt 含 runner 现解析的 persona', async () => {
    const seen: { config?: { systemPrompt?: string } } = {};
    const runtime = createDelegationRuntime({});
    runtime.attach({
      agentId: 'worker',
      agent: {} as never,
      runner: makePersonaRunner(async () => 'You are a dedicated tester.', seen) as never,
      store: makeMemoryStore(),
    });

    await dispatchTo(runtime);
    await vi.waitFor(() => {
      expect(seen.config?.systemPrompt ?? '').toContain('You are a dedicated tester.');
    });
    expect(seen.config?.systemPrompt).toContain(DEFAULT_DELEGATION_DIRECTIVE);
    expect(seen.config?.systemPrompt).toContain('Delegating parent: main');
    runtime.dispose();
  });

  it('persona 解析失败降级为无 persona，委派仍交付（不整单失败）', async () => {
    const seen: { config?: { systemPrompt?: string } } = {};
    const runtime = createDelegationRuntime({});
    runtime.attach({
      agentId: 'worker',
      agent: {} as never,
      runner: makePersonaRunner(async () => {
        throw new Error('disk down');
      }, seen) as never,
      store: makeMemoryStore(),
    });

    const result = await dispatchTo(runtime) as { ok: boolean };
    expect(result.ok).toBe(true);
    await vi.waitFor(() => {
      expect(seen.config?.systemPrompt ?? '').toContain(DEFAULT_DELEGATION_DIRECTIVE);
    });
    // 降级面：失败不得冒充内容进 prompt，任务照常交付
    expect(seen.config?.systemPrompt).not.toContain('disk down');
    runtime.dispose();
  });
});
