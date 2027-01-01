/**
 * Web API Router for Gateway HTTP Channel
 *
 * 第一版 REST 骨架，用于 Web Runtime。
 * 优先覆盖：health、agents、sessions、messages、abort、providers、approvals、memory。
 */

import type { IncomingMessage, ServerResponse } from 'node:http';
import type { Gateway } from '../../gateway/gateway.js';
import type { ConfigApplyService } from '../../gateway/config-apply.js';
import { httpAuthInfo, type HttpAuthInfo } from '../../protocols/http.js';
import { ConfigConflictError } from '@octopi-agent/engine/config-admin/port.js';
import { assertSafeConfigName } from '@octopi-agent/engine/config-admin/name-guard.js';
import { getConfigPathAuth, getConfigSection, getConfigSectionAuth, listConfigSections } from '@octopi-agent/engine/config-admin/section-registry.js';
import { GOV_AUTH_RANK, type GovAuth } from '@octopi-agent/engine/config-schema/gov.js';
import { makeDiagnosticId } from '@octopi-agent/engine/config-admin/error-copy.js';
import { listProviderAccessModes, listProviderPresets } from '@octopi-agent/engine/config-admin/model-presets.js';
import { KNOWLEDGE_SOURCE_KINDS } from '@octopi-agent/engine/harness/knowledge/location.js';
import type { AgentId, BindingId, ModelOfferingId, SessionPolicy, User, UserId } from '@octopi-agent/engine/harness/governance/registry/types.js';
import { toTenantOfferingView } from '@octopi-agent/engine/harness/governance/registry/service.js';
import { DEFAULT_TENANT_ID, PLATFORM_TENANT_ID } from '@octopi-agent/core/types.js';
import { isKnowledgeLocationAllowed } from '@octopi-agent/engine/harness/knowledge/location.js';
import { OnboardingService, OnboardingStepInvalidError } from './onboarding.js';

/** 请求体超限（readBody 抛出）：属客户端可修正的传输失败，对外映射 413，不落 500 */
class RequestBodyTooLargeError extends Error {
  constructor(limitBytes: number) {
    super(`Request body too large (limit: ${Math.round(limitBytes / 1024)}KB)`);
    this.name = 'RequestBodyTooLargeError';
  }
}

export interface WebApiRouterOptions {
  gateway: Gateway;
  basePath?: string;
  /** JSON 请求体大小上限（字节），默认 1MB。文件上传应使用独立端点。 */
  maxBodyBytes?: number;
  /** 配置热应用服务（arch/config-hot-reload.md）；未注入时 /config/* 返回 503 */
  configApply?: ConfigApplyService;
  /**
   * 认证身份署名（apiKey 闸验明的持钥方）：审批 confirmedBy 用它，
   * 不信客户端自报。未配置 = 无认证部署，退回 body 自报（可仿冒）。
   *
   * **仅署名用**（①信任模型收口后）：授权判据是 `isHostFace(req)`——本次请求的
   * 鉴权结论，不是「部署配了 apiKey」的配置态（评审 BLOCKER-1：配置态判据在
   * registry 身份过闸后恒真 = 租户拿到宿主运维面）。
   */
  approverIdentity?: string;
  /**
   * 请求鉴权结论读取（缺省 = 闸门写入的 `httpAuthInfo`；测试装配可注入固定身份）。
   * 未标注（router 直调）一律**非宿主面**（fail-closed）——直调方如需宿主面语义，
   * 须显式注入，不许靠缺省放行。
   */
  authInfoOf?: (req: IncomingMessage) => HttpAuthInfo | undefined;
  /** Web 向导服务端（§7 setup token）；未注入时 /onboarding/* 返回 503 */
  onboarding?: OnboardingService;
  /** 浏览器引擎安装任务面（arch/browser-capability.md §3.9）；缺省自建进程内注册表 */
  browserInstalls?: BrowserInstallJobs;
}

import { BrowserInstallJobs } from './browser-install.js';

/**
 * 自鉴权面的分派谓词（路径段匹配）：`/onboarding` 命中自身与子路径，
 * 不命中 `/onboardingX`。与 adapter 侧 `isSameOrSubPath` 同一语义。
 *
 * @param relativePath - basePath 之后的路径
 * @returns 是否属于 Web 向导面
 */
function matchesSelfAuthPath(relativePath: string): boolean {
  return WebApiRouter.SELF_AUTH_PATHS.some((p) => relativePath === p || relativePath.startsWith(`${p}/`));
}

/**
 * 向导面的 Origin 校验：带 Origin 的请求必须是**本机来源**。
 *
 * 目的：堵「本机任意网页借 127.0.0.1 驱动向导写配置」。setup token 已是主闸，
 * 这是第二道：只认 `localhost` / 回环地址上的页面，外部站点一律拒。
 *
 * 注意不能用「socket 来自回环」作为放行理由——公网页面发到 127.0.0.1 时 socket
 * 同样是回环，那正是要挡的场景。
 *
 * 无 Origin（命令行/脚本工具）不受此闸约束（主闸 token 已验）。
 *
 * @param origin - `Origin` 头值（已确认非空）
 * @returns 是否允许
 */
function isLocalOrigin(origin: string): boolean {
  let parsed: URL;
  try {
    parsed = new URL(origin);
  } catch {
    return false; // 非法 Origin：拒（fail-closed）
  }
  if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') return false;
  const host = parsed.hostname.replace(/^\[|\]$/g, '').toLowerCase();
  return host === 'localhost' || host === '127.0.0.1' || host === '::1' || host.endsWith('.localhost');
}

/**
 * 配置名合法化（provider 名 / agent id 通用）：实现见 engine config-admin/name-guard.ts
 * （单一实现点：拒路径穿越 `.`/`..`、原型污染键）
 */

/**
 * 解析 create agent 请求的类型模板 persona 补充件
 *
 * @param value - 请求体 `personaFiles`
 * @returns 补充件数组；未提供返回 undefined（不触碰脚手架四件套）
 * @throws 形态非法时抛错（fail-loud，不静默丢弃）
 */
function parseRolePersonaFiles(
  value: unknown,
): Array<{ file: string; content: string }> | undefined {
  if (value === undefined || value === null) return undefined;
  if (!Array.isArray(value)) throw new Error('personaFiles must be an array');
  return value.map((item) => {
    const o = item as Record<string, unknown>;
    if (typeof o?.file !== 'string' || typeof o?.content !== 'string') {
      throw new Error('invalid personaFiles entry: {file, content} string fields required');
    }
    return { file: o.file, content: o.content };
  });
}

/**
 * 解析 create agent 请求的类型模板技能套装
 *
 * @param value - 请求体 `skills`
 * @returns 技能数组；未提供返回 undefined
 * @throws 形态非法时抛错（fail-loud，不静默丢弃）
 */
function parseRoleSkills(
  value: unknown,
): Array<{ id: string; name: string; description: string; content: string; tools?: string[] }> | undefined {
  if (value === undefined || value === null) return undefined;
  if (!Array.isArray(value)) throw new Error('skills must be an array');
  return value.map((item) => {
    const o = item as Record<string, unknown>;
    if (
      typeof o?.id !== 'string' ||
      typeof o?.name !== 'string' ||
      typeof o?.description !== 'string' ||
      typeof o?.content !== 'string'
    ) {
      throw new Error('invalid skills entry: {id, name, description, content} string fields required');
    }
    let tools: string[] | undefined;
    if (Array.isArray(o.tools)) {
      if ((o.tools as unknown[]).some((t) => typeof t !== 'string')) {
        throw new Error('invalid skills entry: tools must be an array of strings');
      }
      tools = o.tools as string[];
    }
    return { id: o.id, name: o.name, description: o.description, content: o.content, tools };
  });
}

export class WebApiRouter {
  /**
   * 自鉴权面（相对 basePath）：Web 向导 §7 的 setup-token 闸自己把凭证关，
   * 上游 adapter 的 Bearer 闸必须让路——否则 401 发生在闸之前，向导面在
   * 默认全新部署（init 生成随机 apiKey）上永远不可达。
   *
   * 向导分派谓词（matchesSelfAuthPath）只认这一面，不与闸门豁免面混用。
   */
  static readonly SELF_AUTH_PATHS = ['/onboarding'] as const;

  /**
   * 闸门豁免面（相对 basePath）= 自鉴权面 + `/registry/login`（①信任模型收口，
   * §9.4 方向 a）：登录面自带独立凭证校验（口令；loopback 名称直登是演练级例外），
   * 租户不持 console key 也须能换发 registry token——否则「租户侧主凭证」无从签发。
   * `/registry/register` **不豁免**：注册面无自带凭证（策略守卫在路由内：宿主面
   * 或平台 admin 才可建租户），且豁免会把全新部署的首注册（=平台 admin）暴露给裸网络。
   *
   * 单源：daemon 用 `gateExemptPathPrefixes()` 填 `HttpAdapterOptions.apiKeyExemptPaths`。
   */
  static readonly GATE_EXEMPT_PATHS = [...WebApiRouter.SELF_AUTH_PATHS, '/registry/login'] as const;

  private gateway: Gateway;
  private basePath: string;
  private maxBodyBytes: number;
  private configApply?: ConfigApplyService;
  private approverIdentity?: string;
  private authInfoOf?: WebApiRouterOptions['authInfoOf'];
  /** 口令登录按 IP 失败计数（BLOCKER-2 最小限速；完整限流/锁定随安全面） */
  private loginFailures = new Map<string, { count: number; windowStart: number }>();
  private onboarding?: OnboardingService;
  private browserInstalls: BrowserInstallJobs;

  constructor(options: WebApiRouterOptions) {
    this.gateway = options.gateway;
    this.basePath = options.basePath ?? '/api/v1';
    this.maxBodyBytes = options.maxBodyBytes ?? 1_048_576;
    this.configApply = options.configApply;
    this.approverIdentity = options.approverIdentity;
    this.authInfoOf = options.authInfoOf;
    this.onboarding = options.onboarding;
    this.browserInstalls = options.browserInstalls ?? new BrowserInstallJobs();
  }

  /**
   * 闸门豁免面的绝对路径前缀（basePath 拼上 GATE_EXEMPT_PATHS），供 adapter 的
   * `apiKeyExemptPaths` 使用——路径单源在 router，adapter 不复制。
   *
   * @returns 绝对前缀数组（如 `/api/v1/onboarding`）
   */
  gateExemptPathPrefixes(): string[] {
    return WebApiRouter.GATE_EXEMPT_PATHS.map((p) => `${this.basePath}${p}`);
  }

  async handle(req: IncomingMessage, res: ServerResponse): Promise<boolean> {
    const url = new URL(req.url ?? '/', `http://${req.headers.host ?? 'localhost'}`);
    const path = url.pathname;

    // Debug 面（不在 /api/v1 下）：Observer Run Observatory
    if (path.startsWith('/debug/run/')) {
      return this.handleDebugRun(req, res, url);
    }

    if (!path.startsWith(this.basePath)) {
      return false;
    }

    // ── /api/v1 面的路径解码单点（约定，勿破坏）──
    // 此处一次解码后，下游所有正则/切段拿到的段值即最终值，禁止再 decodeURIComponent
    //（二次解码会把含 `%` 的 id 折叠值或抛 URIError——编码侧 encodeURIComponent 只编一次）。
    // raw pathname 入口（如 handleDebugRun 的 url.pathname）不经此处，须自行解码一次。
    const relativePath = decodeURIComponent(path.slice(this.basePath.length) || '/');
    const method = req.method?.toUpperCase() ?? 'GET';

    try {
      if (relativePath === '/health' && method === 'GET') {
        // 存活探针不被配置可读性打成 500（评审 m4）：半写/暂非法 JSON 时降级空表 + 显式告警
        let providerPluginIssues: Array<{ provider: string }> = [];
        try {
          providerPluginIssues = this.configApply?.getProviderPluginIssues() ?? [];
        } catch (err) {
          console.warn('[Health] providerPluginIssues unavailable (config unreadable):', err);
        }
        // agents 面读身份收口（评审 BLOCKER-1）：与 GET /agents 同口径——host 面/平台
        // admin 全量；registry 身份按 agentOwnershipTenant 过滤，不得跨租户枚举 agent
        const healthViewer = this.resolveRequestUser(req);
        if (healthViewer === 'invalid') {
          return this.json(res, 401, { ok: false, error: 'unauthorized: invalid X-Registry-Token' });
        }
        const healthAgents =
          healthViewer === 'host' || healthViewer.isPlatformAdmin
            ? this.gateway.getRegisteredAgents()
            : this.gateway
                .getRegisteredAgents()
                .filter((a) => this.gateway.agentOwnershipTenant(a.id) === healthViewer.tenantId);
        return this.json(res, 200, {
          ok: true,
          data: {
            status: 'ok',
            agents: healthAgents,
            // 状态指示器 seed（兑现 getKnowledgeState「供 /health」的注释承诺）：
            // WebUI 生命周期标记 mount/WS 重连时以此为准，事件仅作低延迟增量
            knowledge: this.gateway.getKnowledgeState(),
            effectPolicy: this.gateway.getEffectPolicyStatus(),
            // 缺口2：channel adapter 健康聚合（status?() 可选契约）
            channels: this.gateway.getChannelStatuses(),
            // 适配插件问题（跳过+归因方案响亮面）：不加载的 provider 点名到因
            providerPluginIssues,
            // 实例身份（epoch ms）：重启恢复判定区分新旧实例（ServiceRestartButton）
            startedAt: this.gateway.getServiceStartedAt(),
            // ops P4：常驻 PRIVILEGED 标记（不是一次性 toast）的数据源
            privileged: await this.gateway.getPrivilegedStatus(),
          },
        });
      }

      // ── 服务重启面（只重启，不停止）：在途 Run 的会话须被显式确认后才中断 ──
      // 语义单源在 gateway.requestServiceRestart（409 载荷 = 未确认的在途会话）。
      if (relativePath === '/service/restart' && method === 'POST') {
        // 与插件启停同闸（拍板 #2 精神）：重启会中断在途会话，不是纯止血方向——
        // 无认证部署拒收，不给匿名中断服务的能力
        if (!this.isHostFace(req)) {
          return this.denyHostFace(req, res, {
            unauthenticated:
              'service_restart_unauthenticated: restarting the service requires an authenticated deployment (apiKey)',
            action: 'service restart',
          });
        }
        const body = ((await this.readBody(req)) ?? {}) as { acknowledgedSessionIds?: unknown };
        const acked = body.acknowledgedSessionIds;
        if (!Array.isArray(acked) || acked.some((id) => typeof id !== 'string')) {
          return this.json(res, 400, {
            ok: false,
            error:
              'acknowledgedSessionIds is required (array of session ids; [] = none acknowledged)',
          });
        }
        try {
          const result = await this.gateway.requestServiceRestart(acked as string[]);
          if (!result.restarting) {
            return this.json(res, 409, {
              ok: false,
              error:
                'service_restart_runs_active: these sessions have runs in flight — acknowledge them to restart (restart will interrupt them)',
              data: { runningSessions: result.runningSessions },
            });
          }
          return this.json(res, 202, { ok: true, data: { restarting: true } });
        } catch (err) {
          const message = err instanceof Error ? err.message : String(err);
          if (message.startsWith('service_restart_unavailable')) {
            return this.json(res, 503, { ok: false, error: message });
          }
          return this.json(res, 500, { ok: false, error: message });
        }
      }

      // ── Web 向导面（arch/product-onboarding.md §1/§7）：状态机单源在 engine，此面只做 HTTP ──
      // 分派谓词与 adapter 的豁免谓词同一口径（路径段，不是裸前缀）：单源语义,
      // 避免「/onboardingX 被 adapter 豁免、却被 router 当向导子路径」这类两侧认知分裂。
      if (matchesSelfAuthPath(relativePath)) {
        return await this.handleOnboarding(req, res, relativePath, method, url);
      }

      // ── 租户与定义面（arch/multi-tenancy.md T1b）：注册/登录 + registry CRUD ──
      if (relativePath.startsWith('/registry') || relativePath.startsWith('/usage')) {
        return await this.handleRegistry(req, res, relativePath, method);
      }

      // ── 技能管理面（skill-creator 能力；arch/skill-creation-design.md §5 人工审查）──
      if (relativePath === '/skills' && method === 'GET') {
        const agentId = url.searchParams.get('agentId');
        if (!agentId) {
          return this.json(res, 400, { ok: false, error: 'agentId query param is required' });
        }
        try {
          return this.json(res, 200, {
            ok: true,
            data: await this.gateway.skillList(agentId),
          });
        } catch (err) {
          return this.json(res, 500, {
            ok: false,
            error: err instanceof Error ? err.message : String(err),
          });
        }
      }
      if (relativePath.startsWith('/skills/submissions/') && method === 'GET') {
        // relativePath 已在入口解码（单点解码约定）——段值即最终值
        const submissionId = relativePath.slice('/skills/submissions/'.length);
        const agentId = url.searchParams.get('agentId');
        if (!submissionId || !agentId) {
          return this.json(res, 400, {
            ok: false,
            error: 'submissionId path segment and agentId query param are required',
          });
        }
        try {
          const preview = await this.gateway.skillPreview(agentId, submissionId);
          if (!preview) {
            return this.json(res, 404, { ok: false, error: `submission "${submissionId}" not found` });
          }
          return this.json(res, 200, { ok: true, data: preview });
        } catch (err) {
          return this.json(res, 500, {
            ok: false,
            error: err instanceof Error ? err.message : String(err),
          });
        }
      }
      if (relativePath === '/skills/review' && method === 'POST') {
        // 无认证部署拒写（对齐 refuseUnauthenticatedSecurityWrite 先例）：
        // console API 无法区分人与 agent——匿名可 POST approved = agent 自批自己的提交，
        // 「人工审查是金标准」（设计 §5）形同虚设
        if (!this.isHostFace(req)) {
          return this.denyHostFace(req, res, {
            unauthenticated:
              'skill_review_unauthenticated: skill review requires an authenticated deployment (apiKey)',
            action: 'skill review',
          });
        }
        const body = (await this.readBody(req)) as {
          agentId?: unknown;
          skillId?: unknown;
          verdict?: unknown;
          findings?: unknown;
          expectedSubmissionId?: unknown;
        };
        if (typeof body.agentId !== 'string' || typeof body.skillId !== 'string') {
          return this.json(res, 400, { ok: false, error: 'agentId and skillId are required strings' });
        }
        if (body.verdict !== 'approved' && body.verdict !== 'rejected') {
          return this.json(res, 400, { ok: false, error: 'verdict must be "approved" or "rejected"' });
        }
        try {
          return this.json(res, 200, {
            ok: true,
            data: await this.gateway.skillReview({
              agentId: body.agentId,
              skillId: body.skillId,
              verdict: body.verdict,
              // 审查者署名 = 认证身份（apiKey 闸验明的持钥方）；不信客户端自报
              //（可仿冒=审计撒谎）——B-1 拍板 2026-11-18 同规
              by: this.approverIdentity,
              findings: typeof body.findings === 'string' ? body.findings : undefined,
              expectedSubmissionId:
                typeof body.expectedSubmissionId === 'string'
                  ? body.expectedSubmissionId
                  : undefined,
            }),
          });
        } catch (err) {
          return this.json(res, 400, {
            ok: false,
            error: err instanceof Error ? err.message : String(err),
          });
        }
      }
      if (relativePath === '/skills/enable' && method === 'POST') {
        const body = (await this.readBody(req)) as {
          agentId?: unknown;
          skillId?: unknown;
          enabled?: unknown;
        };
        if (typeof body.agentId !== 'string' || typeof body.skillId !== 'string') {
          return this.json(res, 400, { ok: false, error: 'agentId and skillId are required strings' });
        }
        if (typeof body.enabled !== 'boolean') {
          return this.json(res, 400, { ok: false, error: 'enabled must be a boolean' });
        }
        // enable = 让内容上线，同 review 一样要求认证（disable 止血方向放行）
        if (body.enabled && !this.isHostFace(req)) {
          return this.denyHostFace(req, res, {
            unauthenticated:
              'skill_enable_unauthenticated: enabling a skill requires an authenticated deployment (apiKey)',
            action: 'enabling a skill',
          });
        }
        try {
          return this.json(res, 200, {
            ok: true,
            data: await this.gateway.skillSetEnabled({
              agentId: body.agentId,
              skillId: body.skillId,
              enabled: body.enabled,
            }),
          });
        } catch (err) {
          return this.json(res, 400, {
            ok: false,
            error: err instanceof Error ? err.message : String(err),
          });
        }
      }

      // ── 插件管理面（arch/plugin-management-webui.md §2）：盘点只读；启停/配置写在 P2 ──
      if (relativePath === '/plugins' && method === 'GET') {
        const apply = this.configApply;
        if (!apply) {
          return this.json(res, 503, {
            ok: false,
            error: 'plugin_admin_unavailable: config service is not wired',
          });
        }
        return this.json(res, 200, { ok: true, data: apply.getPluginsView() });
      }
      // ── 插件业务配置写（P2b；合并语义：逐键 upsert + unset 删键）──
      const pluginConfigMatch = relativePath.match(/^\/plugins\/(.+)\/config$/);
      if (pluginConfigMatch && method === 'PATCH') {
        // 与启停同闸（拍板 #2 精神：插件写面一律认证）：配置含密钥面，写盘即安全字段变更
        if (!this.isHostFace(req)) {
          return this.denyHostFace(req, res, {
            unauthenticated:
              'plugin_config_unauthenticated: editing plugin config requires an authenticated deployment (apiKey)',
            action: 'editing plugin config',
          });
        }
        const apply = this.configApply;
        if (!apply) {
          return this.json(res, 503, {
            ok: false,
            error: 'plugin_admin_unavailable: config service is not wired',
          });
        }
        const body = ((await this.readBody(req)) ?? {}) as {
          hash?: unknown;
          config?: unknown;
          unset?: unknown;
        };
        if (typeof body.hash !== 'string' || body.hash.length === 0) {
          return this.json(res, 400, { ok: false, error: 'hash is required (optimistic lock)' });
        }
        if (body.config !== undefined && (typeof body.config !== 'object' || body.config === null || Array.isArray(body.config))) {
          return this.json(res, 400, { ok: false, error: 'config must be an object' });
        }
        const unset = body.unset ?? [];
        if (!Array.isArray(unset) || unset.some((key) => typeof key !== 'string')) {
          return this.json(res, 400, { ok: false, error: 'unset must be an array of key strings' });
        }
        try {
          return this.json(res, 200, {
            ok: true,
            data: await apply.setPluginConfig(
              pluginConfigMatch[1]!,
              (body.config ?? {}) as Record<string, unknown>,
              unset as string[],
              body.hash,
            ),
          });
        } catch (err) {
          if (err instanceof ConfigConflictError) {
            return this.json(res, 409, {
              ok: false,
              error: err.message,
              data: { currentHash: err.currentHash },
            });
          }
          return this.json(res, 400, {
            ok: false,
            error: err instanceof Error ? err.message : String(err),
          });
        }
      }

      // ── 插件启停写（P2；arch/plugin-management-webui.md §2）──
      // 贪婪 (.+) 让路径 id（含 `/`）也能命中；服务端对路径 id 显式拒绝
      const pluginToggleMatch = relativePath.match(/^\/plugins\/(.+)\/(enable|disable)$/);
      if (pluginToggleMatch && method === 'POST') {
        // 拍板 #2：enable / disable 双向都要求认证——disable 会砸 provider 引用、
        // 拒新 run，不是纯止血方向（比 skills 的「disable 放行」更严）
        if (!this.isHostFace(req)) {
          return this.denyHostFace(req, res, {
            unauthenticated:
              'plugin_toggle_unauthenticated: enabling or disabling a plugin requires an authenticated deployment (apiKey)',
            action: 'enabling or disabling a plugin',
          });
        }
        const apply = this.configApply;
        if (!apply) {
          return this.json(res, 503, {
            ok: false,
            error: 'plugin_admin_unavailable: config service is not wired',
          });
        }
        const body = ((await this.readBody(req)) ?? {}) as { hash?: unknown };
        if (typeof body.hash !== 'string' || body.hash.length === 0) {
          return this.json(res, 400, { ok: false, error: 'hash is required (optimistic lock)' });
        }
        try {
          return this.json(res, 200, {
            ok: true,
            data: await apply.setPluginEnabled(
              pluginToggleMatch[1]!,
              pluginToggleMatch[2] === 'enable',
              body.hash,
            ),
          });
        } catch (err) {
          if (err instanceof ConfigConflictError) {
            return this.json(res, 409, {
              ok: false,
              error: err.message,
              data: { currentHash: err.currentHash },
            });
          }
          return this.json(res, 400, {
            ok: false,
            error: err instanceof Error ? err.message : String(err),
          });
        }
      }

      // 捕获组含 `/`（relativePath 已在 186 行整体解码，此处不解码）：
      // manifest 读失败行的 id 是目录路径，必须可寻址详情（arch/plugin-management-webui.md §2）
      const pluginDetailMatch = relativePath.match(/^\/plugins\/(.+)$/);
      if (pluginDetailMatch && method === 'GET') {
        const apply = this.configApply;
        if (!apply) {
          return this.json(res, 503, {
            ok: false,
            error: 'plugin_admin_unavailable: config service is not wired',
          });
        }
        const pluginId = pluginDetailMatch[1]!;
        const result = apply.getPluginDetail(pluginId);
        if (!result) {
          return this.json(res, 404, { ok: false, error: `plugin "${pluginId}" not found` });
        }
        return this.json(res, 200, { ok: true, data: result });
      }

      // ── fleet 运维面（MAJ-4）：ops 原语入口（arch/service-topology-p0c.md §5.2）──
      // 宿主面闸（①信任模型收口，评审 BLOCKER-1）：起进程/切流量/摘实例 = 宿主运维
      // 原语——「鉴权随上游闸」在 registry 身份过闸后不再成立，全族显式判宿主面
      if (relativePath === '/fleet' || relativePath.startsWith('/fleet/')) {
        if (!this.isHostFace(req)) {
          return this.denyHostFace(req, res, {
            unauthenticated:
              'fleet_unauthenticated: fleet operations require an authenticated console (configure apiKey)',
            action: 'fleet operations',
          });
        }
      }
      if (relativePath === '/fleet' && method === 'GET') {
        return this.json(res, 200, { ok: true, data: this.gateway.fleetStatus() });
      }
      if (relativePath === '/fleet/spawn' && method === 'POST') {
        const body = (await this.readBody(req)) as {
          version?: unknown;
          buildRef?: unknown;
          n?: unknown;
        };
        if (typeof body.version !== 'string' || typeof body.buildRef !== 'string') {
          return this.json(res, 400, { ok: false, error: 'version and buildRef are required strings' });
        }
        const n = body.n === undefined ? 1 : body.n;
        if (typeof n !== 'number' || !Number.isInteger(n) || n < 1) {
          return this.json(res, 400, { ok: false, error: 'n must be a positive integer' });
        }
        return this.json(res, 200, {
          ok: true,
          data: await this.gateway.fleetSpawn(body.version, body.buildRef, n),
        });
      }
      if (relativePath === '/fleet/weights' && method === 'POST') {
        const body = await this.readBody(req);
        if (!body?.weights || typeof body.weights !== 'object') {
          return this.json(res, 400, { ok: false, error: 'weights object is required' });
        }
        try {
          this.gateway.fleetSetWeights(body.weights as Record<string, number>);
          return this.json(res, 200, { ok: true, data: this.gateway.fleetStatus().route });
        } catch (err) {
          return this.json(res, 400, {
            ok: false,
            error: err instanceof Error ? err.message : String(err),
          });
        }
      }

      if (relativePath === '/fleet/scale' && method === 'POST') {
        const body = await this.readBody(req);
        // MAJ-3 修复：n 必须整数 0-64（防小数截断 drain 全版本 / 无界 spawn）；buildRef 显式
        if (!body?.version || typeof body.buildRef !== 'string') {
          return this.json(res, 400, { ok: false, error: 'version and buildRef are required' });
        }
        if (!Number.isInteger(body.n) || body.n < 0 || body.n > 64) {
          return this.json(res, 400, { ok: false, error: 'n must be an integer in [0,64]' });
        }
        const outcome = await this.gateway.fleetScale(body.version, body.buildRef, body.n);
        return this.json(res, 200, { ok: true, data: outcome });
      }

      if (relativePath === '/fleet/promote' && method === 'POST') {
        const body = (await this.readBody(req)) as { version?: unknown };
        if (typeof body.version !== 'string') {
          return this.json(res, 400, { ok: false, error: 'version is required string' });
        }
        this.gateway.fleetPromote(body.version);
        return this.json(res, 200, { ok: true, data: this.gateway.fleetStatus() });
      }
      if (relativePath === '/fleet/rollback' && method === 'POST') {
        const body = (await this.readBody(req)) as {
          version?: unknown;
          buildRef?: unknown;
          n?: unknown;
        };
        if (typeof body.version !== 'string' || typeof body.buildRef !== 'string') {
          return this.json(res, 400, { ok: false, error: 'version and buildRef are required strings' });
        }
        const n = body.n === undefined ? undefined : body.n;
        if (n !== undefined && (typeof n !== 'number' || !Number.isInteger(n) || n < 1)) {
          return this.json(res, 400, { ok: false, error: 'n must be a positive integer' });
        }
        return this.json(res, 200, {
          ok: true,
          data: await this.gateway.fleetRollback(body.version, body.buildRef, n as number | undefined),
        });
      }
      if (relativePath === '/fleet/drain' && method === 'POST') {
        const body = (await this.readBody(req)) as { instanceId?: unknown };
        if (typeof body.instanceId !== 'string') {
          return this.json(res, 400, { ok: false, error: 'instanceId is required string' });
        }
        await this.gateway.fleetDrain(body.instanceId);
        return this.json(res, 200, { ok: true, data: this.gateway.fleetStatus() });
      }

      if (relativePath === '/agents' && method === 'GET') {
        // §9.1-17 读身份收口（R5 残余）：host 面/平台 admin = 全量（运维语义不变）；
        // 注册用户 = 本租户 agents（agentOwnershipTenant 归属单源），不得枚举他租户 agent id
        const agentsViewer = this.resolveRequestUser(req);
        if (agentsViewer === 'invalid') {
          return this.json(res, 401, { ok: false, error: 'unauthorized: invalid X-Registry-Token' });
        }
        const agents = this.gateway.getRegisteredAgents();
        if (agentsViewer === 'host' || agentsViewer.isPlatformAdmin) {
          return this.json(res, 200, { ok: true, data: agents });
        }
        return this.json(res, 200, {
          ok: true,
          data: agents.filter(
            (a) => this.gateway.agentOwnershipTenant(a.id) === agentsViewer.tenantId,
          ),
        });
      }

      if (relativePath === '/models' && method === 'GET') {
        return this.json(res, 200, {
          ok: true,
          data: this.gateway.getModelCatalog(),
        });
      }

      // ── 配置管理面（arch/config-hot-reload.md）──
      if (relativePath.startsWith('/config/')) {
        return this.handleConfigAdmin(relativePath, method, req, res, url);
      }

      // ── 浏览器引擎管理面（arch/browser-capability.md §3.9；WebUI 设置页）──
      if (relativePath.startsWith('/browser')) {
        return this.handleBrowserAdmin(relativePath, method, req, res);
      }

      if (relativePath === '/providers' && method === 'GET') {
        return this.json(res, 200, {
          ok: true,
          data: this.gateway.getProviderSummaries(),
        });
      }

      if (relativePath === '/commands' && method === 'GET') {
        return this.json(res, 200, {
          ok: true,
          data: this.gateway.getCommandCatalog(),
        });
      }

      if (relativePath === '/issues' && method === 'GET') {
        const status = url.searchParams.get('status') as 'open' | 'resolved' | 'dismissed' | null;
        return this.json(res, 200, {
          ok: true,
          data: this.gateway.listSystemIssues(status ?? undefined),
        });
      }

      const issueDismissMatch = relativePath.match(/^\/issues\/([^/]+)\/dismiss$/);
      if (issueDismissMatch && method === 'POST') {
        this.gateway.getIssueRegistry().dismiss(issueDismissMatch[1]);
        return this.json(res, 200, { ok: true, data: { id: issueDismissMatch[1], status: 'dismissed' } });
      }

      if (relativePath === '/sessions' && method === 'GET') {
        const agentId = url.searchParams.get('agentId') ?? undefined;
        const rawTenant = url.searchParams.get('tenantId');
        if (rawTenant !== null && rawTenant.trim() === '') {
          return this.json(res, 400, { ok: false, error: 'tenantId must be non-empty when given' });
        }
        // 读侧隔离（MAJ-3）：身份在场即按身份收口——租户用户只看本租户，
        // query 自报仅平台 admin 可用；无 X-Registry-Token = 宿主面（apiKey 闸
        // 已验的信任边界，host 管理台全量列表是其正确语义）
        const listIdentity = this.resolveRequestUser(req);
        if (listIdentity === 'invalid') {
          return this.json(res, 401, { ok: false, error: 'unauthorized: invalid X-Registry-Token' });
        }
        let listTenant: string | undefined = rawTenant ?? undefined;
        if (listIdentity !== 'host') {
          if (listTenant !== undefined && !listIdentity.isPlatformAdmin) {
            return this.json(res, 403, {
              ok: false,
              error: 'registry_forbidden: only a platform admin may query another tenant',
            });
          }
          listTenant = listIdentity.tenantId;
        }
        // A2 host 认证面（2026-11-27）：无认证不得操作 host agent——列表显式
        // 查询 host agent = 操作（拒）；未指定 agent 时 host agent 的会话对
        // 无认证面不可见（会话标题亦属内容，从严）。
        const sessions = await this.gateway.listSessions(agentId, listTenant);
        if (!this.isHostFace(req)) {
          if (agentId && this.gateway.getAgentEffectiveMode(agentId) === 'host') {
            return this.denyHostFace(req, res, {
              unauthenticated:
                "security_host_agent_unauthenticated: listing a host-mode agent's sessions requires an authenticated console (configure apiKey)",
              action: "listing a host-mode agent's sessions",
            });
          }
          const visible = sessions.filter(
            (s) => this.gateway.getAgentEffectiveMode(s.agentId) !== 'host',
          );
          return this.json(res, 200, { ok: true, data: visible });
        }
        return this.json(res, 200, { ok: true, data: sessions });
      }

      // 单会话端点租户闸（§9.1-3，T4b）：X-Registry-Token 在场时，目标会话必须属于
      // 身份租户（平台 admin 豁免）；越域按「不存在」回（不泄漏存在性）。
      // 无该头 = 宿主面（apiKey 闸已验），存量语义不变。**前置**于一切
      // /sessions/:id* 分支（含 events 回放——曾因注册在闸前漏放，评审 MAJ-3）。
      // A2 host 认证面（2026-11-27 拍板）：无认证不得操作 host agent——会话级
      // 一切操作（读历史/回放/改会话/发消息 REST 面）全拦。
      const hostSessionMatch = relativePath.match(/^\/sessions\/([^/]+)/);
      if (hostSessionMatch && !this.isHostFace(req)) {
        const hostMode = await this.gateway.getAgentEffectiveModeBySession(
          hostSessionMatch[1],
        );
        if (hostMode === 'host') {
          return this.denyHostFace(req, res, {
            unauthenticated:
              'security_host_agent_unauthenticated: operating a host-mode agent session requires an authenticated console (configure apiKey)',
            action: 'operating a host-mode agent session',
          });
        }
      }
      const singleSessionMatch = relativePath.match(/^\/sessions\/([^/]+)/);
      if (singleSessionMatch) {
        const singleIdentity = this.resolveRequestUser(req);
        if (singleIdentity === 'invalid') {
          return this.json(res, 401, { ok: false, error: 'unauthorized: invalid X-Registry-Token' });
        }
        if (singleIdentity !== 'host' && !singleIdentity.isPlatformAdmin) {
          const target = await this.gateway.getSession(singleSessionMatch[1]);
          let targetTenant = target?.tenantId ?? DEFAULT_TENANT_ID;
          let known = !!target;
          if (!target) {
            // 回落封存注册表：archived→trashed 等对已封存 id 的操作也过租户闸
            // （getSession 只读热库，直接 404 会把租户用户的"归档→回收站"堵死）
            try {
              const entry = (await this.gateway.listArchives()).find(
                (e) => e.sessionId === singleSessionMatch[1],
              );
              if (entry) {
                known = true;
                // 注册表 tenantId 存储为 string；来源=SessionMeta.tenantId（TenantId 品牌），边界收窄
                targetTenant = entry.tenantId as typeof targetTenant;
              }
            } catch {
              // 封存子系统不可用（无 relocate 能力）：无归档可查，按未知处理
            }
          }
          if (!known || targetTenant !== singleIdentity.tenantId) {
            return this.json(res, 404, { ok: false, error: 'Session not found' });
          }
        }
      }

      const sessionEventsMatch = /^\/sessions\/([^/]+)\/events$/.exec(relativePath);
      if (sessionEventsMatch && method === 'GET') {
        // run 事件回放读口（P1-3b，Q3=(a)）：读归档旁路；无历史=空数组
        const events = await this.gateway.readSessionEvents(sessionEventsMatch[1]);
        return this.json(res, 200, { ok: true, data: events });
      }

      const childSessionsMatch = /^\/sessions\/([^/]+)\/children$/.exec(relativePath);
      if (childSessionsMatch && method === 'GET') {
        // 直接子会话（委派 spawnBy 归属，D7）：右栏"子会话"数据源；租户闸已由单会话闸覆盖
        try {
          const children = await this.gateway.listChildSessions(childSessionsMatch[1]);
          return this.json(res, 200, { ok: true, data: children });
        } catch (err) {
          const message = err instanceof Error ? err.message : String(err);
          if (/not found/i.test(message)) {
            return this.json(res, 404, { ok: false, error: message });
          }
          throw err;
        }
      }

      if (relativePath === '/sessions' && method === 'POST') {
        const body = await this.readBody(req);
        if (!body?.agentId) {
          return this.json(res, 400, { ok: false, error: 'agentId is required' });
        }

        // A2 host 认证面（2026-11-27 拍板）：无认证不得操作 host agent——
        // 建会话即操作的开始（后续发消息/读历史都在此会话上）
        if (
          !this.isHostFace(req) &&
          this.gateway.getAgentEffectiveMode(String(body.agentId)) === 'host'
        ) {
          return this.denyHostFace(req, res, {
            unauthenticated:
              'security_host_agent_unauthenticated: creating a session for a host-mode agent requires an authenticated console (configure apiKey)',
            action: 'creating a session for a host-mode agent',
          });
        }

        const metadata = { ...(body.metadata ?? {}) };
        if (typeof body.model === 'string' && body.model) {
          metadata.model = body.model;
        }

        // 租户身份（arch/multi-tenancy.md §9）：X-Registry-Token 在场则按身份定租户
        // （不信 body 自报，防冒领）；坏凭证 fail-loud 401（不静默落 default）；
        // 无该头 = 宿主面调用（apiKey 闸已验），存量语义不变（DEFAULT_TENANT_ID）
        const registrySvc = this.gateway.getRegistry();
        const sessionIdentity = this.resolveRequestUser(req);
        if (sessionIdentity === 'invalid') {
          return this.json(res, 401, { ok: false, error: 'unauthorized: invalid X-Registry-Token' });
        }
        const sessionUser = sessionIdentity === 'host' ? null : sessionIdentity;
        if (sessionUser) {
          // agent 归属校验（§7 硬边界）：registry 托管的 agent 不得跨租户建会话
          const target = registrySvc?.getAgent(body.agentId as import('@octopi-agent/engine/harness/governance/registry/types.js').AgentId);
          if (target && target.tenantId !== sessionUser.tenantId && !sessionUser.isPlatformAdmin) {
            return this.json(res, 403, {
              ok: false,
              error: 'registry_cross_tenant_agent: cannot create a session for another tenant\'s agent',
            });
          }
        }
        let session;
        try {
          session = await this.gateway.createSession({
            agentId: body.agentId,
            sessionId: body.sessionId,
            metadata,
            ...(sessionUser ? { tenantId: sessionUser.tenantId } : {}),
          });
        } catch (err) {
          // session_exists（覆盖拒收）等 → 409/400 明示（MAJ-6 fail-loud，不 500）。
          // sendError 定义在本方法后段（TDZ），此处内联同一映射口径
          const message = err instanceof Error ? err.message : String(err);
          const status = message.includes('_exists')
            ? 409
            : message.includes('_not_found')
              ? 404
              : message.startsWith('registry_forbidden')
                ? 403
                : 400;
          return this.json(res, status, { ok: false, error: message });
        }

        // 与 setSessionModel 同源校验/规范化 model 引用
        if (typeof body.model === 'string' && body.model) {
          try {
            await this.gateway.setSessionModel(session.id, body.model, body.agentId);
          } catch (err) {
            return this.json(res, 400, {
              ok: false,
              error: err instanceof Error ? err.message : String(err),
            });
          }
        }

        return this.json(res, 201, { ok: true, data: session });
      }

      // 单会话闸已前移至 /sessions/:id* 全分支之前（含 events 回放）

      const sessionMatch = relativePath.match(/^\/sessions\/([^/]+)$/);
      if (sessionMatch && method === 'GET') {
        const session = await this.gateway.getSessionView(sessionMatch[1]);
        if (!session) {
          return this.json(res, 404, { ok: false, error: 'Session not found' });
        }

        return this.json(res, 200, { ok: true, data: session });
      }

      const effectRootsMatch = relativePath.match(
        /^\/sessions\/([^/]+)\/effect-roots$/,
      );
      if (effectRootsMatch && method === 'GET') {
        try {
          const data = await this.gateway.getSessionEffectRoots(effectRootsMatch[1]);
          return this.json(res, 200, { ok: true, data });
        } catch (err) {
          const msg = err instanceof Error ? err.message : String(err);
          return this.json(res, msg.includes('not found') ? 404 : 400, {
            ok: false,
            error: msg,
          });
        }
      }
      if (effectRootsMatch && method === 'POST') {
        const body = await this.readBody(req);
        const path = typeof body?.path === 'string' ? body.path : '';
        if (!path.trim()) {
          return this.json(res, 400, { ok: false, error: 'path is required' });
        }
        try {
          const data = await this.gateway.addSessionEffectRoot(
            effectRootsMatch[1],
            path,
          );
          return this.json(res, 200, { ok: true, data });
        } catch (err) {
          const msg = err instanceof Error ? err.message : String(err);
          return this.json(res, msg.includes('not found') ? 404 : 400, {
            ok: false,
            error: msg,
          });
        }
      }
      if (effectRootsMatch && method === 'DELETE') {
        const qPath = url.searchParams.get('path') ?? '';
        const bodyPath = qPath || '';
        if (!bodyPath.trim()) {
          // also accept JSON body for hosts that cannot set DELETE query
          const body = await this.readBody(req);
          const path = typeof body?.path === 'string' ? body.path : '';
          if (!path.trim()) {
            return this.json(res, 400, { ok: false, error: 'path is required' });
          }
          try {
            const data = await this.gateway.removeSessionEffectRoot(
              effectRootsMatch[1],
              path,
            );
            return this.json(res, 200, { ok: true, data });
          } catch (err) {
            const msg = err instanceof Error ? err.message : String(err);
            return this.json(res, msg.includes('not found') ? 404 : 400, {
              ok: false,
              error: msg,
            });
          }
        }
        try {
          const data = await this.gateway.removeSessionEffectRoot(
            effectRootsMatch[1],
            bodyPath,
          );
          return this.json(res, 200, { ok: true, data });
        } catch (err) {
          const msg = err instanceof Error ? err.message : String(err);
          return this.json(res, msg.includes('not found') ? 404 : 400, {
            ok: false,
            error: msg,
          });
        }
      }

      const gitStatusMatch = relativePath.match(/^\/sessions\/([^/]+)\/git-status$/);
      if (gitStatusMatch && method === 'GET') {
        const target = url.searchParams.get('path') ?? '';
        if (!target.trim()) {
          return this.json(res, 400, { ok: false, error: 'path is required' });
        }
        const maxEntriesRaw = url.searchParams.get('maxEntries');
        const maxEntries = maxEntriesRaw === null ? undefined : Number(maxEntriesRaw);
        if (
          maxEntriesRaw !== null &&
          !(Number.isInteger(maxEntries) && (maxEntries as number) >= 1 && (maxEntries as number) <= 2000)
        ) {
          return this.json(res, 400, {
            ok: false,
            error: 'maxEntries must be an integer in 1..2000',
          });
        }
        try {
          const data = await this.gateway.getSessionGitStatus(gitStatusMatch[1], target, {
            maxEntries,
          });
          return this.json(res, 200, { ok: true, data });
        } catch (err) {
          const msg = err instanceof Error ? err.message : String(err);
          // 前缀码精确映射（消息文本不可作为契约）：git_status_busy → 429（可重试，
          // 带 Retry-After）；其余 git_* 是服务端问题 → 500；资源缺失 → 404；默认 500。
          const code = msg.startsWith('path_not_allowed') || msg.startsWith('path_invalid')
            ? 400
            : msg.startsWith('git_status_busy:')
              ? (res.setHeader('Retry-After', '5'), 429)
              : msg.startsWith('git_')
                ? 500
                : msg.startsWith('path_not_found') || msg.includes('not found')
                  ? 404
                  : 500;
          return this.json(res, code, { ok: false, error: msg });
        }
      }

      if (sessionMatch && method === 'PATCH') {
        const body = await this.readBody(req);
        const title = typeof body?.title === 'string' && body.title.trim() ? body.title : undefined;
        const pinned = typeof body?.pinned === 'boolean' ? body.pinned : undefined;
        // 提供了 title 但非法：显式报错，不静默忽略调用方的字段
        if (body?.title !== undefined && !title) {
          return this.json(res, 400, { ok: false, error: 'title must not be empty' });
        }
        if (!title && pinned === undefined) {
          return this.json(res, 400, { ok: false, error: 'title or pinned is required' });
        }
        try {
          let meta;
          if (pinned !== undefined) {
            meta = await this.gateway.setSessionPinned(sessionMatch[1], pinned);
          }
          if (title) {
            meta = await this.gateway.renameSession(sessionMatch[1], title);
          }
          return this.json(res, 200, { ok: true, data: meta });
        } catch (err) {
          const msg = err instanceof Error ? err.message : String(err);
          const code = msg.includes('not found') ? 404 : 400;
          return this.json(res, code, { ok: false, error: msg });
        }
      }

      if (sessionMatch && method === 'DELETE') {
        try {
          const result = await this.gateway.deleteSession(sessionMatch[1]);
          return this.json(res, 200, { ok: true, data: { id: sessionMatch[1], ...result } });
        } catch (err) {
          const msg = err instanceof Error ? err.message : String(err);
          const code = msg.includes('session_running')
            ? 409
            : msg.includes('not found')
              ? 404
              : 400;
          return this.json(res, code, { ok: false, error: msg });
        }
      }

      // ── 会话封存（归档/回收站；arch/session-archive-recycle.md §4） ──

      const sessionArchiveMatch = relativePath.match(/^\/sessions\/([^/]+)\/archive$/);
      if (sessionArchiveMatch && method === 'POST') {
        // 租户闸由 /sessions/:id* 单会话闸覆盖（在本分支之前）
        try {
          const result = await this.gateway.archiveSession(sessionArchiveMatch[1]);
          return this.json(res, 200, { ok: true, data: { id: sessionArchiveMatch[1], ...result } });
        } catch (err) {
          const msg = err instanceof Error ? err.message : String(err);
          const code = msg.includes('session_running')
            ? 409
            : msg.includes('not found')
              ? 404
              : 400;
          return this.json(res, code, { ok: false, error: msg });
        }
      }

      const archivesListMatch = relativePath.match(/^\/archives$/);
      if (archivesListMatch && method === 'GET') {
        const identity = this.resolveRequestUser(req);
        if (identity === 'invalid') {
          return this.json(res, 401, { ok: false, error: 'unauthorized: invalid X-Registry-Token' });
        }
        const stateRaw = url.searchParams.get('state');
        if (stateRaw !== null && stateRaw !== 'archived' && stateRaw !== 'trashed') {
          // 非法参数不静默当"全部"（fail loud）
          return this.json(res, 400, {
            ok: false,
            error: `invalid state: ${stateRaw} (expected archived|trashed)`,
          });
        }
        const state = stateRaw === 'archived' || stateRaw === 'trashed' ? stateRaw : undefined;
        let items;
        try {
          items = await this.gateway.listArchives(state);
        } catch (err) {
          const msg = err instanceof Error ? err.message : String(err);
          return this.json(res, msg.includes('archive_unavailable') ? 400 : 500, {
            ok: false,
            error: msg,
          });
        }
        // 租户可见性（与 /sessions/:id* 同款）：非宿主/平台 admin 只见本租户
        if (identity !== 'host' && !identity.isPlatformAdmin) {
          items = items.filter((e) => e.tenantId === identity.tenantId);
        }
        return this.json(res, 200, { ok: true, data: items });
      }

      if (archivesListMatch && method === 'DELETE') {
        // 清空回收站（批量不可逆）：确认闩 + 仅接受 state=trashed；返回 { purged, bytes, warnings }
        if (url.searchParams.get('confirm') !== 'true') {
          return this.json(res, 400, {
            ok: false,
            error: 'confirm=true is required for emptying the trash',
          });
        }
        const stateRaw = url.searchParams.get('state');
        if (stateRaw !== 'trashed') {
          // 非法参数不静默当"全部回收站"（fail loud）
          return this.json(res, 400, {
            ok: false,
            error: `invalid state: ${stateRaw ?? '(missing)'} (expected trashed)`,
          });
        }
        const identity = this.resolveRequestUser(req);
        if (identity === 'invalid') {
          return this.json(res, 401, { ok: false, error: 'unauthorized: invalid X-Registry-Token' });
        }
        try {
          const result = await this.gateway.purgeTrash(
            identity !== 'host' && !identity.isPlatformAdmin ? identity.tenantId : null,
          );
          return this.json(res, 200, { ok: true, data: result });
        } catch (err) {
          const msg = err instanceof Error ? err.message : String(err);
          return this.json(res, msg.includes('archive_unavailable') ? 400 : 500, {
            ok: false,
            error: msg,
          });
        }
      }

      const archiveExportMatch = relativePath.match(/^\/archives\/([^/]+)\/export$/);
      if (archiveExportMatch && method === 'GET') {
        // 归档包导出（P3）：原始 .tar.gz 下载；含回收站条目（TTL 前抢救）
        const identity = this.resolveRequestUser(req);
        if (identity === 'invalid') {
          return this.json(res, 401, { ok: false, error: 'unauthorized: invalid X-Registry-Token' });
        }
        try {
          const record = await this.gateway.getArchiveExport(
            archiveExportMatch[1]!,
          );
          if (!record) {
            return this.json(res, 404, { ok: false, error: 'archive entry not found' });
          }
          // 租户闸：非宿主/平台管理员仅本租户；越域与不存在同形（不泄漏存在性）
          if (
            identity !== 'host' &&
            !identity.isPlatformAdmin &&
            (record.entry.tenantId ?? 'default') !== identity.tenantId
          ) {
            return this.json(res, 404, { ok: false, error: 'archive entry not found' });
          }
          const downloadName = `${record.entry.sessionId}.tar.gz`;
          const asciiName = downloadName.replace(/[^\x20-\x7e]/g, '_').replace(/["\\]/g, '_');
          res.statusCode = 200;
          res.setHeader('Content-Type', 'application/gzip');
          res.setHeader('X-Content-Type-Options', 'nosniff');
          res.setHeader(
            'Content-Disposition',
            `attachment; filename="${asciiName}"; filename*=UTF-8''${encodeURIComponent(downloadName)}`,
          );
          const { createReadStream } = await import('node:fs');
          const stream = createReadStream(record.bundlePath);
          stream.on('error', () => {
            res.destroy();
          });
          stream.pipe(res);
          return true;
        } catch (err) {
          const msg = err instanceof Error ? err.message : String(err);
          return this.json(res, msg.includes('entry_not_ready') ? 409 : 500, {
            ok: false,
            error: msg,
          });
        }
      }

      const archiveRestoreMatch = relativePath.match(/^\/archives\/([^/]+)\/restore$/);
      if (archiveRestoreMatch && method === 'POST') {
        const identity = this.resolveRequestUser(req);
        if (identity === 'invalid') {
          return this.json(res, 401, { ok: false, error: 'unauthorized: invalid X-Registry-Token' });
        }
        try {
          const entry = (await this.gateway.listArchives()).find((e) => e.sessionId === archiveRestoreMatch[1]);
          if (!entry || (identity !== 'host' && !identity.isPlatformAdmin && entry.tenantId !== identity.tenantId)) {
            // 404（非 403）：不泄漏他租户封存的存在性
            return this.json(res, 404, { ok: false, error: 'Not found' });
          }
          const result = await this.gateway.restoreArchive(archiveRestoreMatch[1]);
          return this.json(res, 200, { ok: true, data: result });
        } catch (err) {
          const msg = err instanceof Error ? err.message : String(err);
          const code = /not found/.test(msg)
            ? 404
            : /archive_unavailable|session_id_conflict|entry_not_ready|bundle_manifest_invalid|group_partial/.test(msg)
              ? 400
              : 500; // 非输入错误不伪装成客户端错误（可观测）
          return this.json(res, code, { ok: false, error: msg });
        }
      }

      const archivePurgeMatch = relativePath.match(/^\/archives\/([^/]+)$/);
      if (archivePurgeMatch && method === 'DELETE') {
        // 彻底删除（不可逆）：API 层确认闩，误触直达一律拒绝
        if (url.searchParams.get('confirm') !== 'true') {
          return this.json(res, 400, {
            ok: false,
            error: 'confirm=true is required for permanent delete',
          });
        }
        const identity = this.resolveRequestUser(req);
        if (identity === 'invalid') {
          return this.json(res, 401, { ok: false, error: 'unauthorized: invalid X-Registry-Token' });
        }
        try {
          const entry = (await this.gateway.listArchives()).find((e) => e.sessionId === archivePurgeMatch[1]);
          if (!entry || (identity !== 'host' && !identity.isPlatformAdmin && entry.tenantId !== identity.tenantId)) {
            return this.json(res, 404, { ok: false, error: 'Not found' });
          }
          const result = await this.gateway.purgeArchive(archivePurgeMatch[1]);
          return this.json(res, 200, { ok: true, data: result });
        } catch (err) {
          const msg = err instanceof Error ? err.message : String(err);
          const code = /not found/.test(msg)
            ? 404
            : /archive_unavailable|entry_not_ready|group_partial/.test(msg)
              ? 400
              : 500;
          return this.json(res, code, { ok: false, error: msg });
        }
      }

      const messageMatch = relativePath.match(/^\/sessions\/([^/]+)\/messages$/);
      if (messageMatch && method === 'GET') {
        const limit = Math.min(Math.max(Number(url.searchParams.get('limit') ?? '50'), 1), 200);
        const cursor = url.searchParams.get('cursor') ?? undefined;
        const directionRaw = url.searchParams.get('direction');
        const direction = directionRaw === 'backward' || directionRaw === 'forward' ? directionRaw : undefined;
        const page = await this.gateway.getSessionMessages(messageMatch[1], { limit, cursor, direction });
        return this.json(res, 200, { ok: true, data: page });
      }

      // turn 定位索引：user 角色消息轻量投影（语义分类由 web 层统一执行）
      const userMessagesMatch = relativePath.match(/^\/sessions\/([^/]+)\/user-messages$/);
      if (userMessagesMatch && method === 'GET') {
        try {
          const projection = await this.gateway.getSessionUserMessages(userMessagesMatch[1]);
          return this.json(res, 200, { ok: true, data: projection });
        } catch (err) {
          const msg = err instanceof Error ? err.message : String(err);
          return this.json(res, msg.includes('not found') ? 404 : 400, { ok: false, error: msg });
        }
      }

      const branchMatch = relativePath.match(/^\/sessions\/([^/]+)\/branch$/);
      if (branchMatch && method === 'POST') {
        const body = await this.readBody(req);
        const beforeIndex = body?.beforeIndex;
        if (!Number.isInteger(beforeIndex)) {
          return this.json(res, 400, { ok: false, error: 'beforeIndex (integer) is required' });
        }
        try {
          const meta = await this.gateway.branchSession(branchMatch[1], {
            beforeIndex: beforeIndex as number,
            agentId: typeof body?.agentId === 'string' ? body.agentId : undefined,
          });
          return this.json(res, 201, { ok: true, data: meta });
        } catch (err) {
          const msg = err instanceof Error ? err.message : String(err);
          const code = msg.includes('not found') ? 404 : 400;
          return this.json(res, code, { ok: false, error: msg });
        }
      }

      const truncateMatch = relativePath.match(/^\/sessions\/([^/]+)\/messages\/truncate$/);
      if (truncateMatch && method === 'POST') {
        const body = await this.readBody(req);
        const fromIndex = body?.fromIndex;
        if (!Number.isInteger(fromIndex)) {
          return this.json(res, 400, { ok: false, error: 'fromIndex (integer) is required' });
        }
        try {
          const result = await this.gateway.truncateMessagesFrom(
            truncateMatch[1],
            fromIndex as number,
          );
          return this.json(res, 200, { ok: true, data: result });
        } catch (err) {
          const msg = err instanceof Error ? err.message : String(err);
          const code = msg.includes('not found') ? 404 : 400;
          return this.json(res, code, { ok: false, error: msg });
        }
      }

      // ── 会话附件（OP-15）──
      // 已 release 文件内容（send_file）GET/列表
      const fileContentMatch = relativePath.match(/^\/sessions\/([^/]+)\/files\/([^/]+)$/);
      if (fileContentMatch && method === 'GET') {
        const sessionId = fileContentMatch[1];
        const fileId = fileContentMatch[2];
        const rangeHeader = req.headers['range'] as string | undefined;
        const result = await this.gateway.getSessionFileContent(sessionId, fileId, {
          rangeHeader,
        });
        if (!result) {
          return this.json(res, 404, { ok: false, error: 'file not released for this session' });
        }
        if (result.ok === false) {
          if (result.reason === 'unsatisfiable') {
            res.statusCode = 416;
            res.setHeader('Content-Range', `bytes */${result.totalSize ?? 0}`);
            res.setHeader('X-Content-Type-Options', 'nosniff');
            res.end();
            return true;
          }
          return this.json(res, 404, { ok: false, error: result.reason });
        }
        const { record, contentPath, totalSize, start, end, ranged, handle } = result;
        const length = totalSize === 0 ? 0 : end - start + 1;
        // 防 XSS：一律 attachment + nosniff；WebUI 走 fetch/blob
        res.statusCode = ranged ? 206 : 200;
        res.setHeader('Content-Type', 'application/octet-stream');
        res.setHeader('Content-Length', String(length));
        res.setHeader('Accept-Ranges', 'bytes');
        res.setHeader('X-Content-Type-Options', 'nosniff');
        res.setHeader('X-Content-Type', record.mime || 'application/octet-stream');
        res.setHeader('X-File-Name', encodeURIComponent(record.name));
        res.setHeader('X-File-Id', record.fileId);
        const asciiName = record.name.replace(/[^\x20-\x7e]/g, '_').replace(/["\\]/g, '_');
        res.setHeader(
          'Content-Disposition',
          `attachment; filename="${asciiName}"; filename*=UTF-8''${encodeURIComponent(record.name)}`,
        );
        if (ranged) {
          res.setHeader('Content-Range', `bytes ${start}-${end}/${totalSize}`);
        }
        await handle.close().catch(() => {});
        if (length === 0) {
          res.end();
          return true;
        }
        const { createReadStream } = await import('node:fs');
        const stream = createReadStream(contentPath, { start, end });
        stream.on('error', () => {
          res.destroy();
        });
        stream.pipe(res);
        return true;
      }
      const fileListMatch = relativePath.match(/^\/sessions\/([^/]+)\/files$/);
      if (fileListMatch && method === 'GET') {
        return this.json(res, 200, {
          ok: true,
          data: await this.gateway.listSessionFileReleases(fileListMatch[1]),
        });
      }

      const attachmentsMatch = relativePath.match(/^\/sessions\/([^/]+)\/attachments$/);
      if (attachmentsMatch && method === 'GET') {
        const items = await this.gateway.listSessionAttachments(attachmentsMatch[1]);
        return this.json(res, 200, { ok: true, data: items });
      }
      if (attachmentsMatch && method === 'POST') {
        // 附件上传 body 上限从服务端生效限额推导（base64 膨胀 4/3 + JSON 开销余量）：
        // 传输闸不得低于配置限额，否则配置宣称的上限不可达（如 100MB 单文件被 64MB
        // 请求体截断）。整批上传的合法上界 = 会话可持有总量（maxTotalBytes），
        // 单文件由 maxFileBytes 保底；两者取大后换算。
        const uploadLimits = await this.gateway.getSessionAttachmentLimits(attachmentsMatch[1]);
        const uploadBodyCap = Math.max(
          this.maxBodyBytes,
          Math.ceil((Math.max(uploadLimits.maxFileBytes, uploadLimits.maxTotalBytes) * 4) / 3) +
            64 * 1024,
        );
        const body = await this.readBody(req, uploadBodyCap);
        const files = Array.isArray(body?.files) ? body.files : body?.name ? [body] : [];
        if (files.length === 0) {
          return this.json(res, 400, { ok: false, error: 'files[] or {name,dataBase64|text} required' });
        }
        try {
          const items = await this.gateway.uploadSessionAttachments(attachmentsMatch[1], files);
          return this.json(res, 201, { ok: true, data: items });
        } catch (err) {
          return this.json(res, 400, {
            ok: false,
            error: err instanceof Error ? err.message : String(err),
          });
        }
      }
      const attachmentLimitsMatch = relativePath.match(
        /^\/sessions\/([^/]+)\/attachments\/limits$/,
      );
      if (attachmentLimitsMatch && method === 'GET') {
        const limits = await this.gateway.getSessionAttachmentLimits(attachmentLimitsMatch[1]);
        return this.json(res, 200, { ok: true, data: limits });
      }
      const attachmentOneMatch = relativePath.match(/^\/sessions\/([^/]+)\/attachments\/([^/]+)$/);
      if (attachmentOneMatch && method === 'DELETE') {
        const removed = await this.gateway.deleteSessionAttachment(
          attachmentOneMatch[1],
          attachmentOneMatch[2],
        );
        if (!removed) return this.json(res, 404, { ok: false, error: 'attachment not found' });
        return this.json(res, 200, { ok: true, data: { id: attachmentOneMatch[2], removed: true } });
      }
      const attachmentPromoteMatch = relativePath.match(
        /^\/sessions\/([^/]+)\/attachments\/([^/]+)\/promote$/,
      );
      const attachmentSearchableMatch = relativePath.match(
        /^\/sessions\/([^/]+)\/attachments\/([^/]+)\/make-searchable$/,
      );
      if (attachmentSearchableMatch && method === 'POST') {
        try {
          const result = await this.gateway.makeAttachmentSearchable(
            attachmentSearchableMatch[1],
            attachmentSearchableMatch[2],
          );
          return this.json(res, 200, { ok: true, data: result });
        } catch (err) {
          return this.json(res, 400, {
            ok: false,
            error: err instanceof Error ? err.message : String(err),
          });
        }
      }
      if (attachmentPromoteMatch && method === 'POST') {
        const body = await this.readBody(req);
        const projectKey = body?.projectKey as string | undefined;
        if (!projectKey) {
          return this.json(res, 400, { ok: false, error: 'projectKey is required' });
        }
        try {
          const result = await this.gateway.promoteSessionAttachment(
            attachmentPromoteMatch[1],
            attachmentPromoteMatch[2],
            { projectKey, targetSourceId: body?.targetSourceId },
          );
          return this.json(res, 200, { ok: true, data: result });
        } catch (err) {
          return this.json(res, 400, {
            ok: false,
            error: err instanceof Error ? err.message : String(err),
          });
        }
      }

      const tasksMatch = relativePath.match(/^\/sessions\/([^/]+)\/tasks$/);
      if (tasksMatch && method === 'GET') {
        const agentId = url.searchParams.get('agentId') ?? undefined;
        try {
          const tasks = await this.gateway.getSessionTasks(tasksMatch[1], agentId ?? undefined);
          return this.json(res, 200, { ok: true, data: tasks ?? [] });
        } catch (err) {
          const message = err instanceof Error ? err.message : String(err);
          if (/not found/i.test(message)) {
            return this.json(res, 404, { ok: false, error: message });
          }
          throw err;
        }
      }

      const schedulesMatch = relativePath.match(/^\/sessions\/([^/]+)\/schedules$/);
      if (schedulesMatch && method === 'GET') {
        try {
          const data = await this.gateway.getSessionSchedules(schedulesMatch[1]);
          return this.json(res, 200, { ok: true, data });
        } catch (err) {
          const message = err instanceof Error ? err.message : String(err);
          if (/not found/i.test(message)) {
            return this.json(res, 404, { ok: false, error: message });
          }
          throw err;
        }
      }

      const scheduleActionMatch = relativePath.match(
        /^\/sessions\/([^/]+)\/schedules\/([^/]+)\/(cancel|pause|resume)$/,
      );
      if (scheduleActionMatch && method === 'POST') {
        const action = scheduleActionMatch[3] as 'cancel' | 'pause' | 'resume';
        try {
          const body = await this.readBody(req).catch(() => null);
          const reason =
            body && typeof body.reason === 'string' ? body.reason : undefined;
          const data = await this.gateway.controlSchedule(
            scheduleActionMatch[1],
            scheduleActionMatch[2],
            action,
            reason,
          );
          return this.json(res, 200, { ok: true, data });
        } catch (err) {
          const message = err instanceof Error ? err.message : String(err);
          if (/not found/i.test(message)) {
            return this.json(res, 404, { ok: false, error: message });
          }
          return this.json(res, 400, { ok: false, error: message });
        }
      }

      // ── 通知审计（arch/notification-endpoints.md §3.1）：发送/配对记录只读时间线 ──
      // 读回 audit/notifications.jsonl 尾部（read-only；不含配对码材料）。运行视图，不承载配置。
      const notificationAuditMatch = relativePath.match(/^\/notifications\/audit$/);
      if (notificationAuditMatch && method === 'GET') {
        // 未认证不给审计运营信息（endpointId/失败原因/锁定计数——A2 host 认证面口径）。
        // 对齐 /service/restart、/skills/review「未认证拒」先例：审计是运维面，只读也拒。
        if (!this.isHostFace(req)) {
          return this.denyHostFace(req, res, {
            unauthenticated:
              'notification_audit_unauthenticated: reading the delivery audit log requires an authenticated console (configure apiKey)',
            action: 'reading the delivery audit log',
          });
        }
        try {
          const { readNotificationAudit, notificationAuditPath } = await import(
            '../../gateway/notification-audit.js'
          );
          const { getOctopiHome } = await import('@octopi-agent/engine/paths.js');
          // limit 下界钳 1（负数/0 会绕过上限，见 notification-audit readNotificationAudit）
          const limit = Math.min(Math.max(Number(url.searchParams.get('limit') ?? 200) || 200, 1), 500);
          const rows = readNotificationAudit(notificationAuditPath(getOctopiHome()), limit);
          return this.json(res, 200, { ok: true, data: rows });
        } catch (err) {
          // 错误串不带服务器绝对路径（readNotificationAudit 已剥离路径；此处兜底不回本地化 message）
          void err;
          return this.json(res, 500, {
            ok: false,
            error: 'notification_audit_read_failed: could not read the delivery audit log',
          });
        }
      }

      // ── 通知中心（arch/jobs.md §4）──
      const notificationsMatch = relativePath.match(/^\/notifications$/);
      if (notificationsMatch && method === 'GET') {
        try {
          const rows = this.gateway.listNotifications({
            unreadOnly: url.searchParams.get('unreadOnly') === '1',
            limit: Math.min(Number(url.searchParams.get('limit') ?? 50) || 50, 200),
          }) as Array<{ jobId?: string; [k: string]: unknown }>;
          // A2 式过滤：未认证时 host 模式 agent 的执行摘要不可见
          const visible = this.isHostFace(req)
            ? rows
            : rows.filter((row) => {
                const agentId = typeof row.jobId === 'string' ? this.jobAgentId(row.jobId) : undefined;
                return !agentId || this.gateway.getAgentEffectiveMode(agentId) !== 'host';
              });
          return this.json(res, 200, {
            ok: true,
            data: visible,
          });
        } catch (err) {
          return this.json(res, 503, {
            ok: false,
            error: err instanceof Error ? err.message : String(err),
          });
        }
      }
      const notificationsReadAllMatch = relativePath.match(/^\/notifications\/read-all$/);
      if (notificationsReadAllMatch && method === 'POST') {
        try {
          this.gateway.markAllNotificationsRead();
          return this.json(res, 200, { ok: true, data: { readAll: true } });
        } catch (err) {
          return this.json(res, 500, {
            ok: false,
            error: err instanceof Error ? err.message : String(err),
          });
        }
      }
      const notificationReadMatch = relativePath.match(/^\/notifications\/([^/]+)\/read$/);
      if (notificationReadMatch && method === 'POST') {
        try {
          this.gateway.markNotificationRead(notificationReadMatch[1]);
          return this.json(res, 200, { ok: true, data: { runId: notificationReadMatch[1], read: true } });
        } catch (err) {
          return this.json(res, 500, {
            ok: false,
            error: err instanceof Error ? err.message : String(err),
          });
        }
      }

      // ── 渠道实例管理（arch/integrations-ux.md）：channels[] 向导式 CRUD ──
      // 读=脱敏投影（无密钥值）；写走 endpointWriteGate 同闸（A2 口径）
      const channelInstancesMatch = relativePath.match(/^\/channels\/instances$/);
      if (channelInstancesMatch && method === 'GET') {
        try {
          if (!this.configApply) {
            return this.json(res, 503, {
              ok: false,
              error: 'channels_admin_unavailable: config apply service not wired',
            });
          }
          return this.json(res, 200, { ok: true, data: this.configApply.getChannelsView() });
        } catch (err) {
          return this.json(res, 503, {
            ok: false,
            error: err instanceof Error ? err.message : String(err),
          });
        }
      }
      if (channelInstancesMatch && method === 'POST') {
        if (this.endpointWriteGate(req, res)) return true;
        const body = await this.readBody(req).catch(() => null);
        try {
          if (!this.configApply) {
            return this.json(res, 503, {
              ok: false,
              error: 'channels_admin_unavailable: config apply service not wired',
            });
          }
          const { expectedHash, ...input } = (body ?? {}) as Record<string, unknown>;
          const created = await this.configApply.createChannelInstance(
            input as Parameters<NonNullable<typeof this.configApply>['createChannelInstance']>[0],
            typeof expectedHash === 'string' ? expectedHash : undefined,
          );
          return this.json(res, 201, { ok: true, data: created });
        } catch (err) {
          return this.channelAdminErrorResponse(res, err);
        }
      }

      // 端点 target 选择器数据源（管理面只读）：最近入站会话（新→旧）。
      // 无 listConversations SPI 的渠道返回空列表（UI 回落手动填写）。
      const channelConversationsMatch = relativePath.match(/^\/channels\/instances\/([^/]+)\/conversations$/);
      if (channelConversationsMatch && method === 'GET') {
        // conversationId = 收件人可定位标识（PII）——无认证部署不给匿名枚举
        // （对齐端点读面 redactTarget 的 PII 口径；选择器必须拿到真 ID，脱敏
        // 即失去功能，故 fail-loud 拒绝而非静默返回空）（review F2）
        if (!this.isHostFace(req)) {
          return this.denyHostFace(req, res, {
            unauthenticated:
              'channel_conversations_unauthenticated: listing conversations requires an authenticated deployment (apiKey)',
            action: 'listing conversations',
          });
        }
        try {
          const conversations = await this.gateway.listChannelConversations(
            channelConversationsMatch[1],
          );
          return this.json(res, 200, { ok: true, data: { conversations } });
        } catch (err) {
          return this.channelAdminErrorResponse(res, err);
        }
      }

      // 配对（拍板 2026-12-15）：活实例操作直达主进程（WebUI → adapter.pair()）——
      // agent 工具侧跨进程取不到实例，配对只走这条管理面路径。写类闸同 A2 口径。
      const channelPairMatch = relativePath.match(/^\/channels\/instances\/([^/]+)\/pair$/);
      if (channelPairMatch && method === 'POST') {
        if (this.endpointWriteGate(req, res)) return true;
        try {
          const paired = await this.gateway.pairChannelInstance(
            channelPairMatch[1],
          );
          return this.json(res, 200, { ok: true, data: paired });
        } catch (err) {
          return this.channelAdminErrorResponse(res, err);
        }
      }

      const channelInstanceMatch = relativePath.match(/^\/channels\/instances\/([^/]+)$/);
      if (channelInstanceMatch && method === 'PATCH') {
        if (this.endpointWriteGate(req, res)) return true;
        const body = await this.readBody(req).catch(() => null);
        try {
          if (!this.configApply) {
            return this.json(res, 503, {
              ok: false,
              error: 'channels_admin_unavailable: config apply service not wired',
            });
          }
          const { expectedHash, ...input } = (body ?? {}) as Record<string, unknown>;
          const updated = await this.configApply.updateChannelInstance(
            channelInstanceMatch[1],
            input as Parameters<NonNullable<typeof this.configApply>['updateChannelInstance']>[1],
            typeof expectedHash === 'string' ? expectedHash : undefined,
          );
          return this.json(res, 200, { ok: true, data: updated });
        } catch (err) {
          return this.channelAdminErrorResponse(res, err);
        }
      }
      if (channelInstanceMatch && method === 'DELETE') {
        if (this.endpointWriteGate(req, res)) return true;
        try {
          if (!this.configApply) {
            return this.json(res, 503, {
              ok: false,
              error: 'channels_admin_unavailable: config apply service not wired',
            });
          }
          const deleted = await this.configApply.deleteChannelInstance(
            channelInstanceMatch[1],
            typeof url.searchParams.get('expectedHash') === 'string' &&
              url.searchParams.get('expectedHash') !== ''
              ? (url.searchParams.get('expectedHash') as string)
              : undefined,
          );
          return this.json(res, 200, { ok: true, data: deleted });
        } catch (err) {
          return this.channelAdminErrorResponse(res, err);
        }
      }

      const channelCheckMatch = relativePath.match(/^\/channels\/instances\/([^/]+)\/check$/);
      if (channelCheckMatch && method === 'POST') {
        if (this.endpointWriteGate(req, res)) return true;
        try {
          if (!this.configApply) {
            return this.json(res, 503, {
              ok: false,
              error: 'channels_admin_unavailable: config apply service not wired',
            });
          }
          return this.json(res, 200, {
            ok: true,
            data: await this.configApply.checkChannelInstance(
              channelCheckMatch[1],
            ),
          });
        } catch (err) {
          return this.channelAdminErrorResponse(res, err);
        }
      }

      // ── 置驱动定时任务（arch/jobs.md §6）──
      // 通知渠道枚举（必须先于 /jobs/:id 配，否则 'channels' 会被当 id）
      const jobChannelsMatch = relativePath.match(/^\/jobs\/channels$/);
      if (jobChannelsMatch && method === 'GET') {
        try {
          return this.json(res, 200, {
            ok: true,
            data: this.gateway.listJobNotificationChannels(),
          });
        } catch (err) {
          return this.json(res, 503, {
            ok: false,
            error: err instanceof Error ? err.message : String(err),
          });
        }
      }

      const jobsMatch = relativePath.match(/^\/jobs$/);
      if (jobsMatch && method === 'GET') {
        try {
          const all = this.gateway.listJobs() as unknown as Array<{
            job?: { agentId?: string };
            [k: string]: unknown;
          }>;
          const errors = this.gateway.listJobErrors();
          // 隐式过滤（A2 口径）：未认证时 host 模式 agent 的任务不出现
          const visible = this.isHostFace(req)
            ? all
            : all.filter(
                (item) =>
                  typeof item.job?.agentId !== 'string' ||
                  this.gateway.getAgentEffectiveMode(item.job.agentId) !== 'host',
              );
          return this.json(res, 200, { ok: true, data: { jobs: visible, errors } });
        } catch (err) {
          return this.json(res, 503, {
            ok: false,
            error: err instanceof Error ? err.message : String(err),
          });
        }
      }
      if (jobsMatch && method === 'POST') {
        const body = await this.readBody(req).catch(() => null);
        const agentId = (body as { agentId?: unknown } | null)?.agentId;
        if (this.jobHostGate(req, res, typeof agentId === 'string' ? agentId : undefined)) return true;
        try {
          const created = this.gateway.createJob(body as never);
          return this.json(res, 201, { ok: true, data: created });
        } catch (err) {
          return this.jobErrorResponse(res, err);
        }
      }

      const jobRunsMatch = relativePath.match(/^\/jobs\/([^/]+)\/runs$/);
      if (jobRunsMatch && method === 'GET') {
        if (this.jobHostGate(req, res, this.jobAgentId(jobRunsMatch[1]))) return true;
        const limit = Math.min(Number(url.searchParams.get('limit') ?? 50) || 50, 200);
        const offset = Math.max(Number(url.searchParams.get('offset') ?? 0) || 0, 0);
        try {
          return this.json(res, 200, {
            ok: true,
            data: this.gateway.listJobRuns(jobRunsMatch[1], { limit, offset }),
          });
        } catch (err) {
          return this.jobErrorResponse(res, err);
        }
      }

      const jobRunNowMatch = relativePath.match(/^\/jobs\/([^/]+)\/run-now$/);
      if (jobRunNowMatch && method === 'POST') {
        if (this.jobHostGate(req, res, this.jobAgentId(jobRunNowMatch[1]))) return true;
        try {
          const run = await this.gateway.runJobNow(jobRunNowMatch[1]);
          return this.json(res, 200, { ok: true, data: run });
        } catch (err) {
          return this.jobErrorResponse(res, err);
        }
      }

      // 确认闸（arch/jobs.md 附录 A.4）：批准 / 拒绝 agent 创建的 script 任务
      const jobApproveMatch = relativePath.match(/^\/jobs\/([^/]+)\/approve$/);
      if (jobApproveMatch && method === 'POST') {
        if (this.jobHostGate(req, res, this.jobAgentId(jobApproveMatch[1]))) return true;
        const body = await this.readBody(req).catch(() => null);
        const hash = (body as { expectedHash?: unknown } | null)?.expectedHash;
        try {
          const updated = this.gateway.approveJob(
            jobApproveMatch[1],
            typeof hash === 'string' ? hash : undefined,
            this.approverIdentity ?? 'user',
          );
          return this.json(res, 200, { ok: true, data: updated });
        } catch (err) {
          return this.jobErrorResponse(res, err);
        }
      }
      const jobRejectMatch = relativePath.match(/^\/jobs\/([^/]+)\/reject$/);
      if (jobRejectMatch && method === 'POST') {
        if (this.jobHostGate(req, res, this.jobAgentId(jobRejectMatch[1]))) return true;
        const body = await this.readBody(req).catch(() => null);
        const hash = (body as { expectedHash?: unknown } | null)?.expectedHash;
        try {
          const updated = this.gateway.rejectJob(
            jobRejectMatch[1],
            typeof hash === 'string' ? hash : undefined,
          );
          return this.json(res, 200, { ok: true, data: updated });
        } catch (err) {
          return this.jobErrorResponse(res, err);
        }
      }

      const jobOneMatch = relativePath.match(/^\/jobs\/([^/]+)$/);
      if (jobOneMatch && method === 'GET') {
        if (this.jobHostGate(req, res, this.jobAgentId(jobOneMatch[1]))) return true;
        try {
          return this.json(res, 200, { ok: true, data: this.gateway.getJob(jobOneMatch[1]) });
        } catch (err) {
          return this.jobErrorResponse(res, err);
        }
      }
      if (jobOneMatch && method === 'PATCH') {
        const body = await this.readBody(req).catch(() => null);
        const { expectedHash, ...patch } = (body ?? {}) as Record<string, unknown>;
        const patchAgentId = typeof patch.agentId === 'string' ? patch.agentId : undefined;
        if (this.jobHostGate(req, res, patchAgentId ?? this.jobAgentId(jobOneMatch[1]))) return true;
        try {
          const updated = this.gateway.updateJob(
            jobOneMatch[1],
            patch,
            typeof expectedHash === 'string' ? expectedHash : undefined,
          );
          return this.json(res, 200, { ok: true, data: updated });
        } catch (err) {
          return this.jobErrorResponse(res, err);
        }
      }
      if (jobOneMatch && method === 'DELETE') {
        if (this.jobHostGate(req, res, this.jobAgentId(jobOneMatch[1]))) return true;
        const expectedHash = url.searchParams.get('expectedHash') ?? undefined;
        try {
          this.gateway.deleteJob(jobOneMatch[1], expectedHash);
          return this.json(res, 200, { ok: true, data: { id: jobOneMatch[1], deleted: true } });
        } catch (err) {
          return this.jobErrorResponse(res, err);
        }
      }

      // ── 回复收件箱（arch/outbound-messaging.md §5「管理面可见」；读口径同端点：
      //    未认证脱敏正文（私信内容与会话同敏），损坏行错误上浮）──
      const repliesMatch = relativePath.match(/^\/notifications\/replies$/);
      if (repliesMatch && method === 'GET') {
        try {
          const endpointId = url.searchParams.get('endpointId');
          const ref = url.searchParams.get('ref');
          // limit 透传（review L1：SDK/面板发的 limit 不许被静默忽略）；非法值 400
          const rawLimit = url.searchParams.get('limit');
          const limit = rawLimit === null ? 50 : Number(rawLimit);
          if (!Number.isInteger(limit) || limit <= 0 || limit > 200) {
            return this.json(res, 400, {
              ok: false,
              error: `invalid_limit: ${String(rawLimit)} (expected integer 1..200)`,
            });
          }
          const data = await this.gateway.listNotificationReplies(
            {
              ...(endpointId ? { endpointId } : {}),
              ...(ref ? { ref } : {}),
              includeConsumed: url.searchParams.get('includeConsumed') === 'true',
              limit,
            },
            { redactContent: !this.isHostFace(req) },
          );
          return this.json(res, 200, { ok: true, data });
        } catch (err) {
          return this.json(res, 503, {
            ok: false,
            error: err instanceof Error ? err.message : String(err),
          });
        }
      }

      // ── 通知端点（arch/notification-endpoints.md §3.2；写操作走认证闸（A2 口径））──
      const endpointsMatch = relativePath.match(/^\/notifications\/endpoints$/);
      if (endpointsMatch && method === 'GET') {
        try {
          // 未认证读取脱敏收件人 PII + 上浮损坏文件错误（review #2/#3）
          return this.json(res, 200, {
            ok: true,
            data: this.gateway.listNotificationEndpoints({
              redactTarget: !this.isHostFace(req),
            }),
          });
        } catch (err) {
          return this.json(res, 503, {
            ok: false,
            error: err instanceof Error ? err.message : String(err),
          });
        }
      }
      if (endpointsMatch && method === 'POST') {
        if (this.endpointWriteGate(req, res)) return true;
        const body = await this.readBody(req).catch(() => null);
        try {
          const created = this.gateway.createNotificationEndpoint(body as never);
          return this.json(res, 201, { ok: true, data: created });
        } catch (err) {
          return this.endpointErrorResponse(res, err);
        }
      }

      const endpointPairingMatch = relativePath.match(
        /^\/notifications\/endpoints\/([^/]+)\/pairing$/,
      );
      if (endpointPairingMatch && method === 'POST') {
        if (this.endpointWriteGate(req, res)) return true;
        try {
          const issued = await this.gateway.requestNotificationEndpointPairing(
            endpointPairingMatch[1],
          );
          return this.json(res, 200, { ok: true, data: issued });
        } catch (err) {
          return this.endpointErrorResponse(res, err);
        }
      }
      if (endpointPairingMatch && method === 'PUT') {
        if (this.endpointWriteGate(req, res)) return true;
        const body = await this.readBody(req).catch(() => null);
        const code =
          typeof (body as { code?: unknown } | null)?.code === 'string'
            ? (body as { code: string }).code.trim()
            : '';
        // 空码拒绝在进状态机之前（review #17）：别让误点烧掉尝试次数
        if (code === '') {
          return this.json(res, 400, {
            ok: false,
            error: 'endpoint_invalid: code is required (6-digit pairing code)',
          });
        }
        try {
          const updated = this.gateway.verifyNotificationEndpointPairing(
            endpointPairingMatch[1],
            code,
          );
          return this.json(res, 200, { ok: true, data: updated });
        } catch (err) {
          return this.endpointErrorResponse(res, err);
        }
      }

      const endpointTestMatch = relativePath.match(/^\/notifications\/endpoints\/([^/]+)\/test$/);
      if (endpointTestMatch && method === 'POST') {
        if (this.endpointWriteGate(req, res)) return true;
        try {
          return this.json(res, 200, {
            ok: true,
            data: await this.gateway.testNotificationEndpoint(endpointTestMatch[1]),
          });
        } catch (err) {
          return this.endpointErrorResponse(res, err);
        }
      }

      const endpointOneMatch = relativePath.match(/^\/notifications\/endpoints\/([^/]+)$/);
      if (endpointOneMatch && method === 'GET') {
        try {
          // 与列表同口径：未认证 GET 脱敏 target（arch/notification-endpoints.md §3.2），
          // 单端点详情不得成为 PII 旁路
          return this.json(res, 200, {
            ok: true,
            data: this.gateway.getNotificationEndpoint(endpointOneMatch[1], {
              redactTarget: !this.isHostFace(req),
            }),
          });
        } catch (err) {
          return this.endpointErrorResponse(res, err);
        }
      }
      if (endpointOneMatch && method === 'PATCH') {
        if (this.endpointWriteGate(req, res)) return true;
        const body = await this.readBody(req).catch(() => null);
        const { expectedHash, ...changes } = (body ?? {}) as Record<string, unknown>;
        // 空 patch 拒绝（review #15）：不为无改动重写文件/推进 hash
        if (Object.keys(changes).length === 0) {
          return this.json(res, 400, {
            ok: false,
            error: 'endpoint_invalid: empty patch (no updatable fields supplied)',
          });
        }
        try {
          const updated = this.gateway.updateNotificationEndpoint(
            endpointOneMatch[1],
            changes,
            typeof expectedHash === 'string' ? expectedHash : undefined,
          );
          return this.json(res, 200, { ok: true, data: updated });
        } catch (err) {
          return this.endpointErrorResponse(res, err);
        }
      }
      if (endpointOneMatch && method === 'DELETE') {
        if (this.endpointWriteGate(req, res)) return true;
        const expectedHash = url.searchParams.get('expectedHash') ?? undefined;
        try {
          this.gateway.deleteNotificationEndpoint(endpointOneMatch[1], expectedHash);
          return this.json(res, 200, {
            ok: true,
            data: { id: endpointOneMatch[1], deleted: true },
          });
        } catch (err) {
          return this.endpointErrorResponse(res, err);
        }
      }

      const abortMatch = relativePath.match(/^\/sessions\/([^/]+)\/abort$/);
      if (abortMatch && method === 'POST') {
        this.gateway.abortSession(abortMatch[1]);
        return this.json(res, 200, { ok: true, data: { aborted: true } });
      }

      const sessionModelMatch = relativePath.match(/^\/sessions\/([^/]+)\/model$/);
      if (sessionModelMatch && method === 'GET') {
        const agentId = url.searchParams.get('agentId') ?? undefined;
        const view = await this.gateway.getSessionModel(sessionModelMatch[1], agentId);
        if (!view) {
          return this.json(res, 404, { ok: false, error: 'Session not found' });
        }
        return this.json(res, 200, { ok: true, data: view });
      }

      if (sessionModelMatch && (method === 'POST' || method === 'PUT')) {
        const body = await this.readBody(req);
        const agentId = typeof body.agentId === 'string' ? body.agentId : undefined;
        const modelRef = body.model === null || body.model === undefined
          ? null
          : String(body.model);
        try {
          const view = await this.gateway.setSessionModel(sessionModelMatch[1], modelRef, agentId);
          return this.json(res, 200, { ok: true, data: view });
        } catch (err) {
          const message = err instanceof Error ? err.message : String(err);
          if (/not found/i.test(message)) {
            return this.json(res, 404, { ok: false, error: message });
          }
          return this.json(res, 400, { ok: false, error: message });
        }
      }

      const compactMatch = relativePath.match(/^\/sessions\/([^/]+)\/compact$/);
      if (compactMatch && method === 'POST') {
        const body = await this.readBody(req);
        const agentId = typeof body.agentId === 'string' ? body.agentId : undefined;
        try {
          const result = await this.gateway.compactSession(compactMatch[1], agentId);
          return this.json(res, 200, { ok: true, data: result });
        } catch (err) {
          const message = err instanceof Error ? err.message : String(err);
          if (/not found/i.test(message)) {
            return this.json(res, 404, { ok: false, error: message });
          }
          return this.json(res, 400, { ok: false, error: message });
        }
      }

      const contextLayersMatch = relativePath.match(/^\/sessions\/([^/]+)\/context\/layers$/);
      if (contextLayersMatch && method === 'GET') {
        const snapshot = this.gateway.getSessionContextLayers(contextLayersMatch[1]);
        return this.json(res, 200, { ok: true, data: snapshot });
      }

      // 旧 run 路径已迁 /debug/run/...（调试面，非稳定产品 API）
      const agentHealthMatch = relativePath.match(/^\/agents\/([^/]+)\/context\/health$/);
      if (agentHealthMatch && method === 'GET') {
        const health = await this.gateway.getAgentContextHealth(agentHealthMatch[1]);
        return this.json(res, 200, { ok: true, data: health });
      }

      // ── Knowledge sources（Host 管理面；arch/knowledge-layer.md §6 / knowledge-admin-ui.md §4）──
      const knowledgeStatsMatch = relativePath.match(/^\/agents\/([^/]+)\/knowledge\/stats$/);
      if (knowledgeStatsMatch && method === 'GET') {
        try {
          const stats = await this.gateway.getKnowledgeStats(knowledgeStatsMatch[1]);
          return this.json(res, 200, { ok: true, data: stats });
        } catch (err) {
          return this.json(res, 503, {
            ok: false,
            error: err instanceof Error ? err.message : String(err),
          });
        }
      }

      const knowledgeProjectsMatch = relativePath.match(/^\/agents\/([^/]+)\/knowledge\/projects$/);
      if (knowledgeProjectsMatch && method === 'GET') {
        // 读身份收口（评审 R2）：token 在场按身份收口（admin/host = platform 全量视图，
        // 普通用户 = 本租户）；无头 = 宿主面全量语义不变
        const projectReader = this.resolveWriter(req, res);
        if (!projectReader) return true; // 响应已回
        try {
          const projects = await this.gateway.listKnowledgeProjects(
            projectReader.isPlatformAdmin ? PLATFORM_TENANT_ID : projectReader.tenantId,
          );
          return this.json(res, 200, { ok: true, data: projects });
        } catch (err) {
          return this.json(res, 503, {
            ok: false,
            error: err instanceof Error ? err.message : String(err),
          });
        }
      }
      if (knowledgeProjectsMatch && method === 'POST') {
        const body = await this.readBody(req);
        const projectKey = typeof body?.projectKey === 'string' ? body.projectKey.trim() : '';
        if (!projectKey) {
          return this.json(res, 400, { ok: false, error: 'projectKey is required' });
        }
        // 写归属（§6，2026-11-28 拍板）：用户建的项目落用户所属租户；host 面 = DEFAULT 存量域。
        // 公共项目 = platform 共享面资产，仅 host 面/平台 admin（复选框暂缓、API 同边界；
        // registry 面同语义「scope=platform 仅平台 admin」）
        const projectWriter = this.resolveWriter(req, res);
        if (!projectWriter) return true; // 响应已回
        const projectVisibility =
          body?.visibility === 'public' || body?.visibility === 'private'
            ? body.visibility
            : undefined;
        if (projectVisibility === 'public' && !projectWriter.isPlatformAdmin) {
          return this.json(res, 403, {
            ok: false,
            error: 'registry_forbidden: public projects require platform admin',
          });
        }
        try {
          await this.gateway.createKnowledgeProject(
            projectKey,
            typeof body?.displayName === 'string' ? body.displayName : undefined,
            projectVisibility,
            projectWriter.tenantId,
          );
          return this.json(res, 201, { ok: true, data: { projectKey } });
        } catch (err) {
          return this.sendKnowledgeWriteError(res, err);
        }
      }

      const knowledgeProjectMatch = relativePath.match(
        /^\/agents\/([^/]+)\/knowledge\/projects\/([^/]+)$/,
      );
      if (knowledgeProjectMatch && method === 'DELETE') {
        // 写归属（§6，2026-11-28 拍板）：按写者租户删自己的项目
        const projectDelWriter = this.resolveWriter(req, res);
        if (!projectDelWriter) return true; // 响应已回
        try {
          const removed = await this.gateway.removeKnowledgeProject(
            knowledgeProjectMatch[2],
            projectDelWriter,
          );
          return this.json(res, 200, {
            ok: true,
            data: { projectKey: knowledgeProjectMatch[2], removed },
          });
        } catch (err) {
          return this.sendKnowledgeWriteError(res, err);
        }
      }

      const knowledgeSearchMatch = relativePath.match(/^\/agents\/([^/]+)\/knowledge\/search$/);
      if (knowledgeSearchMatch && method === 'GET') {
        const q = url.searchParams.get('q')?.trim() ?? '';
        if (!q) return this.json(res, 400, { ok: false, error: 'q is required' });
        // 读身份收口（评审 R2）：token 在场按身份收口（admin/host = platform 全量视图，
        // 普通用户 = 本租户）；无头 = 宿主面全量语义不变
        const searchReader = this.resolveWriter(req, res);
        if (!searchReader) return true; // 响应已回
        const sessionId = url.searchParams.get('sessionId') ?? undefined;
        const limitRaw = Number(url.searchParams.get('limit') ?? '');
        const result = await this.gateway.searchKnowledge(q, {
          agentId: knowledgeSearchMatch[1],
          sessionId,
          limit: Number.isFinite(limitRaw) && limitRaw > 0 ? Math.min(limitRaw, 20) : 8,
          readTenantId: searchReader.isPlatformAdmin ? PLATFORM_TENANT_ID : searchReader.tenantId,
        });
        return this.json(res, 200, {
          ok: true,
          data: {
            usedVector: result.usedVector,
            coverage: result.coverage,
            keywordHits: result.keywordHits,
            vectorHits: result.vectorHits,
            hits: result.hits.map((h) => ({
              sourceId: h.sourceId,
              path: h.path,
              startLine: h.startLine,
              endLine: h.endLine,
              score: h.score,
              snippet: h.text.slice(0, 400),
            })),
          },
        });
      }

      const knowledgeSessionVisMatch = relativePath.match(
        /^\/agents\/([^/]+)\/knowledge\/session-visibility$/,
      );
      if (knowledgeSessionVisMatch && method === 'GET') {
        const sessionId = url.searchParams.get('sessionId');
        if (!sessionId) {
          return this.json(res, 400, { ok: false, error: 'sessionId is required' });
        }
        // 读身份收口（评审 R2）：同检索路由
        const overlayReader = this.resolveWriter(req, res);
        if (!overlayReader) return true; // 响应已回
        const items = await this.gateway.getKnowledgeSessionVisibility(
          knowledgeSessionVisMatch[1],
          sessionId,
          overlayReader.isPlatformAdmin ? PLATFORM_TENANT_ID : overlayReader.tenantId,
        );
        return this.json(res, 200, { ok: true, data: items });
      }
      // overlay 写路由归属闸（arch/multi-tenancy.md §9.1-15 收口，与 visibility 写路由同闸）：
      // registry 托管 agent 不得跨租户改 overlay；无该头 = 宿主面语义不变
      if (
        knowledgeSessionVisMatch &&
        (method === 'PUT' || method === 'POST' || method === 'DELETE')
      ) {
        if (!this.gateAgentWrite(req, res, knowledgeSessionVisMatch[1])) return true; // 响应已回
      }
      if (knowledgeSessionVisMatch && method === 'PUT') {
        const body = await this.readBody(req);
        const sessionId = String(body?.sessionId ?? '');
        if (!sessionId) return this.json(res, 400, { ok: false, error: 'sessionId is required' });
        const rawItems = Array.isArray(body?.items) ? body.items : [];
        const items: Array<{
          targetType: 'project' | 'source';
          targetId: string;
          op: 'include' | 'exclude';
        }> = [];
        for (const raw of rawItems) {
          const targetType = raw?.targetType as 'project' | 'source' | undefined;
          const targetId = typeof raw?.targetId === 'string' ? raw.targetId : '';
          const op = raw?.op as 'include' | 'exclude' | undefined;
          if (
            !targetId ||
            (targetType !== 'project' && targetType !== 'source') ||
            (op !== 'include' && op !== 'exclude')
          ) {
            return this.json(res, 400, {
              ok: false,
              error: 'items[].targetType(project|source), targetId, op(include|exclude) required',
            });
          }
          items.push({ targetType, targetId, op });
        }
        await this.gateway.replaceKnowledgeSessionVisibility(
          knowledgeSessionVisMatch[1],
          sessionId,
          items,
        );
        return this.json(res, 200, { ok: true, data: { sessionId, count: items.length } });
      }
      if (knowledgeSessionVisMatch && method === 'POST') {
        const body = await this.readBody(req);
        const sessionId = String(body?.sessionId ?? '');
        const targetType = body?.targetType as 'project' | 'source' | undefined;
        const targetId = typeof body?.targetId === 'string' ? body.targetId : '';
        const op = body?.op as 'include' | 'exclude' | undefined;
        if (
          !sessionId ||
          !targetId ||
          (targetType !== 'project' && targetType !== 'source') ||
          (op !== 'include' && op !== 'exclude')
        ) {
          return this.json(res, 400, {
            ok: false,
            error:
              'sessionId, targetType(project|source), targetId, op(include|exclude) are required',
          });
        }
        await this.gateway.setKnowledgeSessionVisibility(knowledgeSessionVisMatch[1], sessionId, {
          targetType,
          targetId,
          op,
        });
        return this.json(res, 200, { ok: true, data: { sessionId, targetType, targetId, op } });
      }
      if (knowledgeSessionVisMatch && method === 'DELETE') {
        const sessionId = url.searchParams.get('sessionId');
        if (!sessionId) {
          return this.json(res, 400, { ok: false, error: 'sessionId is required' });
        }
        const targetType = url.searchParams.get('targetType') as 'project' | 'source' | null;
        const targetId = url.searchParams.get('targetId');
        if (targetType && targetId) {
          await this.gateway.clearKnowledgeSessionVisibility(knowledgeSessionVisMatch[1], sessionId, {
            targetType,
            targetId,
          });
        } else {
          await this.gateway.clearKnowledgeSessionVisibility(knowledgeSessionVisMatch[1], sessionId);
        }
        return this.json(res, 200, { ok: true, data: { sessionId } });
      }

      const knowledgeVisibilitySummaryMatch = relativePath.match(
        /^\/agents\/([^/]+)\/knowledge\/visibility$/,
      );
      if (knowledgeVisibilitySummaryMatch && method === 'GET') {
        const summary = await this.gateway.getKnowledgeVisibility(knowledgeVisibilitySummaryMatch[1]);
        return this.json(res, 200, { ok: true, data: summary });
      }

      const knowledgePromoMatch = relativePath.match(
        /^\/agents\/([^/]+)\/knowledge\/promotion-candidates$/,
      );
      if (knowledgePromoMatch && method === 'GET') {
        const candidates = await this.gateway.getKnowledgePromotionCandidates();
        // 只返回严格门槛（≥minSessions 且 ≥minHits）；宽松命中见 meetsThreshold 字段
        const strict = candidates.filter((c) => c.meetsThreshold);
        return this.json(res, 200, {
          ok: true,
          data: { strict, all: candidates },
        });
      }

      const knowledgeSourcesMatch = relativePath.match(/^\/agents\/([^/]+)\/knowledge\/sources$/);
      if (knowledgeSourcesMatch && method === 'GET') {
        const sessionId = url.searchParams.get('sessionId') ?? undefined;
        const scopeLevel = url.searchParams.get('scopeLevel') as
          | 'global'
          | 'project'
          | 'session'
          | null;
        const projectKey = url.searchParams.get('projectKey') ?? undefined;
        if (scopeLevel === 'session' && !sessionId?.trim()) {
          return this.json(res, 400, {
            ok: false,
            error: 'sessionId is required when scopeLevel=session',
          });
        }
        // 读身份收口（评审 R2）：token 在场按身份收口（admin/host = platform 全量视图，
        // 普通用户 = 本租户）；无头 = 宿主面全量语义不变
        const sourceReader = this.resolveWriter(req, res);
        if (!sourceReader) return true; // 响应已回
        try {
          const sources = await this.gateway.listKnowledgeSources(
            knowledgeSourcesMatch[1],
            {
              sessionId,
              scopeLevel: scopeLevel ?? undefined,
              projectKey,
            },
            sourceReader.isPlatformAdmin ? PLATFORM_TENANT_ID : sourceReader.tenantId,
          );
          return this.json(res, 200, { ok: true, data: sources });
        } catch (err) {
          const message = err instanceof Error ? err.message : String(err);
          const status =
            /knowledge_http_timeout|knowledge_query_timeout|busy|disabled/i.test(message)
              ? 503
              : 400;
          return this.json(res, status, {
            ok: false,
            error: message,
          });
        }
      }
      if (knowledgeSourcesMatch && method === 'POST') {
        const body = await this.readBody(req);
        const kind = body?.kind as string | undefined;
        const level = body?.scopeRef?.level as string | undefined;
        const allowedKinds = new Set<string>(KNOWLEDGE_SOURCE_KINDS);
        const allowedLevels = new Set(['global', 'project', 'session']);
        if (!kind || !allowedKinds.has(kind) || !body?.location || !level || !allowedLevels.has(level) || !body?.scopeRef?.key) {
          return this.json(res, 400, {
            ok: false,
            error:
              'kind(workspace|directory|file|url|connector), location, scopeRef.level(global|project|session), scopeRef.key are required',
          });
        }
        // 写归属（§6，2026-11-28 拍板）：用户建的源落用户所属租户（project 级源在 gateway
        // 侧继承项目登记行的归属域）
        const sourceWriter = this.resolveWriter(req, res);
        if (!sourceWriter) return true; // 响应已回
        try {
          const source = await this.gateway.createKnowledgeSource(body, sourceWriter);
          return this.json(res, 201, { ok: true, data: source });
        } catch (err) {
          return this.sendKnowledgeWriteError(res, err);
        }
      }

      const knowledgeSourceFilesMatch = relativePath.match(
        /^\/agents\/([^/]+)\/knowledge\/sources\/([^/]+)\/files$/,
      );
      if (knowledgeSourceFilesMatch && method === 'GET') {
        const page = Number(url.searchParams.get('page') ?? '1');
        const pageSize = Number(url.searchParams.get('pageSize') ?? '50');
        const status = (url.searchParams.get('status') ?? 'all') as
          | 'indexed'
          | 'skipped'
          | 'error'
          | 'all';
        const ext = url.searchParams.get('ext') ?? undefined;
        const q = url.searchParams.get('q') ?? undefined;
        // 带分页参数时走分页；无参保持旧「全量数组」响应
        const paged =
          url.searchParams.has('page') ||
          url.searchParams.has('pageSize') ||
          url.searchParams.has('status') ||
          url.searchParams.has('ext') ||
          url.searchParams.has('q');
        if (paged) {
          const data = await this.gateway.listKnowledgeSourceFilesPaged(
            knowledgeSourceFilesMatch[2],
            {
              status,
              ext,
              q,
              page: Number.isFinite(page) && page > 0 ? page : 1,
              pageSize: Number.isFinite(pageSize) && pageSize > 0 ? pageSize : 50,
            },
          );
          return this.json(res, 200, { ok: true, data });
        }
        const files = await this.gateway.listKnowledgeSourceFiles(knowledgeSourceFilesMatch[2]);
        return this.json(res, 200, { ok: true, data: files });
      }

      // 重做文件：单路径 / 批量路径 / 按筛选批量
      const knowledgeReprocessMatch = relativePath.match(
        /^\/agents\/([^/]+)\/knowledge\/sources\/([^/]+)\/reprocess$/,
      );
      if (knowledgeReprocessMatch && method === 'POST') {
        const body = await this.readBody(req).catch(() => ({}));
        try {
          const rawFilter = body?.filter as
            | { status?: string; ext?: string; q?: string }
            | undefined;
          const flatFilter = {
            status: body?.status as string | undefined,
            ext: body?.ext as string | undefined,
            q: body?.q as string | undefined,
          };
          const filterSrc = rawFilter ?? flatFilter;
          const hasFilter =
            filterSrc != null &&
            (filterSrc.status != null || filterSrc.ext != null || filterSrc.q != null);
          const result = await this.gateway.reprocessKnowledgeFiles(
            knowledgeReprocessMatch[2],
            {
              paths: Array.isArray(body?.paths)
                ? body.paths.filter((p: unknown) => typeof p === 'string' && p)
                : undefined,
              ...(hasFilter ? { filter: filterSrc } : {}),
            },
          );
          return this.json(res, 200, result);
        } catch (err) {
          return this.json(res, 400, {
            ok: false,
            error: err instanceof Error ? err.message : String(err),
          });
        }
      }

      // 路径任务状态（重做完成跟踪）
      const knowledgePathJobsMatch = relativePath.match(
        /^\/agents\/([^/]+)\/knowledge\/sources\/([^/]+)\/path-jobs$/,
      );
      if (knowledgePathJobsMatch && method === 'POST') {
        const body = await this.readBody(req).catch(() => ({}));
        const paths = Array.isArray(body?.paths)
          ? body.paths.filter((p: unknown) => typeof p === 'string' && p)
          : [];
        const data = await this.gateway.knowledgePathJobStates(
          knowledgePathJobsMatch[2],
          paths,
        );
        return this.json(res, 200, { ok: true, data });
      }

      const knowledgeChunksMatch = relativePath.match(/^\/agents\/([^/]+)\/knowledge\/chunks$/);
      if (knowledgeChunksMatch && method === 'GET') {
        const sourceId = url.searchParams.get('sourceId') ?? '';
        const path = url.searchParams.get('path') ?? '';
        if (!sourceId || !path) {
          return this.json(res, 400, { ok: false, error: 'sourceId and path are required' });
        }
        const chunks = await this.gateway.listKnowledgeChunks(
          knowledgeChunksMatch[1],
          sourceId,
          path,
        );
        return this.json(res, 200, { ok: true, data: chunks });
      }

      const knowledgeSourceMatch = relativePath.match(
        /^\/agents\/([^/]+)\/knowledge\/sources\/([^/]+)$/,
      );
      if (knowledgeSourceMatch && method === 'GET') {
        const detail = await this.gateway.getKnowledgeSourceDetail(knowledgeSourceMatch[2]);
        if (!detail) return this.json(res, 404, { ok: false, error: 'source not found' });
        return this.json(res, 200, { ok: true, data: detail });
      }
      if (knowledgeSourceMatch && method === 'PATCH') {
        const body = await this.readBody(req);
        // 写归属（§6，2026-11-28 拍板）：按写者租户管自己的源（admin/host 按目标行域）
        const sourcePatchWriter = this.resolveWriter(req, res);
        if (!sourcePatchWriter) return true; // 响应已回
        try {
          const updated = await this.gateway.updateKnowledgeSource(
            knowledgeSourceMatch[2],
            body ?? {},
            sourcePatchWriter,
          );
          if (!updated) return this.json(res, 404, { ok: false, error: 'source not found' });
          return this.json(res, 200, { ok: true, data: updated });
        } catch (err) {
          return this.sendKnowledgeWriteError(res, err);
        }
      }
      if (knowledgeSourceMatch && method === 'DELETE') {
        // 写归属（§6，2026-11-28 拍板）：按写者租户删自己的源（admin/host 按目标行域）
        const sourceDelWriter = this.resolveWriter(req, res);
        if (!sourceDelWriter) return true; // 响应已回
        try {
          const removed = await this.gateway.removeKnowledgeSource(
            knowledgeSourceMatch[2],
            sourceDelWriter,
          );
          if (!removed) return this.json(res, 404, { ok: false, error: 'source not found' });
          return this.json(res, 200, {
            ok: true,
            data: { id: knowledgeSourceMatch[2], removed: true },
          });
        } catch (err) {
          return this.sendKnowledgeWriteError(res, err);
        }
      }

      const knowledgeReindexMatch = relativePath.match(
        /^\/agents\/([^/]+)\/knowledge\/sources\/([^/]+)\/reindex$/,
      );
      if (knowledgeReindexMatch && method === 'POST') {
        const body = await this.readBody(req).catch(() => ({}));
        try {
          const result = await this.gateway.reindexKnowledgeSource(knowledgeReindexMatch[2], {
            full: Boolean(body?.full),
            watch: body?.watch !== false,
          });
          return this.json(res, 200, { ok: true, data: result });
        } catch (err) {
          return this.json(res, 400, {
            ok: false,
            error: err instanceof Error ? err.message : String(err),
          });
        }
      }

      // 手动触发 describe：LLM 升级优先（models.level 已配置时），否则/失败回退 Service 启发式
      const knowledgeDescribeMatch = relativePath.match(
        /^\/agents\/([^/]+)\/knowledge\/sources\/([^/]+)\/describe$/,
      );
      if (knowledgeDescribeMatch && method === 'POST') {
        try {
          await this.gateway.autoDescribeKnowledgeSource(knowledgeDescribeMatch[2]);
          return this.json(res, 200, { ok: true, data: { id: knowledgeDescribeMatch[2] } });
        } catch (err) {
          return this.json(res, 400, {
            ok: false,
            error: err instanceof Error ? err.message : String(err),
          });
        }
      }

      // 中止索引任务：单源 / 全部
      const knowledgeAbortSourceMatch = relativePath.match(
        /^\/agents\/([^/]+)\/knowledge\/sources\/([^/]+)\/abort$/,
      );
      if (knowledgeAbortSourceMatch && method === 'POST') {
        try {
          const result = await this.gateway.abortKnowledgeJobs(knowledgeAbortSourceMatch[2]);
          return this.json(res, 200, { ok: true, data: result });
        } catch (err) {
          return this.json(res, 400, {
            ok: false,
            error: err instanceof Error ? err.message : String(err),
          });
        }
      }
      const knowledgeAbortAllMatch = relativePath.match(/^\/agents\/([^/]+)\/knowledge\/abort$/);
      if (knowledgeAbortAllMatch && method === 'POST') {
        try {
          const result = await this.gateway.abortKnowledgeJobs();
          return this.json(res, 200, { ok: true, data: result });
        } catch (err) {
          return this.json(res, 400, {
            ok: false,
            error: err instanceof Error ? err.message : String(err),
          });
        }
      }

      // 恢复/继续（中止后）；非全量 reindex
      const knowledgeResumeSourceMatch = relativePath.match(
        /^\/agents\/([^/]+)\/knowledge\/sources\/([^/]+)\/resume$/,
      );
      if (knowledgeResumeSourceMatch && method === 'POST') {
        try {
          const result = await this.gateway.resumeKnowledgeJobs(knowledgeResumeSourceMatch[2]);
          return this.json(res, 200, { ok: true, data: result });
        } catch (err) {
          return this.json(res, 400, {
            ok: false,
            error: err instanceof Error ? err.message : String(err),
          });
        }
      }
      const knowledgeResumeAllMatch = relativePath.match(/^\/agents\/([^/]+)\/knowledge\/resume$/);
      if (knowledgeResumeAllMatch && method === 'POST') {
        try {
          const result = await this.gateway.resumeKnowledgeJobs();
          return this.json(res, 200, { ok: true, data: result });
        } catch (err) {
          return this.json(res, 400, {
            ok: false,
            error: err instanceof Error ? err.message : String(err),
          });
        }
      }

      const knowledgeVisibilityMatch = relativePath.match(
        /^\/agents\/([^/]+)\/knowledge\/visibility$/,
      );
      if (knowledgeVisibilityMatch && method === 'POST') {
        const body = await this.readBody(req);
        const op = body?.op as 'assignProject' | 'unassignProject' | 'hide' | 'unhide' | undefined;
        if (!op || !['assignProject', 'unassignProject', 'hide', 'unhide'].includes(op)) {
          return this.json(res, 400, {
            ok: false,
            error: 'op must be assignProject|unassignProject|hide|unhide',
          });
        }
        // 管理面写路由租户闸（arch/multi-tenancy.md §9.1，T3c/评审 MAJ-1）：与建会话同口径，
        // 规则单源 gateAgentWrite
        if (!this.gateAgentWrite(req, res, knowledgeVisibilityMatch[1])) return true; // 响应已回
        try {
          await this.gateway.setKnowledgeVisibility({
            op,
            agentId: knowledgeVisibilityMatch[1],
            projectKey: typeof body.projectKey === 'string' ? body.projectKey : undefined,
            sourceId: typeof body.sourceId === 'string' ? body.sourceId : undefined,
          });
          return this.json(res, 200, { ok: true, data: { op } });
        } catch (err) {
          return this.json(res, 400, {
            ok: false,
            error: err instanceof Error ? err.message : String(err),
          });
        }
      }

      if (relativePath === '/approvals' && method === 'GET') {
        const sessionId = url.searchParams.get('sessionId') ?? undefined;
        return this.json(res, 200, {
          ok: true,
          data: this.gateway.listPendingApprovals(sessionId),
        });
      }

      const approvalMatch = relativePath.match(/^\/approvals\/([^/]+)$/);
      if (approvalMatch && method === 'POST') {
        const body = await this.readBody(req);
        if (!body?.action || !['approve', 'reject'].includes(body.action)) {
          return this.json(res, 400, { ok: false, error: 'action must be approve or reject' });
        }
        const scope = body.scope;
        if (
          scope !== undefined &&
          !['once', 'session', 'always'].includes(String(scope))
        ) {
          return this.json(res, 400, {
            ok: false,
            error: 'scope must be once, session, or always',
          });
        }

        const resolved = this.gateway.resolvePendingApproval(approvalMatch[1], {
          action: body.action,
          scope: scope as 'once' | 'session' | 'always' | undefined,
          reason: body.reason,
          // ops P5 确认人入账：认证身份优先（apiKey 闸验明的持钥方，credential-backed）；
          // 无认证部署不再收客户端自报（可仿冒=审计撒谎）——固定记 unauthenticated（B-1 拍板 2026-11-18）
          approver: this.approverIdentity ?? 'unauthenticated',
          channel: body.channel === 'webhook' ? 'webhook' : 'gateway',
        });

        if (!resolved) {
          return this.json(res, 404, { ok: false, error: 'Approval not found' });
        }

        return this.json(res, 200, { ok: true, data: resolved });
      }

      if (relativePath === '/questions' && method === 'GET') {
        const sessionId = url.searchParams.get('sessionId') ?? undefined;
        return this.json(res, 200, {
          ok: true,
          data: this.gateway.listPendingQuestions(sessionId),
        });
      }

      const questionMatch = relativePath.match(/^\/questions\/([^/]+)$/);
      if (questionMatch && method === 'POST') {
        const body = await this.readBody(req);
        const answer = typeof body?.answer === 'string' ? body.answer : undefined;
        if (answer === undefined) {
          return this.json(res, 400, { ok: false, error: 'answer (string) is required' });
        }

        const resolved = this.gateway.resolvePendingQuestion(questionMatch[1], { answer });
        if (!resolved) {
          return this.json(res, 404, { ok: false, error: 'Question not found' });
        }

        return this.json(res, 200, { ok: true, data: resolved });
      }

      // ── Client Tools（arch/client-tools.md）──
      if (relativePath === '/client-tools' && method === 'GET') {
        const sessionId = url.searchParams.get('sessionId') ?? '';
        if (!sessionId) {
          return this.json(res, 400, { ok: false, error: 'sessionId is required' });
        }
        return this.json(res, 200, {
          ok: true,
          data: this.gateway.listSessionClientTools(sessionId),
        });
      }

      if (relativePath === '/client-tools' && method === 'POST') {
        const body = await this.readBody(req);
        const sessionId = typeof body?.sessionId === 'string' ? body.sessionId : '';
        const clientInstanceId =
          typeof body?.clientInstanceId === 'string' ? body.clientInstanceId : '';
        const descriptors = Array.isArray(body?.descriptors) ? body.descriptors : null;
        if (!sessionId || !clientInstanceId || !descriptors) {
          return this.json(res, 400, {
            ok: false,
            error: 'sessionId, clientInstanceId, descriptors are required',
          });
        }
        const { validateClientToolDescriptor } = await import(
          '@octopi-agent/engine/harness/extension/plugin-ecosystem/client-tools/index.js'
        );
        for (const d of descriptors) {
          const err = validateClientToolDescriptor(d);
          if (err) return this.json(res, 400, { ok: false, error: err });
        }
        const result = this.gateway.registerClientTools({
          sessionId,
          clientInstanceId,
          platform: typeof body?.platform === 'string' ? body.platform : undefined,
          principalId: typeof body?.principalId === 'string' ? body.principalId : undefined,
          descriptors: descriptors as never,
        });
        return this.json(res, 200, { ok: true, data: result });
      }

      if (relativePath === '/client-tools/heartbeat' && method === 'POST') {
        const body = await this.readBody(req);
        const sessionId = typeof body?.sessionId === 'string' ? body.sessionId : '';
        const clientInstanceId = typeof body?.clientInstanceId === 'string' ? body.clientInstanceId : '';
        if (!sessionId || !clientInstanceId) {
          return this.json(res, 400, {
            ok: false,
            error: 'sessionId, clientInstanceId are required',
          });
        }
        const result = this.gateway.heartbeatClientTools({ sessionId, clientInstanceId });
        return this.json(res, 200, { ok: true, data: result });
      }

      const clientToolUnregMatch = relativePath.match(/^\/client-tools\/([^/]+)$/);
      if (clientToolUnregMatch && method === 'DELETE') {
        const sessionId = url.searchParams.get('sessionId') ?? '';
        if (!sessionId) {
          return this.json(res, 400, { ok: false, error: 'sessionId is required' });
        }
        const result = this.gateway.unregisterClientTools({
          sessionId,
          clientInstanceId: clientToolUnregMatch[1],
        });
        return this.json(res, 200, { ok: true, data: result });
      }

      if (relativePath === '/client-tool-calls' && method === 'GET') {
        const sessionId = url.searchParams.get('sessionId') ?? '';
        if (!sessionId) {
          return this.json(res, 400, { ok: false, error: 'sessionId is required' });
        }
        return this.json(res, 200, {
          ok: true,
          data: await this.gateway.listClientToolCalls(sessionId),
        });
      }

      const clientToolCallResolveMatch = relativePath.match(/^\/client-tool-calls\/([^/]+)\/resolve$/);
      if (clientToolCallResolveMatch && method === 'POST') {
        const body = await this.readBody(req);
        const outcome = body?.outcome;
        const { validateClientToolOutcome } = await import(
          '@octopi-agent/engine/harness/extension/plugin-ecosystem/client-tools/index.js'
        );
        const outcomeError = validateClientToolOutcome(outcome);
        if (outcomeError) {
          return this.json(res, 400, { ok: false, error: outcomeError });
        }
        // completedByPrincipalId 仅作展示元数据，不作授权依据（未接 ACL 前不可信）
        const resolved = this.gateway.resolveClientToolCall(
          clientToolCallResolveMatch[1],
          outcome as never,
          typeof body?.completedByPrincipalId === 'string' ? body.completedByPrincipalId : undefined,
        );
        if (!resolved) {
          return this.json(res, 404, { ok: false, error: 'Client tool call not found or not pending' });
        }
        return this.json(res, 200, { ok: true, data: resolved });
      }

      // ── Client Streams（§15.1 Host 通道；非 LLM API）──
      if (relativePath === '/client-streams' && method === 'GET') {
        const sessionId = url.searchParams.get('sessionId') ?? '';
        if (!sessionId) {
          return this.json(res, 400, { ok: false, error: 'sessionId is required' });
        }
        return this.json(res, 200, {
          ok: true,
          data: this.gateway.listClientStreams(sessionId),
        });
      }

      if (relativePath === '/client-streams' && method === 'POST') {
        const body = await this.readBody(req);
        const sessionId = String(body?.sessionId ?? '');
        const clientInstanceId = String(body?.clientInstanceId ?? '');
        const direction = body?.direction;
        if (!sessionId || !clientInstanceId) {
          return this.json(res, 400, {
            ok: false,
            error: 'sessionId, clientInstanceId are required',
          });
        }
        if (direction !== 'source' && direction !== 'sink') {
          return this.json(res, 400, { ok: false, error: 'direction must be source|sink' });
        }
        const channel = this.gateway.openClientStream({
          direction,
          sessionId,
          clientInstanceId,
          toolName: typeof body?.toolName === 'string' ? body.toolName : undefined,
          sampleHint: typeof body?.sampleHint === 'string' ? body.sampleHint : undefined,
          maxDurationMs:
            typeof body?.maxDurationMs === 'number' ? body.maxDurationMs : undefined,
        });
        return this.json(res, 200, { ok: true, data: channel });
      }

      const streamSamplesMatch = relativePath.match(/^\/client-streams\/([^/]+)\/samples$/);
      if (streamSamplesMatch && method === 'POST') {
        const body = await this.readBody(req);
        const streamId = streamSamplesMatch[1];
        const channel = this.gateway.getClientStream(streamId);
        if (!channel) {
          return this.json(res, 404, { ok: false, error: 'stream not found or closed' });
        }
        const sessionId = typeof body?.sessionId === 'string' ? body.sessionId : '';
        const clientInstanceId =
          typeof body?.clientInstanceId === 'string' ? body.clientInstanceId : '';
        if (sessionId && sessionId !== channel.owner.sessionId) {
          return this.json(res, 403, { ok: false, error: 'stream belongs to another session' });
        }
        if (clientInstanceId && clientInstanceId !== channel.owner.clientInstanceId) {
          return this.json(res, 403, {
            ok: false,
            error: 'stream belongs to another client instance',
          });
        }
        const raw = body?.samples;
        if (!Array.isArray(raw)) {
          return this.json(res, 400, { ok: false, error: 'samples must be an array' });
        }
        const samples = raw.map((data: unknown) => ({ data }));
        const ok = this.gateway.writeClientStreamSamples(streamId, samples);
        if (!ok) {
          return this.json(res, 404, { ok: false, error: 'stream not found or closed' });
        }
        return this.json(res, 200, { ok: true, data: { accepted: samples.length } });
      }

      const streamCloseMatch = relativePath.match(/^\/client-streams\/([^/]+)\/close$/);
      if (streamCloseMatch && method === 'POST') {
        const body = await this.readBody(req);
        const streamId = streamCloseMatch[1];
        const channel = this.gateway.getClientStream(streamId);
        if (!channel) {
          return this.json(res, 404, { ok: false, error: 'stream not found' });
        }
        const sessionId = typeof body?.sessionId === 'string' ? body.sessionId : '';
        if (sessionId && sessionId !== channel.owner.sessionId) {
          return this.json(res, 403, { ok: false, error: 'stream belongs to another session' });
        }
        const closed = this.gateway.closeClientStream(
          streamId,
          typeof body?.reason === 'string' ? body.reason : 'closed',
        );
        if (!closed) {
          return this.json(res, 404, { ok: false, error: 'stream not found' });
        }
        return this.json(res, 200, { ok: true, data: closed });
      }

      if (relativePath === '/memory/stats' && method === 'GET') {
        const stats = await this.gateway.getMemoryStats();
        if (!stats) {
          return this.json(res, 200, {
            ok: true,
            data: { configured: false },
          });
        }

        return this.json(res, 200, { ok: true, data: { configured: true, ...stats } });
      }

      if (relativePath === '/memory/query' && method === 'GET') {
        const q = url.searchParams.get('q') ?? '';
        const limit = Math.min(Math.max(Number(url.searchParams.get('limit') ?? '10'), 1), 50);
        const page = await this.gateway.queryMemory({ q, limit });
        if (!page) {
          return this.json(res, 200, {
            ok: true,
            data: { configured: false },
          });
        }

        return this.json(res, 200, { ok: true, data: { configured: true, ...page } });
      }

      return this.json(res, 404, { ok: false, error: 'Not found' });
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      // 传输层显式失败：请求体超限是客户端可修正的 413，不是服务器故障（MAJ-1）
      if (error instanceof Error && error.name === 'RequestBodyTooLargeError') {
        return this.json(res, 413, { ok: false, error: `payload_too_large: ${message}` });
      }
      return this.json(res, 500, { ok: false, error: message });
    }
  }

  /**
   * Debug 面：Observer Run Observatory
   *
   * 路径（根路径，不在 /api/v1 下）：
   * - GET /debug/run/:sessionId/scope
   * - GET /debug/run/:sessionId/messages?phase=&runId=&view=
   *
   * 非稳定产品 API；受 observer.level / webPanel 门控。
   */
  private async handleDebugRun(
    req: IncomingMessage,
    res: ServerResponse,
    url: URL,
  ): Promise<boolean> {
    const method = (req.method ?? 'GET').toUpperCase();
    if (method !== 'GET') {
      return this.json(res, 405, { ok: false, error: 'Method not allowed' });
    }
    const match = url.pathname.match(/^\/debug\/run\/([^/]+)\/(scope|messages)$/);
    if (!match) {
      return this.json(res, 404, { ok: false, error: 'Not found' });
    }
    const sessionId = decodeURIComponent(match[1]!);
    const kind = match[2];
    // MAJ-5 修复：debug 面按会话读 run 快照/LLM 正文——与单会话端点同闸：
    // X-Registry-Token 在场则身份须过会话归属（admin 豁免），越域按「不存在」回
    const debugIdentity = this.resolveRequestUser(req);
    if (debugIdentity === 'invalid') {
      return this.json(res, 401, { ok: false, error: 'unauthorized: invalid X-Registry-Token' });
    }
    if (debugIdentity !== 'host' && !debugIdentity.isPlatformAdmin) {
      const target = await this.gateway.getSession(sessionId);
      const targetTenant = target?.tenantId ?? DEFAULT_TENANT_ID;
      if (!target || targetTenant !== debugIdentity.tenantId) {
        return this.json(res, 404, { ok: false, error: 'Session not found' });
      }
    }
    // A2 host 认证面（2026-11-27）：host agent 的 run 快照 / LLM 正文 = 读历史，
    // 无认证拒（与单会话端点同闸）
    if (!this.isHostFace(req)) {
      const debugHostMode =
        await this.gateway.getAgentEffectiveModeBySession(sessionId);
      if (debugHostMode === 'host') {
        return this.denyHostFace(req, res, {
          unauthenticated:
            'security_host_agent_unauthenticated: reading a host-mode agent session requires an authenticated console (configure apiKey)',
          action: 'reading a host-mode agent session',
        });
      }
    }
    try {
      const hub = this.gateway.getObserverHub();
      if (kind === 'scope') {
        const snapshot = this.gateway.getSessionRunObservatory(sessionId);
        return this.json(res, 200, {
          ok: true,
          data: snapshot,
          observer: hub.getStatus(),
        });
      }
      const phaseParam = url.searchParams.get('phase');
      const runId = url.searchParams.get('runId') ?? undefined;
      const viewParam = url.searchParams.get('view');
      const view = viewParam === 'llm' ? 'llm' : 'workspace';
      const phase = view === 'llm' ? 'llm' : phaseParam === 'entry' ? 'entry' : 'final';
      const snapshot = this.gateway.getSessionRunMessages(sessionId, {
        phase: phase as 'entry' | 'final' | 'llm',
        runId,
        view,
      });
      return this.json(res, 200, {
        ok: true,
        data: snapshot,
        observer: hub.getStatus(),
      });
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      return this.json(res, 500, { ok: false, error: message });
    }
  }

  /**
   * 浏览器引擎管理面：状态 / 启动安装 / 任务轮询。
   *
   * 授权：host 面（apiKey 闸已验）或平台 admin——安装写 OCTOPI_HOME 并拉网络，
   * 与配置管理同信任级但更偏宿主运维，故收紧到 host/platform-admin。
   *
   * @param relativePath - basePath 之后的路径
   * @param method - HTTP 方法
   * @param req - 请求（身份解析用）
   * @param res - 响应
   * @returns 恒 true（本段全权应答）
   */
  private async handleBrowserAdmin(
    relativePath: string,
    method: string,
    req: IncomingMessage,
    res: ServerResponse,
  ): Promise<boolean> {
    const identity = this.resolveRequestUser(req);
    if (identity === 'invalid') {
      return this.json(res, 401, { ok: false, error: 'unauthorized: invalid X-Registry-Token' });
    }
    if (identity !== 'host' && !identity.isPlatformAdmin) {
      return this.json(res, 403, {
        ok: false,
        error: 'forbidden: browser engine admin is host/platform-admin only',
      });
    }
    const jobs = this.browserInstalls;

    if (relativePath === '/browser/engines' && method === 'GET') {
      return this.json(res, 200, { ok: true, data: jobs.status() });
    }

    const installMatch = relativePath.match(/^\/browser\/engines\/([^/]+)\/install$/);
    if (installMatch && method === 'POST') {
      const engine = installMatch[1];
      const started = jobs.start(engine);
      if ('error' in started) {
        return this.json(res, started.error.startsWith('unknown') ? 400 : 409, {
          ok: false,
          error: started.error,
        });
      }
      return this.json(res, 200, { ok: true, data: started });
    }

    const jobMatch = relativePath.match(/^\/browser\/engines\/install\/([^/]+)$/);
    if (jobMatch && method === 'GET') {
      const job = jobs.get(jobMatch[1]);
      if (!job) {
        return this.json(res, 404, { ok: false, error: 'install job not found' });
      }
      return this.json(res, 200, { ok: true, data: job });
    }

    return this.json(res, 404, { ok: false, error: `unknown browser admin route: ${relativePath}` });
  }

  /**
   * 配置管理面角色闸（arch/config-governance.md §2 两轴 × multi-tenancy.md §9.1 信任边界）：
   * 无 X-Registry-Token = 宿主面（apiKey 闸已验的操作者/管理台），放行（存量语义不变）；
   * 有 token = registry 身份，按目标 gov.auth 判权——host-ops 类无对应登录角色、只走
   * 宿主面；其余须平台 admin（tenant-admin/member 不触达平台配置面）。fail-closed。
   *
   * @param req - 请求（吃闸门鉴权标注，§9.5 单源）
   * @param res - 响应（拒时写 401/403）
   * @param required - 目标写权（gov.auth）
   * @param subject - 报错主语（段名/路径）
   * @returns true=放行；false=已写拒绝响应（调用方直接 return true 表示已处理）
   */
  private async configAuthGate(
    req: IncomingMessage,
    res: ServerResponse,
    required: GovAuth,
    subject: string,
  ): Promise<boolean> {
    // 凭证判定单源（§9.5）：吃闸门标注，不重读头、不重解析 token
    const user = this.resolveRequestUser(req);
    if (user === 'invalid') {
      await this.json(res, 401, { ok: false, error: 'unauthorized: invalid X-Registry-Token' });
      return false;
    }
    if (user === 'host') return true; // 宿主面（§9.1：无头 = apiKey 闸已验）
    if (GOV_AUTH_RANK[required] > GOV_AUTH_RANK['platform-admin']) {
      await this.json(res, 403, {
        ok: false,
        error: `config_forbidden: ${subject} is host-ops class — host console only (no registry identity)`,
      });
      return false;
    }
    if (user.isPlatformAdmin !== true) {
      await this.json(res, 403, {
        ok: false,
        error: `config_forbidden: ${subject} requires platform admin`,
      });
      return false;
    }
    return true;
  }

  /**
   * 配置管理面路由（arch/config-hot-reload.md §4）：
   * GET/PUT/DELETE /config/models… + POST …/test + GET /config/presets/models
   */
  private async handleConfigAdmin(
    relativePath: string,
    method: string,
    req: IncomingMessage,
    res: ServerResponse,
    url: URL,
  ): Promise<boolean> {
    const apply = this.configApply;
    if (!apply) {
      return this.json(res, 503, { ok: false, error: 'config admin not wired' });
    }
    try {
      // 读闸（§2 两轴）：registry 身份读平台配置面须平台 admin（E3 面板下拉先例）；
      // tenant-admin/member 不触达平台配置面（治理段不下发）
      if (method === 'GET' && !(await this.configAuthGate(req, res, 'platform-admin', 'config read'))) {
        return true;
      }

      if (relativePath === '/config/models' && method === 'GET') {
        return this.json(res, 200, { ok: true, data: apply.getModelsView() });
      }

      if (relativePath === '/config/presets/models' && method === 'GET') {
        // 服务端在此处展开接入方式：标准 API 恒为第一项，UI 无需自己合成，
        // 避免「前端缺省值」与「服务端生成器」两套回落规则。
        const data = listProviderPresets().map((preset) => ({
          ...preset,
          accessModes: listProviderAccessModes(preset),
        }));
        return this.json(res, 200, { ok: true, data });
      }

      if (relativePath === '/config/models/levels' && method === 'PUT') {
        if (!(await this.configAuthGate(req, res, getConfigPathAuth('models', 'level'), 'models.level'))) {
          return true;
        }
        const body = await this.readBody(req);
        const result = await apply.updateLevels(
          body?.level ?? {},
          typeof body?.hash === 'string' ? body.hash : '',
        );
        return this.json(res, 200, { ok: true, data: result });
      }

      // 向量模型（models.embedding）：目标是「独立填写」，不引用 provider——
      // 引用会把 embedding 绑到 provider 的接入方式上，切到 plan 端点时静默失效。
      if (relativePath === '/config/models/embedding' && method === 'PUT') {
        if (!(await this.configAuthGate(req, res, getConfigPathAuth('models', 'embedding'), 'models.embedding'))) {
          return true;
        }
        const body = await this.readBody(req);
        if (!body?.embedding || typeof body.embedding !== 'object') {
          return this.json(res, 400, { ok: false, error: 'embedding object is required' });
        }
        const result = await apply.updateEmbedding(
          body.embedding as Record<string, unknown>,
          typeof body?.hash === 'string' ? body.hash : '',
        );
        return this.json(res, 200, { ok: true, data: result });
      }

      if (relativePath === '/config/models/embedding' && method === 'DELETE') {
        if (!(await this.configAuthGate(req, res, getConfigPathAuth('models', 'embedding'), 'models.embedding'))) {
          return true;
        }
        const hash = url.searchParams.get('hash') ?? '';
        const result = await apply.clearEmbedding(hash);
        return this.json(res, 200, { ok: true, data: result });
      }

      // 重排模型（models.rerank）：与向量模型同边界——知识子进程启动时装配，restart-required
      if (relativePath === '/config/models/rerank' && method === 'PUT') {
        if (!(await this.configAuthGate(req, res, getConfigPathAuth('models', 'rerank'), 'models.rerank'))) {
          return true;
        }
        const body = await this.readBody(req);
        if (!body?.rerank || typeof body.rerank !== 'object') {
          return this.json(res, 400, { ok: false, error: 'rerank object is required' });
        }
        const result = await apply.updateRerank(
          body.rerank as Record<string, unknown>,
          typeof body?.hash === 'string' ? body.hash : '',
        );
        return this.json(res, 200, { ok: true, data: result });
      }

      if (relativePath === '/config/models/rerank' && method === 'DELETE') {
        if (!(await this.configAuthGate(req, res, getConfigPathAuth('models', 'rerank'), 'models.rerank'))) {
          return true;
        }
        const hash = url.searchParams.get('hash') ?? '';
        const result = await apply.clearRerank(hash);
        return this.json(res, 200, { ok: true, data: result });
      }

      // 决策模型（models.decision）：与向量/重排同边界——消费点启动时装配，restart-required
      if (relativePath === '/config/models/decision' && method === 'PUT') {
        if (!(await this.configAuthGate(req, res, getConfigPathAuth('models', 'decision'), 'models.decision'))) {
          return true;
        }
        const body = await this.readBody(req);
        if (!body?.decision || typeof body.decision !== 'object') {
          return this.json(res, 400, { ok: false, error: 'decision object is required' });
        }
        const result = await apply.updateDecision(
          body.decision as Record<string, unknown>,
          typeof body?.hash === 'string' ? body.hash : '',
        );
        return this.json(res, 200, { ok: true, data: result });
      }

      if (relativePath === '/config/models/decision' && method === 'DELETE') {
        if (!(await this.configAuthGate(req, res, getConfigPathAuth('models', 'decision'), 'models.decision'))) {
          return true;
        }
        const hash = url.searchParams.get('hash') ?? '';
        const result = await apply.clearDecision(hash);
        return this.json(res, 200, { ok: true, data: result });
      }

      // 共享能力模型分区（embedding/rerank/decision）：连通测试——不落盘，
      // 用表单当前值（apiKey 缺省回落已存值）真发一次最小请求。
      const capabilityTestMatch = relativePath.match(
        /^\/config\/models\/(embedding|rerank|decision)\/test$/,
      );
      if (capabilityTestMatch && method === 'POST') {
        const kind = capabilityTestMatch[1] as 'embedding' | 'rerank' | 'decision';
        if (!(await this.configAuthGate(req, res, getConfigPathAuth('models', kind), `models.${kind}`))) {
          return true;
        }
        const body = await this.readBody(req);
        const payload = body?.[kind];
        if (!payload || typeof payload !== 'object' || Array.isArray(payload)) {
          return this.json(res, 400, { ok: false, error: `${kind} object is required` });
        }
        const result = await apply.testModelCapability(kind, payload as Record<string, unknown>);
        return this.json(res, 200, { ok: true, data: result });
      }

      // 浏览器引擎（arch/browser-capability.md §3.9；WebUI 设置页联动热生效）
      if (relativePath === '/config/browser' && method === 'GET') {
        return this.json(res, 200, { ok: true, data: apply.getBrowserView() });
      }

      if (relativePath === '/config/browser/engine' && method === 'PUT') {
        if (!(await this.configAuthGate(req, res, getConfigPathAuth('browser', 'engine'), 'browser.engine'))) {
          return true;
        }
        const body = await this.readBody(req);
        const result = await apply.updateBrowserEngine(
          typeof body?.engine === 'string' ? body.engine : '',
          typeof body?.hash === 'string' ? body.hash : '',
        );
        return this.json(res, 200, { ok: true, data: result });
      }

      const providerMatch = relativePath.match(/^\/config\/models\/providers\/([^/]+)$/);
      if (providerMatch && method === 'PUT') {
        const name = providerMatch[1]!;
        assertSafeConfigName(name);
        if (!(await this.configAuthGate(req, res, getConfigPathAuth('models', 'providers'), 'models.providers'))) {
          return true;
        }
        const body = await this.readBody(req);
        if (!body?.provider || typeof body.provider !== 'object') {
          return this.json(res, 400, { ok: false, error: 'provider object is required' });
        }
        const result = await apply.upsertProvider(
          name,
          body.provider as Record<string, unknown>,
          typeof body.hash === 'string' ? body.hash : '',
        );
        return this.json(res, 200, { ok: true, data: result });
      }

      if (providerMatch && method === 'DELETE') {
        const name = providerMatch[1]!;
        assertSafeConfigName(name);
        if (!(await this.configAuthGate(req, res, getConfigPathAuth('models', 'providers'), 'models.providers'))) {
          return true;
        }
        const hash = url.searchParams.get('hash') ?? '';
        const result = await apply.deleteProvider(name, hash);
        return this.json(res, 200, { ok: true, data: result });
      }

      const testMatch = relativePath.match(/^\/config\/models\/providers\/([^/]+)\/test$/);
      if (testMatch && method === 'POST') {
        const name = testMatch[1]!;
        assertSafeConfigName(name);
        if (!(await this.configAuthGate(req, res, getConfigPathAuth('models', 'providers'), 'models.providers'))) {
          return true;
        }
        const body = await this.readBody(req);
        const result = await apply.testProvider(name, (body?.provider ?? {}) as Record<string, unknown>);
        return this.json(res, 200, { ok: true, data: result });
      }

      if (relativePath === '/config/presets/agent-roles/render' && method === 'POST') {
        if (!(await this.configAuthGate(req, res, 'platform-admin', 'agent role presets'))) {
          return true;
        }
        const body = await this.readBody(req);
        const rendered = apply.renderRole(
          String(body?.presetId ?? ''),
          {
            agentName: String(body?.agentName ?? ''),
            addressToUser: String(body?.addressToUser ?? ''),
          },
          body?.lang === 'en' || body?.lang === 'zh' ? body.lang : undefined,
        );
        return this.json(res, 200, { ok: true, data: rendered });
      }

      // ── 段清单（WebUI 角色渲染的判权依据：spec.auth 随清单下发，前端不手抄段清单） ──
      if (relativePath === '/config/sections' && method === 'GET') {
        return this.json(res, 200, { ok: true, data: listConfigSections() });
      }

      // ── 通用配置段（arch/settings-face.md §4：段注册表白名单） ──
      const sectionMatch = relativePath.match(/^\/config\/sections\/([^/]+)$/);
      if (sectionMatch && method === 'GET') {
        const view = apply.getSectionView(sectionMatch[1]!);
        if (!view) {
          return this.json(res, 404, { ok: false, error: `unknown config section: ${sectionMatch[1]}` });
        }
        return this.json(res, 200, { ok: true, data: view });
      }

      if (sectionMatch && method === 'PUT') {
        const section = sectionMatch[1]!;
        // 角色闸（§2 两轴）：段写权取段内最严叶（混合段如 knowledge 从 host-ops）
        if (!(await this.configAuthGate(req, res, getConfigSectionAuth(section), `config section "${section}"`))) {
          return true;
        }
        // 危险段（security/effectPolicy/…）无认证拒写：对齐 skills/review 先例——
        // console API 无法区分人与 agent，匿名可写安全段 = 劫持面
        const spec = getConfigSection(section);
        if (spec?.risk === 'danger' && !this.isHostFace(req)) {
          return this.denyHostFace(req, res, {
            unauthenticated: `config_section_unauthenticated: writing security-sensitive section "${section}" requires an authenticated console (configure apiKey)`,
            action: `writing security-sensitive section "${section}"`,
          });
        }
        const body = await this.readBody(req);
        // value 必须显式传入（null = 清段是显式动作）；忘带 value 静默清段 = fail-loud 违背
        if (!body || !Object.prototype.hasOwnProperty.call(body, 'value')) {
          return this.json(res, 400, { ok: false, error: 'value is required (pass null to clear the section)' });
        }
        const result = await apply.updateSection(
          section,
          body.value,
          typeof body.hash === 'string' ? body.hash : '',
          this.approverIdentity ?? undefined,
        );
        return this.json(res, 200, { ok: true, data: result });
      }

      // ── 未知键告警 + 手动清理（方案3） ──
      if (relativePath === '/config/unknown-keys' && method === 'GET') {
        return this.json(res, 200, { ok: true, data: apply.getUnknownKeys() });
      }

      if (relativePath === '/config/cleanup-unknown-keys' && method === 'POST') {
        if (!(await this.configAuthGate(req, res, 'host-ops', 'unknown-keys cleanup'))) {
          return true;
        }
        const body = await this.readBody(req);
        const result = await apply.cleanupUnknownKeys(typeof body?.hash === 'string' ? body.hash : '');
        return this.json(res, 200, { ok: true, data: result });
      }

      // ── 备份 / 回滚（P3） ──
      if (relativePath === '/config/backups' && method === 'GET') {
        return this.json(res, 200, { ok: true, data: apply.listBackups() });
      }

      if (relativePath === '/config/rollback' && method === 'POST') {
        // 回滚可恢复含放宽安全段的旧备份 = host-ops 写（角色闸先于身份闸）
        if (!(await this.configAuthGate(req, res, 'host-ops', 'config rollback'))) {
          return true;
        }
        // 无认证拒（评审 M2 存量缺口）：匿名不可借回滚恢复安全段
        if (!this.isHostFace(req)) {
          return this.denyHostFace(req, res, {
            unauthenticated:
              'config_rollback_unauthenticated: rolling back config (may restore relaxed security sections) requires an authenticated console (configure apiKey)',
            action: 'config rollback',
          });
        }
        const body = await this.readBody(req);
        const result = await apply.rollbackTo(
          String(body?.backupPath ?? ''),
          typeof body?.hash === 'string' ? body.hash : '',
        );
        return this.json(res, 200, { ok: true, data: result });
      }

      // ── 另存为角色模板（P3） ──
      const saveTplMatch = relativePath.match(/^\/config\/agents\/([^/]+)\/save-as-template$/);
      if (saveTplMatch && method === 'POST') {
        assertSafeConfigName(saveTplMatch[1]!);
        const body = await this.readBody(req);
        const preset = apply.saveAgentAsTemplate(saveTplMatch[1]!, {
          id: String(body?.id ?? ''),
          label: typeof body?.label === 'string' ? body.label : undefined,
          description: typeof body?.description === 'string' ? body.description : undefined,
        });
        return this.json(res, 200, { ok: true, data: preset });
      }

      if (relativePath === '/config/presets/agent-roles' && method === 'GET') {
        return this.json(res, 200, { ok: true, data: apply.listRolePresets() });
      }

      // ── agent 配置面（P2，arch/config-hot-reload.md §4） ──
      if (relativePath === '/config/agents' && method === 'GET') {
        return this.json(res, 200, { ok: true, data: apply.getAgentsView() });
      }

      if (relativePath === '/config/agents' && method === 'POST') {
        const body = await this.readBody(req);
        if (!body?.agent || typeof body.agent !== 'object') {
          return this.json(res, 400, { ok: false, error: 'agent object is required' });
        }
        if (this.refuseUnauthenticatedSecurityWrite(req, res, body.agent as Record<string, unknown>, { isCreate: true })) {
          return true;
        }
        const result = await apply.createAgent({
          agent: body.agent as Record<string, unknown>,
          agentsMd: typeof body.agentsMd === 'string' ? body.agentsMd : undefined,
          personaFiles: parseRolePersonaFiles(body?.personaFiles),
          skills: parseRoleSkills(body?.skills),
          lang: body?.lang === 'en' || body?.lang === 'zh' ? body.lang : undefined,
          hash: typeof body.hash === 'string' ? body.hash : '',
        });
        return this.json(res, 200, { ok: true, data: result });
      }

      const agentMatch = relativePath.match(/^\/config\/agents\/([^/]+)$/);
      if (agentMatch && (method === 'PUT' || method === 'DELETE')) {
        const agentId = agentMatch[1]!;
        assertSafeConfigName(agentId);
        if (method === 'PUT') {
          const body = await this.readBody(req);
          if (!body?.agent || typeof body.agent !== 'object') {
            return this.json(res, 400, { ok: false, error: 'agent object is required' });
          }
          if (this.refuseUnauthenticatedSecurityWrite(req, res, body.agent as Record<string, unknown>, { isCreate: false })) {
            return true;
          }
          const result = await apply.updateAgent(
            agentId,
            body.agent as Record<string, unknown>,
            typeof body.hash === 'string' ? body.hash : '',
          );
          return this.json(res, 200, { ok: true, data: result });
        }
        const hash = url.searchParams.get('hash') ?? '';
        const result = await apply.deleteAgent(agentId, hash);
        return this.json(res, 200, { ok: true, data: result });
      }

      const personaMatch = relativePath.match(/^\/config\/agents\/([^/]+)\/persona$/);
      if (personaMatch) {
        const agentId = personaMatch[1]!;
        assertSafeConfigName(agentId);
        if (method === 'GET') {
          return this.json(res, 200, { ok: true, data: apply.getPersona(agentId) });
        }
        if (method === 'PUT') {
          const body = await this.readBody(req);
          if (typeof body?.content !== 'string') {
            return this.json(res, 400, { ok: false, error: 'content (string) is required' });
          }
          const result = await apply.updatePersona(
            agentId,
            body.content,
            typeof body.hash === 'string' ? body.hash : '',
          );
          return this.json(res, 200, { ok: true, data: result });
        }
      }

      // persona/ 补充件（四件套等）：清单 + 单文件读写（控制台多文件编辑）
      const personaFilesMatch = relativePath.match(/^\/config\/agents\/([^/]+)\/persona\/files$/);
      if (personaFilesMatch) {
        const agentId = personaFilesMatch[1]!;
        assertSafeConfigName(agentId);
        if (method === 'GET') {
          return this.json(res, 200, { ok: true, data: apply.listPersonaFiles(agentId) });
        }
      }

      const personaFileMatch = relativePath.match(
        /^\/config\/agents\/([^/]+)\/persona\/files\/([^/]+)$/,
      );
      if (personaFileMatch) {
        const agentId = personaFileMatch[1]!;
        const file = personaFileMatch[2]!;
        assertSafeConfigName(agentId);
        if (method === 'GET') {
          return this.json(res, 200, { ok: true, data: apply.getPersonaFile(agentId, file) });
        }
        if (method === 'PUT') {
          const body = await this.readBody(req);
          if (typeof body?.content !== 'string') {
            return this.json(res, 400, { ok: false, error: 'content (string) is required' });
          }
          const result = await apply.updatePersonaFile(
            agentId,
            file,
            body.content,
            typeof body.hash === 'string' ? body.hash : '',
          );
          return this.json(res, 200, { ok: true, data: result });
        }
      }

      return this.json(res, 404, { ok: false, error: `unknown config endpoint: ${relativePath}` });
    } catch (err) {
      if (err instanceof ConfigConflictError) {
        return this.json(res, 409, {
          ok: false,
          error: err.message,
          data: { currentHash: err.currentHash },
        });
      }
      // fs/内部错误（带 errno code）→ 500；校验失败 / 引用拒绝等业务拒绝 → 400 带原因
      const errno = (err as NodeJS.ErrnoException | null)?.code;
      if (errno) {
        return this.json(res, 500, { ok: false, error: `internal error (${errno})` });
      }
      return this.json(res, 400, {
        ok: false,
        error: err instanceof Error ? err.message : String(err),
      });
    }
  }

  /**
   * 本次请求的 registry 身份主体（§9.5 单源：凭证判定只出自闸门标注 `authInfo`，
   * 不重读头、不重解析 token——token → 身份的解析只发生在闸门一次，见
   * `resolveAuthInfo`）。
   *
   * 映射与旧「头→resolveToken」逐格同义（唯一收紧：`none` 无凭证格从 'host' 归
   * 'invalid'，评审 MINOR-1，该格生产不可达）：无 token 头 = 'host'（§9.1：无头 =
   * 宿主面，全量可见是其正确语义）；有效 token = registry User 全记录；坏/不可解析
   * token = 'invalid'（fail-loud 401，绝不落回宿主面）。未标注（router 直调/未注入
   * `authInfoOf`）= 'invalid'（fail-closed，与 `isHostFace` 同姿）。
   *
   * @param req - 请求（读闸门鉴权标注）
   * @returns 'host' = 宿主面语义；'invalid' = 坏凭证/未标注；其余 = registry 用户全记录
   */
  private resolveRequestUser(req: IncomingMessage): 'host' | 'invalid' | User {
    const info = this.authInfo(req);
    // 未标注 / 坏凭证 / 无凭证（'none'，仅自鉴权面标注）一律 fail-closed：
    // 无凭证 ≠ 宿主面（评审 MINOR-1：勿让未来豁免面读身份时 fail-open；旧自解析
    // 在 'none' 格给 'host'，该格生产不可达——checkAuth 先拒、豁免面不读身份）
    if (!info || info.kind === 'badRegistry' || info.kind === 'none') return 'invalid';
    if (info.kind === 'registry') return info.identity;
    // 'open' | 'apiKey'
    const identity = info.registry;
    if (identity === null) return 'invalid'; // open 模式：token 在场但无效/不可解析
    return identity ?? 'host';
  }

  /**
   * 写者归属（arch/multi-tenancy.md §6 写归属；2026-11-28 拍板：用户建的项目/源落用户所属
   * 租户）：X-Registry-Token 在场 = 用户身份租户；无头 = 宿主面 DEFAULT 存量域。
   * 坏凭证 401 fail-loud（不静默落 default）。
   *
   * @param req - 请求（吃闸门鉴权标注，§9.5 单源）
   * @param res - 响应（坏凭证时回 401）
   * @returns 写者归属租户 + 是否平台 admin；null = 响应已回，调用方应 return true
   */
  private resolveWriter(
    req: IncomingMessage,
    res: ServerResponse,
  ): { tenantId: string; isPlatformAdmin: boolean } | null {
    const identity = this.resolveRequestUser(req);
    if (identity === 'invalid') {
      this.json(res, 401, { ok: false, error: 'unauthorized: invalid X-Registry-Token' });
      return null;
    }
    if (identity === 'host') {
      // 宿主面（apiKey 闸已验）：落 DEFAULT 存量域；全能身份（§9.1 全量管理语义）
      return { tenantId: DEFAULT_TENANT_ID, isPlatformAdmin: true };
    }
    return { tenantId: identity.tenantId, isPlatformAdmin: identity.isPlatformAdmin };
  }

  /**
   * agent 目标写路由归属闸（arch/multi-tenancy.md §9.1-3 同族；T3c/评审 MAJ-1）：
   * X-Registry-Token 在场时，registry 托管 agent 不得跨租户写（403
   * `registry_cross_tenant_agent`，与建会话同口径）；无该头 = 宿主面（apiKey 闸已验），
   * 存量语义不变。config agent（registry 无记录）是宿主服务面，不在此闸内。
   *
   * @param req - 请求
   * @param res - 响应
   * @param agentId - 路径上的目标 agent
   * @returns true = 放行；false = 响应已回，调用方应 return true
   */
  private gateAgentWrite(req: IncomingMessage, res: ServerResponse, agentId: string): boolean {
    const writer = this.resolveWriter(req, res);
    if (!writer) return false;
    const target = this.gateway
      .getRegistry()
      ?.getAgent(agentId as import('@octopi-agent/engine/harness/governance/registry/types.js').AgentId);
    if (target && target.tenantId !== writer.tenantId && !writer.isPlatformAdmin) {
      this.json(res, 403, {
        ok: false,
        error: "registry_cross_tenant_agent: cannot manage another tenant's agent",
      });
      return false;
    }
    return true;
  }

  /**
   * 知识管理写错误映射（评审 R6：服务端 403/404 不拍平成 500）：
   * 归属/越权 → 403；not found → 404；exists/非空 → 409；其余校验错 → 400。
   *
   * @param res - 响应
   * @param err - 上游错误（message 含分类线索；client 暂不透传 code）
   * @returns 恒 true（响应已回）
   */
  private sendKnowledgeWriteError(res: ServerResponse, err: unknown): boolean {
    const message = err instanceof Error ? err.message : String(err);
    const status = /not[_ ]found|not found/i.test(message)
      ? 404
      : /_exists|not empty|non-empty/i.test(message)
        ? 409
        : /owner|forbidden|cross_tenant/i.test(message)
          ? 403
          : 400;
    return this.json(res, status, { ok: false, error: message });
  }

  /** 本次请求的鉴权结论（闸门单源；未标注 = router 直调上下文） */
  private authInfo(req: IncomingMessage): HttpAuthInfo | undefined {
    return (this.authInfoOf ?? httpAuthInfo)(req);
  }

  /**
   * 本次调用方是否宿主面（①信任模型收口，评审 BLOCKER-1 修复）：判据 = 闸门的
   * **本次鉴权结论**，且**只认 console key 认证**（`kind==='apiKey'`）。
   *
   * 两维口径（勿混淆）：本判据管「宿主运维能力」（A2 族闸：重启/插件/技能/危险段/
   * fleet/端点写/host agent 触达）——该族既定语义是「无认证部署拒收」（daemon 仅在
   * 配置 apiKey 时给 `approverIdentity`，原判据下无钥部署即 503），故 `open`（无钥
   * 部署）**不是**宿主面；身份/可见性族（sessions/agents 列表等「无头=宿主面」）
   * 走 `resolveRequestUser` 的 §9.1 语义，不经本判据。
   * 未标注（router 直调）fail-closed = 非宿主面。
   */
  private isHostFace(req: IncomingMessage): boolean {
    return this.authInfo(req)?.kind === 'apiKey';
  }

  /**
   * 宿主面判据的统一拒绝回执：registry 身份 = 403（已认证非授权，指引宿主控制台）；
   * 其余 = 503 且原样回放各面存量文案（无认证部署语义不变）。
   *
   * @param res - 响应对象
   * @param opts.unauthenticated - 503 分支的存量错误串（原样回放）
   * @param opts.action - 403 分支的动作描述（registry 拒绝文案用）
   * @returns 恒 true（调用方直接 return true）
   */
  private denyHostFace(
    req: IncomingMessage,
    res: ServerResponse,
    opts: { unauthenticated: string; action: string },
  ): true {
    if (this.authInfo(req)?.kind === 'registry') {
      this.json(res, 403, {
        ok: false,
        error: `registry_forbidden: ${opts.action} requires the host console (registry identity not accepted)`,
      });
    } else {
      this.json(res, 503, { ok: false, error: opts.unauthenticated });
    }
    return true;
  }

  /**
   * jobs/notifications 的 host 认证闸（arch/jobs.md §6，A2 构）：
   * 非宿主面触达 host 生效模式 agent 的定时任务读写一律拒（fail-closed）。
   * 判据单源：`gateway.getAgentEffectiveMode`（勿按配置字面量）。
   *
   * @returns true = 已拒（响应已写）
   */
  private jobHostGate(req: IncomingMessage, res: ServerResponse, agentId: string | undefined): boolean {
    if (this.isHostFace(req)) return false;
    if (agentId && this.gateway.getAgentEffectiveMode(agentId) === 'host') {
      return this.denyHostFace(req, res, {
        unauthenticated:
          'security_host_agent_unauthenticated: scheduled-job access for a host-mode agent requires an authenticated console (configure apiKey)',
        action: 'scheduled-job access for a host-mode agent',
      });
    }
    return false;
  }

  /** 通知端点写操作认证闸（A2 口径：非宿主面拒写，防匿名/租户改出站面） */
  private endpointWriteGate(req: IncomingMessage, res: ServerResponse): boolean {
    if (this.isHostFace(req)) return false;
    return this.denyHostFace(req, res, {
      unauthenticated:
        'security_config_unauthenticated: notification endpoint writes require an authenticated console (configure apiKey)',
      action: 'notification endpoint writes',
    });
  }

  /** 渠道实例错误映射：冲突/占用 409 / 未找到 404 / 参数 400 / 余 500（服务端故障不冒充 400） */
  private channelAdminErrorResponse(res: ServerResponse, err: unknown): boolean {
    const message = err instanceof Error ? err.message : String(err);
    const name = err instanceof Error ? err.name : '';
    if (name === 'ConfigConflictError' || /^channel_exists:|^channel_in_use:|^channel_builtin:/.test(message)) {
      return this.json(res, 409, { ok: false, error: message });
    }
    if (/^channel_not_found:/.test(message)) {
      return this.json(res, 404, { ok: false, error: message });
    }
    if (/^channel_invalid:|^channel_not_pairable:/.test(message)) {
      return this.json(res, 400, { ok: false, error: message });
    }
    return this.json(res, 500, { ok: false, error: message });
  }

  /** 通知端点错误映射：冲突 409 / 冷却 429 / 校验与参数 400 / 未找到 404 / 余 500（服务端故障不冒充 400） */
  private endpointErrorResponse(res: ServerResponse, err: unknown): boolean {
    const message = err instanceof Error ? err.message : String(err);
    const name = err instanceof Error ? err.name : '';
    if (name === 'EndpointConflictError' || /^endpoint_exists:/.test(message)) {
      return this.json(res, 409, { ok: false, error: message });
    }
    if (/^endpoint_pairing_locked:/.test(message)) {
      return this.json(res, 429, { ok: false, error: message });
    }
    if (/Endpoint not found|endpoint_not_found/.test(message)) {
      return this.json(res, 404, { ok: false, error: message });
    }
    if (
      name === 'EndpointValidationError' ||
      /^endpoint_(invalid|not_found|not_paired|disabled|rate_limited|in_use|registry_unavailable|pairing_(not_applicable|not_pending|expired|code_mismatch))|^Endpoint not found|^update: field/.test(
        message,
      )
    ) {
      return this.json(res, 400, { ok: false, error: message });
    }
    return this.json(res, 500, { ok: false, error: message });
  }

  /** 取任务归属 agentId（不存在时 undefined，路由侧走 404） */
  private jobAgentId(id: string): string | undefined {
    try {
      const { job } = this.gateway.getJob(id) as { job: { agentId?: unknown } };
      return typeof job.agentId === 'string' ? job.agentId : undefined;
    } catch {
      return undefined;
    }
  }

  /** jobs 端点错误映射：冲突 409 / 校验 400（带 problems）/ 失 404 / 余 400 */
  private jobErrorResponse(res: ServerResponse, err: unknown): boolean {
    const message = err instanceof Error ? err.message : String(err);
    const name = err instanceof Error ? err.name : '';
    if (name === 'JobConflictError') {
      return this.json(res, 409, {
        ok: false,
        error: message,
        ...(typeof (err as { jobId?: string }).jobId === 'string'
          ? { jobId: (err as { jobId?: string }).jobId }
          : {}),
      });
    }
    if (name === 'JobValidationError') {
      return this.json(res, 400, {
        ok: false,
        error: message,
        ...(Array.isArray((err as { problems?: string[] }).problems)
          ? { problems: (err as { problems?: string[] }).problems }
          : {}),
      });
    }
    if (/not found/i.test(message)) {
      return this.json(res, 404, { ok: false, error: message });
    }
    return this.json(res, 400, { ok: false, error: message });
  }

  private async readBody(req: IncomingMessage, maxBytesOverride?: number): Promise<any> {
    const maxBytes = maxBytesOverride ?? this.maxBodyBytes;
    const chunks: Buffer[] = [];
    let totalBytes = 0;
    for await (const chunk of req) {
      totalBytes += Buffer.byteLength(chunk);
      if (totalBytes > maxBytes) {
        throw new RequestBodyTooLargeError(maxBytes);
      }
      chunks.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk));
    }

    const raw = Buffer.concat(chunks).toString('utf-8').trim();
    if (!raw) {
      return {};
    }

    return JSON.parse(raw);
  }

  /**
   * console 无认证部署下的提权闸（ops §8.4 / §4.3.1，大哥 2026-10-31 拍板 A2）。
   *
   * 威胁：console API 无法区分调用者是人还是 agent。无 apiKey 部署下，非 host agent
   * （project 模式 `network=open`）可匿名调 `/config/agents` 把自己升到 host 完成提权——
   * 正好绕开 §8.4 要防的自提权面（直写文件已被路径约束挡住，网络这条路没有）。
   *
   * **只拦真正提权**（A2）：无 console key 时，写入把 agent 升到 `mode=host`（全权：
   * 无 jail、可写 `~/.octopi`、network=open、escalation full），或**自扩文件系统作用域**
   * （`effectPolicy.transactionRoots` / `workspace` —— 允许根即读写面，指向 `~/.octopi`
   * 等敏感树等于拿走 provider key / 凭据库，与升 host 同级）才 503。workspace / project /
   * untrusted 互改（不含根变化）、默认值、tools 编辑都是非全权面，放行——否则无 key 部署
   * 连默认 workspace 新建都被拦（WebUI 新建总带 `effectPolicy.mode`）。host 改成别的 =
   * 降权，同样放行。
   *
   * **判据 = 写入后的生效模式**（评审 F-2 根因收口），不按请求体字面量判——逐语法补丁
   * 会随每个「未写 mode」的新写法复发（create 缺省、`mode: null`、`effectPolicy: null`
   * 都只是同一缺口的不同拼法）：create 一律核算（新条目的 mode 由本次写入建立，缺省即
   * 继承全局）；update 只在 mode 维度被触碰时核算（其他子键不改 mode，mode 不变则无
   * 提权）。生效模式落 host 一律 503，无论语法。
   *
   * **读写面补集同罪**（评审 F-3）：`pathDenylist` / `refuseFinalSymlink` 是读写面的
   * 拒绝侧/加固侧——删除、清空或替换都可能扩大实际读写面（deny 清单是「允许根即读写面」
   * 的补集），任何变更（含 `null` 删除）都须署名通道；方向不可静态判定时按最坏方向拦。
   *
   * @param res - 响应对象（503 时已写响应）
   * @param agentEntry - 待写的 agents[] 条目（create / update 共用）
   * @param opts - `isCreate`：create 时 mode 维度视为被本次写入建立
   * @returns true = 已响应 503（调用方直接 return）；false = 放行
   */
  private refuseUnauthenticatedSecurityWrite(
    req: IncomingMessage,
    res: ServerResponse,
    agentEntry: Record<string, unknown>,
    opts: { isCreate: boolean },
  ): boolean {
    // 宿主面调用方：console key 持钥方 = 宿主管理身份，放行（判据=本次鉴权结论）
    if (this.isHostFace(req)) return false;

    // A2 扩围（2026-11-27 拍板）：host 生效模式 agent 的**任何**写入都拒——
    // 「操作 host agent 必须认证」覆盖 persona/tools 等非安全键（劫持面：改写
    // systemPrompt 即可借全权执行）；目标当前就是 host 时不再逐键分析（含降权
    // 写入：方向不可静态判定，按最坏方向拦，与 F-3 同则）。
    const entryId = typeof agentEntry.id === 'string' ? agentEntry.id : undefined;
    if (entryId && this.gateway.getAgentEffectiveMode(entryId) === 'host') {
      return this.denyHostFace(req, res, {
        unauthenticated:
          'security_host_agent_unauthenticated: modifying a host-mode agent requires an authenticated console (configure apiKey); unauthenticated deployments may only edit sandboxed agents',
        action: 'modifying a host-mode agent',
      });
    }

    const ep = agentEntry.effectPolicy;
    const epObj = ep && typeof ep === 'object' ? (ep as Record<string, unknown>) : undefined;
    const status = this.gateway.getEffectPolicyStatus();
    // 全局缺省生效模式（省略 mode = 引擎缺省 workspace）
    const globalMode = status.configuredMode ?? 'workspace';

    // —— 生效模式判据（F-2）——
    const touchesMode = ep === null || (epObj !== undefined && 'mode' in epObj);
    const ownModeAfter =
      epObj !== undefined && typeof epObj.mode === 'string' ? epObj.mode : undefined;
    if (opts.isCreate || touchesMode) {
      const effectiveAfter = ownModeAfter ?? globalMode;
      if (effectiveAfter === 'host') {
        if (ownModeAfter === 'host') {
          return this.denyHostFace(req, res, {
            unauthenticated:
              'security_config_unauthenticated: setting effectPolicy.mode=host (full privilege) requires an authenticated console (configure apiKey); unauthenticated deployments escalate via host restart only',
            action: 'setting effectPolicy.mode=host (full privilege)',
          });
        } else {
          // 缺省/删键回落到全局 host：与显式设 host 同罪（A2）
          return this.denyHostFace(req, res, {
            unauthenticated:
              'security_config_unauthenticated: this write would leave the agent running with the global host default (full privilege); set effectPolicy.mode explicitly to a sandboxed mode (workspace|project|untrusted) or use an authenticated console (configure apiKey)',
            action: 'leaving the agent on the global host default (full privilege)',
          });
        }
      }
    }

    // —— 读写面补集/加固面（F-3）：变更即拒（方向不可静态判定，按最坏方向拦）——
    if (epObj && ('pathDenylist' in epObj || 'refuseFinalSymlink' in epObj)) {
      return this.denyHostFace(req, res, {
        unauthenticated:
          'security_config_unauthenticated: changing effectPolicy.pathDenylist / refuseFinalSymlink (filesystem access surface, deny side) requires an authenticated console (configure apiKey); unauthenticated deployments change access surface via host restart only',
        action: 'changing effectPolicy.pathDenylist / refuseFinalSymlink',
      });
    }
    if (epObj && 'transactionRoots' in epObj) {
      return this.denyHostFace(req, res, {
        unauthenticated:
          'security_config_unauthenticated: changing effectPolicy.transactionRoots (filesystem access roots) requires an authenticated console (configure apiKey); unauthenticated deployments change access roots via host restart only',
        action: 'changing effectPolicy.transactionRoots',
      });
    }
    if ('workspace' in agentEntry) {
      return this.denyHostFace(req, res, {
        unauthenticated:
          'security_config_unauthenticated: changing workspace (filesystem access root) requires an authenticated console (configure apiKey); unauthenticated deployments change access roots via host restart only',
        action: 'changing workspace',
      });
    }
    return false;
  }

  /** Web 向导路由（loopback 免闸；远程须 setup token——§7） */
  private async handleOnboarding(
    req: IncomingMessage,
    res: ServerResponse,
    relativePath: string,
    method: string,
    url: URL,
  ): Promise<boolean> {
    const svc = this.onboarding;
    if (!svc) return this.json(res, 503, { ok: false, error: 'onboarding_unavailable: Web 向导未装配' });

    const token = req.headers['x-setup-token'] ?? url.searchParams.get('setup') ?? undefined;
    // §7：来源一律要 token（含 loopback）——本机任意网页不得借 127.0.0.1 改写配置。
    // 浏览器侧始终在 URL 里带 setup 令牌，正常旅程不受影响。
    if (!svc.authorize(typeof token === 'string' ? token : undefined)) {
      return this.json(res, 401, { ok: false, error: 'setup_token_invalid: 需要终端打印的 setup 链接（30 分钟内有效）' });
    }
    // 跨站写入的第二道闸：带 Origin 的请求必须是本机来源（浏览器跨站 CORS 简单请求不带 Origin，
    // 但 POST/JSON 必然带；无 Origin 的本机工具不受此限）。
    const origin = req.headers.origin;
    if (typeof origin === 'string' && origin !== '' && !isLocalOrigin(origin)) {
      return this.json(res, 403, { ok: false, error: 'onboarding_cross_origin: 向导面不接受跨站请求' });
    }

    if (relativePath === '/onboarding/availability' && method === 'GET') {
      return this.json(res, 200, { ok: true, data: { available: svc.isAvailable() } });
    }
    if (relativePath === '/onboarding/session' && method === 'POST') {
      try {
        // 起始语言由客户端界面偏好决定（服务端默认 zh 分不清「默认」与「用户选的 zh」）。
        // 只收白名单值：非 'en' 一律按 'zh'，不把任意字符串塞进 choices.lang。
        const body = (await this.readBody(req)) as { lang?: unknown } | undefined;
        const initialLang: 'zh' | 'en' = body?.lang === 'en' ? 'en' : 'zh';
        return this.json(res, 200, { ok: true, data: svc.start(initialLang) });
      } catch (e) {
        if (e instanceof OnboardingStepInvalidError) {
          return this.json(res, 403, { ok: false, error: `onboarding_step_invalid: ${e.message}` });
        }
        throw e;
      }
    }
    if (relativePath === '/onboarding/session' && method === 'GET') {
      return this.json(res, 200, { ok: true, data: svc.render() });
    }
    if (relativePath === '/onboarding/session/event' && method === 'POST') {
      const body = (await this.readBody(req)) as {
        event?: unknown;
        stepData?: Record<string, unknown>;
      };
      const ev = body.event as { kind?: unknown } | undefined;
      if (!ev || typeof ev.kind !== 'string') {
        return this.json(res, 400, { ok: false, error: 'onboarding_bad_event: event.kind 必填' });
      }
      try {
        const render = await svc.submit(
          ev as Parameters<OnboardingService['submit']>[0],
          (body.stepData ?? undefined) as Parameters<OnboardingService['submit']>[1],
        );
        return this.json(res, 200, { ok: true, data: render });
      } catch (e) {
        if (e instanceof OnboardingStepInvalidError) {
          const status = e.message.startsWith('wizard_closed') ? 403 : 400;
          return this.json(res, status, { ok: false, error: `onboarding_step_invalid: ${e.message}` });
        }
        throw e; // 落盘/探针故障走统一 500 面（fail-loud，不吞）
      }
    }
    return this.json(res, 404, { ok: false, error: 'not_found' });
  }

  /**
   * registry 路由（arch/multi-tenancy.md §5/§9）。
   *
   * 鉴权两层：/api/v1 整体随上游 apiKey 闸（宿主面）；/registry/* 再叠租户身份层
   * （Bearer token 会话，register/login 签发）。MVP 鉴权=token 会话+名称直登
   * （演练级；口令/SSO 属 P3 替换）。跨租户边界由 RegistryService fail-loud。
   */
  private async handleRegistry(
    req: IncomingMessage,
    res: ServerResponse,
    relativePath: string,
    method: string,
  ): Promise<boolean> {
    const registry = this.gateway.getRegistry();
    if (!registry) {
      return this.json(res, 503, { ok: false, error: 'registry_not_ready: RegistryService is not started' });
    }

    const sendError = (err: unknown): boolean => {
      const msg = err instanceof Error ? err.message : String(err);
      // 只认「错误码前缀」形态（`<code>: detail` / 无 detail）：用户输入拼进详情串
      // 时（如 providerRef="p_not_found"）不得误判族（曾把 registry_invalid_model_ref 映成 404）
      const code = msg.split(':', 1)[0]!.trim();
      const status =
        code === 'registry_invalid_credentials'
          ? 401 // 自改密码旧密码错（与登录 invalid_credentials 同语义；精确码先于泛匹配）
          : code.endsWith('_not_found')
            ? 404
            : code.startsWith('registry_forbidden')
          ? 403
          : code.startsWith('registry_cross_tenant') ||
              code.startsWith('registry_invalid') ||
              code.endsWith('_required') ||
              code.startsWith('registry_empty')
            ? 400
            : msg.includes('UNIQUE constraint failed') ||
                code.endsWith('_exists') ||
                code.startsWith('registry_last_admin') ||
                code.startsWith('registry_user_owns_agents') ||
                code.startsWith('registry_user_owns_bindings')
              ? 409
              : 500;
      return this.json(res, status, { ok: false, error: msg });
    };

    // ── 公开端点：注册（一用户一租户）/ 登录 ──
    if (relativePath === '/registry/register' && method === 'POST') {
      // 注册策略守卫（①信任模型收口，§9.4 方向 a；评审 MAJOR-1：身份判定单源 =
      // resolveRequestUser，不在守卫里另起炉灶重解析 header）：建租户 = 平台级动作
      // ——宿主面（无头=过闸必持 console key；无钥部署=全网可信存量语义）或平台
      // admin 可注册。开放自助注册是未来显式产品旋钮，不随信任模型顺手打开；
      // 首注册（=平台 admin）因此仍只可能来自宿主面，无裸网络抢占面。
      const registerViewer = this.resolveRequestUser(req);
      if (registerViewer === 'invalid') {
        return this.json(res, 401, { ok: false, error: 'unauthorized: invalid X-Registry-Token' });
      }
      if (registerViewer !== 'host' && !registerViewer.isPlatformAdmin) {
        return this.json(res, 403, {
          ok: false,
          error: 'registry_forbidden: tenant registration requires the host console or a platform admin',
        });
      }
      const body = await this.readBody(req);
      if (typeof body?.name !== 'string') {
        return this.json(res, 400, { ok: false, error: 'name is a required string' });
      }
      try {
        const { tenant, user } = registry.registerUser({ name: body.name });
        const token = registry.issueToken(user.userId);
        return this.json(res, 201, { ok: true, data: { tenant, user, token } });
      } catch (err) {
        return sendError(err);
      }
    }
    if (relativePath === '/registry/login' && method === 'POST') {
      const body = await this.readBody(req);
      if (typeof body?.name !== 'string') {
        return this.json(res, 400, { ok: false, error: 'name is a required string' });
      }
      // 密码登录（product-onboarding.md §6）：(tenant, name) + password；失败一律 401
      // invalid_credentials 不区分原因（防枚举，评审 M4）+ 失败退避 + 按 IP 最小限速
      // （BLOCKER-2：免密面收窄后口令登录是唯一裸网络入口；完整限流/锁定随安全面）
      if (typeof body?.password === 'string' && body.password) {
        // 最小限速（评审 MAJOR-2 修复）：按 IP 窗口计数，**在飞也计数**（并发爆破
        // 不绕上限）；成功只撤本次在飞计数、**不清桶**（防「9 失败夹 1 成功」重置）。
        // 粒度如实分档：按 IP 不按账号——NAT/反代共享出口会连坐（60s 窗口自愈），
        // 按账号+IP 双计数/锁定随安全面（auth 为演练级，M12 注记）。
        const loginIp = req.socket?.remoteAddress || 'unknown';
        const now = Date.now();
        let slot = this.loginFailures.get(loginIp);
        if (!slot || now - slot.windowStart >= 60_000) {
          if (this.loginFailures.size > 1000) {
            // 防旋转 IP 撑爆内存：开新桶时顺手清过窗条目（审计价值在账本，不在本计数器）
            for (const [ip, s] of this.loginFailures) {
              if (now - s.windowStart >= 60_000) this.loginFailures.delete(ip);
            }
          }
          slot = { count: 0, windowStart: now };
          this.loginFailures.set(loginIp, slot);
        }
        if (slot.count >= 10) {
          return this.json(res, 429, { ok: false, error: 'rate_limited' });
        }
        slot.count += 1;
        const authed = await registry.authenticate({
          ...(typeof body?.tenant === 'string' && body.tenant ? { tenant: body.tenant } : {}),
          name: body.name,
          password: body.password,
        });
        if (!authed) {
          await new Promise((r) => setTimeout(r, 500)); // 简单退避；完整限流随安全面
          return this.json(res, 401, { ok: false, error: 'invalid_credentials' });
        }
        slot.count -= 1; // 成功只撤本次在飞计数，不清桶（窗口到期自愈）
        return this.json(res, 200, {
          ok: true,
          data: { user: authed, token: registry.issueToken(authed.userId, 30 * 24 * 3600 * 1000) },
        });
      }
      // 免密名登录（BLOCKER-2 收口，①信任模型）：**宿主面凭证前提** + 严格 loopback。
      // 反代部署下外部请求 remoteAddress 全是 127.0.0.1，loopback 启发式单独守不住
      // 免密签发（首注册平台 admin 可被冒名取 token）——host-face（console key / 无钥
      // 部署）是真闸，loopback 只是纵深。`remote === ''` 一律不认（fail-closed，防
      // unix socket/代理注入）。M12 远程一律 401 不变，不发「用户名存在」信号。
      const remote = req.socket?.remoteAddress ?? '';
      const isLoopback = remote === '127.0.0.1' || remote === '::1' || remote === '::ffff:127.0.0.1';
      const user = isLoopback && this.isHostFace(req) ? registry.getUserByName(body.name) : undefined;
      // E4 三闸①（登录拒）：disabled 账号即便免密名登录也拒（同 401 invalid_credentials，防枚举）
      if (!user || user.status === 'disabled' || registry.hasPassword(user.userId)) {
        await new Promise((r) => setTimeout(r, 500));
        return this.json(res, 401, { ok: false, error: 'invalid_credentials' });
      }
      return this.json(res, 200, {
        ok: true,
        data: { user, token: registry.issueToken(user.userId, 30 * 24 * 3600 * 1000) },
      });
    }

    // ── 租户身份层：以下端点要求 X-Registry-Token ──
    // （不复用 Authorization——那是宿主 apiKey 闸的凭证通道，两层各走各的头；
    //   protocols/http.ts checkAuth 用 Bearer <apiKey>，混用会撞车，2026-11-13 评审实证）
    // 凭证判定单源（§9.5）：身份吃闸门标注；此处仅读 token 原文供 logout 撤销票面值
    // （数据用途，非凭证判定）。
    const user = this.resolveRequestUser(req);
    if (user === 'host' || user === 'invalid') {
      return this.json(res, 401, {
        ok: false,
        error: 'unauthorized: X-Registry-Token required (POST /registry/register or /registry/login)',
      });
    }
    const auth = req.headers['x-registry-token'];
    const token = typeof auth === 'string' ? auth.trim() : '';

    if (relativePath === '/registry/me' && method === 'GET') {
      return this.json(res, 200, { ok: true, data: { user } });
    }
    if (relativePath === '/registry/logout' && method === 'POST') {
      registry.revokeToken(token);
      return this.json(res, 200, { ok: true, data: { revoked: true } });
    }
    // 账户自助：自改密码（⑤ WebUI 账户管理）。旧密码错 registry_invalid_credentials
    // → 401（与登录同语义）；强度不足 400。token 票面值仅作 keepToken 数据用途——
    // 撤其他会话保留当前（改完不掉线），非凭证判定（§9.5 同 logout 先例）。
    if (relativePath === '/registry/me/password' && method === 'POST') {
      const body = await this.readBody(req);
      if (typeof body?.currentPassword !== 'string' || typeof body?.newPassword !== 'string') {
        return this.json(res, 400, {
          ok: false,
          error: 'currentPassword and newPassword are required strings',
        });
      }
      try {
        const result = await registry.changeOwnPassword({
          userId: user.userId,
          currentPassword: body.currentPassword,
          newPassword: body.newPassword,
          keepToken: token || undefined,
        });
        return this.json(res, 200, { ok: true, data: result });
      } catch (err) {
        return sendError(err);
      }
    }

    // ── E3 用量看板 + 自助用量（arch/enterprise-platform.md §6-E3 判据 2）──
    // 看板数字来自 usage_records 聚合（可重建投影）；quota 状态走 registry.quotaStateFor 单源。
    {
      const periodRaw = new URL(req.url ?? '', 'http://x').searchParams.get('period');
      // 周期格式校验（M2）：只认 YYYY-MM，非法 400（不回显任意串）
      if (periodRaw !== null && !/^\d{4}-\d{2}$/.test(periodRaw)) {
        return this.json(res, 400, { ok: false, error: 'invalid period: expected YYYY-MM' });
      }
      const period = periodRaw ?? undefined;
      if (relativePath === '/usage/self' && method === 'GET') {
        return this.json(res, 200, {
          ok: true,
          data: this.gateway.usageSelf(user.userId, user.tenantId, period),
        });
      }
      if (relativePath === '/usage/summary' && method === 'GET') {
        const isTenantAdmin = user.isPlatformAdmin || user.role === 'admin';
        if (!isTenantAdmin) {
          return this.json(res, 403, {
            ok: false,
            error: 'registry_forbidden: usage summary is admin-only',
          });
        }
        const tenantFilter = user.isPlatformAdmin ? undefined : user.tenantId;
        return this.json(res, 200, {
          ok: true,
          data: this.gateway.usageDashboard(period, tenantFilter),
        });
      }
    }

    // ── E3 配额策略（平台/租户 admin）：per-subject 周期总额定义 + 绑定 ──
    {
      const isQuotaAdmin = user.isPlatformAdmin || user.role === 'admin';
      if (relativePath === '/registry/quota-policies' && method === 'GET') {
        if (!isQuotaAdmin) {
          return this.json(res, 403, { ok: false, error: 'registry_forbidden: quota is admin-only' });
        }
        const all = registry.listQuotaPolicies();
        // 租户 admin 只见本租户默认策略 + 本租户用户的覆盖策略（可管即可列，不泄漏跨租户）
        const visible = user.isPlatformAdmin
          ? all
          : all.filter(
              (p) =>
                (p.scope === 'tenant' && p.subjectId === user.tenantId) ||
                (p.scope === 'user' &&
                  (registry.getUser(p.subjectId as never)?.tenantId ?? null) === user.tenantId),
            );
        return this.json(res, 200, { ok: true, data: visible });
      }
      if (relativePath === '/registry/quota' && method === 'PUT') {
        if (!isQuotaAdmin) {
          return this.json(res, 403, { ok: false, error: 'registry_forbidden: quota is admin-only' });
        }
        const body = await this.readBody(req);
        if (
          (body?.scope !== 'tenant' && body?.scope !== 'user') ||
          typeof body?.subjectId !== 'string' ||
          typeof body?.name !== 'string' ||
          typeof body?.limits !== 'object' ||
          body?.limits === null
        ) {
          return this.json(res, 400, {
            ok: false,
            error: 'scope (tenant|user), subjectId, name and limits are required',
          });
        }
        // 租户 admin 只能配本租户/本租户用户（平台 admin 不限）
        if (!user.isPlatformAdmin) {
          if (body.scope === 'tenant' && body.subjectId !== user.tenantId) {
            return this.json(res, 403, { ok: false, error: 'registry_forbidden: cross-tenant quota' });
          }
          if (body.scope === 'user') {
            const target = registry.getUser(body.subjectId as never);
            if (!target || target.tenantId !== user.tenantId) {
              return this.json(res, 403, { ok: false, error: 'registry_forbidden: cross-tenant quota' });
            }
          }
        }
        try {
          const policy = registry.setQuotaPolicy({
            scope: body.scope,
            subjectId: body.subjectId,
            name: body.name,
            limits: body.limits,
            actorUserId: user.userId,
          });
          return this.json(res, 200, { ok: true, data: policy });
        } catch (err) {
          return sendError(err);
        }
      }
      if (relativePath === '/registry/quota' && method === 'DELETE') {
        if (!isQuotaAdmin) {
          return this.json(res, 403, { ok: false, error: 'registry_forbidden: quota is admin-only' });
        }
        const q = new URL(req.url ?? '', 'http://x').searchParams;
        const scope = q.get('scope');
        const subjectId = q.get('subjectId');
        if ((scope !== 'tenant' && scope !== 'user') || !subjectId) {
          return this.json(res, 400, { ok: false, error: 'scope (tenant|user) and subjectId required' });
        }
        // 租户 admin 只能删本租户/本租户用户（fail-closed，同 PUT）
        if (!user.isPlatformAdmin) {
          if (scope === 'tenant' && subjectId !== user.tenantId) {
            return this.json(res, 403, { ok: false, error: 'registry_forbidden: cross-tenant quota' });
          }
          if (scope === 'user') {
            const target = registry.getUser(subjectId as never);
            if (!target || target.tenantId !== user.tenantId) {
              return this.json(res, 403, { ok: false, error: 'registry_forbidden: cross-tenant quota' });
            }
          }
        }
        try {
          registry.deleteQuotaPolicy({ scope, subjectId, actorUserId: user.userId });
          return this.json(res, 200, { ok: true, data: { deleted: true } });
        } catch (err) {
          return sendError(err);
        }
      }
    }

    // ── 模型目录（E1，arch/enterprise-platform.md §6）：平台治理面 ──
    // 全端点平台 admin 闸（fork 2a：平台管供给）；租户/用户面序列化（toTenantOfferingView）
    // 随 E2 权益面板启用。providerRef/modelId 只出现在平台面响应（不变量 6 精神）。
    if (relativePath === '/registry/offerings' && method === 'GET') {
      if (!user.isPlatformAdmin) {
        return this.json(res, 403, {
          ok: false,
          error: 'registry_forbidden: platform admins manage the model catalog',
        });
      }
      return this.json(res, 200, { ok: true, data: registry.listModelOfferings() });
    }

    if (relativePath === '/registry/offerings' && method === 'POST') {
      if (!user.isPlatformAdmin) {
        return this.json(res, 403, {
          ok: false,
          error: 'registry_forbidden: platform admins manage the model catalog',
        });
      }
      const body = await this.readBody(req);
      if (
        typeof body?.displayName !== 'string' ||
        typeof body?.providerRef !== 'string' ||
        typeof body?.modelId !== 'string'
      ) {
        return this.json(res, 400, {
          ok: false,
          error: 'displayName, providerRef and modelId are required strings',
        });
      }
      if (
        body.contextWindow !== undefined &&
        !(typeof body.contextWindow === 'number' && Number.isInteger(body.contextWindow) && body.contextWindow > 0)
      ) {
        return this.json(res, 400, {
          ok: false,
          error: 'registry_invalid: contextWindow must be a positive integer',
        });
      }
      try {
        const offering = registry.createModelOffering({
          displayName: body.displayName,
          providerRef: body.providerRef,
          modelId: body.modelId,
          ...(typeof body.contextWindow === 'number' ? { contextWindow: body.contextWindow } : {}),
          ...(typeof body.reasoning === 'boolean' ? { reasoning: body.reasoning } : {}),
          ...(typeof body.enabled === 'boolean' ? { enabled: body.enabled } : {}),
          // M3（评审 M5）：管理审计 actor = 调用面已知操作者
          actorUserId: user.userId,
        });
        return this.json(res, 201, { ok: true, data: offering });
      } catch (err) {
        return sendError(err);
      }
    }

    if (relativePath.startsWith('/registry/offerings/') && method === 'PATCH') {
      if (!user.isPlatformAdmin) {
        return this.json(res, 403, {
          ok: false,
          error: 'registry_forbidden: platform admins manage the model catalog',
        });
      }
      const offeringId = relativePath.slice('/registry/offerings/'.length) as ModelOfferingId;
      const body = await this.readBody(req);
      const patch: {
        displayName?: string;
        providerRef?: string;
        modelId?: string;
        contextWindow?: number | null;
        reasoning?: boolean | null;
        enabled?: boolean;
      } = {};
      if (typeof body?.displayName === 'string') patch.displayName = body.displayName;
      if (typeof body?.providerRef === 'string') patch.providerRef = body.providerRef;
      if (typeof body?.modelId === 'string') patch.modelId = body.modelId;
      if (body?.contextWindow === null) {
        patch.contextWindow = null;
      } else if (typeof body?.contextWindow === 'number') {
        if (!Number.isInteger(body.contextWindow) || body.contextWindow <= 0) {
          return this.json(res, 400, {
            ok: false,
            error: 'registry_invalid: contextWindow must be a positive integer',
          });
        }
        patch.contextWindow = body.contextWindow;
      }
      if (body?.reasoning === null || typeof body?.reasoning === 'boolean') {
        patch.reasoning = body.reasoning as boolean | null;
      }
      if (typeof body?.enabled === 'boolean') patch.enabled = body.enabled;
      if (Object.keys(patch).length === 0) {
        return this.json(res, 400, {
          ok: false,
          error: 'registry_invalid_patch: nothing to change',
        });
      }
      try {
        const offering = registry.updateModelOffering({
          offeringId,
          patch,
          actorUserId: user.userId,
        });
        return this.json(res, 200, { ok: true, data: offering });
      } catch (err) {
        return sendError(err);
      }
    }

    // ── 权益（E2，arch/enterprise-platform.md §6）：租户集 ⊇ 账号集 ──
    // 闸（fork 2a 两级）：平台 admin 全量；租户 admin 管本租户集与本租户成员账号集。
    // 响应的目录视图一律 toTenantOfferingView（不变量 6：租户面无 providerRef/modelId）。
    const entitlementsManageable = (targetTenantId: string): boolean =>
      user.isPlatformAdmin || (user.role === 'admin' && user.tenantId === targetTenantId);

    if (relativePath.startsWith('/registry/entitlements/tenant/')) {
      const rest = relativePath.slice('/registry/entitlements/tenant/'.length);
      const [tenantId, offeringId] = rest.split('/');
      if (!tenantId) {
        return this.json(res, 400, { ok: false, error: 'registry_invalid: tenantId required' });
      }
      if (!entitlementsManageable(tenantId)) {
        return this.json(res, 403, {
          ok: false,
          error: 'registry_forbidden: platform or tenant admins manage entitlements',
        });
      }
      if (method === 'GET') {
        // n3：租户存在性校验（与 PUT/DELETE 的 hasTenant 拒对称）
        if (!registry.getTenant(tenantId as Parameters<typeof registry.getTenant>[0])) {
          return this.json(res, 404, {
            ok: false,
            error: `registry_tenant_not_found: ${tenantId}`,
          });
        }
        return this.json(res, 200, {
          ok: true,
          data: {
            entitlements: registry.listTenantEntitlements(tenantId),
            catalog: registry.listModelOfferings().map((o) => toTenantOfferingView(o)),
          },
        });
      }
      if (method === 'PUT') {
        const body = await this.readBody(req);
        if (typeof body?.offeringId !== 'string' || typeof body?.enabled !== 'boolean') {
          return this.json(res, 400, {
            ok: false,
            error: 'registry_invalid: offeringId (string) and enabled (boolean) are required',
          });
        }
        try {
          const entitlement = registry.setTenantEntitlement({
            tenantId,
            offeringId: body.offeringId,
            enabled: body.enabled,
            actorUserId: user.userId,
          });
          return this.json(res, 200, { ok: true, data: entitlement });
        } catch (err) {
          return sendError(err);
        }
      }
      if (method === 'DELETE') {
        if (!offeringId) {
          return this.json(res, 400, { ok: false, error: 'registry_invalid: offeringId required' });
        }
        try {
          registry.revokeTenantEntitlement({ tenantId, offeringId, actorUserId: user.userId });
          return this.json(res, 200, { ok: true, data: { revoked: true } });
        } catch (err) {
          return sendError(err);
        }
      }
      // n1：不支持的方法显式 405（对齐成员/agent 路由先例，不静默 fall-through 到 404）
      return this.json(res, 405, { ok: false, error: `method ${method} not allowed` });
    }

    if (relativePath.startsWith('/registry/entitlements/user/')) {
      const rest = relativePath.slice('/registry/entitlements/user/'.length);
      const [targetUserId, offeringId] = rest.split('/');
      if (!targetUserId) {
        return this.json(res, 400, { ok: false, error: 'registry_invalid: userId required' });
      }
      const targetUser = registry.getUser(targetUserId as UserId);
      // n2：用户存在性不作 oracle——不存在与非管辖统一 404（binding 路由先例）
      if (!targetUser || !entitlementsManageable(targetUser.tenantId)) {
        return this.json(res, 404, {
          ok: false,
          error: `registry_user_not_found: ${targetUserId}`,
        });
      }
      if (method === 'GET') {
        return this.json(res, 200, {
          ok: true,
          data: {
            entitlements: registry.listUserEntitlements(targetUserId),
            tenantEntitlements: registry.listTenantEntitlements(targetUser.tenantId),
            catalog: registry.listModelOfferings().map((o) => toTenantOfferingView(o)),
          },
        });
      }
      if (method === 'PUT') {
        const body = await this.readBody(req);
        if (typeof body?.offeringId !== 'string' || typeof body?.enabled !== 'boolean') {
          return this.json(res, 400, {
            ok: false,
            error: 'registry_invalid: offeringId (string) and enabled (boolean) are required',
          });
        }
        try {
          const entitlement = registry.setUserEntitlement({
            userId: targetUserId,
            offeringId: body.offeringId,
            enabled: body.enabled,
            actorUserId: user.userId,
          });
          return this.json(res, 200, { ok: true, data: entitlement });
        } catch (err) {
          return sendError(err);
        }
      }
      if (method === 'DELETE') {
        if (!offeringId) {
          return this.json(res, 400, { ok: false, error: 'registry_invalid: offeringId required' });
        }
        try {
          registry.revokeUserEntitlement({ userId: targetUserId, offeringId, actorUserId: user.userId });
          return this.json(res, 200, { ok: true, data: { revoked: true } });
        } catch (err) {
          return sendError(err);
        }
      }
      // n1：不支持的方法显式 405（对齐成员/agent 路由先例）
      return this.json(res, 405, { ok: false, error: `method ${method} not allowed` });
    }

    // ── 租户成员面（M1 管理面，fork 1b 轻量两级角色）：成员列表/加人/角色/移除/重置密码 ──
    if (relativePath === '/registry/tenants' && method === 'GET') {
      // 平台 admin 专属全量列表（规划 M1）；成员看本租户走 /registry/tenants/self
      if (!user.isPlatformAdmin) {
        return this.json(res, 403, {
          ok: false,
          error: 'registry_forbidden: platform admins list tenants',
        });
      }
      return this.json(res, 200, { ok: true, data: registry.listTenants() });
    }
    if (relativePath === '/registry/tenants/self' && method === 'GET') {
      const tenant = registry.getTenant(user.tenantId);
      if (!tenant) {
        // 用户所在租户行缺失属异常态（挂库损坏/迁移残缺）：fail-loud 而非静默 {tenant: null}
        return this.json(res, 404, {
          ok: false,
          error: `registry_tenant_not_found: ${user.tenantId}`,
        });
      }
      const members = registry.listUsersInTenant({
        tenantId: user.tenantId,
        viewerUserId: user.userId,
      });
      return this.json(res, 200, { ok: true, data: { tenant, members } });
    }
    if (relativePath === '/registry/tenants/self/users' && method === 'POST') {
      // 加人（createUserInTenant 路由接出）：仅租户 admin / 平台 admin
      const body = await this.readBody(req);
      if (typeof body?.name !== 'string') {
        return this.json(res, 400, { ok: false, error: 'name is a required string' });
      }
      if (body.role !== undefined && body.role !== 'admin' && body.role !== 'member') {
        return this.json(res, 400, { ok: false, error: `registry_invalid_role: ${String(body.role)}` });
      }
      try {
        registry.assertTenantAdmin(user.userId, user.tenantId);
        const created = await registry.createUserInTenant({
          tenantId: user.tenantId,
          name: body.name,
          ...(typeof body.password === 'string' && body.password ? { password: body.password } : {}),
          ...(body.role === 'admin' || body.role === 'member' ? { role: body.role } : {}),
          // M3（评审 M5）：管理审计 actor = 调用面已知操作者
          actorUserId: user.userId,
        });
        return this.json(res, 201, { ok: true, data: created });
      } catch (err) {
        return sendError(err);
      }
    }
    const memberMatch = /^\/registry\/tenants\/self\/users\/([^/]+)$/.exec(relativePath);
    if (memberMatch) {
      const targetUserId = memberMatch[1] as UserId;
      try {
        if (method === 'PATCH') {
          // 角色任命/降级 或 启用/停用（E4 三闸）：service 内护栏（最后 admin 不可降/停、
          // 平台 admin 归平台管）。单次只改一项（role / status 二选一，避免半吊子复合写）。
          const body = await this.readBody(req);
          const wantsRole = body?.role !== undefined;
          const wantsStatus = body?.status !== undefined;
          if (wantsRole === wantsStatus) {
            // 两项皆缺 = 无操作；两项皆给 = 复合写，均拒（单责任单请求）
            return this.json(res, 400, {
              ok: false,
              error: 'registry_invalid_patch: exactly one of role or status is required',
            });
          }
          if (wantsRole) {
            if (body.role !== 'admin' && body.role !== 'member') {
              return this.json(res, 400, {
                ok: false,
                error: `registry_invalid_role: ${String(body.role)}`,
              });
            }
            const updated = registry.setUserRole({
              userId: targetUserId,
              role: body.role,
              viewerUserId: user.userId,
            });
            return this.json(res, 200, { ok: true, data: updated });
          }
          if (body.status !== 'active' && body.status !== 'disabled') {
            return this.json(res, 400, {
              ok: false,
              error: `registry_invalid_status: ${String(body.status)}`,
            });
          }
          const updated = registry.setUserStatus({
            userId: targetUserId,
            status: body.status,
            viewerUserId: user.userId,
          });
          return this.json(res, 200, { ok: true, data: updated });
        }
        if (method === 'DELETE') {
          const removed = registry.removeUser({ userId: targetUserId, viewerUserId: user.userId });
          return this.json(res, 200, { ok: true, data: { removed } });
        }
        return this.json(res, 405, { ok: false, error: `method ${method} not allowed` });
      } catch (err) {
        return sendError(err);
      }
    }
    const memberPasswordMatch = /^\/registry\/tenants\/self\/users\/([^/]+)\/password$/.exec(relativePath);
    if (memberPasswordMatch && method === 'POST') {
      // admin 重置密码（MVP：无自助改密端点——那需要旧密码校验，随认证面升级）
      const targetUserId = memberPasswordMatch[1] as UserId;
      const body = await this.readBody(req);
      if (typeof body?.password !== 'string' || !body.password) {
        return this.json(res, 400, { ok: false, error: 'password is a required string' });
      }
      try {
        // 密码策略单源 = service 内 checkAdminPassword（registry_invalid_password: too short → 400）；
        // 路由不再做第二份长度检查（评审 m6：两套文案漂移）——resetUserPassword 撤销旧会话 + 带闸
        await registry.resetUserPassword({
          userId: targetUserId,
          password: body.password,
          viewerUserId: user.userId,
        });
        return this.json(res, 200, { ok: true, data: { updated: true } });
      } catch (err) {
        return sendError(err);
      }
    }

    if (relativePath === '/registry/agents' && method === 'GET') {
      return this.json(res, 200, {
        ok: true,
        data: registry.listAgents({ tenantId: user.tenantId, viewerUserId: user.userId }),
      });
    }
    if (relativePath === '/registry/agents' && method === 'POST') {
      const body = await this.readBody(req);
      if (typeof body?.name !== 'string') {
        return this.json(res, 400, { ok: false, error: 'name is a required string' });
      }
      try {
        const agent = registry.createAgent({
          tenantId: user.tenantId,
          ownerUserId: user.userId,
          name: body.name,
          ...(typeof body.definition === 'string' ? { definition: body.definition } : {}),
          ...(body.visibility === 'private' || body.visibility === 'tenant'
            ? { visibility: body.visibility }
            : {}),
          ...(typeof body.homeRef === 'string' ? { homeRef: body.homeRef } : {}),
        });
        // T2 运行时装配：物化 + 注册；定义不完整/非法时显式降级（数据面已建，PATCH/startup 重试）
        const attach = await this.attachWithDegrade(agent);
        return this.json(res, 201, {
          ok: true,
          data: {
            ...agent,
            runtimeAttached: attach.attached,
            ...(attach.error ? { runtimeAttachError: attach.error } : {}),
          },
        });
      } catch (err) {
        return sendError(err);
      }
    }
    if (relativePath.startsWith('/registry/agents/')) {
      const agentId = relativePath.slice('/registry/agents/'.length) as AgentId;
      if (!agentId) return this.json(res, 400, { ok: false, error: 'agent id is required' });
      try {
        if (method === 'PATCH') {
          const body = await this.readBody(req);
          const patch: {
            name?: string;
            definition?: string;
            visibility?: 'private' | 'tenant';
            homeRef?: string | null;
            ownerUserId?: UserId;
          } = {};
          if (typeof body.name === 'string') patch.name = body.name;
          if (typeof body.definition === 'string') patch.definition = body.definition;
          if (body.visibility === 'private' || body.visibility === 'tenant') patch.visibility = body.visibility;
          if (body.homeRef === null || typeof body.homeRef === 'string') patch.homeRef = body.homeRef;
          // owner 转移（M1）：service 内闸 = 平台 admin / 租户 admin；新 owner 同租户校验
          if (body.ownerUserId !== undefined) {
            if (typeof body.ownerUserId !== 'string' || !body.ownerUserId) {
              return this.json(res, 400, { ok: false, error: 'ownerUserId must be a non-empty string' });
            }
            patch.ownerUserId = body.ownerUserId as UserId;
          }
          const updated = registry.updateAgent({ agentId, viewerUserId: user.userId, patch });
          // 定义变更才重物化 + 重注册（评审 MIN-5：name/visibility/owner 更新不动运行时）
          if (patch.definition === undefined) {
            return this.json(res, 200, { ok: true, data: updated });
          }
          const attach = await this.attachWithDegrade(updated);
          return this.json(res, 200, {
            ok: true,
            data: {
              ...updated,
              runtimeAttached: attach.attached,
              ...(attach.error ? { runtimeAttachError: attach.error } : {}),
            },
          });
        }
        if (method === 'DELETE') {
          // fork 3a（MIN-8）：家当缺省保留（undo/取证优先）；purge=true 显式回收
          const url = new URL(req.url ?? '/', 'http://local');
          const purge = url.searchParams.get('purge') === 'true';
          // 管理闸前置（单源）：反物化是副作用，不得先动副作用再拒权
          const record = registry.assertAgentManageAuth({ agentId, viewerUserId: user.userId });
          // 物化纪律：先撤执法行（少可见方向）再删定义记录——级联 mounts 的反物化
          // 与 DELETE /registry/mounts/:id 同一序列；fail-loud，不吞（否则 include 行
          // 永久留在知识面 = MAJ-2 的越权可见）
          const mounts = registry
            .listMounts({ tenantId: record.tenantId })
            .filter((m) => (m.consumerType === 'agent' && m.consumerId === agentId) || m.agentRef === agentId);
          if (mounts.length > 0) {
            const client = await this.gateway.getKnowledgeClient();
            for (const mount of mounts) {
              if (mount.consumerType === 'agent') {
                await client.setAgentVisibility(mount.consumerId, 'unmount', mount.sourceId, {
                  tenantId: record.tenantId,
                });
              } else if (mount.consumerType === 'session') {
                // session 挂载经 agentRef === agentId 入选（见上 filter），锚必在——
                // 无锚（agent_ref 为空）的 session 行不归属本 agent，不在此处置
                await client.clearSessionVisibility(
                  mount.agentRef!,
                  mount.consumerId,
                  { targetType: 'source', targetId: mount.sourceId },
                  { tenantId: record.tenantId },
                  'include',
                );
              }
              // project 挂载（501 未实装）：无执法行可撤，随级联删记录即可
            }
          }
          const deleted = registry.deleteAgent({ agentId, viewerUserId: user.userId });
          if (deleted) {
            this.gateway.detachRegistryAgent(agentId as string);
          }
          let purged = false;
          if (deleted && purge) {
            purged = await this.gateway.purgeRegistryAgentHome(record);
            if (!purged) {
              // 显式降级：家当路径知识在桥侧；桥未接/未实现 purge 时不装成功
              return this.json(res, 200, {
                ok: true,
                data: {
                  deleted,
                  purged,
                  purgeError: 'runtime bridge has no purge capability; home kept',
                },
              });
            }
          }
          return this.json(res, 200, { ok: true, data: { deleted, ...(purge ? { purged } : {}) } });
        }
        return this.json(res, 405, { ok: false, error: `method ${method} not allowed` });
      } catch (err) {
        return sendError(err);
      }
    }

    if (relativePath === '/registry/bindings' && method === 'GET') {
      return this.json(res, 200, { ok: true, data: registry.listBindings({ tenantId: user.tenantId }) });
    }
    if (relativePath === '/registry/bindings' && method === 'POST') {
      const body = await this.readBody(req);
      if (typeof body?.platform !== 'string' || typeof body?.identity !== 'string' || typeof body?.agentId !== 'string') {
        return this.json(res, 400, {
          ok: false,
          error: 'platform, identity and agentId are required strings',
        });
      }
      // ownerUserId 与 sessionPolicy 同口径：在场但非法 = 400 明示，不静默落默认 owner
      if (body.ownerUserId !== undefined && (typeof body.ownerUserId !== 'string' || body.ownerUserId.length === 0)) {
        return this.json(res, 400, { ok: false, error: 'registry_invalid: ownerUserId must be a non-empty string' });
      }
      // sessionPolicy 与 PATCH 同校验：非法值 400 明示，不静默落 per-user
      if (
        body.sessionPolicy !== undefined &&
        body.sessionPolicy !== 'per-user' &&
        body.sessionPolicy !== 'per-chat' &&
        body.sessionPolicy !== 'per-message'
      ) {
        return this.json(res, 400, {
          ok: false,
          error: `registry_invalid_session_policy: ${String(body.sessionPolicy)}`,
        });
      }
      try {
        const binding = registry.createBinding({
          tenantId: user.tenantId,
          platform: body.platform,
          identity: body.identity,
          agentId: body.agentId as AgentId,
          viewerUserId: user.userId,
          ...(typeof body.ownerUserId === 'string' && body.ownerUserId.length > 0
            ? { ownerUserId: body.ownerUserId as UserId }
            : {}),
          ...(body.sessionPolicy === 'per-user' || body.sessionPolicy === 'per-chat' || body.sessionPolicy === 'per-message'
            ? { sessionPolicy: body.sessionPolicy }
            : {}),
        });
        return this.json(res, 201, { ok: true, data: binding });
      } catch (err) {
        return sendError(err);
      }
    }

    // ── 知识面（T3b，arch/multi-tenancy.md §6）：platform|tenant 两级所有权 + 租户内挂载 ──
    // 物化纪律：registry=定义面，knowledge.db=执法面；写路径同步物化，
    // 补偿方向永远朝「少可见」（物化失败撤记录；卸载先撤执法再删记录）。
    const ownerTenantOf = (scope: 'platform' | 'tenant'): string =>
      scope === 'platform' ? 'platform' : user.tenantId;

    if (relativePath === '/registry/knowledge-sources' && method === 'GET') {
      return this.json(res, 200, {
        ok: true,
        data: registry.listKnowledgeSources({
          viewerTenantId: user.tenantId,
          isPlatformAdmin: user.isPlatformAdmin,
        }),
      });
    }

    if (relativePath === '/registry/knowledge-sources' && method === 'POST') {
      const body = await this.readBody(req);
      if (typeof body?.name !== 'string' || typeof body?.location !== 'string') {
        return this.json(res, 400, { ok: false, error: 'name and location are required strings' });
      }
      const scope: 'platform' | 'tenant' = body.scope === 'platform' ? 'platform' : 'tenant';
      if (scope === 'platform' && !user.isPlatformAdmin) {
        return this.json(res, 403, {
          ok: false,
          error: 'registry_forbidden: platform sources are managed by platform admin',
        });
      }
      const allowedKinds = new Set<string>(KNOWLEDGE_SOURCE_KINDS);
      const kind = typeof body.kind === 'string' && body.kind ? body.kind : 'directory';
      // kind 白名单（评审 NIT-12）：与 agent 面同边界，未校验串不得进围栏判定
      if (!allowedKinds.has(kind)) {
        return this.json(res, 400, { ok: false, error: `invalid kind: ${kind}` });
      }
      // R5 location 租户围栏（arch/multi-tenancy.md §9.1-19；单源判定）：外部世界可引；
      // 运行时内部态禁入（本租户 workspace 例外）；平台 admin 豁免。realpath 防软链绕过。
      // 只裁决不抛异常（评审 MINOR-8）：forbidden → 403、location_invalid → 400，错误前缀带码。
      const fence = isKnowledgeLocationAllowed(
        { tenantId: user.tenantId, fenceExempt: user.isPlatformAdmin },
        kind as Parameters<typeof isKnowledgeLocationAllowed>[1],
        body.location,
      );
      if (!fence.allowed) {
        const forbidden = fence.code === 'location_forbidden';
        return this.json(res, forbidden ? 403 : 400, {
          ok: false,
          error: `${forbidden ? 'knowledge_location_forbidden' : 'location_invalid'}: ${fence.reason}`,
        });
      }
      const ownerTenant = ownerTenantOf(scope);
      const client = await this.gateway.getKnowledgeClient();
      let knowledgeId: string;
      try {
        const created = await client.createSource(
          {
            kind,
            // MAJOR-5：落库用裁决 canonical（判定与落库同一字符串，反判定后换向 TOCTOU）
            location: fence.canonical,
            // 缺省 = 本租户公共（§6）；body 可给 project/session 级（挂载库语义）
            scopeRef:
              body.scopeRef?.level === 'project' || body.scopeRef?.level === 'session'
                ? { level: body.scopeRef.level, key: String(body.scopeRef.key ?? '') }
                : { level: 'global', key: 'global' },
            displayName: body.name,
            ...(typeof body.description === 'string' ? { description: body.description } : {}),
          },
          {
            tenantId: ownerTenant,
            // R5/MAJOR-3a 豁免资格（受信链）：平台 admin 可豁免登记内部态源（运维口子）
            fenceExemptGranted: user.isPlatformAdmin === true,
          },
        );
        knowledgeId = String(created.id);
      } catch (err) {
        return sendError(err);
      }
      try {
        const source = registry.createKnowledgeSource({
          scope,
          ...(scope === 'tenant' ? { tenantId: user.tenantId } : {}),
          name: body.name,
          sourceId: knowledgeId,
          // M3（评审 M5）：管理审计 actor = 调用面已知操作者
          actorUserId: user.userId,
        });
        return this.json(res, 201, { ok: true, data: source });
      } catch (err) {
        // 补偿：定义面拒绝则撤执法行（不孤儿）。补偿失败必须大声（评审 MIN：孤儿源
        // scopeRef=global 会立即对本租户全可见——静默吞错=扩大泄漏面）
        try {
          await client.deleteSource(knowledgeId, { tenantId: ownerTenant });
        } catch (compErr) {
          console.error(
            `[WebApi] knowledge-source compensation failed for ${knowledgeId}: ${compErr instanceof Error ? compErr.message : String(compErr)}; orphan source remains visible — remove manually`,
          );
        }
        return sendError(err);
      }
    }

    if (relativePath.startsWith('/registry/knowledge-sources/') && method === 'DELETE') {
      const sourceId = relativePath.slice('/registry/knowledge-sources/'.length);
      try {
        const source = registry.assertKnowledgeSourceAccess({
          sourceId,
          viewerTenantId: user.tenantId,
          isPlatformAdmin: user.isPlatformAdmin,
        });
        const ownerTenant = ownerTenantOf(source.scope);
        const client = await this.gateway.getKnowledgeClient();
        // 先撤执法行（少可见方向），再删定义记录。执法已删视作达成（幂等重试——
        // 评审 MIN：上次执法删成功而定义删失败时，重试不得永久卡在 source_not_found）
        try {
          await client.deleteSource(sourceId, { tenantId: ownerTenant });
        } catch (err) {
          const message = err instanceof Error ? err.message : String(err);
          if (!/source_not_found|not found/i.test(message)) throw err;
        }
        const deleted = registry.deleteKnowledgeSource({
          sourceId,
          viewerTenantId: user.tenantId,
          isPlatformAdmin: user.isPlatformAdmin,
          // M3（评审 M5）：管理审计 actor = 调用面已知操作者
          actorUserId: user.userId,
        });
        return this.json(res, 200, { ok: true, data: { deleted } });
      } catch (err) {
        return sendError(err);
      }
    }

    if (relativePath === '/registry/mounts' && method === 'GET') {
      const url = new URL(req.url ?? '/', 'http://local');
      const consumerType = url.searchParams.get('consumerType');
      const consumerId = url.searchParams.get('consumerId');
      const sourceId = url.searchParams.get('sourceId');
      return this.json(res, 200, {
        ok: true,
        data: registry.listMounts({
          tenantId: user.tenantId,
          ...(consumerType === 'agent' || consumerType === 'project' || consumerType === 'session'
            ? { consumerType }
            : {}),
          ...(consumerId ? { consumerId } : {}),
          ...(sourceId ? { sourceId } : {}),
        }),
      });
    }

    if (relativePath === '/registry/mounts' && method === 'POST') {
      const body = await this.readBody(req);
      const consumerType = body?.consumerType;
      if (consumerType !== 'agent' && consumerType !== 'session' && consumerType !== 'project') {
        return this.json(res, 400, { ok: false, error: 'consumerType must be agent|session|project' });
      }
      if (consumerType === 'project') {
        // fail-loud（NIT-3 教训）：项目挂载的检索物化在知识面项目模型（scopeRef 1:1）下
        // 无诚实落点——记录面随项目模型演进后开放，不做假成功
        return this.json(res, 501, {
          ok: false,
          error: 'not_implemented: project mounts materialization lands with the project model (arch/multi-tenancy.md §10.3)',
        });
      }
      if (typeof body?.consumerId !== 'string' || typeof body?.sourceId !== 'string') {
        return this.json(res, 400, { ok: false, error: 'consumerId and sourceId are required strings' });
      }
      if (consumerType === 'session' && typeof body?.agentId !== 'string') {
        return this.json(res, 400, {
          ok: false,
          error: 'agentId is required for session mounts (materialization target)',
        });
      }
      try {
        const mount = registry.createMount({
          tenantId: user.tenantId,
          consumerType,
          consumerId: body.consumerId,
          sourceType: body.sourceType === 'project' ? 'project' : 'knowledge',
          sourceId: body.sourceId,
          // session 挂载的反物化锚（评审 MAJ-1：body.agentId 校验了却漏传 → 恒 400）
          ...(consumerType === 'session' ? { agentRef: String(body.agentId) } : {}),
          // M3（评审 M5）：管理审计 actor = 调用面已知操作者
          actorUserId: user.userId,
        });
        try {
          const client = await this.gateway.getKnowledgeClient();
          if (consumerType === 'agent') {
            await client.setAgentVisibility(mount.consumerId, 'mount', mount.sourceId, {
              tenantId: user.tenantId,
            });
          } else {
            await client.setSessionVisibility(
              body.agentId as string,
              {
                sessionId: mount.consumerId,
                targetType: 'source',
                targetId: mount.sourceId,
                op: 'include',
              },
              { tenantId: user.tenantId },
            );
          }
        } catch (err) {
          // 补偿：物化失败撤定义记录（不留下无执法的挂载承诺）
          registry.deleteMount({
            mountId: mount.mountId,
            tenantId: user.tenantId,
            actorUserId: user.userId,
          });
          return sendError(err);
        }
        return this.json(res, 201, { ok: true, data: mount });
      } catch (err) {
        return sendError(err);
      }
    }

    if (relativePath.startsWith('/registry/mounts/') && method === 'DELETE') {
      const mountId = relativePath.slice('/registry/mounts/'.length) as import('@octopi-agent/engine/harness/governance/registry/types.js').MountId;
      try {
        const mount = registry.getMount(mountId);
        if (!mount || mount.tenantId !== user.tenantId) {
          return this.json(res, 404, { ok: false, error: 'registry_mount_not_found' });
        }
        // 先撤执法（少可见方向）再删定义记录
        const client = await this.gateway.getKnowledgeClient();
        if (mount.consumerType === 'agent') {
          await client.setAgentVisibility(mount.consumerId, 'unmount', mount.sourceId, {
            tenantId: user.tenantId,
          });
        } else if (mount.consumerType === 'session') {
          if (!mount.agentRef) {
            // fail-loud（评审 MAJ-2）：无反物化锚就删定义会把 include 行永久留在知识面——
            // 宁可挡住删除，不制造不可撤的越权可见
            return this.json(res, 409, {
              ok: false,
              error: 'registry_mount_agent_ref_missing: cannot reverse materialization; fix the mount row first',
            });
          }
          await client.clearSessionVisibility(
            mount.agentRef,
            mount.consumerId,
            { targetType: 'source', targetId: mount.sourceId },
            { tenantId: user.tenantId },
            'include',
          );
        }
        const deleted = registry.deleteMount({ mountId, tenantId: user.tenantId, actorUserId: user.userId });
        return this.json(res, 200, { ok: true, data: { deleted } });
      } catch (err) {
        return sendError(err);
      }
    }

    // ── 渠道绑定面（arch/multi-tenancy.md §9 + service-topology-p2 §2.3 ②）：
    // bindings 表 = 渠道路由真相源；(tenantId, platform, identity) → agentId + 会话策略 ──
    const bindingMatch = /^\/registry\/bindings\/([^/]+)$/.exec(relativePath);
    if (bindingMatch) {
      const bindingId = bindingMatch[1] as BindingId;
      try {
        if (method === 'GET') {
          const binding = registry.getBinding(bindingId);
          if (!binding || (binding.tenantId !== user.tenantId && !user.isPlatformAdmin)) {
            return this.json(res, 404, { ok: false, error: 'registry_binding_not_found' });
          }
          return this.json(res, 200, { ok: true, data: binding });
        }
        if (method === 'PATCH') {
          const body = await this.readBody(req);
          const patch: { agentId?: AgentId; sessionPolicy?: SessionPolicy; ownerUserId?: UserId } = {};
          if (typeof body?.agentId === 'string') patch.agentId = body.agentId as AgentId;
          // ownerUserId 在场但非法 = 400 明示（与 POST/sessionPolicy 同口径），不静默忽略
          if (body?.ownerUserId !== undefined && (typeof body.ownerUserId !== 'string' || body.ownerUserId.length === 0)) {
            return this.json(res, 400, { ok: false, error: 'registry_invalid: ownerUserId must be a non-empty string' });
          }
          if (typeof body?.ownerUserId === 'string' && body.ownerUserId.length > 0) patch.ownerUserId = body.ownerUserId as UserId;
          if (body?.sessionPolicy !== undefined) {
            if (
              body.sessionPolicy !== 'per-user' &&
              body.sessionPolicy !== 'per-chat' &&
              body.sessionPolicy !== 'per-message'
            ) {
              return this.json(res, 400, {
                ok: false,
                error: `registry_invalid_session_policy: ${String(body.sessionPolicy)}`,
              });
            }
            patch.sessionPolicy = body.sessionPolicy;
          }
          if (patch.agentId === undefined && patch.sessionPolicy === undefined && patch.ownerUserId === undefined) {
            return this.json(res, 400, {
              ok: false,
              error: 'nothing to patch: provide agentId, sessionPolicy and/or ownerUserId',
            });
          }
          // MIN-7：平台 admin 可跨租户管（对齐知识面口径）；binding 归属域用行内域
          const existing = registry.getBinding(bindingId);
          if (!existing || (existing.tenantId !== user.tenantId && !user.isPlatformAdmin)) {
            return this.json(res, 404, { ok: false, error: 'registry_binding_not_found' });
          }
          const updated = registry.updateBinding({
            bindingId,
            tenantId: existing.tenantId,
            viewerUserId: user.userId,
            patch,
          });
          return this.json(res, 200, { ok: true, data: updated });
        }
        if (method === 'DELETE') {
          const existing = registry.getBinding(bindingId);
          if (!existing || (existing.tenantId !== user.tenantId && !user.isPlatformAdmin)) {
            return this.json(res, 404, { ok: false, error: 'registry_binding_not_found' });
          }
          const deleted = registry.deleteBinding({
            bindingId,
            tenantId: existing.tenantId,
            viewerUserId: user.userId,
          });
          return this.json(res, 200, { ok: true, data: { deleted } });
        }
      } catch (err) {
        return sendError(err);
      }
    }

    return this.json(res, 404, { ok: false, error: `registry route not found: ${relativePath}` });
  }

  /**
   * registry agent 运行时挂载（显式降级：失败不吞，如实返回状态与原因供响应面携带）。
   *
   * @param agent - registry agent 记录
   * @returns 是否挂上；失败时附原因（响应面 `runtimeAttachError`）
   */
  private async attachWithDegrade(
    agent: import('@octopi-agent/engine/harness/governance/registry/types.js').AgentRecord,
  ): Promise<{ attached: boolean; error?: string }> {
    try {
      return { attached: await this.gateway.attachRegistryAgent(agent) };
    } catch (err) {
      const message = err instanceof Error ? err.message : String(err);
      console.warn(
        `[WebApi] registry agent ${String(agent.agentId)} runtime attach failed: ${message}`,
      );
      return { attached: false, error: message };
    }
  }

  private json(res: ServerResponse, status: number, payload: unknown): boolean {
    let body = payload;
    // 错误载荷单点补诊断 ID + 落日志（OP-WEB-6）：服务端发号 → 日志与错误卡
    // 同 ID 可对账。渲染层只提取展示，不再自行发号。
    if (
      status >= 400 &&
      payload !== null &&
      typeof payload === 'object' &&
      (payload as { ok?: unknown }).ok === false
    ) {
      const p = payload as { ok: false; error?: string; diagnosticId?: string };
      const diagnosticId = p.diagnosticId ?? makeDiagnosticId();
      body = { ...p, diagnosticId };
      const method = res.req?.method ?? '?';
      // 只打 path（query 可能含敏感参数）；错误文本截断（与 adapter.ts 同口径）
      const path = (res.req?.url ?? '?').split('?')[0];
      const errorText = (p.error ?? '(no error text)').slice(0, 200);
      console.error(`[WebAPI] ${method} ${path} -> ${status} diag=${diagnosticId} ${errorText}`);
    }
    res.writeHead(status, {
      'Content-Type': 'application/json',
      'Cache-Control': 'no-store',
    });
    res.end(JSON.stringify(body));
    return true;
  }
}
