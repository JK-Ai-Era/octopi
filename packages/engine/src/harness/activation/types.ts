/**
 * Agent Runtime 类型 — 激活宿主契约
 *
 * 见 arch/agent-runtime.md。激活 ≠ 执行；串行互斥归 SessionAwareRunner（模型 A）。
 */

import type { Message } from '@octopi-agent/core/types.js';
import type { AgentEvent } from '@octopi-agent/core/primitives/event-bus.js';
import type { SessionRights } from '../governance/session-acl/types.js';

// ── Trigger ──

export type TriggerType =
  | 'message'
  | 'schedule'
  | 'event'
  | 'escalate'
  | 'agent_signal'
  | 'manual';

export type TriggerPayload =
  | { kind: 'user_message'; content: string; source?: Message['source'] }
  | { kind: 'system_note'; content: string }
  | { kind: 'structured'; data: unknown };

/** Trigger 的裁剪引用：用于事件回执等「只要关联、不要正文」的场合（dropped 事件） */
export type TriggerRef = Omit<Trigger, 'payload'>;

export interface Trigger {
  id: string;
  type: TriggerType;
  /** 目标；与 toAgents 二选一，或都空交给 Router */
  agentId?: string;
  toAgents?: string[];
  sessionId?: string;
  /** 触发源归属租户（§9.1-6：渠道锚/租户会话创建方）；合入 run principal，缺省锚 agent 归属 */
  tenantId?: string;
  /**
   * 触发源可信用户身份（E2 权益准入主体；T4b tenantId 同构传播）。宿主从可信来源
   * 填充（WS/REST 认证身份、session owner）——**不取 senderId**（客户端可自报，
   * 评审 M2）；缺省 = 无账号主体（准入只判租户集，fork 7 渠道盲区）。
   */
  userId?: string;
  /** 来源端时间戳；缺省用 dispatch 时刻 */
  timestamp?: number;
  payload: TriggerPayload;
  coalesceKey?: string;
  coalesceWindowMs?: number;
  /** 字段保留；v1 不参与排序（OP-AR-1） */
  priority?: number;
  metadata?: {
    source?: string;
    reason?: string;
    parentAgentId?: string;
    causalRunId?: string;
    /** 委派单 ID（`collaboration/delegation`）；notify 通道透传，供 UI/下游过滤 */
    delegationId?: string;
    /** 定时任务 id / 本次执行 run id（`activation/jobs`，arch/jobs.md）；供审计与下游过滤 */
    jobId?: string;
    jobRunId?: string;
    /** 消息级模型覆盖（`provider/model` 或裸名） */
    modelOverride?: string;
    /** modelOverride 为裸名时的 provider */
    modelProvider?: string;
    /** 消息级思考档位覆盖（UI 临时调档）；合法档位由 channel-message-source 白名单闸保证 */
    thinkingLevelOverride?: import('@octopi-agent/core/types/thinking-level.js').ThinkingLevel;
    /** 会话附件指针（OP-15）；compile 后进 FileBlock */
    attachments?: TriggerAttachmentRef[];
    /** 引擎合成的默认指令（空正文+附件） */
    syntheticInstruction?: boolean;
    /** 回复关联留痕（批 B-2，arch/outbound-messaging.md §5）：trigger 归因「对消息 X 的回复」
     *  结构化事实（编译进 Message.metadata.reply 记账；模型可见面走内容锚点行） */
    reply?: {
      messageRef: string;
      method: string;
      endpointId: string;
      kind?: string;
      sentBySessionId?: string;
      sentByTaskId?: string;
    };
  };
}

/** Trigger 上的附件指针（绝对路径由宿主填好） */
export interface TriggerAttachmentRef {
  id: string;
  name: string;
  mime?: string;
  sizeBytes?: number;
  /** 可读绝对路径（抽取优先） */
  path: string;
  kind?: string;
}

// ── RunRequest ──

export interface RunRequest {
  requestId: string;
  /** 合批后的触发列表（length >= 1） */
  triggers: Trigger[];
  agentId: string;
  sessionId: string;
  /** Compiler 产出；合批时可能多条 */
  messages: Message[];
  /**
   * 消息级模型覆盖（裸名或 provider/model）。
   * 来自 Trigger.metadata.modelOverride；会话级选择不经过此字段。
   */
  modelOverride?: string;
  /** modelOverride 为裸名时的 provider */
  modelProvider?: string;
  /**
   * 消息级思考档位覆盖（UI 临时调档）。
   * 来自 Trigger.metadata.thinkingLevelOverride；缺省沿用 Host policy 播种（agent.model.thinking）。
   */
  thinkingLevelOverride?: import('@octopi-agent/core/types/thinking-level.js').ThinkingLevel;
  /**
   * per-run systemPrompt 覆盖（委派子 run：模板 persona + 编排指令，delegation §9.4）。
   * 显式值覆盖挂载默认；缺省沿用挂载体 defaults。
   */
  systemPrompt?: string;
  /** per-run 权利天花板（D3：只能收紧不能放宽；Runner 与模板天花板取交集） */
  rightsCeiling?: SessionRights;
  /** Principal / Intent 字段位（宪法 I6）；宿主填充，引擎不做权限 NLU */
  actorId?: string;
  actorType?: 'host' | 'user' | 'agent' | 'service' | 'timer' | 'subsystem';
  tenantId?: string;
  intent?: string;
  /**
   * 无人值守在场性（委派继承位）：actorType 记「谁发起」，本字段记「有没有人在场」——
   * 委派子 run（actorType='agent'）可为无人值守（父 timer run 委派，委派链不重置）。
   * 缺省 = 由 actorType 推导（判据单源在 Runner）。
   */
  unattended?: boolean;
  /**
   * E3 per-run 配额注入（arch/enterprise-platform.md §3 run 内）：gateway 派发期算出的
   * 剩余配额天花板，换算注入 budgetPolicy.units（P3 enforcement + P2 控制梯 →
   * `policy_stopped`）。缺省 = 不注入（E2/E3 前语义）。
   */
  quotaRemaining?: {
    maxCost?: number;
    maxUncachedInputTokens?: number;
    maxOutputTokens?: number;
    maxLlmCalls?: number;
  };
  /** 配额触达人话（run 内 policy_stopped 文案） */
  quotaMessage?: string;
}

/** Run audit record (Principal fields reserved — I6) */
export interface RunAuditRecord {
  requestId: string;
  sessionId: string;
  agentId: string;
  at: number;
  actorId?: string;
  actorType?: 'host' | 'user' | 'agent' | 'service' | 'timer' | 'subsystem';
  tenantId?: string;
  intent?: string;
  agentRevision?: string;
}

// ── Dispatcher ──

export interface RunDispatcher {
  execute(req: RunRequest, signal?: AbortSignal): AsyncIterable<AgentEvent>;
  /** 可选：活跃 Run 接续；缺省保持原 Trigger 排队语义。 */
  inbox?: {
    /** 本地 SessionInbox 同步返回；跨进程代理返回 Promise（远程 inboxOffer op）。 */
    offer(
      signal: import('./inbox.js').SessionInboxSignal,
    ): import('./inbox.js').InboxOfferResult | Promise<import('./inbox.js').InboxOfferResult>;
  };
}

/** dispatch 调用方选项 */
export interface DispatchOptions {
  /** Run 事件流转发（频道回复捕获等）；不变量 #6 */
  onEvent?: (event: AgentEvent) => void;
  /** 活跃 Run 接收即回执（早于 Run 结束）；run = 走新 Run。 */
  onDelivery?: (delivery: 'continued' | 'run') => void;
}

// ── Router ──

export interface RouteTarget {
  agentId: string;
  sessionId?: string;
}

export interface AgentRouter {
  resolve(
    trigger: Trigger,
    agents: ReadonlyMap<string, RuntimeAgent>,
  ): Promise<RouteTarget[]>;
}

// ── RuntimeAgent ──

export interface RuntimeAgent {
  agentId: string;
  dispatcher: RunDispatcher;
  /** Trigger → sessionId；缺省用 trigger.sessionId 或 `${agentId}:main` */
  resolveSession?: (trigger: Trigger) => string;
  discoverable?: boolean;
  /** 特质标签（委派/路由发现用；无权限语义） */
  traits?: string[];
}

// ── TriggerSource ──

/**
 * emit 必须同步、非阻塞（arch/agent-runtime.md §5.1）。
 * 实现方禁止 await runtime.dispatch。
 */
export interface TriggerSource {
  readonly id: string;
  readonly type: TriggerType;
  start(emit: (t: Trigger) => void): Promise<void>;
  stop(): Promise<void>;
}

// ── DispatchResult ──

export type DispatchResult =
  | { status: 'ran'; requestId: string; agentId: string; sessionId: string }
  | {
      /** 已交活跃 Run 在下一消息边界接续（不开新 Run）。 */
      status: 'accepted';
      agentId: string;
      sessionId: string;
      /**
       * continued = 活跃 Run 接收续接；duplicate = 同 id 已受理/已入上下文
       * （at-least-once 重投的去重出口），不重复执行、不重复回答。
       */
      delivery: 'continued' | 'duplicate';
    }
  | {
      status: 'skipped';
      reason: 'no_agent' | 'filtered' | 'runtime_stopped' | 'aborted';
    }
  | {
      status: 'failed';
      error: string;
      /** lease_held 延迟重投已排程：本次拒可见，回答稍后经随行 onEvent 补达 */
      retryScheduled?: boolean;
    };

/** fan-out 聚合结果（toAgents 长度 > 1 时由 dispatch 返回） */
export type FanoutDispatchResult =
  | { status: 'ran'; results: Array<{ agentId: string; result: DispatchResult }> }
  | { status: 'failed'; results: Array<{ agentId: string; result: DispatchResult }> }
  | {
      status: 'skipped';
      reason: 'no_agent' | 'runtime_stopped' | 'aborted';
    };

// ── Events ──

export const RuntimeEvents = {
  TRIGGER_RECEIVED: 'runtime.trigger.received',
  RUN_SCHEDULED: 'runtime.run.scheduled',
  RUN_STARTED: 'runtime.run.started',
  RUN_ENDED: 'runtime.run.ended',
  RUN_FAILED: 'runtime.run.failed',
  AGENT_SIGNAL_EMITTED: 'runtime.agent_signal.emitted',
  TRIGGER_DROPPED: 'runtime.trigger.dropped',
  RUN_EVENT: 'runtime.run.event',
  INBOX_ADMITTED: 'runtime.inbox.admitted',
} as const;

export type RuntimeEventType = (typeof RuntimeEvents)[keyof typeof RuntimeEvents];

export interface RuntimeEvent {
  type: RuntimeEventType;
  timestamp: number;
  agentId?: string;
  sessionId?: string;
  data?: Record<string, unknown>;
}

export type RuntimeEventListener = (event: RuntimeEvent) => void;
