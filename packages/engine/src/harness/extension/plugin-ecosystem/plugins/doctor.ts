/**
 * Plugin doctor core — shared by `octopi plugin doctor` (suite CLI) and the
 * WebUI plugin-management detail view (gateway). Moved here from
 * `src/cli/plugin-tools.ts` (P3 of arch/plugin-management-webui.md) so the
 * check logic has a single source; CLI glue and sync deployment stay in the
 * suite.
 *
 * Scope note: runtime policy (allow/block lists, entries.<id>.enabled,
 * contribution conflicts) is evaluated by the loader at discovery time and is
 * NOT part of this check.
 */

import { createHash } from 'node:crypto';
import { existsSync, readdirSync, readFileSync, realpathSync, statSync } from 'node:fs';
import { dirname, join, relative, resolve, sep } from 'node:path';
import semverModule from 'semver';
import { getOctopiHome } from '../../../../paths.js';
import { POSIX_FILE_MODE } from '../../../../file-mode.js';
import { validateManifest, type PluginManifest } from './manifest.js';
import { resolvePluginEntry } from './loader.js';
import { getEngineVersion, satisfiesEngineRange } from './engine-compatibility.js';

export interface PluginFinding {
  /** Stable finding id (PLG0xx). */
  id: string;
  severity: 'error' | 'warn' | 'info' | 'ok';
  message: string;
}

export interface PluginDoctorResult {
  /** Parsed manifest id (absent when the manifest is unreadable/invalid). */
  id?: string;
  findings: PluginFinding[];
  /** Whether the plugin has no error-severity findings. */
  healthy: boolean;
}

/** Dev-only entries that never belong to a deployed plugin copy. */
const DEV_DIRS = new Set(['.git', 'node_modules']);
/** Dev-only file patterns (test files) that never belong to a deployed copy. */
const DEV_FILE = /\.test\.[cm]?[jt]s$/;
/** Staging/backup dirs created by sync itself (swept, never deployed). */
export const SYNC_SCRATCH_PREFIXES = ['.sync-tmp-', '.sync-old-'];
/** npm-fetch scratch dirs created by plugin install (swept, never deployed). */
export const FETCH_SCRATCH_PREFIX = '.sync-fetch-';

export interface PluginFileInventory {
  /** Real files, relative paths sorted. Symlinks to files inside the root are included by content. */
  files: string[];
  /** Symlinked entries and whether they escape the plugin root. */
  symlinks: Array<{ rel: string; escapes: boolean }>;
}

/**
 * Inventory of a plugin directory's deployable files.
 *
 * @param rootDir - Plugin directory
 * @returns Files plus symlink report (symlinks are never silently dropped)
 */
export function collectPluginFiles(rootDir: string): PluginFileInventory {
  const root = realpathSync(rootDir);
  const files: string[] = [];
  const symlinks: PluginFileInventory['symlinks'] = [];
  const walk = (dir: string): void => {
    for (const entry of readdirSync(dir, { withFileTypes: true })) {
      if (DEV_DIRS.has(entry.name) || DEV_FILE.test(entry.name)) continue;
      const abs = join(dir, entry.name);
      const rel = relative(root, abs);
      if (entry.isSymbolicLink()) {
        let escapes = true;
        try {
          const real = realpathSync(abs);
          const relToRoot = relative(root, real);
          escapes = relToRoot === '..' || relToRoot.startsWith(`..${sep}`) || resolve(real) === root;
          if (!escapes && statSync(abs).isFile()) files.push(rel);
        } catch {
          escapes = true; // dangling or unreadable
        }
        symlinks.push({ rel, escapes });
        continue;
      }
      if (entry.isDirectory()) walk(abs);
      else if (entry.isFile()) files.push(rel);
    }
  };
  walk(root);
  return { files: files.sort(), symlinks };
}

/** Deployable files (relative paths, sorted). Symlink handling is `collectPluginFiles`'s. */
export function listPluginFiles(rootDir: string): string[] {
  return collectPluginFiles(rootDir).files;
}

function fileDigest(path: string): string {
  return createHash('sha256').update(readFileSync(path)).digest('hex');
}

/**
 * Compare a source plugin directory against a deployed copy.
 *
 * @param sourceDir - Development/source plugin directory
 * @param deployedDir - Installed copy (e.g. OCTOPI_HOME/plugins/<id>)
 * @returns Relative paths that are new, changed or missing in the deployment
 */
export function diffPluginCopy(sourceDir: string, deployedDir: string): string[] {
  const src = new Set(collectPluginFiles(sourceDir).files);
  const deployed = new Set(collectPluginFiles(deployedDir).files);
  const drifted: string[] = [];
  for (const rel of src) {
    const inDeployed = join(deployedDir, rel);
    if (!deployed.has(rel)) drifted.push(rel);
    else if (fileDigest(join(sourceDir, rel)) !== fileDigest(inDeployed)) drifted.push(rel);
  }
  for (const rel of deployed) {
    if (!src.has(rel)) drifted.push(rel);
  }
  return drifted.sort();
}

/**
 * State files use their own walk: any name is legitimate, and dirs count too.
 *
 * 权限判定只在有 POSIX 权限位的平台有意义：Windows 上 `statSync().mode` 恒报 0666
 * 形态（与 chmod 无关），照 `mode & 0o077` 判会把每个 state 目录都误报成
 * group/other-accessible。那里的真实保护面是用户 profile 的目录 ACL，stat 看不到，
 * 所以宁可报"不适用"也不假 ok / 假 warn。
 */
function stateDirFindings(pluginId: string): PluginFinding[] {
  const dir = join(getOctopiHome(), 'plugin-state', pluginId);
  const findings: PluginFinding[] = [];
  if (!existsSync(dir)) {
    findings.push({
      id: 'PLG005',
      severity: 'info',
      message: POSIX_FILE_MODE
        ? `plugin-state/${pluginId} not created yet (lazy, 0700 on first use)`
        : `plugin-state/${pluginId} not created yet (lazy; this platform has no POSIX mode bits, access is governed by the directory ACL)`,
    });
    return findings;
  }
  if (!POSIX_FILE_MODE) {
    findings.push({
      id: 'PLG005',
      severity: 'info',
      message: `plugin-state/${pluginId} permission check is POSIX-only (this platform reports no POSIX mode bits; access is governed by directory ACL)`,
    });
    return findings;
  }
  const modeOf = (path: string): number => statSync(path).mode & 0o777;
  const loose = (path: string, mode: number): boolean => (mode & 0o077) !== 0;
  const rootMode = modeOf(dir);
  findings.push(
    loose(dir, rootMode)
      ? { id: 'PLG005', severity: 'warn', message: `plugin-state/${pluginId} is mode ${rootMode.toString(8)}; must not be group/other-accessible (api.ensureStateDir() enforces 0700 on next use)` }
      : { id: 'PLG005', severity: 'ok', message: `plugin-state/${pluginId} is not group/other-accessible (mode ${rootMode.toString(8)})` },
  );
  const walk = (sub: string): void => {
    for (const entry of readdirSync(sub, { withFileTypes: true })) {
      const abs = join(sub, entry.name);
      const rel = relative(dir, abs);
      const mode = modeOf(abs);
      if (loose(abs, mode)) {
        findings.push({
          id: 'PLG005',
          severity: 'warn',
          message: `state ${entry.isDirectory() ? 'directory' : 'file'} ${rel} is mode ${mode.toString(8)}; must not be group/other-accessible`,
        });
      }
      if (entry.isDirectory()) walk(abs);
    }
  };
  walk(dir);
  return findings;
}

/** Whether a dependency spec is a plain semver range (verifiable by satisfies). */
function isSemverRange(range: string): boolean {
  try {
    // satisfiesEngineRange already routes through semver.validRange; probe via
    // it would conflate — use the same semantics explicitly here.
    const { validRange } = semverModule;
    return validRange(range) !== null;
  } catch {
    return false;
  }
}

/**
 * Locate an installed dependency the way Node resolves modules: local
 * node_modules first, then each ancestor (workspace hoisting). Returns the
 * installed version, or 'missing'/'unreadable'.
 */
function resolveInstalledDependency(from: string, name: string): string | 'missing' | 'unreadable' {
  let dir = resolve(from);
  for (;;) {
    const manifestPath = join(dir, 'node_modules', name, 'package.json');
    if (existsSync(manifestPath)) {
      try {
        const dep = JSON.parse(readFileSync(manifestPath, 'utf8')) as { version?: string };
        return String(dep.version ?? '');
      } catch {
        return 'unreadable';
      }
    }
    const parent = dirname(dir);
    if (parent === dir) return 'missing';
    dir = parent;
  }
}

/**
 * Inspect one plugin directory: manifest schema, engine compatibility, entry
 * resolution (the loader's own root-escape rule), state-dir permissions and
 * deployment-copy drift. Scope note: runtime policy (allow/block lists,
 * entries.<id>.enabled, contribution conflicts) is evaluated by the loader at
 * discovery time and is NOT part of this check.
 *
 * @param sourceDir - Plugin directory (contains octopi.plugin.json)
 * @param opts.deployedDir - Optional installed copy to diff against
 * @returns Findings (error severity means the plugin will not load)
 */
export function doctorPlugin(sourceDir: string, opts?: { deployedDir?: string }): PluginDoctorResult {
  const findings: PluginFinding[] = [];
  const manifestPath = join(sourceDir, 'octopi.plugin.json');

  if (!existsSync(manifestPath)) {
    findings.push({ id: 'PLG001', severity: 'error', message: `octopi.plugin.json not found in ${sourceDir}` });
    return { findings, healthy: false };
  }
  let raw: unknown;
  try {
    raw = JSON.parse(readFileSync(manifestPath, 'utf8'));
  } catch (error) {
    findings.push({ id: 'PLG001', severity: 'error', message: `octopi.plugin.json is not valid JSON: ${String(error)}` });
    return { findings, healthy: false };
  }
  findings.push({ id: 'PLG001', severity: 'ok', message: 'octopi.plugin.json parsed' });

  let manifest: PluginManifest;
  try {
    manifest = validateManifest(raw);
    findings.push({ id: 'PLG002', severity: 'ok', message: `manifest schema valid (id ${manifest.id})` });
  } catch (error) {
    findings.push({ id: 'PLG002', severity: 'error', message: `manifest schema invalid: ${error instanceof Error ? error.message : String(error)}` });
    return { findings, healthy: false };
  }

  const engineVersion = getEngineVersion();
  if (satisfiesEngineRange(engineVersion, manifest.engine.octopi)) {
    findings.push({ id: 'PLG003', severity: 'ok', message: `engine ${engineVersion} satisfies ${manifest.engine.octopi}` });
  } else {
    findings.push({ id: 'PLG003', severity: 'error', message: `requires Octopi ${manifest.engine.octopi}; host is ${engineVersion} — the loader will refuse this plugin` });
  }

  try {
    resolvePluginEntry(sourceDir, manifest.entry);
    findings.push({ id: 'PLG004', severity: 'ok', message: `entry ${manifest.entry} resolves inside the plugin root` });
  } catch (error) {
    findings.push({ id: 'PLG004', severity: 'error', message: `${error instanceof Error ? error.message : String(error)} — the loader will refuse this plugin` });
  }

  findings.push(...stateDirFindings(manifest.id));

  if (manifest.secretOptions && manifest.secretOptions.length > 0) {
    const schema = manifest.configSchema as { properties?: Record<string, unknown> } | undefined;
    const declared = schema?.properties;
    if (!declared) {
      findings.push({ id: 'PLG007', severity: 'info', message: `secretOptions declared (${manifest.secretOptions.join(', ')}); cannot compare — configSchema declares no top-level properties` });
    } else {
      const orphans = manifest.secretOptions.filter((key) => !Object.hasOwn(declared, key));
      findings.push(
        orphans.length > 0
          ? { id: 'PLG007', severity: 'warn', message: `secretOptions keys not present in configSchema.properties: ${orphans.join(', ')} (echo redaction applies, but the schema does not declare them)` }
          : { id: 'PLG007', severity: 'ok', message: `secretOptions declared: ${manifest.secretOptions.join(', ')}` },
      );
    }
  }

  try {
    const pkg = JSON.parse(readFileSync(join(sourceDir, 'package.json'), 'utf8')) as { dependencies?: Record<string, string> };
    const deps = Object.entries(pkg.dependencies ?? {});
    if (deps.length === 0) {
      findings.push({ id: 'PLG009', severity: 'ok', message: 'no runtime dependencies' });
    } else {
      const missing: string[] = [];
      const mismatched: string[] = [];
      const unverifiable: string[] = [];
      for (const [name, range] of deps) {
        const installed = resolveInstalledDependency(sourceDir, name);
        if (installed === 'missing') {
          missing.push(name);
          continue;
        }
        if (installed === 'unreadable') {
          unverifiable.push(`${name} (installed but unreadable)`);
          continue;
        }
        // Non-semver specs (workspace:, file:, git+, npm:, dist-tags) cannot be
        // range-verified — presence is all we honestly know.
        if (!isSemverRange(String(range))) {
          unverifiable.push(`${name} (${range})`);
          continue;
        }
        if (!satisfiesEngineRange(String(installed), String(range))) mismatched.push(`${name} ${String(installed)} ∉ ${range}`);
      }
      if (missing.length > 0) {
        findings.push({ id: 'PLG009', severity: 'error', message: `runtime dependencies not installed (checked the Node resolution chain): ${missing.join(', ')} — run "octopi plugin sync" (or npm install) before loading; the loader will fail on import` });
      } else if (mismatched.length > 0) {
        findings.push({ id: 'PLG009', severity: 'error', message: `runtime dependency versions do not satisfy package.json: ${mismatched.join('; ')} — reinstall` });
      } else {
        findings.push({
          id: 'PLG009',
          severity: unverifiable.length > 0 ? 'info' : 'ok',
          message: unverifiable.length > 0
            ? `runtime dependencies present; version not verifiable for ${unverifiable.join(', ')} (non-semver spec or unreadable)`
            : `runtime dependencies installed (${deps.length})`,
        });
      }
    }
  } catch {
    findings.push({ id: 'PLG009', severity: 'info', message: 'no package.json — nothing to install' });
  }

  {
    const pluginsRoot = join(getOctopiHome(), 'plugins');
    if (existsSync(pluginsRoot)) {
      const orphans = readdirSync(pluginsRoot).filter(
        (name) => SYNC_SCRATCH_PREFIXES.some((prefix) => name.startsWith(prefix)) || name.startsWith(FETCH_SCRATCH_PREFIX),
      );
      if (orphans.length > 0) {
        findings.push({ id: 'PLG010', severity: 'info', message: `stale sync scratch dirs in plugins root (${orphans.length}): safe to remove manually — they hold no live deployment` });
      }
    }
  }

  const inventory = collectPluginFiles(sourceDir);
  for (const link of inventory.symlinks) {
    findings.push(
      link.escapes
        ? { id: 'PLG008', severity: 'error', message: `symlink ${link.rel} escapes the plugin root (or is dangling) — sync refuses to deploy it` }
        : { id: 'PLG008', severity: 'warn', message: `symlink ${link.rel} is deployed by content (copied, not linked)` },
    );
  }

  if (opts?.deployedDir && existsSync(opts.deployedDir)) {
    try {
      if (!statSync(opts.deployedDir).isDirectory()) {
        findings.push({ id: 'PLG006', severity: 'error', message: `deployed path ${opts.deployedDir} exists but is not a directory` });
      } else if (realpathSync(opts.deployedDir) === realpathSync(sourceDir)) {
        findings.push({ id: 'PLG006', severity: 'info', message: 'checking the deployed copy itself — no source/deployment drift to compare' });
      } else {
        const drifted = diffPluginCopy(sourceDir, opts.deployedDir);
        findings.push(
          drifted.length === 0
            ? { id: 'PLG006', severity: 'ok', message: 'deployed copy matches source' }
            : { id: 'PLG006', severity: 'warn', message: `deployed copy drifted from source (${drifted.length} file(s)): ${drifted.slice(0, 5).join(', ')}${drifted.length > 5 ? ', …' : ''} — run "octopi plugin sync" to update` },
        );
      }
    } catch (error) {
      findings.push({ id: 'PLG006', severity: 'error', message: `deployed copy could not be compared: ${error instanceof Error ? error.message : String(error)}` });
    }
  }

  return { id: manifest.id, findings, healthy: findings.every((f) => f.severity !== 'error') };
}
