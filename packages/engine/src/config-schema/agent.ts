/**
 * agents / plugins / channels — Extension & Agent 段（→ @octopi-agent/engine）
 *
 * @module
 */
import { z } from 'zod';
import {
  ConfigPathSchema,
  InlinePersonaSchema,
  ModelConfigSchema,
  NetworkHostSchema,
  SessionRightsSchema,
  ToolPolicySchema,
} from './shared.js';
import { EffectPolicyConfigSchema } from './governance.js';
import { GOV } from './gov.js';
import {
  channelInstanceNameError,
  PLUGIN_HOOK_NAMES,
} from '../harness/extension/plugin-ecosystem/plugins/manifest.js';

export const AgentConfigSchema = z.object({
  id: z.string({ error: 'Agent must have an id' }).min(1, 'Agent id cannot be empty'),
  /**
   * agent 文件态 home（persona / skills / agent.db 基线）。与 `workspace` 同规：
   * 绝对路径或 `~` 形态——相对路径加载即拒，杜绝隐式 resolve 到进程 cwd。
   */
  home: ConfigPathSchema.optional(),
  /** 工具基路径：绝对路径或 ~ 形态（相对路径加载即拒，杜绝隐式 resolve 到进程 cwd） */
  workspace: ConfigPathSchema.optional(),
  /** ToolEffectPolicy 运行模式（P3）；与 tools allow/deny 无关 */
  effectPolicy: EffectPolicyConfigSchema.optional(),
  /** 文件式 persona 目录，或内联 systemPrompt。legacy string 形态等价 home（同路径契约） */
  persona: z.union([ConfigPathSchema, InlinePersonaSchema]).optional().meta({ gov: GOV.asset }),
  model: z.union([z.string().min(1), ModelConfigSchema]).meta({ gov: GOV.asset }),
  tools: ToolPolicySchema.optional().meta({ gov: GOV.asset }),
  /** Skill 目录（缺省 `home/skills`）：与 `workspace`/`home` 同规（绝对或 `~` 形态，拒相对） */
  skillDirectory: ConfigPathSchema.optional(),
  /** Skill 启用清单（按 skill id = SKILL.md 目录名）：只启用列出的 Skill；缺省 = 目录内全部；`[]` = 全部关闭（未命中的 id 在 discover 时告警） */
  skills: z.array(z.string()).optional().meta({ gov: GOV.asset }),
  /**
   * 技能审查策略（skill-creator；缺省 human）：
   * - `human`：一切提交须人工批准
   * - `llm-gated`：LLM 审查通过且无 scripts/、无 allowed-tools 扩张 → 自动批；否则强制人工
   * - `auto`：跳过审查直接登记启用（仅开发用；审计留痕）
   */
  skillReviewPolicy: z.enum(['human', 'llm-gated', 'auto']).optional(),
  /**
   * 技能审查委托目标（reviewer agent id，skill-creator P4）：llm-gated 的审查
   * 由该 agent 的模型 + review-checklist 技能驱动（独立审查者，消除被审 agent 自审）。
   * 缺省 = 无委托 → llm-gated 退化 human（fail-closed）。
   */
  skillReviewAgent: z.string().min(1).optional(),
  channelBindings: z.record(z.string(), z.string()).optional(),
  /** Session ACL 天花板（E6 L1）；与角色 max / 绑定取交集 */
  maxSessionRights: SessionRightsSchema.optional(),
  /** Knowledge 召回（覆盖全局 knowledge.recall） */
  knowledge: z
    .object({
      recall: z.enum(['off', 'hint', 'hybrid', 'inject']).optional(),
      /** RAG 后置判断（覆盖全局）：auto = 配置了 models.decision 即把关；off = 显式关闭 */
      ragJudge: z.enum(['auto', 'off']).optional(),
    })
    .optional(),
  /**
   * 特质标签（`arch/delegation.md` §9.2）。
   *
   * 供父 agent 按特质发现委派目标（`AgentRegistry.findByTrait`）。
   * 自由字符串，只影响**委派寻址**，不含任何权限语义。
   *
   * 命名说明：刻意不叫 `capabilities` —— 该词已被工具安全标签
   * （`RegisteredTool.definition.capabilities`，如 `'fs-read'`/`'exec'`）占用，
   * 后者由 SecurityGuard 做安全拦截，两者语义无关（`docs/task-system.md` A2）。
   */
  traits: z
    .array(z.string())
    .optional()
    .describe(
      'Trait tags for delegation discovery (e.g. ["research","general"]). ' +
        'Free strings matched exactly; ONLY affects which agent a capability-based ' +
        'delegate_dispatch resolves to. Carries NO permission meaning — control tool ' +
        'access via `tools`, rights via `delegation.rightsCeiling`/`maxSessionRights`. ' +
        'Not related to tool capability tags (RegisteredTool.definition.capabilities).',
    ),
  /**
   * 委派策略（`arch/delegation.md` §9.2）。
   *
   * **整段可省略**：省略即用 `DEFAULT_DELEGATION_POLICY`
   * —— 委派**默认开启**（可被委派、可发委派、限一层）。
   * 关闭必须显式写 `false`。
   * 有此段且 `callable: true` 的 agent 即「子 agent 模板」；
   * 无 `channelBindings` 的这类 agent 不会出现在用户对话面。
   */
  delegation: z
    .object({
      /** 能否被委派（默认 true） */
      callable: z
        .boolean()
        .default(true)
        .describe(
          'Whether this agent can BE delegated to (as a child agent). Default TRUE — ' +
            'agents are delegation-capable out of the box. Set false to restrict this agent ' +
            'to direct user conversation only.',
        ),
      /** 允许哪些 agentId 调我（缺省 = 任意） */
      callableBy: z.array(z.string()).optional(),
      /** 我能不能再委派（默认 true） */
      canDelegate: z
        .boolean()
        .default(true)
        .describe(
          'Whether this agent GAINS the delegate_* tools (delegate_dispatch/list/get/cancel). ' +
            'Default TRUE. Set false to strip those tools from this agent.',
        ),
      /** 递归上限（默认 1 = 我能派子，子不能再派；runaway 兜底） */
      maxDepth: z
        .number()
        .int()
        .positive()
        .optional()
        .describe(
          'How many delegation levels may originate here. Default 1 = I may spawn one ' +
            'level, my children cannot delegate further. This is the runaway guard now that ' +
            'delegation is on by default; raise to 2+ only when nested delegation is wanted.',
        ),
      /** 被委派时的权利天花板（只能收紧不能放宽，D3） */
      rightsCeiling: SessionRightsSchema.optional(),
      /** 委派预算上限（请求预算与此取交集） */
      budget: z
        .object({
          maxSteps: z.number().positive().optional(),
          maxTokens: z.number().positive().optional(),
          timeoutMs: z.number().positive().optional(),
        })
        .optional(),
      // outputSchema：结构化输出契约，v1 留字段位不实现（arch/delegation.md O2）
    })
    .optional(),
});

export const PluginConfigSchema = z
  .object({
    loadPaths: z.array(z.string()).optional(),
    allowList: z.array(z.string()).optional(),
    blockList: z.array(z.string()).optional(),
    entries: z
      .record(
        z.string(),
        z
          .object({
            enabled: z.boolean().optional(),
            config: z.record(z.string(), z.unknown()).optional(),
            hooks: z
              .object({
                timeoutMs: z.number().positive().optional(),
                timeouts: z.partialRecord(z.enum(PLUGIN_HOOK_NAMES), z.number().positive()).optional(),
              })
              .strict()
              .optional(),
          })
          .strict(),
      )
      .optional(),
  })
  .strict();

export const ChannelConfigSchema = z
  .object({
    /** 内置通道类型（`http`）；与 plugin 二选一（恰好其一） */
    type: z.string().min(1).optional(),
    /** 插件 Channel 贡献 id（manifest contributes.channels）；与 type 二选一 */
    plugin: z.string().min(1).optional(),
    /** 渠道实例名（可选，仅 plugin 路由）：缺省 = plugin 贡献 id；同插件多实例各自命名（如 feishu-bot-1、email-work） */
    name: z.string().min(1).optional(),
    port: z.number().positive().optional(),
    host: NetworkHostSchema.optional(),
    path: z.string().optional(),
    /** 密钥通道（如飞书 App Secret，推荐 `${ENV_VAR}` 引用）；options 禁放密钥 */
    apiKey: z.string().optional(),
    /** bot 凭证归属租户（Q11=a 渠道锚定）；缺省 = default 存量域 */
    tenantId: z.string().min(1).optional(),
    corsOrigins: z.array(z.string()).optional(),
    /** 插件自定义旋钮（非密钥；原样透传） */
    options: z.record(z.string(), z.unknown()).optional(),
  })
  .superRefine((v, ctx) => {
    // type | plugin 恰好其一：schema/写盘校验与装配路由同闸（装配是第二道闸）
    if ((v.type === undefined) === (v.plugin === undefined)) {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        message: 'exactly one of type | plugin must be set',
      });
    }
    // name 仅 plugin 路由：type 内建适配器注册在自己的固定 label 下，name 不参与装配（不许静默忽略）
    if (v.type !== undefined && v.name !== undefined) {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        message: 'name is only supported for plugin channels (built-in types register under their own label)',
      });
    }
    // 实例名 = gateway 注册键/消息 label：与贡献 id 同形状、不占内置保留名（与贡献 id 守卫对称）
    if (v.name !== undefined) {
      const nameError = channelInstanceNameError(v.name);
      if (nameError !== null) {
        ctx.addIssue({ code: z.ZodIssueCode.custom, message: `channels[].name ${nameError}` });
      }
    }
  });
