/**
 * run-serve-child — run 实例进程入口（arch/service-topology.md §4「P0b 落地形态」）。
 *
 * 模板：knowledge-serve-child（boot 纯数据交接 + ready 握手 + 优雅关闭）。
 * 通道分工：契约通道 = loopback HTTP（`POST /runs` NDJSON / `POST /control` / `GET /health`）；
 * 宿主通知 = fork IPC（RunHostNotify）。**无常驻触发面**（§5.4 结构性保证）：
 * 本入口不构造 AgentRuntime / TriggerSource / schedule tick 任何组件。
 *
 * 执行宿主装配 = RunAssembly（buildAgent 内核）+ RunHost（挂载/in-flight/退役/准入/审批桥）。
 * 构造顺序与 gateway 同源（provider → 插件宿主 → store → 装配），行为随搬迁冻结。
 */

import { readFileSync, rmSync } from 'node:fs';
import { createServer, type IncomingMessage, type ServerResponse } from 'node:http';
import { join } from 'node:path';
import type { ModelProvider } from '@octopi-agent/core/interfaces/model-provider.js';
import type { AgentEvent } from '@octopi-agent/core/primitives/event-bus.js';
import { DefaultEventBus } from '@octopi-agent/core/primitives/event-bus.js';
import type { AgentDefinition } from '@octopi-agent/engine/harness/shared/types/agent-definition.js';
import {
  mergeEffectPolicy,
  type EffectPolicyConfig,
} from '@octopi-agent/engine';
import type { RunBackendMountSpec } from '@octopi-agent/engine/harness/run/run-host.js';
import { createDelegatedLegHandle } from '@octopi-agent/engine/harness/activation/delegated-run.js';
import { assembleGlobalTools } from '@octopi-agent/engine/integration/tools/assemble.js';
import {
  skillCommandsFromManager,
  loadUserCommandDefs,
} from '@octopi-agent/engine/harness/extension/plugin-ecosystem/commands/index.js';
import { JsonlSessionStore } from '@octopi-agent/engine/integration/storage/jsonl.js';
import { createArchiveHistorySource } from '@octopi-agent/engine/integration/storage/archives/history-source.js';
import { InProcessSessionLock } from '@octopi-agent/engine/harness/run/concurrency/session-lease.js';
import { RunHost } from '@octopi-agent/engine/harness/run/run-host.js';
import type { SessionAwareRunner } from '@octopi-agent/engine/harness/run/runner.js';
import type { DelegationRuntime } from '@octopi-agent/engine/harness/collaboration/delegation/wiring.js';
import { CircuitBreaker } from '@octopi-agent/engine/harness/run/reliability/circuit-breaker.js';
import { PluginManager } from '@octopi-agent/engine/harness/extension/plugin-ecosystem/plugins/manager.js';
import type {
  PluginProviderRecord,
} from '@octopi-agent/engine/harness/extension/plugin-ecosystem/plugins/contribution-registry.js';
import { SessionAclService } from '@octopi-agent/engine/harness/governance/session-acl/service.js';
import { SessionScheduleService } from '@octopi-agent/engine/harness/session/schedules/service.js';
import { ObserverHub } from '@octopi-agent/engine/harness/observability/observer/hub.js';
import {
  createProviderFromConfig,
  createWireDumpSinkFromConfig,
  isPluginProviderUnavailable,
  type PluginProviderUnavailableError,
} from '@octopi-agent/engine/config.js';
import { KnowledgeClient, runTenantClaimProvider } from '@octopi-agent/engine/harness/knowledge/client.js';
import type {
  KnowledgeStateWire,
  RunControlOp,
  RunHostNotify,
  RunStreamEntry,
} from '@octopi-agent/engine/harness/activation/run-protocol.js';
import type { RunRequest } from '@octopi-agent/engine/harness/activation/index.js';
import type { GatewayConfig } from '../types/gateway-config.js';
import { RunAssembly, toolApprovalToRequestInput } from './run-assembly.js';
import { bridgeSessionPanelEvents } from './session-bridge-events.js';
import { makeKnowledgeAdmissionGate } from './gateway.js';

/** boot 文件 = gateway → run 实例的唯一交接面（纯函数数据，可单测锁 hop） */
export interface RunServeBoot {
  octopiHome: string;
  config: GatewayConfig;
  agentDefinitions: Array<Record<string, unknown>>;
  knowledge?: {
    baseUrl?: string;
    token?: string;
    state?: KnowledgeStateWire;
  };
  /** loopback HTTP 鉴权令牌（x-run-serve-token；缺省不鉴权，仅测试回环用） */
  token?: string;
}

function readBody(req: IncomingMessage): Promise<string> {
  return new Promise((resolve, reject) => {
    let data = '';
    req.on('data', (chunk: Buffer) => {
      data += chunk.toString('utf8');
    });
    req.on('end', () => resolve(data));
    req.on('error', reject);
  });
}

function sendJson(res: ServerResponse, status: number, body: unknown): void {
  const payload = JSON.stringify(body);
  res.writeHead(status, { 'content-type': 'application/json' });
  res.end(payload);
}

async function main(): Promise<void> {
  const bootPath = process.argv[2];
  if (!bootPath) {
    throw new Error('run-serve-child: missing boot file argument');
  }
  const bootRaw = readFileSync(bootPath, 'utf8');
  // 读毕即删，先删后解析（m6/F9）：解析失败也不把 provider apiKey + loopback token留在 tmpdir
  rmSync(bootPath, { force: true });
  const boot = JSON.parse(bootRaw) as RunServeBoot;
  const config = boot.config;
  // ops P2：boot 无法携带活守卫（JSON 剥方法）；按 configPath 在本实例锚定，
  // 与 gateway 各自持锚（service-topology §7.3）。console 写经 reattestSecurity 同步。
  if (config.configPath) {
    const { createSecurityIntegrityGuard } = await import(
      '@octopi-agent/engine/harness/agent/config-integrity.js'
    );
    config.securityIntegrity = createSecurityIntegrityGuard({
      configPath: config.configPath,
    });
  }

  // ── 宿主通知出口（fork IPC） ──
  const notify = (n: RunHostNotify): void => {
    // F1：disconnect 后 process.send 仍在但通道已关——直接调用会发未处理
    // 'error' 事件（ERR_IPC_CHANNEL_CLOSED）把优雅关闭打成崩溃。判 connected
    // 并把发送错误吸进回调（关闭路径无上层消费者可回告，进程即将退出）。
    if (process.connected && process.send) {
      process.send({ kind: 'notify', notify: n }, () => undefined);
    } else if (n.type === 'log') {
      console[n.level](n.message);
    }
  };

  // ── 执行宿主装配（与 gateway 构造同源；零触发面组件） ──
  const events = new DefaultEventBus();
  // 会话面板事件（任务 / 日程）+ LLM 观测摘要 → notify（gateway 转 WS/喂 hub；
  // UI 只读实时面板）。判据单源：session-bridge-events——这些事件只发在本地 bus
  //（不经 Runner emitObserved/sink），漏桥的症状是面板要刷新页面才更新。
  // run.scope.llm 同理（MIN-2）：跨进程 LLM 视图（Run 页签 LLM 板）依赖这里转发。
  // 桥是 bus 级、与 agent 无关——**注册一次**（勿挂回 per-agent onBuilt：多 agent
  // 挂载会在同一 bus 叠加 listener，同一事件被转发 N 份）。
  bridgeSessionPanelEvents(
    events,
    (event) => {
      if (!event.sessionId) return;
      notify({ type: 'session_event', sessionId: event.sessionId, event });
    },
    ['run.scope.llm'],
  );
  // session 检索投影收口（P1-1，§3 表：投影单写者=gateway 门面）。本进程直写
  // 会话文件后只发通知（载荷仅 id），gateway 节流补投影；投影可重建非权威（I2），
  // 通知丢失仅滞后检索。run 侧对 sessions.index.db 只读，不写（多进程单写者纪律）。
  const sessionIndexSink: import('@octopi-agent/engine/integration/storage/session-index.js').SessionIndexSink =
    {
      upsertFromSession: async (sessionId: string) => {
        notify({ type: 'session_saved', sessionId });
      },
      remove: async (sessionId: string) => {
        notify({ type: 'session_removed', sessionId });
      },
    };
  // 历史检索端口的 prefilter 消费（只读连同一 index db；写方法不调）。
  // ensureSchema 是幂等 DDL（首建归 gateway）；索引不可用时降级 scan-only（显式 warn）。
  let sessionIndexReader:
    | import('@octopi-agent/engine/integration/storage/session-index.js').SessionIndexBackend
    | undefined;
  try {
    const { createSqliteSessionIndex } = await import(
      '@octopi-agent/engine/integration/storage/session-index.js'
    );
    // MAJ-6：只读打开（不写 WAL、不做 DDL）——sessions.index.db 单写者=gateway 门面
    sessionIndexReader = await createSqliteSessionIndex({
      dbPath: join(boot.octopiHome, 'sessions.index.db'),
      readOnly: true,
    });
  } catch (err) {
    notify({
      type: 'log',
      level: 'warn',
      message: `[RunServe] session index unavailable (scan-only search): ${err instanceof Error ? err.message : String(err)}`,
    });
    sessionIndexReader = undefined;
  }
  const store = new JsonlSessionStore({
    sessionsDir: join(boot.octopiHome, 'sessions'),
    index: sessionIndexSink,
  });
  // MIN-2：updateMetadata 不走 store 的 index 钩子——写后补发通知（投影门面同权）
  const origUpdateMetadata = store.updateMetadata?.bind(store);
  if (origUpdateMetadata) {
    store.updateMetadata = async (sessionId, mutate) => {
      await origUpdateMetadata(sessionId, mutate);
      notify({ type: 'session_saved', sessionId });
    };
  }
  const pluginManager = new PluginManager({
    loadPaths: config.plugins?.loadPaths ?? [],
    ...(config.plugins?.allowList === undefined ? {} : { allowList: config.plugins.allowList }),
    ...(config.plugins?.blockList === undefined ? {} : { blockList: config.plugins.blockList }),
    ...(config.plugins?.entries === undefined ? {} : { entries: config.plugins.entries }),
  });
  // 插件宿主随 run 节点（§10）：发现+导入——工具/钩子贡献在本进程执行。
  // 不 discover 则插件工具/钩子在远程模式下整体失效（fail-loud 不适用：空加载是静默降级）
  const loadedPlugins = await pluginManager.discover();
  if (loadedPlugins.length > 0) {
    notify({
      type: 'log',
      level: 'log',
      message: `[RunServe] plugins loaded: ${loadedPlugins.map((p) => p.id).join(', ')}`,
    });
  }
  const observerHub = new ObserverHub(config.observer);
  const sessionLock = new InProcessSessionLock();
  const sessionAcl = new SessionAclService(config.sessionAcl);
  const sessionSchedules = new SessionScheduleService({
    dbPath: join(boot.octopiHome, 'schedules.db'),
    events,
    ...(config.schedules?.maxOpenPerSession !== undefined
      ? { maxOpenPerSession: config.schedules.maxOpenPerSession }
      : {}),
  });
  // open 但 arm: false：schedule tick/重臂是触发面，只在 gateway（§5.4）。
  // 若此处重臂，到期作业会被本进程空 wakeup 静默消费（记账后点火无人接）。
  await sessionSchedules.open({ arm: false });

  const breakers = new Map<string, CircuitBreaker>();
  const getCircuitBreaker = (name: string): CircuitBreaker => {
    let cb = breakers.get(name);
    if (!cb) {
      cb = new CircuitBreaker({
        failureThreshold: 5,
        recoveryTimeoutMs: 30_000,
        name,
      });
      breakers.set(name, cb);
    }
    return cb;
  };

  const providers = new Map<string, ModelProvider>();
  const resolvePluginProvider = (ref: string): PluginProviderRecord | undefined =>
    pluginManager.resolveProviderFactory(ref);
  // F22 缝补全（对照基线 config-bridge）：wire dump 必须随 provider 构建注入，
  // 否则 P0b 子进程执行路径的 LLM 调用无请求/响应留痕——OP-TOOL-1 裁决物证
  // 恰好在 run 全走子进程后静默缺席（2026-11-11 复现时无响应体可查的直接原因）。
  const wireDump = await createWireDumpSinkFromConfig(config.observability?.llmRequestDump);
  // 跳过表：适配插件未注册的 provider 记原因不装载（爆炸半径收口——单个坏引用不再
  // 炸本 run 的全部 provider）；模型绑定解析到它时按此归因报错
  const skippedProviders = new Map<string, PluginProviderUnavailableError>();
  for (const [name, providerCfg] of Object.entries(config.modelProviders ?? {})) {
    try {
      const provider = await createProviderFromConfig(name, providerCfg, { resolvePluginProvider, wireDump });
      providers.set(name, provider);
      notify({ type: 'log', level: 'log', message: `[RunServe] Registered provider: ${name}` });
    } catch (err) {
      // 「适配插件未注册」= 唯一可跳过情形；其余构造错误照旧 fail-loud（跳过不得演变成通用吞错）
      if (!isPluginProviderUnavailable(err)) throw err;
      skippedProviders.set(name, err);
      notify({
        type: 'log',
        level: 'warn',
        message: `[RunServe] Provider "${name}" not loaded: adaptation plugin "${err.pluginRef}" unavailable (disabled/failed/not installed)`,
      });
    }
  }

  const knowledgeClient = boot.knowledge?.baseUrl
    ? new KnowledgeClient({
        baseUrl: boot.knowledge.baseUrl,
        // KnowledgeClient 要求显式 token；boot 无 token（测试回环）时空串即无鉴权
        token: boot.knowledge.token ?? '',
      })
    : undefined;
  // 租户断言单点（T3b）：run 内锚 run 租户（DEFAULT 兜底），run 外不断言（宿主面）
  knowledgeClient?.setTenantProvider(runTenantClaimProvider());
  let knowledgeState: KnowledgeStateWire = boot.knowledge?.state ?? (knowledgeClient ? 'ready' : 'disabled');

  // skill-state（skill-creator 能力）：与 gateway 共用的生命周期宿主（懒建）
  let skillLifecycleHost:
    | import('./skill-lifecycle-host.js').SkillLifecycleHost
    | undefined;
  // 技能索引冻结存取（设计 §7；无状态，懒建单例）
  let frozenSkillIndexStore:
    | import('@octopi-agent/engine/harness/context/skill-freeze.js').FrozenSkillIndexStore
    | undefined;

  const defs = new Map<string, AgentDefinition>();
  for (const raw of boot.agentDefinitions) {
    const def = raw as unknown as AgentDefinition;
    defs.set(def.id, def);
  }

  /**
   * 生效 effectPolicy.mode 单源计算——attach 声明与委派配置面（A2 预检）同源，
   * 勿在调用点另抄合并逻辑
   */
  const effectiveModeOf = (agentId: string): string =>
    (
      mergeEffectPolicy(
        config.effectPolicy as EffectPolicyConfig | undefined,
        defs.get(agentId)?.effectPolicy,
        {
          agentStandalone: defs.get(agentId)?.effectPolicyStandalone === true,
        },
      )?.mode ?? 'workspace'
    );
  const memoryRestorers = new Map<string, unknown>();

  // ── RunHost（执行核）+ RunAssembly（装配内核）──
  const host: RunHost = new RunHost({
    redispatch: (trigger) => {
      notify({ type: 'redispatch', trigger });
    },
    // 准入闸门闭包 = 单源工厂（gateway 导出；包装形状不再手抄）
    admissionGate: makeKnowledgeAdmissionGate(config.knowledge?.required, () => knowledgeState),
    sessionLock,
    notify,
    providers,
    resolveDefaultModel: (agentId) => {
      const def = defs.get(agentId);
      return def ? { provider: def.model.provider, model: def.model.model } : undefined;
    },
    loadSessionMetadata: async (sessionId) => (await store.load(sessionId))?.metadata,
    compactTargetTokens: config.context?.contextAssembler?.compactTargetTokens,
    onCompactEvent: (e) => {
      // F22 缝（对照基线 gateway buildAgent）：compact 事件不经 Runner emitObserved，
      // 须直采 Hub——但落 **run 节点自己的** ObserverHub（导出槽随 config.observer）。
      // 跨进程 Observer 面缺口已收口：gateway 端 ingestEvent 是**跨进程镜像**（不同
      // 进程各自 buffer，服务各自读口，不双计）——execute 流消费点 + session_event
      // notify 两路喂 gateway hub（同进程重复 ingestEvent 才是双计，勿在本进程加第二路）。
      // 第二缝 = notify('session_event') → gateway WS/store（旧 gatewayBus.emit 的
      // 跨进程形态）✓。data 为剥壳余项（不含 type/sessionId）。
      const { type, sessionId: sid, ...data } = e as {
        type: string;
        sessionId?: string;
      } & Record<string, unknown>;
      const event = {
        type,
        timestamp: Date.now(),
        sessionId: sid ?? '',
        data,
      } as unknown as AgentEvent;
      try {
        observerHub.ingestEvent(event);
      } catch {
        // 观测 fail-open（基线同语义）
      }
      notify({ type: 'session_event', sessionId: event.sessionId ?? '', event });
    },
    buildMountSpec: async (
      _agentId: string,
      definition: Record<string, unknown>,
    ): Promise<RunBackendMountSpec> => {
      const def = definition as unknown as AgentDefinition;
      defs.set(def.id, def);
      return assembly.buildMountSpec(def);
    },
    // 会话写口（写者单点 = 本进程，§3）：append/truncate 的锁语义在 RunHost
    sessionWriter: {
      load: async (sessionId) => (await store.load(sessionId)) ?? undefined,
      save: async (sessionId, session) => store.save(sessionId, session),
      patchMetadata: async (sessionId, updater) => {
        await store.updateMetadata(sessionId, updater as never);
      },
      discardFileUndo: async (sessionId, agentId) => {
        const { discardSessionFileUndo } = await import('@octopi-agent/engine');
        const { getOctopiHome } = await import('@octopi-agent/engine/paths.js');
        return discardSessionFileUndo(
          join(getOctopiHome(), 'sessions'),
          sessionId,
          memoryRestorers.get(agentId) as never,
        );
      },
    },
    // console 受控写署名同步（boot 自建守卫的 reattest 缝；gateway reattestSecurityConfig 转发）
    reattestSecurity: (options) => {
      const guard = config.securityIntegrity;
      if (!guard?.reattest) {
        throw new Error('run-serve-child: security guard not configured (configPath missing)');
      }
      return guard.reattest(options);
    },
  });

  // 委派运行时：进程内单例（首个可委派 agent 构建时创建，close 时 dispose）。
  // 与 gateway ensureDelegationRuntime 同形——逐 agent 新建会让跨 agent 委派解析不到
  // 目标，且每次构建累积送达回执订阅。
  let delegationRuntime: DelegationRuntime | undefined;

  /**
   * 执行腿 runner 面（§9.5 S1 收口）：attach/child-run 不持裸 runner。
   * handle 经 createDelegatedLegHandle → host.startRun（准入闸门 + in-flight
   * 计数 + abort 判据 + 退役可见），目标未挂载即 get-or-mount（/runs 同语义）；
   * 其余成员委托内置 runner（RunnerChildRunPort 只消费 handle）。
   *
   * @param inner - 真实 SessionAwareRunner（非 handle 成员的原型委托目标）
   * @returns 经执行腿路由的 runner 面
   */
  const legRunner = (inner: SessionAwareRunner): SessionAwareRunner =>
    Object.create(inner, {
      handle: {
        value: createDelegatedLegHandle({
          get: (agentId) => host.get(agentId),
          ensureMounted: (agentId, definition) => host.ensureMounted(agentId, definition),
          startRun: (req, signal) => host.startRun(req, signal),
          getDefinition: (agentId) =>
            defs.get(agentId) as unknown as Record<string, unknown> | undefined,
        }),
      },
    }) as SessionAwareRunner;

  // 全局工具面（B1：§10 tool 面随执行节点）：与 daemon 同一装配工厂；
  // ask_user 走跨通道配对（host.askQuestion → notify/control）。
  const documentPort = await (async () => {
    try {
      const { createDocumentPortFromConfig } = await import(
        '@octopi-agent/engine/harness/capabilities/document/index.js'
      );
      return createDocumentPortFromConfig(config.documents);
    } catch {
      return null;
    }
  })();
  const globalTools = await assembleGlobalTools({
    providers,
    sessionHistory: {
      store,
      sessionAcl,
      archiveSource: createArchiveHistorySource({ archivesDir: join(boot.octopiHome, 'archives') }),
      historyScope: 'participated',
      ...(sessionIndexReader === undefined ? {} : { index: sessionIndexReader }),
      resolveAgentMax: () => undefined,
    },
    documentPort,
    octopiHome: boot.octopiHome,
    summary: config.summary,
    imageView: config.imageView,
    levelMap: config.levels,
    webSearch: config.webSearch,
    browser: config.browser,
    requireCredentialBindings: Boolean(config.credentials?.requireBindings),
    allowPrivateNetwork: Boolean(config.security?.network?.allowPrivateNetwork),
    askUser: (question, options, context) =>
      host.askQuestion({
        sessionId: context.sessionId,
        agentId: context.agentId,
        question,
        ...(options === undefined ? {} : { options }),
      }),
    // job_* 工具面（arch/jobs.md §3.6）：跨通道配对回 gateway JobService 执行器
    jobs: {
      call: (action, args, context) => host.callJobTool(action, args, context),
    },
    // send_message 工具面（arch/outbound-messaging.md §1）：跨通道配对回 gateway 发送链
    messaging: {
      call: (action, args, context) => host.callMessageTool(action, args, context),
    },
  });

  const assembly: RunAssembly = new RunAssembly({
    config,
    providers,
    skippedProviders,
    getCircuitBreaker,
    store,
    events,
    getPluginTools: () => pluginManager.getTools(),
    getHookPort: () => pluginManager.getHookPort(),
    globalTools,
    getObserverHub: () => observerHub,
    // 跨进程 Observer 桥：观测专属事件（context.layers.assembled / tool.exec.update 等，
    // 不进 execute 流）→ notify('session_event') 过网线；gateway 侧喂 hub + 重建
    // lastContextLayers（Runner 直采落本进程 hub，gateway hub 靠此桥镜像）
    onObservedEvent: (event) => {
      notify({
        type: 'session_event',
        sessionId: event.sessionId ?? '',
        event,
      });
    },
    getSessionLock: () => sessionLock,
    getSessionAcl: () => sessionAcl,
    getSessionSchedules: () => sessionSchedules,
    getCurrentAgentDefinition: (agentId) => defs.get(agentId),
    getKnowledgeClient: async () => {
      if (!knowledgeClient) {
        throw new Error('not_implemented: run-serve-child knowledge client not configured');
      }
      return knowledgeClient;
    },
    getKnowledgeRuntime: async () => ({ state: knowledgeState }),
    getSkillLifecycle: async (agentId) => {
      // 与 gateway 共用一份宿主实现（skill-state 懒建 + per-agent 缓存）；
      // 审查策略/委托解析与 gateway 同规（resolveReviewDelegation 单一实现）
      const { createSkillLifecycleHost, resolveReviewDelegation } = await import(
        './skill-lifecycle-host.js'
      );
      skillLifecycleHost ??= createSkillLifecycleHost({
        warn: (m) => console.warn(`[RunServeChild] ${m}`),
        getReviewPolicy: (id) =>
          boot.config.agents?.find((a) => a.id === id)?.skillReviewPolicy,
        resolveModel: (id) =>
          resolveReviewDelegation(
            id,
            new Map((boot.config.agents ?? []).map((a) => [a.id, a])),
            providers,
            (m) => console.warn(`[RunServeChild] ${m}`),
          ),
      });
      return skillLifecycleHost.get(agentId);
    },
    getFrozenSkillIndexStore: async () => {
      // sessionsDir 取自本实例 store（与 gateway 同规：路径来源收敛到会话存储）
      frozenSkillIndexStore ??= (
        await import('./skill-lifecycle-host.js')
      ).createFrozenSkillIndexStore({ sessionsDir: store.sessionsDir });
      return frozenSkillIndexStore;
    },
    requestApproval: (input) => host.askApproval(input),
    registerSkillCommands: (agentId, skillManager) => {
      // 命令面归 gateway（UI face），但**发现源**在构建侧：gateway 的启动期扫描只覆盖
      // 启动时存在的 agent，运行期新增/重建 agent 的 skill 命令必须经 commands_registered
      // 下发（否则永远不进 commandRouter——静默缺面）。
      const defs = skillCommandsFromManager(skillManager, (id) => skillManager.load(id));
      const commands = skillManager
        .list()
        .filter((skill) => skill.command)
        .flatMap((skill) => {
          const def = defs.find((d) => d.name === skill.command);
          return def ? [{ definition: def, ref: `skill:${skill.id}` }] : [];
        });
      if (commands.length > 0) {
        notify({ type: 'commands_registered', agentId, commands });
      }
    },
    registerUserCommands: (agentId, commandsDir) => {
      // 同上（用户 commands/*.md）
      const commands = loadUserCommandDefs(commandsDir);
      if (commands.length > 0) {
        notify({ type: 'commands_registered', agentId, commands });
      }
    },
    registerMemoryRestorer: (agentId, restorer) => {
      memoryRestorers.set(agentId, restorer);
    },
    onBuilt: async ({ agent, built }) => {
      // Client Tool 会话可见性：无 live client 的 tool 不进该 session 的 LLM tool 面（快照求值）
      built.agent.setToolVisibilityFilter(host.buildVisibilityPredicate());

      // 委派编排：run 实例内**单** runtime（增量 attach + 停机 dispose）。
      // S1 收口（arch/service-topology.md §9.5）：attach 的 runner 经本进程执行腿
      //（host.startRun：准入闸门 + in-flight 计数 + abort 判据），子 run 对退役判据
      // 可见，不再持裸 runner。
      // 缺省默认开启（registry-types AgentDelegationPolicy）：一律经 effectiveDelegationPolicy
      // 取生效值，勿直接读字段——未声明 delegation 的 agent 同样挂 delegate_*。
      //（P0b S2 迁移时此处误用 `delegation !== undefined` 守卫，把缺省当禁用。）
      const { delegation, traits } = agent;
      {
        const { createDelegationRuntime } = await import(
          '@octopi-agent/engine/harness/collaboration/delegation/wiring.js'
        );
        // 全部构建 agent 都登记（attach 内部才按 canDelegate 决定挂 delegate_* 工具）：
        // callable（可被委派）与 canDelegate（可发起委派）是两回事，收方不被后者挡住。
        // 取舍（评审 F5）：runtime/notify 桥随首个 agent 无条件创建——它是注册表底座；
        // 全局禁用委派时的空转成本可接受，换取「callable-only 目标可被找到」的正确性
        {
          if (!delegationRuntime) {
            // notify 桥（跨进程唤醒链，2026-11-12 断链修复）：本入口不构造
            // AgentRuntime——委派终态 notify 只发本进程 bus 的话无人 dispatch，
            // 父会话永不被唤醒（poll/hint fallback 只在父会话下一次 turn 才出现）。
            // 挂 AgentSignalSource 把 Trigger 出口接 notify('redispatch') 透传回
            // gateway（既有 case → runtime.dispatch → 父 session 队列），补全
            // 「子 agent 完成 → 结果自动返回父对话」。
            const { AgentSignalSource } = await import(
              '@octopi-agent/engine/harness/activation/sources/agent-signal.js'
            );
            const signalBridge = new AgentSignalSource({ events });
            await signalBridge.start((trigger) => {
              notify({ type: 'redispatch', trigger });
            });
            delegationRuntime = createDelegationRuntime({
              events,
              notifyPush: true,
              maxActiveDelegationsPerSession: config.delegation?.maxActiveDelegationsPerSession,
              // 「配置了就能派」（2026-12-11 拍板 A）：全部声明 agent 可解析，
              // 未构建目标派中即 get-or-mount（与 /runs 同语义；挂载触发 onBuilt →
              // attach，persona/生效模式闸/执行腿随后都拿运行态信息）
              listConfiguredAgents: () =>
                [...defs.values()].map((def) => ({
                  id: def.id,
                  name: (def as { name?: string }).name ?? def.id,
                  ...(def.traits === undefined ? {} : { traits: def.traits }),
                  ...(def.tenantId === undefined ? {} : { tenantId: def.tenantId }),
                  ...(def.delegation === undefined ? {} : { delegation: def.delegation }),
                  // A2 预检用（评审 F1）：与 attach 同源计算
                  effectPolicyMode: effectiveModeOf(def.id),
                })),
              ensureAgent: async (agentId) => {
                const def = defs.get(agentId);
                if (!def) return false;
                await host.ensureMounted(agentId, def as unknown as Record<string, unknown>);
                return delegationRuntime?.attached.includes(agentId) ?? false;
              },
            });
          }
          delegationRuntime.attach({
            agentId: agent.id,
            // A2 权限域闸（2026-11-27）：声明生效模式（全局逐键兜底合并，与
            // gateway.getAgentEffectiveMode 同构），供委派闸判沙箱→host
            effectPolicyMode: effectiveModeOf(agent.id),
            agent: built.agent,
            runner: legRunner(built.runner),
            store,
            traits,
            // §8 委派限本租户：目标归属随注册入委派注册表（缺省 = DEFAULT 存量域）
            ...(agent.tenantId === undefined ? {} : { tenantId: agent.tenantId }),
            delegation,
            registerTools: built.registerTools,
          });
          notify({ type: 'log', level: 'log', message: `[RunServe] Delegation wired for agent "${agent.id}" (notify push on: signal bridge → gateway redispatch)` });
        }
      }
    },
  });

  // 插件工具审批桥（与 gateway sink 同一映射；回执经 control 'approvalReply'）
  pluginManager.setToolApprovalSink(async (event, request) =>
    host.askApproval(toolApprovalToRequestInput(event, request)),
  );

  // ── 契约通道：loopback HTTP ──
  const server = createServer((req, res) => {
    void (async () => {
      try {
        if (boot.token !== undefined && req.headers['x-run-serve-token'] !== boot.token) {
          sendJson(res, 401, { ok: false, error: { message: 'run-serve-child: bad token' } });
          return;
        }
        const url = new URL(req.url ?? '/', 'http://127.0.0.1');

        if (req.method === 'GET' && url.pathname === '/health') {
          sendJson(res, 200, {
            ok: true,
            ...(await host.health()),
            // 守卫在位自证（§4.3 健康门跨版本核查：配置有闸而实例 absent → 拒）
            // MIN-13：以「守卫能力在位」为准（recheck 可调），不是对象存在性代理
          securityGuard:
            config.securityIntegrity !== undefined && typeof config.securityIntegrity.recheck === 'function'
              ? 'armed'
              : 'absent',
          });
          return;
        }

        if (req.method === 'POST' && url.pathname === '/smoke') {
          // 冒烟（§4.3）：先把全部声明 agent 装配起来（惰性 mount 的热路径强制走一遍），
          // 再做装配自检；报告自带 ok，消费方据以把健康门
          for (const def of boot.agentDefinitions ?? []) {
            await host.ensureMounted(def.id as string, def);
          }
          sendJson(res, 200, await host.smoke());
          return;
        }

        if (req.method === 'POST' && url.pathname === '/control') {
          const op = JSON.parse(await readBody(req)) as RunControlOp;
          // provider 热重建（评审 B4 深层）：provider 表是本进程 closure 态，不归 RunHost——
          // 在入口特判（与 compact 特判同位），按快照全量重建（boot 注册循环同语义）。
          if (op.type === 'reloadProviders') {
            providers.clear();
            skippedProviders.clear();
            for (const [name, providerCfg] of Object.entries(op.modelProviders)) {
              try {
                const provider = await createProviderFromConfig(name, providerCfg as never, {
                  resolvePluginProvider,
                  wireDump,
                });
                providers.set(name, provider);
                notify({ type: 'log', level: 'log', message: `[RunServe] Reloaded provider: ${name}` });
              } catch (err) {
                // 与 boot 循环同一跳过语义：仅「适配插件未注册」跳过并记录，其余 fail-loud
                if (!isPluginProviderUnavailable(err)) throw err;
                skippedProviders.set(name, err);
                notify({
                  type: 'log',
                  level: 'warn',
                  message: `[RunServe] Provider "${name}" not loaded on reload: adaptation plugin "${err.pluginRef}" unavailable`,
                });
              }
            }
            sendJson(res, 200, { ok: true });
            return;
          }
          // compact 需已挂载执行体；未挂载即经装配懒建（get-or-mount，与 /runs 同语义）
          if (op.type === 'compact' && !host.get(op.agentId)) {
            const def = defs.get(op.agentId);
            if (!def) {
              sendJson(res, 409, {
                ok: false,
                error: { message: `Agent "${op.agentId}" not found` },
              });
              return;
            }
            try {
              await host.ensureMounted(op.agentId, def as unknown as Record<string, unknown>);
            } catch (err) {
              // 与 /runs get-or-mount 对称（m7）：挂载失败 = 同步错误面 → 4xx，不落 500
              sendJson(res, 409, {
                ok: false,
                error: { message: err instanceof Error ? err.message : String(err) },
              });
              return;
            }
          }
          const result = await host.handleControl(op);
          sendJson(res, result.ok ? 200 : 409, result);
          return;
        }

        if (req.method === 'POST' && url.pathname === '/runs') {
          const runReq = JSON.parse(await readBody(req)) as RunRequest;
          // 消息路径 get-or-mount（gateway ensureAgentHandle 同语义）：未挂载即经装配构建+挂载，
          // 并发首建单飞（B1：并发全成功 + 竞态败者回收）。错误表面两形态：同步错 → HTTP 4xx。
          if (!host.get(runReq.agentId)) {
            const def = defs.get(runReq.agentId);
            if (!def) {
              sendJson(res, 409, {
                ok: false,
                error: { message: `Agent "${runReq.agentId}" not found` },
              });
              return;
            }
            try {
              await host.ensureMounted(runReq.agentId, def as unknown as Record<string, unknown>);
            } catch (err) {
              // 挂载失败 = 同步错误面（§4）：4xx，不进流也不落 500（m7）
              sendJson(res, 409, {
                ok: false,
                error: { message: err instanceof Error ? err.message : String(err) },
              });
              return;
            }
          }
          // 错误表面两形态（run-protocol）：同步错（未装载等）→ HTTP 4xx body；
          // 闸门拒/执行错 → 流内 error entry。
          // 客户端断开 → 中止 run（m7）：res close 经 signal 缝取消，不空转到自然结束。
          const clientGone = new AbortController();
          const onClose = (): void => {
            if (!res.writableEnded) clientGone.abort(new Error('run-serve-child: client disconnected'));
          };
          res.on('close', onClose);
          // run 事件归档（P1-3b，Q3=(a)）：execute 流自收打平事件（MAJ-4 修复——
          // 归档与 Hub 的 webPanel/observer 门禁解耦，默认即工作；Hub 富化面随
          // observer 开启另行增强），run 终态经 notify 上行落 <sid>.events.jsonl。
          const collectedEvents: Array<Record<string, unknown>> = [];
          const archiveRunEvents = (sessionId: string): void => {
            try {
              if (collectedEvents.length > 0) {
                notify({ type: 'run_events_archived', sessionId, events: collectedEvents });
              }
            } catch (err) {
              notify({
                type: 'log',
                level: 'warn',
                message: `[RunServe] run events archive failed (timeline not archived): ${err instanceof Error ? err.message : String(err)}`,
              });
            }
          };
          let stream: AsyncIterable<AgentEvent>;
          try {
            stream = host.startRun(runReq, clientGone.signal);
          } catch (err) {
            res.off('close', onClose);
            sendJson(res, 409, {
              ok: false,
              error: { message: err instanceof Error ? err.message : String(err) },
            });
            return;
          }
          res.writeHead(200, { 'content-type': 'application/x-ndjson' });
          // 必须立即刷头：Node 在首次 res.write 前不会把响应头发上 socket，而首个流内
          // 事件（engine.start）要等上下文装配完成——长会话装配可超过网关的 headersTimeout
          // （RUN_STREAM_HEADERS_TIMEOUT_MS 30s，remote-run-backend.ts），网关会把「装配
          // 还在跑」误判成传输失败（run_remote: startRun transport failed (fetch failed)）
          // 并断连→clientGone.abort 中止 run。刷头后该预算只衡量「接上并回响应头」。
          res.flushHeaders();
          // NDJSON 写线程尊重背压（m7）：write false → 等 drain/close；断连后跳过写
          const writeEntry = async (entry: RunStreamEntry): Promise<void> => {
            if (res.destroyed || res.writableEnded) return;
            const line = `${JSON.stringify(entry)}\n`;
            if (res.write(line)) return;
            await new Promise<void>((resolve) => {
              const settle = (): void => {
                res.off('drain', settle);
                res.off('close', settle);
                resolve();
              };
              res.once('drain', settle);
              res.once('close', settle);
            });
          };
          try {
            for await (const event of stream) {
              const { data: _data, ...flat } = event as unknown as Record<string, unknown> & {
                data?: Record<string, unknown>;
              };
              collectedEvents.push({
                type: flat.type,
                timestamp: Date.now(),
                ...(_data ?? {}),
              });
              await writeEntry({ type: 'event', event });
            }
            await writeEntry({ type: 'done' });
          } catch (err) {
            await writeEntry({
              type: 'error',
              error: {
                message: err instanceof Error ? err.message : String(err),
                ...(err instanceof Error && err.name ? { name: err.name } : {}),
              },
            });
          } finally {
            archiveRunEvents(runReq.sessionId);
            res.off('close', onClose);
            res.end();
          }
          return;
        }

        sendJson(res, 404, { ok: false, error: { message: `run-serve-child: no route ${req.method} ${url.pathname}` } });
      } catch (err) {
        // 外层兜底（m7）：流已开始（headersSent）时禁再 writeHead（会抛 → unhandled
        // rejection），只收尾；未发头才回 JSON 错误面
        if (res.headersSent || res.destroyed) {
          res.end();
          return;
        }
        sendJson(res, 500, {
          ok: false,
          error: { message: err instanceof Error ? err.message : String(err) },
        });
      }
    })().catch((err) => {
      // m7：以上全部防线失效时也不许 unhandled rejection（进程级崩面）
      console.error('[RunServe] request handler failed:', err);
    });
  });

  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  const address = server.address();
  if (address === null || typeof address === 'string') {
    throw new Error('run-serve-child: failed to bind loopback port');
  }

  // 优雅关闭：close 消息或 IPC 断连（gateway 崩溃/退出）→ dispose 执行体 → 退出。
  // 断连也走同一出口（m8）：否则 gateway 崩溃后子进程成孤儿常驻。
  let closing = false;
  const shutdown = (): void => {
    if (closing) return;
    closing = true;
    try {
      host.disposeAll();
    } catch {
      // stop 路径 fail-open
    }
    // 委派运行时持有送达回执订阅（events 总线）：停机回收，防订阅闭包残留
    try {
      delegationRuntime?.dispose();
    } catch {
      // stop 路径 fail-open
    }
    delegationRuntime = undefined;
    // schedule 面持 DB 句柄/定时器：显式 dispose（m8），不靠 process.exit 兜底
    try {
      sessionSchedules.dispose();
    } catch {
      // stop 路径 fail-open
    }
    server.close(() => process.exit(0));
    // 兜底：连接悬挂时强退（stop 路径不无限等）
    const t = setTimeout(() => process.exit(0), 5_000);
    t.unref();
  };
  process.on('message', (msg: unknown) => {
    if ((msg as { type?: string })?.type === 'close') shutdown();
  });
  process.on('disconnect', shutdown);

  if (process.connected && process.send) {
    process.send({ type: 'ready', port: address.port }, () => undefined);
  } else {
    // 独立调试模式：无 IPC 时自报端口（boot 文件已在读取后即删）
    console.log(`[RunServe] listening on 127.0.0.1:${address.port}`);
  }
}

main().catch((err) => {
  const message = err instanceof Error ? err.message : String(err);
  // F1 对称面：通道已关时不再 send（避免 unhandled 'error' 事件把启动失败二次炸掉）
  if (process.connected && process.send) {
    process.send({ type: 'error', error: message }, () => undefined);
  }
  console.error('[RunServe] boot failed:', message);
  process.exit(1);
});
