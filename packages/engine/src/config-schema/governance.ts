/**
 * security / session / sessionAcl / toolIsolation — Governance & Session 域段
 *
 * @module
 */
import { z } from 'zod';
import { ConfigPathSchema, SessionRightsSchema } from './shared.js';
import { validateDenyPattern } from '../harness/shared/paths/glob.js';

export const SecurityConfigSchema = z.object({
  enforce: z.enum(['block', 'audit']).optional().meta({ default: "block" }),
  injectionSensitivity: z.enum(['low', 'medium', 'high']).optional().meta({ default: "medium" }),
  allowedPaths: z.array(z.string()).optional().meta({ default: [] }),
  /**
   * Tool/engine egress network guard (http_request, Knowledge default).
   * Default rejects private/loopback/link-local/metadata (SSRF).
   */
  network: z
    .object({
      /** Explicitly allow private/loopback targets (lab / intranet). */
      allowPrivateNetwork: z.boolean().optional().meta({ default: false }),
    })
    .optional(),
});

/**
 * `credentials` — named credential vault policy (SEC-3c).
 *
 * Default: non-empty `credential_bindings` are enforced; empty bindings resolve freely.
 * `requireBindings: true` (or untrusted effect mode) rejects unbound credentials.
 */
export const CredentialsConfigSchema = z.object({
  requireBindings: z.boolean().optional().meta({ default: false }),
});

/**
 * `session` — 会话运行时语义
 *
 * 显式对象（非 passthrough）：本段的全部合法键即下面两个。此前的 `.passthrough()`
 * 让任意子键（含 typo）静默通过，只能靠 unwired-keys 表事后兜底；收紧后未知子键
 * 由 `detectUnknownConfigKeys` 按 typo 告警（写路径拒绝），与其余显式段的语义一致。
 */
export const SessionConfigSchema = z.object({
  dmScope: z.enum(['main', 'per-peer', 'per-channel-peer', 'per-conversation']).optional().meta({ default: 'main' }),
  /** 上下文租约（毫秒）。显式配置才生效；缺省不截断 LLM 窗口 */
  idleExpiryMs: z.number().int().positive().optional(),
});

/**
 * 多租户渠道锚定策略（arch/multi-tenancy.md §9）。
 * 未绑定流量（无 bindings 行且无 legacy channelBindings 命中）的兜底。
 */
export const TenancyConfigSchema = z.object({
  /** `fallback`（默认，存量首 agent 兜底）| `reject`（拒收，日志明示不静默） */
  unboundChannelPolicy: z.enum(['fallback', 'reject']).optional().meta({ default: "fallback" }),
});

/**
 * `toolIsolation` — 工具效应面策略
 *
 * - `none`（默认）：多 Session 共享 agent.workspace
 * - `session-subdir`：cwd = join(agent.workspace | RunConfig.cwd, sessionId)
 * - `session-lock`：共享路径；并发安全依赖 Runner 的 sessionId 锁（不路径隔离）
 */
/**
 * `effectPolicy` — ToolEffectPolicy 运行模式（P3）
 *
 * 命名预设展开正交旋钮；agents[].effectPolicy 逐键兜底顶层（agent 写了的键赢、没写的键跟顶层）。
 * 注意：与 `agents[].tools`（工具 allow/deny）无关。
 * **省略 `mode` = engine 缺省 workspace（secure-by-default）**；
 * 评估/本机全能力请在配置里显式 `"mode": "host"`（example 即如此；init 缺省 project）。
 */
export const EffectPolicyConfigSchema = z.object({
  mode: z.enum(['workspace', 'project', 'host', 'untrusted']).optional().meta({ default: "workspace" }),
  /**
   * untrusted 无 L4 process jail 时：refuse（缺省）拒绝运行；
   * degrade 降 effectiveMode + toolSurface=reduced + securityDegraded。
   */
  untrustedAdmission: z.enum(['refuse', 'degrade']).optional().meta({ default: "refuse" }),
  /** 额外事务 root（绝对路径或 ~ 形态）；并入 allowRoots */
  transactionRoots: z.array(ConfigPathSchema).optional().meta({ default: [] }),
  pathContainment: z.enum(['strict', 'soft', 'none']).optional(),
  /**
   * 拒绝最终组件为符号链接的文件读写（读写都拒，非跟随）。
   * 缺省 false；`mode: 'untrusted'` 强制 true 且不可关闭。
   */
  refuseFinalSymlink: z.boolean().optional(),
  /**
   * 拒绝匹配这些 glob 的路径（相对允许根匹配，同时匹配文件名）。
   * 默认空 = 不拒绝任何路径；声明即拒绝，任何 pathContainment 级别都生效。
   *
   * 只收「能真正匹配」的形状：以 `/` 开头/结尾、含 `.`/`..` 段、空串一律在配置
   * 加载期报错——一条永不命中的安全配置比没有配置更危险。
   */
  pathDenylist: z
    .array(z.string())
    .optional()
    .meta({ default: [] })
    .superRefine((patterns, ctx) => {
      patterns?.forEach((pattern, index) => {
        try {
          validateDenyPattern(pattern);
        } catch (error) {
          ctx.addIssue({
            code: z.ZodIssueCode.custom,
            path: [index],
            message: error instanceof Error ? error.message : String(error),
          });
        }
      });
    }),
  shellEscape: z.enum(['deny', 'confirm', 'allow']).optional(),
  processLimits: z.boolean().optional().meta({ default: true }),
  commit: z.enum(['auto', 'manual']).optional().meta({ default: "auto" }),
  /** commit=manual 时，会话关闭/删除：commit=保留效应，discard=逆放 */
  onClose: z.enum(['commit', 'discard']).optional(),
  effects: z.enum(['engine', 'host-gate']).optional().meta({ default: "engine" }),
  toolIsolation: z.enum(['none', 'session-subdir', 'session-lock']).optional(),
  /** undo 配额；缺省不限 */
  undoLimit: z
    .object({
      /** 0 = 不限 */
      maxEntries: z.number().int().nonnegative().optional(),
      /** 0 = 不限 */
      maxBlobBytes: z.number().int().nonnegative().optional(),
    })
    .optional(),
  /** shell 记账深度 */
  shellJournal: z.enum(['snapshot', 'off']).optional().meta({ default: "snapshot" }),
  shellJournalLimit: z
    .object({
      /** 0 = 不限 */
      maxFiles: z.number().int().nonnegative().optional(),
      /** 0 = 不限 */
      maxBytes: z.number().int().nonnegative().optional(),
      /** 0 = 不限 */
      maxFileSize: z.number().int().nonnegative().optional(),
    })
    .optional(),
  /**
   * 进程牢笼意图（ops P0）：auto（缺省，按模式派生，缺笼如实降级 + 告警）|
   * require（拿不到即拒）| none（显式无笼，需 privilegedAck）。
   */
  jail: z.enum(['auto', 'require', 'none']).optional().meta({ default: "auto" }),
  /** jail 意图落空时：refuse 拒绝执行 | degrade（缺省）记 securityDegraded + 告警 */
  onJailUnavailable: z.enum(['refuse', 'degrade']).optional().meta({ default: "degrade" }),
  /** `jail: "none"` 时必填的显式表态（授权 ≠ 降级；§8.1） */
  privilegedAck: z.string().min(1).optional(),
  /** 提权策略（ops P3/P4）：`allowlist` 按 cmd+args 全等放行；`full` 全量档（§4.1 严格前提） */
  escalation: z
    .object({
      policy: z.enum(['none', 'allowlist', 'full']).optional().meta({ default: 'none' }),
      via: z.enum(['sudo', 'direct']).optional().meta({ default: 'sudo' }),
      allow: z
        .array(
          // strict：未知子键拒绝启动（`confrim` 拼错 = 确认闸静默消失，§6.1 教训）
          z
            .object({
              id: z.string().min(1).optional(),
              cmd: z.string().min(1),
              args: z.array(z.string()).optional(),
              confirm: z.boolean().optional(),
              cwd: z.string().min(1).optional(),
            })
            .strict(),
        )
        .optional()
        .meta({ default: [] }),
    })
    .strict()
    .optional(),
  /**
   * 危险命令减速带（§6：只拦事故不拦攻击）。命中保守分类表的 argv：
   * `confirm`（缺省）走 HitlDecision 确认 | `deny` 直接拒绝 | `off` 关闭分类。
   * `timeoutMs` 确认超时（超时一律 deny，outcome 不可配）；缺省 120000。
   */
  dangerousCommands: z
    .object({
      policy: z.enum(['confirm', 'deny', 'off']).optional().meta({ default: 'confirm' }),
      timeoutMs: z.number().int().positive().optional().meta({ default: 120000 }),
    })
    .strict()
    .optional(),
  /** ops 审计账本开关（安全字段：重启生效 + 宿主署名）；缺省 `on` */
  opsAudit: z.enum(['on', 'off']).optional().meta({ default: "on" }),
  /** ops 审计账本路径（缺省 `<OCTOPI_HOME>/audit/ops.<agentId>.jsonl`） */
  opsAuditPath: z.string().min(1).optional(),
  /**
   * 审计外送收口路径（P5 原则 8 唯一不可抵赖档）；缺省不外送。
   * 必须放在 agent 可写面之外（放 `~/.octopi` 内等于没外送）。
   */
  opsAuditExportPath: z.string().min(1).optional(),
}).superRefine((v, ctx) => {
  // 配置矛盾 fail-closed（§4.1）：拒绝启动，不做静默取舍
  if (v.jail === 'none') {
    if (!v.privilegedAck?.trim()) {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        path: ['privilegedAck'],
        message: 'jail=none requires privilegedAck (explicit unjailed choice)',
      });
    }
    if (v.mode === 'untrusted') {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        path: ['jail'],
        message: 'jail=none cannot combine with mode=untrusted (untrusted promises a jail)',
      });
    }
  }
  if (v.jail === 'none' && v.onJailUnavailable === 'refuse') {
    ctx.addIssue({
      code: z.ZodIssueCode.custom,
      path: ['onJailUnavailable'],
      message: 'onJailUnavailable=refuse has no meaning under jail=none (remove it, or use jail=auto/require)',
    });
  }
  // 注：effectPolicy.network 目前不在配置 schema（library-only）；jail=none 下
  // network=deny/allowlist 的拒绝在 resolveEffectiveEffectPolicy 守卫
  if (
    (v.jail === 'require' || v.onJailUnavailable === 'refuse') &&
    v.untrustedAdmission === 'degrade'
  ) {
    ctx.addIssue({
      code: z.ZodIssueCode.custom,
      path: ['jail'],
      message:
        'jail=require/onJailUnavailable=refuse contradicts untrustedAdmission=degrade (same condition, opposite outcomes)',
    });
  }
  // ops P3：提权规则纯形状矛盾（TOCTOU/启动探测在 resolve 与 daemon 层）
  if (v.escalation && v.escalation.policy !== undefined && v.escalation.policy !== 'none' && v.mode === 'untrusted') {
    ctx.addIssue({
      code: z.ZodIssueCode.custom,
      path: ['escalation', 'policy'],
      message: 'escalation cannot combine with mode=untrusted (untrusted promises a jail)',
    });
  }
  if (v.escalation?.policy === 'full') {
    // §4.1 全量档：矛盾 fail-closed（v1 矛盾规则收缩到 full 档；allowlist 档不矛盾）
    if (v.mode !== 'host') {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        path: ['escalation', 'policy'],
        message: 'escalation.policy=full requires mode=host (explicitly designated machine)',
      });
    }
    if (v.jail !== 'none') {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        path: ['escalation', 'policy'],
        message: 'escalation.policy=full requires jail=none (whole-shell freedom contradicts a jailed shell)',
      });
    }
    if (!v.privilegedAck?.trim()) {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        path: ['privilegedAck'],
        message: 'escalation.policy=full requires privilegedAck (explicit privileged declaration)',
      });
    }
    if ((v.escalation.allow ?? []).length > 0) {
      // 死键 fail-loud：full 档没有 allowlist 面（§6.1 教训：静默忽略 = 误导配置读者）
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        path: ['escalation', 'allow'],
        message: 'escalation.policy=full takes no escalation.allow rules (remove them, or use policy=allowlist)',
      });
    }
  }
  if (v.escalation?.policy === 'allowlist') {
    const rules = v.escalation.allow ?? [];
    if (rules.length === 0) {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        path: ['escalation', 'allow'],
        message: 'escalation.policy=allowlist requires non-empty escalation.allow rules',
      });
    }
    const seen = new Set<string>();
    for (const [i, rule] of rules.entries()) {
      const absolute = rule.cmd.startsWith('/') || /^[a-zA-Z]:[\\/]/.test(rule.cmd);
      if (!absolute) {
        ctx.addIssue({
          code: z.ZodIssueCode.custom,
          path: ['escalation', 'allow', i, 'cmd'],
          message: 'escalation rule cmd must be an absolute path (PATH resolution = replaceable binary)',
        });
      }
      // 重复 (cmd,args)：后写的 confirm:true 会被先命中者静默忽略 → 查重拒绝
      const dupKey = JSON.stringify([rule.cmd, rule.args ?? []]);
      if (seen.has(dupKey)) {
        ctx.addIssue({
          code: z.ZodIssueCode.custom,
          path: ['escalation', 'allow', i],
          message: 'duplicate escalation rule (cmd,args) — the first match wins silently',
        });
      }
      seen.add(dupKey);
    }
  }
});

export const ToolIsolationConfigSchema = z.enum(['none', 'session-subdir', 'session-lock']);

/**
 * `fileSend` — send_file 外发限额
 *
 * - `maxBytes`：单文件上限（字节）；缺省 **2GB**
 * - `maxReleasesPerSession`：每会话 release 次数上限；缺省 / `0` = **不限**
 */
export const FileSendConfigSchema = z.object({
  maxBytes: z.number().int().positive().optional().meta({ default: 2147483648 }),
  maxReleasesPerSession: z.number().int().nonnegative().optional().meta({ default: 0 }),
});

const ToolRightsShape = z.object({
  /** allowlist；缺省 = 名字不限（仍受 deny 约束）。`'*'` = 全放行 */
  allow: z.array(z.string().min(1)).optional(),
  /** 工具名黑名单；`'*'` = 全拒绝 */
  deny: z.array(z.string().min(1)).optional(),
  /** 能力标签黑名单（D5-a） */
  denyCapabilities: z.array(z.string().min(1)).optional(),
});

/**
 * Role defaults/max rights. `toolRights` is always present after parse
 * (omitted config → unrestricted empty bag) so TS `EffectiveSessionRights`
 * matches without casts.
 */
const SessionEffectiveRightsSchema = z.object({
  canRun: z.boolean(),
  readScope: z.enum(['full', 'from_grant', 'summary_tail', 'none']),
  writeMemory: z.boolean(),
  canManageTasks: z.boolean(),
  canHandoff: z.boolean(),
  toolRights: ToolRightsShape.default({ deny: [], denyCapabilities: [] }),
});

/**
 * `sessionAcl` — 角色目录与切换缺省
 *
 * 出厂五角色内置；配置可覆盖同 id 或新增业务角色。
 * `allowAgentInitiatedHandoff` 缺省 false（I3）。
 */
export const SessionAclConfigSchema = z.object({
  roles: z
    .array(
      z.object({
        id: z.string().min(1),
        description: z.string().optional(),
        defaults: SessionEffectiveRightsSchema,
        max: SessionEffectiveRightsSchema.optional(),
      }),
    )
    .optional(),
  switchDefaults: z
    .object({
      preferredOnly: z.boolean().optional().meta({ default: true }),
      consultGrantRole: z.string().min(1).optional().meta({ default: 'specialist' }),
      requireExplicitHandoff: z.boolean().optional().meta({ default: true }),
    })
    .optional(),
  allowAgentInitiatedHandoff: z.boolean().optional().meta({ default: false }),
});

export { SessionRightsSchema };
