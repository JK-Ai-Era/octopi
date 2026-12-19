/**
 * KnowledgeIndexStore — File 本位索引投影
 *
 * chunk/file 挂 file_id；logical path 在 Membership。
 * sourceId+path 的 API 保留为「Membership 视图」，内部按 identity 去重。
 */

import { randomUUID, createHash } from 'node:crypto';
import {
  tokenizeKeywordQuery,
  tokenizeKeywordDetail,
  scoreKeywordCoverage,
} from '../memory/sqlite/keyword-search.js';
import { KnowledgeDatabase } from './db.js';
import { KnowledgeFts } from './fts.js';
import { vectorBucket } from './vector-ann.js';
import { toVecBlob } from '../memory/sqlite/sqlite-vec.js';
import { asChunkId, asSourceId } from './types.js';
import type { KnowledgeChunkId, KnowledgeSourceId } from './types.js';
import type { KnowledgeChunkDraft } from './adapters.js';
import { normalizePathLexical, realIdentitySync } from './file-identity.js';

const EMBEDDABLE_WHERE =
  "(f.adapter_id IS NULL OR f.adapter_id NOT IN ('code-tree'))";

/** B+ 匹配语义分界：2–3 字符纯 ASCII 字母数字词用词边界，其余用子串（语义细节见 search 兜底注释）。 */
const SUBSTRING_FALLBACK_MIN_CHARS = 4; // 3 字符（api/db）碰撞面大需边界保护；≥4 起子词召回价值高于碰撞成本

/**
 * weak-only 命中的绝对相关性地板（scoreKeywordCoverage 口径）。
 * 中文长段查询靠二元组重叠召回是本义（「会话签名校验」须命中「校验会话签名」，4/5 重叠 ≈ 0.57），
 * 但 1–2 个虚词二元组擦边是噪音（≈ 0.14–0.29）——界线 0.3。
 */
const WEAK_ONLY_SCORE_FLOOR = 0.3;

/** B+ 分类单源：该 token 是否走词边界语义（兜底 SQL 子句与 JS 判定共用，防语义漂移）。 */
function isBoundaryToken(token: string): boolean {
  return token.length < SUBSTRING_FALLBACK_MIN_CHARS && /^[a-z0-9]+$/.test(token);
}

/** B+ 语义命中判定：token 是否命中 text/path（与兜底 SQL 子句同源的边界/子串语义）。 */
function tokenMatchesBPlus(token: string, text: string, path: string): boolean {
  const t = token.toLowerCase();
  const textL = text.toLowerCase();
  const pathL = path.toLowerCase();
  if (isBoundaryToken(token)) {
    const boundary = new RegExp(`(^|[^a-z0-9])${t}([^a-z0-9]|$)`);
    return boundary.test(textL) || boundary.test(pathL);
  }
  return textL.includes(t) || pathL.includes(t);
}

export interface IndexedFileRecord {
  id: string;
  sourceId: KnowledgeSourceId | string;
  path: string;
  contentHash: string;
  size: number;
  mtime: number;
  adapterId: string | null;
  status: 'indexed' | 'indexing' | 'skipped' | 'error';
  error?: string;
  chunkCount: number;
  indexedAt: number;
  externalUrl?: string;
  etag?: string;
  lastModified?: string;
}

export interface ChunkHit {
  chunkId: KnowledgeChunkId;
  sourceId: KnowledgeSourceId | string;
  path: string;
  ordinal: number;
  text: string;
  startLine: number;
  endLine: number;
  score: number;
  /** 共享 File 的全部可见绑定 */
  sourceIds?: string[];
  /** sourceId → logical path */
  logicalPaths?: Record<string, string>;
}

function defaultIdentityKey(path: string): string {
  try {
    return `path:${normalizePathLexical(path)}`;
  } catch {
    return `path:${path.replace(/\\/g, '/')}`;
  }
}

function rowToFile(row: Record<string, unknown>): IndexedFileRecord {
  return {
    id: String(row.id),
    sourceId: asSourceId(String(row.source_id ?? row.membership_source_id ?? '')),
    path: String(row.logical_path ?? row.path ?? ''),
    contentHash: String(row.content_hash ?? ''),
    size: Number(row.size ?? 0),
    mtime: Number(row.mtime ?? 0),
    adapterId: row.adapter_id == null ? null : String(row.adapter_id),
    status: String(row.status) as IndexedFileRecord['status'],
    error: row.error == null ? undefined : String(row.error),
    chunkCount: Number(row.chunk_count ?? 0),
    indexedAt: Number(row.indexed_at ?? 0),
    externalUrl: row.external_url == null ? undefined : String(row.external_url),
    etag: row.etag == null ? undefined : String(row.etag),
    lastModified: row.last_modified == null ? undefined : String(row.last_modified),
  };
}

export class KnowledgeIndexStore {
  private readonly fts: KnowledgeFts;
  private ftsBackfillPromise: Promise<number> | null = null;
  private vecTableReady = false;
  /** 同 File 写序（upsert ∥ purge）：键 = identity_key */
  private readonly writeLocks = new Map<string, Promise<unknown>>();
  /** 大库 COUNT 短 TTL：UI 轮询 / jobControl 不必每请求全表 JOIN */
  private readonly statsCache = new Map<string, { at: number; value: unknown }>();
  private static readonly STATS_TTL_MS = 1_000;
  /**
   * 当前向量空间签名（见 embeddingSignature）；null = 不启用签名过滤。
   *
   * 写入时记入 `signature` 列；检索只认同签名；签名不符的 chunk 被视为
   * 「缺向量」进入重嵌队列——换模型/端点/维度后必须重算，否则新旧向量会被
   * 放在同一次余弦比较里，检索结果失真。
   */
  private readonly embeddingSignature: string | null;

  constructor(
    private readonly db: KnowledgeDatabase,
    options?: {
      /** 当前向量空间签名；缺省取 embeddingProvider.signature */
      embeddingSignature?: string | null;
      /** 仅用于推导签名（索引本身不调 provider） */
      embeddingProvider?: import('../memory/sqlite/embedding.js').EmbeddingProvider | null;
    },
  ) {
    this.fts = new KnowledgeFts(db);
    this.embeddingSignature =
      options?.embeddingSignature !== undefined
        ? options.embeddingSignature
        : (options?.embeddingProvider?.signature ?? null);
  }

  /** 设置一次签名过滤开关（Worker 侧按 boot 配置注入） */
  get signature(): string | null {
    return this.embeddingSignature;
  }

  /**
   * 签名过滤片段（作用于 `knowledge_chunk_embeddings e` 的列）。
   *
   * @returns ` AND e.signature = ?`，签名未启用时为空串
   */
  private signatureFilterSql(): string {
    return this.embeddingSignature ? ' AND e.signature = ?' : '';
  }

  private signatureFilterParams(): unknown[] {
    return this.embeddingSignature ? [this.embeddingSignature] : [];
  }

  private cached<T>(key: string, compute: () => T): T {
    const now = Date.now();
    const hit = this.statsCache.get(key);
    if (hit && now - hit.at < KnowledgeIndexStore.STATS_TTL_MS) return hit.value as T;
    const value = compute();
    this.statsCache.set(key, { at: now, value });
    return value;
  }

  /** 统计缓存显式失效（签名切换后必须调用，否则 UI 仍显示旧覆盖） */
  invalidateStatsCache(): void {
    this.statsCache.clear();
  }

  /**
   * 按 File identity 串行写（upsert / purge）。
   * purge 在 dropChunks 让出窗口内与 upsert 交错会留下孤儿 FTS / 悬空 membership。
   */
  private async withFileWriteLock<T>(key: string, fn: () => Promise<T>): Promise<T> {
    const prev = this.writeLocks.get(key) ?? Promise.resolve();
    const run = prev.then(() => fn());
    const tail = run.then(
      () => undefined,
      () => undefined,
    );
    this.writeLocks.set(key, tail);
    try {
      return await run;
    } finally {
      if (this.writeLocks.get(key) === tail) this.writeLocks.delete(key);
    }
  }

  get ftsAvailable(): boolean {
    return this.fts.available;
  }

  get ftsBackfillRunning(): boolean {
    return this.ftsBackfillPromise != null;
  }

  ensureFtsBackfill(): Promise<number> {
    if (!this.fts.available) return Promise.resolve(0);
    if (this.ftsBackfillPromise) return this.ftsBackfillPromise;
    const n = (
      this.db.raw.prepare('SELECT COUNT(*) AS n FROM knowledge_chunks').get() as { n: number }
    ).n;
    const ftsN = (
      this.db.raw.prepare('SELECT COUNT(*) AS n FROM knowledge_chunks_fts').get() as { n: number }
    ).n;
    if (n === 0 || ftsN > 0) return Promise.resolve(0);
    this.ftsBackfillPromise = this.fts
      .rebuildFromChunksAsync()
      .catch(() => 0)
      .finally(() => {
        this.ftsBackfillPromise = null;
      });
    return this.ftsBackfillPromise;
  }

  /** 解析或创建 File（identity 去重）+ Membership */
  private resolveFile(
    sourceId: string,
    path: string,
    meta: { identityKey?: string; size?: number; mtime?: number; tenantId?: string },
  ): string {
    const identityKey = meta.identityKey ?? defaultIdentityKey(path);
    const tenant = meta.tenantId ?? 'default';
    const now = Date.now();
    let row = this.db.raw
      .prepare('SELECT id, size, mtime FROM knowledge_files WHERE tenant_id = ? AND identity_key = ?')
      .get(tenant, identityKey) as { id: string; size: number; mtime: number } | undefined;
    if (!row) {
      const id = `kf_${randomUUID().slice(0, 12)}`;
      this.db.raw
        .prepare(
          `INSERT INTO knowledge_files
             (id, tenant_id, identity_key, size, mtime, content_hash, status, chunk_count, indexed_at)
           VALUES (?, ?, ?, ?, ?, NULL, 'pending', 0, ?)`,
        )
        .run(id, tenant, identityKey, meta.size ?? 0, meta.mtime ?? 0, now);
      row = { id, size: meta.size ?? 0, mtime: meta.mtime ?? 0 };
    } else if (
      (meta.size != null && meta.size !== row.size) ||
      (meta.mtime != null && meta.mtime !== row.mtime)
    ) {
      this.db.raw
        .prepare('UPDATE knowledge_files SET size = ?, mtime = ? WHERE id = ?')
        .run(meta.size ?? row.size, meta.mtime ?? row.mtime, row.id);
    }
    const logical = path.replace(/\\/g, '/');
    this.db.raw
      .prepare(
        `INSERT INTO knowledge_memberships (source_id, file_id, logical_path, created_at)
         VALUES (?, ?, ?, ?)
         ON CONFLICT(source_id, logical_path) DO UPDATE SET file_id = excluded.file_id`,
      )
      .run(sourceId, row.id, logical, now);
    return row.id;
  }

  /** 按 identity_key 查已有 File（不建行）；供 job 入队绑定 file_id */
  findFileIdByIdentity(identityKey: string, tenantId = 'default'): string | null {
    const row = this.db.raw
      .prepare('SELECT id FROM knowledge_files WHERE tenant_id = ? AND identity_key = ?')
      .get(tenantId, identityKey) as { id: string } | undefined;
    return row?.id ?? null;
  }

  /** 只挂 Membership（共享 File：已有 parse 在途时补认领，禁止双 parse） */
  attachMembership(sourceId: string, fileId: string, path: string): void {
    const logical = path.replace(/\\/g, '/');
    this.db.raw
      .prepare(
        `INSERT INTO knowledge_memberships (source_id, file_id, logical_path, created_at)
         VALUES (?, ?, ?, ?)
         ON CONFLICT(source_id, logical_path) DO UPDATE SET file_id = excluded.file_id`,
      )
      .run(sourceId, fileId, logical, Date.now());
  }

  /**
   * 替换文件索引。chunk/FTS **分批**写入并让出事件循环，
   * 大 xlsx 数千 chunk 不得整文件一个同步事务堵死 Service。
   *
   * 语义：旧 chunk 先清；`status='indexing'` 直到全部批次落库后才 `indexed`。
   * 检索不认 `indexing`（半成品）。批次失败/中止会清掉 partial chunks，
   * 并留在 `indexing`（chunk_count=0）供 gap 扫描重试——不得把半成品标成 `error`
   * 而让 partial 变得可搜。
   */
  async upsertFile(
    input: {
      sourceId: KnowledgeSourceId | string;
      path: string;
      contentHash: string;
      size: number;
      mtime: number;
      adapterId: string;
      chunks: KnowledgeChunkDraft[];
      identityKey?: string;
      externalUrl?: string;
      etag?: string;
      lastModified?: string;
    },
    opts?: { batchSize?: number; signal?: AbortSignal },
  ): Promise<IndexedFileRecord> {
    const lockKey = input.identityKey ?? defaultIdentityKey(input.path);
    return this.withFileWriteLock(lockKey, async () => {
      return this.upsertFileLocked(input, opts);
    });
  }

  private async upsertFileLocked(
    input: {
      sourceId: KnowledgeSourceId | string;
      path: string;
      contentHash: string;
      size: number;
      mtime: number;
      adapterId: string;
      chunks: KnowledgeChunkDraft[];
      identityKey?: string;
      externalUrl?: string;
      etag?: string;
      lastModified?: string;
    },
    opts?: { batchSize?: number; signal?: AbortSignal },
  ): Promise<IndexedFileRecord> {
    const now = Date.now();
    // 小批量 + 批间让出：200/批 的 FTS 写在 8 文件并发 parse 时仍会长时间占住 Engine
    const batchSize = Math.max(20, opts?.batchSize ?? 50);
    const signal = opts?.signal;
    const fileId = this.resolveFile(String(input.sourceId), input.path, {
      identityKey: input.identityKey,
      size: input.size,
      mtime: input.mtime,
    });

    if (signal?.aborted) {
      await this.markUpsertIncomplete(fileId, 'aborted');
      throw new Error('aborted');
    }

    // 旧索引作废（含 embeddings/FTS/vec）— 分批让出，禁止同步连环 DELETE 冻住 Engine
    {
      const oldIds = (
        this.db.raw
          .prepare('SELECT id FROM knowledge_chunks WHERE file_id = ?')
          .all(fileId) as Array<{ id: string }>
      ).map((r) => r.id);
      await this.dropChunksAsync(oldIds);
      this.db.raw.exec('BEGIN');
      try {
        this.db.raw.prepare('DELETE FROM knowledge_chunks WHERE file_id = ?').run(fileId);
        this.db.raw
          .prepare(
            `UPDATE knowledge_files
             SET content_hash = ?, size = ?, mtime = ?, adapter_id = ?,
                 status = 'indexing', error = NULL, chunk_count = 0, indexed_at = ?,
                 external_url = ?, etag = ?, last_modified = ?
             WHERE id = ?`,
          )
          .run(
            input.contentHash,
            input.size,
            input.mtime,
            input.adapterId,
            now,
            input.externalUrl ?? null,
            input.etag ?? null,
            input.lastModified ?? null,
            fileId,
          );
        this.db.raw.exec('COMMIT');
      } catch (err) {
        try {
          this.db.raw.exec('ROLLBACK');
        } catch {
          // 以原异常为准
        }
        throw err;
      }
    }

    for (let offset = 0; offset < input.chunks.length; offset += batchSize) {
      if (signal?.aborted) {
        await this.markUpsertIncomplete(fileId, 'aborted');
        throw new Error('aborted');
      }
      const batch = input.chunks.slice(offset, offset + batchSize);
      this.db.raw.exec('BEGIN');
      try {
        const insertChunk = this.db.raw.prepare(
          `INSERT INTO knowledge_chunks (id, file_id, ordinal, text, start_line, end_line)
           VALUES (?, ?, ?, ?, ?, ?)`,
        );
        const ftsRows: Array<{ id: string; text: string; path?: string; toks?: string }> = [];
        for (const c of batch) {
          const cid = `kc_${randomUUID().slice(0, 12)}`;
          insertChunk.run(cid, fileId, c.ordinal, c.text, c.startLine, c.endLine);
          ftsRows.push({
            id: cid,
            text: c.text,
            path: input.path,
            ...(c.ftsToks != null ? { toks: c.ftsToks } : {}),
          });
        }
        this.fts.upsertMany(ftsRows);
        this.db.raw.exec('COMMIT');
      } catch (err) {
        try {
          this.db.raw.exec('ROLLBACK');
        } catch {
          // 以原异常为准
        }
        const message = err instanceof Error ? err.message : String(err);
        await this.markUpsertIncomplete(fileId, message);
        throw err;
      }
      if (offset + batchSize < input.chunks.length) {
        await new Promise<void>((r) => setImmediate(r));
      }
    }

    if (signal?.aborted) {
      await this.markUpsertIncomplete(fileId, 'aborted');
      throw new Error('aborted');
    }

    this.db.raw
      .prepare(
        `UPDATE knowledge_files
         SET status = 'indexed', error = NULL, chunk_count = ?, indexed_at = ?
         WHERE id = ?`,
      )
      .run(input.chunks.length, now, fileId);
    this.invalidateStatsCache();

    return {
      id: fileId,
      sourceId: input.sourceId,
      path: input.path,
      contentHash: input.contentHash,
      size: input.size,
      mtime: input.mtime,
      adapterId: input.adapterId,
      status: 'indexed',
      chunkCount: input.chunks.length,
      indexedAt: now,
      externalUrl: input.externalUrl,
      etag: input.etag,
      lastModified: input.lastModified,
    };
  }

  /**
   * 半写入收尾：清掉已落地的 partial chunks，回到可重试的 `indexing`。
   * 不得标成 `error`——error 行上的 partial 会被检索捞出。
   */
  private async markUpsertIncomplete(fileId: string, message: string): Promise<void> {
    try {
      const ids = (
        this.db.raw
          .prepare('SELECT id FROM knowledge_chunks WHERE file_id = ?')
          .all(fileId) as Array<{ id: string }>
      ).map((r) => r.id);
      await this.dropChunksAsync(ids);
      this.db.raw.exec('BEGIN');
      this.db.raw.prepare('DELETE FROM knowledge_chunks WHERE file_id = ?').run(fileId);
      this.db.raw
        .prepare(
          `UPDATE knowledge_files
           SET status = 'indexing', chunk_count = 0, error = ?, indexed_at = ?
           WHERE id = ?`,
        )
        .run(message, Date.now(), fileId);
      this.db.raw.exec('COMMIT');
    } catch {
      try {
        this.db.raw.exec('ROLLBACK');
      } catch {
        // 清理失败时至少保证调用方仍看到原异常；半成品由 gap 扫描按 indexing 重做
      }
    }
  }

  markFileSkipped(
    sourceId: KnowledgeSourceId | string,
    path: string,
    reason: string,
    size?: number,
    identityKey?: string,
  ): void {
    this.markFileNonIndexed(sourceId, path, 'skipped', reason, size, identityKey);
  }

  markFileError(
    sourceId: KnowledgeSourceId | string,
    path: string,
    error: string,
    size?: number,
    identityKey?: string,
  ): void {
    this.markFileNonIndexed(sourceId, path, 'error', error, size, identityKey);
  }

  /**
   * 标记 skipped/error — **不删** 已有 chunks。
   * 若已有 membership，只改状态；**不得**用 path-identity 新建 File 顶掉带 chunk 的行。
   */
  private markFileNonIndexed(
    sourceId: KnowledgeSourceId | string,
    path: string,
    status: 'skipped' | 'error',
    detail: string,
    size?: number,
    identityKey?: string,
  ): void {
    const logical = path.replace(/\\/g, '/');
    const existing = this.db.raw
      .prepare(
        `SELECT file_id FROM knowledge_memberships WHERE source_id = ? AND logical_path = ?`,
      )
      .get(String(sourceId), logical) as { file_id: string } | undefined;
    if (existing?.file_id) {
      this.db.raw
        .prepare('UPDATE knowledge_files SET status = ?, error = ?, indexed_at = ? WHERE id = ?')
        .run(status, detail, Date.now(), existing.file_id);
      return;
    }
    // 优先真实 identity（win:/unix:），避免 path: 与成功路径分裂出零认领行
    const fileId = this.resolveFile(String(sourceId), path, { size, identityKey });
    this.db.raw
      .prepare('UPDATE knowledge_files SET status = ?, error = ?, indexed_at = ? WHERE id = ?')
      .run(status, detail, Date.now(), fileId);
  }

  /**
   * 清零认领的 path: 降级 File（错误路径与成功路径 identity 分裂残留）。
   *
   * @returns 删除的 File 行数
   */
  purgeOrphanPathIdentityFiles(): number {
    const res = this.db.raw
      .prepare(
        `DELETE FROM knowledge_files
         WHERE identity_key LIKE 'path:%'
           AND NOT EXISTS (
             SELECT 1 FROM knowledge_memberships m WHERE m.file_id = knowledge_files.id
           )`,
      )
      .run();
    return Number(res.changes ?? 0);
  }

  isFresh(sourceId: KnowledgeSourceId | string, path: string, contentHash: string): boolean {
    const logical = path.replace(/\\/g, '/');
    const row = this.db.raw
      .prepare(
        `SELECT f.content_hash AS content_hash, f.chunk_count AS chunk_count
         FROM knowledge_memberships m
         JOIN knowledge_files f ON f.id = m.file_id
         WHERE m.source_id = ? AND m.logical_path = ? AND f.status <> 'indexing'`,
      )
      .get(String(sourceId), logical) as
      | { content_hash?: string; chunk_count?: number }
      | undefined;
    return row?.content_hash === contentHash && (row?.chunk_count ?? 0) > 0;
  }

  /**
   * 内容 hash 未变但磁盘 stat 变化（touch / 同内容重写）：只刷新 size/mtime。
   *
   * 不重切块、不丢向量；缺此更新时，变更检测会把「mtime 变、内容未变」
   * 当成持续变更反复入队 parse。
   */
  touchFileStat(
    sourceId: KnowledgeSourceId | string,
    path: string,
    size: number,
    mtime: number,
  ): void {
    const logical = path.replace(/\\/g, '/');
    const row = this.db.raw
      .prepare(
        `SELECT f.id AS id, f.size AS size, f.mtime AS mtime
         FROM knowledge_memberships m
         JOIN knowledge_files f ON f.id = m.file_id
         WHERE m.source_id = ? AND m.logical_path = ?`,
      )
      .get(String(sourceId), logical) as
      | { id: string; size: number; mtime: number }
      | undefined;
    if (!row) return;
    if (row.size === size && row.mtime === mtime) return;
    this.db.raw
      .prepare('UPDATE knowledge_files SET size = ?, mtime = ? WHERE id = ?')
      .run(size, mtime, row.id);
  }

  invalidateFileForReparse(
    sourceId: KnowledgeSourceId | string,
    path: string,
  ): void {
    const logical = path.replace(/\\/g, '/');
    const row = this.db.raw
      .prepare(
        `SELECT file_id FROM knowledge_memberships WHERE source_id = ? AND logical_path = ?`,
      )
      .get(String(sourceId), logical) as { file_id: string } | undefined;
    if (!row) return;
    this.db.raw
      .prepare(`UPDATE knowledge_files SET content_hash = '' WHERE id = ?`)
      .run(row.file_id);
  }

  getFile(sourceId: KnowledgeSourceId | string, path: string): IndexedFileRecord | null {
    const logical = path.replace(/\\/g, '/');
    const row = this.db.raw
      .prepare(
        `SELECT f.*, m.source_id AS membership_source_id, m.logical_path AS logical_path
         FROM knowledge_memberships m
         JOIN knowledge_files f ON f.id = m.file_id
         WHERE m.source_id = ? AND m.logical_path = ?`,
      )
      .get(String(sourceId), logical) as Record<string, unknown> | undefined;
    return row ? rowToFile(row) : null;
  }

  listFiles(sourceId: KnowledgeSourceId | string): IndexedFileRecord[] {
    const rows = this.db.raw
      .prepare(
        `SELECT f.*, m.source_id AS membership_source_id, m.logical_path AS logical_path
         FROM knowledge_memberships m
         JOIN knowledge_files f ON f.id = m.file_id
         WHERE m.source_id = ? ORDER BY m.logical_path`,
      )
      .all(String(sourceId)) as Array<Record<string, unknown>>;
    return rows.map(rowToFile);
  }

  listFilesPaged(
    sourceId: KnowledgeSourceId | string,
    opts?: {
      status?: 'indexed' | 'skipped' | 'error' | 'all';
      ext?: string;
      q?: string;
      page?: number;
      pageSize?: number;
    },
  ): {
    items: Array<IndexedFileRecord & { ext: string }>;
    total: number;
    page: number;
    pageSize: number;
    statusCounts: { indexed: number; skipped: number; error: number };
    extCounts: Array<{ ext: string; n: number }>;
  } {
    const pageSize = Math.max(1, Math.min(200, opts?.pageSize ?? 50));
    const page = Math.max(1, opts?.page ?? 1);
    const status = opts?.status && opts.status !== 'all' ? opts.status : null;
    const ext =
      opts?.ext && opts.ext !== 'all'
        ? opts.ext.replace(/^\./, '').toLowerCase()
        : null;
    const q = opts?.q?.trim().toLowerCase() || null;

    // SQL 过滤 + LIMIT/OFFSET：禁止全量拉表再在内存分页（1k+ 文件时 UI 轮询会拖垮 Engine/回包）
    const where: string[] = ['m.source_id = ?'];
    const params: Array<string | number> = [String(sourceId)];
    if (status) {
      where.push('f.status = ?');
      params.push(status);
    }
    if (ext) {
      where.push("LOWER(m.logical_path) LIKE ? ESCAPE '\\'");
      params.push(`%.${ext.replace(/[\\%_]/g, (c) => `\\${c}`)}`);
    }
    if (q) {
      where.push("LOWER(m.logical_path) LIKE ? ESCAPE '\\'");
      params.push(`%${q.replace(/[\\%_]/g, (c) => `\\${c}`)}%`);
    }
    const whereSql = where.join(' AND ');

    const totalRow = this.db.raw
      .prepare(
        `SELECT COUNT(*) AS n FROM knowledge_memberships m
         JOIN knowledge_files f ON f.id = m.file_id
         WHERE ${whereSql}`,
      )
      .get(...params) as { n: number };

    const rows = this.db.raw
      .prepare(
        `SELECT f.*, m.source_id AS membership_source_id, m.logical_path AS logical_path
         FROM knowledge_memberships m
         JOIN knowledge_files f ON f.id = m.file_id
         WHERE ${whereSql}
         ORDER BY m.logical_path
         LIMIT ? OFFSET ?`,
      )
      .all(...params, pageSize, (page - 1) * pageSize) as Array<Record<string, unknown>>;

    // counts 走 SQL 聚合：禁止把整源 logical_path 拉进 JS 再计数（UI 每页轮询会打满 Engine）
    const statusCounts = { indexed: 0, skipped: 0, error: 0 };
    const statusRows = this.db.raw
      .prepare(
        `SELECT f.status AS status, COUNT(*) AS n
         FROM knowledge_memberships m
         JOIN knowledge_files f ON f.id = m.file_id
         WHERE m.source_id = ?
         GROUP BY f.status`,
      )
      .all(String(sourceId)) as Array<{ status: string; n: number }>;
    for (const r of statusRows) {
      if (r.status === 'indexed' || r.status === 'skipped' || r.status === 'error') {
        statusCounts[r.status] = Number(r.n ?? 0);
      }
    }

    // ext：basename → 后缀（目录名带点不影响）；JSON split 规避 SQLite 无 rsplit
    const extRows = this.db.raw
      .prepare(
        `SELECT lower(ext) AS ext, COUNT(*) AS n FROM (
           SELECT
             CASE
               WHEN instr(name, '.') = 0 OR name IS NULL THEN ''
               ELSE json_extract('["' || replace(name, '.', '","') || '"]', '$[#-1]')
             END AS ext
           FROM (
             SELECT
               json_extract(
                 '["' || replace(replace(COALESCE(m.logical_path, ''), char(92), '","'), '/', '","') || '"]',
                 '$[#-1]'
               ) AS name
             FROM knowledge_memberships m
             WHERE m.source_id = ?
           )
         )
         WHERE ext IS NOT NULL AND ext != ''
         GROUP BY ext`,
      )
      .all(String(sourceId)) as Array<{ ext: string; n: number }>;
    const extCounts = extRows
      .filter((r) => r.ext)
      .map((r) => ({ ext: r.ext, n: Number(r.n ?? 0) }));

    const items = rows.map((row) => {
      const f = rowToFile(row);
      const extName = f.path.includes('.')
        ? (f.path.split('.').pop() ?? '').toLowerCase()
        : '';
      return { ...f, ext: extName };
    });
    return {
      items,
      total: Number(totalRow?.n ?? 0),
      page,
      pageSize,
      statusCounts,
      extCounts,
    };
  }

  listFilePathsFiltered(
    sourceId: KnowledgeSourceId | string,
    filter?: { status?: string; ext?: string; max?: number },
  ): string[] {
    const rows = this.db.raw
      .prepare(
        `SELECT m.logical_path AS path, f.status AS status
         FROM knowledge_memberships m
         JOIN knowledge_files f ON f.id = m.file_id
         WHERE m.source_id = ? ORDER BY m.logical_path`,
      )
      .all(String(sourceId)) as Array<{ path: string; status: string }>;
    let out = rows.map((r) => r.path);
    if (filter?.status) {
      out = rows.filter((r) => r.status === filter.status).map((r) => r.path);
    }
    if (filter?.ext && filter.ext !== 'all') {
      const ext = filter.ext.replace(/^\./, '').toLowerCase();
      out = out.filter((p) => p.toLowerCase().endsWith(`.${ext}`));
    }
    if (filter?.max != null) out = out.slice(0, filter.max);
    return out;
  }

  /**
   * Membership 视图解析：query 的 logical 形态 → 该真实文件在本 source 下的全部 logical_path。
   * 快路径字面命中；未命中再按真实文件身份（realpath）比对——symlink / `/var`↔`/private/var`
   * 别名视为同一 path（合规 purge 不得因路径形态不同而漏删）。
   *
   * @param sourceId - 源 id
   * @param logical - 查询路径（已 slash 归一）
   * @returns 命中的存储字面 logical_path 列表（可能含多种拼写形态）
   */
  private resolveMembershipPaths(sourceId: string, logical: string): string[] {
    const exact = this.db.raw
      .prepare(
        `SELECT logical_path FROM knowledge_memberships WHERE source_id = ? AND logical_path = ?`,
      )
      .all(sourceId, logical) as Array<{ logical_path: string }>;
    if (exact.length > 0) return [...new Set(exact.map((r) => r.logical_path))];
    const queryReal = realIdentitySync(logical);
    if (queryReal === null) return [];
    const rows = this.db.raw
      .prepare('SELECT DISTINCT logical_path FROM knowledge_memberships WHERE source_id = ?')
      .all(sourceId) as Array<{ logical_path: string }>;
    const cache = new Map<string, string | null>();
    return rows
      .filter((r) => {
        let id = cache.get(r.logical_path);
        if (id === undefined) {
          id = realIdentitySync(r.logical_path);
          cache.set(r.logical_path, id);
        }
        return id !== null && id === queryReal;
      })
      .map((r) => r.logical_path);
  }

  /**
   * 解绑 path；File 仅在零认领时 purge（单文件同步语义，供测试/轻量路径）。
   * 按真实文件身份匹配（见 resolveMembershipPaths）。
   *
   * @returns 实际解绑的存储字面 logical_path（供 hit log 按真实字面清痕）
   */
  removeFile(sourceId: KnowledgeSourceId | string, path: string): string[] {
    const logical = path.replace(/\\/g, '/');
    const matched = this.resolveMembershipPaths(String(sourceId), logical);
    if (matched.length === 0) return [];
    const fileIds = new Set<string>();
    for (const stored of matched) {
      const row = this.db.raw
        .prepare(
          `SELECT file_id FROM knowledge_memberships WHERE source_id = ? AND logical_path = ?`,
        )
        .get(String(sourceId), stored) as { file_id: string } | undefined;
      if (row) fileIds.add(row.file_id);
      this.db.raw
        .prepare('DELETE FROM knowledge_memberships WHERE source_id = ? AND logical_path = ?')
        .run(String(sourceId), stored);
    }
    for (const fileId of fileIds) {
      const n = (
        this.db.raw
          .prepare('SELECT COUNT(*) AS n FROM knowledge_memberships WHERE file_id = ?')
          .get(fileId) as { n: number }
      ).n;
      if (n === 0) this.purgeFileRow(fileId);
    }
    return matched;
  }

  /**
   * 解绑 path + 可能的 purge（异步让出）。
   * 单文件 purge 也可能删数千 chunk——必须让出，否则 Engine 调度不了 HTTP 回包。
   *
   * @returns 实际解绑的存储字面 logical_path（供 hit log 按真实字面清痕）
   */
  async removeFileAsync(
    sourceId: KnowledgeSourceId | string,
    path: string,
    opts?: { yieldEvery?: number },
  ): Promise<string[]> {
    const logical = path.replace(/\\/g, '/');
    const matched = this.resolveMembershipPaths(String(sourceId), logical);
    if (matched.length === 0) return [];
    const fileIds = new Set<string>();
    for (const stored of matched) {
      const row = this.db.raw
        .prepare(
          `SELECT file_id FROM knowledge_memberships WHERE source_id = ? AND logical_path = ?`,
        )
        .get(String(sourceId), stored) as { file_id: string } | undefined;
      if (row) fileIds.add(row.file_id);
      this.db.raw
        .prepare('DELETE FROM knowledge_memberships WHERE source_id = ? AND logical_path = ?')
        .run(String(sourceId), stored);
    }
    for (const fileId of fileIds) {
      const n = (
        this.db.raw
          .prepare('SELECT COUNT(*) AS n FROM knowledge_memberships WHERE file_id = ?')
          .get(fileId) as { n: number }
      ).n;
      if (n === 0) await this.purgeFileRowAsync(fileId, opts);
    }
    return matched;
  }

  /**
   * 批量解绑：每 `yieldEvery` 条让出事件循环。
   * 删大目录（数百文件）时同步连环 DELETE 会堵死 Engine，HTTP/Query 回包都无法调度。
   */
  async removeFilesAsync(
    sourceId: KnowledgeSourceId | string,
    paths: string[],
    opts?: { yieldEvery?: number },
  ): Promise<number> {
    const yieldEvery = Math.max(1, opts?.yieldEvery ?? 5);
    let n = 0;
    for (let i = 0; i < paths.length; i++) {
      await this.removeFileAsync(sourceId, paths[i]!, opts);
      n += 1;
      if ((i + 1) % yieldEvery === 0) {
        await new Promise<void>((r) => setImmediate(r));
      }
    }
    return n;
  }

  removeFiles(sourceId: KnowledgeSourceId | string, paths: string[]): void {
    for (const p of paths) this.removeFile(sourceId, p);
  }

  /**
   * 子树成员收集：前缀 SQL 命中 ∪ 真实身份落在子树内的别名形态
   * （防 `/var`↔`/private/var`、symlink 前缀漏删）。
   *
   * @param sourceId - 源 id
   * @param prefix - 子树前缀（已 slash 归一、去尾斜杠）
   * @returns 命中的存储字面 logical_path 列表（去重）
   */
  private collectTreeMembershipPaths(sourceId: string, prefix: string): string[] {
    const rows = this.db.raw
      .prepare(
        `SELECT logical_path FROM knowledge_memberships
         WHERE source_id = ? AND (logical_path = ? OR logical_path LIKE ? ESCAPE '\\')`,
      )
      .all(String(sourceId), prefix, `${prefix.replace(/[\\%_]/g, (c) => `\\${c}`)}/%`) as Array<{
      logical_path: string;
    }>;
    const found = new Set(rows.map((r) => r.logical_path));
    const prefixReal = realIdentitySync(prefix);
    if (prefixReal !== null) {
      const all = this.db.raw
        .prepare('SELECT DISTINCT logical_path FROM knowledge_memberships WHERE source_id = ?')
        .all(String(sourceId)) as Array<{ logical_path: string }>;
      for (const r of all) {
        if (found.has(r.logical_path)) continue;
        const id = realIdentitySync(r.logical_path);
        if (id !== null && (id === prefixReal || id.startsWith(`${prefixReal}/`))) {
          found.add(r.logical_path);
        }
      }
    }
    return [...found];
  }

  /**
   * 删除 path 及子树：先收集 logical_path，再分批异步解绑 + purge。
   */
  async removePathTreeAsync(
    sourceId: KnowledgeSourceId | string,
    path: string,
    opts?: { yieldEvery?: number },
  ): Promise<number> {
    const prefix = path.replace(/\\/g, '/').replace(/\/+$/, '');
    return this.removeFilesAsync(sourceId, this.collectTreeMembershipPaths(String(sourceId), prefix), opts);
  }

  removePathTree(sourceId: KnowledgeSourceId | string, path: string): void {
    const prefix = path.replace(/\\/g, '/').replace(/\/+$/, '');
    for (const stored of this.collectTreeMembershipPaths(String(sourceId), prefix)) {
      this.removeFile(sourceId, stored);
    }
  }

  /**
   * 清空源认领：分批 purge，避免一次清数千 File 堵死事件循环。
   */
  async clearSourceAsync(
    sourceId: KnowledgeSourceId | string,
    opts?: { yieldEvery?: number },
  ): Promise<number> {
    const yieldEvery = Math.max(1, opts?.yieldEvery ?? 5);
    const rows = this.db.raw
      .prepare('SELECT file_id FROM knowledge_memberships WHERE source_id = ?')
      .all(String(sourceId)) as Array<{ file_id: string }>;
    this.db.raw
      .prepare('DELETE FROM knowledge_memberships WHERE source_id = ?')
      .run(String(sourceId));
    let purged = 0;
    for (let i = 0; i < rows.length; i++) {
      const fileId = rows[i]!.file_id;
      const n = (
        this.db.raw
          .prepare('SELECT COUNT(*) AS n FROM knowledge_memberships WHERE file_id = ?')
          .get(fileId) as { n: number }
      ).n;
      if (n === 0) {
        await this.purgeFileRowAsync(fileId, opts);
        purged += 1;
      }
      if ((i + 1) % yieldEvery === 0) {
        await new Promise<void>((r) => setImmediate(r));
      }
    }
    return purged;
  }

  clearSource(sourceId: KnowledgeSourceId | string): void {
    const rows = this.db.raw
      .prepare('SELECT file_id FROM knowledge_memberships WHERE source_id = ?')
      .all(String(sourceId)) as Array<{ file_id: string }>;
    this.db.raw
      .prepare('DELETE FROM knowledge_memberships WHERE source_id = ?')
      .run(String(sourceId));
    for (const r of rows) {
      const n = (
        this.db.raw
          .prepare('SELECT COUNT(*) AS n FROM knowledge_memberships WHERE file_id = ?')
          .get(r.file_id) as { n: number }
      ).n;
      if (n === 0) this.purgeFileRow(r.file_id);
    }
  }

  /** 单文件 purge：透传真实身份匹配到的存储字面（供 hit log 清痕） */
  purgePath(sourceId: KnowledgeSourceId | string, path: string): string[] {
    return this.removeFile(sourceId, path);
  }

  /** 按 fileId 物理删除（membership 已清） */
  purgeFile(fileId: string): void {
    this.purgeFileRow(fileId);
  }

  async purgeFileAsync(fileId: string, opts?: { yieldEvery?: number }): Promise<void> {
    await this.purgeFileRowAsync(fileId, opts);
  }

  purgeSource(sourceId: KnowledgeSourceId | string): void {
    this.clearSource(sourceId);
  }

  private purgeFileRow(fileId: string): void {
    const oldIds = (
      this.db.raw
        .prepare('SELECT id FROM knowledge_chunks WHERE file_id = ?')
        .all(fileId) as Array<{ id: string }>
    ).map((r) => r.id);
    this.dropChunks(oldIds);
    this.db.raw.prepare('DELETE FROM knowledge_chunks WHERE file_id = ?').run(fileId);
    this.db.raw.prepare('DELETE FROM knowledge_jobs WHERE file_id = ?').run(fileId);
    this.db.raw.prepare('DELETE FROM knowledge_files WHERE id = ?').run(fileId);
  }

  /**
   * purge + 分批让出。大文件数千 chunk 时 dropChunks 同步段仍可能秒级——批间 setImmediate。
   * 与 upsertFile 共用 File 写锁，避免让出窗口被 parse 插入后残留孤儿 FTS。
   */
  private async purgeFileRowAsync(
    fileId: string,
    opts?: { yieldEvery?: number },
  ): Promise<void> {
    const keyRow = this.db.raw
      .prepare('SELECT identity_key FROM knowledge_files WHERE id = ?')
      .get(fileId) as { identity_key?: string } | undefined;
    const lockKey = keyRow?.identity_key ?? `id:${fileId}`;
    await this.withFileWriteLock(lockKey, async () => {
      const oldIds = (
        this.db.raw
          .prepare('SELECT id FROM knowledge_chunks WHERE file_id = ?')
          .all(fileId) as Array<{ id: string }>
      ).map((r) => r.id);
      await this.dropChunksAsync(oldIds);
      this.db.raw.prepare('DELETE FROM knowledge_chunks WHERE file_id = ?').run(fileId);
      this.db.raw.prepare('DELETE FROM knowledge_jobs WHERE file_id = ?').run(fileId);
      this.db.raw.prepare('DELETE FROM knowledge_files WHERE id = ?').run(fileId);
      await new Promise<void>((r) => setImmediate(r));
    });
    void opts;
  }

  private dropChunks(chunkIds: string[]): void {
    if (chunkIds.length === 0) return;
    // 分批：大文件重解析时数千 id 一次 IN 会长时间占住 Engine 事件循环
    for (let i = 0; i < chunkIds.length; i += 400) {
      this.dropChunksBatch(chunkIds.slice(i, i + 400));
    }
  }

  private async dropChunksAsync(chunkIds: string[]): Promise<void> {
    if (chunkIds.length === 0) return;
    for (let i = 0; i < chunkIds.length; i += 400) {
      this.dropChunksBatch(chunkIds.slice(i, i + 400));
      // 批间必须让出：否则单文件数千 chunk 仍会冻住 Engine 数秒
      await new Promise<void>((r) => setImmediate(r));
    }
  }

  private dropChunksBatch(batch: string[]): void {
    if (batch.length === 0) return;
    const ph = batch.map(() => '?').join(',');
    this.db.raw
      .prepare(`DELETE FROM knowledge_chunk_embeddings WHERE chunk_id IN (${ph})`)
      .run(...batch);
    this.deleteKnowledgeVec(batch);
    this.fts.removeMany(batch);
    this.invalidateStatsCache();
  }

  private deleteKnowledgeVec(chunkIds: string[]): void {
    if (!this.db.sqliteVecEnabled || chunkIds.length === 0) return;
    try {
      const del = this.db.raw.prepare(
        `DELETE FROM knowledge_vec WHERE chunk_id IN (${chunkIds.map(() => '?').join(',')})`,
      );
      for (let i = 0; i < chunkIds.length; i += 400) {
        del.run(...chunkIds.slice(i, i + 400));
      }
    } catch {
      // 无 vec 表时忽略
    }
  }

  /**
   * 对账差量删除：批量路径，内部让出事件循环。
   *
   * @returns 删除条数
   */
  async pruneMissingAsync(
    sourceId: KnowledgeSourceId | string,
    keepPaths: ReadonlySet<string> | Iterable<string>,
    opts?: { allowEmptyKeep?: boolean; yieldEvery?: number },
  ): Promise<number> {
    // keep 可能来自 discover（Windows 反斜杠）；logical_path 存的是正斜杠。两边都归一再比。
    const normalize = (p: string): string => p.replace(/\\/g, '/');
    const keep = new Set(
      Array.from(keepPaths instanceof Set ? keepPaths : new Set(keepPaths), normalize),
    );
    // discover 成功且目录为空时允许清空（契约 §6.2）；空 keep 默认 no-op 防误清
    if (keep.size === 0 && !opts?.allowEmptyKeep) return 0;
    const files = this.listFiles(sourceId);
    const gone = files.filter((f) => !keep.has(normalize(f.path))).map((f) => f.path);
    if (gone.length === 0) return 0;
    await this.removeFilesAsync(sourceId, gone, opts);
    return gone.length;
  }

  pruneMissing(
    sourceId: KnowledgeSourceId | string,
    keepPaths: ReadonlySet<string> | Iterable<string>,
    opts?: { allowEmptyKeep?: boolean },
  ): number {
    // keep 可能来自 discover（Windows 反斜杠）；logical_path 存的是正斜杠。两边都归一再比。
    const normalize = (p: string): string => p.replace(/\\/g, '/');
    const keep = new Set(
      Array.from(keepPaths instanceof Set ? keepPaths : new Set(keepPaths), normalize),
    );
    // discover 成功且目录为空时允许清空（契约 §6.2）；空 keep 默认 no-op 防误清
    if (keep.size === 0 && !opts?.allowEmptyKeep) return 0;
    const files = this.listFiles(sourceId);
    const gone = files.filter((f) => !keep.has(normalize(f.path))).map((f) => f.path);
    if (gone.length === 0) return 0;
    this.removeFiles(sourceId, gone);
    return gone.length;
  }

  sourceStats(sourceId: KnowledgeSourceId | string): {
    files: number;
    chunks: number;
    embeddableChunks: number;
    embeddings: number;
    errors: number;
    skipped: number;
  } {
    return this.cached(`src-stats:${sourceId}`, () => this.computeSourceStats(sourceId));
  }

  private computeSourceStats(sourceId: KnowledgeSourceId | string): {
    files: number;
    chunks: number;
    embeddableChunks: number;
    embeddings: number;
    errors: number;
    skipped: number;
  } {
    const f = this.db.raw
      .prepare(
        `SELECT
           COUNT(*) AS total,
           SUM(CASE WHEN f.status = 'error' THEN 1 ELSE 0 END) AS errors,
           SUM(CASE WHEN f.status = 'skipped' THEN 1 ELSE 0 END) AS skipped
         FROM knowledge_memberships m
         JOIN knowledge_files f ON f.id = m.file_id
         WHERE m.source_id = ?`,
      )
      .get(String(sourceId)) as { total: number; errors: number | null; skipped: number | null };
    const c = this.db.raw
      .prepare(
        `SELECT COUNT(*) AS n FROM knowledge_chunks c
         JOIN knowledge_memberships m ON m.file_id = c.file_id
         WHERE m.source_id = ?`,
      )
      .get(String(sourceId)) as { n: number };
    const ec = this.db.raw
      .prepare(
        `SELECT COUNT(*) AS n FROM knowledge_chunks c
         JOIN knowledge_files f ON f.id = c.file_id
         JOIN knowledge_memberships m ON m.file_id = c.file_id
         WHERE m.source_id = ? AND ${EMBEDDABLE_WHERE}`,
      )
      .get(String(sourceId)) as { n: number };
    const e = this.db.raw
      .prepare(
        `SELECT COUNT(*) AS n FROM knowledge_chunk_embeddings e
         JOIN knowledge_chunks c ON c.id = e.chunk_id
         JOIN knowledge_memberships m ON m.file_id = c.file_id
         WHERE m.source_id = ?`,
      )
      .get(String(sourceId)) as { n: number };
    return {
      files: f?.total ?? 0,
      chunks: c?.n ?? 0,
      embeddableChunks: ec?.n ?? 0,
      embeddings: e?.n ?? 0,
      errors: f?.errors ?? 0,
      skipped: f?.skipped ?? 0,
    };
  }

  /**
   * 关键词检索。sourceIds = 可见 Membership；chunk 按 file 去重。
   */
  search(
    query: string,
    opts: {
      sourceIds: KnowledgeSourceId[];
      limit?: number;
    },
  ): ChunkHit[] {
    const tokens = tokenizeKeywordQuery(query);
    const tokenDetail = tokenizeKeywordDetail(query);
    if (tokens.length === 0 || opts.sourceIds.length === 0) return [];
    const limit = opts.limit ?? 8;
    const placeholders = opts.sourceIds.map(() => '?').join(',');

    type Row = {
      id: string;
      file_id: string;
      ordinal: number;
      text: string;
      start_line: number;
      end_line: number;
      source_id: string;
      logical_path: string;
    };

    let rows: Row[] | null = null;
    const ftsIds = this.fts.search(query, opts.sourceIds as string[], Math.max(limit * 4, 32));
    if (ftsIds && ftsIds.length > 0) {
      const idPh = ftsIds.map(() => '?').join(',');
      rows = this.db.raw
        .prepare(
          `SELECT c.id, c.file_id, c.ordinal, c.text, c.start_line, c.end_line,
                  m.source_id, m.logical_path
           FROM knowledge_chunks c
           JOIN knowledge_files f ON f.id = c.file_id AND f.status <> 'indexing'
           JOIN knowledge_memberships m ON m.file_id = c.file_id
           WHERE c.id IN (${idPh}) AND m.source_id IN (${placeholders})`,
        )
        .all(...ftsIds, ...opts.sourceIds) as Row[];
    }

    if (!rows || rows.length === 0) {
      // 兜底匹配语义（B+）：SQL 子串取候选、按 token 分类给精确判定——
      //   · 2–3 字符纯 ASCII 字母数字词：词边界命中（防跨词字母碰撞 be ⊂ obeswy）。
      //     GLOB 字符类回溯较 LIKE 慢约 10×（20k chunk 实测 235ms vs 23ms），故仅此小类承担，
      //     且只在 FTS 零命中时触发。不用「LIKE 取候选 + JS 边界校验」：LIMIT 窗口会被子串噪音
      //     占满而丢真命中，GLOB 在 SQL 侧精确过滤无此问题。
      //   · 其余 token（≥ SUBSTRING_FALLBACK_MIN_CHARS、非纯 ASCII 字母数字）：子串命中——
      //     长词保留子词/词干召回（assembly → contextAssembly；其边界命中是子串命中的子集，
      //     词边界子句纯冗余）；非 ASCII（CJK/韩/西里尔/混合）无词边界语义，显式并入子串。
      // 边界 = 非 [a-z0-9] 字符（含 _/标点/CJK）：_ 与 FTS unicode61 切分一致；CJK 作为边界是
      // **有意放宽**（「api接口」须能命中 api），并非对齐 unicode61（其视 foo文bar 为单 token）。
      // GLOB 不变式由 ^[a-z0-9]+$ 守门：将来 tokenizer 放行 `-`/`.`/`*`/`[`/`]` 等也不会进 GLOB 分支。
      const matchClauses: string[] = [];
      const matchParams: string[] = [];
      for (const token of tokens) {
        if (!isBoundaryToken(token)) {
          const likePattern = `%${token.toLowerCase().replace(/[\\%_]/g, (c) => `\\${c}`)}%`;
          matchClauses.push(`LOWER(c.text) LIKE ? ESCAPE '\\'`);
          matchParams.push(likePattern);
          matchClauses.push(`LOWER(m.logical_path) LIKE ? ESCAPE '\\'`);
          matchParams.push(likePattern);
        } else {
          const globPattern = `*[^a-z0-9]${token}[^a-z0-9]*`;
          matchClauses.push(`(' ' || LOWER(c.text) || ' ') GLOB ?`);
          matchParams.push(globPattern);
          matchClauses.push(`(' ' || LOWER(m.logical_path) || ' ') GLOB ?`);
          matchParams.push(globPattern);
        }
      }
      rows = this.db.raw
        .prepare(
          `SELECT c.id, c.file_id, c.ordinal, c.text, c.start_line, c.end_line,
                  m.source_id, m.logical_path
           FROM knowledge_chunks c
           JOIN knowledge_files f ON f.id = c.file_id AND f.status <> 'indexing'
           JOIN knowledge_memberships m ON m.file_id = c.file_id
           WHERE m.source_id IN (${placeholders})
             AND (${matchClauses.join(' OR ')})
           LIMIT ?`, // 已知限制：无 ORDER BY 的采样上限，OR 密集 token 可能挤掉稀有 token 行
        )
        .all(...opts.sourceIds, ...matchParams, Math.max(limit * 8, 64)) as Row[];
    }

    const byChunk = new Map<
      string,
      {
        chunkId: string;
        fileId: string;
        sourceIds: string[];
        logicalPaths: Record<string, string>;
        path: string;
        ordinal: number;
        text: string;
        startLine: number;
        endLine: number;
        score: number;
      }
    >();
    for (const r of rows) {
      let h = byChunk.get(r.id);
      if (!h) {
        if (byChunk.size >= limit * 3) continue;
        // 打分仍是子串口径（scoreKeywordCoverage 共享 memory 域）：与匹配语义的差异是有意留待统一的
        // 已知项（见 v0.97.2 CHANGELOG 遗留），本层不改共享打分契约。
        const score = scoreKeywordCoverage({ content: r.text, tags: r.logical_path }, tokenDetail);
        h = {
          chunkId: r.id,
          fileId: r.file_id,
          sourceIds: [],
          logicalPaths: {},
          path: r.logical_path,
          ordinal: r.ordinal,
          text: r.text,
          startLine: r.start_line,
          endLine: r.end_line,
          score: score ?? 0,
        };
        byChunk.set(r.id, h);
      }
      if (!h.sourceIds.includes(r.source_id)) h.sourceIds.push(r.source_id);
      h.logicalPaths[r.source_id] = r.logical_path;
    }

    // 弱命中地板（执行分词器既有契约：weak 滑窗二元组单独命中不足以过相关性地板）：
    // strong 命中直接过；weak-only 命中须过 WEAK_ONLY_SCORE_FLOOR——防中文虚词二元组
    // （的时/是的…）擦边命中灌满结果集，同时保住长段复合查询的二元组重叠召回。
    return [...byChunk.values()]
      .filter(
        (h) =>
          tokenDetail.strong.some((t) => tokenMatchesBPlus(t, h.text, h.path)) ||
          h.score >= WEAK_ONLY_SCORE_FLOOR,
      )
      .sort((a, b) => b.score - a.score)
      .slice(0, limit)
      .map((h) => ({
        chunkId: asChunkId(h.chunkId),
        sourceId: asSourceId(h.sourceIds[0] ?? ''),
        path: h.path,
        ordinal: h.ordinal,
        text: h.text,
        startLine: h.startLine,
        endLine: h.endLine,
        score: h.score,
        // 契约 §8.4：共享 File 多绑定溯源
        sourceIds: h.sourceIds,
        logicalPaths: h.logicalPaths,
      }));
  }

  vectorBackend(): 'sqlite-vec' | 'js-bucket' | 'disabled' {
    if (this.countEmbeddings() === 0) return 'disabled';
    return this.db.sqliteVecEnabled ? 'sqlite-vec' : 'js-bucket';
  }

  vectorSearch(
    embedding: Float32Array | number[],
    opts: { sourceIds: KnowledgeSourceId[]; limit?: number; buckets?: number[] },
  ): ChunkHit[] {
    const sourceIds = opts.sourceIds.map((s) => String(s));
    if (sourceIds.length === 0) return [];
    const limit = opts.limit ?? 8;
    const emb = embedding instanceof Float32Array ? embedding : Float32Array.from(embedding);
    const placeholders = sourceIds.map(() => '?').join(',');
    const joinChunks = `JOIN knowledge_chunks c ON c.id = %s
                  JOIN knowledge_files f ON f.id = c.file_id AND f.status <> 'indexing'
                  JOIN knowledge_memberships m ON m.file_id = c.file_id`;
    const where = `WHERE m.source_id IN (${placeholders})`;

    const load = (ids: string[], scores?: Map<string, number>): ChunkHit[] => {
      if (ids.length === 0) return [];
      const idPh = ids.map(() => '?').join(',');
      const rows = this.db.raw
        .prepare(
          `SELECT c.id, c.ordinal, c.text, c.start_line, c.end_line,
                  m.source_id, m.logical_path
           FROM knowledge_chunks c
           JOIN knowledge_memberships m ON m.file_id = c.file_id
           WHERE c.id IN (${idPh})`,
        )
        .all(...ids) as Array<{
        id: string;
        ordinal: number;
        text: string;
        start_line: number;
        end_line: number;
        source_id: string;
        logical_path: string;
      }>;
      // 保持 scores 顺序（SQL IN 不保证序）
      const byId = new Map(rows.map((r) => [r.id, r]));
      const ordered = (scores ? ids : ids).map((id) => byId.get(id)).filter(Boolean) as typeof rows;
      return ordered.map((r) => ({
        chunkId: asChunkId(r.id),
        sourceId: asSourceId(r.source_id),
        path: r.logical_path,
        ordinal: r.ordinal,
        text: r.text,
        startLine: r.start_line,
        endLine: r.end_line,
        score: scores?.get(r.id) ?? 0,
      }));
    };

    if (this.db.sqliteVecEnabled) {
      // 必须走 vec0 ANN（MATCH + k）。禁止 ORDER BY vec_distance_cosine —— 那是全表暴力扫，
      // 14 万向量会跑到 50s+，直接打穿 query timeout。
      try {
        const ph = Buffer.from(emb.buffer, emb.byteOffset, emb.byteLength);
        // 先 ANN 过采，再按 Membership 裁剪，最后截断
        const k = Math.min(Math.max(limit * 4, 64), 1024);
        // knowledge_vec 只存向量本身，签名在 knowledge_chunk_embeddings 里：
        // 必须 join 回表过滤，否则换模型后旧向量仍会通过 ANN 命中并被当作有效结果。
        const sigJoin = this.embeddingSignature
          ? 'JOIN knowledge_chunk_embeddings e ON e.chunk_id = v.chunk_id'
          : '';
        const sigWhere = this.embeddingSignature ? ' AND e.signature = ?' : '';
        const knn = this.db.raw
          .prepare(
            `SELECT c.id AS id, v.distance AS dist
             FROM (
               SELECT chunk_id, distance FROM knowledge_vec
               WHERE embedding MATCH ? AND k = ?
             ) v
             ${joinChunks.replace('%s', 'v.chunk_id')} ${sigJoin} ${where}${sigWhere}
             ORDER BY v.distance LIMIT ?`,
          )
          .all(...([ph, k, ...sourceIds, ...this.signatureFilterParams(), limit] as never[])) as Array<{
          id: string;
          dist: number;
        }>;
        // ANN 完成即权威结果（含 0 命中）；不再退 JS 全表
        const scores = new Map(knn.map((r) => [r.id, 1 - Number(r.dist ?? 1)]));
        return load(knn.map((r) => r.id), scores);
      } catch {
        // 扩展查询失败才落到有界 JS 路径
      }
    }

    // 无 sqlite-vec 的有界 JS 路径：只取 id/embedding，不拉 text
    const rows = this.db.raw
      .prepare(
        `SELECT e.chunk_id AS chunk_id, e.embedding AS embedding
         FROM knowledge_chunk_embeddings e
         ${joinChunks.replace('%s', 'e.chunk_id')} ${where}${this.signatureFilterSql()}
         LIMIT 2000`,
      )
      .all(...([...sourceIds, ...this.signatureFilterParams()] as never[])) as Array<{
      chunk_id: string;
      embedding: ArrayBuffer | Uint8Array;
    }>;
    if (rows.length === 0) return [];
    const qArr = emb instanceof Float32Array ? emb : Float32Array.from(emb);
    const scored: Array<{ id: string; score: number }> = [];
    for (const r of rows) {
      const raw = r.embedding;
      const buf = raw instanceof Uint8Array ? raw : new Uint8Array(raw as ArrayBuffer);
      const vec = new Float32Array(buf.buffer, buf.byteOffset, buf.byteLength / 4);
      if (vec.length !== qArr.length) continue;
      let dot = 0;
      let nA = 0;
      let nB = 0;
      for (let d = 0; d < qArr.length; d++) {
        const a = qArr[d]!;
        const b = vec[d]!;
        dot += a * b;
        nA += a * a;
        nB += b * b;
      }
      const den = Math.sqrt(nA) * Math.sqrt(nB);
      const score = den === 0 ? 0 : dot / den;
      if (score > 0) scored.push({ id: r.chunk_id, score });
    }
    scored.sort((a, b) => b.score - a.score);
    const top = scored.slice(0, limit);
    const scores = new Map(top.map((s) => [s.id, s.score]));
    return load(top.map((s) => s.id), scores);
  }

  listChunksMissingEmbedding(
    sourceId: KnowledgeSourceId | string,
    limit = 50,
  ): Array<{ chunkId: string; text: string }> {
    const rows = this.db.raw
      .prepare(
        `SELECT c.id AS id, c.text AS text
         FROM knowledge_chunks c
         JOIN knowledge_files f ON f.id = c.file_id
         JOIN knowledge_memberships m ON m.file_id = c.file_id
         LEFT JOIN knowledge_chunk_embeddings e ON e.chunk_id = c.id
         WHERE m.source_id = ? AND (${this.missingEmbeddingPredicate()}) AND ${EMBEDDABLE_WHERE}
         LIMIT ?`,
      )
      .all(...([String(sourceId), ...this.signatureFilterParams(), limit] as never[])) as Array<{
      id: string;
      text: string;
    }>;
    return rows.map((r) => ({ chunkId: r.id, text: r.text }));
  }

  /** 是否仍有缺向量 chunk（EXISTS，不拉正文） */
  hasChunksMissingEmbedding(sourceId: KnowledgeSourceId | string): boolean {
    return this.cached(`emb-miss:${sourceId}:${this.embeddingSignature ?? ''}`, () => {
      const row = this.db.raw
        .prepare(
          `SELECT 1 AS ok
           FROM knowledge_chunks c
           JOIN knowledge_files f ON f.id = c.file_id
           JOIN knowledge_memberships m ON m.file_id = c.file_id
           LEFT JOIN knowledge_chunk_embeddings e ON e.chunk_id = c.id
           WHERE m.source_id = ? AND (${this.missingEmbeddingPredicate()}) AND ${EMBEDDABLE_WHERE}
           LIMIT 1`,
        )
        .get(...([String(sourceId), ...this.signatureFilterParams()] as never[])) as
        | { ok?: number }
        | undefined;
      return Boolean(row);
    });
  }

  /**
   * 「缺向量」判定：没有向量，或向量产自另一个空间。
   *
   * `dimensions = 0` 是 secret-skip 墓碑（永不重试），用 `dimensions > 0`
   * 把它排除在待重嵌之外；墓碑自身也带签名，换模型后不会变成「缺失」。
   *
   * 签名启用时显式判 `signature IS NULL`：旧版本写入的向量没有签名，
   * 而 SQL 三值逻辑下 `NULL <> 'x'` 得 NULL（不计入），必须单独列出，
   * 否则这些最该重嵌的行反而永远选不到。
   *
   * @returns SQL 布尔表达式（作用于别名为 `e` 的 embeddings 表）
   */
  private missingEmbeddingPredicate(): string {
    if (!this.embeddingSignature) return 'e.chunk_id IS NULL';
    return `(e.chunk_id IS NULL OR (e.dimensions > 0 AND (e.signature IS NULL OR e.signature <> ?)))`;
  }

  /**
   * 批量写入嵌入。pairs: `[chunkId, number[]]`；空向量 = secret-skip 墓碑。
   */
  setChunkEmbeddings(pairs: Array<[string, number[]]>): void {
    if (!pairs || pairs.length === 0) return;
    this.db.ensureEmbeddingSchema();
    const now = Date.now();
    const insert = this.db.raw.prepare(
      `INSERT INTO knowledge_chunk_embeddings (chunk_id, dimensions, embedding, bucket, signature, created_at)
       VALUES (?, ?, ?, ?, ?, ?)
       ON CONFLICT(chunk_id) DO UPDATE SET
         dimensions = excluded.dimensions,
         embedding = excluded.embedding,
         bucket = excluded.bucket,
         signature = excluded.signature`,
    );
    this.db.raw.exec('BEGIN');
    try {
      for (const [chunkId, embedding] of pairs) {
        const vec = Float32Array.from(embedding ?? []);
        const dims = vec.length;
        const buf = Buffer.from(vec.buffer, vec.byteOffset, vec.byteLength);
        // 空向量 = secret-skip 墓碑（dimensions=0）；墓碑也记签名，
        // 否则换模型后墓碑会被当成「缺向量」反复重试——那正是墓碑要避免的。
        insert.run(
          chunkId,
          dims,
          buf,
          dims > 0 ? vectorBucket(Array.from(vec)) : -1,
          this.embeddingSignature,
          now,
        );
        this.writeKnowledgeVec(chunkId, embedding ?? []);
      }
      this.db.raw.exec('COMMIT');
      this.invalidateStatsCache();
    } catch (err) {
      try {
        this.db.raw.exec('ROLLBACK');
      } catch {
        // 以原异常为准
      }
      throw err;
    }
  }

  setChunkEmbedding(chunkId: string, embedding: number[]): void {
    this.setChunkEmbeddings([[chunkId, embedding]]);
  }

  private writeKnowledgeVec(chunkId: string, embedding: number[]): void {
    if (!this.db.sqliteVecEnabled || !embedding?.length) return;
    try {
      const dims = embedding.length;
      if (!this.vecTableReady) {
        this.ensureKnowledgeVecTable(dims);
        this.vecTableReady = true;
      }
      this.db.raw.prepare('DELETE FROM knowledge_vec WHERE chunk_id = ?').run(chunkId);
      this.db.raw
        .prepare('INSERT INTO knowledge_vec (chunk_id, embedding) VALUES (?, ?)')
        .run(chunkId, toVecBlob(embedding));
    } catch {
      // 无 sqlite-vec / 维度不符时忽略：写入失败不得影响 BLOB 落库（权威在表中）
    }
  }

  /**
   * 建/校验 knowledge_vec：维度变化时重建。
   *
   * vec0 的 `float[N]` 建表即固定，旧维度的表会让新向量写入静默失败。
   * 重建丢掉的只是 ANN 副本，权威数据仍在 knowledge_chunk_embeddings，
   * 由 backfillVecFromEmbeddings 重灌。
   *
   * @param dims - 当前向量维度
   */
  private ensureKnowledgeVecTable(dims: number): void {
    const row = this.db.raw
      .prepare(`SELECT sql FROM sqlite_master WHERE type='table' AND name='knowledge_vec'`)
      .get() as { sql?: string } | undefined;
    if (row?.sql) {
      const m = /float\[(\d+)\]/i.exec(row.sql);
      if (m && Number(m[1]) === dims) return;
      this.db.raw.exec('DROP TABLE knowledge_vec');
    }
    this.db.raw.exec(`
      CREATE VIRTUAL TABLE IF NOT EXISTS knowledge_vec USING vec0(
        chunk_id TEXT PRIMARY KEY,
        embedding float[${dims}] distance_metric=cosine
      );
    `);
  }

  embeddingCoverage(sourceId?: KnowledgeSourceId | string): number {
    return this.cached(
      // 签名进缓存键：换模型后旧覆盖率不再代表当前空间
      `emb-cov:${sourceId ?? 'global'}:${this.embeddingSignature ?? ''}`,
      () => this.computeEmbeddingCoverage(sourceId),
    );
  }

  /** 覆盖率只统计「当前签名」的向量：旧空间的向量不算已覆盖 */
  private computeEmbeddingCoverage(sourceId?: KnowledgeSourceId | string): number {
    if (sourceId) {
      const t = (
        this.db.raw
          .prepare(
            `SELECT COUNT(*) AS n FROM knowledge_chunks c
             JOIN knowledge_files f ON f.id = c.file_id
             JOIN knowledge_memberships m ON m.file_id = c.file_id
             WHERE m.source_id = ? AND ${EMBEDDABLE_WHERE}`,
          )
          .get(String(sourceId)) as { n: number }
      ).n;
      if (t === 0) return 1;
      const e = (
        this.db.raw
          .prepare(
            `SELECT COUNT(*) AS n FROM knowledge_chunk_embeddings e
             JOIN knowledge_chunks c ON c.id = e.chunk_id
             JOIN knowledge_memberships m ON m.file_id = c.file_id
             WHERE m.source_id = ? AND e.dimensions > 0${this.signatureFilterSql()}`,
          )
          .get(...([String(sourceId), ...this.signatureFilterParams()] as never[])) as { n: number }
      ).n;
      return Math.min(1, e / t);
    }
    const t = (
      this.db.raw
        .prepare(
          `SELECT COUNT(*) AS n FROM knowledge_chunks c
           JOIN knowledge_files f ON f.id = c.file_id WHERE ${EMBEDDABLE_WHERE}`,
        )
        .get() as { n: number }
    ).n;
    if (t === 0) return 1;
    const e = (
      this.db.raw
        .prepare(
          `SELECT COUNT(*) AS n FROM knowledge_chunk_embeddings e
           WHERE e.dimensions > 0${this.signatureFilterSql()}`,
        )
        .get(...(this.signatureFilterParams() as never[])) as { n: number }
    ).n;
    return Math.min(1, e / t);
  }

  backfillVecFromEmbeddings(batch = 100): number {
    if (!this.db.sqliteVecEnabled) return 0;
    const rows = this.db.raw
      .prepare(
        `SELECT chunk_id, embedding, dimensions FROM knowledge_chunk_embeddings e
         WHERE dimensions > 0${this.signatureFilterSql()} LIMIT ?`,
      )
      .all(...([...this.signatureFilterParams(), batch] as never[])) as Array<{
      chunk_id: string;
      embedding: ArrayBuffer | Uint8Array;
      dimensions: number;
    }>;
    let n = 0;
    for (const r of rows) {
      const buf =
        r.embedding instanceof Uint8Array
          ? r.embedding
          : new Uint8Array(r.embedding as ArrayBuffer);
      const vec = Array.from(new Float32Array(buf.buffer, buf.byteOffset, buf.byteLength / 4));
      this.writeKnowledgeVec(r.chunk_id, vec);
      n += 1;
    }
    return n;
  }

  getChunk(chunkId: string): {
    id: string;
    sourceId: string;
    path: string;
    text: string;
    startLine: number;
    endLine: number;
  } | null {
    const r = this.db.raw
      .prepare(
        `SELECT c.id, c.text, c.start_line, c.end_line, m.source_id, m.logical_path
         FROM knowledge_chunks c
         LEFT JOIN knowledge_memberships m ON m.file_id = c.file_id
         WHERE c.id = ? LIMIT 1`,
      )
      .get(chunkId) as
      | {
          id: string;
          text: string;
          start_line: number;
          end_line: number;
          source_id: string | null;
          logical_path: string | null;
        }
      | undefined;
    if (!r) return null;
    return {
      id: r.id,
      sourceId: r.source_id ?? '',
      path: r.logical_path ?? '',
      text: r.text,
      startLine: r.start_line,
      endLine: r.end_line,
    };
  }

  listChunksByPath(
    sourceId: KnowledgeSourceId | string,
    path: string,
  ): Array<{ id: string; text: string; startLine: number; endLine: number; ordinal: number; path: string }> {
    const logical = path.replace(/\\/g, '/');
    const rows = this.db.raw
      .prepare(
        `SELECT c.id, c.text, c.start_line, c.end_line, c.ordinal
         FROM knowledge_chunks c
         JOIN knowledge_memberships m ON m.file_id = c.file_id
         WHERE m.source_id = ? AND m.logical_path = ?
         ORDER BY c.ordinal`,
      )
      .all(String(sourceId), logical) as Array<{
      id: string;
      text: string;
      start_line: number;
      end_line: number;
      ordinal: number;
    }>;
    return rows.map((r) => ({
      id: r.id,
      text: r.text,
      startLine: r.start_line,
      endLine: r.end_line,
      ordinal: r.ordinal,
      path: logical,
    }));
  }

  countEmbeddings(): number {
    return (
      this.db.raw
        .prepare('SELECT COUNT(*) AS n FROM knowledge_chunk_embeddings')
        .get() as { n: number }
    ).n;
  }
}

export function hashContent(content: string | Uint8Array): string {
  return createHash('sha256').update(content).digest('hex');
}
