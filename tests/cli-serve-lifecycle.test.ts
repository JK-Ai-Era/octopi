/**
 * 服务生命周期面的 WebUI 归属矩阵（大哥拍板 2026-12-14）：
 * - `octopi serve start` / `serve stop` 挂 WebUI 生命周期（全栈起停）；
 * - `octopi serve restart` 与 POST /api/v1/service/restart 同义——只换网关进程树
 *   （gateway + run/knowledge 等子服务随树换代），WebUI 不动；
 * - 全栈重启 = `serve stop` + `serve start`。
 * 防回退钉子：restart 路径不得触达 webuiStartCommand/webuiStopCommand。
 * 进程面全部 mock（process-utils / node:child_process），不拉真实网关。
 * 注：start 流程含 waitForKnowledgeLines（最多 5s，等真实网关的 [Knowledge] 终态）——
 * 测试无网关写日志会吃满，属产品行为，给显式测试超时而非给产品开测试后门。
 */
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

/** mock 共享可变状态（vi.hoisted：mock 工厂在 hoist 期执行，只能引 hoisted 量） */
const fake = vi.hoisted(() => ({
  /** findPidOnPort 脚本（按调用序弹出；耗尽后回 sticky） */
  portPidScript: [] as Array<number | undefined>,
  portPidSticky: undefined as number | undefined,
  webuiStart: 0,
  webuiStop: 0,
  spawned: 0,
}));

vi.mock('../src/cli/process-utils.js', () => ({
  delay: async () => {},
  describeKillRecovery: (pid: number) => ({ lead: `pid ${pid}`, command: 'octopi serve stop' }),
  findPidOnPort: () => {
    if (fake.portPidScript.length > 0) return fake.portPidScript.shift();
    return fake.portPidSticky;
  },
  getProcessName: () => 'fake-gateway',
  isProcessAlive: () => false,
  killProcess: async () => true,
  killProcessOnPort: async () => true,
}));

vi.mock('node:child_process', () => ({
  spawn: () => {
    fake.spawned += 1;
    return {
      pid: 424242,
      unref: () => {},
      // 'exit'/'error' 永不触发：就绪由 waitGatewayReady 的端口命中路径返回
      once: () => {},
      on: () => {},
    };
  },
}));

vi.mock('../src/cli/webui.js', () => ({
  webuiStartCommand: async () => {
    fake.webuiStart += 1;
  },
  webuiStopCommand: async () => {
    fake.webuiStop += 1;
  },
}));

import { serveStartCommand, serveStopCommand, serveRestartCommand } from '../src/cli/daemon.js';
import type { CliArgs } from '../src/cli/args.js';

const FAKE_PID = 424242;

describe('服务生命周期的 WebUI 归属矩阵', () => {
  let home: string;
  let exitSpy: ReturnType<typeof vi.spyOn>;
  // 端口取不易撞的高位值：identifyPortOccupant 的真 fetch 连接被拒即 'none'
  const args = { config: '/tmp/octopi-serve-lifecycle-test.json', port: 49317 } as unknown as CliArgs;

  beforeEach(() => {
    home = mkdtempSync(join(tmpdir(), 'octopi-serve-lifecycle-'));
    process.env.OCTOPI_HOME = home;
    fake.webuiStart = 0;
    fake.webuiStop = 0;
    fake.spawned = 0;
    // 预检看到端口空（脚本首调），就绪探测命中假 pid（sticky）；
    // restart 用例自己多脚本一个 undefined（stop 半程多一次端口查询）
    fake.portPidScript = [undefined];
    fake.portPidSticky = FAKE_PID;
    exitSpy = vi.spyOn(process, 'exit').mockImplementation((() => undefined) as never);
    vi.spyOn(console, 'log').mockImplementation(() => undefined);
    vi.spyOn(console, 'warn').mockImplementation(() => undefined);
    vi.spyOn(console, 'error').mockImplementation(() => undefined);
  });

  afterEach(() => {
    vi.restoreAllMocks();
    delete process.env.OCTOPI_HOME;
    rmSync(home, { recursive: true, force: true });
  });

  it(
    'serve start（缺省）→ 起网关树 + WebUI（全栈起）',
    async () => {
      await serveStartCommand(args);
      expect(fake.spawned).toBe(1); // 网关守护进程拉起
      expect(fake.webuiStart).toBe(1); // start 挂 WebUI 起动
      expect(exitSpy).toHaveBeenCalledWith(0);
    },
    15_000,
  );

  it('serve stop（缺省）→ 停网关 + WebUI（全栈停）', async () => {
    await serveStopCommand();
    expect(fake.webuiStop).toBe(1); // stop 挂 WebUI 停止
  });

  it('serve stop（webui:false）→ 只停网关（restart 半程）', async () => {
    await serveStopCommand({}, { webui: false });
    expect(fake.webuiStop).toBe(0);
  });

  it(
    'serve restart → 换网关树但 WebUI 不动（与 API 重启同义的防回退钉子）',
    async () => {
      // stop 半程多一次端口查询（resolveGatewayPid），脚本补一个 undefined
      fake.portPidScript = [undefined, undefined];
      await serveRestartCommand(args);
      expect(fake.spawned).toBe(1); // 新网关树拉起
      expect(fake.webuiStart).toBe(0); // 重启不碰 WebUI（大哥拍板 2026-12-14）
      expect(fake.webuiStop).toBe(0);
    },
    15_000,
  );
});
