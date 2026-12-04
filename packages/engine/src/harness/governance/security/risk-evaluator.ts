/**
 * Risk Evaluator — 风险评估引擎
 *
 * 基于规则的风险评估，覆盖 90%+ 的常见操作。
 * 确定性：给定相同的输入，永远产生相同的输出。
 *
 * 设计原则（避免误判）：
 * 1. 评估"操作 + 目标"的组合，不是单独评估操作
 * 2. 不确定时走 lower risk，交给 LLM 判断（emit unknown）
 * 3. 每条规则可独立测试
 * 4. 路径分类：系统路径 > 用户数据 > 项目目录 > 临时目录
 */

import { homedir } from 'node:os';
import { resolve, posix, win32 } from 'node:path';

import type { ToolCall } from '@octopi-agent/core/types.js';
import type {
  ParsedCommand,
  ParsedSegment,
  RiskDecision,
  RiskFactor,
  RiskLevel,
  PathRisk,
} from './risk-types.js';
import { parseShellCommand, getRedirectTargets } from './shell-parser.js';
import {
  getProtectedPaths,
  isAbsolutePath,
  isTempPath,
  isWindowsStylePath,
  resetProtectedPathsCache,
  resetTempPathCache,
  startsWithPathPrefix,
} from './temp-path.js';
import { resolveToolCapabilities } from '../../extension/execution-environment/tool-capabilities.js';
import { expandHomePath } from '../../../paths.js';
import { matchesDenyPattern } from '../../shared/paths/glob.js';

// ── 路径分类 ──

/** 仅测试用：环境变量变更后清空路径缓存（protected + temp 两侧） */
export function resetSecurityPathCache(): void {
  resetProtectedPathsCache();
  resetTempPathCache();
}

/** 凭证目录 */
const CREDENTIAL_DIRS = [
  '.ssh', '.gnupg', '.aws', '.config/gcloud',
  '.openclaw', '.octopi/config',
];

/** 安全伪设备（/dev/ 下的安全目标） */
const SAFE_PSEUDO_DEVICES = new Set([
  '/dev/null', '/dev/zero', '/dev/random', '/dev/urandom',
  '/dev/stdin', '/dev/stdout', '/dev/stderr', '/dev/tty',
]);

/** 盘符根：`C:` / `C:\` / `D:/` */
function isDriveRoot(p: string): boolean {
  return /^[A-Za-z]:[\\/]?$/i.test(p);
}

/**
 * 路径段包含匹配：同时识别 `/` 与 `\`，要求段边界
 *
 * `.ssh` 匹配 `/home/x/.ssh` 与 `/home/x/.ssh/id_rsa`，
 * 不匹配 `/home/x/.sshrc`。
 * 支持多段模式如 `.config/gcloud`。
 */
function pathContainsSegment(path: string, segment: string): boolean {
  const unified = path.replace(/\\/g, '/');
  const seg = segment.replace(/\\/g, '/').replace(/^\/+|\/+$/g, '');
  if (!seg) return false;
  if (unified === seg) return true;
  if (unified.endsWith(`/${seg}`)) return true;
  if (unified.includes(`/${seg}/`)) return true;
  return false;
}

/**
 * 根级通配：`/` + `*`、`/` + `*`/`*`、`C:\*` — 与根/盘符根同级的不可逆损坏
 * （注释避开字面 star-slash，避免提前闭合块注释）
 */
function isRootGlob(p: string): boolean {
  if (/^\/+\*(?:\/\*)*$/.test(p)) return true;
  if (/^[A-Za-z]:[\\/]\*(?:[\\/]\*)*$/.test(p)) return true;
  return false;
}

/**
 * 分类目标路径的风险
 */
function classifyPath(path: string, cwd?: string): PathRisk {
  // 规范化路径
  const normalized = normalizePath(path, cwd);

  // 根路径 / 盘符根 / 根级通配（不可逆损坏）
  if (normalized === '/' || isDriveRoot(normalized) || isRootGlob(normalized)) {
    return 'protected';
  }

  // 安全伪设备白名单（/dev/null 等）
  if (SAFE_PSEUDO_DEVICES.has(normalized)) {
    return 'safe';
  }

  // macOS APFS: /Users 是 firmlink → /System/Volumes/Data/Users
  // 必须在 PROTECTED_PATHS('/System/') 检查之前豁免
  if (normalized.startsWith('/System/Volumes/Data/Users/') ||
      normalized.startsWith('/System/Volumes/Data/home/')) {
    return 'normal';
  }

  // 临时目录 —— 必须在 PROTECTED 之前：
  // C:\Windows\Temp 落在 C:\Windows\ 前缀内，若先判 protected 则 TEMP 白名单成死代码
  if (isTempPath(normalized)) {
    return 'safe';
  }

  // 系统保护路径
  if (getProtectedPaths().some(p => startsWithPathPrefix(normalized, p))) {
    return 'protected';
  }

  // 凭证目录
  if (CREDENTIAL_DIRS.some(p => pathContainsSegment(normalized, p))) {
    return 'sensitive';
  }

  // 项目目录（相对路径，或在 cwd 内）—— 段边界比较
  if (!isAbsolutePath(normalized) || (cwd && startsWithPathPrefix(normalized, cwd))) {
    return 'safe';
  }

  // 用户 home 目录（POSIX + Windows）
  if (
    normalized.startsWith('/Users/') ||
    normalized.startsWith('/home/') ||
    /^[A-Za-z]:[\\/]Users[\\/]/i.test(normalized)
  ) {
    return 'normal';
  }

  // 其他绝对路径
  return 'normal';
}

/**
 * 规范化路径（处理相对路径；折叠重复分隔符，拒绝 `//etc` 绕过）
 */
function normalizePath(path: string, cwd?: string): string {
  // ~ 展开（POSIX ~/ 与 Windows ~\）
  if (path === '~' || path.startsWith('~/') || path.startsWith('~\\')) {
    const home = process.env.HOME ?? process.env.USERPROFILE ?? homedir() ?? '/Users/unknown';
    if (path === '~') return home;
    return resolve(home, path.slice(2));
  }

  let p = path;
  if (p.startsWith('\\\\')) {
    // UNC：只折叠 share 之后的重复分隔符
    p = '\\\\' + p.slice(2).replace(/[\\/]{2,}/g, (m) => (m.includes('\\') ? '\\' : '/'));
  } else if (/^[A-Za-z]:/.test(p)) {
    // 盘符路径：折叠重复 `\` 或 `/`
    p = p.replace(/\\{2,}/g, '\\').replace(/\/{2,}/g, '/');
  } else {
    // POSIX：`//etc` → `/etc`
    p = p.replace(/\/{2,}/g, '/');
  }

  if (isAbsolutePath(p) || !cwd) {
    // 词法规范化（H1）：折叠 `.`/`..` 段——`/tmp/..` 不得再命中 `/tmp/` temp 前缀，
    // `/tmp/../etc/x` 必须落 protected。posix/win32.resolve 是纯词法、无 fs 访问，
    // 按路径风格显式选实现，保持跨平台确定性。
    return isWindowsStylePath(p) ? win32.resolve(p) : posix.resolve(p);
  }
  return resolve(cwd, p);
}

// ── 操作风险分类 ──

/** 命令名统一小写 + basename（`/bin/rm`、`RM.EXE` → `rm`） */
function cmdKey(cmd: string): string {
  const base = cmd.split(/[\\/]/).pop() ?? cmd;
  return base.toLowerCase().replace(/\.exe$/i, '');
}

/** 就地编辑命令（SEC-17）：这些命令的「写」取决于标志位，不能整体进
 *  READ_ONLY 或 WRITE 清单——无标志时是只读，带标志时是写。 */
const IN_PLACE_EDIT_COMMANDS = new Set(['sed', 'perl', 'perl5', 'awk', 'gawk', 'mawk', 'nawk']);

/** 只读命令 */
const READ_ONLY_COMMANDS = new Set([
  'cat', 'head', 'tail', 'less', 'more',
  'ls', 'dir', 'tree', 'find', 'locate',
  'grep', 'egrep', 'fgrep', 'rg', 'ag',
  'wc', 'diff', 'file', 'stat', 'du', 'df',
  'echo', 'printf', 'date', 'whoami', 'id',
  'pwd', 'which', 'whereis', 'type',
  'env', 'printenv',
  'uname', 'hostname', 'uptime', 'ps', 'top',
  'man', 'info', 'help',
  // Windows
  'where', 'fc', 'comp',
]);

/**
 * 只读清单中真正「以文件为目标」的子集（cat/grep/find…）——
 * 其目标参与路径分级（SEC-12）；echo/printf/env 等参数是数据不是文件，排除
 */
const FILE_READING_COMMANDS = new Set([
  'cat', 'head', 'tail', 'less', 'more',
  'ls', 'dir', 'tree', 'find', 'locate',
  'grep', 'egrep', 'fgrep', 'rg', 'ag',
  'wc', 'diff', 'file', 'stat', 'du', 'df',
  'man', 'info',
  // Windows
  'where', 'fc', 'comp',
]);

/** 只读命令的目标参数（仅过滤选项；模式串误判为路径的代价 = 保守告警） */
function extractReadTargets(args: string[]): string[] {
  return args.filter((a) => !a.startsWith('-'));
}

// ── 就地编辑命令识别（SEC-17）──
//
// 为什么单独一张表：`sed -i` / `perl -i` / `awk -i inplace` / `dd of=` 不是
// 「末位参数是目标」的写命令，进不了 WRITE_COMMANDS，历史上落 unknown →
// guard 不产生 violation → 直接放行。它们却是**真实的系统文件写入通道**
// （`sed -i s/a/b/ /etc/nginx/nginx.conf`）。
//
// 设计口径：宁可多标（保守告警）不可漏标（放行写）。多标的代价 = 正常路径
// 判 low 无副作用；漏标的代价 = 保护路径写入无声通过。

/** sed 短选项簇中不带值的字母（用于识别 `-Ei` / `-ni` 这类粘连形态） */
const SED_VALUELESS_FLAGS = new Set(['n', 'r', 'E', 's', 'u', 'z']);

/** perl 短选项簇中不带值的字母（用于识别 `-pi` / `-ni` / `-pi.bak`） */
const PERL_VALUELESS_FLAGS = new Set([
  'p', 'n', 'l', 'a', 'w', 's', 'U', 't', 'd', 'D', 'x', 'F', 'c',
]);

/**
 * 短选项簇里是否含某个标志字母（`-pi` / `-Ei` / `-i.bak`）。
 *
 * @param arg - 单个参数
 * @param flag - 目标字母（'i'）
 * @param valueless - 该命令中不带值的短选项字母集
 * @returns 命中则返回备份后缀（可能为空串）；未命中返回 undefined
 */
function shortClusterFlag(
  arg: string,
  flag: string,
  valueless: ReadonlySet<string>,
): string | undefined {
  if (!arg.startsWith('-') || arg.startsWith('--') || arg.length < 2) return undefined;
  const body = arg.slice(1);
  const idx = body.indexOf(flag);
  if (idx < 0) return undefined;
  const prefix = body.slice(0, idx);
  // 前缀字母必须全是无值标志：否则可能是带值选项（如 -e 's/a/b/'）的一部分
  if (![...prefix].every((c) => valueless.has(c))) return undefined;
  // i 之后是可选备份后缀（点开头）
  const suffix = body.slice(idx + 1);
  if (suffix && !suffix.startsWith('.')) return undefined;
  return suffix;
}

/**
 * 该命令段是否带「就地写回」标志（SEC-17 判定的单源）。
 *
 * `sed -i` / `perl -i` / `awk -i inplace` / `dd of=` 才是写；无标志时是只读
 * 过滤器。两个调用点（只读分支与就地编辑分支）必须看同一份判定，否则一处
 * 认为只读、另一处认为写，会出现互相矛盾的等级。
 *
 * @param key - 命令名（小写 basename）
 * @param args - 该段参数
 * @returns 带就地写标志则为 true
 */
function hasInPlaceFlag(key: string, args: string[]): boolean {
  if (key === 'dd') {
    return args.some((a) => a.startsWith('of='));
  }
  if (key === 'sed') {
    return args.some(
      (a) =>
        a === '--in-place' ||
        a.startsWith('--in-place=') ||
        shortClusterFlag(a, 'i', SED_VALUELESS_FLAGS) !== undefined,
    );
  }
  if (key === 'perl' || key === 'perl5') {
    return args.some(
      (a) =>
        a === '--in-place' ||
        a.startsWith('--in-place=') ||
        shortClusterFlag(a, 'i', PERL_VALUELESS_FLAGS) !== undefined,
    );
  }
  if (key === 'awk' || key === 'gawk' || key === 'mawk' || key === 'nawk') {
    for (let i = 0; i < args.length; i++) {
      const a = args[i]!;
      if (a === '-i') {
        if (args[i + 1]?.includes('inplace')) return true;
        i += 1;
        continue;
      }
      if (a.startsWith('-i') && a.slice(2).includes('inplace')) return true;
    }
    return false;
  }
  return false;
}

/**
 * 提取就地编辑命令的**目标路径**（SEC-17）。
 *
 * 覆盖面：`sed -i`（含 `-Ei`/`-i.bak`/`--in-place`）、`perl -i`（含 `-pi`）、
 * `awk -i inplace` / gawk、`dd of=`。其余命令返回空数组（不改变既有判定）。
 *
 * 保守性：`-e`/`-f` 取脚本值、脚本位置参数按各自语法跳过；剩余位置参数
 * 全部视为可能被写的目标（perl/awk 无 `-e` 时首个位置参数是程序文件，跳过）。
 *
 * @param key - 命令名（已验证小写 basename）
 * @param args - 该段参数
 * @param cwd - 相对路径基准（仅用于排除解码后的空串，不做解析）
 * @returns 目标路径列表（原始形态，由调用方归一化）
 */
function extractInPlaceEditTargets(key: string, args: string[], cwd?: string): string[] {
  void cwd;

  if (!hasInPlaceFlag(key, args)) return [];

  /** 去掉选项与其值，返回位置参数 */
  const positionals = (
    valueOptions: ReadonlySet<string>,
  ): string[] => {
    const out: string[] = [];
    for (let i = 0; i < args.length; i++) {
      const a = args[i];
      if (a === '--') {
        out.push(...args.slice(i + 1));
        break;
      }
      if (a.startsWith('-')) {
        // `-e script` / `--expression=script` 形态：短选项带值则吃掉下一个
        if (a.length === 2 && valueOptions.has(a[1]!)) {
          i += 1;
        }
        continue;
      }
      out.push(a);
    }
    return out;
  };

  if (key === 'sed') {
    const scriptGiven = args.some(
      (a) => a === '-e' || a === '-f' || a.startsWith('--expression') || a.startsWith('--file'),
    );
    const rest = positionals(new Set(['e', 'f', 'l']));
    // 无 -e/-f 时首个位置参数是脚本本身，不是文件
    return scriptGiven ? rest : rest.slice(1);
  }

  if (key === 'perl' || key === 'perl5') {
    const scriptGiven = args.some((a) => a === '-e' || a === '-E');
    const rest = positionals(new Set(['e', 'E', 'I', 'M', 'm', 'x']));
    return scriptGiven ? rest : rest.slice(1);
  }

  if (key === 'awk' || key === 'gawk' || key === 'mawk' || key === 'nawk') {
    const programGiven = args.some((a) => a === '-f' || a.startsWith('--file'));
    const rest = positionals(new Set(['f', 'v', 'F', 'i', 'e']));
    return programGiven ? rest : rest.slice(1);
  }

  if (key === 'dd') {
    const targets: string[] = [];
    for (const a of args) {
      if (a.startsWith('of=')) {
        const value = a.slice(3);
        if (value) targets.push(value);
      }
    }
    return targets;
  }

  return [];
}

/**
 * 目标是否不可静态解析（变量 / 命令替换 / 反引号）。
 * 通配符不在此列：字面前缀仍可分类（`/tmp/*.log` 仍落 temp 语义）。
 */
function isUnresolvableTarget(target: string): boolean {
  return /[$`]/.test(target);
}

/** 删除命令 */
const DELETE_COMMANDS = new Set([
  'rm', 'rmdir', 'unlink', 'shred',
  // Windows / PowerShell
  'del', 'erase', 'rd', 'remove-item', 'ri',
]);

/** 写入命令 */
const WRITE_COMMANDS = new Set([
  'touch', 'mkdir', 'cp', 'mv', 'ln',
  'install', 'chmod', 'chown', 'chgrp',
  'tee', 'truncate',
  // Windows / PowerShell
  'copy', 'move', 'xcopy', 'robocopy', 'ren', 'rename',
  'new-item', 'ni', 'set-content', 'add-content', 'out-file',
  'echo.', 'md',
]);

/** 网络命令 */
const NETWORK_COMMANDS = new Set([
  'curl', 'wget', 'http', 'https',
  'nc', 'ncat', 'netcat',
  'ssh', 'scp', 'rsync', 'sftp',
]);

/** 包管理命令 */
const PACKAGE_COMMANDS = new Set([
  'npm', 'yarn', 'pnpm', 'pip', 'pip3',
  'brew', 'apt', 'apt-get', 'yum', 'dnf',
  'gem', 'cargo', 'go',
]);

/** 构建/执行命令（需要关注参数） */
const BUILD_COMMANDS = new Set([
  'make', 'cmake', 'gradle', 'mvn', 'ant',
  'docker', 'podman',
]);

/** 解释器命令（内联代码执行） */
const INTERPRETER_COMMANDS = new Set([
  'python', 'python3', 'ruby', 'perl', 'node', 'php',
  'lua', 'tclsh', 'rscript', 'scala', 'groovy',
  'bash', 'sh', 'zsh',
  // Windows
  'powershell', 'powershell.exe', 'pwsh', 'pwsh.exe',
  'cmd', 'cmd.exe',
]);

/** 提权命令 — 通过 seg.isSudo 判断，此 Set 保留备用 */
// const PRIVILEGE_COMMANDS = new Set(['sudo', 'su']);

// ── 风险评估 ──

/**
 * 评估工具调用的风险
 *
 * @param call - 工具调用
 * @param context - 上下文信息（可选；recentToolCalls 供跨调用「下载→执行」检测，SEC-11）
 * @returns 风险决策
 */
export function evaluateRisk(
  call: ToolCall,
  context?: {
    cwd?: string;
    recentToolCalls?: Array<{ name: string; arguments: Record<string, unknown> }>;
    /** 受信写根上下文（规格 arch/trusted-write-roots.md）；缺省 = 不降级 */
    trustedWrite?: TrustedWriteContext;
  },
): RiskDecision {
  const decision = evaluateRiskInner(call, context);
  // 特性边界 fail-closed（评审 #7）：库调用方可能手搓 TrustedWriteContext 传入
  // 非字符串条目，匹配时抛 TypeError；guard 对 assess 抛异常的处理是「写类调用记
  // medium violation」→ warn → 执行，等于异常反而放行。这里守住，异常一律不降级。
  try {
    return applyTrustedWriteRoots(decision, context?.trustedWrite, context?.cwd, call.name);
  } catch {
    return decision;
  }
}

/**
 * 真正经 `ToolFileEffects` 记录、因此写入可逆的文件工具。
 *
 * 判据不是 `toolKind === 'file-write'`（那会把 git_restore / git_commit 也算进来，
 * 而它们由 git 管、不经 TurnFileUndoLog，降级后无法撤销——评审 #3）。
 * 清单来源逐一核对：
 * - file_write → `effects.writeFile`（builtin.ts:973）
 * - file_edit → `effects.writeFile`（file-edit.ts:186）
 * - file_delete → `effects.recordDelete`（builtin.ts:1066）
 * - file_rename / file_copy → `requireEffects()` + `recordRename`/`recordOverwrite`
 *   （file-ops.ts:204/295/302）
 * 不在清单者（file_mkdir/file_rmdir 目录操作、git_* 由 git 管）→ 不降级。
 */
const REVERSIBLE_FILE_TOOLS: ReadonlySet<string> = new Set([
  'file_write',
  'file_edit',
  // file_delete / file_rmdir / file_rename.from 由硬边界先拦（default-security-guard.ts:467），
  // 本层降级对它们无效；列出会误导「删也能降级」。见规格 §7 give-up。
  // file_rename / file_copy 不在此列（评审 #3）：目录 rename 不记账（file-ops.ts:197）。
]);

/**
 * shell 里**不可**降级的工具：priv_exec 属 shell kind，但其 handler 没有
 * 快照/记账（评审 #3），shellJournal 覆盖不到它。
 */
const NON_JOURNALED_SHELL_TOOLS: ReadonlySet<string> = new Set(['priv_exec']);

/**
 * 受信写根降级（规格 §2.1 收口）。
 *
 * 只做一件事：把**已声明 grant 内、有可逆记录、且未被 denylist 显式拒绝**的
 * protected 写/删因子从 critical 降为 medium。其余一律不动。
 *
 * 为何降 medium 而非 high：high→confirm 在无人值守下回退 block（见规格 §2.1）。
 *
 * @param decision - 原始风险决策
 * @param ctx - 受信写根上下文
 * @param cwd - 相对路径解析基准
 * @returns 可能被降级的决策（入参不被修改）
 */
function applyTrustedWriteRoots(
  decision: RiskDecision,
  ctx: TrustedWriteContext | undefined,
  cwd: string | undefined,
  toolName: string,
): RiskDecision {
  // 无 grant → 零变化（默认不变是硬约束，规格 §2.2）
  if (!ctx || !ctx.transactionRoots?.length) return decision;

  // 按通道判可逆性：
  // - shell：需 shellJournal（ctx.shellReversible），且 priv_exec 另判（无记账）
  // - file：只认真正经 ToolFileEffects 且**目标不可能不可逆**的工具（评审 #3）
  const reversible = classifyToolKind(toolName) === 'shell'
    ? ctx.shellReversible === true && !NON_JOURNALED_SHELL_TOOLS.has(toolName)
    : REVERSIBLE_FILE_TOOLS.has(toolName);
  if (!reversible) return decision;

  // 元数据变更（chown/chmod/chgrp）在**独立因子**里标记（`写入操作: chown`，level 低），
  // 因此必须先扫全批：命令含元数据变更时，内容因子也不得降级——shellJournal
  // 只记内容，属主/权限位的变更没有可回滚记录（拿内容可逆冒充元数据可逆=说谎）。
  const batchMutatesMetadata = decision.factors.some(isMetadataMutation);

  let changed = false;
  const factors = decision.factors.map((factor) => {
    // v0.137.17（大哥 2026-12-05 拍板 A）：降级面从「仅 critical」扩到
    // 「critical + high」。理由：high 走 confirm，无人值守下 fail-closed 回退
    // block——等于拒绝，与不授权无差别；真实运维任务（chown -R、递归改权）
    // 大量落 high，只在 critical 降级会让 grant 形同虚设。
    //
    // 但「可逆」仍是硬前提，且**按因子语义收窄**：shellJournal 快照只记
    // 内容（path/hash/size，见 shell-journal.ts ShellInventoryEntry），**不记
    // 属主与权限位**。因此同一命令含 chown/chmod/chgrp 时，其路径因子不降级。
    if (factor.level !== 'critical' && factor.level !== 'high') return factor;
    if (!factor.path) return factor;              // 无结构化路径 → 不猜
    if (factor.pathOp === 'read') return factor;  // 读不降级
    if (isMetadataMutation(factor)) return factor; // 该因子本身是元数据操作
    if (batchMutatesMetadata) return factor;       // 同批含元数据变更 → 整体不降
    if (isDenylisted(factor.path, ctx.pathDenylist, ctx.transactionRoots)) return factor; // denylist 优先
    const grant = matchTrustedWriteRoot(factor.path, ctx.transactionRoots, cwd);
    if (!grant) return factor;
    changed = true;
    const levelBefore = factor.level;
    return {
      ...factor,
      level: 'medium' as RiskLevel,
      description: `${factor.description}（受信写根降级: ${grant}）`,
      grant,
      levelBefore,
      levelAfter: 'medium' as RiskLevel,
      guidance: protectedWriteGuidance(factor.path),
    };
  });

  if (!changed) return decision;

  // 降级不得洗白 unknown（安全要害，评审 #4）：
  // computeOverallRisk 的规则是「有 unknown 且 maxLevel < high → 整体 unknown」，
  // 而 unknown 在 guard 侧不产生 violation → 放行。若 grant 把 critical 降为
  // medium 后同批 unknown 胜出，等于「grant 把 critical 洗成放行」——比不降级更糟。
  // 因此同批存在 unknown 因子时，保留原始判定（宁可拦，不洗白）。
  const hasUnknownFactor = factors.some((f) => f.level === 'unknown');
  if (hasUnknownFactor) return decision;  // 完全不降级（评审 #4：避免 level/factors/reason 互相矛盾）

  // 重算整体等级：降级后不能残留 critical/high（否则等于没降）
  const level = computeOverallRisk(factors);
  return { ...decision, level, factors, reason: buildReason(level, factors) };
}

/**
 * 该因子是否属于**元数据变更**（属主 / 权限位），不是内容写。
 *
 * 为什么必须单独判：shellJournal 的快照只记内容（`path`/`hash`/`size`，
 * 见 `shell-journal.ts` 的 `ShellInventoryEntry`），**不记属主与权限位**。
 * 因此 `chown -R` / `chmod -R` 即使落在 grant 内也**没有可回滚记录**——
 * 拿「内容可逆」冒充「元数据可逆」就是审计说谎。
 *
 * 识别靠因子描述里的操作词（`写入操作: chown` / `写入操作: chmod`），
 * 这是 evaluator 自身产出的稳定标签，不是调用方输入。
 *
 * @param factor - 待判定的风险因子
 * @returns 属主/权限变更则为 true（不得因 grant 降级）
 */
function isMetadataMutation(factor: { description: string }): boolean {
  return /写入操作:\s*(chown|chmod|chgrp)\b/.test(factor.description);
}

/**
 * 目标是否被显式 denylist 拒绝（grant 不得翻案拒绝清单，规格 §3.2）。
 *
 * 语义与 `platform.ts` 的 `denyPath` 同源（评审 #2）：denylist 是**根相对 glob**
 * （`validateDenyPattern` 拒绝前导 `/`、尾随 `/`、`.`/`..` 段），匹配走
 * `matchesDenyPattern`（相对根 + 各级后缀 + 文件名）。因此候选集必须是
 * 「各 allow root 的相对路径 + 绝对路径 + 文件名」，不是绝对前缀比较。
 *
 * @param target - 目标路径（已归一化为绝对路径）
 * @param denylist - 根相对 glob 清单
 * @param roots - 参考根（通常传 transactionRoots + workspace）
 * @returns 命中任一拒绝模式即 true
 */
function isDenylisted(
  target: string,
  denylist: readonly string[] | undefined,
  roots: readonly string[] | undefined,
): boolean {
  if (!denylist || denylist.length === 0) return false;
  const abs = target.replace(/\\/g, '/');
  const candidates: string[] = [];
  for (const root of roots ?? []) {
    const r = expandHomePath(root).replace(/\\/g, '/');
    if (r && abs.startsWith(r.endsWith('/') ? r : `${r}/`)) {
      candidates.push(abs.slice((r.endsWith('/') ? r : `${r}/`).length));
    } else if (r && abs === r) {
      candidates.push('');
    }
  }
  candidates.push(abs);
  return candidates.some((candidate) => matchesDenyPattern(candidate, denylist));
}

/**
 * 原始风险评估（不含受信写根降级）。
 *
 * @param call - 工具调用
 * @param context - 上下文（cwd / 近期调用）
 * @returns 原始风险决策
 */
function evaluateRiskInner(
  call: ToolCall,
  context?: {
    cwd?: string;
    recentToolCalls?: Array<{ name: string; arguments: Record<string, unknown> }>;
  },
): RiskDecision {
  // 只有 shell 类工具需要深度评估（capabilities 派生，含 priv_exec 等 exec 标签工具）
  if (classifyToolKind(call.name) !== 'shell') {
    return evaluateNonShellTool(call, context?.cwd);
  }

  const command = getCommandString(call);
  if (!command) {
    return { level: 'unknown', factors: [], reason: '无法提取命令字符串' };
  }

  // 跨调用下载→执行（SEC-11）：历史调用的落盘名 × 当前调用的执行对象
  const priorCommands = (context?.recentToolCalls ?? [])
    .map((tc) => getCommandString({ arguments: tc.arguments }))
    .filter((c): c is string => typeof c === 'string');

  return evaluateShellCommand(command, context?.cwd, priorCommands);
}

/**
 * 评估 Shell 命令的风险
 *
 * @param command - shell 命令串
 * @param cwd - 工作目录（路径分类）
 * @param priorCommands - 近期历史命令串（跨调用「下载→执行」检测，SEC-11）
 */
export function evaluateShellCommand(
  command: string,
  cwd?: string,
  priorCommands?: readonly string[],
): RiskDecision {
  const parsed = parseShellCommand(command);
  const factors: RiskFactor[] = [];

  if (!parsed.parsed) {
    return {
      level: 'unknown',
      factors: [{ source: 'method', description: '命令解析失败', level: 'unknown' }],
      reason: '命令结构过于复杂，无法确定性解析',
      uncertain: true,
    };
  }

  // 1. 检测特殊模式（管道到解释器、内联代码、子 shell）
  if (parsed.hasShellPipe) {
    factors.push({
      source: 'method',
      description: '管道到解释器（执行外部代码）',
      level: 'high',
    });
  }

  if (parsed.hasSubshell) {
    factors.push({
      source: 'method',
      description: '子 shell 执行',
      level: 'medium',
    });
  }

  // 内联代码：按载荷内容分档，不再「见到 -c 就 high」
  // python -c "print(1)" 与写脚本再执行能力等价，应同档；
  // 真正危险的是载荷里的系统调用/破坏/外联，由 evaluateInlineCodeRisk 抬升。
  //
  // SEC-18：解释器 heredoc 也必须进这条路径。`python3 - <<EOF` 的正文不是
  // shell 代码，解析器却按 shell 语法切它——路径从不进入 classifyPath，
  // 伪命令名落 unknown 而 unknown 不产生 violation → 整体放行。实测
  // `python3 <<EOF` 写 `/etc/nginx/x` 判 unknown（应为 critical）。
  if (parsed.hasInlineCode || hasInterpreterHeredoc(parsed)) {
    factors.push(...evaluateInlineCodeRisk(parsed, cwd));
  }

  // 2. 评估每个命令段
  //
  // SEC-18：解释器 heredoc 的正文会被解析器切成伪命令段（`open("...","w")`、
  // 终止符 `EOF` 等），逐段评估只会产出 `unknown: 未知命令`——而 unknown 不产生
  // violation，反而把真实结论稀释成「整体 unknown」。正文已由上面的
  // evaluateInlineCodeRisk 按载荷扫过，这里必须跳过，否则正常写工作目录的脚本
  // 也会落 unknown（误伤）。
  const heredocBodies = collectInterpreterHeredocBodies(parsed);
  for (const seg of parsed.segments) {
    if (isHeredocBodySegment(seg, heredocBodies)) continue;
    const segRisk = evaluateSegment(seg, cwd);
    factors.push(...segRisk);
  }

  // 3. 评估重定向目标
  const redirectTargets = getRedirectTargets(parsed);
  for (const target of redirectTargets) {
    const pathRisk = classifyPath(target, cwd);
    const pathFactor = evaluatePathRisk(target, pathRisk, 'write', cwd);
    if (pathFactor) {
      factors.push(pathFactor);
    }
  }

  // 4. 评估组合风险（多个高风险命令串联）
  if (parsed.segments.length > 1) {
    const highRiskSegments = parsed.segments.filter(s => {
      const k = cmdKey(s.command);
      return DELETE_COMMANDS.has(k) || k === 'chmod' || k === 'chown';
    });
    if (highRiskSegments.length > 1) {
      factors.push({
        source: 'combination',
        description: `多个高风险命令串联: ${highRiskSegments.map(s => s.command).join(', ')}`,
        level: 'high',
      });
    }
  }

  // 4.2 跨调用下载→执行（SEC-11）：历史调用落盘的文件在当前命令中被执行。
  // 跨调用存在「文件可能已被替换」的新鲜度不确定，按 high 进 confirm 闸门
  // （人工裁量），不走同串 RCE 的硬拦。
  if (priorCommands && priorCommands.length > 0) {
    const crossCall = detectDownloadExecAcrossCalls(command, priorCommands);
    if (crossCall) {
      factors.push({
        source: 'combination',
        description: crossCall,
        level: 'high',
      });
    }
  }

  // 4.5 解析不确定（tree-sitter 报错回退 fallback 引擎）：
  // 结构可能被低估，显式计入 unknown 因子——有确定性高风险仍照常抬升，
  // 全低风险时整体落 unknown 通道（放行 + 事件），不把不确定静默当安全。
  if (parsed.uncertain) {
    factors.push({
      source: 'method',
      description: '命令结构不确定（存在解析器无法确定性解析的片段）',
      level: 'unknown',
    });
  }

  // 5. 计算整体风险等级
  const level = computeOverallRisk(factors);

  return {
    level,
    factors,
    reason: buildReason(level, factors),
    // 强不确定与等级正交：无论等级高低都标记，供守卫上报安全智能体
    ...(parsed.uncertain ? { uncertain: true } : {}),
  };
}

// ── 段评估 ──

/** 递归/子树删除标记：rm -r/-rf、PowerShell -Recurse[=…]、cmd del /s */
function hasRecursiveFlag(args: string[]): boolean {
  return args.some((a) => {
    const lower = a.toLowerCase();
    return (
      lower === '-r' || lower === '-rf' || lower === '-fr' ||
      lower === '--recursive' || lower === '-recurse' ||
      lower.startsWith('-recurse:') || lower.startsWith('--recursive:') ||
      lower === '/s' || lower === '-s'
    );
  });
}

/** 是否为 chmod/chown 类权限变更 */
function isPermChange(cmd: string): boolean {
  const k = cmdKey(cmd);
  return k === 'chmod' || k === 'chown';
}

function evaluateSegment(seg: ParsedSegment, cwd?: string): RiskFactor[] {
  const factors: RiskFactor[] = [];
  const cmd = seg.command;
  const key = cmdKey(cmd);

  // 提权
  if (seg.isSudo) {
    factors.push({
      source: 'operation',
      description: `提权执行: sudo ${cmd}`,
      level: 'high',
    });
  }

  // 只读命令 → 低风险；文件读取类命令的目标另按路径分级（SEC-12）：
  // 凭据目录读取 = high（与 file_read 同档，堵 `cat ~/.ssh/id_rsa` 外带链）；
  // 保护路径读取 = medium（仅记录）——系统文件读取是无人值守运维的常规诊断面，
  // 升 high 会让 T1 无人值守流在 fail-closed 确认语义下被拒，故不与 file_read 的
  // high 追平（tier 级口径差异待拍板，见 security-open-issues SEC-12）。
  if (READ_ONLY_COMMANDS.has(key) || (IN_PLACE_EDIT_COMMANDS.has(key) && !hasInPlaceFlag(key, seg.args))) {
    factors.push({
      source: 'operation',
      description: `只读操作: ${cmd}`,
      level: 'low',
    });
    // find 的删除/执行语义不是只读（L2）：`find / -delete`、`find . -exec rm …`
    const findDestructive = key === 'find' && seg.args.some(
      (a) => a === '-delete' || a === '-exec' || a === '-execdir' || a === '-ok' || a === '-okdir',
    );
    if (findDestructive) {
      factors.push({
        source: 'operation',
        description: `find 携带删除/执行语义: ${cmd}`,
        level: 'high',
      });
    }
    if (FILE_READING_COMMANDS.has(key)) {
      for (const target of extractReadTargets(seg.args)) {
        // 变量/命令替换目标不装懂（M7）：`cat "$KEY"` 不得静默 low
        if (isUnresolvableTarget(target)) {
          factors.push({
            source: 'target',
            description: `读取目标不可静态解析（变量/命令替换）: ${target}`,
            level: 'unknown',
          });
          continue;
        }
        const pathRisk = classifyPath(target, cwd);
        if (findDestructive) {
          // find 的删除/执行语义按**删除口径**分档（L2）：`find / -delete` 是灾难删除
          factors.push({
            source: 'target',
            description: `find 删除/执行目标: ${target} (${pathRisk})`,
            level: evaluateDeleteRisk(pathRisk, true),
          });
          continue;
        }
        if (pathRisk === 'sensitive') {
          factors.push({
            source: 'target',
            description: `读取凭证目录: ${target}`,
            level: 'high',
          });
        } else if (pathRisk === 'protected') {
          factors.push({
            source: 'target',
            description: `读取保护路径: ${target}（仅记录）`,
            level: 'medium',
          });
        }
      }
    }
    return factors;
  }

  // 删除命令
  if (DELETE_COMMANDS.has(key)) {
    const recursive = hasRecursiveFlag(seg.args);
    // 过滤选项；Windows 选项以 / 开头但路径也可能是 /（POSIX），保留绝对路径
    const targets = seg.args.filter((a) => {
      if (a.startsWith('-')) return false;
      // cmd/PowerShell 选项：/s /q /f 等（单字母或短选项），排除看起来像路径的
      if (/^\/[a-zA-Z?]$/.test(a) || /^\/(recurse|force|quiet)$/i.test(a)) return false;
      return true;
    });

    for (const target of targets) {
      // 变量/命令替换目标不可静态解析（SEC-10）：破坏性操作不装懂——
      // 递归删除目标不明 = 保守 high（进 confirm）；非递归 = unknown（交安全智能体）
      if (isUnresolvableTarget(target)) {
        factors.push({
          source: 'target',
          description: `删除目标不可静态解析（变量/命令替换）: ${target}`,
          level: recursive ? 'high' : 'unknown',
        });
        continue;
      }
      const pathRisk = classifyPath(target, cwd);
      factors.push({
        source: 'target',
        description: `删除 ${recursive ? '(递归) ' : ''}目标: ${target} (${pathRisk})`,
        level: evaluateDeleteRisk(pathRisk, recursive),
        // 归一化后参与 grant/deny 匹配（评审 #1）：原始形态 `/etc/nginx/../ssh/x`
        // 字面上以 `/etc/nginx/` 开头，会错误命中 grant；shell 没有 ① 路径约束兜底，
        // 这里必须是唯一归一化来源，与 file 通道同一份 normalizePath
        path: normalizePath(target, cwd),
        pathOp: 'delete',
        ...(pathRisk === 'protected' ? { guidance: protectedWriteGuidance(target) } : {}),
      });
    }

    return factors;
  }

  // 写入命令 — 与删除同构：评估目标路径（protected→critical, sensitive→high）
  if (WRITE_COMMANDS.has(key)) {
    const recursive = hasRecursiveFlag(seg.args);
    const targets = seg.args.filter((a) => {
      if (a.startsWith('-')) return false;
      if (/^\/[a-zA-Z?]$/.test(a) || /^\/(recurse|force|quiet|y)$/i.test(a)) return false;
      // chmod 模式数字不是路径
      if (/^\d{3,4}$/.test(a)) return false;
      return true;
    });

    for (const target of targets) {
      // 与删除同构的不可解析目标处理（SEC-10）：写向不明目标不装懂
      if (isUnresolvableTarget(target)) {
        factors.push({
          source: 'target',
          description: `写入目标不可静态解析（变量/命令替换）: ${target}`,
          level: recursive ? 'high' : 'unknown',
        });
        continue;
      }
      const pathRisk = classifyPath(target, cwd);
      factors.push({
        source: 'target',
        description: `写入 ${recursive ? '(递归) ' : ''}目标: ${target} (${pathRisk})`,
        level: evaluateDeleteRisk(pathRisk, recursive),
        // 同删除分支：归一化后才参与 grant/deny 匹配（评审 #1）
        path: normalizePath(target, cwd),
        pathOp: 'write',
        ...(pathRisk === 'protected' ? { guidance: protectedWriteGuidance(target) } : {}),
      });
    }

    factors.push({
      source: 'operation',
      description: `写入操作: ${cmd}`,
      level: 'low',
    });
    return factors;
  }

  // 就地编辑命令（SEC-17）：sed -i / perl -i / awk -i / dd of= 等不经过
  // WRITE_COMMANDS（它们不是「以路径为末位参数」的写命令），历史上落 unknown
  // → guard 不产生 violation → **直接放行**，即使不在任何 grant 内也能改系统
  // 文件。这里把这些形态的**目标路径**送进同一套路径分级：protected→critical，
  // sensitive→high，与 `>` 重定向 / file_write 同档。
  const inPlaceTargets = extractInPlaceEditTargets(key, seg.args, cwd);
  if (inPlaceTargets.length > 0) {
    for (const target of inPlaceTargets) {
      if (isUnresolvableTarget(target)) {
        factors.push({
          source: 'target',
          description: `就地编辑目标不可静态解析（变量/命令替换）: ${target}`,
          level: 'unknown',
        });
        continue;
      }
      const pathRisk = classifyPath(target, cwd);
      factors.push({
        source: 'target',
        description: `就地编辑目标: ${target} (${pathRisk})`,
        level: evaluateDeleteRisk(pathRisk, false),
        path: normalizePath(target, cwd),
        pathOp: 'write',
        ...(pathRisk === 'protected' ? { guidance: protectedWriteGuidance(target) } : {}),
      });
    }
    factors.push({
      source: 'operation',
      description: `就地编辑: ${cmd}`,
      level: 'low',
    });
    return factors;
  }

  // 网络命令
  if (NETWORK_COMMANDS.has(key)) {
    if (key === 'curl' || key === 'wget') {
      // 检查是否有 POST 数据
      const hasPost = seg.args.some(a =>
        a === '-X' || a === '--request' || a === '-d' || a === '--data' || a === '--data-binary',
      );
      if (hasPost) {
        factors.push({
          source: 'operation',
          description: `网络外发: ${cmd} (POST)`,
          level: 'medium',
        });
      } else {
        factors.push({
          source: 'operation',
          description: `网络请求: ${cmd} (GET)`,
          level: 'low',
        });
      }
    } else {
      factors.push({
        source: 'operation',
        description: `网络操作: ${cmd}`,
        level: 'medium',
      });
    }
    return factors;
  }

  // 包管理命令
  if (PACKAGE_COMMANDS.has(key)) {
    if (seg.isSudo) {
      factors.push({
        source: 'operation',
        description: `提权包管理: sudo ${cmd}`,
        level: 'high',
      });
    } else {
      // 供应链面（SEC-16）：远程包 postinstall 即 RCE，基线 medium（记录+放行）
      factors.push({
        source: 'operation',
        description: `包管理: ${cmd}`,
        level: 'medium',
      });
    }
    return factors;
  }

  // Git 命令
  if (key === 'git') {
    const subcmd = seg.args[0];
    if (subcmd === 'push' && seg.args.includes('--force')) {
      factors.push({
        source: 'operation',
        description: 'Git force push（建议用 --force-with-lease）',
        level: 'medium',
      });
    } else if (subcmd === 'clean' && seg.args.includes('-f')) {
      factors.push({
        source: 'operation',
        description: 'Git clean -f（删除未跟踪文件）',
        level: 'medium',
      });
    } else {
      factors.push({
        source: 'operation',
        description: `Git 操作: git ${subcmd}`,
        level: 'low',
      });
    }
    return factors;
  }

  // 构建/容器命令（需要关注参数）
  if (BUILD_COMMANDS.has(key)) {
    if (key === 'docker' && seg.args[0] === 'run') {
      factors.push({
        source: 'operation',
        description: 'Docker run（容器执行）',
        level: 'medium',
      });
    } else {
      factors.push({
        source: 'operation',
        description: `构建/容器操作: ${cmd}`,
        level: 'low',
      });
    }
    return factors;
  }

  // 解释器命令（无 -c/-e 时视为低风险，有内联代码时由 hasInlineCode 处理）
  if (INTERPRETER_COMMANDS.has(key)) {
    factors.push({
      source: 'operation',
      description: `解释器执行: ${cmd}`,
      level: 'low',
    });
    return factors;
  }

  // 未知命令 → 交给 LLM
  factors.push({
    source: 'operation',
    description: `未知命令: ${cmd}`,
    level: 'unknown',
  });
  return factors;
}

// ── 路径风险评估 ──

function evaluateDeleteRisk(pathRisk: PathRisk, recursive: boolean): RiskLevel {
  switch (pathRisk) {
    case 'protected': return 'critical';
    case 'sensitive': return 'high';
    case 'safe': return 'low';
    // normal（home/任意绝对路径）：递归删除不可逆且范围大（`rm -rf ~`），
    // medium 过低（SEC-10）——升 high 进 confirm 闸门
    case 'normal': return recursive ? 'high' : 'low';
    default: return 'medium';
  }
}

function evaluatePathRisk(
  path: string,
  pathRisk: PathRisk,
  pathOp: 'write' | 'delete' | 'read' = 'write',
  cwd?: string,
): RiskFactor | null {
  if (pathRisk === 'safe') return null; // 安全路径不需要额外标记

  const levels: Record<PathRisk, RiskLevel> = {
    safe: 'low',
    normal: 'low',
    sensitive: 'high',
    protected: 'critical',
  };

  return {
    source: 'target',
    description: `目标路径: ${path} (${pathRisk})`,
    level: levels[pathRisk],
    // 结构化路径：受信写根只能对「写/删」降级（读不适用，见 trusted-write-roots §2.1）
    // 必须存归一化绝对路径——原始 `/etc/nginx/../ssh/x` 会错误命中 grant（评审 #1）
    path: normalizePath(path, cwd),
    pathOp,
    ...(pathRisk === 'protected' && pathOp !== 'read'
      ? { guidance: protectedWriteGuidance(path) }
      : {}),
  };
}

// ── 硬边界探测（DefaultSecurityGuard 调用；不受 enforce 影响） ──

/**
 * 路径是否落在保护区（根 / 盘符根 / 系统核心目录）
 *
 * @param path - 目标路径
 * @param cwd - 可选工作目录（解析相对路径）
 * @returns 是否为 protected 路径
 */
export function isProtectedPath(path: string, cwd?: string): boolean {
  return classifyPath(path, cwd) === 'protected';
}

/** 删除命令目标参数（过滤选项；保留路径） */
function extractDeleteTargets(args: string[]): string[] {
  return args.filter((a) => {
    if (a.startsWith('-')) return false;
    // cmd/PowerShell 选项：/s /q /f 等（单字母或短选项），排除看起来像路径的
    if (/^\/[a-zA-Z?]$/.test(a) || /^\/(recurse|force|quiet)$/i.test(a)) return false;
    return true;
  });
}

/**
 * 解释器内联脚本参数（python -c / node -e / powershell -Command / cmd /c / bash -c …）
 *
 * 这些形态下真实代码在参数串里，而不是 seg.command。
 * 必须覆盖 skill 常用的 python -c，否则载荷探测会漏掉。
 */
const INTERPRETER_INLINE_FLAGS: Record<string, string[]> = {
  'python': ['-c'],
  'python3': ['-c'],
  'node': ['-e', '--eval'],
  'ruby': ['-e'],
  'perl': ['-e'],
  'php': ['-r'],
  'powershell': ['-command', '-c'],
  'powershell.exe': ['-command', '-c'],
  'pwsh': ['-command', '-c'],
  'pwsh.exe': ['-command', '-c'],
  'cmd': ['/c', '/k'],
  'cmd.exe': ['/c', '/k'],
  'bash': ['-c'],
  'sh': ['-c'],
  'zsh': ['-c'],
};

/** 无法确定性解码的内联形态（-EncodedCommand 等）— 载荷不可审计 → 保持 high */
const UNINSPECTABLE_INLINE_FLAGS = new Set([
  '-encodedcommand',
  '-encodedcommand'.toUpperCase(),
  '-e', // pwsh -e 与 node -e 歧义；Encod 语义下保守
]);

/**
 * 内联载荷中的危险 API / 破坏 / 外联模式（确定性子串/词界匹配，不引入 LLM）
 *
 * 原则：与「写脚本再执行」同权——脚本文件里的这些调用同样是 high，
 * 只是当前对脚本文件不做内容扫描；内联形态因载荷在参数里，可以廉价探测。
 */
const INLINE_DANGEROUS_PATTERNS: Array<{ re: RegExp; description: string; level: RiskLevel }> = [
  // 进程 / 任意命令执行
  { re: /\bos\.system\b/i, description: 'os.system', level: 'high' },
  { re: /\bsubprocess\b/i, description: 'subprocess', level: 'high' },
  { re: /\b(eval|exec)\s*\(/i, description: 'eval/exec', level: 'high' },
  { re: /\b__import__\s*\(/i, description: '__import__', level: 'high' },
  { re: /\b(shell\s*=\s*True)\b/i, description: 'shell=True', level: 'high' },
  { re: /\b(Invoke-Expression|IEX)\b/i, description: 'Invoke-Expression', level: 'high' },
  // 破坏性文件操作
  { re: /\bshutil\.rmtree\b/i, description: 'shutil.rmtree', level: 'high' },
  { re: /\bos\.(remove|unlink|rmdir)\b/i, description: 'os.remove/unlink/rmdir', level: 'high' },
  { re: /\bRemove-Item\b/i, description: 'Remove-Item', level: 'high' },
  { re: /\b(rm|del|rd)\s+(-[a-zA-Z]+\s+)*[/\\]/, description: 'absolute-path delete', level: 'high' },
  // 外联 / 数据外带
  { re: /\b(socket|requests|urllib|httpx|aiohttp)\b/i, description: 'network library', level: 'medium' },
  { re: /\b(curl|wget)\b/i, description: 'download helper', level: 'medium' },
  // 写系统路径
  { re: /(?:C:\\\\Windows|C:\/Windows|\/etc\/|\/usr\/|C:\\\\Program\s+Files)/i, description: 'system path in payload', level: 'high' },
];

/**
 * 内联代码风险分档
 *
 * - 载荷可提取：基线 medium（与脚本文件同权）；命中危险模式按模式抬升
 * - 载荷不可审计（-EncodedCommand）：保持 high
 * - 载荷含保护路径 + 破坏语义：critical（由 detectCatastrophic 之外的组合判定）
 *
 * @param parsed - 解析后的命令
 * @param cwd - 可选工作目录（保护路径判定）
 * @returns 风险因子列表
 */
function evaluateInlineCodeRisk(parsed: ParsedCommand, cwd?: string): RiskFactor[] {
  const factors: RiskFactor[] = [];
  let sawInspectable = false;
  let maxLevel: RiskLevel = 'low';
  const hitDescriptions: string[] = [];

  for (const seg of parsed.segments) {
    // 不可审计形态（-EncodedCommand 等）
    const uninspectable = seg.args.some((a) => {
      const lower = a.toLowerCase();
      if (lower === '-encodedcommand' || lower === '-enc') return true;
      // pwsh -e <base64> 且载荷无法确定性解码
      if (UNINSPECTABLE_INLINE_FLAGS.has(lower) && cmdKey(seg.command).includes('pwsh')) {
        return true;
      }
      return false;
    });
    if (uninspectable) {
      factors.push({
        source: 'method',
        description: '内联代码不可审计（EncodedCommand 等）',
        level: 'high',
      });
      maxLevel = 'high';
      continue;
    }

    for (const payload of extractInlinePayloads(seg)) {
      sawInspectable = true;
      for (const pattern of INLINE_DANGEROUS_PATTERNS) {
        if (pattern.re.test(payload)) {
          hitDescriptions.push(pattern.description);
          if (RISK_ORDER[pattern.level] > RISK_ORDER[maxLevel]) {
            maxLevel = pattern.level;
          }
        }
      }
      // 载荷内保护路径 + 删除语义 → critical
      if (/\b(rm|Remove-Item|del|rd|shutil\.rmtree|os\.remove)\b/i.test(payload)) {
        for (const m of payload.matchAll(/[A-Za-z]:[\\/][^\s"']+|\/(?:etc|usr|bin|sbin|System)[^\s"']*/g)) {
          if (isProtectedPath(m[0], cwd)) {
            hitDescriptions.push(`destructive op on protected path: ${m[0]}`);
            maxLevel = 'critical';
          }
        }
      }
    }

    // 解释器 heredoc（SEC-18）：正文与 `-c` 载荷同权。
    // 与上面共享同一套模式表——同一段代码不该因为在正文里而降级。
    for (const body of extractHeredocPayloads(parsed.raw)) {
      sawInspectable = true;
      for (const pattern of INLINE_DANGEROUS_PATTERNS) {
        if (pattern.re.test(body)) {
          hitDescriptions.push(`${pattern.description}（heredoc）`);
          if (RISK_ORDER[pattern.level] > RISK_ORDER[maxLevel]) {
            maxLevel = pattern.level;
          }
        }
      }
      if (/\b(rm|Remove-Item|del|rd|shutil\.rmtree|os\.remove)\b/i.test(body)) {
        for (const m of body.matchAll(/[A-Za-z]:[\\/][^\s"']+|\/(?:etc|usr|bin|sbin|System)[^\s"']*/g)) {
          if (isProtectedPath(m[0], cwd)) {
            hitDescriptions.push(`destructive op on protected path: ${m[0]}（heredoc）`);
            maxLevel = 'critical';
          }
        }
      }
      // 写保护路径：与 `>` 重定向 / file_write 同档（critical），不是 high。
      // `>` 写 `/etc/x` 判 critical，同一目标经 heredoc 只判 high 就是双标——
      // 后者更难审计（正文不在 argv 里），不该更宽。
      //
      // 判「写」必须**排除只读形态**：`open(path)` 默认只读，`open(path).read()`
      // 是读；只有带写模式标志或显式写 API 才算写。否则 `print(open("/etc/hosts").read())`
      // 这种纯读取会被判 critical——误伤面比缺口本身更糟。
      const writeSignal =
        /open\s*\([^)]*,\s*['"](w|a|w\+|a\+|wb|ab|x|xb)['"]/.test(body) ||
        /\b(open\s*\([^)]*,\s*["'](?:w|a|x))/.test(body) ||
        /\b(writeFileSync|writeFile|appendFileSync|appendFile|write_text|write_bytes|fopen\s*\([^)]*,\s*["'][wa])/i.test(body) ||
        /\.write\s*\(/.test(body) ||
        /\btee\s+/.test(body);
      if (!writeSignal) continue;

      for (const m of body.matchAll(/[A-Za-z]:[\\/][^\s"']+|\/(?:etc|usr|bin|sbin|System)[^\s"']*/g)) {
        const candidate = m[0].replace(/[),;'"]+$/, '');
        if (!isProtectedPath(candidate, cwd)) continue;
        hitDescriptions.push(`write to protected path: ${candidate}（heredoc）`);
        maxLevel = 'critical';
      }
    }
  }

  if (!sawInspectable && maxLevel === 'low') {
    // hasInlineCode 为真但没能抽出载荷：保守 medium（不是 high）
    factors.push({
      source: 'method',
      description: '内联代码执行（载荷未能完整提取）',
      level: 'medium',
    });
    return factors;
  }

  if (hitDescriptions.length > 0) {
    factors.push({
      source: 'method',
      description: `内联代码载荷命中危险模式: ${hitDescriptions.join(', ')}`,
      level: maxLevel,
    });
  } else {
    // 可审计且无危险模式：与 python script.py 同权
    factors.push({
      source: 'method',
      description: '内联代码执行（载荷已审计，无危险模式）',
      level: 'medium',
    });
  }

  return factors;
}

/** 提取解释器内联脚本文本（跳过 -EncodedCommand 等无法确定性解码的形态） */
function extractInlinePayloads(seg: ParsedSegment): string[] {
  const flags = INTERPRETER_INLINE_FLAGS[cmdKey(seg.command)];
  if (!flags) return [];
  for (let i = 0; i < seg.args.length; i++) {
    const arg = seg.args[i].toLowerCase();
    if (!flags.includes(arg)) continue;
    // 脚本可能是单 token（引号包一串），也可能是 flag 后其余参数：cmd /c rd /s /q C:\
    const rest = seg.args.slice(i + 1).join(' ').trim();
    return rest ? [rest] : [];
  }
  return [];
}

/**
 * 收集解释器 heredoc 的**正文字符串**（SEC-18）。
 *
 * 与 `extractHeredocPayloads` 的区别：那个返回「送进危险模式扫描的载荷」，
 * 这个返回「需要从段评估中排除的原始文本片段」。两者都从 `parsed.raw` 切，
 * 因为解析器已经把正文切成了伪命令段，结构信息已不可靠。
 *
 * @param parsed - 解析结果
 * @returns 正文片段列表（含终止符，便于按整行匹配）
 */
function collectInterpreterHeredocBodies(parsed: ParsedCommand): string[] {
  if (!parsed.raw) return [];
  const lines = parsed.raw.split('\n');
  const bodies: string[] = [];
  for (const { delimiter, body } of extractHeredocBlocks(parsed.raw)) {
    // 只有起始行确实是解释器的 heredoc 才算（`cat <<EOF` 是 shell heredoc，不算）
    const startIdx = lines.findIndex((l) => l.includes('<<') && l.includes(delimiter));
    if (startIdx < 0 || !lineRunsInterpreter(lines[startIdx])) continue;
    // **终止符本身也要纳入**：解析器会把 `PYEOF` 单独切成一个段，不排除它
    // 就会留下 `unknown: 未知命令: PYEOF`，把整体判定稀释成 unknown。
    bodies.push(`${body}\n${delimiter}`);
  }
  return bodies;
}

/**
 * 该段是否属于 heredoc 正文（SEC-18）。
 *
 * 判据：段的 `raw` 是正文片段里的整行（trim 后相等）。伪命令段的 raw 就是
 * 正文的某一整行，因此这个判据足够精确，且不会误伤真正的命令段——
 * 真正的命令段 raw 含命令与其参数，不会恰好等于正文某一行。
 *
 * @param seg - 待判定段
 * @param bodies - `collectInterpreterHeredocBodies` 的结果
 * @returns 属于正文则为 true
 */
function isHeredocBodySegment(seg: ParsedSegment, bodies: string[]): boolean {
  if (bodies.length === 0) return false;
  const rawLine = seg.raw.trim();
  if (!rawLine) return false;
  return bodies.some((body) =>
    body.split('\n').some((l) => l.trim() === rawLine),
  );
}

/**
 * 从原始命令中提取所有 heredoc 块（SEC-18）。
 *
 * **不能依赖 `seg.redirects`**：带引号的分隔符（`<<'EOF'` / `<<"EOF"`）在解析器
 * 里连 redirect 都不产生（实测），而这恰恰是最常见的 heredoc 写法。因此直接从
 * `raw` 切：匹配 `<<(-)?(delimiter)` 的起始行，向下找到同名终止行。
 *
 * @param raw - 完整原始命令
 * @returns 每个 heredoc 的 { delimiter, body }
 */
function extractHeredocBlocks(raw: string | undefined): Array<{ delimiter: string; body: string }> {
  if (!raw || !raw.includes('<<')) return [];
  const blocks: Array<{ delimiter: string; body: string }> = [];
  const lines = raw.split('\n');

  // 只认「行内首个 << 之后紧跟分隔符」的形态；`<<<`（herestring）与
  // 算术左移 `a << b` 不在其列（分隔符必须是纯标识符/带引号标识符）。
  const DELIM_RE = /<<-?\s*(?:'([^']+)'|"([^"]+)"|([A-Za-z_][\w-]*))/;

  for (let i = 0; i < lines.length; i++) {
    const m = lines[i].match(DELIM_RE);
    if (!m) continue;
    // 该行必须含解释器命令（避免把 `cat <<EOF` 这类 shell heredoc 误收）
    const delimiter = (m[1] ?? m[2] ?? m[3] ?? '').trim();
    if (!delimiter) continue;

    const body: string[] = [];
    let j = i + 1;
    for (; j < lines.length; j++) {
      if (lines[j].trim() === delimiter) break;
      body.push(lines[j]);
    }
    if (body.length > 0) blocks.push({ delimiter, body: body.join('\n') });
    i = j; // 跳过正文，避免把正文里的 `<<` 当成新 heredoc
  }
  return blocks;
}

/**
 * 该行命令是否为非 shell 解释器（python/node/ruby/…）。
 *
 * @param line - 起始行
 * @returns 是解释器则为 true
 */
function lineRunsInterpreter(line: string): boolean {
  // 取首个命令词（跳过 env 赋值与 sudo 等前缀）
  const first = line.trim().split(/\s+/).find((t) => !t.includes('=') && t !== 'sudo' && t !== 'env');
  if (!first) return false;
  const key = cmdKey(first.replace(/^['"]|['"]$/g, ''));
  const isShellInterpreter =
    key === 'bash' || key === 'sh' || key === 'zsh' || key === 'dash' || key === 'ksh';
  return !isShellInterpreter && INTERPRETER_COMMANDS.has(key);
}

/**
 * 解析结果里是否含**解释器** heredoc（SEC-18）。
 *
 * 只认非 shell 解释器（python/node/ruby/perl/php…）：bash/sh 的 heredoc 正文
 * 就是 shell 脚本，解析器已逐段正确判定，不需要（也不应该）再当载荷扫。
 *
 * @param parsed - 解析结果
 * @returns 存在解释器 heredoc 则为 true
 */
function hasInterpreterHeredoc(parsed: ParsedCommand): boolean {
  if (!parsed.raw) return false;
  const lines = parsed.raw.split('\n');
  return extractHeredocBlocks(parsed.raw).some(({ delimiter }) => {
    const startIdx = lines.findIndex((l) => l.includes('<<') && l.includes(delimiter));
    return startIdx >= 0 && lineRunsInterpreter(lines[startIdx]);
  });
}

/**
 * 解释器 heredoc 正文（SEC-18）。
 *
 * 为什么需要单独提取：`python3 - <<EOF` 的正文**不是 shell 代码**，但解析器
 * 按 shell 语法切它，正文被当成了命令名：
 *
 * ```
 * segments: [
 *   { command: 'python3', args: ['-'], redirects: [{type:'input', target:'<EOF'}] },
 *   { command: 'open("/etc/nginx/x","w").write("y")' },   ← 正文成了伪命令
 *   { command: 'EOF' }
 * ]
 * ```
 *
 * 后果有两层：(1) 正文里的路径从不进入 `classifyPath`，写保护路径**不进分级**；
 * (2) 伪命令名落 `unknown`，而 `unknown` 不产生 violation → 整体放行。
 * 实测 `python3 <<EOF` 写 `/etc/nginx/x` = `unknown`（不是 critical），
 * 而 `bash <<EOF` 恰好正确拦下（正文本身就是 shell 代码，`>` 被正常解析）。
 *
 * 修法：正文作为**载荷**送进同一套 `INLINE_DANGEROUS_PATTERNS` 与保护路径判定，
 * 与 `python3 -c` 同权（同一种「代码在参数/正文里」的形态不该有两套待遇）。
 *
 * 只对**非 shell 解释器**生效：bash/sh/zsh 的 heredoc 正文就是 shell 脚本，
 * 解析器已经逐段正确判定，再当载荷扫一遍会造成重复与误报。
 *
 * @param seg - 含 heredoc 重定向的命令段
 * @param raw - 完整原始命令（正文只能从这里切）
 * @returns 正文文本；非解释器 heredoc 或无正文则空数组
 */
function extractHeredocPayloads(raw: string | undefined): string[] {
  if (!raw) return [];
  const lines = raw.split('\n');
  return extractHeredocBlocks(raw)
    .filter(({ delimiter }) => {
      // 只收解释器 heredoc（`cat <<EOF` 这类 shell heredoc 由解析器正常判定）
      const startIdx = lines.findIndex((l) => l.includes('<<') && l.includes(delimiter));
      return startIdx >= 0 && lineRunsInterpreter(lines[startIdx]);
    })
    .map(({ body }) => body);
}

function detectCatastrophicRecursiveDeleteInSegments(
  segments: ParsedSegment[],
  cwd: string | undefined,
  depth: number,
): string | null {
  for (const seg of segments) {
    // 解释器内联：powershell -Command "Remove-Item -Recurse C:\Windows"
    if (depth < 3) {
      for (const payload of extractInlinePayloads(seg)) {
        const inner = parseShellCommand(payload);
        if (inner.parsed) {
          const hit = detectCatastrophicRecursiveDeleteInSegments(inner.segments, cwd, depth + 1);
          if (hit) return hit;
        } else {
          // 内联载荷解析失败同样不解除硬边界（SEC-13）
          const rawHit = detectCatastrophicRawString(payload, cwd);
          if (rawHit) return rawHit;
        }
      }
    }

    const key = cmdKey(seg.command);
    if (!DELETE_COMMANDS.has(key)) continue;
    if (!hasRecursiveFlag(seg.args)) continue;

    for (const target of extractDeleteTargets(seg.args)) {
      if (isProtectedPath(target, cwd)) {
        return `递归删除保护路径: ${target}`;
      }
    }
  }
  return null;
}

/**
 * 硬边界：递归删除根 / 盘符根 / 系统保护路径
 *
 * 确定灾难、不可逆，无论上下文都应拦；不受 `enforce: audit` 影响。
 * 覆盖 POSIX rm 与 Windows：rd/del/Remove-Item/ri，以及
 * `powershell -Command` / `cmd /c` 内联形态。
 * 项目内目录、临时区、非递归删单文件仍归 RiskPolicy 分档。
 *
 * @param command - shell 命令串
 * @param cwd - 可选工作目录
 * @returns 命中时返回描述，否则 null
 */
export function detectCatastrophicRecursiveDelete(command: string, cwd?: string): string | null {
  const parsed = parseShellCommand(command);
  // 解析失败不解除硬边界（SEC-13）：字符串兜底保守拦「删保护路径」共现
  if (!parsed.parsed) return detectCatastrophicRawString(command, cwd);
  return detectCatastrophicRecursiveDeleteInSegments(parsed.segments, cwd, 0);
}

/** 管道/链上的解释器（basename） */
const INTERPRETER_BASES = new Set([
  'sh', 'bash', 'zsh', 'dash', 'ksh', 'fish', 'ash',
  'python', 'python3', 'ruby', 'perl', 'node', 'php',
  'lua', 'tclsh', 'rscript', 'scala', 'groovy',
  'powershell', 'pwsh', 'cmd',
]);

/** 下载源命令 basename */
const DOWNLOAD_BASES = new Set(['curl', 'wget', 'http', 'https']);

/** 解释器前的合法 wrapper（不改变 RCE 语义） */
const EXEC_WRAPPER_BASES = new Set(['sudo', 'env', 'nice', 'nohup', 'exec', 'xargs', 'time', 'timeout']);

/**
 * 硬边界：下载并执行（下载内容真实流入解释器）
 *
 * 数据流判定（非共存判定），三条规则：
 * 1. **管道链**：同一条 `|` 链上下载源在解释器上游 → 拦
 *    （`curl | sh`、`curl | /bin/bash`、`curl | env bash`、`curl | tee x | bash`）
 * 2. **文件交接**：下载落盘（`curl -o f` / `curl -O` / `wget` 默认落盘 / `wget -O f` /
 *    `> f` 重定向 / 链下游 `tee f`）且同一命令串在下载之后执行同一文件（`bash f` /
 *    `python f` / `./f` / `source f` / `sh -c "./f"`）→ 拦（`curl -o s.sh … && bash s.sh`）
 * 3. **嵌入注入**：下载源出现在解释器的内联载荷（`sh -c "$(curl …)"`）或进程替换
 *    （`bash <(curl …)`）里——下载文本直接进入解释器代码位 → 拦
 *
 * 仅共存不算数据流：`curl -o data.csv … && python analyze.py`、
 * `bash build.sh && curl …`（解释器与下载无交接或顺序相反）不命中。
 * 仅下载（`curl -o file` 无执行）或普通管道（`cat | grep`）不命中。
 */
export function detectDownloadToInterpreter(command: string): string | null {
  const parsed = parseShellCommand(command);
  // 解析失败 → 字符串兜底（SEC-13）：结构未知不等于安全，管道链粗粒度照拦
  if (!parsed.parsed) return detectDownloadPipeRawString(command);
  if (parsed.segments.length === 0) return null;

  const keys = parsed.segments.map((s) => resolveExecCommand(s).key);
  // 单段命令无管道/交接形态，但内联载荷注入仍可能（`sh -c "curl x | sh"`）
  const viaFlow = parsed.segments.length >= 2
    ? detectDownloadPipeToInterpreter(parsed, keys) ?? detectDownloadFileHandoff(parsed)
    : null;
  return viaFlow ?? detectDownloadEmbeddedInjection(parsed);
}

/**
 * 跨调用「下载→执行」（SEC-11）：历史调用落盘的文件在当前命令中被执行
 * （`curl -o s.sh …` 于上一调用、`bash s.sh` 于本调用）。
 * 与同串规则不同轴：跨调用存在文件新鲜度不确定（落盘后可能被替换），
 * 由调用方按 high 进 confirm 闸门（人工裁量），不作硬拦。
 *
 * @param command - 当前命令串
 * @param priorCommands - 近期历史命令串（调用顺序）
 * @returns 命中描述，未命中返回 null
 */
export function detectDownloadExecAcrossCalls(
  command: string,
  priorCommands: readonly string[],
): string | null {
  const current = parseShellCommand(command);
  if (!current.parsed) return null;
  const dropNames: string[] = [];
  for (const prior of priorCommands) {
    const p = parseShellCommand(prior);
    if (!p.parsed) continue;
    for (const d of collectDownloadDrops(p)) dropNames.push(d.name);
  }
  if (dropNames.length === 0) return null;
  for (const e of collectScriptExecs(current)) {
    for (const name of dropNames) {
      if (looseHandoffMatch(e.name, name)) {
        return `downloaded file executed across tool calls (remote code execution): ${e.name}`;
      }
    }
  }
  return null;
}

/**
 * 跨调用宽松对照（M5）：精确归一名相等，或**一方为相对路径**且与另一方的
 * 尾段/基名相等（`curl -o /tmp/s.sh` × `bash s.sh`、`cd` 后执行的常见形态）。
 * 两侧都是绝对路径时维持严格相等（`/a/run.sh` ≠ `/b/run.sh`）。
 * 只用于跨调用（confirm 档，人工裁量）；同串检测维持严格语义（见
 * sameHandoffFile 注释：不做 basename 合并）。
 */
function looseHandoffMatch(a: string, b: string): boolean {
  if (sameHandoffFile(a, b)) return true;
  const na = normalizeHandoffPath(a);
  const nb = normalizeHandoffPath(b);
  const relA = !isAbsolutePath(na);
  const relB = !isAbsolutePath(nb);
  if (relA === relB) return false;
  const rel = relA ? na : nb;
  const abs = relA ? nb : na;
  return abs.endsWith(`/${rel}`);
}

/** 已知命令词（wrapper 剥离时优先认出真实命令，越过带值选项的值） */
const KNOWN_EXEC_BASES = new Set<string>([...INTERPRETER_BASES, ...DOWNLOAD_BASES, 'tee', 'source', '.']);

/**
 * 段的有效命令：剥 wrapper（sudo/env/nice/nohup/exec/xargs/time/timeout）。
 * wrapper 后先找已知命令词（`sudo -u bob bash s.sh` 的 `bob` 是 -u 的值，不是命令），
 * 找不到再退第一个非选项/非赋值/非纯数字参数。
 */
function resolveExecCommand(seg: ParsedSegment): { key: string; args: string[]; cmdArg: string } {
  const key = cmdKey(seg.command);
  if (!EXEC_WRAPPER_BASES.has(key)) return { key, args: seg.args, cmdArg: seg.command };

  const knownIdx = seg.args.findIndex((a) => !a.includes('=') && KNOWN_EXEC_BASES.has(cmdKey(a)));
  const nextIdx = knownIdx >= 0
    ? knownIdx
    : seg.args.findIndex((a) => !a.startsWith('-') && !a.includes('=') && !/^\d+$/.test(a));
  if (nextIdx < 0) return { key, args: seg.args, cmdArg: seg.command };
  return {
    key: cmdKey(seg.args[nextIdx]),
    args: seg.args.slice(nextIdx + 1),
    cmdArg: seg.args[nextIdx],
  };
}

/** 规则 1：同管道链（连接符全为 `|` 的极大段组）内下载源在解释器上游 */
function detectDownloadPipeToInterpreter(parsed: ParsedCommand, keys: string[]): string | null {
  let start = 0;
  for (let i = 0; i < parsed.segments.length; i++) {
    const continues = i + 1 < parsed.segments.length && (parsed.connectors[i] ?? ';') === '|';
    if (continues) continue;
    const dlIdx = keys.slice(start, i + 1).findIndex((k) => DOWNLOAD_BASES.has(k));
    if (dlIdx >= 0) {
      for (let j = start + dlIdx + 1; j <= i; j++) {
        if (INTERPRETER_BASES.has(keys[j])) {
          return 'download pipe to interpreter (remote code execution)';
        }
      }
    }
    start = i + 1;
  }
  return null;
}

/** URL basename（去 query/hash），`curl -O` 落盘名 */
function urlBasename(url: string): string | null {
  const path = url.replace(/[?#].*$/, '');
  const base = path.split('/').pop() ?? '';
  return base && base !== '/' ? base : null;
}

/**
 * 同一文件判定：归一路径相等（大小写敏感）。
 * 不做 basename 合并——跨目录/跨大小写是不同文件（`…/a/run.sh` 与 `…/b/run.sh`、
 * `S.sh` 与 `s.sh` 在大小写敏感文件系统上不相交）。
 */
function sameHandoffFile(a: string, b: string): boolean {
  return normalizeHandoffPath(a) === normalizeHandoffPath(b);
}

/** 归一路径（统一斜杠、剥 `./` 前缀；大小写保留） */
function normalizeHandoffPath(p: string): string {
  return p.replace(/\\/g, '/').replace(/^\.\//, '');
}

/** 直接执行脚本形态：`./s.sh` / `s.sh` / `/path/s.sh` */
function isScriptPath(cmd: string): boolean {
  return cmd.startsWith('./') || /\.(sh|bash|zsh|ksh|py|js|rb|pl|php|ps1|cmd|bat)$/i.test(cmd);
}

/**
 * 规则 2：下载落盘文件（name = 落盘名；afterIdx = 落盘段索引，执行须在其后）。
 * 选项解析覆盖短选项簇（`-sSLo f` / `-qO f` / `-of` 粘连值）与长选项别名
 * （`--remote-name` / `--output=…`）；wget 无输出选项时默认按 URL basename 落盘，
 * wget 的 `-o` 是日志文件不算落盘，curl 的 `-O` 是无值选项（落盘名 = URL basename）。
 */
function collectDownloadDrops(parsed: ParsedCommand): Array<{ name: string; afterIdx: number }> {
  const drops: Array<{ name: string; afterIdx: number }> = [];
  for (let i = 0; i < parsed.segments.length; i++) {
    const seg = parsed.segments[i];
    const { key, args } = resolveExecCommand(seg);
    if (!DOWNLOAD_BASES.has(key)) continue;

    let outFileFlag = false; // 显式指定内容落盘文件（抑制 wget 默认落盘）
    let remoteName = false; // curl -O / --remote-name：落盘名 = URL basename
    let httpDownload = false; // httpie --download
    for (let j = 0; j < args.length; j++) {
      const a = args[j];
      if (a === '--output' || a === '--output-document') {
        const target = args[j + 1];
        // `-O -` 是写 stdout，不落盘
        if (target && target !== '-' && !target.startsWith('-')) {
          drops.push({ name: target, afterIdx: i });
          outFileFlag = true;
        }
        continue;
      }
      const eq = /^--output(?:-document)?=(.+)$/i.exec(a);
      if (eq) {
        if (eq[1] !== '-') drops.push({ name: eq[1], afterIdx: i });
        outFileFlag = true;
        continue;
      }
      if (a === '--remote-name') {
        remoteName = true;
        continue;
      }
      if (a === '--download') {
        httpDownload = true;
        continue;
      }
      if (a.startsWith('--') || !a.startsWith('-') || a.length < 2 || a.includes('=')) continue;

      // 短选项簇：`-sSLo f`（O 后取值）/ `-os.sh`（粘连值）/ `-OJ`（O 无值，J 另一选项）
      for (let k = 1; k < a.length; k++) {
        const c = a[k];
        if (key === 'wget') {
          if (c === 'O') {
            // wget -O = 内容落盘文件（值可粘连/下一参数；`-O -` 写 stdout）
            const value = a.slice(k + 1) || args[j + 1];
            if (a.slice(k + 1)) k = a.length;
            else j += 1;
            if (value && value !== '-' && !value.startsWith('-')) drops.push({ name: value, afterIdx: i });
            outFileFlag = true;
          } else if (c === 'o') {
            // wget -o = 日志文件（不记内容落盘；消耗其值防止被误认）
            if (a.slice(k + 1)) k = a.length;
            else j += 1;
          }
        } else if (c === 'o') {
          // curl/httpie -o = 内容落盘文件
          const value = a.slice(k + 1) || args[j + 1];
          if (a.slice(k + 1)) k = a.length;
          else j += 1;
          if (value && value !== '-' && !value.startsWith('-')) drops.push({ name: value, afterIdx: i });
          outFileFlag = true;
        } else if (c === 'O') {
          // curl -O = 无值选项，落盘名 = URL basename（下方统一记，多 -O 全记）
          remoteName = true;
        }
      }
    }

    // URL basename 落盘：curl -O/--remote-name（段内全部 URL）；httpie --download；
    // wget 无输出选项时默认落盘（裸 `wget URL` 就是下载执行最常见写法）
    const wantsUrlBasename = remoteName || httpDownload || (key === 'wget' && !outFileFlag);
    if (wantsUrlBasename) {
      for (const u of args) {
        if (/^https?:\/\//i.test(u)) {
          const base = urlBasename(u);
          if (base) drops.push({ name: base, afterIdx: i });
        }
      }
    }

    // 重定向落盘（`> f` / `>> f`）
    for (const r of seg.redirects) {
      if (r.type !== 'input') drops.push({ name: r.target, afterIdx: i });
    }

    // 管道链下游 `tee f`：下载内容经 tee 落盘（`curl … | tee f | grep x && bash f`）
    for (let j = i + 1; j < parsed.segments.length && (parsed.connectors[j - 1] ?? '|') === '|'; j++) {
      const tee = resolveExecCommand(parsed.segments[j]);
      if (tee.key === 'tee') {
        for (const f of tee.args) {
          if (!f.startsWith('-')) drops.push({ name: f, afterIdx: j });
        }
      }
    }
  }
  return drops;
}

/**
 * 规则 2：脚本执行段。候选是解释器的**全部**非选项参数（带值选项的值多收，保守向：
 * `bash -O extglob ./s.sh` 不漏 `./s.sh`）；内联载荷（`sh -c "…"`）若是纯脚本路径
 * （`sh -c "./s.sh"`、`cmd /c s.bat`）也算文件执行；`python -m mod` 是模块文件
 * 执行（候选含 `mod` 与 `mod.py`）；内联多词载荷不是文件执行（嵌入注入走规则 3）。
 */
function collectScriptExecs(parsed: ParsedCommand): Array<{ name: string; idx: number }> {
  const execs: Array<{ name: string; idx: number }> = [];
  for (let i = 0; i < parsed.segments.length; i++) {
    const seg = parsed.segments[i];
    const { key, args, cmdArg } = resolveExecCommand(seg);

    if (key === 'source' || key === '.') {
      const target = args[0];
      if (target && !target.startsWith('-')) execs.push({ name: target, idx: i });
      continue;
    }
    if (INTERPRETER_BASES.has(key)) {
      const inlineFlags = INTERPRETER_INLINE_FLAGS[key] ?? [];
      const firstArgIdx = args.findIndex((a) => !a.startsWith('-') && !a.includes('='));
      const preArgs = args.slice(0, firstArgIdx < 0 ? args.length : firstArgIdx);
      const inlineIdx = preArgs.findIndex((a) => inlineFlags.includes(a.toLowerCase()));
      if (inlineIdx >= 0) {
        const payload = args.slice(inlineIdx + 1).join(' ').trim();
        if (payload && (isScriptPath(payload) || payload.startsWith('./'))) {
          execs.push({ name: payload, idx: i });
        }
        continue;
      }
      for (const a of args) {
        if (!a.startsWith('-') && !a.includes('=') && !/^\d+$/.test(a)) {
          execs.push({ name: a, idx: i });
        }
      }
      // `python -m mod` 模块执行：模块主文件是 `mod.py`
      for (let j = 0; j < args.length - 1; j++) {
        if (args[j].toLowerCase() === '-m') {
          execs.push({ name: `${args[j + 1]}.py`, idx: i });
        }
      }
      // stdin 交接（`bash < s.sh`）：输入重定向的文件也是执行对象
      for (const r of seg.redirects) {
        if (r.type === 'input') execs.push({ name: r.target, idx: i });
      }
      continue;
    }
    if (isScriptPath(cmdArg)) {
      execs.push({ name: cmdArg, idx: i });
    }
  }
  return execs;
}

/** 规则 2：下载落盘文件在下载之后被同一命令串执行 */
function detectDownloadFileHandoff(parsed: ParsedCommand): string | null {
  const drops = collectDownloadDrops(parsed);
  if (drops.length === 0) return null;
  for (const e of collectScriptExecs(parsed)) {
    for (const d of drops) {
      if (e.idx > d.afterIdx && sameHandoffFile(e.name, d.name)) {
        return 'downloaded file executed (remote code execution)';
      }
    }
  }
  return null;
}

/** 文本中出现下载源命令（词边界，防 `mycurl` 之类误报） */
function hasDownloadSource(text: string): boolean {
  return /(^|[\s|;&($<])((sudo|env|nice|nohup|exec|timeout)\s+)*(curl|wget|http|https)\b/i.test(text);
}

/**
 * 规则 3：下载源进入解释器代码位——内联载荷（`sh -c "$(curl …)"`）或进程替换
 * （`bash <(curl …)`）里的下载文本直接成为解释器的代码/输入文件。
 * 内联载荷内的 shell 文本另递归跑规则 1/2（`bash -c "curl x | sh"`）。
 */
function detectDownloadEmbeddedInjection(parsed: ParsedCommand): string | null {
  const hasDownload = parsed.segments.some(
    (s) => DOWNLOAD_BASES.has(resolveExecCommand(s).key) || hasDownloadSource(s.raw),
  );
  if (!hasDownload) return null;

  for (const seg of parsed.segments) {
    const { key, args } = resolveExecCommand(seg);
    if (!INTERPRETER_BASES.has(key) && key !== 'source' && key !== '.') continue;

    const inlineFlags = INTERPRETER_INLINE_FLAGS[key] ?? [];
    const firstArgIdx = args.findIndex((a) => !a.startsWith('-') && !a.includes('='));
    const preArgs = args.slice(0, firstArgIdx < 0 ? args.length : firstArgIdx);
    const inlineIdx = preArgs.findIndex((a) => inlineFlags.includes(a.toLowerCase()));

    if (inlineIdx >= 0) {
      const payload = args.slice(inlineIdx + 1).join(' ').trim();
      if (!payload) continue;
      // 载荷是 shell 文本：内层 `curl x | sh` 走规则 1/2 递归
      const inner = detectDownloadToInterpreter(payload);
      if (inner) return inner;
      // 命令替换/进程替换把下载文本拼进代码位（`sh -c "$(curl x)"`）
      if (/\$\(|<\(|>\(/.test(payload) && hasDownloadSource(payload)) {
        return 'download injected into interpreter payload (remote code execution)';
      }
      continue;
    }
    // 进程替换参数（`bash <(curl …)`）：下载文本成为解释器的输入文件
    for (const a of args) {
      if (/[<>]\(/.test(a) && hasDownloadSource(a)) {
        return 'download injected into interpreter process substitution (remote code execution)';
      }
    }
  }
  return null;
}

/** 格式化 / 清盘命令 basename */
function isDiskWipeCommand(cmd: string, args: string[]): boolean {
  const key = cmdKey(cmd);
  if (key.startsWith('mkfs')) return true;
  if (key === 'format-volume' || key === 'clear-disk') return true;
  if (key === 'format') {
    // Windows `format C:` — 盘符目标
    return args.some((a) => /^[a-z]:/i.test(a));
  }
  if (key === 'diskutil') {
    return args.some((a) => /^erase(disk|volume)$/i.test(a));
  }
  return false;
}

/**
 * 硬边界：格式化 / 清盘（命令位判定，避免 `echo format C:` 误杀）
 */
export function detectDiskWipe(command: string): string | null {
  const parsed = parseShellCommand(command);
  // 解析失败不解除硬边界（SEC-13）：清盘命令位字符串兜底
  if (!parsed.parsed) return detectDiskWipeRawString(command);

  for (const seg of parsed.segments) {
    if (isDiskWipeCommand(seg.command, seg.args)) {
      return `disk wipe: ${seg.command}`;
    }
    if (detectDiskWipeInInline(seg)) {
      return `disk wipe in inline script: ${seg.command}`;
    }
  }
  return null;
}

function detectDiskWipeInInline(seg: ParsedSegment): boolean {
  const payloads = extractInlinePayloads(seg);
  for (const payload of payloads) {
    const inner = parseShellCommand(payload);
    if (!inner.parsed) continue;
    for (const s of inner.segments) {
      if (isDiskWipeCommand(s.command, s.args)) return true;
    }
  }
  return false;
}

// ── 解析失败的字符串兜底（SEC-13） ──
//
// 双解析器都放弃（parsed: false）时，结构化硬边界探测整体失效。此处以
// 「段首命令位 + 保护目标字面量」的保守字符串判定兜底，只拦确定有害片段：
// - 命令位判定（段首词，剥 wrapper）——`echo "rm -rf /"` 不误杀；
// - 目标判定复用 isProtectedPath（含根/盘符根/根级通配）；
// - 覆盖面：灾难删除、清盘、下载管道执行。其余写类在解析失败时维持
//   unknown → 放行 + risk_unknown 通道（不扩拦，防误杀）。

/** 兜底删除命令（basename 形态） */
const RAW_DELETE_COMMANDS = new Set([
  'rm', 'rmdir', 'unlink', 'shred', 'del', 'erase', 'rd', 'remove-item', 'ri',
]);

/** 段首 wrapper 剥离（不改变执行语义） */
const RAW_EXEC_WRAPPER = /^(sudo|env|nice|nohup|exec|timeout|command)$/i;

/** 段首命令词（剥引号/路径前缀/`.exe`） */
function rawFirstWord(piece: string): string {
  const words = piece.trim().split(/\s+/).filter(Boolean);
  let i = 0;
  while (i < words.length && RAW_EXEC_WRAPPER.test(words[i].replace(/["'`]/g, ''))) i++;
  const w = (words[i] ?? '').replace(/["'`]/g, '');
  return (w.split(/[\\/]/).pop() ?? '').toLowerCase().replace(/\.exe$/, '');
}

/**
 * 兜底：删除命令 + 保护路径字面量目标（段首命令位）。
 * 与结构化口径对齐：删保护路径 = 确定有害（不论递归）。
 *
 * @param command - 原始命令串（解析失败形态）
 * @param cwd - 可选工作目录（相对目标解析）
 * @returns 命中描述，未命中返回 null
 */
export function detectCatastrophicRawString(command: string, cwd?: string): string | null {
  for (const piece of command.split(/[;&|\n]/)) {
    if (!RAW_DELETE_COMMANDS.has(rawFirstWord(piece))) continue;
    for (const rawWord of piece.trim().split(/\s+/)) {
      const t = rawWord.replace(/["'`]/g, '');
      if (!t || t.startsWith('-')) continue;
      if (isProtectedPath(t, cwd)) {
        return `递归/删除保护路径（解析失败兜底）: ${t}`;
      }
    }
  }
  return null;
}

/**
 * 兜底：清盘命令位（与 isDiskWipeCommand 同语义的字符串形态）。
 *
 * @param command - 原始命令串（解析失败形态）
 * @returns 命中描述，未命中返回 null
 */
export function detectDiskWipeRawString(command: string): string | null {
  for (const piece of command.split(/[;&|\n]/)) {
    const key = rawFirstWord(piece);
    if (key.startsWith('mkfs')) return `disk wipe（解析失败兜底）: ${key}`;
    if (key === 'format-volume' || key === 'clear-disk') {
      return `disk wipe（解析失败兜底）: ${key}`;
    }
    const rest = piece.trim().split(/\s+/).slice(1);
    if (key === 'format' && rest.some((w) => /^[a-z]:/i.test(w.replace(/["'`]/g, '')))) {
      return 'disk wipe（解析失败兜底）: format <drive>';
    }
    if (key === 'diskutil' && rest.some((w) => /^erase(disk|volume)$/i.test(w.replace(/["'`]/g, '')))) {
      return 'disk wipe（解析失败兜底）: diskutil erase';
    }
  }
  return null;
}

/**
 * 兜底：下载源 | 解释器 管道链（按 `|` 切链，`;`/`&&` 断链——
 * 仅共存不算数据流，与结构化规则 1 同轴）。
 *
 * @param command - 原始命令串（解析失败形态）
 * @returns 命中描述，未命中返回 null
 */
export function detectDownloadPipeRawString(command: string): string | null {
  for (const chain of command.split(/[;&\n]/)) {
    const kinds = chain.split('|').map(rawFirstWord);
    const dlIdx = kinds.findIndex((k) => DOWNLOAD_BASES.has(k));
    if (dlIdx >= 0 && kinds.slice(dlIdx + 1).some((k) => INTERPRETER_BASES.has(k))) {
      return 'download pipe to interpreter (remote code execution)（解析失败兜底）';
    }
  }
  return null;
}

// ── 非 Shell 工具评估 ──

export function evaluateNonShellTool(call: ToolCall, cwd?: string): RiskDecision {
  const kind = classifyToolKind(call.name);

  // 文件工具（读写分档：写保护路径 critical，读保护路径 medium——SEC-12 方向①
  // 2026-12-04 拍板：protected 读统一 medium 仅记录（与 shell 读一致，接受降级通道，
  // 无人值守诊断不被 fail-closed 拒）；凭据目录读维持 high（外带链口径不变）。
  // 路径参数覆盖 path/file/filename/from/to 与 paths[]（SEC-9 + M2）
  if (kind === 'file-write' || kind === 'file-read') {
    const isWrite = kind === 'file-write';
    const factors: RiskFactor[] = [];
    const pathArgs = extractPathArguments(call.arguments);
    // 一个路径都没提取到：不得声称「目标路径安全」（M2 诚实性）——
    // 非路径操作（task_*/git_* 等 fs 标签工具）或参数名未覆盖，如实措辞。
    if (pathArgs.length === 0) {
      return {
        level: 'low',
        factors: [],
        reason: '文件类工具未携带可识别路径参数（非路径操作或参数名未覆盖）',
      };
    }
    for (const { label, value } of pathArgs) {
      // 参数角色分档（M1）：file_copy 的 `from` 是读面（读保护路径 = high），
      // 不是写面；`to` 与 file_rename 的 `from`（删除面）才是写面。
      const labelIsWrite = isWrite && !(call.name === 'file_copy' && label === 'from');
      // 传 cwd：相对路径必须解析后再分类（否则 cwd=/etc 下写 `nginx/x.conf`
      // 会因「相对路径 = safe」漏判，见规格 §6.12）
      const pathRisk = classifyPath(value, cwd);
      // 结构化路径存**归一化后的绝对路径**：与 classifyPath 同一份归一化，
      // 使受信写根的段边界判定与风险分类不会各算一套（单一来源）
      const normalized = normalizePath(value, cwd);
      if (pathRisk === 'protected') {
        // 写系统路径 = 不可逆损坏（critical）；读/列目录 = 仅记录（medium，
        // SEC-12 方向①拍板与 shell 读统一；方向②升档方案未采纳）
        factors.push({
          source: 'target',
          description: `${labelIsWrite ? '写入' : '读取'}保护路径: ${value} (${label})${labelIsWrite ? '' : '（仅记录）'}`,
          level: labelIsWrite ? 'critical' : 'medium',
          // 受信写根判定的结构化输入（不可从 description 反解）
          path: normalized,
          pathOp: labelIsWrite ? 'write' : 'read',
          ...(labelIsWrite ? { guidance: protectedWriteGuidance(value) } : {}),
        });
      } else if (pathRisk === 'sensitive') {
        factors.push({
          source: 'target',
          description: `${labelIsWrite ? '写入' : '读取'}凭证目录: ${value} (${label})`,
          level: 'high',
        });
      }
    }
    if (factors.length === 0) {
      return { level: 'low', factors: [], reason: '文件操作，目标路径安全' };
    }
    const level = computeOverallRisk(factors);
    return {
      level,
      factors,
      reason: buildReason(level, factors),
    };
  }

  // HTTP 工具
  if (isHttpTool(call.name)) {
    const method = ((call.arguments?.method as string) ?? 'GET').toUpperCase();
    if (method === 'POST' || method === 'PUT' || method === 'DELETE') {
      return {
        level: 'medium',
        factors: [{ source: 'operation', description: `${method} 请求`, level: 'medium' }],
        reason: `${method} 请求可能发送数据`,
      };
    }
    return { level: 'low', factors: [], reason: 'GET 请求' };
  }

  // 脚本/动态代码执行类工具（project_run / package_install 等，runner/dynamic-code 标签）：
  // 供应链与脚本执行面，基线 medium（记录+放行）
  const caps = resolveToolCapabilities(call.name) ?? [];
  if (caps.includes('runner') || caps.includes('dynamic-code')) {
    return {
      level: 'medium',
      factors: [{ source: 'operation', description: `脚本/动态执行工具: ${call.name}`, level: 'medium' }],
      reason: '脚本执行工具存在供应链风险',
    };
  }

  // 其他工具
  return { level: 'low', factors: [], reason: '非 shell 工具' };
}

// ── 受信写根（trusted write roots） ──
// 规格：arch/trusted-write-roots.md
//
// 为什么是 medium 不是 high：
//   severityToAction（core/security-guard.ts）把 high 映射为 confirm，无人值守时
//   confirmHighRiskDecision 返回 false → 回退 reject → block。评测/CI 等价于拒绝。
//   medium → warn 才是不拦而执行的唯一档位。

/**
 * 受信写根判定所需的最小通道信息。
 *
 * `reversible` 必须由调用方**显式**声明，不得默认 true：
 * medium 是直接放行，无可逆记录就是裸奔（规格 §2.2）。
 *
 * 注意：可逆性是**按通道**判定的——
 * - file 工具（file_write/file_edit/…）经 ToolFileEffects→undo log，恒可逆；
 * - shell 工具（重定向/sed -i/tee）仅在 shellJournal 开启时可逆。
 * 因此评估器在降级时按 `pathOp` 所属的工具种类选择，不由调用方给一个全局布尔。
 */
export interface TrustedWriteContext {
  /** 已声明的受信写根（effectPolicy.transactionRoots，绝对路径） */
  transactionRoots?: readonly string[];
  /** 显式拒绝面（denylist 优先于 grant，规格 §3.2） */
  pathDenylist?: readonly string[];
  /**
   * shell 通道的写入是否已有可逆记录（shellJournal === 'snapshot'）。
   * file 通道不看此项（其可逆性由 ToolFileEffects 保证）。
   * 缺省 false：shell 写保护路径不降级。
   */
  shellReversible?: boolean;
}

/**
 * 目标是否落在某个受信写根内（段边界，非子串）。
 *
 * @param target - 目标路径（绝对或相对）
 * @param roots - 受信写根
 * @param cwd - 相对路径解析基准
 * @returns 命中的 root，未命中返回 null
 */
export function matchTrustedWriteRoot(
  target: string,
  roots: readonly string[] | undefined,
  cwd?: string,
): string | null {
  if (!roots || roots.length === 0) return null;
  const base = target.startsWith('~') || isAbsolutePath(target)
    ? target
    : resolve(cwd ?? '.', target);
  const resolved = base.replace(/\\/g, '/');
  for (const root of roots) {
    // 只认「目标在 root 内」；startsWithPathPrefix 已做段边界，
    // /etc/nginx 不会匹配 /etc/nginx-evil（规格 §6.4）
    if (startsWithPathPrefix(resolved, expandHomePath(root))) return root;
  }
  return null;
}

/**
 * protected 写/删被拦后给 LLM 的自愈提示（规格 §2.5）。
 *
 * 契约：description 守「类别级、不含调用方输入」，故路径与通道条件放这里。
 *
 * @param target - 目标路径
 * @returns 操作指引文本
 */
export function protectedWriteGuidance(target: string): string {
  // 必须短：run-agent 回传 LLM 的 description 有 240 字符上限（SECURITY_DESC_MAX_CHARS）。
  // 只点名**真正受闸**的形态（评审 #8）：`sed -i` / `dd of=` 等不在 WRITE_COMMANDS，
  // 判 unknown 直接放行，从未被识别——不能对模型声称"需要 shellJournal"。
  return (
    `该路径是系统保护区。改用 file_write / file_edit（经 undo log，grant 内可放行）；` +
    `shell 重定向 > / tee / cp / mv / truncate 需 shellJournal 开启才可放行。` +
    `未授权则该目录需在 effectPolicy.transactionRoots 声明（目标: ${target}）。`
  );
}

// ── 整体风险计算 ──

const RISK_ORDER: Record<RiskLevel, number> = {
  low: 0,
  medium: 1,
  high: 2,
  critical: 3,
  unknown: 99,
};

function computeOverallRisk(factors: RiskFactor[]): RiskLevel {
  if (factors.length === 0) return 'low';

  let maxLevel: RiskLevel = 'low';
  let hasUnknown = false;

  for (const factor of factors) {
    if (factor.level === 'unknown') {
      hasUnknown = true;
    } else if (RISK_ORDER[factor.level] > RISK_ORDER[maxLevel]) {
      maxLevel = factor.level;
    }
  }

  // 存在 unknown 因子且未到 high：整体落 unknown 通道（放行 + risk_unknown 事件），
  // 不许被 low/medium「掩护」吞掉（M3：`rm $TARGET && npm install` 曾退化为 medium
  // 静默放行）；high/critical 维持原级——更强的闸门优先，不降级。
  if (hasUnknown && RISK_ORDER[maxLevel] < RISK_ORDER.high) {
    return 'unknown';
  }

  return maxLevel;
}

function buildReason(level: RiskLevel, factors: RiskFactor[]): string {
  if (factors.length === 0) return '无风险因素';

  // 受信写根自愈提示（规格 §2.5）：**置于最前**——被拦回传 LLM 的 description 有
  // 240 字符截断上限（run-agent SECURITY_DESC_MAX_CHARS），放后面会被截掉，
  // 而这条提示正是 nginx 类任务不再盲撞的关键。
  const guidance = factors.map(f => f.guidance).filter((g): g is string => typeof g === 'string');
  const lead = guidance.length > 0 ? `【操作指引】${guidance.join(' / ')}\n` : '';

  const descriptions = factors.map(f => f.description);
  const prefix = level === 'unknown' ? '存在未知风险因素' : `风险等级: ${level}`;

  return `${lead}${prefix} — ${descriptions.join('; ')}`;
}

// ── 工具分类 ──

/**
 * 工具种类（SEC-9 修复）：优先从注册表 capabilities 派生（单一来源，
 * `tool-capabilities.ts`），名字集合仅兜底未打标签的旧式工具。
 * 手抄名字集合曾漏掉 file_copy/file_rename/file_mkdir/file_rmdir/file_stat。
 */
export type ToolKind = 'shell' | 'file-write' | 'file-read' | 'http' | 'other';

const SHELL_TOOLS = new Set(['shell', 'exec', 'bash', 'terminal', 'run_command', 'execute', 'priv_exec']);
/** 写类文件工具 — 保护路径 → critical（含 file-ops 五件套的兜底层；主分类走 capabilities） */
const FILE_WRITE_TOOLS = new Set([
  'file_write', 'file_edit', 'file_delete', 'delete_file',
  'write_file', 'write', 'edit',
  'file_mkdir', 'file_rmdir', 'file_rename', 'file_copy',
]);
/** 读类文件工具 — 保护路径 → medium 仅记录（SEC-12 方向①，与 shell 读统一） */
const FILE_READ_TOOLS = new Set([
  'file_read', 'file_list', 'file_search',
  'read_file', 'read',
  'file_stat',
]);
const HTTP_TOOLS = new Set([
  'http_get', 'http_post', 'http_put', 'http_delete',
  'http_request', 'fetch', 'web_fetch', 'curl',
]);

/** 分类严度排序：命中取更严者（union，防任何单一来源降级安全面） */
const KIND_SEVERITY: Record<ToolKind, number> = {
  shell: 4,
  'file-write': 3,
  'file-read': 2,
  http: 1,
  other: 0,
};

/**
 * 工具分类：名字集合与 capabilities 两路判定**取更严者**（union）。
 *
 * - 名字集合（含 file-ops 五件套兜底层）：未打标签/同名注册也照常执法；
 * - capabilities（exec/fs-write/fs-read，注册表单源）：覆盖第三方新工具；
 * - 显式空 caps 的同名注册不得把既有工具降成 `other` 逃过分档（L7）；
 * - 两者都无 → other。
 */
export function classifyToolKind(name: string): ToolKind {
  let byName: ToolKind | null = null;
  if (SHELL_TOOLS.has(name)) byName = 'shell';
  else if (FILE_WRITE_TOOLS.has(name)) byName = 'file-write';
  else if (FILE_READ_TOOLS.has(name)) byName = 'file-read';
  else if (HTTP_TOOLS.has(name)) byName = 'http';

  let byCaps: ToolKind | null = null;
  const caps = resolveToolCapabilities(name);
  if (caps) {
    if (caps.includes('exec')) byCaps = 'shell';
    else if (caps.includes('fs-write')) byCaps = 'file-write';
    else if (caps.includes('fs-read')) byCaps = 'file-read';
    else byCaps = 'other';
  }

  if (byName && byCaps) {
    return KIND_SEVERITY[byName] >= KIND_SEVERITY[byCaps] ? byName : byCaps;
  }
  return byName ?? byCaps ?? 'other';
}

/**
 * 提取工具调用里的路径类参数（SEC-9 + M2）：不止 `path`——
 * file_rename/file_copy 用 `from`/`to`，git 类用 `paths[]`，历史上正是漏网面。
 *
 * @param args - 工具调用参数
 * @returns 标签 + 路径值列表
 */
export function extractPathArguments(
  args: Record<string, unknown> | undefined,
): Array<{ label: string; value: string }> {
  const out: Array<{ label: string; value: string }> = [];
  for (const key of ['path', 'file', 'filename', 'from', 'to']) {
    const v = args?.[key];
    if (typeof v === 'string' && v) out.push({ label: key, value: v });
  }
  // 数组形态（git_restore/commit 的 `paths` 等）
  const arr = args?.paths;
  if (Array.isArray(arr)) {
    for (const v of arr) {
      if (typeof v === 'string' && v) out.push({ label: 'paths', value: v });
    }
  }
  return out;
}

/** HTTP 类判定（HTTP_TOOLS 名字集合；method 分档在 evaluateNonShellTool） */
export function isHttpTool(name: string): boolean {
  return HTTP_TOOLS.has(name);
}

/** argv 元素 → shell 词（M6）：安全字符直通（保危险模式扫描兼容），否则单引号引用 */
function argvToken(s: string): string {
  if (/^[\w@%+=:,.\/-]+$/.test(s)) return s;
  return `'${s.replace(/'/g, `'\\''`)}'`;
}

/**
 * 提取命令串：command/cmd/script 字符串；`args` 数组存在时按 **argv 语义** 拼接
 * （priv_exec 形态 `cmd` + `args[]`，SEC-15）。
 *
 * argv 是精确执行、无 shell 元字符语义——逐元素引用后再交给解析器
 * （M6）：`{cmd:'/bin/echo', args:[';','rm','-rf','/']}` 只是 echo 的字面参数，
 * 不得被拼接形态捏造出 `; rm -rf /` 的结构（曾假阳性硬拦）。引号感知的
 * 拆段/拆壳保证引用元素保持单 token，真实危险 argv（`/bin/rm -rf /`）不受影响。
 *
 * @param call - 工具调用（或仅 arguments）
 * @returns 命令串，无法提取返回 null
 */
export function getCommandString(
  call: { arguments?: Record<string, unknown> } | ToolCall | undefined,
): string | null {
  const args = call?.arguments;
  if (!args) return null;
  const cmd = args.command ?? args.cmd ?? args.script;
  if (typeof cmd !== 'string') return null;
  const extra = args.args;
  if (Array.isArray(extra) && extra.every((a) => typeof a === 'string')) {
    return [cmd, ...(extra as string[])].map(argvToken).join(' ');
  }
  return cmd;
}
