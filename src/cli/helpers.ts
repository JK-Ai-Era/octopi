/**
 * CLI 共用工具
 */

import { resolve, dirname, join } from 'node:path';
import { readFileSync, writeFileSync, unlinkSync, existsSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { getOctopiHome } from '@octopi-agent/engine/paths.js';
import { readPidFile } from './daemon.js';
import { readHttpChannelEntry } from '@octopi-agent/engine/config-admin/channel-http.js';
import {
  isProcessAlive,
  killProcess,
  spawnDetached,
} from './process-utils.js';

/** Web UI PID 文件记录（兼容旧版纯数字 PID） */
export interface WebUiPidRecord {
  pid: number;
  dir?: string;
  /** 启动时的 web.host（local / lan / IP） */
  host?: string;
  startedAt?: string;
}

/** CLI 包根目录（source: src/cli → 仓库根；dist: dist/cli → 包根） */
function getCliPackageRoot(): string {
  const here = dirname(fileURLToPath(import.meta.url));
  return resolve(here, '..', '..');
}

function hasIndexHtml(dir: string): boolean {
  return existsSync(join(dir, 'index.html'));
}

/** 目录若本身是预构建 dist，或其下有 dist/，返回 dist 路径（排除 Vite 源码根） */
function asDistDir(dir: string): string | null {
  if (!existsSync(dir)) return null;
  const nested = join(dir, 'dist');
  if (hasIndexHtml(nested)) return nested;
  // 明确的 dist（无 vite 源码标志）
  const looksLikeSource =
    existsSync(join(dir, 'vite.config.ts')) ||
    existsSync(join(dir, 'vite.config.js')) ||
    existsSync(join(dir, 'package.json'));
  if (hasIndexHtml(dir) && !looksLikeSource) return dir;
  return null;
}

/**
 * 解析预构建 WebUI dist（产品形态：静态托管，不启 Vite）
 *
 * 查找顺序（显式优先）：
 * 1. $OCTOPI_WEB_DIR（可指向 dist 或包根）
 * 2. 配置 web.dir
 * 3. node_modules/@octopi-agent/webui/dist（npm 依赖 — 方案 B）
 * 4. monorepo packages/webui/dist
 * 5. ~/.octopi/web/dist
 */
export function findWebDist(
  configPath?: string,
  configWebDir?: string,
): string | null {
  const candidates: string[] = [];

  if (process.env.OCTOPI_WEB_DIR) {
    candidates.push(resolve(process.env.OCTOPI_WEB_DIR));
  }
  if (configWebDir) {
    candidates.push(resolve(configWebDir));
  }
  if (configPath) {
    candidates.push(resolve(dirname(resolve(configPath)), 'web'));
    candidates.push(resolve(dirname(resolve(configPath)), 'packages', 'webui'));
  }

  const root = getCliPackageRoot();
  // published: octopi-agent/node_modules/@octopi-agent/webui/dist
  candidates.push(resolve(root, 'node_modules', '@octopi-agent', 'webui'));
  candidates.push(resolve(root, 'node_modules', '@octopi-agent', 'webui', 'dist'));
  // monorepo workspace link
  candidates.push(resolve(root, 'packages', 'webui'));
  candidates.push(resolve(root, 'packages', 'webui', 'dist'));
  candidates.push(resolve(getOctopiHome(), 'web'));
  candidates.push(resolve(process.cwd(), 'node_modules', '@octopi-agent', 'webui'));
  candidates.push(resolve(process.cwd(), 'packages', 'webui'));

  for (const candidate of candidates) {
    const dist = asDistDir(candidate);
    if (dist) return dist;
  }
  return null;
}

/** @deprecated use {@link findWebDist} — product serves prebuilt dist */
export function findWebDir(
  configPath?: string,
  configWebDir?: string,
): string | null {
  return findWebDist(configPath, configWebDir);
}

export interface StartWebUiOptions {
  /** listen host（local → 127.0.0.1，lan → 0.0.0.0） */
  hostArg?: string;
  /** listen port（默认 8180） */
  port?: number;
  /** 网关端口：透传给 serve-webui 动态下发 /octopi-config.js（缺省不下发） */
  gatewayPort?: number;
  /** Git 页签轮询间隔（秒）：透传给 serve-webui 下发（缺省不下发，前端回落默认） */
  gitStatusPollSeconds?: number;
  /** web.gatewayUrl：显式网关地址下发（§7b 跨域/反代形态；缺省不下发走同 hostname） */
  gatewayBaseUrl?: string;
  /** 控制台钥匙下发（§7b 三层①：仅 web.host=localhost 时传入；0.0.0.0 不注入防公网泄漏） */
  consoleApiKey?: string;
  /** 部署模式（②③模式 webui 需登录；personal 免登录） */
  deploymentMode?: string;
  /** 配置语言（UI 文案语言对齐——评审 m9） */
  language?: string;
  /** 配置文件路径：serve-webui 按请求重读 deploymentMode/language（向导写盘后免重启生效） */
  configPath?: string;
}

/**
 * 按请求从配置文件读取「会变」的 WebUI 设置（deploymentMode / language）。
 *
 * 为什么每次请求读盘：这两个值由 Web 向导在 serve-webui 已启动之后写入 octopi.json，
 * 启动期 argv 快照永远落后一份（真机复现：向导选出组织模式后整页 reload，登录闸仍按
 * 启动期的 personal 判定，直接进了个人模式）。读盘失败/无路径时回落启动期快照。
 *
 * @param startup - 启动期 argv 快照（兜底）
 * @param configPath - 配置文件路径（undefined = 只认启动期快照）
 * @returns 生效的 deploymentMode / language（读到的空字段 = 该字段缺失，不回落旧值）
 */
export function liveWebSettings(
  startup: { deploymentMode?: string; language?: string },
  configPath: string | undefined,
): { deploymentMode?: string; language?: string } {
  if (!configPath) return { ...startup };
  let raw: { deploymentMode?: unknown; language?: unknown };
  try {
    raw = JSON.parse(readFileSync(configPath, 'utf-8')) as typeof raw;
  } catch {
    // 文件缺失/损坏：回落启动期快照（不把「读不到」当成「已清空」）
    return { ...startup };
  }
  return {
    ...(typeof raw.deploymentMode === 'string' && raw.deploymentMode ? { deploymentMode: raw.deploymentMode } : {}),
    ...(typeof raw.language === 'string' && raw.language ? { language: raw.language } : {}),
  };
}

/**
 * 组装 serve-webui 的 argv（纯函数，供测试锁定 0 哨兵语义）。
 *
 * @param distDir - WebUI dist 目录（argv[2]）
 * @param options - host/port/gatewayPort/gitStatusPollSeconds 透传项
 * @returns distDir 之后的 argv 段
 */
export function webUiServeArgs(distDir: string, options?: StartWebUiOptions): string[] {
  const args = [distDir];
  if (options?.hostArg) args.push('--host', options.hostArg);
  if (options?.port) args.push('--port', String(options.port));
  if (options?.gatewayPort) args.push('--gateway-port', String(options.gatewayPort));
  // `!== undefined` 是 0 哨兵的保命线：0 = 不自动轮询，truthy 判断会把它静默吞掉
  if (options?.gitStatusPollSeconds !== undefined) {
    args.push('--git-status-poll-seconds', String(options.gitStatusPollSeconds));
  }
  if (options?.gatewayBaseUrl) args.push('--gateway-base-url', options.gatewayBaseUrl);
  // M-7：apiKey 不进 argv（ps 可见）——走 env，spawnDetached 注入
  if (options?.deploymentMode) args.push('--deployment-mode', options.deploymentMode);
  if (options?.language) args.push('--language', options.language);
  // 配置文件路径：serve-webui 每请求重读 deploymentMode/language（向导写盘后免重启生效）
  if (options?.configPath) args.push('--config-path', options.configPath);
  return args;
}

export function startWebUi(distDir: string, options?: StartWebUiOptions): number | null {
  const serveJs = join(getCliPackageRoot(), 'dist', 'cli', 'serve-webui.js');
  const entry = existsSync(serveJs)
    ? serveJs
    : join(dirname(fileURLToPath(import.meta.url)), 'serve-webui.js');
  if (!existsSync(entry)) return null;
  return spawnDetached(process.execPath, [entry, ...webUiServeArgs(distDir, options)], {
    cwd: distDir,
    // M-7：控制台钥匙经 env 传递（argv 对本机所有用户可见）
    env: options?.consoleApiKey
      ? { ...process.env, OCTOPI_CONSOLE_API_KEY: options.consoleApiKey }
      : process.env,
  });
}

export async function stopWebUi(pid: number): Promise<void> {
  await killProcess(pid, { timeoutMs: 3000 });
}

/**
 * `/octopi-config.js` 响应体：把网关连接面运行时下发给前端（§7b）。
 *
 * 唯一真相源是 `octopi.json`——serve-webui 启动时读取，前端加载本脚本后
 * 优先使用其中的值，构建期兜底仅作回退。`apiKey` 仅本机部署下发
 * （web.host=localhost；绑 0.0.0.0 不注入，防公网泄漏）。
 *
 * @param opts.port 网关端口；undefined 时前端走默认
 * @param opts.baseUrl 显式网关地址（web.gatewayUrl；缺省同 hostname+port）
 * @param opts.consoleApiKey 控制台钥匙（仅本机部署下发）
 * @returns JavaScript 赋值语句
 */
export function gatewayConfigScript(
  opts: {
    port?: number;
    baseUrl?: string;
    consoleApiKey?: string;
  } = {},
): string {
  const payload: Record<string, unknown> = {};
  if (opts.port !== undefined) payload.port = opts.port;
  if (opts.baseUrl) payload.baseUrl = opts.baseUrl;
  if (opts.consoleApiKey) payload.apiKey = opts.consoleApiKey;
  return Object.keys(payload).length > 0
    ? `window.__OCTOPI_GATEWAY__=${JSON.stringify(payload)};\n`
    : 'window.__OCTOPI_GATEWAY__=null;\n';
}

/**
 * `/octopi-config.js` 响应体（UI 行为旋钮段）：与网关地址一起下发。
 *
 * 唯一真相源是 `octopi.json`（`web.gitStatusPollSeconds` 等）；缺省下发 null，
 * 前端走内置默认。与 `gatewayConfigScript` 分开发射——网关地址与 UI 行为是
 * 两类语义，各归各的全局（`window.__OCTOPI_GATEWAY__` / `window.__OCTOPI_WEB__`）。
 *
 * @param web - UI 旋钮对象；undefined 时仅下发 version（无 version 则下发 null）
 * @param version - 产品版本（package.json 构建信息——非配置项，随脚本下发给「关于」页）
 * @param language - 配置语言（UI 文案语言对齐）
 * @returns JavaScript 赋值语句
 */
export function webConfigScript(
  web?: { gitStatusPollSeconds?: number; deploymentMode?: string; language?: string },
  version?: string,
): string {
  const merged = web !== undefined || version !== undefined ? { ...(web ?? {}), ...(version !== undefined ? { version } : {}) } : undefined;
  return merged !== undefined
    ? `window.__OCTOPI_WEB__=${JSON.stringify(merged)};\n`
    : 'window.__OCTOPI_WEB__=null;\n';
}

/**
 * 首启向导 URL 拼接（单源：fg 判据打印与 serve start 显示面共用）。
 *
 * @param token - setup token
 * @param webPort - web 端口
 * @param webHost - NetworkHostConfig 语义值（'local'/'lan'/host）
 * @returns 浏览器可开的向导 URL（lan 语义值返回占位提示）
 */
export function setupWizardUrl(token: string, webPort: number, webHost: string | undefined): string {
  const hostHint = webHost === '0.0.0.0' || webHost === 'lan' ? '<本机IP>' : 'localhost';
  return `http://${hostHint}:${webPort}/?setup=${token}`;
}

/**
 * 读 setup-token.json（daemon 签发的单源产物；serve start 启动后显示面消费）。
 *
 * @param octopiHome - OCTOPI_HOME
 * @param now - 时间源（测试注入）
 * @returns 有效 token 与过期时间；文件缺失/损坏/过期返回 null
 */
export function readSetupToken(
  octopiHome: string,
  now: number = Date.now(),
): { token: string; expiresAt: number } | null {
  try {
    const raw = JSON.parse(readFileSync(join(octopiHome, 'setup-token.json'), 'utf8')) as {
      token?: unknown;
      expiresAt?: unknown;
    };
    if (typeof raw.token !== 'string' || !raw.token) return null;
    const expiresAt = typeof raw.expiresAt === 'number' ? raw.expiresAt : 0;
    return now <= expiresAt ? { token: raw.token, expiresAt } : null; // 与 OnboardingService.authorize 同边界（NIT）
  } catch {
    // 文件缺失/损坏 = 无可用 token（不是错误：向导可能已完成或从未签发）
    return null;
  }
}

export function getWebUiPidPath(): string {
  return join(getOctopiHome(), 'webui.pid');
}

export function readWebUiPidRecord(): WebUiPidRecord | null {
  const pidPath = getWebUiPidPath();
  if (!existsSync(pidPath)) return null;
  try {
    const raw = readFileSync(pidPath, 'utf-8').trim();
    if (!raw) return null;
    if (raw.startsWith('{')) {
      const parsed = JSON.parse(raw) as Partial<WebUiPidRecord>;
      const pid = Number(parsed.pid);
      if (!Number.isInteger(pid) || pid <= 0) return null;
      return {
        pid,
        dir: typeof parsed.dir === 'string' && parsed.dir ? parsed.dir : undefined,
        host: typeof parsed.host === 'string' && parsed.host ? parsed.host : undefined,
        startedAt: typeof parsed.startedAt === 'string' && parsed.startedAt ? parsed.startedAt : undefined,
      };
    }
    // 旧版：纯数字 PID
    const pid = parseInt(raw, 10);
    if (!Number.isInteger(pid) || pid <= 0) return null;
    return { pid };
  } catch {
    return null;
  }
}

export function readWebUiPidFile(): number | null {
  return readWebUiPidRecord()?.pid ?? null;
}

export function writeWebUiPidFile(pid: number, extra?: Omit<WebUiPidRecord, 'pid'>): void {
  const record: WebUiPidRecord = {
    pid,
    dir: extra?.dir,
    host: extra?.host,
    startedAt: extra?.startedAt ?? new Date().toISOString(),
  };
  writeFileSync(getWebUiPidPath(), JSON.stringify(record, null, 2));
}

export function removeWebUiPidFile(): void {
  const pidPath = getWebUiPidPath();
  if (existsSync(pidPath)) {
    try { unlinkSync(pidPath); } catch { /* ignore */ }
  }
}

/**
 * 解析 Gateway 控制台接入钥（channels/ http 记录的 apiKeyRef 展开值）
 *
 * WS 认证契约：apiKey 配置后，客户端连接须首条消息送 auth（GatewayChatClient 已支持）。
 * TUI 与 Gateway 同机，接入钥读 channels/ 真源（octopi.json channels[] 已退役不读——
 * 读退役键会拿一把不再被强制的死钥，或在 fresh init 下干脆拿不到钥）。
 *
 * @returns apiKey 字符串；未配置或为空串时返回 undefined（无鉴权模式）
 */
export function resolveGatewayApiKey(): string | undefined {
  const { entry } = readHttpChannelEntry(getOctopiHome());
  const apiKey = entry?.apiKey;
  return typeof apiKey === 'string' && apiKey && !apiKey.includes('${') ? apiKey : undefined;
}

/**
 * 按 `--agent` 选择 chat 目标 agent。
 *
 * @param agents - config.agents 列表
 * @param requestedId - `--agent` 取值；缺省取第一个
 * @returns 命中的 agent；列表为空或 id 不存在返回 undefined
 */
export function selectChatAgent<T extends { id: string }>(
  agents: T[],
  requestedId?: string,
): T | undefined {
  if (agents.length === 0) return undefined;
  if (!requestedId) return agents[0];
  return agents.find((a) => a.id === requestedId);
}

export function resolveGatewayUrl(config: Record<string, unknown>): string {
  const pidFile = readPidFile();
  if (pidFile && isProcessAlive(pidFile.pid) && pidFile.port) {
    return `http://localhost:${pidFile.port}`;
  }
  // 端口来源与 listen-config 同优先级（缺 CLI --port）：gateway.port > channels/ http > 18180
  const gatewayPort =
    config.gateway && typeof config.gateway === 'object'
      ? (config.gateway as { port?: unknown }).port
      : undefined;
  if (typeof gatewayPort === 'number') {
    return `http://localhost:${gatewayPort}`;
  }
  const { entry } = readHttpChannelEntry(getOctopiHome());
  if (typeof entry?.port === 'number') {
    return `http://localhost:${entry.port}`;
  }
  return 'http://localhost:18180';
}
