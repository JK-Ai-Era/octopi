/**
 * feishu — Channel contribution `feishu` (Feishu / Lark bot).
 *
 * Thin adapter over `@larksuiteoapi/node-sdk`'s `LarkChannel` (official SDK,
 * long connection / WebSocket transport — no public callback URL required).
 * The SDK owns transport, reconnect, event dedup, mention detection and the
 * policy gates (DM/group allowlists, mention requirement); this adapter only
 * maps its normalized message to the Host `ChannelMessage` SPI and maps
 * `ChannelReply` back to `send()`.
 *
 * Per-instance config lives in `channels[].options` (non-secret); the App
 * Secret always arrives via the credential channel (`apiKey`).
 */

import {
  chmodSync,
  existsSync,
  mkdirSync,
  readFileSync,
  readdirSync,
  statSync,
  unlinkSync,
  writeFileSync,
} from 'node:fs';
import { join } from 'node:path';
import { randomUUID } from 'node:crypto';

const POLICY_MODES = new Set(['open', 'allowlist', 'pair', 'disabled']);
const POLICY_KEYS = ['dmMode', 'dmAllowlist', 'groupAllowlist', 'requireMention', 'respondToMentionAll'];
const OPTION_KEYS = [
  'appId',
  'policy',
  'media',
  'domain',
  'handshakeTimeoutMs',
  'allowedFileDirs',
  'outbound',
  'safety',
];
const OUTBOUND_KEYS = ['textChunkLimit', 'retry', 'ssrfGuard'];
const RETRY_KEYS = ['maxAttempts', 'baseDelayMs'];
const SAFETY_KEYS = ['dedup', 'chatQueue', 'batch'];
const DEDUP_KEYS = ['ttl', 'maxEntries'];
const BATCH_KEYS = ['text', 'media'];
const BATCH_TEXT_KEYS = ['delayMs', 'longThresholdChars', 'longDelayMs', 'maxMessages', 'maxChars'];
const BATCH_MEDIA_KEYS = ['delayMs', 'maxItems'];

function assertKnownKeys(obj, allowed, label) {
  for (const key of Object.keys(obj)) {
    if (!allowed.includes(key)) throw new Error(`feishu-channel: unknown ${label} option "${key}"`);
  }
}
function assertPositiveNumber(value, label) {
  if (typeof value !== 'number' || !Number.isFinite(value) || value <= 0) {
    throw new Error(`feishu-channel: ${label} must be a positive number`);
  }
}
function assertNonNegativeNumber(value, label) {
  if (typeof value !== 'number' || !Number.isFinite(value) || value < 0) {
    throw new Error(`feishu-channel: ${label} must be a non-negative number`);
  }
}
/** Validate the optional SDK config passthrough (F10): outbound + safety. */
function parseOutboundAndSafety(opts) {
  let outbound;
  if (opts.outbound !== undefined) {
    if (!opts.outbound || typeof opts.outbound !== 'object' || Array.isArray(opts.outbound)) {
      throw new Error('feishu-channel: options.outbound must be an object');
    }
    assertKnownKeys(opts.outbound, OUTBOUND_KEYS, 'outbound');
    outbound = {};
    if (opts.outbound.textChunkLimit !== undefined) {
      assertPositiveNumber(opts.outbound.textChunkLimit, 'options.outbound.textChunkLimit');
      outbound.textChunkLimit = opts.outbound.textChunkLimit;
    }
    if (opts.outbound.ssrfGuard !== undefined) {
      if (typeof opts.outbound.ssrfGuard !== 'boolean') {
        throw new Error('feishu-channel: options.outbound.ssrfGuard must be a boolean');
      }
      outbound.ssrfGuard = opts.outbound.ssrfGuard;
    }
    if (opts.outbound.retry !== undefined) {
      const retry = opts.outbound.retry;
      if (!retry || typeof retry !== 'object' || Array.isArray(retry)) {
        throw new Error('feishu-channel: options.outbound.retry must be an object');
      }
      assertKnownKeys(retry, RETRY_KEYS, 'outbound.retry');
      outbound.retry = {};
      if (retry.maxAttempts !== undefined) {
        if (!Number.isInteger(retry.maxAttempts) || retry.maxAttempts <= 0) {
          throw new Error('feishu-channel: options.outbound.retry.maxAttempts must be a positive integer');
        }
        outbound.retry.maxAttempts = retry.maxAttempts;
      }
      if (retry.baseDelayMs !== undefined) {
        assertNonNegativeNumber(retry.baseDelayMs, 'options.outbound.retry.baseDelayMs');
        outbound.retry.baseDelayMs = retry.baseDelayMs;
      }
    }
  }
  let safety;
  if (opts.safety !== undefined) {
    if (!opts.safety || typeof opts.safety !== 'object' || Array.isArray(opts.safety)) {
      throw new Error('feishu-channel: options.safety must be an object');
    }
    assertKnownKeys(opts.safety, SAFETY_KEYS, 'safety');
    safety = {};
    if (opts.safety.dedup !== undefined) {
      const dedup = opts.safety.dedup;
      if (!dedup || typeof dedup !== 'object' || Array.isArray(dedup)) {
        throw new Error('feishu-channel: options.safety.dedup must be an object');
      }
      assertKnownKeys(dedup, DEDUP_KEYS, 'safety.dedup');
      safety.dedup = {};
      if (dedup.ttl !== undefined) {
        assertPositiveNumber(dedup.ttl, 'options.safety.dedup.ttl');
        safety.dedup.ttl = dedup.ttl;
      }
      if (dedup.maxEntries !== undefined) {
        if (!Number.isInteger(dedup.maxEntries) || dedup.maxEntries <= 0) {
          throw new Error('feishu-channel: options.safety.dedup.maxEntries must be a positive integer');
        }
        safety.dedup.maxEntries = dedup.maxEntries;
      }
    }
    if (opts.safety.chatQueue !== undefined) {
      const chatQueue = opts.safety.chatQueue;
      if (!chatQueue || typeof chatQueue !== 'object' || Array.isArray(chatQueue)) {
        throw new Error('feishu-channel: options.safety.chatQueue must be an object');
      }
      assertKnownKeys(chatQueue, ['enabled'], 'safety.chatQueue');
      safety.chatQueue = {};
      if (chatQueue.enabled !== undefined) {
        if (typeof chatQueue.enabled !== 'boolean') {
          throw new Error('feishu-channel: options.safety.chatQueue.enabled must be a boolean');
        }
        safety.chatQueue.enabled = chatQueue.enabled;
      }
    }
    if (opts.safety.batch !== undefined) {
      const batch = opts.safety.batch;
      if (!batch || typeof batch !== 'object' || Array.isArray(batch)) {
        throw new Error('feishu-channel: options.safety.batch must be an object');
      }
      assertKnownKeys(batch, BATCH_KEYS, 'safety.batch');
      safety.batch = {};
      for (const kind of BATCH_KEYS) {
        const section = batch[kind];
        if (section === undefined) continue;
        const allowed = kind === 'text' ? BATCH_TEXT_KEYS : BATCH_MEDIA_KEYS;
        if (!section || typeof section !== 'object' || Array.isArray(section)) {
          throw new Error(`feishu-channel: options.safety.batch.${kind} must be an object`);
        }
        assertKnownKeys(section, allowed, `safety.batch.${kind}`);
        safety.batch[kind] = {};
        for (const [key, value] of Object.entries(section)) {
          if (typeof value !== 'number' || !Number.isFinite(value) || value < 0) {
            throw new Error(`feishu-channel: options.safety.batch.${kind}.${key} must be a non-negative number`);
          }
          safety.batch[kind][key] = value;
        }
      }
    }
  }
  return { outbound, safety };
}
const MEDIA_KEYS = ['maxInboundBytes', 'maxOutboundBytes', 'retentionDays'];
// Only real user-authored text is forwarded. The SDK normalizes media/cards
// into placeholder text (`![image](img_key)`, `[file]`, `[sticker]`, …);
// forwarding those would fabricate user input. Media rides as attachments instead.
// Types whose SDK-normalized content carries provider-derived real content:
// text/post (user text), merge_forward (real forwarded conversation),
// interactive (card text pieces), vote/todo (topic/options, task fields),
// video_chat (meeting topic/content), calendar* (formatted event fields),
// location (name/coords), share_chat/share_user (identity card markers with
// the real chat/user id — names are never invented).
// Media/card placeholders (image/file/audio/video/sticker/folder/hongbao/
// system/unknown) stay excluded: forwarding `![image](img_key)` or `[file]`
// would present a placeholder as user input; media rides as attachments.
const FORWARDABLE_TYPES = new Set([
  'text',
  'post',
  'merge_forward',
  'interactive',
  'vote',
  'todo',
  'video_chat',
  'location',
  'share_chat',
  'share_user',
  'calendar',
  'general_calendar',
  'share_calendar_event',
]);
const INBOUND_DEFAULT_MAX_BYTES = 20 * 1024 * 1024;
const OUTBOUND_DEFAULT_MAX_BYTES = 100 * 1024 * 1024;
const INBOUND_DEFAULT_RETENTION_DAYS = 7;
const MAX_INBOUND_ATTACHMENTS = 10;
const RECENT_CONVERSATIONS_MAX = 20;

/** Parse and validate `options` from one channels entry. Fails loud. */
export function parseOptions(raw) {
  const opts = raw && typeof raw === 'object' && !Array.isArray(raw) ? raw : {};
  const unknown = Object.keys(opts).filter((k) => !OPTION_KEYS.includes(k));
  if (unknown.length > 0) {
    throw new Error(`feishu-channel: unknown option(s): ${unknown.join(', ')}`);
  }
  if (typeof opts.appId !== 'string' || opts.appId.length === 0) {
    throw new Error('feishu-channel: options.appId is required (Feishu app id, "cli_…")');
  }
  const policy = opts.policy ?? {};
  if (typeof policy !== 'object' || Array.isArray(policy) || policy === null) {
    throw new Error('feishu-channel: options.policy must be an object');
  }
  if (policy.dmMode === 'pair') {
    throw new Error(
      "feishu-channel: options.policy.dmMode 'pair' is not implemented by the SDK yet (it would be treated as open); use 'allowlist' with dmAllowlist instead",
    );
  }
  const unknownPolicy = Object.keys(policy).filter((k) => !POLICY_KEYS.includes(k));
  if (unknownPolicy.length > 0) {
    throw new Error(`feishu-channel: unknown policy key(s): ${unknownPolicy.join(', ')}`);
  }
  if (policy.dmMode !== undefined && !POLICY_MODES.has(policy.dmMode)) {
    throw new Error(`feishu-channel: options.policy.dmMode must be one of open|allowlist|pair|disabled (got "${policy.dmMode}")`);
  }
  for (const key of ['dmAllowlist', 'groupAllowlist']) {
    const list = policy[key];
    if (list !== undefined && (!Array.isArray(list) || list.some((id) => typeof id !== 'string' || id.length === 0))) {
      throw new Error(`feishu-channel: options.policy.${key} must be an array of non-empty strings`);
    }
  }
  for (const key of ['requireMention', 'respondToMentionAll']) {
    if (policy[key] !== undefined && typeof policy[key] !== 'boolean') {
      throw new Error(`feishu-channel: options.policy.${key} must be a boolean`);
    }
  }
  const mediaRaw = opts.media ?? {};
  if (typeof mediaRaw !== 'object' || Array.isArray(mediaRaw) || mediaRaw === null) {
    throw new Error('feishu-channel: options.media must be an object');
  }
  const unknownMedia = Object.keys(mediaRaw).filter((k) => !MEDIA_KEYS.includes(k));
  if (unknownMedia.length > 0) {
    throw new Error(`feishu-channel: unknown media option(s): ${unknownMedia.join(', ')}`);
  }
  if (
    mediaRaw.maxInboundBytes !== undefined &&
    (typeof mediaRaw.maxInboundBytes !== 'number' ||
      !Number.isFinite(mediaRaw.maxInboundBytes) ||
      mediaRaw.maxInboundBytes <= 0)
  ) {
    throw new Error('feishu-channel: options.media.maxInboundBytes must be a positive number');
  }
  if (
    mediaRaw.maxOutboundBytes !== undefined &&
    (typeof mediaRaw.maxOutboundBytes !== 'number' ||
      !Number.isFinite(mediaRaw.maxOutboundBytes) ||
      mediaRaw.maxOutboundBytes <= 0)
  ) {
    throw new Error('feishu-channel: options.media.maxOutboundBytes must be a positive number');
  }
  if (
    mediaRaw.retentionDays !== undefined &&
    (typeof mediaRaw.retentionDays !== 'number' ||
      !Number.isFinite(mediaRaw.retentionDays) ||
      mediaRaw.retentionDays < 0)
  ) {
    throw new Error('feishu-channel: options.media.retentionDays must be a non-negative number');
  }
  if (opts.domain !== undefined && (typeof opts.domain !== 'string' || opts.domain.trim() === '')) {
    throw new Error('feishu-channel: options.domain must be a non-empty string ("feishu" | "lark" | a custom base URL)');
  }
  if (
    opts.handshakeTimeoutMs !== undefined &&
    (typeof opts.handshakeTimeoutMs !== 'number' ||
      !Number.isFinite(opts.handshakeTimeoutMs) ||
      opts.handshakeTimeoutMs <= 0)
  ) {
    throw new Error('feishu-channel: options.handshakeTimeoutMs must be a positive number');
  }
  if (
    opts.allowedFileDirs !== undefined &&
    (!Array.isArray(opts.allowedFileDirs) ||
      opts.allowedFileDirs.some((d) => typeof d !== 'string' || d.length === 0))
  ) {
    throw new Error('feishu-channel: options.allowedFileDirs must be an array of non-empty directory paths');
  }
  const { outbound, safety } = parseOutboundAndSafety(opts);
  return {
    appId: opts.appId,
    ...(opts.domain !== undefined ? { domain: opts.domain.trim() } : {}),
    ...(opts.handshakeTimeoutMs !== undefined ? { handshakeTimeoutMs: opts.handshakeTimeoutMs } : {}),
    ...(opts.allowedFileDirs !== undefined ? { allowedFileDirs: opts.allowedFileDirs } : {}),
    ...(outbound !== undefined ? { outbound } : {}),
    ...(safety !== undefined ? { safety } : {}),
    policy: {
      // Group hygiene defaults: only respond in groups when @-mentioned.
      requireMention: true,
      respondToMentionAll: false,
      ...policy,
    },
    media: {
      maxInboundBytes: mediaRaw.maxInboundBytes ?? INBOUND_DEFAULT_MAX_BYTES,
      maxOutboundBytes: mediaRaw.maxOutboundBytes ?? OUTBOUND_DEFAULT_MAX_BYTES,
      retentionDays: mediaRaw.retentionDays ?? INBOUND_DEFAULT_RETENTION_DAYS,
    },
  };
}

/** Sanitize a display/stored filename (no path separators / control chars / dot prefixes). */
export function safeFileName(name) {
  const base = typeof name === 'string' ? name.split(/[\\/]/).pop() : '';
  const cleaned = String(base ?? '')
    .replace(/[\u0000-\u001f\u007f]/g, '')
    .replace(/^\.+/, '')
    .trim()
    .slice(0, 128);
  return cleaned || '';
}

const EXT_MIME = {
  '.png': 'image/png',
  '.jpg': 'image/jpeg',
  '.jpeg': 'image/jpeg',
  '.gif': 'image/gif',
  '.webp': 'image/webp',
  '.bmp': 'image/bmp',
  '.pdf': 'application/pdf',
  '.txt': 'text/plain',
  '.md': 'text/markdown',
  '.csv': 'text/csv',
  '.json': 'application/json',
  '.zip': 'application/zip',
  '.doc': 'application/msword',
  '.docx': 'application/vnd.openxmlformats-officedocument.wordprocessingml.document',
  '.xls': 'application/vnd.ms-excel',
  '.xlsx': 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet',
  '.ppt': 'application/vnd.ms-powerpoint',
  '.pptx': 'application/vnd.openxmlformats-officedocument.presentationml.presentation',
  '.mp3': 'audio/mpeg',
  '.wav': 'audio/wav',
  '.m4a': 'audio/mp4',
  '.mp4': 'video/mp4',
  '.mov': 'video/quicktime',
};

function sniffImageMime(buf) {
  if (!buf || buf.length < 4) return undefined;
  if (buf[0] === 0x89 && buf[1] === 0x50 && buf[2] === 0x4e && buf[3] === 0x47) return 'image/png';
  if (buf[0] === 0xff && buf[1] === 0xd8 && buf[2] === 0xff) return 'image/jpeg';
  if (buf[0] === 0x47 && buf[1] === 0x49 && buf[2] === 0x46) return 'image/gif';
  if (buf.length >= 12 && buf.toString('ascii', 0, 4) === 'RIFF' && buf.toString('ascii', 8, 12) === 'WEBP') {
    return 'image/webp';
  }
  return undefined;
}

function guessMime(name, type, buf) {
  if (type === 'image') {
    const sniffed = sniffImageMime(buf);
    if (sniffed) return sniffed;
  }
  const lower = String(name ?? '').toLowerCase();
  const dot = lower.lastIndexOf('.');
  if (dot >= 0) return EXT_MIME[lower.slice(dot)] ?? undefined;
  return undefined;
}

/** Best-effort retention cleanup of downloaded inbound media (older than retentionDays). */
export function pruneInboundDir(dir, retentionDays, log = console) {
  if (!(retentionDays > 0)) return;
  const cutoff = Date.now() - retentionDays * 86_400_000;
  let entries;
  try {
    entries = readdirSync(dir);
  } catch {
    return; // directory missing/unreadable — nothing to prune
  }
  for (const name of entries) {
    const filePath = join(dir, name);
    try {
      if (statSync(filePath).mtimeMs < cutoff) unlinkSync(filePath);
    } catch (error) {
      log.warn?.(`feishu-channel: inbound cleanup skipped ${name}: ${error instanceof Error ? error.message : String(error)}`);
    }
  }
}

/**
 * Download inbound message resources (image/file/audio/video) into the inbound
 * directory and map them to Host TriggerAttachmentRef shapes (metadata.attachments).
 * Failures are per-resource: one failed download never drops the text message.
 */
/**
 * Normalize an SDK error into a code-tagged Error (F11 classification):
 * LarkChannelError carries a machine code (`rate_limited`, `permission_denied`,
 * `ssrf_blocked`, `not_connected`, …) — keep it visible to callers/logs.
 */
export function classifyFeishuError(error) {
  const code = typeof error?.code === 'string' && error.code ? error.code : undefined;
  if (!code) return error instanceof Error ? error : new Error(String(error));
  const message = error instanceof Error ? error.message : String(error);
  const wrapped = new Error(`feishu-channel: send failed [${code}]: ${message}`);
  wrapped.code = code;
  wrapped.cause = error;
  return wrapped;
}

/** Keep only well-formed resource descriptors (shared by mapping + download). */
export function filterResources(resources) {
  if (!Array.isArray(resources)) return [];
  return resources.filter(
    (r) => r && typeof r === 'object' && typeof r.fileKey === 'string' && r.fileKey !== '',
  );
}

export async function downloadInboundResources(chan, resources, dir, maxBytes, log = console) {
  if (!dir || typeof chan?.downloadResource !== 'function') return [];
  const all = filterResources(resources);
  if (all.length > MAX_INBOUND_ATTACHMENTS) {
    log.warn?.(
      `feishu-channel: ${all.length} inbound resources; only the first ${MAX_INBOUND_ATTACHMENTS} are downloaded`,
    );
  }
  const out = [];
  for (const r of all.slice(0, MAX_INBOUND_ATTACHMENTS)) {
    try {
      // SDK downloadResource returns a Buffer (no streaming hook): maxBytes is a
      // post-download cap here; the weixin CDN path streams and caps before buffering.
      const buf = await chan.downloadResource(r.fileKey, r.type === 'image' ? 'image' : 'file');
      if (!buf || typeof buf.length !== 'number') continue;
      if (buf.length > maxBytes) {
        log.warn?.(`feishu-channel: inbound ${r.type} ${r.fileKey} skipped (${buf.length} bytes > max ${maxBytes})`);
        continue;
      }
      const displayName =
        safeFileName(r.fileName) || safeFileName(`${r.type}-${r.fileKey}`) || `${r.type}-attachment`;
      const filePath = join(dir, `${randomUUID().slice(0, 8)}-${displayName}`);
      writeFileSync(filePath, buf, { mode: 0o600 });
      try {
        chmodSync(filePath, 0o600);
      } catch {
        /* non-POSIX filesystems may not support chmod */
      }
      const mime = guessMime(displayName, r.type, buf);
      out.push({
        id: `feishu:${r.fileKey}`,
        name: displayName,
        ...(mime ? { mime } : {}),
        sizeBytes: buf.length,
        path: filePath,
        kind:
          r.type === 'image'
            ? 'image'
            : r.type === 'video'
              ? 'video'
              : r.type === 'audio'
                ? 'audio'
                : 'file',
      });
    } catch (error) {
      log.error?.(
        `feishu-channel: failed to download resource ${r.fileKey}: ${error instanceof Error ? error.message : String(error)}`,
      );
    }
  }
  return out;
}

/**
 * Map provider mentions (SDK MentionInfo or Host ChannelMention) to the
 * structured SPI shape `{ id, name?, isBot? }`; entries without a usable
 * provider id are dropped (we never fall back to placeholder keys/text).
 */
export function normalizeMentions(source) {
  if (!Array.isArray(source)) return [];
  const out = [];
  for (const m of source) {
    if (!m || typeof m !== 'object') continue;
    const id =
      typeof m.openId === 'string' && m.openId.trim() !== ''
        ? m.openId.trim()
        : typeof m.userId === 'string' && m.userId.trim() !== ''
          ? m.userId.trim()
          : typeof m.id === 'string' && m.id.trim() !== ''
            ? m.id.trim()
            : '';
    if (id === '') continue;
    out.push({
      id,
      ...(typeof m.name === 'string' && m.name !== '' ? { name: m.name } : {}),
      ...(typeof m.isBot === 'boolean' ? { isBot: m.isBot } : {}),
    });
  }
  return out;
}

/** F6: build a Feishu interactive question card (one button per option). */
export function buildQuestionCard(card) {
  return {
    config: { wide_screen_mode: true },
    header: { title: { tag: 'plain_text', content: String(card.question) }, template: 'blue' },
    elements: card.options.map((option) => ({
      tag: 'action',
      actions: [
        {
          tag: 'button',
          text: { tag: 'plain_text', content: String(option) },
          type: 'primary',
          value: { qid: card.contextId, answer: String(option) },
        },
      ],
    })),
  };
}

/** F6: answered-state card (shows the chosen option). */
export function buildAnsweredQuestionCard(card) {
  return {
    config: { wide_screen_mode: true },
    header: { title: { tag: 'plain_text', content: String(card.question) }, template: 'grey' },
    elements: [
      { tag: 'div', text: { tag: 'plain_text', content: `已选择：${String(card.selected)}` } },
    ],
  };
}

/**
 * Host ChannelMention[] → SDK MentionInfo[] (structured mentions; the SDK
 * renders real `<at user_id>` tokens — text must never hand-write `@name`).
 */
export function toSdkMentions(mentions) {
  return normalizeMentions(mentions).map((m) => ({
    key: m.id,
    openId: m.id,
    ...(m.name !== undefined ? { name: m.name } : {}),
    ...(m.isBot !== undefined ? { isBot: m.isBot } : {}),
  }));
}

/** Map one Host ChannelAttachment to the SDK `send()` SendInput variant. */
export function attachmentSendInput(att) {
  if (!att || typeof att.path !== 'string' || att.path === '') {
    throw new Error('feishu-channel: attachment is missing a readable path');
  }
  const kind = att.kind ?? 'file';
  const name = safeFileName(att.name) || safeFileName(att.path) || 'attachment';
  if (kind === 'image') return { image: { source: att.path } };
  if (kind === 'audio') return { audio: { source: att.path } };
  if (kind === 'video') return { video: { source: att.path } };
  return { file: { source: att.path, fileName: name } };
}

/** Cap for the management-surface recent-conversations picker (state file field). */
export function normalizeRecentConversations(raw, max = RECENT_CONVERSATIONS_MAX) {
  if (!Array.isArray(raw)) return [];
  const seen = new Set();
  const out = [];
  for (const item of raw) {
    const conversationId = typeof item?.conversationId === 'string' ? item.conversationId : '';
    const lastSeenMs = typeof item?.lastSeenMs === 'number' ? item.lastSeenMs : 0;
    if (!conversationId || seen.has(conversationId)) continue;
    seen.add(conversationId);
    out.push({ conversationId, lastSeenMs });
    if (out.length >= max) break;
  }
  return out;
}

/** Record a conversation sighting: newest first, dedup by id, capped (in-place). */
export function rememberConversationIn(list, conversationId, lastSeenMs, max = RECENT_CONVERSATIONS_MAX) {
  if (typeof conversationId !== 'string' || conversationId === '') return list;
  const idx = list.findIndex((c) => c.conversationId === conversationId);
  if (idx >= 0) list.splice(idx, 1);
  list.unshift({ conversationId, lastSeenMs });
  if (list.length > max) list.length = max;
  return list;
}

/**
 * Map one SDK NormalizedMessage to the Host ChannelMessage SPI.
 *
 * @param channelName - Host channel id (must equal adapter.name)
 * @param msg - SDK normalized message
 * @returns Host ChannelMessage, or null when the message carries neither
 *   user-authored text nor a downloadable resource — never fabricated text
 */
export function toChannelMessage(channelName, msg) {
  const rawType = typeof msg.rawContentType === 'string' ? msg.rawContentType : 'unknown';
  const resources = filterResources(msg.resources);
  // Only real user-authored text is forwarded; non-text msg types arrive with
  // SDK placeholder text (`![image](...)`, `[file]`) which must never be used.
  const content = FORWARDABLE_TYPES.has(rawType) && typeof msg.content === 'string' ? msg.content.trim() : '';
  if (!content && resources.length === 0) return null;
  const mentions = normalizeMentions(msg.mentions);
  return {
    id: msg.messageId,
    channel: channelName,
    senderId: msg.senderId,
    ...(msg.senderName ? { senderName: msg.senderName } : {}),
    content,
    conversationId: msg.chatId,
    timestamp: msg.createTime,
    ...(mentions.length > 0 ? { mentions } : {}),
    // 回复关联锚点（arch/outbound-messaging.md §2）：feishu 原生 reply
    // message_id 一族（NormalizedMessage.replyToMessageId）；出站回执
    // SendResult.messageId 与之同域，L1 直连
    ...(msg.replyToMessageId ? { replyTo: { messageId: msg.replyToMessageId } } : {}),
    metadata: {
      chatType: msg.chatType,
      ...(msg.threadId ? { threadId: msg.threadId } : {}),
      ...(msg.rootId ? { rootId: msg.rootId } : {}),
    },
  };
}

/**
 * Build a ChannelAdapter over an SDK-like module (`createLarkChannel`).
 * The SDK module is injectable so tests can drive normalization without the
 * real dependency; the plugin entry lazily imports the real SDK.
 *
 * @param ctx - PluginChannelFactoryContext from the Host ({channelName, apiKey, options})
 * @param lark - Module exposing `createLarkChannel(opts)` (the real SDK or a test fake)
 * @returns Host ChannelAdapter bound to ctx.channelName
 */
export function createFeishuChannelAdapter(ctx, lark, deps = {}) {
  const options = parseOptions(ctx.options);
  const appSecret = typeof ctx.apiKey === 'string' ? ctx.apiKey : '';
  if (!appSecret) {
    throw new Error('feishu-channel: apiKey is required (Feishu App Secret; set channels[].apiKey, e.g. "${FEISHU_APP_SECRET}")');
  }
  if (typeof lark?.createLarkChannel !== 'function') {
    throw new Error('feishu-channel: SDK module does not expose createLarkChannel');
  }
  const inboundDir = typeof deps.stateDir === 'string' && deps.stateDir ? join(deps.stateDir, 'inbound') : null;
  const recentPath =
    typeof deps.stateDir === 'string' && deps.stateDir
      ? join(deps.stateDir, `feishu-recent.${ctx.channelName}.json`)
      : null;
  let channel = null;
  let handler = null;
  /** F6: card-interaction handler registered by the gateway after start(). */
  let interactionHandler = null;
  /** @type {{conversationId: string, lastSeenMs: number}[]} */
  let recentConversations = [];
  function loadRecent() {
    if (!recentPath) return;
    try {
      recentConversations = normalizeRecentConversations(JSON.parse(readFileSync(recentPath, 'utf8')));
    } catch {
      recentConversations = []; // missing/corrupt picker state → empty, not fatal
    }
  }
  function persistRecent() {
    if (!recentPath) return;
    try {
      writeFileSync(recentPath, `${JSON.stringify(recentConversations, null, 2)}\n`, { mode: 0o600 });
      try {
        chmodSync(recentPath, 0o600);
      } catch {
        /* non-POSIX filesystems may not support chmod */
      }
    } catch {
      /* picker state is best-effort; never breaks message flow */
    }
  }

  return {
    name: ctx.channelName,

    /** Capability declaration (Channel SPI): attachments, mentions, thread replies, cards. */
    capabilities: { attachments: true, mentions: true, replyInThread: true, cards: true },

    /** F6: send a question card (one button per option); returns the provider message id. */
    async sendQuestionCard(conversationId, card) {
      if (!channel) throw new Error('feishu-channel: channel not started');
      if (!card || typeof card !== 'object' || typeof card.question !== 'string' || !Array.isArray(card.options)) {
        throw new Error('feishu-channel: question card requires { question, options, contextId }');
      }
      let sent;
      try {
        sent = await channel.send(conversationId, { card: buildQuestionCard(card) });
      } catch (error) {
        throw classifyFeishuError(error);
      }
      const providerMessageId =
        typeof sent?.messageId === 'string' && sent.messageId !== '' ? sent.messageId : undefined;
      return providerMessageId === undefined ? {} : { providerMessageId };
    },

    /** F6: replace a sent question card with its answered state. */
    async markQuestionCardAnswered(messageId, card) {
      if (!channel) throw new Error('feishu-channel: channel not started');
      if (typeof channel.updateCard !== 'function') {
        throw new Error('feishu-channel: SDK updateCard unavailable');
      }
      try {
        await channel.updateCard(messageId, buildAnsweredQuestionCard(card));
      } catch (error) {
        throw classifyFeishuError(error);
      }
    },

    /** F6: gateway registers the cardAction → interaction handler after start(). */
    setInteractionHandler(next) {
      interactionHandler = typeof next === 'function' ? next : null;
    },

    async start(handle) {
      if (channel) throw new Error(`feishu-channel: channel "${ctx.channelName}" already started`);
      handler = handle;
      loadRecent();
      const chan = lark.createLarkChannel({
        appId: options.appId,
        appSecret,
        transport: 'websocket',
        policy: options.policy,
        source: 'octopi-plugin:feishu',
        ...(options.domain !== undefined ? { domain: options.domain } : {}),
        ...(options.handshakeTimeoutMs !== undefined ? { handshakeTimeoutMs: options.handshakeTimeoutMs } : {}),
        // F10：SDK 配置透传（outbound/safety），与 allowedFileDirs 合并
        ...(options.outbound !== undefined || options.allowedFileDirs !== undefined
          ? {
              outbound: {
                ...(options.outbound ?? {}),
                ...(options.allowedFileDirs !== undefined
                  ? { allowedFileDirs: options.allowedFileDirs }
                  : {}),
              },
            }
          : {}),
        ...(options.safety !== undefined ? { safety: options.safety } : {}),
      });
      channel = chan;
      if (inboundDir) {
        try {
          mkdirSync(inboundDir, { recursive: true, mode: 0o700 });
          pruneInboundDir(inboundDir, options.media.retentionDays, chan.logger ?? console);
        } catch (error) {
          chan.logger?.warn?.(
            `feishu-channel: inbound media dir unavailable (${error instanceof Error ? error.message : String(error)}); media downloads will be skipped`,
          );
        }
      }
      chan.on('message', (msg) => {
        // Stale SDK callbacks after stop()/restart are ignored explicitly.
        if (channel !== chan) return;
        const mapped = toChannelMessage(ctx.channelName, msg);
        if (!mapped) {
          chan.logger?.debug?.(`skip non-text message ${msg.messageId} (type=${msg.rawContentType})`);
          return;
        }
        rememberConversationIn(recentConversations, mapped.conversationId, mapped.timestamp ?? Date.now());
        persistRecent();
        const resources = filterResources(msg.resources);
        // Handler errors must never kill the SDK event chain / WS connection.
        Promise.resolve()
          .then(async () => {
            let deliverable = mapped;
            if (resources.length > 0) {
              const attachments = await downloadInboundResources(
                chan,
                resources,
                inboundDir,
                options.media.maxInboundBytes,
                chan.logger ?? console,
              );
              if (attachments.length === 0 && mapped.content === '') {
                chan.logger?.warn?.(`skip media message ${msg.messageId}: no attachment could be downloaded`);
                return;
              }
              if (attachments.length > 0) {
                deliverable = {
                  ...mapped,
                  metadata: { ...(mapped.metadata ?? {}), attachments },
                };
              }
            }
            await handler(deliverable);
          })
          .catch((error) => {
            chan.logger?.error?.(
              `inbound message ${msg.messageId} failed: ${error instanceof Error ? error.message : String(error)}`,
            );
          });
      });
      chan.on('cardAction', (evt) => {
        if (channel !== chan) return;
        const current = interactionHandler;
        if (typeof current !== 'function') return;
        const value = evt?.action?.value;
        const answer =
          value && typeof value === 'object' && typeof value.answer === 'string' ? value.answer : undefined;
        const contextId =
          value && typeof value === 'object' && typeof value.qid === 'string' && value.qid !== ''
            ? value.qid
            : undefined;
        const userId = evt?.operator?.openId ?? evt?.operator?.userId ?? '';
        void Promise.resolve()
          .then(() =>
            current({
              channel: ctx.channelName,
              conversationId: evt.chatId,
              userId,
              ...(typeof evt.messageId === 'string' && evt.messageId !== ''
                ? { messageId: evt.messageId }
                : {}),
              ...(answer === undefined ? {} : { answer }),
              ...(contextId === undefined ? {} : { contextId }),
            }),
          )
          .catch((error) => {
            chan.logger?.error?.(`feishu-channel: cardAction failed: ${error instanceof Error ? error.message : String(error)}`);
          });
      });
      chan.on('reject', (evt) => {
        if (channel !== chan) return;
        chan.logger?.info?.(`message ${evt.messageId} rejected by policy: ${evt.reason}`);
      });
      chan.on('error', (err) => {
        if (channel !== chan) return;
        chan.logger?.error?.(`lark channel error: ${err?.message ?? String(err)}`);
      });
      // Resolves only after the first WebSocket handshake succeeds (fail-loud).
      // On failure the Host never reaches `stop()` for this adapter (Gateway
      // only rolls back adapters that started), so clean up the SDK side here.
      try {
        await chan.connect();
      } catch (error) {
        channel = null;
        handler = null;
        await chan.disconnect().catch(() => { /* best-effort during failed start */ });
        throw error;
      }
    },

    async send(reply) {
      if (!channel) throw new Error('feishu-channel: channel not started');
      const attachments = Array.isArray(reply.attachments) ? reply.attachments : [];
      // 先整体校验附件（映射失败 fail-loud）再发任何消息——避免「文本已发、附件才报错」的部分发送
      const attachmentInputs = attachments.map((att) => attachmentSendInput(att));
      // 出站体积闸（渠道侧保守上限，配置可调）：发任何消息之前检查，防 SDK 整文件读入内存
      for (const att of attachments) {
        let st;
        try {
          st = statSync(att.path);
        } catch {
          st = null;
        }
        if (!st || !st.isFile()) {
          throw new Error(`feishu-channel: attachment is missing or not a file: ${att.name ?? att.path}`);
        }
        if (st.size > options.media.maxOutboundBytes) {
          throw new Error(
            `feishu-channel: attachment too large (${st.size} bytes > max ${options.media.maxOutboundBytes}): ${att.name ?? att.path}`,
          );
        }
      }
      // F9: structured mentions + thread replies. Validate before sending anything.
      if (reply.mentions !== undefined && !Array.isArray(reply.mentions)) {
        throw new Error('feishu-channel: reply.mentions must be an array of { id, name?, isBot? }');
      }
      if (reply.replyInThread !== undefined && typeof reply.replyInThread !== 'boolean') {
        throw new Error('feishu-channel: reply.replyInThread must be a boolean');
      }
      const sdkMentions = toSdkMentions(reply.mentions);
      if (Array.isArray(reply.mentions) && reply.mentions.length > 0 && sdkMentions.length === 0) {
        throw new Error('feishu-channel: reply.mentions must contain at least one entry with a non-empty id');
      }
      const textPart = String(reply.content ?? '').trim() !== '' || attachments.length === 0;
      if (sdkMentions.length > 0 && !textPart) {
        throw new Error(
          'feishu-channel: mentions require a text body (attachments-only replies cannot @ mention)',
        );
      }
      if (reply.replyInThread === true && !reply.replyToId) {
        throw new Error('feishu-channel: replyInThread requires replyToId (thread replies anchor to a message)');
      }
      // replyTo / replyInThread / mentions anchor only the first outbound message.
      let replyOpts =
        reply.replyToId || reply.replyInThread === true || sdkMentions.length > 0
          ? {
              ...(reply.replyToId ? { replyTo: reply.replyToId } : {}),
              ...(reply.replyInThread === true ? { replyInThread: true } : {}),
              ...(sdkMentions.length > 0 ? { mentions: sdkMentions } : {}),
            }
          : undefined;
      let providerMessageId;
      const sendOne = async (input) => {
        let sent;
        try {
          sent = await channel.send(reply.conversationId, input, replyOpts);
        } catch (error) {
          throw classifyFeishuError(error);
        }
        // replyTo anchors only the first outbound message of a multi-part reply.
        replyOpts = undefined;
        if (providerMessageId === undefined) {
          const messageId = sent?.messageId;
          if (typeof messageId === 'string' && messageId !== '') providerMessageId = messageId;
        }
      };
      const totalParts = (textPart ? 1 : 0) + attachmentInputs.length;
      let deliveredParts = 0;
      try {
        // markdown → post 消息（tag:'md' 原生渲染）；SDK 的 sendOneWithFallback
        // 在格式被拒时自动降级纯文本。
        if (textPart) {
          await sendOne({ markdown: reply.content });
          deliveredParts += 1;
        }
        for (const input of attachmentInputs) {
          await sendOne(input);
          deliveredParts += 1;
        }
      } catch (error) {
        if (deliveredParts === 0) throw error;
        // 部分已送达：明说已发几段，避免调用方按整条失败盲重发（用户会收到重复文本）
        const partial = new Error(
          `partial_delivery: ${deliveredParts} of ${totalParts} parts already delivered before failure — do not blindly resend; original error: ${error instanceof Error ? error.message : String(error)}`,
        );
        partial.name = 'PartialDeliveryError';
        throw partial;
      }
      // 回执 = provider 出站消息 id（SendResult.messageId），回复关联 L1 回锚面
      //（与入站 replyTo.messageId 同域）；无回执时如实缺省
      return providerMessageId !== undefined ? { providerMessageId } : {};
    },

    /** Health probe (Channel SPI): truth from the SDK WebSocket lifecycle when available. */
    status() {
      if (!channel) return { state: 'dormant', detail: 'not started' };
      const ws = typeof channel.getConnectionStatus === 'function' ? channel.getConnectionStatus() : undefined;
      if (!ws) return { state: 'running', detail: 'SDK connection status unavailable' };
      switch (ws.state) {
        case 'connected':
          return { state: 'running' };
        case 'connecting':
          return { state: 'degraded', detail: 'connecting to Feishu' };
        case 'reconnecting':
          return {
            state: 'degraded',
            detail: `reconnecting to Feishu (attempt ${ws.reconnectAttempts ?? 0})`,
          };
        case 'failed':
          return { state: 'degraded', detail: 'Feishu WebSocket connection failed' };
        case 'idle':
        default:
          return { state: 'dormant', detail: `Feishu connection ${ws.state ?? 'idle'}` };
      }
    },

    /** Management-surface picker source: recent inbound chats (most recent first). */
    async listConversations() {
      return normalizeRecentConversations(recentConversations);
    },

    async stop() {
      if (!channel) return;
      const current = channel;
      // Clear state only after disconnect succeeds; on failure the state is
      // retained so `stop()` can be retried and no second connection is ever
      // created over a live one.
      await current.disconnect();
      if (channel === current) {
        channel = null;
        handler = null;
      }
    },
  };
}

export default {
  id: 'feishu',
  register(api) {
    api.registerChannel('feishu', async (context) => {
      let lark;
      try {
        lark = await import('@larksuiteoapi/node-sdk');
      } catch (error) {
        const detail = error instanceof Error ? error.message : String(error);
        throw new Error(
          `feishu-channel: failed to load "@larksuiteoapi/node-sdk" (${detail}) — if the package is missing, run \`npm install\` in the plugin directory`,
        );
      }
      const stateDir = await api.ensureStateDir();
      return createFeishuChannelAdapter(context, lark, { stateDir });
    });
  },
};
