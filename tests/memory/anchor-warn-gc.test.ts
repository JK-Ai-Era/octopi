/**
 * OP-9 治理卫生 — anchor:missing GC + warn 水位抬出生门槛
 *
 * 验收锚点：
 * - anchor:missing GC：支撑命题全部悬空（memory 行消亡）→ 节点清理（不看连接态）；
 *   软删命题可 undelete、留审计链，算存活支撑（supersede 级联不误杀概念）
 * - 部分悬空 → memory_ids 清洗只留有效引用（MDL 计票/晋升不虚增支撑）
 * - warn 档：容量三态 warn 收紧出生准入（MDL 门槛 2→3 票）；skipMdl 路径不受影响
 */

import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { AgentDatabase } from '../../packages/engine/src/harness/memory/sqlite/agent-db.js';
import { SqliteConceptGraph } from '../../packages/engine/src/harness/memory/sqlite/cognition-store.js';
import { SqliteMemoryStore } from '../../packages/engine/src/harness/memory/sqlite/memory-store.js';
import { evaluateConceptGate } from '../../packages/engine/src/harness/memory/cognition-gates.js';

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

describe('OP-9 anchor:missing GC（支撑悬空判据）', () => {
  let db: AgentDatabase;
  beforeEach(async () => {
    db = await AgentDatabase.create({ dbPath: ':memory:' });
  });
  afterEach(() => {
    db?.close();
  });

  it('支撑全部悬空 → 节点 GC；部分悬空 → 清洗只留有效引用；软删支撑算存活', async () => {
    const memories = new SqliteMemoryStore(db);
    const realId = await memories.store(memoryInput('真实支撑'));
    const softId = await memories.store(memoryInput('软删支撑'));
    await memories.softDelete(softId, { by: 'test', reason: 'superseded' });

    const graph = new SqliteConceptGraph(db);
    // supportCount 独立计票（≥2 过 MDL），memoryIds 才是支撑引用
    await graph.admitConcept({
      name: '幽灵概念',
      kind: 'construct',
      supportCount: 2,
      memoryIds: ['ghost-1', 'ghost-2'],
    });
    await graph.admitConcept({
      name: '混合概念',
      kind: 'construct',
      supportCount: 2,
      memoryIds: [realId, 'ghost-3'],
    });
    await graph.admitConcept({
      name: '软删支撑概念',
      kind: 'construct',
      supportCount: 2,
      memoryIds: [softId],
    });

    const decay = await graph.applyDecay();
    expect(decay.anchorMissingGc).toBe(1);
    expect(decay.danglingSupportsTrimmed).toBe(1);

    const nodes = await graph.getFullGraph();
    const byName = new Map(nodes.nodes.map((n) => [n.name, n]));
    expect(byName.has('幽灵概念')).toBe(false);
    expect(byName.get('混合概念')?.memoryIds).toEqual([realId]);
    expect(byName.has('软删支撑概念')).toBe(true);
  });
});

describe('OP-9 warn 档抬出生门槛', () => {
  it('evaluateConceptGate：capacityWarn 时 MDL 门槛 2→3；skipMdl 不受影响', () => {
    expect(
      evaluateConceptGate({ name: '概念甲', kind: 'construct', supportCount: 2 }),
    ).toMatchObject({ ok: true });
    expect(
      evaluateConceptGate(
        { name: '概念甲', kind: 'construct', supportCount: 2 },
        { capacityWarn: true },
      ),
    ).toMatchObject({ ok: false, reason: 'mdl_insufficient' });
    expect(
      evaluateConceptGate(
        { name: '概念甲', kind: 'construct', supportCount: 3 },
        { capacityWarn: true },
      ),
    ).toMatchObject({ ok: true });
    // 同名合并/定义直生走 skipMdl，warn 档不拦（合并不新增节点）
    expect(
      evaluateConceptGate(
        { name: '概念甲', kind: 'construct', supportCount: 1 },
        { capacityWarn: true, skipMdl: true },
      ),
    ).toMatchObject({ ok: true });
  });

  it('sqlite 端到端：warnNodes 阈值触发收紧（2 票入候选区不转正、3 票出生、同名合并不受影响）', async () => {
    const db = await AgentDatabase.create({ dbPath: ':memory:' });
    try {
      const graph = new SqliteConceptGraph(db, { warnNodes: 1 });
      // 占位概念把节点数抬到 warn 线（warnNodes=1 → ≥1 节点即 warn 档）
      const seed = await graph.admitConcept({
        name: '占位概念',
        kind: 'construct',
        supportCount: 3,
        memoryIds: ['m-seed-1', 'm-seed-2', 'm-seed-3'],
      });
      expect(seed).toMatchObject({ action: 'created' });

      // 2 票在 warn 档下不直接出生：进出生候选区攒票（转正门槛同步抬到 3）
      const two = await graph.admitConcept({
        name: '两票概念',
        kind: 'construct',
        supportCount: 2,
        memoryIds: ['m-a', 'm-b'],
      });
      expect(two).toMatchObject({ action: 'candidate_parked' });

      // 3 票过抬高后的门槛
      const three = await graph.admitConcept({
        name: '三票概念',
        kind: 'construct',
        supportCount: 3,
        memoryIds: ['m-c', 'm-d', 'm-e'],
      });
      expect(three).toMatchObject({ action: 'created' });

      // 同名已出生合并走 skipMdl，warn 档不拦
      const merge = await graph.admitConcept({
        name: '三票概念',
        kind: 'construct',
        supportCount: 1,
        memoryIds: ['m-f'],
      });
      expect(merge.action).not.toBe('rejected');
    } finally {
      db.close();
    }
  });

  it('warn 档转正分支（M9）：两次 2 票候选并集 3 票才从出生候选区转正；不足 3 票不转正', async () => {
    const db = await AgentDatabase.create({ dbPath: ':memory:' });
    try {
      const graph = new SqliteConceptGraph(db, { warnNodes: 1 });
      await graph.admitConcept({
        name: '占位概念',
        kind: 'construct',
        supportCount: 3,
        memoryIds: ['m-seed-1', 'm-seed-2', 'm-seed-3'],
      });
      // 第一次 2 票：gate（mdlMin=3）拒 → 候选区 parked（转正门槛也是 3）
      const first = await graph.admitConcept({
        name: '攒票概念',
        kind: 'construct',
        supportCount: 2,
        memoryIds: ['m-x', 'm-y'],
      });
      expect(first).toMatchObject({ action: 'candidate_parked' });
      // 第二次仍 2 票但并集 3 票 → 命中转正分支（promoteMinVotes=3，mdlMinFor 同源）
      const second = await graph.admitConcept({
        name: '攒票概念',
        kind: 'construct',
        supportCount: 2,
        memoryIds: ['m-x', 'm-z'],
      });
      expect(second).toMatchObject({ action: 'created' });
      const nodes = await graph.getFullGraph();
      const born = nodes.nodes.find((n) => n.name === '攒票概念');
      expect(born?.memoryIds.sort()).toEqual(['m-x', 'm-y', 'm-z']);

      // 对照：并集不足 3 票不转正，继续 parked
      const third = await graph.admitConcept({
        name: '未满概念',
        kind: 'construct',
        supportCount: 2,
        memoryIds: ['m-p', 'm-q'],
      });
      expect(third).toMatchObject({ action: 'candidate_parked' });
      const fourth = await graph.admitConcept({
        name: '未满概念',
        kind: 'construct',
        supportCount: 1,
        memoryIds: ['m-p'],
      });
      expect(fourth).toMatchObject({ action: 'candidate_parked' });
    } finally {
      db.close();
    }
  });
});
