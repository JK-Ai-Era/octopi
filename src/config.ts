/**
 * 配置系统 — 文件 IO + Gateway 映射（根入口）
 *
 * 类型与工厂在 `@octopi-agent/engine/config.js`；本文件保留 loadConfig / toGatewayConfig。
 * 配置文件查找：-c 指定路径 → ./octopi.json → ~/.octopi/octopi.json
 */
export * from '@octopi-agent/engine/config.js';

import type { AgentDefinition } from '@octopi-agent/engine/harness/shared/types/agent-definition.js';
import type { GatewayConfig } from '@octopi-agent/gateway/types/gateway-config.js';
import type {
  NormalizedHarnessConfig,
  ModelsConfig,
} from '@octopi-agent/engine/config.js';
import { flattenModels, resolveModelConfig } from '@octopi-agent/engine/config.js';
import { isSecurityBoundaryKey } from '@octopi-agent/engine/harness/agent/config-integrity.js';
import { validateConfigOrThrow } from './config-schema.js';
import { applyLegacyBudget, applyLegacyPluginConfigs, applyRemovedAttachmentKeys, applyRemovedKeys, detectConfigMigrations } from './config-migrations.js';
import { detectUnknownConfigKeys } from './config-schema/unknown-keys.js';
import { detectRemoteIgnoredKnowledgeKeys, detectUnwiredConfigKeys } from './config-schema/unwired-keys.js';
import { expandEnvPlaceholders as expandEnvPlaceholdersShared, loadOctopiEnvFile } from '@octopi-agent/engine/config-admin/env.js';
import { resolveCredentialRefSync } from '@octopi-agent/engine/harness/governance/credentials/vault-ref.js';
import { getOctopiHome } from './init.js';
import { readFileSync, existsSync } from 'node:fs';
import { resolve } from 'node:path';



/**
 * `${ENV_VAR}` / `${ENV_VAR:-default}` 占位符展开（loadConfig 与 FileConfigService 共用）
 *
 * @param fileContent - 配置文件原始文本
 * @returns 展开后的文本
 */
export function expandEnvPlaceholders(
  fileContent: string,
  opts?: { resolveCredentialRef?: (name: string) => string },
): string {
  return expandEnvPlaceholdersShared(fileContent, opts);
}

/**
 * 配置迁移（loadConfig 与 FileConfigService 共用）：旧字段显式告警 + 内存迁移
 *
 * @param raw - 已展开占位符的配置对象（就地迁移）
 */
export function applyConfigMigrations(raw: Record<string, unknown>): void {
  if (!raw || typeof raw !== 'object') return;
  for (const finding of detectConfigMigrations(raw)) {
    const hint = finding.hint ? ` ${finding.hint}` : '';
    console.warn(`[config] ${finding.message}.${hint}`);
  }
  // 运行时内存迁移：legacy budget → budgetPolicy（丢弃 spend/soft）。
  // 注意语义：loadConfig 是 warn-only（supervisor 等不重写内容，见 doctor 测试锚），
  // 与 config-migrations.applyConfigMigrations（doctor --fix 的全量 apply）不同。
  applyLegacyBudget(raw);
  if ('budget' in raw) {
    delete raw.budget;
  }
  // v0.98.16 删除键：`gateway` 是 .strict()、`session` 已收紧为显式 schema——存量配置
  // 若仍带这些键会校验失败。此处内存搬进 _legacy（不落盘；落盘走 doctor --fix）。
  // 告警已由上方 detectConfigMigrations 的 CFG011 finding 打印。
  applyRemovedKeys(raw);
  // v0.98.18 附件配置收口：废弃键原值保留在 _legacy，运行时不落盘。
  applyRemovedAttachmentKeys(raw);
  // Legacy business config was not wired; preserve explicit disable without inventing enablement.
  applyLegacyPluginConfigs(raw);
}

/**
 * 解析配置文件绝对路径（loadConfig 与 buildFromConfigFile 共用单一查找优先级）。
 *
 * 查找优先级：1. 明确指定的路径 2. 当前目录 ./octopi.json 3. OCTOPI_HOME/octopi.json。
 *
 * @param configPath - 显式路径（可空）
 * @returns 配置文件绝对路径
 * @throws 找不到配置文件
 */
export function resolveConfigFilePath(configPath?: string): string {
  if (configPath) {
    const explicit = resolve(configPath);
    if (!existsSync(explicit)) {
      throw new Error(`Config file not found: ${explicit}`);
    }
    return explicit;
  }
  if (existsSync(resolve('./octopi.json'))) return resolve('./octopi.json');
  const homeConfig = resolve(getOctopiHome(), 'octopi.json');
  if (existsSync(homeConfig)) return homeConfig;
  throw new Error(
    `Config file not found. Searched:\n` +
    `  1. ${resolve('./octopi.json')}\n` +
    `  2. ${homeConfig}\n\n` +
    `Run 'octopi init' to create a new configuration.`
  );
}

export function loadConfig(configPath?: string): NormalizedHarnessConfig {
  // .env 先于 ${ENV} 展开加载（env.ts 时机约束）；进程树经 process.env 继承，子进程无需各自加载
  loadOctopiEnvFile(getOctopiHome());

  const filePath = resolveConfigFilePath(configPath);

  console.log(`[config] Loading config from ${filePath}`);

  const fileContent = readFileSync(filePath, 'utf-8');

  const expanded = expandEnvPlaceholders(fileContent, {
    // `${cred:NAME}` 凭证库引用（渠道 apiKey 等资源级密钥；env 占位符行为不变）
    resolveCredentialRef: (name) => resolveCredentialRefSync(getOctopiHome(), name),
  });

  const raw = JSON.parse(expanded) as Record<string, unknown>;

  // 旧字段静默失效会很难排查：显式告警（写回落盘见 octopi doctor --fix）
  applyConfigMigrations(raw);
  // 未知键告警（P3）：启动不拒（存量兼容），写回路径另行 fail-loud（见 config-service）
  const unknownKeys = detectUnknownConfigKeys(raw);
  if (unknownKeys.length > 0) {
    console.warn(
      `[config] 未知配置键（将被忽略）：${unknownKeys.join(', ')} —— 建议修正；WebUI 保存路径会拒绝这类 typo`,
    );
  }
  // 死键不冒充安全（§9，v0.48 security.preset 教训）：安全边界域的未知键不是 typo——
  // 它可能正被当成安全闸使用（闸门恒为假），启动即拒而非告警（fail-loud）；
  // 其余未知键维持 warn（存量兼容）。修复 = 删键或改用 schema 在册键。
  const deadSecurityKeys = unknownKeys.filter((k) => isSecurityBoundaryKey(k));
  if (deadSecurityKeys.length > 0) {
    throw new Error(
      `config_unknown_security_key: ${deadSecurityKeys.join(', ')} — unknown key inside the security boundary (effectPolicy/security/agents/plugins/deploy surfaces); a dead key must never stand in for a live gate — remove it or use a schema-known key`,
    );
  }
  // 已声明但未接线键告警：合法但配置了不生效——不告警等于默许静默失效（见 docs/KNOWN-ISSUES.md）
  const unwiredKeys = detectUnwiredConfigKeys(raw);
  if (unwiredKeys.length > 0) {
    console.warn(
      `[config] 以下配置键暂不生效（已声明但无消费方；session.* 附加键可能是拼写错误）：${unwiredKeys.join(', ')} —— 详见 docs/KNOWN-ISSUES.md`,
    );
  }
  // 条件性未接线：非本地托管 Knowledge Service 时调参键无消费方——同样不得静默
  const remoteIgnoredKnowledge = detectRemoteIgnoredKnowledgeKeys(raw);
  if (remoteIgnoredKnowledge.length > 0) {
    console.warn(
      `[config] Knowledge Service 非本地托管（manageLocal=false），以下调参键不生效（远程 Service 由其自身部署配置）：${remoteIgnoredKnowledge.join(', ')}`,
    );
  }

  // Zod schema 校验（结构化错误信息）；路径归一化（`~` 展开）已由校验出口后置完成
  const config = finalizeNormalizedConfig(validateConfigOrThrow(raw));

  return config;
}

/**
 * 校验输出 → 归一化配置（loadConfig 与 normalizeConfigRaw 共用收尾）
 *
 * @param validated - validateConfigOrThrow 的输出
 * @returns 补齐 flatModels / levelMap 的归一化配置
 */
function finalizeNormalizedConfig(validated: unknown): NormalizedHarnessConfig {
  const config = validated as NormalizedHarnessConfig;
  config.flatModels = flattenModels(config.models as ModelsConfig);

  // 提取 models.level 到顶层 levelMap（方便下游直接使用）
  const modelsConfig = config.models as ModelsConfig;
  if (modelsConfig.level) {
    config.levelMap = modelsConfig.level;
  }
  return config;
}

/**
 * 快捷函数：从配置文件路径构建 Agent（IO 在根包，见 arch/npm-package-split.md §10.3）
 *
 * @param configPath - 配置文件路径；未指定时按 cwd → OCTOPI_HOME 查找
 * @param options - `config`：调用方已解析的配置（单次解析，避免重复告警与 TOCTOU 双配置）；
 *   `store`：宿主注入的跨 agent 共享 SessionStore（本函数**不替你选**会话存储——
 *   README 契约；缺省 = 各 builder 的 InMemorySessionStore）
 * @returns agentId → BuiltAgent
 */
export async function buildFromConfigFile(
  configPath?: string,
  options?: {
    config?: ReturnType<typeof loadConfig>;
    store?: import('@octopi-agent/engine/harness/agent/config-bridge.js').BridgeSessionStore;
    /** 构建收窄（B2 拍板）：仅构建列出的 agent；缺省全量 */
    onlyAgents?: readonly string[];
  },
): Promise<Map<string, import('@octopi-agent/engine/harness/agent/config-bridge.js').BuiltAgent>> {
  const { buildFromConfig } = await import('@octopi-agent/engine/harness/agent/config-bridge.js');
  const { createSecurityIntegrityGuard } = await import(
    '@octopi-agent/engine/harness/agent/config-integrity.js'
  );
  const filePath = resolveConfigFilePath(configPath);
  const config = options?.config ?? loadConfig(filePath);
  const { getOctopiHome } = await import('@octopi-agent/engine/paths.js');
  const { join } = await import('node:path');
  // ops P2 §4.3/§8.4：启动期锚定安全字段指纹（取 raw 文件切面，与复核同口径——
  // 展开 ${VAR} 后的值与文件字面不同，混用会永久误报漂移）。run 起点复核，漂移拒新 run；
  // 受控写通道（console 管理面）经 guard.reattest 署名重锚定。
  return buildFromConfig(config, {
    runnerConfig: {
      securityIntegrity: createSecurityIntegrityGuard({ configPath: filePath }),
      // 转换记录账本持久面（评审 F4）：CLI/库嵌入路径同样落 sessions/<sid>/transform，
      // 不得静默降级为进程内存（压缩产物重启即回填）
      sessionsDir: join(getOctopiHome(), 'sessions'),
    },
    // 插件 provider：与 daemon 同语义——按配置发现插件后注入工厂解析器
    ...(await resolvePluginProviderOption(config)),
    // 宿主会话持久面透传（不代选：缺省仍是 InMemory，README 契约不变）
    ...(options?.store ? { store: options.store } : {}),
    // 构建收窄透传（B2 拍板「只构所需 agent」）
    ...(options?.onlyAgents === undefined ? {} : { onlyAgents: options.onlyAgents }),
  });
}

/**
 * 按配置发现插件，产出 `resolvePluginProvider` 注入项（daemon / buildFromConfigFile / health 共用）。
 *
 * 发现遵守 plugins.allowList / blockList / entries 启停（与 Gateway 同一语义）。
 * 无 loadPaths **且**无出厂插件目录时才跳过发现，返回空对象——出厂插件随包
 * 分发（dist/plugins/），零 loadPaths 也可能有待发现的出厂贡献。
 *
 * @param config - 归一化配置（读取 plugins 段）
 * @returns 可展开进 BuildFromConfigOptions 的对象
 */
export async function resolvePluginProviderOption(
  config: NormalizedHarnessConfig,
): Promise<{ resolvePluginProvider?: (ref: string) => import('@octopi-agent/engine/harness/extension/plugin-ecosystem/plugins/contribution-registry.js').PluginProviderRecord | undefined }> {
  const loadPaths = config.plugins?.loadPaths ?? [];
  const { factoryPluginsRoot } = await import(
    '@octopi-agent/engine/harness/extension/plugin-ecosystem/plugins/loader.js'
  );
  if (loadPaths.length === 0 && factoryPluginsRoot() === null) return {};
  const { PluginManager } = await import(
    '@octopi-agent/engine/harness/extension/plugin-ecosystem/plugins/manager.js'
  );
  const manager = new PluginManager({
    loadPaths,
    ...(config.plugins?.allowList === undefined ? {} : { allowList: config.plugins.allowList }),
    ...(config.plugins?.blockList === undefined ? {} : { blockList: config.plugins.blockList }),
    ...(config.plugins?.entries === undefined ? {} : { entries: config.plugins.entries }),
  });
  await manager.discover();
  return { resolvePluginProvider: (ref: string) => manager.resolveProviderFactory(ref) };
}



/**
 * raw 配置对象（未展开 `${ENV}`）→ 归一化配置（与 loadConfig 同一管线：展开 → 迁移 → 校验）
 *
 * 供配置热更的 agentDefFactory 复用；保证热更解析与启动解析同规。
 *
 * @param raw - raw 配置对象（占位符未展开）
 * @returns 归一化配置（含 flatModels 等解析产物）
 * @throws 校验失败抛错（fail-loud）
 */
export function normalizeConfigRaw(raw: Record<string, unknown>): NormalizedHarnessConfig {
  const expanded = JSON.parse(expandEnvPlaceholders(JSON.stringify(raw))) as Record<string, unknown>;
  applyConfigMigrations(expanded);
  return finalizeNormalizedConfig(validateConfigOrThrow(expanded));
}

/**
 * 单 agent 配置项 → AgentDefinition（toGatewayConfig 与配置热更共用）
 *
 * @param ac - agents[] 原始条目（已过校验）
 * @param config - 归一化配置（提供 flatModels / defaults 解析 model 引用）
 * @returns AgentDefinition（注册表条目形态）
 */
export function resolveAgentDefinition(
  ac: NormalizedHarnessConfig['agents'][number],
  config: NormalizedHarnessConfig,
): AgentDefinition {
  return {
    id: ac.id,
    home: ac.home ?? (typeof ac.persona === 'string' ? ac.persona : ''),
    workspace: ac.workspace,
    persona: typeof ac.persona === 'object'
      ? { name: ac.persona.name ?? ac.id, description: ac.persona.description ?? '', systemPrompt: ac.persona.systemPrompt }
      : { name: ac.id, description: '', systemPrompt: '' },
    // tools 缺省 = 不允许任何工具（fail-closed；向导会显式写 `*`）。
    // denyCapabilities 必须透传：漏抄即安全收紧项静默丢失（配置里写了但不生效）。
    tools: ac.tools
      ? {
          allow: ac.tools.allow ?? [],
          deny: ac.tools.deny ?? [],
          ...(ac.tools.denyCapabilities !== undefined
            ? { denyCapabilities: ac.tools.denyCapabilities }
            : {}),
        }
      : { allow: [], deny: [] },
    model: resolveModelConfig(ac.model, config.flatModels, config.defaults, config.levelMap),
    skillDirectory: ac.skillDirectory,
    skills: ac.skills,
    skillReviewPolicy: ac.skillReviewPolicy,
    skillReviewAgent: ac.skillReviewAgent,
    channelBindings: ac.channelBindings,
    maxSessionRights: ac.maxSessionRights,
    knowledge: ac.knowledge,
    effectPolicy: ac.effectPolicy,
    // 委派（arch/delegation.md §9.2）：特质标签 + 委派策略。
    // 刻意显式列出——此对象字面量是 CLI→Gateway 的边界，漏字段即静默丢配置。
    traits: ac.traits,
    delegation: ac.delegation,
  };
}

export function toGatewayConfig(config: NormalizedHarnessConfig): GatewayConfig {
  // 解析 agent model 配置：string 引用 → ModelConfig 对象
  const resolvedAgents: AgentDefinition[] = config.agents.map(ac => resolveAgentDefinition(ac, config));
  // `gateway` 进程面覆盖段（OctopiConfigSchema.gateway；类型面在 gateway 包，此处按形状取用）
  const gatewayOverride = (
    config as {
      gateway?: { hitlWebhook?: GatewayConfig['hitlWebhook'] };
    }
  ).gateway;

  const gatewayConfig: GatewayConfig = {
    agents: resolvedAgents,
    delegation: config.delegation,
    session: config.session
      ? { dmScope: config.session.dmScope, idleExpiryMs: config.session.idleExpiryMs }
      : undefined,
    tenancy: config.tenancy,
    toolIsolation: config.toolIsolation,
    effectPolicy: config.effectPolicy,
    sessionAcl: config.sessionAcl,
    fileSend: config.fileSend,
    credentials: config.credentials,
    budgetPolicy: config.budgetPolicy,
    fleet: config.fleet,
    context: config.context,
    contextEngine: config.contextEngine,
    runGuard: config.runGuard,
    security: config.security,
    memory: config.memory,
    subsystems: config.subsystems,
    cognition: config.cognition,
    wisdom: config.wisdom,
    documents: config.documents,
    imageView: config.imageView,
    summary: config.summary,
    webSearch: config.webSearch,
    browser: config.browser,
    schedules: config.schedules,
    archives: config.archives,
    concurrency: config.concurrency,
    plugins: config.plugins,
    knowledge: config.knowledge,
    observer: config.observer,
    observability: config.observability,
    modelCallIdleTimeoutMs: config.modelCall?.idleTimeoutMs,
    modelCallAbsoluteTimeoutMs: config.modelCall?.absoluteTimeoutMs,
    modelCallFallbackAttemptTtftMs: config.modelCall?.fallbackAttemptTtftMs,
    modelCallFallbackDegradeTtlMs: config.modelCall?.fallbackDegradeTtlMs,
    modelCallFallbackChatAttemptMs: config.modelCall?.fallbackChatAttemptMs,
    embedding: config.models?.embedding,
    rerank: config.models?.rerank,
    decision: config.models?.decision,
    modelProviders: config.models?.providers,
    levels: config.levelMap ?? (config.models as ModelsConfig | undefined)?.level,
    hitlWebhook: gatewayOverride?.hitlWebhook,
  };

  if (config.agentRuntime) {
    gatewayConfig.agentRuntime = {
      coalesceWindowMs: config.agentRuntime.coalesceWindowMs,
      coalesceBufferLimit: config.agentRuntime.coalesceBufferLimit,
      expectedMaxConcurrentRuns: config.agentRuntime.expectedMaxConcurrentRuns,
    };
  }

  return gatewayConfig;
}
