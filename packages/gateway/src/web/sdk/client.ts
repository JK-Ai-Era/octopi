/**
 * Octopi Web Protocol SDK
 *
 * 第一版协议层，面向浏览器前端。
 * 只负责连接、请求、事件分发，不承担 UI 观点。
 *
 * 设计目标：
 * - REST `/api/v1`
 * - WS `/ws`
 * - 连接状态机独立于 UI
 * - 事件映射交给上层 Runtime Store
 */

// type-only：编译期擦除，SDK 运行时保持零依赖
import type {
  ChannelConversation,
  ChannelPairingResult,
} from '@octopi-agent/engine/harness/extension/plugin-ecosystem/channel-types.js';
import type { ConfigSectionSpec } from '@octopi-agent/engine/config-admin/section-registry.js';

// ──────────────────────────────────────
// Types
// ──────────────────────────────────────

export type ConnectionState = 'idle' | 'connecting' | 'connected' | 'reconnecting' | 'disconnected' | 'failed';

/**
 * 会话封存条目（归档/回收站；与引擎 `integration/storage/archives/service.ts` 的
 * `ArchiveEntryInfo` 传输投影对齐，权威类型在该模块）。
 */
export interface ArchiveEntryInfoDto {
  sessionId: string;
  groupSealId: string;
  parentSessionId: string | null;
  state: 'archived' | 'trashed';
  phase: 'sealing' | 'ready' | 'restoring';
  sealedBy: 'manual' | 'trash' | 'auto';
  title: string;
  agentId: string;
  tenantId: string;
  createdAt: number | null;
  endedAt: number | null;
  sealedAt: number;
  purgeAt: number | null;
  bytes: number;
  messageCount: number;
  attachmentCount: number;
}

/**
 * 对话斜杠命令目录项（与 `CommandCatalogItem` 的传输投影对齐）。
 * 权威类型：`harness/extension/plugin-ecosystem/commands/types.ts`。
 */
export interface CommandCatalogItemDto {
  name: string;
  display: string;
  description: string;
  usage?: string;
  kind: string;
  source: string;
}

/**
 * 插件管理面 DTO（WebUI 设置页「插件」tab；arch/plugin-management-webui.md §2）。
 * 权威类型：gateway `gateway/plugin-admin.ts`（此处为传输投影，形状对齐）。
 */
export type PluginEnableDecidedBy = 'blockList' | 'allowList' | 'entries' | 'manifest' | 'default';
export type PluginDiagnosticStage =
  | 'manifest'
  | 'policy'
  | 'dependency'
  | 'config'
  | 'entry'
  | 'import'
  | 'register'
  | 'publish';

export interface PluginAdminRowDto {
  id: string;
  name: string;
  version?: string;
  description?: string;
  source: { path?: string; factory: boolean };
  /** 启停判定（engine resolvePluginEnableState 单源） */
  enable: { enabled: boolean; decidedBy: PluginEnableDecidedBy; reason?: string };
  /** 运行态（loader 诊断投影） */
  runtime: {
    status: 'registered' | 'disabled' | 'failed';
    stage?: PluginDiagnosticStage;
    reason?: string;
  };
  /** manifest 不可读 = 贡献面未知 → null（区别于「声明为零」） */
  contributions: {
    tools: number;
    commands: number;
    hooks: number;
    services: number;
    providers: number;
    channels: number;
  } | null;
  /** 反向引用（按贡献 id 归因；models.providers[].plugin / channels[].plugin） */
  referencedBy: string[];
}

/** 插件管理面列表响应 */
export interface PluginAdminListDto {
  plugins: PluginAdminRowDto[];
  /** 不属于任何插件的全局发现诊断（fail-loud，不静默吞） */
  issues: Array<{ id: string; status: string; stage: string; reason: string; path?: string }>;
  /** 配置 hash（乐观锁） */
  hash: string;
}

/** 插件管理面详情响应（列表行 + manifest 投影 + 脱敏配置） */
export interface PluginAdminDetailDto extends PluginAdminRowDto {
  apiVersion?: string;
  entry?: string;
  /** engine 兼容范围判定（与 loader 同源） */
  engine?: { octopi: string; compatible: boolean };
  requiresPlugins: string[];
  legacyPluginIds: string[];
  /** 密钥键清单（值永不回显）；null = manifest 不可读、密钥面未知 → 配置值已全量打码（fail-closed） */
  secretOptions: string[] | null;
  configSchema?: Record<string, unknown>;
  /** entries[id].config 现值（secretOptions 键 = '[redacted]'） */
  entryConfig: { key?: string; values: Record<string, unknown> };
  hookPolicy?: { timeoutMs?: number; timeouts?: Record<string, number> };
  contributes: {
    tools: string[];
    commands: Array<{ name: string; sessionOps?: string[] }>;
    hooks: string[];
    services: string[];
    providers: string[];
    channels: string[];
  };
  /** 该插件的全量 loader 诊断（含已注册行的 registered 历史） */
  diagnostics: Array<{ id: string; status: string; stage: string; reason: string; path?: string }>;
  /** doctor 检查结果（PLG0xx）；null = 未运行/失败（如实降级） */
  doctor?: {
    healthy: boolean;
    findings: Array<{ id: string; severity: 'error' | 'warn' | 'info' | 'ok'; message: string }>;
  } | null;
}

/** 插件管理面详情外层（带 hash） */
export interface PluginAdminDetailEnvelope {
  detail: PluginAdminDetailDto;
  hash: string;
}

/** 插件管理面写结果（恒 restart-required：plugins 段是安全字段，不热生效） */
export interface PluginAdminWriteResultDto {
  hash: string;
  applied: 'restart-required';
  backupPath?: string;
  warnings?: string[];
}

/**
 * Git 状态快照 DTO（WebUI Git 页签）。
 * 权威实现：engine `harness/extension/plugin-ecosystem/tools/git-status-snapshot.ts`
 * （Gateway.getSessionGitStatus 组装 path + snapshot）。
 */
export interface GitStatusEntryView {
  kind: 'changed' | 'renamed' | 'copied' | 'untracked' | 'conflicted';
  group: 'conflicted' | 'staged' | 'unstaged' | 'untracked';
  /** 索引侧状态字符（'.' = 未暂存变化） */
  x: string;
  /** 工作树侧状态字符（'.' = 无未暂存变化） */
  y: string;
  path: string;
  /** rename/copy 的源路径 */
  origPath?: string;
}

export interface GitStatusBranchView {
  /** HEAD oid；首个提交之前为 null（(initial)） */
  oid: string | null;
  /** 分支名；detached 时为 null */
  head: string | null;
  detached: boolean;
  initial: boolean;
  upstream: string | null;
  ahead: number | null;
  behind: number | null;
}

export interface GitStatusView {
  path: string;
  /** false = 目录不在任何 git 工作树内（是状态不是错误） */
  isRepo: boolean;
  repoRoot: string | null;
  branch: GitStatusBranchView | null;
  /** 全量计数（不受 entries 截断影响） */
  counts: { conflicted: number; staged: number; unstaged: number; untracked: number };
  entries: GitStatusEntryView[];
  truncated: boolean;
  /** 已知类型但解析失败的记录数（格式漂移信号，>0 时计数可能不完整） */
  skippedRecords: number;
  generatedAt: string;
}

export interface OctopiClientOptions {
  baseUrl: string;
  apiKey?: string;
  /** 租户身份（②③模式 /registry/login 签发）；随 X-Registry-Token 发送 */
  registryToken?: string;
  wsPath?: string;
  restPath?: string;
  autoReconnect?: boolean;
  reconnectBaseDelayMs?: number;
  reconnectMaxDelayMs?: number;
  now?: () => number;
}

export interface AgentSummary {
  id: string;
  model: {
    provider: string;
    model: string;
    contextWindow?: number;
  };
  /** Effective effectPolicy.mode (workspace|project|host|untrusted) */
  effectMode?: string;
  /** agent | global | default */
  effectModeSource?: 'agent' | 'global' | 'default';
}

export interface ModelCatalogItem {
  id: string;
  provider: string;
  model: string;
  /** thinkingLevel 档位可表达集（[] = 明确不支持；缺省 = 不管理/未知） */
  thinkingLevels?: Array<'off' | 'low' | 'medium' | 'high'>;
  /** true = provider 经适配插件路由（档位映射受契约保证，可暴露全档）；缺省 = 标准协议（UI 只给开/关） */
  thinkingAdapted?: boolean;
  /** 未配置时为 null */
  contextWindow: number | null;
  maxOutputTokens?: number;
  /** 能力声明（未声明不下发） */
  reasoning?: boolean;
  input?: Array<'text' | 'image' | 'audio' | 'video'>;
  known: boolean;
  source: string;
}

export interface AgentModelSummary {
  agentId: string;
  defaultModelId: string;
}

export interface ModelCatalog {
  models: ModelCatalogItem[];
  agents: AgentModelSummary[];
  levels?: Record<string, { primary: string; fallback?: string[] }>;
}

export interface SessionModelView {
  sessionId: string;
  agentId: string;
  modelId: string | null;
  defaultModelId: string;
  /** 当前生效模型能力快照（引擎同源） */
  resolved?: ModelCatalogItem;
}

export interface ProviderSummary {
  name: string;
  circuitBreaker: {
    state: string;
    failureCount: number;
  };
}

export interface SessionSummary {
  id: string;
  agentId: string;
  channelId: string;
  peerId: string;
  status: string;
  createdAt: number;
  sessionStartedAt: number;
  lastInteractionAt: number;
  updatedAt: number;
  /** 展示标题（snippet / auto / user）；缺省回退短 id */
  title?: string;
  titleSource?: 'snippet' | 'auto' | 'user';
  titleUpdatedAt?: number;
  /** 置顶时间戳（epoch ms）；存在即置顶排序 */
  pinnedAt?: number;
  /** 实时运行态投影（服务端按活跃 Run 标注；不落盘） */
  running?: boolean;
  /** 委派来源投影（D7）：本会话由父会话委派产生时存在；用户直接创建的会话无此字段。
   *  镜像 core `SessionSpawnLink`（本 SDK 零依赖自包含，属既有 SessionSummary 镜像模式；
   *  形状变更须与 core 同步，勿静默漂移） */
  spawnBy?: {
    delegationId: string;
    parentAgentId: string;
    parentSessionId: string;
    parentRunId: string;
    depth?: number;
  };
  /** 定时任务来源投影（arch/jobs.md §3.2）：Job 创建的执行会话标记；工作台历史隐藏。
   *  镜像 core `JobSessionOrigin`（本 SDK 依赖自包含；形状变更须与 core 同步，勿静默漂移） */
  jobOrigin?: { jobId: string; runId?: string };
}

export interface SessionView {
  meta: SessionSummary;
  messageCount: number;
  stepCount: number;
  taskCount?: number;
  /** 被中止的轮（编辑重发入口）；userMessageIndex 为 session.messages 下标 */
  abortedTurn?: { userMessageIndex: number; at?: number };
  /** provider 实测 prompt（runner 持久化；usage/stale 单源，无实测不猜） */
  promptTokensActual?: number;
  /** 请求视图估算（校准后，最近一次 assemble 口径；压缩后清空待下轮重算） */
  viewTokensEst?: number;
  /** 全量原文估算（仅 Run 页签展示，不进主显示/决策） */
  rawTokens?: number;
  contextWindow?: number;
  /** 当前上下文大小显示槽（runner 持久化；web 顶栏「xxx / xxx」前段唯一取数源） */
  contextSize?: import('@octopi-agent/engine/harness/context/types.js').ContextSizeSnapshot;
}

/** 会话任务（UI 只读）*/
export interface SessionTaskView {
  id: string;
  parentId?: string;
  description: string;
  status: 'open' | 'paused' | 'done' | 'dropped';
  progressNote?: string;
  order?: number;
  createdAt: number;
  updatedAt: number;
}

/** 定时任务执行记录（镜像 engine JobRun） */
export interface JobRunDto {
  id: string;
  jobId: string;
  sessionId?: string;
  trigger: 'schedule' | 'manual';
  plannedAt?: number;
  startedAt?: number;
  finishedAt?: number;
  status: 'queued' | 'running' | 'ok' | 'failed' | 'skipped';
  error?: string;
  promptHash: string;
  model?: string;
  resultSummary?: string;
  notifyError?: string;
  scriptExitCode?: number | null;
  scriptDurationMs?: number;
  outputPath?: string;
  createdAt: number;
}

/** 渠道实例脱敏投影（无密钥值；apiKey 只报 set/ref 形态） */
export interface ChannelInstanceSummaryDto {
  name: string;
  plugin: string;
  options: Record<string, unknown>;
  /** 贡献 configSchema（schema 表单数据源；缺省 = JSON 表单降级） */
  configSchema?: unknown;
  /** 贡献声明的敏感 options 键（表单渲染密码框） */
  secretOptions?: string[];
  secret: { set: boolean; ref: 'cred' | 'env' | 'other' | 'none' };
  /** 内置（type 形）实例：控制台接入面——不可删、不可挂通知端点（可编辑） */
  builtin: boolean;
  /** 内置渠道网络面（builtin 实例才有；编辑表单回显） */
  host?: string;
  port?: number;
  path?: string;
  corsOrigins?: string[];
  state?: string;
  detail?: string;
  /** 配对能力（SPI pair() 探测）：true = 管理面可发起扫码配对 */
  pairable?: boolean;
}

/** 渠道实例声明（secret=明文入凭证库；apiKey=显式 ${…} 引用；互斥） */
export interface ChannelInstanceInputDto {
  plugin?: string;
  name?: string;
  options?: Record<string, unknown>;
  secret?: string;
  apiKey?: string;
  expectedHash?: string;
}

/** 渠道实例更新输入（省略字段不动；网络面仅内置实例可改，后端 fail-loud 拒绝其余） */
export interface ChannelInstanceUpdateDto extends ChannelInstanceInputDto {
  host?: string;
  port?: number;
  path?: string;
  corsOrigins?: string[];
}

/** 配对结果（type-only 引用 engine 单源 ChannelPairingResult——status 值域漂移即编译错误） */
export interface ChannelPairingResultDto {
  name: string;
  result: ChannelPairingResult;
}

/** 最近会话条目（type-only 引用 engine 单源 ChannelConversation——字段漂移即编译错误） */
export type ChannelConversationDto = ChannelConversation;

/** 渠道实例管理 API（arch/integrations-ux.md；写后 restartRequired=true） */
export interface ChannelInstanceWriteResultDto {
  hash: string;
  restartRequired: true;
}

/** 通知端点公共投影 DTO（= gateway `EndpointSummary` 类型别名：形状漂移即编译错误，review #12） */
export type EndpointSummaryDto = import('../../gateway/endpoint-summary.js').EndpointSummary;

/** 回复收件箱投影 DTO（= engine `ReplyLogView` 类型别名：形状漂移即编译错误，同 review #12 口径） */
export type NotificationReplyDto =
  import('@octopi-agent/engine/harness/activation/notifications/reply-log.js').ReplyLogView;

/** 新建/更新端点输入 */
export interface EndpointInputDto {
  id?: string;
  name: string;
  channel: string;
  target: string;
  /** 目标归属（缺省 self：配对授权；peer：创建即授权，arch/notification-endpoints.md §3.1） */
  targetMode?: 'self' | 'peer';
  /** 无人值守自动发送同意（仅 peer 有意义） */
  allowUnattended?: boolean;
  rateLimit?: { perHour?: number; perDay?: number };
  /** 回复路由策略（arch/outbound-messaging.md §5；缺省 inbox） */
  replyPolicy?: 'inbox' | 'trigger' | 'resume-origin';
  /** 回复者身份口径（缺省 target-only） */
  acceptReplyFrom?: 'target-only' | 'anyone';
  enabled?: boolean;
}

/** 前置脚本（script gate，arch/jobs.md 附录 A；镜像 engine JobScriptSpec） */
export interface JobScriptDto {
  command: string;
  args?: string[];
  cwd?: string;
  timeoutMs?: number;
  wakeWhen?: 'always' | 'exitNonZero' | 'stdoutNonEmpty' | 'never';
  promptOutputBytes?: number;
  maxOutputBytes?: number;
}

/** 定时任务声明入参（WebUI 表单面） */
export interface JobInputDto {
  name: string;
  agentId: string;
  model?: string;
  schedule: { cron?: string; every?: string };
  session?: {
    mode: 'ephemeral' | 'fixed';
    fixedSessionId?: string;
    autoArchive?: boolean;
    compactAfterSuccess?: boolean;
  };
  prompt: string;
  /** 前置脚本（可省略；省略 = 无脚本阶段） */
  script?: JobScriptDto;
  notify?: {
    instances?: string[];
    template?: 'brief' | 'full';
  };
  catchUp?: 'skip' | 'fire_once';
  /** 归属双字段（multi-tenancy §3）：显式入参，创建即写入（缺省 default） */
  tenantId?: string;
  ownerUserId?: string;
}

/** 任务列表项（声明 + 运行投影） */
export interface JobListItemDto {
  job: JobInputDto & {
    id: string;
    enabled: boolean;
    createdAt: number;
    updatedAt: number;
    createdBy?: string;
    autoPaused?: { at: number; reason: string };
    /** 确认闸（arch/jobs.md 附录 A.4）：待人工确认 */
    pendingApproval?: { requestedAt: number; by: string; execFingerprint: string };
    /** 人工批准记录（绑定执行指纹；指纹漂移即失效） */
    approval?: { approvedBy: string; approvedAt: number; approvedFingerprint: string };
    rejectedAt?: number;
  };
  hash: string;
  /** 审批态（服务端单源投影；UI 只认这个字段，不在前端重算） */
  approvalState: 'none' | 'approved' | 'pending';
  nextFireAt?: number;
  lastRun?: JobRunDto;
  consecutiveFailures: number;
}

/** 任务详情 */
export interface JobDetailDto {
  job: JobListItemDto['job'];
  hash: string;
}

/** 通知中心条目（执行记录 + 已读态；arch/jobs.md §4） */
export type JobNotificationDto = JobRunDto & { read: boolean };

/** 通知审计记录（发送/配对时间线；镜像 gateway notification-audit 投影，不含配对码材料） */
export interface NotificationAuditRecordDto {
  ts: number;
  type: string;
  endpointId: string;
  detail?: Record<string, unknown>;
}

/** 会话日程（UI 投影） */
export interface SessionScheduleView {
  id: string;
  sessionId: string;
  kind: 'once' | 'interval' | 'cron';
  status: 'active' | 'paused' | 'completed' | 'cancelled' | 'failed';
  nextFireAt: number;
  fireAt?: number;
  intervalMs?: number;
  cron?: string;
  runCount: number;
  maxRuns?: number;
  title?: string;
  prompt: string;
  delivery: 'wakeup' | 'notify';
  catchUp: 'skip' | 'fire_once';
  coalesceKey?: string;
  createdAt: number;
  createdByRunId?: string;
  lastFireAt?: number;
  lastError?: string;
}

/** Knowledge 源传输投影（管理面） */
export interface KnowledgeSourceDto {
  id: string;
  kind: string;
  location: string;
  scopeRef: { level: 'global' | 'project' | 'session'; key: string };
  sync: { strategy: string; debounceMs?: number; intervalMs?: number; enabled: boolean };
  status: string;
  coverage?: number;
  errors?: Array<{ path?: string; message: string; at: number }>;
  displayName: string;
  description?: string;
  generatedDescription?: string;
  /** generatedDescription 生成方归因（v0.98.13 强制标注；信任分级 human > llm > heuristic 的数据源） */
  generatedDescriptionSource?: 'heuristic' | 'llm' | 'blocked_secret';
  catalogPriority?: number;
  hiddenFromCatalog?: boolean;
  authRef?: string;
  lastPolledAt?: number;
  createdAt: number;
  updatedAt: number;
}

export interface KnowledgeJobControlDto {
  aborted: boolean;
  jobsQueued: number;
  jobsRunning: number;
  jobsCancelled: number;
  embedMissing: boolean;
  canAbort: boolean;
  canResume: boolean;
}

export interface KnowledgeSourceDetailDto extends KnowledgeSourceDto {
  fileCount: number;
  chunkCount: number;
  embeddingCount: number;
  errorFileCount: number;
  skippedFileCount: number;
  assignedAgentIds: string[];
  hiddenForAgentIds: string[];
  /** 中止/继续 互斥按钮读数 */
  jobControl?: KnowledgeJobControlDto;
}

export interface KnowledgeSessionVisibilityItemDto {
  sessionId: string;
  targetType: 'project' | 'source';
  targetId: string;
  op: 'include' | 'exclude';
  createdAt: number;
}

export interface MessageRecord {
  role: string;
  content: unknown;
  timestamp: number;
  /** 在 session.messages 中的绝对下标（分叉定位用） */
  index?: number;
  source?: Record<string, unknown>;
  metadata?: Record<string, unknown>;
}

export interface MessagePage {
  messages: MessageRecord[];
  nextCursor?: string;
  /** session.messages 总数 */
  total?: number;
  /** backward 模式下是否还有更早消息 */
  hasMore?: boolean;
  /** 快照边界（服务端时钟）：打开窗口内只重放 timestamp ≥ snapshotAt 的事件 */
  snapshotAt?: number;
  /** 在途 Run 现场快照（盲窗 overlay）：未定形流式正文 / running 工具；Run 不活跃缺省 */
  live?: import('../../protocols/live-run-tracker.js').LiveRunOverlay;
}

/** 会话附件（OP-15） */
export interface SessionAttachmentDto {
  id: string;
  name: string;
  mime: string;
  sizeBytes: number;
  contentHash: string;
  path: string;
  extractPath?: string;
  status: 'ready' | 'parsing' | 'parsed' | 'parse_failed' | 'promoted';
  kind: 'document' | 'image' | 'text' | 'code' | 'other';
  createdAt: number;
  parse?: { ok: boolean; chars?: number; error?: string };
  searchableSourceId?: string;
  promoted?: { projectKey: string; targetSourceId?: string; at: number };
}

/** 会话附件限额（服务端生效值；用于 UI 用量/软顶提示） */
export interface SessionAttachmentLimitsDto {
  maxFiles: number;
  maxFileBytes: number;
  maxTotalBytes: number;
}

export interface ApprovalRequest {
  id: string;
  kind: 'high_risk' | 'effect';
  toolName: string;
  arguments: Record<string, unknown>;
  riskLevel: 'low' | 'medium' | 'high' | 'critical' | 'unknown';
  riskDescription: string;
  actionDescription: string;
}

export type ApprovalScope = 'once' | 'session' | 'always';

export interface PendingApproval {
  id: string;
  sessionId: string;
  agentId: string;
  request: ApprovalRequest;
  status: 'pending' | 'approved' | 'rejected';
  createdAt: number;
  updatedAt?: number;
  decidedAt?: number;
  decisionReason?: string;
  decisionScope?: ApprovalScope;
}

/** ask_user 待答问题 */
export interface PendingQuestion {
  id: string;
  sessionId: string;
  agentId: string;
  question: string;
  options?: string[];
  status: 'pending' | 'answered' | 'cancelled';
  createdAt: number;
  updatedAt?: number;
  decidedAt?: number;
  answer?: string;
}

/** Client Tool 描述符（客户端上报） */
export interface ClientToolDescriptorDto {
  name: string;
  description: string;
  parameters: Record<string, unknown>;
  interaction?: 'silent' | 'ui' | 'device';
  device?: {
    class?: 'sensor' | 'actuator' | 'media_io';
    sensitivity?: 'public' | 'personal' | 'sensitive';
    consent?: 'none' | 'prompt' | 'strict';
  };
  resultKinds?: Array<'value' | 'asset'>;
  processing?: 'server' | 'local';
  /** Host 流通道域工具（§15.1）；LLM 结果仍为 value 句柄 */
  stream?: {
    direction: 'source' | 'sink' | 'stop';
    handleKey?: string;
  };
  version?: string;
}

export type ClientToolCallOutcomeDto =
  | {
      status: 'ok';
      result:
        | { kind: 'value'; data: unknown }
        | {
            kind: 'asset';
            assetId: string;
            mime: string;
            sizeBytes: number;
            name?: string;
            preview?: string;
          };
    }
  | {
      status: 'error';
      reason:
        | 'invalid_arguments'
        | 'client_unavailable'
        | 'consent_denied'
        | 'permission_denied'
        | 'expired'
        | 'cancelled'
        | 'unsupported'
        | 'internal';
      hint?: string;
    };

export interface ClientToolCallDto {
  id: string;
  name: string;
  sessionId: string;
  agentId: string;
  args: Record<string, unknown>;
  state: 'pending' | 'running' | 'succeeded' | 'failed';
  targetClientInstanceId?: string;
  outcome?: ClientToolCallOutcomeDto;
  completedByPrincipalId?: string;
  /** html_ui 正文 attachment 引用 */
  assetId?: string;
  /** send_file 已 release 文件引用；正文 GET /sessions/:id/files/:fileId */
  fileRef?: {
    fileId: string;
    name: string;
    mime: string;
    sizeBytes: number;
  };
  createdAt: number;
  ttlAt: number;
}

export interface MemoryStats {
  configured: boolean;
  totalEntries?: number;
  byType?: Record<string, number>;
  avgConfidence?: number;
  avgImportance?: number;
}

/** System 装配 UI 快照（产品八层之 1）；与 harness/context/layer-snapshot 对齐。*/
export interface LayerRuntimeViewDto {
  id: 'wisdom' | 'persona' | 'skill' | 'knowledge' | 'cognition' | 'memory' | 'runtime';
  /** E8 装配位置；同 id 双实例时主行=system、附加行=snapshot（如 runtime 双份） */
  placement?: 'system' | 'snapshot';
  status: 'idle' | 'included' | 'empty' | 'dropped' | 'error' | 'unregistered';
  included: boolean;
  tokens: number;
  budgetTokens: number;
  priority: number;
  order: number;
  droppable: boolean;
  reason?: string;
  dropped?: string;
  sources?: string[];
  preview?: string;
  /** 层正文全文（includeLayerContent 时） */
  content?: string;
}

/** 消息插槽视图（turn_context 非 ContextLayer 槽：knowledge_grounding / session_attachments） */
export interface MessageSlotViewDto {
  tag: 'runtime_snapshot' | 'session_attachments' | 'knowledge_grounding';
  status: 'included' | 'empty';
  included: boolean;
  tokens: number;
  chars: number;
  meta?: Record<string, unknown>;
  preview?: string;
  /** 槽位正文全文（通常仅 REST；WS 广播前剥离） */
  content?: string;
}

export interface ContextLayersSnapshotDto {
  sessionId: string;
  assembledAt?: number;
  systemBudget: number;
  structureReserve?: number;
  usedTokens: number;
  /** 易变快照组实际使用 token（E8 分账；无 snapshot 层时缺省） */
  usedSnapshotTokens?: number;
  shares: Partial<Record<LayerRuntimeViewDto['id'], number>>;
  query?: string;
  layers: LayerRuntimeViewDto[];
  enabledLayerIds: LayerRuntimeViewDto['id'][];
  /** 消息插槽（易变组内非层槽位） */
  messageSlots?: MessageSlotViewDto[];
  /** 消息插槽实际使用 token（与 usedSnapshotTokens 分开记账） */
  usedSlotTokens?: number;
  fallback?: boolean;
  fallbackError?: string;
}

export interface ContextLayerHealthDto {
  agentId: string;
  configured: boolean;
  layers: Array<{
    id: LayerRuntimeViewDto['id'];
    registered: boolean;
    entries?: number;
    extra?: Record<string, number>;
    /** 显式降级注记（如 semantic_seeds_unavailable） */
    degraded?: string[];
  }>;
  summary: {
    skills?: number;
    memory?: number;
    knowledge?: number;
    wisdom?: number;
    cognitionNodes?: number;
    cognitionEdges?: number;
    personaLoaded?: boolean;
  };
}

export interface RunScopeViewDto {
  sessionId: string;
  agentId: string;
  runId?: string;
  agentRevision?: string;
  systemPromptChars?: number;
  systemPromptPreview?: string;
  systemPromptFull?: string;
  toolRuntime?: {
    sessionId: string;
    agentId: string;
    messagesCount: number;
    cwd?: string;
    isolation?: string;
    /** ops P4：特权部署标记（jail=none / full 档 / root·elevated）——UI 常驻 PRIVILEGED */
    privileged?: boolean;
  };
  resolvedModel?: {
    modelName?: string;
    providerId?: string;
    contextWindow?: number;
  };
  capturedAt: number;
}

export interface RunMessagesSummaryDto {
  count: number;
  byRole: Record<string, number>;
  /** 按归因 kind 计数（机器插槽与用户发言分开；WS 增量合并时可能缺省） */
  byKind?: Record<string, number>;
  systemPromptCount: number;
  contextSummaryCount: number;
  hiddenFromChatCount: number;
  chars: number;
  agentIds: string[];
}

export interface RunTimelineEventDto {
  type: string;
  timestamp: number;
  agentId?: string;
  toolCallId?: string;
  toolName?: string;
  hasError?: boolean;
  durationMs?: number;
  reason?: string;
  usage?: import('@octopi-agent/core/types/step.js').TokenUsage;
  /** F3 计时段（step.end 的 LLM 计时 / run.timing 的 wait/build/run_end 分段） */
  timing?: {
    stage?: string;
    waitMs?: number;
    buildMs?: number;
    durMs?: number;
    /** LLM 调用总耗时（step.end.llmTiming） */
    durationMs?: number;
    /** LLM 调用标识（可关联 model.call.end 行） */
    callId?: string;
    ttftMs?: number;
    reqChars?: number;
    toolChars?: number;
    outChars?: number;
    finishReason?: string;
    /** run.timing=run_end 附带 */
    loopEnd?: string;
    stopReason?: string;
    /** run.timing=context_ready 附带（sysChars 为稳定前缀规模，E8 后不含易变快照） */
    msgs?: number;
    sysChars?: number;
    groundingTokens?: number;
  };
}

export interface RunObservatorySnapshotDto {
  sessionId: string;
  agentId?: string;
  runId: string;
  scope: RunScopeViewDto;
  messagesSummary?: RunMessagesSummaryDto;
  llmSummary?: RunMessagesSummaryDto;
  llmEstimatedTokens?: number;
  /**
   * Guard / RunMetrics 投影）。
   * 权威类型：Observer `RunGuardMetricsView`（含 wrap-up / usageLedger）；
   * 传输上WS 增量合并可能只有子集，故用 Partial 防漂移。
   */
  guardMetrics?: Partial<import('@octopi-agent/engine/harness/observability/observer/types.js').RunGuardMetricsView>;
  messagesDiff?: {
    entryCount: number;
    finalCount: number;
    added: Array<{
      index: number;
      role: string;
      contentChars?: number;
      hiddenFromChat?: boolean;
      source?: string;
    }>;
    removedCount: number;
    notes: string;
  };
  lifecycle?: {
    startedAt?: number;
    endedAt?: number;
    endReason?: string;
    durationMs?: number;
    steps?: number;
    toolCalls?: number;
    error?: string;
  };
  timeline?: RunTimelineEventDto[];
  securityEvents?: Array<{
    type: string;
    timestamp: number;
    severity?: string;
    description?: string;
    source?: string;
    toolName?: string;
    action?: string;
    violationTypes?: string[];
    count?: number;
  }>;
  memoryActivity?: {
    stores: number;
    searches: number;
    storedOk: number;
    rejected: number;
    superseded: number;
    searchHits: number;
    entries: Array<{
      kind: 'store' | 'search';
      timestamp: number;
      toolName: string;
      success: boolean;
      memoryId?: string;
      memoryType?: string;
      status?: string;
      propositionPreview?: string;
      supersededId?: string | null;
      rejectReason?: string;
      query?: string;
      resultCount?: number;
    }>;
  };
  toolEffect?: {
    sessionId: string;
    agentId: string;
    runId?: string;
    cwd?: string;
    isolation?: string;
    /** ops P4：特权部署标记（同 toolRuntime.privileged） */
    privileged?: boolean;
    tools: Array<{ name: string; calls: number; errors: number; lastDurationMs?: number }>;
    undo?: {
      entries: number;
      truncated?: boolean;
      notReversedReason?: string;
      notReversedPaths?: number;
    };
    notes?: string[];
  };
  observer: { enabled: boolean; level: string; webPanel: boolean };
}

export interface RunMessageViewDto {
  index: number;
  role: 'user' | 'assistant' | 'system' | 'tool';
  agentId?: string;
  timestamp?: number;
  content?: unknown;
  toolCalls?: unknown[];
  toolResults?: unknown[];
  metadata?: Record<string, unknown>;
  hiddenFromChat?: boolean;
  /** 归因（机器插槽 vs 用户发言；权威类型 Observer `RunMessageAttribution`，UI 只渲染） */
  attribution?: import('@octopi-agent/engine/harness/observability/observer/types.js').RunMessageAttribution;
  contentChars?: number;
  contentPreview?: string;
}

export interface RunMessagesSnapshotDto {
  sessionId: string;
  agentId?: string;
  runId?: string;
  runCapturedAt?: number;
  view: 'workspace' | 'llm';
  phase: 'entry' | 'final';
  summary: RunMessagesSummaryDto;
  messages?: RunMessageViewDto[];
  notes?: string;
}

export interface ObserverStatusDto {
  enabled: boolean;
  level: string;
  webPanel: boolean;
  channels: Record<string, boolean>;
}

export interface MemoryQueryResult {
  configured: boolean;
  entries?: Array<{
    id: string;
    type: string;
    content: string;
    source: string;
    confidence: number;
    importance: number;
    tags: string[];
  }>;
}

export interface AgentEventEnvelope {
  type: string;
  timestamp?: number;
  agentId?: string;
  sessionId?: string;
  data?: Record<string, unknown>;
}

export interface ClientStreamChannelDto {
  streamId: string;
  direction: 'source' | 'sink';
  sampleHint?: string;
  owner: {
    sessionId: string;
    clientInstanceId: string;
    toolCallId?: string;
    toolName?: string;
  };
  status: 'open' | 'closed';
  openedAt: number;
  closedAt?: number;
  maxDurationMs?: number;
}

export interface WsEnvelope {
  type: string;
  sessionId?: string;
  messageId?: string;
  message?: string;
  /** 鉴权失败（error envelope）时的失效凭据类别（机器可读；缺省按 message 分类） */
  credential?: 'apiKey' | 'registryToken';
  agents?: AgentSummary[];
  event?: AgentEventEnvelope;
  state?: string;
  delivery?: 'continued' | 'followup' | 'run';
}

/** 鉴权失败的失效凭据类别 */
export type AuthFailureReason = 'apiKey' | 'registryToken' | 'unknown';

/** 鉴权失败事件负载（上层据此清陈旧凭据、回登录/填钥页，而非无限重连） */
export interface AuthFailureInfo {
  reason: AuthFailureReason;
  source: 'ws' | 'http';
  /** 失败连接的目标网关地址（上层比对当前 base，防误清「试验新地址」场景的在用钥） */
  baseUrl: string;
  /** 失败连接携带的 apiKey（调用方与当前存储比对，防误清正在试验的新钥） */
  failedApiKey?: string;
  /** 失败连接携带的 registryToken */
  failedRegistryToken?: string;
  /** 服务端错误文案 */
  message: string;
}

/**
 * 分类鉴权失败的失效凭据。
 *
 * @param message - 服务端错误文案（HTTP body error 或 WS error envelope message）
 * @param credentialHint - 服务端机器可读 credential 字段（WS 新契约；缺省按文案分类）
 * @returns 失效凭据类别
 */
export function classifyAuthFailure(message: string, credentialHint?: string): AuthFailureReason {
  if (credentialHint === 'apiKey' || credentialHint === 'registryToken') return credentialHint;
  if (/X-Registry-Token|registry[\s_-]?token/i.test(message)) return 'registryToken';
  if (/api[\s_-]?key/i.test(message) || /invalid token/i.test(message)) return 'apiKey';
  return 'unknown';
}

/** 全局鉴权失败出口（页面内多 client 实例共享；宿主注册一次统一处置） */
let globalAuthFailureHandler: ((info: AuthFailureInfo) => void) | null = null;

/**
 * 注册全局鉴权失败处理器（WS 4001 / HTTP 401 都会走到这里；每页面一个）。
 *
 * @param handler - 处理函数；null = 注销
 * @returns 注销函数
 */
export function setAuthFailureHandler(handler: ((info: AuthFailureInfo) => void) | null): () => void {
  globalAuthFailureHandler = handler;
  return () => {
    if (globalAuthFailureHandler === handler) globalAuthFailureHandler = null;
  };
}

export interface OctopiClientEvents {
  onConnectionState?: (state: ConnectionState) => void;
  onWelcome?: (agents: AgentSummary[]) => void;
  onAccepted?: (sessionId: string | undefined, messageId: string | undefined, delivery?: 'continued' | 'followup' | 'run') => void;
  onEvent?: (sessionId: string | undefined, event: AgentEventEnvelope) => void;
  onState?: (sessionId: string | undefined, state: string) => void;
  onError?: (error: Error) => void;
  /** 鉴权被网关明确拒绝（WS close 4001 / HTTP 401）：停重连、上报失效凭据 */
  onAuthFailure?: (info: AuthFailureInfo) => void;
}

// ──────────────────────────────────────
// Helpers
// ──────────────────────────────────────

function defaultNow(): number {
  return Date.now();
}

function normalizeBaseUrl(baseUrl: string): string {
  return baseUrl.replace(/\/+$/, '');
}

// ──────────────────────────────────────
// Config admin DTOs（arch/config-hot-reload.md §4）
// ──────────────────────────────────────

/** 脱敏后的密钥视图（绝不含明文） */
export interface RedactedSecretDto {
  configured: boolean;
  /** `${VAR}` 形态 → 变量名；明文 → 'literal'；未配置 → null */
  ref: string | null;
}

/** 脱敏后的 provider 视图 */
export interface RedactedProviderDto {
  name: string;
  baseUrl: string;
  api: string;
  models: Array<Record<string, unknown>>;
  timeoutSeconds?: number;
  apiKey: RedactedSecretDto;
  /** 插件 Provider 贡献 id；可选叠加在 api 之上 */
  plugin?: string;
  /** 插件自定义旋钮（非密钥；原样透传） */
  options?: Record<string, unknown>;
  /** 适配插件状态（配置页「适配插件」警告；无 plugin 键时缺省） */
  pluginState?: ProviderPluginStateDto;
}

/** 脱敏后的 embedding 视图（向量模型分区回显；apiKey 只回显形态） */
export interface RedactedEmbeddingDto {
  enabled?: boolean;
  type?: string;
  model?: string;
  baseUrl?: string;
  dimensions?: number;
  maxBatchSize?: number;
  timeoutMs?: number;
  supportsBatch?: boolean;
  path?: string;
  apiKeyHeader?: string;
  apiKeyPrefix?: string;
  vectorEngine?: string;
  apiKey: RedactedSecretDto;
  /** 兜底透传（防保存丢数据） */
  [extra: string]: unknown;
}

/** 脱敏后的 rerank 视图（重排模型分区回显；apiKey 只回显形态） */
export interface RedactedRerankDto {
  enabled?: boolean;
  type?: string;
  model?: string;
  baseUrl?: string;
  path?: string;
  topN?: number;
  timeoutMs?: number;
  apiKeyHeader?: string;
  apiKeyPrefix?: string;
  apiKey: RedactedSecretDto;
  /** 兜底透传（防保存丢数据） */
  [extra: string]: unknown;
}

/** 脱敏后的 decision 视图（决策模型分区回显；apiKey 只回显形态） */
export interface RedactedDecisionDto {
  enabled?: boolean;
  type?: string;
  model?: string;
  baseUrl?: string;
  path?: string;
  maxQuestions?: number;
  timeoutMs?: number;
  apiKeyHeader?: string;
  apiKeyPrefix?: string;
  apiKey: RedactedSecretDto;
  /** 兜底透传（防保存丢数据） */
  [extra: string]: unknown;
}

/** 模型配置视图 */
export interface ConfigModelsViewDto {
  providers: RedactedProviderDto[];
  level: Record<string, unknown>;
  /** 未配置时 null（检索走纯关键词） */
  embedding: RedactedEmbeddingDto | null;
  /** 未配置时 null（检索维持融合排序） */
  rerank: RedactedRerankDto | null;
  /** 未配置时 null（微决策走现有路径） */
  decision: RedactedDecisionDto | null;
  hash: string;
}

/** 适配插件状态（配置页「适配插件」警告；跳过+归因方案的数据面） */
export interface ProviderPluginStateDto {
  /** 适配插件的 provider 贡献 id（models.providers[].plugin） */
  ref: string;
  /** 归因到的插件 id（仅已归因时） */
  pluginId?: string;
  /** enabled = 正常；disabled/failed/not-installed = 该 provider 不会被加载 */
  state: 'enabled' | 'disabled' | 'failed' | 'not-installed';
  /** 简要原因（禁用/失败时） */
  reason?: string;
}

/** 热应用结果 */
/** agent 视图（P2） */
export interface ConfigAgentViewDto {
  id: string;
  persona: { name: string; description: string };
  model: unknown;
  effectMode: string;
  effectModeSource: 'agent' | 'global' | 'default';
  tools: { allow: string[]; deny: string[] };
  traits: string[];
  /** 工具工作目录（基目录；agents[].workspace 原文，`~` 形态不展开） */
  workspace: string;
  /** agent 级额外工作目录（effectPolicy.transactionRoots 原文；并入 allowRoots） */
  transactionRoots: string[];
  /** 是否存在 agent 级 effectPolicy 整段（逐键兜底下仅个别键自有；提示展示用） */
  hasOwnEffectPolicy: boolean;
}

/** agent 列表视图 */
export interface ConfigAgentsViewDto {
  agents: ConfigAgentViewDto[];
  /** 顶层 effectPolicy.transactionRoots（宿主缺省；agent 级目录与之并集生效） */
  globalTransactionRoots: string[];
  /** 顶层 effectPolicy.mode 缺省值（「继承全局」的实际去向；F-6 透明展示） */
  globalEffectMode: string;
  hash: string;
}

/** agent 角色模板（生成器） */
export interface AgentRolePresetDto {
  id: string;
  label: string;
  description: string;
  /** 展示名双语覆盖（缺译回落 label；同 i18n.LocalizedText） */
  labels?: Partial<Record<'zh' | 'en', string>>;
  /** 说明双语覆盖（缺译回落 description） */
  descriptions?: Partial<Record<'zh' | 'en', string>>;
  template: string;
  /** persona/ 补充件（四件套成员；创建时物化） */
  personaFiles?: Array<{ file: string; content: string }>;
  recommendedEffectMode: 'workspace' | 'project' | 'host' | 'untrusted';
  recommendedModelLevel?: string;
  recommendedTraits?: string[];
}

/** 角色模板渲染结果（服务端 renderRole 输出） */
export interface RenderedAgentRoleDto {
  agentsMd: string;
  personaFiles: Array<{ file: string; content: string }>;
  skills: Array<{ id: string; name: string; description: string; content: string; tools?: string[] }>;
  recommendedEffectMode: 'workspace' | 'project' | 'host' | 'untrusted';
  recommendedModelLevel?: string;
  recommendedTraits?: string[];
}

export interface ConfigApplyResultDto {
  hash: string;
  applied: 'hot' | 'next-run' | 'restart-required';
  affectedAgents: string[];
  backupPath: string;
  /** 运行时会忽略的未知键（告警不阻断；UI 提供手动清理） */
  warnings?: string[];
}

/** 配置段注册表登记项（镜像 engine ConfigSectionSpec——类型引用而非手抄，评审 M5） */
export type ConfigSectionSpecDto = ConfigSectionSpec;
/** 通用配置段视图（敏感叶子已脱敏为 '[redacted]'，回传占位 = 保持现值） */
export interface ConfigSectionViewDto {
  section: string;
  spec: ConfigSectionSpecDto;
  /** 段级 JSON Schema（通用表单数据源） */
  schema: Record<string, unknown> | undefined;
  /** 段现值（脱敏）；未设置为 null */
  value: unknown;
  hash: string;
}

/** 模型清单发现/连通测试结果 */
export interface DiscoverModelsResultDto {
  ok: boolean;
  models: Array<{ id: string; name?: string }>;
  error?: string;
  /** 连通已确认但清单拿不到（端点无 /models 路由）；models 为已配置清单 */
  degraded?: boolean;
  /** degraded 时的人类可读说明 */
  note?: string;
}

/** 共享能力模型分区（embedding/rerank/decision）连通测试结果 */
export interface ModelCapabilityTestResultDto {
  ok: boolean;
  /** 成功摘要（真实调用返回的关键值：向量维度 / 重排条数 / noul 概率） */
  detail?: string;
  /** 失败原因（配置校验或服务端错误） */
  error?: string;
}

/** provider 预设条目（生成器/表单默认值） */
/** provider 预设条目（生成器/表单默认值） */
export interface ModelPresetDto {
  id: string;
  label: string;
  /** 展示名本地化（缺省回落 label） */
  labels?: Record<string, string>;
  /** 内置协议；与 plugin 可叠加（plugin 在协议族上做方言；纯内置 provider 无 plugin） */
  api?: 'openai-completions' | 'anthropic-messages';
  /** 插件 Provider 贡献 id；可选叠加在 api 之上 */
  plugin?: string;
  baseUrl: string;
  apiKeyEnvHint: string;
  docsUrl?: string;
  models: Array<{
    id: string;
    name: string;
    reasoning?: boolean;
    input?: Array<'text' | 'image' | 'audio' | 'video'>;
    contextWindow?: number;
    maxTokens?: number;
  }>;
  /**
   * 额外接入方式（标准 API 恒为第一项 `standard`，由服务端合成）。
   * 选中一条即以该条的 baseUrl/api/models 覆盖表单；未给字段回落 standard。
   */
  accessModes?: Array<{
    id: string;
    label: string;
    labels?: Record<string, string>;
    api?: 'openai-completions' | 'anthropic-messages';
    plugin?: string;
    baseUrl: string;
    apiKeyEnvHint?: string;
    keyHints?: Record<string, string>;
    notes?: Record<string, string>;
    docsUrl?: string;
    models?: Array<{
      id: string;
      name: string;
      reasoning?: boolean;
      input?: Array<'text' | 'image' | 'audio' | 'video'>;
      contextWindow?: number;
      maxTokens?: number;
    }>;
  }>;
  custom?: boolean;
}

async function parseJsonResponse<T = unknown>(response: Response): Promise<T> {
  if (!response.ok) {
    const text = await response.text().catch(() => '');
    // 服务端错误契约是 {ok:false,error}：优先透出 error 文案，避免调用方裸吐 JSON
    let message = text || response.statusText;
    let diagnosticId: string | undefined;
    try {
      const parsed = JSON.parse(text) as { error?: unknown; diagnosticId?: unknown };
      if (typeof parsed.error === 'string') message = parsed.error;
      if (typeof parsed.diagnosticId === 'string') diagnosticId = parsed.diagnosticId;
    } catch {
      // 非 JSON 错误体（代理页/网关截断）：保持原文
    }
    // 诊断 ID 随错误文本透出（错误通道是纯字符串；与 adapter.ts 写入侧同一
    // 约定形态，webui 经 diagnosticIdFor 提取展示，与网关日志对账）
    if (diagnosticId) message = `${message} 诊断 ID：${diagnosticId}`;
    throw new Error(`HTTP ${response.status}: ${message}`);
  }

  return response.json() as Promise<T>;
}

// ──────────────────────────────────────
// Client
// ──────────────────────────────────────

/** 浏览器引擎就绪状态（GET /browser/engines） */
export interface BrowserEngineStatusDto {
  engine: string;
  ready: boolean;
  detail: string;
}

/** 浏览器安装任务视图（POST install 返回；GET install/:jobId 轮询） */
export interface BrowserInstallJobDto {
  id: string;
  engine: string;
  status: 'running' | 'done' | 'failed';
  startedAt: string;
  finishedAt?: string;
  detail?: string;
  lines: string[];
  truncated: boolean;
}

/** 服务重启预检行：在途 Run 的会话（409 载荷与确认清单） */
export interface ServiceRestartRunningSessionDto {
  sessionId: string;
  /** 在途 Run 归属 agent（同会话多 agent 时并列） */
  agentIds: string[];
  /** 会话标题（无标题为 null） */
  title: string | null;
  /** 该会话在途 Run 数 */
  runCount: number;
}

/** 服务重启受理结果（POST /service/restart） */
export type ServiceRestartResultDto =
  /** 重启已安排（服务即将退出并拉起新实例） */
  | { status: 'restarting' }
  /** 在途 Run 会话未被确认——带清单再确认后重试 */
  | { status: 'runs_active'; runningSessions: ServiceRestartRunningSessionDto[] }
  /**
   * HTTP 503：部署未接线重启能力 / 无认证部署，或服务暂不可达（如反代瞬时 503）。
   * error 为服务端原因原文；调用方可凭前缀（`service_restart_*`）区分永久/瞬时，
   * 未区分前一律按可重试处理（按钮保持可再点）。
   */
  | { status: 'unavailable'; error: string };

export class OctopiClient {
  private options: Required<Pick<OctopiClientOptions, 'wsPath' | 'restPath' | 'autoReconnect' | 'reconnectBaseDelayMs' | 'reconnectMaxDelayMs' | 'now'>> & OctopiClientOptions;
  private baseUrl: string;
  private restBase: string;

  private ws: WebSocket | null = null;
  private connectionState: ConnectionState = 'idle';
  private reconnectAttempt = 0;
  private reconnectTimer: ReturnType<typeof setTimeout> | null = null;
  private intentionalClose = false;
  private lastWelcomeAgents: AgentSummary[] = [];
  /** WS 鉴权拒绝前的最后一条 error envelope（close 4001 归因用） */
  private lastWsAuthMessage: { message: string; credential?: 'apiKey' | 'registryToken' } | null = null;

  private readonly listeners: OctopiClientEvents = {};

  constructor(options: OctopiClientOptions) {
    this.baseUrl = normalizeBaseUrl(options.baseUrl);
    this.restBase = `${this.baseUrl}${options.restPath ?? '/api/v1'}`;

    this.options = {
      ...options,
      baseUrl: this.baseUrl,
      wsPath: options.wsPath ?? '/ws',
      restPath: options.restPath ?? '/api/v1',
      autoReconnect: options.autoReconnect ?? true,
      reconnectBaseDelayMs: options.reconnectBaseDelayMs ?? 500,
      reconnectMaxDelayMs: options.reconnectMaxDelayMs ?? 10_000,
      now: options.now ?? defaultNow,
    };
  }

  // ──────────────────────────────────
  // Public API: REST
  // ──────────────────────────────────

  async health(): Promise<{
    status: string;
    agents: AgentSummary[];
    /** 适配插件问题（跳过+归因方案响亮面；配置不可读时服务端降级空表） */
    providerPluginIssues?: Array<{
      provider: string;
      ref: string;
      pluginId?: string;
      state: 'enabled' | 'disabled' | 'failed' | 'not-installed';
      reason?: string;
    }>;
    /** ops P4：特权部署状态（UI 常驻 PRIVILEGED 标记数据源） */
    privileged?: { active: boolean; reasons: string[] };
    /** Knowledge 运行时状态（WebUI 生命周期标记的 seed/重连同步源） */
    knowledge?: 'starting' | 'disabled' | 'ready' | 'degraded';
    /** 本实例启动时刻（epoch ms）：重启恢复判定区分新旧实例（缺省 = 旧服务端不提供） */
    startedAt?: number;
  }> {
    const data = await this.getJson('/health');
    return {
      status: String(data?.data?.status ?? data?.status ?? 'unknown'),
      agents: (data?.data?.agents as AgentSummary[]) ?? [],
      privileged: (data?.data?.privileged as { active: boolean; reasons: string[] } | undefined) ?? undefined,
      knowledge: (data?.data?.knowledge as 'starting' | 'disabled' | 'ready' | 'degraded' | undefined) ?? undefined,
      startedAt: (data?.data?.startedAt as number | undefined) ?? undefined,
    };
  }

  async getAgents(): Promise<AgentSummary[]> {
    const data = await this.getJson('/agents');
    return (data?.data as AgentSummary[]) ?? [];
  }

  /**
   * 模型目录（provider 全量模型 + agent 默认 + levels）
   */
  async getModels(): Promise<ModelCatalog> {
    const data = await this.getJson('/models');
    return (data?.data as ModelCatalog) ?? { models: [], agents: [] };
  }

  /** 对话斜杠命令目录 */
  async getCommands(): Promise<CommandCatalogItemDto[]> {
    const data = await this.getJson('/commands');
    return (data?.data as CommandCatalogItemDto[] | undefined) ?? [];
  }

  /** 系统问题）*/
  async listIssues(status?: 'open' | 'resolved' | 'dismissed'): Promise<Array<{
    id: string;
    domain: string;
    code: string;
    severity: string;
    title: string;
    detail: string;
    status: string;
  }>> {
    const qs = status ? `?status=${encodeURIComponent(status)}` : '';
    const data = await this.getJson(`/issues${qs}`);
    return (data?.data as Array<{
      id: string;
      domain: string;
      code: string;
      severity: string;
      title: string;
      detail: string;
      status: string;
    }>) ?? [];
  }

  async dismissIssue(id: string): Promise<void> {
    await this.postJson(`/issues/${encodeURIComponent(id)}/dismiss`, {});
  }

  /**
   * 查询 session 当前模型
   */
  async getSessionModel(sessionId: string, agentId?: string): Promise<SessionModelView | null> {
    const qs = agentId ? `?agentId=${encodeURIComponent(agentId)}` : '';
    const data = await this.getJson(`/sessions/${encodeURIComponent(sessionId)}/model${qs}`);
    return (data?.data as SessionModelView | null | undefined) ?? null;
  }

  /**
   * 设置 session 模型（null = 恢复 agent 默认）
   */
  async setSessionModel(
    sessionId: string,
    model: string | null,
    agentId?: string,
  ): Promise<SessionModelView> {
    const data = await this.postJson(`/sessions/${encodeURIComponent(sessionId)}/model`, {
      model,
      ...(agentId ? { agentId } : {}),
    });
    return data?.data as SessionModelView;
  }

  /**
   * 手动结构压缩（不依赖 contextWindow）
   */
  async compactSession(sessionId: string, agentId?: string): Promise<{
    ok: boolean;
    compacted: boolean;
    reason?: string;
    tokensBefore: number;
    tokensAfter?: number;
    /** 当前上下文大小快照（显示槽；tokens 与 tokensAfter 同值同源） */
    contextSize?: import('@octopi-agent/engine/harness/context/types.js').ContextSizeSnapshot;
    summary?: string;
  }> {
    const data = await this.postJson(`/sessions/${encodeURIComponent(sessionId)}/compact`, {
      ...(agentId ? { agentId } : {}),
    });
    return data?.data;
  }

  async getProviders(): Promise<ProviderSummary[]> {
    const data = await this.getJson('/providers');
    return (data?.data as ProviderSummary[]) ?? [];
  }

  /** 浏览器引擎就绪状态（设置页状态卡） */
  async getBrowserEngines(): Promise<BrowserEngineStatusDto[]> {
    const data = await this.getJson('/browser/engines');
    return (data?.data as BrowserEngineStatusDto[]) ?? [];
  }

  /** 启动引擎安装任务（异步：立即返回任务，输出用 pollBrowserInstall 轮询） */
  async installBrowserEngine(engine: string): Promise<BrowserInstallJobDto> {
    const data = await this.postJson(
      `/browser/engines/${encodeURIComponent(engine)}/install`,
      {},
    );
    return data?.data as BrowserInstallJobDto;
  }

  /** 轮询安装任务（进度输出追加在 lines；truncated=输出曾超上限被裁剪） */
  async pollBrowserInstall(jobId: string): Promise<BrowserInstallJobDto | null> {
    const data = await this.getJson(
      `/browser/engines/install/${encodeURIComponent(jobId)}`,
    );
    return (data?.data as BrowserInstallJobDto | undefined) ?? null;
  }

  /** 当前 browser.engine + 配置 hash（设置页引擎下拉） */
  async getBrowserConfig(): Promise<{ engine: string; hash: string }> {
    const data = await this.getJson('/config/browser');
    return (data?.data as { engine: string; hash: string }) ?? { engine: 'auto', hash: '' };
  }

  /** 切换 browser.engine（hash 乐观锁；新 run 生效） */
  async setBrowserEngine(
    engine: string,
    hash: string,
  ): Promise<{ hash: string; applied: string; warnings?: string[] }> {
    const data = await this.putJson('/config/browser/engine', { engine, hash });
    return data?.data as { hash: string; applied: string; warnings?: string[] };
  }

  async listSessions(agentId?: string): Promise<SessionSummary[]> {
    const query = agentId ? `?agentId=${encodeURIComponent(agentId)}` : '';
    const data = await this.getJson(`/sessions${query}`);
    const sessions = (data?.data as SessionSummary[]) ?? [];
    // 兜底：确保 lastInteractionAt 始终为有效时间戳
    return sessions.map((s) => ({
      ...s,
      lastInteractionAt: s.lastInteractionAt ?? s.updatedAt ?? s.createdAt ?? Date.now(),
    }));
  }

  /** 直接子会话列表（委派 spawnBy 归属，D7；时间倒序，含 running 投影） */
  async listChildSessions(parentSessionId: string): Promise<SessionSummary[]> {
    const data = await this.getJson(`/sessions/${encodeURIComponent(parentSessionId)}/children`);
    return (data?.data as SessionSummary[]) ?? [];
  }

  async createSession(options: {
    agentId: string;
    sessionId?: string;
    metadata?: Record<string, unknown>;
    /** 会话级模型（`provider/model` 或裸名）；写入 session.metadata.model */
    model?: string;
  }): Promise<SessionSummary> {
    const data = await this.postJson('/sessions', options);
    return data?.data as SessionSummary;
  }

  /**
   * 从历史切前缀新建分支会话。
   * `beforeIndex` 为 session.messages 绝对下标；新会话含 `[0, beforeIndex)`，不含该条。
   */
  async branchSession(
    sessionId: string,
    options: { beforeIndex: number; agentId?: string },
  ): Promise<SessionSummary> {
    const data = await this.postJson(
      `/sessions/${encodeURIComponent(sessionId)}/branch`,
      options,
    );
    return data?.data as SessionSummary;
  }

  /**
   * 从 fromIndex 起截断（含），用于「编辑重发」：丢掉被中止轮的用户输入与残片。
   */
  async truncateMessagesFrom(
    sessionId: string,
    fromIndex: number,
  ): Promise<{
    messageCount: number;
    fileEffects?: {
      discarded: Array<{ path: string; action: 'deleted' | 'restored' }>;
      keptUserEdits: Array<{ path: string; reason: string }>;
      notReversed?: {
        reason: string;
        created?: string[];
        modified?: string[];
        deleted?: string[];
      };
      truncated?: boolean;
      entries: number;
    };
  }> {
    const data = await this.postJson(
      `/sessions/${encodeURIComponent(sessionId)}/messages/truncate`,
      { fromIndex },
    );
    return data?.data as {
      messageCount: number;
      fileEffects?: {
        discarded: Array<{ path: string; action: 'deleted' | 'restored' }>;
        keptUserEdits: Array<{ path: string; reason: string }>;
        notReversed?: {
          reason: string;
          created?: string[];
          modified?: string[];
          deleted?: string[];
        };
        truncated?: boolean;
        entries: number;
      };
    };
  }

  async getSession(sessionId: string): Promise<SessionView> {
    const data = await this.getJson(`/sessions/${encodeURIComponent(sessionId)}`);
    return data?.data as SessionView;
  }

  /** 手动重命名会话标题（titleSource=user，不被自动摘要覆盖） */
  async renameSession(sessionId: string, title: string): Promise<SessionSummary> {
    const data = await this.patchJson(`/sessions/${encodeURIComponent(sessionId)}`, { title });
    return data?.data as SessionSummary;
  }

  /** 置顶 / 取消置顶会话（写 SessionMeta.pinnedAt） */
  async setSessionPinned(sessionId: string, pinned: boolean): Promise<SessionSummary> {
    const data = await this.patchJson(`/sessions/${encodeURIComponent(sessionId)}`, { pinned });
    return data?.data as SessionSummary;
  }

  /** 移入回收站（软删：整组封存为 trashed，TTL 内可恢复；Run 在途时服务端返回 409） */
  async deleteSession(
    sessionId: string,
  ): Promise<{ sealed: number; purgeAt: number | null }> {
    const data = await this.deleteJson(`/sessions/${encodeURIComponent(sessionId)}`);
    return data?.data as { sealed: number; purgeAt: number | null };
  }

  /** 手动归档会话（永久封存，可恢复；spawnBy 子会话级联整组） */
  async archiveSession(sessionId: string): Promise<{ sealed: number }> {
    const data = await this.postJson(`/sessions/${encodeURIComponent(sessionId)}/archive`, {});
    return data?.data as { sealed: number };
  }

  /** 列出封存条目（归档/回收站） */
  async listArchives(state?: 'archived' | 'trashed'): Promise<ArchiveEntryInfoDto[]> {
    const query = state ? `?state=${encodeURIComponent(state)}` : '';
    const data = await this.getJson(`/archives${query}`);
    return data?.data as ArchiveEntryInfoDto[];
  }

  /** 恢复封存会话（级联组整组解封回热库；warnings 显式降级说明） */
  async restoreArchive(
    sessionId: string,
  ): Promise<{ restored: string[]; warnings: string[] }> {
    const data = await this.postJson(`/archives/${encodeURIComponent(sessionId)}/restore`, {});
    return data?.data as { restored: string[]; warnings: string[] };
  }

  /** 彻底删除封存会话（不可逆；服务端要求 confirm=true，本方法已带） */
  async purgeArchive(
    sessionId: string,
  ): Promise<{ purged: string[]; warnings: string[] }> {
    const data = await this.deleteJson(
      `/archives/${encodeURIComponent(sessionId)}?confirm=true`,
    );
    return data?.data as { purged: string[]; warnings: string[] };
  }

  /** 清空回收站（批量彻底删除全部 trashed 条目；服务端要求 confirm=true，本方法已带） */
  async emptyTrash(): Promise<{ purged: string[]; bytes: number; warnings: string[] }> {
    const data = await this.deleteJson('/archives?state=trashed&confirm=true');
    return data?.data as { purged: string[]; bytes: number; warnings: string[] };
  }

  /** 导出封存包（原始 .tar.gz 字节；含回收站条目——TTL 前抢救用） */
  async exportArchive(sessionId: string): Promise<Uint8Array> {
    const response = await fetch(
      `${this.restBase}/archives/${encodeURIComponent(sessionId)}/export`,
      { headers: this.buildHeaders() },
    );
    if (!response.ok) {
      let message = `export archive failed: HTTP ${response.status}`;
      try {
        const body = (await response.json()) as { error?: string };
        if (body?.error) message = body.error;
      } catch {
        // 非 JSON 错误体：保留状态码信息
      }
      throw new Error(message);
    }
    return new Uint8Array(await response.arrayBuffer());
  }

  /** Session temporary effect roots (append-only, session lifetime) */
  async getSessionEffectRoots(sessionId: string): Promise<{
    sessionId: string;
    temporaryRoots: string[];
    configuredRoots: string[];
    mode?: string;
  }> {
    const data = await this.getJson(
      `/sessions/${encodeURIComponent(sessionId)}/effect-roots`,
    );
    return data?.data as {
      sessionId: string;
      temporaryRoots: string[];
      configuredRoots: string[];
      mode?: string;
    };
  }

  /** Append a session-temporary transaction root (absolute path) */
  async addSessionEffectRoot(
    sessionId: string,
    path: string,
  ): Promise<{ temporaryRoots: string[] }> {
    const data = await this.postJson(
      `/sessions/${encodeURIComponent(sessionId)}/effect-roots`,
      { path },
    );
    return data?.data as { temporaryRoots: string[] };
  }

  /** 结构化 git 状态（WebUI Git 页签轮询；只读，path 必须在会话 roots 内） */
  async getSessionGitStatus(
    sessionId: string,
    path: string,
    maxEntries?: number,
  ): Promise<GitStatusView> {
    const params = new URLSearchParams({ path });
    if (maxEntries !== undefined) params.set('maxEntries', String(maxEntries));
    const data = await this.getJson(
      `/sessions/${encodeURIComponent(sessionId)}/git-status?${params.toString()}`,
    );
    return data?.data as GitStatusView;
  }

  /** Remove one session-temporary transaction root */
  async removeSessionEffectRoot(
    sessionId: string,
    path: string,
  ): Promise<{ temporaryRoots: string[] }> {
    const qs = `?path=${encodeURIComponent(path)}`;
    const data = await this.deleteJson(
      `/sessions/${encodeURIComponent(sessionId)}/effect-roots${qs}`,
    );
    return data?.data as { temporaryRoots: string[] };
  }

  /** 会话附件列表 */
  async listSessionAttachments(sessionId: string): Promise<SessionAttachmentDto[]> {
    const data = await this.getJson(`/sessions/${encodeURIComponent(sessionId)}/attachments`);
    return (data?.data as SessionAttachmentDto[]) ?? [];
  }

  /** 会话附件限额（服务端生效值） */
  async getSessionAttachmentLimits(sessionId: string): Promise<SessionAttachmentLimitsDto> {
    const data = await this.getJson(
      `/sessions/${encodeURIComponent(sessionId)}/attachments/limits`,
    );
    // 线上 JSON 不可信：逐字段校验有限正数后构造 DTO，坏载荷抛错让调用方降级
    // （面板隐藏用量行），绝不把缺字段对象当完整 DTO 渲染出 NaN
    const raw = data?.data as Record<string, unknown> | undefined;
    const pick = (v: unknown): number => {
      if (typeof v !== 'number' || !Number.isFinite(v) || v <= 0) {
        throw new Error('invalid attachment limits payload');
      }
      return v;
    };
    return {
      maxFiles: pick(raw?.maxFiles),
      maxFileBytes: pick(raw?.maxFileBytes),
      maxTotalBytes: pick(raw?.maxTotalBytes),
    };
  }

  /** 上传会话附件（base64 或 utf8 text） */
  async uploadSessionAttachments(
    sessionId: string,
    files: Array<{ name: string; mime?: string; dataBase64?: string; text?: string }>,
  ): Promise<SessionAttachmentDto[]> {
    const data = await this.postJson(`/sessions/${encodeURIComponent(sessionId)}/attachments`, {
      files,
    });
    return (data?.data as SessionAttachmentDto[]) ?? [];
  }

  /** 删除会话附件 */
  async deleteSessionAttachment(sessionId: string, attachmentId: string): Promise<void> {
    await this.deleteJson(
      `/sessions/${encodeURIComponent(sessionId)}/attachments/${encodeURIComponent(attachmentId)}`,
    );
  }

  /** 归入项目 */
  async promoteSessionAttachment(
    sessionId: string,
    attachmentId: string,
    body: { projectKey: string; targetSourceId?: string },
  ): Promise<{ attachment: SessionAttachmentDto; targetPath: string }> {
    const data = await this.postJson(
      `/sessions/${encodeURIComponent(sessionId)}/attachments/${encodeURIComponent(attachmentId)}/promote`,
      body,
    );
    return data?.data as { attachment: SessionAttachmentDto; targetPath: string };
  }

  /** 升为可检索（注册 session Knowledge source + ingest） */
  async makeAttachmentSearchable(
    sessionId: string,
    attachmentId: string,
  ): Promise<{ attachment: SessionAttachmentDto; sourceId: string; status: string }> {
    const data = await this.postJson(
      `/sessions/${encodeURIComponent(sessionId)}/attachments/${encodeURIComponent(attachmentId)}/make-searchable`,
      {},
    );
    return data?.data as { attachment: SessionAttachmentDto; sourceId: string; status: string };
  }

  async getSessionMessages(
    sessionId: string,
    options?: {
      limit?: number;
      cursor?: string;
      direction?: 'forward' | 'backward';
    },
  ): Promise<MessagePage> {
    const params = new URLSearchParams();
    if (options?.limit) params.set('limit', String(options.limit));
    if (options?.cursor) params.set('cursor', options.cursor);
    if (options?.direction) params.set('direction', options.direction);
    const qs = params.toString();
    const data = await this.getJson(`/sessions/${encodeURIComponent(sessionId)}/messages${qs ? `?${qs}` : ''}`);
    return (data?.data as MessagePage) ?? { messages: [] };
  }

  /**
   * 会话全部 user 角色消息记录（turn 定位索引用轻量投影）。
   * 返回原始 MessageRecord（含 metadata），语义分类由 ConversationAdapter 统一执行。
   */
  async getSessionUserMessages(sessionId: string): Promise<{ messages: MessageRecord[] }> {
    const data = await this.getJson(`/sessions/${encodeURIComponent(sessionId)}/user-messages`);
    return (data?.data as { messages: MessageRecord[] }) ?? { messages: [] };
  }

  /**
   * 会话任务列表（只读）
   */
  async getSessionTasks(sessionId: string, options?: { agentId?: string }): Promise<SessionTaskView[]> {
    const params = new URLSearchParams();
    if (options?.agentId) params.set('agentId', options.agentId);
    const qs = params.toString();
    const data = await this.getJson(
      `/sessions/${encodeURIComponent(sessionId)}/tasks${qs ? `?${qs}` : ''}`,
    );
    return (data?.data as SessionTaskView[]) ?? [];
  }

  /**
   * 会话日程列表（UI 投影）
   */
  async getSessionSchedules(sessionId: string): Promise<SessionScheduleView[]> {
    const data = await this.getJson(
      `/sessions/${encodeURIComponent(sessionId)}/schedules`,
    );
    return (data?.data as SessionScheduleView[]) ?? [];
  }

  /**
   * 日程控制：cancel / pause / resume
   */
  async controlSchedule(
    sessionId: string,
    scheduleId: string,
    action: 'cancel' | 'pause' | 'resume',
    reason?: string,
  ): Promise<{ id: string; status: string; nextFireAt: number; runCount: number }> {
    const data = await this.postJson(
      `/sessions/${encodeURIComponent(sessionId)}/schedules/${encodeURIComponent(scheduleId)}/${action}`,
      reason ? { reason } : {},
    );
    return data?.data as {
      id: string;
      status: string;
      nextFireAt: number;
      runCount: number;
    };
  }

  // ── 配置驱动定时任务（arch/jobs.md）──
  // DTO 镜像 engine `activation/jobs/types.ts`（本 SDK 依赖自包含；形状变更须同步，勿静默漂移）

  /** 任务列表项（声明 + 运行投影） */
  async listJobs(): Promise<{
    jobs: JobListItemDto[];
    errors: Array<{ path: string; error: string }>;
  }> {
    const data = await this.getJson('/jobs');
    return (
      (data?.data as { jobs: JobListItemDto[]; errors: Array<{ path: string; error: string }> }) ?? {
        jobs: [],
        errors: [],
      }
    );
  }

  /** 任务详情（含 hash，供乐观锁编辑） */
  async getJob(id: string): Promise<JobDetailDto> {
    const data = await this.getJson(`/jobs/${encodeURIComponent(id)}`);
    return data?.data as JobDetailDto;
  }

  /** 新建任务 */
  async createJob(input: JobInputDto): Promise<JobDetailDto> {
    const data = await this.postJson('/jobs', input);
    return data?.data as JobDetailDto;
  }

  // ── 通知端点（arch/notification-endpoints.md §3.2；DTO 镜像 gateway endpointSummary，形状变更须同步）──

  /** 渠道实例列表（脱敏投影 + hash 乐观锁） */
  async listChannelInstances(): Promise<{
    channels: ChannelInstanceSummaryDto[];
    hash: string;
  }> {
    const data = await this.getJson('/channels/instances');
    const view = data?.data as { channels?: ChannelInstanceSummaryDto[]; hash?: string } | undefined;
    if (!view || !Array.isArray(view.channels) || typeof view.hash !== 'string') {
      throw new Error('channel_list_invalid: malformed response from /channels/instances');
    }
    return { channels: view.channels, hash: view.hash };
  }

  /** 通知审计记录（发送/配对时间线只读投影；audit/notifications.jsonl 尾部，无配对码材料） */
  async listNotificationAuditLog(limit = 200): Promise<NotificationAuditRecordDto[]> {
    const data = await this.getJson(`/notifications/audit?limit=${encodeURIComponent(limit)}`);
    const rows = data?.data;
    if (!Array.isArray(rows)) {
      throw new Error('notification_audit_invalid: malformed response from /notifications/audit');
    }
    return rows as NotificationAuditRecordDto[];
  }

  /** 新建渠道实例（secret=明文→凭证库；写后 restartRequired） */
  async createChannelInstance(
    input: ChannelInstanceInputDto,
  ): Promise<ChannelInstanceWriteResultDto> {
    const data = await this.postJson('/channels/instances', input);
    return data?.data as ChannelInstanceWriteResultDto;
  }

  /** 更新渠道实例（name 不可改；省略字段不动） */
  async updateChannelInstance(
    name: string,
    input: ChannelInstanceUpdateDto,
  ): Promise<ChannelInstanceWriteResultDto> {
    const data = await this.patchJson(`/channels/instances/${encodeURIComponent(name)}`, input);
    return data?.data as ChannelInstanceWriteResultDto;
  }

  /** 发起渠道实例配对（管理面；qrContent=扫码目标非密钥；无 pair 能力 → 400 channel_not_pairable） */
  async pairChannelInstance(name: string): Promise<ChannelPairingResultDto> {
    const data = await this.postJson(`/channels/instances/${encodeURIComponent(name)}/pair`, {});
    return data?.data as ChannelPairingResultDto;
  }

  /** 端点 target 选择器数据源（只读）：渠道实例的最近入站会话（新→旧）；无 SPI 的渠道为空数组 */
  async listChannelConversations(name: string): Promise<ChannelConversationDto[]> {
    const data = await this.getJson(`/channels/instances/${encodeURIComponent(name)}/conversations`);
    const conversations = (data?.data as { conversations?: unknown } | undefined)?.conversations;
    // 契约漂移 fail-loud：缺字段/非数组 = 服务端形变，不冒充「无数据」（review F8）；
    // 合法空数组才是「无最近会话」
    if (!Array.isArray(conversations)) {
      throw new Error('channel_conversations_contract: response missing data.conversations array');
    }
    return conversations as ChannelConversationDto[];
  }

  /** 删除渠道实例（引用检查：有端点引用即 409；expectedHash 乐观锁可选） */
  async deleteChannelInstance(
    name: string,
    expectedHash?: string,
  ): Promise<ChannelInstanceWriteResultDto> {
    const data = await this.deleteJson(
      `/channels/instances/${encodeURIComponent(name)}${
        expectedHash ? `?expectedHash=${encodeURIComponent(expectedHash)}` : ''
      }`,
    );
    return data?.data as ChannelInstanceWriteResultDto;
  }

  /** 渠道实例体检（适配器 check() 活探针；未注册=not_active） */
  async checkChannelInstance(
    name: string,
  ): Promise<{ name: string; state: string; detail?: string }> {
    const data = await this.postJson(
      `/channels/instances/${encodeURIComponent(name)}/check`,
      {},
    );
    return data?.data as { name: string; state: string; detail?: string };
  }

  /** 回复收件箱（arch/outbound-messaging.md §5「管理面可见」）：回复记录只读投影。
   *  未认证时 contentRedacted=true（正文/展示名不出）；errors = 损坏行上浮（不静默消失）。 */
  async listNotificationReplies(opts?: {
    endpointId?: string;
    ref?: string;
    includeConsumed?: boolean;
    limit?: number;
  }): Promise<{ replies: NotificationReplyDto[]; errors: string[] }> {
    const params = new URLSearchParams();
    if (opts?.endpointId) params.set('endpointId', opts.endpointId);
    if (opts?.ref) params.set('ref', opts.ref);
    if (opts?.includeConsumed) params.set('includeConsumed', 'true');
    if (opts?.limit !== undefined) params.set('limit', String(opts.limit));
    const qs = params.toString();
    const data = await this.getJson(`/notifications/replies${qs === '' ? '' : `?${qs}`}`);
    const view = data?.data as { replies?: unknown; errors?: unknown } | undefined;
    if (!view || !Array.isArray(view.replies) || !Array.isArray(view.errors)) {
      throw new Error('notification_replies_invalid: malformed response from /notifications/replies');
    }
    return view as { replies: NotificationReplyDto[]; errors: string[] };
  }

  /** 端点列表（通知选择器 / 集成页数据源）；响应缺 data.endpoints 时 fail-loud（不静默当空）。
   *  errors = 损坏端点文件的上浮错误（fail-loud，不静默消失）——透传给调用方展示。 */
  async listNotificationEndpoints(): Promise<{
    endpoints: EndpointSummaryDto[];
    errors: Array<{ path: string; error: string }>;
  }> {
    const data = await this.getJson('/notifications/endpoints');
    const view = data?.data as
      | { endpoints?: EndpointSummaryDto[]; errors?: Array<{ path: string; error: string }> }
      | undefined;
    if (!view || !Array.isArray(view.endpoints)) {
      throw new Error('endpoint_list_invalid: malformed response from /notifications/endpoints');
    }
    return { endpoints: view.endpoints, errors: Array.isArray(view.errors) ? view.errors : [] };
  }

  /** 端点详情（含 hash 供乐观锁） */
  async getNotificationEndpoint(id: string): Promise<EndpointSummaryDto> {
    const data = await this.getJson(`/notifications/endpoints/${encodeURIComponent(id)}`);
    return data?.data as EndpointSummaryDto;
  }

  /** 新建端点（self：配对初始 unpaired，配对生效后可被 jobs 通知使用；peer：创建即授权） */
  async createNotificationEndpoint(input: EndpointInputDto): Promise<EndpointSummaryDto> {
    const data = await this.postJson('/notifications/endpoints', input);
    return data?.data as EndpointSummaryDto;
  }

  /** 更新端点（expectedHash 乐观锁；改 channel/target 自动作废重配） */
  async updateNotificationEndpoint(
    id: string,
    changes: Partial<EndpointInputDto>,
    expectedHash?: string,
  ): Promise<EndpointSummaryDto> {
    const data = await this.patchJson(`/notifications/endpoints/${encodeURIComponent(id)}`, {
      ...changes,
      expectedHash,
    });
    return data?.data as EndpointSummaryDto;
  }

  /** 删除端点 */
  async deleteNotificationEndpoint(id: string, expectedHash?: string): Promise<void> {
    await this.deleteJson(
      `/notifications/endpoints/${encodeURIComponent(id)}${
        expectedHash ? `?expectedHash=${encodeURIComponent(expectedHash)}` : ''
      }`,
    );
  }

  /** 发起配对（配对码经渠道发到目标；响应不含码） */
  async requestNotificationEndpointPairing(
    id: string,
  ): Promise<{ endpointId: string; expiresAt: number }> {
    const data = await this.postJson(
      `/notifications/endpoints/${encodeURIComponent(id)}/pairing`,
      {},
    );
    return data?.data as { endpointId: string; expiresAt: number };
  }

  /** 回填配对码（成功 → 端点生效） */
  async verifyNotificationEndpointPairing(id: string, code: string): Promise<EndpointSummaryDto> {
    const data = await this.putJson(
      `/notifications/endpoints/${encodeURIComponent(id)}/pairing`,
      { code },
    );
    return data?.data as EndpointSummaryDto;
  }

  /** 测试发送（人工样例信；配对前后均可用） */
  async testNotificationEndpoint(
    id: string,
  ): Promise<{ sent: true; channel: string; target: string }> {
    const data = await this.postJson(`/notifications/endpoints/${encodeURIComponent(id)}/test`, {});
    return data?.data as { sent: true; channel: string; target: string };
  }

  /** 更新任务（hash 乐观锁；冲突 409 / 校验失败 400 problems） */
  async updateJob(
    id: string,
    patch: Partial<JobInputDto> & { enabled?: boolean },
    expectedHash?: string,
  ): Promise<JobDetailDto> {
    const data = await this.patchJson(`/jobs/${encodeURIComponent(id)}`, {
      ...patch,
      ...(expectedHash ? { expectedHash } : {}),
    });
    return data?.data as JobDetailDto;
  }

  /** 删除任务（执行历史保留） */
  async deleteJob(id: string, expectedHash?: string): Promise<void> {
    const qs = expectedHash ? `?expectedHash=${encodeURIComponent(expectedHash)}` : '';
    await this.deleteJson(`/jobs/${encodeURIComponent(id)}${qs}`);
  }

  /** 批准确认闸（arch/jobs.md 附录 A.4）：批准绑定执行指纹并启用任务 */
  async approveJob(id: string, expectedHash?: string): Promise<JobDetailDto> {
    const data = await this.postJson(`/jobs/${encodeURIComponent(id)}/approve`, {
      ...(expectedHash ? { expectedHash } : {}),
    });
    return data?.data as JobDetailDto;
  }

  /** 拒绝确认闸：保持 disabled + rejectedAt */
  async rejectJob(id: string, expectedHash?: string): Promise<JobDetailDto> {
    const data = await this.postJson(`/jobs/${encodeURIComponent(id)}/reject`, {
      ...(expectedHash ? { expectedHash } : {}),
    });
    return data?.data as JobDetailDto;
  }

  /** 立即执行 */
  async runJobNow(id: string): Promise<JobRunDto> {
    const data = await this.postJson(`/jobs/${encodeURIComponent(id)}/run-now`, {});
    return data?.data as JobRunDto;
  }

  /** 执行历史（新→旧） */
  async listJobRuns(id: string, opts?: { limit?: number; offset?: number }): Promise<JobRunDto[]> {
    const qs = `?limit=${opts?.limit ?? 50}&offset=${opts?.offset ?? 0}`;
    const data = await this.getJson(`/jobs/${encodeURIComponent(id)}/runs${qs}`);
    return (data?.data as JobRunDto[]) ?? [];
  }

  /** 可用 IM 通知渠道（arch/jobs.md §4：已注册渠道滤掉内置 http/ws） */
  async listJobChannels(): Promise<Array<{ name: string; state: string; detail?: string }>> {
    const data = await this.getJson('/jobs/channels');
    return (
      (data?.data as Array<{ name: string; state: string; detail?: string }>) ?? []
    );
  }

  /** 通知中心列表（arch/jobs.md §4：job_runs 派生视图，无第二真相源） */
  async listNotifications(opts?: {
    unreadOnly?: boolean;
    limit?: number;
  }): Promise<JobNotificationDto[]> {
    const params = new URLSearchParams();
    if (opts?.unreadOnly) params.set('unreadOnly', '1');
    if (opts?.limit) params.set('limit', String(opts.limit));
    const qs = params.toString();
    const data = await this.getJson(`/notifications${qs ? `?${qs}` : ''}`);
    return (data?.data as JobNotificationDto[]) ?? [];
  }

  /** 记单条通知已读 */
  async markNotificationRead(runId: string): Promise<void> {
    await this.postJson(`/notifications/${encodeURIComponent(runId)}/read`, {});
  }

  /** 标记全部已读 */
  async markAllNotificationsRead(): Promise<void> {
    await this.postJson('/notifications/read-all', {});
  }

  async abortSession(sessionId: string): Promise<void> {
    await this.postJson(`/sessions/${encodeURIComponent(sessionId)}/abort`, {});
  }

  /**
   * 会话最近一次 System 装配快照（产物 L1–L7）
   *
   * @param sessionId - 会话 id
   * @returns 快照；无装配记录时为 null
   */
  async getSessionContextLayers(sessionId: string): Promise<ContextLayersSnapshotDto | null> {
    const data = await this.getJson(`/sessions/${encodeURIComponent(sessionId)}/context/layers`);
    return (data?.data as ContextLayersSnapshotDto | null | undefined) ?? null;
  }

  /**
   * 技能注册表 + 审查队列（skill-creator 审查面）。
   */
  async getSkills(agentId: string): Promise<{
    skills: Array<{
      skillId: string;
      source: string;
      reviewStatus: string;
      enabled: boolean;
      unreviewed: boolean;
      contentHash: string;
      review?: { by: string; verdict: string; findings?: string; at: number };
    }>;
    submissions: Array<{
      submissionId: string;
      skillId: string;
      status: string;
      summary?: string;
      createdAt: number;
    }>;
  } | null> {
    const data = await this.getJson(`/skills?agentId=${encodeURIComponent(agentId)}`);
    return (data?.data as Awaited<ReturnType<OctopiClient['getSkills']>>) ?? null;
  }

  /**
   * 审查预览：提交包文件清单 + SKILL.md 全文（内容面裁决依据）。
   */
  async getSkillSubmission(
    agentId: string,
    submissionId: string,
  ): Promise<{
    submissionId: string;
    skillId: string;
    status: string;
    contentHash: string;
    issues: Array<{ severity: string; code: string; message: string }>;
    files: Array<{ path: string; bytes: number }>;
    skillMd?: string;
  } | null> {
    const data = await this.getJson(
      `/skills/submissions/${encodeURIComponent(submissionId)}?agentId=${encodeURIComponent(agentId)}`,
    );
    return (data?.data as Awaited<ReturnType<OctopiClient['getSkillSubmission']>>) ?? null;
  }

  /**
   * 技能审查裁决（人工审查面；认证部署才可裁决）。
   */
  async reviewSkill(input: {
    agentId: string;
    skillId: string;
    verdict: 'approved' | 'rejected';
    findings?: string;
    /** 审查锚点：预览过的 submission 代（换代即 conflict，防「审 A 批 B」） */
    expectedSubmissionId?: string;
  }): Promise<unknown> {
    const data = await this.postJson('/skills/review', input);
    return data?.data;
  }

  /**
   * 插件管理面：列表盘点（arch/plugin-management-webui.md §2）。
   */
  async getPlugins(): Promise<PluginAdminListDto | null> {
    const data = await this.getJson('/plugins');
    return (data?.data as PluginAdminListDto | null | undefined) ?? null;
  }

  /**
   * 插件管理面：单插件详情（manifest 投影 + 脱敏配置 + 诊断）。
   *
   * @param id - 插件 id（或 manifest 读失败行的路径 id）
   * @returns 详情信封；200 无数据时 null（HTTP 错误按 SDK 全局约定抛错，见 parseJsonResponse）
   */
  async getPlugin(id: string): Promise<PluginAdminDetailEnvelope | null> {
    const data = await this.getJson(`/plugins/${encodeURIComponent(id)}`);
    return (data?.data as PluginAdminDetailEnvelope | null | undefined) ?? null;
  }

  /**
   * 插件启停写盘（P2）：写 `entries[id].enabled`，恒 restart-required（安全字段不热生效）。
   * enable / disable 都要求认证部署（无认证 503 `plugin_toggle_unauthenticated`）。
   *
   * @param id - 插件 id
   * @param enabled - 目标启停
   * @param hash - 配置 hash（乐观锁，取自 getPlugins 的 hash）
   * @returns 写盘结果（applied: 'restart-required'）
   */
  async setPluginEnabled(
    id: string,
    enabled: boolean,
    hash: string,
  ): Promise<PluginAdminWriteResultDto | null> {
    const data = await this.postJson(`/plugins/${encodeURIComponent(id)}/${enabled ? 'enable' : 'disable'}`, { hash });
    return (data?.data as PluginAdminWriteResultDto | null | undefined) ?? null;
  }

  /**
   * 插件业务配置写盘（P2b）：**合并语义**——`config` 逐键 upsert、`unset` 显式删键；
   * 密钥键「留空保持」= 不放进 config 即可。恒 restart-required。
   * 要求认证部署（无认证 503 `plugin_config_unauthenticated`）。
   *
   * @param id - 插件 id
   * @param input.config - 逐键 upsert 值（`'[redacted]'` 占位值服务端拒收）
   * @param input.unset - 显式删除的键
   * @param input.hash - 配置 hash（乐观锁）
   * @returns 写盘结果（applied: 'restart-required'）
   */
  async setPluginConfig(
    id: string,
    input: { config?: Record<string, unknown>; unset?: string[]; hash: string },
  ): Promise<PluginAdminWriteResultDto | null> {
    const data = await this.patchJson(`/plugins/${encodeURIComponent(id)}/config`, input);
    return (data?.data as PluginAdminWriteResultDto | null | undefined) ?? null;
  }

  /**
   * 服务重启（只重启，不停止）：在途 Run 的会话须被显式确认后才中断（409 语义）。
   * - `runs_active`：acknowledgedSessionIds 未覆盖当前在途会话（含确认窗口内新增的
   *   Run）——带清单回 UI 再确认；
   * - `unavailable`：部署未接线重启能力或无认证部署（503），error 为服务端原因原文；
   * - 其余 HTTP 错误按 SDK 全局约定抛错（含 401 归因上报）。
   *
   * @param acknowledgedSessionIds - 已确认可中断的会话 id（首次探测传 []）
   * @returns 重启受理结果
   */
  async requestServiceRestart(acknowledgedSessionIds: string[]): Promise<ServiceRestartResultDto> {
    const response = await fetch(`${this.restBase}/service/restart`, {
      method: 'POST',
      headers: {
        ...this.buildHeaders(),
        'Content-Type': 'application/json',
      },
      body: JSON.stringify({ acknowledgedSessionIds }),
    });
    if (response.status === 409 || response.status === 503) {
      const parsed = (await response.json().catch(() => null)) as {
        error?: string;
        data?: { runningSessions?: ServiceRestartRunningSessionDto[] };
      } | null;
      if (response.status === 409) {
        return {
          status: 'runs_active',
          runningSessions: parsed?.data?.runningSessions ?? [],
        };
      }
      return {
        status: 'unavailable',
        error: parsed?.error ?? `HTTP 503: ${response.statusText}`,
      };
    }
    const body = await this.parseJsonAuthAware<{ ok?: boolean }>(response);
    if (body?.ok) return { status: 'restarting' };
    throw new Error('service_restart: unexpected response (ok=false)');
  }

  /**
   * 技能启停开关（enable 认证闸；disable 止血放行）。
   */
  async setSkillEnabled(input: {
    agentId: string;
    skillId: string;
    enabled: boolean;
  }): Promise<unknown> {
    const data = await this.postJson('/skills/enable', input);
    return data?.data;
  }

  /**
   * run 服务实例拓扑（fleet 运维面）：实例表（pid/port/state/load）+ 路由权重快照。
   */
  async getFleet(): Promise<{
    instances: Array<{
      instanceId: string;
      version: string;
      buildRef: string;
      port: number;
      pid: number;
      state: string;
      startedAt: number;
      load: { inFlightRuns: number; queued: number };
    }>;
    route: { versionPointer: string; replicasPerVersion: number; weights: Record<string, number> };
  } | null> {
    const data = await this.getJson('/fleet');
    return (
      (data?.data as {
        instances: Array<{
          instanceId: string;
          version: string;
          buildRef: string;
          port: number;
          pid: number;
          state: string;
          startedAt: number;
          load: { inFlightRuns: number; queued: number };
        }>;
        route: {
          versionPointer: string;
          replicasPerVersion: number;
          weights: Record<string, number>;
        };
      } | null | undefined) ?? null
    );
  }

  /**
   * 会话最近一次 Run 观测投影（Observer 调试）/debug/run）。
   */
  async getSessionRunObservatory(
    sessionId: string,
  ): Promise<{ snapshot: RunObservatorySnapshotDto | null; observer?: ObserverStatusDto }> {
    const data = await this.getDebugJson(
      `/debug/run/${encodeURIComponent(sessionId)}/scope`,
    );
    return {
      snapshot: (data?.data as RunObservatorySnapshotDto | null | undefined) ?? null,
      observer: data?.observer as ObserverStatusDto | undefined,
    };
  }

  /**
   * Run messages 快照（摘要 + 配置允许时全文；调试）/debug/run）。
   */
  async getSessionRunMessages(
    sessionId: string,
    options?: { phase?: 'entry' | 'final' | 'llm'; runId?: string; view?: 'workspace' | 'llm' },
  ): Promise<RunMessagesSnapshotDto | null> {
    const params = new URLSearchParams();
    if (options?.phase) params.set('phase', options.phase);
    if (options?.runId) params.set('runId', options.runId);
    if (options?.view) params.set('view', options.view);
    const qs = params.toString();
    const data = await this.getDebugJson(
      `/debug/run/${encodeURIComponent(sessionId)}/messages${qs ? `?${qs}` : ''}`,
    );
    return (data?.data as RunMessagesSnapshotDto | null | undefined) ?? null;
  }

  /**
   * Agent 数据面健康（产品 L1–L7 store 计数）
   *
   * @param agentId - Agent id
   * @returns 健康快照
   */
  async getAgentContextHealth(agentId: string): Promise<ContextLayerHealthDto | null> {
    const data = await this.getJson(`/agents/${encodeURIComponent(agentId)}/context/health`);
    return (data?.data as ContextLayerHealthDto | null | undefined) ?? null;
  }

  async listApprovals(sessionId?: string): Promise<PendingApproval[]> {
    const q = sessionId ? `?sessionId=${encodeURIComponent(sessionId)}` : '';
    const data = await this.getJson(`/approvals${q}`);
    return (data?.data as PendingApproval[]) ?? [];
  }

  async resolveApproval(
    approvalId: string,
    input: {
      action: 'approve' | 'reject';
      scope?: ApprovalScope;
      reason?: string;
      /** 确认人署名（ops P5 确认人入审计；宿主归因，未知省略不编造） */
      approver?: string;
    },
  ): Promise<PendingApproval> {
    const data = await this.postJson(`/approvals/${encodeURIComponent(approvalId)}`, input);
    return data?.data as PendingApproval;
  }

  async listQuestions(sessionId?: string): Promise<PendingQuestion[]> {
    const q = sessionId ? `?sessionId=${encodeURIComponent(sessionId)}` : '';
    const data = await this.getJson(`/questions${q}`);
    return (data?.data as PendingQuestion[]) ?? [];
  }

  async answerQuestion(questionId: string, answer: string): Promise<PendingQuestion> {
    const data = await this.postJson(`/questions/${encodeURIComponent(questionId)}`, { answer });
    return data?.data as PendingQuestion;
  }

  // ── Client Tools（arch/client-tools.md）──

  /** 客户端上报能力（UI/设备 tool） */
  async registerClientTools(input: {
    sessionId: string;
    clientInstanceId: string;
    platform?: string;
    principalId?: string;
    descriptors: ClientToolDescriptorDto[];
  }): Promise<{ toolNames: string[] }> {
    const data = await this.postJson('/client-tools', input);
    return data?.data as { toolNames: string[] };
  }

  async unregisterClientTools(sessionId: string, clientInstanceId: string): Promise<{ removedNames: string[] }> {
    const data = await this.deleteJson(
      `/client-tools/${encodeURIComponent(clientInstanceId)}?sessionId=${encodeURIComponent(sessionId)}`,
    );
    return data?.data as { removedNames: string[] };
  }

  /** 心跳续期（在线性） */
  async heartbeatClientTools(sessionId: string, clientInstanceId: string): Promise<{ alive: boolean }> {
    const data = await this.postJson('/client-tools/heartbeat', { sessionId, clientInstanceId });
    return data?.data as { alive: boolean };
  }

  async listSessionClientTools(sessionId: string): Promise<Array<{ name: string; description: string; interaction?: string }>> {
    const data = await this.getJson(`/client-tools?sessionId=${encodeURIComponent(sessionId)}`);
    return (data?.data as Array<{ name: string; description: string; interaction?: string }>) ?? [];
  }

  async listClientToolCalls(sessionId: string): Promise<ClientToolCallDto[]> {
    const data = await this.getJson(`/client-tool-calls?sessionId=${encodeURIComponent(sessionId)}`);
    return (data?.data as ClientToolCallDto[]) ?? [];
  }

  /** 已 release 文件列表（元数据） */
  async listSessionFiles(sessionId: string): Promise<
    Array<{
      fileId: string;
      name: string;
      mime: string;
      sizeBytes: number;
      sourcePathDisplay: string;
      sourceKind: string;
      toolName: string;
      createdAt: number;
    }>
  > {
    const data = await this.getJson(`/sessions/${encodeURIComponent(sessionId)}/files`);
    return (data?.data as never) ?? [];
  }

  /** 拉取已 release 文件字节 */
  async fetchSessionFile(sessionId: string, fileId: string): Promise<Response> {
    const url = `${this.restBase}/sessions/${encodeURIComponent(sessionId)}/files/${encodeURIComponent(fileId)}`;
    // 头拼装单源 buildHeaders（含 X-Registry-Token：租户不持 console key 也可下载，评审 NIT-1）
    const headers = this.buildHeaders();
    const response = await fetch(url, { headers });
    // 字节流响应不过 parseJsonAuthAware——401 在此旁读 clone() 归因上报
    // （不消费原 Response body，原样交调用方；不吞状态）
    if (response.status === 401) {
      const bodyText = await response
        .clone()
        .text()
        .catch(() => '');
      this.emitAuthFailure({
        reason: classifyAuthFailure(bodyText),
        source: 'http',
        baseUrl: this.baseUrl,
        failedApiKey: this.options.apiKey,
        failedRegistryToken: this.options.registryToken,
        message: bodyText || 'HTTP 401',
      });
    }
    return response;
  }

  // ── Client Streams（§15.1 Host 通道）──

  async openClientStream(input: {
    sessionId: string;
    clientInstanceId: string;
    direction: 'source' | 'sink';
    toolName?: string;
    sampleHint?: string;
    maxDurationMs?: number;
  }): Promise<ClientStreamChannelDto> {
    const data = await this.postJson('/client-streams', input);
    return data?.data as ClientStreamChannelDto;
  }

  async writeClientStreamSamples(
    streamId: string,
    samples: unknown[],
  ): Promise<{ accepted: number }> {
    const data = await this.postJson(
      `/client-streams/${encodeURIComponent(streamId)}/samples`,
      { samples },
    );
    return data?.data as { accepted: number };
  }

  async closeClientStream(
    streamId: string,
    reason?: string,
  ): Promise<ClientStreamChannelDto> {
    const data = await this.postJson(
      `/client-streams/${encodeURIComponent(streamId)}/close`,
      { reason },
    );
    return data?.data as ClientStreamChannelDto;
  }

  async listClientStreams(sessionId: string): Promise<ClientStreamChannelDto[]> {
    const data = await this.getJson(`/client-streams?sessionId=${encodeURIComponent(sessionId)}`);
    return (data?.data as ClientStreamChannelDto[]) ?? [];
  }

  /** UI/设备提交结果 */
  async resolveClientToolCall(
    callId: string,
    outcome: ClientToolCallOutcomeDto,
    completedByPrincipalId?: string,
  ): Promise<ClientToolCallDto> {
    const data = await this.postJson(`/client-tool-calls/${encodeURIComponent(callId)}/resolve`, {
      outcome,
      completedByPrincipalId,
    });
    return data?.data as ClientToolCallDto;
  }

  async getMemoryStats(): Promise<MemoryStats> {
    const data = await this.getJson('/memory/stats');
    const payload = data?.data as MemoryStats | undefined;
    return payload ?? { configured: false };
  }

  async queryMemory(q: string, limit = 10): Promise<MemoryQueryResult> {
    const data = await this.getJson(`/memory/query?q=${encodeURIComponent(q)}&limit=${limit}`);
    const payload = data?.data as MemoryQueryResult | undefined;
    return payload ?? { configured: false };
  }

  // ── Knowledge 管理面（arch/knowledge-admin-ui.md）──

  async listKnowledgeProjects(agentId = 'default'): Promise<
    Array<{
      projectKey: string;
      displayName?: string;
      sourceCount: number;
      assignedAgentIds: string[];
    }>
  > {
    const data = await this.getJson(`/agents/${agentId}/knowledge/projects`);
    return (data?.data as Array<{
      projectKey: string;
      displayName?: string;
      sourceCount: number;
      assignedAgentIds: string[];
    }>) ?? [];
  }

  async createKnowledgeProject(
    agentId: string,
    projectKey: string,
    displayName?: string,
    visibility?: 'public' | 'private',
  ): Promise<void> {
    await this.postJson(`/agents/${agentId}/knowledge/projects`, {
      projectKey,
      displayName,
      visibility,
    });
  }

  async removeKnowledgeProject(agentId: string, projectKey: string): Promise<void> {
    await this.deleteJson(
      `/agents/${agentId}/knowledge/projects/${encodeURIComponent(projectKey)}`,
    );
  }

  async listKnowledgeSources(
    agentId: string,
    opts?: { sessionId?: string; scopeLevel?: 'global' | 'project' | 'session'; projectKey?: string },
  ): Promise<KnowledgeSourceDto[]> {
    const params = new URLSearchParams();
    if (opts?.sessionId) params.set('sessionId', opts.sessionId);
    if (opts?.scopeLevel) params.set('scopeLevel', opts.scopeLevel);
    if (opts?.projectKey) params.set('projectKey', opts.projectKey);
    const qs = params.toString();
    const data = await this.getJson(
      `/agents/${agentId}/knowledge/sources${qs ? `?${qs}` : ''}`,
    );
    return (data?.data as KnowledgeSourceDto[]) ?? [];
  }

  async getKnowledgeSourceDetail(agentId: string, sourceId: string): Promise<KnowledgeSourceDetailDto | null> {
    const data = await this.getJson(`/agents/${agentId}/knowledge/sources/${encodeURIComponent(sourceId)}`);
    return (data?.data as KnowledgeSourceDetailDto | null) ?? null;
  }

  async createKnowledgeSource(
    agentId: string,
    input: {
      kind: string;
      location: string;
      scopeRef: { level: 'global' | 'project' | 'session'; key: string };
      displayName?: string;
      description?: string;
    },
  ): Promise<KnowledgeSourceDto> {
    const data = await this.postJson(`/agents/${agentId}/knowledge/sources`, input);
    return data?.data as KnowledgeSourceDto;
  }

  async updateKnowledgeSource(
    agentId: string,
    sourceId: string,
    patch: Record<string, unknown>,
  ): Promise<KnowledgeSourceDto | null> {
    const data = await this.patchJson(
      `/agents/${agentId}/knowledge/sources/${encodeURIComponent(sourceId)}`,
      patch,
    );
    return (data?.data as KnowledgeSourceDto | null) ?? null;
  }

  async deleteKnowledgeSource(agentId: string, sourceId: string): Promise<void> {
    await this.deleteJson(`/agents/${agentId}/knowledge/sources/${encodeURIComponent(sourceId)}`);
  }

  async reindexKnowledgeSource(
    agentId: string,
    sourceId: string,
    opts?: { full?: boolean; watch?: boolean },
  ): Promise<{ ok: true; sourceId: string; status: string }> {
    const data = await this.postJson(
      `/agents/${agentId}/knowledge/sources/${encodeURIComponent(sourceId)}/reindex`,
      opts ?? {},
    );
    return data?.data as { ok: true; sourceId: string; status: string };
  }

  /** 手动触发 describe（LLM 升级优先；未配置 models.level / 失败回退 Service 启发式） */
  async describeKnowledgeSource(agentId: string, sourceId: string): Promise<void> {
    await this.postJson(
      `/agents/${agentId}/knowledge/sources/${encodeURIComponent(sourceId)}/describe`,
      {},
    );
  }

  /** 中止某源索引任务 */
  async abortKnowledgeSourceJobs(
    agentId: string,
    sourceId: string,
  ): Promise<{
    ok: true;
    cancelledQueued: number;
    abortedRunning: number;
    runningJobs?: number;
  }> {
    const data = await this.postJson(
      `/agents/${agentId}/knowledge/sources/${encodeURIComponent(sourceId)}/abort`,
      {},
    );
    return data?.data as {
      ok: true;
      cancelledQueued: number;
      abortedRunning: number;
      runningJobs?: number;
    };
  }

  /** 中止全部知识索引任务 */
  async abortAllKnowledgeJobs(
    agentId: string,
  ): Promise<{
    ok: true;
    cancelledQueued: number;
    abortedRunning: number;
    runningJobs?: number;
  }> {
    const data = await this.postJson(`/agents/${agentId}/knowledge/abort`, {});
    return data?.data as {
      ok: true;
      cancelledQueued: number;
      abortedRunning: number;
      runningJobs?: number;
    };
  }

  /** 恢复/继续某源索引（中止后） */
  async resumeKnowledgeSourceJobs(
    agentId: string,
    sourceId: string,
  ): Promise<{ ok: true; restoredCancelled: number; embedQueued: number }> {
    const data = await this.postJson(
      `/agents/${agentId}/knowledge/sources/${encodeURIComponent(sourceId)}/resume`,
      {},
    );
    return data?.data as {
      ok: true;
      restoredCancelled: number;
      embedQueued: number;
    };
  }

  /** 恢复/继续全部知识索引（中止后） */
  async resumeAllKnowledgeJobs(
    agentId: string,
  ): Promise<{ ok: true; restoredCancelled: number; embedQueued: number }> {
    const data = await this.postJson(`/agents/${agentId}/knowledge/resume`, {});
    return data?.data as {
      ok: true;
      restoredCancelled: number;
      embedQueued: number;
    };
  }

  /** 源文件全量列表（兼容旧用法） */
  async listKnowledgeSourceFiles(
    agentId: string,
    sourceId: string,
  ): Promise<Array<{ path: string; status: string; chunkCount: number; error?: string }>> {
    const data = await this.getJson(
      `/agents/${agentId}/knowledge/sources/${encodeURIComponent(sourceId)}/files`,
    );
    return (data?.data as Array<{ path: string; status: string; chunkCount: number; error?: string }>) ?? [];
  }

  /** 重做文件：强制重新解析/分块/向量（单文件或按筛选批量；中止态会自动继续） */
  async reprocessKnowledgeFiles(
    agentId: string,
    sourceId: string,
    opts: {
      paths?: string[];
      filter?: {
        status?: 'indexed' | 'skipped' | 'error' | 'all';
        ext?: string;
        q?: string;
      };
    },
  ): Promise<{
    ok: true;
    queued: number;
    alreadyActive?: number;
    cleanedNonFiles?: number;
    resumed?: boolean;
  }> {
    const data = await this.postJson(
      `/agents/${agentId}/knowledge/sources/${encodeURIComponent(sourceId)}/reprocess`,
      opts,
    );
    return (
      (data?.data as {
        ok: true;
        queued: number;
        alreadyActive?: number;
        cleanedNonFiles?: number;
        resumed?: boolean;
      }) ?? { ok: true, queued: 0 }
    );
  }

  /** 路径任务/文件状态（跟踪重做是否完成） */
  async getKnowledgePathJobStates(
    agentId: string,
    sourceId: string,
    paths: string[],
  ): Promise<
    Array<{
      path: string;
      jobsActive: number;
      fileStatus: string | null;
      chunkCount: number;
      error: string | null;
      exists: boolean;
    }>
  > {
    const data = await this.postJson(
      `/agents/${agentId}/knowledge/sources/${encodeURIComponent(sourceId)}/path-jobs`,
      { paths },
    );
    return (
      (data?.data as Array<{
        path: string;
        jobsActive: number;
        fileStatus: string | null;
        chunkCount: number;
        error: string | null;
        exists: boolean;
      }>) ?? []
    );
  }

  /** 源文件分页 + 筛选（状态 / 扩展名 / 路径关键词） */
  async listKnowledgeSourceFilesPaged(
    agentId: string,
    sourceId: string,
    opts?: {
      status?: 'indexed' | 'skipped' | 'error' | 'all';
      ext?: string;
      q?: string;
      page?: number;
      pageSize?: number;
    },
  ): Promise<{
    items: Array<{
      path: string;
      status: string;
      chunkCount: number;
      error?: string;
      size: number;
      ext: string;
    }>;
    total: number;
    page: number;
    pageSize: number;
    statusCounts: { indexed: number; skipped: number; error: number };
    extCounts: Array<{ ext: string; n: number }>;
  }> {
    const params = new URLSearchParams();
    if (opts?.status && opts.status !== 'all') params.set('status', opts.status);
    if (opts?.ext && opts.ext !== 'all') params.set('ext', opts.ext);
    if (opts?.q) params.set('q', opts.q);
    params.set('page', String(opts?.page ?? 1));
    params.set('pageSize', String(opts?.pageSize ?? 50));
    const data = await this.getJson(
      `/agents/${agentId}/knowledge/sources/${encodeURIComponent(sourceId)}/files?${params.toString()}`,
    );
    return (
      (data?.data as {
        items: Array<{
          path: string;
          status: string;
          chunkCount: number;
          error?: string;
          size: number;
          ext: string;
        }>;
        total: number;
        page: number;
        pageSize: number;
        statusCounts: { indexed: number; skipped: number; error: number };
        extCounts: Array<{ ext: string; n: number }>;
      }) ?? {
        items: [],
        total: 0,
        page: 1,
        pageSize: opts?.pageSize ?? 50,
        statusCounts: { indexed: 0, skipped: 0, error: 0 },
        extCounts: [],
      }
    );
  }

  async listKnowledgeChunks(
    agentId: string,
    sourceId: string,
    path: string,
  ): Promise<Array<{ id: string; path: string; text: string; startLine: number; endLine: number }>> {
    const params = new URLSearchParams({ sourceId, path });
    const data = await this.getJson(`/agents/${agentId}/knowledge/chunks?${params.toString()}`);
    return (
      (data?.data as Array<{
        id: string;
        path: string;
        text: string;
        startLine: number;
        endLine: number;
      }>) ?? []
    );
  }

  async getKnowledgeStats(agentId: string): Promise<Record<string, number>> {
    const data = await this.getJson(`/agents/${agentId}/knowledge/stats`);
    return (data?.data as Record<string, number>) ?? {};
  }

  async setKnowledgeVisibility(
    agentId: string,
    body: {
      op: 'assignProject' | 'unassignProject' | 'hide' | 'unhide';
      projectKey?: string;
      sourceId?: string;
    },
  ): Promise<void> {
    await this.postJson(`/agents/${agentId}/knowledge/visibility`, body);
  }

  async getKnowledgeVisibility(agentId: string): Promise<{
    hiddenSourceIds: string[];
    globalSources: Array<KnowledgeSourceDto & { hiddenForAgent: boolean }>;
    assignedProjects: Array<{
      projectKey: string;
      displayName?: string;
      sourceCount: number;
      assignedAgentIds: string[];
      sources: KnowledgeSourceDto[];
    }>;
    unassignedProjects: Array<{
      projectKey: string;
      displayName?: string;
      sourceCount: number;
      assignedAgentIds: string[];
    }>;
  }> {
    const data = await this.getJson(`/agents/${agentId}/knowledge/visibility`);
    return (
      (data?.data as {
        hiddenSourceIds: string[];
        globalSources: Array<KnowledgeSourceDto & { hiddenForAgent: boolean }>;
        assignedProjects: Array<{
          projectKey: string;
          displayName?: string;
          sourceCount: number;
          assignedAgentIds: string[];
          sources: KnowledgeSourceDto[];
        }>;
        unassignedProjects: Array<{
          projectKey: string;
          displayName?: string;
          sourceCount: number;
          assignedAgentIds: string[];
        }>;
      }) ?? {
        hiddenSourceIds: [],
        globalSources: [],
        assignedProjects: [],
        unassignedProjects: [],
      }
    );
  }

  async getKnowledgeSessionVisibility(
    agentId: string,
    sessionId: string,
  ): Promise<KnowledgeSessionVisibilityItemDto[]> {
    const data = await this.getJson(
      `/agents/${agentId}/knowledge/session-visibility?sessionId=${encodeURIComponent(sessionId)}`,
    );
    return (data?.data as KnowledgeSessionVisibilityItemDto[]) ?? [];
  }

  async setKnowledgeSessionVisibility(
    agentId: string,
    item: {
      sessionId: string;
      targetType: 'project' | 'source';
      targetId: string;
      op: 'include' | 'exclude';
    },
  ): Promise<void> {
    await this.postJson(`/agents/${agentId}/knowledge/session-visibility`, item);
  }

  async clearKnowledgeSessionVisibility(
    agentId: string,
    sessionId: string,
    target?: { targetType: 'project' | 'source'; targetId: string },
  ): Promise<void> {
    const params = new URLSearchParams({ sessionId });
    if (target) {
      params.set('targetType', target.targetType);
      params.set('targetId', target.targetId);
    }
    await this.deleteJson(`/agents/${agentId}/knowledge/session-visibility?${params.toString()}`);
  }

  async searchKnowledge(
    agentId: string,
    q: string,
    opts?: { sessionId?: string; limit?: number },
  ): Promise<{
    usedVector: boolean;
    coverage: number;
    hits: Array<{
      sourceId: string;
      path: string;
      startLine: number;
      endLine: number;
      score: number;
      snippet: string;
    }>;
  }> {
    const params = new URLSearchParams({ q });
    if (opts?.sessionId) params.set('sessionId', opts.sessionId);
    if (opts?.limit) params.set('limit', String(opts.limit));
    const data = await this.getJson(`/agents/${agentId}/knowledge/search?${params.toString()}`);
    return (
      (data?.data as {
        usedVector: boolean;
        coverage: number;
        hits: Array<{
          sourceId: string;
          path: string;
          startLine: number;
          endLine: number;
          score: number;
          snippet: string;
        }>;
      }) ?? { usedVector: false, coverage: 0, hits: [] }
    );
  }

  // ──────────────────────────────────
  // Public API: WS
  // ──────────────────────────────────

  on(events: OctopiClientEvents): void {
    Object.assign(this.listeners, events);
    this.emitConnectionState();
  }

  getConnectionState(): ConnectionState {
    return this.connectionState;
  }

  connect(): void {
    if (this.ws) {
      return;
    }

    this.intentionalClose = false;
    this.setConnectionState('connecting');
    this.openSocket();
  }

  disconnect(): void {
    this.intentionalClose = true;
    this.clearReconnect();
    this.closeSocket();
    this.setConnectionState('disconnected');
  }

  /** Update connection options without recreating the client */
  updateOptions(partial: { baseUrl?: string; apiKey?: string; registryToken?: string }): void {
    if (partial.baseUrl) {
      this.baseUrl = normalizeBaseUrl(partial.baseUrl);
      this.options.baseUrl = this.baseUrl;
      this.restBase = `${this.baseUrl}${this.options.restPath}`;
    }
    if (partial.registryToken !== undefined) {
      this.options.registryToken = partial.registryToken || undefined;
    }
    if (partial.apiKey !== undefined) {
      this.options.apiKey = partial.apiKey || undefined;
    }
  }

  sendChat(
    sessionId: string,
    agentId: string,
    content: string,
    options?: { model?: string; thinkingLevel?: import('@octopi-agent/core/types/thinking-level.js').ThinkingLevel; attachmentIds?: string[] },
  ): void {
    const metadata: Record<string, unknown> = {};
    if (options?.model) metadata.model = options.model;
    if (options?.thinkingLevel) metadata.thinkingLevel = options.thinkingLevel;
    if (options?.attachmentIds?.length) metadata.attachmentIds = options.attachmentIds;
    this.send({
      type: 'chat',
      sessionId,
      agentId,
      content,
      senderId: 'web-ui',
      ...(Object.keys(metadata).length ? { metadata } : {}),
    });
  }

  sendAbort(sessionId: string): void {
    this.send({
      type: 'abort',
      sessionId,
    });
  }

  sendSubscribe(sessionId: string, agentId?: string): void {
    this.send({
      type: 'subscribe',
      sessionId,
      agentId,
    });
  }

  sendUnsubscribe(sessionId: string): void {
    this.send({
      type: 'unsubscribe',
      sessionId,
    });
  }

  /**
   * agent 维度订阅：收该 agent 全部会话事件（不绑定连接身份，无漂移问题）。
   * 用于侧栏列表实时性，替代逐会话批量订阅。
   */
  sendSubscribeAgent(agentId: string): void {
    this.send({
      type: 'subscribe',
      agentId,
    });
  }

  /** 取消 agent 维度订阅 */
  sendUnsubscribeAgent(agentId: string): void {
    this.send({
      type: 'unsubscribe',
      agentId,
    });
  }

  // ──────────────────────────────────
  // Internals
  // ──────────────────────────────────

  private emitConnectionState(): void {
    this.listeners.onConnectionState?.(this.connectionState);
  }

  private setConnectionState(next: ConnectionState): void {
    if (this.connectionState === next) return;
    this.connectionState = next;
    this.emitConnectionState();
  }

  private openSocket(): void {
    // 鉴权拒绝暂存按连接清零：上一条连接的归因不得串给下一条
    this.lastWsAuthMessage = null;
    const wsUrl = this.baseUrl.replace(/^http/, 'ws') + this.options.wsPath;
    const socket = new WebSocket(wsUrl);
    this.ws = socket;

    socket.addEventListener('open', () => {
      this.reconnectAttempt = 0;
      // Send auth via message instead of URL query parameter to avoid leaking credentials
      // registryToken 随 auth 帧带出（评审 MAJOR-3）：否则服务端只认 apiKey=宿主面，
      // 租户收窄在真实客户端上不生效，auth_ok 会把全量 agent 列表发给租户用户
      if (this.options.apiKey || this.options.registryToken) {
        this.send({
          type: 'auth',
          ...(this.options.apiKey ? { token: this.options.apiKey } : {}),
          ...(this.options.registryToken ? { registryToken: this.options.registryToken } : {}),
        });
      }
      this.setConnectionState('connected');
    });

    socket.addEventListener('message', (event) => {
      try {
        const payload = JSON.parse(String(event.data)) as WsEnvelope;
        this.handleEnvelope(payload);
      } catch (error) {
        this.listeners.onError?.(new Error('Failed to parse WS message'));
      }
    });

    socket.addEventListener('close', (event) => {
      this.ws = null;
      if (this.intentionalClose) {
        this.setConnectionState('disconnected');
        return;
      }

      // 4001 = 网关鉴权拒绝（close(4001, 'Unauthorized')）：重连只会再撞同样的拒绝，
      // 变成永动的「正在重连」。停在这里并上报鉴权失效，由上层清陈旧凭据/回登录
      const code = typeof (event as { code?: unknown }).code === 'number' ? (event as { code: number }).code : 0;
      if (code === 4001) {
        const last = this.lastWsAuthMessage;
        this.lastWsAuthMessage = null;
        this.clearReconnect();
        this.setConnectionState('failed');
        this.emitAuthFailure({
          reason: classifyAuthFailure(last?.message ?? '', last?.credential),
          source: 'ws',
          baseUrl: this.baseUrl,
          failedApiKey: this.options.apiKey,
          failedRegistryToken: this.options.registryToken,
          message: last?.message ?? 'Unauthorized',
        });
        return;
      }

      if (!this.options.autoReconnect) {
        this.setConnectionState('disconnected');
        return;
      }

      this.setConnectionState('reconnecting');
      this.scheduleReconnect();
    });

    socket.addEventListener('error', () => {
      this.listeners.onError?.(new Error('WebSocket transport error'));
    });
  }


  private scheduleReconnect(): void {
    this.clearReconnect();
    const attempt = this.reconnectAttempt++;
    const delay = Math.min(
      this.options.reconnectMaxDelayMs,
      this.options.reconnectBaseDelayMs * Math.max(1, 2 ** attempt),
    );
    this.reconnectTimer = setTimeout(() => {
      this.openSocket();
    }, delay);
  }

  private clearReconnect(): void {
    if (this.reconnectTimer) {
      clearTimeout(this.reconnectTimer);
      this.reconnectTimer = null;
    }
  }

  private closeSocket(): void {
    if (!this.ws) return;
    try {
      this.ws.close();
    } catch {
      // ignore
    }
    this.ws = null;
  }

  private handleEnvelope(envelope: WsEnvelope): void {
    if (envelope.type === 'event' && envelope.event) {
      console.debug('[WS Client] event:', envelope.event.type, 'sessionId=', envelope.sessionId, 'data=', envelope.event.data);
    }
    switch (envelope.type) {
      case 'connected':
      case 'auth_ok':
      case 'welcome_ext':
        // 欢迎扩展两段式（未认证枚举收口）：骨架帧 `connected` 不带 agents；
        // 扩展随 `auth_ok`（认证后，按连接身份收窄）/ `welcome_ext`（无 apiKey 部署
        // 的身份收窄补发）到达——同字段同语义，一并消费
        if (envelope.agents) {
          this.lastWelcomeAgents = envelope.agents;
          this.listeners.onWelcome?.(this.lastWelcomeAgents);
        }
        break;
      case 'accepted':
        this.listeners.onAccepted?.(envelope.sessionId, envelope.messageId, envelope.delivery);
        break;
      case 'event':
        this.listeners.onEvent?.(envelope.sessionId, envelope.event ?? { type: 'unknown' });
        break;
      case 'state':
        this.listeners.onState?.(envelope.sessionId, envelope.state ?? 'unknown');
        break;
      case 'error': {
        // 鉴权拒绝（随后 close 4001）：暂存归因信息，close 处理据此分类失效凭据。
        // 触发条件双轨：machine-readable credential 在场（新网关）或文案自述 Unauthorized（旧网关）
        if (envelope.credential || /^Unauthorized/i.test(envelope.message ?? '')) {
          this.lastWsAuthMessage = { message: envelope.message ?? 'Unauthorized', credential: envelope.credential };
        }
        this.listeners.onError?.(new Error(envelope.message ?? 'Gateway WS error'));
        break;
      }
      default:
        break;
    }
  }

  private send(payload: Record<string, unknown>): void {
    if (!this.ws || this.ws.readyState !== WebSocket.OPEN) {
      throw new Error('WebSocket is not connected');
    }

    this.ws.send(JSON.stringify(payload));
  }

  /** 上报鉴权失败（WS 4001 / HTTP 401 共用出口；全局处理器 + 实例监听器都通知） */
  private emitAuthFailure(info: AuthFailureInfo): void {
    globalAuthFailureHandler?.(info);
    this.listeners.onAuthFailure?.(info);
  }

  /** parseJsonResponse + 401 归因：HTTP 鉴权拒绝同样上报（供上层清陈旧凭据/回登录） */
  private async parseJsonAuthAware<T = any>(response: Response): Promise<T> {
    try {
      return await parseJsonResponse<T>(response);
    } catch (err) {
      if (err instanceof Error && /^HTTP 401\b/.test(err.message)) {
        this.emitAuthFailure({
          reason: classifyAuthFailure(err.message),
          source: 'http',
          baseUrl: this.baseUrl,
          failedApiKey: this.options.apiKey,
          failedRegistryToken: this.options.registryToken,
          message: err.message,
        });
      }
      throw err;
    }
  }

  private async getJson<T = any>(path: string): Promise<T> {
    const response = await fetch(`${this.restBase}${path}`, {
      headers: this.buildHeaders(),
    });
    return this.parseJsonAuthAware(response);
  }

  /** Debug 面请求：挂在服务器根路径，不经过 restBase=/api/v1 */
  private async getDebugJson<T = any>(path: string): Promise<T> {
    const response = await fetch(`${this.baseUrl}${path}`, {
      headers: this.buildHeaders(),
    });
    return this.parseJsonAuthAware(response);
  }

  private async postJson<T = any>(path: string, body: unknown): Promise<T> {
    const response = await fetch(`${this.restBase}${path}`, {
      method: 'POST',
      headers: {
        ...this.buildHeaders(),
        'Content-Type': 'application/json',
      },
      body: JSON.stringify(body ?? {}),
    });
    return this.parseJsonAuthAware(response);
  }

  private async putJson<T = any>(path: string, body: unknown): Promise<T> {
    const response = await fetch(`${this.restBase}${path}`, {
      method: 'PUT',
      headers: {
        ...this.buildHeaders(),
        'Content-Type': 'application/json',
      },
      body: JSON.stringify(body ?? {}),
    });
    return this.parseJsonAuthAware(response);
  }

  private async patchJson<T = any>(path: string, body: unknown): Promise<T> {
    const response = await fetch(`${this.restBase}${path}`, {
      method: 'PATCH',
      headers: {
        ...this.buildHeaders(),
        'Content-Type': 'application/json',
      },
      body: JSON.stringify(body ?? {}),
    });
    return this.parseJsonAuthAware(response);
  }

  private async deleteJson<T = any>(path: string): Promise<T> {
    const response = await fetch(`${this.restBase}${path}`, {
      method: 'DELETE',
      headers: this.buildHeaders(),
    });
    return this.parseJsonAuthAware(response);
  }

  // ──────────────────────────────────
  // Public API: Config admin（arch/config-hot-reload.md）
  // ──────────────────────────────────

  /** 模型配置视图（apiKey 脱敏）+ 乐观锁 hash */
  async getConfigModels(): Promise<ConfigModelsViewDto> {
    const res = await this.getJson<{ ok: boolean; data: ConfigModelsViewDto }>('/config/models');
    return res.data;
  }

  /** provider 预设清单（生成器/表单默认值） */
  async getModelPresets(): Promise<ModelPresetDto[]> {
    const res = await this.getJson<{ ok: boolean; data: ModelPresetDto[] }>('/config/presets/models');
    return res.data;
  }

  /**
   * upsert provider（保存即热生效）
   *
   * @param name - provider 名
   * @param provider - provider 配置（apiKey 可为 `${VAR}` 形态）
   * @param hash - 乐观锁 hash
   */
  async upsertModelProvider(
    name: string,
    provider: Record<string, unknown>,
    hash: string,
  ): Promise<ConfigApplyResultDto> {
    const res = await this.putJson<{ ok: boolean; data: ConfigApplyResultDto }>(
      `/config/models/providers/${encodeURIComponent(name)}`,
      { provider, hash },
    );
    return res.data;
  }

  /**
   * 删除 provider（有 agent 引用时服务端拒绝）
   *
   * @param name - provider 名
   * @param hash - 乐观锁 hash
   */
  async deleteModelProvider(name: string, hash: string): Promise<ConfigApplyResultDto> {
    const res = await this.deleteJson<{ ok: boolean; data: ConfigApplyResultDto }>(
      `/config/models/providers/${encodeURIComponent(name)}?hash=${encodeURIComponent(hash)}`,
    );
    return res.data;
  }

  /**
   * 连通测试 + 模型清单拉取（不落盘；用表单当前值）
   *
   * @param name - provider 名（仅用于路由）
   * @param provider - 待测 provider 配置
   */
  async testModelProvider(
    name: string,
    provider: Record<string, unknown>,
  ): Promise<DiscoverModelsResultDto> {
    const res = await this.postJson<{ ok: boolean; data: DiscoverModelsResultDto }>(
      `/config/models/providers/${encodeURIComponent(name)}/test`,
      { provider },
    );
    return res.data;
  }

  /**
   * 更新 level 路由（L0 就地生效）
   *
   * @param level - level 映射
   * @param hash - 乐观锁 hash
   */
  async updateModelLevels(
    level: Record<string, { primary: string; fallback?: string[] }>,
    hash: string,
  ): Promise<ConfigApplyResultDto> {
    const res = await this.putJson<{ ok: boolean; data: ConfigApplyResultDto }>(
      '/config/models/levels',
      { level, hash },
    );
    return res.data;
  }

  /**
   * 写入向量模型配置（models.embedding，整段替换）
   *
   * 生效边界是 restart-required：embedding provider 在 knowledge 子进程与
   * memory 存储启动时装配，热改不会生效。
   *
   * @param embedding - embedding 配置（apiKey 可为 `${VAR}`；缺省=保留现有值）
   * @param hash - 乐观锁 hash
   */
  async updateModelEmbedding(
    embedding: Record<string, unknown>,
    hash: string,
  ): Promise<ConfigApplyResultDto> {
    const res = await this.putJson<{ ok: boolean; data: ConfigApplyResultDto }>(
      '/config/models/embedding',
      { embedding, hash },
    );
    return res.data;
  }

  /** 移除向量模型配置（退回纯关键词检索；需重启生效） */
  async clearModelEmbedding(hash: string): Promise<ConfigApplyResultDto> {
    const res = await this.deleteJson<{ ok: boolean; data: ConfigApplyResultDto }>(
      `/config/models/embedding?hash=${encodeURIComponent(hash)}`,
    );
    return res.data;
  }

  /**
   * 写入重排模型配置（models.rerank，整段替换）
   *
   * 生效边界是 restart-required：rerank provider 在知识子进程启动时装配。
   *
   * @param rerank - rerank 配置（apiKey 可为 `${VAR}`；缺省=保留现有值）
   * @param hash - 乐观锁 hash
   */
  async updateModelRerank(
    rerank: Record<string, unknown>,
    hash: string,
  ): Promise<ConfigApplyResultDto> {
    const res = await this.putJson<{ ok: boolean; data: ConfigApplyResultDto }>(
      '/config/models/rerank',
      { rerank, hash },
    );
    return res.data;
  }

  /** 移除重排模型配置（检索退回融合排序；需重启生效） */
  async clearModelRerank(hash: string): Promise<ConfigApplyResultDto> {
    const res = await this.deleteJson<{ ok: boolean; data: ConfigApplyResultDto }>(
      `/config/models/rerank?hash=${encodeURIComponent(hash)}`,
    );
    return res.data;
  }

  /**
   * 写入决策模型配置（models.decision，整段替换）
   *
   * 生效边界是 restart-required：decision client 在消费点启动时装配。
   *
   * @param decision - decision 配置（apiKey 可为 `${VAR}`；缺省=保留现有值）
   * @param hash - 乐观锁 hash
   */
  async updateModelDecision(
    decision: Record<string, unknown>,
    hash: string,
  ): Promise<ConfigApplyResultDto> {
    const res = await this.putJson<{ ok: boolean; data: ConfigApplyResultDto }>(
      '/config/models/decision',
      { decision, hash },
    );
    return res.data;
  }

  /** 移除决策模型配置（微决策走现有路径；需重启生效） */
  async clearModelDecision(hash: string): Promise<ConfigApplyResultDto> {
    const res = await this.deleteJson<{ ok: boolean; data: ConfigApplyResultDto }>(
      `/config/models/decision?hash=${encodeURIComponent(hash)}`,
    );
    return res.data;
  }

  /**
   * 向量模型连通测试（不落盘）：表单当前值真发一次 embed；
   * apiKey 留空 = 用盘上已存 key（与服务端保留语义一致）。
   */
  async testModelEmbedding(
    embedding: Record<string, unknown>,
  ): Promise<ModelCapabilityTestResultDto> {
    const res = await this.postJson<{ ok: boolean; data: ModelCapabilityTestResultDto }>(
      '/config/models/embedding/test',
      { embedding },
    );
    return res.data;
  }

  /** 重排模型连通测试（不落盘）：表单当前值真发一次 rerank */
  async testModelRerank(
    rerank: Record<string, unknown>,
  ): Promise<ModelCapabilityTestResultDto> {
    const res = await this.postJson<{ ok: boolean; data: ModelCapabilityTestResultDto }>(
      '/config/models/rerank/test',
      { rerank },
    );
    return res.data;
  }

  /** 决策模型连通测试（不落盘）：表单当前值真发一次 noul 决策 */
  async testModelDecision(
    decision: Record<string, unknown>,
  ): Promise<ModelCapabilityTestResultDto> {
    const res = await this.postJson<{ ok: boolean; data: ModelCapabilityTestResultDto }>(
      '/config/models/decision/test',
      { decision },
    );
    return res.data;
  }

  // ──────────────────────────────────
  // Public API: Config admin — agents (P2)
  // ──────────────────────────────────

  /** agent 列表 + hash */
  async getConfigAgents(): Promise<ConfigAgentsViewDto> {
    const res = await this.getJson<{ ok: boolean; data: ConfigAgentsViewDto }>('/config/agents');
    return res.data;
  }

  /** 新增 agent（agents[] 条目 + 可选类型模板渲染载荷：AGENTS.md / persona 四件套 / skills / 产物语言） */
  async createConfigAgent(req: {
    agent: Record<string, unknown>;
    agentsMd?: string;
    personaFiles?: Array<{ file: string; content: string }>;
    skills?: Array<{ id: string; name: string; description: string; content: string; tools?: string[] }>;
    lang?: 'zh' | 'en';
    hash: string;
  }): Promise<ConfigApplyResultDto> {
    const res = await this.postJson<{ ok: boolean; data: ConfigApplyResultDto }>('/config/agents', req);
    return res.data;
  }

  /** 更新 agent（**字段级合并**：只发变更字段；effectPolicy 二级合并保留高级旋钮；null=删键） */
  async updateConfigAgent(
    agentId: string,
    agent: Record<string, unknown>,
    hash: string,
  ): Promise<ConfigApplyResultDto> {
    const res = await this.putJson<{ ok: boolean; data: ConfigApplyResultDto }>(
      `/config/agents/${encodeURIComponent(agentId)}`,
      { agent, hash },
    );
    return res.data;
  }

  /** 下线 agent（home/persona 保留） */
  async deleteConfigAgent(agentId: string, hash: string): Promise<ConfigApplyResultDto> {
    const res = await this.deleteJson<{ ok: boolean; data: ConfigApplyResultDto }>(
      `/config/agents/${encodeURIComponent(agentId)}?hash=${encodeURIComponent(hash)}`,
    );
    return res.data;
  }

  /** 读 persona（AGENTS.md 全文 + 内容 hash） */
  async getAgentPersona(agentId: string): Promise<{ content: string | null; hash: string }> {
    const res = await this.getJson<{ ok: boolean; data: { content: string | null; hash: string } }>(
      `/config/agents/${encodeURIComponent(agentId)}/persona`,
    );
    return res.data;
  }

  /** 写 persona（AGENTS.md；保存即热生效） */
  async updateAgentPersona(agentId: string, content: string, hash: string): Promise<{ hash: string }> {
    const res = await this.putJson<{ ok: boolean; data: { hash: string } }>(
      `/config/agents/${encodeURIComponent(agentId)}/persona`,
      { content, hash },
    );
    return res.data;
  }

  /** 列出 persona/ 补充件（file + content + 内容 hash） */
  async getAgentPersonaFiles(
    agentId: string,
  ): Promise<Array<{ file: string; content: string; hash: string }>> {
    const res = await this.getJson<{
      ok: boolean;
      data: Array<{ file: string; content: string; hash: string }>;
    }>(`/config/agents/${encodeURIComponent(agentId)}/persona/files`);
    return res.data;
  }

  /** 读单个 persona/ 补充件（不存在 content=null，hash=空内容 hash） */
  async getAgentPersonaFile(
    agentId: string,
    file: string,
  ): Promise<{ content: string | null; hash: string }> {
    const res = await this.getJson<{ ok: boolean; data: { content: string | null; hash: string } }>(
      `/config/agents/${encodeURIComponent(agentId)}/persona/files/${encodeURIComponent(file)}`,
    );
    return res.data;
  }

  /** 写单个 persona/ 补充件（不存在则创建；保存即热生效） */
  async updateAgentPersonaFile(
    agentId: string,
    file: string,
    content: string,
    hash: string,
  ): Promise<{ hash: string }> {
    const res = await this.putJson<{ ok: boolean; data: { hash: string } }>(
      `/config/agents/${encodeURIComponent(agentId)}/persona/files/${encodeURIComponent(file)}`,
      { content, hash },
    );
    return res.data;
  }

  /** agent 角色模板清单（生成器） */
  async getAgentRolePresets(): Promise<AgentRolePresetDto[]> {
    const res = await this.getJson<{ ok: boolean; data: AgentRolePresetDto[] }>(
      '/config/presets/agent-roles',
    );
    return res.data;
  }

  /** 配置段清单（含 spec.auth 段权——WebUI 角色渲染判权依据，前端不手抄段清单） */
  async listConfigSections(): Promise<ConfigSectionSpecDto[]> {
    const res = await this.getJson<{ ok: boolean; data: ConfigSectionSpecDto[] }>('/config/sections');
    return res.data;
  }

  /** 读单个配置段视图（脱敏现值 + 段级 JSON Schema） */
  async getConfigSection(section: string): Promise<ConfigSectionViewDto | null> {
    const res = await this.getJson<{ ok: boolean; data: ConfigSectionViewDto | null }>(
      `/config/sections/${encodeURIComponent(section)}`,
    );
    return res.data ?? null;
  }

  /**
   * 通用段写回（白名单段；`'[redacted]'` 占位叶子 = 保持现值；value 传 null = 清段）。
   * 危险段（security/effectPolicy/…）要求认证部署（无认证 503）。
   */
  async updateConfigSection(section: string, value: unknown, hash: string): Promise<ConfigApplyResultDto> {
    const res = await this.putJson<{ ok: boolean; data: ConfigApplyResultDto }>(
      `/config/sections/${encodeURIComponent(section)}`,
      { value, hash },
    );
    return res.data;
  }

  /** 未知键列表（告警不阻断；UI 黄条 + 手动清理） */
  async getConfigUnknownKeys(): Promise<{ keys: string[]; hash: string }> {
    const res = await this.getJson<{ ok: boolean; data: { keys: string[]; hash: string } }>(
      '/config/unknown-keys',
    );
    return res.data;
  }

  /** 清理未知键（显式动作，删除前列出清单） */
  async cleanupConfigUnknownKeys(hash: string): Promise<ConfigApplyResultDto> {
    const res = await this.postJson<{ ok: boolean; data: ConfigApplyResultDto }>(
      '/config/cleanup-unknown-keys',
      { hash },
    );
    return res.data;
  }

  /** 配置备份清单（P3 回滚 UI） */
  async getConfigBackups(): Promise<Array<{ path: string; mtimeMs: number; size: number }>> {
    const res = await this.getJson<{
      ok: boolean;
      data: Array<{ path: string; mtimeMs: number; size: number }>;
    }>('/config/backups');
    return res.data;
  }

  /** 回滚配置到备份（全量热重建） */
  async rollbackConfig(backupPath: string, hash: string): Promise<ConfigApplyResultDto> {
    const res = await this.postJson<{ ok: boolean; data: ConfigApplyResultDto }>('/config/rollback', {
      backupPath,
      hash,
    });
    return res.data;
  }

  /** 另存为角色模板（从 agent 的 AGENTS.md 生成） */
  async saveAgentAsTemplate(
    agentId: string,
    opts: { id: string; label?: string; description?: string },
  ): Promise<AgentRolePresetDto> {
    const res = await this.postJson<{ ok: boolean; data: AgentRolePresetDto }>(
      `/config/agents/${encodeURIComponent(agentId)}/save-as-template`,
      opts,
    );
    return res.data;
  }

  /** 角色模板渲染（服务端单一渲染实现；lang 决定 persona 产物语言，缺省服务端 zh） */
  async renderAgentRolePreset(
    presetId: string,
    slots: { agentName: string; addressToUser: string },
    lang?: 'zh' | 'en',
  ): Promise<RenderedAgentRoleDto> {
    const res = await this.postJson<{ ok: boolean; data: RenderedAgentRoleDto }>(
      '/config/presets/agent-roles/render',
      { presetId, ...slots, lang },
    );
    return res.data;
  }

  private buildHeaders(): Record<string, string> {
    const headers: Record<string, string> = {
      Accept: 'application/json',
    };
    if (this.options.apiKey) {
      headers.Authorization = `Bearer ${this.options.apiKey}`;
    }
    // 租户身份独立头（apiKey 闸占用 Authorization；两层凭证各走各道）
    if (this.options.registryToken) {
      headers['X-Registry-Token'] = this.options.registryToken;
    }
    return headers;
  }

  /**
   * 登录 registry（②③模式）：(tenant?, name) + password → token。
   *
   * @param payload - name 或 {tenant, name} + password
   * @returns 签发的 token
   */
  async registryLogin(payload: { name: string; password: string; tenant?: string }): Promise<string> {
    const headers: Record<string, string> = { 'Content-Type': 'application/json', Accept: 'application/json' };
    // /registry/login 已豁免 apiKey 闸（①信任模型收口）：租户不持 console key 也可换发
    // token；带 Authorization 仅当持有 key（免密名登录的宿主面前提也走它）
    if (this.options.apiKey) headers.Authorization = `Bearer ${this.options.apiKey}`;
    const res = await fetch(`${this.options.baseUrl}${this.options.restPath ?? '/api/v1'}/registry/login`, {
      method: 'POST',
      headers,
      body: JSON.stringify(payload),
    });
    const body = (await res.json()) as { ok: boolean; data?: { token?: string; expiresAt?: number; user?: unknown }; error?: string };
    if (!res.ok || !body.ok || !body.data?.token) {
      throw new Error(body.error ?? `login_failed_http_${res.status}`);
    }
    return body.data.token;
  }

  // ── Registry 管理面（arch/tenant-management-plane.md M2 消费面）──
  // wire DTO 为 JSON 形状（brand 在传输层退化为 string）；鉴权走 buildHeaders 双头。

  /** 当前登录身份（「我」标记与权限提示用） */
  async registryMe(): Promise<RegistryUserDto> {
    const res = await this.getJson<{ ok: boolean; data: { user: RegistryUserDto } }>('/registry/me');
    return res.data.user;
  }

  /** 本租户详情 + 成员列表（租户面） */
  async registryTenantSelf(): Promise<{ tenant: RegistryTenantDto; members: RegistryUserDto[] }> {
    const res = await this.getJson<{ ok: boolean; data: { tenant: RegistryTenantDto; members: RegistryUserDto[] } }>(
      '/registry/tenants/self',
    );
    return res.data;
  }

  /** 租户全量列表（平台 admin 专属；非平台身份服务端 403） */
  async registryListTenants(): Promise<RegistryTenantDto[]> {
    const res = await this.getJson<{ ok: boolean; data: RegistryTenantDto[] }>('/registry/tenants');
    return res.data;
  }

  /** 模型目录全量列表（E1，平台 admin 专属） */
  async registryListOfferings(): Promise<RegistryOfferingDto[]> {
    const res = await this.getJson<{ ok: boolean; data: RegistryOfferingDto[] }>('/registry/offerings');
    return res.data;
  }

  /** 建目录条目（平台 admin）：displayName + 供给接线（providerRef/modelId） */
  async registryCreateOffering(payload: {
    displayName: string;
    providerRef: string;
    modelId: string;
    contextWindow?: number;
    reasoning?: boolean;
    enabled?: boolean;
  }): Promise<RegistryOfferingDto> {
    const res = await this.postJson<{ ok: boolean; data: RegistryOfferingDto }>(
      '/registry/offerings',
      payload,
    );
    return res.data;
  }

  /** 改目录条目（增改停；停用 = enabled false） */
  async registryUpdateOffering(
    offeringId: string,
    patch: {
      displayName?: string;
      providerRef?: string;
      modelId?: string;
      contextWindow?: number | null;
      reasoning?: boolean | null;
      enabled?: boolean;
    },
  ): Promise<RegistryOfferingDto> {
    const res = await this.patchJson<{ ok: boolean; data: RegistryOfferingDto }>(
      `/registry/offerings/${encodeURIComponent(offeringId)}`,
      patch,
    );
    return res.data;
  }

  /** 权益（E2）：租户集读面（权益面板；catalog 序列化走 toTenantOfferingView，不变量 6） */
  async registryListTenantEntitlements(tenantId: string): Promise<RegistryEntitlementsViewDto> {
    const res = await this.getJson<{ ok: boolean; data: RegistryEntitlementsViewDto }>(
      `/registry/entitlements/tenant/${encodeURIComponent(tenantId)}`,
    );
    return res.data;
  }

  /** 租户集勾选（set=upsert；「租户集 ⊆ 目录」越级服务端拒 registry_invalid_entitlement） */
  async registrySetTenantEntitlement(
    tenantId: string,
    payload: { offeringId: string; enabled: boolean },
  ): Promise<RegistryTenantEntitlementDto> {
    const res = await this.putJson<{ ok: boolean; data: RegistryTenantEntitlementDto }>(
      `/registry/entitlements/tenant/${encodeURIComponent(tenantId)}`,
      payload,
    );
    return res.data;
  }

  /** 租户集撤销（删行=取消勾选；审计账本留存） */
  async registryRevokeTenantEntitlement(tenantId: string, offeringId: string): Promise<void> {
    await this.deleteJson(
      `/registry/entitlements/tenant/${encodeURIComponent(tenantId)}/${encodeURIComponent(offeringId)}`,
    );
  }

  /** 成员面板 per-user 读面（账号集 + 租户集上限 + 目录视图） */
  async registryListUserEntitlements(userId: string): Promise<RegistryUserEntitlementsViewDto> {
    const res = await this.getJson<{ ok: boolean; data: RegistryUserEntitlementsViewDto }>(
      `/registry/entitlements/user/${encodeURIComponent(userId)}`,
    );
    return res.data;
  }

  /** 账号集收窄（fail-closed：enabled=true 越租户集服务端拒） */
  async registrySetUserEntitlement(
    userId: string,
    payload: { offeringId: string; enabled: boolean },
  ): Promise<RegistryUserEntitlementDto> {
    const res = await this.putJson<{ ok: boolean; data: RegistryUserEntitlementDto }>(
      `/registry/entitlements/user/${encodeURIComponent(userId)}`,
      payload,
    );
    return res.data;
  }

  /** 账号集覆盖撤销（回「继承租户集」态） */
  async registryRevokeUserEntitlement(userId: string, offeringId: string): Promise<void> {
    await this.deleteJson(
      `/registry/entitlements/user/${encodeURIComponent(userId)}/${encodeURIComponent(offeringId)}`,
    );
  }

  // ── E3 用量看板 + 自助用量 + 配额（arch/enterprise-platform.md §6-E3 判据 2）──

  /** 自助用量（member 只读）：我的本周期用量与剩余配额 */
  async usageSelf(period?: string): Promise<UsageSelfDto> {
    const q = period ? `?period=${encodeURIComponent(period)}` : '';
    const res = await this.getJson<{ ok: boolean; data: UsageSelfDto }>(`/usage/self${q}`);
    return res.data;
  }

  /** 用量看板（平台/租户 admin）：按用户 + 按模型聚合 + 每用户配额状态 */
  async usageSummary(period?: string): Promise<UsageSummaryDto> {
    const q = period ? `?period=${encodeURIComponent(period)}` : '';
    const res = await this.getJson<{ ok: boolean; data: UsageSummaryDto }>(`/usage/summary${q}`);
    return res.data;
  }

  /** 配额策略列表（admin；租户 admin 只见本租户默认策略） */
  async registryListQuotaPolicies(): Promise<RegistryQuotaPolicyDto[]> {
    const res = await this.getJson<{ ok: boolean; data: RegistryQuotaPolicyDto[] }>(
      '/registry/quota-policies',
    );
    return res.data;
  }

  /** 设置配额策略（upsert；per-subject 周期总额） */
  async registrySetQuota(payload: {
    scope: 'tenant' | 'user';
    subjectId: string;
    name: string;
    limits: Record<string, number>;
  }): Promise<RegistryQuotaPolicyDto> {
    const res = await this.putJson<{ ok: boolean; data: RegistryQuotaPolicyDto }>(
      '/registry/quota',
      payload,
    );
    return res.data;
  }

  /** 删除配额策略（回到「无配额 = 不限」） */
  async registryDeleteQuota(scope: 'tenant' | 'user', subjectId: string): Promise<void> {
    await this.deleteJson(
      `/registry/quota?scope=${encodeURIComponent(scope)}&subjectId=${encodeURIComponent(subjectId)}`,
    );
  }

  /** 加人（租户 admin / 平台 admin） */
  async registryAddMember(payload: {
    name: string;
    password?: string;
    role?: RegistryUserRoleDto;
  }): Promise<RegistryUserDto> {
    const res = await this.postJson<{ ok: boolean; data: RegistryUserDto }>('/registry/tenants/self/users', payload);
    return res.data;
  }

  /** 角色任命/降级（service 护栏：最后 admin 不可降、平台 admin 归平台管） */
  async registrySetUserRole(userId: string, role: RegistryUserRoleDto): Promise<RegistryUserDto> {
    const res = await this.patchJson<{ ok: boolean; data: RegistryUserDto }>(
      `/registry/tenants/self/users/${encodeURIComponent(userId)}`,
      { role },
    );
    return res.data;
  }

  /** 启用/停用成员（E4 三闸：停用即撤全部 token + 拒新 run；最后活跃 admin 不可停） */
  async registrySetUserStatus(userId: string, status: RegistryUserStatusDto): Promise<RegistryUserDto> {
    const res = await this.patchJson<{ ok: boolean; data: RegistryUserDto }>(
      `/registry/tenants/self/users/${encodeURIComponent(userId)}`,
      { status },
    );
    return res.data;
  }

  /** 移除成员（级联撤 token；名下有 agent 时 409） */
  async registryRemoveMember(userId: string): Promise<{ removed: boolean }> {
    const res = await this.deleteJson<{ ok: boolean; data: { removed: boolean } }>(
      `/registry/tenants/self/users/${encodeURIComponent(userId)}`,
    );
    return res.data;
  }

  /** admin 重置成员密码（重置即撤销旧会话 token） */
  async registryResetMemberPassword(userId: string, password: string): Promise<{ updated: boolean }> {
    const res = await this.postJson<{ ok: boolean; data: { updated: boolean } }>(
      `/registry/tenants/self/users/${encodeURIComponent(userId)}/password`,
      { password },
    );
    return res.data;
  }

  /** 自改密码（账户自助面；旧密码错 401 invalid_credentials；撤销其他会话保留当前） */
  async registryChangeOwnPassword(payload: {
    currentPassword: string;
    newPassword: string;
  }): Promise<{ tokensRevoked: number }> {
    const res = await this.postJson<{ ok: boolean; data: { tokensRevoked: number } }>(
      '/registry/me/password',
      payload,
    );
    return res.data;
  }

  /** 退出登录（撤销当前会话 token 票面值；前端随后清本地凭据并回登录页） */
  async registryLogout(): Promise<void> {
    await this.postJson<{ ok: boolean }>('/registry/logout', {});
  }

  /** 可见 registry agents（租户内按可见性收窄） */
  async registryListAgents(): Promise<RegistryAgentDto[]> {
    const res = await this.getJson<{ ok: boolean; data: RegistryAgentDto[] }>('/registry/agents');
    return res.data;
  }

  /** 建 registry agent（definition 白名单由服务端裁决） */
  async registryCreateAgent(payload: {
    name: string;
    definition?: string;
    visibility?: RegistryAgentVisibilityDto;
    homeRef?: string;
  }): Promise<RegistryAgentDto & RegistryAttachDto> {
    const res = await this.postJson<{ ok: boolean; data: RegistryAgentDto & RegistryAttachDto }>(
      '/registry/agents',
      payload,
    );
    return res.data;
  }

  /** 改 registry agent（内容字段 owner 可改；ownerUserId 转移 = 管理闸） */
  async registryUpdateAgent(
    agentId: string,
    patch: {
      name?: string;
      definition?: string;
      visibility?: RegistryAgentVisibilityDto;
      homeRef?: string | null;
      ownerUserId?: string;
    },
  ): Promise<RegistryAgentDto & Partial<RegistryAttachDto>> {
    const res = await this.patchJson<{ ok: boolean; data: RegistryAgentDto & Partial<RegistryAttachDto> }>(
      `/registry/agents/${encodeURIComponent(agentId)}`,
      patch,
    );
    return res.data;
  }

  /** 删 registry agent（级联 bindings/mounts；家当缺省保留，purge=true 显式回收） */
  async registryDeleteAgent(agentId: string, opts?: { purge?: boolean }): Promise<{ deleted: boolean; purged?: boolean; purgeError?: string }> {
    const qs = opts?.purge ? '?purge=true' : '';
    const res = await this.deleteJson<{ ok: boolean; data: { deleted: boolean; purged?: boolean; purgeError?: string } }>(
      `/registry/agents/${encodeURIComponent(agentId)}${qs}`,
    );
    return res.data;
  }

  /** 渠道绑定列表（租户域） */
  async registryListBindings(): Promise<RegistryBindingDto[]> {
    const res = await this.getJson<{ ok: boolean; data: RegistryBindingDto[] }>('/registry/bindings');
    return res.data;
  }

  /** 建渠道绑定（写闸 = 目标 agent owner / 租户 admin / 平台 admin） */
  async registryCreateBinding(payload: {
    platform: string;
    identity: string;
    agentId: string;
    ownerUserId?: string;
    sessionPolicy?: RegistrySessionPolicyDto;
  }): Promise<RegistryBindingDto> {
    const res = await this.postJson<{ ok: boolean; data: RegistryBindingDto }>('/registry/bindings', payload);
    return res.data;
  }

  /** 改渠道绑定（换目标 agent / sessionPolicy；双向闸） */
  async registryUpdateBinding(
    bindingId: string,
    patch: { agentId?: string; sessionPolicy?: RegistrySessionPolicyDto; ownerUserId?: string },
  ): Promise<RegistryBindingDto> {
    const res = await this.patchJson<{ ok: boolean; data: RegistryBindingDto }>(
      `/registry/bindings/${encodeURIComponent(bindingId)}`,
      patch,
    );
    return res.data;
  }

  /** 删渠道绑定 */
  async registryDeleteBinding(bindingId: string): Promise<{ deleted: boolean }> {
    const res = await this.deleteJson<{ ok: boolean; data: { deleted: boolean } }>(
      `/registry/bindings/${encodeURIComponent(bindingId)}`,
    );
    return res.data;
  }

  /** 挂载列表（可按消费者/源过滤） */
  async registryListMounts(filter?: {
    consumerType?: RegistryMountConsumerTypeDto;
    consumerId?: string;
    sourceId?: string;
  }): Promise<RegistryMountDto[]> {
    const qs = new URLSearchParams();
    if (filter?.consumerType) qs.set('consumerType', filter.consumerType);
    if (filter?.consumerId) qs.set('consumerId', filter.consumerId);
    if (filter?.sourceId) qs.set('sourceId', filter.sourceId);
    const suffix = qs.size > 0 ? `?${qs.toString()}` : '';
    const res = await this.getJson<{ ok: boolean; data: RegistryMountDto[] }>(`/registry/mounts${suffix}`);
    return res.data;
  }

  /** 建挂载（session 挂载需 agentId 物化锚；project 挂载服务端 501 未实装） */
  async registryCreateMount(payload: {
    consumerType: RegistryMountConsumerTypeDto;
    consumerId: string;
    sourceId: string;
    sourceType?: RegistryMountSourceTypeDto;
    agentId?: string;
  }): Promise<RegistryMountDto> {
    const res = await this.postJson<{ ok: boolean; data: RegistryMountDto }>('/registry/mounts', payload);
    return res.data;
  }

  /** 删挂载（先撤知识面执法行再删定义记录） */
  async registryDeleteMount(mountId: string): Promise<{ deleted: boolean }> {
    const res = await this.deleteJson<{ ok: boolean; data: { deleted: boolean } }>(
      `/registry/mounts/${encodeURIComponent(mountId)}`,
    );
    return res.data;
  }

  /** 知识源列表（platform 公共 + 本租户） */
  async registryListKnowledgeSources(): Promise<RegistryKnowledgeSourceDto[]> {
    const res = await this.getJson<{ ok: boolean; data: RegistryKnowledgeSourceDto[] }>(
      '/registry/knowledge-sources',
    );
    return res.data;
  }

  /** 建知识源（location 围栏由服务端裁决；platform scope 仅平台 admin） */
  async registryCreateKnowledgeSource(payload: {
    name: string;
    location: string;
    kind?: string;
    scope?: RegistrySourceScopeDto;
    description?: string;
  }): Promise<RegistryKnowledgeSourceDto> {
    const res = await this.postJson<{ ok: boolean; data: RegistryKnowledgeSourceDto }>(
      '/registry/knowledge-sources',
      payload,
    );
    return res.data;
  }

  /** 删知识源（先撤执法行再删定义记录） */
  async registryDeleteKnowledgeSource(sourceId: string): Promise<{ deleted: boolean }> {
    const res = await this.deleteJson<{ ok: boolean; data: { deleted: boolean } }>(
      `/registry/knowledge-sources/${encodeURIComponent(sourceId)}`,
    );
    return res.data;
  }
}

// ── Registry wire DTO（JSON 形状；brand 传输层退化为 string）──

export type RegistryUserRoleDto = 'admin' | 'member';
/** 账号状态（E4）：active=正常 / disabled=停用 */
export type RegistryUserStatusDto = 'active' | 'disabled';
/** offering 类型（E4 扩展位）：model=LLM（现值）/ feature=预留（schema only，不实现） */
export type RegistryOfferingTypeDto = 'model' | 'feature';
export type RegistryAgentVisibilityDto = 'private' | 'tenant';
export type RegistrySessionPolicyDto = 'per-user' | 'per-chat' | 'per-message';
export type RegistryMountConsumerTypeDto = 'agent' | 'project' | 'session';
export type RegistryMountSourceTypeDto = 'knowledge' | 'project';
export type RegistrySourceScopeDto = 'platform' | 'tenant';

/** 模型目录条目（E1；平台面 DTO 含供给接线，租户面序列化剥除随 E2） */
export interface RegistryOfferingDto {
  offeringId: string;
  displayName: string;
  /** 平台面：`models.providers` key（不出租户序列化） */
  providerRef: string;
  /** 平台面：provider `models[].id`（不出租户序列化） */
  modelId: string;
  contextWindow: number | null;
  reasoning: boolean | null;
  /** E4 扩展位：model=LLM（现值）/ feature=预留（schema only，不实现） */
  offeringType: RegistryOfferingTypeDto;
  enabled: boolean;
  createdAt: number;
  updatedAt: number;
}

/** 租户/用户可见 offering 视图（E2；不变量 6：无 providerRef/modelId——toTenantOfferingView） */
export interface RegistryTenantOfferingViewDto {
  offeringId: string;
  displayName: string;
  contextWindow: number | null;
  reasoning: boolean | null;
  enabled: boolean;
}

/** 租户集条目（E2 tenant_entitlements） */
export interface RegistryTenantEntitlementDto {
  tenantId: string;
  offeringId: string;
  enabled: boolean;
  quotaPolicyId: string | null;
  createdAt: number;
  updatedAt: number;
}

/** 账号集覆盖条目（E2 user_entitlements；无行 = 继承租户集） */
export interface RegistryUserEntitlementDto {
  userId: string;
  tenantId: string;
  offeringId: string;
  enabled: boolean;
  quotaPolicyId: string | null;
  createdAt: number;
  updatedAt: number;
}

/** 权益面板读面（租户集 + 可勾选目录视图） */
export interface RegistryEntitlementsViewDto {
  entitlements: RegistryTenantEntitlementDto[];
  catalog: RegistryTenantOfferingViewDto[];
}

/** 成员面板 per-user 读面（账号集 + 租户集上限 + 目录视图） */
export interface RegistryUserEntitlementsViewDto {
  entitlements: RegistryUserEntitlementDto[];
  tenantEntitlements: RegistryTenantEntitlementDto[];
  catalog: RegistryTenantOfferingViewDto[];
}

/** E3 配额逐单位状态（quota_exceeded / 看板剩余） */
export interface QuotaUnitStateDto {
  unit: string;
  used: number;
  limit: number;
  remaining: number;
  exhausted: boolean;
}

/** E3 主体本周期配额状态（policyId null = 无配额不限） */
export interface QuotaStateDto {
  periodKey: string;
  policyId: string | null;
  units: QuotaUnitStateDto[];
  exhausted: boolean;
  exhaustedUnit: string | null;
}

/** E3 本周期已用（逐单位） */
export interface QuotaUsageDto {
  uncached_input_tokens?: number;
  output_tokens?: number;
  llm_calls?: number;
}

/** E3 自助用量（member 只读） */
export interface UsageSelfDto {
  periodKey: string;
  usage: QuotaUsageDto;
  quota: QuotaStateDto | null;
}

/** E3 用量看板（平台/租户 admin） */
export interface UsageSummaryDto {
  periodKey: string;
  byUser: Array<{
    userId: string | null;
    tenantId: string | null;
    usage: QuotaUsageDto;
    quota: QuotaStateDto | null;
  }>;
  byOffering: Array<{
    offeringId: string | null;
    llmCalls: number;
    inputUncachedTokens: number;
    outputTokens: number;
  }>;
}

/** E3 配额策略（per-subject 周期总额） */
export interface RegistryQuotaPolicyDto {
  quotaPolicyId: string;
  name: string;
  period: string;
  limits: Record<string, number>;
  scope: 'tenant' | 'user';
  subjectId: string;
  createdAt: number;
  updatedAt: number;
}

export interface RegistryTenantDto {
  tenantId: string;
  name: string;
  createdAt: number;
}

export interface RegistryUserDto {
  userId: string;
  tenantId: string;
  name: string;
  isPlatformAdmin: boolean;
  role: RegistryUserRoleDto;
  /** 账号状态（E4）：active=正常 / disabled=停用（三闸全拒） */
  status: RegistryUserStatusDto;
  createdAt: number;
}

export interface RegistryAgentDto {
  agentId: string;
  tenantId: string;
  ownerUserId: string;
  visibility: RegistryAgentVisibilityDto;
  name: string;
  definition: string;
  homeRef: string | null;
  createdAt: number;
  updatedAt: number;
}

/** agent 创建/定义变更后的运行时挂载回执（显式降级，不装成功） */
export interface RegistryAttachDto {
  runtimeAttached: boolean;
  runtimeAttachError?: string;
}

export interface RegistryBindingDto {
  bindingId: string;
  tenantId: string;
  platform: string;
  identity: string;
  agentId: string;
  ownerUserId: string | null;
  sessionPolicy: RegistrySessionPolicyDto;
  createdAt: number;
}

export interface RegistryMountDto {
  mountId: string;
  tenantId: string;
  consumerType: RegistryMountConsumerTypeDto;
  consumerId: string;
  sourceType: RegistryMountSourceTypeDto;
  sourceId: string;
  /** session 挂载的反物化锚（消费会话所属 agent）；agent/project 挂载为 null */
  agentRef: string | null;
  createdAt: number;
}

export interface RegistryKnowledgeSourceDto {
  sourceId: string;
  scope: RegistrySourceScopeDto;
  /** platform 库为 null */
  tenantId: string | null;
  name: string;
  createdAt: number;
}
