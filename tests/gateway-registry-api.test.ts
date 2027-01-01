/**
 * WebApiRouter /registry/* — 租户与定义面 HTTP 面（arch/multi-tenancy.md T1b）。
 *
 * 鉴权两层：上游 apiKey 闸（宿主面，本测不涉及）+ 租户身份层（Bearer token）。
 * 用真实 RegistryService（:memory:）——只仿真 HTTP 边界（req/res），不动库内逻辑。
 */

import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import type { IncomingMessage, ServerResponse } from 'node:http';
import { WebApiRouter } from '@octopi-agent/gateway/web/api/router.js';
import type { Gateway } from '@octopi-agent/gateway/gateway/gateway.js';
import { authInfoForTest } from './helpers/gate-auth-info.js';
import { RegistryService } from '@octopi-agent/engine/harness/governance/registry/service.js';

interface CallResult {
  status: number;
  body: { ok: boolean; error?: string; data?: Record<string, unknown> } | null;
}

async function call(
  router: WebApiRouter,
  opts: { method: string; url: string; body?: unknown; token?: string; remote?: string },
): Promise<CallResult> {
  const payload = opts.body === undefined ? '' : JSON.stringify(opts.body);
  const headers: Record<string, string> = { host: 'localhost' };
  if (opts.token) headers['x-registry-token'] = opts.token;
  const req = {
    url: opts.url,
    method: opts.method,
    headers,
    socket: { remoteAddress: opts.remote ?? '' },
    async *[Symbol.asyncIterator]() {
      if (payload) yield Buffer.from(payload);
    },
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
      body = out ? JSON.parse(out) : null;
      return this;
    },
  } as unknown as ServerResponse;
  await router.handle(req, res);
  return { status, body };
}

function routerWith(
  registry: RegistryService | undefined,
  authInfoOf?: () => { kind: string } | undefined,
): WebApiRouter {
  const stub = {
    getRegistry: () => registry,
    // T2 运行时桥钩子（无桥宿主形态：数据面可用、不产运行时）
    attachRegistryAgent: async () => true,
    detachRegistryAgent: () => {},
  };
  return new WebApiRouter({
    gateway: stub as unknown as Gateway,
    // 身份显式声明（①信任模型 fail-closed）：本文件默认=宿主控制台调用；
    // 免密直登负例传 () => ({ kind: 'none' }) 验证宿主面前提（BLOCKER-2 锚）
    authInfoOf:
      authInfoOf ??
      ((req: IncomingMessage) => authInfoForTest(req, { resolveToken: (t) => registry?.resolveToken(t) ?? null })),
  } as never);
}

describe('WebApiRouter /registry — 注册/登录（一用户一租户）', () => {
  let registry: RegistryService;
  let router: WebApiRouter;
  beforeEach(async () => {
    registry = await RegistryService.create({ dbPath: ':memory:' });
    router = routerWith(registry);
  });
  afterEach(() => registry.close());

  it('POST /registry/register → 201 {tenant,user,token}；首个用户为平台 admin', async () => {
    const res = await call(router, { method: 'POST', url: '/api/v1/registry/register', body: { name: 'alice' } });
    expect(res.status).toBe(201);
    const data = res.body?.data as { tenant: { tenantId: string }; user: { userId: string; isPlatformAdmin: boolean }; token: string };
    expect(data.user.isPlatformAdmin).toBe(true);
    expect(data.tenant.tenantId).not.toBe(data.user.userId);
    expect(data.token).toBeTruthy();
  });

  it('同名注册 → 409（UNIQUE 映射）', async () => {
    await call(router, { method: 'POST', url: '/api/v1/registry/register', body: { name: 'alice' } });
    const dup = await call(router, { method: 'POST', url: '/api/v1/registry/register', body: { name: 'alice' } });
    expect(dup.status).toBe(409);
  });

  it('注册策略（①信任模型收口）：普通 registry 身份不得建租户；平台 admin / 宿主面可', async () => {
    // 首注册（宿主面，无头）→ 平台 admin
    const first = await call(router, { method: 'POST', url: '/api/v1/registry/register', body: { name: 'boss' } });
    expect(first.status).toBe(201);
    const boss = first.body?.data as { user: { isPlatformAdmin: boolean }; token: string };
    expect(boss.user.isPlatformAdmin).toBe(true);

    // 宿主面引荐第二个租户 → 普通用户
    const second = await call(router, { method: 'POST', url: '/api/v1/registry/register', body: { name: 'mallory' } });
    expect(second.status).toBe(201);
    const mallory = second.body?.data as { user: { isPlatformAdmin: boolean }; token: string };
    expect(mallory.user.isPlatformAdmin).toBe(false);

    // 普通 registry 身份建租户 → 403（建租户=平台级动作）
    const denied = await call(router, {
      method: 'POST',
      url: '/api/v1/registry/register',
      body: { name: 'evil' },
      token: mallory.token,
    });
    expect(denied.status).toBe(403);

    // 坏凭证在场 → 401 fail-loud（不落回宿主面语义）
    const bad = await call(router, {
      method: 'POST',
      url: '/api/v1/registry/register',
      body: { name: 'evil' },
      token: 'nope',
    });
    expect(bad.status).toBe(401);

    // 平台 admin registry 身份 → 可引荐注册
    const invited = await call(router, {
      method: 'POST',
      url: '/api/v1/registry/register',
      body: { name: 'invitee' },
      token: boss.token,
    });
    expect(invited.status).toBe(201);
  });

  it('免密名登录宿主面前提（BLOCKER-2）：非宿主面身份一律 401，不发「用户名存在」信号', async () => {
    await call(router, { method: 'POST', url: '/api/v1/registry/register', body: { name: 'boss' } });
    const anonRouter = routerWith(registry, () => ({ kind: 'none' }));
    // 反代形态（remoteAddress=127.0.0.1）也拦：loopback 启发式不再是真闸
    const res = await call(anonRouter, {
      method: 'POST',
      url: '/api/v1/registry/login',
      body: { name: 'boss' },
      remote: '127.0.0.1',
    });
    expect(res.status).toBe(401);
    expect(res.body?.error).toBe('invalid_credentials');
  });

  it('口令登录限速（MAJOR-2 锚）：10 次失败后 429；成功不清桶（9 失败夹 1 成功不重置）', async () => {
    await call(router, { method: 'POST', url: '/api/v1/registry/register', body: { name: 'victim' } });
    const reg2 = await call(router, { method: 'POST', url: '/api/v1/registry/register', body: { name: 'holder' } });
    const holder = reg2.body?.data as { user: { userId: string } };
    await registry.setUserPassword(holder.user.userId as never, 'pw-1');

    // 9 次错密（同 IP 桶，在飞计数）
    for (let i = 0; i < 9; i++) {
      const res = await call(router, {
        method: 'POST',
        url: '/api/v1/registry/login',
        body: { name: 'victim', password: 'nope' },
        remote: '203.0.113.9',
      });
      expect(res.status).toBe(401);
    }
    // 一次成功不得清空 IP 桶（防「9 失败夹 1 成功」无限爆破）
    const ok = await call(router, {
      method: 'POST',
      url: '/api/v1/registry/login',
      body: { name: 'holder', password: 'pw-1' },
      remote: '203.0.113.9',
    });
    expect(ok.status).toBe(200);
    const tenth = await call(router, {
      method: 'POST',
      url: '/api/v1/registry/login',
      body: { name: 'victim', password: 'nope' },
      remote: '203.0.113.9',
    });
    expect(tenth.status).toBe(401);
    const limited = await call(router, {
      method: 'POST',
      url: '/api/v1/registry/login',
      body: { name: 'victim', password: 'nope' },
      remote: '203.0.113.9',
    });
    expect(limited.status).toBe(429);
  }, 60_000);

  it('POST /registry/login 名登录（loopback）→ token 可用；未知/远程 → 401 防枚举', async () => {
    await call(router, { method: 'POST', url: '/api/v1/registry/register', body: { name: 'alice' } });
    const login = await call(router, {
      method: 'POST',
      url: '/api/v1/registry/login',
      body: { name: 'alice' },
      remote: '127.0.0.1',
    });
    expect(login.status).toBe(200);
    const { token } = login.body?.data as { token: string };
    const me = await call(router, { method: 'GET', url: '/api/v1/registry/me', token });
    expect(me.status).toBe(200);
    const missing = await call(router, { method: 'POST', url: '/api/v1/registry/login', body: { name: 'nobody' } });
    expect(missing.status).toBe(401); // 防枚举：不暴露「用户不存在」
  });

  it('登录矩阵（M4/M12）：设密用户免密 401；错密/未知同形 401；(tenant,name) 二元组生效', async () => {
    const reg = await call(router, { method: 'POST', url: '/api/v1/registry/register', body: { name: 'bob' } });
    const { user } = reg.body?.data as { user: { userId: string } };
    await registry.setUserPassword(user.userId as never, 'pw-123'); // UserId 品牌类型（body 解出为 string）
    // 设密后免密名登录即失效（loopback 也一样）
    expect((await call(router, { method: 'POST', url: '/api/v1/registry/login', body: { name: 'bob' } })).status).toBe(401);
    // 错密码与未知用户同形（防枚举）
    expect((await call(router, { method: 'POST', url: '/api/v1/registry/login', body: { name: 'bob', password: 'wrong' } })).status).toBe(401);
    expect((await call(router, { method: 'POST', url: '/api/v1/registry/login', body: { name: 'ghost', password: 'wrong' } })).status).toBe(401);
    // 正确密码 → token 可用
    const ok = await call(router, { method: 'POST', url: '/api/v1/registry/login', body: { name: 'bob', password: 'pw-123' } });
    expect(ok.status).toBe(200);
    const { token } = ok.body?.data as { token: string };
    expect((await call(router, { method: 'GET', url: '/api/v1/registry/me', token })).status).toBe(200);
    // (tenant, name) 二元组：正确租户过、错误租户 401
    expect(
      (await call(router, { method: 'POST', url: '/api/v1/registry/login', body: { tenant: 'bob', name: 'bob', password: 'pw-123' } })).status,
    ).toBe(200);
    expect(
      (await call(router, { method: 'POST', url: '/api/v1/registry/login', body: { tenant: 'other', name: 'bob', password: 'pw-123' } })).status,
    ).toBe(401);
  });

  it('缺/错 token → 401；logout 后失效', async () => {
    expect((await call(router, { method: 'GET', url: '/api/v1/registry/me' })).status).toBe(401);
    expect(
      (await call(router, { method: 'GET', url: '/api/v1/registry/me', token: 'bogus' })).status,
    ).toBe(401);
    const reg = await call(router, { method: 'POST', url: '/api/v1/registry/register', body: { name: 'alice' } });
    const { token } = reg.body?.data as { token: string };
    await call(router, { method: 'POST', url: '/api/v1/registry/logout', token });
    expect((await call(router, { method: 'GET', url: '/api/v1/registry/me', token })).status).toBe(401);
  });
});

describe('WebApiRouter /registry — agents 与 bindings（租户边界）', () => {
  let registry: RegistryService;
  let router: WebApiRouter;
  let aliceToken: string;
  let bobToken: string;
  beforeEach(async () => {
    registry = await RegistryService.create({ dbPath: ':memory:' });
    router = routerWith(registry);
    aliceToken = (
      await call(router, { method: 'POST', url: '/api/v1/registry/register', body: { name: 'alice' } })
    ).body?.data?.token as string;
    bobToken = (
      await call(router, { method: 'POST', url: '/api/v1/registry/register', body: { name: 'bob' } })
    ).body?.data?.token as string;
  });
  afterEach(() => registry.close());

  it('POST/GET /registry/agents：创建与列表（可见性=private 仅 owner）', async () => {
    const created = await call(router, {
      method: 'POST',
      url: '/api/v1/registry/agents',
      token: aliceToken,
      body: { name: 'helper', definition: '{"model":"gpt"}' },
    });
    expect(created.status).toBe(201);
    const list = await call(router, { method: 'GET', url: '/api/v1/registry/agents', token: aliceToken });
    expect((list.body?.data as unknown as unknown[]).length).toBe(1);
    const bobList = await call(router, { method: 'GET', url: '/api/v1/registry/agents', token: bobToken });
    expect((bobList.body?.data as unknown as unknown[]).length).toBe(0);
  });

  it('PATCH/DELETE 越权（他租户用户）→ 403', async () => {
    const created = await call(router, {
      method: 'POST',
      url: '/api/v1/registry/agents',
      token: aliceToken,
      body: { name: 'helper' },
    });
    const agentId = created.body?.data?.agentId as string;
    const hack = await call(router, {
      method: 'PATCH',
      url: `/api/v1/registry/agents/${agentId}`,
      token: bobToken,
      body: { name: 'hacked' },
    });
    expect(hack.status).toBe(403);
    const del = await call(router, {
      method: 'DELETE',
      url: `/api/v1/registry/agents/${agentId}`,
      token: bobToken,
    });
    expect(del.status).toBe(403);
  });

  it('PATCH 合法更新 + DELETE 成功', async () => {
    const created = await call(router, {
      method: 'POST',
      url: '/api/v1/registry/agents',
      token: aliceToken,
      body: { name: 'helper' },
    });
    const agentId = created.body?.data?.agentId as string;
    const patch = await call(router, {
      method: 'PATCH',
      url: `/api/v1/registry/agents/${agentId}`,
      token: aliceToken,
      body: { visibility: 'tenant', name: 'renamed' },
    });
    expect(patch.status).toBe(200);
    expect(patch.body?.data?.name).toBe('renamed');
    const del = await call(router, {
      method: 'DELETE',
      url: `/api/v1/registry/agents/${agentId}`,
      token: aliceToken,
    });
    expect(del.body?.data?.deleted).toBe(true);
  });

  it('POST /registry/bindings：同租户 ok；跨租户 agent → 400', async () => {
    const aliceAgent = await call(router, {
      method: 'POST',
      url: '/api/v1/registry/agents',
      token: aliceToken,
      body: { name: 'a1' },
    });
    const bobAgent = await call(router, {
      method: 'POST',
      url: '/api/v1/registry/agents',
      token: bobToken,
      body: { name: 'b1' },
    });
    const ok = await call(router, {
      method: 'POST',
      url: '/api/v1/registry/bindings',
      token: aliceToken,
      body: { platform: 'feishu', identity: 'ou_x', agentId: aliceAgent.body?.data?.agentId },
    });
    expect(ok.status).toBe(201);
    const cross = await call(router, {
      method: 'POST',
      url: '/api/v1/registry/bindings',
      token: aliceToken,
      body: { platform: 'wechat', identity: 'openid-1', agentId: bobAgent.body?.data?.agentId },
    });
    expect(cross.status).toBe(400);
    expect(cross.body?.error).toMatch(/cross_tenant_binding/);
    const list = await call(router, { method: 'GET', url: '/api/v1/registry/bindings', token: aliceToken });
    expect((list.body?.data as unknown as unknown[]).length).toBe(1);
  });

  it('registry 未就绪 → 503；未知 registry 路由 → 404', async () => {
    const bare = routerWith(undefined);
    expect((await call(bare, { method: 'GET', url: '/api/v1/registry/me', token: 'x' })).status).toBe(503);
    expect(
      (await call(router, { method: 'GET', url: '/api/v1/registry/nope', token: aliceToken })).status,
    ).toBe(404);
  });
});

describe('WebApiRouter /sessions — 租户身份收口（MAJ-3/MAJ-4 锚）', () => {
  let registry: RegistryService;
  let seenFilters: Array<{ agentId?: string; tenantId?: string }> = [];
  let router: WebApiRouter;
  let aliceToken: string;
  let bobToken: string;
  let bobAgentId: string;

  beforeEach(async () => {
    registry = await RegistryService.create({ dbPath: ':memory:' });
    seenFilters = [];
    const stub = {
      getRegistry: () => registry,
      // A2 host 认证面闸的判据（stub agent 非 host）
      getAgentEffectiveMode: () => 'workspace',
      createSession: async (o: { agentId: string; tenantId?: string }) => ({
        id: 's1',
        agentId: o.agentId,
        tenantId: o.tenantId ?? 'default',
        running: false,
      }),
      listSessions: async (agentId?: string, tenantId?: string) => {
        seenFilters.push({ agentId, tenantId });
        return [];
      },
    };
    router = new WebApiRouter({
      gateway: stub as unknown as Gateway,
      authInfoOf: (req) => authInfoForTest(req, { resolveToken: (t) => registry.resolveToken(t) }),
    });
    aliceToken = (
      await call(router, { method: 'POST', url: '/api/v1/registry/register', body: { name: 'alice' } })
    ).body?.data?.token as string;
    bobToken = (
      await call(router, { method: 'POST', url: '/api/v1/registry/register', body: { name: 'bob' } })
    ).body?.data?.token as string;
    const bobAgent = await call(router, {
      method: 'POST',
      url: '/api/v1/registry/agents',
      token: bobToken,
      body: { name: 'b1' },
    });
    bobAgentId = bobAgent.body?.data?.agentId as string;
  });
  afterEach(() => registry.close());

  it('POST /sessions：跨租户 agent → 403；坏凭证 → 401；本租户 → 按身份定租户', async () => {
    const cross = await call(router, {
      method: 'POST',
      url: '/api/v1/sessions',
      token: aliceToken,
      body: { agentId: bobAgentId },
    });
    // alice 是首个注册用户=平台 admin——admin 跨租户是显式豁免；改用 bob 验证普通用户
    const crossByBob = await call(router, {
      method: 'POST',
      url: '/api/v1/sessions',
      token: bobToken,
      body: { agentId: (await call(router, {
        method: 'POST',
        url: '/api/v1/registry/agents',
        token: aliceToken,
        body: { name: 'a1' },
      })).body?.data?.agentId as string },
    });
    expect(crossByBob.status).toBe(403);
    expect(cross.status).toBe(201); // admin 显式豁免（创建成功）

    const bad = await call(router, {
      method: 'POST',
      url: '/api/v1/sessions',
      token: 'bogus',
      body: { agentId: bobAgentId },
    });
    expect(bad.status).toBe(401);

    const ok = await call(router, {
      method: 'POST',
      url: '/api/v1/sessions',
      token: bobToken,
      body: { agentId: bobAgentId },
    });
    expect(ok.status).toBe(201);
    expect(ok.body?.data?.tenantId).not.toBe('default');
  });

  it('GET /sessions：身份在场按身份收口；query 自报仅平台 admin；空串 400', async () => {
    const scoped = await call(router, { method: 'GET', url: '/api/v1/sessions', token: bobToken });
    expect(scoped.status).toBe(200);
    expect(seenFilters.at(-1)?.tenantId).not.toBe(undefined);
    expect(seenFilters.at(-1)?.tenantId).not.toBe('default');

    const spoof = await call(router, {
      method: 'GET',
      url: '/api/v1/sessions?tenantId=tenant-x',
      token: bobToken,
    });
    expect(spoof.status).toBe(403);

    const empty = await call(router, { method: 'GET', url: '/api/v1/sessions?tenantId=', token: bobToken });
    expect(empty.status).toBe(400);

    const bad = await call(router, { method: 'GET', url: '/api/v1/sessions', token: 'bogus' });
    expect(bad.status).toBe(401);

    // 无身份头 = 宿主面（apiKey 闸信任边界）：全量列表语义不变
    const host = await call(router, { method: 'GET', url: '/api/v1/sessions' });
    expect(host.status).toBe(200);
  });
});

describe('WebApiRouter /registry/offerings — E1 模型目录（平台 admin 闸 + 状态码映射）', () => {
  let registry: RegistryService;
  let router: WebApiRouter;
  beforeEach(async () => {
    registry = await RegistryService.create({ dbPath: ':memory:' });
    router = routerWith(registry);
  });
  afterEach(() => registry.close());

  async function registerUser(name: string): Promise<string> {
    const r = await call(router, {
      method: 'POST',
      url: '/api/v1/registry/register',
      body: { name },
    });
    return (r.body?.data as { token: string }).token;
  }

  it('平台 admin：GET 200 / POST 201 / 重复 POST 409 registry_offering_exists / PATCH 200', async () => {
    const token = await registerUser('root');
    const list0 = await call(router, { method: 'GET', url: '/api/v1/registry/offerings', token });
    expect(list0.status).toBe(200);

    const created = await call(router, {
      method: 'POST',
      url: '/api/v1/registry/offerings',
      token,
      body: { displayName: 'GPT-X', providerRef: 'p1', modelId: 'm1' },
    });
    expect(created.status).toBe(201);

    // MAJOR-1 回归锚：UNIQUE 冲突映射 409 + 既有 *_exists 命名约定（不是 500）
    const dup = await call(router, {
      method: 'POST',
      url: '/api/v1/registry/offerings',
      token,
      body: { displayName: 'again', providerRef: 'p1', modelId: 'm1' },
    });
    expect(dup.status).toBe(409);
    expect(JSON.stringify(dup.body)).toContain('registry_offering_exists');

    const offeringId = (created.body?.data as { offeringId: string }).offeringId;
    const patched = await call(router, {
      method: 'PATCH',
      url: `/api/v1/registry/offerings/${offeringId}`,
      token,
      body: { enabled: false },
    });
    expect(patched.status).toBe(200);
  });

  it('非平台 admin（普通成员）：GET/POST 403；contextWindow 非法 400', async () => {
    const adminToken = await registerUser('root');
    // 第二注册用户 = 同部署非平台 admin（Q13：仅首个是平台 admin）
    const bobToken = await registerUser('bob');

    const forbiddenGet = await call(router, {
      method: 'GET',
      url: '/api/v1/registry/offerings',
      token: bobToken,
    });
    expect(forbiddenGet.status).toBe(403);
    const forbiddenPost = await call(router, {
      method: 'POST',
      url: '/api/v1/registry/offerings',
      token: bobToken,
      body: { displayName: 'x', providerRef: 'p', modelId: 'm' },
    });
    expect(forbiddenPost.status).toBe(403);

    // NIT-3 回归锚：contextWindow 必须正整数
    const bad = await call(router, {
      method: 'POST',
      url: '/api/v1/registry/offerings',
      token: adminToken,
      body: { displayName: 'x', providerRef: 'p', modelId: 'm', contextWindow: -5 },
    });
    expect(bad.status).toBe(400);
    expect(JSON.stringify(bad.body)).toContain('registry_invalid');
  });

  it('定义写入软校验：目录配置后坏引用 POST /registry/agents → 400 registry_invalid_model_ref', async () => {
    // registry 带玩具 resolver（服务层语义已在 e1-model-catalog 覆盖；此处锚 HTTP 映射）
    registry.close();
    registry = await RegistryService.create({
      dbPath: ':memory:',
      modelRefResolver: (definitionJson) => {
        const parsed = JSON.parse(definitionJson) as { model?: unknown };
        return typeof parsed.model === 'string' && parsed.model.includes('/')
          ? [{ provider: parsed.model.split('/')[0]!, model: parsed.model.split('/').slice(1).join('/') }]
          : [];
      },
    });
    router = routerWith(registry);

    const token = await registerUser('root');
    await call(router, {
      method: 'POST',
      url: '/api/v1/registry/offerings',
      token,
      body: { displayName: 'ok', providerRef: 'p1', modelId: 'm1' },
    });
    const bad = await call(router, {
      method: 'POST',
      url: '/api/v1/registry/agents',
      token,
      body: {
        name: 'bad-ref',
        definition: JSON.stringify({ model: 'p9/m9' }),
        visibility: 'private',
      },
    });
    expect(bad.status).toBe(400);
    expect(JSON.stringify(bad.body)).toContain('registry_invalid_model_ref');
  });

  it('L1 供给校验（E3 收尾）：POST offering 未命中 models.providers → 400 registry_invalid_model_ref；命中 201', async () => {
    registry.close();
    registry = await RegistryService.create({
      dbPath: ':memory:',
      modelSupplierCatalog: () => [{ provider: 'p1', model: 'm1' }],
    });
    router = routerWith(registry);

    const token = await registerUser('root');
    const ok = await call(router, {
      method: 'POST',
      url: '/api/v1/registry/offerings',
      token,
      body: { displayName: 'ok', providerRef: 'p1', modelId: 'm1' },
    });
    expect(ok.status).toBe(201);

    const badProvider = await call(router, {
      method: 'POST',
      url: '/api/v1/registry/offerings',
      token,
      body: { displayName: 'bad', providerRef: 'nope', modelId: 'm1' },
    });
    expect(badProvider.status).toBe(400);
    expect(JSON.stringify(badProvider.body)).toContain('registry_invalid_model_ref');

    const badModel = await call(router, {
      method: 'POST',
      url: '/api/v1/registry/offerings',
      token,
      body: { displayName: 'bad', providerRef: 'p1', modelId: 'm9' },
    });
    expect(badModel.status).toBe(400);
    expect(JSON.stringify(badModel.body)).toContain('registry_invalid_model_ref');

    // F7：用户输入拼进详情串（含 `_not_found`）不得误判族（404）——错误码前缀才是锚
    const tricky = await call(router, {
      method: 'POST',
      url: '/api/v1/registry/offerings',
      token,
      body: { displayName: 'tricky', providerRef: 'p_not_found', modelId: 'm1' },
    });
    expect(tricky.status).toBe(400);
    expect(JSON.stringify(tricky.body)).toContain('registry_invalid_model_ref');
  });
});

describe('WebApiRouter /registry/entitlements — E2 权益（两级闸 + fail-closed 映射 + 不变量 6）', () => {
  let registry: RegistryService;
  let router: WebApiRouter;
  beforeEach(async () => {
    registry = await RegistryService.create({ dbPath: ':memory:' });
    router = routerWith(registry);
  });
  afterEach(() => registry.close());

  async function registerUser(name: string): Promise<string> {
    const r = await call(router, {
      method: 'POST',
      url: '/api/v1/registry/register',
      body: { name },
    });
    return (r.body?.data as { token: string }).token;
  }

  async function me(token: string): Promise<{ userId: string; tenantId: string }> {
    const r = await call(router, { method: 'GET', url: '/api/v1/registry/me', token });
    return (r.body?.data as { user: { userId: string; tenantId: string } }).user;
  }

  async function createOffering(token: string, modelId = 'm1'): Promise<string> {
    const r = await call(router, {
      method: 'POST',
      url: '/api/v1/registry/offerings',
      token,
      body: { displayName: `M-${modelId}`, providerRef: 'p1', modelId },
    });
    return (r.body?.data as { offeringId: string }).offeringId;
  }

  it('两级闸：平台/本租户 admin 可管；跨租户 admin 403', async () => {
    const rootToken = await registerUser('root');
    const bobToken = await registerUser('bob');
    const root = await me(rootToken);
    const offeringId = await createOffering(rootToken);

    const set1 = await call(router, {
      method: 'PUT',
      url: `/api/v1/registry/entitlements/tenant/${root.tenantId}`,
      token: rootToken,
      body: { offeringId, enabled: true },
    });
    expect(set1.status).toBe(200);

    // bob 是自己租户的 admin，但对 root 租户越权（fork 2a 两级闸）
    const cross = await call(router, {
      method: 'PUT',
      url: `/api/v1/registry/entitlements/tenant/${root.tenantId}`,
      token: bobToken,
      body: { offeringId, enabled: true },
    });
    expect(cross.status).toBe(403);
    expect(JSON.stringify(cross.body)).toContain('registry_forbidden');
  });

  it('fail-closed 映射：账号集越级启用 → 400 registry_invalid_entitlement', async () => {
    const rootToken = await registerUser('root');
    const root = await me(rootToken);
    const offeringId = await createOffering(rootToken);

    // 租户集未勾时账号集显式启用越级 → 400（映射锚：registry_invalid* → 400，不是 500）
    const leap = await call(router, {
      method: 'PUT',
      url: `/api/v1/registry/entitlements/user/${root.userId}`,
      token: rootToken,
      body: { offeringId, enabled: true },
    });
    expect(leap.status).toBe(400);
    expect(JSON.stringify(leap.body)).toContain('registry_invalid_entitlement');

    // 勾租户集后可收窄禁用（收窄方向不受限）
    await call(router, {
      method: 'PUT',
      url: `/api/v1/registry/entitlements/tenant/${root.tenantId}`,
      token: rootToken,
      body: { offeringId, enabled: true },
    });
    const narrow = await call(router, {
      method: 'PUT',
      url: `/api/v1/registry/entitlements/user/${root.userId}`,
      token: rootToken,
      body: { offeringId, enabled: false },
    });
    expect(narrow.status).toBe(200);
  });

  it('GET 响应 catalog 走 toTenantOfferingView（不变量 6 锚：无 providerRef/modelId）', async () => {
    const rootToken = await registerUser('root');
    const root = await me(rootToken);
    const offeringId = await createOffering(rootToken);
    await call(router, {
      method: 'PUT',
      url: `/api/v1/registry/entitlements/tenant/${root.tenantId}`,
      token: rootToken,
      body: { offeringId, enabled: true },
    });

    const view = await call(router, {
      method: 'GET',
      url: `/api/v1/registry/entitlements/tenant/${root.tenantId}`,
      token: rootToken,
    });
    expect(view.status).toBe(200);
    const data = view.body?.data as {
      entitlements: Array<{ offeringId: string; enabled: boolean }>;
      catalog: Array<Record<string, unknown>>;
    };
    expect(data.entitlements).toHaveLength(1);
    expect(data.catalog).toHaveLength(1);
    // toTenantOfferingView 生产调用锚（E1 JSDoc 注明 E2 路由测试锚定）：租户面序列化剥除供给接线
    expect(data.catalog[0]).not.toHaveProperty('providerRef');
    expect(data.catalog[0]).not.toHaveProperty('modelId');
    expect(JSON.stringify(view.body)).not.toContain('providerRef');

    // user 面同样剥除（账号集收窄面板）
    const userView = await call(router, {
      method: 'GET',
      url: `/api/v1/registry/entitlements/user/${root.userId}`,
      token: rootToken,
    });
    expect(userView.status).toBe(200);
    const udata = userView.body?.data as {
      entitlements: unknown[];
      tenantEntitlements: unknown[];
      catalog: Array<Record<string, unknown>>;
    };
    expect(udata.tenantEntitlements).toHaveLength(1);
    expect(udata.catalog[0]).not.toHaveProperty('providerRef');
  });

  it('DELETE 撤销 200；二次撤销 400 registry_invalid_entitlement（fail-loud）', async () => {
    const rootToken = await registerUser('root');
    const root = await me(rootToken);
    const offeringId = await createOffering(rootToken);
    await call(router, {
      method: 'PUT',
      url: `/api/v1/registry/entitlements/tenant/${root.tenantId}`,
      token: rootToken,
      body: { offeringId, enabled: true },
    });
    const del = await call(router, {
      method: 'DELETE',
      url: `/api/v1/registry/entitlements/tenant/${root.tenantId}/${offeringId}`,
      token: rootToken,
    });
    expect(del.status).toBe(200);
    const again = await call(router, {
      method: 'DELETE',
      url: `/api/v1/registry/entitlements/tenant/${root.tenantId}/${offeringId}`,
      token: rootToken,
    });
    expect(again.status).toBe(400);
  });

  it('目录外 offering 引用：PUT 400（租户 admin 不能越平台目录）', async () => {
    const rootToken = await registerUser('root');
    const root = await me(rootToken);
    const leap = await call(router, {
      method: 'PUT',
      url: `/api/v1/registry/entitlements/tenant/${root.tenantId}`,
      token: rootToken,
      body: { offeringId: 'not-in-catalog', enabled: true },
    });
    expect(leap.status).toBe(400);
    expect(JSON.stringify(leap.body)).toContain('registry_invalid_entitlement');
  });
});

describe('WebApiRouter /registry/entitlements — E2 闸分支锚（m3：删分支即红）', () => {
  let registry: RegistryService;
  let router: WebApiRouter;
  beforeEach(async () => {
    registry = await RegistryService.create({ dbPath: ':memory:' });
    router = routerWith(registry);
  });
  afterEach(() => registry.close());

  async function registerUser(name: string): Promise<string> {
    const r = await call(router, {
      method: 'POST',
      url: '/api/v1/registry/register',
      body: { name },
    });
    return (r.body?.data as { token: string }).token;
  }

  async function me(token: string): Promise<{ userId: string; tenantId: string }> {
    const r = await call(router, { method: 'GET', url: '/api/v1/registry/me', token });
    return (r.body?.data as { user: { userId: string; tenantId: string } }).user;
  }

  async function createOffering(token: string): Promise<string> {
    const r = await call(router, {
      method: 'POST',
      url: '/api/v1/registry/offerings',
      token,
      body: { displayName: 'M', providerRef: 'p1', modelId: 'm1' },
    });
    return (r.body?.data as { offeringId: string }).offeringId;
  }

  it('闸分支正向锚：平台 admin 管他租户 200；租户 admin 管本租户 200', async () => {
    const rootToken = await registerUser('root');
    const bobToken = await registerUser('bob');
    const bob = await me(bobToken);
    const offeringId = await createOffering(rootToken);

    // 平台 admin 分支：root 管 bob 租户（删 isPlatformAdmin 分支 → 红）
    const byPlatformAdmin = await call(router, {
      method: 'PUT',
      url: `/api/v1/registry/entitlements/tenant/${bob.tenantId}`,
      token: rootToken,
      body: { offeringId, enabled: true },
    });
    expect(byPlatformAdmin.status).toBe(200);

    // 租户 admin 分支：bob 管自己租户（删 role/tenantId 分支 → 红）
    const byTenantAdmin = await call(router, {
      method: 'PUT',
      url: `/api/v1/registry/entitlements/tenant/${bob.tenantId}`,
      token: bobToken,
      body: { offeringId, enabled: true },
    });
    expect(byTenantAdmin.status).toBe(200);
  });

  it('user 面跨租户闸（m3/n2）：别租户 admin 统一 404（存在性不作 oracle）', async () => {
    const rootToken = await registerUser('root');
    const bobToken = await registerUser('bob');
    const root = await me(rootToken);

    for (const method of ['GET', 'PUT', 'DELETE'] as const) {
      const r = await call(router, {
        method,
        url: `/api/v1/registry/entitlements/user/${root.userId}${method === 'DELETE' ? '/o-x' : ''}`,
        token: bobToken,
        ...(method === 'PUT' ? { body: { offeringId: 'o-x', enabled: true } } : {}),
      });
      expect(r.status).toBe(404);
    }
  });

  it('n1：不支持的方法 405（不落 404）；n3：GET 不存在租户 404', async () => {
    const rootToken = await registerUser('root');
    const root = await me(rootToken);

    const post = await call(router, {
      method: 'POST',
      url: `/api/v1/registry/entitlements/tenant/${root.tenantId}`,
      token: rootToken,
      body: { offeringId: 'x', enabled: true },
    });
    expect(post.status).toBe(405);

    const ghost = await call(router, {
      method: 'GET',
      url: '/api/v1/registry/entitlements/tenant/no-such-tenant',
      token: rootToken,
    });
    expect(ghost.status).toBe(404);
  });
});
