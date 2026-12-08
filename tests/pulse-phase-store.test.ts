/**
 * JsonPulsePhaseStore — 脉搏相位文件持久（OP-9R 根治件）
 *
 * 覆盖：缺文件空表 / 往返 / 损坏 fail-loud warn + 空表 / 形状非法剔除 / tmp+rename 原子写。
 */

import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { JsonPulsePhaseStore } from '../packages/gateway/src/gateway/pulse-phase-store.js';

describe('JsonPulsePhaseStore', () => {
  let dir: string;
  let file: string;

  beforeEach(() => {
    dir = mkdtempSync(join(tmpdir(), 'pulse-phase-'));
    file = join(dir, 'pulse-phase.json');
  });

  afterEach(() => {
    rmSync(dir, { recursive: true, force: true });
  });

  it('缺文件 load 空表；save/load 往返', () => {
    const store = new JsonPulsePhaseStore(file);
    expect(store.load()).toEqual({});
    store.save({ 'a:k': 123, 'b:k': 456 });
    expect(store.load()).toEqual({ 'a:k': 123, 'b:k': 456 });
  });

  it('损坏文件 fail-loud warn + 空表（从头排）', () => {
    writeFileSync(file, '{not json', 'utf8');
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    const store = new JsonPulsePhaseStore(file);
    expect(store.load()).toEqual({});
    expect(warn).toHaveBeenCalledTimes(1);
    warn.mockRestore();
  });

  it('形状非法 warn + 空表；非数值项剔除', () => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    writeFileSync(file, '[1,2]', 'utf8');
    expect(new JsonPulsePhaseStore(file).load()).toEqual({});
    expect(warn).toHaveBeenCalledTimes(1);

    writeFileSync(file, JSON.stringify({ good: 42, bad: 'x', worse: null, alsoBad: NaN }), 'utf8');
    expect(new JsonPulsePhaseStore(file).load()).toEqual({ good: 42 });
    warn.mockRestore();
  });

  it('save 原子写：tmp 不残留、内容落盘', () => {
    const store = new JsonPulsePhaseStore(file);
    store.save({ 'a:k': 1 });
    expect(existsSync(`${file}.tmp`)).toBe(false);
    expect(JSON.parse(readFileSync(file, 'utf8'))).toEqual({ 'a:k': 1 });
  });
});
