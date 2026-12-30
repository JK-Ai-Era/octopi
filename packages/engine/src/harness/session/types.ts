/**
 * Session 类型定义
 *
 * @layer harness — Session 的具体结构和生命周期管理类型。
 * Core 层的 SessionStore 接口是泛型的，不引用此文件。
 */

import type { TenantId } from '@octopi-agent/core/types.js';
import type { Message, Step, SessionMeta, SessionSpawnLink, JobSessionOrigin } from '@octopi-agent/core/types.js';
import type { SessionTask } from './tasks/types.js';
import type { ContextCompactSnapshot } from '../context/types.js';
import type { SessionParticipant } from '../governance/session-acl/types.js';
import type { PrincipalRef } from '../governance/session-acl/types.js';

/** preferred / handoff 切换审计记录（I3/I6） */
export interface SessionSwitchRecord extends PrincipalRef {
  at: number;
  mode: 'preferred' | 'handoff';
  toAgentId: string;
  fromPreferredAgentId?: string;
  fromPrimaryAgentId?: string;
  toPrimaryAgentId?: string;
  reason?: string;
}

/**
 * 委派产生的 Session 父子关联（I2 投影可重建）
 *
 * 形状单一来源在 core（`@octopi-agent/core/types.js`）：`SessionMeta` 投影同源复用。
 * 子 agent 经委派（`arch/delegation.md`）起 Run 时落**独立 Session**，
 * 写入 `SessionData.spawnBy`，使审计链不断（D7）。
 *
 * 刻意不塞 `metadata`：I2 要求 Discourse 权威可重建，
 * 显式字段才好投影 / 检索 / 审计。
 */
export type { SessionSpawnLink };
export type { JobSessionOrigin };

/** Session 生命周期状态（`extracted` 已废除：提炼进度归 memory.steward） */
export type SessionLifecycleStatus = 'active' | 'recent' | 'archived';

/**
 * Session 上的记忆处理状态（**迁移中 / 将删除**）
 *
 * 已不再由 Runner/Archive 写入或依赖；补录/治理见 `memory.steward.*`。
 * 保留类型仅为旧 state.json 可读兼容。
 */
export type MemoryExtractionStatus = 'pending' | 'completed' | 'skipped';

/** Session 生命周期元数据 */
export interface SessionLifecycleMeta {
  lifecycle: SessionLifecycleStatus;
  /**
   * @deprecated 迁移中：Runner/Archive 不再读写；进度归 memory.steward（agent.db）
   */
  memoryExtraction?: MemoryExtractionStatus;
  endedAt?: number;
  archivedAt?: number;
}

/** Session 完整数据 */
export interface SessionData {
  id: string;
  /**
   * 创建/归属 agentId（归因字段与 list 过滤投影；单 agent 时 == primaryAgentId）。
   * **存储主键是 sessionId**，本字段不再决定物理路径。
   */
  agentId: string;
  /**
   * 归属租户（arch/multi-tenancy.md §4）；创建时写入，不可变。
   * 缺省 DEFAULT_TENANT_ID（存量数据与未接身份层的创建路径同）。
   */
  tenantId?: TenantId;
  /**
   * 归属用户（E2 权益主体 / fork 7「配额归 session owner」的存储锚）；创建时写入。
   * 缺省 undefined = 无账号主体（渠道会话的 owner 定义待拍板，权益只判租户集）。
   * 当前无「用户换租户」操作；如未来支持，须同步迁移本列与 user_entitlements。
   */
  ownerUserId?: string;
  /**
   * 主责 Agent（模型 2 · Accountability）。
   *
   * create 时写入创建方 agentId；历史数据缺省时 Runner 会回填为 `agentId`。
   * 执行切换（preferred / guest run）**不**自动改本字段；handoff 才改（I3）。
   */
  primaryAgentId?: string;
  /**
   * Activation 缺省执行者（I3：Agency，≠ Accountability）。
   * Trigger 未指明 agent 时 Runtime 可 resolve 到本字段；引擎**不**把它改成 primary。
   */
  preferredAgentId?: string;
  /** preferred / handoff 切换审计（I6 Principal 进审计） */
  switchAudit?: SessionSwitchRecord[];
  /**
   * 委派来源（`arch/delegation.md` D7）。
   *
   * 本 Session 由父 agent 的委派产生时写入；用户直接创建的 Session 无此字段。
   * 父 Run 结束后子 Session **继续存在**（决策 C1），故关联必须持久化。
   */
  spawnBy?: SessionSpawnLink;
  /**
   * 定时任务来源（`arch/jobs.md` §3.2）。
   *
   * 本 Session 由 JobService 火创建时写入；工作台历史列表据此隐藏
   * （与 spawnBy 同机制），查看入口在「定时任务」页执行历史。与 spawnBy
   * 同哲学：显式字段才好投影/检索，不塞 metadata。
   */
  jobOrigin?: JobSessionOrigin;
  meta: SessionMeta;
  messages: Message[];
  steps: Step[];
  metadata: Record<string, unknown>;
  lifecycle?: SessionLifecycleMeta;
  /**
   * 上下文租约截断点（messages 下标）。
   *
   * 仅影响 LLM 默认消息窗口；Discourse 全量仍在 `messages`。
   * `undefined` / `0` = 不截断。由 Runner 在 `idleExpiryMs` 显式配置且闲置超时后写入。
   */
  contextDetachIndex?: number;
  /**
   * 会话任务（goal/step 两级）。见 docs/task-system.md。
   * 历史数据可能缺省；Service/Runner 会视作 []。
   */
  tasks?: SessionTask[];
  /**
   * 上下文压缩状态快照（primary / 单 agent 兼容视图）。
   * 多 agent 权威桶见 `contextCompacts[agentId]`（E4 键 = session × agent）。
   */
  contextCompact?: ContextCompactSnapshot;
  /**
   * 模型 2：compact 分桶。键 = agentId；语义键 = `(sessionId, agentId)`。
   * 不挂在 Agent 模板上；不同 agent 不互相借用。
   */
  contextCompacts?: Record<string, ContextCompactSnapshot>;
  /**
   * Session×Agent 参与绑定（Phase E ACL）。
   * 角色目录见 harness/governance/session-acl；effective = L0 ∩ role.max ∩ agent.max ∩ 绑定。
   */
  participants?: SessionParticipant[];
}
