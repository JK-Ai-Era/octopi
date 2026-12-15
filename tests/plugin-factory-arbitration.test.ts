/**
 * 同 id 裁决（arch/plugins-distribution.md §4，拍板 2026-12-15）：
 * factory 与部署副本同 id → factory 胜出，部署副本拒绝注册并告警可退役；
 * 部署副本之间同 id → 维持双杀（防冒名顶替）；factory 后扫描到也胜出（上位替换）。
 */
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { mkdtempSync, mkdirSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { PluginLoader } from '@octopi-agent/engine/harness/extension/plugin-ecosystem/plugins/loader.js';

let base: string;

beforeEach(() => {
  base = mkdtempSync(join(tmpdir(), 'octopi-plg-arb-'));
});

afterEach(() => {
  rmSync(base, { recursive: true, force: true });
});

/** 写一个最小插件目录（manifest.version 用于辨别哪份胜出） */
function writePlugin(root: string, dirName: string, id: string, version: string): void {
  const dir = join(root, dirName);
  mkdirSync(dir, { recursive: true });
  writeFileSync(
    join(dir, 'octopi.plugin.json'),
    JSON.stringify({
      id,
      apiVersion: '1',
      version,
      name: `demo ${version}`,
      entry: 'index.mjs',
      engine: { octopi: '>=0.0.0' },
      configSchema: { type: 'object' },
    }),
    'utf8',
  );
  writeFileSync(join(dir, 'index.mjs'), `export default { id: ${JSON.stringify(id)}, register() {} };\n`, 'utf8');
}

describe('factory vs deployed same-id arbitration', () => {
  it('factory wins and the deployed copy is shadowed with a removable hint', async () => {
    const factoryDir = join(base, 'factory');
    const deployedDir = join(base, 'deployed');
    writePlugin(factoryDir, 'demo', 'demo', '2.0.0');
    writePlugin(deployedDir, 'demo', 'demo', '1.0.0');

    const loader = new PluginLoader({ loadPaths: [deployedDir], factoryRoot: factoryDir });
    const loaded = await loader.discover();

    // factory 版本胜出（部署副本不得顶掉）
    expect(loaded.filter((p) => p.id === 'demo')).toHaveLength(1);
    expect(loaded.find((p) => p.id === 'demo')!.manifest.version).toBe('2.0.0');
    // 部署副本：disabled + shadowed 诊断 + 可删除指引（不是双杀 fail）
    const shadowed = loader.getDiagnostics().find((d) => d.status === 'disabled' && d.id === 'demo');
    expect(shadowed?.reason).toMatch(/shadowed by the factory plugin/);
    expect(shadowed?.reason).toMatch(/remove the deployed copy/);
    expect(shadowed?.path).toBe(join(deployedDir, 'demo'));
    expect(loader.getDiagnostics().filter((d) => d.status === 'failed')).toHaveLength(0);
  });

  it('factory candidate scanned later still wins (swap path)', async () => {
    const factoryDir = join(base, 'factory');
    writePlugin(join(base, 'deployed'), 'demo', 'demo', '1.0.0');
    writePlugin(factoryDir, 'demo', 'demo', '2.0.0');

    // loadPaths 顺序 = 部署先、factory 后（factoryRoot 已在 loadPaths 中不重复前置）
    const loader = new PluginLoader({ loadPaths: [join(base, 'deployed'), factoryDir], factoryRoot: factoryDir });
    const loaded = await loader.discover();

    expect(loaded.find((p) => p.id === 'demo')!.manifest.version).toBe('2.0.0');
    const shadowed = loader.getDiagnostics().find((d) => d.status === 'disabled' && d.id === 'demo');
    expect(shadowed?.reason).toMatch(/shadowed by the factory plugin/);
  });

  it('two deployed copies with the same id still double-kill (anti-impersonation)', async () => {
    const noFactory = join(base, 'no-factory');
    mkdirSync(noFactory, { recursive: true });
    writePlugin(join(base, 'dep-a'), 'demo', 'demo', '1.0.0');
    writePlugin(join(base, 'dep-b'), 'demo', 'demo', '1.1.0');

    const loader = new PluginLoader({ loadPaths: [join(base, 'dep-a'), join(base, 'dep-b')], factoryRoot: noFactory });
    const loaded = await loader.discover();

    expect(loaded.filter((p) => p.id === 'demo')).toHaveLength(0);
    expect(loader.getDiagnostics().some((d) => d.status === 'failed' && /Duplicate plugin id/.test(d.reason))).toBe(true);
  });

  it('factory-only plugin registers cleanly (no shadow noise)', async () => {
    const factoryDir = join(base, 'factory');
    writePlugin(factoryDir, 'demo', 'demo', '2.0.0');

    const loader = new PluginLoader({ loadPaths: [], factoryRoot: factoryDir });
    const loaded = await loader.discover();

    expect(loaded.find((p) => p.id === 'demo')!.manifest.version).toBe('2.0.0');
    expect(loader.getDiagnostics().filter((d) => d.status === 'disabled')).toHaveLength(0);
    expect(loader.getDiagnostics().filter((d) => d.status === 'failed')).toHaveLength(0);
  });
});
