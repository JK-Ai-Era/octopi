/**
 * E3 用量/配额路由回归锚（评审 B2 + M1）：/usage/* 必须被分派（不 404）、admin 闸、
 * 跨租户隔离。B1（计量事件类型 run.guard.metrics）属 gateway 流闭包，此处锚定路由面。
 */
import { describe, expect, it } from 'vitest';
import type { IncomingMessage, ServerResponse } from 'node:http';
import { WebApiRouter } from '@octopi-agent/gateway/web/api/router.js';
import type { Gateway } from '@octopi-agent/gateway/gateway/gateway.js';
import { authInfoForTest, mkUser, type User } from '../helpers/gate-auth-info.js';

interface CallResult {
  status: number;
  body?: { ok?: boolean; data?: unknown; error?: string };
}

async function call(
  router: WebApiRouter,
  opts: { method?: string; url: string; token?: string; body?: string } = { url: '' },
): Promise<CallResult> {
  const chunks: Buffer[] = [];
  let statusCode = 0;
  const req = {
    method: opts.method ?? 'GET',
    url: opts.url,
    headers: {
      ...(opts.token ? { 'x-registry-token': opts.token } : {}),
      ...(opts.body ? { 'content-type': 'application/json' } : {}),
    },
    async *[Symbol.asyncIterator]() {
      yield Buffer.from(opts.body ?? '');
    },
    on: () => undefined,
  } as unknown as IncomingMessage;
  const res = {
    writeHead: (code: number) => {
      statusCode = code;
    },
    setHeader: () => undefined,
    end: (payload?: string) => {
      if (payload) chunks.push(Buffer.from(payload));
    },
    write: (payload: string) => {
      chunks.push(Buffer.from(payload));
    },
  } as unknown as ServerResponse;
  await router.handle(req, res);
  const raw = Buffer.concat(chunks).toString('utf8');
  return { status: statusCode, body: raw ? (JSON.parse(raw) as CallResult['body']) : undefined };
}

function makeRouter(): WebApiRouter {
  const users: Record<string, User | null> = {
    'tok-admin': mkUser('u-admin', { tenantId: 'tenant-admin', isPlatformAdmin: true, role: 'admin' }),
    'tok-acme-admin': mkUser('u-acme-admin', { tenantId: 'acme', role: 'admin' }),
    'tok-acme-member': mkUser('u-acme-member', { tenantId: 'acme' }),
    bad: null,
  };
  const registryStub = {
    resolveToken: (t: string) => users[t] ?? null,
    listQuotaPolicies: () => [
      { quotaPolicyId: 'qp-1', scope: 'tenant', subjectId: 'acme', limits: {}, name: 'a', period: 'calendar-month', createdAt: 0, updatedAt: 0 },
      { quotaPolicyId: 'qp-2', scope: 'tenant', subjectId: 'other', limits: {}, name: 'b', period: 'calendar-month', createdAt: 0, updatedAt: 0 },
      { quotaPolicyId: 'qp-3', scope: 'user', subjectId: 'u-acme-member', limits: {}, name: 'c', period: 'calendar-month', createdAt: 0, updatedAt: 0 },
      { quotaPolicyId: 'qp-4', scope: 'user', subjectId: 'u-other', limits: {}, name: 'd', period: 'calendar-month', createdAt: 0, updatedAt: 0 },
    ],
    getUser: (id: string) =>
      id === 'u-acme-member'
        ? { userId: id, tenantId: 'acme' }
        : id === 'u-other'
          ? { userId: id, tenantId: 'other' }
          : null,
    setQuotaPolicy: (i: { scope: string; subjectId: string }) => ({ ...i, quotaPolicyId: 'qp-new' }),
    deleteQuotaPolicy: () => undefined,
  };
  const stub = {
    getRegistry: () => registryStub,
    usageSelf: () => ({ periodKey: '2026-12', usage: { output_tokens: 5 }, quota: null }),
    usageDashboard: (_p: string | undefined, tenantFilter: string | undefined) => ({
      periodKey: '2026-12',
      byUser: [],
      byOffering: tenantFilter ? [] : [{ offeringId: 'o1', llmCalls: 1, inputUncachedTokens: 0, outputTokens: 9 }],
    }),
  };
  return new WebApiRouter({
    gateway: stub as unknown as Gateway,
    authInfoOf: (req) => authInfoForTest(req, { resolveToken: (t) => users[t] ?? null }),
  });
}

describe('E3 /usage 路由 + 鉴权 + 跨租户（评审 B2/M1）', () => {
  it('B2：/usage/self 被分派（200，不是 404）', async () => {
    const r = await call(makeRouter(), { url: '/api/v1/usage/self', token: 'tok-acme-member' });
    expect(r.status).toBe(200);
    expect((r.body?.data as { periodKey?: string })?.periodKey).toBe('2026-12');
  });

  it('/usage/self 无 token → 401', async () => {
    const r = await call(makeRouter(), { url: '/api/v1/usage/self' });
    expect(r.status).toBe(401);
  });

  it('/usage/summary member → 403；admin → 200', async () => {
    const member = await call(makeRouter(), { url: '/api/v1/usage/summary', token: 'tok-acme-member' });
    expect(member.status).toBe(403);
    const admin = await call(makeRouter(), { url: '/api/v1/usage/summary', token: 'tok-admin' });
    expect(admin.status).toBe(200);
  });

  it('M1：租户 admin 的 byOffering 带 tenant 过滤（不泄漏跨租户）', async () => {
    const r = await call(makeRouter(), { url: '/api/v1/usage/summary', token: 'tok-acme-admin' });
    expect(r.status).toBe(200);
    const data = r.body?.data as { byOffering: unknown[] };
    // tenantFilter='acme' → stub 返回 []（过滤后）；平台 admin 才有行
    expect(data.byOffering).toEqual([]);
  });

  it('跨租户 quota：租户 admin 不能给外租户用户设配额 → 403', async () => {
    const r = await call(makeRouter(), {
      method: 'PUT',
      url: '/api/v1/registry/quota',
      token: 'tok-acme-admin',
      body: JSON.stringify({ scope: 'user', subjectId: 'u-other', name: 'x', limits: { output_tokens: 1 } }),
    });
    expect(r.status).toBe(403);
  });

  it('非法 period → 400', async () => {
    const r = await call(makeRouter(), { url: '/api/v1/usage/self?period=abc', token: 'tok-acme-member' });
    expect(r.status).toBe(400);
  });
});
