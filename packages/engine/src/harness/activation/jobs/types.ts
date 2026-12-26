/**
 * Job — 置驱动主 Agent 定时任务（声明面）
 *
 * 见 arch/jobs.md。声明真源 = `~/.octopi/jobs/job-*.json`（一任务一文件）；
 * 运行投影 = jobs.db（job_runs / job_state），由 JobService 唯一写。
 *
 * @layer harness/activation/jobs — agent-runtime 域；不 import orchestration（arch/agent-runtime.md §7）。
 */

import { contentHash } from '../../shared/hash.js';
export { contentHash };
import { ENDPOINT_ID_RE, isEndpointId } from '../notifications/types.js';
import { normalizeOwnerKey, ownerKeyProblem } from '../ownership.js';
import { parseCron, nextFireTime } from '@octopi-agent/core/primitives/cron.js';
// 跨域只走 types：时长解析纯函数与其会话侧共用同一实现（单源，勿另抄）
import { parseDurationMs } from '../../session/schedules/types.js';

// ── 常量 ──

/** 期任务最小间隔（防 `* * * * *` 每分钟烧一次 LLM Run） */
export const JOB_MIN_INTERVAL_MS = 5 * 60_000;

/** 脚本门 job（纯脚本 / 门阶段：wakeWhen ≠ always）最小间隔 —— 不烧 LLM（2026-12-27 拍板） */
export const JOB_SCRIPT_MIN_INTERVAL_MS = 60_000;

/** 脚本阶段缺省超时与硬上限 */
export const JOB_SCRIPT_DEFAULT_TIMEOUT_MS = 60_000;
export const JOB_SCRIPT_MAX_TIMEOUT_MS = 10 * 60_000;

/** 注入 prompt 的 `<script_output>` 上限：缺省 16KB（2026-12-27 拍板），硬上限 64KB */
export const JOB_SCRIPT_DEFAULT_PROMPT_OUTPUT_BYTES = 16 * 1024;
export const JOB_SCRIPT_MAX_PROMPT_OUTPUT_BYTES = 64 * 1024;

/** 全量 stdout 落盘上限：缺省 1MB；硬上限同为 1MB */
export const JOB_SCRIPT_DEFAULT_MAX_OUTPUT_BYTES = 1024 * 1024;
export const JOB_SCRIPT_HARD_MAX_OUTPUT_BYTES = 1024 * 1024;

/** 周期任务最大间隔（30d） */
export const JOB_MAX_INTERVAL_MS = 30 * 24 * 60 * 60_000;

/**
 * setTimeout 的 delay 上限（2^31-1 ms ≈ 24.85 ）：超过此值 Node 默钳成 1ms
 * → 假"立刻点火"连跑（与 session/schedules 坑，那里同样分段臂）。
 * 臂定时时必须 `Math.min(delay, MAX_TIMEOUT_MS)` 分段。
 */
export const MAX_TIMEOUT_MS = 2_147_483_647;

/** cron 最小点火间隔校验的前向采样数 */
const CRON_GAP_SAMPLE = 6;

// ── 明面（jobs/*.json） ──

/** 会话策略 */
export type JobSessionMode = 'ephemeral' | 'fixed';

/** 定时方式：cron 或周期（二选一） */
export interface JobScheduleSpec {
  /** 五字段 cron（分 时 日 月 周） */
  cron?: string;
  /** 期间隔（"30m" / "2h" / 秒数） */
  every?: string | number;
}

/** 会话策略 */
export interface JobSessionSpec {
  mode: JobSessionMode;
  /** fixed 式绑定的会话；空 = 首次执行时创建并回写 */
  fixedSessionId?: string;
  /** 仅 ephemeral：跑完自动归档（防 sessions/ 胀） */
  autoArchive?: boolean;
  /** 仅 fixed：执行成功后自动压缩（失败不压保留现场；竞态跳过压缩直接跑） */
  compactAfterSuccess?: boolean;
}

/** 结果通知（arch/jobs.md §4；端点实例选择 arch/notification-endpoints.md §4） */
export interface JobNotifySpec {
  /**
   * 通知端点实例 id 数组（`endpoint-*`）——选择器只能选已配对端点、不填渠道参数/
   * 目标；缺省/空数组 = 不通知。逐端点独立发送、独立成败（一个失败不连坐其余）。
   * id 形状在写入时校验（save 时失败，不等点火）。
   */
  instances?: string[];
  /** brief=任务简报 | full=结果全文 */
  template: 'brief' | 'full';
}

/** 脚本阶段唤醒条件（arch/jobs.md 附录 A） */
export type JobWakeWhen = 'always' | 'exitNonZero' | 'stdoutNonEmpty' | 'never';

/** 前置脚本（script gate）声明 */
export interface JobScriptSpec {
  /** 可执行文件（execFile 直跑，不经 shell） */
  command: string;
  /** 参数数组 */
  args?: string[];
  /** 工作目录：相对 workspace 根；禁绝对路径与 `..` */
  cwd?: string;
  /** 超时毫秒（缺省 60s，硬上限 10min） */
  timeoutMs?: number;
  /** 唤醒条件（缺省 always；无 prompt 时强制 never） */
  wakeWhen?: JobWakeWhen;
  /** 注入 prompt 的 `<script_output>` 上限（字节；缺省 16KB，硬上限 64KB） */
  promptOutputBytes?: number;
  /** 全量 stdout 落盘上限（字节；缺省 1MB，硬上限 1MB） */
  maxOutputBytes?: number;
}

/**
 * 待人工确认（确认闸）：agent 创建/改动执行指纹后的脚本任务落此状态 → 不 arm、不点火。
 * 批准绑定执行指纹（script + wakeWhen + schedule），改指纹即失效。
 */
export interface JobPendingApproval {
  requestedAt: number;
  /** 发起人溯源：'agent:<id>' */
  by: string;
  execFingerprint: string;
}

/** 人工批准记录（批准绑定执行指纹） */
export interface JobApproval {
  approvedBy: string;
  approvedAt: number;
  approvedFingerprint: string;
}

/** 任务声明（jobs/job-*.json 文件体） */
export interface JobDefinition {
  id: string;
  name: string;
  enabled: boolean;
  agentId: string;
  /** 所有权锚（multi-tenancy §3）；缺省 default */
  tenantId: string;
  /** 管理归属；缺省 default */
  ownerUserId: string;
  /** 'inherit' = 跟随 agent 默认；其余走 Trigger.metadata.modelOverride */
  model: string;
  schedule: JobScheduleSpec;
  session: JobSessionSpec;
  prompt: string;
  /** 前置脚本（script gate，arch/jobs.md 附录 A）；缺省 = 无脚本阶段（今天的行为） */
  script?: JobScriptSpec;
  /**
   * 脚本作者（决定是否过确认闸）：'agent' = agent 落笔的脚本 —— 必须人工批准（批准绑定执行指纹）；
   * 'user' = 用户落笔（WebUI / 手写文件）—— 声明者即授权者，不经闸。缺省 'user'。
   */
  scriptAuthor?: 'user' | 'agent';
  /** 待人工确认（确认闸）：存在时绝不 arm、不点火（见 jobApprovalState） */
  pendingApproval?: JobPendingApproval;
  /** 人工批准记录（批准绑定执行指纹；指纹漂移即失效） */
  approval?: JobApproval;
  /** 拒绝时间（保持 disabled；不自动删，删由人定） */
  rejectedAt?: number;
  notify: JobNotifySpec;
  /** 重启错过点火策略 */
  catchUp: 'skip' | 'fire_once';
  /** 车策略：v1 仅支持 skip（arch/jobs.md §0 拍板） */
  onOverlap: 'skip';
  createdAt: number;
  updatedAt: number;
  /** 来源溯源（arch/jobs.md §3.6）：`'user'`（WebUI/手改）| `'agent:<id>'`（job_* 具创建）；缺省 `'user'` */
  createdBy?: string;
  /** 连续失败自动暂停标记（noteFailure 写入；声明面透传，管理页可见） */
  autoPaused?: { at: number; reason: string };
}

// ── 运行面（jobs.db 投影） ──

/**
 * 执行状态。`accepted` = trigger 已并入活跃 Run 的 inbox（dispatch 不等执行，
 * 结局归该 Run）：非成功确认，不发成功通知、不触发压缩。
 */
export type JobRunStatus = 'queued' | 'running' | 'accepted' | 'ok' | 'failed' | 'skipped';

/** 一次执行记录（job_runs） */
export interface JobRun {
  id: string;
  jobId: string;
  sessionId?: string;
  /** schedule=到点点火 | manual=立即执行 */
  trigger: 'schedule' | 'manual';
  plannedAt?: number;
  startedAt?: number;
  finishedAt?: number;
  status: JobRunStatus;
  error?: string;
  /** 提示词版本 hash（改词后历史仍可溯源当时跑的是哪版） */
  promptHash: string;
  model?: string;
  resultSummary?: string;
  notifyError?: string;
  /** 脚本阶段：退出码（null = spawn 失败/超时） */
  scriptExitCode?: number | null;
  /** 脚本阶段耗时（毫秒） */
  scriptDurationMs?: number;
  /** 全量 stdout 落盘路径（jobs/output/<runId>.log） */
  outputPath?: string;
  createdAt: number;
}

/** 任务运行态投影（job_state） */
export interface JobState {
  jobId: string;
  lastFireAt?: number;
  lastFireId?: string;
  nextFireAt?: number;
  consecutiveFailures: number;
  updatedAt: number;
}

// ── hash / 时间 ──

/**
 * 计算内容 hash（乐观锁 + prompt 版本）
 *
 * @param content - 文件字节或提示词文本
 * @returns sha256 hex  16 位
 */
// （实现已抽取至 ../../shared/hash.ts 单源；本文件顶部 import + 再导出）

/** 回冲突（hash 乐观锁不匹配） */
export class JobConflictError extends Error {
  constructor(
    readonly jobId: string,
    readonly expectedHash: string,
    readonly actualHash: string,
  ) {
    super(
      `job_conflict: "${jobId}" was modified concurrently (expected ${expectedHash}, actual ${actualHash}); reload and retry`,
    );
    this.name = 'JobConflictError';
  }
}

/** 校验失败（一次收集全部问题，供 UI 明细） */
export class JobValidationError extends Error {
  constructor(
    readonly jobId: string | undefined,
    readonly problems: string[],
  ) {
    super(`job_invalid${jobId ? ` "${jobId}"` : ''}: ${problems.join('; ')}`);
    this.name = 'JobValidationError';
  }
}

/**
 * 解析 cron/every 时间规格并计算下次点火
 *
 * @param schedule - 时间规格（cron / every 二选一）
 * @param from - 起点毫秒时间戳
 * @returns `{ kind, cron?, intervalMs?, nextFireAt }`
 */
export function resolveJobSchedule(
  schedule: JobScheduleSpec,
  from: number,
  opts?: { minIntervalMs?: number },
): { kind: 'cron' | 'interval'; cron?: string; intervalMs?: number; nextFireAt: number } {
  const minIntervalMs = opts?.minIntervalMs ?? JOB_MIN_INTERVAL_MS;
  const hasCron = schedule.cron !== undefined && String(schedule.cron).trim() !== '';
  const hasEvery = schedule.every !== undefined && String(schedule.every).trim() !== '';
  if (hasCron === hasEvery) {
    throw new JobValidationError(undefined, ['schedule requires exactly one of: cron, every']);
  }
  if (hasCron) {
    const cron = String(schedule.cron).trim();
    const parsed = parseCron(cron);
    if (!parsed.ok) {
      throw new JobValidationError(undefined, [`invalid cron: ${parsed.error}`]);
    }
    // 最小间隔闸：前 N 次点火两两间隔必须 >= minIntervalMs
    let prev = nextFireTime(parsed.spec, from);
    for (let i = 1; i < CRON_GAP_SAMPLE; i++) {
      const next = nextFireTime(parsed.spec, prev);
      if (next - prev < minIntervalMs) {
        throw new JobValidationError(undefined, [
          `cron "${cron}" fires more often than the ${minIntervalMs / 60_000}min minimum interval`,
        ]);
      }
      prev = next;
    }
    return { kind: 'cron', cron, nextFireAt: nextFireTime(parsed.spec, from) };
  }
  const intervalMs = parseDurationMs(schedule.every as string | number);
  if (intervalMs < minIntervalMs || intervalMs > JOB_MAX_INTERVAL_MS) {
    throw new JobValidationError(undefined, [
      `every interval must be within ${minIntervalMs / 60_000}min .. ${JOB_MAX_INTERVAL_MS / 86_400_000}d`,
    ]);
  }
  return { kind: 'interval', intervalMs, nextFireAt: from + intervalMs };
}

/**
 * 校验并补全任务声明（文件体 → JobDefinition）
 *
 * @param raw - 解析后的 JSON 对象
 * @param opts - id / 时间戳（创建路径传入；加载路径传已有值）
 * @returns 整 JobDefinition
 * @throws {JobValidationError} 任一字段非法（问题一次性列全）
 */
export function validateJobDefinition(
  raw: Record<string, unknown>,
  opts: { id: string; now: number },
): JobDefinition {
  const problems: string[] = [];
  const { id, now } = opts;

  const name = typeof raw.name === 'string' ? raw.name.trim() : '';
  if (!name) problems.push('name must be a non-empty string');
  const agentId = typeof raw.agentId === 'string' ? raw.agentId.trim() : '';
  if (!agentId) problems.push('agentId must be a non-empty string');
  const prompt = typeof raw.prompt === 'string' ? raw.prompt.trim() : '';
  const script = parseJobScript(raw.script, problems);
  if (!prompt && !script) problems.push('prompt must be a non-empty string (or provide script)');
  if (script) {
    // 无 prompt = 纯脚本：wakeWhen 强制 'never'（不产生 <script_output>，零 token）
    script.wakeWhen = prompt ? (script.wakeWhen ?? 'always') : 'never';
  }
  // 脚本作者（确认闸判据，见 jobApprovalState）：缺省 'user'（手写文件 = 用户声明）
  let scriptAuthor: 'user' | 'agent' | undefined;
  if (script) {
    if (raw.scriptAuthor === undefined) scriptAuthor = 'user';
    else if (raw.scriptAuthor === 'user' || raw.scriptAuthor === 'agent') scriptAuthor = raw.scriptAuthor;
    else problems.push('scriptAuthor must be "user" or "agent"');
  }

  const enabled = raw.enabled === undefined ? true : raw.enabled === true;
  const model =
    typeof raw.model === 'string' && raw.model.trim() ? raw.model.trim() : 'inherit';

  // schedule
  let schedule: JobScheduleSpec = {};
  if (raw.schedule && typeof raw.schedule === 'object') {
    const s = raw.schedule as Record<string, unknown>;
    if (typeof s.cron === 'string') schedule.cron = s.cron;
    if (s.every !== undefined) schedule.every = s.every as string | number;
  }
  const minIntervalMs = minIntervalMsFor({ script, prompt });
  try {
    resolveJobSchedule(schedule, now, { minIntervalMs });
  } catch (err) {
    problems.push(err instanceof Error ? err.message : String(err));
  }

  // session
  const sRaw = (raw.session && typeof raw.session === 'object' ? raw.session : {}) as Record<
    string,
    unknown
  >;
  const mode: JobSessionMode = sRaw.mode === 'fixed' ? 'fixed' : 'ephemeral';
  const session: JobSessionSpec = { mode };
  if (typeof sRaw.fixedSessionId === 'string' && sRaw.fixedSessionId.trim()) {
    session.fixedSessionId = sRaw.fixedSessionId.trim();
  }
  if (mode === 'ephemeral') {
    session.autoArchive = sRaw.autoArchive === undefined ? true : sRaw.autoArchive === true;
    if (sRaw.fixedSessionId) problems.push('session.fixedSessionId is only valid when mode=fixed');
    if (sRaw.compactAfterSuccess) {
      problems.push('session.compactAfterSuccess is only valid when mode=fixed');
    }
  } else {
    session.compactAfterSuccess =
      sRaw.compactAfterSuccess === undefined ? true : sRaw.compactAfterSuccess === true;
  }

  // notify（arch/notification-endpoints.md §4）：唯一形状 = instances 端点实例数组。
  // 过渡形状删净（2026-12-17 拍板「不留过渡兼容」）：旧 {channel,target}、单数 instance
  // 与 'none' 魔法值一律显式拒——历史任务文件请迁移为 instances，不做兼容读。
  // fail-loud：notify 必须是对象（字符串/数组等不静默降级成不通知，review L3）
  if (
    raw.notify !== undefined &&
    (typeof raw.notify !== 'object' || raw.notify === null || Array.isArray(raw.notify))
  ) {
    problems.push('notify must be an object ({ instances?, template })');
  }
  const nRaw = (raw.notify && typeof raw.notify === 'object' && !Array.isArray(raw.notify) ? raw.notify : {}) as Record<
    string,
    unknown
  >;
  const template: 'brief' | 'full' = nRaw.template === 'full' ? 'full' : 'brief';
  for (const legacyKey of ['instance', 'channel', 'target'] as const) {
    if (nRaw[legacyKey] !== undefined) {
      problems.push(
        `notify.${legacyKey} is removed (transitional shapes deleted) — use notify.instances (endpoint-* ids)`,
      );
    }
  }
  let instances: string[] | undefined;
  const instancesRaw = nRaw.instances;
  if (instancesRaw !== undefined) {
    if (!Array.isArray(instancesRaw)) {
      problems.push('notify.instances must be an array of endpoint ids');
      instances = [];
    } else {
      instances = [];
      for (const [i, v] of instancesRaw.entries()) {
        const id = typeof v === 'string' ? v.trim() : '';
        if (!id || !isEndpointId(id)) {
          problems.push(`notify.instances[${i}] must match ${ENDPOINT_ID_RE} (endpoint-*)`);
          continue;
        }
        if (instances.includes(id)) {
          problems.push(`notify.instances[${i}] duplicate: ${id}`);
          continue;
        }
        instances.push(id);
      }
    }
  }
  const notify: JobNotifySpec = { ...(instances !== undefined ? { instances } : {}), template };

  const catchUp: JobDefinition['catchUp'] = raw.catchUp === 'fire_once' ? 'fire_once' : 'skip';
  if (raw.onOverlap !== undefined && raw.onOverlap !== 'skip') {
    problems.push('onOverlap: only "skip" is supported (queue is not implemented)');
  }

  // 归属双字段（multi-tenancy §3；判定本体=activation/ownership.ts 单源）：清单式收集
  const tenantProblem = ownerKeyProblem(raw.tenantId, 'tenantId');
  if (tenantProblem !== null) problems.push(tenantProblem);
  const ownerProblem = ownerKeyProblem(raw.ownerUserId, 'ownerUserId');
  if (ownerProblem !== null) problems.push(ownerProblem);

  if (problems.length > 0) {
    throw new JobValidationError(id, problems);
  }

  // 确认闸字段（arch/jobs.md 附录 A.4）：形状不符显式报错（不安全地静默丢弃会掩盖审批状态）
  const pendingApproval = parsePendingApproval(raw.pendingApproval, problems);
  const approval = parseApproval(raw.approval, problems);
  const rejectedAt = typeof raw.rejectedAt === 'number' ? raw.rejectedAt : undefined;
  if (problems.length > 0) {
    throw new JobValidationError(id, problems);
  }

  return {
    id,
    name,
    enabled,
    agentId,
    model,
    schedule,
    session,
    prompt,
    ...(script ? { script } : {}),
    ...(scriptAuthor ? { scriptAuthor } : {}),
    ...(pendingApproval ? { pendingApproval } : {}),
    ...(approval ? { approval } : {}),
    ...(rejectedAt !== undefined ? { rejectedAt } : {}),
    notify,
    catchUp,
    onOverlap: 'skip',
    // 归属双字段（读侧容缺=default；隔离语义后置 registry 启用）
    tenantId: normalizeOwnerKey(raw.tenantId, 'tenantId'),
    ownerUserId: normalizeOwnerKey(raw.ownerUserId, 'ownerUserId'),
    createdAt: typeof raw.createdAt === 'number' ? raw.createdAt : now,
    updatedAt: now,
    // 来源溯源（arch/jobs.md §3.6）：只认字符串，非法值回落 'user'（不静默丢用户手写键的场景在此无损）
    ...(typeof raw.createdBy === 'string' && raw.createdBy.trim()
      ? { createdBy: raw.createdBy.trim() }
      : {}),
    // 自动暂停标记透传（noteFailure 写入；形状不符则丢弃并靠 enabled=false 仍可见）
    ...(raw.autoPaused &&
    typeof raw.autoPaused === 'object' &&
    typeof (raw.autoPaused as { at?: unknown }).at === 'number' &&
    typeof (raw.autoPaused as { reason?: unknown }).reason === 'string'
      ? { autoPaused: raw.autoPaused as { at: number; reason: string } }
      : {}),
  };
}

/**
 * 提示词版本 hash
 *
 * @param prompt - 任务提示词
 * @returns hash
 */
export function promptHashOf(prompt: string): string {
  return contentHash(prompt);
}

// ── 脚本门（script gate，arch/jobs.md 附录 A）──

const JOB_WAKE_WHEN: readonly JobWakeWhen[] = ['always', 'exitNonZero', 'stdoutNonEmpty', 'never'];

/**
 * 脚本 cwd 的声明层校验（单源）：非空、相对、不含 `..` 段。
 * 校验层（parseJobScript）与运行期（resolveScriptCwd）共用，避免两份口径漂移。
 *
 * @param cwd - 已 trim 的 cwd 字符串
 * @returns 问题文案；null 表示合法
 */
export function scriptCwdProblem(cwd: string): string | null {
  if (!cwd) return 'script.cwd must be a non-empty workspace-relative path';
  const absolute = cwd.startsWith('/') || cwd.startsWith('\\') || /^[A-Za-z]:[\\/]/.test(cwd);
  if (absolute) return 'script.cwd must be workspace-relative (absolute paths are rejected)';
  if (cwd.split(/[\\/]/).includes('..')) return 'script.cwd must not contain ".."';
  return null;
}

function parseJobScript(raw: unknown, problems: string[]): JobScriptSpec | undefined {
  // null 等价于省略：JSON API 清空 script 字段的惯用写法
  if (raw === undefined || raw === null) return undefined;
  if (typeof raw !== 'object' || raw === null || Array.isArray(raw)) {
    problems.push('script must be an object');
    return undefined;
  }
  const s = raw as Record<string, unknown>;
  const command = typeof s.command === 'string' ? s.command.trim() : '';
  if (!command) problems.push('script.command must be a non-empty string');
  const script: JobScriptSpec = { command };

  if (s.args !== undefined) {
    if (!Array.isArray(s.args) || s.args.some((a) => typeof a !== 'string')) {
      problems.push('script.args must be an array of strings');
    } else if (s.args.length > 0) {
      script.args = s.args as string[];
    }
  }
  if (s.cwd !== undefined) {
    const cwd = typeof s.cwd === 'string' ? s.cwd.trim() : '';
    const problem = scriptCwdProblem(cwd);
    if (problem) problems.push(problem);
    else script.cwd = cwd;
  }
  if (s.timeoutMs !== undefined) {
    if (
      typeof s.timeoutMs !== 'number' ||
      !Number.isFinite(s.timeoutMs) ||
      s.timeoutMs <= 0 ||
      s.timeoutMs > JOB_SCRIPT_MAX_TIMEOUT_MS
    ) {
      problems.push(`script.timeoutMs must be within 1..${JOB_SCRIPT_MAX_TIMEOUT_MS} (10min max)`);
    } else {
      script.timeoutMs = Math.floor(s.timeoutMs);
    }
  }
  if (s.wakeWhen !== undefined) {
    if (typeof s.wakeWhen !== 'string' || !JOB_WAKE_WHEN.includes(s.wakeWhen as JobWakeWhen)) {
      problems.push(`script.wakeWhen must be one of: ${JOB_WAKE_WHEN.join(', ')}`);
    } else {
      script.wakeWhen = s.wakeWhen as JobWakeWhen;
    }
  }
  if (s.promptOutputBytes !== undefined) {
    if (
      typeof s.promptOutputBytes !== 'number' ||
      !Number.isInteger(s.promptOutputBytes) ||
      s.promptOutputBytes <= 0 ||
      s.promptOutputBytes > JOB_SCRIPT_MAX_PROMPT_OUTPUT_BYTES
    ) {
      problems.push(
        `script.promptOutputBytes must be an integer within 1..${JOB_SCRIPT_MAX_PROMPT_OUTPUT_BYTES} (64KB max)`,
      );
    } else {
      script.promptOutputBytes = s.promptOutputBytes;
    }
  }
  if (s.maxOutputBytes !== undefined) {
    if (
      typeof s.maxOutputBytes !== 'number' ||
      !Number.isInteger(s.maxOutputBytes) ||
      s.maxOutputBytes <= 0 ||
      s.maxOutputBytes > JOB_SCRIPT_HARD_MAX_OUTPUT_BYTES
    ) {
      problems.push(
        `script.maxOutputBytes must be an integer within 1..${JOB_SCRIPT_HARD_MAX_OUTPUT_BYTES} (1MB hard cap)`,
      );
    } else {
      script.maxOutputBytes = s.maxOutputBytes;
    }
  }
  return script;
}

function parsePendingApproval(raw: unknown, problems: string[]): JobPendingApproval | undefined {
  if (raw === undefined) return undefined;
  const p = raw as Record<string, unknown> | null;
  if (
    typeof p !== 'object' ||
    p === null ||
    Array.isArray(p) ||
    typeof p.requestedAt !== 'number' ||
    typeof p.by !== 'string' ||
    typeof p.execFingerprint !== 'string'
  ) {
    problems.push('pendingApproval must be an object { requestedAt, by, execFingerprint }');
    return undefined;
  }
  return {
    requestedAt: p.requestedAt,
    by: p.by,
    execFingerprint: p.execFingerprint,
  };
}

function parseApproval(raw: unknown, problems: string[]): JobApproval | undefined {
  if (raw === undefined) return undefined;
  const p = raw as Record<string, unknown> | null;
  if (
    typeof p !== 'object' ||
    p === null ||
    Array.isArray(p) ||
    typeof p.approvedBy !== 'string' ||
    typeof p.approvedAt !== 'number' ||
    typeof p.approvedFingerprint !== 'string'
  ) {
    problems.push('approval must be an object { approvedBy, approvedAt, approvedFingerprint }');
    return undefined;
  }
  return {
    approvedBy: p.approvedBy,
    approvedAt: p.approvedAt,
    approvedFingerprint: p.approvedFingerprint,
  };
}

/**
 * 有效唤醒条件：无 prompt → 强制 'never'（纯脚本，零 token）；无 script → 'always'。
 *
 * @param job - 含 script / prompt 的任务声明
 */
export function effectiveWakeWhen(job: Pick<JobDefinition, 'script' | 'prompt'>): JobWakeWhen {
  if (!job.script) return 'always';
  if (!job.prompt || !job.prompt.trim()) return 'never';
  return job.script.wakeWhen ?? 'always';
}

/**
 * 该任务的最小点火间隔：门阶段（never / exitNonZero / stdoutNonEmpty）1min，其余 5min。
 *
 * @param job - 含 script / prompt 的任务声明
 */
export function minIntervalMsFor(job: Pick<JobDefinition, 'script' | 'prompt'>): number {
  if (!job.script) return JOB_MIN_INTERVAL_MS;
  return effectiveWakeWhen(job) === 'always' ? JOB_MIN_INTERVAL_MS : JOB_SCRIPT_MIN_INTERVAL_MS;
}

/**
 * 执行指纹（确认闸的绑定对象）：hash({ 全部 script 字段（含 wakeWhen/上限）, schedule })。
 * 任何一项变了指纹就变 → 批准失效。
 *
 * @param job - 任务声明
 */
export function execFingerprintOf(
  job: Pick<JobDefinition, 'script' | 'prompt' | 'schedule' | 'agentId' | 'tenantId'>,
): string {
  const s = job.script;
  if (!s) return 'none';
  return contentHash(
    JSON.stringify({
      command: s.command,
      args: s.args ?? [],
      cwd: s.cwd ?? '',
      timeoutMs: s.timeoutMs ?? JOB_SCRIPT_DEFAULT_TIMEOUT_MS,
      wakeWhen: effectiveWakeWhen(job),
      promptOutputBytes: s.promptOutputBytes ?? JOB_SCRIPT_DEFAULT_PROMPT_OUTPUT_BYTES,
      maxOutputBytes: s.maxOutputBytes ?? JOB_SCRIPT_DEFAULT_MAX_OUTPUT_BYTES,
      schedule: { cron: job.schedule.cron ?? null, every: job.schedule.every ?? null },
      // workspace 归属（决定脚本在哪个 agent 的 workspace 跑）：换了执行环境 = 换了执行内容
      agentId: job.agentId ?? '',
      tenantId: job.tenantId ?? '',
    }),
  );
}

/** 是否 agent 创建的任务（`createdBy: 'agent:<id>'`） */
export function isAgentCreated(job: Pick<JobDefinition, 'createdBy'>): boolean {
  return typeof job.createdBy === 'string' && job.createdBy.startsWith('agent:');
}

/** 审批态：none=无需闸（无 script 或用户自建）/ approved=批准有效 / pending=待确认（阻塞） */
export type JobApprovalState = 'none' | 'approved' | 'pending';

/**
 * 审批态判定（单源）：agent 创建的 script 任务必须持有与当前执行指纹一致的批准。
 *
 * @param job - 任务声明
 */
export function jobApprovalState(
  job: Pick<
    JobDefinition,
    'script' | 'scriptAuthor' | 'approval' | 'prompt' | 'schedule' | 'agentId' | 'tenantId'
  >,
): JobApprovalState {
  if (!job.script) return 'none';
  // 只有 agent 落笔的脚本才过闸（scriptAuthor 可被用户改动覆盖：用户写 = 用户声明）
  if (job.scriptAuthor !== 'agent') return 'none';
  if (job.approval && job.approval.approvedFingerprint === execFingerprintOf(job)) return 'approved';
  return 'pending';
}

/** 脚本次数结局 → 是否唤起 agent / 是否失败（纯函数，单源） */
export interface ScriptWakeDecision {
  wake: boolean;
  failed: boolean;
  error?: string;
}

/**
 * 脚本结局判定：
 * - 超时 / spawn 失败 → failed；
 * - 非零退出：wakeWhen=exitNonZero → 命中（wake，不计失败）；否则 failed；
 * - 零退出：always → wake；stdoutNonEmpty → stdout 非空才 wake；never / exitNonZero → 不 wake。
 *
 * @param job - 任务声明
 * @param res - 脚本执行结果（exitCode=null 表示未正常退出）
 */
export function decideScriptWake(
  job: Pick<JobDefinition, 'script' | 'prompt'>,
  res: { exitCode: number | null; timedOut?: boolean; error?: string; stdout: string },
): ScriptWakeDecision {
  const w = effectiveWakeWhen(job);
  if (res.timedOut) {
    return { wake: false, failed: true, error: res.error ?? 'script_timeout' };
  }
  if (res.exitCode === null) {
    return { wake: false, failed: true, error: res.error ?? 'script_spawn_failed' };
  }
  if (res.exitCode !== 0) {
    if (w === 'exitNonZero') return { wake: true, failed: false };
    return { wake: false, failed: true, error: `script_exit:${res.exitCode}` };
  }
  if (w === 'always') return { wake: true, failed: false };
  if (w === 'stdoutNonEmpty') return { wake: res.stdout.trim() !== '', failed: false };
  return { wake: false, failed: false };
}