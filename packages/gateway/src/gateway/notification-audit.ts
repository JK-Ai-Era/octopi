/**
 * 通知端点结构化审计 sink（arch/notification-endpoints.md §3.1）：
 * JSONL 追加到 `<OCTOPI_HOME>/audit/notifications.jsonl`。单行一事件：
 * { ts, type, endpointId, detail? }。永不写入配对码材料
 * （code / codeHash / codeSalt）——审计文件不是码的第二落点。
 *
 * 权限经 `restrictToOwner`（packages/engine/src/file-mode.ts，生产/测试单源：
 * POSIX chmod / Windows icacls——手搓 chmod 在 Windows 上完全不生效）。收紧发生在
 * **写入之前**（先建/收紧文件、后追加内容），不留"先写宽再收紧"的暴露窗口；
 * 目标为符号链接/非常规文件直接拒绝（防路径被换成钓鱼目标）。
 */

import { appendFileSync, closeSync, lstatSync, mkdirSync, openSync, readFileSync, statSync } from 'node:fs';
import { dirname, join } from 'node:path';
import {
  POSIX_FILE_MODE,
  restrictToOwner,
} from '@octopi-agent/engine/file-mode.js';
import type { EndpointAuditEvent } from '@octopi-agent/engine/harness/activation/notifications/service.js';

/** 本进程已收紧过的目标（目录收紧含 icacls 调用，逐次收紧是纯浪费） */
const tightened = new Set<string>();

/**
 * 审计文件路径。
 *
 * @param octopiHome - OCTOPI_HOME 根目录
 * @returns `<octopiHome>/audit/notifications.jsonl`
 */
export function notificationAuditPath(octopiHome: string): string {
  return join(octopiHome, 'audit', 'notifications.jsonl');
}

/**
 * 追加一条审计事件（JSONL，单行一事件）。
 *
 * @param auditPath - 审计文件完整路径
 * @param event - 审计事件（不得含配对码材料）
 * @throws 权限无法收紧、目标为符号链接/非常规文件、或文件系统错误
 *   （调用方 EndpointService.emitAudit 告警降级，不阻断主操作）
 */
export function appendNotificationAudit(auditPath: string, event: EndpointAuditEvent): void {
  const dir = dirname(auditPath);
  mkdirSync(dir, { recursive: true, mode: 0o700 });
  // init 可能已用默认宽松权限建过 audit/：每次进程首次落账时真实收紧（含 Windows ACL）
  if (!tightened.has(dir)) {
    restrictToOwner(dir, 'dir');
    tightened.add(dir);
  }
  // 符号链接/非常规目标拒绝在任何写入动作之前（防 swap 钓鱼；dangling symlink
  // 也会被 lstat 识破——existsSync 会漏掉它）
  let existing: ReturnType<typeof lstatSync> | undefined;
  try {
    existing = lstatSync(auditPath);
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code !== 'ENOENT') throw err;
  }
  if (existing !== undefined && !existing.isFile()) {
    throw new Error(`notification-audit: refusing to append to non-regular file ${auditPath}`);
  }
  if (existing === undefined) {
    // 先建文件并收紧、再写内容：绝不让审计行落在宽松权限的文件里
    closeSync(openSync(auditPath, 'a', 0o600));
    restrictToOwner(auditPath, 'file');
    tightened.add(auditPath);
  }
  if (!tightened.has(auditPath)) {
    restrictToOwner(auditPath, 'file');
    tightened.add(auditPath);
  } else if (POSIX_FILE_MODE && (statSync(auditPath).mode & 0o077) !== 0) {
    // 进程外权限漂移：落账前顺手收紧（幂等；Windows 下 mode 读数不可信故只在 POSIX 探测）
    restrictToOwner(auditPath, 'file');
  }
  appendFileSync(auditPath, `${JSON.stringify({ ts: Date.now(), ...event })}\n`);
}

/** 单条审计记录的只读投影（读回面；与 append 同源形状，绝不含配对码材料） */
export interface NotificationAuditRecord {
  ts: number;
  type: string;
  endpointId: string;
  detail?: Record<string, unknown>;
}

/**
 * detail 允许键白名单（读回投影 deny-list 兜底，#7）：写入方只落这些非码键，
 * 读回再挡一道——即便历史/异常行混入 code/codeHash/salt 等，也绝不透出。
 * 与 append 的「永不写入配对码材料」双保险。
 */
const DETAIL_ALLOWED_KEYS = new Set([
  'changed',
  'field',
  'reason',
  'reasons',
  'attempts',
  'error',
  'rollback',
  'hourCount',
  'dayCount',
  'perHour',
  'perDay',
  'lockedUntil',
  'expiresAt',
  'by',
  // email 工具发送事件（type=email_send/email_reply，P2 步 D）：收件人/主题/结果/审批归因
  'to',
  'cc',
  'bcc',
  'subject',
  'decision',
  'escalated',
  'result',
  'approver',
  'messageId',
  'excerpt',
  'kind',
]);

/** 读回投影只透出的标量 detail 值（嵌套对象/数组一律不透，#7） */
function sanitizeDetail(detail: Record<string, unknown>): Record<string, unknown> {
  const out: Record<string, unknown> = {};
  for (const [k, v] of Object.entries(detail)) {
    if (!DETAIL_ALLOWED_KEYS.has(k)) continue;
    if (typeof v === 'string' || typeof v === 'number' || typeof v === 'boolean') out[k] = v;
  }
  return out;
}

/**
 * 读回审计 JSONL 尾部（只读；集成页「发送记录」时间线数据源）。
 *
 * 审计文件是 append-only JSONL、无轮转（arch/notification-endpoints.md §3.1 give-up）；
 * 这里整读后取末尾 `limit` 条。损坏行跳过不抛（审计读回是辅助视图，不让单行坏数据
 * 炸掉整条时间线——但整体不可读时如实抛错，不返回假装为空的成功）。
 *
 * @param auditPath - 审计 JSONL 路径
 * @param limit - 最多返回条数（自末尾计；缺省 200，下界钳到 1、上界 500）
 * @returns 由旧到新排列的审计记录
 * @throws 路径存在但为非常规文件（含悬空符号链接）或不可读
 */
export function readNotificationAudit(auditPath: string, limit = 200): NotificationAuditRecord[] {
  // limit 下界钳 1：slice(-0)===slice(0) 会全量、负数会反向取（#2）；上界 500 由调用方再钳
  const take = Math.max(1, Math.floor(Number.isFinite(limit) ? limit : 200));
  // lstat 不跟随符号链接：先 lstat 识破悬空 symlink/非常规文件（existsSync 会漏掉悬空链接，#9）
  let st: ReturnType<typeof lstatSync>;
  try {
    st = lstatSync(auditPath);
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code === 'ENOENT') return [];
    throw err;
  }
  if (!st.isFile()) {
    throw new Error('notification-audit: refusing to read non-regular file');
  }
  const text = readFileSync(auditPath, 'utf8');
  const out: NotificationAuditRecord[] = [];
  for (const line of text.split('\n')) {
    const trimmed = line.trim();
    if (!trimmed) continue;
    let parsed: unknown;
    try {
      parsed = JSON.parse(trimmed);
    } catch {
      continue; // 坏行跳过（append-only 无轮转；读回是辅助视图，不让单坏行炸整条）
    }
    // JSON 'null' / 数字 / 数组等合法 JSON 也可能是坏行：先判对象形状再取字段（#8）
    if (parsed === null || typeof parsed !== 'object' || Array.isArray(parsed)) continue;
    const rec = parsed as Record<string, unknown>;
    if (typeof rec.ts !== 'number' || typeof rec.type !== 'string') continue;
    out.push({
      ts: rec.ts,
      type: rec.type,
      endpointId: typeof rec.endpointId === 'string' ? rec.endpointId : '',
      ...(rec.detail && typeof rec.detail === 'object' && !Array.isArray(rec.detail)
        ? { detail: sanitizeDetail(rec.detail as Record<string, unknown>) }
        : {}),
    });
  }
  return out.slice(-take);
}
