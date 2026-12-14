/**
 * 发送审计写侧 + 发送计数（P2 步 D，arch/email.md §5「每次发送落发送日志，设置页可查」）。
 *
 * 审计：并轨通知审计面（append audit/notifications.jsonl，0600，行式容错；事件
 * type='email_send'/'email_reply'，{ts,type,endpointId,detail}，detail 只落标量）。
 * 写入口径对齐 gateway notification-audit sink 的安全不变量（review M2）：lstat 拒
 * 符号链接/非常规文件、open 后先收紧权限再写（不"先写宽后收紧"）。偏差注记：Windows
 * ACL（icacls）不在此覆盖（个人部署 give-up，与 api.ensureStateDir 同口径）。
 *
 * 发送计数（限速护栏输入，review H3）：与审计**解耦**的独立计数文件
 * plugin-state/<stem>.counters.jsonl（每行一个成功发送时间戳）——审计写失败不再让
 * 限速 fail-open；计数读侧循环 readFully（防部分读截行）。
 */

import { accountFileStem } from './contacts.mjs';

/** 计数读尾上限（防超大文件整读；窗口 24h 的成功发送行远小于此） */
const TAIL_BYTES = 256 * 1024;
const HOUR_MS = 60 * 60 * 1000;
const DAY_MS = 24 * 60 * 60 * 1000;

/**
 * 审计文件默认路径（OCTOPI_HOME/audit/notifications.jsonl；测试可传 override）。
 *
 * @param {string} [override] - 显式路径（测试）
 * @returns {string} 审计文件绝对路径
 */
export function resolveSendAuditPath(override) {
  if (override) return override;
  const home = process.env.OCTOPI_HOME || `${process.env.HOME || ''}/.octopi`;
  return `${home}/audit/notifications.jsonl`;
}

/**
 * 发送计数文件路径（一账号一文件，命名干与 contacts 历史同源）。
 *
 * @param {string} stateDir - 插件状态目录
 * @param {string} accountName - 渠道实例名
 * @returns {string} 计数文件绝对路径
 */
export function sendCounterPath(stateDir, accountName) {
  return `${stateDir}/${accountFileStem(accountName)}.counters.jsonl`;
}

/**
 * 拒符号链接/非常规文件（lstat 不跟随；审计与计数文件都是安全证据面）。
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
    throw new Error(`audit/counter path is not a regular file (symlink/refusing): ${path}`);
  }
  return true;
}

/**
 * 安全 append（open → 先收紧 0600 → 写 → 关；lstat 拒 symlink）。对齐 gateway sink
 * 「先收紧后写」不变量——写入不落在宽权限窗口里。
 *
 * @param {string} path - 目标文件
 * @param {string} line - 单行内容（含换行）
 * @returns {Promise<void>} 完成标记
 */
async function appendSecure(path, line) {
  const { chmod, mkdir, open } = await import('node:fs/promises');
  const sepIndex = Math.max(path.lastIndexOf('/'), path.lastIndexOf('\\'));
  const dir = sepIndex > 0 ? path.slice(0, sepIndex) : '';
  if (dir) await mkdir(dir, { recursive: true, mode: 0o700 });
  await assertRegularOrMissing(path);
  const handle = await open(path, 'a', 0o600);
  try {
    await chmod(path, 0o600);
    await handle.write(line);
  } finally {
    await handle.close();
  }
}

/**
 * 追加一行发送审计。写失败向上抛——审计是安全证据，不允许「发出去了但审计静默丢失」；
 * 调用方据此在结果里如实标注（不翻转已发生的发送事实）。
 *
 * @param {string} path - 审计文件路径
 * @param {{ type: 'email_send' | 'email_reply', endpointId: string, detail: Record<string, string | number | boolean> }} event - 审计事件（detail 仅标量）
 * @param {number} [now] - 时间戳（毫秒；测试注入）
 * @returns {Promise<void>} 完成标记
 */
export async function appendSendAudit(path, event, now = Date.now()) {
  await appendSecure(path, `${JSON.stringify({ ts: now, ...event })}\n`);
}

/**
 * 记一次成功发送（限速计数；与审计解耦，审计写失败不影响限速数据源）。
 * 写失败向上抛——调用方在已发送的结果里如实标注 counterError。
 *
 * @param {string} stateDir - 插件状态目录
 * @param {string} accountName - 渠道实例名
 * @param {number} [now] - 时间戳（毫秒；测试注入）
 * @returns {Promise<void>} 完成标记
 */
export async function recordSendCount(stateDir, accountName, now = Date.now()) {
  await appendSecure(sendCounterPath(stateDir, accountName), `${now}\n`);
}

/**
 * 统计账号近期成功发送数（限速护栏输入）。读计数文件尾部循环 readFully（防部分读
 * 截行）；文件缺失 = 0（尚无发送历史，非失败）；坏行跳过计 0（如实容错）。
 *
 * @param {string} stateDir - 插件状态目录
 * @param {string} accountName - 渠道实例名
 * @param {number} now - 当前时间戳（毫秒）
 * @returns {Promise<{ lastHour: number, lastDay: number }>} 近 1 小时 / 近 24 小时成功发送数
 */
export async function countRecentSends(stateDir, accountName, now) {
  const { open } = await import('node:fs/promises');
  const path = sendCounterPath(stateDir, accountName);
  if (!(await assertRegularOrMissing(path))) return { lastHour: 0, lastDay: 0 };
  const handle = await open(path, 'r');
  try {
    const st = await handle.stat();
    const start = Math.max(0, st.size - TAIL_BYTES);
    const buf = Buffer.alloc(st.size - start);
    // 循环读满（单次 read 不保证填满 buf；部分读会把尾行截成坏行漏计——review H3）
    let filled = 0;
    while (filled < buf.length) {
      const { bytesRead } = await handle.read(buf, filled, buf.length - filled, start + filled);
      if (bytesRead === 0) break;
      filled += bytesRead;
    }
    const lines = buf.subarray(0, filled).toString('utf8').split('\n');
    let lastHour = 0;
    let lastDay = 0;
    for (const line of lines) {
      const trimmed = line.trim();
      if (!trimmed) continue;
      const ts = Number(trimmed);
      if (!Number.isFinite(ts) || ts <= 0) continue; // 坏行跳过计 0（容错口径与读回面一致）
      const age = now - ts;
      if (age < 0) continue;
      if (age <= HOUR_MS) lastHour += 1;
      if (age <= DAY_MS) lastDay += 1;
    }
    return { lastHour, lastDay };
  } finally {
    await handle.close();
  }
}
