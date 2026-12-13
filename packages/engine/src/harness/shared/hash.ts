/**
 * contentHash 单源（此前暂居 jobs/types；notifications 注册表同样用 hash 乐观锁 → 抽出共用）。
 * 行为与 jobs 版本逐字一致：sha256-utf8 取前 16 位 hex。
 */

import { createHash } from 'node:crypto';

/**
 * 内容 hash（声明文件/提示词版本锚点共用）
 *
 * @param content - 文件字节或提示词文本
 * @returns sha256 hex  16 位
 */
export function contentHash(content: string): string {
  return createHash('sha256').update(content, 'utf8').digest('hex').slice(0, 16);
}
