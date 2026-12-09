/**
 * OP-2 语义巡检三态判 — 漏斗 / 裁决校验 / 处置计划 / dryRun / 幂等 / 冲突标注
 *
 * 验收锚点（含批2c 评审修复）：
 * - embedding 漏斗只做粗筛（带内成对、上限截断、混维对跳过），判定必经 LLM 三态
 * - B1：裁决必须逐对覆盖送审批次、不得越界（verifyVerdictCoverage）
 * - duplicate 连通分量成簇（同 type 才合并），**新建 canonical 条目**承接规范命题，
 *   整簇 supersede 到它（deletedMeta.winnerId=canonical id——审计链完整，存量正文不丢）
 * - contradiction：强通道对立自动 supersede（与写路径对称），弱通道降权共存 + 双向标注
 * - 幂等：已互标对只补标注不二次降权（防重复巡检复利压垮置信度）
 * - dryRun 零写入；只软删（reason='superseded' + winnerId 审计链）
 * - conflictWith 惰性收口（对端消亡清除）
 */

import { describe, expect, it } from 'vitest';
import { InMemoryMemoryStore } from '../../packages/engine/src/harness/memory/store.js';
import type { MemoryEntry } from '../../packages/engine/src/harness/memory/types.js';
import {
  CONFLICT_DERATE_FACTOR,
  applyConflictPlan,
  buildConflictDossiers,
  buildConflictPlan,
  parseConflictVerdicts,
  planConflictCandidates,
  sweepStaleConflictMarks,
  verifyVerdictCoverage,
  type ConflictPair,
} from '../../packages/engine/src/harness/memory/semantic-conflict.js';

function entry(id: string, over: Partial<MemoryEntry> = {}): MemoryEntry {
  return {
    id,
    type: 'fact',
    content: `proposition ${id}`,
    source: 'test',
    confidence: 0.5,
    importance: 0.5,
    accessCount: 0,
    lastAccessedAt: Date.now(),
    createdAt: 1000,
    decayFactor: 1,
    tags: [],
    status: 'active',
    channel: 'model_inference',
    deleted: false,
    ...over,
  };
}

describe('OP-2 漏斗：embedding 粗筛', () => {
  const vec = (x: number, y: number): number[] => [x, y, 0];

  it('带内成对、带外过滤、按相似度降序、maxPairs 截断', () => {
    const entries = [entry('a'), entry('b'), entry('c')];
    const embeddings = new Map([
      ['a', vec(1, 0)],
      ['b', vec(1, 0.1)],
      ['c', vec(0, 1)],
    ]);
    const pairs = planConflictCandidates(entries, embeddings, { candidateBand: 0.5 });
    expect(pairs).toHaveLength(1);
    expect(pairs[0].pairId).toBe('a|b');

    const capped = planConflictCandidates(entries, embeddings, { candidateBand: 0, maxPairs: 1 });
    expect(capped).toHaveLength(1);
  });

  it('无向量条目不参与；混维对跳过不抛（M3）', () => {
    const entries = [entry('a'), entry('b'), entry('c')];
    const embeddings = new Map([
      ['a', vec(1, 0)],
      ['b', vec(1, 0.1)],
      ['c', [1, 0, 0, 0]], // 维度不一致——跳过而非 throw
    ]);
    const pairs = planConflictCandidates(entries, embeddings, { candidateBand: 0 });
    expect(pairs.every((p) => !p.pairId.includes('c'))).toBe(true);
  });

  it('candidateBand 越界值收进 [0,1]（负数不放行全部）', () => {
    const entries = [entry('a'), entry('b')];
    const embeddings = new Map([
      ['a', [1, 0]],
      ['b', [0, 1]], // 正交
    ]);
    const pairs = planConflictCandidates(entries, embeddings, { candidateBand: -5 });
    expect(pairs).toHaveLength(0);
  });
});

describe('OP-2 三态裁决解析与批次校验（B1）', () => {
  it('三态全通；duplicate 必须带合并命题；一对一条不重复', () => {
    const ok = parseConflictVerdicts(
      '{"decisions":[{"pairId":"a|b","verdict":"ok"},{"pairId":"c|d","verdict":"duplicate","mergedProposition":"规范命题","reason":"r"}]}',
    );
    expect(ok).toHaveLength(2);
    expect(
      parseConflictVerdicts('{"decisions":[{"pairId":"a|b","verdict":"duplicate"}]}'),
    ).toBeNull();
    // 同一对重复裁决 = 形状不符
    expect(
      parseConflictVerdicts(
        '{"decisions":[{"pairId":"a|b","verdict":"ok"},{"pairId":"a|b","verdict":"ok"}]}',
      ),
    ).toBeNull();
    expect(parseConflictVerdicts('nonsense')).toBeNull();
  });

  it('verifyVerdictCoverage：漏裁 → incomplete；越界 → stray', () => {
    const batch: ConflictPair[] = [
      { pairId: 'a|b', leftId: 'a', rightId: 'b', similarity: 0.9 },
      { pairId: 'c|d', leftId: 'c', rightId: 'd', similarity: 0.8 },
    ];
    expect(
      verifyVerdictCoverage(
        [
          { pairId: 'a|b', verdict: 'ok' },
          { pairId: 'c|d', verdict: 'ok' },
        ],
        batch,
      ),
    ).toEqual({ ok: true });
    expect(
      verifyVerdictCoverage([{ pairId: 'a|b', verdict: 'ok' }], batch),
    ).toMatchObject({ ok: false, reason: 'incomplete_verdicts' });
    expect(
      verifyVerdictCoverage(
        [
          { pairId: 'a|b', verdict: 'ok' },
          { pairId: 'c|d', verdict: 'ok' },
          { pairId: 'a|d', verdict: 'duplicate', mergedProposition: 'x' },
        ],
        batch,
      ),
    ).toMatchObject({ ok: false, reason: 'stray_verdict' });
  });
});

describe('OP-2 处置计划', () => {
  it('duplicate 连通分量成簇：A=B、B=C → 一簇一 canonical，整簇 supersede', () => {
    const entries = [entry('a'), entry('b'), entry('c', { createdAt: 3000 })];
    const plan = buildConflictPlan(entries, [
      { pairId: 'a|b', verdict: 'duplicate', mergedProposition: 'merged' },
      { pairId: 'b|c', verdict: 'duplicate' },
    ]);
    expect(plan.items).toHaveLength(1);
    const item = plan.items[0];
    if (item.kind !== 'duplicate_merge') throw new Error('expected duplicate_merge');
    // 弱通道平手（score 同 0.25）→ 取新（c）为模板
    expect(item.templateId).toBe('c');
    expect([...item.supersededIds].sort()).toEqual(['a', 'b', 'c']);
    // 合并命题取首次出现（确定性）
    expect(item.mergedProposition).toBe('merged');
  });

  it('模板选择：强通道优先 → 得分高者 → 新（M5 与文档一致）', () => {
    const entries = [
      entry('strong', { channel: 'fail_fix', createdAt: 1000, confidence: 0.1 }),
      entry('weakHigh', { confidence: 0.9, importance: 0.9, createdAt: 2000 }),
    ];
    const plan = buildConflictPlan(entries, [
      { pairId: 'strong|weakHigh', verdict: 'duplicate', mergedProposition: 'm' },
    ]);
    const item = plan.items[0];
    if (item.kind !== 'duplicate_merge') throw new Error('expected');
    expect(item.templateId).toBe('strong'); // 强通道即便分低也胜（channel 语义继承）

    const plan2 = buildConflictPlan(
      [entry('oldHigh', { confidence: 0.9, importance: 0.9 }), entry('newLow', { createdAt: 9999 })],
      [{ pairId: 'newLow|oldHigh', verdict: 'duplicate', mergedProposition: 'm' }],
    );
    const item2 = plan2.items[0];
    if (item2.kind !== 'duplicate_merge') throw new Error('expected');
    expect(item2.templateId).toBe('oldHigh'); // 得分高者胜（不再"先新后分"）
  });

  it('跨 type 不合并（对齐写路径查重口径，M-minor-9）', () => {
    const entries = [entry('a', { type: 'fact' }), entry('b', { type: 'norm' })];
    const plan = buildConflictPlan(entries, [
      { pairId: 'a|b', verdict: 'duplicate', mergedProposition: 'm' },
    ]);
    expect(plan.items).toHaveLength(0);
  });

  it('contradiction：单侧强 → 强侧自动 supersede；双强取新；双弱降权共存', () => {
    const entries = [
      entry('weak'),
      entry('strong', { channel: 'fail_fix' }),
      entry('strongOld', { channel: 'decision', createdAt: 1000 }),
      entry('strongNew', { channel: 'user_directive', createdAt: 2000 }),
      entry('weakA'),
      entry('weakB'),
    ];
    const plan = buildConflictPlan(entries, [
      { pairId: 'strong|weak', verdict: 'contradiction' },
      { pairId: 'strongNew|strongOld', verdict: 'contradiction' },
      { pairId: 'weakA|weakB', verdict: 'contradiction' },
    ]);
    const sup = plan.items.filter(
      (i): i is Extract<typeof i, { kind: 'contradiction_supersede' }> =>
        i.kind === 'contradiction_supersede',
    );
    expect(sup.find((s) => s.winnerId === 'strong')?.supersededId).toBe('weak');
    expect(sup.find((s) => s.winnerId === 'strongNew')?.supersededId).toBe('strongOld');
    expect(
      plan.items.some(
        (i) => i.kind === 'contradiction_coexist' && i.leftId === 'weakA' && i.rightId === 'weakB',
      ),
    ).toBe(true);
  });

  it('duplicate 簇吸收的条目不再进 contradiction 处置（合并优先）', () => {
    const entries = [entry('a'), entry('b'), entry('c')];
    const plan = buildConflictPlan(entries, [
      { pairId: 'a|b', verdict: 'duplicate', mergedProposition: 'm' },
      { pairId: 'b|c', verdict: 'contradiction' },
    ]);
    expect(plan.items).toHaveLength(1);
    expect(plan.items[0].kind).toBe('duplicate_merge');
  });

  it('畸形 pairId 不静默错配（严格两段解析）', () => {
    const entries = [entry('a'), entry('b')];
    const plan = buildConflictPlan(entries, [
      { pairId: 'a|b|a', verdict: 'duplicate', mergedProposition: 'm' },
    ]);
    expect(plan.items).toHaveLength(0);
  });
});

describe('OP-2 处置执行', () => {
  it('dryRun 零写入（报告计划但库不动）', async () => {
    const store = new InMemoryMemoryStore();
    await store.store(entry('a') as never);
    await store.store(entry('b') as never);
    const entries = await store.listForGovern();
    const plan = buildConflictPlan(entries, [
      { pairId: `${entries[0].id}|${entries[1].id}`, verdict: 'duplicate', mergedProposition: 'm' },
    ]);
    const applied = await applyConflictPlan(store, plan, true);
    expect(applied.merged).toBe(1);
    const after = await store.listForGovern();
    expect(after).toHaveLength(2);
    expect(after.every((e) => !e.deleted)).toBe(true);
  });

  it('duplicate_merge：新建 canonical 承接规范命题、整簇 supersede、审计链 winnerId 完整', async () => {
    const store = new InMemoryMemoryStore();
    await store.store({ ...entry('w'), content: 'winner 原文', anchors: ['anchor-w'] } as never);
    await store.store({ ...entry('l1'), content: 'loser1 原文', anchors: ['anchor-l1'] } as never);
    await store.store({ ...entry('l2'), content: 'loser2 原文' } as never);
    const entries = await store.listForGovern();
    const byContent = new Map(entries.map((e) => [e.content, e.id]));
    const plan = buildConflictPlan(entries, [
      {
        pairId: [byContent.get('winner 原文'), byContent.get('loser1 原文')].sort().join('|'),
        verdict: 'duplicate',
        mergedProposition: '规范命题',
      },
      {
        pairId: [byContent.get('loser1 原文'), byContent.get('loser2 原文')].sort().join('|'),
        verdict: 'duplicate',
      },
    ]);
    const applied = await applyConflictPlan(store, plan, false);

    const item = plan.items[0];
    if (item.kind !== 'duplicate_merge') throw new Error('expected duplicate_merge');
    // canonical 是新条目：规范命题 + source 标记 + 全簇 anchors 并集；存量正文留在软删行
    const all = await store.listForGovern({ includeDeleted: true });
    const canonical = all.find((e) => e.content === '规范命题');
    expect(canonical).toBeDefined();
    expect(canonical?.source).toBe('govern:semantic_sweep');
    expect([...(canonical?.anchors ?? [])].sort()).toEqual(['anchor-l1', 'anchor-w']);
    for (const id of item.supersededIds) {
      const loser = all.find((e) => e.id === id);
      expect(loser?.deleted).toBe(true);
      expect(loser?.deletedReason).toBe('superseded');
      // 审计链：败者 → canonical
      expect((loser?.deletedMeta as { winnerId?: string } | undefined)?.winnerId).toBe(canonical?.id);
    }
    expect(applied.superseded).toBe(3);
  });

  it('contradiction_coexist：双向标注 + 首次降权；重复执行幂等（M2）', async () => {
    const store = new InMemoryMemoryStore();
    await store.store({ ...entry('x'), confidence: 0.5 } as never);
    await store.store({ ...entry('y'), confidence: 0.5 } as never);
    const entries = await store.listForGovern();
    const [a, b] = entries;
    const plan = {
      items: [{ kind: 'contradiction_coexist' as const, leftId: a.id, rightId: b.id }],
      okPairs: 0,
    };
    await applyConflictPlan(store, plan, false);
    await applyConflictPlan(store, plan, false); // 第二轮：已互标 → 不二次降权
    const x = await store.get(a.id);
    const y = await store.get(b.id);
    expect(x?.conflictWith).toEqual([b.id]);
    expect(y?.conflictWith).toEqual([a.id]);
    expect(x?.confidence).toBeCloseTo(0.5 * CONFLICT_DERATE_FACTOR); // 只降一次
    expect(y?.confidence).toBeCloseTo(0.5 * CONFLICT_DERATE_FACTOR);
  });

  it('sweepStaleConflictMarks：对端消亡的标注惰性清除', async () => {
    const store = new InMemoryMemoryStore();
    const keepId = await store.store(entry('keep') as never);
    const aliveId = await store.store(entry('alive') as never);
    await store.update(keepId, { conflictWith: ['ghost', aliveId] });
    await store.update(aliveId, { conflictWith: [keepId] });
    const cleared = await sweepStaleConflictMarks(store, false);
    expect(cleared).toBe(1);
    const kept = await store.get(keepId);
    expect(kept?.conflictWith).toEqual([aliveId]);
  });

  it('buildConflictDossiers：对档案含命题/通道/锚点，不喂 evidence 全文', () => {
    const entries = [
      entry('p', { anchors: ['anchor-x'], evidence: '内部证据原文不应出现' }),
      entry('q'),
    ];
    const dossiers = buildConflictDossiers(
      [{ pairId: 'p|q', leftId: 'p', rightId: 'q', similarity: 0.9 }],
      new Map(entries.map((e) => [e.id, e])),
    );
    expect(dossiers).toHaveLength(1);
    const text = JSON.stringify(dossiers);
    expect(text).toContain('anchor-x');
    expect(text).not.toContain('内部证据原文不应出现');
  });
});
