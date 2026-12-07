/**
 * 召回主题闸（OP-RECALL-2）— L2 分数地形闸 + L0 契约回归
 *
 * 闸语义：向量命中平坦（top1 − topK < ε）**且**未到强命中水位（top1 < τ）
 * = 查询在本语料无区分力 → 注入丢弃；锚点硬命中豁免；显式检索不开闸。
 * 夹具 = 2026-12-07 生产坏例形状（同域垃圾平坦 0.5–0.7 带）与正例反杀回归
 * （同题多命中平坦 0.9 带不得误杀——平坦 ≠ 无关）。
 */

import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import { AgentDatabase } from '@octopi-agent/engine/harness/memory/sqlite/agent-db.js';
import { SqliteMemoryStore } from '@octopi-agent/engine/harness/memory/sqlite/memory-store.js';
import type { EmbeddingProvider } from '@octopi-agent/engine/harness/memory/sqlite/embedding.js';
import {
  DEFAULT_LANDSCAPE_FLAT_MARGIN,
  DEFAULT_LANDSCAPE_STRONG_HIT,
  shouldDropFlatLandscape,
} from '@octopi-agent/engine/harness/memory/retrieval-rank.js';

/**
 * 形状可控嵌入：文本内 `=x` 标记决定与主轴的余弦 x。
 * query 带 `=1`（落在主轴），条目按需取 0.47 / 0.9 等 → cos(query, entry) = 条目标记值。
 */
function createShapedEmbedding(dimensions = 8): EmbeddingProvider {
  const embed = (text: string): number[] => {
    const vec = new Array(dimensions).fill(0);
    const m = /=(\d(?:\.\d+)?)/.exec(text);
    const c = m ? Math.min(1, Math.max(0, parseFloat(m[1]!))) : 0;
    vec[0] = c;
    vec[1] = Math.sqrt(Math.max(0, 1 - c * c));
    return vec;
  };
  return {
    name: 'shaped-mock',
    dimensions,
    embed: async (t) => embed(t),
    embedBatch: async (ts) => ts.map(embed),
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

describe('shouldDropFlatLandscape 判定', () => {
  it('平坦中分带（生产坏例形状）→ 丢弃', () => {
    expect(shouldDropFlatLandscape([0.5, 0.52, 0.48, 0.51, 0.49])).toBe(true);
    expect(shouldDropFlatLandscape([0.68, 0.66, 0.65, 0.67, 0.64])).toBe(true);
  });

  it('平坦高分带（同题多命中）→ 不丢（平坦 ≠ 无关）', () => {
    expect(shouldDropFlatLandscape([0.9, 0.9, 0.88, 0.89, 0.91])).toBe(false);
  });

  it('突出分布 → 不丢', () => {
    expect(shouldDropFlatLandscape([0.9, 0.45, 0.44, 0.46, 0.43])).toBe(false);
  });

  it('样本不足（<3 个过地板命中）不判平坦', () => {
    expect(shouldDropFlatLandscape([0.47, 0.48])).toBe(false);
    expect(shouldDropFlatLandscape([0.47])).toBe(false);
    expect(shouldDropFlatLandscape([])).toBe(false);
  });

  it('边界行为：margin 恰等不平坦；强命中水位恰等不丢', () => {
    // 二进制精确值（0.25/0.375/0.5）避免浮点尾差误触边界
    expect(shouldDropFlatLandscape([0.5, 0.375, 0.25], 0.25)).toBe(false); // top1−topK = 0.25 恰等
    expect(shouldDropFlatLandscape([0.5, 0.375, 0.25], 0.5)).toBe(true);
    expect(
      shouldDropFlatLandscape(
        [DEFAULT_LANDSCAPE_STRONG_HIT, 0.74, 0.73],
        DEFAULT_LANDSCAPE_FLAT_MARGIN,
      ),
    ).toBe(false);
    expect(shouldDropFlatLandscape([0.74, 0.73, 0.72])).toBe(true);
  });
});

describe('SqliteMemoryStore L2 地形闸（注入路径）', () => {
  let db: AgentDatabase;

  beforeEach(async () => {
    db = await AgentDatabase.create({ dbPath: ':memory:' });
  });

  afterEach(() => {
    db.close();
  });

  function makeStore(): SqliteMemoryStore {
    return new SqliteMemoryStore(db, {
      embeddingProvider: createShapedEmbedding(),
      vectorEngine: 'js',
      minSimilarity: 0.3,
      autoCalibration: false,
    });
  }

  it('平坦垃圾带（坏例形状）：注入丢弃，显式检索照常', async () => {
    const store = makeStore();
    for (let i = 0; i < 5; i++) await store.store(baseEntry(`同域规范条目${i}=0.47`));
    const gated = await store.retrieve({ text: '查=1 平坦无主题', landscapeGate: true, updateAccess: false });
    expect(gated).toEqual([]);
    const explicit = await store.retrieve({ text: '查=1 平坦无主题', updateAccess: false });
    expect(explicit).toHaveLength(5);
  });

  it('同题多命中平坦高分带不误杀', async () => {
    const store = makeStore();
    for (let i = 0; i < 5; i++) await store.store(baseEntry(`同题条目${i}=0.9`));
    const gated = await store.retrieve({ text: '查=1 同题查询', landscapeGate: true, updateAccess: false });
    expect(gated).toHaveLength(5);
  });

  it('突出命中放行且置顶', async () => {
    const store = makeStore();
    const starId = await store.store(baseEntry('核心条目=0.9'));
    for (let i = 0; i < 4; i++) await store.store(baseEntry(`陪跑条目${i}=0.45`));
    const gated = await store.retrieve({ text: '查=1 突出查询', landscapeGate: true, updateAccess: false });
    expect(gated.length).toBeGreaterThan(0);
    expect(gated[0]!.id).toBe(starId);
  });

  it('锚点硬命中豁免：平坦丢弃后仍可经 tier-2 准入', async () => {
    const store = makeStore();
    for (let i = 0; i < 5; i++) await store.store(baseEntry(`同域规范条目${i}=0.47`));
    const anchorId = await store.store(baseEntry('锚点条目=0.1', ['EPIPE']));
    const gated = await store.retrieve({ text: '查=1 平坦 EPIPE', landscapeGate: true, updateAccess: false });
    expect(gated.map((e) => e.id)).toEqual([anchorId]);
  });

  it('F3 回归：平坦带内的过地板锚点条目留在向量层，不被 admitCap 截断', async () => {
    const store = makeStore();
    const ids: string[] = [];
    for (let i = 0; i < 4; i++) ids.push(await store.store(baseEntry(`锚点条目${i}=0.5`, ['EPIPE'])));
    await store.store(baseEntry('垃圾甲=0.5'));
    await store.store(baseEntry('垃圾乙=0.5'));
    const gated = await store.retrieve({ text: '查=1 平坦 EPIPE', landscapeGate: true, updateAccess: false });
    // 豁免即无损：4 条硬命中全部保留（旧实现降级 tier-2 被 admitCap=2 截断）
    expect(gated).toHaveLength(4);
    for (const e of gated) expect(ids).toContain(e.id);
  });

  it('反误杀夹具：单词话语（second）稀疏命中不被误杀', async () => {
    const store = makeStore();
    await store.store(baseEntry('second 条目=0.6'));
    await store.store(baseEntry('second 陪跑=0.5'));
    const res = await store.retrieve({ text: 'second=1', landscapeGate: true, updateAccess: false });
    expect(res).toHaveLength(2);
  });

  it('反误杀夹具：中文陈述句（「这是验证型宣称的处理」）突出命中放行', async () => {
    const store = makeStore();
    const starId = await store.store(baseEntry('验证型宣称处理条目=0.9'));
    for (let i = 0; i < 3; i++) await store.store(baseEntry(`陪跑条目${i}=0.45`));
    const res = await store.retrieve({
      text: '这是验证型宣称的处理=1',
      landscapeGate: true,
      updateAccess: false,
    });
    expect(res.length).toBeGreaterThan(0);
    expect(res[0]!.id).toBe(starId);
  });

  it('sqlite-vec KNN 路径同过闸（F8.1：vec 路径此前零覆盖）', async () => {
    const vdb = await AgentDatabase.create({
      dbPath: ':memory:',
      sqliteVec: true,
      vectorDimensions: 8,
    });
    if (!vdb.sqliteVecEnabled) {
      vdb.close();
      return;
    }
    const vstore = new SqliteMemoryStore(vdb, {
      embeddingProvider: createShapedEmbedding(),
      vectorEngine: 'auto',
      minSimilarity: 0.3,
      autoCalibration: false,
    });
    for (let i = 0; i < 5; i++) await vstore.store(baseEntry(`同域规范条目${i}=0.47`));
    const gated = await vstore.retrieve({ text: '查=1 平坦无主题', landscapeGate: true, updateAccess: false });
    expect(gated).toEqual([]);
    const explicit = await vstore.retrieve({ text: '查=1 平坦无主题', updateAccess: false });
    expect(explicit).toHaveLength(5);
    vdb.close();
  });

  it('不足 3 个命中不判平坦，照常返回', async () => {
    const store = makeStore();
    await store.store(baseEntry('条目甲=0.47'));
    await store.store(baseEntry('条目乙=0.48'));
    const gated = await store.retrieve({ text: '查=1 稀疏查询', landscapeGate: true, updateAccess: false });
    expect(gated).toHaveLength(2);
  });

  it('L0 契约回归：注入不刷 access_count 与 last_accessed_at', async () => {
    const store = makeStore();
    const id = await store.store(baseEntry('条目=0.9'));
    const before = db.raw
      .prepare('SELECT access_count, last_accessed_at FROM memories WHERE id = ?')
      .get(id) as { access_count: number; last_accessed_at: number };
    await store.retrieve({ text: '查=1 用一下', landscapeGate: true, updateAccess: false });
    const row = db.raw
      .prepare('SELECT access_count, last_accessed_at FROM memories WHERE id = ?')
      .get(id) as { access_count: number; last_accessed_at: number };
    expect(row.access_count).toBe(0);
    expect(row.last_accessed_at).toBe(before.last_accessed_at);
    await store.retrieve({ text: '查=1 用一下', updateAccess: true });
    const row2 = db.raw.prepare('SELECT access_count FROM memories WHERE id = ?').get(id) as {
      access_count: number;
    };
    expect(row2.access_count).toBe(1);
  });
});
