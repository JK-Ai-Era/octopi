/**
 * 文件名解析护栏（containment 单源，ENGINEERING.md #8）：
 * 「用户可控 id → 文件路径」的入口（read/update/delete/create）一律经此解析；
 * 裸文件名之外的任何路径成分（分隔符 / `..` / NUL）与逃逸基目录的解析结果 fail-loud 拒绝。
 */

import { resolve, sep } from 'node:path';

/**
 * 把裸文件名安全解析进基目录（不许逃逸）
 *
 * @param dir - 基目录（解析为绝对路径）
 * @param fileName - 裸文件名（如 `endpoint-x.json`）
 * @returns 落在 dir 内的绝对路径
 * @throws Error 文件名含路径成分，或解析结果逃逸基目录
 */
export function resolveContainedFile(dir: string, fileName: string): string {
  if (
    fileName === '' ||
    fileName.includes('/') ||
    fileName.includes('\\') ||
    fileName.includes('..') ||
    fileName.includes('\0')
  ) {
    throw new Error(`unsafe file name: "${fileName}" must be a bare name (no path separators / "..")`);
  }
  const base = resolve(dir);
  const path = resolve(base, fileName);
  if (!path.startsWith(base + sep)) {
    throw new Error(`unsafe file name: "${fileName}" escapes ${base}`);
  }
  return path;
}
