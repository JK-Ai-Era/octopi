/**
 * web 面最小认证回归：
 * 1) WS 事件广播不过未认证 session（含 `*` 系统级广播）——审批卡与事件不漏给匿名连接；
 * 2) 审批署名取认证身份（approverIdentity 优先于客户端自报）。
 *
 * 规格：docs/KNOWN-ISSUES HITL 单模型段（审批归因可信度）。
 */
import { describe, it, expect, afterEach } from 'vitest';
import WebSocket from 'ws';
import { mkUser } from './helpers/gate-auth-info.js';
import type { IncomingMessage, ServerResponse } from 'node:http';

import { HttpChannelAdapter } from '@octopi-agent/gateway/protocols/http.js';
import { WebApiRouter } from '@octopi-agent/gateway/web/api/router.js';

const PORT = 19191;

describe('WS 事件面未认证不漏（含 * 系统级广播）', () => {
  let adapter: HttpChannelAdapter | undefined;

  afterEach(async () => {
    await adapter?.stop();
    adapter = undefined;
  });

  it('未认证连接收不到广播、消息被拒；auth 后正常收', async () => {
    adapter = new HttpChannelAdapter({
      port: PORT,
      host: '127.0.0.1',
      path: '/messages',
      apiKey: 'k-test',
      enableWebSocket: true,
    });
    await adapter.start(async () => {});

    const anon = new WebSocket(`ws://127.0.0.1:${PORT}/ws`);
    const authed = new WebSocket(`ws://127.0.0.1:${PORT}/ws`);
    const anonGot: string[] = [];
    const authedGot: string[] = [];
    anon.on('message', (d) => anonGot.push(String(d)));
    authed.on('message', (d) => authedGot.push(String(d)));

    await new Promise<void>((resolve) => {
      let opened = 0;
      const onOpen = (): void => {
        opened += 1;
        if (opened === 2) resolve();
      };
      anon.on('open', onOpen);
      authed.on('open', onOpen);
    });

    // 未认证发消息 → 拒绝；另一条送 auth
    anon.send(JSON.stringify({ type: 'subscribe', sessionId: 's1' }));
    authed.send(JSON.stringify({ type: 'auth', token: 'k-test' }));
    await new Promise((r) => setTimeout(r, 150));

    adapter.broadcastEvent('*', { type: 'sys.ping', timestamp: Date.now() } as never);
    await new Promise((r) => setTimeout(r, 250));

    expect(anonGot.some((m) => m.includes('sys.ping'))).toBe(false);
    expect(anonGot.some((m) => m.includes('Unauthorized'))).toBe(true);
    expect(authedGot.some((m) => m.includes('sys.ping'))).toBe(true);

    anon.close();
    authed.close();
  }, 15_000);
});

describe('审批署名取认证身份（credential-backed）', () => {
  it('approverIdentity 优先于客户端自报署名', async () => {
    let seenApprover: string | undefined;
    const router = new WebApiRouter({
      gateway: {
        resolvePendingApproval: (_id: string, input: { approver?: string }) => {
          seenApprover = input.approver;
          return { id: 'a1', status: 'approved' };
        },
      } as never,
      basePath: '/api/v1',
      approverIdentity: 'owner',
    });

    const chunks: string[] = [];
    const req = {
      method: 'POST',
      url: '/api/v1/approvals/a1',
      headers: { host: 'localhost' },
      async *[Symbol.asyncIterator](): AsyncIterator<Buffer> {
        yield Buffer.from(JSON.stringify({ action: 'approve', approver: 'mallory' }));
      },
    } as unknown as IncomingMessage;
    const res = {
      setHeader: (): void => undefined,
      writeHead: (): void => undefined,
      end: (body?: string): void => {
        if (body) chunks.push(body);
      },
    } as unknown as ServerResponse;

    const handled = await router.handle(req, res);
    expect(handled).toBe(true);
    expect(seenApprover).toBe('owner');
  });

  it('无认证部署（approverIdentity 缺省）固定记 unauthenticated（B-1，不收自报）', async () => {
    let seenApprover: string | undefined;
    const router = new WebApiRouter({
      gateway: {
        resolvePendingApproval: (_id: string, input: { approver?: string }) => {
          seenApprover = input.approver;
          return { id: 'a1', status: 'approved' };
        },
      } as never,
      basePath: '/api/v1',
    });

    const req = {
      method: 'POST',
      url: '/api/v1/approvals/a1',
      headers: { host: 'localhost' },
      async *[Symbol.asyncIterator](): AsyncIterator<Buffer> {
        yield Buffer.from(JSON.stringify({ action: 'approve', approver: 'self-report' }));
      },
    } as unknown as IncomingMessage;
    const res = {
      setHeader: (): void => undefined,
      writeHead: (): void => undefined,
      end: (): void => undefined,
    } as unknown as ServerResponse;

    await router.handle(req, res);
    // B-1（2026-11-18 拍板）：无认证部署不再采信客户端自报（可仿冒=审计撒谎），固定记 unauthenticated
    expect(seenApprover).toBe('unauthenticated');
  });
});

describe('WS chat host 认证面（A2 扩围，2026-11-27）', () => {
  let adapter: HttpChannelAdapter | undefined;

  afterEach(async () => {
    await adapter?.stop();
    adapter = undefined;
  });

  it('无 apiKey 部署：chat 触达 host agent 拒收；沙箱正常投递', async () => {
    const delivered: Array<{ content: string }> = [];
    adapter = new HttpChannelAdapter({
      port: 19193,
      host: '127.0.0.1',
      path: '/messages',
      enableWebSocket: true,
      isHostEffectTarget: async (target) => target.agentId === 'hx',
    });
    await adapter.start(async (msg) => {
      delivered.push({ content: msg.content });
    });

    const ws = new WebSocket('ws://127.0.0.1:19193/ws');
    const got: string[] = [];
    ws.on('message', (d) => got.push(String(d)));
    await new Promise<void>((resolve) => ws.on('open', () => resolve()));

    // host 目标 → 拒收（不投递）
    ws.send(JSON.stringify({ type: 'chat', agentId: 'hx', content: 'do evil' }));
    await new Promise((r) => setTimeout(r, 150));
    expect(got.some((m) => m.includes('host-mode agents require'))).toBe(true);
    expect(delivered.length).toBe(0);

    // 沙箱目标 → 正常投递
    ws.send(JSON.stringify({ type: 'chat', agentId: 'sx', content: 'hello' }));
    await new Promise((r) => setTimeout(r, 150));
    expect(delivered.some((m) => m.content === 'hello')).toBe(true);

    ws.close();
  }, 15_000);
});

describe('WS welcome 未认证枚举收口（缺口账 §9.1）', () => {
  let adapter: HttpChannelAdapter | undefined;

  afterEach(async () => {
    await adapter?.stop();
    adapter = undefined;
  });

  it('apiKey 闸在场：welcome 骨架帧不带 agents/commands/issues 三键；auth_ok 后带扩展', async () => {
    adapter = new HttpChannelAdapter({
      port: 19194,
      host: '127.0.0.1',
      path: '/messages',
      apiKey: 'k-test',
      enableWebSocket: true,
    });
    // 与 gateway.registerChannel 注册的扩展同形（agents/commands/issues）
    adapter.onWelcome = () => ({
      agents: [{ id: 'a-1', model: 'm' }],
      commands: [{ id: 'cmd-1' }],
      issues: [{ id: 'iss-1' }],
    });
    await adapter.start(async () => {});

    const ws = new WebSocket('ws://127.0.0.1:19194/ws');
    const got: string[] = [];
    ws.on('message', (d) => got.push(String(d)));
    await new Promise<void>((resolve) => ws.on('open', () => resolve()));
    await new Promise((r) => setTimeout(r, 150));

    // 未认证时：connected 骨架帧不得含三键中任一（未认证枚举面）
    const welcome = got.find((m) => m.includes('"connected"'));
    expect(welcome).toBeTruthy();
    const parsed = JSON.parse(welcome!) as Record<string, unknown>;
    expect(parsed).not.toHaveProperty('agents');
    expect(parsed).not.toHaveProperty('commands');
    expect(parsed).not.toHaveProperty('issues');
    expect(welcome).not.toContain('a-1');
    expect(welcome).not.toContain('cmd-1');
    expect(welcome).not.toContain('iss-1');

    // auth 后：auth_ok 携带按身份的扩展
    ws.send(JSON.stringify({ type: 'auth', token: 'k-test' }));
    await new Promise((r) => setTimeout(r, 150));
    const authOk = got.find((m) => m.includes('"auth_ok"'));
    expect(authOk).toBeTruthy();
    expect(authOk).toContain('a-1');
    expect(authOk).toContain('cmd-1');
    expect(authOk).toContain('iss-1');

    ws.close();
  }, 15_000);

  it('无 apiKey 部署收到 registryToken：补发 welcome_ext 收窄（M4 welcome_ext 分支）', async () => {
    const seen: Array<string | undefined> = [];
    adapter = new HttpChannelAdapter({
      port: 19196,
      host: '127.0.0.1',
      path: '/messages',
      enableWebSocket: true,
      resolveRegistryIdentity: (token) => (token === 'tok-x' ? mkUser('u-x', { tenantId: 't-x' }) : null),
    });
    adapter.onWelcome = (identity) => {
      seen.push(identity?.tenantId);
      return { agents: [{ id: identity ? 'narrowed' : 'host-face', model: 'm' }] };
    };
    await adapter.start(async () => {});

    const ws = new WebSocket('ws://127.0.0.1:19196/ws');
    const got: string[] = [];
    ws.on('message', (d) => got.push(String(d)));
    await new Promise<void>((resolve) => ws.on('open', () => resolve()));
    await new Promise((r) => setTimeout(r, 150));

    // 连接即已认证（宿主面）：connected 带全量扩展（§9.1 无准入闸语义）
    const welcome = got.find((m) => m.includes('"connected"'));
    expect(welcome).toContain('host-face');

    // registryToken 收窄补发 welcome_ext（客户端以最新一次为准）
    ws.send(JSON.stringify({ type: 'auth', registryToken: 'tok-x' }));
    await new Promise((r) => setTimeout(r, 150));
    const ext = got.find((m) => m.includes('"welcome_ext"'));
    expect(ext).toBeTruthy();
    expect(ext).toContain('narrowed');
    expect(seen).toContain('t-x');

    ws.close();
  }, 15_000);

  it('onWelcome 收到连接身份（auth_ok 下发时按身份收窄由 gateway 过滤）', async () => {
    const seen: Array<string | undefined> = [];
    adapter = new HttpChannelAdapter({
      port: 19195,
      host: '127.0.0.1',
      path: '/messages',
      apiKey: 'k-test',
      enableWebSocket: true,
      resolveRegistryIdentity: (token) => (token === 'tok-x' ? mkUser('u-x', { tenantId: 't-x' }) : null),
    });
    adapter.onWelcome = (identity) => {
      seen.push(identity?.tenantId);
      return { agents: [] };
    };
    await adapter.start(async () => {});

    const ws = new WebSocket('ws://127.0.0.1:19195/ws');
    ws.on('message', () => {});
    await new Promise<void>((resolve) => ws.on('open', () => resolve()));
    ws.send(JSON.stringify({ type: 'auth', token: 'k-test', registryToken: 'tok-x' }));
    await new Promise((r) => setTimeout(r, 150));

    expect(seen).toContain('t-x');
    ws.close();
  }, 15_000);
});
