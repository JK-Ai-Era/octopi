/**
 * ①信任模型收口（arch/config-governance.md §9.4 方向 a，2027-01-01 拍板）：
 * 宿主面 ⇔ console key；租户侧主凭证 = X-Registry-Token（租户不持 console key）。
 *
 * 回归锚：
 * 1) HTTP 闸矩阵：key 过 / 有效 registry token 过 / 坏 token 401 fail-loud
 *    （绝不落回宿主面）/ 无凭证 401 / 凭证通道独立（坏 key 不毒化有效 token）；
 * 2) 内置面宿主面收口：GET /metrics、POST /messages 拒收 registry 身份（403）——
 *    「过闸=宿主」假设的消费者清点产物；
 * 3) WS auth：registryToken-only = 租户身份连接（apiKey 部署也成立，tenantScoped）；
 * 4) A2 host 认证面：registry 身份连接触达 host 目标拒收（租户驱动 host 生效
 *    agent = 提权方向）；console key 连接放行。
 *
 * 每测独立端口：undici keep-alive 连接池会跨测复用同端口连接，撞上重启的服务
 * 即 ECONNRESET（实证）。
 */
import { describe, it, expect, afterEach } from 'vitest';
import WebSocket from 'ws';
import { mkUser } from '../helpers/gate-auth-info.js';

import { HttpChannelAdapter } from '@octopi-agent/gateway/protocols/http.js';
import { WebApiRouter } from '@octopi-agent/gateway/web/api/router.js';
import type { Gateway } from '@octopi-agent/gateway/gateway/gateway.js';

let adapter: HttpChannelAdapter | undefined;

afterEach(async () => {
  await adapter?.stop();
  adapter = undefined;
});

/** 构造带 registry 解析器的适配器（tok-x 有效；其余无效） */
function makeAdapter(
  port: number,
  options: {
    apiKey?: string;
    isHostEffectTarget?: () => boolean;
  },
): HttpChannelAdapter {
  return new HttpChannelAdapter({
    port,
    host: '127.0.0.1',
    path: '/messages',
    enableWebSocket: true,
    ...(options.apiKey !== undefined ? { apiKey: options.apiKey } : {}),
    resolveRegistryIdentity: (token) => (token === 'tok-x' ? mkUser('u1', { tenantId: 't1' }) : null),
    ...(options.isHostEffectTarget ? { isHostEffectTarget: options.isHostEffectTarget } : {}),
  });
}

describe('HTTP 闸矩阵（§9.4 方向 a）', () => {
  it('key 过 / 有效 registry token 过 / 坏 token 401 / 无凭证 401 / 双通道独立', async () => {
    const port = 19201;
    adapter = makeAdapter(port, { apiKey: 'k-test' });
    await adapter.start(async () => {});
    const probe = `http://127.0.0.1:${port}/nope`; // 404 = 过闸；401 = 被闸拒

    // console key → 过闸（宿主面）
    expect((await fetch(probe, { headers: { Authorization: 'Bearer k-test' } })).status).toBe(404);

    // 有效 registry token（无 Authorization）→ 过闸（租户侧主凭证，租户不持 key）
    expect((await fetch(probe, { headers: { 'X-Registry-Token': 'tok-x' } })).status).toBe(404);

    // 坏 registry token → 401 fail-loud，绝不落回宿主面（404 即漏洞）
    const bad = await fetch(probe, { headers: { 'X-Registry-Token': 'tok-bad' } });
    expect(bad.status).toBe(401);
    expect(await bad.text()).toContain('X-Registry-Token');

    // 无凭证 → 401
    const none = await fetch(probe);
    expect(none.status).toBe(401);
    expect(await none.text()).toContain('API key');

    // 双通道独立：坏 key 不毒化有效 registry token（陈旧 localStorage 钥 + 有效登录态）
    expect(
      (
        await fetch(probe, {
          headers: { Authorization: 'Bearer k-stale', 'X-Registry-Token': 'tok-x' },
        })
      ).status,
    ).toBe(404);

    // 坏 key 单独 → 401（不是宿主面）
    expect((await fetch(probe, { headers: { Authorization: 'Bearer k-stale' } })).status).toBe(401);

    // F1 一致性（评审 MAJOR-1）：有效 key + 坏 token → 401 fail-loud（该头在场则
    // 坏凭证 401，与 router「坏凭证 401」同判；不因持钥静默放行）
    const dual = await fetch(probe, {
      headers: { Authorization: 'Bearer k-test', 'X-Registry-Token': 'tok-stale' },
    });
    expect(dual.status).toBe(401);
    expect(await dual.text()).toContain('X-Registry-Token');
  }, 15_000);
});

describe('内置面宿主面收口（过闸≠宿主）', () => {
  it('/metrics 与 POST /messages 拒收 registry 身份；console key 放行', async () => {
    const port = 19202;
    adapter = makeAdapter(port, { apiKey: 'k-test' });
    await adapter.start(async () => {});
    const base = `http://127.0.0.1:${port}`;

    const metrics = await fetch(`${base}/metrics`, { headers: { 'X-Registry-Token': 'tok-x' } });
    expect(metrics.status).toBe(403);
    expect((await fetch(`${base}/metrics`, { headers: { Authorization: 'Bearer k-test' } })).status).toBe(200);

    const msg = await fetch(`${base}/messages`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'X-Registry-Token': 'tok-x' },
      body: JSON.stringify({ content: 'hi' }),
    });
    expect(msg.status).toBe(403);
    const ok = await fetch(`${base}/messages`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Authorization: 'Bearer k-test' },
      body: JSON.stringify({ content: 'hi' }),
    });
    expect(ok.status).toBe(202);
  }, 15_000);
});

describe('WS auth：registry 身份独立通道', () => {
  it('apiKey 部署下 registryToken-only = 租户身份连接（auth_ok + tenantScoped）', async () => {
    const port = 19203;
    adapter = makeAdapter(port, { apiKey: 'k-test' });
    await adapter.start(async () => {});
    const ws = new WebSocket(`ws://127.0.0.1:${port}/ws`);
    const got: string[] = [];
    ws.on('message', (d) => got.push(String(d)));
    await new Promise<void>((resolve) => ws.on('open', () => resolve()));

    ws.send(JSON.stringify({ type: 'auth', registryToken: 'tok-x' }));
    await new Promise((r) => setTimeout(r, 200));

    const authOk = got.find((m) => m.includes('"auth_ok"'));
    expect(authOk).toBeTruthy();
    expect(authOk).toContain('"tenantScoped":true');
    expect(got.some((m) => m.includes('Unauthorized'))).toBe(false);
    ws.close();
  }, 15_000);

  it('陈旧 frame token + 有效 registryToken → 仍按租户身份连接（凭证通道独立）', async () => {
    const port = 19204;
    adapter = makeAdapter(port, { apiKey: 'k-test' });
    await adapter.start(async () => {});
    const ws = new WebSocket(`ws://127.0.0.1:${port}/ws`);
    const got: string[] = [];
    ws.on('message', (d) => got.push(String(d)));
    await new Promise<void>((resolve) => ws.on('open', () => resolve()));

    ws.send(JSON.stringify({ type: 'auth', token: 'k-stale', registryToken: 'tok-x' }));
    await new Promise((r) => setTimeout(r, 200));

    const authOk = got.find((m) => m.includes('"auth_ok"'));
    expect(authOk).toBeTruthy();
    // 明确锚住语义（评审 MAJOR-2）：按租户身份连接收窄，不是宿主面
    expect(authOk).toContain('"tenantScoped":true');
    ws.close();
  }, 15_000);
});

describe('A2 host 认证面（registry 连接不得触达 host 目标）', () => {
  it('registry 连接 chat 触达 host 目标 → 拒收；console key 连接放行', async () => {
    const port = 19205;
    const delivered: unknown[] = [];
    adapter = makeAdapter(port, {
      apiKey: 'k-test',
      isHostEffectTarget: () => true,
    });
    await adapter.start(async (msg) => {
      delivered.push(msg);
    });

    // registry 身份连接 → chat 拒收
    const tenantWs = new WebSocket(`ws://127.0.0.1:${port}/ws`);
    const tenantGot: string[] = [];
    tenantWs.on('message', (d) => tenantGot.push(String(d)));
    await new Promise<void>((resolve) => tenantWs.on('open', () => resolve()));
    tenantWs.send(JSON.stringify({ type: 'auth', registryToken: 'tok-x' }));
    await new Promise((r) => setTimeout(r, 150));
    tenantWs.send(JSON.stringify({ type: 'chat', content: 'hi', agentId: 'host-agent' }));
    await new Promise((r) => setTimeout(r, 200));
    expect(tenantGot.some((m) => m.includes('Forbidden'))).toBe(true);
    expect(delivered.length).toBe(0);
    tenantWs.close();

    // console key 连接 → chat 放行到 handler
    const hostWs = new WebSocket(`ws://127.0.0.1:${port}/ws`);
    await new Promise<void>((resolve) => hostWs.on('open', () => resolve()));
    hostWs.send(JSON.stringify({ type: 'auth', token: 'k-test' }));
    await new Promise((r) => setTimeout(r, 150));
    hostWs.send(JSON.stringify({ type: 'chat', content: 'hi', agentId: 'host-agent' }));
    await new Promise((r) => setTimeout(r, 200));
    expect(delivered.length).toBe(1);
    hostWs.close();
  }, 15_000);
});

describe('闸门豁免面行为锚（BLOCKER-2 / MINOR-3：真实 router 接线，豁免清单取自 gateExemptPathPrefixes 单源）', () => {
  it('/registry/login 免钥可达（路由自身 401 而非闸 401）；/registry/register 匿名被闸拒', async () => {
    const port = 19206;
    const registryStub = {
      resolveToken: () => null,
      registerUser: () => ({ tenant: { tenantId: 't' }, user: { userId: 'u', isPlatformAdmin: false } }),
      issueToken: () => 'tok',
      authenticate: async () => false,
      getUserByName: () => undefined,
      hasPassword: () => false,
    };
    const router = new WebApiRouter({
      gateway: { getRegistry: () => registryStub } as unknown as Gateway,
    });
    adapter = new HttpChannelAdapter({
      port,
      host: '127.0.0.1',
      path: '/messages',
      enableWebSocket: false,
      apiKey: 'k-test',
      resolveRegistryIdentity: () => null,
      apiKeyExemptPaths: router.gateExemptPathPrefixes(),
      onRequest: (req, res) => router.handle(req, res),
    });
    await adapter.start(async () => {});
    const base = `http://127.0.0.1:${port}`;

    // 匿名口令登录（错密）→ 到达路由自身 401 invalid_credentials（不是闸 401 API key 文案）
    const login = await fetch(`${base}/api/v1/registry/login`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: '{"name":"x","password":"wrong"}',
    });
    expect(login.status).toBe(401);
    expect(await login.text()).toContain('invalid_credentials');

    // 匿名注册 → 闸拒（首注册无裸网络抢占面，仅 apiKey 部署成立——MINOR-4 措辞）
    const register = await fetch(`${base}/api/v1/registry/register`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: '{"name":"x"}',
    });
    expect(register.status).toBe(401);
    expect(await register.text()).toContain('API key');
  }, 15_000);
});

describe('真实链路：无钥部署 ≠ 宿主面（MAJOR-1 锚：adapter(无 apiKey) → WebApiRouter）', () => {
  it('匿名 POST /service/restart 被拒 503（open 态不放行宿主运维面）', async () => {
    const port = 19207;
    let restarted = false;
    const gatewayStub = {
      getRegistry: () => ({ resolveToken: () => null }),
      getAgentEffectiveMode: () => 'host',
      requestServiceRestart: async () => {
        restarted = true;
        return { restarting: true };
      },
    };
    const router = new WebApiRouter({ gateway: gatewayStub as unknown as Gateway });
    adapter = new HttpChannelAdapter({
      port,
      host: '127.0.0.1',
      path: '/messages',
      enableWebSocket: false,
      // 无 apiKey：闸门标注 open——验证 open 不等于宿主面（复审 BLOCKER-1）
      resolveRegistryIdentity: () => null,
      onRequest: (req, res) => router.handle(req, res),
    });
    await adapter.start(async () => {});
    const res = await fetch(`http://127.0.0.1:${port}/api/v1/service/restart`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: '{"acknowledgedSessionIds":[]}',
    });
    expect(res.status).toBe(503);
    expect(await res.text()).toContain('service_restart_unauthenticated');
    expect(restarted).toBe(false);
  }, 15_000);
});
