/**
 * 已知往来人地址簿（P2 步 D，arch/email.md §5）：known = 账号显式白名单（地址/域名）
 * ∪ 历史往来自动积累（近 180 天收发地址）。白名单来自配置（不落盘）；历史落
 * plugin-state（api.stateDir，0700）一账号一文件。
 *
 * review 处置注记（2026-12-15）：文件名取账号名 sha256 前 16 hex（L1：sanitize 替换会造成
 * 跨账号撞名共享授权依据）；历史条目拒未来时间戳（L2：负差值曾恒判"未过期"）；读写均
 * lstat 拒符号链接/非常规文件；写用带随机后缀的临时文件防并发覆盖。
 */

import { createHash } from 'node:crypto';

/** 历史有效期：180 天（毫秒） */
export const CONTACT_HISTORY_WINDOW_MS = 180 * 24 * 60 * 60 * 1000;

/**
 * 地址归一（小写去空白）。
 *
 * @param {string} address - 邮件地址
 * @returns {string} 归一地址
 */
export function normalizeAddress(address) {
  return String(address).trim().toLowerCase();
}

/**
 * 历史条目有效性：正数、不早于窗口、不晚于 now（未来戳一律不信任）。
 *
 * @param {unknown} seen - 记录时间戳
 * @param {number} now - 当前时间戳（毫秒）
 * @returns {boolean} 是否在窗口内
 */
function isFreshSeen(seen, now) {
  return (
    typeof seen === 'number' &&
    Number.isFinite(seen) &&
    seen > 0 &&
    seen <= now &&
    now - seen <= CONTACT_HISTORY_WINDOW_MS
  );
}

/**
 * 判定单个地址是否已知：白名单精确地址 / 域名（'@corp.com' 或 'corp.com'）/ 180 天内历史。
 *
 * @param {{ allow?: string[], history?: Record<string, number> }} contacts - 地址簿
 * @param {string} address - 待查地址
 * @param {number} now - 当前时间戳（毫秒）
 * @returns {boolean} 是否已知
 */
export function isKnownContact(contacts, address, now) {
  const addr = normalizeAddress(address);
  const at = addr.indexOf('@');
  if (at < 1) return false;
  const domain = addr.slice(at + 1);
  /**
   * 域名规则命中：域名相等或为子域（me@sub.corp.com 归 @corp.com 域下）。
   * @param {string} rule - 域名（无 @）
   * @returns {boolean} 是否命中
   */
  const domainMatches = (rule) => domain === rule || domain.endsWith(`.${rule}`);
  for (const entry of contacts.allow ?? []) {
    const rule = normalizeAddress(entry);
    if (!rule) continue;
    if (rule.startsWith('@')) {
      if (domainMatches(rule.slice(1))) return true;
    } else if (rule.includes('@')) {
      if (addr === rule) return true;
    } else if (rule.includes('.')) {
      // 域名写法（无 @）：与 @域名 同语义
      if (domainMatches(rule)) return true;
    }
  }
  return isFreshSeen(contacts.history?.[addr], now);
}

/**
 * 全部地址是否已知（空数组 = true，但调用方另有空收件人校验）。
 *
 * @param {{ allow?: string[], history?: Record<string, number> }} contacts - 地址簿
 * @param {string[]} addresses - 待查地址列表
 * @param {number} now - 当前时间戳（毫秒）
 * @returns {boolean} 是否全部已知
 */
export function allKnown(contacts, addresses, now) {
  return addresses.every((address) => isKnownContact(contacts, address, now));
}

/**
 * 记录一次往来（发送成功 / 收信时积累），返回新 history（不改原对象）。
 * 过期与未来戳条目顺带清除（历史是授权依据，只留可信窗口内数据）。
 *
 * @param {Record<string, number>} history - 现有历史
 * @param {string[]} addresses - 本次往来地址
 * @param {number} now - 当前时间戳（毫秒）
 * @returns {Record<string, number>} 新历史
 */
export function recordContact(history, addresses, now) {
  /** @type {Record<string, number>} */
  const next = {};
  for (const [addr, seen] of Object.entries(history ?? {})) {
    if (isFreshSeen(seen, now)) {
      next[addr] = seen;
    }
  }
  for (const address of addresses) {
    const addr = normalizeAddress(address);
    if (addr.includes('@')) next[addr] = now;
  }
  return next;
}

/**
 * 账号状态文件名干（sha256 前 16 hex）：contacts 历史与发送计数共用同一命名单源。
 *
 * @param {string} accountName - 渠道实例名
 * @returns {string} 文件名干
 */
export function accountFileStem(accountName) {
  return createHash('sha256').update(String(accountName)).digest('hex').slice(0, 16);
}

/**
 * 历史文件路径（一账号一文件；文件名 = 账号名 sha256 前 16 hex，防 sanitize 撞名）。
 *
 * @param {string} stateDir - 插件状态目录
 * @param {string} accountName - 渠道实例名
 * @returns {string} 历史文件绝对路径
 */
export function contactHistoryPath(stateDir, accountName) {
  return `${stateDir}/contacts-${accountFileStem(accountName)}.json`;
}

/**
 * 常规文件校验（lstat 不跟随符号链接）：存在时必须是常规文件。
 *
 * @param {string} path - 文件路径
 * @returns {Promise<boolean>} 是否存在
 */
async function assertRegularOrMissing(path) {
  const { lstat } = await import('node:fs/promises');
  let st;
  try {
    st = await lstat(path);
  } catch (err) {
    if (err && typeof err === 'object' && 'code' in err && err.code === 'ENOENT') return false;
    throw err;
  }
  if (!st.isFile()) {
    throw new Error(`email contact history is not a regular file (symlink/refusing): ${path}`);
  }
  return true;
}

/**
 * 读账号历史（文件缺失 = 空历史；损坏 fail-loud，不静默清零——历史是授权依据）。
 *
 * @param {string} stateDir - 插件状态目录
 * @param {string} accountName - 渠道实例名
 * @returns {Promise<Record<string, number>>} 地址 → 最近往来时间戳
 */
export async function loadContactHistory(stateDir, accountName) {
  const { readFile } = await import('node:fs/promises');
  const path = contactHistoryPath(stateDir, accountName);
  if (!(await assertRegularOrMissing(path))) return {};
  const raw = await readFile(path, 'utf8');
  let parsed;
  try {
    parsed = JSON.parse(raw);
  } catch {
    throw new Error(`email contact history corrupt (refusing to reset authorization basis): ${path}`);
  }
  if (typeof parsed !== 'object' || parsed === null || Array.isArray(parsed)) {
    throw new Error(`email contact history corrupt (unexpected shape): ${path}`);
  }
  return parsed;
}

/**
 * 落账号历史（0600；带随机后缀的临时文件再 rename，防并发覆盖与半截文件——
 * 历史是授权依据）。目标已存在时必须是常规文件（拒 symlink 替换）。
 *
 * @param {string} stateDir - 插件状态目录
 * @param {string} accountName - 渠道实例名
 * @param {Record<string, number>} history - 要写入的历史
 * @returns {Promise<void>} 完成标记
 */
export async function saveContactHistory(stateDir, accountName, history) {
  const { rename, writeFile } = await import('node:fs/promises');
  const path = contactHistoryPath(stateDir, accountName);
  await assertRegularOrMissing(path);
  const tmp = `${path}.tmp-${process.pid}-${Math.random().toString(36).slice(2, 8)}`;
  await writeFile(tmp, `${JSON.stringify(history, null, 2)}\n`, { mode: 0o600 });
  await rename(tmp, path);
}
