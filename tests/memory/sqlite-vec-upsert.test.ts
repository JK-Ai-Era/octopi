/**
 * vec0 投影写入回归（2026-12-07 缺陷修复）。
 *
 * sqlite-vec 的 vec0 虚拟表**不实现 UPSERT/ON CONFLICT**——`upsertMemoryVector`
 * 曾用 `ON CONFLICT` 写入，每次抛 "UPSERT not implemented for virtual table"，
 * 被调用方 try/catch 静默吞掉：`memory_vec` 表恒空、vec0 KNN 快路径自上线起
 * 从未生效（`vectorEngineActive` 显示 sqlite-vec 而检索实际全走 hybrid 兜底）。
 * 修复 = DELETE + INSERT（vec0 规范写法）。本文件即该缺陷的回归钉。
 */

import { describe, it, expect } from 'vitest';
import {
  AgentDatabase,
  SqliteMemoryStore,
  MEMORY_VEC_TABLE,
  upsertMemoryVector,
  searchMemoryVectors,
} from '@octopi-agent/engine/harness/memory/sqlite/index.js';
import type { EmbeddingProvider } from '@octopi-agent/engine/harness/memory/sqlite/embedding.js';

function fixedEmbed(vec: number[]): EmbeddingProvider {
  return {
    name: 'fixed-vec-mock',
    dimensions: vec.length,
    embed: async () => vec,
    embedBatch: async (texts) => texts.map(() => vec),
  };
}

describe('upsertMemoryVector（vec0 投影写入回归）', () => {
  it('store 后 vec 表落行、同 id 重写不重复、KNN 可命中', async () => {
    const vdb = await AgentDatabase.create({
      dbPath: ':memory:',
      sqliteVec: true,
      vectorDimensions: 4,
    });
    if (!vdb.sqliteVecEnabled) {
      vdb.close();
      return;
    }
    const vec = [0.1, 0.2, 0.3, 0.9];
    const store = new SqliteMemoryStore(vdb, {
      embeddingProvider: fixedEmbed(vec),
      vectorEngine: 'auto',
      minSimilarity: 0.3,
      autoCalibration: false,
    });
    const id = await store.store({
      type: 'fact',
      content: '向量投影条目',
      source: 's',
      confidence: 0.9,
      importance: 0.9,
      tags: [],
      status: 'active',
      channel: 'model_inference',
    });
    const count = (): number =>
      (vdb.raw.prepare(`SELECT COUNT(*) AS n FROM ${MEMORY_VEC_TABLE}`).get() as { n: number }).n;
    // 缺陷形态：ON CONFLICT 写入全数失败 → 行数恒 0
    expect(count()).toBe(1);

    // 同 id 重写（re-embed/upsert 复用路径）不得留重复行（vec0 无唯一约束，靠 DELETE 守）
    upsertMemoryVector(vdb.raw, id, vec);
    upsertMemoryVector(vdb.raw, id, vec);
    expect(count()).toBe(1);

    const hits = searchMemoryVectors(vdb.raw, vec, 5);
    expect(hits.map((h) => h.id)).toContain(id);
    vdb.close();
  });
});
