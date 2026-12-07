/**
 * Cognition 召回种子 — 种子推导与双向匹配（CognitionLayer 与两个 ConceptGraphStore 共用单源）
 *
 * 切词复用记忆检索的分词内核（{@link tokenizeKeywordDetail}）——全库唯一一套切词语义；
 * 这里只承载概念召回的种子策略（强 token、上限、整句兜底、黏连子种子）与匹配谓词
 * （含 description needle 分级）。
 *
 * 单字概念名仅精确命中可召回（不参与包含/反向匹配，防单字误锚）。
 *
 * @module harness/memory/cognition-seeds
 */

import { tokenizeKeywordDetail } from './sqlite/keyword-search.js';

/**
 * 概念名归一（指纹与召回匹配共用；唯一实现，store 内不得另抄）。
 *
 * @param name - 原始概念名
 * @returns trim + 小写
 */
export function normName(name: string): string {
  return name.trim().toLowerCase();
}

export interface DeriveQuerySeedsOptions {
  /** 每个 token 最少字符数（默认 2，与分词内核一致） */
  minTokenLength?: number;
  /** 子句种子上限（默认 8；<1 按 1） */
  maxSeeds?: number;
}

/**
 * 从查询文本推导词面种子：空白/标点切分后的强 token（CJK 滑窗二元组不算种子，防误锚）。
 * 子句超上限时截断并**追加整句兜底种子**——句内任意位置直呼概念名的反向覆盖面不因截断丢失；
 * 切不出 token 时回退整句。
 *
 * **黏连拆分（R5/OP-RECALL-3）**：latin+CJK 黏连 token（`cognition层和`）补 **latin 单跑**
 * 子种子（`cognition`）——黏连整 token 的匹配谓词全落空，真问题会零召回（实测 t27 类
 * 漏报）。**只拆 latin**（评审 M1 拍板 (a)）：CJK 跑由分词内核已有语义覆盖（其 CJK-run
 * 输出改前即入种子表），拆分面重复它只会漏出跨词片段/单字；latin run ≥3 才成种子
 * （与 description needle 分级 latin 侧同门槛）。种子集合只增不减——但注入图内仍受
 * activation/limit 竞争（limit 满时新种子会挤旧扩散节点），且 description 面的 needle
 * 分级是**有意的精度收缩**（吸引子修复）。
 *
 * @param query - 原始查询文本
 * @param options - 上限与最小长度
 * @returns 种子列表（主种子 ≤ maxSeeds + 1 整句兜底 + ≤ maxSeeds latin 黏连子种子；空查询返回空数组）
 */
export function deriveQuerySeeds(query: string, options?: DeriveQuerySeedsOptions): string[] {
  const minLen = options?.minTokenLength ?? 2;
  const maxSeeds = Math.max(1, options?.maxSeeds ?? 8);
  const strong = tokenizeKeywordDetail(query).strong.filter((t) => t.length >= minLen);
  const whole = query.trim();
  const seeds =
    strong.length > maxSeeds
      ? [...strong.slice(0, maxSeeds), whole]
      : strong.length
        ? strong
        : whole
          ? [whole]
          : [];
  const extras: string[] = [];
  for (const t of strong) {
    if (!CJK_RANGE.test(t) || !/[a-z0-9_]/.test(t)) continue; // 只处理黏连 token
    for (const run of t.match(LATIN_RUN_RE) ?? []) {
      if (run.length >= 3 && !seeds.includes(run) && !extras.includes(run)) {
        extras.push(run);
      }
    }
  }
  return extras.length ? [...seeds, ...extras.slice(0, maxSeeds)] : seeds;
}

export type SeedMatcher = (name: string, description?: string | null, aliases?: readonly string[]) => boolean;

/**
 * 构造种子命中谓词（两个 store 实现共用，禁止各写一份）。
 *
 * 命中 = name 精确等于 token ｜ name 含 token ｜ token 含 name ｜ description 含 token。
 * 包含匹配要求「针」≥2 字（正向/描述＝token，反向＝name 归一后），防单字误锚；
 * 单字概念名仅精确命中可召回。
 * **description needle 分级（R5/OP-RECALL-3）**：纯 latin 种子的 description 包含要求
 * ≥3 字——「op」「to」类 2 字 latin 是吸引子（`op` ⊂ "octopi"，一条种子吸起全库含
 * octopi 的描述块）；含 CJK 的种子保持 ≥2（中文双字即成词）。name/alias 语义不变
 * （命名是策面，短 latin 有辨识度）。
 *
 * @param seeds - 原始种子（内部经 {@link normName} 归一，空种子忽略）
 * @returns 命中谓词
 */
export function createSeedMatcher(seeds: readonly string[]): SeedMatcher {
  const keys = seeds.map((s) => normName(s)).filter((s) => s.length > 0);
  // needle 分级（R5）：纯 latin 种子的 description 包含要求 ≥3 字——「op」「to」类 2 字
  // latin 是吸引子（`op` ⊂ "octopi"，一条种子吸起全库含 octopi 的描述块）；含 CJK 的
  // 种子保持 ≥2（中文双字即成词）。判定预计算一次（热路径不逐对重建正则）。
  const descNeedles = keys.map((s) => ({ s, min: /^[a-z0-9_]+$/.test(s) ? 3 : 2 }));
  return (name, description, aliases) => {
    const nameKey = normName(name);
    for (const s of keys) {
      if (nameKey === s) return true;
      if (s.length >= 2 && nameKey.includes(s)) return true;
      if (reverseContains(nameKey, s)) return true;
    }
    // 别名同规则命中（M-2：被折叠的长名可召回）
    for (const a of aliases ?? []) {
      const ak = normName(a);
      if (!ak) continue;
      for (const s of keys) {
        if (ak === s) return true;
        if (s.length >= 2 && ak.includes(s)) return true;
        if (reverseContains(ak, s)) return true;
      }
    }
    if (!description) return false;
    const descKey = normName(description);
    return descNeedles.some((d) => d.s.length >= d.min && descKey.includes(d.s));
  };
}

const CJK_RANGE = /[\u3400-\u4dbf\u4e00-\u9fff]/;
/** latin 单跑提取（黏连拆分用；needle 分级 latin 侧同口径） */
const LATIN_RUN_RE = /[a-z0-9_]+/g;

function escapeRegExp(t: string): string {
  return t.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

/**
 * 反向包含（token 含 name，无空格直呼）：
 * CJK 名用子串包含（复合词直呼语义）；纯拉丁名只认**词边界**出现——
 * `'truncate'.includes('run')` 不得命中概念 `run`（M2：误锚升级为假定义卡，错定义比漏召回代价高）。
 */
function reverseContains(nameKey: string, s: string): boolean {
  if (nameKey.length < 2 || !s.includes(nameKey)) return false;
  if (CJK_RANGE.test(nameKey)) return true;
  return new RegExp(`(^|[^a-z0-9_])${escapeRegExp(nameKey)}($|[^a-z0-9_])`).test(s);
}
