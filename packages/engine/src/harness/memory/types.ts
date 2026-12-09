/**
 * Memory / Wisdom / Cognition 契约
 *
 * @layer harness/memory — Context Intelligence 存储协议。
 * 实现：InMemory* / Sqlite*（AgentDatabase）。非 Kernel。
 */

import type { WisdomEvaluationConfig } from './wisdom-policy.js';

// ── Memory ──

/**
 * 记忆类型 — 蒸馏产物三类（见 docs/memory.md）
 *
 * - fact：稳定事实与已定结论（含环境、约定、否定结论）
 * - method：可复用做法或因果
 * - norm：以后怎么做（行为开关）
 */
export type MemoryType = 'fact' | 'method' | 'norm';

export const MEMORY_TYPES: readonly MemoryType[] = ['fact', 'method', 'norm'] as const;

/** 写入通道 — LLM 判断后结构化传入；代码只做映射不做 NL 意图识别 */
export type MemoryChannel =
  | 'user_directive'
  | 'decision'
  | 'fail_fix'
  | 'model_inference'
  | 'admin';

/** 运行时置信状态 */
export type MemoryStatus = 'shadow' | 'active' | 'strengthened';

/** 软删除原因 */
export type SoftDeleteReason =
  | 'junk_recheck'
  | 'duplicate_loser'
  | 'superseded'
  | 'shadow_expired'
  | 'decay_unused'
  | 'capacity';

/** 记忆条目 */
export interface MemoryEntry {
  id: string;
  type: MemoryType;
  content: string;
  source: string;
  confidence: number;
  importance: number;
  accessCount: number;
  lastAccessedAt: number;
  createdAt: number;
  decayFactor: number;
  tags: string[];
  /** 写入通道 */
  channel?: MemoryChannel;
  /** 置信状态；缺省视为 active */
  status?: MemoryStatus;
  /** 何时/如何使用（条件句） */
  futureUse?: string;
  /** 检索锚点 */
  anchors?: string[];
  /** 证据原话/定位 */
  evidence?: string;
  /** 最近强化时间 */
  reinforcedAt?: number;
  /**
   * 命题成立时刻（as-of）— 与 createdAt（入库时刻）区分。
   * 时效敏感 fact 用：「3 月时版本是 1.2」≠「3 月写入了当前版本是 1.2」。
   */
  asOf?: number;
  /** 软删除 */
  deleted?: boolean;
  deletedAt?: number;
  deletedBy?: string;
  deletedReason?: SoftDeleteReason | string;
  deletedMeta?: Record<string, unknown>;
  /**
   * 语义对立待裁决标注（OP-2 govern 三态判 `contradiction` 弱通道处置）：
   * 对端条目 id 列表，双向对称登记；对端消亡后由 govern 巡检惰性清除。
   * 仅暴露（②检索标注 / ①注入标注），不参与删除裁决。
   */
  conflictWith?: string[];
}

/** 记忆查询 */
export interface MemoryQuery {
  text: string;
  type?: MemoryType | MemoryType[];
  tags?: string[];
  minConfidence?: number;
  minImportance?: number;
  limit?: number;
  updateAccess?: boolean;
  /**
   * 分数地形闸（OP-RECALL-2 L2）：注入路径开启——top-K 平坦且未到强命中水位
   * 时丢弃向量命中（锚点硬命中豁免）。显式 `memory_search` 不开启。
   *
   * 契约范围：只对**向量评分** store 有意义（`SqliteMemoryStore`）；纯关键词
   * store（`InMemoryMemoryStore`）无向量地形可判，关键词命中按构造即区分性，
   * 属不闸面（见 arch/recall-subject-gate.md §3 语义边界）。
   */
  landscapeGate?: boolean;
  /**
   * 回退检索 query（OP-RECALL-2 P2'）：更早用户意图 + topicHints 组成的备用查询。
   * 仅在 `landscapeGate` 实际丢弃向量命中**且结果为空**时重查一次（地板空集不触发
   * ——闸未判决；锚点豁免有产出不触发；与主查同文/为主查子集时不发起——重查无意义）；
   * 重查过闸或锚点豁免才返回。无材料由调用方不传。
   *
   * 契约范围：仅向量路径有意义；纯关键词 store（`InMemoryMemoryStore`）无地形闸、
   * 无丢弃事件，忽略本字段（与 `landscapeGate` 同属不闸面）。
   */
  fallbackQuery?: string;
  /** 是否包含 shadow（默认 false：注入路径；search 工具为 true） */
  includeShadow?: boolean;
  /** 是否包含已软删（默认 false） */
  includeDeleted?: boolean;
  status?: MemoryStatus | MemoryStatus[];
  channel?: MemoryChannel | MemoryChannel[];
  /**
   * 向量路径最低余弦相似度；低于则丢弃（宁缺毋滥）。
   * 未写出时用 store 默认（注入路径偏严，search 可放宽为 0）。
   */
  minSimilarity?: number;
  /** 关键词路径最低命中分；未写出时用 store 默认 */
  minKeywordScore?: number;
}

/** 记忆统计 */
export interface MemoryStats {
  /** 未软删条数 */
  totalEntries: number;
  byType: Record<MemoryType, number>;
  avgConfidence: number;
  avgImportance: number;
  /** 已软删条数 */
  deletedEntries?: number;
  /** shadow 条数（未删） */
  shadowEntries?: number;
}

/** MemoryStore — 记忆存储接口 */
export interface MemoryStore {
  readonly name: string;
  store(entry: Omit<MemoryEntry, 'id' | 'accessCount' | 'lastAccessedAt' | 'createdAt' | 'decayFactor'>): Promise<string>;
  retrieve(query: MemoryQuery): Promise<MemoryEntry[]>;
  get(id: string): Promise<MemoryEntry | null>;
  update(id: string, patch: Partial<MemoryEntry>): Promise<void>;
  delete(id: string): Promise<void>;
  /** 软删除（治理默认路径） */
  softDelete(id: string, meta: { by: string; reason: SoftDeleteReason | string; winnerId?: string }): Promise<void>;
  undelete(id: string): Promise<void>;
  /**
   * 按原 id 恢复整行（L3 undo / 硬删除逆放）。
   * 与 store() 不同：不重新生成 id。
   */
  importEntry(entry: MemoryEntry): Promise<void>;
  /** 治理批量读取 */
  listForGovern(filter?: { includeDeleted?: boolean }): Promise<MemoryEntry[]>;
  /**
   * 活跃条目向量列举（OP-2 语义巡检漏斗输入）。省略或返回空 = 无向量能力/空库，
   * 巡检显式跳过（宁缺毋滥：不得退化为纯文本相似度判冲突）。
   * 只返回当前向量空间签名一致的行（签名不符 = 待重嵌，进回填队列而非漏斗）。
   */
  listEmbeddings?(): Promise<Array<{ id: string; embedding: number[] }>>;
  /** 按类型曲线衰减 idle 条目；返回本轮改动条数 */
  decay(options?: {
    typeParams?: Partial<Record<MemoryType, { idleDays?: number; factor?: number; min?: number }>>;
  }): Promise<number>;
  stats(): Promise<MemoryStats>;
}

// ── Wisdom ──
// 规范：arch/wisdom-layer-formation.md（maxim / 状态机 / W1–W5）

/** 范式生命周期 */
export type WisdomStatus =
  | 'candidate'
  | 'trial'
  | 'active'
  | 'strengthened'
  | 'contested'
  | 'retired'
  | 'superseded';

export const WISDOM_STATUSES: readonly WisdomStatus[] = [
  'candidate',
  'trial',
  'active',
  'strengthened',
  'contested',
  'retired',
  'superseded',
] as const;

/** 可注入状态（contested 默认不注入） */
export const WISDOM_INJECTABLE_STATUSES: readonly WisdomStatus[] = [
  'trial',
  'active',
  'strengthened',
] as const;

/** 写入来源 */
export type WisdomOrigin = 'factory' | 'distilled' | 'agent_write' | 'admin';

export const WISDOM_ORIGINS: readonly WisdomOrigin[] = [
  'factory',
  'distilled',
  'agent_write',
  'admin',
] as const;

/** 范式形态 */
export type WisdomKind = 'generalize' | 'corrective' | 'selection' | 'boundary';

export const WISDOM_KINDS: readonly WisdomKind[] = [
  'generalize',
  'corrective',
  'selection',
  'boundary',
] as const;

/** 软退休原因 */
export type WisdomRetireReason =
  | 'capacity'
  | 'high_miss'
  | 'zero_apply'
  | 'superseded'
  | 'counterevidence'
  | 'admin';

/** 适用域 — 问题形态签名（非主题关键词堆） */
export interface WisdomScenario {
  /** 问题形态（如「验证型宣称」「失败排查」） */
  problemTypes: string[];
  /** 触发线索（任务特征 / 领域 / 失败模式） */
  signals?: string[];
  /** 明确不适用 */
  antiScenarios?: string[];
}

/** 操作效应 — 元认知可执行（禁止空壳格言） */
export interface WisdomEffect {
  /** 推理时先问的问题 */
  questions?: string[];
  /** 要校准的偏见 */
  biases?: string[];
  /** 姿态简述 */
  posture?: string;
}

/** 溯源 — MDL 多源压缩 */
export interface WisdomDerivation {
  memoryIds: string[];
  conceptIds?: string[];
  sessionIds?: string[];
  communityId?: string;
  promotionBatchId?: string;
}

/** 反证登记（可错论） */
export interface WisdomCounterevidence {
  ref: string;
  note: string;
  at: number;
  weight: number;
}

/** 结局统计（弱归因线索，非因果证明） */
export interface WisdomOutcomes {
  applied: number;
  cited: number;
  assisted: number;
  contested: number;
  lastAppliedAt?: number;
  lastOutcomeAt?: number;
  /** 置信度评估水位：已并入 confidence 的 assisted/contested 累计值（增量更新） */
  evalAssisted?: number;
  evalContested?: number;
}

/** 智慧条目 — 判断范式（maxim） */
export interface WisdomEntry {
  id: string;
  /** 核心范式陈述 */
  statement: string;
  rationale?: string;
  scenario: WisdomScenario;
  effect: WisdomEffect;
  status: WisdomStatus;
  confidence: number;
  priority: number;
  derivedFrom: WisdomDerivation;
  exceptions?: string[];
  counterevidence?: WisdomCounterevidence[];
  outcomes: WisdomOutcomes;
  origin: WisdomOrigin;
  kind: WisdomKind;
  supersededBy?: string;
  createdAt: number;
  updatedAt: number;
}

/** 出生门控 reason */
export type WisdomGateReason =
  | 'ok'
  | 'empty_statement'
  | 'statement_too_long'
  | 'empty_problem_types'
  | 'empty_effect'
  | 'secret_like'
  | 'persona_overwrite'
  | 'insufficient_support'
  | 'duplicate_statement'
  | 'semantic_conflict'
  | 'capacity_admit_stop'
  | 'invalid_status'
  | 'invalid_origin'
  | 'invalid_kind'
  | 'missing_derived_from'
  | 'unknown_derived_id'
  | 'supersedes_target_missing'
  | 'supersedes_target_invalid';

export interface WisdomGateOutcome {
  ok: boolean;
  reason: WisdomGateReason;
  message?: string;
}

/** admit 入口（代码执法；意图归 LLM） */
export interface AdmitWisdomInput {
  statement: string;
  rationale?: string;
  scenario: WisdomScenario;
  effect: WisdomEffect;
  derivedFrom: WisdomDerivation;
  kind: WisdomKind;
  origin?: WisdomOrigin;
  exceptions?: string[];
  /** 显式取代既有条目 */
  supersedesId?: string;
  priority?: number;
  confidence?: number;
  /** factory / 显式 agent_write 可直达 active；distilled 一律 trial 起步 */
  initialStatus?: WisdomStatus;
}

export type AdmitWisdomAction = 'created' | 'superseded' | 'rejected';

export interface AdmitWisdomResult {
  action: AdmitWisdomAction;
  id?: string;
  reason?: WisdomGateReason;
  message?: string;
}

/** 注入检索 */
export interface WisdomInjectQuery {
  /** 本轮任务/查询文本（场景匹配） */
  text?: string;
  /** 小核心条数硬顶 */
  coreMaxItems?: number;
  /** 场景条数硬顶 */
  scenarioMaxItems?: number;
  /** trial 轮转试用名额硬顶（缺省 1——弱相关搭车：match>0 才轮转 + exposure 升序，R4；0 关闭轮转） */
  trialMaxItems?: number;
  /** 是否包含 trial（默认 true——trial 的意义就是被试用；显式 false 只注入已站稳条目） */
  includeTrial?: boolean;
}

export interface WisdomInjectPick {
  entry: WisdomEntry;
  /** core = 常备小核心；scenario = 本轮匹配；trial = 轮转试用名额 */
  bucket: 'core' | 'scenario' | 'trial';
  /** 本轮命中是否含语义补位（OP-5：embedding 主判）——归因窗口按此记 semanticHitIds */
  semanticHit?: boolean;
  /** 场景匹配分（core 为 1；trial 轮转为弱相关场景分 >0——R4 match>0 搭车） */
  score: number;
}

export type WisdomOutcomeSignal =
  | 'applied'
  | 'cited'
  | 'assisted'
  | 'contested'
  | 'ignored';

/** 结局观测窗口内的一次弱信号 */
export interface WisdomOutcomeEvent {
  wisdomId: string;
  signal: WisdomOutcomeSignal;
  at?: number;
  note?: string;
  ref?: string;
}

/** 归因窗口中的一处引用摘录（判官强证据） */
export interface WisdomAttributionCitation {
  wisdomId: string;
  excerpt: string;
}

/** 归因窗口输入（run 收尾记账） */
export interface WisdomAttributionWindowInput {
  sessionId: string;
  agentId?: string;
  /** 本轮任务/查询文本（判官 digest 证据） */
  query: string;
  /**
   * 注入时经语义补位命中的条目 id（OP-5 记录制）：语义命中依赖向量状态、无法
   * 确定性重算，必须随窗口落账——归因路由据此判 scenario 必判，不靠重算。
   */
  semanticHitIds?: string[];
  /** run 收尾原因（completed/aborted/error…）——仅作判官上下文，不作判决 */
  outcome: string;
  /** 本轮注入的 wisdom id（装配 manifest sources） */
  injectedIds: string[];
  citations: WisdomAttributionCitation[];
}

/** 归因窗口：弱归因验证的记账单位（run 收尾 → 判官批量判决） */
export interface WisdomAttributionWindow extends WisdomAttributionWindowInput {
  id: string;
  createdAt: number;
  /** 缺省 = 未判决 */
  judgedAt?: number;
}

export interface WisdomStats {
  total: number;
  byStatus: Record<WisdomStatus, number>;
  avgConfidence: number;
  avgPriority: number;
  totalApplied: number;
  totalContested: number;
}

/**
 * WisdomStore — 判断范式存储
 *
 * 写入只经 admit*（门控在 wisdom-gates）。检索主路径是 selectForInjection。
 */
export interface WisdomStore {
  readonly name: string;
  admit(
    input: AdmitWisdomInput,
    options?: { allowedMemoryIds?: ReadonlySet<string> },
  ): Promise<AdmitWisdomResult>;
  get(id: string): Promise<WisdomEntry | null>;
  /** 注入选择：core + scenario（不含 retired/superseded/candidate） */
  selectForInjection(query: WisdomInjectQuery): Promise<WisdomInjectPick[]>;
  /** 治理全量读（含 contested；不含 superseded 链内容可另取） */
  listForGovern(filter?: { includeRetired?: boolean }): Promise<WisdomEntry[]>;
  update(id: string, patch: Partial<WisdomEntry>): Promise<void>;
  softRetire(id: string, meta: { by: string; reason: WisdomRetireReason | string }): Promise<void>;
  /** 弱归因结局入账（含 confidence/状态迁移）；config 缺省用默认评估参数 */
  recordOutcomes(events: WisdomOutcomeEvent[], config?: WisdomEvaluationConfig): Promise<void>;
  /** 归因窗口：run 收尾记账；返回窗口 id */
  recordAttributionWindow(input: WisdomAttributionWindowInput): Promise<string>;
  /** 未判决窗口（判官取件；createdAt 升序；缺省上限 500，两实现一致） */
  listPendingWindows(limit?: number): Promise<WisdomAttributionWindow[]>;
  /**
   * 标记窗口已判决（`judged_at IS NULL` 原子标记；先标记后发判决事件：宁丢勿重）。
   *
   * @returns 本次真正被标记的 id（已被他方标记的不在内——调用方只对返回集发
   *判决事件，构成跨进程幂等）
   */
  markWindowsJudged(ids: string[], at?: number): Promise<string[]>;
  /** 清理 judgedAt 早于 before 的旧窗口（保留期外） */
  pruneWindows(before: number): Promise<void>;
  stats(): Promise<WisdomStats>;
}

// ── Cognition ──
// 规范：arch/cognition-graph-formation.md（持证关系 / 结构同一性 / 快慢两态）

/** 概念种类 — 基本层级偏置 */
export type ConceptKind = 'entity' | 'construct' | 'method' | 'problem' | 'constraint';

export const CONCEPT_KINDS: readonly ConceptKind[] = [
  'entity',
  'construct',
  'method',
  'problem',
  'constraint',
] as const;

/** 关系类型；`related` 为弱边（共现级） */
export type ConceptRelationType =
  | 'causes'
  | 'part_of'
  | 'opposes'
  | 'similar_to'
  | 'evolves_to'
  | 'related';

export const CONCEPT_RELATION_TYPES: readonly ConceptRelationType[] = [
  'causes',
  'part_of',
  'opposes',
  'similar_to',
  'evolves_to',
  'related',
] as const;

/** 强关系（需持证）；`related` / `similar_to` 不在此列 */
export const STRONG_RELATION_TYPES: readonly ConceptRelationType[] = [
  'causes',
  'part_of',
  'opposes',
  'evolves_to',
] as const;

/** 概念/边运行时状态（与 Memory 对齐） */
export type ConceptStatus = 'shadow' | 'active' | 'strengthened';

/** 证据形态 — 持证件字段 */
export type EvidenceClass = 'causal' | 'mereonymy' | 'negation' | 'analogy' | 'evolution' | 'cooccur';

/** 边持证件：强边入库必填 */
export interface EdgeBasis {
  /** 独立支撑命题 */
  memoryIds: string[];
  /** 证据中的原句片段（须 ⊆ evidence/contextSlice） */
  cue: string;
  evidenceClass: EvidenceClass;
  licensedAt: number;
}

/** 概念节点（义项，非词面） */
/** 口径修订条目（活口径版本链的 provenance） */
export interface ConceptDescriptionRevision {
  /** 被替换的旧口径文本 */
  text: string;
  /** 将其替换掉的定义命题（谁改的口径） */
  memoryId?: string;
  /** 替换时间 */
  at: number;
}

export interface ConceptNode {
  id: string;
  name: string;
  kind: ConceptKind;
  /** 原型描述（含论域） */
  description?: string;
  /** 活口径版本链：定义类命题覆盖 description 时被替换的旧口径（最近旧版在前，cap 5） */
  descriptionHistory?: ConceptDescriptionRevision[];
  /** 兄弟面别名（同主题异名归并、标识符原名） */
  aliases?: string[];
  frequency: number;
  memoryIds: string[];
  /** 论域标签（多值；不参与义项判定——义项只看 kind，合并时取并集） */
  domain: string[];
  status: ConceptStatus;
  embedding?: number[] | null;
  createdAt: number;
  updatedAt: number;
}

/** 概念关系 */
export interface ConceptEdge {
  id: string;
  sourceId: string;
  targetId: string;
  relationType: ConceptRelationType;
  strength: number;
  description?: string;
  status: ConceptStatus;
  basis: EdgeBasis;
  createdAt: number;
  updatedAt: number;
}

/** 认知图谱 */
export interface ConceptGraph {
  nodes: ConceptNode[];
  edges: ConceptEdge[];
}

/** 合并候选（近阈带 / 指纹可疑） */
export interface MergeCandidate {
  id: string;
  leftId: string;
  rightId: string;
  reason: string;
  distance: number | null;
  fingerprintDiff: string[];
  status: 'open' | 'merged' | 'kept_split' | 'dropped';
  createdAt: number;
  resolvedAt?: number;
  resolvedAction?: string;
}

/** `causal_candidate` 等旁路假设，不进慢图强边 */
export interface EdgeAux {
  id: string;
  edgeKey: string;
  kind: 'causal_candidate';
  memoryIds: string[];
  cue: string;
  /** 一句关系释义（约束边释义在候选期不丢，转正时有恢复来源） */
  description?: string;
  note?: string;
  createdAt: number;
}

export type AdmitConceptAction = 'created' | 'merged' | 'merge_candidate' | 'candidate_parked' | 'rejected';

export interface AdmitConceptResult {
  action: AdmitConceptAction;
  /** created / merged 时的节点 id */
  id?: string;
  /** merge_candidate 与 candidate_parked 时的候选 id */
  candidateId?: string;
  reason?: ConceptGateReason;
  message?: string;
}

export type AdmitEdgeAction = 'active' | 'shadow' | 'demoted' | 'rejected' | 'candidate_only';

export interface AdmitEdgeResult {
  action: AdmitEdgeAction;
  edgeId?: string;
  /** demoted 时实际入库的关系类型 */
  relationType?: ConceptRelationType;
  reason?: ConceptGateReason;
  message?: string;
}

export type ConceptGateReason =
  | 'ok'
  | 'empty_name'
  | 'invalid_kind'
  | 'invalid_relation'
  | 'mdl_insufficient'
  | 'pseudo_concept'
  | 'secret_like'
  | 'budget_node'
  | 'budget_edge'
  | 'cue_mismatch'
  | 'endpoint_not_admitted'
  | 'definition_requires_description'
  | 'identifier_name'
  | 'name_single_line'
  | 'multi_evidence_required'
  | 'cooccur_no_escalation'
  | 'demoted_related'
  | 'candidate_only'
  | 'fingerprint_conflict'
  | 'capacity_admit_stop'
  | 'no_context_slice';

export interface AdmitConceptInput {
  name: string;
  kind: ConceptKind;
  description?: string;
  /** 论域标签（多值；不参与义项判定，合并时取并集） */
  domain?: string[];
  /** 兄弟面别名（同主题异名归并后保留；标识符原名等） */
  aliases?: string[];
  memoryIds?: string[];
  /** 提出该概念的命题条数（MDL）；缺省用 memoryIds.length */
  supportCount?: number;
  /** 出生通道：`definition`=定义直生（定义权即出生权，跳过计票门槛）；缺省 `theme`=复现计票（≥2 票出生） */
  birthChannel?: 'definition' | 'theme';
}

/**
 * 概念出生候选（复现计票区）——1 票暂存，满 2 票转正出生；TTL 到期未满则遗忘。
 * 票 = 不同 memoryIds（同命题重复提案幂等去重）；votes 冗余列，以 memoryIds.size 为准。
 */
export interface BirthCandidate {
  id: string;
  /** 归一名（normName，匹配键） */
  nameKey: string;
  /** 展示名（首见名） */
  name: string;
  kind: ConceptKind;
  description?: string;
  domain: string[];
  /** 兄弟面别名（同主题异名归并后保留） */
  aliases: string[];
  /** 票源命题 */
  memoryIds: string[];
  createdAt: number;
  updatedAt: number;
  /** TTL 到期仍 <2 票 → 遗忘 */
  expiresAt: number;
}

export interface AdmitEdgeInput {
  sourceId: string;
  targetId: string;
  relationType: ConceptRelationType;
  strength: number;
  description?: string;
  basis: EdgeBasis;
  /** 用于 cue 校验的证据/语境全文；缺省跳过 cue 子串校验（仅类型门控） */
  evidenceText?: string;
}

export interface SpreadingActivateOptions {
  /** BFS/扩散深度（默认 2） */
  depth?: number;
  /** 距离衰减（默认 0.55） */
  delta?: number;
  /** 激活地板（默认 0.08） */
  tau?: number;
  /** 节点上限（默认 40） */
  limit?: number;
  /** 仅这些 status（默认 active + strengthened） */
  statuses?: ConceptStatus[];
}

export interface ActivatedGraph extends ConceptGraph {
  /** nodeId → 激活值 */
  activation: Record<string, number>;
  seeds: string[];
}

export interface ConceptGraphStats {
  nodes: number;
  edges: number;
  byStatus: Record<ConceptStatus, number>;
  byKind: Record<ConceptKind, number>;
  openMergeCandidates: number;
  causalCandidates: number;
  /** 出生候选区在册（未满票、未到期） */
  birthCandidates: number;
  /**
   * 容量三态（OP-9）：由 store 自身 warn/stop 阈值判定（与出生闸同一判据——单源，
   * 报表不得自设第二套阈值）；'warn' 档触发出生 MDL 门槛收紧。
   */
  capacityLevel: 'ok' | 'warn' | 'admit_stop';
}

export interface DecayResult {
  decayedEdges: number;
  gcNodes: number;
  gcEdges: number;
  /** anchor:missing GC（OP-9）：支撑命题全部悬空（锚失）的节点清理数 */
  anchorMissingGc: number;
  /** 部分支撑悬空的节点数（memory_ids 清洗只留有效引用） */
  danglingSupportsTrimmed: number;
}

/**
 * ConceptGraphStore — 认知图谱存储
 *
 * 写入只经 admit*（门控在 layers 之上的 cognition-gates / conceptualizer）。
 * 检索主路径是 spreadingActivate；getFullGraph 供巩固与 health。
 */
export interface ConceptGraphStore {
  admitConcept(input: AdmitConceptInput): Promise<AdmitConceptResult>;
  admitEdge(input: AdmitEdgeInput): Promise<AdmitEdgeResult>;
  /** 记录「假因果」假设，不进慢图 */
  addCausalCandidate(input: {
    sourceId: string;
    targetId: string;
    memoryIds: string[];
    cue: string;
    /** 一句关系释义（候选期保留，转正时有恢复来源） */
    description?: string;
    note?: string;
  }): Promise<void>;
  /** 列出因果候选（旁路假设），与 listBirthCandidates/listMergeCandidates 对称 */
  listCausalCandidates(limit?: number): Promise<EdgeAux[]>;
  listMergeCandidates(limit?: number): Promise<MergeCandidate[]>;
  /** 出生候选区（复现计票）：列出在 TTL 内的 1 票候选 */
  listBirthCandidates(limit?: number): Promise<BirthCandidate[]>;
  /** 清理 TTL 到期仍未满 2 票的出生候选（遗忘）；返回清理数 */
  expireBirthCandidates(now?: number): Promise<number>;
  /**
   * 挂载别名（跨名合并 / LLM 裁决 / 人工裁决后）。边界（2026-11-19 拍板）：跨名不自动
   * 合并——alias 只在裁决动作后挂载，此为唯一挂载入口。
   *
   * @param conceptId - 目标概念
   * @param alias - 别名原文
   * @param source - 来源标记（审计用）
   * @returns 概念存在与否
   */
  attachAlias(
    conceptId: string,
    alias: string,
    source?: 'merge' | 'adjudicated' | 'manual',
  ): Promise<boolean>;
  /** 按别名键查概念（alias_key = normName(alias)；多命中取最早创建） */
  findByAliasKey(aliasKey: string): Promise<ConceptNode | null>;
  /**
   * 存量重嵌（OP-9R 9R-a）：`embedding_version < 1` 的行按 name+description 重嵌。
   * 可重入幂等；单批 limit 限流；无 embedding provider 零操作。
   *
   * @param limit - 单批最大行数
   * @returns 本批成功重嵌行数
   */
  reembedLegacyConcepts(limit?: number): Promise<number>;
  resolveMerge(
    id: string,
    action: 'merge' | 'keep_split' | 'drop',
    /** merge 时可指定规范 kind（LLM 裁决 kind≠ 对合并后落规范义项） */
    options?: { canonicalKind?: ConceptKind },
  ): Promise<void>;

  /** 语义种子能力：已注入 embeddingProvider 可做查询向量近邻；false 时 CognitionLayer 降级纯词面 */
  readonly supportsSemanticSeeds: boolean;

  /**
   * 查询语义种子：向量近邻概念名（近者优先，距离 ≤ candidateBandHi）。
   * 由 store 自有 embeddingProvider 嵌入查询文本——与写入侧同源同维，调用方无需持 provider。
   *
   * @param query - 查询文本
   * @param k - 种子上限（缺省 4）
   * @returns 概念名列表；provider 缺失/嵌入失败/无近邻/维度失配 → 空数组（增强路径不 fail）
   */
  semanticSeeds(query: string, k?: number): Promise<string[]>;
  /** Hebbian 加强（使用痕迹 / 新证据） */
  reinforce(input: {
    nodeIds?: string[];
    edgeIds?: string[];
    /** 0–1 证据强度 */
    evidenceStrength?: number;
  }): Promise<void>;
  /** 反证：降权或改型 */
  counterEvidence(input: {
    edgeId: string;
    memoryId?: string;
    /** 是否改标 opposes */
    markOpposes?: boolean;
  }): Promise<void>;
  promote(ids: string[], to: 'active' | 'strengthened'): Promise<void>;
  demote(ids: string[], to: 'shadow'): Promise<void>;
  applyDecay(now?: number): Promise<DecayResult>;
  spreadingActivate(
    seeds: string[],
    options?: SpreadingActivateOptions,
  ): Promise<ActivatedGraph>;
  getFullGraph(): Promise<ConceptGraph>;
  stats(): Promise<ConceptGraphStats>;
}

// ── 写入槽位（memory 工具 / Steward 共用） ──

export interface MemoryWriteSlot {
  type: MemoryType;
  /** 原子命题 */
  proposition: string;
  /** 证据原话或定位 */
  evidence: string;
  /** 当…时应/不应… */
  futureUse?: string;
  anchors?: string[];
  channel: MemoryChannel;
  importance?: number;
  tags?: string[];
  /** 命题成立时刻（epoch ms）；时效敏感 fact 建议写入 */
  asOf?: number;
}

/** 门控/置信度可调用的 store 入参 */
export type MemoryStoreInput = Omit<MemoryEntry, 'id' | 'accessCount' | 'lastAccessedAt' | 'createdAt' | 'decayFactor'>;
