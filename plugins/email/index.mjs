/**
 * Email channel adapter (factory plugin) — SMTP send-side + IMAP probe.
 *
 * P1 of the email-integration plan (arch/email.md §3/§7): one adapter instance
 * per mailbox account. `channels[]` entries with `plugin: "email"` instantiate
 * this factory once per entry; the instance name (`channels[].name`) is the
 * channel label and the gateway registry key.
 *
 * options shape (secrets never live here — the SMTP/IMAP password goes through
 * `apiKey`, typically a `${ENV}` reference resolved by the host):
 *   {
 *     address:  string                    // From address (also SMTP auth user by default)
 *     smtpUser?: string                   // SMTP auth user when it differs from address
 *     imapUser?: string                   // IMAP login user when it differs from address
 *     smtp:     { host, port?, secure?, ... }  // passed through to nodemailer (non-secret)
 *     imap?:    { host, port?, secure?, ... }  // read side (P2): passed through to imapflow
 *   }
 *
 * Inbound (IMAP IDLE → ChannelMessage) lands with the connections plan
 * (arch/connections.md); `start(handler)`'s parameter stays unused until that
 * push path exists. Subject/html ride `reply.metadata` (`subject`, `html`);
 * without `metadata.subject` the first content line becomes the subject.
 *
 * Entry contract: `export default { id, register }` (PluginLoader v1 —
 * loader.ts rejects anything else).
 */

import { createTransport } from 'nodemailer';
import { buildImapOptions, probeImap } from './imap.mjs';
import { registerEmailAttachmentTool, registerEmailReadTools, registerEmailSendTools } from './tools.mjs';

/** 任意深度禁止出现的密钥形态键名（密钥只走 apiKey / 凭证通道） */
const BANNED_SECRET_KEYS = new Set([
  'pass',
  'password',
  'passwd',
  'secret',
  'token',
  'auth',
  'apikey',
  'api_key',
  'accesskey',
  'access_key',
  'passphrase',
  'credentials',
]);

/** options 顶层允许的键（未知键 fail-loud——与 feishu-channel 校验严格度对齐） */
const ALLOWED_OPTION_KEYS = new Set([
  'address',
  'smtpUser',
  'imapUser',
  'smtp',
  'imap',
  // 发送授权第二级配置（arch/email.md §5）：白名单/模式/护栏
  'contacts',
  'sendConfirm',
  'sendGuardrails',
]);

/**
 * @param {unknown} value - 待校验值
 * @param {string} name - 字段名（错误信息用）
 * @returns {string} 非空字符串
 */
function requireNonEmptyString(value, name) {
  if (typeof value !== 'string' || value.trim() === '') {
    throw new Error(`email channel: options.${name} must be a non-empty string`);
  }
  return value;
}

/**
 * 递归拒绝密钥形态键（nodemailer 的 `auth: { pass }` 等嵌套形态一并堵死）
 *
 * @param {unknown} value - 任意 JSON 值
 * @param {string} path - 错误信息用的键路径
 */
function assertNoSecretKeys(value, path) {
  if (Array.isArray(value)) {
    value.forEach((child, i) => assertNoSecretKeys(child, `${path}[${i}]`));
    return;
  }
  if (typeof value !== 'object' || value === null) return;
  for (const [key, child] of Object.entries(value)) {
    if (BANNED_SECRET_KEYS.has(key.toLowerCase())) {
      throw new Error(`email channel: options.${path}.${key} is forbidden — secrets go through apiKey`);
    }
    assertNoSecretKeys(child, `${path}.${key}`);
  }
}

/**
 * 组装 nodemailer transport 选项（命名导出供测试断言 auth 装配形态）
 *
 * @param {Record<string, unknown>} smtp - 非密钥 SMTP 选项（原样透传 nodemailer）
 * @param {string} apiKey - SMTP 密码（空串 = 免密/依赖网络层认证）
 * @param {string} address - 发件地址（默认也是 SMTP 登录用户）
 * @param {string} [smtpUser] - 登录用户与发件地址不同时显式指定
 * @returns {Record<string, unknown>} 交给 createTransport 的选项
 */
export function buildSmtpOptions(smtp, apiKey, address, smtpUser) {
  return {
    ...smtp,
    ...(apiKey ? { auth: { user: smtpUser ?? address, pass: apiKey } } : {}),
  };
}

/**
 * 校验 options.imap（可选）：对象 + host 必填 + 密钥红线
 *
 * @param {Record<string, unknown>} opts - 工厂 options
 * @returns {Record<string, unknown> | undefined} 合法的 imap 选项或 undefined
 */
function validateImapOptions(opts) {
  if (opts.imap === undefined) return undefined;
  const imap = opts.imap;
  if (typeof imap !== 'object' || imap === null) {
    throw new Error('email channel: options.imap must be an object with at least host');
  }
  requireNonEmptyString(imap.host, 'imap.host');
  assertNoSecretKeys(imap, 'imap');
  return imap;
}

/**
 * 构建一个邮箱账号的渠道适配器
 *
 * @param {{ channelName: string, apiKey?: string, options?: Record<string, unknown>, imapConnect?: import('./imap.d.mts').ImapConnect }} context - 工厂上下文（imapConnect 为测试注入缝，宿主不传）
 * @returns {import('./index.d.mts').EmailChannelAdapter} 渠道适配器（最小契约 + check 探针）
 */
function buildEmailChannelAdapter(context) {
  const { channelName, apiKey, options, imapConnect } = context ?? {};
  if (typeof channelName !== 'string' || channelName.trim() === '') {
    throw new Error('email channel: context.channelName must be a non-empty string');
  }
  const opts = options ?? {};
  for (const key of Object.keys(opts)) {
    if (!ALLOWED_OPTION_KEYS.has(key)) {
      throw new Error(
        `email channel: unknown option "${key}" (allowed: ${[...ALLOWED_OPTION_KEYS].join(', ')})`,
      );
    }
  }
  const address = requireNonEmptyString(opts.address, 'address');
  const smtp = opts.smtp;
  if (typeof smtp !== 'object' || smtp === null) {
    throw new Error('email channel: options.smtp must be an object with at least host');
  }
  requireNonEmptyString(smtp.host, 'smtp.host');
  assertNoSecretKeys(smtp, 'smtp');
  const imap = validateImapOptions(opts);
  // 发送授权配置形状启动期校验（review L4：安全旋钮不等发送时才 fail-loud）
  if (opts.contacts !== undefined) {
    const contacts = opts.contacts;
    if (
      typeof contacts !== 'object' ||
      contacts === null ||
      (contacts.allow !== undefined && !Array.isArray(contacts.allow))
    ) {
      throw new Error('email channel: options.contacts.allow must be an array of addresses/domains');
    }
  }
  if (
    opts.sendConfirm !== undefined &&
    !['always', 'recipients-known', 'never'].includes(String(opts.sendConfirm))
  ) {
    throw new Error(
      `email channel: options.sendConfirm invalid: ${String(opts.sendConfirm)} (expected always | recipients-known | never)`,
    );
  }
  if (
    opts.sendGuardrails !== undefined &&
    (typeof opts.sendGuardrails !== 'object' || opts.sendGuardrails === null)
  ) {
    throw new Error('email channel: options.sendGuardrails must be an object');
  }
  const transport = createTransport(buildSmtpOptions(smtp, apiKey ?? '', address, opts.smtpUser));

  let started = false;
  /** @type {'running' | 'dormant' | 'degraded'} */
  let state = 'dormant';
  /** @type {string | undefined} */
  let detail;

  return {
    name: channelName,

    /**
     * 出站就绪即 running。入站参数在 P3（arch/connections.md 的 IMAP IDLE）接线。
     *
     * @param {(msg: unknown) => Promise<void>} handler - 入站消息去向（当前未使用）
     */
    async start(_handler) {
      started = true;
      state = 'running';
      detail = undefined;
    },

    /**
     * @param {{ channel: string, conversationId: string, content: string, metadata?: Record<string, unknown> }} reply - 出站内容
     */
    async send(reply) {
      const content = String(reply?.content ?? '');
      const metadata = reply?.metadata ?? {};
      const firstLine = content.split('\n')[0] ?? '';
      const subject =
        typeof metadata.subject === 'string' && metadata.subject.trim() !== ''
          ? metadata.subject
          : firstLine.trim() === ''
            ? 'octopi notification'
            : Array.from(firstLine).slice(0, 120).join('');
      const recipients = String(reply?.conversationId ?? '')
        .split(',')
        .map((s) => s.trim())
        .filter(Boolean);
      if (recipients.length === 0) {
        throw new Error(`email channel "${channelName}": no recipients in conversationId`);
      }
      try {
        await transport.sendMail({
          from: address,
          to: recipients,
          subject,
          text: content,
          ...(typeof metadata.html === 'string' ? { html: metadata.html } : {}),
        });
        // 发送成功恢复生命周期态（不越权把未 start 的适配器报成 running）
        state = started ? 'running' : 'dormant';
        detail = undefined;
      } catch (err) {
        // 发送失败如实降级并上抛（不吞错；gateway 走重试/notifyError 语义）
        state = 'degraded';
        detail = err instanceof Error ? err.message : String(err);
        throw err;
      }
    },

    /**
     * 完整信封发送（P2 步 D 工具面用）。与通知面 send 的信封语义显式分离（语义即契约：
     * 通知的 conversationId→to 折叠不适用于任意信封），状态/错误口径对称 send。
     *
     * @param {{ to: string[], cc?: string[], bcc?: string[], subject: string, text: string, html?: string,
     *          attachments?: Array<{ filename: string, content: Buffer }>,
     *          inReplyTo?: string, references?: string[] }} message - 完整信封
     * @returns {Promise<{ messageId: string }>} 服务器回执 messageId（无回执 = 空串，如实）
     */
    async sendEnvelope(message) {
      const to = (message?.to ?? []).map((item) => String(item));
      if (to.length === 0) {
        throw new Error(`email channel "${channelName}": sendEnvelope requires at least one recipient`);
      }
      try {
        const info = await transport.sendMail({
          from: address,
          to,
          ...(message.cc?.length ? { cc: message.cc.map((item) => String(item)) } : {}),
          ...(message.bcc?.length ? { bcc: message.bcc.map((item) => String(item)) } : {}),
          subject: String(message.subject ?? ''),
          text: String(message.text ?? ''),
          ...(typeof message.html === 'string' ? { html: message.html } : {}),
          ...(message.attachments?.length ? { attachments: message.attachments } : {}),
          ...(message.inReplyTo ? { inReplyTo: message.inReplyTo } : {}),
          ...(message.references?.length
            ? { references: message.references.map((item) => String(item)) }
            : {}),
        });
        state = started ? 'running' : 'dormant';
        detail = undefined;
        return { messageId: typeof info?.messageId === 'string' ? info.messageId : '' };
      } catch (err) {
        // 对称 send：失败如实降级并上抛（工具面据此记 failed 审计并 rethrow）
        state = 'degraded';
        detail = err instanceof Error ? err.message : String(err);
        throw err;
      }
    },

    async stop() {
      started = false;
      state = 'dormant';
      detail = undefined;
      if (typeof transport.close === 'function') {
        transport.close();
      }
    },

    status() {
      return detail === undefined ? { state } : { state, detail };
    },

    /**
     * 活性体检（纯探针，不改生命周期状态）：SMTP verify；配了 imap 则加 IMAP 登录探针。
     * nodemailer 包装层恒有 verify()，但底层 transport 不支持时它返回 false 而非抛错——
     * false/非 true 一律如实报 degraded（绝不未探测报 running）。
     */
    async check() {
      const ok = await transport.verify();
      if (ok !== true) {
        return {
          state: 'degraded',
          detail: 'smtp verify did not confirm connectivity (transport may not support verify)',
        };
      }
      if (imap !== undefined) {
        const probe = await probeImap(
          buildImapOptions(imap, apiKey ?? '', address, opts.imapUser),
          imapConnect,
        );
        if (!probe.ok) {
          return { state: 'degraded', detail: `imap probe failed: ${probe.detail}` };
        }
        return probe.detail === undefined ? { state: 'running' } : { state: 'running', detail: probe.detail };
      }
      return { state: 'running' };
    },
  };
}

export default {
  id: 'email',
  /**
   * @param {{ registerChannel: (id: string, factory: (ctx: import('./index.d.mts').EmailChannelFactoryContext) => import('./index.d.mts').EmailChannelAdapter) => void, registerTool: (definition: unknown, handler: (args: Record<string, unknown>, context: unknown) => Promise<unknown>) => void }} api - 插件 API
   */
  register(api) {
    // 账号注册表（每次注册一份）：工厂闭包捕获 per-instance 句柄供工具定位
    // （getContributionInstance 保持 v1 单实例语义，arch/email.md §4）
    /** @type {Map<string, import('./tools.d.mts').EmailAccountRecord>} */
    const accounts = new Map();
    api.registerChannel('email', (context) => {
      const adapter = buildEmailChannelAdapter(context);
      accounts.set(adapter.name, {
        name: adapter.name,
        address: String(context.options?.address ?? ''),
        options: context.options ?? {},
        apiKey: context.apiKey,
        imapConnect: context.imapConnect,
        adapter,
      });
      return adapter;
    });
    registerEmailReadTools(api, accounts);
    registerEmailAttachmentTool(api, accounts);
    registerEmailSendTools(api, accounts);
  },
};
