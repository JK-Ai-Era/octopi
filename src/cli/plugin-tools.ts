/**
 * Plugin tooling (P6-5): `octopi plugin doctor` checks and `octopi plugin
 * sync` deployment. Pure, testable core — CLI glue lives in commands.ts.
 * Deliberately out of scope (v1): dev-mode watch / hot reload; sync reports
 * that a gateway restart is required instead.
 *
 * "Atomic" here means rename-atomicity of the slot swap with rollback: the
 * deployed directory is either the old copy or the new one, never a partial
 * mix, and a failed rollback preserves the backup on disk. It is NOT
 * crash-durable (no fsync) — a kill between the two renames can leave the
 * slot temporarily empty until the next sync sweeps and re-deploys.
 */

import { spawnSync } from 'node:child_process';
import { copyFileSync, existsSync, lstatSync, mkdirSync, readdirSync, readFileSync, realpathSync, renameSync, rmSync, statSync } from 'node:fs';
import { dirname, join, relative, resolve, sep } from 'node:path';
import { getOctopiHome } from '@octopi-agent/engine/paths.js';
import { parseManifest, type PluginManifest } from '@octopi-agent/engine/harness/extension/plugin-ecosystem/plugins/manifest.js';
import { resolvePluginEntry } from '@octopi-agent/engine/harness/extension/plugin-ecosystem/plugins/loader.js';
import { getEngineVersion, satisfiesEngineRange } from '@octopi-agent/engine/harness/extension/plugin-ecosystem/plugins/engine-compatibility.js';

// doctor 核心已下沉 engine（P3；arch/plugin-management-webui.md）——CLI 与 gateway 共用单源。
// 此处再导出 + 内部引用，保持既有 CLI/测试调用面不变。
export {
  collectPluginFiles,
  listPluginFiles,
  diffPluginCopy,
  doctorPlugin,
  SYNC_SCRATCH_PREFIXES,
  FETCH_SCRATCH_PREFIX,
  type PluginFinding,
  type PluginDoctorResult,
  type PluginFileInventory,
} from '@octopi-agent/engine/harness/extension/plugin-ecosystem/plugins/doctor.js';
import {
  collectPluginFiles,
  diffPluginCopy,
  SYNC_SCRATCH_PREFIXES,
  FETCH_SCRATCH_PREFIX,
} from '@octopi-agent/engine/harness/extension/plugin-ecosystem/plugins/doctor.js';

export interface PluginSyncResult {
  id: string;
  targetDir: string;
  /** Relative paths whose content differs (or that are new) after sync. */
  changedFiles: string[];
  /** Restart notice — in-process plugins have no hot reload in v1. */
  restartRequired: string;
}



/**
 * Find a deployed copy of a plugin by manifest id under the plugins root,
 * regardless of the directory name (hand-copied deployments may use any
 * directory name). Falls back to `<root>/<id>` semantics when nothing matches.
 *
 * @param pluginsRoot - Deployment root (e.g. OCTOPI_HOME/plugins)
 * @param id - Manifest id
 * @returns The deployed directory, or null when no copy carries that id
 */
export function findDeployedCopy(pluginsRoot: string, id: string): string | null {
  const exact = join(pluginsRoot, id);
  if (existsSync(join(exact, 'octopi.plugin.json'))) return exact;
  if (!existsSync(pluginsRoot)) return null;
  for (const entry of readdirSync(pluginsRoot, { withFileTypes: true })) {
    if (!entry.isDirectory() || entry.name.startsWith('.')) continue;
    const dir = join(pluginsRoot, entry.name);
    try {
      const manifest = parseManifest(readFileSync(join(dir, 'octopi.plugin.json'), 'utf8'));
      if (manifest.id === id) return dir;
    } catch {
      continue; // not a plugin dir (or unreadable) — discovery is best-effort here
    }
  }
  return null;
}

/** Whether the plugin declares runtime npm dependencies (deployment-relevant). */
export function hasRuntimeDependencies(dir: string): boolean {
  const manifestPath = join(dir, 'package.json');
  if (!existsSync(manifestPath)) return false; // nothing to install
  // A corrupt package.json is a real defect — never silently "nothing to install".
  const pkg = JSON.parse(readFileSync(manifestPath, 'utf8')) as { dependencies?: Record<string, string> };
  return Object.keys(pkg.dependencies ?? {}).length > 0;
}

/**
 * Install a plugin's runtime dependencies into its directory (deployment
 * completeness: a deployable plugin copy = files + the dependency closure).
 * No-op for dependency-free plugins. Lifecycle scripts are skipped unless
 * explicitly allowed (`manifest.installScripts`) — npm install scripts are an
 * automatic code-execution surface.
 *
 * @param dir - Plugin directory holding package.json
 * @param opts.allowScripts - Permit npm lifecycle scripts
 * @param opts.run - Installer implementation (injectable for tests)
 * @throws When npm is unavailable or the install fails
 */
export function ensureDependencies(
  dir: string,
  opts?: { allowScripts?: boolean; run?: (dir: string, allowScripts: boolean) => void },
): void {
  if (!hasRuntimeDependencies(dir)) return;
  const run = opts?.run ?? runNpmInstall;
  run(dir, opts?.allowScripts === true);
}

/**
 * Resolve install-script consent. The OPERATOR authorizes scripts (CLI
 * `--allow-scripts`) — a package can never self-authorize by declaring
 * `installScripts` in its own manifest; the declaration only states that
 * scripts are REQUIRED, in which case installing without consent is refused
 * (a skipped postinstall would deploy a silently broken plugin).
 *
 * @param manifest - The plugin manifest being deployed
 * @param allowScripts - Operator consent (CLI --allow-scripts)
 * @throws When the plugin requires install scripts and consent is absent
 * @returns Whether npm lifecycle scripts may run
 */
export function resolveScriptConsent(manifest: PluginManifest, allowScripts: boolean): boolean {
  if (allowScripts) return true;
  if (manifest.installScripts === true) {
    throw new Error(
      `plugin "${manifest.id}" declares installScripts (its dependencies run npm lifecycle scripts); ` +
        'if you trust this plugin, re-run with --allow-scripts',
    );
  }
  return false;
}

const NPM_BIN = process.platform === 'win32' ? 'npm.cmd' : 'npm';
const SPAWN_TIMEOUT_MS = 5 * 60_000;

/**
 * npm argv for dependency installation — the security anchor: lifecycle
 * scripts are skipped unless the OPERATOR allows them (never self-authorized
 * by the package). Exported for tests so the flags cannot silently regress.
 *
 * @param allowScripts - Operator consent (CLI --allow-scripts)
 * @returns npm argv
 */
export function npmInstallArgs(allowScripts: boolean): string[] {
  const args = ['install', '--omit=dev', '--no-audit', '--no-fund'];
  if (!allowScripts) args.push('--ignore-scripts');
  return args;
}

/**
 * npm argv for fetching a distribution tarball — pack/prepare lifecycle
 * scripts are always skipped: the publisher's code must not run before the
 * manifest gate. Exported for tests.
 *
 * @param spec - npm install spec
 * @param dest - Pack destination
 * @returns npm argv
 */
export function npmPackArgs(spec: string, dest: string): string[] {
  return ['pack', spec, '--pack-destination', dest, '--ignore-scripts', '--loglevel=error'];
}

function runNpmInstall(target: string, allowScripts: boolean): void {
  const res = spawnSync(NPM_BIN, npmInstallArgs(allowScripts), {
    cwd: target,
    encoding: 'utf8',
    timeout: SPAWN_TIMEOUT_MS,
    windowsHide: true,
  });
  if (res.error) throw new Error(`dependency install failed in ${target}: ${res.error.message}`);
  if (res.status !== 0) {
    const detail = `${res.stderr ?? ''}${res.stdout ?? ''}`.trim().split('\n').slice(-8).join('\n');
    throw new Error(`dependency install failed in ${target} (npm exit ${res.status})${detail ? `:\n${detail}` : ''}`);
  }
}

/**
 * Swap the staged directory into the target slot with rollback. On swap
 * failure the previous copy is restored; if THAT fails, the backup is left on
 * disk (never deleted) and the error reports its path — the previous copy is
 * the only remaining copy in that case and must survive.
 *
 * @param staging - Fully staged new copy beside the target (same filesystem)
 * @param targetDir - Deployed slot
 * @param backup - Scratch path for the displaced copy
 * @param rename - Rename implementation (injectable for failure tests)
 */
/**
 * Whether the source's runtime dependency set matches the deployed copy's —
 * when it does, the existing node_modules is reused (offline, instant) instead
 * of re-running npm.
 */
function depsUnchanged(sourceDir: string, targetDir: string): boolean {
  const depsOf = (dir: string): string | null => {
    try {
      const pkg = JSON.parse(readFileSync(join(dir, 'package.json'), 'utf8')) as { dependencies?: Record<string, string> };
      return JSON.stringify(Object.entries(pkg.dependencies ?? {}).sort());
    } catch {
      return null;
    }
  };
  const sourceDeps = depsOf(sourceDir);
  return sourceDeps !== null && sourceDeps === depsOf(targetDir) && existsSync(join(targetDir, 'node_modules'));
}

export function swapIn(
  staging: string,
  targetDir: string,
  backup: string,
  rename: (from: string, to: string) => void = renameSync,
): void {
  const hadTarget = existsSync(targetDir);
  if (hadTarget) rename(targetDir, backup);
  try {
    rename(staging, targetDir);
  } catch (error) {
    if (hadTarget) {
      try {
        rename(backup, targetDir);
      } catch (rollbackError) {
        throw new Error(
          `plugin sync: swap failed (${error instanceof Error ? error.message : String(error)}) and rollback also failed ` +
            `(${rollbackError instanceof Error ? rollbackError.message : String(rollbackError)}); ` +
            `the previous copy is preserved at ${backup} — restore it manually`,
        );
      }
    }
    throw error;
  }
  if (hadTarget) rmSync(backup, { recursive: true, force: true });
}

/**
 * Deploy a plugin directory into the plugins root. Files are staged beside
 * the target and the slot is swapped with renames (see swapIn — never left
 * half-written; a failed rollback preserves the backup on disk). Stale
 * `.sync-*` scratch dirs from earlier interrupted runs are swept first.
 *
 * @param sourceDir - Plugin directory to deploy
 * @param pluginsRoot - Deployment root (default OCTOPI_HOME/plugins)
 * @param rename - Rename implementation (injectable for failure tests)
 * @param opts.skipInstall - Skip dependency installation (--skip-install)
 * @param opts.install - Installer implementation (injectable for tests)
 * @returns Sync result incl. the restart notice
 * @throws When the manifest is invalid, the source is the deployment slot, or the swap cannot be completed
 */
export function syncPlugin(sourceDir: string, pluginsRoot?: string, rename?: (from: string, to: string) => void, opts?: { skipInstall?: boolean; allowScripts?: boolean; install?: (dir: string, allowScripts: boolean) => void }): PluginSyncResult {
  const root = pluginsRoot ?? join(getOctopiHome(), 'plugins');
  const manifestPath = join(sourceDir, 'octopi.plugin.json');
  if (!existsSync(manifestPath)) {
    throw new Error(`plugin sync: octopi.plugin.json not found in ${sourceDir}`);
  }
  const manifest = parseManifest(readFileSync(manifestPath, 'utf8'));
  const targetDir = join(root, manifest.id);

  // Guard: syncing a plugin that already IS the deployed copy would replace
  // the source with its own dev-file-excluded staging (destroying node_modules
  // etc.) — refuse instead.
  let sourceReal: string;
  let targetReal: string | null = null;
  try {
    sourceReal = realpathSync(sourceDir);
    targetReal = existsSync(targetDir) ? realpathSync(targetDir) : null;
  } catch (error) {
    throw new Error(`plugin sync: cannot resolve paths: ${error instanceof Error ? error.message : String(error)}`);
  }
  if (targetReal !== null && sourceReal === targetReal) {
    throw new Error(`plugin sync: source directory is the deployed copy itself (${targetDir}) — sync from your development directory instead`);
  }

  mkdirSync(root, { recursive: true });

  const staging = join(root, `.sync-tmp-${manifest.id}-${process.pid}-${Date.now()}`);
  const backup = join(root, `.sync-old-${manifest.id}-${process.pid}-${Date.now()}`);
  mkdirSync(staging, { recursive: true });
  try {
    const inventory = collectPluginFiles(sourceDir);
    const escaping = inventory.symlinks.filter((s) => s.escapes);
    if (escaping.length > 0) {
      throw new Error(`plugin sync: refusing to deploy symlink(s) escaping the plugin root: ${escaping.map((s) => s.rel).join(', ')}`);
    }
    for (const rel of inventory.files) {
      const dest = join(staging, rel);
      mkdirSync(dirname(dest), { recursive: true });
      copyFileSync(join(sourceDir, rel), dest); // follows symlinks: content copy
    }

    // Deployment completeness: files + the runtime dependency closure, all
    // staged before the swap so the deployed slot is never half-installed.
    // The closure is (a) reused from the current deployment when the dependency
    // set is unchanged (fast, offline), (b) freshly installed otherwise, or
    // (c) preserved as-is under --skip-install (never silently dropped).
    if (opts?.skipInstall) {
      const deployedModules = join(targetDir, 'node_modules');
      if (existsSync(deployedModules)) renameSync(deployedModules, join(staging, 'node_modules'));
    } else if (!depsUnchanged(sourceDir, targetDir)) {
      ensureDependencies(staging, { allowScripts: resolveScriptConsent(manifest, opts?.allowScripts === true), run: opts?.install });
    } else {
      const deployedModules = join(targetDir, 'node_modules');
      if (existsSync(deployedModules)) renameSync(deployedModules, join(staging, 'node_modules'));
    }

    const changed = existsSync(targetDir) ? diffPluginCopy(staging, targetDir) : [...inventory.files];
    swapIn(staging, targetDir, backup, rename);
    return {
      id: manifest.id,
      targetDir,
      changedFiles: changed,
      restartRequired:
        'Restart the gateway to load the synced plugin (in-process plugins have no hot reload in v1: octopi serve stop && octopi serve start).',
    };
  } finally {
    // Only the staging dir is swept here — `backup` is swapIn's responsibility
    // (deleting it unconditionally is how a failed rollback loses the last copy).
    rmSync(staging, { recursive: true, force: true });
  }
}


function npmFetchPackage(spec: string, dest: string): string {
  mkdirSync(dest, { recursive: true });
  const pack = spawnSync(NPM_BIN, npmPackArgs(spec, dest), { encoding: 'utf8', timeout: SPAWN_TIMEOUT_MS, windowsHide: true });
  if (pack.error) throw new Error(`plugin install: npm pack "${spec}" failed: ${pack.error.message}`);
  if (pack.status !== 0) {
    throw new Error(`plugin install: npm pack "${spec}" failed: ${(pack.stderr || pack.stdout || `npm exit ${pack.status}`).trim()}`);
  }
  const tarball = pack.stdout.trim().split('\n').pop()?.trim();
  if (!tarball) throw new Error(`plugin install: npm pack "${spec}" produced no tarball name`);
  const extractDir = join(dest, 'extract');
  mkdirSync(extractDir, { recursive: true });
  const untar = spawnSync('tar', ['-xzf', join(dest, tarball), '-C', extractDir], { encoding: 'utf8', timeout: SPAWN_TIMEOUT_MS, windowsHide: true });
  if (untar.error) throw new Error(`plugin install: cannot extract ${tarball}: ${untar.error.message}`);
  if (untar.status !== 0) {
    throw new Error(`plugin install: cannot extract ${tarball}: ${(untar.stderr || `tar exit ${untar.status}`).trim()}`);
  }
  return join(extractDir, 'package'); // npm tarballs unpack into package/
}

/**
 * Install a plugin from the npm distribution channel (registry, git spec or
 * local tarball): fetch the package, verify its manifest, install its runtime
 * dependencies and atomically deploy into the plugins root. The npm package
 * is the distribution unit — `octopi plugin init` scaffolds one.
 *
 * @param spec - npm install spec (package name, name@version, git URL, tarball)
 * @param pluginsRoot - Deployment root (default OCTOPI_HOME/plugins)
 * @param opts.fetch - Package fetcher (injectable for tests) → content dir
 * @param opts.install - Installer implementation (injectable for tests)
 * @returns Sync result incl. the restart notice
 * @throws When the package is not a valid plugin or installation fails
 */
export function installPluginFromNpm(
  spec: string,
  pluginsRoot?: string,
  opts?: { fetch?: (spec: string, dest: string) => string; install?: (dir: string, allowScripts: boolean) => void; allowScripts?: boolean },
): PluginSyncResult {
  const root = pluginsRoot ?? join(getOctopiHome(), 'plugins');
  mkdirSync(root, { recursive: true });

  const scratch = join(root, `${FETCH_SCRATCH_PREFIX}${process.pid}-${Date.now()}`);
  const staging = join(root, `.sync-tmp-install-${process.pid}-${Date.now()}`);
  const backup = join(root, `.sync-old-install-${process.pid}-${Date.now()}`);
  try {
    const contentDir = (opts?.fetch ?? npmFetchPackage)(spec, scratch);
    const manifestPath = join(contentDir, 'octopi.plugin.json');
    if (!existsSync(manifestPath)) {
      throw new Error(`plugin install: octopi.plugin.json not found in package "${spec}" — not an Octopi plugin`);
    }
    const manifest = parseManifest(readFileSync(manifestPath, 'utf8'));
    const targetDir = join(root, manifest.id);

    // Deployment completeness includes loadability: entry must resolve and the
    // engine range must hold, or we would deploy a plugin the loader refuses.
    if (!satisfiesEngineRange(getEngineVersion(), manifest.engine.octopi)) {
      throw new Error(
        `plugin install: "${manifest.id}" requires Octopi ${manifest.engine.octopi}; this host is ${getEngineVersion()}`,
      );
    }

    mkdirSync(staging, { recursive: true });
    const inventory = collectPluginFiles(contentDir);
    const escaping = inventory.symlinks.filter((symlink) => symlink.escapes);
    if (escaping.length > 0) {
      throw new Error(`plugin install: refusing symlink(s) escaping the package root: ${escaping.map((symlink) => symlink.rel).join(', ')}`);
    }
    for (const rel of inventory.files) {
      const dest = join(staging, rel);
      mkdirSync(dirname(dest), { recursive: true });
      copyFileSync(join(contentDir, rel), dest);
    }
    try {
      resolvePluginEntry(staging, manifest.entry);
    } catch (error) {
      throw new Error(`plugin install: "${manifest.id}" is not loadable: ${error instanceof Error ? error.message : String(error)}`);
    }
    ensureDependencies(staging, { allowScripts: resolveScriptConsent(manifest, opts?.allowScripts === true), run: opts?.install });

    const changed = existsSync(targetDir) ? diffPluginCopy(staging, targetDir) : [...inventory.files];
    swapIn(staging, targetDir, backup);
    return {
      id: manifest.id,
      targetDir,
      changedFiles: changed,
      restartRequired:
        'Restart the gateway to load the installed plugin (in-process plugins have no hot reload in v1: octopi serve stop && octopi serve start).',
    };
  } finally {
    rmSync(staging, { recursive: true, force: true });
    rmSync(scratch, { recursive: true, force: true });
  }
}
