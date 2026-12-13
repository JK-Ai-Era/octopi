/**
 * AgentRuntime — 激活宿主
 *
 * 把 Trigger 编译成 0..N 次受监督的 Run。
 * 模型 A：dispatch await 至 Run 结束；无第二执行队列；Source emit 不得 await dispatch。
 *
 * 设计：arch/agent-runtime.md
 */

import type { EventBus } from '@octopi-agent/core/index.js';
import type { AgentEvent } from '@octopi-agent/core/primitives/event-bus.js';
import { CoalesceBuffer } from './coalesce.js';
import { RUN_LEASE_HELD_MARKER } from './run-protocol.js';
import { buildRunRequest, compileMessages, resolveSessionId } from './compiler.js';
import { ExplicitRouter } from './router.js';
import type {
  AgentRouter,
  DispatchResult,
  FanoutDispatchResult,
  RouteTarget,
  RuntimeAgent,
  RuntimeEvent,
  RuntimeEventListener,
  Trigger,
  TriggerRef,
  TriggerSource,
} from './types.js';
import { RuntimeEvents } from './types.js';

/**
 * Trigger → 事件回执用裁剪引用（不含 payload 正文）
 *
 * @param trigger - 完整 trigger
 * @returns 裁剪引用（id/type/agentId/sessionId/metadata）
 */
function toTriggerRef(trigger: Trigger): TriggerRef {
  return {
    id: trigger.id,
    type: trigger.type,
    agentId: trigger.agentId,
    sessionId: trigger.sessionId,
    metadata: trigger.metadata,
  };
}

export interface AgentRuntimeConfig {
  events?: EventBus;
  router?: AgentRouter;
  defaultCoalesceMs?: number;
  coalesceBufferLimit?: number;
  admission?: {
    /**
     * 期望的最大并发 Run。硬闸仍只在 SessionGate；
     * 若与 Gate 不一致仅告警，避免双闸语义分叉。
     */
    expectedMaxConcurrentRuns?: number;
    coalesceBufferLimit?: number;
  };
  /**
   * trigger 的 lease_held 延迟重投（协调面「唤醒」原语）：
   * maxAttempts 缺省 3、delayMs 缺省 2000；human 同样重投（拒可见 + 补达，2026-11-14 插话修复②）。
   */
  wakeupRetry?: {
    maxAttempts?: number;
    delayMs?: number;
  };
}

interface ActiveRun {
  requestId: string;
  agentId: string;
  sessionId: string;
  controller: AbortController;
}

export class AgentRuntime {
  private readonly events?: EventBus;
  private readonly router: AgentRouter;
  private readonly coalesce: CoalesceBuffer;
  private readonly agents = new Map<string, RuntimeAgent>();
  private readonly sources = new Map<string, TriggerSource>();
  /** requestId → ActiveRun（同 session 可有多条，abort 按 session 全杀） */
  private readonly activeRuns = new Map<string, ActiveRun>();
  private readonly listeners = new Set<RuntimeEventListener>();
  private readonly expectedMaxConcurrentRuns?: number;
  private readonly wakeupRetryMax: number;
  private readonly wakeupRetryDelayMs: number;
  private readonly wakeupAttempts = new Map<string, number>();
  private readonly wakeupScheduled = new Set<string>();
  private started = false;

  constructor(config: AgentRuntimeConfig = {}) {
    this.events = config.events;
    this.router = config.router ?? new ExplicitRouter();
    this.expectedMaxConcurrentRuns = config.admission?.expectedMaxConcurrentRuns;
    this.wakeupRetryMax = config.wakeupRetry?.maxAttempts ?? 3;
    this.wakeupRetryDelayMs = config.wakeupRetry?.delayMs ?? 2000;
    this.coalesce = new CoalesceBuffer({
      defaultWindowMs: config.defaultCoalesceMs,
      maxEntries:
        config.admission?.coalesceBufferLimit ?? config.coalesceBufferLimit ?? 256,
    });
  }

  get running(): boolean {
    return this.started;
  }

  /** 当前活跃 Run 数（admission 观测用） */
  get activeRunCount(): number {
    return this.activeRuns.size;
  }

  get admission(): { expectedMaxConcurrentRuns?: number } {
    return { expectedMaxConcurrentRuns: this.expectedMaxConcurrentRuns };
  }

  registerAgent(agent: RuntimeAgent): void {
    this.agents.set(agent.agentId, agent);
  }

  unregisterAgent(agentId: string): void {
    this.agents.delete(agentId);
  }

  listAgents(): Array<{ agentId: string; busy: boolean }> {
    return Array.from(this.agents.keys()).map((agentId) => ({
      agentId,
      busy: Array.from(this.activeRuns.values()).some((r) => r.agentId === agentId),
    }));
  }

  addSource(source: TriggerSource): void {
    this.sources.set(source.id, source);
    if (this.started) {
      void source.start((t) => {
        void this.dispatch(t);
      });
    }
  }

  async start(): Promise<void> {
    if (this.started) return;
    this.started = true;
    if (this.expectedMaxConcurrentRuns !== undefined && this.expectedMaxConcurrentRuns <= 0) {
      console.warn(
        `[AgentRuntime] admission.expectedMaxConcurrentRuns=${this.expectedMaxConcurrentRuns} 无效，已忽略（硬闸仍归 SessionGate）`,
      );
    }
    for (const source of this.sources.values()) {
      await source.start((t) => {
        void this.dispatch(t);
      });
    }
  }

  async stop(): Promise<void> {
    this.started = false;
    for (const source of this.sources.values()) {
      await source.stop().catch(() => {
        // source 停失败不阻塞 Runtime 停机
      });
    }
    for (const run of this.activeRuns.values()) {
      run.controller.abort();
    }
    this.activeRuns.clear();
    this.coalesce.stop();
  }

  /** 中止该 agent+session 下全部活跃 Run（含已入 Runner 锁等待的） */
  abort(agentId: string, sessionId: string): void {
    for (const run of this.activeRuns.values()) {
      if (run.agentId === agentId && run.sessionId === sessionId) {
        run.controller.abort();
      }
    }
  }

  /** 是否存在该 agent+session 的活跃 Run（/stop 文案与竞态观测） */
  hasActiveRun(agentId: string, sessionId: string): boolean {
    for (const run of this.activeRuns.values()) {
      if (run.agentId === agentId && run.sessionId === sessionId) return true;
    }
    return false;
  }

  /**
   * 是否存在该会话的活跃 Run（不看 agent 归属）。
   *
   * @param sessionId - 会话 id
   * @returns 该会话下任一 Run 在途即 true
   */
  hasActiveRunForSession(sessionId: string): boolean {
    for (const run of this.activeRuns.values()) {
      if (run.sessionId === sessionId) return true;
    }
    return false;
  }

  /**
   * 在途 Run 快照（服务重启预检等运维面用）：进程内 activeRuns 的只读投影。
   *
   * 注：执行面在独立进程（run-serve-child）不影响本快照——所有经 dispatch 的 Run
   * （消息/定时/任务/委派触发）都在本进程登记 ActiveRun；但 run 内部子 run 不经
   * dispatch、不在此列（其父会话在列，重启中断必然波及）。
   *
   * @returns 在途 Run 清单（requestId/agentId/sessionId）
   */
  listActiveRuns(): Array<Pick<ActiveRun, 'requestId' | 'agentId' | 'sessionId'>> {
    return Array.from(this.activeRuns.values()).map((run) => ({
      requestId: run.requestId,
      agentId: run.agentId,
      sessionId: run.sessionId,
    }));
  }

  /**
   * 监听 Runtime 事件。
   * - `on(listener)`：全部事件
   * - `on(type, listener)`：按类型过滤（对齐 arch 签名）
   */
  on(listener: RuntimeEventListener): () => void;
  on(type: string, listener: RuntimeEventListener): () => void;
  on(
    typeOrListener: string | RuntimeEventListener,
    maybeListener?: RuntimeEventListener,
  ): () => void {
    if (typeof typeOrListener === 'function') {
      this.listeners.add(typeOrListener);
      return () => {
        this.listeners.delete(typeOrListener);
      };
    }
    const type = typeOrListener;
    const wrapped: RuntimeEventListener = (event) => {
      if (event.type === type) maybeListener?.(event);
    };
    this.listeners.add(wrapped);
    return () => {
      this.listeners.delete(wrapped);
    };
  }

  /** 串行 dispatch 多条 Trigger */
  async dispatchMany(
    triggers: Trigger[],
    options?: import('./types.js').DispatchOptions,
  ): Promise<Array<DispatchResult | FanoutDispatchResult>> {
    const results: Array<DispatchResult | FanoutDispatchResult> = [];
    for (const t of triggers) {
      results.push(await this.dispatch(t, options));
    }
    return results;
  }

  /**
   * 模型 A：await 至 Run 结束（或 skipped / failed / accepted）
   * @param options.onEvent - 转发 Run 事件流（Gateway 流式广播）；不变量 #6
   * @param options.onDelivery - 活跃 Run 接收即回执（早于 Run 结束）
   */
  async dispatch(
    trigger: Trigger,
    options?: import('./types.js').DispatchOptions,
  ): Promise<DispatchResult | FanoutDispatchResult> {
    if (!this.started) {
      this.emitRuntime(RuntimeEvents.TRIGGER_DROPPED, {
        triggerRef: toTriggerRef(trigger),
        triggerId: trigger.id,
        reason: 'runtime_stopped',
      });
      return { status: 'skipped', reason: 'runtime_stopped' };
    }

    this.emitRuntime(RuntimeEvents.TRIGGER_RECEIVED, {
      triggerId: trigger.id,
      type: trigger.type,
      agentId: trigger.agentId,
      sessionId: trigger.sessionId,
    });

    const targets = await this.router.resolve(trigger, this.agents);
    if (targets.length === 0) {
      this.emitRuntime(RuntimeEvents.TRIGGER_DROPPED, {
        triggerRef: toTriggerRef(trigger),
        triggerId: trigger.id,
        reason: 'no_agent',
      });
      return { status: 'skipped', reason: 'no_agent' };
    }

    // 回执恒发一次：fan-out 多 target 时首个去向生效，其余静默
    //（每 target 一帧 accepted 会与 channel/web 的「一次受理」契约冲突）
    let deliveryFired = false;
    const deliveryOptions: import('./types.js').DispatchOptions | undefined = options
      ? {
          ...options,
          onDelivery: (delivery) => {
            if (deliveryFired) return;
            deliveryFired = true;
            options.onDelivery?.(delivery);
          },
        }
      : undefined;

    if (targets.length === 1) {
      const result = await this.dispatchToTarget(trigger, targets[0]!, deliveryOptions);
      // 单目标丢弃也必须留下 TRIGGER_DROPPED（与 fan-out 对称）：
      // 「trigger 未被受理必有 dropped 事件」是委派送达回执（delegation §7.1）
      // 依赖的不变量，缺事件 = 送达回执无法证伪。受理后 run 失败走 RUN_FAILED
      // （消息可能已进父上下文，按已送达处理，不回执）
      if (result.status === 'skipped') {
        this.emitRuntime(RuntimeEvents.TRIGGER_DROPPED, {
          triggerRef: toTriggerRef(trigger),
          triggerId: trigger.id,
          reason: result.reason,
        });
      }
      return result;
    }

    // fan-out：串行；聚合为 FanoutDispatchResult（ran/aborted/failed 均不静默丢弃）
    const results: Array<{ agentId: string; result: DispatchResult }> = [];
    for (const target of targets) {
      const result = await this.dispatchToTarget(trigger, target, deliveryOptions);
      results.push({ agentId: target.agentId, result });
    }

    const anyFailed = results.some((r) => r.result.status === 'failed');
    const anyRan = results.some((r) => r.result.status === 'ran' || r.result.status === 'accepted');
    const allSkipped = results.every((r) => r.result.status === 'skipped');

    if (anyFailed) {
      this.emitRuntime(RuntimeEvents.TRIGGER_DROPPED, {
        triggerRef: toTriggerRef(trigger),
        triggerId: trigger.id,
        reason: 'fanout_partial_failure',
        results: results.map((r) => ({ agentId: r.agentId, status: r.result.status })),
      });
      return { status: 'failed', results };
    }
    if (allSkipped) {
      const reason =
        results[0]?.result.status === 'skipped'
          ? results[0].result.reason
          : 'no_agent';
      this.emitRuntime(RuntimeEvents.TRIGGER_DROPPED, {
        triggerRef: toTriggerRef(trigger),
        triggerId: trigger.id,
        reason,
        results: results.map((r) => ({ agentId: r.agentId, status: r.result.status })),
      });
      return { status: 'skipped', reason };
    }
    // anyRan（含 mixed ran + aborted/skipped）→ ran + 明细
    if (anyRan) {
      return { status: 'ran', results };
    }
    return { status: 'skipped', reason: 'no_agent' };
  }

  /**
   * 唤醒/重试语义收口（协调面「唤醒」原语的跨进程补齐，B）：
   * trigger 被 run 层直拒（RUN_LEASE_HELD_MARKER——同会话并发 run 闸；产生点在
   * 执行前，消息未入上下文）时，按原 Trigger 定向重投至少一次到达。重投走
   * **dispatchToTarget（per-target）**：fan-out 场景只补失败目标，不给已送达
   * 目标重复投递。human 同样重投（宁可重投不可静默丢）：本次 'failed' 原样回到
   * 用户可见面（拒可见），重投成功则补达，渠道回复路由由随行的 onEvent/onDelivery
   * 闭包续上（gateway 侧晚到回复按 retryScheduled 标记开启）。
   *
   * @param trigger - 原 Trigger（唤醒凭证）
   * @param target - 失败的路由目标（重投定向）
   * @param result - dispatch 结果
   * @param onEvent - 原派发的事件闭包（重投续用；human 渠道回复路由依赖它）
   * @param onDelivery - 原派发的投递回执闭包（重投续用）
   * @returns 原结果透传 + retryScheduled 标记（重投在后台进行，不吞本次失败）
   */
  private finalizeDelivery(
    trigger: Trigger,
    target: RuntimeAgent,
    result: DispatchResult,
    onEvent?: (event: AgentEvent) => void,
    onDelivery?: (delivery: 'continued' | 'run') => void,
  ): DispatchResult {
    const key = `${trigger.id}:${target.agentId}`;
    if (result.status === 'failed' && result.error.includes(RUN_LEASE_HELD_MARKER)) {
      const scheduled = this.scheduleWakeupRetry(trigger, target, onEvent, onDelivery);
      return { ...result, retryScheduled: scheduled };
    }
    if (result.status === 'ran' || result.status === 'accepted') {
      this.wakeupAttempts.delete(key);
    }
    return result;
  }

  /** 延迟重投（per-target 定向；attempts 上限后 TRIGGER_DROPPED 落账；同键单飞防重复排程）
   * @returns 是否排程成功（false = 预算耗尽已落账 dropped）
   */
  private scheduleWakeupRetry(
    trigger: Trigger,
    target: RuntimeAgent,
    onEvent?: (event: AgentEvent) => void,
    onDelivery?: (delivery: 'continued' | 'run') => void,
  ): boolean {
    const key = `${trigger.id}:${target.agentId}`;
    if (this.wakeupScheduled.has(key)) return true; // 已排程：不重复排（同键单飞）
    const attempts = this.wakeupAttempts.get(key) ?? 0;
    if (attempts >= this.wakeupRetryMax) {
      this.wakeupAttempts.delete(key);
      this.emitRuntime(RuntimeEvents.TRIGGER_DROPPED, {
        triggerRef: toTriggerRef(trigger),
        triggerId: trigger.id,
        reason: RUN_LEASE_HELD_MARKER,
      });
      return false;
    }
    this.wakeupAttempts.set(key, attempts + 1);
    this.wakeupScheduled.add(key);
    setTimeout(() => {
      this.wakeupScheduled.delete(key);
      void this.dispatchToTarget(trigger, target, { onEvent, onDelivery }).catch(() => {
        // 重投自身的调度失败由下一轮 finalize/DROPPED 落账；这里不吞错——
        // 仅避免 unhandled rejection（dispatch 内部已 fail-loud 事件化）。
      });
    }, this.wakeupRetryDelayMs);
    return true;
  }

  /**
   * 路由目标的活跃 inbox 接收（human 与 delegation signal 共用）。
   * 仅 message / agent_signal 可接续；其余类型与带附件/换模型输入走完整新 Run。
   */
  private async offerToTarget(
    trigger: Trigger,
    target: RuntimeAgent,
    sessionId: string,
    onEvent?: (event: AgentEvent) => void,
  ): Promise<import('./inbox.js').InboxOfferResult> {
    if (!target.dispatcher.inbox) return 'dispatched';
    if (trigger.type !== 'message' && trigger.type !== 'agent_signal') return 'dispatched';
    const [compiledMessage] = compileMessages([trigger]);
    const human = trigger.type === 'message' && trigger.payload.kind === 'user_message';
    const delegationId = trigger.metadata?.delegationId;
    try {
      return await target.dispatcher.inbox.offer({
        agentId: target.agentId,
        sessionId,
        entryId: delegationId ?? trigger.id,
        triggerType: trigger.type,
        human,
        modelOverride: trigger.metadata?.modelOverride,
        modelProvider: trigger.metadata?.modelProvider,
        thinkingLevelOverride: trigger.metadata?.thinkingLevelOverride as
          | import('@octopi-agent/core/types/thinking-level.js').ThinkingLevel
          | undefined,
        trigger,
        onEvent,
        message: compiledMessage,
        onAdmitted: (delivery) => {
          try {
            this.emitRuntime(RuntimeEvents.INBOX_ADMITTED, {
              triggerId: trigger.id,
              agentId: target.agentId,
              sessionId,
              delegationId,
              delivery,
            });
          } catch {
            // 观测事件不得影响投递语义（admitted 后抛错会被外层 fail-open 翻成
            // 'dispatched' = 双投）——通知是尽力而为面
          }
        },
      });
    } catch {
      // 协调面「插话」fail-open（语义权威点）：offer 通道失败不吞消息，
      // 一律回到 'dispatched' 由调用方照常 dispatch 新 Run 送达。
      return 'dispatched';
    }
  }

  private async dispatchToTarget(
    trigger: Trigger,
    target: RouteTarget,
    options?: import('./types.js').DispatchOptions,
  ): Promise<DispatchResult> {
    const agent = this.agents.get(target.agentId);
    if (!agent) {
      return { status: 'skipped', reason: 'no_agent' };
    }

    const sessionId = resolveSessionId(agent, {
      ...trigger,
      sessionId: target.sessionId ?? trigger.sessionId,
    });
    // 单一 offer 点：活跃 Run 接收 = 不再开新 Run（原 Trigger 不 dispatch，
    // Run 关闭未消费时由 inbox 按原 Trigger 重投）
    const offerResult = await this.offerToTarget(trigger, agent, sessionId, options?.onEvent);
    if (offerResult === 'continued' || offerResult === 'duplicate') {
      if (offerResult === 'continued') {
        options?.onDelivery?.('continued');
        // 插话送达即本周期成功：清重投计数（否则残留计数会让下一轮冲突提前耗尽）
        this.wakeupAttempts.delete(`${trigger.id}:${agent.agentId}`);
      }
      // duplicate（同 id 已受理/已入上下文）不回执 continued、不抑制调用方同步回复：
      // at-least-once 重投的去重出口——重复投递不重复执行也不重复回答（回答由
      // 首次受理的那条路由负责），但也不冒充「已续接」误导调用方晚到回复闭包。
      return {
        status: 'accepted',
        agentId: agent.agentId,
        sessionId,
        delivery: offerResult,
      };
    }
    options?.onDelivery?.('run');

    const finalize = (result: DispatchResult): DispatchResult =>
      this.finalizeDelivery(trigger, agent, result, options?.onEvent, options?.onDelivery);
    if (trigger.coalesceKey) {
      this.emitRuntime(RuntimeEvents.RUN_SCHEDULED, {
        triggerId: trigger.id,
        agentId: agent.agentId,
        sessionId,
        coalesceKey: trigger.coalesceKey,
      });
      const result = this.coalesce.push({
        agentId: agent.agentId,
        sessionId,
        trigger,
        onEvent: options?.onEvent,
        onFlush: (triggers, onEvent) =>
          this.executeTriggers(agent, triggers, sessionId, onEvent ?? options?.onEvent),
      });

      if (result.kind === 'no_key' || result.kind === 'buffer_full') {
        return finalize(await this.executeTriggers(agent, [trigger], sessionId, options?.onEvent));
      }

      return finalize(await result.done);
    }

    return finalize(await this.executeTriggers(agent, [trigger], sessionId, options?.onEvent));
  }

  private async executeTriggers(
    agent: RuntimeAgent,
    triggers: Trigger[],
    sessionId: string,
    onEvent?: (event: AgentEvent) => void,
  ): Promise<DispatchResult> {
    if (!this.started) {
      return { status: 'skipped', reason: 'runtime_stopped' };
    }

    // I6：schedule 点火以 timer 主体入审计（arch/session-schedules.md）
    const isScheduleWake = triggers.some((t) => t.type === 'schedule');
    // Channel/user triggers carry their real sender as the Run principal so Hook
    // audit attribution reflects who actually asked; host-internal triggers keep
    // no actor rather than inventing one.
    const senderId = isScheduleWake
      ? undefined
      : triggers
          .map((t) => ('source' in t.payload ? t.payload.source?.senderId : undefined))
          .find((id): id is string => typeof id === 'string' && id.length > 0);
    // §9.1-6：触发源租户（渠道锚等）随 Trigger 传播 → run principal 归属
    const tenantId = triggers.map((t) => t.tenantId).find((id): id is string => typeof id === 'string' && id.length > 0);
    const request = buildRunRequest(agent, triggers, sessionId, {
      actorType: isScheduleWake ? 'timer' : senderId ? 'user' : undefined,
      actorId: isScheduleWake ? (triggers[0]?.metadata?.reason ?? triggers[0]?.id) : senderId,
      intent: isScheduleWake ? 'schedule_wake' : undefined,
      ...(tenantId === undefined ? {} : { tenantId }),
    });
    const controller = new AbortController();
    const run: ActiveRun = {
      requestId: request.requestId,
      agentId: agent.agentId,
      sessionId,
      controller,
    };
    this.activeRuns.set(request.requestId, run);

    this.emitRuntime(RuntimeEvents.RUN_STARTED, {
      requestId: request.requestId,
      agentId: agent.agentId,
      sessionId,
      triggerIds: triggers.map((t) => t.id),
      triggerType: triggers[0]?.type,
    });

    try {
      // loop 终态如实镜像到 RUN_ENDED / DispatchResult：LLM 彻底失败以
      // engine.error 事件收尾（不 throw），不得记成 completed——否则事故在
      // 监控与 dispatch 结果里隐身（10-27 事故同族问题）
      let endReason: 'completed' | 'should_stop' | 'aborted' | 'error' | undefined;
      let endError: string | undefined;
      for await (const event of agent.dispatcher.execute(request, controller.signal)) {
        // 所有 Trigger（含后台 signal）共用一个 run-event 出口；调用方的
        // onEvent 只承担该次 dispatch 的业务收尾，不再是后台 Run 的唯一可见通道。
        this.emitRuntime(RuntimeEvents.RUN_EVENT, {
          requestId: request.requestId,
          triggerId: triggers[0]?.id,
          triggerType: triggers[0]?.type,
          // 路由键必带：gateway 按 sessionId 扇出 WS（缺则整条流式/终态链路静默落空）
          agentId: agent.agentId,
          sessionId,
          event,
        });
        if (event.type === 'engine.end') {
          const reason = (event.data as { reason?: string } | undefined)?.reason;
          if (endReason !== 'error') {
            // error 粘滞：合批（coalesce）里前一条 entry 失败、后一条成功时
            // 不得被翻回 completed——任一 entry 失败即整体失败
            endReason = reason === 'should_stop' || reason === 'aborted' ? reason : 'completed';
          }
        } else if (event.type === 'engine.error') {
          endReason = 'error';
          const rawError = (event.data as { error?: unknown } | undefined)?.error;
          // 与 runner 同口径取 message（自定义 dispatcher 直传 Error 时不留 "Error: " 前缀）
          endError = rawError instanceof Error ? rawError.message : String(rawError ?? 'Unknown error');
        }
        try {
          onEvent?.(event);
        } catch {
          // 消费者（频道最终回复等）异常不中断 Run
        }
      }

      // error 优先于 aborted：失败与中止同刻到达时，失败不得在监控里消失
      if (controller.signal.aborted && endReason !== 'error') {
        this.emitRuntime(RuntimeEvents.RUN_ENDED, {
          requestId: request.requestId,
          agentId: agent.agentId,
          sessionId,
          reason: 'aborted',
        });
        return { status: 'skipped', reason: 'aborted' };
      }

      this.emitRuntime(RuntimeEvents.RUN_ENDED, {
        requestId: request.requestId,
        agentId: agent.agentId,
        sessionId,
        reason: endReason ?? 'completed',
        ...(endError ? { error: endError } : {}),
      });
      if (endReason === 'error') {
        return { status: 'failed', error: endError ?? 'unknown' };
      }
      return {
        status: 'ran',
        requestId: request.requestId,
        agentId: agent.agentId,
        sessionId,
      };
    } catch (err) {
      const message = err instanceof Error ? err.message : String(err);
      this.emitRuntime(RuntimeEvents.RUN_FAILED, {
        requestId: request.requestId,
        agentId: agent.agentId,
        sessionId,
        // 回执关联：已受理的 trigger（run 失败但消息可能已进父上下文，
        // 送达语义视为已送达，订阅方自行判定）
        triggerRefs: request.triggers.map(toTriggerRef),
        error: message,
      });
      return { status: 'failed', error: message };
    } finally {
      this.activeRuns.delete(request.requestId);
    }
  }

  private emitRuntime(
    type: (typeof RuntimeEvents)[keyof typeof RuntimeEvents],
    data?: Record<string, unknown>,
  ): void {
    const event: RuntimeEvent = {
      type,
      timestamp: Date.now(),
      agentId: data?.agentId as string | undefined,
      sessionId: data?.sessionId as string | undefined,
      data,
    };
    for (const listener of this.listeners) {
      try {
        listener(event);
      } catch {
        // 监听器异常不影响激活路径
      }
    }
    if (this.events) {
      const busEvent: AgentEvent = {
        type,
        timestamp: event.timestamp,
        agentId: event.agentId,
        sessionId: event.sessionId,
        data,
      };
      this.events.emit(busEvent);
    }
  }
}
