/**
 * Config Bridge — 配置文件到 AgentBuilder 的桥接
 *
 * 将 octopi.json 配置转换为 AgentBuilder 调用，
 * 实现配置文件驱动的新架构初始化。
 *
 * 使用方式：
 * ```ts
 * import { buildFromConfig } from 'octopi-agent';
 *
 * const config = loadConfig('./octopi.json');
 * const agents = await buildFromConfig(config);
 * // agents.get('assistant') → { engine, runner }
 * ```
 */

import type { HarnessConfig, AgentConfig, ContextEngineConfig, NormalizedModelInfo, ModelProviderConfig, NormalizedHarnessConfig } from '../../config.js';
import { getOctopiHome, sharedSkillsDir } from '../../paths.js';
import {
  createProviderFromConfig,
  createWireDumpSinkFromConfig,
  isPluginProviderUnavailable,
  resolveModelConfig,
  wireObservability,
  type PluginProviderUnavailableError,
} from '../../config.js';
import {
  mergeEffectPolicy,
  type EffectPolicyConfig,
} from '../extension/execution-environment/effect-policy.js';
import { SubsystemLoader } from '../collaboration/autonomous-subsystem/loader.js';
import type { SubsystemSpec } from '../collaboration/autonomous-subsystem/types.js';
import { homedir } from 'node:os';
import { resolve, join } from 'node:path';
import type { ModelProvider } from '@octopi-agent/core/interfaces/model-provider.js';
import { AgentBuilder } from './builder.js';
import type { SessionAwareRunner } from '../run/runner.js';
import {
  resolveSecurityConfig,
  shouldAutoLoadSubsystems,
  wireAgentBuilder,
} from './wire-agent-builder.js';

// ── 结果类型 ──

import type { Agent } from '../run/agent/index.js';
import { wireDelegation } from '../collaboration/delegation/wiring.js';

/** SessionStore 形状单点（宿主注入面；Jsonl/InMemory 后端均适配）——三处共用防漂移（评审 F10） */
export type BridgeSessionStore = import('@octopi-agent/core/interfaces/session-store.js').SessionStore<
  import('../session/types.js').SessionData
>;

export interface BuiltAgent {
  agent: Agent;
  runner: SessionAwareRunner;
  agentConfig: AgentConfig;
  runtime?: import('../collaboration/autonomous-subsystem/runtime.js').SubsystemRuntime;
  /**
   * 该 Agent 的事件总线。
   *
   * 跨 agent 的 notify（`arch/delegation.md` §7.1）必须落在**同一条**总线上，
   * 否则 `AgentSignalSource` 收不到；跨 agent 场景请用 `buildFromConfig` 的
   * `options.events` 提供共享总线，或自行 `builder.events(bus)` 注入。
   */
  events: import('@octopi-agent/core/primitives/event-bus.js').EventBus;
  /** SessionStore（委派子 Run 预创建 child session 用；`arch/delegation.md` D7） */
  store: BridgeSessionStore;
  /** Provider 注册表（宿主装配工具面用：summary 档位 fallback 等；与 runner 同源） */
  providers: Map<string, ModelProvider>;
  /** 后置注册工具（`delegate_*` 等运行期才可构造的工具） */
  registerTools: (tools: import('@octopi-agent/core/types.js').RegisteredTool[]) => void;
}

// ── Provider 解析 ──

/**
 * 从配置中创建所有 Provider 实例
 *
 * 返回 provider name → ModelProvider 的映射。
 *
 * @param config - 归一化 Harness 配置
 * @param options - resolvePluginProvider 解析插件 Provider 工厂（models.providers[].plugin）
 */
export async function resolveProviders(
  config: NormalizedHarnessConfig,
  options?: {
    resolvePluginProvider?: (
      ref: string,
    ) => import('../extension/plugin-ecosystem/plugins/contribution-registry.js').PluginProviderRecord | undefined;
    /**
     * 跳过记录收集器：「适配插件未注册」的条目记入此 map（name → 原因），供模型绑定
     * 归因报错。缺省 = 不跳过、照旧抛错（fail-closed 兜底，防调用方漏接线后退化成
     * 误导性 "unknown provider"）。
     */
    skippedProviders?: Map<string, PluginProviderUnavailableError>;
  },
): Promise<Map<string, ModelProvider>> {
  const providers = new Map<string, ModelProvider>();
  // wire dump 是纯观测：未启用时 undefined，启用后 sink 在该层共享（单一写队列 + 单一环形计数）
  const wireDump = await createWireDumpSinkFromConfig(config.observability?.llmRequestDump);

  for (const [name, pc] of Object.entries(config.models?.providers ?? {})) {
    try {
      const provider = await createProviderFromConfig(name, pc as ModelProviderConfig, {
        wireDump,
        ...(options?.resolvePluginProvider === undefined ? {} : { resolvePluginProvider: options.resolvePluginProvider }),
      });
      providers.set(name, provider);
    } catch (err) {
      // 「适配插件未注册」= 唯一可跳过情形：记入收集器继续加载其余条目（用到它的
      // 模型绑定再按记录归因报错）；无收集器时照旧抛错（fail-closed 兜底）
      if (isPluginProviderUnavailable(err) && options?.skippedProviders) {
        options.skippedProviders.set(name, err);
        continue;
      }
      // 其余插件 provider 失败必须 fail-closed：吞掉会让 buildAgent 报误导性的 "unknown provider"，
      // 真实原因（插件注册失败/工厂抛错）不能丢
      if (pc.plugin !== undefined) throw err;
      console.warn(`[ConfigBridge] Failed to create provider "${name}":`, err);
    }
  }

  return providers;
}


// ── 安全配置解析 ──

// ── 子系统加载 ──

/**
 * 按架构文档 4.9 的三级搜索路径加载子系统
 *
 * 搜索顺序（同名覆盖：后加载的覆盖先加载的）：
 * 1. 框架内置: <octopi-bundle>/subsystems/
 * 2. 用户级:   ~/.octopi/subsystems/
 * 3. 项目级:   <project>/.octopi/subsystems/
 */
export async function resolveSubsystemSpecs(projectRoot?: string): Promise<SubsystemSpec[]> {
  const cwd = projectRoot ?? process.cwd();
  const home = homedir();

  // 框架内置：从当前包的 src/subsystems/ 目录加载
  // 在开发环境中是项目根下的 src/subsystems/，发布后是 dist/subsystems/
  const builtinCandidates = [
    resolve(cwd, 'src', 'subsystems'),
    resolve(cwd, 'dist', 'subsystems'),
  ];
  let builtinDir: string | undefined;
  for (const candidate of builtinCandidates) {
    try {
      const { existsSync } = await import('node:fs');
      if (existsSync(candidate)) { builtinDir = candidate; break; }
    } catch { /* ignore */ }
  }

  const userDir = resolve(home, '.octopi', 'subsystems');
  const projectDir = resolve(cwd, '.octopi', 'subsystems');

  const loader = new SubsystemLoader({ builtinDir, userDir, projectDir, npmDir: join(cwd, 'node_modules') });
  const result = await loader.loadAll();

  if (result.errors.length > 0) {
    for (const err of result.errors) {
      console.warn(`[ConfigBridge] Subsystem load error at ${err.path}: ${err.error}`);
    }
  }

  return result.specs;
}

// ── 核心桥接函数 ──

/**
 * 从配置构建所有 Agent
 *
 * 读取 HarnessConfig，为每个 agent 创建 AgentBuilder 并构建。
 * 共享的 Provider 和 Store 在 agent 之间复用。
 *
 * @param config - 完整配置
 * @returns agent id → BuiltAgent 的映射
 */
export async function buildFromConfig(
  config: NormalizedHarnessConfig,
  options?: BuildFromConfigOptions,
): Promise<Map<string, BuiltAgent>> {
  const flatModels: NormalizedModelInfo[] = config.flatModels ?? [];
  // 1. 解析共享资源（跳过记录随 shared 下行，模型绑定解析用它归因）
  const skippedProviders = new Map<string, PluginProviderUnavailableError>();
  const providers = await resolveProviders(config, {
    ...(options?.resolvePluginProvider === undefined ? {} : { resolvePluginProvider: options.resolvePluginProvider }),
    skippedProviders,
  });
  const securityConfig = resolveSecurityConfig(config);
  const budgetConfig = config.budgetPolicy;
  const runGuardConfig = config.runGuard;
  const contextEngineConfig = config.contextEngine;
  const contextAssemblerConfig = config.context?.contextAssembler;
  const constitutionConfig = config.context?.constitution;

  // 2. 加载子系统（三级搜索路径）
  const subsystemSpecs = await resolveSubsystemSpecs();

  // 3. 为每个 agent 构建（onlyAgents 收窄 = B2 拍板「只构所需 agent」：坏绑定的无关
  //    agent 不再拖垮目标 run；委派目标经 ensureAgent 惰性挂载按需补建）
  const agents = new Map<string, BuiltAgent>();
  // shared 供构建循环与委派惰性挂载钩子共用（同一构建语义，勿复制）
  const shared = {
    providers,
    skippedProviders,
    securityConfig,
    budgetConfig,
    runGuardConfig,
    contextEngineConfig,
    contextAssemblerConfig,
    constitutionConfig,
    memoryConfig: config.memory,
    cognitionConfig: config.cognition,
    wisdomConfig: config.wisdom,
    flatModels,
    levelMap: config.levelMap,
    modelsConfig: config.models,
    subsystemSpecs,
    subsystemAuditDir: config.subsystems?.auditDir,
    subsystemAllowlist: config.subsystems?.allowlist,
    subsystemDenylist: config.subsystems?.denylist,
    toolIsolation: config.toolIsolation,
    effectPolicy: config.effectPolicy,
    sessionIdleExpiryMs: config.session?.idleExpiryMs,
    modelCallConfig: config.modelCall,
    concurrencyConfig: config.concurrency,
    observabilityConfig: config.observability,
    runnerConfig: options?.runnerConfig,
    store: options?.store,
  };
  const onlySet = options?.onlyAgents === undefined ? undefined : new Set(options.onlyAgents);

  for (const agentConfig of config.agents) {
    if (onlySet !== undefined && !onlySet.has(agentConfig.id)) continue;
    try {
      const built = await buildAgent(agentConfig, shared);
      agents.set(agentConfig.id, built);
    } catch (err) {
      console.error(`[ConfigBridge] Failed to build agent "${agentConfig.id}":`, err);
      throw err;
    }
  }

  // 4. 委派编排（arch/delegation.md §7/§14）
  //    只有存在 agent 声明 delegation 策略时才接线；接线失败不阻断 agent 构建。
  if (options?.delegation !== false) {
    try {
      // 惰性挂载钩子（get-or-mount，与 run-serve-child 同语义）：onlyAgents 收窄后
      // 委派到未构建目标时按需构建并 attach；构建失败收口 false（service 判
      // build_failed，绝不派给跑不起来的目标）——坏目标只砸那一次委派
      let delegationRuntime: import('../collaboration/delegation/wiring.js').DelegationRuntime | undefined;
      const ensureAgent = async (agentId: string): Promise<boolean> => {
        const agentConfig = config.agents.find((a) => a.id === agentId);
        if (!agentConfig) return false;
        if (!agents.has(agentId)) {
          try {
            agents.set(agentId, await buildAgent(agentConfig, shared));
          } catch (err) {
            console.warn(`[ConfigBridge] lazy build for delegation target "${agentId}" failed:`, err);
            return false;
          }
        }
        const built = agents.get(agentId)!;
        delegationRuntime?.attach({
          agentId,
          agent: built.agent,
          runner: built.runner,
          store: built.store,
          traits: agentConfig.traits,
          delegation: agentConfig.delegation as never,
          registerTools: built.registerTools,
        });
        return delegationRuntime?.attached.includes(agentId) ?? false;
      };
      delegationRuntime = wireDelegation(
        config.agents
          .filter((agentConfig) => agents.has(agentConfig.id))
          .map((agentConfig) => {
            const built = agents.get(agentConfig.id)!;
            return {
              agentId: agentConfig.id,
              agent: built.agent,
              runner: built.runner,
              store: built.store,
              traits: agentConfig.traits,
              delegation: agentConfig.delegation as never,
              registerTools: built.registerTools,
            };
          }),
        {
          events: options?.events,
          maxActiveDelegationsPerSession: config.delegation?.maxActiveDelegationsPerSession,
          ensureAgent,
          // 配置声明面（「配置了就能派」）：available_targets 不因 onlyAgents 收窄缺人；
          // effectPolicyMode 与 attach 同源推导（mergeEffectPolicy 单源，勿手抄合并）
          listConfiguredAgents: () =>
            config.agents.map((agentConfig) => ({
              id: agentConfig.id,
              traits: agentConfig.traits ?? [],
              ...(agentConfig.delegation === undefined ? {} : { delegation: agentConfig.delegation as never }),
              effectPolicyMode:
                mergeEffectPolicy(config.effectPolicy as EffectPolicyConfig | undefined, agentConfig.effectPolicy, {
                  agentStandalone: false,
                })?.mode ?? 'workspace',
            })),
        },
      );
    } catch (err) {
      console.warn('[ConfigBridge] delegation wiring skipped:', err);
    }
  }

  return agents;
}

/**
 * 构建单个 Agent
 */
async function buildAgent(
  agentConfig: AgentConfig,
  shared: {
    providers: Map<string, ModelProvider>;
    /** 跳过记录（适配插件未注册的 provider → 原因）；绑定解析缺失时用它归因 */
    skippedProviders?: ReadonlyMap<string, PluginProviderUnavailableError>;
    securityConfig?: import('@octopi-agent/core/security-guard.js').SecurityGuardConfig;
    budgetConfig?: import('../../config.js').BudgetPolicyJsonConfig;
    runGuardConfig?: import('../../config.js').RunGuardJsonConfig;
    contextEngineConfig?: ContextEngineConfig;
    contextAssemblerConfig?: import('../../config.js').ContextAssemblerConfig;
    constitutionConfig?: import('../../config.js').ConstitutionConfig;
    memoryConfig?: import('../../config.js').HarnessConfig['memory'];
    cognitionConfig?: import('../../config.js').HarnessConfig['cognition'];
    wisdomConfig?: import('../../config.js').HarnessConfig['wisdom'];
    flatModels: NormalizedModelInfo[];
    levelMap?: import('../../config.js').LevelMap;
    modelsConfig?: import('../../config.js').ModelsConfig;
    subsystemSpecs?: SubsystemSpec[];
    subsystemAuditDir?: string | false;
    subsystemAllowlist?: string[];
    subsystemDenylist?: string[];
    toolIsolation?: import('../../config.js').HarnessConfig['toolIsolation'];
    effectPolicy?: import('../../config.js').HarnessConfig['effectPolicy'];
    sessionIdleExpiryMs?: number;
    modelCallConfig?: import('../../config.js').ModelCallConfig;
    concurrencyConfig?: import('../../config.js').HarnessConfig['concurrency'];
    observabilityConfig?: import('../../config.js').HarnessConfig['observability'];
    /** 宿主注入的 Runner 附加配置（ops P2 securityIntegrity / opsAuditPath 等） */
    runnerConfig?: import('../run/runner.js').SessionAwareRunnerConfig;
    /** 跨 agent 共享的 SessionStore（宿主注入；缺省 = 各自 InMemorySessionStore） */
    store?: BridgeSessionStore;
  },
): Promise<BuiltAgent> {
  const builder = new AgentBuilder();
  if (shared.runnerConfig) builder.runnerConfig(shared.runnerConfig);
  // 会话持久面由宿主决定（README 契约：buildFromConfigFile 不替你选会话存储）。
  // 注入同一实例 = 多 agent 共享会话真相源（与 gateway createDefaultStore 同规）；
  // 不注入保持库层缺省 InMemorySessionStore。
  if (shared.store) builder.store(shared.store);

  // 解析主模型 provider（宿主可在此包装 circuit breaker；config-bridge 用原始 provider）
  const resolvedModel = resolveModelConfig(agentConfig.model, shared.flatModels);
  const provider = shared.providers.get(resolvedModel.provider);
  if (!provider) {
    // 跳过记录归因：真实原因（适配插件未注册）优先于误导性的 "unknown provider"
    const skipped = shared.skippedProviders?.get(resolvedModel.provider);
    if (skipped) {
      throw new Error(
        `Agent "${agentConfig.id}" references provider "${resolvedModel.provider}" which was not loaded: ` +
        `adaptation plugin "${skipped.pluginRef}" is not registered (disabled, failed, or not installed). ` +
        `Re-enable the plugin and restart, or remove the plugin key and configure the generic api.`,
      );
    }
    throw new Error(
      `Agent "${agentConfig.id}" references unknown provider "${resolvedModel.provider}". ` +
      `Available: ${Array.from(shared.providers.keys()).join(', ') || '(none)'}`
    );
  }

  // E2 run 准入不在此层：执法在 gateway 派发面（remoteExecute，registry/可信主体/
  // agent 来源齐备处；评审 M1/M2/M3 修本）。库嵌入直调 agent.run 不执法（无 registry）。
  await wireAgentBuilder(builder, {
    model: provider,
    agentId: agentConfig.id,
    // 转换记录账本持久面（评审 F4）：sessionsDir 穿到引擎工厂；缺省时引擎为
    // 进程内存 store（首条记录有一次性告警，不静默）
    extraRunnerConfig: shared.runnerConfig?.sessionsDir
      ? { sessionsDir: shared.runnerConfig.sessionsDir }
      : undefined,
    workspace: agentConfig.workspace,
    // legacy：string persona 等价 home（config-bridge 显式决定，不进 wire 隐式规则）
    home:
      agentConfig.home ??
      (typeof agentConfig.persona === 'string' ? agentConfig.persona : undefined),
    persona: agentConfig.persona,
    skillDirectory: agentConfig.skillDirectory,
    // 公共技能层（双层发现：共享层先扫、agent 层同名赢）；与 run-assembly 同规
    skillSharedDirectory: sharedSkillsDir(getOctopiHome()),
    skills: agentConfig.skills,
    tools: agentConfig.tools,
    maxSessionRights: agentConfig.maxSessionRights,
    // 逐键兜底（2026-11-26 拍板）：agent 写了的键赢、没写的键跟宿主默认；
    // transactionRoots 并集（宿主根 + agent 追加根）
    effectPolicy:
      mergeEffectPolicy(shared.effectPolicy, agentConfig.effectPolicy, {
        // config 面 agent 无 MAJ-5 派生标记（resolveAgentDefinition 不挑该字段，
        // registry 租户 agent 不走本路径）——恒为 undefined，兜底照旧
        agentStandalone: (agentConfig as { effectPolicyStandalone?: boolean }).effectPolicyStandalone === true,
      }) ?? undefined,
    toolIsolation: shared.toolIsolation,
    sessionIdleExpiryMs: shared.sessionIdleExpiryMs,
    modelCallTimeouts: shared.modelCallConfig,
    providers: shared.providers,
    levelMap: shared.levelMap,
    modelsConfig: shared.modelsConfig,
    contextEngineConfig: shared.contextEngineConfig,
    contextAssemblerConfig: shared.contextAssemblerConfig,
    constitutionConfig: shared.constitutionConfig,
    memoryConfig: shared.memoryConfig,
    cognitionConfig: shared.cognitionConfig,
    wisdomConfig: shared.wisdomConfig,
    securityConfig: shared.securityConfig,
    budgetConfig: shared.budgetConfig,
    runGuardConfig: shared.runGuardConfig,
    subsystemSpecs: shared.subsystemSpecs,
    subsystemAuditDir: shared.subsystemAuditDir,
    subsystemAllowlist: shared.subsystemAllowlist,
    subsystemDenylist: shared.subsystemDenylist,
    concurrencyConfig: shared.concurrencyConfig,
  });

  // ── 观测装配（F3/D5）：observability 配置 → trace 落盘 + 采集意图 ──
  await wireObservability(builder, shared.observabilityConfig, { filePrefix: agentConfig.id });

  // ── Build ──
  const built = await builder.build({
    autoLoadSubsystems: shouldAutoLoadSubsystems(shared),
  });

  // 子系统运行时依赖（modelProvider / memoryStore / …）统一在 AgentBuilder.build 内注入；
  // 此处不重复 register，避免两路径出现第二套接线清单。
  const agent = built.agent;
  const runner = built.runner;

  return {
    agent,
    runner,
    agentConfig,
    runtime: built.runtime,
    events: built.events,
    store: built.store,
    providers: shared.providers,
    registerTools: built.registerTools,
  };
}

/**
 * 快捷函数：从配置文件路径构建
 *
 * @remarks 文件 IO / `loadConfig` 属于套件侧（arch/npm-package-split.md §10.3）。
 * 根包 `octopi` 提供 `buildFromConfigFile`；库嵌入请用 {@link buildFromConfig}。
 */

/**
 * `buildFromConfig` 可选项
 *
 * @remarks 定义置于文件尾亦生效（TS interface 提升）；保持单点定义。
 */
export interface BuildFromConfigOptions {
  /**
   * 跨 agent **共享**的事件总线。
   *
   * 委派 notify（`arch/delegation.md` §7.1）必须落在 `AgentSignalSource`
   * 所监听的同一条总线上；多 agent 场景请传入共享总线。
   * 缺省 = 各用自己 builder 建的总线，此时 **notify 不接线**（poll 通道仍可用）。
   */
  events?: import('@octopi-agent/core/primitives/event-bus.js').EventBus;
  /**
   * 委派编排开关。缺省 = 只要有 agent 声明 `delegation` 策略就接线。
   */
  delegation?: boolean;
  /**
   * 构建收窄（B2 拍板「只构所需 agent」）：仅构建列出的 agent；坏绑定的无关
   * agent 不再拖垮目标 run。委派目标经 `ensureAgent` 惰性挂载按需补建——
   * 缺省（undefined）= 全量构建（既有语义不变）。
   */
  onlyAgents?: readonly string[];
  /**
   * 宿主注入的 Runner 附加配置（浅合并进每个 agent）。
   * ops P2：`securityIntegrity`（安全配置漂移守卫）与 `opsAuditPath` 走此通道。
   */
  runnerConfig?: import('../run/runner.js').SessionAwareRunnerConfig;
  /**
   * 插件 Provider 工厂解析（`models.providers[].plugin`）；未注入时插件 provider 创建 fail-loud。
   */
  resolvePluginProvider?: (
    ref: string,
  ) => import('../extension/plugin-ecosystem/plugins/contribution-registry.js').PluginProviderRecord | undefined;
  /**
   * 跨 agent **共享**的 SessionStore（会话持久面）。
   *
   * 缺省 = 各 builder 的 `InMemorySessionStore`（库层嵌入缺省）——会话存储由
   * 宿主自选（README「buildFromConfigFile 不替你选会话存储」契约）。CLI runtime
   * / gateway 等常驻宿主应注入 `JsonlSessionStore` @ `OCTOPI_HOME/sessions`
   * （AGENTS.md 运行时布局：唯一 runtime Session 后端）。
   */
  store?: BridgeSessionStore;
}
