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

import { appendFileSync, closeSync, lstatSync, mkdirSync, openSync, statSync } from 'node:fs';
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
