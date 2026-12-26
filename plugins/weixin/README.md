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
| `options.statePath` | Where `{baseurl, get_updates_buf, recent_conversations, context_tokens}` is persisted (chmod 600). Default `<api.stateDir>/weixin-clawbot-state.json` (P6-4). `bot_token` lives in the Host credentials vault via `api.secrets`; without vault injection (standalone use) the token stays inline in this file (legacy mode). |
| `options.verifyCode` | Numeric pairing code shown on the phone, when the flow asks for one. |
| `options.loginTimeoutMs` | Pairing wait budget (default 5 minutes). |
| `options.allowHosts` | Extra trusted host names beyond `*.weixin.qq.com` (server-provided `baseurl` / redirect hosts are validated). |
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
  (`parseJsonPreservingIds`, float64 would corrupt them). `send()` returns the
  provider `message_id` receipt so outbound messages can be re-anchored. The
  `partial_text` quote fragment is not reconstructed (no id + no full text ⇒
  no anchor, honestly).
- The polling loop has a client watchdog (90 s) and exponential backoff on
  network errors; instant empty responses are rate-padded so a misbehaving
  server cannot busy-loop the process.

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
- **Quote cache** (filled quoted text for id-only quotes) and **inbound
  crash-recovery / dedupe** are not implemented yet — the cursor still advances
  on acceptance (at-most-once on crash), and quoted text is present only when
  the client includes it.
- Group messaging is unverified against live traffic (the bot API has no group
  chat support; group messages are skipped).
- The ~24 h connection lifetime of the pairing is not yet auto-renewed; when
  the token dies the channel **goes dormant** (state cleared) and the WebUI
  配对 (Pair) button is the single re-pairing entry — no unattended re-login churn.
- `base_info.channel_version` is still pinned to `2.4.6`; verify against the
  live backend before relying on higher protocol features.

## Protocol sources

Contract derived from community documentation of the official iLink Bot API
(`lmwacn/weixin-clawbot-api` DOCS) cross-checked against the official plugin's
observed behavior (`@tencent-weixin/openclaw-weixin`). The protocol is
Tencent's official Bot API surface but has no official public field-level docs
— pin behavior with the tests in `tests/plugin-weixin-channel.test.ts` when
upgrading.
