/**
 * JsonPulsePhaseStore — PulsePhaseStore 的 JSON 文件实现（OP-9R 根治件）。
 *
 * 单写者（gateway 调度器单例）+ 写频低（点火频率）+ 文件小（pulse key 个位数），
 * 同步 tmp+rename 原子写足够：半写不可能被 load 读到，后写完整覆盖先写（无并发写者）。
 *
 * @module gateway/pulse-phase-store
 */

import { mkdirSync, readFileSync, renameSync, writeFileSync } from 'node:fs';
import { dirname } from 'node:path';
import type { PulsePhaseStore } from './pulse-scheduler.js';

export class JsonPulsePhaseStore implements PulsePhaseStore {
  private readonly filePath: string;

  /**
   * @param filePath - 相位文件路径（如 OCTOPI_HOME/pulse-phase.json）
   */
  constructor(filePath: string) {
    this.filePath = filePath;
  }

  /** 读回点火表；缺文件 = 空表，损坏 = fail-loud warn + 空表（从头排，见调用方注释） */
  load(): Record<string, number> {
    let raw: string;
    try {
      raw = readFileSync(this.filePath, 'utf8');
    } catch (err) {
      const code = (err as NodeJS.ErrnoException).code;
      if (code === 'ENOENT') return {};
      throw err;
    }
    let parsed: unknown;
    try {
      parsed = JSON.parse(raw);
    } catch {
      console.warn(`[Pulse] phase file corrupt（从空相位起排）: ${this.filePath}`);
      return {};
    }
    if (typeof parsed !== 'object' || parsed === null || Array.isArray(parsed)) {
      console.warn(`[Pulse] phase file shape invalid（从空相位起排）: ${this.filePath}`);
      return {};
    }
    const out: Record<string, number> = {};
    for (const [key, at] of Object.entries(parsed as Record<string, unknown>)) {
      if (typeof at === 'number' && Number.isFinite(at)) out[key] = at;
    }
    return out;
  }

  /** 全量快照写盘（tmp + rename 原子替换） */
  save(state: Readonly<Record<string, number>>): void {
    mkdirSync(dirname(this.filePath), { recursive: true });
    const tmp = `${this.filePath}.tmp`;
    writeFileSync(tmp, JSON.stringify(state), 'utf8');
    renameSync(tmp, this.filePath);
  }
}
