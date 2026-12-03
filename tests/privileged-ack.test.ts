/**
 * 高权限 privileged 声明落盘（共享写入面：init services 步知情确认 / serve 交互确认）：
 * 顶层 effectPolicy.privilegedAck 读写、既有字段保留、校验 fail-loud 不写坏文件、
 * 校验口径与 loadConfig 对齐（展开 → 迁移 → 校验；legacy 配置可写、占位符不破坏）。
 */
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import {
  readTopLevelPrivilegedAck,
  writePrivilegedAckDeclaration,
} from '../src/cli/privileged-ack.js';

describe('privilegedAck 声明读写', () => {
  let home: string;
  let configPath: string;
  let prevHome: string | undefined;

  beforeEach(async () => {
    home = mkdtempSync(join(tmpdir(), 'octopi-privack-'));
    configPath = join(home, 'octopi.json');
    // OCTOPI_HOME 隔离：写入面会按 loadConfig 同时机装载 OCTOPI_HOME/.env，不得读到真实家目录
    prevHome = process.env.OCTOPI_HOME;
    process.env.OCTOPI_HOME = home;
    // 脚手架同款配置（init 生成物）：声明写入必须能落进真实形态的配置
    const { generateDefaultConfig } = await import('../src/init.js');
    const base = generateDefaultConfig(home) as Record<string, unknown>;
    base.language = 'zh';
    writeFileSync(configPath, JSON.stringify(base, null, 2), 'utf8');
  });
  afterEach(() => {
    if (prevHome === undefined) delete process.env.OCTOPI_HOME;
    else process.env.OCTOPI_HOME = prevHome;
    rmSync(home, { recursive: true, force: true });
  });

  it('写入声明只补 privilegedAck，既有 effectPolicy 字段与顶层键保留', async () => {
    await writePrivilegedAckDeclaration(configPath, 'user-confirmed-at-init-2026-11-20T00:00:00Z');
    const merged = JSON.parse(readFileSync(configPath, 'utf8')) as {
      effectPolicy: Record<string, unknown>;
      language: string;
    };
    expect(merged.effectPolicy.privilegedAck).toBe('user-confirmed-at-init-2026-11-20T00:00:00Z');
    expect(merged.effectPolicy.mode).toBe('project');
    expect(merged.language).toBe('zh');
  });

  it('读取声明：已写可读回；未写/缺文件/损坏返回 undefined（按未声明处理）', async () => {
    expect(readTopLevelPrivilegedAck(configPath)).toBeUndefined();
    await writePrivilegedAckDeclaration(configPath, 'user-confirmed-at-init-x');
    expect(readTopLevelPrivilegedAck(configPath)).toBe('user-confirmed-at-init-x');
    expect(readTopLevelPrivilegedAck(join(home, 'missing.json'))).toBeUndefined();
    writeFileSync(configPath, '{ broken json', 'utf8');
    expect(readTopLevelPrivilegedAck(configPath)).toBeUndefined();
  });

  it('agent 块内的 privilegedAck 不是 elevated 声明面（只认顶层）', async () => {
    const base = JSON.parse(readFileSync(configPath, 'utf8')) as { agents: Array<Record<string, unknown>> };
    base.agents[0].effectPolicy = { privilegedAck: 'agent-scope-only' };
    writeFileSync(configPath, JSON.stringify(base), 'utf8');
    expect(readTopLevelPrivilegedAck(configPath)).toBeUndefined();
  });

  it('落盘前 schema 校验 fail-loud：校验拒绝时不写盘、原文不变', async () => {
    const before = readFileSync(configPath, 'utf8');
    await expect(writePrivilegedAckDeclaration(configPath, '')).rejects.toThrow();
    expect(readFileSync(configPath, 'utf8')).toBe(before);
  });

  it('legacy 形态配置（迁移键）也能写入声明——写前校验口径与 loadConfig 对齐（展开 + 迁移）', async () => {
    // gateway.debugRest 是已移除键：loadConfig 内存迁移后合法；写入面对 raw 直接校验会误拒
    const base = JSON.parse(readFileSync(configPath, 'utf8')) as Record<string, unknown>;
    base.gateway = { debugRest: true };
    writeFileSync(configPath, JSON.stringify(base, null, 2), 'utf8');
    await writePrivilegedAckDeclaration(configPath, 'user-confirmed-at-cli-x');
    expect(readTopLevelPrivilegedAck(configPath)).toBe('user-confirmed-at-cli-x');
  });

  it('未加引号的 ${ENV} 占位符：拒绝自动改写并给定向出路，盘上原文不变', async () => {
    process.env.OCTOPI_PRIVACK_TEST_NUM = '42';
    try {
      // raw 不可解析、展开后可解析：round-trip 会破坏占位符，必须拒绝而非写坏
      const text = '{\n  "effectPolicy": { "mode": "project" },\n  "num": ${OCTOPI_PRIVACK_TEST_NUM}\n}\n';
      writeFileSync(configPath, text, 'utf8');
      await expect(writePrivilegedAckDeclaration(configPath, 'user-confirmed-at-cli-x')).rejects.toThrow(
        /未加引号/,
      );
      expect(readFileSync(configPath, 'utf8')).toBe(text);
      expect(readTopLevelPrivilegedAck(configPath)).toBeUndefined();
    } finally {
      delete process.env.OCTOPI_PRIVACK_TEST_NUM;
    }
  });

  it('带引号的 ${ENV} 占位符写入后原样保留（round-trip 不破坏占位符）', async () => {
    process.env.OCTOPI_PRIVACK_LANG = 'zh';
    try {
      const base = JSON.parse(readFileSync(configPath, 'utf8')) as Record<string, unknown>;
      base.language = '${OCTOPI_PRIVACK_LANG}';
      writeFileSync(configPath, JSON.stringify(base, null, 2), 'utf8');
      await writePrivilegedAckDeclaration(configPath, 'user-confirmed-at-cli-x');
      const text = readFileSync(configPath, 'utf8');
      expect(text).toContain('"${OCTOPI_PRIVACK_LANG}"'); // 占位符原样保留（展开只用于校验）
      expect(readTopLevelPrivilegedAck(configPath)).toBe('user-confirmed-at-cli-x');
    } finally {
      delete process.env.OCTOPI_PRIVACK_LANG;
    }
  });

  it('并发写显式冲突报错（乐观锁）：绝不静默后写覆盖先写', async () => {
    const results = await Promise.allSettled([
      writePrivilegedAckDeclaration(configPath, 'user-confirmed-at-cli-a'),
      writePrivilegedAckDeclaration(configPath, 'user-confirmed-at-cli-b'),
    ]);
    const rejected = results.filter((r) => r.status === 'rejected');
    expect(rejected).toHaveLength(1);
    expect(String((rejected[0] as PromiseRejectedResult).reason)).toContain('被其他进程修改');
    // 落盘内容是先写者，且完整可读（后写者被冲突拒绝，不是覆盖）
    expect(['user-confirmed-at-cli-a', 'user-confirmed-at-cli-b']).toContain(
      readTopLevelPrivilegedAck(configPath),
    );
  });
});
