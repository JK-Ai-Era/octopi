/**
 * DelegateService — 委派编排
 *
 * @layer harness/collaboration/delegation
 * 设计权威：`arch/delegation.md` §7 / §8 / §10。
 *
 * 职责：
 * - 建单（`DelegationStore.create`，唯一写入口）
 * - 解析目标（`AgentRegistry`：agentId 优先，capability 兜底，D2）
 * - 递归深度闸（§10.4）
 * - 失控防护 `maxActiveDelegationsPerSession`（§8：**不是并发闸**，并发硬闸只在 SessionGate 一处，D9）
 * - 经 `DelegateTransport` 起子 Run、收结果（D1/D5）
 * - 归集 usage 到父的 run 账（决策 C2）
 * - 终态投递 notify（§7.1，投递由 P3 的 notifier 实现，本层只负责触发）
 *
 * **非阻塞**（§7）：`dispatch()` 建单后立即返回 `delegationId`，不等子 Run 结束。
 */

import { randomUUID } from 'node:crypto';
import type { TokenUsage } from '@octopi-agent/core/types/step.js';
import { DEFAULT_TENANT_ID } from '@octopi-agent/core/types.js';
import type { EventBus } from '@octopi-agent/core/primitives/event-bus.js';
import type { AgentRegistry } from './registry-types.js';
import type {
  AgentHandle,
  Delegation,
  DelegationParentRef,
  DelegationStatus,
  DelegationTarget,
} from './types.js';
import type { DelegateRequest, DelegateResult } from './types.js';
import { DELEGATION_SCHEMA_VERSION, DelegationEvents, isTerminalDelegationStatus } from './types.js';
import type { DelegationBudget, DelegationContextMode } from './types.js';
import type { DelegationListFilter, DelegationStore } from './store.js';
import type { DelegateTransport } from './transport.js';
import { delegationSessionTitle } from './child-run.js';
import { tightenSessionRights } from '../../governance/session-acl/rights.js';
import { effectiveDelegationPolicy } from './registry-types.js';

// ── 入参 ──

/** dispatch 入参 */
export interface DispatchDelegationInput {
  parent: DelegationParentRef;
  /**
   * 父所在委派链的深度（父未被委派 = 0）。
   * 服务据此算 `depth = parentDepth + 1`，再比对父 agent 的 `maxDepth`（§10.4）。
   */
  parentDepth?: number;
  target: DelegationTarget;
  /**
   * 发起方的**有效** session rights（D3：权限随调用传播）。
   *
   * 服务方把它与目标 agent 的 `delegation.rightsCeiling` 取交集后
   * 写入 `DelegateRequest.rightsCeiling`，使子只能在父的权限内行事。
   * 缺省 = 不叠加父约束（仅用目标自身天花板）。
   */
  parentRights?: import('../../governance/session-acl/types.js').SessionRights;
  task: string;
  /** 子会话显示标题（工具面必填；写入委派单与子会话标题三键） */
  title?: string;
  input: string;
  /** 自动返回通知 `<output>` 截断上限（chars）；缺省 = DEFAULT_DELEGATION_OUTPUT_CHARS（B 方案 2026-11-09） */
  maxOutputChars?: number;
  context?: DelegationContextMode;
  /** 父消息历史（仅 context='fork' 时携带） */
  parentMessages?: import('@octopi-agent/core/types.js').Message[];
  budget?: DelegationBudget;
  /** 相对超时（毫秒）；与 `deadlineAt` 二选一 */
  timeoutMs?: number;
  /** 绝对截止时刻（D4） */
  deadlineAt?: number;
  cancelable?: boolean;
  /** 父亡子亡（决策 C1：默认 false = 子继续跑） */
  cascade?: boolean;
}

/** dispatch 结果（非阻塞：不含 output） */
export interface DispatchResult {
  delegation: Delegation;
  /** 已解析的目标 agentId */
  resolvedAgentId: string;
}

/** 服务配置 */
export interface DelegateServiceConfig {
  /**
   * 单个父 session 可同时挂载的未闭合委派上限（失控防护，§8）。
   *
   * **这不是并发闸**（并发硬闸只在 SessionGate，D9）。
   * 缺省 = {@link DEFAULT_MAX_ACTIVE_DELEGATIONS}（委派默认开启，必须有上限）。
   */
  maxActiveDelegationsPerSession?: number;
  /**
   * notify 投递器（P3 接 `emitAgentSignal`）。
   * 缺省 = 不投递：委派单保持「未送达」，由 §7.3 状态提示与 poll
   * （`get` 取回即 `markSurfaced`）兜底。
   */
  notifier?: DelegationNotifier;
  /**
   * 解析父 session 所在的委派链深度（父未被委派 = 0）。
   *
   * 工具路径下 `DispatchDelegationInput.parentDepth` 不便携带时由服务回调取得，
   * 使 §10.4 的递归深度闸在工具路径同样生效。
   * 缺省 = 0（父视为根 agent）。
   */
  resolveParentDepth?: (sessionId: string) => number | undefined;
  /**
   * 解析某 agent 的生效 effectPolicy.mode（A2 权限域闸，2026-11-27 拍板：
   * 沙箱 agent 不得借委派驱动 host agent）。由装配层注入（wiring 按
   * `DelegatableAgent.effectPolicyMode` 查表）。
   *
   * 缺省 = 不判（引擎库消费方自治；gateway 生产装配点必注入，有测试锚）。
   */
  resolveAgentEffectiveMode?: (agentId: string) => string | undefined;
  /**
   * 配置声明面（`agents[]`）：运行注册表 miss 时的解析回退源——
   * 「配置了就能派」（2026-12-11 拍板 A）：目标未构建不等于不存在。
   *
   * 缺省 = 不回退（引擎库消费方自治；运行注册表即唯一解析源，行为不变）。
   */
  listConfiguredAgents?: () => readonly ConfiguredAgentInfo[];
  /**
   * 惰性挂载目标（get-or-mount 语义）：解析到「已声明未构建」目标时先构建+挂载，
   * 使 persona 解析 / 生效模式闸 / 执行腿都拿到运行态信息。
   *
   * 返回 false/抛错 = 挂载失败（fail-loud：`build_failed`，绝不派单给跑不起来的目标）。
   * 缺省 = 未构建目标一律 not_found（配合 listConfiguredAgents 仅改善可用性提示）。
   */
  ensureAgent?: (agentId: string) => Promise<boolean>;
}

/** 配置声明面的 agent 概要（agents[]；未构建也可寻址） */
export interface ConfiguredAgentInfo {
  /** agent id */
  id: string;
  /** 显示名（缺省 = id） */
  name?: string;
  /** 特质标签（trait 选人） */
  traits?: string[];
  /** 归属租户（缺省 = DEFAULT 存量域） */
  tenantId?: string;
  /** 委派策略（缺省 = DEFAULT_DELEGATION_POLICY） */
  delegation?: import('./registry-types.js').AgentDelegationPolicy;
  /**
   * 生效 effectPolicy.mode（A2 预检用；缺省 = 不预检，留给挂载后闸按运行态复核）。
   * 装配层须与 attach 时同源计算（勿另抄一套合并逻辑）
   */
  effectPolicyMode?: string;
}

/**
 * notify 投递器（§7.1）
 *
 * @param delegation - 终态委派单
 */
export type DelegationNotifier = (delegation: Delegation) => Promise<void> | void;

/** 可用委派目标概要（解析失败时回传，供调用方自愈） */
export interface ResolutionAvailability {
  /** 全部可用 trait（已登记 ∪ 配置声明） */
  traits: string[];
  /** 全部可用 agent 概要（built=false = 配置声明但未构建；派它即惰性挂载） */
  agents: Array<{ id: string; traits: string[]; callable: boolean; built: boolean }>;
}

/** 目标不可达 / 策略拒绝的分类错误 */
export class DelegateResolutionError extends Error {
  constructor(
    message: string,
    readonly reason:
      | 'not_found'
      | 'not_callable'
      | 'forbidden'
      | 'depth_exceeded'
      | 'too_many_active'
      | 'cross_tenant'
      | 'elevation_denied'
      | 'build_failed',
    /** 解析失败时的可用目标（可选；让调用方不必瞎猜） */
    readonly available?: ResolutionAvailability,
  ) {
    super(message);
    this.name = 'DelegateResolutionError';
  }
}

/** 缺省失控防护：单父 session 同时挂载的未闭合委派上限 */
export const DEFAULT_MAX_ACTIVE_DELEGATIONS = 8;

function now(): number {
  return Date.now();
}

/** 日志用的短摘要 */
function truncateForLog(text: string): string {
  return text.length <= 200 ? text : `${text.slice(0, 200)}…`;
}

/** 生成子 Session ID（D7；格式稳定可读，便于检索与审计） */
function makeChildSessionId(delegationId: string, agentId: string): string {
  return `cs-${delegationId.replace(/^del-/, '')}-${agentId}-${randomUUID().slice(0, 6)}`;
}

/** 生成子 Run ID */
function makeChildRunId(): string {
  return `run-${randomUUID().slice(0, 8)}`;
}

/**
 * 合并预算：请求预算 ∩ agent 上限（取更严的一侧）
 *
 * @param requested - 请求里的预算
 * @param ceiling - agent 声明的预算上限
 * @returns 生效预算
 */
export function intersectBudget(
  requested: DelegationBudget | undefined,
  ceiling: DelegationBudget | undefined,
): DelegationBudget | undefined {
  if (!requested && !ceiling) return undefined;
  const pick = (a?: number, b?: number): number | undefined => {
    if (a == null) return b;
    if (b == null) return a;
    return Math.min(a, b);
  };
  return {
    maxSteps: pick(requested?.maxSteps, ceiling?.maxSteps),
    maxTokens: pick(requested?.maxTokens, ceiling?.maxTokens),
    timeoutMs: pick(requested?.timeoutMs, ceiling?.timeoutMs),
  };
}

/**
 * DelegateService — 委派编排
 */
export class DelegateService {
  private readonly inflight = new Map<string, AbortController>();
  constructor(
    private readonly store: DelegationStore,
    private readonly registry: AgentRegistry,
    private readonly transport: DelegateTransport,
    private readonly config: DelegateServiceConfig = {},
  ) {}

  /**
   * 非阻塞派发：建单并起子 Run，立即返回（§7）
   *
   * @param input - 派发入参
   * @returns 委派单（status = queued 或 running）与解析出的目标
   * @throws 目标不可达 / 不可被委派 / 深度超限 / 未闭合委派过多
   */
  async dispatch(input: DispatchDelegationInput): Promise<DispatchResult> {
    // 1. 解析目标（D2）；trait 选人按父域过滤（MAJ-8）
    const handle = await this.resolveTarget(input.target, input.parent.agentId, input.parent.tenantId);

    // 1b. 租户闸（arch/multi-tenancy.md §8，T4b）：委派限本租户——跨租户 = 数据外泄 +
    // 目标执行环境不受本租户控制。缺省（config agent / 存量）= DEFAULT 存量域，彼此可派。
    const parentTenant = input.parent.tenantId ?? DEFAULT_TENANT_ID;
    const targetTenant = handle.tenantId ?? DEFAULT_TENANT_ID;
    if (parentTenant !== targetTenant) {
      throw new DelegateResolutionError(
        `delegate cross-tenant: ${input.parent.agentId} (${parentTenant}) -> ${handle.agentId} (${targetTenant})`,
        'cross_tenant',
      );
    }

    // 1c. 权限域闸（A2 扩围拍板 2026-11-27）：沙箱 agent 委派给 host agent =
    // 借委派提权（子以宿主全权执行父的指令链），拒；host→host 同域放行。
    // 父模式查不到（未 attach）按最坏方向拦（与 F-3 同则）。
    const resolveMode = this.config.resolveAgentEffectiveMode;
    if (resolveMode) {
      const targetMode = resolveMode(handle.agentId);
      const parentMode = resolveMode(input.parent.agentId);
      if (targetMode === 'host' && parentMode !== 'host') {
        throw new DelegateResolutionError(
          `delegate elevation denied: ${input.parent.agentId} (${parentMode ?? 'unknown'}) -> ${handle.agentId} (host); host agents accept delegation from host peers only`,
          'elevation_denied',
        );
      }
    }

    // 2. 递归深度闸（§10.4）
    const parentDepth =
      input.parentDepth ?? this.config.resolveParentDepth?.(input.parent.sessionId) ?? 0;
    const depth = parentDepth + 1;
    const maxDepth = handle.maxDepth ?? 1;
    if (depth > maxDepth) {
      throw new DelegateResolutionError(
        `delegation depth exceeded: ${depth} > ${maxDepth} (${handle.agentId})`,
        'depth_exceeded',
      );
    }

    // 3. 失控防护（§8）；缺省有上限（委派默认开启，不能不限）
    const limit =
      this.config.maxActiveDelegationsPerSession ?? DEFAULT_MAX_ACTIVE_DELEGATIONS;
    if (limit != null) {
      const active = this.store.list({
        parentSessionId: input.parent.sessionId,
        activeOnly: true,
      }).length;
      if (active >= limit) {
        throw new DelegateResolutionError(
          `too many active delegations for session ${input.parent.sessionId}: ${active} >= ${limit}`,
          'too_many_active',
        );
      }
    }

    // 4. 预算：请求 ∩ agent 上限（D3 只收紧）
    const budget = intersectBudget(input.budget, handle.budget);

    // 4b. 权利天花板：父有效权限 ∩ 目标自身天花板（D3 只收紧，不得借委派提权）
    const rightsCeiling = tightenSessionRights(input.parentRights, handle.rightsCeiling);

    // 5. deadlineAt（D4：数据化）
    //    `input.timeoutMs` 与 `budget.timeoutMs` 都要生效——任选其一，前者优先。
    const deadlineAt =
      input.deadlineAt ??
      this.deadlineFromBudget(budget) ??
      (input.timeoutMs != null ? now() + input.timeoutMs : undefined);

    // 6. 建单（唯一写入口）
    const delegation = this.store.create({
      parent: input.parent,
      target: input.target,
      task: input.task,
      title: delegationSessionTitle(input),
      input: input.input,
      maxOutputChars: input.maxOutputChars,
      context: input.context,
      budget,
      deadlineAt,
      cancelable: input.cancelable,
      cascade: input.cascade,
      depth,
    });

    // 6b. 子身份在起 Run **之前**生成并落库（D7）：
    //     子 Run 期间发起的孙代委派要能经 findDepthByChildSession 查到深度（§10.4）。
    const childSessionId = makeChildSessionId(delegation.id, handle.agentId);
    const childRunId = makeChildRunId();
    this.store.update(delegation.id, {
      resolvedAgentId: handle.agentId,
      childSessionId,
      childRunId,
    });

    // 7. 起子 Run（非阻塞：不 await 终态）
    const controller = new AbortController();
    this.inflight.set(delegation.id, controller);
    void this.runChild(
      delegation.id,
      handle,
      input,
      budget,
      rightsCeiling,
      deadlineAt,
      controller,
      childSessionId,
      childRunId,
    );

    return { delegation: this.store.get(delegation.id)!, resolvedAgentId: handle.agentId };
  }

  /**
   * 读取委派单
   *
   * @param delegationId - 委派单 ID
   * @returns 委派单；不存在返回 undefined
   */
  get(delegationId: string): Delegation | undefined {
    return this.store.get(delegationId);
  }

  /**
   * 列出委派单（poll 通道，§7）
   *
   * @param filter - 过滤条件
   * @returns 匹配的委派单
   */
  list(filter?: DelegationListFilter): Delegation[] {
    return this.store.list(filter);
  }

  /**
   * 取消委派（D4）
   *
   * @param delegationId - 委派单 ID
   * @returns 取消后的委派单
   * @throws 委派单不存在，或已终态 / 不可取消
   */
  cancel(delegationId: string, reason = 'cancelled by parent'): Delegation {
    const record = this.store.get(delegationId);
    if (!record) {
      throw new Error(`Delegation not found: ${delegationId}`);
    }
    if (isTerminalDelegationStatus(record.status)) {
      throw new Error(`Delegation already terminal: ${record.status} (${delegationId})`);
    }
    if (!record.cancelable) {
      throw new Error(`Delegation not cancelable: ${delegationId}`);
    }

    this.inflight.get(delegationId)?.abort();
    this.inflight.delete(delegationId);

    return this.store.update(delegationId, {
      status: 'cancelled',
      error: reason,
    });
  }

  /**
   * 级联中止：父 session 消亡时中止其所有 `cascade: true` 的在途委派（决策 C1）
   *
   * 默认（`cascade: false`）子 Run **继续跑**，父结束不影响；
   * 只有父显式声明 `cascade: true` 的委派会被中止。
   *
   * 调用时机由宿主决定（Gateway / 嵌入方在父 run 或父 session 终止时调用）。
   *
   * @param parentSessionId - 父 session ID
   * @param reason - 中止原因（写入 error 字段）
   * @returns 被中止的委派单 ID 列表
   */
  abortChildren(parentSessionId: string, reason = 'parent terminated (cascade)'): string[] {
    const aborted: string[] = [];
    const active = this.store.list({ parentSessionId, activeOnly: true });
    for (const record of active) {
      if (!record.cascade) continue;
      try {
        this.cancel(record.id, reason);
        aborted.push(record.id);
      } catch {
        // 并发下可能已被其他路径落到终态；跳过即可，状态机已保证不重复迁移
      }
    }
    return aborted;
  }

  /**
   * 渲染父 session 的委派状态提示（§7.3，供 `getSteeringMessages` 用）
   *
   * @param parentSessionId - 父 session ID
   * @returns 状态提示文本；无未闭合且无未读终态时返回空串
   */
  renderStatusHint(parentSessionId: string): string {
    const counts = this.store.countByStatus(parentSessionId);
    const active = counts.queued + counts.running;
    const doneUnsurfaced = this.store
      .list({ parentSessionId, unsurfacedOnly: true })
      .filter((d) => isTerminalDelegationStatus(d.status));

    if (active === 0 && doneUnsurfaced.length === 0) return '';

    const parts: string[] = [];
    if (counts.completed > 0) parts.push(`${counts.completed} completed`);
    if (counts.failed > 0) parts.push(`${counts.failed} failed`);
    if (counts.timeout > 0) parts.push(`${counts.timeout} timeout`);
    if (counts.cancelled > 0) parts.push(`${counts.cancelled} cancelled`);
    if (counts.queued > 0) parts.push(`${counts.queued} queued`);
    if (counts.running > 0) parts.push(`${counts.running} running`);

    return `<delegation_status>${parts.join(', ')}</delegation_status>`;
  }

  // ── 内部 ──

  /**
   * 解析目标（D2）：agentId 优先，capability 兜底
   *
   * @param target - 目标寻址
   * @param callerAgentId - 调用方 agentId（校验 callableBy）
   * @param callerTenantId - 调用方归属租户（§8 委派限本租户；trait 选人先按域过滤——
   *   否则他租户候选会抢走选择或硬拒本可成立的委派，T4b 评审 MAJ-8）
   * @returns 解析出的 AgentHandle
   * @throws 目标不可达 / 不可被委派 / 策略拒绝
   */
  private async resolveTarget(
    target: DelegationTarget,
    callerAgentId: string,
    callerTenantId?: string,
  ): Promise<AgentHandle> {
    const callerTenant = callerTenantId ?? DEFAULT_TENANT_ID;
    if (target.agentId) {
      let info: import('./registry-types.js').AgentInfo | ConfiguredAgentInfo | undefined =
        this.registry.get(target.agentId);
      if (!info) {
        // 运行注册表 miss → 配置声明面回退（「配置了就能派」）：未构建 ≠ 不存在
        const configured = this.findConfigured(target.agentId);
        if (!configured) {
          throw new DelegateResolutionError(
            `delegate target not found: ${target.agentId}`,
            'not_found',
            this.describeTargets(callerTenant),
          );
        }
        // 授权先于副作用（评审 F1）：纯数据闸——租户（§8）/策略/A2 模式——先判再挂载。
        // 构建是真实副作用（插件/凭据/资源初始化），跨租户或越权请求不得触发它
        if ((configured.tenantId ?? DEFAULT_TENANT_ID) !== callerTenant) {
          throw new DelegateResolutionError(
            `delegate cross-tenant: ${callerAgentId} (${callerTenant}) -> ${configured.id} (${configured.tenantId ?? DEFAULT_TENANT_ID})`,
            'cross_tenant',
          );
        }
        // 策略面先判（toHandle 统一抛 not_callable/forbidden）：不为注定拒收的目标付构建成本
        this.toHandle(configured, callerAgentId);
        this.assertElevationAllowed(callerAgentId, configured.effectPolicyMode);
        if (!this.config.ensureAgent) {
          // 无挂载钩子（缺省）：行为不变，但 available_targets 带 unbuilt 标记如实回传
          throw new DelegateResolutionError(
            `delegate target not built in this process: ${target.agentId} (declared in config; no ensure hook wired)`,
            'not_found',
            this.describeTargets(callerTenant),
          );
        }
        // 惰性挂载（get-or-mount）：构建+挂载后 persona/生效模式闸/执行腿都拿运行态信息。
        // false/抛错都收口成 build_failed（评审 F2：生产 ensureMounted 的失败形态是 reject）
        await this.mountOrFail(target.agentId, callerTenant);
        // 挂载后回读运行态（评审 F4，与 trait 路径同构）：声明面只是索引，运行态是事实
        return this.toHandle(this.registry.get(target.agentId) ?? configured, callerAgentId);
      }
      return this.toHandle(info, callerAgentId);
    }

    if (target.trait) {
      // 先验后挑：不可委派的候选要过滤掉，而不是挑中再抛错
      //（否则第一个不可委派的命中会让整次委派失败，而不是落到下一个可用候选）
      const usable = (info: ConfiguredAgentInfo): boolean =>
        (info.tenantId ?? DEFAULT_TENANT_ID) === callerTenant &&
        effectiveDelegationPolicy(info.delegation).callable &&
        this.isCallableBy(info, callerAgentId);
      // 已构建候选在前（零成本），配置声明候选在后（派中即惰性挂载）
      const candidates: Array<ConfiguredAgentInfo | import('./registry-types.js').AgentInfo> = [
        ...this.registry.findByTrait(target.trait),
        ...(this.config.listConfiguredAgents?.() ?? []).filter(
          (c) => (c.traits ?? []).includes(target.trait as string) && !this.registry.get(c.id),
        ),
      ].filter(usable);
      // 逐候选尝试（评审 F3）：坏掉/越权的候选不得挡住同 trait 的其他可用目标——
      // 与上方注释同则「不因首个命中失败而放弃」；全部失败才报最后一个错误
      let lastError: DelegateResolutionError | undefined;
      for (const cand of candidates) {
        const live = this.registry.get(cand.id);
        if (live) return this.toHandle(live, callerAgentId);
        // 授权先于副作用（评审 F1）：A2 模式预检（声明面可带；缺省留给挂载后闸复核）
        try {
          this.assertElevationAllowed(
            callerAgentId,
            'effectPolicyMode' in cand ? cand.effectPolicyMode : undefined,
          );
        } catch (err) {
          lastError = err instanceof DelegateResolutionError ? err : undefined;
          continue;
        }
        if (!this.config.ensureAgent) {
          lastError = new DelegateResolutionError(
            `no built agent for trait: ${target.trait} (declared candidate "${cand.id}" not built; no ensure hook wired)`,
            'not_found',
            this.describeTargets(callerTenant),
          );
          continue;
        }
        // false/抛错都收口成 build_failed 并试下一个候选（评审 F2/F3）
        try {
          if (await this.config.ensureAgent(cand.id)) {
            return this.toHandle(this.registry.get(cand.id) ?? cand, callerAgentId);
          }
          lastError = new DelegateResolutionError(
            `delegate target not mountable: ${cand.id} (build failed or definition unavailable)`,
            'build_failed',
            this.describeTargets(callerTenant),
          );
        } catch (err) {
          lastError = new DelegateResolutionError(
            `delegate target not mountable: ${cand.id} (${err instanceof Error ? err.message : String(err)})`,
            'build_failed',
            this.describeTargets(callerTenant),
          );
        }
      }
      if (lastError) throw lastError;
      // 失败时回传**本域可用目标**，让调用方（LLM）一次就能改对，而不是瞎猜
      //（跨租户 agent id/traits 不经 available_targets 泄漏，T4b 评审 MIN-1）
      throw new DelegateResolutionError(
        `no callable agent for trait: ${target.trait}`,
        'not_found',
        this.describeTargets(callerTenant),
      );
    }

    throw new DelegateResolutionError(
      'delegate target must set agentId or trait',
      'not_found',
      this.describeTargets(callerTenant),
    );
  }

  /** 配置声明面查找（不限租户——跨租户由 §8 租户闸显式拒，与 registry.get 同则） */
  private findConfigured(agentId: string): ConfiguredAgentInfo | undefined {
    return (this.config.listConfiguredAgents?.() ?? []).find((c) => c.id === agentId);
  }

  /**
   * 惰性挂载并把失败收口成 build_failed（评审 F2：false/抛错同罪——
   * 生产 ensureMounted 的失败形态是 reject，绝不派给跑不起来的目标）
   */
  private async mountOrFail(agentId: string, callerTenant: string): Promise<void> {
    try {
      if (await this.config.ensureAgent?.(agentId)) return;
    } catch (err) {
      throw new DelegateResolutionError(
        `delegate target not mountable: ${agentId} (${err instanceof Error ? err.message : String(err)})`,
        'build_failed',
        this.describeTargets(callerTenant),
      );
    }
    throw new DelegateResolutionError(
      `delegate target not mountable: ${agentId} (build failed or definition unavailable)`,
      'build_failed',
      this.describeTargets(callerTenant),
    );
  }

  /**
   * A2 权限域闸预检（挂载前纯数据判定；dispatch 处的闸在挂载后按运行态复核）。
   * 目标模式缺省 = 不预检（留给复核），不放宽任何已有判定
   */
  private assertElevationAllowed(callerAgentId: string, targetMode: string | undefined): void {
    const resolveMode = this.config.resolveAgentEffectiveMode;
    if (!resolveMode || targetMode === undefined) return;
    const parentMode = resolveMode(callerAgentId);
    if (targetMode === 'host' && parentMode !== 'host') {
      throw new DelegateResolutionError(
        `delegate elevation denied: ${callerAgentId} (${parentMode ?? 'unknown'}) -> host target`,
        'elevation_denied',
      );
    }
  }

  /**
   * 列出**可用委派目标**（失败时回传，供调用方自愈）——按调用方租户域收口
   *
   * @param callerTenant - 调用方归属租户（缺省 = DEFAULT 存量域）
   * @returns 本域可用 traits 与 agent 概要
   */
  private describeTargets(callerTenant: string = DEFAULT_TENANT_ID): ResolutionAvailability {
    const inTenant = (tenantId?: string): boolean =>
      (tenantId ?? DEFAULT_TENANT_ID) === callerTenant;
    const visible = this.registry.list().filter((a) => inTenant(a.tenantId));
    const builtIds = new Set(visible.map((a) => a.id));
    // 配置声明但未构建的目标也如实回传（built=false）——「存在但本进程还没跑过」
    // 与「不存在」是两回事，提示面不得混为一谈（此前缺人误导自愈方向）
    const declared = (this.config.listConfiguredAgents?.() ?? [])
      .filter((c) => inTenant(c.tenantId) && !builtIds.has(c.id))
      .map((c) => ({
        id: c.id,
        traits: [...(c.traits ?? [])],
        // 列表面无具体 caller：callable 只反映策略开关（callableBy 白名单在解析时按 caller 判）
        callable: effectiveDelegationPolicy(c.delegation).callable,
        built: false as const,
      }));
    return {
      traits: [...new Set([...visible, ...declared].flatMap((a) => a.traits))].sort(),
      agents: [
        ...visible.map((a) => ({
          id: a.id,
          traits: [...a.traits],
          callable: effectiveDelegationPolicy(a.delegation).callable,
          built: true as const,
        })),
        ...declared,
      ],
    };
  }

  /** 校验委派策略并转 AgentHandle */
  private toHandle(
    info: ConfiguredAgentInfo | import('./registry-types.js').AgentInfo,
    callerAgentId: string,
  ): AgentHandle {
    const policy = effectiveDelegationPolicy(info.delegation);
    if (!policy.callable) {
      throw new DelegateResolutionError(
        `agent not callable for delegation: ${info.id}`,
        'not_callable',
      );
    }
    if (!this.isCallableBy(info, callerAgentId)) {
      throw new DelegateResolutionError(
        `agent ${info.id} forbids delegation from ${callerAgentId}`,
        'forbidden',
      );
    }
    return {
      agentId: info.id,
      tenantId: info.tenantId,
      traits: info.traits ?? [],
      rightsCeiling: policy.rightsCeiling,
      budget: policy.budget,
      maxDepth: policy.maxDepth,
      callable: true,
    };
  }

  /** callableBy 白名单校验（缺省 = 任意） */
  private isCallableBy(
    info: ConfiguredAgentInfo | import('./registry-types.js').AgentInfo,
    callerAgentId: string,
  ): boolean {
    const allowed = effectiveDelegationPolicy(info.delegation).callableBy;
    if (!allowed || allowed.length === 0) return true;
    return allowed.includes(callerAgentId);
  }

  /** budget.timeoutMs → deadlineAt */
  private deadlineFromBudget(budget: DelegationBudget | undefined): number | undefined {
    if (budget?.timeoutMs == null) return undefined;
    return now() + budget.timeoutMs;
  }

  /** 起子 Run、收结果、落终态（非阻塞入口） */
  private async runChild(
    delegationId: string,
    handle: AgentHandle,
    input: DispatchDelegationInput,
    budget: DelegationBudget | undefined,
    rightsCeiling: import('../../governance/session-acl/types.js').SessionRights | undefined,
    deadlineAt: number | undefined,
    controller: AbortController,
    childSessionId: string,
    childRunId: string,
  ): Promise<void> {
    const request: DelegateRequest = {
      delegationId,
      from: input.parent,
      // D2：寻址已解析为具体目标，请求必须携带解析后的 agentId——
      // 执行侧只看 to.agentId；原 trait 仅作寻址来源保留。
      to: {
        agentId: handle.agentId,
        ...(input.target.trait !== undefined ? { trait: input.target.trait } : {}),
      },
      childSessionId,
      childRunId,
      task: input.task,
      title: delegationSessionTitle(input),
      input: input.input,
      context: input.context ?? 'clean',
      parentMessages: input.context === 'fork' ? input.parentMessages : undefined,
      rightsCeiling,
      budget,
      deadlineAt,
      cancelable: input.cancelable ?? true,
      schemaVersion: DELEGATION_SCHEMA_VERSION,
    };

    // deadline 定时器（D4）：到点中止本地执行并落 timeout 终态
    let deadlineTimer: ReturnType<typeof setTimeout> | undefined;
    if (deadlineAt != null) {
      const delay = Math.max(0, deadlineAt - now());
      deadlineTimer = setTimeout(() => {
        controller.abort();
        if (!isTerminalDelegationStatus(this.store.get(delegationId)?.status ?? 'queued')) {
          this.store.update(delegationId, {
            status: 'timeout',
            error: `delegation timeout at deadline ${deadlineAt}`,
          });
          void this.notify(delegationId);
        }
      }, delay);
    }

    try {
      this.store.update(delegationId, { status: 'running', startedAt: now() });

      const result: DelegateResult = await this.transport.call(request, controller.signal);
      this.settleWithResult(delegationId, result);
    } catch (err) {
      const message = err instanceof Error ? err.message : String(err);
      this.settleWithFailure(delegationId, controller.signal.aborted, message);
    } finally {
      if (deadlineTimer) clearTimeout(deadlineTimer);
      this.inflight.delete(delegationId);
      void this.notify(delegationId);
    }
  }

  /**
   * 落成功终态。
   *
   * 若委派单已被 deadline / cancel 抢先落到终态，**不得覆盖**，但必须留痕——
   * 否则子跑完的结果会无声无息消失（审查 P1-2）。
   */
  private settleWithResult(delegationId: string, result: DelegateResult): void {
    const record = this.store.get(delegationId);
    const current = record?.status;
    if (current && isTerminalDelegationStatus(current)) {
      this.noteLateOutcome(delegationId, current, result.output, undefined);
      return;
    }
    // 归集 usage 到父的 run 账（决策 C2）：写入委派单，由调用方/Runner 汇总
    this.store.update(delegationId, {
      status: result.status,
      childSessionId: result.childSessionId,
      childRunId: result.childRunId,
      output: result.output,
      artifacts: result.artifacts,
      usage: result.usage,
      error: result.error,
    });
  }

  /**
   * 落失败终态。
   *
   * 已终态时**保留原 error**（如用户的取消原因），绝不让状态机内部文案
   * 「Invalid delegation transition: …」污染对外可见面（审查 P1-2）。
   */
  private settleWithFailure(delegationId: string, aborted: boolean, message: string): void {
    const record = this.store.get(delegationId);
    const current = record?.status;
    if (current && isTerminalDelegationStatus(current)) {
      this.noteLateOutcome(delegationId, current, undefined, message);
      return;
    }
    this.store.update(delegationId, {
      status: aborted ? 'cancelled' : 'failed',
      error: message,
    });
  }

  /**
   * 迟到结果/失败留痕：保留原 error，追加一行说明，并打 warn。
   *
   * @param delegationId - 委派单 ID
   * @param current - 已落入的终态
   * @param lateOutput - 迟到的子产出（若有）
   * @param lateError - 迟到的失败原因（若有）
   */
  private noteLateOutcome(
    delegationId: string,
    current: DelegationStatus,
    lateOutput: string | undefined,
    lateError: string | undefined,
  ): void {
    const detail = lateError ?? (lateOutput ? `output=${truncateForLog(lateOutput)}` : '(no output)');
    const note = `late result dropped (delegation already ${current}): ${detail}`;
    console.warn(`[Delegation] ${delegationId}: ${note}`);
    const existing = this.store.get(delegationId)?.error;
    this.store.update(delegationId, {
      error: existing ? `${existing} | ${note}` : note,
    });
  }

  /**
   * notify 通道触发点（§7.1）。
   *
   * `deliveryState` 只在**结果真正送达父**时为 `surfaced`：notify 投递成功
   * （投递器自带接收端校验，发进空总线会抛错按失败处理），或父经
   * {@link markSurfaced}（delegate_get）取回。投递期间为 `delivering`
   * （乐观占位，提示保持点亮）；投递器缺省 / 失败 / 被丢回滚时 `pending`，
   * 让 §7.3 状态提示兜底——否则通知会无声消失。
   */
  private async notify(delegationId: string): Promise<void> {
    const record = this.store.get(delegationId);
    if (!record || !isTerminalDelegationStatus(record.status)) return;
    // 去重：仅 pending 可投递（delivering = 投递进行中占位，surfaced = 已送达）
    if (record.deliveryState !== 'pending') return;
    const notifier = this.config.notifier;
    if (!notifier) return;

    // delivering 占位兼并发去重（替代旧 notifying Set）。dropped 事件在投递的
    // 同步微任务链内先于本 await 续体到达（no_agent 等早期丢弃）：wiring 回滚
    // delivering → pending 后，续体的条件置位自然跳过——无需 generation 即时序自洽。
    this.store.markDelivering(delegationId);
    try {
      await notifier(record);
      // 条件置位：仅当投递期间未被回滚（仍 delivering）才记已送达。
      // 若 dropped 已回滚成 pending，或父已 get 先行 surfaced，均不得覆盖
      //（catch 的条件回滚同理——两个方向都只动 delivering 自己的占位）。
      // surfaced 由 Runner 把结果追加进父上下文时确认（见 wiring 的 deliveryAck）。
      // 总线 emit / Runtime 受理只证明通知在投递，不证明父模型已经可见。
    } catch (err) {
      // 投递失败条件回滚（仅 delivering，与成功路径的条件置位对称）：
      // 不覆盖父 get 先行的 surfaced——否则已拿到结果的单会重新亮提示
      if (this.store.get(delegationId)?.deliveryState === 'delivering') {
        this.store.markUnsurfaced(delegationId);
      }
      // notify 失败不得影响委派单终态（poll + 状态提示兜底）。
      // 吞掉投递异常但必须留痕——否则「没配投递器」与「每单都投递失败」无法区分；
      // 委派单已是终态，未送达留待提示兜底，重试交由上层/分布式议题（§11）。
      console.warn(
        `[Delegation] ${delegationId}: notify not delivered, un-surfaced kept for hint fallback: ${
          err instanceof Error ? err.message : String(err)
        }`,
      );
    }
  }

  /**
   * 标记委派单结果已送达父（§7.3 状态提示据此消音）。
   *
   * 送达途径之二：父经 `delegate_get` 主动取回终态结果（工具面在返回结果前
   * 调用）。`delegate_list` 是只读概览，不置位——列表结果可能被截断，
   * 只有明确取回单条全文才算送达。途径之一是 notify 投递成功（服务内部置位）。
   *
   * @param delegationId - 委派单 ID
   * @returns 更新后的委派单
   */
  markSurfaced(delegationId: string): Delegation {
    return this.store.markSurfaced(delegationId);
  }
}

export { DelegationEvents };
