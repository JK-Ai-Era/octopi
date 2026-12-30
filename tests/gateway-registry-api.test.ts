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
import { RegistryService } from '@octopi-agent/engine/harness/governance/registry/service.js';

interface CallResult {
  status: number;
  body: { ok: boolean; error?: string; data?: Record<string, unknown> } | null;
}

async function call(
  router: WebApiRouter,
  opts: { method: string; url: string; body?: unknown; token?: string },
): Promise<CallResult> {
  const payload = opts.body === undefined ? '' : JSON.stringify(opts.body);
  const headers: Record<string, string> = { host: 'localhost' };
  if (opts.token) headers['x-registry-token'] = opts.token;
  const req = {
    url: opts.url,
    method: opts.method,
    headers,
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

function routerWith(registry: RegistryService | undefined): WebApiRouter {
  const stub = {
    getRegistry: () => registry,
    // T2 运行时桥钩子（无桥宿主形态：数据面可用、不产运行时）
    attachRegistryAgent: async () => true,
    detachRegistryAgent: () => {},
  };
  return new WebApiRouter({ gateway: stub as unknown as Gateway });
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

  it('POST /registry/login 名登录（loopback）→ token 可用；未知/远程 → 401 防枚举', async () => {
    await call(router, { method: 'POST', url: '/api/v1/registry/register', body: { name: 'alice' } });
    const login = await call(router, { method: 'POST', url: '/api/v1/registry/login', body: { name: 'alice' } });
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
    router = new WebApiRouter({ gateway: stub as unknown as Gateway });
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
});
