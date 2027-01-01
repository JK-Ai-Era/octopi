/**
 * ⑤ 账户自助面 · HTTP 路由回归锚：自改密码（验旧 / 强度 / 撤其他保留当前 /
 * registry_invalid_credentials→401 映射）与退出登录（撤销票面值）。
 * 验密比对单源在 RegistryService.verifyUserPassword（authenticate 同源）——本文件只锚 HTTP 面语义。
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
import type { UserId } from '@octopi-agent/engine/harness/governance/registry/types.js';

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
      body = out ? (JSON.parse(out) as CallResult['body']) : null;
      return this;
    },
  } as unknown as ServerResponse;
  await router.handle(req, res);
  return { status, body };
}

describe('⑤ 账户自助（/registry/me/password + /registry/logout）', () => {
  let registry: RegistryService;
  let router: WebApiRouter;
  let home: string;
  let userId: UserId;
  let token: string;
  let otherToken: string;

  beforeEach(async () => {
    home = mkdtempSync(join(tmpdir(), 'account-self-'));
    registry = await RegistryService.create({ dbPath: join(home, 'registry.db') });
    const stub = { getRegistry: () => registry };
    router = new WebApiRouter({
      gateway: stub as unknown as Gateway,
      authInfoOf: (req) => authInfoForTest(req, { resolveToken: (t) => registry.resolveToken(t) }),
    });
    const { user } = registry.registerUser({ name: 'admin' });
    userId = user.userId;
    await registry.setUserPassword(userId, 'old-pass-123');
    token = registry.issueToken(userId);
    otherToken = registry.issueToken(userId);
  });

  afterEach(() => {
    rmSync(home, { recursive: true, force: true });
  });

  it('改密码成功：旧密码失效、新密码可登录、他处会话撤销、当前会话保留', async () => {
    const r = await call(router, {
      method: 'POST',
      url: '/api/v1/registry/me/password',
      token,
      body: { currentPassword: 'old-pass-123', newPassword: 'new-pass-456' },
    });
    expect(r.status).toBe(200);
    expect(r.body?.data?.tokensRevoked).toBe(1);
    // 旧密码失效 / 新密码生效（验密单源 authenticate）
    expect(await registry.authenticate({ name: 'admin', password: 'old-pass-123' })).toBeNull();
    expect((await registry.authenticate({ name: 'admin', password: 'new-pass-456' }))?.userId).toBe(userId);
    // 他处会话撤销、当前会话保留（keepToken 语义）
    expect(registry.resolveToken(otherToken)).toBeNull();
    expect(registry.resolveToken(token)?.userId).toBe(userId);
  });

  it('旧密码错 → 401 registry_invalid_credentials（与登录同语义）', async () => {
    const r = await call(router, {
      method: 'POST',
      url: '/api/v1/registry/me/password',
      token,
      body: { currentPassword: 'wrong-pass', newPassword: 'new-pass-456' },
    });
    expect(r.status).toBe(401);
    expect(r.body?.error).toContain('registry_invalid_credentials');
  });

  it('新密码强度不足 → 400；密码未被改动', async () => {
    const r = await call(router, {
      method: 'POST',
      url: '/api/v1/registry/me/password',
      token,
      body: { currentPassword: 'old-pass-123', newPassword: 'short' },
    });
    expect(r.status).toBe(400);
    expect(r.body?.error).toContain('registry_invalid_password');
    expect((await registry.authenticate({ name: 'admin', password: 'old-pass-123' }))?.userId).toBe(userId);
  });

  it('无 token → 401（身份层闸）', async () => {
    const r = await call(router, {
      method: 'POST',
      url: '/api/v1/registry/me/password',
      body: { currentPassword: 'old-pass-123', newPassword: 'new-pass-456' },
    });
    expect(r.status).toBe(401);
  });

  it('logout 撤销当前会话票面值', async () => {
    const r = await call(router, { method: 'POST', url: '/api/v1/registry/logout', token });
    expect(r.status).toBe(200);
    expect(registry.resolveToken(token)).toBeNull();
  });
});
