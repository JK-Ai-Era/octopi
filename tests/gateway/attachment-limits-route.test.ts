/**
 * GET /sessions/:id/attachments/limits（附件限额软顶支持，arch/knowledge-session-attachments.md §4.1）。
 *
 * 钉住的真实不变量：
 * 1. GET 该路径必须命中限额端点——即使末段形如附件 id 寻址（`attachmentOneMatch`）也不得先吃掉；
 *    附件 id 由服务端生成 `att_<uuid12>`，字面量 "limits" 永远不是真 id。
 * 2. DELETE 同路径当前落到附件 id 寻址、语义为「附件不存在」404（attachmentOne 只处理 DELETE；
 *    未来若加 `GET /attachments/:attId`，用例 1 的载荷断言会因顺序回归而失败报警）。
 * 3. 上传 body 上限随服务端生效限额推导（base64 膨胀 4/3），传输闸不得低于配置限额；
 *    请求体超限显式 413，不落 500。
 */
import { describe, expect, it } from 'vitest';
import type { IncomingMessage, ServerResponse } from 'node:http';
import { WebApiRouter } from '@octopi-agent/gateway/web/api/router.js';
import type { Gateway } from '@octopi-agent/gateway/gateway/gateway.js';
import { authInfoForTest } from '../helpers/gate-auth-info.js';

interface CallResult {
  status: number;
  body?: { ok?: boolean; data?: unknown; error?: string };
}

async function call(
  router: WebApiRouter,
  opts: { method?: string; url: string; body?: string },
): Promise<CallResult> {
  const chunks: Buffer[] = [];
  let statusCode = 0;
  const req = {
    method: opts.method ?? 'GET',
    url: opts.url,
    headers: {},
    async *[Symbol.asyncIterator]() {
      if (opts.body !== undefined) yield Buffer.from(opts.body, 'utf8');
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

interface Seen {
  limitsSessions: string[];
  deleted: string[];
  uploaded: string[];
}

function makeRouter(
  seen: Seen,
  opts?: {
    maxBodyBytes?: number;
    limits?: { maxFiles: number; maxFileBytes: number; maxTotalBytes: number };
  },
): WebApiRouter {
  const stubGateway = {
    // 前置租户闸（router.ts 单会话端点闸）：无认证头 = host 面，仍会先探会话 agent 模式
    getAgentEffectiveModeBySession: async () => 'default',
    getSessionAttachmentLimits: async (sessionId: string) => {
      seen.limitsSessions.push(sessionId);
      return opts?.limits ?? { maxFiles: 32, maxFileBytes: 104857600, maxTotalBytes: 524288000 };
    },
    deleteSessionAttachment: async (_sessionId: string, attachmentId: string) => {
      seen.deleted.push(attachmentId);
      return false;
    },
    uploadSessionAttachments: async (
      _sessionId: string,
      files: Array<{ name?: string }>,
    ): Promise<unknown[]> => {
      seen.uploaded.push(...files.map((f) => f.name ?? '?'));
      return [];
    },
  };
  return new WebApiRouter({
    gateway: stubGateway as unknown as Gateway,
    ...(opts?.maxBodyBytes != null ? { maxBodyBytes: opts.maxBodyBytes } : {}),
    authInfoOf: (req) => authInfoForTest(req, { resolveToken: () => null }),
  });
}

function makeSeen(): Seen {
  return { limitsSessions: [], deleted: [], uploaded: [] };
}

describe('GET /sessions/:id/attachments/limits', () => {
  it('返回服务端生效限额，会话段完整传入', async () => {
    const seen = makeSeen();
    const r = await call(makeRouter(seen), { url: '/api/v1/sessions/s1/attachments/limits' });
    expect(r.status).toBe(200);
    expect(r.body?.data).toEqual({
      maxFiles: 32,
      maxFileBytes: 104857600,
      maxTotalBytes: 524288000,
    });
    expect(seen.limitsSessions).toEqual(['s1']);
  });

  it('DELETE 同路径仍是附件 id 寻址语义：字面量 limits 不是真 id → 404', async () => {
    const seen = makeSeen();
    const r = await call(makeRouter(seen), {
      method: 'DELETE',
      url: '/api/v1/sessions/s1/attachments/limits',
    });
    expect(r.status).toBe(404);
    expect(seen.deleted).toEqual(['limits']);
  });
});

describe('上传 body 上限随服务端限额推导（传输闸不得低于配置限额）', () => {
  it('maxBodyBytes=1KB 但限额允许更大：body 按 4/3 推导放行，上传可达', async () => {
    const seen = makeSeen();
    const router = makeRouter(seen, {
      maxBodyBytes: 1024,
      limits: { maxFiles: 32, maxFileBytes: 10000, maxTotalBytes: 10000 },
    });
    // ~2KB 请求体：超过 maxBodyBytes(1KB)，但低于推导上限（10000×4/3 + 64KB）
    const body = JSON.stringify({
      files: [{ name: 'big.md', text: 'x'.repeat(2000) }],
    });
    const r = await call(router, {
      method: 'POST',
      url: '/api/v1/sessions/s1/attachments',
      body,
    });
    expect(r.status).toBe(201);
    expect(seen.uploaded).toEqual(['big.md']);
  });

  it('超出推导上限：显式 413 payload_too_large，不落 500', async () => {
    const seen = makeSeen();
    const router = makeRouter(seen, {
      // 地板调小（1KB），让闸值由推导上限（100×4/3 + 64KB ≈ 65.6KB）决定
      maxBodyBytes: 1024,
      limits: { maxFiles: 1, maxFileBytes: 100, maxTotalBytes: 100 },
    });
    // 推导上限 ≈ 100×4/3 + 64KB；200KB 请求体必超
    const body = JSON.stringify({
      files: [{ name: 'huge.md', text: 'x'.repeat(200 * 1024) }],
    });
    const r = await call(router, {
      method: 'POST',
      url: '/api/v1/sessions/s1/attachments',
      body,
    });
    expect(r.status).toBe(413);
    expect(r.body?.error).toMatch(/payload_too_large/);
    expect(seen.uploaded).toEqual([]);
  });
});
