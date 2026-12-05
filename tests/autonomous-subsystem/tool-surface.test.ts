/**
 * 子系统工具面 —— 进程工具全集语义（回归）。
 *
 * 背景：full 曾硬编码 listForAgent('default')、subset 用 getTool(name) 只查全局层，
 * 导致「按 agent 挂载的插件工具」对子系统不可见（除非 agent 恰好叫 default），
 * subset 缺名还静默跳过。子系统服务所有 agent：工具面 = 全局 ∪ 所有 agent 级挂载，
 * 且刻意不套主 agent 的 tools.allow。
 */
import { describe, it, expect, vi, afterEach } from 'vitest';
import { SubsystemRuntime } from '@octopi-agent/engine/harness/collaboration/autonomous-subsystem/runtime.js';
import { DefaultToolBus } from '@octopi-agent/engine/harness/extension/plugin-ecosystem/tools/tool-bus.js';
import { DefaultEventBus } from '@octopi-agent/core/primitives/event-bus.js';
import type { SubsystemSpec } from '@octopi-agent/engine/harness/collaboration/autonomous-subsystem/types.js';
import type { RegisteredTool } from '@octopi-agent/core/types.js';
import type { ModelProvider, LLMRequest, LLMResponse } from '@octopi-agent/core/interfaces/model-provider.js';

function tool(name: string): RegisteredTool {
  return {
    definition: { name, description: name, parameters: {} },
    handler: async () => 'ok',
  } as unknown as RegisteredTool;
}

function capturingProvider(captured: LLMRequest[]): ModelProvider & { chat: ReturnType<typeof vi.fn> } {
  const chat = vi.fn(async (req: LLMRequest): Promise<LLMResponse> => {
    captured.push(req);
    return {
      content: JSON.stringify({ signals: [], acts: [] }),
      model: req.model ?? 'x',
      finishReason: 'stop',
    };
  });
  return {
    name: 'mock',
    chat,
    stream: async function* () {},
    isAvailable: async () => true,
    getModelInfo: () => null,
    getModelInfos: () => [],
  } as never;
}

function makeSpec(overrides?: Partial<SubsystemSpec>): SubsystemSpec {
  return {
    id: 'tool-surface-sub',
    name: 'Tool Surface Subsystem',
    description: 'test',
    sense: { source: 'eventBus', filter: { events: ['tool.test'] }, isolation: 'structured' },
    think: {
      strategy: 'deterministic',
      implementation: 'llm',
      systemPrompt: 'You are a subsystem.',
    },
    act: { mode: 'none' },
    signal: { severity: 'info', channel: ['event'] },
    boundary: { visibility: 'structured', authority: 'observe', security: 'sandboxed' },
    tools: { mode: 'none' },
    session: { mode: 'ephemeral', scope: 'session' },
    ...overrides,
  } as SubsystemSpec;
}

describe('SubsystemRuntime tool surface (process-wide universe)', () => {
  const runtimes: SubsystemRuntime[] = [];

  afterEach(() => {
    for (const r of runtimes) r.dispose();
    runtimes.length = 0;
  });

  function buildRuntime(bus: DefaultToolBus, captured: LLMRequest[]) {
    const events = new DefaultEventBus();
    const runtime = new SubsystemRuntime({
      securityEnforcement: { l4Available: true },
      deps: {
        model: capturingProvider(captured),
        events,
        errorStrategy: {} as any,
        mainTools: bus,
      },
    });
    runtimes.push(runtime);
    return { runtime, events };
  }

  it('full: includes agent-level mounted tools regardless of agent id (regression: hardcoded "default")', async () => {
    const bus = new DefaultToolBus();
    bus.register(tool('glob_tool'));
    bus.registerForAgent('Website-Coder', tool('mounted_tool'));

    const captured: LLMRequest[] = [];
    const { runtime, events } = buildRuntime(bus, captured);
    runtime.register(makeSpec({ tools: { mode: 'full' } }));

    events.emit({ type: 'tool.test', timestamp: Date.now() });

    await vi.waitFor(() => expect(captured.length).toBe(1));
    const names = (captured[0]!.tools ?? []).map((t) => t.function.name).sort();
    expect(names).toEqual(['glob_tool', 'mounted_tool']);
  });

  it('subset: resolves agent-level mounted tools (regression: global-only lookup)', async () => {
    const bus = new DefaultToolBus();
    bus.register(tool('glob_tool'));
    bus.registerForAgent('Ops', tool('mounted_tool'));

    const captured: LLMRequest[] = [];
    const { runtime, events } = buildRuntime(bus, captured);
    runtime.register(makeSpec({ tools: { mode: 'subset', names: ['mounted_tool'] } }));

    events.emit({ type: 'tool.test', timestamp: Date.now() });

    await vi.waitFor(() => expect(captured.length).toBe(1));
    const names = (captured[0]!.tools ?? []).map((t) => t.function.name);
    expect(names).toEqual(['mounted_tool']);
  });

  it('subset: missing tool name fails loud instead of silent skip', async () => {
    const bus = new DefaultToolBus();
    bus.register(tool('glob_tool'));

    const captured: LLMRequest[] = [];
    const { runtime, events } = buildRuntime(bus, captured);

    const errors: string[] = [];
    events.on('subsystem.error', (e) => {
      errors.push(String((e.data as { error?: string })?.error ?? ''));
    });

    runtime.register(makeSpec({ tools: { mode: 'subset', names: ['glob_tool', 'ghost_tool'] } }));

    events.emit({ type: 'tool.test', timestamp: Date.now() });

    await vi.waitFor(() => expect(errors.length).toBeGreaterThan(0));
    expect(errors[0]).toContain('subsystem_tools_unresolved');
    expect(errors[0]).toContain('ghost_tool');
    // 失败即整次执行失败：不得降级成「少个工具继续跑」
    expect(captured.length).toBe(0);
  });
});
