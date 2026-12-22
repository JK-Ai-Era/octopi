/**
 * isRemoteBind / requiresAdminPassword — M12 远程绑定强制设密码的判定回归锚。
 *
 * 判定口径 = 真实暴露面（gateway.host / channels/ http 记录 host / web.host 三面取或），
 * host 判定复用 isLanHost（具体 IP/主机名也算远程）。此前字面量比较（lan/0.0.0.0）
 * 可被 `web.host: 192.168.x.x` 或 `gateway.host: lan` 绕过——本组即钉该绕过。
 */
import { describe, it, expect, afterAll } from 'vitest';
import { mkdtempSync, mkdirSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { isRemoteBind, requiresAdminPassword } from '../packages/engine/src/config-admin/onboarding-apply.js';
import { ChannelStore } from '../packages/engine/src/harness/activation/channels/store.js';

const tempDirs: string[] = [];

function makeHome(): string {
  const home = mkdtempSync(join(tmpdir(), 'octopi-remote-bind-'));
  tempDirs.push(home);
  mkdirSync(join(home, 'channels'), { recursive: true });
  return home;
}

function writeConfig(home: string, config: Record<string, unknown>): string {
  const p = join(home, 'octopi.json');
  writeFileSync(p, JSON.stringify(config), 'utf8');
  return p;
}

function seedHttp(home: string, record: Record<string, unknown>): void {
  new ChannelStore(join(home, 'channels')).create({ name: 'http', type: 'http', ...record });
}

afterAll(() => {
  for (const dir of tempDirs) rmSync(dir, { recursive: true, force: true });
});

describe('isRemoteBind', () => {
  it('全本机 → false', () => {
    const home = makeHome();
    const cfg = writeConfig(home, { web: { host: 'local' }, gateway: { host: 'local' } });
    seedHttp(home, { host: 'local', port: 18180 });
    expect(isRemoteBind(home, cfg)).toBe(false);
  });

  it('web.host=lan → true（webui 暴露面）', () => {
    const home = makeHome();
    const cfg = writeConfig(home, { web: { host: 'lan' } });
    expect(isRemoteBind(home, cfg)).toBe(true);
  });

  it('具体 IP 也算远程（此前字面量比较可被 192.168.x.x 绕过）', () => {
    const home = makeHome();
    const cfg = writeConfig(home, { web: { host: '192.168.1.10' } });
    expect(isRemoteBind(home, cfg)).toBe(true);
  });

  it('gateway.host=lan（其余本机）→ true（listen-config 最高优先面）', () => {
    const home = makeHome();
    const cfg = writeConfig(home, { web: { host: 'local' }, gateway: { host: 'lan' } });
    seedHttp(home, { host: 'local', port: 18180 });
    expect(isRemoteBind(home, cfg)).toBe(true);
  });

  it('channels/ http 记录 host=lan（配置面本机）→ true（渠道真源）', () => {
    const home = makeHome();
    const cfg = writeConfig(home, { web: { host: 'local' } });
    seedHttp(home, { host: 'lan', port: 18180 });
    expect(isRemoteBind(home, cfg)).toBe(true);
  });

  it('配置不可读时渠道面照常判定', () => {
    const home = makeHome();
    seedHttp(home, { host: '0.0.0.0', port: 18180 });
    expect(isRemoteBind(home, join(home, 'nope.json'))).toBe(true);
    expect(isRemoteBind(makeHome(), join(home, 'nope.json'))).toBe(false); // 无渠道记录 = 无从判定按本机
  });
});

describe('requiresAdminPassword', () => {
  it('②③模式恒需密码；个人模式仅远程绑定时需要', () => {
    const home = makeHome();
    const localCfg = writeConfig(home, { web: { host: 'local' } });
    expect(requiresAdminPassword('team', home, localCfg)).toBe(true);
    expect(requiresAdminPassword('org', home, localCfg)).toBe(true);
    expect(requiresAdminPassword('personal', home, localCfg)).toBe(false);

    const remoteHome = makeHome();
    const remoteCfg = writeConfig(remoteHome, { web: { host: 'lan' } });
    expect(requiresAdminPassword('personal', remoteHome, remoteCfg)).toBe(true);
  });
});
