/**
 * `octopi run` — headless 单次执行入口
 *
 * 设计：arch/headless-run-cli.md（2026-12-02 拍板 B 方案）。
 * 走 `buildFromConfigFile` 完整机制（securityIntegrity guard / 插件 provider /
 * session 持久面 / memory / 工具目录），不造第二条 Agent 构建路径。
 * 事件消费基准 = src/testing/scenario-runner.ts runTurn（单源模式复用）。
 */

import { readFileSync } from 'node:fs';
import { randomUUID } from 'node:crypto';
import type { CliArgs } from './args.js';
import { buildFromConfigFile, loadConfig } from '../config.js';

/** run 的退出码契约（arch/headless-run-cli.md §2；评测 run.sh 依赖此表） */
export const RUN_EXIT_CODES = {
  OK: 0,
  SETUP: 1,
  MODEL: 2,
  TIMEOUT: 3,
  FATAL: 4,
} as const;

interface RunSummary {
  sessionId: string;
  agentId: string;
  steps: number;
  toolCalls: string[];
  durationMs: number;
  exitCode: number;
}

/**
 * 读取消息内容：位置参数 prompt 或 --file 文件全文（互斥，皆空报错）
 *
 * @param args - CLI 参数
 * @returns 消息文本
 * @throws prompt 与 --file 同时给出 / 两者皆空 / 文件不存在
 */
function resolveMessage(args: CliArgs): string {
  // positional[0] 是命令 token 本身（CLI 分发约定，见 index.ts）；prompt 从第 1 位起
  const prompt = args.positional
    .slice(1)
    .filter((p) => !p.startsWith('-'))
    .join(' ');
  const hasFile = args.file !== undefined;

  if (prompt && hasFile) {
    throw new Error('run: prompt 与 --file 互斥，请二选一');
  }
  if (!prompt && !hasFile) {
    throw new Error('run: 需要 prompt 或 --file 之一');
  }
  if (hasFile) {
    // readFileSync 的 ENOENT 直接抛（fail-loud：缺文件属配置错，退出码 1 路径）
    return readFileSync(args.file!, 'utf8');
  }
  return prompt;
}

/**
 * headless 运行：单发消息 → 事件流消费 → 退出码
 *
 * @param args - CLI 参数
 * @returns 退出码（调用方 process.exit）
 */
export async function runCommand(args: CliArgs): Promise<number> {
  // 参数校验失败 = SETUP（退出码 1），不外抛给全局 fatal 兜底——
  // headless 消费方（评测 run.sh / CI）按退出码表编程，异常外抛会让契约面失真
  let message: string;
  try {
    message = resolveMessage(args);
  } catch (err) {
    // resolveMessage 的错误文案已含「run:」前缀，不重复加
    console.error(err instanceof Error ? err.message : String(err));
    return RUN_EXIT_CODES.SETUP;
  }

  // config 路径：显式 -c 优先；未初始化环境 fail-loud（不进首启向导——无人值守不交互）
  let configPath = args.config;
  if (!configPath) {
    const { isInitialized, getOctopiHome } = await import('../init.js');
    const { resolve } = await import('node:path');
    const home = getOctopiHome();
    if (isInitialized(home)) {
      configPath = resolve(home, 'octopi.json');
    } else if (isInitialized(process.cwd())) {
      configPath = undefined; // loadConfig 缺省解析 cwd/octopi.json
    } else {
      console.error('run: 未初始化环境 — 先运行 octopi init（headless 不进向导）');
      return RUN_EXIT_CODES.SETUP;
    }
  }

  let config: ReturnType<typeof loadConfig>;
  let agents: Awaited<ReturnType<typeof buildFromConfigFile>>;
  try {
    config = loadConfig(configPath);
    // 透传已解析配置（单次解析）：避免重复告警 + 两次解析间文件改写导致的双配置
    agents = await buildFromConfigFile(configPath, { config });
  } catch (err) {
    // 配置/构建失败 = SETUP（退出码 1）：loadConfig 会给出带路径的 fail-loud 信息
    console.error(err instanceof Error ? err.message : String(err));
    return RUN_EXIT_CODES.SETUP;
  }

  const agentId = args.agent ?? config.agents[0]?.id;
  if (!agentId) {
    console.error('run: 配置中无 agent 可执行');
    return RUN_EXIT_CODES.SETUP;
  }
  const built = agents.get(agentId);
  if (!built) {
    console.error(`run: agent "${agentId}" 不存在。可用: ${Array.from(agents.keys()).join(', ') || '(none)'}`);
    return RUN_EXIT_CODES.SETUP;
  }

  // ── 工具面装配（与 gateway run-serve-child 同源：assembleGlobalTools 单源）──
  // t2 版本遗漏此段导致 headless 只有兜底管理工具（task_*/skill_*/memory_*），
  // 无 file_*/shell/git 执行面（评测实测 `Tool "file_list" not found` 暴露）。
  // ask_user 不注册（无 UI 可应答）。summary 档位 fallback = 注册表首个 provider
  // （assemble.ts 取 [...providers.values()][0]，多 provider 时未必是本 agent 主模型）。
  // 注意：插件贡献工具仍只在 gateway 侧接线（run-assembly `.pluginTools()`）——
  // headless 装配的是全局内建工具面，插件工具面是后续项。
  try {
    const { assembleGlobalTools } = await import(
      '@octopi-agent/engine/integration/tools/assemble.js'
    );
    const { SessionAclService } = await import(
      '@octopi-agent/engine/harness/governance/session-acl/index.js'
    );
    type DocumentPortFactory = typeof import('@octopi-agent/engine/harness/capabilities/document/index.js')['createDocumentPortFromConfig'];
    const octopiHome = (await import('../init.js')).getOctopiHome();
    const cfg = config as {
      documents?: Parameters<DocumentPortFactory>[0];
      summary?: unknown;
      imageView?: Parameters<typeof assembleGlobalTools>[0]['imageView'];
      webSearch?: Parameters<typeof assembleGlobalTools>[0]['webSearch'];
      browser?: Parameters<typeof assembleGlobalTools>[0]['browser'];
      models?: { level?: Parameters<typeof assembleGlobalTools>[0]['levelMap'] };
      credentials?: { requireBindings?: boolean };
      security?: { network?: { allowPrivateNetwork?: boolean } };
      sessionAcl?: ConstructorParameters<typeof SessionAclService>[0];
    };
    const documentPort = await (async () => {
      try {
        const { createDocumentPortFromConfig } = await import(
          '@octopi-agent/engine/harness/capabilities/document/index.js'
        );
        return createDocumentPortFromConfig(cfg.documents);
      } catch (err) {
        // 配置了 documents 但端口构造失败（如 legacy.converter="remote" 是刻意
        // fail-loud 的 not_implemented）——显式告警不静默吞（未配置时工厂返回
        // 默认端口，不进此分支）。
        console.warn(
          `run: document 端口不可用，document_* 工具不注册 — ${err instanceof Error ? err.message : String(err)}`,
        );
        return null;
      }
    })();
    const globalTools = await assembleGlobalTools({
      providers: built.providers,
      sessionHistory: {
        store: built.store,
        sessionAcl: new SessionAclService(cfg.sessionAcl),
      },
      documentPort,
      askUser: undefined,
      octopiHome,
      summary: cfg.summary,
      imageView: cfg.imageView,
      levelMap: cfg.models?.level,
      webSearch: cfg.webSearch,
      browser: cfg.browser,
      // 与 daemon/gateway 同源表达式：安全策略配置不得在 headless 路径被硬编码绕过
      requireCredentialBindings: Boolean(cfg.credentials?.requireBindings),
      allowPrivateNetwork: Boolean(cfg.security?.network?.allowPrivateNetwork),
    });
    built.registerTools(globalTools);
  } catch (err) {
    // 装配失败 = 构建失败（退出码表 code 1）；code 4 兜底在 index.ts run 分支
    console.error(`run: 工具面装配失败 — ${err instanceof Error ? err.message : String(err)}`);
    return RUN_EXIT_CODES.SETUP;
  }

  const sessionId = args.session ?? `run:${randomUUID()}`;
  const start = Date.now();
  let finalContent = '';
  const toolCalls: string[] = [];
  let steps = 0;
  let modelError: string | undefined;

  const userMessage = { role: 'user' as const, content: message, timestamp: Date.now() };

  const runConfig = {
    agentId,
    sessionId,
    // persona 由 builder 层装配（wire-agent-builder）；CLI 层不读 persona 文件，
    // 否则造出第二份 systemPrompt 装配路径。空串 = 用 persona 装配结果。
    systemPrompt: '',
    ...(args.model ? { model: args.model } : {}),
    ...(args.cwd ? { cwd: args.cwd } : {}),
    // 宪法 §1 Principal：宿主身份进审计（RunConfig.principal 形状 = actorId/actorType/tenantId）
    principal: { actorId: 'headless-cli', actorType: 'service' },
  };

  // --timeout：进程级软超时 → AbortController；runner 在消息边界响应 abort
  const abort = new AbortController();
  let timedOut = false;
  if (args.timeout && args.timeout > 0) {
    const t = setTimeout(() => {
      timedOut = true;
      abort.abort();
    }, args.timeout);
    t.unref?.();
  }

  const quiet = args.quiet === true;

  try {
    const stream = built.runner.handle(sessionId, userMessage, runConfig, abort.signal);
    for await (const event of stream) {
      const type = event.type as string;
      const data = (event.data ?? {}) as Record<string, unknown>;

      if (type === 'llm_stream_delta' && typeof data.delta === 'string') {
        if (!quiet) process.stdout.write(data.delta);
        finalContent += data.delta;
      }
      if (type === 'tool.exec.start') {
        if (typeof data.toolName === 'string') toolCalls.push(data.toolName);
        if (!quiet) {
          process.stderr.write(`[tool] ${String(data.toolName ?? '')}\n`);
        }
      }
      if (type === 'step.end') {
        steps += 1;
        const isError = data.error === true;
        if (isError) {
          // 失败尝试的部分流出不是回答：丢弃（与 runner 按调用口径一致）
          finalContent = '';
        } else if (typeof data.content === 'string' && data.content && !finalContent) {
          finalContent = data.content;
        }
      }
      if (type === 'engine.end' && typeof data.reason === 'string') {
        // loopEndReason='error' 时 adaptLoopEvent 映射为 engine.error（data.error 为字符串）；
        // 这里只在成功收口时清 modelError——失败已由 engine.error 分支记录
        if (data.reason === 'completed' || data.reason === 'should_stop') {
          modelError = undefined;
        }
      }
      if (type === 'engine.error' && typeof data.error === 'string') {
        // 模型层失败的权威信号：agent_end.reason='error' 映射而来（含重试耗尽后的 abort）
        modelError = data.error;
      }
    }
  } catch (err) {
    if (timedOut) {
      console.error('run: 超时中止（--timeout 到点）');
      return RUN_EXIT_CODES.TIMEOUT;
    }
    const msg = err instanceof Error ? err.message : String(err);
    modelError = modelError ?? msg;
  } finally {
    abort.abort(); // 幂等；确保流内等待点全部释放
  }

  // 判定顺序：超时 > 模型失败 > 成功。超时是更根本的因（错误可能只是超时中断的下游表象）
  if (timedOut) {
    console.error('run: 超时中止（--timeout 到点）');
    return RUN_EXIT_CODES.TIMEOUT;
  }

  if (modelError) {
    console.error(`run: 失败 — ${modelError}`);
    return RUN_EXIT_CODES.MODEL;
  }

  const durationMs = Date.now() - start;

  // 输出：非 quiet 且流式已打印完毕；quiet 模式一次性打印最终文本
  if (quiet && finalContent) {
    process.stdout.write(finalContent.trimEnd() + '\n');
  } else if (!quiet && finalContent && !finalContent.endsWith('\n')) {
    process.stdout.write('\n');
  }

  if (args.json) {
    const summary: RunSummary = {
      sessionId,
      agentId,
      steps,
      toolCalls,
      durationMs,
      exitCode: RUN_EXIT_CODES.OK,
    };
    process.stdout.write(JSON.stringify(summary) + '\n');
  }

  return RUN_EXIT_CODES.OK;
}
