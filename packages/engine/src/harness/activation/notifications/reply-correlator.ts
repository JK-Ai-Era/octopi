/**
 * ReplyCorrelator — 回复关联器（arch/outbound-messaging.md §2 两级匹配）
 *
 * 输入：入站消息的 replyTo 锚点（ChannelReplyTo）+ 回复上下文（渠道实例/会话/时间），
 * 对照出站记录（OutboundLog，messageRef 回锚面）做确定性递减的两级匹配：
 *
 *  1. `message-id`：replyTo.messageId 直连 providerMessageId（跨会话也认——
 *     引用是用户显式意图，arch §3 L1；不受时间窗限制，id 唯一性即确定性）；
 *  2. `quoted-text`：replyTo.quotedText 匹配同会话出站内容（包含匹配，容忍
 *     部分引用），时间窗内最近一条优先；并列（同一时刻多条）不猜 = unlinked；
 *  3. `conversation-window`：同会话 + 时间窗内最近一条出站兜底——**仅无任何
 *     锚点**的回复走此路；
 *  4. `unlinked`：显式锚点失配/歧义，或无锚点且兜底不中——如实无锚点，交给
 *     收件箱可见（arch §7：宁可 unlinked 可见，不做启发式错路由）。
 *
 * 纪律：
 * - 显式锚点失配**绝不**落会话时间窗兜底（review H1：显式引用是确定性意图，
 *   猜最近一条 = 启发式错路由）；
 * - 只认 status='sent' 的记录（failed 用户从未看到，不可能被引用/回复）；
 * - 时间窗匹配要求 ctx.at 与 sentAt 同时钟（gateway 本地时刻，不传 provider
 *   时间戳——跨时钟比较会误踢，review M1）；
 * - 本模块纯函数、无 I/O——调用方自取 OutboundLog.list() 传入。
 */

import type { OutboundLogEntry } from './outbound-log.js';

/** 回复锚点（与 SPI ChannelReplyTo 同形；独立声明保持通知层零插件依赖） */
export interface ReplyToHint {
  messageId?: string;
  quotedText?: string;
}

/** 回复到达上下文 */
export interface ReplyCorrelationContext {
  /** 渠道实例名（与 OutboundLogEntry.channel 同源） */
  channel: string;
  /** 回复来自的会话（与 OutboundLogEntry.conversationId 同源） */
  conversationId: string;
  /** 回复到达时间（epoch ms）。**须与 OutboundLogEntry.sentAt 同时钟**
   *（gateway 本地处理时刻）——不要传 provider 时间戳（跨时钟比较会误踢） */
  at: number;
}

/**
 * 匹配方法（确定性递减）：message-id > quoted-text > conversation-window；
 * unlinked = 无锚点命中（如实，不猜）。
 */
export type ReplyCorrelationMethod = 'message-id' | 'quoted-text' | 'conversation-window' | 'unlinked';

export interface ReplyCorrelation {
  method: ReplyCorrelationMethod;
  /** 命中的出站 messageRef（unlinked 时无） */
  ref?: string;
  /** 命中的出站记录（unlinked 时无） */
  entry?: OutboundLogEntry;
}

/**
 * 回复时间窗默认 24 小时——与 weixin 渠道「用户最后一条消息后 24h 可回复」
 * 的会话生命周期对齐；部署可经 opts.windowMs 覆盖。
 */
export const DEFAULT_REPLY_WINDOW_MS = 24 * 60 * 60 * 1000;

export interface CorrelateOptions {
  /** 时间窗覆盖（默认 {@link DEFAULT_REPLY_WINDOW_MS}） */
  windowMs?: number;
}

/**
 * 两级匹配一条回复到出站记录（arch/outbound-messaging.md §2）。
 *
 * 语义（review H1 钉正）：**显式锚点存在时只在锚点内匹配**——失配/歧义如实
 * `unlinked`，绝不落会话时间窗兜底（显式引用是确定性意图，猜最近一条 =
 * 启发式错路由，spec §7 红线）。时间窗兜底仅对**无任何锚点**的回复生效。
 *
 * @param ctx - 回复到达上下文（渠道/会话/时间）
 * @param hint - 回复锚点（无锚点 = 直接走会话时间窗兜底）
 * @param entries - 出站记录（调用方自 OutboundLog.list() 取；新→旧均可，内部自排序）
 * @param opts - 可选时间窗覆盖
 * @returns 关联结果（含 method 留痕；unlinked 时无 ref/entry）
 */
export function correlateReply(
  ctx: ReplyCorrelationContext,
  hint: ReplyToHint | undefined,
  entries: OutboundLogEntry[],
  opts?: CorrelateOptions,
): ReplyCorrelation {
  const windowMs = opts?.windowMs ?? DEFAULT_REPLY_WINDOW_MS;
  if (!Number.isFinite(windowMs) || windowMs < 0) {
    throw new Error(`invalid_window_ms: ${String(windowMs)}`);
  }
  const hasAnchor = (hint?.messageId?.trim() ?? '') !== '' || (hint?.quotedText?.trim() ?? '') !== '';
  // 时间窗可达集（text/窗口匹配用）。**id 直连不受此限**——id 唯一性即确定性，
  // 窗口只约束弱匹配；`sentAt <= at` 的因果约束要求 ctx.at 与 sentAt 同时钟
  //（gateway 本地时刻），不要传 provider 时间戳（跨时钟比较会误踢，review M1）
  const reachable = entries.filter(
    (e) =>
      e.status === 'sent' &&
      e.sentAt <= ctx.at &&
      ctx.at - e.sentAt <= windowMs,
  );

  // L1a：messageId 直连 providerMessageId（provider id 以渠道实例为命名域；
  // 不约束 conversationId——跨会话引用是用户显式意图；不受时间窗限制）。
  // 多命中取最近一条；并列 = id 碰撞歧义，终止 unlinked 不猜。
  const id = normalizeMessageId(hint?.messageId);
  if (id !== undefined && id !== '') {
    const hits = entries.filter(
      (e) => e.status === 'sent' && e.channel === ctx.channel && normalizeMessageId(e.providerMessageId) === id,
    );
    const best = mostRecentUnique(hits);
    if (best) return { method: 'message-id', ref: best.ref, entry: best };
    if (hits.length > 0) return { method: 'unlinked' }; // 并列歧义：终止不猜
  }

  // L1b：quotedText 内容包含匹配（容忍部分引用），同会话 + 时间窗内最近一条
  // 优先（arch §8 give-up）；并列/零命中均终止 unlinked——显式锚点失配不落兜底
  //（review H1：失配即关联失败，宁可 unlinked 可见，不启发式错路由）
  const quoted = hint?.quotedText?.trim();
  if (quoted !== undefined && quoted !== '') {
    const needle = normalizeWhitespace(quoted);
    const hits = reachable.filter(
      (e) =>
        e.channel === ctx.channel &&
        e.conversationId === ctx.conversationId &&
        normalizeWhitespace(e.content).includes(needle),
    );
    const best = mostRecentUnique(hits);
    if (best) return { method: 'quoted-text', ref: best.ref, entry: best };
    return { method: 'unlinked' }; // 并列歧义或失配：终止不猜
  }

  // L2：仅无任何锚点的回复走同会话 + 时间窗最近一条兜底；并列不猜。
  if (hasAnchor) return { method: 'unlinked' }; // 显式 id 锚点失配（无 quotedText）：终止不猜
  const windowHits = reachable.filter(
    (e) => e.channel === ctx.channel && e.conversationId === ctx.conversationId,
  );
  const best = mostRecentUnique(windowHits);
  if (best) return { method: 'conversation-window', ref: best.ref, entry: best };
  return { method: 'unlinked' };
}

/**
 * 取时间上最近的一条；若最近时刻并列多条（歧义）返回 undefined——不猜。
 *
 * @param hits - 候选记录（任意顺序）
 * @returns 唯一最近记录；空集或并列时 undefined
 */
function mostRecentUnique(hits: OutboundLogEntry[]): OutboundLogEntry | undefined {
  if (hits.length === 0) return undefined;
  let best = hits[0]!;
  let tied = false;
  for (const e of hits.slice(1)) {
    if (e.sentAt > best.sentAt) {
      best = e;
      tied = false;
    } else if (e.sentAt === best.sentAt && e.ref !== best.ref) {
      tied = true;
    }
  }
  return tied ? undefined : best;
}

/** 空白归一（引用文本与出站内容的比对面对空白差异不敏感） */
function normalizeWhitespace(text: string): string {
  return text.replace(/\s+/g, ' ').trim();
}

/**
 * Message-ID 归一（比较点单源）：RFC 5322 的尖括号是头语法不是 id 本体
 * （mailparser 的 messageId/inReplyTo 带括号、nodemailer 回执带括号、weixin/feishu
 * 无括号）——剥掉外层 `<>` 再比，任何 adapter 形态都能同域。
 * 仅剥**单个 id 的严格包裹**（`<a@b>`）；多值/嵌套括号形态（`<a> <b>`）不剥——
 * 如实保留原样参与比较（不会畸形匹配，review L2）。
 *
 * @param value - 原始 id（任意形态；undefined 原样透传）
 * @returns 剥括号后的 id
 */
function normalizeMessageId(value: string | undefined): string | undefined {
  return value?.trim().replace(/^<([^<>]+)>$/, '$1');
}
