/**
 * 回退检索（OP-RECALL-2 P2'）— 闸判无主题后的任务语料重查
 *
 * 语义：地形闸**实际判丢且零产出**才回退（地板空集不回退——闸未判决，
 * 防「真新问题查不到就掺任务语料」误注入）；锚点豁免有产出不回退（有主题）；
 * 重查走同一管线、同一闸，仍过闸才返回。计数：pass/drop/fallback_pass/fallback_drop。
 */

import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import { AgentDatabase, SqliteMemoryStore } from '@octopi-agent/engine/harness/memory/sqlite/index.js';
import type { EmbeddingProvider } from '@octopi-agent/engine/harness/memory/sqlite/embedding.js';

/**
 * 轴向嵌入夹具：文本内 `[aK]=x` 标签决定轴 K 上的坐标 x（query 取 x=1 时
 * 与同轴条目的余弦恰为 x）；无标签文本按规则表（首个匹配）取轴；都不中落
 * 空闲轴 5（与所有条目正交，余弦恒 0）。跨轴余弦恒 0。
 */
function createAxialEmbedding(
  rules: Array<{ pattern: RegExp; axis: number; mark: number }>,
  dimensions = 12,
): EmbeddingProvider {
  const embed = (text: string): number[] => {
    const vec = new Array(dimensions).fill(0);
    let axis = 5;
    let mark = 1;
    const tagged = /\[a(\d+)\]=(\d*\.?\d+)/.exec(text);
    if (tagged) {
      axis = Math.min(5, parseInt(tagged[1]!, 10));
      mark = Math.min(1, Math.max(0, parseFloat(tagged[2]!)));
    } else {
      const rule = rules.find((r) => r.pattern.test(text));
      if (rule) {
        axis = rule.axis;
        mark = rule.mark;
      }
    }
    vec[axis * 2] = mark;
    vec[axis * 2 + 1] = Math.sqrt(Math.max(0, 1 - mark * mark));
    return vec;
  };
  return {
    name: 'axial-mock',
    dimensions,
    embed: async (t) => embed(t),
    embedBatch: async (ts) => ts.map(embed),
  };
}

function baseEntry(content: string, extra: Record<string, unknown> = {}) {
  return {
    type: 'fact' as const,
    content,
    source: 's',
    confidence: 0.9,
    importance: 0.9,
    tags: [],
    status: 'active' as const,
    channel: 'model_inference' as const,
    ...extra,
  };
}

/** 平坦垃圾带（轴 0）：五条同域规范，top1−top5 = 0.06 < ε，top1 < τ */
const GARBAGE = [
  '垃圾条目甲 [a0]=0.58',
  '垃圾条目乙 [a0]=0.60',
  '垃圾条目丙 [a0]=0.61',
  '垃圾条目丁 [a0]=0.62',
  '垃圾条目戊 [a0]=0.64',
];

/** 任务语料（轴 1）：突出命中 0.85 + 尾部 */
const TASK = [
  '任务条目主 [a1]=0.85',
  '任务条目次一 [a1]=0.40',
  '任务条目次二 [a1]=0.38',
  '任务条目次三 [a1]=0.36',
  '任务条目次四 [a1]=0.34',
];

const RULES = [
  { pattern: /^subjectless/, axis: 0, mark: 1 },
  { pattern: /task-topic/, axis: 1, mark: 1 },
  { pattern: /^good-question/, axis: 2, mark: 1 },
  { pattern: /^floor-empty/, axis: 5, mark: 1 },
];

describe('SqliteMemoryStore 回退检索（OP-RECALL-2 P2\'）', () => {
  let db: AgentDatabase;
  let store: SqliteMemoryStore;

  beforeEach(async () => {
    db = await AgentDatabase.create({ dbPath: ':memory:' });
    store = new SqliteMemoryStore(db, {
      embeddingProvider: createAxialEmbedding(RULES),
      vectorEngine: 'js',
    });
    for (const g of GARBAGE) await store.store(baseEntry(g));
    for (const t of TASK) await store.store(baseEntry(t));
    await store.store(baseEntry('好问题条目主 [a2]=0.9'));
    await store.store(baseEntry('好问题条目次一 [a2]=0.5'));
    await store.store(baseEntry('好问题条目次二 [a2]=0.45'));
  });

  afterEach(() => db.close());

  it('闸丢弃 + 回退材料突出 → 用任务语料救回，垃圾不注入', async () => {
    const entries = await store.retrieve({
      text: 'subjectless 无关话语',
      limit: 5,
      updateAccess: false,
      landscapeGate: true,
      fallbackQuery: 'task-topic 材料',
    });
    expect(entries.length).toBeGreaterThan(0);
    expect(entries.map((e) => e.content)).toContain('任务条目主 [a1]=0.85');
    for (const e of entries) expect(e.content).not.toContain('垃圾条目');
    const stats = store.recallGateStats();
    expect(stats.drop).toBe(1);
    expect(stats.fallbackPass).toBe(1);
    expect(stats.fallbackDrop).toBe(0);
    expect(stats.pass).toBe(0);
  });

  it('回退仍平坦 → 不注入（宁缺勿噪）', async () => {
    const flatDb = await AgentDatabase.create({ dbPath: ':memory:' });
    try {
      const flatStore = new SqliteMemoryStore(flatDb, {
        embeddingProvider: createAxialEmbedding(RULES),
        vectorEngine: 'js',
      });
      for (const g of GARBAGE) await flatStore.store(baseEntry(g));
      for (const m of [0.5, 0.51, 0.52, 0.53, 0.54]) {
        await flatStore.store(baseEntry(`平坦任务条目 [a1]=${m}`));
      }
      const entries = await flatStore.retrieve({
        text: 'subjectless 无关话语',
        limit: 5,
        updateAccess: false,
        landscapeGate: true,
        fallbackQuery: 'task-topic 材料',
      });
      expect(entries).toEqual([]);
      const stats = flatStore.recallGateStats();
      expect(stats.drop).toBe(1);
      expect(stats.fallbackDrop).toBe(1);
      expect(stats.fallbackPass).toBe(0);
    } finally {
      flatDb.close();
    }
  });

  it('闸丢弃但无回退材料 → 不注入、无 fallback 计数', async () => {
    const entries = await store.retrieve({
      text: 'subjectless 无关话语',
      limit: 5,
      updateAccess: false,
      landscapeGate: true,
    });
    expect(entries).toEqual([]);
    const stats = store.recallGateStats();
    expect(stats.drop).toBe(1);
    expect(stats.fallbackPass).toBe(0);
    expect(stats.fallbackDrop).toBe(0);
  });

  it('地板空集 + 有回退材料也不回退（闸未判决，防任务语料误注入）', async () => {
    const entries = await store.retrieve({
      text: 'floor-empty 什么都查不到的新问题',
      limit: 5,
      updateAccess: false,
      landscapeGate: true,
      fallbackQuery: 'task-topic 材料',
    });
    expect(entries).toEqual([]);
    const stats = store.recallGateStats();
    expect(stats.drop).toBe(0);
    expect(stats.pass).toBe(0);
    expect(stats.fallbackPass).toBe(0);
    expect(stats.fallbackDrop).toBe(0);
  });

  it('闸放行 → 主查结果，回退材料不掺入', async () => {
    const entries = await store.retrieve({
      text: 'good-question 有主题',
      limit: 5,
      updateAccess: false,
      landscapeGate: true,
      fallbackQuery: 'task-topic 材料',
    });
    expect(entries.map((e) => e.content)).toContain('好问题条目主 [a2]=0.9');
    for (const e of entries) expect(e.content).not.toContain('任务条目');
    const stats = store.recallGateStats();
    expect(stats.pass).toBe(1);
    expect(stats.drop).toBe(0);
    expect(stats.fallbackPass).toBe(0);
    expect(stats.fallbackDrop).toBe(0);
  });

  it('闸丢弃但锚点豁免有产出 → 不回退（标识符 = 有主题）', async () => {
    await store.store(
      baseEntry('锚点豁免条目 [a0]=0.60', { anchors: ['anchor-token-xyz'] }),
    );
    const entries = await store.retrieve({
      text: 'subjectless 含 anchor-token-xyz 的话语',
      limit: 5,
      updateAccess: false,
      landscapeGate: true,
      fallbackQuery: 'task-topic 材料',
    });
    expect(entries.map((e) => e.content)).toContain('锚点豁免条目 [a0]=0.60');
    for (const e of entries) expect(e.content).not.toContain('任务条目');
    const stats = store.recallGateStats();
    expect(stats.drop).toBe(1);
    expect(stats.fallbackPass).toBe(0);
    expect(stats.fallbackDrop).toBe(0);
  });

  it('被丢 top1 样本落盘（F1 定标数据源），回退被丢另记一类', async () => {
    await store.retrieve({
      text: 'subjectless 无关话语',
      limit: 5,
      updateAccess: false,
      landscapeGate: true,
      fallbackQuery: 'task-topic 材料',
    });
    const rows = db.raw
      .prepare(
        "SELECT kind, query_text, similarity FROM recall_telemetry WHERE kind LIKE 'landscape%' ORDER BY id",
      )
      .all() as Array<{ kind: string; query_text: string; similarity: number }>;
    expect(rows).toHaveLength(1);
    expect(rows[0]!.kind).toBe('landscape_drop');
    expect(rows[0]!.query_text).toContain('subjectless');
    expect(rows[0]!.similarity).toBeCloseTo(0.64, 5);
  });

  it('回退重查继承 updateAccess:false（被展示不计使用）', async () => {
    const entries = await store.retrieve({
      text: 'subjectless 无关话语',
      limit: 5,
      updateAccess: false,
      landscapeGate: true,
      fallbackQuery: 'task-topic 材料',
    });
    const rescued = entries.find((e) => e.content === '任务条目主 [a1]=0.85');
    expect(rescued).toBeDefined();
    const fresh = await store.get(rescued!.id);
    expect(fresh!.accessCount).toBe(0);
  });

  it('显式检索（不开闸）不受回退影响、不计闸门数', async () => {
    const entries = await store.retrieve({
      text: 'subjectless 无关话语',
      limit: 5,
      updateAccess: true,
      fallbackQuery: 'task-topic 材料',
    });
    // 不开闸：平坦带照常返回（显式检索永不被闸）
    expect(entries.length).toBeGreaterThan(0);
    expect(entries.map((e) => e.content)).toContain('垃圾条目戊 [a0]=0.64');
    const stats = store.recallGateStats();
    expect(stats.pass).toBe(0);
    expect(stats.drop).toBe(0);
    expect(stats.fallbackPass).toBe(0);
    expect(stats.fallbackDrop).toBe(0);
  });

  it('recallGateStats 汇总按 kind 归并、bySignature 可查', async () => {
    await store.retrieve({
      text: 'good-question 有主题',
      limit: 5,
      updateAccess: false,
      landscapeGate: true,
    });
    await store.retrieve({
      text: 'subjectless 无关话语',
      limit: 5,
      updateAccess: false,
      landscapeGate: true,
      fallbackQuery: 'task-topic 材料',
    });
    const stats = store.recallGateStats();
    expect(stats.pass).toBe(1);
    expect(stats.drop).toBe(1);
    expect(stats.fallbackPass).toBe(1);
    expect(stats.bySignature.length).toBeGreaterThan(0);
    expect(stats.writeFailed).toBe(false);
    expect(stats.readFailed).toBe(false);
  });

  it('回退材料为主查子集（含同文/薄应答组合）时不发起重查', async () => {
    const entries = await store.retrieve({
      text: 'subjectless 无关话语',
      limit: 5,
      updateAccess: false,
      landscapeGate: true,
      fallbackQuery: 'subjectless', // 主查的子串——重查只会得到同一份平坦地形
    });
    expect(entries).toEqual([]);
    const stats = store.recallGateStats();
    expect(stats.drop).toBe(1);
    expect(stats.fallbackPass).toBe(0);
    expect(stats.fallbackDrop).toBe(0);
  });

  it('降级关键词路径（embed 硬失败）不计 pass（闸未评估）', async () => {
    const throwDb = await AgentDatabase.create({ dbPath: ':memory:' });
    try {
      const throwing = createAxialEmbedding(RULES);
      const broken: typeof throwing = {
        ...throwing,
        embed: async () => {
          throw new Error('embedding down');
        },
        embedBatch: async () => {
          throw new Error('embedding down');
        },
      };
      const kwStore = new SqliteMemoryStore(throwDb, {
        embeddingProvider: broken,
        vectorEngine: 'js',
        minSimilarity: 0.3,
        autoCalibration: false,
      });
      await kwStore.store(baseEntry('EPIPE 修复记录', { tags: [] }));
      const entries = await kwStore.retrieve({
        text: 'EPIPE 修复',
        limit: 5,
        updateAccess: false,
        landscapeGate: true,
        minKeywordScore: 0.01,
      });
      expect(entries.length).toBeGreaterThan(0); // 关键词命中仍在
      const stats = kwStore.recallGateStats();
      expect(stats.pass).toBe(0); // 闸从未评估，不得记「放行」
      expect(stats.drop).toBe(0);
    } finally {
      throwDb.close();
    }
  });
});

describe('vec→hybrid 双阶段判决归属（评审 M1）', () => {
  it('vec 判丢 ∧ hybrid 候选池稀疏无判决 → 判丢保留（OR），回退照常救回', async () => {
    const vdb = await AgentDatabase.create({
      dbPath: ':memory:',
      sqliteVec: true,
      vectorDimensions: 12,
    });
    if (!vdb.sqliteVecEnabled) {
      vdb.close();
      return;
    }
    const store = new SqliteMemoryStore(vdb, {
      embeddingProvider: createAxialEmbedding(RULES),
      vectorEngine: 'auto',
      minSimilarity: 0.35,
      autoCalibration: false,
      candidateCap: 20,
    });
    const oldIds: string[] = [];
    for (const g of GARBAGE) oldIds.push(await store.store(baseEntry(g)));
    for (const t of TASK) oldIds.push(await store.store(baseEntry(t)));
    // 21 条无关新条目：把平坦带与任务条目全部挤出 hybrid 候选池（cap=20，按访问时序）
    const junkIds: string[] = [];
    for (let i = 0; i < 21; i++) junkIds.push(await store.store(baseEntry(`无关新条目${i}`)));
    for (const id of oldIds) await store.update(id, { lastAccessedAt: Date.now() - 10_000 });
    for (const id of junkIds) await store.update(id, { lastAccessedAt: Date.now() + 10_000 });

    const entries = await store.retrieve({
      text: 'subjectless 无关话语',
      limit: 5,
      updateAccess: false,
      landscapeGate: true,
      fallbackQuery: 'task-topic 材料',
    });
    // 主查：vec KNN 见平带判丢；hybrid 候选池全零余弦地板空集无判决。
    // OR 语义下判丢保留 → 回退触发；重查走 vec KNN 救回任务语料
    expect(entries.map((e) => e.content)).toContain('任务条目主 [a1]=0.85');
    for (const e of entries) expect(e.content).not.toContain('垃圾条目');
    const stats = store.recallGateStats();
    expect(stats.drop).toBe(1);
    expect(stats.fallbackPass).toBe(1);
    vdb.close();
  });
});
