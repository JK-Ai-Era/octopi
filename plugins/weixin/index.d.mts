import type { ChannelMessage, ChannelReply, ChannelSendReceipt } from '@octopi-agent/engine/harness/extension/plugin-ecosystem/channel-types.js';

export interface WeixinOptions {
  /** Where to persist { baseurl, cursor } (chmod 600). bot_token lives in the Host credentials vault (api.secrets) unless no vault is injected (legacy standalone mode). Default: <api.stateDir>/weixin-clawbot-state.<channelName>.json (per-instance; the `weixin` instance adopts the old single-instance files on first use). */
  statePath?: string;
  /** Numeric pairing code shown on the phone, when the flow requires one. */
  verifyCode?: string;
  /** Pairing wait budget in ms (default 5 minutes). */
  loginTimeoutMs?: number;
  /** Extra trusted host names (beyond *.weixin.qq.com) for baseurl/redirect. */
  allowHosts?: string[];
  /** Upstream openclaw-weixin protocol version reported to the server (first three numbers matter; default "2.4.10"). Override when the server raises its floor. */
  channelVersion?: string;
  /** Optional route tag: sent as SKRouteTag and `_cradle_hostname=g<tag>` on API URLs. */
  routeTag?: string;
  /** W10 opt-in: replace ASCII `_` with full-width `＿` outside code spans/blocks (WeChat italicizes `_`). Default false. */
  escapeMarkdownUnderscore?: boolean;
  /** Inbound media download limits / retention (downloaded under `<stateDir>/inbound`). */
  media?: {
    /** Max size per inbound media file in bytes (default 20 MiB). */
    maxInboundBytes?: number;
    /** Max size per outbound attachment in bytes (adapter-side safety cap; default 100 MiB). */
    maxOutboundBytes?: number;
    /** Days to keep downloaded inbound media (0 = never prune; default 7). */
    retentionDays?: number;
  };
}

export interface WeixinAdapterContext {
  channelName: string;
  apiKey: string;
  options: Record<string, unknown>;
}

export interface WeixinFetchDeps {
  /** Defaults to globalThis.fetch. */
  fetch?: typeof globalThis.fetch;
  logger?: { log?(...args: unknown[]): void; error?(...args: unknown[]): void };
  now?: () => number;
  randomId?: () => string;
  /** Injectable timer (tests use setImmediate to keep loops turnable). */
  sleep?: (ms: number) => Promise<void>;
  /** P6-4: vault-backed secret namespace. With it, bot_token is stored in the vault; without it, inline in the state file (legacy mode). */
  secrets?: { get(key: string): Promise<string | null>; set(key: string, value: string): Promise<void>; delete(key: string): Promise<boolean> };
  /** P6-4: host-provided default state file path (api.stateDir). */
  defaultStatePath?: string;
  /** Plugin state dir (inbound media lives under `<stateDir>/inbound`). */
  stateDir?: string;
}

export interface WeixinPairResult {
  status: 'already_paired' | 'channel_not_started' | 'pairing_in_progress' | 'awaiting_scan';
  qrContent?: string;
  message: string;
}

/** A recent inbound conversation (endpoint `target` picker source). */
export interface WeixinConversation {
  conversationId: string;
  lastSeenMs: number;
}

/** Normalize a persisted recent-conversations list (dedupe, cap). */
export function normalizeRecentConversations(raw: unknown, max?: number): WeixinConversation[];

/** Record a conversation sighting (newest first, dedupe, capped; mutates list). */
export function rememberConversationIn(
  list: WeixinConversation[],
  conversationId: string,
  lastSeenMs: number,
  max?: number,
): WeixinConversation[];

export interface WeixinChannelAdapter {
  name: string;
  capabilities?: { attachments?: boolean };
  /** Resolves when background pairing completes (null before pair()). */
  pairingPromise: Promise<void> | null;
  /** Health probe (P6-2): dormant (unpaired/not started) | degraded (poll failing) | running. */
  status(): { state: 'running' | 'dormant' | 'degraded' | 'retiring'; detail?: string };
  /** Management-surface picker source: recent inbound conversations (newest first). */
  listConversations(): Promise<WeixinConversation[]>;
  /** On-demand pairing: fetch a QR code and return immediately. */
  pair(): Promise<WeixinPairResult>;
  start(handler: (msg: ChannelMessage) => Promise<void>): Promise<void>;
  /** Sends; returns the provider message id receipt when the server issues one. */
  send(reply: ChannelReply): Promise<void | ChannelSendReceipt>;
  /** Ephemeral process indicator: getconfig ticket → sendtyping status 1 (start) / 2 (stop). */
  typing?(conversationId: string, state: 'start' | 'stop'): Promise<void> | void;
  stop(): Promise<void>;
}

/** W10: replace ASCII `_` with full-width `＿` outside inline-code/fenced code. */
export function escapeUnderscoreForWeixin(text: string): string;

/** Encode "2.4.10" → 132106 (iLink client version encoding: 0x00MMNNPP decimal). */
export function encodeClientVersion(version: string): number;

/** Build the wire `base_info.channel_version` (`major.minor.patch` + ignored `/suffix`). */
export function buildChannelVersion(version: string, suffix?: string): string;

/** Normalize persisted inbound dedupe keys. */
export function normalizeRecentInboundIds(raw: unknown, max?: number): string[];

/** Record a delivered inbound key (mutates list; oldest evicted over cap). */
export function rememberInboundIdIn(list: string[], key: string, max?: number): string[];

/** Normalize persisted pending inbound journal entries (W6 crash recovery). */
export function normalizeInboundJournal(raw: unknown): Array<{ jid: string; key: string; msg: Record<string, unknown> }>;

/** Normalize persisted quote cache (drops corrupt/expired entries). */
export function normalizeQuoteCache(
  raw: unknown,
  max?: number,
  nowMs?: number,
): Record<string, { text: string; ts: number }>;

/** Remember an inbound message's text under its ids (W7 quote cache). */
export function rememberQuoteIn(
  cache: Record<string, { text: string; ts: number }>,
  senderId: string,
  messageIds: Array<string | number | undefined | null>,
  text: string,
  ts?: number,
  max?: number,
): Record<string, { text: string; ts: number }>;

/** Look up quoted text by referenced message id (W7; sender-scoped). */
export function lookupQuoteIn(
  cache: Record<string, { text: string; ts: number }>,
  senderId: string,
  messageId: string | number | undefined | null,
): string | undefined;

/** Random X-WECHAT-UIN header value (per-POST freshness requirement). */
export function makeWechatUin(): string;

/** Trusted-host rule for server-provided baseurl / redirect_host. */
export function isTrustedHost(urlString: string): boolean;

/** Parse and validate `options` from one channels entry. Fails loud. */
export function parseOptions(raw: unknown): Required<
  Pick<
    WeixinOptions,
    'statePath' | 'loginTimeoutMs' | 'allowHosts' | 'channelVersion' | 'escapeMarkdownUnderscore'
  >
> &
  Pick<WeixinOptions, 'verifyCode' | 'routeTag'> & {
    media: Required<NonNullable<WeixinOptions['media']>>;
  };

/** Normalize persisted per-user context_token map (keeps newest `max`). */
export function normalizeContextTokens(raw: unknown, max?: number): Record<string, { token: string; updatedAt: number }>;

/** Record the latest context_token for one user (mutates map; oldest evicted over cap). */
export function rememberUserTokenIn(
  map: Record<string, { token: string; updatedAt: number }>,
  userId: string,
  token: string,
  updatedAt?: number,
  max?: number,
): Record<string, { token: string; updatedAt: number }>;

/** Sanitize a display/stored filename. */
export function safeFileName(name: unknown): string;

/** Sniff common image magic bytes → MIME. */
export function sniffImageMime(buf: Buffer): string | undefined;

/** Guess MIME from image sniff / filename extension. */
export function guessMime(name: string, type: string, buf: Buffer): string | undefined;

/** Best-effort retention cleanup of downloaded inbound media. */
export function pruneInboundDir(dir: string, retentionDays: number, log?: unknown): void;

/** Read a fetch Response body with a hard byte cap (content-length + streaming). */
export function readBodyWithCap(res: Response, limit: number, label: string): Promise<Buffer>;

/** AES-128-ECB (PKCS#7 padding) encrypt/decrypt + padded size. */
export function aesEcbEncrypt(plaintext: Buffer, key: Buffer): Buffer;
export function aesEcbDecrypt(ciphertext: Buffer, key: Buffer): Buffer;
export function aesEcbPaddedSize(plaintextSize: number): number;

/** Parse CDNMedia.aes_key (base64 of raw 16 bytes or of a 32-char hex string). */
export function parseAesKeyBase64(aesKeyBase64: string): Buffer;

/** Parse a raw 32-char hex AES key (e.g. image_item.aeskey). */
export function parseAesKeyHex(hex: string): Buffer;

/** Downloadable media items (image/file/video; voice rides on its transcript). */
export function extractInboundMediaItems(msg: Record<string, unknown>): Array<Record<string, unknown>>;

/**
 * Parse an iLink response body preserving uint64 message ids (message_id /
 * msg_id / svr_id) as strings — float64 JSON.parse loses precision above 2^53
 * and these ids are the reply-correlation anchors.
 *
 * @param raw - raw response text
 * @returns parsed payload with id keys preserved as strings
 */
export function parseJsonPreservingIds(raw: string): Record<string, unknown>;

/**
 * Map one iLink inbound message to the Host ChannelMessage SPI.
 *
 * @param channelName - Host channel id (must equal adapter.name)
 * @param msg - WeixinMessage from getupdates
 * @param contextTokens - internal message_id → context_token store (never exposed)
 * @returns Host ChannelMessage, or null when not forwardable
 */
export function toChannelMessage(
  channelName: string,
  msg: Record<string, unknown>,
  contextTokens: { set(id: string, token: string): void },
): ChannelMessage | null;

/**
 * Build a ChannelAdapter over an injectable transport.
 *
 * @param ctx - PluginChannelFactoryContext from the Host
 * @param deps - fetch/logger/now/randomId — injectable for tests
 * @returns Host ChannelAdapter bound to ctx.channelName
 */
export function createWeixinChannelAdapter(ctx: WeixinAdapterContext, deps?: WeixinFetchDeps): WeixinChannelAdapter;

/**
 * One-shot deployment migration (P6-4): adopt a pre-P6-4 single-file state
 * (inline bot_token under ${OCTOPI_HOME}/credentials/) into the target state
 * path. Idempotent — a present target is never overwritten. The vault move of
 * the inline token happens on the next loadState()/saveState() cycle.
 *
 * @param targetStatePath - The new default state file path
 * @returns Whether a legacy state file was adopted
 */
export function migrateLegacyState(targetStatePath: string): boolean;
export function migrateSingleInstanceState(targetStatePath: string): boolean;

export function queryPairingState(input: {
  instance: string;
  stateDir: string;
  channelsDir: string;
  secrets?: {
    get(key: string): Promise<string | null>;
  } | null;
}): Promise<{
  instance: string;
  paired: boolean | null;
  state: 'paired' | 'not_paired' | 'unknown' | 'legacy_pending';
  detail: string;
  instructions: string;
}>;

declare const plugin: {
  id: string;
  register(api: {
    registerChannel(
      id: string,
      factory: (context: WeixinAdapterContext) => Promise<WeixinChannelAdapter>,
    ): void;
    registerTool(
      definition: { name: string; description: string; parameters?: Record<string, unknown>; capabilities?: string[] },
      handler: (args?: { instance?: string }) => Promise<unknown>,
    ): void;
    getContributionInstance(kind: 'channel', id: string): WeixinChannelAdapter;
    /** P6-4: per-plugin 0700 state directory (created on first use). */
    ensureStateDir(): Promise<string>;
    /** Per-plugin 0700 state directory path (read-only use; no ensure). */
    stateDir?: string;
    /** P6-4: per-plugin secret namespace over the Host credentials vault. */
    secrets: {
      get(key: string): Promise<string | null>;
      set(key: string, value: string): Promise<void>;
      delete(key: string): Promise<boolean>;
    };
  }): void;
};
export default plugin;
