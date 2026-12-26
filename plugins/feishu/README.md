# feishu

Channel contribution (`feishu`) for Feishu (Lark) bots, built on the official
`@larksuiteoapi/node-sdk` **long connection** (WebSocket) transport — no public
callback URL, domain, or TLS certificate is required; the gateway only needs
outbound access to Feishu.

The SDK owns transport, reconnect, event dedup, mention detection and the
policy gates (DM/group allowlists, mention requirement). This plugin is a thin
adapter that maps the SDK's normalized message to the Host `ChannelMessage` SPI
and maps `ChannelReply` back to `send()`.

## Install

```sh
cd examples/plugins/feishu-channel
npm install
```

Point `plugins.loadPaths` at the `examples/plugins` directory (or copy this
folder into your plugin load path).

## Feishu open platform setup

1. Create an **enterprise self-built app** at <https://open.feishu.cn> and note
   the **App ID** (`cli_…`) and **App Secret**.
2. Enable **bot capability** for the app.
3. Grant message permissions, at least `im:message` (read) and
   `im:message:send_as_bot` (send), plus `im:message.group_at_msg:readonly` /
   `im:message.p2p_msg:readonly` as needed.
4. Under **Event Subscription**, add `im.message.receive_v1` and set the
   subscription mode to **长连接 / long connection** (no callback URL needed).
5. **Create a version and publish it** — permissions and event subscriptions do
   not take effect until the version is published.

## Configure

```json
{
  "plugins": { "loadPaths": ["~/.octopi/plugins"] },
  "channels": [
    {
      "plugin": "feishu",
      "apiKey": "${FEISHU_APP_SECRET}",
      "options": {
        "appId": "cli_xxxxxxxxxxxxxxxx",
        "policy": {
          "dmMode": "open",
          "requireMention": true
        }
      }
    }
  ],
  "session": { "dmScope": "per-conversation" }
}
```

| Field | Where | Meaning |
|---|---|---|
| `apiKey` | `channels[].apiKey` | Feishu **App Secret**. Use a `${ENV_VAR}` reference — secrets never belong in `options`. |
| `options.appId` | required | Feishu App ID (`cli_…`). |
| `options.policy.dmMode` | `open` \| `allowlist` \| `disabled` | Who may DM the bot. Default `open`. (`pair` is rejected: the SDK does not implement it yet and would treat it as open.) |
| `options.policy.dmAllowlist` | `string[]` | Sender open ids, used when `dmMode` is `allowlist`/`pair`. |
| `options.policy.groupAllowlist` | `string[]` | Chat ids (`oc_…`) the bot responds in. Unset = all groups it is added to. |
| `options.policy.requireMention` | boolean | Groups: respond only when @-mentioned. Default `true`. |
| `options.policy.respondToMentionAll` | boolean | Respond to @all. Default `false` (spams). |
| `options.media.maxInboundBytes` | number | Max size per inbound media file in bytes. Default `20971520` (20 MiB). Enforced after the SDK's `downloadResource` returns a Buffer (the SDK exposes no streaming hook). |
| `options.media.maxOutboundBytes` | number | Max size per outbound attachment in bytes (adapter-side safety cap). Default `104857600` (100 MiB). |
| `options.media.retentionDays` | number | Days to keep downloaded inbound media under `<stateDir>/inbound`. `0` = never prune. Default `7`. |
| `options.domain` | string | Open-platform domain (`"feishu"`, `"lark"` for international, or a custom base URL). Default: SDK default (Feishu China). |
| `options.handshakeTimeoutMs` | number | WebSocket handshake timeout in ms. Unset = SDK leaves the handshake unbounded. |
| `options.allowedFileDirs` | string[] | Extra local-file directory allowlist forwarded to SDK `outbound.allowedFileDirs` (defense in depth on top of the Host's outbound path policy). Unset = SDK's POSIX critical-dir blocklist only. |
| `options.outbound` | object | SDK outbound passthrough: `textChunkLimit` (long markdown split limit in chars; SDK default `3500`), `ssrfGuard` (boolean), `retry.{maxAttempts, baseDelayMs}`. Unknown keys/non-numbers fail loud. Merged with `allowedFileDirs`. |
| `options.safety` | object | SDK safety passthrough: `dedup.{ttl, maxEntries}`, `chatQueue.enabled`, `batch.text` (`delayMs`, `longThresholdChars`, `longDelayMs`, `maxMessages`, `maxChars`) and `batch.media` (`delayMs`, `maxItems`). Unknown keys fail loud. |

**Security note.** A Feishu channel lets whoever can message the bot drive an
agent with real tools. A self-built app is visible to its creator only by
default, but once the bot is added to a group (or the app's visibility is
widened), every member can drive it. Set `dmMode: "allowlist"` with explicit
`dmAllowlist` and/or `groupAllowlist` in anything beyond a personal setup.

`session.dmScope: "per-conversation"` keeps one session per Feishu chat (a
group chat shares a session across members; each p2p chat gets its own). The
default `dmScope` splits sessions per sender instead. **Note the scope is
global**: with `per-conversation`, HTTP REST callers that send no
`conversationId` all map to the same `default` conversation — set it only when
IM-style scoping fits every channel.

The `octopi chat` / TUI loop expects an HTTP channel (it polls the gateway's
REST port); a plugin-only `channels` setup has no listener to poll — keep a
`type: "http"` entry when you need local chat too.

## Behavior notes

- **Forwarded content types (F5)**: `text`, `post`, `merge_forward`
  (real forwarded conversation), `interactive` (card text pieces), `vote`,
  `todo`, `video_chat`, `location`, `calendar` / `general_calendar` /
  `share_calendar_event` (formatted event fields), and `share_chat` /
  `share_user` (identity card markers carrying the real chat/user id — names
  are never invented) forward the SDK-normalized content verbatim. Media and
  placeholder-only types (image / file / audio / video / sticker / folder /
  hongbao / system / unknown) never forward the SDK's placeholder text
  (`![image](key)`, `[file]`, …) — that would
  fabricate user input. Media (image / file / audio / video / sticker) is
  downloaded via the SDK's `downloadResource` into `<stateDir>/inbound` (0600)
  and delivered as `metadata.attachments` (`TriggerAttachmentRef[]`), subject
  to `options.media`. The plugin state dir is a **transit area only**: before
  dispatch the Host copies these files into the session attachment area
  (`sessions/<sid>/attachments`) and rewrites `path`, so images hydrate into
  vision, read tools can read them, and the agent can send them back out.
  A media-only message whose downloads all fail is skipped
  (logged), never turned into fake text; a message with text keeps the text.
- **Structured mentions & thread replies (F9)**:
  inbound provider mentions arrive as `ChannelMessage.mentions`
  (`{ id, name?, isBot? }` from `openId`/`userId`; entries without a provider
  id are dropped). Outbound `ChannelReply.mentions` maps to SDK
  `SendOptions.mentions` (rendered as real `<at user_id>` tokens — the text
  never hand-writes `@name`), and `ChannelReply.replyInThread` maps to SDK
  `replyInThread` (requires `replyToId`). Both anchor only the first outbound
  message; mentions require a text body (attachments-only fails loud). The
  adapter declares `capabilities: { attachments: true, mentions: true,
  replyInThread: true }`; the gateway rejects `send_message mentions` on
  channels without `capabilities.mentions` (`mentions_unsupported`). Replies to
  inbound messages carrying `metadata.threadId` automatically set
  `replyInThread`.
- **Question cards (F6)**: `capabilities.cards: true`; `sendQuestionCard`
  sends an interactive card with one button per option (button `value` =
  `{ qid, answer }`), `markQuestionCardAnswered` calls the SDK `updateCard` to
  show the chosen option, and the `cardAction` event is normalized to
  `ChannelInteraction` (`channel`, `conversationId`, `userId`, `messageId`,
  `answer`). Used by the Host for `ask_user` options and tool-approval requests
  (批准本次/本会话/始终/拒绝); falls back to plain text if card send fails.
- **Outbound attachments** are supported (`capabilities.attachments: true`):
  `ChannelReply.attachments` items are sent after the markdown text as SDK
  `image` / `file` / `audio` / `video` sends (images by kind, files keep their
  `name`). `replyTo` anchors only the first outbound message of a multi-part
  reply; the receipt is the first provider message id. Size is checked before
  any message is sent (`options.media.maxOutboundBytes`); if a provider failure
  happens mid-batch the error is a `PartialDeliveryError` whose message starts
  with `partial_delivery: X of Y parts already delivered` — do not blindly
  resend.
- **Management surface**: `status()` mirrors the SDK WebSocket lifecycle
  (`connected` → running, `connecting` / `reconnecting` / `failed` →
  degraded), and `listConversations()` returns recent inbound chats (persisted
  under `<stateDir>/feishu-recent.<channelName>.json`) as the notification
  endpoint picker source.
- Replies are sent as Feishu **markdown** messages (post `md` element: bold /
  code / links / headings / lists / code fences render natively; the SDK falls
  back to plain text automatically if the format is rejected).
- Multiple Feishu apps are supported as multiple `channels` entries under the
  same `feishu` contribution via `channels[].name` (e.g. `feishu-work` /
  `feishu-personal`); each instance gets its own lifecycle, health entry and
  recent-conversations file.
- The connection is established at gateway start and fails the start loudly
  when the handshake cannot complete (bad credentials show up here).
- SDK errors keep their machine code: `classifyFeishuError` wraps a
  `LarkChannelError` as `feishu-channel: send failed [rate_limited]: …` (codes:
  `format_error` / `target_revoked` / `rate_limited` / `permission_denied` /
  `upload_failed` / `ssrf_blocked` / `send_timeout` / `not_connected` /
  `unknown`) with `error.code` preserved for callers and logs.

## Permissions checklist (typical personal assistant)

| Permission | Why |
|---|---|
| `im:message` | receive message content |
| `im:message:send_as_bot` | reply |
| `im:message.group_at_msg:readonly` | receive group @-mentions |
| `im:message.p2p_msg:readonly` | receive p2p messages |
| `im:resource` | upload / download media for outbound attachments and inbound media |
| message-update permission (console: 更新消息/卡片) | `updateCard` when a question/approval card is marked answered (`markQuestionCardAnswered`) |
| card callback event — console: `card.action.trigger` | button clicks on question/approval cards (`cardAction` → `ChannelInteraction`) |
| event `im.message.receive_v1` | receive inbound messages |

Notes:
- Structured @ mentions and thread replies use the normal bot send
  permission; no extra scope is documented here beyond `im:message:send_as_bot`.
- `senderName` (F13) is passed through when the SDK supplies it (it needs a
  `resolveSenderName` resolver / provider-provided mention names); the plugin
  makes no extra contact lookup, so unnamed senders stay unnamed rather than
  being guessed.

**Group chats caveat**: with the default `policy.requireMention: true` the SDK
drops group messages that do not @ the bot — so a **text** answer to a channel
`ask_user`/approval question in a group must @ the bot to reach the Host
(card button clicks via `cardAction` are not subject to the mention gate and
work without @-ing).

(Exact permission/event names follow the Feishu developer console; publish a
new app version after changing permissions.)
