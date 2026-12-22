/**
 * wizard-prompt-select — 键盘选择回归：纯逻辑（reducer / 帧渲染）+ TTY 逐键驱动 +
 * 非 TTY 数字列表回退。
 *
 * 契约锚：
 * - 默认项恒为第一项（无 defaultId 语义）——光标与回车默认都落在第一项；
 * - 逐键 UI 进出必恢复终端态（setRawMode true→false）与共享会话（promptsActive 契约）；
 * - 非 TTY 行读取语义（粘贴/EOF/回车默认）不变。
 *
 * 用伪 stdin（PassThrough，补 isTTY/setRawMode）真驱动 prompt.ts——prompt.ts 不提供
 * stdin 注入点，测试在进程属性层替换后恢复（同 wizard-prompt-lifecycle.test.ts）。
 */
import { describe, test, expect, afterEach, vi } from 'vitest';
import { PassThrough } from 'node:stream';
import {
  askText,
  choose,
  closePrompts,
  promptsActive,
  initialSelection,
  applySelectionKey,
  renderSelectFrame,
  stdinExhausted,
} from '../src/cli/wizard/prompt.js';

const originalStdin = Object.getOwnPropertyDescriptor(process, 'stdin');
const originalStdout = Object.getOwnPropertyDescriptor(process, 'stdout');

interface FakeIo {
  stdin: PassThrough;
  stdout: PassThrough & { isTTY?: boolean; columns?: number };
  setRawMode: ReturnType<typeof vi.fn>;
  writes: () => string;
}

function installIo(opts: { tty?: boolean } = {}): FakeIo {
  const stdin = new PassThrough();
  const setRawMode = vi.fn();
  if (opts.tty) (stdin as unknown as { isTTY: boolean }).isTTY = true;
  (stdin as unknown as { setRawMode: unknown }).setRawMode = setRawMode;
  let out = '';
  // stdout 用真实 PassThrough：readline 终端模式会在 output 上挂 resize 监听，
  // 裸对象替身会在会话重建时崩（output.on is not a function）
  const stdout = new PassThrough() as PassThrough & { isTTY?: boolean; columns?: number };
  stdout.columns = 80;
  if (opts.tty) stdout.isTTY = true;
  stdout.on('data', (d: Buffer | string) => {
    out += String(d);
  });
  Object.defineProperty(process, 'stdin', { value: stdin, configurable: true });
  Object.defineProperty(process, 'stdout', { value: stdout, configurable: true });
  return { stdin, stdout, setRawMode, writes: () => out };
}

/** 显示宽度估算（测试断言用；CJK/全角=2 列，与 prompt.ts displayWidth 同口径） */
function width(s: string): number {
  let w = 0;
  for (const ch of s) {
    const cp = ch.codePointAt(0) ?? 0;
    const wide =
      (cp >= 0x1100 && cp <= 0x115f) ||
      (cp >= 0x2e80 && cp <= 0xa4cf) ||
      (cp >= 0xac00 && cp <= 0xd7a3) ||
      (cp >= 0xf900 && cp <= 0xfaff) ||
      (cp >= 0xfe30 && cp <= 0xfe6f) ||
      (cp >= 0xff00 && cp <= 0xff60) ||
      (cp >= 0xffe0 && cp <= 0xffe6);
    w += wide ? 2 : 1;
  }
  return w;
}

afterEach(() => {
  closePrompts();
  if (originalStdin) Object.defineProperty(process, 'stdin', originalStdin);
  if (originalStdout) Object.defineProperty(process, 'stdout', originalStdout);
  vi.restoreAllMocks();
});

describe('applySelectionKey（纯逻辑）', () => {
  test('初始光标停在第一项（默认项=第一项的锚）', () => {
    expect(initialSelection(3)).toEqual({ cursor: 0, count: 3, done: null });
  });

  test('↑/↓ 环形移动', () => {
    let s = initialSelection(3);
    s = applySelectionKey(s, { name: 'up' });
    expect(s.cursor).toBe(2); // 首项上移环到末项
    s = applySelectionKey(s, { name: 'down' });
    expect(s.cursor).toBe(0); // 末项下移环回首项
    s = applySelectionKey(s, { name: 'down' });
    expect(s.cursor).toBe(1);
  });

  test('1-9 直跳；越界与未知键不动', () => {
    let s = initialSelection(3);
    s = applySelectionKey(s, { name: '3' });
    expect(s.cursor).toBe(2);
    s = applySelectionKey(s, { name: '9' }); // 越界
    expect(s.cursor).toBe(2);
    s = applySelectionKey(s, { name: 'x' }); // 未知键
    expect(s.cursor).toBe(2);
  });

  test('回车确认当前项；b/Esc 回上一步', () => {
    let s = applySelectionKey({ ...initialSelection(3), cursor: 1 }, { name: 'return' });
    expect(s.done).toEqual({ kind: 'confirm', index: 1 });
    s = applySelectionKey(initialSelection(3), { name: 'b' });
    expect(s.done).toEqual({ kind: 'back' });
    s = applySelectionKey(initialSelection(3), { name: 'escape' });
    expect(s.done).toEqual({ kind: 'back' });
  });

  test('修饰键不落字母分支：Ctrl+b 不算回上一步', () => {
    const s = applySelectionKey(initialSelection(3), { name: 'b', ctrl: true });
    expect(s.done).toBeNull();
  });

  test('Ctrl+C 中止；Ctrl+D 按 EOF 语义确认当前项', () => {
    let s = applySelectionKey(initialSelection(3), { name: 'c', ctrl: true });
    expect(s.done).toEqual({ kind: 'abort' });
    s = applySelectionKey({ ...initialSelection(3), cursor: 2 }, { name: 'd', ctrl: true });
    expect(s.done).toEqual({ kind: 'confirm', index: 2 });
  });

  test('终态粘滞：后续键不再改变状态', () => {
    const done = applySelectionKey(initialSelection(3), { name: 'return' });
    expect(applySelectionKey(done, { name: 'down' })).toEqual(done);
    expect(applySelectionKey(done, { name: 'b' })).toEqual(done);
  });
});

describe('renderSelectFrame（纯逻辑）', () => {
  const options = [
    { label: '一', hint: 'hint1' },
    { label: 'Two' },
  ];

  test('光标行 ❯ 标记；问题在帧首、提示行在帧尾', () => {
    const f = renderSelectFrame('问题', options, initialSelection(2), { hint: 'keys', columns: 80 });
    expect(f.lines).toEqual(['问题', '', '❯ 1. 一 — hint1', '  2. Two', '  keys']);
    expect(f.highlight).toBe(2);
    expect(f.hintLine).toBe(4);
  });

  test('完成帧：✔（确认）/ ↩（回上一步）标记，提示行消失', () => {
    const confirmState = { cursor: 1, count: 2, done: { kind: 'confirm' as const, index: 1 } };
    const f1 = renderSelectFrame('Q', options, confirmState, { hint: 'keys', columns: 80 });
    expect(f1.lines).toEqual(['Q', '', '  1. 一 — hint1', '✔ 2. Two']);
    expect(f1.hintLine).toBe(-1);

    const backState = { cursor: 0, count: 2, done: { kind: 'back' as const } };
    const f2 = renderSelectFrame('Q', options, backState, { hint: 'keys', columns: 80 });
    expect(f2.lines[2]).toBe('↩ 1. 一 — hint1');
    expect(f2.hintLine).toBe(-1);
  });

  test('窄终端按显示宽度截断（CJK=2 列），每行不超出 columns-2', () => {
    const f = renderSelectFrame('x'.repeat(50), [{ label: 'y'.repeat(50) }], initialSelection(1), {
      hint: 'h'.repeat(50),
      columns: 20,
    });
    for (const line of f.lines) {
      expect(width(line)).toBeLessThanOrEqual(18); // columns-2：留 2 列吸收宽度漂移
      if (line !== '') expect(line.includes('…')).toBe(true); // 空分隔行无内容不截
    }
    // CJK 截断宽度：'中'.repeat(10) = 20 列 > 18，须截（且为省略号回退过一个全角字符）
    const f2 = renderSelectFrame('中'.repeat(10), [{ label: 'A' }], initialSelection(1), { columns: 20 });
    expect(f2.lines[0]).toContain('…');
    expect(width(f2.lines[0])).toBeLessThanOrEqual(18);
  });
});

describe('choose：TTY 逐键驱动', () => {
  const options = [
    { id: 'a', label: 'A' },
    { id: 'b', label: 'B' },
    { id: 'c', label: 'C' },
  ];

  test('回车=默认第一项；帧含 ❯ 标记', async () => {
    const io = installIo({ tty: true });
    const p = choose('Q', options);
    io.stdin.write('\r');
    expect(await p).toBe('a');
    expect(io.writes()).toContain('❯ 1. A');
    // 终端态进出成对、逐键监听不残留；无会话时 stdin 收回暂停态（不吞按键/不吊事件循环）
    expect(io.setRawMode.mock.calls).toEqual([[true], [false]]);
    expect(io.stdin.listenerCount('keypress')).toBe(0);
    expect(io.stdin.listenerCount('end')).toBe(0);
    expect(io.stdin.listenerCount('close')).toBe(0);
    expect(io.stdin.isPaused()).toBe(true);
  });

  test('↓ 移动后回车=第二项；数字直跳+回车同效', async () => {
    const io = installIo({ tty: true });
    const p1 = choose('Q', options);
    io.stdin.write('\x1b[B'); // ↓
    io.stdin.write('\r');
    expect(await p1).toBe('b');
    // 重画行数数学：帧 6 行（问题+空行+3 项+提示），移动时先上移 6 行再整帧重画
    expect(io.writes()).toContain('\x1b[6A\r\x1b[J');

    const p2 = choose('Q', options);
    io.stdin.write('3'); // 数字直跳
    io.stdin.write('\r');
    expect(await p2).toBe('c');
  });

  test('b=回上一步（__back__）', async () => {
    const io = installIo({ tty: true });
    const p = choose('Q', options);
    io.stdin.write('b');
    expect(await p).toBe('__back__');
  });

  test('Ctrl+C=中止：恢复终端后重抛 SIGINT，不谎报选择', async () => {
    const io = installIo({ tty: true });
    const kill = vi.spyOn(process, 'kill').mockImplementation(() => true);
    const p = choose('Q', options);
    io.stdin.write('\x03');
    expect(await p).toBe('__back__');
    expect(kill).toHaveBeenCalledWith(process.pid, 'SIGINT');
    expect(io.setRawMode.mock.calls).toEqual([[true], [false]]);
  });

  test('stdin 断流=EOF 语义：按当前项确认并置 exhausted', async () => {
    const io = installIo({ tty: true });
    const p = choose('Q', options);
    io.stdin.end();
    expect(await p).toBe('a');
    expect(stdinExhausted()).toBe(true);
  });

  test('暂挂/恢复共享会话：逐键选择不代关他人会话（promptsActive 契约）', async () => {
    const io = installIo(); // 先以行模式开会话（既有契约路径）
    const first = askText('q');
    io.stdin.write('x\n');
    expect(await first).toBe('x');
    expect(promptsActive()).toBe(true);

    (io.stdin as unknown as { isTTY: boolean }).isTTY = true;
    io.stdout.isTTY = true;
    const picked = choose('Q', options);
    io.stdin.write('\r');
    expect(await picked).toBe('a');
    expect(promptsActive()).toBe(true); // 会话仍归开启方
    closePrompts();
    expect(promptsActive()).toBe(false);
  });

  test('Ctrl+C 且会话活跃：不得恢复会话重开 raw mode（还原终端后才 SIGINT）', async () => {
    const io = installIo();
    const first = askText('q');
    io.stdin.write('x\n');
    expect(await first).toBe('x');
    expect(promptsActive()).toBe(true);

    (io.stdin as unknown as { isTTY: boolean }).isTTY = true;
    io.stdout.isTTY = true;
    const kill = vi.spyOn(process, 'kill').mockImplementation(() => true);
    const p = choose('Q', options);
    io.stdin.write('\x03');
    expect(await p).toBe('__back__');
    // 会话活跃路径绝不能出现 getRl 的 setRawMode(true)（否则 SIGINT 后用户终端留在 raw mode 无回显）
    expect(io.setRawMode.mock.calls).toEqual([[true], [false]]);
    expect(kill).toHaveBeenCalledWith(process.pid, 'SIGINT');
    expect(promptsActive()).toBe(false); // abort 不恢复会话（进程即将死于 SIGINT）
  });

  test('Ctrl+D=EOF 语义：确认当前项但如实置 exhausted（向导后续优雅退出，不落盘）', async () => {
    const io = installIo({ tty: true });
    const p = choose('Q', options);
    io.stdin.write('\x1b[B'); // ↓ 到第二项
    io.stdin.write('\x04'); // Ctrl+D
    expect(await p).toBe('b');
    expect(stdinExhausted()).toBe(true); // EOF ≠ 显式确认推进落盘：置 exhausted 让后续步骤退出
  });

  test('stdin error 事件按 EOF 收场（不裸崩、终端还原、监听回收）', async () => {
    const io = installIo({ tty: true });
    const p = choose('Q', options);
    io.stdin.emit('error', new Error('boom'));
    expect(await p).toBe('a');
    expect(stdinExhausted()).toBe(true);
    expect(io.setRawMode.mock.calls).toEqual([[true], [false]]);
    expect(io.stdin.listenerCount('error')).toBe(0);
    expect(io.stdin.listenerCount('keypress')).toBe(0);
  });

  test('暂挂不泄漏 stdin 监听：两次选择后监听数不增长（removeAllListeners 回归锚）', async () => {
    const io = installIo();
    const first = askText('q');
    io.stdin.write('x\n');
    expect(await first).toBe('x');
    (io.stdin as unknown as { isTTY: boolean }).isTTY = true;
    io.stdout.isTTY = true;

    const pick1 = choose('Q', options);
    io.stdin.write('\r');
    await pick1;
    const counts = (): number[] => ['data', 'keypress', 'end', 'error'].map((ev) => io.stdin.listenerCount(ev));
    const after1 = counts();
    const pick2 = choose('Q', options);
    io.stdin.write('\r');
    await pick2;
    expect(counts()).toEqual(after1); // 不逐次累积（曾因 removeAllListeners 摘掉 readline 清理监听而泄漏）

    closePrompts();
    expect(promptsActive()).toBe(false);
    expect(io.stdin.listenerCount('keypress')).toBe(0);
    expect(io.stdin.listenerCount('end')).toBe(0);
    expect(io.stdin.listenerCount('error')).toBe(0);
    // data 面最多留 emitKeypressEvents 的常驻解码器 1 个（设计如此）
    expect(io.stdin.listenerCount('data')).toBeLessThanOrEqual(1);
  });

  test('长列表视口：20 行终端 + 22 项——重画上移量不超屏，高亮始终可见', async () => {
    const io = installIo({ tty: true });
    (io.stdout as unknown as { rows?: number }).rows = 20;
    const many = Array.from({ length: 22 }, (_, i) => ({ id: `o${i}`, label: `Item ${i + 1}` }));
    const p = choose('Q', many);
    for (let i = 0; i < 4; i++) io.stdin.write('\x1b[B'); // ↓ 4 次 → 第 5 项
    io.stdin.write('\r');
    expect(await p).toBe('o4');
    // 重画上移量必须 ≤ rows-1（此前整帧 25 行 → \x1b[25A 被终端钳在顶行、重画错位、高亮出屏）
    const moves = [...io.writes().matchAll(/\x1b\[(\d+)A/g)].map((m) => Number(m[1]));
    expect(moves.length).toBeGreaterThan(0);
    expect(Math.max(...moves)).toBeLessThanOrEqual(19);
    expect(io.writes()).toContain('❯ 5. Item 5'); // 光标项确实画在帧内
  });
});

describe('renderSelectFrame 视口（列表高于终端）', () => {
  const many = Array.from({ length: 22 }, (_, i) => ({ label: `O${i + 1}` }));

  test('长列表开窗：帧行 ≤ rows-1、高亮行恒在窗口内、含上下省略指示', () => {
    for (const cursor of [0, 5, 11, 21]) {
      const state = { ...initialSelection(many.length), cursor };
      const f = renderSelectFrame('Q', many, state, { hint: 'keys', columns: 80, rows: 20 });
      expect(f.lines.length).toBeLessThanOrEqual(19); // rows-1：末行 '\n' 不引发电滚
      expect(f.lines[f.highlight]).toContain(`❯ ${cursor + 1}. O${cursor + 1}`);
      const up = f.lines[2]!;
      const down = f.lines[f.hintLine - 1]!;
      expect(up === '' || up.includes('↑ 还有')).toBe(true);
      expect(down === '' || down.includes('↓ 还有')).toBe(true);
      if (cursor >= 14) expect(up).toContain('↑ 还有'); // 光标在窗口下段 → 已上滚
      if (cursor <= 7) expect(down).toContain('↓ 还有'); // 光标在窗口上段 → 有下方剩余
    }
  });

  test('窗口首尾：无上方/下方剩余时对应指示行为空占位（行数恒定）', () => {
    const fTop = renderSelectFrame('Q', many, initialSelection(many.length), { hint: 'keys', columns: 80, rows: 20 });
    expect(fTop.lines[2]).toBe(''); // 未上滚 → 空占位
    const fEnd = renderSelectFrame('Q', many, { ...initialSelection(many.length), cursor: 21 }, { hint: 'keys', columns: 80, rows: 20 });
    expect(fEnd.lines[fEnd.hintLine - 1]).toBe(''); // 到底 → 空占位
  });

  test('选项放得下时与无视口行为一致（不加指示行）', () => {
    const f = renderSelectFrame('Q', [{ label: 'A' }, { label: 'B' }], initialSelection(2), {
      hint: 'keys',
      columns: 80,
      rows: 20,
    });
    expect(f.lines).toEqual(['Q', '', '❯ 1. A', '  2. B', '  keys']);
    expect(f.highlight).toBe(2);
  });
});

describe('choose ↔ 隐藏输入 交替（probe 失败 → 重新录 key 路径）', () => {
  test('逐键选择之后再次进入隐藏输入：占位回显仍在、内容仍能收到', async () => {
    const io = installIo({ tty: true });
    const p1 = choose('K1?', [{ id: 'a', label: 'A' }]);
    io.stdin.write('\r');
    expect(await p1).toBe('a');

    const k1 = askText('API Key', { hidden: true });
    io.stdin.write('first-key\n');
    expect(await k1).toBe('first-key');

    // 失败菜单（逐键）→ 选「重新录 API Key」
    const p2 = choose('怎么办？', [
      { id: 'retry', label: '重试' },
      { id: 'rekey', label: '重新录 API Key' },
    ]);
    io.stdin.write('2');
    io.stdin.write('\r');
    expect(await p2).toBe('rekey');

    const mark = io.writes().length;
    const k2 = askText('API Key', { hidden: true });
    io.stdin.write('second-key');
    await new Promise((r) => setTimeout(r, 10));
    expect(io.writes().slice(mark)).toContain('**********');
    io.stdin.write('\n');
    expect(await k2).toBe('second-key');
  });

  test('逐键选择接管 stdin 时清掉残留排队行（陈旧行不得瞬时吞掉下一个提示）', async () => {
    const io = installIo({ tty: true });
    const t1 = askText('Q');
    // 同一次粘贴多行：first 被 t1 消费，stale 进入排队
    io.stdin.write('first\nstale\n');
    expect(await t1).toBe('first');

    const p = choose('Pick', [{ id: 'a', label: 'A' }]);
    io.stdin.write('\r');
    expect(await p).toBe('a');

    let settled = false;
    const t2 = askText('K', { hidden: true });
    void t2.then(() => {
      settled = true;
    });
    await new Promise((r) => setTimeout(r, 20));
    expect(settled).toBe(false); // 没被 stale 瞬时喂饱，确实在等输入
    io.stdin.write('fresh\n');
    expect(await t2).toBe('fresh');
  });
});

describe('choose：非 TTY 数字列表回退（粘贴/EOF 语义不变）', () => {
  const options = [
    { id: 'a', label: 'A' },
    { id: 'b', label: 'B' },
    { id: 'c', label: 'C' },
  ];

  test('数字选择；回车默认=第一项；回退输出无 ANSI 转义', async () => {
    const io = installIo();
    const p1 = choose('Q', options);
    io.stdin.write('2\n');
    expect(await p1).toBe('b');

    const p2 = choose('Q', options);
    io.stdin.write('\n');
    expect(await p2).toBe('a'); // 默认项恒为第一项
    expect(io.writes()).not.toContain('\x1b'); // 管道输出保持纯文本（e2e 契约）
  });

  test('b=回上一步；id 字面量直选（既有 byId 语义）', async () => {
    const io = installIo();
    const p1 = choose('Q', options);
    io.stdin.write('b\n');
    expect(await p1).toBe('__back__');

    const p2 = choose('Q', [{ id: 'beta', label: 'Beta' }]);
    io.stdin.write('beta\n');
    expect(await p2).toBe('beta');
  });

  test('空选项 fail-loud', async () => {
    await expect(choose('Q', [])).rejects.toThrow('choose_empty_options');
  });
});
