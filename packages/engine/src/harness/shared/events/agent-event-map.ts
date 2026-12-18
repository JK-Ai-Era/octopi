/**
 * AgentEventMap / AgentEvents — 产品事件词表
 *
 * @layer harness/shared/events — 非 Core Kernel。
 * 生产端在 Runner 桥接、reliability、SecurityGuard、orchestration、archive。
 * Core 只提供开放 AgentEvent + EventBus 机制。
 *
 * stream.fallback_* 以 loop/types.ts 的 AgentLoopEvent 为准；桥接透传 type，
 * 不在本 Map 重复定义。
 */

// ── 规范事件载荷 ──

export interface AgentEventMap {
  // ── 引擎桥接（yield → bus） ──
  'engine.start': { sessionId?: string };
  'engine.end': {
    reason: string;
    /**
     * 停止闸门（P5 终态口径）：仅 `reason='should_stop'` 时带出——
     * security_blocked 单次拦截也会置位 stopReason 但 run 正常跑完，
     * 非 should_stop 一律不带，防止把正常完成误报成停止。
     */
    stopReason?: string;
  };
  'engine.error': {
    error: string;
    /**
     * 来源类别（退出码轴）：'model' = 模型层（LLM 调用彻底失败，重试可能有意义）；
     * 'internal' = 引擎侧（持久化/内部异常/授权拒绝，盲目重试无意义）。
     * 缺省按 'model' 处理（向后兼容）。
     */
    kind?: 'model' | 'internal';
    /** 细分原因：model 时为 ErrorReason（auth/rate_limit/…，classifyError 单源）；internal 时如 denied */
    reason?: string;
  };
  /**
   * 模型调用即将重试（重试窗口对用户可见）
   *
   * 此前重试不产生任何事件：一次 52 分钟停滞期间前端零反馈。
   * `attempt` 从 1 起；`delayMs` 是**即将**等待的退避时长（通知先于等待发出）。
   */
  'engine.model_retry': {
    attempt: number;
    maxAttempts: number;
    reason: string;
    delayMs: number;
    error: string;
  };
  'step.start': Record<string, never>;
  'llm.usage': {
    usage: import('@octopi-agent/core/types/step.js').TokenUsage;
  };
  'step.end': {
    /** 本次调用的正文；error=true 时 = 中断前的部分流出（不是回答，不得当回复外发） */
    content?: string;
    userText?: string;
    hasToolCalls: boolean;
    phase: 'pre_tools' | 'final';
    truncated?: boolean;
    stopped?: boolean;
    /** 本次 LLM 调用失败（只出现在重试中途；彻底失败走 agent_end reason='error'） */
    error?: boolean;
    usage?: import('@octopi-agent/core/types/step.js').TokenUsage;
    /** F3 LLM 计时摘要（loop turn_end 透传；Run 页签耗时区消费） */
    llmTiming?: import('@octopi-agent/core/loop/types.js').LoopLLMTiming;
    /** 上下文用量三量纲（P0-C 单源分账）：provider 实测（usage/stale 写入）；无实测不写不猜 */
    promptTokensActual?: number;
    /** 请求视图估算（校准后，最近一次 assemble 口径；estimate 写入，压缩后清空待下轮重算） */
    viewTokensEst?: number;
    /** 全量原文估算（仅 Run 页签展示，不进决策/主显示） */
    rawTokens?: number;
    contextWindow?: number;
    /** 当前上下文大小快照（显示槽）：只随真实用量写入（stale 回填不带，不冒名新实测）——
     *  web 顶栏「xxx / xxx」前段唯一取数源（持久化同源） */
    contextSize?: import('../../context/types.js').ContextSizeSnapshot;
  };
  'tool.exec.start': {
    toolCallId: string;
    toolName: string;
    args?: unknown;
  };
  'tool.exec.end': {
    toolCallId: string;
    toolName: string;
    args?: unknown;
    hasError?: boolean;
    result?: unknown;
    durationMs?: number;
    /** 行动简述 */
    purpose?: string;
  };
  /**
   * 工具执行中的部分输出（展示通道；不进对话历史、不参与 afterToolCall 定形）。
   * 载荷已经过 SecurityGuard 出口扫描（与 tool.exec.end 同一判定），违规部分被扣发。
   */
  'tool.exec.update': {
    toolCallId: string;
    toolName: string;
    /** 部分输出内容（对齐 LoopToolResult.content 语义；发射端已截断） */
    content?: unknown;
  };
  /** ToolEffectPolicy §5.6 效应账本摘要（turn 级；Observer tool.effect） */
  'tool.effect.ledger': {
    entries: number;
    truncated?: boolean;
    notReversed?: {
      reason: string;
      created?: string[];
      modified?: string[];
      deleted?: string[];
    };
  };
  /** Runner 收口计时（F3 `[timing]` 探针转正；wait/build/run_end 分段，事件旁路 eventSink） */
  'run.timing': {
    stage: 'run_start' | 'context_ready' | 'run_end';
    /** 排队/等锁耗时（stage=run_start） */
    waitMs?: number;
    /** 上下文组装耗时，从拿锁后起算（stage=context_ready） */
    buildMs?: number;
    /** 消息数（stage=context_ready） */
    msgs?: number;
    /** system prompt 稳定前缀字符数（E8 后不含易变快照） */
    sysChars?: number;
    /** grounding 估算 tokens（stage=context_ready） */
    groundingTokens?: number;
    /** run 总耗时（stage=run_end） */
    durMs?: number;
    /** 观测口径结束原因（stage=run_end） */
    reason?: string;
    /** 循环结束原因（stage=run_end） */
    loopEnd?: string;
    /** 停止闸门原因（stage=run_end） */
    stopReason?: string;
  };

  // ── 预算 / 过程监督 ──
  'budget.exceeded': {
    reason: 'wall_clock' | 'steps' | 'tool_calls';
    report?: unknown;
  };
  'run_guard.stopped': { reason: string; userMessage?: string };
  'run_guard.recovered': { reason: string; actions: string[] };

  // ── 安全 ──
  'injection.detected': {
    severity?: string;
    description?: string;
    [k: string]: unknown;
  };
  'sensitive_data.detected': {
    severity?: string;
    description?: string;
    [k: string]: unknown;
  };
  'policy.violated': {
    severity?: string;
    description?: string;
    [k: string]: unknown;
  };
  /** 工具/输出被 SecurityGuard 拦截 */
  'security.blocked': {
    reason?: string;
    toolName?: string;
    action?: string;
    severity?: string;
    violations?: Array<{ type?: string; severity?: string; description?: string }>;
    [k: string]: unknown;
  };
  'security.behavior_blocked': {
    reason?: string;
    [k: string]: unknown;
  };
  /** 模型输出出口闸处置（audit/redact/block；channel:'model_output'，非停止闸门） */
  'security.model_output.gated': {
    channel?: string;
    action?: string;
    types?: string[];
    count?: number;
    /** 泄露熔断记账（block 才计）：strike=窗口内拦截数，terminal=达阈值已中止 */
    strike?: number;
    strikeLimit?: number;
    windowSize?: number;
    windowUsed?: number;
    total?: number;
    terminal?: boolean;
    userMessage?: string;
    detail?: string;
    [k: string]: unknown;
  };

  // ── Session / Task ──
  'session.lifecycle.updated': {
    sessionId: string;
    status?: string;
    [k: string]: unknown;
  };
  'session.ended': {
    sessionId?: string;
    agentId?: string;
    reason?: string;
  };
  /** 会话展示元数据变更（标题等；UI 列表刷新） */
  'session.updated': {
    sessionId: string;
    title?: string;
    titleSource?: 'snippet' | 'auto' | 'user';
    updatedAt?: number;
  };
  /** Persona 磁盘解析失败（Runner） */
  'persona.resolve.failed': {
    error: string;
  };
  /** 上下文压缩开始（主动摘要 / 硬溢出 / 手动；UI 可显示进行中） */
  'context.compact.start': {
    reason: 'proactive' | 'overflow' | 'manual';
    tokensBefore?: number;
    threshold?: number;
  };
  /** 上下文压缩结束 */
  'context.compact.end': {
    reason: 'proactive' | 'overflow' | 'manual';
    tokensBefore?: number;
    tokensAfter?: number;
    /** 当前上下文大小快照（显示槽；tokens 与 tokensAfter 同值同源，报告尺）。
     *  只在真压缩完成时携带——0/0（无新压缩）与 cancelled（中止零写入）不带 = 显示不动 */
    contextSize?: import('../../context/types.js').ContextSizeSnapshot;
    durationMs?: number;
    cached?: boolean;
    /** true=中止收尾（本轮作废、零写入）——不是「压缩完成」，UI 不得显示 compacted */
    cancelled?: boolean;
  };
  /** 上下文压缩受阻（failed=压缩失败已回退截断；denied=before_compaction 策略拒绝，非故障） */
  'context.compact.error': {
    reason?: 'proactive' | 'overflow' | 'manual';
    error: string;
    kind?: 'denied' | 'failed';
    durationMs?: number;
  };
  /**
   * overflow 症状告警（P3 红线 7）：守门人触发 = 罕见异常信号，每次触发打告警。
   * proactive_failed=A 类（前馈溢出，proactive 失效症状）；config_drift/config_missing=F 类实证；
   * structural_over_budget=D 类（保护段超限）；window_mismatch=F 类归因未定（收缩兜底）。
   */
  'context.overflow.alert': {
    symptom:
      | 'proactive_failed'
      | 'config_drift'
      | 'config_missing'
      | 'structural_over_budget'
      | 'window_mismatch';
    message: string;
    estimatedTokens?: number;
    contextWindow?: number;
    trigger?: 'T1' | 'T2' | 'T3';
  };
  /** 摘要请求进行中（P3）：请求已发出、等 provider 返回——UI 据此显示「已发出 N 条 / 预算 Ms」而非只显示「进行中」 */
  'context.compact.progress': {
    reason?: 'proactive' | 'overflow' | 'manual';
    /** 当前阶段（当前只有 summarize：请求已发出、等 provider 返回） */
    phase: 'summarize';
    /** 摘要请求体量（JSON 字符数）——事故里就是它从 ~150KB 涨到 2.13MB */
    requestChars?: number;
    /** 摘要请求体量的 token 估算（与会话侧同口径）——面板据此显示，避免「字符 vs token」量纲混排 */
    requestTokens?: number;
    /** 摘要请求消息条数 */
    requestMessages?: number;
    /** 本次调用的单次预算（ms）；缺失 = 不设预算 */
    timeoutMs?: number;
  };
  /**
   * 摘要输出闸门判定结果（可观测）：每次闸门检查都上报，无论通过与否。
   *
   * 事故背景（2026-11-13）：一次摘要被判污染触发 strict 重试，重发整份 348k token
   * 请求（+59s），但全程零事件——UI 只显示「已等待 Ns」，日志无迹可查。闸门必须
   * fail-loud：判定理由、命中量、被丢弃的输出体量都要如实上报。
   */
  'context.compact.contamination': {
    reason?: 'proactive' | 'overflow' | 'manual';
    /** 判定结论；null = 干净通过 */
    verdict: 'clean' | 'canned_refusal' | 'transcript_shape' | 'verbatim_echo';
    /** 第几次尝试（1=首次，2=strict 重试） */
    attempt: number;
    /** 回声命中行数 / 命中字符数（仅 verbatim_echo 有意义） */
    echoHits?: number;
    echoHitChars?: number;
    /** 被判定输出的字符数 */
    textChars?: number;
    /** 是否因此触发重试（true = 本次输出被丢弃且跟进针对性重试） */
    retryTriggered: boolean;
    /** 正向模板校验：交接书四段标题在位（false = 结构可疑） */
    templateOk?: boolean;
    /** 本判定是否属可重试类（false = 误伤类，直接降级不重试——修复④） */
    retryable?: boolean;
    /** 命中上下文片段（单行化、有界，取证用——修复⑤） */
    hitExcerpts?: string[];
    /** 被拒输出全文留痕（销毁前的证据；超上限头+尾保全、显式省略标记——修复⑤） */
    rejectedText?: string;
  };
  /** 摘要请求 cache-miss 旁路/穷尽可观测（F22）：no_prefix=无同形前缀，window_guard=前缀放不下改文本化旁路，window_exhausted=最终失败 */
  'context.compact.summarize_fallback': {
    reason?: 'proactive' | 'overflow';
    fallback?: string;
    cached?: boolean;
  };
  /**
   * system prompt 七层装配完成（AssembleManifest 可观测快照）
   * UI 用此事件渲染 Context Runtime；不进入模型输入。
   */
  'context.layers.assembled': {
    sessionId: string;
    agentId?: string;
    /** Assembler 原始清单 */
    manifest: import('../../context/layer-types.js').AssembleManifest;
    /** 本轮启用的层 id（区分 unregistered） */
    enabledLayerIds?: import('../../context/layer-types.js').ContextLayerId[];
    /** 检索查询（memory/knowledge empty 解释用） */
    query?: string;
    assembledAt?: number;
    /** 装配失败回退 concat 时为 true */
    fallback?: boolean;
    fallbackError?: string;
  };
  /**
   * turn_context 消息侧插槽定形（knowledge_grounding / session_attachments）
   *
   * 与 context.layers.assembled 同属上下文面板易变组快照源：Runner 在槽正文
   * 定形后补发，Gateway/Store 合并进同一 ContextLayersSnapshot.messageSlots。
   */
  'context.slots.assembled': {
    sessionId: string;
    agentId?: string;
    assembledAt?: number;
    slots: import('../../context/layer-snapshot.js').MessageSlotView[];
    usedSlotTokens?: number;
  };
  /**
   * Run 作用域观测快照（摘要；全文经 REST run/scope/messages）
   * Observer 通道：开发/调试；不进入模型输入。
   */
  'run.scope.ready': {
    sessionId: string;
    agentId?: string;
    runId: string;
    scope: import('../../observability/observer/types.js').RunScopeView;
    messages?: import('../../observability/observer/types.js').RunMessagesSummary;
  };
  /** Run messages 快照摘要（entry/final） */
  'run.scope.messages': {
    sessionId: string;
    agentId?: string;
    runId: string;
    phase: 'entry' | 'final';
    summary: import('../../observability/observer/types.js').RunMessagesSummary;
  };
  /** LLM 实际输入（ContextEngine assemble 出口；Observer 通道） */
  'run.scope.llm': {
    sessionId: string;
    agentId?: string;
    runId?: string;
    summary: import('../../observability/observer/types.js').RunMessagesSummary;
    estimatedTokens?: number;
  };
  /** RunMetricsCollector 快照（reliability → Observer） */
  'run.guard.metrics': import('../../run/reliability/harness-events.js').RunGuardMetricsEvent['data'];
  /** ops P0：jail 意图 × 实测后端（授权 vs 故障的事后判据，run 开始即记录） */
  'ops.jail.state': import('../../extension/execution-environment/effect-policy.js').OpsJailState;
  /** ops P2：run 级降级申报（securityDegraded 快照） */
  'ops.policy.degraded': {
    degradation: string[];
    requestedVsEffective: { requestedMode: string; mode: string };
    origin: { sessionId: string; agentId: string; runId?: string | null };
  };
  /** ops P2：安全配置漂移 → 拒新 run（§8.4） */
  'ops.config.security_changed': {
    changed: string[];
    action: string;
    /** 旧→新摘要（§7） */
    previousFingerprint: string | null;
    currentFingerprint: string | null;
    /** 谁改的无法从文件判定（agent 写与宿主写同样是磁盘字节）→ 如实 unattributed */
    source: 'unattributed';
    hostAttested: boolean;
    origin: { sessionId: string; agentId: string };
  };
  'task.created': { taskId: string; taskType: string; status: string };
  'task.started': { taskId: string; taskType: string; status: string };
  'task.completed': { taskId: string; taskType: string; status: string };
  'task.failed': { taskId: string; taskType: string; status: string; retryCount?: number };
  'task.cancelled': { taskId: string; taskType: string; status: string };
  'task.timeout': { taskId: string; taskType: string; status: string };
  'task.retrying': {
    taskId: string;
    taskType: string;
    status: string;
    retryCount: number;
    maxRetries: number;
    lastError?: string;
  };
}

export type KnownAgentEventType = keyof AgentEventMap;

export type TypedAgentEvent<K extends KnownAgentEventType> = {
  type: K;
  timestamp: number;
  agentId?: string;
  sessionId?: string;
  data?: AgentEventMap[K];
};

/**
 * 标准事件类型常量 — 与 AgentEventMap 一一对应
 *
 * 注意：`llm_stream_delta` 是 Loop 协议事件；SessionAwareRunner 桥接产出
 * 但**故意不 emit 到 EventBus**（防拥塞），因此不在本 Map。
 */
export const AgentEvents = {
  ENGINE_START: 'engine.start',
  ENGINE_END: 'engine.end',
  ENGINE_ERROR: 'engine.error',
  ENGINE_MODEL_RETRY: 'engine.model_retry',
  STEP_START: 'step.start',
  STEP_END: 'step.end',

  /** Runner 收口计时（F3 转正） */
  RUN_TIMING: 'run.timing',

  TOOL_EXEC_START: 'tool.exec.start',
  TOOL_EXEC_END: 'tool.exec.end',
  TOOL_EXEC_UPDATE: 'tool.exec.update',

  INJECTION_DETECTED: 'injection.detected',
  POLICY_VIOLATED: 'policy.violated',
  SENSITIVE_DATA_DETECTED: 'sensitive_data.detected',
  SECURITY_BLOCKED: 'security.blocked',
  SECURITY_BEHAVIOR_BLOCKED: 'security.behavior_blocked',
  SECURITY_MODEL_OUTPUT_GATED: 'security.model_output.gated',

  BUDGET_EXCEEDED: 'budget.exceeded',
  RUN_GUARD_STOPPED: 'run_guard.stopped',
  RUN_GUARD_RECOVERED: 'run_guard.recovered',

  SESSION_LIFECYCLE_UPDATED: 'session.lifecycle.updated',
  SESSION_ENDED: 'session.ended',
  SESSION_UPDATED: 'session.updated',
  PERSONA_RESOLVE_FAILED: 'persona.resolve.failed',
  CONTEXT_COMPACT_START: 'context.compact.start',
  CONTEXT_COMPACT_PROGRESS: 'context.compact.progress',
  CONTEXT_COMPACT_END: 'context.compact.end',
  CONTEXT_COMPACT_ERROR: 'context.compact.error',
  CONTEXT_LAYERS_ASSEMBLED: 'context.layers.assembled',
  CONTEXT_SLOTS_ASSEMBLED: 'context.slots.assembled',
  RUN_SCOPE_READY: 'run.scope.ready',
  RUN_SCOPE_MESSAGES: 'run.scope.messages',
  RUN_SCOPE_LLM: 'run.scope.llm',
  RUN_GUARD_METRICS: 'run.guard.metrics',
  OPS_JAIL_STATE: 'ops.jail.state',
  OPS_POLICY_DEGRADED: 'ops.policy.degraded',
  OPS_CONFIG_SECURITY_CHANGED: 'ops.config.security_changed',

  TASK_CREATED: 'task.created',
  TASK_STARTED: 'task.started',
  TASK_COMPLETED: 'task.completed',
  TASK_FAILED: 'task.failed',
  TASK_CANCELLED: 'task.cancelled',
  TASK_TIMEOUT: 'task.timeout',
  TASK_RETRYING: 'task.retrying',
} as const satisfies Record<string, KnownAgentEventType>;
