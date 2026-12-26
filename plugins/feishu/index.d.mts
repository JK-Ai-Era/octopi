import type { ChannelMessage, ChannelReply, ChannelSendReceipt } from '@octopi-agent/engine/harness/extension/plugin-ecosystem/channel-types.js';
import type { PluginApi } from '@octopi-agent/engine/harness/extension/plugin-ecosystem/plugins/api.js';

export interface FeishuPolicyOptions {
  dmMode?: 'open' | 'allowlist' | 'disabled';
  dmAllowlist?: string[];
  groupAllowlist?: string[];
  requireMention?: boolean;
  respondToMentionAll?: boolean;
}

export interface FeishuMediaOptions {
  /** Max size per inbound media file in bytes (default 20 MiB). */
  maxInboundBytes?: number;
  /** Max size per outbound attachment in bytes (adapter-side safety cap; default 100 MiB). */
  maxOutboundBytes?: number;
  /** Days to keep downloaded inbound media (0 = never prune; default 7). */
  retentionDays?: number;
}

/** Keep only well-formed inbound resource descriptors. */
export function filterResources(resources: unknown): Array<Record<string, unknown>>;

/** Tag an SDK error with its machine code (LarkChannelError.code). */
export function classifyFeishuError(error: unknown): Error & { code?: string };

/** Map provider/Host mentions to the structured SPI shape (entries without a provider id dropped). */
export function normalizeMentions(source: unknown): Array<{ id: string; name?: string; isBot?: boolean }>;

/** Host ChannelMention[] → SDK MentionInfo[]. */
export function toSdkMentions(mentions: unknown): Array<Record<string, unknown>>;

/** F6: build a Feishu interactive question card (one button per option). */
export function buildQuestionCard(card: { question: string; options: string[]; contextId: string }): Record<string, unknown>;

/** F6: answered-state card showing the chosen option. */
export function buildAnsweredQuestionCard(card: {
  question: string;
  options: string[];
  contextId: string;
  selected: string;
}): Record<string, unknown>;

export interface FeishuOptions {
  appId: string;
  policy?: FeishuPolicyOptions;
  media?: FeishuMediaOptions;
  /** Open-platform domain: "feishu" | "lark" (international) | custom base URL. */
  domain?: string;
  /** WebSocket handshake timeout in ms. */
  handshakeTimeoutMs?: number;
  /** Extra local file dir allowlist forwarded to SDK outbound.allowedFileDirs. */
  allowedFileDirs?: string[];
  /** SDK outbound passthrough: textChunkLimit / ssrfGuard / retry. */
  outbound?: Record<string, unknown>;
  /** SDK safety passthrough: dedup / chatQueue / batch. */
  safety?: Record<string, unknown>;
}

export interface FeishuAdapterContext {
  channelName: string;
  apiKey: string;
  options: Record<string, unknown>;
}

/** Structural view of the `@larksuiteoapi/node-sdk` surface the adapter uses. */
export interface FeishuSdkLike {
  createLarkChannel(opts: Record<string, unknown>): unknown;
}

export interface FeishuChannelAdapter {
  name: string;
  capabilities?: {
    attachments?: boolean;
    mentions?: boolean;
    replyInThread?: boolean;
    cards?: boolean;
  };
  sendQuestionCard?(
    conversationId: string,
    card: { question: string; options: string[]; contextId: string },
  ): Promise<{ providerMessageId?: string } | void>;
  markQuestionCardAnswered?(
    messageId: string,
    card: { question: string; options: string[]; contextId: string; selected: string },
  ): Promise<void>;
  setInteractionHandler?(handler: (evt: {
    channel: string;
    conversationId: string;
    userId: string;
    messageId?: string;
    answer?: string;
  }) => Promise<void> | void): void;
  start(handler: (msg: ChannelMessage) => Promise<void>): Promise<void>;
  /** Sends text + attachments; returns the provider message id receipt when available. */
  send(reply: ChannelReply): Promise<void | ChannelSendReceipt>;
  /** Health probe derived from the SDK WebSocket lifecycle when available. */
  status?(): { state: 'running' | 'dormant' | 'degraded' | 'retiring'; detail?: string };
  /** Management-surface picker source: recent inbound chats (newest first). */
  listConversations?(): Promise<Array<{ conversationId: string; lastSeenMs: number }>>;
  stop(): Promise<void>;
}

export interface FeishuAdapterDeps {
  /** Plugin state dir (inbound media lives under `<stateDir>/inbound`). */
  stateDir?: string;
}

/** Parse and validate `options` from one channels entry. Fails loud. */
export function parseOptions(raw: unknown): {
  appId: string;
  policy: Required<Pick<FeishuPolicyOptions, 'requireMention' | 'respondToMentionAll'>> & FeishuPolicyOptions;
  media: Required<FeishuMediaOptions>;
} & Pick<FeishuOptions, 'domain' | 'handshakeTimeoutMs' | 'allowedFileDirs' | 'outbound' | 'safety'>;

/** Sanitize a display/stored filename (no path separators / control chars / dot prefixes). */
export function safeFileName(name: unknown): string;

/** Map one Host ChannelAttachment to the SDK send() SendInput variant. */
export function attachmentSendInput(att: { path: string; name?: string; kind?: string }): Record<string, unknown>;

/** Best-effort retention cleanup of downloaded inbound media. */
export function pruneInboundDir(dir: string, retentionDays: number, log?: unknown): void;

/** Download inbound resources into the inbound dir and map to Host attachment refs. */
export function downloadInboundResources(
  chan: { downloadResource?: (fileKey: string, type: 'image' | 'file') => Promise<Buffer> },
  resources: Array<Record<string, unknown>>,
  dir: string | null,
  maxBytes: number,
  log?: unknown,
): Promise<Array<Record<string, unknown>>>;

/** Normalize a persisted recent-conversations list (dedupe, cap). */
export function normalizeRecentConversations(raw: unknown, max?: number): Array<{ conversationId: string; lastSeenMs: number }>;

/** Record a conversation sighting (newest first, dedupe, capped; mutates list). */
export function rememberConversationIn(
  list: Array<{ conversationId: string; lastSeenMs: number }>,
  conversationId: string,
  lastSeenMs: number,
  max?: number,
): Array<{ conversationId: string; lastSeenMs: number }>;

/**
 * Map one SDK normalized message to the Host ChannelMessage SPI.
 *
 * @param channelName - Host channel id (must equal adapter.name)
 * @param msg - SDK normalized message
 * @returns Host ChannelMessage, or null when the message carries no text
 */
export function toChannelMessage(channelName: string, msg: Record<string, unknown>): ChannelMessage | null;

/**
 * Build a ChannelAdapter over an SDK-like module.
 *
 * @param ctx - PluginChannelFactoryContext from the Host
 * @param lark - Module exposing `createLarkChannel(opts)` (real SDK or test fake)
 * @returns Host ChannelAdapter bound to ctx.channelName
 */
export function createFeishuChannelAdapter(ctx: FeishuAdapterContext, lark: FeishuSdkLike, deps?: FeishuAdapterDeps): FeishuChannelAdapter;

declare const plugin: { id: string; register(api: PluginApi): void };
export default plugin;
