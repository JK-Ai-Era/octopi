/**
 * 配置管理面角色闸（arch/config-governance.md §2 两轴 × multi-tenancy.md §9.1）：
 * 无 X-Registry-Token = 宿主面放行（存量语义）；registry 身份按 gov.auth 判权——
 * host-ops 类只走宿主面、其余须平台 admin、member/tenant-admin 不触达平台配置面。
 * （渲染层过滤在 webui settings-access；此处是真授权。）
 */
import { describe, expect, it } from 'vitest';
import type { IncomingMessage, ServerResponse } from 'node:http';
import { WebApiRouter } from '@octopi-agent/gateway/web/api/router.js';
import type { Gateway } from '@octopi-agent/gateway/gateway/gateway.js';
import { authInfoForTest, mkUser, type User } from '../helpers/gate-auth-info.js';
import type { ConfigApplyService } from '@octopi-agent/gateway/gateway/config-apply.js';

interface CallResult {
  status: number;
  body: { ok?: boolean; data?: unknown; error?: string } | null;
}

async function call(
  router: WebApiRouter,
  opts: { method: string; url: string; body?: unknown; token?: string },
): Promise<CallResult> {
  const payload = opts.body === undefined ? '' : JSON.stringify(opts.body);
  const headers: Record<string, string> = { host: 'localhost' };
  if (opts.token !== undefined) headers['x-registry-token'] = opts.token;
  const req = {
    url: opts.url,
    method: opts.method,
    headers,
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

const USERS: Record<string, User | null> = {
  'tok-admin': mkUser('u-admin', { isPlatformAdmin: true, role: 'admin' }),
  'tok-tenant-admin': mkUser('u-ta', { role: 'admin' }),
  'tok-member': mkUser('u-mem'),
};

function makeRouter(): WebApiRouter {
  const writes: string[] = [];
  const stubApply = {
    updateSection: (section: string) => {
      writes.push(`section:${section}`);
      return Promise.resolve({ hash: 'h2', applied: 'restart-required', affectedAgents: [], warnings: [] });
    },
    updateLevels: () => {
      writes.push('levels');
      return Promise.resolve({ hash: 'h2', applied: 'next-run', affectedAgents: [], warnings: [] });
    },
    upsertProvider: () => {
      writes.push('provider');
      return Promise.resolve({ hash: 'h2', applied: 'next-run', affectedAgents: [], warnings: [] });
    },
  };
  const gateway = {
    getRegistry: () => ({
      resolveToken: (t: string) => USERS[t] ?? null,
    }),
  } as unknown as Gateway;
  return new WebApiRouter({
    gateway,
    configApply: stubApply as unknown as ConfigApplyService,
    approverIdentity: 'host',
    authInfoOf: (req) => authInfoForTest(req, { resolveToken: (t) => USERS[t] ?? null }),
  });
}

describe('config 角色闸（configAuthGate）', () => {
  it('宿主面（无 registry 头）：host-ops 段写放行（存量语义不变）', async () => {
    const router = makeRouter();
    const r = await call(router, {
      method: 'PUT',
      url: '/api/v1/config/sections/effectPolicy',
      body: { value: { mode: 'workspace' }, hash: 'h1' },
    });
    expect(r.status).toBe(200);
  });

  it('member/tenant-admin：平台配置面读写一律 403 config_forbidden', async () => {
    for (const token of ['tok-member', 'tok-tenant-admin']) {
      const router = makeRouter();
      const read = await call(router, { method: 'GET', url: '/api/v1/config/sections', token });
      expect(read.status).toBe(403);
      expect(read.body?.error).toMatch(/config_forbidden.*platform admin/);

      const write = await call(router, {
        method: 'PUT',
        url: '/api/v1/config/sections/contextEngine',
        body: { value: { outputRatio: 0.5 }, hash: 'h1' },
        token,
      });
      expect(write.status).toBe(403);
    }
  });

  it('平台 admin：平台级段可读写，host-ops 类段仍只走宿主面', async () => {
    const router = makeRouter();
    const read = await call(router, { method: 'GET', url: '/api/v1/config/sections', token: 'tok-admin' });
    expect(read.status).toBe(200);
    // 段清单带 auth（WebUI 角色渲染判权依据）
    const specs = read.body?.data as Array<{ section: string; auth: string }>;
    expect(specs.find((s) => s.section === 'effectPolicy')?.auth).toBe('host-ops');
    expect(specs.find((s) => s.section === 'security')?.auth).toBe('platform-admin');

    const platformWrite = await call(router, {
      method: 'PUT',
      url: '/api/v1/config/sections/contextEngine',
      body: { value: { outputRatio: 0.5 }, hash: 'h1' },
      token: 'tok-admin',
    });
    expect(platformWrite.status).toBe(200);

    const hostOnlyWrite = await call(router, {
      method: 'PUT',
      url: '/api/v1/config/sections/effectPolicy',
      body: { value: { mode: 'workspace' }, hash: 'h1' },
      token: 'tok-admin',
    });
    expect(hostOnlyWrite.status).toBe(403);
    expect(hostOnlyWrite.body?.error).toMatch(/config_forbidden.*host-ops class/);
  });

  it('定制路由同闸：levels=平台级可写、providers=host-ops 只走宿主面', async () => {
    const router = makeRouter();
    const levels = await call(router, {
      method: 'PUT',
      url: '/api/v1/config/models/levels',
      body: { level: { standard: { primary: 'p/m' } }, hash: 'h1' },
      token: 'tok-admin',
    });
    expect(levels.status).toBe(200);

    const providers = await call(router, {
      method: 'PUT',
      url: '/api/v1/config/models/providers/p',
      body: { provider: { baseUrl: 'http://x' }, hash: 'h1' },
      token: 'tok-admin',
    });
    expect(providers.status).toBe(403);
    expect(providers.body?.error).toMatch(/config_forbidden.*host-ops class/);
  });

  it('坏凭证 401（不信自报；与既有 X-Registry-Token 语义一致）', async () => {
    const router = makeRouter();
    const r = await call(router, { method: 'GET', url: '/api/v1/config/sections', token: 'tok-bogus' });
    expect(r.status).toBe(401);
    expect(r.body?.error).toMatch(/invalid X-Registry-Token/);
  });
});
