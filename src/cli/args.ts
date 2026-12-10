/**
 * CLI 参数解析
 */

export interface CliArgs {
  /** 显式子命令；裸 octopi 时为 undefined（分派语义在 index.ts：未初始化→init、已初始化→tui chat） */
  command?: string;
  subcommand?: string;
  /** 第三个位置参数（如 `octopi ops kill <agentId>` 的 agentId） */
  target?: string;
  config?: string;
  port?: number;
  help?: boolean;
  /** 打印套件版本后退出（`--version` / `-v` / `octopi version`） */
  version?: boolean;
  verbose?: boolean;
  fix?: boolean;
  dryRun?: boolean;
  json?: boolean;
  yes?: boolean;
  only?: string[];
  allowDeleteLegacyDirs?: boolean;
  /** doctor --restore [backupPath]；true = 最新备份 */
  restore?: boolean | string;
  /** llm-diff：目标 session id（缺省 = 最近更新的 session） */
  session?: string;
  /** chat：目标 agent id（缺省 = config.agents[0]） */
  agent?: string;
  /** chat：启动即续接的会话 id（含历史加载） */
  resume?: string;
  /** init：向导形态（--web 请求 Web 向导 / --cli 强制命令行） */
  web?: boolean;
  cliMode?: boolean;
  /** init --yes：provider / 模型预选（缺省 provider=ollama、模型=预设默认） */
  provider?: string;
  model?: string;
  /** llm-diff：wire dump 根目录 */
  dir?: string;
  /** llm-diff：展示的调用条数（0 = 全部） */
  limit?: number;
  /** llm-diff：缓存命中相对全价的比例（0.1 = 一折），用于老化回本估算 */
  cacheDiscount?: number;
  /** 全部位置参数（含 command）；多位置参数命令（skill approve <agent> <submission> …）用 */
  positional: string[];
  /** skill reject/approve：审查意见（回传提交会话） */
  findings?: string;
  /** run：--file 消息文件路径 */
  file?: string;
  /** run：RunConfig.cwd 覆盖 */
  cwd?: string;
  /** run：静默事件流，仅输出最终文本 */
  quiet?: boolean;
  /** run：进程级软超时（ms；到点 abort） */
  timeout?: number;
}

/**
 * 读取 flag 的取值：缺值（或紧跟另一个 flag）时直接报错
 *
 * 这三个 flag 的值决定「看哪份数据」，猜错比报错更危险，因此不做静默回退。
 *
 * @param argv - 参数表
 * @param index - 取值位置
 * @param flag - flag 名（用于错误信息）
 * @returns 取值
 */
function requireFlagValue(argv: string[], index: number, flag: string): string {
  const value = argv[index];
  if (value == null || value.startsWith('--')) {
    throw new Error(`${flag} requires a value`);
  }
  return value;
}

export function parseArgs(argv: string[] = process.argv.slice(2)): CliArgs {
  let help = false;
  let version = false;
  let verbose = false;
  let config: string | undefined;
  let port: number | undefined;
  let fix = false;
  let dryRun = false;
  let json = false;
  let yes = false;
  let allowDeleteLegacyDirs = false;
  let only: string[] | undefined;
  let restore: boolean | string | undefined;
  let session: string | undefined;
  let agent: string | undefined;
  let resume: string | undefined;
  let dir: string | undefined;
  let limit: number | undefined;
  let cacheDiscount: number | undefined;
  let web = false;
  let cliMode = false;
  let provider: string | undefined;
  let model: string | undefined;
  let findings: string | undefined;
  let file: string | undefined;
  let cwd: string | undefined;
  let quiet = false;
  let timeout: number | undefined;
  const positional: string[] = [];

  for (let i = 0; i < argv.length; i++) {
    switch (argv[i]) {
      case '--config':
      case '-c':
        config = argv[++i];
        break;
      case '--port':
      case '-p':
        port = parseInt(argv[++i]!, 10);
        break;
      case '--help':
      case '-h':
        help = true;
        break;
      case '--version':
      case '-v':
        version = true;
        break;
      case '--verbose':
        verbose = true;
        break;
      case '--fix':
        fix = true;
        break;
      case '--dry-run':
        dryRun = true;
        break;
      case '--json':
        json = true;
        break;
      case '--yes':
      case '-y':
        yes = true;
        break;
      case '--only': {
        const rawOnly = argv[++i] ?? '';
        only = rawOnly
          .split(',')
          .map((s) => s.trim())
          .filter(Boolean);
        break;
      }
      case '--allow-delete-legacy-dirs':
        allowDeleteLegacyDirs = true;
        break;
      case '--restore': {
        const next = argv[i + 1];
        if (next && !next.startsWith('-')) {
          restore = next;
          i++;
        } else {
          restore = true;
        }
        break;
      }
      case '--session':
        session = requireFlagValue(argv, ++i, '--session');
        break;
      case '--agent':
        agent = requireFlagValue(argv, ++i, '--agent');
        break;
      case '--resume':
        resume = requireFlagValue(argv, ++i, '--resume');
        break;
      case '--dir':
        dir = requireFlagValue(argv, ++i, '--dir');
        break;
      case '--limit': {
        const raw = requireFlagValue(argv, ++i, '--limit');
        // parseInt 会把 '12abc' 解成 12、负值在 llm-diff 里又被当成「全部」——都属静默误读
        if (!/^\d+$/.test(raw)) {
          throw new Error(`--limit expects a non-negative integer, got "${raw}"`);
        }
        limit = Number(raw);
        break;
      }
      case '--cache-discount': {
        const raw = requireFlagValue(argv, ++i, '--cache-discount');
        // 必须是 (0, 1] 的小数：0 表示「无缓存」，会让回本估算恒为无穷，属误用
        const parsed = Number(raw);
        if (!/^(0?\.\d+|\d+(\.\d+)?)$/.test(raw) || parsed <= 0 || parsed > 1) {
          throw new Error(`--cache-discount expects a ratio in (0, 1], got "${raw}"`);
        }
        cacheDiscount = parsed;
        break;
      }
      case '--web':
        web = true;
        break;
      case '--cli':
        cliMode = true;
        break;
      case '--provider':
        provider = requireFlagValue(argv, ++i, '--provider');
        break;
      case '--model':
        model = requireFlagValue(argv, ++i, '--model');
        break;
      case '--findings':
        findings = requireFlagValue(argv, ++i, '--findings');
        break;
      case '--file':
      case '-f':
        file = requireFlagValue(argv, ++i, '--file');
        break;
      case '--cwd':
        cwd = requireFlagValue(argv, ++i, '--cwd');
        break;
      case '--quiet':
      case '-q':
        quiet = true;
        break;
      case '--timeout': {
        const raw = requireFlagValue(argv, ++i, '--timeout');
        // 负数/非数字会让 setTimeout 立即触发误判超时——校验后再生效
        if (!/^\d+$/.test(raw) || Number(raw) === 0) {
          throw new Error(`--timeout expects a positive integer (ms), got "${raw}"`);
        }
        timeout = Number(raw);
        break;
      }
      default:
        positional.push(argv[i]!);
        break;
    }
  }

  return {
    command: positional[0], // 不归一成 help——裸命令的分派语义见 index.ts（m11）
    subcommand: positional[1],
    target: positional[2],
    config,
    port,
    help,
    version,
    verbose,
    fix,
    dryRun,
    json,
    yes,
    only,
    allowDeleteLegacyDirs,
    restore,
    session,
    agent,
    resume,
    dir,
    limit,
    cacheDiscount,
    web,
    cliMode,
    provider,
    model,
    positional,
    findings,
    file,
    cwd,
    quiet,
    timeout,
  };
}
