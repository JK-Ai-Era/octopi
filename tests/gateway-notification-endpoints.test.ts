/**
 * 通知端点管理面（arch/notification-endpoints.md §3.2）行为测试：
 * 认证闸（A2）/ 公共投影零配对材料 / 未认证 GET 脱敏 PII / 更新面白名单 /
 * 删除级联引用检查 / 错误映射（409/429/400/404/500）。
 */

import { describe, expect, it, vi } from 'vitest';
import { mkdirSync, mkdtempSync, rmSync } from 'node:fs';
import { Readable } from 'node:stream';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { IncomingMessage, ServerResponse } from 'node:http';
import { WebApiRouter } from '@octopi-agent/gateway/web/api/router.js';
import {
  appendNotificationAudit,
  notificationAuditPath,
} from '@octopi-agent/gateway/gateway/notification-audit.js';
import { projectEndpointSummary } from '@octopi-agent/gateway/gateway/endpoint-summary.js';
import type { EndpointFileRecord } from '@octopi-agent/engine/harness/activation/notifications/registry.js';
import type { Gateway } from '@octopi-agent/gateway/gateway/gateway.js';
import { authInfoForTest } from './helpers/gate-auth-info.js';

interface CallResult {
  handled: boolean;
  status: number;
  body: Record<string, unknown> | null;
}

async function call(
  router: WebApiRouter,
  method: 'POST' | 'PUT' | 'GET' | 'PATCH' | 'DELETE',
  url: string,
  body?: unknown,
): Promise<CallResult> {
  const req = Object.assign(
    Readable.from(body === undefined ? [] : [JSON.stringify(body)]),
    { url, method, headers: { host: 'localhost' } },
  ) as unknown as IncomingMessage;
  let status = 0;
  let payload: CallResult['body'] = null;
  const res = {
    writeHead(code: number) {
      status = code;
      return res;
    },
    setHeader() {
      return res;
    },
    end(chunk?: string) {
      if (chunk) payload = JSON.parse(chunk) as Record<string, unknown>;
    },
  } as unknown as ServerResponse;
  const handled = await router.handle(req, res);
  return { handled, status, body: payload };
}

/** 伪造 gateway：端点 accessor 面 + auth 判定面 */
function fakeGateway(overrides: Partial<Record<string, unknown>> = {}): Gateway {
  const base: Record<string, unknown> = {
    listNotificationEndpoints: () => ({
      endpoints: [
        {
          id: 'endpoint-a',
          name: '日报→我',
          channel: 'email-work',
          target: 'me@corp.com',
          pairing: { state: 'paired' },
          codeHash: 'LEAK',
          codeSalt: 'LEAK',
        },
      ],
      errors: [{ path: 'endpoint-b.json', error: 'broken' }],
    }),
    getNotificationEndpoint: () => ({ id: 'endpoint-a' }),
    createNotificationEndpoint: (input: unknown) => ({ created: input }),
    updateNotificationEndpoint: vi.fn((id: string, changes: Record<string, unknown>) => ({
      id,
      changes,
    })),
    deleteNotificationEndpoint: vi.fn(),
    requestNotificationEndpointPairing: async () => ({ endpointId: 'endpoint-a', expiresAt: 1 }),
    verifyNotificationEndpointPairing: () => ({ id: 'endpoint-a', pairing: { state: 'paired' } }),
    testNotificationEndpoint: async () => ({ sent: true, channel: 'email-work', target: 'x' }),
  };
  return { ...base, ...overrides } as unknown as Gateway;
}

function routerFor(gateway: Gateway, opts: { approverIdentity?: string } = {}): WebApiRouter {
  return new WebApiRouter({
    gateway,
    ...opts,
    // 装配纪律（§9.5）：无钥部署 = noToken:{kind:'open'} 生产形状，不是「没给 authInfoOf」
    // （未标注在新契约下 fail-closed 'invalid'，不代表任何部署形态）
    authInfoOf: (req: IncomingMessage) =>
      authInfoForTest(req, {
        resolveToken: () => null,
        ...(opts.approverIdentity ? {} : { noToken: { kind: 'open' } }),
      }),
  } as never);
}

describe('通知端点管理面（§3.2）', () => {
  it('写操作在无认证部署下 503（endpointWriteGate，A2 口径）', async () => {
    const gateway = fakeGateway();
    const router = routerFor(gateway);
    for (const [method, url] of [
      ['POST', '/api/v1/notifications/endpoints'],
      ['PATCH', '/api/v1/notifications/endpoints/endpoint-a'],
      ['DELETE', '/api/v1/notifications/endpoints/endpoint-a'],
      ['POST', '/api/v1/notifications/endpoints/endpoint-a/pairing'],
      ['PUT', '/api/v1/notifications/endpoints/endpoint-a/pairing'],
      ['POST', '/api/v1/notifications/endpoints/endpoint-a/test'],
    ] as const) {
      const res = await call(router, method, url, method === 'PUT' ? { code: '123456' } : {});
      expect(res.status, `${method} ${url}`).toBe(503);
    }
  });

  it('未认证 GET 脱敏 target、上浮错误；投影单源零配对材料', async () => {
    const gateway = fakeGateway();
    const router = routerFor(gateway);
    const res = await call(router, 'GET', '/api/v1/notifications/endpoints');
    expect(res.status).toBe(200);
    const data = res.body?.data as { endpoints: Array<Record<string, unknown>>; errors: unknown[] };
    expect(data.errors).toHaveLength(1);
    // 投影剥离是纯函数单源的契约（projectEndpointSummary），路由只透传
    const raw = {
      endpoint: {
        id: 'x',
        name: 'n',
        channel: 'c',
        target: 'me@corp.com',
        pairing: { state: 'paired', pairedAt: 1 },
        codeHash: 'LEAK',
        codeSalt: 'LEAK',
      },
      hash: 'h',
    } as unknown as EndpointFileRecord; // 故意含禁区字段的敌意夹具：模拟损坏/伪造文件
    const pub = projectEndpointSummary(raw);
    expect(pub).not.toHaveProperty('codeHash');
    expect(pub).not.toHaveProperty('codeSalt');
    expect(pub.target).toBe('me@corp.com');
    expect(projectEndpointSummary(raw, { redactTarget: true }).target).toBe('');
  });

  it('认证读取携带 target；未认证列表/单查一律脱敏（单端点 GET 不得成为 PII 旁路）', async () => {
    const seenList: Array<{ redactTarget?: boolean }> = [];
    const seenOne: Array<{ redactTarget?: boolean }> = [];
    const gateway = fakeGateway({
      listNotificationEndpoints: (opts?: { redactTarget?: boolean }) => {
        seenList.push(opts ?? {});
        return { endpoints: [], errors: [] };
      },
      getNotificationEndpoint: (id: string, opts?: { redactTarget?: boolean }) => {
        seenOne.push(opts ?? {});
        return { id, target: opts?.redactTarget ? '' : 'me@corp.com' };
      },
    });
    // 认证：不脱敏（编辑/配对需要真实 target）
    const authed = routerFor(gateway, { approverIdentity: 'user' });
    await call(authed, 'GET', '/api/v1/notifications/endpoints');
    expect(seenList[0]?.redactTarget).toBe(false);
    const one = await call(authed, 'GET', '/api/v1/notifications/endpoints/endpoint-a');
    expect(seenOne[0]?.redactTarget).toBe(false);
    expect((one.body?.data as { target: string }).target).toBe('me@corp.com');
    // 未认证：单查与列表同口径 target 空串（此前单查漏脱敏——回归钉）
    const anon = routerFor(gateway);
    await call(anon, 'GET', '/api/v1/notifications/endpoints');
    expect(seenList[1]?.redactTarget).toBe(true);
    const anonOne = await call(anon, 'GET', '/api/v1/notifications/endpoints/endpoint-a');
    expect(seenOne[1]?.redactTarget).toBe(true);
    expect((anonOne.body?.data as { target: string }).target).toBe('');
  });

  it('PATCH 空补丁拒绝；透传 expectedHash', async () => {
    const gateway = fakeGateway();
    const router = routerFor(gateway, { approverIdentity: 'user' });
    const empty = await call(router, 'PATCH', '/api/v1/notifications/endpoints/endpoint-a', {
      expectedHash: 'h1',
    });
    expect(empty.status).toBe(400);
    const ok = await call(router, 'PATCH', '/api/v1/notifications/endpoints/endpoint-a', {
      name: '新名',
      expectedHash: 'h1',
    });
    expect(ok.status).toBe(200);
    expect(gateway.updateNotificationEndpoint).toHaveBeenCalledWith(
      'endpoint-a',
      { name: '新名' },
      'h1',
    );
  });

  it('回填码拒绝空码；响应投影不含码', async () => {
    const gateway = fakeGateway();
    const router = routerFor(gateway, { approverIdentity: 'user' });
    const empty = await call(router, 'PUT', '/api/v1/notifications/endpoints/endpoint-a/pairing', {
      code: '  ',
    });
    expect(empty.status).toBe(400);
    const ok = await call(router, 'PUT', '/api/v1/notifications/endpoints/endpoint-a/pairing', {
      code: '123456',
    });
    expect(ok.status).toBe(200);
    expect(JSON.stringify(ok.body)).not.toMatch(/codeHash|codeSalt|"code"/);
  });

  it('错误映射：冲突 409 / 冷却 429 / 未找到 404 / 服务端故障 500', async () => {
    const gateway = fakeGateway({
      deleteNotificationEndpoint: () => {
        const err = new Error('endpoint_exists: "endpoint-x" already exists');
        throw err;
      },
      requestNotificationEndpointPairing: async () => {
        throw new Error('endpoint_pairing_locked: "endpoint-a" locked until 2026-01-01');
      },
      getNotificationEndpoint: () => {
        throw new Error('Endpoint not found: endpoint-x');
      },
      testNotificationEndpoint: async () => {
        throw new Error('EACCES: permission denied');
      },
    });
    const router = routerFor(gateway, { approverIdentity: 'user' });
    expect((await call(router, 'DELETE', '/api/v1/notifications/endpoints/endpoint-x')).status).toBe(
      409,
    );
    expect(
      (await call(router, 'POST', '/api/v1/notifications/endpoints/endpoint-a/pairing')).status,
    ).toBe(429);
    expect(
      (await call(router, 'GET', '/api/v1/notifications/endpoints/endpoint-x')).status,
    ).toBe(404);
    expect(
      (await call(router, 'POST', '/api/v1/notifications/endpoints/endpoint-a/test')).status,
    ).toBe(500);
  });
});

describe('GET /notifications/audit（发送记录只读面，review #1/#2/#26）', () => {
  it('未认证 503：审计运营信息不给匿名（A2 口径，对齐 /skills/review 先例）', async () => {
    const router = routerFor(fakeGateway());
    const res = await call(router, 'GET', '/api/v1/notifications/audit');
    expect(res.status).toBe(503);
    expect(JSON.stringify(res.body)).not.toContain('notifications.jsonl');
  });

  it('认证后 200 返回审计行；limit 负数被钳到 1（不绕上限全取）', async () => {
    const home = mkdtempSync(join(tmpdir(), 'octopi-audit-route-'));
    const prev = process.env.OCTOPI_HOME;
    process.env.OCTOPI_HOME = home;
    try {
      mkdirSync(join(home, 'audit'), { recursive: true });
      const auditPath = notificationAuditPath(home);
      appendNotificationAudit(auditPath, { type: 'pairing_issued', endpointId: 'e1' });
      appendNotificationAudit(auditPath, { type: 'pairing_verified', endpointId: 'e1' });
      const router = routerFor(fakeGateway(), { approverIdentity: 'user' });
      const ok = await call(router, 'GET', '/api/v1/notifications/audit?limit=-5');
      expect(ok.status).toBe(200);
      const data = ok.body?.data as Array<{ type: string }>;
      expect(data).toHaveLength(1);
      expect(data[0].type).toBe('pairing_verified');
    } finally {
      if (prev === undefined) delete process.env.OCTOPI_HOME;
      else process.env.OCTOPI_HOME = prev;
      rmSync(home, { recursive: true, force: true });
    }
  });

  it('读取故障 500 且错误串不含服务器路径（#26）', async () => {
    const home = mkdtempSync(join(tmpdir(), 'octopi-audit-route-'));
    const prev = process.env.OCTOPI_HOME;
    process.env.OCTOPI_HOME = home;
    try {
      // 审计路径落成目录 → 读取拒绝（非常规文件）
      mkdirSync(notificationAuditPath(home), { recursive: true });
      const router = routerFor(fakeGateway(), { approverIdentity: 'user' });
      const res = await call(router, 'GET', '/api/v1/notifications/audit');
      expect(res.status).toBe(500);
      expect(JSON.stringify(res.body)).not.toContain(home);
    } finally {
      if (prev === undefined) delete process.env.OCTOPI_HOME;
      else process.env.OCTOPI_HOME = prev;
      rmSync(home, { recursive: true, force: true });
    }
  });
});
