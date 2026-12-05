/**
 * Autonomous Subsystem — SubsystemRuntime
 *
 * 核心运行时，管理子系统的注册、触发、执行和生命周期。
 * 替代旧的 AgentRuntime。
 *
 * @module autonomous-subsystem/runtime
 */

import type { EventBus, AgentEvent } from '@octopi-agent/core/primitives/event-bus.js';
import type { PulseSpec } from '../../activation/run-protocol.js';
import type { RegisteredTool, Message } from '@octopi-agent/core/types.js';
import { setTimeout as delay } from 'node:timers/promises';
import { SubsystemTimeoutError } from './errors.js';
import { TokenBudgetExceededError } from './think/executor.js';
import type { ModelProvider } from '@octopi-agent/core/interfaces/model-provider.js';
import type { ErrorStrategy } from '@octopi-agent/core/interfaces/error-strategy.js';
import { randomUUID } from 'node:crypto';
import type {
  SubsystemSpec,
  SubsystemInput,
  SubsystemOutput,
  SubsystemRun,
  AgentContext,
  SenseContext,
  Signal,
  ActResult,
  ActMode,
  InjectedDependencies,
  SubsystemHandler,
} from './types.js';
import { SenseEngine } from './sense/engine.js';
import { MetricsStore } from './sense/metrics.js';
import { SessionLifecycleBridge } from './sense/session-lifecycle-bridge.js';
import { ThinkExecutor } from './think/executor.js';
import type { ThinkExecutorConfig } from './think/executor.js';
import { ModelResolver } from './think/model-resolver.js';
import {
  createSubsystemLLMPort,
  DEP_LLM_PORT,
  DEP_RESOLVED_MODEL,
  DEP_RESOLVED_MODELS,
  DEP_SUBSYSTEM_PROMPT,
} from './think/llm-port.js';
import { estimateTextTokens } from '../../context/index.js';
import type { ModelLevelMap } from './types.js';
import { SignalBus } from './signal/bus.js';
import { SubsystemSessionManager } from './session/manager.js';
import { AuditWriter } from './audit/writer.js';
import { validateSubsystemSpec, type SecurityEnforcementContext } from './boundary/validator.js';
import { buildAgentInput } from './sense/input-builder.js';

// ── Trigger result ──

/** 子系统运行终态（与 SubsystemRun.status 对齐） */
export type SubsystemRunStatus = 'success' | 'failed' | 'timeout' | 'degraded';

/**
 * API trigger 结果
 * - `triggered: false` — 未进入执行（未注册 / condition 拒绝 / 并发拒绝）
 * - `triggered: true`  — 已执行；`status` 为 run 终态（failed/timeout 不应视为业务成功）
 */
export type SubsystemTriggerResult =
  | { triggered: false; status?: undefined }
  | { triggered: true; status: SubsystemRunStatus };

// ── SharedDeps ──

export interface SharedDeps {
  /** 主 provider 实例（resolved 未指名 provider / 未命中时回退） */
  model: ModelProvider;
  events: EventBus;
  errorStrategy: ErrorStrategy;
  mainTools: import('@octopi-agent/core/interfaces/tool-bus.js').ToolBus;
  modelLevels?: ModelLevelMap;
  /** 按名选择 provider（`think.model: "provider/model"` / levels.primary 的 provider 段） */
  providers?: Map<string, ModelProvider>;
  /** 依赖注入注册表：名称 → 实现实例，供 runtimeInject.requires 解析 */
  injectRegistry?: Map<string, unknown>;
}

// ── RegisteredSubsystem ──

interface RegisteredSubsystem {
  spec: SubsystemSpec;
  concurrency: number;
}

// ── SubsystemRuntimeConfig ──

export interface SubsystemRuntimeConfig {
  deps: SharedDeps;
  auditDir?: string;
  /** 归属租户（arch/multi-tenancy.md §4）；透传 AuditWriter 分区/打标（生产装配接线随 T2） */
  tenantId?: string;
  agentId?: string;
  /** SEC-6 宿主能力声明（必填）：`sandboxed` 声明只有在 L4 可用时才放行 */
  securityEnforcement: SecurityEnforcementContext;
}

// ── SubsystemRuntime ──

export class SubsystemRuntime {
  private deps: SharedDeps;
  private securityEnforcement: SecurityEnforcementContext;
  private senseEngine: SenseEngine;
  private thinkExecutor: ThinkExecutor;
  private signalBus: SignalBus;
  private sessionManager: SubsystemSessionManager;
  private sessionLifecycleBridge: SessionLifecycleBridge;
  private auditWriter?: AuditWriter;
  private modelResolver: ModelResolver;
  private subsystems = new Map<string, RegisteredSubsystem>();
  private mainAgentContext?: AgentContext;
  private runPromises = new Map<string, {
    resolve: (status: SubsystemRunStatus) => void;
    reject: (err: unknown) => void;
    promise: Promise<SubsystemRunStatus>;
  }>();
  private abortTimers: ReturnType<typeof setTimeout>[] = [];
  private activeTimeouts = new Map<string, ReturnType<typeof setTimeout>>();

  constructor(config: SubsystemRuntimeConfig) {
    this.deps = config.deps;
    this.securityEnforcement = config.securityEnforcement;

    this.senseEngine = new SenseEngine({
      events: config.deps.events,
    });

    // levels 缺省为空：think.model 引用未配置的级别名时 fail-loud（见 ModelResolver），
    // 不再用 'default/mini' 这类假缺省静默打错模型。
    this.modelResolver = new ModelResolver({
      levels: config.deps.modelLevels ?? {},
    });

    this.thinkExecutor = new ThinkExecutor({
      modelResolver: this.modelResolver,
      modelProvider: config.deps.model,
      providers: config.deps.providers,
      errorStrategy: config.deps.errorStrategy,
    });

    this.signalBus = new SignalBus({ events: config.deps.events });
    this.sessionManager = new SubsystemSessionManager();
    // 会话生命周期 → metrics（session.lifecycle.* / session.idle.ms / session.extraction.*），
    // schedule 模式条件（ctx 只有 metrics）依赖这些键感知空闲/生命周期。
    // agentId 绑定：共享总线上多 agent 事件不互相污染。
    this.sessionLifecycleBridge = new SessionLifecycleBridge(
      config.deps.events,
      this.senseEngine.metricsStore,
      { agentId: config.agentId },
    );
    config.deps.events.on('session.ended', (event) => {
      const data = (event.data ?? {}) as Record<string, unknown>;
      const agentId = (event.agentId as string) ?? (data.agentId as string);
      const sessionId = (event.sessionId as string) ?? (data.sessionId as string);
      if (agentId && sessionId) {
        this.sessionManager.deleteBySessionId(agentId, sessionId);
      }
    });

    if (config.auditDir) {
      this.auditWriter = new AuditWriter({
        auditDir: config.auditDir,
        agentId: config.agentId,
        tenantId: config.tenantId,
      });
    }
  }

  private cancelPendingAbortTimers(): void {
    for (const timer of this.abortTimers) {
      clearTimeout(timer);
    }
    this.abortTimers.length = 0;
  }

  private createRunTracker(subsystemId: string): {
    resolve: (status: SubsystemRunStatus) => void;
    reject: (err: unknown) => void;
    promise: Promise<SubsystemRunStatus>;
  } {
    let resolve!: (status: SubsystemRunStatus) => void;
    let reject!: (err: unknown) => void;
    const promise = new Promise<SubsystemRunStatus>((res, rej) => {
      resolve = res;
      reject = rej;
    });
    const tracker = { resolve, reject, promise };
    this.runPromises.set(subsystemId, tracker);
    return tracker;
  }

  private completeRunTracker(
    subsystemId: string,
    tracker: { resolve: (status: SubsystemRunStatus) => void; reject: (err: unknown) => void },
    status: SubsystemRunStatus,
  ): void {
    this.runPromises.delete(subsystemId);
    tracker.resolve(status);
  }

  private isTimeoutError(err: Error): boolean {
    return err instanceof SubsystemTimeoutError || err.name === 'SubsystemTimeoutError';
  }

  private isTokenBudgetError(err: Error): boolean {
    return err instanceof TokenBudgetExceededError || err.name === 'TokenBudgetExceededError';
  }

  private buildInterruptedOutput(status: 'timeout' | 'degraded' | 'success', degradeOn: 'timeout' | 'error' | 'both'): SubsystemOutput {
    const shouldDeliverSignal = status === 'timeout'
      ? degradeOn === 'error' || degradeOn === 'both'
      : true;

    const action = status === 'timeout' ? 'alert' : 'suggest';
    const reason = status === 'timeout'
      ? 'Subsystem execution timed out before completion.'
      : 'Subsystem execution interrupted due to token budget constraints.';

    if (!shouldDeliverSignal) {
      return { signals: [] };
    }

    return {
      signals: [
        {
          action,
          reason,
          confidence: 0,
          data: { status },
        },
      ],
    } satisfies SubsystemOutput;
  }

  // ── Public API ──

  /** 获取 MetricsStore（供主循环注入指标） */
  get metrics(): MetricsStore {
    return this.senseEngine.metricsStore;
  }

  /** 获取 SignalBus（供主循环消费信号） */
  get signals(): SignalBus {
    return this.signalBus;
  }

  /** 设置主 Agent 上下文引用 */
  setMainAgentContext(ctx: AgentContext): void {
    this.mainAgentContext = ctx;
  }

  /**
   * 注册子系统
   *
   * @returns 校验错误，空数组表示注册成功
   */
  register(spec: SubsystemSpec): string[] {
    // 校验
    const errors = validateSubsystemSpec(spec, this.securityEnforcement);
    if (errors.length > 0) {
      return errors.map((e) => `[${e.field}] ${e.message}`);
    }

    if (this.subsystems.has(spec.id)) {
      return [`Subsystem "${spec.id}" already registered`];
    }

    // 静态循环检测：与既有注册集合并后，若新子系统落在环上则拒绝
    const existingSpecs = Array.from(this.subsystems.values()).map((e) => e.spec);
    const cycles = this.senseEngine.detectCycles([...existingSpecs, spec]);
    const cyclesInvolvingNew = cycles.filter((path) => path.includes(spec.id));
    if (cyclesInvolvingNew.length > 0) {
      return cyclesInvolvingNew.map(
        (path) => `cycle detected: ${path.join(' → ')} (declare emits accurately or break the loop)`,
      );
    }

    const entry: RegisteredSubsystem = { spec, concurrency: 0 };
    this.subsystems.set(spec.id, entry);

    // 注册到 SenseEngine
    this.senseEngine.register(spec, (ctx) => {
      this.onTrigger(spec.id, ctx);
    });

    this.deps.events.emit({
      type: 'subsystem.registered',
      timestamp: Date.now(),
      data: { subsystemId: spec.id, name: spec.name },
    });

    return [];
  }

  /**
   * 注册依赖到注入注册表
   *
   * @param name - 依赖名称
   * @param impl - 依赖实现实例
   */
  registerDependency(name: string, impl: unknown): void {
    if (!this.deps.injectRegistry) {
      this.deps.injectRegistry = new Map();
    }
    this.deps.injectRegistry.set(name, impl);
  }

  /**
   * 从注入注册表移除依赖
   */
  unregisterDependency(name: string): void {
    this.deps.injectRegistry?.delete(name);
  }

  /**
   * 注销子系统
   */
  unregister(subsystemId: string): void {
    this.subsystems.delete(subsystemId);
    this.senseEngine.unregister(subsystemId);
  }

  /**
   * 手动触发子系统（API 调用，穿透冷却期）
   *
   * @param senseCtx - 可选 Sense 覆盖（如携带 `eventData.bundle`），与 EventBus 触发同构
   * @returns 是否进入执行 + run 终态；`status: failed|timeout` 不应视为业务成功
   */
  async trigger(subsystemId: string, senseCtx?: Partial<SenseContext>): Promise<SubsystemTriggerResult> {
    let runPromise: Promise<SubsystemRunStatus> | undefined;
    const ctx: SenseContext = {
      metrics: this.metrics.snapshot(),
      agentId: senseCtx?.agentId ?? this.mainAgentContext?.runConfig.agentId,
      sessionId: senseCtx?.sessionId ?? this.mainAgentContext?.runConfig.sessionId,
      ...senseCtx,
    };

    const triggered = this.senseEngine.trigger(subsystemId, ctx, (senseCtxResolved) => {
      this.onTrigger(subsystemId, senseCtxResolved);
      const tracked = this.runPromises.get(subsystemId);
      if (tracked) {
        runPromise = tracked.promise;
      }
    });

    if (!triggered || !runPromise) {
      return { triggered: false };
    }

    const status = await runPromise;
    return { triggered: true, status };
  }

  /**
   * 应用待处理的上下文注入
   */
  applyPendingInjections(messages: Message[]): void {
    this.signalBus.applyPendingContext(messages);
  }

  /**
   * 消费 steering + escalate 队列，生成当前轮次引导文本
   *
   * escalate 优先于 steering。返回 undefined 表示本轮无引导。
   * 消费后队列清空（fire-once）。
   */
  consumePendingGuidance(): string | undefined {
    const escalates = this.signalBus.consumeEscalate();
    const steering = this.signalBus.consumeSteering();
    if (escalates.length === 0 && steering.length === 0) {
      return undefined;
    }

    const format = (entries: typeof escalates): string =>
      entries
        .map((e) => {
          const conf = e.signal.confidence !== undefined ? ` (confidence=${e.signal.confidence})` : '';
          return `- [${e.subsystemId}] ${e.signal.action}${conf}: ${e.signal.reason}`;
        })
        .join('\n');

    const parts: string[] = [];
    if (escalates.length > 0) {
      parts.push(`## Subsystem escalation (priority)\n${format(escalates)}`);
    }
    if (steering.length > 0) {
      parts.push(`## Subsystem steering\n${format(steering)}`);
    }
    return parts.join('\n\n');
  }

  /** 已注册的子系统数量 */
  get subsystemCount(): number {
    return this.subsystems.size;
  }

  /**
   * 清理所有资源
   */
  dispose(): void {
    this.sessionLifecycleBridge.dispose();
    this.cancelPendingAbortTimers();
    this.senseEngine.dispose();
    this.sessionManager.dispose();
    this.signalBus.clear();
  }

  /**
   * 脉搏声明（P0c A′）：schedule 型子系统的周期声明，供装配层聚合为实例级 PulseSpec。
   */
  pulseSpecs(): PulseSpec[] {
    return this.senseEngine.pulseSpecs();
  }

  /**
   * 脉搏入口：gateway 单发驱动一次 schedule tick。key 形态 `subsystem.schedule:<id>`。
   */
  async pulse(key: string): Promise<void> {
    const prefix = 'subsystem.schedule:';
    if (!key.startsWith(prefix)) {
      throw new Error(`subsystem-runtime: unknown pulse key "${key}"`);
    }
    await this.senseEngine.pulseSchedule(key.slice(prefix.length));
  }

  // ── 内部方法 ──

  /**
   * 触发回调（由 SenseEngine 调用）
   */
  private async onTrigger(subsystemId: string, ctx: SenseContext): Promise<void> {
    const entry = this.subsystems.get(subsystemId);
    if (!entry) return;

    // 并发限制
    if (entry.spec.lifecycle?.maxConcurrent &&
        entry.concurrency >= entry.spec.lifecycle.maxConcurrent) {
      return;
    }

    // lifecycle.onTrigger 检查
    if (entry.spec.lifecycle?.onTrigger) {
      if (!entry.spec.lifecycle.onTrigger(ctx)) return;
    }

    entry.concurrency++;
    const startTime = Date.now();
    const runId = `run-${randomUUID().slice(0, 8)}`;

    // 构建输入
    const agentCtx = this.mainAgentContext ?? this.buildFallbackAgentContext();
    const input = buildAgentInput(entry.spec, agentCtx);

    // 通用：SenseContext.eventData 透传到 SubsystemInput.payload
    // （sessionIds/sessionText/reason 等触发负载；bundle 兼容旧键）
    if (ctx.eventData && typeof ctx.eventData === 'object') {
      const eventDataObj = ctx.eventData as Record<string, unknown>;
      if (!input.payload) input.payload = {};
      const payload = input.payload as Record<string, unknown>;
      for (const [k, v] of Object.entries(eventDataObj)) {
        if (k === 'bundle') {
          if (v && typeof v === 'object') payload.sessionExtractBundle = v;
          continue;
        }
        if (payload[k] === undefined) payload[k] = v;
      }
    }

    // 获取会话
    const session = this.sessionManager.getOrCreate(
      subsystemId,
      entry.spec.session,
      agentCtx.runConfig.agentId,
      agentCtx.runConfig.sessionId,
    );

    // 发射开始事件
    this.deps.events.emit({
      type: 'subsystem.start',
      timestamp: Date.now(),
      data: { subsystemId, runId, trigger: ctx },
    });

    entry.spec.lifecycle?.onStart?.();

    const lifecycle = entry.spec.lifecycle;
    const maxDurationMs = lifecycle?.maxDurationMs;
    const existingTimer = this.activeTimeouts.get(subsystemId);
    if (existingTimer) {
      clearTimeout(existingTimer);
      this.activeTimeouts.delete(subsystemId);
    }
    const maxTokens = lifecycle?.maxTokens;
    const degradeOn = lifecycle?.degradeOn ?? 'both';
    const abortController = new AbortController();
    const runTracker = this.createRunTracker(subsystemId);

    if (maxDurationMs && maxDurationMs > 0) {
      const timer = setTimeout(() => {
        abortController.abort(new SubsystemTimeoutError(`Subsystem ${subsystemId} timed out after ${maxDurationMs}ms`));
      }, maxDurationMs);
      this.abortTimers.push(timer);
      this.activeTimeouts.set(subsystemId, timer);
    }

    const run: SubsystemRun = {
      id: runId,
      subsystemId,
      trigger: { source: ctx.eventData ? 'eventBus' : 'manual', data: ctx.eventData, timestamp: startTime },
      input,
      signals: [],
      acts: [],
      durationMs: 0,
      status: 'success',
      timestamp: startTime,
      sessionKey: session.key,
    };

    try {
      const tools = this.resolveTools(entry.spec);

      // 统一注入：认知 prompt + llmPort + 模型解析 + runtimeInject 声明的依赖
      const injectDeps: InjectedDependencies = {};
      const registry = this.deps.injectRegistry;
      if (entry.spec.runtimeInject && registry) {
        for (const depName of entry.spec.runtimeInject.requires) {
          const impl = registry.get(depName);
          if (impl !== undefined) {
            injectDeps[depName] = impl;
          }
        }
      }
      if (entry.spec.metadata?.config && typeof entry.spec.metadata.config === 'object') {
        injectDeps['__subsystem_config__'] = entry.spec.metadata.config;
      }
      if (entry.spec.think.systemPrompt) {
        injectDeps[DEP_SUBSYSTEM_PROMPT] = entry.spec.think.systemPrompt;
      }

      const resolved = this.modelResolver.resolveRef(entry.spec.think.model);
      injectDeps[DEP_RESOLVED_MODEL] = resolved.primary.model;
      injectDeps[DEP_RESOLVED_MODELS] = resolved;
      injectDeps[DEP_LLM_PORT] = createSubsystemLLMPort({
        provider: this.deps.model,
        providers: this.deps.providers,
        modelResolver: this.modelResolver,
        modelRef: entry.spec.think.model,
        cognitivePrompt: entry.spec.think.systemPrompt,
      });

      const result = await this.thinkExecutor.execute(
        entry.spec.think,
        input,
        entry.spec.act.mode,
        tools,
        injectDeps,
        { abortSignal: abortController.signal, tokenBudget: maxTokens },
      );

      run.output = result.output;
      run.tokenUsage = result.tokenUsage ?? this.inferTokenUsage(run.tokenUsage, input, result.output);
      run.durationMs = Date.now() - startTime;

      const actResult = this.processAct(entry.spec.act.mode, result.output);
      if (actResult) {
        run.acts.push(actResult);
      }

      run.signals = result.output.signals;
      this.signalBus.deliver(subsystemId, result.output, entry.spec.signal);

      session.messages.push({
        role: 'user',
        content: JSON.stringify(input),
        timestamp: startTime,
      });
      session.messages.push({
        role: 'assistant',
        content: JSON.stringify(result.output),
        timestamp: Date.now(),
      });
      session.lastAccessAt = Date.now();

      entry.spec.lifecycle?.onComplete?.(result.output);

    } catch (err) {
      const error = err instanceof Error ? err : new Error(String(err));

      if (this.isTimeoutError(error)) {
        run.status = 'timeout';
        run.error = error.message;
        run.durationMs = Date.now() - startTime;
        run.output = this.buildInterruptedOutput('timeout', degradeOn);
        run.signals = run.output.signals;

        this.signalBus.deliver(subsystemId, run.output, entry.spec.signal);
      } else if (this.isTokenBudgetError(error)) {
        run.status = degradeOn === 'error' || degradeOn === 'both' ? 'degraded' : 'success';
        run.error = error.message;
        run.durationMs = Date.now() - startTime;
        run.output = this.buildInterruptedOutput(run.status, degradeOn);
        run.signals = run.output.signals;

        if (run.status === 'degraded') {
          this.signalBus.deliver(subsystemId, run.output, entry.spec.signal);
        }
      } else {
        run.status = 'failed';
        run.error = error.message;
        run.durationMs = Date.now() - startTime;

        this.deps.events.emit({
          type: 'subsystem.error',
          timestamp: Date.now(),
          data: { subsystemId, runId, error: error.message },
        });
      }

      entry.spec.lifecycle?.onError?.(error);

    } finally {
      entry.concurrency--;
      this.cancelPendingAbortTimers();
      const active = this.activeTimeouts.get(subsystemId);
      if (active) {
        clearTimeout(active);
        this.activeTimeouts.delete(subsystemId);
      }
      this.completeRunTracker(subsystemId, runTracker, run.status as SubsystemRunStatus);

      this.auditWriter?.write(run);

      this.deps.events.emit({
        type: 'subsystem.complete',
        timestamp: Date.now(),
        data: { subsystemId, runId, status: run.status, durationMs: run.durationMs },
      });
    }
  }

  /**
   * 无真实 usage 时按启发式 token 估算（与 HeuristicTokenEstimator 同口径）
   */
  private inferTokenUsage(existing: SubsystemRun['tokenUsage'], input: SubsystemInput, output: SubsystemOutput): SubsystemRun['tokenUsage'] {
    if (existing) return existing;

    const promptTokens = estimateTextTokens(JSON.stringify(input));
    const completionTokens = estimateTextTokens(JSON.stringify(output));
    if (promptTokens + completionTokens === 0) return undefined;

    return {
      prompt: promptTokens,
      completion: completionTokens,
      total: promptTokens + completionTokens,
    } satisfies { prompt: number; completion: number; total: number };
  }

  private processAct(actMode: ActMode, output: SubsystemOutput): ActResult | undefined {
    // handler 已提供完整 act（治理类 ops/target）时优先尊重，避免 inject 信号启发式误标 failed
    if (output.act && (output.act.ops?.length || output.act.target)) {
      return {
        ...output.act,
        mode: actMode,
        status: output.act.status ?? 'success',
      };
    }
    if (actMode === 'none') {
      return undefined;
    }

    const blockSignal = output.signals.find((s) => s.action === 'block');
    const replaceSignal = output.signals.find((s) => s.action === 'replace');
    const injectSignals = output.signals.filter((s) => s.action === 'suggest' || s.action === 'alert');

    if (actMode === 'block') {
      return {
        mode: 'block',
        status: blockSignal ? 'success' : 'failed',
        proceed: blockSignal ? false : true,
        result: blockSignal ? { blocked: true, reason: blockSignal.reason } : undefined,
      };
    }

    if (actMode === 'modify') {
      return {
        mode: 'modify',
        status: replaceSignal ? 'success' : 'failed',
        messages: replaceSignal ? [{ role: 'system', content: replaceSignal.reason }] : undefined,
      };
    }

    if (actMode === 'inject') {
      return {
        mode: 'inject',
        status: injectSignals.length > 0 ? 'success' : 'failed',
        messages: injectSignals.map((s) => ({ role: 'system' as const, content: `[${s.action}] ${s.reason}` })),
      };
    }

    return undefined;
  }

  /**
   * 解析子系统的工具集
   *
   * full/subset 取进程工具全集（全局 ∪ 所有 agent 级挂载）——子系统服务所有
   * agent，不绑定单一 agent 的挂载面；也刻意不套主 agent 的 tools.allow（那是
   * runner 的 LLM 工具面策略，子系统有独立职责）。
   */
  private resolveTools(spec: SubsystemSpec): Map<string, RegisteredTool> | undefined {
    switch (spec.tools.mode) {
      case 'none':
        return undefined;
      case 'full':
        return new Map(this.deps.mainTools.listAll().map(t => [t.definition.name, t]));
      case 'subset': {
        const available = new Map(this.deps.mainTools.listAll().map(t => [t.definition.name, t]));
        const result = new Map<string, RegisteredTool>();
        const missing: string[] = [];
        for (const name of spec.tools.names ?? []) {
          const tool = available.get(name);
          if (tool) result.set(name, tool);
          else missing.push(name);
        }
        // fail-loud：缺工具静默跳过会让子系统悄悄少能力（且只在调用时暴露为
        // "模型看不到工具"），宁可在首次执行时显式失败
        if (missing.length > 0) {
          throw new Error(
            `subsystem_tools_unresolved: subsystem "${spec.id}" declares tool(s) not present on the tool bus: ${missing.join(', ')}`,
          );
        }
        return result;
      }
      case 'custom':
        if (!spec.tools.definitions) return undefined;
        return new Map(spec.tools.definitions.map((t) => [t.definition.name, t]));
    }
  }

  private buildFallbackAgentContext(): AgentContext {
    return {
      messages: [],
      runConfig: { systemPrompt: '', agentId: 'main', sessionId: 'main' },
      events: this.deps.events,
    };
  }
}
