/**
 * PulseScheduler — gateway 侧脉搏调度器（P0c 脉搏单源，arch/service-topology-p0c.md §3 方案 A′）。
 *
 * 职责：收 run 实例池的脉搏自述（PulseSpec），按 intervalMs **单发**驱动——周期触发源
 * 结构性只存在于此（gateway 调度器单例，§5.4 触发面归属），run 实例零 self-arm 定时器。
 *
 * pulse lease（§5.2）：同一 pulseKey 全 fleet 同时至多一个持有实例。归属**表**在
 * FleetRunBackend（单一事实源），归属**决策**在此：首见分配 / 持有实例消失转移 /
 * key 消失拆除。gateway 不解释 key 的产品语义（opaque）。
 *
 * @module gateway/pulse-scheduler
 */

import type { PulseSpec } from '@octopi-agent/engine/harness/activation/run-protocol.js';

/** 脉搏 fleet 端口（FleetRunBackend 即其实现） */
export interface PulseFleet {
  /** 全实例脉搏自述（带来源实例；不可达实例缺席） */
  pulseInventory(): Promise<Array<{ instanceId: string; spec: PulseSpec }>>;
  /** 按归属表定向单发一跳（无归属 fail-loud） */
  pulse(key: string): Promise<void>;
  /** 归属写入（幂等；未注册实例 fail-loud） */
  setPulseOwner(key: string, instanceId: string): void;
  /** 归属查询（无归属 undefined） */
  resolvePulseOwner(key: string): string | undefined;
  /** 归属拆除（key 消失时清理） */
  clearPulseOwner(key: string): void;
}

/**
 * 脉搏相位持久端口（OP-9R 根治）：key → lastFireAt（epoch ms）。调度相位跨进程重启，
 * 使「重启清零 → 长 interval 结构性饿死」不再发生。实现侧为 gateway 装配注入的 JSON
 * 文件（OCTOPI_HOME）；不注入时仅内存记账（嵌入/测试场景），无持久保证。
 */
export interface PulsePhaseStore {
  /** 读回点火表（缺文件/首次 = 空表） */
  load(): Record<string, number>;
  /** 全量快照持久化（key 少、写频 = 点火频率，无需增量协议） */
  save(state: Readonly<Record<string, number>>): void;
}

/** 缺席宽限轮数：key 连续缺席 resync 达此轮数才清相位（单次缺席可能只是实例不可达/换代） */
const ABSENCE_GRACE_ROUNDS = 3;

/** catchUp 归一（缺省 'fire_once'；显式值与缺省语义等价，比较前归一防无谓重建 timer） */
const catchUpOf = (spec: PulseSpec): 'skip' | 'fire_once' => spec.catchUp ?? 'fire_once';

export class PulseScheduler {
  private readonly fleet: PulseFleet;
  private readonly phaseStore?: PulsePhaseStore;
  private readonly resyncMs: number;
  private readonly timers = new Map<string, ReturnType<typeof setInterval>>();
  /** 延迟首跳的 pending timer（stop/拆除时清掉，防残留活 timer） */
  private readonly firstFires = new Map<string, ReturnType<typeof setTimeout>>();
  /** 已首跳的 key（进程内记忆；key 重挂载不重复首跳，进程重启自然清零） */
  private readonly firstFired = new Set<string>();
  /** 首跳截止时刻（首见 key 即定、不随 key 重现重置——防重挂载快于延迟时饿死） */
  private readonly firstDeadline = new Map<string, number>();
  /** 点火时刻表（相位；随 phaseStore 持久，stop 不清——停机重启要接续） */
  private readonly lastFireAt = new Map<string, number>();
  /** key 连续缺席 resync 的轮数（相位宽限清理的计数，见 resync） */
  private readonly absentRounds = new Map<string, number>();
  private readonly specs = new Map<string, PulseSpec>();
  /** 同 key 的候选持有实例（key → instanceId 集合；归属转移的输入） */
  private readonly candidates = new Map<string, Set<string>>();
  private resyncTimer?: ReturnType<typeof setInterval>;
  private started = false;
  private stopped = false;

  /**
   * @param options - fleet（脉搏 fleet 端口）+ resyncMs（自述重收周期，默认 60s）
   *   + phaseStore（可选：相位持久端口；不注入 = 仅内存记账）
   */
  constructor(options: { fleet: PulseFleet; resyncMs?: number; phaseStore?: PulsePhaseStore }) {
    this.fleet = options.fleet;
    this.resyncMs = options.resyncMs ?? 60_000;
    this.phaseStore = options.phaseStore;
    if (this.phaseStore) {
      // 相位读回：坏 store 不阻断启动（fail-loud warn + 空表从头排，见 persist）
      try {
        for (const [key, at] of Object.entries(this.phaseStore.load())) {
          if (Number.isFinite(at)) this.lastFireAt.set(key, at);
        }
      } catch (err) {
        console.warn(
          `[Pulse] phase load failed（从空相位起排）: ${err instanceof Error ? err.message : String(err)}`,
        );
      }
    }
  }

  /** 启动：首收自述并开周期重收（实例换代后脉搏集可变） */
  async start(): Promise<void> {
    if (this.started) return;
    this.started = true;
    await this.resync();
    this.resyncTimer = setInterval(() => {
      void this.resync();
    }, this.resyncMs);
    (this.resyncTimer as { unref?: () => void }).unref?.();
  }

  /**
   * 重收自述并对账：归属决策（首见分配 / 持有者消失转移）、定时器增删改、key 拆除。
   * 拉取失败保持既有调度（fail-soft：实例短暂不可达不丢调度），fail-loud 打 warning。
   */
  async resync(): Promise<void> {
    // 停机后不得重建调度；未 start 的手动对账合法（装配/演练入口）
    if (this.stopped) return;
    let inventory: Array<{ instanceId: string; spec: PulseSpec }>;
    try {
      inventory = await this.fleet.pulseInventory();
    } catch (err) {
      console.warn(
        `[Pulse] resync failed（保持既有调度）: ${err instanceof Error ? err.message : String(err)}`,
      );
      return;
    }
    // await 期间 stop() 的代际复检：停机后不得再 arm 定时器/首跳
    if (this.stopped) return;

    // 按 key 归并候选实例（同 key 多副本自述同名——归属即去重）
    const byKey = new Map<string, { spec: PulseSpec; instances: Set<string> }>();
    for (const { instanceId, spec } of inventory) {
      let entry = byKey.get(spec.key);
      if (!entry) {
        entry = { spec, instances: new Set() };
        byKey.set(spec.key, entry);
      }
      entry.instances.add(instanceId);
    }

    // 归属决策：原持有者仍在候选中则保持；否则转移给首个候选
    for (const [key, entry] of byKey) {
      this.candidates.set(key, entry.instances);
      const owner = this.fleet.resolvePulseOwner(key);
      if (!owner || !entry.instances.has(owner)) {
        const next = [...entry.instances][0];
        this.fleet.setPulseOwner(key, next);
      }
    }

    // 定时器对账
    const seen = new Set(byKey.keys());
    for (const [key, entry] of byKey) {
      const existing = this.specs.get(key);
      if (
        existing &&
        existing.intervalMs === entry.spec.intervalMs &&
        existing.runOnStart === entry.spec.runOnStart &&
        existing.startupDelayMs === entry.spec.startupDelayMs &&
        catchUpOf(existing) === catchUpOf(entry.spec) &&
        this.timers.has(key)
      ) {
        continue;
      }
      const stale = this.timers.get(key);
      if (stale) {
        clearInterval(stale);
        this.timers.delete(key);
      }
      this.specs.set(key, entry.spec);
      const timer = setInterval(() => {
        void this.fire(key);
      }, entry.spec.intervalMs);
      (timer as { unref?: () => void }).unref?.();
      this.timers.set(key, timer);
      // 逾期补跳（OP-9R 根治「重启清零 → 长 interval 结构性饿死」）：仅本进程**新见** key
      // 判定（同进程 spec 变更/周期重建不是错过）。持久相位显示欠账（now − last ≥ intervalMs）：
      // 缺省 fire_once 补一跳，timer 自 arm 时刻重排（= 从补跳时刻起算，对齐 ScheduleCatchUp
      // 的 fire_once 语义）；catchUp='skip' 顺延不补。runOnStart 的 key 不另补——首跳即兜底
      // （fire 统一记账），一 key 启动至多一跳。
      if (!existing) {
        const last = this.lastFireAt.get(key);
        const overdue = last !== undefined && Date.now() - last >= entry.spec.intervalMs;
        if (overdue && catchUpOf(entry.spec) === 'fire_once' && !entry.spec.runOnStart) {
          void this.fire(key);
        }
        // 首 arm 锚点（评审 P1-1）：从未点火的 key 也要有相位起点——否则首火前无账可判，
        // timer 每进程从零起算，重启循环下长 interval 依旧饿死。fire 记账随后覆盖此锚点。
        if (!this.lastFireAt.has(key)) {
          this.lastFireAt.set(key, Date.now());
          this.persist();
        }
      }
      // 首跳（替代原 runOnStart 自跳）：deadline 首见即定、key 重现不重置（防重挂载快于
      // 延迟时饿死）；已首跳的 key 不再首跳（重挂载 ≠ 重启）；周期变更重建 timer 不重发
      if (entry.spec.runOnStart && !this.firstFired.has(key)) {
        const deadline =
          this.firstDeadline.get(key) ?? Date.now() + (entry.spec.startupDelayMs ?? 0);
        this.firstDeadline.set(key, deadline);
        if (!this.firstFires.has(key)) {
          const delay = deadline - Date.now();
          if (delay > 0) {
            const first = setTimeout(() => {
              this.firstFires.delete(key);
              this.firstFired.add(key);
              this.firstDeadline.delete(key);
              void this.fire(key);
            }, delay);
            (first as { unref?: () => void }).unref?.();
            this.firstFires.set(key, first);
          } else {
            this.firstFired.add(key);
            this.firstDeadline.delete(key);
            void this.fire(key);
          }
        }
      }
    }
    // 缺席对账：调度即刻拆除（缺席 = 不再驱动），但**相位宽限清理**——pulseInventory 对
    // 不可达实例是「成功缺席」（fleet-backend Promise.allSettled 跳过），单次缺席可能只是
    // 实例不可达/换代，不等于订阅移除（评审 P1-2）；连续缺席 ABSENCE_GRACE_ROUNDS 轮才清
    // 相位（同时剪掉停机期间删除留下的孤儿条目，评审 P2-1）。
    const stale = [...new Set([...this.specs.keys(), ...this.lastFireAt.keys()])];
    let phasePruned = false;
    for (const key of stale) {
      if (seen.has(key)) {
        this.absentRounds.delete(key);
        continue;
      }
      const rounds = (this.absentRounds.get(key) ?? 0) + 1;
      this.absentRounds.set(key, rounds);
      if (this.specs.has(key)) {
        const t = this.timers.get(key);
        if (t) clearInterval(t);
        this.timers.delete(key);
        const first = this.firstFires.get(key);
        if (first) clearTimeout(first);
        this.firstFires.delete(key);
        this.specs.delete(key);
        this.candidates.delete(key);
        this.fleet.clearPulseOwner(key);
      }
      if (rounds >= ABSENCE_GRACE_ROUNDS && this.lastFireAt.has(key)) {
        this.lastFireAt.delete(key);
        this.absentRounds.delete(key);
        phasePruned = true;
      }
    }
    if (phasePruned) this.persist();
  }

  private async fire(key: string): Promise<void> {
    // 点火即记账（成功/失败同记：失败不记会形成「重启即补跳重试」风暴，欠账留给下周期）
    this.lastFireAt.set(key, Date.now());
    this.persist();
    try {
      await this.fleet.pulse(key);
    } catch (err) {
      console.warn(`[Pulse] ${key} failed: ${err instanceof Error ? err.message : String(err)}`);
    }
  }

  /** 相位持久（fail-loud warn：写失败降级为仅内存记账，调度不中断） */
  private persist(): void {
    if (!this.phaseStore) return;
    try {
      this.phaseStore.save(Object.fromEntries(this.lastFireAt));
    } catch (err) {
      console.warn(
        `[Pulse] phase save failed（本跳相位未持久）: ${err instanceof Error ? err.message : String(err)}`,
      );
    }
  }

  /** 停止全部调度（归属表留在 fleet 随实例注销清理；相位 lastFireAt **保留**——停机重启要接续） */
  stop(): void {
    this.stopped = true;
    for (const t of this.timers.values()) clearInterval(t);
    this.timers.clear();
    for (const f of this.firstFires.values()) clearTimeout(f);
    this.firstFires.clear();
    this.specs.clear();
    this.candidates.clear();
    this.absentRounds.clear();
    if (this.resyncTimer) {
      clearInterval(this.resyncTimer);
      this.resyncTimer = undefined;
    }
    this.started = false;
  }

  /** 诊断：在调脉搏键 */
  activeKeys(): string[] {
    return [...this.timers.keys()];
  }

  /** 诊断：key 的候选持有实例 */
  candidatesOf(key: string): string[] {
    return [...(this.candidates.get(key) ?? [])];
  }
}
