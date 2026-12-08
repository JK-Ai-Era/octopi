/**
 * PulseScheduler — gateway 脉搏调度器（P0c A′，fleet 形状）
 *
 * 覆盖：周期单发 / runOnStart 首跳 / resync 对账（增删改）/ 归属决策（首见分配 +
 * 持有者消失转移 + key 拆除）/ 失败 fail-soft / stop。驱动面用假 fleet，验契约不碰真进程。
 */

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { PulseScheduler, type PulseFleet, type PulsePhaseStore } from '../packages/gateway/src/gateway/pulse-scheduler.js';
import type { PulseSpec } from '../packages/engine/src/harness/activation/run-protocol.js';

interface FakeFleet extends PulseFleet {
  inventory: Array<{ instanceId: string; spec: PulseSpec }>;
  fired: Array<{ instanceId: string; key: string }>;
  failKeys: Set<string>;
  owners: Map<string, string>;
}

function makeFleet(inventory: Array<{ instanceId: string; spec: PulseSpec }>): FakeFleet {
  return {
    inventory,
    fired: [],
    failKeys: new Set(),
    owners: new Map(),
    async pulseInventory() {
      return this.inventory;
    },
    async pulse(key: string) {
      if (this.failKeys.has(key)) throw new Error(`boom: ${key}`);
      this.fired.push({ instanceId: this.owners.get(key) ?? '?', key });
    },
    setPulseOwner(key: string, instanceId: string) {
      this.owners.set(key, instanceId);
    },
    resolvePulseOwner(key: string) {
      return this.owners.get(key);
    },
    clearPulseOwner(key: string) {
      this.owners.delete(key);
    },
  };
}

const keys = (fleet: FakeFleet): string[] => fleet.fired.map((f) => f.key);

/** 内存相位 store（验证 PulsePhaseStore 契约；持久实现见 pulse-phase-store.test.ts） */
function makePhase(initial: Record<string, number> = {}) {
  const state: Record<string, number> = { ...initial };
  return {
    state,
    load: (): Record<string, number> => ({ ...state }),
    save: (s: Readonly<Record<string, number>>): void => {
      for (const k of Object.keys(state)) delete state[k];
      Object.assign(state, s);
    },
  } satisfies PulsePhaseStore & { state: Record<string, number> };
}

describe('PulseScheduler', () => {
  beforeEach(() => {
    vi.useFakeTimers();
  });

  afterEach(() => {
    vi.useRealTimers();
  });

  it('fires each key on its interval (single source, single fire)', async () => {
    const fleet = makeFleet([
      { instanceId: 'run-0', spec: { key: 'a:fast', intervalMs: 1000 } },
      { instanceId: 'run-0', spec: { key: 'a:slow', intervalMs: 5000 } },
    ]);
    const scheduler = new PulseScheduler({ fleet });
    await scheduler.start();

    await vi.advanceTimersByTimeAsync(1000);
    expect(keys(fleet)).toEqual(['a:fast']);
    await vi.advanceTimersByTimeAsync(4000);
    expect(keys(fleet)).toEqual(['a:fast', 'a:fast', 'a:fast', 'a:fast', 'a:fast', 'a:slow']);
    scheduler.stop();
  });

  it('runOnStart fires exactly one immediate first hop', async () => {
    const fleet = makeFleet([
      { instanceId: 'run-0', spec: { key: 'a:first', intervalMs: 100_000, runOnStart: true } },
      { instanceId: 'run-0', spec: { key: 'a:lazy', intervalMs: 100_000 } },
    ]);
    const scheduler = new PulseScheduler({ fleet });
    await scheduler.start();

    expect(keys(fleet)).toEqual(['a:first']);
    await vi.advanceTimersByTimeAsync(200_000);
    // 首跳 1 次 + interval(100s) 在 t=100s/200s 各 1 次 = a:first×3；a:lazy×2（同刻按注册序交错）
    expect(keys(fleet)).toEqual(['a:first', 'a:first', 'a:lazy', 'a:first', 'a:lazy']);
    scheduler.stop();
  });

  it('resync drops vanished keys and rebuilds changed intervals', async () => {
    const fleet = makeFleet([
      { instanceId: 'run-0', spec: { key: 'a:keep', intervalMs: 1000 } },
      { instanceId: 'run-0', spec: { key: 'a:gone', intervalMs: 1000 } },
    ]);
    const scheduler = new PulseScheduler({ fleet });
    await scheduler.start();

    await vi.advanceTimersByTimeAsync(1000);
    expect(fleet.fired).toHaveLength(2);

    // a:gone 消失（归属表随之拆除）；a:keep 周期 1000→5000（重建不重发首跳）；a:new 加入
    fleet.inventory = [
      { instanceId: 'run-0', spec: { key: 'a:keep', intervalMs: 5000 } },
      { instanceId: 'run-0', spec: { key: 'a:new', intervalMs: 1000 } },
    ];
    await scheduler.resync();
    expect(fleet.fired).toHaveLength(2);
    expect(fleet.owners.has('a:gone')).toBe(false);

    await vi.advanceTimersByTimeAsync(1000);
    expect(keys(fleet).slice(2)).toEqual(['a:new']);
    scheduler.stop();
  });

  it('assigns ownership on first sight and transfers when holder vanishes', async () => {
    // 同 key 双副本自述：首见分配 run-a；run-a 消失后转移 run-b
    const fleet = makeFleet([
      { instanceId: 'run-a', spec: { key: 'x:shared', intervalMs: 1000 } },
      { instanceId: 'run-b', spec: { key: 'x:shared', intervalMs: 1000 } },
    ]);
    const scheduler = new PulseScheduler({ fleet });
    await scheduler.start();

    expect(fleet.owners.get('x:shared')).toBe('run-a');
    await vi.advanceTimersByTimeAsync(1000);
    expect(fleet.fired).toEqual([{ instanceId: 'run-a', key: 'x:shared' }]);

    // 持有实例消失 → 归属转移（不再双发：同 key 全 fleet 同时至多一个持有者）
    fleet.inventory = [{ instanceId: 'run-b', spec: { key: 'x:shared', intervalMs: 1000 } }];
    await scheduler.resync();
    expect(fleet.owners.get('x:shared')).toBe('run-b');
    await vi.advanceTimersByTimeAsync(1000);
    expect(fleet.fired.at(-1)).toEqual({ instanceId: 'run-b', key: 'x:shared' });
    scheduler.stop();
  });

  it('pulse failure is fail-soft (warn only, scheduling continues)', async () => {
    const fleet = makeFleet([{ instanceId: 'run-0', spec: { key: 'a:bad', intervalMs: 1000 } }]);
    fleet.failKeys.add('a:bad');
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    const scheduler = new PulseScheduler({ fleet });
    await scheduler.start();

    await vi.advanceTimersByTimeAsync(2000);
    expect(fleet.fired).toHaveLength(0);
    expect(warn).toHaveBeenCalledTimes(2);
    warn.mockRestore();
    scheduler.stop();
  });

  it('resync failure keeps existing schedule (no silent reset)', async () => {
    const fleet = makeFleet([{ instanceId: 'run-0', spec: { key: 'a:keep', intervalMs: 1000 } }]);
    const scheduler = new PulseScheduler({ fleet });
    await scheduler.start();

    fleet.pulseInventory = async () => {
      throw new Error('instance down');
    };
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    await scheduler.resync();
    expect(warn).toHaveBeenCalled();
    warn.mockRestore();

    await vi.advanceTimersByTimeAsync(1000);
    expect(keys(fleet)).toEqual(['a:keep']);
    scheduler.stop();
  });

  it('stop halts all scheduling', async () => {
    const fleet = makeFleet([{ instanceId: 'run-0', spec: { key: 'a:x', intervalMs: 1000 } }]);
    const scheduler = new PulseScheduler({ fleet });
    await scheduler.start();
    scheduler.stop();

    await vi.advanceTimersByTimeAsync(5000);
    expect(fleet.fired).toHaveLength(0);
    expect(scheduler.activeKeys()).toHaveLength(0);
  });

  it('首跳按 startupDelayMs 错峰：deadline 首见即定，key 重现不重置、已首跳不重发', async () => {
    const lateSpec: PulseSpec = {
      key: 'a:late',
      intervalMs: 10_000_000,
      runOnStart: true,
      startupDelayMs: 600_000,
    };
    const fleet = makeFleet([
      { instanceId: 'run-0', spec: { key: 'a:now', intervalMs: 10_000_000, runOnStart: true, startupDelayMs: 0 } },
      { instanceId: 'run-0', spec: lateSpec },
    ]);
    const scheduler = new PulseScheduler({ fleet });
    await scheduler.start();
    expect(keys(fleet)).toEqual(['a:now']); // delay 0 立即；late 延后

    // pending 中 key 拆除再重现：deadline 不重置（防重挂载快于延迟时饿死）
    fleet.inventory = [
      { instanceId: 'run-0', spec: { key: 'a:now', intervalMs: 10_000_000, runOnStart: true, startupDelayMs: 0 } },
    ];
    await scheduler.resync();
    fleet.inventory = [
      { instanceId: 'run-0', spec: { key: 'a:now', intervalMs: 10_000_000, runOnStart: true, startupDelayMs: 0 } },
      { instanceId: 'run-0', spec: { ...lateSpec, startupDelayMs: 600_000 } },
    ];
    await scheduler.resync();
    await vi.advanceTimersByTimeAsync(600_000);
    expect(keys(fleet).filter((k) => k === 'a:late')).toHaveLength(1); // 按原 deadline 恰好一次

    // 已首跳的 key 拆除重现 → 不再首跳（重挂载 ≠ 重启）
    fleet.inventory = [];
    await scheduler.resync();
    fleet.inventory = [{ instanceId: 'run-0', spec: { ...lateSpec, startupDelayMs: 0 } }];
    await scheduler.resync();
    expect(keys(fleet).filter((k) => k === 'a:late')).toHaveLength(1);
    scheduler.stop();
  });

  it('pending 首跳不因重复 resync 二次 arm；stop 清 pending', async () => {
    const fleet = makeFleet([
      { instanceId: 'run-0', spec: { key: 'a:hold', intervalMs: 10_000_000, runOnStart: true, startupDelayMs: 600_000 } },
    ]);
    const scheduler = new PulseScheduler({ fleet });
    await scheduler.start();
    await scheduler.resync();
    await scheduler.resync(); // 同参重复对账 → 不重 arm
    await vi.advanceTimersByTimeAsync(600_000);
    expect(keys(fleet).filter((k) => k === 'a:hold')).toHaveLength(1);

    const fleet2 = makeFleet([
      { instanceId: 'run-0', spec: { key: 'a:pend', intervalMs: 10_000_000, runOnStart: true, startupDelayMs: 600_000 } },
    ]);
    const s2 = new PulseScheduler({ fleet: fleet2 });
    await s2.start();
    s2.stop();
    await vi.advanceTimersByTimeAsync(1_200_000);
    expect(keys(fleet2)).toEqual([]); // pending 已随 stop 清掉
  });

  it('stop 后 resync 不再重建调度（停机闸门 + await 后代际复检）', async () => {
    const fleet = makeFleet([
      { instanceId: 'run-0', spec: { key: 'a:gate', intervalMs: 10_000_000, runOnStart: true } },
    ]);
    const scheduler = new PulseScheduler({ fleet });
    await scheduler.start(); // 首跳 1 次
    scheduler.stop();
    await scheduler.resync(); // 闸门挡：不得重建 timer/首跳
    await vi.advanceTimersByTimeAsync(300_000);
    expect(keys(fleet).filter((k) => k === 'a:gate')).toHaveLength(1); // 仅 start 的首跳，无 tick
  });

  // ── OP-9R：持久相位 + 逾期补跳 ──

  it('逾期补跳：持久相位显示欠账时缺省 fire_once 补一跳后重排', async () => {
    const fleet = makeFleet([{ instanceId: 'run-0', spec: { key: 'a:due', intervalMs: 1000 } }]);
    const phase = makePhase({ 'a:due': Date.now() - 5000 });
    const scheduler = new PulseScheduler({ fleet, phaseStore: phase });
    await scheduler.start();
    expect(keys(fleet)).toEqual(['a:due']); // 逾期补一跳
    await vi.advanceTimersByTimeAsync(1000);
    expect(keys(fleet)).toEqual(['a:due', 'a:due']); // 补跳后从补跳时刻重排
    scheduler.stop();
  });

  it('逾期 skip：顺延不补（对齐 ScheduleCatchUp 的 skip 语义）', async () => {
    const fleet = makeFleet([
      { instanceId: 'run-0', spec: { key: 'a:due', intervalMs: 1000, catchUp: 'skip' } },
    ]);
    const phase = makePhase({ 'a:due': Date.now() - 5000 });
    const scheduler = new PulseScheduler({ fleet, phaseStore: phase });
    await scheduler.start();
    expect(keys(fleet)).toEqual([]);
    await vi.advanceTimersByTimeAsync(1000);
    expect(keys(fleet)).toEqual(['a:due']);
    scheduler.stop();
  });

  it('未逾期不补；runOnStart 逾期只走首跳不双发', async () => {
    const fleet = makeFleet([
      { instanceId: 'run-0', spec: { key: 'a:fresh', intervalMs: 1000 } },
      { instanceId: 'run-0', spec: { key: 'a:start', intervalMs: 1000, runOnStart: true } },
    ]);
    const now = Date.now();
    const phase = makePhase({ 'a:fresh': now - 100, 'a:start': now - 5000 });
    const scheduler = new PulseScheduler({ fleet, phaseStore: phase });
    await scheduler.start();
    expect(keys(fleet)).toEqual(['a:start']); // fresh 未逾期不补；start 逾期仅首跳一次
    scheduler.stop();
  });

  it('点火即记账（失败同记，防补跳重试风暴）；stop 保留相位', async () => {
    const fleet = makeFleet([{ instanceId: 'run-0', spec: { key: 'a:bad', intervalMs: 1000 } }]);
    fleet.failKeys.add('a:bad');
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    const phase = makePhase();
    const scheduler = new PulseScheduler({ fleet, phaseStore: phase });
    await scheduler.start();
    await vi.advanceTimersByTimeAsync(1000);
    expect(fleet.fired).toHaveLength(0); // pulse 失败
    expect(phase.state['a:bad']).toBe(Date.now()); // 记账照写
    scheduler.stop();
    expect(phase.state['a:bad']).toBeDefined(); // stop 不清相位（停机重启要接续）
    warn.mockRestore();
  });

  it('重启接续：同 phaseStore 重建后未逾期不补跳', async () => {
    const phase = makePhase();
    const fleet1 = makeFleet([{ instanceId: 'run-0', spec: { key: 'a:keep', intervalMs: 1000 } }]);
    const s1 = new PulseScheduler({ fleet: fleet1, phaseStore: phase });
    await s1.start();
    await vi.advanceTimersByTimeAsync(1000); // fire → 记账
    s1.stop();

    const fleet2 = makeFleet([{ instanceId: 'run-1', spec: { key: 'a:keep', intervalMs: 1000 } }]);
    const s2 = new PulseScheduler({ fleet: fleet2, phaseStore: phase });
    await s2.start(); // 刚 fire 过 → 未逾期，不补
    expect(keys(fleet2)).toEqual([]);
    await vi.advanceTimersByTimeAsync(1000);
    expect(keys(fleet2)).toEqual(['a:keep']);
    s2.stop();
  });

  it('缺席宽限：相位保留至连续 3 轮缺席（误拆不丢账），到期清理孤儿（P1-2/P2-1）', async () => {
    const fleet = makeFleet([{ instanceId: 'run-0', spec: { key: 'a:gone', intervalMs: 1000 } }]);
    const phase = makePhase({ 'a:gone': Date.now() - 5000 });
    const scheduler = new PulseScheduler({ fleet, phaseStore: phase });
    await scheduler.start(); // 逾期补跳 → 记账
    expect(phase.state['a:gone']).toBeDefined();
    fleet.inventory = [];
    await scheduler.resync(); // 缺席 1 轮：调度即刻拆除，相位保留（可能只是实例不可达/换代）
    expect(phase.state['a:gone']).toBeDefined();
    await scheduler.resync(); // 2 轮仍保留
    expect(phase.state['a:gone']).toBeDefined();
    await scheduler.resync(); // 3 轮到期：真删除/孤儿 → 清
    expect(phase.state['a:gone']).toBeUndefined();
    scheduler.stop();
  });

  it('误拆保护：缺席 1 轮后重现，按保留相位判逾期补跳（P1-2）', async () => {
    const fleet = makeFleet([{ instanceId: 'run-0', spec: { key: 'a:blip', intervalMs: 1000 } }]);
    const phase = makePhase();
    const scheduler = new PulseScheduler({ fleet, phaseStore: phase });
    await scheduler.start(); // arm 锚点记账，未逾期不 fire
    expect(keys(fleet)).toEqual([]);
    fleet.inventory = [];
    await scheduler.resync(); // 缺席 1 轮：调度拆除，相位保留
    expect(phase.state['a:blip']).toBeDefined();
    await vi.advanceTimersByTimeAsync(1500); // 离锚已 1.5 个周期
    fleet.inventory = [{ instanceId: 'run-0', spec: { key: 'a:blip', intervalMs: 1000 } }];
    await scheduler.resync(); // 重现 = 新见 key，按保留相位判逾期 → 补跳
    expect(keys(fleet)).toEqual(['a:blip']);
    scheduler.stop();
  });

  it('P1-1：从未点火的 key 跨重启按 arm 锚点补跳（首火前不再饿死）', async () => {
    const phase = makePhase();
    const fleet1 = makeFleet([{ instanceId: 'run-0', spec: { key: 'a:cold', intervalMs: 1000 } }]);
    const s1 = new PulseScheduler({ fleet: fleet1, phaseStore: phase });
    await s1.start(); // arm 锚点，未逾期 → 不 fire
    expect(keys(fleet1)).toEqual([]);
    expect(phase.state['a:cold']).toBeDefined(); // 首火前已有账
    s1.stop();
    await vi.advanceTimersByTimeAsync(2500); // 进程死了 2.5 个周期，一跳都没 fire 过
    const fleet2 = makeFleet([{ instanceId: 'run-1', spec: { key: 'a:cold', intervalMs: 1000 } }]);
    const s2 = new PulseScheduler({ fleet: fleet2, phaseStore: phase });
    await s2.start();
    expect(keys(fleet2)).toEqual(['a:cold']); // 从未 fire 过也按锚点补跳
    s2.stop();
  });

  it('save 失败 fail-loud warn、调度不中断（P2-4）', async () => {
    const fleet = makeFleet([{ instanceId: 'run-0', spec: { key: 'a:x', intervalMs: 1000 } }]);
    const phase = makePhase();
    phase.save = () => {
      throw new Error('disk full');
    };
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    const scheduler = new PulseScheduler({ fleet, phaseStore: phase });
    await scheduler.start(); // 锚点 persist 失败 → warn
    expect(warn).toHaveBeenCalled();
    await vi.advanceTimersByTimeAsync(1000);
    expect(keys(fleet)).toEqual(['a:x']); // 调度照跑
    scheduler.stop();
    warn.mockRestore();
  });

  it('load 抛错 fail-loud warn + 从空相位起排（P2-4）', async () => {
    const fleet = makeFleet([{ instanceId: 'run-0', spec: { key: 'a:x', intervalMs: 1000 } }]);
    const phase = makePhase();
    phase.load = () => {
      throw new Error('io');
    };
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    const scheduler = new PulseScheduler({ fleet, phaseStore: phase });
    await scheduler.start();
    expect(warn).toHaveBeenCalled();
    expect(keys(fleet)).toEqual([]); // 空表 = 无逾期判定，正常起排
    scheduler.stop();
    warn.mockRestore();
  });

  it('catchUp 归一：显式 fire_once 与缺省等价，不触发 timer 重建（P2-6）', async () => {
    const fleet = makeFleet([{ instanceId: 'run-0', spec: { key: 'a:k', intervalMs: 1000 } }]);
    const scheduler = new PulseScheduler({ fleet, phaseStore: makePhase() });
    await scheduler.start();
    await vi.advanceTimersByTimeAsync(500);
    fleet.inventory = [
      { instanceId: 'run-0', spec: { key: 'a:k', intervalMs: 1000, catchUp: 'fire_once' } },
    ];
    await scheduler.resync(); // 归一等价 → 不重建 timer
    await vi.advanceTimersByTimeAsync(500);
    expect(keys(fleet)).toEqual(['a:k']); // 相位未被打断：t=1000 恰好一跳（重建则会延后）
    scheduler.stop();
  });

  it('spec 变更重建 timer 不误补跳（逾期判定只对新见 key）', async () => {
    const fleet = makeFleet([{ instanceId: 'run-0', spec: { key: 'a:k', intervalMs: 1000 } }]);
    const phase = makePhase({ 'a:k': Date.now() - 200 }); // 新鲜
    const scheduler = new PulseScheduler({ fleet, phaseStore: phase });
    await scheduler.start();
    expect(keys(fleet)).toEqual([]);
    fleet.inventory = [
      { instanceId: 'run-0', spec: { key: 'a:k', intervalMs: 500 } },
    ];
    await scheduler.resync(); // interval 变更 → 重建，不补
    expect(keys(fleet)).toEqual([]);
    scheduler.stop();
  });
});
