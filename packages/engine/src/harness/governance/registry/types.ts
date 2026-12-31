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
