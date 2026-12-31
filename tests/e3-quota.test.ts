/**
 * E3 配额与计量（arch/enterprise-platform.md §6-E3）核心层。
 *
 * 判据锚：超配额准入拒（`quota_exceeded`）/ 两级解析（user ?? tenant）/ 台账聚合 =
 * 看板数字（可重建：usage_records 是真相）/ per-subject 周期总额语义。run 内
 * `policy_stopped` 注入与看板端点另行覆盖。
 */
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Agent } from '../packages/engine/src/harness/run/agent/agent.js';
import { runAgentWithReliability } from '../packages/engine/src/harness/run/reliability/run-agent.js';
import type { ReliabilityConfig } from '../packages/engine/src/harness/run/reliability/run-agent.js';
import type { HarnessLoopEvent } from '../packages/engine/src/harness/run/reliability/harness-events.js';
import type { ModelProvider, LLMResponse, LLMStreamChunk } from '@octopi-agent/core/interfaces/model-provider.js';

type ServiceModule = typeof import('../packages/engine/src/harness/governance/registry/service.js');
type AdmissionModule = typeof import('../packages/engine/src/harness/governance/registry/run-admission.js');
type QuotaModule = typeof import('../packages/engine/src/harness/governance/registry/quota.js');
type UsageModule = typeof import('../packages/engine/src/harness/governance/accounting/usage-store.js');
type Svc = Awaited<ReturnType<ServiceModule['RegistryService']['create']>>;

let home: string;
let svcMod: ServiceModule;
let admMod: AdmissionModule;
let quotaMod: QuotaModule;
let usageMod: UsageModule;

beforeEach(async () => {
  home = mkdtempSync(join(tmpdir(), 'e3-quota-'));
  svcMod = await import('../packages/engine/src/harness/governance/registry/service.js');
  admMod = await import('../packages/engine/src/harness/governance/registry/run-admission.js');
  quotaMod = await import('../packages/engine/src/harness/governance/registry/quota.js');
  usageMod = await import('../packages/engine/src/harness/governance/accounting/usage-store.js');
});

afterEach(() => {
  rmSync(home, { recursive: true, force: true });
});

async function makeService(): Promise<Svc> {
  return svcMod.RegistryService.create({ dbPath: join(home, `registry-${Math.random()}.db`) });
}

describe('E3 配额裁决单源（evaluateQuota / quotaPeriodKey）', () => {
  it('calendar-month 周期键为 UTC YYYY-MM', () => {
    expect(quotaMod.quotaPeriodKey(Date.UTC(2026, 0, 15))).toBe('2026-01');
    expect(quotaMod.quotaPeriodKey(Date.UTC(2026, 11, 31))).toBe('2026-12');
  });

  it('used >= limit 判 exhausted，剩余截断不为负', () => {
    const s = quotaMod.evaluateQuota(
      { output_tokens: 100, uncached_input_tokens: 500 },
      { output_tokens: 100, uncached_input_tokens: 100 },
      '2026-12',
    );
    expect(s.exhausted).toBe(true);
    expect(s.exhaustedUnit).toBe('output_tokens');
    const out = s.units.find((u) => u.unit === 'output_tokens')!;
    expect(out.remaining).toBe(0);
    expect(out.exhausted).toBe(true);
  });

  it('未配额单位不判 exhausted（不虚报）', () => {
    const s = quotaMod.evaluateQuota({ output_tokens: 100 }, { uncached_input_tokens: 10_000 }, '2026-12');
    expect(s.exhausted).toBe(false);
  });

  it('quota_exceeded 文案带 unit/used/limit/period', () => {
    const s = quotaMod.evaluateQuota({ output_tokens: 100 }, { output_tokens: 150 }, '2026-12');
    const msg = quotaMod.quotaExceededMessage(s);
    expect(msg).toMatch(/^quota_exceeded:/);
    expect(msg).toContain('output tokens');
    expect(msg).toContain('150/100');
    expect(msg).toContain('2026-12');
  });
});

describe('E3 配额策略（per-subject 周期总额 + 两级解析）', () => {
  it('user 覆盖 ?? tenant 默认 两级解析', async () => {
    const reg = await makeService();
    try {
      const { tenant, user } = reg.registerUser({ name: 'alice' });
      reg.setQuotaPolicy({
        scope: 'tenant',
        subjectId: tenant.tenantId,
        name: 'tenant-default',
        limits: { output_tokens: 1000 },
      });
      // 无 user 覆盖 → tenant 默认
      let eff = reg.resolveEffectiveQuotaPolicy({ tenantId: tenant.tenantId, userId: user.userId });
      expect(eff?.limits.output_tokens).toBe(1000);
      // user 覆盖 → user 优先
      reg.setQuotaPolicy({
        scope: 'user',
        subjectId: user.userId,
        name: 'user-override',
        limits: { output_tokens: 50 },
      });
      eff = reg.resolveEffectiveQuotaPolicy({ tenantId: tenant.tenantId, userId: user.userId });
      expect(eff?.limits.output_tokens).toBe(50);
    } finally {
      reg.close();
    }
  });

  it('无配额 = legacy 不限（quotaState exhausted 恒 false）', async () => {
    const reg = await makeService();
    try {
      const { tenant } = reg.registerUser({ name: 'bob' });
      const s = reg.quotaStateFor(
        { tenantId: tenant.tenantId, userId: null },
        { output_tokens: 999_999 },
      );
      expect(s.policyId).toBeNull();
      expect(s.exhausted).toBe(false);
    } finally {
      reg.close();
    }
  });

  it('setQuotaPolicy upsert（scope+subject 唯一）且非法 limits 拒', async () => {
    const reg = await makeService();
    try {
      const { tenant } = reg.registerUser({ name: 'carol' });
      reg.setQuotaPolicy({ scope: 'tenant', subjectId: tenant.tenantId, name: 'a', limits: { output_tokens: 10 } });
      reg.setQuotaPolicy({ scope: 'tenant', subjectId: tenant.tenantId, name: 'b', limits: { output_tokens: 20 } });
      expect(reg.listQuotaPolicies('tenant')).toHaveLength(1);
      expect(reg.listQuotaPolicies('tenant')[0].limits.output_tokens).toBe(20);
      expect(() =>
        reg.setQuotaPolicy({ scope: 'tenant', subjectId: tenant.tenantId, name: 'x', limits: { output_tokens: -1 } }),
      ).toThrow(/registry_invalid_quota/);
    } finally {
      reg.close();
    }
  });
});

describe('E3 超配额准入拒（quota_exceeded）', () => {
  it('超配额 → checker throw quota_exceeded；未超 → 放行', async () => {
    const reg = await makeService();
    try {
      const { tenant, user } = reg.registerUser({ name: 'dave' });
      reg.setQuotaPolicy({
        scope: 'user',
        subjectId: user.userId,
        name: 'u',
        limits: { output_tokens: 100 },
      });
      const usedOver = { output_tokens: 150 };
      const usedUnder = { output_tokens: 10 };
      const check = admMod.createRunAdmissionChecker(reg, { quotaUsed: () => usedOver });
      const checkOk = admMod.createRunAdmissionChecker(reg, { quotaUsed: () => usedUnder });
      const input = {
        registryManaged: true,
        tenantId: tenant.tenantId,
        userId: user.userId,
        ref: null,
      };
      expect(() => check(input)).toThrow(/quota_exceeded/);
      expect(() => checkOk(input)).not.toThrow();
    } finally {
      reg.close();
    }
  });

  it('config agents（registryManaged=false）豁免配额；无 tenantId 不执法', async () => {
    const reg = await makeService();
    try {
      const { user } = reg.registerUser({ name: 'eve' });
      reg.setQuotaPolicy({ scope: 'user', subjectId: user.userId, name: 'u', limits: { output_tokens: 1 } });
      const check = admMod.createRunAdmissionChecker(reg, { quotaUsed: () => ({ output_tokens: 999 }) });
      expect(() =>
        check({ registryManaged: false, tenantId: 't', userId: user.userId, ref: null }),
      ).not.toThrow();
      expect(() => check({ registryManaged: true, userId: user.userId, ref: null })).not.toThrow();
    } finally {
      reg.close();
    }
  });
});

describe('E3 用量台账（usage.db）聚合 = 看板数字', () => {
  it('recordUsage 落行 + usageForPeriod 聚合（可重建）', async () => {
    const store = await usageMod.UsageStore.create({ dbPath: join(home, 'usage.db') });
    const base = {
      periodKey: '2026-12',
      tenantId: 't1',
      userId: 'u1',
      agentId: 'a1',
      sessionId: 's1',
      runId: 'r1',
      offeringId: 'o1',
      inputCachedTokens: 0,
      inputCacheWriteTokens: 0,
      summaryLlmCalls: 0,
      summaryOutputTokens: 0,
      toolCalls: 0,
      elapsedMs: 0,
      ts: Date.now(),
    };
    store.recordUsage({ ...base, llmCalls: 2, inputUncachedTokens: 100, outputTokens: 50 });
    store.recordUsage({ ...base, runId: 'r2', llmCalls: 3, inputUncachedTokens: 200, outputTokens: 80 });
    const used = store.usageForPeriod('t1', 'u1', '2026-12');
    expect(used.uncached_input_tokens).toBe(300);
    expect(used.output_tokens).toBe(130);
    expect(used.llm_calls).toBe(5);
    // 看板按用户聚合与 usageForPeriod 同源
    const byUser = store.usageByUser('2026-12').find((r) => r.userId === 'u1')!;
    expect(byUser.outputTokens).toBe(130);
    expect(byUser.inputUncachedTokens).toBe(300);
  });

  it('无账号主体按租户聚合（user IS NULL）', async () => {
    const store = await usageMod.UsageStore.create({ dbPath: join(home, 'usage.db') });
    store.recordUsage({
      ts: Date.now(),
      periodKey: '2026-12',
      tenantId: 't1',
      userId: null,
      agentId: 'a1',
      sessionId: 's1',
      runId: 'r1',
      offeringId: null,
      llmCalls: 1,
      inputUncachedTokens: 10,
      inputCachedTokens: 0,
      inputCacheWriteTokens: 0,
      outputTokens: 5,
      summaryLlmCalls: 0,
      summaryOutputTokens: 0,
      toolCalls: 0,
      elapsedMs: 0,
    });
    expect(store.usageForPeriod('t1', null, '2026-12').output_tokens).toBe(5);
    // 用户维度不混入系统主体
    expect(store.usageForPeriod('t1', 'u-does-not-exist', '2026-12').output_tokens).toBe(0);
  });

  it('台账聚合 = 看板数字（可重建验证）+ 剩余 = limit - used', async () => {
    const store = await usageMod.UsageStore.create({ dbPath: join(home, 'usage.db') });
    const reg = await makeService();
    try {
      const { tenant, user } = reg.registerUser({ name: 'frank' });
      reg.setQuotaPolicy({
        scope: 'user',
        subjectId: user.userId,
        name: 'u',
        limits: { output_tokens: 1000 },
      });
      for (let i = 0; i < 3; i++) {
        store.recordUsage({
          ts: Date.now(),
          periodKey: '2026-12',
          tenantId: tenant.tenantId,
          userId: user.userId,
          agentId: 'a',
          sessionId: 's',
          runId: `r${i}`,
          offeringId: 'o1',
          llmCalls: 1,
          inputUncachedTokens: 10,
          inputCachedTokens: 0,
          inputCacheWriteTokens: 0,
          outputTokens: 100,
          summaryLlmCalls: 0,
          summaryOutputTokens: 0,
          toolCalls: 0,
          elapsedMs: 0,
        });
      }
      // 看板投影（usageByUser）= 台账聚合（usageForPeriod，可重建）
      const dashboard = store.usageByUser('2026-12').find((r) => r.userId === user.userId)!;
      const ledger = store.usageForPeriod(tenant.tenantId, user.userId, '2026-12');
      expect(dashboard.outputTokens).toBe(ledger.output_tokens);
      expect(dashboard.inputUncachedTokens).toBe(ledger.uncached_input_tokens);
      expect(dashboard.llmCalls).toBe(ledger.llm_calls);
      expect(ledger.output_tokens).toBe(300);
      // 剩余 = limit - used
      const state = reg.quotaStateFor({ tenantId: tenant.tenantId, userId: user.userId }, ledger);
      const out = state.units.find((u) => u.unit === 'output_tokens')!;
      expect(out.used).toBe(300);
      expect(out.remaining).toBe(700);
      expect(state.exhausted).toBe(false);
    } finally {
      reg.close();
    }
  });
});

// ── run 内配额注入（判据 1b：policyUnits 天花板 → policy 事件 + quota 人话）──

function makeMockProvider(responses: LLMResponse[]): ModelProvider {
  let i = 0;
  return {
    name: 'test',
    defaultModel: 'test',
    getModelInfo: () => null,
    getModelInfos: () => [],
    async chat(): Promise<LLMResponse> {
      return responses[Math.min(i++, responses.length - 1)]!;
    },
    async *stream(): AsyncGenerator<LLMStreamChunk> {
      const r = responses[Math.min(i++, responses.length - 1)]!;
      if (r.content) yield { type: 'content', content: r.content };
      yield { type: 'done', usage: r.usage };
    },
    async isAvailable() {
      return true;
    },
  };
}

function quotaHarness(): ReliabilityConfig {
  return {
    planningRetry: { maxAttempts: 0 },
    emptyResponseRetry: { maxAttempts: 0, steerInstruction: '' },
    interceptionRetry: { maxAttempts: 0, steerInstruction: '' },
    noopThreshold: 3,
    loopDetection: { enabled: false },
    wrapUp: { steps: 1, onPolicyHit: 'wrap_up_then_stop' },
  };
}

/** ReliabilityHarness 形状（config 必填）——runAgentWithReliability 第 3 参 */
function quotaReliabilityHarness(): { config: ReliabilityConfig } {
  return { config: quotaHarness() };
}

describe('E3 run 内配额注入（policyUnits → policy_stopped 文案）', () => {
  it('注入剩余配额天花板，超限触发 policy 事件并带 quota 人话', async () => {
    // 两次响应均产生 outputTokens=5；注入 maxOutputTokens=1 → 首步即超限
    const provider = makeMockProvider([
      {
        content: 'hello',
        model: 'test-model',
        finishReason: 'stop',
        usage: {
          inputUncachedTokens: 10,
          inputCachedTokens: 0,
          inputCacheWriteTokens: 0,
          outputTokens: 5,
          cacheAware: false,
        },
      },
      {
        content: 'world',
        model: 'test-model',
        finishReason: 'stop',
        usage: {
          inputUncachedTokens: 10,
          inputCachedTokens: 0,
          inputCacheWriteTokens: 0,
          outputTokens: 5,
          cacheAware: false,
        },
      },
    ]);
    const agent = new Agent({ model: provider, systemPrompt: 'test' });
    const events: HarnessLoopEvent[] = [];
    for await (const e of runAgentWithReliability(
      agent.context,
      { model: agent.model },
      quotaReliabilityHarness() as never,
      undefined,
      {
        policyUnits: { maxOutputTokens: 1 },
        policyMessage: '本月配额已用尽（Monthly quota exhausted）',
      },
    )) {
      events.push(e);
    }
    const policyEvent = events.find(
      (e) => e.type === 'budget.wrap_up' || e.type === 'budget.exceeded',
    ) as { metric?: string; userMessage?: string } | undefined;
    expect(policyEvent).toBeDefined();
    expect(policyEvent!.metric).toBe('policy');
    expect(policyEvent!.userMessage).toContain('本月配额已用尽');
    // quota 触发（注入 maxOutputTokens=1 === 命中 hard）→ 配额人话；harness 预算触发则 [Resource]
    expect(policyEvent!.userMessage).toContain('output_tokens');
  });
});
