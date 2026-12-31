/**
 * Agent — Harness 层运行时门面
 *
 * 职责：
 * - 持有 AgentContext（消息 / 工具 / systemPrompt）
 * - 持有 AgentLoopConfig 与 ReliabilityHarness
 * - `run()` = runAgentWithReliability：**唯一推荐入口**，自带可靠性包装
 *
 * 分层：Loop 只提供 agentLoop 纯函数；Agent 作为可运行门面住在 Harness，
 * 因此可以合法依赖 reliability，而不让 Loop 反向依赖策略。
 */

import type { Message } from '@octopi-agent/core/types.js';
import type { ContextCompactSnapshot } from '../../context/types.js';
import type { ModelProvider } from '@octopi-agent/core/interfaces/model-provider.js';
import type {
  AgentContext,
  AgentLoopConfig,
  AgentLoopEvent,
  AgentTool,
} from '@octopi-agent/core/loop/types.js';
import type { ReliabilityHarness } from '../reliability/run-agent.js';
import { runAgentWithReliability } from '../reliability/run-agent.js';
import { withResolvedModel } from '../model/run-scope.js';
import { withRunScope } from '../run-scope.js';
import { clampThinkingLevel } from '../../shared/types/thinking-level.js';
import { integrateAgentHooks, voteAgentToolCall, withAgentRunHooks } from '../../extension/plugin-ecosystem/hooks/run-integration.js';
import { isToolFacePermitted } from '../../extension/plugin-ecosystem/tools/plugin-tool.js';
import type { ExtensionHookPort } from '../../extension/plugin-ecosystem/hooks/types.js';
import type { ResolvedModel } from '../model/types.js';
import type { HarnessLoopEvent } from '../reliability/harness-events.js';
import { compactStateKey } from '../../context/compact-key.js';

// ── Run 身份 ──

/**
 * Run 身份（afterStep 等跨层回调的显式归属，I1）。
 *
 * 回调触发点可能在 run 的 ALS 窗口之外（runner 事件循环），且共享 Agent 实例上
 * 的 `contextSessionId` 是多会话竞态字段——身份必须由调用方显式携带，禁止环境推断。
 */
export interface RunIdentity {
  sessionId: string;
  agentId: string;
}

// ── Agent 选项 ──

export interface AgentOptions {
  /** 模型提供者（唯一必需的运行时依赖） */
  model: ModelProvider;
  /** 系统提示词 */
  systemPrompt?: string;
  /** 初始工具列表 */
  tools?: AgentTool[];

  /**
   * 工具面准入策略（config 面 `tools.allow/deny`）。
   *
   * 在 `run()` 的工具面上生效（与执行裁决同口径，单源 `isToolFacePermitted`）：
   * config 创建的 agent 无论走 Runner 还是裸 `agent.run()` 都受 allow/deny 约束。
   * 未设置 = 机制层（挂载面即工具面；插件工具的授权闸在执行层，见 plugin-tool）。
   */
  toolPolicy?: import('@octopi-agent/core/types.js').ToolPolicy;

  /**
   * 可靠性装备。可稍后 `setHarness()`；`run()` 前必须已就绪。
   * Builder 组装路径会注入完整 harness。
   */
  harness?: ReliabilityHarness;

  // ── 消息格式边界 ──
  convertToLlm?: AgentLoopConfig['convertToLlm'];

  // ── 上下文变换 ──
  transformContext?: (messages: Message[], signal?: AbortSignal) => Promise<Message[]>;

  // ── 工具执行回调 ──
  beforeToolCall?: AgentLoopConfig['beforeToolCall'];
  afterToolCall?: AgentLoopConfig['afterToolCall'];
  toolExecution?: 'parallel' | 'sequential';

  // ── 轮次控制回调 ──
  shouldStopAfterStep?: AgentLoopConfig['shouldStopAfterStep'];
  onStepComplete?: AgentLoopConfig['onStepComplete'];
  beforeStep?: AgentLoopConfig['beforeStep'];
  prepareNextStep?: AgentLoopConfig['prepareNextStep'];
  /** Host injection: a narrow extension boundary, not a plugin registry. */
  extensionHooks?: ExtensionHookPort;
  onToolUpdate?: AgentLoopConfig['onToolUpdate'];
  onError?: AgentLoopConfig['onError'];

  // ── 消息队列 ──
  getSteeringMessages?: AgentLoopConfig['getSteeringMessages'];
  getFollowUpMessages?: AgentLoopConfig['getFollowUpMessages'];

  // ── 可观测性 ──
  observer?: AgentLoopConfig['observer'];

  // ── 超时配置 ──
  modelCallIdleTimeoutMs?: number;
  modelCallAbsoluteTimeoutMs?: number;
}

// ── Agent 类 ──

export class Agent {
  private _context: AgentContext;
  private _config: AgentLoopConfig;
  private _harness: ReliabilityHarness | undefined;
  private readonly _extensionHooks?: ExtensionHookPort;
  /**
   * ContextEngine 按 session 维护 CompactState。
   * SessionAwareRunner 在 handle() 开始时注入真实 sessionId，避免多会话串味。
   */
  private _contextSessionId = 'default';
  /** sessionId → 压缩状态快照；Runner 从 Session 播种，assemble 后回写 Session */
  private _sessionCompactStates = new Map<string, ContextCompactSnapshot>();
  private _onAfterStep?: (
    identity: RunIdentity,
    usage?: import('@octopi-agent/core/types/step.js').TokenUsage,
    step?: Message[],
  ) => Promise<void>;
  private _toolPolicy?: import('@octopi-agent/core/types.js').ToolPolicy;
  /** Client Tool 会话可见性；undefined = 全部可见 */
  private _toolVisibilityFilter?: (sessionId: string, toolName: string) => boolean;

  constructor(options: AgentOptions) {
    this._toolPolicy = options.toolPolicy;
    this._context = {
      systemPrompt: options.systemPrompt ?? '',
      messages: [],
      tools: options.tools ?? [],
    };
    this._harness = options.harness;
    this._extensionHooks = options.extensionHooks;
    this._config = {
      model: options.model,
      convertToLlm: options.convertToLlm,
      transformContext: options.transformContext,
      beforeToolCall: options.beforeToolCall,
      afterToolCall: options.afterToolCall,
      onToolUpdate: options.onToolUpdate,
      shouldStopAfterStep: options.shouldStopAfterStep,
      onStepComplete: options.onStepComplete,
      beforeStep: options.beforeStep,
      prepareNextStep: options.prepareNextStep,
      onError: options.onError,
      observer: options.observer,
      getSteeringMessages: options.getSteeringMessages,
      getFollowUpMessages: options.getFollowUpMessages,
      toolExecution: options.toolExecution ?? 'parallel',
      modelCallIdleTimeoutMs: options.modelCallIdleTimeoutMs,
      modelCallAbsoluteTimeoutMs: options.modelCallAbsoluteTimeoutMs,
    };
  }

  // ── 状态与配置访问 ──

  get context(): AgentContext { return this._context; }
  get messages(): Message[] { return this._context.messages; }
  get tools(): AgentTool[] { return this._context.tools ?? []; }
  get model(): ModelProvider { return this._config.model; }
  /**
   * 配置快照（浅拷贝）。改返回值不影响实例；请用 setModel 等 API 变更。
   * 不是 deep-freeze，嵌套引用仍共享。
   */
  get config(): Readonly<AgentLoopConfig> {
    return { ...this._config };
  }
  get harness(): ReliabilityHarness | undefined { return this._harness; }

  // ── 工具管理 ──

  /**
   * 同步 SecurityGuard 未注册工具硬边界名单。
   * Client Tool 等动态注册会经 setTools 进入 tool 面；若不同步，会被
   * DefaultSecurityGuard 以 unauthorized_tool 拦截。
   */
  private syncSecurityRegisteredTools(): void {
    const security = this._harness?.security;
    if (!security?.setRegisteredTools) return;
    security.setRegisteredTools(new Set(this.tools.map((t) => t.name)));
  }

  registerTool(tool: AgentTool): void {
    this._context.tools = [...(this._context.tools ?? []), tool];
    this.syncSecurityRegisteredTools();
  }

  setTools(tools: AgentTool[]): void {
    this._context.tools = [...tools];
    this.syncSecurityRegisteredTools();
  }

  /**
   * 会话级 tool 面可见性（Client Tool：无 live client 则不进 LLM tool 面）。
   * 返回 false 的 tool 对该 session 的 run 隐藏；server tool 不受影响。
   */
  setToolVisibilityFilter(
    filter: ((sessionId: string, toolName: string) => boolean) | undefined,
  ): void {
    this._toolVisibilityFilter = filter;
  }

  /** 本 session 的 tool 列表（含可见性过滤） */
  toolsForSession(sessionId: string): AgentTool[] {
    const tools = this.tools;
    const filter = this._toolVisibilityFilter;
    if (!filter) return tools;
    return tools.filter((t) => filter(sessionId, t.name));
  }

  // ── 动态配置 ──

  setModel(model: ModelProvider): void {
    this._config = { ...this._config, model };
  }

  setSystemPrompt(prompt: string): void {
    this._context.systemPrompt = prompt;
  }

  setHarness(harness: ReliabilityHarness): void {
    this._harness = harness;
    this.syncSecurityRegisteredTools();
  }

  /** 当前 ContextEngine 会话键（多 Session 时由 Runner 注入） */
  get contextSessionId(): string {
    return this._contextSessionId;
  }

  /** 设置 ContextEngine 会话键 */
  setContextSessionId(sessionId: string): void {
    this._contextSessionId = sessionId;
  }

  /**
   * 播种/更新会话压缩状态快照（Runner 从 SessionData 注入）
   *
   * E4：键 = `(sessionId, agentId)`，不按纯 sessionId 共享。
   *
   * @param sessionId - 会话 id
   * @param agentId - 产出/消费该 compact 视图的 agent
   * @param state - 快照；undefined 清除
   */
  setSessionCompactState(
    sessionId: string,
    agentId: string,
    state: ContextCompactSnapshot | undefined,
  ): void {
    const key = compactStateKey(sessionId, agentId);
    if (state && (state.summary || state.lastProactiveMessageCount != null)) {
      this._sessionCompactStates.set(key, { ...state });
    } else {
      this._sessionCompactStates.delete(key);
    }
  }

  /**
   * 读取会话压缩状态快照（E4 键）
   *
   * @param sessionId - 会话 id
   * @param agentId - 目标 agent
   * @returns 快照；无则 undefined
   */
  getSessionCompactState(sessionId: string, agentId: string): ContextCompactSnapshot | undefined {
    return this._sessionCompactStates.get(compactStateKey(sessionId, agentId));
  }

  /**
   * 每轮结束后通知 ContextEngine（afterStep 校准等）。
   *
   * @param fn - 回调 `(identity, usage, step)`：identity = 本 run 权威身份（首位）；
   *   usage = 本步新鲜 usage（可缺，缺则不喂校准）；step = 本轮增量消息。
   *   ⚠️ 2026-11-09 签名变更（Breaking）：identity 插入首位，旧 `(usage, step)` 回调
   *   会静默错位读参，外部注册方须同步迁移（见 CHANGELOG v0.102.10）。
   */
  setOnAfterStep(
    fn?: (
      identity: RunIdentity,
      usage?: import('@octopi-agent/core/types/step.js').TokenUsage,
      step?: Message[],
    ) => Promise<void>,
  ): void {
    this._onAfterStep = fn;
  }

  /**
   * 由 Runner 在 step 结束后调用。
   *
   * @param identity - 本 run 的权威身份（显式传递；调用点在 ALS 窗口外，禁止环境推断）
   * @param usage - 本步新鲜 usage（缺 usage 的失败/重试/中止步传 undefined）
   * @param step - 本轮增量消息
   */
  async notifyAfterStep(
    identity: RunIdentity,
    usage?: import('@octopi-agent/core/types/step.js').TokenUsage,
    step?: Message[],
  ): Promise<void> {
    if (this._onAfterStep) {
      await this._onAfterStep(identity, usage, step);
    }
  }

  /** 动态替换 convertToLlm（ContextEngine 接线等） */
  setConvertToLlm(fn?: AgentLoopConfig['convertToLlm']): void {
    this._config = { ...this._config, convertToLlm: fn };
  }

  /**
   * 动态替换 getSteeringMessages（当前 step 结束后注入的提示）
   *
   * 晚绑定入口：一个 Agent 实例服务多 session，回调必须经
   * `getRunScope()` / `getRunSessionId()` 取**本 Run** 的身份，
   * 不得直接闭包某个 sessionId（否则并发 session 串味，违反 I1）。
   *
   * @param fn - steering 消息提供者；undefined 清除
   */
  setSteeringMessages(fn?: AgentLoopConfig['getSteeringMessages']): void {
    this._config = { ...this._config, getSteeringMessages: fn };
  }

  /** 动态替换 transformContext */
  setTransformContext(fn?: AgentLoopConfig['transformContext']): void {
    this._config = { ...this._config, transformContext: fn };
  }

  /**
   * 运行 Agent（推荐唯一入口）
   *
   * `options.resolvedModel` 为 run 级模型快照（方案 B 收口）：
   * - `config.model` 使用 snapshot.provider
   * - ALS 注入完整 snapshot，convertToLlm/summarize 只读不再 resolve
   *
   * `options.context`（宪法 I1）：本 Run 的 AgentContext 工作区。
   * 生产路径（SessionAwareRunner）必须传入；省略时退回实例上的 `_context`
   * （单测 / 旧 multi-agent 路径）。不得将共享实例当作多 session 工作区。
   *
   * `options.runScope`：本 Run 身份，经 ALS 供 convertToLlm / 工具 / checkpoint 读取。
   *
   * @param signal - 中止信号
   * @param harnessOverride - 临时覆盖 harness
   * @param options - run 级覆盖
   */
  run(
    signal?: AbortSignal,
    harnessOverride?: ReliabilityHarness,
    options?: {
      /** 已解析模型快照（唯一推荐） */
      resolvedModel?: ResolvedModel;
      /** 本 Run 的上下文工作区（I1）；缺省用实例 _context */
      context?: AgentContext;
      /** 本 Run 身份（sessionId/agentId/systemPrompt/toolRuntime） */
      runScope?: import('../run-scope.js').RunScope;
      /** 本 Run 的 steering/followUp 接续；与实例回调组合，不改共享配置。 */
      consumeMessages?: () => Promise<Message[]>;
      /** 只读运行期提示（如委派状态）：只进 steering 接缝，绝不经 followUp 续命。 */
      steeringExtras?: () => Promise<Message[]>;
      /** 本 Run 的工具部分输出通道（tool.exec.update 展示事件的发射端） */
      onToolUpdate?: AgentLoopConfig['onToolUpdate'];
      /** E3 per-run 配额注入：剩余配额天花板 + quota 人话（透传 runAgentWithReliability） */
      policyUnits?: {
        maxCost?: number;
        maxUncachedInputTokens?: number;
        maxOutputTokens?: number;
        maxLlmCalls?: number;
      };
      policyMessage?: string;
      /** @deprecated 旧路径：仅绑定 provider */
      model?: ModelProvider;
      /** @deprecated 旧路径：仅窗口 */
      contextWindow?: number;
    },
  ): AsyncGenerator<HarnessLoopEvent> {
    const harness = harnessOverride ?? this._harness;
    if (!harness) {
      throw new Error(
        'Agent.run() requires a ReliabilityHarness. Pass it to the constructor or call setHarness() first.',
      );
    }
    const resolved = options?.resolvedModel;
    const loopModel = resolved?.provider ?? options?.model;
    const config: AgentLoopConfig = {
      ...this._config,
      ...(loopModel ? { model: loopModel } : {}),
      ...(options?.onToolUpdate ? { onToolUpdate: options.onToolUpdate } : {}),
      ...(options?.consumeMessages || options?.steeringExtras ? (() => {
        const consume = options.consumeMessages;
        const extras = options.steeringExtras;
        return {
          getSteeringMessages: async () => [
            ...(consume ? await consume() : []),
            ...(extras ? await extras() : []),
            ...(this._config.getSteeringMessages ? await this._config.getSteeringMessages() : []),
          ],
          getFollowUpMessages: async () => [
            // followUp 是「续命」接缝：只喂真实输入；只读提示（ephemeral）
            // 绝不能出现在这里——否则 run 会被状态快照无限续命（评审 F1）
            ...((consume ? await consume() : [])).filter((m) => m.ephemeral !== true),
            ...(this._config.getFollowUpMessages ? await this._config.getFollowUpMessages() : []),
          ],
        };
      })() : {}),
    };
    // 工具面准入（SEC-2 单源 isToolFacePermitted）：config 面 tools.allow/deny 在
    // Agent 层即生效——裸 agent.run() 与 Runner 同口径；session ACL 仍由 Runner 在其上
    // 求交。**仅在策略声明时过滤**：无 toolPolicy = 机制层（挂载面即 face，插件工具的
    // 授权闸在执行层）。不改写宿主传入的 context（I1），仅换本 run 的工具面。
    const rawContext = options?.context ?? this._context;
    const context: AgentContext =
      this._toolPolicy !== undefined && rawContext.tools && rawContext.tools.length > 0
        ? {
            ...rawContext,
            tools: rawContext.tools.filter((t) =>
              isToolFacePermitted(t.name, t.source, this._toolPolicy),
            ),
          }
        : rawContext;
    const runScope: import('../run-scope.js').RunScope = {
      sessionId: options?.runScope?.sessionId ?? this._contextSessionId,
      agentId: options?.runScope?.agentId ?? harness.agentId ?? 'default',
      runId: options?.runScope?.runId,
      principal: options?.runScope?.principal,
      prompt: options?.runScope?.prompt,
      resolvedModel: resolved,
      resolveConfiguredModel: options?.runScope?.resolveConfiguredModel,
      thinkingLevel: options?.runScope?.thinkingLevel,
      extensionSnapshotBudgetTokens: options?.runScope?.extensionSnapshotBudgetTokens,
      iteration: options?.runScope?.iteration,
      systemPrompt: options?.runScope?.systemPrompt ?? context.systemPrompt,
      // 与请求工具面同源：ContextEngine 的请求视图（RequestView.tools）由同一批
      // AgentTool 解析；loop 以视图为准，仅在旧签名（数组）时回落
      // buildToolDefinitions(currentContext.tools)。
      // M-6：活读（getter）而非快照——beforeStep 可 Object.assign 替换 tools 数组，
      // 快照会让估算按 run 起点工具面、请求按 run 中途工具面（错位估算 = 毒样本）。
      // Nit 3（评审 del-e1ee43ef）：不回退 options.runScope.tools——那是「宿主宣告清单」，
      // 请求实发的是 context.tools，分叉即毒样本；runScope.tools 仅是外部 withRunScope
      // 桥接场景的携带字段（builder 读 scope?.tools ?? []），不参与 agent.run 估算口径。
      get tools(): AgentTool[] | undefined {
        return context.tools;
      },
      grounding: options?.runScope?.grounding,
      toolRuntime: options?.runScope?.toolRuntime,
      agentRevision: options?.runScope?.agentRevision,
      taskSnapshot: options?.runScope?.taskSnapshot,
    };

    const hookState = integrateAgentHooks(this._extensionHooks, config, () => runScope);
    if (hookState) {
      const existingBeforeToolCall = config.beforeToolCall;
      config.prepareToolArguments = hookState.callbacks().prepareToolArguments;
      config.onToolCallComplete = hookState.callbacks().onToolCallComplete;
      config.beforeToolCall = async (ctx, toolSignal) => {
        const existing = await existingBeforeToolCall?.(ctx, toolSignal);
        if (existing?.block) return existing;
        return voteAgentToolCall(
          this._extensionHooks,
          ctx,
          hookState.originalToolParams,
          toolSignal,
        );
      };
      config.beforeStep = hookState.callbacks().beforeStep;
      config.onStepComplete = hookState.callbacks().onStepComplete;
      config.transformLlmMessages = hookState.transformLlmMessages.bind(hookState);
    }
    // Host policy（arch/thinking-level.md）：runScope.thinkingLevel 是本 Run 的思考策略——
    // 首步播种为 loop 初始值，并作为 beforeStep（含插件 transform）动态切换的 ceiling：
    // 只能收紧，放宽钳回 ceiling。未配置（undefined）= 不管理，维持插件自由切换。
    const hostThinking = runScope.thinkingLevel;
    if (hostThinking !== undefined) {
      const innerBeforeStep = config.beforeStep;
      let thinkingSeeded = false;
      config.beforeStep = async (ctx) => {
        const update = await innerBeforeStep?.(ctx);
        const requested = update?.thinkingLevel;
        const clamped = requested === undefined ? undefined : clampThinkingLevel(hostThinking, requested);
        if (thinkingSeeded && clamped === requested) return update;
        thinkingSeeded = true;
        return { ...update, thinkingLevel: clamped ?? hostThinking };
      };
    }
    let gen = runAgentWithReliability(context, config, harness, signal, {
      toolRuntime: runScope.toolRuntime,
      ...(options?.policyUnits ? { policyUnits: options.policyUnits } : {}),
      ...(options?.policyMessage ? { policyMessage: options.policyMessage } : {}),
    });
    gen = withRunScope(runScope, gen);
    gen = withAgentRunHooks(this._extensionHooks, runScope, context, signal, gen);
    if (resolved) {
      return withResolvedModel(resolved, gen);
    }
    // 兼容：无完整 snapshot 时仍进入模型 ALS
    if (options?.model) {
      const fallbackSnapshot: ResolvedModel = {
        ref: `${options.model.name}/${options.model.defaultModel ?? ''}`,
        providerName: options.model.name,
        modelName: options.model.defaultModel ?? '',
        provider: options.model,
        contextWindow: options.contextWindow,
        source: options.contextWindow != null ? 'config' : 'unknown',
        known: options.contextWindow != null,
        isOverride: false,
      };
      return withResolvedModel(fallbackSnapshot, gen);
    }
    return withResolvedModel(undefined, gen);
  }
}

/** 供需要纯 Loop 事件类型的调用方引用 */
export type { AgentLoopEvent };
