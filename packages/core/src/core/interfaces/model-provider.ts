/**
 * ModelProvider — LLM 调用接口
 *
 * 职责：与 LLM 服务通信，支持同步和流式调用。
 * 实现方：OpenAI、Anthropic、本地模型等。
 *
 * 设计要点：
 * - 返回统一的 LLMResponse 格式
 * - 流式调用返回 AsyncGenerator<LLMStreamChunk>
 * - 不关心 Session、Tool 等上层概念
 */

import type { TokenUsage, ToolCall, ModelInfo } from '../types.js';

// ── 请求/响应类型 ──

/**
 * LLM 消息格式（provider 边界格式）
 *
 * 支持多模态：content 可以是字符串或内容块数组（OpenAI vision/audio 格式）。
 *
 * **输入契约**：`chat`/`stream` 应收到 Loop 规范化后的消息——
 * assistant.tool_calls 已字符串化，tool 结果已展开为独立 tool 消息。
 * Provider 内部 flatten 仅作防御兼容。
 */
export interface LLMMessage {
  role: string;
  content: string | Array<{ type: string; [key: string]: unknown }> | null;
  tool_calls?: Array<{
    id: string;
    type: 'function';
    function: { name: string; arguments: string };
  }>;
  tool_call_id?: string;
  name?: string;
  /**
   * 本条 assistant 消息的思考汇总（与 {@link LLMResponse.reasoning} 对称）。
   * 是否上线由 Provider 按方言决定（DeepSeek 要求以 reasoning_content 回传）。
   */
  reasoning?: string;
}

/**
 * LLM 工具定义（OpenAI function calling 传输格式）
 *
 * 与 Core 领域模型 `types/tools.ts` 的 `ToolDefinition` 刻意区分：
 * - `LLMToolDefinition`：ModelProvider 边界，扁平 JSON schema
 * - `ToolDefinition`：注册/权限/参数校验用的富模型
 *
 * 转换路径：`RegisteredTool` →（builder）→ `AgentTool` →（loop）→ `LLMToolDefinition`
 */
export interface LLMToolDefinition {
  type: 'function';
  function: {
    name: string;
    description: string;
    parameters: Record<string, unknown>;
  };
}

/** LLM 请求 */
export interface LLMRequest {
  messages: LLMMessage[];
  /**
   * 本次请求注册的工具清单。stream-guard 语义（2026-12 网关抽取器事故兜底）：
   * 此清单是「合法工具调用」的 ground truth。响应流中呈**碎片形态**的 tool_call
   * （碎片名/超长名/协议要求下缺 id；以及无 tools 请求中的任何 tool_call——
   * fail-closed）会被拦截：不派发执行、**不写入任何 model-words 通道**（content/
   * reasoning——碎片不是模型说过的话），以 {@link InterceptedToolCall} 结构化留痕。
   * 名字不在清单但形态干净的调用照常派发，由工具层以 "not found" 纠错回传。
   */
  tools?: LLMToolDefinition[];
  temperature?: number;
  maxTokens?: number;
  model?: string;
  /** Provider-neutral reasoning depth; an unsupported Provider may reject it. */
  thinkingLevel?: import('../types/thinking-level.js').ThinkingLevel;
  signal?: AbortSignal;
}

/**
 * stream-guard 拦截判据名（与 engine 侧 VendorSeamReason 同一集合，契约单源）。
 */
export type InterceptedToolCallReason =
  | 'unregistered-name' // name 不在本次请求注册的工具清单
  | 'malformed-name' // name 非标识符形状（空串/空白/换行/引号/花括号等正文碎片特征）
  | 'oversized-name' // name 超协议上限（64）
  | 'missing-id' // tool_use id 为空（仅协议要求 id 时判）
  | 'invalid-args-json'; // 参数装配后非合法 JSON 对象

/**
 * 被拦截的伪 tool_call 记录（stream-guard 拦截产物，2026-12 网关抽取器事故兜底）。
 *
 * 语义：这是**线上碎片/异常调用形态**的结构化留痕，不是模型说过的话——
 * 永远不写入 content/reasoning（model-words 通道），只随响应与消息 metadata
 * 流转，供 Harness 组装纠错提示续跑与观测留痕。
 */
export interface InterceptedToolCall {
  /** 拦截判据（{@link InterceptedToolCallReason}） */
  reasons: InterceptedToolCallReason[];
  /** 伪块 name 原文 */
  name: string;
  /** 伪块 arguments 原文（可能是碎片） */
  argumentsJson: string;
}

/** LLM 响应 */
export interface LLMResponse {
  content: string;
  /** 推理模型的思考增量汇总；不进 content，不回灌 LLM 上下文 */
  reasoning?: string;
  toolCalls?: ToolCall[];
  /**
   * 本轮被 stream-guard 拦截的伪 tool_call 记录。非模型原文，绝不回灌
   * content/reasoning；由 Harness 组装纠错提示（engineHint）使 run 自愈续跑，
   * 原始碎片随本记录保留在 assistant 消息 metadata（结构化留痕）。
   */
  intercepted?: InterceptedToolCall[];
  usage?: TokenUsage;
  model: string;
  finishReason: 'stop' | 'tool_calls' | 'length' | 'error';
}

/**
 * LLM 流式 chunk
 *
 * `reasoning` 与 `content` 严格分流：thinking 喂 watchdog / UI 展示，
 * 绝不拼进 `LLMResponse.content` 或 assistant 正文。
 */
export interface LLMStreamChunk {
  type: 'content' | 'reasoning' | 'tool_call' | 'done' | 'error';
  /** content 或 reasoning 的文本载荷 */
  content?: string;
  /**
   * 工具调用。注意 provider 流守卫语义：呈碎片形态的 tool_call（供应商网关
   * 流污染形态）会被拦截，既不以 tool_call 形态出现，也**不**改写进
   * content/reasoning（碎片不是模型原文，回灌即伪造）——拦截记录随 done
   * chunk 的 `intercepted` 返回；全拦截时 done.finishReason 归一为 'stop'。
   */
  toolCall?: {
    id?: string;
    name?: string;
    arguments?: string;
    /** 工具调用索引（支持多个并行 tool call） */
    index?: number;
  };
  /** 仅 done chunk 携带；本轮被拦截的伪 tool_call 记录（见 {@link InterceptedToolCall}） */
  intercepted?: InterceptedToolCall[];
  usage?: TokenUsage;
  /** 仅 done chunk 携带；流结束原因（与 LLMResponse.finishReason 同构） */
  finishReason?: LLMResponse['finishReason'];
  error?: string;
}

// ── 接口定义 ──

/**
 * ModelProvider 接口
 *
 * 实现方必须提供：
 * - chat(): 同步调用
 * - stream(): 流式调用
 * - isAvailable(): 健康检查
 * - getModelInfo(): 查询模型能力（可选，返回 null 表示未知）
 */
export interface ModelProvider {
  /** Provider 名称（如 'openai', 'anthropic'） */
  readonly name: string;

  /**
   * 默认模型名称
   *
   * 当 RunConfig.model 未指定时，Engine 使用此值。
   * 可选——未设置时 Engine 不做 fallback。
   */
  readonly defaultModel?: string;

  /** 配置中声明的模型名列表（含无能力字段的纯字符串模型） */
  readonly models?: readonly string[];

  /** 同步调用 */
  chat(request: LLMRequest): Promise<LLMResponse>;

  /** 流式调用 */
  stream(request: LLMRequest): AsyncGenerator<LLMStreamChunk>;

  /** 检查 provider 是否可用 */
  isAvailable(): Promise<boolean>;

  /**
   * 查询模型能力声明
   *
   * 返回 ModelInfo（contextWindow, maxOutputTokens）或 null（未知）。
   * Context Pipeline 用此信息做 token 预算规划。
   */
  getModelInfo(modelName: string): ModelInfo | null;

  /**
   * 获取所有已配置的 ModelInfo
   *
   * 用于模型选择 UI、能力发现等场景。
   */
  getModelInfos(): ModelInfo[];

  /**
   * 查询 thinkingLevel 档位可表达集（可选）
   *
   * 返回本 provider wire 层可表达的 ThinkingLevel 集合（UI 亮档/裁剪依据）；
   * undefined = 不管理（thinkingLevel 无 wire 效果）。缺省实现视为空能力声明。
   * 多方言 provider 的可表达集按模型而异（如某模型不可关闭思考），传入 modelName
   * 取该模型的集合；不传时返回 provider 级并集（向后兼容）。
   *
   * @param modelName - 模型名（可选；多方言 provider 按模型取集合）
   * @returns 可表达档位集合；undefined = 不管理
   */
  getThinkingLevels?(modelName?: string): import('../types/thinking-level.js').ThinkingLevel[] | undefined;

  /**
   * 释放 transport 资源（可选）：热更退役或宿主停机时收口连接池等底层资源。
   * 实现必须重复调用安全；未实现的 provider 视为无可释放资源。
   */
  dispose?(): void | Promise<void>;
}
