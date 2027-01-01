/**
 * SessionAwareRunner — Session 感知的运行器
 *
 * Harness 层组件。在 Agent.run()（自带 reliability）之上管理 Session 生命周期：
 * - 消息持久化（Discourse 追加日志；不因 idle/跨日清空）
 * - Session 锁（同一 session 同时只有一个运行）
 * - 上下文租约（`idleExpiryMs` opt-in：只截 LLM 默认窗口）
 * - 中止轮标记（`abortedTurn`，供 UI 编辑重发）
 * - 并发控制
 *
 * Agent 是 Harness 运行时门面；不要再手拼 runAgentWithReliability。
 */

import type { Message, Step, SessionStatus } from '@octopi-agent/core/types.js';
import { getTextContent } from '@octopi-agent/core/types.js';
import { classifyError } from '@octopi-agent/core/loop/error-classifier.js';
import type { AgentEventMap } from '../shared/events/agent-event-map.js';
import type { ToolContextProvider } from '../agent/builder.js';
import * as pluginToolPolicyAdapter from '../extension/plugin-ecosystem/tools/plugin-tool.js';
import { tightenSessionRights } from '../governance/session-acl/rights.js';
import { gateModelOutputTracked } from '../governance/security/model-output-gate.js';
import type { SessionStore } from '@octopi-agent/core/interfaces/session-store.js';
import type { SessionData } from '../session/types.js';

type TypedSessionStore = SessionStore<SessionData>;
import type { Agent, RunIdentity } from './agent/index.js';
import type { AgentContext } from '@octopi-agent/core/loop/types.js';
import type { HarnessLoopEvent } from './reliability/harness-events.js';
import type { ReliabilityHarness } from './reliability/run-agent.js';
import { createSessionStateMachine } from '../session/state-machine.js';
import type { StateMachine } from '@octopi-agent/core/primitives/state-machine.js';
import { HeuristicTokenEstimator } from '../context/index.js';
import { collectToolAgers, collectToolArgAgers } from '../context/tool-result-aging.js';
import { stripLegacyRichContent } from '../context/tool-result-body.js';
import { OpsAuditJournal, OpsAuditFileExportSink, type OpsAuditEvent, type OpsAuditExportSink } from '../extension/execution-environment/ops-audit.js';
import { sessionTenantOf } from '../session/tenant.js';
import { getOctopiHome } from '../../paths.js';
import { extractLayerQuery } from '../context/layer-types.js';
import { buildMessageSlotView } from '../context/layer-snapshot.js';
import {
  formatTurnEndContent,
  formatTurnId,
  formatTurnStartContent,
  formatTurnContextXml,
  isTurnEndContent,
  isTurnStartContent,
  joinSlotXml,
  parseTurnIdFromContent,
} from '../context/turn-envelope.js';
import { collectRunAssistantTexts } from '../memory/wisdom-attribution.js';
import { splitRuntimeEnvironmentInjection, withRuntimeEnvironmentInjection } from '../context/runtime-datetime.js';
import { loadRootInstructionsInjection } from '../context/root-instructions.js';
import type { SessionTaskService } from '../session/tasks/service.js';
import { extractTaskQueryHints, renderSessionTasksInjection } from '../session/tasks/render.js';
import { createRunId, type RunScope } from './run-scope.js';

/** Runner 压缩执行选项（compactSession / requestInRunCompact 共用形状；禁手抄） */
export type CompactSessionOptions = {
  compactStructural: (input: {
    sessionId: string;
    agentId: string;
    messages: Message[];
    summarize?: import('../context/types.js').SummarizeFunction;
    compactTargetTokens?: number;
    /** task 快照：交接式摘要指令尾部注入 */
    taskSnapshot?: string;
    /** 请求口径计量原料（2026-11-08 B1）：与会话下一请求同源的 system/tools */
    systemPrompt?: string;
    tools?: import('@octopi-agent/core/interfaces/model-provider.js').LLMToolDefinition[];
    /** 旧压缩快照读口（迁移输入） */
    loadCompactState?: (sessionId: string) => Promise<import('../context/types.js').ContextCompactSnapshot | undefined> | import('../context/types.js').ContextCompactSnapshot | undefined;
    toolAgers?: ReturnType<typeof collectToolAgers>;
    toolArgAgers?: ReturnType<typeof collectToolArgAgers>;
    /** run 中止信号（in-run 路）：摘要/压缩调用随 run abort 取消 */
    signal?: AbortSignal;
  }) => Promise<import('../context/capabilities/compact/types.js').CompactOutcome>;
  summarize?: import('../context/types.js').SummarizeFunction;
  compactTargetTokens?: number;
  /** 请求口径计量原料（2026-11-08 B1）：透传给 compactStructural */
  systemPrompt?: string;
  tools?: import('@octopi-agent/core/interfaces/model-provider.js').LLMToolDefinition[];
  /** 老化策略：摘要前缀必须与会话请求同形（缺它 → 默认指针 → 前缀分叉） */
  toolAgers?: ReturnType<typeof collectToolAgers>;
  toolArgAgers?: ReturnType<typeof collectToolArgAgers>;
};

/**
 * in-run 压缩不可承接（无活跃 run / run 已收尾）——调用方（RunHost）应落回
 * compactSession 锁路径执行。抛此类 = 语义化的 fallback 信号，不是故障。
 */
export class InRunCompactUnavailable extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'InRunCompactUnavailable';
  }
}
import type { SessionInboxEntry, SessionInboxBinding, SessionInboxRun } from '../activation/inbox.js';
import {
  DEFAULT_TOOL_ISOLATION,
  resolveToolIsolationCwd,
  type ToolIsolationMode,
} from '../extension/execution-environment/isolation.js';
import { mkdirSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { toSessionFileName } from '@octopi-agent/core/session-filename.js';
import { readSessionCompact } from '../session/compact.js';
import type { ContextCompactSnapshot, ContextSizeSnapshot } from '../context/types.js';
import { contextSizeSnapshot } from '../context/types.js';
import { toCompactTransport } from '../context/capabilities/compact/types.js';
import {
  InProcessSessionLock,
  type SessionLease,
} from './concurrency/session-lease.js';

/**
 * principal 归属补全（arch/multi-tenancy.md §4）：调用方 claim 优先；
 * tenantId 缺省锚 agent 归属租户（host truth，非 claim）。无任何输入 = undefined。
 *
 * @param principal - 调用方转发的 principal（RunRequest 真源）
 * @param tenantId - agent 归属租户（Runner 配置）
 * @returns 补全后的 principal
 */
function withTenantPrincipal(
  principal: RunScope['principal'],
  tenantId: string | undefined,
): RunScope['principal'] {
  if (!principal && !tenantId) return undefined;
  // 两者都有且不一致 = fail-loud（评审 MIN-9：不静默换租户身份）
  if (principal?.tenantId && tenantId && principal.tenantId !== tenantId) {
    throw new Error(
      `principal tenant mismatch: claim=${principal.tenantId} agent=${tenantId} (cross-tenant identity is not accepted)`,
    );
  }
  return {
    ...principal,
    ...(principal?.tenantId || !tenantId ? {} : { tenantId }),
  };
}

/** 运行器配置 */
export interface SessionAwareRunnerConfig {
  /**
   * 上下文租约（毫秒）。**显式配置才生效**；缺省 / 0 = 关闭。
   *
   * 闲置超过本值后，下一轮 LLM 默认消息窗口从租约点截断（Discourse 全量保留）。
   * 需要旧内容时走 session_search / session_read。与 memory 冷沉淀解耦。
   */
  idleExpiryMs?: number;
  /**
   * 并发 session 门控（可选）
   *
   * 限制同时运行的 Agent Loop 数量，防止服务器资源耗尽。
   * 不传则不限制并发。
   */
  sessionGate?: import('./concurrency/session-gate.js').SessionGate;
  /**
   * 会话任务服务
   *
   * handle() 在 load session 后 attach，每轮注入未闭合 goal（step 仅 rollup）。
   * 与 task_* 工具共用同一实例。
   */
  sessionTaskService?: SessionTaskService;
  /**
   * 会话日程服务（Agent 自发起定时）
   *
   * handle() 每轮注入未闭合 schedule；与 schedule_* 工具共用同一实例。
   */
  sessionScheduleService?: import('../session/schedules/service.js').SessionScheduleService;
  /**
   * 解析 run 级模型快照（Gateway 注入；每 run 调用一次）
   *
   * `modelRef` 为空表示 agent 默认模型。
   * 返回 null 表示解析失败（provider 缺失），回退 Agent 实例上的默认 provider。
   */
  resolveModelOverride?: (input: {
    modelRef?: string;
    defaultProvider?: string;
  }) => import('./model/types.js').ResolvedModel | null;
  /**
   * ops 审计账本路径（ops P2）；缺省 `<OCTOPI_HOME>/audit/ops.<agentId>.jsonl`。
   * 与 effectPolicy.opsAuditPath 同义；effectPolicy 优先。
   */
  opsAuditPath?: string;
  /**
   * 审计外送收口路径（ops P5）；与 effectPolicy.opsAuditExportPath 同义，effectPolicy 优先。
   * 宿主侧、agent 不可写面；缺省不外送。
   */
  opsAuditExportPath?: string;
  /**
   * kill switch 哨兵覆盖（ops P5）；缺省 `<OCTOPI_HOME>/agents/<agentId>/KILL`。
   * 文件存在 = 停止该 agent 全部执行（run 准入 + 逐工具闸），宿主 `octopi ops kill` 写入。
   */
  killSwitchPath?: string;
  /**
   * 安全配置漂移守卫（ops P2 §4.3/§8.4 拍板：漂移拒新 run）。
   * 宿主注入（通常 `createSecurityIntegrityGuard`）；未注入 = 无守卫（库嵌入自担）。
   */
  securityIntegrity?: {
    /** 启动期锚定的安全字段指纹（审计记录的「旧摘要」；reattest 后为最新锚） */
    fingerprint: string;
    /** 复核当前安全配置（宿主实现，通常重读配置文件） */
    recheck: () =>
      | import('../agent/config-integrity.js').SecurityConfigDrift
      | Promise<import('../agent/config-integrity.js').SecurityConfigDrift>;
    /**
     * 受控写署名确认（ops P2 §8.4「WebUI 署名通道」）：console 管理面写盘成功后
     * 重新锚定指纹。未提供 = 只有重启能重新锚定。宿主实现（`createSecurityIntegrityGuard`）。
     *
     * 调用方**必须**传 `expectHash`（写后 hash）与 `allowedChanged`（本次写声明的字段范围）：
     * guard 据此拒绝 TOCTOU 与白洗（评审 M1）。
     */
    reattest?: (options: {
      /** 写后原文 hash；与盘上现状不符 = 有第三方写入，拒绝重锚 */
      expectHash: string;
      /** 允许变化的顶层安全字段；超出范围 = 既存篡改，拒绝重锚 */
      allowedChanged: string[];
    }) => {
      previousFingerprint: string;
      fingerprint: string;
      changed: string[];
    };
  };
  /**
   * 工具效应隔离策略（宪法 I5）
   *
   * 默认 `'none'`（共享 agent.workspace）。多 Session 写文件建议 `'session-subdir'`。
   */
  toolIsolation?: ToolIsolationMode;
  /**
   * Agent 沙箱工作目录（agent.workspace）——toolIsolation 解析 cwd 的基路径回退。
   * RunConfig.cwd 优先于本字段。
   */
  agentWorkspace?: string;
  /**
   * Session lease（E2/E7）。默认 `InProcessSessionLock`。
   * 分布式部署注入 `DistributedSessionLease` 实现；勿假设内存锁全局有效。
   * Gateway 应向同一进程内所有 Runner 注入**同一** lease 实例。
   */
  sessionLease?: SessionLease;
  /**
   * 可选 Session ACL（E6）。注入后 handle 在 run 前 authorizeRun；
   * primary 无绑定自动 owner；非 primary 无绑定拒绝。
   */
  sessionAcl?: import('../governance/session-acl/service.js').SessionAclService;
  /**
   * Agent 模板 Session 权利天花板（L1 · E6）。
   * 来自 AgentDefinition.maxSessionRights；authorizeRun 时取交集。
   */
  agentMaxSessionRights?: import('../governance/session-acl/types.js').SessionRights;
  /**
   * Agent 静态工具策略（agents[].tools allow/deny）。
   * 与 sessionToolRights 求交；deny 优先（SEC-2）。
   */
  agentToolPolicy?: import('@octopi-agent/core/types.js').ToolPolicy;
  /** 产品 Observer 通道（Run 现场快照；缺省不采集） */
  observerHub?: import('../observability/observer/hub.js').ObserverHub;
  /**
   * 会话数据根目录（`OCTOPI_HOME/sessions`）。附件根 = `<sessionsDir>/<sid>/attachments`；
   * turn 文件 undo = `<sessionsDir>/<sid>/undo`（ToolEffectPolicy L3）。
   */
  sessionsDir?: string;
  /** ToolEffectPolicy（P3）；展开后驱动 toolIsolation / L2 */
  effectPolicy?: import("../extension/execution-environment/effect-policy.js").EffectPolicyConfig;
  /** credentials.requireBindings（SEC-3c）：无绑定凭证不可 resolve */
  requireCredentialBindings?: boolean;
  /** 归属租户（arch/multi-tenancy.md §4）：RunScope.principal.tenantId 缺省锚（凭证域解析/归属）；缺省 = 宿主面语义 */
  tenantId?: string;
  confirmEffect?: import("../extension/execution-environment/effect-policy.js").ConfirmEffect;
  /** 附件轻量意图分流的默认 provider（仅无 Gateway 模型快照时回退）。 */
  defaultIntentProvider?: import('@octopi-agent/core/interfaces/model-provider.js').ModelProvider;
  /** 附件注入参数（knowledge.attachments.inject；缺省用内建默认） */
  sessionAttachmentInject?: {
    fullTextMaxChars?: number;
    recallTopK?: number;
    intent?: 'llm' | 'off';
    intentTimeoutMs?: number;
    emptyMessagePrompt?: string;
  };
  /** Budget for plugin Runtime snapshot contributions; never part of systemPrompt. */
  extensionSnapshotBudgetTokens?: number;
  /** Host-owned narrow extension boundary; no plugin registry enters Runner. */
  extensionHooks?: import('../extension/plugin-ecosystem/hooks/types.js').ExtensionHookPort;
  /**
   * 事件旁路（Telemetry）。每条适配后事件调用（含 llm_stream_delta），
   * 不改变 yield 语义。由 Builder 注入 RunTelemetry.onEvent。
   */
  eventSink?: (
    event: import('@octopi-agent/core/primitives/event-bus.js').AgentEvent,
    ctx: { sessionId: string; agentId: string },
  ) => void;
}

/**
 * 失败凭证消息中附带残句的截断上限（显示用途；完整残句在带 error 标记的 step 账本）
 *
 * 展示型截断，与 wire-dump 的消息截断同性质——不是部署可变参数，故不进配置。
 */
export const LLM_ERROR_PARTIAL_MAX_CHARS = 2000;

const DEFAULT_CONFIG: SessionAwareRunnerConfig = {
  // idleExpiryMs 缺省关闭：上下文租约 opt-in，续聊默认带全量窗口
};

export interface RunConfig {
  systemPrompt: string;
  agentId?: string;
  sessionId?: string;
  /**
   * 模型名覆盖（裸名或 provider/model）。
   * 仅作用于本次 run；未设置时使用 Agent 默认模型。
   */
  model?: string;
  /** model 为裸名时的 provider 缺省 */
  modelProvider?: string;
  cwd?: string;
  /** 本次 Run 的工具隔离覆盖（缺省用 Runner 配置 / DEFAULT_TOOL_ISOLATION） */
  toolIsolation?: ToolIsolationMode;
  /** Caller identity forwarded from the real RunRequest; not a plugin-provided claim. */
  principal?: import('../extension/plugin-ecosystem/hooks/types.js').ExtensionHookContext['principal'];
  /**
   * 显式无人值守标记（委派继承位）：子 run 的 principal.actorType 记 'agent'（发起者
   * 归属语义），但「有没有人在场」必须沿委派链继承父 run——timer run 委派出的子 run
   * 同样无人值守（否则子 run 可绕过无人值守闸外发）。缺省 undefined = 由
   * principal.actorType 推导（根 run 的正常路径）。
   */
  unattended?: boolean;
  /** Agent 模板 revision 绑 Run（Reserved：AgentRevision）；写入 RunScope / 审计 */
  agentRevision?: string;
  contextWindow?: number;
  injectedContext?: string;
  /**
   * 本 Run 的权利天花板（`arch/delegation.md` D3：只能收紧不能放宽）。
   *
   * 与 Runner 的 `agentMaxSessionRights` **取交集**后进 `authorizeRun`；
   * 委派子 Run 用它传 `DelegateRequest.rightsCeiling`。
   */
  rightsCeiling?: import('../governance/session-acl/types.js').SessionRights;
  /**
   * 本 Run 的思考档位（Host policy：同时是 loop 初始值与插件动态切换的 ceiling）。
   * 未设置 = 不管理（Provider 服务端默认）；`off` = 显式关闭。
   */
  thinkingLevel?: import('@octopi-agent/core/types.js').ThinkingLevel;
  /**
   * E3 per-run 配额注入（arch/enterprise-platform.md §3 run 内）：剩余配额天花板，
   * 透传 agent.run → runAgentWithReliability（min 合并进 policyUnits）。
   */
  policyUnits?: {
    maxCost?: number;
    maxUncachedInputTokens?: number;
    maxOutputTokens?: number;
    maxLlmCalls?: number;
  };
  /** 配额触达人话（run 内 policy_stopped 文案） */
  policyMessage?: string;
}

/**
 * 适配 HarnessLoopEvent → AgentEvent（向后兼容）
 *
 * HarnessLoopEvent = Loop 协议事件 + budget/run_guard 扩展。
 * 旧消费者（Gateway/TUI）期望 AgentEvent。
 * 此函数桥接两者，避免一次性更新所有下游。
 */
/**
 * 将 Loop yield 事件适配为 EventBus 信封（向后兼容词表）
 *
 * @param event - HarnessLoopEvent
 * @param meta - agentId / sessionId
 * @param state - 桥接过程中的可变状态（assistant 文本等）
 * @returns AgentEvent；不广播时返回 null
 *
 * 导出供桥接映射测试使用；生产调用方仍为 SessionAwareRunner.handle。
 */
export function adaptLoopEvent(
  event: HarnessLoopEvent,
  meta: { agentId: string; sessionId: string },
  state: {
    assistantContent: string;
    /**
     * 本次 LLM 调用（自上次 turn_end 起）流出的部分文本。
     * 失败轮的正文只能来自这里——不得回落到上一次调用的完整回复冒充本次输出。
     */
    callStreamedContent?: string;
    /** 最近一次 turn_end 的正文快照与错误标记，供 runner 落 step 账本 */
    lastStepContent?: string;
    lastStepError?: boolean;
    /** `agent_end.reason='error'` 时的错误文本，收口落失败凭证 */
    errorMessage?: string;
    lastUserContent?: string;
    stopReason?: string;
    /** 引擎为何终止（人类可读）；收口落一条 runStopped 消息，禁止静默停止 */
    stopMessage?: string;
    /** 判定细节（规则名/指标），供审计与日志 */
    stopDetail?: string;
    /**
     * loop 的 `agent_end.reason`（completed / should_stop / aborted / error）。
     *
     * 是否真的「提前停止」只能看这里：`security_blocked` 单次拦截后 run 会继续，
     * 只看它会把正常完成的 run 误报成停止。
     */
    loopEndReason?: string;
  },
): import('@octopi-agent/core/primitives/event-bus.js').AgentEvent | null {
  switch (event.type) {
    case 'run_guard_metrics':
      return {
        type: 'run.guard.metrics',
        timestamp: event.timestamp,
        agentId: meta.agentId,
        sessionId: meta.sessionId,
        data: { ...(event.data as Record<string, unknown>) },
      };
    case 'security_blocked':
      // 跟踪停止原因：security
      //
      // 注意：单次拦截**不是终态**——reject/confirm 路径 terminate: false，
      // run 会继续跑完。所以这里只描述拦截事实，不宣称「已停止」；
      // 是否真的停了由 loopEndReason 决定。
      state.stopReason = 'security_stopped';
      if (event.data.terminal) {
        // 熔断终态：中止说明必须覆盖先前单次拦截的泛化文案（fail-loud 凭证，
        // 带拦截链摘要；分类级，不含判据原文）
        state.stopMessage = event.data.userMessage ?? '安全熔断：critical 拦截累计达阈值，任务已中止。';
        state.stopDetail = event.data.detail ?? `critical 拦截 ×${event.data.strike ?? '?'} 熔断`;
      } else {
        state.stopMessage ??= '安全策略拦截了工具调用。';
      }
      return {
        type: 'security.blocked',
        timestamp: event.timestamp,
        agentId: meta.agentId,
        sessionId: meta.sessionId,
        data: { ...(event.data as Record<string, unknown>) },
      };
    case 'security.model_output.gated':
      // 模型输出出口闸事件（audit/redact/block 均走此型）：单次处置不是停止闸门，
      // 不置 stopReason/stopMessage（勿与工具调用拦截 security_blocked 混用：后者
      // 语义会污染 run 终止口径与 TUI 处理态）。仅**熔断终态**（泄露拦截累计达阈值，
      // shouldStopAfterStep 同步收口）带出中止说明——与 security_blocked 的 terminal
      // 分支同构：stopMessage 覆盖先前单次处置的泛化文案。
      if (event.data.terminal) {
        state.stopReason = 'security_stopped';
        state.stopMessage =
          (event.data.userMessage as string | undefined) ??
          '安全熔断：模型输出泄露拦截累计达阈值，任务已中止。';
        state.stopDetail =
          (event.data.detail as string | undefined) ??
          `模型输出泄露拦截 ×${event.data.strike ?? '?'} 熔断`;
      }
      return {
        type: 'security.model_output.gated',
        timestamp: event.timestamp,
        agentId: meta.agentId,
        sessionId: meta.sessionId,
        data: { ...(event.data as Record<string, unknown>) },
      };
    case 'model_retry':
      // 重试窗口对用户可见：52 分钟停滞期间前端零反馈，正是因为重试不产生任何事件。
      // 不改 stopReason——重试不是终态，是否真停仍由 loopEndReason 决定。
      return {
        type: 'engine.model_retry',
        timestamp: event.timestamp,
        agentId: meta.agentId,
        sessionId: meta.sessionId,
        data: { ...(event.data as Record<string, unknown>) },
      };
    case 'agent_start':
      return { type: 'engine.start', timestamp: event.timestamp, agentId: meta.agentId, sessionId: meta.sessionId, data: {} };
    case 'agent_end':
      // 记录 loop 终止原因：是否「引擎主动提前停止」的唯一权威来源
      state.loopEndReason = event.reason;
      // reason='error' 时映射为 engine.error（向后兼容旧引擎行为）
      if (event.reason === 'error') {
        const errorText = event.error instanceof Error ? event.error.message : String(event.error ?? 'Unknown error');
        // 收口要落失败凭证（runStopped 消息）；不在此留痕的话，重载会话后事故无影无踪
        state.errorMessage = errorText;
        // 来源类别（errorOrigin 在 loop 两个 error 终态点标记）：'model' = LLM 调用
        // 彻底失败；'host' = 宿主回调/引擎机械层。缺省按 'model'（旧行为把所有
        // error 记模型层，保守不外翻——引擎侧发射点（ACL/收口 catch）显式标
        // kind:'internal'）。
        // 细分 reason 优先用事件带出的分类点结果（评审 F1：guidance 包装后重分类
        // 会丢 name/status）；缺省才对 event.error 兜底分类（第三方 loop 兼容）。
        const kind = event.errorOrigin === 'host' ? 'internal' : 'model';
        const reason =
          event.errorReason ?? (kind === 'model' ? classifyError(event.error).reason : undefined);
        return {
          type: 'engine.error',
          timestamp: event.timestamp,
          agentId: meta.agentId,
          sessionId: meta.sessionId,
          data: { error: errorText, kind, ...(reason ? { reason } : {}) },
        };
      }
      return {
        type: 'engine.end',
        timestamp: event.timestamp,
        agentId: meta.agentId,
        sessionId: meta.sessionId,
        data: {
          reason: event.reason,
          // P5 终态口径（与 run.timing 的 effectiveStopReason 同一判定）：
          // stopReason 是「停止闸门候选」（security_blocked 单次拦截也会置位但
          // run 自愈跑完），只在引擎主动停止（should_stop）时作终态带出。
          ...(event.reason === 'should_stop' && state.stopReason
            ? { stopReason: state.stopReason }
            : {}),
        },
      };
    case 'step_start':
      // 必须带 session 元数据：gatewayBus.onAll 以 event.sessionId 为 WS 广播前提
      return { type: 'step.start', timestamp: event.timestamp, agentId: meta.agentId, sessionId: meta.sessionId, data: {} };
    case 'assistant_message':
      state.assistantContent = typeof event.message.content === 'string' ? event.message.content : '';
      // 完整消息已定稿，本次调用的部分流出功成身退（不得与正文叠加）
      state.callStreamedContent = '';
      return null;
    case 'step_end': {
      // phase 透传给 UI：pre_tools ≠ 本轮 run 结束（见 architecture.md）
      // 正文口径：优先完整消息；失败轮（error=true）只有本次调用的部分流出，
      // 不得回落到上一次调用的回复冒充本次输出
      const turnContent = state.assistantContent || state.callStreamedContent || '';
      state.lastStepContent = turnContent;
      state.lastStepError = Boolean(event.error);
      state.assistantContent = '';
      state.callStreamedContent = '';
      return {
        type: 'step.end',
        timestamp: Date.now(),
        agentId: meta.agentId,
        sessionId: meta.sessionId,
        data: {
          content: turnContent,
          userText: state.lastUserContent ?? '',
          hasToolCalls: event.hasToolCalls,
          phase: event.phase,
          usage: event.usage,
          truncated: event.truncated,
          error: event.error,
          llmTiming: event.llmTiming,
        },
      };
    }
    case 'llm_stream_delta':
      state.callStreamedContent = (state.callStreamedContent ?? '') + String(event.data?.delta ?? '');
      return { type: 'llm_stream_delta', timestamp: event.timestamp, agentId: meta.agentId, sessionId: meta.sessionId, data: event.data };
    case 'llm_thinking_delta':
      return { type: 'llm_thinking_delta', timestamp: event.timestamp, agentId: meta.agentId, sessionId: meta.sessionId, data: event.data };
    case 'tool_start':
      return { type: 'tool.exec.start', timestamp: event.timestamp, agentId: meta.agentId, sessionId: meta.sessionId, data: { toolCallId: event.toolCall.id, toolName: event.toolCall.name, args: event.toolCall.arguments } };
    case 'tool_end':
      return {
        type: 'tool.exec.end',
        timestamp: event.timestamp,
        agentId: meta.agentId,
        sessionId: meta.sessionId,
        data: {
          toolCallId: event.toolCall.id,
          toolName: event.toolCall.name,
          args: event.toolCall.arguments,
          hasError: !!event.result.isError,
          // 事件出口净化：遗留信封消毒（v0.123.x 数据防泄漏闸；现行结果只携 imageRef）
          result: stripLegacyRichContent(event.result.content),
          durationMs: event.result.durationMs,
          purpose: event.result.purpose,
          ...(event.result.source === undefined ? {} : { source: event.result.source }),
        },
      };
    case 'stream.fallback_to_sync':
    case 'stream.fallback_failed':
      // 必须带 session 元数据：gatewayBus.onAll 以 event.sessionId 为 WS 广播前提
      return { type: event.type, timestamp: event.timestamp, agentId: meta.agentId, sessionId: meta.sessionId, data: event.data };
    case 'budget_exceeded': {
      // 预算 hard 终态（wall_clock / iteration / tool_calls）——也是「引擎主动停止」，
      // 必须带来可读原因，否则收口只能落到「引擎判定停止」的空泛兜底。
      //
      // 终态事件用赋值（不用 ??=）：同一 turn 里若先有非终态信号（如 security_blocked），
      // 最终文案必须归因到真正的停止闸门。
      const budgetReason = event.data?.reason ?? 'wall_clock';
      state.stopReason = 'policy_stopped';
      state.stopDetail = budgetReason;
      state.stopMessage =
        budgetReason === 'wall_clock'
          ? '本轮运行时间达到预算上限，已停止。'
          : budgetReason === 'steps'
            ? '本轮迭代次数达到预算上限，已停止。'
            : '本轮工具调用次数达到预算上限，已停止。';
      // 对齐 EventBus BUDGET_EXCEEDED；用户可见停止原因
      return {
        type: 'budget.exceeded',
        timestamp: event.timestamp,
        agentId: meta.agentId,
        sessionId: meta.sessionId,
        data: { ...event.data },
      };
    }
    // P2 BudgetControlEvent 新形状
    case 'budget.wrap_up':
      return {
        type: 'budget.wrap_up',
        timestamp: event.timestamp,
        agentId: meta.agentId,
        sessionId: meta.sessionId,
        data: {
          metric: event.metric,
          unit: event.unit,
          used: event.used,
          hard: event.hard,
          userMessage: event.userMessage,
          resumeHint: event.resumeHint,
        },
      };
    case 'budget.exceeded':
      // 跟踪停止原因：context / policy（终态；覆盖此前非终态信号）
      state.stopReason = event.metric === 'context' ? 'context_stopped' : 'policy_stopped';
      state.stopMessage = event.userMessage;
      state.stopDetail = `${event.metric}${event.unit ? `/${event.unit}` : ''}`;
      return {
        type: 'budget.exceeded',
        timestamp: event.timestamp,
        agentId: meta.agentId,
        sessionId: meta.sessionId,
        data: {
          metric: event.metric,
          userMessage: event.userMessage,
          resumeHint: event.resumeHint,
        },
      };
    case 'run_guard_stopped':
      // 跟踪停止原因：behavior（终态；覆盖此前非终态信号）
      state.stopReason = 'behavior_stopped';
      state.stopMessage = event.data.userMessage;
      state.stopDetail = event.data.reason;
      return {
        type: 'run_guard.stopped',
        timestamp: event.timestamp,
        agentId: meta.agentId,
        sessionId: meta.sessionId,
        data: { ...event.data },
      };
    case 'run_guard_recovered':
      return {
        type: 'run_guard.recovered',
        timestamp: event.timestamp,
        agentId: meta.agentId,
        sessionId: meta.sessionId,
        data: { ...event.data },
      };
    case 'usage.advisory':
      return {
        type: 'usage.advisory',
        timestamp: event.timestamp,
        agentId: meta.agentId,
        sessionId: meta.sessionId,
        data: {
          metric: event.metric,
          unit: event.unit,
          used: event.used,
          hard: event.hard,
          userMessage: event.userMessage,
        },
      };
    default:
      return null;
  }
}

/**
 * SessionAwareRunner
 */
export class SessionAwareRunner {
  /** 本 Runner 生效的 L2 级别（由 effectPolicy 展开） */
  private effectPathContainment: "strict" | "soft" | "none" = "none";
  private effectRefuseFinalSymlink = false;
  private effectPathDenylist: readonly string[] = [];
  private effectChannel: "engine" | "host-gate" = "engine";
  private effectAllowRoots: string[] = [];
  /** Effective effectPolicy.mode (for Runtime injection / UI) */
  private effectMode = 'workspace';
  private effectCommitManual = false;
  /** store 缺 syncMessages 通道时只 warn 一次 */
  private warnedMissingSync = false;
  private effectProcessLimits = true;
  private effectNetwork: 'open' | 'deny' | 'allowlist' | undefined;
  private effectRequireJail: boolean | undefined;
  /** ops P0：jail 意图（auto/require/none）——none=授权无笼 */
  private effectJail: import('../extension/execution-environment/effect-policy.js').JailIntent | undefined;
  /** ops P2：审计账本开关（effectPolicy.opsAudit；未解析时回落配置缺省 on） */
  /** ops P3：提权策略（resolved；priv_exec 全等匹配面） */
  private effectEscalation?: import('../extension/execution-environment/effect-policy.js').EscalationPolicy;
  /** ops P4：危险命令减速带 resolved（§6；full 档 pre-exec 闸 + 确认超时） */
  private effectDangerousCommands?:
    import('../extension/execution-environment/effect-policy.js').EffectiveEffectPolicy['dangerousCommands'];
  /** ops P4：特权部署标记（jail=none / full 档 / root 进程）——UI 常驻 PRIVILEGED 数据源 */
  private effectPrivileged: boolean | undefined;
  /** ops P5：kill switch 哨兵路径（run 准入已查；逐工具闸复用同面） */
  private killSwitchPaths: string[] = [];
  /** ops P2：审计账本开关（effectPolicy.opsAudit；未解析时回落配置缺省 on） */
  private effectOpsAudit: 'on' | 'off' | undefined;
  /** ops P2：hash 链审计账本（懒建；写失败降级申报，不吞） */
  private opsJournal?: OpsAuditJournal;
  /** ops P5：审计外送收口（宿主侧见证副本；未配置则不外送） */
  private opsExporter?: OpsAuditExportSink;
  /** ops P2：账本缺省文件名的 agent 锚（每 runner 单 agent；handle 起点锚定） */
  private opsAuditAgentId?: string;
  /** ops P2：审计事件的 session 归属（写失败申报等无 run 载荷时用） */
  private opsAuditSessionId?: string;
  /** M3（缺口 #10）：账目租户键锚（origin.tenantId 单点注入；取证聚合按租户切面） */
  private opsAuditTenantId?: string;
  /** M3 评审 M3c：按 session 分槽的租户锚——同 runner 并发多会话时实例槽会串标 */
  private opsAuditTenantsBySession = new Map<string, string>();
  private effectRequireCredentialBindings = false;
  private effectHomeWrite: boolean | undefined;
  private effectShellEscape: "deny" | "confirm" | "allow" = "allow";
  private effectShellJournal: "snapshot" | "off" = "snapshot";
  private effectShellJournalLimit?: { maxFiles?: number; maxBytes?: number; maxFileSize?: number };
  private effectUndoLimit?: { maxEntries?: number; maxBlobBytes?: number };
  private agent: Agent;
  private harness: ReliabilityHarness;
  private store: TypedSessionStore;
  /** Session lease（E2/E7）：默认 in-process FIFO；可替换 */
  private sessionLease: SessionLease;
  private config: SessionAwareRunnerConfig;
  /** Session 状态机缓存 */
  private stateMachines = new Map<string, StateMachine<SessionStatus>>();

  /** 活跃 handle 会话（in-run 压缩承接判定；sessionId → run 归属 agentId，E4 键校验用） */
  private readonly activeHandleSessions = new Map<string, string>();

  /** in-flight 压缩执行（key = sessionId\\0agentId）：执行期间的请求 join 当前执行（coalesce 跨缝，评审 del-d0830117 F5） */
  private readonly inFlightCompacts = new Map<
    string,
    Promise<import('../context/capabilities/compact/types.js').CompactTransportOutcome>
  >();

  /** in-run 压缩请求槽（sessionId → 队列；消息缝 drain，见 requestInRunCompact） */
  private readonly inRunCompactRequests = new Map<
    string,
    Array<{
      agentId: string;
      options: CompactSessionOptions;
      resolve: (r: import('../context/capabilities/compact/types.js').CompactTransportOutcome) => void;
      reject: (e: Error) => void;
      promise: Promise<import('../context/capabilities/compact/types.js').CompactTransportOutcome>;
    }>
  >();
  /** 自主子系统运行时 */
  private _subsystemRuntime?: import('../collaboration/autonomous-subsystem/runtime.js').SubsystemRuntime;
  private _backfillTrigger?: import('../memory/backfill-trigger.js').BackfillTrigger;
  private _memoryHealthProbe?: import('../memory/health-probe.js').MemoryHealthProbe;
  /** EventBus 引用（用于子系统/多 Agent 上下文） */
  private _events?: import('@octopi-agent/core/primitives/event-bus.js').EventBus;
  /** 产品 Observer Hub（Run 现场；可选） */
  private _observerHub?: import('../observability/observer/hub.js').ObserverHub;
  /** 观测专属事件出口（跨进程桥；见 setObservedEventSink） */
  private _observedEventSink?: (event: import('@octopi-agent/core/primitives/event-bus.js').AgentEvent) => void;
  /** 工具运行时上下文提供者 */
  private toolContextProvider?: ToolContextProvider;
  /** 文件式 persona 的 run 时解析器；每次 handle 前解析，实现热更新 */
  private systemPromptResolver?: () => Promise<string>;
  /** 最后一次成功解析的纯 persona（不含 injectedContext），用于 resolver 失败时的干净回退 */
  private lastCleanPersonaPrompt?: string;
  /** 按层契约组装 system prompt（persona + runtime）；未设置时退回字符串拼接 */
  private systemPromptAssembler?: (input: {
    sessionId: string;
    agentId?: string;
    messages: Message[];
    persona: string;
    injectedContext?: string;
    /** E8：易变注入份（datetime/tasks/guidance）；优先于 injectedContext */
    volatileContext?: string;
    /** E8：稳定运行时锚点（留 system prompt） */
    runtimeAnchors?: string;
    /** 插件 before_prompt_build 贡献正文（并入快照 runtime 层记账） */
    pluginRuntimeSnapshot?: string;
    contextWindow?: number;
    /** 任务主题线索（Memory/Cognition 检索 query） */
    topicHints?: string;
    /** 本轮用户话语显式直传（OP-RECALL-3 R1：非薄应答时优先作 layer query） */
    query?: string;
    signal?: AbortSignal;
  }) => Promise<{
    systemPrompt: string;
    /** E8：本轮易变快照（消息尾部插槽送达） */
    runtimeSnapshot?: string;
    manifest?: import('../context/layer-types.js').AssembleManifest;
    skippedBudget?: boolean;
    /** true = 输入插件快照已并入快照 runtime 层（槽正文不重复拼接） */
    pluginSnapshotIncluded?: boolean;
  }>;
  /** Assembler 层缓存清理钩子（可选接线；与 contextDetachIndex 无关） */
  private systemPromptAssemblerClear?: (sessionId: string) => void;
  /** Wisdom 归因窗口记账钩子（学习环；不是观测通道，失败不得影响 run 收口） */
  private wisdomAttributionSink?: (
    info: import('../memory/wisdom-attribution.js').WisdomRunWindowInfo,
  ) => void | Promise<void>;
  /** turn 级 Knowledge grounding（可选；arch/knowledge-layer.md §4.4） */
  private groundingAssembler?: (input: {
    sessionId: string;
    agentId?: string;
    messages: Message[];
  }) => Promise<{
    query: string;
    mode: 'inject' | 'hint' | 'none';
    hits: Array<{ path: string; startLine: number; endLine: number; text: string }>;
    hint?: string;
    coverage?: number;
    tokens: number;
    text?: string;
  }>;
  /** 模型快照解析器（Gateway 注入；每 run 只调一次） */
  private resolveModelOverride?: SessionAwareRunnerConfig['resolveModelOverride'];
  /** 无 Gateway 快照时，附件轻量意图分流回退到 Builder 的当前会话 provider。 */
  private defaultIntentProvider?: import('@octopi-agent/core/interfaces/model-provider.js').ModelProvider;

  constructor(agent: Agent, harness: ReliabilityHarness, store: TypedSessionStore, config?: SessionAwareRunnerConfig & { events?: import('@octopi-agent/core/primitives/event-bus.js').EventBus }) {
    this.agent = agent;
    this.harness = harness;
    this.store = store;
    this.config = { ...DEFAULT_CONFIG, ...config };
    this.sessionLease = config?.sessionLease ?? new InProcessSessionLock();
    this._events = config?.events;
    this._observerHub = config?.observerHub;
    this.resolveModelOverride = config?.resolveModelOverride;
    this.defaultIntentProvider = config?.defaultIntentProvider;
    // 可靠性事件桥：planning_only.suspected 等可靠性事件经 EventBus 出口
    // （planning-judge 等子系统消费；arch/semantic-adjudication.md）。
    // ReliabilityConfig.events 是可选端口；harness 无 config 面（纯 Core 接口）时跳过。
    if (this._events && harness && typeof harness === 'object' && 'config' in harness) {
      const relConfig = (harness as { config?: import('./reliability/run-agent.js').ReliabilityConfig }).config;
      if (relConfig && typeof relConfig === 'object') {
        relConfig.events = this._events;
      }
    }
  }

  /**
   * ops 审计记账（ops P2）：写 hash 链账本。
   *
   * `opsAudit: off` 时整体静默（宿主的显式选择）；写失败降级为 securityDegraded
   * 申报——P2 不 fail-closed 业务（与 §5.6 记账同策略），P3 提权通道再收紧为硬前置。
   *
   * @param event - §7 事件词表
   * @param data - 事件载荷（hash 走 canonicalJson，键序无关）
   * @param opts.ignoreRunOverride - true = 忽略 run 级 effectOpsAudit 粘滞值
   *   （准入拒绝发生在 run 起点之前，不受上一轮 run 的 opsAudit:'off' 影响）
   */
  private recordOpsAudit(
    event: OpsAuditEvent,
    data: Record<string, unknown>,
    opts?: { ignoreRunOverride?: boolean },
  ): void {
    const mode =
      (opts?.ignoreRunOverride ? undefined : this.effectOpsAudit) ??
      this.config.effectPolicy?.opsAudit ??
      'on';
    if (mode !== 'on') return;
    if (!this.opsJournal) {
      // 缺省按 agent 分文件：多 agent 并发追加同一文件会共享 tail → seq 撞号，
      // verify 会误报断裂。分文件 = 各自单写者，链严格成立。
      const path =
        this.config.effectPolicy?.opsAuditPath ??
        this.config.opsAuditPath ??
        join(getOctopiHome(), 'audit', `ops.${this.opsAuditAgentId ?? 'unknown'}.jsonl`);
      this.opsJournal = new OpsAuditJournal({ path });
      // 装载即全链校验 + 断链告警（ops §9「hash 链校验」接线，T0 档）
      this.opsJournal.verifyAndAlert();
    }
    try {
      // M3（缺口 #10）：账目统一补租户键（origin.tenantId）——优先序：调用方显式
      // origin.tenantId（不覆写）> 事件 session 分槽（并发防串标，评审 M3c）> 实例槽。
      // hash 覆盖 data 全部内容（canonicalJson）：补键不破链（历史条目逐条独立校验）。
      const rawOrigin = data.origin;
      // origin 非对象 = 载荷畸形（评审 n3）：不静默吞、不改写原值（丢审计数据），
      // 显式降级申报后不注入租户键
      const originOk = rawOrigin === undefined || rawOrigin === null || typeof rawOrigin === 'object';
      if (!originOk) {
        this.noteOpsDegradation(`ops_audit_origin_not_object: origin is ${typeof rawOrigin}, tenant key not injected`);
      }
      const origin = (originOk && rawOrigin ? rawOrigin : {}) as Record<string, unknown>;
      const tenantKey =
        (typeof origin.tenantId === 'string' ? origin.tenantId : undefined) ??
        (typeof origin.sessionId === 'string'
          ? this.opsAuditTenantsBySession.get(origin.sessionId)
          : undefined) ??
        this.opsAuditTenantId;
      const payload = originOk && tenantKey ? { ...data, origin: { ...origin, tenantId: tenantKey } } : data;
      const entry = this.opsJournal.append(event, payload);
      // ops P5 审计外送（原则 8：唯一不可抵赖档）：本地链防改写，外送防尾部截断/删除。
      // 外送失败不回滚本地账（已落链），但必须降级申报——丢外送就是丢不可抵赖性。
      const exporter = this.resolveOpsExporter();
      if (exporter) {
        try {
          exporter.forward({
            count: entry.seq,
            tailHash: entry.hash,
            entry,
            forwardedAt: Date.now(),
          });
        } catch (exportErr) {
          this.noteOpsDegradation(
            `ops_audit_export_failed: ${exportErr instanceof Error ? exportErr.message : String(exportErr)}`,
          );
        }
      }
    } catch (err) {
      // 只吞「写失败」这一类，转成降级申报；账本损坏（ops_audit_corrupt）同样走这里。
      this.noteOpsDegradation(
        `ops_audit_write_failed: ${err instanceof Error ? err.message : String(err)}`,
      );
    }
  }

  /**
   * 对外 ops 记账口（账本 + 观测双写）——run 准入拒绝等发生在 Runner 执行流之外、
   * 但属同一 ops 语义面的事件（如 gateway 侧 knowledge.required 闸门）用它对齐
   * `ops.config.security_changed` / `ops.kill_switch.tripped` 的三件套待遇。
   * （不叫 recordOpsEvent：与工具上下文的同名回调（仅账本）区分。）
   *
   * @param event - §7 事件词表
   * @param data - 事件载荷（hash 走 canonicalJson，入账本）
   * @param origin - 触发者锚点（观测事件的 agentId/sessionId；账本锚未落定时补锚）
   */
  recordAdmissionRefusal(
    event: OpsAuditEvent,
    data: Record<string, unknown>,
    origin: { agentId: string; sessionId: string; tenantId?: string },
  ): void {
    // 账本按 agent 分文件：事件发生在 run 起点之前（如准入拒绝）时锚未落定，用 origin 补锚
    if (!this.opsAuditAgentId) this.opsAuditAgentId = origin.agentId;
    if (!this.opsAuditSessionId) this.opsAuditSessionId = origin.sessionId;
    // M3 评审 M3b：显式 tenantId 每次登记进 session 分槽（不再只认首写）；实例槽仅作
    // 无 session 事件的最后回退
    if (origin.tenantId) {
      this.opsAuditTenantsBySession.set(origin.sessionId, origin.tenantId);
      if (!this.opsAuditTenantId) this.opsAuditTenantId = origin.tenantId;
    }
    // 准入拒绝不受上一轮 run 的 effectOpsAudit 粘滞值影响（否则审计缺口重现）
    this.recordOpsAudit(event, data, { ignoreRunOverride: true });
    this.emitObserved({
      type: event,
      timestamp: Date.now(),
      agentId: origin.agentId,
      sessionId: origin.sessionId,
      data: { ...data },
    } as never);
  }

  /** 外送收口（懒建；仅配置了宿主侧收口路径时启用） */
  private resolveOpsExporter(): OpsAuditExportSink | undefined {
    const exportPath =
      this.config.effectPolicy?.opsAuditExportPath ?? this.config.opsAuditExportPath;
    if (!exportPath) return undefined;
    if (!this.opsExporter) {
      this.opsExporter = new OpsAuditFileExportSink({ path: exportPath });
    }
    return this.opsExporter;
  }

  /**
   * 审计链路降级申报（写失败/外送失败）。
   * 双通道：harness 字段会被下一次 run 起点重置抹掉，必须同时发在线事件（评审实证）。
   */
  private noteOpsDegradation(reason: string): void {
    this.harness.securityDegraded = [
      ...(this.harness.securityDegraded ?? []),
      reason as never,
    ];
    this.emitObserved({
      type: 'ops.policy.degraded',
      timestamp: Date.now(),
      agentId: this.opsAuditAgentId,
      sessionId: this.opsAuditSessionId,
      data: {
        degradation: [reason],
        requestedVsEffective: { requestedMode: 'n/a', mode: 'n/a' },
        origin: { sessionId: this.opsAuditSessionId, agentId: this.opsAuditAgentId ?? '' },
      },
    });
  }

  /**
   * 注入 Observer Hub（Gateway / 测试用）
   *
   * @param hub - ObserverHub 实例
   */
  setObserverHub(hub: import('../observability/observer/hub.js').ObserverHub | undefined): void {
    this._observerHub = hub;
  }

  /**
   * 注入观测专属事件出口（跨进程桥：run 实例 → gateway）。
   *
   * emitObserved 事件分两类：loop adapted 事件（已进 execute 流 yield，`streamed` 标记）
   * 与观测专属事件（context.layers.assembled / tool.exec.update / run.timing 等，
   * 只进 Hub+EventBus、不进事件 yield 流）。进程内 EventBus 的可见性在 run/gateway
   * 拆分后不再跨进程，专属事件经此 sink 转 notify('session_event') 过网线；
   * streamed 事件已在 execute 流中，不得重复过线。
   *
   * @param sink - 专属事件回调（异常 fail-open，不中断 run）
   */
  setObservedEventSink(sink: ((event: import('@octopi-agent/core/primitives/event-bus.js').AgentEvent) => void) | undefined): void {
    this._observedEventSink = sink;
  }

  /**
   * 发射事件：先采 Observer Hub，再进 EventBus（协调总线）。
   *
   * @param event - §7 事件词表
   * @param opts.streamed - 事件已经 execute 流 yield（loop adapted）；此时不再走
   *   observedEventSink，防跨进程桥重复过线
   */
  private emitObserved(
    event: import('@octopi-agent/core/primitives/event-bus.js').AgentEvent,
    opts?: { streamed?: boolean },
  ): void {
    try {
      this._observerHub?.ingestEvent(event);
    } catch {
      // 观测 fail-open：不阻断事件广播
    }
    // sink 先于 bus：bus 监听抛错不该吞掉跨进程出口（NIT-1；fail-open 语义完整）
    if (!opts?.streamed) {
      try {
        this._observedEventSink?.(event);
      } catch {
        // 观测 fail-open：桥转发失败不中断 run（与 Hub 同语义）
      }
    }
    this._events?.emit(event);
  }

  /**
   * 注入模型快照解析器（Gateway 在 buildAgent 后调用）
   *
   * @param resolver - modelRef → ResolvedModel
   */
  setModelResolver(
    resolver: SessionAwareRunnerConfig['resolveModelOverride'],
  ): void {
    this.resolveModelOverride = resolver;
  }

  /**
   * 提取 run 级 modelRef
   *
   * 优先级：
   * 1. 消息级覆盖（RunConfig.model，仅当调用方显式传入）
   * 2. 会话覆盖（session.metadata.model）
   * 3. undefined → Resolver 按 agent 默认解析
   *
   * **不要**把 agent 默认模型写进 RunConfig.model，否则会吞掉会话覆盖。
   */
  private readRunModelRef(
    session: SessionData,
    runConfig: RunConfig,
  ): string | undefined {
    const fromRun = runConfig.model?.trim() || undefined;
    const sessionMetaModel = session.metadata?.model;
    let fromSession: string | undefined;
    if (typeof sessionMetaModel === 'string') {
      fromSession = sessionMetaModel.trim() || undefined;
    } else if (sessionMetaModel && typeof sessionMetaModel === 'object') {
      const obj = sessionMetaModel as { provider?: unknown; model?: unknown };
      if (typeof obj.model === 'string' && obj.model) {
        fromSession = typeof obj.provider === 'string' && obj.provider
          ? `${obj.provider}/${obj.model}`
          : obj.model;
      }
    }
    return fromRun || fromSession || undefined;
  }

  /** 设置自主子系统运行时 */
  setSubsystemRuntime(runtime: import('../collaboration/autonomous-subsystem/runtime.js').SubsystemRuntime): void {
    this._subsystemRuntime = runtime;
  }

  /** 补录触发协调器（idle 漂移 / 硬收敛快照） */
  setBackfillTrigger(trigger: import('../memory/backfill-trigger.js').BackfillTrigger | undefined): void {
    this._backfillTrigger?.dispose();
    this._backfillTrigger = trigger;
  }

  /** health 探测（govern 双脉搏） */
  setMemoryHealthProbe(probe: import('../memory/health-probe.js').MemoryHealthProbe | undefined): void {
    this._memoryHealthProbe?.stop();
    this._memoryHealthProbe = probe;
  }

  /**
   * 释放 Runner 侧后台定时器/监听（BackfillTrigger / HealthProbe / SubsystemRuntime）。
   * Gateway 热重建 agent 或进程内多次 build 时必须调用，否则 timer 泄漏、重复 emit。
   */
  dispose(): void {
    this._backfillTrigger?.dispose();
    this._backfillTrigger = undefined;
    this._memoryHealthProbe?.stop();
    this._memoryHealthProbe = undefined;
    this._subsystemRuntime?.dispose();
    this._subsystemRuntime = undefined;
  }

  /** 设置工具运行时上下文提供者 */
  setToolContextProvider(provider: ToolContextProvider): void {
    this.toolContextProvider = provider;
  }

  private steeringProvider?: () => Promise<Message[]>;

  /** 注册一个运行期提示源（只进 steering 接缝）；单槽，后注册者覆盖前注册者。 */
  setSteeringProvider(provider: (() => Promise<Message[]>) | undefined): void {
    this.steeringProvider = provider;
  }

  /**
   * 设置 persona 解析器
   *
   * 每次 handle 且 RunConfig.systemPrompt 为空时调用；
   * 文件变更后下一轮自动生效，无需重启。
   *
   * @param resolver - 从磁盘解析纯 persona
   * @param initialCleanPersona - build 时读到的磁盘 persona（可能为 ''）；
   *   用于区分「从未有人格文件」（保留默认 tools prompt）与「有过后被删空」（热删除清空）
   */
  setSystemPromptResolver(resolver: () => Promise<string>, initialCleanPersona = ''): void {
    this.systemPromptResolver = resolver;
    // 仅首次挂 resolver 时播种；替换 resolver 不得用可能被 injectedContext 污染的 context 覆盖
    if (this.lastCleanPersonaPrompt === undefined) {
      this.lastCleanPersonaPrompt = initialCleanPersona;
    }
  }

  /**
   * 解析本 agent **当前** persona 内容（委派拼子 systemPrompt 用，persona 单一来源）。
   *
   * 空值语义与 handle 的 basePrompt 逐分支对齐：
   * - resolver 读到内容 → 返回内容（同一 resolver 现读，热更新一致）
   * - resolver 读空：曾有 persona（热删除）→ 空串；从未有 → 保留 build 时 fallback
   *   （如默认 tools prompt；其工具清单与子 run 权限收窄后的工具面可能不一致，
   *   正常 run 同等成立，属 builder「prompt 不得宣称调不到的工具」的既有约束）
   * - 无 resolver（内联 persona）→ `agent.context.systemPrompt`
   *
   * 只读快照，不更新 `lastCleanPersonaPrompt`。磁盘读失败**不吞错**：原样抛出，
   * 由委派接线（wiring `resolvePersonaOf`）带 agentId 归因显式降级。
   *
   * @returns persona 文本（agent 无任何 persona 且无 build fallback 时为空串）
   * @throws persona 磁盘解析失败
   */
  async resolvePersonaNow(): Promise<string> {
    if (!this.systemPromptResolver) {
      return this.agent.context.systemPrompt || '';
    }
    const resolved = await this.systemPromptResolver();
    if (resolved) return resolved;
    // 读空两分支与 handle 同语义：曾有（热删除）→ 清空；从未有 → 保留 build 时 fallback
    return (this.lastCleanPersonaPrompt ?? '') !== ''
      ? ''
      : this.agent.context.systemPrompt || '';
  }

  /**
   * 设置 system prompt 层装配器
   *
   * 每轮在 persona resolve 与 injectedContext 计算完成后调用，
   * 替代原先的字符串拼接。未设置时保持旧路径（兼容）。
   *
   * E8 契约：`injectedContext` 保持合并形态（兼容旧 assembler，零能力丢失）；
   * 拆分字段 `volatileContext`（易变份→快照）与 `runtimeAnchors`（稳定份→system）同时传入，
   * 默认 assembler 优先用拆分字段；降级/无 assembler 路径同样产出快照（E8 形态不破）。
   */
  setSystemPromptAssembler(
    assembler: (input: {
      sessionId: string;
      agentId?: string;
      messages: Message[];
      persona: string;
      injectedContext?: string;
      /** E8：易变注入份（datetime/tasks/guidance）；优先于 injectedContext */
      volatileContext?: string;
      /** E8：稳定运行时锚点（留 system prompt） */
      runtimeAnchors?: string;
      /** 插件 before_prompt_build 贡献正文（并入快照 runtime 层记账） */
      pluginRuntimeSnapshot?: string;
      contextWindow?: number;
      topicHints?: string;
      signal?: AbortSignal;
    }) => Promise<{
      systemPrompt: string;
      /** E8：本轮易变快照（消息尾部插槽送达） */
      runtimeSnapshot?: string;
      manifest?: import('../context/layer-types.js').AssembleManifest;
      /** true = 输入插件快照已并入快照 runtime 层（槽正文不重复拼接） */
      pluginSnapshotIncluded?: boolean;
    }>,
    clearSession?: (sessionId: string) => void,
  ): void {
    this.systemPromptAssembler = assembler;
    this.systemPromptAssemblerClear = clearSession;
  }

  /**
   * 注入 Wisdom 归因窗口记账（run 收尾；学习环）
   */
  setWisdomAttributionSink(
    sink: (
      info: import('../memory/wisdom-attribution.js').WisdomRunWindowInfo,
    ) => void | Promise<void>,
  ): void {
    this.wisdomAttributionSink = sink;
  }

  /**
   * 注入 turn 级 Knowledge grounding（可选）
   */
  setGroundingAssembler(
    assembler: (input: {
      sessionId: string;
      agentId?: string;
      messages: Message[];
    }) => Promise<{
      query: string;
      mode: 'inject' | 'hint' | 'none';
      hits: Array<{ path: string; startLine: number; endLine: number; text: string }>;
      hint?: string;
      coverage?: number;
      tokens: number;
      text?: string;
    }>,
  ): void {
    this.groundingAssembler = assembler;
  }

  /** 通知委派服务：结果已真正写入父上下文，而非仅仅发进事件总线。 */
  setDelegationDeliveryAck(ack: ((delegationId: string) => void) | undefined): void {
    this.delegationDeliveryAck = ack;
  }

  private delegationDeliveryAck?: (delegationId: string) => void;

  /**
   * 处理一条消息
   *
   * @param sessionId - Session 标识
   * @param input - 用户输入消息
   * @param runConfig - Agent 运行配置
   * @param signal - 中止信号
   * @yields AgentEvent 事件流（向后兼容格式）
   */
  async *handle(
    sessionId: string,
    input: Message,
    runConfig: RunConfig,
    signal?: AbortSignal,
    inboxBinding?: SessionInboxBinding,
    initialInboxEntry?: SessionInboxEntry,
  ): AsyncGenerator<import('@octopi-agent/core/primitives/event-bus.js').AgentEvent> {
    /** 本轮文件 undo（L3）；中止保留，其余出口 commit */
    let turnFileUndo: import('../extension/execution-environment/undo-log.js').TurnFileUndoLog | undefined;
    // run 收口计时（`[timing]` 探针转正，F3）：wait/build/run_end 走 eventSink → trace
    const timingRunEnter = Date.now();
    // 1. 并发门控（如果配置了 SessionGate）；排队期间响应 abort
    const gate = this.config.sessionGate;
    let gateRelease: (() => void) | undefined;
    if (gate) {
      try {
        gateRelease = await gate.enter(signal);
      } catch (err) {
        // 用户中止：空 generator，Runtime 按 signal.aborted 判 skipped(aborted)，勿成 failed
        if (signal?.aborted) {
          return;
        }
        throw err;
      }
    }

    // 2. 获取锁（等锁期间响应 abort；被中止则不进入 Run）
    let release: () => void;
    try {
      release = await this.acquireLock(sessionId, signal);
    } catch (err) {
      if (signal?.aborted) {
        gateRelease?.();
        return;
      }
      throw err;
    }

    // 拿锁后若已中止：不 load / 不 push，避免幽灵用户消息（arch/agent-runtime.md 审查项）
    if (signal?.aborted) {
      release();
      gateRelease?.();
      return;
    }
    let inboxRun: SessionInboxRun | undefined;

    // run.timing 先落 trace（eventSink 时序保真）；Hub 侧投递推迟到 recordRunStart 之后——
    // 否则 run_start/context_ready 早于 run 记录创建，会被 ingestEvent 归到上一轮 run
    const pendingObservedTimings: import('@octopi-agent/core/primitives/event-bus.js').AgentEvent[] = [];
    const runStartTiming = {
      type: 'run.timing',
      timestamp: Date.now(),
      sessionId,
      agentId: runConfig.agentId ?? 'default',
      data: { stage: 'run_start', waitMs: Date.now() - timingRunEnter },
    } as import('@octopi-agent/core/primitives/event-bus.js').AgentEvent;
    try {
      inboxRun = inboxBinding
        ? inboxBinding.inbox.open(
            sessionId,
            runConfig.agentId ?? 'default',
            inboxBinding.runId,
            inboxBinding.entries,
            { model: runConfig.model, provider: runConfig.modelProvider },
          )
        : undefined;
      if (inboxRun && initialInboxEntry) inboxRun.take(initialInboxEntry.id);
      this.config.eventSink?.(runStartTiming, { sessionId, agentId: runConfig.agentId ?? 'default' });
      pendingObservedTimings.push(runStartTiming);
    } catch (err) {
      // open/eventSink 抛错不得跳过 release：否则锁泄漏 + inbox active 永不清（评审 F7）
      inboxRun?.close();
      release();
      gateRelease?.();
      throw err;
    }
    // buildMs 从拿锁后起算（含 wait 会双重计时；F3-d 耗时区按分段展示）
    const runStartTs = Date.now();

    const _agentId = runConfig.agentId ?? 'default';
    /** 本 run 身份单源（m1，2026-11-09 评审）：runScope 构造与 afterStep 归属共用同一对象 */
    const runIdentity: RunIdentity = { sessionId, agentId: _agentId };

    /** Observer 收口状态（finally 统一关闭，含异常路径） */
    let observerRunId = '';
    let observerFinalMessages: Message[] | undefined;
    let observerEndReason: string | undefined;
    /** Wisdom 归因窗口素材（装配时抓 sources/query，收尾时切本轮 assistant 文本） */
    let wisdomInjectedIds: string[] = [];
    let wisdomSemanticHitIds: string[] = [];
    let runQueryText = '';
    let runMessagesBase = 0;
    /**
     * 桥接状态（assistant 文本 / 停止原因）。
     *
     * 声明在 try 之外：finally 的 run_end 观测要读 stopReason，
     * 否则「run 为什么结束」在日志里不可见。
     */
    const adaptState: {
      assistantContent: string;
      callStreamedContent?: string;
      lastStepContent?: string;
      lastStepError?: boolean;
      errorMessage?: string;
      lastUserContent: string;
      stopReason?: string;
      stopMessage?: string;
      stopDetail?: string;
      loopEndReason?: string;
    } = { assistantContent: '', lastUserContent: '' };
    let observerErrorMsg: string | undefined;
    let hasStepEnd = false;
    /** 正常完成时需在持久化后真删 metadata.lastStop（save 浅合并删不掉） */
    let clearLastStop = false;
    /** 本 user turn 内第 N 次 LLM 调用（0-based；cache 观测） */
    let llmCallIndexInUserTurn = 0;

    try {
      // in-run 压缩承接面：handle 持锁期间登记（requestInRunCompact 判定锚；带 run 归属 agentId 供 E4 键校验）
      this.activeHandleSessions.set(sessionId, _agentId);
      // 3. 加载或创建 session
      let session = await this.store.load(sessionId);
      if (!session) {
        session = this.createSession(sessionId, _agentId, runConfig.principal?.tenantId);
        await this.store.save(sessionId, session);
        await this.config.extensionHooks?.observe('session_start', {
          sessionId,
          agentId: _agentId,
          ...(runConfig.principal === undefined ? {} : { principal: runConfig.principal }),
          ...(signal === undefined ? {} : { signal }),
          reason: 'created',
        });
      }
      /** 上下文租约点之前的 Discourse 前缀（写回时并回，不进默认 LLM 窗口） */
      let contextLeasePrefix: Message[] = [];
      // 模型 2：历史数据缺省 primary 时回填（单 agent 行为不变）
      if (!session.primaryAgentId) {
        session.primaryAgentId = session.agentId || _agentId;
      }
      if (!session.tasks) session.tasks = [];
      // 校准状态恢复（取舍③配套）：上次 run persist 的锚+样本回填——本轮第一请求即
      // anchored/calibrated，消除「重启后跑几轮才校准」冷启动（best-effort：不阻塞 run）
      const persistedCalibration = (session.metadata as Record<string, unknown> | undefined)?.calibration;
      if (persistedCalibration && typeof (this.harness as { importCalibration?: (d: unknown) => void }).importCalibration === 'function') {
        try {
          (this.harness as { importCalibration?: (d: unknown) => void }).importCalibration!(persistedCalibration);
        } catch (err) {
          console.warn(`[ctx] session=${sessionId} calibration restore failed: ${err instanceof Error ? err.message : String(err)}`);
        }
      }

      // E6：可选 ACL（注入时才强制）；primary 自动 owner；带入 agent 天花板
      const acl = this.config.sessionAcl;
      let sessionToolRights:
        | import('../governance/session-acl/types.js').ToolRights
        | undefined;
      // D3：本 Run 的 effective rights，供委派传播（只读，不改共享 harness）
      let runSessionRights:
        | import('../governance/session-acl/types.js').EffectiveSessionRights
        | undefined;
      if (acl) {
        const auth = acl.authorizeRun({
          session,
          agentId: _agentId,
          // D3：Run 级天花板与模板天花板取交集，只收紧不放宽
          agentMax: tightenSessionRights(
            this.config.agentMaxSessionRights,
            runConfig.rightsCeiling,
          ),
        });
        if (!auth.ok) {
          yield {
            type: 'engine.error',
            timestamp: Date.now(),
            agentId: _agentId,
            sessionId,
            // 授权拒绝是引擎侧拒止（非模型层失败）：分类轴与退出码分流依据
            // satisfies 让 data 形状过 event-map 校验（整事件 as never 绕过了它）
            data: {
              error: auth.reason ?? 'session ACL denied run',
              kind: 'internal',
              reason: 'denied',
            } satisfies AgentEventMap['engine.error'],
          } as never;
          return;
        }
        sessionToolRights = auth.rights?.toolRights;
        runSessionRights = auth.rights;
      }
      // SEC-2: keep rights on this run only (harness is shared across sessions)
      const runToolRights = sessionToolRights;
      const runToolPolicy = this.config.agentToolPolicy;

      // 4. 上下文租约（opt-in；只标截断点，不改 Discourse）
      this.applyContextLease(session);

      // 4a. 新一轮开始：作废上一轮中止标记（避免已完成轮仍显示编辑重发）
      if (session.metadata?.abortedTurn) {
        session.metadata = { ...session.metadata };
        delete session.metadata.abortedTurn;
        // 与 save 浅合并对齐：立即 updateMetadata 真删，防止本轮 save 又合并回来
        if (this.store.updateMetadata) {
          await this.store.updateMetadata(sessionId, (meta) => {
            delete meta.abortedTurn;
          });
        }
      }

      // 4b. 绑定会话任务服务（工具与注入共用同一内存对象）
      this.config.sessionTaskService?.attachSession(session);

      // 4c. turn 信封：补闭上一 turn；分配本 turn id（t1,t2,… 会话内单调）
      this.ensurePreviousTurnClosed(session);
      // 计数器污染防护：非数值（NaN/null 经 JSON 往返）一律回退 0，防 'tNaN' 与静默复用
      const prevTurnSeq = Number(session.metadata?.turnSeq ?? 0);
      const turnSeq = (Number.isFinite(prevTurnSeq) ? prevTurnSeq : 0) + 1;
      let currentTurnId = formatTurnId(turnSeq);
      session.metadata = { ...session.metadata, turnSeq };
      // 计数器分配即持久化：收尾整包 save 之前中断（冻结/被杀）会丢 turnSeq，
      // 续跑随后复用已闭 turn 的 id（2026-10-28 事故链第一环）。
      await this.persistTurnSeq(sessionId, turnSeq);
      const closedInsertedTurnIds = new Set<string>();
      const allocateInsertedTurnId = async (): Promise<string> => {
        // consumeMessages 目前被 Loop 串行 await 调用（单消费者）；若未来并发化，
        // 这里的 read-increment-write 会双分配同 seq——并发前必须换原子分配
        const prevSeq = Number(session.metadata?.turnSeq ?? 0);
        const seq = (Number.isFinite(prevSeq) ? prevSeq : 0) + 1;
        session.metadata = { ...session.metadata, turnSeq: seq };
        await this.persistTurnSeq(sessionId, seq);
        return formatTurnId(seq);
      };

      const extensionHooks = this.config.extensionHooks;
      if (extensionHooks) {
        const originalPrompt = getTextContent(input.content);
        const prepared = await extensionHooks.transform('agent_turn_prepare', {
          sessionId,
          agentId: _agentId,
          ...(runConfig.principal === undefined ? {} : { principal: runConfig.principal }),
          ...(signal === undefined ? {} : { signal }),
          prompt: originalPrompt,
          messages: session.messages,
        }, originalPrompt);
        if (typeof prepared.value !== 'string') {
          throw new Error('agent_turn_prepare must produce a prompt string');
        }
        if (typeof input.content === 'string') input.content = prepared.value;
        else if (Array.isArray(input.content)) {
          input.content = input.content.map((block) => block.type === 'text'
            ? { ...block, text: prepared.value as string }
            : block);
        }
      }

      // 5. 追加用户消息（正文稍后一次定形为 <turn_start>）
      session.messages.push(input);
      session.meta.lastInteractionAt = Date.now();
      session.meta.updatedAt = Date.now();
      this._backfillTrigger?.noteActivity(sessionId, _agentId, session.meta.lastInteractionAt);

      // 通知子系统：主会话生命周期态（通用）
      this.emitObserved({
        type: 'session.lifecycle.updated',
        timestamp: Date.now(),
        agentId: _agentId,
        sessionId,
        data: {
          lifecycle: 'active',
          lastInteractionAt: session.meta.lastInteractionAt,
        },
      });

      // 状态机：→ processing
      // 持锁后无并发 handle；processing/error 残留来自崩溃或异常退出，先恢复再进入
      const sm = this.getOrCreateStateMachine(sessionId, session.meta.status);
      if (!sm.canTransition('processing')) {
        if (sm.canTransition('idle')) {
          sm.transition('idle');
        } else {
          sm.force('idle');
        }
      }
      sm.transition('processing');
      session.meta.status = sm.state;

      // 6. 会话任务注入
      let effectiveRunConfig = runConfig;
      if (this.config.sessionTaskService) {
        const taskInjection = renderSessionTasksInjection(session.tasks ?? []);
        if (taskInjection) {
          const baseInjected = runConfig.injectedContext;
          effectiveRunConfig = {
            ...runConfig,
            injectedContext: baseInjected ? `${baseInjected}\n\n${taskInjection}` : taskInjection,
          };
        }
      }

      // 6b. 会话日程注入（arch/session-schedules.md §8）
      if (this.config.sessionScheduleService) {
        const schedules = this.config.sessionScheduleService.list(session.id, {
          activeOnly: true,
        });
        const { renderSessionSchedulesInjection } = await import(
          '../session/schedules/render.js'
        );
        const scheduleInjection = renderSessionSchedulesInjection(schedules);
        if (scheduleInjection) {
          const baseInjected = effectiveRunConfig.injectedContext;
          effectiveRunConfig = {
            ...effectiveRunConfig,
            injectedContext: baseInjected
              ? `${baseInjected}\n\n${scheduleInjection}`
              : scheduleInjection,
          };
        }
      }

      // 7. 应用自主子系统的待处理注入
      if (this._subsystemRuntime) {
        if (this._events) {
          this._subsystemRuntime.setMainAgentContext({
            messages: session.messages,
            runConfig: effectiveRunConfig,
            events: this._events,
            sessionLifecycle: session.lifecycle?.lifecycle ?? 'active',
            lastInteractionAt: session.meta.lastInteractionAt,
            idleMs: Date.now() - (session.meta.lastInteractionAt ?? Date.now()),
            extractionStatus: 'pending',
          });
          // 注入指标
          this._subsystemRuntime.metrics.update('step.count', session.messages.filter(m => m.role === 'assistant').length);
        }
        this._subsystemRuntime.applyPendingInjections(session.messages);

        // steering / escalate：当前轮次立即生效（escalate 优先，写入 injectedContext）
        const guidance = this._subsystemRuntime.consumePendingGuidance();
        if (guidance) {
          const base = effectiveRunConfig.injectedContext;
          effectiveRunConfig = {
            ...effectiveRunConfig,
            injectedContext: base ? `${base}\n\n${guidance}` : guidance,
          };
        }
      }

      // P3：effectPolicy → L2 path containment + session 临时 root
      // 必须在 Runtime 注入之前，system prompt 才能带上 allowRoots / effectMode
      {
        // ops P2：账本 agent/session 锚先于首笔账（漂移记录）落定
        this.opsAuditAgentId = _agentId;
        this.opsAuditSessionId = sessionId;
        // M3：租户键锚与 principal 归属同口径（会话归属优先 → claim → agent 归属）；
        // 归属取值走 sessionTenantOf 单一取值点（`SessionData.tenantId ?? meta.tenantId`）
        this.opsAuditTenantId =
          sessionTenantOf(session) ?? effectiveRunConfig.principal?.tenantId ?? this.config.tenantId;
        // 并发防串标（评审 M3c）：按 session 分槽，事件按 origin.sessionId 解析
        if (this.opsAuditTenantId) {
          this.opsAuditTenantsBySession.set(sessionId, this.opsAuditTenantId);
        }
        // ops P2 §4.3/§8.4：安全配置漂移守卫——先于解析与探测判定（漂移是配置事实）。
        // 漂移 = 拒新 run + ops.config.security_changed，直至宿主重启/署名确认。
        const integrity = await this.config.securityIntegrity?.recheck();
        if (integrity && !integrity.ok) {
          const driftData = {
            changed: integrity.changed,
            action: 'refuse_new_run',
            // §7 要的旧→新摘要 + 来源/署名态：谁改的无法从文件判定（agent 写 vs 宿主写
            // 同样是磁盘字节），如实记 unattributed + 未署名
            previousFingerprint: this.config.securityIntegrity?.fingerprint ?? null,
            currentFingerprint: integrity.currentFingerprint ?? null,
            source: 'unattributed',
            hostAttested: false,
            origin: { sessionId, agentId: _agentId },
          };
          this.recordOpsAudit('ops.config.security_changed', driftData);
          this.emitObserved({
            type: 'ops.config.security_changed',
            timestamp: Date.now(),
            agentId: _agentId,
            sessionId,
            data: { ...driftData },
          });
          throw new Error(
            `security_config_drift: security-relevant config changed on disk outside the console channel (changed: ${integrity.changed.join(', ')}); ` +
              `restart required to re-attest (restart adopts what is on disk — treat the human restart as the attestation act). ` +
              `Console/WebUI config writes re-attest automatically; this drift means the file was edited directly, bypassing the console`,
          );
        }
        // ops P5 kill switch：宿主侧急停哨兵——run 准入即拒（不依赖 LLM 判断/agent 合作）
        {
          const { checkKillSwitch, defaultKillSwitchPath } = await import(
            '../extension/execution-environment/kill-switch.js'
          );
          this.killSwitchPaths = [
            this.config.killSwitchPath ?? defaultKillSwitchPath(_agentId),
          ];
          const killState = checkKillSwitch(this.killSwitchPaths);
          if (killState.engaged) {
            const killData = {
              path: killState.path,
              action: 'refuse_run',
              origin: { sessionId, agentId: _agentId },
            };
            this.recordOpsAudit('ops.kill_switch.tripped', killData);
            this.emitObserved({
              type: 'ops.kill_switch.tripped',
              timestamp: Date.now(),
              agentId: _agentId,
              sessionId,
              data: { ...killData },
            } as never);
            throw new Error(
              `kill_switch_active: agent execution is halted by the host sentinel (${killState.path}); ` +
                `remove it (\`octopi ops revive <agentId>\`) to resume`,
            );
          }
        }
        const {
          resolveEffectiveEffectPolicy,
          readSessionEffectOverrides,
          mergeTransactionRoots,
          requiresJail,
          buildOpsJailState,
        } = await import('../extension/execution-environment/effect-policy.js');
        const { expandHomePath } = await import('../../paths.js');
        const { probeProcessIsolation } = await import(
          '../extension/execution-environment/process-isolation.js'
        );
        const isolation = await probeProcessIsolation();
        const eff = resolveEffectiveEffectPolicy(
          this.config.effectPolicy ?? {},
          this.config.agentWorkspace ?? effectiveRunConfig.cwd ?? undefined,
          isolation,
        );
        const sessionExtraRoots = readSessionEffectOverrides(session.metadata).transactionRoots;
        this.effectPathContainment = eff.pathContainment;
        this.effectRefuseFinalSymlink = eff.refuseFinalSymlink;
        this.effectPathDenylist = eff.pathDenylist;
        this.effectChannel = eff.effects;
        this.effectAllowRoots = mergeTransactionRoots(eff.allowRoots, sessionExtraRoots);
        // 受信写根与 ① 同源同步（评审 #6）：session 临时 roots 也必须进 ②，
        // 否则「session 声明 root → ① 放行、② 仍 critical」的矛盾在 session 级重演。
        {
          // 结构化 duck-typing：Core 的 SecurityGuard 接口不承诺该方法，
          // 只有 engine 默认实现（及愿意支持受信写根的自定义实现）提供。
          const security = this.harness.security as
            | { getToolCallRiskPolicy?: () => unknown }
            | undefined;
          const policy = security?.getToolCallRiskPolicy?.() as
            | { setTrustedWrite?: (ctx: unknown) => void }
            | undefined;
          if (policy && typeof policy.setTrustedWrite === 'function') {
            // 路径取自 declaredTransactionRoots（**绝对路径**），**不能**取
            // transactionRootKinds——那是语义标签 `'workspace'|'memory'|'host'`，
            // 拿标签匹配真实路径永远失败，受信写根会静默失效（v0.137.15 修）。
            // workspace 不在其中：它是工具基准目录，不是「授权写系统路径」。
            const roots = mergeTransactionRoots(eff.declaredTransactionRoots, sessionExtraRoots);
            policy.setTrustedWrite(
              roots.length > 0
                ? {
                    transactionRoots: roots,
                    pathDenylist: eff.pathDenylist,
                    shellReversible: eff.shellJournal === 'snapshot',
                  }
                : undefined,
            );
          }
        }
        this.effectMode = eff.mode;
        this.effectCommitManual = eff.commit === 'manual';
        this.effectProcessLimits = eff.processLimits;
        this.effectShellEscape = eff.shellEscape;
        this.effectShellJournal = eff.shellJournal;
        this.effectNetwork = eff.network;
        this.effectJail = eff.jail;
        this.effectEscalation = eff.escalation;
        this.effectDangerousCommands = eff.dangerousCommands;
        // ops P4：特权部署标记 = 授权无笼 / full 档 / root·elevated 进程（§5 P4 root 部署语义）
        {
          const { isProcessElevated } = await import(
            '../extension/execution-environment/privileged-exec.js'
          );
          this.effectPrivileged = eff.privileged || (await isProcessElevated());
        }
        this.effectRequireJail = requiresJail(eff);
        // 严格凭证绑定只跟 untrusted 承诺走（历史语义）：jail=require/refuse 不得
        // 悄悄改变 host/project 的凭证行为
        this.effectRequireCredentialBindings =
          this.config.requireCredentialBindings === true ||
          (eff.requestedMode === 'untrusted' && eff.mode === 'untrusted');
        this.effectHomeWrite = eff.mode === 'project' || eff.mode === 'host';
        this.effectShellJournalLimit = eff.shellJournalLimit;
        this.effectUndoLimit = eff.undoLimit;
        // untrusted admission: reduced surface strips egress/exec tools
        this.harness.toolSurface = eff.toolSurface;
        // 无条件重置（空也要写）：harness 跨 run 共享，条件赋值会让上一轮的降级
        // 粘到授权 run 上——「授权被记成降级」恰是 ops P0 要消灭的误报
        this.harness.securityDegraded = [...eff.securityDegraded];
        // ops P0：run 开始即记录 jail 意图 × 实测后端——「授权」与「故障」的事后判据
        // （§4.2 ops.jail.state；不等失效才留痕）。进延迟投递队列：run 记录
        // （recordRunStart）建立后才归档，否则 Hub 会把它挂到上一轮 run 或直接丢弃。
        const jailState = { ...buildOpsJailState(eff, isolation) };
        pendingObservedTimings.push({
          type: 'ops.jail.state',
          timestamp: Date.now(),
          agentId: _agentId,
          sessionId,
          data: jailState,
        });
        // ops P2：账本是「事后可查」的持久面（Observer timeline 只是在线视图）
        this.effectOpsAudit = eff.opsAudit;
        // runId 此处尚未生成（createRunId 在工具 scope 装配前）；run 归属由
        // pendingObservedTimings → run timeline 承担，账本记 session/agent 锚点
        this.recordOpsAudit('ops.jail.state', {
          ...jailState,
          origin: { sessionId, agentId: _agentId },
        });
        if (eff.securityDegraded.length > 0) {
          const degradedData = {
            degradation: eff.securityDegraded,
            requestedVsEffective: { requestedMode: eff.requestedMode, mode: eff.mode },
            origin: { sessionId, agentId: _agentId },
          };
          this.recordOpsAudit('ops.policy.degraded', degradedData);
          pendingObservedTimings.push({
            type: 'ops.policy.degraded',
            timestamp: Date.now(),
            agentId: _agentId,
            sessionId,
            data: { ...degradedData },
          });
        }
      }

      // Runtime 锚点：时间 + 工具工作目录 + 允许根/效应模式
      // cwd 与下方 I5 toolRuntime.cwd 同源同构；allowRoots 含 session 临时 root
      // E8：拆稳定锚点（留 system）与易变注入（进本轮快照）
      let runtimeAnchorsText = '';
      let runtimeVolatileText = '';
      let runtimeSnapshotText: string | null = null;
      {
        const runtimeIsolationMode: ToolIsolationMode =
          effectiveRunConfig.toolIsolation
          ?? this.config.toolIsolation
          ?? DEFAULT_TOOL_ISOLATION;
        const runtimeBaseCwd =
          (effectiveRunConfig.cwd?.trim() ? effectiveRunConfig.cwd.trim() : undefined)
          ?? (this.config.agentWorkspace?.trim() ? this.config.agentWorkspace.trim() : undefined);
        const runtimeCwd = resolveToolIsolationCwd({
          mode: runtimeIsolationMode,
          sessionId,
          baseCwd: runtimeBaseCwd,
        }).cwd;
        const rootInstructions = await loadRootInstructionsInjection(this.effectAllowRoots, {
          cwd: runtimeCwd,
        });
        const runtimeSplit = splitRuntimeEnvironmentInjection(effectiveRunConfig.injectedContext, {
          cwd: runtimeCwd,
          allowRoots: this.effectAllowRoots,
          effectMode: this.effectMode,
          rootInstructions,
        });
        runtimeAnchorsText = runtimeSplit.anchors;
        runtimeVolatileText = runtimeSplit.volatile;
        effectiveRunConfig = {
          ...effectiveRunConfig,
          injectedContext: withRuntimeEnvironmentInjection(effectiveRunConfig.injectedContext, {
            cwd: runtimeCwd,
            allowRoots: this.effectAllowRoots,
            effectMode: this.effectMode,
            rootInstructions,
          }),
        };
      }

      // 8. 工具运行时：setRuntime 仅作无 ALS 时的回退；权威身份在 RunScope
      if (this.toolContextProvider) {
        this.toolContextProvider.setRuntime(sessionId, _agentId, session.messages);
      }

      // 9. 本 Run 私有 AgentContext（宪法 I1）——禁止写入共享 agent.context.messages
      const runContext: AgentContext = {
        systemPrompt: '',
        messages: session.messages,
        // 会话级 tool 面：Client Tool 无 live client 时不进 LLM 列表
        tools: this.filterToolsForSessionRights(
          this.agent.toolsForSession(sessionId),
          runToolRights,
          runToolPolicy,
        ),
      };
      // 播种压缩状态（E4 键 = sessionId × agentId）；供 convertToLlm / 重启重建
      this.agent.setSessionCompactState(
        sessionId,
        _agentId,
        readSessionCompact(session, _agentId),
      );
      let basePrompt = effectiveRunConfig.systemPrompt;
      let personaFromResolver = false;
      if (!basePrompt && this.systemPromptResolver) {
        try {
          const resolved = await this.systemPromptResolver();
          const previouslyHadPersona = (this.lastCleanPersonaPrompt ?? '') !== '';
          this.lastCleanPersonaPrompt = resolved;
          if (resolved) {
            // 有 persona：同步到 Agent（SecurityGuard 基线在 basePrompt 定型后统一喂入）
            this.agent.setSystemPrompt(resolved);
            basePrompt = resolved;
            personaFromResolver = true;
          } else if (previouslyHadPersona) {
            // 热删除：曾有内容、现被删空 → 显式清空
            this.agent.setSystemPrompt('');
            basePrompt = '';
            personaFromResolver = true;
          } else {
            // 从未有 persona 文件：保留 build 时的 fallback（如默认 tools prompt），不视为失败
            basePrompt = '';
            personaFromResolver = false;
          }
        } catch (err) {
          // 仅磁盘读失败：回退到上次成功的纯 persona，避免吃到 injectedContext 拼接结果
          const errMsg = err instanceof Error ? err.message : String(err);
          console.warn(
            `[octopi] persona resolve failed (agent=${_agentId} session=${sessionId}): ${errMsg}; falling back to last clean persona`,
          );
          this.emitObserved({
            type: 'persona.resolve.failed',
            timestamp: Date.now(),
            agentId: _agentId,
            sessionId,
            data: { error: errMsg },
          });
          basePrompt = this.lastCleanPersonaPrompt ?? effectiveRunConfig.systemPrompt ?? '';
        }
      }
      if (!basePrompt && !personaFromResolver) {
        basePrompt = effectiveRunConfig.systemPrompt || this.agent.context.systemPrompt || '';
      }
      // 泄露基线喂入（缺省层）：值 = 本 run 的 basePrompt（persona/模板段——runConfig
      // 显式 prompt / resolver 现读 persona / build fallback），供 checkModelOutput
      // 未显式传 prompt 时的直接调用方使用。出口闸（run-agent onStepComplete 与
      // adaptLoopEvent 前的模型输出闸）优先以 runContext.systemPrompt（= runScope
      // 全装配 system prompt，模型实际所见，**有意含装配层**：泄露基线对齐 system 全文，
      // 覆盖更全；碎片过半阈值下误报可控）显式传参——两层口径不是矛盾，见接口 jsdoc。
      // 并发 run 无共享单值竞态（闸不吃本喂入值）；llm_stream_delta 流式预览已流出
      // 部分不可收回（已知边界）。
      this.harness.security?.setSystemPrompt?.(basePrompt);

      // ── Run 级模型快照：每 run 只 resolve 一次（必须在 system assembler 之前）──
      const modelRef = this.readRunModelRef(session, effectiveRunConfig);
      let resolvedModel = this.resolveModelOverride
        ? this.resolveModelOverride({
            modelRef,
            defaultProvider: effectiveRunConfig.modelProvider,
          })
        : null;
      if (extensionHooks && resolvedModel) {
        const transformed = await extensionHooks.transform('before_model_resolve', {
          sessionId,
          agentId: _agentId,
          ...(effectiveRunConfig.principal === undefined ? {} : { principal: effectiveRunConfig.principal }),
          ...(signal === undefined ? {} : { signal }),
          current: { provider: resolvedModel.providerName, model: resolvedModel.modelName },
          prompt: getTextContent(input.content),
        }, { provider: resolvedModel.providerName, model: resolvedModel.modelName });
        const selection = transformed.value as { provider: string; model: string };
        if (!this.resolveModelOverride) throw new Error('before_model_resolve has no Host model resolver');
        const transformedModel = this.resolveModelOverride({
          modelRef: `${selection.provider}/${selection.model}`,
        });
        if (!transformedModel) {
          throw new Error(`before_model_resolve selected an unconfigured model: ${selection.provider}/${selection.model}`);
        }
        resolvedModel = transformedModel;
      }
      if (resolvedModel) {
        effectiveRunConfig = {
          ...effectiveRunConfig,
          contextWindow: resolvedModel.contextWindow,
          model: resolvedModel.modelName,
        };
      }

      const runId = createRunId(sessionId, _agentId);
      let pluginRuntimeSnapshot = '';
      /** 插件贡献已并入快照 runtime 层（assembler 消费）→ 槽正文不再重复拼接 */
      let pluginSnapshotEmbedded = false;
      if (extensionHooks) {
        const collected = await extensionHooks.collect('before_prompt_build', {
          sessionId,
          agentId: _agentId,
          runId,
          ...(effectiveRunConfig.principal === undefined ? {} : { principal: effectiveRunConfig.principal }),
          ...(signal === undefined ? {} : { signal }),
          prompt: getTextContent(input.content),
          messages: session.messages,
        });
        if (collected.contributions.length > 0) {
          const { PluginRuntimeSnapshotLayer } = await import('../context/layers.js');
          const layer = new PluginRuntimeSnapshotLayer(collected.contributions);
          const content = await layer.assemble({
            sessionId,
            agentId: _agentId,
            messages: session.messages,
            query: getTextContent(input.content),
            tokenBudget: Math.max(1, Math.min(this.config.extensionSnapshotBudgetTokens ?? 4096, Math.floor((effectiveRunConfig.contextWindow ?? 8192) * 0.1))),
            systemBudget: Math.floor((effectiveRunConfig.contextWindow ?? 8192) * 0.6),
            ...(signal === undefined ? {} : { signal }),
          });
          pluginRuntimeSnapshot = content?.text ?? '';
        }
      }

      // system prompt 终装：Assembler（层契约）优先，否则退回字符串拼接
      // 结果只写入 runContext / RunScope，不作为「Agent 当前会话状态」
      if (this.systemPromptAssembler) {
        try {
          const topicHints = extractTaskQueryHints(session.tasks ?? []);
          const assembled = await this.systemPromptAssembler({
            sessionId,
            agentId: _agentId,
            messages: session.messages,
            // R1 query 新鲜度契约：本轮用户话语直传（envelope 此刻未成形，content 即 trigger 原文）
            query: getTextContent(input.content),
            persona: basePrompt,
            injectedContext: effectiveRunConfig.injectedContext,
            volatileContext: runtimeVolatileText,
            runtimeAnchors: runtimeAnchorsText,
            pluginRuntimeSnapshot,
            contextWindow: effectiveRunConfig.contextWindow,
            topicHints,
            signal,
          });
          runContext.systemPrompt = assembled.systemPrompt;
          pluginSnapshotEmbedded = assembled.pluginSnapshotIncluded === true;
          runtimeSnapshotText = assembled.runtimeSnapshot?.trim()
            ? assembled.runtimeSnapshot
            : null;
          if (assembled.manifest) {
            const assembledAt = Date.now();
            // R1 单源：归因窗口用装配实录 query（与层实际所见一致）；自定义 assembler
            // 缺该字段时才回退二次派生（生产装配器恒写 manifest.query）
            const layerQuery =
              assembled.manifest.query ?? extractLayerQuery(session.messages, { topicHints });
            // 归因窗口素材（学习环，非观测）：本轮 wisdom sources + query + 消息基线
            wisdomInjectedIds =
              assembled.manifest.layers.find((l) => l.id === 'wisdom')?.sources ?? [];
            // 语义补位命中（OP-5 记录制）：随窗口落账，归因路由据此判 scenario 必判
            wisdomSemanticHitIds =
              assembled.manifest.layers.find((l) => l.id === 'wisdom')?.semanticHitIds ?? [];
            runQueryText = layerQuery;
            runMessagesBase = session.messages.length;
            this.emitObserved({
              type: 'context.layers.assembled',
              timestamp: assembledAt,
              agentId: _agentId,
              sessionId,
              data: {
                sessionId,
                agentId: _agentId,
                manifest: assembled.manifest,
                enabledLayerIds: assembled.manifest.layers.map((l) => l.id),
                // 与 manifest.query 同串冗余：保留给既有 UI 读 d.query（兼容面）
                query: layerQuery,
                assembledAt,
              },
            });
          }
        } catch (err) {
          // 装配失败：回退拼接，保证本轮可跑
          const errMsg = err instanceof Error ? err.message : String(err);
          console.warn(
            `[octopi] system prompt assemble failed (session=${sessionId}): ${errMsg}; falling back to concat`,
          );
          // F12：降级轮保持 E8 形态——锚点进 system，易变份走**新鲜**快照（防旧快照被 last-only 回放）
          runContext.systemPrompt = this.concatSystemPrompt(basePrompt, runtimeAnchorsText, personaFromResolver);
          runtimeSnapshotText = runtimeVolatileText.trim() ? runtimeVolatileText : null;
          this.emitObserved({
            type: 'context.layers.assembled',
            timestamp: Date.now(),
            agentId: _agentId,
            sessionId,
            data: {
              sessionId,
              agentId: _agentId,
              manifest: {
                sessionId,
                systemBudget: 0,
                usedTokens: 0,
                shares: {},
                layers: [],
              },
              fallback: true,
              fallbackError: errMsg,
              assembledAt: Date.now(),
            },
          });
        }
      } else {
        // F12：无 assembler 也保持 E8 形态（锚点进 system，易变份走快照）
        runContext.systemPrompt = this.concatSystemPrompt(basePrompt, runtimeAnchorsText, personaFromResolver);
        runtimeSnapshotText = runtimeVolatileText.trim() ? runtimeVolatileText : null;
      }

      // system prompt 终装后：turn 级 Knowledge grounding（消息侧插槽，不进 system）
      // 先算 pack；写入 runScope / 插入消息在 runScope 创建之后
      let pendingGrounding: {
        query: string;
        mode: 'inject' | 'hint' | 'none';
        hits: Array<{ path: string; startLine: number; endLine: number; text: string }>;
        hint?: string;
        coverage?: number;
        tokens: number;
        text?: string;
      } | null = null;
      if (this.groundingAssembler) {
        try {
          pendingGrounding = await this.groundingAssembler({
            sessionId,
            agentId: _agentId,
            messages: session.messages,
          });
        } catch (gErr) {
          const gMsg = gErr instanceof Error ? gErr.message : String(gErr);
          console.warn(`[octopi] knowledge grounding failed (session=${sessionId}): ${gMsg}`);
          pendingGrounding = null;
        }
      }

      // system prompt 装配 + grounding 全部就绪；buildMs = 组装耗时。
      // 口径注记（arch/b0-cache-stable-context.md §5）：sysChars 是稳定前缀规模，
      // E8 后不含易变快照——勿与旧 `[timing]` 基线直接对比。
      const contextReadyTiming = {
        type: 'run.timing',
        timestamp: Date.now(),
        sessionId,
        agentId: _agentId,
        data: {
          stage: 'context_ready',
          buildMs: Date.now() - runStartTs,
          msgs: session.messages.length,
          sysChars: (runContext.systemPrompt ?? '').length,
          groundingTokens: pendingGrounding ? pendingGrounding.tokens : 0,
        },
      } as import('@octopi-agent/core/primitives/event-bus.js').AgentEvent;
      this.config.eventSink?.(contextReadyTiming, { sessionId, agentId: _agentId });
      // Hub 投递同样推迟到 recordRunStart 之后（见 run_start 处注释）
      pendingObservedTimings.push(contextReadyTiming);

      // 更新 harness 的 sessionId/agentId（checkpoint 回退；权威身份在 RunScope ALS）
      this.harness.sessionId = sessionId;
      this.harness.agentId = effectiveRunConfig.agentId ?? 'default';
      // 兼容回退：无 ALS 消费方时的 contextSessionId（Map 键场景仍用显式 sessionId）
      this.agent.setContextSessionId(sessionId);

      // I5：工具效应 cwd —— RunConfig.cwd > agent.workspace；session-subdir 再拼 sessionId
      const isolationMode: ToolIsolationMode =
        effectiveRunConfig.toolIsolation
        ?? this.config.toolIsolation
        ?? DEFAULT_TOOL_ISOLATION;
      const baseCwd =
        (effectiveRunConfig.cwd?.trim() ? effectiveRunConfig.cwd.trim() : undefined)
        ?? (this.config.agentWorkspace?.trim() ? this.config.agentWorkspace.trim() : undefined);
      const resolvedToolCwd = resolveToolIsolationCwd({
        mode: isolationMode,
        sessionId,
        baseCwd,
      });
      if (isolationMode === 'session-subdir' && resolvedToolCwd.cwd) {
        try {
          mkdirSync(resolvedToolCwd.cwd, { recursive: true });
        } catch (err) {
          // 目录创建失败不阻断 run：工具侧仍可能自行 mkdir；此处吞掉仅因非致命 IO
          console.warn(
            `[octopi] toolIsolation session-subdir mkdir failed (session=${sessionId}, cwd=${resolvedToolCwd.cwd}): ${err instanceof Error ? err.message : String(err)}`,
          );
        }
      }

      // Run 身份已在 Prompt Collect 前生成；Observer/审计复用同一 ID。
      const attachmentRoots = this.config.sessionsDir
        ? [join(this.config.sessionsDir, toSessionFileName(sessionId), 'attachments')]
        : undefined;
      // L3：本轮文件 undo（ToolEffectPolicy）。无 sessionsDir 时 fail-closed，禁止静默免记写盘。
      const { TurnFileUndoLog, createUnconfiguredFileEffects } = await import(
        '../extension/execution-environment/undo-log.js'
      );
      const fileUndo = this.config.sessionsDir
        ? await TurnFileUndoLog.begin({
            sessionsDir: this.config.sessionsDir,
            sessionId,
            undoLimit: this.effectUndoLimit,
          })
        : undefined;
      turnFileUndo = fileUndo;
      const {
        createUnconfiguredMemoryEffects: unconfMem,
        resolveSessionUndoPaths,
      } = await import('../extension/execution-environment/undo-log.js');
      // ops P2：效应写口集中拦截 roots 外写入 → ops.system_path.write
      // （单点覆盖全部文件工具与 shell 账本，不逐工具打补丁）
      const { OpsAuditedFileEffects } = await import('../extension/execution-environment/ops-audit.js');
      const fileEffects = new OpsAuditedFileEffects(fileUndo ?? createUnconfiguredFileEffects(), {
        // roots 为空时 L2 回退 cwd——审计判定不得比 L2 更宽（全记 system_path 是误报）
        roots: this.effectAllowRoots.length
          ? this.effectAllowRoots
          : [resolvedToolCwd.cwd ?? baseCwd ?? process.cwd()],
        // T0 防篡改（ops §9）：审计目录写入拒写+告警（账本追加走裸 fs 不经此装饰器）
        auditPaths: [
          join(getOctopiHome(), 'audit'),
          ...[this.config.effectPolicy?.opsAuditPath ?? this.config.opsAuditPath]
            .filter((p): p is string => typeof p === 'string')
            .map((p) => dirname(p)),
        ],
        record: (event, data) => this.recordOpsAudit(event, data),
      });
      const memoryEffects = fileUndo?.memoryEffects ?? unconfMem();
      const undoRoots = this.config.sessionsDir
        ? [resolveSessionUndoPaths(this.config.sessionsDir, sessionId).root]
        : undefined;
      // §9.1-6：session 租户 → principal 归属。会话是数据的家——已有会话归属为准；
      // 派发面 claim（Trigger.tenantId / 委派继承位）只负责给**新**会话育归属。
      // 渠道锚可比会话粗（ws/宿主面锚=DEFAULT 而会话是租户 REST 所建），
      // claim≠会话不是错误；真正的跨租户防线在 withTenantPrincipal（vs agent 归属）。
      // 无人值守判据单源（arch/jobs.md §3.5）：timer 主体 = 定时/计划触发的 Run；
      // 委派子 run 经 RunConfig.unattended 显式继承父 run 的在场性（principal.actorType
      // 是「谁发起」，不承载「有没有人在场」——子 run 归属记 agent 但可为无人值守，
      // 两者不可互相推导，故显式传值、推导仍只在此处）。
      // 注入 toolRuntime 供 ask_user fail-loud 拒答、确认闸 fail-fast deny。
      const unattended =
        effectiveRunConfig.unattended === true ||
        effectiveRunConfig.principal?.actorType === 'timer';
      const runScope: RunScope = {
        ...runIdentity,
        runId,
        // principal 归属补全：调用方 claim 优先；tenantId 缺省锚 agent 归属（host truth，非 claim）。
        // 凭证域解析（credentials §4）从本字段取归属——无归属 = 宿主面（信任边界，MAJ-3 语义）。
        principal: withTenantPrincipal(
          {
            ...(effectiveRunConfig.principal ?? {}),
            // M1（评审 n6 同源）：会话归属取值走 sessionTenantOf（`SessionData.tenantId ?? meta.tenantId`）
            ...(sessionTenantOf(session) === undefined ? {} : { tenantId: sessionTenantOf(session) }),
          },
          this.config.tenantId,
        ),
        prompt: getTextContent(input.content),
        resolvedModel: resolvedModel ?? undefined,
        extensionSnapshotBudgetTokens: this.config.extensionSnapshotBudgetTokens,
        resolveConfiguredModel: this.resolveModelOverride
          ? (selection) => this.resolveModelOverride!({ modelRef: `${selection.provider}/${selection.model}` })
          : undefined,
        systemPrompt: runContext.systemPrompt,
        agentRevision: effectiveRunConfig.agentRevision,
        thinkingLevel: effectiveRunConfig.thinkingLevel,
        // 交接式摘要素材（F8R-05）：每次装配现取活任务快照（attachSession 同对象）
        taskSnapshot: () => renderSessionTasksInjection(session.tasks ?? [], { includeGuidance: false }),
        toolRuntime: {
          sessionId,
          agentId: _agentId,
          // 无人值守回合（arch/jobs.md §3.5）：交互闸 fail-fast，不挂起等人
          unattended,
          messages: session.messages,
          cwd: resolvedToolCwd.cwd,
          isolation: resolvedToolCwd.mode,
          attachmentRoots,
          fileEffects,
          memoryEffects,
          undoRoots,
          networkPolicy: this.effectNetwork,
          // 单源：effectRequireCredentialBindings 已在解析时含 requiresJail(eff)（= untrusted），
          // 此处再判 effectMode 是等价冗余，已收编。
          requireCredentialBindings: this.effectRequireCredentialBindings,
          requireJail: this.effectRequireJail,
          disableJail: this.effectJail === 'none',
          homeWrite: this.effectHomeWrite,
          noteSecurityDegraded: (reason: string) => {
            this.harness.securityDegraded = [
              ...(this.harness.securityDegraded ?? []),
              reason as never,
            ];
          },
          // ops P2：工具侧动作/越权写入 → 统一审计账本（core 钩子，存储归 runner）
          recordOpsEvent: (record) => {
            this.recordOpsAudit(
              record.event as import('../extension/execution-environment/ops-audit.js').OpsAuditEvent,
              record.data,
            );
          },
          pathRoots: this.effectAllowRoots.length
            ? this.effectAllowRoots
            : resolvedToolCwd.cwd
              ? [resolvedToolCwd.cwd]
              : undefined,
          pathContainment: this.effectPathContainment,
          refuseFinalSymlink: this.effectRefuseFinalSymlink,
          pathDenylist: this.effectPathDenylist,
          // 无人值守回合确认闸 fail-fast deny（arch/jobs.md §3.5）：定时 Run 没有人
          // 在看，挂起等确认是死锁；deny 后效应显式报错，run 继续收集结果。
          confirmEffect: unattended
            ? async (): Promise<'deny'> => 'deny'
            : this.config.confirmEffect,
          effectChannel: this.effectChannel,
          escalation: this.effectEscalation,
          dangerousCommands: this.effectDangerousCommands,
          privileged: this.effectPrivileged,
          // ops P5「参与者身份入账」：提权请求/拒绝审计的 requester 载荷（SEC-2 角色绑定）
          sessionParticipants: session.participants?.map((p) => ({
            agentId: p.agentId,
            roleId: p.roleId,
          })),
          killSwitchPaths: this.killSwitchPaths,
          processLimits: this.effectProcessLimits,
          shellEscape: this.effectShellEscape,
          shellJournal: this.effectShellJournal,
          shellJournalLimit: this.effectShellJournalLimit,
          sessionToolRights: runToolRights,
          sessionRights: runSessionRights,
          agentToolPolicy: runToolPolicy,
          // 图像能力半区（P2，arch/file-read-image-view.md §2.3）：file_read 是否挂图的判据，
          // 从 run 级模型快照取（与 summarize/bound 同源）
          modelInput: resolvedModel?.input,
          // 附件路线（§0/§2.1）：媒体字节入 session attachments、结果只放引用。
          // 无 sessionsDir 不给端口——工具显式降级，禁止字节回 result。
          attachments: this.config.sessionsDir
            ? (
                await import('../session/attachments/service.js')
              ).createToolAttachmentStore({ sessionsDir: this.config.sessionsDir, sessionId })
            : undefined,
        },
      };

      if (pendingGrounding) {
        runScope.grounding = {
          query: pendingGrounding.query,
          mode: pendingGrounding.mode,
          hitCount: pendingGrounding.hits.length,
          coverage: pendingGrounding.coverage,
          tokens: pendingGrounding.tokens,
        };
      }
      {
        // turn 信封：槽位拼进本 turn user 消息（一次定形），全回放、不再剥插槽。
        // 上下文租约：detach 点之前的历史不进默认 LLM 窗口（Discourse 仍在 session.messages）
        const detachIdx = Math.min(
          Math.max(session.contextDetachIndex ?? 0, 0),
          session.messages.length,
        );
        contextLeasePrefix = session.messages.slice(0, detachIdx);
        const baseMsgs = session.messages.slice(detachIdx);

        // OP-15：会话附件资料块（进 turn_context）
        let attachmentText: string | null = null;
        if (this.config.sessionsDir) {
          try {
            const {
              SessionAttachmentService,
              buildAttachmentGroundingText,
              resolveInjectPlan,
              createLlmIntentResolver,
            } = await import('../session/attachments/index.js');
            const attachSvc = new SessionAttachmentService({
              sessionsDir: this.config.sessionsDir,
            });
            const lastUser = input;
            const attachIds = Array.isArray(lastUser?.metadata?.attachmentIds)
              ? (lastUser!.metadata!.attachmentIds as string[]).filter((x) => typeof x === 'string')
              : [];
            const userText = lastUser ? getTextContent(lastUser.content) : '';
            if (attachIds.length > 0) {
              const items = attachIds
                .map((id) => attachSvc.get(sessionId, id))
                .filter((x): x is NonNullable<typeof x> => Boolean(x) && x!.status !== 'promoted');
              if (items.length > 0) {
                // 意图分流：大文件 + 非空正文时走 LLM（fail-open structure）
                const plan = await resolveInjectPlan(
                  {
                    userText,
                    attachments: items,
                    outlines: Object.fromEntries(
                      items.map((a) => [
                        a.name,
                        (attachSvc.readExtractedText(sessionId, a.id, 200) ?? '').replace(/\s+/g, ' ').slice(0, 200),
                      ]),
                    ),
                  },
                  {
                    fullTextMaxChars: this.config.sessionAttachmentInject?.fullTextMaxChars ?? 12_000,
                    intent: this.config.sessionAttachmentInject?.intent ?? 'llm',
                    timeoutMs: this.config.sessionAttachmentInject?.intentTimeoutMs ?? 800,
                    resolver: resolvedModel?.provider ?? this.defaultIntentProvider
                      ? createLlmIntentResolver((resolvedModel?.provider ?? this.defaultIntentProvider)!)
                      : undefined,
                  },
                );
                const grounding = await buildAttachmentGroundingText(
                  items,
                  {
                    fullTextMaxChars: this.config.sessionAttachmentInject?.fullTextMaxChars ?? 12_000,
                    recallTopK: this.config.sessionAttachmentInject?.recallTopK ?? 6,
                    readText: (id, max) => attachSvc.readExtractedText(sessionId, id, max),
                    absolutePath: (id) => attachSvc.resolveAbsolutePath(sessionId, id),
                    recall: (query, ids, limit) => attachSvc.recall(sessionId, query, ids, limit),
                  },
                  plan,
                );
                attachmentText = grounding.text;
              }
            }
          } catch (attErr) {
            console.warn(
              `[octopi] attachment grounding failed (session=${sessionId}): ${attErr instanceof Error ? attErr.message : String(attErr)}`,
            );
          }
        }

        const runtimeSnapshotSlotBody = [
          runtimeSnapshotText,
          pluginSnapshotEmbedded ? '' : pluginRuntimeSnapshot,
        ]
          .filter(Boolean)
          .join('\n\n');
        const groundingSlotBody =
          pendingGrounding && pendingGrounding.mode !== 'none' && pendingGrounding.text?.trim()
            ? pendingGrounding.text
            : '';

        // 消息插槽视图（易变组亚侧架）：与写入 turn_context 的正文同源，别二次计算。
        // 空槽也保留视图（status=empty），让观测面始终呈现两个插槽行。
        const messageSlots = [
          buildMessageSlotView({
            tag: 'knowledge_grounding',
            body: groundingSlotBody,
            ...(pendingGrounding
              ? {
                  meta: {
                    mode: pendingGrounding.mode,
                    ...(pendingGrounding.query ? { query: pendingGrounding.query } : {}),
                    hitCount: pendingGrounding.hits.length,
                    ...(pendingGrounding.coverage !== undefined
                      ? { coverage: pendingGrounding.coverage }
                      : {}),
                    ...(pendingGrounding.hits.length > 0
                      ? { sources: [...new Set(pendingGrounding.hits.map((h) => h.path))] }
                      : {}),
                  },
                }
              : {}),
          }),
          buildMessageSlotView({ tag: 'session_attachments', body: attachmentText ?? '' }),
        ];
        const usedSlotTokens = messageSlots.reduce((sum, slot) => sum + slot.tokens, 0);
        this.emitObserved({
          type: 'context.slots.assembled',
          timestamp: Date.now(),
          agentId: _agentId,
          sessionId,
          data: {
            sessionId,
            agentId: _agentId,
            assembledAt: Date.now(),
            slots: messageSlots,
            usedSlotTokens: usedSlotTokens > 0 ? usedSlotTokens : undefined,
          },
        });

        const slotsXml = joinSlotXml([
          {
            tag: 'runtime_snapshot',
            body: runtimeSnapshotSlotBody,
          },
          {
            tag: 'session_attachments',
            body: attachmentText ?? '',
          },
          {
            tag: 'knowledge_grounding',
            body: groundingSlotBody,
          },
        ]);
        const turnContextXml = formatTurnContextXml({
          turnId: currentTurnId,
          slotsXml,
        });
        this.bakeTurnStart(input, currentTurnId, turnContextXml, runId);

        // 视图 = detach 切片（含已定形 user）；全回放，无条件成为 LLM 窗口
        runContext.messages = baseMsgs;
        if (runScope.toolRuntime) {
          runScope.toolRuntime.messages = baseMsgs;
        }
      }

      // Run 进行中转录增量落盘：turn_start 定形后立即同步一次（此后新消息
      // 定形随 loop 事件增量同步）。写失败不中断 Run（收尾 save 是权威写），
      // 失败不推进已同步计数，下个事件重试。
      const firstSynced = await this.persistRunMessages(
        sessionId,
        _agentId,
        contextLeasePrefix,
        runContext.messages,
      );
      if (firstSynced && initialInboxEntry) {
        inboxRun?.inbox.ack(initialInboxEntry);
        const delegationId = initialInboxEntry.message.metadata?.delegationId;
        if (typeof delegationId === 'string') this.delegationDeliveryAck?.(delegationId);
      }
      let syncedMessageCount = firstSynced ? runContext.messages.length : 0;

      // Observer 通道：Run 现场快照（摘要进事件；全文由 Hub/REST 提供）
      if (this._observerHub?.isEnabled()) {
        observerRunId =
          this._observerHub.recordRunStart({
            scope: runScope,
            runId,
            resolvedModel: resolvedModel
              ? {
                  modelName: resolvedModel.modelName,
                  providerId: resolvedModel.providerName,
                  contextWindow: resolvedModel.contextWindow,
                }
              : undefined,
            messages: session.messages,
          }) || runId;
        if (observerRunId) {
          // run 记录已建：补投 run_start/context_ready 到 Hub（此前投会被归到上一轮 run）
          for (const pending of pendingObservedTimings.splice(0)) {
            this.emitObserved(pending);
          }
          const hubSnapshot = this._observerHub.getRunById(observerRunId);
          if (hubSnapshot) {
            this.emitObserved({
              type: 'run.scope.ready',
              timestamp: hubSnapshot.scope.capturedAt,
              agentId: _agentId,
              sessionId,
              data: {
                sessionId,
                agentId: _agentId,
                runId: observerRunId,
                scope: hubSnapshot.scope,
                messages: hubSnapshot.messagesSummary,
              },
            });
            if (hubSnapshot.messagesSummary) {
              this.emitObserved({
                type: 'run.scope.messages',
                timestamp: Date.now(),
                agentId: _agentId,
                sessionId,
                data: {
                  sessionId,
                  agentId: _agentId,
                  runId: observerRunId,
                  phase: 'entry',
                  summary: hubSnapshot.messagesSummary,
                },
              });
            }
          }
        }
      }

      // Token 估算器（rawTokens = 全量原文估算；P0-C 起不再充当 contextTokens 回退）
      const estimator = new HeuristicTokenEstimator();

      // 10. 运行 Agent（Agent.run = reliability 包装；context/runScope 为本 Run 私有）
      let streamedContent = '';
      let lastUsage: import('@octopi-agent/core/types/step.js').TokenUsage | undefined = undefined;
      /** 三量纲账（供收尾持久化；compact 视图值不进此账）：实测单源 + 两个分流估算 */
      let lastPromptTokensActual: number | undefined = undefined;
      /** 最近一次 promptTokensActual 写入的来源（收尾持久化审计：usage=本步实测 / stale=沿用旧实测） */
      let lastPromptWriter: 'usage' | 'stale' = 'usage';
      let lastViewTokensEst: number | undefined = undefined;
      let lastRawTokens: number | undefined = undefined;
      let lastContextWindow: number | undefined = undefined;
      /** 当前上下文大小显示槽（持久化 contextSize）：只随真实用量更新（stale 不冒名，F4）；
       *  压缩后估算由 manual 压缩持久化 / auto 压缩随该步 usage 覆盖 */
      let lastContextSize: ContextSizeSnapshot | undefined = undefined;
      const meta = { agentId: effectiveRunConfig.agentId ?? 'default', sessionId };
      /** 本轮起始消息下标（afterStep 只传增量） */
      let stepStartIndex = runContext.messages.length;
      /** 用户中止（编辑重发标记用） */
      let runAborted = false;

      /** 被接续消息的收尾通道（频道回复捕获等）；消费后转发本 Run 全部事件 */
      const entryObservers = new Set<(event: import('@octopi-agent/core/primitives/event-bus.js').AgentEvent) => void>();

      // resolvedModel 已在 system assembler 之前解析；此处只组装 run options
      /** 已入 Run 视图、待转录同步确认的 inbox 条目（ack = 入上下文 + 同步成功） */
      const pendingInboxAcks: SessionInboxEntry[] = [];
      /** 本轮消费入上下文的 inbox triggerId（流内准入锚）：随下一个流事件带出，与
       *  step.start/step.end 走同一条有序传输（网关不再依赖 IPC 通知的到达顺序） */
      const pendingAdmittedTriggerIds: string[] = [];
      const flushInboxAcks = (): void => {
        for (const entry of pendingInboxAcks.splice(0)) {
          inboxRun?.inbox.ack(entry);
          const delegationId = entry.message.metadata?.delegationId;
          if (typeof delegationId === 'string') this.delegationDeliveryAck?.(delegationId);
        }
      };
      const agentRunOptions = {
        resolvedModel: resolvedModel ?? undefined,
        context: runContext,
        runScope,
        // E3 per-run 配额注入：剩余配额天花板 + quota 人话 → runAgentWithReliability
        ...(effectiveRunConfig.policyUnits ? { policyUnits: effectiveRunConfig.policyUnits } : {}),
        ...(effectiveRunConfig.policyMessage ? { policyMessage: effectiveRunConfig.policyMessage } : {}),
        consumeMessages: async (): Promise<Message[]> => {
          const injected: Message[] = [];
          if (inboxRun) {
            for (const entry of inboxRun.drain()) {
              // 每条注入输入（人话 / 委派结果）开启自己的 turn：
              // 先闭上一 turn（write-once），再一次定形新 turn 信封（与 wake 路径同构）。
              // 有序序列交还 Loop 统一 push 进 context.messages（不在此处直接入数组）。
              injected.push(this.makeTurnEndMessage(currentTurnId));
              closedInsertedTurnIds.add(currentTurnId);
              currentTurnId = await allocateInsertedTurnId();
              entry.message.metadata = { ...entry.message.metadata, turnId: currentTurnId };
              // 注入 turn 也带 runtime_snapshot（datetime 等）；附件/grounding 属 turn 1，不重复
              this.bakeTurnStart(entry.message, currentTurnId, formatTurnContextXml({
                turnId: currentTurnId,
                slotsXml: joinSlotXml([{ tag: 'runtime_snapshot', body: runtimeSnapshotText ?? '' }]),
              }), runId);
              injected.push(entry.message);
              // ack 延到转录同步成功后统一 flush；同步失败/崩溃由 close 的
              // unacked 重投兜底（at-least-once，见 SessionInbox）
              pendingInboxAcks.push(entry);
              const admittedTriggerId =
                typeof entry.message.metadata?.triggerId === 'string'
                  ? entry.message.metadata.triggerId
                  : entry.id;
              if (!pendingAdmittedTriggerIds.includes(admittedTriggerId)) {
                pendingAdmittedTriggerIds.push(admittedTriggerId);
              }
              if (entry.onEvent) entryObservers.add(entry.onEvent);
            }
          }
          // in-run 手动压缩（方案 A）：下一个消息缝执行已挂起的压缩请求
          // （run 持锁中，走无锁核心；压缩产物 append-only，下一步装配自然生效；
          // run abort 透传至摘要调用——F1：压缩不挂满 summarizeTimeoutMs）
          await this.drainInRunCompacts(sessionId, session, signal);
          if (injected.length) {
            this.emitObserved({
              type: 'session.inbox.appended',
              timestamp: Date.now(),
              sessionId,
              agentId: _agentId,
              data: {
                runId,
                count: injected.length,
                messages: injected
                  .filter((m) => m.metadata?.source !== 'turnEnd')
                  .map((m) => ({ role: m.role, content: m.content, metadata: m.metadata })),
              },
            });
          }
          return injected;
        },
        // 只读提示只进 steering 接缝：经 followUp 续命会让 run 被状态快照拖住（评审 F1）
        steeringExtras: async (): Promise<Message[]> =>
          this.steeringProvider ? this.steeringProvider() : [],
        // 工具部分输出（展示通道）：事件从回调直达事件出口——生成器无法在工具执行中
        // yield，故不进事件 yield 流（generator 消费方如通道回复捕获收不到，属预期取舍）；
        // WS/EventBus 消费方（TUI/WebUI）经 eventSink + emitObserved 正常可见。
        onToolUpdate: (params: {
          toolCall: import('@octopi-agent/core/types/messages.js').ToolCall;
          partial: Partial<import('@octopi-agent/core/loop/types.js').LoopToolResult>;
        }) => {
          const { toolCall, partial } = params;
          const updateEvent = {
            type: 'tool.exec.update' as const,
            timestamp: Date.now(),
            agentId: meta.agentId,
            sessionId: meta.sessionId,
            data: { toolCallId: toolCall.id, toolName: toolCall.name, content: partial.content },
          };
          this.config.eventSink?.(updateEvent, meta);
          this.emitObserved(updateEvent);
        },
      };


      for await (const loopEvent of this.agent.run(signal, undefined, agentRunOptions)) {
        // 模型输出出口闸（第二接线位，处置单一实现见 model-output-gate）：必须在
        // 增量 persist **之前**——工具调用步的 assistant_message 在 onStepComplete 之前
        // 已 yield（agent-loop.ts「先宣告后发工具事件」），下一迭代开头 persist 就会把
        // 消息序列化进 sessions/*.jsonl；先处置同一消息对象，事件面（step.end.data.content）
        // 与增量/全量持久化才都拿处置后文本。
        //
        // 双位幂等靠消息记号（gateModelOutputTracked 的 WeakMap）：本位先扫先处置，
        // run-agent onStepComplete 重扫即净但记号保留违规事实——**事件与 strike 记账
        // 单点在 onStepComplete**（每步恰一次），本位不发事件（此处 emitObserved 只到
        // observer/EventBus、不进 handle 流，web/TUI 看不到；且 audit 档内容不改动会双发）。
        if (loopEvent.type === 'assistant_message' && this.harness.security) {
          const security = this.harness.security;
          // 基线用实时 runContext.systemPrompt（= runScope.systemPrompt 同值；接上
          // prepareNextStep 后二者可能分叉，run-agent 位用 RunScope 快照——快照语义）
          const gate = gateModelOutputTracked(loopEvent.message, loopEvent.message.content, (text) =>
            security.checkModelOutput(text, runContext.systemPrompt),
          );
          if (gate.action !== 'pass') {
            loopEvent.message.content = gate.content as typeof loopEvent.message.content;
          }
        }
        // 消息数组增长 = 有新消息定形/入列（流式 delta 不 push 消息，不触发）。
        // 覆盖 assistant/tool/followUp/steering 全部 push 点：push 必发生在
        // 某个事件 yield 之前，下一迭代开头即可看到。
        if (runContext.messages.length !== syncedMessageCount) {
          if (
            await this.persistRunMessages(sessionId, _agentId, contextLeasePrefix, runContext.messages)
          ) {
            syncedMessageCount = runContext.messages.length;
            // 转录同步成功 = 注入消息已入父上下文且可恢复 → 确认送达
            flushInboxAcks();
          }
        } else if (loopEvent.type === 'step_end') {
          // 漂移兜底：turn 边界无条件对齐一次（旁路写者整包回退后即使暂无
          // 新消息也能自愈；无漂移时幂等零写）
          if (
            await this.persistRunMessages(sessionId, _agentId, contextLeasePrefix, runContext.messages)
          ) {
            flushInboxAcks();
          }
        }
        if (loopEvent.type === 'agent_end' && loopEvent.reason === 'aborted') {
          runAborted = true;
        }
        // 适配事件格式（向后兼容）
        const adapted = adaptLoopEvent(loopEvent, meta, adaptState);
        if (adapted) {
          // 捕获 usage 数据，并在 step.end 事件中附加上下文信息（必须在 yield 之前，
          // 否则 gateway 收到事件后立即广播，data 里还没有 context 字段）
          if (adapted.type === 'step.end') {
            const rawUsage = adapted.data?.usage as
              | import('@octopi-agent/core/types/step.js').TokenUsage
              | undefined;
            if (rawUsage) {
              lastUsage = rawUsage;
            }
            const eventData = adapted.data as Record<string, unknown>;
            // contextTokens 单源（P0-C）：promptTokensActual 只记 provider 实测（本步 usage，
            // 无则沿用最近实测并标记 stale）；无实测不更新、不猜——估算一律分流，不得冒充实测。
            // 每次写入打 [ctx] 审计（估算分支零日志是 600k 误显排查的最大盲区）。
            const promptActual: number | undefined = rawUsage
              ? (rawUsage.inputReportedTokens ??
                rawUsage.inputUncachedTokens + rawUsage.inputCachedTokens + rawUsage.inputCacheWriteTokens)
              : lastPromptTokensActual;
            // 0 不是实测：provider 未回报 usage 时适配层会把缺失字段补 0（usage.ts），
            // 全零 usage 按「无实测」处理，不得写成实测（同样不更新、不猜）
            if (promptActual !== undefined && promptActual > 0) {
              const promptWriter: 'usage' | 'stale' = rawUsage ? 'usage' : 'stale';
              eventData.promptTokensActual = promptActual;
              lastPromptTokensActual = promptActual;
              lastPromptWriter = promptWriter;
              console.log(
                `[ctx] session=${sessionId} writer=${promptWriter} field=promptTokensActual value=${promptActual}`,
              );
              // contextSize 显示槽：只随真实用量更新（stale 回填不冒名新实测，评审 F4）。
              // 只在更新的这一步随事件携带——无用量步不重发旧值，防覆盖更新的压缩估算
              if (rawUsage) {
                lastContextSize = contextSizeSnapshot('usage', promptActual);
                eventData.contextSize = lastContextSize;
                console.log(
                  `[ctx] session=${sessionId} writer=usage field=contextSize value=${promptActual}`,
                );
              }
            }
            // viewTokensEst = 本请求视图估算（校准后，assemble/pressure 口径）；
            // rawTokens = 全量原文估算（只进 Run 页签，永不冒充上下文用量）
            const pressure = this.harness.getContextPressure?.(sessionId);
            if (typeof pressure?.estimatedTokens === 'number') {
              eventData.viewTokensEst = pressure.estimatedTokens;
              lastViewTokensEst = pressure.estimatedTokens;
              console.log(
                `[ctx] session=${sessionId} writer=estimate field=viewTokensEst value=${pressure.estimatedTokens}`,
              );
            }
            // rawTokens = 全量原文估算（只进 Run 页签，永不冒充上下文用量）。
            // 口径必须是 runContext.messages：fork/delegation 场景 :1981 会把
            // runContext.messages 重绑定到工作集，session.messages 停在重绑定前的
            // 快照（cs-* 会话 rawTokens 恒 4,203 的实锤），量它 = 量旧集合。
            const rawTokens = estimator.estimateMessages(runContext.messages);
            eventData.rawTokens = rawTokens;
            lastRawTokens = rawTokens;
            console.log(`[ctx] session=${sessionId} writer=estimate field=rawTokens value=${rawTokens}`);
            eventData.contextWindow = effectiveRunConfig.contextWindow;
            // cache 观测：user 轮首调用 vs 同轮后续（跨轮前缀是否命中）
            if (lastUsage) {
              const cached = lastUsage.inputCachedTokens ?? 0;
              const uncached = lastUsage.inputUncachedTokens ?? 0;
              const cacheWrite = lastUsage.inputCacheWriteTokens ?? 0;
              const prompt = lastUsage.inputReportedTokens ?? cached + uncached + cacheWrite;
              const ratio = prompt > 0 ? cached / prompt : 0;
              (adapted.data as Record<string, unknown>).userTurnId = currentTurnId;
              (adapted.data as Record<string, unknown>).llmCallIndexInUserTurn = llmCallIndexInUserTurn;
              (adapted.data as Record<string, unknown>).cachedInputTokens = cached;
              (adapted.data as Record<string, unknown>).uncachedInputTokens = uncached;
              (adapted.data as Record<string, unknown>).cacheHitRatio = ratio;
              console.log(
                `[cache] session=${sessionId} turn=${currentTurnId} call=${llmCallIndexInUserTurn}` +
                  ` cached=${cached} uncached=${uncached} write=${cacheWrite} prompt=${prompt}` +
                  ` ratio=${(ratio * 100).toFixed(1)}% cacheAware=${lastUsage.cacheAware}`,
              );
            }
            // 记账供收尾持久化：UI 重开会话恢复显示（三量纲分账，见上）
            lastContextWindow = effectiveRunConfig.contextWindow;
          }

          // 流内准入锚：已消费入上下文的 inbox triggerId 随下一个流事件带出。
          // 与 step.start/step.end 同一条有序传输 → 网关按流序武装回复捕获，
          // 不再依赖 session.inbox.appended（IPC notify）与执行流事件的相对到达顺序。
          if (pendingAdmittedTriggerIds.length > 0) {
            const eventData = (adapted.data ?? {}) as Record<string, unknown>;
            eventData.admittedTriggerIds = pendingAdmittedTriggerIds.splice(0);
            (adapted as { data?: unknown }).data = eventData;
          }

          // 被接续消息的调用方收尾通道（如频道回复捕获）：转发本 Run 事件；
          // 单通道故障不得中断事件流
          for (const observer of entryObservers) {
            try {
              observer(adapted);
            } catch (obsErr) {
              console.warn(
                `[octopi] inbox entry observer failed: ${obsErr instanceof Error ? obsErr.message : String(obsErr)}`,
              );
            }
          }
          yield adapted;
          // Telemetry 旁路（含 stream delta；由 RunTelemetry 决定采样）
          this.config.eventSink?.(adapted, meta);
          // 事件桥：循环事件同时广播到 EventBus
          // 跳过高频流式 delta（每 token 一次），避免 EventBus 拥塞
          // streamed：adapted 已在上方 yield 进 execute 流，跨进程桥不过重复线
          if (adapted.type !== 'llm_stream_delta' && adapted.type !== 'llm_thinking_delta') {
            this.emitObserved(adapted, { streamed: true });
          }
        }

        // 收集流式内容
        if (loopEvent.type === 'llm_stream_delta' && loopEvent.data?.delta) {
          streamedContent += loopEvent.data.delta;
        }

        // assistantContent 由 adaptLoopEvent 在 assistant_message 事件上单一写入

        // turn_start：重置本轮增量游标（afterStep 只传本轮消息）
        if (loopEvent.type === 'step_start') {
          stepStartIndex = runContext.messages.length;
        }

        // step.end → 记录 step
        if (loopEvent.type === 'step_end') {
          hasStepEnd = true;
          if (loopEvent.usage) {
            lastUsage = loopEvent.usage;
          }
          llmCallIndexInUserTurn += 1;
          const stepMessages = runContext.messages.slice(stepStartIndex);
          // 校准样本必须新鲜配对（arch §10.14）：只传本步 usage。缺 usage（失败/重试/
          // 中止步）传 undefined——引擎不喂 observe。lastUsage 是展示口径的「最近实测」
          // （stale 语义见上方 promptTokensActual），拿它配当步估算分母会产出错配
          // ratio 样本（0.088/11.014 双向垃圾样本的源头）。
          // 校准样本身份单源（2026-11-09 事故）：显式传本 run 身份，不经环境推断——
          // 本调用在 runner 事件循环（run 的 ALS 窗口外）执行，getRunScope() 会拿到
          // 泄漏的外层 scope，agent.contextSessionId 是共享可变字段；并发委派子 run
          // 下两者双向串味，错位样本毒化 ratio 校准（视图估算背离实测 160k vs 314k）。
          await this.agent.notifyAfterStep(runIdentity, loopEvent.usage, stepMessages);
          stepStartIndex = runContext.messages.length;
          // 账本正文 = adaptLoopEvent 按调用算好的快照（失败轮只有本次调用的部分流出）；
          // 失败轮必须带 error 标记，空正文也留账（审计价值），不得拿历史内容凑数
          const content = adaptState.lastStepContent ?? '';
          const turnFailed = Boolean(adaptState.lastStepError);
          if (content || turnFailed) {
            session.steps.push({
              id: `step_${Date.now()}`,
              inputCount: Math.max(0, session.messages.length - 1),
              output: { role: 'assistant', content, timestamp: Date.now(), agentId: _agentId },
              // 失败轮没有 usage（loop 的 error turn_end 不带）；不得写上一次调用的用量。
              // 非失败轮同理只记本步 usage——缺 usage（provider 未回报）留空，禁止拿
              // lastUsage（可能属于别步）冒充本步用量（评审 F7）。
              ...(turnFailed
                ? { error: true as const }
                : loopEvent.usage
                  ? { usage: loopEvent.usage }
                  : {}),
              durationMs: 0,
              model: effectiveRunConfig.model ?? 'unknown',
              timestamp: Date.now(),
            });
          }
        }
      }

      // 10. 将本 Run 工作区写回 session（Loop 原地修改的是 runContext.messages）
      //     含 Loop 注入的托管 systemPrompt（metadata.source='systemPrompt'）：
      //     落盘保留审计价值；聊天 UI 在 history 映射时过滤，不回放进对话
      //     模型 2 归因：assistant/tool 消息补齐本 Run 的 agentId（来自 Run 身份）
      for (const m of runContext.messages) {
        if ((m.role === 'assistant' || m.role === 'tool') && m.agentId === undefined) {
          m.agentId = _agentId;
        }
      }
      // 租约点之前的历史必须保留（I2 Discourse）；窗口内为 runContext.messages（含本轮新消息）
      // 全回放：不再剥 grounding/attachment（历史中部删改会打穿前缀缓存）
      // ephemeral 消息（委派状态等运行期 steering）只属于本次 Run，不落历史——
      // 否则「当时的状态」会被固化成对话历史，过期后仍占用上下文并打穿前缀缓存。
      const keptPrefix = contextLeasePrefix;
      const durableMessages = runContext.messages.filter((m) => m.ephemeral !== true);
      session.messages = [...keptPrefix, ...durableMessages];
      // contextDetachIndex 是 messages 下标：写回重排后必须对齐 keptPrefix 长度
      if (typeof session.contextDetachIndex === 'number') {
        session.contextDetachIndex = keptPrefix.length;
      }
      // 引擎主动终止（RunGuard / Budget / Security）必须留下可见凭证：
      // 只有事件、没有消息时，UI 看到的就是「跑着跑着突然结束」。
      //
      // 触发条件 = loop 的 agent_end.reason（'should_stop' 引擎主动停止 / 'error' LLM 彻底失败）。
      // 不能只看 stopReason：`security_blocked` 单次拦截后 run 会继续跑完，
      // 那样会把正常完成的 run 误报成「已停止」。
      //
      // 该消息不进 LLM 上下文（buildLlmMessages 跳过 source=runStopped），
      // 但进聊天回放（系统提示条）与 session 审计。
      // 位置在 turn_end 之前：它属于被终止的这个 turn。
      if (adaptState.loopEndReason === 'error') {
        // LLM 彻底失败同样是「无回复收尾」：必须留下可见凭证，
        // 否则重载会话后这次失败无影无踪（只剩一段被当成正常回复的部分文本）。
        const body = adaptState.errorMessage ?? '未知错误';
        // 残句并入凭证消息（显示用途，截断）：live 视图里用户看到过的部分输出
        // 重载后不再消失；完整残句仍以带 error 标记的 step 账本为准。
        // 最后一次尝试若以 turn_end(error) 收尾，partial 在 lastStepContent；
        // 若直接 abort（无 turn_end），partial 还挂在 callStreamedContent 上。
        const danglingPartial = adaptState.callStreamedContent ?? '';
        // 回退只在「最后一个 turn 是失败轮」时启用：最终 abort 不产 turn_end 时
        // lastStepContent 会停留在上一轮**成功**的正文上，直接用会把完整回复
        // 冒充成「中断前的部分输出」
        const finalPartial = danglingPartial || (adaptState.lastStepError ? (adaptState.lastStepContent ?? '') : '');
        const partialNote = finalPartial
          ? `\n\n---\n中断前的部分输出（非完整回复）：\n${finalPartial.slice(0, LLM_ERROR_PARTIAL_MAX_CHARS)}${finalPartial.length > LLM_ERROR_PARTIAL_MAX_CHARS ? '\n…（已截断，完整残句见 step 账本）' : ''}`
          : '';
        session.messages.push({
          role: 'user',
          content: `模型调用失败：${body}。可继续对话让 agent 从当前状态接着做，或稍后重试。${partialNote}`,
          timestamp: Date.now(),
          metadata: {
            source: 'runStopped',
            turnId: currentTurnId,
            stopReason: 'llm_error',
          },
        });
        session.metadata = {
          ...session.metadata,
          lastStop: {
            reason: 'llm_error',
            message: body,
            turnId: currentTurnId,
            at: Date.now(),
          },
        };
        // 最后一次失败尝试的 partial 也留账：abort 路径不再产 turn_end，
        // 此处不记的话最后尝试的输出只剩前端 live 视图（重载即失）。
        // 只补「无 turn_end」的缺口；turn_end(error) 路径已在账本里，不得重复记。
        if (hasStepEnd && danglingPartial) {
          session.steps.push({
            id: `step_${Date.now()}`,
            inputCount: Math.max(0, session.messages.length - 1),
            output: { role: 'assistant', content: danglingPartial, timestamp: Date.now(), agentId: _agentId },
            durationMs: 0,
            model: effectiveRunConfig.model ?? 'unknown',
            timestamp: Date.now(),
            error: true,
          });
        }
      } else if (adaptState.loopEndReason === 'should_stop') {
        const label =
          adaptState.stopReason === 'behavior_stopped'
            ? '引擎监督器判定停止'
            : adaptState.stopReason === 'policy_stopped'
              ? '资源策略停止'
              : adaptState.stopReason === 'context_stopped'
                ? '上下文压力停止'
                : adaptState.stopReason === 'security_stopped'
                  ? '安全策略停止'
                  : '引擎判定停止';
        const detail = adaptState.stopDetail ? `（${adaptState.stopDetail}）` : '';
        const body =
          adaptState.stopMessage ??
          '本轮由引擎主动终止，未收到模型的收尾回复。可继续对话，让 agent 从当前状态接着做。';
        const reason = adaptState.stopReason ?? 'engine_stopped';
        session.messages.push({
          role: 'user',
          content: `${label}${detail}：${body}`,
          timestamp: Date.now(),
          metadata: {
            source: 'runStopped',
            turnId: currentTurnId,
            stopReason: reason,
            ...(adaptState.stopDetail ? { stopDetail: adaptState.stopDetail } : {}),
          },
        });
        session.metadata = {
          ...session.metadata,
          lastStop: {
            reason,
            detail: adaptState.stopDetail,
            message: body,
            turnId: currentTurnId,
            at: Date.now(),
          },
        };
      } else if (session.metadata?.lastStop) {
        // 正常完成的 run 必须清掉上次的停止标。
        // 只从内存对象删不够：save 是 metadata 浅合并（{...prev, ...data}），
        // 磁盘上的 lastStop 会被合并回来——持久化后再 updateMetadata 真删。
        const { lastStop: _dropLastStop, ...restMeta } = session.metadata;
        session.metadata = restMeta;
        clearLastStop = true;
      }

      // turn 闭标（write-once）。插话开启的旧 turn 在注入时已经闭合。
      if (!closedInsertedTurnIds.has(currentTurnId)) {
        this.appendTurnEnd(session.messages, currentTurnId);
      }

      // 11. 引擎异常退出时的 session 一致性修复（须在 Observer final 采样之前）
      if (!hasStepEnd) {
        const fallbackContent = streamedContent || '';
        const failedRun = adaptState.loopEndReason === 'error';
        // 失败 run 空正文也留账（与 error turn_end 口径一致）；正常/崩溃路径仍按有内容才记
        if (fallbackContent || failedRun) {
          // 失败 run 的部分流出不得冒充 assistant 回复入历史——失败凭证已由
          // runStopped 消息承担；只落一条带 error 标记的 step 账本保留审计。
          if (!failedRun) {
            session.messages.push({
              role: 'assistant',
              content: fallbackContent,
              timestamp: Date.now(),
              agentId: _agentId,
            });
          }
          session.steps.push({
            id: `step_${Date.now()}`,
            inputCount: Math.max(0, session.messages.length - 1),
            output: { role: 'assistant', content: fallbackContent, timestamp: Date.now(), agentId: _agentId },
            // 兜底合成记录：失败轮不写 usage（与上文账本口径一致，禁止拿别步用量凑数）；
            // 非失败轮只在本 Run 确有实测时带上（评审 F7）
            ...(!failedRun && lastUsage ? { usage: lastUsage } : {}),
            durationMs: 0,
            model: effectiveRunConfig.model ?? 'unknown',
            timestamp: Date.now(),
            ...(failedRun ? { error: true } : {}),
          });
        }
      }

      // Observer：记录最终 messages 与 endReason（真正 close 在 finally，保证异常也闭合）
      observerFinalMessages = session.messages;
      // P5: 使用 stopReason 区分终态（context_stopped / behavior_stopped / policy_stopped / security_stopped / completed）
      // LLM 错误路径只设 loopEndReason='error'、不设 stopReason；若在此回落到 hasStepEnd，
      // 一次彻底失败会被记成 completed（run.timing / Observer / 指标全部失真）。
      //
      // stopReason 只在**引擎主动停止**（loopEndReason='should_stop'）时才作终态口径：
      // 任何 security_blocked 都会置 stopReason，而方案 B 下单次拦截后自愈跑完是
      // 默认路径——不设闸就会把 completed 的 run 系统性记成 security_stopped
      // （run.timing / Observer 指标失真）。stopReason 原始值仍随 run.timing 的
      // stopReason 字段留痕（「停止闸门候选」，与观测口径 reason 分字段呈现）。
      const effectiveStopReason =
        adaptState.loopEndReason === 'should_stop' ? adaptState.stopReason : undefined;
      observerEndReason =
        effectiveStopReason ??
        (adaptState.loopEndReason === 'error'
          ? 'error'
          : adaptState.loopEndReason === 'aborted'
            ? 'aborted'
            : hasStepEnd
              ? 'completed'
              : 'no_turn_end');

      // 中止标记：仅在本轮**未完成**被掐断时打标（hasStepEnd = 正常收尾）。
      // 迟到 abort / signal 竞态不得给已完成轮贴编辑重发。
      let clearAbortedTurn = false;
      const abortedMidTurn = runAborted || (Boolean(signal?.aborted) && !hasStepEnd);
      // L3：中止保留 undo（供编辑重发 discard）；其余出口 commit（继续对话=隐式提交）
      if (turnFileUndo) {
        // Observer tool.effect：效应账本摘要（§5.6）
        this.emitObserved({
          type: 'tool.effect.ledger',
          timestamp: Date.now(),
          agentId: _agentId,
          sessionId,
          data: {
            entries: turnFileUndo.size,
            truncated: turnFileUndo.truncated,
          },
        } as never);
      }
      if (turnFileUndo && !abortedMidTurn && !this.effectCommitManual) {
        await turnFileUndo.commit();
        turnFileUndo = undefined;
      }
      if (abortedMidTurn) {
        // 中止轮的用户气泡 = 本轮 input 对象本身（push 于步骤 5，bake 之前就已在列）。
        // 按对象身份定位而非形状扫描：abort 落在 bake 之前的窗口（上下文装配含 LLM intent）
        // 时 input 尚未定形 turn_start，形状扫描会误锚到上一轮的开轮信封，截断掉整轮历史
        const userIdx = session.messages.lastIndexOf(input);
        if (userIdx >= 0) {
          session.metadata = {
            ...session.metadata,
            abortedTurn: { userMessageIndex: userIdx, at: Date.now() },
          };
        }
      } else if (session.metadata?.abortedTurn) {
        // save 浅合并删不掉 metadata 键，这里先从对象移除，persist 后再 updateMetadata 真删
        const { abortedTurn: _drop, ...rest } = session.metadata;
        session.metadata = rest;
        clearAbortedTurn = true;
      }

      // 12. 持久化
      sm.transition('idle');
      session.meta.status = sm.state;
      session.meta.updatedAt = Date.now();
      // 压缩覆盖/摘要正文由转换记录账本持久（sessions/<sid>/transform/）；
      // 旧 contextCompact 快照停写（仅作迁移输入读取，见引擎 loadCompactState）。
      // 上下文用量随会话持久化：重开会话恢复显示（不靠 UI 用末页消息猜）。
      // 三量纲分账（P0-C）：promptTokensActual=实测单源（无实测不写、保留旧值不动）、
      // viewTokensEst=请求视图估算、rawTokens=全量原文估算；compact 视图值不写入。
      if (
        lastPromptTokensActual !== undefined ||
        lastViewTokensEst !== undefined ||
        lastRawTokens !== undefined ||
        lastContextWindow !== undefined ||
        lastContextSize !== undefined
      ) {
        session.metadata = {
          ...session.metadata,
          // 校准状态持久化（取舍③配套）：锚+样本计数随会话落盘，restore 后回填
          ...(typeof (this.harness as { exportCalibration?: () => unknown }).exportCalibration === 'function'
            ? { calibration: (this.harness as { exportCalibration?: () => unknown }).exportCalibration!() }
            : {}),
          ...(lastPromptTokensActual !== undefined ? { promptTokensActual: lastPromptTokensActual } : {}),
          ...(lastViewTokensEst !== undefined ? { viewTokensEst: lastViewTokensEst } : {}),
          ...(lastRawTokens !== undefined ? { rawTokens: lastRawTokens } : {}),
          ...(lastContextWindow !== undefined ? { contextWindow: lastContextWindow } : {}),
          // contextSize 显示槽（web 顶栏唯一取数源）：冷恢复不回退压缩前读数（F8）
          ...(lastContextSize !== undefined ? { contextSize: lastContextSize } : {}),
        };
        if (lastPromptTokensActual !== undefined) {
          console.log(
            `[ctx] session=${sessionId} writer=${lastPromptWriter} field=promptTokensActual value=${lastPromptTokensActual} (persist)`,
          );
        }
        if (lastViewTokensEst !== undefined) {
          console.log(
            `[ctx] session=${sessionId} writer=estimate field=viewTokensEst value=${lastViewTokensEst} (persist)`,
          );
        }
        if (lastRawTokens !== undefined) {
          console.log(`[ctx] session=${sessionId} writer=estimate field=rawTokens value=${lastRawTokens} (persist)`);
        }
      }
      // 存量校正（P0-C）：旧 metadata.contextTokens 混装实测/估算、来源不可区分，显式清除。
      // save 浅合并删不掉键：先从对象移除，persist 后 updateMetadata 真删（同 abortedTurn）
      let clearLegacyContextTokens = false;
      if (session.metadata && 'contextTokens' in session.metadata) {
        const { contextTokens: _legacyCtx, ...restMeta } = session.metadata;
        session.metadata = restMeta;
        clearLegacyContextTokens = true;
      }
      await this.store.save(sessionId, session);
      // 收尾权威写成功：剩余注入条目一并确认（此后 close 不再重投）
      flushInboxAcks();
      if (clearAbortedTurn && this.store.updateMetadata) {
        await this.store.updateMetadata(sessionId, (meta) => {
          delete meta.abortedTurn;
        });
      }
      if (clearLastStop && this.store.updateMetadata) {
        await this.store.updateMetadata(sessionId, (meta) => {
          delete meta.lastStop;
        });
      }
      if (clearLegacyContextTokens && this.store.updateMetadata) {
        await this.store.updateMetadata(sessionId, (meta) => {
          delete meta.contextTokens;
        });
      }

      // 通知子系统：本轮处理完成（保持 active，但刷新 lastInteractionAt）
      this._backfillTrigger?.noteActivity(sessionId, _agentId, session.meta.lastInteractionAt);
      this.emitObserved({
        type: 'session.lifecycle.updated',
        timestamp: Date.now(),
        agentId: _agentId,
        sessionId,
        data: {
          lifecycle: session.lifecycle?.lifecycle ?? 'active',
          extractionStatus: 'pending',
          lastInteractionAt: session.meta.lastInteractionAt,
        },
      });

    } catch (err) {
      observerEndReason = 'error';
      observerErrorMsg = err instanceof Error ? err.message : String(err);
      // 引擎出错：无编辑重发入口，效应保留（commit undo）
      if (turnFileUndo) {
        await turnFileUndo.commit().catch(() => undefined);
        turnFileUndo = undefined;
      }
      // 引擎出错：状态机转到 error，持久化
      const sm = this.stateMachines.get(sessionId);
      if (sm?.canTransition('error')) {
        sm.transition('error');
        const session = await this.store.load(sessionId);
        if (session) {
          session.meta.status = sm.state;
          session.meta.updatedAt = Date.now();
          if (!observerFinalMessages) observerFinalMessages = session.messages;
          await this.store.save(sessionId, session);

          this.emitObserved({
            type: 'engine.error',
            timestamp: Date.now(),
            agentId: _agentId,
            sessionId,
            // 收口 catch：引擎机械层失败（含持久化），非模型层
            data: { error: observerErrorMsg, kind: 'internal' },
          });

          // 通知子系统：异常路径下保持生命周期可感知
          this.emitObserved({
            type: 'session.lifecycle.updated',
            timestamp: Date.now(),
            agentId: _agentId,
            sessionId,
            data: {
              lifecycle: 'recent',
              extractionStatus: 'pending',
              lastInteractionAt: session.meta.lastInteractionAt,
            },
          });
        }
      }
      throw err;
    } finally {
      // in-run 压缩槽清理：残留请求 reject（InRunCompactUnavailable）→ 调用方
      // fallback 锁路径执行。不在 finally 执行压缩——那会拖慢 abort 收尾；
      // 锁路径在本 handle 释放锁后立即可执行，语义无缝（方案 A）。
      this.activeHandleSessions.delete(sessionId);
      const pendingCompacts = this.inRunCompactRequests.get(sessionId);
      if (pendingCompacts) {
        this.inRunCompactRequests.delete(sessionId);
        for (const req of pendingCompacts) {
          req.reject(
            new InRunCompactUnavailable(
              `in_run_compact: run for session "${sessionId}" ended before the next seam`,
            ),
          );
        }
      }
      // run 收口：reason = 观测口径，stopReason = 停止闸门。
      // 计时进 trace（run.timing）；console 保留一条完整生命周期日志——前次事故
      // 「run 结束原因零日志、只能靠反推落盘消息定位」，该留痕不随探针删除。
      const runEndReason = observerEndReason ?? (signal?.aborted ? 'aborted' : 'unknown');
      const runEndDurMs = Date.now() - timingRunEnter;
      try {
        const runEndTiming = {
          type: 'run.timing',
          timestamp: Date.now(),
          sessionId,
          agentId: _agentId,
          data: {
            stage: 'run_end',
            durMs: runEndDurMs,
            reason: runEndReason,
            loopEnd: adaptState.loopEndReason,
            stopReason: adaptState.stopReason,
          },
        } as import('@octopi-agent/core/primitives/event-bus.js').AgentEvent;
        this.config.eventSink?.(runEndTiming, { sessionId, agentId: _agentId });
        // Hub 只收有 run 记录的 run_end（recordRunStart 前失败时不发，避免归到上一轮 run）
        if (observerRunId) this.emitObserved(runEndTiming);
      } catch {
        // finally 内的观测失败不得吞掉后续收口（detachSession / ObserverHub）
      }
      console.log(
        `[Runner] run end session=${sessionId} reason=${runEndReason} dur=${runEndDurMs}ms` +
          ` loopEnd=${adaptState.loopEndReason ?? 'none'}` +
          (adaptState.stopReason ? ` stopReason=${adaptState.stopReason}` : ''),
      );
      // 清理 task service 的活 session 缓存（避免长时间运行进程内存泄漏）
      this.config.sessionTaskService?.detachSession(_agentId, sessionId);

      // Observer 统一收口：成功/失败都关闭 run，避免僵尸 active
      if (observerRunId && this._observerHub?.isEnabled()) {
        try {
          this._observerHub.recordRunEnd({
            runId: observerRunId,
            sessionId,
            messages: observerFinalMessages,
            endReason: observerEndReason ?? 'unknown',
            error: observerErrorMsg,
          });
          // 事件投影用 getRunById（不要求 webPanel）；REST 才受 webPanel 门控
          const finalSnap = this._observerHub.getRunById(observerRunId);
          const finalSummary =
            finalSnap?.messagesSummary ??
            this._observerHub
              .getRunMessages(sessionId, { runId: observerRunId, phase: 'final' })?.summary;
          if (finalSummary) {
            this.emitObserved({
              type: 'run.scope.messages',
              timestamp: Date.now(),
              agentId: _agentId,
              sessionId,
              data: {
                sessionId,
                agentId: _agentId,
                runId: observerRunId,
                phase: 'final',
                summary: finalSummary,
              },
            });
          }
        } catch {
          // 观测收口失败不阻断锁释放
        }
      }
      inboxRun?.close();
      release();
      gateRelease?.();
      // Wisdom 归因窗口记账（学习环）：锁释放后再写，DB 慢不得拖住 session 锁；
      // 本轮注入 + 结局 + 引用摘录 → 判官批量判决。失败只告警（学习环可由下批窗口补），
      // 不走 eventSink/Observer——学习记账不是观测通道。
      if (this.wisdomAttributionSink && wisdomInjectedIds.length > 0 && observerFinalMessages) {
        try {
          await this.wisdomAttributionSink({
            sessionId,
            agentId: _agentId,
            outcome: runEndReason,
            query: runQueryText,
            injectedIds: wisdomInjectedIds,
            semanticHitIds: wisdomSemanticHitIds,
            assistantTexts: collectRunAssistantTexts(observerFinalMessages, runMessagesBase),
          });
        } catch (err) {
          // 学习环静默关闭是严重问题：至少告警一次，不得只吞不报
          console.warn(`[Runner] wisdom attribution sink failed: ${err instanceof Error ? err.message : String(err)}`);
        }
      }
    }
  }

  /**
   * 某会话的 LLM 工具面（wire 面）——「无 run」调用方（manual 压缩）的单一来源。
   *
   * 与 run 内组装（`runContext.tools`）同式：`agent.toolsForSession` ∩ `agentToolPolicy`
   * ∩ session ACL `toolRights`（SEC-2 同一漏斗，禁手抄）。摘要请求要吃到前缀缓存，
   * 它的 tools 必须与下一主请求逐字节相同——多一个少一个，前缀就从第一字节断开。
   *
   * 差异如实声明（不假装等价）：run 内还能叠 per-run `rightsCeiling` 与 run 启动时的
   * 工具集快照；这里取不到 run，只能取配置级天花板。ACL 拒绝时不抛——压缩是用户显式
   * 操作，不应因参与者授权不可用而整体失效——但要打日志（fail loud，不静默）。
   *
   * @param sessionId - 会话 id
   * @param agentId - 归属 agent（ACL 授权主体）
   * @returns provider 格式工具定义（顺序与会话面一致）
   */
  async resolveSessionLlmTools(
    sessionId: string,
    agentId: string,
  ): Promise<import('@octopi-agent/core/interfaces/model-provider.js').LLMToolDefinition[]> {
    const { buildToolDefinitions } = await import('@octopi-agent/core/loop/agent-loop.js');
    return buildToolDefinitions(await this.resolveSessionToolSet(sessionId, agentId));
  }

  /**
   * 会话工具面的唯一过滤点（SEC-2 漏斗，禁手抄）
   *
   * `resolveSessionLlmTools`（只要 wire 定义）与 `resolveSessionToolSurface`
   * （wire 定义 + 老化策略）都必须经过这里——**不允许各自复述一遍过滤链**。
   * 2026-11-13 的前缀分叉正是因为两条路径各自手抄参数表，改一边忘另一边。
   *
   * @param sessionId - 会话 id
   * @param agentId - 归属 agent（ACL 授权主体）
   * @returns 经 ACL/策略过滤后的 AgentTool 集合
   */
  private async resolveSessionToolSet(
    sessionId: string,
    agentId: string,
  ): Promise<import('@octopi-agent/core/loop/types.js').AgentTool[]> {
    const session = await this.store.load(sessionId);
    let rights: import('../governance/session-acl/types.js').ToolRights | undefined;
    const acl = this.config.sessionAcl;
    if (acl && session) {
      const auth = acl.authorizeRun({
        session,
        agentId,
        agentMax: this.config.agentMaxSessionRights,
      });
      if (auth.ok) {
        rights = auth.rights?.toolRights;
      } else {
        // 吞掉拒绝原因并继续：压缩不是新 run，不能因 ACL 拒绝而整体不可用；但绝不静默——
        // 工具面可能因此比主请求宽，摘要退化为 cache-miss（只慢不坏），留痕便于归因。
        console.warn(
          `[Runner] compact tool face: session ACL denied (${auth.reason ?? 'unknown'}) ` +
            `session=${sessionId} agent=${agentId} — summary prefix may miss cache`,
        );
      }
    }
    return this.filterToolsForSessionRights(
      this.agent.toolsForSession(sessionId),
      rights,
      this.config.agentToolPolicy,
    );
  }

  /**
   * 某会话的 wire 工具面 **同时**带出老化策略（manual 压缩专用）
   *
   * 为什么必须成对返回：摘要请求的 messages 前缀要与会话请求逐字节相同，
   * 而 messages 老化依赖 toolAgers。只给 tools（wire 定义）不给 agers，
   * 摘要视图就会退回默认机械指针 —— 2026-11-13 生产实测：678 个共同工具结果中
   * 515 个（76%）形态不同 → 前缀从第 2 条消息起就分叉，缓存 0 命中。
   *
   * 单一漏斗：内部仍走 {@link resolveSessionLlmTools} 的同一过滤（`toolsForSession`
   * ∩ `agentToolPolicy` ∩ session ACL），两边不可能出现两份工具集。
   *
   * @param sessionId - 会话 id
   * @param agentId - 归属 agent
   * @returns wire 工具定义（顺序与会话面一致）与按名索引的老化器
   */
  async resolveSessionToolSurface(
    sessionId: string,
    agentId: string,
  ): Promise<{
    tools: import('@octopi-agent/core/interfaces/model-provider.js').LLMToolDefinition[];
    toolAgers: ReturnType<typeof collectToolAgers>;
    toolArgAgers: ReturnType<typeof collectToolArgAgers>;
  }> {
    const { buildToolDefinitions } = await import('@octopi-agent/core/loop/agent-loop.js');
    const surface = await this.resolveSessionToolSet(sessionId, agentId);
    return {
      tools: buildToolDefinitions(surface),
      toolAgers: collectToolAgers(surface),
      toolArgAgers: collectToolArgAgers(surface),
    };
  }

  /**
   * Session compact under the same session lock as handle (E1/E4).
   *
   * Authority is the runner session lock, not status==='processing'.
   * Compact key = (sessionId, agentId). Concurrent handle/compact on the
   * same sessionId queue FIFO; different sessions stay concurrent.
   *
   * @param sessionId - session id
   * @param agentId - compact view owner (usually session.agentId / primary)
   * @param options - structural compact engine callback + summarize params
   * @returns compact result
   */
  async compactSession(
    sessionId: string,
    agentId: string,
    options: CompactSessionOptions,
  ): Promise<import('../context/capabilities/compact/types.js').CompactTransportOutcome> {
    const release = await this.acquireLock(sessionId);
    try {
      const session = await this.store.load(sessionId);
      if (!session) {
        return {
          ok: false,
          compacted: false,
          reason: 'session not found',
          tokensBefore: 0,
          summarizeAttempted: false,
        };
      }
      return await this.runCompactCore(sessionId, agentId, session, options);
    } finally {
      release();
    }
  }

  /**
   * 压缩执行核心（**无锁**）：两个入口共用——compactSession（锁路径，store 快照）与
   * in-run 消息缝（run 持锁中，传 handle 内活 session，见 requestInRunCompact）。
   * 锁语义（E1/E4 单写者）由入口负责，本方法不得再抢锁（自抢即死锁）。
   *
   * @param sessionId - 会话 id
   * @param agentId - compact 视图归属 agent（E4 键）
   * @param session - 会话数据（消息/任务/compact 快照读口的来源）
   * @param options - 压缩执行选项（compactStructural 等，已解析）
   * @param signal - run 中止信号（in-run 路透传至摘要/压缩调用；锁路径不传）
   * @returns 压缩结果
   */
  private async runCompactCore(
    sessionId: string,
    agentId: string,
    session: SessionData,
    options: CompactSessionOptions,
    signal?: AbortSignal,
  ): Promise<import('../context/capabilities/compact/types.js').CompactTransportOutcome> {
      // Compaction Hooks fire exactly once inside the compact engine
      // (HookedCompactEngine) with the real session identity. Orchestrating a
      // second vote/observe here double-fired every manual compaction and
      // observed denials as if they were outcomes.
      const result = await options.compactStructural({
        sessionId,
        agentId,
        messages: session.messages,
        summarize: options.summarize,
        compactTargetTokens: options.compactTargetTokens,
        // 请求口径计量原料（评审 B1）：tools/system 缺失会让 before/after 少算整个
        // tool schema——「请求口径」名不副实
        systemPrompt: options.systemPrompt,
        tools: options.tools,
        // 老化策略：缺它摘要视图退回默认指针，与会话前缀分叉（2026-11-13 实测 76% 结果形态不同）
        toolAgers: options.toolAgers,
        toolArgAgers: options.toolArgAgers,
        // run 中止信号（F1，评审 del-d0830117）：摘要 LLM 调用随 run abort 取消，
        // 不再挂满 summarizeTimeoutMs（缺省 300s）
        signal,
        // 交接式摘要素材：task 快照（裸状态块，不含对话引导语）随指令尾部注入
        taskSnapshot: renderSessionTasksInjection(session.tasks ?? [], { includeGuidance: false }),
        // 旧压缩快照读口（迁移输入）：manual 路也要先迁移再产记录，防旧快照在
        // 下次 assemble 迁移时以更高 seq 反向覆盖新记录
        loadCompactState: () => readSessionCompact(session, agentId),
      });
      // 压缩产物 = 引擎内持久转换记录（append-only）；旧 contextCompact 快照不再写回。

      // contextSize 显示槽持久化（F8：刷新不丢压缩后读数）——manual 压缩完成即写即落盘。
      // 只在真压缩（compacted）时持久化：零覆盖轮的估算不得覆盖旧实测（评审 F-1）。
      // 走 updateMetadata 目标写（与 save 同会话串行）：compactStructural 可达数十秒，
      // 整包 save 会用陈旧 session 回写并发更新的 metadata 键（浅合并调用方优先）。
      if (result.compacted && result.contextSize) {
        const size = result.contextSize;
        // 活对象同步（评审 del-d0830117 F2）：收尾整包 save 的 metadata 浅合并是
        // incoming 胜——若不同步活对象，run 收尾会用 run 起点的旧 contextSize
        // 盖回本次写入（title 三键有 titleUpdatedAt 仲裁，contextSize 没有）
        session.metadata = { ...session.metadata, contextSize: size };
        if (this.store.updateMetadata) {
          await this.store.updateMetadata(sessionId, (meta) => {
            meta.contextSize = size;
          });
          console.log(`[ctx] session=${sessionId} writer=compact field=contextSize value=${size.tokens} (persist)`);
        } else {
          // 显式降级不静默：缺 updateMetadata 的 store 丢的是「刷新后仍显示压缩后读数」
          console.warn(
            `[ctx] session=${sessionId} writer=compact field=contextSize persist skipped: store lacks updateMetadata`,
          );
        }
      }

      // 传输投影：view 不过锁面（大对象，UI 无需）——唯一投影实现在能力层
      //（禁止手抄字段表：新可选字段会静默丢失，评审 P3 major）
      return toCompactTransport(result);
  }

  /**
   * mid-run 手动压缩（方案 A，2026-11-20 拍板）：请求交**活跃 run** 在下一个消息缝
   * 执行同一条 compact 路径（同保护/同摘要/同 transform 记录），不抢 session 锁
   * （run 持锁中，自抢即死锁）。同 (sessionId, agentId) 的并发请求 coalesce 到
   * 同一次缝执行。无活跃 run / run 已收尾 → 抛 InRunCompactUnavailable，
   * 调用方落回 compactSession 锁路径（FIFO 立即执行）。
   *
   * @param sessionId - 会话 id
   * @param agentId - compact 视图归属 agent（E4 键）
   * @param options - 与 compactSession 同形的解析结果（compactStructural 等）
   * @returns 压缩结果（下一个消息缝执行完成后 resolve）
   * @throws {InRunCompactUnavailable} 无活跃 run 可承接（调用方 fallback 锁路径）
   */
  requestInRunCompact(
    sessionId: string,
    agentId: string,
    options: CompactSessionOptions,
  ): Promise<import('../context/capabilities/compact/types.js').CompactTransportOutcome> {
    const runAgentId = this.activeHandleSessions.get(sessionId);
    if (runAgentId === undefined) {
      return Promise.reject(
        new InRunCompactUnavailable(`in_run_compact: no active run for session "${sessionId}"`),
      );
    }
    if (runAgentId !== agentId) {
      // E4 键（评审 del-d0830117 F4）：压缩归属 agent ≠ run 归属 agent 时不得在
      // 别人 run 的缝里静默执行（用错账本 + 别人的活消息）——落回锁路径自行消歧
      return Promise.reject(
        new InRunCompactUnavailable(
          `in_run_compact: run agent "${runAgentId}" does not match compact agent "${agentId}"`,
        ),
      );
    }
    const coalesceKey = `${sessionId}\u0000${agentId}`;
    const inflight = this.inFlightCompacts.get(coalesceKey);
    // F5：执行期间（已 drain、未完成）的点击 join 当前执行——不重复烧 LLM
    if (inflight) return inflight;
    let queue = this.inRunCompactRequests.get(sessionId);
    if (!queue) {
      queue = [];
      this.inRunCompactRequests.set(sessionId, queue);
    }
    // coalesce：同键已有未执行请求 → 复用其承诺（压缩语义幂等，重复执行只烧 LLM）
    const existing = queue.find((r) => r.agentId === agentId);
    if (existing) return existing.promise;
    let resolve!: (r: import('../context/capabilities/compact/types.js').CompactTransportOutcome) => void;
    let reject!: (e: Error) => void;
    const promise = new Promise<import('../context/capabilities/compact/types.js').CompactTransportOutcome>(
      (res, rej) => {
        resolve = res;
        reject = rej;
      },
    );
    queue.push({ agentId, options, resolve, reject, promise });
    return promise;
  }

  /**
   * 消息缝执行 in-run 压缩队列（consumeMessages 缝上调用；run 持锁，单写者）。
   * 逐条执行、逐条结算；单条失败只 reject 该条，不拖垮队列。
   *
   * @param sessionId - 会话 id
   * @param session - handle 内活 session（消息/任务最新视图）
   */
  private async drainInRunCompacts(
    sessionId: string,
    session: SessionData,
    signal?: AbortSignal,
  ): Promise<void> {
    const queue = this.inRunCompactRequests.get(sessionId);
    if (!queue?.length) return;
    this.inRunCompactRequests.delete(sessionId);
    for (const req of queue) {
      if (signal?.aborted) {
        // run 已中止：不在收尾路上执行压缩（不拖 abort），交调用方 fallback 锁路径
        //（承诺仍兑现；锁路径在本 handle 释放锁后立即执行）
        req.reject(
          new InRunCompactUnavailable(`in_run_compact: run for session "${sessionId}" aborted`),
        );
        continue;
      }
      const coalesceKey = `${sessionId}\u0000${req.agentId}`;
      const exec = this.runCompactCore(sessionId, req.agentId, session, req.options, signal)
        .then((r) => {
          req.resolve(r);
          return r;
        })
        .catch((err: unknown) => {
          req.reject(err instanceof Error ? err : new Error(String(err)));
          throw err;
        })
        .finally(() => {
          this.inFlightCompacts.delete(coalesceKey);
        });
      // in-flight 登记在 await 之前（跨缝 coalesce 窗口自 finally 开）；顺序承重：
      // 本方法内 delete map / settle 之间不得插入 await 之外的新结算点（防双结算）
      this.inFlightCompacts.set(coalesceKey, exec);
      await exec.catch(() => {
        // 单条失败不拖垮队列（该条已 settle）；吞掉避免 unhandled rejection
      });
    }
  }

  /**
   * 获取 Session 锁（经 SessionLease；E2 键 = sessionId）
   *
   * 使用 Promise 队列实现，避免 polling 开销。
   * 请求按 FIFO 顺序获取锁，无饥饿问题。
   * 分布式：注入 DistributedSessionLease；勿假设 in-process 锁全局有效（E7）。
   */
  private async acquireLock(sessionId: string, signal?: AbortSignal): Promise<() => void> {
    return this.sessionLease.acquire(sessionId, signal ? { signal } : undefined);
  }

  /**
   * SEC-2: strip tools by agent ToolPolicy ∩ sessionToolRights (narrow-only).
   * Listing filter; beforeToolCall repeats the same check as defense-in-depth.
   * Rights are passed per-run (harness is shared across concurrent sessions).
   */
  private filterToolsForSessionRights(
    tools: import('@octopi-agent/core/loop/types.js').AgentTool[],
    sessionToolRights?: import('../governance/session-acl/types.js').ToolRights,
    agentToolPolicy?: import('@octopi-agent/core/types.js').ToolPolicy,
  ): import('@octopi-agent/core/loop/types.js').AgentTool[] {
    // 单源判定 isToolFacePermitted（插件源别 + 名称/能力漏斗 + session rights）
    return tools.filter((t) =>
      pluginToolPolicyAdapter.isToolFacePermitted(t.name, t.source, agentToolPolicy, sessionToolRights),
    );
  }

  /**
   * 创建新 Session
   *
   * 模型 2：`primaryAgentId` = 创建时的 agentId（Accountability）。
   * 存储主键 = sessionId；agentId 只作归属/参与投影。
   */
  private createSession(sessionId: string, agentId: string, tenantId?: string): SessionData {
    return {
      id: sessionId,
      agentId,
      primaryAgentId: agentId,
      // M1（评审 n6）：顶层 tenantId 与 meta 同落（权威字段 = 顶层；gateway
      // resolveActorTenant 等只读顶层的消费面不再回落 default）
      ...(tenantId === undefined ? {} : { tenantId: tenantId as NonNullable<SessionData['tenantId']> }),
      meta: {
        id: sessionId,
        agentId,
        channelId: 'unknown',
        peerId: 'unknown',
        status: 'idle',
        createdAt: Date.now(),
        sessionStartedAt: Date.now(),
        lastInteractionAt: Date.now(),
        updatedAt: Date.now(),
        // §9.1-6：新会话归属 = 派发面 claim（渠道锚/租户会话创建方）；
        // 缺省不落 DEFAULT——存量语义（宿主面）由消费侧归一
        ...(tenantId === undefined ? {} : { tenantId: tenantId as NonNullable<SessionData['meta']['tenantId']> }),
      },
      messages: [],
      steps: [],
      metadata: {},
      tasks: [],
    };
  }

  /**
   * 补闭上一 turn（崩溃/中止后无 turn_end 时 write-once 追加）。
   * 新 turn 禁止在 open 未闭时叠加。
   */
  private ensurePreviousTurnClosed(session: SessionData): void {
    let lastStartId: string | undefined;
    let lastStartIdx = -1;
    for (let i = session.messages.length - 1; i >= 0; i--) {
      const m = session.messages[i]!;
      if (isTurnStartContent(m.content)) {
        lastStartId = parseTurnIdFromContent(m.content);
        lastStartIdx = i;
        break;
      }
    }
    if (!lastStartId) return;
    for (let i = lastStartIdx + 1; i < session.messages.length; i++) {
      const m = session.messages[i]!;
      if (m.metadata?.source !== 'turnEnd') continue;
      if (parseTurnIdFromContent(m.content) === lastStartId) return;
    }
    session.messages.push({
      role: 'user',
      content: formatTurnEndContent(lastStartId),
      timestamp: Date.now(),
      metadata: { source: 'turnEnd', turnId: lastStartId },
    });
  }

  /**
   * user 消息一次定形为 `<turn_start>…</turn_start>`（write-once）。
   * @param userMessage - 本 turn 用户消息对象（session.messages 中的同一引用）
   * @param turnId - 会话内单调 turn id
   * @param turnContextXml - `<turn_context>…</turn_context>` 整段
   * @param runId - 本 run 归因（`metadata.runId`，tool-result-aging 的 run 起点边界用）
   * @throws 若已定形（禁止二次改写）
   */
  private bakeTurnStart(userMessage: Message, turnId: string, turnContextXml: string, runId: string): void {
    const content = userMessage.content;
    const text = typeof content === 'string' ? content : getTextContent(content);
    if (isTurnStartContent(text)) {
      throw new Error(`turn_start already baked (turnId=${turnId}); user message is write-once`);
    }
    const xml = formatTurnStartContent({
      turnId,
      at: new Date().toISOString(),
      turnContextXml,
      userText: text,
    });
    if (typeof content === 'string' || content == null) {
      userMessage.content = xml;
    } else if (Array.isArray(content)) {
      userMessage.content = [
        { type: 'text', text: xml },
        ...content.filter((b) => b.type !== 'text'),
      ] as Message['content'];
    }
    // runId：老化的 run 起点归因（tool-result-aging）——同 run 的插话/续 turn
    // 携带同一 runId，老化边界不随插话推进
    userMessage.metadata = { ...userMessage.metadata, turnId, runId };
  }

  /** 构造 turn 闭标消息（write-once 由调用处重复检查保证） */
  private makeTurnEndMessage(turnId: string): Message {
    return {
      role: 'user',
      content: formatTurnEndContent(turnId),
      timestamp: Date.now(),
      metadata: { source: 'turnEnd', turnId },
    };
  }

  /**
   * 追加 turn 闭标（幂等收养，按信封区间判形）。
   *
   * turn_end 是状态标记（turn 已闭）而非事件：崩溃续跑时 ensurePreviousTurnClosed
   * 会为上一个未闭信封补写闭标（它是第二处闭标写者，规则相近），同 id 的历史闭标
   * 不算「本信封已闭」——只有本信封区间（最后一个同 id turn_start 之后）已存在
   * 闭标才跳过。曾经的全局 write-once throw 把良性重复升级成 run error
   * （loop 已 completed 仍被中止，2026-10-28 事故）。
   *
   * 边界：找不到同 id turn_start（lastStartIdx=-1，如 abort-before-bake）时按
   * 「全序列已有一枚闭标即收养」处理——不动消息数组，交由下一轮修复器收敛。
   *
   * @param messages - 会话消息序列（append-only）
   * @param turnId - 本 turn id
   */
  private appendTurnEnd(messages: Message[], turnId: string): void {
    let lastStartIdx = -1;
    for (let i = messages.length - 1; i >= 0; i--) {
      const m = messages[i]!;
      if (isTurnStartContent(m.content) && parseTurnIdFromContent(m.content) === turnId) {
        lastStartIdx = i;
        break;
      }
    }
    const envelopeStart = lastStartIdx + 1;
    const exists = messages.some(
      (m, i) =>
        i >= envelopeStart &&
        m.metadata?.source === 'turnEnd' &&
        parseTurnIdFromContent(m.content) === turnId,
    );
    if (exists) return;
    messages.push(this.makeTurnEndMessage(turnId));
  }

  /**
   * 尽力持久化 turnSeq 计数器（缺 updateMetadata 的 store 跳过，收尾整包 save 兜底）。
   *
   * 失败不中断 Run（幂等收养已兜住 id 复用的硬失败），但必须留痕：
   * 2026-10-28 事故的事后诊断正困于「计数器丢失」无任何日志。
   *
   * @param sessionId - 会话 id
   * @param turnSeq - 已分配的最新序号
   */
  private async persistTurnSeq(sessionId: string, turnSeq: number): Promise<void> {
    if (!this.store.updateMetadata) return;
    try {
      await this.store.updateMetadata(sessionId, (meta) => {
        meta.turnSeq = turnSeq;
      });
    } catch (err) {
      // 吞掉但留痕：同会话串行互斥下无并发写者（分布式 lease 不覆盖 store 写锁——
      // 跨进程部署的既有缺口），失败仅使续跑退化到幂等收养路径，不产生新失败面。
      console.warn(`[Runner] persist turnSeq failed session=${sessionId} seq=${turnSeq}: ${String(err)}`);
    }
  }

  /**
   * Run 进行中转录增量落盘：把 durable 口径的历史对齐到存储。
   *
   * 口径与收尾合并一致（ephemeral 运行期消息不落历史）；调用方契约：
   * turn_start 定形之后才可同步（bake 原地改写 user 消息）。尽力而为——
   * 失败不中断 Run（收尾整包 save 是权威写），store 无 syncMessages 时跳过。
   *
   * @param sessionId - 会话 id
   * @param agentId - 本 Run 身份（assistant/tool 归因，首次同步前补齐）
   * @param keptPrefix - 上下文租约点之前的 Discourse 前缀（与收尾 keptPrefix 同源）
   * @param runMessages - 本 Run 视图消息（含 ephemeral，此处过滤）
   * @returns 是否成功对齐（false 时调用方不得推进已同步计数，待下个事件重试）
   */
  private async persistRunMessages(
    sessionId: string,
    agentId: string,
    keptPrefix: readonly Message[],
    runMessages: readonly Message[],
  ): Promise<boolean> {
    const sync = this.store.syncMessages;
    if (!sync) {
      if (!this.warnedMissingSync) {
        this.warnedMissingSync = true;
        console.warn(
          '[octopi] SessionStore lacks syncMessages; run transcript incremental persist disabled (final save remains authoritative)',
        );
      }
      return true; // 无通道 = 非失败，不需要重试
    }
    try {
      // 模型 2 归因：assistant/tool 消息补齐本 Run 的 agentId。必须发生在该消息
      // 首次同步之前（已同步前缀不得再原地修改）；收尾写回处保留同口径兜底循环。
      for (const m of runMessages) {
        if ((m.role === 'assistant' || m.role === 'tool') && m.agentId === undefined) {
          m.agentId = agentId;
        }
      }
      await sync.call(this.store, sessionId, [
        ...keptPrefix,
        ...runMessages.filter((m) => m.ephemeral !== true),
      ]);
      return true;
    } catch (err) {
      console.warn(
        `[octopi] run transcript incremental persist failed (session=${sessionId}): ${err instanceof Error ? err.message : String(err)}`,
      );
      return false;
    }
  }

  /** 旧路径：persona + injectedContext 字符串拼接；结果返回给 runContext，不写共享 Agent */
  private concatSystemPrompt(
    basePrompt: string,
    injectedContext: string | undefined,
    personaFromResolver: boolean,
  ): string {
    if (injectedContext) {
      return basePrompt
        ? `${basePrompt}\n\n${injectedContext}`
        : injectedContext;
    }
    if (personaFromResolver || basePrompt) {
      return basePrompt;
    }
    return basePrompt;
  }

  /**
   * 获取或创建 Session 状态机
   *
   * 如果 session 已有状态，从该状态初始化状态机（避免重启后状态不同步）。
   */
  private getOrCreateStateMachine(sessionId: string, currentStatus?: SessionStatus): StateMachine<SessionStatus> {
    let sm = this.stateMachines.get(sessionId);
    if (!sm) {
      sm = createSessionStateMachine();
      // 从 session 当前状态初始化（处理重启/恢复场景）
      if (currentStatus && currentStatus !== 'idle') {
        sm.force(currentStatus);
      }
      this.stateMachines.set(sessionId, sm);
    }
    return sm;
  }

  /**
   * 检查 Session 是否需要重置
   */
  /**
   * 上下文租约（opt-in）：闲置超时后仅记录截断点，供 LLM 默认窗口裁剪。
   *
   * 不删 Discourse、不碰 compact/memory。冷沉淀归 memory.steward 的 idle 扫描。
   * 在 push 本轮 input 之前调用，保证新消息落在租约点之后。
   */
  private applyContextLease(session: SessionData): void {
    const leaseMs = this.config.idleExpiryMs;
    if (!leaseMs || leaseMs <= 0) return;
    const idle = Date.now() - session.meta.lastInteractionAt;
    if (idle > leaseMs) {
      session.contextDetachIndex = session.messages.length;
    }
  }
}
