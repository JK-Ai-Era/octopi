/**
 * sqlite-vec 集成 — 可选原生向量索引
 *
 * 扩展未安装或加载失败时返回 false；降级/拒启语义由 loadSqliteVecOrDegrade 统一处理。
 * 向量同时冗余写入 memories.embedding（JSON），便于审计与引擎切换。
 */

/** 记忆向量虚拟表名 */
export const MEMORY_VEC_TABLE = 'memory_vec';

function enableExtensionLoading(db: any): void {
  if (typeof db.enableLoadExtension !== 'function') return;
  try {
    db.enableLoadExtension(true);
  } catch {
    // 打开时未设 allowExtension —— 后续 loadExtension 会失败并走 catch
  }
}

/**
 * 尝试加载 sqlite-vec 扩展到 node:sqlite 连接。
 *
 * @param db - node:sqlite DatabaseSync
 * @param extensionPath - 可选显式扩展路径；默认使用 npm 包内置二进制
 * @returns 是否加载成功
 */
export async function tryLoadSqliteVec(db: any, extensionPath?: string): Promise<boolean> {
  if (!db) return false;
  try {
    if (extensionPath) {
      if (typeof db.loadExtension !== 'function') return false;
      enableExtensionLoading(db);
      db.loadExtension(extensionPath);
      return true;
    }
    const mod: any = await import('sqlite-vec');
    const sqliteVec = mod.default ?? mod;
    // node:sqlite 不兼容 better-sqlite3 风格的 sqliteVec.load(db)
    if (typeof sqliteVec?.getLoadablePath === 'function' && typeof db.loadExtension === 'function') {
      enableExtensionLoading(db);
      db.loadExtension(sqliteVec.getLoadablePath());
      return true;
    }
    return false;
  } catch {
    // 扩展未安装或 SQLite ABI 不匹配：调用方退回 JS 检索
    return false;
  }
}

/**
 * 从 vec 虚拟表 DDL 里读出声明的维度。
 *
 * @param sql - `sqlite_master.sql` 原文
 * @returns 维度；无法识别时 null
 */
export function vecTableDimensions(sql: string | undefined): number | null {
  const m = /float\[(\d+)\]/i.exec(sql ?? '');
  return m ? Number(m[1]) : null;
}

/**
 * 现有 vec 表是否必须重建才能满足目标维度。
 *
 * vec0 的 `float[N]` 建表即固定，维度不同就只能 DROP+CREATE。把「要不要重建」
 * 与「怎么重建」分开，前者是纯判断，无需扩展即可测试。
 *
 * @param existingSql - 现有表的 `sqlite_master.sql`（表不存在时为 undefined）
 * @param dimensions - 目标维度
 * @returns true = 必须重建
 */
export function vecTableNeedsRebuild(
  existingSql: string | undefined,
  dimensions: number,
): boolean {
  const current = vecTableDimensions(existingSql);
  return current !== null && current !== dimensions;
}

/**
 * 确保记忆向量虚拟表存在且维度匹配。
 *
 * 维度变化（换向量模型）时 **重建** 该表：vec0 的 `float[N]` 是建表时固定的，
 * 旧表留着只会让新维度的写入全部失败。重建丢弃旧向量是正确代价——它们与新的
 * 查询向量本就不可比，`memories.embedding` 里的 JSON 文本仍然保留，由
 * backfillEmbeddings 按新签名重算。
 *
 * @returns 是否可用（建表/重建失败时 false，调用方据此决定降级或 fail-loud）
 */
export function ensureMemoryVecTable(db: any, dimensions: number): boolean {
  if (!db || !Number.isInteger(dimensions) || dimensions <= 0) return false;
  try {
    const row = db
      .prepare(`SELECT sql FROM sqlite_master WHERE type = 'table' AND name = ?`)
      .get(MEMORY_VEC_TABLE) as { sql?: string } | undefined;

    if (row?.sql && vecTableNeedsRebuild(row.sql, dimensions)) {
      db.exec(`DROP TABLE ${MEMORY_VEC_TABLE}`);
    } else if (row?.sql) {
      return true;
    }

    db.exec(`
      CREATE VIRTUAL TABLE IF NOT EXISTS ${MEMORY_VEC_TABLE} USING vec0(
        memory_id TEXT PRIMARY KEY,
        embedding float[${dimensions}] distance_metric=cosine
      );
    `);
    return true;
  } catch {
    return false;
  }
}

/** number[] → float32 blob（sqlite-vec MATCH 参数） */
export function toVecBlob(embedding: number[]): Buffer {
  const f32 = Float32Array.from(embedding);
  return Buffer.from(f32.buffer, f32.byteOffset, f32.byteLength);
}

/** float32 blob → number[] */
export function fromVecBlob(buf: Buffer | Uint8Array | null | undefined): number[] | null {
  if (!buf) return null;
  const u8 = buf instanceof Buffer ? new Uint8Array(buf.buffer, buf.byteOffset, buf.byteLength) : buf;
  if (u8.byteLength % 4 !== 0) return null;
  const f32 = new Float32Array(u8.buffer, u8.byteOffset, u8.byteLength / 4);
  return Array.from(f32);
}

/** 写入/覆盖一条记忆向量 */
export function upsertMemoryVector(db: any, memoryId: string, embedding: number[]): void {
  // vec0 虚拟表不支持 UPSERT/ON CONFLICT（sqlite-vec 限制），也不支持 UPDATE——
  // 等效 upsert 的规范写法是 DELETE + INSERT。两步非原子：中途失败最坏丢一条
  // 投影行（KNN 视为稀疏、hybrid 兜底），不损 memories 主数据。
  // 此前用 ON CONFLICT 写入导致**每次** upsert 抛 "UPSERT not implemented for
  // virtual table" 被调用方静默吞掉，vec0 KNN 路径从未真正生效（2026-12-07 修复）。
  db.prepare(`DELETE FROM ${MEMORY_VEC_TABLE} WHERE memory_id = ?`).run(memoryId);
  db.prepare(`INSERT INTO ${MEMORY_VEC_TABLE} (memory_id, embedding) VALUES (?, ?)`).run(
    memoryId,
    toVecBlob(embedding),
  );
}

/** 删除记忆向量 */
export function deleteMemoryVector(db: any, memoryId: string): void {
  try {
    db.prepare(`DELETE FROM ${MEMORY_VEC_TABLE} WHERE memory_id = ?`).run(memoryId);
  } catch {
    // 表不存在时忽略
  }
}

export interface VecSearchHit {
  id: string;
  distance: number;
}

/**
 * KNN 检索记忆 id。
 *
 * @param extraWhere - 额外过滤（须以 AND 开头，列前缀 m.）
 * @param extraParams - extraWhere 参数
 */
export function searchMemoryVectors(
  db: any,
  queryVec: number[],
  k: number,
  extraWhere = '',
  extraParams: unknown[] = [],
): VecSearchHit[] {
  const kk = Math.max(1, Math.floor(k));
  const sql = `
    SELECT m.id AS id, v.distance AS distance
    FROM (
      SELECT memory_id, distance
      FROM ${MEMORY_VEC_TABLE}
      WHERE embedding MATCH ?
        AND k = ?
    ) v
    JOIN memories m ON m.id = v.memory_id
    WHERE 1=1 ${extraWhere}
    ORDER BY v.distance ASC
  `;
  try {
    const rows = db.prepare(sql).all(toVecBlob(queryVec), kk, ...extraParams) as Array<{
      id: string;
      distance: number;
    }>;
    return rows.map((r) => ({ id: String(r.id), distance: Number(r.distance) }));
  } catch {
    return [];
  }
}

/**
 * 同步 memories.embedding 列到 vec 表（单条）。
 */
export function syncMemoryVectorFromBlob(db: any, memoryId: string, embeddingJson: string | null): boolean {
  if (!embeddingJson) return false;
  try {
    const parsed = JSON.parse(embeddingJson) as number[];
    if (!Array.isArray(parsed) || parsed.length === 0) return false;
    upsertMemoryVector(db, memoryId, parsed);
    return true;
  } catch {
    return false;
  }
}

/** sqlite-vec 加载请求（建库点选项；false = 显式不加载） */
export type SqliteVecOption = boolean | { extensionPath?: string; require?: boolean };

/**
 * vectorEngine 模式 → sqlite-vec 加载请求（配置边界单源换算；各 hop 只透传选项）。
 *
 * @param mode - 'auto'（默认）＝尝试加载、失败显式降级；'js'＝不加载；'sqlite-vec'＝必须加载成功
 * @param extensionPath - 可选显式扩展路径（缺省用 npm 包内置二进制）
 * @returns 加载请求；'js' 返回 false
 */
export function sqliteVecOption(
  mode?: 'auto' | 'js' | 'sqlite-vec',
  extensionPath?: string,
): SqliteVecOption {
  if (mode === 'js') return false;
  return { ...(extensionPath ? { extensionPath } : {}), require: mode === 'sqlite-vec' };
}

/**
 * 加载 sqlite-vec 并统一降级语义（所有建库点的唯一入口）。
 *
 * @param db - node:sqlite DatabaseSync
 * @param option - 加载请求（false / undefined = 不加载）
 * @param label - 库标签（用于错误/告警，如 'knowledge.db'）
 * @returns 是否加载成功
 * @throws `require` 且加载失败时抛 `sqlite_vec_load_failed`（fail-loud）
 */
export async function loadSqliteVecOrDegrade(
  db: unknown,
  option: SqliteVecOption | undefined,
  label: string,
): Promise<boolean> {
  if (option === false || option === undefined) return false;
  const extensionPath = typeof option === 'object' ? option.extensionPath : undefined;
  const required = typeof option === 'object' && option.require === true;
  const loaded = await tryLoadSqliteVec(db, extensionPath);
  if (!loaded) {
    if (required) {
      throw new Error(
        `sqlite_vec_load_failed: vectorEngine='sqlite-vec' but the sqlite-vec extension failed to load for ${label} — check the sqlite-vec npm package / models.embedding.sqliteVecExtensionPath`,
      );
    }
    // 显式降级（不静默）：大库会退化为 JS 邻桶扫描（docs/KNOWN-ISSUES.md）
    console.warn(
      `[octopi] ${label}: sqlite-vec unavailable — falling back to the JS vector path; large corpora will degrade`,
    );
  }
  return loaded;
}
