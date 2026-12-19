/**
 * KnowledgeRetriever — hybrid 检索 + auto-ground 降级（P3）
 */

import type { KnowledgeRagJudgeMode } from '../../config.js';
import type { RerankProvider } from '../capabilities/model-clients/rerank.js';
import {
  RAG_JUDGE_DEFAULT_MAX_CANDIDATES,
  RAG_JUDGE_VERDICTS,
  type RagJudge,
  type RagJudgeOutcome,
  type RagJudgeVerdict,
} from './rag-judge.js';
import type { EmbeddingProvider } from '../memory/sqlite/embedding.js';
import {
  hasEnoughQuerySignal,
  tokenizeKeywordDetail,
} from '../memory/sqlite/keyword-search.js';
import type { ChunkHit, KnowledgeIndexStore } from './index-store.js';
import type { KnowledgeSourceStore } from './source-store.js';

export type GroundingMode = 'inject' | 'hint' | 'none';
export type KnowledgeRecallMode = 'off' | 'hint' | 'hybrid' | 'inject';

export interface HybridSearchOptions {
  agentId: string;
  sessionId?: string;
  limit?: number;
  /** 仅关键词（跳过 embedding query） */
  keywordOnly?: boolean;
  /** 跨 Gateway 隔离：registered_by ∪ public */
  tenantId?: string;
  gatewayId?: string;
  /**
   * 可选源过滤（与可见集求交，禁止越权）。
   * `sourceIds` 精确 id；`source` 为 displayName/id 模糊（单源）。
   */
  sourceIds?: string[];
  source?: string;
  /** 覆盖实例级 recall（agents[].knowledge.recall / 全局） */
  recall?: KnowledgeRecallMode;
  /** 覆盖实例级 ragJudge（agents[].knowledge.ragJudge / 全局） */
  ragJudge?: KnowledgeRagJudgeMode;
}

export interface HybridSearchResult {
  hits: ChunkHit[];
  usedVector: boolean;
  keywordHits: number;
  vectorHits: number;
  /** 0–1：索引文件覆盖粗度（P2）× 向量覆盖（有 provider 时） */
  coverage: number;
  sourceIds: import('./types.js').KnowledgeSourceId[];
  /** 向量后端（百万级应为 sqlite-vec） */
  vectorBackend?: 'sqlite-vec' | 'js-bucket' | 'disabled';
  /** 精排生效标记：true = 首序由 rerank 决定（尾部未覆盖候选按融合序补尾；score 仍是融合分）；false/缺省 = 融合排序 */
  usedRerank?: boolean;
}

export interface AutoGroundDecision {
  mode: GroundingMode;
  hits: ChunkHit[];
  hint?: string;
  reason: string;
  coverage: number;
  scoreFloor: number;
  /** RAG 后置判断生效：true = 模式档由决策模型裁决（false/缺省 = score 分档） */
  usedJudge?: boolean;
  /** 判决动作（usedJudge=true 时） */
  judgeVerdict?: RagJudgeVerdict;
  /** next_action 分布集中度 (max p − 1/n)/(1 − 1/n)——不是胜出概率 */
  judgeConfidence?: number;
  /** can_answer：「材料能回答」的概率 ∈ [0,1]（观测连续量） */
  judgeCanAnswer?: number;
}

/**
 * 自动召回端口 — GroundingAssembler 只依赖此口。
 * 本进程 KnowledgeRetriever 或 Knowledge Client 适配器均可实现。
 */
export interface AutoGroundPort {
  autoGround(query: string, opts: HybridSearchOptions): Promise<AutoGroundDecision>;
}

/**
 * 运行期降级告警（retriever 单源出口，跨线程/跨进程上送的契约形状）。
 * scope 供消费侧分桶/统计；message 为人读全文（含原因 detail）。
 */
export interface KnowledgeRuntimeWarn {
  scope: 'rerank' | 'rag-judge';
  message: string;
}

/** 进程/线程边界守卫：坏形状直接拒收（消息是数据，不得让消费者崩） */
export function isKnowledgeRuntimeWarn(v: unknown): v is KnowledgeRuntimeWarn {
  if (!v || typeof v !== 'object') return false;
  const w = v as { scope?: unknown; message?: unknown };
  return (w.scope === 'rerank' || w.scope === 'rag-judge') && typeof w.message === 'string';
}

/** 告警文本上限：错误文本可能携带外部响应体，入契约前截断（防放大面） */
const KNOWLEDGE_WARN_DETAIL_MAX = 2000;

/** 把异常收敛为人读 detail 并截断（外部文本进入 warn 契约的唯一入口） */
export function knowledgeWarnDetail(err: unknown): string {
  const s = err instanceof Error ? err.message : String(err);
  return s.length > KNOWLEDGE_WARN_DETAIL_MAX ? s.slice(0, KNOWLEDGE_WARN_DETAIL_MAX) + '…' : s;
}

/** 缺省告警出口（单源格式）：进程内可见性兜底，manageLocal 子进程由 IPC 换装上送 */
export function defaultKnowledgeWarnSink(warn: KnowledgeRuntimeWarn): void {
  console.warn('[knowledge] ' + warn.message);
}

export interface KnowledgeRetrieverOptions {
  sourceStore: KnowledgeSourceStore;
  indexStore: KnowledgeIndexStore;
  embeddingProvider?: EmbeddingProvider | null;
  /** 精排（可选）：融合候选后重排；未配置 = 融合排序 */
  rerankProvider?: RerankProvider | null;
  /** RAG 后置判断（可选）：候选把关走决策模型；未配置 = score 分档 */
  ragJudgeProvider?: RagJudge | null;
  /** hybrid 权重：keyword 相对（默认 0.45） */
  keywordWeight?: number;
  /** auto-inject 最低分（默认 0.72；绝对相关度空间） */
  injectMinScore?: number;
  /** hint 最低分（默认 0.50） */
  hintMinScore?: number;
  /** coverage 低于此值时抬高地板（默认 0.5） */
  minCoverage?: number;
  maxChunks?: number;
  /** 是否启用关键词腿（默认 true；false 时仅向量） */
  hybridKeyword?: boolean;
  /**
   * 内容召回模式（Agent 级；默认 hybrid）
   * off→none；hint→禁止 inject；inject→更积极；hybrid→标准
   */
  recall?: KnowledgeRecallMode;
  /**
   * RAG 后置判断模式（默认 auto = 有 ragJudgeProvider 即启用；off = 显式关闭）
   */
  ragJudge?: KnowledgeRagJudgeMode;
  /**
   * 运行期降级告警出口（默认 console.warn）：manageLocal 子进程经 IPC 上送父侧，
   * 弥补「子进程 stdio 被丢弃、运行期降级不可见」（usedJudge/usedRerank 缺省只说明没跑，不说明为什么）。
   */
  onWarn?: (warn: KnowledgeRuntimeWarn) => void;
}

/**
 * 检索门面：可见集 → keyword + vector → 融合
 */
export class KnowledgeRetriever {
  private readonly sources: KnowledgeSourceStore;
  private readonly index: KnowledgeIndexStore;
  private readonly embedding: EmbeddingProvider | null;
  private readonly rerank: RerankProvider | null;
  private readonly ragJudgeProvider: RagJudge | null;
  private readonly ragJudge: KnowledgeRagJudgeMode;
  private readonly keywordWeight: number;
  private readonly injectMinScore: number;
  private readonly hintMinScore: number;
  private readonly minCoverage: number;
  private readonly maxChunks: number;
  private readonly recall: KnowledgeRecallMode;
  private readonly hybridKeyword: boolean;
  private readonly warnSink: (warn: KnowledgeRuntimeWarn) => void;

  constructor(options: KnowledgeRetrieverOptions) {
    this.sources = options.sourceStore;
    this.index = options.indexStore;
    this.embedding = options.embeddingProvider ?? null;
    this.rerank = options.rerankProvider ?? null;
    this.ragJudgeProvider = options.ragJudgeProvider ?? null;
    this.ragJudge = options.ragJudge ?? 'auto';
    this.warnSink = options.onWarn ?? defaultKnowledgeWarnSink;
    this.keywordWeight = options.keywordWeight ?? 0.45;
    this.injectMinScore = options.injectMinScore ?? 0.72;
    this.hintMinScore = options.hintMinScore ?? 0.5;
    this.minCoverage = options.minCoverage ?? 0.5;
    this.maxChunks = options.maxChunks ?? 4;
    this.recall = options.recall ?? 'hybrid';
    this.hybridKeyword = options.hybridKeyword !== false;
  }

  /**
   * 可见 sourceId 列表（isVisible 已含租户闸 ⊕ 网关漏斗，不再二次过滤）
   */
  visibleSourceIds(
    agentId: string,
    sessionId?: string,
    identity?: { tenantId?: string; gatewayId?: string },
  ): import('./types.js').KnowledgeSourceId[] {
    return this.sources
      .listVisible(agentId, sessionId, identity)
      .map((s) => s.id);
  }

  /** 可见集 ∩ 请求过滤；无过滤时原样返回可见集 */
  private filterSourceIds(
    visible: import('./types.js').KnowledgeSourceId[],
    opts: HybridSearchOptions,
  ): import('./types.js').KnowledgeSourceId[] {
    const requested = opts.sourceIds?.map((s) => s.trim()).filter(Boolean) ?? [];
    const name = opts.source?.trim();
    if (requested.length === 0 && !name) return visible;

    const visibleSet = new Set(visible);
    let allowed: Set<string> | null = null;

    if (requested.length > 0) {
      allowed = new Set(requested.filter((id) => visibleSet.has(id as never)));
    }
    if (name) {
      const lower = name.toLowerCase();
      const matched = visible.filter((id) => {
        const src = this.sources.get(id);
        if (!src) return false;
        return (
          src.id.toLowerCase() === lower ||
          src.displayName.toLowerCase() === lower ||
          src.displayName.toLowerCase().includes(lower) ||
          src.id.toLowerCase().includes(lower)
        );
      });
      if (allowed) {
        allowed = new Set(matched.filter((id) => allowed!.has(id)));
      } else {
        allowed = new Set(matched);
      }
    }
    return visible.filter((id) => allowed?.has(id) ?? true);
  }

  /**
   * hybrid 检索
   */
  async search(query: string, opts: HybridSearchOptions): Promise<HybridSearchResult> {
    const visible = this.visibleSourceIds(opts.agentId, opts.sessionId, {
      tenantId: opts.tenantId,
      gatewayId: opts.gatewayId,
    });
    const sourceIds = this.filterSourceIds(visible, opts);
    const limit = opts.limit ?? 8;

    const vectorBackend = this.index.vectorBackend();
    // 百万级：无 KNN / 配置强制时走关键词腿（闸门看结果而非 flag）
    const preferKeyword =
      this.hybridKeyword ||
      vectorBackend === 'js-bucket' ||
      vectorBackend === 'disabled';

    let vectorHits: ChunkHit[] = [];
    let usedVector = false;

    if (this.embedding && !opts.keywordOnly) {
      try {
        const qEmb = await this.embedding.embed(query);
        vectorHits = this.index.vectorSearch(qEmb, { sourceIds, limit: limit * 2 });
        usedVector = vectorHits.length > 0;
      } catch {
        usedVector = false;
        vectorHits = [];
      }
    }

    const forceKeyword = preferKeyword || !usedVector;
    const keywordHits = forceKeyword
      ? this.index.search(query, { sourceIds, limit: limit * 2 })
      : [];

    const useKw = forceKeyword || !usedVector;
    const kwW = !useKw ? 0 : usedVector ? this.keywordWeight : 1;
    const vecW = usedVector ? (useKw ? 1 - this.keywordWeight : 1) : 0;
    const fused = fuseHits(keywordHits, vectorHits, {
      keywordWeight: kwW,
      vectorWeight: vecW,
    });

    // 精排（可选）：只改顺序不改分——score 仍是融合分（autoGround 分档地板不动）；
    // rerank 分数批内语义不一（logit / [0,1]）不并入 score。首序由 rerank 决定，
    // 协议子集/尾部未覆盖候选按融合序补尾（usedRerank=true 语义即「首序由精排决定」）。
    let hits = fused;
    let usedRerank = false;
    if (this.rerank && fused.length > 1) {
      let ranked: { index: number; score: number }[] | null = null;
      try {
        // topN 省略 = provider 配置默认生效（服务端取 top N，其余由下方补尾）
        ranked = await this.rerank.rerank(query, fused.map((h) => h.text));
      } catch (err) {
        // 吞的仅是「重排服务调用失败」：精排是可选增强，检索不因它失败。
        // 降级显式可见（warn + usedRerank=false）；本地排序逻辑在 try 之外，编程错照常抛。
        this.warnSink({
          scope: 'rerank',
          message: `rerank degraded to fused order: ${knowledgeWarnDetail(err)}`,
        });
      }
      if (ranked && ranked.length > 0) {
        const seen = new Set<number>();
        const ordered: typeof fused = [];
        for (const r of ranked) {
          if (!Number.isInteger(r.index) || r.index < 0 || r.index >= fused.length || seen.has(r.index)) {
            continue;
          }
          seen.add(r.index);
          ordered.push(fused[r.index]!);
        }
        // 协议子集/重复/非法条目：剩余候选按融合序补尾，保证不丢 hit
        for (let i = 0; i < fused.length; i++) {
          if (!seen.has(i)) ordered.push(fused[i]!);
        }
        hits = ordered;
        usedRerank = true;
      }
    }

    const coverage = this.coverageFor(sourceIds);
    return {
      hits: hits.slice(0, limit),
      usedVector,
      keywordHits: keywordHits.length,
      vectorHits: vectorHits.length,
      coverage,
      sourceIds,
      vectorBackend,
      usedRerank,
    };
  }

  /**
   * auto-ground 分档（高分注入 / 中分 hint / 低分忽略）；indexCoverage 低时抬地板
   * 受 recall 模式约束：off/hint 会压制 inject；闲聊短查询直接 none
   */
  async autoGround(query: string, opts: HybridSearchOptions): Promise<AutoGroundDecision> {
    const recall = opts.recall ?? this.recall;
    if (recall === 'off') {
      return {
        mode: 'none',
        hits: [],
        reason: 'recall_off',
        coverage: 1,
        scoreFloor: 1,
      };
    }

    if (!hasEnoughQuerySignal(tokenizeKeywordDetail(query))) {
      return {
        mode: 'none',
        hits: [],
        reason: 'query_signal_too_weak',
        coverage: 1,
        scoreFloor: this.injectMinScore,
      };
    }

    const result = await this.search(query, { ...opts, limit: Math.max(opts.limit ?? 8, this.maxChunks * 2) });
    const lowCoverage = result.coverage < this.minCoverage;
    // inject 模式更积极；hint/hybrid 维持默认地板
    const baseFloor =
      recall === 'inject'
        ? Math.max(0.15, this.injectMinScore - 0.15)
        : this.injectMinScore;
    // indexCoverage 不足时更保守（索引完备度，非相关度）
    const scoreFloor = lowCoverage
      ? Math.min(0.9, baseFloor + 0.1)
      : baseFloor;

    const injectable = result.hits.filter((h) => h.score >= scoreFloor).slice(0, this.maxChunks);
    const hintable = result.hits.filter((h) => h.score >= this.hintMinScore);

    // —— RAG 后置判断（可选）：决策模型语义裁决模式档；score 分档继续管命中集资格 ——
    // 只在有候选可判时发起（hint 地板以下的候选不值得一跳）；把关失败降级到下方 score 分档。
    const judgeMode = opts.ragJudge ?? this.ragJudge;
    if (this.ragJudgeProvider && judgeMode !== 'off' && hintable.length > 0) {
      // 送审集 = rescue 注入集的候选前缀（评审 m-2）：judge 只裁决它看过的候选，rescue 只取
      // 送审前缀——审阅集与注入集对齐（上限取 maxChunks 与协议负载帽的较小者，单源常量）。
      // 已知 give-up：judge 只看每条 200 字符节选（RagJudgeOptions.maxCharsPerCandidate
      // 缺省），注入为完整 chunk（节选后内容未经裁决）。
      const reviewed = hintable.slice(
        0,
        Math.min(this.maxChunks, RAG_JUDGE_DEFAULT_MAX_CANDIDATES),
      );
      let outcome: RagJudgeOutcome | null = null;
      try {
        const o = await this.ragJudgeProvider.judge({
          query,
          candidates: reviewed.map((h) => ({
            path: h.path,
            startLine: h.startLine,
            endLine: h.endLine,
            text: h.text,
          })),
        });
        // 守约兜底（防自定义端口返回越界判决）：坏判决按 judge 故障降级，
        // 绝不带着坏判决降级成坏注入
        if (!RAG_JUDGE_VERDICTS.has(o.verdict)) {
          throw new Error(`unexpected judge verdict "${String(o.verdict)}"`);
        }
        outcome = o;
      } catch (err) {
        // 吞的仅是「决策服务调用失败/守约校验不过」：把关是可选增强，检索不因它失败。
        // 降级显式可见（warn + usedJudge 缺省）；判决映射在 try 之外，编程错照常抛。
        this.warnSink({
          scope: 'rag-judge',
          message: `rag judge degraded to score floors: ${knowledgeWarnDetail(err)}`,
        });
      }
      if (outcome) {
        return this.decideByJudge(outcome, {
          recall,
          scoreFloor,
          coverage: result.coverage,
          injectable,
          hintable,
          reviewed,
        });
      }
    }

    if (injectable.length > 0 && recall !== 'hint') {
      return {
        mode: 'inject',
        hits: injectable,
        reason: lowCoverage ? 'inject_low_coverage_raised_floor' : 'inject',
        coverage: result.coverage,
        scoreFloor,
      };
    }

    if (hintable.length > 0) {
      return {
        mode: 'hint',
        hits: [],
        hint: this.hintText(hintable),
        reason:
          recall === 'hint' && injectable.length > 0
            ? 'hint_suppress_inject'
            : lowCoverage
              ? 'hint_low_coverage'
              : 'hint',
        coverage: result.coverage,
        scoreFloor,
      };
    }

    return {
      mode: 'none',
      hits: [],
      reason: result.hits.length === 0 ? 'no_hit' : 'below_hint_floor',
      coverage: result.coverage,
      scoreFloor,
    };
  }

  /**
   * 能力可用态（ready 快照/父侧回读用；评审 M-2：子进程 stdio 被丢弃时
   * 降级告警必须能从父侧看见，不得静默）。语义 = provider 创建成功与否
   * （策略开关 ragJudge=off 是调用层的事，不算能力缺失）。
   */
  get capabilities(): { rerank: boolean; ragJudge: boolean } {
    return {
      rerank: this.rerank != null,
      ragJudge: this.ragJudgeProvider != null,
    };
  }

  /**
   * 判决 → 模式档。hard 约束仍归 score 分档掌管：recall=hint 禁 inject；
   * inject 命中集 = scoreFloor 通过者——judge 判「可答」而该集为空时取送审前缀
   * （reviewed：语义裁决压过分数代理，hint 地板仍是硬相关性底线），理由如实注明
   * rescued。judge 路径的 lowCoverage 不另置 reason 变体：coverage/scoreFloor
   * 字段已如实携带（分档地板抬升仍反映在 scoreFloor）。
   */
  private decideByJudge(
    outcome: RagJudgeOutcome,
    ctx: {
      recall: KnowledgeRecallMode;
      scoreFloor: number;
      coverage: number;
      injectable: ChunkHit[];
      hintable: ChunkHit[];
      /** 实际送给 judge 裁决的候选前缀（rescue 注入集 ⊆ 此集） */
      reviewed: ChunkHit[];
    },
  ): AutoGroundDecision {
    const base = {
      usedJudge: true,
      judgeVerdict: outcome.verdict,
      judgeConfidence: outcome.confidence,
      judgeCanAnswer: outcome.canAnswer,
      coverage: ctx.coverage,
      scoreFloor: ctx.scoreFloor,
    };
    switch (outcome.verdict) {
      case 'answer':
        if (ctx.recall === 'hint') {
          return {
            mode: 'hint',
            hits: [],
            hint: this.hintText(ctx.hintable),
            // 语义如实（评审 m-3）：只有存在被压制的注入集时才是「压制」
            reason: ctx.injectable.length > 0 ? 'hint_suppress_inject' : 'hint_judge_answer',
            ...base,
          };
        }
        if (ctx.injectable.length > 0) {
          return { mode: 'inject', hits: ctx.injectable, reason: 'inject_judge_answer', ...base };
        }
        return {
          mode: 'inject',
          hits: ctx.reviewed,
          reason: 'inject_judge_answer_rescued',
          ...base,
        };
      case 'supplement':
        return {
          mode: 'hint',
          hits: [],
          hint: this.hintText(ctx.hintable),
          reason: 'hint_judge_supplement',
          ...base,
        };
      case 'ask_user':
        return { mode: 'none', hits: [], reason: 'none_judge_ask_user', ...base };
      default:
        // 到达这里 = 编程错（调用前已按 RAG_JUDGE_VERDICTS 兜底）：照常上抛，绝不静默
        throw new Error(
          `rag-judge mapping: unexpected verdict "${String((outcome as { verdict?: unknown }).verdict)}"`,
        );
    }
  }

  private hintText(hintable: ChunkHit[]): string {
    const titles = [...new Set(hintable.slice(0, 3).map((h) => h.path))].join(', ');
    return `存在与本问相关的材料（${hintable.length} 处）：${titles}`;
  }

  private coverageFor(sourceIds: string[]): number {
    if (sourceIds.length === 0) return 0;
    let files = 0;
    let emb = 0;
    for (const id of sourceIds) {
      const st = this.index.sourceStats(id);
      files += st.files;
      emb += this.index.embeddingCoverage(id) * Math.max(st.chunks, 0);
    }
    // 无 embedding 时 coverage = 有文件即算 partial 可用；有 provider 时混入向量覆盖
    if (!this.embedding) return files > 0 ? 1 : 0;
    const chunkTotal = sourceIds.reduce((n, id) => n + this.index.sourceStats(id).chunks, 0);
    if (chunkTotal === 0) return files > 0 ? 0.6 : 0;
    return Math.min(1, emb / chunkTotal);
  }
}

function fuseHits(
  keyword: ChunkHit[],
  vector: ChunkHit[],
  weights: { keywordWeight: number; vectorWeight: number },
): ChunkHit[] {
  const byId = new Map<
    string,
    { hit: ChunkHit; kw: number | null; vec: number | null }
  >();
  const useKw = weights.keywordWeight > 0;
  const useVec = weights.vectorWeight > 0;

  for (const h of keyword) {
    if (!useKw) continue;
    // 关键词已是绝对覆盖分（0–1），勿再 min-max
    const score = Math.max(0, Math.min(1, h.score));
    const prev = byId.get(h.chunkId) ?? { hit: h, kw: null, vec: null };
    byId.set(h.chunkId, { ...prev, hit: { ...prev.hit, ...h }, kw: score });
  }
  for (const h of vector) {
    if (!useVec) continue;
    const score = Math.max(0, Math.min(1, h.score));
    const prev = byId.get(h.chunkId) ?? { hit: h, kw: null, vec: null };
    byId.set(h.chunkId, { ...prev, hit: { ...prev.hit, ...h }, vec: score });
  }

  const kwW = weights.keywordWeight;
  const vecW = weights.vectorWeight;
  return [...byId.values()]
    .map(({ hit, kw, vec }) => {
      let score: number;
      if (kw != null && vec != null) {
        // 加权平均，保持 0–1 语义；双高分一致性命中微升
        score = kwW * kw + vecW * vec;
        if (kw >= 0.5 && vec >= 0.5) score = Math.min(1, score + 0.05);
      } else if (kw != null) {
        score = kw;
      } else {
        score = vec ?? 0;
      }
      return { ...hit, score };
    })
    .sort((a, b) => b.score - a.score);
}
