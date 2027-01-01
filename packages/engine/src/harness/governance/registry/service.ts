/**
 * RegistryService — 租户与定义面服务（arch/multi-tenancy.md）。
 *
 * 核心原则：**租户内是「引用」，跨租户是「集成」**——租户内自由（互委派/共 session/
 * 共挂载），跨租户一律不穿透。所有权锚=tenantId；ownerUserId=管理归属；visibility
 * 决定租户内可见性。
 *
 * Q12：单机起步（gateway 进程内 + registry.db），API 按服务化契约设计——分布式时
 * 迁 C 机服务、调用面不变。
 */

import { randomBytes, randomUUID, scrypt as scryptCb, timingSafeEqual } from 'node:crypto';
import { promisify } from 'node:util';

const scryptAsync = promisify(scryptCb) as (password: string, salt: string, keylen: number) => Promise<Buffer>;
/** M3 等耗时路径的固定盐（防时序枚举；非凭据，公开无害） */
const DUMMY_SALT = 'octopi-dummy-salt-for-constant-time-auth';
import { RegistryDatabase } from './db.js';
import type { RegistryDatabaseOptions } from './db.js';
import { checkAdminPassword } from '../../../config-admin/password-policy.js';
import type {
  AgentId,
  AuthToken,
  AgentRecord,
  AgentVisibility,
  Binding,
  BindingId,
  KnowledgeSource,
  KnowledgeSourceId,
  ModelOffering,
  ModelOfferingId,
  Mount,
  MountConsumerType,
  MountId,
  MountSourceType,
  SessionPolicy,
  Tenant,
  TenantId,
  TenantOfferingView,
  User,
  UserId,
  UserRole,
  UserStatus,
  EntitlementSubject,
  TenantEntitlement,
  UserEntitlement,
  SubjectEntitlementVerdict,
  QuotaPolicy,
  QuotaPolicyId,
  QuotaLimits,
  QuotaState,
  QuotaUsage,
} from './types.js';
import { evaluateQuota, quotaPeriodKey } from './quota.js';

const VISIBILITIES: readonly AgentVisibility[] = ['private', 'tenant'];
const SESSION_POLICIES: readonly SessionPolicy[] = ['per-user', 'per-chat', 'per-message'];

/**
 * agent 归属租户单源判定（arch/multi-tenancy.md §5/§6；Q13「default=存量域」）：
 * registry 是归属权威；config/未注册 agent = DEFAULT 存量域。gateway 管理面写归属
 * （T3c/T3d）与 doctor 知识面归属归一化共用此判定，勿再各自内联。
 *
 * @param registry - registry 服务（可空：无 registry 即全存量）
 * @param agentId - 目标 agent
 * @returns 归属租户 id
 */
export function agentOwnershipTenantOf(
  registry: { getAgent(agentId: string): { tenantId?: string } | null } | null | undefined,
  agentId: string,
): string {
  return registry?.getAgent(agentId)?.tenantId ?? 'default';
}

/**
 * 租户/用户可见的 offering 序列化（不变量 6 精神，E1 测试锚）：
 * 剥除供给接线（providerRef/modelId），只见 offeringId + 能力面。
 * **接线状态**：E1 无生产调用（平台面端点返回全量）；租户面端点随 E2 权益面板
 * 启用时**必须**走此函数——E2 路由测试需锚定其调用，勿另写序列化。
 *
 * @param offering - 平台面目录条目
 * @returns 租户面视图
 */
export function toTenantOfferingView(offering: ModelOffering): TenantOfferingView {
  return {
    offeringId: offering.offeringId,
    displayName: offering.displayName,
    contextWindow: offering.contextWindow,
    reasoning: offering.reasoning,
    enabled: offering.enabled,
  };
}

function mapTenantEntitlementRow(row: Record<string, unknown>): TenantEntitlement {
  return {
    tenantId: row.tenant_id as TenantId,
    offeringId: row.offering_id as ModelOfferingId,
    enabled: (row.enabled as number) === 1,
    quotaPolicyId: (row.quota_policy_id as string | null) ?? null,
    createdAt: row.created_at as number,
    updatedAt: row.updated_at as number,
  };
}

function mapUserEntitlementRow(row: Record<string, unknown>): UserEntitlement {
  return {
    userId: row.user_id as UserId,
    tenantId: row.tenant_id as TenantId,
    offeringId: row.offering_id as ModelOfferingId,
    enabled: (row.enabled as number) === 1,
    quotaPolicyId: (row.quota_policy_id as string | null) ?? null,
    createdAt: row.created_at as number,
    updatedAt: row.updated_at as number,
  };
}

function mapQuotaPolicyRow(row: Record<string, unknown>): QuotaPolicy {
  let limits: QuotaLimits = {};
  try {
    limits = JSON.parse((row.limits as string) || '{}') as QuotaLimits;
  } catch {
    // 损坏 limits 不裸抛 SyntaxError（整链 500）；回退空 = 不限并显式降级
    console.warn(`[registry] quota policy ${String(row.quota_policy_id)} has corrupt limits; treating as unlimited`);
  }
  return {
    quotaPolicyId: row.quota_policy_id as QuotaPolicyId,
    name: row.name as string,
    period: row.period as QuotaPolicy['period'],
    limits,
    scope: row.scope as QuotaPolicy['scope'],
    subjectId: row.subject_id as string,
    createdAt: row.created_at as number,
    updatedAt: row.updated_at as number,
  };
}

function mapOfferingRow(row: Record<string, unknown>): ModelOffering {
  return {
    offeringId: row.offering_id as ModelOfferingId,
    displayName: row.display_name as string,
    providerRef: row.provider_ref as string,
    modelId: row.model_id as string,
    contextWindow: (row.context_window as number | null) ?? null,
    reasoning:
      row.reasoning === null || row.reasoning === undefined ? null : Boolean(row.reasoning),
    offeringType: row.offering_type === 'feature' ? 'feature' : 'model',
    enabled: Boolean(row.enabled),
    createdAt: row.created_at as number,
    updatedAt: row.updated_at as number,
  };
}

export interface RegisterUserInput {
  name: string;
}

export interface CreateAgentInput {
  tenantId: TenantId;
  ownerUserId: UserId;
  name: string;
  /** 定义 JSON 文本（config/persona/skills 引用）；须为合法 JSON */
  definition?: string;
  visibility?: AgentVisibility;
  homeRef?: string;
}

export interface UpdateAgentInput {
  agentId: AgentId;
  /** 操作者：须为 owner 或平台 admin */
  viewerUserId: UserId;
  patch: {
    name?: string;
    definition?: string;
    visibility?: AgentVisibility;
    homeRef?: string | null;
    /** owner 转移（M1）：仅平台 admin 或租户 admin；新 owner 须同租户 */
    ownerUserId?: UserId;
  };
}

export interface CreateBindingInput {
  tenantId: TenantId;
  platform: string;
  identity: string;
  agentId: AgentId;
  sessionPolicy?: SessionPolicy;
  /** 操作者（fork 2b 写闸）：目标 agent 的 owner / 本租户 admin / 平台 admin */
  viewerUserId: UserId;
  /** 渠道 run 主体；缺省=创建者。显式指定=租户级管理动作（仅租户 admin/平台 admin） */
  ownerUserId?: UserId;
}

export interface CreateMountInput {
  tenantId: TenantId;
  consumerType: MountConsumerType;
  consumerId: string;
  sourceType: MountSourceType;
  sourceId: string;
  /** M3（评审 M5）：已知操作者（路由面传入）；缺省 null = 真无主（不编造） */
  actorUserId?: UserId;
  /** session 挂载必填：反物化锚（消费会话所属 agent） */
  agentRef?: string;
}

export interface CreateKnowledgeSourceInput {
  scope: 'platform' | 'tenant';
  /** scope=tenant 时必填 */
  tenantId?: TenantId;
  name: string;
  /**
   * 关联的知识面行 id（knowledge.db `knowledge_sources.id`）。
   * 受管注册入口先在知识面建档、再以同一 id 登记所有权（定义面 ↔ 执法面链接）；
   * 缺省自生成（纯定义面登记，暂无知识面行）。
   */
  sourceId?: string;
  /** M3（评审 M5）：已知操作者（路由面传入）；缺省 null = 真无主（不编造） */
  actorUserId?: UserId;
}

/** E1 模型目录：创建条目（平台资产；鉴权在调用方——路由面限定平台 admin） */
export interface CreateModelOfferingInput {
  displayName: string;
  /** 平台面：`models.providers` 的 key */
  providerRef: string;
  /** 平台面：provider `models[].id`（请求的 model 字段） */
  modelId: string;
  contextWindow?: number;
  reasoning?: boolean;
  enabled?: boolean;
  /** M3 同款：已知操作者（路由面传入）；缺省 null = 真无主 */
  actorUserId?: UserId;
}

export interface UpdateModelOfferingInput {
  offeringId: ModelOfferingId;
  patch: {
    displayName?: string;
    /** 换供给接线：与 modelId 成对语义，UNIQUE 冲突 fail-loud（不留静默覆盖） */
    providerRef?: string;
    modelId?: string;
    /** null = 清除能力回显 */
    contextWindow?: number | null;
    reasoning?: boolean | null;
    /** 停用/启用（「增改停」的停；目录行不提供删除——审计锚留存） */
    enabled?: boolean;
  };
  actorUserId?: UserId;
}

/**
 * model 引用解析回调（E1 定义写入软校验）：从 definition JSON 提取**全部** model
 * 引用（`model` + `fallbackModels`）并解析成 `(provider, model)` 对列表。
 * - null = 解析上下文不可用 / definition 非 JSON（不校验）
 * - [] = 无 model 引用（不校验）
 * - 列表 = 全部引用解析成功；解析失败（坏引用）异常穿透，由服务层包装拒写入
 *
 * 装配方（gateway/CLI）注入，实现须走 `resolveModelConfig` 单源（含 levelMap 档位名、
 * flattenModels 精确 id）——共享工厂 `createModelRefResolver`；onboarding 播种面
 * 不注入 = 不校验（宿主自装配，登记边界）。
 */
export type ModelRefResolver = (
  definitionJson: string,
) => { provider: string; model: string }[] | null;

/**
 * L1 供给清单回调（模型目录 offering 写入校验）：返回当前 `models.providers` 下
 * 全部 `(provider, model)` 对。
 * - null = 供给上下文不可用（不校验，边界同 fork 5a legacy 直通）
 * - 列表 = 参与校验：offering 的 providerRef/modelId 必须命中其中一对
 *
 * 装配方（gateway/CLI）注入，实现走 `flattenModels` 单源（共享工厂
 * `createModelSupplierCatalog`）；onboarding 播种面不注入 = 不校验。
 */
export type ModelSupplierCatalog = () => { provider: string; model: string }[] | null;

/** 保留字：platform 域哨兵不是真实租户（arch/multi-tenancy.md §6）——不得注册为租户 id */
const RESERVED_TENANT_IDS = new Set(['platform']);

/**
 * 管理操作审计记录（M3「谁改了谁的」）。
 *
 * 词表 = **成员/资产管理写**（user_*、agent_*、binding_*、mount_*、knowledge_source_*
 * 五族 + offering_*（E1 模型目录）+ entitlement_*（E2 权益）+ quota_*（E3 配额）；
 * 不硬编码计数，新增动作随 union 增补）。
 * 边界（如实声明，勿读成全量写审计）：支撑原语 `ensureTenant`（装配播种）/`issueToken` /
 * `revokeToken` / `setUserPassword`（被 user_created/reset 内部调用，动作级已覆盖）不在
 * 词表——token 生命周期与装配写随 P2-5 audit 聚合面一并收编。
 *
 * actorUserId 为 null = 操作者真不可知（自注册/宿主面直调）或调用面未传——如实记
 * null，不编造；路由面已知操作者的创建/删除入口经 input.actorUserId 传入。
 */
export interface RegistryAuditRecord {
  action:
    | 'user_registered'
    | 'user_created'
    | 'user_role_set'
    | 'user_status_changed'
    | 'user_removed'
    | 'user_password_reset'
    | 'user_password_changed'
    | 'agent_created'
    | 'agent_updated'
    | 'agent_owner_transferred'
    | 'agent_deleted'
    | 'binding_created'
    | 'binding_updated'
    | 'binding_deleted'
    | 'mount_created'
    | 'mount_deleted'
    | 'knowledge_source_created'
    | 'knowledge_source_deleted'
    | 'offering_created'
    | 'offering_updated'
    | 'entitlement_set'
    | 'entitlement_removed'
    | 'quota_set'
    | 'quota_removed';
  /** 操作者（null = 无主/自注册） */
  actorUserId: string | null;
  /** 目标归属租户 */
  tenantId: string;
  targetType:
    | 'user'
    | 'agent'
    | 'binding'
    | 'mount'
    | 'knowledge_source'
    | 'model_offering'
    | 'tenant_entitlement'
    | 'user_entitlement'
    | 'quota_policy';
  targetId: string;
  /** 动作关键字段（如 role 旧→新、purge 标志） */
  detail?: Record<string, unknown>;
}

/** 审计 sink（M3）：service 管理动作成功后回调；归属调用方（gateway 接 ops 账本） */
export type RegistryAuditSink = (record: RegistryAuditRecord) => void;

export class RegistryService {
  private db: RegistryDatabase;
  private auditSink: RegistryAuditSink | undefined;
  private modelRefResolver: ModelRefResolver | undefined;
  private modelSupplierCatalog: ModelSupplierCatalog | undefined;

  private constructor(
    db: RegistryDatabase,
    auditSink?: RegistryAuditSink,
    modelRefResolver?: ModelRefResolver,
    modelSupplierCatalog?: ModelSupplierCatalog,
  ) {
    this.db = db;
    this.auditSink = auditSink;
    this.modelRefResolver = modelRefResolver;
    this.modelSupplierCatalog = modelSupplierCatalog;
  }

  /**
   * 创建 RegistryService
   *
   * @param options - 透传 RegistryDatabase 选项（dbPath/wal/busyTimeoutMs）+ auditSink/modelRefResolver/modelSupplierCatalog
   */
  static async create(
    options?: RegistryDatabaseOptions & {
      auditSink?: RegistryAuditSink;
      modelRefResolver?: ModelRefResolver;
      modelSupplierCatalog?: ModelSupplierCatalog;
    },
  ): Promise<RegistryService> {
    const { auditSink, modelRefResolver, modelSupplierCatalog, ...dbOptions } = options ?? {};
    return new RegistryService(
      await RegistryDatabase.create(dbOptions),
      auditSink,
      modelRefResolver,
      modelSupplierCatalog,
    );
  }

  /**
   * 管理操作入账（M3）。边界如实声明：
   * - **无 sink = 不自审计**（嵌入式/独立使用）：由装配方决定接不接——gateway 面
   *   已接 `audit/ops.registry.jsonl`；CLI/onboarding 面未接 = 无管理审计（登记边界，
   *   多进程共写同一 hash 链账本会撞 seq，单写者纪律优先于覆盖广度）。
   * - sink 抛错不回滚管理操作（已生效）：降级形态 = 每次 console.warn 显式申报
   *   （服务层没有 run 账本的 securityDegraded 通道；缺口要露出，不许静默）。
   *
   * @param record - 审计记录（谁改了谁的什么）
   */
  private recordAudit(record: RegistryAuditRecord): void {
    if (!this.auditSink) return;
    try {
      this.auditSink(record);
    } catch (err) {
      // 显式降级申报：管理动作已生效但审计缺失——取证时本条目是空洞，必须可见
      console.warn(
        `[registry] admin audit DEGRADED (sink write failed, action "${record.action}" still applied):`,
        err,
      );
    }
  }

  close(): void {
    this.db.close();
  }

  /**
   * 装配面后设 model 引用解析器（评审 MAJOR-2/3：daemon 注入 `createModelRefResolver`
   * 共享工厂，raw 配置现取）。set-once：重复装配 = 漂移风险，fail-loud。
   *
   * @param resolver - 解析回调（走 resolveModelConfig 单源）
   * @throws registry_model_ref_resolver_already_attached 重复装配
   */
  attachModelRefResolver(resolver: ModelRefResolver): void {
    if (this.modelRefResolver) {
      throw new Error('registry_model_ref_resolver_already_attached: resolver is already set');
    }
    this.modelRefResolver = resolver;
  }

  /**
   * 装配面后设 L1 供给清单（offering 写入校验；set-once，重复装配 fail-loud）。
   *
   * @param catalog - 返回 `models.providers` 全部 (provider, model) 对的回调
   * @throws registry_model_supplier_catalog_already_attached 重复装配
   */
  attachModelSupplierCatalog(catalog: ModelSupplierCatalog): void {
    if (this.modelSupplierCatalog) {
      throw new Error(
        'registry_model_supplier_catalog_already_attached: supplier catalog is already set',
      );
    }
    this.modelSupplierCatalog = catalog;
  }

  /**
   * offering 写入校验：providerRef/modelId 必须命中 L1 已配置的 (provider, model) 对。
   * 未装配供给清单 = 不校验（登记边界，同 fork 5a legacy 语义）；provider 不存在 /
   * model 不在该 provider 的 models[] 里均拒（400 族 `registry_invalid_model_ref`）。
   *
   * @param providerRef - 待写入的 provider key
   * @param modelId - 待写入的 model id
   * @throws registry_invalid_model_ref 未命中 L1 供给
   */
  private checkOfferingSupplierRef(providerRef: string, modelId: string): void {
    if (!this.modelSupplierCatalog) return;
    const catalog = this.modelSupplierCatalog();
    if (!catalog) return;
    if (!catalog.some((c) => c.provider === providerRef && c.model === modelId)) {
      throw new Error(
        `registry_invalid_model_ref: offering ${providerRef}/${modelId} must match a configured model in models.providers`,
      );
    }
  }

  /**
   * 注册用户（一用户=一租户策略）：建 tenant + user（1:1）。
   * 首个注册用户为平台 admin（Q13）。
   *
   * @param input - name（用户名/租户名，全局唯一）
   * @returns 新建的 tenant 与 user
   */
  registerUser(input: RegisterUserInput): { tenant: Tenant; user: User } {
    const name = requireNonEmpty(input.name, 'user name');
    const now = Date.now();
    const tenantId = randomUUID() as TenantId;
    const userId = randomUUID() as UserId;
    const isFirst = this.countUsers() === 0;

    const raw = this.db.raw;
    raw.exec('BEGIN');
    try {
      raw
        .prepare('INSERT INTO tenants (tenant_id, name, created_at) VALUES (?, ?, ?)')
        .run(tenantId, name, now);
      // 注册者=事实租户 admin（fork 1b 显式化）；首个用户另挂平台 admin（Q13）
      raw
        .prepare(
          'INSERT INTO users (user_id, tenant_id, name, is_platform_admin, role, created_at) VALUES (?, ?, ?, ?, ?, ?)',
        )
        .run(userId, tenantId, name, isFirst ? 1 : 0, 'admin', now);
      raw.exec('COMMIT');
    } catch (err) {
      raw.exec('ROLLBACK');
      throw err;
    }

    this.recordAudit({
      action: 'user_registered',
      actorUserId: null, // 自注册无操作者——如实记 null
      tenantId,
      targetType: 'user',
      targetId: userId,
      detail: { isPlatformAdmin: isFirst },
    });
    return {
      tenant: { tenantId, name, createdAt: now },
      user: { userId, tenantId, name, isPlatformAdmin: isFirst, role: 'admin', status: 'active', createdAt: now },
    };
  }

  /**
   * 查询用户
   *
   * @param userId - 用户 id
   */
  getUser(userId: UserId): User | null {
    const row = this.db.raw.prepare('SELECT * FROM users WHERE user_id = ?').get(userId) as
      | Record<string, unknown>
      | undefined;
    return row ? rowToUser(row) : null;
  }

  /**
   * 按用户名查询（MVP 登录面：token 会话 + 名称直登，口令/SSO 属 P3）。
   *
   * @param name - 用户名（全局唯一）
   */
  getUserByName(name: string): User | null {
    const row = this.db.raw.prepare('SELECT * FROM users WHERE name = ?').get(name) as
      | Record<string, unknown>
      | undefined;
    return row ? rowToUser(row) : null;
  }

  /**
   * 创建 agent。所有权锚=tenantId；owner 须属于该租户。
   *
   * @param input - 租户/owner/名称/定义/可见性
   */
  createAgent(input: CreateAgentInput): AgentRecord {
    const name = requireNonEmpty(input.name, 'agent name');
    const visibility = input.visibility ?? 'private';
    if (!VISIBILITIES.includes(visibility)) {
      throw new Error(`registry_invalid_visibility: ${visibility}`);
    }
    if (input.definition !== undefined) {
      requireJson(input.definition);
      this.checkDefinitionModelRef(input.definition);
    }
    this.requireTenant(input.tenantId);
    const owner = this.getUser(input.ownerUserId);
    if (!owner) throw new Error(`registry_user_not_found: ${input.ownerUserId}`);
    if (owner.tenantId !== input.tenantId) {
      // 跨租户不可拥有/管理 agent（§8 同一性：管理关系也不出租户）
      throw new Error('registry_cross_tenant_owner: owner must belong to the agent tenant');
    }

    const now = Date.now();
    const record: AgentRecord = {
      agentId: randomUUID() as AgentId,
      tenantId: input.tenantId,
      ownerUserId: input.ownerUserId,
      visibility,
      name,
      definition: input.definition ?? '{}',
      homeRef: input.homeRef ?? null,
      createdAt: now,
      updatedAt: now,
    };
    this.db.raw
      .prepare(
        'INSERT INTO agents (agent_id, tenant_id, owner_user_id, visibility, name, definition, home_ref, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)',
      )
      .run(
        record.agentId,
        record.tenantId,
        record.ownerUserId,
        record.visibility,
        record.name,
        record.definition,
        record.homeRef,
        record.createdAt,
        record.updatedAt,
      );
    this.recordAudit({
      action: 'agent_created',
      actorUserId: input.ownerUserId,
      tenantId: input.tenantId,
      targetType: 'agent',
      targetId: record.agentId,
      detail: { name, visibility },
    });
    return record;
  }

  /**
   * 列出 viewer 可见的 agent：private=仅 owner；tenant=租户共享。
   *
   * @param input - 租户与查看者
   */
  listAgents(input: { tenantId: TenantId; viewerUserId: UserId }): AgentRecord[] {
    const rows = this.db.raw
      .prepare(
        'SELECT * FROM agents WHERE tenant_id = ? AND (visibility = ? OR owner_user_id = ?) ORDER BY created_at',
      )
      .all(input.tenantId, 'tenant', input.viewerUserId) as Record<string, unknown>[];
    return rows.map(rowToAgent);
  }

  /**
   * 查询知识源定义（不做可见性过滤——管理面）。
   *
   * @param sourceId - 知识面行 id（knowledge.db id）
   */
  getKnowledgeSource(sourceId: string): KnowledgeSource | null {
    const row = this.db.raw
      .prepare('SELECT * FROM knowledge_sources WHERE source_id = ?')
      .get(sourceId) as Record<string, unknown> | undefined;
    return row ? rowToSource(row) : null;
  }

  /**
   * 列知识源定义（T3b 管理面）：platform 库 + 本租户库；平台 admin 全量。
   *
   * @param input - 调用方租户 / admin
   */
  listKnowledgeSources(input: {
    viewerTenantId: TenantId;
    isPlatformAdmin: boolean;
  }): KnowledgeSource[] {
    const rows = input.isPlatformAdmin
      ? (this.db.raw
          .prepare('SELECT * FROM knowledge_sources ORDER BY created_at')
          .all() as Record<string, unknown>[])
      : (this.db.raw
          .prepare(
            `SELECT * FROM knowledge_sources
             WHERE scope = 'platform' OR tenant_id = ?
             ORDER BY created_at`,
          )
          .all(input.viewerTenantId) as Record<string, unknown>[]);
    return rows.map(rowToSource);
  }

  /**
   * 知识源写权限断言（platform 库=平台 admin；tenant 库=本租户）。返回记录供调用方使用。
   *
   * @param input - sourceId + 调用方租户/admin
   */
  assertKnowledgeSourceAccess(input: {
    sourceId: string;
    viewerTenantId: TenantId;
    isPlatformAdmin: boolean;
  }): KnowledgeSource {
    const source = this.requireSource(input.sourceId as KnowledgeSourceId);
    if (source.scope === 'platform') {
      if (!input.isPlatformAdmin) {
        throw new Error('registry_forbidden: platform sources are managed by platform admin');
      }
    } else if (source.tenantId !== input.viewerTenantId) {
      throw new Error('registry_cross_tenant: source belongs to another tenant');
    }
    return source;
  }
  /**
   * 查询 agent（不做可见性过滤——调用方按需用 listAgents）。
   *
   * @param agentId - agent id
   */
  getAgent(agentId: AgentId): AgentRecord | null {
    const row = this.db.raw.prepare('SELECT * FROM agents WHERE agent_id = ?').get(agentId) as
      | Record<string, unknown>
      | undefined;
    return row ? rowToAgent(row) : null;
  }

  /**
   * 列出全部 agent（宿主管理面：启动装载 / 对账；租户过滤的可见列表用 listAgents）。
   */
  listAllAgents(): AgentRecord[] {
    const rows = this.db.raw
      .prepare('SELECT * FROM agents ORDER BY created_at')
      .all() as Record<string, unknown>[];
    return rows.map(rowToAgent);
  }

  /**
   * 租户是否存在（渠道锚启动校验用）。
   *
   * @param tenantId - 租户 id
   */
  hasTenant(tenantId: TenantId): boolean {
    return this.db.raw.prepare('SELECT 1 FROM tenants WHERE tenant_id = ?').get(tenantId) !== undefined;
  }

  /**
   * 查租户（M1 管理面）。
   *
   * @param tenantId - 租户 id
   */
  getTenant(tenantId: TenantId): Tenant | null {
    const row = this.db.raw.prepare('SELECT * FROM tenants WHERE tenant_id = ?').get(tenantId) as
      | Record<string, unknown>
      | undefined;
    return row
      ? { tenantId: row.tenant_id as TenantId, name: row.name as string, createdAt: row.created_at as number }
      : null;
  }

  /**
   * 列全部租户（M1 管理面）。鉴权在调用方（路由面限定平台 admin）。
   */
  listTenants(): Tenant[] {
    const rows = this.db.raw.prepare('SELECT * FROM tenants ORDER BY created_at').all() as Record<string, unknown>[];
    return rows.map((row) => ({
      tenantId: row.tenant_id as TenantId,
      name: row.name as string,
      createdAt: row.created_at as number,
    }));
  }

  // ── 模型目录（E1，arch/enterprise-platform.md §6） ──

  /**
   * 创建目录条目（平台资产，不归任何租户）。鉴权在调用方（路由面限定平台 admin）。
   *
   * @param input - 展示名 + 供给接线（providerRef/modelId）+ 能力回显
   * @returns 新建条目
   * @throws registry_offering_exists 同 (providerRef, modelId) 已有条目
   */
  createModelOffering(input: CreateModelOfferingInput): ModelOffering {
    const displayName = requireNonEmpty(input.displayName, 'offering display name');
    const providerRef = requireNonEmpty(input.providerRef, 'offering provider ref');
    const modelId = requireNonEmpty(input.modelId, 'offering model id');
    this.checkOfferingSupplierRef(providerRef, modelId);
    const now = Date.now();
    const record: ModelOffering = {
      offeringId: randomUUID() as ModelOfferingId,
      displayName,
      providerRef,
      modelId,
      contextWindow: input.contextWindow ?? null,
      reasoning: input.reasoning ?? null,
      offeringType: 'model',
      enabled: input.enabled ?? true,
      createdAt: now,
      updatedAt: now,
    };
    try {
      this.db.raw
        .prepare(
          'INSERT INTO model_offerings (offering_id, display_name, provider_ref, model_id, context_window, reasoning, enabled, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)',
        )
        .run(
          record.offeringId,
          record.displayName,
          record.providerRef,
          record.modelId,
          record.contextWindow,
          record.reasoning === null ? null : record.reasoning ? 1 : 0,
          record.enabled ? 1 : 0,
          record.createdAt,
          record.updatedAt,
        );
    } catch (err) {
      // UNIQUE (provider_ref, model_id)：一对供给接线只对应一条目录行（解析唯一性前提）
      if (err instanceof Error && /UNIQUE/i.test(err.message)) {
        throw new Error(`registry_offering_exists: ${providerRef}/${modelId} is already catalogued (patch the existing offering to rewire or re-enable it)`);
      }
      throw err;
    }
    this.recordAudit({
      action: 'offering_created',
      actorUserId: input.actorUserId ?? null,
      // 目录 = 平台资产：归属 platform 哨兵域（RESERVED_TENANT_IDS 语义）
      tenantId: 'platform',
      targetType: 'model_offering',
      targetId: record.offeringId,
      detail: { displayName, providerRef, modelId },
    });
    return record;
  }

  /**
   * 更新目录条目（增改停；「停」= enabled=false——目录行不提供删除，审计锚留存）。
   * providerRef/modelId 可换接线，UNIQUE 冲突 fail-loud。
   *
   * @param input - offeringId + 补丁 + 操作者
   * @returns 更新后条目
   * @throws registry_offering_not_found / registry_offering_exists
   */
  updateModelOffering(input: UpdateModelOfferingInput): ModelOffering {
    const record = this.requireModelOffering(input.offeringId);
    const patch = input.patch;
    const next: ModelOffering = {
      ...record,
      displayName:
        patch.displayName !== undefined
          ? requireNonEmpty(patch.displayName, 'offering display name')
          : record.displayName,
      providerRef:
        patch.providerRef !== undefined
          ? requireNonEmpty(patch.providerRef, 'offering provider ref')
          : record.providerRef,
      modelId:
        patch.modelId !== undefined
          ? requireNonEmpty(patch.modelId, 'offering model id')
          : record.modelId,
      contextWindow: patch.contextWindow !== undefined ? patch.contextWindow : record.contextWindow,
      reasoning: patch.reasoning !== undefined ? patch.reasoning : record.reasoning,
      enabled: patch.enabled ?? record.enabled,
      updatedAt: Date.now(),
    };
    // 仅「换接线」（值实际变化）时校验 L1 供给：只改 enabled/displayName 的孤儿条目
    // 仍可停用/改名；读-改-写的 PATCH 传回原 wiring 值不触发校验（值未变）
    const rewired =
      next.providerRef !== record.providerRef || next.modelId !== record.modelId;
    if (rewired) {
      this.checkOfferingSupplierRef(next.providerRef, next.modelId);
    }
    try {
      this.db.raw
        .prepare(
          'UPDATE model_offerings SET display_name = ?, provider_ref = ?, model_id = ?, context_window = ?, reasoning = ?, enabled = ?, updated_at = ? WHERE offering_id = ?',
        )
        .run(
          next.displayName,
          next.providerRef,
          next.modelId,
          next.contextWindow,
          next.reasoning === null ? null : next.reasoning ? 1 : 0,
          next.enabled ? 1 : 0,
          next.updatedAt,
          next.offeringId,
        );
    } catch (err) {
      if (err instanceof Error && /UNIQUE/i.test(err.message)) {
        throw new Error(
          `registry_offering_exists: ${next.providerRef}/${next.modelId} is already catalogued (patch the existing offering to rewire or re-enable it)`,
        );
      }
      throw err;
    }
    this.recordAudit({
      action: 'offering_updated',
      actorUserId: input.actorUserId ?? null,
      tenantId: 'platform',
      targetType: 'model_offering',
      targetId: next.offeringId,
      detail: {
        before: {
          displayName: record.displayName,
          providerRef: record.providerRef,
          modelId: record.modelId,
          enabled: record.enabled,
        },
        after: {
          displayName: next.displayName,
          providerRef: next.providerRef,
          modelId: next.modelId,
          enabled: next.enabled,
        },
      },
    });
    return next;
  }

  /** @param offeringId - 目录条目 id @returns 条目或 null */
  getModelOffering(offeringId: ModelOfferingId): ModelOffering | null {
    const row = this.db.raw
      .prepare('SELECT * FROM model_offerings WHERE offering_id = ?')
      .get(offeringId) as Record<string, unknown> | undefined;
    return row ? mapOfferingRow(row) : null;
  }

  /**
   * 列全量目录（平台面）。鉴权在调用方（路由面限定平台 admin）；
   * 租户/用户面序列化走 `toTenantOfferingView`（不变量 6）。
   */
  listModelOfferings(): ModelOffering[] {
    const rows = this.db.raw
      .prepare('SELECT * FROM model_offerings ORDER BY created_at')
      .all() as Record<string, unknown>[];
    return rows.map(mapOfferingRow);
  }

  /**
   * model 引用解析单源（E1；`sessionTenantOf` 纪律——准入/写入校验/展示共用，勿内联）。
   * fork 5a：目录未配置（表空）= legacy 直通，存量部署零感知；表非空即视为
   * 「目录已启用」，引用必须命中 enabled 条目（显式停用 ≠ 未配置）。
   *
   * @param ref - 解析后的 (provider, model) 对（调用方走 resolveModelConfig 既有单源）
   * @returns 判定：resolved / disabled / not_found / legacy
   */
  resolveModelEntitlement(ref: {
    provider: string;
    model: string;
  }):
    | { status: 'resolved'; offering: ModelOffering }
    | { status: 'disabled'; offering: ModelOffering }
    | { status: 'not_found' }
    | { status: 'legacy' } {
    if (this.countModelOfferings() === 0) return { status: 'legacy' };
    const offering = this.findModelOfferingByRef(ref);
    if (!offering) return { status: 'not_found' };
    return offering.enabled
      ? { status: 'resolved', offering }
      : { status: 'disabled', offering };
  }

  /**
   * 定义写入软校验（E1）：目录已启用时，definition 的全部 model 引用（含
   * fallbackModels）必须可解析且条目 enabled（坏引用写入即拒）。无 resolver
   * （onboarding 播种面）/ 无引用 / 目录空 = 不校验（fork 5a legacy 直通）。
   * 写入拒码走 `registry_invalid_*` 族（HTTP 400，与 registry_invalid_definition
   * 同语义——客户端可修正的输入错误，不是资源缺失）。
   *
   * @param definitionJson - definition JSON 文本（已过 requireJson）
   * @throws registry_invalid_model_ref 引用不可解析 / 命中停用条目
   */
  private checkDefinitionModelRef(definitionJson: string): void {
    if (!this.modelRefResolver) return;
    let refs: { provider: string; model: string }[] | null;
    try {
      refs = this.modelRefResolver(definitionJson);
    } catch (err) {
      // resolver 解析失败 = 坏引用（resolveModelConfig fail-loud 穿透）：包装成写入拒
      throw new Error(`registry_invalid_model_ref: ${err instanceof Error ? err.message : String(err)}`);
    }
    if (!refs || refs.length === 0) return;
    for (const ref of refs) {
      const verdict = this.resolveModelEntitlement(ref);
      if (verdict.status === 'not_found') {
        throw new Error(
          `registry_invalid_model_ref: ${ref.provider}/${ref.model} is not in the model catalog`,
        );
      }
      if (verdict.status === 'disabled') {
        throw new Error(
          `registry_invalid_model_ref: ${ref.provider}/${ref.model} is catalogued but disabled`,
        );
      }
    }
  }

  private requireModelOffering(offeringId: ModelOfferingId): ModelOffering {
    const record = this.getModelOffering(offeringId);
    if (!record) throw new Error(`registry_offering_not_found: ${offeringId}`);
    return record;
  }

  private findModelOfferingByRef(ref: { provider: string; model: string }): ModelOffering | null {
    const row = this.db.raw
      .prepare('SELECT * FROM model_offerings WHERE provider_ref = ? AND model_id = ?')
      .get(ref.provider, ref.model) as Record<string, unknown> | undefined;
    return row ? mapOfferingRow(row) : null;
  }

  // ── E2 权益（arch/enterprise-platform.md §2.1/§3/§6）──

  /**
   * 租户集写入（fork 2a：租户 admin 在平台可见目录内勾选，或平台 admin 指派）。
   * 「租户集 ⊆ 目录」fail-closed：offering 必须存在于目录（目录条目 enabled=false
   * 不拦写入——停用是 L2 态，run 准入另行 `offering_disabled` 执法，启用即生效）。
   *
   * @param input - 租户 / offering / 勾选态；actorUserId 审计用（缺省 null=无主）
   * @returns 落库后的租户集条目
   * @throws registry_tenant_not_found / registry_invalid_entitlement（offering 不在目录）
   */
  setTenantEntitlement(input: {
    tenantId: string;
    offeringId: string;
    enabled: boolean;
    actorUserId?: string | null;
  }): TenantEntitlement {
    if (!this.hasTenant(input.tenantId as TenantId)) {
      throw new Error(`registry_tenant_not_found: ${input.tenantId}`);
    }
    const offering = this.getModelOffering(input.offeringId as ModelOfferingId);
    if (!offering) {
      throw new Error(
        `registry_invalid_entitlement: offering ${input.offeringId} is not in the model catalog`,
      );
    }
    const now = Date.now();
    this.db.raw.exec('BEGIN');
    try {
      this.db.raw
        .prepare(
          `INSERT INTO tenant_entitlements (tenant_id, offering_id, enabled, quota_policy_id, created_at, updated_at)
           VALUES (?, ?, ?, NULL, ?, ?)
           ON CONFLICT (tenant_id, offering_id)
           DO UPDATE SET enabled = excluded.enabled, updated_at = excluded.updated_at`,
        )
        .run(input.tenantId, input.offeringId, input.enabled ? 1 : 0, now, now);
      // m1 级联（集收敛不变式）：租户不勾/停用 = 账号集随租户集重置——重新勾选不静默
      // 复活旧 allow 行（评审 m1：不变式要求账号集 ⊆ 租户集 恒成立，失配行同事务清）
      if (!input.enabled) {
        this.db.raw
          .prepare('DELETE FROM user_entitlements WHERE tenant_id = ? AND offering_id = ?')
          .run(input.tenantId, input.offeringId);
      }
      this.db.raw.exec('COMMIT');
    } catch (err) {
      this.db.raw.exec('ROLLBACK');
      throw err;
    }
    this.recordAudit({
      action: 'entitlement_set',
      actorUserId: input.actorUserId ?? null,
      tenantId: input.tenantId,
      targetType: 'tenant_entitlement',
      targetId: `${input.tenantId}/${input.offeringId}`,
      detail: { offeringId: input.offeringId, enabled: input.enabled },
    });
    const row = this.getTenantEntitlementRow(input.tenantId, input.offeringId);
    if (!row) throw new Error(`registry_invalid_entitlement: write lost for ${input.tenantId}/${input.offeringId}`);
    return row;
  }

  /**
   * 租户集撤销（勾选是集合语义：删行 = 取消勾选；审计账本留存）。
   *
   * @throws registry_tenant_not_found / registry_invalid_entitlement（行不存在）
   */
  revokeTenantEntitlement(input: {
    tenantId: string;
    offeringId: string;
    actorUserId?: string | null;
  }): void {
    if (!this.hasTenant(input.tenantId as TenantId)) {
      throw new Error(`registry_tenant_not_found: ${input.tenantId}`);
    }
    const row = this.getTenantEntitlementRow(input.tenantId, input.offeringId);
    if (!row) {
      throw new Error(
        `registry_invalid_entitlement: no tenant entitlement ${input.tenantId}/${input.offeringId}`,
      );
    }
    this.db.raw.exec('BEGIN');
    try {
      this.db.raw
        .prepare('DELETE FROM tenant_entitlements WHERE tenant_id = ? AND offering_id = ?')
        .run(input.tenantId, input.offeringId);
      // m1 级联（集收敛不变式）：撤销租户集 = 账号集同事务重置（同 setTenantEntitlement）
      this.db.raw
        .prepare('DELETE FROM user_entitlements WHERE tenant_id = ? AND offering_id = ?')
        .run(input.tenantId, input.offeringId);
      this.db.raw.exec('COMMIT');
    } catch (err) {
      this.db.raw.exec('ROLLBACK');
      throw err;
    }
    this.recordAudit({
      action: 'entitlement_removed',
      actorUserId: input.actorUserId ?? null,
      tenantId: input.tenantId,
      targetType: 'tenant_entitlement',
      targetId: `${input.tenantId}/${input.offeringId}`,
      detail: { offeringId: input.offeringId },
    });
  }

  /** 租户集读面（权益面板勾选状态） */
  listTenantEntitlements(tenantId: string): TenantEntitlement[] {
    const rows = this.db.raw
      .prepare('SELECT * FROM tenant_entitlements WHERE tenant_id = ? ORDER BY created_at')
      .all(tenantId) as Record<string, unknown>[];
    return rows.map(mapTenantEntitlementRow);
  }

  /**
   * 账号集覆盖写入（成员面板 per-user 收窄）。fail-closed「账号集 ⊆ 租户集」：
   * enabled=true 仅当租户集已勾且 enabled（越级写入即拒）；enabled=false 是收窄
   * 方向，总是允许。tenantId 从 user 记录派生（不信调用方自报）。
   *
   * @throws registry_user_not_found / registry_invalid_entitlement（offering 不在目录 / 越级启用）
   */
  setUserEntitlement(input: {
    userId: string;
    offeringId: string;
    enabled: boolean;
    actorUserId?: string | null;
  }): UserEntitlement {
    const user = this.getUser(input.userId as UserId);
    if (!user) throw new Error(`registry_user_not_found: ${input.userId}`);
    const offering = this.getModelOffering(input.offeringId as ModelOfferingId);
    if (!offering) {
      throw new Error(
        `registry_invalid_entitlement: offering ${input.offeringId} is not in the model catalog`,
      );
    }
    if (input.enabled) {
      const tenantEnt = this.getTenantEntitlementRow(user.tenantId, input.offeringId);
      if (!tenantEnt || !tenantEnt.enabled) {
        throw new Error(
          `registry_invalid_entitlement: account set cannot exceed tenant set (offering ${input.offeringId} not enabled for tenant ${user.tenantId})`,
        );
      }
    }
    const now = Date.now();
    this.db.raw
      .prepare(
        `INSERT INTO user_entitlements (user_id, tenant_id, offering_id, enabled, quota_policy_id, created_at, updated_at)
         VALUES (?, ?, ?, ?, NULL, ?, ?)
         ON CONFLICT (user_id, offering_id)
         DO UPDATE SET enabled = excluded.enabled, updated_at = excluded.updated_at`,
      )
      .run(input.userId, user.tenantId, input.offeringId, input.enabled ? 1 : 0, now, now);
    this.recordAudit({
      action: 'entitlement_set',
      actorUserId: input.actorUserId ?? null,
      tenantId: user.tenantId,
      targetType: 'user_entitlement',
      targetId: `${input.userId}/${input.offeringId}`,
      detail: { userId: input.userId, offeringId: input.offeringId, enabled: input.enabled },
    });
    const row = this.getUserEntitlementRow(input.userId, input.offeringId);
    if (!row) throw new Error(`registry_invalid_entitlement: write lost for ${input.userId}/${input.offeringId}`);
    return row;
  }

  /**
   * 账号集覆盖撤销（回到「继承租户集」态；审计账本留存）。
   *
   * @throws registry_user_not_found / registry_invalid_entitlement（行不存在）
   */
  revokeUserEntitlement(input: {
    userId: string;
    offeringId: string;
    actorUserId?: string | null;
  }): void {
    const user = this.getUser(input.userId as UserId);
    if (!user) throw new Error(`registry_user_not_found: ${input.userId}`);
    const row = this.getUserEntitlementRow(input.userId, input.offeringId);
    if (!row) {
      throw new Error(
        `registry_invalid_entitlement: no user entitlement ${input.userId}/${input.offeringId}`,
      );
    }
    this.db.raw
      .prepare('DELETE FROM user_entitlements WHERE user_id = ? AND offering_id = ?')
      .run(input.userId, input.offeringId);
    this.recordAudit({
      action: 'entitlement_removed',
      actorUserId: input.actorUserId ?? null,
      tenantId: user.tenantId,
      targetType: 'user_entitlement',
      targetId: `${input.userId}/${input.offeringId}`,
      detail: { userId: input.userId, offeringId: input.offeringId },
    });
  }

  /** 账号集读面（成员面板 per-user 覆盖状态） */
  listUserEntitlements(userId: string): UserEntitlement[] {
    const rows = this.db.raw
      .prepare('SELECT * FROM user_entitlements WHERE user_id = ? ORDER BY created_at')
      .all(userId) as Record<string, unknown>[];
    return rows.map(mapUserEntitlementRow);
  }

  /**
   * 主体权益判定单源（E2，§3：run 准入与权益展示同一实现，`sessionTenantOf` 纪律）。
   * 在 `resolveModelEntitlement`（L2 目录层）之上接 L3 集判定：目录层判定
   * （legacy/not_found/disabled）原样透传；仅 resolved 才查集——租户集未勾/停用 →
   * not_entitled(tenant_set)；账号集显式停用 → not_entitled(user_set)。fail-closed：
   * 无行即不放行（user 层无行 = 继承租户集，由租户集行决定）。
   */
  resolveSubjectEntitlement(
    subject: EntitlementSubject,
    ref: { provider: string; model: string },
  ): SubjectEntitlementVerdict {
    const base = this.resolveModelEntitlement(ref);
    if (base.status !== 'resolved') return base;
    const tenantEnt = this.getTenantEntitlementRow(subject.tenantId, base.offering.offeringId);
    if (!tenantEnt || !tenantEnt.enabled) {
      return { status: 'not_entitled', offering: base.offering, reason: 'tenant_set' };
    }
    // 无账号主体（timer/agent/service run）：账号集收窄不适用，租户集即终判
    if (subject.userId === null) return { status: 'resolved', offering: base.offering };
    const userEnt = this.getUserEntitlementRow(subject.userId, base.offering.offeringId);
    if (userEnt && !userEnt.enabled) {
      return { status: 'not_entitled', offering: base.offering, reason: 'user_set' };
    }
    return { status: 'resolved', offering: base.offering };
  }

  /**
   * 主 model 引用解析（E2 派发面准入）：definition 的 model 引用走 modelRefResolver
   * 单源（E1 共享工厂——level 名/精确 id/fallbacks 同一实现），取主 ref。
   * 无 resolver（未经装配面）/ 无引用 / 解析失败 = null（坏引用在写入时已拒）。
   */
  resolvePrimaryModelRef(definitionJson: string): { provider: string; model: string } | null {
    if (!this.modelRefResolver) return null;
    try {
      const refs = this.modelRefResolver(definitionJson);
      return refs && refs.length > 0 ? refs[0] : null;
    } catch {
      return null;
    }
  }

  private getTenantEntitlementRow(tenantId: string, offeringId: string): TenantEntitlement | null {
    const row = this.db.raw
      .prepare('SELECT * FROM tenant_entitlements WHERE tenant_id = ? AND offering_id = ?')
      .get(tenantId, offeringId) as Record<string, unknown> | undefined;
    return row ? mapTenantEntitlementRow(row) : null;
  }

  private getUserEntitlementRow(userId: string, offeringId: string): UserEntitlement | null {
    const row = this.db.raw
      .prepare('SELECT * FROM user_entitlements WHERE user_id = ? AND offering_id = ?')
      .get(userId, offeringId) as Record<string, unknown> | undefined;
    return row ? mapUserEntitlementRow(row) : null;
  }

  // ── E3 配额（arch/enterprise-platform.md §2.1/§3/§6-E3）：per-subject 周期总额 ──

  /**
   * 写入 / 更新配额策略（按 scope+subjectId upsert；每 subject 至多一份预算）。
   * 绑定在 subject 维度（types.ts `QuotaPolicy` 对账注释）：不是 per-offering。
   *
   * @param input - scope（tenant|user）+ subjectId + name + limits（缺省单位 = 不限）
   * @param actorUserId - 操作者（审计用；缺省 null）
   * @returns 落库后的配额策略
   * @throws registry_invalid_quota（scope 取值非法 / limits 非法）
   */
  setQuotaPolicy(
    input: {
      scope: 'tenant' | 'user';
      subjectId: string;
      name: string;
      limits: QuotaLimits;
      actorUserId?: string | null;
    },
  ): QuotaPolicy {
    if (input.scope !== 'tenant' && input.scope !== 'user') {
      throw new Error(`registry_invalid_quota: scope must be tenant|user, got ${input.scope}`);
    }
    const KNOWN_UNITS = new Set([
      'uncached_input_tokens',
      'output_tokens',
      'llm_calls',
      'cost',
      'wall_clock_ms',
      'tool_effects',
    ]);
    if (Array.isArray(input.limits) || typeof input.limits !== 'object' || input.limits === null) {
      throw new Error('registry_invalid_quota: limits must be an object of unit→number');
    }
    for (const [unit, limit] of Object.entries(input.limits)) {
      if (!KNOWN_UNITS.has(unit)) {
        throw new Error(`registry_invalid_quota: unknown quota unit "${unit}"`);
      }
      if (typeof limit !== 'number' || !Number.isFinite(limit) || limit < 0) {
        throw new Error(`registry_invalid_quota: limit for ${unit} must be a non-negative number`);
      }
    }
    // 主体存在性（m10，fail-loud）：不给不存在的 tenant/user 建孤立策略
    if (input.scope === 'tenant') {
      if (!this.hasTenant(input.subjectId as TenantId)) {
        throw new Error(`registry_tenant_not_found: ${input.subjectId}`);
      }
    } else if (!this.getUser(input.subjectId as UserId)) {
      throw new Error(`registry_user_not_found: ${input.subjectId}`);
    }
    const now = Date.now();
    const limitsJson = JSON.stringify(input.limits);
    this.db.raw
      .prepare(
        `INSERT INTO quota_policies (quota_policy_id, name, period, limits, scope, subject_id, created_at, updated_at)
         VALUES (?, ?, 'calendar-month', ?, ?, ?, ?, ?)
         ON CONFLICT (scope, subject_id)
         DO UPDATE SET name = excluded.name, limits = excluded.limits, updated_at = excluded.updated_at`,
      )
      .run(`qp_${randomUUID()}`, input.name, limitsJson, input.scope, input.subjectId, now, now);
    this.recordAudit({
      action: 'quota_set',
      actorUserId: input.actorUserId ?? null,
      tenantId:
        input.scope === 'tenant'
          ? input.subjectId
          : (this.getUser(input.subjectId as UserId)?.tenantId ?? ''),
      targetType: 'quota_policy',
      targetId: `${input.scope}:${input.subjectId}`,
      detail: { scope: input.scope, subjectId: input.subjectId, limits: input.limits },
    });
    const row = this.db.raw
      .prepare('SELECT * FROM quota_policies WHERE scope = ? AND subject_id = ?')
      .get(input.scope, input.subjectId) as Record<string, unknown> | undefined;
    if (!row) throw new Error(`registry_invalid_quota: write lost for ${input.scope}:${input.subjectId}`);
    return mapQuotaPolicyRow(row);
  }

  /** 按 id 读配额策略 */
  getQuotaPolicy(quotaPolicyId: string): QuotaPolicy | null {
    const row = this.db.raw
      .prepare('SELECT * FROM quota_policies WHERE quota_policy_id = ?')
      .get(quotaPolicyId) as Record<string, unknown> | undefined;
    return row ? mapQuotaPolicyRow(row) : null;
  }

  /** 列出配额策略（管理看板）；可按 scope 过滤 */
  listQuotaPolicies(scope?: 'tenant' | 'user'): QuotaPolicy[] {
    const rows = (
      scope
        ? this.db.raw.prepare('SELECT * FROM quota_policies WHERE scope = ? ORDER BY created_at').all(scope)
        : this.db.raw.prepare('SELECT * FROM quota_policies ORDER BY created_at').all()
    ) as Record<string, unknown>[];
    return rows.map(mapQuotaPolicyRow);
  }

  /**
   * 删除配额策略（回到「无配额 = 不限」）。审计 `quota_removed`。
   *
   * @throws registry_quota_not_found（行不存在）
   */
  deleteQuotaPolicy(input: {
    scope: 'tenant' | 'user';
    subjectId: string;
    actorUserId?: string | null;
  }): void {
    const row = this.db.raw
      .prepare('SELECT * FROM quota_policies WHERE scope = ? AND subject_id = ?')
      .get(input.scope, input.subjectId) as Record<string, unknown> | undefined;
    if (!row) {
      throw new Error(`registry_quota_not_found: ${input.scope}:${input.subjectId}`);
    }
    this.db.raw
      .prepare('DELETE FROM quota_policies WHERE scope = ? AND subject_id = ?')
      .run(input.scope, input.subjectId);
    this.recordAudit({
      action: 'quota_removed',
      actorUserId: input.actorUserId ?? null,
      tenantId:
        input.scope === 'tenant'
          ? input.subjectId
          : (this.getUser(input.subjectId as UserId)?.tenantId ?? ''),
      targetType: 'quota_policy',
      targetId: `${input.scope}:${input.subjectId}`,
      detail: { scope: input.scope, subjectId: input.subjectId },
    });
  }

  /**
   * 解析主体生效配额策略（两级：user 覆盖 ?? tenant 默认，§2.1「租户默认策略 + 用户覆盖
   * 策略」）。无账号主体（userId=null）只看 tenant；两者皆无 = 无配额（legacy 不限）。
   *
   * @param subject - 主体（tenantId + userId|null）
   * @returns 生效 QuotaPolicy（含 limits）；无 = null
   */
  resolveEffectiveQuotaPolicy(subject: {
    tenantId: string;
    userId: string | null;
  }): QuotaPolicy | null {
    if (subject.userId) {
      const u = this.db.raw
        .prepare('SELECT * FROM quota_policies WHERE scope = \'user\' AND subject_id = ?')
        .get(subject.userId) as Record<string, unknown> | undefined;
      if (u) return mapQuotaPolicyRow(u);
    }
    const t = this.db.raw
      .prepare('SELECT * FROM quota_policies WHERE scope = \'tenant\' AND subject_id = ?')
      .get(subject.tenantId) as Record<string, unknown> | undefined;
    return t ? mapQuotaPolicyRow(t) : null;
  }

  /**
   * 主体本周期配额状态单源（§3 `quotaState(subject)`）：生效策略 + 已用 → `evaluateQuota`。
   * **已用由调用方注入**（usage.db 是 gateway 单写者，registry 不背用量存储）——准入、
   * run 内注入、看板三处同一实现，只换 `used` 来源。
   *
   * @param subject - 主体
   * @param used - 本周期已用（usage 台账聚合，逐单位）
   * @param at - 周期锚定时刻（缺省现在；归属 periodKey）
   * @returns QuotaState（policyId=null = 无配额，exhausted 恒 false）
   */
  quotaStateFor(
    subject: { tenantId: string; userId: string | null },
    used: QuotaUsage,
    at: number = Date.now(),
  ): QuotaState {
    const policy = this.resolveEffectiveQuotaPolicy(subject);
    const periodKey = quotaPeriodKey(at);
    if (!policy) return evaluateQuota({}, used, periodKey, null);
    return evaluateQuota(policy.limits, used, periodKey, policy.quotaPolicyId);
  }

  /** 目录是否已配置（fork 5a 判定：表非空 = 已配置，含全 disabled 行） */
  private countModelOfferings(): number {
    const row = this.db.raw.prepare('SELECT COUNT(*) AS n FROM model_offerings').get() as {
      n: number;
    };
    return row.n;
  }

  /**
   * agent 管理权断言（M1）：暴露单源闸供路由在副作用（物化撤销）前预检——
   * 防「先动副作用后拒权」。
   *
   * @param input - agentId + 操作者
   * @returns agent 记录
   * @throws registry_agent_not_found / registry_forbidden / registry_user_not_found
   */
  assertAgentManageAuth(input: { agentId: AgentId; viewerUserId: UserId }): AgentRecord {
    const record = this.requireAgent(input.agentId);
    this.requireManageAuth(record, input.viewerUserId);
    return record;
  }

  /**
   * 更新 agent。两类变更、两道闸（评审 m1 拆分）：
   * - 内容字段（name/definition/visibility/homeRef）：owner 或平台 admin（既有口径）；
   * - 归属转移（ownerUserId）：平台 admin 或租户 admin（fork 2b，R2 ownerUserId 语义），
   *   新 owner 须同租户。混合 patch 两闸都要过；空 patch fail-loud 400。
   *
   * @param input - agentId + viewerUserId + 变更补丁
   * @throws registry_invalid_patch 空补丁 / registry_forbidden 闸不过
   */
  updateAgent(input: UpdateAgentInput): AgentRecord {
    const record = this.requireAgent(input.agentId);
    const patch = input.patch;
    const touchesContent =
      patch.name !== undefined ||
      patch.definition !== undefined ||
      patch.visibility !== undefined ||
      patch.homeRef !== undefined;
    const isTransfer = patch.ownerUserId !== undefined && patch.ownerUserId !== record.ownerUserId;
    if (!touchesContent && !isTransfer) {
      // 空补丁、或仅含与现状相同的 ownerUserId：无事可做，明示而非静默 200 假成功
      throw new Error('registry_invalid_patch: nothing to change');
    }
    if (touchesContent) {
      this.requireManageAuth(record, input.viewerUserId);
    }
    if (patch.definition !== undefined) {
      requireJson(patch.definition);
      this.checkDefinitionModelRef(patch.definition);
    }
    if (patch.visibility !== undefined && !VISIBILITIES.includes(patch.visibility)) {
      throw new Error(`registry_invalid_visibility: ${patch.visibility}`);
    }
    let ownerUserId = record.ownerUserId;
    if (isTransfer) {
      // 归属转移 = 管理面操作（不是内容编辑）：租户 admin / 平台 admin 专属
      const viewer = this.requireUser(input.viewerUserId);
      const isTenantAdmin = viewer.tenantId === record.tenantId && viewer.role === 'admin';
      if (!viewer.isPlatformAdmin && !isTenantAdmin) {
        throw new Error(
          'registry_forbidden: ownership transfer requires a tenant admin or a platform admin',
        );
      }
      const newOwner = this.requireUser(patch.ownerUserId!);
      if (newOwner.tenantId !== record.tenantId) {
        throw new Error('registry_cross_tenant_owner: new owner must belong to the agent tenant');
      }
      ownerUserId = patch.ownerUserId!;
    }
    const updated: AgentRecord = {
      ...record,
      ownerUserId,
      name: patch.name !== undefined ? requireNonEmpty(patch.name, 'agent name') : record.name,
      definition: patch.definition ?? record.definition,
      visibility: patch.visibility ?? record.visibility,
      homeRef: patch.homeRef !== undefined ? patch.homeRef : record.homeRef,
      updatedAt: Date.now(),
    };
    this.db.raw
      .prepare(
        'UPDATE agents SET name = ?, definition = ?, visibility = ?, home_ref = ?, owner_user_id = ?, updated_at = ? WHERE agent_id = ?',
      )
      .run(
        updated.name,
        updated.definition,
        updated.visibility,
        updated.homeRef,
        updated.ownerUserId,
        updated.updatedAt,
        updated.agentId,
      );
    this.recordAudit({
      action: isTransfer ? 'agent_owner_transferred' : 'agent_updated',
      actorUserId: input.viewerUserId,
      tenantId: record.tenantId,
      targetType: 'agent',
      targetId: record.agentId,
      // 评审 m1：混改（转移+内容）只落一条记录——detail 携带全部变更面；
      // definition/homeRef 变更（最有安全含义的改写）显式留痕，不再空 detail
      detail: {
        ...(isTransfer ? { ownerFrom: record.ownerUserId, ownerTo: ownerUserId } : {}),
        ...(patch.visibility !== undefined ? { visibility: patch.visibility } : {}),
        ...(patch.name !== undefined ? { name: patch.name } : {}),
        ...(patch.definition !== undefined ? { definitionChanged: true } : {}),
        ...(patch.homeRef !== undefined ? { homeRefSet: patch.homeRef !== null } : {}),
      },
    });
    return updated;
  }

  /**
   * 删除 agent（写权限：owner 或平台 admin）。级联清 bindings（MIN-12）与
   * mounts（T3b 遗留①）——家当不回收（MIN-8 拍板 fork 3a：undo/取证优先，
   * 显式 purge 参数才回收，见路由面）。挂载的执法行由路由层先撤（物化纪律）。
   *
   * @param input - agentId + viewerUserId
   * @returns 是否删除了记录
   */
  deleteAgent(input: { agentId: AgentId; viewerUserId: UserId }): boolean {
    const record = this.requireAgent(input.agentId);
    this.requireManageAuth(record, input.viewerUserId);
    // 事务包裹（评审 m4）：三级联删中途抛错不留「已删行 + 未落审计」的半状态
    this.db.raw.exec('BEGIN');
    let res: { changes?: number | bigint };
    try {
      // 幽灵绑定防线（评审 MIN-12）：agent 消失后 bindings 行若留存，命中者会永久走
      // 「绑定指向不可跑 agent」的弃收路径——删除时一并清掉，不留配置漂移
      this.db.raw.prepare('DELETE FROM bindings WHERE agent_id = ?').run(record.agentId);
      // mounts 级联（T3b 遗留①）：agent 挂载 + 反物化锚为本 agent 的 session 挂载
      this.db.raw
        .prepare('DELETE FROM mounts WHERE (consumer_type = ? AND consumer_id = ?) OR agent_ref = ?')
        .run('agent', record.agentId, record.agentId);
      res = this.db.raw.prepare('DELETE FROM agents WHERE agent_id = ?').run(record.agentId);
      this.db.raw.exec('COMMIT');
    } catch (err) {
      this.db.raw.exec('ROLLBACK');
      throw err;
    }
    this.recordAudit({
      action: 'agent_deleted',
      actorUserId: input.viewerUserId,
      tenantId: record.tenantId,
      targetType: 'agent',
      targetId: record.agentId,
    });
    return Number(res.changes ?? 0) > 0;
  }

  /**
   * 创建渠道绑定（路由真相源）。agent 须属于同租户（挂载/绑定不出租户）。
   * 写闸（fork 2b，MIN-5 收紧）：目标 agent 的 owner / 本租户 admin / 平台 admin。
   *
   * @param input - 租户/平台/身份/agent/会话策略/操作者/可选 owner（缺省=创建者）
   */
  createBinding(input: CreateBindingInput): Binding {
    const platform = requireNonEmpty(input.platform, 'platform');
    const identity = requireNonEmpty(input.identity, 'identity');
    const sessionPolicy = input.sessionPolicy ?? 'per-user';
    if (!SESSION_POLICIES.includes(sessionPolicy)) {
      throw new Error(`registry_invalid_session_policy: ${sessionPolicy}`);
    }
    const agent = this.requireAgent(input.agentId);
    if (agent.tenantId !== input.tenantId) {
      throw new Error('registry_cross_tenant_binding: binding must stay within one tenant');
    }
    // 写闸先于冲突预检（评审 m9）：无管理权者不得借 409 文案探测「该身份已绑定到谁」。
    // 已知残留（复审 NIT-2）：requireAgent/跨租户判定仍在鉴权前，404/400 差异可区分
    // agentId 存在性——读 agent 才能判 owner 是固有顺序，且 agentId 为 UUID，接受
    this.requireBindingManageAuth(agent, input.viewerUserId);
    // UNIQUE(tenant_id, platform, identity) 撞约束前先出干净错误（裸 SQLite 错不可读；
    // 换目标走 updateBinding，不走删了重建）
    const existing = this.resolveBinding({ tenantId: input.tenantId, platform, identity });
    if (existing) {
      throw new Error(`registry_binding_exists: ${platform}:${identity} already bound to ${existing.agentId}`);
    }
    // 渠道 run 主体（拍板「谁的 bot 谁负责」）：默认=创建者；显式指定他人=租户级管理动作。
    // 缺省与显式走同一 owner 归属断言（MINOR-7）：平台 admin 跨租户创建时缺省 owner 会跨租户，
    // fail-loud 要求显式指定本租户 owner，不静默落无主
    let ownerUserId: UserId = input.viewerUserId;
    if (input.ownerUserId !== undefined) {
      this.assertTenantAdmin(input.viewerUserId, input.tenantId);
      ownerUserId = input.ownerUserId;
    }
    this.assertBindingOwnerInTenant(ownerUserId, input.tenantId);
    const binding: Binding = {
      bindingId: randomUUID() as BindingId,
      tenantId: input.tenantId,
      platform,
      identity,
      agentId: input.agentId,
      ownerUserId,
      sessionPolicy,
      createdAt: Date.now(),
    };
    try {
      this.db.raw
        .prepare(
          'INSERT INTO bindings (binding_id, tenant_id, platform, identity, agent_id, owner_user_id, session_policy, created_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?)',
        )
        .run(
          binding.bindingId,
          binding.tenantId,
          binding.platform,
          binding.identity,
          binding.agentId,
          binding.ownerUserId,
          binding.sessionPolicy,
          binding.createdAt,
        );
    } catch (err) {
      // 预检（registry_binding_exists）是 TOCTOU：并发下仍会撞 UNIQUE(tenant_id,platform,identity)——
      // 在此转成同一分类的干净错误，HTTP 面状态码不依赖 SQLite 文本（评审 MIN-7）
      if (err instanceof Error && err.message.includes('UNIQUE constraint failed')) {
        throw new Error(`registry_binding_exists: ${binding.platform}:${binding.identity} is already bound (concurrent create)`);
      }
      throw err;
    }
    this.recordAudit({
      action: 'binding_created',
      actorUserId: input.viewerUserId,
      tenantId: input.tenantId,
      targetType: 'binding',
      targetId: binding.bindingId,
      detail: { platform, identity, agentId: input.agentId, ownerUserId, sessionPolicy },
    });
    return binding;
  }

  /**
   * 解析渠道绑定（§2.3 ② 绑定解析）。
   *
   * @param input - 租户/平台/身份
   */
  resolveBinding(input: { tenantId: TenantId; platform: string; identity: string }): Binding | null {
    const row = this.db.raw
      .prepare('SELECT * FROM bindings WHERE tenant_id = ? AND platform = ? AND identity = ?')
      .get(input.tenantId, input.platform, input.identity) as Record<string, unknown> | undefined;
    return row ? rowToBinding(row) : null;
  }

  /**
   * 创建挂载（租户内 consumer→source）。source 须为 platform 公共或同租户私有。
   *
   * @param input - 租户/消费方/资产
   */
  createMount(input: CreateMountInput): Mount {
    const source = this.requireSource(input.sourceId as KnowledgeSourceId);
    const sameTenant = source.scope === 'tenant' && source.tenantId === input.tenantId;
    const isPlatform = source.scope === 'platform';
    if (!sameTenant && !isPlatform) {
      // 挂载不出租户：跨租户共享唯一合法形态=platform 公共库（§6）
      throw new Error('registry_cross_tenant_mount: only platform sources may cross tenants');
    }
    const mount: Mount = {
      mountId: randomUUID() as MountId,
      tenantId: input.tenantId,
      consumerType: input.consumerType,
      consumerId: requireNonEmpty(input.consumerId, 'consumer id'),
      sourceType: input.sourceType,
      sourceId: input.sourceId,
      agentRef: input.consumerType === 'session' ? requireNonEmpty(input.agentRef ?? '', 'agent ref') : (input.agentRef ?? null),
      createdAt: Date.now(),
    };
    this.db.raw
      .prepare(
        'INSERT INTO mounts (mount_id, tenant_id, consumer_type, consumer_id, source_type, source_id, agent_ref, created_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?)',
      )
      .run(
        mount.mountId,
        mount.tenantId,
        mount.consumerType,
        mount.consumerId,
        mount.sourceType,
        mount.sourceId,
        mount.agentRef,
        mount.createdAt,
      );
    this.recordAudit({
      action: 'mount_created',
      // M3（评审 M5）：路由面已知操作者则传入；缺省 null = 真无主（不编造）
      actorUserId: input.actorUserId ?? null,
      tenantId: input.tenantId,
      targetType: 'mount',
      targetId: mount.mountId,
      detail: { consumerType: mount.consumerType, consumerId: mount.consumerId, sourceId: mount.sourceId },
    });
    return mount;
  }

  /**
   * 可见知识源集合（§6 检索上下文）：挂载库 ∪ 本租户公共 ∪ platform 公共。
   *
   * @param input - 租户 + 消费方
   */
  listVisibleSources(input: {
    tenantId: TenantId;
    consumerType: MountConsumerType;
    consumerId: string;
  }): KnowledgeSource[] {
    const rows = this.db.raw
      .prepare(
        `SELECT DISTINCT ks.* FROM knowledge_sources ks
         WHERE ks.scope = 'platform'
            OR ks.tenant_id = ?
            OR ks.source_id IN (
              SELECT m.source_id FROM mounts m
              WHERE m.tenant_id = ? AND m.consumer_type = ? AND m.consumer_id = ?
            )`,
      )
      .all(input.tenantId, input.tenantId, input.consumerType, input.consumerId) as Record<
      string,
      unknown
    >[];
    return rows.map(rowToSource);
  }

  /**
   * 创建知识源（platform 公共 / tenant 私有）。
   *
   * @param input - scope/tenantId/name
   */
  createKnowledgeSource(input: CreateKnowledgeSourceInput): KnowledgeSource {
    const name = requireNonEmpty(input.name, 'source name');
    if (input.scope === 'tenant') {
      if (!input.tenantId) throw new Error('registry_source_tenant_required: tenant scope needs tenantId');
      if (RESERVED_TENANT_IDS.has(input.tenantId)) {
        throw new Error(`registry_reserved_tenant: "${input.tenantId}" is reserved (platform domain sentinel)`);
      }
      this.requireTenant(input.tenantId);
    }
    const source: KnowledgeSource = {
      sourceId: (input.sourceId ?? randomUUID()) as KnowledgeSourceId,
      scope: input.scope,
      tenantId: input.scope === 'tenant' ? (input.tenantId as TenantId) : null,
      name,
      createdAt: Date.now(),
    };
    this.db.raw
      .prepare('INSERT INTO knowledge_sources (source_id, scope, tenant_id, name, created_at) VALUES (?, ?, ?, ?, ?)')
      .run(source.sourceId, source.scope, source.tenantId, source.name, source.createdAt);
    this.recordAudit({
      action: 'knowledge_source_created',
      // M3（评审 M5）：路由面已知操作者则传入；缺省 null = 真无主（不编造）
      actorUserId: input.actorUserId ?? null,
      // n5：platform 源落保留哨兵域（非真实租户）——按租户取证聚合时归 platform 切面
      tenantId: source.tenantId ?? 'platform',
      targetType: 'knowledge_source',
      targetId: source.sourceId,
      detail: { scope: source.scope, name },
    });
    return source;
  }

  /**
   * 删除知识源定义（连带删除其挂载）。platform 库仅平台 admin；tenant 库限本租户。
   *
   * @param input - sourceId + 调用方租户/admin
   * @returns 是否删除了记录
   */
  deleteKnowledgeSource(input: {
    sourceId: string;
    viewerTenantId: TenantId;
    isPlatformAdmin: boolean;
    /** M3（评审 M5）：已知操作者（路由面传入）；缺省 null = 真无主（不编造） */
    actorUserId?: UserId;
  }): boolean {
    const source = this.assertKnowledgeSourceAccess(input);
    // 事务包裹（评审 m4）：连带删 mounts 中途抛错不留半状态
    this.db.raw.exec('BEGIN');
    let res: { changes?: number | bigint };
    try {
      this.db.raw.prepare('DELETE FROM mounts WHERE source_id = ?').run(source.sourceId);
      res = this.db.raw.prepare('DELETE FROM knowledge_sources WHERE source_id = ?').run(source.sourceId);
      this.db.raw.exec('COMMIT');
    } catch (err) {
      this.db.raw.exec('ROLLBACK');
      throw err;
    }
    this.recordAudit({
      action: 'knowledge_source_deleted',
      actorUserId: input.actorUserId ?? null,
      tenantId: source.tenantId ?? 'platform',
      targetType: 'knowledge_source',
      targetId: source.sourceId,
    });
    return Number(res.changes ?? 0) > 0;
  }

  /**
   * 列挂载（按消费方或资产过滤；租户收口——platform 库挂载可见，他租户挂载不出界）。
   *
   * @param input - 租户 + 过滤条件
   */
  listMounts(input: {
    tenantId: TenantId;
    consumerType?: MountConsumerType;
    consumerId?: string;
    sourceId?: string;
  }): Mount[] {
    const clauses: string[] = ['m.tenant_id = ?'];
    const params: string[] = [input.tenantId];
    if (input.consumerType) {
      clauses.push('m.consumer_type = ?');
      params.push(input.consumerType);
    }
    if (input.consumerId) {
      clauses.push('m.consumer_id = ?');
      params.push(input.consumerId);
    }
    if (input.sourceId) {
      clauses.push('m.source_id = ?');
      params.push(input.sourceId);
    }
    const rows = this.db.raw
      .prepare(`SELECT * FROM mounts m WHERE ${clauses.join(' AND ')} ORDER BY m.created_at`)
      .all(...params) as Record<string, unknown>[];
    return rows.map(rowToMount);
  }

  /**
   * 查询挂载（管理面）。
   *
   * @param mountId - 挂载 id
   */
  getMount(mountId: MountId): Mount | null {
    const row = this.db.raw
      .prepare('SELECT * FROM mounts WHERE mount_id = ?')
      .get(mountId) as Record<string, unknown> | undefined;
    return row ? rowToMount(row) : null;
  }

  /**
   * 删除挂载（租户收口：本租户挂载才可删）。
   *
   * @param input - mountId + 调用方租户
   * @returns 是否删除了记录
   */
  deleteMount(input: { mountId: MountId; tenantId: TenantId; actorUserId?: UserId }): boolean {
    const row = this.db.raw
      .prepare('SELECT tenant_id FROM mounts WHERE mount_id = ?')
      .get(input.mountId) as { tenant_id?: string } | undefined;
    if (!row) return false;
    if (row.tenant_id !== input.tenantId) {
      throw new Error('registry_cross_tenant: mount belongs to another tenant');
    }
    const res = this.db.raw.prepare('DELETE FROM mounts WHERE mount_id = ?').run(input.mountId);
    this.recordAudit({
      action: 'mount_deleted',
      actorUserId: input.actorUserId ?? null,
      tenantId: input.tenantId,
      targetType: 'mount',
      targetId: input.mountId,
    });
    return Number(res.changes ?? 0) > 0;
  }

  /**
   * 签发会话 token（MVP 鉴权：token 会话；企业 SSO 属 P3）。
   *
   * @param userId - 用户 id
   * @param ttlMs - 可选有效期（毫秒）；缺省不过期（兼容存量语义）
   * @returns 不透明 token（存储于 registry.db auth_tokens）
   */
  issueToken(userId: UserId, ttlMs?: number): AuthToken {
    const user = this.getUser(userId);
    if (!user) throw new Error(`registry_user_not_found: ${userId}`);
    // E4 三闸纵深：disabled 账号不签发 token（路由外门已拒，此处兜竞态/非路由调用面）
    if (user.status === 'disabled') throw new Error(`registry_user_disabled: ${userId}`);
    const token = randomUUID() as AuthToken;
    const now = Date.now();
    this.db.raw
      .prepare('INSERT INTO auth_tokens (token, user_id, created_at, expires_at) VALUES (?, ?, ?, ?)')
      .run(token, userId, now, ttlMs ? now + ttlMs : null);
    return token;
  }

  /**
   * 解析会话 token → 用户（过期 token 视为无效并顺手清除）。
   *
   * @param token - Bearer token
   */
  resolveToken(token: string): User | null {
    if (!token.trim()) return null;
    const row = this.db.raw.prepare('SELECT user_id, expires_at FROM auth_tokens WHERE token = ?').get(token) as
      | { user_id: string; expires_at: number | null }
      | undefined;
    if (!row) return null;
    if (row.expires_at != null && row.expires_at < Date.now()) {
      this.revokeToken(token); // 过期条目不留账面（防无限堆积）
      return null;
    }
    const user = this.getUser(row.user_id as UserId);
    // E4 三闸纵深：disabled 账号的 token 不解析且顺手清除（同过期清理先例）——闸②（setUserStatus
    // →disabled）会全撤 auth_tokens，此处兜并发/竞态漏网行；顺手删是防 re-enable 后漏网 token 复活。
    if (user && user.status === 'disabled') {
      this.revokeToken(token);
      return null;
    }
    return user;
  }

  /**
   * 撤销会话 token。
   *
   * @param token - Bearer token
   * @returns 是否撤销了记录
   */
  revokeToken(token: string): boolean {
    return this.db.raw.prepare('DELETE FROM auth_tokens WHERE token = ?').run(token).changes > 0;
  }

  /**
   * 设置/更新用户密码（scrypt + 随机盐；节点内置，不引第三方依赖）。
   *
   * 异步 scrypt 走线程池，不阻塞事件循环（评审 M5）。
   *
   * @param userId - 用户 id
   * @param password - 明文密码（两遍确认等 UX 由调用方负责）
   * @throws registry_user_not_found 用户不存在
   */
  async setUserPassword(userId: UserId, password: string): Promise<void> {
    if (!this.getUser(userId)) throw new Error(`registry_user_not_found: ${userId}`);
    if (!password) throw new Error('registry_password_required');
    const salt = randomBytes(16).toString('hex');
    const hash = (await scryptAsync(password, salt, 32)).toString('hex');
    this.db.raw
      .prepare('UPDATE users SET password_hash = ?, password_salt = ? WHERE user_id = ?')
      .run(hash, salt, userId);
  }

  /**
   * 管理面重置他人密码（M1 修复评审 MAJOR-1）：闸同 setUserRole/removeUser——
   * 租户 admin / 平台 admin，且**目标为平台 admin 时操作者必须平台 admin**
   * （否则租户 admin 可重置本租户平台 admin 的密码 → 登录拿平台面权限）。
   * 重置后撤销目标全部会话 token（评审 m6：账号疑似泄漏的典型动作，旧会话不得续命）。
   *
   * @param input - 目标用户 + 新密码 + 操作者
   * @throws registry_forbidden / registry_user_not_found
   */
  async resetUserPassword(input: {
    userId: UserId;
    password: string;
    viewerUserId: UserId;
  }): Promise<void> {
    const target = this.requireUser(input.userId);
    this.assertTenantAdmin(input.viewerUserId, target.tenantId);
    const viewer = this.requireUser(input.viewerUserId);
    if (target.isPlatformAdmin && !viewer.isPlatformAdmin) {
      throw new Error('registry_forbidden: platform admins are managed by a platform admin');
    }
    // 密码策略与 onboarding 同源（复审 MINOR-3）：管理面设密不留强度绕过口
    const bad = checkAdminPassword(input.password);
    if (bad === 'too_short') throw new Error('registry_invalid_password: too short');
    if (bad) throw new Error('registry_password_required');
    await this.setUserPassword(input.userId, input.password);
    // 撤销目标全部 HTTP 会话 token（评审 m6：账号疑似泄漏的典型动作）。
    // 注意边界：已建立的 WS 连接持有缓存 identity，不受此撤销影响（复审 MINOR-2）——
    // 会话踢除随 WS 管理面补，此处只承诺 token 面
    const tokensRevoked = Number(
      this.db.raw.prepare('DELETE FROM auth_tokens WHERE user_id = ?').run(input.userId).changes ?? 0,
    );
    this.recordAudit({
      action: 'user_password_reset',
      actorUserId: input.viewerUserId,
      tenantId: target.tenantId,
      targetType: 'user',
      targetId: input.userId,
      // n4：如实记撤销数量（无 token 可撤时恒真会误导取证）
      detail: { tokensRevoked },
    });
  }

  /**
   * 用户自改密码（账户自助面）：验旧密码 → 强度校验（与 onboarding/管理面同源
   * checkAdminPassword）→ 设新 → 撤销**其他**会话 token（keepToken 保留——改完不
   * 掉自己的线；他处会话按泄漏嫌疑全踢）。旧密码错与「用户不存在」同形状
   * registry_invalid_credentials（防枚举，与登录 401 语义一致）。
   *
   * @param input - userId + 当前密码 + 新密码 + keepToken（保留的当前会话 token）
   * @returns 撤销的其他会话 token 数
   * @throws registry_invalid_credentials / registry_invalid_password / registry_password_required
   */
  async changeOwnPassword(input: {
    userId: UserId;
    currentPassword: string;
    newPassword: string;
    /** 保留的当前会话 token 票面值（string 同 revokeToken 接口；缺省撤全部） */
    keepToken?: string;
  }): Promise<{ tokensRevoked: number }> {
    const user = this.getUser(input.userId);
    const ok = await this.verifyUserPassword(user ? input.userId : undefined, input.currentPassword);
    if (!user || !ok) throw new Error('registry_invalid_credentials');
    if (user.status === 'disabled') throw new Error('registry_invalid_credentials');
    const bad = checkAdminPassword(input.newPassword);
    if (bad === 'too_short') throw new Error('registry_invalid_password: too short');
    if (bad) throw new Error('registry_password_required');
    await this.setUserPassword(input.userId, input.newPassword);
    // 撤其他保留当前：疑似泄漏的他处会话一律踢除，本次会话不受影响
    const tokensRevoked = Number(
      this.db.raw
        .prepare('DELETE FROM auth_tokens WHERE user_id = ? AND token != ?')
        .run(input.userId, input.keepToken ?? '')
        .changes ?? 0,
    );
    this.recordAudit({
      action: 'user_password_changed',
      actorUserId: input.userId,
      tenantId: user.tenantId,
      targetType: 'user',
      targetId: input.userId,
      // n4 同款：如实记撤销数量（无他处会话时恒真会误导取证）
      detail: { tokensRevoked },
    });
    return { tokensRevoked };
  }

  /**
   * 用户是否已设密码（路由层据此决定是否强制验密）。
   *
   * @param userId - 用户 id
   */
  hasPassword(userId: UserId): boolean {
    const row = this.db.raw
      .prepare('SELECT password_hash FROM users WHERE user_id = ?')
      .get(userId) as { password_hash: string | null } | undefined;
    return Boolean(row?.password_hash);
  }

  /**
   * 密码登录校验（product-onboarding.md §6：身份 = (tenant, name) 二元组 + 密码）。
   *
   * tenant 显式给定时按二元组定位（多租户撞名消歧）；缺省按用户名唯一定位
   * （registerUser 一用户一租户的形态）。返回 null 的一切路径**等耗时**（评审 M3：
   * 未知用户/无密码用户也跑一次等价 KDF，抹平时序侧信道）；比较用 timingSafeEqual。
   * 无密码用户返回 null——免密语义只属于 loopback 名登录兼容路径。
   *
   * @param input - 用户名 + 明文密码（可选组织/租户名）
   * @returns 校验通过的用户；失败 null
   */
  async authenticate(input: { tenant?: string; name: string; password: string }): Promise<User | null> {
    const row = input.tenant
      ? (this.db.raw
          .prepare(
            `SELECT u.user_id AS user_id FROM users u JOIN tenants t ON t.tenant_id = u.tenant_id
             WHERE t.name = ? AND u.name = ?`,
          )
          .get(input.tenant, input.name) as { user_id: string } | undefined)
      : (this.db.raw.prepare('SELECT user_id FROM users WHERE name = ?').get(input.name) as
          | { user_id: string }
          | undefined);
    const ok = await this.verifyUserPassword(row?.user_id as UserId | undefined, input.password);
    if (!ok) return null;
    // E4 三闸①（登录拒）：disabled 账号不签发会话。返回 null 与口令错同形状——
    // 路由统一 401 invalid_credentials，防枚举不区分「disabled」与「口令错」。
    const user = this.getUser(row!.user_id as UserId);
    return user && user.status !== 'disabled' ? user : null;
  }

  /**
   * 验密单源（authenticate 与 changeOwnPassword 共用，勿再写第二份比对）：
   * scrypt + timingSafeEqual；用户不存在/无密码走等耗时 dummy KDF（防微秒差异枚举）。
   *
   * @param userId - 用户 id（undefined = 用户不存在路径，仍跑等耗时比对）
   * @param password - 明文密码
   * @returns 是否匹配
   */
  private async verifyUserPassword(userId: UserId | undefined, password: string): Promise<boolean> {
    const cred = userId
      ? (this.db.raw
          .prepare('SELECT password_hash, password_salt FROM users WHERE user_id = ?')
          .get(userId) as { password_hash: string | null; password_salt: string | null } | undefined)
      : undefined;
    if (!cred?.password_hash || !cred.password_salt) {
      // 等耗时路径：对固定 dummy 盐跑同参 KDF（几十 ms），未知用户不再微秒返回
      await scryptAsync(password, DUMMY_SALT, 32);
      return false;
    }
    const hash = await scryptAsync(password, cred.password_salt, 32);
    const expected = Buffer.from(cred.password_hash, 'hex');
    return hash.length === expected.length && timingSafeEqual(hash, expected);
  }

  /**
   * 在既有租户内创建用户（②③部署模式的成员面；registerUser「一用户一租户」之外的补充入口）。
   *
   * 插入 + 设密同事务（m7 对称 registerUser）：设密失败不留「无密码半用户」。
   * 角色缺省 member（fork 1b）：加人不自动授管理权，admin 任命显式走 setUserRole。
   * 不变量（评审 M2）：平台 admin 必为所在租户 admin——isPlatformAdmin=true 时
   * role 缺省升 admin，显式传 member 属矛盾输入 fail-loud。
   *
   * @param input - tenantId + name + 可选 password / isPlatformAdmin / role
   * @returns 新建用户
   * @throws registry_tenant_not_found / registry_invalid_role / registry_password 相关
   */
  async createUserInTenant(input: {
    tenantId: TenantId;
    name: string;
    password?: string;
    isPlatformAdmin?: boolean;
    role?: UserRole;
    /** M3（评审 M5）：已知操作者（路由面传入）；缺省 null = 真无主（不编造） */
    actorUserId?: UserId;
  }): Promise<User> {
    const name = requireNonEmpty(input.name, 'user name');
    const role = input.role ?? (input.isPlatformAdmin ? 'admin' : 'member');
    if (role !== 'admin' && role !== 'member') {
      throw new Error(`registry_invalid_role: ${role}`);
    }
    if (input.isPlatformAdmin && role !== 'admin') {
      throw new Error('registry_invalid_role: platform admin must be a tenant admin');
    }
    if (!this.hasTenant(input.tenantId)) throw new Error(`registry_tenant_not_found: ${input.tenantId}`);
    // 密码策略与 onboarding/重置同源（复审 MINOR-3）：加人带密码时不留强度绕过口
    if (input.password) {
      const bad = checkAdminPassword(input.password);
      if (bad === 'too_short') throw new Error('registry_invalid_password: too short');
      if (bad) throw new Error('registry_password_required');
    }
    const now = Date.now();
    const userId = randomUUID() as UserId;
    this.db.raw.exec('BEGIN');
    try {
      this.db.raw
        .prepare(
          'INSERT INTO users (user_id, tenant_id, name, is_platform_admin, role, created_at) VALUES (?, ?, ?, ?, ?, ?)',
        )
        .run(userId, input.tenantId, name, input.isPlatformAdmin ? 1 : 0, role, now);
      if (input.password) await this.setUserPassword(userId, input.password);
      this.db.raw.exec('COMMIT');
    } catch (err) {
      this.db.raw.exec('ROLLBACK');
      throw err;
    }
    this.recordAudit({
      action: 'user_created',
      // M3（评审 M5）：路由面已知操作者则传入；缺省 null = 真无主（不编造）
      actorUserId: input.actorUserId ?? null,
      tenantId: input.tenantId,
      targetType: 'user',
      targetId: userId,
      detail: { name, role },
    });
    return {
      userId,
      tenantId: input.tenantId,
      name,
      isPlatformAdmin: Boolean(input.isPlatformAdmin),
      role,
      status: 'active',
      createdAt: now,
    };
  }

  /**
   * 按 (tenantId, name) 取用户（部署模式播种的精确查找，M10；不做全局名碰撞误配）。
   *
   * @param tenantId - 租户 id
   * @param name - 用户名
   */
  getUserInTenant(tenantId: TenantId, name: string): User | null {
    const row = this.db.raw
      .prepare('SELECT user_id FROM users WHERE tenant_id = ? AND name = ?')
      .get(tenantId, name) as { user_id: string } | undefined;
    return row ? this.getUser(row.user_id as UserId) : null;
  }

  /**
   * 列租户成员（M1 管理面）。同租户成员可见（租户内是引用）；平台 admin 任意租户。
   *
   * @param input - 目标租户 + 操作者
   * @throws registry_cross_tenant 非本租户成员且非平台 admin
   */
  listUsersInTenant(input: { tenantId: TenantId; viewerUserId: UserId }): User[] {
    const viewer = this.requireUser(input.viewerUserId);
    if (!viewer.isPlatformAdmin && viewer.tenantId !== input.tenantId) {
      throw new Error('registry_cross_tenant: member list is tenant-internal');
    }
    const rows = this.db.raw
      .prepare('SELECT * FROM users WHERE tenant_id = ? ORDER BY created_at')
      .all(input.tenantId) as Record<string, unknown>[];
    return rows.map(rowToUser);
  }

  /**
   * 任命/降级成员角色（fork 1b 两级）。闸：平台 admin / 本租户 admin。
   * 护栏：非平台 admin 操作者不得动平台 admin；租户最后一个 admin 不可降级（防锁死）。
   *
   * @param input - 目标用户 + 新角色 + 操作者
   * @returns 更新后的用户
   * @throws registry_forbidden / registry_invalid_role / registry_last_admin
   */
  setUserRole(input: { userId: UserId; role: UserRole; viewerUserId: UserId }): User {
    const target = this.requireUser(input.userId);
    if (input.role !== 'admin' && input.role !== 'member') {
      throw new Error(`registry_invalid_role: ${input.role}`);
    }
    // 不变量（复审 MINOR-1，与 createUserInTenant 同口径）：平台 admin 必为租户 admin——
    // 降级平台 admin 会产出 role/is_platform_admin 非法组合
    if (target.isPlatformAdmin && input.role === 'member') {
      throw new Error('registry_invalid_role: platform admin must remain a tenant admin');
    }
    this.assertTenantAdmin(input.viewerUserId, target.tenantId);
    const viewer = this.requireUser(input.viewerUserId);
    if (target.isPlatformAdmin && !viewer.isPlatformAdmin) {
      throw new Error('registry_forbidden: platform admins are managed by a platform admin');
    }
    if (
      target.role === 'admin' &&
      target.status === 'active' &&
      input.role === 'member' &&
      this.countActiveAdminsInTenant(target.tenantId) <= 1
    ) {
      throw new Error('registry_last_admin: tenant must keep at least one active admin');
    }
    this.db.raw.prepare('UPDATE users SET role = ? WHERE user_id = ?').run(input.role, input.userId);
    this.recordAudit({
      action: 'user_role_set',
      actorUserId: input.viewerUserId,
      tenantId: target.tenantId,
      targetType: 'user',
      targetId: input.userId,
      detail: { roleFrom: target.role, roleTo: input.role },
    });
    return { ...target, role: input.role };
  }

  /**
   * 启用/停用成员（E4 账号生命周期，arch/enterprise-platform.md §5）。
   *
   * 闸同 setUserRole（平台 admin / 本租户 admin，平台 admin 只能平台 admin 管）。
   * disabled 触发三闸之二：全撤 `auth_tokens`（登录拒=authenticate、准入拒=run-admission
   * 另两闸分别把关）。护栏：不能停用最后一个**活跃** admin（同 removeUser 口径——停用后
   * 无人能再登录启用，管理面锁死）。
   *
   * @param input - 目标用户 + 新状态 + 操作者
   * @returns 更新后的用户
   * @throws registry_forbidden / registry_invalid_status / registry_last_admin
   */
  setUserStatus(input: { userId: UserId; status: UserStatus; viewerUserId: UserId }): User {
    const target = this.requireUser(input.userId);
    if (input.status !== 'active' && input.status !== 'disabled') {
      throw new Error(`registry_invalid_status: ${input.status}`);
    }
    this.assertTenantAdmin(input.viewerUserId, target.tenantId);
    const viewer = this.requireUser(input.viewerUserId);
    if (target.isPlatformAdmin && !viewer.isPlatformAdmin) {
      throw new Error('registry_forbidden: platform admins are managed by a platform admin');
    }
    // 停用守护（active→disabled 才需护）：停用最后一个活跃 admin 会锁死管理面（无人可再启用）
    if (input.status === 'disabled' && target.status === 'active') {
      if (target.role === 'admin' && this.countActiveAdminsInTenant(target.tenantId) <= 1) {
        throw new Error('registry_last_admin: tenant must keep at least one active admin');
      }
      if (target.isPlatformAdmin && this.countActivePlatformAdmins() <= 1) {
        throw new Error('registry_last_admin: platform must keep at least one active platform admin');
      }
    }
    let tokensRevoked = 0;
    this.db.raw.exec('BEGIN');
    try {
      this.db.raw.prepare('UPDATE users SET status = ? WHERE user_id = ?').run(input.status, input.userId);
      // E4 三闸之二：disabled 全撤会话 token（enable 不涉 token；停用即刻锁出存量会话）
      if (input.status === 'disabled') {
        tokensRevoked = Number(
          this.db.raw.prepare('DELETE FROM auth_tokens WHERE user_id = ?').run(input.userId).changes ?? 0,
        );
      }
      this.db.raw.exec('COMMIT');
    } catch (err) {
      this.db.raw.exec('ROLLBACK');
      throw err;
    }
    this.recordAudit({
      action: 'user_status_changed',
      actorUserId: input.viewerUserId,
      tenantId: target.tenantId,
      targetType: 'user',
      targetId: input.userId,
      detail: { statusFrom: target.status, statusTo: input.status, tokensRevoked },
    });
    return { ...target, status: input.status };
  }

  /**
   * 移除成员（M1 管理面）。闸同 setUserRole；护栏：
   * 最后一个 admin 不可移（防锁死）；名下仍有 agent 不可移（先转移/删除——
   * ownerUserId 是管理归属锚，不造无主 agent）；级联撤该用户全部会话 token。
   *
   * @param input - 目标用户 + 操作者
   * @returns 是否删除了记录
   * @throws registry_forbidden / registry_last_admin / registry_user_owns_agents
   */
  removeUser(input: { userId: UserId; viewerUserId: UserId }): boolean {
    const target = this.requireUser(input.userId);
    this.assertTenantAdmin(input.viewerUserId, target.tenantId);
    const viewer = this.requireUser(input.viewerUserId);
    if (target.isPlatformAdmin && !viewer.isPlatformAdmin) {
      throw new Error('registry_forbidden: platform admins are managed by a platform admin');
    }
    if (target.role === 'admin' && target.status === 'active' && this.countActiveAdminsInTenant(target.tenantId) <= 1) {
      throw new Error('registry_last_admin: tenant must keep at least one active admin');
    }
    if (target.isPlatformAdmin && target.status === 'active' && this.countActivePlatformAdmins() <= 1) {
      // 防平台面锁死（评审 m7）：最后一个活跃平台 admin 不可移除
      throw new Error('registry_last_admin: platform must keep at least one active platform admin');
    }
    const owned = this.db.raw
      .prepare('SELECT COUNT(*) AS n FROM agents WHERE owner_user_id = ?')
      .get(input.userId) as { n: number };
    if (owned.n > 0) {
      // fail-loud 而非静默转无主：ownerUserId 悬空会让管理断言（R2）失去归属
      throw new Error(`registry_user_owns_agents: transfer or delete the user's ${owned.n} agent(s) first`);
    }
    // 同口径守护 bindings.owner_user_id（评审 MAJOR-2）：owner 悬空会让渠道 run 主体蒸发、
    // 账号收窄静默退化为只判租户集——先转移/删除绑定再移除用户
    const ownedBindings = this.db.raw
      .prepare('SELECT COUNT(*) AS n FROM bindings WHERE owner_user_id = ?')
      .get(input.userId) as { n: number };
    if (ownedBindings.n > 0) {
      throw new Error(`registry_user_owns_bindings: transfer or delete the user's ${ownedBindings.n} binding(s) first`);
    }
    this.db.raw.exec('BEGIN');
    try {
      this.db.raw.prepare('DELETE FROM auth_tokens WHERE user_id = ?').run(input.userId);
      // m2：权益覆盖行随用户清理（不留孤儿；审计账本留存）
      this.db.raw.prepare('DELETE FROM user_entitlements WHERE user_id = ?').run(input.userId);
      const res = this.db.raw.prepare('DELETE FROM users WHERE user_id = ?').run(input.userId);
      this.db.raw.exec('COMMIT');
      this.recordAudit({
        action: 'user_removed',
        actorUserId: input.viewerUserId,
        tenantId: target.tenantId,
        targetType: 'user',
        targetId: input.userId,
      });
      return Number(res.changes ?? 0) > 0;
    } catch (err) {
      this.db.raw.exec('ROLLBACK');
      throw err;
    }
  }

  /**
   * 幂等确保租户存在（部署模式播种用；registerUser「一用户一租户」之外的主机侧配置面）。
   *
   * @param name - 租户（组织）名
   * @param explicitId - 显式租户 id（personal/②模式用 'default' = core DEFAULT_TENANT_ID 语义，
   *   与 config agent 的 default 域同 ID 空间；缺省自生成 uuid）
   * @returns 租户（已存在则返回既有；同 id 撞异名 fail-loud）
   * @throws registry_tenant_id_conflict 显式 id 已被不同名占用
   */
  ensureTenant(name: string, explicitId?: string): Tenant {
    const tenantName = requireNonEmpty(name, 'tenant name');
    const existing = this.db.raw.prepare('SELECT tenant_id, name, created_at FROM tenants WHERE name = ?').get(tenantName) as
      | { tenant_id: string; name: string; created_at: number }
      | undefined;
    if (existing) {
      return { tenantId: existing.tenant_id as TenantId, name: existing.name, createdAt: existing.created_at };
    }
    if (explicitId) {
      const byId = this.db.raw.prepare('SELECT tenant_id, name, created_at FROM tenants WHERE tenant_id = ?').get(explicitId) as
        | { tenant_id: string; name: string; created_at: number }
        | undefined;
      if (byId) {
        if (byId.name !== tenantName) {
          throw new Error(`registry_tenant_id_conflict: id ${explicitId} 已被租户「${byId.name}」占用`);
        }
        return { tenantId: byId.tenant_id as TenantId, name: byId.name, createdAt: byId.created_at };
      }
    }
    const now = Date.now();
    const tenantId = (explicitId ?? randomUUID()) as TenantId;
    this.db.raw.prepare('INSERT INTO tenants (tenant_id, name, created_at) VALUES (?, ?, ?)').run(tenantId, tenantName, now);
    return { tenantId, name: tenantName, createdAt: now };
  }

  /**
   * 列出租户内绑定（渠道路由真相源）。
   *
   * @param input - 租户
   */
  listBindings(input: { tenantId: TenantId }): Binding[] {
    const rows = this.db.raw
      .prepare('SELECT * FROM bindings WHERE tenant_id = ? ORDER BY created_at')
      .all(input.tenantId) as Record<string, unknown>[];
    return rows.map(rowToBinding);
  }

  /**
   * 查询单条绑定（管理面）。
   *
   * @param bindingId - 绑定 id
   */
  getBinding(bindingId: BindingId): Binding | null {
    const row = this.db.raw.prepare('SELECT * FROM bindings WHERE binding_id = ?').get(bindingId) as
      | Record<string, unknown>
      | undefined;
    return row ? rowToBinding(row) : null;
  }

  /**
   * 更新绑定（换目标 agent / 会话策略）。绑定是租户资产：tenantId 域内可管；
   * 换目标 agent 时重验租户内约束（与 createBinding 同闸）。
   * 写闸（fork 2b）：对绑定当前目标与新目标（若有）均须持有管理权——
   * 防「劫持他人绑定改道」与「把渠道身份指到他人 private agent」双向。
   *
   * @param input - bindingId + 租户域 + 操作者 + 变更补丁
   */
  updateBinding(input: {
    bindingId: BindingId;
    tenantId: TenantId;
    viewerUserId: UserId;
    patch: { agentId?: AgentId; sessionPolicy?: SessionPolicy; ownerUserId?: UserId };
  }): Binding {
    const binding = this.requireBinding(input.bindingId, input.tenantId);
    const patch = input.patch;
    if (patch.sessionPolicy !== undefined && !SESSION_POLICIES.includes(patch.sessionPolicy)) {
      throw new Error(`registry_invalid_session_policy: ${patch.sessionPolicy}`);
    }
    // m8：当前目标 agent 行缺失（悬挂绑定）→ 只许 admin 清理/改道，否则谁也动不了
    const currentAgent = this.getAgent(binding.agentId);
    if (currentAgent) {
      this.requireBindingManageAuth(currentAgent, input.viewerUserId);
    } else {
      this.requireBindingGhostAdmin(binding.tenantId, input.viewerUserId);
    }
    if (patch.agentId !== undefined) {
      const agent = this.requireAgent(patch.agentId);
      if (agent.tenantId !== binding.tenantId) {
        throw new Error('registry_cross_tenant_binding: binding must stay within one tenant');
      }
      if (patch.agentId !== binding.agentId) {
        // 换道目标也要持权：否则 owner 可把自家绑定指到他人 private agent 的会话面
        this.requireBindingManageAuth(agent, input.viewerUserId);
      }
    }
    // owner 变更 = 租户级管理动作（拍板「谁的 bot 谁负责」，租户/平台 admin 可改）
    let nextOwner: UserId | null = binding.ownerUserId;
    if (patch.ownerUserId !== undefined) {
      this.assertTenantAdmin(input.viewerUserId, binding.tenantId);
      this.assertBindingOwnerInTenant(patch.ownerUserId, binding.tenantId);
      nextOwner = patch.ownerUserId;
    }
    const nextAgent = patch.agentId ?? binding.agentId;
    const nextPolicy = patch.sessionPolicy ?? binding.sessionPolicy;
    this.db.raw
      .prepare('UPDATE bindings SET agent_id = ?, session_policy = ?, owner_user_id = ? WHERE binding_id = ?')
      .run(nextAgent, nextPolicy, nextOwner, binding.bindingId);
    this.recordAudit({
      action: 'binding_updated',
      actorUserId: input.viewerUserId,
      tenantId: input.tenantId,
      targetType: 'binding',
      targetId: binding.bindingId,
      detail: {
        ...(patch.agentId ? { agentFrom: binding.agentId, agentTo: nextAgent } : {}),
        ...(patch.sessionPolicy ? { policyFrom: binding.sessionPolicy, policyTo: nextPolicy } : {}),
        ...(patch.ownerUserId !== undefined ? { ownerFrom: binding.ownerUserId, ownerTo: nextOwner } : {}),
      },
    });
    return { ...binding, agentId: nextAgent, sessionPolicy: nextPolicy, ownerUserId: nextOwner };
  }

  /**
   * 删除绑定（租户域内）。行不存在或不属本租户 = false（幂等重试不炸）。
   * 写闸（fork 2b）：目标 agent 的 owner / 本租户 admin / 平台 admin；
   * 悬挂绑定（agent 行缺失，评审 m8）仅 admin 可清理。
   *
   * @param input - bindingId + 租户域 + 操作者
   * @returns 是否删除了记录
   */
  deleteBinding(input: { bindingId: BindingId; tenantId: TenantId; viewerUserId: UserId }): boolean {
    const binding = this.getBinding(input.bindingId);
    if (!binding || binding.tenantId !== input.tenantId) return false;
    const agent = this.getAgent(binding.agentId);
    if (agent) {
      this.requireBindingManageAuth(agent, input.viewerUserId);
    } else {
      this.requireBindingGhostAdmin(binding.tenantId, input.viewerUserId);
    }
    // owner 守护（评审 MAJOR-1）：删了重建同 triple 会把缺省 owner 重置为创建者——
    // 删除「别人主责」的绑定须租户/平台 admin，堵「删了重建绕过 owner 变更闸」
    if (binding.ownerUserId !== null && binding.ownerUserId !== input.viewerUserId) {
      this.assertTenantAdmin(input.viewerUserId, binding.tenantId);
    }
    this.db.raw.prepare('DELETE FROM bindings WHERE binding_id = ?').run(input.bindingId);
    this.recordAudit({
      action: 'binding_deleted',
      actorUserId: input.viewerUserId,
      tenantId: input.tenantId,
      targetType: 'binding',
      targetId: input.bindingId,
      detail: { agentId: binding.agentId, platform: binding.platform, identity: binding.identity },
    });
    return true;
  }

  /** owner 归属断言：owner 须是本租户用户；「不存在 / 他租户」同一错误（NIT-1 不泄漏存在性） */
  private assertBindingOwnerInTenant(ownerUserId: UserId, tenantId: TenantId): void {
    const owner = this.getUser(ownerUserId);
    if (!owner || owner.tenantId !== tenantId) {
      throw new Error('registry_cross_tenant_owner: binding owner must belong to the binding tenant');
    }
  }

  private requireBinding(bindingId: BindingId, tenantId: TenantId): Binding {
    const binding = this.getBinding(bindingId);
    if (!binding || binding.tenantId !== tenantId) {
      throw new Error(`registry_binding_not_found: ${bindingId}`);
    }
    return binding;
  }

  /**
   * 同租户断言（§8 委派/参与边界的执行点）：一组 agent 必须同属一个租户。
   *
   * @param agentIds - 参与 agent 列表
   * @returns 共同租户 id
   */
  assertSameTenant(agentIds: readonly AgentId[]): TenantId {
    if (agentIds.length === 0) throw new Error('registry_empty_agent_set: need at least one agent');
    const first = this.requireAgent(agentIds[0]);
    for (const id of agentIds.slice(1)) {
      const agent = this.requireAgent(id);
      if (agent.tenantId !== first.tenantId) {
        throw new Error('registry_cross_tenant_participation: agents must belong to one tenant');
      }
    }
    return first.tenantId;
  }

  private countUsers(): number {
    const row = this.db.raw.prepare('SELECT COUNT(*) AS n FROM users').get() as { n: number };
    return row.n;
  }

  private requireTenant(tenantId: TenantId): Tenant {
    const row = this.db.raw.prepare('SELECT * FROM tenants WHERE tenant_id = ?').get(tenantId) as
      | Record<string, unknown>
      | undefined;
    if (!row) throw new Error(`registry_tenant_not_found: ${tenantId}`);
    return { tenantId: row.tenant_id as TenantId, name: row.name as string, createdAt: row.created_at as number };
  }

  private requireAgent(agentId: AgentId): AgentRecord {
    const record = this.getAgent(agentId);
    if (!record) throw new Error(`registry_agent_not_found: ${agentId}`);
    return record;
  }

  private requireSource(sourceId: KnowledgeSourceId): KnowledgeSource {
    const row = this.db.raw.prepare('SELECT * FROM knowledge_sources WHERE source_id = ?').get(sourceId) as
      | Record<string, unknown>
      | undefined;
    if (!row) throw new Error(`registry_source_not_found: ${sourceId}`);
    return rowToSource(row);
  }

  private requireManageAuth(record: AgentRecord, viewerUserId: UserId): void {
    const viewer = this.getUser(viewerUserId);
    if (!viewer) throw new Error(`registry_user_not_found: ${viewerUserId}`);
    if (viewer.isPlatformAdmin) return;
    if (viewer.userId !== record.ownerUserId || viewer.tenantId !== record.tenantId) {
      throw new Error('registry_forbidden: only the owner or a platform admin may manage this agent');
    }
  }

  /** 取用户（不存在 fail-loud） */
  private requireUser(userId: UserId): User {
    const user = this.getUser(userId);
    if (!user) throw new Error(`registry_user_not_found: ${userId}`);
    return user;
  }

  /**
   * 租户管理闸（fork 1b）：平台 admin 或目标租户的 admin 角色。
   *
   * @param viewerUserId - 操作者
   * @param tenantId - 目标租户
   * @throws registry_forbidden 非租户 admin 且非平台 admin
   */
  assertTenantAdmin(viewerUserId: UserId, tenantId: TenantId): void {
    const viewer = this.requireUser(viewerUserId);
    if (viewer.isPlatformAdmin) return;
    if (viewer.tenantId !== tenantId || viewer.role !== 'admin') {
      throw new Error('registry_forbidden: tenant admin role required');
    }
  }

  /** 租户内活跃 admin 数（E4：最后活跃 admin 不可移/降/停，防管理面锁死；disabled admin 不计名额） */
  private countActiveAdminsInTenant(tenantId: TenantId): number {
    const row = this.db.raw
      .prepare("SELECT COUNT(*) AS n FROM users WHERE tenant_id = ? AND role = 'admin' AND status = 'active'")
      .get(tenantId) as { n: number };
    return row.n;
  }

  /** 平台活跃 admin 数（E4 停用守护） */
  private countActivePlatformAdmins(): number {
    const row = this.db.raw
      .prepare("SELECT COUNT(*) AS n FROM users WHERE is_platform_admin = 1 AND status = 'active'")
      .get() as { n: number };
    return row.n;
  }

  /**
   * binding 写闸（fork 2b 收紧 MIN-5）：目标 agent 的 owner / 本租户 admin / 平台 admin。
   * 防「把渠道身份指到他人 private agent 的会话面」与「劫持他人绑定改道」。
   *
   * @param agent - 绑定目标 agent
   * @param viewerUserId - 操作者
   * @throws registry_forbidden 不满足管理权
   */
  private requireBindingManageAuth(agent: AgentRecord, viewerUserId: UserId): void {
    const viewer = this.requireUser(viewerUserId);
    if (viewer.isPlatformAdmin) return;
    if (viewer.tenantId !== agent.tenantId) {
      throw new Error('registry_forbidden: binding management stays within one tenant');
    }
    if (viewer.role === 'admin' || viewer.userId === agent.ownerUserId) return;
    throw new Error(
      'registry_forbidden: only the target agent owner, a tenant admin or a platform admin may manage bindings',
    );
  }

  /**
   * 悬挂 binding 清理闸（评审 m8）：绑定指向的 agent 行已不存在时，任何 owner 都
   * 无从谈起——只许平台 admin / 本租户 admin 清理幽灵行，否则谁也删不掉。
   *
   * @param tenantId - binding 所属租户
   * @param viewerUserId - 操作者
   * @throws registry_forbidden 非 admin
   */
  private requireBindingGhostAdmin(tenantId: TenantId, viewerUserId: UserId): void {
    const viewer = this.requireUser(viewerUserId);
    if (viewer.isPlatformAdmin) return;
    if (viewer.tenantId === tenantId && viewer.role === 'admin') return;
    throw new Error('registry_forbidden: dangling bindings are cleaned by a tenant admin');
  }
}

function requireNonEmpty(value: string, label: string): string {
  const trimmed = value.trim();
  if (!trimmed) throw new Error(`registry_invalid_${label.replace(/ /g, '_')}: must be non-empty`);
  return trimmed;
}

function requireJson(value: string): void {
  try {
    JSON.parse(value);
  } catch {
    throw new Error('registry_invalid_definition: must be valid JSON text');
  }
}

function rowToUser(row: Record<string, unknown>): User {
  return {
    userId: row.user_id as UserId,
    tenantId: row.tenant_id as TenantId,
    name: row.name as string,
    isPlatformAdmin: row.is_platform_admin === 1,
    role: row.role === 'admin' ? 'admin' : 'member',
    status: row.status === 'disabled' ? 'disabled' : 'active',
    createdAt: row.created_at as number,
  };
}

function rowToAgent(row: Record<string, unknown>): AgentRecord {
  return {
    agentId: row.agent_id as AgentId,
    tenantId: row.tenant_id as TenantId,
    ownerUserId: row.owner_user_id as UserId,
    visibility: row.visibility as AgentVisibility,
    name: row.name as string,
    definition: row.definition as string,
    homeRef: (row.home_ref as string | null) ?? null,
    createdAt: row.created_at as number,
    updatedAt: row.updated_at as number,
  };
}

function rowToBinding(row: Record<string, unknown>): Binding {
  return {
    bindingId: row.binding_id as BindingId,
    tenantId: row.tenant_id as TenantId,
    platform: row.platform as string,
    identity: row.identity as string,
    agentId: row.agent_id as AgentId,
    ownerUserId: ((row.owner_user_id as string | null | undefined) ?? null) as UserId | null,
    sessionPolicy: row.session_policy as SessionPolicy,
    createdAt: row.created_at as number,
  };
}

function rowToSource(row: Record<string, unknown>): KnowledgeSource {
  return {
    sourceId: row.source_id as KnowledgeSourceId,
    scope: row.scope as KnowledgeSource['scope'],
    tenantId: (row.tenant_id as TenantId | null) ?? null,
    name: row.name as string,
    createdAt: row.created_at as number,
  };
}

function rowToMount(row: Record<string, unknown>): Mount {
  return {
    mountId: row.mount_id as MountId,
    tenantId: row.tenant_id as TenantId,
    consumerType: row.consumer_type as MountConsumerType,
    consumerId: row.consumer_id as string,
    sourceType: row.source_type as MountSourceType,
    sourceId: row.source_id as string,
    agentRef: (row.agent_ref as string | null) ?? null,
    createdAt: row.created_at as number,
  };
}
