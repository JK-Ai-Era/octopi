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
  /** 模型层失败（LLM 调用彻底失败；细分见摘要 errorKind = ErrorReason） */
  MODEL: 2,
  TIMEOUT: 3,
  FATAL: 4,
  /** 引擎主动终止（loop should_stop/aborted：安全熔断、预算/上下文/策略、监督器） */
  STOPPED: 5,
  /** 引擎侧失败/拒止（内部异常、持久化失败、授权拒绝——非模型层，盲目重试无意义） */
  ENGINE: 6,
} as const;

interface RunSummary {
  sessionId: string;
  agentId: string;
  steps: number;
  toolCalls: string[];
  durationMs: number;
  exitCode: number;
  /** 引擎主动停止的闸门原因（P5 终态口径；与 engine.end.stopReason 同源） */
  stopReason?: string;
  /** 错误细分（错误发生时）：model 时为 ErrorReason（auth/rate_limit/…），internal 时如 denied/internal */
  errorKind?: string;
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

  // 会话持久面（宿主决策）：runtime 宿主一律 JsonlSessionStore @ OCTOPI_HOME/sessions
  // （AGENTS.md 布局：唯一 runtime Session 后端；与 gateway/daemon 同一后端）。
  // buildFromConfigFile 不代选会话存储（README 契约），此前 headless 未注入 store
  // 落到 InMemory 缺省——run 轨迹（runStopped 凭证/审计）整段不落盘。
  const { JsonlSessionStore } = await import(
    '@octopi-agent/engine/integration/storage/jsonl.js'
  );
  const { join } = await import('node:path');
  const sessionStore = new JsonlSessionStore({
    sessionsDir: join((await import('../init.js')).getOctopiHome(), 'sessions'),
  });

  let config: ReturnType<typeof loadConfig>;
  let agents: Awaited<ReturnType<typeof buildFromConfigFile>>;
  try {
    config = loadConfig(configPath);
    // 构建收窄（B2 拍板「只构所需 agent」）：坏绑定的无关 agent 不再拖垮本 run；
    // 委派目标经 ensureAgent 惰性挂载按需补建
    const targetAgentId = args.agent ?? config.agents[0]?.id;
    // 透传已解析配置（单次解析）：避免重复告警 + 两次解析间文件改写导致的双配置
    agents = await buildFromConfigFile(configPath, {
      config,
      store: sessionStore,
      ...(targetAgentId === undefined ? {} : { onlyAgents: [targetAgentId] }),
    });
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
  // 单发语义（arch/headless-run-cli.md §4「不做 --resume」）：显式 --session 撞上已有
  // 会话一律拒绝——续聊属 chat 域；覆盖则会毁掉既有转录（含真实 web 会话）。
  // 边界（诚实声明）：exists→写入之间无原子性（store 无 create-only 口），并发同 id
  // 仍靠上层隔离（评测容器各自 HOME 天然隔离）；跨进程 sessions.json 索引窗口见
  // jsonl.ts 模块注释（P2-1 session-serve/flock 收口）。
  if (args.session && (await sessionStore.exists(sessionId))) {
    console.error(
      `run: 会话 "${sessionId}" 已存在——headless run 是单发语义，不续聊（--resume 属 chat 域）。请换 --session id 或先删除已有会话`,
    );
    return RUN_EXIT_CODES.SETUP;
  }
  const start = Date.now();
  let finalContent = '';
  const toolCalls: string[] = [];
  let steps = 0;
  /** run 级失败（engine.error 或流内异常逃逸） */
  let runError: string | undefined;
  /** 错误来源类别（engine.error.kind）：model=模型层 / internal=引擎侧 */
  let errorKind: 'model' | 'internal' | undefined;
  /** 错误细分（engine.error.reason）：ErrorReason 或 denied 等 */
  let errorReason: string | undefined;
  /** loop 终态（engine.end.reason：completed / should_stop / aborted） */
  let engineEndReason: string | undefined;
  /** 停止闸门（engine.end.stopReason；仅 should_stop 终态带出） */
  let engineStopReason: string | undefined;

  const quiet = args.quiet === true;

  // --json 摘要：run 阶段所有契约内终态都输出（含失败——评测/CI 失败时同样需要
  // sessionId / stopReason 做取证；构建阶段失败无 sessionId，不产摘要行）。
  // 摘要必须独占一行：流式文本可能无换行收尾，粘连会让失败取证的 JSON.parse
  // 直接炸（评审 F1）——收行统一在此，各终态不再各写各的。
  const finish = (exitCode: number, stopReason?: string): number => {
    if (!quiet && finalContent && !finalContent.endsWith('\n')) {
      process.stdout.write('\n');
    }
    if (args.json) {
      const summary: RunSummary = {
        sessionId,
        agentId,
        steps,
        toolCalls,
        durationMs: Date.now() - start,
        exitCode,
        // stopReason 只带停止闸门（与 engine.end.stopReason 同源，评审 F6）：
        // 无闸门的非完成终态（no_terminal/aborted）留空，不造第五种形状
        ...(stopReason ? { stopReason } : {}),
        // 错误细分（与 engine.error 同源）：model 时 = ErrorReason（auth/rate_limit/…），
        // internal 时 = denied/internal 等；仅错误发生时出现
        ...(runError ? { errorKind: errorReason ?? errorKind ?? 'unknown' } : {}),
      };
      process.stdout.write(JSON.stringify(summary) + '\n');
    }
    return exitCode;
  };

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
  let timeoutHandle: ReturnType<typeof setTimeout> | undefined;
  if (args.timeout && args.timeout > 0) {
    timeoutHandle = setTimeout(() => {
      timedOut = true;
      abort.abort();
    }, args.timeout);
    timeoutHandle.unref?.();
  }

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
        // loopEndReason='error' 时 adaptLoopEvent 映射为 engine.error（data.error 为字符串）。
        // 'should_stop' 不是成功收口（引擎主动终止：安全熔断/预算/上下文/监督器），
        // 不清 runError 也不按完成处理——终态判定见收尾退出码块。
        engineEndReason = data.reason;
        if (typeof data.stopReason === 'string') engineStopReason = data.stopReason;
        if (data.reason === 'completed') {
          runError = undefined;
        }
      }
      if (type === 'engine.error' && typeof data.error === 'string') {
        // run 级失败的权威信号：agent_end.reason='error' 映射而来（含重试耗尽后的 abort）。
        // kind/reason 随事件带出（引擎侧分类单源）：退出码分流与摘要取证都用它
        runError = data.error;
        if (data.kind === 'model' || data.kind === 'internal') errorKind = data.kind;
        if (typeof data.reason === 'string') errorReason = data.reason;
      }
    }
  } catch (err) {
    if (timedOut) {
      console.error('run: 超时中止（--timeout 到点）');
      return finish(RUN_EXIT_CODES.TIMEOUT);
    }
    const msg = err instanceof Error ? err.message : String(err);
    if (runError) {
      // 混合失败（评审 F5）：首错定级（终态因果序——run 已因首错终止，第二错是
      // 附带损伤），但第二错不吞——显式打 stderr 留痕，禁止静默丢第二现场
      console.error(`run: 收尾异常（不改变退出码归因）— ${msg}`);
    } else {
      runError = msg;
      // 流内异常逃逸 = 引擎机械层失败（loop 对业务错误永不 throw）
      if (!errorKind) errorKind = 'internal';
    }
  } finally {
    // 结束即解除武装：迟到的定时器回调不得把已完成的 run 翻成超时（评审 F5）
    if (timeoutHandle !== undefined) clearTimeout(timeoutHandle);
    abort.abort(); // 幂等；确保流内等待点全部释放
  }

  // 判定顺序：超时 > run 失败（模型层→2 / 引擎侧→6）> 引擎主动终止 > 成功。
  // 超时是更根本的因（错误可能只是超时中断的下游表象）
  if (timedOut) {
    console.error('run: 超时中止（--timeout 到点）');
    return finish(RUN_EXIT_CODES.TIMEOUT);
  }

  if (runError) {
    console.error(`run: 失败 — ${runError}`);
    // 分类轴（engine.error.kind，引擎侧分类单源）：'model'=模型层失败（重试可能
    // 有意义）→ 2；'internal'=引擎侧失败/拒止（持久化/内部/授权）→ 6。
    // 缺省按 model（向后兼容旧行为）。
    return finish(errorKind === 'internal' ? RUN_EXIT_CODES.ENGINE : RUN_EXIT_CODES.MODEL);
  }

  // 完成必须有终态凭证：engine.end 只有 reason='completed' 才算完成（fail-loud，
  // 评审 F2）：流结束但终态缺失（engine.end 未到达）或非完成（should_stop 安全熔断/
  // 预算/上下文/监督器、aborted）都不是成功——不把「没做完」记成正常结束。
  // P5 口径：单次 security_blocked 自愈跑完时 engine.end.reason='completed'，不进此分支。
  if (engineEndReason !== 'completed') {
    const detail = engineStopReason
      ? `stopReason=${engineStopReason}`
      : `reason=${engineEndReason ?? 'no_terminal'}`;
    console.error(`run: 引擎主动终止 — ${detail}`);
    return finish(RUN_EXIT_CODES.STOPPED, engineStopReason);
  }

  // quiet 模式一次性打印最终文本（非 quiet 已流式输出，换行收尾由 finish 统一保证）
  if (quiet && finalContent) {
    process.stdout.write(finalContent.trimEnd() + '\n');
  }

  return finish(RUN_EXIT_CODES.OK);
}
