/**
 * 插件启停写路由（P2；arch/plugin-management-webui.md §0-2）：
 * 拍板 #2 —— enable / disable **双向**认证闸（无认证 503，闸前置不触达写路径）；
 * hash 乐观锁必填；写语义恒 restart-required。
 */
import { describe, expect, it } from 'vitest';
import type { IncomingMessage, ServerResponse } from 'node:http';
import { WebApiRouter } from '@octopi-agent/gateway/web/api/router.js';
import type { Gateway } from '@octopi-agent/gateway/gateway/gateway.js';
import type { ConfigApplyService } from '@octopi-agent/gateway/gateway/config-apply.js';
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
  calls: Array<{ id: string; enabled: boolean; hash: string }>;
  configCalls?: Array<{ id: string; patch: Record<string, unknown>; unset: string[]; hash: string }>;
}): WebApiRouter {
  const stubApply = {
    getPluginsView: () => ({ plugins: [], issues: [], hash: 'h1' }),
    getPluginDetail: () => undefined,
    setPluginEnabled: (id: string, enabled: boolean, hash: string) => {
      opts.calls.push({ id, enabled, hash });
      return Promise.resolve({ hash: 'h2', applied: 'restart-required', affectedAgents: [], warnings: [] });
    },
    setPluginConfig: (id: string, patch: Record<string, unknown>, unset: string[], hash: string) => {
      opts.configCalls?.push({ id, patch, unset, hash });
      return Promise.resolve({ hash: 'h2', applied: 'restart-required', affectedAgents: [], warnings: [] });
    },
  };
  return new WebApiRouter({
    gateway: {} as unknown as Gateway,
    configApply: stubApply as unknown as ConfigApplyService,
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

describe('POST /plugins/:id/(enable|disable)', () => {
  it('拍板 #2：enable 与 disable 双向认证——无认证一律 503，闸前置不触达写路径', async () => {
    const calls: Array<{ id: string; enabled: boolean; hash: string }> = [];
    const router = makeRouter({ calls });
    const enable = await call(router, {
      method: 'POST',
      url: '/api/v1/plugins/acme/enable',
      body: { hash: 'h1' },
    });
    expect(enable.status).toBe(503);
    expect(enable.body?.error).toContain('plugin_toggle_unauthenticated');
    const disable = await call(router, {
      method: 'POST',
      url: '/api/v1/plugins/acme/disable',
      body: { hash: 'h1' },
    });
    expect(disable.status).toBe(503);
    expect(calls).toEqual([]);
  });

  it('认证部署：hash 必填（400）；带 hash 分发到 setPluginEnabled，返回 restart-required', async () => {
    const calls: Array<{ id: string; enabled: boolean; hash: string }> = [];
    const router = makeRouter({ identity: 'key-holder', calls });
    const noHash = await call(router, { method: 'POST', url: '/api/v1/plugins/acme/disable', body: {} });
    expect(noHash.status).toBe(400);
    expect(calls).toEqual([]);

    const ok = await call(router, {
      method: 'POST',
      url: '/api/v1/plugins/acme/disable',
      body: { hash: 'h1' },
    });
    expect(ok.status).toBe(200);
    expect(ok.body?.data).toMatchObject({ applied: 'restart-required', hash: 'h2' });
    expect(calls).toEqual([{ id: 'acme', enabled: false, hash: 'h1' }]);
  });

  it('路径 id（manifest 读失败行）也路由到写面——id 校验拒绝在服务端（config-apply 级测试钉住）', async () => {
    const calls: Array<{ id: string; enabled: boolean; hash: string }> = [];
    const router = makeRouter({ identity: 'key-holder', calls });
    const r = await call(router, {
      method: 'POST',
      url: '/api/v1/plugins//Users/jk/plugins/broken/enable',
      body: { hash: 'h1' },
    });
    expect(r.status).toBe(200);
    expect(calls).toEqual([{ id: '/Users/jk/plugins/broken', enabled: true, hash: 'h1' }]);
  });
});

describe('PATCH /plugins/:id/config（P2b 合并语义）', () => {
  it('双向认证闸：无认证 503，闸前置不触达写路径', async () => {
    const calls: Array<{ id: string; enabled: boolean; hash: string }> = [];
    const configCalls: Array<{ id: string; patch: Record<string, unknown>; unset: string[]; hash: string }> = [];
    const router = makeRouter({ calls, configCalls });
    const r = await call(router, {
      method: 'PATCH',
      url: '/api/v1/plugins/acme/config',
      body: { hash: 'h1', config: { a: 1 } },
    });
    expect(r.status).toBe(503);
    expect(r.body?.error).toContain('plugin_config_unauthenticated');
    expect(configCalls).toEqual([]);
  });

  it('认证部署：hash 必填；config/unset 形状校验；分发 setPluginConfig 返回 restart-required', async () => {
    const calls: Array<{ id: string; enabled: boolean; hash: string }> = [];
    const configCalls: Array<{ id: string; patch: Record<string, unknown>; unset: string[]; hash: string }> = [];
    const router = makeRouter({ identity: 'key-holder', calls, configCalls });

    const noHash = await call(router, {
      method: 'PATCH',
      url: '/api/v1/plugins/acme/config',
      body: { config: { a: 1 } },
    });
    expect(noHash.status).toBe(400);

    const badConfig = await call(router, {
      method: 'PATCH',
      url: '/api/v1/plugins/acme/config',
      body: { hash: 'h1', config: [1, 2] },
    });
    expect(badConfig.status).toBe(400);

    const ok = await call(router, {
      method: 'PATCH',
      url: '/api/v1/plugins/acme/config',
      body: { hash: 'h1', config: { a: 1 }, unset: ['b'] },
    });
    expect(ok.status).toBe(200);
    expect(ok.body?.data).toMatchObject({ applied: 'restart-required' });
    expect(configCalls).toEqual([{ id: 'acme', patch: { a: 1 }, unset: ['b'], hash: 'h1' }]);
  });
});
