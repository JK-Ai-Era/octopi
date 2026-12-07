/**
 * 注入遥测（OP-RECALL-3 R6）— AgentDatabase 计数/曝光读写 + 两层回调口径 + 接线哨兵
 *
 * 口径（评审修正后）：
 * - wisdom kept_* 按桶记**完整留文**（与 sources/applied 同口径）；exposure 按**上屏**记
 *   （半截也算——R4 轮转按 exposure asc，半截不计会反复上屏）；partial = 半截上屏未留文；
 *   dropped = 未完整留文（含 partial）。
 * - empty = 有 query 但零挑选；空 query 只计 query_empty（wisdom/cognition 同口径）。
 * - cognition 记 assembled/empty/query_empty 与 seeds/seed_hit_nodes/activated_nodes 和。
 */

import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import {
  AgentDatabase,
  SqliteConceptGraph,
  deriveQuerySeeds,
} from '@octopi-agent/engine/harness/memory/index.js';
import {
  WisdomLayer,
  CognitionLayer,
  createDefaultLayers,
} from '@octopi-agent/engine/harness/context/layers.js';
import type { LayerAssembleContext, LayerInjectTelemetry } from '@octopi-agent/engine/harness/context/layer-types.js';
import type { WisdomInjectPick } from '@octopi-agent/engine/harness/memory/types.js';

function mkSink(): {
  bumps: Array<[string, string, number]>;
  exposure: string[][];
  sink: LayerInjectTelemetry;
} {
  const bumps: Array<[string, string, number]> = [];
  const exposure: string[][] = [];
  return {
    bumps,
    exposure,
    sink: {
      bumpInjectStat: (layer, key, n = 1) => {
        bumps.push([layer, key, n]);
      },
      recordInjectExposure: (ids) => {
        exposure.push([...ids]);
      },
    },
  };
}

function bumpMap(bumps: Array<[string, string, number]>): Map<string, number> {
  const m = new Map<string, number>();
  for (const [layer, key, n] of bumps) m.set(`${layer}.${key}`, (m.get(`${layer}.${key}`) ?? 0) + n);
  return m;
}

function mk(id: string, ch: string, bucket: 'core' | 'scenario' | 'trial'): WisdomInjectPick {
  return {
    entry: { id, statement: ch.repeat(50), scenario: { problemTypes: ['测试'] }, effect: {} },
    bucket,
    score: 1,
  } as unknown as WisdomInjectPick;
}

const ctxOf = (over: Partial<LayerAssembleContext>): LayerAssembleContext => ({
  sessionId: 's',
  messages: [],
  query: 'x',
  tokenBudget: 800,
  systemBudget: 500,
  ...over,
});

describe('AgentDatabase 注入遥测读写', () => {
  let db: AgentDatabase;
  beforeEach(async () => {
    db = await AgentDatabase.create({ dbPath: ':memory:' });
  });
  afterEach(() => db.close());

  it('bumpInjectStat 同键累加（非法入参守卫行为：静默忽略，非契约承诺）', () => {
    db.bumpInjectStat('wisdom', 'kept_core', 2);
    db.bumpInjectStat('wisdom', 'kept_core');
    db.bumpInjectStat('cognition', 'empty');
    // 防御性守卫：空 layer/key、非正增量不落库（防脏行）
    db.bumpInjectStat('', 'x');
    db.bumpInjectStat('wisdom', '', 1);
    db.bumpInjectStat('wisdom', 'kept_trial', 0);
    const { rows, writeFailed, readFailed } = db.injectStats();
    expect(writeFailed).toBe(false);
    expect(readFailed).toBe(false);
    expect(rows).toEqual([
      { layer: 'cognition', key: 'empty', count: 1 },
      { layer: 'wisdom', key: 'kept_core', count: 3 },
    ]);
  });

  it('recordInjectExposure 按条目累加；空清单不写', () => {
    db.recordInjectExposure(['w1', 'w2']);
    db.recordInjectExposure(['w1']);
    db.recordInjectExposure([]);
    const { counts, writeFailed, readFailed } = db.wisdomExposureCounts();
    expect(writeFailed).toBe(false);
    expect(readFailed).toBe(false);
    const byId = new Map(counts.map((c) => [c.entryId, c.exposedCount]));
    expect(byId.get('w1')).toBe(2);
    expect(byId.get('w2')).toBe(1);
    expect(counts).toHaveLength(2);
  });
});

describe('WisdomLayer 遥测口径', () => {
  it('kept_* 按桶记完整留文；exposure 按上屏（半截也计）；dropped/partial 分账', async () => {
    const { bumps, exposure, sink } = mkSink();
    const picks = [
      mk('w1', '一', 'core'),
      mk('w2', '二', 'core'),
      mk('w3', '三', 'scenario'),
      mk('w4', '四', 'trial'),
    ];
    const layer = new WisdomLayer({
      select: async () => picks,
      telemetry: sink,
    });

    // 预算充足：全留文，无 partial
    await layer.assemble(ctxOf({}));
    expect(bumpMap(bumps).get('wisdom.kept_core')).toBe(2);
    expect(bumpMap(bumps).get('wisdom.kept_scenario')).toBe(1);
    expect(bumpMap(bumps).get('wisdom.kept_trial')).toBe(1);
    expect(bumpMap(bumps).has('wisdom.dropped')).toBe(false);
    expect(bumpMap(bumps).has('wisdom.partial')).toBe(false);
    expect(exposure).toEqual([['w1', 'w2', 'w3', 'w4']]);

    // 预算截断（三件套几何：tokenBudget 75 → w1 完整、w4 半截上屏、w5 全截）：
    // 完整留文只算 w1；exposure 按**挑选**计全员（M3：全截的 w5 也计——否则
    // 「被截断→计数不涨→永远排头」卡死队列）；partial=1，dropped=2
    const { bumps: b2, exposure: e2, sink: s2 } = mkSink();
    const truncatedLayer = new WisdomLayer({
      select: async () => [mk('w1', '一', 'core'), mk('w4', '四', 'trial'), mk('w5', '五', 'trial')],
      telemetry: s2,
    });
    await truncatedLayer.assemble(ctxOf({ tokenBudget: 75, systemBudget: 50 }));
    expect(bumpMap(b2).get('wisdom.kept_core')).toBe(1);
    expect(bumpMap(b2).has('wisdom.kept_trial')).toBe(false);
    expect(bumpMap(b2).get('wisdom.partial')).toBe(1);
    expect(bumpMap(b2).get('wisdom.dropped')).toBe(2);
    expect(e2).toEqual([['w1', 'w4', 'w5']]);
  });

  it('全截（首条 statement 就放不下）：kept_* 全缺，exposure/partial 记上屏半截', async () => {
    const { bumps, exposure, sink } = mkSink();
    const long: WisdomInjectPick = {
      entry: {
        id: 'w9',
        statement: 'x'.repeat(200),
        scenario: { problemTypes: ['测试'] },
        effect: {},
      },
      bucket: 'core',
      score: 1,
    } as unknown as WisdomInjectPick;
    const layer = new WisdomLayer({ select: async () => [long], telemetry: sink });
    await layer.assemble(ctxOf({ tokenBudget: 75, systemBudget: 50 }));
    const m = bumpMap(bumps);
    expect(m.has('wisdom.kept_core')).toBe(false);
    expect(m.get('wisdom.partial')).toBe(1);
    expect(m.get('wisdom.dropped')).toBe(1);
    expect(exposure).toEqual([['w9']]);
  });

  it('empty 口径与 cognition 对齐：空 query 只计 query_empty，不污染 empty', async () => {
    const { bumps, sink } = mkSink();
    const layer = new WisdomLayer({ select: async () => [], telemetry: sink });
    await layer.assemble(ctxOf({ query: '' })); // 空 query + 零挑选 → 只计 query_empty
    await layer.assemble(ctxOf({ query: '任意' })); // 有 query 零挑选 → empty
    const m = bumpMap(bumps);
    expect(m.get('wisdom.query_empty')).toBe(1);
    expect(m.get('wisdom.empty')).toBe(1);
    expect(m.has('wisdom.kept_core')).toBe(false);
  });

  it('sink 抛错不拖垮装配（守卫）', async () => {
    const bad: LayerInjectTelemetry = {
      bumpInjectStat: () => {
        throw new Error('sink boom');
      },
      recordInjectExposure: () => {
        throw new Error('sink boom');
      },
    };
    const layer = new WisdomLayer({ select: async () => [mk('w1', '一', 'core')], telemetry: bad });
    const out = await layer.assemble(ctxOf({}));
    expect(out).not.toBeNull();
  });
});

describe('CognitionLayer 遥测口径', () => {
  let db: AgentDatabase;
  let graph: SqliteConceptGraph;
  beforeEach(async () => {
    db = await AgentDatabase.create({ dbPath: ':memory:' });
    graph = new SqliteConceptGraph(db);
    for (const name of ['进程模块缓存', '上下文切片锚定']) {
      const r = await graph.admitConcept({ name, kind: 'construct', supportCount: 2 });
      await graph.promote([r.id!], 'active');
    }
  });
  afterEach(() => db.close());

  it('召回成功记 assembled 与 seeds/seed_hit_nodes/activated_nodes 和', async () => {
    const { bumps, sink } = mkSink();
    const layer = new CognitionLayer({ store: graph, telemetry: sink });
    const query = '进程模块缓存是保存在哪里的？';
    await layer.assemble(ctxOf({ query }));
    const m = bumpMap(bumps);
    expect(m.get('cognition.assembled')).toBe(1);
    expect(m.get('cognition.seeds')).toBe(deriveQuerySeeds(query).length);
    expect(m.get('cognition.seed_hit_nodes')).toBeGreaterThanOrEqual(1);
    expect(m.get('cognition.activated_nodes')).toBeGreaterThanOrEqual(1);
    expect(m.has('cognition.empty')).toBe(false);
  });

  it('空召回记 empty；空 query 记 query_empty', async () => {
    const { bumps, sink } = mkSink();
    const layer = new CognitionLayer({ store: graph, telemetry: sink });
    await layer.assemble(ctxOf({ query: 'unrelated english topic alpha beta' }));
    await layer.assemble(ctxOf({ query: '' }));
    const m = bumpMap(bumps);
    expect(m.get('cognition.empty')).toBe(1);
    expect(m.get('cognition.query_empty')).toBe(1);
    expect(m.has('cognition.assembled')).toBe(false);
  });
});

describe('createDefaultLayers 接线哨兵（评审 m6）', () => {
  it('工厂透传 injectTelemetry：装配后 sink 收到两层计数与曝光', async () => {
    const { bumps, exposure, sink } = mkSink();
    const fakeWisdomStore = {
      selectForInjection: async () => [mk('w1', '一', 'core')],
    };
    const fakeGraph = {
      supportsSemanticSeeds: false,
      semanticSeeds: async () => [],
      spreadingActivate: async () => ({
        nodes: [{ id: 'c1', name: '概念甲', kind: 'construct' }],
        edges: [],
        activation: { c1: 1 },
        seeds: ['c1'],
      }),
    };
    const layers = createDefaultLayers({
      wisdomStore: fakeWisdomStore as never,
      cognitionStore: fakeGraph as never,
      injectTelemetry: sink,
    });
    const m = new Map(layers.map((l) => [l.id, l]));
    const w = m.get('wisdom');
    const c = m.get('cognition');
    expect(w).toBeDefined();
    expect(c).toBeDefined();
    await w!.assemble(ctxOf({}));
    await c!.assemble(ctxOf({ query: '概念甲在哪' }));
    const map = bumpMap(bumps);
    expect(map.get('wisdom.kept_core')).toBe(1);
    expect(map.get('cognition.assembled')).toBe(1);
    expect(exposure).toEqual([['w1']]);
  });
});
