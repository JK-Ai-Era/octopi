/**
 * ThinkingLevel — 思考级别
 *
 * Core 层类型。控制 LLM 的推理深度。
 */

/** 思考级别 */
export type ThinkingLevel = 'off' | 'low' | 'medium' | 'high';

/** 全部思考档位（保序：off 最弱 → high 最强） */
export const THINKING_LEVELS = ['off', 'low', 'medium', 'high'] as const satisfies readonly ThinkingLevel[];

/**
 * ThinkingLevel 运行时守卫（客户端可控输入进入 RunConfig 前的白名单闸）。
 *
 * @param value - 未知值
 * @returns 是否合法档位
 */
export function isThinkingLevel(value: unknown): value is ThinkingLevel {
  return typeof value === 'string' && (THINKING_LEVELS as readonly string[]).includes(value);
}
