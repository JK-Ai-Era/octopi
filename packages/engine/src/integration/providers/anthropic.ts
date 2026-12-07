/**
 * Anthropic Messages API Provider
 *
 * 实现 Anthropic Messages 协议 (`POST /v1/messages`)。
 * 与 OpenAI provider 的关键区别：
 *
 * | 维度 | OpenAI | Anthropic |
 * |------|--------|-----------|
 * | 端点 | `/v1/chat/completions` | `/v1/messages` |
 * | 认证 | `Authorization: Bearer <key>` | `x-api-key: <key>` |
 * | 系统提示 | `messages[0].role === "system"` | 顶层 `system` 字段（不在 messages 中） |
 * | 工具格式 | `function: { name, parameters }` | `{ name, input_schema }` |
 * | 响应格式 | `choices[0].message` | `content[]` 数组 |
 * | 工具调用 | `tool_calls[]` | `content[].type === "tool_use"` |
 * | 流式协议 | SSE `data: {...}` | SSE `event: content_block_*` |
 * | 最大输出 | `max_tokens` 可选 | `max_tokens` 必填 |
 *
 * 实现 ModelProvider 接口。
 */

import type {
  ModelProvider,
  LLMRequest,
  LLMResponse,
  LLMStreamChunk,
} from '@octopi-agent/core/interfaces/model-provider.js';
import type { ToolCall, ModelInfo } from '@octopi-agent/core/types.js';
import { tokenUsageFromAnthropic } from './usage.js';
import { mergeConsecutiveSameRole } from './anthropic-message-normalize.js';
import {
  attachHttpStatus,
  attachStreamDiag,
  createStreamDiag,
  recordWireBytes,
} from './provider-diagnostics.js';
import {
  guardChatToolCalls,
  judgeToolCall,
  recordSeamHit,
  registeredToolNames,
  restoreAsContent,
} from './stream-guard.js';
import type { VendorSeamHit } from './stream-guard.js';
import { createTimeoutDispatcher, providerFetch } from './fetch-timeout.js';

export interface AnthropicProviderConfig {
  name?: string;
  apiKey: string;
  baseUrl?: string;
  version?: string;
  /** 请求超时（毫秒） */
  timeoutMs?: number;
  /**
   * 支持的模型列表
   *
   * 两种形式：
   * - string: 只有模型名称
   * - ModelInfo: 名称 + 能力声明（contextWindow, maxOutputTokens）
   */
  models?: (string | ModelInfo)[];
  defaultModel?: string;
}

/** thinkingLevel → extended thinking 预算档位（适配器语义；自定义预算走方言插件） */
const THINKING_BUDGET_TOKENS: Record<'low' | 'medium' | 'high', number> = { low: 2048, medium: 8192, high: 24576 };

/** {@link AnthropicProvider.buildThinkingWire} 上下文 */
export interface AnthropicThinkingContext {
  /** 当前请求（thinkingLevel / temperature 等） */
  request: LLMRequest;
  /** 目标模型名 */
  modelName: string;
  /** 模型能力声明（未配置为 null） */
  modelInfo: ModelInfo | null;
  /** 本次请求 max_tokens（已与模型能力取小） */
  maxTokens: number;
}

/** thinking wire 片段 + 采样约束标记（方言缝合点返回值） */
export interface AnthropicThinkingWireResult {
  /** 合入请求体的片段（thinking / output_config 等方言键） */
  body: Record<string, unknown>;
  /** 标准 extended thinking 约束：发送 temperature 时必须为 1 */
  requireTemperatureOne?: boolean;
  /** 标准 extended thinking：不回落到 modelInfo.temperature */
  suppressModelTemperature?: boolean;
}

/**
 * Anthropic Messages Provider
 *
 * 实现 ModelProvider 接口。
 */
export class AnthropicProvider implements ModelProvider {
  readonly name: string;
  readonly models: string[];
  private modelInfoMap: Map<string, ModelInfo> = new Map();

  private apiKey: string;
  private baseUrl: string;
  private version: string;
  private timeoutMs: number;
  /** 与 timeoutMs 对齐的 fetch dispatcher（transport 不得在配置值之下提前掐断） */
  private dispatcher: ReturnType<typeof createTimeoutDispatcher>;
  /** HTTP transport（可注入替换供测试；默认 undici fetch，错误形态与内置 fetch 一致） */
  private fetch: typeof providerFetch = providerFetch;
  readonly defaultModel: string;

  constructor(config: AnthropicProviderConfig) {
    this.name = config.name ?? 'anthropic';
    this.apiKey = config.apiKey;
    this.baseUrl = (config.baseUrl ?? 'https://api.anthropic.com').replace(/\/$/, '');
    this.version = config.version ?? '2023-06-01';
    this.timeoutMs = config.timeoutMs ?? 120_000;
    this.dispatcher = createTimeoutDispatcher(this.timeoutMs);

    // 仅使用用户配置的 ModelInfo；不合并 builtin 猜测 contextWindow
    const rawModels = config.models ?? [];
    this.models = [];
    for (const entry of rawModels) {
      if (typeof entry === 'string') {
        this.models.push(entry);
      } else {
        this.models.push(entry.name);
        if (
          entry.contextWindow != null ||
          entry.maxOutputTokens != null ||
          entry.temperature != null ||
          entry.reasoning != null ||
          entry.input != null
        ) {
          this.modelInfoMap.set(entry.name, {
            name: entry.name,
            contextWindow: entry.contextWindow,
            maxOutputTokens: entry.maxOutputTokens,
            temperature: entry.temperature,
            reasoning: entry.reasoning,
            input: entry.input,
          });
        }
      }
    }

    this.defaultModel = config.defaultModel ?? this.models[0];
  }

  /**
   * 查询模型能力声明
   *
   * 返回 ModelInfo（contextWindow, maxOutputTokens）或 null（未配置）。
   */
  getModelInfo(modelName: string): ModelInfo | null {
    return this.modelInfoMap.get(modelName) ?? null;
  }

  /**
   * 标准 Anthropic 形状全四档可表达（off = 不启用 extended thinking）
   *
   * @param modelName - 模型名（标准形状与模型无关，忽略）
   * @returns 全四档
   */
  getThinkingLevels(_modelName?: string): import('@octopi-agent/core/types/thinking-level.js').ThinkingLevel[] {
    return ['off', 'low', 'medium', 'high'];
  }

  getModelInfos(): ModelInfo[] {
    return Array.from(this.modelInfoMap.values());
  }

  /**
   * 同步调用 Anthropic Messages API
   */
  async chat(request: LLMRequest): Promise<LLMResponse> {
    const anthropicRequest = this.toAnthropicRequest(request);

    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), this.timeoutMs);

    // 合并外部 signal
    if (request.signal) {
      if (request.signal.aborted) { clearTimeout(timer); throw new Error('Request aborted'); }
      request.signal.addEventListener('abort', () => controller.abort(), { once: true });
    }

    try {
      const response = await this.fetch(`${this.baseUrl}/v1/messages`, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          ...(this.apiKey ? { 'x-api-key': this.apiKey } : {}),
          'anthropic-version': this.version,
        },
        body: JSON.stringify(anthropicRequest),
        signal: controller.signal,
        dispatcher: this.dispatcher,
      });

    if (!response.ok) {
      const error = await response.text();
      const httpError = new Error(`Anthropic API error (${response.status}): ${error}`);
      attachHttpStatus(httpError, response.status);
      throw httpError;
    }

    const data = await response.json() as Record<string, unknown>;
    return this.fromAnthropicResponse(data, request.model ?? this.defaultModel, request.tools as readonly unknown[] | undefined);
    } finally {
      clearTimeout(timer);
    }
  }

  /**
   * 流式调用 Anthropic Messages API
   *
   * 返回 AsyncGenerator<LLMStreamChunk>，逐步产出内容。
   */
  async *stream(request: LLMRequest): AsyncGenerator<LLMStreamChunk> {
    const anthropicRequest = {
      ...this.toAnthropicRequest(request),
      stream: true,
    };

    const controller = new AbortController();

    // 合并外部 signal
    if (request.signal) {
      if (request.signal.aborted) throw new Error('Request aborted');
      request.signal.addEventListener('abort', () => controller.abort(), { once: true });
    }

    // 连接超时
    const connectTimer = setTimeout(() => controller.abort(), this.timeoutMs);

    let response: Response;
    try {
      response = await this.fetch(`${this.baseUrl}/v1/messages`, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          ...(this.apiKey ? { 'x-api-key': this.apiKey } : {}),
          'anthropic-version': this.version,
        },
        body: JSON.stringify(anthropicRequest),
        signal: controller.signal,
        dispatcher: this.dispatcher,
      });
    } catch (err) {
      clearTimeout(connectTimer);
      throw err;
    }
    // 连接已建立，清除连接超时
    clearTimeout(connectTimer);

    if (!response.ok) {
      const error = await response.text();
      const httpError = new Error(`Anthropic API error (${response.status}): ${error}`);
      attachHttpStatus(httpError, response.status);
      throw httpError;
    }

    const reader = response.body?.getReader();
    if (!reader) {
      throw new Error('No response body');
    }

    const decoder = new TextDecoder();
    let buffer = '';
    // 流内观测：ping 心跳 vs 内容 chunk 的区分是「上游活着但不产出」与「连接已死」的唯一依据
    const diag = createStreamDiag();
    // stream-guard（2026-12 网关抽取器事故兜底）：伪 tool_use 拦截 + 回灌正文
    const registeredTools = registeredToolNames(request.tools as readonly unknown[] | undefined);
    const seamHits: VendorSeamHit[] = [];
    let currentToolId = '';
    let currentToolName = '';
    let toolArgsBuffer = '';
    let toolCallIndex = 0;
    // 伪块回灌 provenance：伪块常从 thinking 中间被撕出（事故「挖洞」形态），
    // 记录前一个非 tool_use 块类型以决定回灌通道（thinking→reasoning，否则 content），
    // 遵守「reasoning 与 content 严格分流」契约。
    let lastBlockType: 'thinking' | 'text' | '' = '';
    let streamUsage: import('@octopi-agent/core/types/step.js').TokenUsage | undefined;
    let finishReason: LLMResponse['finishReason'] | undefined;

    // 空闲超时
    const streamIdleTimeout = this.timeoutMs;
    let idleTimer: ReturnType<typeof setTimeout> | null = null;
    const resetIdleTimer = () => {
      if (idleTimer) clearTimeout(idleTimer);
      idleTimer = setTimeout(() => controller.abort(), streamIdleTimeout);
    };
    resetIdleTimer();

    try {
      while (true) {
        const { done, value } = await reader.read();
        if (done) {
          diag.sawEnd = true;
          break;
        }
        resetIdleTimer();
        recordWireBytes(diag, value.byteLength);

        buffer += decoder.decode(value, { stream: true });
        const lines = buffer.split('\n');
        buffer = lines.pop() ?? '';

        for (const line of lines) {
          // SSE 注释行也是心跳（与 openai 侧同口径：trim 后判 `:`）；`event:` 行是帧头，不算心跳
          const trimmedLine = line.trim();
          if (trimmedLine.startsWith(':') && trimmedLine.length > 1) diag.keepalives += 1;
          if (line.startsWith('event: ') || !line.startsWith('data: ')) continue;

          try {
            const data = JSON.parse(line.slice(6)) as Record<string, unknown>;

            if (data.type === 'ping') {
              // 上游保活心跳：连接仍活着，但没有任何产出。engine watchdog 只认内容 chunk，
              // 因此这里单独计数，供失败留痕区分「排队/长 prefill」与「连接已死」。
              diag.keepalives += 1;
            } else if (data.type === 'content_block_start') {
              const block = data.content_block as Record<string, unknown> | undefined;
              if (block?.type === 'tool_use') {
                currentToolId = block.id as string;
                currentToolName = block.name as string;
                toolArgsBuffer = '';
              } else if (block?.type === 'thinking' || block?.type === 'text') {
                // 记录块类型供伪块回灌分流（thinking 撕出的碎片回 reasoning）。
                // 注：tool_use 之后再现 thinking 是 interleaved thinking 的合法形态，
                // 不作非法判据（事故里伪块的判定交给 name/args 判据）。
                lastBlockType = block.type;
              }
            } else if (data.type === 'content_block_delta') {
              const delta = data.delta as Record<string, unknown> | undefined;
              if (delta?.type === 'text_delta') {
                diag.contentChunks += 1;
                yield { type: 'content', content: (delta.text as string) ?? '' };
              } else if (delta?.type === 'thinking_delta') {
                diag.contentChunks += 1;
                yield { type: 'reasoning', content: (delta.thinking as string) ?? '' };
              } else if (delta?.type === 'input_json_delta') {
                toolArgsBuffer += (delta.partial_json as string) ?? '';
              }
            } else if (data.type === 'content_block_stop') {
              if (currentToolId || currentToolName) {
                // stream-guard：伪 tool_use 判定（2026-12 网关抽取器事故兜底）。
                // 伪块（name 碎片形状/不在注册清单/id 空/参数非 JSON）拦截不派发，
                // 按原通道回灌（thinking 中撕出的碎片回 reasoning，正文撕出的回 content），
                // 命中进观测（recordSeamHit 内立即告警）。
                const verdict = judgeToolCall(currentToolName, currentToolId, toolArgsBuffer, registeredTools);
                if (verdict.fake) {
                  recordSeamHit(seamHits, verdict, (currentToolName ?? '').length, this.name);
                  const restored = restoreAsContent(currentToolName, toolArgsBuffer);
                  diag.contentChunks += 1;
                  // provenance 分流：前一个非 tool_use 块是 thinking 说明碎片撕自思考链
                  // （事故「挖洞」形态）——回 reasoning 通道，守住「thinking 绝不进 content」。
                  // 无前块（流首即伪块）保守走 content。
                  yield lastBlockType === 'thinking'
                    ? { type: 'reasoning', content: restored }
                    : { type: 'content', content: restored };
                } else {
                  diag.contentChunks += 1;
                  yield {
                    type: 'tool_call',
                    toolCall: {
                      id: currentToolId,
                      name: currentToolName,
                      arguments: toolArgsBuffer,
                      index: toolCallIndex,
                    },
                  };
                  toolCallIndex++;
                }
                currentToolId = '';
                currentToolName = '';
                toolArgsBuffer = '';
              }
            } else if (data.type === 'message_delta') {
              // Anthropic sends final usage in message_delta
              const usage = data.usage as Record<string, number> | undefined;
              if (usage) {
                streamUsage = tokenUsageFromAnthropic(usage);
              }
              const stopDelta = data.delta as Record<string, unknown> | undefined;
              if (stopDelta?.stop_reason) {
                const sr = stopDelta.stop_reason as string;
                if (sr === 'tool_use') finishReason = 'tool_calls';
                else if (sr === 'max_tokens') finishReason = 'length';
                else if (sr === 'refusal') finishReason = 'error';
                else finishReason = 'stop';
              }
            } else if (data.type === 'message_stop') {
              diag.sawEnd = true;
              // stream-guard 观测：伪块命中明细挂到诊断载体（wire-dump 错误留痕拷贝）
              if (seamHits.length > 0) diag.seamHits = seamHits;
              // M2 归一：伪块全拦后 toolCalls 为空，stop_reason 仍可能是 tool_use——
              // finishReason 与 toolCalls 必须自洽，零派发调用时归一 stop
              const finalFinish =
                finishReason === 'tool_calls' && toolCallIndex === 0 ? 'stop' : finishReason;
              yield { type: 'done', usage: streamUsage, finishReason: finalFinish };
              return;
            }
          } catch {
            // 忽略非 JSON 行
          }
        }
      }
    } catch (err) {
      // 异常收尾把观测事实随错误带走：读取方在同一个 catch 窗口内取值，
      // 不保留引用，避免长时间持有诊断对象。
      attachStreamDiag(err, diag);
      throw err;
    } finally {
      if (idleTimer) clearTimeout(idleTimer);
      reader.releaseLock();
    }
  }

  /**
   * 检查 provider 是否可用
   */
  async isAvailable(): Promise<boolean> {
    try {
      const response = await this.fetch(`${this.baseUrl}/v1/messages`, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          ...(this.apiKey ? { 'x-api-key': this.apiKey } : {}),
          'anthropic-version': this.version,
        },
        body: JSON.stringify({
          model: this.defaultModel,
          max_tokens: 1,
          messages: [{ role: 'user', content: 'hi' }],
        }),
        // 探活与 openai 侧同口径：5s 上限 + 对齐 dispatcher，不挂到 provider 超时量级
        signal: AbortSignal.timeout(5000),
        dispatcher: this.dispatcher,
      });
      return response.ok || response.status === 400;
    } catch {
      return false;
    }
  }

  /**
   * 释放 transport 资源（keep-alive dispatcher 的连接池）
   *
   * 热更替换（gateway.registerProvider）或宿主显式收口时调用；重复调用安全。
   */
  async dispose(): Promise<void> {
    await this.dispatcher.close();
  }

  // ===== 格式转换 =====

  /**
   * 构造实际发送的请求体（wire dump 观测用）
   *
   * 与 chat/stream 共用 {@link toAnthropicRequest}，保证落盘内容与真实请求一致。
   *
   * @param request - 原始 LLM 请求
   * @param mode - chat 或 stream
   * @returns 实际发送的请求体
   */
  wireBodyFor(request: LLMRequest, mode: 'chat' | 'stream'): Record<string, unknown> {
    const body = this.toAnthropicRequest(request);
    return mode === 'stream' ? { ...body, stream: true } : body;
  }

  /**
   * OpenAI 格式 → Anthropic 格式
   */
  private toAnthropicRequest(request: LLMRequest): Record<string, unknown> {
    const systemMessages = request.messages.filter((m) => m.role === 'system');
    // 契约断言：system 至多一条（托管 systemPrompt）。多条 = 上游装配契约违约
    //（非托管 system 漏过反向围栏）。库语境无可靠 NODE_ENV，生产 throw 会把可容错
    // 情况升级成运行失败——故此处告警 + 按序拼接容错，开发期严格性由单测断言保证
    //（测试红线：违约输入必须触发告警且请求可发）。
    if (systemMessages.length > 1) {
      console.warn(
        `[octopi] anthropic adapter: contract violation — ${systemMessages.length} system messages in LLM view (expected at most 1); joining for compatibility`,
      );
    }
    const nonSystemMessages = request.messages.filter((m) => m.role !== 'system');
    const systemPrompt = systemMessages.map((m) => String(m.content ?? '')).join('\n\n');

    const messages = this.toAnthropicMessages(nonSystemMessages);
    const tools = request.tools?.map((t) => this.toAnthropicTool(t as any));

    // max_tokens: 请求值与模型能力取较小值，默认从 ModelInfo 取
    const modelName = (request.model as string) || this.defaultModel;
    const modelInfo = this.modelInfoMap.get(modelName);
    const cap = modelInfo?.maxOutputTokens;
    const maxTokens = request.maxTokens
      ? (cap ? Math.min(request.maxTokens, cap) : request.maxTokens)
      : (cap ?? 4096);

    const anthropicRequest: Record<string, unknown> = {
      model: modelName,
      max_tokens: maxTokens,
      messages,
    };

    if (systemPrompt) {
      anthropicRequest.system = systemPrompt;
    }
    // thinkingLevel → thinking wire（方言缝合点：默认 = 标准 Anthropic 形状，
    // 各家方言走 anthropic-compat 插件机制覆盖 buildThinkingWire）。
    const thinkingWire = this.buildThinkingWire({ request, modelName, modelInfo: modelInfo ?? null, maxTokens });
    Object.assign(anthropicRequest, thinkingWire.body);
    if (request.temperature !== undefined) {
      if (thinkingWire.requireTemperatureOne && request.temperature !== 1) {
        throw new Error('Anthropic extended thinking requires temperature 1');
      }
      anthropicRequest.temperature = request.temperature;
    } else if (!thinkingWire.suppressModelTemperature && modelInfo?.temperature !== undefined) {
      // 请求未指定时采用模型级配置；两者都未配置则不发送该参数（交给服务端默认）
      anthropicRequest.temperature = modelInfo.temperature;
    }
    if (tools && tools.length > 0) {
      anthropicRequest.tools = tools;
    }

    return anthropicRequest;
  }

  /**
   * thinkingLevel → 请求体 thinking 片段（方言缝合点）。
   *
   * 默认实现 = 标准 Anthropic 形状：档位→budget_tokens 为适配器语义；
   * off → 显式 {type:'disabled'}（「默认思考」的端点上不发参数关不掉，mimo 实测），
   * 仅已声明 reasoning 的模型发送——未声明模型的端点可能不认 thinking 参数；
   * undefined 不发送（不管理）。extended thinking 要求 temperature=1 由
   * `requireTemperatureOne` 标记交调用方统一执行。各家 wire 方言由
   * anthropic-compat 插件机制覆盖本方法实现（见 `plugin-sdk/anthropic-compat`）。
   *
   * @param ctx - thinking wire 上下文（请求 / 模型 / max_tokens）
   * @returns 请求体片段与采样约束标记
   */
  protected buildThinkingWire(ctx: AnthropicThinkingContext): AnthropicThinkingWireResult {
    const { request, modelName, modelInfo, maxTokens } = ctx;
    let thinkingBudget: number | undefined;
    if (request.thinkingLevel !== undefined && request.thinkingLevel !== 'off') {
      if (modelInfo?.reasoning === false) {
        throw new Error(`Model "${modelName}" declares no reasoning support; cannot honor thinkingLevel "${request.thinkingLevel}"`);
      }
      thinkingBudget = THINKING_BUDGET_TOKENS[request.thinkingLevel];
      if (maxTokens <= thinkingBudget) {
        const limitedByCap = modelInfo?.maxOutputTokens !== undefined && modelInfo.maxOutputTokens <= thinkingBudget;
        throw new Error(
          `thinkingLevel "${request.thinkingLevel}" budgets ${thinkingBudget} tokens but max_tokens is ${maxTokens}` +
          (limitedByCap ? `; model cap ${modelInfo.maxOutputTokens} is too low for this level` : '; raise maxTokens'),
        );
      }
      return {
        body: { thinking: { type: 'enabled', budget_tokens: thinkingBudget } },
        requireTemperatureOne: true,
        suppressModelTemperature: true,
      };
    }
    if (request.thinkingLevel === 'off' && modelInfo?.reasoning === true) {
      return { body: { thinking: { type: 'disabled' } } };
    }
    return { body: {} };
  }

  /**
   * 将消息列表转换为 Anthropic 消息列表（含 tool_result 聚合）
   *
   * Anthropic 协议要求：一个 assistant 回合发出的全部 `tool_use`，其 `tool_result`
   * 必须位于**紧随其后的同一条 user 消息**内。引擎里并行工具调用的结果是一条 tool
   * 消息携带多个 `toolResults`，而历史中相邻的 tool 消息也可能出现；逐条转换会产出
   * 多条连续 user 消息，导致前面的 tool_use 无配对结果而被拒（火山等严格端点只回
   * 通用 InvalidParameter，不指出 param）。
   *
   * @param messages - 非 system 消息列表
   * @returns Anthropic 消息列表（连续 tool 消息已聚合为一条 user 消息）
   */
  private toAnthropicMessages(messages: LLMRequest['messages']): Record<string, unknown>[] {
    const result: Record<string, unknown>[] = [];

    for (let i = 0; i < messages.length; i++) {
      const msg = messages[i] as unknown as Record<string, unknown>;
      if (msg.role !== 'tool') {
        result.push(this.toAnthropicMessage(msg));
        continue;
      }

      // 连续 tool 消息合并：各条转换结果的内容块拼进同一条 user 消息
      const blocks: unknown[] = [];
      while (i < messages.length && (messages[i] as unknown as Record<string, unknown>).role === 'tool') {
        const converted = this.toAnthropicMessage(messages[i] as unknown as Record<string, unknown>);
        blocks.push(...(converted.content as unknown[]));
        i++;
      }
      i--;
      result.push({ role: 'user', content: blocks });
    }

    // 角色交替归一（2026-11-12）：引擎历史天然产生连续 user（tool_result → 摘要占位、
    // 摘要占位 → turn_start、turn_end → turn_start）；严格 anthropic-messages 端点
    // 只回通用 InvalidParameter，故在适配器出口统一合并。
    return mergeConsecutiveSameRole(result);
  }

  /**
   * 将 OpenAI 消息格式转换为 Anthropic 消息格式
   */
  private toAnthropicMessage(msg: Record<string, unknown>): Record<string, unknown> {
    const role = String(msg.role);
    const textContent = String(msg.content ?? '');

    if (role === 'assistant' && msg.tool_calls && Array.isArray(msg.tool_calls) && msg.tool_calls.length > 0) {
      const blocks: Array<Record<string, unknown>> = [];
      if (textContent) {
        blocks.push({ type: 'text', text: textContent });
      }
      for (const tc of msg.tool_calls as Array<Record<string, unknown>>) {
        blocks.push({
          type: 'tool_use',
          id: tc.id,
          name: tc.function ? (tc.function as Record<string, unknown>).name : tc.name,
          input: tc.function
            ? this.safeParseJson(String((tc.function as Record<string, unknown>).arguments ?? '{}'))
            : (tc.arguments ?? {}),
        });
      }
      return { role: 'assistant', content: blocks };
    }

    // Anthropic 格式：tool 消息 → user 消息 + tool_result content block
    if (role === 'tool') {
      // 引擎格式：{ role: 'tool', toolResults: [{ toolCallId, name, result, error }] }
      if (Array.isArray(msg.toolResults) && msg.toolResults.length > 0) {
        const blocks = msg.toolResults.map((tr: any) => {
          // 与 Loop / ContextEngine 契约对齐：error 字段存在即视为失败（含空串）
          const hasError = tr.error !== undefined && tr.error !== null;
          return {
            type: 'tool_result',
            tool_use_id: tr.toolCallId,
            is_error: hasError,
            content: hasError
              ? JSON.stringify({ error: tr.error ?? '' })
              : (typeof tr.result === 'string' ? tr.result : JSON.stringify(tr.result ?? null)),
          };
        });
        return { role: 'user', content: blocks };
      }
      // 兼容直接格式
      return {
        role: 'user',
        content: [{
          type: 'tool_result',
          tool_use_id: msg.tool_call_id ?? msg.toolCallId,
          content: textContent,
        }],
      };
    }

    // 富内容消息（多模态 / engine-authored 图像信封消息）：块级转换，禁止拍平成
    // String()（曾产出 "[object Object]" 噪声——图像丢失 + 污染对话）
    if (Array.isArray(msg.content)) {
      return { role, content: this.toAnthropicContentBlocks(msg.content as Array<Record<string, unknown>>) };
    }

    return { role, content: textContent };
  }

  /**
   * OpenAI 风格内容块数组 → Anthropic 内容块数组（图像形态转换；不可发块显式降级为文字）
   *
   * - `text` → `{type:'text'}`
   * - `image_url` → data URL 走 base64 source，http(s) 走 url source；
   *   其余形态（本地路径等）降级为文字指针（provider 不收）
   * - 其余块类型（input_audio 等）→ 文字标注降级（Anthropic 无对应形态，不静默丢）
   *
   * @param blocks - OpenAI 风格内容块数组
   * @returns Anthropic 内容块数组
   */
  private toAnthropicContentBlocks(blocks: Array<Record<string, unknown>>): Array<Record<string, unknown>> {
    const out: Array<Record<string, unknown>> = [];
    for (const block of blocks) {
      const type = typeof block.type === 'string' ? block.type : undefined;
      if (type === 'text') {
        out.push({ type: 'text', text: typeof block.text === 'string' ? block.text : String(block.text ?? '') });
        continue;
      }
      if (type === 'image_url') {
        const url = String((block.image_url as Record<string, unknown> | undefined)?.url ?? '');
        const dataMatch = /^data:([^;,]+)(;base64)?,(.*)$/s.exec(url);
        if (dataMatch && dataMatch[2]) {
          out.push({
            type: 'image',
            source: { type: 'base64', media_type: dataMatch[1], data: dataMatch[3] },
          });
          continue;
        }
        if (/^https?:\/\//i.test(url)) {
          out.push({ type: 'image', source: { type: 'url', url } });
          continue;
        }
        out.push({ type: 'text', text: `[image: unpublishable source, shown as text | ${url.slice(0, 200)}]` });
        continue;
      }
      out.push({ type: 'text', text: `[${type ?? 'unknown'} content: not representable in this provider, shown as text]` });
    }
    return out;
  }

  /**
   * 将 OpenAI 工具定义转换为 Anthropic 格式
   */
  private toAnthropicTool(tool: Record<string, unknown>): Record<string, unknown> {
    const fn = tool.function as Record<string, unknown> | undefined;
    return {
      name: fn?.name ?? tool.name,
      description: fn?.description ?? tool.description,
      input_schema: stripSchemaKeywords(fn?.parameters ?? tool.parameters ?? { type: 'object', properties: {} }),
    };
  }

  /**
   * Anthropic 响应 → OpenAI 格式
   */
  private fromAnthropicResponse(
    data: Record<string, unknown>,
    model: string,
    tools?: readonly unknown[],
  ): LLMResponse {
    const contentBlocks = (data.content as Array<Record<string, unknown>>) ?? [];
    const textParts: string[] = [];
    const toolCalls: ToolCall[] = [];

    for (const block of contentBlocks) {
      if (block.type === 'text') {
        textParts.push(block.text as string);
      } else if (block.type === 'tool_use') {
        const input = (block.input ?? {}) as Record<string, unknown>;
        toolCalls.push({
          id: block.id as string,
          name: block.name as string,
          arguments: input,
        });
      }
    }

    // stream-guard chat 级守卫（m5）：与流式同判据——empty_stream fallback 与
    // 直接 chat() 消费者不过流守卫，伪块必须在这里也拦住。
    const seamHits: VendorSeamHit[] = [];
    const guarded = guardChatToolCalls(
      toolCalls as Array<{ id?: string; name: string; arguments: unknown }>,
      registeredToolNames(tools),
      seamHits,
      this.name,
      true, // Anthropic 协议 id 必填
      (call) => JSON.stringify(call.arguments ?? {}),
    );
    if (seamHits.length > 0) (this as unknown as { lastChatSeamHits?: VendorSeamHit[] }).lastChatSeamHits = seamHits;

    const stopReason = data.stop_reason as string;
    let finishReason: LLMResponse['finishReason'] = 'stop';
    if (stopReason === 'tool_use') finishReason = 'tool_calls';
    else if (stopReason === 'max_tokens') finishReason = 'length';

    // M2 归一（chat 版）：伪块全拦后零调用，finishReason 与 toolCalls 自洽
    if (finishReason === 'tool_calls' && guarded.kept.length === 0) finishReason = 'stop';

    const usage = data.usage as Record<string, number> | undefined;

    const result: LLMResponse = {
      content: [textParts.join(''), guarded.restoredText].filter(Boolean).join(''),
      model: (data.model as string) ?? model,
      finishReason,
    };

    if (guarded.kept.length > 0) {
      result.toolCalls = guarded.kept as unknown as ToolCall[];
    }

    if (usage) {
      result.usage = tokenUsageFromAnthropic(usage);
    }

    return result;
  }

  private safeParseJson(str: string | undefined): Record<string, unknown> {
    if (!str) return {};
    try {
      return JSON.parse(str) as Record<string, unknown>;
    } catch {
      return {};
    }
  }
}


/** 去掉部分 API 会拒绝的 JSON Schema 扩展关键字 */
function stripSchemaKeywords(node: unknown): unknown {
  if (Array.isArray(node)) return node.map(stripSchemaKeywords);
  if (!node || typeof node !== 'object') return node;
  const src = node as Record<string, unknown>;
  const out: Record<string, unknown> = {};
  if (typeof src.type === 'string') out.type = src.type;
  if (typeof src.description === 'string') out.description = src.description;
  if (Array.isArray(src.enum)) out.enum = src.enum;
  if (src.properties && typeof src.properties === 'object') {
    const props: Record<string, unknown> = {};
    for (const [k, v] of Object.entries(src.properties as Record<string, unknown>)) {
      props[k] = stripSchemaKeywords(v);
    }
    out.properties = props;
  }
  if (Array.isArray(src.required)) out.required = src.required.filter((x) => typeof x === 'string');
  if (src.items !== undefined) out.items = stripSchemaKeywords(src.items);
  return out;
}
