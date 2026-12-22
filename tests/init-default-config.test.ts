/**
 * B-1 — init 脚手架默认生成随机 apiKey（secure-by-default）。
 *
 * channels 迁移后（arch/channels-store.md）的落点：http 渠道记录 `channels/http.json`
 * 只存 `${OCTOPI_HTTP_ACCESS_KEY}` 引用（密钥红线形态之一）、明文值落 `~/.octopi/.env`
 * （0600，与 provider key 同一部署面；vault 主密钥是用户部署前置，fresh install 尚无）。
 * octopi.json 不再写 channels 键（退役键写进去只会触发未知键告警，钥还落死地不被
 * 强制——迁移漏同步的回归锚）。
 */
import { describe, expect, it, afterAll, beforeEach } from 'vitest';
import { mkdtempSync, mkdirSync, readFileSync, existsSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { initOctopi, generateDefaultConfig } from '../src/init.js';
import { readHttpChannelEntry } from '../packages/engine/src/config-admin/channel-http.js';

const tempDirs: string[] = [];

function makeHome(): string {
  const home = mkdtempSync(join(tmpdir(), 'octopi-init-default-'));
  tempDirs.push(home);
  return home;
}

/** 从 home/.env 读同名键的值 */
function envValue(home: string, key: string): string {
  const m = readFileSync(join(home, '.env'), 'utf8').match(new RegExp(`^${key}=(.+)$`, 'm'));
  return m?.[1] ?? '';
}

afterAll(() => {
  for (const dir of tempDirs) rmSync(dir, { recursive: true, force: true });
});

interface Scaffolded {
  effectPolicy?: { mode?: string };
  channels?: unknown;
}

describe('initOctopi — http 渠道与默认随机 apiKey（B-1）', () => {
  beforeEach(() => {
    // loadOctopiEnvFile 不覆盖已有环境变量：清掉前例残留，让本例从自己的 .env 解析
    delete process.env.OCTOPI_HTTP_ACCESS_KEY;
  });

  it('随机钥落 .env，渠道文件只存 ${VAR} 引用，octopi.json 无退役的 channels 键', async () => {
    const home = makeHome();
    await initOctopi(home);

    const config = JSON.parse(readFileSync(join(home, 'octopi.json'), 'utf8')) as Record<string, unknown>;
    expect(config.channels).toBeUndefined(); // 退役键：写进去 = 未知键告警 + 钥落死地

    const recordPath = join(home, 'channels', 'http.json');
    expect(existsSync(recordPath)).toBe(true);
    const record = JSON.parse(readFileSync(recordPath, 'utf8')) as { apiKeyRef?: string; type?: string };
    expect(record.type).toBe('http');
    expect(record.apiKeyRef).toBe('${OCTOPI_HTTP_ACCESS_KEY}');

    const secret = envValue(home, 'OCTOPI_HTTP_ACCESS_KEY');
    expect(secret.length).toBeGreaterThanOrEqual(32);
    // 读取单源展开后 = .env 值（daemon/向导同一条解析链）
    expect(readHttpChannelEntry(home).entry?.apiKey).toBe(secret);
  });

  it('两次初始化生成不同钥（随机性）', async () => {
    const a = makeHome();
    const b = makeHome();
    await initOctopi(a);
    await initOctopi(b);
    expect(envValue(a, 'OCTOPI_HTTP_ACCESS_KEY')).not.toBe(envValue(b, 'OCTOPI_HTTP_ACCESS_KEY'));
  });

  it('幂等：重跑 init 不覆盖既有钥与渠道记录', async () => {
    const home = makeHome();
    await initOctopi(home);
    const secret = envValue(home, 'OCTOPI_HTTP_ACCESS_KEY');
    const again = await initOctopi(home);
    expect(envValue(home, 'OCTOPI_HTTP_ACCESS_KEY')).toBe(secret); // 用户既有值不覆盖（先保留再暴露）
    expect(again.existed).toContain(join(home, 'channels', 'http.json'));
  });

  it('hadKey 分支：.env 已有同名键时沿用用户值（记录引用它、不换钥）', async () => {
    const home = makeHome();
    writeFileSync(join(home, '.env'), 'OCTOPI_HTTP_ACCESS_KEY=keepme\n', 'utf8');
    delete process.env.OCTOPI_HTTP_ACCESS_KEY;
    await initOctopi(home);
    expect(envValue(home, 'OCTOPI_HTTP_ACCESS_KEY')).toBe('keepme');
    const record = JSON.parse(readFileSync(join(home, 'channels', 'http.json'), 'utf8')) as { apiKeyRef?: string };
    expect(record.apiKeyRef).toBe('${OCTOPI_HTTP_ACCESS_KEY}');
    expect(readHttpChannelEntry(home).entry?.apiKey).toBe('keepme');
  });

  it('旧安装桥：legacy channels[] 的 http 条目按原值导入（端口/host/明文钥保留）', async () => {
    const home = makeHome();
    writeFileSync(
      join(home, 'octopi.json'),
      JSON.stringify({
        channels: [{ type: 'http', port: 9999, host: 'lan', path: '/hook', apiKey: 'legacy-secret' }],
      }),
      'utf8',
    );
    delete process.env.OCTOPI_HTTP_ACCESS_KEY;
    await initOctopi(home);
    const record = JSON.parse(readFileSync(join(home, 'channels', 'http.json'), 'utf8')) as {
      port?: number;
      host?: string;
      path?: string;
      apiKeyRef?: string;
    };
    expect(record.port).toBe(9999);
    expect(record.host).toBe('lan');
    expect(record.path).toBe('/hook');
    expect(record.apiKeyRef).toBe('${OCTOPI_HTTP_ACCESS_KEY}');
    expect(envValue(home, 'OCTOPI_HTTP_ACCESS_KEY')).toBe('legacy-secret'); // 明文钥原样保留
  });

  it('旧安装桥：legacy 引用形态原样落 apiKeyRef（不搬值、不动 .env）', async () => {
    const home = makeHome();
    writeFileSync(
      join(home, 'octopi.json'),
      JSON.stringify({ channels: [{ type: 'http', apiKey: '${MY_CUSTOM_KEY}' }] }),
      'utf8',
    );
    await initOctopi(home);
    const record = JSON.parse(readFileSync(join(home, 'channels', 'http.json'), 'utf8')) as { apiKeyRef?: string };
    expect(record.apiKeyRef).toBe('${MY_CUSTOM_KEY}');
    expect(existsSync(join(home, '.env'))).toBe(false); // 引用形态无需落值
  });

  it('回滚：渠道文件写失败时不残留本函数写入的钥行', async () => {
    const home = makeHome();
    delete process.env.OCTOPI_HTTP_ACCESS_KEY;
    // http.json 是目录 → store.create 必失败
    mkdirSync(join(home, 'channels', 'http.json'), { recursive: true });
    await expect(initOctopi(home)).rejects.toThrow();
    expect(existsSync(join(home, '.env')) ? envValue(home, 'OCTOPI_HTTP_ACCESS_KEY') : '').toBe('');
    expect(process.env.OCTOPI_HTTP_ACCESS_KEY).toBeUndefined(); // 进程内生效值一并撤销
  });
});

describe('generateDefaultConfig — effectPolicy.mode', () => {
  it('init 缺省 project（编码 agent 档）；全机 host 由用户显式改', () => {
    const cfg = generateDefaultConfig('/tmp/octopi-c') as Scaffolded;
    expect(cfg.effectPolicy?.mode).toBe('project');
    expect(cfg.channels).toBeUndefined(); // channels 迁出 octopi.json（arch/channels-store.md）
  });
});
