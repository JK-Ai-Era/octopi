/**
 * Plugin admin view — WebUI 插件管理页的数据聚合（arch/plugin-management-webui.md §2）。
 *
 * 聚合构建器（buildPluginAdminRows / buildPluginAdminDetail）是纯函数：输入 loader
 * 运行态 + raw 配置，输出管理面 DTO，不自己摸盘。磁盘 I/O 由调用方（ConfigApplyService）
 * 注入：禁用/失败插件的 manifest 回读用可注入 `readManifest`（best-effort 默认实现
 * {@link readPluginManifestFromDisk} 也在本模块，但构建器只经参数触达它）。
 *
 * 启停判定不在这里复制：`resolvePluginEnableState`（engine loader 导出）是唯一来源。
 *
 * @module
 */

import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import type {
  LoadedPlugin,
  PluginDiagnostic,
  PluginEnableState,
  PluginEntryConfig,
} from '@octopi-agent/engine/harness/extension/plugin-ecosystem/plugins/loader.js';
import {
  resolvePluginEnableState,
  PLUGIN_MANIFEST_FILENAME,
} from '@octopi-agent/engine/harness/extension/plugin-ecosystem/plugins/loader.js';
import type { JsonSchema, PluginManifest } from '@octopi-agent/engine/harness/extension/plugin-ecosystem/plugins/manifest.js';
import type { PluginDoctorResult } from '@octopi-agent/engine/harness/extension/plugin-ecosystem/plugins/doctor.js';
import { parseManifest } from '@octopi-agent/engine/harness/extension/plugin-ecosystem/plugins/manifest.js';
import {
  getEngineVersion,
  satisfiesEngineRange,
} from '@octopi-agent/engine/harness/extension/plugin-ecosystem/plugins/engine-compatibility.js';

/** 启停配置面（octopi.json `plugins` 段的 enable 相关子集） */
export interface PluginEnableConfigView {
  allowList?: string[];
  blockList?: string[];
  entries?: Record<string, PluginEntryConfig>;
}

/** 贡献计数（列表摘要；详情给全量名单） */
export interface PluginContributionCounts {
  tools: number;
  commands: number;
  hooks: number;
  services: number;
  providers: number;
  channels: number;
}

/** 运行态（loader 诊断的管理面投影） */
export interface PluginRuntimeView {
  status: 'registered' | 'disabled' | 'failed';
  stage?: PluginDiagnostic['stage'];
  reason?: string;
}

/** 插件管理面列表行 */
export interface PluginAdminRow {
  id: string;
  /** manifest 名；manifest 不可读时回落 id（如实显示，不造名字） */
  name: string;
  version?: string;
  description?: string;
  source: { path?: string; factory: boolean };
  enable: PluginEnableState;
  runtime: PluginRuntimeView;
  /** manifest 不可读 = 贡献面未知 → null（区别于「声明为零」） */
  contributions: PluginContributionCounts | null;
  /** 反向引用（models.providers[].plugin / channels[].plugin，按贡献 id 归因）；禁用预警用 */
  referencedBy: string[];
}

/** 插件管理面详情（列表行 + manifest 全量投影 + 脱敏配置） */
export interface PluginAdminDetail extends PluginAdminRow {
  apiVersion?: string;
  /** manifest `entry` 声明（已注册插件的真实入口解析在 loader，此处只回显声明） */
  entry?: string;
  /** engine 兼容范围判定（satisfiesEngineRange，与 loader 同源） */
  engine?: { octopi: string; compatible: boolean };
  requiresPlugins: string[];
  legacyPluginIds: string[];
  /**
   * 标记为密钥的配置键（值永不回显）。
   * **null = manifest 不可读、密钥面未知 → entryConfig 已全量打码（fail-closed）**。
   */
  secretOptions: string[] | null;
  configSchema?: JsonSchema;
  /** entries[id] 配置现值（secretOptions 键已脱敏为 '[redacted]'）+ 命中的配置键 */
  entryConfig: { key?: string; values: Record<string, unknown> };
  /** per-plugin hook 执行策略（entries[id].hooks） */
  hookPolicy?: { timeoutMs?: number; timeouts?: Record<string, number> };
  contributes: {
    tools: string[];
    commands: Array<{ name: string; sessionOps?: string[] }>;
    hooks: string[];
    services: string[];
    providers: string[];
    channels: string[];
  };
  /** 该插件的全部 loader 诊断（含历史失败点，按发现序） */
  diagnostics: PluginDiagnostic[];
  /**
   * doctor 检查结果（engine doctorPlugin 单源，P3）。
   * null = 未注入 runDoctor 或检查失败（如实降级，不假 ok）。
   */
  doctor: PluginDoctorResult | null;
}

/** 管理面聚合输入 */
export interface PluginAdminViewInput {
  /** 已注册插件（PluginManager.getAllPlugins()） */
  loaded: LoadedPlugin[];
  /** loader 全量诊断（PluginManager.getDiagnostics()） */
  diagnostics: PluginDiagnostic[];
  /** raw octopi.json（enable 判定、引用关系与 entries 现值来源；`${ENV}` 未展开原样） */
  rawConfig: Record<string, unknown>;
  /** 出厂插件目录（factoryPluginsRoot()）；null = 源码直跑无出厂面 */
  factoryRoot: string | null;
  /**
   * 禁用/失败插件的 manifest 回读（best-effort；不可读返回 null）。
   * 缺省不回读——这些行 name 回落 id。
   */
  readManifest?: (path: string) => PluginManifest | null;
  /**
   * doctor 检查（P3 详情诊断视图）：对插件目录跑 `doctorPlugin`（engine 单源）。
   * 契约：失败返回 null（调用方负责 try/catch——绝不让诊断失败砸掉详情）。
   */
  runDoctor?: (path: string) => PluginDoctorResult | null;
}

/**
 * 全局发现失败伪 id（loader 对整次 discovery 的兜底诊断，不是插件）。
 * 判据必须同时看 path：'discovery' | 'unknown' 是合法插件 id（manifest.ts），
 * 真插件的诊断必带 path（disabled/fail(rootDir,…,rootDir)），带 path 的归行不归 issues。
 */
const GLOBAL_DIAGNOSTIC_IDS = new Set(['discovery', 'unknown']);

/**
 * 聚合插件管理面列表（含全局诊断残余）。
 *
 * @param input - 聚合输入（见 {@link PluginAdminViewInput}）
 * @returns 列表行 + 不属于任何插件的全局诊断（fail-loud：不静默吞）
 */
export function buildPluginAdminRows(input: PluginAdminViewInput): {
  plugins: PluginAdminRow[];
  issues: PluginDiagnostic[];
} {
  const references = collectPluginReferences(input.rawConfig);
  const enableConfig = resolveEnableConfigView(input.rawConfig);
  const factoryRoot = input.factoryRoot;
  const rows = new Map<string, PluginAdminRow>();

  for (const plugin of input.loaded) {
    rows.set(plugin.id, {
      id: plugin.id,
      name: plugin.name || plugin.id,
      version: plugin.version,
      description: plugin.description,
      source: {
        path: plugin.path,
        factory: isInsideFactory(plugin.path, factoryRoot),
      },
      enable: resolvePluginEnableState(
        [plugin.id, ...(plugin.manifest.legacyPluginIds ?? [])],
        plugin.manifest.enabledByDefault,
        enableConfig,
      ),
      runtime: { status: 'registered' },
      contributions: countContributions(plugin.manifest),
      referencedBy: attributedReferences(references, plugin.id, plugin.manifest),
    });
  }

  const issues: PluginDiagnostic[] = [];
  for (const diagnostic of input.diagnostics) {
    if (GLOBAL_DIAGNOSTIC_IDS.has(diagnostic.id) && diagnostic.path === undefined) {
      issues.push(diagnostic);
      continue;
    }
    // 已注册插件的 registered 诊断已被上面的行覆盖；同 id 的失败历史归详情
    if (rows.has(diagnostic.id)) continue;
    const manifest = diagnostic.path ? (input.readManifest?.(diagnostic.path) ?? null) : null;
    rows.set(diagnostic.id, {
      id: diagnostic.id,
      name: manifest?.name ?? diagnostic.id,
      version: manifest?.version,
      description: manifest?.description,
      source: {
        path: diagnostic.path,
        factory: isInsideFactory(diagnostic.path ?? '', factoryRoot),
      },
      enable: resolvePluginEnableState(
        manifest ? [manifest.id, ...(manifest.legacyPluginIds ?? [])] : [diagnostic.id],
        manifest?.enabledByDefault,
        enableConfig,
      ),
      runtime: {
        status: diagnostic.status === 'disabled' ? 'disabled' : 'failed',
        stage: diagnostic.stage,
        reason: diagnostic.reason,
      },
      // manifest 不可读 = 贡献面未知，如实为 null（不是「声明为零」）
      contributions: manifest ? countContributions(manifest) : null,
      referencedBy: attributedReferences(references, diagnostic.id, manifest ?? undefined),
    });
  }

  return { plugins: [...rows.values()], issues };
}

/**
 * 聚合单插件详情（manifest 投影 + 脱敏配置 + 全量诊断）。
 *
 * @param input - 聚合输入（同列表）
 * @param id - 插件 id（或 manifest 读失败行的路径 id）
 * @returns 详情；未发现该 id 时返回 undefined
 */
export function buildPluginAdminDetail(
  input: PluginAdminViewInput,
  id: string,
): PluginAdminDetail | undefined {
  const { plugins, issues } = buildPluginAdminRows(input);
  void issues; // 全局诊断不进详情
  const row = plugins.find((item) => item.id === id);
  if (!row) return undefined;

  const loaded = input.loaded.find((plugin) => plugin.id === id);
  let manifest: PluginManifest | undefined = loaded?.manifest;
  if (manifest === undefined && row.source.path !== undefined) {
    const fromDisk = input.readManifest?.(row.source.path);
    manifest = fromDisk ?? undefined;
  }
  const diagnostics = input.diagnostics.filter((item) => item.id === id);

  const spellings = manifest ? [manifest.id, ...(manifest.legacyPluginIds ?? [])] : [id];
  const entry = findEntryConfig(input.rawConfig, spellings);
  // fail-closed：manifest 不可读 = 密钥面未知 → 全量打码（与 manager.getContributionSecretOptions
  // 的 null 语义一致：未知贡献 → 调用方必须全掩，见 manager.ts「fail closed (mask all)」）
  const secretOptions: string[] | null = manifest ? (manifest.secretOptions ?? []) : null;
  // doctor（P3）：注入方负责 try/catch（失败返回 null，绝不砸详情）
  const doctor = row.source.path === undefined ? null : (input.runDoctor?.(row.source.path) ?? null);

  return {
    ...row,
    apiVersion: manifest?.apiVersion,
    entry: manifest?.entry,
    engine:
      manifest === undefined
        ? undefined
        : {
            octopi: manifest.engine.octopi,
            compatible: satisfiesEngineRange(getEngineVersion(), manifest.engine.octopi),
          },
    requiresPlugins: manifest?.requiresPlugins ?? [],
    legacyPluginIds: manifest?.legacyPluginIds ?? [],
    secretOptions,
    configSchema: manifest?.configSchema,
    entryConfig: {
      key: entry?.key,
      values: redactSecrets(entry?.value.config ?? {}, secretOptions),
    },
    hookPolicy: entry?.value.hooks,
    contributes: {
      tools: manifest?.contributes?.tools ?? [],
      commands: manifest?.contributes?.commands ?? [],
      hooks: manifest?.contributes?.hooks ?? [],
      services: manifest?.contributes?.services ?? [],
      providers: manifest?.contributes?.providers ?? [],
      channels: manifest?.contributes?.channels ?? [],
    },
    doctor,
    diagnostics,
  };
}

/**
 * manifest 盘上回读（best-effort）：任何失败返回 null，绝不抛——管理面只用它做
 * 展示增强，读不到就回落「name = id」的如实降级。
 *
 * @param pluginDir - 插件目录（PluginDiagnostic.path / LoadedPlugin.path）
 * @returns 校验通过的 manifest；不可读/非法返回 null
 */
export function readPluginManifestFromDisk(pluginDir: string): PluginManifest | null {
  try {
    return parseManifest(readFileSync(join(pluginDir, PLUGIN_MANIFEST_FILENAME), 'utf8'));
  } catch {
    return null;
  }
}

/**
 * 脱敏占位值（secretOptions 命中键的回显形态）。**永不落盘**：写路径必须拒收含
 * 此值的 patch（{@link containsRedactedPlaceholder}），否则一次表单保存就会用
 * 占位符覆盖真 secret。
 */
export const REDACTED_PLACEHOLDER = '[redacted]';

/**
 * 深扫任意值是否含 {@link REDACTED_PLACEHOLDER} 字符串（写路径防占位落盘）。
 *
 * @param value - 任意 JSON 值（patch / config 片段）
 * @returns 是否含脱敏占位
 */
export function containsRedactedPlaceholder(value: unknown): boolean {
  if (typeof value === 'string') return value === REDACTED_PLACEHOLDER;
  if (Array.isArray(value)) return value.some(containsRedactedPlaceholder);
  if (value !== null && typeof value === 'object') {
    return Object.values(value as Record<string, unknown>).some(containsRedactedPlaceholder);
  }
  return false;
}

/**
 * secretOptions 标记键的值脱敏（只写不回显；无值键保留 undefined 原样）。
 *
 * @param config - entries[id].config 现值
 * @param secretOptions - manifest.secretOptions 键清单；**null = manifest 不可读、密钥面未知，
 *   fail-closed 全量打码**（与 manager.getContributionSecretOptions 的 null 语义一致）
 * @returns 脱敏副本
 */
export function redactSecrets(
  config: Record<string, unknown>,
  secretOptions: string[] | null,
): Record<string, unknown> {
  const out: Record<string, unknown> = {};
  for (const [key, value] of Object.entries(config)) {
    out[key] = (secretOptions === null || secretOptions.includes(key)) && value !== undefined ? REDACTED_PLACEHOLDER : value;
  }
  return out;
}

/**
 * 反向引用收集：`models.providers[].plugin` 与 `channels[].plugin` 指向的是
 * **插件贡献 id**（config-schema/models.ts「插件 Provider 贡献 id」；agent.ts 同），
 * 不一定是插件 id——归因在 {@link attributedReferences}。
 *
 * @param rawConfig - raw octopi.json
 * @returns 贡献 id（或被误写成插件 id 时的插件 id）→ 引用位置描述（`models.providers.<name>` / `channels[i]`）
 */
export function collectPluginReferences(
  rawConfig: Record<string, unknown>,
): Map<string, string[]> {
  const refs = new Map<string, string[]>();
  const add = (plugin: string, label: string): void => {
    const list = refs.get(plugin) ?? [];
    list.push(label);
    refs.set(plugin, list);
  };
  const models = rawConfig.models as Record<string, unknown> | undefined;
  const providers = (models?.providers ?? {}) as Record<string, Record<string, unknown>>;
  for (const [name, providerConfig] of Object.entries(providers)) {
    const plugin = providerConfig?.plugin;
    if (typeof plugin === 'string' && plugin.length > 0) add(plugin, `models.providers.${name}`);
  }
  const channels = rawConfig.channels;
  if (Array.isArray(channels)) {
    channels.forEach((channel, index) => {
      const plugin = (channel as Record<string, unknown>)?.plugin;
      if (typeof plugin === 'string' && plugin.length > 0) add(plugin, `channels[${index}]`);
    });
  }
  return refs;
}

/**
 * 引用归因到插件：配置引用的是贡献 id，按「插件 id + 该插件声明的 provider/channel 贡献 id」
 * 全部拼写查表（配置误写插件 id 时也命中）。manifest 不可读时只能按插件 id 匹配（如实降级）。
 *
 * @param references - {@link collectPluginReferences} 的收集结果
 * @param id - 插件 id
 * @param manifest - 该插件 manifest（不可读可省）
 * @returns 引用位置描述（去重）
 */
function attributedReferences(
  references: Map<string, string[]>,
  id: string,
  manifest: PluginManifest | undefined,
): string[] {
  const keys = [id, ...(manifest?.contributes?.providers ?? []), ...(manifest?.contributes?.channels ?? [])];
  const seen = new Set<string>();
  for (const key of keys) {
    for (const label of references.get(key) ?? []) seen.add(label);
  }
  return [...seen];
}

export interface ProviderPluginState {
  /** 适配插件的 provider 贡献 id（models.providers[].plugin） */
  ref: string;
  /** 归因到的插件 id（仅已归因时存在） */
  pluginId?: string;
  /** enabled = 正常；其余三态 = 该 provider 不会被加载（构造期跳过 + use 时归因） */
  state: 'enabled' | 'disabled' | 'failed' | 'not-installed';
  /** 简要原因（禁用/失败时） */
  reason?: string;
}

/**
 * provider 配置键 → 适配插件状态（配置页「适配插件」警告的数据源）。
 *
 * 归因复用 referencedBy 同一拼写面（`models.providers.<key>`，gateway 端
 * attributedReferences 的产出契约）；配置声明了 `plugin` 但无任何插件可归因的
 * 条目判 `not-installed`——诚实缺失，不猜所属。
 *
 * `enabled` 必须有注册证据：归因面接受「插件 id」拼写（keys=[插件 id, ...贡献 id]），
 * 而运行时按贡献 id 严格解析——两者不一致时若只看归因会假绿。故 enabled 前以
 * `isRegistered`（运行时注册单源，gateway `resolvePluginProviderFactory`）复核；
 * 归因到插件但贡献不存在的引用判 `not-installed` + 精确原因（评审 M2）。
 *
 * @param rawConfig - raw octopi.json
 * @param rows - buildPluginAdminRows 的列表行（含 referencedBy / enable / runtime）
 * @param isRegistered - 运行时注册判据（ref → 该 provider 贡献是否已注册）
 * @returns provider 配置键 → 适配插件状态（仅含声明了 plugin 的条目）
 */
export function buildProviderPluginStates(
  rawConfig: Record<string, unknown>,
  rows: PluginAdminRow[],
  isRegistered: (ref: string) => boolean,
): Record<string, ProviderPluginState> {
  const result: Record<string, ProviderPluginState> = {};
  const models = rawConfig.models as Record<string, unknown> | undefined;
  const providers = (models?.providers ?? {}) as Record<string, Record<string, unknown>>;
  for (const [name, pc] of Object.entries(providers)) {
    const ref = typeof pc.plugin === 'string' ? pc.plugin : undefined;
    if (ref === undefined) continue;
    const label = `models.providers.${name}`;
    const owner = rows.find((row) => row.referencedBy.includes(label));
    if (!owner) {
      result[name] = { ref, state: 'not-installed' };
      continue;
    }
    if (!owner.enable.enabled) {
      result[name] = {
        ref,
        pluginId: owner.id,
        state: 'disabled',
        ...(owner.enable.reason === undefined ? {} : { reason: owner.enable.reason }),
      };
    } else if (owner.runtime.status === 'failed') {
      result[name] = {
        ref,
        pluginId: owner.id,
        state: 'failed',
        ...(owner.runtime.reason === undefined ? {} : { reason: owner.runtime.reason }),
      };
    } else if (!isRegistered(ref)) {
      // 归因命中但运行时解析不到该贡献（如误写插件 id 作贡献 id）——如实报缺，不假绿
      result[name] = {
        ref,
        pluginId: owner.id,
        state: 'not-installed',
        reason: `plugin "${owner.id}" provides no provider contribution "${ref}"`,
      };
    } else {
      result[name] = { ref, pluginId: owner.id, state: 'enabled' };
    }
  }
  return result;
}

function findEntryConfig(
  rawConfig: Record<string, unknown>,
  spellings: string[],
): { key: string; value: PluginEntryConfig } | undefined {
  const entries = mergedPluginEntries(rawConfig);
  for (const spelling of spellings) {
    const value = entries[spelling];
    if (value !== undefined) return { key: spelling, value };
  }
  return undefined;
}

/**
 * entries 现值（含 legacy `plugins.configs` 只读回落，entries 优先）。
 * 运行时迁移权威在 suite `src/config-migrations.ts` applyLegacyPluginConfigs（一次性
 * 迁移 + doctor --fix 落盘）；此处只做只读镜像——不落盘、不改写、冲突时 entries 赢
 * （与迁移 fail-loud 冲突态相比是显示层降级，运行态以启动迁移结果为准）。
 *
 * @param rawConfig - raw octopi.json
 * @returns 合并后的 entries 映射
 */
function mergedPluginEntries(rawConfig: Record<string, unknown>): Record<string, PluginEntryConfig> {
  const plugins = rawConfig.plugins as Record<string, unknown> | undefined;
  const legacy = (plugins?.configs ?? {}) as Record<string, Record<string, unknown>>;
  const entries = (plugins?.entries ?? {}) as Record<string, PluginEntryConfig>;
  const merged: Record<string, PluginEntryConfig> = {};
  for (const [id, config] of Object.entries(legacy)) {
    // legacy 形状 = 纯 config 对象（applyLegacyPluginConfigs 包装为 { config }）
    if (config && typeof config === 'object') merged[id] = { config } as PluginEntryConfig;
  }
  return { ...merged, ...entries };
}

/**
 * enable 判定配置面（从 rawConfig 派生，含 legacy 回落）。
 *
 * @param rawConfig - raw octopi.json
 * @returns allowList/blockList/entries（entries 已合并 legacy）
 */
function resolveEnableConfigView(rawConfig: Record<string, unknown>): PluginEnableConfigView {
  const plugins = rawConfig.plugins as Record<string, unknown> | undefined;
  return {
    allowList: plugins?.allowList as string[] | undefined,
    blockList: plugins?.blockList as string[] | undefined,
    entries: mergedPluginEntries(rawConfig),
  };
}

function countContributions(manifest: PluginManifest): PluginContributionCounts {
  return {
    tools: manifest.contributes?.tools?.length ?? 0,
    commands: manifest.contributes?.commands?.length ?? 0,
    hooks: manifest.contributes?.hooks?.length ?? 0,
    services: manifest.contributes?.services?.length ?? 0,
    providers: manifest.contributes?.providers?.length ?? 0,
    channels: manifest.contributes?.channels?.length ?? 0,
  };
}

function isInsideFactory(path: string, factoryRoot: string | null): boolean {
  if (!factoryRoot || !path) return false;
  const normalizedRoot = factoryRoot.replace(/[\\/]+$/, '');
  return path === normalizedRoot || path.startsWith(`${normalizedRoot}/`) || path.startsWith(`${normalizedRoot}\\`);
}
