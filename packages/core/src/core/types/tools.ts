/**
 * 工具系统类型
 *
 * 工具定义、执行上下文、处理函数、注册记录。
 *
 * `ToolParameter` 保留字段用于参数校验：类型、必填、枚举、范围、长度、正则，以及嵌套对象与数组。
 */

/**
 * HITL 确认决策（SEC-7 单模型）。
 *
 * - `deny` / `approve`：仅本次（不缓存）
 * - `approve_session`：本 session 内同 key 免再确认（key 含 sessionId）
 * - `approve_always`：进程生命周期内同 agent 同 key 免再确认（key 含 agentId）
 *
 * 缺 scope id 时对应记忆降级为 one-shot（不放大授权）。
 */
export type HitlDecision = 'deny' | 'approve' | 'approve_session' | 'approve_always';

/**
 * 确认结果（可带归因；ops P5「确认人身份入审计」）。
 * 裸 {@link HitlDecision} 仍合法（无归因 = 审计如实缺省）。
 */
export interface ConfirmOutcome {
  decision: HitlDecision;
  /**
   * 谁批的（**署名**，随 channel 判读可信度，非认证实名）：`gateway` = 本地控制台
   * 按会话角色署名（web 无认证层，可被仿冒）、`webhook` = 回执方自证。未知时省略，
   * 绝不凭空编造。
   */
  approver?: string;
  /** 经哪条通道（`gateway` | `webhook` | …） */
  channel?: string;
  /** 拒绝来源标注（如 `no_session_scope`）；无此字段 = 人工决策 */
  reason?: string;
}

/** 工具来源 */
export interface ToolSource {
  /** 来源类型 */
  kind: 'builtin' | 'plugin' | 'mcp' | 'subsystem' | 'custom';
  /** 来源标识（plugin ID / MCP server ID / subsystem ID） */
  origin: string;
  /** 信任级别 */
  trustLevel: 'builtin' | 'official' | 'third-party' | 'untrusted';
}

/** 工具参数定义 */
export interface ToolParameter {
  type: 'string' | 'number' | 'boolean' | 'object' | 'array';
  description: string;
  required?: boolean;
  enum?: Array<string | number>;
  properties?: Record<string, ToolParameter>;
  items?: ToolParameter;
  default?: unknown;
  /** 数值参数最小值（inclusive） */
  minimum?: number;
  /** 数值参数最大值（inclusive） */
  maximum?: number;
  /** 字符串最小长度 */
  minLength?: number;
  /** 字符串最大长度 */
  maxLength?: number;
  /** 字符串正则表达式（无首尾斜杠） */
  pattern?: string;
  /** 数组最少元素数 */
  minItems?: number;
  /** 数组最多元素数 */
  maxItems?: number;
}

/** 工具定义 */
/**
 * Capability tags on a tool. Security policy (reduced tool surface) keys off
 * these, never off display names (D5-a).
 */
export const TOOL_CAPABILITIES = [
  'exec',
  'egress',
  'send',
  'dynamic-code',
  'fs-read',
  'fs-write',
  /** Local host introspection beyond the workspace (process table, …) */
  'host-read',
  'memory',
  /** Local VCS porcelain (fixed argv allowlist; no arbitrary shell) */
  'vcs',
  /** Project script runner (npm/pnpm/yarn run — executes workspace code) */
  'runner',
] as const;

export type ToolCapability = (typeof TOOL_CAPABILITIES)[number];

export interface ToolDefinition {
  name: string;
  description: string;
  parameters: Record<string, ToolParameter>;
  /** What this tool can do. Required for plugins; builtins are tagged. */
  capabilities?: ToolCapability[];
  permissions?: string[];
  requiresConfirmation?: boolean;
  timeoutMs?: number;
  /** 工具版本 */
  version?: string;
  /** 是否已废弃 */
  deprecated?: boolean;
  /** 废弃说明 */
  deprecatedMessage?: string;
}

/**
 * 工具文件效应写入口（ToolEffectPolicy L3 / I5）。
 *
 * 实现必须在落盘前记 undo，使「编辑重发」可逆放本轮工具文件效应。
 * 禁止提供“只写不记”的旁路实现——回滚能力不得可选。
 */
/** 写入守卫选项（由 ToolContext.refuseFinalSymlink 派生） */
export interface ToolWriteOptions {
  /**
   * 最终组件若为符号链接则拒绝写入，而不是穿透到链接目标。
   * 用于闭合「包含检查通过后、落盘前被换成链接」的窗口。
   */
  refuseFinalSymlink?: boolean;
}

export interface ToolFileEffects {
  /** 覆盖/新建写入（整文件字节） */
  writeFile(path: string, data: string | Uint8Array, options?: ToolWriteOptions): Promise<void>;
  /** 追加写入 */
  appendFile(path: string, data: string | Uint8Array, options?: ToolWriteOptions): Promise<void>;
  /** 删除前记 before（shell rm / mv）；discard 恢复 */
  recordDelete(path: string, before: string | Uint8Array): Promise<void>;
  /** 标记新建（零 before）；discard 删除 */
  recordCreate(path: string, after?: string | Uint8Array): Promise<void>;
  /** 重命名记账（delete+create） */
  recordRename(from: string, to: string): Promise<void>;
  /** 显式 before/after 的覆盖记账（shell diff）；first before 不被覆盖 */
  recordOverwrite(path: string, before: string | Uint8Array, after?: string | Uint8Array): Promise<void>;
  /** 不可逆效应清单（§5.6）；写入 undo/not-reversed.json，不进 log.jsonl */
  noteNotReversed(payload: {
    reason: 'inventory_only' | 'budget_truncated' | 'no_roots' | 'shell_journal_off';
    created?: string[];
    modified?: string[];
    deleted?: string[];
  }): Promise<void>;
}

/** 记忆面效应域（ToolEffectPolicy L3；knowledge 不在此列） */
export type MemoryEffectDomain = 'memory' | 'cognition' | 'wisdom';

/**
 * 记忆面效应 journal（ToolEffectPolicy L3）。
 *
 * 在 store 写口前记 before/身份，供编辑重发逆放。steward 异步写不进本轮 journal。
 */
export interface MemoryEffectJournal {
  /** INSERT 逆放 = 按 id 删除 */
  recordInsert(domain: MemoryEffectDomain, id: string): Promise<void>;
  /** UPDATE/softDelete 等：逆放 = 恢复 before */
  recordUpdate(domain: MemoryEffectDomain, id: string, before: unknown): Promise<void>;
  /** 硬删除：逆放 = 恢复 before 整行 */
  recordDelete(domain: MemoryEffectDomain, id: string, before: unknown): Promise<void>;
}

/**
 * 会话附件写入口（附件路线）。
 *
 * 与 photo_capture → sessionAttachment 同款通路：媒体字节进附件存储，
 * 工具结果只携带引用。同一会话的写入串行（服务内部串行化）。
 */
export interface ToolAttachmentStore {
  /**
   * 注册会话附件（字节入库）。
   *
   * @param input - 文件名 + MIME + 字节（成本闸后载荷）
   * @returns 附件 id（引用）
   * @throws 超限 / 类型不允许（fail-loud，工具侧降级处置）
   */
  save(input: { name: string; mimeType: string; data: Uint8Array }): Promise<string>;
  /**
   * 附件绝对路径（挂 url 形态 ImageBlock 引用用）。
   *
   * @param attachmentId - save 返回的附件 id
   * @returns 绝对路径
   */
  absolutePath(attachmentId: string): string;
}

/** 工具执行上下文 */
export interface ToolExecutionContext {
  sessionId: string;
  agentId: string;
  /**
   * 本 episode 的 Run 标识（审计 / 作业归因，如 schedule.createdBy.runId）。
   * 由 Runner 经 RunScope 注入。
   */
  runId?: string;
  /**
   * 本次 run 的租户归属（arch/multi-tenancy.md §4；Runner 经 principal 注入）。
   * 缺省 = 宿主面语义（全量可见）；在场则检索/读取类工具强制按租户收口。
   */
  tenantId?: string;
  messages: import('./messages.js').Message[];
  abortSignal?: AbortSignal;
  cwd?: string;
  /**
   * 只读会话附件根（OP-15）：file 系工具可读，不可写。
   * 路径解析优先命中这些 root；见 arch/knowledge-session-attachments.md §7。
   */
  attachmentRoots?: string[];
  /**
   * 拒绝最终组件为符号链接的文件读写（来自 effectPolicy.refuseFinalSymlink）。
   * 由 Runner 注入；缺省视为 false。
   */
  refuseFinalSymlink?: boolean;
  /**
   * 拒绝匹配这些 glob 的路径（相对允许根匹配，同时匹配文件名）。
   * 由 Runner 注入；缺省为空 = 不拒绝任何路径。
   */
  pathDenylist?: readonly string[];
  /**
   * 文件效应写入口（L3 undo）。文件写工具必须经此落盘。
   * 由 Runner 注入 TurnFileUndoLog；缺失时文件写工具必须拒绝执行。
   */
  fileEffects: ToolFileEffects;
  /**
   * 会话附件写入口（附件路线，arch/file-read-image-view.md §0/§2.1）：
   * 媒体字节入库（session attachments），工具结果只放引用（attachmentId + url 形态块）。
   * 由 Runner 经 RunToolRuntime 注入；缺失 = 无附件存储，工具必须显式降级
   * （指针 + 标注），禁止把字节塞回 result（base64 不入持久层）。
   */
  attachments?: ToolAttachmentStore;
  /**
   * 记忆面效应 journal（L3）。memory 写工具/装饰器经此记账。
   * 由 Runner 注入；缺失时记忆写必须拒绝执行（禁止静默免记）。
   */
  memoryEffects: MemoryEffectJournal;
  /** L2 允许根（effectPolicy）；省略 = 不限制 */
  pathRoots?: string[];
  /**
   * Session turn-undo roots (`sessions/<sid>/undo`) that tools must not write.
   * Injected by the Runner via `resolveSessionUndoPaths`. When present, guards
   * compare real path prefixes; when absent, tools use a path-segment fallback.
   */
  undoRoots?: string[];
  /** Jail network posture (D4-c). Defaults from effect mode: host/project open, workspace/untrusted deny. */
  networkPolicy?: 'open' | 'deny' | 'allowlist';
  /**
   * Credential binding strict mode (SEC-3c). true = empty bindings cannot resolve.
   * Set for untrusted runs / credentials.requireBindings config.
   */
  requireCredentialBindings?: boolean;
  /** D7: refuse supervised fallback when the process jail cannot be applied. */
  requireJail?: boolean;
  /** ops P0: authorized no-jail (effectPolicy.jail=none) — skip jail wrapping, note `disabled_by_config`. */
  disableJail?: boolean;
  /** Allow $HOME writes in jail (project/host). */
  homeWrite?: boolean;
  /** Execute-time degradation hook (run-level securityDegraded). */
  noteSecurityDegraded?: (reason: string) => void;
  /**
   * 人类输入等待回传（预算口径）：ask_user 等阻塞式人机工具在等待结束后回传等待时长，
   * 预算层从 wall-clock 中扣除——等人不算引擎运行时长（wall-clock 安全阀只管活跃运行，
   * 不因用户思考/离场而误杀 run）。由 Runner 经 RunToolRuntime 注入；
   * 缺失时等待照常计入（口径收紧方向，不放松预算）。
   */
  noteHumanWait?: (ms: number) => void;
  /**
   * 无人值守回合（`arch/jobs.md` §3.5）：定时/计划触发的 Run 没有人在看。
   * 判据单源：Runner 按 `principal.actorType === 'timer'` 注入。`ask_user` 等
   * 交互工具应立即 fail-loud 拒绝（挂起等人 = 死锁），确认闸 fail-fast deny。
   */
  unattended?: boolean;
  /**
   * 工具部分输出通道（展示用途；如长命令的中间输出）。
   *
   * 经 Loop `AgentTool.execute` 的 `onUpdate` 转发，最终到达 UI 的
   * `tool.exec.update` 事件；载荷会被 SecurityGuard 出口扫描扣发违规部分，
   * 发射端应自行节流（如按输出块）且只传增量/尾部。
   */
  onUpdate?: (partial: { content?: unknown }) => void;
  /**
   * ops 审计回传（ops P2）：工具侧把动作/越权写入记入统一审计账本。
   * 失败不阻断业务（调用方降级通道处置），工具侧不感知存储。
   */
  recordOpsEvent?: (record: { event: string; data: Record<string, unknown> }) => void;
  /** L2 级别 */
  pathContainment?: 'strict' | 'soft' | 'none';
  /**
   * 会话模型输入模态（`ResolvedModel.input` 透传，engine 经 toolRuntime 注入）。
   * 图像挂载判据的模型能力半区——判据唯一出口仍是 core `modelAcceptsInput`。
   * 缺省 = 纯文本（同 `modelAcceptsInput` 语义）：file_read 不挂图，只回文字指针+元信息。
   */
  modelInput?: import('./agent-definition.js').ModelInputType[];
  /**
   * host-gate 效应确认（P4）。effects=host-gate 时非事务效应必须经此。
   * 由 Runner 注入宿主回调；缺失时非事务效应拒绝执行。
   * 返回 {@link HitlDecision} 或 {@link ConfirmOutcome}（带归因：谁批的/哪条通道，
   * ops P5 入审计）：`approve` 仅本次；`approve_session` / `approve_always`
   * 由引擎 HitlDecisionCache 记账（宿主不缓存）——session 按 sessionId，always 按 agentId。
   */
  confirmEffect?: (intent: {
    kind: 'file.write' | 'shell' | 'memory.write' | 'other' | 'runner' | 'vcs';
    path?: string;
    mode?: string;
    transactional?: boolean;
    command?: string;
    cwd?: string;
    domain?: string;
    description?: string;
    // 引擎侧确认窗（毫秒）：宿主卡片生命周期须严格晚于它结束，否则宿主超时先 settle
    // 会把 confirm_timeout 误标成 confirm_denied（两个消费者看到两个故事）
    timeoutMs?: number;
  }) => Promise<HitlDecision | ConfirmOutcome>;
  /** P4：engine | host-gate */
  effectChannel?: 'engine' | 'host-gate';
  /**
   * 提权策略（ops P3/P4，resolved）：priv_exec 的匹配面（allowlist 全等 / full 全量档）。
   * 请求者授权另由 toolRights deny('priv_exec') 表达（SEC-2 / §8.6）。
   */
  escalation?: {
    policy: 'none' | 'allowlist' | 'full';
    via: 'sudo' | 'direct';
    allow: Array<{ id?: string; cmd: string; args?: string[]; confirm?: boolean; cwd?: string }>;
  };
  /**
   * 危险命令减速带 resolved（§6）：`full` 档 priv_exec 的 pre-exec 闸与确认超时共用。
   * timeoutMs = 确认超时（超时一律 deny）；这是事故减速带，不是安全边界。
   */
  dangerousCommands?: {
    policy: 'confirm' | 'deny' | 'off';
    timeoutMs: number;
  };
  /**
   * 会话参与者身份（SEC-2 / ops P5「参与者身份入账」）：提权请求/拒绝审计的
   * requester 载荷。谁**能请求**由 toolRights 求交决定（确认 ≠ 请求者可信）。
   */
  sessionParticipants?: Array<{ agentId: string; roleId: string }>;
  /** L1：false 时不启用 timeoutMs 看门狗 */
  processLimits?: boolean;
  /** shell 工具策略（deny=拒绝 shell；无 L4 时不能「只禁越界」） */
  shellEscape?: 'deny' | 'confirm' | 'allow';
  /** shell 记账深度（§5.6） */
  shellJournal?: 'snapshot' | 'off';
  /** shell 快照预算；缺省不限 */
  shellJournalLimit?: { maxFiles?: number; maxBytes?: number; maxFileSize?: number };
}

/** 工具处理函数 */
export type ToolHandler = (
  args: Record<string, unknown>,
  context: ToolExecutionContext,
) => Promise<unknown>;

/** 结果老化函数的输入（原始调用参数 + 原始结果） */
export interface ToolResultAgingInput {
  /** 原始调用参数（未经 ageToolArgs 降级） */
  args: Readonly<Record<string, unknown>>;
  /** 原始工具结果（未序列化；工具返回什么就是什么） */
  result: unknown;
  /** 结果正文的序列化字符数（默认规则的判据） */
  chars: number;
}

/**
 * 工具结果老化函数：把「已过期的结果」重新表达为短标记/摘要。
 *
 * 约束（违反会破坏前缀缓存与 write-once）：
 * - **必须是纯函数**：同 (args, result) 恒返回同字节。不得读时钟、随机数、外部状态。
 *   （老化计划每次装配都从完整历史重算，视图逐请求变化会让整段前缀失效。）
 * - 返回 `undefined` = 不老化（保留原文），不是错误。
 *
 * @returns 替换文本；undefined 表示保留原文
 */
export type ToolResultAger = (input: ToolResultAgingInput) => string | undefined;

/** 已注册的工具 */
export interface RegisteredTool {
  definition: ToolDefinition;
  handler: ToolHandler;
  /** 工具来源（用于权限控制和可观测性） */
  source?: ToolSource;
  /**
   * 执行模式（唯一声明源，透传 AgentTool.executionMode 供 Loop 调度器读取）。
   * 声明 'sequential' 的工具所在 tool_call 批次整体串行执行（按 tool_calls 顺序）。
   * fs 写工具必须声明：否则同一批次对同一文件的并发读改写互相覆盖（丢失编辑）。
   */
  executionMode?: 'parallel' | 'sequential';
  /**
   * 参数可随结果老化（**缺省 false = 参数原样保留**）。
   *
   * 仅「参数本身会成为污染源」的工具应开启：典型是 `file_write`——`content` 是
   * 整份文件正文，既占空间，又会在文件后续被改动后变成与当前内容不符的过期副本。
   *
   * 开启后长值替换为**对象形**标记 `{"$octopi_elided":{...}}`：该形态放进 string
   * 参数即 schema 违规、被执行边界拒收（OP-TOOL-1 定案：可被回抄的是文本形标记）。
   */
  ageArgs?: boolean;
  /**
   * 结果老化策略（唯一声明源，透传 AgentTool.ageResult 供老化层读取）。
   *
   * 写在这里 = 与 handler 同处：这个工具的结果「该留什么、怎么留」由它自己决定，
   * 读代码的人不必去别处查表。未声明 = 走引擎默认规则（`maxPointerChars` 长度判据）。
   *
   * 老化层按**工具名**取函数（`RunScope.tools` → `AgentTool.ageResult`），
   * 不经 toolBus 旁路，也不依赖 AgentTool 携带 `ToolDefinition`。
   */
  ageResult?: ToolResultAger;
}
