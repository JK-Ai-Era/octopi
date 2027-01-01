/**
 * `octopi serve key` 回归锚（真机反馈：向导收尾只亮一次 key，忘记需要找回途径）。
 * 明文只走 stdout（可管道）、注解走 stderr；四态各锚一条（key / env-ref / none / unreadable）。
 */
import { describe, it, expect, vi, afterEach, afterAll } from 'vitest';
import { mkdtempSync, mkdirSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { serveKeyCommand } from '../src/cli/daemon.js';
import { ChannelStore } from '../packages/engine/src/harness/activation/channels/store.js';

const tempDirs: string[] = [];

function makeHome(): string {
  const home = mkdtempSync(join(tmpdir(), 'octopi-serve-key-'));
  tempDirs.push(home);
  mkdirSync(join(home, 'channels'), { recursive: true });
  vi.stubEnv('OCTOPI_HOME', home);
  return home;
}

function createChannel(home: string, input: Parameters<ChannelStore['create']>[0]): void {
  new ChannelStore(join(home, 'channels')).create(input);
}

/** 捕获 stdout/stderr 分流（明文 vs 注解） */
function capture(): { out: string[]; err: string[] } {
  const out: string[] = [];
  const err: string[] = [];
  vi.spyOn(console, 'log').mockImplementation((...a: unknown[]) => void out.push(a.join(' ')));
  vi.spyOn(console, 'error').mockImplementation((...a: unknown[]) => void err.push(a.join(' ')));
  return { out, err };
}

afterEach(() => {
  process.exitCode = 0;
  vi.unstubAllEnvs();
  vi.restoreAllMocks();
});

afterAll(() => {
  for (const dir of tempDirs) rmSync(dir, { recursive: true, force: true });
});

describe('octopi serve key', () => {
  it('key 态：明文走 stdout、来源注解走 stderr', async () => {
    vi.stubEnv('OCTOPI_SERVE_KEY_PROBE', 'resolved-secret-123');
    const home = makeHome();
    vi.stubEnv('OCTOPI_SERVE_KEY_PROBE', 'resolved-secret-123');
    createChannel(home, { name: 'http', type: 'http', port: 18180, apiKeyRef: '${OCTOPI_SERVE_KEY_PROBE}' });
    const c = capture();
    await serveKeyCommand();
    expect(c.out.join('\n')).toContain('resolved-secret-123');
    expect(c.err.join('\n')).toContain('.env');
    expect(process.exitCode ?? 0).toBe(0);
  });

  it('env-ref 态：只报引用名，exitCode 1', async () => {
    const home = makeHome();
    createChannel(home, { name: 'http', type: 'http', port: 18180, apiKeyRef: '${OCTOPI_SERVE_KEY_MISSING}' });
    const c = capture();
    await serveKeyCommand();
    expect(c.out.join('')).not.toContain('${');
    expect(c.err.join('\n')).toContain('OCTOPI_SERVE_KEY_MISSING');
    expect(process.exitCode).toBe(1);
  });

  it('none 态：明说无鉴权模式，不出错', async () => {
    const home = makeHome();
    createChannel(home, { name: 'http', type: 'http', port: 18180 });
    const c = capture();
    await serveKeyCommand();
    expect(c.err.join('\n')).toContain('No console access key configured');
    expect(process.exitCode ?? 0).toBe(0);
  });

  it('unreadable 态：坏渠道文件 ≠ 无钥，exitCode 1', async () => {
    const home = makeHome();
    writeFileSync(join(home, 'channels', 'http.json'), '{broken', 'utf8');
    const c = capture();
    await serveKeyCommand();
    expect(c.err.join('\n')).toContain('missing or unreadable');
    expect(process.exitCode).toBe(1);
  });
});
