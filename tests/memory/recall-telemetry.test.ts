/**
 * 召回遥测 + calibrate 批任务（OP-RECALL-1 P3）— near-miss/旁路/分布桶本地计量
 *
 * 纪律：遥测只落本地 `agent.db`（轮转封顶），永不进 Memory/Cognition；
 * 计量面失败不得影响检索。
 */

import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import { AgentDatabase } from '@octopi-agent/engine/harness/memory/sqlite/agent-db.js';
import { SqliteMemoryStore } from '@octopi-agent/engine/harness/memory/sqlite/memory-store.js';
import type { EmbeddingProvider } from '@octopi-agent/engine/harness/memory/sqlite/embedding.js';
import { handler as calibrateHandler } from '@octopi-agent/engine/subsystems/memory-steward/calibrate/handler.js';

/** 无关文本的 bge 类噪声带余弦：[0.36, 0.48]，由文本确定性决定 */
function probeCos(text: string): number {
  let sum = 0;
  for (let i = 0; i < text.length; i++) sum += text.charCodeAt(i);
  return 0.36 + (sum % 13) / 100;
}

function createBgeLikeEmbedding(dimensions = 8): EmbeddingProvider {
  const embed = (text: string): number[] => {
    const vec = new Array(dimensions).fill(0);
    if (text.includes('附子')) {
      vec[0] = 1;
    } else {
      const c = probeCos(text);
      vec[0] = c;
      vec[dimensions - 1] = Math.sqrt(1 - c * c);
    }
    return vec;
  };
  return {
    name: 'bge-like-mock',
    dimensions,
    embed: async (text: string) => embed(text),
    embedBatch: async (texts: string[]) => texts.map(embed),
  };
}

function baseEntry(content: string, anchors: string[] = []) {
  return {
    type: 'fact' as const,
    content,
    source: 's',
    confidence: 0.9,
    importance: 0.9,
    tags: [],
    status: 'active' as const,
    channel: 'model_inference' as const,
    anchors,
  };
}

/** 找一个 probeCos 落在 [lo, hi) 的探针（确定性生成） */
function pickProbe(lo: number, hi: number): string {
  for (let i = 0; i < 500; i++) {
    const p = `probe-${i}-谁赢了`;
    const c = probeCos(p);
    if (c >= lo && c < hi) return p;
  }
  throw new Error(`no probe in [${lo}, ${hi})`);
}

describe('SqliteMemoryStore 召回遥测', () => {
  let db: AgentDatabase;

  beforeEach(async () => {
    db = await AgentDatabase.create({ dbPath: ':memory:' });
  });

  afterEach(() => {
    db.close();
  });

  function countKind(kind: string): number {
    const row = db.raw
      .prepare('SELECT COUNT(*) AS n FROM recall_telemetry WHERE kind = ?')
      .get(kind) as { n: number };
    return row.n;
  }

  async function seedCorpus(store: SqliteMemoryStore, n = 5): Promise<string[]> {
    const ids: string[] = [];
    for (let i = 0; i < n; i++) ids.push(await store.store(baseEntry(`附子语料记录${i}`)));
    return ids;
  }

  it('near-miss：地板带内落选条目记样本，地板远下不记', async () => {
    const store = new SqliteMemoryStore(db, {
      embeddingProvider: createBgeLikeEmbedding(),
      vectorEngine: 'js',
      minSimilarity: 0.45,
      autoCalibration: false,
    });
    await seedCorpus(store);

    // 探针余弦 0.42 ∈ [0.45−0.05, 0.45) → near-miss 带
    const inBand = pickProbe(0.42, 0.43);
    await store.retrieve({ text: inBand, updateAccess: false });
    expect(countKind('near_miss')).toBeGreaterThan(0);
    expect(countKind('near_miss')).toBeLessThanOrEqual(5); // 单检索上限

    const row = db.raw
      .prepare('SELECT query_text, similarity, floor FROM recall_telemetry WHERE kind = ? LIMIT 1')
      .get('near_miss') as { query_text: string; similarity: number; floor: number };
    expect(row.query_text).toBe(inBand);
    expect(row.similarity).toBeGreaterThanOrEqual(0.4);
    expect(row.similarity).toBeLessThan(0.45);
    expect(row.floor).toBe(0.45);

    // 远低于带宽（0.36 < 0.45−0.05）不记
    const store2 = new SqliteMemoryStore(db, {
      embeddingProvider: createBgeLikeEmbedding(),
      vectorEngine: 'js',
      minSimilarity: 0.6,
      nearMissDelta: 0.05,
      autoCalibration: false,
    });
    const before = countKind('near_miss');
    await store2.retrieve({ text: pickProbe(0.36, 0.37), updateAccess: false });
    expect(countKind('near_miss')).toBe(before);
  });

  it('floor_pass：top-1 余弦进分布桶（按签名分域，等宽十分箱取下沿）', async () => {
    const store = new SqliteMemoryStore(db, {
      embeddingProvider: createBgeLikeEmbedding(),
      vectorEngine: 'js',
      autoCalibration: false,
    });
    await seedCorpus(store);
    await store.retrieve({ text: '附子怎么处理', updateAccess: false });
    const stats = store.recallTelemetryStats();
    expect(stats.floorPassBuckets).toEqual([{ signature: '', bucket: '1.0', count: 1 }]);
  });

  it('过地板的锚点命中只吃排序加成，不写 anchor_bypass 行', async () => {
    const store = new SqliteMemoryStore(db, {
      embeddingProvider: createBgeLikeEmbedding(),
      vectorEngine: 'js',
      autoCalibration: false,
    });
    await store.store(baseEntry('附子炖肉做法记录', ['EPIPE']));
    const res = await store.retrieve({ text: '附子 EPIPE', updateAccess: false });
    expect(res).toHaveLength(1); // boost 命中（过地板），非旁路
    expect(countKind('anchor_bypass')).toBe(0);
  });

  it('anchor_bypass 触发记样本', async () => {
    const store = new SqliteMemoryStore(db, {
      embeddingProvider: createBgeLikeEmbedding(),
      vectorEngine: 'js',
      minSimilarity: 0.49, // 压在噪声带（≤0.48）之上：锚点旁路是唯一准入路径
      autoCalibration: false,
    });
    await store.store(baseEntry('附子炖肉做法记录', ['EPIPE']));
    const res = await store.retrieve({ text: '修复EPIPE错误', updateAccess: false });
    expect(res).toHaveLength(1);
    expect(countKind('anchor_bypass')).toBe(1);
    const row = db.raw
      .prepare('SELECT entry_id FROM recall_telemetry WHERE kind = ? LIMIT 1')
      .get('anchor_bypass') as { entry_id: string };
    expect(row.entry_id).toBeTruthy();
  });

  it('样本表按类轮转封顶 1000', async () => {
    const store = new SqliteMemoryStore(db, {
      embeddingProvider: createBgeLikeEmbedding(),
      vectorEngine: 'js',
      minSimilarity: 0.45,
      autoCalibration: false,
    });
    await seedCorpus(store);
    const inBand = pickProbe(0.42, 0.43);
    for (let i = 0; i < 210; i++) {
      await store.retrieve({ text: inBand, updateAccess: false });
    }
    expect(countKind('near_miss')).toBe(1000);
  });

  it('nearMissDelta=0 关采样；遥测汇总只读', async () => {
    const store = new SqliteMemoryStore(db, {
      embeddingProvider: createBgeLikeEmbedding(),
      vectorEngine: 'js',
      minSimilarity: 0.45,
      nearMissDelta: 0,
      autoCalibration: false,
    });
    await seedCorpus(store);
    await store.retrieve({ text: pickProbe(0.42, 0.43), updateAccess: false });
    expect(countKind('near_miss')).toBe(0);

    const stats = store.recallTelemetryStats({ sinceMs: Date.now() - 60_000 });
    expect(stats.nearMiss).toBe(0);
    expect(stats.anchorBypass).toBe(0);
    expect(Array.isArray(stats.floorPassBuckets)).toBe(true);
  });

  it('floor=0 显式浏览不采 near-miss（负余弦带无意义）', async () => {
    const store = new SqliteMemoryStore(db, {
      embeddingProvider: createBgeLikeEmbedding(),
      vectorEngine: 'js',
      autoCalibration: false,
    });
    await seedCorpus(store);
    // floor=0 时一切条目过地板 → 本无 near-miss；重点是负分也不得入桶带
    await store.retrieve({ text: pickProbe(0.36, 0.37), minSimilarity: 0, updateAccess: false });
    expect(countKind('near_miss')).toBe(0);
  });

  it('vec 路径遥测恰好一次（M1 兜底流程不双记）', async () => {
    const vdb = await AgentDatabase.create({
      dbPath: ':memory:',
      sqliteVec: true,
      vectorDimensions: 8,
    });
    if (!vdb.sqliteVecEnabled) {
      // 环境未装 sqlite-vec：跳过（optionalDependency，与既有 vec 测试同口径）
      vdb.close();
      return;
    }
    const vstore = new SqliteMemoryStore(vdb, {
      embeddingProvider: createBgeLikeEmbedding(),
      vectorEngine: 'auto',
      minSimilarity: 0.45,
      autoCalibration: false,
    });
    for (let i = 0; i < 5; i++) {
      await vstore.store(baseEntry(`附子语料记录${i}`));
    }
    const countV = (kind: string): number => {
      const row = vdb.raw
        .prepare('SELECT COUNT(*) AS n FROM recall_telemetry WHERE kind = ?')
        .get(kind) as { n: number };
      return row.n;
    };

    // 带宽内查询：vec 全在地板下 → 早返回交 hybrid，near-miss 只记一份（5 条恰一次）
    await vstore.retrieve({ text: pickProbe(0.42, 0.43), updateAccess: false });
    expect(countV('near_miss')).toBe(5);

    // 过地板查询：floor_pass 桶只 +1（vec 命中后不再进 hybrid）
    await vstore.retrieve({ text: '附子怎么处理', updateAccess: false });
    const buckets = vdb.raw
      .prepare('SELECT count FROM recall_floor_pass_buckets')
      .all() as Array<{ count: number }>;
    expect(buckets.reduce((s, b) => s + b.count, 0)).toBe(1);
    vdb.close();
  });
});

describe('memory.steward.calibrate handler', () => {
  function makeStore(overrides: Partial<Record<string, unknown>> = {}) {
    let computeCalls = 0;
    const fakeStore = {
      computeRecallFloor: async () => {
        computeCalls++;
        return { floor: 0.42, sampleCount: 151, corpusSize: 25, quantile: 0.95 };
      },
      calibrationStaleStatus: (): { stale: boolean; reason?: string } => ({
        stale: true,
        reason: 'size',
      }),
      recallTelemetryStats: () => ({
        nearMiss: 3,
        anchorBypass: 1,
        floorPassBuckets: [{ bucket: '0.4', count: 2 }],
        writeFailed: false,
      }),
      calibratedRecallFloor: 0.42,
      ...overrides,
    };
    return { fakeStore, calls: () => computeCalls };
  }

  it('陈旧时触发重算并汇总遥测（near-miss 率超阈并标注）', async () => {
    const { fakeStore, calls } = makeStore();
    let seenSince = 0;
    fakeStore.recallTelemetryStats = (opts?: { sinceMs?: number }) => {
      seenSince = opts?.sinceMs ?? 0;
      return {
        nearMiss: 3,
        anchorBypass: 1,
        floorPassBuckets: [{ bucket: '0.4', count: 2 }],
        writeFailed: false,
      };
    };
    const out = await calibrateHandler({} as never, { memoryStore: fakeStore } as never);
    expect(calls()).toBe(1);
    // reportWindowMs 真的作为 sinceMs 下传（≈ now − 7d）
    expect(Date.now() - seenSince).toBeGreaterThanOrEqual(604_800_000 - 5_000);
    const content = (out.act as { messages: Array<{ content: string }> }).messages[0].content;
    expect(content).toContain('stale=true reason=size');
    expect(content).toContain('floor=0.420');
    expect(content).toContain('near_miss=3 anchor_bypass=1');
    // near_miss 率 3/2 = 1.5 ≥ 1.0 → 报「地板可能过高」（v1 只报告不自动降）
    expect(content).toContain('near_miss_ratio=1.50');
    expect(content).toContain('floor_possibly_too_high');
  });

  it('新鲜且率低时不重算；有旧地板报 kept', async () => {
    const { fakeStore, calls } = makeStore({
      calibrationStaleStatus: (): { stale: boolean; reason?: string } => ({ stale: false }),
      recallTelemetryStats: () => ({
        nearMiss: 0,
        anchorBypass: 0,
        floorPassBuckets: [{ bucket: '0.4', count: 5 }],
        writeFailed: false,
      }),
    });
    const fresh = await calibrateHandler({} as never, { memoryStore: fakeStore } as never);
    expect(calls()).toBe(0);
    const content = (fresh.act as { messages: Array<{ content: string }> }).messages[0].content;
    expect(content).toContain('floor=kept');
    expect(content).not.toContain('floor_possibly_too_high');
  });

  it('near-miss 率突增 → 未陈旧也提前重算（规格 §3.3）', async () => {
    const { fakeStore, calls } = makeStore({
      calibrationStaleStatus: (): { stale: boolean; reason?: string } => ({ stale: false }),
      recallTelemetryStats: () => ({
        nearMiss: 4,
        anchorBypass: 0,
        floorPassBuckets: [{ bucket: '0.4', count: 1 }],
        writeFailed: false,
      }),
    });
    const out = await calibrateHandler({} as never, { memoryStore: fakeStore } as never);
    expect(calls()).toBe(1); // 提前重算
    expect(
      (out.act as { messages: Array<{ content: string }> }).messages[0].content,
    ).toContain('floor_possibly_too_high');
  });

  it('闸门计数进报告（OP-RECALL-2 P2\'）；store 无能力时不带闸门段', async () => {
    const { fakeStore } = makeStore({
      calibrationStaleStatus: (): { stale: boolean; reason?: string } => ({ stale: false }),
      recallTelemetryStats: () => ({
        nearMiss: 0,
        anchorBypass: 0,
        floorPassBuckets: [],
        writeFailed: false,
      }),
      recallGateStats: () => ({
        pass: 7,
        drop: 2,
        fallbackPass: 1,
        fallbackDrop: 1,
        readFailed: false,
        writeFailed: false,
      }),
    });
    const out = await calibrateHandler({} as never, { memoryStore: fakeStore } as never);
    const content = (out.act as { messages: Array<{ content: string }> }).messages[0].content;
    expect(content).toContain('gate_pass=7 gate_drop=2 fallback_pass=1 fallback_drop=1');
    expect(content).not.toContain('gate_stats_read_failed');

    const { fakeStore: bare } = makeStore({
      calibrationStaleStatus: (): { stale: boolean; reason?: string } => ({ stale: false }),
      recallTelemetryStats: () => ({
        nearMiss: 0,
        anchorBypass: 0,
        floorPassBuckets: [],
        writeFailed: false,
      }),
    });
    const out2 = await calibrateHandler({} as never, { memoryStore: bare } as never);
    const content2 = (out2.act as { messages: Array<{ content: string }> }).messages[0].content;
    expect(content2).not.toContain('gate_pass');
  });

  it('从未校准过（compute 无产出）报 none 而非 kept', async () => {
    const { fakeStore } = makeStore({
      calibrationStaleStatus: (): { stale: boolean; reason?: string } => ({ stale: false }),
      recallTelemetryStats: () => ({
        nearMiss: 0,
        anchorBypass: 0,
        floorPassBuckets: [],
        writeFailed: false,
      }),
      computeRecallFloor: async () => null,
      calibratedRecallFloor: null,
    });
    const out = await calibrateHandler({} as never, { memoryStore: fakeStore } as never);
    expect(
      (out.act as { messages: Array<{ content: string }> }).messages[0].content,
    ).toContain('floor=none');
  });

  it('无校准能力的 store 静默跳过（三方法 duck-check）', async () => {
    const out = await calibrateHandler({} as never, {
      memoryStore: { computeRecallFloor: async () => null }, // 只有一个方法也算无能力
    } as never);
    expect(
      (out.act as { messages: Array<{ content: string }> }).messages[0].content,
    ).toContain('skipped');
  });

  it('memoryStore 未注入 fail-loud', async () => {
    await expect(calibrateHandler({} as never, {} as never)).rejects.toThrow(
      'memory.steward.calibrate: memoryStore not injected',
    );
  });
});
