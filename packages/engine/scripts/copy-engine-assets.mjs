import { cp, mkdir, readFile, readdir } from 'node:fs/promises';
import { existsSync } from 'node:fs';
import { dirname, join, relative } from 'node:path';
import { fileURLToPath } from 'node:url';

const root = join(dirname(fileURLToPath(import.meta.url)), '..');

const ASSET_EXT = new Set(['.yaml', '.yml', '.md', '.json', '.txt']);

async function walk(dir) {
  if (!existsSync(dir)) return [];
  const out = [];
  for (const e of await readdir(dir, { withFileTypes: true })) {
    if (e.isDirectory()) {
      // node_modules 不随包分发（factory 插件的依赖走构建期 bundle，见下）
      if (e.name === 'node_modules') continue;
      out.push(...await walk(join(dir, e.name)));
    } else out.push(join(dir, e.name));
  }
  return out;
}

// constitution
const constitutionSrc = join(root, 'src', 'harness', 'context', 'constitution', 'default-agents.md');
const constitutionDistDir = join(root, 'dist', 'harness', 'context', 'constitution');
const constitutionDest = join(constitutionDistDir, 'default-agents.md');
if (existsSync(constitutionSrc)) {
  await mkdir(constitutionDistDir, { recursive: true });
  await cp(constitutionSrc, constitutionDest);
  console.log('[copy-engine-assets] constitution →', constitutionDest);
} else {
  console.error('[copy-engine-assets] FAILED: missing', constitutionSrc);
  process.exitCode = 1;
}

// built-in subsystems (yaml/md/config) — handlers come from tsc
const subSrc = join(root, 'src', 'subsystems');
const subDist = join(root, 'dist', 'subsystems');
if (existsSync(subSrc)) {
  let copied = 0;
  for (const file of await walk(subSrc)) {
    const ext = file.slice(file.lastIndexOf('.')).toLowerCase();
    if (!ASSET_EXT.has(ext)) continue;
    const dest = join(subDist, relative(subSrc, file));
    await mkdir(dirname(dest), { recursive: true });
    await cp(file, dest);
    copied += 1;
  }
  console.log(`[copy-engine-assets] subsystems: ${copied} asset(s) → ${subDist}`);
}

// factory plugins（仓库根 plugins/ → dist/plugins/，随包只读分发；loader 经 factoryPluginsRoot() 定位）
// 有 runtime dependencies 的插件：esbuild 把 entry bundle 成单文件（依赖随包内联，
// node_modules 不进 dist——arch/plugins-distribution.md §2A「依赖零或构建期打包」）。
const factorySrc = join(root, '..', '..', 'plugins');
const factoryDist = join(root, 'dist', 'plugins');
if (existsSync(factorySrc)) {
  let copied = 0;
  for (const file of await walk(factorySrc)) {
    const dest = join(factoryDist, relative(factorySrc, file));
    await mkdir(dirname(dest), { recursive: true });
    await cp(file, dest);
    copied += 1;
  }
  // 依赖打包：manifest 由 walk 拷入后，对声明了 dependencies 的插件重新产出 bundle 版 entry
  for (const dir of await readdir(factorySrc, { withFileTypes: true })) {
    if (!dir.isDirectory()) continue;
    const pluginDir = join(factorySrc, dir.name);
    const manifestPath = join(pluginDir, 'octopi.plugin.json');
    if (!existsSync(manifestPath)) continue;
    const manifest = JSON.parse(await readFile(manifestPath, 'utf8'));
    const pkgPath = join(pluginDir, 'package.json');
    const deps = existsSync(pkgPath) ? (JSON.parse(await readFile(pkgPath, 'utf8')).dependencies ?? {}) : {};
    if (Object.keys(deps).length === 0) continue;
    const entry = manifest.entry ?? 'index.mjs';
    const { build } = await import('esbuild');
    await build({
      entryPoints: [join(pluginDir, entry)],
      outfile: join(factoryDist, dir.name, entry),
      bundle: true,
      platform: 'node',
      format: 'esm',
      target: 'node18',
      // 内联的 CJS 依赖里惰性 require() 会被收进 esbuild 的 __require，而 ESM 输出
      // 没有 require/__dirname/__filename，运行时抛 "Dynamic require of … is not
      // supported" / "__dirname is not defined"；注入 createRequire + 路径 shim，
      // 让这些调用走真实 CJS require（node builtins、ws 可选包）。
      banner: {
        js: "import { createRequire } from 'node:module';import { fileURLToPath } from 'node:url';import { dirname } from 'node:path';const require = createRequire(import.meta.url);const __filename = fileURLToPath(import.meta.url);const __dirname = dirname(__filename);",
      },
      logLevel: 'warning',
    });
    console.log(`[copy-engine-assets] factory plugin ${dir.name}: bundled ${entry} (${Object.keys(deps).length} dep(s) inlined)`);
  }
  console.log(`[copy-engine-assets] factory plugins: ${copied} file(s) → ${factoryDist}`);
}

// security vendored wasm（tree-sitter-bash 语法，主解析引擎依赖）
const vendorSrc = join(root, 'src', 'harness', 'governance', 'security', 'vendor');
const vendorDist = join(root, 'dist', 'harness', 'governance', 'security', 'vendor');
const vendorWasm = join(vendorSrc, 'tree-sitter-bash.wasm');
if (existsSync(vendorWasm)) {
  await mkdir(vendorDist, { recursive: true });
  let copied = 0;
  for (const file of await walk(vendorSrc)) {
    const dest = join(vendorDist, relative(vendorSrc, file));
    await mkdir(dirname(dest), { recursive: true });
    await cp(file, dest);
    copied += 1;
  }
  console.log(`[copy-engine-assets] security vendor: ${copied} file(s) → ${vendorDist}`);
} else {
  console.error('[copy-engine-assets] FAILED: missing', vendorWasm);
  process.exitCode = 1;
}
