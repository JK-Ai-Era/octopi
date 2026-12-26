/**
 * script.ts — 定时任务前置脚本（script gate）执行器（arch/jobs.md 附录 A）
 *
 * 触发：JobService.fireInner 在 ensureSession 之前调用。
 * 机制：spawn + shell:false（等价 execFile，不经 shell 解释）；cwd 限定在 job 的
 * workspace 根内（词法 + realpath 双检）；环境变量走 scrubEnv 白名单（宿主密钥不外泄）；
 * 超时树杀；stdout/stderr 全量落盘（≤ maxOutputBytes）并截出注入片段。
 */

import { spawn } from 'node:child_process';
import {
  mkdirSync,
  readdirSync,
  realpathSync,
  statSync,
  unlinkSync,
  writeFileSync,
} from 'node:fs';
import { basename, dirname, join, resolve, sep } from 'node:path';
import { restrictToOwner } from '../../../file-mode.js';
import {
  killProcessTree,
  scrubEnv,
} from '../../extension/execution-environment/process-isolation.js';
import {
  JOB_SCRIPT_DEFAULT_MAX_OUTPUT_BYTES,
  JOB_SCRIPT_DEFAULT_TIMEOUT_MS,
  JOB_SCRIPT_HARD_MAX_OUTPUT_BYTES,
  scriptCwdProblem,
  type JobScriptSpec,
} from './types.js';

export interface RunJobScriptOptions {
  /** 本次 run id（输出文件名 = <runId>.log；也作为 OCTOPI_JOB_RUN_ID 传入脚本） */
  runId: string;
  /** 该任务所属 agent 的 workspace 根（绝对路径） */
  workspaceRoot: string;
  /** 全量输出落盘目录（jobs/output） */
  outputDir: string;
}

export interface JobScriptResult {
  /** 退出码；null = 被信号终止 / spawn 失败 / 超时 */
  exitCode: number | null;
  timedOut: boolean;
  /** 前端拼接后的 stdout 文本（≤ maxOutputBytes；是否被截断看 stdoutTruncated，标记附在落盘文件） */
  stdout: string;
  stdoutTruncated: boolean;
  /** stderr 片段（≤ 2KB 字节，供 run.error 展示；不注入 prompt） */
  stderr: string;
  durationMs: number;
  /** 全量输出（stdout + stderr）落盘路径；无输出时为空串 */
  outputPath: string;
  /** 超时 / spawn 失败等原因 */
  error?: string;
}

/** stderr 片段上限（字节） */
const STDERR_CAP_BYTES = 2048;

/** jobs/output 目录保留的最近输出文件数（超出按 mtime 删最旧；1min 任务不至于堆爆磁盘） */
const OUTPUT_KEEP_FILES = 500;

/**
 * 按 UTF-8 字节数截断（不切坏多字节字符）。
 *
 * @param input - 原字符串
 * @param maxBytes - 字节上限
 * @returns 截断后的字符串（未超限原样返回）
 */
export function truncateUtf8(input: string, maxBytes: number): string {
  if (Buffer.byteLength(input, 'utf8') <= maxBytes) return input;
  let out = '';
  let used = 0;
  for (const ch of input) {
    const len = Buffer.byteLength(ch, 'utf8');
    if (used + len > maxBytes) break;
    out += ch;
    used += len;
  }
  return out;
}

/**
 * 最近存在祖先的 realpath + 余下路径拼回（路径可能尚不存在：叶子由 spawn 报 ENOENT）。
 *
 * @param target - 绝对路径
 * @returns 真实路径；根都不可解析时 null
 */
function realPathOfExisting(target: string): string | null {
  let cur = target;
  const rest: string[] = [];
  for (;;) {
    try {
      const real = realpathSync(cur);
      return rest.length > 0 ? join(real, ...rest.reverse()) : real;
    } catch {
      // 该段不存在：向上找祖先（只用于符号链接判定，不改变 spawn 的 cwd 语义）
      const parent = dirname(cur);
      if (parent === cur) return null;
      rest.push(basename(cur));
      cur = parent;
    }
  }
}

/**
 * 解析脚本工作目录并做 containment 校验（单源）：词法前缀 + realpath 双检
 * （workspace 内的 symlink 指向外部也算逃逸）。
 *
 * @param workspaceRoot - workspace 根（绝对路径）
 * @param cwd - 声明里的相对目录（可缺省）
 * @returns workspace 内的绝对路径
 * @throws 逃出 workspace / 声明非法时
 */
export function resolveScriptCwd(workspaceRoot: string, cwd?: string): string {
  const raw = (cwd ?? '').trim();
  if (raw) {
    const problem = scriptCwdProblem(raw);
    if (problem) throw new Error(`script_cwd_invalid: ${problem}`);
  }
  const root = resolve(workspaceRoot);
  const target = raw ? resolve(root, raw) : root;
  if (target !== root && !target.startsWith(root + sep)) {
    throw new Error(`script_cwd_escape: "${cwd ?? ''}" escapes the workspace`);
  }
  const realRoot = realPathOfExisting(root) ?? root;
  const realTarget = realPathOfExisting(target);
  if (realTarget && realTarget !== realRoot && !realTarget.startsWith(realRoot + sep)) {
    throw new Error(`script_cwd_escape: "${cwd ?? ''}" resolves outside the workspace (symlink)`);
  }
  return target;
}

/**
 * 脚本子进程环境：宿主 env 过 scrubEnv 白名单（deny-by-default，密钥不外泄），
 * 只额外强制放行 OCTOPI_JOB_RUN_ID。
 *
 * @param runId - 本次 run id
 */
function scriptEnv(runId: string): Record<string, string> {
  const fromHost: Record<string, string> = {};
  for (const [k, v] of Object.entries(process.env)) {
    if (typeof v === 'string') fromHost[k] = v;
  }
  return scrubEnv({ ...fromHost, OCTOPI_JOB_RUN_ID: runId }, { forceKeys: ['OCTOPI_JOB_RUN_ID'] });
}

/** 清理旧输出文件（best-effort：失败不影响本次写入；不静默吞证据——无副作用可观测） */
function pruneOutputDir(dir: string): void {
  try {
    const names = readdirSync(dir).filter((n) => n.endsWith('.log'));
    if (names.length <= OUTPUT_KEEP_FILES) return;
    const stats: Array<{ name: string; mtime: number }> = [];
    for (const name of names) {
      try {
        stats.push({ name, mtime: statSync(join(dir, name)).mtimeMs });
      } catch {
        // 文件在列举后被删：跳过（下一次清理会再扫）
      }
    }
    stats.sort((a, b) => b.mtime - a.mtime);
    for (const old of stats.slice(OUTPUT_KEEP_FILES)) {
      try {
        unlinkSync(join(dir, old.name));
      } catch {
        // 删除失败（权限/竞态）：留待下次清理，不影响当前 run 结局
      }
    }
  } catch {
    // 目录不可读：跳过清理
  }
}

function toBuf(chunk: unknown): Buffer {
  return Buffer.isBuffer(chunk) ? chunk : Buffer.from(String(chunk), 'utf8');
}

/**
 * 执行前置脚本（Promise 永不 reject：失败经 result.error / exitCode=null 表达）。
 *
 * @param script - 脚本声明
 * @param opts - run 上下文（workspace 根 / 输出目录 / runId）
 */
export function runJobScript(script: JobScriptSpec, opts: RunJobScriptOptions): Promise<JobScriptResult> {
  const timeoutMs = script.timeoutMs ?? JOB_SCRIPT_DEFAULT_TIMEOUT_MS;
  const maxOutputBytes = Math.min(
    script.maxOutputBytes ?? JOB_SCRIPT_DEFAULT_MAX_OUTPUT_BYTES,
    JOB_SCRIPT_HARD_MAX_OUTPUT_BYTES,
  );
  const startedAt = Date.now();

  return new Promise<JobScriptResult>((settle) => {
    let settled = false;
    let cwd: string;
    try {
      cwd = resolveScriptCwd(opts.workspaceRoot, script.cwd);
    } catch (err) {
      settle({
        exitCode: null,
        timedOut: false,
        stdout: '',
        stdoutTruncated: false,
        stderr: '',
        durationMs: Date.now() - startedAt,
        outputPath: '',
        error: err instanceof Error ? err.message : String(err),
      });
      return;
    }

    const stdoutChunks: Buffer[] = [];
    let stdoutBytes = 0;
    let stdoutTruncated = false;
    let stderrText = '';
    let timedOut = false;
    let spawnError: string | undefined;
    let timer: ReturnType<typeof setTimeout> | undefined;

    const child = spawn(script.command, script.args ?? [], {
      cwd,
      shell: false,
      stdio: ['ignore', 'pipe', 'pipe'],
      detached: process.platform !== 'win32',
      env: scriptEnv(opts.runId),
    });

    const finish = (exitCode: number | null, signal: NodeJS.Signals | null): void => {
      if (settled) return;
      settled = true;
      if (timer) clearTimeout(timer);

      const stdoutText = Buffer.concat(stdoutChunks).toString('utf8');
      const hasStderr = stderrText.trim().length > 0;
      let stored = stdoutTruncated
        ? `${stdoutText}\n…[truncated at ${maxOutputBytes} bytes]`
        : stdoutText;
      if (hasStderr) stored += `\n\n--- stderr ---\n${stderrText}`;

      let outputPath = '';
      if (stored.length > 0) {
        try {
          mkdirSync(opts.outputDir, { recursive: true, mode: 0o700 });
          restrictToOwner(opts.outputDir, 'dir');
          outputPath = join(opts.outputDir, `${opts.runId}.log`);
          writeFileSync(outputPath, stored, { encoding: 'utf8', mode: 0o600 });
          restrictToOwner(outputPath, 'file');
          pruneOutputDir(opts.outputDir);
        } catch (err) {
          // 落盘失败不掩盖脚本结局：outputPath 留空，错误进 error 供上层可见
          spawnError ??= `output_write_failed: ${err instanceof Error ? err.message : String(err)}`;
        }
      }

      let error: string | undefined = spawnError;
      if (!error) {
        if (timedOut) error = `script_timeout: killed after ${timeoutMs}ms`;
        else if (exitCode === null && signal) error = `script_killed: signal ${signal}`;
      }
      settle({
        exitCode,
        timedOut,
        stdout: stdoutText,
        stdoutTruncated,
        stderr: stderrText,
        durationMs: Date.now() - startedAt,
        outputPath,
        ...(error ? { error } : {}),
      });
    };

    child.stdout?.on('data', (chunk: unknown) => {
      const buf = toBuf(chunk);
      if (stdoutBytes >= maxOutputBytes) {
        stdoutTruncated = true;
        return;
      }
      const room = maxOutputBytes - stdoutBytes;
      if (buf.length > room) {
        stdoutChunks.push(buf.subarray(0, room));
        stdoutBytes += room;
        stdoutTruncated = true;
      } else {
        stdoutChunks.push(buf);
        stdoutBytes += buf.length;
      }
    });
    child.stderr?.on('data', (chunk: unknown) => {
      if (Buffer.byteLength(stderrText, 'utf8') >= STDERR_CAP_BYTES) return;
      stderrText = truncateUtf8(stderrText + toBuf(chunk).toString('utf8'), STDERR_CAP_BYTES);
    });
    child.on('error', (err: Error) => {
      spawnError = `script_spawn_failed: ${err.message}`;
      finish(null, null);
    });
    child.on('close', (code: number | null, signal: NodeJS.Signals | null) => {
      finish(code, signal);
    });

    timer = setTimeout(() => {
      timedOut = true;
      // 树杀：POSIX 走进程组（detached → setpgid）；失败兜底单进程 kill
      if (!killProcessTree(child)) child.kill('SIGKILL');
    }, timeoutMs);
    timer.unref?.();
  });
}
