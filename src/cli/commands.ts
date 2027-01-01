/**
 * CLI 命令实现
 */

import { resolve, join } from 'node:path';
import { fork } from 'node:child_process';
import type { CliArgs } from './args.js';
import { loadConfig } from '../config.js';
import { initOctopi, getOctopiHome, isInitialized, formatInitReport, seedBuiltinSkills } from '../init.js';
import { sharedSkillsDir } from '@octopi-agent/engine/paths.js';
import { readHttpChannelEntry } from '@octopi-agent/engine/config-admin/channel-http.js';
import { readPidFile, writePidFile, removePidFile, isProcessAlive } from './daemon.js';
import { resolveListenConfig } from './listen-config.js';
import { createProviderFromConfig } from '@octopi-agent/engine/config.js';
import enginePackage from '@octopi-agent/engine/package.json' with { type: 'json' };
import { resolveGatewayUrl, resolveGatewayApiKey, selectChatAgent } from './helpers.js';

export function showHelp(): void {
  console.log(`
Octopi — AI Agent Framework

Usage:
  octopi <command> [options]

Commands:
  init              Initialize Octopi directory structure and config
  doctor            Diagnose deployment/config issues (local rules, no LLM)
  serve start       Start the Gateway server + Web UI (background daemon)
  serve stop        Stop the Gateway server + Web UI
  serve restart     Restart the Gateway server only (Web UI untouched)
  serve status      Show Gateway server status
  serve key         Show the console access key (recovery; plaintext on stdout)
  serve fg          Start the Gateway server in foreground (for debugging)
  chat  (or tui)        Interactive TUI chat with an agent
  run                   Headless single-shot execution (no TUI, no gateway;
                        exit code is the result — see Exit Codes below)
  agent new           Create an agent wizard (pick type → name → attach knowledge → chat)
  health            Check the health of configured providers
  webui start       Start the Web UI server
  webui stop        Stop the Web UI server
  webui restart     Restart the Web UI server
  webui status      Show Web UI server status
  browser install   Install the managed Chromium for browser_* tools (engine-matched;
                       or use browser.channel="chrome" for system Chrome, no download)
  plugin init       Scaffold a new plugin project
  plugin doctor [dir]  Check a plugin (manifest/schema, engine range, entry,
                       state-dir permissions, deployed-copy drift); --into <root>, --json
  plugin sync [dir]  Atomically deploy a plugin into OCTOPI_HOME/plugins
                       (--into <dir>; --skip-install keeps existing deps;
                        --allow-scripts permits npm lifecycle scripts);
                       installs runtime dependencies; prints the restart notice
  plugin install <pkg>  Deploy a plugin from npm (registry/git/tarball) into
                       OCTOPI_HOME/plugins (--into <dir>; --allow-scripts
                       permits npm lifecycle scripts)
  ops kill <id>     Kill switch: stop ALL execution of an agent (host-side, immediate)
  ops revive <id>   Release the kill switch and resume execution
  ops status [id]   Show kill-switch state for one or all agents
  skill list [agentId]  Show skill registry and review queue (skill-creator review gate)
  skill show <agentId> <skillId|submissionId>  Preview a submitted skill (files + SKILL.md)
  skill approve <agentId> <submissionId>  Approve the reviewed submission [--findings "…"]
  skill reject <agentId> <submissionId>   Reject the reviewed submission [--findings "…"]
  skill enable <agentId> <skillId>    Enable an approved skill
  skill disable <agentId> <skillId>   Disable a skill (one-line kill switch)
  migrate channels  One-shot: move octopi.json channels[] into ~/.octopi/channels/
                       (plaintext secrets into the credential vault; --dry-run to preview)
  llm-diff [session]
                    Compare dumped LLM requests and locate cache-prefix breaks
  version           Show the installed version
  help              Show this help message

Options:
  --config, -c <path>   Config file path (default: ~/.octopi/octopi.json)
  --port, -p <port>     Port override
  --version, -v         Show the installed version and exit
  --verbose             Enable verbose mode (trace all engine events to file)
  --fix                 doctor: apply safe migrations (backs up config)
  --dry-run             doctor: show what --fix would do
  --json                doctor: machine-readable report (secrets redacted)
  --yes, -y             doctor: required for non-interactive --fix (apply all fixable groups);
                        init: non-interactive onboarding (defaults + env/flags, provider=ollama)
  --only <list>         doctor: limit to domains/ids (config,layout,data,runtime)
  --restore [path]      doctor: restore octopi.json from latest (or given) backup
  --allow-delete-legacy-dirs
                        doctor: with --fix layout, rename obsolete memory/wisdom/extract dirs
  --session <id>        llm-diff: target session (default: most recently updated)
  --agent <id>          chat: agent to chat with (default: first agent in config)
  --web | --cli         init: wizard form (--web opens the browser wizard; --cli forces terminal)
  --provider <id>       init --yes: provider preset id (default: ollama)
  --model <id>          init --yes: model id (default: preset's first model)
  --resume <id>         chat: resume an existing session (loads recent history)
  --dir <path>          llm-diff: wire dump root (default: ~/.octopi/logs/llm-requests)
  --limit <n>           llm-diff: number of calls to show (0 = all, default 20)
  --cache-discount <r>  llm-diff: cache-hit price as a ratio of full price (default 0.1);
                        used for the aging payback estimate
  --file, -f <path>     run: read the message from a file (mutually exclusive with prompt)
  --session <id>        run: explicit sessionId (default run:<uuid>); single-shot — refuses an existing id
  --cwd <path>          run: override the working directory for this run
  --quiet, -q           run: suppress event stream; print only the final text
  --timeout <ms>        run: soft timeout; aborts the run at a message boundary
  --json                run: print a JSON summary line when finished
  --help, -h            Show this help message

Examples:
  octopi init
  octopi doctor
  octopi doctor --fix --yes
  octopi doctor --restore
  octopi serve start -c ./my-config.json
  octopi serve stop
  octopi serve restart
  octopi serve status
  octopi serve key
  octopi serve fg -c ./my-config.json   # foreground mode
  octopi chat -c ./my-config.json
  octopi health -c ./my-config.json
  octopi run -c ./my-config.json "fix the failing test in tests/a.test.ts"
  octopi run --file task.txt --json -q

Exit codes for run: 0=completed 1=setup/config error 2=model-layer failure (errorKind=auth/rate_limit/…) 3=timeout 4=fatal 5=engine-stopped or missing terminal (security/budget/context/guard) 6=engine-side failure/denied (internal/persistence/denied)
`);
}

export async function initCommand(args: CliArgs): Promise<string | undefined> {
  // M6：产物（含 channels/ 与 .env）恒落 OCTOPI_HOME，`-c` 只挪配置文件
  const result = await initOctopi(undefined, args.config ? { configPath: resolve(args.config) } : {});

  // init = 首启体验器（product-onboarding.md §0）：脚手架后直接走向导。
  // M6：.env/registry.db 恒落 OCTOPI_HOME（与 loadConfig/gateway 读取同源；-c 只挪配置文件）。
  // n10：交互模式不打「Next steps: 手动编辑配置」报告（向导本身就是 next step）。
  // --web 与 --yes 互斥：--yes 是「无交互、全部取自 flag/env」，--web 是「把决定交给浏览器」，
  // 组合起来两套语义都落空（旧行为是静默走 Web 且不打印任何结果）。显式拒绝，不猜用户意图。
  if (args.web === true && args.yes === true) {
    throw new Error(
      'init: --web 与 --yes 不能同时使用（--web 交互式交给浏览器，--yes 无交互取自 flag/env）。请二选一。',
    );
  }
  if (args.web === true && args.port !== undefined) {
    // 端口由配置决定（web.port / gateway.port）；静默忽略会让人以为服务起在了别的端口
    console.log('ℹ️  init --web 忽略 --port：端口取自配置（web.port / gateway.port）。');
  }
  const { runOnboardingWizard } = await import('./wizard/onboarding.js');
  const interactive = !args.yes;
  if (!interactive) console.log(formatInitReport(result));
  const onboarding = await runOnboardingWizard({
    configPath: result.configPath,
    octopiHome: getOctopiHome(),
    yes: args.yes,
    provider: args.provider,
    model: args.model,
    webEnabled: false, // Web 向导批 2 起打开
    webRequested: args.web === true && args.cliMode !== true,
    adminName: process.env.OCTOPI_ADMIN_NAME,
  });
  if (interactive) {
    // 文案=行为（m5）：`initOctopi` 已先写了脚手架配置（含随机访问密钥），所以任何分支都
    // 不能说「配置未改」或「将在向导完成后写入」——那是改写/合并，不是首次写入。
    console.log(
      onboarding.completed && onboarding.saved
        ? `\n✅ 初始化完成：${result.configPath}`
        : onboarding.completed
          ? `\n✅ 已打开 Web 向导——初始配置已写入 ${result.configPath}，向导完成后会按你的选择更新。`
          : onboarding.saved
            ? `\n⚠️ 向导未走完——此前步骤已保存：${result.configPath}（重跑 octopi init 可继续）`
            : `\n⚠️ 向导中止——已写入初始配置（${result.configPath}），尚未按你的选择更新；重跑 octopi init 继续。`,
    );
  }
  if (onboarding.launchChat) {
    await chatCommand(args);
  }
  return result.configPath;
}

export async function ensureInitialized(args: CliArgs): Promise<string | undefined> {
  if (args.config) return args.config;

  // Prefer OCTOPI_HOME over cwd so a stray ./octopi.json cannot shadow workspace config
  const home = getOctopiHome();
  if (isInitialized(home)) {
    // 内置技能种子补种（copy-if-missing 幂等，内部降级告警不阻塞）：
    // 既有部署升级后也能拿到新增内置技能（如 skill-creator）——init-only
    // seeding 会让老部署永远缺新技能且无告警
    seedBuiltinSkills(sharedSkillsDir(home));
    return resolve(home, 'octopi.json');
  }

  if (isInitialized(process.cwd())) return undefined;

  // m11：干净机器引导进首启向导（不再静默 initOctopi——用户要的是旅程不是脚手架）
  console.log('🐙 First run detected — 启动配置向导。\n');
  return await initCommand(args);
}

/**
 * 从 gateway registry 面解析 chat 目标（registry agent）——旅程 B「做完即用」。
 *
 * token 来源：env `OCTOPI_REGISTRY_TOKEN` 优先；personal 模式回落免密 login('default')。
 * ②③模式需 export OCTOPI_REGISTRY_TOKEN（webui 登录后获取）——tui 登录面属后续。
 * gateway 不可达 / 无匹配一律返回 null（调用方回落错误面，不吞不装）。
 *
 * @param gatewayUrl - gateway 基址
 * @param requested - 目标 agent id 或名；缺省取 registry 第一个
 * @returns 命中的 registry agent 摘要；无则 null
 */
async function resolveRegistryChatAgent(
  gatewayUrl: string,
  requested?: string,
): Promise<{ id: string; name: string } | null> {
  try {
    let token = process.env.OCTOPI_REGISTRY_TOKEN ?? '';
    if (!token) {
      const login = await fetch(`${gatewayUrl}/api/v1/registry/login`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ name: 'default' }),
        signal: AbortSignal.timeout(3000),
      });
      if (login.ok) {
        const body = (await login.json()) as { data?: { token?: string } };
        token = body.data?.token ?? '';
      }
    }
    if (!token) return null;
    const res = await fetch(`${gatewayUrl}/api/v1/registry/agents`, {
      headers: { 'x-registry-token': token },
      signal: AbortSignal.timeout(3000),
    });
    if (!res.ok) return null;
    const body = (await res.json()) as { data?: Array<{ agentId: string; name: string }> };
    const agents = body.data ?? [];
    const hit = requested
      ? agents.find((a) => a.agentId === requested || a.name === requested)
      : agents[0];
    return hit ? { id: hit.agentId, name: hit.name } : null;
  } catch {
    return null; // gateway 不可达/登录失败：调用方错误面接管
  }
}

export async function chatCommand(args: CliArgs): Promise<void> {
  const configPath = await ensureInitialized(args);
  const config = loadConfig(configPath);
  // agent 解析顺序：config agents 优先，registry 面回落（旅程 B「做完即用」）——
  // registry 回落要连 gateway，故推迟到 gateway 就绪后（见下方 resolveRegistryChatAgent）
  let agent: { id: string } | null = selectChatAgent(config.agents, args.agent) ?? null;

  let pidFile = readPidFile();
  let gatewayRunning = pidFile && isProcessAlive(pidFile.pid);

  if (!gatewayRunning) {
    console.log('[TUI] Gateway not running, starting...');
    removePidFile();
    const childArgs = ['serve', 'fg'];
    if (configPath) childArgs.push('--config', configPath);
    const child = fork(process.argv[1], childArgs, {
      detached: true,
      stdio: 'ignore',
      execArgv: [],
      env: { ...process.env, OCTOPI_DAEMON: '1' },
    });
    child.unref();
    if (!child.pid) {
      console.error('❌ Failed to start Gateway');
      process.exit(1);
    }
    // http 渠道端口来源 = ~/.octopi/channels/ 真源（octopi.json channels[] 已退役不读）；
    // 与 daemon 监听同序（listen-config.ts / daemon resolveListenPort 同口径）
    const httpChannel = readHttpChannelEntry(getOctopiHome()).entry;
    // 与 daemon 监听同序（listen-config.ts）：fork 的 serve fg 子进程按配置自解析，此处必须同值
    const port = resolveListenConfig({
      gateway: (config as { gateway?: { port?: number } }).gateway,
      http: httpChannel,
    }).port;
    writePidFile({
      pid: child.pid,
      config: configPath ?? join(getOctopiHome(), 'octopi.json'),
      port,
      startedAt: new Date().toISOString(),
    });
    console.log('[TUI] Waiting for Gateway to start...');
    const gatewayUrl = `http://localhost:${port}`;
    let ready = false;
    for (let i = 0; i < 30; i++) {
      await new Promise((r) => setTimeout(r, 500));
      try {
        const res = await fetch(`${gatewayUrl}/health`, { signal: AbortSignal.timeout(1000) });
        if (res.ok) {
          ready = true;
          break;
        }
      } catch { /* not ready yet */ }
    }
    if (!ready) {
      console.error('❌ Gateway failed to start within 15 seconds');
      process.exit(1);
    }
    console.log(`[TUI] Gateway started (PID: ${child.pid})`);
    pidFile = readPidFile();
  } else {
    console.log(`[TUI] Gateway detected (PID: ${pidFile!.pid})`);
  }

  const gatewayUrl = resolveGatewayUrl(config as unknown as Record<string, unknown>);

  if (!agent) {
    agent = await resolveRegistryChatAgent(gatewayUrl, args.agent);
  }
  if (!agent) {
    const available = config.agents.map((a) => a.id).join(', ') || '(none)';
    console.error(
      args.agent
        ? `[Error] Agent "${args.agent}" not found in config or registry; available (config): ${available}`
        : '[Error] No agents defined in config or registry',
    );
    process.exit(1);
  }

  const { TuiApp } = await import('../integration/tui/app.js');
  const app = new TuiApp({
    agentId: agent.id,
    gatewayUrl,
    apiKey: resolveGatewayApiKey(),
    resumeSessionId: args.resume,
  });
  await app.start();
}

export async function healthCommand(args: CliArgs): Promise<void> {
  const configPath = await ensureInitialized(args);
  const config = loadConfig(configPath);

  console.log('\n🏥 Health Check\n');
  // 插件 Provider（models.providers[].plugin）也需要真实工厂才能体检：
  // 临时发现一次插件（与 daemon 同一 loadPaths 语义），失败不阻断内置 provider 体检
  let resolvePluginProvider: ((ref: string) => import('@octopi-agent/engine/harness/extension/plugin-ecosystem/plugins/contribution-registry.js').PluginProviderRecord | undefined) | undefined;
  if (Object.values(config.models?.providers ?? {}).some((pc) => pc.plugin !== undefined)) {
    try {
      // 与 Gateway 同语义：loadPaths + allowList/blockList/entries 启停全部生效
      const { resolvePluginProviderOption } = await import('../config.js');
      resolvePluginProvider = (await resolvePluginProviderOption(config)).resolvePluginProvider;
    } catch (err) {
      console.warn(`  plugin discovery failed (plugin providers will FAIL): ${err instanceof Error ? err.message : String(err)}`);
    }
  }
  for (const [providerName, providerCfg] of Object.entries(config.models?.providers ?? {})) {
    try {
      // 构造（含动态 import）与体检同置 try：单个 provider 失败只打 FAIL，不中断整轮体检
      const provider = await createProviderFromConfig(providerName, providerCfg, {
        ...(resolvePluginProvider === undefined ? {} : { resolvePluginProvider }),
      });
      const available = await provider.isAvailable();
      await provider.dispose?.();
      console.log(`  ${providerName}: ${available ? '✅ OK' : '❌ FAIL'}`);
    } catch (err) {
      console.log(`  ${providerName}: ❌ FAIL`);
      console.log(`    reason: ${err instanceof Error ? err.message : String(err)}`);
    }
  }
  console.log();
}

export async function pluginCommand(args: CliArgs): Promise<void> {
  const rawArgs = process.argv.slice(2);
  // Value-taking flags are consumed with their value so they never leak into
  // positionals (requireFlagValue semantics: a missing value is an error).
  const VALUE_FLAGS = new Set(['--dir', '--into', '--config', '-c']);
  const positional: string[] = [];
  for (let i = 0; i < rawArgs.length; i += 1) {
    const arg = rawArgs[i];
    if (arg.startsWith('-')) {
      if (VALUE_FLAGS.has(arg)) {
        const value = rawArgs[i + 1];
        if (value === undefined || value.startsWith('-')) {
          console.error(`plugin: ${arg} requires a value`);
          process.exit(1);
        }
        i += 1;
      }
      continue;
    }
    positional.push(arg);
  }
  const flagValue = (flag: string): string | undefined => {
    const inline = rawArgs.find((a) => a.startsWith(`${flag}=`));
    if (inline !== undefined) return inline.slice(flag.length + 1);
    const idx = rawArgs.indexOf(flag);
    return idx >= 0 ? rawArgs[idx + 1] : undefined;
  };

  if (args.subcommand === 'doctor') {
    const { doctorPlugin, findDeployedCopy } = await import('./plugin-tools.js');
    const targetDir = positional[2] ?? '.';
    const pluginsRoot = flagValue('--into');
    // The deployed copy is resolved AFTER the manifest parses — same single
    // source as the doctor checks (no second parse path here).
    let deployedDir: string | undefined;
    const probe = doctorPlugin(targetDir);
    if (probe.id !== undefined) {
      const { getOctopiHome } = await import('@octopi-agent/engine/paths.js');
      const { join } = await import('node:path');
      deployedDir = findDeployedCopy(pluginsRoot ?? join(getOctopiHome(), 'plugins'), probe.id) ?? undefined;
    }
    const result = probe.id !== undefined ? doctorPlugin(targetDir, deployedDir ? { deployedDir } : undefined) : probe;
    if (args.json === true) {
      console.log(JSON.stringify(result, null, 2));
    } else {
      for (const f of result.findings) {
        const tag = f.severity === 'ok' ? ' ok ' : f.severity.toUpperCase().padEnd(4);
        console.log(`[${tag}] ${f.id} ${f.message}`);
      }
      console.log(
        result.healthy
          ? `\nPlugin "${positional[2] ?? '.'}": source-side checks pass. Runtime policy (allow/block lists, entries.<id>.enabled, contribution conflicts) is enforced by the loader at discovery.`
          : '\nPlugin has errors — the loader will refuse it (see above).',
      );
    }
    if (!result.healthy) process.exitCode = 1;
    return;
  }

  if (args.subcommand === 'install') {
    const { installPluginFromNpm } = await import('./plugin-tools.js');
    const spec = positional[2];
    if (!spec) {
      console.error('Usage: octopi plugin install <npm-spec> [--into <plugins-root>]');
      process.exitCode = 1;
      return;
    }
    const pluginsRoot = flagValue('--into');
    try {
      const result = installPluginFromNpm(spec, pluginsRoot, { allowScripts: rawArgs.includes('--allow-scripts') });
      console.log(`🐙 Plugin "${result.id}" installed to ${result.targetDir} (from ${spec})`);
      if (result.changedFiles.length > 0) {
        console.log(`Files (${result.changedFiles.length}): ${result.changedFiles.slice(0, 10).join(', ')}${result.changedFiles.length > 10 ? ', …' : ''}`);
      }
      console.log(`\n⚠ ${result.restartRequired}`);
    } catch (error) {
      console.error(`plugin install failed: ${error instanceof Error ? error.message : String(error)}`);
      process.exitCode = 1;
    }
    return;
  }

  if (args.subcommand === 'sync') {
    const { syncPlugin } = await import('./plugin-tools.js');
    const targetDir = positional[2] ?? '.';
    const pluginsRoot = flagValue('--into');
    try {
      const result = syncPlugin(targetDir, pluginsRoot, undefined, { skipInstall: rawArgs.includes('--skip-install'), allowScripts: rawArgs.includes('--allow-scripts') });
      console.log(`🐙 Plugin "${result.id}" synced to ${result.targetDir}`);
      if (result.changedFiles.length > 0) {
        console.log(`Changed (${result.changedFiles.length}): ${result.changedFiles.slice(0, 10).join(', ')}${result.changedFiles.length > 10 ? ', …' : ''}`);
      } else {
        console.log('No content changes (copy already up to date).');
      }
      console.log(`\n⚠ ${result.restartRequired}`);
    } catch (error) {
      console.error(`plugin sync failed: ${error instanceof Error ? error.message : String(error)}`);
      process.exitCode = 1;
    }
    return;
  }

  if (args.subcommand !== 'init') {
    console.error('Usage: octopi plugin init <plugin-name> [--dir <path>]');
    console.error('       octopi plugin doctor [dir] [--into <plugins-root>] [--json]');
    console.error('       octopi plugin sync [dir] [--into <plugins-root>] [--skip-install] [--allow-scripts]');
    console.error('       octopi plugin install <npm-spec> [--into <plugins-root>] [--allow-scripts]');
    process.exit(1);
  }

  const pluginName = positional[2];
  const dirIdx = rawArgs.indexOf('--dir');
  const dirFlag = dirIdx >= 0 ? rawArgs[dirIdx + 1] : undefined;

  if (!pluginName) {
    console.error('Usage: octopi plugin init <plugin-name> [--dir <path>]');
    process.exit(1);
  }

  const targetDir = dirFlag ?? `./plugins/${pluginName}`;
  const fs = await import('node:fs');
  const path = await import('node:path');

  if (fs.existsSync(targetDir)) {
    console.error(`Directory already exists: ${targetDir}`);
    process.exit(1);
  }

  fs.mkdirSync(targetDir, { recursive: true });

  const manifest = {
    id: pluginName,
    apiVersion: '1',
    name: `${pluginName} plugin`,
    version: '0.1.0',
    description: 'A plugin for Octopi',
    entry: './dist/index.js',
    enabledByDefault: true,
    engine: { octopi: `>=${enginePackage.version} <1` },
    configSchema: { type: 'object', additionalProperties: false },
    contributes: { tools: ['hello'] },
  };
  fs.writeFileSync(path.join(targetDir, 'octopi.plugin.json'), JSON.stringify(manifest, null, 2) + '\n');

  const entryCode = `import { definePlugin } from '@octopi-agent/engine/plugin-sdk/plugin-entry';

export default definePlugin({
  id: '${pluginName}',
  register(api) {
    api.registerTool(
      { name: 'hello', description: 'Return a greeting', parameters: {}, capabilities: ['egress'] },
      async () => 'Hello from ${pluginName}',
    );
  },
});
`;
  fs.mkdirSync(path.join(targetDir, 'src'));
  fs.writeFileSync(path.join(targetDir, 'src', 'index.ts'), entryCode);

  const pkg = {
    name: `@octopi-agent/plugin-${pluginName}`,
    version: '0.1.0',
    type: 'module',
    main: 'dist/index.js',
    types: 'dist/index.d.ts',
    scripts: { build: 'tsc -p tsconfig.json' },
    peerDependencies: {
      '@octopi-agent/engine': `>=${enginePackage.version} <1`,
    },
    devDependencies: {
      '@types/node': '^24',
      typescript: '^6',
    },
  };
  fs.writeFileSync(path.join(targetDir, 'package.json'), JSON.stringify(pkg, null, 2) + '\n');

  const tsconfig = {
    compilerOptions: {
      target: 'ES2022',
      module: 'ESNext',
      moduleResolution: 'bundler',
      declaration: true,
      outDir: 'dist',
      rootDir: 'src',
      strict: true,
      esModuleInterop: true,
      skipLibCheck: true,
    },
    include: ['src/**/*.ts'],
  };
  fs.writeFileSync(path.join(targetDir, 'tsconfig.json'), JSON.stringify(tsconfig, null, 2) + '\n');

  console.log(`\n🐙 Plugin "${pluginName}" created at ${targetDir}\n`);
  console.log('Files:');
  console.log(`  ${targetDir}/octopi.plugin.json  ← Plugin manifest`);
  console.log(`  ${targetDir}/src/index.ts         ← Entry point`);
  console.log(`  ${targetDir}/package.json         ← Package config`);
  console.log(`  ${targetDir}/tsconfig.json         ← TypeScript config`);
  console.log('\nNext steps:');
  console.log(`  cd ${targetDir}`);
  console.log('  # Edit index.ts to add your plugin logic');
  console.log('  npm install && npm run build');
  console.log('  # Set plugins.loadPaths and plugins.entries.<id>.enabled, then restart Octopi');
}
