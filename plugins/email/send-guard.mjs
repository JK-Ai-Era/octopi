/**
 * 邮件发送授权内核（P2 步 D，arch/email.md §5 第二级）。纯函数：判定逻辑不碰 I/O，
 * 历史/地址簿由调用方注入——判定本身可穷举测试（授权矩阵钉）。
 *
 * 判定顺序（安全优先）：
 *   1. 无条件升格（护栏触发）——设计原文「无条件升格审批（即使 recipients-known）」；
 *      语义解释（本实现钉死）：升格优先于模式，never 也不例外——never 的语义是
 *      「不看收件人身份」，不是「无视安全护栏」。
 *   2. 模式判定：always→confirm；recipients-known→全部已知才 allow；never→allow。
 *   3. 无人值守（unattended）下需要 confirm 一律 deny——没有审批者，拒绝并 fail-loud
 *      记账（设计：「always 无审批者 → 拒绝并 fail-loud」，升格场景同理）。
 */

export const SEND_CONFIRM_MODES = ['always', 'recipients-known', 'never'];

const RECIPIENT_FIELDS = ['to', 'cc', 'bcc'];

/** 可执行附件扩展名（无条件升格项之一） */
export const EXECUTABLE_ATTACHMENT_EXTENSIONS = [
  '.exe', '.msi', '.bat', '.cmd', '.com', '.scr', '.pif',
  '.js', '.jse', '.vbs', '.vbe', '.wsf', '.wsh', '.ps1', '.jar',
];

/**
 * 护栏缺省（可经 pluginConfig.sendGuardrails / options.sendGuardrails 覆盖，逐键兜底）。
 * @type {{ maxRecipients: number, maxAttachmentBytes: number, ratePerHour: number, ratePerDay: number }}
 */
export const DEFAULT_GUARDRAILS = {
  maxRecipients: 5,
  maxAttachmentBytes: 25 * 1024 * 1024,
  ratePerHour: 30,
  ratePerDay: 100,
};

/**
 * 解析发送确认模式：账号级 options.sendConfirm > 全局 pluginConfig.sendConfirm > 缺省
 * 'recipients-known'。非法值 fail-loud（安全旋钮不静默回落）。
 *
 * @param {{ pluginConfig?: Record<string, unknown>, options?: Record<string, unknown> }} input - 配置源
 * @returns {'always' | 'recipients-known' | 'never'} 生效模式
 */
export function resolveSendConfirmMode(input) {
  const candidates = [input?.options?.sendConfirm, input?.pluginConfig?.sendConfirm];
  for (const candidate of candidates) {
    if (candidate === undefined || candidate === null || candidate === '') continue;
    const value = String(candidate);
    if (!SEND_CONFIRM_MODES.includes(value)) {
      throw new Error(
        `email send confirm mode invalid: ${value} (expected one of ${SEND_CONFIRM_MODES.join(' | ')})`,
      );
    }
    return /** @type {'always' | 'recipients-known' | 'never'} */ (value);
  }
  return 'recipients-known';
}

/**
 * 归一护栏配置（缺省兜底 + 非法值 fail-loud）。
 *
 * @param {Record<string, unknown> | undefined} guardrails - 用户护栏配置
 * @returns {{ maxRecipients: number, maxAttachmentBytes: number, ratePerHour: number, ratePerDay: number }} 完整护栏
 */
export function resolveGuardrails(guardrails) {
  const merged = { ...DEFAULT_GUARDRAILS, ...(guardrails ?? {}) };
  for (const key of Object.keys(DEFAULT_GUARDRAILS)) {
    const value = merged[key];
    if (!Number.isInteger(value) || /** @type {number} */ (value) < 1) {
      throw new Error(`email send guardrail ${key} must be a positive integer, got ${String(value)}`);
    }
  }
  return merged;
}

/**
 * 收件人总量（to + cc + bcc）。
 *
 * @param {{ to?: string[], cc?: string[], bcc?: string[] }} envelope - 信封
 * @returns {string[]} 全部收件地址（原样）
 */
export function collectRecipients(envelope) {
  return RECIPIENT_FIELDS.flatMap((field) => {
    const list = envelope?.[field];
    return Array.isArray(list) ? list.map((item) => String(item)) : [];
  });
}

/**
 * 附件名是否可执行类型（扩展名判定，大小写不敏感）。
 *
 * @param {string} filename - 附件文件名
 * @returns {boolean} 是否可执行类型
 */
export function isExecutableAttachment(filename) {
  const lower = String(filename).toLowerCase();
  return EXECUTABLE_ATTACHMENT_EXTENSIONS.some((ext) => lower.endsWith(ext));
}

/**
 * 发送授权判定（arch/email.md §5 第二级矩阵的唯一实现）。
 *
 * @param {{
 *   mode: 'always' | 'recipients-known' | 'never',
 *   recipients: string[],
 *   isKnown: (address: string) => boolean,
 *   attachmentBytes?: number,
 *   attachmentNames?: string[],
 *   recentSends?: { lastHour: number, lastDay: number },
 *   guardrails?: { maxRecipients: number, maxAttachmentBytes: number, ratePerHour: number, ratePerDay: number },
 *   unattended?: boolean,
 * }} request - 判定输入
 * @returns {{ decision: 'allow' | 'confirm' | 'deny', escalated: boolean, reasons: string[] }} 判定结果与理由（deny/confirm 必带理由，供 fail-loud 记账）
 */
export function evaluateSendDecision(request) {
  const guardrails = resolveGuardrails(request.guardrails);
  const reasons = [];

  // 1) 无条件升格（优先于模式；设计「即使 recipients-known」→ 解释为模式无关）
  const total = request.recipients.length;
  if (total > guardrails.maxRecipients) {
    reasons.push(`recipients ${total} > maxRecipients ${guardrails.maxRecipients}`);
  }
  const bytes = request.attachmentBytes ?? 0;
  if (bytes > guardrails.maxAttachmentBytes) {
    reasons.push(`attachments ${bytes}B > maxAttachmentBytes ${guardrails.maxAttachmentBytes}B`);
  }
  for (const name of request.attachmentNames ?? []) {
    if (isExecutableAttachment(name)) {
      reasons.push(`executable attachment type: ${name}`);
    }
  }
  const recent = request.recentSends ?? { lastHour: 0, lastDay: 0 };
  if (recent.lastHour >= guardrails.ratePerHour) {
    reasons.push(`rate limit: ${recent.lastHour} sends in last hour (perHour ${guardrails.ratePerHour})`);
  }
  if (recent.lastDay >= guardrails.ratePerDay) {
    reasons.push(`rate limit: ${recent.lastDay} sends in last day (perDay ${guardrails.ratePerDay})`);
  }
  const escalated = reasons.length > 0;

  // 2) 模式判定（无升格时）；未知模式 fail-closed（安全旋钮不静默放行，L3）
  if (!escalated) {
    if (request.mode === 'always') {
      reasons.push('mode=always: every send requires approval');
    } else if (request.mode === 'recipients-known') {
      const unknown = request.recipients.filter((address) => !request.isKnown(address));
      if (unknown.length > 0) {
        reasons.push(`unknown recipients (not in allowlist / 180d history): ${unknown.join(', ')}`);
      } else {
        return { decision: 'allow', escalated: false, reasons: [] };
      }
    } else if (request.mode === 'never') {
      return { decision: 'allow', escalated: false, reasons: [] };
    } else {
      throw new Error(
        `email send: unknown confirm mode ${String(request.mode)} (refusing to default-open)`,
      );
    }
  }

  // 3) 需要 confirm：有人审批 → confirm；无人值守 → deny fail-loud
  if (request.unattended) {
    reasons.push('unattended run: no approver available, send denied (fail-loud)');
    return { decision: 'deny', escalated, reasons };
  }
  return { decision: 'confirm', escalated, reasons };
}
