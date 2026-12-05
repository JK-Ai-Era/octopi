/**
 * Agent Loop v3 核心类型定义
 *
 * 设计原则：
 * 1. 核心循环只处理 LLM 协议层边界情况（截断、超时、中止）
 * 2. 所有"模型行为异常"的判断和处理都是策略，放 Harness 层
 * 3. 消息格式通过 convertToLlm 回调与 LLM 格式解耦
 * 4. 工具系统支持并行/串行、参数预处理、流式更新
 */

import type { Message, ThinkingLevel, ToolCall, ToolResult, TokenUsage, ToolSource, ToolResultAger } from '../core/types.js';
import type {
  ModelProvider,
  LLMMessage,
  LLMResponse,
  LLMStreamChunk,
  LLMToolDefinition,
} from '../core/interfaces/model-provider.js';

// ============================================================
// 1. Agent 上下文（循环工作区）
// ============================================================

/**
 * Agent 上下文 — agentLoop 的输入状态
 *
 * 注意：这是**可变工作区**，不是不可变快照。
 * agentLoop 会原地修改 `messages`（system 托管、assistant/tool 追加、transformContext 赋值）。
 * Harness `Agent` 持有同一引用；Runner 在 run 结束后把 `context.messages` 同步回 Session。
 */
export interface AgentContext {
  /** 系统提示词（引擎托管 system 的权威来源） */
  systemPrompt: string;
  /** 消息历史（循环内原地修改） */
  messages: Message[];
  /** 可用工具列表 */
  tools?: AgentTool[];
}

// ============================================================
// 2. 工具系统
// ============================================================

/**
 * Agent 工具定义
 *
 * 对齐 Pi 的 AgentTool：支持参数预处理、校验、并行/串行、流式更新。
 */
export interface AgentTool {
  name: string;
  description: string;
  /** UI 显示名（可选，默认用 name） */
  label?: string;
  parameters?: LLMToolDefinition['function']['parameters'];
  /** Host-assigned provenance for policy and observability; not a model argument. */
  source?: ToolSource;

  // ── 参数处理 ──
  /** 参数预处理（在 beforeToolCall 之前执行） */
  prepareArguments?: (args: unknown) => unknown;
  /** 参数校验（在 prepareArguments 之后执行） */
  validate?: (args: unknown) => { valid: boolean; error?: string };

  // ── 执行 ──
  /** 工具执行函数 */
  execute: (
    toolCallId: string,
    args: unknown,
    signal?: AbortSignal,
    onUpdate?: (partialResult: Partial<LoopToolResult>) => void,
  ) => Promise<LoopToolResult>;

  // ── 执行模式 ──
  /** 单工具粒度的执行模式覆盖。默认使用 AgentLoopConfig.toolExecution */
  executionMode?: 'parallel' | 'sequential';

  /**
   * 参数可随结果老化（透传自 `RegisteredTool.ageArgs`；缺省 false = 参数原样保留）。
   * 只有参数本身会变成污染源的工具有效（如 `file_write` 的整份文件正文）。
   */
  ageArgs?: boolean;
  /**
   * 结果老化策略（透传自 `RegisteredTool.ageResult`，唯一声明源在 RegisteredTool）。
   *
   * Loop 自身不消费它：老化层（Harness context）按工具名取用，决定历史结果的视图形态。
   * 与 `prepareArguments` / `validate` 同类——本类型承载执行期函数，不是纯数据投影；
   * 发给 LLM 的 schema 仍由 `buildToolDefinitions` 单独投影（只取 name/description/parameters）。
   */
  ageResult?: ToolResultAger;
}

/**
 * 工具结果（Agent Loop 专用，与 types.ts 的 ToolResult 区分）
 */
export interface LoopToolResult {
  toolCallId: string;
  name: string;
  content: unknown;
  isError?: boolean;
  durationMs?: number;
  /** 行动简述（人读/审批标题；arch/tool-call-purpose.md） */
  purpose?: string;
  /** 标记为 no-op（未产生实际变化），Harness 层用于循环检测 */
  noop?: boolean;
  /**
   * 提示 agent 应在当前工具批次后停止。
   * 不变量：批次内**所有**结果 terminate=true 时，agentLoop 以
   * `agent_end(reason='should_stop')` 干净结束。
   */
  terminate?: boolean;
  /** Host-assigned tool provenance, retained through events and persistence. */
  source?: ToolSource;
  /** Summary LLM 调用的 usage（用于 UsageLedger 归因） */
  summaryUsage?: import('../core/types/step.js').TokenUsage;
}

// ============================================================
// 3. 错误分类
// ============================================================

// ── 错误分类（规范定义在 interfaces/error-strategy.ts） ──
import type { ErrorReason, ClassifiedError } from '../core/interfaces/error-strategy.js';
export type { ErrorReason, ClassifiedError } from '../core/interfaces/error-strategy.js';

// ============================================================
// 4. 回调类型
// ============================================================

/** Raw tool-handler completion, including errors, independent of policy redaction. */
export type ToolCallObserver = (
  ctx: AfterToolCallContext & { durationMs?: number },
  signal?: AbortSignal,
) => Promise<void>;

/** beforeToolCall 上下文 */
export interface BeforeToolCallContext {
  toolCall: ToolCall;
  args: unknown;
  context: AgentContext;
}

/** beforeToolCall 返回值 */
export interface BeforeToolCallResult {
  block?: boolean;
  reason?: string;
  /** 阻止时是否应终止整个 agent 循环（默认 false） */
  terminate?: boolean;
}

/** beforeToolCall 回调 */
export type BeforeToolCallFn = (
  ctx: BeforeToolCallContext,
  signal?: AbortSignal,
) => Promise<BeforeToolCallResult | undefined>;

/** afterToolCall 上下文 */
export interface AfterToolCallContext {
  toolCall: ToolCall;
  args: unknown;
  result: LoopToolResult;
  context: AgentContext;
}

/** afterToolCall 返回值 */
export interface AfterToolCallResult {
  content?: unknown;
  isError?: boolean;
  terminate?: boolean;
}

/** afterToolCall 回调 */
export type AfterToolCallFn = (
  ctx: AfterToolCallContext,
  signal?: AbortSignal,
) => Promise<AfterToolCallResult | undefined>;

/** 轮次上下文 */
export interface StepContext {
  message: Message;
  toolResults: LoopToolResult[];
  context: AgentContext;
}

/** shouldStopAfterStep 回调 */
export type ShouldStopAfterStepFn = (ctx: StepContext) => Promise<boolean>;

/** onStepComplete 回调（Harness 内部使用，做副作用，不控制停止） */
export type OnStepCompleteFn = (ctx: StepContext) => Promise<void>;

/** 轮次配置更新 */
export interface BeforeStepContext extends StepContext {
  /** Zero-based model iteration index, including retries. */
  iteration: number;
}

export type BeforeStepFn = (ctx: BeforeStepContext) => Promise<StepUpdate | undefined>;

export interface StepUpdate {
  /**
   * 下一轮上下文。若传入**新对象**，Loop 只会把字段合并回原 context 引用
   * （Agent 持有同一对象），不会替换引用。
   */
  context?: AgentContext;
  model?: ModelProvider;
  /** Provider-neutral reasoning depth; authorization is a Harness/Host policy. */
  thinkingLevel?: ThinkingLevel;
}

/** prepareNextStep 回调 */
export type PrepareNextStepFn = (ctx: StepContext) => Promise<StepUpdate | undefined>;

/**
 * onError 回调（接收已分类的错误）
 *
 * 不变量：agentLoop 对 LLM 业务失败**永不 throw**。任何终止路径都先
 * yield `agent_end`（reason: 'error'），generator 正常结束，保证 UI/事件
 * 消费方总能看到终态。需要异常控制流的调用方应在自己的包装层根据
 * `agent_end` 自行 throw。
 *
 * - `retry`  — 重试当前迭代（yield 一条 error step_end 后 continue）
 * - `abort` — 干净结束（yield agent_end reason='error' 后 return）
 */
export type OnErrorFn = (error: ClassifiedError) => Promise<'retry' | 'abort'>;

// ============================================================
// 5. Observer 接口（简化版）
// ============================================================

/** LLM 调用计时摘要（F3：随 step_end 透传到观测通道，Run 页签耗时区消费） */
export interface LoopLLMTiming {
  callId?: string;
  /** 调用总耗时（发出请求 → 最终响应） */
  durationMs?: number;
  /** 首 token 延迟；无输出 token 时缺省 */
  ttftMs?: number;
  /** 请求正文字符近似（回归指标口径） */
  reqChars?: number;
  /** 工具定义字符近似（空工具集为 0） */
  toolChars?: number;
  /** 输出正文字符数 */
  outChars?: number;
  /** 停止原因（与 LLMResponse.finishReason 同构） */
  finishReason?: string;
}

export interface LoopObserver {
  /** 每次 LLM 调用开始。callId 全进程唯一（同 agent 并发 run 的计时隔离键；实现永远传，缺省仅兼容旧调用方）；reqChars/toolChars 为请求规模字符近似（回归指标口径） */
  onLLMStart?(params: {
    model: string;
    callId?: string;
    reqChars?: number;
    toolChars?: number;
  }): void;
  /** 首个输出 token 到达（TTFT；F3 `[timing]` 探针转正） */
  onLLMFirstToken?(params: { model: string; callId?: string; ttftMs: number }): void;
  /** LLM 调用结束（含 ttft/输出规模/停止原因，供 model.call.end 指标）；失败/中止路径也会触发（finishReason='error'） */
  onLLMEnd?(params: {
    model: string;
    callId?: string;
    usage?: TokenUsage;
    /** 本次调用 TTFT；无输出 token（空响应）时缺省 */
    ttftMs?: number;
    /** 输出正文字符数（response.content） */
    outChars?: number;
    /** 停止原因（与 LLMResponse.finishReason 同构） */
    finishReason?: string;
  }): void;
  onToolStart?(params: { toolCall: ToolCall }): void;
  onToolEnd?(params: { toolCall: ToolCall; result: LoopToolResult }): void;
}

// ============================================================
// 6. AgentLoopConfig（按关注点拆分为子接口）
// ============================================================

/** 工具执行钩子配置 */
export interface ToolHooksConfig {
  /** 原始 LLM 参数进入工具校验和安全回调前的纯准备阶段。 */
  prepareToolArguments?: (ctx: BeforeToolCallContext, signal?: AbortSignal) => Promise<unknown>;
  /** 工具执行前：安全检查/拦截。返回 { block: true } 阻止执行。 */
  beforeToolCall?: BeforeToolCallFn;
  /** 工具执行后：结果修改/日志/验证。 */
  afterToolCall?: AfterToolCallFn;
  /** 已执行 raw ToolHandler 后的观察点；异常不改变工具结果。 */
  onToolCallComplete?: ToolCallObserver;
  /**
   * 工具执行中：部分输出通知（展示通道副作用，不控制执行、不进对话历史）。
   * 经 `AgentTool.execute` 的 `onUpdate` 参数转发给工具；回调异常不中断工具。
   */
  onToolUpdate?: (params: { toolCall: ToolCall; partial: Partial<LoopToolResult> }) => void;
  /**
   * 结果出口打码（SEC-17）：工具结果 / 错误文案 / 部分输出进入转录前的值级脱敏。
   * 纯函数、幂等；由 Harness 注入（密文登记表在 Harness 侧，Loop 保持无策略）。
   */
  scrubToolResult?: <T>(value: T) => T;
  /** 工具执行模式：parallel（默认）或 sequential */
  toolExecution?: 'parallel' | 'sequential';
}

/** 模型轮控制钩子配置 */
export interface StepHooksConfig {
  /** 用户层停止条件（始终被调用，返回 true 停止） */
  shouldStopAfterStep?: ShouldStopAfterStepFn;
  /** 轮次完成通知（Harness 内部，做副作用，不控制停止） */
  onStepComplete?: OnStepCompleteFn;
  /** 每次模型调用前：已授权的配置变换或终止请求。 */
  beforeStep?: BeforeStepFn;
  /** 动态切换 model/context/thinkingLevel */
  prepareNextStep?: PrepareNextStepFn;
  /** 错误处理（接收已分类的错误） */
  onError?: OnErrorFn;
}

/**
 * Agent Loop 配置
 *
 * 核心循环的所有可配置行为都在这里。
 * 不包含可靠性机制（planningRetry、loopDetection 等），这些在 Harness 层。
 *
 * 按关注点拆分为子接口：
 * - ToolHooksConfig: 工具执行钩子
 * - StepHooksConfig: 模型轮控制钩子
 */
// ============================================================
// 请求视图（缓存前缀的原子产物）
// ============================================================

/**
 * 一次 LLM 请求的完整视图：**消息与工具面同批产出**。
 *
 * 为什么要成对：prompt 缓存的前缀顺序是 `tools → system → messages`。
 * 只要 tools 与 messages 分别由不同调用点各自拼装，任何一侧漏改都会让前缀
 * 从第一字节断开，而症状只是「cached=0 + 变慢」——从 2026-11-12 事故学到的教训是：
 * 完整性不能靠调用点的自觉，要由类型保证「取不到一半」。
 *
 * 约定：
 * - 缓存敏感场景（会话请求、摘要请求）必须消费同一份 RequestView；
 * - 唯一允许的差异是**尾部追加**（摘要指令），绝不前置或插队；
 * - `aging` 由上游决定并作为入参传入，装配侧不重新推导（否则会静默推进老化而烧前缀）。
 */
export interface RequestView {
  /** 已转换成 provider 消息格式的完整前缀（system 在首位，与 wire 请求一一对应） */
  messages: LLMMessage[];
  /** 与 messages 同批解析的工具面；空数组表示该请求不带 tools */
  tools: LLMToolDefinition[];
}

export interface AgentLoopConfig extends ToolHooksConfig, StepHooksConfig {
  // ── 核心（唯一必需） ──
  model: ModelProvider;

  // ── 消息格式边界 ──
  /**
   * 内部消息格式 → LLM 请求视图。
   *
   * 返回 {@link RequestView} 时，工具面以它为准——loop 不再自行推导，
   * 保证会话请求与摘要请求（同形前缀）工具面逐字节同源。
   * 返回 `LLMMessage[]`（旧签名）时，loop 回落到 `buildToolDefinitions(context.tools)`。
   */
  convertToLlm?: (
    messages: Message[],
    signal?: AbortSignal,
  ) => Promise<LLMMessage[] | RequestView>;
  /** Provider request-only projection; never assigned to the mutable message workspace. */
  transformLlmMessages?: (messages: LLMMessage[]) => Promise<LLMMessage[]>;

  // ── 上下文变换 ──
  /** LLM 调用前：压缩/注入/修改消息。在 convertToLlm 之前执行。 */
  transformContext?: (messages: Message[], signal?: AbortSignal) => Promise<Message[]>;

  // ── 消息队列（由 Harness / 调用方注入 get*Messages） ──
  /** 获取 steering 消息（当前 step 结束后注入） */
  getSteeringMessages?: () => Promise<Message[]>;
  /** 获取 followUp 消息（agent 即将停止时注入） */
  getFollowUpMessages?: () => Promise<Message[]>;

  // ── 可观测性 ──
  observer?: LoopObserver;

  // ── 超时配置 ──
  /** 模型调用空闲超时（默认 300s，见 DEFAULT_MODEL_CALL_IDLE_TIMEOUT_MS） */
  modelCallIdleTimeoutMs?: number;
  /** 模型调用绝对超时（默认 900s，见 DEFAULT_MODEL_CALL_ABSOLUTE_TIMEOUT_MS） */
  modelCallAbsoluteTimeoutMs?: number;
}

// ============================================================
// 7. AgentEvent（核心循环事件）
// ============================================================

/**
 * 核心循环事件（Layer 0 协议词表）
 *
 * 仅包含 agentLoop / callModel 会产出的事件。
 * Harness 层扩展事件（budget_exceeded / run_guard_*）见
 * `harness/run/reliability/harness-events.ts` 的 `HarnessLoopEvent`。
 */
export type AgentLoopEvent =
  | { type: 'agent_start'; timestamp: number }
  | {
      type: 'agent_end';
      reason: 'completed' | 'aborted' | 'error' | 'should_stop';
      timestamp: number;
      error?: unknown;
      /**
       * error 的来源边界（仅 reason='error' 有意义）：loop 是唯一知道错误
       * 跨过了哪条边界的地方——'model' = LLM 调用彻底失败（协议层）；
       * 'host' = 宿主回调（beforeStep）失败（引擎机械层）。
       * 缺省按 'model' 处理（向后兼容：旧行为把所有 error 记成模型层）。
       */
      errorOrigin?: 'model' | 'host';
      /**
       * 细分原因（可选）：**在分类点（包装发生前）**由 `classifyError` 得出并随事件带出
       * ——guidance 包装会吞掉 name/status，事后重分类会把 content_filter/结构化
       * 状态码降级成 unknown（评审 F1）。model 时为 ErrorReason；host 侧如 'denied'。
       */
      errorReason?: string;
    }
  | { type: 'step_start'; timestamp: number }
  /**
   * 一轮 LLM 结束。
   *
   * `phase` 显式标记时序，避免上层踩坑：
   * - `pre_tools`：本轮返回了 tool_calls，工具**即将**执行（token/usage 已入账）
   * - `final`：本轮无工具路径结束（纯文本 / followUp / 截断回灌 / 错误重试）
   *
   * 不变量：工具路径下 `turn_end(phase=pre_tools)` 之后**不会**再补一条 final
   * turn_end；终止（terminate / should_stop）直接 `agent_end`。
   */
  | {
      type: 'step_end';
      hasToolCalls: boolean;
      phase: 'pre_tools' | 'final';
      truncated?: boolean;
      stopped?: boolean;
      error?: boolean;
      /** F3 LLM 计时摘要（本轮调用；随适配事件透传到观测通道/Run 页签耗时区） */
      llmTiming?: LoopLLMTiming;
      usage?: TokenUsage;
    }
  /**
   * 提交进历史的助手消息（每个模型响应恰好一条）。
   * 时序不变量：带 toolCalls 的响应在工具事件之前发；纯文本响应在 onStepComplete
   * （含 Harness Finalize 链）之后、step_end 之前发——事件面、持久化与 UI 携带同一份定稿。
   */
  | { type: 'assistant_message'; message: Message; timestamp: number }
  | { type: 'llm_stream_delta'; timestamp: number; data: { delta: string } }
  | { type: 'llm_thinking_delta'; timestamp: number; data: { delta: string } }
  | { type: 'tool_start'; toolCall: ToolCall; timestamp: number }
  | { type: 'tool_end'; toolCall: ToolCall; result: LoopToolResult; timestamp: number }
  | { type: 'stream.fallback_to_sync'; timestamp: number; data: { reason: string } }
  | { type: 'stream.fallback_failed'; timestamp: number; data: { error: string } };
