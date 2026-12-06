/**
 * 锚点精确命中 —— 标识符硬匹配旁路的匹配语义（OP-RECALL-1 P1）
 *
 * 旁路职责：查询与条目 `anchors` 的标识符级硬命中（路径/版本串/错误码）独立于
 * 嵌入几何，置信高于任何余弦分——向量路径被相关性地板拒绝时可再准入该条目。
 *
 * **这是检索旁路，不是关键词回填**：只认 `anchors` 字段、只认特异性锚点、
 * 只做地板下再准入（默认每查询 2 条）。泛词短锚不参与旁路（照旧走嵌入与关键词）。
 *
 * 匹配语义：
 * - 归一化：小写、去引号、空白折叠（引号集合与 context-slice 同精神）
 * - 含 CJK 锚点：归一化子串匹配（中文无词边界；误触发由特异性门槛限制）
 * - 拉丁/数字锚点：整 token 序列匹配——`v1` 不得命中 `v10`，`get` 不得命中 `target`
 *   （token 在 CJK/拉丁边界处切开，`修复EPIPE错误` → `修复`/`epipe`/`错误`）
 * - 特异性门槛（满足任一）：含数字或结构字符（`. _ / \ : -`）；纯拉丁长度 ≥ 8；
 *   全大写拉丁 ≥ 4（EPIPE/ENOENT 类错误码）；CJK 字符 ≥ 3。
 *   泛词短锚（`git`、`octopi`、「拍板」）不旁路，照旧走嵌入与关键词
 *
 * @module harness/memory/anchor-match
 */

import { CJK_RE } from './sqlite/keyword-search.js';

/** 锚点旁路默认上限（每查询再准入条数） */
export const DEFAULT_ANCHOR_BYPASS_LIMIT = 2;

/** 锚点命中默认排序加成（加在排序用相似度上，封顶 1） */
export const DEFAULT_ANCHOR_RANK_BOOST = 0.05;

/** 引号/括号类字符：匹配前剥除（锚点与查询的引号使用不一致） */
const QUOTE_CHARS_RE = /[「」『』“”"'`‘’（）()【】[\]]/g;

/** token 切分：与 keyword-search 同一分界（保留 `\p{L}\p{N}_` 连续段） */
const TOKEN_SPLIT_RE = /[^\p{L}\p{N}_]+/u;

/** 结构字符：路径/版本串/错误码类标识符的形态信号 */
const STRUCTURAL_RE = /[0-9._/\\:-]/;

/** 全大写错误码形态（EPIPE/ENOENT 类；允许嵌在混合锚点里，如「修复EPIPE」） */
const UPPER_CODE_RE = /[A-Z]{4,}/;

/**
 * 匹配键归一：剥引号 + 空白折叠 + 小写（CJK 不受影响）。
 *
 * @param text - 原文
 * @returns 用于包含/序列匹配的归一化文本
 */
export function normalizeAnchorText(text: string): string {
  if (typeof text !== 'string') return '';
  return text.replace(QUOTE_CHARS_RE, ' ').replace(/\s+/g, ' ').trim().toLowerCase();
}

/** 紧缩匹配键：归一化后剥掉全部空白（CJK 子串匹配用，容忍「错误处理 EPIPE」类空格差异） */
function compactAnchorText(text: string): string {
  return normalizeAnchorText(text).replace(/\s+/g, '');
}

/** 按 CJK/非 CJK 边界切分连续段（`修复epipe错误` → `修复`/`epipe`/`错误`） */
function splitScriptRuns(part: string): string[] {
  const out: string[] = [];
  let cur = '';
  let curCjk = CJK_RE.test(part[0] ?? '');
  for (const ch of part) {
    const isCjk = CJK_RE.test(ch);
    if (isCjk !== curCjk) {
      if (cur) out.push(cur);
      cur = '';
      curCjk = isCjk;
    }
    cur += ch;
  }
  if (cur) out.push(cur);
  return out;
}

/**
 * 查询 token 序列（保序、**不去重**——序列匹配需要位置；CJK/拉丁边界处切开）。
 *
 * @param text - 查询原文
 * @returns 归一化切分后的 token 序列
 */
export function anchorQueryTokens(text: string): string[] {
  const norm = normalizeAnchorText(text);
  if (!norm) return [];
  return norm.split(TOKEN_SPLIT_RE).flatMap(splitScriptRuns).filter(Boolean);
}

/**
 * 锚点是否具备旁路特异性（泛词短锚不给旁路）。
 *
 * 四规则任一：全大写错误码段（≥4，含混合锚点）；含数字或结构字符；
 * CJK 字符 ≥ 3；纯拉丁长度 ≥ 8。小写错误码（`epipe`）不在旁路面——
 * 精度取舍：`test`/`json` 之类小写短词不能只因像错误码就旁路。
 *
 * @param anchor - 锚点原文
 * @returns 满足特异性四规则任一时 true
 */
export function isSpecificAnchor(anchor: string): boolean {
  if (typeof anchor !== 'string') return false;
  const raw = anchor.replace(QUOTE_CHARS_RE, ' ').replace(/\s+/g, ' ').trim();
  if (!raw) return false;
  if (UPPER_CODE_RE.test(raw)) return true;
  const norm = raw.toLowerCase();
  if (STRUCTURAL_RE.test(norm)) return true;
  let cjk = 0;
  for (const ch of norm) if (CJK_RE.test(ch)) cjk++;
  if (cjk >= 3) return true;
  return cjk === 0 && norm.length >= 8;
}

/** token 序列是否包含连续子序列 */
function containsSequence(haystack: readonly string[], needle: readonly string[]): boolean {
  if (needle.length === 0 || needle.length > haystack.length) return false;
  outer: for (let i = 0; i <= haystack.length - needle.length; i++) {
    for (let j = 0; j < needle.length; j++) {
      if (haystack[i + j] !== needle[j]) continue outer;
    }
    return true;
  }
  return false;
}

/**
 * 单个锚点是否精确命中查询（含特异性门槛）。
 *
 * @param anchor - 锚点原文
 * @param query - 查询原文
 * @returns 命中且锚点具备特异性时 true
 */
export function anchorHit(anchor: string, query: string): boolean {
  return anchorHitPrepared(anchor, prepareQuery(query));
}

/** 预处理查询（一次检索只做一次分词/归一，见 {@link matchedAnchors}） */
interface PreparedQuery {
  norm: string;
  compact: string;
  tokens: string[];
}

function prepareQuery(query: string): PreparedQuery {
  const norm = normalizeAnchorText(query);
  return {
    norm,
    compact: norm.replace(/\s+/g, ''),
    tokens: norm ? norm.split(TOKEN_SPLIT_RE).flatMap(splitScriptRuns).filter(Boolean) : [],
  };
}

function anchorHitPrepared(anchor: string, q: PreparedQuery): boolean {
  const norm = normalizeAnchorText(anchor);
  if (!norm || !q.norm || !isSpecificAnchor(anchor)) return false;
  if (CJK_RE.test(norm)) {
    // CJK 无词边界 → 紧缩子串匹配（容忍「错误处理 EPIPE」类空格差异）
    return q.compact.includes(norm.replace(/\s+/g, ''));
  }
  return containsSequence(q.tokens, anchorQueryTokens(anchor));
}

/**
 * 条目锚点集合中命中查询的锚点（保持锚点原序、去重）。
 *
 * @param query - 查询原文
 * @param anchors - 条目锚点
 * @returns 命中的锚点原文列表；无命中为空数组
 */
export function matchedAnchors(
  query: string,
  anchors: readonly string[] | null | undefined,
): string[] {
  const q = prepareQuery(query);
  const out = new Set<string>();
  for (const a of anchors ?? []) {
    // 边界加固：anchors 列是 JSON，历史残片可能含非字符串——旁路扫描不得炸掉整次检索
    if (typeof a !== 'string' || !a || out.has(a)) continue;
    if (anchorHitPrepared(a, q)) out.add(a);
  }
  return [...out];
}
