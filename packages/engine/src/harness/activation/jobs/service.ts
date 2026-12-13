/**
 * JobService — 配置驱动定时任务唯一写入口 + 点火编排
 *
 * 责（arch/jobs.md §3）：
 * - jobs/ （JobRegistry）与 jobs.db 行投影（JobStore）读写
 * - 薄 timer 臂（own setTimeout 链；时间数学走 core/primitives/cron）
 * - 到点先记账再 wakeup（at-most-once）；作业与 Run 解耦
 * - onOverlap=skip / 点火预算 / 连续失败自动暂停
 *
 * 宿主（gateway）注入 wakeup / ensureSession；引擎不认 session 创建机制。
 */

import { randomUUID } from 'node:crypto';
import type { EventBus, AgentEvent } from '@octopi-agent/core/primitives/event-bus.js';
import type { Trigger } from '../types.js';
import { JobRegistry, type JobFileRecord } from './registry.js';
import { JobStore } from './store.js';
import {
  resolveJobSchedule,
  promptHashOf,
  MAX_TIMEOUT_MS,
  type JobDefinition,
  isLegacyNotify,
  type JobRun,
} from './types.js';

type Timer = ReturnType<typeof setTimeout>;

/** 点火宿主：投递 Trigger 并等 Run 收尾（gateway  AgentRuntime.dispatch） */
export type JobWakeup = (
  trigger: Trigger,
  job: JobDefinition,
  run: JobRun,
) => Promise<JobWakeupResult>;

/** 点火结果（宿主把 DispatchResult 映射到此） */
export interface JobWakeupResult {
  status: 'ran' | 'accepted' | 'skipped' | 'failed';
  error?: string;
  reason?: string;
}

/** 会话保障宿主：ephemeral 新建 / fixed 次创建（gateway 接 createSession） */
export type JobEnsureSession = (input: {
  job: JobDefinition;
  runId: string;
}) => Promise<{ sessionId: string; created: boolean }>;

export interface JobServiceOptions {
  /** jobs/ 明目录 */
  jobsDir: string;
  /** jobs.db 路径；缺省 :memory:（测试） */
  dbPath?: string;
  events?: EventBus;
  /** 小时 wakeup 上限；0 = 不限（默认 120） */
  maxWakesPerHour?: number;
  /** 兜底 tick 间隔；0 = 关闭（默认 60s） */
  tickIntervalMs?: number;
  /** 连续失败自动暂停阈值（默认 3；0 = 不暂停） */
  maxConsecutiveFailures?: number;
  wakeup?: JobWakeup;
  ensureSession?: JobEnsureSession;
}

/** 列表投影行 */
export interface JobListItem {
  job: JobDefinition;
  hash: string;
  nextFireAt?: number;
  lastRun?: JobRun;
  consecutiveFailures: number;
}

function now(): number {
  return Date.now();
}

function unrefTimer(timer: Timer): void {
  if (typeof timer === 'object' && timer !== null && 'unref' in timer) {
    (timer as NodeJS.Timeout).unref?.();
  }
}

/**
 * JobService
 */
export class JobService {
  private registry?: JobRegistry;
  private store?: JobStore;
  private timers = new Map<string, Timer>();
  private firing = new Set<string>();
  /** jobId → 行中 runId（onOverlap=skip 据） */
  private inflight = new Map<string, string>();
  private opened = false;
  private armEnabled = false;
  private tickTimer?: Timer;
  /** 滑动窗口：近 1h 点火时间戳 */
  private wakeStamps: number[] = [];
  private loadErrors: Array<{ path: string; error: string }> = [];
  private wakeup?: JobWakeup;
  private ensureSession?: JobEnsureSession;

  constructor(private readonly options: JobServiceOptions = { jobsDir: '' }) {
    this.wakeup = options.wakeup;
    this.ensureSession = options.ensureSession;
  }

  /**
   * 打开/建库 + 装载声明 + 重臂。幂等。
   *
   * @param opts - `arm: false` = 只开存储不起 timer（执行面与触发面分离时用）
   */
  async open(opts?: { arm?: boolean }): Promise<void> {
    if (this.opened) return;
    this.registry = new JobRegistry(this.options.jobsDir);
    // 旧形状通知（channel/target）只读兼容 + 启动告警（arch/notification-endpoints.md §4：
    // 无隐式重写）。放 service.open 而非 gateway：所有 JobService 宿主都有迁移信号。
    {
      const legacy = this.registry.load().records.filter((r) => isLegacyNotify(r.job.notify));
      if (legacy.length > 0) {
        console.warn(
          `[jobs] ${legacy.length} job(s) use legacy notify {channel,target}; switch to notify.instance in the Jobs page: ${legacy
            .map((r) => r.job.id)
            .join(', ')}`,
        );
      }
    }
    this.store = await JobStore.create(
      this.options.dbPath !== undefined ? { dbPath: this.options.dbPath } : undefined,
    );
    this.store.reconcileInterrupted();
    this.opened = true;
    this.armEnabled = opts?.arm !== false;
    if (!this.armEnabled) return;
    this.reload();
    this.startTick();
  }

  /**（重）扫声明并重臂（改配置热生效入口） */
  reload(): void {
    const registry = this.requireRegistry();
    const { records, errors } = registry.load();
    this.loadErrors = errors;
    const seen = new Set<string>();
    for (const record of records) {
      seen.add(record.job.id);
      if (record.job.enabled) {
        try {
          this.arm(record.job, record);
        } catch (err) {
          this.loadErrors.push({
            path: record.path,
            error: `arm failed: ${err instanceof Error ? err.message : String(err)}`,
          });
        }
      } else {
        this.disarm(record.job.id);
      }
    }
    for (const id of [...this.timers.keys()]) {
      if (!seen.has(id)) this.disarm(id);
    }
    if (errors.length > 0) {
      for (const e of errors) {
        console.warn(`[JobService] invalid job file ${e.path}: ${e.error}`);
      }
    }
  }

  /** 明面错误（非法文件 / arm 失败；REST 外显） */
  getErrors(): Array<{ path: string; error: string }> {
    return [...this.loadErrors];
  }

  /**
   * 注入点火宿主
   *
   * @param fn - dispatch 并等 Run 尾
   */
  setWakeup(fn: JobWakeup): void {
    this.wakeup = fn;
  }

  /**
   * 注入会话保障宿主
   *
   * @param fn - 会话创建/确认
   */
  setEnsureSession(fn: JobEnsureSession): void {
    this.ensureSession = fn;
  }

  /** 拆光 timer 并关库（gateway.stop） */
  dispose(): void {
    if (this.tickTimer) {
      clearInterval(this.tickTimer);
      this.tickTimer = undefined;
    }
    for (const t of this.timers.values()) clearTimeout(t);
    this.timers.clear();
    this.firing.clear();
    this.inflight.clear();
    this.wakeStamps = [];
    this.opened = false;
    this.store?.close();
    this.store = undefined;
    this.registry = undefined;
  }

  private requireRegistry(): JobRegistry {
    if (!this.registry) {
      throw new Error('JobService not opened; call open() first');
    }
    return this.registry;
  }

  private requireStore(): JobStore {
    if (!this.store) {
      throw new Error('JobService not opened; call open() first');
    }
    return this.store;
  }

  private emitEvent(type: string, job: JobDefinition, extra?: Record<string, unknown>): void {
    const events = this.options.events;
    if (!events) return;
    const event: AgentEvent = {
      type,
      timestamp: now(),
      agentId: job.agentId,
      data: { job: { id: job.id, name: job.name }, ...extra },
    };
    events.emit(event);
  }

  // ── 查询 ─

  /**
   * 列出任务（声明 + 运行投影）
   */
  list(): JobListItem[] {
    const registry = this.requireRegistry();
    const store = this.requireStore();
    const { records, errors } = registry.load();
    // fail-loud：重扫刷新错误投影（手改坏文件不静默消失，管理页横幅可见）
    this.loadErrors = errors;
    return records.map((record) => {
      const state = store.getState(record.job.id) ?? undefined;
      const [lastRun] = store.listRuns(record.job.id, { limit: 1 });
      return {
        job: record.job,
        hash: record.hash,
        ...(state?.nextFireAt !== undefined ? { nextFireAt: state.nextFireAt } : {}),
        ...(lastRun ? { lastRun } : {}),
        consecutiveFailures: state?.consecutiveFailures ?? 0,
      };
    });
  }

  /**
   * 按 id 取任务
   *
   * @param id - 任务 id
   */
  get(id: string): { job: JobDefinition; hash: string } | null {
    const record = this.requireRegistry().read(id);
    return record ? { job: record.job, hash: record.hash } : null;
  }

  /**
   * 执行历史（新→旧）
   *
   * @param jobId - 任务 id
   * @param opts - limit / offset
   */
  listRuns(jobId: string, opts?: { limit?: number; offset?: number }): JobRun[] {
    return this.requireStore().listRuns(jobId, opts);
  }

  /**
   * 取单条执行记录（结果摘要按 run 边界取时用）
   *
   * @param runId - 执行记录 id
   */
  getRun(runId: string): JobRun | null {
    return this.requireStore().getRun(runId);
  }

  // ── 通知（arch/jobs.md §4）：通知中心 = job_runs × notification_reads 派生视图 ──

  /**
   * 通知列表（跨任务，新→旧）
   *
   * @param opts - unreadOnly / limit
   */
  listNotifications(opts?: { unreadOnly?: boolean; limit?: number }): Array<
    JobRun & { read: boolean }
  > {
    const store = this.requireStore();
    const reads = store.notificationReads();
    const rows = store.listRunsAcrossJobs(Math.min(opts?.limit ?? 50, 200));
    return rows
      // 只投影终态（P2 口径）：queued/running 是过程态、accepted 结局归活跃 Run，
      // 都不是"结果通知"——避免 run 开始就冒未读、以及读了再结算的错序
      .filter((run) => run.status === 'ok' || run.status === 'failed' || run.status === 'skipped')
      .map((run) => ({ ...run, read: reads.has(run.id) }))
      .filter((n) => (opts?.unreadOnly ? !n.read : true));
  }

  /**
   * 标记单条通知已读
   *
   * @param runId - 行记录 id
   */
  markNotificationRead(runId: string): void {
    this.requireStore().markNotificationRead(runId, now());
  }

  /** 标记全部已读 */
  markAllNotificationsRead(): void {
    this.requireStore().markAllNotificationsRead(now());
  }

  /**
   * 填执行结果摘要 / 通知失败原因（gateway 通知管道调用；不改状态机）
   *
   * @param runId - 执行记录 id
   * @param patch - resultSummary / notifyError
   */
  recordRunResult(runId: string, patch: { resultSummary?: string; notifyError?: string }): void {
    this.requireStore().updateRun(runId, patch);
  }

  // ── 变更 ──

  /**
   * 新建任务并 arm
   *
   * @param input - 声明入参（不含 id/时间戳）
   */
  create(input: {
    name: string;
    agentId: string;
    model?: string;
    schedule: Record<string, unknown>;
    session?: Record<string, unknown>;
    prompt: string;
    notify?: Record<string, unknown>;
    catchUp?: string;
    /** 来源溯源（arch/jobs.md §3.6）：'user' | 'agent:<id>' */
    createdBy?: string;
  }): { job: JobDefinition; hash: string } {
    const registry = this.requireRegistry();
    const id = `job-${randomUUID().replace(/-/g, '').slice(0, 16)}`;
    const record = registry.create({ id, ...input });
    if (record.job.enabled) {
      this.arm(record.job, record);
    }
    this.emitEvent('job.created', record.job);
    return { job: record.job, hash: record.hash };
  }

  /**
   * 更新任务并重臂
   *
   * @param id - 任务 id
   * @param mutate - 原始 JSON 对象上的修改
   * @param expectedHash - 乐观锁（并发手改冲突即抛）
   */
  update(
    id: string,
    mutate: (raw: Record<string, unknown>) => Record<string, unknown>,
    expectedHash?: string,
  ): { job: JobDefinition; hash: string } {
    const registry = this.requireRegistry();
    this.disarm(id);
    let record: JobFileRecord;
    try {
      record = registry.update(id, mutate, expectedHash);
    } catch (err) {
      // 修失败重臂原任务，不留无臂空窗
      const prev = registry.read(id);
      if (prev?.job.enabled) {
        try {
          this.arm(prev.job, prev);
        } catch {
          // 重臂失败并入 loadErrors 由 reload 采集
        }
      }
      throw err;
    }
    if (record.job.enabled) {
      this.arm(record.job, record);
    } else {
      this.requireStore().updateState(id, { nextFireAt: undefined });
    }
    this.emitEvent('job.updated', record.job);
    return { job: record.job, hash: record.hash };
  }

  /**
   * 删除任务（执行历史保留，清运行投影）
   *
   * @param id - 任务 id
   * @param expectedHash - 乐观锁
   */
  delete(id: string, expectedHash?: string): void {
    const registry = this.requireRegistry();
    const record = registry.read(id);
    if (!record) {
      throw new Error(`Job not found: ${id}`);
    }
    this.disarm(id);
    registry.delete(id, expectedHash);
    this.requireStore().deleteState(id);
    this.emitEvent('job.deleted', record.job);
  }

  /**
   * 即执行（不要求 enabled；与点火同链路，trigger=manual）
   *
   * @param id - 任务 id
   * @returns 本次 run 录
   */
  /**
   * 立即执行（不要求 enabled；与点火同链路，trigger=manual）。
   *
   * **快速 ack**：闸门 + 记账同步完成后即返回 run 记录（queued/skipped），结算
   * 在后台走完（结果落 job_runs）。不等待结算——`job_run_now` 常在 run 内被调用，
   * 同 agent 固定会话场景等待结算会与 E1 会话队列互锁。
   *
   * @param id - 任务 id
   * @returns 启动记录 + 后台结算 Promise（调用方可 await settled 取终态）
   */
  runNow(id: string): { run: JobRun; settled: Promise<JobRun> } {
    // 同步前置校验：不存在即同步抛（REST /not found/i → 404）；read() 只读，无并发写风险
    const existing = this.requireRegistry().read(id);
    if (!existing) {
      throw new Error(`Job not found: ${id}`);
    }
    const started: { run?: JobRun } = {};
    const settled = this.fire(id, 'manual', undefined, started);
    if (!started.run) {
      settled.catch(() => undefined);
      throw new Error(`job_not_started: ${id}`);
    }
    return { run: started.run, settled };
  }

  // ── 臂 / 点火 ──

  private startTick(): void {
    const interval = this.options.tickIntervalMs ?? 60_000;
    if (interval <= 0) return;
    this.tickTimer = setInterval(() => {
      if (!this.opened) return;
      try {
        const registry = this.requireRegistry();
        const store = this.requireStore();
        const at = now();
        for (const item of this.list()) {
          if (!item.job.enabled) continue;
          if (item.nextFireAt !== undefined && item.nextFireAt <= at && !this.timers.has(item.job.id) && !this.firing.has(item.job.id)) {
            const record = registry.read(item.job.id);
            if (record) this.arm(record.job, record);
          }
        }
        void store;
      } catch {
        // 兜底 tick 失败不中断主路径
      }
    }, interval);
    unrefTimer(this.tickTimer);
  }

  /** 臂单任务（到点 fire 后按规格再 arm；disarm/enable 均走这里） */
  private arm(job: JobDefinition, record?: JobFileRecord): void {
    this.disarm(job.id);
    const store = this.requireStore();
    const state = store.getState(job.id);
    const spec = resolveJobSchedule(job.schedule, now());

    // catchUp：错过的点火（重启/暂停期）
    let firstFireAt = spec.nextFireAt;
    if (state?.nextFireAt !== undefined && state.nextFireAt < now()) {
      firstFireAt = job.catchUp === 'fire_once' ? now() : spec.nextFireAt;
    }
    store.updateState(job.id, { nextFireAt: firstFireAt });

    const scheduleNext = (fireAt: number): void => {
      if (!this.opened || !this.armEnabled) return;
      const delay = Math.max(0, fireAt - now());
      // Node 对 >2^31-1 ms 的 delay 默钳成 1ms → 假"立刻点火"连跑；分段臂（MAX_TIMEOUT_MS）
      const slice = Math.min(delay, MAX_TIMEOUT_MS);
      const timer = setTimeout(() => {
        this.timers.delete(job.id);
        if (fireAt - now() > 0) {
          // 长 delay 的中间段：续臂同一目标时刻，不点火
          scheduleNext(fireAt);
          return;
        }
        void this.fire(job.id, 'schedule', fireAt).finally(() => {
          // 周期任务续臂；delete/disable 由 reload/disarm 兜
          try {
            const fresh = this.requireRegistry().read(job.id);
            if (!fresh?.job.enabled) return;
            // 取"未来槽位"：长 run 跨过的槽位记聚合 skip，不无限补跑
            // （拍板 onOverlap=skip：不排队不并行，绝不从旧 fireAt 追赶）。
            let next = this.computeNext(fresh.job, fireAt);
            let missed = 0;
            while (next <= now() && missed < 1000) {
              missed += 1;
              next = this.computeNext(fresh.job, next);
            }
            if (next <= now()) {
              // 停摆（>1000 槽）：直接跳到 now 之后的下一未来槽
              next = this.computeNext(fresh.job, now());
            }
            if (missed > 0) {
              this.recordMissedSlots(fresh.job, fireAt, missed);
            }
            this.requireStore().updateState(fresh.job.id, { nextFireAt: next });
            scheduleNext(next);
          } catch {
            // 续臂失败留给 tick/重启兜底
          }
        });
      }, slice);
      unrefTimer(timer);
      this.timers.set(job.id, timer);
    };
    scheduleNext(firstFireAt);
    void record;
  }

  /**
   * 长 run 跨槽记账（拍板 skip）：单条聚合 skipped 录，不逐槽刷库。
   */
  private recordMissedSlots(job: JobDefinition, fireAt: number, missed: number): void {
    const store = this.requireStore();
    const at = now();
    const run: JobRun = {
      id: `run_missed_${at.toString(36)}`,
      jobId: job.id,
      trigger: 'schedule',
      status: 'skipped',
      plannedAt: fireAt,
      promptHash: promptHashOf(job.prompt),
      createdAt: at,
    };
    store.insertRun(run);
    store.updateRun(run.id, {
      status: 'skipped',
      error: `overlap: ${missed} scheduled slot(s) skipped while previous run was in flight`,
      finishedAt: at,
    });
    this.emitEvent('job.run.skipped', job, {
      runId: run.id,
      reason: `overlap: ${missed} slot(s) missed`,
    });
  }

  private computeNext(job: JobDefinition, from: number): number {
    const spec = resolveJobSchedule(job.schedule, from);
    return spec.nextFireAt;
  }

  /**
   * 点火入口：**永不 reject**（契约）。快速 ack 语义下 settled 被多处丢弃
   * （REST/工具 run_now 只取启动记录；排程链 `void`），若 reject 会成
   * unhandledRejection 打崩进程。未预期内部错误（如记账写入失败）合成
   * failed 记录返回——失败可见，不静默。
   */
  private async fire(
    jobId: string,
    trigger: 'schedule' | 'manual',
    plannedAt?: number,
    started?: { run?: JobRun },
  ): Promise<JobRun> {
    try {
      return await this.fireInner(jobId, trigger, plannedAt, started);
    } catch (err) {
      const message = err instanceof Error ? err.message : String(err);
      const at = now();
      const fallback: JobRun = {
        id: `run_internal_${at.toString(36)}`,
        jobId,
        trigger,
        status: 'failed',
        error: `internal: ${message}`,
        promptHash: '',
        createdAt: at,
        finishedAt: at,
      };
      try {
        // 失败可见性承诺：内部错误也留痕（行落库，通知中心/历史可见）
        this.requireStore().insertRun(fallback);
      } catch {
        // 存储已坏无法留痕：仅返回合成记录，不二次抛（契约是永不 reject）
      }
      return fallback;
    }
  }

  private disarm(jobId: string): void {
    const timer = this.timers.get(jobId);
    if (timer) {
      clearTimeout(timer);
      this.timers.delete(jobId);
    }
  }

  /**
   * 点火：先记账再 wakeup（at-most-once）；作业与 Run 解耦。
   * 同步前缀（闸门 + 记账）完成后经 `started` 回传 run 记录（快速 ack 语义）。
   */
  private async fireInner(
    jobId: string,
    trigger: 'schedule' | 'manual',
    plannedAt?: number,
    started?: { run?: JobRun },
  ): Promise<JobRun> {
    const store = this.requireStore();
    const registry = this.requireRegistry();
    const record = registry.read(jobId);
    if (!record) {
      throw new Error(`Job not found: ${jobId}`);
    }
    const job = record.job;

    // 闸门先行：撞车 / 算 → 记 skipped，不进 dispatch
    const gate = this.checkGates(job, trigger);
    if (gate) {
      const run = this.beginRun(job, trigger, plannedAt, 'skipped');
      this.firing.delete(job.id);
      const at = now();
      store.updateRun(run.id, { status: 'skipped', error: gate, finishedAt: at });
      started && (started.run = { ...run, status: 'skipped', error: gate, finishedAt: at });
      this.emitEvent('job.run.skipped', job, { runId: run.id, reason: gate });
      return { ...run, status: 'skipped', error: gate, finishedAt: at };
    }

    const run = this.beginRun(job, trigger, plannedAt, 'queued');
    started && (started.run = run);
    this.inflight.set(job.id, run.id);
    try {
      // 1. 会话保障（ephemeral 新建 / fixed 定或首建）
      let sessionId: string;
      try {
        const ensured = await this.ensure({ job, runId: run.id });
        sessionId = ensured.sessionId;
      } catch (err) {
        const message = err instanceof Error ? err.message : String(err);
        store.updateRun(run.id, { status: 'failed', error: `ensure_session: ${message}`, finishedAt: now() });
        this.noteFailure(job, run.id);
        this.emitEvent('job.run.failed', job, { runId: run.id, error: message });
        // 返回记录与行一致：错误带来源前缀（诚实性，勿静默改写）
        return { ...run, status: 'failed', error: `ensure_session: ${message}`, finishedAt: now() };
      }
      store.updateRun(run.id, { sessionId, status: 'running', startedAt: now() });

      // 2. 点火（作业与 Run 解耦：dispatch 失败只记账，不重试）
      const triggerObj = this.toTrigger(job, run.id, sessionId);
      let result: JobWakeupResult;
      try {
        const wakeup = this.wakeup;
        if (!wakeup) {
          throw new Error('no wakeup host wired (JobService.setWakeup)');
        }
        result = await wakeup(triggerObj, job, { ...run, sessionId });
      } catch (err) {
        result = { status: 'failed', error: err instanceof Error ? err.message : String(err) };
      }

      const at = now();
      if (result.status === 'accepted') {
        // 已并入活跃 Run 的 inbox：dispatch 不等执行，结局归该 Run。
        // 非成功确认：不记 ok、不清失败计数、不发成功通知、不触发压缩（会话仍在跑）。
        store.updateRun(run.id, { status: 'accepted', finishedAt: at, error: null });
        this.emitEvent('job.run.ended', job, {
          runId: run.id,
          sessionId,
          ok: false,
          error: 'accepted: merged into an active run (outcome owned by that run)',
        });
        return { ...run, sessionId, status: 'accepted', finishedAt: at };
      }
      if (result.status === 'ran') {
        store.updateRun(run.id, {
          status: 'ok',
          finishedAt: at,
          error: null,
        });
        store.updateState(job.id, { consecutiveFailures: 0 });
        this.emitEvent('job.run.ended', job, { runId: run.id, sessionId, ok: true });
        return { ...run, sessionId, status: 'ok', finishedAt: at };
      }
      const message = result.error ?? result.reason ?? result.status;
      const failedStatus = result.status === 'skipped' ? 'skipped' : 'failed';
      store.updateRun(run.id, {
        status: failedStatus,
        error: message,
        finishedAt: at,
      });
      if (result.status === 'failed') {
        this.noteFailure(job, run.id);
      }
      this.emitEvent('job.run.ended', job, { runId: run.id, sessionId, ok: false, error: message });
      return { ...run, sessionId, status: failedStatus, error: message, finishedAt: at };
    } finally {
      this.inflight.delete(job.id);
      this.firing.delete(job.id);
    }
  }

  /** 门：onOverlap=skip / 火预算 */
  private checkGates(job: JobDefinition, trigger: 'schedule' | 'manual'): string | null {
    if (this.inflight.has(job.id)) {
      return 'overlap: previous run still in flight';
    }
    const max = this.options.maxWakesPerHour ?? 120;
    if (max > 0 && trigger === 'schedule') {
      const at = now();
      const hourAgo = at - 3_600_000;
      this.wakeStamps = this.wakeStamps.filter((t) => t > hourAgo);
      if (this.wakeStamps.length >= max) {
        return `wake_budget: ${max} fires per hour exceeded`;
      }
      this.wakeStamps.push(at);
    }
    return null;
  }

  /** 账：job_runs 行（queued） + 点火记账 */
  private beginRun(
    job: JobDefinition,
    trigger: 'schedule' | 'manual',
    plannedAt: number | undefined,
    status: 'queued' | 'skipped',
  ): JobRun {
    const store = this.requireStore();
    const at = now();
    const runId = `run_${randomUUID().replace(/-/g, '').slice(0, 16)}`;
    const run: JobRun = {
      id: runId,
      jobId: job.id,
      trigger,
      status,
      promptHash: promptHashOf(job.prompt),
      createdAt: at,
      ...(plannedAt !== undefined ? { plannedAt } : {}),
      ...(job.model !== 'inherit' ? { model: job.model } : {}),
    };
    store.transaction(() => {
      store.insertRun(run);
      store.updateState(job.id, {
        lastFireAt: at,
        lastFireId: runId,
      });
    });
    this.firing.add(job.id);
    return run;
  }

  /** 会话保障；fixed 首建后回写绑定 */
  private async ensure(input: {
    job: JobDefinition;
    runId: string;
  }): Promise<{ sessionId: string; created: boolean }> {
    const ensureSession = this.ensureSession;
    if (!ensureSession) {
      throw new Error('no ensureSession host wired (JobService.setEnsureSession)');
    }
    const ensured = await ensureSession(input);
    const { job } = input;
    if (job.session.mode === 'fixed' && !job.session.fixedSessionId && ensured.created) {
      try {
        this.requireRegistry().update(job.id, (raw) => ({
          ...raw,
          session: {
            ...((raw.session as Record<string, unknown> | undefined) ?? { mode: 'fixed' }),
            fixedSessionId: ensured.sessionId,
          },
        }));
      } catch {
        // 绑定回写失败不阻断执行；下次点火会再建/再绑（幂等）
      }
    }
    return ensured;
  }

  /** 连续失败记账 + 自动暂停 */
  private noteFailure(job: JobDefinition, runId: string): void {
    const store = this.requireStore();
    const state = store.getState(job.id);
    const failures = (state?.consecutiveFailures ?? 0) + 1;
    store.updateState(job.id, { consecutiveFailures: failures });
    const max = this.options.maxConsecutiveFailures ?? 3;
    if (max <= 0 || failures < max || !job.enabled) return;
    try {
      this.disarm(job.id);
      this.requireRegistry().update(job.id, (raw) => ({
        ...raw,
        enabled: false,
        autoPaused: { at: now(), reason: `consecutive_failures:${failures}`, runId },
      }));
      this.emitEvent('job.auto_paused', job, { failures, runId });
    } catch (err) {
      console.warn(
        `[JobService] auto-pause failed for ${job.id}:`,
        err instanceof Error ? err.message : err,
      );
    }
  }

  /** Trigger 构造（沿 session-schedules 惯例：system_note 包指令，schedule 类型入 timer 主体审计） */
  private toTrigger(job: JobDefinition, runId: string, sessionId: string): Trigger {
    const content = [
      `<job_run id="${job.id}" run="${runId}">`,
      '这是定时任务的执行回合。请完成下列任务指令；执行结果将用于结果通知。',
      '',
      '任务指令：',
      job.prompt,
      '</job_run>',
    ].join('\n');
    return {
      id: `trg_${runId.slice(0, 12)}`,
      type: 'schedule',
      agentId: job.agentId,
      sessionId,
      timestamp: now(),
      payload: { kind: 'system_note', content },
      metadata: {
        source: 'job',
        reason: `job:${job.id}`,
        jobId: job.id,
        jobRunId: runId,
        ...(job.model !== 'inherit' ? { modelOverride: job.model } : {}),
      },
    };
  }
}