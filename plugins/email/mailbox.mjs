/**
 * IMAP mailbox operations (P2 step B, arch/email.md §4/§9).
 *
 * Tool-call cadence is occasional, so every operation opens a short-lived
 * connection (connect → work → logout): no idle lifecycle to mismanage. The
 * long-lived IMAP IDLE connection for inbound push lands with P3
 * (arch/connections.md) and is deliberately not modelled here.
 *
 * Read paths use BODY.PEEK (imapflow fetch semantics — verified in dist):
 * email_read never flips \Seen; read-state changes only via modifyMessages.
 * Charset (GBK/163, GB2312/QQ) is decoded by mailparser from raw source
 * buffers (verified against live byte streams).
 */

import { simpleParser } from 'mailparser';
import { defaultImapConnect } from './imap.mjs';

/** 正文回传默认字符上限（可由工具参数覆盖；防巨型邮件灌爆上下文） */
export const DEFAULT_MAX_TEXT_CHARS = 50_000;

/**
 * 单次操作的短生命周期连接：connect → fn → logout。
 *
 * @template T
 * @param {Record<string, unknown>} imapOptions - buildImapOptions 的输出
 * @param {(client: import('./imap.d.mts').ImapClientLike) => Promise<T>} fn - 邮箱操作
 * @param {import('./imap.d.mts').ImapConnect} [connect] - 连接工厂（测试注入）
 * @returns {Promise<T>} 操作结果
 */
export async function withMailbox(imapOptions, fn, connect = defaultImapConnect) {
  const client = connect(imapOptions);
  try {
    await client.connect();
    return await fn(client);
  } finally {
    try {
      await client.logout();
    } catch {
      // 清理尽力而为（对称 probeImap）：connect 失败时 logout 可能抛"未连接"；
      // 操作结果已在此前确立，logout 失败不改写它——吞掉且无信息丢失
    }
  }
}

/**
 * @param {Array<{ name?: string | null, address?: string | null }> | undefined} list - imapflow 信封地址
 * @returns {Array<{ name: string, address: string }>} 归一化地址
 */
function serializeAddresses(list) {
  return (list ?? []).map((entry) => ({
    name: entry?.name ?? '',
    address: entry?.address ?? '',
  }));
}

/**
 * @param {import('./mailbox.d.mts').FetchMessageLike} msg - imapflow fetch 结果
 * @returns {import('./mailbox.d.mts').EnvelopeSummary} 信封摘要
 */
function serializeEnvelope(msg) {
  const envelope = msg.envelope ?? {};
  return {
    uid: msg.uid,
    date: envelope.date instanceof Date ? envelope.date.toISOString() : String(envelope.date ?? ''),
    from: serializeAddresses(envelope.from),
    to: serializeAddresses(envelope.to),
    subject: envelope.subject ?? '',
    seen: (msg.flags ?? new Set()).has('\\Seen'),
    size: typeof msg.size === 'number' ? msg.size : undefined,
  };
}

/**
 * 信封搜索（IMAP SEARCH + 信封 fetch，新→旧分页）。
 *
 * @param {import('./imap.d.mts').ImapClientLike & Record<string, any>} client - 已连接的 imapflow 客户端
 * @param {{ folder?: string, from?: string, to?: string, subject?: string, since?: string, before?: string, unread?: boolean, limit?: number, offset?: number }} query - 搜索条件与分页
 * @returns {Promise<{ total: number, offset: number, limit: number, messages: import('./mailbox.d.mts').EnvelopeSummary[] }>} 分页信封
 */
export async function searchEnvelopes(client, query) {
  const folder = query.folder ?? 'INBOX';
  await client.mailboxOpen(folder);
  /** @type {Record<string, unknown>} */
  const criteria = {};
  if (query.from) criteria.from = query.from;
  if (query.to) criteria.to = query.to;
  if (query.subject) criteria.subject = query.subject;
  if (query.since) criteria.since = new Date(query.since);
  if (query.before) criteria.before = new Date(query.before);
  if (query.unread) criteria.unseen = true;
  if (Object.keys(criteria).length === 0) criteria.all = true;
  const uids = (await client.search(criteria, { uid: true })) ?? [];
  const limit = query.limit ?? 20;
  const offset = query.offset ?? 0;
  // search 返回 UID 升序；倒排 = 新→旧，再切页
  const pageUids = [...uids].reverse().slice(offset, offset + limit);
  /** @type {import('./mailbox.d.mts').EnvelopeSummary[]} */
  const messages = [];
  if (pageUids.length > 0) {
    for await (const msg of client.fetch(pageUids.join(','), { envelope: true, flags: true }, { uid: true })) {
      messages.push(serializeEnvelope(msg));
    }
    // fetch 按 range 升序产出；恢复倒排顺序（新在前 = pageUids 顺序）
    messages.sort((a, b) => pageUids.indexOf(a.uid) - pageUids.indexOf(b.uid));
  }
  return { total: uids.length, offset, limit, messages };
}

/**
 * 读取单封邮件：正文归一纯文本（html-only 由 mailparser 自动归一，已实证）+ 附件清单（无字节）。
 * 只读语义：BODY.PEEK 不置 \Seen（已读状态只经 modifyMessages 显式变更）。
 *
 * @param {import('./imap.d.mts').ImapClientLike & Record<string, any>} client - 已连接的 imapflow 客户端
 * @param {{ folder?: string, uid: number, maxChars?: number }} request - 邮箱/UID/正文上限
 * @returns {Promise<import('./mailbox.d.mts').MessageSummary>} 邮件摘要（untrusted material）
 */
/**
 * 取一封原始邮件并解析（fetchMessage / fetchAttachment 共用的唯一取件路径）。
 *
 * @param {import('./imap.d.mts').ImapClientLike & Record<string, any>} client - 已连接的 imapflow 客户端
 * @param {string} folder - 邮箱文件夹
 * @param {number} uid - 邮件 UID
 * @returns {Promise<{ msg: Record<string, any>, parsed: import('mailparser').ParsedMail }>} 原始消息对象与解析结果
 */
async function fetchParsedMessage(client, folder, uid) {
  await client.mailboxOpen(folder);
  const msg = await client.fetchOne(String(uid), { source: true, flags: true }, { uid: true });
  if (!msg) {
    throw new Error(`email: message uid ${uid} not found in ${folder}`);
  }
  const parsed = await simpleParser(msg.source);
  return { msg, parsed };
}

export async function fetchMessage(client, request) {
  const folder = request.folder ?? 'INBOX';
  const { msg, parsed } = await fetchParsedMessage(client, folder, request.uid);
  const maxChars = request.maxChars ?? DEFAULT_MAX_TEXT_CHARS;
  const fullText = parsed.text ?? '';
  const truncated = fullText.length > maxChars;
  return {
    uid: request.uid,
    folder,
    date: parsed.date instanceof Date ? parsed.date.toISOString() : '',
    from: serializeAddresses(parsed.from?.value),
    to: serializeAddresses(parsed.to?.value),
    cc: serializeAddresses(parsed.cc?.value),
    subject: parsed.subject ?? '',
    seen: (msg.flags ?? new Set()).has('\\Seen'),
    text: truncated ? fullText.slice(0, maxChars) : fullText,
    truncated,
    messageId: parsed.messageId ?? '',
    // 回复关联锚点（arch/outbound-messaging.md §2）：In-Reply-To 头 = 直接被回
    // 消息的 Message-ID（与出站回执 providerMessageId 同值）。inbound
    // ChannelMessage 接线随连接中心（arch/connections.md），解析面先就绪
    inReplyTo: parsed.inReplyTo ?? '',
    // mailparser 对 references 已按空白拆分归一化为 string[]（mail-parser.js case 'references'）；
    // string 防御分支按同一语义拆，绝不把整串当单个引用
    references: Array.isArray(parsed.references)
      ? parsed.references
      : typeof parsed.references === 'string'
        ? parsed.references.split(/\s+/).filter(Boolean)
        : [],
    attachments: (parsed.attachments ?? []).map((attachment, index) => ({
      index,
      filename: attachment.filename ?? `attachment-${index}`,
      contentType: attachment.contentType ?? 'application/octet-stream',
      size: typeof attachment.size === 'number' ? attachment.size : 0,
    })),
  };
}

/**
 * 修改已读/旗标/移动（服务器侧显式变更；均要求 uid 列表非空）。
 *
 * @param {import('./imap.d.mts').ImapClientLike & Record<string, any>} client - 已连接的 imapflow 客户端
 * @param {{ folder?: string, uids: number[], action: 'read' | 'unread' | 'flag' | 'unflag' | 'move', target?: string }} request - 变更请求
 * @returns {Promise<{ action: string, uids: number[], target?: string, moved: boolean }>} 变更结果
 */
export async function modifyMessages(client, request) {
  const folder = request.folder ?? 'INBOX';
  await client.mailboxOpen(folder);
  const range = request.uids.join(',');
  switch (request.action) {
    case 'read':
      await client.messageFlagsAdd(range, ['\\Seen'], { uid: true });
      break;
    case 'unread':
      await client.messageFlagsRemove(range, ['\\Seen'], { uid: true });
      break;
    case 'flag':
      await client.messageFlagsAdd(range, ['\\Flagged'], { uid: true });
      break;
    case 'unflag':
      await client.messageFlagsRemove(range, ['\\Flagged'], { uid: true });
      break;
    case 'move': {
      if (typeof request.target !== 'string' || request.target.trim() === '') {
        throw new Error('email: move requires a non-empty target folder');
      }
      const response = await client.messageMove(range, request.target, { uid: true });
      // messageMove 返回 false = 无可移动（uid 不存在等）——如实上报，不冒充成功
      return { action: 'move', uids: request.uids, target: request.target, moved: response !== false };
    }
    default:
      throw new Error(`email: unknown modify action "${String(request.action)}"`);
  }
  return { action: request.action, uids: request.uids, moved: true };
}

/**
 * 取一封邮件的某个附件（步 C）：selector = 精确文件名或索引（文件名优先）。
 * 找不到 fail-loud 并列出现有清单（含索引与文件名），不静默返回空。
 *
 * @param {object} client - imapflow 客户端（withMailbox 提供，已连接）
 * @param {{ folder?: string, uid: number, selector: string|number }} request - 取件请求
 * @returns {Promise<{ index: number, filename: string, contentType: string, size: number, content: Buffer }>} 附件（含字节）
 */
export async function fetchAttachment(client, request) {
  const folder = request.folder ?? 'INBOX';
  const { parsed } = await fetchParsedMessage(client, folder, request.uid);
  const list = parsed.attachments ?? [];
  const text = String(request.selector).trim();
  const asIndex = Number(text);
  // 文件名精确匹配优先：纯数字文件名不应被误当索引
  const byName = list.find((a) => a.filename === text);
  const found = byName ?? (Number.isInteger(asIndex) && text !== '' ? list[asIndex] : undefined);
  if (!found) {
    const available = list.map((a, i) => `${i}:${a.filename ?? '(unnamed)'}`).join(', ');
    throw new Error(`email: attachment ${text} not found in message ${request.uid} (available: ${available || 'none'})`);
  }
  const index = list.indexOf(found);
  return {
    index,
    filename: found.filename ?? `attachment-${index}`,
    contentType: found.contentType ?? 'application/octet-stream',
    size: typeof found.size === 'number' ? found.size : 0,
    content: found.content,
  };
}
