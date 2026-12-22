/**
 * 会话附属目录路径 — OCTOPI_HOME/sessions/&lt;sessionId&gt;/attachments/ 与 released/
 */

import { join } from 'node:path';
import { toSessionFileName } from '@octopi-agent/core/session-filename.js';

/** send_file 外发快照目录名（会话目录下；随会话封存/恢复/删除） */
export const SESSION_RELEASED_DIR = 'released';

export interface SessionAttachmentsPaths {
  /** attachments 根目录 */
  root: string;
  manifestPath: string;
}

/**
 * 解析某会话的外发文件快照目录（`<sessionsDir>/<sessionId>/released/`）。
 *
 * @param sessionsDir - 通常 `OCTOPI_HOME/sessions`
 * @param sessionId - 会话 id（经 toSessionFileName 消毒）
 * @returns 快照目录绝对路径
 */
export function resolveSessionReleasedDir(sessionsDir: string, sessionId: string): string {
  return join(sessionsDir, toSessionFileName(sessionId), SESSION_RELEASED_DIR);
}

/**
 * 解析某会话的附件目录
 *
 * @param sessionsDir - 通常 `OCTOPI_HOME/sessions`
 * @param sessionId - 会话 id（经 toSessionFileName 消毒）
 */
export function resolveSessionAttachmentsPaths(
  sessionsDir: string,
  sessionId: string,
): SessionAttachmentsPaths {
  const root = join(sessionsDir, toSessionFileName(sessionId), 'attachments');
  return {
    root,
    manifestPath: join(root, '.manifest.json'),
  };
}
