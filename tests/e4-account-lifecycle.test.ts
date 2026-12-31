/**
 * E4 账号生命周期（arch/enterprise-platform.md §6-E4 + §5）。
 *
 * 判据锚：disabled 账号三闸全拒（① 登录拒 / ② auth_tokens 全撤 / ③ 新 run 准入拒）；
 * enable 恢复；`resetUserPassword` 撤全部会话 token（收口 OP-TEN-3）；`users.status`
 * 缺省 active；offeringType=feature 扩展位只留 schema 不实现；最后活跃 admin 不可停。
 *
 * 三闸主体用 member（bob）——registerUser 首用户是唯一 admin，直接停会撞最后 admin 守护
 * （那条另测）。停用动作由同租户 admin（alice）发起。
 */
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';

type ServiceModule = typeof import('../packages/engine/src/harness/governance/registry/service.js');
type AdmissionModule = typeof import('../packages/engine/src/harness/governance/registry/run-admission.js');
type Svc = Awaited<ReturnType<ServiceModule['RegistryService']['create']>>;

let home: string;
let svcMod: ServiceModule;
let admMod: AdmissionModule;

beforeEach(async () => {
  home = mkdtempSync(join(tmpdir(), 'e4-lifecycle-'));
  svcMod = await import('../packages/engine/src/harness/governance/registry/service.js');
  admMod = await import('../packages/engine/src/harness/governance/registry/run-admission.js');
});

afterEach(() => {
  rmSync(home, { recursive: true, force: true });
});

async function makeService(): Promise<Svc> {
  return svcMod.RegistryService.create({ dbPath: join(home, `registry-${Math.random()}.db`) });
}

describe('E4 disabled 三闸', () => {
  it('闸① 登录拒：disabled 账号 authenticate 返回 null（与口令错同形状）', async () => {
    const reg = await makeService();
    try {
      const { tenant, user: alice } = reg.registerUser({ name: 'alice' });
      const bob = await reg.createUserInTenant({
        tenantId: tenant.tenantId,
        name: 'bob',
        password: 'correct horse battery',
      });
      expect(await reg.authenticate({ name: 'bob', password: 'correct horse battery' })).not.toBeNull();
      reg.setUserStatus({ userId: bob.userId, status: 'disabled', viewerUserId: alice.userId });
      expect(await reg.authenticate({ name: 'bob', password: 'correct horse battery' })).toBeNull();
    } finally {
      reg.close();
    }
  });

  it('闸② auth_tokens 全撤：disabled 后存量 token 真删除（re-enable 后仍失效，非 status 掩盖）', async () => {
    const reg = await makeService();
    try {
      const { tenant, user: alice } = reg.registerUser({ name: 'alice' });
      const bob = await reg.createUserInTenant({ tenantId: tenant.tenantId, name: 'bob' });
      const t1 = reg.issueToken(bob.userId) as string;
      const t2 = reg.issueToken(bob.userId) as string;
      expect(reg.resolveToken(t1)).not.toBeNull();
      expect(reg.resolveToken(t2)).not.toBeNull();
      reg.setUserStatus({ userId: bob.userId, status: 'disabled', viewerUserId: alice.userId });
      // 关键（去掩盖）：re-enable 后旧 token 仍失效 = 行已被闸② DELETE（而非 resolveToken 的
      // status 守卫临时掩盖）。若闸② 的 DELETE 失效，re-enable 后 resolveToken 会复活 → 本断言变红。
      reg.setUserStatus({ userId: bob.userId, status: 'active', viewerUserId: alice.userId });
      expect(reg.resolveToken(t1)).toBeNull();
      expect(reg.resolveToken(t2)).toBeNull();
    } finally {
      reg.close();
    }
  });

  it('MAJOR-1 回归：停用一位 admin 后，降级/移除最后活跃 admin 仍拒（活跃口径，disabled 不计名额）', async () => {
    const reg = await makeService();
    try {
      reg.registerUser({ name: 'alice' }); // T1 平台 admin（另一租户，不干扰 T2）
      const { tenant: t2, user: bob } = reg.registerUser({ name: 'bob' }); // T2 admin（非平台）
      const carol = await reg.createUserInTenant({ tenantId: t2.tenantId, name: 'carol', role: 'admin' });
      // bob 停用 carol：T2 活跃 admin 2→1（只剩 bob）
      reg.setUserStatus({ userId: carol.userId, status: 'disabled', viewerUserId: bob.userId });
      // 旧护栏 bug（MAJOR-1）：countAdminsInTenant 含 disabled carol=2 → 放行降级 → 活跃 admin 归零锁死。
      // 修复后按活跃计数=1（bob）：降级/移除自己均拒。
      expect(() => reg.setUserRole({ userId: bob.userId, role: 'member', viewerUserId: bob.userId })).toThrow(
        /registry_last_admin/,
      );
      expect(() => reg.removeUser({ userId: bob.userId, viewerUserId: bob.userId })).toThrow(/registry_last_admin/);
    } finally {
      reg.close();
    }
  });

  it('闸③ 新 run 准入拒：disabled 主体 throw user_disabled', async () => {
    const reg = await makeService();
    try {
      const { tenant, user: alice } = reg.registerUser({ name: 'alice' });
      const bob = await reg.createUserInTenant({ tenantId: tenant.tenantId, name: 'bob' });
      const check = admMod.createRunAdmissionChecker(reg);
      const runInput = {
        registryManaged: true,
        tenantId: tenant.tenantId as string,
        userId: bob.userId as string,
      };
      expect(() => check(runInput)).not.toThrow();
      reg.setUserStatus({ userId: bob.userId, status: 'disabled', viewerUserId: alice.userId });
      expect(() => check(runInput)).toThrow(/user_disabled/);
    } finally {
      reg.close();
    }
  });

  it('enable 恢复：重新启用后登录与新 run 准入恢复', async () => {
    const reg = await makeService();
    try {
      const { tenant, user: alice } = reg.registerUser({ name: 'alice' });
      const bob = await reg.createUserInTenant({
        tenantId: tenant.tenantId,
        name: 'bob',
        password: 'correct horse battery',
      });
      const check = admMod.createRunAdmissionChecker(reg);
      const runInput = {
        registryManaged: true,
        tenantId: tenant.tenantId as string,
        userId: bob.userId as string,
      };
      reg.setUserStatus({ userId: bob.userId, status: 'disabled', viewerUserId: alice.userId });
      expect(await reg.authenticate({ name: 'bob', password: 'correct horse battery' })).toBeNull();
      expect(() => check(runInput)).toThrow(/user_disabled/);
      reg.setUserStatus({ userId: bob.userId, status: 'active', viewerUserId: alice.userId });
      expect(await reg.authenticate({ name: 'bob', password: 'correct horse battery' })).not.toBeNull();
      expect(() => check(runInput)).not.toThrow();
    } finally {
      reg.close();
    }
  });

  it('无账号主体（userId=null）不判 disabled（登记边界 §9）', async () => {
    const reg = await makeService();
    try {
      const { tenant } = reg.registerUser({ name: 'alice' });
      const check = admMod.createRunAdmissionChecker(reg);
      expect(() =>
        check({ registryManaged: true, tenantId: tenant.tenantId as string, userId: null }),
      ).not.toThrow();
    } finally {
      reg.close();
    }
  });
});

describe('E4 resetUserPassword 撤全部会话 token（收口 OP-TEN-3）', () => {
  it('重置密码后目标全部 token 失效', async () => {
    const reg = await makeService();
    try {
      const { tenant, user: alice } = reg.registerUser({ name: 'alice' });
      const bob = await reg.createUserInTenant({ tenantId: tenant.tenantId, name: 'bob' });
      const t1 = reg.issueToken(bob.userId) as string;
      const t2 = reg.issueToken(bob.userId) as string;
      await reg.resetUserPassword({
        userId: bob.userId,
        password: 'a new stronger password',
        viewerUserId: alice.userId,
      });
      expect(reg.resolveToken(t1)).toBeNull();
      expect(reg.resolveToken(t2)).toBeNull();
    } finally {
      reg.close();
    }
  });
});

describe('E4 users.status schema + 守护', () => {
  it('新用户缺省 status=active', async () => {
    const reg = await makeService();
    try {
      const { user } = reg.registerUser({ name: 'alice' });
      expect(user.status).toBe('active');
      expect(reg.getUser(user.userId)?.status).toBe('active');
    } finally {
      reg.close();
    }
  });

  it('最后活跃 admin 不可停用（防管理面锁死）', async () => {
    const reg = await makeService();
    try {
      const { user: alice } = reg.registerUser({ name: 'alice' });
      expect(() =>
        reg.setUserStatus({ userId: alice.userId, status: 'disabled', viewerUserId: alice.userId }),
      ).toThrow(/registry_last_admin/);
    } finally {
      reg.close();
    }
  });

  it('平台 admin 只能由平台 admin 管（停用同口径）', async () => {
    const reg = await makeService();
    try {
      const { user: alice } = reg.registerUser({ name: 'alice' }); // 平台 admin
      const bob = await reg.createUserInTenant({
        tenantId: alice.tenantId,
        name: 'bob',
        role: 'admin',
      }); // 租户 admin（非平台）
      expect(() =>
        reg.setUserStatus({ userId: alice.userId, status: 'disabled', viewerUserId: bob.userId }),
      ).toThrow(/registry_forbidden/);
    } finally {
      reg.close();
    }
  });
});

describe('E4 offeringType=feature 扩展位（schema only，不实现）', () => {
  it('目录条目缺省 offeringType=model（feature 留位不实现）', async () => {
    const reg = await makeService();
    try {
      const offering = reg.createModelOffering({ displayName: 'M', providerRef: 'p1', modelId: 'm1' });
      expect(offering.offeringType).toBe('model');
    } finally {
      reg.close();
    }
  });
});

describe('E4 schema 迁移（NIT-3：存量旧库补列）', () => {
  it('users 无 status / model_offerings 无 offering_type 的旧库：迁移补列，存量行 status 缺省 active', async () => {
    const dbPath = join(home, 'migrate.db');
    // 手造 E4 之前 schema：users 无 status，model_offerings 无 offering_type
    const raw = new DatabaseSync(dbPath);
    raw.exec(`
      CREATE TABLE users (
        user_id TEXT PRIMARY KEY, tenant_id TEXT NOT NULL, name TEXT NOT NULL UNIQUE,
        is_platform_admin INTEGER NOT NULL DEFAULT 0, role TEXT NOT NULL DEFAULT 'member',
        created_at INTEGER NOT NULL
      );
      CREATE TABLE model_offerings (
        offering_id TEXT PRIMARY KEY, display_name TEXT NOT NULL, provider_ref TEXT NOT NULL,
        model_id TEXT NOT NULL, context_window INTEGER, reasoning INTEGER,
        enabled INTEGER NOT NULL DEFAULT 1, created_at INTEGER NOT NULL, updated_at INTEGER NOT NULL,
        UNIQUE (provider_ref, model_id)
      );
    `);
    raw
      .prepare(
        "INSERT INTO users (user_id, tenant_id, name, is_platform_admin, role, created_at) VALUES ('u-old','t-old','olduser',0,'member',1)",
      )
      .run();
    raw.close();
    // 打开 RegistryService → 迁移补列（users.status / model_offerings.offering_type）
    const reg = await svcMod.RegistryService.create({ dbPath });
    try {
      const u = reg.getUserByName('olduser');
      expect(u).not.toBeNull();
      expect(u!.status).toBe('active'); // 存量行缺省 active（无需回填）
    } finally {
      reg.close();
    }
  });
});
