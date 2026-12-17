/**
 * Agent 卡片「运行中会话数」判据（与会话卡片「运行中」同源口径）。
 *
 * 复用链路：会话卡片的运行中标识 = `SessionSummary.running`（服务端按活跃 Run 标注，
 * gateway `listSessions` 投影）；本模块在同一投影上按 agent 聚合，仅多一条排除规则：
 * 委派子会话（`spawnBy`，D7 投影）不计数——它是父会话工作的子执行，右栏「子会话」另有呈现。
 *
 * 定时任务执行会话（`jobOrigin`）**计入**：它是该 agent 的独立任务（2026-12-17 与大哥口径：
 * 仅排除委派子执行）。
 */

/** 聚合所需的最小会话投影（与 gateway `SessionSummary` 结构兼容） */
export interface RunningCountSession {
  agentId: string;
  /** 实时运行态投影（服务端按活跃 Run 标注） */
  running?: boolean;
  /** 委派来源投影：存在即委派子会话，不计数 */
  spawnBy?: unknown;
}

/**
 * 按 agent 统计运行中会话数（排除委派子会话）。
 *
 * @param sessions - 会话投影列表（须为全量快照；按 agent 裁剪的列表会把缺席 agent 数成 0）
 * @returns agentId → 运行中会话数（只含计数 > 0 的 agent）
 */
export function countRunningByAgent(sessions: readonly RunningCountSession[]): Record<string, number> {
  const counts: Record<string, number> = {};
  for (const s of sessions) {
    if (!s.running || s.spawnBy || !s.agentId) continue;
    counts[s.agentId] = (counts[s.agentId] ?? 0) + 1;
  }
  return counts;
}
