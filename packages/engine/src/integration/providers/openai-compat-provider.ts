/**
 * OpenAI-compatible dialect mechanism for provider plugin authors.
 *
 * A ModelProvider implementation for OpenAI-compatible endpoints with
 * request-side dialect tuning that the built-in `openai` adapter (strict
 * OpenAI shape only) intentionally does not guess:
 *   - custom auth headers (e.g. X-Api-Key) and prefixes
 *   - extra static headers and extra body fields (merged UNDER standard fields)
 *   - thinking-level → dialect parameter mapping (value / boolean / object /
 *     fragment modes; `off` sends an explicit shape when configured)
 *   - configurable reasoning-content field name in responses
 *   - optional assistant reasoning echo in history (`echoReasoning`)
 *
 * Factory plugins (`plugins/openai-compat`, `plugins/deepseek`, …) compose
 * this class with their own option presets; per-instance tuning arrives via
 * `models.providers[key].options` and the API key via the credential channel.
 */

import type {
  ModelProvider,
  LLMRequest,
  LLMResponse,
  LLMStreamChunk,
  InterceptedToolCall,
} from '@octopi-agent/core/interfaces/model-provider.js';
import type { ModelInfo, ToolCall } from '@octopi-agent/core/types.js';
import { tokenUsageFromOpenAi } from './usage.js';
import {
  guardChatToolCalls,
  judgeToolCall,
  recordSeamHit,
  registeredToolNames,
} from './stream-guard.js';
import type { VendorSeamHit } from './stream-guard.js';
import type { PluginProviderFactoryContext } from '../../harness/extension/plugin-ecosystem/plugins/api.js';

const THINKING_MODES = new Set(['value', 'boolean', 'object', 'fragment']);

/** Per-level override of the thinking wire shape. */
export type ThinkingValue = string | number | boolean | Record<string, unknown>;

/** `options.thinking` — thinkingLevel → request-body dialect mapping. */
export interface OpenAICompatThinking {
  /** Wire field carrier; required except in `fragment` mode. */
  field?: string;
  /** Mapping mode: `value` (default) / `boolean` / `object` / `fragment`. */
  mode?: 'value' | 'boolean' | 'object' | 'fragment';
  /** Per-level values (`off` included). `fragment` values are raw body fragments. */
  values?: Record<string, ThinkingValue>;
}

/** Parsed, validated options for {@link OpenAICompatProvider}. */
export interface OpenAICompatOptions {
  authHeader: string;
  authPrefix: string;
  extraHeaders: Record<string, string>;
  extraBody: Record<string, unknown>;
  thinking?: OpenAICompatThinking;
  reasoningField: string;
  echoReasoning: boolean;
  path: string;
}

/** Raw `models.providers[key].options` shape accepted by {@link parseOpenAICompatOptions}. */
export interface OpenAICompatRawOptions {
  auth?: { header?: string; prefix?: string };
  extraHeaders?: Record<string, string>;
  extraBody?: Record<string, unknown>;
  thinking?: OpenAICompatThinking;
  reasoningField?: string;
  echoReasoning?: boolean;
  path?: string;
}

/** Parse and validate `options` from one models.providers entry. Fails loud. */
export function parseOpenAICompatOptions(raw: unknown): OpenAICompatOptions {
  const opts: OpenAICompatRawOptions = raw && typeof raw === 'object' && !Array.isArray(raw) ? (raw as OpenAICompatRawOptions) : {};
  const unknown = Object.keys(opts).filter(
    (k) => !['auth', 'extraHeaders', 'extraBody', 'thinking', 'reasoningField', 'echoReasoning', 'path'].includes(k),
  );
  if (unknown.length > 0) {
    throw new Error(`openai-compat: unknown option(s): ${unknown.join(', ')}`);
  }

  const auth = opts.auth ?? {};
  if (typeof auth !== 'object' || Array.isArray(auth)) {
    throw new Error('openai-compat: options.auth must be an object');
  }
  const authHeader = auth.header !== undefined ? String(auth.header) : 'Authorization';
  // HTTP 头名大小写不敏感：小写 authorization 也按 Bearer 前缀默认
  const authPrefix = auth.prefix !== undefined ? String(auth.prefix) : authHeader.toLowerCase() === 'authorization' ? 'Bearer ' : '';

  if (opts.extraHeaders !== undefined && (typeof opts.extraHeaders !== 'object' || Array.isArray(opts.extraHeaders) || opts.extraHeaders === null)) {
    throw new Error('openai-compat: options.extraHeaders must be an object');
  }
  for (const [key, value] of Object.entries(opts.extraHeaders ?? {})) {
    if (typeof value !== 'string') throw new Error(`openai-compat: options.extraHeaders.${key} must be a string`);
  }
  if (opts.extraBody !== undefined && (typeof opts.extraBody !== 'object' || Array.isArray(opts.extraBody) || opts.extraBody === null)) {
    throw new Error('openai-compat: options.extraBody must be an object');
  }
  if (opts.reasoningField !== undefined && (typeof opts.reasoningField !== 'string' || opts.reasoningField.length === 0)) {
    throw new Error('openai-compat: options.reasoningField must be a non-empty string');
  }

  const thinking = opts.thinking;
  if (thinking !== undefined) {
    if (typeof thinking !== 'object' || Array.isArray(thinking) || thinking === null) {
      throw new Error('openai-compat: options.thinking must be an object');
    }
    const mode = thinking.mode ?? 'value';
    if (!THINKING_MODES.has(mode)) {
      throw new Error(`openai-compat: options.thinking.mode must be one of value|boolean|object|fragment (got "${mode}")`);
    }
    // fragment 模式的 per-level 值本身就是 body 片段，不需要 field；其余模式以 field 为载体
    if (mode !== 'fragment' && (typeof thinking.field !== 'string' || thinking.field.length === 0)) {
      throw new Error('openai-compat: options.thinking.field is required');
    }
    if (thinking.values !== undefined && (typeof thinking.values !== 'object' || Array.isArray(thinking.values) || thinking.values === null)) {
      throw new Error('openai-compat: options.thinking.values must be an object keyed by thinking level');
    }
    // 各模式的 per-level 值在构造期校验（fail-loud 不留到请求期）
    for (const [level, value] of Object.entries(thinking.values ?? {})) {
      const ok =
        mode === 'boolean' ? typeof value === 'boolean'
        : mode === 'object' || mode === 'fragment' ? typeof value === 'object' && value !== null && !Array.isArray(value)
        : ['string', 'number', 'boolean'].includes(typeof value);
      if (!ok) {
        throw new Error(`openai-compat: options.thinking.values.${level} does not match mode "${mode}"`);
      }
    }
  }

  if (opts.echoReasoning !== undefined && typeof opts.echoReasoning !== 'boolean') {
    throw new Error('openai-compat: options.echoReasoning must be a boolean');
  }
  if (opts.path !== undefined && (typeof opts.path !== 'string' || !opts.path.startsWith('/'))) {
    throw new Error('openai-compat: options.path must start with "/"');
  }

  return {
    authHeader,
    authPrefix,
    extraHeaders: opts.extraHeaders ?? {},
    extraBody: opts.extraBody ?? {},
    thinking,
    reasoningField: opts.reasoningField ?? 'reasoning_content',
    echoReasoning: opts.echoReasoning ?? false,
    path: opts.path ?? '/chat/completions',
  };
}

/**
 * thinkingLevel → request-body fragment per configured dialect mode.
 *
 * `off` is a level like any other: `values.off` is sent when configured
 * (vendors whose thinking defaults to on need an explicit disable, e.g.
 * `{ "type": "disabled" }`), and omitted when not (no disable switch).
 * `fragment` values merge as-is, so multi-field shapes (switch object plus
 * effort field) stay pure config; unset non-off levels fail loud instead of
 * silently dropping the requested level.
 */
/**
 * thinkingLevel 可表达集推导（{@link OpenAICompatProvider.getThinkingLevels}）。
 *
 * `fragment` 模式取 `values` 键集（`off` 需显式形状——「默认开启」的端点没有
 * 关闭形状就关不掉，故不承诺）；`value`/`boolean`/`object` 全四档；未配置
 * thinking = 不管理（undefined）。
 *
 * @param thinking - 插件 options.thinking 映射配置
 * @returns 可表达档位集（恒按 off/low/medium/high 保序）；undefined = 不管理
 */
export function thinkingLevelsOf(
  thinking: OpenAICompatThinking | undefined,
): import('@octopi-agent/core/types/thinking-level.js').ThinkingLevel[] | undefined {
  if (!thinking) return undefined;
  if ((thinking.mode ?? 'value') !== 'fragment') return ['off', 'low', 'medium', 'high'];
  const levels: import('@octopi-agent/core/types/thinking-level.js').ThinkingLevel[] = [];
  if (thinking.values?.['off'] !== undefined) levels.push('off');
  for (const level of ['low', 'medium', 'high'] as const) {
    if (thinking.values?.[level] !== undefined) levels.push(level);
  }
  return levels;
}

function thinkingBodyFor(thinking: OpenAICompatThinking | undefined, level: LLMRequest['thinkingLevel']): Record<string, unknown> {
  if (!thinking || level === undefined) return {};
  const mode = thinking.mode ?? 'value';
  const fallback: ThinkingValue | undefined =
    level === 'off' || mode === 'fragment' ? undefined
    : mode === 'object' ? { type: 'enabled', level }
    : mode === 'boolean' ? true
    : level;
  const value = thinking.values?.[level] ?? fallback;
  if (mode === 'fragment' && value === undefined && level !== 'off') {
    throw new Error(`openai-compat: options.thinking.values.${level} is required in fragment mode`);
  }
  if (value === undefined) return {};
  if (mode === 'fragment') return value as Record<string, unknown>;
  if (mode === 'boolean' && value !== true && value !== false) {
    throw new Error(`openai-compat: options.thinking.values.${level} must be a boolean in boolean mode`);
  }
  return { [thinking.field as string]: value };
}

function mapFinishReason(raw: unknown): LLMResponse['finishReason'] {
  switch (raw) {
    case 'stop':
    case 'tool_calls':
    case 'length':
    case 'error':
      return raw;
    default:
      // 未知结束因（content_filter / 各家自定义）一律视为 error：
      // 被过滤/被拒的回答不得呈现为正常结束（与内置 openai 适配器同语义）
      return 'error';
  }
}

function toToolCalls(calls: Array<Record<string, unknown>>): ToolCall[] {
  return calls.map((call, i) => {
    const fn = (call.function ?? call) as Record<string, unknown>;
    let parsed: Record<string, unknown>;
    let argumentsParseError: string | undefined;
    if (typeof fn.arguments === 'string') {
      try {
        parsed = JSON.parse(fn.arguments) as Record<string, unknown>;
      } catch (err) {
        parsed = {};
        argumentsParseError = `tool call "${String(fn.name)}" arguments are not valid JSON: ${err instanceof Error ? err.message : String(err)}`;
      }
    } else {
      parsed = (fn.arguments ?? {}) as Record<string, unknown>;
    }
    return {
      id: typeof call.id === 'string' ? call.id : `call_${i}`,
      name: String(fn.name ?? ''),
      arguments: parsed,
      ...(argumentsParseError === undefined ? {} : { argumentsParseError }),
    };
  });
}

interface WireMessage {
  role: string;
  content: unknown;
  [key: string]: unknown;
}

/** One tool-call assembly buffer while streaming. */
interface ToolCallBuffer {
  id: string;
  name: string;
  argsBuffer: string;
  outIndex?: number;
}

/**
 * OpenAI-compatible provider with dialect options. Implements the Core
 * `ModelProvider` contract; see module docs for the tuning surface.
 */
export class OpenAICompatProvider implements ModelProvider {
  readonly name: string;
  readonly models: string[] = [];
  readonly defaultModel: string;
  private readonly opts: OpenAICompatOptions;
  private readonly baseUrl: string;
  private readonly apiKey: string;
  private readonly timeoutMs: number;
  private readonly modelInfoMap = new Map<string, ModelInfo>();
  private disposed = false;
  private readonly inflight = new Set<AbortController>();

  constructor(context: PluginProviderFactoryContext, opts: OpenAICompatOptions) {
    if (context.api === 'anthropic-messages') {
      // 协议族守卫：openai-compat 只适配 OpenAI 协议端点（api 缺省即 openai-completions）
      throw new Error(
        'openai-compat: api "anthropic-messages" is not an OpenAI-protocol endpoint; ' +
          'this dialect mechanism only adapts openai-completions (use an anthropic-compat plugin instead)',
      );
    }
    this.name = context.providerName;
    this.opts = opts;
    this.baseUrl = context.baseUrl.replace(/\/$/, '');
    this.apiKey = context.apiKey;
    this.timeoutMs = context.timeoutMs ?? 60_000;
    for (const entry of context.models) {
      this.models.push(entry.name);
      this.modelInfoMap.set(entry.name, {
        name: entry.name,
        contextWindow: entry.contextWindow,
        maxOutputTokens: entry.maxOutputTokens,
        temperature: entry.temperature,
        reasoning: entry.reasoning,
        input: entry.input,
      });
    }
    this.defaultModel = context.defaultModel ?? this.models[0] ?? '';
  }

  private headers(): Record<string, string> {
    const headers: Record<string, string> = {
      'content-type': 'application/json',
      ...this.opts.extraHeaders,
    };
    if (this.apiKey !== '') headers[this.opts.authHeader] = this.opts.authPrefix + this.apiKey;
    return headers;
  }

  /**
   * LLMMessage → wire messages. The neutral `reasoning` field never travels
   * under its own name: with `echoReasoning` it is echoed under `reasoningField`
   * (DeepSeek-style contracts require the full history back); otherwise it is
   * dropped before the request goes out.
   */
  wireMessages(messages: LLMRequest['messages']): WireMessage[] {
    return messages.map((m) => {
      const wire = m as unknown as WireMessage;
      if (m.role !== 'assistant' || typeof m.reasoning !== 'string' || !m.reasoning) return wire;
      const { reasoning: _reasoning, ...rest } = wire;
      return this.opts.echoReasoning ? { ...rest, [this.opts.reasoningField]: m.reasoning } : rest;
    });
  }

  /** Request body for one call (public for wire-shape tests). */
  bodyFor(request: LLMRequest): Record<string, unknown> {
    const model = request.model ?? this.defaultModel;
    const modelInfo = this.modelInfoMap.get(model);
    const body: Record<string, unknown> = {
      // extraBody merges UNDER standard fields: standard contract always wins
      ...this.opts.extraBody,
      model,
      messages: this.wireMessages(request.messages),
    };
    if (request.tools && request.tools.length > 0) body.tools = request.tools;
    if (request.temperature !== undefined) body.temperature = request.temperature;
    else if (modelInfo?.temperature !== undefined) body.temperature = modelInfo.temperature;
    const cap = modelInfo?.maxOutputTokens;
    if (request.maxTokens !== undefined) {
      body.max_tokens = cap ? Math.min(request.maxTokens, cap) : request.maxTokens;
    } else if (cap !== undefined) {
      body.max_tokens = cap;
    }
    if (request.thinkingLevel !== undefined && request.thinkingLevel !== 'off' && modelInfo?.reasoning === false) {
      throw new Error(`Model "${model}" declares no reasoning support; cannot honor thinkingLevel "${request.thinkingLevel}"`);
    }
    Object.assign(body, thinkingBodyFor(this.opts.thinking, request.thinkingLevel));
    return body;
  }

  private async send(request: LLMRequest, extraBody: Record<string, unknown>): Promise<{ response: Response; release: () => void }> {
    if (this.disposed) throw new Error(`Provider "${this.name}" is disposed`);
    const controller = new AbortController();
    this.inflight.add(controller);
    // 连接期超时（到响应头为止）；body 消费期由 dispose / run 取消经 controller.signal 中止
    const timer = setTimeout(() => controller.abort(new Error(`Provider "${this.name}" connect timeout after ${this.timeoutMs}ms`)), this.timeoutMs);
    const release = (): void => {
      clearTimeout(timer);
      this.inflight.delete(controller);
    };
    try {
      const signal = request.signal
        ? AbortSignal.any([request.signal, controller.signal])
        : controller.signal;
      const response = await fetch(`${this.baseUrl}${this.opts.path}`, {
        method: 'POST',
        headers: this.headers(),
        body: JSON.stringify({ ...this.bodyFor(request), ...extraBody }),
        signal,
      });
      return { response, release };
    } catch (err) {
      release();
      throw err;
    }
  }

  async chat(request: LLMRequest): Promise<LLMResponse> {
    const { response, release } = await this.send(request, {});
    try {
      if (!response.ok) {
        throw new Error(`openai-compat: HTTP ${response.status} ${await response.text().catch(() => '')}`.trim());
      }
      let data: Record<string, unknown>;
      try {
        data = await response.json() as Record<string, unknown>;
      } catch (err) {
        throw new Error(`openai-compat: non-JSON response from ${this.baseUrl}${this.opts.path}: ${err instanceof Error ? err.message : String(err)}`);
      }
      const choices = data.choices as Array<Record<string, unknown>> | undefined;
      const choice = choices?.[0];
      if (!choice) throw new Error('openai-compat: no choices in response');
      const message = (choice.message ?? {}) as Record<string, unknown>;
      const reasoning = message[this.opts.reasoningField];
      const toolCalls = message.tool_calls as Array<Record<string, unknown>> | undefined;
      // stream-guard chat 级守卫（m5）：与流式同判据——empty_stream fallback 与
      // 直接 chat() 消费者不过流守卫，伪块必须在这里也拦住。
      const seamHits: VendorSeamHit[] = [];
      const rawForGuard = (toolCalls ?? []).map((call) => {
        const fn = (call.function ?? call) as Record<string, unknown>;
        return {
          id: call.id as string | undefined,
          name: String(fn.name ?? ''),
          // 参数原文保留给 toToolCalls 解析：坏 JSON 记 argumentsParseError、
          // Loop 拒绝执行并纠错回传（此前在此被静默吞成 {} 真实执行）
          arguments: fn.arguments ?? {},
          rawArgs: typeof fn.arguments === 'string' ? fn.arguments : JSON.stringify(fn.arguments ?? {}),
        };
      });
      const guarded = guardChatToolCalls(
        rawForGuard,
        registeredToolNames(request.tools as readonly unknown[] | undefined),
        seamHits,
        this.name,
        false, // OpenAI 协议容忍缺 id
        (call) => (call as { rawArgs?: string }).rawArgs ?? '',
      );
      // M2 归一（chat 版）：伪块全拦后零调用，finishReason 与 toolCalls 自洽
      let finishReason = mapFinishReason(choice.finish_reason);
      if (finishReason === 'tool_calls' && guarded.kept.length === 0) finishReason = 'stop';
      return {
        content: typeof message.content === 'string' ? message.content : '',
        ...(typeof reasoning === 'string' && reasoning ? { reasoning } : {}),
        ...(guarded.kept.length > 0 ? { toolCalls: toToolCalls(guarded.kept as unknown as Array<Record<string, unknown>>) } : {}),
        // 拦截留痕随响应流转（不回灌 content——碎片不是模型原文）
        ...(guarded.intercepted.length > 0 ? { intercepted: guarded.intercepted } : {}),
        ...(data.usage ? { usage: tokenUsageFromOpenAi(data.usage) } : {}),
        model: typeof data.model === 'string' ? data.model : request.model ?? this.defaultModel,
        finishReason,
      };
    } finally {
      release();
    }
  }

  async *stream(request: LLMRequest): AsyncGenerator<LLMStreamChunk> {
    const { response, release } = await this.send(request, { stream: true, stream_options: { include_usage: true } });
    try {
      if (!response.ok) {
        throw new Error(`openai-compat: HTTP ${response.status} ${await response.text().catch(() => '')}`.trim());
      }
      const reader = response.body?.getReader();
      if (!reader) throw new Error('openai-compat: no response body');
      const decoder = new TextDecoder();
      const toolCallBuffers = new Map<string, ToolCallBuffer>();
      // stream-guard（2026-12 网关抽取器事故兜底）：伪 tool_calls 分流——碎片形态
      // 拦截留痕（intercepted，绝不回灌 content），形态干净错名照常派发纠错。
      // 流状态走局部量（provider 实例是注册表单例、并发流共享，挂实例字段会被踩踏）
      const registeredTools = registeredToolNames(request.tools as readonly unknown[] | undefined);
      const seamHits: VendorSeamHit[] = [];
      const intercepted: InterceptedToolCall[] = [];
      // M2 归一依据：本流真 tool_call 派发计数（伪块不计）
      let dispatchedToolCalls = 0;
      let lastUsage: LLMStreamChunk['usage'];
      let lastFinishReason: LLMResponse['finishReason'] | undefined;
      let pending = '';
      let lastToolKey: string | undefined;
      let finished = false;
      const self = this;

      // 单行 SSE 处理（主循环与流尾残行共用）；finished 置位表示已发过 done
      function* handleLine(rawLine: string): Generator<LLMStreamChunk> {
        const line = rawLine.trim();
        if (!line.startsWith('data:')) return;
        const payload = line.slice(5).trim();
        if (payload === '[DONE]') {
          for (const buffer of toolCallBuffers.values()) {
            for (const c of self.guardedFlush(buffer, registeredTools, seamHits, intercepted)) {
              if (c.type === 'tool_call') dispatchedToolCalls++;
              yield c;
            }
          }
          toolCallBuffers.clear();
          // M2 归一：伪块全拦后零 tool_call 派发，finishReason 与 toolCalls 必须自洽
          const finish = lastFinishReason ?? 'stop';
          yield {
            type: 'done',
            usage: lastUsage,
            finishReason: finish === 'tool_calls' && dispatchedToolCalls === 0 ? 'stop' : finish,
            ...(intercepted.length > 0 ? { intercepted } : {}),
          };
          finished = true;
          return;
        }
        let parsed: Record<string, unknown>;
        try {
          parsed = JSON.parse(payload) as Record<string, unknown>;
        } catch {
          // 非 JSON 的 data 行是 SSE 噪声，跳过而非毒化流
          return;
        }
        if (parsed.usage) lastUsage = tokenUsageFromOpenAi(parsed.usage);
        const choices = parsed.choices as Array<Record<string, unknown>> | undefined;
        const choice = choices?.[0];
        if (!choice) return;
        if (choice.finish_reason) lastFinishReason = mapFinishReason(choice.finish_reason);
        const delta = (choice.delta ?? {}) as Record<string, unknown>;
        const reasoning = delta[self.opts.reasoningField];
        if (typeof reasoning === 'string' && reasoning) {
          yield { type: 'reasoning', content: reasoning };
        }
        if (typeof delta.content === 'string' && delta.content) {
          yield { type: 'content', content: delta.content };
        }
        const deltas = delta.tool_calls as Array<Record<string, unknown>> | undefined;
        if (deltas) {
          for (const tc of deltas) {
            // 缺 index 的并行调用以 id 为键；两者皆缺的增量并入最近的调用
            let key: string;
            if (tc.index != null) key = `i${String(tc.index)}`;
            else if (tc.id) key = `id:${String(tc.id)}`;
            else key = lastToolKey ?? 'i0';
            lastToolKey = key;
            let buffer = toolCallBuffers.get(key);
            if (buffer && tc.id && buffer.id && tc.id !== buffer.id) {
              // 同键出现新 id：先落旧 buffer 再开新（避免拼出坏 JSON）。
              // 半装配冲刷：partial args 判不了 JSON 合法性（M5），只做 name 判据
              for (const c of self.guardedFlush(buffer, registeredTools, seamHits, intercepted, true)) {
                if (c.type === 'tool_call') dispatchedToolCalls++;
                yield c;
              }
              buffer = undefined;
            }
            if (!buffer) {
              buffer = { id: '', name: '', argsBuffer: '', outIndex: typeof tc.index === 'number' ? tc.index : undefined };
              toolCallBuffers.set(key, buffer);
            }
            if (typeof tc.id === 'string') buffer.id = tc.id;
            const fn = tc.function as Record<string, unknown> | undefined;
            if (fn?.name) buffer.name = String(fn.name);
            if (typeof fn?.arguments === 'string') buffer.argsBuffer += fn.arguments;
          }
        }
      }

      try {
        for (;;) {
          const { done, value } = await reader.read();
          if (done) break;
          pending += decoder.decode(value, { stream: true });
          const lines = pending.split('\n');
          pending = lines.pop() ?? '';
          for (const rawLine of lines) {
            yield* handleLine(rawLine);
            if (finished) return;
          }
        }
        // 无尾随换行的残行（手写兼容服务常见）同样要解析，不得静默丢弃
        if (pending.length > 0) {
          for (const rawLine of pending.split('\n')) {
            yield* handleLine(rawLine);
            if (finished) return;
          }
        }
        for (const buffer of toolCallBuffers.values()) {
          for (const c of this.guardedFlush(buffer, registeredTools, seamHits, intercepted)) {
            if (c.type === 'tool_call') dispatchedToolCalls++;
            yield c;
          }
        }
        // stream-guard 观测：命中即告警已在 recordSeamHit 内完成（不等流结束）；
        // seamHits 留在流局部量供诊断挂载（wire-dump 错误留痕拷贝）
        // M2 归一：与 [DONE] 分支同口径
        const tailFinish = lastFinishReason ?? 'stop';
        yield {
          type: 'done',
          usage: lastUsage,
          finishReason: tailFinish === 'tool_calls' && dispatchedToolCalls === 0 ? 'stop' : tailFinish,
          ...(intercepted.length > 0 ? { intercepted } : {}),
        };
      } finally {
        // 消费方提前 break 时释放底层连接；流已到尽头时 cancel 为空操作
        try { await reader.cancel(); } catch { /* 已到尽头/已中止：无 body 可取消 */ }
        reader.releaseLock();
      }
    } finally {
      // dispose/退役必须能中止在途流：controller 注册到流消费完才解除
      release();
    }
  }

  private flushToolCall(buffer: ToolCallBuffer): LLMStreamChunk {
    // LLMStreamChunk.toolCall.arguments 是字符串原文；解析归 Loop（坏 JSON 由其记录 argumentsParseError）
    return {
      type: 'tool_call',
      toolCall: {
        id: buffer.id || undefined,
        name: buffer.name,
        arguments: buffer.argsBuffer,
        ...(buffer.outIndex === undefined ? {} : { index: buffer.outIndex }),
      },
    };
  }

  /**
   * stream-guard 守卫冲刷：装配完成的 tool_call 先过伪块分流判定。
   *
   * 碎片形态（2026-12 网关抽取器事故：name 来自被引用文本碎片、id 缺失、
   * 参数拼不成合法 JSON）拦截不派发、结构化留痕（interceptedOut，绝不回灌
   * content——碎片不是模型原文，回灌即伪造）；形态干净的错名/坏参照真调用
   * 走原 `flushToolCall` 路径派发，由工具层纠错回传自愈。
   *
   * 注册清单与命中记录由调用方（流循环）以参数传入——provider 实例是
   * 注册表单例、并发流共享，流状态绝不能挂实例字段（并发流互相踩踏）。
   *
   * @param buffer - 已装配完成的 tool call 缓冲
   * @param registeredTools - 本流请求的注册工具名集合
   * @param seamHitsOut - 本流命中记录（观测用）
   * @param interceptedOut - 本流拦截留痕（随 done chunk 流转）
   * @param partial - 半装配冲刷（同键新 id 抢占）：跳过参数判据
   * @returns 派发的 tool_call chunk；拦截时为空数组（留痕进 interceptedOut）
   */
  private guardedFlush(
    buffer: ToolCallBuffer,
    registeredTools: ReadonlySet<string>,
    seamHitsOut: VendorSeamHit[],
    interceptedOut: InterceptedToolCall[],
    partial = false,
  ): LLMStreamChunk[] {
    const verdict = judgeToolCall(
      buffer.name,
      buffer.id || undefined,
      buffer.argsBuffer,
      registeredTools,
      // OpenAI 协议容忍缺 id（本地推理服务常见）；missing-id 判据只留给 anthropic。
      // 合法工具可无参调用：空参数不判伪。partial=半装配冲刷（同键新 id 抢占）：
      // partial args 判不了 JSON 合法性，误判会丢真调用——跳过参数判据，name 判据照常。
      { allowNoArgs: true, requireId: false, skipArgsCheck: partial },
    );
    if (verdict.action !== 'intercept') return [this.flushToolCall(buffer)];
    recordSeamHit(seamHitsOut, verdict, (buffer.name ?? '').length, this.name);
    interceptedOut.push({ reasons: verdict.reasons, name: buffer.name ?? '', argumentsJson: buffer.argsBuffer });
    return [];
  }

  async isAvailable(): Promise<boolean> {
    try {
      const controller = new AbortController();
      const timer = setTimeout(() => controller.abort(), Math.min(this.timeoutMs, 10_000));
      try {
        const response = await fetch(`${this.baseUrl}/models`, { headers: this.headers(), signal: controller.signal });
        return response.ok;
      } finally {
        clearTimeout(timer);
      }
    } catch {
      return false;
    }
  }

  getModelInfo(modelName: string): ModelInfo | null {
    return this.modelInfoMap.get(modelName) ?? null;
  }

  /** Wire 档位可表达集（{@link thinkingLevelsOf}；undefined = 不管理） */
  getThinkingLevels(): import('@octopi-agent/core/types/thinking-level.js').ThinkingLevel[] | undefined {
    return thinkingLevelsOf(this.opts.thinking);
  }

  getModelInfos(): ModelInfo[] {
    return [...this.modelInfoMap.values()];
  }

  async dispose(): Promise<void> {
    this.disposed = true;
    for (const controller of this.inflight) controller.abort(new Error(`Provider "${this.name}" disposed`));
    this.inflight.clear();
  }
}
