/**
 * 共享 readline 会话生命周期 + privileged 内置确认的 stdin 语义。
 *
 * 契约（prompt.ts「谁开会话谁释放」）：
 * - 会话惰性创建、closePrompts 归零；
 * - 回车 / EOF ≠ 显式同意（内置确认默认答 n）；
 * - privileged 内置确认只关自己开的会话，不代外层会话释放；
 * - 自带确认收尾释放会话（后续流程不被 stdin 挂住）。
 *
 * 用伪 stdin（PassThrough 替换 process.stdin）真驱动 prompt.ts 行读取——
 * prompt.ts 不提供 stdin 注入点，测试在进程属性层替换后恢复。
 */
import { describe, test, expect, afterEach, vi } from 'vitest';
import { PassThrough } from 'node:stream';
import { askText, confirm, closePrompts, promptsActive, stdinExhausted } from '../src/cli/wizard/prompt.js';
import { resolvePrivilegedDeclarationRefusal, isInteractiveTerminal } from '../src/cli/daemon.js';

const originalStdin = Object.getOwnPropertyDescriptor(process, 'stdin');
const originalStdout = Object.getOwnPropertyDescriptor(process, 'stdout');
let fakeStdin: PassThrough;

function installFakeStdin(opts: { isTTY?: boolean } = {}): PassThrough {
  fakeStdin = new PassThrough();
  (fakeStdin as unknown as { isTTY?: boolean }).isTTY = opts.isTTY;
  Object.defineProperty(process, 'stdin', { value: fakeStdin, configurable: true });
  return fakeStdin;
}

afterEach(() => {
  closePrompts();
  if (originalStdin) Object.defineProperty(process, 'stdin', originalStdin);
  if (originalStdout) Object.defineProperty(process, 'stdout', originalStdout);
  vi.restoreAllMocks();
});

describe('prompt 会话生命周期', () => {
  test('惰性创建、closePrompts 归零（谁开会话谁释放的前提）', async () => {
    const fake = installFakeStdin();
    expect(promptsActive()).toBe(false);
    const answer = askText('q');
    expect(promptsActive()).toBe(true);
    fake.write('hi\n');
    expect(await answer).toBe('hi');
    expect(promptsActive()).toBe(true); // 回答后会话仍在，须由开启方显式关闭
    closePrompts();
    expect(promptsActive()).toBe(false);
  });

  test('回车 ≠ 显式同意：confirm 默认答 n；显式 y 才算同意', async () => {
    const fake = installFakeStdin();
    const no = confirm('q', { defaultYes: false });
    fake.write('\n');
    expect(await no).toBe(false);
    const yes = confirm('q', { defaultYes: false });
    fake.write('y\n');
    expect(await yes).toBe(true);
  });

  test('EOF ≠ 显式同意：stdin 耗尽走默认答 n，并如实置 exhausted', async () => {
    const fake = installFakeStdin();
    const p = confirm('q', { defaultYes: false });
    fake.end();
    expect(await p).toBe(false);
    expect(stdinExhausted()).toBe(true);
  });
});

describe('privileged 内置确认的会话所有权', () => {
  test('内置确认收尾释放自己的会话；回车即确认（2026-12-26 拍板默认 y，后续流程不被 stdin 挂住）', async () => {
    installFakeStdin();
    vi.spyOn(console, 'log').mockImplementation(() => {});
    const pending = resolvePrivilegedDeclarationRefusal({
      scope: '<top>',
      configPath: '/tmp/never-written.json',
      interactive: true,
      writeAckFn: () => {},
    });
    expect(promptsActive()).toBe(true);
    fakeStdin.write('\n');
    // 默认 y（2026-12-26 拍板「高权限场景同样默认答 y」）：回车 = 确认并落声明，不再是拒绝
    expect(await pending).toEqual({
      action: 'confirmed',
      ack: expect.stringMatching(/^user-confirmed-at-cli-/),
    });
    expect(promptsActive()).toBe(false); // 自己开的会话自己关
  });

  test('不代外层会话释放（外层会话空闲态下提问，收尾不得 closePrompts）', async () => {
    const fake = installFakeStdin();
    vi.spyOn(console, 'log').mockImplementation(() => {});
    // 外层会话先行开启并处于「问题之间」的空闲态（会话活跃、无挂起 waiter——单消费者原则）
    const foreign = askText('foreign');
    fake.write('a\n');
    await foreign;
    expect(promptsActive()).toBe(true);

    const pending = resolvePrivilegedDeclarationRefusal({
      scope: '<top>',
      configPath: '/tmp/never-written.json',
      interactive: true,
      writeAckFn: () => {},
    });
    fake.write('y\n');
    const result = await pending;
    expect(result.action).toBe('confirmed');
    expect(promptsActive()).toBe(true); // 外层会话未被代关
  });
});

describe('isInteractiveTerminal', () => {
  afterEach(() => {
    delete process.env.OCTOPI_DAEMON;
  });

  test('stdin/stdout 均 TTY 且非 daemon → true；任一不满足 → false', () => {
    installFakeStdin({ isTTY: true });
    Object.defineProperty(process, 'stdout', { value: { isTTY: true }, configurable: true });
    expect(isInteractiveTerminal()).toBe(true);

    process.env.OCTOPI_DAEMON = '1';
    expect(isInteractiveTerminal()).toBe(false); // daemon 子进程（stdin='ignore'）不得交互
    delete process.env.OCTOPI_DAEMON;

    (fakeStdin as unknown as { isTTY?: boolean }).isTTY = false;
    expect(isInteractiveTerminal()).toBe(false); // 管道/CI stdin

    (fakeStdin as unknown as { isTTY?: boolean }).isTTY = true;
    Object.defineProperty(process, 'stdout', { value: { isTTY: false }, configurable: true });
    expect(isInteractiveTerminal()).toBe(false); // stdout 重定向：提示不可见就不阻塞询问
  });
});
