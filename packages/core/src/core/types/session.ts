/**
 * Session 类型
 *
 * @layer core — 只包含跨层通用的 Session 类型。
 * 生命周期管理类型在 harness/ 或 integration/ 层定义。
 */

/** Session 运行状态 */
export type SessionStatus = 'idle' | 'processing' | 'waiting_human' | 'error';

/** 归属租户 ID（Branded，跨边界 ID 纪律；与 engine registry 的 TenantId 同构可赋值） */
export type TenantId = string & { readonly __brand: 'TenantId' };

/** 缺省租户：存量数据与未接身份层的创建路径（arch/multi-tenancy.md §5） */
export const DEFAULT_TENANT_ID = 'default' as TenantId;

/** 平台公共域哨兵：platform 公共资产（§6 跨租户共享唯一合法形态）——对所有租户可见 */
export const PLATFORM_TENANT_ID = 'platform' as TenantId;

/**
 * 委派产生的 Session 父子关联（I2 投影可重建）
 *
 * 子 agent 经委派（`arch/delegation.md`）起 Run 时落**独立 Session**，
 * 并在此记录来源，使审计链不断（D7）。父 Run 结束后子 Session 继续存在（C1），
 * 故关联必须持久化。权威数据在 `SessionData.spawnBy`（<sid>.state.json）；
 * 本形状放在 core 供 {@link SessionMeta} 投影复用（单一来源，勿另行复制）。
 */
export interface SessionSpawnLink {
  /** 委派单 ID（`harness/collaboration/delegation`） */
  delegationId: string;
  /** 发起委派的 agentId */
  parentAgentId: string;
  /** 父 session ID */
  parentSessionId: string;
  /** 父 run ID */
  parentRunId: string;
  /** 委派链深度（根委派 = 1） */
  depth?: number;
}

/** 定时任务会话来源（arch/jobs.md §3.2） */
export interface JobSessionOrigin {
  /** 明任务 id（jobs/job-*.json） */
  jobId: string;
  /** 创建本会话的执行 run id */
  runId?: string;
}

/** Session 元数据 */
export interface SessionMeta {
  id: string;
  /** 创建/归属 agent（兼容与展示；存储主键为 sessionId） */
  agentId: string;
  channelId: string;
  peerId: string;
  status: SessionStatus;
  createdAt: number;
  sessionStartedAt: number;
  lastInteractionAt: number;
  updatedAt: number;
  /** Accountability（模型 2）；列表过滤 / 缺省人设 */
  primaryAgentId?: string;
  /** Activation preferred；列表过滤 */
  preferredAgentId?: string;
  /** 参与者 agentId（列表过滤；完整绑定在 SessionData.participants） */
  participantAgentIds?: string[];
  /**
   * 归属租户（arch/multi-tenancy.md §4 隔离矩阵）；历史缺省视作 {@link DEFAULT_TENANT_ID}。
   * 投影：`SessionData.tenantId ?? meta.tenantId`（legacy）——存储层单一取值点，
   * 不要在别处再拼规则。
   */
  tenantId?: TenantId;
  /**
   * 会话运行状态投影（I2：可从 SessionData 重建；供 list 过滤/归档扫描）。
   * 与 SessionData.lifecycle 同源，由 SessionStore save 时写入索引。
   */
  lifecycle?: 'active' | 'recent' | 'archived';
  endedAt?: number;
  archivedAt?: number;
  /**
   * 会话展示标题（历史列表 / 标题栏）；缺省时 UI 回退短 id。
   *
   * 只读投影：权威数据在 `session.metadata.title`（updateMetadata 通道，
   * 受 save 仲裁保护，长驻 run 对象的整包 save 抹不掉），由 SessionStore
   * 写入并投影到索引；不要直接改写本字段。
   */
  title?: string;
  /**
   * 标题来源：
   * - `snippet` — 首条用户消息截断（临时，信号足够后可被 auto 覆盖）
   * - `auto` — 小模型摘要（只生成一次，不被后续自动覆盖）
   * - `user` — 手动重命名（永不被自动覆盖）
   *
   * 只读投影：权威数据在 `session.metadata.titleSource`（见 {@link SessionMeta.title}）。
   */
  titleSource?: 'snippet' | 'auto' | 'user';
  /** 只读投影：权威数据在 `session.metadata.titleUpdatedAt`（见 {@link SessionMeta.title}） */
  titleUpdatedAt?: number;
  /**
   * 置顶时间戳（epoch ms）；存在即置顶，历史列表置顶排序。
   * 只读投影：权威数据在 `session.metadata.pinnedAt`（updateMetadata 通道，受 save 浅合并保护），
   * 由 SessionStore 写入并投影到索引；不要直接改写本字段。
   */
  pinnedAt?: number;
  /**
   * 委派来源投影（只读）：本 Session 由父 agent 委派产生时存在；用户直接创建的会话无此字段。
   * 权威数据在 `SessionData.spawnBy`（`<sid>.state.json`，arch/delegation.md D7），
   * 由 SessionStore 写入索引时投影；供列表侧父子归组（右栏"子会话"）与历史隐藏子会话。
   */
  spawnBy?: SessionSpawnLink;
  /**
   * 定时任务来源投影（arch/jobs.md §3.2）：Job 创建的执行会话标记；
   * 工作台历史列表据此隐藏（与 spawnBy 同机制），查看入口在「定时任务」页执行历史。
   * 权威数据在 `SessionData.jobOrigin`（state.json），由 SessionStore 入索引时投影。
   */
  jobOrigin?: JobSessionOrigin;
}

/** 标题投影三键（权威在 `session.metadata`；见 {@link SessionMeta.title}） */
export interface TitleState {
  title?: string;
  titleSource?: 'snippet' | 'auto' | 'user';
  titleUpdatedAt?: number;
}

/**
 * 从 `session.metadata` 读标题投影三键（非法值视为缺省）。
 *
 * 存储层（索引投影）与标题写端共用本读取器，保证同一判定单源。
 *
 * @param metadata - SessionData.metadata
 * @returns 标题状态；缺省键为 undefined
 */
export function readTitleState(metadata: Record<string, unknown> | undefined): TitleState {
  const rawTitle = metadata?.title;
  const title = typeof rawTitle === 'string' && rawTitle.trim() ? rawTitle : undefined;
  const rawSource = metadata?.titleSource;
  const titleSource =
    rawSource === 'snippet' || rawSource === 'auto' || rawSource === 'user'
      ? rawSource
      : undefined;
  const rawAt = metadata?.titleUpdatedAt;
  const titleUpdatedAt = typeof rawAt === 'number' && Number.isFinite(rawAt) ? rawAt : undefined;
  return { title, titleSource, titleUpdatedAt };
}

/** Session 归属匹配输入（SessionMeta / SessionData 的 agent 投影） */
export interface SessionAgentMatchPick {
  agentId?: string;
  primaryAgentId?: string;
  preferredAgentId?: string;
  participantAgentIds?: string[];
}

/**
 * meta.agentId / primary / preferred / participant 任一命中。
 *
 * 与 `SessionListFilter.agentId` 同一规则；存储实现与会话检索共用。
 *
 * @param pick - 会话 agent 投影
 * @param agentId - 目标 agent
 * @returns 是否命中
 */
export function sessionMatchesAgent(
  pick: SessionAgentMatchPick,
  agentId: string,
): boolean {
  return (
    pick.agentId === agentId ||
    pick.primaryAgentId === agentId ||
    pick.preferredAgentId === agentId ||
    (pick.participantAgentIds ?? []).includes(agentId)
  );
}
