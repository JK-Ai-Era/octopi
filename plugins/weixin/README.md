# weixin (WeChat ClawBot)

Channel contribution (`weixin`) for WeChat personal accounts, built on
Tencent's official **iLink Bot API** (the "ClawBot" plugin surface,
`ilinkai.weixin.qq.com`) — the sanctioned bot channel, not a client hook or
web-protocol hack. Zero runtime dependencies (Node.js 20.3+ — `AbortSignal.any` is used).

This plugin speaks the iLink protocol directly, like the feishu plugin speaks
the Feishu SDK: the official OpenClaw plugin is only a reference
implementation of the same protocol. No public callback URL is needed —
messages arrive over HTTP **long polling**.

## Prerequisites

1. WeChat **8.0.70+** (iOS) / 8.0.69+ (Android).
2. The **ClawBot plugin entry** must be visible in WeChat → Me → Settings →
   Plugins (it is rolled out in batches; no entry means your account is not
   in the rollout yet).
3. `plugins.loadPaths` includes this plugin's directory.

## Configure

```json
{
  "channels": [
    {
      "plugin": "weixin",
      "options": { }
    }
  ],
  "session": { "dmScope": "per-peer" }
}
```

| Option | Meaning |
|---|---|
| `options.statePath` | Where `{baseurl, get_updates_buf, recent_conversations, context_tokens, inbound_journal, recent_inbound_ids, quote_cache}` is persisted (chmod 600, atomic tmp+rename). Default `<api.stateDir>/weixin-clawbot-state.<channelName>.json` (P6-4). `bot_token` lives in the Host credentials vault via `api.secrets`; without vault injection (standalone use) the token stays inline in this file (legacy mode). |
| `options.verifyCode` | Numeric pairing code shown on the phone, when the flow asks for one. |
| `options.loginTimeoutMs` | Pairing wait budget (default 5 minutes). |
| `options.allowHosts` | Extra trusted host names beyond `*.weixin.qq.com` (server-provided `baseurl` / redirect hosts are validated). |
| `options.channelVersion` | Upstream openclaw-weixin protocol version reported as `base_info.channel_version` (wire form `<major.minor.patch>/octopi`; the server only compares the first three numbers). Default `2.4.10` (latest published upstream). Set a newer value and restart when the server raises its floor — no plugin release needed. |
| `options.routeTag` | Optional route tag: sent as the `SKRouteTag` header and as `_cradle_hostname=g<tag>` on every API URL. |
| `options.escapeMarkdownUnderscore` | W10 opt-in (default `false`): replace ASCII `_` with full-width `＿` outside inline-code spans and fenced code blocks (WeChat renders `_` as italic). |
| `options.media.maxInboundBytes` | Max size per inbound media file in bytes (default `20971520` = 20 MiB). Enforced via `Content-Length` pre-check + capped stream read (cancels once exceeded, never buffers the whole oversize body). |
| `options.media.maxOutboundBytes` | Max size per outbound attachment in bytes (adapter-side safety cap; checked before any message is sent; default `104857600` = 100 MiB). |
| `options.media.retentionDays` | Days to keep downloaded inbound media under `<stateDir>/inbound`; `0` = never prune (default `7`). |

## First run (pairing)

The channel starts **dormant** when unpaired — it never blocks gateway
startup and never hammers the pairing endpoint. To pair, open the WebUI →
**集成 (Integrations)** → select the weixin instance → **配对 (Pair)**: it
returns a QR payload to scan with WeChat (rendered in the dialog). After you
confirm on the phone, the channel activates automatically. If the QR expires,
click Pair again. The `weixin_status` tool reports the persisted pairing
state for agents — pairing itself is an operations action, not an agent task.

When a persisted pairing dies later (`errcode=-14`), the adapter re-prints a
QR in the gateway log and waits — with capped retries and exponential backoff,
so an unattended dead token degrades to idle instead of churning.

## Behavior notes

- **Inbound text and media**: text items are forwarded; `voice_item.text` (the
  speech-to-text transcript WeChat provides) is used as message text. Image /
  file / video items are downloaded from the CDN (AES-128-ECB + PKCS#7
  decryption, `image_item.aeskey` preferred over `media.aes_key`), saved under
  `<stateDir>/inbound` (0600) and delivered as `metadata.attachments`
  (`TriggerAttachmentRef[]`), subject to `options.media`. The plugin state dir
  is a **transit area only**: before dispatch the Host copies these files into
  the session attachment area (`sessions/<sid>/attachments`) and rewrites
  `path`, so images hydrate into vision, read tools can read them, and the
  agent can send them back out. A message with text
  keeps the text if a download fails; a media-only message whose downloads all
  fail is skipped (logged), never given fabricated text. The bot's own messages
  are ignored (loop guard). **Group messages are skipped explicitly** — the
  in-group reply target is unverified and answering via DM to the sender would
  silently mis-deliver.
- **Typing (W4, SPI `typing(conversationId, state)`)**: when the Host starts a
  run for an inbound message the adapter fetches a per-user `typing_ticket` via
  `getconfig` (cached 10 minutes, cleared on re-login) and posts `sendtyping`
  with `status: 1`; when the run settles it posts `status: 2` with the cached
  ticket. Requests are serialized so cancel never overtakes typing; failures
  are logged and never thrown; unpaired adapters ignore the call.
- **Outbound attachments** (`capabilities.attachments: true`): each item is
  uploaded to the iLink CDN (`getuploadurl` → AES-128-ECB ciphertext POST →
  `x-encrypted-param`) and sent as its own `sendmessage` (protocol: one item
  per message; the text caption is sent first as a separate message). Images
  (`image_item` with `mid_size` + `hd_size`), videos (`video_item` with
  `video_size` + `video_md5`) and files (`file_item` with `file_name`, `len`,
  plaintext `md5`) are supported; outbound voice is rejected explicitly (the
  platform does not send it). Size is checked before any message is sent
  (`options.media.maxOutboundBytes`); if a provider failure happens mid-batch
  the error is a `PartialDeliveryError` whose message starts with
  `partial_delivery: X of Y parts already delivered` — do not blindly resend.
  CDN download/upload requests use `redirect: 'manual'` (the trusted-host check
  cannot be bypassed by a 30x) and explicit timeouts.
- **`context_token` persistence**: the latest inbound context token is kept per
  user in the state file (`context_tokens`, cleared on re-login) and used for
  replies and proactive sends after a restart; replies prefer the token tied to
  the inbound message id when available.
- **Error semantics**: `sendmessage` `ret=-2` (user has not messaged in 24h /
  rate-limited / invalid payload) is classified as `SEND_REJECTED` with an
  actionable message; `ret`/`errcode -14` is `TOKEN_EXPIRED` (the poll loop
  re-pairs).
- Replies are sent as text messages carrying the inbound `context_token`
  (WeChat's reply-context requirement). That token is **time-boxed and
  sensitive** — it never leaves the adapter (never in the SPI, events, or
  logs) and is persisted only in the 0600 state file (`context_tokens`, per the
  protocol's persist-across-restarts rule, cleared on re-login); replies
  without a resolvable token degrade to a plain send.
- Sessions: `conversationId` is the sender's iLink user id, so
  `dmScope: "per-peer"` behaves naturally. Group support (`group_id`) is
  preserved in `metadata.groupId` but not verified live yet.
- **Reply anchors** (host reply correlation, `arch/outbound-messaging.md` §2):
  a quote-reply carries `ref_msg` — the quoted message id (`svr_id`, falling
  back to `message_item.msg_id`) and quoted text. Both are exposed on the SPI
  as `replyTo { messageId, quotedText }`; uint64 ids are preserved verbatim
  (`parseJsonPreservingIds`, float64 would corrupt them). **Quote cache (W7)**:
  inbound message text is remembered in `quote_cache` (sender-scoped, 30-day
  TTL, capped at 5000 entries) so an id-only quote (or a `partial_text`
  fragment) is backfilled with the full quoted text; without a cache hit the
  fragment is never guessed into an anchor.
- **Inbound journal + dedupe (W6)**: the new cursor and the batch journal are
  persisted atomically in one state write before delivery starts; delivered
  message keys (`recent_inbound_ids`, last 5000) suppress server redelivery.
  A process crash leaves pending entries in `inbound_journal`, which are
  replayed on the next start (at-least-once instead of silent loss). Handler
  errors are logged and settled so a poison message cannot replay forever;
  duplicates remain possible only for a crash between handler side effect and
  settle.
- The polling loop has a client watchdog (90 s) and exponential backoff on
  network errors; instant empty responses are rate-padded so a misbehaving
  server cannot busy-loop the process.
- **Protocol version (W8)**: `base_info.channel_version` is
  `<upstream>/octopi` (first three numbers = upstream openclaw-weixin version;
  suffix ignored by the server) and `iLink-App-ClientVersion` encodes the same
  upstream version — both come from one constant (`2.4.10`, latest published
  upstream) or `options.channelVersion`. Server version rejection is surfaced
  as `CHANNEL_VERSION_UNSUPPORTED` with an instruction to raise the option.

## Security

- Since P6-4 `bot_token` lives in the Host credentials vault (AES-GCM, bound
  to this plugin via `api.secrets`); the state file only holds runtime state
  (`baseurl`, cursor) and is written with mode 600 inside the plugin's 0700
  stateDir. Deployments from earlier versions (single state file with the
  token inline under `credentials/`) migrate automatically on first start
  (`migrateLegacyState`); in standalone/legacy mode without vault injection
  the token stays inline in the state file — keep such files out of backups
  you do not control.
- `context_token`, `bot_token`, and full media URLs must never be logged; the
  adapter's log lines are pre-redacted accordingly.
- Server-provided hosts are validated against `https://*.weixin.qq.com` unless
  explicitly allow-listed.

## Known limits

- **Voice media** is not downloaded: WeChat's speech-to-text transcript
  (`voice_item.text`) is forwarded as text; a voice message without a
  transcript has no text and is skipped. Outbound voice is not supported.
- Group messaging is unverified against live traffic (the bot API has no group
  chat support; group messages are skipped).
- The ~24 h connection lifetime of the pairing is not yet auto-renewed; when
  the token dies the channel **goes dormant** (state cleared) and the WebUI
  配对 (Pair) button is the single re-pairing entry — no unattended re-login churn.
- The server's minimum/ceiling protocol version is not published; the default
  `options.channelVersion` tracks the latest published upstream release. If the
  server raises its floor, send failures/pairing report
  `CHANNEL_VERSION_UNSUPPORTED` — bump the option (no release needed) after
  checking the upstream `@tencent-weixin/openclaw-weixin` version.

## Protocol sources

Contract derived from community documentation of the official iLink Bot API
(`lmwacn/weixin-clawbot-api` DOCS) cross-checked against the official plugin's
observed behavior and protocol reference
(`Tencent/openclaw-weixin` `docs/protocol.md`, which documents the
`channel_version` prefix/suffix rule and the generation alignment). The
protocol is Tencent's official Bot API surface but has no official public
field-level docs — pin behavior with the tests in
`tests/plugin-weixin-channel.test.ts` when upgrading.
