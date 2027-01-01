/**
 * CLI 守护进程管理
 */

import { resolve, dirname, join } from 'node:path';
import { spawn } from 'node:child_process';
import {
  readFileSync,
  writeFileSync,
  unlinkSync,
  existsSync,
  mkdirSync,
  openSync,
  closeSync,
  writeSync,
} from 'node:fs';
import type { CliArgs } from './args.js';
import { installCrashForensics } from './crash-forensics.js';
import { getOctopiHome, isInitialized, initOctopi, formatInitReport, seedBuiltinSkills } from '../init.js';
import { readConsoleAccessKey } from '@octopi-agent/engine/config-admin/console-access-key.js';
import { sharedSkillsDir } from '@octopi-agent/engine/paths.js';
import { setupWizardUrl, readSetupToken } from './helpers.js';
import { loadConfig, toGatewayConfig, resolveConfigFilePath } from '../config.js';
import { resolveListenConfig } from './listen-config.js';
import { ChannelStore } from '@octopi-agent/engine/harness/activation/channels/store.js';
import { readHttpChannelEntry } from '@octopi-agent/engine/config-admin/channel-http.js';
import { assembleGlobalTools } from '@octopi-agent/engine/integration/tools/assemble.js';
import { createArchiveHistorySource } from '@octopi-agent/engine/integration/storage/archives/history-source.js';
import {
  createProviderFromConfig,
  createWireDumpSinkFromConfig,
  isPluginProviderUnavailable,
} from '@octopi-agent/engine/config.js';
import { createWsIdentityHooks, agentTenantReader } from '../ws-identity-hooks.js';
import type {
  WireDumpConfig,
  WireDumpSink,
} from '@octopi-agent/engine/integration/providers/wire-dump.js';
import { startLoopWatchdog } from '@octopi-agent/engine/integration/observability/loop-watchdog.js';
import { Gateway } from '@octopi-agent/gateway/gateway/gateway.js';
import { webuiStartCommand, webuiStopCommand } from './webui.js';
import { writePrivilegedAckDeclaration } from './privileged-ack.js';
import { confirm, closePrompts, promptsActive } from './wizard/prompt.js';
import {
  delay,
  describeKillRecovery,
  findPidOnPort,
  getProcessName,
  isProcessAlive,
  killProcess,
  killProcessOnPort,
} from './process-utils.js';

// Re-export for existing importers (commands.ts / helpers.ts)
export { findPidOnPort, isProcessAlive, killProcessOnPort };

interface DaemonPidFile {
  pid: number;
  config: string;
  port?: number;
  startedAt: string;
}

export function getPidPath(): string {
  return join(getOctopiHome(), 'gateway.pid');
}

/** 缺省配置路径（模块级封装：`startGatewayBlocking` 内有同名 `await import` 遮蔽，函数内直接引用会 TDZ） */
function defaultConfigPath(): string {
  return join(getOctopiHome(), 'octopi.json');
}

export function readPidFile(): DaemonPidFile | null {
  const pidPath = getPidPath();
  if (!existsSync(pidPath)) return null;
  try {
    return JSON.parse(readFileSync(pidPath, 'utf-8')) as DaemonPidFile;
  } catch {
    return null;
  }
}

export function writePidFile(data: DaemonPidFile): void {
  const pidPath = getPidPath();
  mkdirSync(dirname(pidPath), { recursive: true });
  writeFileSync(pidPath, JSON.stringify(data, null, 2));
}

export function removePidFile(): void {
  const pidPath = getPidPath();
  if (existsSync(pidPath)) {
    try { unlinkSync(pidPath); } catch { /* ignore */ }
  }
}

/** 从配置解析 Gateway 监听端口（与 listen-config.ts 同一优先级：CLI > gateway > channels > 18180） */
export function resolveListenPort(
  args: Pick<CliArgs, 'port' | 'config'>,
  configPath?: string,
): number {
  if (args.port) return args.port;
  const path = configPath ?? args.config;
  // http 渠道端口来源 = channels/ 真源（读取单源 readHttpChannelEntry；octopi.json channels[] 已退役不读）
  // 独立于 config 文件存在性：config 不可读时仍按 store 的 http 段解析
  const httpChannel = readHttpChannelEntry(getOctopiHome()).entry;
  try {
    const config = loadConfig(path);
    const gatewayOverride = (config as { gateway?: { port?: number } }).gateway;
    return resolveListenConfig({ gateway: gatewayOverride, http: httpChannel }).port;
  } catch { /* fall through */ }
  return resolveListenConfig({ http: httpChannel }).port;
}

/**
 * 解析当前 Gateway 的真实 PID
 *
 * 优先端口占用者（最可靠）；其次 pid 文件且进程存活。
 * Windows 上 fork 返回的 pid 与子进程 process.pid 可能不一致，
 * 不能只信 serve start 写下的 pid。
 */
export function resolveGatewayPid(args: Pick<CliArgs, 'port' | 'config'>, configPath?: string): {
  pid: number | null;
  port: number;
  source: 'port' | 'pidfile' | 'none';
} {
  const port = resolveListenPort(args, configPath);
  const portPid = findPidOnPort(port);
  if (portPid && portPid !== process.pid) {
    return { pid: portPid, port, source: 'port' };
  }
  const pidFile = readPidFile();
  if (pidFile && isProcessAlive(pidFile.pid) && pidFile.pid !== process.pid) {
    return { pid: pidFile.pid, port: pidFile.port ?? port, source: 'pidfile' };
  }
  return { pid: null, port, source: 'none' };
}

/** 端口占用者三态：空闲 / 自己的 Gateway / 其他进程 / 无法识别 */
export type PortOccupantState = 'free' | 'own-gateway' | 'foreign' | 'unknown';

export interface PortOccupant {
  state: PortOccupantState;
  port: number;
  /** 端口监听进程 PID（探测不到时为 null） */
  pid: number | null;
  /** foreign 时尽力获取的进程名（如 node.exe） */
  processName?: string;
  /** own-gateway：进程存活但 health 尚未响应（启动中 / 卡住） */
  healthy: boolean;
  /** own-gateway：来自 pid 文件 */
  startedAt?: string;
  config?: string;
}

type HealthProbe = 'octopi' | 'other' | 'none';

/**
 * 探测端口上的 HTTP 服务是否为 Octopi Gateway
 *
 * - `octopi`：`/health` 返回 200 且 body 形如 `{status:"ok"}`
 * - `other`：有 HTTP 响应但不是 octopi health 形状（被别的服务占用）
 * - `none`：无响应（端口空闲 / 非 HTTP 服务 / 连接被拒）
 */
async function probeGatewayHealth(port: number): Promise<HealthProbe> {
  try {
    const res = await fetch(`http://127.0.0.1:${port}/health`, {
      signal: AbortSignal.timeout(800),
    });
    if (!res.ok) return 'other';
    const body: unknown = await res.json().catch(() => null);
    if (
      typeof body === 'object' &&
      body !== null &&
      (body as { status?: unknown }).status === 'ok'
    ) {
      return 'octopi';
    }
    return 'other';
  } catch {
    return 'none';
  }
}

/**
 * 识别端口占用者，供 `serve start` 决策：
 *
 * 1. health 是 octopi → 自己的 Gateway（幂等，不是错误）
 * 2. 监听者 pid 与 pid 文件一致 → 自己的 Gateway（health 未响应 = 启动中/卡住）
 * 3. 监听者是其他进程 → foreign（错误：给出占用者身份 + 出路）
 * 4. 无监听者但 pid 文件进程存活且端口一致 → 自己的 Gateway（启动窗口期，防双开）
 * 5. 有 HTTP 响应但拿不到 pid → unknown（警告后继续，失败由子进程日志上浮）
 * 6. 其余 → free
 *
 * @param port 待检查的监听端口
 */
export async function identifyPortOccupant(port: number): Promise<PortOccupant> {
  const probe = await probeGatewayHealth(port);
  const pid = findPidOnPort(port);
  const pidFile = readPidFile();
  const base = { port, healthy: probe === 'octopi' };

  if (probe === 'octopi') {
    return {
      ...base,
      state: 'own-gateway',
      pid,
      startedAt: pidFile?.startedAt,
      config: pidFile?.config,
    };
  }

  if (pid !== null) {
    if (pidFile && pidFile.pid === pid && isProcessAlive(pidFile.pid)) {
      return {
        ...base,
        state: 'own-gateway',
        pid,
        startedAt: pidFile.startedAt,
        config: pidFile.config,
      };
    }
    return {
      ...base,
      state: 'foreign',
      pid,
      processName: (await getProcessName(pid)) ?? undefined,
    };
  }

  if (pidFile && isProcessAlive(pidFile.pid) && (pidFile.port ?? port) === port) {
    return {
      ...base,
      state: 'own-gateway',
      pid: pidFile.pid,
      startedAt: pidFile.startedAt,
      config: pidFile.config,
    };
  }

  if (probe === 'other') {
    return { ...base, state: 'unknown', pid: null };
  }

  return { ...base, state: 'free', pid: null };
}

/** serve start 等待子进程就绪的超时 */
const STARTUP_TIMEOUT_MS = 20_000;

/**
 * 等待子进程的 Gateway 就绪
 *
 * 就绪判定（任一满足）：
 * 1. 端口持有者 === child.pid（直连 spawn，pid 可信）
 * 2. `/health` 返回 octopi 形状（端口表探测失效时兜底；pid 取端口探测值或 child.pid）
 *
 * 端口被外来者占据时不视为就绪——等子进程退出（race 由上层捕获）或超时，
 * 由 diagnoseStartupFailure 给出结论，避免把外来实例误判为成功。
 *
 * @param port 监听端口
 * @param childPid spawn 返回的子进程 pid
 * @param timeoutMs 最长等待时间
 * @returns 就绪实例 pid；超时返回 null
 */
async function waitGatewayReady(
  port: number,
  childPid: number,
  timeoutMs = STARTUP_TIMEOUT_MS,
): Promise<number | null> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    const portPid = findPidOnPort(port);
    if (portPid === childPid) return childPid;
    if ((await probeGatewayHealth(port)) === 'octopi') {
      return portPid ?? childPid;
    }
    await delay(300);
  }
  return null;
}

/** Gateway 守护进程日志路径（`OCTOPI_HOME/logs/gateway.log`） */
export function getGatewayLogPath(): string {
  return join(getOctopiHome(), 'logs', 'gateway.log');
}

/** 读取日志尾部若干非空行 */
export function readLogTail(logPath: string, maxLines = 20): string[] {
  try {
    const lines = readFileSync(logPath, 'utf-8').split(/\r?\n/);
    return lines.filter((l) => l.trim().length > 0).slice(-maxLines);
  } catch {
    // fork 前失败 / 日志未创建 / 无读权限：降级为“空日志”，诊断走通用提示
    return [];
  }
}

/**
 * 读取本次 `serve start` 标记之后的 `[Knowledge]` 行。
 *
 * gateway.log 是追加写入，不能只看 tail——上一次运行的 `[Knowledge]` 会混进来。
 *
 * @param logPath Gateway 日志路径
 * @param startMarker 本次启动写入的 `--- octopi serve start ... ---` 行
 * @returns 标记之后的 `[Knowledge]` 行（按时间顺序）
 */
export function readKnowledgeLinesSince(logPath: string, startMarker: string): string[] {
  try {
    const text = readFileSync(logPath, 'utf-8');
    const idx = text.lastIndexOf(startMarker);
    const slice = idx >= 0 ? text.slice(idx + startMarker.length) : text;
    return slice
      .split(/\r?\n/)
      .filter((l) => l.includes('[Knowledge]') && l.trim().length > 0);
  } catch {
    return [];
  }
}

/** Knowledge 启动终态：ready / disabled / failed / degraded / remote 均会落日志 */
const KNOWLEDGE_TERMINAL_RE = /state=ready|disabled \(|failed|degraded|remote client/;

/** 启动收敛自举的 run 实例行。行格式由 gateway.ts 自举段 console.log 固定（两处互指，改格式须同步） */
const RUN_INSTANCE_RE = /\[Gateway\] run instance "([^"]+)" ready: pid=(\d+) port=(\d+)/;

/**
 * 读本次启动的 run serve 实例行（启动收敛：replicasPerVersion 个自举副本）。
 *
 * @param logPath Gateway 日志路径
 * @param startMarker 本次启动写入的 `--- octopi serve start ... ---` 行
 * @returns 实例摘要（instanceId / pid / port），按启动顺序
 */
export function readRunInstanceLines(
  logPath: string,
  startMarker: string,
): Array<{ instanceId: string; pid: string; port: string }> {
  try {
    const text = readFileSync(logPath, 'utf-8');
    const idx = text.lastIndexOf(startMarker);
    // marker 缺失 = 本次启动日志不可辨识：返回空（回退扫全文会把上一次启动的实例打印出来）
    if (idx < 0) return [];
    const slice = text.slice(idx + startMarker.length);
    const out: Array<{ instanceId: string; pid: string; port: string }> = [];
    for (const line of slice.split(/\r?\n/)) {
      const m = RUN_INSTANCE_RE.exec(line);
      if (m) out.push({ instanceId: m[1]!, pid: m[2]!, port: m[3]! });
    }
    return out;
  } catch {
    return [];
  }
}

/**
 * 等待本次启动的 `[Knowledge]` 终态行。
 *
 * Knowledge 在 HTTP 端口绑定后仍可能未写完日志（启动竞态），故短轮询而非只读一次。
 *
 * @param logPath Gateway 日志路径
 * @param startMarker 本次启动标记
 * @param timeoutMs 最长等待毫秒（默认 5s）
 * @returns 已观察到的 `[Knowledge]` 行；超时则返回目前收集到的（可能为空）
 */
export async function waitForKnowledgeLines(
  logPath: string,
  startMarker: string,
  timeoutMs = 5_000,
): Promise<string[]> {
  const deadline = Date.now() + timeoutMs;
  for (;;) {
    const lines = readKnowledgeLinesSince(logPath, startMarker);
    if (lines.some((l) => KNOWLEDGE_TERMINAL_RE.test(l))) {
      return lines;
    }
    if (Date.now() >= deadline) {
      return lines;
    }
    await delay(200);
  }
}

/**
 * 把子进程日志尾部翻译成用户可执行的结论（原因 + 出路 + 证据位置）
 *
 * @param opts.logTail 日志尾部行（readLogTail 结果）
 * @param opts.port Gateway 监听端口
 * @param opts.configPath 本次使用的配置路径
 * @param opts.logPath 完整日志路径
 * @returns 逐行输出的诊断文本
 */
export function diagnoseStartupFailure(opts: {
  logTail: string[];
  port: number;
  configPath?: string;
  logPath: string;
}): string[] {
  const { logTail, port, configPath, logPath } = opts;
  const tail = logTail.join('\n');
  const lines: string[] = [];

  if (/EADDRINUSE/i.test(tail)) {
    lines.push(`Port ${port} was taken by another process after the preflight check (EADDRINUSE).`);
    lines.push(`   Re-run 'octopi serve start', or start on another port with --port <other>.`);
  } else if (/\bEACCES\b|\bEPERM\b/i.test(tail)) {
    lines.push(`Not allowed to bind port ${port} (EACCES) — ports below 1024 may require elevated privileges.`);
  } else if (/Cannot find module|ERR_MODULE_NOT_FOUND/i.test(tail)) {
    lines.push('A required module failed to load — the installation may be incomplete or out of sync.');
    lines.push('   Reinstall: npm install (project) or npm install -g octopi-agent (global).');
  } else if (/Config file not found/i.test(tail)) {
    lines.push(`Config file not found (searched cwd and ${configPath ?? join(getOctopiHome(), 'octopi.json')}).`);
    lines.push("   Run 'octopi init' to create one, or pass -c <path>.");
  } else if (/Config validation failed/i.test(tail)) {
    lines.push(`Configuration is invalid: ${configPath ?? join(getOctopiHome(), 'octopi.json')}`);
    lines.push('   Fix the field reported in the log, then re-run.');
  } else if (logTail.length > 0) {
    lines.push('Last lines from the Gateway log:');
    for (const line of logTail) lines.push(`   ${line}`);
  } else {
    lines.push('The Gateway log is empty — the child process produced no output.');
  }

  lines.push(`Full log: ${logPath}`);
  lines.push(`Foreground debug: octopi serve fg${configPath ? ` -c ${configPath}` : ''}`);
  return lines;
}

/** privileged 声明闸门拒绝的机器可读标记（子进程写日志，serve start 父进程据此换独立提示呈现） */
const PRIVILEGED_DECLARATION_RE = /privileged_declaration_required \(([^)]+)\)/;

/**
 * 识别本次启动中 privileged 声明闸门的拒绝。
 *
 * gateway.log 是追加写入：只认 startMarker 之后切片里的标记，
 * 否则上一次运行的同类拒绝会误触发本次启动的独立提示；
 * 本次标记缺失（日志被轮转/替换）时无法界定归属，返回 null 走通用诊断。
 *
 * @param logPath Gateway 日志路径
 * @param startMarker 本次 `serve start` 写下的 `--- octopi serve start ... ---` 行
 * @returns 命中时返回 scope（elevated 启动闸门恒为 `<top>`；解析器保持 scope 无关），未命中/日志不可读返回 null
 */
export function detectPrivilegedDeclarationFailure(logPath: string, startMarker: string): string | null {
  try {
    const text = readFileSync(logPath, 'utf-8');
    const idx = text.lastIndexOf(startMarker);
    if (idx < 0) return null;
    return PRIVILEGED_DECLARATION_RE.exec(text.slice(idx + startMarker.length))?.[1] ?? null;
  } catch {
    // 日志缺失/不可读：无法识别，调用方走通用「崩溃 + 日志尾巴」呈现（呈现降级，不是安全绕过）
    return null;
  }
}

/**
 * elevated 启动声明的取值面：部署级知情声明（§8.1），只读顶层 `effectPolicy.privilegedAck`。
 *
 * agent 块内的 privilegedAck 是该块自己的 jail=none / escalation=full 范围级表态
 * （schema refine 与 resolveEffectiveEffectPolicy 按块执法），**永不**参与 elevated
 * 启动闸门——agent ack 满足不了部署声明。独立成纯函数供测试钉住这两个方向。
 *
 * @param config 顶层配置（只读 `effectPolicy.privilegedAck`）
 * @returns 恒为 `<top>` scope 及其声明值（未声明时 `ack` 为 undefined）
 */
export function resolveElevatedDeclarationScope(config: {
  effectPolicy?: { privilegedAck?: string };
}): { name: '<top>'; ack?: string } {
  return { name: '<top>', ack: config.effectPolicy?.privilegedAck };
}

/**
 * privileged 声明闸门拒绝的独立双语提示（不套「gateway 崩溃 + 日志尾巴」框架）。
 *
 * elevated 启动声明只认顶层（§8.1 部署级知情声明），修复指引恒指顶层 effectPolicy；
 * agent 块内的 privilegedAck 只服务该块自己的 jail=none / escalation=full 范围级表态，
 * 不参与 elevated 启动声明。scope 仅忠实回显断言来源供日志定位。
 *
 * 示例 JSON 刻意不含注释：octopi.json 是严格 JSON，用户原样粘贴必须合法。
 *
 * @param opts.scope 断言来源（elevated 启动闸门恒为 `<top>`）
 * @param opts.configPath 实际加载的配置文件路径（指给用户修改的位置）
 * @param opts.restartCommand 可复述给用户的重启动命令；缺省用中性的「重启 Octopi」
 *   （同一提示会被 `serve fg` 直跑路径复用，写死 `serve start` 会指错命令）
 * @returns 逐行提示文本；首行含机器可读标记 `privileged_declaration_required (<scope>)`
 */
export function renderPrivilegedDeclarationNotice(opts: {
  scope: string;
  configPath: string;
  restartCommand?: string;
}): string[] {
  const { scope, configPath } = opts;
  const zhRestart = opts.restartCommand
    ? `保存后重新运行 '${opts.restartCommand}'。`
    : '保存后重新启动 Octopi。';
  const enRestart = opts.restartCommand
    ? `Save the file, then re-run '${opts.restartCommand}'.`
    : 'Save the file, then restart Octopi.';
  return [
    `⛔ privileged_declaration_required (${scope}) — 高权限启动已被拒绝 / elevated startup refused`,
    '',
    '【中文】',
    '你正在以系统管理员（root/admin）权限启动 Octopi，这将使 Octopi 具备系统级权限。',
    'Octopi 拒绝在没有显式声明的情况下以高权限运行（不允许静默的特权部署）。',
    '',
    '如果你确定要以管理员身份启动，请在配置文件：',
    `    ${configPath}`,
    '在其中的顶层 effectPolicy 中加入 privilegedAck 字段（任意非空字符串，是「我明确知道这是特权部署」的申明）。',
    '例如（已有的其他 effectPolicy 字段照旧保留；配置文件是严格 JSON，不要写注释）：',
    '',
    '    "effectPolicy": {',
    '      "privilegedAck": "windows-admin-by-design"',
    '    }',
    '',
    `${zhRestart}如果不想以管理员权限运行，请改用普通用户权限的终端启动。`,
    '',
    '[EN]',
    'You are starting Octopi with elevated (root/admin) privileges, which grants it system-level access.',
    'Octopi refuses to run elevated without an explicit declaration — no silent privileged deployments.',
    '',
    'If you intend to run as administrator, add a privilegedAck field (any non-empty string — an explicit',
    'acknowledgement that this is a privileged deployment) to your config file:',
    `    ${configPath}`,
    'Apply it at the top-level effectPolicy. Example (keep your other effectPolicy fields; the config file is strict JSON — no comments):',
    '',
    '    "effectPolicy": {',
    '      "privilegedAck": "windows-admin-by-design"',
    '    }',
    '',
    `${enRestart} To run unprivileged, use a normal (non-admin) terminal.`,
  ];
}

/**
 * privileged 声明闸门拒绝后的交互确认提示（双语；「确认 = 自动写入声明 + 重启」的 UX 面）。
 *
 * 与 renderPrivilegedDeclarationNotice（手改指引）互补：TTY 可交互时先问一次，
 * 确认即自动落盘顶层声明并重启；拒绝 / 非交互则回落手改指引。
 *
 * @param opts.configPath 实际加载的配置文件路径（明示自动写入会落到哪里）
 * @returns 逐行提示文本（末行是确认问题）
 */
export function renderPrivilegedDeclarationPrompt(opts: { configPath: string }): string[] {
  return [
    '【中文】',
    '你正在以系统管理员（root/admin）权限启动 Octopi，这将使 Octopi 具备系统级权限。',
    '如果不想以管理员权限运行，请改用普通用户权限的终端启动。',
    '确认后，Octopi 会自动在下面配置文件的顶层 effectPolicy 写入 privilegedAck（记录本次确认），然后重新启动：',
    `    ${opts.configPath}`,
    '该声明会保留在配置文件中（此后高权限启动不再询问）；想恢复询问，手动删除 privilegedAck 字段即可。',
    '请问你是否确定使用系统管理员（root/admin）权限启动 Octopi？（直接回车即确认并启动（默认 y）；选 n 则取消）',
    '',
    '[EN]',
    'You are starting Octopi with elevated (root/admin) privileges, which grants it system-level access.',
    'To run unprivileged, use a normal (non-admin) terminal.',
    'If you confirm, Octopi records the acknowledgement as top-level effectPolicy.privilegedAck in the config file below, then restarts:',
    `    ${opts.configPath}`,
    'The declaration stays in your config file (future elevated starts proceed without asking); delete the privilegedAck field to bring the question back.',
    'Are you sure you want to start Octopi with system administrator (root/admin) privileges? (Enter confirms and starts — default y; answer n to cancel.)',
  ];
}

/**
 * 确认通过后的双语回执（回显实际写入的声明值，用户可核对）。
 *
 * @param ack 实际写入顶层 effectPolicy.privilegedAck 的声明值
 * @returns 逐行回执文本
 */
export function renderPrivilegedDeclarationAccepted(ack: string): string[] {
  return [
    `✅ 已写入顶层 effectPolicy.privilegedAck = "${ack}"（用户在 CLI 确认的特权声明），正在重新启动 Octopi…`,
    `✅ Top-level effectPolicy.privilegedAck = "${ack}" recorded (user confirmed the privileged deployment in the CLI); restarting Octopi…`,
  ];
}

/**
 * 用户拒绝后的双语收尾：取消启动 + 普通权限终端的出路。
 *
 * @returns 逐行收尾文本
 */
export function renderPrivilegedDeclarationDeclined(): string[] {
  return [
    '已取消启动。如果不想以管理员权限运行，请改用普通用户权限的终端启动 Octopi。',
    'Startup cancelled. To run unprivileged, start Octopi from a normal (non-admin) terminal.',
  ];
}

/** privileged 声明闸门拒绝的交互处置结果 */
export type PrivilegedDeclarationResolution =
  | { action: 'confirmed'; ack: string }
  | { action: 'declined' }
  | { action: 'manual'; reason: 'non-interactive' | 'scope' }
  | { action: 'manual'; reason: 'ack-write-failed'; error: string };

/**
 * privileged 声明闸门拒绝的交互处置：可交互时问一次「是否确认特权启动」，
 * 确认即自动写入顶层声明（复用 init 的落盘逻辑，写前全量校验 fail-loud）；
 * 拒绝 / 不可交互 / 非 `<top>` scope / 写入失败都如实转「手改指引」——不静默吞任何分支。
 *
 * 自动写入只定义在 `<top>`（部署级声明）；解析保持 scope 无关，其他 scope 转 manual。
 *
 * @param opts.scope 断言来源（elevated 启动闸门恒为 `<top>`）
 * @param opts.configPath 实际加载的配置文件路径（写入目标）
 * @param opts.interactive stdin 是否可交互（TTY 且非 daemon 子进程）
 * @param opts.confirmFn 确认原语（测试注入）；缺省用 CLI confirm 且默认答 y——
 *   2026-12-26 拍板「高权限场景同样默认答 y」（与 init 向导链统一）：回车 = 确认并
 *   启动，privilegedAck 仍显式落盘留痕；不接受须显式选 n
 * @param opts.writeAckFn 声明写入（测试注入）；缺省 writePrivilegedAckDeclaration
 * @returns 处置结果；`manual` 带原因，调用方回落 renderPrivilegedDeclarationNotice 并 fail-loud
 */
export async function resolvePrivilegedDeclarationRefusal(opts: {
  scope: string;
  configPath: string;
  interactive: boolean;
  confirmFn?: (question: string) => Promise<boolean>;
  writeAckFn?: (configPath: string, ack: string) => void | Promise<void>;
}): Promise<PrivilegedDeclarationResolution> {
  const { scope, configPath, interactive } = opts;
  if (scope !== '<top>') return { action: 'manual', reason: 'scope' };
  if (!interactive) return { action: 'manual', reason: 'non-interactive' };

  for (const line of renderPrivilegedDeclarationPrompt({ configPath })) console.log(line);
  const confirmFn =
    opts.confirmFn ??
    (async (question: string): Promise<boolean> => {
      // 会话生命周期（prompt.ts 契约）：谁开会话谁释放——进入前已有共享会话（如向导）
      // 时不代其关闭（closePrompts 整体重置共享队列/EOF 状态，会吞掉对方排队输入）
      const ownsPrompts = !promptsActive();
      try {
        return await confirm(question, { defaultYes: true });
      } finally {
        if (ownsPrompts) closePrompts();
      }
    });
  const accepted = await confirmFn('确认 / Confirm');
  if (!accepted) return { action: 'declined' };

  const ts = new Date().toISOString().replace(/\.\d+Z$/, 'Z');
  const ack = `user-confirmed-at-cli-${ts}`;
  try {
    await (opts.writeAckFn ?? writePrivilegedAckDeclaration)(configPath, ack);
  } catch (err) {
    // 写入 fail-loud 转手改指引：绝不把「没写成」伪装成「已确认」
    return { action: 'manual', reason: 'ack-write-failed', error: err instanceof Error ? err.message : String(err) };
  }
  return { action: 'confirmed', ack };
}

/**
 * 「自动写入 + 重启后仍被拒」的双语定向排障指引（m2 口径：不再引导用户加一遍已写过的字段）。
 *
 * @returns 逐行指引文本
 */
export function renderPrivilegedDeclarationRetryExhausted(): string[] {
  return [
    '❌ 已写入 privilegedAck 后启动仍被拒绝 / startup is still refused after recording privilegedAck.',
    '【中文】自动修复没有生效，且再确认也只会重写同一声明，故不再询问。可能原因：',
    '  - 写入的配置文件与本次启动加载的不是同一份（检查启动命令的 -c 参数指向）',
    '  - 配置随后被其他程序改回或覆盖',
    '  - 拒绝另有原因（见日志）',
    '请核对实际加载的配置含顶层 "effectPolicy": { "privilegedAck": "…" } 后重新启动；',
    '或改用普通用户权限的终端启动 Octopi。',
    '[EN] The automatic fix did not take effect, and re-confirming would only rewrite the same declaration — not asking again. Possible causes:',
    '  - the written config file is not the one this start loaded (check the -c argument)',
    '  - the config was reverted or overwritten by another program afterwards',
    '  - the refusal has another cause (see the log)',
    'Verify the actually-loaded config carries top-level "effectPolicy": { "privilegedAck": "…" }, then start again;',
    'or start Octopi from a normal (non-admin) terminal.',
  ];
}

/** privileged 声明闸门拒绝的启动处置结果（调用方据此决定收尾呈现与退出码） */
export type PrivilegedStartupRefusalOutcome =
  | { outcome: 'restarted' }
  | { outcome: 'declined' }
  | { outcome: 'retry-exhausted' }
  | { outcome: 'manual'; reason: 'non-interactive' | 'scope' }
  | { outcome: 'manual'; reason: 'ack-write-failed'; error: string };

/**
 * privileged 声明闸门拒绝的启动处置（serve start 父进程与 serve fg 直跑共用一份分支）。
 *
 * 分支语义（两个调用点不得各写一份——分支漂移就是确认循环/静默吞错的温床）：
 * - `privilegedRetry`（自动写入 + 重启后仍被拒）：不再询问（再确认只会重写同一声明），
 *   打印定向排障指引，返回 retry-exhausted——绝不引导用户再加一遍已写过的字段。
 * - 确认：打印回执，经 restart({ privilegedRetry: true }) 自动重启一次（递归深度钉死为 1，
 *   重启回调**必须**携带 privilegedRetry——漏传会让确认循环回归）。
 * - 拒绝 / 不可交互 / 非 `<top>` / 写入失败：如实返回，调用方回落手改指引（fail-loud）。
 *
 * @param opts.restart 重启回调（携带 privilegedRetry: true）
 * @param opts.confirmFn 确认原语（测试注入，透传 resolvePrivilegedDeclarationRefusal）
 * @param opts.writeAckFn 声明写入（测试注入，透传 resolvePrivilegedDeclarationRefusal）
 * @returns 处置结果；仅 outcome='manual' 时调用方需要渲染 renderPrivilegedDeclarationNotice
 */
export async function handlePrivilegedStartupRefusal(opts: {
  scope: string;
  configPath: string;
  interactive: boolean;
  privilegedRetry: boolean;
  restart: (restartOpts: { privilegedRetry: true }) => Promise<void>;
  confirmFn?: (question: string) => Promise<boolean>;
  writeAckFn?: (configPath: string, ack: string) => void | Promise<void>;
}): Promise<PrivilegedStartupRefusalOutcome> {
  if (opts.privilegedRetry) {
    for (const line of renderPrivilegedDeclarationRetryExhausted()) console.error(line);
    return { outcome: 'retry-exhausted' };
  }
  const resolution = await resolvePrivilegedDeclarationRefusal({
    scope: opts.scope,
    configPath: opts.configPath,
    interactive: opts.interactive,
    confirmFn: opts.confirmFn,
    writeAckFn: opts.writeAckFn,
  });
  if (resolution.action === 'confirmed') {
    for (const line of renderPrivilegedDeclarationAccepted(resolution.ack)) console.log(line);
    await opts.restart({ privilegedRetry: true });
    return { outcome: 'restarted' };
  }
  if (resolution.action === 'declined') return { outcome: 'declined' };
  return resolution.reason === 'ack-write-failed'
    ? { outcome: 'manual', reason: 'ack-write-failed', error: resolution.error }
    : { outcome: 'manual', reason: resolution.reason };
}

/**
 * 终端是否可交互（stdin/stdout 均为 TTY 且非 daemon 子进程）——privileged 确认提示的
 * 前置条件。serve start 拉起的子进程 stdio[0]='ignore'（OCTOPI_DAEMON=1），交互只能
 * 发生在父进程；stdout 被重定向（提示不可见）时同样不询问，回落手改指引。
 *
 * @returns 可交互返回 true
 */
export function isInteractiveTerminal(): boolean {
  return (
    process.env.OCTOPI_DAEMON !== '1' && process.stdin.isTTY === true && process.stdout.isTTY === true
  );
}

/**
 * 按 `observability.llmRequestDump` 构造 wire dump sink（未启用时 undefined）
 *
 * 接线细节（RunScope 身份解析、落盘参数）在组合根 factory，与库嵌入路径共用一份实现。
 *
 * @param config - 已加载并校验的配置
 * @returns sink；未启用时 undefined
 */
async function createWireDumpFromConfig(config: {
  observability?: { llmRequestDump?: WireDumpConfig };
}): Promise<WireDumpSink | undefined> {
  const sink = await createWireDumpSinkFromConfig(config.observability?.llmRequestDump);
  if (sink) console.log('[CLI] LLM wire dump enabled (observability.llmRequestDump)');
  return sink;
}

/**
 * 从 `summary.tools` 配置推导 toolBindings 覆盖表（逐工具名转发，不点名硬编码）
 *
 * 配置 schema 的 `summary.tools.*` 是任意工具名的 catchall（ToolSummaryBindingConfigSchema）；
 * 此处按工具名原样转发，`maxReturnChars` 为全局 L1 缺省、不算工具覆盖。
 * 此前只点名转发 http_request/file_read，造成 file_search/shell/file_list 等配置面断头（F1-B1 评审 F1）。
 *
 * @param toolsCfg - `config.summary.tools`（形状经 config-schema 校验）
 * @returns tool 名 → binding 覆盖表
 */
import { resolveSummaryToolBindings } from '@octopi-agent/engine/harness/context/capabilities/summary/tool-bindings.js';
export { resolveSummaryToolBindings };

export async function ensureDaemonConfig(args: CliArgs): Promise<string | undefined> {
  if (args.config) return args.config;

  const home = getOctopiHome();
  if (isInitialized(home)) {
    // 内置技能种子补种（copy-if-missing 幂等；与 ensureInitialized 同规）：
    // serve 路径也补——review-checklist 缺失会让 llm-gated 永久静默退化 human
    seedBuiltinSkills(sharedSkillsDir(home));
    return resolve(home, 'octopi.json');
  }

  if (isInitialized(process.cwd())) return undefined;

  console.log('🐙 First run detected. Initializing Octopi...\n');
  const result = await initOctopi();
  console.log(formatInitReport(result, { context: 'serve' }));
  console.log('');
  return result.configPath;
}

/**
 * `octopi serve start`：起网关守护进程 + WebUI（全栈起停语义，大哥拍板 2026-12-14）。
 * `opts.webui === false` 时只起网关树（restart/respawn 用——WebUI 不动）。
 *
 * @param args - CLI 参数（config/port）
 * @param opts - privilegedRetry：特权声明重试标记；webui：是否挂 WebUI 生命周期（缺省 true）
 * @returns 拉起并确认就绪后退出进程（失败 fail-loud 退出码 1）
 */
export async function serveStartCommand(
  args: CliArgs,
  opts: { privilegedRetry?: boolean; webui?: boolean } = {},
): Promise<void> {
  const privilegedRetry = opts.privilegedRetry === true;
  const configPath = await ensureDaemonConfig(args);
  const port = resolveListenPort(args, configPath);
  const logPath = getGatewayLogPath();
  const occupant = await identifyPortOccupant(port);

  // 幂等：自己的 Gateway 已在跑 → 引导 status/restart，不报错
  if (occupant.state === 'own-gateway') {
    console.log(`⚠️  Gateway is already running (PID: ${occupant.pid ?? 'unknown'}, port ${port}).`);
    if (occupant.healthy) {
      console.log('   Health: OK');
    } else {
      console.log('   Health: process alive but not responding yet (starting or stuck).');
      console.log("   If it stays this way, run 'octopi serve restart'.");
    }
    if (occupant.startedAt) console.log(`   Started: ${occupant.startedAt}`);
    if (occupant.config) console.log(`   Config:  ${occupant.config}`);
    console.log(`\nUse 'octopi serve status' to inspect, 'octopi serve restart' to restart, or 'octopi serve stop' to stop.`);
    if (opts.webui !== false) await webuiStartCommand(configPath, { soft: true });
    process.exit(0);
  }

  // 被无关进程占用 → 明确报错 + 三条出路，绝不静默
  if (occupant.state === 'foreign') {
    const who = [
      occupant.processName ?? 'unknown process',
      occupant.pid ? `PID ${occupant.pid}` : null,
    ]
      .filter(Boolean)
      .join(', ');
    console.error(`❌ Cannot start Gateway: port ${port} is occupied by ${who}.`);
    console.error('   The occupant is not an Octopi Gateway.');
    console.error('\n   How to resolve:');
    console.error("   1. Stop the occupying process, then run 'octopi serve start' again");
    console.error(`   2. Start on another port:       octopi serve start --port ${port + 1}`);
    console.error(
      `   3. Change the port permanently: set gateway.port in ${configPath ?? 'your config'} or edit the http channel record under ${join(getOctopiHome(), 'channels')}`,
    );
    process.exit(1);
  }

  if (occupant.state === 'unknown') {
    console.warn(`⚠️  Port ${port} has an HTTP service that could not be identified; attempting to start anyway.`);
    console.warn(`   If startup fails, the reason will be shown here and in ${logPath}.`);
  }

  // pid 文件是单槽设计：换端口启动时若旧实例仍存活，先明示再接管，避免静默变孤儿
  const prevPidFile = readPidFile();
  if (
    prevPidFile &&
    isProcessAlive(prevPidFile.pid) &&
    prevPidFile.port !== undefined &&
    prevPidFile.port !== port
  ) {
    console.warn(`⚠️  A tracked Gateway (PID ${prevPidFile.pid}, port ${prevPidFile.port}) is still alive.`);
    console.warn(`   Its PID file will be replaced. To stop the old instance: octopi serve stop --port ${prevPidFile.port}`);
  }
  removePidFile();

  mkdirSync(dirname(logPath), { recursive: true });
  const logFd = openSync(logPath, 'a');
  const startMarker = `--- octopi serve start ${new Date().toISOString()} port=${port} ---`;
  writeSync(logFd, `\n${startMarker}\n`);

  const cliPath = resolve(process.argv[1]);
  const childArgs = ['serve', 'fg'];
  if (configPath) childArgs.push('--config', configPath);
  childArgs.push('--port', String(port));
  if (args.verbose) childArgs.push('--verbose');

  // 子进程 stdout/stderr 落日志：失败原因不再随 stdio:ignore 丢弃
  const child = spawn(process.execPath, [cliPath, ...childArgs], {
    detached: true,
    stdio: ['ignore', logFd, logFd],
    env: { ...process.env, OCTOPI_DAEMON: '1' },
  });
  closeSync(logFd);
  child.unref();

  if (!child.pid) {
    console.error('❌ Failed to start Gateway daemon');
    process.exit(1);
  }

  let childExitCode: number | null = null;
  let spawnError: string | null = null;
  const exited = new Promise<void>((resolveExit) => {
    child.once('exit', (code) => {
      childExitCode = code;
      resolveExit();
    });
    // spawn 本身失败（权限/资源等）只走 error 不走 exit：不挂监听会以裸栈 uncaughtException 收场
    child.once('error', (err) => {
      spawnError = err instanceof Error ? err.message : String(err);
      resolveExit();
    });
  });

  console.log(`⏳ Waiting for Gateway on port ${port}...`);
  const outcome = await Promise.race([
    waitGatewayReady(port, child.pid).then((pid) => ({ kind: 'ready' as const, pid })),
    exited.then(() => ({ kind: 'exited' as const, pid: null as null })),
  ]);

  if (outcome.kind !== 'ready' || !outcome.pid) {
    // privileged 声明闸门拒绝 = 独立安全提示；不套「gateway 崩溃 + 日志尾巴」框架
    const privilegedScope =
      outcome.kind === 'exited' && !spawnError
        ? detectPrivilegedDeclarationFailure(logPath, startMarker)
        : null;
    if (privilegedScope) {
      let noticeConfigPath = configPath ?? defaultConfigPath();
      try {
        noticeConfigPath = resolveConfigFilePath(configPath);
      } catch {
        // 极窄窗口内配置文件被移走/不可读：提示本体照常呈现，回退展示缺省路径；
        // 真实的「配置找不到」错误在子进程 loadConfig 已上浮进日志，不会被这里吞掉
      }
      const refusal = await handlePrivilegedStartupRefusal({
        scope: privilegedScope,
        configPath: noticeConfigPath,
        interactive: isInteractiveTerminal(),
        privilegedRetry,
        restart: (restartOpts) => serveStartCommand(args, restartOpts),
      });
      if (refusal.outcome === 'restarted') return;
      if (refusal.outcome === 'declined') {
        for (const line of renderPrivilegedDeclarationDeclined()) console.error(line);
        process.exit(1);
      }
      if (refusal.outcome === 'retry-exhausted') {
        // 定向排障指引已打印（不再引导加一遍已写过的字段）；这里只补证据位置 + 出路
        console.error(`Full log: ${logPath}`);
        console.error(`Foreground debug: octopi serve fg${configPath ? ` -c ${configPath}` : ''}`);
        process.exit(1);
      }
      if (refusal.reason === 'ack-write-failed') {
        console.error('❌ 自动写入 effectPolicy.privilegedAck 失败（未写盘）/ failed to record effectPolicy.privilegedAck (nothing written):');
        console.error(`   ${refusal.error}`);
      }
      for (const line of renderPrivilegedDeclarationNotice({
        scope: privilegedScope,
        configPath: noticeConfigPath,
        restartCommand: 'octopi serve start',
      })) {
        console.error(line);
      }
      console.error('');
      console.error(`Full log: ${logPath}`);
      console.error(`Foreground debug: octopi serve fg${configPath ? ` -c ${configPath}` : ''}`);
      process.exit(1);
    }
    if (outcome.kind === 'exited') {
      if (spawnError) {
        console.error(`❌ Failed to launch Gateway child process: ${spawnError}`);
      } else {
        console.error(`❌ Gateway exited during startup (exit code ${childExitCode ?? 'unknown'}).`);
      }
    } else {
      console.error(`❌ Gateway did not become ready within ${STARTUP_TIMEOUT_MS / 1000}s.`);
      // 尽量回收 spawn 出的子进程树
      await killProcess(child.pid, { timeoutMs: 2000 }).catch(() => undefined);
    }
    for (const line of diagnoseStartupFailure({
      logTail: readLogTail(logPath),
      port,
      configPath,
      logPath,
    })) {
      console.error(line);
    }
    process.exit(1);
  }

  const realPid = outcome.pid;

  // 以端口探测到的真实 PID 为准（与 spawn 返回的 pid 可能不一致）
  writePidFile({
    pid: realPid,
    config: configPath ?? join(getOctopiHome(), 'octopi.json'),
    port,
    startedAt: new Date().toISOString(),
  });

  console.log(`✅ Gateway started (PID: ${realPid})`);
  console.log(`   Config: ${configPath ?? join(getOctopiHome(), 'octopi.json')}`);
  console.log(`   Port:   ${port}`);
  console.log(`   Log:    ${logPath}`);

  // 首启向导链接透出（批 3-4 旅程修复）：签发单源在 daemon 子进程（setup-token.json 0600），
  // 此处只做显示——否则 URL 只落 gateway.log，用户终端看不到（旅程断点）。
  // 显示面失败不挡启动（轻量读 JSON，不走 loadConfig 校验路径）。
  try {
    const setupTok = readSetupToken(getOctopiHome());
    if (setupTok) {
      const cfgRaw = JSON.parse(readFileSync(configPath ?? join(getOctopiHome(), 'octopi.json'), 'utf8')) as {
        web?: { port?: number; host?: string };
      };
      const url = setupWizardUrl(setupTok.token, cfgRaw.web?.port ?? 8180, cfgRaw.web?.host ?? 'localhost');
      console.log(`\n🧙 首启配置向导（Web）：${url}`);
      console.log('   （链接 30 分钟内有效；完成配置后自动失效。Web 控制台正在启动，几秒后打开即可）\n');
    }
  } catch {
    // 显示失败不阻塞启动；向导链接仍见 gateway.log
  }

  // Knowledge Service 启动状态（manageLocal / 远程 / disabled）。
  // HTTP 端口先于 Knowledge 就绪，需等待本次启动的 [Knowledge] 终态，避免竞态误报。
  const knLines = await waitForKnowledgeLines(logPath, startMarker, 5_000);
  if (knLines.length > 0) {
    for (const line of knLines.slice(-3)) {
      console.log(`   ${line.trim()}`);
    }
  } else {
    console.log('   Knowledge: (no [Knowledge] line yet — see gateway.log)');
  }

  // Run serve 实例（启动收敛：fleet.replicasPerVersion 个自举副本，gateway 就绪前已登记）
  const runInstances = readRunInstanceLines(logPath, startMarker);
  if (runInstances.length > 0) {
    console.log(`   Run serve: ${runInstances.length} instance(s)`);
    for (const r of runInstances) {
      console.log(`     ${r.instanceId}  pid ${r.pid}  port ${r.port}`);
    }
  } else {
    console.log('   Run serve: (no run instance line yet — see gateway.log)');
  }

  // Web UI 为可选：失败不拖垮 Gateway（跨平台/无 web 依赖时仍可 serve）。
  // 生命周期归属：start/stop 挂 WebUI（全栈起停）；restart/respawn 传 webui:false 只换网关树
  if (opts.webui !== false) await webuiStartCommand(configPath, { soft: true });

  console.log(`\nUse 'octopi serve stop' to stop, 'octopi serve status' to check.`);
  process.exit(0);
}

/**
 * `octopi serve stop`：停网关 + WebUI（全栈起停语义，大哥拍板 2026-12-14）。
 * `opts.webui === false` 时只停网关树（restart 用——WebUI 不动）。
 *
 * @param args - CLI 参数（port/config）
 * @param opts - webui：是否挂 WebUI 生命周期（缺省 true）
 * @returns 停止完成（残留进程时保留 pid 文件并 fail-loud 提示）
 */
export async function serveStopCommand(
  args: Pick<CliArgs, 'port' | 'config'> = {},
  opts: { webui?: boolean } = {},
): Promise<void> {
  const resolved = resolveGatewayPid(args);
  const pidFile = readPidFile();

  const targets = new Set<number>();
  if (resolved.pid) targets.add(resolved.pid);
  if (pidFile && isProcessAlive(pidFile.pid)) targets.add(pidFile.pid);

  if (targets.size === 0) {
    if (pidFile || resolved.source === 'none') {
      removePidFile();
      console.log('ℹ️  No running Gateway found (cleaned PID file if any).');
    }
    if (opts.webui !== false) await webuiStopCommand(args.config);
    return;
  }

  let anyStillAlive = false;
  for (const pid of targets) {
    console.log(`🛑 Stopping Gateway (PID: ${pid})...`);
    const stopped = await killProcess(pid, { timeoutMs: 3000 });
    if (!stopped || isProcessAlive(pid)) {
      anyStillAlive = true;
      console.warn(`⚠️  Gateway PID ${pid} may still be running (permission denied or still exiting)`);
    }
  }

  // 端口清理兜底（killProcess 内部会拒绝杀 self/ancestor）
  const portPid = findPidOnPort(resolved.port);
  if (portPid && portPid !== process.pid) {
    console.log(`🛑 Freeing port ${resolved.port} (PID: ${portPid})...`);
    await killProcess(portPid, { timeoutMs: 3000 });
  }

  const portStillHeld = findPidOnPort(resolved.port);
  if (portStillHeld && portStillHeld !== process.pid) {
    anyStillAlive = true;
    console.warn(`⚠️  Port ${resolved.port} still held by PID ${portStillHeld}`);
  }

  if (!anyStillAlive) {
    removePidFile();
  } else if (portStillHeld || resolved.pid || pidFile?.pid) {
    // 保留 pid 文件，避免下次 status/start 误判“没有实例”
    const keepPid = portStillHeld ?? resolved.pid ?? pidFile?.pid;
    if (keepPid && keepPid > 0) {
      writePidFile({
        pid: keepPid,
        config: pidFile?.config ?? join(getOctopiHome(), 'octopi.json'),
        port: resolved.port,
        startedAt: pidFile?.startedAt ?? new Date().toISOString(),
      });
    }
    const recovery = describeKillRecovery(keepPid ?? 0);
    console.warn('⚠️  Gateway stop incomplete — process still alive.');
    console.warn(`   ${recovery.lead}`);
    console.warn(`   ${recovery.command}`);
  }

  console.log(anyStillAlive ? '⚠️  Gateway not fully stopped.' : '✅ Gateway stopped.');

  if (opts.webui !== false) await webuiStopCommand(args.config);
}

/**
 * `octopi serve restart`：重启网关进程树（gateway + 它拉起的 run/knowledge 等子服务随树换代）。
 * **不碰 WebUI**——与 POST /api/v1/service/restart 同一个语义（「重启」全产品单义，
 * 大哥拍板 2026-12-14）；全栈重启（含 WebUI）= `octopi serve stop` + `octopi serve start`。
 *
 * @param args - CLI 参数（port/config）
 * @returns 网关树换代完成（WebUI 保持在线）
 */
export async function serveRestartCommand(args: CliArgs): Promise<void> {
  await serveStopCommand(args, { webui: false });
  await delay(500);
  await serveStartCommand(args, { webui: false });
}

/** 服务重启助手的进程面依赖（测试注入用；缺省走真实实现） */
export interface ServeRespawnDeps {
  isProcessAlive: (pid: number) => boolean;
  killProcess: (pid: number, opts?: { timeoutMs?: number }) => Promise<boolean>;
  delay: (ms: number) => Promise<void>;
  now: () => number;
  /** pid 文件登记的网关（强杀归属校验用；null = 无登记） */
  readPidFile: () => { pid: number } | null;
  start: (args: CliArgs) => Promise<void>;
}

/** 等旧进程退出的宽限上限（超时未退 = 可能卡死，走强杀兜底）。现场观测（2026-12-18
 * gateway.log）：graceful 停机含 run 实例清理实测 ~65-70s——窗口必须盖过它，否则 API 重启必失败 */
const RESPAWN_WAIT_MS = 90_000;
/** 强杀确认后的 settle 上限（仍活 = 无法收敛，fail-loud 收场） */
const RESPAWN_FORCE_WAIT_MS = 10_000;
/** 强杀被防自残守卫拒绝时的退出宽限（API 路径常态：助手是旧网关之子、守卫不杀祖先）——
 * 旧网关在优雅退出轨道上，继续等退出而非误判失败 */
const RESPAWN_GRACE_WAIT_MS = 30_000;

/**
 * `octopi serve respawn <pid>`（内部子命令）：服务重启 API 的 respawn 助手。
 *
 * 由 POST /api/v1/service/restart 从网关进程内拉起（detached，输出并入 gateway.log）：
 * 等旧网关进程退出后重拉守护进程（`serveStartCommand({ webui: false })` 单源——与
 * `octopi serve restart` 同义：只换网关进程树，WebUI 不动；start/stop 的 WebUI 归属
 * 是全栈起停语义，restart/respawn 不挂）。
 * 不整条复用 `serveRestartCommand`：其 stop 核心是外杀语义（含无条件清端口占用者），
 * 本助手的旧网关是自停——端口归属交给 start 预检（陌生占用 fail-loud，不代杀）。
 *
 * @param args - CLI 参数；`target` = 等待退出的旧网关 pid，config/port 透传给 start
 * @param deps - 进程面依赖（测试注入；缺省真实实现）
 * @returns 旧进程退出后完成守护进程重拉（失败 fail-loud 退出码 1，不静默半重启）
 */
export async function serveRespawnCommand(
  args: CliArgs,
  deps: ServeRespawnDeps = {
    isProcessAlive,
    killProcess,
    delay,
    now: () => Date.now(),
    readPidFile,
    // start 半程与 `serve restart` 同源且不挂 WebUI（重启=只换网关树，大哥拍板 2026-12-14）
    start: (a) => serveStartCommand(a, { webui: false }),
  },
): Promise<void> {
  const waitPid = Number(args.target);
  if (!Number.isInteger(waitPid) || waitPid <= 0) {
    console.error(
      '❌ serve respawn: missing/invalid <pid> (usage: octopi serve respawn <pid> [--config <path>] [--port <n>])',
    );
    return process.exit(1);
  }
  if (waitPid === process.pid) {
    console.error('❌ serve respawn: <pid> must be the dying gateway, not the respawn helper');
    return process.exit(1);
  }

  // 归属校验（评审 m5）：强杀不可逆，只对「pid 文件登记的网关」执行；手动误用
  // （指向无关进程）时等待照旧、拒绝强杀，fail-loud 收场，不误杀无关进程
  const owned = deps.readPidFile()?.pid === waitPid;

  // 等旧进程退出（API 重启路径：旧网关回完 202 后自行优雅停机）。
  // 超时未退 = 可能卡死：强杀兜底（重启必须收敛）。强杀被防自残守卫拒绝时
  // （API 路径常态：本助手是旧网关之子、守卫不杀祖先），旧网关仍在优雅退出
  // 轨道上——继续给退出宽限，退完照样收敛重拉；两窗尽仍活才 fail-loud。
  const waitDeadline = deps.now() + RESPAWN_WAIT_MS;
  let killRefused = false;
  while (deps.isProcessAlive(waitPid)) {
    if (deps.now() > waitDeadline) {
      if (!owned) {
        console.error(
          `❌ serve respawn: PID ${waitPid} is not the recorded gateway (pid file mismatch/absent) — refusing to force-kill`,
        );
        return process.exit(1);
      }
      console.warn(
        `⚠️  Old Gateway PID ${waitPid} did not exit within ${RESPAWN_WAIT_MS / 1000}s — force killing...`,
      );
      const confirmed = await deps.killProcess(waitPid, { timeoutMs: 5000 });
      if (!confirmed) {
        killRefused = true;
        console.warn(
          `⚠️  Force kill unavailable (guard refuses self/ancestor; old gateway is exiting gracefully) — extending wait...`,
        );
      }
      break;
    }
    await deps.delay(200);
  }
  const settleMs = killRefused ? RESPAWN_GRACE_WAIT_MS : RESPAWN_FORCE_WAIT_MS;
  const forceDeadline = deps.now() + settleMs;
  while (deps.isProcessAlive(waitPid) && deps.now() <= forceDeadline) {
    await deps.delay(200);
  }
  if (deps.isProcessAlive(waitPid)) {
    console.error(
      `❌ serve respawn: old Gateway PID ${waitPid} is still alive after wait+kill attempts — not starting a replacement (resolve manually: octopi serve stop)`,
    );
    return process.exit(1);
  }

  await deps.start(args);
}

/** 读运行中网关的特权状态（ops P4；不可达时如实返回 null，不编造） */
async function fetchPrivilegedMarker(
  port: number,
): Promise<{ active: boolean; reasons: string[] } | null> {
  try {
    const res = await fetch(`http://127.0.0.1:${port}/api/v1/health`, {
      signal: AbortSignal.timeout(2000),
    });
    if (!res.ok) return null;
    const body = (await res.json()) as { data?: { privileged?: { active: boolean; reasons: string[] } } };
    return body.data?.privileged ?? null;
  } catch {
    return null;
  }
}

export async function serveStatusCommand(args: Pick<CliArgs, 'port' | 'config'> = {}): Promise<void> {
  const pidFile = readPidFile();
  const resolved = resolveGatewayPid(args, args.config);

  if (!pidFile && !resolved.pid) {
    console.log('ℹ️  No Gateway instance found.');
    return;
  }

  const alive = resolved.pid !== null;
  console.log(`\n🐙 Gateway Status\n`);
  console.log(`  PID:       ${resolved.pid ?? pidFile?.pid ?? '—'}`);
  console.log(`  Status:    ${alive ? '🟢 Running' : '🔴 Stopped'}`);
  console.log(`  Source:    ${resolved.source}`);
  if (pidFile?.config) console.log(`  Config:    ${pidFile.config}`);
  if (pidFile?.startedAt) console.log(`  Started:   ${pidFile.startedAt}`);
  console.log(`  Port:      ${resolved.port}`);
  // ops P4 §8.1：CLI 常驻 PRIVILEGED 标记（与 WebUI 同源：运行中网关 /health 的 privileged 块）
  if (alive) {
    const privileged = await fetchPrivilegedMarker(resolved.port);
    if (privileged?.active) {
      console.log(`  Security:  ⚠️  PRIVILEGED (${privileged.reasons.join('; ')})`);
    }
  }
  console.log();

  if (!alive && pidFile) {
    console.log('  ⚠️  PID file is stale (no listener on port / process dead).');
    console.log(`     Run 'octopi serve start' to start a new instance.\n`);
  }
  if (alive && pidFile && pidFile.pid !== resolved.pid) {
    console.log(`  ℹ️  PID file (${pidFile.pid}) differs from live process (${resolved.pid}).`);
    console.log(`     Status/stop use the live process.\n`);
  }
}

export async function serveFgCommand(args: CliArgs): Promise<void> {
  const configPath = await ensureDaemonConfig(args);
  const port = resolveListenPort(args, configPath);
  const portPid = findPidOnPort(port);
  if (portPid && portPid !== process.pid) {
    // 守护模式下 preflight 已做过占用者识别：静默杀进程与「失败上浮」契约冲突，
    // 直接失败让父进程按日志给出结论（EADDRINUSE / 占用者信息）
    if (process.env.OCTOPI_DAEMON === '1') {
      console.error(`❌ Port ${port} is already occupied by PID ${portPid} (appeared after preflight).`);
      process.exit(1);
    }
    console.log(`⚠️  Port ${port} is occupied by PID ${portPid}. Killing...`);
    const killed = await killProcess(portPid, { timeoutMs: 3000 });
    if (!killed && findPidOnPort(port) === portPid) {
      console.error(`❌ Port ${port} still held by PID ${portPid} (likely elevated/foreign process).`);
      console.error('   Stop that process first, or use a different --port.');
      process.exit(1);
    }
    await delay(500);
  }

  await startGatewayBlocking(configPath, args);
}

/**
 * 显示控制台准入密钥（`octopi serve key`）——找回途径（真机反馈）：向导收尾只亮一次，
 * 忘记时凭服务器访问权限在此重看。明文只走 stdout（可管道），注解走 stderr；读取单源
 * `readConsoleAccessKey`（与向导收尾同口径，绝不回读退役键）。
 */
export async function serveKeyCommand(): Promise<void> {
  const home = getOctopiHome();
  const key = readConsoleAccessKey(home);
  switch (key.kind) {
    case 'key':
      console.log(key.value);
      console.error(
        `(source: ${key.source}; plaintext lives in ${join(home, '.env')} — the channel config stores only a reference)`,
      );
      break;
    case 'env-ref':
      console.error(`The access key is a reference that does not resolve in this environment: ${key.ref}`);
      console.error('Inspect or set that variable / credential entry to recover the key.');
      process.exitCode = 1;
      break;
    case 'none':
      console.error('No console access key configured (unauthenticated mode) — nothing to show.');
      break;
    case 'unreadable':
      console.error('Channel config is missing or unreadable — check the channel file under ~/.octopi/channels/.');
      process.exitCode = 1;
      break;
  }
}

export async function serveCommand(args: CliArgs): Promise<void> {
  switch (args.subcommand) {
    case 'start':
      return serveStartCommand(args);
    case 'stop':
      return serveStopCommand(args);
    case 'restart':
      return serveRestartCommand(args);
    case 'respawn':
      // 内部子命令（服务重启 API 的助手；不进帮助文本，见 serveRespawnCommand）
      return serveRespawnCommand(args);
    case 'status':
      return serveStatusCommand(args);
    case 'key':
      return serveKeyCommand();
    case 'fg':
      return serveFgCommand(args);
    case undefined:
      console.log('💡 Tip: Use "octopi serve start" for background mode.\n');
      return serveFgCommand(args);
    default:
      console.error(`Unknown serve subcommand: ${args.subcommand}`);
      console.error('Valid subcommands: start, stop, restart, status, key, fg (respawn is internal)');
      process.exit(1);
  }
}

async function startGatewayBlocking(
  configPath: string | undefined,
  args: CliArgs,
  opts: { privilegedRetry?: boolean } = {},
): Promise<void> {
  const privilegedRetry = opts.privilegedRetry === true;
  installCrashForensics();
  const config = loadConfig(configPath);
  // ops P3 §4.1/拍板 #5：声明了提权就必须真的拿得到——启动期探测，失败拒绝启动，
  // 禁止降级静默运行（allowlist 二进制 TOCTOU 护栏一并在此兜底）。
  // 覆盖面 = 顶层 + 每 agent 自带 escalation 的（逐键兜底：agent 未写 escalation 的
  // 跟顶层兜底，顶层已扫；写了的按自己的规则跑，漏扫就是死码）。
  {
    const { probeEscalationReadiness, escalationWritableRoots } = await import(
      '@octopi-agent/engine/harness/extension/execution-environment/privileged-exec.js'
    );
    const roots = escalationWritableRoots({
      workspaces: [process.cwd()],
      transactionRoots: (config.effectPolicy?.transactionRoots ?? []) as string[],
    });
    const candidates: Array<{ name: string; escalation: unknown }> = [
      { name: '<top>', escalation: config.effectPolicy?.escalation },
    ];
    for (const agent of (config as { agents?: Array<{ id?: string; effectPolicy?: { escalation?: unknown } }> }).agents ?? []) {
      if (agent.effectPolicy?.escalation) {
        candidates.push({ name: agent.id ?? '<agent>', escalation: agent.effectPolicy.escalation });
      }
    }
    for (const candidate of candidates) {
      const ready = await probeEscalationReadiness(candidate.escalation as never, { writableRoots: roots });
      if (!ready.ok) {
        console.error(`✗ Escalation readiness probe failed (${candidate.name}) — refusing to start (no silent degradation):`);
        console.error(`  ${ready.reason}`);
        process.exit(1);
      }
    }
    // ops P4 §5 P4：root/elevated 部署语义——daemon 以高权限跑时没有 sudo，危险轴是
    // 「笼不笼 × uid=0」，必须显式 privileged 声明（同 privilegedAck），拒绝静默特权态。
    // ack 是部署级知情声明（进程 elevated 事实，§8.1 二级确认）：只看顶层声明。
    // agent 块内的 privilegedAck 服务于该块自己的 jail=none / escalation=full 范围级表态
    // （schema refine 与 resolveEffectiveEffectPolicy 按块执法），与 elevated 启动声明无关。
    const { isProcessElevated, assertPrivilegedDeclaration } = await import(
      '@octopi-agent/engine/harness/extension/execution-environment/privileged-exec.js'
    );
    const elevated = await isProcessElevated();
    if (elevated) {
      const declaration = resolveElevatedDeclarationScope(config);
      try {
        assertPrivilegedDeclaration({
          elevated,
          privilegedAck: declaration.ack,
          scope: declaration.name,
        });
      } catch (err) {
        // 仅闸门断言渲染独立提示（首行含机器可读标记，serve start 父进程据此换呈现）；
        // 其他异常原样上浮，不伪装成 privilegedAck 缺失
        if (!(err instanceof Error) || !err.message.startsWith('privileged_declaration_required')) {
          throw err;
        }
        let noticeConfigPath = configPath ?? defaultConfigPath();
        try {
          noticeConfigPath = resolveConfigFilePath(configPath);
        } catch {
          // 极窄窗口内配置文件被移走/不可读：回退展示缺省路径；加载失败的真实错误已在 loadConfig 上浮
        }
        // daemon 子进程 stdin='ignore' → manual，由 serve start 父进程检测标记后接手交互；
        // 直跑 fg 的 TTY 场景在这里交互确认（确认 = 自动写入顶层声明并重启）
        const refusal = await handlePrivilegedStartupRefusal({
          scope: '<top>',
          configPath: noticeConfigPath,
          interactive: isInteractiveTerminal(),
          privilegedRetry,
          restart: (restartOpts) => startGatewayBlocking(configPath, args, restartOpts),
        });
        if (refusal.outcome === 'restarted') return;
        if (refusal.outcome === 'declined') {
          for (const line of renderPrivilegedDeclarationDeclined()) console.error(line);
          process.exit(1);
        }
        if (refusal.outcome === 'retry-exhausted') {
          // 定向排障指引已打印（不再引导加一遍已写过的字段）；直跑 fg 无 gateway.log 口径，出路已在指引里
          process.exit(1);
        }
        if (refusal.reason === 'ack-write-failed') {
          console.error('❌ 自动写入 effectPolicy.privilegedAck 失败（未写盘）/ failed to record effectPolicy.privilegedAck (nothing written):');
          console.error(`   ${refusal.error}`);
        }
        for (const line of renderPrivilegedDeclarationNotice({
          scope: '<top>',
          configPath: noticeConfigPath,
          // 守护模式由 serve start 拉起，可复述该命令；直跑 fg 时用中性措辞避免指错命令
          restartCommand: process.env.OCTOPI_DAEMON === '1' ? 'octopi serve start' : undefined,
        })) {
          console.error(line);
        }
        process.exit(1);
      }
      console.log('⚠ PRIVILEGED: process is elevated (root/admin) — persistent PRIVILEGED marker is now in effect.');
    }
  }
  const gatewayConfig = toGatewayConfig(config);
  // ops P2 §4.3/§8.4：daemon 持安全字段启动锚，run 起点复核，漂移拒新 run
  // （取 raw 文件切面与复核同口径；agent 改写自身配置 = 自提权面）。
  // console 受控写（config-apply）经 guard.reattest 署名重锚定，见「WebUI 署名通道」。
  {
    const { createSecurityIntegrityGuard } = await import(
      '@octopi-agent/engine/harness/agent/config-integrity.js'
    );
    const { resolveConfigFilePath } = await import('../config.js');
    const filePath = resolveConfigFilePath(configPath);
    gatewayConfig.securityIntegrity = createSecurityIntegrityGuard({ configPath: filePath });
    // boot 纯数据交接无法携带活守卫（JSON 剥方法）；run 子进程按此路径自建
    gatewayConfig.configPath = filePath;
  }
  // AgentRuntime 构造参数在 toGatewayConfig 已带上；此处仅防御显式覆盖
  if (config.agentRuntime) {
    gatewayConfig.agentRuntime = {
      ...gatewayConfig.agentRuntime,
      coalesceWindowMs: config.agentRuntime.coalesceWindowMs,
      coalesceBufferLimit: config.agentRuntime.coalesceBufferLimit,
      expectedMaxConcurrentRuns: config.agentRuntime.expectedMaxConcurrentRuns,
    };
  }

  if (args.port) gatewayConfig.port = args.port;

  // 与 Gateway 共享 SessionStore（history 检索与运行时同一真相源）
  const { getOctopiHome } = await import('@octopi-agent/engine/paths.js');
  const { join: joinPath } = await import('node:path');
  const { JsonlSessionStore } = await import('@octopi-agent/engine/integration/storage/jsonl.js');
  const home = getOctopiHome();

  // --verbose 兜底 trace（仅在配置未含 observability 时；落 OCTOPI_HOME/traces）
  if (args.verbose && !gatewayConfig.observability) {
    gatewayConfig.observability = {
      traceDir: joinPath(home, 'traces'),
      level: 4,
    };
    console.log('[CLI] Verbose mode: tracing enabled');
  }

  let sessionIndex: import('@octopi-agent/engine/integration/storage/session-index.js').SessionIndexBackend | undefined;
  // 先建无 index 的 store 供新鲜度校验；再挂投影
  const storeForRebuild = new JsonlSessionStore({
    sessionsDir: joinPath(home, 'sessions'),
  });
  try {
    const { createSqliteSessionIndex, ensureSessionIndexFresh } = await import(
      '@octopi-agent/engine/integration/storage/session-index.js'
    );
    sessionIndex = await createSqliteSessionIndex({
      dbPath: joinPath(home, 'sessions.index.db'),
    });
    await sessionIndex.ensureSchema();
    // 存量/首次启用：投影数与权威 list 对齐，避免空索引误杀 search
    const fresh = await ensureSessionIndexFresh(sessionIndex, storeForRebuild);
    if (fresh.rebuilt) {
      console.log(`[CLI] session index rebuilt from sessions/ (${fresh.sessions} sessions)`);
    }
  } catch (err) {
    sessionIndex = undefined;
    console.warn(
      `[CLI] session index unavailable (scan-only search): ${err instanceof Error ? err.message : String(err)}`,
    );
  }
  const gatewayStoreForHistory = new JsonlSessionStore({
    sessionsDir: joinPath(home, 'sessions'),
    // 索引投影唯一写者 = run 节点 store（§3 会话写者单点）；本侧 store 只读（gateway
    // 残留写路径不投影——M4 过渡面，随 §9.6 收口；boot 前 ensureSessionIndexFresh 对齐存量）。
    // index 仍传给 history port 供检索查询（读侧不受影响）。
  });

  // 服务重启面接线（POST /api/v1/service/restart 的执行腿）：拉起 respawn 助手
  // （`serve respawn`：等本进程退出后重拉守护进程）+ 延迟优雅停机让 202 先刷出。
  // fg / daemon 同一语义（与 `octopi serve restart` 一致：重启后是守护进程）。
  // 闭包引用下方 shutdown / listenPort：调用发生在 start 完成后，无 TDZ 窗口。
  gatewayConfig.serviceControl = {
    restart: async () => {
      // fg 直跑时也受理（与 `octopi serve restart` 同语义：重启后是守护进程）——
      // 如实提示，不让前台用户误以为还挂在终端上（评审 n3）
      if (process.env.OCTOPI_DAEMON !== '1') {
        console.log(
          '[CLI] restart requested outside daemon mode — the replacement service will run as a background daemon (octopi serve status/stop)',
        );
      }
      const cliPath = resolve(process.argv[1]);
      const helperArgs = ['serve', 'respawn', String(process.pid), '--port', String(listenPort)];
      if (configPath) helperArgs.push('--config', configPath);
      // 与 serveStartCommand 同口径：先建日志目录再 open（缺目录时 ENOENT 会把重启打成 500）
      mkdirSync(dirname(getGatewayLogPath()), { recursive: true });
      const logFd = openSync(getGatewayLogPath(), 'a');
      let helper: ReturnType<typeof spawn>;
      try {
        helper = spawn(process.execPath, [cliPath, ...helperArgs], {
          detached: true,
          stdio: ['ignore', logFd, logFd],
          env: { ...process.env, OCTOPI_DAEMON: '1' },
        });
      } finally {
        closeSync(logFd);
      }
      // spawn 失败是异步事件（'error'）：确认 'spawn' 才算安排成功——否则上抛 500，
      // 不发「已重启」假账
      await new Promise<void>((resolveReady, rejectSpawn) => {
        helper.once('spawn', resolveReady);
        helper.once('error', rejectSpawn);
      });
      helper.on('error', (err) => {
        // 晚到错误：重启已受理、响应已发，这里如实记日志 + 防未处理异常崩溃（评审 m4）
        console.error('[CLI] respawn helper error after accept:', err);
      });
      helper.unref();
      // 202 响应先刷出去，再优雅停机（gateway.stop 收 run 子进程；助手等本进程退出）
      setTimeout(() => void shutdown(), 750);
    },
  };

  const gateway = new Gateway(gatewayConfig, gatewayStoreForHistory);

  // LLM wire dump（observability.llmRequestDump）：所有 provider 共享同一 sink（单一写队列 + 单一环形计数）
  const wireDump = await createWireDumpFromConfig(config);

  // 插件 Provider 工厂（models.providers[].plugin）：provider 创建早于 gateway.start()，
  // 必须在此提前完成插件发现（幂等，start() 会跳过）
  await gateway.discoverPlugins();
  const resolvePluginProvider = (ref: string) => gateway.resolvePluginProviderFactory(ref);

  // 注册进 Gateway 的同一批实例（SummaryPort 等下游复用，不二次构造——
  // 工厂/transport 单实例，dispose 归 Gateway 收口）
  const registeredProviders = new Map<string, import('@octopi-agent/core/interfaces/model-provider.js').ModelProvider>();
  for (const [providerName, providerCfg] of Object.entries(config.models?.providers ?? {})) {
    try {
      const provider = await createProviderFromConfig(providerName, providerCfg, { wireDump, resolvePluginProvider });
      gateway.registerProvider(provider);
      registeredProviders.set(providerName, provider);
      console.log(`[CLI] Registered provider: ${providerName} (${providerCfg.api ?? `plugin:${providerCfg.plugin}`})`);
    } catch (err) {
      // 「适配插件未注册」= 唯一可跳过情形（跳过+归因方案）：坏引用不得拖垮 serve 启动，
      // 否则 pluginState/health 告警面（承载它的正是本进程）永远打不开；其余构造错误照旧 fail-loud
      if (!isPluginProviderUnavailable(err)) throw err;
      console.warn(
        `[CLI] Provider "${providerName}" not loaded: adaptation plugin "${err.pluginRef}" unavailable (disabled/failed/not installed); runs binding it will fail with an attributed error`,
      );
    }
  }

  // memory 工具不在 Gateway 全局注册：AgentBuilder.build() 按各 agent 的 MemoryStore
  //（SqliteMemoryStore(agent.db)）创建 memory_store/search，与七层 MemoryLayer / memory.steward.* 同实例。
  // SessionTaskService 随 AgentBuilder/Gateway 的 SessionStore 自动接线；不再单独建 TaskTracker。

  // 全局工具面装配（单源 = engine assemble-global-tools；daemon 与 run 节点同一工厂）。
  // 工具面随执行节点（§10）；此处 CLI 侧也装配一份供 gateway 侧消费（测试缝/工具目录）。
  const { SessionAclService } = await import(
    '@octopi-agent/engine/harness/governance/session-acl/service.js'
  );
  const globalToolList = await assembleGlobalTools({
    providers: registeredProviders,
    sessionHistory: {
      store: gatewayStoreForHistory,
      sessionAcl: new SessionAclService(gatewayConfig.sessionAcl),
      archiveSource: createArchiveHistorySource({ archivesDir: joinPath(home, 'archives') }),
      historyScope: 'participated',
      index: sessionIndex,
      // E6 agent.max：与 Runner agentMaxSessionRights 同源（宿主可按 agent 收紧）
      resolveAgentMax: () => undefined,
    },
    documentPort: await gateway.getDocumentPort().catch(() => null),
    octopiHome: getOctopiHome(),
    summary: config.summary,
    imageView: config.imageView,
    levelMap: config.models?.level,
    webSearch: config.webSearch,
    browser: config.browser,
    requireCredentialBindings: Boolean(config.credentials?.requireBindings),
    allowPrivateNetwork: Boolean(config.security?.network?.allowPrivateNetwork),
    askUser: (question, options, context) =>
      gateway.askUser({
        sessionId: context.sessionId,
        agentId: context.agentId,
        question,
        options,
      }),
  });
  for (const tool of globalToolList) gateway.registerTool(tool);
  console.log(
    `[CLI] Registered ${globalToolList.length} global tools: ${globalToolList.map((t) => t.definition.name).join(', ')}`,
  );
  console.log('[CLI] memory_store/memory_search: agent-scoped (AgentBuilder + memoryStore), not global');

  // ── 子系统发现（启动可见；Agent 首次 build 时按 allow/deny 实际注册） ──
  try {
    const { discoverSubsystemSpecs } = await import('@octopi-agent/engine/harness/agent/builder.js');
    const { specs, errors } = await discoverSubsystemSpecs();
    if (specs.length > 0) {
      console.log(`[CLI] subsystems discovered: ${specs.map((s) => s.id).join(', ')}`);
    } else {
      console.log('[CLI] subsystems discovered: (none)');
    }
    for (const err of errors) {
      console.warn(`[CLI] subsystem load error at ${err.path}: ${err.error}`);
    }
  } catch (err) {
    console.warn(`[CLI] subsystem discovery failed: ${err instanceof Error ? err.message : String(err)}`);
  }

  // ── Agent Runtime：按配置块挂载 Source（无 enabled 总开关；不写 escalate/agentSignal 即不挂）──
  const arCfg = config.agentRuntime;
  // agentSignal 三态透传（挂载策略在 Gateway：true=挂 false=显式关闭 缺省=委派接线时补挂）
  await gateway.configureAgentRuntime({
    escalate: arCfg?.escalate,
    agentSignal: arCfg?.agentSignal,
  });

  // 渠道条目单源装载（arch/channels-store.md §4 修订）：唯一来源 = ~/.octopi/channels/。
  // octopi.json channels[] 已退役：残留只告警（legacyChannelsNotice），不读取、不留双源。
  const { ChannelStore } = await import(
    '@octopi-agent/engine/harness/activation/channels/store.js'
  );
  const { mergeChannelEntries, legacyChannelsNotice } = await import(
    '@octopi-agent/engine/harness/activation/channels/sources.js'
  );
  const { expandChannelEntryApiKey } = await import(
    '@octopi-agent/engine/config-admin/channel-http.js'
  );
  const channelStore = new ChannelStore(join(getOctopiHome(), 'channels'));
  const storeLoad = channelStore.load();
  for (const bad of storeLoad.errors) {
    console.warn(
      `[CLI] channel file ${bad.path}: ${bad.error} — skipped (fail-loud: fix or remove the file)`,
    );
  }
  const legacyNotice = legacyChannelsNotice((config as { channels?: unknown }).channels);
  if (legacyNotice !== null) {
    console.warn(`[CLI] ${legacyNotice}`);
  }
  // store 条目密钥=引用形态：${ENV}/${cred:} 展开单源（值仅驻内存）
  const channelEntries = mergeChannelEntries(storeLoad.records).entries.map((sourced) => {
    const entry = { ...sourced.entry } as { apiKey?: string };
    if (typeof entry.apiKey === 'string' && entry.apiKey !== '') {
      entry.apiKey = expandChannelEntryApiKey(entry.apiKey, getOctopiHome());
    }
    return { ...sourced, entry: entry as Record<string, unknown> };
  });
  const httpConfig = channelEntries.find((s) => s.entry.type === 'http')?.entry as
    | {
        type?: string;
        apiKey?: string;
        port?: number;
        host?: string;
        path?: string;
        corsOrigins?: string[];
        tenantId?: string;
      }
    | undefined;
  // gateway 进程面覆盖段接线（listen-config.ts）：CLI --port > gateway.* > channels[type=http] > 缺省
  const gatewayOverride = (config as { gateway?: { port?: number; host?: string } }).gateway;
  const listenCfg = resolveListenConfig({
    cliPort: args.port,
    gateway: gatewayOverride,
    http: httpConfig,
    webHost: config.web?.host,
  });
  const listenPort = listenCfg.port;
  // web.host 可作 Gateway HTTP 的缺省（局域网访问两者都要放开）；channels/ http 记录 host 优先
  const listenHostConfig = listenCfg.host;
  if (listenCfg.enabled) {
    const { HttpChannelAdapter } = await import('@octopi-agent/gateway/protocols/http.js');
    const { WebApiRouter } = await import('@octopi-agent/gateway/web/api/router.js');
    const { OnboardingService } = await import('@octopi-agent/gateway/web/api/onboarding.js');
    const { OctopiConfigSchema } = await import('../config-schema/index.js');
    const { resolveListenHost, isLoopbackListenHost } = await import('@octopi-agent/engine/config.js');
    // 配置管理面（arch/config-hot-reload.md）：FileConfigService（IO）+ provider 工厂（带 wireDump）
    const { ConfigApplyService } = await import('@octopi-agent/gateway/gateway/config-apply.js');
    const { FileConfigService } = await import('../config-service.js');
    const { AgentFileAdmin } = await import('../agent-admin.js');
    const { createConfigAuditSink } = await import('../config-audit.js');
    const { detectUnknownConfigKeys, parseConfigPath } = await import('../config-schema/unknown-keys.js');
    const { FileRoleTemplateStore } = await import('../role-template-store.js');
    const { resolveAgentDefinition, normalizeConfigRaw } = await import('../config.js');
    const configService = new FileConfigService({ configPath });
    const configApply = new ConfigApplyService({
      gateway,
      configAdmin: configService,
      providerFactory: (name, pc) =>
        createProviderFromConfig(
          name,
          pc as unknown as import('@octopi-agent/engine/config.js').ModelProviderConfig,
          { wireDump, resolvePluginProvider },
        ),
      agentFiles: new AgentFileAdmin(),
      auditSink: createConfigAuditSink(),
      roleTemplates: new FileRoleTemplateStore(),
      unknownKeys: {
        detect: (raw) => detectUnknownConfigKeys(raw),
        parsePath: (path) => parseConfigPath(path),
      },
      // raw agents[] 条目 → AgentDefinition：与启动解析同规（normalizeConfigRaw 同管线）。
      // rawConfig 为写前预演的 would-be 全量 raw（fail-safe 预构造，见 config-apply）。
      agentDefFactory: (rawEntry, rawConfig) => {
        const normalized = normalizeConfigRaw(rawConfig);
        const entry = normalized.agents.find((a) => a.id === rawEntry.id);
        if (!entry) {
          throw new Error(`agent not found in normalized config: ${String(rawEntry.id)}`);
        }
        return resolveAgentDefinition(entry, normalized);
      },
    });
    // 署名归因：apiKey 闸已验明持钥方 → 审批 confirmedBy 记 credential-backed 身份；
    // 无认证部署退回客户端自报（可仿冒，KNOWN-ISSUES 已声明）
    // ── Web 向导面（§7）：首启（providers 未配置）生成 setup token，URL 只打印终端 ──
    const onboardingSvc = new OnboardingService({
      configPath: configPath ?? join(getOctopiHome(), 'octopi.json'), // NIT-5：同函数权威来源（FileConfigService 同源）
      octopiHome: getOctopiHome(),
      validateConfig: (raw) => {
        void OctopiConfigSchema.parse(raw); // fail-loud：合并后配置必须过 schema（未过则 zod 抛）
      },
      // M-6：向导产物接 ApplyEngine 热应用（L0-L2；新会话即用新配置，免重启）
      // 评审 B2：向导播种的 registry agent 同步 attach 进运行时——
      // 向导在 gateway 启动后经 HTTP 运行，绕过启动装载路径。
      onConfigApplied: async () => {
        await configApply?.applyFromDisk();
        await gateway.syncRegistryAgents();
      },
    });
    // 首启判据（冒烟修正）：脚手架自带占位 providers，「providers 空」永不成立——
    // 真实首启 = 向导没跑过（deploymentMode 缺失，向导独有产物）且 providers 全是占位/无 key。
    // 双条件：老用户（有真 key）不被骚扰；向导跑过的（有 deploymentMode）不再打印。
    const providerEntries = Object.entries(
      (config as { models?: { providers?: Record<string, { apiKey?: unknown }> } }).models?.providers ?? {},
    );
    // M-9：先展开 env 再判（${VAR} 占位但 .env 有值 = 已配置的「.env 派」老用户不误判）
    const expandSimple = (v: unknown): string =>
      String(v ?? '').replace(/\$\{([^}]+)\}/g, (_m, k: string) => process.env[k] ?? '');
    const providersUnconfigured =
      providerEntries.length === 0 ||
      providerEntries.every(([, p]) => !expandSimple(p?.apiKey).trim());
    const wizardRan = typeof (config as { deploymentMode?: unknown }).deploymentMode === 'string';
    if (wizardRan) {
      onboardingSvc.closeWizard(); // B-3：向导跑过的部署关闭写门（loopback 也不再放行）
    }
    if (!wizardRan && providersUnconfigured) {
      const { token } = onboardingSvc.issueSetupToken();
      const webPort = (config as { web?: { port?: number } }).web?.port ?? 8180;
      const webHost = config.web?.host ?? 'localhost';
      // URL 拼接单源在 helpers.setupWizardUrl（serve start 显示面共用）
      const url = setupWizardUrl(token, webPort, webHost);
      console.log(`\n🧙 首启配置向导（Web）：${url}`);
      console.log('   （链接仅打印在此终端，30 分钟内有效；完成配置后自动失效）\n');
    }
    const webApiRouter = new WebApiRouter({
      gateway,
      basePath: '/api/v1',
      configApply,
      approverIdentity: httpConfig?.apiKey ? 'owner' : undefined,
      onboarding: onboardingSvc,
    });
    const listenHost = resolveListenHost(listenHostConfig);
    // SEC-7 边界显式化：无 apiKey 时 console/config API 不设防（checkAuth 放行），
    // 与 `--port` 单独启动同语义；gateway.port 覆盖段使该组合更易撞上，必须出声。
    if (!httpConfig?.apiKey) {
      // B-1（2026-11-18 拍板）：无钥部署按暴露面分级出声（告警放行，不拒绝）——
      // 非回环 = console 对网络敞开且审批匿名，必须大字告警。
      if (isLoopbackListenHost(listenHost)) {
        console.warn(
          '⚠️  Gateway HTTP listener has NO apiKey (channels/ http 记录的 apiKeyRef): console/config API is unauthenticated — local use only, configure an apiKeyRef otherwise.',
        );
      } else {
        console.warn(
          '🚨 Gateway HTTP listener is NETWORK-FACING WITHOUT apiKey (channels/ http 记录的 apiKeyRef): the console is OPEN to anyone who can reach this port and approvals are anonymous (confirmedBy=unauthenticated). Set an apiKeyRef — anyone on the network can drive agents and approve high-risk actions.',
        );
      }
    }
    gateway.registerChannel(new HttpChannelAdapter({
      port: listenPort,
      host: listenHost,
      path: httpConfig?.path ?? '/messages',
      apiKey: httpConfig?.apiKey,
      corsOrigins: httpConfig?.corsOrigins,
      // Web 向导面自鉴权（§7 setup token）+ registry 登录面（①信任模型收口）：
      // 路径单源在 router（gateExemptPathPrefixes），闸门让路给它们自己的凭证关。
      // 不豁免整个 /api/v1，只豁免 router 声明的那几面。
      apiKeyExemptPaths: webApiRouter.gateExemptPathPrefixes(),
      onRequest: (req, res) => webApiRouter.handle(req, res),
      healthExtras: () => ({
        knowledge: gateway.getKnowledgeState(),
        effectPolicy: gateway.getEffectPolicyStatus(),
      }),
      // WS/HTTP registry 身份面（§9.1-3；①信任模型收口 §9.4 方向 a）：
      // X-Registry-Token / auth.registryToken → 租户身份连接；订阅按租户收口。
      // 无 registryToken 且过闸 = 宿主面（闸门保证无头请求必持 console key——
      // 租户不持 key），全量可见是其正确语义。
      // 钩子实现单源在 src/ws-identity-hooks.ts（daemon 接线与测试共用，防接线漂移）
      ...createWsIdentityHooks({
        resolveToken: (token) => gateway.getRegistry()?.resolveToken(token) ?? null,
        getSessionTenant: async (sessionId) => (await gateway.getSession(sessionId))?.tenantId,
        getAgentTenant: agentTenantReader(() => gateway.getRegistry()),
        // A2 host 认证面（2026-11-27）：WS chat 闸的生效模式判据（单源工厂接线）
        getAgentEffectiveMode: (agentId) => gateway.getAgentEffectiveMode(agentId),
        getSessionEffectiveMode: (sessionId) => gateway.getAgentEffectiveModeBySession(sessionId),
      }),
    }), httpConfig?.tenantId ? { tenantId: httpConfig.tenantId } : undefined);
    // builtin 适配器出两种消息 label（http/ws）——bot 归属锚逐 label 补齐
    if (httpConfig?.tenantId) {
      gateway.setChannelTenant('ws', httpConfig.tenantId);
    }
  }

  // 插件 Channel 装配（channels[].plugin → 命名贡献工厂）：与 HttpChannelAdapter
  // 同生命周期（gateway start/stop 驱动 adapter.start/stop）。fail-closed：引用未注册
  // 贡献、工厂返回坏形状、未知内置类型都在启动时报真实原因，不静默丢弃。
  // 条目唯一来源 = ~/.octopi/channels/（单源装载在前；octopi.json channels[] 已退役）。
  {
    const { createChannelAdapterFromConfig } = await import('@octopi-agent/engine/config.js');
    for (const sourced of channelEntries) {
      const entry = sourced.entry as {
        type?: string;
        plugin?: string;
        name?: string;
        apiKey?: string;
        options?: Record<string, unknown>;
        tenantId?: string;
      };
      if (entry.plugin === undefined) {
        if (entry.type === undefined) {
          throw new Error('Channel: exactly one of type | plugin must be set');
        }
        if (entry.type !== 'http') {
          throw new Error(
            `Channel type "${entry.type}" is not supported (built-ins: http); use "plugin" for plugin channels`,
          );
        }
        continue;
      }
      // 多用户 IM 通道 + dmScope main/缺省 = 全体发送者共享一个会话，显式告警
      if ((config.session?.dmScope ?? 'main') === 'main') {
        console.warn(
          `[CLI] channel "${entry.plugin}": session.dmScope is "main" — all senders share one session; set "per-conversation" (IM groups) or "per-peer" for multi-user deployments`,
        );
      }
      const adapter = await createChannelAdapterFromConfig(entry as never, (ref) =>
        gateway.resolvePluginChannelFactory(ref),
      );
      gateway.registerChannel(adapter, entry.tenantId ? { tenantId: entry.tenantId } : undefined);
      console.log(`[CLI] Registered channel: ${adapter.name} (plugin:${entry.plugin})`);
      // 改名即换注册键/消息 label：无隐式迁移，显式告警避免旧键引用静默失联（finding：rename 无提示）
      if (entry.name !== undefined && entry.name !== entry.plugin) {
        console.warn(
          `[CLI] channel "${entry.plugin}" is named "${entry.name}" — bindings/jobs must key by the instance name; renaming an existing unnamed entry orphans references keyed by "${entry.plugin}" (manual migration, no implicit rewrite)`,
        );
      }
    }
  }

  // 事件循环停滞看门狗（2026-10-28 事故的自检器官）：worker 侧检测停滞 + 自动栈采样，
  // 报告落 <OCTOPI_HOME>/logs/loop-watchdog.jsonl；阈值经 observability.loopWatchdog 配置
  const loopWatchdog = startLoopWatchdog(config.observability?.loopWatchdog);

  const shutdown = async () => {
    console.log('\n[CLI] Shutting down...');
    loopWatchdog.stop();
    await gateway.stop();
    removePidFile();
    process.exit(0);
  };

  process.on('SIGINT', shutdown);
  process.on('SIGTERM', shutdown);

  writePidFile({
    pid: process.pid,
    config: configPath ?? join(getOctopiHome(), 'octopi.json'),
    port: listenCfg.enabled ? listenPort : undefined,
    startedAt: new Date().toISOString(),
  });

  // T2 registry 桥（arch/multi-tenancy.md §4）：registry 托管 agent → 物化 + 可跑定义。
  // 每次物化现读配置盘（热更可见；与 ConfigApplyService 同一 FileConfigService 语义）。
  {
    const { createRegistryAgentBridge } = await import('../registry-bridge.js');
    const { FileConfigService } = await import('../config-service.js');
    const rawSource = new FileConfigService({ configPath });
    gateway.setRegistryAgentBridge(
      createRegistryAgentBridge({ getRawConfig: () => rawSource.read().raw }),
    );
    // E1 评审 MAJOR-2/3：model 引用软校验 resolver 由装配面注入——共享工厂
    // createModelRefResolver（resolveModelConfig 单源，raw 现取热更可见）
    const { createModelRefResolver, createModelSupplierCatalog } = await import(
      '@octopi-agent/engine/config.js'
    );
    gateway.attachRegistryModelRefResolver(
      createModelRefResolver(() => {
        const raw = rawSource.read().raw as {
          models?: import('@octopi-agent/engine/config.js').ModelsConfig;
          defaults?: import('@octopi-agent/engine/config.js').Defaults;
        };
        return { models: raw.models, defaults: raw.defaults };
      }),
    );
    // E3 收尾补丁：offering 的 providerRef/modelId 必须落在 L1 models.providers 上
    // （flattenModels 单源；目录面板下拉的可选值也来自同一清单）
    gateway.attachRegistryModelSupplierCatalog(
      createModelSupplierCatalog(() => {
        const raw = rawSource.read().raw as {
          models?: import('@octopi-agent/engine/config.js').ModelsConfig;
        };
        return { models: raw.models };
      }),
    );
  }

  await gateway.start();
}
