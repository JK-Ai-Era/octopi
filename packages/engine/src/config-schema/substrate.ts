/**
 * memory / knowledge — Memory & Knowledge 域段（→ engine）
 *
 * @module
 */
import { z } from 'zod';
import { GOV } from './gov.js';

/** Knowledge 全局缺省（agents[].knowledge.recall 覆盖） */
export const KnowledgeConfigSchema = z.object({
  /** 允许创建 visibility='public'（跨租户共享）项目（B-5 拍板）：缺省 false；放开属部署级显式任命，正解=registry 角色模型 */
  projects: z
    .object({
      allowPublic: z.boolean().default(false),
    })
    .default({ allowPublic: false })
    .meta({ gov: GOV.deploy }),
  /** Knowledge Service 连接（v2：Gateway 不打开 knowledge.db） */
  service: z
    .object({
      baseUrl: z.string().optional(),
      token: z.string().optional(),
      /** 缺省 true：serve 时拉起本地 Knowledge；false 则只连 baseUrl */
      manageLocal: z.boolean().optional().meta({ default: true }),
      /** manageLocal 本地监听端口（缺省 18280） */
      port: z.number().int().positive().max(65535).optional().meta({ default: 18280 }),
      timeoutMs: z.number().int().positive().optional().meta({ default: 30000 }),
      /** Service 连接建立超时（manageLocal 启动握手等待，缺省 30s）；远程模式无独立连接阶段，请求由 timeoutMs 约束 */
      connectTimeoutMs: z.number().int().positive().optional().meta({ default: 30000 }),
    })
    .optional()
    .meta({ gov: GOV.deploy }),
  /** true = Knowledge 不可用则 run 失败（默认 fail-open） */
  required: z.boolean().optional().meta({ default: false, gov: GOV.govern }),
  recall: z.enum(['off', 'hint', 'hybrid', 'inject']).optional().meta({ default: "hybrid" }),
  /** RAG 后置判断（agents[].knowledge.ragJudge 覆盖）：auto = 配置了 models.decision 即把关 */
  ragJudge: z.enum(['auto', 'off']).optional().meta({ default: "auto" }),
  autoInject: z
    .object({
      minScore: z.number().min(0).max(1).optional().meta({ default: 0.72 }),
      maxChunks: z.number().int().positive().max(20).optional().meta({ default: 4 }),
      budgetTokens: z.number().int().positive().optional().meta({ default: 1200 }),
      budgetRatio: z.number().min(0).max(1).optional(),
      maxBudgetTokens: z.number().int().positive().optional().meta({ default: 2400 }),
      minCoverage: z.number().min(0).max(1).optional().meta({ default: 0.5 }),
    })
    .optional(),
  hint: z
    .object({
      minScore: z.number().min(0).max(1).optional().meta({ default: 0.5 }),
    })
    .optional(),
  /** hybrid 融合 keyword 权重（0–1；默认 0.45） */
  keywordWeight: z.number().min(0).max(1).optional().meta({ default: 0.45 }),
  catalog: z
    .object({
      maxEntries: z.number().int().positive().max(100).optional().meta({ default: 10 }),
      showProgress: z.enum(['off', 'bucket', 'exact']).optional().meta({ default: 'bucket' }),
      autoDescribe: z.boolean().optional().meta({ default: true }),
      groupByScope: z.boolean().optional().meta({ default: false }),
    })
    .optional(),
  query: z
    .object({
      includePriorUserTurns: z.number().int().min(0).max(5).optional().meta({ default: 1 }),
      skipIfUserTokensBelow: z.number().int().min(0).optional().meta({ default: 8 }),
    })
    .optional(),
  /** Phase B 向量化（v0.98.11 起取代 index.phaseB / index.embedding / index.embedSecretPolicy） */
  embed: z
    .object({
      /** false = 纯关键词索引（不外发 embed）；缺省 true（仍受 models.embedding 是否配置约束） */
      enabled: z.boolean().optional().meta({ default: true }),
      /** embed 批大小（默认 32） */
      embedBatch: z.number().int().positive().optional().meta({ default: 32 }),
      /** embed 限速：相邻批次最小间隔 ms（默认 0 不限速） */
      embedMinIntervalMs: z.number().int().nonnegative().optional().meta({ default: 0 }),
      /** embed 并发（默认 4；与 parse 分槽） */
      embedConcurrency: z.number().int().positive().optional().meta({ default: 4 }),
      /**
       * embedding 外发前敏感形态策略（默认 redact）
       * allow=原文；redact=脱敏后 embed；skip=命中不写向量
       */
      embedSecretPolicy: z.enum(['allow', 'redact', 'skip']).optional().meta({ default: 'redact', gov: GOV.govern }),
    })
    .optional(),
  index: z
    .object({
      hybridKeyword: z.boolean().optional().meta({ default: true }),
      queue: z.object({ maxDepth: z.number().int().positive().optional().meta({ default: 10000 }) }).optional(),
      /** 索引文件限额（按格式分级；缺省见 DEFAULT_KNOWLEDGE_FILE_LIMITS） */
      files: z
        .object({
          oversize: z.enum(['partial', 'skip']).optional().meta({ default: 'partial' }),
          maxFileBytes: z.number().int().positive().optional().meta({ default: 50000000 }),
          hardMaxFileBytes: z.number().int().positive().optional().meta({ default: 268435456 }),
          maxBytes: z
            .object({
              text: z.number().int().positive().optional().meta({ default: 20000000 }),
              pdf: z.number().int().positive().optional().meta({ default: 50000000 }),
              officeDoc: z.number().int().positive().optional().meta({ default: 200000000 }),
              sheet: z.number().int().positive().optional().meta({ default: 50000000 }),
            })
            .optional(),
          partial: z
            .object({
              maxSheets: z.number().int().positive().optional().meta({ default: 20 }),
              maxRowsPerSheet: z.number().int().positive().optional().meta({ default: 5000 }),
              maxPdfPages: z.number().int().positive().optional().meta({ default: 200 }),
              maxTextChars: z.number().int().positive().optional().meta({ default: 2000000 }),
            })
            .optional(),
          parseTimeoutMs: z.number().int().positive().optional().meta({ default: 45000 }),
          parseTimeoutPerMBMs: z.number().int().nonnegative().optional().meta({ default: 5000 }),
          maxParseTimeoutMs: z.number().int().positive().optional().meta({ default: 300000 }),
        })
        .optional(),
    })
    .optional(),
  load: z
    .object({
      parseConcurrency: z.number().int().positive().optional().meta({ default: 8 }),
      /** fs watch debounce ms（默认 800；原 index.phaseA.debounceMs） */
      debounceMs: z.number().int().nonnegative().optional().meta({ default: 800 }),
      diskWatermarkAlert: z.boolean().optional().meta({ default: false }),
    })
    .optional(),
  promotion: z
    .object({
      metrics: z
        .object({
          minSessions: z.number().int().positive().optional().meta({ default: 3 }),
          minHits: z.number().int().positive().optional().meta({ default: 10 }),
        })
        .optional(),
      stewardOnConverge: z.boolean().optional().meta({ default: true }),
    })
    .optional(),
  /** 会话附件（OP-15；arch/knowledge-session-attachments.md） */
  attachments: z
    .object({
      maxFiles: z.number().int().positive().max(64).optional().meta({ default: 32 }),
      maxFileBytes: z.number().int().positive().optional().meta({ default: 104857600 }),
      maxTotalBytes: z.number().int().positive().optional().meta({ default: 524288000 }),
      allowedExtensions: z.array(z.string()).optional().meta({
        default: [
          '.txt', '.md', '.markdown', '.json', '.csv', '.tsv', '.yaml', '.yml',
          '.pdf', '.docx', '.xlsx', '.pptx',
          '.png', '.jpg', '.jpeg', '.gif', '.webp',
          '.ts', '.tsx', '.js', '.jsx', '.mjs', '.cjs', '.py', '.go', '.rs', '.java',
          '.c', '.cc', '.cpp', '.h', '.hpp', '.html', '.css', '.sql', '.sh', '.bash', '.ps1',
        ],
      }),
      inject: z
        .object({
          fullTextMaxChars: z.number().int().positive().optional().meta({ default: 12000 }),
          recallTopK: z.number().int().positive().max(50).optional().meta({ default: 6 }),
          intent: z.enum(['llm', 'off']).optional().meta({ default: 'llm' }),
          intentTimeoutMs: z.number().int().positive().optional().meta({ default: 800 }),
          emptyMessagePrompt: z.string().optional(),
        })
        .optional()
        .meta({ gov: GOV.tune }),
    })
    .optional()
    .meta({ gov: GOV.govern }),
});

export const MemoryConfigSchema = z.object({
  profile: z.enum(['personal_assistant', 'embedded_interactive', 'embedded_headless']).optional().meta({ default: "embedded_interactive" }),
  /**
   * 召回注入门控（decision 模型三档判决 adopt/demote/drop）：
   * auto = 配置了 models.decision 即对记忆召回注入把关（显式 memory_search 不过闸）；
   * off = 显式关闭。把关失败/超时降级回现状注入。
   */
  recallJudge: z.enum(['auto', 'off']).optional().meta({ default: "auto" }),
  /** 门控每轮总预算 ms（分批到预算尽；超时降级回现状注入） */
  recallJudgeTimeoutMs: z.number().int().positive().optional().meta({ default: 8000 }),
  /** 自动补录脉搏（硬收敛 / idle / 覆盖差）；false 时省 LLM 成本，govern 仍可跑 */
  backfill: z
    .object({
      enabled: z.boolean().optional().meta({ default: true }),
      idleDelayMs: z.number().int().positive().optional().meta({ default: 1200000 }),
      gapScanMs: z.number().int().positive().optional().meta({ default: 21600000 }),
      minUserTurns: z.number().int().positive().optional().meta({ default: 2 }),
      minTotalChars: z.number().int().positive().optional().meta({ default: 200 }),
    })
    .optional(),
  /** 按类型衰减曲线（govern 每轮 decay()） */
  decay: z
    .object({
      typeParams: z
        .object({
          fact: z
            .object({
              idleDays: z.number().positive().optional().meta({ default: 30 }),
              factor: z.number().gt(0).lt(1).optional().meta({ default: 0.95 }),
              min: z.number().min(0).max(1).optional().meta({ default: 0.1 }),
            })
            .optional(),
          method: z
            .object({
              idleDays: z.number().positive().optional().meta({ default: 21 }),
              factor: z.number().gt(0).lt(1).optional().meta({ default: 0.93 }),
              min: z.number().min(0).max(1).optional().meta({ default: 0.1 }),
            })
            .optional(),
          norm: z
            .object({
              idleDays: z.number().positive().optional().meta({ default: 45 }),
              factor: z.number().gt(0).lt(1).optional().meta({ default: 0.97 }),
              min: z.number().min(0).max(1).optional().meta({ default: 0.15 }),
            })
            .optional(),
        })
        .optional(),
    })
    .optional(),
  /** health 双脉搏（MemoryHealthProbe 阈值；govern 仍可 1h schedule） */
  health: z
    .object({
      intervalMs: z.number().int().positive().optional().meta({ default: 3600000 }),
      shadowBacklogLimit: z.number().int().nonnegative().optional().meta({ default: 50 }),
      limits: z
        .object({
          fact: z.number().int().nonnegative().optional().meta({ default: 200 }),
          method: z.number().int().nonnegative().optional().meta({ default: 100 }),
          norm: z.number().int().nonnegative().optional().meta({ default: 150 }),
        })
        .optional(),
    })
    .optional(),
  confidence: z
    .object({
      injectMinScore: z.number().min(0).max(1).optional().meta({ default: 0.55 }),
      channelPriors: z
        .object({
          user_directive: z.number().min(0).max(1).optional().meta({ default: 0.9 }),
          decision: z.number().min(0).max(1).optional().meta({ default: 0.75 }),
          fail_fix: z.number().min(0).max(1).optional().meta({ default: 0.75 }),
          model_inference: z.number().min(0).max(1).optional().meta({ default: 0.4 }),
          admin: z.number().min(0).max(1).optional().meta({ default: 0.85 }),
        })
        .optional(),
    })
    .optional(),
  /** 检索相关性地板与混合排序（自动注入宁缺毋滥） */
  retrieval: z
    .object({
      /** 向量路径最低余弦相似度（显式固定地板；缺省 = 校准地板，fallback 0.35） */
      minSimilarity: z.number().min(0).max(1).optional().meta({ default: 0.35 }),
      /** 混合排序中相似度权重（默认 0.65），其余为 importance×confidence×decay */
      similarityWeight: z.number().min(0).max(1).optional().meta({ default: 0.65 }),
      /** 关键词路径最低命中分（默认 3） */
      minKeywordScore: z.number().min(0).optional().meta({ default: 3 }),
      /** 锚点精确命中旁路（标识符硬匹配在地板下再准入；检索旁路非关键词回填） */
      anchorBypass: z
        .object({
          /** 默认 true */
          enabled: z.boolean().optional().meta({ default: true }),
          /** 每查询再准入上限（默认 2） */
          limit: z.number().int().nonnegative().optional().meta({ default: 2 }),
          /** 锚点命中排序加成，封顶 1（默认 0.05） */
          rankBoost: z.number().min(0).max(1).optional().meta({ default: 0.05 }),
        })
        .optional(),
      /** near-miss 采样带宽 δ（[floor−δ, floor) 落选条目记本地遥测；默认 0.05） */
      nearMissDelta: z.number().min(0).max(1).optional().meta({ default: 0.05 }),
      /** 召回地板校准（无关题库对活语料取最佳分位数；显式 minSimilarity 永远优先） */
      calibration: z
        .object({
          /** 默认 true */
          enabled: z.boolean().optional().meta({ default: true }),
          /** 无关查询最佳分的分位（默认 0.95） */
          quantile: z.number().min(0.5).max(0.999).optional().meta({ default: 0.95 }),
          /** 触发校准的最小活语料条数（默认 20） */
          minCorpusSize: z.number().int().positive().optional().meta({ default: 20 }),
          /** 校准有效期天数（默认 14） */
          maxAgeDays: z.number().positive().optional().meta({ default: 14 }),
          /** 语料变化触发重算的倍率，双向（默认 1.5；必须 > 1，=1 会恒陈旧） */
          sizeChangeRatio: z.number().gt(1).optional().meta({ default: 1.5 }),
          /** 无关题库：内置（默认）或部署侧自定义列表（≥30 条） */
          querySet: z
            .union([z.literal('bundled'), z.array(z.string()).min(30)])
            .optional()
            .meta({ default: 'bundled' }),
        })
        .optional(),
    })
    .optional(),
  gates: z
    .object({
      maxLength: z
        .object({
          fact: z.number().int().positive().optional().meta({ default: 400 }),
          method: z.number().int().positive().optional().meta({ default: 500 }),
          norm: z.number().int().positive().optional().meta({ default: 300 }),
        })
        .optional(),
    })
    .optional(),
});

/** Cognition 概念图谱（arch/cognition-graph-formation.md）；steward 调参面在子系统 config.yaml metadata.config */
export const CognitionConfigSchema = z.object({
  enabled: z.boolean().optional().meta({ default: true }),
  relations: z
    .object({
      causesMinIndependentMemories: z.number().int().positive().min(1).max(10).optional().meta({ default: 2 }),
    })
    .optional(),
  identity: z
    .object({
      mergeThreshold: z.number().min(0).max(1).optional().meta({ default: 0.2 }),
      candidateBandHi: z.number().min(0).max(1).optional().meta({ default: 0.35 }),
      semanticSeedMaxDistance: z.number().min(0).max(1).optional().meta({ default: 0.65 }),
      semanticSeedEmbedTimeoutMs: z.number().int().positive().optional().meta({ default: 5000 }),
    })
    .optional(),
  capacity: z
    .object({
      stopNodes: z.number().int().positive().optional().meta({ default: 10000 }),
      stopEdges: z.number().int().positive().optional().meta({ default: 40000 }),
      /** 容量三态 warn 水位（出生闸 warn 档收紧 MDL 门槛的触发线；报表同源 stats().capacityLevel） */
      warnNodes: z.number().int().positive().optional().meta({ default: 5000 }),
      warnEdges: z.number().int().positive().optional().meta({ default: 20000 }),
    })
    .optional(),
});

/** Wisdom 判断范式（arch/wisdom-layer-formation.md）；steward 调参面在子系统 config.yaml metadata.config */
export const WisdomConfigSchema = z.object({
  enabled: z.boolean().optional().meta({ default: true }),
  capacity: z
    .object({
      /** admit 硬顶；默认 80 */
      hardCap: z.number().int().positive().optional().meta({ default: 80 }),
    })
    .optional(),
  injection: z
    .object({
      coreMaxItems: z.number().int().positive().max(32).optional().meta({ default: 8 }),
      scenarioMaxItems: z.number().int().positive().max(32).optional().meta({ default: 8 }),
      // 语义场景匹配阈值（OP-5；缺省 0.40 / 0.60——初值待观察池标定，随部署 embedding 模型可调）
      semanticMatchThreshold: z.number().min(0).max(1).optional().meta({ default: 0.4 }),
      semanticFullHitThreshold: z.number().min(0).max(1).optional().meta({ default: 0.6 }),
      // 0 = 关闭 trial 轮转试用名额（缺省 1——弱相关搭车轮转，R4）
      trialMaxItems: z.number().int().min(0).max(32).optional().meta({ default: 1 }),
      trialVisible: z.boolean().optional().meta({ default: true }),
    })
    .optional(),
});
