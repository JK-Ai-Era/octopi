/**
 * Octopi Web Runtime Store
 *
 * 第一版 Chat Runtime Store。
 * 把 Gateway REST/WS 协议翻译成前端可消费的状态模型。
 *
 * 设计原则：
 * - 不依赖具体 UI 框架
 * - 通过 EventTarget 暴露状态变化
 * - 只做状态建模，不做渲染
 *
 * 说明：
 * - 本版本移除遗留的 `messages` 双写状态，统一以 `conversation` 为唯一 source of truth。
 * - `MessageRecord` 仅保留用于历史数据导入（`ConversationAdapter.buildHistoryItems`）。
 */

import { isContextSizeSnapshot } from '@octopi-agent/engine/harness/context/types.js';
import type { ContextSizeSnapshot } from '@octopi-agent/engine/harness/context/types.js';
import type {
  AgentEventEnvelope,
  AgentSummary,
  ClientStreamChannelDto,
  ClientToolCallDto,
  ClientToolCallOutcomeDto,
  ClientToolDescriptorDto,
  ConnectionState,
  ModelCatalog,
  OctopiClient,
  PendingApproval,
  PendingQuestion,
  ApprovalScope,
  SessionModelView,
  SessionSummary,
  SessionTaskView,
  SessionScheduleView,
  SessionView,
} from '../sdk/client.js';

import { ConversationAdapter } from '../conversation/adapter.js';
import type { AdapterSnapshot } from '../conversation/adapter.js';
import { applyLiveRunOverlay } from '../conversation/live-overlay.js';
import type { ConversationItem, SystemConversationItem, ToolConversationItem, UserConversationItem, ViewMode } from '../conversation/types.js';
import {
  buildContextLayersSnapshot,
  emptyContextLayersSnapshot,
  withMessageSlots,
  type ContextLayersSnapshot,
  type MessageSlotView,
} from '@octopi-agent/engine/harness/context/layer-snapshot.js';
import type {
  AssembleManifest,
  ContextLayerId,
} from '@octopi-agent/engine/harness/context/layer-types.js';
import type { ContextLayerHealthDto } from '../sdk/client.js';
import type {
  ObserverStatusDto,
  RunMessagesSnapshotDto,
  RunObservatorySnapshotDto,
} from '../sdk/client.js';

/** 打开会话时先取末尾一页；向上滚动再往前拼页（仅影响 UI 展示，不影响 LLM 装配） */
const HISTORY_PAGE_SIZE = 100;

// ──────────────────────────────────────
// Events
// ──────────────────────────────────────

export interface RuntimeEventMap {
  'connection': ConnectionEvent;
  'sessions': SessionsEvent;
  'session': SessionEvent;
  'chat': ChatEvent;
  'conversation': ConversationEvent;
  'viewMode': ViewModeEvent;
  'stream': StreamEvent;
  'tool': ToolEvent;
  'approval': ApprovalEvent;
  'questions': QuestionsEvent;
  'clientToolCalls': ClientToolCallsEvent;
  'inspector': InspectorEvent;
  'tasks': TasksEvent;
  'error': RuntimeErrorEvent;
  'runStatus': RunStatusEvent;
  'modelRetry': ModelRetryEvent;
  'models': ModelsEvent;
  'sessionModel': SessionModelEvent;
}

export class RuntimeEvent<T = unknown> extends Event {
  readonly detail: T;
  constructor(type: string, detail: T) {
    super(type);
    this.detail = detail;
  }
}

export class ConnectionEvent extends RuntimeEvent<{ state: ConnectionState; agents: AgentSummary[] }> {}
export class SessionsEvent extends RuntimeEvent<{ sessions: SessionSummary[] }> {}

export class SessionEvent extends RuntimeEvent<{ session: SessionView | null }> {}
export class ChatEvent extends RuntimeEvent<{ conversation: ConversationItem[] }> {}
export class ConversationEvent extends RuntimeEvent<{ items: ConversationItem[] }> {}
export class ViewModeEvent extends RuntimeEvent<{ mode: ViewMode }> {}
export class StreamEvent extends RuntimeEvent<{ streaming: boolean; content: string }> {}
export class ToolEvent extends RuntimeEvent<{ tools: ToolRun[] }> {}
export class ApprovalEvent extends RuntimeEvent<{ approvals: PendingApproval[] }> {}
export class QuestionsEvent extends RuntimeEvent<{ questions: PendingQuestion[] }> {}
export class ClientToolCallsEvent extends RuntimeEvent<{ calls: ClientToolCallDto[] }> {}

/**
 * 终态优先挑选（单调规则唯一实现）：终态（succeeded/failed）不可逆，迟到的
 * pending 帧不回退终态；其余情况 incoming 覆盖。
 */
export function pickClientToolCall(
  existing: ClientToolCallDto | undefined,
  incoming: ClientToolCallDto,
): ClientToolCallDto {
  if (!existing) return incoming;
  if (existing.state !== 'pending' && incoming.state === 'pending') return existing;
  return incoming;
}

/**
 * clientToolCalls 合并（单调：终态优先，见 pickClientToolCall）。openSession 的
 * 拉取与 live 事件各有陈旧窗口——拉取可能缺「拉取后新到」的 call，live 列表可能
 * 缺「拉取前已推进终态」的更新；整表替换会让后写覆盖先写（并发写残片）。
 * 双 pending 时取 incoming：校准重取的 fetched 更新；同会话路径的 fetched 可能
 * 略旧，但 pending 载荷几乎相同，覆盖无害。上限与 live 入口同口径（尾部 200）。
 */
export function mergeClientToolCalls(
  live: ClientToolCallDto[],
  fetched: ClientToolCallDto[],
): ClientToolCallDto[] {
  const out = [...live];
  for (const c of fetched) {
    const idx = out.findIndex((x) => x.id === c.id);
    if (idx < 0) out.push(c);
    else out[idx] = pickClientToolCall(out[idx], c);
  }
  return out.length > 200 ? out.slice(-200) : out;
}
export class ClientStreamsEvent extends RuntimeEvent<{
  streams: ClientStreamChannelDto[];
  samples: Map<string, unknown[]>;
}> {}
export class InspectorEvent extends RuntimeEvent<{ inspector: InspectorState }> {}
export class TasksEvent extends RuntimeEvent<{ tasks: SessionTaskView[] }> {}
export class SchedulesEvent extends RuntimeEvent<{ schedules: SessionScheduleView[] }> {}
export class RuntimeErrorEvent extends RuntimeEvent<{ error: string }> {}
export class RunStatusEvent extends RuntimeEvent<{ status: RunStatus }> {}
/**
 * 模型调用重试状态（用户可见）
 *
 * `null` 表示当前不在重试中。非 null 时 UI 必须显示「第 N/M 次重试」。
 * 单独成一个事件而不复用 runStatus：重试期间 runStatus 仍是 waiting
 * （确实在等上游），重试是它的子状态，不能覆盖阶段语义。
 */
export class ModelRetryEvent extends RuntimeEvent<{ retry: ModelRetryInfo | null }> {}
export class ModelsEvent extends RuntimeEvent<{ catalog: ModelCatalog }> {}
export class SessionModelEvent extends RuntimeEvent<{ sessionModel: SessionModelView | null }> {}

// ──────────────────────────────────────
// State types
// ──────────────────────────────────────

export type RunStatus = 'idle' | 'sending' | 'waiting' | 'streaming' | 'tools' | 'aborted' | 'error';

export interface ToolRun {
  toolCallId: string;
  toolName: string;
  args?: unknown;
  status: 'running' | 'success' | 'error';
  startedAt: number;
  endedAt?: number;
  error?: string;
}

/** P3 overflow 症状告警（context.overflow.alert；红线 7 可见面） */
export interface OverflowAlertState {
  symptom: string;
  message: string;
  trigger?: string;
  timestamp: number;
}

export interface CompactStatus {
  active: boolean;
  reason?: 'proactive' | 'overflow' | 'manual';
  cached?: boolean;
  tokensBefore?: number;
  tokensAfter?: number;
  threshold?: number;
  durationMs?: number;
  error?: string;
  /** 当前阶段（P3）：summarize = 摘要请求已发出、等 provider 返回 */
  phase?: 'summarize';
  /** 进度起点（P3）：UI 用它显示「已等待 Ns」（无需后端心跳） */
  startedAt?: number;
  /** 摘要请求体量（P3）：JSON 字符数 */
  requestChars?: number;
  /** 摘要请求 token 估算（与会话顶栏同口径）；UI 显示此值 */
  requestTokens?: number;
  /** 本次摘要调用的单次预算（ms） */
  timeoutMs?: number;
}

/** 模型调用重试的当前状态（用户可见，非调试信息） */
export interface ModelRetryInfo {
  /** 第几次重试（从 1 起） */
  attempt: number;
  /** 该错误原因允许的最大重试次数 */
  maxAttempts: number;
  /** 错误原因（timeout / network / rate_limit / server …） */
  reason: string;
  /** 本次退避等待时长 */
  delayMs: number;
  /** 触发重试的错误摘要 */
  error: string;
  /** 进入该次重试的时刻（epoch ms）；UI 用它显示「已等待 Ns」 */
  since: number;
}

/**
 * 快照摄入（形状守卫 + 传输层去重，评审 F-2/F-4）：只接受 asOf 不回退的快照——
 * 迟到的旧帧不得把显示滚回旧值（REST/WS 双传输，顺序不保证）。这是去重不是新鲜度
 * 推理：值与来源都来自服务端快照，客户端只挡旧帧。
 *
 * @param prev - 现值（含 asOf）
 * @param next - 摄入候选（自由 JSON/事件载荷，形状未信）
 * @returns 采信后的快照（候选无效或更旧时保留现值）
 */
function ingestContextSize(
  prev: ContextSizeSnapshot | undefined,
  next: unknown,
): ContextSizeSnapshot | undefined {
  if (!isContextSizeSnapshot(next)) return prev;
  if (prev && next.asOf < prev.asOf) return prev;
  return next;
}

export interface InspectorState {
  /** provider 实测 prompt（usage/stale 单源；无实测不更新、不猜） */
  promptTokensActual?: number;
  /**
   * 当前上下文大小显示槽（纯镜像；唯一取数源 = 服务端 contextSize 快照，随会话持久化）。
   * web 顶栏「xxx / xxx」前段只从这里取；来源标注（实测 / 压缩后估算）跟 source 走（R3）。
   * 服务端写点（真实用量 usage / 压缩 compact-est）随事件与 REST 携带，客户端只抄不推断。
   * 不写 promptTokensActual（实测槽）：估算冒充实测会污染「上次实测」语义。
   */
  contextSize?: ContextSizeSnapshot;
  /** 请求视图估算（校准后，最近一次 assemble 口径；estimate 写入，压缩后清空待下轮重算） */
  viewTokensEst?: number;
  /** 视图估算来源：restore=重启恢复的旧快照（显示侧标「(旧)」防误读）；live=本轮实算 */
  viewTokensEstSource?: 'live' | 'restore';
  /** 全量原文估算（仅 Run 页签展示，不进主显示/决策） */
  rawTokens?: number;
  contextWindow?: number;
  truncatedFrom?: number;
  truncatedTo?: number;
  lastError?: string;
  lastToolError?: string;
  lastToolName?: string;
  lastBlockedReason?: string;
  /** 模型输出出口闸最近处置（'block（prompt_leak） 2/3' 等；非停止闸门，与 lastBlockedReason 分属不同机制） */
  lastModelOutputGated?: string;
  lastBudgetStatus?: string;
  /** planner / empty_response 重试的类型标签（'Empty response' | 'Planning-only'） */
  lastRetryLabel?: string;
  /** 模型调用重试标签（'Model retry 2/3 (timeout)'）；与 lastRetryLabel 分属不同重试机制 */
  lastModelRetryLabel?: string;
  /** 上下文压缩状态（context.compact.*） */
  compact?: CompactStatus;
  /** P3：最近一次 overflow 症状告警（罕见异常信号，出现即异常） */
  overflowAlert?: OverflowAlertState;
  /** System 装配快照（产品 L1–L7；context.layers.assembled / REST） */
  contextLayers?: ContextLayersSnapshot;
  /** Agent 数据面健康（产品 L1–L7 store 计数；REST） */
  contextHealth?: ContextLayerHealthDto;
  /** Run 观测投影（Observer 通道） */
  runObservatory?: RunObservatorySnapshotDto | null;
  /** Run messages 快照（REST；全文视后端配置） */
  runMessages?: RunMessagesSnapshotDto | null;
  /** LLM 实际输入快照 */
  runMessagesLlm?: RunMessagesSnapshotDto | null;
  /** Observer 配置诊断 */
  observerStatus?: ObserverStatusDto | null;
  /** 编辑重发效应回滚摘要（§5.4） */
  editResendEffects?: {
    restored: number;
    keptUserEdits: number;
    notReversed?: {
      reason: string;
      created?: string[];
      modified?: string[];
      deleted?: string[];
    };
    truncated?: boolean;
  };
}

export interface ChatState {
  sessionId?: string;
  agentId?: string;
  viewMode: ViewMode;
  conversation: ConversationItem[];
  streamingContent: string;
  runStatus: RunStatus;
  tools: ToolRun[];
  approvals: PendingApproval[];
  questions: PendingQuestion[];
  /** Client Tool 待完成调用（UI/设备） */
  clientToolCalls: ClientToolCallDto[];
  /** Host 流通道（§15.1） */
  clientStreams: ClientStreamChannelDto[];
  /** 各 stream 最近样本（UI 用，有上限） */
  clientStreamSamples: Map<string, unknown[]>;
  inspector: InspectorState;
  /**
   * 模型重试状态：非 null 时 UI 显示「第 N/M 次重试」
   *
   * 与 inspector 分开是刻意的——inspector 是开发者面板，普通用户看不到；
   * 而重试状态是用户必须知道的事（否则就是本次事故的「干等 52 分钟」）。
   */
  modelRetry: ModelRetryInfo | null;
  /** 会话任务（goal/step），UI 只读 */
  tasks: SessionTaskView[];
  /** 会话日程（timer/schedule），UI 只读 + 控制 */
  schedules: SessionScheduleView[];
}

// ──────────────────────────────────────
// Store
// ──────────────────────────────────────

interface SessionCacheEntry {
  items: ConversationItem[];
  /**
   * 是否由完整会话历史构建（cacheCurrentSession 保存的完整会话 = true）。
   * false/缺省：等待窗口里临时接事件的占位条目——不得替代服务端历史，
   * 否则切到运行中会话时会把整段历史替换成窗口内零散的运行时事件。
   */
  historySeeded?: boolean;
  viewMode: ViewMode;
  adapterState: AdapterSnapshot;
  inspector: InspectorState;
  /** 后台会话的 runStatus；切回时恢复，避免只从 items 推导丢掉 waiting */
  runStatus: RunStatus;
  /** 后台会话的重试状态；与 runStatus 同理，切回时必须恢复，否则角标会丢 */
  modelRetry: ModelRetryInfo | null;
  /** 显示层历史分页游标（backward；cursor=exclusive end） */
  historyCursor?: string;
  historyHasMore?: boolean;
}

export class OctopiRuntimeStore extends EventTarget {
  private readonly client: OctopiClient;
  private readonly conversationAdapter = new ConversationAdapter();
  private static readonly MAX_CACHE_SIZE = 20;
  private readonly conversationCache = new Map<string, SessionCacheEntry>();
  private pendingEditResendNotice?: SystemConversationItem;
  /** 显示层历史分页（只影响 UI；续聊仍走服务端完整 Discourse 装配） */
  private historyCursor: string | undefined;
  private historyHasMore = false;
  private historyLoading = false;
  /** openSession 并发令牌：最新一次发起胜出，迟到的旧打开不得覆盖当前会话 */
  private openToken = 0;
  /**
   * 打开窗口事件缓冲：切换/首次打开在途期间，目标会话的 WS 事件先落这里，
   * 快照提交后按快照边界重放（避免窗口内事件丢失或写进零散占位缓存）。
   */
  private opening: { sessionId: string; token: number; events: AgentEventEnvelope[] } | null = null;

  private connectionState: ConnectionState = 'idle';
  private agents: AgentSummary[] = [];
  private sessions: SessionSummary[] = [];
  /** 当前会话的精确订阅（WS 重建后清空重订） */
  private subscribedSessions = new Set<string>();
  /** agent 维度订阅（该 agent 全部会话事件；WS 重建后清空重订） */
  private subscribedAgents = new Set<string>();
  private currentSession: SessionView | null = null;
  private chat: ChatState = this.createEmptyChat();
  /**
   * 已被 closeCurrentSession 显式切走、但仍活跃（run 继续跑）的会话 id。
   *
   * M4：这些会话的后台事件必须落缓存，**不得**写进空态 chat。区分「close 后的空态」与
   * 「初始空态」——后者（从未打开会话）收到的订阅首帧仍进 live，避免破坏既有注入语义。
   */
  private detachedSessionIds = new Set<string>();
  private modelCatalog: ModelCatalog = { models: [], agents: [] };
  private sessionModel: SessionModelView | null = null;
  /** 本轮 run 是否仍活跃；用于忽略终态之后迟到的 state=running */
  private engineActive = false;
  /** 发送看门狗：半开连接/丢包时避免 UI 永久卡在 waiting */
  private sendWatchdog: ReturnType<typeof setTimeout> | null = null;
  /** Observer REST 写回代际：防会话切换串写 + entry/final 乱序覆盖 */
  private observerWriteSeq = {
    observatory: 0,
    workspaceMessages: 0,
    llmMessages: 0,
  };

  constructor(client: OctopiClient) {
    super();
    this.client = client;
    this.client.on({
      onConnectionState: (state: ConnectionState) => this.applyConnectionState(state),
      onWelcome: (agents: AgentSummary[]) => this.applyWelcome(agents),
      onAccepted: (sessionId: string | undefined, _messageId: string | undefined, delivery?: 'continued' | 'followup' | 'run') => this.applyAccepted(sessionId, delivery),
      onEvent: (sessionId: string | undefined, event: AgentEventEnvelope) => this.applyEvent(sessionId, event),
      onState: (sessionId: string | undefined, state: string) => this.applyExternalState(sessionId, state),
      onError: (error: Error) => {
        // 错误也是一种响应：清发送看门狗，避免已收到错误仍显示「发送超时」
        this.clearSendWatchdog();
        this.emitRuntimeError(error.message);
      },
    });
  }

  // ──────────────────────────────────
  // Public state
  // ──────────────────────────────────

  getState(): {
    connection: ConnectionState;
    agents: AgentSummary[];
    sessions: SessionSummary[];
    currentSession: SessionView | null;
    chat: ChatState;
    modelCatalog: ModelCatalog;
    sessionModel: SessionModelView | null;
  } {
    return {
      connection: this.connectionState,
      agents: this.agents,
      sessions: this.sessions,
      currentSession: this.currentSession,
      chat: this.chat,
      modelCatalog: this.modelCatalog,
      sessionModel: this.sessionModel,
    };
  }

  /** 当前会话任务列表 */
  getTasks(): SessionTaskView[] {
    return this.chat.tasks;
  }

  /** 当前会话日程列表 */
  getSchedules(): SessionScheduleView[] {
    return this.chat.schedules ?? [];
  }

  /** 控制日程并刷新列表 */
  async controlSchedule(
    scheduleId: string,
    action: 'cancel' | 'pause' | 'resume',
    reason?: string,
  ): Promise<void> {
    const sessionId = this.chat.sessionId;
    if (!sessionId) return;
    await this.client.controlSchedule(sessionId, scheduleId, action, reason);
    try {
      const schedules = await this.client.getSessionSchedules(sessionId);
      this.chat.schedules = schedules;
      this.dispatch('schedules', new SchedulesEvent('schedules', { schedules }));
    } catch {
      // 刷新失败不影响控制结果
    }
  }

  /** 当前会话待答问题（ask_user） */
  getQuestions(): PendingQuestion[] {
    return this.chat.questions;
  }

  /** 当前会话 pending 的 Client Tool 调用 */
  getClientToolCalls(): ClientToolCallDto[] {
    return this.chat.clientToolCalls;
  }

  /** 上报客户端能力 */
  async registerClientTools(input: {
    sessionId: string;
    clientInstanceId: string;
    platform?: string;
    principalId?: string;
    descriptors: ClientToolDescriptorDto[];
  }): Promise<{ toolNames: string[] }> {
    return this.client.registerClientTools(input);
  }

  /** 撤回本端能力 */
  async unregisterClientTools(sessionId: string, clientInstanceId: string): Promise<{ removedNames: string[] }> {
    return this.client.unregisterClientTools(sessionId, clientInstanceId);
  }

  /** 心跳续期（在线性） */
  async heartbeatClientTools(sessionId: string, clientInstanceId: string): Promise<{ alive: boolean }> {
    return this.client.heartbeatClientTools(sessionId, clientInstanceId);
  }

  // ── Client Streams（§15.1）──

  async openClientStream(input: {
    sessionId: string;
    clientInstanceId: string;
    direction: 'source' | 'sink';
    toolName?: string;
    sampleHint?: string;
    maxDurationMs?: number;
  }): Promise<ClientStreamChannelDto> {
    return this.client.openClientStream(input);
  }

  async writeClientStreamSamples(streamId: string, samples: unknown[]): Promise<void> {
    await this.client.writeClientStreamSamples(streamId, samples);
  }

  async closeClientStream(streamId: string, reason?: string): Promise<void> {
    await this.client.closeClientStream(streamId, reason);
  }

  getClientStreams(): ClientStreamChannelDto[] {
    return this.chat.clientStreams;
  }

  getClientStreamSamples(streamId: string): unknown[] {
    return this.chat.clientStreamSamples.get(streamId) ?? [];
  }

  /** UI/设备完成 call */
  async resolveClientToolCall(
    callId: string,
    outcome: ClientToolCallOutcomeDto,
    completedByPrincipalId?: string,
  ): Promise<void> {
    await this.client.resolveClientToolCall(callId, outcome, completedByPrincipalId);
    this.chat.clientToolCalls = this.chat.clientToolCalls.map((c) =>
      c.id === callId
        ? {
            ...c,
            state: outcome.status === 'ok' ? ('succeeded' as const) : ('failed' as const),
            outcome,
            completedByPrincipalId: completedByPrincipalId ?? c.completedByPrincipalId,
          }
        : c,
    );
    this.dispatch(
      'clientToolCalls',
      new ClientToolCallsEvent('clientToolCalls', { calls: this.chat.clientToolCalls }),
    );
  }

  /** 回答 ask_user 问题 */
  async answerQuestion(questionId: string, answer: string): Promise<void> {
    await this.client.answerQuestion(questionId, answer);
    // 本地先更新，事件到达时再对账
    this.chat.questions = this.chat.questions.map((q) =>
      q.id === questionId ? { ...q, status: 'answered' as const, answer } : q,
    );
    this.dispatch('questions', new QuestionsEvent('questions', { questions: this.chat.questions }));
  }

  /** 当前会话待审批（SEC-7） */
  getApprovals(): PendingApproval[] {
    return this.chat.approvals;
  }

  /** 审批决策（once / session / always） */
  async resolveApproval(
    approvalId: string,
    input: {
      action: 'approve' | 'reject';
      scope?: ApprovalScope;
      reason?: string;
      /** 确认人署名（ops P5；透传给 gateway 归因入审计） */
      approver?: string;
    },
  ): Promise<void> {
    await this.client.resolveApproval(approvalId, input);
    this.chat.approvals = this.chat.approvals.map((a) =>
      a.id === approvalId
        ? {
            ...a,
            status: input.action === 'approve' ? ('approved' as const) : ('rejected' as const),
            decisionScope: input.action === 'approve' ? (input.scope ?? 'once') : undefined,
            decisionReason: input.reason,
            decidedAt: Date.now(),
          }
        : a,
    );
    this.dispatch('approval', new ApprovalEvent('approval', { approvals: this.chat.approvals }));
  }

  /** 模型目录 */
  getModelCatalog(): ModelCatalog {
    return this.modelCatalog;
  }

  /** 当前会话模型选择 */
  getSessionModel(): SessionModelView | null {
    return this.sessionModel;
  }

  // ──────────────────────────────────
  // Actions
  // ──────────────────────────────────

  connect(): void {
    this.client.connect();
  }

  disconnect(): void {
    this.client.disconnect();
  }

  reconnect(baseUrl?: string, apiKey?: string): void {
    this.client.updateOptions({ baseUrl, apiKey });
    this.client.disconnect();
    this.client.connect();
  }

  async refreshAgents(): Promise<AgentSummary[]> {
    this.agents = await this.client.getAgents();
    this.dispatch('connection', new ConnectionEvent('connection', { state: this.connectionState, agents: this.agents }));
    // agent 列表变化后校准 agent 维度订阅
    this.syncSubscriptions();
    // 模型目录与 agent 列表同源刷新，UI 一次拿到默认模型映射
    try {
      this.modelCatalog = await this.client.getModels();
      this.dispatch('models', new ModelsEvent('models', { catalog: this.modelCatalog }));
    } catch {
      // 目录拉取失败不阻断 agent 刷新；UI 退回 agent.model 静态展示
    }
    return this.agents;
  }

  /**
   * 刷新当前会话的模型选择
   */
  async refreshSessionModel(): Promise<SessionModelView | null> {
    const sessionId = this.chat.sessionId;
    if (!sessionId) {
      this.sessionModel = null;
      this.dispatch('sessionModel', new SessionModelEvent('sessionModel', { sessionModel: null }));
      return null;
    }
    try {
      this.sessionModel = await this.client.getSessionModel(sessionId, this.chat.agentId);
    } catch {
      this.sessionModel = null;
    }
    this.dispatch('sessionModel', new SessionModelEvent('sessionModel', { sessionModel: this.sessionModel }));
    return this.sessionModel;
  }

  /**
   * 设置会话模型（null = 恢复 agent 默认）
   *
   * @param modelRef - `provider/model` 或 null
   */
  async setSessionModel(modelRef: string | null): Promise<SessionModelView | null> {
    const sessionId = this.chat.sessionId;
    if (!sessionId) throw new Error('No active session');
    this.sessionModel = await this.client.setSessionModel(sessionId, modelRef, this.chat.agentId);
    this.dispatch('sessionModel', new SessionModelEvent('sessionModel', { sessionModel: this.sessionModel }));
    return this.sessionModel;
  }

  /**
   * 手动结构压缩（不依赖 contextWindow）。
   * 返回类型从 OctopiClient 派生（唯一形状源）——手抄字段表会静默漂移（contextSize 即例）。
   */
  async compactSession(): Promise<Awaited<ReturnType<OctopiClient['compactSession']>>> {
    const sessionId = this.chat.sessionId;
    if (!sessionId) throw new Error('No active session');
    const r = await this.client.compactSession(sessionId, this.chat.agentId);
    // 会话守卫（评审 F1）：压缩可排队 run 锁 + 摘要 LLM（可达数十秒），返回时可能已切走——
    // 结果只写回发起会话的 inspector，绝不落进当前会话（否则清别人的 viewTokensEst、盖别人的 compact 块）。
    const live = this.chat.sessionId === sessionId;
    const cachedEntry = live ? undefined : this.conversationCache.get(sessionId);
    const prevInspector = live ? this.chat.inspector : cachedEntry?.inspector;
    if (!prevInspector) return r;
    // B2（2026-11-08 评审）：旧「视图估算」已知失效——与 auto 同款清空（writer=compact 语义）。
    // manual 压缩在 llmPrefix 下**也会**发 context.compact.end（reason:'manual'）：事件与 REST
    // 携带同一个服务端 contextSize，双路径任意顺序终值一致（评审 F6）。
    // 禁止把 r.tokensAfter 写进 viewTokensEst：该槽是校准后请求估算（pressure.estimatedTokens），
    // tokensAfter 是未校准报告尺，混写会搅乱两把尺（与 P0-C 口径守护同款理由）。
    let nextInspector: InspectorState | undefined;
    if (r.ok && r.compacted) {
      console.log(`[ctx] session=${sessionId} writer=compact field=viewTokensEst value=cleared`);
      // 显示槽纯镜像（服务端 contextSize，与持久化同源）+ asOf 去重（迟到旧帧不回退，F-2）
      const nextSize = ingestContextSize(prevInspector.contextSize, r.contextSize);
      nextInspector = {
        ...prevInspector,
        viewTokensEst: undefined,
        contextSize: nextSize,
        compact: {
          active: false,
          reason: 'manual',
          cached: false,
          tokensBefore: r.tokensBefore,
          tokensAfter: r.tokensAfter,
        },
      };
      if (nextSize && nextSize !== prevInspector.contextSize) {
        console.log(`[ctx] session=${sessionId} writer=compact field=contextSize value=${nextSize.tokens}`);
      }
    } else if (prevInspector.compact?.active) {
      // M1（评审 del-e1ee43ef）：active 无条件收敛——progress 已置 active，失败/无需压缩若只
      // 在 compacted 时清理会永久悬挂「摘要进行中」。viewTokensEst 不动（视图未变，旧估算仍有效）。
      nextInspector = {
        ...prevInspector,
        compact: {
          ...prevInspector.compact,
          active: false,
          ...(r.ok ? {} : { error: String((r as { error?: unknown }).error ?? 'compact failed') }),
        },
      };
    }
    if (nextInspector) {
      if (live) {
        this.chat.inspector = nextInspector;
        // 写入点即广播：REST 返回路径此前不 dispatch，UI 只能等引擎事件才刷新（静默写入）
        this.dispatch('inspector', new InspectorEvent('inspector', { inspector: nextInspector }));
      } else if (cachedEntry) {
        this.conversationCache.set(sessionId, { ...cachedEntry, inspector: nextInspector });
      }
    }
    return r;
  }

  /**
   * 将 REST 拉到的层快照写入 inspector（点选层加载 content 时用）
   *
   * @param snapshot - ContextLayersSnapshot
   */
  applyContextLayersSnapshot(snapshot: ContextLayersSnapshot): void {
    this.chat.inspector = { ...this.chat.inspector, contextLayers: snapshot };
    this.dispatch('inspector', new InspectorEvent('inspector', { inspector: this.chat.inspector }));
    void this.refreshContextHealth();
  }

  /**
   * 拉取当前 agent 的数据面健康并写入 inspector
   */
  private async refreshContextHealth(): Promise<void> {
    const agentId = this.chat.agentId || this.currentSession?.meta.agentId;
    if (!agentId) return;
    try {
      const health = await this.client.getAgentContextHealth(agentId);
      if (health) {
        this.chat.inspector = { ...this.chat.inspector, contextHealth: health };
        this.dispatch('inspector', new InspectorEvent('inspector', { inspector: this.chat.inspector }));
      }
    } catch {
      // health 失败不影响会话
    }
  }

  /**
   * 拉取 Run 观测投影并写入 inspector
   */
  private async refreshRunObservatory(): Promise<void> {
    const sessionId = this.chat.sessionId;
    if (!sessionId) return;
    const seq = this.beginObserverWrite('observatory');
    try {
      const { snapshot, observer } = await this.client.getSessionRunObservatory(sessionId);
      if (!this.commitObserverWrite('observatory', sessionId, seq)) return;
      this.chat.inspector = {
        ...this.chat.inspector,
        runObservatory: snapshot,
        observerStatus: observer ?? this.chat.inspector.observerStatus ?? null,
      };
      this.dispatch('inspector', new InspectorEvent('inspector', { inspector: this.chat.inspector }));
    } catch {
      // observer 失败不影响会话
    }
  }

  /**
   * 拉取 Run messages 快照并写入 inspector
   */
  private async refreshRunMessages(
    phase?: 'entry' | 'final' | 'llm',
    runId?: string,
    view?: 'workspace' | 'llm',
  ): Promise<void> {
    const sessionId = this.chat.sessionId;
    if (!sessionId) return;
    try {
      const snap = await this.client.getSessionRunMessages(sessionId, { phase, runId, view });
      // 会话已切换：丢弃
      if (this.chat.sessionId !== sessionId) return;
      const isLlm = view === 'llm' || phase === 'llm';
      if (!isLlm && snap) {
        // 同 run：final 优先，避免 entry 响应后到覆盖 final
        const existing = this.chat.inspector.runMessages;
        if (
          existing &&
          snap.runId &&
          existing.runId === snap.runId &&
          existing.phase === 'final' &&
          snap.phase === 'entry'
        ) {
          return;
        }
      }
      if (isLlm) {
        this.chat.inspector = {
          ...this.chat.inspector,
          runMessagesLlm: snap,
        };
      } else {
        this.chat.inspector = {
          ...this.chat.inspector,
          runMessages: snap,
        };
      }
      this.dispatch('inspector', new InspectorEvent('inspector', { inspector: this.chat.inspector }));
    } catch {
      // observer 失败不影响会话
    }
  }

  private beginObserverWrite(slot: keyof OctopiRuntimeStore['observerWriteSeq']): number {
    this.observerWriteSeq[slot] += 1;
    return this.observerWriteSeq[slot];
  }

  /** await 后写回前校验：会话已切换或已有更新请求则丢弃 */
  private commitObserverWrite(
    slot: keyof OctopiRuntimeStore['observerWriteSeq'],
    sessionId: string,
    seq: number,
  ): boolean {
    return this.chat.sessionId === sessionId && seq === this.observerWriteSeq[slot];
  }

  /**
   * UI 手动刷新 Run 观测（Run 页签）
   */
  async refreshRunObservatoryPublic(options?: {
    phase?: 'entry' | 'final' | 'llm';
  }): Promise<void> {
    await this.refreshRunObservatory();
    const runId = this.chat.inspector.runObservatory?.runId;
    const phase = options?.phase ?? 'final';
    if (phase === 'llm') {
      await this.refreshRunMessages('llm', runId, 'llm');
    } else {
      await this.refreshRunMessages(phase, runId, 'workspace');
      await this.refreshRunMessages('llm', runId, 'llm');
    }
  }

  async refreshSessions(agentId?: string): Promise<SessionSummary[]> {
    this.sessions = await this.client.listSessions(agentId);
    this.syncSubscriptions();
    this.dispatch('sessions', new SessionsEvent('sessions', { sessions: this.sessions }));
    return this.sessions;
  }

  /**
   * 事件订阅面：agent 维度（该 agent 全部会话事件）+ 当前会话精确订阅。
   *
   * 侧栏「运行中」标识 / 置顶 / 标题靠 WS 事件实时更新：agent 维度覆盖后台会话，
   * 无需逐会话批量订阅（旧绕法：运行中 + 最近 N + 当前，随列表膨胀；且订阅不能带
   * agentId，防连接身份漂移）。agentId 显式路由后绕法撤销（OP-WEB-1）。
   */
  private syncSubscriptions(): void {
    const agentIds = new Set<string>();
    for (const a of this.agents) {
      if (a.id) agentIds.add(a.id);
    }
    if (this.chat.agentId) agentIds.add(this.chat.agentId);
    for (const id of agentIds) {
      if (this.subscribedAgents.has(id)) continue;
      try {
        this.client.sendSubscribeAgent(id);
        this.subscribedAgents.add(id);
      } catch {
        // 未连接时登记失败；连接态恢复后 syncSubscriptions 重试
      }
    }
    const currentId = this.chat.sessionId;
    if (currentId && !this.subscribedSessions.has(currentId)) {
      // 当前会话精确订阅（连接身份 reply 路由依赖）；可能不在列表（按 agent 过滤的列表）
      this.subscribeSession(currentId, this.chat.agentId);
    }
  }

  /** 登记会话订阅（去重记账；失败下次 sync 重试） */
  private subscribeSession(sessionId: string, agentId?: string): void {
    try {
      this.client.sendSubscribe(sessionId, agentId);
      this.subscribedSessions.add(sessionId);
    } catch {
      // 未连接时登记失败；连接态恢复后 syncSubscriptions 重试
    }
  }

  /** 手动重命名会话标题 */
  async renameSession(sessionId: string, title: string): Promise<void> {
    const meta = await this.client.renameSession(sessionId, title);
    this.sessions = this.sessions.map((s) => (s.id === sessionId ? { ...s, ...meta } : s));
    if (this.currentSession?.meta?.id === sessionId) {
      this.currentSession = {
        ...this.currentSession,
        meta: { ...this.currentSession.meta, ...meta },
      };
    }
    this.dispatch('sessions', new SessionsEvent('sessions', { sessions: this.sessions }));
    this.dispatch('session', new SessionEvent('session', { session: this.currentSession }));
  }

  /** 置顶 / 取消置顶会话 */
  async setSessionPinned(sessionId: string, pinned: boolean): Promise<void> {
    const meta = await this.client.setSessionPinned(sessionId, pinned);
    this.sessions = this.sessions.map((s) => (s.id === sessionId ? { ...s, ...meta } : s));
    if (this.currentSession?.meta?.id === sessionId) {
      this.currentSession = {
        ...this.currentSession,
        meta: { ...this.currentSession.meta, ...meta },
      };
    }
    this.dispatch('sessions', new SessionsEvent('sessions', { sessions: this.sessions }));
    this.dispatch('session', new SessionEvent('session', { session: this.currentSession }));
  }

  /**
   * 删除会话：移出列表并丢弃其缓存；删的是当前会话时同步清空聊天态。
   * Run 在途由服务端拒绝（409），此处不重复判定。
   */
  async deleteSession(sessionId: string): Promise<void> {
    await this.client.deleteSession(sessionId);
    this.dropSessionLocal(sessionId);
  }

  /** 会话消失后的本地清理（本端删除与 session.removed 广播共用） */
  private dropSessionLocal(sessionId: string): void {
    this.conversationCache.delete(sessionId);
    this.subscribedSessions.delete(sessionId);
    this.detachedSessionIds.delete(sessionId);
    this.sessions = this.sessions.filter((s) => s.id !== sessionId);
    const wasCurrent = this.chat.sessionId === sessionId;
    if (wasCurrent) {
      this.resetChatState();
    }
    this.dispatch('sessions', new SessionsEvent('sessions', { sessions: this.sessions }));
    if (wasCurrent) {
      this.dispatchResetEvents();
    }
  }

  /**
   * 退回「未选中会话」态（切换 agent 等场景）：当前会话入缓存（在跑 run 继续、
   * 事件可回放），live chat 重置为空态。与 dropSessionLocal 的 wasCurrent 分支同语义，
   * 但**不删会话本身**、不清缓存条目——切回该会话时仍可恢复。
   */
  closeCurrentSession(): void {
    if (!this.chat.sessionId) return;
    // 记录切走的会话（M4）：其后台事件落缓存而非空态
    this.detachedSessionIds.add(this.chat.sessionId);
    this.cacheCurrentSession();
    this.resetChatState();
    this.dispatchResetEvents();
  }

  /**
   * live chat 退回空态（dropSessionLocal / closeCurrentSession 共用，S6：避免六行状态重置
   * 的两份拷贝在未来给 ChatState 加字段时漏一处）。缓存与订阅不动——在跑 run 继续、
   * 事件经 applyEvent 落缓存（M4），切回该会话时可恢复。
   */
  private resetChatState(): void {
    // 空态复位作废在途 open：旧请求续体不得把已关闭的会话重新提交回来
    this.openToken += 1;
    this.opening = null;
    this.currentSession = null;
    this.chat = this.createEmptyChat();
    this.conversationAdapter.reset();
    this.historyCursor = undefined;
    this.historyHasMore = false;
    this.engineActive = false;
  }

  /** 仅清除属于本令牌的打开缓冲（并发打开时不得误清新请求的缓冲） */
  private clearOpening(token: number): void {
    if (this.opening?.token === token) this.opening = null;
  }

  /** live chat 重置为空态的事件广播（dropSessionLocal / closeCurrentSession 共用） */
  private dispatchResetEvents(): void {
    this.dispatch('session', new SessionEvent('session', { session: null }));
    this.dispatch('chat', new ChatEvent('chat', { conversation: [] }));
    this.dispatch('conversation', new ConversationEvent('conversation', { items: [] }));
    this.dispatch('viewMode', new ViewModeEvent('viewMode', { mode: 'history' }));
    this.dispatch('tool', new ToolEvent('tool', { tools: [] }));
    this.dispatch('stream', new StreamEvent('stream', { streaming: false, content: '' }));
    this.dispatch('runStatus', new RunStatusEvent('runStatus', { status: 'idle' }));
    this.dispatch('approval', new ApprovalEvent('approval', { approvals: [] }));
    this.dispatch('questions', new QuestionsEvent('questions', { questions: [] }));
    this.dispatch(
      'clientToolCalls',
      new ClientToolCallsEvent('clientToolCalls', { calls: [] }),
    );
    this.dispatch('inspector', new InspectorEvent('inspector', { inspector: {} }));
    this.dispatch('tasks', new TasksEvent('tasks', { tasks: [] }));
    this.dispatch('schedules', new SchedulesEvent('schedules', { schedules: [] }));
  }

  /**
   * 会话级运行态记账（侧栏「运行中」标识）。
   * WS state 事件由 deriveSessionState 推导：running/tools=在途，idle/aborted/error=终态。
   */
  private applySessionRunningState(sessionId: string, state: string): void {
    const running = state === 'running' || state === 'tools';
    const idx = this.sessions.findIndex((s) => s.id === sessionId);
    if (idx < 0 || Boolean(this.sessions[idx].running) === running) return;
    this.sessions = this.sessions.map((s, i) => (i === idx ? { ...s, running } : s));
    this.dispatch('sessions', new SessionsEvent('sessions', { sessions: this.sessions }));
  }

  /** 应用 session.updated（标题 / 置顶等）到本地列表 */
  private applySessionMetaEvent(event: AgentEventEnvelope): void {
    const d = (event.data ?? {}) as {
      sessionId?: string;
      title?: string;
      titleSource?: 'snippet' | 'auto' | 'user';
      pinnedAt?: number | null;
      updatedAt?: number;
    };
    const sid = d.sessionId ?? event.sessionId;
    if (!sid) return;
    const patch = {
      ...(d.title !== undefined ? { title: d.title } : {}),
      ...(d.titleSource !== undefined ? { titleSource: d.titleSource } : {}),
      // null=取消置顶（键在场即覆盖；缺键不动）
      ...('pinnedAt' in d ? { pinnedAt: d.pinnedAt ?? undefined } : {}),
      ...(d.updatedAt !== undefined ? { updatedAt: d.updatedAt } : {}),
    };
    let changed = false;
    this.sessions = this.sessions.map((s) => {
      if (s.id !== sid) return s;
      changed = true;
      return { ...s, ...patch };
    });
    if (this.currentSession?.meta?.id === sid) {
      this.currentSession = {
        ...this.currentSession,
        meta: { ...this.currentSession.meta, ...patch },
      };
      changed = true;
    }
    if (changed) {
      this.dispatch('sessions', new SessionsEvent('sessions', { sessions: this.sessions }));
      this.dispatch('session', new SessionEvent('session', { session: this.currentSession }));
    }
  }

  /** 将当前会话的运行时状态写入缓存（切走时调用） */
  private cacheCurrentSession(): void {
    const sid = this.chat.sessionId;
    if (!sid) return;
    // 仅在 key 不存在且容量已满时淘汰，避免更新已有条目时误删其他会话
    if (!this.conversationCache.has(sid) && this.conversationCache.size >= OctopiRuntimeStore.MAX_CACHE_SIZE) {
      const oldest = this.conversationCache.keys().next().value;
      if (oldest) this.conversationCache.delete(oldest);
    }
    // editResendable 不进 cache：恢复时只认服务端 abortedTurn
    const items = this.chat.conversation.map((it) =>
      it.role === 'user' && (it as UserConversationItem).editResendable
        ? { ...it, editResendable: false }
        : it,
    );
    this.conversationCache.set(sid, {
      items,
      historySeeded: true,
      viewMode: this.chat.viewMode,
      adapterState: this.conversationAdapter.getState(),
      inspector: { ...this.chat.inspector },
      runStatus: this.chat.runStatus,
      modelRetry: this.chat.modelRetry,
      historyCursor: this.historyCursor,
      historyHasMore: this.historyHasMore,
    });
  }

  async openSession(sessionId: string): Promise<SessionView> {
    // 重新打开 = 不再是后台切走的会话（M4：其事件回到 live）
    this.detachedSessionIds.delete(sessionId);
    const isSameSession = this.chat.sessionId === sessionId;
    // 并发令牌：最新一次发起胜出，迟到的旧 open 不得覆盖当前会话/写回旧快照
    const token = ++this.openToken;
    if (!isSameSession) {
      // 切走：缓存当前会话；目标会话打开窗口内的事件先进缓冲（提交后按边界重放）
      this.cacheCurrentSession();
      this.opening = { sessionId, token, events: [] };
    }
    // 同会话重开：live 状态永远不比 cache 旧，不缓存也不 restore/reset

    /** 拉取会话面板数据（任务 / 日程 / 审批 / 问题 / Client Tool） */
    const fetchSessionPanels = async (agentId: string) => {
      let tasks: SessionTaskView[] = [];
      try {
        tasks = await this.client.getSessionTasks(sessionId);
      } catch {
        try {
          tasks = await this.client.getSessionTasks(sessionId, { agentId });
        } catch {
          tasks = [];
        }
      }
      let schedules: SessionScheduleView[] = [];
      try {
        schedules = await this.client.getSessionSchedules(sessionId);
      } catch {
        schedules = [];
      }
      const approvals = await this.client.listApprovals(sessionId);
      const questions = await this.client.listQuestions(sessionId);
      const clientToolCalls = await this.client.listClientToolCalls(sessionId);
      return { tasks, schedules, approvals, questions, clientToolCalls };
    };

    try {
      const view = await this.client.getSession(sessionId);
      if (token !== this.openToken) {
        this.clearOpening(token);
        return view;
      }
      // 精确订阅尽早登记：后续历史快照读取的是订阅生效后的服务端现场
      this.subscribeSession(sessionId, view.meta.agentId);

      // ── 同会话重开：live 为权威，刷新 tasks/approvals/questions/clientToolCalls ──
      if (isSameSession) {
        const { tasks, schedules, approvals, questions, clientToolCalls } =
          await fetchSessionPanels(view.meta.agentId);
        if (token !== this.openToken) {
          this.clearOpening(token);
          return view;
        }
        // 会话元数据与 chat 一起提交（原子）：此后再无可能让两者分属不同会话。
        // clientToolCalls 单调合并而非整表替换：await 窗口内 live 事件已写入的
        // call（含拉取后才终态的）不能被拉取快照覆盖回退
        this.currentSession = view;
        this.chat = {
          ...this.chat,
          tasks,
          schedules,
          approvals,
          questions,
          clientToolCalls: mergeClientToolCalls(this.chat.clientToolCalls, clientToolCalls),
        };
        this.dispatch('session', new SessionEvent('session', { session: this.currentSession }));
        this.dispatch('tasks', new TasksEvent('tasks', { tasks }));
        this.dispatch('schedules', new SchedulesEvent('schedules', { schedules }));
        this.dispatch('approval', new ApprovalEvent('approval', { approvals }));
        this.dispatch('questions', new QuestionsEvent('questions', { questions }));
        this.dispatch(
          'clientToolCalls',
          new ClientToolCallsEvent('clientToolCalls', { calls: this.chat.clientToolCalls }),
        );
        return view;
      }

      // ── 切换到其他会话：服务端历史为权威；live 快照补在途运行态；完整缓存补运行时条目 ──

      // 先取历史 + live 快照（含 snapshotAt 边界），再取面板快照：
      // 面板快照晚于消息快照边界，窗口内缓冲事件按序重放只会推演到同一终态，不回退面板
      let conversationItems: ConversationItem[] = [];
      let viewMode: ViewMode = 'history';
      let historyCursor: string | undefined;
      let historyHasMore = false;
      /** 在途 Run 盲窗快照（messages API 附带）；Run 不活跃缺省 */
      let pageLive: import('../../protocols/live-run-tracker.js').LiveRunOverlay | undefined;
      /** 快照边界（服务端时钟）：打开窗口只重放 timestamp ≥ snapshotAt 的事件 */
      let snapshotAt = 0;
      try {
        // 打开只取末尾一页；更早历史由向上滚动分页补齐（纯展示，不进 LLM 装配）
        const page = await this.client.getSessionMessages(sessionId, {
          limit: HISTORY_PAGE_SIZE,
          direction: 'backward',
        });
        conversationItems = ConversationAdapter.buildHistoryItems(page.messages, sessionId);
        historyCursor = page.nextCursor;
        historyHasMore = Boolean(page.hasMore);
        pageLive = page.live;
        snapshotAt = typeof page.snapshotAt === 'number' ? page.snapshotAt : 0;
      } catch {
        conversationItems = [];
      }
      if (token !== this.openToken) {
        this.clearOpening(token);
        return view;
      }

      const { tasks, schedules, approvals, questions, clientToolCalls } =
        await fetchSessionPanels(view.meta.agentId);
      if (token !== this.openToken) {
        this.clearOpening(token);
        return view;
      }

      // await 窗口内源会话事件仍走 live 路径（chat.sessionId 未变），
      // 替换 chat 前重新缓存，确保这些更新不被丢弃
      this.cacheCurrentSession();

      // 中止轮：用户气泡可编辑重发（唯一权威 = 服务端 abortedTurn；禁止 cache 残留）
      const abortedTurn = view.abortedTurn;
      const stripEditResendable = (items: ConversationItem[]): ConversationItem[] =>
        items.map((it) =>
          it.role === 'user' && (it as UserConversationItem).editResendable
            ? { ...it, editResendable: false }
            : it,
        );
      const markAbortedResendable = (items: ConversationItem[]): ConversationItem[] => {
        if (!abortedTurn || typeof abortedTurn.userMessageIndex !== 'number') return items;
        const idx = abortedTurn.userMessageIndex;
        return items.map((it) =>
          it.role === 'user' && it.sourceIndex === idx
            ? { ...it, editResendable: true }
            : it,
        );
      };
      conversationItems = markAbortedResendable(stripEditResendable(conversationItems));

      // 完整缓存（曾由真实会话历史构建）才可补充/替代历史；占位缓存（historySeeded=false）
      // 只有等待窗口里的零散事件——绝不整段替换服务端历史（以前会丢整段历史/时序错乱）
      const cached = this.conversationCache.get(sessionId);
      const cachedComplete = Boolean(
        cached && cached.historySeeded !== false && cached.items.length > 0,
      );
      let usedCacheItems = false;
      if (cachedComplete && cached) {
        // 运行时活性（running 工具 / 流式）比「条目数」更能代表真相：
        // 历史可能更长（含旧轮次已落盘消息），但缓存里的 running 工具尚未写入 store。
        // 若只比长度，会丢掉 running 状态，切回时被推导成 idle。
        const cacheHasRuntimeActivity =
          cached.items.some(
            (it) => it.role === 'tool' && (it as ToolConversationItem).status === 'running',
          ) || Boolean(cached.adapterState.streamingContent) || Boolean(cached.adapterState.currentAssistantId);

        if (cacheHasRuntimeActivity || cached.items.length > conversationItems.length) {
          // cache 只作运行时补充；editResendable 一律以服务端 abortedTurn 为准
          conversationItems = markAbortedResendable(stripEditResendable(cached.items));
          historyCursor = cached.historyCursor;
          historyHasMore = cached.historyHasMore ?? false;
          viewMode = cached.viewMode === 'history' ? 'hybrid' : cached.viewMode;
          usedCacheItems = true;
        } else if (cached.viewMode !== 'history') {
          viewMode = cached.viewMode;
        }
      }

      if (usedCacheItems && cached) {
        this.conversationAdapter.restoreState(cached.adapterState);
      } else {
        this.conversationAdapter.reset();
        // 占位缓存（窗口内零散事件）用完即删，避免污染后续打开
        if (cached && (cached.historySeeded === false || cached.items.length === 0)) {
          this.conversationCache.delete(sessionId);
        }
        // 服务端在途 Run 盲窗 overlay：已定形消息由增量落盘保证在盘（history 权威），
        // live 只补「未定形的流式正文 / 当前工具批次（running + 已结束未入转录）」；
        // 恢复 adapter 状态让 WS 事件无缝续接
        if (pageLive) {
          const overlay = applyLiveRunOverlay(sessionId, conversationItems, pageLive);
          conversationItems = overlay.items;
          this.conversationAdapter.restoreState(overlay.adapterState);
        }
      }

      // 兜底去重：同 toolCallId 只保留最后一条（历史与缓存可能各有一条）
      const seenToolIds = new Set<string>();
      conversationItems = conversationItems.filter((it) => {
        if (it.role !== 'tool') return true;
        const tcId = (it as ToolConversationItem).toolCallId;
        if (seenToolIds.has(tcId)) return false;
        seenToolIds.add(tcId);
        return true;
      });

      const tools = this.deriveTools(conversationItems);
      const hasRunningTool = tools.some(t => t.status === 'running');
      const streamingContent = usedCacheItems
        ? (cached?.adapterState.streamingContent ?? '')
        : (pageLive?.streamingContent ?? '');
      // 优先用缓存里的 runStatus（含 waiting：工具结束后下一轮 LLM 尚未吐 token）。
      // 仅从 items 推导会把 waiting 丢成 idle。无本端缓存时用服务端 live 快照。
      const cachedStatus = usedCacheItems ? cached?.runStatus : pageLive?.status;
      const isActiveStatus =
        cachedStatus === 'tools' || cachedStatus === 'streaming' || cachedStatus === 'waiting' || cachedStatus === 'sending';
      const derivedRunStatus: RunStatus = hasRunningTool
        ? 'tools'
        : streamingContent
          ? 'streaming'
          : isActiveStatus
            ? cachedStatus!
            : 'idle';
      // 切回后必须恢复 engineActive，否则迟到的 running/tools 状态会被忽略
      const nextEngineActive =
        derivedRunStatus === 'tools' || derivedRunStatus === 'streaming' || derivedRunStatus === 'waiting' || derivedRunStatus === 'sending';

      // 重试状态与 runStatus 同理：只在缓存仍活跃时恢复，
      // 否则「上次切走时正在重试、回来时 run 早已结束」会留下僵尸角标。
      const restoredModelRetry = usedCacheItems && nextEngineActive ? (cached?.modelRetry ?? null) : null;

      // 「活动会话」的两个投影（currentSession / chat）必须一起提交：
      // 此前 currentSession 在 getSession 之后就被赋值，若后续任一 await 抛错，
      // 会留下 currentSession=新会话、chat=旧会话的双真源，UI 与 rename/pin 补丁各认一个。
      this.currentSession = view;
      this.engineActive = nextEngineActive;
      this.chat = {
        sessionId,
        agentId: view.meta.agentId,
        viewMode,
        conversation: conversationItems,
        streamingContent,
        runStatus: derivedRunStatus,
        tools,
        approvals,
        questions,
        clientToolCalls,
        clientStreams: [],
        clientStreamSamples: new Map(),
        inspector: {
          // 持久化的最近一次真值作底（重启/冷打开恢复显示）；运行时缓存（更新）优先
          ...(typeof view.promptTokensActual === 'number' ? { promptTokensActual: view.promptTokensActual } : {}),
          ...(typeof view.viewTokensEst === 'number' ? { viewTokensEst: view.viewTokensEst, viewTokensEstSource: 'restore' as const } : {}),
          ...(typeof view.rawTokens === 'number' ? { rawTokens: view.rawTokens } : {}),
          ...(typeof view.contextWindow === 'number' ? { contextWindow: view.contextWindow } : {}),
          ...(cached?.inspector ?? {}),
          // contextSize 按 asOf 取新（评审 F-3）：持久化底与运行时缓存各可能持更新值，
          // 缓存不必然更新——谁新听谁的（冷恢复不回退压缩前读数，F8）
          contextSize: ingestContextSize(
            ingestContextSize(undefined, view.contextSize),
            cached?.inspector?.contextSize,
          ),
        },
        modelRetry: restoredModelRetry,
        tasks,
        schedules,
      };
      this.historyCursor = historyCursor;
      this.historyHasMore = historyHasMore;

      // 快照已提交：重放打开窗口内未被快照覆盖的缓冲事件。
      // 历史快照已覆盖 timestamp < snapshotAt 的事件；完整缓存基线停在打开开始时刻，
      // 打开开始后的缓冲事件全部未应用 → 全部重放（不设下界）。
      const buffered = this.opening?.token === token ? this.opening.events : [];
      if (this.opening?.token === token) this.opening = null;
      const replayFrom = usedCacheItems ? Number.NEGATIVE_INFINITY : snapshotAt;
      for (const ev of buffered) {
        if (typeof ev.timestamp === 'number' && ev.timestamp < replayFrom) continue;
        this.applyEvent(sessionId, ev);
      }

      // 打开会话时拉取最近一次 System 装配快照 + Agent 数据面健康
      // Observer REST 写回前必须确认 chat.sessionId 仍是本次 open 的目标
      const openWriteSeq = this.beginObserverWrite('observatory');
      try {
        const layers = await this.client.getSessionContextLayers(sessionId);
        const agentIdForHealth = view.meta.agentId;
        const health = agentIdForHealth
          ? await this.client.getAgentContextHealth(agentIdForHealth).catch(() => null)
          : null;
        const patch: Partial<InspectorState> = {};
        if (layers) {
          patch.contextLayers = layers;
        }
        if (health) {
          patch.contextHealth = health;
        }
        // Observer 通道：打开会话时拉最近 Run 现场
        try {
          const runObs = await this.client.getSessionRunObservatory(sessionId);
          patch.runObservatory = runObs.snapshot;
          patch.observerStatus = runObs.observer ?? null;
          if (runObs.snapshot?.runId) {
            const runMsgs = await this.client.getSessionRunMessages(sessionId, {
              phase: 'final',
              runId: runObs.snapshot.runId,
            });
            patch.runMessages = runMsgs;
            const llmMsgs = await this.client.getSessionRunMessages(sessionId, {
              view: 'llm',
              runId: runObs.snapshot.runId,
            });
            patch.runMessagesLlm = llmMsgs;
          } else {
            const runMsgs = await this.client.getSessionRunMessages(sessionId, { phase: 'final' });
            patch.runMessages = runMsgs;
            const llmMsgs = await this.client.getSessionRunMessages(sessionId, { view: 'llm' });
            patch.runMessagesLlm = llmMsgs;
          }
        } catch {
          // Observer REST 不可用不阻塞会话打开
        }
        // await 期间用户已切会话或已有更新的 open/refresh：丢弃本 patch
        if (
          token === this.openToken &&
          this.chat.sessionId === sessionId &&
          openWriteSeq === this.observerWriteSeq.observatory
        ) {
          if (Object.keys(patch).length > 0) {
            this.chat.inspector = { ...this.chat.inspector, ...patch };
          }
        }
      } catch {
        // 快照端点不可用不阻塞会话打开
      }

      this.dispatch('session', new SessionEvent('session', { session: this.currentSession }));
      this.dispatch('chat', new ChatEvent('chat', { conversation: this.chat.conversation }));
      this.dispatch('conversation', new ConversationEvent('conversation', { items: this.chat.conversation }));
      this.dispatch('viewMode', new ViewModeEvent('viewMode', { mode: this.chat.viewMode }));
      this.dispatch('tool', new ToolEvent('tool', { tools: this.chat.tools }));
      this.dispatch(
        'stream',
        new StreamEvent('stream', {
          streaming: this.chat.runStatus === 'streaming',
          content: this.chat.streamingContent,
        }),
      );
      this.dispatch('runStatus', new RunStatusEvent('runStatus', { status: this.chat.runStatus }));
      this.dispatch('approval', new ApprovalEvent('approval', { approvals: this.chat.approvals }));
      this.dispatch('questions', new QuestionsEvent('questions', { questions: this.chat.questions }));
      this.dispatch(
        'clientToolCalls',
        new ClientToolCallsEvent('clientToolCalls', { calls: this.chat.clientToolCalls }),
      );
      this.dispatch('inspector', new InspectorEvent('inspector', { inspector: this.chat.inspector }));
      this.dispatch('tasks', new TasksEvent('tasks', { tasks: this.chat.tasks }));
      this.dispatch('schedules', new SchedulesEvent('schedules', { schedules: this.chat.schedules ?? [] }));
      void this.refreshSessionModel();

      return view;
    } catch (err) {
      this.clearOpening(token);
      throw err;
    }
  }
  /**
   * 从历史会话切前缀建分支，并打开新会话。
   * `beforeIndex` = session.messages 绝对下标；新会话含 `[0, beforeIndex)`。
   */
  async branchSession(parentSessionId: string, beforeIndex: number): Promise<SessionSummary> {
    this.cacheCurrentSession();
    const session = await this.client.branchSession(parentSessionId, { beforeIndex });
    await this.openSession(session.id);
    await this.refreshSessions();
    return session;
  }

  /**
   * 编辑重发（同会话，不建分支）：
   * 截断 userMessageIndex 起（含被中止的用户输入与残片），再发送编辑后的文本。
   * `userMessageIndex` 可省略（自动取 abortedTurn）。
   */
  async editAndResend(userMessageIndex: number | undefined, content: string): Promise<void> {
    if (!this.chat.sessionId) {
      throw new Error('No active session');
    }
    const sessionId = this.chat.sessionId;
    let idx = userMessageIndex;
    if (idx == null) {
      const view = await this.client.getSession(sessionId);
      idx = view.abortedTurn?.userMessageIndex;
    }
    if (idx == null) {
      throw new Error('没有可编辑重发的中止轮');
    }
    const truncatedResult = await this.client.truncateMessagesFrom(sessionId, idx);
    // L3 效应回滚可见性（§5.4）：人看得到，模型看不到
    const fx = truncatedResult.fileEffects;
    if (fx) {
      const restored = fx.discarded?.length ?? 0;
      const kept = fx.keptUserEdits?.length ?? 0;
      const notRev = fx.notReversed;
      const notRevCount = notRev
        ? (notRev.created?.length ?? 0) + (notRev.modified?.length ?? 0) + (notRev.deleted?.length ?? 0)
        : 0;
      const parts: string[] = [`已回滚 ${restored}`];
      if (kept) parts.push(`保留用户改动 ${kept}`);
      if (notRevCount || notRev) parts.push(`未回滚 ${notRevCount || 'shell 等效应'}`);
      if (fx.truncated) parts.push('（undo 截断）');
      const notice: SystemConversationItem = {
        id: `edit-resend-fx-${Date.now()}`,
        role: 'system',
        kind: fx.truncated || notRev ? 'warning' : 'info',
        message: `编辑重发：${parts.join(' · ')}`,
        createdAt: Date.now(),
        sessionId,
        source: 'runtime',
      };
      // 稍后与 history 重建合并：先记在 inspector，重建后追加
      this.chat.inspector = {
        ...this.chat.inspector,
        editResendEffects: {
          restored,
          keptUserEdits: kept,
          notReversed: notRev,
          truncated: Boolean(fx.truncated),
        },
      };
      this.dispatch('inspector', new InspectorEvent('inspector', { inspector: this.chat.inspector }));
      // 条带通知（不进 LLM 历史）
      // 条带通知随后续 history 重建前展示；也写入 inspector 供检视
      this.pendingEditResendNotice = notice;
    }

    // 同会话 openSession 不会重建 conversation（live 权威）；这里必须从 store 重载
    // 并丢掉缓存里的中止残片，否则旧 tool/user 条目会被 cache 盖回来
    this.conversationCache.delete(sessionId);
    this.conversationAdapter.reset();
    let items: ConversationItem[] = [];
    try {
      // 逐页拉全量（单页上限 200），避免长会话只重建前 100 条
      const all: Array<{ role: string; content: unknown; timestamp: number; index?: number }> = [];
      let cursor: string | undefined;
      for (let page = 0; page < 20; page++) {
        const chunk = await this.client.getSessionMessages(sessionId, { limit: 200, cursor });
        all.push(...(chunk.messages ?? []));
        if (!chunk.nextCursor) break;
        cursor = chunk.nextCursor;
      }
      items = ConversationAdapter.buildHistoryItems(all as never, sessionId);
    } catch {
      items = [];
    }
    if (this.pendingEditResendNotice) {
      items = [...items, this.pendingEditResendNotice];
      this.pendingEditResendNotice = undefined;
    }
    this.chat.conversation = items;
    this.chat.tools = this.deriveTools(items);
    this.chat.streamingContent = '';
    this.dispatch('conversation', new ConversationEvent('conversation', { items: this.chat.conversation }));
    this.chat.runStatus = 'idle';
    this.chat.tasks = [];
    this.chat.schedules = [];
    this.engineActive = false;
    this.dispatch('chat', new ChatEvent('chat', { conversation: items }));
    this.dispatch('conversation', new ConversationEvent('conversation', { items }));
    this.dispatch('tool', new ToolEvent('tool', { tools: this.chat.tools }));
    this.dispatch('stream', new StreamEvent('stream', { streaming: false, content: '' }));
    this.dispatch('runStatus', new RunStatusEvent('runStatus', { status: 'idle' }));

    await this.sendMessage(content);
  }

  async createSession(agentId: string, options?: { sessionId?: string; metadata?: Record<string, unknown>; model?: string }): Promise<SessionSummary> {
    // 新建会话 = 最新意图：作废在途 openSession，避免旧请求迟到覆盖新会话
    this.openToken += 1;
    this.opening = null;
    // 离开当前会话前先缓存，避免丢掉进行中的工具/流式状态
    this.cacheCurrentSession();

    // 若调用方指定了 sessionId，预建空缓存条目使 await 窗口内事件可写入
    // （占位条目 historySeeded=false：不得在后续 openSession 里替代服务端历史）
    const knownId = options?.sessionId;
    if (knownId && !this.conversationCache.has(knownId)) {
      this.conversationCache.set(knownId, {
        items: [],
        historySeeded: false,
        viewMode: 'history',
        adapterState: { toolIndex: {}, streamingContent: '' },
        inspector: {},
        runStatus: 'idle',
        modelRetry: null,
      });
    }

    const session = await this.client.createSession({ agentId, ...options });

    // 三个列表先取到局部变量：新建会话已落服务端，若在 chat 字面量里 await 后抛错，
    // 会留下 currentSession=新会话、chat=旧会话的双真源。全部取完再一次性提交。
    const approvals = await this.client.listApprovals(session.id);
    const questions = await this.client.listQuestions(session.id);
    const clientToolCalls = await this.client.listClientToolCalls(session.id);

    this.conversationAdapter.reset();
    this.currentSession = {
      meta: session,
      messageCount: 0,
      stepCount: 0,
    };
    this.chat = {
      sessionId: session.id,
      agentId: session.agentId,
      viewMode: 'runtime',
      conversation: [],
      streamingContent: '',
      runStatus: 'idle',
      tools: [],
      approvals,
      questions,
      clientToolCalls,
      clientStreams: [],
      clientStreamSamples: new Map(),
      inspector: {},
      modelRetry: null,
      tasks: [],
      schedules: [],
    };
    this.historyCursor = undefined;
    this.historyHasMore = false;

    this.subscribeSession(session.id, session.agentId);
    await this.refreshSessions();
    void this.refreshSessionModel();

    this.dispatch('session', new SessionEvent('session', { session: this.currentSession }));
    this.dispatch('chat', new ChatEvent('chat', { conversation: this.chat.conversation }));
    this.dispatch('conversation', new ConversationEvent('conversation', { items: this.chat.conversation }));
    this.dispatch('viewMode', new ViewModeEvent('viewMode', { mode: this.chat.viewMode }));
    this.dispatch('tool', new ToolEvent('tool', { tools: this.chat.tools }));
    this.dispatch('stream', new StreamEvent('stream', { streaming: false, content: '' }));
    this.dispatch('runStatus', new RunStatusEvent('runStatus', { status: 'idle' }));
    this.dispatch('approval', new ApprovalEvent('approval', { approvals: this.chat.approvals }));
    this.dispatch('questions', new QuestionsEvent('questions', { questions: this.chat.questions }));
    this.dispatch(
      'clientToolCalls',
      new ClientToolCallsEvent('clientToolCalls', { calls: this.chat.clientToolCalls }),
    );
    this.dispatch('inspector', new InspectorEvent('inspector', { inspector: this.chat.inspector }));
    this.dispatch('tasks', new TasksEvent('tasks', { tasks: this.chat.tasks }));
    this.dispatch('schedules', new SchedulesEvent('schedules', { schedules: this.chat.schedules ?? [] }));

    return session;
  }

  /** 显示层是否还有更早历史可向上加载 */
  hasMoreHistory(): boolean {
    return this.historyHasMore;
  }

  /**
   * 向上滚动加载更早一页历史并 prepend 到对话列表。
   * 纯展示逻辑：续聊仍由服务端按完整 Discourse 装配，不依赖 UI 已加载范围。
   */
  async loadMoreHistory(): Promise<{ loaded: number; hasMore: boolean }> {
    const sessionId = this.chat.sessionId;
    if (!sessionId || this.historyLoading) {
      return { loaded: 0, hasMore: this.historyHasMore };
    }
    if (!this.historyHasMore || !this.historyCursor) {
      return { loaded: 0, hasMore: false };
    }
    this.historyLoading = true;
    try {
      let cursor: string | undefined = this.historyCursor;
      let hasMore: boolean = this.historyHasMore;
      const olderItems: ConversationItem[] = [];
      // 某页可能全是被过滤的 system/grounding：继续往前直到拼出可见条目或耗尽
      for (let guard = 0; guard < 5 && hasMore && cursor; guard++) {
        const page = await this.client.getSessionMessages(sessionId, {
          limit: HISTORY_PAGE_SIZE,
          direction: 'backward',
          cursor,
        });
        const items = ConversationAdapter.buildHistoryItems(page.messages, sessionId);
        if (items.length > 0) {
          olderItems.unshift(...items);
        }
        cursor = page.nextCursor;
        hasMore = Boolean(page.hasMore);
        if (items.length > 0) break;
      }
      this.historyCursor = cursor;
      this.historyHasMore = hasMore;
      if (olderItems.length > 0) {
        this.chat.conversation = [...olderItems, ...this.chat.conversation];
        this.dispatch('chat', new ChatEvent('chat', { conversation: this.chat.conversation }));
        this.dispatch('conversation', new ConversationEvent('conversation', { items: this.chat.conversation }));
      }
      return { loaded: olderItems.length, hasMore: this.historyHasMore };
    } finally {
      this.historyLoading = false;
    }
  }

  /**
   * 向上加载历史直到指定 sourceIndex 的用户消息入列（turn 定位轨跳转用）。
   * 并发安全：loadMoreHistory 自带在途互斥，0 条但仍有历史时短等重试，不空转。
   * 会话切换即作废（bail）：防止为旧会话的下标把新会话的历史翻穿。
   * 本方法只加载内容、不写视口：视口写入由 webui 的视口写权威协议
   * （viewport-authority.ts）统一仲裁——跳转调用方持有权威期间，prepend 不做
   * 回顶补偿，最终定位以调用方实测 scrollTo 为准。
   *
   * @param sourceIndex session.messages 绝对下标（UserConversationItem.sourceIndex）
   * @returns 目标用户消息是否已入列（false = 历史耗尽 / 会话已切换仍不存在）
   */
  async ensureUserMessageLoaded(sourceIndex: number): Promise<boolean> {
    const sessionId = this.chat.sessionId;
    if (!sessionId) return false;
    const sameSession = (): boolean => this.chat.sessionId === sessionId;
    const found = (): boolean =>
      this.chat.conversation.some(
        (it) => it.role === 'user' && (it as UserConversationItem).sourceIndex === sourceIndex,
      );
    // 上限护栏：1000 页 = 10 万条消息，远超任何真实会话；耗尽即如实返回 false
    for (let attempt = 0; attempt < 1000 && !found(); attempt++) {
      if (!sameSession() || !this.historyHasMore) break;
      const r = await this.loadMoreHistory();
      if (!sameSession()) break;
      if (!r.hasMore) break;
      if (r.loaded === 0) {
        // 0 条但仍有历史：并发加载在途或整页被过滤——短等后重试
        await new Promise((resolve) => setTimeout(resolve, 50));
      }
    }
    return sameSession() && found();
  }

  async sendMessage(content: string, options?: { model?: string; thinkingLevel?: import('@octopi-agent/core/types/thinking-level.js').ThinkingLevel; attachmentIds?: string[] }): Promise<void> {
    if (!this.chat.sessionId || !this.chat.agentId) {
      throw new Error('No active session');
    }

    const interjecting = this.engineActive || ['waiting', 'streaming', 'tools'].includes(this.chat.runStatus);
    // 新一轮开始：清掉历史气泡上的编辑重发入口
    this.clearEditResendableFlags();

    this.chat.conversation = this.conversationAdapter.injectUserMessage(content, this.chat.sessionId, this.chat.conversation);

    this.setViewMode(this.chat.viewMode === 'history' ? 'hybrid' : 'runtime');

    if (!interjecting) {
      this.engineActive = true;
      this.setRunStatus('sending');
      this.chat.streamingContent = '';
    }

    this.dispatch('chat', new ChatEvent('chat', { conversation: this.chat.conversation }));
    this.dispatch('conversation', new ConversationEvent('conversation', { items: this.chat.conversation }));
    this.dispatch('stream', new StreamEvent('stream', { streaming: false, content: '' }));

    // 消息级模型：显式传入 > 会话选择 > 不覆盖（agent 默认）
    const runModel = options?.model
      ?? (typeof this.sessionModel?.modelId === 'string' ? this.sessionModel.modelId : undefined);
    try {
      this.client.sendChat(this.chat.sessionId, this.chat.agentId, content, {
        ...(runModel ? { model: runModel } : {}),
        ...(options?.thinkingLevel ? { thinkingLevel: options.thinkingLevel } : {}),
        ...(options?.attachmentIds?.length ? { attachmentIds: options.attachmentIds } : {}),
      });
    } catch (err) {
      // 发送失败（未连接等）：立刻退出 waiting，避免 UI 卡死无法再发
      this.engineActive = false;
      this.clearSendWatchdog();
      this.setRunStatus('error');
      throw err instanceof Error ? err : new Error(String(err));
    }
    if (!interjecting) {
      this.setRunStatus('waiting');
      this.armSendWatchdog();
    }
  }

  abort(): void {
    if (!this.chat.sessionId) return;
    const wasActive =
      this.chat.runStatus === 'sending' ||
      this.chat.runStatus === 'waiting' ||
      this.chat.runStatus === 'streaming' ||
      this.chat.runStatus === 'tools';
    try {
      this.client.sendAbort(this.chat.sessionId);
    } catch {
      // 未连接时本地也要退出运行态，否则 UI 会一直卡 waiting
    }
    this.clearSendWatchdog();
    this.engineActive = false;
    this.setRunStatus('aborted');
    // 仅在真有进行中 run 被掐断时开放编辑重发；已完成轮不标记
    if (wasActive) {
      this.markLastUserEditResendable();
    }
  }

  /** 中止后：最近一条用户气泡开放「编辑重发」 */
  private markLastUserEditResendable(): void {
    const items = this.chat.conversation;
    for (let i = items.length - 1; i >= 0; i--) {
      const it = items[i];
      if (it.role === 'user') {
        this.chat.conversation = items.map((x, j) =>
          j === i ? { ...x, editResendable: true } : x,
        ) as typeof items;
        this.dispatch('conversation', new ConversationEvent('conversation', { items: this.chat.conversation }));
        this.dispatch('chat', new ChatEvent('chat', { conversation: this.chat.conversation }));
        return;
      }
    }
  }

  /** 正常收尾 / 新一轮：关掉所有编辑重发入口 */
  private clearEditResendableFlags(): void {
    if (!this.chat.conversation.some((it) => it.role === 'user' && (it as UserConversationItem).editResendable)) {
      return;
    }
    this.chat.conversation = this.chat.conversation.map((it) =>
      it.role === 'user' && (it as UserConversationItem).editResendable
        ? { ...it, editResendable: false }
        : it,
    ) as typeof this.chat.conversation;
    this.dispatch('conversation', new ConversationEvent('conversation', { items: this.chat.conversation }));
    this.dispatch('chat', new ChatEvent('chat', { conversation: this.chat.conversation }));
  }

  /** 发送后若长时间无 Gateway 确认/事件，判定连接半开或消息丢失 */
  private armSendWatchdog(timeoutMs = 10_000): void {
    this.clearSendWatchdog();
    const sessionId = this.chat.sessionId;
    this.sendWatchdog = setTimeout(() => {
      this.sendWatchdog = null;
      if (!sessionId || this.chat.sessionId !== sessionId) return;
      if (this.chat.runStatus !== 'waiting' && this.chat.runStatus !== 'sending') return;
      this.engineActive = false;
      this.setRunStatus('error');
      this.emitRuntimeError('发送超时：未收到 Gateway 响应。连接可能已断开，请重试。');
    }, timeoutMs);
  }

  private clearSendWatchdog(): void {
    if (this.sendWatchdog) {
      clearTimeout(this.sendWatchdog);
      this.sendWatchdog = null;
    }
  }

  // ──────────────────────────────────
  // Event mapping
  // ──────────────────────────────────

  private applyConnectionState(state: ConnectionState): void {
    this.connectionState = state;
    this.dispatch('connection', new ConnectionEvent('connection', { state, agents: this.agents }));
    if (state !== 'connected') {
      // WS 重建后服务端订阅不保留；记账清空，恢复连接时全量重订
      this.subscribedSessions.clear();
      this.subscribedAgents.clear();
      return;
    }
    // 重连后必须重新订阅（当前会话 + agent 维度），否则服务端事件无法送达
    this.syncSubscriptions();
    // 断线窗口内的事件会丢：以 REST 投影复核列表（running 等），
    // 状态归 store 自持，不依赖宿主 UI 的刷新时机
    void this.refreshSessions().catch(() => {
      // 复核失败不阻塞连接恢复；下次刷新/操作自然纠偏
    });
  }

  private applyWelcome(agents: AgentSummary[]): void {
    this.agents = agents;
    this.dispatch('connection', new ConnectionEvent('connection', { state: this.connectionState, agents: this.agents }));
    // agent 列表此刻才已知：补发 agent 维度订阅（连接态 sync 时可能尚未拿到 welcome）
    this.syncSubscriptions();
  }

  private applyAccepted(sessionId?: string, delivery?: 'continued' | 'followup' | 'run'): void {
    // 后台会话的 accepted 不更新 UI（M4）：有活动会话时非当前会话忽略；空态时仅对已切走的
    // 会话忽略（初始空态保持既有语义）
    if (sessionId && sessionId !== this.chat.sessionId) {
      if (this.chat.sessionId || this.detachedSessionIds.has(sessionId)) return;
    }
    this.clearSendWatchdog();
    this.engineActive = true;
    if (delivery === 'continued' || delivery === 'followup') {
      if (this.chat.runStatus === 'sending' || this.chat.runStatus === 'idle') {
        this.setRunStatus('waiting');
      }
    } else {
      this.setRunStatus('waiting');
    }
  }

  private applyExternalState(sessionId: string | undefined, state: string): void {
    if (!this.chat) return;
    // 会话级运行态是全列表信号（侧栏标识），任何会话的状态都记账
    if (sessionId) this.applySessionRunningState(sessionId, state);
    // 后台会话不改对话态（M4）：有活动会话时非当前会话忽略；空态时仅对已切走的会话忽略
    //（否则切走会话的 aborted/error 会把空态 runStatus 打成 error/aborted）
    if (sessionId && sessionId !== this.chat.sessionId) {
      if (this.chat.sessionId || this.detachedSessionIds.has(sessionId)) return;
    }
    switch (state) {
      case 'running':
        // 终态后迟到的 running 不得把 idle 打回 streaming
        if (this.engineActive) this.setRunStatus('streaming');
        break;
      case 'tools':
        if (this.engineActive) this.setRunStatus('tools');
        break;
      case 'idle':
        // 当前会话仍有 running 工具时，忽略 idle（防协议/时序噪声覆盖）
        if (this.chat.tools.some((t) => t.status === 'running')) break;
        if (this.chat.runStatus !== 'error') {
          this.engineActive = false;
          this.setRunStatus('idle');
        }
        break;
      case 'aborted': {
        const wasActive = this.engineActive || this.chat.runStatus === 'waiting' || this.chat.runStatus === 'streaming' || this.chat.runStatus === 'tools' || this.chat.runStatus === 'sending';
        this.engineActive = false;
        this.setRunStatus('aborted');
        if (wasActive) {
          this.markLastUserEditResendable();
        }
        break;
      }
      case 'error':
        this.engineActive = false;
        this.setRunStatus('error');
        break;
      default:
        break;
    }
  }

  private applyEvent(eventSessionId: string | undefined, event: AgentEventEnvelope): void {
    // 系统级索引进度（sessionKey='*'）：不改会话对话状态
    if (event.type === 'knowledge.index.progress') {
      return;
    }

    // 会话标题等展示元数据：只刷新列表/当前 meta
    if (event.type === 'session.updated') {
      this.applySessionMetaEvent(event);
      return;
    }

    // 会话删除广播（本端发起的删除已走 deleteSession；此处覆盖其他端删除）
    if (event.type === 'session.removed') {
      const sid = (event.data as { sessionId?: string } | undefined)?.sessionId ?? eventSessionId;
      if (sid) this.dropSessionLocal(sid);
      return;
    }

    // 打开窗口缓冲：目标会话在 openSession await 期间的事件先记录，快照提交后
    // 按快照边界重放（否则会被当成后台事件写进零散占位缓存或被旧 chat 吞掉）
    if (this.opening && eventSessionId && this.opening.sessionId === eventSessionId) {
      this.opening.events.push(event);
      return;
    }

    const currentSessionId = this.chat.sessionId ?? '';
    // 后台会话判定（M4）：事件属非当前会话 → 落缓存、不影响当前 UI。空态（无活动会话）时
    // 仅对**已显式切走**的会话（closeCurrentSession 记入 detachedSessionIds）落缓存——原守卫
    // `currentSessionId && …` 在空态整体失守，会把切走会话在跑 run 的流式/tool 事件写进空态；
    // 初始空态（从未打开会话）收到的订阅首帧仍进 live，不破坏既有注入语义。
    const isBackground =
      !!eventSessionId &&
      eventSessionId !== currentSessionId &&
      (currentSessionId !== '' || this.detachedSessionIds.has(eventSessionId));
    if (isBackground && eventSessionId) {
      this.applyEventToCachedSession(eventSessionId, event);
      return;
    }

    const sessionId = currentSessionId;

    if (this.chat.viewMode === 'history' && this.chat.sessionId) {
      this.setViewMode('hybrid');
    }

    // 会话任务事件（只读面板）——前缀认领，与桥接判据（session-bridge-events）对称
    if (event.type.startsWith('session.task.')) {
      this.applyTaskEvent(event);
    }

    // 会话日程事件（schedule_set / cancel / fire…）→ 刷新日程面板
    if (typeof event.type === 'string' && event.type.startsWith('session.schedule.')) {
      this.applyScheduleEvent(event);
    }

    // ask_user 待答问题
    if (event.type === 'ask_user.pending' || event.type === 'ask_user.resolved') {
      this.applyQuestionEvent(event);
    }

    // SEC-7 HITL 审批
    if (event.type === 'approval.pending' || event.type === 'approval.resolved') {
      this.applyApprovalEvent(event);
    }

    // Client Tool pending / resolved
    if (event.type === 'client_tool.pending' || event.type === 'client_tool.resolved') {
      this.applyClientToolCallEvent(event);
    }

    // Client Stream 通道（样本只进 store，不进对话正文）
    if (
      event.type === 'client_stream.opened' ||
      event.type === 'client_stream.sample' ||
      event.type === 'client_stream.closed'
    ) {
      this.applyClientStreamEvent(event);
    }

    const convResult = this.conversationAdapter.applyEvent(event, sessionId, this.chat.conversation);
    if (convResult.changed) {
      this.chat.conversation = convResult.items;
      this.chat.streamingContent = convResult.streaming.content;
      this.chat.tools = this.deriveTools(convResult.items);
    }

    // ── runStatus 状态机（与后台缓存共用 nextRunStatus） ──
    // 任一引擎事件到达即确认链路活着，取消发送看门狗
    this.clearSendWatchdog();
    const prevStatus = this.chat.runStatus;
    const nextStatus = OctopiRuntimeStore.nextRunStatus(event, prevStatus);
    if (nextStatus !== prevStatus) {
      this.setRunStatus(nextStatus);
    }
    // engineActive：激活/终态与 nextRunStatus 对齐
    if (
      event.type === 'engine.start' ||
      event.type === 'step.start' ||
      event.type === 'llm_stream_delta' ||
      event.type === 'llm_thinking_delta'
    ) {
      this.engineActive = true;
    } else if (
      event.type === 'aborted' ||
      event.type === 'model.call.error' ||
      event.type === 'engine.error' ||
      event.type === 'engine.end' ||
      event.type === 'interrupted' ||
      (event.type === 'command.result' &&
        !(event.data as { enterLoop?: boolean } | undefined)?.enterLoop)
    ) {
      this.engineActive = false;
    }
    // 终态清流式；正常收尾同时关掉编辑重发（中止终态保留）
    if (
      event.type === 'engine.end' ||
      event.type === 'interrupted' ||
      (event.type === 'step.end' &&
        (event.data as { phase?: string; error?: boolean } | undefined)?.phase !== 'pre_tools' &&
        !(event.data as { error?: boolean } | undefined)?.error)
    ) {
      this.chat.streamingContent = '';
      this.dispatch('stream', new StreamEvent('stream', { streaming: false, content: '' }));
      const endReason = (event.data as { reason?: string } | undefined)?.reason;
      if (endReason !== 'aborted') {
        this.clearEditResendableFlags();
      }
    }

    if (convResult.changed) {
      this.dispatch('conversation', new ConversationEvent('conversation', { items: this.chat.conversation }));
      this.dispatch('stream', new StreamEvent('stream', { streaming: convResult.streaming.active, content: convResult.streaming.content }));
      this.dispatch('tool', new ToolEvent('tool', { tools: this.chat.tools }));
      this.dispatch('chat', new ChatEvent('chat', { conversation: this.chat.conversation }));
    }

    let inspectorChanged = false;
    switch (event.type) {
      case 'tool.exec.end': {
        const isError = Boolean(event.data?.isError ?? event.data?.hasError);
        if (isError) {
          const toolCallId = String(event.data?.toolCallId ?? '');
          const failedTool = this.chat.tools.find((r) => r.toolCallId === toolCallId);
          this.chat.inspector = { ...this.chat.inspector, lastToolError: String(event.data?.result ?? 'Tool failed'), lastToolName: failedTool?.toolName ?? 'unknown' };
          inspectorChanged = true;
        }
        break;
      }
      case 'model.call.error':
      case 'engine.error': {
        this.chat.inspector = { ...this.chat.inspector, lastError: String(event.data?.error ?? 'Unknown error') };
        inspectorChanged = true;
        this.emitRuntimeError(String(event.data?.error ?? 'Unknown error'));
        break;
      }
      case 'budget.exceeded': {
        this.chat.inspector = { ...this.chat.inspector, lastBudgetStatus: String(event.data?.status ?? 'exceeded') };
        inspectorChanged = true;
        break;
      }
      case 'engine.model_retry': {
        // 重试窗口必须对用户可见：此前全程无事件，前端只能显示「思考中」干等。
        // 这里同时写 inspector（开发者面板保留历史）与 chat.modelRetry（用户角标）。
        const attempt = Number(event.data?.attempt ?? 1);
        const maxAttempts = Number(event.data?.maxAttempts ?? attempt);
        const reason = String(event.data?.reason ?? 'unknown');
        const delayMs = Number(event.data?.delayMs ?? 0);
        const errorText = String(event.data?.error ?? reason);
        this.chat.modelRetry = {
          attempt,
          maxAttempts,
          reason,
          delayMs,
          error: errorText,
          since: Date.now(),
        };
        this.chat.inspector = {
          ...this.chat.inspector,
          lastModelRetryLabel: `Model retry ${attempt}/${maxAttempts} (${reason})`,
          lastError: errorText,
        };
        inspectorChanged = true;
        this.dispatch('modelRetry', new ModelRetryEvent('modelRetry', { retry: this.chat.modelRetry }));
        break;
      }
      case 'security.blocked':
      case 'security.behavior_blocked': {
        this.chat.inspector = { ...this.chat.inspector, lastBlockedReason: String(event.data?.reason ?? 'blocked') };
        inspectorChanged = true;
        break;
      }
      case 'security.model_output.gated': {
        // 轻记录（与 blocked 同 inspector 面但独立字段：gated 不是停止闸门，
        // 不覆盖 lastBlockedReason 的工具拦截语义）
        const action = String(event.data?.action ?? 'pass');
        const types = Array.isArray(event.data?.types)
          ? (event.data!.types as unknown[]).map(String).join('、')
          : '';
        const strike =
          typeof event.data?.strike === 'number' && typeof event.data?.strikeLimit === 'number'
            ? ` ${event.data.strike}/${event.data.strikeLimit}`
            : '';
        this.chat.inspector = {
          ...this.chat.inspector,
          lastModelOutputGated: `${action}${types ? `（${types}）` : ''}${strike}${event.data?.terminal === true ? ' 熔断' : ''}`,
        };
        inspectorChanged = true;
        break;
      }
      case 'context.truncated': {
        this.chat.inspector = { ...this.chat.inspector, truncatedFrom: Number(event.data?.from ?? undefined), truncatedTo: Number(event.data?.to ?? undefined) };
        inspectorChanged = true;
        break;
      }
      case 'context.compact.start': {
        const d = event.data as {
          reason?: 'proactive' | 'overflow' | 'manual';
          tokensBefore?: number;
          threshold?: number;
        } | undefined;
        this.chat.inspector = {
          ...this.chat.inspector,
          compact: {
            active: true,
            reason: d?.reason,
            tokensBefore: typeof d?.tokensBefore === 'number' ? d.tokensBefore : undefined,
            threshold: typeof d?.threshold === 'number' ? d.threshold : undefined,
            startedAt: Date.now(),
          },
        };
        inspectorChanged = true;
        break;
      }
      case 'context.compact.progress': {
        // P3：摘要请求已发出但还没回来——把「等谁、等多久、等多大」如实带给 UI。
        // 事故里 UI 只显示「进行中」，用户无法区分「在跑」和「provider 不返回」。
        const d = event.data as {
          phase?: 'summarize';
          requestChars?: number;
          requestTokens?: number;
          requestMessages?: number;
          timeoutMs?: number;
          reason?: 'proactive' | 'overflow' | 'manual';
        } | undefined;
        this.chat.inspector = {
          ...this.chat.inspector,
          compact: {
            ...(this.chat.inspector.compact ?? { active: true }),
            active: true,
            // N1（评审 del-e1ee43ef）：progress 消费 reason——否则 {...compact} 会把上一次
            // proactive/overflow 的标签带给 manual 轮（本批 reason 字段的落点）
            ...(d?.reason ? { reason: d.reason } : {}),
            phase: d?.phase ?? 'summarize',
            requestChars: typeof d?.requestChars === 'number' ? d.requestChars : undefined,
            requestTokens: typeof d?.requestTokens === 'number' ? d.requestTokens : undefined,
            timeoutMs: typeof d?.timeoutMs === 'number' ? d.timeoutMs : undefined,
            startedAt: this.chat.inspector.compact?.startedAt ?? Date.now(),
          },
        };
        inspectorChanged = true;
        break;
      }
      case 'context.compact.end': {
        const d = event.data as {
          reason?: 'proactive' | 'overflow' | 'manual';
          tokensBefore?: number;
          tokensAfter?: number;
          contextSize?: ContextSizeSnapshot;
          durationMs?: number;
          cached?: boolean;
          cancelled?: boolean;
        } | undefined;
        const tokensAfter = typeof d?.tokensAfter === 'number' ? d.tokensAfter : undefined;
        // P0-C 口径守护：tokensAfter 是报告尺 rawRequestViewTokens（M3 统一后的全请求估算），
        // 不得写进 viewTokensEst（校准后请求视图估算）——压缩后旧估算已知失效，清空待
        // 下轮 assemble 重算（writer=compact 语义=压缩触发的展示写入）。tokensBefore/
        // tokensAfter 在 compact 状态块内保留自身口径展示（压缩前后对比）。
        console.log(
          `[ctx] session=${event.sessionId ?? this.chat.sessionId} writer=compact field=viewTokensEst value=cleared`,
        );
        // contextSize 显示槽纯镜像：真压缩完成携带（与 tokensAfter 同值同源）+ asOf 去重；
        // 0/0（无新压缩）与 cancelled（中止零写入）不带 = 不动显示
        const nextSize = ingestContextSize(this.chat.inspector.contextSize, d?.contextSize);
        this.chat.inspector = {
          ...this.chat.inspector,
          viewTokensEst: undefined,
          contextSize: nextSize,
          compact: {
            active: false,
            reason: d?.reason,
            cached: Boolean(d?.cached),
            tokensBefore: typeof d?.tokensBefore === 'number' ? d.tokensBefore : undefined,
            tokensAfter,
            durationMs: typeof d?.durationMs === 'number' ? d.durationMs : undefined,
          },
        };
        inspectorChanged = true;
        break;
      }
      case 'context.compact.error': {
        const d = event.data as { error?: string; durationMs?: number } | undefined;
        this.chat.inspector = {
          ...this.chat.inspector,
          compact: {
            active: false,
            error: String(d?.error ?? 'compact failed'),
            durationMs: typeof d?.durationMs === 'number' ? d.durationMs : undefined,
          },
        };
        inspectorChanged = true;
        break;
      }
      // P3 红线 7：overflow 症状告警可见面（proactive 失效/配置病——罕见，出现即异常）
      case 'context.overflow.alert': {
        const d = event.data as
          | { symptom?: string; message?: string; trigger?: string }
          | undefined;
        this.chat.inspector = {
          ...this.chat.inspector,
          overflowAlert: {
            symptom: String(d?.symptom ?? 'unknown'),
            message: String(d?.message ?? ''),
            trigger: d?.trigger,
            timestamp: Date.now(),
          },
        };
        inspectorChanged = true;
        break;
      }
      // M-1 兜底：run 终态（正常结束/中止）时若压缩仍悬挂（引擎侧事件丢失等），
      // 一次性清掉 active——压缩只存在于 run 进行中，run 结束后「进行中」必为假象。
      case 'engine.end':
      case 'interrupted': {
        if (this.chat.inspector?.compact?.active) {
          this.chat.inspector = {
            ...this.chat.inspector,
            compact: { ...this.chat.inspector.compact, active: false },
          };
          inspectorChanged = true;
        }
        break;
      }
      case 'context.layers.assembled': {
        const d = event.data as
          | {
              manifest?: AssembleManifest;
              enabledLayerIds?: ContextLayerId[];
              query?: string;
              assembledAt?: number;
              fallback?: boolean;
              fallbackError?: string;
            }
          | undefined;
        if (d?.manifest) {
          const snapshot = buildContextLayersSnapshot({
            manifest: d.manifest,
            enabledLayerIds: d.enabledLayerIds,
            query: d.query,
            assembledAt: d.assembledAt ?? event.timestamp,
            fallback: d.fallback,
            fallbackError: d.fallbackError,
          });
          this.chat.inspector = {
            ...this.chat.inspector,
            contextLayers: snapshot,
          };
          inspectorChanged = true;
          // 装配后刷新数据面健康（打开会话时 Agent 可能尚未 build）
          void this.refreshContextHealth();
        }
        break;
      }
      case 'context.slots.assembled': {
        const d = event.data as
          | { slots?: MessageSlotView[]; assembledAt?: number }
          | undefined;
        if (d?.slots) {
          const base =
            this.chat.inspector.contextLayers ??
            emptyContextLayersSnapshot(this.chat.sessionId ?? eventSessionId ?? '');
          this.chat.inspector = {
            ...this.chat.inspector,
            contextLayers: withMessageSlots(base, d.slots),
          };
          inspectorChanged = true;
        }
        break;
      }
      case 'run.scope.ready': {
        const d = event.data as
          | {
              sessionId?: string;
              agentId?: string;
              runId?: string;
              scope?: RunObservatorySnapshotDto['scope'];
              messages?: RunObservatorySnapshotDto['messagesSummary'];
            }
          | undefined;
        if (d?.scope && d.runId) {
          const prev = this.chat.inspector.runObservatory;
          this.chat.inspector = {
            ...this.chat.inspector,
            runObservatory: {
              sessionId: d.scope.sessionId ?? event.sessionId ?? '',
              agentId: d.agentId ?? d.scope.agentId,
              runId: d.runId,
              scope: d.scope,
              messagesSummary: d.messages,
              lifecycle: prev?.runId === d.runId ? prev?.lifecycle : undefined,
              timeline: prev?.runId === d.runId ? prev?.timeline : [],
              observer: prev?.observer ?? { enabled: true, level: 'summary', webPanel: true },
            },
          };
          inspectorChanged = true;
          // 异步补全 REST 投影（含 timeline / lifecycle）
          void this.refreshRunObservatory();
        }
        break;
      }
      case 'run.guard.metrics': {
        const d = event.data as Record<string, unknown> | undefined;
        if (d) {
          const prev = this.chat.inspector.runObservatory;
          if (prev) {
            this.chat.inspector = {
              ...this.chat.inspector,
              runObservatory: {
                ...prev,
                guardMetrics: { ...prev.guardMetrics, ...d } as NonNullable<typeof prev.guardMetrics>,
              },
            };
            inspectorChanged = true;
          }
        }
        break;
      }
      case 'run.scope.llm': {
        const d = event.data as
          | {
              summary?: RunMessagesSnapshotDto['summary'];
              estimatedTokens?: number;
            }
          | undefined;
        if (d?.summary) {
          const prev = this.chat.inspector.runObservatory;
          if (prev) {
            this.chat.inspector = {
              ...this.chat.inspector,
              runObservatory: {
                ...prev,
                llmSummary: d.summary,
                llmEstimatedTokens: d.estimatedTokens,
              },
            };
            inspectorChanged = true;
          }
          void this.refreshRunMessages('final', prev?.runId, 'llm');
        }
        break;
      }
      case 'run.scope.messages': {
        const d = event.data as
          | {
              runId?: string;
              phase?: 'entry' | 'final';
              summary?: RunMessagesSnapshotDto['summary'];
            }
          | undefined;
        if (d?.summary && d.runId) {
          const prevRun = this.chat.inspector.runObservatory;
          this.chat.inspector = {
            ...this.chat.inspector,
            runObservatory: prevRun
              ? {
                  ...prevRun,
                  messagesSummary: d.summary,
                }
              : prevRun,
          };
          inspectorChanged = true;
          void this.refreshRunMessages(d.phase ?? 'final', d.runId);
          if (d.phase === 'final' || d.phase === undefined) {
            void this.refreshRunObservatory();
          }
        }
        break;
      }
      case 'empty_response_retry':
      case 'planning_only_retry': {
        this.chat.inspector = { ...this.chat.inspector, lastRetryLabel: event.type === 'empty_response_retry' ? 'Empty response' : 'Planning-only' };
        inspectorChanged = true;
        break;
      }
      case 'step.end': {
        const nextInspector = OctopiRuntimeStore.applyStepUsageToInspector(
          this.chat.inspector,
          (event.data ?? {}) as Record<string, unknown>,
        );
        if (nextInspector !== this.chat.inspector) {
          this.chat.inspector = nextInspector;
          inspectorChanged = true;
        }
        break;
      }
      default: break;
    }

    // 重试状态收口：一旦模型重新开始产出内容、本轮结束或 run 进入终态，
    // 角标必须立刻消失——否则用户会以为「还在重试」而实际早已恢复。
    if (this.chat.modelRetry) {
      const retryClearing =
        event.type === 'llm_stream_delta' ||
        event.type === 'tool.exec.start' ||
        event.type === 'step.end' ||
        event.type === 'engine.end' ||
        event.type === 'engine.error' ||
        event.type === 'model.call.error' ||
        event.type === 'aborted' ||
        event.type === 'interrupted';
      if (retryClearing) {
        this.chat.modelRetry = null;
        this.dispatch('modelRetry', new ModelRetryEvent('modelRetry', { retry: null }));
      }
    }

    if (inspectorChanged) {
      this.dispatch('inspector', new InspectorEvent('inspector', { inspector: this.chat.inspector }));
    }
  }

  /**
   * 将事件应用到后台会话的缓存条目。
   * 切走后工具完成、流式继续等场景，切回时才能看到正确终态。
   */
  private applyEventToCachedSession(sessionId: string, event: AgentEventEnvelope): void {
    const cached = this.conversationCache.get(sessionId);
    if (!cached) return;

    // 后台会话也写入 System 装配快照（WS 已无 content，状态/timeline 仍有效）
    let inspector = cached.inspector;
    if (event.type === 'context.layers.assembled') {
      const d = event.data as
        | {
            manifest?: AssembleManifest;
            enabledLayerIds?: ContextLayerId[];
            query?: string;
            assembledAt?: number;
            fallback?: boolean;
            fallbackError?: string;
          }
        | undefined;
      if (d?.manifest) {
        const snapshot = buildContextLayersSnapshot({
          manifest: d.manifest,
          enabledLayerIds: d.enabledLayerIds,
          query: d.query,
          assembledAt: d.assembledAt ?? event.timestamp,
          fallback: d.fallback,
          fallbackError: d.fallbackError,
        });
        inspector = {
          ...inspector,
          contextLayers: snapshot,
        };
      }
    } else if (event.type === 'context.slots.assembled') {
      const d = event.data as { slots?: MessageSlotView[] } | undefined;
      if (d?.slots) {
        const base = inspector.contextLayers ?? emptyContextLayersSnapshot(sessionId);
        inspector = {
          ...inspector,
          contextLayers: withMessageSlots(base, d.slots),
        };
      }
    } else if (event.type === 'step.end') {
      // 后台同样维护 usage/显示槽（评审 F2）：切回时与前台同一镜像语义，不留过期值
      inspector = OctopiRuntimeStore.applyStepUsageToInspector(
        inspector,
        (event.data ?? {}) as Record<string, unknown>,
      );
    } else if (event.type === 'context.compact.end') {
      // 后台同样镜像 contextSize（真压缩完成携带 + asOf 去重；0/0 与 cancelled 不带 = 不动）
      const nextSize = ingestContextSize(
        inspector.contextSize,
        (event.data as { contextSize?: ContextSizeSnapshot } | undefined)?.contextSize,
      );
      if (nextSize !== inspector.contextSize) {
        inspector = { ...inspector, contextSize: nextSize };
      }
    }

    // 用临时 adapter 复原该会话的追踪状态后应用事件
    const adapter = new ConversationAdapter();
    adapter.restoreState(cached.adapterState);
    const result = adapter.applyEvent(event, sessionId, cached.items);

    // 后台也要跑同一套 runStatus 状态机，否则切回时 waiting 会丢成 idle
    const nextStatus = OctopiRuntimeStore.nextRunStatus(event, cached.runStatus);

    // 后台会话同样维护重试状态：切回来时要能看到「还在重试」而不是干等
    let nextRetry = cached.modelRetry;
    if (event.type === 'engine.model_retry') {
      const attempt = Number(event.data?.attempt ?? 1);
      const maxAttempts = Number(event.data?.maxAttempts ?? attempt);
      const reason = String(event.data?.reason ?? 'unknown');
      nextRetry = {
        attempt,
        maxAttempts,
        reason,
        delayMs: Number(event.data?.delayMs ?? 0),
        error: String(event.data?.error ?? reason),
        since: Date.now(),
      };
    } else if (
      event.type === 'llm_stream_delta' ||
      event.type === 'tool.exec.start' ||
      event.type === 'step.end' ||
      event.type === 'engine.end' ||
      event.type === 'engine.error' ||
      event.type === 'model.call.error' ||
      event.type === 'aborted' ||
      event.type === 'interrupted'
    ) {
      nextRetry = null;
    }

    // 一律写回：即使 items 未变，adapter 内部状态也可能已推进（engine.start 复位、
    // toolIndex 等）；保留 historyCursor/historyHasMore，否则切回后无法继续向上分页。
    // 不做「全等早退」：省一次 Map 写入换不来什么，漏一次状态就永久落后。
    this.conversationCache.set(sessionId, {
      ...cached,
      items: result.changed ? result.items : cached.items,
      historySeeded: cached.historySeeded !== false,
      viewMode: cached.viewMode === 'history' ? 'hybrid' : cached.viewMode,
      adapterState: adapter.getState(),
      inspector,
      runStatus: nextStatus,
      modelRetry: nextRetry,
    });
  }

  /**
   * step.end 的 usage/显示槽 → inspector 更新（live 与后台缓存共用，同一写点语义）。
   * promptTokensActual 单源（无实测不更新、不猜）；contextSize 纯镜像服务端快照——
   * 只在真实用量步携带（stale 回填不带、不冒名新实测，评审 F4），客户端不做新鲜度推理。
   */
  private static applyStepUsageToInspector(
    prev: InspectorState,
    data: Record<string, unknown>,
  ): InspectorState {
    const promptTokensActual = typeof data.promptTokensActual === 'number' ? data.promptTokensActual : undefined;
    const viewTokensEst = typeof data.viewTokensEst === 'number' ? data.viewTokensEst : undefined;
    const rawTokens = typeof data.rawTokens === 'number' ? data.rawTokens : undefined;
    const hasWindowKey = 'contextWindow' in data;
    const contextWindow = typeof data.contextWindow === 'number' ? data.contextWindow : undefined;
    const contextSize = ingestContextSize(prev.contextSize, data.contextSize);
    if (
      promptTokensActual === undefined &&
      viewTokensEst === undefined &&
      rawTokens === undefined &&
      !hasWindowKey &&
      contextSize === prev.contextSize
    ) {
      return prev;
    }
    return {
      ...prev,
      ...(promptTokensActual !== undefined ? { promptTokensActual } : {}),
      contextSize,
      ...(viewTokensEst !== undefined ? { viewTokensEst, viewTokensEstSource: 'live' as const } : {}),
      ...(rawTokens !== undefined ? { rawTokens } : {}),
      // 未知窗口时清掉上一模型的旧值，避免 UI 显示假预算
      ...(hasWindowKey ? { contextWindow } : {}),
    };
  }

  /**
   * runStatus 状态机（与 Loop 事件契约对齐）——供 live 与后台缓存共用。
   *
   * waiting:   已发出、等待模型（step.start / stream fallback）
   * streaming: 正在收 token
   * tools:     工具执行中
   * idle:      本轮 run 真正结束
   */
  private static nextRunStatus(event: AgentEventEnvelope, current: RunStatus): RunStatus {
    if (event.type === 'engine.start' || event.type === 'step.start') {
      return 'waiting';
    }
    if (event.type === 'llm_stream_delta' || event.type === 'llm_thinking_delta') {
      return 'streaming';
    }
    if (event.type === 'stream.fallback_to_sync' || event.type === 'stream.fallback_failed') {
      return 'waiting';
    }
    if (event.type === 'aborted') {
      return 'aborted';
    }
    if (event.type === 'model.call.error' || event.type === 'engine.error') {
      return 'error';
    }
    if (event.type === 'step.end') {
      const data = event.data as { phase?: string; error?: boolean; fromCommand?: boolean } | undefined;
      // 命令合成终态：恒 idle（error 文案已由 command.result / content 承载）
      if (data?.fromCommand) return 'idle';
      if (data?.phase === 'pre_tools') return 'tools';
      if (data?.error) return 'waiting';
      // turn 末可能紧接工具/插话；具体活跃态由后续 step.start 修正。
      return 'waiting';
    }
    if (event.type === 'command.result') {
      const data = event.data as { enterLoop?: boolean; status?: string } | undefined;
      // prompt 展开仍进 Loop；control/client 立刻 idle
      if (data?.enterLoop) return current === 'sending' ? 'waiting' : current;
      return 'idle';
    }
    if (event.type === 'engine.end' || event.type === 'interrupted') {
      return 'idle';
    }
    if (event.type === 'tool.exec.start') {
      return 'tools';
    }
    return current;
  }

  private emitRuntimeError(message: string): void {
    this.dispatch('error', new RuntimeErrorEvent('error', { error: message }));
  }

  private applyTaskEvent(event: AgentEventEnvelope): void {
    if (event.type === 'session.task.snapshot') {
      const raw = event.data?.tasks;
      if (Array.isArray(raw)) {
        this.chat.tasks = raw as SessionTaskView[];
        this.dispatch('tasks', new TasksEvent('tasks', { tasks: this.chat.tasks }));
      }
      return;
    }

    const rawTask = event.data?.task as SessionTaskView | undefined;
    if (!rawTask?.id) return;

    const idx = this.chat.tasks.findIndex((t) => t.id === rawTask.id);
    const next = [...this.chat.tasks];
    if (idx >= 0) {
      next[idx] = rawTask;
    } else {
      next.push(rawTask);
    }
    this.chat.tasks = next;
    this.dispatch('tasks', new TasksEvent('tasks', { tasks: this.chat.tasks }));
  }

  /** session.schedule.* → upsert 日程并推送 UI */
  private applyScheduleEvent(event: AgentEventEnvelope): void {
    const raw = event.data?.schedule as
      | {
          id?: string;
          sessionId?: string;
          kind?: SessionScheduleView['kind'];
          status?: SessionScheduleView['status'];
          nextFireAt?: number;
          fireAt?: number;
          intervalMs?: number;
          cron?: string;
          runCount?: number;
          maxRuns?: number;
          payload?: {
            title?: string;
            text?: string;
            delivery?: SessionScheduleView['delivery'];
          };
          catchUp?: SessionScheduleView['catchUp'];
          coalesceKey?: string;
          createdBy?: { at?: number; runId?: string };
          lastFireAt?: number;
          lastError?: string;
        }
      | undefined;
    if (!raw?.id) return;

    const view: SessionScheduleView = {
      id: raw.id,
      sessionId: raw.sessionId ?? this.chat.sessionId ?? '',
      kind: raw.kind ?? 'once',
      status: raw.status ?? 'active',
      nextFireAt: raw.nextFireAt ?? 0,
      runCount: raw.runCount ?? 0,
      prompt: raw.payload?.text ?? '',
      delivery: raw.payload?.delivery ?? 'wakeup',
      catchUp: raw.catchUp ?? 'skip',
      createdAt: raw.createdBy?.at ?? Date.now(),
      ...(raw.fireAt !== undefined ? { fireAt: raw.fireAt } : {}),
      ...(raw.intervalMs !== undefined ? { intervalMs: raw.intervalMs } : {}),
      ...(raw.cron !== undefined ? { cron: raw.cron } : {}),
      ...(raw.maxRuns !== undefined ? { maxRuns: raw.maxRuns } : {}),
      ...(raw.payload?.title !== undefined ? { title: raw.payload.title } : {}),
      ...(raw.coalesceKey !== undefined ? { coalesceKey: raw.coalesceKey } : {}),
      ...(raw.createdBy?.runId !== undefined
        ? { createdByRunId: raw.createdBy.runId }
        : {}),
      ...(raw.lastFireAt !== undefined ? { lastFireAt: raw.lastFireAt } : {}),
      ...(raw.lastError !== undefined ? { lastError: raw.lastError } : {}),
    };

    const list = this.chat.schedules ?? [];
    const idx = list.findIndex((s) => s.id === view.id);
    const next = [...list];
    if (idx >= 0) {
      next[idx] = view;
    } else {
      next.push(view);
    }
    this.chat.schedules = next;
    this.dispatch('schedules', new SchedulesEvent('schedules', { schedules: next }));
  }

  private applyQuestionEvent(event: AgentEventEnvelope): void {
    const raw = event.data?.question as PendingQuestion | undefined;
    if (!raw?.id) return;

    const idx = this.chat.questions.findIndex((q) => q.id === raw.id);
    const next = [...this.chat.questions];
    if (idx >= 0) {
      next[idx] = raw;
    } else {
      next.push(raw);
    }
    // 会话过滤：只保留当前会话的问题
    this.chat.questions = this.chat.sessionId
      ? next.filter((q) => q.sessionId === this.chat.sessionId)
      : next;
    this.dispatch('questions', new QuestionsEvent('questions', { questions: this.chat.questions }));
  }

  private applyApprovalEvent(event: AgentEventEnvelope): void {
    const raw = event.data?.approval as PendingApproval | undefined;
    if (!raw?.id) return;

    const idx = this.chat.approvals.findIndex((a) => a.id === raw.id);
    const next = [...this.chat.approvals];
    if (idx >= 0) {
      next[idx] = raw;
    } else {
      next.push(raw);
    }
    // 空态时剔除**已切走会话**的审批卡片（M4：否则旧 agent 的 HITL 卡片出现在新 agent
    // 空态且可点）；初始空态（无已切走会话）保持既有语义
    this.chat.approvals = this.chat.sessionId
      ? next.filter((a) => a.sessionId === this.chat.sessionId)
      : next.filter((a) => !this.detachedSessionIds.has(a.sessionId));
    this.dispatch('approval', new ApprovalEvent('approval', { approvals: this.chat.approvals }));
  }

  private applyClientToolCallEvent(event: AgentEventEnvelope): void {
    const raw = event.data?.call as ClientToolCallDto | undefined;
    if (!raw?.id) return;
    const idx = this.chat.clientToolCalls.findIndex((c) => c.id === raw.id);
    const next = [...this.chat.clientToolCalls];
    // 与 mergeClientToolCalls 同一条单调规则（唯一实现 pickClientToolCall）：
    // 迟到的 pending 帧不回退已终态的 call
    if (idx >= 0) {
      next[idx] = pickClientToolCall(next[idx], raw);
    } else {
      // 终态（send_file/html_ui 回放）也要进列表，避免重启后卡片丢失
      next.push(raw);
    }
    // 空态时剔除已切走会话的卡片（M4，与 applyApprovalEvent 同理）
    this.chat.clientToolCalls = this.chat.sessionId
      ? next.filter((c) => c.sessionId === this.chat.sessionId)
      : next.filter((c) => !this.detachedSessionIds.has(c.sessionId));
    // 内存上限，防止长会话无界增长
    if (this.chat.clientToolCalls.length > 200) {
      this.chat.clientToolCalls = this.chat.clientToolCalls.slice(-200);
    }
    this.dispatch(
      'clientToolCalls',
      new ClientToolCallsEvent('clientToolCalls', { calls: this.chat.clientToolCalls }),
    );
  }

  private applyClientStreamEvent(event: AgentEventEnvelope): void {
    const data = event.data ?? {};
    if (event.type === 'client_stream.opened') {
      const channel = data.channel as ClientStreamChannelDto | undefined;
      if (!channel?.streamId) return;
      this.chat.clientStreams = [
        ...this.chat.clientStreams.filter((s) => s.streamId !== channel.streamId),
        channel,
      ];
    } else if (event.type === 'client_stream.closed') {
      const channel = data.channel as ClientStreamChannelDto | undefined;
      const streamId = channel?.streamId ?? String(data.streamId ?? '');
      if (!streamId) return;
      this.chat.clientStreams = this.chat.clientStreams.map((s) =>
        s.streamId === streamId
          ? { ...s, status: 'closed', closedAt: channel?.closedAt ?? Date.now() }
          : s,
      );
    } else if (event.type === 'client_stream.sample') {
      const streamId = String(data.streamId ?? '');
      if (!streamId) return;
      const samples = Array.isArray(data.samples) ? data.samples : [];
      const prev = this.chat.clientStreamSamples.get(streamId) ?? [];
      const next = [...prev, ...samples].slice(-100);
      this.chat.clientStreamSamples.set(streamId, next);
    }
    this.dispatch(
      'clientStreams',
      new ClientStreamsEvent('clientStreams', {
        streams: this.chat.clientStreams,
        samples: this.chat.clientStreamSamples,
      }),
    );
  }

  private dispatch(_type: string, event: Event): void {
    this.dispatchEvent(event);
  }

  private setViewMode(mode: ViewMode): void {
    if (this.chat.viewMode === mode) return;
    this.chat.viewMode = mode;
    this.dispatch('viewMode', new ViewModeEvent('viewMode', { mode }));
  }

  private setRunStatus(status: RunStatus): void {
    if (this.chat.runStatus === status) return;
    this.chat.runStatus = status;
    this.dispatch('runStatus', new RunStatusEvent('runStatus', { status }));
  }

  private createEmptyChat(): ChatState {
    return {
      viewMode: 'history',
      conversation: [],
      streamingContent: '',
      runStatus: 'idle',
      tools: [],
      approvals: [],
      questions: [],
      clientToolCalls: [],
      clientStreams: [],
      clientStreamSamples: new Map(),
      inspector: {},
      modelRetry: null,
      tasks: [],
      schedules: [],
    };
  }

  private deriveTools(items: ConversationItem[]): ToolRun[] {
    return items
      .filter((i): i is ToolConversationItem => i.role === 'tool')
      .map((t) => ({
        toolCallId: t.toolCallId,
        toolName: t.toolName,
        args: t.args,
        status: t.status,
        startedAt: t.createdAt,
        endedAt: t.endedAt ?? (t.status !== 'running' ? t.createdAt : undefined),
        error: t.error,
      }));
  }
}
