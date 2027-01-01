/**
 * 三分区连通测试路由契约（评审 m-6 锚）：POST /config/models/{embedding|rerank|decision}/test
 * —— body 键错配/对象缺失 400；合法请求 200 且透传 kind + 载荷到 ConfigApplyService；
 * 未注入 configApply 503。
 */
import { describe, expect, it, vi } from 'vitest';
import type { IncomingMessage, ServerResponse } from 'node:http';
import { WebApiRouter } from '@octopi-agent/gateway/web/api/router.js';
import type { Gateway } from '@octopi-agent/gateway/gateway/gateway.js';
import { authInfoForTest } from '../helpers/gate-auth-info.js';
import type { ConfigApplyService } from '@octopi-agent/gateway/gateway/config-apply.js';

interface CallResult {
  status: number;
  body: { ok: boolean; error?: string; data?: unknown } | null;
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

describe('三分区连通测试路由 POST /config/models/{kind}/test', () => {
  it('合法请求 200 透传 kind 与载荷；对象缺失/键错配 400', async () => {
    const testModelCapability = vi.fn(async () => ({ ok: true, detail: 'ok' }));
    const router = new WebApiRouter({
      gateway: {} as unknown as Gateway,
      configApply: { testModelCapability } as unknown as ConfigApplyService,
      authInfoOf: (req) => authInfoForTest(req, { resolveToken: () => null }),
    });

    const ok = await call(router, {
      method: 'POST',
      url: '/api/v1/config/models/decision/test',
      body: { decision: { type: 'systemone', model: 'm' } },
    });
    expect(ok.status).toBe(200);
    expect(ok.body).toEqual({ ok: true, data: { ok: true, detail: 'ok' } });
    expect(testModelCapability).toHaveBeenCalledWith('decision', { type: 'systemone', model: 'm' });

    // 键错配（给的是 rerank 对象）→ 400，不触达服务
    const wrongKey = await call(router, {
      method: 'POST',
      url: '/api/v1/config/models/embedding/test',
      body: { rerank: { model: 'm' } },
    });
    expect(wrongKey.status).toBe(400);
    expect(wrongKey.body?.error).toMatch(/embedding object is required/);

    // 数组形载荷 → 400
    const arrayBody = await call(router, {
      method: 'POST',
      url: '/api/v1/config/models/rerank/test',
      body: { rerank: [] },
    });
    expect(arrayBody.status).toBe(400);
    expect(testModelCapability).toHaveBeenCalledTimes(1);
  });

  it('未注入 configApply → 503', async () => {
    const router = new WebApiRouter({
      gateway: {} as unknown as Gateway,
      authInfoOf: (req) => authInfoForTest(req, { resolveToken: () => null }),
    });
    const res = await call(router, {
      method: 'POST',
      url: '/api/v1/config/models/decision/test',
      body: { decision: { model: 'm' } },
    });
    expect(res.status).toBe(503);
  });
});
