/**
 * 召回地板校准（OP-RECALL-1 P2）— 无关题库最佳分位数为地板
 *
 * 场景对齐 dev.to 实证：bge 类弱几何模型上无关文本最佳余弦 0.38–0.48，
 * 固定 0.35 地板拦不住；校准地板必须把这类噪声挡在自动注入之外。
 */

import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import { AgentDatabase } from '@octopi-agent/engine/harness/memory/sqlite/agent-db.js';
import { SqliteMemoryStore } from '@octopi-agent/engine/harness/memory/sqlite/memory-store.js';
import type { EmbeddingProvider } from '@octopi-agent/engine/harness/memory/sqlite/embedding.js';
import {
  CALIBRATED_FLOOR_MAX,
  CALIBRATED_FLOOR_MIN,
  MIN_CALIBRATION_SAMPLES,
  computeFloorFromScores,
  isCalibrationStale,
  quantile,
  resolveMinSimilarity,
  resolveQuerySet,
  type RecallFloorCalibration,
} from '@octopi-agent/engine/harness/memory/recall-calibration.js';

/** 无关文本的 bge 类噪声带余弦：[0.36, 0.48]，由文本确定性决定（离 0.35 有余量） */
function probeCos(text: string): number {
  let sum = 0;
  for (let i = 0; i < text.length; i++) sum += text.charCodeAt(i);
  return 0.36 + (sum % 13) / 100;
}

/** 在候选生成器里确定性选出阈值两侧的探针（不依赖随机性） */
function pickProbes(threshold: number): { low: string[]; high: string[] } {
  const low: string[] = [];
  const high: string[] = [];
  for (let i = 0; i < 500 && (low.length < 2 || high.length < 2); i++) {
    const p = `probe-${i}-谁赢了`;
    (probeCos(p) < threshold ? low : high).push(p);
  }
  return { low, high };
}

/**
 * bge 类弱几何 mock：语料主题（附子）→ e0；其余文本 → 与 e0 成 probeCos 夹角。
 * 无关查询对语料的最佳分 = 该文本自身的 probeCos（语料同向）。
 * `failBatch`：embedBatch 抛错（批量通道故障）。
 */
function createBgeLikeEmbedding(
  dimensions = 8,
  options?: { failBatch?: boolean },
): EmbeddingProvider & { embedCalls: number } {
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
  const provider = {
    name: 'bge-like-mock',
    dimensions,
    embedCalls: 0,
    embed: async (text: string) => {
      provider.embedCalls++;
      return embed(text);
    },
    embedBatch: async (texts: string[]) => {
      if (options?.failBatch) throw new Error('batch down');
      provider.embedCalls += texts.length;
      return texts.map(embed);
    },
  };
  return provider;
}

function baseEntry(content: string) {
  return {
    type: 'fact' as const,
    content,
    source: 's',
    confidence: 0.9,
    importance: 0.9,
    tags: [],
    status: 'active' as const,
    channel: 'model_inference' as const,
  };
}

describe('recall-calibration 纯逻辑', () => {
  it('quantile 取 nearest-rank', () => {
    const s = [1, 2, 3, 4, 5, 6, 7, 8, 9, 10];
    expect(quantile(s, 0.5)).toBe(5);
    expect(quantile(s, 0.95)).toBe(10);
    expect(quantile(s, 0)).toBe(1);
    expect(quantile(s, 1)).toBe(10);
    expect(quantile([], 0.95)).toBe(0);
  });

  it('computeFloorFromScores：样本不足不作数；夹逼区间', () => {
    expect(computeFloorFromScores(new Array(29).fill(0.4))).toBeNull();
    const flat = computeFloorFromScores(new Array(40).fill(0.4))!;
    expect(flat.floor).toBeCloseTo(0.4);
    const hot = computeFloorFromScores(new Array(40).fill(0.99))!;
    expect(hot.floor).toBe(CALIBRATED_FLOOR_MAX);
    const cold = computeFloorFromScores(new Array(40).fill(0.01))!;
    expect(cold.floor).toBe(CALIBRATED_FLOOR_MIN);
    expect(cold.sampleCount).toBe(40);
  });

  it('isCalibrationStale：五种触发原因 + 新鲜不重算', () => {
    const record: RecallFloorCalibration = {
      signature: 'sig',
      querySetVersion: 'v',
      corpusSize: 100,
      quantile: 0.95,
      floor: 0.4,
      p99: 0.48,
      mean: 0.4,
      sampleCount: 50,
      computedAt: 1_000_000,
    };
    const ctx = {
      signature: 'sig',
      querySetVersion: 'v',
      quantile: 0.95,
      corpusSize: 110,
      now: 1_000_000 + 86_400_000,
      maxAgeDays: 14,
      sizeChangeRatio: 1.5,
    };
    expect(isCalibrationStale(null, ctx)).toEqual({ stale: true, reason: 'missing' });
    expect(isCalibrationStale(record, { ...ctx, signature: 'sig2' }).reason).toBe('signature');
    expect(isCalibrationStale(record, { ...ctx, querySetVersion: 'v2' }).reason).toBe('query_set');
    expect(isCalibrationStale(record, { ...ctx, quantile: 0.99 }).reason).toBe('quantile');
    expect(isCalibrationStale(record, { ...ctx, corpusSize: 150 }).reason).toBe('size');
    expect(isCalibrationStale(record, { ...ctx, corpusSize: 60 }).reason).toBe('size'); // 双向
    expect(isCalibrationStale(record, { ...ctx, now: 1_000_000 + 14 * 86_400_000 }).reason).toBe('age');
    expect(isCalibrationStale(record, ctx)).toEqual({ stale: false });
  });

  it('resolveMinSimilarity：显式 query > 显式配置 > 校准 > fallback', () => {
    expect(resolveMinSimilarity(0.9, 0.5, 0.4, 0.35)).toBe(0.9);
    expect(resolveMinSimilarity(undefined, 0.5, 0.4, 0.35)).toBe(0.5);
    expect(resolveMinSimilarity(undefined, undefined, 0.4, 0.35)).toBe(0.4);
    expect(resolveMinSimilarity(undefined, undefined, undefined, 0.35)).toBe(0.35);
  });

  it('resolveQuerySet：内置版本稳定；自定义列表随内容变版本', () => {
    expect(resolveQuerySet('bundled').version).toBe(resolveQuerySet(undefined).version);
    const a = resolveQuerySet(['q1', 'q2']);
    expect(resolveQuerySet(['q1', 'q2']).version).toBe(a.version);
    expect(resolveQuerySet(['q1', 'q3']).version).not.toBe(a.version);
  });
});

describe('SqliteMemoryStore 召回地板校准', () => {
  let db: AgentDatabase;

  beforeEach(async () => {
    db = await AgentDatabase.create({ dbPath: ':memory:' });
  });

  afterEach(() => {
    db.close();
  });

  async function seedCorpus(store: SqliteMemoryStore, n = 25): Promise<string[]> {
    const ids: string[] = [];
    for (let i = 0; i < n; i++) {
      ids.push(await store.store(baseEntry(`附子语料记录${i}`)));
    }
    return ids;
  }

  it('校准地板拦住 0.35 拦不住的噪声带；主题召回不受影响', async () => {
    const provider = createBgeLikeEmbedding();
    const store = new SqliteMemoryStore(db, {
      embeddingProvider: provider,
      vectorEngine: 'js',
      autoCalibration: false,
    });
    await seedCorpus(store);

    const record = await store.computeRecallFloor();
    expect(record).not.toBeNull();
    // 无关题库对同向语料的最佳分 ∈ [0.35,0.48]，P95 落在带内且高于 0.35
    expect(record!.floor).toBeGreaterThan(0.35);
    expect(record!.floor).toBeLessThanOrEqual(0.5);
    expect(store.calibratedRecallFloor).toBeCloseTo(record!.floor);

    // 探针查询：噪声带地板下侧必须空（0.35 会放行同一查询），上侧照常放行
    const explicit = new SqliteMemoryStore(db, {
      embeddingProvider: createBgeLikeEmbedding(),
      vectorEngine: 'js',
      minSimilarity: 0.35,
      autoCalibration: false,
    });
    const { low, high } = pickProbes(record!.floor);
    expect(low.length).toBeGreaterThan(0);
    expect(high.length).toBeGreaterThan(0);
    for (const probe of low) {
      expect(await store.retrieve({ text: probe, updateAccess: false })).toEqual([]);
      // 对照：显式 0.35 地板放行同一查询（噪声注入面 = dev.to 实证场景）
      expect((await explicit.retrieve({ text: probe, updateAccess: false })).length).toBeGreaterThan(0);
    }
    for (const probe of high) {
      expect((await store.retrieve({ text: probe, updateAccess: false })).length).toBeGreaterThan(0);
    }

    // 主题召回照常（余弦 1.0 远超地板）
    const related = await store.retrieve({ text: '附子怎么处理', updateAccess: false });
    expect(related.length).toBeGreaterThan(0);
  });

  it('题库嵌入按签名缓存：重算零新增嵌入调用', async () => {
    const provider = createBgeLikeEmbedding();
    const store = new SqliteMemoryStore(db, {
      embeddingProvider: provider,
      vectorEngine: 'js',
      autoCalibration: false,
    });
    await seedCorpus(store);
    await store.computeRecallFloor();
    const afterFirst = provider.embedCalls;
    expect(afterFirst).toBeGreaterThanOrEqual(25 + MIN_CALIBRATION_SAMPLES);

    await store.computeRecallFloor(); // 语料未变也允许显式重算
    expect(provider.embedCalls).toBe(afterFirst); // 题库缓存命中，零新增
  });

  it('陈旧判定接入真实记录：1.5× 语料增长触发 size', async () => {
    const store = new SqliteMemoryStore(db, {
      embeddingProvider: createBgeLikeEmbedding(),
      vectorEngine: 'js',
      autoCalibration: false,
    });
    await seedCorpus(store, 25);
    expect(store.calibrationStaleStatus()).toEqual({ stale: true, reason: 'missing' });
    await store.computeRecallFloor();
    expect(store.calibrationStaleStatus().stale).toBe(false);
    await seedCorpus(store, 15); // 25 → 40，≥ 1.5×
    expect(store.calibrationStaleStatus()).toEqual({ stale: true, reason: 'size' });
  });

  it('校准记录按签名持久化：新 store 实例直接载入', async () => {
    const store = new SqliteMemoryStore(db, {
      embeddingProvider: createBgeLikeEmbedding(),
      vectorEngine: 'js',
      autoCalibration: false,
    });
    await seedCorpus(store);
    const record = await store.computeRecallFloor();

    const reopened = new SqliteMemoryStore(db, {
      embeddingProvider: createBgeLikeEmbedding(),
      vectorEngine: 'js',
      autoCalibration: false,
    });
    expect(reopened.calibratedRecallFloor).toBeCloseTo(record!.floor);
  });

  it('显式 minSimilarity 压过校准；query 级再压过配置', async () => {
    const store = new SqliteMemoryStore(db, {
      embeddingProvider: createBgeLikeEmbedding(),
      vectorEngine: 'js',
      minSimilarity: 0.35,
      autoCalibration: false,
    });
    await seedCorpus(store);
    const record = await store.computeRecallFloor();
    expect(record!.floor).toBeGreaterThan(0.35);

    // 显式配置 0.35 逐字生效：带内噪声照旧放行（含配错的自由）
    const probe = '谁赢了欧洲杯呀';
    const forced = await store.retrieve({ text: probe, updateAccess: false });
    expect(forced.length).toBeGreaterThan(0);

    // query 级 0.99 压过一切：噪声与主题弱命中都拒
    const strict = await store.retrieve({ text: probe, minSimilarity: 0.99, updateAccess: false });
    expect(strict).toEqual([]);
    const topical = await store.retrieve({ text: '附子怎么处理', minSimilarity: 0.99, updateAccess: false });
    expect(topical.length).toBeGreaterThan(0);
  });

  it('语料不足/关闭校准时不写记录', async () => {
    const small = new SqliteMemoryStore(db, {
      embeddingProvider: createBgeLikeEmbedding(),
      vectorEngine: 'js',
      autoCalibration: false,
    });
    await seedCorpus(small, 5);
    expect(await small.computeRecallFloor()).toBeNull();
    expect(small.calibratedRecallFloor).toBeNull();

    const off = new SqliteMemoryStore(db, {
      embeddingProvider: createBgeLikeEmbedding(),
      vectorEngine: 'js',
      autoCalibration: false,
      calibration: { enabled: false },
    });
    await seedCorpus(off, 30);
    expect(await off.computeRecallFloor()).toBeNull();
    expect(off.calibrationStaleStatus()).toEqual({ stale: false });
  });

  it('签名隔离：换签名不复用旧记录/旧缓存', async () => {
    const store = new SqliteMemoryStore(db, {
      embeddingProvider: createBgeLikeEmbedding(),
      vectorEngine: 'js',
      embeddingSignature: 'sig-a',
      autoCalibration: false,
    });
    await seedCorpus(store);
    const record = await store.computeRecallFloor();
    expect(record!.signature).toBe('sig-a');

    const other = new SqliteMemoryStore(db, {
      embeddingProvider: createBgeLikeEmbedding(),
      vectorEngine: 'js',
      embeddingSignature: 'sig-b',
      autoCalibration: false,
    });
    expect(other.calibratedRecallFloor).toBeNull();
    // 记录按 (签名, 题库版本) 主键查：换签名 = 查无记录（missing），效果等价于
    // signature 触发——旧地板/旧缓存都不会被带进新签名域
    expect(other.calibrationStaleStatus()).toEqual({ stale: true, reason: 'missing' });
  });

  it('改 quantile 触发重算（配置不得被静默忽略）', async () => {
    const store = new SqliteMemoryStore(db, {
      embeddingProvider: createBgeLikeEmbedding(),
      vectorEngine: 'js',
      autoCalibration: false,
      calibration: { quantile: 0.95 },
    });
    await seedCorpus(store);
    await store.computeRecallFloor();
    expect(store.calibrationStaleStatus().stale).toBe(false);

    const stricter = new SqliteMemoryStore(db, {
      embeddingProvider: createBgeLikeEmbedding(),
      vectorEngine: 'js',
      autoCalibration: false,
      calibration: { quantile: 0.99 },
    });
    expect(stricter.calibrationStaleStatus()).toEqual({ stale: true, reason: 'quantile' });
  });

  it('minSimilarity=0 逐字生效（显式浏览不被校准地板拦截）', async () => {
    const store = new SqliteMemoryStore(db, {
      embeddingProvider: createBgeLikeEmbedding(),
      vectorEngine: 'js',
      autoCalibration: false,
    });
    await seedCorpus(store);
    const record = await store.computeRecallFloor();
    const probe = pickProbes(record!.floor).low[0];
    expect(await store.retrieve({ text: probe, updateAccess: false })).toEqual([]);
    expect(
      (await store.retrieve({ text: probe, minSimilarity: 0, updateAccess: false })).length,
    ).toBeGreaterThan(0);
  });

  it('in-flight 合并：并发 compute 只嵌一次题库', async () => {
    const provider = createBgeLikeEmbedding();
    const store = new SqliteMemoryStore(db, {
      embeddingProvider: provider,
      vectorEngine: 'js',
      autoCalibration: false,
    });
    await seedCorpus(store);
    const before = provider.embedCalls;
    const [r1, r2] = await Promise.all([
      store.computeRecallFloor(),
      store.computeRecallFloor(),
    ]);
    expect(r1).toBe(r2);
    // 25 条语料已嵌；题库整套只嵌一次
    expect(provider.embedCalls - before).toBe(resolveQuerySet('bundled').queries.length);
  });

  it('embedBatch 硬失败：不写假记录，退避后才重试', async () => {
    const provider = createBgeLikeEmbedding(8, { failBatch: true });
    const store = new SqliteMemoryStore(db, {
      embeddingProvider: provider,
      vectorEngine: 'js',
      autoCalibration: false,
    });
    await seedCorpus(store);
    expect(await store.computeRecallFloor()).toBeNull();
    expect(store.calibratedRecallFloor).toBeNull();
  });

  it('坏语料行（维度不符）跳过，不让整次校准失败', async () => {
    const store = new SqliteMemoryStore(db, {
      embeddingProvider: createBgeLikeEmbedding(),
      vectorEngine: 'js',
      autoCalibration: false,
    });
    const ids = await seedCorpus(store);
    db.raw
      .prepare('UPDATE memories SET embedding = ? WHERE id = ?')
      .run('[1,2,3]', ids[0]);
    const record = await store.computeRecallFloor();
    expect(record).not.toBeNull();
    expect(record!.corpusSize).toBe(ids.length - 1);
  });

  it('惰性触发：autoCalibration 开启时检索自动补上校准', async () => {
    const store = new SqliteMemoryStore(db, {
      embeddingProvider: createBgeLikeEmbedding(),
      vectorEngine: 'js',
    });
    await seedCorpus(store);
    expect(store.calibratedRecallFloor).toBeNull();
    await store.retrieve({ text: '附子怎么处理', updateAccess: false });
    for (let i = 0; i < 100 && store.calibratedRecallFloor === null; i++) {
      await new Promise((resolve) => setTimeout(resolve, 10));
    }
    expect(store.calibratedRecallFloor).not.toBeNull();
    // 新鲜后不再陈旧（也覆盖跨实例刷新路径：floor 已同步进内存）
    expect(store.calibrationStaleStatus().stale).toBe(false);
  });
});
