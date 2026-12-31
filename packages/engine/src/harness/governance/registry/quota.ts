/**
 * 配额评估单源（E3，arch/enterprise-platform.md §3）。
 *
 * **判据单源**：准入拒（`quota_exceeded`）、run 内 wrap-up→stop（`policy_stopped`）、
 * 用量看板剩余三处**同一实现**——`evaluateQuota`（逐单位 used vs limit）+
 * `quotaPeriodKey`（calendar-month 归属）。勿在路由/UI 另写判据。
 *
 * per-subject 周期总额语义见 `types.ts` `QuotaPolicy` 注释（不是 per-offering）。
 */

import type {
  QuotaLimits,
  QuotaState,
  QuotaUnit,
  QuotaUnitState,
  QuotaUsage,
} from './types.js';

/** MVP 配额单位集合（fork 3a：tokens 分项起步）；评估只看这些，其余保留位不判 */
const ENFORCED_UNITS: readonly QuotaUnit[] = ['uncached_input_tokens', 'output_tokens', 'llm_calls'];

/**
 * calendar-month 周期键（'YYYY-MM'，UTC 口径，跨部署一致）。
 *
 * @param at - epoch ms（缺省 = 当前时刻）
 * @returns 'YYYY-MM' 周期键
 */
export function quotaPeriodKey(at: number = Date.now()): string {
  const d = new Date(at);
  const month = d.getUTCMonth() + 1;
  return `${d.getUTCFullYear()}-${month < 10 ? `0${month}` : String(month)}`;
}

/** 单单位裁决（纯） */
function evalUnit(unit: QuotaUnit, limit: number, used: number): QuotaUnitState {
  const remaining = Math.max(0, limit - used);
  return { unit, used, limit, remaining, exhausted: used >= limit };
}

/**
 * 配额裁决单源（纯）：逐单位 used vs limit，产出人话可读状态。
 *
 * 只判 `ENFORCED_UNITS`（fork 3a tokens 分项）；配置了上限但非 enforced 的单位（cost/
 * wall_clock_ms/tool_effects 保留位）不参与 `exhausted` 裁决（不虚报），但仍在
 * `units` 里回显剩余供看板。
 *
 * @param limits - 周期上限（缺省单位 = 不限）
 * @param used - 本周期已用（缺省 0）
 * @param periodKey - 周期键（人话文案用）
 * @param policyId - 策略 id（无配额 = null）
 * @returns QuotaState（exhausted = 任一 enforced 单位用尽）
 */
export function evaluateQuota(
  limits: QuotaLimits,
  used: QuotaUsage,
  periodKey: string,
  policyId: QuotaState['policyId'] = null,
): QuotaState {
  const units: QuotaUnitState[] = [];
  let exhausted = false;
  let exhaustedUnit: QuotaUnit | null = null;
  for (const unit of ENFORCED_UNITS) {
    const limit = limits[unit];
    if (limit === undefined || limit === null) continue;
    const u = evalUnit(unit, limit, used[unit] ?? 0);
    units.push(u);
    if (u.exhausted && !exhausted) {
      exhausted = true;
      exhaustedUnit = unit;
    }
  }
  // 保留位单位：只回显剩余，不参与 exhausted 裁决
  for (const unit of ['cost', 'wall_clock_ms', 'tool_effects'] as const) {
    const limit = limits[unit];
    if (limit === undefined || limit === null) continue;
    units.push(evalUnit(unit, limit, used[unit] ?? 0));
  }
  return { periodKey, policyId, units, exhausted, exhaustedUnit };
}

/** 单位人话标签（`quota_exceeded` / `policy_stopped` 文案用；英文面向日志/事件） */
export function quotaUnitLabel(unit: QuotaUnit): string {
  switch (unit) {
    case 'uncached_input_tokens':
      return 'input tokens';
    case 'output_tokens':
      return 'output tokens';
    case 'llm_calls':
      return 'LLM calls';
    case 'cost':
      return 'cost';
    case 'wall_clock_ms':
      return 'wall-clock';
    case 'tool_effects':
      return 'tool effects';
  }
}

/**
 * `quota_exceeded` 执法码人话文案（§3：带 unit/used/limit/period）。
 *
 * @param state - 耗尽的配额状态
 * @returns fail-loud 文案（throw message 主体）
 */
export function quotaExceededMessage(state: QuotaState): string {
  const unit = state.exhaustedUnit;
  const u = unit ? state.units.find((x) => x.unit === unit) : undefined;
  const label = unit ? quotaUnitLabel(unit) : 'quota';
  const detail = u ? ` (${u.used}/${u.limit} ${label})` : '';
  return `quota_exceeded: monthly quota exhausted${detail} for period ${state.periodKey}`;
}
