/**
 * memory.steward.govern — 记忆库衰减 + 软删治理 + 挣得 boost + 语义巡检（OP-2）
 *
 * 每轮先 `decay()` 再规划 softDelete：`scoreOf = importance * confidence * decayFactor`，
 * 避免用旧 decayFactor 做衰减淘汰。幸存条目做弱 boost / shadow 晋升；method/norm
 * 晋升候选只出信号，不写 Wisdom。
 *
 * 语义巡检（OP-2 三态判，2026-12-09 拍板；试点 A 2026-12-19 接 decision）：embedding 漏斗
 * 成对 → decision/LLM 三态裁决 duplicate / contradiction / ok（decision 优先——注入了
 * decisionClient 即走 systemone 逐对判决（每对独立请求），失败/未配置降级现行 LLM 裁决）→
 * duplicate 合并规范命题（新建 canonical + 整簇 supersede）、
 * contradiction 强通道对立自动 supersede / 弱通道降权共存 + conflictWith 标注。
 * **dryRun 缺省 true**：LLM 裁决质量人工抽查过后再开实删（高风险动作先报告观察）。
 * 巡检失败不吞并确定性治理（decay/softDelete/boost 照跑，失败显式 alert）。
 * 处置集合只含 active 未受保护条目（shadow 永不注入、保护名单判据单源 steward-policy）。
 */

import type {
  SubsystemInput,
  SubsystemOutput,
  InjectedDependencies,
} from '@octopi-agent/engine/harness/collaboration/autonomous-subsystem/types.js';
import {
  DEP_LLM_PORT,
  chatForCompleteOutput,
  type SubsystemLLMPort,
} from '@octopi-agent/engine/harness/collaboration/autonomous-subsystem/index.js';
// 同文件类型 import 一律相对路径直达 src——包名解析落到 dist 旧声明时会静默丢新字段
// （本批曾因此让 listEmbeddings/conflictWith "不存在"：同一 MemoryStore 两个解析面）
import type { MemoryStore } from '../../../harness/memory/types.js';
import type { SystemOneClient } from '../../../harness/capabilities/model-clients/systemone.js';
import {
  createSystemOneConflictAdjudicator,
} from '../../../harness/memory/conflict-judge.js';
import {
  applyBoosts,
  applySoftDeletes,
  isProtected,
  planBoosts,
  planPromotionCandidates,
  planSoftDeletes,
  resolvePolicy,
  type SoftDeletePolicyConfig,
} from '../../../harness/memory/steward-policy.js';
import {
  CONFLICT_SYSTEM_PROMPT,
  applyConflictPlan,
  buildConflictDossiers,
  buildConflictPlan,
  parseConflictVerdicts,
  planConflictCandidates,
  sweepStaleConflictMarks,
  verifyVerdictCoverage,
  type ConflictDecision,
  type ConflictPlan,
  type ConflictSweepConfig,
} from '../../../harness/memory/semantic-conflict.js';

const DEP_MEMORY_STORE = 'memoryStore';
const DEP_MEMORY_DECAY = 'memoryDecayParams';
const DEP_DECISION_CLIENT = 'decisionClient';
const DEP_CONFIG = '__subsystem_config__';

interface GovernConfig {
  softDelete?: SoftDeletePolicyConfig;
  decayTypeParams?: Partial<Record<'fact' | 'method' | 'norm', { idleDays?: number; factor?: number; min?: number }>>;
  /** OP-2 语义巡检；dryRun 缺省 true（实删需显式拍板开启） */
  semanticSweep?: ConflictSweepConfig & { enable?: boolean; dryRun?: boolean };
}

interface SweepRun {
  pairs: number;
  batch: number;
  merged: number;
  superseded: number;
  coexist: number;
  okPairs: number;
  failed: number;
  staleMarksCleared: number;
  decisions: Array<{ pairId: string; verdict: string; reason?: string; confidence?: number; deferred?: boolean }>;
  actions: Array<{ op: string; ids: string[]; winnerId?: string; reason?: string }>;
  dryRun: boolean;
  /** 裁决器实况：decision / llm / llm_fallback（decision 失败降级现行 LLM 逻辑） */
  adjudicator?: 'decision' | 'llm' | 'llm_fallback';
  /** decision 裁决失败原因（降级 LLM 时留痕；报告可见） */
  decisionError?: string;
  /** decision 逐对隔离递延数（该对未获真实裁决、按保守 ok 递延下轮；报告可见） */
  decisionDeferred?: number;
  /** 显式跳过（能力缺席/未启用）——区别于"跑过且 0 结果" */
  skipped?: 'disabled' | 'no_embeddings';
  /** 巡检子步失败（缺 llmPort / LLM 错误 / 解析失败 / 越界裁决 / 异常）；确定性治理照常执行 */
  error?: { message: string; reason: string };
}

function emptySweep(dryRun: boolean): SweepRun {
  return {
    pairs: 0,
    batch: 0,
    merged: 0,
    superseded: 0,
    coexist: 0,
    okPairs: 0,
    failed: 0,
    staleMarksCleared: 0,
    decisions: [],
    actions: [],
    dryRun,
  };
}

/**
 * OP-2 语义巡检子步：漏斗 → decision/LLM 三态裁决 → 处置计划 → 写入（或 dryRun 报告）。
 *
 * 裁决器（试点 A，2026-12-19 拍板）：注入了 decisionClient 且未显式 'llm' 时走 decision
 * 逐对判决（每对独立请求；2026-12-20 定标修正——见 conflict-judge 模块注）；decision
 * 全部对不可用（调用/超时/协议违例）降级现行 LLM 裁决并留痕
 * （decisionError），单对失败只废该对（保守 ok 递延下轮，decisionDeferred 计数），
 * 不吞批次不报错跳过。
 *
 * 失败不抛不吞：任何异常包进 error（确定性治理报告不丢——B1/M3 评审修复）。
 * 无向量能力（listEmbeddings 缺省/空）时显式 skipped='no_embeddings'——不得退化为
 * 纯文本相似度判冲突。裁决必须逐对覆盖送审批次（verifyVerdictCoverage），越界/漏裁
 * 显式失败，绝不静默执行未经送审的合并/软删。
 *
 * @param memoryStore - 记忆存储（唯一写入面）
 * @param llmPort - 子系统 LLM 端口（decision 降级路径）
 * @param decisionClient - systemone 决策客户端（可选；缺失走 LLM）
 * @param config - 巡检限流与漏斗参数
 * @param governPolicy - 治理保护政策（protectTags/保护窗；处置集合排除受保护条目）
 * @param governDryRun - 治理层 dryRun（与 semanticSweep.dryRun 取或：任一为真即零写入）
 * @returns 巡检计数 + 可选失败/跳过原因
 */
async function runConflictSweep(
  memoryStore: MemoryStore,
  llmPort: SubsystemLLMPort | undefined,
  decisionClient: SystemOneClient | undefined,
  config: GovernConfig,
  governPolicy: ReturnType<typeof resolvePolicy>,
  governDryRun: boolean,
): Promise<SweepRun> {
  const sweep = config.semanticSweep ?? {};
  const dryRun = governDryRun || (sweep.dryRun ?? true);
  const run = emptySweep(dryRun);
  if (sweep.enable === false) {
    run.skipped = 'disabled';
    return run;
  }

  try {
    const embeddings = (await memoryStore.listEmbeddings?.()) ?? [];
    if (embeddings.length < 2) {
      // 无向量能力或空库：显式跳过（能力缺席 ≠ 跑过 0 结果）
      run.skipped = 'no_embeddings';
      return run;
    }

    const now = Date.now();
    const all = await memoryStore.listForGovern({ includeDeleted: false });
    // 处置集合：active 未受保护（shadow 永不注入——治理写入不落 shadow；保护名单单源判据）
    const entries = all.filter(
      (e) => (e.status ?? 'active') === 'active' && !isProtected(e, governPolicy, now),
    );
    const byId = new Map(entries.map((e) => [e.id, e]));
    const maxBatch =
      typeof sweep.adjudicateMaxBatch === 'number' && sweep.adjudicateMaxBatch >= 1
        ? sweep.adjudicateMaxBatch
        : 10;
    const pairs = planConflictCandidates(entries, new Map(embeddings.map((v) => [v.id, v.embedding])), {
      candidateBand: sweep.candidateBand,
      maxPairs: maxBatch * 4,
    });
    // 已互标冲突的对不再送审（M2）：防重复降权复利 + 防已判对霸占配额饿死后续候选
    const fresh = pairs.filter((p) => {
      const a = byId.get(p.leftId);
      const b = byId.get(p.rightId);
      return !a?.conflictWith?.includes(p.rightId) && !b?.conflictWith?.includes(p.leftId);
    });
    const batch = fresh.slice(0, maxBatch);
    run.pairs = fresh.length;
    run.batch = batch.length;
    if (!batch.length) return run;

    const dossiers = buildConflictDossiers(batch, byId);

    // 裁决器选择（试点 A，2026-12-19 拍板）：decision 优先；未注入/显式 'llm'/decision
    // 失败一律走现行 LLM 裁决——降级而不是报错跳过（拍板口径：decision 失败或没配
    // decision 的，降级使用现在的逻辑）。
    let decided: ConflictDecision[] | null = null;
    let adjudicator: NonNullable<SweepRun['adjudicator']> = 'llm';
    if (decisionClient && sweep.adjudicator !== 'llm') {
      try {
        const judge = createSystemOneConflictAdjudicator(decisionClient, {
          minConfidence: sweep.adjudicateMinConfidence,
        });
        const judged = await judge.adjudicate(dossiers, {
          timeoutMs: sweep.adjudicateTimeoutMs,
          // 已知边界（评审 m7）：lifecycle maxDurationMs 的 abort 未透传到此——后台
          // 裁决不被外部中止，但自限于总预算（120s ≪ 240s）内终止，不悬挂。
        });
        // B1 同口径：decision 裁决也必须逐对覆盖送审批次——坏裁决绝不执行处置。
        // 纵深防御（评审 M7）：内置适配器逐对齐备（dossiers 与 batch 同源同长），此闸
        // 只防未来自定义/演化实现——语义由 verifyVerdictCoverage 单测锚定。
        // （递延对以 conservative ok 入列：零动作零写入，coverage 不失守。）
        const judgedCoverage = verifyVerdictCoverage(judged, batch);
        if (!judgedCoverage.ok) {
          throw new Error(`${judgedCoverage.reason}: ${judgedCoverage.detail}`);
        }
        decided = judged;
        adjudicator = 'decision';
      } catch (err) {
        // decision 失败不吞批次：留痕后落 LLM 现行逻辑
        adjudicator = 'llm_fallback';
        run.decisionError = err instanceof Error ? err.message : String(err);
      }
    }
    if (!decided) {
      if (!llmPort?.chat) {
        run.adjudicator = adjudicator;
        run.error = { message: 'llmPort missing', reason: 'llm_port_missing' };
        return run;
      }
      const outcome = await chatForCompleteOutput(
        llmPort,
        {
          systemPrompt: CONFLICT_SYSTEM_PROMPT,
          messages: [{ role: 'user', content: JSON.stringify({ pairs: dossiers }) }],
          maxTokens:
            typeof sweep.adjudicateMaxTokens === 'number' && sweep.adjudicateMaxTokens >= 1
              ? sweep.adjudicateMaxTokens
              : 4096,
        },
        (text) => parseConflictVerdicts(text),
      );
      if (!outcome.ok) {
        run.adjudicator = adjudicator;
        run.error = { message: outcome.message, reason: outcome.reason };
        return run;
      }

      // B1：裁决必须逐对覆盖送审批次、不得越界——否则显式失败（误合并不可逆，宁缺毋滥）
      const coverage = verifyVerdictCoverage(outcome.parsed, batch);
      if (!coverage.ok) {
        run.adjudicator = adjudicator;
        run.error = { message: coverage.detail, reason: coverage.reason };
        return run;
      }
      decided = outcome.parsed;
    }
    run.adjudicator = adjudicator;

    // 计划层 byId 限 batch 端点（越界 pairId 在 coverage 已拦，此处纵深防御）
    const batchIds = new Set(batch.flatMap((p) => [p.leftId, p.rightId]));
    const plan: ConflictPlan = buildConflictPlan(
      entries.filter((e) => batchIds.has(e.id)),
      decided,
    );
    const applied = await applyConflictPlan(memoryStore, plan, dryRun);
    run.merged = applied.merged;
    run.superseded = applied.superseded;
    run.coexist = applied.coexist;
    run.failed = applied.failed;
    run.actions = applied.actions;
    run.decisions = decided.map((d) => ({
      pairId: d.pairId,
      verdict: d.verdict,
      reason: d.reason,
      confidence: d.confidence,
      deferred: d.deferred,
    }));
    run.decisionDeferred = decided.filter((d) => d.deferred).length;
    // 报告口径（评审 m2）：ok 只数「真判了 ok」，递延对单列 decisionDeferred——
    // plan.okPairs 含递延对（verdict=ok 无动作），此处扣回保证各桶加和 = batch
    run.okPairs = plan.okPairs - run.decisionDeferred;
    return run;
  } catch (err) {
    // 非预期异常也不击穿降级契约：确定性治理已落库，其报告必须完整送达（M3）
    run.error = {
      message: err instanceof Error ? err.message : String(err),
      reason: 'sweep_exception',
    };
    return run;
  } finally {
    // 裁决落地后的标注收口（对端已消亡的 conflictWith 清除）——失败路径也跑（不驻留陈旧标注）
    try {
      run.staleMarksCleared = await sweepStaleConflictMarks(memoryStore, dryRun);
    } catch {
      // 收口失败不覆盖主错误；计数保持 0，下轮巡检重试
    }
  }
}

async function handler(_input: SubsystemInput, deps?: InjectedDependencies): Promise<SubsystemOutput> {
  const memoryStore = deps?.[DEP_MEMORY_STORE] as MemoryStore | undefined;
  if (!memoryStore) {
    throw new Error('memory.steward.govern: memoryStore not injected');
  }
  const config = (deps?.[DEP_CONFIG] as GovernConfig | undefined) ?? {};
  const policyCfg = config.softDelete;
  const policy = resolvePolicy(policyCfg);
  const dryRun = policy.dryRun ?? false;

  // dryRun 只预览，不写 decayFactor / boost / softDelete
  const typeParams =
    (deps?.[DEP_MEMORY_DECAY] as GovernConfig['decayTypeParams'] | undefined) ?? config.decayTypeParams;
  const decayed = dryRun ? 0 : await memoryStore.decay({ typeParams });

  const entries = await memoryStore.listForGovern({ includeDeleted: false });
  const plan = planSoftDeletes(entries, policyCfg);
  const result = await applySoftDeletes(memoryStore, plan, dryRun);

  const deletedIds = new Set(plan.map((p) => p.id));
  const survivors = entries.filter((e) => !deletedIds.has(e.id));
  const boostPlan = planBoosts(survivors);
  const boostResult = await applyBoosts(memoryStore, boostPlan, dryRun);
  const promotionCandidates = planPromotionCandidates(survivors);

  // OP-2 语义巡检（失败不吞并上面的确定性治理——error 显式 alert，见 signals）
  const sweep = await runConflictSweep(
    memoryStore,
    deps?.[DEP_LLM_PORT] as SubsystemLLMPort | undefined,
    deps?.[DEP_DECISION_CLIENT] as SystemOneClient | undefined,
    config,
    policy,
    dryRun,
  );

  const sweepLine =
    `sweep pairs=${sweep.pairs} batch=${sweep.batch} merged=${sweep.merged} ` +
    `superseded=${sweep.superseded} coexist=${sweep.coexist} ok=${sweep.okPairs} ` +
    `failed=${sweep.failed} staleMarksCleared=${sweep.staleMarksCleared} sweepDryRun=${sweep.dryRun}` +
    (sweep.adjudicator ? ` adjudicator=${sweep.adjudicator}` : '') +
    (sweep.skipped ? ` sweepSkipped=${sweep.skipped}` : '') +
    (sweep.decisionError ? ` decision=degraded` : '') +
    (sweep.decisionDeferred ? ` decisionDeferred=${sweep.decisionDeferred}` : '') +
    (sweep.error ? ` sweep=failed reason=${sweep.error.reason}` : '');

  return {
    act: {
      mode: 'inject',
      status: sweep.error ? 'failed' : 'success',
      ...(sweep.error ? { error: sweep.error.message } : {}),
      target: 'memory-store',
      messages: [{
        role: 'system',
        content: `memory.steward.governed decayed=${decayed} planned=${plan.length} applied=${result.applied} boosted=${boostResult.applied} promotions=${promotionCandidates.length} dryRun=${dryRun} ${sweepLine}`,
      }],
      ops: [
        ...plan.map((p) => ({
          op: 'soft_delete' as const,
          ids: [p.id],
          reason: p.reason,
          meta: { ruleId: p.ruleId, winnerId: p.winnerId },
        })),
        ...boostPlan.map((b) => ({
          op: 'boost' as const,
          ids: [b.id],
          reason: b.reason,
          meta: { kind: b.op, confidence: b.confidence, status: b.status },
        })),
        // 巡检处置同进 ops 审计面（SUBSYSTEM.md 契约：凡写入皆审计）
        ...sweep.actions.map((a) => ({
          op: 'soft_delete' as const,
          ids: a.ids,
          reason: a.reason ?? a.op,
          meta: { sweepOp: a.op, winnerId: a.winnerId, dryRun: sweep.dryRun },
        })),
      ],
    },
    signals: [
      {
        action: 'suggest',
        reason: `Memory govern completed decayed=${decayed} planned=${plan.length} applied=${result.applied} boosted=${boostResult.applied}`,
        data: {
          decayed,
          planned: plan.length,
          applied: result.applied,
          boosted: boostResult.applied,
          promotionCandidates,
          dryRun,
          byRule: plan.reduce<Record<string, number>>((acc, p) => {
            acc[p.ruleId] = (acc[p.ruleId] ?? 0) + 1;
            return acc;
          }, {}),
          // OP-2 conflict 段（暴露②：govern 报告 + memory.steward.* 遥测）
          conflictSweep: {
            pairs: sweep.pairs,
            batch: sweep.batch,
            merged: sweep.merged,
            superseded: sweep.superseded,
            coexist: sweep.coexist,
            okPairs: sweep.okPairs,
            failed: sweep.failed,
            staleMarksCleared: sweep.staleMarksCleared,
            adjudicator: sweep.adjudicator,
            decisionError: sweep.decisionError,
            decisionDeferred: sweep.decisionDeferred,
            decisions: sweep.decisions,
            actions: sweep.actions,
            dryRun: sweep.dryRun,
            skipped: sweep.skipped,
            error: sweep.error?.reason,
          },
        },
      },
      ...(sweep.error
        ? [
            {
              action: 'alert' as const,
              reason: `semantic_conflict_sweep ${sweep.error.reason}`,
              data: { error: sweep.error.message },
            },
          ]
        : []),
      // decision 降级观测面（评审 N5）：降级按拍板不算失败（LLM 现行逻辑接管），
      // 但端点故障/配置错导致的持续 llm_fallback 必须对信号消费者可见（advisory）。
      // 逐对隔离的递延同理：部分递延持续出现 = 端点不稳/预算不足，一并上报。
      ...(sweep.decisionError
        ? [
            {
              action: 'alert' as const,
              reason: 'semantic_sweep_decision_degraded',
              data: { error: sweep.decisionError, fallback: 'llm' },
            },
          ]
        : []),
      ...(sweep.decisionDeferred
        ? [
            {
              action: 'alert' as const,
              reason: 'semantic_sweep_decision_degraded',
              data: { deferred: sweep.decisionDeferred, fallback: 'none' },
            },
          ]
        : []),
    ],
  };
}

export default {
  handler,
  contract: { input: 'GovernInput', output: 'GovernResult' },
  dependencies: [DEP_MEMORY_STORE],
};

export { handler };
