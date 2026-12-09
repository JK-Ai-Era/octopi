/**
 * AgentDatabase — Per-agent SQLite 数据库管理
 *
 * 每个 agent 拥有独立的 SQLite 数据库文件（agent.db），
 * 存储 Memory、Cognition、Wisdom、Knowledge 注册表数据。
 *
 * 路径约定：由宿主通过 `dbPath` 传入。推荐放在 agent home 下
 * （例如 `<agentHome>/agent.db`）；init **不会**预建 `memory/`、`wisdom/`
 * 目录——那两层已不是文件目录，而是本库中的表。
 * 未传 `dbPath` 时默认 `:memory:`（仅开发/测试）。
 *
 * @module
 */

import { randomUUID } from 'node:crypto';
import { mkdir } from 'node:fs/promises';
import { dirname } from 'node:path';
import type { DatabaseSync } from 'node:sqlite';
import { ensureMemoryVecTable, loadSqliteVecOrDegrade } from './sqlite-vec.js';
import { normName } from '../cognition-seeds.js';

export interface AgentDatabaseOptions {
  /** 数据库文件路径（默认 ':memory:'） */
  dbPath?: string;
  /** WAL 模式（默认 true） */
  wal?: boolean;
  /** busy timeout（毫秒，默认 5000；与 journal mode 无关） */
  busyTimeoutMs?: number;
  /** 尝试加载 sqlite-vec 扩展（默认 false） */
  sqliteVec?: boolean | { extensionPath?: string; require?: boolean };
  /** 向量维度；配合 sqlite-vec 时用于创建 memory_vec 虚拟表 */
  vectorDimensions?: number;
}

export class AgentDatabase {
  private db: DatabaseSync;
  private _sqliteVec = false;
  private _vecDimensions: number | null = null;

  private constructor(db: DatabaseSync) {
    this.db = db;
  }

  /**
   * 异步工厂方法（内置 node:sqlite，需 Node.js >= 24）
   */
  static async create(options?: AgentDatabaseOptions): Promise<AgentDatabase> {
    let DatabaseSyncCtor: typeof DatabaseSync;
    try {
      const mod = await import('node:sqlite');
      DatabaseSyncCtor = mod.DatabaseSync;
    } catch {
      throw new Error(
        `AgentDatabase requires Node.js >= 24 built-in "node:sqlite". Current process.version=${process.version}`
      );
    }

    const dbPath = options?.dbPath ?? ':memory:';

    // 确保目录存在
    if (dbPath !== ':memory:') {
      await mkdir(dirname(dbPath), { recursive: true });
    }

    const wantVec = Boolean(options?.sqliteVec);
    // timeout 独立于 WAL：对齐 better-sqlite3 默认 busy_timeout=5000
    // FK 保持关闭以对齐 better-sqlite3 默认行为（concept_edges 旧数据兼容）
    // allowExtension 仅在请求 sqlite-vec 时打开（Node 构造后无法补开）
    const db = new DatabaseSyncCtor(dbPath, {
      timeout: options?.busyTimeoutMs ?? 5000,
      allowExtension: wantVec,
      enableForeignKeyConstraints: false,
    });

    if (options?.wal !== false) {
      db.exec('PRAGMA journal_mode = WAL');
    }

    const agentDb = new AgentDatabase(db);
    agentDb.createTables();

    // 可选：sqlite-vec + memory_vec 虚拟表
    const vecOpt = options?.sqliteVec;
    // AgentDatabase 缺省 = 不加载（与 KnowledgeDatabase 的「缺省尝试」不同；缺省在类上显式归一，防再吃 undefined 语义）
    agentDb._sqliteVec = await loadSqliteVecOrDegrade(db, vecOpt ?? false, 'agent.db');
    if (agentDb._sqliteVec && options?.vectorDimensions) {
      const ok = ensureMemoryVecTable(db, options.vectorDimensions);
      // require 档覆盖「实际可用」而不仅是扩展加载：建表失败同样 fail-loud（契约一致，M4）
      if (!ok && typeof vecOpt === 'object' && vecOpt.require === true) {
        throw new Error(
          "sqlite_vec_table_failed: memory_vec table creation failed under vectorEngine='sqlite-vec'",
        );
      }
      agentDb._vecDimensions = ok ? options.vectorDimensions : null;
    }

    return agentDb;
  }

  /** sqlite-vec 扩展是否已加载 */
  get sqliteVecEnabled(): boolean {
    return this._sqliteVec;
  }

  /** 已创建的 vec 表维度；未启用时为 null */
  get vectorDimensions(): number | null {
    return this._vecDimensions;
  }

  /** 旧库升级：补齐 memories 治理列 + 旧类型映射（必须在依赖新列的 INDEX 之前） */
  private migrateMemoryColumns(): void {
    const cols = [
      ["status", "TEXT NOT NULL DEFAULT 'active'"],
      ['channel', 'TEXT'],
      ['future_use', 'TEXT'],
      ["anchors", "TEXT NOT NULL DEFAULT '[]'"],
      ['evidence', 'TEXT'],
      ['reinforced_at', 'INTEGER'],
      ['as_of', 'INTEGER'],
      ['deleted', 'INTEGER NOT NULL DEFAULT 0'],
      ['deleted_at', 'INTEGER'],
      ['deleted_by', 'TEXT'],
      ['deleted_reason', 'TEXT'],
      ['deleted_meta', 'TEXT'],
      // OP-2 语义巡检对立标注（JSON id 数组；对端消亡由 govern 巡检惰性清除）
      ['conflict_with', 'TEXT'],
      // 向量空间签名（见 embeddingSignature）；NULL = 产自签名出现之前的版本
      ['embedding_signature', 'TEXT'],
    ] as const;
    for (const [name, ddl] of cols) {
      try {
        this.db.exec(`ALTER TABLE memories ADD COLUMN ${name} ${ddl}`);
      } catch {
        // column already exists
      }
    }

    // 旧 MemoryType → fact/method/norm（一次数据迁移，幂等）
    this.db.exec(`
      UPDATE memories SET type = CASE type
        WHEN 'preference' THEN 'norm'
        WHEN 'decision' THEN 'norm'
        WHEN 'lesson' THEN 'method'
        WHEN 'discovery' THEN 'fact'
        WHEN 'context' THEN 'fact'
        WHEN 'relationship' THEN 'fact'
        ELSE type
      END
      WHERE type IN ('preference','decision','lesson','discovery','context','relationship')
    `);
  }

  /**
   * Cognition 表结构一次性重建（概念图未投入生产；发现旧列即 DROP 重建）。
  /**
   * Cognition 表结构迁移：旧结构（pre-R5，缺 kind/status/domain 等）发现即 DROP 重建；
   * **新结构库（概念图已载真实数据）绝不 DROP**——缺列只补列（ALTER），缺结构才重建。
   * 禁止对旧 `concepts(name)` UNIQUE 语义做兼容——义项允许多节点同名。
   */
  private migrateConceptTables(): void {
    let needsRebuild = false;
    try {
      const cols = this.db.prepare('PRAGMA table_info(concepts)').all() as Array<{ name: string }>;
      const names = new Set(cols.map((c) => c.name));
      if (cols.length > 0 && (!names.has('kind') || !names.has('status') || !names.has('domain'))) {
        needsRebuild = true;
      }
    } catch {
      // table missing — CREATE IF NOT EXISTS will handle
    }
    try {
      const edgeCols = this.db.prepare('PRAGMA table_info(concept_edges)').all() as Array<{ name: string }>;
      const edgeNames = new Set(edgeCols.map((c) => c.name));
      if (edgeCols.length > 0 && (!edgeNames.has('status') || !edgeNames.has('basis'))) {
        needsRebuild = true;
      }
    } catch {
      // ignore
    }

    if (!needsRebuild) {
      // description_history 是纯增量列：旧表 ALTER 补列。
      // 概念图已载真实数据，此处绝不 DROP——缺列只补列，只有缺结构才重建。
      // 先查列再 ALTER（F5）：不用异常做控制流，迁移失败不伪装成「列已存在」。
      try {
        const cols = this.db.prepare('PRAGMA table_info(concepts)').all() as Array<{ name: string }>;
        // 新库（表尚不存在）：CREATE TABLE IF NOT EXISTS 将带新列建表，无需 ALTER
        if (cols.length > 0) {
          const missing = ['description_history', 'aliases'].filter(
            (c) => !cols.some((col) => col.name === c),
          );
          for (const c of missing) {
            this.db.exec(`ALTER TABLE concepts ADD COLUMN ${c} TEXT NOT NULL DEFAULT '[]'`);
          }
          // name_key / embedding_version（OP-9R 9R-a）：物化归一列 + 向量格式版本
          const missingKeys = ['name_key', 'embedding_version'].filter(
            (c) => !cols.some((col) => col.name === c),
          );
          for (const c of missingKeys) {
            this.db.exec(
              c === 'name_key'
                ? 'ALTER TABLE concepts ADD COLUMN name_key TEXT'
                : 'ALTER TABLE concepts ADD COLUMN embedding_version INTEGER NOT NULL DEFAULT 0',
            );
          }
        }
        // concept_edges_aux.description：候选期保留边释义（M1），纯增量列同规则补列
        const auxCols = this.db
          .prepare('PRAGMA table_info(concept_edges_aux)')
          .all() as Array<{ name: string }>;
        if (auxCols.length > 0 && !auxCols.some((col) => col.name === 'description')) {
          this.db.exec(`ALTER TABLE concept_edges_aux ADD COLUMN description TEXT`);
        }
        // name_key 回填（OP-9R 9R-a）：物化 normName(name)——SQLite LOWER() 折不了非 ASCII，
        // 归一必须走 JS 单一真源（cognition-seeds.normName）。幂等：只补 NULL 行。
        // 表存在才回填（新库此处 concepts 尚未创建——CREATE 将带列建空表，无需回填）。
        if (cols.length > 0) {
          const orphans = this.db
            .prepare('SELECT id, name FROM concepts WHERE name_key IS NULL')
            .all() as Array<{ id: string; name: string }>;
          if (orphans.length > 0) {
            const upd = this.db.prepare('UPDATE concepts SET name_key = ? WHERE id = ?');
            for (const r of orphans) upd.run(normName(r.name), r.id);
          }
        }
      } catch (e) {
        // PRAGMA/ALTER 失败必须显式冒泡：吞掉会让缺列库在首次定义覆盖时才炸
        throw new Error(`concept description_history migration failed: ${(e as Error).message}`);
      }
      return;
    }

    this.db.exec(`
      DROP TABLE IF EXISTS concept_edges_aux;
      DROP TABLE IF EXISTS concept_merge_candidates;
      DROP TABLE IF EXISTS concept_alias_keys;
      DROP TABLE IF EXISTS concept_edges;
      DROP TABLE IF EXISTS concepts;
    `);
  }

  /**
   * Wisdom 一次性重建：旧 content 形态无兼容价值，发现即 DROP（maxim 表随后 CREATE）。
   */
  private migrateWisdomTable(): void {
    let needsRebuild = false;
    try {
      const cols = this.db.prepare('PRAGMA table_info(wisdom)').all() as Array<{ name: string }>;
      const names = new Set(cols.map((c) => c.name));
      if (cols.length > 0 && (!names.has('statement') || names.has('content') || names.has('derived_from'))) {
        needsRebuild = true;
      }
    } catch {
      // table missing — CREATE IF NOT EXISTS will handle
    }
    if (!needsRebuild) return;
    this.db.exec(`DROP TABLE IF EXISTS wisdom`);
  }

  /**
   * 创建所有表结构
   *
   * 顺序：CREATE TABLE IF NOT EXISTS → migrate 旧库列 → CREATE INDEX。
   * 否则旧 agent.db 上对 `deleted` 建索引会直接 SQLITE_ERROR，导致 memoryStore 无法注入。
   */
  private createTables(): void {
    this.db.exec(`
      -- ── Memory 表 ──
      CREATE TABLE IF NOT EXISTS memories (
        id              TEXT PRIMARY KEY,
        type            TEXT NOT NULL,
        content         TEXT NOT NULL,
        source          TEXT NOT NULL,
        confidence      REAL NOT NULL DEFAULT 0.5,
        importance      REAL NOT NULL DEFAULT 0.5,
        access_count    INTEGER NOT NULL DEFAULT 0,
        last_accessed_at INTEGER NOT NULL,
        created_at      INTEGER NOT NULL,
        decay_factor    REAL NOT NULL DEFAULT 1.0,
        tags            TEXT NOT NULL DEFAULT '[]',
        embedding       TEXT,
        status          TEXT NOT NULL DEFAULT 'active',
        channel         TEXT,
        future_use      TEXT,
        anchors         TEXT NOT NULL DEFAULT '[]',
        evidence        TEXT,
        reinforced_at   INTEGER,
        as_of           INTEGER,
        deleted         INTEGER NOT NULL DEFAULT 0,
        deleted_at      INTEGER,
        deleted_by      TEXT,
        deleted_reason  TEXT,
        deleted_meta    TEXT,
        conflict_with   TEXT,
        embedding_signature TEXT
      );
    `);

    // 旧库可能仍是无 deleted/status 的 schema —— 先补列再建索引
    this.migrateMemoryColumns();
    this.migrateConceptTables();
    this.migrateWisdomTable();

    this.db.exec(`
      CREATE INDEX IF NOT EXISTS idx_memories_type ON memories(type);
      CREATE INDEX IF NOT EXISTS idx_memories_confidence ON memories(confidence);
      CREATE INDEX IF NOT EXISTS idx_memories_importance ON memories(importance);
      CREATE INDEX IF NOT EXISTS idx_memories_created ON memories(created_at);
      CREATE INDEX IF NOT EXISTS idx_memories_deleted ON memories(deleted);

      -- ── Concept 表（cognition-graph-formation；义项可同名多节点）──
      CREATE TABLE IF NOT EXISTS concepts (
        id          TEXT PRIMARY KEY,
        name        TEXT NOT NULL,
        name_key    TEXT,
        kind        TEXT NOT NULL DEFAULT 'construct',
        description TEXT,
        description_history TEXT NOT NULL DEFAULT '[]',
        aliases     TEXT NOT NULL DEFAULT '[]',
        frequency   INTEGER NOT NULL DEFAULT 1,
        memory_ids  TEXT NOT NULL DEFAULT '[]',
        domain      TEXT NOT NULL DEFAULT '[]',
        status      TEXT NOT NULL DEFAULT 'shadow',
        embedding   TEXT,
        embedding_version INTEGER NOT NULL DEFAULT 0,
        created_at  INTEGER NOT NULL,
        updated_at  INTEGER NOT NULL
      );

      CREATE TABLE IF NOT EXISTS concept_edges (
        id            TEXT PRIMARY KEY,
        source_id     TEXT NOT NULL,
        target_id     TEXT NOT NULL,
        relation_type TEXT NOT NULL,
        strength      REAL NOT NULL DEFAULT 0.5,
        description   TEXT,
        status        TEXT NOT NULL DEFAULT 'shadow',
        basis         TEXT NOT NULL DEFAULT '{}',
        created_at    INTEGER NOT NULL,
        updated_at    INTEGER NOT NULL,
        UNIQUE(source_id, target_id, relation_type)
      );

      CREATE TABLE IF NOT EXISTS concept_merge_candidates (
        id               TEXT PRIMARY KEY,
        left_id          TEXT NOT NULL,
        right_id         TEXT NOT NULL,
        reason           TEXT NOT NULL,
        distance         REAL,
        fingerprint_diff TEXT NOT NULL DEFAULT '[]',
        status           TEXT NOT NULL DEFAULT 'open',
        created_at       INTEGER NOT NULL,
        resolved_at      INTEGER,
        resolved_action  TEXT
      );

      CREATE TABLE IF NOT EXISTS concept_edges_aux (
        id          TEXT PRIMARY KEY,
        edge_key    TEXT NOT NULL,
        kind        TEXT NOT NULL,
        memory_ids  TEXT NOT NULL DEFAULT '[]',
        cue         TEXT NOT NULL DEFAULT '',
        description TEXT,
        note        TEXT,
        created_at  INTEGER NOT NULL
      );

      -- ── 概念出生候选（复现计票区：1 票暂存、满 2 票转正、TTL 到期遗忘）──
      -- 候选按 (name_key, kind) 分桶：同名不同 kind 各自计票（义项冲突交出生侧裁决）
      CREATE TABLE IF NOT EXISTS concept_birth_candidates (
        id          TEXT PRIMARY KEY,
        name_key    TEXT NOT NULL,
        name        TEXT NOT NULL,
        kind        TEXT NOT NULL DEFAULT 'construct',
        description TEXT,
        domain      TEXT NOT NULL DEFAULT '[]',
        aliases     TEXT NOT NULL DEFAULT '[]',
        memory_ids  TEXT NOT NULL DEFAULT '[]',
        created_at  INTEGER NOT NULL,
        updated_at  INTEGER NOT NULL,
        expires_at  INTEGER NOT NULL,
        UNIQUE(name_key, kind)
      );

      -- ── 概念别名展开表（concept_aliases 物化索引；真源 = concepts.aliases 列）──
      -- 跨名合并/人工裁决挂载的别名在此可查（alias_key = normName(alias)）；来源可审计
      CREATE TABLE IF NOT EXISTS concept_alias_keys (
        alias_key   TEXT NOT NULL,
        concept_id  TEXT NOT NULL,
        source      TEXT NOT NULL DEFAULT 'extract',
        created_at  INTEGER NOT NULL,
        UNIQUE(alias_key, concept_id)
      );

      CREATE INDEX IF NOT EXISTS idx_concepts_name ON concepts(name);
      CREATE INDEX IF NOT EXISTS idx_concepts_name_key ON concepts(name_key);
      CREATE INDEX IF NOT EXISTS idx_alias_keys_concept ON concept_alias_keys(concept_id);
      CREATE INDEX IF NOT EXISTS idx_concepts_status ON concepts(status);
      CREATE INDEX IF NOT EXISTS idx_concepts_kind ON concepts(kind);
      CREATE INDEX IF NOT EXISTS idx_edges_source ON concept_edges(source_id);
      CREATE INDEX IF NOT EXISTS idx_edges_target ON concept_edges(target_id);
      CREATE INDEX IF NOT EXISTS idx_edges_type ON concept_edges(relation_type);
      CREATE INDEX IF NOT EXISTS idx_edges_status ON concept_edges(status);
      CREATE INDEX IF NOT EXISTS idx_merge_candidates_status ON concept_merge_candidates(status);
      CREATE INDEX IF NOT EXISTS idx_birth_candidates_key ON concept_birth_candidates(name_key);
      CREATE INDEX IF NOT EXISTS idx_birth_candidates_expires ON concept_birth_candidates(expires_at);

      -- ── 召回地板校准（OP-RECALL-1 P2；写者 = SqliteMemoryStore 校准任务）──
      -- floor = 无关题库对活语料「最佳分」的分位数；按向量空间签名分域
      CREATE TABLE IF NOT EXISTS recall_floor_calibration (
        signature         TEXT NOT NULL,
        query_set_version TEXT NOT NULL,
        corpus_size       INTEGER NOT NULL,
        quantile          REAL NOT NULL,
        floor             REAL NOT NULL,
        p99               REAL NOT NULL,
        mean              REAL NOT NULL,
        sample_count      INTEGER NOT NULL,
        computed_at       INTEGER NOT NULL,
        PRIMARY KEY (signature, query_set_version)
      );

      -- ── 校准题库查询嵌入缓存（换签名才重嵌；语料增长重算零 API 成本）──
      CREATE TABLE IF NOT EXISTS recall_calibration_queries (
        signature         TEXT NOT NULL,
        query_set_version TEXT NOT NULL,
        idx               INTEGER NOT NULL,
        embedding         TEXT NOT NULL,
        PRIMARY KEY (signature, query_set_version, idx)
      );

      -- ── 召回遥测（OP-RECALL-1 P3；本地计量 + 轮转，永不进 Memory/Cognition）──
      CREATE TABLE IF NOT EXISTS recall_telemetry (
        id          INTEGER PRIMARY KEY AUTOINCREMENT,
        kind        TEXT NOT NULL,
        entry_id    TEXT,
        query_text  TEXT,
        similarity  REAL,
        floor       REAL,
        anchor_hash TEXT,
        token_count INTEGER,
        signature   TEXT NOT NULL DEFAULT '',
        created_at  INTEGER NOT NULL
      );
      CREATE INDEX IF NOT EXISTS idx_recall_telemetry_kind ON recall_telemetry(kind, id);

      -- ── floor_pass 分布桶（top-1 余弦直方图聚合计数，审计 FP 用；按签名分域）──
      CREATE TABLE IF NOT EXISTS recall_floor_pass_buckets (
        signature TEXT NOT NULL DEFAULT '',
        bucket    TEXT NOT NULL,
        count     INTEGER NOT NULL DEFAULT 0,
        PRIMARY KEY (signature, bucket)
      );

      -- ── 闸门计数（OP-RECALL-2 P2'：放行/拦截/回退，单调累计；按签名分域）──
      CREATE TABLE IF NOT EXISTS recall_gate_stats (
        signature TEXT NOT NULL DEFAULT '',
        kind      TEXT NOT NULL,
        count     INTEGER NOT NULL DEFAULT 0,
        PRIMARY KEY (signature, kind)
      );

      -- ── 注入遥测计数（OP-RECALL-3 R6：wisdom/cognition 装配面，纯计数不落文本）──
      CREATE TABLE IF NOT EXISTS layer_inject_stats (
        layer      TEXT NOT NULL,
        key        TEXT NOT NULL,
        count      INTEGER NOT NULL DEFAULT 0,
        updated_at INTEGER NOT NULL,
        PRIMARY KEY (layer, key)
      );

      -- ── wisdom per-entry 挑选计数（R4 trial 轮转数据源；曝光≠使用，applied 归结局环；
      --     挑选即计含被截断者——轮转推进不依赖完整上屏，防队首卡死）──
      CREATE TABLE IF NOT EXISTS wisdom_exposure (
        entry_id        TEXT PRIMARY KEY,
        exposed_count   INTEGER NOT NULL DEFAULT 0,
        last_exposed_at INTEGER NOT NULL
      );

      -- ── Wisdom 表（maxim）──旧 content 形态在 migrateWisdomSchema 一次性拆除
      CREATE TABLE IF NOT EXISTS wisdom (
        id                    TEXT PRIMARY KEY,
        statement             TEXT NOT NULL,
        rationale             TEXT,
        scenario_json         TEXT NOT NULL DEFAULT '{"problemTypes":[]}',
        effect_json           TEXT NOT NULL DEFAULT '{}',
        status                TEXT NOT NULL DEFAULT 'trial',
        confidence            REAL NOT NULL DEFAULT 0.5,
        priority              INTEGER NOT NULL DEFAULT 30,
        derived_from_json     TEXT NOT NULL DEFAULT '{"memoryIds":[]}',
        exceptions_json       TEXT NOT NULL DEFAULT '[]',
        counterevidence_json  TEXT NOT NULL DEFAULT '[]',
        outcomes_json         TEXT NOT NULL DEFAULT '{"applied":0,"cited":0,"assisted":0,"contested":0}',
        origin                TEXT NOT NULL DEFAULT 'distilled',
        kind                  TEXT NOT NULL DEFAULT 'generalize',
        superseded_by         TEXT,
        created_at            INTEGER NOT NULL,
        updated_at            INTEGER NOT NULL
      );
      CREATE INDEX IF NOT EXISTS idx_wisdom_status ON wisdom(status);
      CREATE INDEX IF NOT EXISTS idx_wisdom_priority ON wisdom(priority);

      -- ── Wisdom 归因窗口（弱归因验证：run 收尾记账，判官批量判决）──
      CREATE TABLE IF NOT EXISTS wisdom_attribution_windows (
        id           TEXT PRIMARY KEY,
        session_id   TEXT NOT NULL,
        agent_id     TEXT,
        query        TEXT NOT NULL DEFAULT '',
        outcome      TEXT NOT NULL DEFAULT '',
        injected_ids TEXT NOT NULL DEFAULT '[]',
        citations    TEXT NOT NULL DEFAULT '[]',
        semantic_hit_ids TEXT NOT NULL DEFAULT '[]',
        created_at   INTEGER NOT NULL,
        judged_at    INTEGER
      );
      CREATE INDEX IF NOT EXISTS idx_wisdom_windows_judged ON wisdom_attribution_windows(judged_at);
      CREATE INDEX IF NOT EXISTS idx_wisdom_windows_created ON wisdom_attribution_windows(created_at);

      -- ── Knowledge Sources 注册表 ──
      CREATE TABLE IF NOT EXISTS knowledge_sources (
        id          TEXT PRIMARY KEY,
        type        TEXT NOT NULL,
        location    TEXT NOT NULL,
        scope       TEXT NOT NULL,
        metadata    TEXT NOT NULL DEFAULT '{}',
        created_at  INTEGER NOT NULL
      );

      -- ── 补录覆盖表（steward 进度；可重建） ──
      CREATE TABLE IF NOT EXISTS memory_backfill (
        session_id    TEXT PRIMARY KEY,
        agent_id      TEXT,
        fingerprint   TEXT NOT NULL,
        status        TEXT NOT NULL,
        reason        TEXT,
        accepted      INTEGER,
        trigger       TEXT,
        attempted_at  INTEGER NOT NULL
      );
      CREATE INDEX IF NOT EXISTS idx_memory_backfill_status ON memory_backfill(status);
    `);

    // wisdom_attribution_windows.semantic_hit_ids（OP-5 评审 F1 记录制）：旧库补列，幂等
    const winCols = this.db
      .prepare('PRAGMA table_info(wisdom_attribution_windows)')
      .all() as Array<{ name: string }>;
    if (winCols.length > 0 && !winCols.some((col) => col.name === 'semantic_hit_ids')) {
      this.db.exec(
        "ALTER TABLE wisdom_attribution_windows ADD COLUMN semantic_hit_ids TEXT NOT NULL DEFAULT '[]'",
      );
    }

    // concept_alias_keys 展开回填（OP-9R 9R-a）：真源 = concepts.aliases 列，此表只是可查
    // 索引。幂等：INSERT OR IGNORE + UNIQUE(alias_key, concept_id)；必须在建表 exec 之后
    // 跑（migrate 阶段此表尚不存在）。单事务批量（评审 F8）：消除逐条自动提交的启动开销。
    // 这也是各写路径漏同步时的自愈兜底（下次启动补齐）——漏同步的会话内缺口由写路径自身负责。
    const aliasRows = this.db
      .prepare('SELECT id, aliases FROM concepts')
      .all() as Array<{ id: string; aliases: string }>;
    const insAlias = this.db.prepare(
      "INSERT OR IGNORE INTO concept_alias_keys (alias_key, concept_id, source, created_at) VALUES (?, ?, 'extract', ?)",
    );
    const aliasNow = Date.now();
    let corruptAliasRows = 0;
    this.db.exec('BEGIN');
    try {
      for (const r of aliasRows) {
        let aliases: unknown;
        try {
          aliases = JSON.parse(r.aliases || '[]');
        } catch {
          corruptAliasRows++; // 损坏 JSON 列可观测（评审 F9）：计数 + warn，不静默
          continue;
        }
        if (!Array.isArray(aliases)) {
          corruptAliasRows++;
          continue;
        }
        for (const a of aliases) {
          if (typeof a !== 'string' || !a.trim()) continue;
          insAlias.run(normName(a), r.id, aliasNow);
        }
      }
      this.db.exec('COMMIT');
    } catch (err) {
      this.db.exec('ROLLBACK');
      throw new Error(`concept_alias_keys backfill failed: ${(err as Error).message}`);
    }
    if (corruptAliasRows > 0) {
      console.warn(
        `[memory-db] concepts.aliases 损坏 ${corruptAliasRows} 行（alias 展开缺失，可查性受损；请修复该列 JSON）`,
      );
    }
  }

  /**
   * 获取原始数据库实例（供子模块使用）
   */
  get raw(): DatabaseSync {
    return this.db;
  }

  /**
   * 确保 memory_vec 虚拟表维度匹配（store 侧在已知 dimensions 后调用）。
   *
   * @returns 是否可用
   */
  ensureMemoryVec(dimensions: number): boolean {
    if (!this._sqliteVec) return false;
    if (this._vecDimensions === dimensions) return true;
    const ok = ensureMemoryVecTable(this.db, dimensions);
    this._vecDimensions = ok ? dimensions : null;
    return ok;
  }

  /**
   * 生成短 ID
   */
  static generateId(prefix?: string): string {
    const id = randomUUID().slice(0, 12);
    return prefix ? `${prefix}_${id}` : id;
  }

  // ── 注入遥测（OP-RECALL-3 R6）──

  private injectStatWarned = false;
  private injectWriteFailed = false;
  private injectReadFailed = false;
  private readonly injectStmtCache = new Map<string, ReturnType<DatabaseSync['prepare']>>();

  private injectStmt(sql: string): ReturnType<DatabaseSync['prepare']> {
    let stmt = this.injectStmtCache.get(sql);
    if (!stmt) {
      stmt = this.db.prepare(sql);
      this.injectStmtCache.set(sql, stmt);
    }
    return stmt;
  }

  /**
   * 注入遥测计数（单调累计）：wisdom/cognition 装配面观测（kept_* 按桶 / dropped / partial /
   * empty / query_empty / seeds 等，key 自由命名空间）。计量面失败不拖垮装配——
   * 丢一次计数可接受，但必须可见（warn 一次 + writeFailed 常置）。
   *
   * @param layer - 层标识（'wisdom' / 'cognition' / …）
   * @param key - 计数键
   * @param n - 增量（缺省 1）
   */
  bumpInjectStat(layer: string, key: string, n = 1): void {
    if (!layer || !key || !(n > 0)) return;
    try {
      this.injectStmt(
        `INSERT INTO layer_inject_stats (layer, key, count, updated_at) VALUES (?, ?, ?, ?)
         ON CONFLICT(layer, key) DO UPDATE SET count = count + excluded.count, updated_at = excluded.updated_at`,
      ).run(layer, key, n, Date.now());
    } catch (err) {
      this.injectWriteFailed = true;
      this.warnInjectStatFailure(err);
    }
  }

  /**
   * per-entry 挑选计数（R4 trial 轮转数据源）。曝光≠使用：applied/used 归结局环
   * （recordOutcomes），本表只记「被挑选注入」（含被预算截断者——轮转推进不依赖完整
   * 上屏，防「被截断→计数不涨→永远排头」队首卡死）。
   *
   * @param entryIds - 本轮 picks 的 wisdom 条目 id（含被截断）
   */
  recordInjectExposure(entryIds: readonly string[]): void {
    if (!entryIds.length) return;
    try {
      const stmt = this.injectStmt(
        `INSERT INTO wisdom_exposure (entry_id, exposed_count, last_exposed_at) VALUES (?, 1, ?)
         ON CONFLICT(entry_id) DO UPDATE SET exposed_count = exposed_count + 1, last_exposed_at = excluded.last_exposed_at`,
      );
      const now = Date.now();
      for (const id of entryIds) stmt.run(id, now);
    } catch (err) {
      this.injectWriteFailed = true;
      this.warnInjectStatFailure(err);
    }
  }

  /**
   * 注入遥测读数（报告/测试用）。
   *
   * @returns 全部计数行（layer, key 升序）+ 降级标记（0 ≠ 未测：writeFailed/readFailed 与
   *   「从未有数据」可区分，沿 `recallGateStats` 先例）
   */
  injectStats(): {
    rows: Array<{ layer: string; key: string; count: number }>;
    writeFailed: boolean;
    readFailed: boolean;
  } {
    let rows: Array<{ layer: string; key: string; count: number }> = [];
    try {
      rows = this.injectStmt('SELECT layer, key, count FROM layer_inject_stats ORDER BY layer, key').all() as Array<{
        layer: string;
        key: string;
        count: number;
      }>;
    } catch (err) {
      this.injectReadFailed = true;
      this.warnInjectStatFailure(err);
    }
    return { rows, writeFailed: this.injectWriteFailed, readFailed: this.injectReadFailed };
  }

  /**
   * wisdom 曝光读数（R4 轮转排序数据源：exposed_count asc）。
   *
   * 注意（评审 n5）：表无 FK/清理，retired/deleted 条目留孤儿行——R4 消费时须与 wisdom
   * 表联查过滤（status NOT IN retired/superseded），不得直接从本表取候选。
   *
   * @returns per-entry 曝光计数（entry_id 升序）+ 降级标记
   */
  wisdomExposureCounts(): {
    counts: Array<{ entryId: string; exposedCount: number; lastExposedAt: number }>;
    writeFailed: boolean;
    readFailed: boolean;
  } {
    let counts: Array<{ entryId: string; exposedCount: number; lastExposedAt: number }> = [];
    try {
      counts = (
        this.injectStmt(
          'SELECT entry_id, exposed_count, last_exposed_at FROM wisdom_exposure ORDER BY entry_id',
        ).all() as Array<{ entry_id: string; exposed_count: number; last_exposed_at: number }>
      ).map((r) => ({
        entryId: r.entry_id,
        exposedCount: r.exposed_count,
        lastExposedAt: r.last_exposed_at,
      }));
    } catch (err) {
      this.injectReadFailed = true;
      this.warnInjectStatFailure(err);
    }
    return { counts, writeFailed: this.injectWriteFailed, readFailed: this.injectReadFailed };
  }

  private warnInjectStatFailure(err: unknown): void {
    // 吞掉的是**计量读写**失败（磁盘/表异常）：丢计数不丢装配；只 warn 一次防日志刷屏
    //（持续失败的可见性由 writeFailed/readFailed 常置标记承载）
    if (this.injectStatWarned) return;
    this.injectStatWarned = true;
    console.warn('[agent-db] inject telemetry degraded:', err instanceof Error ? err.message : err);
  }

  /**
   * 关闭数据库
   */
  close(): void {
    this.db.close();
  }

  /**
   * 统计信息
   */
  stats(): Record<string, number> {
    const tables = [
      'memories',
      'concepts',
      'concept_edges',
      'concept_merge_candidates',
      'concept_edges_aux',
      'concept_birth_candidates',
      'wisdom',
      'knowledge_sources',
    ];
    const result: Record<string, number> = {};
    for (const table of tables) {
      try {
        const row = this.db.prepare(`SELECT COUNT(*) as count FROM ${table}`).get() as { count: number };
        result[table] = row.count;
      } catch {
        result[table] = 0;
      }
    }
    return result;
  }
}
