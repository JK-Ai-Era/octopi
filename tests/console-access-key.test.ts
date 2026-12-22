/**
 * 控制台准入密钥原语回归锚：CLI 与 Web 向导共用同一判定，各状态各锚一条。
 *
 * 来源 = ~/.octopi/channels/ 真源（octopi.json channels[] 已退役不读）。重点边界：
 * - 引用形态（${VAR} / ${cred:NAME}）必须按 daemon 同源口径展开（字面占位符粘进登录页必然失败）
 * - 解析不出时只能指向引用名，绝不返回假钥
 * - 坏渠道文件 ≠ 无密钥（unreadable 与 none 分开），非法引用形态按红线拒绝
 * - 这是 http 渠道的控制台准入钥，与 LLM provider key 无关
 */
import { describe, it, expect, vi, afterAll } from 'vitest';
import { mkdtempSync, mkdirSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { readConsoleAccessKey } from '../packages/engine/src/config-admin/console-access-key.js';
import { ChannelStore } from '../packages/engine/src/harness/activation/channels/store.js';
import { CredentialStore } from '../packages/engine/src/harness/governance/credentials/store.js';

const tempDirs: string[] = [];

/** 一个空的 OCTOPI_HOME（含 channels/ 目录） */
function makeHome(): string {
  const home = mkdtempSync(join(tmpdir(), 'octopi-console-key-'));
  tempDirs.push(home);
  mkdirSync(join(home, 'channels'), { recursive: true });
  return home;
}

/** 用存储层写一条合法渠道记录（走校验） */
function createChannel(home: string, input: Parameters<ChannelStore['create']>[0]): void {
  new ChannelStore(join(home, 'channels')).create(input);
}

/** 手写一份渠道文件（损坏/红线场景专用） */
function writeRawChannel(home: string, name: string, content: string): void {
  writeFileSync(join(home, 'channels', `${name}.json`), content, 'utf8');
}

/** 往凭证库塞一把测试钥（与脚手架/migrate 同一写法） */
async function seedVault(home: string, name: string, secret: string): Promise<void> {
  const vault = await CredentialStore.openDefault(home);
  vault.set({ name, kind: 'api_key', secretValue: secret });
}

afterAll(() => {
  for (const dir of tempDirs) rmSync(dir, { recursive: true, force: true });
});

describe('readConsoleAccessKey', () => {
  it('${VAR} 按 daemon 口径展开并保留 source（登录页要生效值，不是占位符）', async () => {
    vi.stubEnv('OCTOPI_TEST_CONSOLE_KEY', 'resolved-value');
    const home = makeHome();
    createChannel(home, { name: 'http', type: 'http', port: 18180, apiKeyRef: '${OCTOPI_TEST_CONSOLE_KEY}' });
    const r = readConsoleAccessKey(home);
    vi.unstubAllEnvs();
    expect(r).toEqual({
      kind: 'key',
      value: 'resolved-value',
      source: '${OCTOPI_TEST_CONSOLE_KEY}',
    });
  });

  it('${cred:NAME} 从凭证库解析（WebUI 渠道 CRUD 的主形态）', async () => {
    vi.stubEnv('OCTOPI_CREDENTIALS_KEY', 'a'.repeat(64)); // vault 主密钥=用户部署前置
    const home = makeHome();
    await seedVault(home, 'channel-http', 'vault-secret-789');
    createChannel(home, { name: 'http', type: 'http', port: 18180, apiKeyRef: '${cred:channel-http}' });
    const r = readConsoleAccessKey(home);
    vi.unstubAllEnvs();
    expect(r).toEqual({
      kind: 'key',
      value: 'vault-secret-789',
      source: '${cred:channel-http}',
    });
  });

  it('${VAR} 值从 home/.env 解析（init 脚手架 OCTOPI_HTTP_ACCESS_KEY 的端到端形态）', () => {
    const home = makeHome();
    writeRawChannel(
      home,
      'http',
      JSON.stringify({ name: 'http', type: 'http', apiKeyRef: '${OCTOPI_HTTP_ACCESS_KEY}' }),
    );
    writeFileSync(join(home, '.env'), 'OCTOPI_HTTP_ACCESS_KEY=env-file-value\n', 'utf8');
    delete process.env.OCTOPI_HTTP_ACCESS_KEY; // loadOctopiEnvFile 不覆盖既有环境变量
    expect(readConsoleAccessKey(home)).toEqual({
      kind: 'key',
      value: 'env-file-value',
      source: '${OCTOPI_HTTP_ACCESS_KEY}',
    });
  });

  it('${VAR} 解析不出 → env-ref（只指引用名，不返回假钥）', () => {
    const home = makeHome();
    createChannel(home, { name: 'http', type: 'http', apiKeyRef: '${OCTOPI_TEST_CONSOLE_MISSING}' });
    expect(readConsoleAccessKey(home)).toEqual({
      kind: 'env-ref',
      ref: '${OCTOPI_TEST_CONSOLE_MISSING}',
    });
  });

  it('${cred:NAME} 凭证库缺名 → env-ref（坏/缺钥不降级成假钥）', () => {
    const home = makeHome();
    createChannel(home, { name: 'http', type: 'http', apiKeyRef: '${cred:channel-nope}' });
    expect(readConsoleAccessKey(home)).toEqual({
      kind: 'env-ref',
      ref: '${cred:channel-nope}',
    });
  });

  it('无 http 记录 / http 记录未设 apiKeyRef → none（无鉴权模式）', () => {
    const empty = makeHome();
    expect(readConsoleAccessKey(empty)).toEqual({ kind: 'none' });
    const noKey = makeHome();
    createChannel(noKey, { name: 'http', type: 'http', port: 18180 });
    expect(readConsoleAccessKey(noKey)).toEqual({ kind: 'none' });
  });

  it('只认 type=http 的那条（别的渠道的密钥不是控制台密钥）', async () => {
    vi.stubEnv('OCTOPI_CREDENTIALS_KEY', 'a'.repeat(64));
    const home = makeHome();
    await seedVault(home, 'channel-weixin', 'not-console');
    createChannel(home, { name: 'weixin', plugin: 'weixin', apiKeyRef: '${cred:channel-weixin}' });
    const r = readConsoleAccessKey(home);
    vi.unstubAllEnvs();
    expect(r.kind).toBe('none');
  });

  it('渠道文件损坏 → unreadable（坏文件 ≠ 无密钥，不谎报）', () => {
    const home = makeHome();
    writeRawChannel(home, 'http', 'not json');
    expect(readConsoleAccessKey(home)).toEqual({ kind: 'unreadable' });
  });

  it('退役的 octopi.json channels[] 一律不读（亮出的必须是被强制的钥）', () => {
    const home = makeHome();
    // 迁移前旧安装的残留：里面那把钥已不被强制，亮出来就是骗人
    writeFileSync(
      join(home, 'octopi.json'),
      JSON.stringify({ channels: [{ type: 'http', apiKey: 'dead-key' }] }),
      'utf8',
    );
    expect(readConsoleAccessKey(home)).toEqual({ kind: 'none' });
  });

  it('密钥红线：apiKeyRef 非法形态（明文）按校验拒绝 → unreadable，绝不亮出', () => {
    const home = makeHome();
    writeRawChannel(home, 'http', JSON.stringify({ name: 'http', type: 'http', apiKeyRef: 'plaintext-secret' }));
    const r = readConsoleAccessKey(home);
    expect(r.kind).toBe('unreadable');
    expect(JSON.stringify(r)).not.toContain('plaintext-secret');
  });
});
