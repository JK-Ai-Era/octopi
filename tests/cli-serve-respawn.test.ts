/**
 * `octopi serve respawn <pid>`（服务重启 API 的 respawn 助手）时序分支（评审 M2）：
 * - 旧进程按时退出 → 重拉一次（serveStartCommand 语义由 deps.start 承接）；
 * - 超时未退且归属确认（pid 文件登记）→ 强杀后重拉；
 * - 强杀被拒（防自残守卫：API 路径助手是旧网关之子）→ 旧网关在优雅退出轨道上，
 *   给退出宽限后照样收敛重拉（2026-12-18 现场：停机 ~65-70s，旧 30s 窗必失败）；
 * - 两窗尽仍活（强杀后 / 拒杀后）→ fail-loud（退出码 1，不重拉、不半重启）；
 * - 无归属（pid 文件不符/缺失）→ 拒绝强杀（不误杀无关进程）；
 * - 非法/自指 pid → 直接失败。
 * 进程面走注入缝（ServeRespawnDeps），不真杀进程。
 */
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { serveRespawnCommand, type ServeRespawnDeps } from '../src/cli/daemon.js';
import type { CliArgs } from '../src/cli/args.js';

interface FakeState {
  alive: boolean;
  clock: number;
  kills: number;
  starts: number;
}

function harness(opts: {
  /** 首次 isProcessAlive 的返回；配合 diesOnDelay/diesAtClockMs 控制退出时机 */
  alive: boolean;
  /** 第一次 delay 后是否翻为已死（模拟旧进程按时退出） */
  diesOnDelay?: boolean;
  /** 时钟推进到该毫秒数后翻为已死（模拟 graceful 停机慢清理） */
  diesAtClockMs?: number;
  /** killProcess 调用后是否翻为已死（false = 强杀后仍活） */
  killChangesAlive?: boolean;
  /** killProcess 返回值（false = 防自残守卫拒绝杀，API 重启路径常态） */
  killReturn?: boolean;
  /** pid 文件登记归属（true = pid 文件指向 waitPid 4242） */
  owned?: boolean;
}): { deps: ServeRespawnDeps; state: FakeState } {
  const state: FakeState = { alive: opts.alive, clock: 0, kills: 0, starts: 0 };
  const deps: ServeRespawnDeps = {
    isProcessAlive: () => state.alive,
    killProcess: async () => {
      state.kills += 1;
      if (opts.killChangesAlive !== false) state.alive = false;
      return opts.killReturn ?? true;
    },
    delay: async (ms: number) => {
      state.clock += ms;
      if (opts.diesOnDelay) state.alive = false;
      if (opts.diesAtClockMs !== undefined && state.clock >= opts.diesAtClockMs) {
        state.alive = false;
      }
    },
    now: () => state.clock,
    readPidFile: () => (opts.owned ? { pid: 4242 } : null),
    start: async () => {
      state.starts += 1;
    },
  };
  return { deps, state };
}

const args = { target: '4242' } as unknown as CliArgs;

describe('serveRespawnCommand 时序分支', () => {
  let exitSpy: ReturnType<typeof vi.spyOn>;

  beforeEach(() => {
    exitSpy = vi.spyOn(process, 'exit').mockImplementation((() => undefined) as never);
    vi.spyOn(console, 'error').mockImplementation(() => undefined);
    vi.spyOn(console, 'warn').mockImplementation(() => undefined);
    vi.spyOn(console, 'log').mockImplementation(() => undefined);
  });

  afterEach(() => {
    vi.restoreAllMocks();
  });

  it('旧进程按时退出 → 重拉一次，不走强杀', async () => {
    const { deps, state } = harness({ alive: true, diesOnDelay: true, owned: true });
    await serveRespawnCommand(args, deps);
    expect(state.starts).toBe(1);
    expect(state.kills).toBe(0);
    expect(exitSpy).not.toHaveBeenCalled();
  });

  it('助手启动时旧进程已退 → 直接重拉', async () => {
    const { deps, state } = harness({ alive: false, owned: true });
    await serveRespawnCommand(args, deps);
    expect(state.starts).toBe(1);
    expect(state.kills).toBe(0);
    expect(exitSpy).not.toHaveBeenCalled();
  });

  it('超时未退（归属确认）→ 强杀兜底后重拉', async () => {
    const { deps, state } = harness({ alive: true, owned: true });
    await serveRespawnCommand(args, deps);
    expect(state.kills).toBe(1); // 90s 宽限耗尽后强杀
    expect(state.starts).toBe(1); // 强杀生效 → 重拉
    expect(exitSpy).not.toHaveBeenCalled();
  });

  it('强杀被拒（守卫不杀祖先）→ 退出宽限内自行退完 → 照样重拉（2026-12-18 现场回归）', async () => {
    const { deps, state } = harness({
      alive: true,
      owned: true,
      killChangesAlive: false,
      killReturn: false,
      diesAtClockMs: 95_000, // 第一窗 90s 未退，拒杀后 5s 内 graceful 退出
    });
    await serveRespawnCommand(args, deps);
    expect(state.kills).toBe(1);
    expect(state.starts).toBe(1); // 拒杀 ≠ 失败：退出轨道上收敛即重拉
    expect(exitSpy).not.toHaveBeenCalled();
  });

  it('强杀后仍活（kill 谎报确认）→ settle 后 fail-loud，不重拉', async () => {
    const { deps, state } = harness({ alive: true, owned: true, killChangesAlive: false });
    await serveRespawnCommand(args, deps);
    expect(state.kills).toBe(1);
    expect(state.starts).toBe(0);
    expect(exitSpy).toHaveBeenCalledWith(1);
  });

  it('拒杀且两窗尽仍活 → fail-loud，不重拉（不半重启）', async () => {
    const { deps, state } = harness({
      alive: true,
      owned: true,
      killChangesAlive: false,
      killReturn: false,
    });
    await serveRespawnCommand(args, deps);
    expect(state.kills).toBe(1);
    expect(state.starts).toBe(0);
    expect(exitSpy).toHaveBeenCalledWith(1);
  });

  it('无归属（pid 文件不符/缺失）→ 拒绝强杀，fail-loud', async () => {
    const { deps, state } = harness({ alive: true, owned: false });
    await serveRespawnCommand(args, deps);
    expect(state.kills).toBe(0); // 不误杀无关进程（评审 m5）
    expect(state.starts).toBe(0);
    expect(exitSpy).toHaveBeenCalledWith(1);
  });

  it('非法 pid / 自指 pid → 直接失败，不动任何进程', async () => {
    const { deps, state } = harness({ alive: true, owned: true });
    await serveRespawnCommand({ target: undefined } as unknown as CliArgs, deps);
    await serveRespawnCommand({ target: 'not-a-pid' } as unknown as CliArgs, deps);
    await serveRespawnCommand({ target: String(process.pid) } as unknown as CliArgs, deps);
    expect(state.kills).toBe(0);
    expect(state.starts).toBe(0);
    expect(exitSpy).toHaveBeenCalledWith(1);
    expect(exitSpy).toHaveBeenCalledTimes(3);
  });
});
