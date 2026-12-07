/**
 * Memory 检索排序与相关性地板
 *
 * 向量路径必须先过相似度地板再按「相关性 + 质量」混合排序；
 * 无命中时宁缺毋滥返回空，禁止用高 quality 无关条目填满 limit。
 * 唯一例外是锚点精确命中旁路（`anchor-match.ts`）：标识符硬匹配（路径/版本串/
 * 错误码）置信高于任何余弦分，可在地板下再准入——那是检索旁路，不是关键词回填。
 *
 * @module harness/memory/retrieval-rank
 */

import type { MemoryEntry } from './types.js';

/** 向量路径默认最低余弦相似度（低于则丢弃） */
export const DEFAULT_MIN_SIMILARITY = 0.35;

/** 混合排序中相似度权重（其余给 quality = importance×confidence×decay） */
export const DEFAULT_SIMILARITY_WEIGHT = 0.65;

/** 关键词路径最低字段命中分（strong content=3 / weak content=1.5） */
/** 默认 3：strong 单命中可通过；仅 weak 二元组（×0.5）不足以过关 */
export const DEFAULT_MIN_KEYWORD_SCORE = 3;

/** near-miss 采样带宽：[floor−δ, floor) 的落选条目记为调参样本（OP-RECALL-1 P3） */
export const DEFAULT_NEAR_MISS_DELTA = 0.05;

/**
 * 记忆质量分（与相关性无关的「值不值得注入」）
 *
 * @param entry - 记忆条目
 * @returns importance × confidence × decayFactor，范围约 [0,1]
 */
export function qualityScore(entry: Pick<MemoryEntry, 'importance' | 'confidence' | 'decayFactor'>): number {
  return entry.importance * entry.confidence * entry.decayFactor;
}

/**
 * 地形闸平坦阈值（OP-RECALL-2 L2）：top1 − topK 小于此值 = 查询在本语料无区分力。
 * 首版常量，调优面见 arch/recall-subject-gate.md §6。
 */
export const DEFAULT_LANDSCAPE_FLAT_MARGIN = 0.1;

/**
 * 强命中水位（OP-RECALL-2 L2）：top1 ≥ 此值的平坦集视为「同题多命中」不丢弃
 * ——平坦 ≠ 无关（5 条同题条目也平坦），垃圾带（0.5–0.7）与同题带（≥0.8）
 * 之间的边界为首版常量，随遥测调优。
 */
export const DEFAULT_LANDSCAPE_STRONG_HIT = 0.75;

/**
 * 是否丢弃平坦地形的向量命中（OP-RECALL-2 L2，仅注入路径开启）。
 *
 * 丢弃条件（三条同时）：≥3 个过地板命中（样本不足不判平坦）；top1 − top5
 * （不足 5 个取末位）< `flatMargin`（无区分力）；top1 < `strongHit`（未到
 * 强命中水位，防误杀同题多命中）。
 *
 * @param similarities - 过地板命中相似度（任意序）
 * @returns true = 向量命中应整体丢弃（锚点硬命中不受影响）
 */
export function shouldDropFlatLandscape(
  similarities: readonly number[],
  flatMargin = DEFAULT_LANDSCAPE_FLAT_MARGIN,
  strongHit = DEFAULT_LANDSCAPE_STRONG_HIT,
): boolean {
  const sorted = [...similarities].sort((a, b) => b - a);
  if (sorted.length < 3) return false;
  const k = Math.min(5, sorted.length);
  return sorted[0]! - sorted[k - 1]! < flatMargin && sorted[0]! < strongHit;
}

/**
 * 混合排序分：相关性与质量线性加权
 *
 * @param similarity - 余弦相似度 [0,1]
 * @param quality - qualityScore
 * @param similarityWeight - 相似度权重 [0,1]
 * @returns 越大越优先
 */
export function blendRank(
  similarity: number,
  quality: number,
  similarityWeight: number = DEFAULT_SIMILARITY_WEIGHT,
): number {
  const w = Math.min(1, Math.max(0, similarityWeight));
  return w * similarity + (1 - w) * quality;
}

/**
 * 是否达到向量相关性地板
 *
 * @param similarity - 余弦相似度
 * @param minSimilarity - 地板；undefined 用默认
 */
export function passesSimilarityFloor(
  similarity: number,
  minSimilarity?: number,
): boolean {
  const floor = minSimilarity ?? DEFAULT_MIN_SIMILARITY;
  return similarity >= floor;
}

/**
 * 解析检索相关性旋钮（query 覆盖 options / 默认）
 *
 * @param queryMin - MemoryQuery.minSimilarity
 * @param queryMinKeyword - MemoryQuery.minKeywordScore
 * @param optionsMin - store 选项 minSimilarity
 * @param optionsMinKeyword - store 选项 minKeywordScore
 */
export function resolveRetrievalKnobs(
  queryMin?: number,
  queryMinKeyword?: number,
  optionsMin?: number,
  optionsMinKeyword?: number,
): { minSimilarity: number; minKeywordScore: number } {
  return {
    minSimilarity: queryMin ?? optionsMin ?? DEFAULT_MIN_SIMILARITY,
    minKeywordScore: queryMinKeyword ?? optionsMinKeyword ?? DEFAULT_MIN_KEYWORD_SCORE,
  };
}
