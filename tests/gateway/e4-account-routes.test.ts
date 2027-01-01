/**
 * E4 账号生命周期 · HTTP 路由面（评审 MINOR-4）：disabled 三闸① 的路由级回归——
 * 免密名登录 disabled 拒、PATCH status 触发 setUserStatus、disabled token 401、
 * 非法 status / role·status 复合写 400。核心三闸执法已在 service/准入层锚，
 * 本文件补 HTTP 入口的回归防线。
 */
import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { authInfoForTest } from '../helpers/gate-auth-info.js';
import type { IncomingMessage, ServerResponse } from 'node:http';
import { WebApiRouter } from '@octopi-agent/gateway/web/api/router.js';
import type { Gateway } from '@octopi-agent/gateway/gateway/gateway.js';
import { RegistryService } from '@octopi-agent/engine/harness/governance/registry/service.js';
import type { TenantId, UserId } from '@octopi-agent/engine/harness/governance/registry/types.js';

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
    socket: opts.remote ? { remoteAddress: opts.remote } : undefined,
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

describe('E4 /registry HTTP 面（disabled 三闸① + PATCH status）', () => {
  let registry: RegistryService;
  let router: WebApiRouter;
  let home: string;
  let adminToken: string;
  let adminId: UserId;
  let bobId: UserId;
  let bobToken: string;

  beforeEach(async () => {
    home = mkdtempSync(join(tmpdir(), 'e4-routes-'));
    registry = await RegistryService.create({ dbPath: join(home, 'registry.db') });
    const stub = {
      getRegistry: () => registry,
      attachRegistryAgent: async () => true,
      detachRegistryAgent: () => {},
      getKnowledgeClient: async () => ({
        setAgentVisibility: async () => true,
      }),
      purgeRegistryAgentHome: async () => true,
    };
    router = new WebApiRouter({
      gateway: stub as unknown as Gateway,
      authInfoOf: (req) => authInfoForTest(req, { resolveToken: (t) => registry.resolveToken(t) }),
    });

    // alice = 平台/租户 admin（拿 token）；bob = member（拿 token，供停用测试）
    const reg = await call(router, {
      method: 'POST',
      url: '/api/v1/registry/register',
      body: { name: 'alice' },
    });
    const regData = reg.body!.data! as unknown as {
      user: { userId: string };
      tenant: { tenantId: string };
      token: string;
    };
    adminId = regData.user.userId as UserId;
    adminToken = regData.token;
    const bob = await registry.createUserInTenant({
      tenantId: regData.tenant.tenantId as TenantId,
      name: 'bob',
    });
    bobId = bob.userId;
    bobToken = registry.issueToken(bobId) as string;
  });

  afterEach(() => {
    registry.close();
    rmSync(home, { recursive: true, force: true });
  });

  it('PATCH status=disabled → 200，bob 状态 disabled 且存量 token 全撤（401）', async () => {
    // bob token 先确认可用
    expect((await call(router, { method: 'GET', url: '/api/v1/registry/tenants/self', token: bobToken })).status).toBe(200);

    const patch = await call(router, {
      method: 'PATCH',
      url: `/api/v1/registry/tenants/self/users/${bobId}`,
      body: { status: 'disabled' },
      token: adminToken,
    });
    expect(patch.status).toBe(200);
    expect(patch.body!.data!.status).toBe('disabled');

    // 三闸②：bob 存量 token 全撤 → 受保护路由 401
    const after = await call(router, { method: 'GET', url: '/api/v1/registry/tenants/self', token: bobToken });
    expect(after.status).toBe(401);
  });

  it('PATCH status=active → 200（enable 恢复）', async () => {
    await call(router, {
      method: 'PATCH',
      url: `/api/v1/registry/tenants/self/users/${bobId}`,
      body: { status: 'disabled' },
      token: adminToken,
    });
    const en = await call(router, {
      method: 'PATCH',
      url: `/api/v1/registry/tenants/self/users/${bobId}`,
      body: { status: 'active' },
      token: adminToken,
    });
    expect(en.status).toBe(200);
    expect(en.body!.data!.status).toBe('active');
  });

  it('三闸①：免密名登录 disabled 账号 → 401（loopback，同口令错防枚举）', async () => {
    await call(router, {
      method: 'PATCH',
      url: `/api/v1/registry/tenants/self/users/${bobId}`,
      body: { status: 'disabled' },
      token: adminToken,
    });
    // bob 未设密码 → 走免密名登录（loopback）；disabled → 401 invalid_credentials（不暴露账号态）
    const login = await call(router, {
      method: 'POST',
      url: '/api/v1/registry/login',
      body: { name: 'bob' },
      remote: '127.0.0.1',
    });
    expect(login.status).toBe(401);
    expect(login.body!.error).toBe('invalid_credentials');
  });

  it('PATCH 非法 status → 400 registry_invalid_status；role·status 复合写/全缺 → 400 registry_invalid_patch', async () => {
    const bad = await call(router, {
      method: 'PATCH',
      url: `/api/v1/registry/tenants/self/users/${bobId}`,
      body: { status: 'archived' },
      token: adminToken,
    });
    expect(bad.status).toBe(400);
    expect(bad.body!.error).toContain('registry_invalid_status');

    const both = await call(router, {
      method: 'PATCH',
      url: `/api/v1/registry/tenants/self/users/${bobId}`,
      body: { role: 'admin', status: 'disabled' },
      token: adminToken,
    });
    expect(both.status).toBe(400);
    expect(both.body!.error).toContain('registry_invalid_patch');

    const neither = await call(router, {
      method: 'PATCH',
      url: `/api/v1/registry/tenants/self/users/${bobId}`,
      body: {},
      token: adminToken,
    });
    expect(neither.status).toBe(400);
    expect(neither.body!.error).toContain('registry_invalid_patch');
  });
});
