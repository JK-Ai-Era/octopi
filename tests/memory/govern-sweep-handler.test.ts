/**
 * 批2c 评审 M1/M10 — handler 集成 + sqlite 暴露面
 *
 * 验收锚点：
 * - sqlite：conflict_with 写/读/迁移、listEmbeddings（签名过滤）、retrieve 暴露 conflictWith（M1 修复）
 * - handler：dryRun 缺省零写入、dryRun=false 实跑 canonical、llmPort 缺失 / 漏裁 / 越界
 *   显式失败（B1）、无向量显式 skipped（区别于跑过 0）、保护窗/shadow 条目不进处置（M6/M7）、
 *   非预期异常 → sweep_exception 不击穿降级契约（M3）
 */

import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { AgentDatabase } from '../../packages/engine/src/harness/memory/sqlite/agent-db.js';
import { SqliteMemoryStore } from '../../packages/engine/src/harness/memory/sqlite/memory-store.js';
import { InMemoryMemoryStore } from '../../packages/engine/src/harness/memory/store.js';
import type { MemoryEntry, MemoryStore } from '../../packages/engine/src/harness/memory/types.js';
import { handler } from '../../packages/engine/src/subsystems/memory-steward/govern/handler.js';

function memoryInput(content: string) {
  return {
    type: 'fact' as const,
    content,
    source: 'test',
    confidence: 0.5,
    importance: 0.5,
    tags: [],
    channel: 'model_inference' as const,
  };
}

describe('sqlite 暴露面（M1）', () => {
  let db: AgentDatabase;
  beforeEach(async () => {
    db = await AgentDatabase.create({ dbPath: ':memory:' });
  });
  afterEach(() => {
    db?.close();
  });

  it('conflict_with 写/读 + hybrid 检索暴露（投影修复）', async () => {
    const memories = new SqliteMemoryStore(db);
    const a = await memories.store(memoryInput('主张甲'));
    const b = await memories.store(memoryInput('主张乙'));
    await memories.update(a, { conflictWith: [b] });

    const got = await memories.get(a);
    expect(got?.conflictWith).toEqual([b]);

    // 检索路径（hybrid/js 投影）也必须带出标注——M1 修复回归锚
    const hits = await memories.retrieve({ text: '主张', limit: 10, minSimilarity: 0, minKeywordScore: 1 });
    const hitA = hits.find((e) => e.id === a);
    expect(hitA?.conflictWith).toEqual([b]);
  });

  it('listEmbeddings：无 provider 恒空（显式无能力）；有 provider 返回活跃向量', async () => {
    const bare = new SqliteMemoryStore(db);
    expect(await bare.listEmbeddings()).toEqual([]);

    const provider = {
      name: 'fake',
      dimensions: 3,
      async embed(): Promise<number[]> {
        return [1, 0, 0];
      },
      async embedBatch(batch: string[]): Promise<number[][]> {
        return batch.map(() => [1, 0, 0]);
      },
    };
    const memories = new SqliteMemoryStore(db, { embeddingProvider: provider });
    const id = await memories.store(memoryInput('有向量'));
    await memories.backfillEmbeddings();
    const vecs = await memories.listEmbeddings();
    expect(vecs.some((v) => v.id === id)).toBe(true);
    expect(vecs.find((v) => v.id === id)?.embedding).toHaveLength(3);
  });
});

describe('govern handler 集成（M10）', () => {
  /** llm stub：按送审 pairIds 动态回裁决（防 mock 与随机 id 错位） */
  function llmStub(reply: (pairIds: string[]) => object) {
    return {
      chat: async (req: { messages: Array<{ content: string }> }) => {
        const payload = JSON.parse(req.messages[0].content) as {
          pairs: Array<{ pairId: string }>;
        };
        return {
          content: JSON.stringify(reply(payload.pairs.map((p) => p.pairId))),
          finishReason: 'stop',
        };
      },
    };
  }

  /** 互异文本（防确定性治理近重复规则误删，漏斗靠平行向量成对，不靠文本相似） */
  const SEED_CONTENTS = [
    '工具调用必须携带 purpose 参数说明',
    '数据库迁移必须幂等可重入',
    '星舰燃料配比按 3:1 配置',
    '猫在午后的窗台上打盹',
  ];

  /** 造 n 条互相近邻的活条目（老 createdAt 绕过 24h 保护窗；高分防确定性治理误删；
   *  平行向量成对入漏斗） */
  async function seedStore(n: number): Promise<MemoryStore> {
    const store = new InMemoryMemoryStore();
    for (let i = 0; i < n; i += 1) {
      await store.store({
        ...memoryInput(SEED_CONTENTS[i] ?? `独立断言 ${i}-${Date.now()}`),
        confidence: 0.9,
        importance: 0.9,
        anchors: [`seed-anchor-${i}`], // 无锚点会被 T1 junk 重检删除——seed 必须带锚
        evidence: `seed evidence ${i}`, // 无可定位依据同样过不了 junk 重检（no_evidence）
      } as never);
    }
    const entries = await store.listForGovern();
    const old = Date.now() - 3 * 86_400_000;
    for (const e of entries) await store.update(e.id, { createdAt: old });
    (store as unknown as { listEmbeddings: () => Promise<Array<{ id: string; embedding: number[] }>> }).listEmbeddings =
      async () => entries.map((e) => ({ id: e.id, embedding: [1, 0, 0] }));
    return store;
  }

  const deps = (store: MemoryStore, llm?: object, sweepCfg?: object, extra?: object) =>
    ({
      memoryStore: store,
      __subsystem_config__: { softDelete: { dryRun: false }, semanticSweep: sweepCfg },
      ...(llm ? { llmPort: llm } : {}),
      ...(extra ?? {}),
    }) as never;

  it('dryRun 缺省 true：裁决出计划但库零写入（dryRun 先行约束）', async () => {
    const store = await seedStore(2);
    const out = await handler(
      {} as never,
      deps(
        store,
        llmStub((ids) => ({
          decisions: ids.map((pairId) => ({
            pairId,
            verdict: 'duplicate',
            mergedProposition: '规范命题',
          })),
        })),
        { dryRun: undefined },
      ),
    );
    const sweep = (out.signals[0]?.data as { conflictSweep: Record<string, unknown> }).conflictSweep;
    expect(sweep.dryRun).toBe(true);
    expect(sweep.merged).toBe(1);
    const after = await store.listForGovern();
    expect(after).toHaveLength(2);
    expect(after.every((e) => !e.deleted)).toBe(true);
  });

  it('dryRun=false 实跑：canonical 新建 + 整簇 supersede', async () => {
    const store = await seedStore(2);
    await handler(
      {} as never,
      deps(
        store,
        llmStub((ids) => ({
          decisions: ids.map((pairId) => ({
            pairId,
            verdict: 'duplicate',
            mergedProposition: '规范命题',
          })),
        })),
        { dryRun: false },
      ),
    );
    const after = await store.listForGovern();
    expect(after).toHaveLength(1);
    expect(after[0].content).toBe('规范命题');
  });

  it('llmPort 缺失 / 漏裁 / 越界裁决 → 显式失败（B1），不静默处置', async () => {
    const store = await seedStore(2);
    const noLlm = await handler({} as never, deps(store));
    expect(
      (noLlm.signals[0]?.data as { conflictSweep: { error?: string } }).conflictSweep.error,
    ).toBe('llm_port_missing');

    const incomplete = await handler(
      {} as never,
      deps(
        store,
        llmStub(() => ({ decisions: [] })),
        { dryRun: false },
      ),
    );
    // 空 decisions 在解析层即 null → parse_failed/重试后失败；覆盖层再兜 stray/incomplete
    expect(
      (incomplete.signals[0]?.data as { conflictSweep: { error?: string } }).conflictSweep.error,
    ).toBeTruthy();

    const stray = await handler(
      {} as never,
      deps(
        store,
        llmStub((ids) => ({
          decisions: [
            ...ids.map((pairId) => ({ pairId, verdict: 'ok' })),
            { pairId: 'forged|pair', verdict: 'duplicate', mergedProposition: 'x' },
          ],
        })),
        { dryRun: false },
      ),
    );
    expect(
      (stray.signals[0]?.data as { conflictSweep: { error?: string } }).conflictSweep.error,
    ).toBe('stray_verdict');
  });

  it('无向量能力 → skipped=no_embeddings（能力缺席 ≠ 跑过 0）', async () => {
    const store = new InMemoryMemoryStore();
    const out = await handler({} as never, deps(store, undefined, { dryRun: false }));
    const sweep = (out.signals[0]?.data as { conflictSweep: Record<string, unknown> }).conflictSweep;
    expect(sweep.skipped).toBe('no_embeddings');
    expect(sweep.error).toBeUndefined();
  });

  it('保护窗条目与 shadow 不进处置集合（M6/M7）', async () => {
    const store = new InMemoryMemoryStore();
    // 两条都在 24h 保护窗内（createdAt=now）→ 全部排除，即使 LLM 判 duplicate 也不处置
    await store.store({ ...memoryInput('新鲜主张甲') } as never);
    await store.store({ ...memoryInput('新鲜主张乙') } as never);
    const out = await handler(
      {} as never,
      deps(
        store,
        llmStub((ids) => ({
          decisions: ids.map((pairId) => ({
            pairId,
            verdict: 'duplicate',
            mergedProposition: 'x',
          })),
        })),
        { dryRun: false },
      ),
    );
    const sweep = (out.signals[0]?.data as { conflictSweep: { batch: number; merged: number } })
      .conflictSweep;
    expect(sweep.batch).toBe(0); // 受保护条目不进漏斗
    expect(sweep.merged).toBe(0);
    const after = await store.listForGovern();
    expect(after.every((e) => !e.deleted)).toBe(true);
  });

  it('LLM 调用失败 → llm_error 显式降级；漏斗异常 → sweep_exception，治理报告不丢（M3）', async () => {
    const store = await seedStore(2);
    const bomb = {
      chat: async () => {
        throw new Error('provider exploded');
      },
    };
    const llmFail = await handler({} as never, deps(store, bomb, { dryRun: false }));
    expect(llmFail.act?.status).toBe('failed');
    const failData = llmFail.signals[0]?.data as Record<string, unknown>;
    // 确定性治理照常出现在同一份报告里（不吞）
    expect(failData.planned).toBeDefined();
    expect((failData.conflictSweep as { error?: string }).error).toBe('llm_error');

    // 非预期异常（漏斗层）也不击穿降级契约
    const broken = await seedStore(2);
    (broken as unknown as { listEmbeddings: () => Promise<never> }).listEmbeddings = async () => {
      throw new Error('vector table corrupted');
    };
    const exc = await handler({} as never, deps(broken, bomb, { dryRun: false }));
    expect(exc.act?.status).toBe('failed');
    const excData = exc.signals[0]?.data as Record<string, unknown>;
    expect(excData.planned).toBeDefined();
    expect((excData.conflictSweep as { error?: string }).error).toBe('sweep_exception');
  });

  // ── 试点 A（2026-12-19）：decision 三态裁决优先，失败/未配置降级现行 LLM 逻辑 ──

  /** decision stub：按问题 key 回 choice 答案；failIds = pairId 含这些片段即漏答（协议违例） */
  function decisionStub(
    reply: (pairIds: string[]) => Record<string, { choice: string; confidence: number }>,
    opts?: { dropOne?: boolean; failIds?: string[] },
  ) {
    return {
      name: 'fake-decision',
      decide: async (_state: unknown, questions: Record<string, unknown>) => {
        const all = Object.keys(questions);
        const answered = all
          .filter((pairId) => !opts?.failIds?.some((f) => pairId.includes(f)))
          .slice(opts?.dropOne ? 1 : 0);
        const picked = reply(answered);
        return {
          answers: Object.fromEntries(
            answered.map((pairId) => [
              pairId,
              {
                type: 'choice',
                choice: picked[pairId]?.choice ?? 'ok',
                probabilities: {},
                confidence: picked[pairId]?.confidence ?? 0.99,
              },
            ]),
          ),
        };
      },
    };
  }

  it('decision 优先：健康裁决全程不经 LLM（adjudicator=decision）', async () => {
    const store = await seedStore(2);
    const llmBomb = {
      chat: async () => {
        throw new Error('llm must not be called');
      },
    };
    const out = await handler(
      {} as never,
      deps(
        store,
        llmBomb,
        { dryRun: false },
        {
          decisionClient: decisionStub((ids) =>
            Object.fromEntries(ids.map((id) => [id, { choice: 'duplicate', confidence: 0.99 }])),
          ),
        },
      ),
    );
    const sweep = (out.signals[0]?.data as { conflictSweep: Record<string, unknown> })
      .conflictSweep;
    expect(sweep.adjudicator).toBe('decision');
    expect(sweep.merged).toBe(1);
    expect((sweep.decisions as Array<{ confidence?: number }>)[0]?.confidence).toBeCloseTo(0.99);
    // duplicate 无合并命题（decision 不生成文本）→ 模板原文为规范命题（give-up 口径）
    const after = await store.listForGovern();
    expect(after).toHaveLength(1);
  });

  it('decision 失败 → 降级现行 LLM 逻辑（adjudicator=llm_fallback + decisionError 留痕）', async () => {
    const store = await seedStore(2);
    const bomb = {
      name: 'bomb',
      decide: async () => {
        throw new Error('decision exploded');
      },
    };
    const out = await handler(
      {} as never,
      deps(
        store,
        llmStub((ids) => ({
          decisions: ids.map((pairId) => ({
            pairId,
            verdict: 'duplicate',
            mergedProposition: '规范命题',
          })),
        })),
        { dryRun: false },
        { decisionClient: bomb },
      ),
    );
    const sweep = (out.signals[0]?.data as { conflictSweep: Record<string, unknown> })
      .conflictSweep;
    expect(sweep.adjudicator).toBe('llm_fallback');
    expect(String(sweep.decisionError)).toContain('decision exploded');
    expect(sweep.merged).toBe(1); // LLM 现行逻辑照常生效
    // N5：降级对信号消费者可见（advisory alert，不算失败）
    const alerts = (out.signals as Array<{ action: string; reason?: string }>).filter(
      (s) => s.action === 'alert' && s.reason === 'semantic_sweep_decision_degraded',
    );
    expect(alerts).toHaveLength(1);
  });

  it('decision 协议违例（缺答案）→ 降级 LLM，绝不带坏裁决处置', async () => {
    const store = await seedStore(2);
    const out = await handler(
      {} as never,
      deps(
        store,
        llmStub((ids) => ({ decisions: ids.map((pairId) => ({ pairId, verdict: 'ok' })) })),
        { dryRun: false },
        {
          decisionClient: decisionStub(
            (ids) =>
              Object.fromEntries(ids.map((id) => [id, { choice: 'duplicate', confidence: 0.99 }])),
            { dropOne: true },
          ),
        },
      ),
    );
    const sweep = (out.signals[0]?.data as { conflictSweep: Record<string, unknown> })
      .conflictSweep;
    expect(sweep.adjudicator).toBe('llm_fallback');
    expect(String(sweep.decisionError)).toMatch(/answer missing/);
    expect(sweep.merged).toBe(0); // LLM 判 ok → 零处置（坏裁决没有被执行）
  });

  it('逐对隔离（坏一对只废一对）：单对协议违例递延，同批其余照常判决（decisionDeferred 计数 + decisions 留痕）', async () => {
    const store = await seedStore(3); // 3 条平行向量 → 3 对
    const entries = await store.listForGovern();
    const badId = entries[0].id;
    const out = await handler(
      {} as never,
      deps(
        store,
        undefined, // 不需要 LLM：部分递延不降级整批
        { dryRun: false },
        {
          decisionClient: decisionStub(
            (ids) => Object.fromEntries(ids.map((id) => [id, { choice: 'ok', confidence: 0.9 }])),
            // 含 badId 的对（3 条全邻接 → 2 对）漏答触发协议违例
            { failIds: [badId] },
          ),
        },
      ),
    );
    const sweep = (out.signals[0]?.data as {
      conflictSweep: {
        adjudicator: string;
        decisionDeferred?: number;
        decisions: Array<{ pairId: string; deferred?: boolean }>;
        error?: string;
      };
    }).conflictSweep;
    expect(sweep.error).toBeUndefined(); // 部分失败不击穿整批
    expect(sweep.adjudicator).toBe('decision');
    // badId 出现在 2 对里（3 条全邻接）→ 这 2 对递延，剩 1 对照常判决
    expect(sweep.decisionDeferred).toBe(2);
    expect(sweep.decisions.filter((d) => d.deferred)).toHaveLength(2);
    expect(sweep.decisions.filter((d) => !d.deferred)).toHaveLength(1);
    // 递延对零处置零写入（NIT n3）：递延按 ok 落计划=零动作，库必须原样
    const after = await store.listForGovern();
    expect(after).toHaveLength(3);
    expect(after.every((e) => !e.deleted)).toBe(true);
    // 部分递延对信号消费者可见（advisory）
    const alerts = (out.signals as Array<{ action: string; reason?: string; data?: unknown }>).filter(
      (s) => s.action === 'alert' && s.reason === 'semantic_sweep_decision_degraded',
    );
    expect(alerts).toHaveLength(1);
    expect((alerts[0].data as { deferred: number }).deferred).toBe(2);
  });

  it('低置信裁决保守回 ok：零处置 + reason 留痕（宁弱勿杀）', async () => {
    const store = await seedStore(2);
    const out = await handler(
      {} as never,
      deps(
        store,
        undefined,
        { dryRun: false },
        {
          decisionClient: decisionStub((ids) =>
            Object.fromEntries(ids.map((id) => [id, { choice: 'duplicate', confidence: 0.4 }])),
          ),
        },
      ),
    );
    const sweep = (out.signals[0]?.data as {
      conflictSweep: { merged: number; okPairs: number; decisions: Array<{ reason?: string }> };
    }).conflictSweep;
    expect(sweep.merged).toBe(0);
    expect(sweep.okPairs).toBe(1);
    expect(sweep.decisions[0]?.reason).toContain('low-confidence');
    const after = await store.listForGovern();
    expect(after).toHaveLength(2);
  });

  it("adjudicator: 'llm' 强制 LLM（decision 不被调用）", async () => {
    const store = await seedStore(2);
    const decisionBomb = {
      name: 'bomb',
      decide: async () => {
        throw new Error('decision must not be called');
      },
    };
    const out = await handler(
      {} as never,
      deps(
        store,
        llmStub((ids) => ({
          decisions: ids.map((pairId) => ({
            pairId,
            verdict: 'duplicate',
            mergedProposition: '规范命题',
          })),
        })),
        { dryRun: false, adjudicator: 'llm' },
        { decisionClient: decisionBomb },
      ),
    );
    const sweep = (out.signals[0]?.data as { conflictSweep: Record<string, unknown> })
      .conflictSweep;
    expect(sweep.adjudicator).toBe('llm');
    expect(sweep.merged).toBe(1);
    expect(sweep.decisionError).toBeUndefined();
  });

  it('decision 路径 dryRun 缺省零写入（M7：与 LLM 路径同一 dryRun 闸）', async () => {
    const store = await seedStore(2);
    const out = await handler(
      {} as never,
      deps(
        store,
        undefined,
        {}, // semanticSweep.dryRun 缺省 → true
        {
          decisionClient: decisionStub((ids) =>
            Object.fromEntries(ids.map((id) => [id, { choice: 'duplicate', confidence: 0.99 }])),
          ),
        },
      ),
    );
    const sweep = (out.signals[0]?.data as {
      conflictSweep: { merged: number; dryRun: boolean; adjudicator: string };
    }).conflictSweep;
    expect(sweep.adjudicator).toBe('decision');
    expect(sweep.dryRun).toBe(true);
    expect(sweep.merged).toBe(1); // 计划出了……
    const after = await store.listForGovern();
    expect(after).toHaveLength(2); // ……但库零写入（dryRun 先行约束）
    expect(after.every((e) => !e.deleted)).toBe(true);
  });
});
