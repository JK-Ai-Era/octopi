/**
 * Agent 核心循环 — 纯函数
 *
 * 职责：调用 LLM → 解析响应 → 执行工具 → 循环
 * 不持有状态，不依赖外部组件实例。
 *
 * 不包含：重试逻辑、消息注入、循环检测、no-op 检测。
 * 这些机制由 Harness 层通过回调和外部循环实现。
 *
 * 错误契约：LLM 业务失败经 onError 决策为 retry/abort，永不 throw；
 * 终止时一律 yield agent_end，保证事件消费方总能看到终态。
 *
 * 流式输出：通过 callModel() 的 async generator 逐 chunk yield llm_stream_delta。
 */

import type { Message, ToolCall, TokenUsage } from '../core/types.js';
import type { LLMMessage, LLMResponse, LLMToolDefinition } from '../core/interfaces/model-provider.js';
import type {
  AgentContext,
  AgentLoopConfig,
  AgentLoopEvent,
  AgentTool,
  LoopLLMTiming,
  LoopToolResult,
  BeforeToolCallResult,
  ClassifiedError,
} from './types.js';
import type { ToolResult as CoreToolResult } from '../core/types.js';
import { callModel } from './call-model.js';
import { classifyError } from './error-classifier.js';
import { describeElisionHits, findElisionMarkers } from '../core/elision.js';
import { formatUnknownToolError, suggestToolNames } from './tool-name-suggestion.js';

/** 模型调用默认空闲超时（chunk 间最大静默，含首 token 等待），毫秒 */
export const DEFAULT_MODEL_CALL_IDLE_TIMEOUT_MS = 300_000;
/** 模型调用默认绝对超时（单次调用总时长上限），毫秒 */
export const DEFAULT_MODEL_CALL_ABSOLUTE_TIMEOUT_MS = 900_000;

/**
 * 估算请求正文规模（字符近似值，回归指标口径；与旧 `[timing]` 探针的 chars 同算法）
 *
 * @param messages - LLM 请求消息
 * @returns 字符近似总数
 */
function estimateRequestChars(messages: LLMMessage[]): number {
  let chars = 0;
  for (const m of messages) {
    const c = (m as { content?: unknown }).content;
    chars += typeof c === 'string' ? c.length : JSON.stringify(c ?? '').length;
  }
  return chars;
}

/**
 * 观测回调护栏：回调异常不得打断 run（与 onTool* 既有 try/catch 同策略）
 *
 * @param fn - observer 回调
 */
function safeObserve(fn: () => void): void {
  try {
    fn();
  } catch {
    // 观测回调失败静默：业务循环不因回调缺陷中断
  }
}

/**
 * Agent 核心循环
 *
 * @param context - 上下文工作区（循环内**原地**修改 messages）
 * @param config - 循环配置（模型 + 回调 + 超时）
 * @param signal - 中止信号
 * @yields AgentLoopEvent 事件流（协议事件；不含 budget/run_guard）
 * @returns void — 终止原因通过 `agent_end` 事件表达；完整历史读 `context.messages`
 */
export async function* agentLoop(
  context: AgentContext,
  config: AgentLoopConfig,
  signal?: AbortSignal,
): AsyncGenerator<AgentLoopEvent> {
  const {
    model,
    convertToLlm,
    transformContext,
    transformLlmMessages,
    beforeToolCall,
    prepareToolArguments,
    afterToolCall,
    onToolCallComplete,
    onToolUpdate,
    scrubToolResult,
    shouldStopAfterStep,
    onStepComplete,
    beforeStep,
    prepareNextStep,
    onError,
    observer,
    getSteeringMessages,
    getFollowUpMessages,
  } = config;

  const toolExecution = config.toolExecution ?? 'parallel';
  const idleTimeoutMs = config.modelCallIdleTimeoutMs ?? DEFAULT_MODEL_CALL_IDLE_TIMEOUT_MS;
  const absoluteTimeoutMs = config.modelCallAbsoluteTimeoutMs ?? DEFAULT_MODEL_CALL_ABSOLUTE_TIMEOUT_MS;

  // systemPrompt 是引擎托管 system 消息的权威来源。
  // 不变量：托管 system 至多一条，且在 index 0。
  // 仅管理 metadata.source === 'systemPrompt' 的消息；无 metadata / 外部 system
  // 一律保留，避免静默删掉用户或历史导入的 system。
  {
    const isManaged = (m: { role: string; metadata?: Record<string, unknown> }): boolean =>
      m.role === 'system' && m.metadata?.source === 'systemPrompt';

    const managedIndices: number[] = [];
    for (let i = 0; i < context.messages.length; i++) {
      if (isManaged(context.messages[i])) managedIndices.push(i);
    }

    if (context.systemPrompt) {
      const managedMsg = {
        role: 'system' as const,
        content: context.systemPrompt,
        timestamp: Date.now(),
        metadata: { source: 'systemPrompt' as const },
      };
      if (managedIndices.length === 0) {
        context.messages.unshift(managedMsg);
      } else {
        // 只保留首条 managed：内容未变则原地不动（避免 timestamp 抖动）
        const firstIdx = managedIndices[0];
        const existing = context.messages[firstIdx];
        if (existing.content !== context.systemPrompt || existing.metadata?.source !== 'systemPrompt') {
          context.messages[firstIdx] = { ...managedMsg };
        }
        // 删除其余 managed（历史脏数据 / 重复注入）
        for (let n = managedIndices.length - 1; n >= 1; n--) {
          context.messages.splice(managedIndices[n], 1);
        }
        // 托管 system 固定在 index 0
        if (firstIdx !== 0) {
          const [msg] = context.messages.splice(firstIdx, 1);
          context.messages.unshift(msg);
        }
      }
    } else {
      // 热删除 / 清空 persona：摘除全部托管 system
      for (let n = managedIndices.length - 1; n >= 0; n--) {
        context.messages.splice(managedIndices[n], 1);
      }
    }
  }

  // 当前上下文（循环内直接修改 messages 引用）
  let currentContext = context;
  let currentModel = model;
  let iteration = 0;
  let currentThinkingLevel: import('../core/types.js').ThinkingLevel | undefined;
  let lastAssistantMessage: Message | undefined;
  // 最近一次 LLM 调用的 usage。每次调用发送完整上下文，所以最新值即为当前上下文大小。
  // 注意：不应累加 reported prompt（那会变成输入 token 总消耗，而非上下文大小）。
  let lastResponseUsage: TokenUsage | undefined;

  // 已中止：不发 agent_start，直接终态
  if (signal?.aborted) {
    yield { type: 'agent_end', reason: 'aborted', timestamp: Date.now() };
    return;
  }

  yield { type: 'agent_start', timestamp: Date.now() };

  while (true) {
    // ── 中止检查 ──
    if (signal?.aborted) {
      yield { type: 'agent_end', reason: 'aborted', timestamp: Date.now() };
      return;
    }

    if (beforeStep) {
      try {
        const update = await beforeStep({
          message: lastAssistantMessage ?? { role: 'user', content: '', timestamp: Date.now() },
          toolResults: [],
          context: currentContext,
          iteration,
        });
        if (update?.model) currentModel = update.model;
        if (update?.thinkingLevel !== undefined) currentThinkingLevel = update.thinkingLevel;
        if (update?.context && update.context !== currentContext) {
          Object.assign(currentContext, update.context);
        }
      } catch (error) {
        // beforeStep 是宿主回调：失败属引擎侧，不冒充模型层错误（来源标记）
        yield { type: 'agent_end', reason: 'error', timestamp: Date.now(), error, errorOrigin: 'host' };
        return;
      }
    }
    yield { type: 'step_start', timestamp: Date.now() };
    iteration += 1;

    // ── 1. 上下文变换（可选） ──
    if (transformContext) {
      currentContext.messages = await transformContext(currentContext.messages, signal);
    }

    // ── 2. 消息格式转换（内部格式 → LLM 请求视图） ──
    // 工具面(2026-11-12)：convertToLlm 可返回 RequestView（messages+tools 原子产出），
    // 此时工具面以它为准——loop 不再自行推导，保证会话请求与摘要请求同形前缀逐字节
    // 同源。返回旧签名（LLMMessage[]）时回落到 context.tools 推导（向后兼容）。
    const normalized = convertToLlm
      ? await convertToLlm(currentContext.messages, signal)
      : normalizeMessagesForLlm(currentContext.messages);
    // 联合类型的运行时校验（评审 del-b5ffc13a MIN-2）：分区迁移中的实现可能返回
    // `{ messages }` 半成品或缺 tools。此时**回落到 context.tools 推导**而不是抛
    // TypeError——保留能力、显式告警，绝不让工具面静默变空。
    const normalizedLlmMessages: LLMMessage[] = Array.isArray(normalized)
      ? normalized
      : normalized.messages;
    // 工具面（REVIEW del-b5ffc13a MIN-2）：视图分支必须真的带 tools 数组。分区迁移中的
    // 实现可能只改了 messages 一半——此时回落到 context.tools 推导（保留能力），
    // 而不是在下面 `toolDefs.length` 上抛 TypeError。显式空数组仍然尊重（引擎决策）。
    const viewTools = Array.isArray(normalized) ? undefined : normalized.tools;
    const toolDefs: LLMToolDefinition[] = Array.isArray(viewTools)
      ? viewTools
      : buildToolDefinitions(currentContext.tools);
    if (!Array.isArray(normalized) && !Array.isArray(viewTools)) {
      // 显式告警而非静默：部分迁移的实现会让工具面退回到 context.tools。
      // 循环层不引 logger（Layer 0 零依赖），沿用 EventBus 的 console.warn 先例。
      console.warn(
        '[agent-loop] convertToLlm returned a view without a tools array; fell back to context.tools',
      );
    }
    const llmMessages = transformLlmMessages
      ? await transformLlmMessages(normalizedLlmMessages)
      : normalizedLlmMessages;

    // ── 3. 调用 LLM（带超时保护 + 流式输出） ──
    // callId 无模块状态（时间 + 随机）：同 agent 并发 run 的计时隔离键
    const llmCallId = `call_${Date.now().toString(36)}_${Math.random().toString(36).slice(2, 10)}`;
    const llmCallStartTs = Date.now();
    const reqChars = estimateRequestChars(llmMessages);
    const toolChars = toolDefs.length ? JSON.stringify(toolDefs).length : 0;
    safeObserve(() =>
      observer?.onLLMStart?.({
        model: currentModel.name,
        callId: llmCallId,
        reqChars,
        toolChars,
      }),
    );

    let response: LLMResponse;
    /** 首个输出 token 延迟（TTFT）；无输出 token 时缺省（F3 指标口径） */
    let ttftMs: number | undefined;
    /** 本轮 LLM 调用计时摘要（step_end 透传到观测通道，F3-d） */
    let llmTiming: LoopLLMTiming = { callId: llmCallId, reqChars, toolChars };
    try {
      const callResult = callModel(
        currentModel,
        llmMessages,
        toolDefs,
        signal,
        {
          ...(currentThinkingLevel === undefined ? {} : { thinkingLevel: currentThinkingLevel }),
          idleTimeoutMs,
          absoluteTimeoutMs,
          // TTFT 计时点在 call-model 流消费处（首个任意类型 chunk，含 tool_call——与旧探针口径一致）
          onFirstChunk: (ms) => {
            ttftMs = ms;
            safeObserve(() =>
              observer?.onLLMFirstToken?.({ model: currentModel.name, callId: llmCallId, ttftMs: ms }),
            );
          },
        },
      );

      // 透传流式事件
      let result = await callResult.next();
      while (!result.done) {
        yield result.value; // llm_stream_delta / stream.fallback_to_sync 等
        result = await callResult.next();
      }
      response = result.value; // 最终的 LLMResponse
    } catch (llmError) {
      // 失败/中止也收口计时：否则 start 无配对 end（孤儿行 + 计时 Map 残留），
      // 错误调用的耗时会被系统性隐藏
      llmTiming = {
        callId: llmCallId,
        durationMs: Date.now() - llmCallStartTs,
        ttftMs,
        reqChars,
        toolChars,
        finishReason: 'error',
      };
      safeObserve(() =>
        observer?.onLLMEnd?.({
          model: currentModel.name,
          callId: llmCallId,
          ttftMs,
          finishReason: 'error',
        }),
      );
      // LLM 调用失败（stream + chat 都失败）：通知 onError，让 Harness 决定重试/中止
      // 不变量：业务错误永不 throw，始终以 agent_end 终态事件结束，保证用户可见
      const classified = classifyError(llmError);
      if (onError) {
        const action = await onError(classified);
        if (action === 'retry') {
          // 失败调用没有 usage：不得把上一次成功调用的用量冒充本次（无假数据）
          yield { type: 'step_end', hasToolCalls: false, phase: 'final', error: true, usage: undefined, llmTiming };
          continue; // 重试当前迭代
        }
        // action === 'abort'
      }
      // abort / 无 onError：yield 终态事件后干净退出（不抛）
      // 来源标记：LLM 调用彻底失败 = 模型层（与宿主回调失败区分）。
      // errorReason 在此分类点带出（classified 来自包装前的 llmError）——事后
      // 重分类会因 guidance 包装丢 name/status（评审 F1）
      yield {
        type: 'agent_end',
        reason: 'error',
        timestamp: Date.now(),
        error: llmError,
        errorOrigin: 'model',
        errorReason: classified.reason,
      };
      return;
    }

    llmTiming = {
      callId: llmCallId,
      durationMs: Date.now() - llmCallStartTs,
      ttftMs,
      reqChars,
      toolChars,
      outChars: (response.content ?? '').length,
      finishReason: response.finishReason,
    };
    safeObserve(() =>
      observer?.onLLMEnd?.({
        model: currentModel.name,
        callId: llmCallId,
        usage: response.usage,
        ttftMs,
        outChars: (response.content ?? '').length,
        finishReason: response.finishReason,
      }),
    );
    lastResponseUsage = response.usage;

    // ── 4. 构建 assistant 消息并加入历史 ──
    const assistantMessage: Message = {
      role: 'assistant',
      content: response.content,
      toolCalls: response.toolCalls,
      timestamp: Date.now(),
      // 思考过程落 metadata 供回放折叠展示与方言回传；不进 content。
      // 是否回灌 LLM 上下文由 Provider 按方言决定（DeepSeek 带 tools 时要求回传）。
      // stream-guard 拦截记录同落 metadata（结构化留痕，绝不进 content）：
      // Harness 据此组装纠错提示续跑，原始碎片可从 metadata 追回。
      ...(response.reasoning || response.intercepted?.length
        ? {
            metadata: {
              ...(response.reasoning ? { reasoning: response.reasoning } : {}),
              ...(response.intercepted?.length
                ? { streamGuard: { intercepted: response.intercepted } }
                : {}),
            },
          }
        : {}),
    };
    currentContext.messages.push(assistantMessage);
    // Tool-call responses announce the assistant message before tool events. A
    // text-only reply is announced after onStepComplete (see step 6): the hook
    // chain may finalize the reply content and events must match persistence.
    if (response.toolCalls?.length) {
      yield { type: 'assistant_message', message: assistantMessage, timestamp: Date.now() };
    }

    // ── 5. finishReason 校验（LLM 协议层，非策略） ──
    if (response.finishReason === 'length') {
      if (response.toolCalls?.length) {
        // 输出被截断，所有 tool call 可能不完整
        const errorResults: LoopToolResult[] = [];
        for (const tc of response.toolCalls) {
          yield { type: 'tool_start', toolCall: tc, timestamp: Date.now() };
          errorResults.push({
            toolCallId: tc.id,
            name: tc.name,
            content: `Error: Response was truncated, tool call "${tc.name}" may be incomplete. Re-issue with complete arguments.`,
            isError: true,
          });
        }
        for (const er of errorResults) {
          const tc = response.toolCalls.find(t => t.id === er.toolCallId)
            ?? { id: er.toolCallId, name: er.name, arguments: {} };
          yield { type: 'tool_end', toolCall: tc, result: er, timestamp: Date.now() };
        }

        // 一次 push 所有截断的工具错误结果
        const purposeById = new Map(
          (assistantMessage.toolCalls ?? []).map((tc) => [
            tc.id,
            typeof (tc.arguments as { purpose?: unknown } | undefined)?.purpose === 'string'
              ? ((tc.arguments as { purpose: string }).purpose)
              : undefined,
          ]),
        );
        const coreResults: CoreToolResult[] = errorResults.map(r => ({
          toolCallId: r.toolCallId,
          name: r.name,
          result: null,
          error: String(r.content),
          durationMs: r.durationMs,
          purpose: r.purpose ?? purposeById.get(r.toolCallId),
          ...(r.source === undefined ? {} : { source: r.source }),
        }));
        currentContext.messages.push({
          role: 'tool',
          content: '',
          toolResults: coreResults,
          timestamp: Date.now(),
        });

        // 通知 onStepComplete（副作用）
        if (onStepComplete) {
          await onStepComplete({ message: assistantMessage, toolResults: errorResults, context: currentContext });
        }

        // 检查用户停止条件
        if (shouldStopAfterStep) {
          const stop = await shouldStopAfterStep({ message: assistantMessage, toolResults: errorResults, context: currentContext });
          if (stop) {
            yield { type: 'step_end', hasToolCalls: true, phase: 'final', truncated: true, usage: lastResponseUsage, llmTiming };
            yield { type: 'agent_end', reason: 'should_stop', timestamp: Date.now() };
            return;
          }
        }

        yield { type: 'step_end', hasToolCalls: true, phase: 'final', truncated: true, usage: lastResponseUsage, llmTiming };
        continue;
      }
    }

    // ── 6. 解析响应：有无工具调用 ──
    const toolCalls = response.toolCalls ?? [];

    if (toolCalls.length === 0) {
      // 纯文本回复 → 检查 followUp 消息队列
      // 通知 onStepComplete（Hook 链可能 Finalize 回复内容）
      if (onStepComplete) {
        await onStepComplete({ message: assistantMessage, toolResults: [], context: currentContext });
      }
      // onStepComplete 之后才发事件：assistant_message 携带已定稿消息，
      // 事件面、step.end 与持久化历史三者一致
      yield { type: 'assistant_message', message: assistantMessage, timestamp: Date.now() };

      // 检查用户停止条件
      if (shouldStopAfterStep) {
        const stop = await shouldStopAfterStep({ message: assistantMessage, toolResults: [], context: currentContext });
        if (stop) {
          yield { type: 'step_end', hasToolCalls: false, phase: 'final', usage: lastResponseUsage, llmTiming };
          yield { type: 'agent_end', reason: 'should_stop', timestamp: Date.now() };
          return;
        }
      }

      // 检查 followUp 消息队列
      const followUps = getFollowUpMessages ? await getFollowUpMessages() : [];
      if (followUps.length > 0) {
        currentContext.messages.push(...followUps);
        yield { type: 'step_end', hasToolCalls: false, phase: 'final', usage: lastResponseUsage, llmTiming };
        continue;
      }

      // 无工具调用 + 无 followUp → 自然结束
      yield { type: 'step_end', hasToolCalls: false, phase: 'final', usage: lastResponseUsage, llmTiming };
      yield { type: 'agent_end', reason: 'completed', timestamp: Date.now() };
      return;
    }

    // ── 7. 执行工具 ──
    // pre_tools：本轮 LLM 结束且 tool_calls 已入历史；工具即将执行。
    // 消费方勿把 pre_tools 当成「step 已完整结束」。
    yield { type: 'step_end', hasToolCalls: true, phase: 'pre_tools', usage: lastResponseUsage, llmTiming };

    // 7a. 为每个工具调用发出 tool_start 事件
    for (const tc of toolCalls) {
      yield { type: 'tool_start', toolCall: tc, timestamp: Date.now() };
    }

    // 7b. 执行工具，每个完成后立即 yield tool_end（避免全部跑完才更新 UI）
    const toolCallById = new Map(toolCalls.map(tc => [tc.id, tc]));
    const toolResults: LoopToolResult[] = [];
    const hasSequentialTool = toolCalls.some(
      (tc) => currentContext.tools?.find((t) => t.name === tc.name)?.executionMode === 'sequential',
    );

    if (toolExecution === 'sequential' || hasSequentialTool) {
      // 串行：逐个执行，每个完成后立即 yield
      for (const tc of toolCalls) {
        let result: LoopToolResult;
        if (signal?.aborted) {
          result = {
            toolCallId: tc.id,
            name: tc.name,
            content: 'Error: Agent aborted before tool execution',
            isError: true,
            durationMs: 0,
          };
        } else {
          result = await executeOneTool(tc, currentContext, prepareToolArguments, beforeToolCall, afterToolCall, onToolCallComplete, observer, signal, onToolUpdate, scrubToolResult);
        }
        toolResults.push(result);
        yield { type: 'tool_end', toolCall: tc, result, timestamp: Date.now() };
      }
    } else {
      // 并行：先串行 prepare，再并行 execute，每个完成立即 yield。
      // afterToolCall 按完成序执行（非 toolCalls 序）；SecurityGuard 等无序副作用不受影响。
      // 若 afterToolCall 依赖工具调用顺序写共享状态，请改用 sequential 模式。
      const prepared: Array<
        | { kind: 'prepared'; toolCall: ToolCall; tool: AgentTool; args: unknown }
        | { kind: 'immediate'; toolCall: ToolCall; result: LoopToolResult }
      > = [];
      for (const tc of toolCalls) {
        const prep = await prepareToolCall(tc, currentContext, prepareToolArguments, beforeToolCall, signal);
        if (prep.kind === 'immediate') {
          prepared.push({ kind: 'immediate', toolCall: tc, result: prep.result });
        } else {
          prepared.push({ kind: 'prepared', toolCall: tc, tool: prep.tool, args: prep.args });
        }
      }

      // 启动全部执行，用带 tag 的 Promise.race 逐个收割
      const pending = new Map<string, Promise<{ id: string; result: LoopToolResult }>>();
      for (const p of prepared) {
        if (p.kind === 'immediate') {
          pending.set(p.toolCall.id, Promise.resolve({ id: p.toolCall.id, result: p.result }));
          continue;
        }
        pending.set(p.toolCall.id, (async () => {
          const startTime = Date.now();
          try {
            // observer 异常不应导致 promise reject（否则 Promise.race 会中断收割循环）
            try { observer?.onToolStart?.({ toolCall: p.toolCall }); } catch { /* observer 异常不中断工具执行 */ }
            const result = await p.tool.execute(
              p.toolCall.id,
              p.args,
              signal,
              makeToolUpdateForwarder(onToolUpdate, p.toolCall, scrubToolResult),
            );
            return { id: p.toolCall.id, result: { ...result, durationMs: Date.now() - startTime } };
          } catch (error) {
            return {
              id: p.toolCall.id,
              result: {
                toolCallId: p.toolCall.id,
                name: p.toolCall.name,
                content: `Error: ${error instanceof Error ? error.message : String(error)}`,
                isError: true,
                durationMs: Date.now() - startTime,
              } satisfies LoopToolResult,
            };
          }
        })());
      }

      const completed = new Map<string, LoopToolResult>();
      while (pending.size > 0) {
        const { id, result: rawResult } = await Promise.race(pending.values());
        pending.delete(id);

        // afterToolCall 必须在 yield 之前：SecurityGuard 出口检查会改写 result，
        // 事件面（WS/UI/EventBus）必须拿到脱敏后的结果，与串行路径契约一致。
        // afterToolCall 抛异常时降级为错误结果，不中断收割循环（保证 agent_end 契约）。
        let result = rawResult;
        const preparedEntry = prepared.find((entry) => entry.toolCall.id === id);
        if (onToolCallComplete && preparedEntry?.kind === 'prepared') {
          try {
            await onToolCallComplete({
              toolCall: preparedEntry.toolCall,
              args: preparedEntry.args,
              result,
              context: currentContext,
              durationMs: result.durationMs,
            }, signal);
          } catch {
            // Observation never mutates or rejects a completed tool call.
          }
        }
        if (afterToolCall && !result.isError) {
          const prepEntry = prepared.find(p => p.toolCall.id === id);
          try {
            const afterResult = await afterToolCall(
              { toolCall: toolCallById.get(id)!, args: prepEntry?.kind === 'prepared' ? prepEntry.args : undefined, result, context: currentContext },
              signal,
            );
            if (afterResult) {
              result = {
                ...result,
                content: afterResult.content ?? result.content,
                isError: afterResult.isError ?? result.isError,
                terminate: afterResult.terminate ?? result.terminate,
              };
            }
          } catch (afterError) {
            result = {
              ...result,
              content: `Error in afterToolCall: ${afterError instanceof Error ? afterError.message : String(afterError)}`,
              isError: true,
            };
          }
        }

        // 结果出口打码（SEC-17）：观察面/事件/转录拿到的必须是打码后的结果；
        // 覆盖执行结果、执行错误文案与 afterToolCall 改写后的内容。纯函数契约，不捕获。
        if (scrubToolResult) {
          result = scrubToolResult(result);
        }

        completed.set(id, result);
        // observer 在 afterToolCall 之后触发，确保 trace/metrics 拿到脱敏后结果。
        // immediate（工具不存在 / 参数失败 / beforeToolCall.block）从未 onToolStart，
        // 也不应 onToolEnd，保持 start/end 配对。
        const prepEntry = prepared.find(p => p.toolCall.id === id);
        if (prepEntry?.kind !== 'immediate') {
          try { observer?.onToolEnd?.({ toolCall: toolCallById.get(id)!, result }); } catch { /* observer 异常不中断 */ }
        }
        const tc = toolCallById.get(id) ?? { id, name: result.name, arguments: {} };
        yield { type: 'tool_end', toolCall: tc, result, timestamp: Date.now() };
      }

      // 按 toolCalls 原序组装 toolResults（保证与历史 tool_calls 一一对应）
      for (const tc of toolCalls) {
        toolResults.push(completed.get(tc.id)!);
      }
    }

    // 将工具结果加入消息历史（一次 push，使用 toolResults 数组）
    // 不变量：toolResults 与 toolCalls 一一对应（含中止占位）
    const coreResults: CoreToolResult[] = toolResults.map(r => ({
      toolCallId: r.toolCallId,
      name: r.name,
      result: r.isError ? null : r.content,
      error: r.isError ? String(r.content) : undefined,
      durationMs: r.durationMs,
      purpose: r.purpose,
      ...(r.source === undefined ? {} : { source: r.source }),
      noop: r.noop,
    }));
    currentContext.messages.push({
      role: 'tool',
      content: '',
      toolResults: coreResults,
      timestamp: Date.now(),
    });

    // ── 8. 轮次后处理 ──

    // onStepComplete（Harness 内部副作用）
    if (onStepComplete) {
      await onStepComplete({ message: assistantMessage, toolResults, context: currentContext });
    }

    // terminate：批次内所有结果要求停止 → 干净结束
    // （预算 hard / HITL 等通过 beforeToolCall.block + terminate 注入）
    if (toolResults.length > 0 && toolResults.every(r => r.terminate)) {
      yield { type: 'agent_end', reason: 'should_stop', timestamp: Date.now() };
      return;
    }

    // shouldStopAfterStep（用户停止条件）
    if (shouldStopAfterStep) {
      const stop = await shouldStopAfterStep({ message: assistantMessage, toolResults, context: currentContext });
      if (stop) {
        yield { type: 'agent_end', reason: 'should_stop', timestamp: Date.now() };
        return;
      }
    }

    // prepareNextStep（动态配置切换）
    // 不变量：不得替换 Agent 持有的 context 对象引用；只允许改字段 / 换 model。
    if (prepareNextStep) {
      const update = await prepareNextStep({ message: assistantMessage, toolResults, context: currentContext });
      if (update) {
        if (update.model) currentModel = update.model;
        if (update.context && update.context !== currentContext) {
          currentContext.systemPrompt = update.context.systemPrompt;
          currentContext.messages = update.context.messages;
          currentContext.tools = update.context.tools;
        }
      }
    }

    // 检查 steering 消息
    const steering = getSteeringMessages ? await getSteeringMessages() : [];
    if (steering.length > 0) {
      // ephemeral 是「当前状态快照」：同 run 内只保留最新一份，避免每次工具调用后
      // 累积过期快照（既重复占上下文，也让历史随调用次数线性膨胀）。
      // **原位替换**而非「删旧 + 尾插」：旧快照常已滑到历史中部，删除会让其后消息
      // 整体平移（前缀缓存自删除点起整段失效）；同槽位替换只损失该槽位之后的尾部。
      // 原地修改以保持数组引用（session/runContext 共享同一 messages 数组）。
      const ephemeralSteering = steering.filter((m) => m.ephemeral === true);
      const plainSteering = steering.filter((m) => m.ephemeral !== true);
      if (ephemeralSteering.length > 0) {
        const oldSlots: number[] = [];
        for (let i = 0; i < currentContext.messages.length; i++) {
          if (currentContext.messages[i].ephemeral === true) oldSlots.push(i);
        }
        let n = 0;
        for (; n < ephemeralSteering.length && n < oldSlots.length; n++) {
          currentContext.messages[oldSlots[n]!] = ephemeralSteering[n]!;
        }
        // 旧槽位多于新快照：从后往前删（保持下标有效）
        for (let k = oldSlots.length - 1; k >= n; k--) {
          currentContext.messages.splice(oldSlots[k]!, 1);
        }
        // 新快照多于旧槽位：尾部追加
        for (; n < ephemeralSteering.length; n++) {
          currentContext.messages.push(ephemeralSteering[n]!);
        }
      }
      currentContext.messages.push(...plainSteering);
    }

    // 继续循环
  }
}

// ── 工具执行 ──

/**
 * 构造工具部分输出转发器（展示通道）。
 *
 * @param onToolUpdate - 配置层回调（缺省返回 undefined，不给工具假通道）
 * @param toolCall - 本工具调用（回传身份）
 * @returns 转发器；回调异常被吞（展示通道不得中断工具执行）
 */
function makeToolUpdateForwarder(
  onToolUpdate: AgentLoopConfig['onToolUpdate'],
  toolCall: ToolCall,
  scrubToolResult?: AgentLoopConfig['scrubToolResult'],
): ((partial: Partial<LoopToolResult>) => void) | undefined {
  if (!onToolUpdate) return undefined;
  return (partial) => {
    try {
      // 部分输出同样进 tool_update 事件/时间线：打码后转发（SEC-17）
      onToolUpdate({ toolCall, partial: scrubToolResult ? scrubToolResult(partial) : partial });
    } catch { /* 展示通道回调异常不中断工具执行 */ }
  };
}

/**
 * 执行单个工具（prepare + execute + afterToolCall）
 */
async function executeOneTool(
  toolCall: ToolCall,
  context: AgentContext,
  prepareToolArguments: AgentLoopConfig['prepareToolArguments'],
  beforeToolCall: AgentLoopConfig['beforeToolCall'],
  afterToolCall: AgentLoopConfig['afterToolCall'],
  onToolCallComplete: AgentLoopConfig['onToolCallComplete'],
  observer: AgentLoopConfig['observer'],
  signal?: AbortSignal,
  onToolUpdate?: AgentLoopConfig['onToolUpdate'],
  scrubToolResult?: AgentLoopConfig['scrubToolResult'],
): Promise<LoopToolResult> {
  // Prepare
  const prepared = await prepareToolCall(toolCall, context, prepareToolArguments, beforeToolCall, signal);
  if (prepared.kind === 'immediate') {
    // 出口打码（SEC-17）：immediate 结果（校验/准入失败、beforeToolCall.block
    // 文案）同样进 tool_end/转录，不得因早退绕过——与并行路径的收割出口对称。
    return scrubToolResult ? scrubToolResult(prepared.result) : prepared.result;
  }

  // Execute
  try { observer?.onToolStart?.({ toolCall }); } catch { /* observer 异常不中断工具执行 */ }
  const startTime = Date.now();

  let result: LoopToolResult;
  try {
    const executed = await prepared.tool.execute(
      toolCall.id,
      prepared.args,
      signal,
      makeToolUpdateForwarder(onToolUpdate, toolCall, scrubToolResult),
    );
    result = { ...executed, durationMs: Date.now() - startTime };
  } catch (error) {
    result = {
      toolCallId: toolCall.id,
      name: toolCall.name,
      content: `Error: ${error instanceof Error ? error.message : String(error)}`,
      isError: true,
      durationMs: Date.now() - startTime,
    };
  }

  if (onToolCallComplete) {
    try {
      await onToolCallComplete({ toolCall, args: prepared.args, result, context, durationMs: result.durationMs }, signal);
    } catch {
      // Observation never mutates or rejects a completed tool call.
    }
  }

  // afterToolCall 抛异常时降级为错误结果，不中断循环
  if (afterToolCall && !result.isError) {
    try {
      const afterResult = await afterToolCall(
        { toolCall, args: prepared.args, result, context },
        signal,
      );
      if (afterResult) {
        result = {
          ...result,
          content: afterResult.content ?? result.content,
          isError: afterResult.isError ?? result.isError,
          terminate: afterResult.terminate ?? result.terminate,
        };
      }
    } catch (afterError) {
      result = {
        ...result,
        content: `Error in afterToolCall: ${afterError instanceof Error ? afterError.message : String(afterError)}`,
        isError: true,
      };
    }
  }

  // 结果出口打码（SEC-17）：观察面/事件/转录拿到的必须是打码后的结果；
  // 覆盖执行结果、执行错误文案与 afterToolCall 改写后的内容。纯函数契约，不捕获。
  if (scrubToolResult) {
    result = scrubToolResult(result);
  }

  // observer 在 afterToolCall 之后触发，确保 trace/metrics 拿到脱敏后结果
  try { observer?.onToolEnd?.({ toolCall, result }); } catch { /* observer 异常不中断 */ }

  return result;
}

/**
 * 准备工具调用（查找工具 + 参数预处理 + 校验 + beforeToolCall）
 */
async function prepareToolCall(
  toolCall: ToolCall,
  context: AgentContext,
  prepareToolArguments: AgentLoopConfig['prepareToolArguments'],
  beforeToolCall: AgentLoopConfig['beforeToolCall'],
  signal?: AbortSignal,
): Promise<
  | { kind: 'prepared'; tool: AgentTool; args: unknown }
  | { kind: 'immediate'; result: LoopToolResult }
> {
  const tool = context.tools?.find((t) => t.name === toolCall.name);
  if (!tool) {
    // 错名往往只差命名空间前缀（edit → file_edit）：给出可执行的正确名，
    // 否则模型会逐轮模仿自己上一轮的错名（该错误已写进 transcript）。
    const suggestions = suggestToolNames(
      toolCall.name,
      (context.tools ?? []).map((t) => t.name),
    );
    return {
      kind: 'immediate',
      result: {
        toolCallId: toolCall.id,
        name: toolCall.name,
        content: `Error: ${formatUnknownToolError(toolCall.name, suggestions)}`,
        isError: true,
      },
    };
  }

  // LLM 返回的 arguments 不是合法 JSON：拒绝执行，避免空参数误伤
  if (toolCall.argumentsParseError) {
    return {
      kind: 'immediate',
      result: {
        toolCallId: toolCall.id,
        name: toolCall.name,
        content: `Error: ${toolCall.argumentsParseError}`,
        isError: true,
      },
    };
  }

  // 参数变换在工具校验和安全准入之前；原始/最终值由 Harness 独立归因。
  // 转录隔离（SEC-17）：toolCall.arguments 是转录对象（会话存储 toolCalls[].arguments、
  // 工具事件、历史回放的权威来源），参数管线自入口起拿到的就是深拷贝工作副本——
  // before_tool_call 变换、tool.prepareArguments、校验/安全准入、handler（含插件
  // 工具）全程共享该副本，args 通道任何改写都进不了转录。历史上 http_request 凭证
  // 注入把密文写回 args.headers，逐字落盘并回放给模型。
  // structuredClone 输入是模型 JSON 解析产物（call-model），恒可克隆；防线对 provider
  // 直供的富对象 fail-loud 拒绝该调用，不静默改型/丢字段。
  let args: unknown;
  try {
    args = structuredClone(toolCall.arguments);
  } catch (error) {
    // prepareToolCall 的调用方不捕获抛错：收成单工具错误结果，不中断整批。
    return {
      kind: 'immediate',
      result: {
        toolCallId: toolCall.id,
        name: toolCall.name,
        content: `Error preparing tool arguments: arguments must be structured-cloneable: ${error instanceof Error ? error.message : String(error)}`,
        isError: true,
      },
    };
  }
  if (prepareToolArguments) {
    try {
      args = await prepareToolArguments({ toolCall, args, context }, signal);
    } catch (error) {
      return {
        kind: 'immediate',
        result: {
          toolCallId: toolCall.id,
          name: toolCall.name,
          content: `Error preparing tool arguments: ${error instanceof Error ? error.message : String(error)}`,
          isError: true,
        },
      };
    }
  }
  args = tool.prepareArguments ? tool.prepareArguments(args) : args;

  // 降级标记拒收（OP-TOOL-1）：参数含上下文降级占位符即拒绝执行——这些值是
  // 老化视图的产物而非真实内容，历史上被静默执行后写坏文件/仓库/命令行。
  // fail-loud 让模型回源重构；词汇表与检测语义的单一来源见 core/elision。
  const elisionHits = findElisionMarkers(args);
  if (elisionHits.length > 0) {
    return {
      kind: 'immediate',
      result: {
        toolCallId: toolCall.id,
        name: toolCall.name,
        content: `Error: ${describeElisionHits(elisionHits)}`,
        isError: true,
      },
    };
  }

  // 参数校验
  if (tool.validate) {
    const validation = tool.validate(args);
    if (!validation.valid) {
      return {
        kind: 'immediate',
        result: {
          toolCallId: toolCall.id,
          name: toolCall.name,
          content: `Error: ${validation.error}`,
          isError: true,
        },
      };
    }
  }

  // beforeToolCall 回调
  if (beforeToolCall) {
    const beforeResult = await beforeToolCall(
      { toolCall, args, context },
      signal,
    );
    if (beforeResult?.block) {
      return {
        kind: 'immediate',
        result: {
          toolCallId: toolCall.id,
          name: toolCall.name,
          content: beforeResult.reason ?? 'Tool execution blocked',
          isError: true,
          terminate: beforeResult.terminate,
        },
      };
    }
  }

  return { kind: 'prepared', tool, args };
}

// ── 工具函数 ──

/**
 * 规范化消息为 LLM 格式（ModelProvider 边界）
 *
 * 不变量：进入 chat/stream 的 messages 必须是干净的 LLMMessage[]：
 * - assistant + tool_calls → OpenAI 形状（arguments 字符串化；无 content 则为 null）
 * - tool + toolResults[N] → **N 条**独立 tool 消息（tool_call_id / content）
 * - system / user / multimodal content 原样透传
 *
 * Provider 侧 flatten 仅作防御兼容，主路径不再依赖。
 */
function normalizeMessagesForLlm(messages: import('../core/types.js').Message[]): LLMMessage[] {
  const out: LLMMessage[] = [];

  for (const m of messages) {
    if (m.role === 'tool' && Array.isArray(m.toolResults) && m.toolResults.length > 0) {
      for (const tr of m.toolResults) {
        const content =
          tr.error !== undefined
            ? JSON.stringify({ error: tr.error })
            : typeof tr.result === 'string'
              ? tr.result
              : JSON.stringify(tr.result ?? null);
        out.push({
          role: 'tool',
          tool_call_id: tr.toolCallId,
          name: tr.name,
          content,
        });
      }
      continue;
    }

    if (m.role === 'assistant') {
      const hasToolCalls = Boolean(m.toolCalls && m.toolCalls.length > 0);
      const hasContent = typeof m.content === 'string' && m.content.length > 0;
      // 思考汇总按方言回传（DeepSeek 带 tools 的请求是硬性契约）；是否上线由 Provider 决定
      const reasoning =
        typeof m.metadata?.reasoning === 'string' && m.metadata.reasoning ? m.metadata.reasoning : undefined;
      if (hasToolCalls) {
        out.push({
          role: 'assistant',
          content: hasContent && typeof m.content === 'string' ? m.content : null,
          ...(reasoning ? { reasoning } : {}),
          tool_calls: m.toolCalls!.map((tc) => ({
            id: tc.id,
            type: 'function' as const,
            function: {
              name: tc.name,
              arguments:
                typeof tc.arguments === 'string'
                  ? tc.arguments
                  : JSON.stringify(tc.arguments ?? {}),
            },
          })),
        });
        continue;
      }
      // 空 assistant（无内容、无调用、无思考）不进请求：对模型侧无信息可言，严格
      // 协议端点（anthropic 空文本会拒收）也不收。拦截轮的「空 assistant +
      // engineHint 续跑」正是此形态；对齐 ContextEngine.shouldSkipMessage 的跳过语义。
      const emptyContent =
        (typeof m.content === 'string' && m.content.length === 0) ||
        (Array.isArray(m.content) && m.content.length === 0);
      if (emptyContent && !reasoning) {
        continue;
      }
      out.push({
        role: 'assistant',
        content: m.content as LLMMessage['content'],
        ...(reasoning ? { reasoning } : {}),
      });
      continue;
    }

    // system / user（含多模态 content blocks）
    out.push({
      role: m.role,
      content: m.content as LLMMessage['content'],
    });
  }

  return out;
}

/**
 * 构建工具定义（ModelProvider 格式）——**工具 wire 面的唯一映射**。
 *
 * 摘要请求必须与主会话请求带逐字节相同的 tools（提示缓存前缀：tools → system →
 * messages），否则整段前缀 0 命中。任何需要「与会话请求同形」的调用方（压缩摘要、
 * 请求口径计量）都必须调用本函数，禁止各自手抄字段表——手抄会漂移成两份工具面。
 *
 * @param tools - run 级工具清单（loop 实际发送的那个集合）
 * @returns provider 格式的工具定义（顺序与入参一致）
 */
export function buildToolDefinitions(tools?: AgentTool[]): LLMToolDefinition[] {
  if (!tools) return [];
  return tools.map((tool) => ({
    type: 'function' as const,
    function: {
      name: tool.name,
      description: tool.description,
      parameters: tool.parameters ?? { type: 'object', properties: {} },
    },
  }));
}
