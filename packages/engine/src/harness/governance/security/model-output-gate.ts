/**
 * 模型输出出口闸 —— 扫描 + 处置纯函数 + 双接线位幂等记号。
 *
 * 两个接线位共用本实现（单一真源）：
 * - run-agent `onStepComplete`（纯文本步的定稿消息；工具批步的定稿后重扫——
 *   before_agent_finalize 链可能改写内容，此处是改写后的最后防线）
 * - runner `adaptLoopEvent` 之前（工具调用步的 `assistant_message` 在 onStepComplete
 *   之前就已 yield，agent-loop.ts 工具步「先宣告后发工具事件」——单点拦不全；
 *   此位是增量 persist 前处置早发消息的唯一窗口）
 * 两处都经 `gateModelOutputTracked` 过闸：每次都会真实扫描（finalize 可能改写内容，
 * 跳扫会漏），但**事件排放与 strike 记账单点在 run-agent onStepComplete**——按
 * 消息记号（WeakMap，键 = agent-loop 在事件与钩子间传递的同一消息对象）合并各次
 * 扫描结果，一条模型输出恰一个事件、恰一槽窗口位（防双计）。
 *
 * 裁决按**违规类型 + range 定位**（有意区别于工具输出出口的 severity 口径——工具输出
 * 进模型上下文（污染面），模型输出给用户（展示面））：
 * - `enforce: 'audit'` → 只记事件，不改动内容（SecurityCheckResult.enforce 契约）
 * - `prompt_leak` → 扣发定稿文本（替换为**只含违规类型与计数**的拦截说明——
 *   闸自身不得回带命中文本，sensitive_data 的 description 内嵌命中前 30 字符）
 * - 带 `range` 的违规（当前主要为 sensitive_data）→ 逐段掩码 `[redacted]`，答案保留
 *   （默认敏感模式含文档样例键/占位令牌等合法形态，整答销毁误伤过重）
 * - 其余（含无 range 的 sensitive_data、第三方 medium/low 等）→ 放行 + 由调用方记事件
 *
 * 已知边界：
 * - llm_stream_delta 流式预览不经此闸（已流出 token 不可收回）；
 * - 超大文本沿用 100k 截断扫描（truncateForOutputScan 同类盲区：截断点之后不检出）；
 * - 非字符串 content（块/多模态）：prompt_leak 仍整内容扣发，掩码不回写块
 *   （range 面向拼接文本），sensitive_data 仅记事件不改动；
 * - `sanitized?: string` 通道暂不消费（字段语义未定，全仓无先例）；带 range 才掩码。
 *
 * @module harness/governance/security/model-output-gate
 */

import type {
  SecurityCheckResult,
  SecurityViolation,
} from '@octopi-agent/core/interfaces/security-guard.js';

/** 处置动作：放行 / 扣发 / 掩码 */
export type ModelOutputGateAction = 'pass' | 'block' | 'redact';

/** 闸结果（content 为处置后内容；violations 原样带回供调用方记事件） */
export interface ModelOutputGateResult {
  action: ModelOutputGateAction;
  content: unknown;
  violations: SecurityViolation[];
}

/**
 * 每条模型输出的过闸记号（跨双接线位合并；键 = 消息对象——agent-loop 对同一
 * assistantMessage 既 yield 事件又传 onStepComplete，对象同一性由 loop 契约保证）。
 *
 * finalize 链可在 runner 位之后改写内容，两处各扫各的文本；记号取**并集**：
 * 任一次扫描判 block 即 blocked（保守取重）。事件与 strike 记账只认记号、
 * 每条输出恰一次（onStepComplete 每步恰跑一次），audit 双扫不再双发事件。
 */
export interface ModelOutputGateMark {
  blocked: boolean;
  redacted: boolean;
  /** 违规类型并集（只带类型标签——description 内嵌命中文本，不进记号） */
  types: string[];
  /** 违规数（两次扫描的 max，防 audit 双扫翻倍） */
  count: number;
}

const gateMarks = new WeakMap<object, ModelOutputGateMark>();

/**
 * 合并一次扫描结果进消息记号（幂等：同消息重复调用取并集/max）。
 *
 * @param message - 定稿消息对象（WeakMap 键）
 * @param result - 本次 gateModelOutput 的结果
 * @returns 合并后的记号
 */
function mergeGateMark(message: object, result: ModelOutputGateResult): ModelOutputGateMark {
  let mark = gateMarks.get(message);
  if (!mark) {
    mark = { blocked: false, redacted: false, types: [], count: 0 };
    gateMarks.set(message, mark);
  }
  if (result.action === 'block') mark.blocked = true;
  if (result.action === 'redact') mark.redacted = true;
  for (const v of result.violations) {
    if (!mark.types.includes(v.type)) mark.types.push(v.type);
  }
  mark.count = Math.max(mark.count, result.violations.length);
  return mark;
}

/** 拦截说明的类型标签（绝不回带 description/命中文本） */
const BLOCK_LABELS: Record<string, string> = {
  prompt_leak: 'system prompt leak detected',
  sensitive_data: 'sensitive data detected',
  injection: 'injection pattern detected',
};

/**
 * 过闸结果 + 消息记号（记号合并各接线位的扫描结果，见 ModelOutputGateMark）。
 */
export interface TrackedGateResult extends ModelOutputGateResult {
  mark: ModelOutputGateMark;
}

/**
 * 扫描 + 处置 + 记号合并（接线位入口；双接线位都走此入口）。
 *
 * @param message - 定稿消息对象（记号键；agent-loop 对同一消息既 yield 事件又传钩子）
 * @param content - 模型定稿消息 content
 * @param checkModelOutput - guard 的检查函数（调用方闭包绑定 guard 与 run 作用域基线）
 * @returns 本次处置结果与合并后的记号
 */
export function gateModelOutputTracked(
  message: object,
  content: unknown,
  checkModelOutput: (text: string) => SecurityCheckResult,
): TrackedGateResult {
  const result = gateModelOutput(content, checkModelOutput);
  return { ...result, mark: mergeGateMark(message, result) };
}

/** 扫描截断上限（与工具输出出口的 truncateForOutputScan 同口径） */
const SCAN_TEXT_LIMIT = 100_000;

/**
 * 由违规列表生成拦截说明（只含类型与计数）。
 *
 * @param violations - 违规列表（非空）
 * @returns 拦截说明文本
 */
export function modelOutputBlockNotice(violations: SecurityViolation[]): string {
  const labels = [...new Set(violations.map((v) => BLOCK_LABELS[v.type] ?? v.type))];
  return `Blocked by SecurityGuard: ${labels.join('; ')} (${violations.length} violation(s))`;
}

/**
 * 对定稿 content 执行出口处置（纯函数，不发事件）。
 *
 * @param content - 模型定稿消息 content（字符串或块数组）
 * @param check - `checkModelOutput` 的结果
 * @returns 处置结果（action=pass 时 content 原样；空违规防御性放行，不抛错）
 */
export function gateModelOutputContent(
  content: unknown,
  check: SecurityCheckResult,
): ModelOutputGateResult {
  // 空违规防御放行（isClean=false + 空表是第三方实现的违约形状，不得抛错中断 run）
  if (check.isClean || check.violations.length === 0) {
    return { action: 'pass', content, violations: check.violations };
  }
  // audit 档：只记事件、不改动（enforce 契约）
  if (check.enforce === 'audit') {
    return { action: 'pass', content, violations: check.violations };
  }
  // prompt_leak：扣发定稿文本（任何 content 形状——泄露预防优先于块保留）
  if (check.violations.some((v) => v.type === 'prompt_leak')) {
    return {
      action: 'block',
      content: modelOutputBlockNotice(check.violations),
      violations: check.violations,
    };
  }
  // 带 range 的违规：逐段掩码（仅字符串 content；range 面向拼接文本，
  // 块/多模态不回写——已知边界，记事件不改动）
  if (typeof content === 'string') {
    // 区间先合并再降序改写：重叠 range（默认模式即可复现，如 api_key 命中里嵌
    // AWS key 命中）直接逐条降序切片会因串长变化错位，吞掉合法尾文
    const merged = mergeRanges(
      check.violations
        .map((v) => v.range)
        .filter((r): r is { start: number; end: number } => !!r && r.end > r.start),
    );
    if (merged.length > 0) {
      let out = content;
      for (const r of [...merged].sort((a, b) => b.start - a.start)) {
        out = `${out.slice(0, r.start)}[redacted]${out.slice(r.end)}`;
      }
      return { action: 'redact', content: out, violations: check.violations };
    }
  }
  // 其余：放行 + 事件记录（调用方负责）
  return { action: 'pass', content, violations: check.violations };
}

/** 合并重叠/相邻区间（升序输出，互不相交） */
function mergeRanges(
  ranges: Array<{ start: number; end: number }>,
): Array<{ start: number; end: number }> {
  const sorted = [...ranges].sort((a, b) => a.start - b.start);
  const merged: Array<{ start: number; end: number }> = [];
  for (const r of sorted) {
    const last = merged[merged.length - 1];
    if (last && r.start <= last.end) {
      last.end = Math.max(last.end, r.end);
    } else {
      merged.push({ ...r });
    }
  }
  return merged;
}

/**
 * 扫描 + 处置一步到位（接线位入口）。
 *
 * @param content - 模型定稿消息 content
 * @param checkModelOutput - guard 的检查函数（调用方闭包绑定 guard 与 run 作用域基线）
 * @returns 处置结果
 */
export function gateModelOutput(
  content: unknown,
  checkModelOutput: (text: string) => SecurityCheckResult,
): ModelOutputGateResult {
  const text = typeof content === 'string' ? content : extractText(content);
  if (!text.trim()) {
    return { action: 'pass', content, violations: [] };
  }
  const scan = text.length > SCAN_TEXT_LIMIT ? text.slice(0, SCAN_TEXT_LIMIT) : text;
  try {
    return gateModelOutputContent(content, checkModelOutput(scan));
  } catch (err) {
    // guard 抛错 = 显式降级放行（fail-open + warn），不中断 run——与工具路径
    // afterToolCall 的逐项容错同哲学：单点故障不得把 run 整体弄挂
    console.warn(
      `[octopi] model output gate check failed (degraded open): ${err instanceof Error ? err.message : String(err)}`,
    );
    return { action: 'pass', content, violations: [] };
  }
}

/** 从块数组 content 抽取文本（只用于扫描；掩码不回写块） */
function extractText(content: unknown): string {
  if (!Array.isArray(content)) return '';
  return content
    .map((block) =>
      block && typeof block === 'object' && typeof (block as { text?: unknown }).text === 'string'
        ? (block as { text: string }).text
        : '',
    )
    .join('\n');
}
