/**
 * JobStore — jobs.db 运行投影持久化
 *
 * 真源：~/.octopi/jobs.db（node:sqlite）。唯一写者是 JobService。
 * 建库：Service open() 时 CREATE TABLE IF NOT EXISTS + 等 migrate（对齐 schedules.db）。
 * 明真源在 jobs/*.json；本库只存执行历史与点火记账，不存任务配置。
 */

import { mkdirSync } from 'node:fs';
import { dirname } from 'node:path';
import type { DatabaseSync } from 'node:sqlite';
import type { JobRun, JobRunStatus, JobState } from './types.js';

export interface JobStoreOptions {
  /** 默认 `:memory:`；生产传 OCTOPI_HOME/jobs.db */
  dbPath?: string;
  wal?: boolean;
  busyTimeoutMs?: number;
}

interface JobRunRow {
  id: string;
  job_id: string;
  session_id: string | null;
  trigger: string;
  planned_at: number | null;
  started_at: number | null;
  finished_at: number | null;
  status: string;
  error: string | null;
  prompt_hash: string;
  model: string | null;
  result_summary: string | null;
  notify_error: string | null;
  script_exit_code: number | null;
  script_duration_ms: number | null;
  output_path: string | null;
  created_at: number;
}

interface JobStateRow {
  job_id: string;
  last_fire_at: number | null;
  last_fire_id: string | null;
  next_fire_at: number | null;
  consecutive_failures: number;
  updated_at: number;
}

function rowToRun(row: JobRunRow): JobRun {
  const run: JobRun = {
    id: row.id,
    jobId: row.job_id,
    trigger: row.trigger as JobRun['trigger'],
    status: row.status as JobRunStatus,
    promptHash: row.prompt_hash,
    createdAt: row.created_at,
  };
  if (row.session_id != null) run.sessionId = row.session_id;
  if (row.planned_at != null) run.plannedAt = row.planned_at;
  if (row.started_at != null) run.startedAt = row.started_at;
  if (row.finished_at != null) run.finishedAt = row.finished_at;
  if (row.error != null) run.error = row.error;
  if (row.model != null) run.model = row.model;
  if (row.result_summary != null) run.resultSummary = row.result_summary;
  if (row.notify_error != null) run.notifyError = row.notify_error;
  // scriptDurationMs 存在即表示脚本阶段跑过（exitCode 可为 null = 超时/被杀）
  if (row.script_duration_ms != null) {
    run.scriptDurationMs = row.script_duration_ms;
    run.scriptExitCode = row.script_exit_code ?? null;
  }
  if (row.output_path != null) run.outputPath = row.output_path;
  return run;
}

function rowToState(row: JobStateRow): JobState {
  const state: JobState = {
    jobId: row.job_id,
    consecutiveFailures: row.consecutive_failures,
    updatedAt: row.updated_at,
  };
  if (row.last_fire_at != null) state.lastFireAt = row.last_fire_at;
  if (row.last_fire_id != null) state.lastFireId = row.last_fire_id;
  if (row.next_fire_at != null) state.nextFireAt = row.next_fire_at;
  return state;
}

/**
 * jobs.db 存取
 */
export class JobStore {
  private db: DatabaseSync;

  private constructor(db: DatabaseSync) {
    this.db = db;
  }

  /**
   * 打开/创建 jobs.db（Node >= 24 node:sqlite）
   *
   * @param options - 路径与 PRAGMA
   */
  static async create(options?: JobStoreOptions): Promise<JobStore> {
    let DatabaseSyncCtor: typeof DatabaseSync;
    try {
      const mod = await import('node:sqlite');
      DatabaseSyncCtor = mod.DatabaseSync;
    } catch {
      throw new Error(
        `JobStore requires Node.js >= 24 built-in "node:sqlite". process.version=${process.version}`,
      );
    }

    const dbPath = options?.dbPath ?? ':memory:';
    if (dbPath !== ':memory:') {
      mkdirSync(dirname(dbPath), { recursive: true });
    }

    const db = new DatabaseSyncCtor(dbPath, {
      timeout: options?.busyTimeoutMs ?? 5000,
      enableForeignKeyConstraints: false,
    });
    if (options?.wal !== false && dbPath !== ':memory:') {
      db.exec('PRAGMA journal_mode = WAL');
    }

    const store = new JobStore(db);
    store.createTables();
    store.migrateColumns();
    return store;
  }

  /** 存量库补列（CREATE TABLE IF NOT EXISTS 不会加列；幂等 ALTER） */
  private migrateColumns(): void {
    const cols = this.db.prepare('PRAGMA table_info(job_runs)').all() as Array<{ name: string }>;
    const have = new Set(cols.map((c) => c.name));
    const additions: Array<[string, string]> = [
      ['script_exit_code', 'INTEGER'],
      ['script_duration_ms', 'INTEGER'],
      ['output_path', 'TEXT'],
    ];
    for (const [name, ddl] of additions) {
      if (!have.has(name)) this.db.exec(`ALTER TABLE job_runs ADD COLUMN ${name} ${ddl}`);
    }
  }

  private createTables(): void {
    this.db.exec(`
      CREATE TABLE IF NOT EXISTS job_runs (
        id              TEXT PRIMARY KEY,
        job_id          TEXT NOT NULL,
        session_id      TEXT,
        trigger         TEXT NOT NULL,
        planned_at      INTEGER,
        started_at      INTEGER,
        finished_at     INTEGER,
        status          TEXT NOT NULL,
        error           TEXT,
        prompt_hash     TEXT NOT NULL,
        model           TEXT,
        result_summary  TEXT,
        notify_error    TEXT,
        script_exit_code  INTEGER,
        script_duration_ms INTEGER,
        output_path      TEXT,
        created_at      INTEGER NOT NULL
      );
      CREATE INDEX IF NOT EXISTS idx_job_runs_job
        ON job_runs(job_id, created_at DESC);
      CREATE TABLE IF NOT EXISTS notification_reads (
        run_id  TEXT PRIMARY KEY,
        read_at INTEGER NOT NULL
      );
      CREATE TABLE IF NOT EXISTS job_state (
        job_id               TEXT PRIMARY KEY,
        last_fire_at         INTEGER,
        last_fire_id         TEXT,
        next_fire_at         INTEGER,
        consecutive_failures INTEGER NOT NULL DEFAULT 0,
        updated_at           INTEGER NOT NULL
      );
    `);
  }

  get raw(): DatabaseSync {
    return this.db;
  }

  close(): void {
    this.db.close();
  }

  /**
   * 插入执行记录
   *
   * @param run - 完整记录
   */
  insertRun(run: JobRun): void {
    this.db
      .prepare(
        `INSERT INTO job_runs (
           id, job_id, session_id, trigger, planned_at, started_at, finished_at,
           status, error, prompt_hash, model, result_summary, notify_error,
           script_exit_code, script_duration_ms, output_path, created_at
         ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      )
      .run(
        run.id,
        run.jobId,
        run.sessionId ?? null,
        run.trigger,
        run.plannedAt ?? null,
        run.startedAt ?? null,
        run.finishedAt ?? null,
        run.status,
        run.error ?? null,
        run.promptHash,
        run.model ?? null,
        run.resultSummary ?? null,
        run.notifyError ?? null,
        run.scriptExitCode ?? null,
        run.scriptDurationMs ?? null,
        run.outputPath ?? null,
        run.createdAt,
      );
  }

  /**
   * 局部更新执行记录
   *
   * @param id - run id
   * @param patch - 要写入的列
   */
  updateRun(
    id: string,
    patch: Partial<{
      sessionId: string;
      status: JobRunStatus;
      error: string | null;
      startedAt: number;
      finishedAt: number;
      resultSummary: string | null;
      notifyError: string | null;
      scriptExitCode: number | null;
      scriptDurationMs: number;
      outputPath: string | null;
    }>,
  ): void {
    const sets: string[] = [];
    const params: Array<string | number | null> = [];
    if (patch.sessionId !== undefined) {
      sets.push('session_id = ?');
      params.push(patch.sessionId);
    }
    if (patch.status !== undefined) {
      sets.push('status = ?');
      params.push(patch.status);
    }
    if (patch.error !== undefined) {
      sets.push('error = ?');
      params.push(patch.error);
    }
    if (patch.startedAt !== undefined) {
      sets.push('started_at = ?');
      params.push(patch.startedAt);
    }
    if (patch.finishedAt !== undefined) {
      sets.push('finished_at = ?');
      params.push(patch.finishedAt);
    }
    if (patch.resultSummary !== undefined) {
      sets.push('result_summary = ?');
      params.push(patch.resultSummary);
    }
    if (patch.notifyError !== undefined) {
      sets.push('notify_error = ?');
      params.push(patch.notifyError);
    }
    if (patch.scriptExitCode !== undefined) {
      sets.push('script_exit_code = ?');
      params.push(patch.scriptExitCode);
    }
    if (patch.scriptDurationMs !== undefined) {
      sets.push('script_duration_ms = ?');
      params.push(patch.scriptDurationMs);
    }
    if (patch.outputPath !== undefined) {
      sets.push('output_path = ?');
      params.push(patch.outputPath);
    }
    if (sets.length === 0) return;
    params.push(id);
    this.db.prepare(`UPDATE job_runs SET ${sets.join(', ')} WHERE id = ?`).run(...params as never[]);
  }

  /**
   * 按 id 取执行记录
   *
   * @param id - run id
   */
  getRun(id: string): JobRun | null {
    const row = this.db
      .prepare('SELECT * FROM job_runs WHERE id = ?')
      .get(id) as unknown as JobRunRow | undefined;
    return row ? rowToRun(row) : null;
  }

  /**
   * 通知投影原始行：全部 job 的执行记录（新→旧）。
   * 通知中心 = 本表 × notification_reads 的派生视图（无第二真相源）。
   *
   * @param limit - 数
   */
  listRunsAcrossJobs(limit: number): JobRun[] {
    const rows = this.db
      .prepare('SELECT * FROM job_runs ORDER BY created_at DESC, id DESC LIMIT ?')
      .all(Math.max(1, limit)) as unknown as JobRunRow[];
    return rows.map((row) => rowToRun(row));
  }

  /**
   * 标记单条通知已读
   *
   * @param runId - 执行记录 id
   * @param at - 读时间戳
   */
  markNotificationRead(runId: string, at: number): void {
    this.db
      .prepare(
        'INSERT INTO notification_reads (run_id, read_at) VALUES (?, ?) ON CONFLICT(run_id) DO UPDATE SET read_at = excluded.read_at',
      )
      .run(runId, at);
  }

  /**
   * 全部已读（惰性物化：仅落当前已有行）
   *
   * @param at - 已读时间戳
   */
  markAllNotificationsRead(at: number): void {
    this.db
      .prepare(
        'INSERT OR IGNORE INTO notification_reads (run_id, read_at) SELECT id, ? FROM job_runs',
      )
      .run(at);
  }

  /** 已读映射（run_id → read_at） */
  notificationReads(): Map<string, number> {
    const rows = this.db.prepare('SELECT run_id, read_at FROM notification_reads').all() as Array<{
      run_id: string;
      read_at: number;
    }>;
    return new Map(rows.map((r) => [r.run_id, r.read_at]));
  }

  /**
   * 列出执行历史（新→旧）
   *
   * @param jobId - 任务 id
   * @param opts - limit / offset
   */
  listRuns(jobId: string, opts?: { limit?: number; offset?: number }): JobRun[] {
    const limit = opts?.limit ?? 50;
    const offset = opts?.offset ?? 0;
    const rows = this.db
      .prepare(
        'SELECT * FROM job_runs WHERE job_id = ? ORDER BY created_at DESC, id DESC LIMIT ? OFFSET ?',
      )
      .all(jobId, limit, offset) as unknown as JobRunRow[];
    return rows.map(rowToRun);
  }

  /**
   * 溃对账：遗留 queued/running 一律 failed（interrupted），不留假活
   *
   * @returns 受理的条数
   */
  reconcileInterrupted(): number {
    const result = this.db
      .prepare(
        `UPDATE job_runs SET status = 'failed', error = 'interrupted: process exited before run settled', finished_at = ?
         WHERE status IN ('queued', 'running')`,
      )
      .run(Date.now());
    return Number(result.changes ?? 0);
  }

  /**
   * 读任务运行态
   *
   * @param jobId - 任务 id
   */
  getState(jobId: string): JobState | null {
    const row = this.db
      .prepare('SELECT * FROM job_state WHERE job_id = ?')
      .get(jobId) as unknown as JobStateRow | undefined;
    return row ? rowToState(row) : null;
  }

  /**
   * 列出全部任务运行态
   */
  listStates(): JobState[] {
    const rows = this.db
      .prepare('SELECT * FROM job_state')
      .all() as unknown as JobStateRow[];
    return rows.map(rowToState);
  }

  /**
   * 局部更新任务运行态（upsert）
   *
   * @param jobId - 任务 id
   * @param patch - 要写入的列
   */
  updateState(
    jobId: string,
    patch: Partial<{
      lastFireAt: number;
      lastFireId: string;
      nextFireAt: number;
      consecutiveFailures: number;
    }>,
  ): void {
    const at = Date.now();
    const prev = this.getState(jobId) ?? {
      jobId,
      consecutiveFailures: 0,
      updatedAt: at,
    };
    const next: JobState = {
      jobId,
      lastFireAt: patch.lastFireAt ?? prev.lastFireAt,
      lastFireId: patch.lastFireId ?? prev.lastFireId,
      // 显式传键才变更（含传 undefined = 空，暂停任务清 nextFireAt）；未传键保留旧值
      nextFireAt: 'nextFireAt' in patch ? patch.nextFireAt : prev.nextFireAt,
      consecutiveFailures: patch.consecutiveFailures ?? prev.consecutiveFailures,
      updatedAt: at,
    };
    this.db
      .prepare(
        `INSERT INTO job_state (job_id, last_fire_at, last_fire_id, next_fire_at, consecutive_failures, updated_at)
         VALUES (?, ?, ?, ?, ?, ?)
         ON CONFLICT(job_id) DO UPDATE SET
           last_fire_at = excluded.last_fire_at,
           last_fire_id = excluded.last_fire_id,
           next_fire_at = excluded.next_fire_at,
           consecutive_failures = excluded.consecutive_failures,
           updated_at = excluded.updated_at`,
      )
      .run(
        next.jobId,
        next.lastFireAt ?? null,
        next.lastFireId ?? null,
        next.nextFireAt ?? null,
        next.consecutiveFailures,
        next.updatedAt,
      );
  }

  /**
   * 删除任务运行态（执行历史保留；声明删除时清投影）
   *
   * @param jobId - 任务 id
   */
  deleteState(jobId: string): void {
    this.db.prepare('DELETE FROM job_state WHERE job_id = ?').run(jobId);
  }

  /**
   * 事务内执行（点火记账用）
   *
   * @param fn - 同步事务体
   */
  transaction<T>(fn: () => T): T {
    this.db.exec('BEGIN');
    try {
      const out = fn();
      this.db.exec('COMMIT');
      return out;
    } catch (err) {
      try {
        this.db.exec('ROLLBACK');
      } catch {
        // rollback 失败仅出现在事务已结束时；吞掉以免掩盖原始错误
      }
      throw err;
    }
  }
}