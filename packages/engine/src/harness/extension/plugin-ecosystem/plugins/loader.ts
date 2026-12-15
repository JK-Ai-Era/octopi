/** Manifest-first discovery: no plugin code runs before eligibility and config validation. */

import { existsSync, readdirSync, readFileSync, realpathSync } from 'node:fs';
import { join, relative, resolve, sep } from 'node:path';
import { pathToFileURL, fileURLToPath } from 'node:url';
import { PluginApi } from './api.js';
import { CONTRIBUTION_KINDS, assertManifestCoverage, declaredClaims } from './contribution-kinds.js';
import {
  parseManifest,
  validatePluginConfig,
  configSchemaDescribesChannelOptions,
  type PluginManifest,
} from './manifest.js';
import type { OctopiPluginDefinition } from './entry.js';
import {
  PluginContributionRegistry,
  type RegisteredPlugin,
} from './contribution-registry.js';
import { getEngineVersion, satisfiesEngineRange } from './engine-compatibility.js';
import { readStaging } from './staging.js';

export interface PluginEntryConfig {
  enabled?: boolean;
  config?: Record<string, unknown>;
  /** Per-plugin hook timeout policy; consumed by the Hook adapter (timeouts keyed by hook name). */
  hooks?: {
    timeoutMs?: number;
    timeouts?: Record<string, number>;
  };
}

/**
 * Resolve a manifest entry to its real path inside the plugin root. Shared
 * single source for the loader and `octopi plugin doctor`: rejects entries
 * that escape the plugin root (before and after symlink resolution).
 *
 * @param rootDir - Plugin directory
 * @param entry - Manifest `entry` (relative path)
 * @returns The real path of the entry file
 * @throws When the entry is missing, escapes its root, or is not a file
 */
export function resolvePluginEntry(rootDir: string, entry: string): string {
  const root = realpathSync(rootDir);
  const candidate = resolve(root, entry);
  if (relative(root, candidate).startsWith(`..${sep}`) || relative(root, candidate) === '..') {
    throw new Error(`Plugin entry escapes its root: ${entry}`);
  }
  const real = realpathSync(candidate);
  const rel = relative(root, real);
  if (rel === '..' || rel.startsWith(`..${sep}`)) {
    throw new Error(`Plugin entry realpath escapes its root: ${entry}`);
  }
  return real;
}

export interface PluginLoaderConfig {
  loadPaths: string[];
  allowList?: string[];
  blockList?: string[];
  entries?: Record<string, PluginEntryConfig>;
  engineVersion?: string;
  /**
   * 加载面 = 出厂插件目录 ∪ loadPaths（默认 true）；测试隔离可显式关闭。
   * 出厂插件随包只读分发；用户插件目录在 loadPaths 里后置扫入。
   */
  includeFactoryPlugins?: boolean;
  /**
   * 出厂插件目录判定单源（缺省 = factoryPluginsRoot()；测试可注入）。
   * 同 id 裁决用它区分「出厂 vs 部署副本」（arch/plugins-distribution.md §4）。
   */
  factoryRoot?: string | null;
}

/**
 * 出厂插件目录（随包发布、只读）：`dist/plugins/`，相对本模块固定四级。
 * 源码直跑布局下不存在 → null（调用方跳过，不阻断加载）。
 */
export function factoryPluginsRoot(): string | null {
  const candidate = fileURLToPath(new URL('../../../../plugins/', import.meta.url));
  return existsSync(candidate) ? candidate : null;
}

function withFactoryPlugins(config: PluginLoaderConfig): string[] {
  if (config.includeFactoryPlugins === false) return config.loadPaths;
  const factory = config.factoryRoot === undefined ? factoryPluginsRoot() : config.factoryRoot;
  if (!factory) return config.loadPaths;
  // 归一比较（尾斜杠/相对路径变体）：同一目录只扫一次，否则 duplicate id 双杀
  const seen = new Set(config.loadPaths.map((p) => resolve(p)));
  return seen.has(resolve(factory)) ? config.loadPaths : [factory, ...config.loadPaths];
}

/** enable 判定结果（loader 与插件管理面共用单源；arch/plugin-management-webui.md §1.3）。 */
export interface PluginEnableState {
  enabled: boolean;
  /** 判定来源，优先级 blockList > allowList > entries > manifest.enabledByDefault > 缺省 true */
  decidedBy: 'blockList' | 'allowList' | 'entries' | 'manifest' | 'default';
  /** 未启用原因（与 PluginDiagnostic.reason 同源文案） */
  reason?: string;
}

/**
 * 启停判定单源：blockList > allowList > entries[id].enabled >
 * manifest.enabledByDefault > 缺省 true。loader 的 isEligible 与 WebUI 插件
 * 管理面共用本函数，判定规则只存在这一处（单一判定来源）。
 *
 * @param spellings - 插件 id + legacyPluginIds 全部拼写（allow/block/entries 命中任一拼写即命中）
 * @param manifestDefault - manifest.enabledByDefault
 * @param config - enable 配置面（allowList/blockList/entries，与 PluginLoaderConfig 同形）
 * @returns 启停状态 + 判定来源 + 未启用原因
 */
export function resolvePluginEnableState(
  spellings: readonly string[],
  manifestDefault: boolean | undefined,
  config: Pick<PluginLoaderConfig, 'allowList' | 'blockList' | 'entries'>,
): PluginEnableState {
  if (config.blockList?.some((id) => spellings.includes(id))) {
    return { enabled: false, decidedBy: 'blockList', reason: 'blocklisted' };
  }
  if (config.allowList && !spellings.some((id) => config.allowList!.includes(id))) {
    return { enabled: false, decidedBy: 'allowList', reason: 'not in allowList' };
  }
  const configured = spellings.filter((id) => config.entries?.[id] !== undefined);
  // 多身份同时配置 = 身份冲突（loader 的 applyAliases 已按 policy 失败并双杀）；
  // 此处如实判为未启用，管理面能看到与 loader 一致的结论
  if (configured.length > 1) {
    return {
      enabled: false,
      decidedBy: 'entries',
      reason: `configured under multiple identities: ${configured.join(', ')}`,
    };
  }
  const entry = configured.length === 1 ? config.entries?.[configured[0]!] : undefined;
  const enabled = entry?.enabled ?? manifestDefault ?? true;
  const decidedBy: PluginEnableState['decidedBy'] =
    entry?.enabled !== undefined ? 'entries' : manifestDefault !== undefined ? 'manifest' : 'default';
  if (!enabled) {
    return {
      enabled: false,
      decidedBy,
      reason: 'disabled by configuration or manifest default',
    };
  }
  return { enabled: true, decidedBy };
}

export type PluginDiagnosticStatus = 'disabled' | 'failed' | 'registered';

export interface PluginDiagnostic {
  id: string;
  status: PluginDiagnosticStatus;
  stage: 'manifest' | 'policy' | 'dependency' | 'config' | 'entry' | 'import' | 'register' | 'publish';
  reason: string;
  path?: string;
}

export interface LoadedPlugin extends RegisteredPlugin {
  id: string;
  name: string;
  version: string;
  description?: string;
  manifest: PluginManifest;
  definition: OctopiPluginDefinition;
  source: 'local' | 'npm';
  registered: true;
}

interface Candidate {
  id: string;
  rootDir: string;
  manifest: PluginManifest;
  config?: PluginEntryConfig;
  eligible: boolean;
  rejected: boolean;
  entryPoint?: string;
  pluginConfig?: Record<string, unknown>;
}

const PLUGIN_MANIFEST_FILENAME = 'octopi.plugin.json';
export { PLUGIN_MANIFEST_FILENAME };

export class PluginLoader {
  readonly contributions = new PluginContributionRegistry();
  private config: PluginLoaderConfig;
  private plugins = new Map<string, LoadedPlugin>();
  private diagnostics: PluginDiagnostic[] = [];
  private factoryRoot: string | null;

  constructor(config: PluginLoaderConfig) {
    this.config = { ...config, loadPaths: withFactoryPlugins(config) };
    this.factoryRoot = config.factoryRoot === undefined ? factoryPluginsRoot() : config.factoryRoot;
  }

  /** rootDir 是否位于出厂插件目录下（同 id 裁决判据，§4） */
  private isUnderFactory(rootDir: string): boolean {
    if (!this.factoryRoot) return false;
    const base = resolve(this.factoryRoot);
    const target = resolve(rootDir);
    return target === base || target.startsWith(base.endsWith(sep) ? base : base + sep);
  }

  /** Resolve a loaded plugin's configured hook policy, including legacy aliases. */
  getPluginConfig(id: string): PluginEntryConfig | undefined {
    const plugin = this.plugins.get(id);
    if (!plugin) return undefined;
    const ids = [plugin.id, ...(plugin.manifest.legacyPluginIds ?? [])];
    return ids.map((key) => this.config.entries?.[key]).find((entry) => entry !== undefined);
  }

  /** Discover, validate and atomically publish the successful plugin set. */
  async discover(): Promise<LoadedPlugin[]> {
    // Keep the previous effective snapshot until the next complete set validates.
    this.diagnostics = [];
    const candidates = new Map<string, Candidate>();
    const aliases = new Map<string, string>();
    const rejectedIds = new Set<string>();
    for (const loadPath of this.config.loadPaths) {
      for (const rootDir of this.scanDirectories(loadPath)) {
        const candidate = this.readCandidate(rootDir);
        if (candidate) this.addCandidate(candidate, candidates, aliases, rejectedIds);
      }
    }
    for (const candidate of candidates.values()) {
      candidate.config = this.config.entries?.[candidate.id];
    }
    for (const id of rejectedIds) {
      const candidate = candidates.get(id);
      if (candidate) candidate.rejected = true;
    }
    this.applyAliases(candidates);
    for (const candidate of candidates.values()) {
      candidate.eligible = this.isEligible(candidate);
    }
    for (const candidate of candidates.values()) {
      if (candidate.eligible) this.prepareCandidate(candidate);
    }
    // Configuration, entry, conflict and dependency failures must settle before any import.
    let changed = true;
    while (changed) {
      const before = [...candidates.values()].filter((candidate) => candidate.eligible).length;
      this.markDependencyFailures(candidates, aliases);
      this.checkDeclaredConflicts(candidates);
      changed = before !== [...candidates.values()].filter((candidate) => candidate.eligible).length;
    }

    const staged: RegisteredPlugin[] = [];
    for (const candidate of candidates.values()) {
      if (!candidate.eligible) continue;
      const plugin = await this.importAndRegister(candidate);
      if (plugin) staged.push(plugin);
      else candidate.eligible = false;
    }
    this.markDependencyFailures(candidates, aliases);
    const publishable = staged.filter((plugin) => candidates.get(plugin.manifest.id)?.eligible);
    for (const plugin of staged) {
      if (!candidates.get(plugin.manifest.id)?.eligible) {
        this.fail(plugin.manifest.id, 'dependency', new Error('A required plugin failed to register'), plugin.path);
      }
    }

    const nextDiscoveryFailed = this.diagnostics.some((item) => item.status === 'failed');
    if (publishable.length === 0 && nextDiscoveryFailed && this.plugins.size > 0) {
      const reason = 'New discovery has no publishable plugins; last complete snapshot retained for diagnosis';
      this.fail('discovery', 'publish', new Error(reason));
      throw new Error(`Plugin discovery failed: ${reason}`);
    }
    try {
      const nextPlugins = new Map<string, LoadedPlugin>();
      for (const plugin of publishable) {
        const loaded: LoadedPlugin = {
          ...plugin,
          id: plugin.manifest.id,
          name: plugin.manifest.name,
          version: plugin.manifest.version,
          ...(plugin.manifest.description === undefined ? {} : { description: plugin.manifest.description }),
          source: 'local',
          registered: true,
        };
        nextPlugins.set(loaded.id, loaded);
      }
      this.contributions.publish(publishable);
      this.plugins = nextPlugins;
      for (const plugin of nextPlugins.values()) {
        this.diagnostics.push({ id: plugin.id, status: 'registered', stage: 'publish', reason: 'registered', path: plugin.path });
      }
    } catch (error) {
      // publish constructs a replacement set before assignment; a conflict cannot leave a partial new set.
      this.fail('unknown', 'publish', error);
    }
    return this.getRegisteredIds().map((id) => this.plugins.get(id)!);
  }

  private scanDirectories(loadPath: string): string[] {
    const root = resolve(loadPath);
    try {
      const stat = readdirSync(root, { withFileTypes: true });
      if (existsSync(join(root, PLUGIN_MANIFEST_FILENAME))) return [root];
      return stat
        // Dot-dirs are never plugin candidates (sync scratch `.sync-*`, VCS, hidden).
        .filter((entry) => entry.isDirectory() && !entry.name.startsWith('.') && existsSync(join(root, entry.name, PLUGIN_MANIFEST_FILENAME)))
        .map((entry) => join(root, entry.name));
    } catch (error) {
      this.diagnostics.push({ id: root, status: 'failed', stage: 'manifest', reason: errorMessage(error), path: root });
      return [];
    }
  }

  private readCandidate(rootDir: string): Candidate | null {
    try {
      const manifest = parseManifest(readFileSync(join(rootDir, PLUGIN_MANIFEST_FILENAME), 'utf8'));
      return { id: manifest.id, rootDir, manifest, eligible: false, rejected: false };
    } catch (error) {
      this.fail(rootDir, 'manifest', error, rootDir);
      return null;
    }
  }

  private addCandidate(
    candidate: Candidate,
    candidates: Map<string, Candidate>,
    aliases: Map<string, string>,
    rejectedIds: Set<string>,
  ): void {
    const previous = candidates.get(candidate.id);
    if (previous) {
      // 同 id 裁决（arch/plugins-distribution.md §4）：factory 与部署副本冲突时
      // factory 胜出——被遮蔽的部署副本拒绝注册并告警可退役（转正迁移不被旧副本
      // 双杀毒死）；部署副本之间同 id 仍双双拒绝（防冒名顶替）。
      const prevFactory = this.isUnderFactory(previous.rootDir);
      const candFactory = this.isUnderFactory(candidate.rootDir);
      if (prevFactory !== candFactory) {
        const winner = prevFactory ? previous : candidate;
        const loser = prevFactory ? candidate : previous;
        if (!prevFactory) candidates.set(candidate.id, candidate); // factory 后到：上位替换
        this.diagnostics.push({
          id: loser.id,
          status: 'disabled',
          stage: 'manifest',
          reason: `deployed copy at ${loser.rootDir} is shadowed by the factory plugin at ${winner.rootDir} — remove the deployed copy`,
          path: loser.rootDir,
        });
        return;
      }
      this.fail(candidate.id, 'manifest', new Error(`Duplicate plugin id at ${candidate.rootDir} and ${previous.rootDir}`), candidate.rootDir);
      rejectedIds.add(candidate.id);
      return;
    }
    const ids = [candidate.id, ...(candidate.manifest.legacyPluginIds ?? [])];
    for (const id of ids) {
      const owner = aliases.get(id);
      if (owner && owner !== candidate.id) {
        this.fail(candidate.id, 'manifest', new Error(`Plugin id or legacy alias "${id}" conflicts with "${owner}"`), candidate.rootDir);
        this.fail(owner, 'manifest', new Error(`Plugin id or legacy alias "${id}" conflicts with "${candidate.id}"`));
        rejectedIds.add(candidate.id).add(owner);
      }
    }
    for (const id of ids) aliases.set(id, candidate.id);
    candidates.set(candidate.id, candidate);
  }

  private applyAliases(candidates: Map<string, Candidate>): void {
    for (const candidate of candidates.values()) {
      const spellings = [candidate.id, ...(candidate.manifest.legacyPluginIds ?? [])];
      const configured = spellings.filter((id) => this.config.entries?.[id] !== undefined);
      if (configured.length > 1) {
        this.fail(candidate.id, 'policy', new Error(`Plugin is configured under multiple identities: ${configured.join(', ')}`), candidate.rootDir);
        candidate.rejected = true;
      } else if (configured.length === 1) {
        candidate.config = this.config.entries?.[configured[0]!];
      }
    }
  }

  private isEligible(candidate: Candidate): boolean {
    if (candidate.rejected) return false;
    const ids = [candidate.id, ...(candidate.manifest.legacyPluginIds ?? [])];
    // 判定规则单源在 resolvePluginEnableState（管理面共用）；此处只负责落诊断
    const state = resolvePluginEnableState(ids, candidate.manifest.enabledByDefault, this.config);
    if (!state.enabled) {
      this.disabled(candidate, state.reason ?? 'disabled');
      return false;
    }
    return true;
  }

  private prepareCandidate(candidate: Candidate): void {
    try {
      candidate.entryPoint = resolvePluginEntry(candidate.rootDir, candidate.manifest.entry);
      // 插件级 config 校验面按贡献裁决（arch §3）：channel 贡献的 schema 住实例级
      // options——插件级只是默认值层（partial，免顶层 required）；provider/tool 贡献
      // 的 schema 就是这份 config 本身——full（required 缺失在加载时 settle）
      candidate.pluginConfig = validatePluginConfig(candidate.manifest, candidate.config?.config, {
        partial: configSchemaDescribesChannelOptions(candidate.manifest),
      });
      const engineVersion = this.config.engineVersion ?? getEngineVersion();
      if (!satisfiesEngineRange(engineVersion, candidate.manifest.engine.octopi)) {
        throw new Error(`Requires Octopi ${candidate.manifest.engine.octopi}; host is ${engineVersion}`);
      }
    } catch (error) {
      this.fail(candidate.id, 'config', error, candidate.rootDir);
      candidate.eligible = false;
    }
  }

  private markDependencyFailures(candidates: Map<string, Candidate>, aliases: Map<string, string>): void {
    const visiting = new Set<string>();
    const failed = new Set<string>();
    const visit = (id: string): boolean => {
      const candidate = candidates.get(id);
      if (!candidate || !candidate.eligible) return false;
      if (visiting.has(id)) {
        this.fail(id, 'dependency', new Error('Circular plugin dependency'), candidate.rootDir);
        candidate.eligible = false;
        failed.add(id);
        return false;
      }
      if (failed.has(id)) return false;
      visiting.add(id);
      for (const dependencyName of candidate.manifest.requiresPlugins ?? []) {
        const dependency = aliases.get(dependencyName) ?? dependencyName;
        if (!visit(dependency)) {
          this.fail(id, 'dependency', new Error(`Missing or ineligible dependency "${dependencyName}" (resolved to "${dependency}")`), candidate.rootDir);
          candidate.eligible = false;
          failed.add(id);
          break;
        }
      }
      visiting.delete(id);
      return candidate.eligible;
    };
    for (const id of candidates.keys()) visit(id);
  }

  private checkDeclaredConflicts(candidates: Map<string, Candidate>): void {
    const claims = new Map<string, string>();
    for (const candidate of candidates.values()) {
      if (!candidate.eligible) continue;
      for (const kind of CONTRIBUTION_KINDS) {
        for (const claim of declaredClaims(kind, candidate.manifest)) {
          const owner = claims.get(claim);
          if (owner) {
            this.fail(candidate.id, 'register', new Error(`Declared ${claim} conflicts with "${owner}"`), candidate.rootDir);
            candidate.eligible = false;
            const first = candidates.get(owner);
            if (first) {
              first.eligible = false;
              this.fail(owner, 'register', new Error(`Declared ${claim} conflicts with "${candidate.id}"`), first.rootDir);
            }
          } else claims.set(claim, candidate.id);
        }
      }
    }
  }

  private async importAndRegister(candidate: Candidate): Promise<RegisteredPlugin | null> {
    const { manifest, rootDir, entryPoint, pluginConfig } = candidate;
    if (!entryPoint || !pluginConfig) {
      this.fail(manifest.id, 'config', new Error('Candidate has not completed pre-import validation'), rootDir);
      return null;
    }
    try {
      const module = await import(pathToFileURL(entryPoint).href);
      const definition = module.default as OctopiPluginDefinition | undefined;
      if (!definition || definition.id !== manifest.id || typeof definition.register !== 'function') {
        throw new Error(`Default entry must be definePlugin({ id: "${manifest.id}", register })`);
      }
      const api = new PluginApi({
        id: manifest.id,
        name: manifest.name,
        version: manifest.version,
        ...(manifest.description === undefined ? {} : { description: manifest.description }),
        source: rootDir,
        rootDir,
        pluginConfig,
      });
      await definition.register(api);
      this.assertActualContributions(manifest, api);
      return { manifest, definition, api, path: rootDir };
    } catch (error) {
      this.fail(manifest.id, 'register', error, rootDir);
      return null;
    }
  }

  private assertActualContributions(manifest: PluginManifest, api: PluginApi): void {
    const staged = readStaging(api);
    for (const kind of CONTRIBUTION_KINDS) {
      assertManifestCoverage(kind, manifest, staged);
    }
  }

  private disabled(candidate: Candidate, reason: string): void {
    this.diagnostics.push({ id: candidate.id, status: 'disabled', stage: 'policy', reason, path: candidate.rootDir });
  }

  private fail(id: string, stage: PluginDiagnostic['stage'], error: unknown, path?: string): void {
    this.diagnostics.push({ id, status: 'failed', stage, reason: errorMessage(error), ...(path === undefined ? {} : { path }) });
  }

  getDiagnostics(): PluginDiagnostic[] { return this.diagnostics.map((item) => ({ ...item })); }
  getRegisteredIds(): string[] { return [...this.plugins.keys()]; }
  getPlugin(id: string): LoadedPlugin | undefined { return this.plugins.get(id); }
  getAllPlugins(): LoadedPlugin[] { return [...this.plugins.values()]; }
}

function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}
