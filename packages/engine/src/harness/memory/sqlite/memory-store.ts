/**
 * SqliteMemoryStore — SQLite 记忆存储
 *
 * 检索路径：
 * 1. 配置了 embedding + sqlite-vec 可用 → vec0 KNN
 * 2. 配置了 embedding（无 vec）→ SQL 预筛 + JS 余弦 hybrid
 * 3. 未配置 embedding → 多字段关键词（content/tags/future_use/anchors/evidence）
 *
 * shadow/软删过滤 + 治理管理面不变。
 */

import type {
  MemoryStore,
  MemoryEntry,
  MemoryQuery,
  MemoryStats,
  MemoryType,
  MemoryStatus,
  MemoryChannel,
  SoftDeleteReason,
} from '../types.js';
import { createHash } from 'node:crypto';
import { MEMORY_TYPES } from '../types.js';
import { mapLegacyType } from '../gates.js';
import { AgentDatabase } from './agent-db.js';
import type { EmbeddingProvider } from './embedding.js';
import { searchTopK, parseEmbedding, serializeEmbedding } from './vector-search.js';
import {
  buildKeywordLikeSql,
  scoreKeywordFields,
  tokenizeKeywordDetail,
  tokenizeKeywordQuery,
} from './keyword-search.js';
import {
  deleteMemoryVector,
  ensureMemoryVecTable,
  searchMemoryVectors,
  upsertMemoryVector,
} from './sqlite-vec.js';
import type { VectorEngineChoice } from '../../../config.js';
import {
  DEFAULT_ANCHOR_BYPASS_LIMIT,
  DEFAULT_ANCHOR_RANK_BOOST,
  anchorQueryTokens,
  matchedAnchors,
} from '../anchor-match.js';
import {
  CALIBRATION_RETRY_BACKOFF_MS,
  DEFAULT_CALIBRATION_MAX_AGE_DAYS,
  DEFAULT_CALIBRATION_MIN_CORPUS,
  DEFAULT_CALIBRATION_QUANTILE,
  DEFAULT_CALIBRATION_SIZE_RATIO,
  computeFloorFromScores,
  isCalibrationStale,
  resolveMinSimilarity,
  resolveQuerySet,
  type RecallFloorCalibration,
} from '../recall-calibration.js';
import {
  DEFAULT_MIN_KEYWORD_SCORE,
  DEFAULT_MIN_SIMILARITY,
  DEFAULT_NEAR_MISS_DELTA,
  DEFAULT_SIMILARITY_WEIGHT,
  blendRank,
  qualityScore,
  resolveRetrievalKnobs,
  shouldDropFlatLandscape,
} from '../retrieval-rank.js';
import { cosineSimilarity } from './vector-search.js';

/**
 * 向量重建批次参数。
 *
 * BATCH_SIZE 单批推进的行数；MAX_BATCHES_BG 是 agent 加载时一次推进的批数上限
 * ——不做无限循环，剩余交给后续检索续跑（避免启动期长时间占用 CPU/网络）。
 */
const MemoryBackfill = {
  BATCH_SIZE: 100,
  MAX_BATCHES_BG: 5,
} as const;

/** 召回遥测样本表每类保留上限（轮转裁剪；聚合桶不在此列） */
const RECALL_TELEMETRY_CAP_PER_KIND = 1000;

/** 召回遥测样本 TTL（低流量部署不得让一年前的样本冒充「最近」） */
const RECALL_TELEMETRY_TTL_MS = 30 * 86_400_000;

/** 单次检索最多记多少条 near-miss 样本（防单查询灌爆样本表） */
const MAX_NEAR_MISS_PER_RETRIEVE = 5;

/** 单次向量检索管线的产出（OP-RECALL-2 P2'）：地形闸判决随结果可见，回退重查判定用 */
interface RetrieveOutcome {
  entries: MemoryEntry[];
  /** 地形闸**判决**为丢弃（≥3 过地板命中且平坦且未到强命中水位）。描述判决而非条目存活：判丢后锚点豁免条目仍可返回 */
  dropped: boolean;
  /** 过地板命中 top1（被丢样本定标用；无命中为 null） */
  top1: number | null;
  /** 闸是否实际评估过（向量阶段有 ≥1 过地板候选）。降级关键词/地板空集不计——0 ≠ 未测 */
  gateEvaluated: boolean;
}

export interface SqliteMemoryStoreOptions {
  embeddingProvider?: EmbeddingProvider | null;
  /** 向量检索 SQL 候选上限（默认 500） */
  candidateCap?: number;
  /** 向量引擎；auto=优先 sqlite-vec（需 db 已 load 扩展），否则 JS */
  vectorEngine?: VectorEngineChoice;
  /** 向量路径默认相关性地板（query.minSimilarity 可覆盖） */
  minSimilarity?: number;
  /** 混合排序相似度权重；其余为 quality */
  similarityWeight?: number;
  /** 关键词路径默认最低命中分 */
  minKeywordScore?: number;
  /** 锚点精确命中旁路（标识符硬匹配在地板下再准入；默认开） */
  anchorBypassEnabled?: boolean;
  /** 锚点旁路每查询再准入上限（默认 2） */
  anchorBypassLimit?: number;
  /** 锚点命中排序加成（加在排序用相似度上，封顶 1；默认 0.05） */
  anchorRankBoost?: number;
  /** near-miss 采样带宽 δ（[floor−δ, floor) 落选条目记遥测；默认 0.05） */
  nearMissDelta?: number;
  /**
   * 召回地板校准（无关题库对活语料取最佳分位数；OP-RECALL-1 P2）。
   * 显式 minSimilarity（query 或本 store 的 `minSimilarity` 选项）永远优先，
   * 校准只填「没人配置」的空。
   */
  calibration?: {
    /** 默认 true */
    enabled?: boolean;
    /** 无关查询最佳分的分位（默认 0.95） */
    quantile?: number;
    /** 触发校准的最小活语料（默认 20） */
    minCorpusSize?: number;
    /** 校准有效期（默认 14 天） */
    maxAgeDays?: number;
    /** 语料变化触发重算的倍率（默认 1.5，双向） */
    sizeChangeRatio?: number;
    /** 无关题库：内置或部署侧自定义列表（默认 bundled） */
    querySet?: 'bundled' | string[];
  };
  /** 构造后/检索时惰性推进校准（默认 true；测试可关） */
  autoCalibration?: boolean;
  /**
   * 构造时是否自动开始推进向量重建（默认 true）。
   *
   * 生产行为是「Agent 加载即重建」；仅在需要确定性时（测试、或宿主自行编排
   * 重建时机）置 false，改为由调用方显式触发 {@link startBackgroundBackfill}。
   */
  autoBackfill?: boolean;
  /**
   * 当前向量空间签名（缺省取 `embeddingProvider.signature`）。
   *
   * 写入时记入 `memories.embedding_signature`；检索时只认同签名的向量，
   * 签名不符的行视为「待重嵌」并进入回填队列。
   * null/undefined = 不启用签名过滤（第三方 provider 无法自证时的旧行为）。
   */
  embeddingSignature?: string | null;
}

function emptyTypes(): Record<MemoryType, number> {
  return { fact: 0, method: 0, norm: 0 };
}

/** text 为空时仍允许的结构过滤浏览（type/tags/channel/status；min* 单独不算） */
function hasStructuralFilter(query: MemoryQuery): boolean {
  return (
    query.type !== undefined ||
    (query.tags?.length ?? 0) > 0 ||
    query.channel !== undefined ||
    query.status !== undefined
  );
}

export class SqliteMemoryStore implements MemoryStore {
  readonly name = 'sqlite';

  private db: AgentDatabase;
  private embedding: EmbeddingProvider | null;
  private readonly candidateCap: number;
  private readonly vectorEngine: VectorEngineChoice;
  private readonly defaultMinSimilarity: number;
  private readonly similarityWeight: number;
  private readonly defaultMinKeywordScore: number;
  private readonly anchorBypassEnabled: boolean;
  private readonly anchorBypassLimit: number;
  private readonly anchorRankBoost: number;
  private readonly nearMissDelta: number;
  /** 显式 minSimilarity（配置原值；undefined = 没人配置，走校准/默认） */
  private readonly explicitMinSimilarity: number | undefined;
  private readonly calibrationEnabled: boolean;
  private readonly calibrationQuantile: number;
  private readonly calibrationMinCorpus: number;
  private readonly calibrationMaxAgeDays: number;
  private readonly calibrationSizeRatio: number;
  private readonly autoCalibration: boolean;
  private readonly calibrationVersion: string;
  private readonly calibrationQueries: readonly string[];
  /** 当前签名的校准地板（构造时载入/重算后刷新；null = 未校准） */
  private calibratedFloorValue: number | null = null;
  private calibrationInFlight: Promise<RecallFloorCalibration | null> | null = null;
  /** 惰性触发的上次尝试时刻（失败退避用） */
  private calibrationLastAttemptAt = 0;
  /** 遥测写失败已告警（fail-loud 一次，0 ≠ 未知可辨） */
  private telemetryWarned = false;
  /** 遥测 prepared statement 缓存（检索热路径不重复 prepare） */
  private readonly telemetryStmtCache = new Map<string, ReturnType<AgentDatabase['raw']['prepare']>>();
  private vecReady = false;
  private embeddingBackfillScheduled = false;
  /** 回填是否在途（防止检索与后台批次并发重算同一批行） */
  private backfillRunning = false;
  /** 当前向量空间签名；null = 不启用签名过滤 */
  private readonly embeddingSignature: string | null;

  constructor(db: AgentDatabase, options?: SqliteMemoryStoreOptions) {
    this.db = db;
    this.embedding = options?.embeddingProvider ?? null;
    this.candidateCap = Math.max(20, options?.candidateCap ?? 500);
    this.vectorEngine = options?.vectorEngine ?? 'auto';
    this.defaultMinSimilarity = options?.minSimilarity ?? DEFAULT_MIN_SIMILARITY;
    this.similarityWeight = options?.similarityWeight ?? DEFAULT_SIMILARITY_WEIGHT;
    this.defaultMinKeywordScore = options?.minKeywordScore ?? DEFAULT_MIN_KEYWORD_SCORE;
    this.anchorBypassEnabled = options?.anchorBypassEnabled ?? true;
    this.anchorBypassLimit = Math.max(0, options?.anchorBypassLimit ?? DEFAULT_ANCHOR_BYPASS_LIMIT);
    this.anchorRankBoost = Math.min(1, Math.max(0, options?.anchorRankBoost ?? DEFAULT_ANCHOR_RANK_BOOST));
    this.nearMissDelta = Math.min(1, Math.max(0, options?.nearMissDelta ?? DEFAULT_NEAR_MISS_DELTA));
    this.explicitMinSimilarity = options?.minSimilarity;
    const cal = options?.calibration;
    this.calibrationEnabled = cal?.enabled ?? true;
    this.calibrationQuantile = cal?.quantile ?? DEFAULT_CALIBRATION_QUANTILE;
    this.calibrationMinCorpus = Math.max(1, cal?.minCorpusSize ?? DEFAULT_CALIBRATION_MIN_CORPUS);
    this.calibrationMaxAgeDays = Math.max(0.01, cal?.maxAgeDays ?? DEFAULT_CALIBRATION_MAX_AGE_DAYS);
    this.calibrationSizeRatio = Math.max(1 + 1e-9, cal?.sizeChangeRatio ?? DEFAULT_CALIBRATION_SIZE_RATIO);
    this.autoCalibration = options?.autoCalibration ?? true;
    const resolvedSet = resolveQuerySet(cal?.querySet);
    this.calibrationVersion = resolvedSet.version;
    this.calibrationQueries = resolvedSet.queries;
    this.embeddingSignature =
      options?.embeddingSignature !== undefined
        ? options.embeddingSignature
        : (this.embedding?.signature ?? null);
    // 校准地板按签名取域——必须在签名字段落定后载入
    this.calibratedFloorValue = this.loadCalibrationFloor();

    if (this.embedding && this.vectorEngine !== 'js') {
      const dims = this.embedding.dimensions;
      if (dims > 0 && (db.sqliteVecEnabled || this.vectorEngine === 'sqlite-vec' || this.vectorEngine === 'auto')) {
        // sqlite-vec 已加载时建/验 vec 表；auto 且扩展未加载则保持 false，走 JS hybrid
        if (db.sqliteVecEnabled || this.vectorEngine === 'sqlite-vec') {
          this.vecReady = ensureMemoryVecTable(db.raw, dims);
          // require 档（vectorEngine='sqlite-vec'）覆盖建表失败：不许静默退回 JS（M4）
          if (!this.vecReady && this.vectorEngine === 'sqlite-vec') {
            throw new Error(
              "sqlite_vec_table_failed: memory_vec table creation failed under vectorEngine='sqlite-vec'",
            );
          }
        }
      }
    }

    // Agent 加载即推进向量重建（换模型后重启不依赖「第一次检索」）。
    // 只有确实存在待重嵌条目时才起后台任务，常规启动零成本。
    if (options?.autoBackfill !== false && this.embedding && this.pendingEmbeddingCount() > 0) {
      this.startBackgroundBackfill();
    }
  }

  /** 底层 AgentDatabase（覆盖表 / 治理扩展用） */
  get database(): AgentDatabase {
    return this.db;
  }

  /** 是否启用 sqlite-vec 检索 */
  get vectorEngineActive(): 'sqlite-vec' | 'js' | 'keyword' {
    if (!this.embedding) return 'keyword';
    return this.vecReady && this.vectorEngine !== 'js' ? 'sqlite-vec' : 'js';
  }

  async store(entry: Omit<MemoryEntry, 'id' | 'accessCount' | 'lastAccessedAt' | 'createdAt' | 'decayFactor'>): Promise<string> {
    const id = AgentDatabase.generateId('mem');
    const now = Date.now();

    let embeddingStr: string | null = null;
    if (this.embedding) {
      const text = this.embedText({
        type: entry.type,
        content: entry.content,
        tags: entry.tags ?? [],
        futureUse: entry.futureUse,
        anchors: entry.anchors ?? [],
        evidence: entry.evidence,
      });
      try {
        const vec = await this.embedding.embed(text);
        embeddingStr = serializeEmbedding(vec);
      } catch {
        // embedding 服务不可用：写入仍成功，检索退回关键词
        embeddingStr = null;
      }
    }

    this.db.raw.prepare(`
      INSERT INTO memories (
        id, type, content, source, confidence, importance,
        access_count, last_accessed_at, created_at, decay_factor, tags, embedding,
        status, channel, future_use, anchors, evidence, deleted, as_of, embedding_signature
      ) VALUES (?, ?, ?, ?, ?, ?, 0, ?, ?, 1.0, ?, ?, ?, ?, ?, ?, ?, 0, ?, ?)
    `).run(
      id,
      mapLegacyType(entry.type),
      entry.content,
      entry.source,
      entry.confidence,
      entry.importance,
      now,
      now,
      JSON.stringify(entry.tags ?? []),
      embeddingStr,
      entry.status ?? 'active',
      entry.channel ?? 'model_inference',
      entry.futureUse ?? null,
      JSON.stringify(entry.anchors ?? []),
      entry.evidence ?? null,
      entry.asOf ?? null,
      // 只有真正拿到向量才记签名；embedding 失败时两者一并留空（该行走关键词路径）
      embeddingStr ? this.embeddingSignature : null,
    );

    if (embeddingStr && this.vecReady) {
      try {
        const vec = parseEmbedding(embeddingStr);
        if (vec) upsertMemoryVector(this.db.raw, id, vec);
      } catch {
        // vec 表异常不影响主写入
      }
    }

    this.embeddingBackfillScheduled = true;
    return id;
  }

  private embedText(parts: {
    type: string;
    content: string;
    tags: string[];
    futureUse?: string;
    anchors: string[];
    evidence?: string;
  }): string {
    const segments = [
      `[${parts.type}] ${parts.content}`,
      parts.tags.length ? `tags: ${parts.tags.join(',')}` : '',
      parts.futureUse ? `future_use: ${parts.futureUse}` : '',
      parts.anchors.length ? `anchors: ${parts.anchors.join(',')}` : '',
      parts.evidence ? `evidence: ${parts.evidence}` : '',
    ].filter(Boolean);
    return segments.join(' | ');
  }

  async retrieve(query: MemoryQuery): Promise<MemoryEntry[]> {
    // 地板解析链（唯一解析点）：显式 query > 显式配置 > 校准值 > 默认常量
    const effectiveMinSimilarity = resolveMinSimilarity(
      query.minSimilarity,
      this.explicitMinSimilarity,
      this.calibratedFloorValue ?? undefined,
      DEFAULT_MIN_SIMILARITY,
    );
    const knobs = resolveRetrievalKnobs(
      effectiveMinSimilarity,
      query.minKeywordScore,
      undefined,
      this.defaultMinKeywordScore,
    );
    const q: MemoryQuery = { ...query, minSimilarity: knobs.minSimilarity, minKeywordScore: knobs.minKeywordScore };
    const outcome = await this.runRetrievePipeline(q);
    if (!q.landscapeGate) return outcome.entries;
    // 闸门计数（OP-RECALL-2 P2'，仅注入路径）：拦截记被丢 top1 样本（F1 定标数据）；
    // 闸未实际评估（地板空集/降级关键词）不计数（0 ≠ 未测不得混淆）
    if (outcome.dropped) {
      this.bumpGateStat('drop');
      this.recordLandscapeDropSample('landscape_drop', q.text ?? '', outcome.top1);
    } else if (outcome.entries.length > 0 && outcome.gateEvaluated) {
      this.bumpGateStat('pass');
    }
    // 回退重查（OP-RECALL-2 P2'）：闸判无主题且零产出才回退——锚点豁免有产出
    // = 有主题不回退；地板空集 = 闸未判决不回退（防「真新问题查不到就掺任务语料」）；
    // 回退材料为主查子集（含同文、薄应答组合）时重查无意义，不发起
    const fallbackText = q.fallbackQuery?.trim();
    const primaryText = q.text?.trim() ?? '';
    if (!outcome.dropped || outcome.entries.length > 0 || !fallbackText || primaryText.includes(fallbackText)) {
      return outcome.entries;
    }
    const retry = await this.runRetrievePipeline({ ...q, text: fallbackText, fallbackQuery: undefined });
    // 样本记所有被丢判决（F1 定标口径与主查一致）；计数按救回结果记
    if (retry.dropped) {
      this.recordLandscapeDropSample('landscape_fallback_drop', fallbackText, retry.top1);
    }
    if (retry.entries.length > 0) {
      this.bumpGateStat('fallback_pass');
    } else {
      this.bumpGateStat('fallback_drop');
    }
    return retry.entries;
  }

  /**
   * 单次检索管线（主查与回退重查共用同一路径）：embedding 双阶段 + 关键词降级。
   * `dropped`/`top1` 携带地形闸判决，供 retrieve() 记账与回退判定。
   */
  private async runRetrievePipeline(q: MemoryQuery): Promise<RetrieveOutcome> {
    if (this.embedding && q.text?.trim()) {
      await this.maybeBackfillEmbeddings();
      this.maybeScheduleCalibration();
      // embedding 路径：仅在 embed 硬失败时降级关键词；过不了相关性地板则宁缺返回空
      try {
        if (this.vecReady && this.vectorEngine !== 'js') {
          const viaVec = await this.vecRetrieveAsync(q);
          if (viaVec.entries.length > 0) return viaVec;
          // vec 命中为空：可能是 vec 表稀疏，继续 hybrid（仍用 embedding）；不走关键词填充
          const viaHybrid = await this.hybridRetrieve(q, { allowKeywordFallback: false });
          if (viaHybrid.entries.length > 0) return viaHybrid;
          // 双阶段皆空：**任一阶段实际判丢即判丢**（OR，不是「最后评估阶段」）——
          // vec 判丢而 hybrid 候选池稀疏无判决时，真实判决不得被稀疏池抹掉，回退机会
          // 随之保留（F5 二次判决边界，一次检索只记一份）；样本记判丢阶段 top1，
          // 皆判丢取后者
          return {
            entries: [],
            dropped: viaHybrid.dropped || viaVec.dropped,
            gateEvaluated: viaVec.gateEvaluated || viaHybrid.gateEvaluated,
            top1:
              (viaHybrid.dropped ? viaHybrid.top1 : null) ??
              (viaVec.dropped ? viaVec.top1 : null) ??
              viaHybrid.top1 ??
              viaVec.top1,
          };
        }
        return await this.hybridRetrieve(q, { allowKeywordFallback: false });
      } catch {
        // 降级关键词：闸未评估（gateEvaluated=false），不计 pass
        return { entries: await this.structuredRetrieve(q), dropped: false, top1: null, gateEvaluated: false };
      }
    }
    return { entries: await this.structuredRetrieve(q), dropped: false, top1: null, gateEvaluated: false };
  }

  private visibilityWhere(query: MemoryQuery): { sql: string; params: unknown[] } {
    const params: unknown[] = [];
    let sql = '';
    if (!query.includeDeleted) {
      sql += ' AND deleted = 0';
    }
    if (!query.includeShadow) {
      sql += ` AND (status IS NULL OR status != 'shadow')`;
    }
    if (query.status) {
      const list = Array.isArray(query.status) ? query.status : [query.status];
      sql += ` AND status IN (${list.map(() => '?').join(',')})`;
      params.push(...list);
    }
    return { sql, params };
  }

  /**
   * 检索侧的签名过滤（SQL 片段，作用于 `memories` 列）。
   *
   * 签名不符的向量与当前查询向量不在同一空间，余弦相似度没有意义——必须排除，
   * 否则会出现「换模型后每次检索都报 Vector dimensions must match」这类崩溃。
   *
   * @returns ` AND …` 片段（签名未启用时为空串）
   */
  private signatureFilterSql(): string {
    return this.embeddingSignature ? ' AND embedding_signature = ?' : '';
  }

  private signatureFilterParams(): unknown[] {
    return this.embeddingSignature ? [this.embeddingSignature] : [];
  }

  /** sqlite-vec KNN 检索（需先 embed 查询文本）；过相关性地板后按混合分排序 */
  private async vecRetrieveAsync(query: MemoryQuery): Promise<RetrieveOutcome> {
    if (!this.embedding || !this.vecReady) return { entries: [], dropped: false, top1: null, gateEvaluated: false };
    let queryVec: number[];
    try {
      queryVec = await this.embedding.embed(query.text);
    } catch {
      return { entries: [], dropped: false, top1: null, gateEvaluated: false };
    }

    const vis = this.visibilityWhere(query);
    const k = Math.max(query.limit ?? 10, 20);
    const minSim = query.minSimilarity ?? this.defaultMinSimilarity;
    const hits = searchMemoryVectors(
      this.db.raw,
      queryVec,
      k * 3,
      // vec 表本身不存签名；签名过滤落在 JOIN 的 memories 侧
      `${vis.sql}${this.signatureFilterSql()}`,
      [...vis.params, ...this.signatureFilterParams()],
    );

    const scored: Array<{ e: MemoryEntry; similarity: number }> = [];
    const nearMisses: Array<{ e: MemoryEntry; similarity: number }> = [];
    let top1: number | null = null;
    for (const hit of hits) {
      // vec0 distance_metric=cosine → distance ∈ [0,2]，similarity = 1 - distance
      const similarity = 1 - hit.distance;
      if (similarity < minSim) {
        // near-miss 带样本（地板下不参与结果，只作调参遥测；与过地板口径同过滤）
        if (
          nearMisses.length < MAX_NEAR_MISS_PER_RETRIEVE &&
          similarity >= minSim - this.nearMissDelta
        ) {
          const row = this.db.raw.prepare('SELECT * FROM memories WHERE id = ?').get(hit.id) as any;
          const candidate = row ? this.rowToEntry(row) : null;
          if (candidate && this.passesApplyFilters(candidate, query)) {
            nearMisses.push({ e: candidate, similarity });
          }
        }
        continue;
      }
      const row = this.db.raw.prepare('SELECT * FROM memories WHERE id = ?').get(hit.id) as any;
      if (!row) continue;
      const entry = this.rowToEntry(row);
      if (!this.passesApplyFilters(entry, query)) continue;
      scored.push({ e: entry, similarity });
      if (top1 === null || similarity > top1) top1 = similarity;
      if (scored.length >= (query.limit ?? 10) * 2) break;
    }
    if (scored.length === 0) {
      // 无过地板命中：兜底交还 hybrid（vec 表可能稀疏——upsert 失败的行只在
      // memories.embedding 里，签名合法故不进回填队列，KNN 永远看不见）。
      // 锚点旁路统一在 hybrid 收尾做，tier-2 结果不得在此短路稀疏兜底。
      // 遥测也留给 hybrid 记（同一次检索只记一份）。
      return { entries: [], dropped: false, top1: null, gateEvaluated: false };
    }
    const finished = this.finishScoredVector(query, scored);
    // F7 口径（OP-RECALL-2）：记账只记有产出**且未判丢**的检索——闸丢后锚点残余
    // 的产出不得把平带 top1 记进 floor_pass 分布桶/近 miss 比率分母（m1）
    if (finished.entries.length > 0 && !finished.dropped) {
      // 记账在确认产出之后：limit 截断为零的入参不得让 vec/hybrid 双记
      this.recordNearMisses(query, minSim, nearMisses);
      this.recordFloorPass(top1);
    }
    return { entries: finished.entries, dropped: finished.dropped, top1, gateEvaluated: true };
  }

  /**
   * 混合检索：SQL 预筛候选 → JS 余弦 topK → 相关性地板。
   * 命中不足 limit 时**不**用无关条目填充。
   * 锚点旁路（标识符硬匹配地板下再准入）是显式窄例外，见 finishScoredVector。
   * @param options.allowKeywordFallback - 仅 embed 硬失败场景允许；默认 false（宁缺）
   */
  private async hybridRetrieve(
    query: MemoryQuery,
    options?: { allowKeywordFallback?: boolean },
  ): Promise<RetrieveOutcome> {
    let queryVec: number[];
    try {
      queryVec = await this.embedding!.embed(query.text);
    } catch {
      // embedding 服务不可用：仅此时退回关键词（闸未评估）
      return { entries: await this.structuredRetrieve(query), dropped: false, top1: null, gateEvaluated: false };
    }
    const vis = this.visibilityWhere(query);
    const cap = this.candidateCap;
    const minSim = query.minSimilarity ?? this.defaultMinSimilarity;

    let sql = `SELECT id, type, content, source, confidence, importance, access_count, last_accessed_at, created_at, decay_factor, tags, embedding, status, channel, future_use, anchors, evidence, deleted, deleted_at, deleted_by, deleted_reason, deleted_meta, conflict_with, reinforced_at, as_of
       FROM memories WHERE embedding IS NOT NULL${vis.sql}${this.signatureFilterSql()}`;
    const params: unknown[] = [...vis.params, ...this.signatureFilterParams()];

    if (query.type) {
      const types = Array.isArray(query.type) ? query.type : [query.type];
      sql += ` AND type IN (${types.map(() => '?').join(',')})`;
      params.push(...types);
    }
    if (query.channel) {
      const ch = Array.isArray(query.channel) ? query.channel : [query.channel];
      sql += ` AND channel IN (${ch.map(() => '?').join(',')})`;
      params.push(...ch);
    }
    // 优先最近访问，截断候选池；完整排序仍由向量相似度完成
    sql += ' ORDER BY last_accessed_at DESC LIMIT ?';
    params.push(cap);

    const rows = this.db.raw.prepare(sql).all(...(params as never[])) as any[];

    const candidates = rows
      .map(r => {
        const emb = parseEmbedding(r.embedding);
        if (!emb) return null;
        return { embedding: emb, item: this.rowToEntry(r) };
      })
      .filter((c): c is NonNullable<typeof c> => c !== null);

    // searchTopK 的 maxDistance 放宽到 near-miss 带下沿：地板下条目只作遥测样本
    const vectorResults = searchTopK(
      queryVec,
      candidates,
      Math.min(candidates.length, Math.max(50, (query.limit ?? 10) * 5)),
      1 - (minSim - Math.max(0, this.nearMissDelta)),
    );
    const scored: Array<{ e: MemoryEntry; similarity: number }> = [];
    const nearMisses: Array<{ e: MemoryEntry; similarity: number }> = [];
    let top1: number | null = null;
    for (const r of vectorResults) {
      const similarity = 1 - r.distance;
      if (similarity >= minSim) {
        if (!this.passesApplyFilters(r.item, query)) continue;
        scored.push({ e: r.item, similarity });
        if (top1 === null || similarity > top1) top1 = similarity;
      } else if (
        nearMisses.length < MAX_NEAR_MISS_PER_RETRIEVE &&
        similarity >= minSim - this.nearMissDelta
      ) {
        // 与过地板口径同过滤：显式检索的 type/channel/min* 过滤不改变 near-miss 总体
        if (this.passesApplyFilters(r.item, query)) nearMisses.push({ e: r.item, similarity });
      }
    }
    this.recordNearMisses(query, minSim, nearMisses);

    // 有相关命中则只返回这些（宁缺毋滥，不回填关键词噪声）；锚点旁路在收尾内做
    const finished = this.finishScoredVector(query, scored);
    const gateEvaluated = scored.length > 0;
    if (finished.entries.length > 0) {
      // 与 vec 路径同口径（OP-RECALL-2 F7/m1）：floor_pass 只记有产出**且未判丢**
      // 的检索，地形闸丢弃（含锚点残余）不得计入「过地板」分布桶
      if (!finished.dropped) this.recordFloorPass(top1);
      return { entries: finished.entries, dropped: finished.dropped, top1, gateEvaluated };
    }
    // 地板之下零命中：默认不降级关键词，避免「向量说无关、关键词硬填」；
    // 地形闸丢弃同样不得降级关键词硬填（宁缺勿噪）
    if (!finished.dropped && options?.allowKeywordFallback) {
      return { entries: await this.structuredRetrieve(query), dropped: false, top1: null, gateEvaluated: false };
    }
    return { entries: [], dropped: finished.dropped, top1, gateEvaluated };
  }

  private structuredRetrieve(query: MemoryQuery): Promise<MemoryEntry[]> {
    let sql = 'SELECT * FROM memories WHERE 1=1';
    const params: any[] = [];

    const vis = this.visibilityWhere(query);
    sql += vis.sql;
    params.push(...vis.params);

    if (query.type) {
      const types = Array.isArray(query.type) ? query.type : [query.type];
      sql += ` AND type IN (${types.map(() => '?').join(',')})`;
      params.push(...types);
    }

    if (query.channel) {
      const ch = Array.isArray(query.channel) ? query.channel : [query.channel];
      sql += ` AND channel IN (${ch.map(() => '?').join(',')})`;
      params.push(...ch);
    }

    if (query.minConfidence !== undefined) {
      sql += ' AND confidence >= ?';
      params.push(query.minConfidence);
    }

    if (query.minImportance !== undefined) {
      sql += ' AND importance >= ?';
      params.push(query.minImportance);
    }

    const tokens = tokenizeKeywordDetail(query.text);
    const like = buildKeywordLikeSql(tokens.all);
    if (like.sql) {
      sql += like.sql;
      params.push(...like.params);
    }

    const rows = this.db.raw.prepare(sql).all(...(params as never[])) as any[];
    const entries = rows.map(r => this.rowToEntry(r));
    const filtered = this.filterByTags(entries, query);

    const minKeyword = query.minKeywordScore ?? this.defaultMinKeywordScore;
    if (tokens.all.length > 0) {
      const scored = filtered
        .map((e) => ({
          e,
          score: scoreKeywordFields(
            {
              content: e.content,
              tags: e.tags,
              futureUse: e.futureUse,
              anchors: e.anchors,
              evidence: e.evidence,
            },
            tokens,
          ),
        }))
        .filter((s) => s.score >= minKeyword);

      scored.sort((a, b) => {
        const rankA = a.score * 10 + qualityScore(a.e);
        const rankB = b.score * 10 + qualityScore(b.e);
        return rankB - rankA;
      });

      const limit = query.limit ?? 10;
      const results = scored.slice(0, limit).map((s) => s.e);
      if (query.updateAccess !== false) {
        const now = Date.now();
        const stmt = this.db.raw.prepare(
          'UPDATE memories SET access_count = access_count + 1, last_accessed_at = ? WHERE id = ?'
        );
        for (const entry of results) {
          stmt.run(now, entry.id);
        }
      }
      return Promise.resolve(results);
    }

    // 无检索词：仅结构过滤时浏览；禁止空 query 扫全库
    if (!hasStructuralFilter(query)) return Promise.resolve([]);
    filtered.sort((a, b) => qualityScore(b) - qualityScore(a));
    return Promise.resolve(this.limitAndUpdate(filtered, query));
  }

  /** 单条结构化过滤（向量路径逐条判断） */
  private passesApplyFilters(entry: MemoryEntry, query: MemoryQuery): boolean {
    return this.applyFilters([entry], query).length > 0;
  }

  /** 与 InMemory 对齐：tags 交集过滤 */
  private filterByTags(entries: MemoryEntry[], query: MemoryQuery): MemoryEntry[] {
    if (!query.tags || query.tags.length === 0) return entries;
    return entries.filter((e) => query.tags!.some((t) => e.tags?.includes(t)));
  }

  private applyFilters(entries: MemoryEntry[], query: MemoryQuery): MemoryEntry[] {
    let results = entries;

    if (query.type) {
      const types = Array.isArray(query.type) ? query.type : [query.type];
      results = results.filter(e => types.includes(e.type));
    }

    if (query.channel) {
      const ch = Array.isArray(query.channel) ? query.channel : [query.channel];
      results = results.filter((e) => (e.channel ? ch.includes(e.channel) : false));
    }

    if (query.minConfidence !== undefined) {
      results = results.filter(e => e.confidence >= query.minConfidence!);
    }

    if (query.minImportance !== undefined) {
      results = results.filter(e => e.importance >= query.minImportance!);
    }

    return this.filterByTags(results, query);
  }

  /**
   * 向量命中收尾：锚点旁路（排序加成 + 地板下再准入）→ 分层排序截断。
   *
   * 旁路语义（OP-RECALL-1 P1，`anchor-match.ts`）：
   * 1. 已过地板且锚点硬命中 → 排序相似度 + `anchorRankBoost`（封顶 1）；
   * 2. 地板下/无向量但锚点硬命中 → 再准入第二层（上限 `anchorBypassLimit`，
   *    多锚点命中优先、其次质量分），排序在全部向量命中之后。
   *
   * 这是**检索旁路**而非关键词回填：只认 `anchors` 字段的整 token 序列/中文子串
   * 硬命中，正文关键词重叠照旧受相关性地板约束。
   */
  private finishScoredVector(
    query: MemoryQuery,
    scored: Array<{ e: MemoryEntry; similarity: number }>,
  ): { entries: MemoryEntry[]; dropped: boolean } {
    const admitCap = Math.max(0, this.anchorBypassLimit);
    const anchorScanOn = this.anchorBypassEnabled && !!query.text?.trim();
    const hits = anchorScanOn ? this.anchorHitMap(query) : new Map<string, string[]>();
    // L2 地形闸（OP-RECALL-2，注入路径开启）：top-K 平坦且未到强命中水位 =
    // 查询在本语料无区分力 → 丢弃向量命中。**锚点硬命中豁免即无损**：
    // 带硬证据的条目留在向量层，不降级 tier-2 受 admitCap 截断（spec §3）
    const gateDropped =
      query.landscapeGate === true && shouldDropFlatLandscape(scored.map((s) => s.similarity));
    const vectorTier = gateDropped ? scored.filter((s) => hits.has(s.e.id)) : scored;
    if (!anchorScanOn || (admitCap <= 0 && this.anchorRankBoost <= 0)) {
      return { entries: this.sortLimitScored(vectorTier, query), dropped: gateDropped };
    }
    if (hits.size === 0) return { entries: this.sortLimitScored(vectorTier, query), dropped: gateDropped };

    // 过地板的锚点命中：排序加成（与再准入上限解耦——limit=0 只关再准入）
    const scoredIds = new Set(vectorTier.map((s) => s.e.id));
    const boosted =
      this.anchorRankBoost > 0
        ? vectorTier.map((s) =>
            hits.has(s.e.id)
              ? { e: s.e, similarity: Math.min(1, s.similarity + this.anchorRankBoost) }
              : s,
          )
        : vectorTier;
    if (admitCap <= 0) return { entries: this.sortLimitScored(boosted, query), dropped: gateDropped };

    const admits: Array<{ e: MemoryEntry; anchorHits: number; matched: string[] }> = [];
    for (const [id, anchors] of hits) {
      if (scoredIds.has(id)) continue;
      const row = this.db.raw.prepare('SELECT * FROM memories WHERE id = ?').get(id) as any;
      if (!row) continue;
      const e = this.rowToEntry(row);
      if (!this.passesApplyFilters(e, query)) continue;
      admits.push({ e, anchorHits: anchors.length, matched: anchors });
    }
    // 确定性排序：锚点命中数 → 质量分 → id（满上限时保留哪几条不得随行序漂移）
    admits.sort(
      (a, b) =>
        b.anchorHits - a.anchorHits ||
        qualityScore(b.e) - qualityScore(a.e) ||
        (a.e.id < b.e.id ? -1 : a.e.id > b.e.id ? 1 : 0),
    );
    const tier2 = admits.slice(0, admitCap);
    if (tier2.length > 0) {
      // 旁路触发遥测（admit ≠ delivered：limit 截断后仍计 admit，观测的是准入面）：
      // 锚点只记哈希（误触发可归因到锚点而不暴露原文），查询记 token 数不记全文
      const tokenCount = anchorQueryTokens(query.text ?? '').length;
      this.recordRecallTelemetry(
        'anchor_bypass',
        tier2.map((t) => ({
          entryId: t.e.id,
          query: '',
          similarity: null,
          floor: null,
          anchorHash: createHash('sha256').update(t.matched.join('\u0000')).digest('hex').slice(0, 16),
          tokenCount,
        })),
      );
    }
    return { entries: this.sortLimitScored(boosted, query, tier2), dropped: gateDropped };
  }

  /**
   * 查询对活条目 `anchors` 的精确命中扫描（独立 SQL，不经向量候选池截断）。
   *
   * 只认 anchors 字段的标识符硬匹配（见 `anchor-match.ts`）；行级 JSON 解析
   * 失败（历史残片）跳过，不做模糊兜底。
   *
   * @returns id → 命中锚点列表（仅含有命中的行）
   */
  private anchorHitMap(query: MemoryQuery): Map<string, string[]> {
    const text = query.text?.trim();
    const out = new Map<string, string[]>();
    if (!text) return out;
    const vis = this.visibilityWhere(query);
    const rows = this.db.raw
      .prepare(
        `SELECT id, anchors FROM memories WHERE anchors IS NOT NULL AND anchors != '' AND anchors != '[]'${vis.sql}`,
      )
      .all(...(vis.params as never[])) as Array<{ id: string; anchors: string }>;
    for (const row of rows) {
      let anchors: unknown;
      try {
        anchors = JSON.parse(row.anchors);
      } catch {
        continue;
      }
      const hit = matchedAnchors(text, Array.isArray(anchors) ? (anchors as string[]) : []);
      if (hit.length > 0) out.set(row.id, hit);
    }
    return out;
  }

  /** 向量命中：similarity 参与排序（禁止仅按 quality 顶掉贴题条目）；tier2 排全部向量命中之后 */
  private sortLimitScored(
    scored: Array<{ e: MemoryEntry; similarity: number }>,
    query: MemoryQuery,
    tier2: Array<{ e: MemoryEntry; anchorHits: number }> = [],
  ): MemoryEntry[] {
    const w = this.similarityWeight;
    scored.sort((a, b) => {
      const rankA = blendRank(a.similarity, qualityScore(a.e), w);
      const rankB = blendRank(b.similarity, qualityScore(b.e), w);
      return rankB - rankA;
    });
    return this.limitAndUpdate(
      [...scored.map((s) => s.e), ...tier2.map((t) => t.e)],
      query,
    );
  }

  private limitAndUpdate(entries: MemoryEntry[], query: MemoryQuery): MemoryEntry[] {
    const limit = query.limit ?? 10;
    const results = entries.slice(0, limit);

    if (query.updateAccess !== false) {
      const now = Date.now();
      const stmt = this.db.raw.prepare(
        'UPDATE memories SET access_count = access_count + 1, last_accessed_at = ? WHERE id = ?'
      );
      for (const entry of results) {
        stmt.run(now, entry.id);
      }
    }

    return results;
  }

  /**
   * 回填缺失 embedding（历史数据 / 关键词时代写入）。
   *
   * @param limit - 单次最大处理条数（默认 200）
   * @returns 成功回填条数
   */
  async backfillEmbeddings(limit = 200): Promise<number> {
    if (!this.embedding) return 0;

    const rows = this.db.raw.prepare(`
      SELECT id, type, content, tags, future_use, anchors, evidence, embedding
      FROM memories
      WHERE deleted = 0 AND (${this.backfillPredicate()})
      ORDER BY last_accessed_at DESC
      LIMIT ?
    `).all(...(this.backfillParams(limit) as never[])) as any[];

    let ok = 0;
    for (const row of rows) {
      try {
        const text = this.embedText({
          type: row.type,
          content: row.content,
          tags: row.tags ? JSON.parse(row.tags) : [],
          futureUse: row.future_use ?? undefined,
          anchors: row.anchors ? JSON.parse(row.anchors) : [],
          evidence: row.evidence ?? undefined,
        });
        const vec = await this.embedding.embed(text);
        const serialized = serializeEmbedding(vec);
        this.db.raw.prepare('UPDATE memories SET embedding = ?, embedding_signature = ? WHERE id = ?').run(
          serialized,
          this.embeddingSignature,
          row.id,
        );
        if (this.vecReady) upsertMemoryVector(this.db.raw, row.id, vec);
        ok++;
      } catch {
        // 单条失败不中断批量
      }
    }
    return ok;
  }

  /**
   * 回填选择条件：缺向量，或向量产自另一个空间（换模型/端点/维度）。
   *
   * 签名未启用（null）时只选缺向量的行——无法判定空间时保持旧行为，
   * 宁可少重建也不把仍然可比的向量当垃圾重算。
   */
  private backfillPredicate(): string {
    const base = "embedding IS NULL OR embedding = ''";
    if (!this.embeddingSignature) return base;
    return `${base} OR embedding_signature IS NULL OR embedding_signature <> ?`;
  }

  /**
   * 回填参数：签名启用时补一个占位符（作用于 backfillPredicate 的 `<> ?`）。
   */
  private backfillParams(limit: number): unknown[] {
    return this.embeddingSignature ? [this.embeddingSignature, limit] : [limit];
  }

  /**
   * 推进向量重建（分批，过程中让出事件循环）。
   *
   * 换模型后待重嵌条目可能远多于单批上限；只有「跑一批就收工」会让超出部分
   * 永远不合格（旧实现正是如此：置 false 后不再续排）。这里跑完一批继续下一批，
   * 直到无进展（全部失败时立刻停，避免热循环）或达到本次批次上限。
   *
   * @param maxBatches - 本次最多推进几批（检索路径取 1 以免拖慢会话）
   * @returns 实际成功回填条数
   */
  private async runBackfillLoop(maxBatches: number): Promise<number> {
    if (!this.embedding || this.backfillRunning) return 0;
    this.backfillRunning = true;
    let total = 0;
    try {
      for (let i = 0; i < maxBatches; i++) {
        const filled = await this.backfillEmbeddings(MemoryBackfill.BATCH_SIZE);
        total += filled;
        // 无进展（例如全部失败）立即停：否则 remaining>0 会变成死循环
        if (filled === 0) break;
      }
      // 还有缺口就留给下一次（检索续排 / 下次加载），不在这里无限跑
      this.embeddingBackfillScheduled = this.pendingEmbeddingCount() > 0;
    } catch {
      // 回填失败不影响主流程；保留 scheduled 以便下次续排
      this.embeddingBackfillScheduled = true;
    } finally {
      this.backfillRunning = false;
    }
    return total;
  }

  /** 检索路径：只推进一批，避免把一次会话拖成长时间的 embedding 批量调用 */
  private async maybeBackfillEmbeddings(): Promise<void> {
    if (!this.embedding) return;
    // 不只看一次性标志位：只要仍有积压，每次检索都继续推进下一批，
    // 否则超过单批上限的条目会永远停在第 100 条之后。
    if (!this.embeddingBackfillScheduled && this.pendingEmbeddingCount() === 0) return;
    await this.runBackfillLoop(1);
  }

  /**
   * Agent 加载即开始重建（不阻塞加载）。
   *
   * 由构造器调用：换模型后重启，agent 一被装配就推进，不必等第一次检索。
   * 后台批次上限高于检索路径，因为它不占会话时延。
   */
  startBackgroundBackfill(): void {
    if (!this.embedding) return;
    this.embeddingBackfillScheduled = true;
    void this.runBackfillLoop(MemoryBackfill.MAX_BATCHES_BG);
  }

  /**
   * 等待在途回填结束（测试与优雅停机用）。
   *
   * 没有任何回填在跑时立即 resolve。
   */
  async whenBackfillSettled(): Promise<void> {
    while (this.backfillRunning) {
      await new Promise((resolve) => setTimeout(resolve, 5));
    }
  }

  /**
   * 待重嵌条数（签名不符或缺向量）。
   *
   * 换模型后 UI 需要告诉用户「有多少条目要重建」——这是可展示的事实，
   * 不是内部估算：条件与 backfillPredicate 同源。
   */
  pendingEmbeddingCount(): number {
    if (!this.embedding) return 0;
    const params = this.embeddingSignature ? [this.embeddingSignature] : [];
    const row = this.db.raw
      .prepare(`SELECT COUNT(*) AS n FROM memories WHERE deleted = 0 AND (${this.backfillPredicate()})`)
      .get(...(params as never[])) as { n?: number } | undefined;
    return Number(row?.n ?? 0);
  }

  async get(id: string): Promise<MemoryEntry | null> {
    const row = this.db.raw.prepare('SELECT * FROM memories WHERE id = ?').get(id) as any;
    return row ? this.rowToEntry(row) : null;
  }

  // ── 召回地板校准（OP-RECALL-1 P2；规格 arch/recall-relevance-gate.md §3.1）──

  /** 当前生效的校准地板（未校准/关闭/无 embedding 时 null） */
  get calibratedRecallFloor(): number | null {
    return this.calibratedFloorValue;
  }

  /** 读取当前签名的校准地板 */
  private loadCalibrationFloor(): number | null {
    const record = this.loadCalibrationRecord();
    return record && record.sampleCount > 0 ? record.floor : null;
  }

  private loadCalibrationRecord(): RecallFloorCalibration | null {
    if (!this.calibrationEnabled) return null;
    try {
      const row = this.db.raw
        .prepare(
          'SELECT * FROM recall_floor_calibration WHERE signature = ? AND query_set_version = ?',
        )
        .get(this.embeddingSignature ?? '', this.calibrationVersion) as any;
      if (!row) return null;
      return {
        signature: row.signature,
        querySetVersion: row.query_set_version,
        corpusSize: row.corpus_size,
        quantile: row.quantile,
        floor: row.floor,
        p99: row.p99,
        mean: row.mean,
        sampleCount: row.sample_count,
        computedAt: row.computed_at,
      };
    } catch {
      return null;
    }
  }

  /**
   * 校准陈旧判定（换签名 / 换题库 / 换分位 / 语料变化 ≥ 倍率 / 超有效期）。
   *
   * 无记录时短路径返回（不付 COUNT 成本）；辅助检查不得抛错打断检索。
   *
   * @returns 是否陈旧与触发原因；校准关闭或无 embedding 时不陈旧
   */
  calibrationStaleStatus(): { stale: boolean; reason?: 'missing' | 'signature' | 'query_set' | 'quantile' | 'size' | 'age' } {
    if (!this.embedding || !this.calibrationEnabled) return { stale: false };
    try {
      const record = this.loadCalibrationRecord();
      if (!record) return { stale: true, reason: 'missing' };
      return isCalibrationStale(record, {
        signature: this.embeddingSignature ?? '',
        querySetVersion: this.calibrationVersion,
        quantile: this.calibrationQuantile,
        corpusSize: this.liveCalibrationCorpusSize(),
        now: Date.now(),
        maxAgeDays: this.calibrationMaxAgeDays,
        sizeChangeRatio: this.calibrationSizeRatio,
      });
    } catch {
      // 校准是辅助面：任何异常按「不陈旧」处理，不得打断检索
      return { stale: false };
    }
  }

  /** 活语料规模（校准总体：未软删、非 shadow、当前签名、有向量） */
  private liveCalibrationCorpusSize(): number {
    const sql = `SELECT COUNT(*) AS n FROM memories WHERE deleted = 0 AND (status IS NULL OR status != 'shadow') AND embedding IS NOT NULL AND embedding != ''${this.signatureFilterSql()}`;
    const row = this.db.raw
      .prepare(sql)
      .get(...(this.signatureFilterParams() as never[])) as { n?: number } | undefined;
    return Number(row?.n ?? 0);
  }

  /**
   * 校准语料扫描：分批 keyset 推进（每批让出事件循环），对每条查询向量维护
   * running max——不整库载入内存、不长期占住事件循环。
   *
   * 语料总体 = 活条目（未软删、非 shadow、当前签名）的向量；**不走 vec 索引**
   * （vec 表可能稀疏，KNN 求 max 会漏行低估噪声带）。维度不符/空向量跳过——
   * 单条坏行不得让整次校准失败。
   */
  private async scanCalibrationMaxima(
    queryVecs: number[][],
  ): Promise<{ maxima: number[]; corpusSize: number }> {
    const expectedDim = queryVecs[0]?.length ?? this.embedding?.dimensions ?? 0;
    const maxima = new Array(queryVecs.length).fill(-Infinity);
    const pred = `deleted = 0 AND (status IS NULL OR status != 'shadow') AND embedding IS NOT NULL AND embedding != ''${this.signatureFilterSql()}`;
    const sigParams = this.signatureFilterParams() as never[];
    const BATCH = 500;
    let lastId = '';
    let corpusSize = 0;
    for (;;) {
      const rows = this.db.raw
        .prepare(`SELECT id, embedding FROM memories WHERE id > ? AND ${pred} ORDER BY id LIMIT ?`)
        .all(lastId, ...(sigParams as never[]), BATCH) as Array<{ id: string; embedding: string }>;
      if (rows.length === 0) break;
      for (const row of rows) {
        lastId = row.id;
        const vec = parseEmbedding(row.embedding);
        if (!vec || (expectedDim > 0 && vec.length !== expectedDim)) continue;
        corpusSize++;
        for (let i = 0; i < queryVecs.length; i++) {
          const s = cosineSimilarity(queryVecs[i], vec);
          if (s > maxima[i]) maxima[i] = s;
        }
      }
      if (rows.length < BATCH) break;
      await new Promise((resolve) => setImmediate(resolve));
    }
    return { maxima, corpusSize };
  }

  /**
   * 计算并持久化校准地板（steward 批任务与惰性触发共用；在途请求合并）。
   *
   * 统计口径：无关题库逐条求「对活语料的最大余弦」，取分位为地板（null 侧控 FP；
   * 正例召回由锚点旁路 + 显式搜索承担）。题库嵌入按签名缓存——语料增长触发的
   * 重算是纯本地点积，零嵌入 API 调用。
   *
   * @returns 校准记录；无 embedding / 校准关闭 / 语料不足 / 样本不足时 null（不写记录）
   */
  computeRecallFloor(): Promise<RecallFloorCalibration | null> {
    if (this.calibrationInFlight) return this.calibrationInFlight;
    this.calibrationInFlight = this.doComputeRecallFloor().finally(() => {
      this.calibrationInFlight = null;
    });
    return this.calibrationInFlight;
  }

  private async doComputeRecallFloor(): Promise<RecallFloorCalibration | null> {
    if (!this.embedding || !this.calibrationEnabled) return null;
    if (this.liveCalibrationCorpusSize() < this.calibrationMinCorpus) return null;
    const queryVecs = await this.calibrationQueryEmbeddings();
    const { maxima, corpusSize } = await this.scanCalibrationMaxima(queryVecs);
    if (corpusSize < this.calibrationMinCorpus) return null;
    const stats = computeFloorFromScores(
      maxima.filter((m) => Number.isFinite(m)),
      this.calibrationQuantile,
    );
    if (!stats) return null;
    const record: RecallFloorCalibration = {
      signature: this.embeddingSignature ?? '',
      querySetVersion: this.calibrationVersion,
      corpusSize,
      quantile: this.calibrationQuantile,
      computedAt: Date.now(),
      ...stats,
    };
    this.db.raw
      .prepare(
        `INSERT OR REPLACE INTO recall_floor_calibration
         (signature, query_set_version, corpus_size, quantile, floor, p99, mean, sample_count, computed_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      )
      .run(
        record.signature,
        record.querySetVersion,
        record.corpusSize,
        record.quantile,
        record.floor,
        record.p99,
        record.mean,
        record.sampleCount,
        record.computedAt,
      );
    this.calibratedFloorValue = record.floor;
    return record;
  }

  /** 题库嵌入（按签名缓存；单条失败跳过该样本，不静默丢批） */
  private async calibrationQueryEmbeddings(): Promise<number[][]> {
    const sig = this.embeddingSignature ?? '';
    const cached = new Map<number, number[]>();
    const rows = this.db.raw
      .prepare(
        'SELECT idx, embedding FROM recall_calibration_queries WHERE signature = ? AND query_set_version = ?',
      )
      .all(sig, this.calibrationVersion) as Array<{ idx: number; embedding: string }>;
    for (const row of rows) {
      const vec = parseEmbedding(row.embedding);
      if (vec) cached.set(row.idx, vec);
    }
    const missing: number[] = [];
    for (let i = 0; i < this.calibrationQueries.length; i++) {
      if (!cached.has(i)) missing.push(i);
    }
    if (missing.length > 0) {
      const CHUNK = 32;
      const insert = this.db.raw.prepare(
        'INSERT OR REPLACE INTO recall_calibration_queries (signature, query_set_version, idx, embedding) VALUES (?, ?, ?, ?)',
      );
      for (let i = 0; i < missing.length; i += CHUNK) {
        const idxs = missing.slice(i, i + CHUNK);
        let vectors: number[][] = [];
        try {
          vectors = await this.embedding!.embedBatch(idxs.map((idx) => this.calibrationQueries[idx]));
        } catch {
          // 批量硬失败：本批样本全缺，分数样本相应变少（不足下限则不写记录）
          vectors = [];
        }
        for (let j = 0; j < idxs.length; j++) {
          const vec = vectors[j];
          // 空槽（单条失败）与维度异常都不作样本：宁缺，不写假数据
          if (!vec || vec.length === 0) continue;
          if (this.embedding!.dimensions > 0 && vec.length !== this.embedding!.dimensions) continue;
          cached.set(idxs[j], vec);
          insert.run(sig, this.calibrationVersion, idxs[j], serializeEmbedding(vec));
        }
      }
    }
    return [...cached.entries()].sort((a, b) => a[0] - b[0]).map(([, v]) => v);
  }

  /**
   * 惰性推进校准：陈旧即 fire-and-forget 重算；检索永不阻塞在校准上。
   *
   * - 失败退避（{@link CALIBRATION_RETRY_BACKOFF_MS}）：embedding 故障期不得
   *   每检索重打全量题库；
   * - 跨实例刷新：另一实例（gateway/CLI 共库）写入的新记录在这里被采用；
   * - 辅助面异常不打断检索。
   */
  private maybeScheduleCalibration(): void {
    if (!this.autoCalibration || !this.embedding || !this.calibrationEnabled) return;
    try {
      const record = this.loadCalibrationRecord();
      if (record && record.sampleCount > 0 && record.floor !== this.calibratedFloorValue) {
        this.calibratedFloorValue = record.floor;
      }
      const status = this.calibrationStaleStatus();
      if (!status.stale) return;
      const now = Date.now();
      if (now - this.calibrationLastAttemptAt < CALIBRATION_RETRY_BACKOFF_MS) return;
      this.calibrationLastAttemptAt = now;
      void this.computeRecallFloor().catch((err) => {
        // fail-loud 一次（退避限制音量）：校准失败会让地板停在现有值，运维侧必须可见
        console.warn(
          `[memory] recall floor calibration failed (retry in ${CALIBRATION_RETRY_BACKOFF_MS / 60_000}min):`,
          err,
        );
      });
    } catch {
      // 辅助面异常不打断检索
    }
  }

  // ── 召回遥测（OP-RECALL-1 P3；本地计量 + 轮转，永不进 Memory/Cognition）──

  /**
   * near-miss / 旁路样本落盘（query 截断 200 字；每类轮转至 {@link RECALL_TELEMETRY_CAP_PER_KIND}
   * 且 {@link RECALL_TELEMETRY_TTL_MS} 过期）。
   *
   * 计量面失败不影响检索，但**必须可见**：首次失败 warn 一次（0 与「没测到」不得混淆）。
   */
  private recordRecallTelemetry(
    kind: 'near_miss' | 'anchor_bypass' | 'landscape_drop' | 'landscape_fallback_drop',
    rows: Array<{
      entryId?: string;
      query: string;
      similarity: number | null;
      floor: number | null;
      anchorHash?: string;
      tokenCount?: number;
    }>,
  ): void {
    if (rows.length === 0) return;
    try {
      const insert = this.telemetryStmt(
        'INSERT INTO recall_telemetry (kind, entry_id, query_text, similarity, floor, anchor_hash, token_count, signature, created_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)',
      );
      const now = Date.now();
      for (const row of rows) {
        insert.run(
          kind,
          row.entryId ?? null,
          row.query.slice(0, 200),
          row.similarity,
          row.floor,
          row.anchorHash ?? null,
          row.tokenCount ?? null,
          this.embeddingSignature ?? '',
          now,
        );
      }
      this.telemetryStmt(
        'DELETE FROM recall_telemetry WHERE kind = ? AND (created_at < ? OR id NOT IN (SELECT id FROM recall_telemetry WHERE kind = ? ORDER BY id DESC LIMIT ?))',
      ).run(kind, now - RECALL_TELEMETRY_TTL_MS, kind, RECALL_TELEMETRY_CAP_PER_KIND);
    } catch (err) {
      this.warnTelemetryFailureOnce(err);
    }
  }

  /** 计量面失败 fail-loud 一次（进程内不重复刷屏；0 ≠ 未知必须可辨） */
  private warnTelemetryFailureOnce(err: unknown): void {
    if (this.telemetryWarned) return;
    this.telemetryWarned = true;
    console.warn('[memory] recall telemetry write failed (further failures suppressed):', err);
  }

  private telemetryStmt(sql: string): ReturnType<AgentDatabase['raw']['prepare']> {
    let stmt = this.telemetryStmtCache.get(sql);
    if (!stmt) {
      stmt = this.db.raw.prepare(sql);
      this.telemetryStmtCache.set(sql, stmt);
    }
    return stmt;
  }

  /** near-miss：[floor−δ, floor) 落选条目记为调参样本（OP 定义的 near-miss 采样） */
  private recordNearMisses(
    query: MemoryQuery,
    minSim: number,
    items: Array<{ e: MemoryEntry; similarity: number }>,
  ): void {
    // floor=0 的显式浏览没有 near-miss 语义（带宽是 [−δ, 0)，只产噪声）
    if (items.length === 0 || this.nearMissDelta <= 0 || minSim <= 0) return;
    this.recordRecallTelemetry(
      'near_miss',
      items.map((s) => ({
        entryId: s.e.id,
        query: query.text ?? '',
        similarity: s.similarity,
        floor: minSim,
      })),
    );
  }

  /** floor_pass 分布桶聚合（top-1 余弦直方图，按签名分域；等宽十分箱取下沿） */
  private recordFloorPass(top1: number | null): void {
    if (top1 === null || !Number.isFinite(top1)) return;
    try {
      const clamped = Math.min(1, Math.max(0, top1));
      const bucket = (Math.floor(clamped * 10) / 10).toFixed(1);
      this.telemetryStmt(
        'INSERT INTO recall_floor_pass_buckets (signature, bucket, count) VALUES (?, ?, 1) ON CONFLICT(signature, bucket) DO UPDATE SET count = count + 1',
      ).run(this.embeddingSignature ?? '', bucket);
    } catch (err) {
      this.warnTelemetryFailureOnce(err);
    }
  }

  /**
   * 闸门计数（OP-RECALL-2 P2'，单调累计，按签名分域）。
   * kind 语义：`pass`=闸**实际评估**、放行且有产出（降级关键词/地板空集不计——0 ≠ 未测）；
   * `drop`=闸拦截（含锚点豁免残余情形）；`fallback_pass`=回退重查救回；
   * `fallback_drop`=回退未救回。计量面失败不影响检索，但必须可见（warn 一次）。
   */
  private bumpGateStat(kind: 'pass' | 'drop' | 'fallback_pass' | 'fallback_drop'): void {
    try {
      this.telemetryStmt(
        'INSERT INTO recall_gate_stats (signature, kind, count) VALUES (?, ?, 1) ON CONFLICT(signature, kind) DO UPDATE SET count = count + 1',
      ).run(this.embeddingSignature ?? '', kind);
    } catch (err) {
      this.warnTelemetryFailureOnce(err);
    }
  }

  /**
   * 被丢 top1 样本落盘（F1 常量定标数据源）：沿用 recall_telemetry 姿态
   * （query 截 200 字、每类 ≤1000 条、30 天 TTL）。
   * 注意：样本记**所有**被丢判决（含锚点残余形态，query 或带标识符）；
   * 做 ε 定标时注意该混入（n5）。
   */
  private recordLandscapeDropSample(
    kind: 'landscape_drop' | 'landscape_fallback_drop',
    text: string,
    top1: number | null,
  ): void {
    if (top1 === null || !Number.isFinite(top1)) return;
    this.recordRecallTelemetry(kind, [{ query: text, similarity: top1, floor: null }]);
  }

  /**
   * 召回遥测汇总（steward 报告面；只读）。
   *
   * @param opts.sinceMs - 只计该时刻之后的样本（分布桶为全量累计）
   */
  recallTelemetryStats(opts?: { sinceMs?: number }): {
    nearMiss: number;
    anchorBypass: number;
    floorPassBuckets: Array<{ signature: string; bucket: string; count: number }>;
    writeFailed: boolean;
  } {
    const since = opts?.sinceMs ?? 0;
    const count = (kind: string): number => {
      try {
        const row = this.telemetryStmt(
          'SELECT COUNT(*) AS n FROM recall_telemetry WHERE kind = ? AND created_at >= ?',
        ).get(kind, since) as { n?: number } | undefined;
        return Number(row?.n ?? 0);
      } catch {
        return 0;
      }
    };
    let floorPassBuckets: Array<{ signature: string; bucket: string; count: number }> = [];
    try {
      floorPassBuckets = this.telemetryStmt(
        'SELECT signature, bucket, count FROM recall_floor_pass_buckets ORDER BY signature, bucket',
      ).all() as Array<{ signature: string; bucket: string; count: number }>;
    } catch {
      floorPassBuckets = [];
    }
    return {
      nearMiss: count('near_miss'),
      anchorBypass: count('anchor_bypass'),
      floorPassBuckets,
      writeFailed: this.telemetryWarned,
    };
  }

  /**
   * 闸门计数汇总（OP-RECALL-2 P2'；只读，单调累计）。
   *
   * kind 语义：`pass`=闸放行且有产出；`drop`=闸拦截（含锚点豁免残余）；
   * `fallback_pass`=回退重查救回；`fallback_drop`=回退未救回。
   * F1 常量定标辅以 `recall_telemetry` 的 `landscape_drop*` 被丢 top1 样本。
   */
  recallGateStats(): {
    pass: number;
    drop: number;
    fallbackPass: number;
    fallbackDrop: number;
    bySignature: Array<{ signature: string; kind: string; count: number }>;
    writeFailed: boolean;
    readFailed: boolean;
  } {
    let rows: Array<{ signature: string; kind: string; count: number }> = [];
    let readFailed = false;
    try {
      rows = this.telemetryStmt(
        'SELECT signature, kind, count FROM recall_gate_stats ORDER BY signature, kind',
      ).all() as Array<{ signature: string; kind: string; count: number }>;
    } catch {
      // 读失败必须与「从未有数据」可区分（0 ≠ 未测）：置 readFailed，不静默归零
      rows = [];
      readFailed = true;
    }
    const sum = (kind: string): number =>
      rows.filter((r) => r.kind === kind).reduce((acc, r) => acc + r.count, 0);
    return {
      pass: sum('pass'),
      drop: sum('drop'),
      fallbackPass: sum('fallback_pass'),
      fallbackDrop: sum('fallback_drop'),
      bySignature: rows,
      writeFailed: this.telemetryWarned,
      readFailed,
    };
  }

  async update(id: string, patch: Partial<MemoryEntry>): Promise<void> {
    const fields: string[] = [];
    const params: any[] = [];
    const set = (col: string, value: unknown) => {
      fields.push(`${col} = ?`);
      params.push(value);
    };

    if (patch.type !== undefined) set('type', patch.type);
    if (patch.content !== undefined) set('content', patch.content);
    if (patch.source !== undefined) set('source', patch.source);
    if (patch.confidence !== undefined) set('confidence', patch.confidence);
    if (patch.importance !== undefined) set('importance', patch.importance);
    if (patch.accessCount !== undefined) set('access_count', patch.accessCount);
    if (patch.lastAccessedAt !== undefined) set('last_accessed_at', patch.lastAccessedAt);
    if (patch.createdAt !== undefined) set('created_at', patch.createdAt);
    if (patch.decayFactor !== undefined) set('decay_factor', patch.decayFactor);
    if (patch.tags !== undefined) set('tags', JSON.stringify(patch.tags));
    if (patch.status !== undefined) set('status', patch.status);
    if (patch.channel !== undefined) set('channel', patch.channel);
    if (patch.futureUse !== undefined) set('future_use', patch.futureUse);
    if (patch.anchors !== undefined) set('anchors', JSON.stringify(patch.anchors));
    if (patch.evidence !== undefined) set('evidence', patch.evidence);
    if (patch.reinforcedAt !== undefined) set('reinforced_at', patch.reinforcedAt);
    if (patch.asOf !== undefined) set('as_of', patch.asOf);
    if (patch.deleted !== undefined) set('deleted', patch.deleted ? 1 : 0);
    if (patch.deletedAt !== undefined) set('deleted_at', patch.deletedAt);
    if (patch.deletedBy !== undefined) set('deleted_by', patch.deletedBy);
    if (patch.deletedReason !== undefined) set('deleted_reason', patch.deletedReason);
    if (patch.deletedMeta !== undefined) {
      set('deleted_meta', patch.deletedMeta ? JSON.stringify(patch.deletedMeta) : null);
    }
    if (patch.conflictWith !== undefined) {
      set('conflict_with', patch.conflictWith ? JSON.stringify(patch.conflictWith) : null);
    }

    if (fields.length === 0) return;

    params.push(id);
    this.db.raw.prepare(`UPDATE memories SET ${fields.join(', ')} WHERE id = ?`).run(...params);

    const contentish =
      patch.content !== undefined ||
      patch.tags !== undefined ||
      patch.futureUse !== undefined ||
      patch.anchors !== undefined ||
      patch.evidence !== undefined ||
      patch.type !== undefined;
    if (this.embedding && contentish) {
      this.embeddingBackfillScheduled = true;
      // 内容变更后强制重算该条
      try {
        const row = this.db.raw.prepare('SELECT * FROM memories WHERE id = ?').get(id) as any;
        if (row) {
          const text = this.embedText({
            type: row.type,
            content: row.content,
            tags: row.tags ? JSON.parse(row.tags) : [],
            futureUse: row.future_use ?? undefined,
            anchors: row.anchors ? JSON.parse(row.anchors) : [],
            evidence: row.evidence ?? undefined,
          });
          const vec = await this.embedding.embed(text);
          this.db.raw.prepare('UPDATE memories SET embedding = ? WHERE id = ?').run(serializeEmbedding(vec), id);
          if (this.vecReady) upsertMemoryVector(this.db.raw, id, vec);
        }
      } catch {
        // 重算失败保留旧向量
      }
    }
  }

  async delete(id: string): Promise<void> {
    this.db.raw.prepare('DELETE FROM memories WHERE id = ?').run(id);
    deleteMemoryVector(this.db.raw, id);
  }

  async softDelete(
    id: string,
    meta: { by: string; reason: SoftDeleteReason | string; winnerId?: string },
  ): Promise<void> {
    this.db.raw.prepare(`
      UPDATE memories
      SET deleted = 1, deleted_at = ?, deleted_by = ?, deleted_reason = ?, deleted_meta = ?
      WHERE id = ?
    `).run(
      Date.now(),
      meta.by,
      meta.reason,
      JSON.stringify(meta.winnerId ? { winnerId: meta.winnerId } : {}),
      id,
    );
  }

  async undelete(id: string): Promise<void> {
    this.db.raw.prepare(`
      UPDATE memories
      SET deleted = 0, deleted_at = NULL, deleted_by = NULL, deleted_reason = NULL, deleted_meta = NULL
      WHERE id = ?
    `).run(id);
  }

  async importEntry(entry: MemoryEntry): Promise<void> {
    this.db.raw.prepare(
      `INSERT OR REPLACE INTO memories (
        id, type, content, source, confidence, importance,
        access_count, last_accessed_at, created_at, decay_factor, tags, embedding,
        status, channel, future_use, anchors, evidence, deleted, as_of, conflict_with
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
    ).run(
      entry.id,
      mapLegacyType(entry.type),
      entry.content,
      entry.source,
      entry.confidence,
      entry.importance,
      entry.accessCount ?? 0,
      entry.lastAccessedAt ?? Date.now(),
      entry.createdAt ?? Date.now(),
      entry.decayFactor ?? 1,
      JSON.stringify(entry.tags ?? []),
      null,
      entry.status ?? 'active',
      entry.channel ?? 'model_inference',
      entry.futureUse ?? null,
      JSON.stringify(entry.anchors ?? []),
      entry.evidence ?? null,
      entry.deleted ? 1 : 0,
      entry.asOf ?? null,
      entry.conflictWith ? JSON.stringify(entry.conflictWith) : null,
    );
  }

  async listForGovern(filter?: { includeDeleted?: boolean }): Promise<MemoryEntry[]> {
    const sql = filter?.includeDeleted
      ? 'SELECT * FROM memories'
      : 'SELECT * FROM memories WHERE deleted = 0';
    const rows = this.db.raw.prepare(sql).all() as any[];
    return rows.map((r) => this.rowToEntry(r));
  }

  /**
   * 活跃条目向量列举（OP-2 语义巡检漏斗输入）。
   *
   * 只返回当前向量空间签名一致的行——签名不符 = 待重嵌（进回填队列），
   * 不进漏斗（跨签名向量不可比）。无 embedding provider 时恒空 = 巡检显式跳过。
   */
  async listEmbeddings(): Promise<Array<{ id: string; embedding: number[] }>> {
    if (!this.embedding) return [];
    const sql = `SELECT id, embedding FROM memories WHERE deleted = 0 AND embedding IS NOT NULL${this.signatureFilterSql()}`;
    const rows = this.db.raw.prepare(sql).all(...(this.signatureFilterParams() as never[])) as any[];
    const out: Array<{ id: string; embedding: number[] }> = [];
    for (const row of rows) {
      const vec = parseEmbedding(row.embedding);
      if (vec) out.push({ id: row.id, embedding: vec });
    }
    return out;
  }

  async decay(options?: {
    typeParams?: Partial<Record<MemoryType, { idleDays?: number; factor?: number; min?: number }>>;
  }): Promise<number> {
    const { resolveDecayParams } = await import('../decay-policy.js');
    const params = resolveDecayParams(options?.typeParams);
    const now = Date.now();
    let total = 0;
    for (const type of ['fact', 'method', 'norm'] as MemoryType[]) {
      const p = params[type];
      const cutoff = now - p.idleDays * 86_400_000;
      const result = this.db.raw.prepare(`
        UPDATE memories
        SET decay_factor = MAX(?, decay_factor * ?)
        WHERE type = ? AND last_accessed_at < ? AND decay_factor > ? AND deleted = 0
      `).run(p.min, p.factor, type, cutoff, p.min);
      total += Number(result.changes);
    }
    return total;
  }

  async stats(): Promise<MemoryStats> {
    const total = (this.db.raw.prepare('SELECT COUNT(*) as count FROM memories WHERE deleted = 0').get() as { count: number }).count;
    const deleted = (this.db.raw.prepare('SELECT COUNT(*) as count FROM memories WHERE deleted = 1').get() as { count: number }).count;
    const shadow = (this.db.raw.prepare(`SELECT COUNT(*) as count FROM memories WHERE deleted = 0 AND status = 'shadow'`).get() as { count: number }).count;

    const typeRows = this.db.raw.prepare(
      'SELECT type, COUNT(*) as count FROM memories WHERE deleted = 0 GROUP BY type'
    ).all() as Array<{ type: string; count: number }>;

    const byType = emptyTypes();
    for (const row of typeRows) {
      if ((MEMORY_TYPES as readonly string[]).includes(row.type)) {
        byType[row.type as MemoryType] = row.count;
      }
    }

    const avgRow = this.db.raw.prepare(
      'SELECT AVG(confidence) as avgConf, AVG(importance) as avgImp FROM memories WHERE deleted = 0'
    ).get() as { avgConf: number | null; avgImp: number | null };

    return {
      totalEntries: total,
      byType,
      avgConfidence: avgRow.avgConf ?? 0,
      avgImportance: avgRow.avgImp ?? 0,
      deletedEntries: deleted,
      shadowEntries: shadow,
    };
  }

  private rowToEntry(row: any): MemoryEntry {
    return {
      id: row.id,
      type: mapLegacyType(String(row.type ?? 'fact')) as MemoryType,
      content: row.content,
      source: row.source,
      confidence: row.confidence,
      importance: row.importance,
      accessCount: row.access_count,
      lastAccessedAt: row.last_accessed_at,
      createdAt: row.created_at,
      decayFactor: row.decay_factor,
      tags: row.tags ? JSON.parse(row.tags) : [],
      status: (row.status as MemoryStatus) ?? 'active',
      channel: (row.channel as MemoryChannel) ?? 'model_inference',
      futureUse: row.future_use ?? undefined,
      anchors: row.anchors ? JSON.parse(row.anchors) : [],
      evidence: row.evidence ?? undefined,
      reinforcedAt: row.reinforced_at ?? undefined,
      asOf: row.as_of ?? undefined,
      deleted: !!row.deleted,
      deletedAt: row.deleted_at ?? undefined,
      deletedBy: row.deleted_by ?? undefined,
      deletedReason: row.deleted_reason ?? undefined,
      deletedMeta: row.deleted_meta ? JSON.parse(row.deleted_meta) : undefined,
      conflictWith: row.conflict_with ? JSON.parse(row.conflict_with) : undefined,
    };
  }
}
