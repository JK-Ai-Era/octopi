# Email Channel Adapter（出厂插件）

SMTP 出站渠道适配器（邮件内置化 P1，设计见仓库 `arch/email.md` / `arch/notification-endpoints.md`）。
一个 `~/.octopi/channels/<name>.json` 文件 = 一个邮箱账号实例，支持同插件多实例。

## 配置（`~/.octopi/channels/<name>.json`，octopi.json channels[] 已退役）

```jsonc
// ~/.octopi/channels/email-work.json
{
  "name": "email-work",                    // 渠道实例名（= 文件名；注册键/消息 label）
  "plugin": "email",
  "apiKeyRef": "${EMAIL_WORK_PASSWORD}",   // SMTP 密码（只存引用形态；明文进凭证库/环境变量）
  "options": {
    "address": "me@corp.com",              // 发件地址（From；默认也是 SMTP 登录用户）
    "smtpUser": "auth@corp.com",           // 可选：登录用户 ≠ 发件地址时指定
    "smtp": { "host": "smtp.corp.com", "port": 587, "secure": false },
    "imap": { "host": "imap.corp.com", "port": 993, "secure": true }  // P2/P3 收信用
  }
}
```

管理面（WebUI 集成中心）读写同一存储；`octopi migrate channels` 把旧 `octopi.json`
`channels[]` 一次性迁出（明文密钥自动入凭证库）。

## 行为

- `send(ChannelReply)`：`to` = `conversationId`（逗号分隔多收件人）；主题/html 走
  `reply.metadata.subject` / `reply.metadata.html`，缺省主题 = 正文首行（≤120 字符），
  空正文回落 `octopi notification`。
- 发送失败：状态降级 `degraded` + `detail`，错误照常上抛（gateway 负责重试/notifyError）。
- `check()`：SMTP `verify()` 活性体检（纯探针，不改生命周期状态）；`verify()` 不确认连通
  时如实报 `degraded`。管理面「体检」按钮的接入在 P1 步骤 5（集成页）；IMAP 活探针随 P2。
- **密钥红线**：`options` 任意深度禁止密钥形态键（`pass/password/auth/token/secret/…`）
  ——含 nodemailer 的 `auth: { pass }` 嵌套形态；未知顶层键 fail-loud 拒收。
- 入站（IMAP IDLE → 会话）随连接中心落地（`arch/connections.md`）。
- 回复关联锚点（`arch/outbound-messaging.md` §2）：`send()` 回传服务器 messageId 作
  `ChannelSendReceipt.providerMessageId` 回执（与回复邮件 `In-Reply-To` 同值，L1 直连）；
  读信解析提取 `inReplyTo` 字段（入站 ChannelMessage 接线随连接中心，解析面已就绪）。
