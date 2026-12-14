/**
 * IMAP read-side connection layer (P2 step A, arch/email.md §9).
 *
 * Pure connection concerns only: option assembly (symmetric with
 * buildSmtpOptions) and a live login probe for the channel `check()` health
 * surface. Mailbox operations (search/fetch/modify) and the tool surface land
 * with later steps.
 *
 * GBK/163 subject & body charset decoding is covered downstream by
 * mailparser's iconv-lite based charset handling (step B), not here.
 */

import { ImapFlow } from 'imapflow';

/**
 * 组装 imapflow 连接选项（对称 buildSmtpOptions：非密钥选项透传，密钥只走 apiKey）。
 *
 * @param {Record<string, unknown>} imap - 非密钥 IMAP 选项（透传 imapflow）
 * @param {string} apiKey - IMAP 密码/授权码（空串 = 不装配 auth，交由服务器拒绝）
 * @param {string} address - 登录用户默认取账号地址
 * @param {string} [imapUser] - 登录用户与地址不同时显式指定
 * @returns {Record<string, unknown>} 交给 ImapFlow 的选项
 */
export function buildImapOptions(imap, apiKey, address, imapUser) {
  return {
    ...imap,
    // 协议日志恒关（覆盖配置）：IMAP 流量含邮件内容与凭据交换，不进部署日志面
    logger: false,
    ...(apiKey ? { auth: { user: imapUser ?? address, pass: apiKey } } : {}),
  };
}

/**
 * 默认连接工厂（测试经 context.imapConnect 注入替换）。
 *
 * @param {Record<string, unknown>} options - buildImapOptions 的输出
 * @returns {{ connect(): Promise<void>, logout(): Promise<void> }} imapflow 客户端
 */
export function defaultImapConnect(options) {
  return new ImapFlow(options);
}

/**
 * IMAP 活探针：connect（含登录）→ logout。纯探测，不改适配器生命周期状态。
 *
 * @param {Record<string, unknown>} imapOptions - buildImapOptions 的输出
 * @param {(options: Record<string, unknown>) => { connect(): Promise<void>, logout(): Promise<void> }} [connect] - 连接工厂（测试注入）
 * @returns {Promise<{ ok: boolean, detail?: string }>} 探测结果；失败 detail 为错误摘要
 */
export async function probeImap(imapOptions, connect = defaultImapConnect) {
  let client;
  try {
    client = connect(imapOptions);
    await client.connect();
  } catch (err) {
    try {
      await client?.logout();
    } catch {
      // 清理尽力而为：连接半途失败时 logout 可能抛"未连接"——此处无信息丢失，吞掉
    }
    return { ok: false, detail: err instanceof Error ? err.message : String(err) };
  }
  try {
    await client.logout();
  } catch (err) {
    // 探针结论已由 connect()（登录成功）确立；logout 失败是清理异常，如实附带 detail 不隐瞒
    return {
      ok: true,
      detail: `logout after probe failed: ${err instanceof Error ? err.message : String(err)}`,
    };
  }
  return { ok: true };
}
