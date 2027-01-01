/**
 * ConfigApplyService — 配置热应用编排（arch/config-hot-reload.md §2-3）
 *
 * 流程：写盘（ConfigAdminPort：乐观锁 + 全量校验 + 备份）→ 热应用（gateway
 * L0/L1/L2 注册表更新）。写失败不动运行时（fail-safe）。
 *
 * @module
 */
import { homedir } from 'node:os';
import { join } from 'node:path';
import type { Gateway } from './gateway.js';
import { EFFECT_POLICY_HOT_BLOCKED_KEYS } from '@octopi-agent/engine/harness/agent/config-integrity.js';
import type { ModelProvider } from '@octopi-agent/core/interfaces/model-provider.js';
import type { AgentDefinition } from '@octopi-agent/engine/harness/shared/types/agent-definition.js';
import {
  ConfigConflictError,
  type ConfigAdminPort,
} from '@octopi-agent/engine/config-admin/port.js';
import {
  BUILTIN_AGENT_ROLE_PRESETS,
  renderAgentRole,
  renderRolePreset,
  type AgentRolePreset,
  type RenderedAgentRole,
} from '@octopi-agent/engine/config-admin/agent-presets.js';
import type { ProductLang } from '@octopi-agent/engine/config-admin/i18n.js';
import {
  computeConfigHash,
  deleteJsonPath,
  findProviderReferences,
  getJsonPath,
  setJsonPath,
} from '@octopi-agent/engine/config-admin/patch.js';
import { expandEnvPlaceholders, expandEnvValues } from '@octopi-agent/engine/config-admin/env.js';
import { assertSafeConfigName, assertSafePersonaFileName } from '@octopi-agent/engine/config-admin/name-guard.js';
import { CredentialStore } from '@octopi-agent/engine/harness/governance/credentials/store.js';
import { resolveCredentialRefSync } from '@octopi-agent/engine/harness/governance/credentials/vault-ref.js';
import { ChannelStore, type ChannelFileRecord } from '@octopi-agent/engine/harness/activation/channels/store.js';
import { contentHash, assertNoSecretShapedOptionKeys, isBuiltinChannel } from '@octopi-agent/engine/harness/activation/channels/types.js';
import { channelInstanceNameError } from '@octopi-agent/engine/harness/extension/plugin-ecosystem/plugins/manifest.js';
import { expandHomePath, getOctopiHome } from '@octopi-agent/engine/paths.js';
import { redactProvider, redactEmbedding, redactRerank, redactDecision, redactSecret, isRedactedSecret, resolveEchoPlaceholders } from '@octopi-agent/engine/config-admin/redact.js';
import {
  getConfigSection,
  getSectionJsonSchema,
  isGenericWritableSection,
  redactSectionSecrets,
  resolveSectionEchoes,
  assertProtectedLeavesUnchanged,
  assertNoSecretSmuggling,
  diffLeafPaths,
  type ConfigSectionSpec,
} from '@octopi-agent/engine/config-admin/section-registry.js';
import type { RedactedEmbedding, RedactedRerank, RedactedDecision } from '@octopi-agent/engine/config-admin/redact.js';
import type { ModelsConfig } from '@octopi-agent/engine/config.js';
import {
  hasDecisionClue,
  createSystemOneClientFromModels,
} from '@octopi-agent/engine/harness/capabilities/model-clients/systemone-from-models.js';
import { createRerankProviderFromModels } from '@octopi-agent/engine/harness/capabilities/model-clients/rerank-from-models.js';
import { createEmbeddingProviderFromModels } from '@octopi-agent/engine/harness/memory/sqlite/embedding-from-models.js';
import {
  discoverProviderModels,
  type DiscoverModelsResult,
} from '@octopi-agent/engine/config-admin/discover.js';
import { factoryPluginsRoot, type PluginDiagnostic } from '@octopi-agent/engine/harness/extension/plugin-ecosystem/plugins/loader.js';
import { doctorPlugin } from '@octopi-agent/engine/harness/extension/plugin-ecosystem/plugins/doctor.js';
import {
  validatePluginConfig,
  configSchemaDescribesChannelOptions,
} from '@octopi-agent/engine/harness/extension/plugin-ecosystem/plugins/manifest.js';
import {
  buildPluginAdminRows,
  buildPluginAdminDetail,
  buildProviderPluginStates,
  readPluginManifestFromDisk,
  containsRedactedPlaceholder,
  type PluginAdminRow,
  type PluginAdminDetail,
  type ProviderPluginState,
} from './plugin-admin.js';

/** 统一热应用结果（WebUI 据 applied 展示生效状态） */
export interface ConfigApplyResult {
  /** 写后 hash（供后续编辑做乐观锁） */
  hash: string;
  /** 生效方式：hot=立即 / next-run=新 run 生效 / restart-required=含 L3 段需重启 */
  applied: 'hot' | 'next-run' | 'restart-required';
  /** 受影响 agent id（新 run 生效范围） */
  affectedAgents: string[];
  /** 备份文件路径 */
  backupPath: string;
  /** 运行时会忽略的未知键（告警不阻断；UI 提供手动清理） */
  warnings?: string[];
}

/** 类型模板 persona 补充件（文件名 + 正文） */
export interface RolePersonaFileDto {
  file: string;
  content: string;
}

/** 类型模板技能套装条目（物化为 skills/<id>/SKILL.md） */
export interface RoleSkillDto {
  id: string;
  name: string;
  description: string;
  content: string;
  tools?: string[];
}

/** agent 文件态端口（daemon 注入 AgentFileAdmin；gateway 不做文件路径语义） */
export interface AgentFilesPort {
  /** agent 文件态标准路径（与 octopi init 同源：home / workspace / skills） */
  pathsOf(agentId: string): { home: string; workspace: string; skillDirectory: string };
  /**
   * 建文件态：缺省四件套幂等补齐（已存在不覆盖）；**提供 agentsMd 即创建语义**——
   * AGENTS.md 覆写 + personaFiles 整体替换四件套（undefined 不触碰）+ skills 落盘
   * （与 CLI 新建向导同一实现）。载荷非法在写盘前整体拒绝，不留半套 persona。
   * lang = 缺省四件套（general 渲染）产物语言（缺省取配置 language）。
   */
  scaffold(
    agentId: string,
    opts: {
      agentsMd?: string;
      personaFiles?: RolePersonaFileDto[];
      skills?: RoleSkillDto[];
      workspace?: string;
      lang?: ProductLang;
    },
  ): Promise<void>;
  /** 读 AGENTS.md（home 指定时按 agent 配置的 home 解析）；不存在返回 null */
  readPersona(agentId: string, home?: string): string | null;
  /** 读 persona/ 目录补充件（另存为模板 round-trip / 控制台多文件编辑）；目录不存在返回空数组 */
  readPersonaFiles(agentId: string, home?: string): RolePersonaFileDto[];
  /** 写单个 persona/ 补充件（文件名守卫在实现与服务层双侧；home 同 readPersonaFiles） */
  writePersonaFile(agentId: string, file: string, content: string, home?: string): void;
  /** 写 AGENTS.md（home 指定时按 agent 配置的 home 解析） */
  writePersona(agentId: string, content: string, home?: string): void;
}

/** 审计记录（P3，arch/config-hot-reload.md §7：who/when/what + 可回滚锚点） */
export interface ConfigAuditEntry {
  /** ISO 时间 */
  ts: string;
  /** 动作：provider.upsert / provider.delete / agent.create / … */
  action: string;
  /** 目标（provider 名 / agent id） */
  target?: string;
  /** 操作方（who：持钥身份 / unattributed；评审 M7——危险写必须可归因） */
  actor?: string;
  /** 变化叶子路径摘要（what：只记路径不记值，审计日志不成为第二个明文面） */
  changedPaths?: string[];
  /** 摘要（人可读 diff 说明） */
  summary: string;
  /** 写前 hash */
  hashBefore?: string;
  /** 写后 hash */
  hashAfter?: string;
  /** 回滚锚点（备份路径） */
  backupPath?: string;
  /** 重锚定指纹对（`config.reattest`：旧→新，§8.4 审计要求「旧→新摘要」） */
  fingerprints?: { previous: string; current: string };
  /** persona 补充件文件名（`persona.update` 按文件写入时） */
  file?: string;
}

/** 自定义角色模板存取端口（daemon 注入 FileRoleTemplateStore） */
export interface RoleTemplateStorePort {
  list(): import('@octopi-agent/engine/config-admin/agent-presets.js').AgentRolePreset[];
  save(preset: import('@octopi-agent/engine/config-admin/agent-presets.js').AgentRolePreset): void;
}

/** ConfigApplyService 依赖（组合根注入） */
export interface ConfigApplyServiceDeps {
  gateway: Gateway;
  configAdmin: ConfigAdminPort;
  /** provider 工厂（daemon 注入，带 wireDump 装饰） */
  providerFactory: (
    name: string,
    providerConfig: Record<string, unknown>,
  ) => Promise<ModelProvider>;
  /** agent 文件态端口（scaffold / persona 读写） */
  agentFiles: AgentFilesPort;
  /**
   * raw agents[] 条目 → AgentDefinition（daemon 注入：包 normalize + resolveAgentDefinition）。
   * **写盘前预构造**（fail-safe：构造失败不动盘）；rawConfig 为 would-be 全量 raw。
   */
  agentDefFactory: (
    rawEntry: Record<string, unknown>,
    rawConfig: Record<string, unknown>,
  ) => AgentDefinition;
  /** 审计 sink（daemon 注入写 audit/config.jsonl；缺省仅 console 留痕） */
  auditSink?: (entry: ConfigAuditEntry) => void;
  /** 自定义角色模板存取（缺省仅内置模板） */
  roleTemplates?: RoleTemplateStorePort;
  /** 未知键检测（根包注入：依赖 compose schema；检测 + 路径解析） */
  unknownKeys: {
    detect(raw: unknown): string[];
    parsePath(path: string): Array<string | number>;
  };
}

/** agent 创建请求 */
export interface CreateAgentRequest {
  /** agents[] 配置条目（与 octopi.json 同构） */
  agent: Record<string, unknown>;
  /** 初始 AGENTS.md 全文（角色模板渲染结果；缺省用脚手架默认模板） */
  agentsMd?: string;
  /** 类型模板 persona 补充件（提供则整体替换四件套） */
  personaFiles?: RolePersonaFileDto[];
  /** 类型模板技能套装（提供则物化 SKILL.md） */
  skills?: RoleSkillDto[];
  /** 缺省四件套产物语言（缺省取配置 language；只影响未随载荷提供的文件） */
  lang?: ProductLang;
  /** 乐观锁 hash */
  hash: string;
}

/** 从 findProviderReferences 描述串提取 agent id（保守：同 agent 多引用只算一次） */
function extractAgentIds(refs: string[]): string[] {
  const ids = new Set<string>();
  for (const ref of refs) {
    const m = /^agents\[([^\]]+)\]/.exec(ref);
    if (m) ids.add(m[1]!);
  }
  return [...ids];
}

/**
 * agent id 合法化：实现见 engine config-admin/name-guard.ts（单一实现点）
 */

/** `~` 展开复用 engine/paths 的单一实现（#15） */

// options 密钥形态键判定已收敛单源（activation/channels/types.assertNoSecretShapedOptionKeys，
// review M3：gateway 管理面/插件工具进程/渠道文件校验同口径，Set∪正则取严）。

/**
 * 渠道实例密钥入参规划（无副作用；review #3 的写序收口、#6 的引用面收口）。
 *
 * secret → 计划落凭证库（`channel-<name>`）并返回 `${cred:…}` 引用；apiKey 只接受
 * 受控引用形态：本实例自己的 `${cred:channel-<name>}` 或 `${ENV}` 引用——任意跨域
 * `${cred:…}` 拒绝（防把无关全局凭证绑到渠道经 SMTP 外送）。
 *
 * @param input - secret / apiKey 二选一（都省略=不动）
 * @param name - 实例名（凭证名后缀与引用锚）
 * @returns ref（写入 config apiKey 的引用字符串；''=清除）+ writesVault（storeSecret 是否真写库）
 * + storeSecret（落凭证库；新名场景由 writeConfigWithCredential 提前调用）
 */
function planChannelApiKey(
  input: { secret?: string; apiKey?: string },
  name: string,
): { ref: string; writesVault: boolean; storeSecret: () => Promise<void> } {
  if (input.secret !== undefined && input.apiKey !== undefined) {
    throw new Error('channel_invalid: secret and apiKey are mutually exclusive');
  }
  if (input.secret !== undefined) {
    const secret = input.secret;
    if (secret === '') return { ref: '', writesVault: false, storeSecret: async () => undefined };
    const credName = `channel-${name}`;
    return {
      ref: `\${cred:${credName}}`,
      writesVault: true,
      storeSecret: async () => {
        const store = await CredentialStore.openDefault(getOctopiHome());
        store.set({ name: credName, kind: 'api_key', secretValue: secret });
      },
    };
  }
  if (input.apiKey !== undefined) {
    const ref = input.apiKey;
    if (ref !== '') {
      const ownCred = `\${cred:channel-${name}}`;
      const isEnvRef = !ref.startsWith('${cred:') && /^\$\{[\w.-]+(?::-.*?)?\}$/.test(ref);
      if (ref !== ownCred && !isEnvRef) {
        throw new Error(
          "channel_invalid: apiKey may only be this instance's own ${cred:channel-<name>} reference or a ${ENV} reference — cross-binding arbitrary credentials is refused",
        );
      }
    }
    return { ref, writesVault: false, storeSecret: async () => undefined };
  }
  return { ref: '', writesVault: false, storeSecret: async () => undefined };
}

type ChannelKeyPlan = ReturnType<typeof planChannelApiKey>;

/**
 * channel 文件 + 凭证库的写序编排（时序修复 v0.147.2 语义，载体换轨 channels/ 文件——
 * arch/channels-store.md §3；configAdmin 只剩只读兼容面）。
 *
 * **新凭证名**（vault 中不存在）→ vault 先行：文件写前校验会展开 `${cred:}` 引用
 * （del-12d3576e #1），新引用在凭证落库前必然 `credential_ref_unresolved`——创建路径的
 * 时序盲区。文件写失败即删除新凭证回滚（新名删除=零变化，失败域仍响亮）。
 * **换密**（同名已存在）→ 保持文件先行（del-12d3576e #3 拍板）：文件写失败不触碰
 * 现役密钥；vault 失败=文件已带引用、boot 响亮 credential_ref_unresolved。
 *
 * @param write - ChannelStore 写操作（create/update）
 * @param planned - 密钥计划（writesVault=false 时即单写）
 * @returns 写后记录
 * @throws 文件写失败（凭证已回滚）/ 回滚也失败（组合错误，绝不静默留残片）
 */
async function writeChannelWithCredential(
  write: () => ChannelFileRecord,
  planned: ChannelKeyPlan | undefined,
): Promise<ChannelFileRecord> {
  const needsVault = (planned?.writesVault ?? false) && planned!.ref !== '';
  if (needsVault && planned) {
    const credName = /^\$\{cred:([^}]+)\}$/.exec(planned.ref)?.[1];
    const store = await CredentialStore.openDefault(getOctopiHome());
    if (credName && store.get(credName) === null) {
      // 新名：vault 先行，文件写失败即删回滚
      await planned.storeSecret();
      try {
        return write();
      } catch (err) {
        const rolled = (await CredentialStore.openDefault(getOctopiHome())).delete(credName);
        if (!rolled) {
          throw new Error(
            `channel_write_rollback_failed: channel file write failed (${err instanceof Error ? err.message : String(err)}) ` +
              `and credential "${credName}" could not be rolled back — remove it from the vault manually`,
          );
        }
        throw err;
      }
    }
    // 换密（同名已存在）：落文件先行（拍板语义），校验展开解析旧值不炸
    const written = write();
    await planned.storeSecret();
    return written;
  }
  const written = write();
  if (planned) await planned.storeSecret();
  return written;
}

/** 渠道双源聚合 hash（乐观锁口径：任一侧变动即动锁） */
function aggregateChannelHash(store: ChannelStore, configHash: string): string {
  // review M2 盲区修：文件名与内容 hash 都进聚合（改名/换文件可感知）；坏文件的
  // 报错行同样进感知集（新增损坏文件也动锁）。
  const load = store.load();
  const parts = load.records.map((r) => `${r.channel.name}:${r.hash}`).sort();
  const broken = load.errors.map((e) => `${e.path}:${e.error}`).sort();
  return contentHash(`${parts.join(',')}#${broken.join(',')}|${configHash}`);
}

/** `${cred:…}` 解析选项（loadConfig / 写前校验 / 热应用统一口径；review del-12d3576e #1/#10） */
const CRED_EXPAND_OPTS = {
  resolveCredentialRef: (name: string): string => resolveCredentialRefSync(getOctopiHome(), name),
};

/** 共享能力模型分区（models.embedding / models.rerank / models.decision） */
export type ModelCapabilityKind = 'embedding' | 'rerank' | 'decision';

/** apiKey 被误填成 URL（Base URL 串进密钥框）的判据——与 WebUI 校验同源：http(s):// 开头 */
export function isUrlShapedApiKey(value: unknown): boolean {
  return typeof value === 'string' && /^https?:\/\//i.test(value.trim());
}

/** 从错误文本中抹掉已展开的密钥明文（供应商 401 报文常回显 key 片段） */
function scrubSecrets(message: string, secrets: Iterable<string>): string {
  let out = message;
  for (const s of secrets) {
    if (s.length < 6) continue;
    out = out.split(s).join('***');
  }
  return out;
}

/** 共享能力模型分区连通测试结果（不落盘） */
export interface ModelCapabilityTestResult {
  ok: boolean;
  /** 成功摘要（真实调用返回的关键值：向量维度 / 重排条数 / noul 概率） */
  detail?: string;
  /** 失败原因（配置校验或服务端错误） */
  error?: string;
}

export class ConfigApplyService {
  private readonly deps: ConfigApplyServiceDeps;

  /**
   * @param deps - gateway / configAdmin / providerFactory
   */
  constructor(deps: ConfigApplyServiceDeps) {
    this.deps = deps;
  }

  // ── 渠道实例管理（arch/integrations-ux.md）：channels[] 向导式 CRUD ──
  // 写回走 ConfigAdminPort（乐观锁 + 全量校验 + 备份 + 原子写）；密钥只落凭证库
  // （apiKey 存 `${cred:channel-<name>}` 引用），明文不进 octopi.json / 不回显。
  // 生效语义：渠道适配器启动时注册——写盘成功即 restartRequired（不做半吊子热加载）。
  // 写串行化：vault + config 双写在锁内成对完成（review del-12d3576e #3 的竞态收口）。

  /** 渠道实例写互斥（同名并发 create 的交叉绑定收口；单进程内有效） */
  private channelWriteQueue: Promise<unknown> = Promise.resolve();

  private withChannelWriteLock<T>(fn: () => Promise<T>): Promise<T> {
    const next = this.channelWriteQueue.then(fn, fn);
    this.channelWriteQueue = next.catch(() => undefined);
    return next;
  }

  /** channels/ 真源存储（一渠道一文件；arch/channels-store.md） */
  private openChannelStore(): ChannelStore {
    return new ChannelStore(join(getOctopiHome(), 'channels'));
  }

  /** 聚合 hash 乐观锁校验（expectedHash 省略=无锁写） */
  private assertAggregateHash(
    store: ChannelStore,
    configHash: string,
    expectedHash?: string,
  ): void {
    if (expectedHash === undefined) return;
    const current = aggregateChannelHash(store, configHash);
    if (expectedHash !== current) {
      throw new ConfigConflictError(current);
    }
  }

  /**
   * 渠道实例列表（脱敏投影）：channels/ 真源 ∪ octopi.json 只读兼容条目 + 运行时状态。
   *
   * @returns 实例投影 + 双源聚合 hash（后续写操作的乐观锁；任一侧变动即动锁）
   */
  getChannelsView(): {
    channels: Array<{
      name: string;
      plugin: string;
      options: Record<string, unknown>;
      /** 贡献 configSchema（schema 表单数据源；缺省 = 前端降级 JSON 表单） */
      configSchema?: unknown;
      /** 贡献声明的敏感 options 键（渲染密码框用） */
      secretOptions?: string[];
      secret: { set: boolean; ref: 'cred' | 'env' | 'other' | 'none' };
      /** 内置（type 形）实例标记：不可删、不可挂通知端点 */
      builtin: boolean;
      /** 内置渠道网络面（builtin 才有；编辑表单回显） */
      host?: string;
      port?: number;
      path?: string;
      corsOrigins?: string[];
      state?: string;
      detail?: string;
      /** 配对能力（SPI pair() 探测）：true = 管理面可发起扫码配对 */
      pairable?: boolean;
      source?: 'store' | 'legacy';
    }>;
    hash: string;
  } {
    const { hash: configHash } = this.deps.configAdmin.read();
    const store = this.openChannelStore();
    const statuses = new Map(
      this.deps.gateway.getChannelStatuses().map((s) => [s.name, s] as const),
    );
    /** 脱敏投影共用（密钥红线：只报设没设/引用形态，绝不出值） */
    const project = (
      effectiveName: string,
      plugin: string,
      options: Record<string, unknown>,
      apiKey: string,
      source: 'store' | 'legacy',
      /** options 键级脱敏依据：undefined=内置（无 manifest，原样）；null=贡献未知 fail-closed 全量打码；数组=声明键打码 */
      secretOptionKeys: readonly string[] | null | undefined,
    ) => {
      const status = statuses.get(effectiveName);
      return {
        name: effectiveName,
        plugin,
        // options 键级脱敏（redact.ts 同源约定，review H1）：secretOptions 声明键
        // 以 RedactedSecret 视图打码回显；提交带回占位由 resolveEchoPlaceholders
        // 恢复现值——明文永不进浏览器
        options:
          secretOptionKeys === undefined
            ? options
            : Object.fromEntries(
                Object.entries(options).map(([key, value]) => [
                  key,
                  secretOptionKeys === null || secretOptionKeys.includes(key)
                    ? redactSecret(value)
                    : value,
                ]),
              ),
        // schema 表单数据源（三消费①）：渲染通用配置表单；null/缺省 = 前端降级 JSON 表单
        ...((): Record<string, unknown> => {
          const schema = this.deps.gateway.getPluginConfigSchema('channel', plugin);
          return {
            ...(schema ? { configSchema: schema } : {}),
            ...(secretOptionKeys ? { secretOptions: [...secretOptionKeys] } : {}),
          };
        })(),
        secret: {
          set: apiKey !== '',
          ref: (/^\$\{cred:[\w.-]+\}$/.test(apiKey)
            ? 'cred'
            : /^\$\{[\w.-]+(?::-.*?)?\}$/.test(apiKey)
              ? 'env'
              : apiKey !== ''
                ? 'other'
                : 'none') as 'cred' | 'env' | 'other' | 'none',
        },
        source,
        ...(status?.state ? { state: status.state, detail: status.detail } : {}),
        // 配对能力（SPI pair() 探测，gateway 状态面单源）：前端渲染「配对」按钮用
        ...(typeof status?.pairable === 'boolean' ? { pairable: status.pairable } : {}),
      };
    };
    const channels = [
      // channels/ 唯一真源（octopi.json channels[] 已退役，不进视图）
      ...store.load().records.map((r) => ({
        ...project(
          r.channel.name,
          r.channel.plugin ?? r.channel.type ?? '',
          r.channel.options,
          r.channel.apiKeyRef,
          'store',
          // 内置渠道无 manifest（原样）；插件贡献按 secretOptions 打码（未知=fail-closed）
          isBuiltinChannel(r.channel)
            ? undefined
            : (this.deps.gateway.getPluginSecretOptions(
                'channel',
                r.channel.plugin ?? r.channel.type ?? '',
              ) ?? null),
        ),
        builtin: isBuiltinChannel(r.channel),
        // 内置渠道网络面（判据同源 isBuiltinChannel；前端 http 编辑表单回显用）
        ...(isBuiltinChannel(r.channel)
          ? {
              host: r.channel.host,
              port: r.channel.port,
              path: r.channel.path,
              corsOrigins: r.channel.corsOrigins,
            }
          : {}),
        tenantId: r.channel.tenantId,
        ownerUserId: r.channel.ownerUserId,
      })),
    ];
    return { channels, hash: aggregateChannelHash(store, configHash) };
  }

  /**
   * 新建渠道实例（email 等插件渠道；落 channels/ 一渠道一文件，arch/channels-store.md）。
   *
   * @param input - 实例声明
   * @param input.plugin - 插件 id（email …）
   * @param input.name - 实例名（唯一；同时是渠道 label / 凭证名后缀）
   * @param input.options - 插件 options（禁密钥形态键，由校验兜底）
   * @param input.secret - 明文密钥 → 落凭证库（`channel-<name>`），apiKeyRef 存 `${cred:…}` 引用
   * @param input.apiKey - 显式引用形态（`${ENV}` / `${cred:…}`）原样落文件；与 secret 互斥
   * @param expectedHash - 聚合 hash 乐观锁（可省略=无锁写）
   * @returns 写后聚合 hash + restartRequired（渠道适配器启动注册，需重启生效）
   * @throws `channel_exists` / `channel_invalid` / {@link ConfigConflictError}
   */
  async createChannelInstance(
    input: {
      plugin: string;
      name: string;
      options: Record<string, unknown>;
      secret?: string;
      apiKey?: string;
    },
    expectedHash?: string,
  ): Promise<{ hash: string; restartRequired: true }> {
    return this.withChannelWriteLock(async () => {
      const name = input.name?.trim() ?? '';
      assertSafeConfigName(name);
      const nameError = channelInstanceNameError(name);
      if (nameError !== null) {
        throw new Error(`channel_invalid: channels[].name ${nameError}`);
      }
      if (typeof input.plugin !== 'string' || input.plugin.trim() === '') {
        throw new Error('channel_invalid: plugin is required');
      }
      // 回显占位恢复（review H1）：RedactedSecret 占位=「保持现值」——create 无现值可保，
      // 占位键丢弃；绝不把占位落盘成真配置
      const incomingOptions = input.options ?? {};
      const resolvedOptions = resolveEchoPlaceholders(
        { options: incomingOptions },
        undefined,
        this.deps.gateway.getPluginSecretOptions('channel', input.plugin.trim()) ??
          Object.keys(incomingOptions),
      ).options ?? {};
      assertNoSecretShapedOptionKeys(resolvedOptions);
      // 写路径 schema 校验（arch/plugins-distribution.md §3 三消费②）：贡献
      // manifest configSchema fail-loud；未知贡献/空壳 schema 放行
      this.deps.gateway.validateChannelOptions(input.plugin.trim(), resolvedOptions);
      const store = this.openChannelStore();
      const { hash: configHash } = this.deps.configAdmin.read();
      // 重名检查（channels/ 唯一真源；octopi.json channels[] 已退役，不占名不参与）
      if (store.read(name) !== null) {
        throw new Error(`channel_exists: channel instance "${name}" already exists`);
      }
      this.assertAggregateHash(store, configHash, expectedHash);
      const planned = planChannelApiKey(input, name);
      // 写序编排（v0.147.2 时序修复，载体=channels/ 文件）：新凭证名 vault 先行 + 失败回滚
      const written = await writeChannelWithCredential(
        () =>
          store.create({
            name,
            plugin: input.plugin.trim(),
            apiKeyRef: planned.ref,
            options: resolvedOptions,
          }),
        planned,
      );
      const hashAfter = aggregateChannelHash(store, this.deps.configAdmin.read().hash);
      this.audit('channel.create', `新建渠道实例 ${name}（${input.plugin.trim()}）`, {
        target: name,
        hashBefore: configHash,
        hashAfter: written.hash,
      });
      return { hash: hashAfter, restartRequired: true };
    });
  }

  /**
   * 更新渠道实例（name 为身份不可改；options / 密钥可改；内置渠道的网络面可改）。
   * 网络字段（host/port/path/corsOrigins）仅适用内置（type 形）实例——插件实例
   * 传入即 fail-loud 拒绝，绝不静默忽略。
   *
   * @param name - 实例名
   * @param input - 变更集（省略字段不动）
   * @param expectedHash - 聚合 hash 乐观锁（可省略=无锁写）
   * @returns 写后聚合 hash + restartRequired
   * @throws `channel_not_found` / `channel_invalid` / {@link ConfigConflictError}
   */
  async updateChannelInstance(
    name: string,
    input: {
      options?: Record<string, unknown>;
      secret?: string;
      apiKey?: string;
      host?: string;
      port?: number;
      path?: string;
      corsOrigins?: string[];
    },
    expectedHash?: string,
  ): Promise<{ hash: string; restartRequired: true }> {
    return this.withChannelWriteLock(async () => {
      const store = this.openChannelStore();
      const { hash: configHash } = this.deps.configAdmin.read();
      this.assertAggregateHash(store, configHash, expectedHash);
      const current = store.read(name);
      if (current === null) {
        throw new Error(`channel_not_found: channel instance "${name}" not found`);
      }
      // 回显占位恢复结果（review H1）：落盘用恢复后全量；undefined = 本次未动 options
      let resolvedOptions: Record<string, unknown> | undefined;
      if (input.options !== undefined) {
        // RedactedSecret 占位=「未改动此键」——对照现值恢复；无现值则丢键。
        // 整体替换语义下 secret 键留空不丢（密码框「留空保持」）
        resolvedOptions = resolveEchoPlaceholders(
          { options: input.options },
          { options: current.channel.options },
          this.deps.gateway.getPluginSecretOptions(
            'channel',
            current.channel.plugin ?? current.channel.type ?? '',
          ) ?? Object.keys(input.options),
        ).options ?? {};
        assertNoSecretShapedOptionKeys(resolvedOptions);
        // 写路径 schema 校验（三消费②）：与 create 同口径
        this.deps.gateway.validateChannelOptions(
          current.channel.plugin ?? current.channel.type ?? '',
          resolvedOptions,
        );
      }
      // 更新输入白名单（fail-loud，对齐 EndpointService.update 口径）：未知键显式拒绝，
      // 不静默丢弃（调用方以为改名/改类型成功而实际无效 = 隐性坑）
      const updatable = new Set([
        'options',
        'secret',
        'apiKey',
        'host',
        'port',
        'path',
        'corsOrigins',
      ]);
      for (const key of Object.keys(input)) {
        if (!updatable.has(key)) {
          throw new Error(
            `channel_invalid: field "${key}" is not updatable (allowed: ${[...updatable].join(', ')})`,
          );
        }
      }
      // 网络面变更（内置渠道专属）：形态校验 fail-loud（对称 validateChannelDefinition）
      const networkProvided =
        input.host !== undefined ||
        input.port !== undefined ||
        input.path !== undefined ||
        input.corsOrigins !== undefined;
      if (networkProvided) {
        if (!isBuiltinChannel(current.channel)) {
          throw new Error(
            `channel_invalid: host/port/path/corsOrigins only apply to built-in channel instances (got plugin instance "${name}")`,
          );
        }
        if (input.host !== undefined && (typeof input.host !== 'string' || input.host.trim() === '')) {
          throw new Error('channel_invalid: host must be a non-empty string');
        }
        if (
          input.port !== undefined &&
          (!Number.isInteger(input.port) || input.port < 1 || input.port > 65535)
        ) {
          throw new Error('channel_invalid: port must be an integer in 1-65535');
        }
        if (input.path !== undefined && (typeof input.path !== 'string' || !input.path.startsWith('/'))) {
          throw new Error('channel_invalid: path must start with "/"');
        }
        if (
          input.corsOrigins !== undefined &&
          (!Array.isArray(input.corsOrigins) || input.corsOrigins.some((o) => typeof o !== 'string'))
        ) {
          throw new Error('channel_invalid: corsOrigins must be an array of strings');
        }
      }
      const planned =
        input.secret !== undefined || input.apiKey !== undefined
          ? planChannelApiKey(input, name)
          : undefined;
      // builtin 护栏（#1 review）：清空 apiKeyRef = 监听鉴权静默降级——与 delete 同一
      // 不变量，update 不留旁路
      if (planned && planned.ref === '' && isBuiltinChannel(current.channel)) {
        throw new Error(
          `channel_builtin: cannot clear the apiKey of built-in channel instance "${name}" (that silently degrades the listener to unauthenticated) — set a new key instead`,
        );
      }
      // 写序编排（v0.147.2 时序修复）：换密同名已存在 → 文件先行；新加密钥 → vault 先行+回滚
      const written = await writeChannelWithCredential(
        () =>
          store.update(name, (rawMut) => {
            const next = { ...rawMut };
            if (resolvedOptions !== undefined) next.options = resolvedOptions;
            if (input.host !== undefined) next.host = input.host.trim();
            if (input.port !== undefined) next.port = input.port;
            if (input.path !== undefined) next.path = input.path;
            if (input.corsOrigins !== undefined) next.corsOrigins = [...input.corsOrigins];
            if (planned) {
              if (planned.ref === '') delete next.apiKeyRef;
              else next.apiKeyRef = planned.ref;
            }
            return next;
          }, current.hash),
        planned,
      );
      const hashAfter = aggregateChannelHash(store, this.deps.configAdmin.read().hash);
      this.audit('channel.update', `更新渠道实例 ${name}`, {
        target: name,
        hashBefore: configHash,
        hashAfter: written.hash,
      });
      return { hash: hashAfter, restartRequired: true };
    });
  }

  /**
   * 删除渠道实例（引用检查：有通知端点引用即 fail-loud，不静默失效）。内置
   * （type 形）实例不可删除——它是控制台接入面（http），删除=鉴权静默降级
   * （监听回退无鉴权），不是断连；编辑配置走 updateChannelInstance。
   *
   * @param name - 实例名
   * @param expectedHash - 聚合 hash 乐观锁（可省略=无锁写）
   * @returns 写后聚合 hash + restartRequired
   * @throws `channel_not_found` / `channel_builtin` / `channel_in_use` / {@link ConfigConflictError}
   */
  async deleteChannelInstance(
    name: string,
    expectedHash?: string,
  ): Promise<{ hash: string; restartRequired: true }> {
    return this.withChannelWriteLock(async () => {
      const store = this.openChannelStore();
      const { hash: configHash } = this.deps.configAdmin.read();
      this.assertAggregateHash(store, configHash, expectedHash);
      const current = store.read(name);
      if (current === null) {
        throw new Error(`channel_not_found: channel instance "${name}" not found`);
      }
      if (isBuiltinChannel(current.channel)) {
        throw new Error(
          `channel_builtin: built-in channel instance "${name}" is the console access surface and cannot be deleted (deleting would silently degrade the listener to unauthenticated) — edit its configuration instead`,
        );
      }
      // 引用检查（对齐 endpoint_in_use 口径）：端点挂在渠道实例上，删实例不能静默断链
      const referencing = this.deps.gateway
        .listNotificationEndpoints()
        .endpoints.filter((ep) => ep.channel === name)
        .map((ep) => String(ep.id));
      if (referencing.length > 0) {
        throw new Error(
          `channel_in_use: "${name}" is referenced by endpoint(s): ${referencing.join(', ')} — delete or re-point those endpoints first`,
        );
      }
      // give-up（review #11）：凭证库 `channel-<name>` 条目不随删清理（无删除 API），
      // 留孤儿凭证——重建同名实例会覆盖，不构成泄漏面（vault 本身 0700 + 加密）。
      store.delete(name, current.hash);
      const hashAfter = aggregateChannelHash(store, this.deps.configAdmin.read().hash);
      this.audit('channel.delete', `删除渠道实例 ${name}`, {
        target: name,
        hashBefore: configHash,
        hashAfter,
      });
      return { hash: hashAfter, restartRequired: true };
    });
  }

  /**
   * 渠道实例体检（SMTP verify 等纯探针；未注册实例如实报 not_active）。
   *
   * @param name - 实例名
   * @returns 探针结果
   */
  async checkChannelInstance(
    name: string,
  ): Promise<{ name: string; state: string; detail?: string }> {
    return this.deps.gateway.checkChannelInstance(name);
  }

  /**
   * 写审计（P3）：sink 缺省时 console 留痕；sink 抛错不阻断业务（审计尽力而为）
   *
   * @param action - 动作名
   * @param summary - 人可读摘要
   * @param extra - 补充字段（target/hash/backupPath）
   */
  private audit(action: string, summary: string, extra?: Partial<ConfigAuditEntry>): void {
    const entry: ConfigAuditEntry = {
      ts: new Date().toISOString(),
      action,
      summary,
      ...extra,
    };
    try {
      this.deps.auditSink?.(entry);
    } catch (err) {
      console.warn(`[config-audit] sink failed: ${String(err)}`);
    }
    console.log(`[config-audit] ${action}${extra?.target ? ` ${extra.target}` : ''} — ${summary}`);
  }

  /**
   * console 受控写署名确认（ops P2 §8.4「WebUI 署名通道」）。
   *
   * attestation 描述的是**盘上刚落定的文件**，不是内存注册表——因此必须紧跟写盘之后、
   * 热应用（scaffold/register/invalidate）之前调用（评审 S1）：热应用失败不应撤销已落盘
   * 的署名，否则会出现「写盘成功却全站拒 run 直至重启」的更糟失败模式。
   *
   * 两道校验（guard 内，评审 M1）：`expectHash` 防 TOCTOU（重锚前有第三方写入）；
   * `allowedChanged` 防白洗（本次写范围外的安全字段变化 = 既存篡改/越权，拒绝署名）。
   *
   * 任一校验不符 → 守卫维持漂移态（fail-closed：新 run 仍拒，重启兜底），降级为 warning
   * + `config.reattest.failed` 落账（评审 S2），不回滚已落定的写盘。
   *
   * 并发写：后到的 reattest 因 `expectHash` 不符被拒（fail-closed），不会跨写换锚——
   * S5 的交错正确性由 M1 的 hash 校验覆盖。
   *
   * @param written - 本次写盘结果（hash 用于 TOCTOU 校验 + 审计锚点）
   * @param allowedChanged - 本次写声明允许变化的顶层安全字段
   * @param target - 触发本次写的对象（审计用）
   * @returns 并入 ConfigApplyResult 的 warnings（重锚定失败时附原因）
   */
  private reattestAfterSecurityWrite(
    written: { hash: string; backupPath?: string; warnings?: string[] },
    allowedChanged: string[],
    target?: string,
  ): string[] {
    let result: { previousFingerprint: string; fingerprint: string; changed: string[] } | undefined;
    try {
      result = this.deps.gateway.reattestSecurityConfig({
        expectHash: written.hash,
        allowedChanged,
      });
    } catch (err) {
      const msg = `security re-attest failed（守卫保持漂移，新 run 仍拒直至重启确认）: ${err instanceof Error ? err.message : String(err)}`;
      console.warn(`[config-apply] ${msg}`);
      // S2：署名失败是安全事件，必须落账（否则事后无法区分「署名成功」与「持续漂移」）
      this.audit('config.reattest.failed', msg, { hashAfter: written.hash, target });
      return [...(written.warnings ?? []), msg];
    }
    if (!result) return written.warnings ?? [];
    this.audit(
      'config.reattest',
      `console 受控写署名确认：安全指纹重锚定（changed: ${result.changed.join(', ') || '无'}，hostAttested=true）`,
      {
        hashAfter: written.hash,
        backupPath: written.backupPath,
        target,
        fingerprints: { previous: result.previousFingerprint, current: result.fingerprint },
      },
    );
    return written.warnings ?? [];
  }

  /**
   * §4.3.1 拒绝逻辑（评审 M2 补全）：安全字段不进热应用。
   *
   * agent 条目的 `effectPolicy` 里只有 `mode` 允许热改（WebUI「安全组」选择）；其余
   * 子字段（jail/escalation/审计开关/network/危险命令减速带…）与 `plugins` 一律拒绝并
   * 提示「需重启 + 宿主确认」。此前 ApplyEngine 未实现此拒绝，全靠漂移守卫**无意**兜底
   * （改了也因 drift 拒 run 直到重启）；本修复让 mode 真正热生效，因此必须把禁区显式
   * 立起来，否则 console 会成为绕过 §4.3.1 的第二条提权通道。
   *
   * @param entry - 待写入的 agents[] 条目（createAgent / updateAgent 合并后）
   * @throws 含禁区字段时抛错（预构造阶段，盘与文件态都不动）
   */
  private assertHotApplyAllowed(entry: Record<string, unknown>): void {
    const ep = (entry.effectPolicy ?? {}) as Record<string, unknown>;
    const blocked = Object.keys(ep).filter((k) => EFFECT_POLICY_HOT_BLOCKED_KEYS.includes(k));
    if (blocked.length > 0) {
      throw new Error(
        `security fields not eligible for hot-apply: effectPolicy.${blocked.join(', effectPolicy.')} — 需重启 + 宿主确认（arch/ops-privileged-mode.md §4.3.1）`,
      );
    }
    if (entry.plugins !== undefined) {
      throw new Error(
        `security fields not eligible for hot-apply: plugins — 需重启 + 宿主确认（arch/ops-privileged-mode.md §4.3.1）`,
      );
    }
  }

  /**
   * 适配插件问题清单（health 响亮面：无 UI 部署也能看到「provider 不会被加载」）。
   *
   * @returns 非 enabled 态的 provider 条目（provider 配置键 + 适配插件状态）；全正常时为空数组
   */
  getProviderPluginIssues(): Array<{ provider: string } & ProviderPluginState> {
    const { raw } = this.deps.configAdmin.read();
    const states = buildProviderPluginStates(raw, this.getPluginsView().plugins, (ref) =>
      this.deps.gateway.resolvePluginProviderFactory(ref) !== undefined,
    );
    return Object.entries(states)
      .filter(([, state]) => state.state !== 'enabled')
      .map(([provider, state]) => ({ provider, ...state }));
  }

  /**
   * 模型配置视图（apiKey 脱敏）+ 当前 hash
   *
   * @returns providers（脱敏）+ level + embedding/rerank（脱敏）+ hash
   */
  getModelsView(): {
    providers: Array<ReturnType<typeof redactProvider> & { pluginState?: ProviderPluginState }>;
    level: Record<string, unknown>;
    embedding: RedactedEmbedding | null;
    rerank: RedactedRerank | null;
    decision: RedactedDecision | null;
    hash: string;
  } {
    const { raw, hash } = this.deps.configAdmin.read();
    const models = (raw.models ?? {}) as Record<string, unknown>;
    const providers = (models.providers ?? {}) as Record<string, Record<string, unknown>>;
    const embeddingRaw = models.embedding as Record<string, unknown> | undefined;
    const rerankRaw = models.rerank as Record<string, unknown> | undefined;
    const decisionRaw = models.decision as Record<string, unknown> | undefined;
    // 适配插件状态（配置页警告）：归因/启停判定复用管理面聚合单源，不在这里重算
    const pluginStates = buildProviderPluginStates(raw, this.getPluginsView().plugins, (ref) =>
      this.deps.gateway.resolvePluginProviderFactory(ref) !== undefined,
    );
    return {
      providers: Object.entries(providers).map(([name, pc]) => ({
        ...redactProvider(
          name,
          pc,
          // undefined (built-in) keeps verbatim echo; a plugin contribution
          // resolves its manifest declaration or fails closed (mask all).
          typeof pc.plugin === 'string' ? this.deps.gateway.getPluginSecretOptions('provider', pc.plugin) : undefined,
        ),
        ...(pluginStates[name] === undefined ? {} : { pluginState: pluginStates[name] }),
      })),
      level: (models.level ?? {}) as Record<string, unknown>,
      // embedding/rerank/decision 与 provider 走同一套脱敏：apiKey 只回显「是否配置 + 引用形态」
      embedding: embeddingRaw ? redactEmbedding(embeddingRaw) : null,
      rerank: rerankRaw ? redactRerank(rerankRaw) : null,
      decision: decisionRaw ? redactDecision(decisionRaw) : null,
      hash,
    };
  }

  /**
   * apiKey 保留语义（embedding/rerank/decision 共用，唯一实现点）：
   * 未提供 = 保留现有值（与 provider「留空保留」同一语义）；
   * RedactedSecret 回显占位符同样还原，绝不把 {configured,ref} 写盘。
   *
   * @param incoming - 待写入配置片段
   * @param stored - 现有配置片段（可无）
   * @returns apiKey 已还原的配置片段
   */
  private mergeRetainedApiKey(
    incoming: Record<string, unknown>,
    stored: Record<string, unknown> | undefined,
  ): Record<string, unknown> {
    const applied =
      incoming.apiKey === undefined && typeof stored?.apiKey === 'string'
        ? { ...incoming, apiKey: stored.apiKey }
        : incoming;
    if (!isRedactedSecret(applied.apiKey)) return applied;
    const { apiKey: _placeholder, ...rest } = applied;
    return typeof stored?.apiKey === 'string' ? { ...rest, apiKey: stored.apiKey } : rest;
  }

  /**
   * 写入 models.rerank（整段替换）。
   *
   * 生效边界是 restart-required：rerank provider 在知识子进程启动时装配。
   *
   * @param rerank - rerank 配置片段（apiKey 可为 `${VAR}` 形态；占位符=未改动）
   * @param expectedHash - 乐观锁
   * @returns 热应用结果（applied 恒为 restart-required）
   */
  async updateRerank(rerank: Record<string, unknown>, expectedHash: string): Promise<ConfigApplyResult> {
    if (!rerank || typeof rerank !== 'object' || Array.isArray(rerank)) {
      throw new Error('rerank must be an object');
    }
    if (isUrlShapedApiKey(rerank.apiKey)) {
      throw new Error(
        'rerank.apiKey looks like a URL — the Base URL was probably pasted into the API key field',
      );
    }
    if (typeof rerank.model !== 'string' || !rerank.model.trim()) {
      throw new Error('rerank.model is required');
    }
    const before = this.deps.configAdmin.read();
    const stored = getJsonPath(before.raw, ['models', 'rerank']) as
      | Record<string, unknown>
      | undefined;
    const finalConfig = this.mergeRetainedApiKey(rerank, stored);

    const written = await this.deps.configAdmin.write((raw) => {
      setJsonPath(raw, ['models', 'rerank'], finalConfig);
    }, expectedHash);
    this.audit('rerank.update', `更新重排模型配置（${String(finalConfig.model)}）`, {
      hashBefore: expectedHash,
      hashAfter: written.hash,
      backupPath: written.backupPath,
    });
    return {
      hash: written.hash,
      // rerank provider 在知识子进程启动时装配 → 必须重启
      applied: 'restart-required',
      affectedAgents: [],
      backupPath: written.backupPath,
      warnings: written.warnings,
    };
  }

  /**
   * 移除 models.rerank（检索退回融合排序）。
   *
   * @param expectedHash - 乐观锁
   * @returns 热应用结果（restart-required）
   */
  async clearRerank(expectedHash: string): Promise<ConfigApplyResult> {
    const written = await this.deps.configAdmin.write((raw) => {
      deleteJsonPath(raw, ['models', 'rerank']);
    }, expectedHash);
    this.audit('rerank.clear', '移除重排模型配置（退回融合排序）', {
      hashBefore: expectedHash,
      hashAfter: written.hash,
      backupPath: written.backupPath,
    });
    return {
      hash: written.hash,
      applied: 'restart-required',
      affectedAgents: [],
      backupPath: written.backupPath,
      warnings: written.warnings,
    };
  }

  /**
   * 写入 models.decision（整段替换）。
   *
   * 生效边界是 restart-required：decision client 在消费点启动时装配。
   *
   * @param decision - decision 配置片段（apiKey 可为 `${VAR}` 形态；占位符=未改动）
   * @param expectedHash - 乐观锁
   * @returns 热应用结果（applied 恒为 restart-required）
   */
  async updateDecision(
    decision: Record<string, unknown>,
    expectedHash: string,
  ): Promise<ConfigApplyResult> {
    if (!decision || typeof decision !== 'object' || Array.isArray(decision)) {
      throw new Error('decision must be an object');
    }
    if (isUrlShapedApiKey(decision.apiKey)) {
      throw new Error(
        'decision.apiKey looks like a URL — the Base URL was probably pasted into the API key field',
      );
    }
    // 启用判据单源 hasDecisionClue（引擎工厂/前端校验共用）；enabled:false 允许仅保存关闭态
    if (decision.enabled !== false && !hasDecisionClue(decision)) {
      throw new Error('decision requires model, baseUrl or provider (at least one)');
    }
    const before = this.deps.configAdmin.read();
    const stored = getJsonPath(before.raw, ['models', 'decision']) as
      | Record<string, unknown>
      | undefined;
    const finalConfig = this.mergeRetainedApiKey(decision, stored);

    const written = await this.deps.configAdmin.write((raw) => {
      setJsonPath(raw, ['models', 'decision'], finalConfig);
    }, expectedHash);
    this.audit(
      'decision.update',
      `更新决策模型配置（${String(finalConfig.model ?? finalConfig.baseUrl ?? 'provider 继承')}）`,
      {
        hashBefore: expectedHash,
        hashAfter: written.hash,
        backupPath: written.backupPath,
      },
    );
    return {
      hash: written.hash,
      // decision client 在消费点启动时装配 → 必须重启
      applied: 'restart-required',
      affectedAgents: [],
      backupPath: written.backupPath,
      warnings: written.warnings,
    };
  }

  /**
   * 移除 models.decision（微决策走现有路径）。
   *
   * @param expectedHash - 乐观锁
   * @returns 热应用结果（restart-required）
   */
  async clearDecision(expectedHash: string): Promise<ConfigApplyResult> {
    const written = await this.deps.configAdmin.write((raw) => {
      deleteJsonPath(raw, ['models', 'decision']);
    }, expectedHash);
    this.audit('decision.clear', '移除决策模型配置（微决策走现有路径）', {
      hashBefore: expectedHash,
      hashAfter: written.hash,
      backupPath: written.backupPath,
    });
    return {
      hash: written.hash,
      applied: 'restart-required',
      affectedAgents: [],
      backupPath: written.backupPath,
      warnings: written.warnings,
    };
  }

  /**
   * 三类共享模型分区（embedding/rerank/decision）连通测试——不落盘。
   *
   * 用表单当前值真发一次最小请求（embed 一条 / 重排两条 / 决策一个 noul 问），
   * apiKey 缺省回落盘上已存值（与 PUT 的保留语义同源：mergeRetainedApiKey），
   * `${VAR}` / `${cred:…}` 占位符按运行期同口径展开；provider 引用继承同样生效。
   * 失败一律归一为 { ok: false, error }（不抛），由 UI 直接展示。
   *
   * @param kind - 模型分区（models.embedding / models.rerank / models.decision）
   * @param incoming - 待测表单片段（可未保存、可缺字段）
   * @returns 测试结果（ok=false 时含原因；ok=true 时含实际返回摘要）
   */
  async testModelCapability(
    kind: ModelCapabilityKind,
    incoming: Record<string, unknown>,
  ): Promise<ModelCapabilityTestResult> {
    const secrets = new Set<string>();
    try {
      const modelsRaw = (this.deps.configAdmin.read().raw.models ?? {}) as Record<string, unknown>;
      const stored = modelsRaw[kind] as Record<string, unknown> | undefined;
      const merged = this.mergeRetainedApiKey(incoming, stored);
      const expanded = expandEnvValues(merged, CRED_EXPAND_OPTS);
      const providers = expandEnvValues(
        (modelsRaw.providers ?? {}) as Record<string, unknown>,
        CRED_EXPAND_OPTS,
      );
      // 密钥明文只进请求本身：错误摘要返回前定向擦除（供应商 401 报文可能回显 key 片段）
      if (typeof expanded.apiKey === 'string' && expanded.apiKey) secrets.add(expanded.apiKey);
      for (const p of Object.values(providers)) {
        const k = (p as Record<string, unknown> | null)?.apiKey;
        if (typeof k === 'string' && k) secrets.add(k);
      }
      // 判据与 WebUI 同源：URL 形 apiKey 连请求都不发（保存路径也会被 PUT 拒绝）
      if (isUrlShapedApiKey(expanded.apiKey)) {
        return {
          ok: false,
          error: `${kind}.apiKey looks like a URL — the Base URL was probably pasted into the API key field`,
        };
      }
      if (expanded.enabled === false) {
        return { ok: false, error: '配置已禁用（enabled=false），未发起测试' };
      }
      const models = { providers, [kind]: expanded } as unknown as ModelsConfig;

      switch (kind) {
        case 'embedding': {
          const provider = createEmbeddingProviderFromModels(models);
          if (!provider) return { ok: false, error: '未启用：缺少模型名（model）' };
          const vec = await provider.embed('connectivity test');
          const dimsRaw = expanded.dimensions;
          const dims = typeof dimsRaw === 'number' ? dimsRaw : undefined;
          if (dims !== undefined && vec.length !== dims) {
            return {
              ok: false,
              error: `向量维度不匹配：配置 dimensions=${dims}，服务返回 ${vec.length}`,
            };
          }
          return { ok: true, detail: `向量维度 ${vec.length}` };
        }
        case 'rerank': {
          const provider = createRerankProviderFromModels(models);
          if (!provider) return { ok: false, error: '未启用：缺少模型名（model）' };
          const results = await provider.rerank('connectivity test', [
            'connectivity test',
            'unrelated text',
          ]);
          if (results.length === 0) return { ok: false, error: '服务返回空结果' };
          return {
            ok: true,
            detail: `返回 ${results.length} 条得分（top=${results[0]!.score.toFixed(4)}）`,
          };
        }
        case 'decision': {
          const client = createSystemOneClientFromModels(models);
          if (!client) return { ok: false, error: '未启用：缺少 model / baseUrl / provider 线索' };
          const result = await client.decide('connectivity test', {
            reachable: { type: 'noul', instructions: 'Is this a connectivity test message?' },
          });
          const answer = result.answers.reachable;
          const detail =
            answer?.type === 'noul' ? `noul=${answer.noul.toFixed(3)}` : '已返回结构化判断';
          return { ok: true, detail };
        }
        default:
          return { ok: false, error: `未知模型分区：${String(kind)}` };
      }
    } catch (err) {
      const raw = err instanceof Error ? err.message : String(err);
      return { ok: false, error: scrubSecrets(raw, secrets) };
    }
  }

  /**
   * 写入 models.embedding（整段替换）。
   *
   * 生效边界是 restart-required：knowledge 是独立子进程，embedding provider 只在
   * 子进程启动时注入；报 hot/next-run 都是谎报。
   *
   * @param embedding - embedding 配置片段（apiKey 可为 `${VAR}` 形态；占位符=未改动）
   * @param expectedHash - 乐观锁
   * @returns 热应用结果（applied 恒为 restart-required）
   */
  async updateEmbedding(
    embedding: Record<string, unknown>,
    expectedHash: string,
  ): Promise<ConfigApplyResult> {
    if (!embedding || typeof embedding !== 'object' || Array.isArray(embedding)) {
      throw new Error('embedding must be an object');
    }
    if (isUrlShapedApiKey(embedding.apiKey)) {
      throw new Error(
        'embedding.apiKey looks like a URL — the Base URL was probably pasted into the API key field',
      );
    }
    if (typeof embedding.model !== 'string' || !embedding.model.trim()) {
      throw new Error('embedding.model is required');
    }
    const before = this.deps.configAdmin.read();
    const stored = getJsonPath(before.raw, ['models', 'embedding']) as
      | Record<string, unknown>
      | undefined;
    // apiKey 保留语义统一走 mergeRetainedApiKey（唯一实现点，与 rerank 共用）
    const finalConfig = this.mergeRetainedApiKey(embedding, stored);

    const written = await this.deps.configAdmin.write((raw) => {
      setJsonPath(raw, ['models', 'embedding'], finalConfig);
    }, expectedHash);
    this.audit('embedding.update', `更新向量模型配置（${String(finalConfig.model)}）`, {
      hashBefore: expectedHash,
      hashAfter: written.hash,
      backupPath: written.backupPath,
    });
    return {
      hash: written.hash,
      // knowledge 子进程 + memory 存储都在启动时装配 embedding → 必须重启
      applied: 'restart-required',
      affectedAgents: [],
      backupPath: written.backupPath,
      warnings: written.warnings,
    };
  }

  /**
   * 移除 models.embedding（回到纯关键词检索）。
   *
   * @param expectedHash - 乐观锁
   * @returns 热应用结果（restart-required）
   */
  async clearEmbedding(expectedHash: string): Promise<ConfigApplyResult> {
    const written = await this.deps.configAdmin.write((raw) => {
      deleteJsonPath(raw, ['models', 'embedding']);
    }, expectedHash);
    this.audit('embedding.clear', '移除向量模型配置（退回关键词检索）', {
      hashBefore: expectedHash,
      hashAfter: written.hash,
      backupPath: written.backupPath,
    });
    return {
      hash: written.hash,
      applied: 'restart-required',
      affectedAgents: [],
      backupPath: written.backupPath,
      warnings: written.warnings,
    };
  }

  /**
   * 插件业务配置写盘（arch/plugin-management-webui.md §2，P2b）：**合并语义**——
   * `patch` 逐键 upsert、`unset` 显式删键；`'[redacted]'` 占位值拒收（防 UI 脱敏占位
   * 落盘成真配置）。合并结果过 manifest `configSchema` 校验（validatePluginConfig，
   * 失败抛错）。密钥键「留空保持」= 不出现在 patch 中即可，绝不强制回传现值。
   * 与启停同语义：只写盘、恒 restart-required、不重锚（§1.1）。
   *
   * @param id - 插件 id（须为当前盘点已知 id 且 manifest 可读——不可读无法校验配置形状）
   * @param patch - 逐键 upsert 值
   * @param unset - 显式删除的键（与 patch 同键冲突时报错，不静默裁决）
   * @param expectedHash - 乐观锁
   * @returns 写盘结果（applied: 'restart-required'）
   * @throws {@link ConfigConflictError} 并发冲突；未知 id / 路径 id / 校验失败抛错
   */
  async setPluginConfig(
    id: string,
    patch: Record<string, unknown>,
    unset: string[],
    expectedHash: string,
  ): Promise<ConfigApplyResult> {
    if (id.includes('/')) {
      throw new Error(`plugin "${id}" is a manifest-failure path id; config writes need a real plugin id`);
    }
    const view = this.getPluginsView();
    const row = view.plugins.find((plugin) => plugin.id === id);
    if (!row) {
      throw new Error(`plugin "${id}" not found in current discovery`);
    }
    if (containsRedactedPlaceholder(patch)) {
      throw new Error('patch contains the "[redacted]" masking placeholder; a masked value can never be written back');
    }
    const conflict = Object.keys(patch).filter((key) => unset.includes(key));
    if (conflict.length > 0) {
      throw new Error(`keys both patched and unset: ${conflict.join(', ')} — pick one`);
    }
    // manifest 解析（fail-closed）：已注册插件用内存 manifest（权威）；禁用行回落盘上回读；
    // 都拿不到 → 拒绝写——无法校验配置形状，也不能盲写
    const registered = this.deps.gateway.getPluginManager().getAllPlugins().find((plugin) => plugin.id === id);
    const pluginDir = row.source.path;
    const pluginManifest =
      registered?.manifest ?? (pluginDir === undefined ? null : readPluginManifestFromDisk(pluginDir));
    if (pluginManifest === null || pluginManifest === undefined) {
      throw new Error(`plugin "${id}" manifest is unreadable; refusing config write (cannot validate shape)`);
    }
    const before = this.deps.configAdmin.read();
    const entry = (getJsonPath(before.raw, ['plugins', 'entries', id]) ?? {}) as Record<string, unknown>;
    const currentConfig = (entry.config ?? {}) as Record<string, unknown>;
    const merged: Record<string, unknown> = { ...currentConfig, ...patch };
    for (const key of unset) delete merged[key];
    // schema 校验（失败抛错；返回值含 schema 默认值展开）。校验面按贡献裁决（arch §3）：
    // channel 贡献的 schema 住实例级 options——插件级=默认值层（partial）；
    // provider/tool 贡献的 schema 就是这份 config 本身——full（required 生效）
    const validated = validatePluginConfig(pluginManifest, merged, {
      partial: configSchemaDescribesChannelOptions(pluginManifest),
    });
    const written = await this.deps.configAdmin.write((raw) => {
      const freshEntry = (getJsonPath(raw, ['plugins', 'entries', id]) ?? {}) as Record<string, unknown>;
      setJsonPath(raw, ['plugins', 'entries', id], { ...freshEntry, config: validated });
    }, expectedHash);
    this.audit('plugin.config.update', `更新插件 ${id} 业务配置（重启生效）`, {
      target: id,
      hashBefore: expectedHash,
      hashAfter: written.hash,
      backupPath: written.backupPath,
    });
    // 刻意不重锚（同 setPluginEnabled；plugin-config-write.test 锚定）
    return {
      hash: written.hash,
      applied: 'restart-required',
      affectedAgents: [],
      backupPath: written.backupPath,
      warnings: written.warnings,
    };
  }

  /**
   * upsert provider（L2）：写盘 → 热替换 → 失效引用 agent
   *
   * @param name - provider 名
   * @param providerConfig - provider 配置片段（含 apiKey；`${VAR}` 形态原样写）
   * @param expectedHash - 乐观锁
   * @returns 热应用结果
   * @throws {@link ConfigConflictError} 并发冲突；校验失败
   */
  async upsertProvider(
    name: string,
    providerConfig: Record<string, unknown>,
    expectedHash: string,
  ): Promise<ConfigApplyResult> {
    // 1) 预计算 merged（apiKey 未提供 = 保留现有值，UI「留空保留」语义，服务端单一处理点）
    //    + **先构造 provider**（工厂失败即中止，盘与运行时都不动——两侧永不分歧）
    const snapshot = this.deps.configAdmin.read();
    const existing = getJsonPath(snapshot.raw, ['models', 'providers', name]) as
      | Record<string, unknown>
      | undefined;
    const appliedConfig =
      providerConfig.apiKey === undefined && existing && typeof existing === 'object'
        ? { ...providerConfig, apiKey: existing.apiKey }
        : providerConfig;
    // options 中的回显占位符（RedactedSecret 形状）= 「客户端未改动」：还原
    // 存储值（与 apiKey「留空保留」同一处理点），无存储值则丢键——占位符
    // 绝不落盘，否则一次表单保存就会用 {configured,ref} 覆盖真 secret。
    const secretOptionKeys =
      typeof providerConfig.plugin === 'string'
        ? (this.deps.gateway.getPluginSecretOptions('provider', providerConfig.plugin) ?? [])
        : [];
    const finalConfig = resolveEchoPlaceholders(
      appliedConfig,
      existing && typeof existing === 'object'
        ? (existing as { options?: Record<string, unknown> })
        : undefined,
      secretOptionKeys,
    );
    const provider = await this.deps.providerFactory(name, expandEnvValues(finalConfig, CRED_EXPAND_OPTS));

    // 2) 写盘（乐观锁 + 全量校验 + 备份）；失败 → 运行时未动 + 撤销预构建实例的
    //    验收（live 必须始终等于宿主路由集）
    let refsAfter: string[] = [];
    const written = await this.deps.configAdmin
      .write((raw) => {
        setJsonPath(raw, ['models', 'providers', name], finalConfig);
        refsAfter = findProviderReferences(raw, name);
      }, expectedHash)
      .catch((err: unknown) => {
        this.deps.gateway.discardProviderInstance?.(provider);
        throw err;
      });

    // 3) 热应用
    const affected = extractAgentIds(refsAfter);
    await this.deps.gateway.replaceProvider(provider, expandEnvValues(finalConfig, CRED_EXPAND_OPTS), affected);
    this.audit('provider.upsert', `upsert provider（${appliedConfig.baseUrl ?? ''}）`, {
      target: name,
      hashBefore: expectedHash,
      hashAfter: written.hash,
      backupPath: written.backupPath,
    });
    return { hash: written.hash, applied: 'next-run', affectedAgents: affected, backupPath: written.backupPath, warnings: written.warnings };
  }

  /**
   * 盘 → 运行时全量热应用（M-6 根治：向导产物接 ApplyEngine）。
   *
   * 语义：octopi.json 已是真相（写盘方已完成），本方法只做「盘 → 运行时」重放——
   * L0（level 路由）+ L2（providers 全量重建，staging 后原子 swap——评审 M4）+ L1
   * （config agents 定义重建 + 构建全量失效；registry agents 不动——评审 B4：
   * invalidateAllAgentBuilds 重建用的是旧 definition 快照，model 变更必须重解析）。
   * 与 CRUD 热应用共用同一 ApplyEngine 通路（不另起炉灶）。
   * L3（channels/web/knowledge 端口）不在热应用范围——若向导改了这些，仍需重启
   * （向导产物不碰端口，正常路径全覆盖）。
   *
   * @returns 应用摘要；任一 provider 构造失败即抛且运行时零变更（staging 先行）
   */
  async applyFromDisk(): Promise<{
    providers: string[];
    removedProviders: string[];
    agentsInvalidated: boolean;
    warnings: string[];
  }> {
    const snapshot = this.deps.configAdmin.read();
    // 向导落盘的 console 署名（H1 对齐）：向导写入 deploymentMode/language（安全边界段）与
    // providers/agent.model（不在指纹切面）——不重锚的话，启动期指纹 vs 盘上新值恒漂移，
    // 完成后任何人的下一次 run 都被 security_config_drift 拒（真机复现：新建 member 对话即报）。
    // 白名单只放向导写声明过的两个安全段（防白洗仍由 allowedChanged 兜底：范围外变化拒锚）。
    const reattestWarnings = this.reattestAfterSecurityWrite(snapshot, ['deploymentMode', 'language'], 'onboarding');
    const raw = snapshot.raw as Record<string, unknown>;
    const level = getJsonPath(raw, ['models', 'level']) as
      | Record<string, { primary: string; fallback?: string[] }>
      | undefined;
    this.deps.gateway.setModelLevels(level && typeof level === 'object' ? level : undefined);

    // L2 staging：全部构造成功后才 swap（M4——任一失败运行时零变更，不产混合态）
    const providers = (getJsonPath(raw, ['models', 'providers']) ?? {}) as Record<string, Record<string, unknown>>;
    const staged: Array<{ name: string; config: Record<string, unknown>; provider: unknown }> = [];
    for (const [name, cfg] of Object.entries(providers)) {
      if (!cfg || typeof cfg !== 'object') continue;
      const expanded = expandEnvValues(cfg, CRED_EXPAND_OPTS);
      staged.push({ name, config: expanded, provider: await this.deps.providerFactory(name, expanded) });
    }
    for (const s of staged) {
      await this.deps.gateway.replaceProvider(s.provider as never, s.config, []);
    }
    // m6：盘上已删/改名的 provider 摘除（对比运行时名单）
    const onDisk = new Set(staged.map((s) => s.name));
    const removed: string[] = [];
    for (const name of this.deps.gateway.getProviderNames()) {
      if (!onDisk.has(name)) {
        await this.deps.gateway.removeProvider(name, []);
        removed.push(name);
      }
    }

    // B4：config agents 定义重建（model 快照重解析）；registry agents 不在此域（不覆盖）
    const agentEntries = (getJsonPath(raw, ['agents']) ?? []) as Array<Record<string, unknown>>;
    for (const entry of agentEntries) {
      if (!entry || typeof entry !== 'object') continue;
      this.deps.gateway.registerAgent(this.deps.agentDefFactory(entry, raw as never));
    }
    await this.deps.gateway.invalidateAllAgentBuilds();
    // B4 深层：run worker 独立进程的 provider 表随热应用同步（boot 快照过期否则 409）
    await this.deps.gateway.reloadProvidersOnFleet(
      Object.fromEntries(staged.map((s) => [s.name, s.config])),
    );
    this.audit(
      'config.applyFromDisk',
      `向导产物热应用（providers: ${staged.map((s) => s.name).join(', ') || 'none'}；removed: ${removed.join(', ') || 'none'}；agents: ${agentEntries.length}）`,
      { hashAfter: snapshot.hash },
    );
    return {
      providers: staged.map((s) => s.name),
      removedProviders: removed,
      agentsInvalidated: true,
      warnings: reattestWarnings,
    };
  }

  /**
   * 删除 provider（L2）：引用完整性把关 → 写盘 → 热摘除
   *
   * @param name - provider 名
   * @param expectedHash - 乐观锁
   * @returns 热应用结果
   * @throws 有 agent 引用时拒绝（fail-loud）；{@link ConfigConflictError} 并发冲突
   */
  async deleteProvider(name: string, expectedHash: string): Promise<ConfigApplyResult> {
    const before = this.deps.configAdmin.read();
    const refs = findProviderReferences(before.raw, name);
    if (refs.length > 0) {
      throw new Error(`provider "${name}" is still referenced: ${refs.join(', ')}`);
    }
    const written = await this.deps.configAdmin.write((raw) => {
      deleteJsonPath(raw, ['models', 'providers', name]);
    }, expectedHash);
    await this.deps.gateway.removeProvider(name, []);
    this.audit('provider.delete', '删除 provider', {
      target: name,
      hashBefore: expectedHash,
      hashAfter: written.hash,
      backupPath: written.backupPath,
    });
    return { hash: written.hash, applied: 'next-run', affectedAgents: [], backupPath: written.backupPath, warnings: written.warnings };
  }

  /**
   * 更新 level 路由：写盘 → 影子同步 → **全量重建 agent**（levelMap 被 builder 捕获，
   * 已建 agent 需重建才真正生效——不谎报 'hot'，如实返回 next-run）
   *
   * @param level - level 映射（primary/fallback），必须为对象（空体 400，防误清空）
   * @param expectedHash - 乐观锁
   * @returns 热应用结果
   */
  async updateLevels(
    level: Record<string, { primary: string; fallback?: string[] }>,
    expectedHash: string,
  ): Promise<ConfigApplyResult> {
    if (!level || typeof level !== 'object' || Array.isArray(level)) {
      throw new Error('level must be an object: level name → { primary, fallback? }');
    }
    const written = await this.deps.configAdmin.write((raw) => {
      setJsonPath(raw, ['models', 'level'], level);
    }, expectedHash);
    this.deps.gateway.setModelLevels(level);
    await this.deps.gateway.invalidateAllAgentBuilds();
    this.audit('levels.update', `更新模型分级路由（${Object.keys(level).join(', ')}）`, {
      hashBefore: expectedHash,
      hashAfter: written.hash,
      backupPath: written.backupPath,
    });
    return { hash: written.hash, applied: 'next-run', affectedAgents: [], backupPath: written.backupPath, warnings: written.warnings };
  }

  /**
   * 浏览器引擎视图（WebUI 设置页）：engine + hash（乐观锁）。
   *
   * @returns 当前 browser.engine（缺省 auto）与配置 hash
   */
  getBrowserView(): { engine: string; hash: string } {
    const { raw, hash } = this.deps.configAdmin.read();
    const browser = (raw.browser ?? {}) as Record<string, unknown>;
    return {
      engine: typeof browser.engine === 'string' ? browser.engine : 'auto',
      hash,
    };
  }

  /**
   * 插件管理面视图（WebUI 设置页「插件」tab；arch/plugin-management-webui.md §2）：
   * loader 运行态 + raw 配置引用聚合。纯只读，不碰运行时。
   *
   * @returns 插件列表行 + 全局发现诊断残余 + 配置 hash（乐观锁）
   */
  getPluginsView(): { plugins: PluginAdminRow[]; issues: PluginDiagnostic[]; hash: string } {
    const { raw, hash } = this.deps.configAdmin.read();
    const manager = this.deps.gateway.getPluginManager();
    const view = buildPluginAdminRows({
      loaded: manager.getAllPlugins(),
      diagnostics: manager.getDiagnostics(),
      rawConfig: raw,
      factoryRoot: factoryPluginsRoot(),
      readManifest: readPluginManifestFromDisk,
    });
    return { ...view, hash };
  }

  /**
   * 插件管理面详情：manifest 投影 + 脱敏配置 + 该插件全量诊断。
   *
   * @param id - 插件 id（或 manifest 读失败行的路径 id）
   * @returns 详情 + 配置 hash；未发现该 id 时 undefined
   */
  getPluginDetail(id: string): { detail: PluginAdminDetail; hash: string } | undefined {
    const { raw, hash } = this.deps.configAdmin.read();
    const manager = this.deps.gateway.getPluginManager();
    const detail = buildPluginAdminDetail(
      {
        loaded: manager.getAllPlugins(),
        diagnostics: manager.getDiagnostics(),
        rawConfig: raw,
        factoryRoot: factoryPluginsRoot(),
        readManifest: readPluginManifestFromDisk,
        // 诊断失败降级 null（契约：runDoctor 不抛）
        runDoctor: (path: string) => {
          try {
            return doctorPlugin(path);
          } catch {
            return null;
          }
        },
      },
      id,
    );
    return detail === undefined ? undefined : { detail, hash };
  }

  /**
   * 插件启停写盘（arch/plugin-management-webui.md §2）：写 `entries[id].enabled`。
   * `plugins` 段是安全字段（§1.1）——只写盘、不热应用，恒 restart-required；
   * 重启后安全指纹重锚生效。enable/disable 的认证闸在路由层（拍板 #2，双向）。
   *
   * @param id - 插件 id（须为当前盘点已知的非路径 id；manifest 读失败行不可寻址）
   * @param enabled - 目标启停
   * @param expectedHash - 乐观锁
   * @returns 写盘结果（applied: 'restart-required'）
   * @throws {@link ConfigConflictError} 并发冲突；未知 id / 路径 id 抛错（防错拼写写垃圾条目）
   */
  async setPluginEnabled(
    id: string,
    enabled: boolean,
    expectedHash: string,
  ): Promise<ConfigApplyResult> {
    if (id.includes('/')) {
      throw new Error(`plugin "${id}" is a manifest-failure path id; enable/disable needs a real plugin id`);
    }
    const view = this.getPluginsView();
    const row = view.plugins.find((plugin) => plugin.id === id);
    if (!row) {
      throw new Error(`plugin "${id}" not found in current discovery`);
    }
    const written = await this.deps.configAdmin.write((raw) => {
      // 单次 write 内完成 entry 合并（并发以 expectedHash 收口；entry 现值同快照读取）
      const entry = (getJsonPath(raw, ['plugins', 'entries', id]) ?? {}) as Record<string, unknown>;
      setJsonPath(raw, ['plugins', 'entries', id], { ...entry, enabled });
    }, expectedHash);
    this.audit(enabled ? 'plugin.enable' : 'plugin.disable', `${enabled ? '启用' : '禁用'}插件 ${id}（重启生效）`, {
      hashBefore: expectedHash,
      hashAfter: written.hash,
      backupPath: written.backupPath,
    });
    // 刻意不重锚（plugin-config-write.test 锚定）：插件=代码装载面，保留漂移态
    // 逼重启 + 宿主确认（对齐 resetRuntimeConfig 对顶层安全段的既有语义）
    return {
      hash: written.hash,
      applied: 'restart-required',
      affectedAgents: [],
      backupPath: written.backupPath,
      warnings: written.warnings,
    };
  }

  /**
   * 更新 browser.engine（生效边界 = 配置热生效 L1：新 run 生效，在跑 run 用旧配置跑完——
   * 浏览器服务按 run 装配，无需运行时 apply）。
   *
   * @param engine - 引擎名（auto | playwright | stealth | rebrowser | camoufox | cdp-attach | cloud）
   * @param expectedHash - 乐观锁 hash（手改并发冲突时写层报错）
   * @returns 写结果（新 hash / backupPath / warnings）
   */
  async updateBrowserEngine(engine: string, expectedHash: string): Promise<ConfigApplyResult> {
    const allowed = new Set([
      'auto',
      'playwright',
      'stealth',
      'rebrowser',
      'camoufox',
      'cdp-attach',
      'cloud',
    ]);
    if (!allowed.has(engine)) {
      throw new Error(`unknown browser engine "${engine}"`);
    }
    const written = await this.deps.configAdmin.write((raw) => {
      setJsonPath(raw, ['browser', 'engine'], engine);
    }, expectedHash);
    this.audit('browser.engine.update', `切换浏览器引擎为 ${engine}`, {
      hashBefore: expectedHash,
      hashAfter: written.hash,
      backupPath: written.backupPath,
    });
    return {
      hash: written.hash,
      applied: 'next-run',
      affectedAgents: [],
      backupPath: written.backupPath,
      warnings: written.warnings,
    };
  }

  /**
   * 连通测试 + 模型清单拉取（不落盘）
   *
   * 缺省字段（apiKey/baseUrl/api）回落到盘上已存 provider——编辑现有 provider
   * 测试时不必重填密钥（UI 回显脱敏拿不到明文）。
   *
   * @param name - provider 名（用于回落取已存配置）
   * @param providerConfig - 待测表单值（可未保存、可缺字段）
   * @returns 发现结果（ok=false 时含原因）
   */
  async testProvider(
    name: string,
    providerConfig: Record<string, unknown>,
  ): Promise<DiscoverModelsResult> {
    const stored = getJsonPath(this.deps.configAdmin.read().raw, ['models', 'providers', name]) as
      | Record<string, unknown>
      | undefined;
    const merged = { ...(stored ?? {}), ...providerConfig };
    // 模型发现探测按协议族走（api 声明的端点）；叠加的 plugin 方言不改变发现协议。
    // 协议族判别优先级：api 声明 > 插件注册声明的 defaultApi（工厂内部分支的
    // 同一缺省——插件知道「无 api 时按哪个协议处理」）> 未知（fail-loud 拒绝
    // 探测，禁止把协议族未知的条目错发成 openai-completions 探测）。
    // 判别用「这次提交后生效的 api/plugin」（posted 显式字段优先，双缺省才回落 stored），
    // 与 upsertProvider 的整段替换语义一致
    const effectiveApi = providerConfig.api ?? stored?.api;
    const effectivePlugin = providerConfig.plugin ?? stored?.plugin;
    let probeApi = effectiveApi;
    if (probeApi === undefined && typeof effectivePlugin === 'string' && effectivePlugin.length > 0) {
      // 协议族判别回落：插件注册声明的 defaultApi（工厂内部分支的同一缺省）
      const record = this.deps.gateway.resolvePluginProviderFactory(effectivePlugin);
      const declared = record?.defaultApi;
      if (declared === 'openai-completions' || declared === 'anthropic-messages') probeApi = declared;
    }
    if (probeApi === undefined && typeof effectivePlugin === 'string' && effectivePlugin.length > 0) {
      return {
        ok: false,
        models: [],
        error: `模型发现不支持未声明 API 协议的插件 Provider（plugin=${merged.plugin}）；该插件未声明缺省协议族，请在表单选择 API 协议后重试，或手动填写模型清单`,
      };
    }
    const rawKey = typeof merged.apiKey === 'string' ? merged.apiKey : '';
    // 探针模型：清单接口不可用时用首个已配模型发一次最小对话
    const mergedModels = Array.isArray(merged.models) ? merged.models : [];
    const knownModels = mergedModels
      .map((m) => {
        if (typeof m === 'string') return { id: m };
        const entry = m as { id?: unknown; name?: unknown };
        const id = typeof entry?.id === 'string' ? entry.id : typeof entry?.name === 'string' ? entry.name : '';
        if (!id) return null;
        return typeof entry?.name === 'string' && entry.name ? { id, name: entry.name } : { id };
      })
      .filter((m): m is { id: string; name?: string } => m !== null);
    const probeModel =
      knownModels[0]?.id ?? (typeof merged.defaultModel === 'string' ? merged.defaultModel : undefined);
    return discoverProviderModels({
      baseUrl: expandEnvPlaceholders(String(merged.baseUrl ?? ''), CRED_EXPAND_OPTS),
      apiKey: expandEnvPlaceholders(rawKey, CRED_EXPAND_OPTS),
      api: (probeApi ?? 'openai-completions') === 'anthropic-messages' ? 'anthropic-messages' : 'openai-completions',
      ...(probeModel ? { probeModel } : {}),
      ...(knownModels.length ? { knownModels } : {}),
    });
  }

  /**
   * agent 列表视图（注册表唯一权威 + raw 条目补充）
   *
   * @returns 每个 agent 的 id / persona / model / effectMode / tools / traits / 工作目录（workspace + transactionRoots）+ 顶层全局根清单 + hash
   */
  getAgentsView(): {
    agents: Array<{
      id: string;
      persona: { name: string; description: string };
      model: unknown;
      effectMode: string;
      effectModeSource: 'agent' | 'global' | 'default';
      tools: { allow: string[]; deny: string[] };
      traits: string[];
      workspace: string;
      transactionRoots: string[];
      hasOwnEffectPolicy: boolean;
    }>;
    globalTransactionRoots: string[];
    /** 顶层 effectPolicy.mode 缺省值（「继承全局」的实际去向；F-6 透明展示） */
    globalEffectMode: string;
    hash: string;
  } {
    const { raw, hash } = this.deps.configAdmin.read();
    const rawAgents = Array.isArray(raw.agents) ? (raw.agents as Array<Record<string, unknown>>) : [];
    const registered = this.deps.gateway.getRegisteredAgents();
    const topEffectPolicy = (raw.effectPolicy ?? {}) as { transactionRoots?: string[]; mode?: string };
    const agents = registered.map((reg) => {
      const entry = rawAgents.find((a) => a.id === reg.id) ?? {};
      const persona = (entry.persona ?? {}) as { name?: string; description?: string };
      const tools = (entry.tools ?? {}) as { allow?: string[]; deny?: string[] };
      const effectPolicy = (entry.effectPolicy ?? {}) as { transactionRoots?: string[] };
      return {
        id: reg.id,
        persona: { name: persona.name ?? reg.id, description: persona.description ?? '' },
        model: reg.model,
        effectMode: reg.effectMode,
        effectModeSource: reg.effectModeSource,
        tools: { allow: tools.allow ?? [], deny: tools.deny ?? [] },
        traits: Array.isArray(entry.traits) ? (entry.traits as string[]) : [],
        workspace: typeof entry.workspace === 'string' ? entry.workspace : '',
        transactionRoots: Array.isArray(effectPolicy.transactionRoots)
          ? effectPolicy.transactionRoots
          : [],
        hasOwnEffectPolicy: entry.effectPolicy != null && typeof entry.effectPolicy === 'object',
      };
    });
    return {
      agents,
      globalTransactionRoots: Array.isArray(topEffectPolicy.transactionRoots)
        ? topEffectPolicy.transactionRoots
        : [],
      // 顶层缺省 = 全局生效模式（省略 mode = 引擎缺省 workspace）
      globalEffectMode: typeof topEffectPolicy.mode === 'string' ? topEffectPolicy.mode : 'workspace',
      hash,
    };
  }

  /**
   * 新增 agent（L1）：**预构造（fail-safe）→ 写盘 → scaffold → 注册 + 立即重建**
   *
   * 顺序保证：构造失败不动盘/文件；写盘失败不动文件态；scaffold 只在写盘成功后。
   * 条目自动补全 home/workspace/skillDirectory（与 octopi init 同源，persona 才会被加载）。
   *
   * @param req - 创建请求（agents[] 条目 + 可选渲染后 AGENTS.md + hash）
   * @returns 热应用结果（affectedAgents=[新 id]）
   * @throws id 缺失/非法/重名、model 无法解析、{@link ConfigConflictError} 并发冲突、校验失败
   */
  async createAgent(req: CreateAgentRequest): Promise<ConfigApplyResult> {
    const agentId = typeof req.agent.id === 'string' ? req.agent.id.trim() : '';
    assertSafeConfigName(agentId);
    const snapshot = this.deps.configAdmin.read();
    const rawAgents = Array.isArray(snapshot.raw.agents) ? (snapshot.raw.agents as Array<Record<string, unknown>>) : [];
    if (rawAgents.some((a) => a.id === agentId)) {
      throw new Error(`agent already exists: ${agentId}`);
    }

    // 条目归一化 + 三字段补全（#16 id 归一；#1 home/workspace/skillDirectory）
    const paths = this.deps.agentFiles.pathsOf(agentId);
    const entry: Record<string, unknown> = { ...req.agent, id: agentId };
    if (!entry.home) entry.home = paths.home;
    if (!entry.workspace) entry.workspace = paths.workspace;
    if (!entry.skillDirectory) entry.skillDirectory = paths.skillDirectory;

    // §4.3.1：安全字段不进热应用（预构造阶段拒绝，盘与文件态都不动）
    this.assertHotApplyAllowed(entry);

    // 类型模板载荷预校验（纯校验；失败即中止，盘与文件态都不动——
    // 否则写盘后再 scaffold 失败会留下「配置里存在、home 无 persona」的幽灵 agent）
    if (req.agentsMd !== undefined && !req.agentsMd.trim()) {
      throw new Error('agentsMd must be a non-empty string');
    }
    for (const f of req.personaFiles ?? []) assertSafePersonaFileName(f.file);
    for (const s of req.skills ?? []) assertSafeConfigName(s.id);

    // 预构造（失败即中止，盘与文件态都不动）
    const previewRaw = { ...snapshot.raw, agents: [...rawAgents, entry] };
    const def = this.deps.agentDefFactory(entry, previewRaw);

    // 写盘（乐观锁 + 全量校验）
    const written = await this.deps.configAdmin.write((raw) => {
      const agents = Array.isArray(raw.agents) ? (raw.agents as unknown[]) : [];
      agents.push(entry);
      raw.agents = agents;
    }, req.hash);

    // S1：署名紧跟写盘（attestation 描述盘上文件，非内存注册表；热应用失败不撤销署名）
    const warnings = this.reattestAfterSecurityWrite(written, ['agents'], agentId);

    // 文件态（写盘成功后）。带模板创建 = 创建语义：AGENTS.md 覆写 + 四件套整体
    // 替换 + skills 落盘（与 CLI 向导同实现）；缺省四件套语言取配置 language
    await this.deps.agentFiles.scaffold(agentId, {
      agentsMd: req.agentsMd,
      personaFiles: req.personaFiles,
      skills: req.skills,
      workspace: typeof entry.workspace === 'string' ? expandHomePath(entry.workspace) : undefined,
      // 产物语言：请求显式 lang > 配置 language > zh（单请求内自洽，防混语 agent）
      lang: req.lang ?? (snapshot.raw.language === 'en' ? 'en' : 'zh'),
    });

    // 热应用：注册 + 立即重建（触发路径零窗口）
    this.deps.gateway.registerAgent(def);
    await this.deps.gateway.invalidateAgentBuild(agentId);
    this.audit('agent.create', `新增 agent（model=${String(entry.model ?? '')}，安全组=${String((entry.effectPolicy as { mode?: string } | undefined)?.mode ?? '全局')}）`, {
      target: agentId,
      hashBefore: req.hash,
      hashAfter: written.hash,
      backupPath: written.backupPath,
    });
    return {
      hash: written.hash,
      applied: 'next-run',
      affectedAgents: [agentId],
      backupPath: written.backupPath,
      warnings,
    };
  }

  /**
   * 更新 agent（L1）：**预构造 → 写盘（字段级合并）→ 注册 + 立即重建**
   *
   * 合并语义（UI 只发编辑字段，未展示字段如 home/skills/delegation 不丢）：
   * - `effectPolicy` / `tools` **二级浅合并**（只改发来的子键，`tools.denyCapabilities` 等保留）
   * - 字段值 `null` = **删除该键**（如 `effectPolicy: null` 恢复继承全局）
   * - 其余顶层字段整体替换（persona 等对象由调用方发全量）
   *
   * @param agentId - agent id
   * @param agentEntry - agents[] 条目变更字段（id 不可变）
   * @param expectedHash - 乐观锁
   * @returns 热应用结果
   * @throws agent 不存在、id 不符、model 无法解析、{@link ConfigConflictError} 并发冲突
   */
  async updateAgent(
    agentId: string,
    agentEntry: Record<string, unknown>,
    expectedHash: string,
  ): Promise<ConfigApplyResult> {
    assertSafeConfigName(agentId);
    if (agentEntry.id !== undefined && agentEntry.id !== agentId) {
      throw new Error(`agent id mismatch: ${agentId} != ${String(agentEntry.id)}`);
    }
    const snapshot = this.deps.configAdmin.read();
    const rawAgents = Array.isArray(snapshot.raw.agents) ? (snapshot.raw.agents as Array<Record<string, unknown>>) : [];
    const old = rawAgents.find((a) => a.id === agentId);
    if (!old) throw new Error(`agent not found: ${agentId}`);

    // §4.3.1：安全字段不进热应用。判据是**本次提交字段**（agentEntry）而非合并结果——
    // old 里历史遗留的安全字段（重启生效写入的）不应阻断「只改 mode」这类合法热改。
    this.assertHotApplyAllowed(agentEntry);
    const mergedEntry: Record<string, unknown> = { ...old };
    for (const [key, value] of Object.entries(agentEntry)) {
      if (value === null) {
        delete mergedEntry[key];
      } else if ((key === 'effectPolicy' || key === 'tools') && value && typeof value === 'object') {
        // 字段级浅合并：部分更新只发自己管的字段（UI 即此契约），未提及字段
        // （如 tools.denyCapabilities 能力黑名单）绝不能被整体替换抹掉（B1：安全收紧项丢失）。
        // 子键 null = 删该子键（逐键兜底语义：删键 = 该键改回跟随全局缺省）；
        // 合并后为空对象 = 整键无内容，删键保持「完全跟随全局」干净形态。
        const base =
          mergedEntry[key] && typeof mergedEntry[key] === 'object'
            ? (mergedEntry[key] as Record<string, unknown>)
            : {};
        const merged: Record<string, unknown> = { ...base };
        for (const [sub, subValue] of Object.entries(value as Record<string, unknown>)) {
          if (subValue === null) delete merged[sub];
          else merged[sub] = subValue;
        }
        if (Object.keys(merged).length === 0) delete mergedEntry[key];
        else mergedEntry[key] = merged;
      } else {
        mergedEntry[key] = value;
      }
    }
    mergedEntry.id = agentId;

    // 预构造（失败即中止，盘不动）
    const previewRaw = {
      ...snapshot.raw,
      agents: rawAgents.map((a) => (a.id === agentId ? mergedEntry : a)),
    };
    const def = this.deps.agentDefFactory(mergedEntry, previewRaw);

    const written = await this.deps.configAdmin.write((raw) => {
      const agents = Array.isArray(raw.agents) ? (raw.agents as Array<Record<string, unknown>>) : [];
      const idx = agents.findIndex((a) => a.id === agentId);
      if (idx < 0) throw new Error(`agent not found: ${agentId}`);
      agents[idx] = mergedEntry;
    }, expectedHash);

    // S1：署名紧跟写盘（热应用失败不撤销署名）
    const warnings = this.reattestAfterSecurityWrite(written, ['agents'], agentId);
    this.deps.gateway.registerAgent(def);
    await this.deps.gateway.invalidateAgentBuild(agentId);
    this.audit('agent.update', `更新 agent 字段：${Object.keys(agentEntry).join(', ')}`, {
      target: agentId,
      hashBefore: expectedHash,
      hashAfter: written.hash,
      backupPath: written.backupPath,
    });
    return {
      hash: written.hash,
      applied: 'next-run',
      affectedAgents: [agentId],
      backupPath: written.backupPath,
      warnings,
    };
  }

  /**
   * 下线 agent（L1）：写盘移除 → 注册表摘除（home/persona 文件态保留）
   *
   * @param agentId - agent id
   * @param expectedHash - 乐观锁
   * @returns 热应用结果
   * @throws agent 不存在、{@link ConfigConflictError} 并发冲突
   */
  async deleteAgent(agentId: string, expectedHash: string): Promise<ConfigApplyResult> {
    assertSafeConfigName(agentId);
    const written = await this.deps.configAdmin.write((raw) => {
      const agents = Array.isArray(raw.agents) ? (raw.agents as Array<Record<string, unknown>>) : [];
      const idx = agents.findIndex((a) => a.id === agentId);
      if (idx < 0) throw new Error(`agent not found: ${agentId}`);
      // 护栏（P3）：在串行写区内再断言（防并发双删）；存在性优先（未知 id 报 not found）
      if (agents.length <= 1) {
        throw new Error(
          `refusing to remove the last agent ("${agentId}")：系统至少保留一个 agent；如需替换请先新建再删除`,
        );
      }
      agents.splice(idx, 1);
    }, expectedHash);
    // S1：署名紧跟写盘（热应用失败不撤销署名）
    const warnings = this.reattestAfterSecurityWrite(written, ['agents'], agentId);
    this.deps.gateway.removeAgent(agentId);
    this.audit('agent.delete', `下线 agent（home/persona 保留）`, {
      target: agentId,
      hashBefore: expectedHash,
      hashAfter: written.hash,
      backupPath: written.backupPath,
    });
    return {
      hash: written.hash,
      applied: 'next-run',
      affectedAgents: [],
      backupPath: written.backupPath,
      warnings,
    };
  }

  /**
   * 解析 persona 归属（#9）：注册表条目的 home 优先；inline persona（显式
   * systemPrompt）不挂 AGENTS.md resolver，编辑无意义 → 拒绝
   *
   * @param agentId - agent id
   * @returns persona 归属（home 路径或 inline 标记）
   * @throws agent 不在注册表 / inline persona
   */
  private resolvePersonaTarget(agentId: string): { home: string | undefined } {
    const def = this.deps.gateway.getAgentDefinition(agentId);
    if (!def) {
      throw new Error(`agent not found: ${agentId}`);
    }
    if (def.persona?.systemPrompt) {
      throw new Error(
        `agent "${agentId}" uses inline persona (persona.systemPrompt)：AGENTS.md 不生效，无法经此编辑`,
      );
    }
    return { home: def.home || undefined };
  }

  /**
   * 读 persona（AGENTS.md 全文）
   *
   * @param agentId - agent id
   * @returns 内容 + 内容 hash（乐观锁）；文件不存在 content=null
   * @throws agent 不在注册表 / inline persona
   */
  getPersona(agentId: string): { content: string | null; hash: string } {
    assertSafeConfigName(agentId);
    const { home } = this.resolvePersonaTarget(agentId);
    const content = this.deps.agentFiles.readPersona(agentId, home);
    return { content, hash: computeConfigHash(content ?? '') };
  }

  /**
   * 写 persona（AGENTS.md）：写文件 + 立即重建（builder 指纹缓存自动重读）
   *
   * @param agentId - agent id
   * @param content - AGENTS.md 全文
   * @param expectedHash - 内容 hash（乐观锁）
   * @returns 新内容 hash
   * @throws agent 不在注册表 / inline persona / {@link ConfigConflictError} 并发冲突
   */
  async updatePersona(
    agentId: string,
    content: string,
    expectedHash: string,
  ): Promise<{ hash: string }> {
    assertSafeConfigName(agentId);
    const { home } = this.resolvePersonaTarget(agentId);
    const current = this.deps.agentFiles.readPersona(agentId, home);
    const currentHash = computeConfigHash(current ?? '');
    if (currentHash !== expectedHash) {
      throw new ConfigConflictError(currentHash);
    }
    this.deps.agentFiles.writePersona(agentId, content, home);
    await this.deps.gateway.invalidateAgentBuild(agentId);
    this.audit('persona.update', '更新 AGENTS.md（新会话生效）', {
      target: agentId,
      hashAfter: computeConfigHash(content),
    });
    return { hash: computeConfigHash(content) };
  }

  /**
   * 列出 persona/ 补充件（控制台多文件编辑的清单）
   *
   * @param agentId - agent id
   * @returns `file + content + hash`（按文件名排序）；目录不存在返回空数组
   * @throws agent 不在注册表
   */
  listPersonaFiles(agentId: string): Array<{ file: string; content: string; hash: string }> {
    assertSafeConfigName(agentId);
    const { home } = this.resolvePersonaTarget(agentId);
    return this.deps.agentFiles
      .readPersonaFiles(agentId, home)
      .map((f) => ({ ...f, hash: computeConfigHash(f.content) }));
  }

  /**
   * 读单个 persona/ 补充件
   *
   * @param agentId - agent id
   * @param file - 裸文件名（如 `10-soul.md`）
   * @returns 内容 + 内容 hash；文件不存在 content=null、hash=空内容 hash（便于首建）
   * @throws agent 不在注册表 / 文件名非法
   */
  getPersonaFile(agentId: string, file: string): { content: string | null; hash: string } {
    assertSafeConfigName(agentId);
    assertSafePersonaFileName(file);
    const { home } = this.resolvePersonaTarget(agentId);
    const found = this.deps.agentFiles.readPersonaFiles(agentId, home).find((f) => f.file === file);
    const content = found?.content ?? null;
    return { content, hash: computeConfigHash(content ?? '') };
  }

  /**
   * 写单个 persona/ 补充件（不存在则创建）：乐观锁 + 立即重建 + 审计
   *
   * @param agentId - agent id
   * @param file - 裸文件名
   * @param content - 文件全文
   * @param expectedHash - 当前内容 hash（{@link getPersonaFile} 取得；空文件 = 空内容 hash）
   * @returns 新内容 hash
   * @throws agent 不在注册表 / 文件名非法 / {@link ConfigConflictError} 并发冲突
   */
  async updatePersonaFile(
    agentId: string,
    file: string,
    content: string,
    expectedHash: string,
  ): Promise<{ hash: string }> {
    assertSafeConfigName(agentId);
    assertSafePersonaFileName(file);
    const { home } = this.resolvePersonaTarget(agentId);
    const current = this.deps.agentFiles
      .readPersonaFiles(agentId, home)
      .find((f) => f.file === file)?.content;
    const currentHash = computeConfigHash(current ?? '');
    if (currentHash !== expectedHash) {
      throw new ConfigConflictError(currentHash);
    }
    this.deps.agentFiles.writePersonaFile(agentId, file, content, home);
    await this.deps.gateway.invalidateAgentBuild(agentId);
    this.audit('persona.update', `更新 persona/${file}（新会话生效）`, {
      target: agentId,
      file,
      hashAfter: computeConfigHash(content),
    });
    return { hash: computeConfigHash(content) };
  }

  /**
   * 列出配置备份（回滚 UI 用）
   *
   * @returns 备份清单（时间倒序）；端口不支持时返回空数组
   */
  listBackups(): Array<{ path: string; mtimeMs: number; size: number }> {
    return this.deps.configAdmin.listBackups?.() ?? [];
  }

  /**
   * 回滚到备份（P3）：预构造备份全量（fail-safe）→ 写盘 → 运行时全量重置
   *
   * @param backupPath - 备份路径（须在配置目录内）
   * @param expectedHash - 乐观锁（当前配置 hash）
   * @returns 热应用结果（affectedAgents=全部重建的 agent）
   * @throws 备份损坏 / 构造失败（盘不动）、{@link ConfigConflictError} 并发冲突
   */
  async rollbackTo(backupPath: string, expectedHash: string): Promise<ConfigApplyResult> {
    const backupText = this.deps.configAdmin.readBackup?.(backupPath);
    if (backupText === undefined) {
      throw new Error('config admin port does not support backups');
    }
    const backupRaw = JSON.parse(backupText) as Record<string, unknown>;
    const beforeRaw = this.deps.configAdmin.read().raw;

    // L3 段对比（#4）：channels/web/knowledge/embedding/rerank/decision 不在热应用覆盖内 → 重启才生效。
    // 顶层 effectPolicy/security/plugins 同理（M3）：resetRuntimeConfig 只重置
    // providers/agents/levels，**顶层安全策略运行时不改**——回滚若动了它们必须报
    // restart-required，否则「文件已回滚、运行时未回滚」会被误报成 next-run。
    const l3Of = (r: Record<string, unknown>): string =>
      JSON.stringify({
        channels: r.channels ?? null,
        web: r.web ?? null,
        knowledge: r.knowledge ?? null,
        embedding: ((r.models as Record<string, unknown> | undefined)?.embedding ?? null),
        rerank: ((r.models as Record<string, unknown> | undefined)?.rerank ?? null),
        decision: ((r.models as Record<string, unknown> | undefined)?.decision ?? null),
        effectPolicy: r.effectPolicy ?? null,
        security: r.security ?? null,
        plugins: r.plugins ?? null,
      });
    const l3Changed = l3Of(backupRaw) !== l3Of(beforeRaw);
    // 变更段摘要（#7：高危段回滚要留痕，含 effectPolicy 放宽）
    const changedSections = [...new Set([...Object.keys(backupRaw), ...Object.keys(beforeRaw)])].filter(
      (k) => JSON.stringify(backupRaw[k] ?? null) !== JSON.stringify(beforeRaw[k] ?? null),
    );

    // 预构造全量（失败不动盘 + 撤销已预构建实例的验收——live 必须始终等于宿主路由集）
    const modelsSection = (backupRaw.models ?? {}) as Record<string, unknown>;
    const providersSection = (modelsSection.providers ?? {}) as Record<string, Record<string, unknown>>;
    const providerInstances: Array<{ name: string; config: Record<string, unknown>; instance: ModelProvider }> = [];
    const discardUninstalled = (): void => {
      for (const p of providerInstances) this.deps.gateway.discardProviderInstance?.(p.instance);
    };
    for (const [name, cfg] of Object.entries(providersSection)) {
      // 展开形态给实例与影子（blocker#1/#5）；盘上备份保持 raw
      const runtimeCfg = expandEnvValues(cfg);
      providerInstances.push({
        name,
        config: runtimeCfg,
        instance: await this.deps.providerFactory(name, runtimeCfg).catch((err: unknown) => {
          discardUninstalled();
          throw err;
        }),
      });
    }
    const agentEntries = Array.isArray(backupRaw.agents) ? (backupRaw.agents as Array<Record<string, unknown>>) : [];
    let agentDefs: ReturnType<ConfigApplyServiceDeps['agentDefFactory']>[];
    try {
      agentDefs = agentEntries.map((entry) => this.deps.agentDefFactory(entry, backupRaw));
    } catch (err) {
      discardUninstalled();
      throw err;
    }
    const levels = modelsSection.level as Record<string, { primary: string; fallback?: string[] }> | undefined;

    const written = await this.deps.configAdmin
      .write((raw) => {
        for (const key of Object.keys(raw)) delete raw[key];
        Object.assign(raw, backupRaw);
      }, expectedHash)
      .catch((err: unknown) => {
        discardUninstalled();
        throw err;
      });

    // M3 + S1：署名紧跟写盘。顶层安全段（effectPolicy/security/plugins）随回滚变化时
    // **不重锚**——运行时顶层策略不随 resetRuntimeConfig 更新，重锚会掩盖「文件已回滚、
    // 运行时未回滚」的静默降级；保留漂移态让守卫继续拒 run，逼重启 + 宿主确认。
    const topLevelSecurityChanged = ['effectPolicy', 'security', 'plugins'].some(
      (k) => JSON.stringify(backupRaw[k] ?? null) !== JSON.stringify(beforeRaw[k] ?? null),
    );
    let warnings: string[];
    if (topLevelSecurityChanged) {
      const msg =
        '顶层安全段（effectPolicy/security/plugins）随回滚变化：未重锚安全指纹，新 run 仍拒直至重启 + 宿主确认（arch/ops-privileged-mode.md §4.3.1）';
      this.audit('config.rollback.attest_skipped', msg, {
        hashBefore: expectedHash,
        hashAfter: written.hash,
        backupPath: written.backupPath,
      });
      warnings = [...(written.warnings ?? []), msg];
    } else {
      warnings = this.reattestAfterSecurityWrite(written, ['agents']);
    }

    // 运行时全量重置（新 run 用回滚后构建；在跑 run 跑完自然结束）
    this.deps.gateway.resetRuntimeConfig(providerInstances, agentDefs, levels);
    for (const def of agentDefs) {
      this.deps.gateway.registerAgent(def);
      await this.deps.gateway.invalidateAgentBuild(def.id);
    }
    this.audit(
      'config.rollback',
      `回滚到备份 ${backupPath}（变更段：${changedSections.join(', ') || '无'}${l3Changed ? '；含 L3/顶层安全段需重启生效' : ''}）`,
      {
        hashBefore: expectedHash,
        hashAfter: written.hash,
        backupPath: written.backupPath,
      },
    );
    return {
      hash: written.hash,
      applied: l3Changed ? 'restart-required' : 'next-run',
      affectedAgents: agentDefs.map((d) => d.id),
      backupPath: written.backupPath,
      warnings,
    };
  }

  /**
   * 另存为模板（P3）：从 agent 的 AGENTS.md 生成自定义角色模板
   *
   * 模板即 AGENTS.md 原文（插槽 `{{agentName}}`/`{{addressToUser}}` 可由用户后补）。
   *
   * @param agentId - 源 agent
   * @param opts - 模板 id/label/description
   * @returns 保存的角色模板
   * @throws agent 不存在 / inline persona / 无 AGENTS.md / 模板 store 未接线
   */
  saveAgentAsTemplate(
    agentId: string,
    opts: { id: string; label?: string; description?: string },
  ): AgentRolePreset {
    assertSafeConfigName(opts.id);
    if (BUILTIN_AGENT_ROLE_PRESETS.some((p) => p.id === opts.id)) {
      throw new Error(`模板 id 与内置角色冲突：${opts.id}（换一个 id，或改内置模板源码）`);
    }
    const { home } = this.resolvePersonaTarget(agentId);
    const content = this.deps.agentFiles.readPersona(agentId, home);
    if (!content) {
      throw new Error(`AGENTS.md 不存在：${agentId}，无内容可存为模板`);
    }
    const def = this.deps.gateway.getAgentDefinition(agentId);
    // 回填插槽：盘上 persona 是**已渲染**产物，直接入库会让新 agent 继承旧名字。
    // agentName 用注册表显示名反向替换；addressToUser 无法可靠反推（称谓散落在
    // 30-user 正文）——已知限制：自定义模板保留源称谓，应用后可手改。
    const sourceName = (def?.persona as { name?: string } | undefined)?.name ?? '';
    const deSlot = (text: string): string =>
      sourceName ? text.replaceAll(sourceName, '{{agentName}}') : text;
    const preset: AgentRolePreset = {
      id: opts.id,
      label: opts.label?.trim() || opts.id,
      description: opts.description?.trim() || `从 agent「${agentId}」另存的角色模板`,
      template: deSlot(content),
      // round-trip：persona 补充件一并入模板（否则应用自定义模板会丢四件套身份）
      personaFiles: this.deps.agentFiles
        .readPersonaFiles(agentId, home)
        .map((f) => ({ ...f, content: deSlot(f.content) })),
      // 已知限制：skills 不入自定义模板（需反解 SKILL.md frontmatter；源 agent 的
      // skills 随其 definition 走，应用模板的新 agent 按自身 definition 取 skills）
      recommendedEffectMode: (def?.effectPolicy?.mode as AgentRolePreset['recommendedEffectMode']) ?? 'workspace',
    };
    if (!this.deps.roleTemplates) {
      throw new Error('role template store not wired');
    }
    this.deps.roleTemplates.save(preset);
    this.audit('template.save', `另存为角色模板 ${opts.id}`, { target: agentId });
    return preset;
  }

  /**
   * 角色模板渲染（内置 + 自定义模板合并；服务端单一渲染实现）
   *
   * @param presetId - 模板 id（自定义优先命中）
   * @param slots - 插槽值
   * @returns 渲染结果
   * @throws 未知模板 / 插槽为空
   */
  renderRole(
    presetId: string,
    slots: { agentName: string; addressToUser: string },
    lang?: ProductLang,
  ): RenderedAgentRole {
    const custom = this.deps.roleTemplates?.list().find((p) => p.id === presetId);
    if (custom) return renderRolePreset(custom, slots, lang);
    return renderAgentRole(presetId, slots, lang);
  }

  /**
   * 角色模板清单（内置 + 自定义合并，自定义优先；同 id 去重防 React key 冲突）
   *
   * @returns 模板清单
   */
  listRolePresets(): AgentRolePreset[] {
    const custom = this.deps.roleTemplates?.list() ?? [];
    const customIds = new Set(custom.map((p) => p.id));
    return [...custom, ...BUILTIN_AGENT_ROLE_PRESETS.filter((p) => !customIds.has(p.id))];
  }

  /**
   * 当前配置的未知键列表（UI 黄条 + 手动清理入口；方案3）
   *
   * @returns 未知键路径 + 当前 hash
   */
  getUnknownKeys(): { keys: string[]; hash: string } {
    const { raw, hash } = this.deps.configAdmin.read();
    return { keys: this.deps.unknownKeys.detect(raw), hash };
  }

  /**
   * 清理未知键（显式动作：删除前列出清单，审计留痕）
   *
   * @param expectedHash - 乐观锁
   * @returns 热应用结果（warnings 清空——已清）
   * @throws {@link ConfigConflictError} 并发冲突
   */
  async cleanupUnknownKeys(expectedHash: string): Promise<ConfigApplyResult> {
    let removed: string[] = [];
    const written = await this.deps.configAdmin.write((raw) => {
      removed = this.deps.unknownKeys.detect(raw);
      // 从后往前删（agents[i].key 的数组下标在删除中保持稳定）
      for (const path of [...removed].reverse()) {
        deleteJsonPath(raw, this.deps.unknownKeys.parsePath(path));
      }
    }, expectedHash);
    this.audit('config.cleanup', `清理未知键（${removed.join(', ') || '无'}）`, {
      hashBefore: expectedHash,
      hashAfter: written.hash,
      backupPath: written.backupPath,
    });
    // 死键清理也是宿主通道写（§4.3.3 署名链）：按被删键所属段 scoped 重锚——
    // 范围外安全字段变化（既存漂移）仍被防白洗校验拒锚，清理不得顺手洗白漂移
    const scopedSections = [...new Set(removed.map((k) => k.split(/[.[]/)[0] ?? ''))];
    const warnings = this.reattestAfterSecurityWrite(written, scopedSections, 'config.cleanup');
    return {
      hash: written.hash,
      applied: 'hot',
      affectedAgents: [],
      backupPath: written.backupPath,
      warnings,
    };
  }

  /**
   * 读单个配置段视图（脱敏现值 + 段级 JSON Schema）。
   *
   * 脱敏保守（评审 H2）：`custom`/`readonly` 段**不下发现值**（它们有定制面板/只读
   * 面，通用 GET 的弱脱敏不配持有 providers/agents 的完整现值）；generic 段走
   * {@link redactSectionSecrets}（敏感键整子树打码、`${VAR:-明文默认}` 打码）。
   *
   * @param section - octopi.json 顶层键（注册表白名单）
   * @returns 段视图；未登记的段返回 undefined
   */
  getSectionView(section: string): ConfigSectionView | undefined {
    const spec = getConfigSection(section);
    if (!spec) return undefined;
    const { raw, hash } = this.deps.configAdmin.read();
    // 可写段下发现值（language 也读）；custom-only/readonly 不下发（弱脱敏不配持有全量现值）
    const showValue = spec.writable;
    const value = showValue ? getJsonPath(raw, [section]) : undefined;
    return {
      section,
      spec,
      schema: getSectionJsonSchema(section),
      value: value === undefined ? null : redactSectionSecrets(value),
      hash,
    };
  }

  /**
   * 通用段写回（arch/settings-face.md §4：白名单 + 守卫 + 占位保持 + 全量校验兜底）。
   *
   * 生效级按注册表如实返回（`applied`）。P1 无运行时配置刷新机制——**不调用任何
   * 热应用**，registry 对 generic 段一律如实标 `restart-required`（评审 H3：此前
   * 「新 run 生效」回执是虚报）。写前全量 Zod 校验在 configAdmin.write 内兜底。
   *
   * 守卫顺序（评审 H1/H2/M2）：
   * 1. {@link assertNoSecretSmuggling}：占位保密钥 + 改兄弟键 = 密钥外送，拒绝；
   * 2. {@link assertProtectedLeavesUnchanged}：§4.3.1 禁区 / 跨租户任命叶子拒绝；
   * 3. danger 段写后 {@link reattestAfterSecurityWrite} 安全指纹重锚（署名确认，
   *    否则守卫保持漂移、新 run 拒至重启——与 agent.update 同链）。
   *
   * @param section - octopi.json 顶层键（须 generic 可写）
   * @param value - 新段值；`null` = 清段（回 schema 缺省）；`[redacted]` 占位叶子保持现值；标量段接受 string/number/boolean
   * @param expectedHash - 乐观锁
   * @param actor - 操作方标识（审计归因；router 传 approverIdentity）
   * @returns 热应用结果
   * @throws 未登记/不可写段、形状非法、守卫拒绝时抛错（fail-loud）；{@link ConfigConflictError} 并发冲突
   */
  async updateSection(
    section: string,
    value: unknown,
    expectedHash: string,
    actor?: string,
  ): Promise<ConfigApplyResult> {
    const spec = getConfigSection(section);
    if (!spec) throw new Error(`unknown config section: ${section}`);
    if (!isGenericWritableSection(section)) {
      throw new Error(`section "${section}" is not writable via generic API (ui=${spec.ui})`);
    }
    const isScalar = typeof value === 'string' || typeof value === 'number' || typeof value === 'boolean';
    if (value !== null && !isScalar && (typeof value !== 'object' || Array.isArray(value))) {
      throw new Error(`section "${section}" value must be an object, scalar, or null`);
    }
    const before = this.deps.configAdmin.read();
    const stored = getJsonPath(before.raw, [section]);
    if (value !== null && !isScalar) {
      // 守卫在占位解析**前**跑（占位保持语义正是外送攻击的入口）
      assertNoSecretSmuggling(value, stored);
      assertProtectedLeavesUnchanged(section, value, stored);
    }
    const final = value === null ? null : resolveSectionEchoes(value, stored);
    const changedPaths = diffLeafPaths(stored, final);
    const written = await this.deps.configAdmin.write((raw) => {
      if (final === null) {
        deleteJsonPath(raw, [section]);
      } else {
        setJsonPath(raw, [section], final);
      }
    }, expectedHash);
    this.audit('section.update', `更新配置段 ${section}（生效级 ${spec.apply}）`, {
      target: section,
      actor: actor ?? 'unattributed',
      changedPaths,
      hashBefore: expectedHash,
      hashAfter: written.hash,
      backupPath: written.backupPath,
    });
    // 署名重锚（§4.3.3 宿主署名通道）：任何通用段写都过重锚——安全指纹覆盖域已扩至
    // deploy/hostDerived 段（config-governance §9.3），非 danger 段写漏锚同样会误触漂移闸；
    // 防白洗校验仍在（allowedChanged=[section]，范围外安全字段变化拒锚）。失败则守卫
    // 保持漂移、新 run 拒至重启——比静默漂移诚实，评审 H1
    const warnings = [
      ...(written.warnings ?? []),
      ...this.reattestAfterSecurityWrite(written, [section], `section:${section}`),
    ];
    return {
      hash: written.hash,
      applied: spec.apply,
      affectedAgents: [],
      backupPath: written.backupPath,
      warnings,
    };
  }
}

/** 通用配置段视图（设置页通用段卡；敏感叶子已脱敏为 `[redacted]`） */
export interface ConfigSectionView {
  /** octopi.json 顶层键 */
  section: string;
  /** 注册表登记（分组 / 生效级 / 呈现 / 风险） */
  spec: ConfigSectionSpec;
  /** 段级 JSON Schema（通用表单数据源；由 Zod 现场生成） */
  schema: Record<string, unknown> | undefined;
  /** 段现值（脱敏）；段未设置为 null */
  value: unknown;
  /** 当前配置 hash（乐观锁） */
  hash: string;
}
