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
   * 新形状（2026-12-14 起，多渠道复选）：通知端点实例 id 数组（`endpoint-*`）——
   * 选择器只能选已配对端点、不填渠道参数/目标；空数组 = 不通知。逐端点独立发送、
   * 独立成败（一个失败不连坐其余）。id 形状在写入时校验（save 时失败，不等点火）。
   */
  instances?: string[];
  /**
   * 单数（2026-12-14 早期形状）：只读兼容往返原样；发送侧归一化为单元素 instances。
   * 与 instances 互斥（校验强制）。
   */
  instance?: string;
  /**
   * 旧形状（只读兼容，写新任务用 instances）：'none' | IM 渠道 label
   * （gateway.getChannelStatuses 滤内置枚举）
   */
  channel?: string;
  /** 旧形状目标 conversationId */
  target?: string;
  /** brief=任务简报 | full=结果全文 */
  template: 'brief' | 'full';
}

/**
 * 旧形状判定（启动告警/迁移提示用；arch/notification-endpoints.md §5 无隐式重写）
 *
 * @param notify - 通知声明（缺省视为不通知）
 * @returns 是否旧形状（channel/target）
 */
export function isLegacyNotify(notify: JobNotifySpec | undefined): boolean {
  return (
    notify !== undefined &&
    notify.instances === undefined &&
    notify.instance === undefined &&
    notify.channel !== undefined &&
    notify.channel !== 'none'
  );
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
): { kind: 'cron' | 'interval'; cron?: string; intervalMs?: number; nextFireAt: number } {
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
    // 最小间隔闸：前 N 次点火两两间隔必须 >= JOB_MIN_INTERVAL_MS
    let prev = nextFireTime(parsed.spec, from);
    for (let i = 1; i < CRON_GAP_SAMPLE; i++) {
      const next = nextFireTime(parsed.spec, prev);
      if (next - prev < JOB_MIN_INTERVAL_MS) {
        throw new JobValidationError(undefined, [
          `cron "${cron}" fires more often than the ${JOB_MIN_INTERVAL_MS / 60_000}min minimum interval`,
        ]);
      }
      prev = next;
    }
    return { kind: 'cron', cron, nextFireAt: nextFireTime(parsed.spec, from) };
  }
  const intervalMs = parseDurationMs(schedule.every as string | number);
  if (intervalMs < JOB_MIN_INTERVAL_MS || intervalMs > JOB_MAX_INTERVAL_MS) {
    throw new JobValidationError(undefined, [
      `every interval must be within ${JOB_MIN_INTERVAL_MS / 60_000}min .. ${JOB_MAX_INTERVAL_MS / 86_400_000}d`,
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
  if (!prompt) problems.push('prompt must be a non-empty string');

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
  try {
    resolveJobSchedule(schedule, now);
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

  // notify（arch/notification-endpoints.md §4：instance 新形状 / channel+target 旧形状只读兼容）
  const nRaw = (raw.notify && typeof raw.notify === 'object' ? raw.notify : {}) as Record<
    string,
    unknown
  >;
  const template: 'brief' | 'full' = nRaw.template === 'full' ? 'full' : 'brief';
  let notify: JobNotifySpec;
  const instancesRaw = nRaw.instances;
  let instances: string[] | undefined;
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
  const instanceRaw = nRaw.instance;
  const instance =
    typeof instanceRaw === 'string' && instanceRaw.trim() ? instanceRaw.trim() : undefined;
  const channel =
    typeof nRaw.channel === 'string' && nRaw.channel.trim() ? nRaw.channel.trim() : undefined;
  const target =
    typeof nRaw.target === 'string' && nRaw.target.trim() ? nRaw.target.trim() : undefined;
  // fail-loud：声明了字段但形状坏（空串/非字符串/游离 target）→ 显式问题，绝不静默降级成 none
  if (instanceRaw !== undefined && instance === undefined) {
    problems.push('notify.instance must be a non-empty string');
  }
  if (nRaw.channel !== undefined && channel === undefined) {
    problems.push('notify.channel must be a non-empty string');
  }
  if (nRaw.target !== undefined && target === undefined) {
    problems.push('notify.target must be a non-empty string');
  }
  if (target !== undefined && channel === undefined && instance === undefined && instances === undefined) {
    problems.push('notify.target requires notify.channel (legacy shape)');
  }
  if (instances !== undefined) {
    // 新形状（多选）：与 instance / 旧形状互斥
    if (instance !== undefined || channel !== undefined || target !== undefined) {
      problems.push(
        'notify.instances is mutually exclusive with notify.instance/notify.channel/notify.target',
      );
    }
    notify = { instances, template };
  } else if (instance !== undefined) {
    if (channel !== undefined || target !== undefined) {
      problems.push('notify.instance is mutually exclusive with notify.channel/target (new shape replaces them)');
    }
    if (!isEndpointId(instance)) {
      problems.push(`notify.instance must match ${ENDPOINT_ID_RE} (endpoint-*)`);
    }
    notify = { instance, template };
  } else if (channel !== undefined && channel !== 'none') {
    // 旧形状：只读兼容 + 无隐式重写（升级提示见 JobService.open 的启动告警）
    if (!target) {
      problems.push('notify.target is required when notify.channel is not "none" (legacy shape; prefer notify.instances)');
    }
    notify = { channel, target, template };
  } else {
    notify = { channel: 'none', template };
  }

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

  return {
    id,
    name,
    enabled,
    agentId,
    model,
    schedule,
    session,
    prompt,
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