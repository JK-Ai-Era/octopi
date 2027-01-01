/**
 * T4a 渠道锚定（arch/multi-tenancy.md §9 + service-topology-p2 §2.3 ②）：
 * - RegistryService binding CRUD：租户内可管、换目标重验同租户、幂等删除、重复干净错误
 * - HTTP 面 /api/v1/registry/bindings：X-Registry-Token 身份、租户域收口、fail-loud 校验
 */

import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import type { IncomingMessage, ServerResponse } from 'node:http';
import { WebApiRouter } from '@octopi-agent/gateway/web/api/router.js';
import type { Gateway } from '@octopi-agent/gateway/gateway/gateway.js';
import { authInfoForTest } from './helpers/gate-auth-info.js';
import { RegistryService } from '@octopi-agent/engine/harness/governance/registry/service.js';
import type { AgentId, BindingId, TenantId, UserId } from '@octopi-agent/engine/harness/governance/registry/types.js';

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

describe('RegistryService binding CRUD', () => {
  let registry: RegistryService;
  let tA: TenantId;
  let tB: TenantId;
  let uA: UserId;
  let uB: UserId;
  let agentA: AgentId;
  let agentB: AgentId;

  beforeEach(async () => {
    registry = await RegistryService.create({ dbPath: ':memory:' });
    const a = registry.registerUser({ name: 'alice' });
    const b = registry.registerUser({ name: 'bob' });
    tA = a.tenant.tenantId;
    tB = b.tenant.tenantId;
    uA = a.user.userId;
    uB = b.user.userId;
    agentA = registry.createAgent({ tenantId: tA, ownerUserId: uA, name: 'agent-a' }).agentId;
    agentB = registry.createAgent({ tenantId: tB, ownerUserId: uB, name: 'agent-b' }).agentId;
  });
  afterEach(() => registry.close());

  it('createBinding → resolveBinding 回环；缺省 sessionPolicy=per-user', () => {
    const created = registry.createBinding({
      tenantId: tA,
      platform: 'weixin',
      identity: 'user-1',
      agentId: agentA,
      viewerUserId: uA,
    });
    expect(created.sessionPolicy).toBe('per-user');
    const resolved = registry.resolveBinding({ tenantId: tA, platform: 'weixin', identity: 'user-1' });
    expect(resolved?.bindingId).toBe(created.bindingId);
    expect(resolved?.agentId).toBe(agentA);
  });

  it('createBinding：目标 agent 跨租户拒（绑定不出租户）', () => {
    expect(() =>
      registry.createBinding({ tenantId: tA, platform: 'weixin', identity: 'u', agentId: agentB, viewerUserId: uA }),
    ).toThrow(/registry_cross_tenant_binding/);
  });

  it('createBinding：重复 (tenant, platform, identity) 出干净错误，不裸抛 SQLite', () => {
    registry.createBinding({ tenantId: tA, platform: 'weixin', identity: 'dup', agentId: agentA, viewerUserId: uA });
    expect(() =>
      registry.createBinding({ tenantId: tA, platform: 'weixin', identity: 'dup', agentId: agentA, viewerUserId: uA }),
    ).toThrow(/registry_binding_exists/);
  });

  it('createBinding：非法 sessionPolicy 拒', () => {
    expect(() =>
      registry.createBinding({
        tenantId: tA,
        platform: 'weixin',
        identity: 'u',
        agentId: agentA,
        viewerUserId: uA,
        sessionPolicy: 'per-room' as never,
      }),
    ).toThrow(/registry_invalid_session_policy/);
  });

  it('createBinding：缺省 owner=创建者（拍板「谁的 bot 谁负责」）', () => {
    const created = registry.createBinding({
      tenantId: tA,
      platform: 'weixin',
      identity: 'owner-default',
      agentId: agentA,
      viewerUserId: uA,
    });
    expect(created.ownerUserId).toBe(uA);
  });

  it('createBinding：显式 owner 跨租户拒 registry_cross_tenant_owner', () => {
    expect(() =>
      registry.createBinding({
        tenantId: tA,
        platform: 'weixin',
        identity: 'owner-cross',
        agentId: agentA,
        viewerUserId: uA,
        ownerUserId: uB,
      }),
    ).toThrow(/registry_cross_tenant_owner/);
  });

  it('updateBinding：owner 变更=租户级管理动作——member 拒、tenant admin 可改', async () => {
    // member 自有 agent 的绑定：member（agent owner）自改 owner → registry_forbidden
    const member = await registry.createUserInTenant({ tenantId: tA, name: 'm1' });
    const agentM = registry.createAgent({ tenantId: tA, ownerUserId: member.userId, name: 'agent-m' }).agentId;
    const bindM = registry.createBinding({
      tenantId: tA,
      platform: 'weixin',
      identity: 'owner-gate',
      agentId: agentM,
      viewerUserId: member.userId,
    });
    expect(bindM.ownerUserId).toBe(member.userId);
    expect(() =>
      registry.updateBinding({
        bindingId: bindM.bindingId,
        tenantId: tA,
        viewerUserId: member.userId,
        patch: { ownerUserId: uA },
      }),
    ).toThrow(/registry_forbidden/);
    // tenant admin（uA 是 tA 首用户=admin）真改 owner 到第三人 → 生效且落库（回读钉持久化，评审 MINOR-4）
    const m2 = await registry.createUserInTenant({ tenantId: tA, name: 'm2' });
    const changed = registry.updateBinding({
      bindingId: bindM.bindingId,
      tenantId: tA,
      viewerUserId: uA,
      patch: { ownerUserId: m2.userId },
    });
    expect(changed.ownerUserId).toBe(m2.userId);
    expect(registry.getBinding(bindM.bindingId)?.ownerUserId).toBe(m2.userId);
  });

  it('createBinding：显式同租户 owner 成功写入（admin 指定他人）', async () => {
    const member = await registry.createUserInTenant({ tenantId: tA, name: 'm1' });
    const created = registry.createBinding({
      tenantId: tA,
      platform: 'weixin',
      identity: 'explicit-owner',
      agentId: agentA,
      viewerUserId: uA,
      ownerUserId: member.userId,
    });
    expect(created.ownerUserId).toBe(member.userId);
    expect(registry.resolveBinding({ tenantId: tA, platform: 'weixin', identity: 'explicit-owner' })?.ownerUserId).toBe(
      member.userId,
    );
  });

  it('MAJOR-1 回归：非 owner 本人删「别人主责」的绑定拒；删了重建不能绕过 owner 闸', async () => {
    const member = await registry.createUserInTenant({ tenantId: tA, name: 'm1' });
    const agentM = registry.createAgent({ tenantId: tA, ownerUserId: member.userId, name: 'agent-m' }).agentId;
    const bind = registry.createBinding({
      tenantId: tA,
      platform: 'weixin',
      identity: 'guard-del',
      agentId: agentM,
      viewerUserId: member.userId,
    });
    // admin 把 owner 改为第三人 m2（member 是 agent owner 但非 owner 本人）
    const m2 = await registry.createUserInTenant({ tenantId: tA, name: 'm2' });
    registry.updateBinding({ bindingId: bind.bindingId, tenantId: tA, viewerUserId: uA, patch: { ownerUserId: m2.userId } });
    // member（agent owner）删除 → 拒（否则删了重建同 triple 会把 owner 重置回自己）
    expect(() =>
      registry.deleteBinding({ bindingId: bind.bindingId, tenantId: tA, viewerUserId: member.userId }),
    ).toThrow(/registry_forbidden/);
    expect(registry.getBinding(bind.bindingId)).not.toBeNull();
    // tenant admin 可删
    expect(registry.deleteBinding({ bindingId: bind.bindingId, tenantId: tA, viewerUserId: uA })).toBe(true);
  });

  it('MAJOR-2 回归：removeUser 守护 bindings.owner——先转移/删除绑定再移除用户', async () => {
    const member = await registry.createUserInTenant({ tenantId: tA, name: 'm1' });
    const agentM = registry.createAgent({ tenantId: tA, ownerUserId: member.userId, name: 'agent-m' }).agentId;
    registry.createBinding({
      tenantId: tA,
      platform: 'weixin',
      identity: 'owned-by-m',
      agentId: agentM,
      viewerUserId: member.userId,
    });
    // agents 守护先拦（member 还拥有 agent）；转走 agent 后只剩 binding 归属 → bindings 守护拦
    expect(() => registry.removeUser({ userId: member.userId, viewerUserId: uA })).toThrow(/registry_user_owns_agents/);
    registry.updateAgent({ agentId: agentM, viewerUserId: uA, patch: { ownerUserId: uA } });
    expect(() => registry.removeUser({ userId: member.userId, viewerUserId: uA })).toThrow(/registry_user_owns_bindings/);
    // 转移 binding owner 后可移除（语义闭环：owner 不悬空）
    const bind = registry.resolveBinding({ tenantId: tA, platform: 'weixin', identity: 'owned-by-m' })!;
    registry.updateBinding({ bindingId: bind.bindingId, tenantId: tA, viewerUserId: uA, patch: { ownerUserId: uA } });
    expect(registry.removeUser({ userId: member.userId, viewerUserId: uA })).toBe(true);
    expect(registry.getBinding(bind.bindingId)?.ownerUserId).toBe(uA);
  });

  it('legacy 无主行（owner_user_id NULL 迁移态）→ ownerUserId=null，只判租户集', () => {
    (registry as unknown as { db: { raw: { prepare(sql: string): { run(...args: unknown[]): unknown } } } }).db.raw
      .prepare(
        'INSERT INTO bindings (binding_id, tenant_id, platform, identity, agent_id, owner_user_id, session_policy, created_at) VALUES (?, ?, ?, ?, ?, NULL, ?, ?)',
      )
      .run('b-legacy' as BindingId, tA, 'weixin', 'legacy-u', agentA, 'per-user', Date.now());
    expect(registry.resolveBinding({ tenantId: tA, platform: 'weixin', identity: 'legacy-u' })?.ownerUserId).toBeNull();
  });

  it('存量库迁移：无 owner_user_id 列的 bindings 被补列，legacy 行 ownerUserId=null', async () => {
    const { DatabaseSync } = await import('node:sqlite');
    const { mkdtempSync, rmSync } = await import('node:fs');
    const { join } = await import('node:path');
    const { tmpdir } = await import('node:os');
    const dir = mkdtempSync(join(tmpdir(), 'reg-mig-'));
    const dbPath = join(dir, 'registry.db');
    try {
      // 造「迁移前」旧库：bindings 无 owner_user_id（走 db.ts PRAGMA+ALTER 分支）
      const rawDb = new DatabaseSync(dbPath);
      rawDb.prepare(
        'CREATE TABLE bindings (binding_id TEXT PRIMARY KEY, tenant_id TEXT NOT NULL, platform TEXT NOT NULL, identity TEXT NOT NULL, agent_id TEXT NOT NULL, session_policy TEXT NOT NULL DEFAULT \'per-user\', created_at INTEGER NOT NULL, UNIQUE (tenant_id, platform, identity))',
      ).run();
      rawDb
        .prepare(
          'INSERT INTO bindings (binding_id, tenant_id, platform, identity, agent_id, session_policy, created_at) VALUES (?, ?, ?, ?, ?, ?, ?)',
        )
        .run('b-legacy-mig', 't-old', 'weixin', 'legacy-u', 'agent-old', 'per-user', 0);
      rawDb.close();
      const mig = await RegistryService.create({ dbPath });
      try {
        // ALTER 已补列：legacy 行 ownerUserId=null（无主 legacy 语义）
        expect(
          mig.resolveBinding({ tenantId: 't-old' as TenantId, platform: 'weixin', identity: 'legacy-u' })?.ownerUserId,
        ).toBeNull();
        // 新建绑定写入新列（缺省 owner=创建者）
        const a = mig.registerUser({ name: 'mig-user' });
        const agent = mig.createAgent({ tenantId: a.tenant.tenantId, ownerUserId: a.user.userId, name: 'agent-mig' });
        const created = mig.createBinding({
          tenantId: a.tenant.tenantId,
          platform: 'weixin',
          identity: 'post-mig',
          agentId: agent.agentId,
          viewerUserId: a.user.userId,
        });
        expect(created.ownerUserId).toBe(a.user.userId);
      } finally {
        mig.close();
      }
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it('updateBinding：换目标 agent + 会话策略；跨租户目标拒', () => {
    const created = registry.createBinding({
      tenantId: tA,
      platform: 'weixin',
      identity: 'u',
      agentId: agentA,
      viewerUserId: uA,
    });
    const agentA2 = registry.createAgent({ tenantId: tA, ownerUserId: uA, name: 'agent-a2' }).agentId;
    const updated = registry.updateBinding({
      bindingId: created.bindingId,
      tenantId: tA,
      viewerUserId: uA,
      patch: { agentId: agentA2, sessionPolicy: 'per-chat' },
    });
    expect(updated.agentId).toBe(agentA2);
    expect(updated.sessionPolicy).toBe('per-chat');
    expect(() =>
      registry.updateBinding({
        bindingId: created.bindingId,
        tenantId: tA,
        viewerUserId: uA,
        patch: { agentId: agentB },
      }),
    ).toThrow(/registry_cross_tenant_binding/);
  });

  it('updateBinding：越域/不存在一律 registry_binding_not_found（不泄漏存在性）', () => {
    const created = registry.createBinding({
      tenantId: tA,
      platform: 'weixin',
      identity: 'u',
      agentId: agentA,
      viewerUserId: uA,
    });
    expect(() =>
      registry.updateBinding({
        bindingId: created.bindingId,
        tenantId: tB,
        viewerUserId: uB,
        patch: { sessionPolicy: 'per-chat' },
      }),
    ).toThrow(/registry_binding_not_found/);
    expect(() =>
      registry.updateBinding({
        bindingId: 'nope' as BindingId,
        tenantId: tA,
        viewerUserId: uA,
        patch: { sessionPolicy: 'per-chat' },
      }),
    ).toThrow(/registry_binding_not_found/);
  });

  it('deleteBinding：删后幂等 false；越域删除不删行', () => {
    const created = registry.createBinding({
      tenantId: tA,
      platform: 'weixin',
      identity: 'u',
      agentId: agentA,
      viewerUserId: uA,
    });
    expect(registry.deleteBinding({ bindingId: created.bindingId, tenantId: tB, viewerUserId: uB })).toBe(false);
    expect(registry.getBinding(created.bindingId)).not.toBeNull();
    expect(registry.deleteBinding({ bindingId: created.bindingId, tenantId: tA, viewerUserId: uA })).toBe(true);
    expect(registry.deleteBinding({ bindingId: created.bindingId, tenantId: tA, viewerUserId: uA })).toBe(false);
  });
});

describe('WebApiRouter /registry/bindings（HTTP 面）', () => {
  let registry: RegistryService;
  let router: WebApiRouter;
  let aliceToken: string;
  let bobToken: string;

  beforeEach(async () => {
    registry = await RegistryService.create({ dbPath: ':memory:' });
    const stub = {
      getRegistry: () => registry,
      attachRegistryAgent: async () => true,
      detachRegistryAgent: () => {},
    };
    router = new WebApiRouter({
      gateway: stub as unknown as Gateway,
      authInfoOf: (req) => authInfoForTest(req, { resolveToken: (t) => registry.resolveToken(t) }),
    });
    const regA = await call(router, { method: 'POST', url: '/api/v1/registry/register', body: { name: 'alice' } });
    aliceToken = (regA.body?.data as { token: string }).token;
    const regB = await call(router, { method: 'POST', url: '/api/v1/registry/register', body: { name: 'bob' } });
    bobToken = (regB.body?.data as { token: string }).token;
  });
  afterEach(() => registry.close());

  async function createAgent(token: string, name: string): Promise<string> {
    const res = await call(router, {
      method: 'POST',
      url: '/api/v1/registry/agents',
      token,
      body: { name },
    });
    expect(res.status).toBe(201);
    return (res.body?.data as { agentId: string }).agentId;
  }

  it('POST bindings：归属域=身份域；目标 agent 跨租户 400', async () => {
    const agentA = await createAgent(aliceToken, 'agent-a');
    const agentB = await createAgent(bobToken, 'agent-b');
    const ok = await call(router, {
      method: 'POST',
      url: '/api/v1/registry/bindings',
      token: aliceToken,
      body: { platform: 'weixin', identity: 'u1', agentId: agentA, sessionPolicy: 'per-chat' },
    });
    expect(ok.status).toBe(201);
    expect((ok.body?.data as { sessionPolicy: string }).sessionPolicy).toBe('per-chat');

    const cross = await call(router, {
      method: 'POST',
      url: '/api/v1/registry/bindings',
      token: aliceToken,
      body: { platform: 'weixin', identity: 'u2', agentId: agentB },
    });
    expect(cross.status).toBe(400);
    expect(cross.body?.error).toMatch(/registry_cross_tenant_binding/);
  });

  it('POST bindings：重复 triple 400 registry_binding_exists；缺字段 400', async () => {
    const agentA = await createAgent(aliceToken, 'agent-a');
    const body = { platform: 'weixin', identity: 'dup', agentId: agentA };
    await call(router, { method: 'POST', url: '/api/v1/registry/bindings', token: aliceToken, body });
    const dup = await call(router, { method: 'POST', url: '/api/v1/registry/bindings', token: aliceToken, body });
    expect(dup.status).toBe(409);
    expect(dup.body?.error).toMatch(/registry_binding_exists/);

    const missing = await call(router, {
      method: 'POST',
      url: '/api/v1/registry/bindings',
      token: aliceToken,
      body: { platform: 'weixin' },
    });
    expect(missing.status).toBe(400);
  });

  it('POST bindings：非法 sessionPolicy 400 明示（与 PATCH 同口径，MIN-4）', async () => {
    const agentA = await createAgent(aliceToken, 'agent-a');
    const bad = await call(router, {
      method: 'POST',
      url: '/api/v1/registry/bindings',
      token: aliceToken,
      body: { platform: 'weixin', identity: 'policy-check', agentId: agentA, sessionPolicy: 'per-room' },
    });
    expect(bad.status).toBe(400);
    expect(bad.body?.error).toMatch(/registry_invalid_session_policy/);
  });

  it('GET bindings：身份域收口（各看各的，互不可见）', async () => {
    const agentA = await createAgent(aliceToken, 'agent-a');
    const agentB = await createAgent(bobToken, 'agent-b');
    await call(router, {
      method: 'POST',
      url: '/api/v1/registry/bindings',
      token: aliceToken,
      body: { platform: 'weixin', identity: 'u1', agentId: agentA },
    });
    await call(router, {
      method: 'POST',
      url: '/api/v1/registry/bindings',
      token: bobToken,
      body: { platform: 'weixin', identity: 'u1', agentId: agentB },
    });
    const listA = await call(router, { method: 'GET', url: '/api/v1/registry/bindings', token: aliceToken });
    const rowsA = listA.body?.data as unknown as Array<{ agentId: string }>;
    expect(rowsA).toHaveLength(1);
    expect(rowsA[0]!.agentId).toBe(agentA);
  });

  it('bindings 单条操作：平台 admin 可跨租户管（MIN-7 对齐知识面口径）', async () => {
    // alice 是首注册用户 = 平台 admin；bob 的 binding 由 alice 跨租户管
    const agentB = await createAgent(bobToken, 'agent-b');
    const created = await call(router, {
      method: 'POST',
      url: '/api/v1/registry/bindings',
      token: bobToken,
      body: { platform: 'weixin', identity: 'admin-managed', agentId: agentB },
    });
    expect(created.status).toBe(201);
    const bindingId = (created.body?.data as { bindingId: string }).bindingId;

    const patched = await call(router, {
      method: 'PATCH',
      url: `/api/v1/registry/bindings/${bindingId}`,
      token: aliceToken,
      body: { sessionPolicy: 'per-chat' },
    });
    expect(patched.status).toBe(200);
    expect((patched.body?.data as { sessionPolicy: string }).sessionPolicy).toBe('per-chat');

    const got = await call(router, {
      method: 'GET',
      url: `/api/v1/registry/bindings/${bindingId}`,
      token: aliceToken,
    });
    expect(got.status).toBe(200);

    const deleted = await call(router, {
      method: 'DELETE',
      url: `/api/v1/registry/bindings/${bindingId}`,
      token: aliceToken,
    });
    expect(deleted.status).toBe(200);
  });

  it('POST/PATCH bindings：ownerUserId 缺省=创建者、显式跨租户 400；PATCH 透传', async () => {
    const agentA = await createAgent(aliceToken, 'agent-own');
    const ok = await call(router, {
      method: 'POST',
      url: '/api/v1/registry/bindings',
      token: aliceToken,
      body: { platform: 'weixin', identity: 'own-1', agentId: agentA },
    });
    expect(ok.status).toBe(201);
    const created = ok.body?.data as { bindingId: string; ownerUserId: string | null };
    const aliceMe = await call(router, { method: 'GET', url: '/api/v1/registry/me', token: aliceToken });
    const aliceId = (aliceMe.body?.data as { user: { userId: string } }).user.userId;
    // 缺省 owner = 创建者（钉住具体值，非 just truthy——评审 MINOR-4）
    expect(created.ownerUserId).toBe(aliceId);

    // 显式 owner 跨租户（bob 的 userId）→ 400 registry_cross_tenant_owner
    const bobMe = await call(router, { method: 'GET', url: '/api/v1/registry/me', token: bobToken });
    const bobId = (bobMe.body?.data as { user: { userId: string } }).user.userId;
    const cross = await call(router, {
      method: 'POST',
      url: '/api/v1/registry/bindings',
      token: aliceToken,
      body: { platform: 'weixin', identity: 'own-2', agentId: agentA, ownerUserId: bobId },
    });
    expect(cross.status).toBe(400);
    expect(cross.body?.error).toMatch(/registry_cross_tenant_owner/);

    // ownerUserId 在场但非法 → 400 明示（fail-loud，不静默落默认 owner）
    const bad = await call(router, {
      method: 'POST',
      url: '/api/v1/registry/bindings',
      token: aliceToken,
      body: { platform: 'weixin', identity: 'own-3', agentId: agentA, ownerUserId: 42 },
    });
    expect(bad.status).toBe(400);
    expect(bad.body?.error).toMatch(/registry_invalid/);

    // PATCH ownerUserId 透传（同租户同值幂等）
    const patch = await call(router, {
      method: 'PATCH',
      url: `/api/v1/registry/bindings/${created.bindingId}`,
      token: aliceToken,
      body: { ownerUserId: created.ownerUserId },
    });
    expect(patch.status).toBe(200);
    expect((patch.body?.data as { ownerUserId: string | null }).ownerUserId).toBe(created.ownerUserId);
  });

  it('PATCH bindings：换目标/策略生效；非法策略 400；空 patch 400', async () => {
    const agentA = await createAgent(aliceToken, 'agent-a');
    const agentA2 = await createAgent(aliceToken, 'agent-a2');
    const created = await call(router, {
      method: 'POST',
      url: '/api/v1/registry/bindings',
      token: aliceToken,
      body: { platform: 'weixin', identity: 'u1', agentId: agentA },
    });
    const bindingId = (created.body?.data as { bindingId: string }).bindingId;

    const patched = await call(router, {
      method: 'PATCH',
      url: `/api/v1/registry/bindings/${bindingId}`,
      token: aliceToken,
      body: { agentId: agentA2, sessionPolicy: 'per-message' },
    });
    expect(patched.status).toBe(200);
    expect((patched.body?.data as { agentId: string }).agentId).toBe(agentA2);
    expect((patched.body?.data as { sessionPolicy: string }).sessionPolicy).toBe('per-message');

    const badPolicy = await call(router, {
      method: 'PATCH',
      url: `/api/v1/registry/bindings/${bindingId}`,
      token: aliceToken,
      body: { sessionPolicy: 'per-room' },
    });
    expect(badPolicy.status).toBe(400);
    expect(badPolicy.body?.error).toMatch(/registry_invalid_session_policy/);

    const empty = await call(router, {
      method: 'PATCH',
      url: `/api/v1/registry/bindings/${bindingId}`,
      token: aliceToken,
      body: {},
    });
    expect(empty.status).toBe(400);
  });

  it('PATCH/DELETE 越域：404 registry_binding_not_found（不泄漏存在性）', async () => {
    const agentA = await createAgent(aliceToken, 'agent-a');
    const created = await call(router, {
      method: 'POST',
      url: '/api/v1/registry/bindings',
      token: aliceToken,
      body: { platform: 'weixin', identity: 'u1', agentId: agentA },
    });
    const bindingId = (created.body?.data as { bindingId: string }).bindingId;

    const crossPatch = await call(router, {
      method: 'PATCH',
      url: `/api/v1/registry/bindings/${bindingId}`,
      token: bobToken,
      body: { sessionPolicy: 'per-chat' },
    });
    expect(crossPatch.status).toBe(404);

    const crossDelete = await call(router, {
      method: 'DELETE',
      url: `/api/v1/registry/bindings/${bindingId}`,
      token: bobToken,
    });
    expect(crossDelete.status).toBe(404);
    expect(registry.getBinding(bindingId as BindingId)).not.toBeNull();

    const del = await call(router, {
      method: 'DELETE',
      url: `/api/v1/registry/bindings/${bindingId}`,
      token: aliceToken,
    });
    expect(del.status).toBe(200);
    expect((del.body?.data as { deleted: boolean }).deleted).toBe(true);
  });

  it('无 X-Registry-Token 一律 401（绑定是租户资产，无宿主面全量语义）', async () => {
    const res = await call(router, { method: 'GET', url: '/api/v1/registry/bindings' });
    expect(res.status).toBe(401);
  });
});
