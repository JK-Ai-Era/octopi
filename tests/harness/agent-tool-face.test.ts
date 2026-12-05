/**
 * Agent 工具面准入（config 面 tools.allow/deny 在 Agent 层生效）。
 *
 * 修复②：策略过滤原先只活在 Runner（filterToolsForSessionRights），裸
 * `agent.run()` 拿到过滤前的全量工具面。现在 Agent 的 run() 工具面走同一单源
 * 判定（isToolFacePermitted）——config 创建的 agent 两条路径同口径。
 */
import { describe, it, expect, vi } from 'vitest';
import { Agent } from '@octopi-agent/engine/harness/run/agent/index.js';
import type { AgentTool } from '@octopi-agent/core/loop/types.js';
import type { ToolSource, RegisteredTool } from '@octopi-agent/core/types.js';
import type {
  ModelProvider,
  LLMRequest,
  LLMResponse,
} from '@octopi-agent/core/interfaces/model-provider.js';
import { AgentBuilder, DefaultErrorStrategy } from '@octopi-agent/engine/harness/agent/builder.js';
import { wireAgentBuilder } from '@octopi-agent/engine/harness/agent/wire-agent-builder.js';
import type { PluginToolRecord } from '@octopi-agent/engine/harness/extension/plugin-ecosystem/plugins/contribution-registry.js';

function capturingProvider(captured: LLMRequest[]): ModelProvider & { chat: ReturnType<typeof vi.fn> } {
  const chat = vi.fn(async (req: LLMRequest): Promise<LLMResponse> => {
    captured.push(req);
    return { content: 'ok', model: req.model ?? 'x', finishReason: 'stop' };
  });
  return {
    name: 'mock',
    defaultModel: 'mock-model',
    chat,
    stream: async function* () {},
    isAvailable: async () => true,
    getModelInfo: () => null,
    getModelInfos: () => [],
  } as unknown as ModelProvider & { chat: ReturnType<typeof vi.fn> };
}

function harness() {
  return {
    config: {
      planningRetry: { maxAttempts: 0 },
      emptyResponseRetry: { maxAttempts: 0, steerInstruction: '' },
      noopThreshold: 3,
      loopDetection: { enabled: false },
    },
    errorStrategy: new DefaultErrorStrategy(),
  };
}

function agentTool(name: string, source?: ToolSource): AgentTool {
  return {
    name,
    description: name,
    parameters: { type: 'object', properties: {} },
    ...(source ? { source } : {}),
    execute: async (toolCallId: string) => ({ toolCallId, name, content: 'ok', isError: false }),
  };
}

function registeredTool(name: string): RegisteredTool {
  return {
    definition: { name, description: name, parameters: {} },
    handler: async () => 'ok',
  } as unknown as RegisteredTool;
}

async function runFace(agent: Agent, captured: LLMRequest[]): Promise<string[]> {
  agent.setHarness(harness() as never);
  for await (const _ of agent.run()) {
    // drain
  }
  const names = (captured[0]?.tools ?? []).map((t) => t.function.name).sort();
  return names;
}

describe('Agent tool face — toolPolicy at run() (bare agent.run() honours allow/deny)', () => {
  it('narrows the LLM tool face by toolPolicy.allow', async () => {
    const captured: LLMRequest[] = [];
    const provider = capturingProvider(captured);
    const agent = new Agent({
      model: provider,
      systemPrompt: 'x',
      tools: [agentTool('file_read'), agentTool('shell')],
      toolPolicy: { allow: ['file_read'], deny: [] },
    });

    expect(await runFace(agent, captured)).toEqual(['file_read']);
  });

  it('deny wins over allow', async () => {
    const captured: LLMRequest[] = [];
    const provider = capturingProvider(captured);
    const agent = new Agent({
      model: provider,
      systemPrompt: 'x',
      tools: [agentTool('file_read'), agentTool('file_write'), agentTool('shell')],
      toolPolicy: { allow: ['*'], deny: ['shell'] },
    });

    expect(await runFace(agent, captured)).toEqual(['file_read', 'file_write']);
  });

  it('empty allow = fail-closed: no tool reaches the model', async () => {
    const captured: LLMRequest[] = [];
    const provider = capturingProvider(captured);
    const agent = new Agent({
      model: provider,
      systemPrompt: 'x',
      tools: [agentTool('file_read'), agentTool('shell')],
      toolPolicy: { allow: [], deny: [] },
    });

    expect(await runFace(agent, captured)).toEqual([]);
  });

  it('without toolPolicy the mechanism layer keeps the mounted face untouched', async () => {
    const captured: LLMRequest[] = [];
    const provider = capturingProvider(captured);
    const pluginSource: ToolSource = { kind: 'plugin', origin: 'p', trustLevel: 'third-party' };
    const agent = new Agent({
      model: provider,
      systemPrompt: 'x',
      // 无策略 = 机制层：挂载面即 face；插件工具的授权闸在执行层（plugin-tool-mount 锁定）
      tools: [agentTool('file_read'), agentTool('plugin_tool', pluginSource)],
    });

    expect(await runFace(agent, captured)).toEqual(['file_read', 'plugin_tool']);
  });

  it('with a policy, plugin-source tools need an explicit allow', async () => {
    const pluginSource: ToolSource = { kind: 'plugin', origin: 'p', trustLevel: 'third-party' };

    const denied: LLMRequest[] = [];
    const agentDenied = new Agent({
      model: capturingProvider(denied),
      systemPrompt: 'x',
      tools: [agentTool('builtin_tool'), agentTool('plugin_tool', pluginSource)],
      toolPolicy: { allow: ['builtin_tool'], deny: [] },
    });
    expect(await runFace(agentDenied, denied)).toEqual(['builtin_tool']);

    const allowed: LLMRequest[] = [];
    const agentAllowed = new Agent({
      model: capturingProvider(allowed),
      systemPrompt: 'x',
      tools: [agentTool('builtin_tool'), agentTool('plugin_tool', pluginSource)],
      toolPolicy: { allow: ['*'], deny: [] },
    });
    expect(await runFace(agentAllowed, allowed)).toEqual(['builtin_tool', 'plugin_tool']);
  });
});

describe('config-created agent — spec.tools reaches the Agent face (regression: runner-only filter)', () => {
  it('wireAgentBuilder + build: bare agent.run() enforces spec.tools.allow', async () => {
    const captured: LLMRequest[] = [];
    const primary = capturingProvider(captured);
    const builder = new AgentBuilder().tools(registeredTool('file_read'), registeredTool('shell'));

    await wireAgentBuilder(builder, {
      model: primary,
      agentId: 'default',
      providers: new Map([['mock', primary]]),
      tools: { allow: ['file_read'], deny: [] },
    });

    const built = await builder.build({ autoLoadSubsystems: false });
    expect(await runFace(built.agent as Agent, captured)).toEqual(['file_read']);
  });

  it('wireAgentBuilder + build: missing tools = deny-all on the Agent face too', async () => {
    const captured: LLMRequest[] = [];
    const primary = capturingProvider(captured);
    const builder = new AgentBuilder().tools(registeredTool('file_read'), registeredTool('shell'));

    await wireAgentBuilder(builder, {
      model: primary,
      agentId: 'default',
      providers: new Map([['mock', primary]]),
    });

    const built = await builder.build({ autoLoadSubsystems: false });
    expect(await runFace(built.agent as Agent, captured)).toEqual([]);
  });

  it('bare agent.run() executes a policy-allowed plugin tool (execution gate sees the policy — review M1)', async () => {
    const handler = vi.fn(async () => ({ echoed: true }));
    const record: PluginToolRecord = {
      pluginId: 'acme.search',
      definition: {
        name: 'acme_echo',
        description: 'Echo through a plugin',
        parameters: { text: { type: 'string', description: 'Text', required: true } },
        capabilities: ['egress'],
      },
      handler,
      optional: false,
    };

    let call = 0;
    const chat = vi.fn(async (req: LLMRequest): Promise<LLMResponse> => {
      call += 1;
      if (call === 1) {
        return {
          content: '',
          model: 'm',
          finishReason: 'tool_calls',
          toolCalls: [{ id: 'c1', name: 'acme_echo', arguments: { text: 'hi' } }],
        };
      }
      return { content: 'ok', model: 'm', finishReason: 'stop' };
    });
    const provider = {
      name: 'mock',
      defaultModel: 'm',
      chat,
      stream: async function* () {},
      isAvailable: async () => true,
      getModelInfo: () => null,
      getModelInfos: () => [],
    } as unknown as ModelProvider;

    const builder = new AgentBuilder().model(provider).pluginTools([record]);
    await wireAgentBuilder(builder, {
      model: provider,
      agentId: 'default',
      providers: new Map([['mock', provider]]),
      tools: { allow: ['*'], deny: [] },
    });
    const built = await builder.build({ autoLoadSubsystems: false });

    const agent = built.agent as Agent;
    agent.setHarness(harness() as never);
    for await (const _ of agent.run()) {
      // drain
    }

    // 修复前：runScope.toolRuntime 不带策略 → 执行闸拿 undefined 策略误拒已放行插件工具
    expect(handler).toHaveBeenCalled();
  });
});
