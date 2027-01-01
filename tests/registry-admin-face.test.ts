/**
 * M1 管理面（arch/tenant-management-plane.md，fork 1b/2b/3a 拍板 2026-12-25）：
 * - fork 1b 角色两级：注册者=admin、加人缺省 member、存量回填 admin、最后 admin 护栏
 * - 成员管理：列表/任命/移除（移除护栏：名下有 agent、最后 admin；级联撤 token）
 * - owner 转移：仅平台/租户 admin；新 owner 同租户
 * - deleteAgent 级联 mounts（T3b 遗留①）
 * - fork 2b binding 写闸：目标 agent 的 owner / 租户 admin / 平台 admin
 */
import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import { DatabaseSync } from 'node:sqlite';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { authInfoForTest } from './helpers/gate-auth-info.js';
import { join } from 'node:path';
import type { IncomingMessage, ServerResponse } from 'node:http';
import { WebApiRouter } from '@octopi-agent/gateway/web/api/router.js';
import type { Gateway } from '@octopi-agent/gateway/gateway/gateway.js';
import { RegistryService } from '@octopi-agent/engine/harness/governance/registry/service.js';
import { RegistryDatabase } from '@octopi-agent/engine/harness/governance/registry/db.js';
import type { AgentId, TenantId, UserId } from '@octopi-agent/engine/harness/governance/registry/types.js';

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

describe('RegistryService — 角色两级（fork 1b）', () => {
  let registry: RegistryService;
  beforeEach(async () => {
    registry = await RegistryService.create({ dbPath: ':memory:' });
  });
  afterEach(() => registry.close());

  it('注册者=事实 admin（fork 1b 显式化）；加人缺省 member', async () => {
    const a = registry.registerUser({ name: 'alice' });
    expect(a.user.role).toBe('admin');
    const member = await registry.createUserInTenant({
      tenantId: a.tenant.tenantId,
      name: 'm1',
    });
    expect(member.role).toBe('member');
    const coAdmin = await registry.createUserInTenant({
      tenantId: a.tenant.tenantId,
      name: 'm2',
      role: 'admin',
    });
    expect(coAdmin.role).toBe('admin');
  });

  it('非法 role 拒（registry_invalid_role）', async () => {
    const a = registry.registerUser({ name: 'alice' });
    await expect(
      registry.createUserInTenant({
        tenantId: a.tenant.tenantId,
        name: 'm1',
        role: 'root' as never,
      }),
    ).rejects.toThrow(/registry_invalid_role/);
  });

  it('平台 admin 必为租户 admin（M2 不变量）：播种缺省升 admin；显式 member 拒', async () => {
    const a = registry.registerUser({ name: 'alice' });
    // 播种路径（②③部署 onboarding）同形调用：isPlatformAdmin=true 不带 role → 落 admin
    const seeded = await registry.createUserInTenant({
      tenantId: a.tenant.tenantId,
      name: 'seed-admin',
      isPlatformAdmin: true,
    });
    expect(seeded.role).toBe('admin');
    expect(seeded.isPlatformAdmin).toBe(true);
    // 矛盾输入 fail-loud：平台 admin + member 显式拒
    await expect(
      registry.createUserInTenant({
        tenantId: a.tenant.tenantId,
        name: 'contradiction',
        isPlatformAdmin: true,
        role: 'member',
      }),
    ).rejects.toThrow(/registry_invalid_role/);
  });

  it('存量库补列回填 admin（迁移不静默削权）；迁移只跑一次（升级后降级不被反复提权）', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'registry-mig-'));
    const dbPath = join(dir, 'registry.db');
    let db: RegistryDatabase | undefined;
    try {
      // 造旧 schema（无 role 列）+ 一行存量用户
      const legacy = new DatabaseSync(dbPath);
      legacy.exec(`CREATE TABLE users (
        user_id TEXT PRIMARY KEY, tenant_id TEXT NOT NULL, name TEXT NOT NULL UNIQUE,
        is_platform_admin INTEGER NOT NULL DEFAULT 0, created_at INTEGER NOT NULL
      );`);
      legacy
        .prepare('INSERT INTO users (user_id, tenant_id, name, is_platform_admin, created_at) VALUES (?, ?, ?, ?, ?)')
        .run('u-legacy', 't-legacy', 'old-user', 1, Date.now());
      legacy.close();

      // 打开即迁移：补列 + 回填 admin
      db = await RegistryDatabase.create({ dbPath });
      const row = db.raw.prepare('SELECT role FROM users WHERE user_id = ?').get('u-legacy') as { role: string };
      expect(row.role).toBe('admin');

      // 迁移只该跑一次（复审 MINOR-4）：降级后再开，role 不得被反复回填成 admin——
      // 否则「升级后已降级的成员」会被每次启动静默重新提权
      db.raw.prepare("UPDATE users SET role = 'member' WHERE user_id = 'u-legacy'").run();
      db.close();
      db = undefined;
      db = await RegistryDatabase.create({ dbPath });
      const again = db.raw.prepare('SELECT role FROM users WHERE user_id = ?').get('u-legacy') as { role: string };
      expect(again.role).toBe('member');
    } finally {
      // close 后置 undefined：create 抛错时不对已关句柄二次 close（掩盖原始错误）
      db?.close();
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it('definition 死键剥除（2027-01-01 白名单收缩的存量迁移；行为中性、开库幂等）', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'registry-mig-'));
    const dbPath = join(dir, 'registry.db');
    let db: RegistryDatabase | undefined;
    try {
      db = await RegistryDatabase.create({ dbPath });
      db.raw
        .prepare(
          "INSERT INTO agents (agent_id, tenant_id, owner_user_id, visibility, name, definition, created_at, updated_at) VALUES ('a-dead', 't-1', 'u-1', 'private', 'n', ?, 1, 1)",
        )
        .run(JSON.stringify({ name: 'x', description: 'y', model: 'p/m', persona: { name: 'n', description: '', systemPrompt: 's' } }));
      db.close();
      db = undefined;

      // 重开即剥除：name/description 自始无消费者（展示走 agents.name 列），
      // 其余键原样保留
      db = await RegistryDatabase.create({ dbPath });
      const row = db.raw.prepare('SELECT definition FROM agents WHERE agent_id = ?').get('a-dead') as {
        definition: string;
      };
      expect(JSON.parse(row.definition)).toEqual({
        model: 'p/m',
        persona: { name: 'n', description: '', systemPrompt: 's' },
      });
    } finally {
      db?.close();
      rmSync(dir, { recursive: true, force: true });
    }
  });
});

describe('RegistryService — 成员管理（M1）', () => {
  let registry: RegistryService;
  let tA: TenantId;
  let adminA: UserId;
  let memberA: UserId;
  let tB: TenantId;
  let adminB: UserId;

  beforeEach(async () => {
    registry = await RegistryService.create({ dbPath: ':memory:' });
    const a = registry.registerUser({ name: 'alice' });
    adminA = a.user.userId;
    tA = a.tenant.tenantId;
    memberA = (await registry.createUserInTenant({ tenantId: tA, name: 'm1' })).userId;
    const b = registry.registerUser({ name: 'bob' });
    adminB = b.user.userId;
    tB = b.tenant.tenantId;
  });
  afterEach(() => registry.close());

  it('listUsersInTenant：同租户成员可见；他租户普通成员拒；平台 admin 任意', () => {
    expect(registry.listUsersInTenant({ tenantId: tA, viewerUserId: memberA })).toHaveLength(2);
    expect(() => registry.listUsersInTenant({ tenantId: tA, viewerUserId: adminB })).toThrow(/registry_cross_tenant/);
    // alice 是首注册用户=平台 admin，可跨租户列
    expect(registry.listUsersInTenant({ tenantId: tB, viewerUserId: adminA })).toHaveLength(1);
  });

  it('setUserRole：租户 admin 任命/降级；普通成员拒', async () => {
    registry.setUserRole({ userId: memberA, role: 'admin', viewerUserId: adminA });
    expect(registry.getUser(memberA)?.role).toBe('admin');
    registry.setUserRole({ userId: memberA, role: 'member', viewerUserId: adminA });
    expect(registry.getUser(memberA)?.role).toBe('member');
    // 普通成员不能任命自己
    expect(() => registry.setUserRole({ userId: memberA, role: 'admin', viewerUserId: memberA })).toThrow(
      /registry_forbidden/,
    );
  });

  it('setUserRole 护栏：最后 admin 不可降；平台 admin 归平台管（同租户真场景，评审 MAJOR-5）', async () => {
    // 最后 admin 护栏用非平台 admin 场景（adminB = tB 唯一租户 admin）：
    // 平台 admin 的降级被不变量先拒（registry_invalid_role），测不到护栏本身
    expect(() => registry.setUserRole({ userId: adminB, role: 'member', viewerUserId: adminB })).toThrow(
      /registry_last_admin/,
    );
    // 平台 admin 不可降级为 member（不变量，MINOR-1）——对任何操作者都是非法操作
    expect(() => registry.setUserRole({ userId: adminA, role: 'member', viewerUserId: adminA })).toThrow(
      /registry_invalid_role/,
    );
    // 同租户租户 admin（非平台 admin）动平台 admin 的管理面（移除/重置密码）→ 拒。
    // 注意场景必须同租户：跨租户会被租户闸先拒，测不到「平台 admin 归平台管」守卫本身
    registry.setUserRole({ userId: memberA, role: 'admin', viewerUserId: adminA });
    expect(registry.getUser(memberA)?.role).toBe('admin');
    expect(() => registry.removeUser({ userId: adminA, viewerUserId: memberA })).toThrow(
      /platform admins are managed by a platform admin/,
    );
    await expect(
      registry.resetUserPassword({ userId: adminA, password: 'pw-99999999', viewerUserId: memberA }),
    ).rejects.toThrow(/platform admins are managed by a platform admin/);
  });

  it('resetUserPassword 撤销目标旧 token（NIT-1 正向：m6 修复本体有覆盖）', async () => {
    registry.setUserRole({ userId: memberA, role: 'admin', viewerUserId: adminA });
    const oldToken = registry.issueToken(memberA);
    expect(registry.resolveToken(oldToken)).not.toBeNull();
    await registry.resetUserPassword({ userId: memberA, password: 'pw-new-password', viewerUserId: adminA });
    // 旧会话 token 全部失效（账号疑似泄漏的典型动作）
    expect(registry.resolveToken(oldToken)).toBeNull();
    // 新密码可登录
    expect(await registry.authenticate({ name: 'm1', password: 'pw-new-password' })).not.toBeNull();
  });

  it('removeUser：护栏（最后 admin / 名下有 agent）+ 级联撤 token', async () => {
    const owned = registry.createAgent({ tenantId: tA, ownerUserId: memberA, name: 'm1-agent' });
    // 名下有 agent → 拒
    expect(() => registry.removeUser({ userId: memberA, viewerUserId: adminA })).toThrow(/registry_user_owns_agents/);
    // 最后 admin → 拒
    expect(() => registry.removeUser({ userId: adminA, viewerUserId: adminA })).toThrow(/registry_last_admin/);

    // 清掉名下 agent 后可移除；token 级联撤销
    registry.deleteAgent({ agentId: owned.agentId, viewerUserId: memberA });
    const token = registry.issueToken(memberA);
    registry.removeUser({ userId: memberA, viewerUserId: adminA });
    expect(registry.getUser(memberA)).toBeNull();
    expect(registry.resolveToken(token)).toBeNull();
  });
});

describe('RegistryService — owner 转移 + 级联（M1）', () => {
  let registry: RegistryService;
  let tA: TenantId;
  let adminA: UserId;
  let memberA: UserId;
  let agentA: AgentId;

  beforeEach(async () => {
    registry = await RegistryService.create({ dbPath: ':memory:' });
    const a = registry.registerUser({ name: 'alice' });
    adminA = a.user.userId;
    tA = a.tenant.tenantId;
    memberA = (await registry.createUserInTenant({ tenantId: tA, name: 'm1' })).userId;
    agentA = registry.createAgent({ tenantId: tA, ownerUserId: adminA, name: 'a1' }).agentId;
  });
  afterEach(() => registry.close());

  it('owner 转移：仅平台/租户 admin；新 owner 同租户', () => {
    // admin 转给 member（同租户）
    const updated = registry.updateAgent({
      agentId: agentA,
      viewerUserId: adminA,
      patch: { ownerUserId: memberA },
    });
    expect(updated.ownerUserId).toBe(memberA);
    // 普通 owner（非 admin）不能转移
    registry.createAgent({ tenantId: tA, ownerUserId: memberA, name: 'm1-owned' });
    const owned = registry.listAgents({ tenantId: tA, viewerUserId: memberA }).find((x) => x.name === 'm1-owned')!;
    expect(() =>
      registry.updateAgent({ agentId: owned.agentId, viewerUserId: memberA, patch: { ownerUserId: adminA } }),
    ).toThrow(/registry_forbidden/);
    // 新 owner 跨租户拒
    const b = registry.registerUser({ name: 'bob' });
    expect(() =>
      registry.updateAgent({ agentId: agentA, viewerUserId: adminA, patch: { ownerUserId: b.user.userId } }),
    ).toThrow(/registry_cross_tenant_owner/);
  });

  it('deleteAgent 级联 mounts（T3b 遗留①）：agent 挂载 + agentRef 挂载清掉，他行不动', () => {
    const src = registry.createKnowledgeSource({ scope: 'tenant', tenantId: tA, name: 'src' });
    registry.createMount({
      tenantId: tA,
      consumerType: 'agent',
      consumerId: agentA,
      sourceType: 'knowledge',
      sourceId: src.sourceId,
    });
    registry.createMount({
      tenantId: tA,
      consumerType: 'session',
      consumerId: 'sess-1',
      sourceType: 'knowledge',
      sourceId: src.sourceId,
      agentRef: agentA,
    });
    const other = registry.createAgent({ tenantId: tA, ownerUserId: adminA, name: 'a2' });
    registry.createMount({
      tenantId: tA,
      consumerType: 'agent',
      consumerId: other.agentId,
      sourceType: 'knowledge',
      sourceId: src.sourceId,
    });

    expect(registry.deleteAgent({ agentId: agentA, viewerUserId: adminA })).toBe(true);
    const left = registry.listMounts({ tenantId: tA });
    expect(left).toHaveLength(1);
    expect(left[0]!.consumerId).toBe(other.agentId);
  });
});

describe('RegistryService — binding 写闸（fork 2b，MIN-5 收紧）', () => {
  let registry: RegistryService;
  let tA: TenantId;
  let adminA: UserId;
  let memberA: UserId;
  let memberB: UserId;
  let agentOfMember: AgentId;
  let agentOfAdmin: AgentId;

  beforeEach(async () => {
    registry = await RegistryService.create({ dbPath: ':memory:' });
    const a = registry.registerUser({ name: 'alice' });
    adminA = a.user.userId;
    tA = a.tenant.tenantId;
    memberA = (await registry.createUserInTenant({ tenantId: tA, name: 'm1' })).userId;
    memberB = (await registry.createUserInTenant({ tenantId: tA, name: 'm2' })).userId;
    agentOfMember = registry.createAgent({ tenantId: tA, ownerUserId: memberA, name: 'm1-agent' }).agentId;
    agentOfAdmin = registry.createAgent({ tenantId: tA, ownerUserId: adminA, name: 'admin-agent' }).agentId;
  });
  afterEach(() => registry.close());

  it('createBinding：他人 private agent 拒（防把渠道身份指到他人会话面）', () => {
    expect(() =>
      registry.createBinding({
        tenantId: tA,
        platform: 'weixin',
        identity: 'u1',
        agentId: agentOfMember,
        viewerUserId: memberB,
      }),
    ).toThrow(/registry_forbidden/);
    // owner 自己可以
    expect(() =>
      registry.createBinding({
        tenantId: tA,
        platform: 'weixin',
        identity: 'u1',
        agentId: agentOfMember,
        viewerUserId: memberA,
      }),
    ).not.toThrow();
  });

  it('createBinding：租户 admin 可为成员 agent 建绑定', () => {
    expect(() =>
      registry.createBinding({
        tenantId: tA,
        platform: 'weixin',
        identity: 'u2',
        agentId: agentOfMember,
        viewerUserId: adminA,
      }),
    ).not.toThrow();
  });

  it('updateBinding：双向闸（当前+新目标都须持权）', () => {
    const created = registry.createBinding({
      tenantId: tA,
      platform: 'weixin',
      identity: 'u3',
      agentId: agentOfMember,
      viewerUserId: memberA,
    });
    // memberB 无权改道
    expect(() =>
      registry.updateBinding({
        bindingId: created.bindingId,
        tenantId: tA,
        viewerUserId: memberB,
        patch: { agentId: agentOfAdmin },
      }),
    ).toThrow(/registry_forbidden/);
    // memberA（当前目标 owner）也不能把渠道指到 admin 的 agent（新目标无权）
    expect(() =>
      registry.updateBinding({
        bindingId: created.bindingId,
        tenantId: tA,
        viewerUserId: memberA,
        patch: { agentId: agentOfAdmin },
      }),
    ).toThrow(/registry_forbidden/);
    // 租户 admin 双向可改
    const updated = registry.updateBinding({
      bindingId: created.bindingId,
      tenantId: tA,
      viewerUserId: adminA,
      patch: { agentId: agentOfAdmin },
    });
    expect(updated.agentId).toBe(agentOfAdmin);
  });

  it('deleteBinding：非 owner 非 admin 拒', () => {
    const created = registry.createBinding({
      tenantId: tA,
      platform: 'weixin',
      identity: 'u4',
      agentId: agentOfMember,
      viewerUserId: memberA,
    });
    expect(() =>
      registry.deleteBinding({ bindingId: created.bindingId, tenantId: tA, viewerUserId: memberB }),
    ).toThrow(/registry_forbidden/);
    expect(registry.deleteBinding({ bindingId: created.bindingId, tenantId: tA, viewerUserId: memberA })).toBe(true);
  });
});

describe('WebApiRouter /registry — 成员面 + purge（M1 HTTP 面）', () => {
  let registry: RegistryService;
  let router: WebApiRouter;
  let adminToken: string;
  let memberToken: string;
  let purged: string[];
  let knowledgeCalls: string[];

  beforeEach(async () => {
    registry = await RegistryService.create({ dbPath: ':memory:' });
    purged = [];
    knowledgeCalls = [];
    const stub = {
      getRegistry: () => registry,
      attachRegistryAgent: async () => true,
      detachRegistryAgent: () => {},
      getKnowledgeClient: async () => ({
        setAgentVisibility: async (...args: unknown[]) => {
          knowledgeCalls.push(`setAgentVisibility:${JSON.stringify(args)}`);
        },
        setSessionVisibility: async (...args: unknown[]) => {
          knowledgeCalls.push(`setSessionVisibility:${JSON.stringify(args)}`);
        },
        clearSessionVisibility: async (...args: unknown[]) => {
          knowledgeCalls.push(`clearSessionVisibility:${JSON.stringify(args)}`);
        },
      }),
      purgeRegistryAgentHome: async (record: { agentId: string }) => {
        purged.push(record.agentId);
        return true;
      },
    };
    router = new WebApiRouter({
      gateway: stub as unknown as Gateway,
      authInfoOf: (req) => authInfoForTest(req, { resolveToken: (t) => registry.resolveToken(t) }),
    });
    const regA = await call(router, {
      method: 'POST',
      url: '/api/v1/registry/register',
      body: { name: 'alice' },
    });
    adminToken = (regA.body?.data as { token: string }).token;
    await call(router, {
      method: 'POST',
      url: '/api/v1/registry/tenants/self/users',
      token: adminToken,
      body: { name: 'm1', password: 'pw-m1-secure' },
    });
    const login = await call(router, {
      method: 'POST',
      url: '/api/v1/registry/login',
      body: { name: 'm1', password: 'pw-m1-secure' },
    });
    memberToken = (login.body?.data as { token: string }).token;
  });
  afterEach(() => registry.close());

  it('GET tenants/self：成员列表；GET tenants：普通成员 403（平台 admin 专属）', async () => {
    const self = await call(router, { method: 'GET', url: '/api/v1/registry/tenants/self', token: memberToken });
    expect(self.status).toBe(200);
    expect((self.body?.data as { members: unknown[] }).members).toHaveLength(2);

    const forbidden = await call(router, { method: 'GET', url: '/api/v1/registry/tenants', token: memberToken });
    expect(forbidden.status).toBe(403);
    const all = await call(router, { method: 'GET', url: '/api/v1/registry/tenants', token: adminToken });
    expect((all.body?.data as unknown as unknown[]).length).toBe(1);
  });

  it('加人/任命/重置密码/移除 全链路；member 加人 403', async () => {
    const forbidden = await call(router, {
      method: 'POST',
      url: '/api/v1/registry/tenants/self/users',
      token: memberToken,
      body: { name: 'm2' },
    });
    expect(forbidden.status).toBe(403);

    const created = await call(router, {
      method: 'POST',
      url: '/api/v1/registry/tenants/self/users',
      token: adminToken,
      body: { name: 'm2' },
    });
    expect(created.status).toBe(201);
    const m2 = (created.body?.data as { userId: string; role: string });
    expect(m2.role).toBe('member');

    const promoted = await call(router, {
      method: 'PATCH',
      url: `/api/v1/registry/tenants/self/users/${m2.userId}`,
      token: adminToken,
      body: { role: 'admin' },
    });
    expect(promoted.status).toBe(200);
    expect((promoted.body?.data as { role: string }).role).toBe('admin');

    const reset = await call(router, {
      method: 'POST',
      url: `/api/v1/registry/tenants/self/users/${m2.userId}/password`,
      token: adminToken,
      body: { password: 'pw-2-restored' },
    });
    expect(reset.status).toBe(200);
    // 密码强度复用 onboarding 同源（MIN_ADMIN_PASSWORD_LENGTH=8）
    const tooShort = await call(router, {
      method: 'POST',
      url: `/api/v1/registry/tenants/self/users/${m2.userId}/password`,
      token: adminToken,
      body: { password: 'pw-2' },
    });
    expect(tooShort.status).toBe(400);

    const removed = await call(router, {
      method: 'DELETE',
      url: `/api/v1/registry/tenants/self/users/${m2.userId}`,
      token: adminToken,
    });
    expect(removed.status).toBe(200);
    expect((removed.body?.data as { removed: boolean }).removed).toBe(true);
  });

  it('DELETE agents 携 purge=true → 桥回收家当；缺省不回收', async () => {
    const a1 = await call(router, {
      method: 'POST',
      url: '/api/v1/registry/agents',
      token: adminToken,
      body: { name: 'a1' },
    });
    const a2 = await call(router, {
      method: 'POST',
      url: '/api/v1/registry/agents',
      token: adminToken,
      body: { name: 'a2' },
    });
    const id1 = (a1.body?.data as { agentId: string }).agentId;
    const id2 = (a2.body?.data as { agentId: string }).agentId;

    const del1 = await call(router, { method: 'DELETE', url: `/api/v1/registry/agents/${id1}`, token: adminToken });
    expect((del1.body?.data as { deleted: boolean }).deleted).toBe(true);
    expect(purged).toEqual([]);

    const del2 = await call(router, {
      method: 'DELETE',
      url: `/api/v1/registry/agents/${id2}?purge=true`,
      token: adminToken,
    });
    expect((del2.body?.data as { deleted: boolean; purged: boolean }).purged).toBe(true);
    expect(purged).toEqual([id2]);
  });

  it('DELETE agents 反物化级联 mounts（M4 HTTP 面）：agent 挂载 unmount + session 挂载 clear', async () => {
    const created = await call(router, {
      method: 'POST',
      url: '/api/v1/registry/agents',
      token: adminToken,
      body: { name: 'a-mounts' },
    });
    const createdData = created.body?.data as { agentId: string; tenantId: string };
    const id = createdData.agentId;

    // 挂载前置：知识源须先注册（createMount 的 requireSource）
    const tenantId = createdData.tenantId as TenantId;
    registry.createKnowledgeSource({ scope: 'tenant', tenantId, name: 'k1' });
    registry.createKnowledgeSource({ scope: 'tenant', tenantId, name: 'k2' });
    const sources = registry.listKnowledgeSources({ viewerTenantId: tenantId, isPlatformAdmin: true });
    const k1 = sources.find((s) => s.name === 'k1')!.sourceId;
    const k2 = sources.find((s) => s.name === 'k2')!.sourceId;

    // 挂两类 + project（501 无执法行）
    const m1resp = await call(router, {
      method: 'POST',
      url: '/api/v1/registry/mounts',
      token: adminToken,
      body: { consumerType: 'agent', consumerId: id, sourceType: 'knowledge', sourceId: k1 },
    });
    const m2resp = await call(router, {
      method: 'POST',
      url: '/api/v1/registry/mounts',
      token: adminToken,
      body: {
        consumerType: 'session',
        consumerId: 's1',
        sourceType: 'knowledge',
        sourceId: k2,
        agentId: id,
      },
    });
    expect({ m1: m1resp.status, m2: m2resp.status }).toEqual({ m1: 201, m2: 201 });

    const del = await call(router, {
      method: 'DELETE',
      url: `/api/v1/registry/agents/${id}`,
      token: adminToken,
    });
    expect(del.status).toBe(200);
    // agent 挂载 → setAgentVisibility unmount；session 挂载 → clearSessionVisibility（锚=agentRef）
    expect(knowledgeCalls.some((c) => c.startsWith('setAgentVisibility') && c.includes('unmount'))).toBe(true);
    expect(knowledgeCalls.some((c) => c.startsWith('clearSessionVisibility') && c.includes('"s1"'))).toBe(true);
    // 级联删记录
    expect(registry.listMounts({ tenantId })).toEqual([]);
  });
});
