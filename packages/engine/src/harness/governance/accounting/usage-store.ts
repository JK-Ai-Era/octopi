/**
 * UsageStore — 用量台账持久化（E3，arch/enterprise-platform.md §2.2）。
 *
 * 落点：独立 `usage.db`（**gateway 单写者**，与 ops.registry.jsonl 同进程纪律；多进程
 * 共写不保证——登记边界）。台账是唯一真相，看板聚合是可重建投影。
 *
 * **零新造计量**：来源 = run/session 终态 `UsageLedgerSnapshot` + 归属三键
 * （tenantId/userId/periodKey）落盘——只给既有账本快照加持久化去处。
 *
 * 类结构对齐 `RegistryDatabase`（node:sqlite，Node >= 24）。
 */

import { mkdir } from 'node:fs/promises';
import { dirname, join } from 'node:path';
import type { DatabaseSync } from 'node:sqlite';
import type { QuotaUsage } from '../registry/types.js';

/** usage_records 一行（§2.2 字段集） */
export interface UsageRecord {
  ts: number;
  periodKey: string;
  tenantId: string | null;
  userId: string | null;
  agentId: string | null;
  sessionId: string | null;
  runId: string | null;
  offeringId: string | null;
  llmCalls: number;
  inputUncachedTokens: number;
  inputCachedTokens: number;
  inputCacheWriteTokens: number;
  outputTokens: number;
  summaryLlmCalls: number;
  summaryOutputTokens: number;
  toolCalls: number;
  elapsedMs: number;
}

export interface UsageDatabaseOptions {
  dbPath?: string;
  wal?: boolean;
  busyTimeoutMs?: number;
}

/**
 * 用量台账数据库（usage.db）。
 */
export class UsageDatabase {
  private db: DatabaseSync;

  private constructor(db: DatabaseSync) {
    this.db = db;
  }

  /** 打开/创建 usage.db（Node >= 24 node:sqlite） */
  static async create(options?: UsageDatabaseOptions): Promise<UsageDatabase> {
    let DatabaseSyncCtor: typeof DatabaseSync;
    try {
      const mod = await import('node:sqlite');
      DatabaseSyncCtor = mod.DatabaseSync;
    } catch {
      throw new Error(
        `UsageDatabase requires Node.js >= 24 built-in "node:sqlite". process.version=${process.version}`,
      );
    }
    const dbPath = options?.dbPath ?? ':memory:';
    if (dbPath !== ':memory:') {
      await mkdir(dirname(dbPath), { recursive: true });
    }
    const db = new DatabaseSyncCtor(dbPath, {
      timeout: options?.busyTimeoutMs ?? 5000,
      enableForeignKeyConstraints: false,
    });
    if (options?.wal !== false) {
      db.exec('PRAGMA journal_mode = WAL');
    }
    const udb = new UsageDatabase(db);
    udb.createTables();
    return udb;
  }

  private createTables(): void {
    this.db.exec(`
      CREATE TABLE IF NOT EXISTS usage_records (
        id                      INTEGER PRIMARY KEY AUTOINCREMENT,
        ts                      INTEGER NOT NULL,
        period_key              TEXT NOT NULL,
        tenant_id               TEXT,
        user_id                 TEXT,
        agent_id                TEXT,
        session_id              TEXT,
        run_id                  TEXT,
        offering_id             TEXT,
        llm_calls               INTEGER NOT NULL DEFAULT 0,
        input_uncached_tokens   INTEGER NOT NULL DEFAULT 0,
        input_cached_tokens     INTEGER NOT NULL DEFAULT 0,
        input_cache_write_tokens INTEGER NOT NULL DEFAULT 0,
        output_tokens           INTEGER NOT NULL DEFAULT 0,
        summary_llm_calls       INTEGER NOT NULL DEFAULT 0,
        summary_output_tokens   INTEGER NOT NULL DEFAULT 0,
        tool_calls              INTEGER NOT NULL DEFAULT 0,
        elapsed_ms              INTEGER NOT NULL DEFAULT 0
      );
      CREATE INDEX IF NOT EXISTS idx_usage_period_user
        ON usage_records(period_key, user_id);
      CREATE INDEX IF NOT EXISTS idx_usage_period_tenant
        ON usage_records(period_key, tenant_id);
    `);
  }

  get raw(): DatabaseSync {
    return this.db;
  }

  close(): void {
    this.db.close();
  }
}

/**
 * UsageStore — 台账写入 + 聚合读（quotaState `used` 来源 + 看板投影）。
 *
 * 单写者纪律：gateway 进程持有唯一实例写入；读（quota/看板）也在同进程。
 */
export class UsageStore {
  private db: UsageDatabase;

  private constructor(db: UsageDatabase) {
    this.db = db;
  }

  /** 创建 UsageStore */
  static async create(options?: UsageDatabaseOptions): Promise<UsageStore> {
    return new UsageStore(await UsageDatabase.create(options));
  }

  /** 关闭 usage.db（gateway stop/重启时释放句柄/WAL） */
  close(): void {
    this.db.close();
  }

  /** 落一行用量（run/session 终态快照 + 归属三键） */
  recordUsage(rec: UsageRecord): void {
    this.db.raw
      .prepare(
        `INSERT INTO usage_records (
           ts, period_key, tenant_id, user_id, agent_id, session_id, run_id, offering_id,
           llm_calls, input_uncached_tokens, input_cached_tokens, input_cache_write_tokens,
           output_tokens, summary_llm_calls, summary_output_tokens, tool_calls, elapsed_ms
         ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      )
      .run(
        rec.ts,
        rec.periodKey,
        rec.tenantId,
        rec.userId,
        rec.agentId,
        rec.sessionId,
        rec.runId,
        rec.offeringId,
        rec.llmCalls,
        rec.inputUncachedTokens,
        rec.inputCachedTokens,
        rec.inputCacheWriteTokens,
        rec.outputTokens,
        rec.summaryLlmCalls,
        rec.summaryOutputTokens,
        rec.toolCalls,
        rec.elapsedMs,
      );
  }

  /**
   * 主体本周期已用聚合（quotaState 的 `used` 来源，§3）。
   * 归属口径：user 可信时按 user_id（渠道 owner 语义已把主体解析到 owner）；否则按 tenant_id。
   *
   * @param tenantId - 租户
   * @param userId - 用户（null = 系统/无账号主体 → 按租户聚合）
   * @param periodKey - 周期键（'YYYY-MM'）
   * @returns 逐单位已用（uncached_input_tokens / output_tokens / llm_calls）
   */
  usageForPeriod(tenantId: string, userId: string | null, periodKey: string): QuotaUsage {
    const row = (
      userId
        ? this.db.raw
            .prepare(
              `SELECT COALESCE(SUM(input_uncached_tokens),0) AS in_unc,
                      COALESCE(SUM(output_tokens),0) AS out_tok,
                      COALESCE(SUM(llm_calls),0) AS calls
               FROM usage_records WHERE period_key = ? AND user_id = ? AND tenant_id = ?`,
            )
            .get(periodKey, userId, tenantId)
        : this.db.raw
            .prepare(
              `SELECT COALESCE(SUM(input_uncached_tokens),0) AS in_unc,
                      COALESCE(SUM(output_tokens),0) AS out_tok,
                      COALESCE(SUM(llm_calls),0) AS calls
               FROM usage_records WHERE period_key = ? AND tenant_id = ? AND user_id IS NULL`,
            )
            .get(periodKey, tenantId)
    ) as { in_unc: number; out_tok: number; calls: number };
    return {
      uncached_input_tokens: row.in_unc,
      output_tokens: row.out_tok,
      llm_calls: row.calls,
    };
  }

  /**
   * 看板聚合：按用户（period 内）。可重建投影（usage_records 是真相）。
   */
  usageByUser(periodKey: string, tenantId?: string): Array<{
    userId: string | null;
    tenantId: string | null;
    llmCalls: number;
    inputUncachedTokens: number;
    outputTokens: number;
    toolCalls: number;
  }> {
    const where = tenantId ? 'WHERE period_key = ? AND tenant_id = ?' : 'WHERE period_key = ?';
    const params: string[] = tenantId ? [periodKey, tenantId] : [periodKey];
    const rows = this.db.raw
      .prepare(
        `SELECT user_id, tenant_id,
                COALESCE(SUM(llm_calls),0) AS llm_calls,
                COALESCE(SUM(input_uncached_tokens),0) AS in_unc,
                COALESCE(SUM(output_tokens),0) AS out_tok,
                COALESCE(SUM(tool_calls),0) AS tool_calls
         FROM usage_records ${where}
         GROUP BY user_id, tenant_id ORDER BY out_tok DESC`,
      )
      .all(...params) as Array<Record<string, unknown>>;
    return rows.map((r) => ({
      userId: (r.user_id as string | null) ?? null,
      tenantId: (r.tenant_id as string | null) ?? null,
      llmCalls: r.llm_calls as number,
      inputUncachedTokens: r.in_unc as number,
      outputTokens: r.out_tok as number,
      toolCalls: r.tool_calls as number,
    }));
  }

  /**
   * 看板聚合：按模型（period 内）。可选租户过滤（租户 admin 只见本租户，防跨租户泄漏）。
   */
  usageByOffering(periodKey: string, tenantId?: string): Array<{
    offeringId: string | null;
    llmCalls: number;
    inputUncachedTokens: number;
    outputTokens: number;
  }> {
    const where = tenantId ? 'WHERE period_key = ? AND tenant_id = ?' : 'WHERE period_key = ?';
    const params: string[] = tenantId ? [periodKey, tenantId] : [periodKey];
    const rows = this.db.raw
      .prepare(
        `SELECT offering_id,
                COALESCE(SUM(llm_calls),0) AS llm_calls,
                COALESCE(SUM(input_uncached_tokens),0) AS in_unc,
                COALESCE(SUM(output_tokens),0) AS out_tok
         FROM usage_records ${where}
         GROUP BY offering_id ORDER BY out_tok DESC`,
      )
      .all(...params) as Array<Record<string, unknown>>;
    return rows.map((r) => ({
      offeringId: (r.offering_id as string | null) ?? null,
      llmCalls: r.llm_calls as number,
      inputUncachedTokens: r.in_unc as number,
      outputTokens: r.out_tok as number,
    }));
  }
}
