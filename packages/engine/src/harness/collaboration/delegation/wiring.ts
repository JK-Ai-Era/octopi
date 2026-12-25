/**
 * 委派编排的生产接线
 *
 * @layer harness/collaboration/delegation
 * 设计权威：`arch/delegation.md` §7 / §14。
 *
 * 把 `DelegateService` + 4 个 `delegate_*` 工具 + notify 通道 + 状态提示
 * 接到 agent 上。**显式依赖注入**，不隐式假设共享总线。
 *
 * 两种形态：
 * - {@link createDelegationRuntime} — 可增量 `attach`，适配 Gateway 的**惰性构建**
 * - {@link wireDelegation} — 批量一次接完，适配 `buildFromConfig`
 *
 * 关键依赖约束：
 * - **notify 总线必须与 `AgentSignalSource` 监听的是同一条**
 *   （`arch/agent-runtime.md`）。Gateway 路径天然满足（所有 agent 共享
 *   `gatewayBus`）；库嵌入需自行传共享总线，否则 notify 静默失联（poll 仍可用）。
 * - `RunnerChildRunPort.resolve` 是**惰性**的，因此服务可先建、
 *   agent 后 attach，不存在循环依赖。
 */

import type { EventBus } from '@octopi-agent/core/primitives/event-bus.js';
import type { RegisteredTool } from '@octopi-agent/core/types.js';
import type { SessionStore } from '@octopi-agent/core/interfaces/session-store.js';
import type { SessionData } from '../../session/types.js';
import type { Agent } from '../../run/agent/index.js';
import type { SessionAwareRunner } from '../../run/runner.js';
import type { AgentDelegationPolicy, AgentRegistry } from './registry-types.js';
import { effectiveDelegationPolicy } from './registry-types.js';
import { DefaultAgentRegistry } from './registry.js';
import { DelegationStore } from './store.js';
import { DelegateService, type ConfiguredAgentInfo } from './service.js';
import { InProcessTransport } from './transport.js';
import {
  RunnerChildRunPort,
  createChildRunExecutor,
} from './child-run.js';
import { createDelegationNotifier } from './notifier.js';
import { RuntimeEvents } from '../../activation/types.js';
import type { TriggerRef } from '../../activation/types.js';
import type { AgentEvent } from '@octopi-agent/core/primitives/event-bus.js';
import { createDelegationTools } from '../../extension/plugin-ecosystem/tools/delegation.js';

// 供 Gateway / 组装层经同一入口取生效策略
export {
  DEFAULT_DELEGATION_POLICY,
  effectiveDelegationPolicy,
} from './registry-types.js';

/** 参与委派的一个 agent 的运行时 */
export interface DelegatableAgent {
  agentId: string;
  agent: Agent;
  runner: SessionAwareRunner;
  /** 该 agent 归属租户（§8 委派限本租户）；缺省 = DEFAULT 存量域 */
  tenantId?: string;
  /**
   * 该 agent 的 SessionStore。
   *
   * 必须与 `runner.handle()` 读的是同一个 store，否则预创建的 child session
   * （带 `spawnBy`，D7）对子 Run 不可见。
   */
  store: SessionStore<SessionData>;
  /** 特质标签（`AgentConfig.traits`） */
  traits?: string[];
  /** 委派策略（`AgentConfig.delegation`） */
  delegation?: AgentDelegationPolicy;
  /**
   * 该 agent 的**生效** effectPolicy.mode（A2 权限域闸 2026-11-27：沙箱不得
   * 委派给 host）。由装配层按全局+本 agent 合并后填入（勿填字面量）。
   */
  effectPolicyMode?: string;
  /**
   * 工具注册入口。
   *
   * `RegisteredTool` 须经 `convertToAgentTool` 转成 `AgentTool` 后注册，
   * 且要同步 SecurityGuard 的未注册工具硬边界名单；故由组装层
   * （`AgentBuildResult.registerTools` / Gateway）注入，本模块不触碰 builder 内部。
   * 缺省 = 不挂工具（服务仍可用，poll 通道不受影响）。
   */
  registerTools?: (tools: RegisteredTool[]) => void;
}

/** `createDelegationRuntime` 配置 */
export interface DelegationRuntimeOptions {
  /**
   * notify 用事件总线；须与 `AgentSignalSource` 监听的同一条。
   * Gateway 路径天然满足（共享 `gatewayBus`）；缺省 = **不接线 notify**（poll 仍可用）。
   */
  events?: EventBus;
  /**
   * notify 推送开关（缺省 true）。设 `false` 时不安装 notifier（即使有共享总线）——
   * 用于接收端（`AgentSignalSource`）未挂载的部署：宁可退化为 poll + 状态提示，
   * 也不能把发进无人监听总线的通知误标成已送达。
   */
  notifyPush?: boolean;
  /** 单父 session 未闭合委派上限（失控防护，§8） */
  maxActiveDelegationsPerSession?: number;
  /**
   * 配置声明面（agents[]）：运行注册表 miss 时的解析回退源（「配置了就能派」）。
   * 缺省 = 不回退（行为不变）。
   */
  listConfiguredAgents?: () => readonly ConfiguredAgentInfo[];
  /**
   * 惰性挂载目标（get-or-mount）：解析到「已声明未构建」目标时先构建+挂载再派。
   * 缺省 = 未构建目标 not_found（行为不变）。
   */
  ensureAgent?: (agentId: string) => Promise<boolean>;
}

/** 委派编排运行时 */
export interface DelegationRuntime {
  service: DelegateService;
  registry: AgentRegistry;
  delegationStore: DelegationStore;
  /** 是否已接 notify 通道 */
  notifyWired: boolean;
  /** 已挂载的 agentId */
  readonly attached: readonly string[];
  /**
   * 挂载一个 agent。
   *
   * 幂等按 **Agent 实例身份**（`agent.agent`）判定：同一 Agent 实例重复 attach
   * 只生效一次；同 agentId 的**新实例**（配置热重建 / reloadAgent 产生的新
   * Agent + 新 runner）重新登记并重挂 `delegate_*` 工具与状态提示。
   * 旧实例由调用方退役（attach 不撤销旧实例的 ack/steering/工具）。
   *
   * 只有 `delegation.canDelegate` 的 agent 才挂 `delegate_*` 工具与状态提示；
   * 其余 agent 仅登记进 Registry 供被委派。
   */
  attach(agent: DelegatableAgent): void;
  /**
   * 释放运行时持有的宿主资源（送达回执订阅）。幂等。
   * Gateway 热重建 / 停机时调用，防止重复 createDelegationRuntime 累积订阅。
   */
  dispose(): void;
}

/**
 * 创建可增量挂载的委派运行时
 *
 * @param options - 总线 / store / 限额
 * @returns 委派运行时
 */
export function createDelegationRuntime(
  options: DelegationRuntimeOptions,
): DelegationRuntime {
  const registry = new DefaultAgentRegistry();
  const byId = new Map<string, DelegatableAgent>();

  const childRunPort = new RunnerChildRunPort({
    resolve: (agentId) => {
      const a = byId.get(agentId);
      return a ? { runner: a.runner, store: a.store } : undefined;
    },
  });

  // persona 内容单一来源 = 子 runner 的 resolvePersonaNow（与正常 run 同源）。
  // 不另开可选注入通道：曾以字符串字段传 persona，Gateway 恒传 undefined、
  // 库嵌入误传目录路径——通道即缺陷面，直接从 runner 派生，新增 attach 点无法漏接
  const resolvePersonaOf = async (agentId: string): Promise<string> => {
    try {
      return (await byId.get(agentId)?.runner.resolvePersonaNow()) ?? '';
    } catch (err) {
      // persona 解析失败只降级身份、不整单失败委派：显式空 persona + agentId 归因
      //（故障面从「委派失败」收回到「子无 persona」，任务仍可交付）
      console.warn(
        `[octopi] delegate persona resolve failed (agent=${agentId}): ${err instanceof Error ? err.message : String(err)}`,
      );
      return '';
    }
  };
  const transport = new InProcessTransport(
    createChildRunExecutor(childRunPort, { persona: '' }, resolvePersonaOf),
  );

  const delegationStore = new DelegationStore(options.events);

  // §7.1 送达回执：notify 投递（deliveryState 置位）后 dispatch 被丢
  // （`runtime.trigger.dropped`，事件携带 triggerRef → metadata.delegationId）时
  // 回滚送达标记，让 §7.3 状态提示重新兜底——不能让「推送进了总线但从未
  // 变成父消息」被记成已送达。回滚方向安全：宁可提示多亮一次（父 get 消音）。
  const droppedSubscription = options.events?.on(
    RuntimeEvents.TRIGGER_DROPPED,
    (event: AgentEvent) => {
      const triggerRef = (event as { data?: { triggerRef?: TriggerRef } }).data
        ?.triggerRef;
      const delegationId = triggerRef?.metadata?.delegationId;
      if (!delegationId) return;
      // fan-out 部分丢弃：有目标已受理（消息已进其上下文）→ 不回滚，
      // 宁可漏提示也不消掉已送达部分（§7 送达语义）
      const reason = (event as { data?: { reason?: string } }).data?.reason;
      if (reason === 'fanout_partial_failure') return;
      // delivering / surfaced 均可回滚 → pending（提示重新兜底）；
      // 无送达记录（pending）不动
      if (delegationStore.get(delegationId)?.deliveryState !== 'pending') {
        delegationStore.markUnsurfaced(delegationId);
      }
    },
  );
  const notifier =
    options.events && options.notifyPush !== false
      ? createDelegationNotifier({ events: options.events })
      : undefined;
  const notifyWired = notifier !== undefined;

  const service = new DelegateService(delegationStore, registry, transport, {
    maxActiveDelegationsPerSession: options.maxActiveDelegationsPerSession,
    notifier,
    // 父 session 深度：子 session 的深度 = 创建它的那张委派单的 depth（§10.4，权威查询）
    resolveParentDepth: (sessionId) => delegationStore.findDepthByChildSession(sessionId) ?? 0,
    // A2 权限域闸（2026-11-27 拍板）：沙箱不得借委派驱动 host agent；
    // 按 attach 时声明的**生效** effectPolicy.mode 判（父/目标同源查表）
    resolveAgentEffectiveMode: (agentId) => byId.get(agentId)?.effectPolicyMode,
    // 「配置了就能派」（2026-12-11 拍板 A）：未构建目标按配置声明解析 + 惰性挂载
    ...(options.listConfiguredAgents ? { listConfiguredAgents: options.listConfiguredAgents } : {}),
    ...(options.ensureAgent ? { ensureAgent: options.ensureAgent } : {}),
  });

  const delegateTools = createDelegationTools(service);
  const attached = new Set<string>();

  const runtime: DelegationRuntime = {
    service,
    registry,
    delegationStore,
    notifyWired,
    dispose(): void {
      // 回收送达回执订阅（幂等）；service/store 由 GC，不发终止事件
      droppedSubscription?.dispose();
    },
    get attached() {
      return [...attached];
    },
    attach(agent: DelegatableAgent): void {
      // 幂等按**Agent 实例身份**（`agent.agent`）判定：包装对象每次构建都是新字面量，
      // 不能拿包装对象或 agentId 当键。同 agentId 的新 Agent 实例 = 热重建
      // （reloadAgent → 新 Agent/新 runner，旧实例由调用方退役）：若按 agentId 短路，
      // 新实例的 registerTools 永不调用，delegate_* 工具整体丢失。
      // 旧实例的 ack/steering 不在此撤销——退役旧实例是调用方（RunHost.reloadAgent）的职责。
      const prev = byId.get(agent.agentId);
      if (prev && prev.agent === agent.agent) return;
      attached.add(agent.agentId);
      byId.set(agent.agentId, agent);

      registry.register({
        id: agent.agentId,
        name: agent.agentId,
        traits: agent.traits ?? [],
        ...(agent.tenantId === undefined ? {} : { tenantId: agent.tenantId }),
        delegation: effectiveDelegationPolicy(agent.delegation),
        status: 'idle',
      });

      agent.runner.setDelegationDeliveryAck((delegationId) => {
        if (delegationStore.get(delegationId)) delegationStore.markSurfaced(delegationId);
      });

      // delegate_* 工具只挂给能委派的 agent（§9.3 命名委派）
      if (effectiveDelegationPolicy(agent.delegation).canDelegate) {
        agent.registerTools?.(delegateTools);

        // Runner 在每次 Agent.run 组合提示源；不覆盖用户/delegation 的 inbox 消费。
        agent.runner.setSteeringProvider(async () => {
          const { getRunSessionId } = await import('../../run/run-scope.js');
          const sessionId = getRunSessionId(agent.agent.contextSessionId);
          if (!sessionId) return [];
          const hint = service.renderStatusHint(sessionId);
          // B0/引擎提示范式：engineHint 载体（user 形态），不进 provider system 字段——
          // role:'system' 会被适配层拼进 system 前缀，状态翻转即整段重买（§1 烧缓存实锤）。
          return hint
            ? [
                {
                  role: 'user' as const,
                  content: hint,
                  timestamp: Date.now(),
                  ephemeral: true,
                  metadata: { source: 'engineHint' },
                },
              ]
            : [];
        });
      }
    },
  };

  return runtime;
}

/**
 * 给一组建好的 agent 批量接上委派编排
 *
 * @param agents - 参与委派的 agent
 * @param options - 总线 / store / 限额
 * @returns 委派编排组件；无任何 agent 可委派时返回 undefined
 */
export function wireDelegation(
  agents: DelegatableAgent[],
  options: DelegationRuntimeOptions,
): DelegationRuntime | undefined {
  // 缺省默认可委派（arch/delegation.md §9.2）：只有全部显式关闭才不接线
  const canDelegateAny = agents.some(
    (a) => effectiveDelegationPolicy(a.delegation).canDelegate,
  );
  if (!canDelegateAny) return undefined;

  const runtime = createDelegationRuntime(options);
  for (const a of agents) runtime.attach(a);
  return runtime;
}
