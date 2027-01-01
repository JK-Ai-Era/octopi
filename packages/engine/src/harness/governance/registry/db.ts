/**
 * RegistryDatabase — OCTOPI_HOME/registry.db
 *
 * 租户与定义面的权威数据（arch/multi-tenancy.md §3）。单机起步落在 gateway 进程内
 * （Q12），API 按服务化契约设计——分布式时迁 C 机服务、调用面不变。
 */

import { mkdir } from 'node:fs/promises';
import { dirname, join } from 'node:path';
import type { DatabaseSync } from 'node:sqlite';

export interface RegistryDatabaseOptions {
  dbPath?: string;
  wal?: boolean;
  busyTimeoutMs?: number;
}

export interface RegistryPaths {
  dbPath: string;
}

/** definition JSON 已移除的死键（2027-01-01 白名单收缩，arch/config-governance.md §9.1）：
 * 自始无消费者（`normalizeConfigRaw` 剥除、展示走 `agents.name` 列）。存量 JSON 残留由
 * createTables 开库幂等剥除（行为中性），新输入由 registry-bridge 白名单拒绝（fail-loud）——
 * 两处共用本清单，勿复制。 */
export const REMOVED_DEFINITION_KEYS: readonly string[] = ['name', 'description'];

/**
 * 解析 registry 数据面路径
 *
 * @param octopiHome - OCTOPI_HOME 绝对路径
 */
export function resolveRegistryPaths(octopiHome: string): RegistryPaths {
  return { dbPath: join(octopiHome, 'registry.db') };
}

export class RegistryDatabase {
  private db: DatabaseSync;

  private constructor(db: DatabaseSync) {
    this.db = db;
  }

  /**
   * 打开/创建 registry.db（Node >= 24 node:sqlite）
   */
  static async create(options?: RegistryDatabaseOptions): Promise<RegistryDatabase> {
    let DatabaseSyncCtor: typeof DatabaseSync;
    try {
      const mod = await import('node:sqlite');
      DatabaseSyncCtor = mod.DatabaseSync;
    } catch {
      throw new Error(
        `RegistryDatabase requires Node.js >= 24 built-in "node:sqlite". process.version=${process.version}`,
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

    const rdb = new RegistryDatabase(db);
    rdb.createTables();
    return rdb;
  }

  private createTables(): void {
    this.db.exec(`
      CREATE TABLE IF NOT EXISTS tenants (
        tenant_id   TEXT PRIMARY KEY,
        name        TEXT NOT NULL UNIQUE,
        created_at  INTEGER NOT NULL
      );

      CREATE TABLE IF NOT EXISTS users (
        user_id           TEXT PRIMARY KEY,
        tenant_id         TEXT NOT NULL,
        name              TEXT NOT NULL UNIQUE,
        is_platform_admin INTEGER NOT NULL DEFAULT 0,
        role              TEXT NOT NULL DEFAULT 'member',
        status            TEXT NOT NULL DEFAULT 'active',
        created_at        INTEGER NOT NULL
      );

      CREATE TABLE IF NOT EXISTS agents (
        agent_id       TEXT PRIMARY KEY,
        tenant_id      TEXT NOT NULL,
        owner_user_id  TEXT NOT NULL,
        visibility     TEXT NOT NULL DEFAULT 'private',
        name           TEXT NOT NULL,
        definition     TEXT NOT NULL DEFAULT '{}',
        home_ref       TEXT,
        created_at     INTEGER NOT NULL,
        updated_at     INTEGER NOT NULL
      );
      CREATE UNIQUE INDEX IF NOT EXISTS idx_agents_tenant_name
        ON agents(tenant_id, name);

      CREATE TABLE IF NOT EXISTS bindings (
        binding_id     TEXT PRIMARY KEY,
        tenant_id      TEXT NOT NULL,
        platform       TEXT NOT NULL,
        identity       TEXT NOT NULL,
        agent_id       TEXT NOT NULL,
        owner_user_id  TEXT,
        session_policy TEXT NOT NULL DEFAULT 'per-user',
        created_at     INTEGER NOT NULL,
        UNIQUE (tenant_id, platform, identity)
      );

      CREATE TABLE IF NOT EXISTS mounts (
        mount_id      TEXT PRIMARY KEY,
        tenant_id     TEXT NOT NULL,
        consumer_type TEXT NOT NULL,
        consumer_id   TEXT NOT NULL,
        source_type   TEXT NOT NULL,
        source_id     TEXT NOT NULL,
        agent_ref     TEXT,
        created_at    INTEGER NOT NULL,
        UNIQUE (tenant_id, consumer_type, consumer_id, source_type, source_id)
      );

      CREATE TABLE IF NOT EXISTS knowledge_sources (
        source_id  TEXT PRIMARY KEY,
        scope      TEXT NOT NULL,
        tenant_id  TEXT,
        name       TEXT NOT NULL,
        created_at INTEGER NOT NULL
      );

      CREATE TABLE IF NOT EXISTS auth_tokens (
        token      TEXT PRIMARY KEY,
        user_id    TEXT NOT NULL,
        created_at INTEGER NOT NULL
      );

      CREATE TABLE IF NOT EXISTS model_offerings (
        offering_id    TEXT PRIMARY KEY,
        display_name   TEXT NOT NULL,
        provider_ref   TEXT NOT NULL,
        model_id       TEXT NOT NULL,
        context_window INTEGER,
        reasoning      INTEGER,
        offering_type  TEXT NOT NULL DEFAULT 'model',
        enabled        INTEGER NOT NULL DEFAULT 1,
        created_at     INTEGER NOT NULL,
        updated_at     INTEGER NOT NULL,
        UNIQUE (provider_ref, model_id)
      );

      CREATE TABLE IF NOT EXISTS tenant_entitlements (
        tenant_id       TEXT NOT NULL,
        offering_id     TEXT NOT NULL,
        enabled         INTEGER NOT NULL DEFAULT 1,
        quota_policy_id TEXT,
        created_at      INTEGER NOT NULL,
        updated_at      INTEGER NOT NULL,
        PRIMARY KEY (tenant_id, offering_id)
      );

      CREATE TABLE IF NOT EXISTS user_entitlements (
        user_id         TEXT NOT NULL,
        tenant_id       TEXT NOT NULL,
        offering_id     TEXT NOT NULL,
        enabled         INTEGER NOT NULL DEFAULT 1,
        quota_policy_id TEXT,
        created_at      INTEGER NOT NULL,
        updated_at      INTEGER NOT NULL,
        PRIMARY KEY (user_id, offering_id)
      );

      CREATE TABLE IF NOT EXISTS quota_policies (
        quota_policy_id TEXT PRIMARY KEY,
        name            TEXT NOT NULL,
        period          TEXT NOT NULL DEFAULT 'calendar-month',
        limits          TEXT NOT NULL DEFAULT '{}',
        scope           TEXT NOT NULL,
        subject_id      TEXT NOT NULL,
        created_at      INTEGER NOT NULL,
        updated_at      INTEGER NOT NULL,
        UNIQUE (scope, subject_id)
      );
    `);
    // mounts.agent_ref（T3b）：session 挂载的反物化锚（消费会话所属 agent）；
    // 存量库补列
    const mountCols = this.db.prepare('PRAGMA table_info(mounts)').all() as Array<{ name: string }>;
    if (!mountCols.some((c) => c.name === 'agent_ref')) {
      this.db.exec('ALTER TABLE mounts ADD COLUMN agent_ref TEXT');
    }
    // 密码认证面（product-onboarding.md §6）：users 补 scrypt 列、auth_tokens 补过期列；
    // 存量库补列（同 agent_ref 先例；NULL = 无密码/不过期，兼容存量）
    const userCols = this.db.prepare('PRAGMA table_info(users)').all() as Array<{ name: string }>;
    if (!userCols.some((c) => c.name === 'password_hash')) {
      this.db.exec('ALTER TABLE users ADD COLUMN password_hash TEXT');
    }
    if (!userCols.some((c) => c.name === 'password_salt')) {
      this.db.exec('ALTER TABLE users ADD COLUMN password_salt TEXT');
    }
    // fork 1b（2026-12-25）：租户内两级角色。存量行回填 'admin'——此前无角色区分、
    // 成员本就持有完整租户内管理权（MIN-5 口径），回填 member 会静默削权；新成员
    // 由 createUserInTenant 显式落 'member'（列缺省同值，fail-safe）。
    if (!userCols.some((c) => c.name === 'role')) {
      this.db.exec("ALTER TABLE users ADD COLUMN role TEXT NOT NULL DEFAULT 'member'");
      this.db.exec("UPDATE users SET role = 'admin'");
    }
    // E4 账号生命周期（arch/enterprise-platform.md §5）：users.status 停用位。存量行
    // 缺省 'active'（既有用户均正常，无需回填；disabled 由 setUserStatus 显式置）。
    if (!userCols.some((c) => c.name === 'status')) {
      this.db.exec("ALTER TABLE users ADD COLUMN status TEXT NOT NULL DEFAULT 'active'");
    }
    const tokenCols = this.db.prepare('PRAGMA table_info(auth_tokens)').all() as Array<{ name: string }>;
    if (!tokenCols.some((c) => c.name === 'expires_at')) {
      this.db.exec('ALTER TABLE auth_tokens ADD COLUMN expires_at INTEGER');
    }
    // E4 offeringType=feature 扩展位（§7，schema only，不实现）：model_offerings 补
    // offering_type；存量行缺省 'model'（现有目录条目均为 LLM，无 feature 语义实现）。
    const offeringCols = this.db.prepare('PRAGMA table_info(model_offerings)').all() as Array<{ name: string }>;
    if (!offeringCols.some((c) => c.name === 'offering_type')) {
      this.db.exec("ALTER TABLE model_offerings ADD COLUMN offering_type TEXT NOT NULL DEFAULT 'model'");
    }

    // 渠道 owner（拍板「谁的 bot 谁负责」）：bindings 补 owner_user_id；
    // 存量行保持 NULL = 无主 legacy（渠道 run 只判租户集），新建绑定默认=创建者。
    const bindingCols = this.db.prepare('PRAGMA table_info(bindings)').all() as Array<{ name: string }>;
    if (!bindingCols.some((c) => c.name === 'owner_user_id')) {
      this.db.exec('ALTER TABLE bindings ADD COLUMN owner_user_id TEXT');
    }

    // definition 死键剥除（arch/config-governance.md §9.1）：存量 JSON 里 REMOVED_DEFINITION_KEYS
    // 残留剥掉——键值从未生效（normalizeConfigRaw 剥除），剥除行为中性；每次开库幂等扫（表小），
    // 新写入已被 registry-bridge 白名单拒（fail-loud），这里只兜升级前的存量。
    const stripStmt = this.db.prepare('UPDATE agents SET definition = ? WHERE agent_id = ?');
    for (const row of this.db.prepare('SELECT agent_id, definition FROM agents').all() as Array<{
      agent_id: string;
      definition: string;
    }>) {
      let parsed: unknown;
      try {
        parsed = JSON.parse(row.definition);
      } catch {
        // 非法 JSON 不在开库期修：fail-loud 归 materialize（registry_invalid_definition），
        // 这里只做行为中性的键剥除，不吞解析错误、不改写坏行
        continue;
      }
      if (typeof parsed !== 'object' || parsed === null || Array.isArray(parsed)) continue;
      const entry = parsed as Record<string, unknown>;
      if (!REMOVED_DEFINITION_KEYS.some((k) => k in entry)) continue;
      for (const k of REMOVED_DEFINITION_KEYS) delete entry[k];
      stripStmt.run(JSON.stringify(entry), row.agent_id);
    }
  }

  get raw(): DatabaseSync {
    return this.db;
  }

  close(): void {
    this.db.close();
  }
}
