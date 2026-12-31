/**
 * Registry types — 租户与定义面实体模型（arch/multi-tenancy.md §3）。
 *
 * 所有权锚 = tenantId（隔离/审计/转移的钥匙）；ownerUserId = 管理归属；
 * visibility 决定租户内可见性。「一用户一租户」是策略默认，不是 schema 约束。
 */

import type { Branded } from '../../knowledge/types.js';

export type TenantId = Branded<string, 'TenantId'>;
export type UserId = Branded<string, 'UserId'>;
export type AgentId = Branded<string, 'AgentId'>;
export type BindingId = Branded<string, 'BindingId'>;
export type MountId = Branded<string, 'MountId'>;
export type KnowledgeSourceId = Branded<string, 'KnowledgeSourceId'>;
export type AuthToken = Branded<string, 'AuthToken'>;

/** agent 在租户内的可见性：private=仅 owner；tenant=租户共享 */
export type AgentVisibility = 'private' | 'tenant';

/** 租户内成员角色（fork 1b 轻量两级，2026-12-25 拍板）：admin=租户管理面 / member=普通成员。
 * 不是 RBAC：角色表/权限矩阵属 P3；这里只显式化「注册者=事实 admin」。 */
export type UserRole = 'admin' | 'member';

/**
 * 账号状态（E4，arch/enterprise-platform.md §5）：active=正常 / disabled=停用。
 * disabled 三闸：登录拒 + `auth_tokens` 全撤 + 新 run 准入拒（存量 run 跑完，不腰斩）。
 */
export type UserStatus = 'active' | 'disabled';

/**
 * offering 类型（E4 扩展位，arch/enterprise-platform.md §7）：model=LLM 目录条目（唯一
 * 现值）；feature=租户级功能 entitlement **预留位（schema only，不实现）**——只留列，
 * 不实现功能开关语义（§7 明确不做功能开关全体系）。
 */
export type OfferingType = 'model' | 'feature';

/** 渠道会话策略：per-user 常驻 / per-chat 群会话 / per-message 单发 */
export type SessionPolicy = 'per-user' | 'per-chat' | 'per-message';

/** 挂载消费方：agent / project / session */
export type MountConsumerType = 'agent' | 'project' | 'session';

/** 挂载资产类型：knowledge 知识库 / project 项目 */
export type MountSourceType = 'knowledge' | 'project';

/** 资产所有权：platform 公共（跨租户共享唯一合法形态）/ tenant 私有 */
export type SourceScope = 'platform' | 'tenant';

export interface Tenant {
  tenantId: TenantId;
  name: string;
  createdAt: number;
}

export interface User {
  userId: UserId;
  tenantId: TenantId;
  name: string;
  /** 平台 admin（Q13：首个注册用户；管理 platform 公共资产） */
  isPlatformAdmin: boolean;
  /** 租户内角色（fork 1b）：admin=租户管理面（成员/绑定/所有权）；member=普通成员 */
  role: UserRole;
  /** 账号状态（E4）：active=正常 / disabled=停用（三闸全拒） */
  status: UserStatus;
  createdAt: number;
}

export interface AgentRecord {
  agentId: AgentId;
  tenantId: TenantId;
  ownerUserId: UserId;
  visibility: AgentVisibility;
  name: string;
  /** 定义权威在此（config/persona/skills 引用）；机器上 agents/<id>/ 是物化态 */
  definition: string;
  homeRef: string | null;
  createdAt: number;
  updatedAt: number;
}

export interface Binding {
  bindingId: BindingId;
  tenantId: TenantId;
  platform: string;
  identity: string;
  agentId: AgentId;
  /** 渠道 run 主体 = bot owner（2026-12-31 拍板「谁的 bot 谁负责」）：
   * 渠道场景账号收窄/准入判定用 owner 账（fork 4a 配额归属同语义）。
   * null = 无主 legacy（存量迁移行）——渠道 run 只判租户集。 */
  ownerUserId: UserId | null;
  sessionPolicy: SessionPolicy;
  createdAt: number;
}

export interface Mount {
  mountId: MountId;
  tenantId: TenantId;
  consumerType: MountConsumerType;
  consumerId: string;
  sourceType: MountSourceType;
  sourceId: KnowledgeSourceId | string;
  /** session 挂载的反物化锚（消费会话所属 agent）；agent/project 挂载为 null */
  agentRef: string | null;
  createdAt: number;
}

export interface KnowledgeSource {
  sourceId: KnowledgeSourceId;
  scope: SourceScope;
  /** platform 库为 null */
  tenantId: TenantId | null;
  name: string;
  createdAt: number;
}

/** 目录条目 id（对外稳定引用；agent definition 的 model 解析命中它） */
export type ModelOfferingId = Branded<string, 'ModelOfferingId'>;

/**
 * 模型目录条目（E1，arch/enterprise-platform.md §2.1）——平台资产（不归任何租户，
 * 与 knowledgeSources scope=platform 同构）。
 *
 * `providerRef`/`modelId` 是**平台面字段**（对接 `models.providers` 的机器/商业面）；
 * 租户/用户可见序列化一律走 `TenantOfferingView`（不变量 6 精神：租户只见
 * offeringId 与能力面，不见供给接线）。
 */
export interface ModelOffering {
  offeringId: ModelOfferingId;
  displayName: string;
  /** 平台面：`models.providers` 的 key（供给接线，不出租户序列化） */
  providerRef: string;
  /** 平台面：provider `models[].id`（请求的 model 字段，不出租户序列化） */
  modelId: string;
  /** 能力回显（可选）：context 窗口 / 推理模型标记 */
  contextWindow: number | null;
  reasoning: boolean | null;
  /** E4 扩展位：model=LLM（现值）/ feature=租户功能 entitlement 预留（schema only，不实现） */
  offeringType: OfferingType;
  enabled: boolean;
  createdAt: number;
  updatedAt: number;
}

/** 租户/用户可见的 offering 视图（E1 不变量 6 测试锚：无 providerRef/modelId） */
export interface TenantOfferingView {
  offeringId: ModelOfferingId;
  displayName: string;
  contextWindow: number | null;
  reasoning: boolean | null;
  enabled: boolean;
}

/** L3 权益主体（run 准入/权益展示的 subject；对齐 principal 语义） */
export interface EntitlementSubject {
  tenantId: TenantId;
  /** 无账号主体（timer/agent/service run）= null：只判租户集，账号集收窄不适用 */
  userId: UserId | null;
}

/**
 * 租户集条目（E2，arch/enterprise-platform.md §2.1 `tenant_entitlements`）——
 * 租户 admin 在平台可见目录内勾选，或平台 admin 指派（fork 2a 两级）。
 * `quotaPolicyId` 为 E3 预留列（E2 不执法）。
 */
export interface TenantEntitlement {
  tenantId: TenantId;
  offeringId: ModelOfferingId;
  enabled: boolean;
  /** E3 配额策略引用（预留；E2 恒 null） */
  quotaPolicyId: string | null;
  createdAt: number;
  updatedAt: number;
}

/**
 * 账号集覆盖条目（E2 `user_entitlements`）——逐级收窄，fail-closed：无行 = 继承
 * 租户集；有行 enabled=false = 对该用户禁用该 offering（收窄）；enabled=true =
 * 显式启用（写入时要求租户集已勾——账号集 ⊆ 租户集，越级写入即拒）。
 */
export interface UserEntitlement {
  userId: UserId;
  /** 从 user 记录派生（写入时不信调用方自报）；冗余供查询 */
  tenantId: TenantId;
  offeringId: ModelOfferingId;
  enabled: boolean;
  /** E3 配额策略覆盖（预留；E2 恒 null） */
  quotaPolicyId: string | null;
  createdAt: number;
  updatedAt: number;
}

/**
 * 主体权益判定（E2，run 准入执法码映射源）：
 * `resolved`→放行 / `not_entitled`→`model_not_entitled` /
 * `disabled`→`offering_disabled` / `not_found`→`model_not_found` / `legacy`→放行。
 */
export type SubjectEntitlementVerdict =
  | { status: 'resolved'; offering: ModelOffering }
  | { status: 'not_entitled'; offering: ModelOffering; reason: 'tenant_set' | 'user_set' }
  | { status: 'disabled'; offering: ModelOffering }
  | { status: 'not_found' }
  | { status: 'legacy' };

// ── E3 配额（arch/enterprise-platform.md §2.1/§3/§6-E3）──

/** 配额策略 id（对外稳定引用） */
export type QuotaPolicyId = Branded<string, 'QuotaPolicyId'>;

/**
 * 配额计量单位（fork 3a：tokens 分项起步；词汇与 budgetPolicy.units 同组，不新造）。
 * cost/wall_clock_ms/tool_effects 保留位——pricing 接好 / 需要时启用，MVP 不执法。
 */
export type QuotaUnit =
  | 'uncached_input_tokens'
  | 'output_tokens'
  | 'llm_calls'
  | 'cost'
  | 'wall_clock_ms'
  | 'tool_effects';

/** 配额上限（unit → 每周期上限；缺省单位 = 不限） */
export type QuotaLimits = Partial<Record<QuotaUnit, number>>;

/** 本周期已用（unit → 累计；与 QuotaLimits 同词汇） */
export type QuotaUsage = Partial<Record<QuotaUnit, number>>;

/** 配额周期：MVP 仅 calendar-month（'YYYY-MM'） */
export type QuotaPeriod = 'calendar-month';

/**
 * 配额策略定义（E3）。**per-subject 周期总额**语义（§1 正交表「这个人/租户这个周期
 * 最多烧多少」+ §3 `quotaState(userId)`）——不是 per-offering。
 *
 * **绑定对账（实施期定，勿读成 §2.1 草图原样）**：§2.1 草图把 `quotaPolicyId` 挂在
 * per-offering 的 `tenant/user_entitlements` 上，但那无法表达「这个人本月总额」（多模型
 * 各自封顶 ≠ 跨模型总额封顶）。故绑定落在 subject 维度：`scope`+`subject_id` 唯一定位
 * 「这个租户/用户的预算」。entitlement 两表的 `quota_policy_id` 预留列**留作将来
 * per-offering 粒度**，本期恒 null（登记边界）。
 *
 * `scope`+`subject_id` UNIQUE：每个 subject 至多一份预算。两级语义（§2.1「租户默认
 * 策略 + 用户覆盖策略」）在 `resolveEffectiveQuota` 里解析：user 预算 ?? tenant 默认预算。
 */
export interface QuotaPolicy {
  quotaPolicyId: QuotaPolicyId;
  name: string;
  period: QuotaPeriod;
  limits: QuotaLimits;
  /** 绑定主体类型：tenant=租户默认预算 / user=用户覆盖预算 */
  scope: 'tenant' | 'user';
  /** 绑定主体 id（tenantId 或 userId）；与 scope 唯一 */
  subjectId: string;
  createdAt: number;
  updatedAt: number;
}

/**
 * 单单位配额状态（人话可读；§3 执法码 `quota_exceeded` 带 unit/used/limit/period）。
 */
export interface QuotaUnitState {
  unit: QuotaUnit;
  used: number;
  limit: number;
  remaining: number;
  /** 该单位是否已用尽（used >= limit） */
  exhausted: boolean;
}

/**
 * 主体本周期配额状态（`quotaState(subject)` 单源输出）。
 * `policyId === null` = 无配额（legacy 直通 / 不限）。
 */
export interface QuotaState {
  periodKey: string;
  policyId: QuotaPolicyId | null;
  /** 逐单位状态（仅配置了上限的单位）；空 = 无上限 */
  units: QuotaUnitState[];
  /** 任一单位已用尽（准入拒 / run 内 wrap-up→stop 的判据） */
  exhausted: boolean;
  /** 触发 exhausted 的单位（人话文案用）；未耗尽 = null */
  exhaustedUnit: QuotaUnit | null;
}
