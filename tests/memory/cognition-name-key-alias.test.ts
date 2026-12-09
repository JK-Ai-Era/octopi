/**
 * OP-9R 9R-a：concepts.name_key 归一 + name+description 重嵌 + alias 物化表
 *
 * 验收锚点：
 * - name_key 物化 normName（SQLite LOWER() 折不了非 ASCII 的漏判根治）
 * - 写侧嵌入 = name+description（embedding_version=1）；存量按 version<1 补齐，可重入
 * - alias 真源 = concepts.aliases 列，concept_alias_keys 为物化索引（挂载/查询/合并同步）
 */

import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { AgentDatabase } from '../../packages/engine/src/harness/memory/sqlite/agent-db.js';
import {
  SqliteConceptGraph,
  conceptEmbeddingText,
} from '../../packages/engine/src/harness/memory/sqlite/cognition-store.js';
import type { EmbeddingProvider } from '../../packages/engine/src/harness/memory/sqlite/embedding.js';

function fakeEmbedding(): EmbeddingProvider & { texts: string[] } {
  const texts: string[] = [];
  return {
    name: 'fake',
    dimensions: 3,
    texts,
    async embed(text: string): Promise<number[]> {
      texts.push(text);
      return [1, 0, 0];
    },
    async embedBatch(batch: string[]): Promise<number[][]> {
      texts.push(...batch);
      return batch.map(() => [1, 0, 0]);
    },
  };
}

describe('OP-9R 9R-a：name_key 归一 / 重嵌 / alias 物化', () => {
  let db: AgentDatabase;
  beforeEach(async () => {
    db = await AgentDatabase.create({ dbPath: ':memory:' });
  });
  afterEach(() => {
    db?.close();
  });

  it('conceptEmbeddingText：name+description；空描述退化纯名', () => {
    expect(conceptEmbeddingText('工具调用 purpose', '每次调用须带 purpose')).toBe(
      '工具调用 purpose\n每次调用须带 purpose',
    );
    expect(conceptEmbeddingText('  工具  ', '  ')).toBe('工具');
    expect(conceptEmbeddingText('工具', null)).toBe('工具');
  });

  it('name_key 物化：Unicode 折叠变体判同名合并（SQLite LOWER 折不了非 ASCII 的根治）', async () => {
    const store = new SqliteConceptGraph(db);
    const a = await store.admitConcept({ name: 'CAFÉ 工具', kind: 'construct', supportCount: 2 });
    // 旧实现：SQLite LOWER('CAFÉ 工具')='cafÉ 工具' ≠ 参数 normName='café 工具' → 漏判成两个概念
    const b = await store.admitConcept({
      name: 'café 工具',
      kind: 'construct',
      supportCount: 2,
      memoryIds: ['m1'],
    });
    expect(b.action).toBe('merged');
    expect(b.id).toBe(a.id);
  });

  it('alias：提取随 admit 同步；挂载/归一查询/不存在概念', async () => {
    const store = new SqliteConceptGraph(db);
    const a = await store.admitConcept({
      name: '工具调用 purpose',
      kind: 'construct',
      supportCount: 2,
      aliases: ['purpose 参数'],
    });
    expect((await store.findByAliasKey('Purpose 参数'))?.id).toBe(a.id); // normName 归一命中
    expect(await store.attachAlias(a.id!, '工具调用目的参数', 'adjudicated')).toBe(true);
    expect((await store.findByAliasKey('工具调用目的参数'))?.id).toBe(a.id);
    expect(await store.attachAlias('cpt:不存在', 'x')).toBe(false);
  });

  it('合并路径同步 alias 物化（extract 并集）', async () => {
    const store = new SqliteConceptGraph(db);
    const a = await store.admitConcept({
      name: '概念C',
      kind: 'construct',
      supportCount: 2,
      aliases: ['别名1'],
    });
    const b = await store.admitConcept({
      name: '概念C',
      kind: 'construct',
      supportCount: 2,
      aliases: ['别名2'],
      memoryIds: ['m9'],
    });
    expect(b.action).toBe('merged');
    expect((await store.findByAliasKey('别名2'))?.id).toBe(a.id);
  });

  it('重嵌：legacy 行按 name+description 补齐；跑完幂等空转', async () => {
    const emb = fakeEmbedding();
    const store = new SqliteConceptGraph(db, { embeddingProvider: emb });
    const a = await store.admitConcept({
      name: '概念A',
      kind: 'construct',
      description: '描述A',
      supportCount: 2,
    });
    expect(emb.texts).toContain('概念A\n描述A'); // 写侧已新格式
    db.raw.prepare('UPDATE concepts SET embedding_version = 0 WHERE id = ?').run(a.id!);
    emb.texts.length = 0;
    expect(await store.reembedLegacyConcepts(10)).toBe(1);
    expect(emb.texts).toEqual(['概念A\n描述A']);
    expect(await store.reembedLegacyConcepts(10)).toBe(0); // 幂等：无遗留即零操作
  });

  it('重嵌失败条目不落版本（embedBatch 契约：空数组=失败）——留待下批', async () => {
    const emb = fakeEmbedding();
    emb.embedBatch = async (batch) => batch.map(() => [] as number[]);
    const store = new SqliteConceptGraph(db, { embeddingProvider: emb });
    const a = await store.admitConcept({ name: '概念B', kind: 'construct', supportCount: 2 });
    db.raw.prepare('UPDATE concepts SET embedding_version = 0 WHERE id = ?').run(a.id!);
    expect(await store.reembedLegacyConcepts(10)).toBe(0);
    const row = db.raw
      .prepare('SELECT embedding_version AS v FROM concepts WHERE id = ?')
      .get(a.id!) as { v: number };
    expect(row.v).toBe(0); // 仍属遗留，下批再试
  });

  it('迁移回填：name_key 置空 / alias 行清光后重新开库即物化（幂等）', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'octopi-namekey-'));
    const dbPath = join(dir, 'agent.db');
    try {
      const db1 = await AgentDatabase.create({ dbPath });
      const store = new SqliteConceptGraph(db1);
      const a = await store.admitConcept({
        name: '概念D',
        kind: 'construct',
        supportCount: 2,
        aliases: ['旧别名'],
      });
      db1.raw.prepare('UPDATE concepts SET name_key = NULL WHERE id = ?').run(a.id!);
      db1.raw.prepare('DELETE FROM concept_alias_keys WHERE concept_id = ?').run(a.id!);
      db1.close();

      const db2 = await AgentDatabase.create({ dbPath }); // 重开 = 真实迁移路径
      const store2 = new SqliteConceptGraph(db2);
      const row = db2.raw
        .prepare('SELECT name_key AS k FROM concepts WHERE id = ?')
        .get(a.id!) as { k: string };
      expect(row.k).toBe('概念d');
      expect((await store2.findByAliasKey('旧别名'))?.id).toBe(a.id);
      db2.close();
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  // ── 评审 F10 补测：旧库 ALTER / 损坏 JSON / 单行重嵌 / resolveMerge / 抛错 / 毒条目 ──

  it('旧库形态（无三新列）：重开走 ALTER 补列 + name_key 回填（评审 F10-1）', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'octopi-legacy-'));
    const dbPath = join(dir, 'agent.db');
    try {
      const { DatabaseSync } = await import('node:sqlite');
      const raw = new DatabaseSync(dbPath);
      raw.exec(`CREATE TABLE concepts (
        id TEXT PRIMARY KEY, name TEXT NOT NULL, kind TEXT NOT NULL DEFAULT 'construct',
        description TEXT, frequency INTEGER NOT NULL DEFAULT 1,
        memory_ids TEXT NOT NULL DEFAULT '[]', domain TEXT NOT NULL DEFAULT '[]',
        status TEXT NOT NULL DEFAULT 'shadow', embedding TEXT,
        created_at INTEGER NOT NULL, updated_at INTEGER NOT NULL
      )`);
      raw
        .prepare('INSERT INTO concepts (id, name, kind, created_at, updated_at) VALUES (?, ?, ?, ?, ?)')
        .run('cpt:legacy', 'Legacy概念', 'construct', 1, 1);
      raw.close();

      const db2 = await AgentDatabase.create({ dbPath });
      const cols = db2.raw.prepare('PRAGMA table_info(concepts)').all() as Array<{ name: string }>;
      const names = new Set(cols.map((c) => c.name));
      for (const c of ['name_key', 'embedding_version', 'aliases', 'description_history']) {
        expect(names.has(c)).toBe(true);
      }
      const row = db2.raw
        .prepare('SELECT name_key AS k, embedding_version AS v FROM concepts WHERE id = ?')
        .get('cpt:legacy') as { k: string; v: number };
      expect(row.k).toBe('legacy概念'); // normName 回填（SQLite LOWER 折不了非 ASCII）
      expect(row.v).toBe(0); // 旧向量=遗留，重嵌批补齐
      db2.close();
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it('损坏 aliases 列：attachAlias fail-loud 不覆盖（评审 F9）', async () => {
    const store = new SqliteConceptGraph(db);
    const a = await store.admitConcept({ name: '概念E', kind: 'construct', supportCount: 2 });
    db.raw.prepare('UPDATE concepts SET aliases = ? WHERE id = ?').run('{broken json', a.id!);
    await expect(store.attachAlias(a.id!, 'x')).rejects.toThrow(/corrupt/);
  });

  it('单行重嵌：definition 覆盖触发重嵌；无 provider 时版本归 0（评审 F2）', async () => {
    const emb = fakeEmbedding();
    const store = new SqliteConceptGraph(db, { embeddingProvider: emb });
    await store.admitConcept({ name: '概念F', kind: 'construct', description: '旧描述', supportCount: 2 });
    emb.texts.length = 0;
    const r = await store.admitConcept({
      name: '概念F',
      kind: 'construct',
      description: '新描述',
      supportCount: 2,
      birthChannel: 'definition',
      memoryIds: ['m2'],
    });
    expect(r.action).toBe('merged');
    expect(emb.texts).toContain('概念F\n新描述'); // 行级重嵌已触发

    const db2 = await AgentDatabase.create({ dbPath: ':memory:' });
    const store2 = new SqliteConceptGraph(db2); // 无 provider
    const b = await store2.admitConcept({ name: '概念G', kind: 'construct', description: 'd1', supportCount: 2 });
    db2.raw.prepare('UPDATE concepts SET embedding_version = 1 WHERE id = ?').run(b.id!);
    await store2.admitConcept({
      name: '概念G',
      kind: 'construct',
      description: 'd2',
      supportCount: 2,
      birthChannel: 'definition',
      memoryIds: ['m3'],
    });
    const row = db2.raw.prepare('SELECT embedding_version AS v FROM concepts WHERE id = ?').get(b.id!) as { v: number };
    expect(row.v).toBe(0); // 向量失效与 provider 有无解耦，交未来进程补
    db2.close();
  });

  it('resolveMerge：alias 索引同事务同步 + COALESCE 补空版本归零（评审 F1/F2）', async () => {
    const emb = fakeEmbedding();
    const store = new SqliteConceptGraph(db, { embeddingProvider: emb });
    await store.admitConcept({ name: '概念H', kind: 'construct', supportCount: 2, aliases: ['左别名'] });
    await store.admitConcept({
      name: '概念H',
      kind: 'method',
      supportCount: 2,
      description: '右描述',
      aliases: ['右别名'],
      memoryIds: ['m4'],
    });
    const cands = await store.listMergeCandidates();
    const cand = cands.find((c) => c.status === 'open');
    expect(cand).toBeDefined();
    emb.texts.length = 0;
    await store.resolveMerge(cand!.id, 'merge', { canonicalKind: 'construct' });
    // 裁决挂载路径的 alias 索引同步（旧实现此处漏——重启才自愈）
    expect((await store.findByAliasKey('右别名'))?.kind).toBe('construct');
    // COALESCE 补空 = 口径变更 → 行级重嵌（version 置 1，向量=新文本）
    expect(emb.texts).toContain('概念H\n右描述');
  });

  it('embedBatch 整体抛错：reembedLegacyConcepts 向上抛（handler 层降级兜底）（评审 F3/F10）', async () => {
    const emb = fakeEmbedding();
    emb.embedBatch = async () => {
      throw new Error('provider down');
    };
    const store = new SqliteConceptGraph(db, { embeddingProvider: emb });
    const a = await store.admitConcept({ name: '概念I', kind: 'construct', supportCount: 2 });
    db.raw.prepare('UPDATE concepts SET embedding_version = 0 WHERE id = ?').run(a.id!);
    await expect(store.reembedLegacyConcepts(10)).rejects.toThrow('provider down');
  });

  it('毒条目不阻塞队列：失败条目移出批次头部（评审 F4）', async () => {
    const emb = fakeEmbedding();
    let batchCount = 0;
    emb.embedBatch = async (batch) => {
      batchCount++;
      return batch.map(() => (batchCount === 1 ? [] : [1, 0, 0])); // 首批全失败
    };
    const store = new SqliteConceptGraph(db, { embeddingProvider: emb });
    const l1 = await store.admitConcept({ name: '概念L', kind: 'construct', supportCount: 2 });
    const l2 = await store.admitConcept({ name: '概念M', kind: 'construct', supportCount: 2 });
    // 钉住轮转队列顺序：两次 admit 可能落同一毫秒且 id 为随机 UUID 切片，
    // updated_at 相同则捞取序（ORDER BY updated_at ASC, id ASC）的 tiebreak 变随机——
    // L1/L2 的先发角色互换即红（实测 flaky）。显式拉开时间戳使「L1 先入队」确定。
    db.raw
      .prepare('UPDATE concepts SET embedding_version = 0, updated_at = ? WHERE id = ?')
      .run(1_000, l1.id!);
    db.raw
      .prepare('UPDATE concepts SET embedding_version = 0, updated_at = ? WHERE id = ?')
      .run(2_000, l2.id!);
    expect(await store.reembedLegacyConcepts(1)).toBe(0); // 捞 L1（最老）→ 失败 → bump 出队首
    expect(await store.reembedLegacyConcepts(1)).toBe(1); // 捞 L2 → 成功
    const rows = db.raw
      .prepare('SELECT id, embedding_version AS v FROM concepts ORDER BY id')
      .all() as Array<{ id: string; v: number }>;
    const vById = new Map(rows.map((r) => [r.id, r.v]));
    expect(vById.get(l1.id!)).toBe(0); // 失败条目留待后续批次
    expect(vById.get(l2.id!)).toBe(1);
  });
});
