/**
 * §9.5 身份解析单源 — 真链路漂移锚（真闸门 → 真 router 端到端）。
 *
 * tests/helpers/gate-auth-info.ts 是 router 单元测试的装配镜像；本文件是防镜像
 * 漂移的真链锚：HttpChannelAdapter（真 `resolveAuthInfo`）→ `httpAuthInfo` 标注 →
 * WebApiRouter（`resolveRequestUser` 纯读注解）。行为矩阵任何一格变化都会在这里
 * 红——「无头=宿主面」「token 收窄」「坏凭证 fail-loud」「key+token 两维并存」
 * 全部走真实判定链，不注入 `authInfoOf`。
 */
import { describe, it, expect, afterEach } from 'vitest';
import type { IncomingMessage, ServerResponse } from 'node:http';
import { Readable } from 'node:stream';
import { HttpChannelAdapter } from '@octopi-agent/gateway/protocols/http.js';
import { WebApiRouter } from '@octopi-agent/gateway/web/api/router.js';
import type { Gateway } from '@octopi-agent/gateway/gateway/gateway.js';
import { RegistryService } from '@octopi-agent/engine/harness/governance/registry/service.js';
import { createWsIdentityHooks } from '../../src/ws-identity-hooks.js';

interface CallResult {
  status: number;
  body?: { ok?: boolean; error?: string; data?: unknown };
}

const AGENTS = [
  { id: 'a-own', model: 'm' },
  { id: 'a-other', model: 'm' },
];

describe('§9.5 身份解析单源（真闸 → 真 router）', () => {
  let registry: RegistryService;
  let adapter: HttpChannelAdapter | undefined;
  /** a-own 的归属租户（测试内随真注册用户动态绑定，防止假租户 id 掩盖收窄） */
  let ownTenant = 't-unset';

  const makeGateway = (): Gateway =>
    ({
      getRegistry: () => registry,
      getRegisteredAgents: () => AGENTS,
      agentOwnershipTenant: (id: string) => (id === 'a-own' ? ownTenant : 't9'),
      getAgentEffectiveMode: () => 'workspace',
      attachRegistryAgent: async () => true,
      detachRegistryAgent: () => {},
    }) as unknown as Gateway;

  const makeRouter = (): WebApiRouter =>
    new WebApiRouter({ gateway: makeGateway() }); // 不注入 authInfoOf：吃真闸标注

  const startAdapter = async (port: number, apiKey?: string): Promise<void> => {
    const router = makeRouter();
    adapter = new HttpChannelAdapter({
      port,
      host: '127.0.0.1',
      path: '/messages',
      enableWebSocket: false,
      ...(apiKey !== undefined ? { apiKey } : {}),
      resolveRegistryIdentity: createWsIdentityHooks({
        resolveToken: (token) => registry.resolveToken(token),
        getSessionTenant: async () => undefined,
        getAgentTenant: () => undefined,
        getAgentEffectiveMode: () => 'workspace',
        getSessionEffectiveMode: async () => undefined,
      }).resolveRegistryIdentity,
      onRequest: (req, res) => router.handle(req, res),
    });
    await adapter.start(async () => {});
  };

  const fetchAgents = async (port: number, headers: Record<string, string> = {}): Promise<Response> =>
    fetch(`http://127.0.0.1:${port}/api/v1/agents`, { headers });

  const ids = (body: { data?: unknown }): string[] =>
    ((body.data ?? []) as Array<{ id: string }>).map((a) => a.id);

  afterEach(async () => {
    await adapter?.stop();
    adapter = undefined;
    registry?.close();
  });

  it('open（无钥）部署：无头=宿主面全量；有效 token=收窄；坏 token=身份面 401 fail-loud', async () => {
    registry = await RegistryService.create({ dbPath: ':memory:' });
    registry.registerUser({ name: 'boss' });
    const alice = registry.registerUser({ name: 'alice' });
    const token = registry.issueToken(alice.user.userId, 3600_000);
    ownTenant = alice.tenant.tenantId;

    await startAdapter(19210); // keyless = open 形态

    const host = await fetchAgents(19210);
    expect(host.status).toBe(200);
    expect(ids((await host.json()) as { data?: unknown })).toEqual(['a-own', 'a-other']);

    const narrowed = await fetchAgents(19210, { 'X-Registry-Token': token });
    expect(narrowed.status).toBe(200);
    expect(ids((await narrowed.json()) as { data?: unknown })).toEqual(['a-own']);

    // 坏 token：闸门放行（open 不拒），身份面 fail-loud 401——绝不落回宿主面全量
    const bad = await fetchAgents(19210, { 'X-Registry-Token': 'nope' });
    expect(bad.status).toBe(401);
  });

  it('apiKey 部署：token 过闸收窄；坏凭证 401（含持钥者）；key+token 两维并存', async () => {
    registry = await RegistryService.create({ dbPath: ':memory:' });
    registry.registerUser({ name: 'boss' });
    const alice = registry.registerUser({ name: 'alice' });
    const token = registry.issueToken(alice.user.userId, 3600_000);
    ownTenant = alice.tenant.tenantId;

    await startAdapter(19211, 'k-test');

    // 仅 token（租户侧主凭证）→ 过闸 + 收窄
    const narrowed = await fetchAgents(19211, { 'X-Registry-Token': token });
    expect(narrowed.status).toBe(200);
    expect(ids((await narrowed.json()) as { data?: unknown })).toEqual(['a-own']);

    // 坏凭证在场先判：一律 401，含同时持 console key 者
    const badWithKey = await fetchAgents(19211, {
      Authorization: 'Bearer k-test',
      'X-Registry-Token': 'nope',
    });
    expect(badWithKey.status).toBe(401);

    // 能力维（评审 MINOR-5）：token-only 身份不是宿主面——内置宿主面 /metrics 拒收
    const metricsAsTenant = await fetch(`http://127.0.0.1:19211/metrics`, {
      headers: { 'X-Registry-Token': token },
    });
    expect(metricsAsTenant.status).toBe(403);

    // key + token 双凭证 = 宿主面能力 + 租户收窄并存（两维，勿当 bug）
    const both = await fetchAgents(19211, {
      Authorization: 'Bearer k-test',
      'X-Registry-Token': token,
    });
    expect(both.status).toBe(200);
    expect(ids((await both.json()) as { data?: unknown })).toEqual(['a-own']);
    // 能力维并存：双凭证过宿主面（/metrics 不认 registry kind——kind='apiKey' 带收窄）
    const metricsBoth = await fetch(`http://127.0.0.1:19211/metrics`, {
      headers: { Authorization: 'Bearer k-test', 'X-Registry-Token': token },
    });
    expect(metricsBoth.status).toBe(200);
  });

  it('/registry/me 回全记录（name/role/status 存活——注解携带 User 全记录）', async () => {
    registry = await RegistryService.create({ dbPath: ':memory:' });
    const first = registry.registerUser({ name: 'boss' });
    const token = registry.issueToken(first.user.userId, 3600_000);

    await startAdapter(19212, 'k-test');
    const res = await fetch(`http://127.0.0.1:19212/api/v1/registry/me`, {
      headers: { 'X-Registry-Token': token },
    });
    expect(res.status).toBe(200);
    const user = ((await res.json()) as { data: { user: Record<string, unknown> } }).data.user;
    expect(user.name).toBe('boss');
    expect(user.role).toBe('admin');
    expect(user.status).toBe('active');
    expect(typeof user.createdAt).toBe('number');
  });

  it('未标注直调（router 无闸上下文）→ fail-closed 401，不落宿主面全量', async () => {
    registry = await RegistryService.create({ dbPath: ':memory:' });
    const router = makeRouter();

    const payload = '';
    const req = Readable.from([Buffer.from(payload)]) as IncomingMessage & {
      headers: Record<string, string>;
      method: string;
      url: string;
    };
    req.headers = { host: 'localhost' };
    req.method = 'GET';
    req.url = '/api/v1/agents';
    let status = 0;
    let body: CallResult['body'];
    const res = {
      writeHead(code: number) {
        status = code;
        return this;
      },
      setHeader() {
        return this;
      },
      end(out?: string) {
        body = out ? (JSON.parse(out) as CallResult['body']) : undefined;
        return this;
      },
    } as unknown as ServerResponse;
    await router.handle(req, res);
    expect(status).toBe(401);
  });
});
