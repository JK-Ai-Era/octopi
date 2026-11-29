/**
 * 向后兼容 re-export — 规范定义已迁移到 core/types/thinking-level.ts
 */
export type { ThinkingLevel } from '@octopi-agent/core/types/thinking-level.js';

import type { ThinkingLevel } from '@octopi-agent/core/types/thinking-level.js';

/**
 * 档位序（Host policy 的 ceiling 钳制用；off 最弱，high 最强）。
 */
const THINKING_LEVEL_ORDER: Record<ThinkingLevel, number> = {
  off: 0,
  low: 1,
  medium: 2,
  high: 3,
};

/**
 * Host policy 钳制：插件等次级来源只能在 ceiling 内切换（收紧允许，放宽钳到 ceiling）。
 *
 * @param ceiling - 宿主策略档位（undefined = 不管理，原样放行）
 * @param requested - 次级来源请求的档位
 * @returns 实际生效档位
 */
export function clampThinkingLevel(
  ceiling: ThinkingLevel | undefined,
  requested: ThinkingLevel,
): ThinkingLevel {
  if (ceiling === undefined) return requested;
  return THINKING_LEVEL_ORDER[requested] > THINKING_LEVEL_ORDER[ceiling] ? ceiling : requested;
}
