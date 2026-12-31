/**
 * engine 段组合（→ 未来 @octopi-agent/engine 的 engineConfigSchema）
 *
 * gov 归属治理（arch/config-governance.md）：段级标注在此组合处，叶级例外在
 * 各段定义处（子节点缺省继承、逐字段覆盖）。全叶覆盖由 tests/config-governance.test.ts 强制。
 *
 * @module
 */
import { z } from 'zod';
import { AgentConfigSchema, PluginConfigSchema } from './agent.js';
import { ArchivesConfigSchema } from './archives.js';
import { DefaultsSchema, ModelsConfigSchema } from './models.js';
import {
  AgentRuntimeJsonConfigSchema,
  BudgetPolicyJsonConfigSchema,
  FleetJsonConfigSchema,
  ConcurrencyConfigSchema,
  ModelCallConfigSchema,
  RunGuardJsonConfigSchema,
  SchedulesJsonConfigSchema,
} from './run.js';
import {
  ConstitutionConfigSchema,
  ContextAssemblerConfigSchema,
  ContextEngineConfigSchema,
  DocumentsConfigSchema,
  ImageViewConfigSchema,
  SummaryConfigSchema,
} from './context.js';
import {
  CognitionConfigSchema,
  KnowledgeConfigSchema,
  MemoryConfigSchema,
  WisdomConfigSchema,
} from './substrate.js';
import {
  FileSendConfigSchema,
  CredentialsConfigSchema,
  SecurityConfigSchema,
  SessionAclConfigSchema,
  SessionConfigSchema,
  TenancyConfigSchema,
  ToolIsolationConfigSchema,
  EffectPolicyConfigSchema,
} from './governance.js';
import { ObservabilityConfigSchema, ObserverConfigSchema } from './observability.js';
import { WebSearchConfigSchema } from './web-search.js';
import { BrowserConfigSchema } from './browser.js';
import { SubsystemsConfigSchema } from './subsystems.js';
import { GOV } from './gov.js';

/** engine 拥有的顶层配置段（不含 web / gateway 外挂段） */
export const engineConfigSchema = z.object({
  subsystems: SubsystemsConfigSchema.optional().meta({ gov: GOV.deploy }),
  agents: z
    .array(AgentConfigSchema)
    .min(1, 'Config must define at least one agent')
    .meta({ gov: GOV.hostDerived }),
  models: ModelsConfigSchema.meta({ gov: GOV.supply }),
  defaults: z
    .object({
      contextWindow: z.number().positive().optional(),
    })
    .optional()
    .meta({ gov: GOV.tune }),
  plugins: PluginConfigSchema.optional().meta({ gov: GOV.deploy }),
  budgetPolicy: BudgetPolicyJsonConfigSchema.optional().meta({ gov: GOV.govern }),
  runGuard: RunGuardJsonConfigSchema.optional().meta({ gov: GOV.govern }),
  /** fleet 期望状态播种（P0c Q3=A：运行态 + config 播种） */
  fleet: FleetJsonConfigSchema.optional().meta({ gov: GOV.deploy }),
  modelCall: ModelCallConfigSchema.optional().meta({ gov: GOV.govern }),
  agentRuntime: AgentRuntimeJsonConfigSchema.optional().meta({ gov: GOV.deploy }),
  schedules: SchedulesJsonConfigSchema.optional().meta({ gov: GOV.govern }),
  /** 会话封存/回收站保留策略（arch/session-archive-recycle.md §6） */
  archives: ArchivesConfigSchema.optional().meta({ gov: GOV.govern }),
  contextEngine: ContextEngineConfigSchema.optional().meta({ gov: GOV.tune }),
  /** 公用能力 summary（capabilities） */
  summary: SummaryConfigSchema.optional().meta({ gov: GOV.tune }),
  /** 公用能力 documents（DocumentPort 读抽取） */
  documents: DocumentsConfigSchema.optional().meta({ gov: GOV.deploy }),
  /** file_read 图像查看成本闸（arch/file-read-image-view.md §2.5） */
  imageView: ImageViewConfigSchema.optional().meta({ gov: GOV.tune }),
  /** Knowledge 全局缺省（agents[].knowledge.recall 覆盖） */
  knowledge: KnowledgeConfigSchema.optional().meta({ gov: GOV.tune }),
  context: z
    .object({
      constitution: ConstitutionConfigSchema.optional(),
      contextAssembler: ContextAssemblerConfigSchema.optional(),
    })
    .optional()
    .meta({ gov: GOV.tune }),
  memory: MemoryConfigSchema.optional().meta({ gov: GOV.tune }),
  cognition: CognitionConfigSchema.optional().meta({ gov: GOV.tune }),
  /** Wisdom 判断范式（maxim） */
  wisdom: WisdomConfigSchema.optional().meta({ gov: GOV.tune }),
  security: SecurityConfigSchema.optional().meta({ gov: GOV.govern }),
  /** Named credential vault policy (SEC-3c requireBindings) */
  credentials: CredentialsConfigSchema.optional().meta({ gov: GOV.govern }),
  session: SessionConfigSchema.optional().meta({ gov: GOV.govern }),
  /** 多租户渠道锚定策略（arch/multi-tenancy.md §9）；缺省 fallback */
  tenancy: TenancyConfigSchema.optional().meta({ gov: GOV.govern }),
  /** 工具效应隔离策略（宪法 I5）；默认 none */
  toolIsolation: ToolIsolationConfigSchema.optional().meta({ gov: GOV.govern }),
  effectPolicy: EffectPolicyConfigSchema.optional().meta({ gov: GOV.hostDerived }),
  /** Session ACL 角色目录（E6）；缺省 = 内置五角色 */
  sessionAcl: SessionAclConfigSchema.optional().meta({ gov: GOV.govern }),
  /** send_file 外发限额（单文件大小 / 会话 release 次数） */
  fileSend: FileSendConfigSchema.optional().meta({ gov: GOV.govern }),
  observability: ObservabilityConfigSchema.optional().meta({ gov: GOV.deploy }),
  observer: ObserverConfigSchema.meta({ gov: GOV.deploy }),
  concurrency: ConcurrencyConfigSchema.optional().meta({ gov: GOV.govern }),
  webSearch: WebSearchConfigSchema.optional().meta({ gov: GOV.supply }),
  /** 浏览器操作工具段（arch/browser-capability.md）；缺省默认开 */
  browser: BrowserConfigSchema.optional().meta({ gov: GOV.deploy }),
  /**
   * 委派编排（`arch/delegation.md` §8）。
   *
   * `maxActiveDelegationsPerSession` 是**失控防护**，不是并发闸：
   * 全局并发硬闸只在 SessionGate 一处（D9）。
   */
  delegation: z
    .object({
      /**
       * 单个父 session 可同时挂载的未闭合委派上限。
       *
       * **失控防护**，不是并发闸（D9：并发硬闸只在 SessionGate 一处）。
       * 默认 8 —— 委派已默认开启，必须有上限。
       */
      maxActiveDelegationsPerSession: z
        .number()
        .positive()
        .optional()
        .describe(
          'Runaway guard: max un-closed delegations a parent session may hold at once. ' +
            'Default 8. Not a concurrency gate — hard concurrency stays in SessionGate only.',
        )
        .meta({ default: 8 }),
    })
    .optional()
    .meta({ gov: GOV.govern }),
});

export type EngineConfig = z.infer<typeof engineConfigSchema>;
