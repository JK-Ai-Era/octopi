/**
 * OpenAI 兼容 LLM Provider
 *
 * 支持所有 OpenAI 兼容 API（OpenAI、Azure OpenAI、各种代理等）。
 * 通过 baseUrl 配置可以指向任何兼容端点。
 *
 * 实现 ModelProvider 接口，支持同步和流式调用。
 *
 * 使用方式：
 * ```ts
 * const provider = new OpenAIProvider({
 *   name: 'openai',
 *   apiKey: process.env.OPENAI_API_KEY!,
 *   baseUrl: 'https://api.openai.com/v1',
 *   models: ['gpt-5.5', 'gpt-5.5-mini'],
 * });
 * ```
 */

import type {
  ModelProvider,
  LLMRequest,
  LLMResponse,
  LLMStreamChunk,
  InterceptedToolCall,
} from '@octopi-agent/core/interfaces/model-provider.js';
import type { ToolCall, ModelInfo, TokenUsage } from '@octopi-agent/core/types.js';
import { tokenUsageFromOpenAi } from './usage.js';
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
} from './stream-guard.js';
import type { VendorSeamHit } from './stream-guard.js';
import { createTimeoutDispatcher, providerFetch } from './fetch-timeout.js';

/**
 * OpenAI Provider 配置
 */
export interface OpenAIProviderConfig {
  /** Provider 名称 */
  name?: string;
  /** API Key */
  apiKey: string;
  /** API Base URL（默认 https://api.openai.com/v1） */
  baseUrl?: string;
  /**
   * 支持的模型列表
   *
   * 两种形式：
   * - string: 只有模型名称
   * - ModelInfo: 名称 + 能力声明（contextWindow, maxOutputTokens）
   */
  models?: (string | ModelInfo)[];
  /** 默认使用的模型 */
  defaultModel?: string;
  /** 请求超时（毫秒） */
  timeoutMs?: number;
}

/**
 * OpenAI 兼容 LLM Provider
 *
 * 实现 ModelProvider 接口。
 */
export class OpenAIProvider implements ModelProvider {
  readonly name: string;
  readonly models: string[];
  private modelInfoMap: Map<string, ModelInfo> = new Map();
  private apiKey: string;
  private baseUrl: string;
  readonly defaultModel: string;
  private timeoutMs: number;
  /** 与 timeoutMs 对齐的 fetch dispatcher（transport 不得在配置值之下提前掐断） */
  private dispatcher: ReturnType<typeof createTimeoutDispatcher>;
  /** HTTP transport（可注入替换供测试；默认 undici fetch，错误形态与内置 fetch 一致） */
  private fetch: typeof providerFetch = providerFetch;

  constructor(config: OpenAIProviderConfig) {
    this.name = config.name ?? 'openai';
    this.apiKey = config.apiKey;
    this.baseUrl = (config.baseUrl ?? 'https://api.openai.com/v1').replace(/\/$/, '');
    this.timeoutMs = config.timeoutMs ?? 60_000;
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

  /** 标准 OpenAI 形状全四档可表达（off = 不发 reasoning 参数） */
  getThinkingLevels(): import('@octopi-agent/core/types/thinking-level.js').ThinkingLevel[] {
    return ['off', 'low', 'medium', 'high'];
  }

  getModelInfos(): ModelInfo[] {
    return Array.from(this.modelInfoMap.values());
  }

  /**
   * 同步调用 LLM
   */
  async chat(request: LLMRequest): Promise<LLMResponse> {
    const body = this.buildRequestBody(request);

    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), this.timeoutMs);

    // 合并外部 signal（engine 中止）和超时 signal
    if (request.signal) {
      if (request.signal.aborted) {
        clearTimeout(timer);
        throw new Error('Request aborted');
      }
      request.signal.addEventListener('abort', () => controller.abort(), { once: true });
    }

    try {
      const response = await this.fetch(`${this.baseUrl}/chat/completions`, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          // keyless 端点（apiKey 空）不发 Authorization
          ...(this.apiKey ? { 'Authorization': `Bearer ${this.apiKey}` } : {}),
        },
        body: JSON.stringify(body),
        signal: controller.signal,
        dispatcher: this.dispatcher,
      });

      if (!response.ok) {
        const errorText = await response.text().catch(() => 'unknown error');
        const httpError = new Error(`OpenAI API error ${response.status}: ${errorText}`);
        attachHttpStatus(httpError, response.status);
        throw httpError;
      }

      const data = await response.json() as any;
      return this.parseResponse(data, request.tools as readonly unknown[] | undefined);
    } finally {
      clearTimeout(timer);
    }
  }

  /**
   * 流式调用 LLM
   *
   * 返回 AsyncGenerator<LLMStreamChunk>，逐步产出内容。
   */
  async *stream(request: LLMRequest): AsyncGenerator<LLMStreamChunk> {
    const body = { ...this.buildRequestBody(request), stream: true, stream_options: { include_usage: true } };

    const controller = new AbortController();

    // 合并外部 signal（engine 中止）和超时 signal
    if (request.signal) {
      if (request.signal.aborted) throw new Error('Request aborted');
      request.signal.addEventListener('abort', () => controller.abort(), { once: true });
    }

    // 连接超时：fetch 建立连接的最大等待时间
    const connectTimer = setTimeout(() => controller.abort(), this.timeoutMs);

    let response: Response;
    try {
      response = await this.fetch(`${this.baseUrl}/chat/completions`, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          // keyless 端点（apiKey 空）不发 Authorization
          ...(this.apiKey ? { 'Authorization': `Bearer ${this.apiKey}` } : {}),
        },
        body: JSON.stringify(body),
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
      const errorText = await response.text().catch(() => 'unknown error');
      const httpError = new Error(`OpenAI API error ${response.status}: ${errorText}`);
      attachHttpStatus(httpError, response.status);
      throw httpError;
    }

    const reader = response.body?.getReader();
    if (!reader) {
      throw new Error('No response body');
    }

    const decoder = new TextDecoder();
    let buffer = '';
    // 流内观测：SSE 注释保活 vs 内容 chunk 的区分是「上游活着但不产出」与「连接已死」的唯一依据
    const diag = createStreamDiag();
    const lastUsage: { current: TokenUsage | undefined } = { current: undefined };
    const lastFinishReason: { current: LLMResponse['finishReason'] | undefined } = { current: undefined };

    // 空闲超时：如果服务端在 timeoutMs 内没有发送数据，中断读取
    const streamIdleTimeout = this.timeoutMs;
    let idleTimer: ReturnType<typeof setTimeout> | null = null;
    const resetIdleTimer = () => {
      if (idleTimer) clearTimeout(idleTimer);
      idleTimer = setTimeout(() => controller.abort(), streamIdleTimeout);
    };
    resetIdleTimer();

    // tool_calls 拼接 buffer（index → {id, name, argsBuffer}）
    const toolCallBuffers = new Map<number, { id: string; name: string; argsBuffer: string }>();
    // stream-guard（2026-12 网关抽取器事故兜底）：伪 tool_calls 分流——碎片形态
    // 拦截留痕（intercepted，绝不回灌 content），形态干净错名照常派发纠错。
    // 流状态走局部量（provider 实例是注册表单例、并发流共享，挂实例字段会被踩踏）。
    // openai.ts 的 id 缺省会自造 call_${idx}，missing-id 判据在此路径不可用，
    // 其余判据（碎片形状/超长/参数 JSON）照常生效。
    const guardRegisteredTools = registeredToolNames(request.tools as readonly unknown[] | undefined);
    const guardSeamHits: VendorSeamHit[] = [];
    const guardIntercepted: InterceptedToolCall[] = [];

    try {
    while (true) {
      const readPromise = reader.read();
      const { done, value } = await readPromise;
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
        // SSE 注释行（`: keepalive`）是标准保活手段：有字节到达但不构成内容
        const trimmed = line.trim();
        if (trimmed.startsWith(':') && trimmed.length > 1) diag.keepalives += 1;
        const chunks = this.parseSSELine(line, toolCallBuffers, lastUsage, lastFinishReason, guardRegisteredTools, guardSeamHits, guardIntercepted);
        for (const chunk of chunks) {
          if (chunk.type === 'done') {
            diag.sawEnd = true;
            // stream-guard 观测：命中明细挂诊断载体（与 anthropic 对称）
            if (guardSeamHits.length > 0) diag.seamHits = guardSeamHits;
            yield chunk;
            return;
          }
          diag.contentChunks += 1;
          yield chunk;
        }
      }
    }
    } catch (err) {
      // 异常收尾把观测事实随错误带走（与 anthropic provider 对称）
      attachStreamDiag(err, diag);
      throw err;
    } finally {
      if (idleTimer) clearTimeout(idleTimer);

      // Process remaining buffer data after stream ends
      if (buffer.trim()) {
        for (const line of buffer.split('\n')) {
          const chunks = this.parseSSELine(line, toolCallBuffers, lastUsage, lastFinishReason, guardRegisteredTools, guardSeamHits, guardIntercepted);
          for (const chunk of chunks) {
            if (chunk.type === 'done') {
              diag.sawEnd = true;
              if (guardSeamHits.length > 0) diag.seamHits = guardSeamHits;
              yield chunk;
              return;
            }
            diag.contentChunks += 1;
            yield chunk;
          }
        }
      }
    }
  }

  /**
   * 检查 provider 是否可用
   *
   * 先探 `GET {baseUrl}/models`（免费、顺手）；拿不到清单时再用一次最小对话请求
   * 判定真实连通——`/models` 不是 OpenAI 兼容面的承诺路由：Mistral 的
   * `/openai/v1`、Gemini 的 `/v1beta/openai` 都没有它，而火山方舟这类网关
   * **先鉴权后路由**，未知路径同样回 401。
   *
   * 因此 404 / 401 / 403 / 405 时不直接下结论，交给对话探针：
   * 对话通过（2xx 或 400/422）才算可用；对话 401/403 才判鉴权失败。
   */
  async isAvailable(): Promise<boolean> {
    try {
      const response = await this.fetch(`${this.baseUrl}/models`, {
        headers: { 'Authorization': `Bearer ${this.apiKey}` },
        signal: AbortSignal.timeout(5000),
        dispatcher: this.dispatcher,
      });
      if (response.ok) return true;
      const probeModel = this.defaultModel ?? this.models[0];
      // 5xx / 429 是端点自身状态，不拿探针掩盖
      const ambiguous = response.status === 404 || response.status === 401
        || response.status === 403 || response.status === 405;
      if (!ambiguous || !probeModel) return false;
      const probe = await this.fetch(`${this.baseUrl}/chat/completions`, {
        method: 'POST',
        headers: {
          'Authorization': `Bearer ${this.apiKey}`,
          'content-type': 'application/json',
        },
        body: JSON.stringify({
          model: probeModel,
          messages: [{ role: 'user', content: 'ping' }],
          max_tokens: 1,
          stream: false,
        }),
        signal: AbortSignal.timeout(5000),
        dispatcher: this.dispatcher,
      });
      // 400/422 = 鉴权与路由都通，只是请求内容（如模型名）被拒；连通成立。
      return probe.ok || probe.status === 400 || probe.status === 422;
    } catch {
      return false;
    }
  }

  // ================================================================

  /**
   * 释放 transport 资源（keep-alive dispatcher 的连接池）
   *
   * 热更替换（gateway.registerProvider）或宿主显式收口时调用；重复调用安全。
   */
  async dispose(): Promise<void> {
    await this.dispatcher.close();
  }

  // 内部方法
  // ================================================================

  /**
   * 构造实际发送的请求体（wire dump 观测用）
   *
   * 与 chat/stream 共用 {@link buildRequestBody}，保证落盘内容与真实请求一致。
   *
   * @param request - 原始 LLM 请求
   * @param mode - chat 或 stream
   * @returns 实际发送的请求体
   */
  wireBodyFor(request: LLMRequest, mode: 'chat' | 'stream'): Record<string, unknown> {
    const body = this.buildRequestBody(request);
    return mode === 'stream'
      ? { ...body, stream: true, stream_options: { include_usage: true } }
      : body;
  }

  /**
   * 构建 OpenAI API 请求体
   */
  private buildRequestBody(request: LLMRequest): Record<string, unknown> {
    const body: Record<string, unknown> = {
      model: request.model ?? this.defaultModel,
      messages: this.flattenMessages(request.messages).map((msg) => this.sanitizeMessage(msg)),
    };

    // maxTokens: 请求值与模型能力取较小值
    const modelInfo = this.modelInfoMap.get(body.model as string);
    if (request.temperature !== undefined) {
      body.temperature = request.temperature;
    } else if (modelInfo?.temperature !== undefined) {
      // 请求未指定时采用模型级配置；两者都未配置则不发送该参数（交给服务端默认）
      body.temperature = modelInfo.temperature;
    }
    const cap = modelInfo?.maxOutputTokens;
    if (request.maxTokens !== undefined) {
      body.max_tokens = cap ? Math.min(request.maxTokens, cap) : request.maxTokens;
    } else if (cap) {
      body.max_tokens = cap;
    }
    // thinkingLevel → wire 方言映射（arch/thinking-level.md）。
    // 模型明确声明 reasoning:false 时拒绝显式思考请求；未声明不猜测，交服务端裁决。
    if (request.thinkingLevel !== undefined) {
      if (request.thinkingLevel !== 'off' && modelInfo?.reasoning === false) {
        throw new Error(`Model "${String(body.model)}" declares no reasoning support; cannot honor thinkingLevel "${request.thinkingLevel}"`);
      }
      if (request.thinkingLevel !== 'off') {
        // 本 provider 只认标准 OpenAI 形状：`reasoning_effort: low|medium|high`，
        // off/undefined 不发送（vendor 值集不统一，有的无 minimal）。各家 wire
        // 方言由 openai-compat-dialect 插件承载，勿在此加厂商分支。
        body.reasoning_effort = request.thinkingLevel;
      }
    }
    if (request.tools && request.tools.length > 0) {
      // 兼容接口可能拒绝 maxLength 等未知 schema 关键字
      body.tools = request.tools.map((tool) => {
        const params = tool?.function?.parameters as Record<string, unknown> | undefined;
        if (!params) return tool;
        return {
          ...tool,
          function: {
            ...tool.function,
            parameters: sanitizeOpenAiJsonSchema(params),
          },
        };
      });
    }

    return body;
  }

  /**
   * 净化消息：只保留 OpenAI API 所需字段
   *
   * 注意：引擎的 tool 消息格式是 { role: 'tool', toolResults: [...] }，
   * 但 OpenAI API 需要每个 tool result 作为独立的消息。
   * 此方法将 toolResults 展开为多条消息（调用方需展平）。
   */
  private sanitizeMessage(msg: any): any {
    // 规范化 content：空字符串转 null（OpenAI API 规范）
    // 当 assistant 消息有 tool_calls 时，content 应为 null 而非空字符串
    // 空字符串可能导致某些模型行为异常（如 mimo-v2.5 持续返回 tool_calls）
    let content = msg.content ?? null;
    if (content === '') content = null;

    const clean: any = {
      role: msg.role,
      content,
    };

    // assistant 消息：保留 tool_calls。思考汇总（reasoning）不进 wire：
    // 回传是各家方言（如 deepseek 的 reasoning_content），由 openai-compat-dialect
    // 插件承载；标准 OpenAI 形状对未知字段是拒绝的。
    if (msg.role === 'assistant' && msg.tool_calls?.length) {
      clean.tool_calls = msg.tool_calls;
    }

    // tool 消息：必须有 tool_call_id（由 flattenMessages 保证）
    if (msg.role === 'tool') {
      if (msg.tool_call_id) clean.tool_call_id = msg.tool_call_id;
      if (msg.name) clean.name = msg.name;
    }

    return clean;
  }

  /**
   * 展平消息列表：将引擎格式的 tool 消息展开为 OpenAI API 格式
   *
   * 引擎格式：{ role: 'tool', toolResults: [r1, r2, ...] }
   * API 格式：[{ role: 'tool', tool_call_id: r1.id, content: ... }, { role: 'tool', tool_call_id: r2.id, ... }]
   *
   * 单条 tool result 也会被展开，确保格式一致。
   */
  private flattenMessages(messages: any[]): any[] {
    const result: any[] = [];
    for (const msg of messages) {
      if (msg.role === 'tool' && Array.isArray(msg.toolResults) && msg.toolResults.length > 0) {
        // 展开每条 tool result 为独立消息
        for (const tr of msg.toolResults) {
          // 与 Loop / ContextEngine 契约对齐：error 字段存在即视为失败（含空串）
          const hasError = tr.error !== undefined && tr.error !== null;
          result.push({
            role: 'tool',
            tool_call_id: tr.toolCallId,
            name: tr.name,
            content: hasError
              ? JSON.stringify({ error: tr.error ?? '' })
              : (typeof tr.result === 'string' ? tr.result : JSON.stringify(tr.result ?? null)),
          });
        }
      } else {
        result.push(msg);
      }
    }
    return result;
  }

  /**
   * 解析 OpenAI API 响应
   */
  private parseResponse(data: any, tools?: readonly unknown[]): LLMResponse {
    const choice = data.choices?.[0];
    if (!choice) {
      throw new Error('No choices in response');
    }

    const message = choice.message;
    const rawCalls: Array<{ id?: string; name: string; arguments: unknown; rawArgs: string; argumentsParseError?: string }> = (message.tool_calls ?? []).map((call: any, i: number) => {
      const fn = call.function ?? call;
      // 坏 JSON 不静默吞成 {}：记 argumentsParseError，Loop 会拒绝执行并纠错回传
      // （与流式 callModel 同语义——chat 路径此前把坏参吞成空参数真实执行）
      let parsedArgs: unknown = {};
      let argumentsParseError: string | undefined;
      if (typeof fn.arguments === 'string') {
        const raw: string = fn.arguments;
        if (raw.trim().length > 0) {
          try {
            const parsed = JSON.parse(raw);
            if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) {
              parsedArgs = parsed;
            } else {
              argumentsParseError = `Tool arguments must be a JSON object, got: ${raw.slice(0, 200)}`;
            }
          } catch {
            argumentsParseError = `Invalid JSON in tool arguments: ${raw.slice(0, 200)}`;
          }
        }
      } else {
        parsedArgs = fn.arguments ?? {};
      }
      return {
        id: call.id ?? `call_${i}`,
        name: fn.name,
        arguments: parsedArgs,
        rawArgs: typeof fn.arguments === 'string' ? fn.arguments : JSON.stringify(fn.arguments ?? {}),
        ...(argumentsParseError ? { argumentsParseError } : {}),
      };
    });

    // stream-guard chat 级守卫（m5）：与流式同判据——empty_stream fallback 与
    // 直接 chat() 消费者不过流守卫，伪块必须在这里也拦住。
    const seamHits: VendorSeamHit[] = [];
    const guarded = guardChatToolCalls(
      rawCalls,
      registeredToolNames(tools),
      seamHits,
      this.name,
      false, // OpenAI 协议容忍缺 id（parseToolCalls 自造 call_${idx}）
      (call) => (call as { rawArgs?: string }).rawArgs ?? '',
    );
    if (seamHits.length > 0) (this as unknown as { lastChatSeamHits?: VendorSeamHit[] }).lastChatSeamHits = seamHits;

    let finishReason = this.mapFinishReason(choice.finish_reason);
    // M2 归一（chat 版）：伪块全拦后零调用，finishReason 与 toolCalls 自洽
    if (finishReason === 'tool_calls' && guarded.kept.length === 0) finishReason = 'stop';

    return {
      content: message.content ?? '',
      // 与流式路径对称：reasoning_content / reasoning 两种方言字段都收（不进 content）
      reasoning: message.reasoning_content ?? message.reasoning ?? undefined,
      toolCalls:
        guarded.kept.length > 0
          ? guarded.kept.map((c) => {
              // 重建 ToolCall：剥掉守卫用的 rawArgs 辅助字段，坏 JSON 的
              // argumentsParseError 随调用携带（Loop 据此拒绝执行并纠错回传）
              const call = c as { id?: string; name: string; arguments: unknown; argumentsParseError?: string };
              const tc: ToolCall = {
                id: call.id as string,
                name: call.name,
                arguments: (call.arguments ?? {}) as Record<string, unknown>,
              };
              if (call.argumentsParseError) tc.argumentsParseError = call.argumentsParseError;
              return tc;
            })
          : undefined,
      // 拦截留痕随响应流转（不回灌 content——碎片不是模型原文）
      ...(guarded.intercepted.length > 0 ? { intercepted: guarded.intercepted } : {}),
      usage: data.usage ? tokenUsageFromOpenAi(data.usage) : undefined,
      model: data.model ?? 'unknown',
      finishReason,
    };
  }

  /**
   * 解析单行 SSE 数据
   *
   * 返回 LLMStreamChunk 数组（可能为空）。
   * 遇到 [DONE] 时附加 { type: 'done' }。
   * 同时更新 toolCallBuffers。
   */
  /**
   * stream-guard 守卫冲刷：装配完成的 tool_call 先过伪块分流判定。
   *
   * 碎片形态（2026-12 网关抽取器事故形态）拦截不派发、结构化留痕
   * （interceptedOut，绝不回灌 content——碎片不是模型原文，回灌即伪造）；
   * 形态干净的错名/坏参照真调用派发，由工具层纠错回传自愈。openai.ts 的
   * id 缺省自造 call_${idx}，id 不可作为判据（其余判据照常生效）。流状态
   * 由调用方以参数传入（provider 实例是注册表单例、并发流共享，不挂实例字段）。
   *
   * @param idx - tool_calls 数组下标（原样进 index）
   * @param buf - 已装配完成的 buffer（id/name/argsBuffer）
   * @param registeredTools - 本流请求的注册工具名集合
   * @param seamHitsOut - 本流命中记录（观测用）
   * @param interceptedOut - 本流拦截留痕（随 done chunk 流转）
   * @returns 派发的 tool_call chunk；拦截时为空数组（留痕进 interceptedOut）
   */
  private guardedToolCallChunks(
    idx: number,
    buf: { id: string; name: string; argsBuffer: string },
    registeredTools: ReadonlySet<string>,
    seamHitsOut: VendorSeamHit[],
    interceptedOut: InterceptedToolCall[],
  ): LLMStreamChunk[] {
    const verdict = judgeToolCall(
      buf.name,
      buf.id,
      buf.argsBuffer,
      registeredTools,
      // OpenAI 协议容忍缺 id（本地推理服务常见；openai.ts 缺省自造 call_${idx}），
      // missing-id 判据只留给 anthropic（协议必填 id）；合法工具可无参调用
      { allowNoArgs: true, requireId: false },
    );
    if (verdict.action !== 'intercept') {
      return [{ type: 'tool_call', toolCall: { id: buf.id, name: buf.name, arguments: buf.argsBuffer, index: idx } }];
    }
    recordSeamHit(seamHitsOut, verdict, (buf.name ?? '').length, this.name);
    interceptedOut.push({ reasons: verdict.reasons, name: buf.name ?? '', argumentsJson: buf.argsBuffer });
    return [];
  }

  private parseSSELine(
    line: string,
    toolCallBuffers: Map<number, { id: string; name: string; argsBuffer: string }>,
    lastUsage: { current: TokenUsage | undefined },
    lastFinishReason: { current: LLMResponse['finishReason'] | undefined },
    guardRegisteredTools: ReadonlySet<string>,
    guardSeamHits: VendorSeamHit[],
    guardIntercepted: InterceptedToolCall[],
  ): LLMStreamChunk[] {
    const trimmed = line.trim();
    if (!trimmed || !trimmed.startsWith('data: ')) return [];
    const data = trimmed.slice(6);

    if (data === '[DONE]') {
      const chunks: LLMStreamChunk[] = [];
      for (const [idx, buf] of toolCallBuffers) {
        for (const c of this.guardedToolCallChunks(idx, buf, guardRegisteredTools, guardSeamHits, guardIntercepted)) chunks.push(c);
      }
      // M2 归一：伪块全拦后零 tool_call 派发，finishReason 与 toolCalls 必须自洽
      const anyToolCall = chunks.some((c) => c.type === 'tool_call');
      const finalFinish =
        lastFinishReason.current === 'tool_calls' && !anyToolCall ? 'stop' : lastFinishReason.current;
      chunks.push({
        type: 'done',
        usage: lastUsage.current,
        finishReason: finalFinish,
        ...(guardIntercepted.length > 0 ? { intercepted: guardIntercepted } : {}),
      });
      return chunks;
    }

    try {
      const parsed = JSON.parse(data);

      // OpenAI streaming: usage appears in a dedicated chunk (often the last one before [DONE])
      if (parsed.usage) {
        lastUsage.current = tokenUsageFromOpenAi(parsed.usage);
      }

      const choice = parsed.choices?.[0];
      if (choice?.finish_reason) {
        lastFinishReason.current = this.mapFinishReason(choice.finish_reason);
      }

      const delta = choice?.delta;
      if (!delta) return [];

      const chunks: LLMStreamChunk[] = [];
      if (delta.content) chunks.push({ type: 'content', content: delta.content });
      if (delta.reasoning) chunks.push({ type: 'reasoning', content: delta.reasoning });
      if (delta.reasoning_content) chunks.push({ type: 'reasoning', content: delta.reasoning_content });

      if (delta.tool_calls) {
        for (const tc of delta.tool_calls) {
          const idx = tc.index ?? 0;
          const existing = toolCallBuffers.get(idx);
          if (existing) {
            if (tc.id) existing.id = tc.id;
            if (tc.function?.name) existing.name = tc.function.name;
            if (tc.function?.arguments) existing.argsBuffer += tc.function.arguments;
          } else {
            toolCallBuffers.set(idx, {
              id: tc.id ?? `call_${idx}`,
              name: tc.function?.name ?? '',
              argsBuffer: tc.function?.arguments ?? '',
            });
          }
        }
      }

      return chunks;
    } catch {
      return [];
    }
  }

  /**
   * 映射 finish_reason
   */
  private mapFinishReason(reason: string): LLMResponse['finishReason'] {
    switch (reason) {
      case 'stop': return 'stop';
      case 'tool_calls': return 'tool_calls';
      case 'length': return 'length';
      default: return 'error';
    }
  }
}


/** 仅保留 OpenAI function calling 可识别的 JSON Schema 关键字 */
function sanitizeOpenAiJsonSchema(node: unknown): unknown {
  if (Array.isArray(node)) return node.map(sanitizeOpenAiJsonSchema);
  if (!node || typeof node !== 'object') return node;
  const src = node as Record<string, unknown>;
  const out: Record<string, unknown> = {};
  if (typeof src.type === 'string') out.type = src.type;
  if (typeof src.description === 'string') out.description = src.description;
  if (Array.isArray(src.enum)) out.enum = src.enum;
  if (src.properties && typeof src.properties === 'object') {
    const props: Record<string, unknown> = {};
    for (const [k, v] of Object.entries(src.properties as Record<string, unknown>)) {
      props[k] = sanitizeOpenAiJsonSchema(v);
    }
    out.properties = props;
  }
  if (Array.isArray(src.required)) out.required = src.required.filter((x) => typeof x === 'string');
  if (src.items !== undefined) out.items = sanitizeOpenAiJsonSchema(src.items);
  return out;
}
