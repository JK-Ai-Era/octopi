/**
 * browser_* 工具面 — 浏览器操作五件套（arch/browser-capability.md §3.4）
 *
 * 效应纪律（§3.6）：
 * - 浏览器 = 网络出口（外泄通道）+ 不可逆外部写。URL 判定与外部写闸门在**请求层**
 *   收口（BrowserRequestPolicy 注入会话；重定向/子资源/页内导航全覆盖），DOM 层
 *   敏感标记（passwordField/formSubmit/fileUpload；credentialFill 由工具层对密文
 *   填充合成）只是提前预判——两层都过才执行。
 * - 确认闸门复用 HitlDecision（confirmEffect 缺失时敏感动作 fail-closed 拒绝）。
 * - 导航/写尝试/拦截经 recordOpsEvent 进统一效应账本。
 * - 截图落盘经 fileEffects（L3 undo 记账），返回**路径**——工具结果在 LLM 边界是
 *   纯文本序列化（core normalizeMessagesForLlm），图像数据不进上下文。
 */

import type { RegisteredTool, ToolParameter } from '@octopi-agent/core/types.js';
import type { ConfirmOutcome, HitlDecision, ToolExecutionContext } from '@octopi-agent/core/types.js';
import { randomUUID } from 'node:crypto';
import { join } from 'node:path';
import { domainToASCII } from 'node:url';

import type {
  BrowserLaunchOptions,
  BrowserRequestPolicy,
  BrowserService,
  BrowserSession,
  BrowserSessionId,
  BrowserStealthConfig,
  ElementRef,
  ExtractSpec,
  HumanizeOptions,
  PageAction,
  PageSnapshot,
} from './browser-types.js';
import { BROWSER_DEFAULT_TIMEOUT_MS } from './browser-types.js';
import { getRunScope, runInScope } from '../../../run/run-scope.js';
import { assertUrlAllowed, type NetworkGuardOptions } from '../../../knowledge/network-guard.js';
import { containmentOptions, resolveToolPath } from './platform.js';
import type { CredentialStore } from '../../../governance/credentials/store.js';

/** browser_act credential_ref 消费方（SEC-3c 绑定表按此匹配） */
const BROWSER_CONSUMER = { kind: 'tool', id: 'browser_act' } as const;

export interface BrowserToolOptions {
  /**
   * 敏感动作确认闸门三档（2026-11-20 拍板，替代布尔组合）：
   * `strict` = 所有非 GET 过闸（含页内 fetch/XHR）；`standard`（缺省）= 仅文档级
   * （表单提交/密码/上传）；`off` = 全放开。
   */
  confirm?: 'strict' | 'standard' | 'off';
  /** P3：引擎名（humanize 缺省启用判定用；stealth/rebrowser/camoufox = 启用） */
  engine?: string;
  /** stealth（P3）：humanize 拟人化节流由工具层消费（stealth 引擎缺省启用） */
  stealth?: BrowserStealthConfig;
  /** 持久 profile（P2）：persist=关闭时归档 storageState；defaultProfile=隐式会话默认身份 */
  profiles?: { persist?: boolean; defaultProfile?: string };
  /** profile 存储目录（assemble 按 OCTOPI_HOME 注入） */
  profileDir?: string;
  urlPolicy?: {
    /** 域名 allow（`*.suffix` 通配，匹配域及其子域）；缺省 = 不限制 */
    allow?: string[];
    /** 域名 deny（优先于 allow） */
    deny?: string[];
  };
  allowPrivateNetwork?: boolean;
  timeoutMs?: number;
  snapshotMaxChars?: number;
  /** 凭证库（browser_act credential_ref 按名取密文填表；值不进工具参数/结果） */
  credentials?: CredentialStore | null;
  /** 无绑定凭证拒绝（同 http_request.requireBindings；只紧不松，store 级收紧不被覆盖） */
  requireBindings?: boolean;
}

// ── URL 策略（请求层单点；playwright 路由拦截与工具预检共用） ──

/** 域名归一：去尾点 + IDN→punycode（URL.hostname 已是 punycode，模式侧需对齐） */
function normalizeHost(host: string): string {
  return host.replace(/\.$/, '').toLowerCase();
}

function normalizePattern(pattern: string): { wildcard: boolean; suffix: string } {
  const trimmed = pattern.trim().toLowerCase().replace(/\.$/, '');
  const wildcard = trimmed.startsWith('*.');
  const bare = wildcard ? trimmed.slice(2) : trimmed;
  // IDN 模式（中文/Unicode 域名）转 punycode，与 URL.hostname 对齐
  const ascii = domainToASCII(bare) || bare;
  return { wildcard, suffix: ascii };
}

export function domainMatches(pattern: string, host: string): boolean {
  const { wildcard, suffix } = normalizePattern(pattern);
  const h = normalizeHost(host);
  if (!suffix) return false;
  if (!wildcard) return h === suffix;
  // `*.example.com` 匹配 example.com 及其子域（含裸域）
  return h === suffix || (h.length > suffix.length && h.endsWith(`.${suffix}`));
}

/** 剥掉 userinfo/query/hash 再进错误与账本（凭据与 query 令牌不入错误/日志） */
function redactUrl(raw: string): string {
  return raw.replace(/\/\/[^@/]*@/g, '//***@').replace(/[?#].*$/, '');
}

export async function assertBrowserUrlAllowed(
  rawUrl: string,
  options: {
    urlPolicy?: BrowserToolOptions['urlPolicy'];
    allowPrivateNetwork?: boolean;
  },
): Promise<void> {
  let url: URL;
  try {
    url = new URL(rawUrl);
  } catch {
    throw new Error(`url_not_allowed: invalid url: ${redactUrl(rawUrl)}`);
  }
  if (url.protocol !== 'http:' && url.protocol !== 'https:') {
    throw new Error(`url_not_allowed: protocol not allowed: ${url.protocol.replace(':', '')}`);
  }
  const host = normalizeHost(url.hostname);
  for (const deny of options.urlPolicy?.deny ?? []) {
    if (domainMatches(deny, host)) {
      throw new Error(`url_not_allowed: domain denied by policy: ${host}`);
    }
  }
  const allow = options.urlPolicy?.allow ?? [];
  if (allow.length > 0 && !allow.some((p) => domainMatches(p, host))) {
    throw new Error(`url_not_allowed: domain not in allow list: ${host}`);
  }
  // 私网/环回门禁（SSRF 面）；网络层出口限制另见 KNOWN-ISSUES
  const guard: NetworkGuardOptions = {
    allowPrivateNetwork: options.allowPrivateNetwork ?? false,
  };
  await assertUrlAllowed(url.href, guard);
}

// ── 敏感动作闸门（DOM 层预判；请求层闸门是兜底） ──

type ConfirmGate = (intent: {
  kind: 'file.write' | 'shell' | 'memory.write' | 'other' | 'runner' | 'vcs';
  description: string;
  domain?: string;
  timeoutMs?: number;
}) => Promise<ConfirmOutcome | HitlDecision | undefined>;

/**
 * 决策归一化（fail-closed）：`HitlDecision` 字面量或 `ConfirmOutcome` 对象
 * （生产确认通道返回对象，见 gateway run-assembly 接线）；`undefined`/未知
 * 形态一律 deny——放行必须是明确的 approve 系决策。
 */
function normalizeDecision(raw: ConfirmOutcome | HitlDecision | undefined): 'approve' | 'deny' {
  const decision = typeof raw === 'string' ? raw : raw?.decision;
  return decision === 'approve' || decision === 'approve_session' || decision === 'approve_always'
    ? 'approve'
    : 'deny';
}

/**
 * 确认闸三档 → 单闸开关的唯一映射（DOM 闸与请求层闸共用；勿在调用点手写档位判断）。
 *
 * @param confirm - 三档配置（缺省 `standard`）
 * @param kind - 闸门种类（`xhr` = 页内 fetch/XHR 外部写）
 * @returns 该闸在当前档位下是否启用
 */
export function confirmGateEnabled(
  confirm: BrowserToolOptions['confirm'],
  kind: 'passwordField' | 'formSubmit' | 'fileUpload' | 'credentialFill' | 'xhr',
): boolean {
  const level = confirm ?? 'standard';
  // credentialFill 不受 off 豁免（F2）：保险库密文是模型不可见的值，人工闸是唯一控制点；
  // 缺确认通道时 gateSensitiveAction 仍 fail-closed
  if (kind === 'credentialFill') return true;
  if (level === 'off') return false;
  return kind === 'xhr' ? level === 'strict' : true;
}

async function gateSensitiveAction(
  ctx: ToolExecutionContext,
  confirm: BrowserToolOptions['confirm'],
  intent: {
    kind: 'passwordField' | 'formSubmit' | 'fileUpload' | 'credentialFill';
    description: string;
  },
  domain: string,
  gateTimeoutMs: number,
  onApproved?: () => void,
): Promise<void> {
  const enabled = confirmGateEnabled(confirm, intent.kind);
  if (!enabled) return;
  const gate = ctx.confirmEffect as unknown as ConfirmGate | undefined;
  if (!gate) {
    // 缺确认通道时敏感效应拒绝执行（fail-closed，不静默放行）
    throw new Error(`denied: ${intent.kind} requires confirmation but no confirmEffect channel`);
  }
  const label =
    intent.kind === 'formSubmit'
      ? 'form submit'
      : intent.kind === 'fileUpload'
        ? 'file upload'
        : intent.kind === 'credentialFill'
          ? 'credential fill'
          : 'password fill';
  // 闸门预算必须 ≤ 动作预算（评审 F1/R1：迟到批准不得产生工具已报失败的效果；
  // 宿主不守 timeoutMs 时本地 race 兜底，超时即拒）
  const decision = await Promise.race([
    gate({
      kind: 'other',
      description: `browser ${label}: ${intent.description}`,
      domain,
      timeoutMs: gateTimeoutMs,
    }),
    new Promise<'gate-timeout'>((resolve) => {
      const t = setTimeout(() => resolve('gate-timeout'), gateTimeoutMs);
      t.unref?.();
    }),
  ]);
  if (decision === 'gate-timeout' || normalizeDecision(decision) === 'deny') {
    audit(ctx, 'browser.act.denied', { reason: intent.kind, description: intent.description });
    throw new Error(`denied: browser ${intent.kind} not approved`);
  }
  onApproved?.();
}

function audit(ctx: ToolExecutionContext, event: string, data: Record<string, unknown>): void {
  ctx.recordOpsEvent?.({ event, data });
}

function hostOf(url: string): string {
  try {
    return normalizeHost(new URL(url).hostname);
  } catch {
    // about:blank 等无 host URL：确认意图的 domain 留空（如实缺省，不编造）
    return '';
  }
}

/** 审批缓存键用 origin（协议+主机+端口；评审 F4：hostname 不足以区分 origin） */
function originOf(url: string): string {
  try {
    return new URL(url).origin;
  } catch {
    return hostOf(url);
  }
}

// ── P3 拟人化节流（humanize） ──

/** humanize 缺省参数（可配全覆盖；此处仅缺省值，非隐藏 tunable） */
const DEFAULT_HUMANIZE: Required<HumanizeOptions> = {
  typingDelayMs: [20, 80],
  actionJitterMs: [100, 600],
  maxRetries: 2,
};

const sleep = (ms: number): Promise<void> => new Promise((r) => setTimeout(r, ms));

/** 区间 [min,max] 毫秒均匀采样（min>max 时按 min 处理，不抛不NaN） */
function sampleRange(range: [number, number] | undefined, fallback: [number, number]): number {
  const [min, max] = range ?? fallback;
  const lo = Math.max(0, Math.min(min, max));
  const hi = Math.max(lo, Math.max(min, max));
  return lo + Math.random() * (hi - lo);
}

/**
 * 生效 humanize 参数：显式配置优先；stealth 系引擎（stealth/rebrowser/camoufox）
 * 缺省启用；其余引擎无配置则不启用。
 *
 * @param opts - 工具选项（engine + stealth.humanize）
 * @returns 生效参数；undefined = 不启用拟人化
 */
export function effectiveHumanize(opts: BrowserToolOptions): Required<HumanizeOptions> | undefined {
  const explicit = opts.stealth?.humanize;
  if (explicit) {
    return { ...DEFAULT_HUMANIZE, ...Object.fromEntries(Object.entries(explicit).filter(([, v]) => v !== undefined)) };
  }
  const engine = opts.engine;
  if (engine === 'stealth' || engine === 'rebrowser' || engine === 'camoufox') {
    return { ...DEFAULT_HUMANIZE };
  }
  return undefined;
}

// ── 会话解析（归属校验 + 按需创建） ──

async function resolveSession(
  service: BrowserService,
  explicit: unknown,
  ctx: ToolExecutionContext,
  launch: BrowserLaunchOptions,
  createIfMissing: boolean,
): Promise<BrowserSession> {
  if (typeof explicit === 'string' && explicit.trim()) {
    const found = await service.byId(explicit.trim() as BrowserSessionId);
    if (!found) {
      throw new Error(`browser_session_not_found: ${explicit}`);
    }
    // 归属校验：显式引用也必须属于本会话（防跨会话操作别人的浏览器）
    if (found.ownerKey && found.ownerKey !== ctx.sessionId) {
      throw new Error(`denied: browser session ${explicit} belongs to another session`);
    }
    return found;
  }
  if (createIfMissing) {
    return service.acquire(ctx.sessionId, launch);
  }
  const existing = await service.get(ctx.sessionId);
  if (!existing) {
    throw new Error(
      'browser_session_not_found: no active browser session — call browser_navigate first',
    );
  }
  return existing;
}

function buildRequestPolicy(
  ctx: ToolExecutionContext,
  opts: BrowserToolOptions,
  approvals: Set<string>,
  gateTimeoutMs: number,
): BrowserRequestPolicy {
  // N1：CDP Fetch 回调由 socket 驱动，不继承运行期 ALS——宿主 confirmEffect 按
  // getRunScope() 定界会拿不到 scope（无卡全拒）。在 handler 执行期捕获 scope，
  // 回调里重入；无 scope（单测直调）则原样执行。
  const scope = getRunScope();
  const inScope = <T,>(fn: () => T): T => (scope ? runInScope(scope, fn) : fn());
  return {
    checkUrl: async (url: string) => {
      await assertBrowserUrlAllowed(url, opts);
    },
    confirmWrite: async ({ method, url, documentLevel }) => {
      const enabled = confirmGateEnabled(opts.confirm, documentLevel ? 'formSubmit' : 'xhr');
      if (!enabled) return true;
      // 审批缓存键 = method+origin（与契约/文档一致）；DOM 闸批准会预热同一键（避免同一提交问两次）
      const cacheKey = `${method} ${originOf(url)}`;
      if (approvals.has(cacheKey)) return true;
      const gate = inScope(() => ctx.confirmEffect) as unknown as ConfirmGate | undefined;
      if (!gate) return false;
      // 闸门预算必须 ≤ 动作预算：超时即拒、请求 failRequest——迟到批准不得发出写（评审 F1）
      const decision = await Promise.race([
        inScope(() =>
          gate({
            kind: 'other',
            description: `browser write ${method} ${redactUrl(url)}${documentLevel ? '' : ' (page script)'}`,
            domain: hostOf(url),
            timeoutMs: gateTimeoutMs,
          }),
        ),
        new Promise<'gate-timeout'>((resolve) => {
          const t = setTimeout(() => resolve('gate-timeout'), gateTimeoutMs);
          t.unref?.();
        }),
      ]);
      if (decision === 'gate-timeout') return false;
      const allowed = normalizeDecision(decision) !== 'deny';
      if (allowed) approvals.add(cacheKey);
      return allowed;
    },
    record: (event) => {
      inScope(() => {
        audit(ctx, `browser.${event.kind}`, {
          url: redactUrl(event.url),
          ...(event.method ? { method: event.method } : {}),
          ...(event.reason ? { reason: event.reason } : {}),
        });
      });
    },
  };
}

// ── 工具面 ──

export function createBrowserTools(
  service: BrowserService,
  options: BrowserToolOptions = {},
): RegisteredTool[] {
  // 会话级 method+origin 审批缓存（DOM 闸与请求层闸共享；键随会话 key 归属）
  const writeApprovals = new Map<string, Set<string>>();
  const approvalsFor = (ctx: ToolExecutionContext): Set<string> => {
    let set = writeApprovals.get(ctx.sessionId);
    if (!set) {
      set = new Set();
      writeApprovals.set(ctx.sessionId, set);
    }
    return set;
  };
  // 闸门预算 ≤ 动作预算（评审 F1：迟到批准不得产生"工具已报失败"的写入）
  const gateTimeoutMs = Math.max(500, (options.timeoutMs ?? BROWSER_DEFAULT_TIMEOUT_MS) - 2_000);
  const policyFor = (ctx: ToolExecutionContext): BrowserRequestPolicy =>
    buildRequestPolicy(ctx, options, approvalsFor(ctx), gateTimeoutMs);
  const launchFor = (ctx: ToolExecutionContext): BrowserLaunchOptions => {
    const profileId = options.profiles?.defaultProfile;
    if (profileId && /[\\/]/.test(profileId)) {
      // profileId 进文件名（storageState 路径拼接）：路径字符直接拒（防越出 profile 目录）
      throw new Error(`browser_profiles: defaultProfile must not contain path separators: ${profileId}`);
    }
    const humanize = effectiveHumanize(options);
    return {
      ownerKey: ctx.sessionId,
      policy: policyFor(ctx),
      ...(profileId ? { profileId } : {}),
      ...(options.profileDir ? { profileDir: options.profileDir } : {}),
      ...(options.profiles?.persist ? { persistProfile: true } : {}),
      ...(humanize ? { humanize } : {}),
    };
  };
  const snapshotArgs: Record<string, ToolParameter> = {
    session: {
      type: 'string',
      description:
        'Browser session id from a previous browser_* result (default: this conversation session)',
    },
    interactiveOnly: {
      type: 'boolean',
      description: 'Only list interactive elements (cheaper)',
    },
  };

  const navigateTool: RegisteredTool = {
    definition: {
      name: 'browser_navigate',
      description:
        'Open a URL in the agent browser and return the page snapshot (interactive elements with refs + condensed text). Launches the browser on first use. Refs are valid until the next snapshot/navigation. URL policy (domains/private-net) and write-confirmation gates apply.',
      parameters: {
        url: { type: 'string', description: 'http(s) URL to open' },
        session: snapshotArgs.session,
      },
      capabilities: ['egress'],
      timeoutMs: options.timeoutMs ?? BROWSER_DEFAULT_TIMEOUT_MS,
    },
    source: { kind: 'builtin', origin: 'browser', trustLevel: 'builtin' },
    executionMode: 'sequential',
    handler: async (args, ctx) => {
      const rawUrl = String(args.url ?? '');
      // 预检（fail-fast + 高质量错误）；请求层拦截是权威兜底（重定向/子资源全覆盖）
      await assertBrowserUrlAllowed(rawUrl, options);
      // 用归一化 href 导航（与判定目标一致，避免同 URL 双形态）
      const target = new URL(rawUrl).href;
      const runOnce = async (s: BrowserSession) => {
        const result = await s.goto(target, {
          waitUntil: 'load',
          timeoutMs: options.timeoutMs,
        });
        audit(ctx, 'browser.navigate', { url: redactUrl(result.url), sessionId: s.id });
        const snapshot = await s.snapshot({
          maxChars: options.snapshotMaxChars,
        });
        const challenge = await s.detectChallenge();
        return {
          sessionId: s.id,
          engine: s.engine,
          ...result,
          ...(challenge
            ? {
                challenge,
                hint: 'challenge page detected — ask the user for help via ask_user; in attach mode the user can solve it in the open browser, then call browser_snapshot to re-check',
              }
            : {}),
          snapshot,
        };
      };
      try {
        const session = await resolveSession(service, args.session, ctx, launchFor(ctx), true);
        const out = await runOnce(session);
        // P3：挑战驱动的后端轮换（stealth 链）——换后端重试一次，仍命中走 HITL 出口
        if (out.challenge && typeof service.rotateAfterChallenge === 'function') {
          const rotated = await service.rotateAfterChallenge(ctx.sessionId);
          if (rotated) {
            audit(ctx, 'browser.challenge.rotate', {
              url: redactUrl(target),
              fromSessionId: session.id,
            });
            const retrySession = await resolveSession(service, args.session, ctx, launchFor(ctx), true);
            return await runOnce(retrySession);
          }
        }
        return out;
      } catch (err) {
        audit(ctx, 'browser.navigate.failed', {
          url: redactUrl(rawUrl),
          reason: err instanceof Error ? err.message : String(err),
        });
        throw err;
      }
    },
  };

  const snapshotTool: RegisteredTool = {
    definition: {
      name: 'browser_snapshot',
      description:
        'Get a fresh snapshot of the current page (interactive elements with refs + condensed text in document order). Call this after navigating or when refs went stale. Does not launch a browser — an active session is required.',
      parameters: snapshotArgs,
      capabilities: ['egress'],
      timeoutMs: options.timeoutMs ?? BROWSER_DEFAULT_TIMEOUT_MS,
    },
    source: { kind: 'builtin', origin: 'browser', trustLevel: 'builtin' },
    executionMode: 'sequential',
    handler: async (args, ctx) => {
      const session = await resolveSession(service, args.session, ctx, launchFor(ctx), false);
      const snapshot = await session.snapshot({
        interactiveOnly: Boolean(args.interactiveOnly),
        maxChars: options.snapshotMaxChars,
      });
      // 挑战复检点（评审 F10）：hint 承诺 browser_snapshot 可复检——这里兑现
      const challenge = await session.detectChallenge();
      return {
        sessionId: session.id,
        ...snapshot,
        ...(challenge
          ? {
              challenge,
              hint: 'challenge page detected — ask the user for help via ask_user; in attach mode the user can solve it in the open browser, then call browser_snapshot to re-check',
            }
          : {}),
      };
    },
  };

  const actTool: RegisteredTool = {
    definition: {
      name: 'browser_act',
      description:
        'Act on the current page: action=click|fill|select|check|uncheck|hover|press|scroll|wait|upload. Use refs from the latest snapshot (stale refs error). Sensitive effects (password fills, credential fills, form submits, file uploads) go through a human confirmation gate; submissions are also gated at the request layer.',
      parameters: {
        action: {
          type: 'string',
          description: 'click | fill | select | check | uncheck | hover | press | scroll | wait | upload',
        },
        ref: { type: 'string', description: 'element ref from the latest snapshot' },
        value: {
          type: 'string',
          description: 'value for fill / select (mutually exclusive with credential_ref)',
        },
        credential_ref: {
          type: 'string',
          description:
            'Named credential from the credential store to use as the fill value (the credential secret as-is; for passwords/secrets). Resolved engine-side; the secret never appears in tool arguments or results. fill only; mutually exclusive with value. Classified as a sensitive effect: gated regardless of confirm tier (fail-closed when no confirmation channel).',
        },
        key: { type: 'string', description: 'key name for press (e.g. Enter, Tab)' },
        deltaY: { type: 'number', description: 'scroll distance for scroll (default 600)' },
        ms: { type: 'number', description: 'wait duration in ms for wait (max 10000)' },
        path: { type: 'string', description: 'file path to set for upload (workspace-relative or absolute)' },
        session: snapshotArgs.session,
      },
      capabilities: ['egress'],
      timeoutMs: options.timeoutMs ?? BROWSER_DEFAULT_TIMEOUT_MS,
    },
    source: { kind: 'builtin', origin: 'browser', trustLevel: 'builtin' },
    executionMode: 'sequential',
    handler: async (args, ctx) => {
      // credential_ref 先行解析（fail-fast，不碰浏览器）；密文只进内存 action.value
      const credentialFill = await resolveCredentialFill(args, options, ctx);
      const session = await resolveSession(service, args.session, ctx, launchFor(ctx), false);
      const action = buildPageAction(args, credentialFill?.value);
      // upload：路径过包含原语（workspace/effectPolicy 根约束），外发文件进账本
      if (action.kind === 'upload') {
        const cwd = ctx.cwd ?? process.cwd();
        action.path = resolveToolPath(action.path, cwd, containmentOptions(ctx));
        // 意图级账本（尝试）；成功后另有 browser.upload 结果条目（评审 F12）
        audit(ctx, 'browser.upload.attempt', { path: action.path, sessionId: session.id });
      }
      const intent = await session.inspectAction(action);
      const domain = hostOf(session.url);
      // 密文填充一律敏感（向任何字段灌密文都是外泄面）；密码框沿用 passwordField 种类。
      // 审批卡必须显名凭证（F3）：两个分支的 description 都带凭证名，只显名不显密文
      if (credentialFill) {
        const source = `with credential "${credentialFill.name}"`;
        if (intent.sensitive === false) {
          intent.sensitive = { kind: 'credentialFill', description: `fill field ${source}` };
        } else {
          intent.sensitive = {
            ...intent.sensitive,
            description: `${intent.sensitive.description} ${source}`,
          };
        }
      }
      if (intent.sensitive !== false) {
        await gateSensitiveAction(ctx, options.confirm, intent.sensitive, domain, gateTimeoutMs, () => {
          // 表单提交批准 → 预热请求层缓存（同一 POST 不再二次询问）
          if (intent.sensitive !== false && intent.sensitive.kind === 'formSubmit') {
            approvalsFor(ctx).add(`POST ${originOf(session.url)}`);
          }
        });
        audit(ctx, 'browser.act.sensitive', {
          kind: intent.sensitive.kind,
          target: intent.target,
          domain,
          sessionId: session.id,
        });
      }
      if (credentialFill) {
        // 密文来源入账（凭证名级；密文永不入账本/结果）；attempt 与结果分离（F4）：
        // 前置记意图，act 成功后另记结果——stale_ref/异常不冒充已填
        audit(ctx, 'browser.act.credentialFill.attempt', {
          credential: credentialFill.name,
          target: intent.target,
          domain,
          sessionId: session.id,
        });
      }
      // P3 拟人化：动作前抖动（humanize 启用时）+ 有界重试（退避随次数放大）
      const humanize = effectiveHumanize(options);
      if (humanize) {
        await sleep(sampleRange(humanize.actionJitterMs, DEFAULT_HUMANIZE.actionJitterMs));
      }
      const maxRetries = humanize?.maxRetries ?? 0;
      let result: Awaited<ReturnType<BrowserSession['act']>>;
      for (let attempt = 0; ; attempt += 1) {
        try {
          result = await session.act(action);
          break;
        } catch (err) {
          const message = err instanceof Error ? err.message : String(err);
          // stale_ref（ref 过期）与策略拒绝不是瞬态：重试只会重复错误，直接抛
          if (attempt >= maxRetries || /stale_ref|^denied:/.test(message)) throw err;
          await sleep(
            sampleRange(humanize?.actionJitterMs, DEFAULT_HUMANIZE.actionJitterMs) * (attempt + 1),
          );
        }
      }
      if (action.kind === 'upload') {
        audit(ctx, 'browser.upload', { path: action.path, sessionId: session.id });
      }
      if (credentialFill) {
        // 结果事件（F4）：act 成功后补记「已注入」，与前置 .attempt 成对
        audit(ctx, 'browser.act.credentialFill', {
          credential: credentialFill.name,
          target: intent.target,
          domain,
          sessionId: session.id,
        });
      }
      return result;
    },
  };

  const screenshotTool: RegisteredTool = {
    definition: {
      name: 'browser_screenshot',
      description:
        'Save a screenshot of the current page (or one element) to a PNG/JPEG file and return its path. The image is NOT inlined (tool results are text-only) — use send_file to show it to the user.',
      parameters: {
        fullPage: { type: 'boolean', description: 'capture the full scrollable page' },
        ref: { type: 'string', description: 'element ref from the latest snapshot (element shot)' },
        type: { type: 'string', description: 'png (default) | jpeg' },
        session: snapshotArgs.session,
      },
      capabilities: ['egress'],
      timeoutMs: options.timeoutMs ?? BROWSER_DEFAULT_TIMEOUT_MS,
    },
    source: { kind: 'builtin', origin: 'browser', trustLevel: 'builtin' },
    executionMode: 'sequential',
    handler: async (args, ctx) => {
      const session = await resolveSession(service, args.session, ctx, launchFor(ctx), false);
      const shot = await session.screenshot({
        fullPage: Boolean(args.fullPage),
        type: args.type === 'jpeg' ? 'jpeg' : 'png',
        ...(typeof args.ref === 'string' && args.ref.trim()
          ? { ref: args.ref.trim() as ElementRef }
          : {}),
      });
      // 路径与其它文件工具同一包含原语（resolveToolPath + containmentOptions）
      const cwd = ctx.cwd ?? process.cwd();
      const ext = shot.mimeType === 'image/jpeg' ? 'jpg' : 'png';
      const filename = `browser-${session.id}-${Date.now()}-${randomUUID().slice(0, 8)}.${ext}`;
      const path = resolveToolPath(
        join('browser-screenshots', filename),
        cwd,
        containmentOptions(ctx),
      );
      // 与 file_write 同惯例：先建父目录再落盘
      const { mkdir } = await import('node:fs/promises');
      const { dirname } = await import('node:path');
      await mkdir(dirname(path), { recursive: true });
      await ctx.fileEffects.writeFile(path, shot.data);
      audit(ctx, 'browser.screenshot', { path, sessionId: session.id });
      return {
        path,
        mimeType: shot.mimeType,
        bytes: shot.data.byteLength,
        note: 'image saved to path; not inlined — use send_file to show the user',
      };
    },
  };

  const extractTool: RegisteredTool = {
    definition: {
      name: 'browser_extract',
      description:
        'Deterministic structured extraction from the current page: fields = { name: { selector, attribute?, multiple? } } (CSS selectors). Returns real DOM data; fields with no match are null. For semantic reading use browser_snapshot instead.',
      parameters: {
        fields: {
          type: 'object',
          description:
            'map of field name → { selector: css, attribute?: attr name (default: text), multiple?: boolean }',
        },
        session: snapshotArgs.session,
      },
      capabilities: ['egress'],
      timeoutMs: options.timeoutMs ?? BROWSER_DEFAULT_TIMEOUT_MS,
    },
    source: { kind: 'builtin', origin: 'browser', trustLevel: 'builtin' },
    executionMode: 'sequential',
    handler: async (args, ctx) => {
      const session = await resolveSession(service, args.session, ctx, launchFor(ctx), false);
      const spec = parseExtractSpec(args.fields);
      const outcome = await session.extract(spec);
      // 聚合字符预算（评审 N5）：全字段共享 budget，截断如实标记；counts 透出命中总数
      const budget = options.snapshotMaxChars ?? 8000;
      let truncated = outcome.truncated;
      let remaining = budget;
      const trimmed: typeof outcome.data = {};
      for (const [key, value] of Object.entries(outcome.data)) {
        if (typeof value === 'string') {
          const take = Math.min(value.length, Math.max(remaining, 0));
          if (take < value.length) truncated = true;
          trimmed[key] = value.slice(0, take);
          remaining -= take;
        } else if (Array.isArray(value)) {
          trimmed[key] = value.map((s) => {
            if (typeof s !== 'string') return s;
            const take = Math.min(s.length, Math.max(remaining, 0));
            if (take < s.length) truncated = true;
            remaining -= take;
            return s.slice(0, take);
          });
        } else {
          trimmed[key] = value;
        }
      }
      return {
        sessionId: session.id,
        url: session.url,
        data: trimmed,
        truncated,
        ...(outcome.counts ? { counts: outcome.counts } : {}),
      };
    },
  };

  const closeTool: RegisteredTool = {
    definition: {
      name: 'browser_close',
      description: 'Close the browser session (this conversation session or an explicit session id). Idempotent.',
      parameters: {
        session: snapshotArgs.session,
      },
      capabilities: ['egress'],
      timeoutMs: options.timeoutMs ?? BROWSER_DEFAULT_TIMEOUT_MS,
    },
    source: { kind: 'builtin', origin: 'browser', trustLevel: 'builtin' },
    executionMode: 'sequential',
    handler: async (args, ctx) => {
      const explicit =
        typeof args.session === 'string' && args.session.trim() ? args.session.trim() : '';
      if (explicit) {
        // 归属校验：显式关闭同样不得跨会话（N5）
        const found = await service.byId(explicit as BrowserSessionId);
        if (found && found.ownerKey && found.ownerKey !== ctx.sessionId) {
          throw new Error(`denied: browser session ${explicit} belongs to another session`);
        }
      }
      const keyOrId = explicit || ctx.sessionId;
      const closed = await service.close(keyOrId);
      // 关会话即撤销写批准（KNOWN-ISSUES 语义兑现；重开会话不得沿用旧批准）
      writeApprovals.delete(ctx.sessionId);
      audit(ctx, 'browser.close', { keyOrId, closed });
      return { ok: true, closed };
    },
  };

  return [navigateTool, snapshotTool, actTool, screenshotTool, extractTool, closeTool];
}

/**
 * credential_ref 解析（SEC-3c 同源语义）：密文经 store.reveal 取出，只进内存填充值，
 * 不进工具参数/结果/账本。仅 fill；与 value 互斥；store 缺席、无档、无材料一律 fail-loud。
 * 已知边界（评审 F5）：填入的是凭证 secret 原文、对 kind 无感知——`header_map` 复合
 * 密文（"Header-Name: value"）不适合填表、`basic` 的用户名在元数据里不可经此引用，
 * 属注册形态错配，不做静默变形。
 *
 * @param args - 工具原始参数（credential_ref/value/action 在此校验）
 * @param options - 工具选项（credentials/requireBindings）
 * @param ctx - 执行上下文（requireCredentialBindings 强制档）
 * @returns 凭证名 + 明文值（短命，调用方禁止日志/持久化）；无 credential_ref 时 undefined
 */
async function resolveCredentialFill(
  args: Record<string, unknown>,
  options: BrowserToolOptions,
  ctx: ToolExecutionContext,
): Promise<{ name: string; value: string } | undefined> {
  const raw = args.credential_ref;
  if (raw === undefined) return undefined;
  const name = String(raw).trim();
  if (!name) throw new Error('browser_act: credential_ref must be a non-empty credential name');
  if (String(args.action ?? '') !== 'fill') {
    throw new Error('browser_act: credential_ref is only supported for fill');
  }
  if (args.value !== undefined) {
    throw new Error('browser_act: pass either value or credential_ref, not both');
  }
  const store = options.credentials;
  if (!store) {
    throw new Error('browser_act: credential_ref requires a configured CredentialStore');
  }
  // 只紧不松：context（untrusted 严档）/ options 任一为 true 即强制绑定检查
  const requireBindings =
    ctx.requireCredentialBindings === true || options.requireBindings === true;
  // 凭证域归属（arch/multi-tenancy.md §4）：租户 run 锚定本域，宿主面不限域
  const runTenantId = getRunScope()?.principal?.tenantId;
  const secret = await store.reveal(name, BROWSER_CONSUMER, {
    ...(requireBindings ? { requireBindings: true } : {}),
    ...(runTenantId ? { tenantId: runTenantId } : {}),
  });
  if (secret == null) {
    throw new Error(`credential not found or secret unavailable: ${name}`);
  }
  return { name, value: secret };
}

function buildPageAction(args: Record<string, unknown>, fillSecret?: string): PageAction {
  const kind = String(args.action ?? '');
  const ref =
    typeof args.ref === 'string' && args.ref.trim() ? (args.ref.trim() as ElementRef) : undefined;
  switch (kind) {
    case 'click':
      requireRef(kind, ref);
      return { kind: 'click', ref };
    case 'fill': {
      requireRef(kind, ref);
      // fillSecret = credential_ref 解析结果（内存直传，不经 args.value）；secret 标记进契约
      const value = fillSecret ?? (args.value === undefined ? '' : String(args.value));
      return { kind: 'fill', ref, value, ...(fillSecret !== undefined ? { secret: true } : {}) };
    }
    case 'select': {
      requireRef(kind, ref);
      if (args.value === undefined) throw new Error('browser_act: select requires value');
      return { kind: 'select', ref, value: String(args.value) };
    }
    case 'check':
      requireRef(kind, ref);
      return { kind: 'check', ref };
    case 'uncheck':
      requireRef(kind, ref);
      return { kind: 'uncheck', ref };
    case 'hover':
      requireRef(kind, ref);
      return { kind: 'hover', ref };
    case 'press': {
      if (!args.key) throw new Error('browser_act: press requires key');
      return { kind: 'press', key: String(args.key), ...(ref ? { ref } : {}) };
    }
    case 'scroll':
      return {
        kind: 'scroll',
        deltaY: args.deltaY === undefined ? 600 : toFiniteNumber(args.deltaY, 'deltaY'),
      };
    case 'wait': {
      const ms = args.ms === undefined ? 0 : toFiniteNumber(args.ms, 'ms');
      return { kind: 'wait', ms };
    }
    case 'upload': {
      requireRef('upload', ref);
      const path = String(args.path ?? '').trim();
      if (!path) throw new Error('browser_act: upload requires path');
      return { kind: 'upload', ref, path };
    }
    default:
      throw new Error(`browser_act: unknown action: ${kind || '(missing)'}`);
  }
}

function requireRef(kind: string, ref: unknown): asserts ref is ElementRef {
  if (!ref) throw new Error(`browser_act: ${kind} requires ref`);
}

/** 数字参数校验：非有限数（NaN/Infinity）直接拒绝，不静默兜底 */
function toFiniteNumber(value: unknown, name: string): number {
  const n = Number(value);
  if (!Number.isFinite(n)) {
    throw new Error(`browser_act: ${name} must be a finite number`);
  }
  return n;
}

/** 抽取规格校验：结构不对就 fail-loud（不猜语义、不静默丢字段） */
function parseExtractSpec(raw: unknown): ExtractSpec {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) {
    throw new Error('browser_extract: fields must be an object of name → { selector, ... }');
  }
  const spec: ExtractSpec = {};
  for (const [key, value] of Object.entries(raw as Record<string, unknown>)) {
    const field = (value ?? {}) as {
      selector?: unknown;
      attribute?: unknown;
      multiple?: unknown;
      maxItems?: unknown;
    };
    if (typeof field.selector !== 'string' || !field.selector.trim()) {
      throw new Error(`browser_extract: fields.${key}.selector must be a non-empty string`);
    }
    if (field.maxItems !== undefined && (!Number.isInteger(field.maxItems) || (field.maxItems as number) < 1)) {
      throw new Error(`browser_extract: fields.${key}.maxItems must be a positive integer`);
    }
    spec[key] = {
      selector: field.selector.trim(),
      ...(typeof field.attribute === 'string' && field.attribute.trim()
        ? { attribute: field.attribute.trim() }
        : {}),
      ...(field.multiple === true ? { multiple: true } : {}),
      ...(field.maxItems === undefined ? {} : { maxItems: field.maxItems as number }),
    };
  }
  return spec;
}
