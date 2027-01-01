/**
 * 服务重启面（POST /api/v1/service/restart）：只重启不停止。
 *
 * 路由闸钉住（拍板 #2 精神：重启会中断在途会话，非纯止血方向）：
 * - 无认证部署一律 503 `service_restart_unauthenticated`，闸前置不触达 gateway；
 * - acknowledgedSessionIds 必须是字符串数组（400）；
 * - 409 `service_restart_runs_active` 带未确认的在途会话清单；
 * - 202 仅在全部确认后返回。
 *
 * Gateway 语义钉住（requestServiceRestart 单源）：
 * - 未接线 serviceControl → 抛 `service_restart_unavailable`（不伪造成功）；
 * - 在途 Run 会话未被 ack 覆盖 → 拒并给全量清单（确认窗口内新增 Run 同样再拒）；
 * - 全确认 → serviceControl.restart() 恰好调用一次（重复触发幂等，不拉第二个助手）。
 */
import { describe, expect, it } from 'vitest';
import type { IncomingMessage, ServerResponse } from 'node:http';
import { WebApiRouter } from '@octopi-agent/gateway/web/api/router.js';
import { Gateway } from '@octopi-agent/gateway/gateway/gateway.js';
import type { ConfigApplyService } from '@octopi-agent/gateway/gateway/config-apply.js';
import type { GatewayConfig } from '@octopi-agent/gateway/types/gateway-config.js';
import { InMemorySessionStore } from '@octopi-agent/engine/integration/storage/memory.js';
import { AgentRuntime } from '@octopi-agent/engine/harness/activation/runtime.js';
import type { Trigger, RunRequest } from '@octopi-agent/engine/harness/activation/types.js';
import type { AgentEvent } from '@octopi-agent/core/primitives/event-bus.js';
import type { SessionData } from '@octopi-agent/engine/harness/session/types.js';
import { authInfoForTest } from '../helpers/gate-auth-info.js';

interface CallResult {
  status: number;
  body: { ok?: boolean; data?: unknown; error?: string } | null;
}

async function call(
  router: WebApiRouter,
  opts: { method: string; url: string; body?: unknown },
): Promise<CallResult> {
  const payload = opts.body === undefined ? '' : JSON.stringify(opts.body);
  const req = {
    url: opts.url,
    method: opts.method,
    headers: { host: 'localhost' },
    async *[Symbol.asyncIterator]() {
      if (payload) yield Buffer.from(payload);
    },
    on: () => undefined,
  } as unknown as IncomingMessage;
  let status = 0;
  let body: CallResult['body'] = null;
  const res = {
    writeHead(code: number) {
      status = code;
      return this;
    },
    setHeader() {
      return this;
    },
    end(out?: string) {
      body = out ? (JSON.parse(out) as CallResult['body']) : null;
      return this;
    },
  } as unknown as ServerResponse;
  await router.handle(req, res);
  return { status, body };
}

function makeRouter(opts: {
  identity?: string;
  requestServiceRestart?: (ack: string[]) => Promise<unknown>;
}): WebApiRouter {
  const stubGateway = {
    requestServiceRestart: (ack: string[]) => {
      if (opts.requestServiceRestart) return opts.requestServiceRestart(ack);
      return Promise.resolve({ restarting: true });
    },
  };
  return new WebApiRouter({
    gateway: stubGateway as unknown as Gateway,
    configApply: {} as unknown as ConfigApplyService,
    // 装配纪律（§9.5）：无钥部署 = noToken:{kind:'open'} 生产形状，不是「没给 authInfoOf」
    // （未标注在新契约下 fail-closed 'invalid'，不代表任何部署形态）
    ...(opts.identity === undefined
      ? {
          authInfoOf: (req: IncomingMessage) =>
            authInfoForTest(req, { resolveToken: () => null, noToken: { kind: 'open' } }),
        }
      : {
          approverIdentity: opts.identity,
          authInfoOf: (req: IncomingMessage) => authInfoForTest(req, { resolveToken: () => null }),
        }),
  });
}

describe('POST /service/restart 路由闸', () => {
  it('无认证部署一律 503 service_restart_unauthenticated，闸前置不触达 gateway', async () => {
    let touched = false;
    const router = makeRouter({
      requestServiceRestart: async () => {
        touched = true;
        return { restarting: true };
      },
    });
    const res = await call(router, {
      method: 'POST',
      url: '/api/v1/service/restart',
      body: { acknowledgedSessionIds: [] },
    });
    expect(res.status).toBe(503);
    expect(res.body?.error).toContain('service_restart_unauthenticated');
    expect(touched).toBe(false);
  });

  it('acknowledgedSessionIds 必须是字符串数组（400，不触达 gateway）', async () => {
    let touched = false;
    const router = makeRouter({
      identity: 'owner',
      requestServiceRestart: async () => {
        touched = true;
        return { restarting: true };
      },
    });
    for (const body of [{}, { acknowledgedSessionIds: 's1' }, { acknowledgedSessionIds: [1] }]) {
      const res = await call(router, { method: 'POST', url: '/api/v1/service/restart', body });
      expect(res.status).toBe(400);
    }
    expect(touched).toBe(false);
  });

  it('在途 Run 未确认 → 409 service_restart_runs_active + 会话清单', async () => {
    const runningSessions = [
      { sessionId: 's1', agentIds: ['a1'], title: '日报', runCount: 1 },
      { sessionId: 's2', agentIds: ['a1', 'a2'], title: null, runCount: 2 },
    ];
    const router = makeRouter({
      identity: 'owner',
      requestServiceRestart: async () => ({ restarting: false as const, runningSessions }),
    });
    const res = await call(router, {
      method: 'POST',
      url: '/api/v1/service/restart',
      body: { acknowledgedSessionIds: [] },
    });
    expect(res.status).toBe(409);
    expect(res.body?.error).toContain('service_restart_runs_active');
    expect((res.body?.data as { runningSessions: unknown }).runningSessions).toEqual(runningSessions);
  });

  it('全部确认 → 202 restarting，ack 原样透传', async () => {
    const seen: string[][] = [];
    const router = makeRouter({
      identity: 'owner',
      requestServiceRestart: async (ack) => {
        seen.push(ack);
        return { restarting: true as const };
      },
    });
    const res = await call(router, {
      method: 'POST',
      url: '/api/v1/service/restart',
      body: { acknowledgedSessionIds: ['s1', 's2'] },
    });
    expect(res.status).toBe(202);
    expect(res.body).toMatchObject({ ok: true, data: { restarting: true } });
    expect(seen).toEqual([['s1', 's2']]);
  });

  it('部署未接线重启能力 → 503 service_restart_unavailable 原文上抛', async () => {
    const router = makeRouter({
      identity: 'owner',
      requestServiceRestart: async () => {
        throw new Error('service_restart_unavailable: this deployment has no service control wiring');
      },
    });
    const res = await call(router, {
      method: 'POST',
      url: '/api/v1/service/restart',
      body: { acknowledgedSessionIds: [] },
    });
    expect(res.status).toBe(503);
    expect(res.body?.error).toContain('service_restart_unavailable');
  });

  it('其他异常 → 500 fail-loud', async () => {
    const router = makeRouter({
      identity: 'owner',
      requestServiceRestart: async () => {
        throw new Error('spawn blew up');
      },
    });
    const res = await call(router, {
      method: 'POST',
      url: '/api/v1/service/restart',
      body: { acknowledgedSessionIds: [] },
    });
    expect(res.status).toBe(500);
    expect(res.body?.error).toContain('spawn blew up');
  });
});

// ── Gateway.requestServiceRestart 语义（确认清单与幂等闸）──

function makeSession(sessionId: string, title?: string): SessionData {
  return {
    id: sessionId,
    agentId: 'a1',
    meta: {
      id: sessionId,
      agentId: 'a1',
      channelId: 'web',
      peerId: 'ui',
      status: 'idle',
      createdAt: Date.now(),
      sessionStartedAt: Date.now(),
      lastInteractionAt: Date.now(),
      updatedAt: Date.now(),
    },
    messages: [],
    steps: [],
    // 标题权威在 metadata（store 投影到 meta.title）；直接写 meta.title 会被投影重建抹掉
    metadata: title === undefined ? {} : { title },
    tasks: [],
  };
}

function trigger(id: string, sessionId: string): Trigger {
  return {
    id,
    type: 'message',
    agentId: 'a1',
    sessionId,
    payload: { kind: 'user_message', content: 'hi' },
  };
}

async function tick(): Promise<void> {
  await new Promise((resolve) => setTimeout(resolve, 0));
}

/** 在 gateway 的激活宿主上挂假执行腿并放行一个在途 Run（不 await——保持在途） */
function startHangingRun(gateway: Gateway, id: string, sessionId: string): Promise<unknown> {
  const runtime = (gateway as unknown as { runtime: AgentRuntime }).runtime;
  if (!runtime.listAgents().some((a) => a.agentId === 'a1')) {
    runtime.registerAgent({
      agentId: 'a1',
      dispatcher: {
        execute: async function* (req: RunRequest, signal: AbortSignal) {
          // 挂起保持在途；但必须响应 abort——否则 runtime.stop() 会永久等 run 结束
          await new Promise<void>((resolve) => {
            signal.addEventListener('abort', () => resolve(), { once: true });
          });
          yield { type: 'run.completed', sessionId: req.sessionId } as unknown as AgentEvent;
        },
      },
      resolveSession: (t) => t.sessionId ?? 'a1:main',
    });
  }
  return runtime.dispatch(trigger(id, sessionId));
}

async function makeGateway(opts: {
  restart?: () => Promise<void>;
  sessions?: SessionData[];
}): Promise<{ gateway: Gateway }> {
  const config = {
    agents: [
      {
        id: 'a1',
        model: { provider: 'mock', model: 'mock' },
        effectPolicy: { mode: 'workspace' },
      },
    ],
    ...(opts.restart ? { serviceControl: { restart: opts.restart } } : {}),
  } as unknown as GatewayConfig;
  const store = new InMemorySessionStore();
  for (const session of opts.sessions ?? []) {
    await store.save(session.id, session);
  }
  const gateway = new Gateway(config, store);
  const runtime = (gateway as unknown as { runtime: AgentRuntime }).runtime;
  await runtime.start();
  return { gateway };
}

describe('Gateway.requestServiceRestart 语义', () => {
  it('未接线 serviceControl → 抛 service_restart_unavailable（不伪造成功）', async () => {
    const { gateway } = await makeGateway({});
    await expect(gateway.requestServiceRestart([])).rejects.toThrow(/service_restart_unavailable/);
  });

  it('无在途 Run → 直接重启（restart 恰好一次）；重复触发幂等不再拉助手', async () => {
    let restarts = 0;
    const { gateway } = await makeGateway({
      restart: async () => {
        restarts += 1;
      },
    });
    const first = await gateway.requestServiceRestart([]);
    expect(first).toEqual({ restarting: true });
    const second = await gateway.requestServiceRestart([]);
    expect(second).toEqual({ restarting: true });
    expect(restarts).toBe(1); // 幂等闸：第二次不重拉 respawn 助手
  });

  it('并发触发共享同一次安排（restart 恰好一次，不拉双助手）', async () => {
    let restarts = 0;
    let releaseRestart!: () => void;
    const restartGate = new Promise<void>((resolve) => {
      releaseRestart = resolve;
    });
    const { gateway } = await makeGateway({
      restart: async () => {
        restarts += 1;
        await restartGate; // 让安排在途，制造并发窗口
      },
    });
    const p1 = gateway.requestServiceRestart([]);
    const p2 = gateway.requestServiceRestart([]); // 与 p1 同窗口并发
    releaseRestart(); // 放行安排，然后收两个结果
    const [first, second] = await Promise.all([p1, p2]);
    expect(first).toEqual({ restarting: true });
    expect(second).toEqual({ restarting: true });
    expect(restarts).toBe(1); // 并发窗口内只允许一个 respawn 助手（评审 M1）
  });

  it('在途 Run 未确认 → 拒并带全量会话清单（标题/agent/Run 数如实）', async () => {
    let restarts = 0;
    const { gateway } = await makeGateway({
      restart: async () => {
        restarts += 1;
      },
      sessions: [makeSession('s1', '日报会话'), makeSession('s2')],
    });
    const run1 = startHangingRun(gateway, 'r1', 's1');
    const run2 = startHangingRun(gateway, 'r2', 's1');
    const run3 = startHangingRun(gateway, 'r3', 's2');
    await tick();

    const result = await gateway.requestServiceRestart([]);
    expect(result.restarting).toBe(false);
    if (result.restarting) throw new Error('unreachable');
    expect(result.runningSessions).toHaveLength(2);
    const byId = new Map(result.runningSessions.map((s) => [s.sessionId, s]));
    expect(byId.get('s1')).toMatchObject({
      sessionId: 's1',
      agentIds: ['a1'],
      title: '日报会话',
      runCount: 2,
    });
    expect(byId.get('s2')).toMatchObject({ sessionId: 's2', title: null, runCount: 1 });
    expect(restarts).toBe(0);

    // 确认清单只覆盖部分 → 仍然拒（确认窗口内不得静默中断未确认会话）
    const partial = await gateway.requestServiceRestart(['s1']);
    expect(partial.restarting).toBe(false);

    // 全覆盖 → 重启
    const full = await gateway.requestServiceRestart(['s1', 's2']);
    expect(full).toEqual({ restarting: true });
    expect(restarts).toBe(1);

    const runtime = (gateway as unknown as { runtime: AgentRuntime }).runtime;
    await runtime.stop(); // abort 在途 run（测试收尾）
    await Promise.allSettled([run1, run2, run3]);
  });

  it('restart() 抛错 → 上浮且幂等闸复位（修复后可重试）', async () => {
    let calls = 0;
    const { gateway } = await makeGateway({
      restart: async () => {
        calls += 1;
        if (calls === 1) throw new Error('spawn blew up');
      },
    });
    await expect(gateway.requestServiceRestart([])).rejects.toThrow(/spawn blew up/);
    const retry = await gateway.requestServiceRestart([]);
    expect(retry).toEqual({ restarting: true });
    expect(calls).toBe(2);
  });
});
