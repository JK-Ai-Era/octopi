/**
 * CLI 向导 TTY 提示原语 — 键盘上下选择（TTY 逐键）+ 数字列表回退 + 隐藏输入（零第三方依赖）。
 *
 * 约定：所有函数返回用户原始输入（trim 后）；`b` 语义（回上一步）由调用方解释，
 * 本模块不吞。非 TTY（管道/CI）下同样按行读；stdin 读尽（EOF）返回默认值。
 *
 * 行缓冲（e2e 冒烟实证的竞态修复）：readline.question() 只捕获挂起后的下一个
 * 'line' 事件——管道/粘贴多行时后续行会在两次 question 之间被静默丢弃。
 * 这里常驻 'line' 监听进队列，消费方从队列取；无排队行才挂 waiter。
 *
 * @module
 */

import { createInterface, emitKeypressEvents } from 'node:readline';

let rl: import('node:readline').Interface | undefined;
/** 共享 rl 上本模块的 line/close 处理器（suspendRl 需按引用精确摘除） */
let rlOnLine: ((line: string) => void) | undefined;
let rlOnClose: (() => void) | undefined;
const lineQueue: string[] = [];
let lineWaiter: ((line: string) => void) | null = null;
let closed = false;
let exhausted = false;

/** stdin 是否已耗尽（EOF）——向导据此优雅中止，不再绕无效输入死循环 */
export function stdinExhausted(): boolean {
  return exhausted;
}

/**
 * 是否已有活跃的共享 readline 会话（由 askText/choose/confirm 惰性创建）。
 *
 * 生命周期契约：**谁开会话谁释放**。收尾方准备 `closePrompts()` 前，应先用本函数
 * 确认会话是自己开的（自己进入时为 false），否则不得关闭他人会话——closePrompts
 * 会整体重置共享队列与 EOF 状态，关掉别人的会话会吞掉其排队输入。
 *
 * @returns 有活跃会话返回 true
 */
export function promptsActive(): boolean {
  return rl !== undefined;
}

function getRl(): import('node:readline').Interface {
  if (!rl) {
    rl = createInterface({ input: process.stdin, output: process.stdout });
    rlOnLine = (line: string): void => {
      const waiter = lineWaiter;
      if (waiter) {
        lineWaiter = null;
        waiter(line);
      } else {
        lineQueue.push(line);
      }
    };
    rlOnClose = (): void => {
      // EOF：标记 closed/exhausted（后续 nextLine 立即 ''），并唤醒挂起的消费者——绝不静默悬挂
      closed = true;
      exhausted = true;
      const waiter = lineWaiter;
      if (waiter) {
        lineWaiter = null;
        waiter('');
      }
    };
    rl.on('line', rlOnLine);
    rl.on('close', rlOnClose);
  }
  // 幂等 resume：chooseByKeys 退出时显式 pause 过 stdin，恢复共享会话靠 createInterface
  // 自行 resume（Node 24 macOS 实证）——但平台/时序不保证。一旦 readline 活着而 stdin
  // 仍暂停，下一次 askText/逐键输入就会静默收不到任何数据（键入无反应、无占位回显）。
  // 这里每次取用共享会话时显式拉回流，成本为零。
  process.stdin.resume();
  return rl;
}

/** 取下一行（已关闭=EOF 立即 ''；队列优先；空队列挂 waiter） */
function nextLine(): Promise<string> {
  if (closed) {
    exhausted = true;
    return Promise.resolve('');
  }
  getRl();
  const queued = lineQueue.shift();
  if (queued !== undefined) return Promise.resolve(queued);
  return new Promise((resolve) => {
    lineWaiter = resolve;
  });
}

/**
 * 隐藏输入的占位回显（逐字符 '*'）——帧渲染纯逻辑（测试直驱 absorb 的写入序列）。
 *
 * 单一 stdin 消费者原则（评审 B4）：隐藏输入不另开 readline——第二接口会与
 * 共享队列同吃 stdin（key 进队列 + 双重回显）。行仍走 nextLine 队列。
 *
 * 拦截点是共享 rl 的 output 面（write 级），不是 _writeToOutput。PTY 实证
 * （Node 24）：键入回显逐字经 _writeToOutput，但退格/方向键/Ctrl-U 触发的整行
 * 重绘里，光标与擦除转义直接写 output，只有文本经 _writeToOutput（且带 rl 的
 * prompt，缺省 '> '）——只静音 _writeToOutput 会让退格把提示行清成「> …」残影。
 * 这里整帧自绘：普通键入逐字输出 '*'（粘贴即成串 '*'），编辑事件整帧重画
 * （提示 + '*'×当前长度），readline 的原始渲染一律吞掉。
 *
 * 换行帧：帧超过一行时（长 API Key 常见）重画要先上移到帧首行再清（\r 回不到
 * 上一行）。行数按显示宽度估算（CJK/全角=2 列），偏大无害（多清一空行）、
 * 终端中途缩放只影响美观。已知取舍：方向键移到行中再插字符时显示光标落在帧尾，
 * 行缓冲本身不受影响（Enter 语义正确）；含 ESC 与文本的合并写入整体丢弃、
 * 紧跟方向键后粘贴 '> ' 开头内容会被误判为重绘（帧自纠，无泄漏）；非 TTY（管道）
 * 下无回显流，行为与原先一致。
 */
export interface MaskedEcho {
  /** 吞掉 readline 的一条渲染写入，必要时向 write 输出占位帧 */
  absorb(chunk: string): void;
  /** 当前占位长度（= 行缓冲可见长度） */
  readonly length: number;
}

/** 显示宽度估算（CJK/全角=2 列；只用于换行帧行数，偏大无害） */
function displayWidth(s: string): number {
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

/**
 * 构造占位回显帧渲染器。
 *
 * @param promptText - 提示文本（整帧重画时保留可见）
 * @param write - 帧输出（写真实 stdout）
 * @param opts.columns - 终端列数取值（缺省 process.stdout.columns ?? 80）
 * @param opts.redrawPrefix - rl 整行重绘的行首前缀（rl prompt；缺省 '> '）
 * @returns 占位回显器
 */
export function createMaskedEcho(
  promptText: string,
  write: (s: string) => void,
  opts: { columns?: () => number; redrawPrefix?: string } = {},
): MaskedEcho {
  const redrawPrefix = opts.redrawPrefix ?? '> ';
  const columns = opts.columns ?? ((): number => process.stdout.columns ?? 80);
  const promptWidth = displayWidth(promptText);
  let len = 0;
  let rows = 1; // 上一帧占用行数（换行帧重画需先上移）
  let afterControl = false;
  const frameRows = (): number => Math.max(1, Math.ceil((promptWidth + len) / Math.max(1, columns())));
  return {
    absorb(chunk: string): void {
      if (chunk === '') return;
      if (chunk === '\r' || chunk === '\n' || chunk === '\r\n') return; // Enter：换行由 askText 显式输出（非 TTY 同样成立）
      if (chunk.includes('\x1b')) {
        afterControl = true; // 光标/擦除转义：帧自绘后不转发
        return;
      }
      if (afterControl && chunk.startsWith(redrawPrefix)) {
        // rl 整行重绘（文本带 rl prompt）：按行内容重算占位长度并整帧重画
        len = Array.from(chunk.slice(redrawPrefix.length)).length;
        afterControl = false;
        const up = rows > 1 ? `\x1b[${rows - 1}A` : '';
        write(`\r${up}\x1b[0J${promptText}${'*'.repeat(len)}`);
        rows = frameRows();
        return;
      }
      afterControl = false;
      len += Array.from(chunk).length;
      write('*'.repeat(Array.from(chunk).length));
      rows = frameRows();
    },
    get length(): number {
      return len;
    },
  };
}

let maskedIface: { output?: unknown } | undefined;
let maskedRealOutput: unknown;
let maskedEcho: MaskedEcho | undefined;

/**
 * 开/关共享 readline 的占位回显（隐藏输入用）。
 *
 * @param masked - true = 开启 '*' 占位回显并吞掉原始渲染；false = 恢复原样
 * @param promptText - 提示文本（整帧重画时保留可见）
 */
function setEchoMasked(masked: boolean, promptText: string): void {
  if (!masked) {
    // 只在确有挂起掩码时恢复；否则不得经 getRl() 顺手建出一个 readline（非交互路径的副作用）
    if (maskedIface) {
      maskedIface.output = maskedRealOutput;
      maskedIface = undefined;
      maskedRealOutput = undefined;
      maskedEcho = undefined;
    }
    return;
  }
  const iface = getRl() as unknown as { output?: unknown; getPrompt?: () => string };
  maskedIface = iface;
  maskedRealOutput = iface.output;
  const real = (iface.output ?? process.stdout) as { write: (s: string) => unknown };
  // 重绘前缀跟 rl 的实际 prompt 走（缺省 '> '；若日后给 createInterface 传 prompt 不会静默失配）
  const redrawPrefix = iface.getPrompt?.() || '> ';
  maskedEcho = createMaskedEcho(
    promptText,
    (s) => {
      real.write(s);
    },
    { redrawPrefix },
  );
  iface.output = new Proxy(real, {
    get(target, prop): unknown {
      if (prop === 'write')
        return (s: unknown): boolean => {
          maskedEcho?.absorb(String(s));
          return true;
        };
      const v = Reflect.get(target, prop);
      return typeof v === 'function' ? v.bind(target) : v;
    },
  });
}

/**
 * 关闭共享 readline（**会话开启方**结束时调用；勿关闭他人会话，见 `promptsActive`）。
 * 整体重置：会话、排队行、EOF 标志一并清掉。
 */
export function closePrompts(): void {
  setEchoMasked(false, ''); // 恢复 output 面（挂起的隐藏输入被 EOF 打断时不留代理）
  rl?.close();
  rl = undefined;
  lineQueue.length = 0;
  lineWaiter = null;
  closed = false;
  exhausted = false;
}

/**
 * 问一行文本
 *
 * @param question - 问题文案（含提示）
 * @param opts.default - 回车默认值（可空）
 * @param opts.hidden - 隐藏输入（密码/API Key 用）：内容不回显，逐字符以 '*' 占位
 *   （含粘贴反馈；非 TTY 管道下无回显流，明文读入但不回显）
 * @returns 用户输入（trim）；EOF 返回默认值 ?? ''
 */
export async function askText(
  question: string,
  opts: { default?: string; hidden?: boolean } = {},
): Promise<string> {
  const def = opts.default ?? '';
  const suffix = def ? ` [${def}]` : '';
  const promptText = `${question}${suffix}: `;

  if (opts.hidden) {
    // 隐藏输入：共享 rl 上 '*' 占位回显（单一 stdin 消费者，评审 B4）；非 TTY 管道下无回显流
    process.stdout.write(promptText);
    setEchoMasked(true, promptText);
    const answer = await nextLine();
    setEchoMasked(false, promptText);
    process.stdout.write('\n');
    return answer.trim() || def;
  }

  process.stdout.write(promptText);
  const answer = await nextLine();
  return answer.trim() || def;
}

// ── 键盘选择（TTY 逐键）与数字列表回退 ─────────────────────────

/** 选择框纯状态（reducer 消费键事件；测试直驱，与终端 I/O 无关） */
export interface SelectionState {
  /** 当前高亮下标（0 起）。默认恒为 0——默认选项统一停在第一项 */
  readonly cursor: number;
  /** 选项数（≥1） */
  readonly count: number;
  /** 终态：确认（带回选中下标）/ 回上一步 / 中止；null = 进行中 */
  readonly done:
    | null
    | { readonly kind: 'confirm'; readonly index: number }
    | { readonly kind: 'back' }
    | { readonly kind: 'abort' };
}

/** 选择初始态：光标停在第一项 */
export function initialSelection(count: number): SelectionState {
  return { cursor: 0, count, done: null };
}

/** keypress 事件中 key 的形状（node:readline emitKeypressEvents 派发） */
export interface SelectionKey {
  name?: string;
  ctrl?: boolean;
  meta?: boolean;
}

/**
 * 选择状态归约（纯函数）。语义：↑/↓ 环形移动，1-9 直跳（越界不动），回车确认
 * 当前项，b/Esc 回上一步，Ctrl+C 中止，Ctrl+D 按 EOF 语义确认当前项（驱动侧如实
 * 置 exhausted，向导随后优雅退出）；其余按键不动作；终态粘滞（不再变化）。
 *
 * @param state - 当前状态
 * @param key - 键事件（修饰键组合不落入字母/数字分支）
 * @returns 归约后状态
 */
export function applySelectionKey(state: SelectionState, key: SelectionKey): SelectionState {
  if (state.done) return state;
  const name = key.name ?? '';
  if (key.ctrl === true && name === 'c') return { ...state, done: { kind: 'abort' } };
  if (key.ctrl === true && name === 'd') return { ...state, done: { kind: 'confirm', index: state.cursor } };
  if (key.ctrl !== true && key.meta !== true) {
    if (name === 'up') return { ...state, cursor: (state.cursor - 1 + state.count) % state.count };
    if (name === 'down') return { ...state, cursor: (state.cursor + 1) % state.count };
    if (name === 'return' || name === 'enter') return { ...state, done: { kind: 'confirm', index: state.cursor } };
    if (name === 'escape' || name === 'b') return { ...state, done: { kind: 'back' } };
    if (/^[1-9]$/.test(name)) {
      const idx = Number(name) - 1;
      return idx < state.count ? { ...state, cursor: idx } : state;
    }
  }
  return state;
}

/** 选择框帧（纯逻辑；每行已截断到单终端行内，重画只需按行数上移） */
export interface SelectFrame {
  /** 帧行（不含样式） */
  lines: string[];
  /** 高亮行下标（光标行；完成态即标记行），-1 无 */
  highlight: number;
  /** 按键提示行下标（完成态无提示行），-1 无 */
  hintLine: number;
}

/**
 * 渲染选择框帧（纯逻辑，测试直驱）。完成态：光标行改为 ✔（确认）/ ↩（回上一步）
 * 标记，按键提示行消失。
 *
 * @param question - 问题文案（帧首行）
 * @param options - 选项（label + 可选注释）
 * @param state - 选择状态（光标与终态）
 * @param opts.hint - 按键提示行文案（缺省无提示行）
 * @param opts.columns - 终端列数（缺省 process.stdout.columns ?? 80）
 * @param opts.rows - 终端行数（给出时启用视口：列表高于终端只画光标所在窗口，
 *   否则整帧写满屏幕后 \x1b[NA 上移会被终端钳在顶行、光标/高亮被滚出可见区）
 * @returns 帧行与高亮/提示行下标
 *
 * 已知取舍：宽度按 displayWidth 估算（CJK/全角=2 列）；emoji/歧义宽字符（含 ❯✔↩…）
 * 在个别终端可能多占列——每行留 2 列余量吸收，极端情形仍以终端实际换行为准
 * （同 createMaskedEcho 的取舍家族）。
 */
export function renderSelectFrame(
  question: string,
  options: ReadonlyArray<{ label: string; hint?: string }>,
  state: SelectionState,
  opts: { hint?: string; columns?: number; rows?: number } = {},
): SelectFrame {
  // 留 2 列余量防行尾自动换行（换行会破坏「帧行数=重画上移行数」），并吸收宽/全角歧义字符的宽度漂移
  const width = Math.max(1, (opts.columns ?? process.stdout.columns ?? 80) - 2);
  const done = state.done;
  const marker = done?.kind === 'confirm' ? '✔' : done?.kind === 'back' ? '↩' : '❯';
  const total = options.length;

  // 视口：整帧必须 ≤ 终端行数-1（末行 '\n' 才不会引发电滚 → 提升基准不漂移）。
  // chrome = 问题 1 + 分隔空行 1 + 提示行（进行中且给了 hint 时 1）；窗口模式再加
  // 上下省略指示行各 1。保证窗口内光标恒在可见区。
  let start = 0;
  let end = total;
  let windowed = false;
  if (opts.rows !== undefined && opts.rows > 0) {
    const hintRows = !done && opts.hint !== undefined ? 1 : 0;
    const maxVisible = Math.max(1, opts.rows - 1 - 2 - hintRows - 2);
    if (total > maxVisible) {
      windowed = true;
      start = Math.min(Math.max(0, state.cursor - Math.floor(maxVisible / 2)), total - maxVisible);
      end = start + maxVisible;
    }
  }

  const lines: string[] = [truncateWidth(question, width), ''];
  if (windowed) lines.push(truncateWidth(start > 0 ? `  ↑ 还有 ${start} 项` : '', width));
  for (let i = start; i < end; i++) {
    const o = options[i]!;
    const head = i === state.cursor ? marker : ' ';
    const hint = o.hint ? ` — ${o.hint}` : '';
    lines.push(truncateWidth(`${head} ${i + 1}. ${o.label}${hint}`, width));
  }
  if (windowed) lines.push(truncateWidth(end < total ? `  ↓ 还有 ${total - end} 项` : '', width));
  let hintLine = -1;
  if (!done && opts.hint !== undefined) {
    hintLine = lines.length;
    lines.push(truncateWidth(`  ${opts.hint}`, width));
  }
  return { lines, highlight: state.cursor - start + (windowed ? 3 : 2), hintLine };
}

/** 按显示宽度截断（CJK/全角=2 列；实际截断必以 '…' 收尾，恰好放得下则原样返回） */
function truncateWidth(s: string, max: number): string {
  const chars: string[] = [];
  let w = 0;
  for (const ch of s) {
    const cw = displayWidth(ch);
    if (w + cw > max) {
      // 为 '…' 让位（必要时回退一个全角字符）
      while (chars.length > 0 && w + 1 > max) {
        const last = chars.pop() as string;
        w -= displayWidth(last);
      }
      return `${chars.join('')}…`;
    }
    chars.push(ch);
    w += cw;
  }
  return s;
}

/**
 * 暂挂共享 readline（逐键 UI 接管 stdin 前调用）：只摘**本模块**的 line/close 处理器
 * 再 close——**不置 EOF**（会话仍在继续）；行队列与 EOF 标志保留，rl 由 getRl() 惰性重建。
 * 不得用 removeAllListeners：那会连 readline 自己挂在 rl 上的 close 清理监听一起摘掉，
 * 其 input 面监听（data/keypress/end/error）不再回收、逐次暂挂逐次累积（实证 Node 24：
 * removeAllListeners 路线残留 4 个监听，精确摘除路线只剩 emitKeypressEvents 解码器）。
 */
function suspendRl(): void {
  if (!rl) return;
  if (rlOnLine) rl.off('line', rlOnLine);
  if (rlOnClose) rl.off('close', rlOnClose);
  rlOnLine = undefined;
  rlOnClose = undefined;
  rl.close();
  rl = undefined;
}

/**
 * 选一项。
 *
 * TTY（stdin/stdout 均为终端）走逐键键盘选择：↑/↓ 环形移动、1-9 直跳、回车确认、
 * b/Esc 回上一步、Ctrl+C 中止（恢复终端后重抛 SIGINT）；非 TTY（管道/CI）回退
 * 数字列表（行读取，粘贴/EOF 语义不变）。**默认项恒为第一项**：光标与回车默认
 * 都落在第一个选项（无 defaultId 语义）。
 *
 * @param question - 问题文案
 * @param options - 选项（id + 展示文案 + 可选注释）
 * @param opts.hint - 非 TTY 数字列表的提示行（缺省中文「选择 (1-N，回车=1，b=回上一步)」；
 *   语言未定的首步用它给双语 chrome）
 * @param opts.ttyHint - TTY 键盘选择的按键提示行（缺省中文按键说明）
 * @param opts.invalidHint - 非 TTY 非法输入提示（缺省中文；TTY 逐键无非法输入路径）
 * @returns 选中 id；输入 `b` 返回 '__back__'
 */
export async function choose(
  question: string,
  options: Array<{ id: string; label: string; hint?: string }>,
  opts: { hint?: string; ttyHint?: string; invalidHint?: string } = {},
): Promise<string> {
  if (options.length === 0) {
    throw new Error('choose_empty_options: 无候选选项——调用方必须给出至少一项');
  }
  // 与 daemon isInteractiveTerminal 同口径（daemon 子进程不得接管终端）：stdin/stdout 均 TTY
  // 且非 daemon 子进程才走逐键
  if (process.env.OCTOPI_DAEMON !== '1' && process.stdin.isTTY === true && process.stdout.isTTY === true) {
    return chooseByKeys(question, options, opts);
  }
  return chooseByLine(question, options, opts);
}

/** TTY 逐键选择：接管 stdin（暂挂共享 readline），退出必恢复终端态与会话 */
async function chooseByKeys(
  question: string,
  options: Array<{ id: string; label: string; hint?: string }>,
  opts: { ttyHint?: string },
): Promise<string> {
  const hint = opts.ttyHint ?? '↑/↓ 移动，1-9 直选，回车确认，b/Esc=回上一步';
  let state = initialSelection(options.length);
  let paintedRows = 0;
  let renderError: unknown;
  const hadSession = promptsActive();
  suspendRl(); // 单一 stdin 消费者：共享 readline 先退场（行队列/EOF 标志保留）
  // 逐键选择接管 stdin：清掉此前残留的行队列——probe 等待期间误按的回车等会以「行」形式
  // 排进队列（readline 空闲时收到换行即 push），若不清，紧接着的 askText 会被陈旧行瞬时
  // 喂饱（提示一闪而过、看起来像“打不了字”）。逐键模式本就不消费行队列，丢弃无副作用。
  lineQueue.length = 0;
  const paint = (): void => {
    // 逐帧读列/行数：终端 resize 后按新宽度重画（上移行数仍以实际写出的行数为准）
    const columns = process.stdout.columns ?? 80;
    const rows = process.stdout.rows ?? 24;
    const frame = renderSelectFrame(question, options, state, { hint, columns, rows });
    const body =
      frame.lines
        .map((l, i) => {
          if (i === frame.highlight) return `\x1b[7m${l}\x1b[0m`; // 光标行反色
          if (i === frame.hintLine) return `\x1b[2m${l}\x1b[0m`; // 提示行暗色
          return l;
        })
        .join('\n') + '\n';
    if (paintedRows > 0) process.stdout.write(`\x1b[${paintedRows}A\r\x1b[J`);
    process.stdout.write(body);
    paintedRows = frame.lines.length; // 帧行均已截断到单终端行内 → 行数即上移行数
  };
  let finished: SelectionState | undefined;
  try {
    process.stdin.setRawMode?.(true);
    emitKeypressEvents(process.stdin);
    // readline close 会显式 pause stdin（实证 Node 24），而 on('data') 不会自动 resume
    // 显式暂停的流——按键解码器必须靠显式 resume 才拿得到数据（否则逐键 UI 静默挂死）
    process.stdin.resume();
    paint();
    finished = await new Promise<SelectionState>((resolve) => {
      let settled = false;
      function detach(): void {
        process.stdin.off('keypress', onKey);
        process.stdin.off('end', onEnd);
        process.stdin.off('close', onEnd);
        process.stdin.off('error', onError);
      }
      function settle(s: SelectionState): void {
        if (settled) return;
        settled = true;
        detach();
        resolve(s);
      }
      function onKey(_str: string, key?: SelectionKey): void {
        // Ctrl+D = EOF 语义：与行模式「stdin 读尽返回默认」一致——如实置 exhausted，
        // 向导后续步骤按 stdinExhausted 优雅退出（exit save:false，不落盘），绝不能
        // 让 EOF 冒充显式确认一路推进到落盘/起服务
        if (key?.ctrl === true && key?.name === 'd') exhausted = true;
        const next = applySelectionKey(state, key ?? {});
        const moved = next.cursor !== state.cursor;
        state = next;
        if (next.done) {
          settle(next);
          return;
        }
        if (moved) {
          try {
            paint();
          } catch (err) {
            // 渲染失败（stdout 异常）已无法继续选择：记下错误按中止收场，出口统一还原后 rethrow
            renderError = err;
            settle({ ...state, done: { kind: 'abort' } });
          }
        }
      }
      function onEnd(): void {
        // stdin 断流 = EOF 语义（后续向导按 stdinExhausted 优雅中止，不落盘）
        exhausted = true;
        state = { ...state, done: { kind: 'confirm', index: state.cursor } };
        settle(state);
      }
      function onError(): void {
        // stdin 'error' 若无监听会裸崩（终端留在 raw mode）——按 EOF 语义收场；错误详情
        // 在选择框里无处展示，向导随后按 stdinExhausted 退出（不落盘），故吞掉对象本身
        exhausted = true;
        state = { ...state, done: { kind: 'confirm', index: state.cursor } };
        settle(state);
      }
      process.stdin.on('keypress', onKey);
      process.stdin.on('end', onEnd);
      process.stdin.on('close', onEnd);
      process.stdin.on('error', onError);
    });
  } finally {
    // 所有出口（确认/回上一步/中止/EOF/异常）都必须还原终端态
    process.stdin.setRawMode?.(false);
    // 无消费者时把 stdin 收回暂停态（与 closePrompts 后一致）：其间按键不被吞、事件循环不被吊住；
    // 恢复共享会话时 createInterface 会自行 resume（实证 Node 24）
    process.stdin.pause();
  }
  if (!finished) throw new Error('choose_unreachable: 选择会话无终态'); // 不可达：try 正常结束必已赋值
  const done = finished.done;
  if (done?.kind === 'abort' && renderError === undefined) {
    // abort（Ctrl+C）：**不**恢复共享会话——createInterface 会重新 setRawMode(true)，而进程
    // 即将死于 SIGINT，恢复会把用户终端丢在 raw mode（无回显）
    process.stdout.write('\n');
    process.kill(process.pid, 'SIGINT');
    // SIGINT 被外层捕获而未终止时按「回上一步」重问，不谎报选择
    return '__back__';
  }
  if (hadSession) getRl(); // 会话仍归开启方：恢复共享 readline（promptsActive 契约）
  if (renderError !== undefined) throw renderError; // fail loud：终端态/会话已还原
  paint(); // 完成帧（✔/↩ 标记，提示行消失）
  if (done?.kind === 'back') return '__back__';
  if (done?.kind === 'confirm') {
    const picked = options[done.index];
    if (!picked) throw new Error(`choose_index_out_of_range: ${done.index}`);
    return picked.id;
  }
  throw new Error(`choose_unreachable_done: ${JSON.stringify(done)}`);
}

/** 非 TTY 数字列表（行读取；粘贴/EOF 语义与既有 e2e 契约不变） */
async function chooseByLine(
  question: string,
  options: Array<{ id: string; label: string; hint?: string }>,
  opts: { hint?: string; invalidHint?: string },
): Promise<string> {
  process.stdout.write(`\n${question}\n`);
  options.forEach((o, i) => {
    const marker = i === 0 ? ' *' : '  ';
    const hint = o.hint ? ` — ${o.hint}` : '';
    process.stdout.write(`${marker} ${i + 1}. ${o.label}${hint}\n`);
  });
  for (;;) {
    // 默认项恒为第一项（回车=1）
    const raw = await askText(opts.hint ?? `选择 (1-${options.length}，回车=1，b=回上一步)`, { default: '1' });
    if (raw === 'b') return '__back__';
    const n = Number(raw);
    if (Number.isInteger(n) && n >= 1 && n <= options.length) {
      const picked = options[n - 1];
      if (picked) return picked.id;
    }
    const byId = options.find((o) => o.id === raw);
    if (byId) return byId.id;
    process.stdout.write(`${opts.invalidHint ?? `请输入 1-${options.length} 之间的数字`}\n`);
  }
}

/**
 * 是/否确认
 *
 * @param question - 问题文案
 * @param opts.defaultYes - 回车默认（缺省 yes）
 * @returns 是否确认
 */
export async function confirm(question: string, opts: { defaultYes?: boolean } = {}): Promise<boolean> {
  const def = opts.defaultYes !== false;
  const raw = await askText(`${question} (y/n)`, { default: def ? 'y' : 'n' });
  return /^y(es)?$/i.test(raw);
}
