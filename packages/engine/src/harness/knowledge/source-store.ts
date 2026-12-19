/**
 * KnowledgeSourceStore — 源注册 + 可见性 + catalog 投影
 */

import { randomUUID, createHash } from 'node:crypto';
import { PLATFORM_TENANT_ID } from '@octopi-agent/core/types.js';
import type { KnowledgeCatalogItem } from './catalog-types.js';
import { KnowledgeDatabase } from './db.js';
import { isLocalPathKind, resolveCanonicalLocation } from './location.js';
import {
  ownerFunnelAllows,
  projectGateAllows,
  projectGateSql,
  tenantGateAllows,
  tenantGateSql,
  tenantOwnGateSql,
  tenantPrecedenceOrder,
} from './tenant-gate.js';
import { deriveTopicsFromPaths } from './topics.js';
import { asSourceId } from './types.js';
import type {
  KnowledgeSource,
  KnowledgeSourceId,
  KnowledgeSourceInput,
  KnowledgeSourcePatch,
  KnowledgeScopeRef,
  KnowledgeSourceSync,
} from './types.js';

// debounceMs 仅作为源级覆盖保存；缺省继承 ingest 全局配置（knowledge.load.debounceMs）
const DEFAULT_SYNC: KnowledgeSourceSync = { strategy: 'watch', enabled: true };

function statusBucket(status: string): string {
  if (status === 'ready') return 'ready';
  if (status === 'partial' || status === 'discovering') return 'indexing';
  if (status === 'error') return 'error';
  if (status === 'disabled' || status === 'removed') return 'off';
  return 'pending';
}

/** 规模粗标：`~1.2k files` / `small`（arch/knowledge-layer.md §4.1）；不输出精确 coverage */
function formatFileScale(fileCount: number): string {
  if (fileCount <= 0) return 'empty';
  if (fileCount < 30) return 'small';
  if (fileCount < 1000) return `~${fileCount} files`;
  if (fileCount < 1_000_000) {
    const k = fileCount / 1000;
    return `~${k >= 10 ? Math.round(k) : Math.round(k * 10) / 10}k files`;
  }
  const m = fileCount / 1_000_000;
  return `~${m >= 10 ? Math.round(m) : Math.round(m * 10) / 10}m files`;
}

function scaleLabel(source: KnowledgeSource, fileCount?: number): string | undefined {
  if (fileCount != null && fileCount > 0) return formatFileScale(fileCount);
  const cov = source.coverage;
  if (cov == null) return undefined;
  // 尚无文件规模时用覆盖粗桶；避免 coverage 数字抖动进 catalog fingerprint
  if (cov >= 0.999) return 'ready';
  if (cov >= 0.5) return 'partial';
  return 'indexing';
}

function normalizeScope(scope: KnowledgeScopeRef): KnowledgeScopeRef {
  const key = scope.key?.trim();
  if (!key) throw new Error('scopeRef.key is required');
  if (scope.level === 'global' && key !== 'global') {
    return { level: 'global', key: 'global' };
  }
  return { level: scope.level, key };
}

function deriveDisplayName(location: string): string {
  const cleaned = location.replace(/[\\/]+$/, '');
  const parts = cleaned.split(/[\\/]/).filter(Boolean);
  return parts[parts.length - 1] || location || 'source';
}

function toCatalogItem(
  source: KnowledgeSource,
  extras?: { fileCount?: number; topics?: string[] },
): KnowledgeCatalogItem {
  const human = source.description?.trim();
  const generated = source.generatedDescription?.trim();
  return {
    id: source.id,
    displayName: source.displayName,
    kind: source.kind,
    status: statusBucket(source.status),
    description: human || generated || undefined,
    // 信任分级（human > llm > heuristic）；blocked_secret 的文本是启发式，归 heuristic 档
    ...(human
      ? { descriptionSource: 'human' as const }
      : generated
        ? {
            descriptionSource:
              source.generatedDescriptionSource === 'llm' ? ('llm' as const) : ('heuristic' as const),
          }
        : {}),
    scopeLevel: source.scopeRef.level,
    scaleLabel: scaleLabel(source, extras?.fileCount),
    location: source.location,
    topics: extras?.topics?.length ? extras.topics : undefined,
  };
}

function rowToSource(row: Record<string, unknown>): KnowledgeSource {
  const sync = JSON.parse(String(row.sync_json ?? '{}')) as KnowledgeSourceSync;
  const errors = JSON.parse(String(row.errors_json ?? '[]')) as KnowledgeSource['errors'];
  const network =
    row.network_json == null
      ? undefined
      : (JSON.parse(String(row.network_json)) as KnowledgeSource['network']);
  return {
    id: asSourceId(String(row.id)),
    kind: String(row.kind) as KnowledgeSource['kind'],
    location: String(row.location),
    scopeRef: {
      level: String(row.scope_level) as KnowledgeScopeRef['level'],
      key: String(row.scope_key),
    },
    sync: { ...DEFAULT_SYNC, ...sync },
    tenantId: String(row.tenant_id ?? 'default'),
    // 归属三列 NOT NULL DEFAULT（db.ts 建表/迁移同款）：读取归一到列缺省；visibility
    // 非 'public' 一律归 'private'（与漏斗语义一致，历史脏串不放行）
    registeredBy: String(row.registered_by ?? 'default'),
    visibility: row.visibility === 'public' ? 'public' : 'private',
    fenceExempt: Number(row.fence_exempt ?? 0) === 1,
    status: String(row.status) as KnowledgeSource['status'],
    coverage: row.coverage == null ? undefined : Number(row.coverage),
    errors: errors?.length ? errors : undefined,
    displayName: String(row.display_name),
    description: row.description == null ? undefined : String(row.description),
    generatedDescription:
      row.generated_description == null ? undefined : String(row.generated_description),
    generatedDescriptionSource:
      row.generated_description_source == null
        ? undefined
        : (String(row.generated_description_source) as KnowledgeSource['generatedDescriptionSource']),
    catalogPriority: row.catalog_priority == null ? undefined : Number(row.catalog_priority),
    hiddenFromCatalog: Number(row.hidden_from_catalog) === 1,
    authRef: row.auth_ref == null ? undefined : String(row.auth_ref),
    network,
    discover:
      row.discover_json == null
        ? undefined
        : (JSON.parse(String(row.discover_json)) as KnowledgeSource['discover']),
    lastPolledAt: row.last_polled_at == null ? undefined : Number(row.last_polled_at),
    createdAt: Number(row.created_at),
    updatedAt: Number(row.updated_at),
  };
}

export class KnowledgeSourceStore {
  private db: KnowledgeDatabase;
  /** listVisible 批处理期的 source 行同步缓存（filter 无 await，无并发窗口；平时为 null） */
  private rowCache: Map<string, { tenant_id?: string; registered_by?: string; visibility?: string }> | null = null;
  /** 项目行批处理缓存（评审 m6：防逐源 N+1；与 rowCache 同模式，批次内同步读） */
  private projectRowCache: Map<
    string,
    Array<{ tenant_id?: string; display_name?: string | null; visibility?: string }>
  > | null = null;

  constructor(db: KnowledgeDatabase) {
    this.db = db;
  }

  /**
   * 打开 knowledge.db 上的源注册表
   */
  static async open(options?: { dbPath?: string }): Promise<KnowledgeSourceStore> {
    const db = await KnowledgeDatabase.create(options);
    return new KnowledgeSourceStore(db);
  }

  get database(): KnowledgeDatabase {
    return this.db;
  }

  /**
   * 注册知识源
   */
  register(
    input: KnowledgeSourceInput,
    opts?: {
      tenantId?: string;
      registeredBy?: string;
      visibility?: 'public' | 'private';
      fenceExempt?: boolean;
    },
  ): KnowledgeSource {
    const now = Date.now();
    const id = input.id ?? `ks_${randomUUID().slice(0, 12)}`;
    const displayName = input.displayName?.trim() || deriveDisplayName(input.location);
    const scopeRef = normalizeScope(input.scopeRef);
    const source: KnowledgeSource = {
      id: asSourceId(id),
      kind: input.kind,
      // 落库口 canonical 化（R5 漂移闸前提，location.ts 单源）：所有写者（registerSource/
      // 直写 store）落的本地路径都归 canonical 形态，ingest 复检才有登记快照可比
      location: isLocalPathKind(input.kind) ? resolveCanonicalLocation(input.location) : input.location,
      scopeRef,
      sync: { ...DEFAULT_SYNC, ...input.sync },
      tenantId: opts?.tenantId ?? 'default',
      // 归属三列真写行（缺口 #20 修复）：此前 registeredBy/visibility 不进 INSERT、tenantId
      // 只落领域对象——source 行静默吃列缺省，声明归属 A、落库 default（fail-silent 归属谎言）。
      // 缺省与列缺省对齐；同 id 重注册 = 整行重写（含归属，与整行快照语义一致）。
      registeredBy: opts?.registeredBy ?? 'default',
      visibility: opts?.visibility ?? 'private',
      // 豁免标记只认 opts（服务端推导，writer-service deriveFenceExempt）——绝不从 input 取
      fenceExempt: opts?.fenceExempt === true,
      status: input.status ?? 'pending',
      displayName,
      description: input.description,
      generatedDescription: input.generatedDescription,
      generatedDescriptionSource: input.generatedDescriptionSource,
      catalogPriority: input.catalogPriority,
      hiddenFromCatalog: input.hiddenFromCatalog ?? false,
      authRef: input.authRef,
      network: input.network,
      discover: input.discover,
      createdAt: now,
      updatedAt: now,
    };
    if (scopeRef.level === 'project') {
      // 项目行必须与源同域登记（归属打标在写路径；同 key 可跨域各一行）。
      // platform 域隐式登记 = 隐式共享库（评审 M2）：显式 createProject 才能造 private 平台项目。
      // 源 visibility ≠ 项目 visibility（评审 MAJOR-1）：项目 public 只走 registerProject 的
      // allowPublic + platform-claim 双闸，wire 的源共享面绝不联动项目行——否则绕闸。
      this.createProject(scopeRef.key, undefined, {
        ...opts,
        visibility: opts?.tenantId === PLATFORM_TENANT_ID ? 'public' : undefined,
      });
    }
    this.upsertRow(source);
    return source;
  }

  /**
   * 更新源字段（不改 id / createdAt）
   */
  update(id: KnowledgeSourceId | string, patch: KnowledgeSourcePatch): KnowledgeSource | null {
    const existing = this.get(id);
    if (!existing) return null;
    const next: KnowledgeSource = {
      ...existing,
      ...(patch.location !== undefined ? { location: patch.location } : {}),
      ...(patch.sync !== undefined ? { sync: { ...existing.sync, ...patch.sync } } : {}),
      ...(patch.displayName !== undefined
        ? {
            // displayName 必填：null 表示恢复由 location 推导
            displayName:
              patch.displayName === null
                ? deriveDisplayName(patch.location ?? existing.location)
                : patch.displayName,
          }
        : {}),
      ...(patch.description !== undefined
        ? { description: patch.description === null ? undefined : patch.description }
        : {}),
      ...(patch.generatedDescription !== undefined
        ? {
            generatedDescription:
              patch.generatedDescription === null
                ? undefined
                : patch.generatedDescription,
          }
        : {}),
      ...(patch.generatedDescriptionSource !== undefined
        ? {
            generatedDescriptionSource:
              patch.generatedDescriptionSource === null
                ? undefined
                : patch.generatedDescriptionSource,
          }
        : {}),
      ...(patch.catalogPriority !== undefined ? { catalogPriority: patch.catalogPriority } : {}),
      ...(patch.hiddenFromCatalog !== undefined
        ? { hiddenFromCatalog: patch.hiddenFromCatalog }
        : {}),
      ...(patch.fenceExempt !== undefined ? { fenceExempt: patch.fenceExempt } : {}),
      ...(patch.visibility !== undefined ? { visibility: patch.visibility } : {}),
      ...(patch.status !== undefined ? { status: patch.status } : {}),
      ...(patch.coverage !== undefined ? { coverage: patch.coverage } : {}),
      ...(patch.errors !== undefined ? { errors: patch.errors } : {}),
      ...(patch.scopeRef !== undefined
        ? {
            scopeRef: (() => {
              const scope = normalizeScope(patch.scopeRef!);
              if (scope.level === 'project') {
                // 项目行与源同域登记（评审 m2：否则固定落 default 域成跨域幻影行）；
                // platform 域隐式登记 = 隐式共享库（评审 M2），显式 createProject 才能造 private 平台项目
                const row = this.sourceRow(id as string);
                this.createProject(scope.key, undefined, {
                  tenantId: row?.tenant_id,
                  registeredBy: row?.registered_by,
                  visibility: row?.tenant_id === PLATFORM_TENANT_ID ? 'public' : undefined,
                });
              }
              return scope;
            })(),
          }
        : {}),
      ...(patch.authRef !== undefined
        ? { authRef: patch.authRef === null ? undefined : patch.authRef }
        : {}),
      ...(patch.network !== undefined
        ? { network: patch.network === null ? undefined : patch.network }
        : {}),
      ...(patch.discover !== undefined
        ? { discover: patch.discover === null ? undefined : patch.discover }
        : {}),
      ...(patch.lastPolledAt !== undefined ? { lastPolledAt: patch.lastPolledAt } : {}),
      updatedAt: Date.now(),
    };
    this.upsertRow(next);
    return next;
  }

  /**
   * 卸载源（物理删除注册行；Index 由 ingest 侧清理；会话 overlay 一并抹掉）
   */
  remove(id: KnowledgeSourceId | string): boolean {
    const res = this.db.raw.prepare('DELETE FROM knowledge_sources WHERE id = ?').run(id);
    this.db.raw.prepare('DELETE FROM knowledge_agent_visibility WHERE source_id = ?').run(id);
    this.db.raw
      .prepare(
        "DELETE FROM knowledge_session_visibility WHERE target_type = 'source' AND target_id = ?",
      )
      .run(id);
    return Number(res.changes ?? 0) > 0;
  }

  get(id: KnowledgeSourceId | string): KnowledgeSource | null {
    const row = this.db.raw
      .prepare('SELECT * FROM knowledge_sources WHERE id = ?')
      .get(id) as Record<string, unknown> | undefined;
    return row ? rowToSource(row) : null;
  }

  /**
   * 列出未删除源（含 disabled）
   */
  list(): KnowledgeSource[] {
    const rows = this.db.raw
      .prepare(
        'SELECT * FROM knowledge_sources WHERE status != ? ORDER BY catalog_priority DESC, display_name',
      )
      .all('removed') as Array<Record<string, unknown>>;
    return rows.map(rowToSource);
  }

  /**
   * 管理面按归属列源（不过滤可见性；二级注册：公共库 / 项目）
   */
  listByScope(
    level: import('./types.js').KnowledgeScopeLevel,
    key?: string,
  ): KnowledgeSource[] {
    const rows = (
      key
        ? this.db.raw
            .prepare(
              `SELECT * FROM knowledge_sources
               WHERE status != 'removed' AND scope_level = ? AND scope_key = ?
               ORDER BY catalog_priority DESC, display_name`,
            )
            .all(level, key)
        : this.db.raw
            .prepare(
              `SELECT * FROM knowledge_sources
               WHERE status != 'removed' AND scope_level = ?
               ORDER BY catalog_priority DESC, display_name`,
            )
            .all(level)
    ) as Array<Record<string, unknown>>;
    return rows.map(rowToSource);
  }

  // ── 可见性 ──

  /**
   * 将 agent 挂到 Project（显式）
   */
  assignProject(projectKey: string, agentId: string, opts?: { tenantId?: string; gatewayId?: string }): void {
    this.db.raw
      .prepare(
        `INSERT OR IGNORE INTO knowledge_project_agents
           (tenant_id, gateway_id, local_agent_id, project_key, created_at)
         VALUES (?, ?, ?, ?, ?)`,
      )
      .run(opts?.tenantId ?? 'default', opts?.gatewayId ?? 'default', agentId, projectKey, Date.now());
  }

  unassignProject(projectKey: string, agentId: string, opts?: { tenantId?: string; gatewayId?: string }): void {
    this.db.raw
      .prepare(
        'DELETE FROM knowledge_project_agents WHERE tenant_id = ? AND gateway_id = ? AND project_key = ? AND local_agent_id = ?',
      )
      .run(opts?.tenantId ?? 'default', opts?.gatewayId ?? 'default', projectKey, agentId);
  }

  listProjectAgents(projectKey: string, opts?: { tenantId?: string; gatewayId?: string }): string[] {
    const gate = tenantOwnGateSql('tenant_id', opts ?? {});
    const rows = this.db.raw
      .prepare(
        `SELECT local_agent_id AS agent_id FROM knowledge_project_agents
         WHERE ${gate.sql} AND gateway_id = ? AND project_key = ?
         ORDER BY local_agent_id`,
      )
      .all(...gate.params, opts?.gatewayId ?? 'default', projectKey) as Array<{
      agent_id: string;
    }>;
    return rows.map((r) => r.agent_id);
  }

  /**
   * 屏蔽 Global 源对某 agent 的可见（仅 global 源有意义）
   */
  hideSource(
    agentId: string,
    sourceId: KnowledgeSourceId | string,
    opts?: { tenantId?: string; gatewayId?: string },
  ): void {
    const source = this.get(sourceId);
    if (source && source.scopeRef.level !== 'global') {
      throw new Error(
        `hide is only valid for global sources (got scope ${source.scopeRef.level})`,
      );
    }
    // 一表两向（T3b）：hide=exclude 覆盖（含翻转既有挂载 include）
    this.db.raw
      .prepare(
        `INSERT OR REPLACE INTO knowledge_agent_visibility
           (tenant_id, gateway_id, local_agent_id, source_id, op, created_at)
         VALUES (?, ?, ?, ?, 'exclude', ?)`,
      )
      .run(
        opts?.tenantId ?? 'default',
        opts?.gatewayId ?? 'default',
        agentId,
        sourceId,
        Date.now(),
      );
  }

  unhideSource(
    agentId: string,
    sourceId: KnowledgeSourceId | string,
    opts?: { tenantId?: string; gatewayId?: string },
  ): void {
    // 只撤 exclude（挂载 include 行不受影响）
    this.db.raw
      .prepare(
        `DELETE FROM knowledge_agent_visibility
         WHERE tenant_id = ? AND gateway_id = ? AND local_agent_id = ? AND source_id = ? AND op = 'exclude'`,
      )
      .run(opts?.tenantId ?? 'default', opts?.gatewayId ?? 'default', agentId, sourceId);
  }

  /**
   * 挂载（T3b，arch/multi-tenancy.md §6 挂载库）：include 覆盖基础可见性（含翻转既有隐藏）。
   * 租户闸不受影响——挂载不出租户（registry 侧另有 guard）。
   */
  mountSource(
    agentId: string,
    sourceId: KnowledgeSourceId | string,
    opts?: { tenantId?: string; gatewayId?: string },
  ): void {
    this.db.raw
      .prepare(
        `INSERT OR REPLACE INTO knowledge_agent_visibility
           (tenant_id, gateway_id, local_agent_id, source_id, op, created_at)
         VALUES (?, ?, ?, ?, 'include', ?)`,
      )
      .run(
        opts?.tenantId ?? 'default',
        opts?.gatewayId ?? 'default',
        agentId,
        sourceId,
        Date.now(),
      );
  }

  /** 卸载：只撤 include（隐藏 exclude 行不受影响）；回基础可见性 */
  unmountSource(
    agentId: string,
    sourceId: KnowledgeSourceId | string,
    opts?: { tenantId?: string; gatewayId?: string },
  ): void {
    this.db.raw
      .prepare(
        `DELETE FROM knowledge_agent_visibility
         WHERE tenant_id = ? AND gateway_id = ? AND local_agent_id = ? AND source_id = ? AND op = 'include'`,
      )
      .run(opts?.tenantId ?? 'default', opts?.gatewayId ?? 'default', agentId, sourceId);
  }

  listHidden(agentId: string, opts?: { tenantId?: string; gatewayId?: string }): string[] {
    return this.listAgentOp(agentId, 'exclude', opts);
  }

  /** 已挂载源（include） */
  listMounted(agentId: string, opts?: { tenantId?: string; gatewayId?: string }): string[] {
    return this.listAgentOp(agentId, 'include', opts);
  }

  private listAgentOp(
    agentId: string,
    op: 'include' | 'exclude',
    opts?: { tenantId?: string; gatewayId?: string },
  ): string[] {
    const gate = tenantOwnGateSql('tenant_id', opts ?? {});
    const rows = this.db.raw
      .prepare(
        `SELECT source_id FROM knowledge_agent_visibility
         WHERE ${gate.sql} AND gateway_id = ? AND local_agent_id = ? AND op = ?
         ORDER BY source_id`,
      )
      .all(...gate.params, opts?.gatewayId ?? 'default', agentId, op) as Array<{
      source_id: string;
    }>;
    return rows.map((r) => r.source_id);
  }

  /** 哪些 agent 对该 global 源做了隐藏 */
  listAgentsHidingSource(
    sourceId: string,
    opts?: { tenantId?: string; gatewayId?: string },
  ): string[] {
    return this.listAgentsOp(sourceId, 'exclude', opts);
  }

  /** 哪些 agent 挂载了该源 */
  listAgentsMountingSource(
    sourceId: string,
    opts?: { tenantId?: string; gatewayId?: string },
  ): string[] {
    return this.listAgentsOp(sourceId, 'include', opts);
  }

  private listAgentsOp(
    sourceId: string,
    op: 'include' | 'exclude',
    opts?: { tenantId?: string; gatewayId?: string },
  ): string[] {
    const gate = tenantOwnGateSql('tenant_id', opts ?? {});
    const rows = this.db.raw
      .prepare(
        `SELECT local_agent_id FROM knowledge_agent_visibility
         WHERE ${gate.sql} AND gateway_id = ? AND source_id = ? AND op = ?
         ORDER BY local_agent_id`,
      )
      .all(...gate.params, opts?.gatewayId ?? 'default', sourceId, op) as Array<{
      local_agent_id: string;
    }>;
    return rows.map((r) => r.local_agent_id);
  }

  /**
   * 会话 overlay：单条 upsert（资产归属不变，只改本场视图）
   */
  setSessionVisibility(
    sessionId: string,
    item: import('./types.js').KnowledgeSessionVisibilityInput,
    identity?: { tenantId?: string; gatewayId?: string },
  ): void {
    if (!sessionId?.trim()) throw new Error('sessionId is required');
    if (!item.targetId?.trim()) throw new Error('targetId is required');
    this.db.raw
      .prepare(
        `INSERT INTO knowledge_session_visibility
           (tenant_id, gateway_id, local_session_id, target_type, target_id, op, created_at)
         VALUES (?, ?, ?, ?, ?, ?, ?)
         ON CONFLICT(tenant_id, gateway_id, local_session_id, target_type, target_id)
           DO UPDATE SET op = excluded.op`,
      )
      .run(
        identity?.tenantId ?? 'default',
        identity?.gatewayId ?? 'default',
        sessionId,
        item.targetType,
        item.targetId,
        item.op,
        Date.now(),
      );
  }

  /**
   * 会话 overlay：全量替换（按 tenant/gateway 隔离，禁清他方行）
   */
  replaceSessionVisibility(
    sessionId: string,
    items: readonly import('./types.js').KnowledgeSessionVisibilityInput[],
    identity?: { tenantId?: string; gatewayId?: string },
  ): void {
    if (!sessionId?.trim()) throw new Error('sessionId is required');
    this.clearSessionVisibility(sessionId, undefined, identity);
    for (const item of items) this.setSessionVisibility(sessionId, item, identity);
  }

  clearSessionVisibility(
    sessionId: string,
    target?: {
      targetType: import('./types.js').KnowledgeVisibilityTargetType;
      targetId: string;
    },
    identity?: { tenantId?: string; gatewayId?: string },
    op?: 'include' | 'exclude',
  ): void {
    const tenant = identity?.tenantId ?? 'default';
    const gateway = identity?.gatewayId ?? 'default';
    if (target) {
      // op 过滤（T3b unmount 对称）：只撤指定向的 override，不误删用户反向显式设置
      this.db.raw
        .prepare(
          `DELETE FROM knowledge_session_visibility
           WHERE tenant_id = ? AND gateway_id = ? AND local_session_id = ?
             AND target_type = ? AND target_id = ?${op ? ' AND op = ?' : ''}`,
        )
        .run(
          ...(op
            ? [tenant, gateway, sessionId, target.targetType, target.targetId, op]
            : [tenant, gateway, sessionId, target.targetType, target.targetId]),
        );
      return;
    }
    this.db.raw
      .prepare(
        `DELETE FROM knowledge_session_visibility
         WHERE tenant_id = ? AND gateway_id = ? AND local_session_id = ?`,
      )
      .run(tenant, gateway, sessionId);
  }

  listSessionVisibility(
    sessionId: string,
    identity?: { tenantId?: string; gatewayId?: string },
  ): import('./types.js').KnowledgeSessionVisibilityItem[] {
    const gate = tenantOwnGateSql('tenant_id', identity ?? {});
    const rows = this.db.raw
      .prepare(
        `SELECT local_session_id AS session_id, target_type, target_id, op, created_at
         FROM knowledge_session_visibility
         WHERE ${gate.sql} AND gateway_id = ? AND local_session_id = ?
         ORDER BY created_at`,
      )
      .all(
        ...gate.params,
        identity?.gatewayId ?? 'default',
        sessionId,
      ) as Array<{
      session_id: string;
      target_type: string;
      target_id: string;
      op: string;
      created_at: number;
    }>;
    return rows.map((r) => ({
      sessionId: r.session_id,
      targetType: r.target_type as import('./types.js').KnowledgeVisibilityTargetType,
      targetId: r.target_id,
      op: r.op as import('./types.js').KnowledgeVisibilityOp,
      createdAt: Number(r.created_at),
    }));
  }

  /** 项目登记视图（管理面：先建项目再挂源；**不**用孤儿源计数复活已删项目） */
  listProjects(opts?: { tenantId?: string; gatewayId?: string }): Array<{
    tenantId: string;
    projectKey: string;
    displayName?: string;
    sourceCount: number;
    assignedAgentIds: string[];
  }> {
    // 读身份：无 opts / 字段缺省均按 DEFAULT 域（MAJ-2 fail-closed）；平台域=全量视图
    const identity = opts ?? {};
    const projectGate = projectGateSql('tenant_id', 'visibility', identity);
    const tenantGate = tenantGateSql('tenant_id', identity);
    const mountGate = tenantOwnGateSql('tenant_id', identity);
    const gateway = opts?.gatewayId ?? 'default';
    const ownTenant = opts?.tenantId ?? 'default';
    const registered = this.db.raw
      .prepare(
        `SELECT tenant_id, project_key, display_name FROM knowledge_projects
         WHERE ${projectGate.sql} ORDER BY project_key`,
      )
      .all(...projectGate.params) as Array<{
      tenant_id: string;
      project_key: string;
      display_name: string | null;
    }>;
    // 同 key 可跨域各登记一行（评审 M3）：按域优先级择一输出（本域 > platform > 其它，
    // 同级按域名字典序），禁止重复 key 进 UI、禁止跨域混计
    const rank = (t: string): number => (t === ownTenant ? 0 : t === PLATFORM_TENANT_ID ? 1 : 2);
    const chosen = new Map<
      string,
      { tenant_id: string; project_key: string; display_name: string | null }
    >();
    for (const row of registered) {
      const prev = chosen.get(row.project_key);
      if (
        !prev ||
        rank(row.tenant_id) < rank(prev.tenant_id) ||
        (rank(row.tenant_id) === rank(prev.tenant_id) && row.tenant_id < prev.tenant_id)
      ) {
        chosen.set(row.project_key, row);
      }
    }
    const counts = this.db.raw
      .prepare(
        `SELECT tenant_id, scope_key AS project_key, COUNT(*) AS source_count
         FROM knowledge_sources
         WHERE scope_level = 'project' AND status != 'removed' AND ${tenantGate.sql}
         GROUP BY tenant_id, scope_key`,
      )
      .all(...tenantGate.params) as Array<{
      tenant_id: string;
      project_key: string;
      source_count: number;
    }>;
    const countMap = new Map(
      counts.map((c) => [`${c.tenant_id}\u0000${c.project_key}`, c.source_count]),
    );
    // 一次拉齐 project→agents，禁止每项目一条 N+1；挂载行=写入物，按本域闸不跨域扩散
    const agentRows = this.db.raw
      .prepare(
        `SELECT tenant_id, project_key, local_agent_id FROM knowledge_project_agents
         WHERE ${mountGate.sql} AND gateway_id = ?
         ORDER BY project_key, local_agent_id`,
      )
      .all(...mountGate.params, gateway) as Array<{
      tenant_id: string;
      project_key: string;
      local_agent_id: string;
    }>;
    const agentsByProject = new Map<string, string[]>();
    for (const row of agentRows) {
      // 挂载行 = 读方域的写入物（本域闸已过滤）：回答「我的哪些 agent 可见」，按 key 聚合
      const list = agentsByProject.get(row.project_key) ?? [];
      list.push(row.local_agent_id);
      agentsByProject.set(row.project_key, list);
    }
    // 只列已登记项目；孤儿源（项目已删）不再“复活”项目行
    return [...chosen.values()]
      .map((r) => {
        const domainKey = `${r.tenant_id}\u0000${r.project_key}`;
        return {
          tenantId: r.tenant_id,
          projectKey: r.project_key,
          displayName: r.display_name ?? undefined,
          sourceCount: countMap.get(domainKey) ?? 0,
          assignedAgentIds: agentsByProject.get(r.project_key) ?? [],
        };
      })
      .sort((a, b) => (a.projectKey < b.projectKey ? -1 : a.projectKey > b.projectKey ? 1 : 0));
  }

  /** 登记空项目（先建项目再挂源） */
  createProject(
    projectKey: string,
    displayName?: string,
    opts?: { tenantId?: string; registeredBy?: string; visibility?: string },
  ): void {
    const key = projectKey.trim();
    if (!key) throw new Error('projectKey is required');
    const tenant = opts?.tenantId ?? 'default';
    const now = Date.now();
    this.db.raw
      .prepare(
        `INSERT INTO knowledge_projects
           (tenant_id, project_key, display_name, registered_by, visibility, created_at, updated_at)
         VALUES (?, ?, ?, ?, ?, ?, ?)
         ON CONFLICT(tenant_id, project_key) DO UPDATE SET
           display_name = COALESCE(excluded.display_name, knowledge_projects.display_name),
           updated_at = excluded.updated_at`,
      )
      .run(
        tenant,
        key,
        displayName ?? null,
        opts?.registeredBy ?? 'default',
        opts?.visibility ?? 'private',
        now,
        now,
      );
  }

  /**
   * 删除项目登记。非空项目拒绝（先卸载/删除项目下源），避免孤儿源与静默收养。
   */
  removeProject(projectKey: string, opts?: { tenantId?: string }): boolean {
    const tenant = opts?.tenantId ?? 'default';
    const sourceCount = (
      this.db.raw
        .prepare(
          `SELECT COUNT(*) AS n FROM knowledge_sources
           WHERE scope_level = 'project' AND scope_key = ? AND status != 'removed' AND tenant_id = ?`,
        )
        .get(projectKey, tenant) as { n: number }
    ).n;
    if (sourceCount > 0) {
      throw new Error(
        `project "${projectKey}" still has ${sourceCount} source(s); remove or reassign them first`,
      );
    }
    // 同 key 可跨域各登记一行（评审 B1）：删除只作用于调用方域内的行——跨域删除既是越权
    // 破坏，又会把「无登记行=孤儿不设闸」变成跨域读旁路
    const res = this.db.raw
      .prepare('DELETE FROM knowledge_projects WHERE project_key = ? AND tenant_id = ?')
      .run(projectKey, tenant);
    this.db.raw
      .prepare('DELETE FROM knowledge_project_agents WHERE project_key = ? AND tenant_id = ?')
      .run(projectKey, tenant);
    this.db.raw
      .prepare(
        "DELETE FROM knowledge_session_visibility WHERE target_type = 'project' AND target_id = ? AND tenant_id = ?",
      )
      .run(projectKey, tenant);
    return Number(res.changes ?? 0) > 0;
  }

  /**
   * 源是否对 (agent, session) 可见（租户闸 ⊕ 网关漏斗 ⊕ base ⊕ session overlay）
   */
  isVisible(
    source: KnowledgeSource,
    agentId: string,
    sessionId?: string,
    identity?: { tenantId?: string; gatewayId?: string },
  ): boolean {
    if (source.status === 'removed' || source.status === 'disabled') return false;
    if (!this.isTenantVisible(source, identity)) return false;
    if (!this.isGatewayVisible(source, identity)) return false;
    // 项目跨域闸（收紧）：project 域源还须其项目行对本身份可见（base 与 session overlay
    // 两路 grant 都不得绕过；写侧另有 fail-loud 防线）
    if (
      source.scopeRef.level === 'project' &&
      !this.isProjectVisible(source, source.scopeRef.key, identity)
    ) {
      return false;
    }
    return this.applySessionOverlay(
      source,
      this.isBaseVisible(source, agentId, sessionId, identity),
      sessionId,
      identity,
    );
  }

  /**
   * 租户闸（arch/multi-tenancy.md §4/§6）：有归属租户即生效（不依赖 gatewayId）。
   * platform 域（PLATFORM_TENANT_ID）= broker/运维面，全量可见；其余只见本域 ∪ platform；
   * 无归属 = DEFAULT 域（fail-closed，评审 MAJ-2：不做全量放行——存量语义即 default 域）。
   */
  isTenantVisible(
    source: { id: string },
    identity?: { tenantId?: string; gatewayId?: string },
  ): boolean {
    const row = this.sourceRow(source.id);
    if (!row) return true;
    return tenantGateAllows(row.tenant_id, identity ?? {});
  }

  /** 网关漏斗：registered_by=己方 ∪ public（租户闸已由 isTenantVisible 独立收口） */
  isGatewayVisible(
    source: { id: string },
    identity?: { tenantId?: string; gatewayId?: string },
  ): boolean {
    const row = this.sourceRow(source.id);
    if (!row) return true;
    return ownerFunnelAllows(row.registered_by, row.visibility, identity ?? {});
  }

  /** Agent 级 base 可见（不含会话 overlay；排查用） */
  isBaseVisible(
    source: KnowledgeSource,
    agentId: string,
    sessionId?: string,
    identity?: { tenantId?: string; gatewayId?: string },
  ): boolean {
    if (source.status === 'removed' || source.status === 'disabled') return false;
    const { level, key } = source.scopeRef;
    // 项目跨域闸（收紧）：project 域源的任何 grant（挂载库/项目分配/session overlay）
    // 都不得绕过项目行可见性
    if (level === 'project' && !this.isProjectVisible(source, key, identity)) return false;
    // 挂载库（T3b，§6 并集）：显式挂载覆盖基础可见性（租户闸仍在其上）
    if (this.isMounted(agentId, source.id, identity)) return true;
    if (level === 'global') {
      return !this.isHidden(agentId, source.id, identity);
    }
    if (level === 'project') {
      return this.isProjectAssigned(key, agentId, identity);
    }
    return Boolean(sessionId) && key === sessionId;
  }

  private applySessionOverlay(
    source: KnowledgeSource,
    base: boolean,
    sessionId?: string,
    identity?: { tenantId?: string; gatewayId?: string },
  ): boolean {
    if (!sessionId) return base;
    const srcOp = this.sessionOp(sessionId, 'source', source.id, identity);
    if (srcOp === 'exclude') return false;
    if (srcOp === 'include') return true;
    if (source.scopeRef.level === 'project') {
      const projOp = this.sessionOp(sessionId, 'project', source.scopeRef.key, identity);
      if (projOp === 'exclude') return false;
      if (projOp === 'include') return true;
    }
    return base;
  }

  private sessionOp(
    sessionId: string,
    targetType: import('./types.js').KnowledgeVisibilityTargetType,
    targetId: string,
    identity?: { tenantId?: string; gatewayId?: string },
  ): import('./types.js').KnowledgeVisibilityOp | null {
    const gate = tenantOwnGateSql('tenant_id', identity ?? {});
    const order = tenantPrecedenceOrder('tenant_id', identity ?? {});
    const row = this.db.raw
      .prepare(
        `SELECT op FROM knowledge_session_visibility
         WHERE ${gate.sql} AND gateway_id = ? AND local_session_id = ?
           AND target_type = ? AND target_id = ?
         ORDER BY ${order.sql} LIMIT 1`,
      )
      .get(
        ...gate.params,
        identity?.gatewayId ?? 'default',
        sessionId,
        targetType,
        targetId,
        ...order.params,
      ) as { op?: string } | undefined;
    return (row?.op as import('./types.js').KnowledgeVisibilityOp | undefined) ?? null;
  }

  private isHidden(
    agentId: string,
    sourceId: string,
    identity?: { tenantId?: string; gatewayId?: string },
  ): boolean {
    return this.agentOp(agentId, sourceId, identity) === 'exclude';
  }

  /** 挂载（T3b）：include 覆盖 = 挂载库（§6 命中=挂载库∪本租户公共∪platform 公共） */
  private isMounted(
    agentId: string,
    sourceId: string,
    identity?: { tenantId?: string; gatewayId?: string },
  ): boolean {
    return this.agentOp(agentId, sourceId, identity) === 'include';
  }

  /** (agent, source) 的可见性 override（单 op：include=挂载 / exclude=隐藏；无行=基础语义） */
  private agentOp(
    agentId: string,
    sourceId: string,
    identity?: { tenantId?: string; gatewayId?: string },
  ): 'include' | 'exclude' | null {
    const gate = tenantOwnGateSql('tenant_id', identity ?? {});
    const order = tenantPrecedenceOrder('tenant_id', identity ?? {});
    const row = this.db.raw
      .prepare(
        `SELECT op FROM knowledge_agent_visibility
         WHERE ${gate.sql} AND gateway_id = ? AND local_agent_id = ? AND source_id = ?
         ORDER BY ${order.sql} LIMIT 1`,
      )
      .get(
        ...gate.params,
        identity?.gatewayId ?? 'default',
        agentId,
        sourceId,
        ...order.params,
      ) as { op?: string } | undefined;
    return (row?.op as 'include' | 'exclude' | undefined) ?? null;
  }

  private isProjectAssigned(
    projectKey: string,
    agentId: string,
    identity?: { tenantId?: string; gatewayId?: string },
  ): boolean {
    const gate = tenantOwnGateSql('tenant_id', identity ?? {});
    const row = this.db.raw
      .prepare(
        `SELECT 1 AS ok FROM knowledge_project_agents WHERE ${gate.sql} AND gateway_id = ? AND project_key = ? AND local_agent_id = ?`,
      )
      .get(
        ...gate.params,
        identity?.gatewayId ?? 'default',
        projectKey,
        agentId,
      ) as { ok?: number } | undefined;
    return Boolean(row);
  }

  // ── Catalog ──

  /** catalog 规模/topics 派生缓存（Tier 0 每轮装配；短 TTL 足够） */
  private catalogExtrasCache: {
    at: number;
    fileCounts: Map<string, number>;
    topics: Map<string, string[]>;
  } | null = null;
  private static readonly CATALOG_EXTRAS_TTL_MS = 2_000;

  /**
   * 生成 agent 可见 catalog（Tier 0）
   * 默认返回可见全集（display 截断在 KnowledgeLayer）；maxEntries 仅作安全硬顶
   * identity 必须与 UI 挂载查询同口径（tenant/gateway），否则会误命中他方挂载行
   */
  catalogFor(
    agentId: string,
    opts?: {
      sessionId?: string;
      maxEntries?: number;
      identity?: { tenantId?: string; gatewayId?: string };
    },
  ): KnowledgeCatalogItem[] {
    const max = opts?.maxEntries ?? 200;
    const visible = this.list().filter((s) =>
      this.isVisible(s, agentId, opts?.sessionId, opts?.identity),
    );
    const sorted = [...visible].sort((a, b) => {
      const pa = a.catalogPriority ?? 0;
      const pb = b.catalogPriority ?? 0;
      if (pa !== pb) return pb - pa;
      return a.displayName.localeCompare(b.displayName);
    });
    const extras = this.catalogExtras();
    return sorted
      .filter((s) => !s.hiddenFromCatalog)
      .slice(0, max)
      .map((s) =>
        toCatalogItem(s, {
          fileCount: extras.fileCounts.get(s.id),
          topics: extras.topics.get(s.id),
        }),
      );
  }

  /** 规模 + topics（短 TTL 缓存；禁止每轮全表拉 path） */
  private catalogExtras(): {
    fileCounts: Map<string, number>;
    topics: Map<string, string[]>;
  } {
    const now = Date.now();
    if (this.catalogExtrasCache && now - this.catalogExtrasCache.at < KnowledgeSourceStore.CATALOG_EXTRAS_TTL_MS) {
      return this.catalogExtrasCache;
    }
    const fileCounts = this.fileCountsBySource();
    const topics = this.topicsBySource();
    this.catalogExtrasCache = { at: now, fileCounts, topics };
    return this.catalogExtrasCache;
  }

  /** 每源已入库文件数（catalog 规模粗标用） */
  private fileCountsBySource(): Map<string, number> {
    const rows = this.db.raw
      .prepare(
        'SELECT source_id AS id, COUNT(*) AS n FROM knowledge_memberships GROUP BY source_id',
      )
      .all() as Array<{ id: string; n: number }>;
    return new Map(rows.map((r) => [r.id, r.n]));
  }

  /**
   * 每源路径派生 topics（catalog 搜索线索）
   *
   * 只抽样前 N 条 path（按字典序），避免大库全表扫；topics 是粗线索不是精确索引。
   */
  private topicsBySource(): Map<string, string[]> {
    const sourceIds = (
      this.db.raw
        .prepare(`SELECT id FROM knowledge_sources WHERE status != 'removed'`)
        .all() as Array<{ id: string }>
    ).map((r) => r.id);
    const out = new Map<string, string[]>();
    const stmt = this.db.raw.prepare(
      `SELECT logical_path AS path FROM knowledge_memberships WHERE source_id = ? ORDER BY logical_path LIMIT 128`,
    );
    for (const id of sourceIds) {
      const paths = (stmt.all(id) as Array<{ path: string }>).map((r) => r.path);
      if (paths.length > 0) out.set(id, deriveTopicsFromPaths(paths));
    }
    return out;
  }

  /**
   * catalog 粗桶指纹（防每轮重渲）
   */
  catalogFingerprint(
    agentId: string,
    opts?: { sessionId?: string; identity?: { tenantId?: string; gatewayId?: string } },
  ): string {
    const items = this.catalogFor(agentId, { ...opts, maxEntries: 10_000 });
    const payload = items
      .map((i) =>
        [
          i.id,
          i.displayName,
          i.status ?? '',
          i.description ?? '',
          i.scopeLevel ?? '',
          (i.topics ?? []).join(','),
        ].join('|'),
      )
      .join('\n');
    return createHash('sha256').update(payload).digest('hex').slice(0, 16);
  }

  /**
   * 可见源列表（effective = base ⊕ session overlay；含 hiddenFromCatalog）
   */
  listVisible(
    agentId: string,
    sessionId?: string,
    identity?: { tenantId?: string; gatewayId?: string },
  ): KnowledgeSource[] {
    // 2N 优化（T3b）：一次批量装载 source 行进同步缓存（filter 全程无 await，无并发窗口），
    // isTenantVisible/isGatewayVisible 走缓存，不再每源一查
    const rows = this.db.raw
      .prepare('SELECT id, tenant_id, registered_by, visibility FROM knowledge_sources')
      .all() as Array<{ id: string; tenant_id?: string; registered_by?: string; visibility?: string }>;
    this.rowCache = new Map(rows.map((r) => [r.id, r]));
    try {
      return this.withProjectRowCache(() =>
        this.list().filter((s) => this.isVisible(s, agentId, sessionId, identity)),
      );
    } finally {
      this.rowCache = null;
    }
  }

  /**
   * 批量判定期的项目行缓存（评审 m6）：一次装载全部项目行，批次内逐源判定走缓存；
   * 可嵌套（外层已开则复用），finally 必须还原（防缓存外泄到批次外的读路径）。
   */
  withProjectRowCache<T>(fn: () => T): T {
    if (this.projectRowCache) return fn();
    const rows = this.db.raw
      .prepare('SELECT tenant_id, project_key, display_name, visibility FROM knowledge_projects')
      .all() as Array<{
      tenant_id?: string;
      project_key: string;
      display_name?: string | null;
      visibility?: string;
    }>;
    const map = new Map<
      string,
      Array<{ tenant_id?: string; display_name?: string | null; visibility?: string }>
    >();
    for (const r of rows) {
      const list = map.get(r.project_key) ?? [];
      list.push({ tenant_id: r.tenant_id, display_name: r.display_name, visibility: r.visibility });
      map.set(r.project_key, list);
    }
    this.projectRowCache = map;
    try {
      return fn();
    } finally {
      this.projectRowCache = null;
    }
  }

  /** source 行读取（listVisible 批处理期走同步缓存） */
  private sourceRow(
    id: string,
  ): { tenant_id?: string; registered_by?: string; visibility?: string } | undefined {
    if (this.rowCache) return this.rowCache.get(id);
    return this.db.raw
      .prepare('SELECT tenant_id, registered_by, visibility FROM knowledge_sources WHERE id = ?')
      .get(id) as { tenant_id?: string; registered_by?: string; visibility?: string } | undefined;
  }

  /** 项目行按 key 批量缓存读取（缓存期一次装载；否则按 key 单查——idx_knowledge_projects_key） */
  private projectRowsByKey(projectKey: string): Array<{
    tenant_id?: string;
    display_name?: string | null;
    visibility?: string;
  }> {
    if (this.projectRowCache) return this.projectRowCache.get(projectKey) ?? [];
    return this.db.raw
      .prepare(
        'SELECT tenant_id, display_name, visibility FROM knowledge_projects WHERE project_key = ?',
      )
      .all(projectKey) as Array<{
      tenant_id?: string;
      display_name?: string | null;
      visibility?: string;
    }>;
  }

  /** 项目行按源归属域解析（同一 project_key 可在多个租户域各登记一行，必须按域取行） */
  private projectRow(
    projectKey: string,
    sourceTenant?: string | null,
  ): { tenant_id?: string; visibility?: string } | undefined {
    const norm = (t: string | undefined | null): string | null => (t ? t : null);
    return this.projectRowsByKey(projectKey).find(
      (r) => norm(r.tenant_id) === norm(sourceTenant ?? null),
    );
  }

  /**
   * 项目跨域闸（arch/multi-tenancy.md §6）：本域项目可见；platform 项目仅
   * `visibility='public'` 才对租户可见（跨租户共享唯一合法形态 = platform 公共）；
   * 项目行按**源自身归属域**解析；无登记行（孤儿挂载）= 无归属，不设闸。
   */
  isProjectVisible(
    source: { id: string },
    projectKey: string,
    identity?: { tenantId?: string; gatewayId?: string },
  ): boolean {
    const row = this.projectRow(projectKey, this.sourceRow(source.id)?.tenant_id);
    if (!row) return true;
    return projectGateAllows(row.tenant_id, row.visibility, identity ?? {});
  }

  /**
   * 项目跨域闸（写侧防绕过用）：key 必须存在**对写者可见**的登记行（任一域命中即放行）；
   * 完全无登记行 = 孤儿挂载，不设闸（既有语义）。
   */
  isProjectVisibleTo(
    projectKey: string,
    identity?: { tenantId?: string; gatewayId?: string },
  ): boolean {
    const count = (
      this.db.raw
        .prepare('SELECT COUNT(*) AS n FROM knowledge_projects WHERE project_key = ?')
        .get(projectKey) as { n: number }
    ).n;
    // 完全无登记行 = 孤儿挂载，不设闸（既有语义）
    if (count === 0) return true;
    return this.resolveProjectRow(projectKey, identity) !== undefined;
  }

  /**
   * 项目行解析（管理面域继承用）：返回对 identity 可见的项目行（同 key 跨域多行时
   * 本域优先，其次 platform，再按域名字典序）；无可见行 = null。
   */
  getProject(
    projectKey: string,
    identity?: { tenantId?: string; gatewayId?: string },
  ): {
    tenantId: string;
    projectKey: string;
    displayName?: string;
    visibility: 'public' | 'private';
  } | null {
    const row = this.resolveProjectRow(projectKey, identity);
    if (!row) return null;
    return {
      tenantId: row.tenant_id ?? 'default',
      projectKey,
      displayName: row.display_name ?? undefined,
      visibility: row.visibility === 'public' ? 'public' : 'private',
    };
  }

  private resolveProjectRow(
    projectKey: string,
    identity?: { tenantId?: string; gatewayId?: string },
  ): { tenant_id?: string; display_name?: string | null; visibility?: string } | undefined {
    const rows = this.projectRowsByKey(projectKey);
    const visible = rows.filter((r) => projectGateAllows(r.tenant_id, r.visibility, identity ?? {}));
    if (visible.length === 0) return undefined;
    const own = identity?.tenantId ?? 'default';
    const rank = (t: string | undefined): number =>
      t === own ? 0 : t === PLATFORM_TENANT_ID ? 1 : 2;
    return [...visible].sort(
      (a, b) => rank(a.tenant_id) - rank(b.tenant_id) || String(a.tenant_id).localeCompare(String(b.tenant_id)),
    )[0];
  }

  /** Agent 级 base 可见源（不含会话 overlay） */
  listBaseVisible(
    agentId: string,
    sessionId?: string,
    identity?: { tenantId?: string; gatewayId?: string },
  ): KnowledgeSource[] {
    return this.list().filter((s) => this.isBaseVisible(s, agentId, sessionId, identity));
  }

  private upsertRow(source: KnowledgeSource): void {
    this.db.raw
      .prepare(
        `INSERT INTO knowledge_sources (
          id, kind, location, scope_level, scope_key, sync_json, status, coverage,
          errors_json, display_name, description, generated_description,
          generated_description_source,
          catalog_priority, hidden_from_catalog, fence_exempt, auth_ref, network_json, discover_json,
          last_polled_at, created_at, updated_at, tenant_id, registered_by, visibility
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
        ON CONFLICT(id) DO UPDATE SET
          kind=excluded.kind,
          location=excluded.location,
          scope_level=excluded.scope_level,
          scope_key=excluded.scope_key,
          sync_json=excluded.sync_json,
          status=excluded.status,
          coverage=excluded.coverage,
          errors_json=excluded.errors_json,
          display_name=excluded.display_name,
          description=excluded.description,
          generated_description=excluded.generated_description,
          generated_description_source=excluded.generated_description_source,
          catalog_priority=excluded.catalog_priority,
          hidden_from_catalog=excluded.hidden_from_catalog,
          fence_exempt=excluded.fence_exempt,
          auth_ref=excluded.auth_ref,
          network_json=excluded.network_json,
          discover_json=excluded.discover_json,
          last_polled_at=excluded.last_polled_at,
          updated_at=excluded.updated_at,
          tenant_id=excluded.tenant_id,
          registered_by=excluded.registered_by,
          visibility=excluded.visibility`,
      )
      .run(
        source.id,
        source.kind,
        source.location,
        source.scopeRef.level,
        source.scopeRef.key,
        JSON.stringify(source.sync),
        source.status,
        source.coverage ?? null,
        JSON.stringify(source.errors ?? []),
        source.displayName,
        source.description ?? null,
        source.generatedDescription ?? null,
        source.generatedDescriptionSource ?? null,
        source.catalogPriority ?? null,
        source.hiddenFromCatalog ? 1 : 0,
        source.fenceExempt ? 1 : 0,
        source.authRef ?? null,
        source.network ? JSON.stringify(source.network) : null,
        source.discover ? JSON.stringify(source.discover) : null,
        source.lastPolledAt ?? null,
        source.createdAt,
        source.updatedAt,
        // 归属三列（缺口 #20）：NOT NULL DEFAULT 列——缺字段归一到列缺省，绝不写 NULL
        source.tenantId ?? 'default',
        source.registeredBy ?? 'default',
        source.visibility ?? 'private',
      );
  }
}
