/**
 * KnowledgeRetriever 精排接入 — 重排生效 / 分数不动 / 失败降级
 *
 * 核心不变量：
 * 1. rerank 生效时 hits 顺序 = 精排序（usedRerank=true），融合 score 原值不动
 * 2. 重排调用失败 = 显式降级回融合序（usedRerank=false），检索不失败
 * 3. 协议子集/非法下标不丢 hit（剩余候选按融合序补尾）
 * 4. 未配置 rerank = 现状行为（融合排序）
 */

import { describe, it, expect, afterEach } from 'vitest';
import { mkdtemp, writeFile, mkdir, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { KnowledgeSourceStore } from '@octopi-agent/engine/harness/knowledge/source-store.js';
import { KnowledgeIngest } from '@octopi-agent/engine/harness/knowledge/ingest.js';
import { KnowledgeRetriever } from '@octopi-agent/engine/harness/knowledge/retriever.js';
import type { RerankProvider } from '@octopi-agent/engine/harness/capabilities/model-clients/rerank.js';

/** 确定性逆序重排：按契约返回 score 降序数组（末位文档得最高分） */
function reverseRerank(): RerankProvider {
  return {
    name: 'reverse-stub',
    async rerank(_query: string, documents: string[]) {
      return documents.map((_, i) => ({
        index: documents.length - 1 - i,
        score: documents.length - 1 - i,
      }));
    },
  };
}

function failingRerank(): RerankProvider {
  return {
    name: 'failing-stub',
    async rerank() {
      throw new Error('rerank endpoint down');
    },
  };
}

/** 只回第一项（协议子集）：验证补尾不丢 hit */
function subsetRerank(): RerankProvider {
  return {
    name: 'subset-stub',
    async rerank() {
      return [{ index: 0, score: 9 }];
    },
  };
}

async function setup() {
  const root = await mkdtemp(join(tmpdir(), 'octopi-kn-rerank-'));
  const store = await KnowledgeSourceStore.open({ dbPath: ':memory:' });
  const ingest = new KnowledgeIngest({ sourceStore: store, embedMinIntervalMs: 0 });
  const dir = join(root, 'docs');
  await mkdir(dir, { recursive: true });
  await writeFile(join(dir, 'a.md'), '# a\n\ncompliance retention policy alpha\n', 'utf8');
  await writeFile(join(dir, 'b.md'), '# b\n\ncompliance retention policy beta\n', 'utf8');
  await writeFile(join(dir, 'c.md'), '# c\n\ncompliance retention policy gamma\n', 'utf8');
  const src = store.register({
    kind: 'directory',
    location: dir,
    scopeRef: { level: 'global', key: 'global' },
    displayName: 'docs',
  });
  await ingest.ingestSource(src.id);
  await ingest.idle();
  return {
    root,
    store,
    ingest,
    srcId: src.id,
    cleanup: async () => {
      ingest.dispose();
      store.database.close();
      await rm(root, { recursive: true, force: true });
    },
  };
}

describe('KnowledgeRetriever rerank 精排', () => {
  let ctx: Awaited<ReturnType<typeof setup>>;

  afterEach(async () => {
    await ctx?.cleanup();
  });

  it('生效时按精排序返回，融合 score 原值不动', async () => {
    ctx = await setup();
    const baseline = new KnowledgeRetriever({
      sourceStore: ctx.store,
      indexStore: ctx.ingest.indexStore,
    });
    const base = await baseline.search('compliance retention policy', {
      agentId: 'a1',
      sourceIds: [ctx.srcId],
      limit: 10,
    });
    expect(base.hits.length).toBeGreaterThanOrEqual(2);
    expect(base.usedRerank).toBeFalsy();

    const reranked = new KnowledgeRetriever({
      sourceStore: ctx.store,
      indexStore: ctx.ingest.indexStore,
      rerankProvider: reverseRerank(),
    });
    const out = await reranked.search('compliance retention policy', {
      agentId: 'a1',
      sourceIds: [ctx.srcId],
      limit: 10,
    });

    expect(out.usedRerank).toBe(true);
    // 顺序 = baseline 逆序
    expect(out.hits.map((h) => h.chunkId)).toEqual(
      [...base.hits.map((h) => h.chunkId)].reverse(),
    );
    // 融合 score 不被 rerank 分数污染
    const scoreByChunk = new Map(base.hits.map((h) => [h.chunkId, h.score]));
    for (const h of out.hits) {
      expect(h.score).toBe(scoreByChunk.get(h.chunkId));
    }
  });

  it('重排调用失败降级回融合序（usedRerank=false），检索不失败', async () => {
    ctx = await setup();
    const baseline = new KnowledgeRetriever({
      sourceStore: ctx.store,
      indexStore: ctx.ingest.indexStore,
    });
    const base = await baseline.search('compliance retention policy', {
      agentId: 'a1',
      sourceIds: [ctx.srcId],
      limit: 10,
    });

    const broken = new KnowledgeRetriever({
      sourceStore: ctx.store,
      indexStore: ctx.ingest.indexStore,
      rerankProvider: failingRerank(),
    });
    const out = await broken.search('compliance retention policy', {
      agentId: 'a1',
      sourceIds: [ctx.srcId],
      limit: 10,
    });
    expect(out.usedRerank).toBe(false);
    expect(out.hits.map((h) => h.chunkId)).toEqual(base.hits.map((h) => h.chunkId));
  });

  it('协议子集/非法下标不丢 hit：剩余候选按融合序补尾', async () => {
    ctx = await setup();
    const baseline = new KnowledgeRetriever({
      sourceStore: ctx.store,
      indexStore: ctx.ingest.indexStore,
    });
    const base = await baseline.search('compliance retention policy', {
      agentId: 'a1',
      sourceIds: [ctx.srcId],
      limit: 10,
    });

    const partial = new KnowledgeRetriever({
      sourceStore: ctx.store,
      indexStore: ctx.ingest.indexStore,
      rerankProvider: subsetRerank(),
    });
    const out = await partial.search('compliance retention policy', {
      agentId: 'a1',
      sourceIds: [ctx.srcId],
      limit: 10,
    });
    expect(out.usedRerank).toBe(true);
    expect(out.hits.map((h) => h.chunkId)).toEqual(base.hits.map((h) => h.chunkId));
  });

  it('候选池仅单条时不触发重排（无意义调用）', async () => {
    ctx = await setup();
    let called = 0;
    const spy: RerankProvider = {
      name: 'spy',
      async rerank() {
        called += 1;
        return [];
      },
    };
    const r = new KnowledgeRetriever({
      sourceStore: ctx.store,
      indexStore: ctx.ingest.indexStore,
      rerankProvider: spy,
    });
    // 'alpha' 只命中 a.md：融合候选池 = 1 → 不值得调用重排
    const out = await r.search('alpha', {
      agentId: 'a1',
      sourceIds: [ctx.srcId],
      limit: 10,
    });
    expect(out.hits.length).toBe(1);
    expect(called).toBe(0);
    expect(out.usedRerank).toBe(false);
  });

  it('非法/重复下标不丢 hit；空回包维持融合序', async () => {
    ctx = await setup();
    const baseline = new KnowledgeRetriever({
      sourceStore: ctx.store,
      indexStore: ctx.ingest.indexStore,
    });
    const base = await baseline.search('compliance retention policy', {
      agentId: 'a1',
      sourceIds: [ctx.srcId],
      limit: 10,
    });

    const messy: RerankProvider = {
      name: 'messy-stub',
      async rerank() {
        return [
          { index: 5, score: 9 }, // 越界 → 丢弃
          { index: 1, score: 5 },
          { index: 1, score: 4 }, // 重复 → 丢弃
          { index: -1, score: 3 }, // 非法 → 丢弃
        ];
      },
    };
    const r = new KnowledgeRetriever({
      sourceStore: ctx.store,
      indexStore: ctx.ingest.indexStore,
      rerankProvider: messy,
    });
    const out = await r.search('compliance retention policy', {
      agentId: 'a1',
      sourceIds: [ctx.srcId],
      limit: 10,
    });
    expect(out.usedRerank).toBe(true);
    // 有效项（融合下标 1）居首，其余按融合序补尾；总数与命中集合不变
    expect(out.hits.length).toBe(base.hits.length);
    expect(out.hits[0]!.chunkId).toBe(base.hits[1]!.chunkId);
    expect(new Set(out.hits.map((h) => h.chunkId))).toEqual(new Set(base.hits.map((h) => h.chunkId)));

    const empty: RerankProvider = {
      name: 'empty-stub',
      async rerank() {
        return [];
      },
    };
    const r2 = new KnowledgeRetriever({
      sourceStore: ctx.store,
      indexStore: ctx.ingest.indexStore,
      rerankProvider: empty,
    });
    const out2 = await r2.search('compliance retention policy', {
      agentId: 'a1',
      sourceIds: [ctx.srcId],
      limit: 10,
    });
    expect(out2.usedRerank).toBe(false);
    expect(out2.hits.map((h) => h.chunkId)).toEqual(base.hits.map((h) => h.chunkId));
  });
});
