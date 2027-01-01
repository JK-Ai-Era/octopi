/**
 * CLI Web UI 命令
 */

import { resolve } from 'node:path';
import { existsSync, readFileSync } from 'node:fs';
import { networkInterfaces } from 'node:os';
import type { CliArgs } from './args.js';
import {
  isLanHost,
  resolveListenHost,
  type NetworkHostConfig,
} from '@octopi-agent/engine/config.js';
import { ensureDaemonConfig } from './daemon.js';
import { getOctopiHome } from '@octopi-agent/engine/paths.js';
import { readHttpChannelEntry } from '@octopi-agent/engine/config-admin/channel-http.js';
import {
  findWebDist,
  startWebUi,
  stopWebUi,
  readWebUiPidRecord,
  writeWebUiPidFile,
  removeWebUiPidFile,
} from './helpers.js';
import { findPidOnPort, isProcessAlive } from './process-utils.js';
import {
  DEFAULT_GIT_STATUS_POLL_SECONDS,
  isValidGitStatusPollSeconds,
} from '../config-schema/webui.js';

export interface WebUiStartOptions {
  /** soft: 失败只警告，不 process.exit（供 serve start 使用） */
  soft?: boolean;
  /** CLI `--port` 覆盖（仅 webui 子命令传入；优先于配置 web.port） */
  port?: number;
}

/** Web UI 默认监听端口 */
const DEFAULT_WEBUI_PORT = 8180;

/** 旧版默认与常见 vite dev 端口（认领未写入 pid 文件的实例） */
const LEGACY_VITE_PORTS = [5173, 5174, 4173] as const;

/** 轻量读取配置（web 段 + 网关 http 端口），避免 loadConfig 重复打日志/强校验 */
function readConfigWebSettings(configPath?: string): {
  dir?: string;
  host?: NetworkHostConfig;
  port?: number;
  gatewayPort?: number;
  gitStatusPollSeconds?: number;
  gatewayUrl?: string;
  gatewayApiKey?: string;
  deploymentMode?: string;
  language?: string;
  /** 实际找到的配置文件路径（传给 serve-webui 每请求重读 deploymentMode/language） */
  resolvedPath?: string;
} {
  try {
    let filePath: string;
    if (configPath) {
      filePath = resolve(configPath);
    } else if (existsSync(resolve('./octopi.json'))) {
      filePath = resolve('./octopi.json');
    } else {
      filePath = resolve(getOctopiHome(), 'octopi.json');
    }
    if (!existsSync(filePath)) return { resolvedPath: filePath };
    const raw = JSON.parse(readFileSync(filePath, 'utf-8')) as {
      web?: { dir?: unknown; host?: unknown; port?: unknown; gitStatusPollSeconds?: unknown; gatewayUrl?: unknown };
      deploymentMode?: unknown;
      language?: unknown;
      channels?: unknown;
      gateway?: unknown;
    };
    const dir = typeof raw.web?.dir === 'string' && raw.web.dir.trim() ? raw.web.dir.trim() : undefined;
    const host = typeof raw.web?.host === 'string' && raw.web.host.trim()
      ? (raw.web.host.trim() as NetworkHostConfig)
      : undefined;
    const port = typeof raw.web?.port === 'number' ? raw.web.port : undefined;
    const poll = raw.web?.gitStatusPollSeconds;
    if (poll !== undefined && !isValidGitStatusPollSeconds(poll)) {
      // 存在但非法：明确告警而非静默回落——另一入口 `octopi serve start` 走硬校验
      // 拒启，两条入口不能一个吵一个静；生效值另在启动日志打印（webuiStartCommand）。
      console.warn(
        `⚠️  web.gitStatusPollSeconds 非法（${JSON.stringify(poll)}），忽略并使用默认 ${DEFAULT_GIT_STATUS_POLL_SECONDS}s`,
      );
    }
    // http 渠道来源 = channels/ 真源（octopi.json channels[] 已退役不读——退役键里的
    // apiKey 已不被强制，注入浏览器只会造成认证失败并把死钥回显进页面）
    const httpEntry = readHttpChannelEntry(getOctopiHome()).entry;
    // 与 daemon 监听同序：gateway.port（进程面覆盖）> channels/ http 记录 port（listen-config.ts）
    const gatewayOverridePort =
      raw.gateway && typeof raw.gateway === 'object' && typeof (raw.gateway as { port?: unknown }).port === 'number'
        ? (raw.gateway as { port: number }).port
        : undefined;
    const gatewayPort =
      gatewayOverridePort ?? (typeof httpEntry?.port === 'number' ? httpEntry.port : undefined);
    const gatewayUrl =
      typeof raw.web?.gatewayUrl === 'string' && raw.web.gatewayUrl.trim()
        ? raw.web.gatewayUrl.trim().replace(/\/$/, '')
        : undefined;
    // §7b 三层①：仅本机部署下发控制台钥匙（web.host localhost）；lan/0.0.0.0 不注入防公网泄漏
    const webHostIsLocal = host === undefined || host === 'localhost' || host === 'local';
    const gatewayApiKey =
      webHostIsLocal && typeof httpEntry?.apiKey === 'string' && httpEntry.apiKey && !httpEntry.apiKey.includes('${')
        ? httpEntry.apiKey
        : undefined;
    return {
      dir,
      host,
      port: isValidPort(port) ? port : undefined,
      gatewayPort: isValidPort(gatewayPort) ? gatewayPort : undefined,
      gitStatusPollSeconds: isValidGitStatusPollSeconds(poll) ? poll : undefined,
      gatewayUrl,
      gatewayApiKey,
      deploymentMode: typeof raw.deploymentMode === 'string' && raw.deploymentMode ? raw.deploymentMode : undefined,
      language: typeof raw.language === 'string' && raw.language ? raw.language : undefined,
      resolvedPath: filePath,
    };
  } catch {
    return {};
  }
}

function isValidPort(port: number | undefined): port is number {
  return typeof port === 'number' && Number.isInteger(port) && port >= 1 && port <= 65535;
}

/**
 * 解析 Web UI 监听端口：CLI `--port` > 配置 `web.port` > 默认 8180
 *
 * 下方几个单字段访问器（本函数、`readConfigWebDir`、`readGatewayPort`、
 * `readGitStatusPollSeconds`）都只是 `readConfigWebSettings` 的薄投影：生产路径
 * 直接取整个 settings 对象（`startWebUi` → `webConfigScript`），这些投影存在是为
 * 测试提供单点入口。**不要因为"生产无调用方"删掉它们**——收回导出只会逼测试绕过
 * 公开面或丢掉按字段的边界覆盖，行为与维护成本都不会变好。
 *
 * @param configPath 配置文件路径（缺省按 cwd / OCTOPI_HOME 查找）
 * @param override CLI 传入的端口（非法值忽略，回落配置/默认）
 * @returns 监听端口
 */
export function resolveWebUiPort(configPath?: string, override?: number): number {
  if (isValidPort(override)) return override;
  return readConfigWebSettings(configPath).port ?? DEFAULT_WEBUI_PORT;
}

/**
 * 解析 WebUI 实际监听地址（供探测用；`web.host` 缺省/通配时回落回环）。
 *
 * 探测必须打到真正在听的地址：`web.host` 配成具体 IP 或主机名时 WebUI 只绑那个地址，
 * 写死 127.0.0.1 会 100% 误判「未启动」。
 *
 * @param configPath - 配置文件路径
 * @returns 监听地址（可直接用于构造 URL）
 */
export function resolveWebUiProbeHost(configPath?: string): string {
  return resolveListenHost(readConfigWebSettings(configPath).host);
}

/** 读取配置中的 web.dir */
function readConfigWebDir(configPath?: string): string | undefined {
  return readConfigWebSettings(configPath).dir;
}

/**
 * 读取网关 HTTP 监听端口（`channels[type=http].port`）
 *
 * 供 serve-webui 下发 `/octopi-config.js`；缺省 undefined 时前端回落默认 18180。
 *
 * @param configPath 配置文件路径（缺省按 cwd / OCTOPI_HOME 查找）
 * @returns 合法端口号，配置缺失/非法时为 undefined
 */
export function readGatewayPort(configPath?: string): number | undefined {
  return readConfigWebSettings(configPath).gatewayPort;
}

/**
 * 读取 WebUI Git 页签轮询间隔（`web.gitStatusPollSeconds`）
 *
 * 供 serve-webui 下发 `/octopi-config.js`；缺省 undefined 时前端回落默认 5s。
 *
 * @param configPath 配置文件路径（缺省按 cwd / OCTOPI_HOME 查找）
 * @returns 0..3600 的整数秒（0 = 仅手动），配置缺失/非法时为 undefined
 */
export function readGitStatusPollSeconds(configPath?: string): number | undefined {
  return readConfigWebSettings(configPath).gitStatusPollSeconds;
}

/** 探测本机局域网 IPv4（用于启动提示） */
function firstLanIPv4(): string | null {
  try {
    const ifaces = networkInterfaces();
    for (const entries of Object.values(ifaces)) {
      for (const entry of entries ?? []) {
        if (entry.family === 'IPv4' && !entry.internal) return entry.address;
      }
    }
  } catch {
    /* ignore */
  }
  return null;
}

/** 探测疑似 Web UI 实例：先查期望端口（配置/默认），再查旧版与常见 vite 端口 */
export function findPidOnVitePorts(expectedPort?: number): { pid: number; port: number } | null {
  const ports = [expectedPort ?? DEFAULT_WEBUI_PORT, ...LEGACY_VITE_PORTS];
  const seen = new Set<number>();
  for (const port of ports) {
    if (seen.has(port)) continue;
    seen.add(port);
    const pid = findPidOnPort(port);
    if (pid && isProcessAlive(pid)) return { pid, port };
  }
  return null;
}

/**
 * WebUI 身份指纹：`/octopi-config.js`（public/ 提供，vite dev 与 dist 静态同款）
 * 内容必含 `__OCTOPI_GATEWAY__`（静态回退置 null，serve-webui 动态下发改写为端口）。
 */
const WEBUI_IDENTITY_MARKER = '__OCTOPI_GATEWAY__';

/** 探测结果：区分「还没起来」与「端口上是别人的东西」——两者的下一步动作不同 */
export type WebUiProbeResult = 'ours' | 'absent' | 'foreign';

/**
 * 探测端口上是否为我们的 WebUI（身份指纹：GET /octopi-config.js 含 __OCTOPI_GATEWAY__）。
 *
 * `waitMs` 用于**刚启动**的判断：`startWebUi` 是 spawnDetached 后立即返回，子进程绑定端口
 * 需要时间——Windows 上首次启动 Node 子进程常超过 1 秒，一次 1.5s 的探测会把「正在启动」
 * 误判成「未启动」。处等待期内按 150ms 轮询，进程真正起来后才会 200。
 *
 * @param port - WebUI 端口
 * @param opts.waitMs - 最长等待时长（默认 0 = 单次探测）
 * @returns 探测结论
 */
export async function probeWebUiState(
  port: number,
  opts: { waitMs?: number; host?: string } = {},
): Promise<WebUiProbeResult> {
  const deadline = Date.now() + (opts.waitMs ?? 0);
  const host = normalizeProbeHost(opts.host);
  // 见到的「有响应但不是我们」：连接成功说明端口有人在听，重试不会变成本实例
  let sawResponse = false;
  const attempt = async (): Promise<WebUiProbeResult> => {
    try {
      const res = await fetch(`http://${host}:${port}/octopi-config.js`, {
        signal: AbortSignal.timeout(1500),
      });
      sawResponse = true;
      if (!res.ok) return 'foreign';
      return (await res.text()).includes(WEBUI_IDENTITY_MARKER) ? 'ours' : 'foreign';
    } catch {
      // 连接拒绝/超时/非 HTTP 服务：此刻还不能证明端口上有什么
      return 'absent';
    }
  };
  for (;;) {
    const r = await attempt();
    if (r === 'ours') return 'ours';
    if (Date.now() >= deadline) return sawResponse ? 'foreign' : 'absent';
    await new Promise((r) => setTimeout(r, 150));
  }
}

/**
 * 布尔便捷包装（只关心「能不能用」的调用点用这个）。
 *
 * @param port - WebUI 端口
 * @param opts.waitMs - 最长等待时长
 * @param opts.host - 实际监听地址
 * @returns 是否确认为我们的 WebUI
 */
export async function probeWebUiIdentity(
  port: number,
  opts: { waitMs?: number; host?: string } = {},
): Promise<boolean> {
  return (await probeWebUiState(port, opts)) === 'ours';
}

/**
 * 把监听地址折算成可探测地址：通配监听（0.0.0.0 / ::）回落回环，IPv6 加方括号。
 *
 * @param host - 监听地址（undefined = 缺省回环）
 * @returns 用于构造 URL 的 host 片段
 */
function normalizeProbeHost(host?: string): string {
  const h = (host ?? '').trim();
  if (!h || h === '0.0.0.0' || h === '::' || h === '::0') return '127.0.0.1';
  if (h === '::1') return '[::1]';
  // 已是 IPv6 字面量（含冒号且未带括号）：加方括号
  if (h.includes(':') && !h.startsWith('[')) return `[${h}]`;
  return h;
}

/**
 * 发现未被 webui.pid 跟踪的端口占用者，并用 HTTP 指纹判定其身份。
 *
 * @param expectedPort - 期望端口（配置/默认），缺省 8180
 * @returns kind='webui' 可认领的 WebUI 实例；kind='foreign' 占用端口的陌生进程；null 无占用
 */
export async function findUntrackedWebUiInstance(
  expectedPort?: number,
): Promise<{ kind: 'webui' | 'foreign'; pid: number; port: number } | null> {
  const hit = findPidOnVitePorts(expectedPort);
  if (!hit) return null;
  return { ...(await probeWebUiIdentity(hit.port) ? { kind: 'webui' } : { kind: 'foreign' }), ...hit };
}

export async function webuiStartCommand(
  configPath?: string,
  options?: WebUiStartOptions,
): Promise<void> {
  const soft = options?.soft === true;
  const existing = readWebUiPidRecord();
  if (existing && isProcessAlive(existing.pid)) {
    console.log(`⚠️  Web UI is already running (PID: ${existing.pid})`);
    if (existing.dir) console.log(`   Directory: ${existing.dir}`);
    console.log(`\nUse 'octopi webui restart' to restart.`);
    return;
  }

  // pid 文件缺失/失效，但端口上已有监听：先验身份再定性（不把陌生进程误认成 WebUI）
  const port = resolveWebUiPort(configPath, options?.port);
  const untracked = await findUntrackedWebUiInstance(port);
  if (untracked?.kind === 'foreign') {
    console.error(`❌ Port ${untracked.port} is occupied by PID ${untracked.pid} (not the Web UI) — cannot start Web UI.`);
    console.error('   Free the port (stop that process) or set a different "web.port".');
    if (soft) return;
    process.exit(1);
  }
  if (untracked) {
    console.log(`⚠️  Web UI appears already running on port ${untracked.port} (PID: ${untracked.pid})`);
    console.log('   Not tracked in ~/.octopi/webui.pid (started outside CLI?)');
    if (soft) return;
    console.log(`\nUse 'octopi webui stop' to stop it, then start again.`);
    process.exit(1);
  }

  removeWebUiPidFile();

  const webSettings = readConfigWebSettings(configPath);
  const configWebDir = webSettings.dir;
  const webHost = webSettings.host;
  const webDist = findWebDist(configPath, configWebDir);
  if (!webDist) {
    if (soft) {
      console.warn('⚠️  Web UI dist not found, skipping Web UI');
      console.warn('   Set "web.dir" in config, $OCTOPI_WEB_DIR, or install @octopi-agent/webui');
      return;
    }
    console.error('❌ Web UI dist not found. Searched:');
    console.error('   - $OCTOPI_WEB_DIR (if set)');
    console.error('   - Config "web.dir" (if set)');
    console.error('   - node_modules/@octopi-agent/webui/dist');
    console.error('   - packages/webui/dist (monorepo)');
    console.error('   - ~/.octopi/web/dist');
    process.exit(1);
  }

  // Static server must bind IPv4 127.0.0.1 for local (Windows `localhost` may be IPv6-only)
  const listenHost = resolveListenHost(webHost);
  const lanOpen = isLanHost(webHost);

  const pid = startWebUi(webDist, {
    hostArg: listenHost,
    port,
    gatewayPort: webSettings.gatewayPort,
    gitStatusPollSeconds: webSettings.gitStatusPollSeconds,
    gatewayBaseUrl: webSettings.gatewayUrl,
    consoleApiKey: webSettings.gatewayApiKey, // §7b：仅本机部署（readConfigWebSettings 已判 localhost）
    deploymentMode: webSettings.deploymentMode,
    language: webSettings.language,
    configPath: webSettings.resolvedPath,
  });
  if (!pid) {
    if (soft) {
      console.warn('⚠️  Failed to start Web UI static server. Gateway continues without it.');
      console.warn(`   Dist: ${webDist}`);
      return;
    }
    console.error('❌ Failed to start Web UI');
    console.error(`   Dist: ${webDist}`);
    process.exit(1);
  }

  writeWebUiPidFile(pid, { dir: webDist, host: webHost });
  console.log(`✅ Web UI started (PID: ${pid})`);
  console.log(`   Dist:   ${webDist}`);
  if (lanOpen) {
    const lanIp = firstLanIPv4();
    console.log(`   Access: LAN (host=${listenHost})`);
    if (lanIp) console.log(`   URL:    http://${lanIp}:${port}`);
    console.log('   Note:   Gateway 也需 channels[].host/web.host 为 "lan"，局域网客户端才能连上 API');
  } else {
    console.log(`   Access: local only (host=${listenHost})`);
    console.log(`   URL:    http://${listenHost === '0.0.0.0' ? '127.0.0.1' : listenHost}:${port}`);
  }
  console.log(
    `   Git poll: ${webSettings.gitStatusPollSeconds ?? DEFAULT_GIT_STATUS_POLL_SECONDS}s (${webSettings.gitStatusPollSeconds !== undefined ? 'config' : 'default'}, 0=不自动轮询)`,
  );
  console.log(`\nUse 'octopi webui stop' to stop, 'octopi webui status' to check.`);

  // spawn 后父进程必须退出：Windows 上残留事件柄/Job 会让 CLI 挂住，
  // 外层工具超时后 taskkill 整棵 shell（表现为执行“被杀掉”）。
  if (!soft) {
    process.exit(0);
  }
}

export async function webuiStopCommand(configPath?: string): Promise<void> {
  const record = readWebUiPidRecord();
  let pid = record?.pid;
  let source: 'pidfile' | 'port' | 'none' = pid ? 'pidfile' : 'none';

  if (!pid || !isProcessAlive(pid)) {
    if (pid) {
      console.log('ℹ️  Web UI process is not running. Cleaning up PID file.');
      removeWebUiPidFile();
      pid = undefined;
    }
    const untracked = await findUntrackedWebUiInstance(resolveWebUiPort(configPath));
    if (untracked?.kind === 'foreign') {
      // 端口上的陌生进程不是 WebUI：拒绝误杀，fail loud
      console.error(`❌ Port ${untracked.port} is held by PID ${untracked.pid} (not the Web UI) — refusing to kill it.`);
      console.error('   Free the port yourself, or stop that process in its own terminal.');
      process.exit(1);
    }
    if (untracked) {
      pid = untracked.pid;
      source = 'port';
      console.log(`ℹ️  Adopting untracked Web UI on port ${untracked.port} (PID: ${untracked.pid})`);
    }
  }

  if (!pid) {
    console.log('ℹ️  No Web UI instance found.');
    console.log('   CLI tracks ~/.octopi/webui.pid; it also probes the configured port (default 8180) and legacy 5173/5174/4173.');
    console.log('   Manually started vite outside those ports must be stopped in its own terminal.');
    return;
  }

  console.log(`🛑 Stopping Web UI (PID: ${pid})...`);
  if (record?.dir) console.log(`   Directory: ${record.dir}`);
  if (source === 'port') console.log('   Source:    dev port probe');
  await stopWebUi(pid);
  removeWebUiPidFile();
  if (!isProcessAlive(pid)) {
    console.log('✅ Web UI stopped.');
  } else {
    console.warn(`⚠️  Web UI PID ${pid} may still be running`);
  }
}

export async function webuiRestartCommand(configPath?: string, options?: WebUiStartOptions): Promise<void> {
  await webuiStopCommand(configPath);
  await new Promise((r) => setTimeout(r, 500));
  await webuiStartCommand(configPath, options);
}

export async function webuiStatusCommand(configPath?: string): Promise<void> {
  const record = readWebUiPidRecord();
  const pid = record?.pid;
  const untracked = await findUntrackedWebUiInstance(resolveWebUiPort(configPath));
  const portHit = untracked ? { pid: untracked.pid, port: untracked.port } : null;
  const foreignLabel = untracked?.kind === 'foreign' ? ' (not the Web UI)' : '';

  if (!pid) {
    console.log('ℹ️  No Web UI instance found in ~/.octopi/webui.pid.');
    if (untracked && isProcessAlive(untracked.pid)) {
      console.log(`   But port ${untracked.port} is LISTENING (PID: ${untracked.pid})${foreignLabel} — started outside CLI?`);
    }
    const configWebDir = readConfigWebDir(configPath);
    const webDist = findWebDist(configPath, configWebDir);
    if (webDist) console.log(`   Detected Web UI dist (not started via CLI): ${webDist}`);
    return;
  }

  const alive = isProcessAlive(pid);
  console.log(`\n🌐 Web UI Status\n`);
  console.log(`  PID:       ${pid}`);
  console.log(`  Status:    ${alive ? '🟢 Running' : '🔴 Stopped'}`);
  if (record.dir) console.log(`  Directory: ${record.dir}`);
  if (record.host) {
    const lanOpen = record.host === 'lan' || (record.host !== 'local' && record.host !== 'localhost' && record.host !== '127.0.0.1');
    console.log(`  Host:      ${record.host} (${lanOpen ? 'LAN' : 'local only'})`);
  }
  if (record.startedAt) console.log(`  Started:   ${record.startedAt}`);
  if (portHit) console.log(`  Port:      ${portHit.port} (PID ${portHit.pid})${foreignLabel}`);
  console.log();

  if (!alive) {
    console.log('  ⚠️  Process is not running. PID file is stale.');
    if (portHit && portHit.pid !== pid && isProcessAlive(portHit.pid)) {
      console.log(`     Another process holds port ${portHit.port} (PID ${portHit.pid})${foreignLabel}.`);
    }
    console.log(`     Run 'octopi webui start' to start a new instance.\n`);
  }
}

export async function webuiCommand(args: CliArgs): Promise<void> {
  const configPath = await ensureDaemonConfig(args);
  switch (args.subcommand) {
    case 'start':
      await webuiStartCommand(configPath, { port: args.port });
      break;
    case 'stop':
      await webuiStopCommand(configPath);
      break;
    case 'restart':
      await webuiRestartCommand(configPath, { port: args.port });
      break;
    case 'status':
      await webuiStatusCommand(configPath);
      break;
    case undefined:
      console.log('💡 Tip: Use "octopi webui start" to start Web UI.\n');
      await webuiStartCommand(configPath, { port: args.port });
      break;
    default:
      console.error(`Unknown webui subcommand: ${args.subcommand}`);
      console.error('Valid subcommands: start, stop, restart, status');
      process.exit(1);
  }
  // 所有 webui 子命令收尾强制退出，避免 import/spawn 句柄拖住进程
  process.exit(0);
}
