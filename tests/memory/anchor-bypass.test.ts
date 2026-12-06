/**
 * 锚点精确命中旁路（OP-RECALL-1 P1）— 标识符硬匹配的再准入与排序
 *
 * 场景对齐实测弱点：embedding 在路径/版本串/错误码这类标识符 token 上最弱，
 * 无关文本又可越 0.35 地板——旁路只补标识符召回，不做关键词回填。
 */

import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import { AgentDatabase } from '@octopi-agent/engine/harness/memory/sqlite/agent-db.js';
import { SqliteMemoryStore } from '@octopi-agent/engine/harness/memory/sqlite/memory-store.js';
import { deleteMemoryVector } from '@octopi-agent/engine/harness/memory/sqlite/sqlite-vec.js';
import type { EmbeddingProvider } from '@octopi-agent/engine/harness/memory/sqlite/embedding.js';
import type { MemoryEntry } from '@octopi-agent/engine/harness/memory/types.js';
import {
  anchorHit,
  isSpecificAnchor,
  matchedAnchors,
  anchorQueryTokens,
} from '@octopi-agent/engine/harness/memory/anchor-match.js';

/** 主题正交向量：低相似度可预期，不依赖真实 embedding 服务（与 retrieval-relevance 同型）。
 * `failOn`：文本含该子串时 embed 抛错——模拟「该行永远嵌不进去」的回填失败路径。 */
function createTopicEmbedding(dimensions = 8, options?: { failOn?: string }): EmbeddingProvider {
  const topics: Array<{ key: string; basis: number }> = [
    { key: '附子', basis: 0 },
    { key: '炖肉', basis: 0 },
    { key: '技术选型', basis: 1 },
    { key: '框架', basis: 1 },
    { key: '校准', basis: 2 },
    { key: '阈值', basis: 2 },
  ];
  const embed = (text: string): number[] => {
    if (options?.failOn && text.includes(options.failOn)) {
      throw new Error('mock embed failure');
    }
    const vec = new Array(dimensions).fill(0);
    const lower = text.toLowerCase();
    for (const t of topics) {
      if (lower.includes(t.key.toLowerCase())) vec[t.basis % dimensions] += 1;
    }
    if (vec.every((v) => v === 0)) vec[dimensions - 1] = 1;
    const norm = Math.sqrt(vec.reduce((s, v) => s + v * v, 0));
    return norm > 0 ? vec.map((v) => v / norm) : vec;
  };
  return {
    name: 'topic-mock',
    dimensions,
    embed: async (text: string) => embed(text),
    embedBatch: async (texts: string[]) => texts.map(embed),
  };
}

describe('anchor-match 特异性门槛', () => {
  it('标识符类锚点参与旁路', () => {
    expect(isSpecificAnchor('v1')).toBe(true); // 版本串（数字）
    expect(isSpecificAnchor('OP-RECALL-1')).toBe(true); // 编号
    expect(isSpecificAnchor('dev.to')).toBe(true); // 结构字符
    expect(isSpecificAnchor('retrieval-rank.ts')).toBe(true); // 路径
    expect(isSpecificAnchor('EPIPE')).toBe(true); // 全大写错误码
    expect(isSpecificAnchor('ENOENT')).toBe(true);
    expect(isSpecificAnchor('typescript')).toBe(true); // 长拉丁词
    expect(isSpecificAnchor('版本段位口径')).toBe(true); // CJK ≥3
    expect(isSpecificAnchor('bge-small-en-v1.5')).toBe(true);
  });

  it('泛词短锚不旁路', () => {
    expect(isSpecificAnchor('git')).toBe(false);
    expect(isSpecificAnchor('octopi')).toBe(false);
    expect(isSpecificAnchor('拍板')).toBe(false); // CJK <3
    expect(isSpecificAnchor('大哥')).toBe(false);
    expect(isSpecificAnchor('')).toBe(false);
    expect(isSpecificAnchor('   ')).toBe(false);
  });
});

describe('anchor-match 匹配语义', () => {
  it('拉丁锚点走整 token 序列：子串不算命中', () => {
    expect(anchorHit('v1', 'release v1 landed')).toBe(true);
    expect(anchorHit('v1', 'v10 发布了吗')).toBe(false);
    expect(anchorHit('v1', 'v10')).toBe(false);
    expect(anchorHit('get_user_id', 'fix get_user_id now')).toBe(true);
    expect(anchorHit('get_user_id', 'get userId')).toBe(false);
  });

  it('路径/版本串容忍标点差异（tokenizer 归一）', () => {
    expect(anchorHit('dev.to', 'reply on dev.to thread')).toBe(true);
    expect(anchorHit('retrieval-rank.ts', 'read Retrieval-Rank.ts today')).toBe(true);
    expect(anchorHit('OP-RECALL-1', 'OP-RECALL-1 怎么办')).toBe(true);
  });

  it('CJK/拉丁边界切词：混排查询里的标识符可命中', () => {
    expect(anchorQueryTokens('修复EPIPE错误')).toEqual(['修复', 'epipe', '错误']);
    expect(anchorHit('EPIPE', '修复EPIPE错误')).toBe(true);
    expect(anchorHit('OP-RECALL-1', '研究OP-RECALL-1吧')).toBe(true);
  });

  it('CJK 锚点走子串匹配，短泛词不命中', () => {
    expect(anchorHit('版本段位口径', '版本段位口径怎么定')).toBe(true);
    expect(anchorHit('版本段位口径', '版本的问题')).toBe(false);
    expect(anchorHit('拍板', '谁来拍板')).toBe(false); // 特异性拒绝
  });

  it('混合脚本锚点：错误码段达特异性，空格差异不丢命中', () => {
    expect(isSpecificAnchor('修复EPIPE')).toBe(true);
    expect(isSpecificAnchor('错误处理EPIPE')).toBe(true);
    expect(anchorHit('修复EPIPE', '修复EPIPE错误')).toBe(true);
    expect(anchorHit('错误处理EPIPE', '错误处理 EPIPE')).toBe(true);
  });

  it('CJK 特异性边界：3 字锚点命中更长查询（有意声明的精度取舍）', () => {
    expect(isSpecificAnchor('相关性')).toBe(true);
    expect(anchorHit('相关性', '相关性门控怎么定')).toBe(true);
  });

  it('matchedAnchors 保序去重', () => {
    expect(matchedAnchors('v1 dev.to', ['v1', 'git', 'dev.to', 'v1'])).toEqual(['v1', 'dev.to']);
    expect(matchedAnchors('无关查询', ['v1', 'EPIPE'])).toEqual([]);
    expect(matchedAnchors('x', null)).toEqual([]);
  });

  it('matchedAnchors 容忍历史残片（非字符串锚点跳过）', () => {
    expect(matchedAnchors('v1 发布', [123 as unknown as string, 'v1', null as unknown as string])).toEqual(['v1']);
  });
});

describe('SqliteMemoryStore 锚点旁路', () => {
  let db: AgentDatabase;
  let store: SqliteMemoryStore;

  beforeEach(async () => {
    db = await AgentDatabase.create({ dbPath: ':memory:' });
    store = new SqliteMemoryStore(db, {
      embeddingProvider: createTopicEmbedding(),
      vectorEngine: 'js',
    });
  });

  afterEach(() => {
    db.close();
  });

  async function seed(partial: Partial<MemoryEntry> & { content: string }): Promise<string> {
    return store.store({
      type: 'fact',
      source: 's',
      confidence: 0.9,
      importance: 0.9,
      tags: [],
      status: 'active',
      channel: 'model_inference',
      ...partial,
    } as Omit<MemoryEntry, 'id' | 'accessCount' | 'lastAccessedAt' | 'createdAt' | 'decayFactor'>);
  }

  it('地板下但锚点硬命中的条目经旁路再准入；无锚点时宁缺返回空', async () => {
    const id = await seed({
      content: '附子炖肉做法记录',
      anchors: ['OP-RECALL-1'],
    });

    // 查询主题（校准=basis2）与条目主题（附子=basis0）正交 → 余弦 0 低于地板
    const bypassed = await store.retrieve({ text: 'OP-RECALL-1 校准方案', updateAccess: false });
    expect(bypassed.map((e) => e.id)).toEqual([id]);

    const empty = await store.retrieve({ text: '校准方案', updateAccess: false });
    expect(empty).toEqual([]);
  });

  it('整 token 语义：v1 锚点不被 v10 查询命中', async () => {
    await seed({ content: '附子炖肉旧版本记录', anchors: ['v1'] });

    const hit = await store.retrieve({ text: 'v1 发布了吗', updateAccess: false });
    expect(hit).toHaveLength(1);

    const miss = await store.retrieve({ text: 'v10 发布了吗', updateAccess: false });
    expect(miss).toEqual([]);
  });

  it('泛词短锚不旁路（关键词/嵌入照旧）', async () => {
    await seed({ content: '附子药理笔记', anchors: ['git'] });
    const res = await store.retrieve({ text: 'git 工作流', updateAccess: false });
    expect(res).toEqual([]);
  });

  it('排序：过地板的向量命中在旁路条目之前', async () => {
    const topical = await seed({ content: '技术选型讨论记录', anchors: [] });
    const bypass = await seed({ content: '附子炖肉做法记录', anchors: ['OP-RECALL-1'] });

    const res = await store.retrieve({ text: '技术选型 OP-RECALL-1', updateAccess: false });
    expect(res.map((e) => e.id)).toEqual([topical, bypass]);
  });

  it('旁路上限默认 2，可配置', async () => {
    const ids = [];
    ids.push(await seed({ content: '附子记录一', anchors: ['A-1'] }));
    ids.push(await seed({ content: '附子记录二', anchors: ['A-2'] }));
    ids.push(await seed({ content: '附子记录三', anchors: ['A-3'] }));

    const capped = await store.retrieve({ text: 'A-1 A-2 A-3 校准', updateAccess: false });
    expect(capped).toHaveLength(2);

    const db2 = await AgentDatabase.create({ dbPath: ':memory:' });
    const wide = new SqliteMemoryStore(db2, {
      embeddingProvider: createTopicEmbedding(),
      vectorEngine: 'js',
      anchorBypassLimit: 3,
    });
    const now = Date.now();
    for (let i = 1; i <= 3; i++) {
      await wide.importEntry({
        id: `w-${i}`,
        type: 'fact',
        content: `附子记录${i}`,
        source: 's',
        confidence: 0.9,
        importance: 0.9,
        accessCount: 0,
        lastAccessedAt: now,
        createdAt: now,
        decayFactor: 1,
        tags: [],
        status: 'active',
        channel: 'model_inference',
        anchors: [`A-${i}`],
      });
    }
    const all = await wide.retrieve({ text: 'A-1 A-2 A-3 校准', updateAccess: false });
    expect(all).toHaveLength(3);
    db2.close();
  });

  it('无嵌入条目同样可经旁路召回（回填失败也不等嵌入队列）', async () => {
    const flaky = new SqliteMemoryStore(db, {
      embeddingProvider: createTopicEmbedding(8, { failOn: 'NOEMBED' }),
      vectorEngine: 'js',
    });
    const now = Date.now();
    await flaky.importEntry({
      id: 'mem-noembed',
      type: 'fact',
      content: '附子药理笔记 NOEMBED',
      source: 's',
      confidence: 0.9,
      importance: 0.9,
      accessCount: 0,
      lastAccessedAt: now,
      createdAt: now,
      decayFactor: 1,
      tags: [],
      status: 'active',
      channel: 'model_inference',
      anchors: ['EPIPE'],
    });

    const res = await flaky.retrieve({ text: '修复EPIPE错误', updateAccess: false });
    expect(res.map((e) => e.id)).toEqual(['mem-noembed']);
    // 断言该行确实仍无向量：覆盖的是「无嵌入经独立 SQL 捞到」而非「已嵌入低分」
    const row = db.raw
      .prepare('SELECT embedding FROM memories WHERE id = ?')
      .get('mem-noembed') as { embedding: string | null };
    expect(row.embedding).toBeNull();
  });

  it('排序加成：锚点命中条目在显式浏览（floor=0）中浮出', async () => {
    const weakQuality = await seed({
      content: '附子药理一',
      anchors: ['EPIPE'],
      confidence: 0.95,
      importance: 1,
    });
    const strongQuality = await seed({
      content: '附子药理二',
      anchors: [],
      confidence: 1,
      importance: 1,
    });

    // 两同题条目向量分相同（query 双主题 → sim≈0.707 < 1，加成才有作用空间）
    const plain = new SqliteMemoryStore(db, {
      embeddingProvider: createTopicEmbedding(),
      vectorEngine: 'js',
      anchorRankBoost: 0,
    });
    const before = await plain.retrieve({ text: '附子 校准 EPIPE', minSimilarity: 0, updateAccess: false });
    expect(before.map((e) => e.id)).toEqual([strongQuality, weakQuality]);

    const after = await store.retrieve({ text: '附子 校准 EPIPE', minSimilarity: 0, updateAccess: false });
    expect(after.map((e) => e.id)).toEqual([weakQuality, strongQuality]);
  });

  it('旁路可关闭；正文关键词重叠依旧不构成回填', async () => {
    const off = new SqliteMemoryStore(db, {
      embeddingProvider: createTopicEmbedding(),
      vectorEngine: 'js',
      anchorBypassEnabled: false,
    });
    const now = Date.now();
    await off.importEntry({
      id: 'mem-off',
      type: 'fact',
      content: '附子炖肉做法记录',
      source: 's',
      confidence: 0.9,
      importance: 0.9,
      accessCount: 0,
      lastAccessedAt: now,
      createdAt: now,
      decayFactor: 1,
      tags: [],
      status: 'active',
      channel: 'model_inference',
      anchors: ['OP-RECALL-1'],
    });
    expect(await off.retrieve({ text: 'OP-RECALL-1 校准', updateAccess: false })).toEqual([]);

    // 正文含查询词（调整）但向量正交 + 无锚点 → 不得走关键词回填
    await seed({ content: '附子调整记录', anchors: [] });
    expect(await store.retrieve({ text: '调整细则', updateAccess: false })).toEqual([]);
  });

  it('显式 minSimilarity 只约束余弦地板；锚点旁路是独立通道（语义钉死）', async () => {
    const bypass = await seed({ content: '附子炖肉做法记录', anchors: ['OP-RECALL-1'] });
    await seed({ content: '技术选型讨论记录', anchors: [] });

    // 显式 0.9 地板：双主题查询下无锚点向量命中 sim≈0.707 被逐字拒掉
    const res = await store.retrieve({
      text: '技术选型 校准 OP-RECALL-1',
      minSimilarity: 0.9,
      updateAccess: false,
    });
    expect(res.map((e) => e.id)).toEqual([bypass]);
  });

  it('limit=0 只关再准入，不影响过地板锚点命中的排序加成', async () => {
    const weakQuality = await seed({
      content: '附子药理一',
      anchors: ['EPIPE'],
      confidence: 0.95,
      importance: 1,
    });
    const strongQuality = await seed({
      content: '附子药理二',
      anchors: [],
      confidence: 1,
      importance: 1,
    });
    const limited = new SqliteMemoryStore(db, {
      embeddingProvider: createTopicEmbedding(),
      vectorEngine: 'js',
      anchorBypassLimit: 0,
      anchorRankBoost: 0.3,
    });
    // boost 仍生效（锚点命中条目浮出）
    const boosted = await limited.retrieve({ text: '附子 校准 EPIPE', minSimilarity: 0, updateAccess: false });
    expect(boosted.map((e) => e.id)).toEqual([weakQuality, strongQuality]);
    // 但地板下再准入被 limit=0 关闭
    const noAdmit = await limited.retrieve({ text: 'OP-RECALL-1 校准', updateAccess: false });
    expect(noAdmit).toEqual([]);
  });

  it('满上限时按确定性次序保留（锚点数 → 质量 → id）', async () => {
    const now = Date.now();
    for (const [id, anchor] of [
      ['mem-c', 'A-1'],
      ['mem-a', 'A-2'],
      ['mem-b', 'A-3'],
    ] as const) {
      await store.importEntry({
        id,
        type: 'fact',
        content: '附子记录',
        source: 's',
        confidence: 0.9,
        importance: 0.9,
        accessCount: 0,
        lastAccessedAt: now,
        createdAt: now,
        decayFactor: 1,
        tags: [],
        status: 'active',
        channel: 'model_inference',
        anchors: [anchor],
      });
    }
    const res = await store.retrieve({ text: 'A-1 A-2 A-3 校准', updateAccess: false });
    // 三条同质量各命中 1 锚点 → id 升序取前 2，不随行序漂移
    expect(res.map((e) => e.id)).toEqual(['mem-a', 'mem-b']);
  });

  it('vec 稀疏行不被锚点旁路短路（vec 空 → hybrid 兜底仍合并语义命中）', async () => {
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
      embeddingProvider: createTopicEmbedding(),
      vectorEngine: 'auto',
    });
    const base = {
      type: 'fact' as const,
      source: 's',
      confidence: 0.9,
      importance: 0.9,
      tags: [],
      status: 'active' as const,
      channel: 'model_inference' as const,
    };
    const semantic = await vstore.store({ ...base, content: '技术选型讨论记录', anchors: [] });
    // 模拟 vec 表稀疏残片：主表有向量、vec 表缺行（upsert 静默失败的形态）
    deleteMemoryVector(vdb.raw, semantic);
    const anchorHitId = await vstore.store({
      ...base,
      content: '附子炖肉做法记录',
      anchors: ['OP-RECALL-1'],
    });

    const res = await vstore.retrieve({ text: '技术选型 OP-RECALL-1', updateAccess: false });
    // 语义命中经 hybrid 兜底回归且排在旁路条目之前；tier-2 不得短路稀疏兜底
    expect(res.map((e) => e.id)).toEqual([semantic, anchorHitId]);
    vdb.close();
  });
});
