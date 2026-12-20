/**
 * budgetPolicy / runGuard / agentRuntime / concurrency — Run 域段（→ engine）
 *
 * @module
 */
import { z } from 'zod';

// ── Fleet（P0c supervise：RouteConfig config 播种，Q3=A；arch/service-topology-p0c.md §4.1）──

export const FleetJsonConfigSchema = z.object({
  /** 每版本期望副本数（RouteConfig.replicasPerVersion 播种值） */
  replicasPerVersion: z.number().int().positive().max(64).optional().meta({ default: 1 }),
  /**
   * run lease TTL（毫秒，P1-2 §7.2）：同会话至多一个活动 run 的兜底回收窗口。
   * 活动事件持续续租、run 终态即释放；TTL 只回收泄漏记录（超长缺省 12h）。
   */
  leaseTtlMs: z.number().int().positive().optional().meta({ default: 43_200_000 }),
});

// ── Budget Policy（arch/budget-redesign.md：无 maxTokens/soft；键名仅 budgetPolicy）──

export const BudgetPolicyJsonConfigSchema = z.object({
  maxWallClockMs: z.number().positive().optional().meta({ default: 21600000 }),
  maxSteps: z.number().positive().optional(),
  maxToolCalls: z.number().positive().optional(),
  onPolicyHit: z.enum(['stop', 'wrap_up_then_stop']).optional().meta({ default: "wrap_up_then_stop" }),
  wrapUpSteps: z.number().positive().optional().meta({ default: 3 }),
  contextWrapUpRatio: z.number().min(0).max(1).optional().meta({ default: 0.85 }),
  units: z.object({
    maxCost: z.number().positive().optional(),
    maxUncachedInputTokens: z.number().positive().optional(),
    maxOutputTokens: z.number().positive().optional(),
    maxLlmCalls: z.number().positive().optional(),
  }).optional(),
  pricing: z.record(z.string(), z.object({
    inputPer1M: z.number().positive(),
    cachedInputPer1M: z.number().positive().optional(),
    outputPer1M: z.number().positive(),
  })).optional(),
  advisory: z.object({
    unit: z.enum(['wall_clock_ms', 'cost', 'uncached_input_tokens', 'output_tokens', 'llm_calls']),
    threshold: z.number().positive(),
  }).optional(),
});

export const RunGuardJsonConfigSchema = z.object({
  enabled: z.boolean().optional().meta({ default: true }),
  checkpointInterval: z.number().positive().optional().meta({ default: 15 }),
  minCheckpointInterval: z.number().positive().optional().meta({ default: 5 }),
  maxCheckpointInterval: z.number().positive().optional().meta({ default: 50 }),
  enableLLMReview: z.boolean().optional().meta({ default: true }),
  llmReviewInterval: z.number().positive().optional().meta({ default: 3 }),
  llmModel: z.string().optional(),
  hardLimit: z.number().positive().optional(),
  hardWallClockMs: z.number().positive().optional(),
}).refine(
  (data) => {
    if (data.minCheckpointInterval !== undefined && data.maxCheckpointInterval !== undefined) {
      return data.minCheckpointInterval <= data.maxCheckpointInterval;
    }
    return true;
  },
  { message: 'minCheckpointInterval must be <= maxCheckpointInterval' },
);

// ── Model Call（引擎 watchdog 超时：流式 idle + 绝对上限）──

export const ModelCallConfigSchema = z.object({
  /** 流式 chunk 间最大静默（含首 token 等待），毫秒 */
  idleTimeoutMs: z.number().positive().optional().meta({ default: 300_000 }),
  /** 单次模型调用总时长上限，毫秒 */
  absoluteTimeoutMs: z.number().positive().optional().meta({ default: 900_000 }),
  /**
   * 回退链单节点等待首个内容 chunk 的上限（毫秒）。
   * 仅在存在下一个候选时生效：超时即切下一个模型，不再让慢节点独占整个 watchdog 窗口。
   */
  fallbackAttemptTtftMs: z.number().positive().optional().meta({ default: 90_000 }),
  /** 回退链失败节点的降级窗口（毫秒）；缺省等于 fallbackAttemptTtftMs */
  fallbackDegradeTtlMs: z.number().positive().optional(),
  /**
   * 回退链单节点非流式（chat）整响应上限（毫秒），缺省 240000。
   *
   * chat 没有「首块」概念，不能复用 fallbackAttemptTtftMs 的 90s：
   * 合法的长响应会被误判为节点故障。取 240s 使其早于 undici 的 300s bodyTimeout。
   */
  fallbackChatAttemptMs: z.number().positive().optional().meta({ default: 240_000 }),
});

// ── Agent Runtime（消息路径始终经 Runtime；Source 按配置块挂载）──

export const AgentRuntimeJsonConfigSchema = z.object({
  coalesceWindowMs: z.number().min(0).optional().meta({ default: 400 }),
  expectedMaxConcurrentRuns: z.number().positive().optional(),
  coalesceBufferLimit: z.number().positive().optional().meta({ default: 256 }),
  escalate: z
    .object({
      defaultAgentId: z.string().optional(),
      eventType: z
        .union([z.string(), z.array(z.string())])
        .optional()
        .meta({ default: ['subsystem.signal.escalate', 'subsystem.escalate'] }),
    })
    .optional(),
  /**
   * AgentSignalSource（agent_signal 通知）挂载三态：
   * true=显式挂载；false=显式关闭（委派 notify 推送随之关闭，退化为 poll + 状态提示）；
   * 缺省=委派接线时自动补挂（委派 notify 推送的接收端）。
   */
  agentSignal: z.boolean().optional(),
});

/** SessionSchedule 预算与兜底（arch/session-schedules.md P1） */
export const SchedulesJsonConfigSchema = z.object({
  maxOpenPerSession: z.number().min(0).optional().meta({ default: 50 }),
  maxWakesPerHour: z.number().min(0).optional().meta({ default: 120 }),
  tickIntervalMs: z.number().min(0).optional().meta({ default: 60_000 }),
});

// ── Concurrency ──

const RateLimitSlotSchema = z.object({
  requestsPerMinute: z.number().positive(),
  burstCapacity: z.number().positive().optional(),
  maxWaitMs: z.number().positive().optional().meta({ default: 30000 }),
});

const PoolSlotSchema = z.object({
  provider: z.string().min(1),
  weight: z.number().positive().optional().meta({ default: 1 }),
  rateLimit: RateLimitSlotSchema.optional(),
});

const RoutingSchema = z.object({
  strategy: z.enum(['sticky', 'round-robin', 'least-loaded']).optional().meta({ default: 'sticky' }),
  stickyTtlMs: z.number().positive().optional().meta({ default: 1800000 }),
  failover: z.enum(['auto', 'manual']).optional(),
});

const ProviderPoolConfigSchema = z.object({
  slots: z.array(PoolSlotSchema).min(1, 'ProviderPool requires at least one slot'),
  routing: RoutingSchema.optional(),
  rateLimit: RateLimitSlotSchema.optional(),
});

const SessionGateConfigSchema = z.object({
  maxConcurrent: z.number().positive().optional().meta({ default: 10 }),
  waitTimeoutMs: z.number().positive().optional().meta({ default: 30000 }),
});

export const ConcurrencyConfigSchema = z.object({
  providerPool: ProviderPoolConfigSchema.optional(),
  sessionGate: SessionGateConfigSchema.optional(),
});
