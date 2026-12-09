/**
 * Cognition gates — 概念/关系准入执法（结构，不猜语义）
 *
 * 意图判断（是否可复用单元、关系假设）归 LLM；本模块只做：
 * cue 校验、证据等级、保守降级、MDL 出生门槛、伪概念/密钥形态。
 *
 * @module harness/memory/cognition-gates
 */

import type {
  AdmitConceptInput,
  ConceptGateReason,
  ConceptRelationType,
  EdgeBasis,
  EvidenceClass,
} from './types.js';
import {
  CONCEPT_KINDS,
  CONCEPT_RELATION_TYPES,
  STRONG_RELATION_TYPES,
} from './types.js';

// ── 概念门控 ──

export interface ConceptGateOutcome {
  ok: boolean;
  reason: ConceptGateReason;
  message?: string;
}

const SECRET_LIKE = /(?:api[_-]?key|secret|password|token)\s*[:=]\s*\S{8,}/i;

/** 密钥形态判定（单源）：概念名/描述与边释义共用 */
export function isSecretLike(text: string): boolean {
  return SECRET_LIKE.test(text);
}
const STOPWORD = /^(?:the|a|an|this|that|it|is|are|was|were|and|or|of|to|in|for)$/i;
const CJK = /[一-鿿]/;

/** 出生候选固定出生窗口（TTL）：到期仍 <2 票即遗忘（不随投票续期——压缩不了就忘）。两 store 同源引用。 */
export const BIRTH_CANDIDATE_TTL_MS = 14 * 24 * 60 * 60 * 1000;

/** 活口径版本链容量（最近旧版在前）；两 store 同源引用 */
export const DESCRIPTION_HISTORY_CAP = 5;

/** 归一化空白，用于 cue ⊆ evidence 子串校验 */
export function normalizeForCue(text: string): string {
  return text.replace(/\s+/g, ' ').trim().toLowerCase();
}

/**
 * 代码标识符形态判定（命名卫生门）：camelCase / snake_case / kebab / 带标识符符号的纯 ASCII 名
 * 禁做概念 name（可作 alias）。中文、含空格英文短语、首字母大写专名（PostgreSQL）放行。
 */
export function isIdentifierName(raw: string): boolean {
  const t = raw.trim();
  if (CJK.test(t) || /\s/.test(t)) return false;
  if (/[._/()$-]/.test(t)) return true;
  if (/_/.test(t)) return true;
  // 首小写驼峰（markerKeyOf、ensureAgentDirs）；纯小写单词（run）放行
  return /^[a-z][a-zA-Z0-9]*$/.test(t) && /[A-Z]/.test(t);
}

/**
 * 「标识符 + 中文注释」混合名清洗：仅当前导词是**代码标识符形态**时才剥离
 * （`historyPrependRef 瞬态闸门` → `瞬态闸门` + alias）；专名/缩写/普通英文词
 * （`LLM 提供方`、`SQLite 概念图`）不剥，防止概念名过度泛化。
 */
export function splitIdentifierMixed(raw: string): { name: string; alias?: string } {
  const t = raw.trim();
  if (!CJK.test(t)) return { name: t };
  const m = t.match(/^(\S+)\s+(\S[\s\S]*)$/);
  if (m && isIdentifierName(m[1]!)) {
    const rest = m[2]!.trim();
    if (rest.length >= 2 && CJK.test(rest)) return { name: rest, alias: m[1] };
  }
  return { name: t };
}

/**
 * 概念结构门控。
 *
 * @param input - 候选概念
 * @param options - capacityAdmitStop 时禁止新生；skipMdl 跳过计票门槛（定义直生或同名已出生合并）
 * @returns 是否准入与 reason code
 */
/** OP-9 warn 档收紧后的 MDL 计票门槛（gate 与出生候选区转正门槛同源——防脱节） */
export function mdlMinFor(capacityWarn: boolean): number {
  return capacityWarn ? 3 : 2;
}

export function evaluateConceptGate(
  input: AdmitConceptInput,
  options?: { capacityAdmitStop?: boolean; capacityWarn?: boolean; skipMdl?: boolean },
): ConceptGateOutcome {
  const name = (input.name ?? '').trim();
  if (!name) return { ok: false, reason: 'empty_name' };
  if (!CONCEPT_KINDS.includes(input.kind)) {
    return { ok: false, reason: 'invalid_kind', message: `kind=${input.kind}` };
  }
  if (SECRET_LIKE.test(name) || SECRET_LIKE.test(input.description ?? '')) {
    return { ok: false, reason: 'secret_like' };
  }
  if (STOPWORD.test(name) || /^\d+$/.test(name)) {
    return { ok: false, reason: 'pseudo_concept', message: 'stopword or numeric' };
  }
  // 非 CJK 拉丁名至少 2 字符；CJK 允许单字（锁、库…）
  if (name.length < 2 && !CJK.test(name)) {
    return { ok: false, reason: 'pseudo_concept', message: 'name too short' };
  }
  // 命名卫生（在 secret/pseudo 安全检查之后）：代码标识符形态禁做 name（可作 alias）
  // 换行/控制字符禁做 name（name_single_line）：渲染层行内插值，换行可伪造注入行
  if (/[\r\n\u2028\u2029]/.test(name) || /[\u0000-\u0008\u000b\u000c\u000e-\u001f]/.test(name)) {
    return { ok: false, reason: 'name_single_line', message: 'name contains line breaks or control chars' };
  }
  if (isIdentifierName(name)) {
    return { ok: false, reason: 'identifier_name', message: 'code identifier as name (use as alias instead)' };
  }

  // 复现计票门槛（MDL）：≥2 票（不同命题）才直接出生；1 票走出生候选区，
  // 不限 kind（entity/problem 同权——2026-11-26 R7′：kind 不得成为出生旁路）
  // OP-9 warn 档收紧：容量三态 warn 抬门槛到 ≥3 票（出生闸不只在 stop 才拦——
  // warn = 增长已逼近上限，收紧新生质量阈值）；skipMdl 路径（定义直生/同名合并）不受影响
  const mdlMin = mdlMinFor(Boolean(options?.capacityWarn));
  const support = input.supportCount ?? input.memoryIds?.length ?? 0;
  if (support < mdlMin && !options?.skipMdl) {
    return {
      ok: false,
      reason: 'mdl_insufficient',
      message: `support=${support} kind=${input.kind} mdlMin=${mdlMin}`,
    };
  }
  // 定义直生（birthChannel='definition'）也必须有证据归属：无票概念会被 decay 无支撑 GC 清掉，出生即死
  if (options?.skipMdl && input.birthChannel === 'definition' && support < 1) {
    return {
      ok: false,
      reason: 'mdl_insufficient',
      message: 'definition birth requires ≥1 memoryId',
    };
  }
  // 定义直生必须带口径正文：空 description 的 definition 只是主题标签，不得拿免票权（F1）
  if (options?.skipMdl && input.birthChannel === 'definition' && !input.description?.trim()) {
    return {
      ok: false,
      reason: 'definition_requires_description',
      message: 'definition birth requires non-empty description (口径原文)',
    };
  }

  if (options?.capacityAdmitStop) {
    return { ok: false, reason: 'capacity_admit_stop' };
  }

  return { ok: true, reason: 'ok' };
}

// ── 关系持证 ──

/** relationType → 允许的 evidenceClass */
const RELATION_EVIDENCE: Record<ConceptRelationType, readonly EvidenceClass[]> = {
  causes: ['causal'],
  part_of: ['mereonymy'],
  opposes: ['negation'],
  similar_to: ['analogy'],
  evolves_to: ['evolution'],
  related: ['cooccur', 'causal', 'mereonymy', 'negation', 'analogy', 'evolution'],
};

export interface EdgeLicenseInput {
  relationType: ConceptRelationType;
  evidenceClass: EvidenceClass;
  cue: string;
  /** evidence + contextSlice 全文；用于 cue 子串校验 */
  evidenceText?: string;
  memoryIds: string[];
  /** 对应 memory 的 status；用于「1 条 strengthened + 失败→修复」例外 */
  memoryStatuses?: Array<'shadow' | 'active' | 'strengthened'>;
  /** 对应 memory 的 channel；strengthened 例外要求 fail_fix */
  memoryChannels?: Array<'user_directive' | 'decision' | 'fail_fix' | 'model_inference' | 'admin'>;
  /** 配置：causes 最少独立命题（默认 2） */
  causesMinIndependentMemories?: number;
}

export interface EdgeLicenseOutcome {
  ok: boolean;
  /** 实际应入库的关系类型（可能已降级） */
  relationType: ConceptRelationType;
  status: 'active' | 'shadow' | 'demoted' | 'candidate_only' | 'rejected';
  reason: ConceptGateReason;
  message?: string;
}

/**
 * 关系持证门：强边需 cue ⊆ 证据 ∧ 证据形态匹配 ∧ 独立多证据。
 * 任何不满足 → 保守降级为 `related` 或 candidate_only / rejected。
 * **禁止** 共现升格为强类型。
 */
export function licenseEdge(input: EdgeLicenseInput): EdgeLicenseOutcome {
  const rel = input.relationType;
  if (!CONCEPT_RELATION_TYPES.includes(rel)) {
    return {
      ok: false,
      relationType: rel,
      status: 'rejected',
      reason: 'invalid_relation',
      message: `relationType=${rel}`,
    };
  }

  const allowed = RELATION_EVIDENCE[rel] ?? [];
  const classOk = allowed.includes(input.evidenceClass);
  const isStrong = STRONG_RELATION_TYPES.includes(rel);

  // cue 校验（有 evidenceText 时强制）
  if (input.evidenceText != null && input.evidenceText !== '') {
    const hay = normalizeForCue(input.evidenceText);
    const needle = normalizeForCue(input.cue ?? '');
    if (!needle || !hay.includes(needle)) {
      if (isStrong) {
        return {
          ok: true,
          relationType: 'related',
          status: 'demoted',
          reason: 'cue_mismatch',
          message: 'strong relation cue not in evidence; demoted to related',
        };
      }
      return {
        ok: false,
        relationType: 'related',
        status: 'rejected',
        reason: 'cue_mismatch',
      };
    }
  }

  if (!classOk) {
    if (isStrong) {
      return {
        ok: true,
        relationType: 'related',
        status: 'demoted',
        reason: 'demoted_related',
        message: `evidenceClass=${input.evidenceClass} cannot license ${rel}`,
      };
    }
    return {
      ok: false,
      relationType: 'related',
      status: 'rejected',
      reason: 'demoted_related',
    };
  }

  // 强边多证据（调用方应传入同 pair 累积 memoryIds）
  const min = input.causesMinIndependentMemories ?? 2;
  const memCount = new Set(input.memoryIds ?? []).size;
  const hasStrengthened = (input.memoryStatuses ?? []).includes('strengthened');
  const hasFailFix = (input.memoryChannels ?? []).includes('fail_fix');

  if (rel === 'causes') {
    // 2 条独立，或 1 条 strengthened + 失败→修复闭环（fail_fix）
    const closedLoop = memCount >= 1 && hasStrengthened && hasFailFix && input.evidenceClass === 'causal';
    const licensed = memCount >= min || closedLoop;
    if (!licensed) {
      return {
        ok: true,
        relationType: 'related',
        status: 'candidate_only',
        reason: memCount < 1 ? 'cue_mismatch' : 'multi_evidence_required',
        message: `causes needs ≥${min} independent memories (have ${memCount}) or strengthened+fail_fix`,
      };
    }
  } else if (rel === 'opposes') {
    // 2 条独立，或 supersede/否定极性（negation 类 1 条可 shadow 持证，2 条才 active）
    if (memCount < 2) {
      return {
        ok: true,
        relationType: rel,
        status: 'shadow',
        reason: 'multi_evidence_required',
        message: `opposes needs ≥2 independent memories (have ${memCount})`,
      };
    }
  } else if (isStrong) {
    // part_of / evolves_to：至少 1 条持证件
    if (memCount < 1) {
      return {
        ok: true,
        relationType: 'related',
        status: 'shadow',
        reason: 'multi_evidence_required',
      };
    }
  }

  // related / 共现：永远 shadow，不得因强度升格
  if (rel === 'related' || input.evidenceClass === 'cooccur') {
    return {
      ok: true,
      relationType: 'related',
      status: isStrong ? 'demoted' : 'shadow',
      reason: input.evidenceClass === 'cooccur' && rel !== 'related' ? 'cooccur_no_escalation' : 'ok',
    };
  }

  return {
    ok: true,
    relationType: rel,
    status: 'active',
    reason: 'ok',
  };
}

/**
 * 校验 basis 与许可结果一致；不一致时强制保守。
 */
export function edgeBasisFromLicense(
  license: EdgeLicenseOutcome,
  basis: Omit<EdgeBasis, 'licensedAt'> & { licensedAt?: number },
): EdgeBasis {
  return {
    memoryIds: basis.memoryIds ?? [],
    cue: basis.cue ?? '',
    evidenceClass: basis.evidenceClass,
    licensedAt: basis.licensedAt ?? Date.now(),
  };
}
