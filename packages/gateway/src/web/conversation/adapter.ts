/**
 * ConversationAdapter
 *
 * 负责将两种数据源映射成 ConversationItem[]：
 *   1. Runtime events   (AgentEventEnvelope 流) → 实时 item 更新
 *   2. Session messages  (MessageRecord[])     → 历史 item 列表
 *
 * 适配器自身保持精简状态（当前 streaming assistant id、tool 索引等），
 * 每次调用返回不可变的 items 快照，由上层 ViewStore 持久化。
 */

import type {
  AgentEventEnvelope,
  MessageRecord,
} from '../sdk/client.js';
import { extractUserMessageText } from '@octopi-agent/engine/harness/context/turn-envelope.js';
import { stripLegacyRichContent } from '@octopi-agent/engine/harness/context/tool-result-body.js';
import type { Message } from '@octopi-agent/core/types.js';
import { isChatReplayHidden } from '@octopi-agent/engine/harness/context/layer-types.js';
import { classifyError, makeDiagnosticId, securityBlockedCopy, modelOutputGatedCopy } from '@octopi-agent/engine/config-admin/error-copy.js';

import type {
  ConversationItem,
  AssistantConversationItem,
  ToolConversationItem,
  SystemConversationItem,
  UserConversationItem,
  StreamingState,
} from './types.js';

/** ConversationAdapter 内部追踪状态快照（session 切换时缓存用） */
export interface AdapterSnapshot {
  currentAssistantId?: string;
  toolIndex: Record<string, string>;
  streamingContent: string;
  streamingReasoning?: string;
  lastTurnEndContent?: string;
  emptyWarnedSessions?: string[];
}

// ──────────────────────────────────────
// Helpers
// ──────────────────────────────────────


/** 从 MessageRecord.content 中提取纯文本 */
function extractText(content: unknown): string {
  if (typeof content === 'string') return content;
  if (Array.isArray(content)) {
    return content
      .filter((b: any) => b?.type === 'text')
      .map((b: any) => String(b.text ?? ''))
      .join('');
  }
  if (content != null) return JSON.stringify(content);
  return '';
}

function asStringArray(value: unknown): string[] {
  if (!Array.isArray(value)) return [];
  return value.filter((v): v is string => typeof v === 'string' && v.length > 0);
}

/**
 * 托管 system prompt / 明显的人格注入 / 引擎载体插槽 / turn 闭标，不作为聊天记录回放。
 * D9：判定委托共享谓词 isChatReplayHidden（engine layer-types），与 observer isHiddenFromChat 同源。
 */
/** 委派结果通知（`<delegation_result …>`）→ 系统卡片文案（不冒充用户气泡） */
function formatDelegationResultText(content: unknown): string {
  const xml = extractText(
    typeof content === 'string'
      ? content
      : Array.isArray(content)
        ? (content as Message['content'])
        : '',
  );
  // 属性只从信封首个标签解析：子产物正文里出现 `id="…"` 不得误当信封属性（评审 F11）
  const envelopeHead = xml.indexOf('>') >= 0 ? xml.slice(0, xml.indexOf('>') + 1) : xml;
  const attr = (name: string): string =>
    new RegExp(`${name}="([^"]*)"`).exec(envelopeHead)?.[1] ?? '';
  const unesc = (s: string): string =>
    s.replace(/&lt;/g, '<').replace(/&gt;/g, '>').replace(/&quot;/g, '"').replace(/&amp;/g, '&');
  const body =
    /<output>([\s\S]*?)<\/output>/.exec(xml)?.[1] ??
    /<error>([\s\S]*?)<\/error>/.exec(xml)?.[1] ??
    '';
  const head =
    `[委派结果] ${attr('id')}` +
    ` · ${attr('status') || 'completed'}` +
    (attr('agent') ? ` · ${attr('agent')}` : '') +
    (attr('task') ? ` · ${unesc(attr('task'))}` : '');
  const excerpt = unesc(body).replace(/\s+/g, ' ').trim().slice(0, 200);
  return excerpt ? `${head}\n${excerpt}` : head;
}

function isHiddenSystemHistory(msg: MessageRecord): boolean {
  return isChatReplayHidden({
    role: msg.role,
    source: (msg.metadata as { source?: string } | undefined)?.source,
    text: extractText(msg.content),
  });
}

/** turn_start 信封：UI 只显示用户原文（与 engine turn-envelope 同源） */
function unwrapTurnStartUserText(content: unknown): string {
  return extractUserMessageText(
    typeof content === 'string' || Array.isArray(content)
      ? (content as never)
      : extractText(content),
  );
}

// ──────────────────────────────────────
// ConversationAdapter
// ──────────────────────────────────────

export class ConversationAdapter {
  private static _idCounter = 0;

  private static makeId(prefix: string): string {
    return `${prefix}_${Date.now()}_${++ConversationAdapter._idCounter}`;
  }

  // ──── 内部追踪状态 ────
  private currentAssistantId: string | undefined;
  private toolIndex: Record<string, string> = {}; // toolCallId → conversationItemId
  private streamingContent = '';
  private streamingReasoning = '';
  /** 最近一次 step.end 写入的 content 指纹；engine.start / 新流式会重置，用于去重重复投递 */
  private lastTurnEndContent: string | undefined;
  /** 已提示过 empty response 的 session（adapter 跨会话复用，不得互吞） */
  private emptyWarnedSessions = new Set<string>();
  /** 本次 run 内创建的 assistant item id（中止时按 run 圈定碎片范围） */
  private runAssistantIds: string[] = [];
  /**
   * 本 adapter 实例（两次 reset 之间）创建的 assistant item id：重放去重只能
   * 针对来自 history/外部基线的 tail 条目，不得吞掉本会话内合法的新一轮同文回复
   */
  private adapterCreatedAssistantIds = new Set<string>();
  /** 本次 run 已收到中止信号（中止对碎片状态有最终解释权） */
  private runAborted = false;

  // ──────────────────────────────────
  // Runtime events → item mutations
  // ──────────────────────────────────

  /**
   * 处理一个 runtime 事件，返回可能被修改的 items 数组以及当前 streaming 状态。
   *
   * 调用方负责传入当前 items 引用；本方法会直接修改它以减少拷贝开销。
   * 返回值中的 `changed` 标志用于调用方决定是否需要触发 UI 更新。
   */
  applyEvent(
    event: AgentEventEnvelope,
    sessionId: string,
    items: ConversationItem[],
  ): { items: ConversationItem[]; changed: boolean; streaming: StreamingState; toolIndex: Record<string, string> } {
    let changed = false;
    // 时间基准取事件的服务端时间戳（与 history 消息时间同源）；缺省才退回本机时钟，
    // 避免 history（服务端时钟）与 live（浏览器时钟）混排时跨时钟比较/显示漂移
    const at = typeof event.timestamp === 'number' && Number.isFinite(event.timestamp)
      ? event.timestamp
      : Date.now();

    switch (event.type) {
      // ── LLM thinking delta（思考过程，不进正文） ──
      case 'llm_thinking_delta': {
        const delta = String(event.data?.delta ?? '');
        if (!delta) break;
        this.streamingReasoning += delta;
        this.lastTurnEndContent = undefined;
        if (!this.currentAssistantId) {
          const item: AssistantConversationItem = {
            id: ConversationAdapter.makeId('ast'),
            role: 'assistant',
            createdAt: at,
            sessionId,
            source: 'runtime',
            status: 'streaming',
            content: '',
            reasoning: this.streamingReasoning,
            toolCalls: [],
          };
          this.currentAssistantId = item.id;
          this.runAssistantIds.push(item.id);
          this.adapterCreatedAssistantIds.add(item.id);
          items = [...items, item];
        } else {
          items = items.map((it) =>
            it.id === this.currentAssistantId && it.role === 'assistant'
              ? { ...it, reasoning: this.streamingReasoning }
              : it,
          );
        }
        changed = true;
        break;
      }

      // ── LLM stream delta ──
      case 'llm_stream_delta': {
        const delta = String(event.data?.delta ?? '');
        if (!delta) break;

        this.streamingContent += delta;
        // 新流式输出开始：清除上一轮 step.end 指纹，避免跨 turn 误去重
        this.lastTurnEndContent = undefined;
        this.emptyWarnedSessions.clear();

        if (!this.currentAssistantId) {
          // 创建一条新的 streaming assistant item
          const item: AssistantConversationItem = {
            id: ConversationAdapter.makeId('ast'),
            role: 'assistant',
            createdAt: at,
            sessionId,
            source: 'runtime',
            status: 'streaming',
            content: this.streamingContent,
            reasoning: this.streamingReasoning || undefined,
            toolCalls: [],
          };
          this.currentAssistantId = item.id;
          this.runAssistantIds.push(item.id);
          this.adapterCreatedAssistantIds.add(item.id);
          items = [...items, item];
        } else {
          // 追加到已有 streaming item
          items = items.map((it) =>
            it.id === this.currentAssistantId && it.role === 'assistant'
              ? { ...it, content: this.streamingContent }
              : it,
          );
        }
        changed = true;
        break;
      }

      // ── Engine start：新 run 边界 ──
      case 'engine.start': {
        this.lastTurnEndContent = undefined;
        this.streamingReasoning = '';
        this.emptyWarnedSessions.clear();
        this.runAborted = false;
        this.runAssistantIds = [];
        break;
      }

      // ── Tool exec start ──
      case 'tool.exec.start': {
        const toolCallId = String(event.data?.toolCallId ?? `tc_${Date.now()}`);

        // 已有同 toolCallId 的条目时不重复创建（历史已含、或事件重放）
        const existing = items.find(
          (it) => it.role === 'tool' && (it as ToolConversationItem).toolCallId === toolCallId,
        );
        if (existing) {
          this.toolIndex[toolCallId] = existing.id;
          break;
        }

        const argsObj = event.data?.args as Record<string, unknown> | undefined;
        const purposeFromArgs =
          argsObj && typeof argsObj.purpose === 'string' ? argsObj.purpose : undefined;
        const toolItem: ToolConversationItem = {
          id: ConversationAdapter.makeId('tool'),
          role: 'tool',
          createdAt: at,
          sessionId,
          source: 'runtime',
          toolName: String(event.data?.toolName ?? 'unknown'),
          toolCallId,
          purpose: purposeFromArgs,
          status: 'running',
          args: event.data?.args,
          expandable: true,
        };
        this.toolIndex[toolCallId] = toolItem.id;

        // 关联到当前 assistant
        if (this.currentAssistantId) {
          items = items.map((it) =>
            it.id === this.currentAssistantId && it.role === 'assistant'
              ? { ...it, toolCalls: [...((it as AssistantConversationItem).toolCalls ?? []), toolCallId] }
              : it,
          );
        }

        items = [...items, toolItem];
        changed = true;
        break;
      }

      // ── Tool exec end ──
      case 'tool.exec.end': {
        const toolCallId = String(event.data?.toolCallId ?? '');
        const isError = Boolean(event.data?.isError ?? event.data?.hasError);
        let itemId = this.toolIndex[toolCallId];
        // Fallback: toolIndex 可能在 session 切换后丢失，按 toolCallId 反查 items
        if (!itemId) {
          const found = items.find(
            (it) => it.role === 'tool' && (it as ToolConversationItem).toolCallId === toolCallId,
          );
          if (found) {
            itemId = found.id;
            this.toolIndex[toolCallId] = itemId;
          }
        }
        if (itemId) {
          const purposeFromEnd =
            typeof event.data?.purpose === 'string' ? event.data.purpose : undefined;
          items = items.map((it) =>
            it.id === itemId && it.role === 'tool'
              ? {
                  ...it,
                  status: isError ? 'error' : 'success',
                  purpose: purposeFromEnd ?? (it as ToolConversationItem).purpose,
                  // 展示投影消毒（v0.123.x 遗留信封防泄漏闸）
                  result: stripLegacyRichContent(event.data?.result),
                  error: isError ? String(event.data?.result ?? 'Tool failed') : undefined,
                  endedAt: event.timestamp ?? Date.now(),
                }
              : it,
          );
          changed = true;
        }
        break;
      }

      // ── 命令结果：只清流式缓冲；正文由合成 step.end 展示，避免双份气泡 ──
      case 'command.result': {
        const data = event.data as { enterLoop?: boolean } | undefined;
        if (data?.enterLoop) break;
        if (this.currentAssistantId || this.streamingContent) {
          this.currentAssistantId = undefined;
          this.streamingContent = '';
          changed = true;
        }
        break;
      }

      // ── Step end ──
      // phase=pre_tools：assistant 消息已定稿但工具未跑完；仍 finalize 文本，
      // 但由 store 用 phase 区分 runStatus（tools vs idle），避免 UI 误判空闲。
      case 'step.end': {
        const raw = event.data?.content;
        // 空串不能用 ?? 回落：runner 常带 content:''，应吃掉 streaming 缓冲
        const content = String((raw != null && raw !== '') ? raw : (this.streamingContent ?? ''));
        const phase = String((event.data as { phase?: string } | undefined)?.phase ?? 'final');
        const hasToolCalls = Boolean((event.data as { hasToolCalls?: boolean } | undefined)?.hasToolCalls);
        // 失败轮（重试中的某次尝试失败）：部分流出不得标成 completed 冒充回复
        const isErrorStep = Boolean((event.data as { error?: boolean } | undefined)?.error);
        /** 尾部（跳过 system 提示）若已是 completed assistant，返回其条目；否则 null */
        const completedAssistantTail = (excludeId?: string): AssistantConversationItem | null => {
          for (let i = items.length - 1; i >= 0; i--) {
            const it = items[i]!;
            if (it.id === excludeId) continue;
            if (it.role === 'system') continue;
            return it.role === 'assistant' && it.status === 'completed'
              ? (it as AssistantConversationItem)
              : null;
          }
          return null;
        };
        /** 该 tail 是否来自 history/外部基线（非本 adapter 本轮创建）且同文 */
        const isReplayedDuplicate = (content: string, excludeId?: string): boolean => {
          if (!content) return false;
          const tail = completedAssistantTail(excludeId);
          return Boolean(
            tail &&
            tail.content === content &&
            !this.adapterCreatedAssistantIds.has(tail.id),
          );
        };
        if (this.currentAssistantId) {
          // 重放幂等：history/快照已含该条已完成 assistant 时，重放流式 delta 会新建
          // 一条 streaming 碎片，这里发现同文外部 tail 即丢弃碎片，不产生重复气泡
          if (isReplayedDuplicate(content, this.currentAssistantId)) {
            items = items.filter((it) => it.id !== this.currentAssistantId);
            this.lastTurnEndContent = content;
            changed = true;
          } else {
            items = items.map((it) =>
              it.id === this.currentAssistantId && it.role === 'assistant'
                ? {
                    ...it,
                    status: (this.runAborted
                      ? 'aborted'
                      : isErrorStep
                        ? 'error'
                        : 'completed') as 'completed' | 'error' | 'aborted',
                    content: content || (it as AssistantConversationItem).content,
                    reasoning:
                      (it as AssistantConversationItem).reasoning || this.streamingReasoning || undefined,
                  }
                : it,
            );
            this.lastTurnEndContent = content || undefined;
            changed = true;
          }
        } else if (content && !isErrorStep) {
          // 非流式 / 无 streaming item：按 run 内 content 指纹去重（事件重放 / 双通道投递）
          // engine.start / llm_stream_delta 会重置指纹，不会误吞跨 turn 的同文回复
          if (content !== this.lastTurnEndContent && !isReplayedDuplicate(content)) {
            const item: AssistantConversationItem = {
              id: ConversationAdapter.makeId('ast'),
              role: 'assistant',
              createdAt: at,
              sessionId,
              source: 'runtime',
              status: 'completed',
              content,
              reasoning: this.streamingReasoning || undefined,
            };
            items = [...items, item];
            this.runAssistantIds.push(item.id);
            this.adapterCreatedAssistantIds.add(item.id);
            this.lastTurnEndContent = content;
            changed = true;
          }
        } else if (
          !isErrorStep &&
          phase === 'final' &&
          !hasToolCalls &&
          !this.emptyWarnedSessions.has(sessionId)
        ) {
          // 最终轮无正文且无工具调用：模型空响应，必须对用户可见（与 TUI 对齐）
          const notice: SystemConversationItem = {
            id: ConversationAdapter.makeId('sys'),
            role: 'system',
            createdAt: at,
            sessionId,
            source: 'runtime',
            kind: 'warning',
            message: '模型未返回内容（empty response）',
          };
          items = [...items, notice];
          this.emptyWarnedSessions.add(sessionId);
          changed = true;
        }
        const hadStreaming = this.currentAssistantId !== undefined || this.streamingContent !== '';
        this.currentAssistantId = undefined;
        this.streamingContent = '';
        this.streamingReasoning = '';
        if (hadStreaming) changed = true;
        break;
      }

      // ── Stream fallback：流失败/空流 → 同步 chat ──
      case 'stream.fallback_to_sync': {
        const reason = String((event.data as { reason?: string } | undefined)?.reason ?? 'stream_error');
        // 两种成因措辞分开：empty_stream 是「流正常结束但无正文」，不是中断——
        // 混用「中断」会把排查引向传输层（误导过一次，勿合并回来）
        const detail = reason === 'empty_stream'
          ? '流式响应未包含正文，已切换为同步获取'
          : `流式响应中断，已切换为同步获取（${reason}）`;
        const notice: SystemConversationItem = {
          id: ConversationAdapter.makeId('sys'),
          role: 'system',
          createdAt: at,
          sessionId,
          source: 'runtime',
          kind: 'warning',
          message: detail,
        };
        items = [...items, notice];
        changed = true;
        break;
      }

      // ── 引擎主动终止：必须当场可见 ──
      // 只广播事件不落提示条时，用户看到的就是「跑着跑着突然没了」。
      case 'run_guard.stopped': {
        const d = event.data as { reason?: string; userMessage?: string } | undefined;
        const notice: SystemConversationItem = {
          id: ConversationAdapter.makeId('sys'),
          role: 'system',
          createdAt: at,
          sessionId,
          source: 'runtime',
          kind: 'warning',
          message:
            d?.userMessage ??
            `引擎监督器判定停止：${d?.reason ?? '未知原因'}。可继续对话，让 agent 从当前状态接着做。`,
        };
        items = [...items, notice];
        changed = true;
        break;
      }

      // ── inbox 注入：委派结果实时卡片（人话由发送端乐观注入，不重复渲染）──
      case 'session.inbox.appended': {
        const msgs =
          (event.data as { messages?: Array<{ role?: string; content?: unknown; metadata?: { delegationId?: unknown } }> } | undefined)
            ?.messages ?? [];
        const notices: SystemConversationItem[] = msgs
          .filter((m) => m.metadata?.delegationId)
          .map((m) => ({
            id: `sys-delegation-${String((m.metadata as { delegationId?: unknown } | undefined)?.delegationId ?? ConversationAdapter.makeId('sys'))}`,
            role: 'system' as const,
            createdAt: at,
            sessionId,
            source: 'runtime' as const,
            kind: 'info' as const,
            message: formatDelegationResultText(m.content),
          }));
        if (notices.length) {
          items = [...items, ...notices];
          changed = true;
        }
        break;
      }

      // ── Engine end / interrupted / aborted ──
      case 'engine.end':
      case 'interrupted':
      case 'aborted': {
        // 中止语义：用户主动停止不是错误。step.end(error) 可能先到（碎片被标 error），
        // 中止信号后到时翻成 aborted——中止对本轮碎片有最终解释权；已完成轮不动。
        const isAbort =
          event.type === 'aborted' ||
          (event.type === 'engine.end' &&
            String((event.data as { reason?: unknown } | undefined)?.reason ?? '') === 'aborted');
        const firstAbortSignal = isAbort && !this.runAborted;
        if (isAbort) {
          this.runAborted = true;
          items = items.map((it) =>
            it.role === 'assistant' &&
            this.runAssistantIds.includes(it.id) &&
            (it.status === 'streaming' || it.status === 'error')
              ? { ...it, status: 'aborted' as const }
              : it,
          );
        } else if (this.currentAssistantId) {
          // 非中止收尾：未完成的 streaming assistant 按 completed 落定
          items = items.map((it) =>
            it.id === this.currentAssistantId && it.role === 'assistant'
              ? { ...it, status: 'completed' as const }
              : it,
          );
        }
        this.currentAssistantId = undefined;

        if (firstAbortSignal) {
          const notice: SystemConversationItem = {
            id: ConversationAdapter.makeId('sys'),
            role: 'system',
            createdAt: at,
            sessionId,
            source: 'runtime',
            kind: 'aborted',
            message: '已中止',
          };
          items = [...items, notice];
        }

        this.streamingContent = '';
        changed = true;
        break;
      }

      // ── Error events ──
      case 'model.call.error':
      case 'engine.error': {
        const error = String(event.data?.error ?? 'Unknown error');
        // 人话化在写入侧（MINOR-6）：system 消息不甩 raw；raw 保在 assistant item.error 悬停。
        // model.call.error 是模型服务错误（provider 域）；engine.error 是 Run 终态通用
        // 通道（含非模型服务错误），走 app 口径避免一律「模型服务出错了」误报（评审 M7）
        const domain = event.type === 'engine.error' ? 'app' : 'provider';
        const classified = classifyError(error, domain);
        // support 档文案承诺「复制诊断 ID」——消息里必须兑现（评审 M5）；
        // 写入侧发号 + 落日志（OP-WEB-6）：ID 只发一次、进日志，渲染层提取展示
        const diagId = classified.level === 'support' ? makeDiagnosticId() : '';
        const diag = diagId ? ` 诊断 ID：${diagId}` : '';
        if (diagId) {
          console.error(`[Web] conversation error diag=${diagId} session=${sessionId} ${error.slice(0, 200)}`);
        }
        if (this.currentAssistantId) {
          items = items.map((it) =>
            it.id === this.currentAssistantId && it.role === 'assistant'
              ? // 诊断 ID 随错误文本走（error-classify 由此提取展示）：错误卡与
                // system notice、网关日志三方同 ID 可对账（OP-WEB-6）
                { ...it, status: 'error' as const, error: diagId ? `${error} 诊断 ID：${diagId}` : error }
              : it,
          );
        }
        const notice: SystemConversationItem = {
          id: ConversationAdapter.makeId('sys'),
          role: 'system',
          createdAt: at,
          sessionId,
          source: 'runtime',
          kind: 'error',
          message: `${classified.copy.title}——${classified.copy.detail}${diag}`,
        };
        items = [...items, notice];
        this.currentAssistantId = undefined;
        this.streamingContent = '';
        changed = true;
        break;
      }

      // ── 历史/合成事件（当前 src 生产路径不 emit；回放、测试与插件可注入） ──
      // security.blocked / context.truncated / *_retry 等仍由 adapter 消化，
      // 避免未知事件打断会话渲染。新生产事件请优先挂到 AgentEventMap。

      // ── Security blocked ──
      case 'security.blocked':
      case 'security.behavior_blocked': {
        const reason = String(event.data?.reason ?? 'blocked');
        // 审计语不直接给用户：人话在前，reason 附注保留可诊断性
        const blockedCopy = securityBlockedCopy(reason);
        const notice: SystemConversationItem = {
          id: ConversationAdapter.makeId('sys'),
          role: 'system',
          createdAt: at,
          sessionId,
          source: 'runtime',
          kind: 'blocked',
          message: `${blockedCopy.title}（${reason}）`,
        };
        items = [...items, notice];
        changed = true;
        break;
      }

      // ── Model output gated（模型输出出口闸处置；轻提示，非停止闸门）──
      // 不复用 blocked 的终止逻辑：gated 不置 run 终态，TUI/store 的处理态由
      // engine.end 等终态事件收口（security.model_output.gated 仅处置事实）。
      case 'security.model_output.gated': {
        const action = String(event.data?.action ?? 'pass');
        const types = Array.isArray(event.data?.types)
          ? (event.data!.types as unknown[]).map(String)
          : [];
        const strike = typeof event.data?.strike === 'number' ? event.data.strike : undefined;
        const strikeLimit =
          typeof event.data?.strikeLimit === 'number' ? event.data.strikeLimit : undefined;
        const terminal = event.data?.terminal === true;
        const gatedCopy = modelOutputGatedCopy(action, types, { strike, strikeLimit, terminal });
        const notice: SystemConversationItem = {
          id: ConversationAdapter.makeId('sys'),
          role: 'system',
          createdAt: at,
          sessionId,
          source: 'runtime',
          kind: action === 'block' ? (terminal ? 'error' : 'blocked') : 'warning',
          message: terminal ? gatedCopy.title : `${gatedCopy.title}：${gatedCopy.detail}`,
        };
        items = [...items, notice];
        changed = true;
        break;
      }

      // ── Context truncated ──
      case 'context.truncated': {
        const from = Number(event.data?.from ?? 0);
        const to = Number(event.data?.to ?? 0);
        const notice: SystemConversationItem = {
          id: ConversationAdapter.makeId('sys'),
          role: 'system',
          createdAt: at,
          sessionId,
          source: 'runtime',
          kind: 'truncated',
          message: `上下文已截断（${from} → ${to}）`,
        };
        items = [...items, notice];
        changed = true;
        break;
      }

      // ── Context compact（缓存重建不入会话流，避免刷屏；进行中靠状态栏） ──
      case 'context.compact.end': {
        const d = event.data as {
          tokensBefore?: number;
          tokensAfter?: number;
          cached?: boolean;
          cancelled?: boolean;
          reason?: string;
          durationMs?: number;
        } | undefined;
        // cached=复用重建（非压缩）；cancelled=中止收尾（零写入）——都不是「compacted」
        if (d?.cached || d?.cancelled) break;
        const before = typeof d?.tokensBefore === 'number' ? d.tokensBefore : undefined;
        const after = typeof d?.tokensAfter === 'number' ? d.tokensAfter : undefined;
        const parts: string[] = [];
        if (before !== undefined && after !== undefined) {
          parts.push(`${before} → ${after} tokens`);
        }
        if (typeof d?.durationMs === 'number' && d.durationMs > 0) {
          parts.push(`${d.durationMs}ms`);
        }
        const notice: SystemConversationItem = {
          id: ConversationAdapter.makeId('sys'),
          role: 'system',
          createdAt: at,
          sessionId,
          source: 'runtime',
          kind: 'truncated',
          message: parts.length
            ? `上下文已压缩（${parts.join(', ')}）`
            : '上下文已压缩',
        };
        items = [...items, notice];
        changed = true;
        break;
      }
      case 'context.compact.error': {
        const error = String(event.data?.error ?? '上下文压缩失败');
        const notice: SystemConversationItem = {
          id: ConversationAdapter.makeId('sys'),
          role: 'system',
          createdAt: at,
          sessionId,
          source: 'runtime',
          kind: 'warning',
          message: `上下文压缩失败，已回退为截断：${error}`,
        };
        items = [...items, notice];
        changed = true;
        break;
      }

      // ── Retry ──
      case 'empty_response_retry':
      case 'planning_only_retry': {
        const label = event.type === 'empty_response_retry' ? '模型未返回内容，正在重试' : '模型只返回了计划，正在重试';
        const notice: SystemConversationItem = {
          id: ConversationAdapter.makeId('sys'),
          role: 'system',
          createdAt: at,
          sessionId,
          source: 'runtime',
          kind: 'retry',
          message: label,
        };
        items = [...items, notice];
        changed = true;
        break;
      }

      // ── Budget exceeded ──
      case 'budget.exceeded': {
        const d = event.data as
          | { status?: string; userMessage?: string; metric?: string }
          | undefined;
        const status = String(d?.status ?? 'exceeded');
        const notice: SystemConversationItem = {
          id: ConversationAdapter.makeId('sys'),
          role: 'system',
          createdAt: at,
          sessionId,
          source: 'runtime',
          kind: 'warning',
          // 引擎给出了用户可读原因就照用；否则退回 Budget <status>
          message:
            d?.userMessage ??
            `预算超限（${status}${d?.metric ? `，${d.metric}` : ''}）。可继续对话，让 agent 从当前状态接着做。`,
        };
        items = [...items, notice];
        changed = true;
        break;
      }

      // ── Client Tool 能力面增减（不承载正文/字幕/采样）──
      case 'client_tools.changed': {
        const data = (event.data ?? {}) as {
          toolNames?: unknown;
          addedNames?: unknown;
          removedNames?: unknown;
        };
        const toolNames = asStringArray(data.toolNames);
        const added = asStringArray(data.addedNames);
        const removed = asStringArray(data.removedNames);
        const delta = [
          ...added.map((n) => `+${n}`),
          ...removed.map((n) => `−${n}`),
        ].join(' ');
        const message =
          delta.length > 0
            ? `工具面更新：${delta}`
            : `工具面更新：${toolNames.length > 0 ? toolNames.join(', ') : '（空）'}`;
        const notice: SystemConversationItem = {
          id: ConversationAdapter.makeId('sys'),
          role: 'system',
          createdAt: at,
          sessionId,
          source: 'runtime',
          kind: 'tools_changed',
          message,
        };
        items = [...items, notice];
        changed = true;
        break;
      }

      default:
        break;
    }

    return {
      items,
      changed,
      streaming: {
        active: !!this.currentAssistantId,
        content: this.streamingContent,
        assistantItemId: this.currentAssistantId,
      },
      toolIndex: { ...this.toolIndex },
    };
  }

  // ──────────────────────────────────
  // User message injection
  // ──────────────────────────────────

  /**
   * 当用户发送消息时，注入一条 UserConversationItem。
   */
  injectUserMessage(
    content: string,
    sessionId: string,
    items: ConversationItem[],
  ): ConversationItem[] {
    const item: UserConversationItem = {
      id: ConversationAdapter.makeId('usr'),
      role: 'user',
      createdAt: Date.now(),
      sessionId,
      source: 'runtime',
      content,
    };
    return [...items, item];
  }

  // ──────────────────────────────────
  // History messages → items
  // ──────────────────────────────────

  /**
   * 将 Session Messages API 返回的 MessageRecord[] 转换为 ConversationItem[]。
   *
   * 这是 `openSession()` 之后构建历史视图的入口。
   * 返回的 items source 统一为 'history'。
   */
  static buildHistoryItems(
    messages: MessageRecord[],
    sessionId: string,
  ): ConversationItem[] {
    const items: ConversationItem[] = [];
    /** toolCallId → purpose（assistant.toolCalls.arguments 先登记，tool 结果回填） */
    const purposeByCallId = new Map<string, string>();

    for (const msg of messages) {
      const ts = msg.timestamp ?? Date.now();

      // Loop 会把 systemPrompt unshift 进 messages；历史回放必须跳过
      if (isHiddenSystemHistory(msg)) {
        continue;
      }

      switch (msg.role) {
        case 'user': {
          const source = (msg.metadata as { source?: string; delegationId?: unknown } | undefined)?.source;
          const delegationId = (msg.metadata as { delegationId?: unknown } | undefined)?.delegationId;
          // 委派结果：异步工具结果信封（delegationId 入 metadata），系统卡片，不冒充用户气泡
          if (delegationId) {
            items.push({
              id: `sys-delegation-${String(delegationId)}`,
              role: 'system',
              createdAt: ts,
              sessionId,
              source: 'history',
              kind: 'info',
              message: formatDelegationResultText(msg.content),
            });
            break;
          }
          // D8 拍板（b）：机器生成的压缩摘要 / 引擎提示不是用户发言——
          // 渲染为系统提示条（保留可见性），不再冒充用户气泡。
          // runStopped：引擎主动终止 turn 的唯一可见凭证，必须渲染（warning 态）。
          if (source === 'contextSummary' || source === 'engineHint' || source === 'runStopped') {
            const text = unwrapTurnStartUserText(msg.content);
            const item: SystemConversationItem = {
              id: ConversationAdapter.makeId('sys'),
              role: 'system',
              createdAt: ts,
              sessionId,
              source: 'history',
              kind: source === 'runStopped' ? 'warning' : 'info',
              message:
                source === 'contextSummary'
                  ? `[上下文摘要] ${text}`
                  : source === 'runStopped'
                    ? text
                    : `[引擎提示] ${text}`,
            };
            items.push(item);
            break;
          }
          const item: UserConversationItem = {
            id: ConversationAdapter.makeId('usr'),
            role: 'user',
            createdAt: ts,
            sessionId,
            source: 'history',
            sourceIndex: (msg as { index?: number }).index,
            content: unwrapTurnStartUserText(msg.content),
          };
          items.push(item);
          break;
        }
        case 'assistant': {
          const meta = msg.metadata as { reasoning?: unknown } | undefined;
          const rawCalls = (msg as { toolCalls?: Array<{ id?: string; arguments?: unknown }> }).toolCalls;
          if (Array.isArray(rawCalls)) {
            for (const tc of rawCalls) {
              const p = extractPurposeFromArgs(tc?.arguments);
              if (tc?.id && p) purposeByCallId.set(String(tc.id), p);
            }
          }
          const item: AssistantConversationItem = {
            id: ConversationAdapter.makeId('ast'),
            role: 'assistant',
            createdAt: ts,
            sessionId,
            source: 'history',
            status: 'completed',
            content: extractText(msg.content),
            reasoning: typeof meta?.reasoning === 'string' && meta.reasoning ? meta.reasoning : undefined,
            // 如果 MessageRecord 携带 toolCalls 元数据，提取 id 列表
            toolCalls: extractToolCallIds(msg),
          };
          items.push(item);
          break;
        }
        case 'tool': {
          // Gateway 存储的 tool 消息包含 toolResults 数组
          const toolResults = extractToolResults(msg);
          if (toolResults.length > 0) {
            for (const tr of toolResults) {
              items.push({
                id: ConversationAdapter.makeId('tool'),
                role: 'tool',
                createdAt: ts,
                sessionId,
                source: 'history',
                toolName: tr.name ?? 'unknown',
                purpose: tr.purpose ?? purposeByCallId.get(tr.toolCallId ?? ''),
                toolCallId: tr.toolCallId ?? `tc_${ts}`,
                status: tr.isError ? 'error' : 'success',
                // 展示投影消毒（v0.123.x 遗留信封防泄漏闸）
                result: stripLegacyRichContent(tr.result),
                error: tr.isError ? String(tr.result ?? tr.error ?? 'Tool failed') : undefined,
                expandable: true,
              });
            }
          } else {
            // fallback: 从 metadata/source 提取
            const callId = extractToolCallId(msg);
            items.push({
              id: ConversationAdapter.makeId('tool'),
              role: 'tool',
              createdAt: ts,
              sessionId,
              source: 'history',
              toolName: extractToolName(msg),
              purpose: purposeByCallId.get(callId),
              toolCallId: callId,
              status: extractIsError(msg) ? 'error' : 'success',
              result: msg.content,
              expandable: true,
            });
          }
          break;
        }
        case 'system': {
          const item: SystemConversationItem = {
            id: ConversationAdapter.makeId('sys'),
            role: 'system',
            createdAt: ts,
            sessionId,
            source: 'history',
            kind: 'info',
            message: extractText(msg.content),
          };
          items.push(item);
          break;
        }
        default: {
          // 未知 role → 降级为 system info
          const item: SystemConversationItem = {
            id: ConversationAdapter.makeId('sys'),
            role: 'system',
            createdAt: ts,
            sessionId,
            source: 'history',
            kind: 'info',
            message: `[${msg.role}] ${extractText(msg.content)}`,
          };
          items.push(item);
          break;
        }
      }
    }

    return items;
  }

  // ──────────────────────────────────
  // Session switch state persistence
  // ──────────────────────────────────

  /** 导出内部追踪状态，用于 session 切换时缓存。 */
  getState(): AdapterSnapshot {
    return {
      currentAssistantId: this.currentAssistantId,
      toolIndex: { ...this.toolIndex },
      streamingContent: this.streamingContent,
      streamingReasoning: this.streamingReasoning,
      lastTurnEndContent: this.lastTurnEndContent,
      emptyWarnedSessions: [...this.emptyWarnedSessions],
    };
  }

  /** 恢复此前导出的内部状态（session 切回时调用）。 */
  restoreState(state: AdapterSnapshot): void {
    this.currentAssistantId = state.currentAssistantId;
    this.toolIndex = { ...state.toolIndex };
    this.streamingContent = state.streamingContent ?? '';
    this.streamingReasoning = state.streamingReasoning ?? '';
    this.lastTurnEndContent = state.lastTurnEndContent;
    this.emptyWarnedSessions = new Set(state.emptyWarnedSessions ?? []);
  }

  /**
   * 当切换 session 时重置内部状态。
   */
  reset(): void {
    this.currentAssistantId = undefined;
    this.toolIndex = {};
    this.streamingContent = '';
    this.streamingReasoning = '';
    this.lastTurnEndContent = undefined;
    this.adapterCreatedAssistantIds.clear();
    this.runAssistantIds = [];
    this.runAborted = false;
  }
}

// ──────────────────────────────────────
// MessageRecord metadata extractors
// ──────────────────────────────────────

function extractToolCallIds(msg: MessageRecord): string[] | undefined {
  // 优先从 Message.toolCalls 直接读取（Gateway 存储格式）
  const directCalls = (msg as any).toolCalls as Array<{ id?: string }> | undefined;
  if (Array.isArray(directCalls) && directCalls.length > 0) {
    return directCalls.map((c) => String(c.id ?? '')).filter(Boolean);
  }
  // fallback: 从 metadata/source 读取
  const meta = msg.metadata as Record<string, unknown> | undefined;
  const source = msg.source as Record<string, unknown> | undefined;
  const calls = (meta?.toolCalls ?? source?.toolCalls) as Array<{ id?: string }> | undefined;
  if (!Array.isArray(calls) || calls.length === 0) return undefined;
  return calls.map((c) => String(c.id ?? '')).filter(Boolean);
}

function extractToolResults(msg: MessageRecord): Array<{
  toolCallId: string;
  name: string;
  result: unknown;
  error?: string;
  isError: boolean;
  purpose?: string;
}> {
  // Gateway 存储的 tool 消息直接包含 toolResults 数组
  const results = (msg as any).toolResults as Array<{
    toolCallId?: string;
    name?: string;
    result?: unknown;
    error?: string;
    isError?: boolean;
    purpose?: string;
  }> | undefined;
  if (Array.isArray(results) && results.length > 0) {
    return results.map(r => ({
      toolCallId: String(r.toolCallId ?? ''),
      name: String(r.name ?? 'unknown'),
      result: r.result,
      error: r.error,
      isError: Boolean(r.isError),
      purpose: typeof r.purpose === 'string' && r.purpose.trim() ? r.purpose.trim() : undefined,
    }));
  }
  return [];
}

function extractPurposeFromArgs(args: unknown): string | undefined {
  const a = args as Record<string, unknown> | undefined;
  return a && typeof a.purpose === 'string' && a.purpose.trim() ? a.purpose.trim() : undefined;
}

function extractToolName(msg: MessageRecord): string {
  const meta = msg.metadata as Record<string, unknown> | undefined;
  const source = msg.source as Record<string, unknown> | undefined;
  const name = String(meta?.toolName ?? source?.toolName ?? '');
  if (!name) console.warn('[ConversationAdapter] toolName not found in metadata/source, falling back to "unknown"');
  return name || 'unknown';
}

function extractToolCallId(msg: MessageRecord): string {
  const meta = msg.metadata as Record<string, unknown> | undefined;
  const source = msg.source as Record<string, unknown> | undefined;
  return String(meta?.toolCallId ?? source?.toolCallId ?? `tc_${msg.timestamp}`);
}

function extractIsError(msg: MessageRecord): boolean {
  const meta = msg.metadata as Record<string, unknown> | undefined;
  const source = msg.source as Record<string, unknown> | undefined;
  return Boolean(meta?.isError ?? source?.isError);
}
