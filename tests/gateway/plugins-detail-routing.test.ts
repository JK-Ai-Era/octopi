/**
 * GET /plugins/:id 详情寻址（arch/plugin-management-webui.md §2）：
 * manifest 读失败行的 id 是目录路径（含 `/`），路由必须可寻址（评审 M1）；
 * relativePath 已整体解码一次，`%`-型 id 不得二次解码抛 URIError 变 500（评审 N3）。
 */
import { describe, expect, it } from 'vitest';
import type { IncomingMessage, ServerResponse } from 'node:http';
import { WebApiRouter } from '@octopi-agent/gateway/web/api/router.js';
import type { Gateway } from '@octopi-agent/gateway/gateway/gateway.js';
import type { ConfigApplyService } from '@octopi-agent/gateway/gateway/config-apply.js';
import { authInfoForTest } from '../helpers/gate-auth-info.js';

interface CallResult {
  status: number;
  body?: { ok?: boolean; data?: unknown; error?: string };
}

async function call(
  router: WebApiRouter,
  opts: { method?: string; url: string },
): Promise<CallResult> {
  const chunks: Buffer[] = [];
  let statusCode = 0;
  const req = {
    method: opts.method ?? 'GET',
    url: opts.url,
    headers: {},
    async *[Symbol.asyncIterator]() {
      yield Buffer.from('');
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

function makeRouter(seen: { ids: string[] }): WebApiRouter {
  const stubApply = {
    getPluginsView: () => ({ plugins: [], issues: [], hash: 'h' }),
    getPluginDetail: (id: string) => {
      seen.ids.push(id);
      return id === 'nope' ? undefined : { detail: { id }, hash: 'h' };
    },
  };
  return new WebApiRouter({
    gateway: {} as unknown as Gateway,
    configApply: stubApply as unknown as ConfigApplyService,
    // 装配纪律（§9.5）：无钥部署 = noToken:{kind:'open'} 生产形状（未标注≠任何部署形态）
    authInfoOf: (req: IncomingMessage) =>
      authInfoForTest(req, { resolveToken: () => null, noToken: { kind: 'open' } }),
  });
}

describe('GET /plugins/:id 详情寻址', () => {
  it('路径 id（manifest 读失败行）可寻址：含 `/` 的 id 完整传到 detail 查询', async () => {
    const seen = { ids: [] as string[] };
    const r = await call(makeRouter(seen), { url: '/api/v1/plugins//Users/jk/plugins/broken' });
    expect(r.status).toBe(200);
    expect(seen.ids).toEqual(['/Users/jk/plugins/broken']);
  });

  it('普通 id 正常寻址；未知 id 404', async () => {
    const seen = { ids: [] as string[] };
    const router = makeRouter(seen);
    const ok = await call(router, { url: '/api/v1/plugins/acme' });
    expect(ok.status).toBe(200);
    const missing = await call(router, { url: '/api/v1/plugins/nope' });
    expect(missing.status).toBe(404);
    expect(seen.ids).toEqual(['acme', 'nope']);
  });

  it('N3：已解码的 % 型 id 不再二次解码（不得 URIError → 500）', async () => {
    const seen = { ids: [] as string[] };
    // URL 路径段 'a%25b' → 解码一次 = 'a%b'；二次解码会抛 URIError
    const r = await call(makeRouter(seen), { url: '/api/v1/plugins/a%25b' });
    expect(r.status).toBe(200);
    expect(seen.ids).toEqual(['a%b']);
  });
});
