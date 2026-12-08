/**
 * Wisdom formation — 炼制解析、场景匹配、注入排版
 *
 * LLM 判「是不是范式、适用域」；本模块做结构解析 + admit 门控 + 关键词场景匹配。
 * 禁止 session 全文 ETL。规范：arch/wisdom-layer-formation.md §6 / §9。
 *
 * @module harness/memory/wisdom-formation
 */

import type {
  AdmitWisdomInput,
  AdmitWisdomResult,
  WisdomEntry,
  WisdomInjectPick,
  WisdomKind,
  WisdomStore,
} from './types.js';
import { WISDOM_KINDS } from './types.js';
import { wisdomInjectScore } from './wisdom-policy.js';
import { evaluateWisdomGate } from './wisdom-gates.js';
import type { EmbeddingProvider } from './sqlite/embedding.js';
import { cosineDistance } from './sqlite/vector-search.js';

// ── LLM 输出解析 ──

export interface RawWisdomFormationOutput {
  items?: unknown;
  droppedNotes?: unknown;
}

export interface ParsedWisdomItem {
  statement: string;
  rationale?: string;
  problemTypes: string[];
  signals?: string[];
  antiScenarios?: string[];
  questions?: string[];
  biases?: string[];
  posture?: string;
  memoryIds: string[];
  conceptIds?: string[];
  exceptions?: string[];
  kind: WisdomKind;
  /** 取代已有范式（LLM 对照库内已有范式后给出；指向被取代条目 id） */
  supersedesId?: string;
}

export interface ParsedWisdomFormation {
  items: ParsedWisdomItem[];
  droppedNotes: string[];
}

function asString(v: unknown): string {
  return typeof v === 'string' ? v.trim() : '';
}

function asStringArray(v: unknown): string[] {
  if (!Array.isArray(v)) return [];
  return v.map((x) => asString(x)).filter(Boolean);
}

function parseKind(v: unknown): WisdomKind | null {
  const s = asString(v) as WisdomKind;
  return WISDOM_KINDS.includes(s) ? s : null;
}

/**
 * 从 LLM 文本提取 `{items, droppedNotes}`。
 *
 * @param text - LLM 输出
 * @returns 解析结果或 null
 */
export function parseWisdomFormationJson(text: string): RawWisdomFormationOutput | null {
  const start = text.indexOf('{');
  if (start === -1) return null;
  const end = text.lastIndexOf('}');
  if (end <= start) return null;
  try {
    const obj = JSON.parse(text.slice(start, end + 1)) as unknown;
    if (!obj || typeof obj !== 'object') return null;
    return obj as RawWisdomFormationOutput;
  } catch {
    return null;
  }
}

/**
 * 归一化 raw → 严格 Parsed（丢弃残缺项，不半写）。
 *
 * @param raw - 解析后的 JSON
 * @returns 有效 items 与丢弃说明
 */
export function normalizeWisdomFormation(
  raw: RawWisdomFormationOutput,
): ParsedWisdomFormation {
  const items: ParsedWisdomItem[] = [];
  const droppedNotes = asStringArray(raw.droppedNotes);
  const list = Array.isArray(raw.items) ? raw.items : [];
  for (const it of list) {
    if (!it || typeof it !== 'object') {
      droppedNotes.push('non_object_item');
      continue;
    }
    const o = it as Record<string, unknown>;
    const statement = asString(o.statement);
    const scenarioObj =
      typeof o.scenario === 'object' && o.scenario && !Array.isArray(o.scenario)
        ? (o.scenario as Record<string, unknown>)
        : {};
    const pts = asStringArray(o.problemTypes).length
      ? asStringArray(o.problemTypes)
      : asStringArray(scenarioObj.problemTypes);
    const signals = asStringArray(o.signals ?? scenarioObj.signals);
    const antiScenarios = asStringArray(o.antiScenarios ?? scenarioObj.antiScenarios);
    const effect = (typeof o.effect === 'object' && o.effect ? o.effect : o) as Record<string, unknown>;
    const questions = asStringArray(effect.questions ?? o.questions);
    const biases = asStringArray(effect.biases ?? o.biases);
    const posture = asString(effect.posture ?? o.posture);
    const derived = (typeof o.derivedFrom === 'object' && o.derivedFrom
      ? o.derivedFrom
      : o) as Record<string, unknown>;
    const memoryIds = asStringArray(derived.memoryIds ?? o.memoryIds);
    const conceptIds = asStringArray(derived.conceptIds ?? o.conceptIds);
    const kind = parseKind(o.kind);
    const supersedesId = asString(o.supersedesId) || undefined;

    if (!statement || pts.length === 0) {
      droppedNotes.push(`incomplete:${statement.slice(0, 24) || 'empty'}`);
      continue;
    }
    if (!questions.length && !biases.length && !posture) {
      droppedNotes.push(`no_effect:${statement.slice(0, 24)}`);
      continue;
    }
    if (memoryIds.length === 0 && conceptIds.length === 0 && !supersedesId) {
      droppedNotes.push(`no_derived:${statement.slice(0, 24)}`);
      continue;
    }
    if (!kind) {
      droppedNotes.push(`invalid_kind:${asString(o.kind).slice(0, 16)}`);
      continue;
    }

    items.push({
      statement,
      rationale: asString(o.rationale) || undefined,
      problemTypes: pts,
      signals: signals.length ? signals : undefined,
      antiScenarios: antiScenarios.length ? antiScenarios : undefined,
      questions: questions.length ? questions : undefined,
      biases: biases.length ? biases : undefined,
      posture: posture || undefined,
      memoryIds,
      conceptIds: conceptIds.length ? conceptIds : undefined,
      exceptions: asStringArray(o.exceptions).length
        ? asStringArray(o.exceptions)
        : undefined,
      kind,
      supersedesId,
    });
  }
  return { items, droppedNotes };
}

/**
 * Parsed → AdmitWisdomInput（distilled 默认）。
 *
 * @param item - 已归一项
 * @param options - origin / supersedesId
 * @returns admit 入参
 */
export function toAdmitWisdomInput(
  item: ParsedWisdomItem,
  options?: { origin?: AdmitWisdomInput['origin']; supersedesId?: string },
): AdmitWisdomInput {
  return {
    statement: item.statement,
    rationale: item.rationale,
    scenario: {
      problemTypes: item.problemTypes,
      signals: item.signals,
      antiScenarios: item.antiScenarios,
    },
    effect: {
      questions: item.questions,
      biases: item.biases,
      posture: item.posture,
    },
    derivedFrom: {
      memoryIds: item.memoryIds,
      conceptIds: item.conceptIds,
    },
    kind: item.kind,
    origin: options?.origin ?? 'distilled',
    exceptions: item.exceptions,
    supersedesId: options?.supersedesId,
  };
}

/**
 * 炼制解析并逐条 admit。
 *
 * @param llmText - LLM 原文
 * @param store - WisdomStore
 * @param options - origin / maxItems
 * @returns admit 结果与丢弃笔记
 */
export async function formAndAdmit(
  llmText: string,
  store: WisdomStore,
  options?: {
    origin?: AdmitWisdomInput['origin'];
    maxItems?: number;
    allowedMemoryIds?: ReadonlySet<string>;
    dryRun?: boolean;
  },
): Promise<{ results: AdmitWisdomResult[]; droppedNotes: string[] }> {
  const raw = parseWisdomFormationJson(llmText);
  if (!raw) {
    return {
      results: [{ action: 'rejected', reason: 'empty_statement', message: 'parse_failed' }],
      droppedNotes: ['parse_failed'],
    };
  }
  const { items, droppedNotes } = normalizeWisdomFormation(raw);
  const maxItems = options?.maxItems ?? 3;
  // M4：dryRun 与真实 admit 的查重口径一致（全部存活条目参与 duplicate/near-dup/对立）
  const existing = options?.dryRun
    ? (await store.listForGovern()).filter(
        (w) => w.status !== 'retired' && w.status !== 'superseded',
      )
    : undefined;
  const results: AdmitWisdomResult[] = [];
  for (const item of items.slice(0, maxItems)) {
    let allowedIds = options?.allowedMemoryIds;
    if (item.supersedesId) {
      // supersede 继承被取代者的溯源：已覆盖语料被排除出证据包后，「同源精炼」
      // 的自然溯源不在白名单里——并入目标 derivedFrom，取代主路径才通
      const target = await store.get(item.supersedesId);
      const inherited = target?.derivedFrom?.memoryIds ?? [];
      if (!item.memoryIds.length && inherited.length) {
        item.memoryIds = [...inherited];
      }
      if (options?.allowedMemoryIds && inherited.length) {
        allowedIds = new Set([...options.allowedMemoryIds, ...inherited]);
      }
    }
    const input = toAdmitWisdomInput(item, {
      origin: options?.origin,
      supersedesId: item.supersedesId,
    });
    if (options?.dryRun) {
      const gate = evaluateWisdomGate(input, {
        allowedMemoryIds: allowedIds,
        existing,
      });
      results.push(
        gate.ok
          ? { action: 'created', message: 'dry_run' }
          : { action: 'rejected', reason: gate.reason, message: gate.message },
      );
      continue;
    }
    results.push(await store.admit(input, { allowedMemoryIds: allowedIds }));
  }
  return { results, droppedNotes };
}

// ── 场景匹配（字面旁路 + 语义主判，OP-5；LLM 不进每轮路径） ──

/** 场景词分段：按空白/标点/符号（含 。.!?-_ 等）切碎成长描述句的短语碎片（≥2 字），使「任务快照」「system」等片段可独立命中。 */
function segmentScenarioWord(w: string): string[] {
  return w
    .split(/[\s\p{P}\p{S}\\]+/u)
    .map((s) => s.trim())
    .filter((s) => s.length >= 2);
}

/**
 * 场景匹配判定（字面旁路 + 语义主判）：分值 + fullHit 标记 + anti 排除 + 命中来源（via）。
 *
 * 匹配单位是**分段**（长描述句切短语后逐段匹配）：任一段全字面命中记 2 分，
 * 仅 2-gram 弱重叠记 1 分。fullHit = 存在长度 ≥3 的分段全字面命中——
 * trial 的 scenario 入场券只认 fullHit（弱重叠不算，2 字通用词也不够格）。
 *
 * **语义补位（OP-5 场景匹配语义化）**：字面全命中是旁路（强证据直接认，不再过语义）；
 * 字面弱/无命中时由 `semantic`（embedding 相似度）主判——同义改写不再漏。语义命中线
 * {@link SEMANTIC_MATCH_THRESHOLD}、语义 trial 入场券 {@link SEMANTIC_FULL_HIT_THRESHOLD}。
 *
 * antiScenarios 是排除条件（误触发会静默丢范式），要求更强证据才触发：整串命中，或长度
 * ≥3 的分段命中（2 字碎片歧义大，如「越权」不应压制修越权 bug 的任务）。**anti 保持字面
 * 保守**：语义相似不等于适用，不给语义翻案。
 *
 * @param entry - 条目
 * @param text - 本轮查询/任务文本
 * @param semantic - 可选语义相似度 [0,1]（`createEmbeddingScenarioMatcher` 计算；缺省=纯字面）
 * @returns score∈[0,1]（无命中为 0）；fullHit=字面 ≥3 字分段全命中或语义 ≥ FULL 阈值；excluded=anti 命中
 */
export function scenarioMatchDetail(
  entry: WisdomEntry,
  text: string,
  semantic?: number,
  thresholds?: { matchThreshold?: number; fullHitThreshold?: number },
): { score: number; fullHit: boolean; excluded: boolean; via: 'literal' | 'semantic' | 'none' } {
  const matchThreshold = thresholds?.matchThreshold ?? SEMANTIC_MATCH_THRESHOLD;
  const fullHitThreshold = thresholds?.fullHitThreshold ?? SEMANTIC_FULL_HIT_THRESHOLD;
  const q = text.toLowerCase();
  if (!q.trim()) return { score: 0, fullHit: false, excluded: false, via: 'none' };
  const anti = (entry.scenario.antiScenarios ?? []).map((s) => s.toLowerCase());
  for (const a of anti) {
    if (!a) continue;
    // anti 排除保持字面保守（误触发会静默丢范式）：不给语义翻案——语义相似不等于适用
    if (q.includes(a)) return { score: 0, fullHit: false, excluded: true, via: 'none' };
    if (segmentScenarioWord(a).some((seg) => seg.length >= 3 && q.includes(seg))) {
      return { score: 0, fullHit: false, excluded: true, via: 'none' };
    }
  }

  const words = entry.scenario.problemTypes
    .concat(entry.scenario.signals ?? [])
    .flatMap((w) => segmentScenarioWord(w.toLowerCase()));
  const sem = clamp01(semantic);
  const semHit = sem >= matchThreshold;
  if (words.length === 0) {
    // 无字面锚但语义强命中（OP-5 场景匹配语义化）：同义改写不再漏
    return semHit
      ? { score: sem, fullHit: sem >= fullHitThreshold, excluded: false, via: 'semantic' }
      : { score: 0, fullHit: false, excluded: false, via: 'none' };
  }

  let hit = 0;
  let fullHit = false;
  for (const w of words) {
    if (!w) continue;
    if (q.includes(w)) {
      hit += 2;
      if (w.length >= 3) fullHit = true;
    } else if (overlapChars(q, w)) hit += 1;
  }
  const literalScore = hit === 0 ? 0 : Math.min(1, hit / (words.length * 2));
  // 形态 = 字面旁路 + 语义主判（OP-RECALL-1 同款）：字面全命中直接认（强证据不再过语义）；
  // 字面弱/无命中由语义补位。fullHit（trial 入场券）= 字面 fullHit 或语义 ≥ FULL 阈值。
  // 语义分只有过 matchThreshold 才参与（评审 F4：同一阈值在旁路/主判路径口径一致）。
  if (fullHit) {
    return {
      score: Math.max(literalScore, semHit ? sem : 0),
      fullHit: true,
      excluded: false,
      via: 'literal',
    };
  }
  if (semHit) {
    return {
      score: Math.max(literalScore, sem),
      fullHit: sem >= fullHitThreshold,
      excluded: false,
      via: 'semantic',
    };
  }
  return { score: literalScore, fullHit: false, excluded: false, via: hit > 0 ? 'literal' : 'none' };
}

/**
 * 语义场景匹配阈值（OP-5）：语义主判的命中线。初值取保守 0.40——存量校准数据
 * （查询句→名 相关对 0.41–0.59）是 name-only 旧口径，**不可迁移到 name+description
 * 新口径**；0.40/0.60 均为待标定初值。标定观测面：注入遥测 `semantic_hits` +
 * `ScenarioSemanticMatcher.failureCount`（评审 F6：无观测面则标定无法开始）。
 */
export const SEMANTIC_MATCH_THRESHOLD = 0.4;
/**
 * 语义全命中阈值（OP-5）：语义版 trial 入场券（未验证假设不给模糊入场，与字面
 * fullHit 的「≥3 字全命中」同强度要求）。同待观察池标定（高于旧口径相关对上界
 * 是有意保守：新口径未测前宁可少发入场券）。
 */
export const SEMANTIC_FULL_HIT_THRESHOLD = 0.6;

function clamp01(v: number | undefined): number {
  return Number.isFinite(v) ? Math.max(0, Math.min(1, v as number)) : 0;
}

/** 语义场景匹配器（注入侧）：向量相似度判「场景标签 ↔ 本轮任务文本」 */
export interface ScenarioSemanticMatcher {
  /**
   * 批量语义相似度。条目侧向量缓存（键=id，按 scenario 判等覆盖写）+ 查询单槽缓存；
   * **批量嵌入**（评审 F2：逐条串行在端点故障时退化为 N×timeout 阻塞每轮装配）。
   * 嵌入失败整批降级空表（= 全部退回字面判定）并计入 failureCount；失败/空向量
   * **不入缓存**（瞬时故障不永久封死该文本，评审 F9）。
   *
   * @param entries - 条目（场景标签向量缓存键 = id + scenario）
   * @param text - 本轮查询/任务文本
   * @returns id → 相似度 [0,1]（空表 = 语义判定不可用，调用方走字面）
   */
  similarities(
    entries: ReadonlyArray<Pick<WisdomEntry, 'id' | 'scenario'>>,
    text: string,
  ): Promise<Map<string, number>>;
  /** 累计嵌入失败批次数（遥测/阈值标定观测） */
  readonly failureCount: number;
}

/** 场景标签嵌入文本：problemTypes + signals（anti 不进向量——排除是字面保守语义） */
function scenarioEmbeddingText(scenario: {
  problemTypes: string[];
  signals?: string[];
}): string {
  return [...scenario.problemTypes, ...(scenario.signals ?? [])].filter((s) => s.trim()).join('\n');
}

/**
 * 基于 embedding 的语义场景匹配器（OP-5 场景匹配语义化）。LLM 不进每轮路径。
 *
 * @param provider - 嵌入提供方
 * @returns 语义匹配器
 */
export function createEmbeddingScenarioMatcher(
  provider: EmbeddingProvider,
): ScenarioSemanticMatcher {
  // 条目向量缓存（评审 F3）：键 = id、value 带 scenario 判等——嵌入输入只由 scenario
  // 决定，updatedAt 不进键（否则判决/衰减每来一次就白重嵌一次）；按 id 覆盖写防泄漏。
  const entryVecs = new Map<string, { scenarioKey: string; vec: number[] }>();
  let lastText = '';
  let lastVec: number[] | null = null;
  let failureCount = 0;
  return {
    get failureCount() {
      return failureCount;
    },
    async similarities(entries, text) {
      const out = new Map<string, number>();
      if (!text.trim() || entries.length === 0) return out;
      const need: Array<{ id: string; scenarioKey: string; scenario: { problemTypes: string[]; signals?: string[] } }> = [];
      for (const e of entries) {
        const scenarioKey = JSON.stringify(e.scenario);
        const cached = entryVecs.get(e.id);
        if (cached && cached.scenarioKey === scenarioKey) continue;
        need.push({ id: e.id, scenarioKey, scenario: e.scenario });
      }
      try {
        if (need.length > 0) {
          const vecs = await provider.embedBatch(need.map((n) => scenarioEmbeddingText(n.scenario)));
          for (let i = 0; i < need.length; i++) {
            const v = vecs[i];
            // 空向量 = 该条嵌入失败：不缓存（留待下批），本条不参与语义
            if (v && v.length > 0) {
              entryVecs.set(need[i]!.id, { scenarioKey: need[i]!.scenarioKey, vec: v });
            }
          }
        }
        let qvec: number[] | null = null;
        if (text === lastText && lastVec) {
          qvec = lastVec;
        } else {
          qvec = await provider.embed(text);
          if (qvec.length > 0) {
            lastText = text;
            lastVec = qvec;
          } // 空向量不入缓存（评审 F9）
        }
        if (!qvec || qvec.length === 0) return out;
        for (const e of entries) {
          const v = entryVecs.get(e.id)?.vec;
          if (!v) continue;
          out.set(e.id, Math.max(0, 1 - cosineDistance(v, qvec)));
        }
        return out;
      } catch {
        // 整批嵌入失败：降级空表（全部退回字面判定），不阻断注入；计数供遥测（评审 F2）
        failureCount++;
        return out;
      }
    },
  };
}

/**
 * per-entry 语义分收集（注入侧共享口径，OP-5）：可注入状态过滤 + 批量相似度。
 * 两 store 共用（评审 F8：逐字重复的实现是漂移源；口径=只算 trial/active/strengthened，
 * 终态条目不算——省嵌入、不占缓存）。
 *
 * @param matcher - 语义匹配器
 * @param entries - 候选条目全集（内部按状态过滤）
 * @param text - 本轮文本
 * @returns id → 相似度（空表 = 语义不可用，调用方走字面）
 */
export async function collectSemanticScores(
  matcher: ScenarioSemanticMatcher,
  entries: ReadonlyArray<Pick<WisdomEntry, 'id' | 'scenario'> & { status: WisdomEntry['status'] }>,
  text: string,
): Promise<Map<string, number>> {
  const usable = entries.filter(
    (e) => e.status === 'trial' || e.status === 'active' || e.status === 'strengthened',
  );
  return matcher.similarities(usable, text);
}

/**
 * 场景匹配分（字面旁路 + 语义主判）。
 *
 * @param entry - 条目
 * @param text - 本轮查询/任务文本
 * @param semantic - 可选语义相似度（createEmbeddingScenarioMatcher 计算）
 * @returns [0,1]；无命中为 0
 */
export function scenarioMatchScore(
  entry: WisdomEntry,
  text: string,
  semantic?: number,
): number {
  return scenarioMatchDetail(entry, text, semantic).score;
}

function overlapChars(q: string, w: string): boolean {
  // CJK 友好：词全字面出现在 q 已由 includes 覆盖；此处做 2-gram 弱重叠
  if (w.length < 2) return false;
  for (let i = 0; i < w.length - 1; i++) {
    const g = w.slice(i, i + 2);
    if (q.includes(g)) return true;
  }
  return false;
}

/**
 * core 桶资格：显式跨任务（factory 起源；trial 永不 core）；
 * 场景型条目（含 strengthened）一律 scenario 桶按匹配入场（R2 收紧）。
 * trial 永不进 core——未验证的假设只走场景匹配命中，不常驻刷屏。
 *
 * @param entry - 条目（状态已过 usable 过滤或可独立断言）
 * @returns 是否可进 core 桶
 */
export function isCoreEligible(
  entry: Pick<WisdomEntry, 'status' | 'origin' | 'scenario'>,
): boolean {
  if (entry.status === 'trial') return false;
  // R2 收紧（OP-RECALL-3）：core = 显式跨任务范式 = factory 起源。旧条款「strengthened /
  // problemTypes≥2 自动 core」已废：那把场景型条目当常驻核心每轮硬塞（曝光板行为，不是
  // 召回）。注：曾设「strengthened 且零场景绑定 = 显式 universal」分支，但 admit 门
  // （wisdom-gates empty_problem_types）对一切条目强制非空 problemTypes，该形状生产
  // 不可达（评审 M1）——收束为 factory-only；若未来需要 universal 概念，加显式标记。
  return entry.origin === 'factory';
}

/**
 * 选择注入集：小核心 + 场景匹配。
 *
 * @param entries - 可注入条目（store 已滤状态）
 * @param text - 本轮文本
 * @param options - 条数硬顶；trialMaxItems 缺省 1（弱相关搭车轮转，R4）；includeTrial 缺省 true
 *   （trial 的意义就是被试用）；exposure = per-entry 曝光计数（R4 轮转排序源，缺省全 0）；
 *   semanticScores = per-entry 语义相似度（OP-5 语义匹配，缺省=纯字面）
 * @returns 排序后的注入选择
 */
export function pickForInjection(
  entries: WisdomEntry[],
  text: string,
  options?: {
    coreMaxItems?: number;
    scenarioMaxItems?: number;
    trialMaxItems?: number;
    includeTrial?: boolean;
    exposure?: ReadonlyMap<string, number>;
    semanticScores?: ReadonlyMap<string, number>;
    /** 语义阈值覆盖（OP-5 配置面；缺省 SEMANTIC_MATCH/FULL_HIT 常量） */
    thresholds?: { matchThreshold?: number; fullHitThreshold?: number };
  },
): WisdomInjectPick[] {
  const coreMax = options?.coreMaxItems ?? 8;
  const scenarioMax = options?.scenarioMaxItems ?? 8;
  const trialMax = options?.trialMaxItems ?? 1;
  const includeTrial = options?.includeTrial ?? true;
  const exposure = options?.exposure;
  const semanticScores = options?.semanticScores;

  const usable = entries.filter((e) => {
    if (e.status === 'retired' || e.status === 'superseded' || e.status === 'candidate') return false;
    if (e.status === 'contested') return false;
    if (e.status === 'trial' && !includeTrial) return false;
    return true;
  });

  const scored = usable.map((e) => {
    const m = scenarioMatchDetail(e, text, semanticScores?.get(e.id), options?.thresholds);
    return {
      entry: e,
      match: m.score,
      fullHit: m.fullHit,
      excluded: m.excluded,
      // 语义补位命中（记录制，评审 F1）：随 pick 带出，归因窗口据此落 semanticHitIds
      semanticHit: m.via === 'semantic',
      score: wisdomInjectScore(e, 1),
      scenarioScore: wisdomInjectScore(e, m.score),
    };
  });

  const coreCandidates = scored
    .filter((s) => isCoreEligible(s.entry) && !s.excluded)
    .sort((a, b) => b.score - a.score)
    .slice(0, coreMax)
    .map((s) => ({ entry: s.entry, bucket: 'core' as const, score: 1, semanticHit: s.semanticHit }));

  const coreIds = new Set(coreCandidates.map((c) => c.entry.id));
  // scenario：trial 须全字面命中（bigram 弱重叠不算数——未验证假设不给模糊入场券）
  const scenario = scored
    .filter(
      (s) =>
        s.match > 0 &&
        (s.entry.status !== 'trial' || s.fullHit) &&
        !coreIds.has(s.entry.id),
    )
    .sort((a, b) => b.scenarioScore - a.scenarioScore)
    .slice(0, scenarioMax)
    .map((s) => ({ entry: s.entry, bucket: 'scenario' as const, score: s.match, semanticHit: s.semanticHit }));

  // trial 轮转试用名额（R4 修活）：trial 进不了 core、scenario 又只有全字面命中一张
  // 入场券，保底曝光是晋升管道（trial→active 需判决 used≥3 且 assisted>contested；
  // used 只由结局环记——R3 曝光≠使用）。轮转规则：**弱相关搭车**（match>0 才进轮转池——
  // 完全无关的轮次曝光零信号纯噪声，宁缺勿噪）+ **exposure 升序**（最少被展示者优先，
  // 配 wisdom_exposure 表逐轮清队列），同分旧者先出（createdAt 升序）。anti 命中不
  // 轮转（范式自陈不适用的任务不硬塞）。零弱相关的 trial 长期不曝光会饿死（记
  // spec §6 权衡；wisdom_exposure 可区分「未曝光饿死」与「曝光未用」）。
  const pickedIds = new Set([...coreIds, ...scenario.map((s) => s.entry.id)]);
  const trialRotation =
    trialMax > 0
      ? scored
          .filter(
            (s) =>
              s.entry.status === 'trial' &&
              !pickedIds.has(s.entry.id) &&
              !s.excluded &&
              s.match > 0,
          )
          .sort(
            (a, b) =>
              (exposure?.get(a.entry.id) ?? 0) - (exposure?.get(b.entry.id) ?? 0) ||
              a.entry.createdAt - b.entry.createdAt,
          )
          .slice(0, trialMax)
          .map((s) => ({ entry: s.entry, bucket: 'trial' as const, score: s.match, semanticHit: s.semanticHit }))
      : [];

  return [...coreCandidates, ...scenario, ...trialRotation];
}

// ── 注入排版 ──

/**
 * 按 problemTypes 分组渲染 system 片段（不含 # 思维框架 头，由 WisdomLayer 加）。
 *
 * @param picks - 注入选择
 * @returns 正文
 */
export function formatWisdomBody(picks: WisdomInjectPick[]): string {
  if (picks.length === 0) return '';
  const byType = new Map<string, Array<{ entry: WisdomEntry; bucket: WisdomInjectPick['bucket'] }>>();
  for (const p of picks) {
    const key = p.entry.scenario.problemTypes[0] ?? '通用';
    const list = byType.get(key) ?? [];
    list.push({ entry: p.entry, bucket: p.bucket });
    byType.set(key, list);
  }
  const blocks: string[] = [];
  blocks.push(
    '> 归因：若某条范式实质影响了你的决策，可在回复中引用其 id（如 [wis_xxx]）以便事后验证。',
  );
  for (const [type, list] of byType) {
    const lines = list.map((e) => formatWisdomBullet(e.entry, e.bucket));
    blocks.push(`## 面对「${type}」\n\n${lines.join('\n\n')}`);
  }
  return blocks.join('\n\n');
}

function formatWisdomBullet(e: WisdomEntry, bucket?: WisdomInjectPick['bucket']): string {
  // trial 状态条目未经场景验证，显式标记供模型降权采信（评审 F5：按**状态**不按桶——
  // 语义入场券让 trial 更易进 scenario 桶，标记必须跟随条目状态而非落点桶）
  const marker = e.status === 'trial' ? '[试用] ' : '';
  const parts = [`- ${marker}[${e.id}] ${e.statement}`];
  const effectBits: string[] = [];
  if (e.effect.posture) effectBits.push(`推理姿态：${e.effect.posture}`);
  if (e.effect.questions?.length) effectBits.push(`先问：${e.effect.questions.join('；')}`);
  if (effectBits.length) parts.push(`  ${effectBits.join('。')}。`);
  const anti = e.scenario.antiScenarios?.[0];
  if (anti) parts.push(`  不适用：${anti}`);
  return parts.join('\n');
}
