/**
 * 初始化收尾亮钥回归锚：随机 apiKey 必须在最后一步打出来并指路登录页，新用户不必
 * 去翻文件。来源 = channels/ 真源 + 凭证库引用（octopi.json channels[] 已退役不读）。
 * 边界：引用（${VAR} / ${cred:}）按 daemon 同源展开后再生效；无钥/解析不出/坏文件时
 * 明说，不指路一个不存在的密钥；同一 home 只打印一次（早退出口共用）。
 */
import { describe, it, expect, vi, afterAll } from 'vitest';
import { mkdtempSync, mkdirSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { printConsoleAccessInfo } from '../src/cli/wizard/onboarding.js';
import { ChannelStore } from '../packages/engine/src/harness/activation/channels/store.js';
import { CredentialStore } from '../packages/engine/src/harness/governance/credentials/store.js';

/** 本次测试创建的临时目录（afterAll 统一清理，NIT：不留垃圾） */
const tempDirs: string[] = [];

/** 捕获 console.log 全部输出 */
function captureLogs(fn: () => void): string[] {
  const lines: string[] = [];
  const spy = vi
    .spyOn(console, 'log')
    .mockImplementation((...args: unknown[]) => lines.push(args.map(String).join(' ')));
  try {
    fn();
  } finally {
    spy.mockRestore();
  }
  return lines;
}

/** 一个空的 OCTOPI_HOME（含 channels/ 目录） */
function makeHome(): string {
  const home = mkdtempSync(join(tmpdir(), 'octopi-init-key-'));
  tempDirs.push(home);
  mkdirSync(join(home, 'channels'), { recursive: true });
  return home;
}

function createChannel(home: string, input: Parameters<ChannelStore['create']>[0]): void {
  new ChannelStore(join(home, 'channels')).create(input);
}

async function seedVault(home: string, name: string, secret: string): Promise<void> {
  const vault = await CredentialStore.openDefault(home);
  vault.set({ name, kind: 'api_key', secretValue: secret });
}

afterAll(() => {
  for (const dir of tempDirs) {
    rmSync(dir, { recursive: true, force: true });
  }
});

describe('printConsoleAccessInfo', () => {
  it('亮出凭证库密钥并指路渠道文件与登录页', async () => {
    vi.stubEnv('OCTOPI_CREDENTIALS_KEY', 'a'.repeat(64)); // vault 主密钥=用户部署前置
    const home = makeHome();
    await seedVault(home, 'channel-http', 'secret-key-123');
    createChannel(home, { name: 'http', type: 'http', port: 18180, apiKeyRef: '${cred:channel-http}' });
    const out = captureLogs(() => printConsoleAccessInfo(home, true)).join('\n');
    vi.unstubAllEnvs();
    expect(out).toContain('secret-key-123');
    expect(out).toContain(join(home, 'channels', 'http.json'));
    expect(out).toContain('访问密钥');
    expect(out).toContain('凭证库');
  });

  it('英文文案同套信息（含引用解析来源）', async () => {
    vi.stubEnv('OCTOPI_TEST_WIZ_KEY', 'resolved-key-456');
    const home = makeHome();
    createChannel(home, { name: 'http', type: 'http', port: 18180, apiKeyRef: '${OCTOPI_TEST_WIZ_KEY}' });
    const out = captureLogs(() => printConsoleAccessInfo(home, false)).join('\n');
    vi.unstubAllEnvs();
    expect(out).toContain('resolved-key-456');
    expect(out).toContain('Access key');
    expect(out).toContain('(resolved from reference: ${OCTOPI_TEST_WIZ_KEY})');
    expect(out).toContain(join(home, 'channels', 'http.json'));
  });

  it('引用展开后打印生效值，密钥行本身不能是字面占位符', () => {
    vi.stubEnv('OCTOPI_TEST_WIZ_KEY2', 'resolved-key-999');
    const home = makeHome();
    createChannel(home, { name: 'http', type: 'http', apiKeyRef: '${OCTOPI_TEST_WIZ_KEY2}' });
    const out = captureLogs(() => printConsoleAccessInfo(home, true)).join('\n');
    vi.unstubAllEnvs();
    expect(out).toContain('（已从引用解析：${OCTOPI_TEST_WIZ_KEY2}）');
    expect(out).toContain('🔑 访问密钥（请复制保存）：\n   resolved-key-999');
  });

  it('引用解析不出：明说来源与处置，不打印假钥（${VAR} 与 ${cred:} 分流指引）', () => {
    const home = makeHome();
    createChannel(home, { name: 'http', type: 'http', apiKeyRef: '${OCTOPI_TEST_WIZ_MISSING}' });
    const out = captureLogs(() => printConsoleAccessInfo(home, true)).join('\n');
    expect(out).toContain('OCTOPI_TEST_WIZ_MISSING');
    expect(out).toContain('环境变量');
    expect(out).not.toContain('🔑');

    const credHome = makeHome();
    createChannel(credHome, { name: 'http', type: 'http', apiKeyRef: '${cred:channel-nope}' });
    const credOut = captureLogs(() => printConsoleAccessInfo(credHome, true)).join('\n');
    expect(credOut).toContain('凭证库');
    expect(credOut).toContain('OCTOPI_CREDENTIALS_KEY'); // 处置指引=查主密钥/凭证名，不是把字面引用填进登录页
    expect(credOut).not.toContain('🔑');
  });

  it('未设 apiKeyRef：明说无鉴权，不指路不存在的密钥', () => {
    const home = makeHome();
    createChannel(home, { name: 'http', type: 'http', port: 18180 });
    const out = captureLogs(() => printConsoleAccessInfo(home, true)).join('\n');
    expect(out).toContain('无鉴权');
    expect(out).not.toContain('🔑');
    expect(out).not.toContain('密钥在配置文件里');
  });

  it('渠道文件损坏：明说读不到并指路 channels/ 目录（不谎报密钥）', () => {
    const home = makeHome();
    writeFileSync(join(home, 'channels', 'http.json'), 'not json', 'utf8');
    const out = captureLogs(() => printConsoleAccessInfo(home, true)).join('\n');
    expect(out).toContain('读不到访问密钥');
    expect(out).toContain(join(home, 'channels'));
    expect(out).not.toContain('🔑');
  });

  it('同一 home 只打印一次（first-chat 与早退出口共用收尾）', async () => {
    vi.stubEnv('OCTOPI_CREDENTIALS_KEY', 'a'.repeat(64));
    const home = makeHome();
    await seedVault(home, 'channel-http', 'once-key');
    createChannel(home, { name: 'http', type: 'http', apiKeyRef: '${cred:channel-http}' });
    const first = captureLogs(() => printConsoleAccessInfo(home, true));
    const second = captureLogs(() => printConsoleAccessInfo(home, true));
    vi.unstubAllEnvs();
    expect(first.join('\n')).toContain('once-key');
    expect(second).toHaveLength(0);
  });
});
