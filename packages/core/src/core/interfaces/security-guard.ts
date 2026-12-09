/**
 * SecurityGuard — 安全守卫接口
 *
 * 职责：在 Agent 循环的关键节点执行安全检查。
 * Core 层定义接口，Harness 层提供默认实现（DefaultSecurityGuard）。
 */

import type { ToolCall } from '../types.js';

// ── 类型定义 ──

/** 安全违规类型 */
export type SecurityViolationType =
  | 'injection'
  | 'sensitive_data'
  | 'policy_violation'
  | 'command_injection'
  | 'path_traversal'
  | 'unauthorized_tool'
  | 'behavior_anomaly'
  | 'prompt_leak'
  /** 确定灾难性破坏（递归删根/系统保护路径等） */
  | 'destructive_operation';

/** 安全违规 */
export interface SecurityViolation {
  type: SecurityViolationType;
  severity: 'low' | 'medium' | 'high' | 'critical';
  description: string;
  range?: { start: number; end: number };
}

/** 安全检查结果 */
export interface SecurityCheckResult {
  isClean: boolean;
  violations: SecurityViolation[];
  sanitized?: string;
  /** 风险策略返回 unknown，需要安全智能体进一步判断 */
  riskUnknown?: boolean;
}

/** 安全动作 */
export type SecurityAction =
  | { action: 'block'; reason: string }
  | { action: 'reject'; reason: string }
  /** high 风险：需人工确认；无审批通道时由调用方回退为 reject */
  | { action: 'confirm'; reason: string }
  | { action: 'warn'; reason: string }
  | { action: 'sanitize'; replacement: string };

/** 行为上下文（供 BehaviorGuard 使用） */
export interface BehaviorContext {
  consecutiveErrors: number;
  consecutiveSameTool: number;
  lastToolName?: string;
  recentToolCalls: Array<{ name: string; success: boolean }>;
  uniqueTools: number;
}

/**
 * ToolCallRiskPolicy — 工具调用风险策略接口
 *
 * Core 层定义的接口，由 Harness 层实现，通过 Builder 注入。
 */
export interface ToolCallRiskPolicy {
  assess(
    call: ToolCall,
    context?: {
      cwd?: string;
      recentToolCalls?: Array<{ name: string; arguments: Record<string, unknown> }>;
    },
  ): {
    level: 'low' | 'medium' | 'high' | 'critical' | 'unknown';
    /**
     * 风险因子。
     *
     * `path` / `pathOp` / `guidance` / `grant` 由 engine 默认策略填充，供宿主与
     * security-guard 做结构化判定与审计（不从 description 反解）。默认实现之外
     * 的自定义策略可以不带这些字段。
     */
    factors: Array<{
      source: string;
      description: string;
      level: string;
      /** 归一化后的绝对目标路径（受信写根判定用） */
      path?: string;
      /** 该路径的操作面：写/删可被受信写根降级；读不适用 */
      pathOp?: 'write' | 'delete' | 'read';
      /** 面向 LLM 的自愈提示（该换哪个通道） */
      guidance?: string;
      /** 命中并触发降级的受信写根（仅降级时存在，审计用） */
      grant?: string;
      /** 降级前等级（仅降级时存在） */
      levelBefore?: string;
      /** 降级后等级（仅降级时存在） */
      levelAfter?: string;
    }>;
    alternative?: { description: string; command?: string; steps?: string[] };
    reason: string;
    /** 强不确定（解析结构性不确定等）：需安全智能体过目，与等级正交（不改变拦截行为） */
    uncertain?: boolean;
  };
}

/**
 * 安全策略配置
 *
 * 边界约定（安全不可绕过）：
 * - **硬边界**（未注册工具 / 路径遍历 / allowedPaths 越界 / 下载执行·IEX·反弹 shell·清盘 / 递归删根·保护路径·file_delete）永远执行，不受 `enforce` 影响
 * - **风险评估**（ToolCallRiskPolicy）永远接线；有争议、不确定的操作由策略分档，不在硬边界拦
 * - 可配置的只有**处置**（`enforce`）、**范围**（`allowedPaths`）与**灵敏度**，没有总开关
 */
export interface SecurityGuardConfig {
  /**
   * 风险命中后的处置模式（硬边界除外）
   * - `block`（默认）：按 severity 拦截
   * - `audit`：只记事件，不拦
   */
  enforce?: 'block' | 'audit';
  /** prompt injection / 敏感信息灵敏度 */
  injectionSensitivity?: 'low' | 'medium' | 'high';
  sensitivePatterns?: RegExp[];
  /** 绝对路径额外允许范围；空 = 不额外限制 */
  allowedPaths?: string[];
  /**
   * 泄露检测基线（persona/模板段）的 **build 时种子**。
   * runner 每 run 以该 run 实际生效的模板 prompt 覆盖（`setSystemPrompt`）——
   * 此值不是 per-run override，只在构建期与 runner 尚未喂入时生效。
   */
  systemPrompt?: string;
}

// ── 接口定义 ──

/**
 * SecurityGuard 接口（供 Core 层使用）
 *
 * 边界：恶意 / 敏感 / 策略违规。
 * 「跑飞」（连续同工具、错误循环、无进展）归 RunGuard，不在 Security 重复裁决。
 */
export interface SecurityGuard {
  checkUserInput(input: string): SecurityCheckResult;
  checkToolOutput(output: string): SecurityCheckResult;
  checkModelOutput(output: string): SecurityCheckResult;
  checkToolCall(call: ToolCall): SecurityCheckResult;
  /**
   * 行为异常检查。
   * 主路径不调用；仅保留高危工具组合等攻击形态。
   * loop/error 类规则已上收 RunGuard。
   */
  checkBehavior(ctx: BehaviorContext): SecurityCheckResult;
  setRegisteredTools?(tools: Set<string>): void;
  /**
   * 设置泄露检测基线（persona/模板段，不含装配层与会话注入）。
   * runner 在每次 run 的 basePrompt 定型后必调：值 = 该 run 实际生效的模板 prompt，
   * 空串 = 本 run 无模板（清空基线）。
   */
  setSystemPrompt?(prompt: string): void;
  setToolCallRiskPolicy?(policy: ToolCallRiskPolicy): void;
}
