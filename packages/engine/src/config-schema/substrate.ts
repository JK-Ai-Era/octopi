/**
 * memory / knowledge — Memory & Knowledge 域段（→ engine）
 *
 * @module
 */
import { z } from 'zod';

/** Knowledge 全局缺省（agents[].knowledge.recall 覆盖） */
export const KnowledgeConfigSchema = z.object({
  /** 允许创建 visibility='public'（跨租户共享）项目（B-5 拍板）：缺省 false；放开属部署级显式任命，正解=registry 角色模型 */
  projects: z
    .object({
      allowPublic: z.boolean().default(false),
    })
    .default({ allowPublic: false }),
  /** Knowledge Service 连接（v2：Gateway 不打开 knowledge.db） */
  service: z
    .object({
      baseUrl: z.string().optional(),
      token: z.string().optional(),
      /** 缺省 true：serve 时拉起本地 Knowledge；false 则只连 baseUrl */
      manageLocal: z.boolean().optional(),
      /** manageLocal 本地监听端口（缺省 18280） */
      port: z.number().int().positive().max(65535).optional(),
      timeoutMs: z.number().int().positive().optional(),
      /** Service 连接建立超时（manageLocal 启动握手等待，缺省 30s）；远程模式无独立连接阶段，请求由 timeoutMs 约束 */
      connectTimeoutMs: z.number().int().positive().optional(),
    })
    .optional(),
  /** true = Knowledge 不可用则 run 失败（默认 fail-open） */
  required: z.boolean().optional(),
  recall: z.enum(['off', 'hint', 'hybrid', 'inject']).optional(),
  /** RAG 后置判断（agents[].knowledge.ragJudge 覆盖）：auto = 配置了 models.decision 即把关 */
  ragJudge: z.enum(['auto', 'off']).optional(),
  autoInject: z
    .object({
      minScore: z.number().min(0).max(1).optional(),
      maxChunks: z.number().int().positive().max(20).optional(),
      budgetTokens: z.number().int().positive().optional(),
      budgetRatio: z.number().min(0).max(1).optional(),
      maxBudgetTokens: z.number().int().positive().optional(),
      minCoverage: z.number().min(0).max(1).optional(),
    })
    .optional(),
  hint: z
    .object({
      minScore: z.number().min(0).max(1).optional(),
    })
    .optional(),
  /** hybrid 融合 keyword 权重（0–1；默认 0.45） */
  keywordWeight: z.number().min(0).max(1).optional(),
  catalog: z
    .object({
      maxEntries: z.number().int().positive().max(100).optional(),
      showProgress: z.enum(['off', 'bucket', 'exact']).optional(),
      autoDescribe: z.boolean().optional(),
      groupByScope: z.boolean().optional(),
    })
    .optional(),
  query: z
    .object({
      includePriorUserTurns: z.number().int().min(0).max(5).optional(),
      skipIfUserTokensBelow: z.number().int().min(0).optional(),
    })
    .optional(),
  /** Phase B 向量化（v0.98.11 起取代 index.phaseB / index.embedding / index.embedSecretPolicy） */
  embed: z
    .object({
      /** false = 纯关键词索引（不外发 embed）；缺省 true（仍受 models.embedding 是否配置约束） */
      enabled: z.boolean().optional(),
      /** embed 批大小（默认 32） */
      embedBatch: z.number().int().positive().optional(),
      /** embed 限速：相邻批次最小间隔 ms（默认 0 不限速） */
      embedMinIntervalMs: z.number().int().nonnegative().optional(),
      /** embed 并发（默认 4；与 parse 分槽） */
      embedConcurrency: z.number().int().positive().optional(),
      /**
       * embedding 外发前敏感形态策略（默认 redact）
       * allow=原文；redact=脱敏后 embed；skip=命中不写向量
       */
      embedSecretPolicy: z.enum(['allow', 'redact', 'skip']).optional(),
    })
    .optional(),
  index: z
    .object({
      hybridKeyword: z.boolean().optional(),
      queue: z.object({ maxDepth: z.number().int().positive().optional() }).optional(),
      /** 索引文件限额（按格式分级；缺省见 DEFAULT_KNOWLEDGE_FILE_LIMITS） */
      files: z
        .object({
          oversize: z.enum(['partial', 'skip']).optional(),
          maxFileBytes: z.number().int().positive().optional(),
          hardMaxFileBytes: z.number().int().positive().optional(),
          maxBytes: z
            .object({
              text: z.number().int().positive().optional(),
              pdf: z.number().int().positive().optional(),
              officeDoc: z.number().int().positive().optional(),
              sheet: z.number().int().positive().optional(),
            })
            .optional(),
          partial: z
            .object({
              maxSheets: z.number().int().positive().optional(),
              maxRowsPerSheet: z.number().int().positive().optional(),
              maxPdfPages: z.number().int().positive().optional(),
              maxTextChars: z.number().int().positive().optional(),
            })
            .optional(),
          parseTimeoutMs: z.number().int().positive().optional(),
          parseTimeoutPerMBMs: z.number().int().nonnegative().optional(),
          maxParseTimeoutMs: z.number().int().positive().optional(),
        })
        .optional(),
    })
    .optional(),
  load: z
    .object({
      parseConcurrency: z.number().int().positive().optional(),
      /** fs watch debounce ms（默认 800；原 index.phaseA.debounceMs） */
      debounceMs: z.number().int().nonnegative().optional(),
      diskWatermarkAlert: z.boolean().optional(),
    })
    .optional(),
  promotion: z
    .object({
      metrics: z
        .object({
          minSessions: z.number().int().positive().optional(),
          minHits: z.number().int().positive().optional(),
        })
        .optional(),
      stewardOnConverge: z.boolean().optional(),
    })
    .optional(),
  /** 会话附件（OP-15；arch/knowledge-session-attachments.md） */
  attachments: z
    .object({
      maxFiles: z.number().int().positive().max(64).optional(),
      maxFileBytes: z.number().int().positive().optional(),
      maxTotalBytes: z.number().int().positive().optional(),
      allowedExtensions: z.array(z.string()).optional(),
      inject: z
        .object({
          fullTextMaxChars: z.number().int().positive().optional(),
          recallTopK: z.number().int().positive().max(50).optional(),
          intent: z.enum(['llm', 'off']).optional(),
          intentTimeoutMs: z.number().int().positive().optional(),
          emptyMessagePrompt: z.string().optional(),
        })
        .optional(),
    })
    .optional(),
});

export const MemoryConfigSchema = z.object({
  profile: z.enum(['personal_assistant', 'embedded_interactive', 'embedded_headless']).optional(),
  /**
   * 召回注入门控（decision 模型三档判决 adopt/demote/drop）：
   * auto = 配置了 models.decision 即对记忆召回注入把关（显式 memory_search 不过闸）；
   * off = 显式关闭。把关失败/超时降级回现状注入。
   */
  recallJudge: z.enum(['auto', 'off']).optional(),
  /** 门控单次判断超时 ms（注入路径每轮发生；超时降级回现状注入） */
  recallJudgeTimeoutMs: z.number().int().positive().optional(),
  /** 自动补录脉搏（硬收敛 / idle / 覆盖差）；false 时省 LLM 成本，govern 仍可跑 */
  backfill: z
    .object({
      enabled: z.boolean().optional(),
      idleDelayMs: z.number().int().positive().optional(),
      gapScanMs: z.number().int().positive().optional(),
      minUserTurns: z.number().int().positive().optional(),
      minTotalChars: z.number().int().positive().optional(),
    })
    .optional(),
  /** 按类型衰减曲线（govern 每轮 decay()） */
  decay: z
    .object({
      typeParams: z
        .object({
          fact: z
            .object({
              idleDays: z.number().positive().optional(),
              factor: z.number().gt(0).lt(1).optional(),
              min: z.number().min(0).max(1).optional(),
            })
            .optional(),
          method: z
            .object({
              idleDays: z.number().positive().optional(),
              factor: z.number().gt(0).lt(1).optional(),
              min: z.number().min(0).max(1).optional(),
            })
            .optional(),
          norm: z
            .object({
              idleDays: z.number().positive().optional(),
              factor: z.number().gt(0).lt(1).optional(),
              min: z.number().min(0).max(1).optional(),
            })
            .optional(),
        })
        .optional(),
    })
    .optional(),
  /** health 双脉搏（MemoryHealthProbe 阈值；govern 仍可 1h schedule） */
  health: z
    .object({
      intervalMs: z.number().int().positive().optional(),
      shadowBacklogLimit: z.number().int().nonnegative().optional(),
      limits: z
        .object({
          fact: z.number().int().nonnegative().optional(),
          method: z.number().int().nonnegative().optional(),
          norm: z.number().int().nonnegative().optional(),
        })
        .optional(),
    })
    .optional(),
  confidence: z
    .object({
      injectMinScore: z.number().min(0).max(1).optional(),
      channelPriors: z
        .object({
          user_directive: z.number().min(0).max(1).optional(),
          decision: z.number().min(0).max(1).optional(),
          fail_fix: z.number().min(0).max(1).optional(),
          model_inference: z.number().min(0).max(1).optional(),
          admin: z.number().min(0).max(1).optional(),
        })
        .optional(),
    })
    .optional(),
  /** 检索相关性地板与混合排序（自动注入宁缺毋滥） */
  retrieval: z
    .object({
      /** 向量路径最低余弦相似度（显式固定地板；缺省 = 校准地板，fallback 0.35） */
      minSimilarity: z.number().min(0).max(1).optional(),
      /** 混合排序中相似度权重（默认 0.65），其余为 importance×confidence×decay */
      similarityWeight: z.number().min(0).max(1).optional(),
      /** 关键词路径最低命中分（默认 3） */
      minKeywordScore: z.number().min(0).optional(),
      /** 锚点精确命中旁路（标识符硬匹配在地板下再准入；检索旁路非关键词回填） */
      anchorBypass: z
        .object({
          /** 默认 true */
          enabled: z.boolean().optional(),
          /** 每查询再准入上限（默认 2） */
          limit: z.number().int().nonnegative().optional(),
          /** 锚点命中排序加成，封顶 1（默认 0.05） */
          rankBoost: z.number().min(0).max(1).optional(),
        })
        .optional(),
      /** near-miss 采样带宽 δ（[floor−δ, floor) 落选条目记本地遥测；默认 0.05） */
      nearMissDelta: z.number().min(0).max(1).optional(),
      /** 召回地板校准（无关题库对活语料取最佳分位数；显式 minSimilarity 永远优先） */
      calibration: z
        .object({
          /** 默认 true */
          enabled: z.boolean().optional(),
          /** 无关查询最佳分的分位（默认 0.95） */
          quantile: z.number().min(0.5).max(0.999).optional(),
          /** 触发校准的最小活语料条数（默认 20） */
          minCorpusSize: z.number().int().positive().optional(),
          /** 校准有效期天数（默认 14） */
          maxAgeDays: z.number().positive().optional(),
          /** 语料变化触发重算的倍率，双向（默认 1.5；必须 > 1，=1 会恒陈旧） */
          sizeChangeRatio: z.number().gt(1).optional(),
          /** 无关题库：内置（默认）或部署侧自定义列表（≥30 条） */
          querySet: z
            .union([z.literal('bundled'), z.array(z.string()).min(30)])
            .optional(),
        })
        .optional(),
    })
    .optional(),
  gates: z
    .object({
      maxLength: z
        .object({
          fact: z.number().int().positive().optional(),
          method: z.number().int().positive().optional(),
          norm: z.number().int().positive().optional(),
        })
        .optional(),
    })
    .optional(),
});

/** Cognition 概念图谱（arch/cognition-graph-formation.md）；steward 调参面在子系统 config.yaml metadata.config */
export const CognitionConfigSchema = z.object({
  enabled: z.boolean().optional(),
  relations: z
    .object({
      causesMinIndependentMemories: z.number().int().positive().min(1).max(10).optional(),
    })
    .optional(),
  identity: z
    .object({
      mergeThreshold: z.number().min(0).max(1).optional(),
      candidateBandHi: z.number().min(0).max(1).optional(),
      semanticSeedMaxDistance: z.number().min(0).max(1).optional(),
      semanticSeedEmbedTimeoutMs: z.number().int().positive().optional(),
    })
    .optional(),
  capacity: z
    .object({
      stopNodes: z.number().int().positive().optional(),
      stopEdges: z.number().int().positive().optional(),
      /** 容量三态 warn 水位（出生闸 warn 档收紧 MDL 门槛的触发线；报表同源 stats().capacityLevel） */
      warnNodes: z.number().int().positive().optional(),
      warnEdges: z.number().int().positive().optional(),
    })
    .optional(),
});

/** Wisdom 判断范式（arch/wisdom-layer-formation.md）；steward 调参面在子系统 config.yaml metadata.config */
export const WisdomConfigSchema = z.object({
  enabled: z.boolean().optional(),
  capacity: z
    .object({
      /** admit 硬顶；默认 80 */
      hardCap: z.number().int().positive().optional(),
    })
    .optional(),
  injection: z
    .object({
      coreMaxItems: z.number().int().positive().max(32).optional(),
      scenarioMaxItems: z.number().int().positive().max(32).optional(),
      // 语义场景匹配阈值（OP-5；缺省 0.40 / 0.60——初值待观察池标定，随部署 embedding 模型可调）
      semanticMatchThreshold: z.number().min(0).max(1).optional(),
      semanticFullHitThreshold: z.number().min(0).max(1).optional(),
      // 0 = 关闭 trial 轮转试用名额（缺省 1——弱相关搭车轮转，R4）
      trialMaxItems: z.number().int().min(0).max(32).optional(),
      trialVisible: z.boolean().optional(),
    })
    .optional(),
});
