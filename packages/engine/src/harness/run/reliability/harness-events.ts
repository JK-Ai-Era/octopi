/**
 * Harness 层循环事件
 *
 * `runAgentWithReliability()` 在 Loop 协议事件之外追加的用户可见事件。
 * 与 `AgentLoopEvent` 分离：Layer 0 词表保持协议纯净，Harness 语义不反向污染 Loop。
 */

import type { AgentLoopEvent } from '@octopi-agent/core/loop/types.js';

// ── P2 BudgetControlEvent 新形状 ──

/** 控制停止指标（区分触发源） */
export type ControlStopMetric = 'context' | 'behavior' | 'policy' | 'security';

/** Policy 单位（P3 完整实现；P2 仅 wall_clock_ms） */
export type PolicyUnit =
  | 'wall_clock_ms'
  | 'cost'
  | 'uncached_input_tokens'
  | 'output_tokens'
  | 'llm_calls'
  | 'tool_effects';

/**
 * BudgetControlEvent — P2 控制梯事件
 *
 * 替代旧的 BudgetExceededEvent，统一事件形状。
 * - usage.advisory: 接近阈值告警（不终止）
 * - budget.wrap_up: 进入 wrap-up 窗口
 * - budget.exceeded: 最终停止
 */
export interface BudgetControlEvent {
  type: 'usage.advisory' | 'budget.wrap_up' | 'budget.exceeded';
  timestamp: number;
  metric: ControlStopMetric;
  unit?: PolicyUnit;
  used?: number;
  hard?: number;
  contextEst?: number;
  contextWindow?: number;
  cacheAware?: boolean;
  userMessage: string;
  resumeHint?: string;
}

/** 资源 hard 总闸触发（P0：无 tokens 轴；wall_clock/steps/tool_calls） */
export type BudgetExceededEvent = {
  type: 'budget_exceeded';
  timestamp: number;
  data: { reason: 'wall_clock' | 'steps' | 'tool_calls'; report?: unknown };
};

/** RunGuard 判定 recover */
export type RunGuardRecoveredEvent = {
  type: 'run_guard_recovered';
  timestamp: number;
  data: { reason: string; actions: string[] };
};

/** RunGuard 判定 stop */
export type RunGuardStoppedEvent = {
  type: 'run_guard_stopped';
  timestamp: number;
  data: { reason: string; userMessage?: string };
};

/** Observer：RunMetricsCollector + UsageLedger 快照（run 结束时） */
export type RunGuardMetricsEvent = {
  type: 'run_guard_metrics';
  timestamp: number;
  data: {
    sessionId?: string;
    agentId?: string;
    steps: number;
    totalToolCalls: number;
    /** 诊断 nominal Σ（非成本 hard） */
    nominalTotalTokens: number;
    elapsedMs: number;
    consecutiveErrors: number;
    /** 连续同一错误（名+参数+错误内容一致）——「卡住」的强信号 */
    consecutiveIdenticalFailures?: number;
    consecutiveSameTool: number;
    /** 连续相同调用（名+参数+结果一致）——无进展循环的强信号 */
    consecutiveIdenticalCalls?: number;
    noopStreak: number;
    hasProgress: boolean;
    uniqueTools: string[];
    recentTools: Array<{ name: string; success: boolean }>;
    recoveryCount: number;
    /** P1 cache-aware 账本 */
    usageLedger?: import('../../governance/accounting/usage-ledger.js').UsageLedgerSnapshot;
    /** P4 session 级账本 */
    sessionLedger?: import('../../governance/accounting/session-ledger.js').SessionLedgerSnapshot;
  };
};

/** 模型输出出口闸处置（audit/redact/block；非停止闸门，不置 stopReason） */
export type ModelOutputGatedEvent = {
  type: 'security.model_output.gated';
  timestamp: number;
  data: {
    sessionId?: string;
    agentId?: string;
    channel?: string;
    action?: string;
    types?: string[];
    count?: number;
    [k: string]: unknown;
  };
};

/** SecurityGuard 拦截工具调用（Observer security 通道） */
export type SecurityBlockedEvent = {
  type: 'security_blocked';
  timestamp: number;
  data: {
    sessionId?: string;
    agentId?: string;
    reason?: string;
    toolName?: string;
    action?: string;
    severity?: string;
    violations?: Array<{ type?: string; severity?: string; description?: string }>;
    /** 安全熔断计数（仅 critical 拦截携带）：本次是本 run 内第几次 critical 拦截 */
    strike?: number;
    /** 熔断阈值（方案 B：run 内累计） */
    strikeLimit?: number;
    /** 是否已达阈值——run 将在本批次收口后中止 */
    terminal?: boolean;
    /** 熔断中止的用户可见说明（仅 terminal 携带；分类级，不含判据原文） */
    userMessage?: string;
    /** 熔断取证摘要（仅 terminal 携带） */
    detail?: string;
  };
};

/**
 * 模型调用即将重试（用户可见）
 *
 * 背景：一次 52 分钟的会话停滞期间前端零反馈（发送看门狗 10s 内即被首个事件清掉），
 * 用户只看到 runStatus 停在 waiting。该事件给重试窗口提供可观测锚点：
 * 每次重试必须能被看见，且带「第几次 / 还剩几次 / 为什么 / 等多久」。
 */
export type ModelRetryEvent = {
  type: 'model_retry';
  timestamp: number;
  data: {
    /** 本次是第几次重试（从 1 起） */
    attempt: number;
    /** 该错误原因允许的最大重试次数 */
    maxAttempts: number;
    /** 分类后的错误原因（timeout / network / server / rate_limit …） */
    reason: string;
    /** 重试前等待时长 */
    delayMs: number;
    /** 错误摘要（截断，供 UI 直接展示） */
    error: string;
  };
};

/** Harness 层扩展事件 */
export type HarnessLoopExtension =
  | BudgetExceededEvent
  | BudgetControlEvent
  | RunGuardRecoveredEvent
  | RunGuardStoppedEvent
  | RunGuardMetricsEvent
  | SecurityBlockedEvent
  | ModelOutputGatedEvent
  | ModelRetryEvent;

/** reliability 包装后的完整事件流 */
export type HarnessLoopEvent = AgentLoopEvent | HarnessLoopExtension;
