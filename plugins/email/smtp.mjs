/**
 * smtp.mjs — SMTP 选项装配（从 index.mjs 挪出：tools.mjs 与 index.mjs 共用，
 * 避免 tools↔index 循环依赖）。
 */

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
