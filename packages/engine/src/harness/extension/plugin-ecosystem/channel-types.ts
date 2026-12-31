/**
 * Channel Adapter — 消息渠道适配器契约
 *
 * @layer harness/extension/plugin-ecosystem — 插件 SPI，非 Core Kernel。
 * 实现方：Integration 协议适配器（HttpChannelAdapter 等）。
 *
 * 设计要点：
 * - 本文件只定义契约，不关心 HTTP / WebSocket 传输
 * - Plugin 通过 registerChannel(id, factory) 贡献命名工厂（contributes.channels），
 *   宿主按 channels[].plugin 引用实例化为本契约 adapter
 * - Gateway / Integration 按部署形态挂载具体 adapter
 */

export type ChannelMessageDelivery = 'continued' | 'followup' | 'run';

/**
 * 回复关联锚点（arch/outbound-messaging.md §2）：入站消息若是对某条既有消息的
 * 回复/引用，adapter 在此归一化两族锚点（确定性递减）：
 * - `messageId`：被引消息的 provider 原生 id（feishu reply message_id /
 *   email In-Reply-To / weixin ref_msg.svr_id）——出站侧 `ChannelSendReceipt.providerMessageId`
 *   的回锚面（OutboundLog 两级匹配 L1）；
 * - `quotedText`：被引文本（provider 不暴露被引 id 时的兜底，如 weixin 老客户端
 *   全文引用）。
 * 两者皆无的回复 = 无 L1 锚点，关联器走会话时间窗或 `unlinked`——不猜。
 */
export interface ChannelReplyTo {
  messageId?: string;
  quotedText?: string;
}

/**
 * adapter.send 的可选回执：provider 发放的出站消息 id（回复关联锚点）。
 * provider 无 id 时 adapter 如实返回空/void——绝不编造。
 */
export interface ChannelSendReceipt {
  providerMessageId?: string;
}

/**
 * Channel labels owned by built-in adapters. Plugin contributions must not
 * claim them. Reply routing looks up `channels.get(msg.channel)` — i.e. by the
 * **message label**, not by adapter name: the built-in HttpChannelAdapter
 * emits `channel: 'http'` (REST) and `channel: 'ws'` (WebSocket), so a plugin
 * registering either label would intercept built-in replies and command
 * short-replies.
 */
export const BUILTIN_CHANNEL_IDS = ['http', 'ws'] as const;

/**
 * Structured @ mention (provider-native identity). Adapters map this to their
 * provider's mention API — text must never hand-write `@username` placeholders.
 */
export interface ChannelMention {
  /** Provider-native user id (e.g. Feishu open_id). */
  id: string;
  /** Optional display name (provider renders its canonical name when omitted). */
  name?: string;
  /** Provider hint that the mentioned account is a bot. */
  isBot?: boolean;
}

/** Provider-neutral question card spec (adapters own the card schema/rendering). */
export interface ChannelQuestionCard {
  question: string;
  options: string[];
  /** Opaque correlation id echoed back in the interaction event. */
  contextId: string;
}

/** Inbound card interaction (button click) normalized across providers. */
export interface ChannelInteraction {
  channel: string;
  conversationId: string;
  /** Provider-native user id of the person who clicked. */
  userId: string;
  /** Provider message id of the card message (when available). */
  messageId?: string;
  /** Selected answer (option text) for question cards. */
  answer?: string;
  /** Correlation id echoed from `ChannelQuestionCard.contextId` (stale-card guard). */
  contextId?: string;
}

export interface ChannelMessage {
  id: string;
  channel: string;
  senderId: string;
  /**
   * 可信用户身份（E2 权益准入主体）：宿主入口从认证身份填充（WS/REST identity），
   * 渠道消息缺省由派发面回落 binding.ownerUserId（拍板「谁的 bot 谁负责」）；
   * **不是 senderId**（后者客户端可自报，评审 M2）。
   */
  userId?: string;
  senderName?: string;
  content: string;
  conversationId: string;
  timestamp: number;
  metadata?: Record<string, unknown>;
  /** Structured mentions extracted from the inbound provider message (never parsed from text). */
  mentions?: ChannelMention[];
  /**
   * 回复关联锚点（可选）：本消息是对某条既有消息的回复/引用时由 adapter 提取
   * （详见 {@link ChannelReplyTo}）。无关回复不带此字段——绝不猜测性填充。
   */
  replyTo?: ChannelReplyTo;
  /** Runtime 受理后的真实去向；宿主回执用，不进入模型。 */
  delivery?: ChannelMessageDelivery;
  /** 宿主传入；Runtime 实际受理后由 Gateway 调用。 */
  onDelivery?: (delivery: ChannelMessageDelivery) => void;
}

/**
 * 出站附件（宿主已做路径策略校验后的绝对路径 + 元数据）。
 * adapter 在 `send()` 中读取 `path`（源文件为宿主校验过的可读绝对路径）；
 * 不能发附件的 adapter 必须在 `capabilities.attachments` 声明能力缺失——
 * 宿主据此在调用 send() 前 fail-loud 拒绝，绝不静默丢附件。
 */
export interface ChannelAttachment {
  /** 可读绝对路径（realpath 后；宿主已过 allowed roots + 敏感名拦截） */
  path: string;
  /** 展示文件名；缺省用 basename(path)（由 adapter 决定） */
  name?: string;
  /** MIME 类型（宿主导出提示；adapter 可据此选媒体类型） */
  mime?: string;
  /** 语义分类；adapter 映射到 provider 媒体类型 */
  kind?: 'image' | 'file' | 'audio' | 'video';
  /** 文件字节数（宿主 stat；审计与 provider 长度字段用） */
  sizeBytes?: number;
}

export interface ChannelReply {
  channel: string;
  conversationId: string;
  content: string;
  replyToId?: string;
  /** Structured @ mentions (provider-native ids); only valid with a text body. */
  mentions?: ChannelMention[];
  /** Reply inside the referenced message's thread/topic (provider-native). */
  replyInThread?: boolean;
  /**
   * 可选出站附件：adapter 在文本内容之后发送。仅在 adapter 声明
   * `capabilities.attachments === true` 时可达（宿主先闸后调 send）。
   */
  attachments?: ChannelAttachment[];
  metadata?: Record<string, unknown>;
}

/**
 * Adapter runtime state for health aggregation. `retiring` marks the drain
 * window before a hot-reload swap or shutdown; `degraded` means the adapter is
 * alive but impaired (e.g. backing off after repeated failures).
 */
export interface ChannelAdapterStatus {
  state: 'running' | 'dormant' | 'degraded' | 'retiring';
  /** Human-readable elaboration, e.g. why the adapter is degraded. */
  detail?: string;
}

export interface ChannelAdapter {
  name: string;
  start(handler: (msg: ChannelMessage) => Promise<void>): Promise<void>;
  /**
   * 可选能力声明（缺失/未声明 = 不支持）。宿主在调用 send() 前按此拒绝
   * 超出能力的请求（如带 attachments 的回复发往未声明能力的 adapter）。
   */
  capabilities?: {
    /** 支持 ChannelReply.attachments（按 file/image 等发送，不静默丢弃） */
    attachments?: boolean;
    /** 支持 ChannelReply.mentions（结构化 @，provider 原生 mention API） */
    mentions?: boolean;
    /** 支持 ChannelReply.replyInThread（话题内回复） */
    replyInThread?: boolean;
    /** 支持问答案卡片（sendQuestionCard / markQuestionCardAnswered / cardAction 回调） */
    cards?: boolean;
  };
  /**
   * 发送出站消息。返回 {@link ChannelSendReceipt}（provider 消息 id）供出站
   * 记录回锚（回复关联 L1）；provider 无 id 或 adapter 未实现时返回空回执
   * 或 void——回执是可选增强，不是义务。
   */
  send(reply: ChannelReply): Promise<void | ChannelSendReceipt>;
  stop(): Promise<void>;
  /**
   * Optional ephemeral process signal ("typing" / working indicator) for a
   * conversation. The Host calls it when an inbound message's run starts
   * (`'start'`) and when that run settles — success, failure, or skip
   * (`'stop'`). Fire-and-forget: failures are logged and never affect the run.
   * Adapters without a native typing concept omit this method.
   */
  typing?(conversationId: string, state: 'start' | 'stop'): Promise<void> | void;
  /**
   * Optional interactive question card (F6): render `options` as provider
   * buttons; a click arrives through the handler registered by
   * `setInteractionHandler`. Returns the provider message id when available.
   */
  sendQuestionCard?(
    conversationId: string,
    card: ChannelQuestionCard,
  ): Promise<{ providerMessageId?: string } | void>;
  /** Optional: update a sent question card to reflect the chosen answer. */
  markQuestionCardAnswered?(
    messageId: string,
    card: ChannelQuestionCard & { selected: string },
  ): Promise<void>;
  /** Optional: register the card-interaction handler (gateway calls after start). */
  setInteractionHandler?(handler: (evt: ChannelInteraction) => Promise<void> | void): void;
  /**
   * Optional health probe. Adapters that do not implement it are reported as
   * `running` after a successful start() — the contract guarantees start/stop
   * symmetry, so "started" is the truthful default, not a placeholder.
   */
  status?(): ChannelAdapterStatus;
  /**
   * Optional active connectivity probe (settings/管理面「体检」): performs a
   * live check (e.g. SMTP verify) and reports the resulting state. Heavier
   * than status() — call on demand from management surfaces, never from
   * health polling.
   */
  check?(): Promise<ChannelAdapterStatus>;
  /**
   * Optional pairing entry (管理面「配对」): fetches a scan-to-pair QR payload
   * and returns it immediately; confirmation continues in the adapter's
   * background (status() reflects progress). This is a live-instance
   * operation owned by the management surface — agent tools must not drive it
   * (cross-process instances are unreachable from run-serve-child).
   */
  pair?(): Promise<ChannelPairingResult>;

  /**
   * Management-surface query: recent inbound conversations (most recent
   * first) — the picker source for notification-endpoint `target` fields.
   * Absent means the channel offers no picker and the UI falls back to
   * manual target entry. Read-only; never fabricates entries.
   */
  listConversations?(): Promise<ChannelConversation[]>;
}

/**
 * A recent inbound conversation, surfaced by {@link ChannelAdapter.listConversations}.
 * `conversationId` is exactly what an endpoint `target` expects for this channel.
 */
export interface ChannelConversation {
  /** Opaque conversation id (the reply target of inbound messages). */
  conversationId: string;
  /** Epoch ms of the last inbound message seen from this conversation. */
  lastSeenMs: number;
}

/**
 * Outcome of {@link ChannelAdapter.pair}. `qrContent` is the scan target
 * (QR text/URL) — render it as a QR code for the user; it is not a credential.
 */
export interface ChannelPairingResult {
  status: 'awaiting_scan' | 'already_paired' | 'pairing_in_progress' | 'channel_not_started';
  /** Scan target for the pairing QR (render as QR image; never a secret). */
  qrContent?: string;
  message?: string;
}
