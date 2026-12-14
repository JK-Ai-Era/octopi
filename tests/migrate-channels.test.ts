/**
 * tests/migrate-channels.test.ts — `octopi migrate channels` 一次性迁移
 * （arch/channels-store.md §4 修订：配置全迁出、不留兼容层）。
 */
import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import { mkdtempSync, mkdirSync, readFileSync, writeFileSync, existsSync, rmSync, readdirSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { migrateCommand } from '../src/cli/migrate-channels.js';
import { CredentialStore } from '../packages/engine/src/harness/governance/credentials/store.js';

let home: string;
let prevHome: string | undefined;
let savedKey: string | undefined;

beforeEach(() => {
  home = mkdtempSync(join(tmpdir(), 'octopi-migrate-'));
  prevHome = process.env.OCTOPI_HOME;
  savedKey = process.env.OCTOPI_CREDENTIALS_KEY;
  process.env.OCTOPI_HOME = home;
  process.env.OCTOPI_CREDENTIALS_KEY = '0f'.repeat(32);
});

afterEach(() => {
  if (prevHome === undefined) delete process.env.OCTOPI_HOME;
  else process.env.OCTOPI_HOME = prevHome;
  if (savedKey === undefined) delete process.env.OCTOPI_CREDENTIALS_KEY;
  else process.env.OCTOPI_CREDENTIALS_KEY = savedKey;
  process.exitCode = 0;
  rmSync(home, { recursive: true, force: true });
});

function writeConfig(channels: unknown): string {
  const configPath = join(home, 'octopi.json');
  writeFileSync(configPath, JSON.stringify({ models: {}, channels }, null, 2), 'utf8');
  return configPath;
}

describe('octopi migrate channels', () => {
  it('全量迁移：明文密钥入凭证库、引用原样、删键+备份', async () => {
    const configPath = writeConfig([
      { type: 'http', host: 'lan', path: '/messages', apiKey: 'console-secret', tenantId: 'default' },
      { plugin: 'feishu', apiKey: 'feishu-secret', options: { appId: 'cli_x' } },
      { plugin: 'email', name: 'QQ105766', apiKey: '${cred:channel-QQ105766}', options: { address: 'me@qq.com' } },
    ]);
    await migrateCommand({ subcommand: 'channels' });
    // 三份渠道文件落盘
    const dir = join(home, 'channels');
    expect(readdirSync(dir).sort()).toEqual(['QQ105766.json', 'feishu.json', 'http.json']);
    const http = JSON.parse(readFileSync(join(dir, 'http.json'), 'utf8')) as Record<string, unknown>;
    expect(http.type).toBe('http');
    expect(http.apiKeyRef).toBe('${cred:channel-http}');
    expect(http.host).toBe('lan');
    expect(http.path).toBe('/messages');
    // 明文不落文件、进凭证库可解析
    expect(JSON.stringify(http)).not.toContain('console-secret');
    const vault = await CredentialStore.openDefault(home);
    expect(vault.get('channel-http')).not.toBeNull();
    expect(vault.get('channel-feishu')).not.toBeNull();
    // 引用形态原样；明文不重复入 vault
    const qq = JSON.parse(readFileSync(join(dir, 'QQ105766.json'), 'utf8')) as Record<string, unknown>;
    expect(qq.apiKeyRef).toBe('${cred:channel-QQ105766}');
    expect(vault.get('channel-QQ105766')).toBeNull();
    // channels[] 键删除 + 备份留痕
    const raw = JSON.parse(readFileSync(configPath, 'utf8')) as { channels?: unknown };
    expect(raw.channels).toBeUndefined();
    expect(readdirSync(home).some((f) => f.startsWith('octopi.json.bak.channels-migrate-'))).toBe(true);
  });

  it('幂等重跑：已存在文件 SKIPPED；无残留时 nothing to migrate', async () => {
    const configPath = writeConfig([{ plugin: 'email', name: 'work', apiKey: '${MY_PASS}' }]);
    await migrateCommand({ subcommand: 'channels' });
    // 再跑一次：键已删 → nothing；手工放回一个已迁条目 → SKIPPED 不覆盖
    writeFileSync(
      configPath,
      JSON.stringify({ channels: [{ plugin: 'email', name: 'work', apiKey: '${MY_PASS}' }] }, null, 2),
      'utf8',
    );
    const before = readFileSync(join(home, 'channels', 'work.json'), 'utf8');
    await migrateCommand({ subcommand: 'channels' });
    expect(readFileSync(join(home, 'channels', 'work.json'), 'utf8')).toBe(before);
    // 全部 SKIPPED 也算成功 → 键删除
    expect((JSON.parse(readFileSync(configPath, 'utf8')) as { channels?: unknown }).channels).toBeUndefined();
  });

  it('失败保留：坏条目 FAILED → channels[] 保留可修复重跑', async () => {
    const configPath = writeConfig([
      { plugin: 'email', name: 'bad/../name', apiKey: 'x' },
      { plugin: 'email', name: 'good', apiKey: '${MY_PASS}' },
    ]);
    await migrateCommand({ subcommand: 'channels' });
    expect(process.exitCode).toBe(1);
    // 好条目已迁、坏条目留在 channels[]（不静默丢）
    expect(existsSync(join(home, 'channels', 'good.json'))).toBe(true);
    const raw = JSON.parse(readFileSync(configPath, 'utf8')) as { channels: unknown[] };
    expect(raw.channels).toHaveLength(2);
    process.exitCode = 0;
  });

  it('--dry-run 只报告不动盘', async () => {
    const configPath = writeConfig([{ plugin: 'feishu', apiKey: 'plain' }]);
    await migrateCommand({ subcommand: 'channels', dryRun: true });
    expect(existsSync(join(home, 'channels', 'feishu.json'))).toBe(false);
    expect((JSON.parse(readFileSync(configPath, 'utf8')) as { channels?: unknown }).channels).toBeTruthy();
  });

  it('无 channels[] 时友好退出', async () => {
    const configPath = join(home, 'octopi.json');
    writeFileSync(configPath, JSON.stringify({ models: {} }), 'utf8');
    await migrateCommand({ subcommand: 'channels' });
    expect(process.exitCode).toBe(0);
    expect(existsSync(configPath)).toBe(true);
  });

  it('.env 注入回归钉：主密钥来自 ~/.octopi/.env（loadOctopiEnvFile 时机约束）', async () => {
    delete process.env.OCTOPI_CREDENTIALS_KEY;
    writeFileSync(join(home, '.env'), `OCTOPI_CREDENTIALS_KEY=${'1f'.repeat(32)}\n`, 'utf8');
    writeConfig([{ plugin: 'feishu', apiKey: 'plain-from-env-key' }]);
    await migrateCommand({ subcommand: 'channels' });
    expect(existsSync(join(home, 'channels', 'feishu.json'))).toBe(true);
    const vault = await CredentialStore.openDefault(home);
    expect(vault.get('channel-feishu')).not.toBeNull();
  });
});
