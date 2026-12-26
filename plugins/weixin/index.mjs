/**
 * weixin — Channel contribution `weixin` (WeChat ClawBot / iLink Bot API).
 *
 * Talks to Tencent's official iLink Bot API directly over plain HTTPS
 * (`ilinkai.weixin.qq.com`), same pattern as the feishu plugin: a thin,
 * dependency-free adapter over the Host ChannelAdapter SPI. No OpenClaw
 * involvement — the iLink protocol is WeChat's official Bot API surface;
 * the official OpenClaw plugin is only a reference implementation.
 *
 * Contract highlights (see README for sources):
 * - Login: POST /ilink/bot/get_bot_qrcode → scan → GET /ilink/bot/get_qrcode_status
 *   (8 states) → { bot_token, baseurl, ilink_bot_id, ilink_user_id }.
 * - Receive: POST {baseurl}/ilink/bot/getupdates (long polling) with a
 *   persisted cursor `get_updates_buf`; `errcode=-14` means the token died.
 * - Send: POST {baseurl}/ilink/bot/sendmessage carrying the inbound message's
 *   `context_token` (sensitive + time-boxed).
 *
 * Security: `context_token` never leaves this adapter — the SPI only sees
 * message ids. `bot_token` and the cursor are persisted to a chmod 600 state
 * file. Nothing sensitive is logged.
 */

import { execFileSync } from 'node:child_process';
import {
  mkdirSync,
  readFileSync,
  readdirSync,
  renameSync,
  statSync,
  writeFileSync,
  chmodSync,
  unlinkSync,
  existsSync,
} from 'node:fs';
import { readFile as readFileAsync, stat as statAsync } from 'node:fs/promises';
import { dirname, join } from 'node:path';
import {
  createCipheriv,
  createDecipheriv,
  createHash,
  randomUUID,
  randomBytes,
} from 'node:crypto';
import { homedir } from 'node:os';

/**
 * Upstream openclaw-weixin protocol generation we mirror. The server reads the
 * first three numbers of `base_info.channel_version` and the encoded
 * `iLink-App-ClientVersion` header and compares them with its own floor/ceiling
 * (below floor → unsupported; unparseable or above ceiling → 0.0.0). Follow the
 * latest published upstream version; `options.channelVersion` overrides without
 * a release when the server raises the floor.
 */
const ILINK_PROTOCOL_VERSION = '2.4.10';
const CHANNEL_VERSION_SUFFIX = 'octopi';
const BOT_AGENT = 'octopi-plugin-weixin/0.1.0';
const LOGIN_HOST = 'https://ilinkai.weixin.qq.com';
const DEFAULT_LOGIN_TIMEOUT_MS = 5 * 60 * 1000;
/** iLink media CDN base (protocol: https://novac2c.cdn.weixin.qq.com/c2c). */
const CDN_BASE_URL = 'https://novac2c.cdn.weixin.qq.com/c2c';
const INBOUND_DEFAULT_MAX_BYTES = 20 * 1024 * 1024;
const OUTBOUND_DEFAULT_MAX_BYTES = 100 * 1024 * 1024;
const INBOUND_DEFAULT_RETENTION_DAYS = 7;
const MAX_INBOUND_ATTACHMENTS = 10;
/** Per-user context_token persistence cap (latest-token map, oldest evicted). */
const MAX_CONTEXT_TOKENS = 200;
/** Inbound dedupe memory (W6): keep the most recent delivered message keys. */
const MAX_RECENT_INBOUND_IDS = 5000;
/** Quote cache (W7): upstream defaults — 30 days / 10000 entries; we cap at 5000. */
const MAX_QUOTE_CACHE = 5000;
const QUOTE_CACHE_TTL_MS = 30 * 24 * 60 * 60 * 1000;
/** m9: quote cache is loss-tolerant — debounce its sidecar writes. */
const QUOTE_CACHE_SAVE_DEBOUNCE_MS = 3000;
/** Typing tickets (W4): per-user getconfig cache. */
const TYPING_TICKET_TTL_MS = 10 * 60 * 1000;
const MAX_TYPING_TICKETS = 200;
const UPLOAD_MAX_ATTEMPTS = 3;
const DOWNLOAD_TIMEOUT_MS = 30_000;
const UPLOAD_TIMEOUT_MS = 120_000;

/**
 * 秘密状态文件（bot_token / cursor）必须只有当前用户可读。
 *
 * POSIX 上 `chmod 0600` 就是真实收紧。Windows 上 `chmod` 既不生效也不抛错（只切换
 * 只读位），所以必须改 ACL：`icacls /inheritance:r /grant:r <user>` —— 移除继承并只
 * 授予当前用户。示例里内联实现（不依赖 engine 内部模块），插件作者可以直接照抄。
 *
 * @param {string} filePath - 目标文件
 */
function restrictSecretFile(filePath) {
  try {
    chmodSync(filePath, 0o600);
  } catch {
    /* 非常规文件系统可能不支持 chmod；Windows 分支下面用 ACL 兜住 */
  }
  if (process.platform !== 'win32') return;
  // 分隔符用 charCode 构造：写成模板字符串里的反斜杠转义会被当作 `\$`，
  // 结果是字面量 `${process.env.USERNAME}` 传给 icacls（报 status 1332）。
  const sep = String.fromCharCode(92);
  const name = process.env.USERNAME;
  const domain = process.env.USERDOMAIN;
  const user = domain && name ? [domain, name].join(sep) : name;
  if (!user) {
    throw new Error(`cannot determine current user to restrict ${filePath} (USERNAME unset)`);
  }
  execFileSync('icacls', [filePath, '/inheritance:r', '/grant:r', `${user}:F`], {
    stdio: 'ignore',
    windowsHide: true,
  });
}

/** Encode "2.4.10" → 132106 (iLink client version encoding: 0x00MMNNPP decimal). */
export function encodeClientVersion(version) {
  const m = /^[vV]?(\d+)\.(\d+)\.(\d+)/.exec(String(version ?? '').trim());
  const major = m ? Number.parseInt(m[1], 10) : 0;
  const minor = m ? Number.parseInt(m[2], 10) : 0;
  const patch = m ? Number.parseInt(m[3], 10) : 0;
  return ((major & 0xff) << 16) | ((minor & 0xff) << 8) | (patch & 0xff);
}

/**
 * Build the wire `base_info.channel_version`. Upstream protocol: the value must
 * start with the upstream openclaw-weixin `major.minor.patch`; anything after
 * the third number is an ignored suffix — third-party hosts put their own
 * version there (e.g. `2.4.10/octopi`).
 */
export function buildChannelVersion(version, suffix = CHANNEL_VERSION_SUFFIX) {
  const m = /^[vV]?(\d+)\.(\d+)\.(\d+)/.exec(String(version ?? '').trim());
  if (!m) {
    throw new Error(
      `weixin-channel: invalid protocol version "${String(version)}" (expected major.minor.patch, e.g. "${ILINK_PROTOCOL_VERSION}")`,
    );
  }
  return `${m[1]}.${m[2]}.${m[3]}${suffix ? `/${suffix}` : ''}`;
}

/** Random X-WECHAT-UIN header value (per-POST freshness requirement). */
export function makeWechatUin() {
  return Buffer.from(String(randomBytes(4).readUInt32BE(0)), 'utf8').toString('base64');
}

/** Trusted-host rule for server-provided baseurl / redirect_host (HTTPS + weixin.qq.com). */
export function isTrustedHost(urlString) {
  let url;
  try {
    url = new URL(urlString);
  } catch {
    return false;
  }
  return url.protocol === 'https:' && (url.hostname === 'weixin.qq.com' || url.hostname.endsWith('.weixin.qq.com'));
}

const OPTION_KEYS = [
  'statePath',
  'verifyCode',
  'loginTimeoutMs',
  'allowHosts',
  'media',
  'channelVersion',
  'routeTag',
  'escapeMarkdownUnderscore',
];
const MEDIA_KEYS = ['maxInboundBytes', 'maxOutboundBytes', 'retentionDays'];

/** Parse and validate `options` from one channels entry. Fails loud. */
export function parseOptions(raw, defaultStatePath = join(process.env.OCTOPI_HOME ?? join(homedir(), '.octopi'), 'credentials', 'weixin-clawbot-state.json')) {
  const opts = raw && typeof raw === 'object' && !Array.isArray(raw) ? raw : {};
  const unknown = Object.keys(opts).filter((k) => !OPTION_KEYS.includes(k));
  if (unknown.length > 0) {
    throw new Error(`weixin-channel: unknown option(s): ${unknown.join(', ')}`);
  }
  if (opts.statePath !== undefined && (typeof opts.statePath !== 'string' || opts.statePath.length === 0)) {
    throw new Error('weixin-channel: options.statePath must be a non-empty string');
  }
  if (opts.verifyCode !== undefined && (typeof opts.verifyCode !== 'string' || !/^\d+$/.test(opts.verifyCode))) {
    throw new Error('weixin-channel: options.verifyCode must be a numeric string (the pairing code shown on the phone)');
  }
  if (opts.loginTimeoutMs !== undefined && (typeof opts.loginTimeoutMs !== 'number' || opts.loginTimeoutMs <= 0)) {
    throw new Error('weixin-channel: options.loginTimeoutMs must be a positive number');
  }
  if (opts.allowHosts !== undefined) {
    // May widen trust beyond *.weixin.qq.com; https is still enforced at use
    // time by isAcceptableHost (review #14).
    if (!Array.isArray(opts.allowHosts) || opts.allowHosts.some((h) => typeof h !== 'string' || h.length === 0)) {
      throw new Error('weixin-channel: options.allowHosts must be an array of non-empty host names');
    }
  }
  if (
    opts.channelVersion !== undefined &&
    (typeof opts.channelVersion !== 'string' || !/^[vV]?\d+\.\d+\.\d+/.test(opts.channelVersion.trim()))
  ) {
    throw new Error(
      'weixin-channel: options.channelVersion must start with major.minor.patch (the upstream openclaw-weixin version, e.g. "2.4.10")',
    );
  }
  if (opts.routeTag !== undefined && (typeof opts.routeTag !== 'string' || opts.routeTag.trim() === '')) {
    throw new Error('weixin-channel: options.routeTag must be a non-empty string');
  }
  if (
    opts.escapeMarkdownUnderscore !== undefined &&
    typeof opts.escapeMarkdownUnderscore !== 'boolean'
  ) {
    throw new Error('weixin-channel: options.escapeMarkdownUnderscore must be a boolean');
  }
  const mediaRaw = opts.media ?? {};
  if (typeof mediaRaw !== 'object' || Array.isArray(mediaRaw) || mediaRaw === null) {
    throw new Error('weixin-channel: options.media must be an object');
  }
  const unknownMedia = Object.keys(mediaRaw).filter((k) => !MEDIA_KEYS.includes(k));
  if (unknownMedia.length > 0) {
    throw new Error(`weixin-channel: unknown media option(s): ${unknownMedia.join(', ')}`);
  }
  if (
    mediaRaw.maxInboundBytes !== undefined &&
    (typeof mediaRaw.maxInboundBytes !== 'number' ||
      !Number.isFinite(mediaRaw.maxInboundBytes) ||
      mediaRaw.maxInboundBytes <= 0)
  ) {
    throw new Error('weixin-channel: options.media.maxInboundBytes must be a positive number');
  }
  if (
    mediaRaw.maxOutboundBytes !== undefined &&
    (typeof mediaRaw.maxOutboundBytes !== 'number' ||
      !Number.isFinite(mediaRaw.maxOutboundBytes) ||
      mediaRaw.maxOutboundBytes <= 0)
  ) {
    throw new Error('weixin-channel: options.media.maxOutboundBytes must be a positive number');
  }
  if (
    mediaRaw.retentionDays !== undefined &&
    (typeof mediaRaw.retentionDays !== 'number' ||
      !Number.isFinite(mediaRaw.retentionDays) ||
      mediaRaw.retentionDays < 0)
  ) {
    throw new Error('weixin-channel: options.media.retentionDays must be a non-negative number');
  }
  return {
    statePath: opts.statePath ?? defaultStatePath,
    verifyCode: opts.verifyCode,
    loginTimeoutMs: opts.loginTimeoutMs ?? DEFAULT_LOGIN_TIMEOUT_MS,
    allowHosts: opts.allowHosts ?? [],
    channelVersion: (opts.channelVersion ?? ILINK_PROTOCOL_VERSION).trim(),
    routeTag: opts.routeTag?.trim(),
    escapeMarkdownUnderscore: opts.escapeMarkdownUnderscore === true,
    media: {
      maxInboundBytes: mediaRaw.maxInboundBytes ?? INBOUND_DEFAULT_MAX_BYTES,
      maxOutboundBytes: mediaRaw.maxOutboundBytes ?? OUTBOUND_DEFAULT_MAX_BYTES,
      retentionDays: mediaRaw.retentionDays ?? INBOUND_DEFAULT_RETENTION_DAYS,
    },
  };
}

/**
 * Map one iLink inbound message to the Host ChannelMessage SPI.
 *
 * @param channelName - Host channel id (must equal adapter.name)
 * @param msg - WeixinMessage from getupdates
 * @param contextTokens - internal message_id → context_token sink ({set}; never exposed)
 * @returns Host ChannelMessage, or null when the message is not forwardable
 *   (bot's own message, non-text-only content) — never fabricated
 */
/** Cap for the recent-conversations picker source (state file field). */
const RECENT_CONVERSATIONS_MAX = 20;

/**
 * Normalize a persisted recent-conversations list: keep only valid entries,
 * dedupe by conversationId (first occurrence wins), cap at `max`.
 * @param {unknown} raw - parsed state field (may be absent/corrupt)
 * @param {number} [max] - cap
 * @returns {{conversationId: string, lastSeenMs: number}[]}
 */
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

/**
 * Record a conversation sighting: most recent first, dedup by id, capped.
 * Mutates and returns `list` in place.
 * @param {{conversationId: string, lastSeenMs: number}[]} list
 * @param {string} conversationId
 * @param {number} lastSeenMs
 * @param {number} [max]
 */
export function rememberConversationIn(list, conversationId, lastSeenMs, max = RECENT_CONVERSATIONS_MAX) {
  if (typeof conversationId !== 'string' || conversationId === '') return list;
  const idx = list.findIndex((c) => c.conversationId === conversationId);
  if (idx >= 0) list.splice(idx, 1);
  list.unshift({ conversationId, lastSeenMs });
  if (list.length > max) list.length = max;
  return list;
}

/**
 * Normalize persisted per-user context_token map
 * (`{ [userId]: token | { token, updatedAt } }`) → `{ [userId]: { token, updatedAt } }`.
 * Keeps the newest `max` entries; corrupt entries are dropped.
 */
export function normalizeContextTokens(raw, max = MAX_CONTEXT_TOKENS) {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return {};
  const entries = [];
  for (const [userId, value] of Object.entries(raw)) {
    if (typeof userId !== 'string' || userId === '') continue;
    const token = typeof value === 'string' ? value : typeof value?.token === 'string' ? value.token : '';
    const updatedAt =
      typeof value === 'object' && value !== null && typeof value.updatedAt === 'number'
        ? value.updatedAt
        : 0;
    if (token === '') continue;
    entries.push({ userId, token, updatedAt });
  }
  entries.sort((a, b) => b.updatedAt - a.updatedAt);
  const out = {};
  for (const e of entries.slice(0, max)) out[e.userId] = { token: e.token, updatedAt: e.updatedAt };
  return out;
}

/** Record the latest context_token for one user (mutates `map`; oldest evicted over cap). */
export function rememberUserTokenIn(map, userId, token, updatedAt = Date.now(), max = MAX_CONTEXT_TOKENS) {
  if (typeof userId !== 'string' || userId === '' || typeof token !== 'string' || token === '') return map;
  delete map[userId];
  map[userId] = { token, updatedAt };
  const keys = Object.keys(map);
  if (keys.length > max) {
    keys.sort((a, b) => (map[a].updatedAt ?? 0) - (map[b].updatedAt ?? 0));
    for (const k of keys.slice(0, keys.length - max)) delete map[k];
  }
  return map;
}

/** Normalize persisted inbound dedupe keys (dedupe, keep the newest `max`). */
export function normalizeRecentInboundIds(raw, max = MAX_RECENT_INBOUND_IDS) {
  if (!Array.isArray(raw)) return [];
  // Keep the latest occurrence order (oldest → newest) so recency survives dedupe.
  const order = new Map();
  for (const value of raw) {
    if (typeof value !== 'string' || value === '') continue;
    order.delete(value);
    order.set(value, true);
  }
  const out = [...order.keys()];
  return out.length > max ? out.slice(-max) : out;
}

/** Record a delivered inbound key (mutates `list`; oldest evicted over cap). */
export function rememberInboundIdIn(list, key, max = MAX_RECENT_INBOUND_IDS) {
  if (typeof key !== 'string' || key === '') return list;
  const idx = list.indexOf(key);
  if (idx >= 0) list.splice(idx, 1);
  list.push(key);
  if (list.length > max) list.splice(0, list.length - max);
  return list;
}

/** Normalize persisted pending inbound journal entries (W6 crash recovery). */
export function normalizeInboundJournal(raw) {
  if (!Array.isArray(raw)) return [];
  const out = [];
  for (const entry of raw) {
    if (!entry || typeof entry !== 'object' || Array.isArray(entry)) continue;
    if (typeof entry.jid !== 'string' || entry.jid === '') continue;
    if (typeof entry.key !== 'string' || entry.key === '') continue;
    if (!entry.msg || typeof entry.msg !== 'object') continue;
    out.push({ jid: entry.jid, key: entry.key, msg: entry.msg });
  }
  return out;
}

function quoteKey(senderId, messageId) {
  return `${senderId}:${messageId}`;
}

/** Normalize persisted quote cache (drop corrupt/expired entries, keep the newest `max`). */
export function normalizeQuoteCache(raw, max = MAX_QUOTE_CACHE, nowMs = Date.now()) {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return {};
  const entries = [];
  for (const [key, value] of Object.entries(raw)) {
    if (typeof key !== 'string' || key === '' || !value || typeof value !== 'object') continue;
    const text = typeof value.text === 'string' ? value.text : '';
    const ts = typeof value.ts === 'number' && Number.isFinite(value.ts) ? value.ts : 0;
    if (text === '' || ts <= 0) continue;
    if (nowMs - ts > QUOTE_CACHE_TTL_MS) continue;
    entries.push([key, { text, ts }]);
  }
  entries.sort((a, b) => a[1].ts - b[1].ts);
  const out = {};
  for (const [key, value] of entries.slice(-max)) out[key] = value;
  return out;
}

/**
 * Remember the text of an inbound message under one or more ids (W7 quote
 * cache). Mutates `cache`; oldest entries evicted over cap.
 */
export function rememberQuoteIn(cache, senderId, messageIds, text, ts = Date.now(), max = MAX_QUOTE_CACHE) {
  if (!cache || typeof senderId !== 'string' || senderId === '') return cache;
  if (typeof text !== 'string' || text.trim() === '') return cache;
  for (const id of messageIds) {
    if (id === undefined || id === null || String(id).trim() === '') continue;
    const key = quoteKey(senderId, String(id).trim());
    delete cache[key];
    cache[key] = { text, ts };
  }
  const keys = Object.keys(cache);
  if (keys.length > max) {
    keys.sort((a, b) => (cache[a]?.ts ?? 0) - (cache[b]?.ts ?? 0));
    for (const k of keys.slice(0, keys.length - max)) delete cache[k];
  }
  return cache;
}

/** Look up quoted text by the referenced message id (W7; sender-scoped). */
export function lookupQuoteIn(cache, senderId, messageId) {
  if (!cache || typeof senderId !== 'string' || senderId === '') return undefined;
  if (messageId === undefined || messageId === null || String(messageId).trim() === '') return undefined;
  const entry = cache[quoteKey(senderId, String(messageId).trim())];
  if (!entry || typeof entry.text !== 'string' || entry.text === '') return undefined;
  if (Date.now() - (entry.ts ?? 0) > QUOTE_CACHE_TTL_MS) return undefined;
  return entry.text;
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

/** Sniff common image magic bytes → MIME (undefined when unknown). */
export function sniffImageMime(buf) {
  if (!buf || buf.length < 4) return undefined;
  if (buf[0] === 0x89 && buf[1] === 0x50 && buf[2] === 0x4e && buf[3] === 0x47) return 'image/png';
  if (buf[0] === 0xff && buf[1] === 0xd8 && buf[2] === 0xff) return 'image/jpeg';
  if (buf[0] === 0x47 && buf[1] === 0x49 && buf[2] === 0x46) return 'image/gif';
  if (buf.length >= 12 && buf.toString('ascii', 0, 4) === 'RIFF' && buf.toString('ascii', 8, 12) === 'WEBP') {
    return 'image/webp';
  }
  return undefined;
}

const EXT_MIME = {
  '.png': 'image/png',
  '.jpg': 'image/jpeg',
  '.jpeg': 'image/jpeg',
  '.gif': 'image/gif',
  '.webp': 'image/webp',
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

export function guessMime(name, type, buf) {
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
      log.warn?.(`weixin: inbound cleanup skipped ${name}: ${error instanceof Error ? error.message : String(error)}`);
    }
  }
}

/**
 * Read a fetch Response body with a hard byte cap: Content-Length pre-check +
 * streaming accumulation (cancels the stream the moment the cap is exceeded),
 * so an oversize/hostile CDN response never lands fully in memory.
 */
export async function readBodyWithCap(res, limit, label) {
  const declared = Number(res.headers?.get?.('content-length'));
  if (Number.isFinite(declared) && declared > limit) {
    void res.body?.cancel?.().catch(() => {});
    throw new Error(`${label}: response too large (content-length ${declared} > ${limit})`);
  }
  if (!res.body || typeof res.body.getReader !== 'function') {
    const buf = Buffer.from(await res.arrayBuffer());
    if (buf.length > limit) throw new Error(`${label}: response too large (${buf.length} > ${limit})`);
    return buf;
  }
  const reader = res.body.getReader();
  const chunks = [];
  let total = 0;
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    total += value.byteLength;
    if (total > limit) {
      await reader.cancel().catch(() => {});
      throw new Error(`${label}: response too large (> ${limit} bytes)`);
    }
    chunks.push(Buffer.from(value));
  }
  return Buffer.concat(chunks);
}

/**
 * W10 opt-in helper: WeChat renders `_` as italic markers; replace ASCII `_`
 * with full-width `＿` outside inline-code spans and fenced code blocks.
 */
export function escapeUnderscoreForWeixin(text) {
  if (typeof text !== 'string' || !text.includes('_')) return text;
  let out = '';
  let i = 0;
  while (i < text.length) {
    if (text.startsWith('```', i)) {
      const end = text.indexOf('```', i + 3);
      if (end === -1) return out + text.slice(i);
      out += text.slice(i, end + 3);
      i = end + 3;
      continue;
    }
    if (text[i] === '`') {
      const end = text.indexOf('`', i + 1);
      if (end === -1) {
        out += text.slice(i).replaceAll('_', '＿');
        break;
      }
      out += text.slice(i, end + 1);
      i = end + 1;
      continue;
    }
    out += text[i] === '_' ? '＿' : text[i];
    i += 1;
  }
  return out;
}

/** AES-128-ECB (PKCS#7 padding is Node's default for block ciphers). */
export function aesEcbEncrypt(plaintext, key) {
  const cipher = createCipheriv('aes-128-ecb', key, null);
  return Buffer.concat([cipher.update(plaintext), cipher.final()]);
}

export function aesEcbDecrypt(ciphertext, key) {
  const decipher = createDecipheriv('aes-128-ecb', key, null);
  return Buffer.concat([decipher.update(ciphertext), decipher.final()]);
}

/** Ciphertext size after AES-128-ECB with PKCS#7 padding. */
export function aesEcbPaddedSize(plaintextSize) {
  return Math.ceil((plaintextSize + 1) / 16) * 16;
}

/**
 * Parse CDNMedia.aes_key: base64 of 16 raw bytes OR base64 of a 32-char hex
 * string (protocol accepted encodings).
 */
export function parseAesKeyBase64(aesKeyBase64) {
  const decoded = Buffer.from(String(aesKeyBase64 ?? ''), 'base64');
  if (decoded.length === 16) return decoded;
  if (decoded.length === 32 && /^[0-9a-fA-F]{32}$/.test(decoded.toString('ascii'))) {
    return Buffer.from(decoded.toString('ascii'), 'hex');
  }
  throw new Error(
    `weixin-channel: aes_key must decode to 16 raw bytes or a 32-char hex string, got ${decoded.length} bytes`,
  );
}

/** Parse a raw 32-char hex AES key (e.g. image_item.aeskey). */
export function parseAesKeyHex(hex) {
  const value = String(hex ?? '');
  if (!/^[0-9a-fA-F]{32}$/.test(value)) {
    throw new Error('weixin-channel: invalid hex aeskey (expected 32 hex characters)');
  }
  return Buffer.from(value, 'hex');
}

/**
 * iLink 消息 id（message_id/msg_id/svr_id）是 uint64，float64 解析在 >2^53 失真
 * （协议文档明示；实例 18446744073709551615 就是反例）——而这些 id 正是回复关联
 * L1 的锚点，必须逐位精确。解析前把这些键的裸数值引号化为字符串。
 * 扫描感知字符串边界：text_item 正文里出现 `"message_id":123` 字样不会被误改。
 *
 * @param {string} raw - 响应原文
 * @returns {Record<string, unknown>} 解析结果（id 键已保真为字符串）
 */
export function parseJsonPreservingIds(raw) {
  // 负向前瞻：值必须是纯整数（浮点/指数形态不匹配——原样保留数值语义，绝不截断出坏 JSON）；
  // `(0|[1-9]\d*)` 拒前导零（JSON 非法形态）——畸形 body 留给 JSON.parse 如实 fail，
  // 不静默修复（review L1：坏输入变好输入也是掩盖）
  const KEY_RE = /"(message_id|msg_id|svr_id)"\s*:\s*(0|[1-9]\d*)(?![.\deE])/y;
  let out = '';
  let i = 0;
  let inStr = false;
  while (i < raw.length) {
    const ch = raw[i];
    if (inStr) {
      if (ch === '\\') {
        out += ch + (raw[i + 1] ?? '');
        i += 2;
        continue;
      }
      if (ch === '"') inStr = false;
      out += ch;
      i += 1;
      continue;
    }
    if (ch === '"') {
      KEY_RE.lastIndex = i;
      const m = KEY_RE.exec(raw);
      if (m) {
        out += `"${m[1]}":"${m[2]}"`;
        i += m[0].length;
        continue;
      }
      inStr = true;
      out += ch;
      i += 1;
      continue;
    }
    out += ch;
    i += 1;
  }
  return JSON.parse(out);
}

/** Inbound media item types (2=image, 3=voice, 4=file, 5=video). */
const INBOUND_MEDIA_TYPES = new Set([2, 4, 5]);

/**
 * The downloadable media items of an inbound message (image/file/video; voice
 * rides on its transcript text and is not downloaded — see README known limits).
 */
export function extractInboundMediaItems(msg) {
  const items = Array.isArray(msg?.item_list) ? msg.item_list : [];
  return items.filter((it) => it && INBOUND_MEDIA_TYPES.has(it.type)).slice(0, MAX_INBOUND_ATTACHMENTS);
}

export function toChannelMessage(channelName, msg, contextTokens) {
  if (msg.message_type !== 1) return null; // 2 = the bot's own message (loop guard)
  // Group messaging is unverified against live traffic — the reply target for
  // group messages is ambiguous (sender vs chat), so v1 skips them explicitly
  // instead of silently mis-delivering a DM to the sender (review #23).
  if (msg.group_id) return null;
  const items = Array.isArray(msg.item_list) ? msg.item_list : [];
  const texts = items
    .map((it) => {
      if (it?.type === 1 && typeof it.text_item?.text === 'string') return it.text_item.text;
      // voice_item.text carries WeChat's speech-to-text transcript when present
      if (it?.type === 3 && typeof it.voice_item?.text === 'string') return it.voice_item.text;
      return null;
    })
    .filter((t) => typeof t === 'string');
  const content = texts.join('\n').trim();
  const hasMedia = extractInboundMediaItems(msg).length > 0;
  if (!content && !hasMedia) return null; // empty — skipped, never given placeholder text
  if (typeof msg.context_token === 'string' && msg.context_token.length > 0 && msg.message_id !== undefined) {
    contextTokens.set(String(msg.message_id), msg.context_token);
  }
  // 回复关联锚点（arch/outbound-messaging.md §2）：引用回复的 ref_msg 是 item 的
  // 可选字段（协议原文：corespeed-io/wechatbot docs/protocol.md，2026-12 核实）。
  // svr_id / message_item.msg_id = 被引消息 id（收发均可，svr_id 优先）——与出站
  // 回执 message_id 同域，L1 直连；message_item.text_item.text = 被引全文（老客户端
  // 兜底）。新客户端常只发 id 不带文本。**社区形状**（协议原文无载，仅兜底进
  // quotedText 不作 id 源，review L7）：`ref.text_item.text`（SiverKing 裸调示例）、
  // 平铺 `ref.text`（weilink RefMessage）。partial_text 仅片段语义不重建（give-up）
  // ——id 缺失且无全文时不给 replyTo，关联器如实走 unlinked，不猜。
  const ref = items.map((it) => (it && typeof it === 'object' ? it.ref_msg : undefined)).find((r) => r && typeof r === 'object');
  let replyTo;
  if (ref) {
    // svr_id 优先（协议：wins when both are present）；逐个判**有效**再回退——
    // 空串/0/非标量是缺省占位不是 id（review M3：`??` 不挡空串，会吞掉 msg_id 回落）
    const rawId = [ref.svr_id, ref.message_item?.msg_id].find(
      (v) =>
        (typeof v === 'string' && v.trim() !== '') ||
        (typeof v === 'number' && Number.isFinite(v) && v !== 0),
    );
    const quoted = [ref.message_item?.text_item?.text, ref.text_item?.text, ref.text].find(
      (t) => typeof t === 'string' && t.trim() !== '',
    );
    const messageId = rawId !== undefined ? String(rawId).trim() : undefined;
    if (messageId !== undefined || quoted !== undefined) {
      replyTo = {
        ...(messageId !== undefined ? { messageId } : {}),
        ...(quoted !== undefined ? { quotedText: quoted.trim() } : {}),
      };
    }
  }
  return {
    id: String(msg.message_id ?? msg.client_id ?? ''),
    channel: channelName,
    senderId: String(msg.from_user_id ?? ''),
    content,
    // from_user_id doubles as the reply target (sendmessage.to_user_id), which
    // keeps ChannelReply.conversationId directly actionable; the iLink
    // session id is preserved in metadata for conversation-scoped tooling.
    conversationId: String(msg.from_user_id ?? ''),
    timestamp: typeof msg.create_time_ms === 'number' ? msg.create_time_ms : Date.now(),
    ...(replyTo ? { replyTo } : {}),
    metadata: {
      ...(msg.session_id ? { sessionId: msg.session_id } : {}),
      ...(msg.group_id ? { groupId: msg.group_id } : {}),
    },
  };
}

/**
 * Build a ChannelAdapter over an injectable transport.
 *
 * @param ctx - PluginChannelFactoryContext from the Host ({channelName, apiKey, options})
 * @param deps - { fetch, logger?, now?, randomId? } — injectable for tests
 * @returns Host ChannelAdapter bound to ctx.channelName
 */
export function createWeixinChannelAdapter(ctx, deps) {
  const options = parseOptions(ctx.options, deps?.defaultStatePath);
  /** Wire value for `base_info.channel_version` (upstream version + ignore suffix). */
  const wireChannelVersion = buildChannelVersion(options.channelVersion);
  // 多实例隔离：vault 里的 bot_token 按渠道实例分 key——共享 key 会让第二个
  // 微信 bot 配对时覆盖第一个的 token（同插件共享 secrets namespace）。
  const tokenSecretKey = `bot_token.${ctx.channelName}`;
  // 单实例时代写过共享 key 'bot_token'：仅旧 weixin 实例可收养（读到即迁移）
  const legacySecretKey = ctx.channelName === 'weixin' ? 'bot_token' : null;
  const secrets = deps?.secrets ?? null;
  const doFetch = deps?.fetch ?? globalThis.fetch;
  if (typeof doFetch !== 'function') {
    throw new Error('weixin-channel: no fetch implementation available (Node.js 18+ required)');
  }
  const log = deps?.logger ?? console;
  const now = deps?.now ?? (() => Date.now());
  const randomId = deps?.randomId ?? (() => randomUUID());
  /**
   * Abort-aware sleep: the default implementation sleeps in slices so
   * stop()/shutdown is never parked in a long backoff (review #2). Tests may
   * inject an instant timer instead.
   */
  const sleep = deps?.sleep ?? (async (ms, signal) => {
    const deadline = Date.now() + ms;
    while (Date.now() < deadline) {
      if (signal?.aborted) return;
      await new Promise((r) => setTimeout(r, Math.min(250, deadline - Date.now())));
    }
  });

  /** @type {Map<string, string>} message_id → context_token (in-memory only) */
  const contextTokens = new Map();
  const CONTEXT_TOKEN_CAP = 1000;
  /** @type {Map<string, {ticket: string, fetchedAt: number}>} user id → typing ticket */
  const typingTickets = new Map();
  /** Serializes start→stop typing requests so the cancel never races ahead. */
  let typingChain = Promise.resolve();
  /** Inbound media download dir (plugin stateDir/inbound); null when no stateDir injected. */
  const stateDir = typeof deps?.stateDir === 'string' && deps.stateDir ? deps.stateDir : null;
  const inboundDir = stateDir ? join(stateDir, 'inbound') : null;

  let handler = null;
  let running = false;
  let stopping = false;
  let pairingActive = false;
  let pollAbort = null;
  let pollLoopPromise = null;
  /** Consecutive poll failures and last error — surfaced by status() (P6-2). */
  let pollFailures = 0;
  let lastPollError = null;
  /** Server-adaptive long-poll timeout hint (review #16). */
  let pollHintMs = undefined;
  /** @type {{bot_token: string, baseurl: string, ilink_bot_id?: string, ilink_user_id?: string, get_updates_buf?: string, recent_conversations?: {conversationId: string, lastSeenMs: number}[], context_tokens?: Record<string, {token: string, updatedAt: number}>, inbound_journal?: {jid: string, key: string, msg: Record<string, unknown>}[], recent_inbound_ids?: string[], quote_cache?: Record<string, {text: string, ts: number}>} | null} */
  let session = null;

  // ── state persistence ──
  // Runtime state (baseurl, ids, cursor) lives in the state file (chmod 600).
  // bot_token lives in the Host credentials vault via `deps.secrets`
  // (api.secrets); without secrets injection the token stays in the file
  // (legacy single-file mode, e.g. standalone testing).
  /** Token currently persisted in the vault — skipped on cursor-only saves. */
  let persistedToken = null;
  /**
   * Vault degradation reported once per process (review T3a follow-up): a
   * missing OCTOPI_CREDENTIALS_KEY makes every vault write fail, which used
   * to log on every state save and bury the log. One loud report per
   * process, then stay quiet — the degraded mode itself is unchanged.
   */
  let vaultDegradationReported = false;
  function reportVaultDegraded(direction, error) {
    if (vaultDegradationReported) return;
    vaultDegradationReported = true;
    log.error(
      `weixin: vault ${direction} failed (${String(error)}); ` +
        'bot_token stays in the state file (0600). ' +
        'Set OCTOPI_CREDENTIALS_KEY or OCTOPI_CREDENTIALS_KEY_FILE to enable vault storage. ' +
        'This message is reported once per process.',
    );
  }
  /** Trusted-host gate used everywhere a server-provided URL is adopted. */
  function isAcceptableHost(urlString) {
    let url;
    try {
      url = new URL(String(urlString));
    } catch {
      return false;
    }
    if (url.protocol !== 'https:') return false;
    return isTrustedHost(url.toString()) || options.allowHosts.includes(url.hostname);
  }
  /**
   * Adopt server-provided credentials; validates BOTH token and host (review #6).
   *
   * @param data - credentials payload (state file or pairing response)
   * @param fallbackBuf - cursor fallback (optional)
   * @param opts.keepContextTokens - true only for state-file loads; a fresh
   *   re-login (pairing response, no `context_tokens` field) clears the map per
   *   protocol ("clear on re-login").
   */
  async function adoptCredentials(data, fallbackBuf, opts = {}) {
    if (!data || typeof data.bot_token !== 'string' || data.bot_token.length === 0) {
      throw new Error('weixin-channel: pairing response missing bot_token');
    }
    if (!isAcceptableHost(data.baseurl)) {
      throw new Error('weixin-channel: refusing untrusted baseurl from pairing/state');
    }
    session = {
      bot_token: data.bot_token,
      baseurl: String(data.baseurl).replace(/\/+$/, ''),
      ilink_bot_id: data.ilink_bot_id,
      ilink_user_id: data.ilink_user_id,
      get_updates_buf:
        typeof fallbackBuf === 'string' ? fallbackBuf
          : typeof data.get_updates_buf === 'string' ? data.get_updates_buf
            : '',
      // 最近会话随状态走：显式带字段（loadState 从文件来）用它；重登路径（服务端
      // 配对响应无此字段）保留内存现状——缺字段≠清空授权，历史会话不因重登蒸发
      recent_conversations: normalizeRecentConversations(
        data.recent_conversations !== undefined ? data.recent_conversations : session?.recent_conversations,
      ),
      // context_token 按用户持久化（协议：cache per user / persist across restarts /
      // clear on re-login）。loadState 传 keepContextTokens；重登路径清空。
      context_tokens: normalizeContextTokens(
        data.context_tokens !== undefined
          ? data.context_tokens
          : opts.keepContextTokens
            ? session?.context_tokens
            : {},
      ),
      // W6/W7 本地状态：跨重启/重登保留（去重与已收文本缓存与账号安全无关）
      inbound_journal: normalizeInboundJournal(
        data.inbound_journal !== undefined ? data.inbound_journal : session?.inbound_journal,
      ),
      recent_inbound_ids: normalizeRecentInboundIds(
        data.recent_inbound_ids !== undefined ? data.recent_inbound_ids : session?.recent_inbound_ids,
      ),
      quote_cache: normalizeQuoteCache(
        data.quote_cache !== undefined ? data.quote_cache : session?.quote_cache,
      ),
    };
    contextTokens.clear();
    typingTickets.clear();
    await saveState();
  }
  async function loadState() {
    try {
      const parsed = JSON.parse(readFileSync(options.statePath, 'utf8'));
      // Legacy single-file state carries bot_token inline; vault state keeps
      // it in the secrets namespace (the migrate path below adopts and rewrites).
      const fileToken = typeof parsed?.bot_token === 'string' ? parsed.bot_token : null;
      let vaultToken = null;
      if (secrets) {
        try {
          vaultToken = await secrets.get(tokenSecretKey);
          if ((vaultToken === null || vaultToken === '') && legacySecretKey !== null) {
            // 单实例时代共享 key 的收养：读到即迁 per-instance key 并删旧 key
            const legacyToken = await secrets.get(legacySecretKey);
            if (typeof legacyToken === 'string' && legacyToken !== '') {
              await secrets.set(tokenSecretKey, legacyToken);
              await secrets.delete(legacySecretKey).catch(() => {});
              vaultToken = legacyToken;
            }
          }
        } catch (error) {
          // Vault unreadable (e.g. master key not configured): surface the real
          // cause instead of pretending "not paired", and fall back to an
          // inline token so the channel keeps working.
          reportVaultDegraded('read', error);
        }
      }
      const token = vaultToken ?? fileToken;
      if (parsed && typeof token === 'string' && typeof parsed.baseurl === 'string') {
        // m9: quote cache lives in a debounced sidecar (legacy state files may
        // still carry it inline — fall back to that on migration).
        let sidecarQuoteCache;
        try {
          sidecarQuoteCache = JSON.parse(readFileSync(`${options.statePath}.quotes.json`, 'utf8'));
        } catch {
          /* missing/corrupt sidecar → fall back to inline quote_cache */
        }
        // A tampered state file must never point the bot token at an
        // arbitrary host — validate before trusting (review #6/#24).
        await adoptCredentials(
          {
            ...parsed,
            bot_token: token,
            ...(sidecarQuoteCache !== undefined
              ? { quote_cache: sidecarQuoteCache }
              : parsed.quote_cache !== undefined
                ? { quote_cache: parsed.quote_cache }
                : {}),
          },
          undefined,
          { keepContextTokens: true },
        );
        return session;
      }
    } catch (error) {
      if (error instanceof Error && error.message.startsWith('weixin-channel:')) throw error;
      /* missing/corrupt state → fresh login */
    }
    return null;
  }
  let saveChain = Promise.resolve();
  /** Serialize state writes: each caller persists the latest session at its turn. */
  function saveState() {
    saveChain = saveChain.then(() => saveStateNow(), () => saveStateNow());
    return saveChain;
  }
  const quoteCachePath = `${options.statePath}.quotes.json`;
  let quoteSaveTimer = null;
  /** m9: persist the loss-tolerant quote cache in its own sidecar (debounced). */
  function writeQuoteCacheNow() {
    if (!session) return;
    try {
      mkdirSync(dirname(quoteCachePath), { recursive: true, mode: 0o700 });
      const tmp = `${quoteCachePath}.${process.pid}.tmp`;
      writeFileSync(tmp, JSON.stringify(session.quote_cache ?? {}), { mode: 0o600 });
      restrictSecretFile(tmp);
      renameSync(tmp, quoteCachePath);
      restrictSecretFile(quoteCachePath);
    } catch (error) {
      log.warn?.(
        `weixin-channel: quote cache save failed: ${error instanceof Error ? error.message : String(error)}`,
      );
    }
  }
  function scheduleQuoteCacheSave() {
    if (quoteSaveTimer) return;
    quoteSaveTimer = setTimeout(() => {
      quoteSaveTimer = null;
      writeQuoteCacheNow();
    }, QUOTE_CACHE_SAVE_DEBOUNCE_MS);
    quoteSaveTimer.unref?.();
  }
  function flushQuoteCacheSave() {
    if (quoteSaveTimer) {
      clearTimeout(quoteSaveTimer);
      quoteSaveTimer = null;
    }
    writeQuoteCacheNow();
  }

  async function saveStateNow() {
    if (!session) return;
    const { bot_token: token, quote_cache: _quoteCache, ...runtime } = session;
    // Vault first: only after the vault has accepted the token may the file
    // drop it. If the vault write fails, the token stays inline (legacy form)
    // and the failure is logged loudly — never a silent token loss.
    if (secrets && token !== persistedToken) {
      try {
        await secrets.set(tokenSecretKey, token);
        persistedToken = token;
      } catch (error) {
        reportVaultDegraded('write', error);
      }
    }
    const vaulted = Boolean(secrets) && persistedToken === token;
    mkdirSync(dirname(options.statePath), { recursive: true, mode: 0o700 });
    const persisted = vaulted ? runtime : { ...runtime, ...(token === undefined ? {} : { bot_token: token }) };
    const payload = `${JSON.stringify(persisted)}\n`;
    // Atomic replace (W6): a crash mid-write must never leave a truncated
    // cursor/journal — write the sibling temp file, tighten it, then rename.
    const tmpPath = `${options.statePath}.${process.pid}.tmp`;
    writeFileSync(tmpPath, payload, { mode: 0o600 });
    restrictSecretFile(tmpPath);
    renameSync(tmpPath, options.statePath);
    restrictSecretFile(options.statePath);
  }

  // ── HTTP plumbing ──
  function businessHeaders(token, method) {
    // GET uses only the two app headers (protocol §3); POST adds auth metadata.
    return {
      'iLink-App-Id': 'bot',
      'iLink-App-ClientVersion': String(encodeClientVersion(options.channelVersion)),
      ...(options.routeTag ? { SKRouteTag: options.routeTag } : {}),
      ...(method === 'GET'
        ? {}
        : {
            'Content-Type': 'application/json',
            AuthorizationType: 'ilink_bot_token',
            'X-WECHAT-UIN': makeWechatUin(),
            ...(token ? { Authorization: `Bearer ${token}` } : {}),
          }),
    };
  }
  function baseInfo() {
    return { base_info: { channel_version: wireChannelVersion, bot_agent: BOT_AGENT } };
  }
  /** Normalize a server-provided base URL and join a path (no `//path` drift). */
  function apiUrl(base, path) {
    const url = new URL(path, `${String(base).replace(/\/+$/, '')}/`);
    if (options.routeTag) url.searchParams.set('_cradle_hostname', `g${options.routeTag}`);
    return url.toString();
  }
  async function requestJson(method, url, body, { token, signal, timeoutMs = 15_000 } = {}) {
    // Every call gets a timeout; the external signal (shutdown) composes with it
    // so stop() is never parked behind a hung request (review #3).
    const timeout = AbortSignal.timeout(timeoutMs);
    const combined = signal ? AbortSignal.any([signal, timeout]) : timeout;
    const res = await doFetch(url, {
      method,
      headers: businessHeaders(token, method),
      ...(body !== undefined ? { body: JSON.stringify(body) } : {}),
      signal: combined,
    });
    if (!res.ok) throw new Error(`weixin-channel: HTTP ${res.status} from ${new URL(url).pathname}`);
    // text() + 保真解析：id 锚点逐位精确（见 parseJsonPreservingIds）
    return parseJsonPreservingIds(await res.text());
  }
  /** Build a classified business error (ret/errcode semantics per protocol). */
  function businessError(url, data, ret, errcode) {
    const path = new URL(url).pathname;
    const tail = `ret=${ret ?? '?'} errcode=${errcode ?? '?'} errmsg="${String(data.errmsg ?? '').slice(0, 200)}"`;
    if (/upgrade WeChat interface version|client version.*unsupported/i.test(String(data.errmsg ?? ''))) {
      const err = new Error(
        `weixin-channel: ${path} rejected client version ${wireChannelVersion} — the server raised its minimum. ` +
          `Set options.channelVersion to a newer upstream openclaw-weixin version and restart (${tail})`,
      );
      err.code = 'CHANNEL_VERSION_UNSUPPORTED';
      return err;
    }
    if (ret === -2 || errcode === -2) {
      // sendmessage ret=-2: 24h window / send frequency / malformed item_list
      const err = new Error(
        `weixin-channel: ${path} rejected (-2): the user has not messaged in 24h, the bot sent too many messages, the payload was invalid, or no context token is available for this user yet — wait for the user to message again (${tail})`,
      );
      err.code = 'SEND_REJECTED';
      return err;
    }
    if (ret === -14 || errcode === -14) {
      const err = new Error(`weixin-channel: ${path} token expired (errcode=-14) (${tail})`);
      err.code = 'TOKEN_EXPIRED';
      return err;
    }
    return new Error(`weixin-channel: ${path} failed: ${tail}`);
  }
  function checkBusiness(url, data) {
    // Real iLink responses often omit `ret` entirely on success — the
    // reference client (lmwacn/weixin-clawbot-api SDK) treats ret===undefined
    // as success and only fails on a present, non-zero ret. Absent fields must
    // never be read as failure (that false-negative stalled the poll loop).
    if (data.ret !== undefined && data.ret !== 0) {
      throw businessError(url, data, data.ret, data.errcode);
    }
    // errcode-only failure envelopes are also real (that is why -14 is special
    // -cased in the poll loop) — a present non-zero errcode is a failure (review #9).
    if (data.errcode !== undefined && data.errcode !== 0) {
      throw businessError(url, data, data.ret, data.errcode);
    }
    return data;
  }

  // ── login (scan-to-pair; the QR payload is printed, never logged as secret) ──
  /** Fetch a fresh pairing QR code without waiting for confirmation. */
  async function getQrCode(signal) {
    const qrcodeRes = await requestJson(
      'POST',
      apiUrl(LOGIN_HOST, 'ilink/bot/get_bot_qrcode?bot_type=3'),
      { local_token_list: session?.bot_token ? [session.bot_token] : [] },
      { token: null, signal },
    );
    checkBusiness(apiUrl(LOGIN_HOST, 'ilink/bot/get_bot_qrcode'), qrcodeRes);
    return { qr: qrcodeRes.qrcode, qrContent: qrcodeRes.qrcode_img_content ?? qrcodeRes.qrcode };
  }

  async function login(signal) {
    const deadline = now() + options.loginTimeoutMs;
    let pendingVerify = options.verifyCode;
    let qrAttempts = 0;
    for (;;) {
      qrAttempts += 1;
      if (qrAttempts > 5) {
        const err = new Error('weixin-channel: pairing QR expired 5 times without confirmation — giving up (pair again from the WebUI (Integrations → weixin instance → Pair))');
        err.code = 'PAIRING_EXHAUSTED';
        throw err;
      }
      const { qr, qrContent } = await getQrCode(signal);
      // qrcode_img_content is a scan target (QR text/URL), not a credential.
      log.log?.(`[weixin] scan to pair (QR content): ${qrContent}`);
      log.log?.('[weixin] waiting for confirmation in WeChat…');
      const outcome = await pollQrStatusOn(LOGIN_HOST, qr, pendingVerify, deadline, signal);
      if (outcome === 'paired') return;
      // 'expired' → back off before re-fetching a QR (request-storm guard).
      await sleep(3000);
    }
  }
  async function pollQrStatusOn(host, qr, verifyCode, deadline, signal) {
    if (!isAcceptableHost(host)) throw new Error('weixin-channel: refusing untrusted redirect_host');
    const url = String(host).replace(/\/+$/, '');
    let pendingVerify = verifyCode;
    while (now() < deadline) {
      const statusUrl = `${apiUrl(url, 'ilink/bot/get_qrcode_status')}?qrcode=${encodeURIComponent(qr)}` +
        (pendingVerify ? `&verify_code=${encodeURIComponent(pendingVerify)}` : '');
      const st = await requestJson('GET', statusUrl, undefined, { signal, timeoutMs: 40_000 });
      switch (st.status) {
        case 'wait':
        case 'scaned':
          break;
        case 'need_verifycode': {
          if (!pendingVerify) {
            throw new Error('weixin-channel: pairing requires a numeric verify code (shown on the phone) — set options.verifyCode and retry');
          }
          break;
        }
        case 'verify_code_blocked':
          throw new Error('weixin-channel: pairing code rejected too many times; start over (remove options.verifyCode)');
        case 'expired':
          // Signal the caller to fetch a fresh QR (bounded by the shared deadline).
          return 'expired';
        case 'scaned_but_redirect': {
          if (!isAcceptableHost(st.redirect_host)) {
            throw new Error('weixin-channel: refusing untrusted redirect_host from login flow');
          }
          return pollQrStatusOn(st.redirect_host, qr, pendingVerify, deadline, signal);
        }
        case 'binded_redirect': {
          // Already bound on this client: reuse existing credentials.
          if (st.bot_token && st.baseurl) {
            await adoptCredentials(st, session?.get_updates_buf);
            log.log?.('[weixin] paired (existing binding)');
            return 'paired';
          }
          throw new Error('weixin-channel: binded_redirect without credentials; clear the state file and log in again');
        }
        case 'confirmed': {
          await adoptCredentials(st, session?.get_updates_buf);
          log.log?.('[weixin] paired');
          return 'paired';
        }
        default:
          if (st.status === 'unsupported' || /upgrade WeChat interface version/i.test(String(st.errmsg ?? ''))) {
            const err = new Error(
              `weixin-channel: server rejected client version ${wireChannelVersion} — the server raised its minimum. ` +
                'Set options.channelVersion to a newer upstream openclaw-weixin version and restart',
            );
            err.code = 'CHANNEL_VERSION_UNSUPPORTED';
            throw err;
          }
          throw new Error(`weixin-channel: unexpected qr status "${st.status}"`);
      }
      await sleep(1500);
    }
    const timeoutErr = new Error('weixin-channel: login timed out waiting for scan/confirmation');
    timeoutErr.code = 'PAIRING_EXHAUSTED';
    throw timeoutErr;
  }

  async function notifyConnection(path, signal) {
    if (!session) return; // dormant (unpaired) — nothing to notify
    try {
      const data = await requestJson(
        'POST',
        apiUrl(session.baseurl, `ilink/bot/msg/${path}`),
        baseInfo(),
        // notifystop needs its own short timeout (protocol §6); never block shutdown.
        { token: session.bot_token, signal, timeoutMs: path === 'notifystop' ? 5_000 : 15_000 },
      );
      checkBusiness(apiUrl(session.baseurl, `ilink/bot/msg/${path}`), data);
    } catch (error) {
      // stop notification must never block shutdown (contract); start failures are loud.
      if (path === 'notifystop') {
        log.error?.(`weixin-channel: notifystop failed (ignored): ${error instanceof Error ? error.message : String(error)}`);
        return;
      }
      throw error;
    }
  }

  // ── media (inbound CDN download/decrypt, outbound CDN upload) ──
  const MIME_EXT = {
    'image/png': '.png',
    'image/jpeg': '.jpg',
    'image/gif': '.gif',
    'image/webp': '.webp',
    'video/mp4': '.mp4',
  };

  /** Resolve + validate the CDN download URL for an inbound media reference. */
  function resolveMediaDownloadUrl(media) {
    const fullUrl = typeof media?.full_url === 'string' ? media.full_url.trim() : '';
    if (fullUrl !== '') {
      if (!isAcceptableHost(fullUrl)) {
        throw new Error('weixin-channel: refusing untrusted media URL host');
      }
      return fullUrl;
    }
    const param = typeof media?.encrypt_query_param === 'string' ? media.encrypt_query_param : '';
    if (param === '') throw new Error('media reference has no download locator');
    return `${CDN_BASE_URL}/download?encrypted_query_param=${encodeURIComponent(param)}`;
  }

  async function downloadInboundMediaItem(msg, item) {
    if (!inboundDir) return null;
    const payload =
      item.type === 2 ? item.image_item : item.type === 5 ? item.video_item : item.file_item;
    const media = payload?.media;
    if (!payload || !media || typeof media !== 'object') {
      log.warn?.(`weixin-channel: inbound media item (type=${item.type}) has no media reference; skipped`);
      return null;
    }
    let key;
    if (item.type === 2 && typeof payload.aeskey === 'string' && payload.aeskey !== '') {
      key = parseAesKeyHex(payload.aeskey); // image_item.aeskey wins over media.aes_key
    } else if (typeof media.aes_key === 'string' && media.aes_key !== '') {
      key = parseAesKeyBase64(media.aes_key);
    } else if (item.type !== 2) {
      throw new Error(`inbound media type=${item.type} is missing media.aes_key`);
    } // images without any key arrive as plaintext bytes (protocol)
    const url = resolveMediaDownloadUrl(media);
    // redirect: 'manual' —— 信任域校验只认初始 URL；跟随重定向可被 30x 绕过
    const res = await doFetch(url, {
      method: 'GET',
      redirect: 'manual',
      signal: AbortSignal.timeout(DOWNLOAD_TIMEOUT_MS),
    });
    if (!res.ok) throw new Error(`CDN download failed (HTTP ${res.status})`);
    const cipherBytes = await readBodyWithCap(
      res,
      options.media.maxInboundBytes + 16,
      'weixin-channel CDN download',
    );
    const bytes = key ? aesEcbDecrypt(cipherBytes, key) : cipherBytes;
    if (bytes.length > options.media.maxInboundBytes) {
      throw new Error(`file too large (${bytes.length} bytes > max ${options.media.maxInboundBytes})`);
    }
    const typeLabel = item.type === 2 ? 'image' : item.type === 5 ? 'video' : 'file';
    const originalName = item.type === 4 && typeof payload.file_name === 'string' ? safeFileName(payload.file_name) : '';
    let mime = guessMime(originalName, typeLabel, bytes);
    if (!mime && typeLabel === 'video') mime = 'video/mp4';
    const idPart =
      String(item.msg_id ?? '').replace(/[^a-zA-Z0-9._-]/g, '_').slice(0, 32) ||
      String(msg.message_id ?? Date.now()).replace(/[^a-zA-Z0-9._-]/g, '_').slice(0, 32) ||
      'media';
    let displayName = originalName;
    if (!displayName) {
      const ext = (mime && MIME_EXT[mime]) || (typeLabel === 'video' ? '.mp4' : '');
      displayName = `${typeLabel}-${idPart}${ext}`;
    }
    const filePath = join(inboundDir, `${randomUUID().slice(0, 8)}-${displayName}`);
    writeFileSync(filePath, bytes, { mode: 0o600 });
    try {
      chmodSync(filePath, 0o600);
    } catch {
      /* non-POSIX filesystems may not support chmod */
    }
    return {
      id: `weixin:${item.msg_id ?? `${msg.message_id ?? 'unknown'}:${item.type}`}`,
      name: displayName,
      ...(mime ? { mime } : {}),
      sizeBytes: bytes.length,
      path: filePath,
      kind: item.type === 2 ? 'image' : item.type === 5 ? 'video' : 'file',
    };
  }

  async function downloadInboundMedia(msg, items) {
    const out = [];
    for (const item of items) {
      try {
        const ref = await downloadInboundMediaItem(msg, item);
        if (ref) out.push(ref);
      } catch (error) {
        log.error?.(
          `weixin-channel: inbound media (type=${item.type}) download failed: ${error instanceof Error ? error.message : String(error)}`,
        );
      }
    }
    return out;
  }

  /** Upload one local file to the iLink CDN (getuploadurl → AES-128-ECB → CDN POST). */
  async function uploadMediaToCdn(path, kind, toUserId, label) {
    const plaintext = await readFileAsync(path);
    const rawsize = plaintext.length;
    const rawfilemd5 = createHash('md5').update(plaintext).digest('hex');
    const filesize = aesEcbPaddedSize(rawsize);
    const filekey = randomBytes(16).toString('hex');
    const aeskey = randomBytes(16);
    const mediaType = kind === 'image' ? 1 : kind === 'video' ? 2 : 3;
    const uploadUrl = apiUrl(session.baseurl, 'ilink/bot/getuploadurl');
    const data = await requestJson(
      'POST',
      uploadUrl,
      {
        filekey,
        media_type: mediaType,
        to_user_id: toUserId,
        rawsize,
        rawfilemd5,
        filesize,
        no_need_thumb: true,
        aeskey: aeskey.toString('hex'),
        ...baseInfo(),
      },
      { token: session.bot_token },
    );
    checkBusiness(uploadUrl, data);
    const fullUrl = typeof data.upload_full_url === 'string' ? data.upload_full_url.trim() : '';
    const uploadParam = typeof data.upload_param === 'string' ? data.upload_param : '';
    if (fullUrl !== '' && !isAcceptableHost(fullUrl)) {
      throw new Error(`weixin-channel: ${label}: refusing untrusted upload URL`);
    }
    const cdnUrl =
      fullUrl ||
      (uploadParam
        ? `${CDN_BASE_URL}/upload?encrypted_query_param=${encodeURIComponent(uploadParam)}&filekey=${encodeURIComponent(filekey)}`
        : '');
    if (cdnUrl === '') {
      throw new Error(`weixin-channel: ${label}: getuploadurl returned no upload URL`);
    }
    const ciphertext = aesEcbEncrypt(plaintext, aeskey);
    let downloadParam;
    let lastError;
    for (let attempt = 1; attempt <= UPLOAD_MAX_ATTEMPTS; attempt += 1) {
      try {
        const res = await doFetch(cdnUrl, {
          method: 'POST',
          headers: { 'Content-Type': 'application/octet-stream' },
          body: ciphertext,
          redirect: 'manual', // 3xx 不跟随（URL 信任域校验不可被重定向绕过）
          signal: AbortSignal.timeout(UPLOAD_TIMEOUT_MS),
        });
        if (res.status >= 400 && res.status < 500) {
          // 4xx = client error (bad params/expired URL): retrying cannot help
          throw Object.assign(
            new Error(`weixin-channel: ${label}: CDN upload rejected (HTTP ${res.status})`),
            { noRetry: true },
          );
        }
        if (res.status !== 200) {
          throw new Error(`weixin-channel: ${label}: CDN upload failed (HTTP ${res.status})`);
        }
        const encryptedParam = res.headers.get('x-encrypted-param');
        if (typeof encryptedParam !== 'string' || encryptedParam === '') {
          throw new Error(`weixin-channel: ${label}: CDN upload response missing x-encrypted-param`);
        }
        downloadParam = encryptedParam;
        break;
      } catch (error) {
        if (error?.noRetry) throw error;
        lastError = error;
      }
    }
    if (downloadParam === undefined) {
      throw lastError instanceof Error
        ? lastError
        : new Error(`weixin-channel: ${label}: CDN upload failed after ${UPLOAD_MAX_ATTEMPTS} attempts`);
    }
    return {
      aeskeyHex: aeskey.toString('hex'),
      cipherSize: ciphertext.length,
      rawSize: rawsize,
      rawMd5: rawfilemd5,
      downloadParam,
    };
  }

  /** Send one single-item message (protocol: item_list always has exactly one item). */
  async function sendItem(toUserId, contextToken, item) {
    const msg = {
      to_user_id: toUserId,
      from_user_id: '',
      client_id: randomId(),
      message_type: 2,
      message_state: 2,
      ...(contextToken ? { context_token: contextToken } : {}),
      item_list: [item],
    };
    const sendUrl = apiUrl(session.baseurl, 'ilink/bot/sendmessage');
    const data = await requestJson('POST', sendUrl, { msg, ...baseInfo() }, { token: session.bot_token });
    checkBusiness(sendUrl, data);
    // 回执 = provider 出站消息 id（sendmessage 响应 message_id，uint64 已保真为字符串）
    return data.message_id !== undefined && String(data.message_id) !== ''
      ? String(data.message_id)
      : undefined;
  }

  // ── receive loop ──
  function rememberContextToken(messageId, token) {
    contextTokens.set(String(messageId), token);
    if (contextTokens.size > CONTEXT_TOKEN_CAP) {
      contextTokens.delete(contextTokens.keys().next().value);
    }
  }
  // ── typing (W4): getconfig ticket → sendtyping (best-effort process signal) ──
  async function getTypingTicket(userId) {
    const cached = typingTickets.get(userId);
    if (cached && now() - cached.fetchedAt < TYPING_TICKET_TTL_MS) return cached.ticket;
    const data = await requestJson(
      'POST',
      apiUrl(session.baseurl, 'ilink/bot/getconfig'),
      { ilink_user_id: userId, base_info: baseInfo().base_info },
      { token: session.bot_token, timeoutMs: 10_000 },
    );
    // protocol: the config cache accepts a response only when ret === 0
    if (!data || data.ret !== 0) return undefined;
    const ticket = typeof data.typing_ticket === 'string' && data.typing_ticket !== '' ? data.typing_ticket : undefined;
    if (ticket === undefined) return undefined;
    typingTickets.delete(userId);
    typingTickets.set(userId, { ticket, fetchedAt: now() });
    if (typingTickets.size > MAX_TYPING_TICKETS) typingTickets.delete(typingTickets.keys().next().value);
    return ticket;
  }
  async function sendTypingStatus(userId, status) {
    if (!running || !session?.bot_token || !session.baseurl || stopping) return;
    const ticket = status === 1 ? await getTypingTicket(userId) : typingTickets.get(userId)?.ticket;
    if (ticket === undefined) return; // nothing to cancel / no ticket yet
    await requestJson(
      'POST',
      apiUrl(session.baseurl, 'ilink/bot/sendtyping'),
      {
        ilink_user_id: userId,
        typing_ticket: ticket,
        status,
        base_info: baseInfo().base_info,
      },
      { token: session.bot_token, timeoutMs: 10_000 },
    );
  }

  // ── inbound journal + delivery (W6/W7) ──
  let journalSeq = 0;
  /** Serializes journal settlement so entries are delivered and settled in order. */
  let journalChain = Promise.resolve();
  function inboundKeyOf(msg) {
    const id = msg?.message_id ?? msg?.client_id;
    if (id === undefined || id === null || String(id).trim() === '') return null;
    return `${String(msg?.from_user_id ?? '')}:${String(id).trim()}`;
  }
  function nextJournalEntry(msg) {
    const key = inboundKeyOf(msg) ?? `anonymous:${now()}:${journalSeq}`;
    return { jid: `${now().toString(36)}-${journalSeq++}`, key, msg };
  }
  /** Deliver one inbound message: mapping, quote-cache backfill, media download, handler. */
  async function deliverInboundMessage(msg) {
    if (!session) return;
    if (stopping) {
      const err = new Error('weixin-channel: channel stopped before delivery');
      err.code = 'STOPPED';
      throw err;
    }
    const mapped = toChannelMessage(ctx.channelName, msg, { set: (id, token) => rememberContextToken(id, token) });
    if (!mapped) return;
    // 每个用户最新 context_token（协议：按用户缓存并持久化；重启后主动发送也可用）
    if (
      typeof msg.context_token === 'string' &&
      msg.context_token.length > 0 &&
      typeof msg.from_user_id === 'string' &&
      msg.from_user_id !== ''
    ) {
      rememberUserTokenIn((session.context_tokens ??= {}), msg.from_user_id, msg.context_token, now());
    }
    // 最近会话采集（端点 target 选择器数据源）：随 state save 落盘
    rememberConversationIn((session.recent_conversations ??= []), mapped.conversationId, mapped.timestamp);
    let deliverable = mapped;
    // W7 quote cache: remember this message's text; backfill a quoted reply's
    // missing (or partial-fragment) quotedText from the local cache.
    const quoteCache = (session.quote_cache ??= {});
    if (mapped.content !== '') {
      rememberQuoteIn(quoteCache, mapped.senderId, [msg.message_id, msg.client_id, msg.svr_id], mapped.content, now());
      scheduleQuoteCacheSave();
    }
    const repliedId = mapped.replyTo?.messageId;
    if (repliedId !== undefined) {
      const cached = lookupQuoteIn(quoteCache, mapped.senderId, repliedId);
      if (cached !== undefined) {
        deliverable = {
          ...deliverable,
          replyTo: { ...(deliverable.replyTo ?? {}), messageId: repliedId, quotedText: cached },
        };
      }
    }
    const mediaItems = extractInboundMediaItems(msg);
    if (mediaItems.length > 0) {
      const attachments = await downloadInboundMedia(msg, mediaItems);
      if (attachments.length === 0 && mapped.content === '') {
        log.warn?.(`weixin-channel: skip media message ${mapped.id}: no attachment could be downloaded`);
        return;
      }
      if (attachments.length > 0) {
        deliverable = {
          ...deliverable,
          metadata: { ...(deliverable.metadata ?? {}), attachments },
        };
      }
    }
    await handler(deliverable);
  }
  /**
   * Deliver one journal entry and settle it: mark the dedupe key, drop the
   * entry, persist. Handler errors are logged and settled (a poison message
   * must not replay forever); a process crash leaves the entry pending and the
   * next start replays it — at-least-once instead of silent loss.
   */
  function enqueueJournalEntry(entry) {
    journalChain = journalChain
      .then(async () => {
        let leavePending = false;
        try {
          const delivered = session?.recent_inbound_ids ?? [];
          if (!delivered.includes(entry.key)) {
            await deliverInboundMessage(entry.msg);
            if (session) rememberInboundIdIn((session.recent_inbound_ids ??= []), entry.key);
          }
        } catch (error) {
          if (error?.code === 'STOPPED') {
            // Shutdown interrupted delivery: keep the journal entry for the
            // next start instead of marking it delivered.
            leavePending = true;
            return;
          }
          log.error?.(
            `weixin-channel: inbound ${entry.key} failed: ${error instanceof Error ? error.message : String(error)}`,
          );
          if (session) rememberInboundIdIn((session.recent_inbound_ids ??= []), entry.key);
        } finally {
          if (!leavePending && session) {
            session.inbound_journal = (session.inbound_journal ?? []).filter((e) => e.jid !== entry.jid);
            try {
              await saveState();
            } catch (error) {
              log.error?.(
                `weixin-channel: state save failed after inbound ${entry.key}: ${error instanceof Error ? error.message : String(error)}`,
              );
            }
          }
        }
      })
      .catch(() => {
        /* per-entry errors are already logged; the chain must keep moving */
      });
  }
  async function pollOnce(signal) {

    // Watchdog timeout adapts to the server hint (review #16); requestJson
    // composes it with the external (shutdown) signal.
    const pollTimeoutMs = Math.min(typeof pollHintMs === 'number' ? pollHintMs : 40_000, 90_000);
    const data = await requestJson(
      'POST',
      apiUrl(session.baseurl, 'ilink/bot/getupdates'),
      { get_updates_buf: session.get_updates_buf ?? '', ...baseInfo() },
      { token: session.bot_token, signal, timeoutMs: pollTimeoutMs },
    );
    if (data.errcode === -14) {
      const err = new Error('weixin-channel: token expired (errcode=-14)');
      err.code = 'TOKEN_EXPIRED';
      throw err;
    }
    checkBusiness(apiUrl(session.baseurl, 'ilink/bot/getupdates'), data);
    const msgs = Array.isArray(data.msgs) ? data.msgs : [];
    const newCursor = typeof data.get_updates_buf === 'string' ? data.get_updates_buf : undefined;
    if (newCursor === undefined && msgs.length > 0) {
      // The same "absent field" envelope class as the ret bug: without a new
      // cursor this batch would re-deliver forever (review #7). Fail loud and
      // let the backoff keep it from churning.
      throw new Error('weixin-channel: getupdates returned messages without a new cursor (get_updates_buf missing)');
    }
    // W6: persist the new cursor AND the batch journal in one atomic state write
    // before any delivery starts, so a crash never loses accepted messages.
    const journal = (session.inbound_journal ??= []);
    const recent = (session.recent_inbound_ids ??= []);
    const pendingKeys = new Set(journal.map((e) => e.key));
    const recentKeys = new Set(recent);
    const fresh = [];
    for (const msg of msgs) {
      const entry = nextJournalEntry(msg);
      if (pendingKeys.has(entry.key) || recentKeys.has(entry.key)) continue; // redelivery / dedupe
      pendingKeys.add(entry.key);
      fresh.push(entry);
    }
    const prevCursor = session.get_updates_buf;
    const prevJournalLen = journal.length;
    if (newCursor !== undefined) session.get_updates_buf = newCursor;
    if (fresh.length > 0) journal.push(...fresh);
    try {
      if (newCursor !== undefined || fresh.length > 0) await saveState();
    } catch (error) {
      // m6：落盘失败时回滚内存推进，保持本批以整批重试（不静默丢消息）
      if (prevCursor === undefined) delete session.get_updates_buf;
      else session.get_updates_buf = prevCursor;
      if (fresh.length > 0) journal.splice(prevJournalLen);
      throw error;
    }
    for (const entry of fresh) enqueueJournalEntry(entry);
    pollHintMs = typeof data.longpolling_timeout_ms === 'number' ? data.longpolling_timeout_ms : undefined;
    return;
  }
  async function pollLoop() {
    let backoffMs = 1000;
    while (running) {
      const startedAt = now();
      try {
        await pollOnce(pollAbort.signal);
        backoffMs = 1000;
        pollFailures = 0;
        lastPollError = null;
        // Server normally holds the call (long polling). An instant return is
        // abnormal — pad to a 500ms floor so a misbehaving server cannot busy-loop us.
        const elapsed = now() - startedAt;
        if (running && elapsed < 500) await sleep(500 - elapsed, pollAbort.signal);
      } catch (error) {
        if (!running || pollAbort.signal.aborted) break;
        pollFailures += 1;
        lastPollError = error instanceof Error ? error.message : String(error);
        if (error.code === 'TOKEN_EXPIRED') {
          log.error?.('weixin-channel: token expired — re-pairing (scan the QR that appears in the log)');
          try {
            await login(pollAbort.signal);
            await notifyConnection('notifystart', pollAbort.signal);
            backoffMs = 1000;
          } catch (reloginError) {
            log.error?.(`weixin-channel: re-pairing failed: ${reloginError instanceof Error ? reloginError.message : String(reloginError)}`);
            if (reloginError.code === 'PAIRING_EXHAUSTED') {
              // Nobody scanned — drop the dead pairing and go dormant so the
              // WebUI pairing (集成页 → instance → Pair) is the single recovery entry (review #8).
              // No infinite re-login churn on an unattended dead token.
              log.error?.('[weixin] pairing not completed — channel dormant; pair again from the WebUI (Integrations → weixin instance → Pair)');
              session = null;
              // Vault mode: the dead token lives in the secrets namespace —
              // clear it so the next loadState() cannot re-adopt it. Steps are
              // independent: one failure must not keep the dead token alive.
              if (secrets) {
                try {
                  await secrets.delete(tokenSecretKey);
                  if (legacySecretKey !== null) await secrets.delete(legacySecretKey).catch(() => {});
                } catch (error) {
                  log.error(`weixin: vault delete failed during parking (${String(error)}); dead token may re-adopt on restart`);
                }
                persistedToken = null;
              }
              try {
                unlinkSync(options.statePath);
              } catch { /* already gone */ }
              break;
            }
            // Transient re-login failure (network): back off and retry.
            await sleep(backoffMs, pollAbort.signal);
            backoffMs = Math.min(backoffMs * 2, 300_000);
          }
          continue;
        }
        log.error?.(`weixin-channel: poll error (retrying in ${backoffMs}ms): ${error instanceof Error ? error.message : String(error)}`);
        await sleep(backoffMs, pollAbort.signal);
        backoffMs = Math.min(backoffMs * 2, 60_000);
      }
    }
  }

  return {
    name: ctx.channelName,
    /** Capability declaration (Channel SPI): send() uploads attachments via the iLink CDN. */
    capabilities: { attachments: true },
    /** Resolves when background pairing completes (or null if not started). For testing. */
    pairingPromise: null,

    /**
     * Health probe (P6-2): truthful state from the adapter's own lifecycle.
     * dormant = unpaired or dead-token parking; degraded = backing off after
     * poll failures; running = paired with a healthy poll loop.
     */
    status() {
      if (!running) return { state: 'dormant', detail: 'not started' };
      if (pairingActive) return { state: 'dormant', detail: 'pairing in progress — scan the QR code' };
      if (!session) return { state: 'dormant', detail: 'not paired — pair from the WebUI (Integrations → weixin instance → Pair)' };
      if (pollFailures > 0) {
        return { state: 'degraded', detail: `poll failing (${pollFailures} in a row): ${lastPollError ?? 'unknown error'}` };
      }
      return { state: 'running' };
    },

    /** Management-surface picker source: recent inbound conversations (newest first). */
    async listConversations() {
      return normalizeRecentConversations(session?.recent_conversations);
    },
    /**
     * On-demand pairing: fetch a QR code and return it immediately.
     * Confirmation continues in the background; once paired, the poll loop starts.
     */
    async pair() {
      if (session) {
        return { status: 'already_paired', message: 'WeChat is already paired and active.' };
      }
      if (!running) {
        return { status: 'channel_not_started', message: 'weixin channel is not started — restart the gateway.' };
      }
      if (pairingActive) {
        return { status: 'pairing_in_progress', message: 'A pairing QR is already awaiting a scan — check the previous qrContent (or the gateway log) and scan it.' };
      }
      // Claim the guard synchronously, before the first await — tools run with
      // parallel execution, so a guard set after await() races (review #1).
      pairingActive = true;
      let qr;
      let qrContent;
      try {
        ({ qr, qrContent } = await getQrCode(pollAbort.signal));
      } catch (error) {
        pairingActive = false;
        throw error;
      }
      log.log?.(`[weixin] scan to pair (QR content): ${qrContent}`);
      // Background: wait for this QR to be confirmed, then activate polling.
      this.pairingPromise = (async () => {
        try {
          const deadline = now() + options.loginTimeoutMs;
          const outcome = await pollQrStatusOn(LOGIN_HOST, qr, options.verifyCode, deadline, pollAbort.signal);
          if (outcome === 'paired') {
            await notifyConnection('notifystart', pollAbort.signal);
            pollLoopPromise = pollLoop();
          } else {
            log.error?.('[weixin] pairing QR expired before confirmation — click Pair in the WebUI for a fresh code');
          }
        } catch (error) {
          if (pollAbort.signal.aborted) return;
          log.error?.(`weixin-channel: pairing failed: ${error instanceof Error ? error.message : String(error)}`);
        } finally {
          pairingActive = false;
        }
      })();
      return {
        status: 'awaiting_scan',
        qrContent,
        message: 'Scan this QR code with WeChat to pair. If it expires, click Pair again in the WebUI.',
      };
    },

    async start(handle) {
      if (running) throw new Error(`weixin-channel: channel "${ctx.channelName}" already started`);
      handler = handle;
      if (inboundDir) {
        try {
          mkdirSync(inboundDir, { recursive: true, mode: 0o700 });
          pruneInboundDir(inboundDir, options.media.retentionDays, log);
        } catch (error) {
          log.warn?.(
            `weixin-channel: inbound media dir unavailable (${error instanceof Error ? error.message : String(error)}); media downloads will be skipped`,
          );
        }
      }
      session = await loadState();
      pollAbort = new AbortController();
      stopping = false;
      running = true;
      if (session) {
        // W6: replay any journaled inbound messages from a previous process
        // (crash between cursor acceptance and delivery) before polling resumes.
        for (const entry of normalizeInboundJournal(session.inbound_journal)) {
          enqueueJournalEntry(entry);
        }
        // Already paired — connect and start polling immediately.
        try {
          await notifyConnection('notifystart', pollAbort.signal);
        } catch (error) {
          running = false;
          throw error;
        }
        pollLoopPromise = pollLoop();
      }
      // Not paired: stay dormant. The operator clicks Pair in the WebUI (集成页) to fetch a QR code.
    },

    /**
     * W4 process signal (SPI `ChannelAdapter.typing`): `start` → getconfig
     * ticket (cached per user, 10 min TTL) + sendtyping status 1; `stop` →
     * sendtyping status 2 with the cached ticket. Fire-and-forget; serialized
     * so cancel never overtakes typing; failures are logged, never thrown.
     */
    typing(conversationId, state) {
      const userId = typeof conversationId === 'string' ? conversationId.trim() : '';
      if (userId === '' || (state !== 'start' && state !== 'stop')) return;
      if (!running || !session || stopping) return;
      typingChain = typingChain
        .then(async () => {
          try {
            await sendTypingStatus(userId, state === 'start' ? 1 : 2);
          } catch (error) {
            log.warn?.(
              `weixin-channel: typing(${state}) failed: ${error instanceof Error ? error.message : String(error)}`,
            );
          }
        })
        .catch(() => {
          /* typing is fire-and-forget; the chain must keep moving */
        });
    },

    async send(reply) {
      if (!running) throw new Error('weixin-channel: channel not started');
      if (!session) throw new Error('weixin-channel: WeChat not paired — pair from the WebUI (Integrations → weixin instance → Pair)');
      const toUserId = reply.conversationId;
      if (typeof toUserId !== 'string' || toUserId.length === 0) {
        throw new Error('weixin-channel: cannot resolve to_user_id for reply (empty conversationId)');
      }
      // context_token：入站消息 id 直查 → 该用户最新入站 token（持久化，跨重启可用）
      const tokensByUser = session.context_tokens ?? (session.context_tokens = {});
      const contextToken =
        (reply.replyToId ? contextTokens.get(String(reply.replyToId)) : undefined) ??
        tokensByUser[toUserId]?.token;
      const attachments = Array.isArray(reply.attachments) ? reply.attachments : [];
      // 先整体校验附件（路径 + 音频能力拒绝）再发任何消息——避免「文本已发、附件才报错」的部分发送
      const prepared = attachments.map((att) => {
        if (!att || typeof att.path !== 'string' || att.path === '') {
          throw new Error('weixin-channel: attachment is missing a readable path');
        }
        const kind = att.kind ?? 'file';
        if (kind === 'audio') {
          throw new Error(
            'weixin-channel: outbound voice is not supported by WeChat ClawBot (send it as a file attachment instead)',
          );
        }
        return {
          path: att.path,
          kind,
          name: safeFileName(att.name) || safeFileName(att.path) || 'attachment',
        };
      });
      // 出站体积闸（渠道侧保守上限，配置可调）：在发任何消息之前检查，防整文件读入内存
      for (const att of prepared) {
        const st = await statAsync(att.path).catch(() => null);
        if (!st || !st.isFile()) {
          throw new Error(`weixin-channel: attachment is missing or not a file: ${att.name}`);
        }
        if (st.size > options.media.maxOutboundBytes) {
          throw new Error(
            `weixin-channel: attachment too large (${st.size} bytes > max ${options.media.maxOutboundBytes}): ${att.name}`,
          );
        }
      }
      let providerMessageId;
      const noteReceipt = (id) => {
        if (providerMessageId === undefined && typeof id === 'string' && id !== '') {
          providerMessageId = id;
        }
      };
      const textPart = String(reply.content ?? '').trim() !== '' || prepared.length === 0;
      const totalParts = (textPart ? 1 : 0) + prepared.length;
      let deliveredParts = 0;
      try {
        // 文本先行（媒体 caption 单独一条文本；协议要求一条消息只能一个 item）
        if (textPart) {
          const text = options.escapeMarkdownUnderscore
            ? escapeUnderscoreForWeixin(reply.content)
            : reply.content;
          noteReceipt(await sendItem(toUserId, contextToken, { type: 1, text_item: { text } }));
          deliveredParts += 1;
        }
        for (const att of prepared) {
          const uploaded = await uploadMediaToCdn(att.path, att.kind, toUserId, `send ${att.kind}`);
          const media = {
            encrypt_query_param: uploaded.downloadParam,
            // protocol: aes_key is base64 of the 32-char hex key string
            aes_key: Buffer.from(uploaded.aeskeyHex, 'utf8').toString('base64'),
            encrypt_type: 1,
          };
          const item =
            att.kind === 'image'
              ? {
                  type: 2,
                  image_item: { media, mid_size: uploaded.cipherSize, hd_size: uploaded.cipherSize },
                }
              : att.kind === 'video'
                ? {
                    type: 5,
                    video_item: {
                      media,
                      video_size: uploaded.cipherSize,
                      video_md5: uploaded.rawMd5,
                    },
                  }
                : {
                    type: 4,
                    file_item: {
                      media,
                      file_name: att.name,
                      len: String(uploaded.rawSize),
                      md5: uploaded.rawMd5,
                    },
                  };
          noteReceipt(await sendItem(toUserId, contextToken, item));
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
      // 回执 = provider 出站消息 id（sendmessage 响应 message_id，uint64 已保真
      // 为字符串）——回复关联 L1 回锚面（与入站 ref_msg.svr_id 同域）
      return providerMessageId !== undefined ? { providerMessageId } : {};
    },

    async stop() {
      if (!running) return;
      stopping = true;
      running = false;
      pollAbort?.abort();
      await this.pairingPromise?.catch(() => {});
      await pollLoopPromise?.catch(() => {});
      // Give an in-flight journal delivery a bounded grace period; a pending
      // entry stays in the journal and replays on the next start.
      await Promise.race([
        journalChain.catch(() => {}),
        new Promise((resolve) => {
          const timer = setTimeout(resolve, 5000);
          timer.unref?.();
        }),
      ]);
      flushQuoteCacheSave();
      await notifyConnection('notifystop');
      handler = null;
    },
  };
}

/**
 * One-shot deployment migration (P6-4): earlier versions kept the single-file
 * state (bot_token inline) under `${OCTOPI_HOME}/credentials/`. When the new
 * state location is still empty and the legacy file exists, adopt it — the
 * first loadState() then moves bot_token into the credentials vault and
 * rewrites the file with runtime state only.
 *
 * @param targetStatePath - New state file location
 * @returns Whether a legacy state file was migrated
 */
export function migrateLegacyState(targetStatePath) {
  if (existsSync(targetStatePath)) return false;
  const legacyPath = join(
    process.env.OCTOPI_HOME ?? join(homedir(), '.octopi'),
    'credentials',
    'weixin-clawbot-state.json',
  );
  if (legacyPath === targetStatePath) return false;
  let raw;
  try {
    raw = readFileSync(legacyPath, 'utf8');
  } catch {
    return false; // no legacy state to migrate
  }
  mkdirSync(dirname(targetStatePath), { recursive: true, mode: 0o700 });
  writeFileSync(targetStatePath, raw, { mode: 0o600 });
  restrictSecretFile(targetStatePath);
  unlinkSync(legacyPath);
  return true;
}

/**
 * Multi-instance migration (2026-12-15): the single-instance era kept one
 * state file `weixin-clawbot-state.json` in the plugin stateDir. Per-instance
 * state files are now `weixin-clawbot-state.<channelName>.json` so two WeChat
 * bots never share a cursor/token. A still-empty per-instance target adopts
 * the old single file (the `weixin` instance of existing deployments keeps
 * its pairing).
 *
 * @param targetStatePath - Per-instance state file location
 * @returns Whether the single-instance state file was migrated
 */
export function migrateSingleInstanceState(targetStatePath) {
  if (existsSync(targetStatePath)) return false;
  const legacyPath = join(dirname(targetStatePath), 'weixin-clawbot-state.json');
  if (legacyPath === targetStatePath) return false;
  if (!existsSync(legacyPath)) return false;
  renameSync(legacyPath, targetStatePath);
  return true;
}

/** 渠道实例名同款约束（对齐 engine CONTRIBUTION_NAME_RE；工具入参不得拼进路径的通行证） */
const INSTANCE_NAME_RE = /^[a-zA-Z][a-zA-Z0-9_.-]*$/;

/**
 * 诚实配对态判定（`weixin_status` 用；与 adapter.loadState 判据同源）：
 * **token（文件内联或 vault）且 baseurl 过信任域校验**才算 paired。vault 不可读
 * 时绝不装成 not_paired——如实报 `unknown`。只读：不迁移、不 ensure 目录。
 *
 * @param input - instance（实例名）、stateDir（插件状态目录）、channelsDir（渠道声明目录）、
 *   secrets（凭证库句柄，可空=不查 vault 态）
 * @returns {{ instance: string, paired: boolean | null, state: string, detail: string, instructions: string }}
 *   paired=仅在判定完成时为布尔；null = 判不了（unknown）
 */
export async function queryPairingState({ instance, stateDir, channelsDir, secrets }) {
  if (typeof instance !== 'string' || !INSTANCE_NAME_RE.test(instance)) {
    throw new Error(
      `weixin_status: invalid instance name ${JSON.stringify(instance)} — expected /^[a-zA-Z][a-zA-Z0-9_.-]*$/`,
    );
  }
  // 渠道声明（只读）：options.statePath / options.allowHosts 配置了就必须尊重——
  // 只按缺省命名找文件会把自定义 statePath 的部署误报成 not_paired（review M3）
  let declared = {};
  try {
    declared = JSON.parse(
      readFileSync(join(channelsDir, `${instance}.json`), 'utf8'),
    )?.options ?? {};
  } catch {
    /* 声明缺失/损坏 = 用缺省路径判定（detail 如实覆盖） */
  }
  const defaultStatePath = join(stateDir, `weixin-clawbot-state.${instance}.json`);
  const statePath =
    typeof declared.statePath === 'string' && declared.statePath !== '' ? declared.statePath : defaultStatePath;
  const allowHosts = Array.isArray(declared.allowHosts)
    ? declared.allowHosts.filter((h) => typeof h === 'string')
    : [];

  const base = {
    instance,
    instructions:
      'Pairing is an operations action: WebUI → 集成 (Integrations) → select this weixin instance → 配对 (Pair) → scan the QR code with WeChat.',
  };

  // legacy pending（只读提示，不迁移——迁移是 gateway 启动动作，工具绝不抢跑）
  const legacyPath = join(stateDir, 'weixin-clawbot-state.json');
  if (!existsSync(statePath) && instance === 'weixin' && existsSync(legacyPath)) {
    return {
      ...base,
      paired: null,
      state: 'legacy_pending',
      detail: 'legacy single-instance state exists and will be adopted on the next gateway start — restart to migrate',
    };
  }

  let parsed = null;
  let fileReadable = false;
  try {
    parsed = JSON.parse(readFileSync(statePath, 'utf8'));
    fileReadable = parsed !== null && typeof parsed === 'object';
  } catch {
    /* missing/corrupt = 未配对（与 adapter.loadState 同判据：无文件不起会话） */
  }
  if (!fileReadable) {
    return { ...base, paired: false, state: 'not_paired', detail: 'no state file — this instance has never been paired' };
  }

  const fileToken = typeof parsed.bot_token === 'string' && parsed.bot_token !== '' ? parsed.bot_token : null;
  // vault 态：token 在 secrets namespace（per-instance key；旧 weixin 实例兼容共享 key）
  let vaultToken = null;
  let vaultUnreadable = false;
  if (secrets) {
    try {
      vaultToken = await secrets.get(`bot_token.${instance}`);
      if ((vaultToken === null || vaultToken === '') && instance === 'weixin') {
        vaultToken = await secrets.get('bot_token');
      }
      if (vaultToken === '') vaultToken = null;
    } catch {
      vaultUnreadable = true;
    }
  }
  const token = fileToken ?? vaultToken;
  // 判据同源（adapter.loadState）：token 且 baseurl 过信任域校验
  const baseurl = typeof parsed.baseurl === 'string' ? parsed.baseurl : '';
  let hostOk = false;
  try {
    const host = new URL(baseurl).hostname;
    hostOk = isTrustedHost(baseurl) || allowHosts.includes(host);
  } catch {
    /* 非法 baseurl = 不可信 */
  }

  if (token !== null && hostOk) {
    return { ...base, paired: true, state: 'paired', detail: 'paired — bot token present and baseurl passes the trust check' };
  }
  if (token !== null && !hostOk) {
    return {
      ...base,
      paired: false,
      state: 'not_paired',
      detail: 'state file has a token but its baseurl fails the trust check — treat as unpaired (the adapter refuses it too)',
    };
  }
  if (vaultUnreadable) {
    // 判不了 vault 态就如实说判不了（绝不伪装成确定结论）
    return {
      ...base,
      paired: null,
      state: 'unknown',
      detail: 'state file has no inline token and the credential vault is unreadable — pairing state cannot be determined',
    };
  }
  return { ...base, paired: false, state: 'not_paired', detail: 'state file present but no bot token (vault or inline) — not paired' };
}

export default {
  id: 'weixin',
  register(api) {
    api.registerChannel('weixin', async (context) => {
      // Host storage primitives (P6-4): runtime state lives under the
      // plugin's own 0700 stateDir; bot_token lives in the credentials vault
      // (api.secrets). Legacy single-file deployments migrate on first use.
      const stateDir = await api.ensureStateDir();
      // 多实例（2026-12-15）：状态文件按渠道实例名派生——每个微信 bot 一个
      // channels/weixin-*.json 实例，各自独立的 token/cursor，互不串味。
      const defaultStatePath = join(stateDir, `weixin-clawbot-state.${context.channelName}.json`);
      // Adopt the pre-P6-4 default location only when the operator did not
      // explicitly configure statePath — a configured path is their choice
      // and must never be moved away from under them.
      // 迁移归属（review M1）：旧单实例态（共享文件 + 共享 vault key）的 owner 只认
      // 名为 `weixin` 的实例——先到先得会让 weixin-2 偷走 weixin 的旧配对（字典序
      // 反而靠前）；vault 收养（legacySecretKey）同判据，两处规则必须一致。
      if (typeof context.options?.statePath !== 'string' && context.channelName === 'weixin') {
        migrateLegacyState(defaultStatePath);
        migrateSingleInstanceState(defaultStatePath);
      }
      return createWeixinChannelAdapter(context, {
        secrets: api.secrets,
        defaultStatePath,
        stateDir,
      });
    });

    api.registerTool(
      {
        name: 'weixin_status',
        description:
          'Query WeChat pairing status for a weixin channel instance. Pairing itself is an ' +
          'operations action done in the WebUI (Integrations → instance → Pair), not an agent ' +
          'task — this tool only reports the persisted state and the pairing instructions. ' +
          'Optional `instance` selects the channel instance (default: "weixin").',
        parameters: {
          instance: {
            type: 'string',
            description: '渠道实例名（缺省 "weixin"）',
            required: false,
          },
        },
        capabilities: ['host-read'],
      },
      async (args) => {
        // 跨进程诚实降级：只读持久化状态（声明文件 + 状态文件 + 凭证库），不做活实例
        // 操作——配对动作只在主进程（WebUI 经 gateway → adapter.pair()）。
        const instance = typeof args?.instance === 'string' && args.instance ? args.instance : 'weixin';
        const homeDir = process.env.OCTOPI_HOME ?? join(homedir(), '.octopi');
        return queryPairingState({
          instance,
          stateDir: api.stateDir ?? (await api.ensureStateDir()),
          channelsDir: join(homeDir, 'channels'),
          secrets: api.secrets,
        });
      },
    );
  },
};
