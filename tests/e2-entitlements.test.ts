/**
 * E2 权益（arch/enterprise-platform.md §6 E2）。
 *
 * 判据：集收敛不变式（账号集 ⊆ 租户集 ⊆ 目录，越级写入即拒）/ 两账号不同集互不可用
 * （`model_not_entitled`）/ 租户 admin 不能越平台目录；run 准入 checker 执法码族与
 * 显式边界（config agents 豁免 / 无主体 / 无 ref）。端到端派发锚在
 * tests/tenancy-drill-e2e.test.ts 站6（评审 M4：接线断要打红）。
 */
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

type Svc = Awaited<
  ReturnType<
    typeof import('../packages/engine/src/harness/governance/registry/service.js').RegistryService.create
  >
>;
type ServiceModule = typeof import('../packages/engine/src/harness/governance/registry/service.js');
type AdmissionModule = typeof import('../packages/engine/src/harness/governance/registry/run-admission.js');
type AuditRecord = import('../packages/engine/src/harness/governance/registry/service.js').RegistryAuditRecord;

let home: string;
let mod: ServiceModule;
let adm: AdmissionModule;

beforeEach(async () => {
  home = mkdtempSync(join(tmpdir(), 'e2-ent-'));
  mod = await import('../packages/engine/src/harness/governance/registry/service.js');
  adm = await import('../packages/engine/src/harness/governance/registry/run-admission.js');
});

afterEach(() => {
  rmSync(home, { recursive: true, force: true });
});

async function makeService(auditSink?: (r: AuditRecord) => void): Promise<Svc> {
  return mod.RegistryService.create({
    dbPath: join(home, `registry-${Math.random()}.db`),
    ...(auditSink ? { auditSink } : {}),
  });
}

describe('E2 集收敛不变式（账号集 ⊆ 租户集 ⊆ 目录）', () => {
  it('租户集 ⊆ 目录：目录外 offering 越级写入即拒', async () => {
    const reg = await makeService();
    try {
      const { tenant } = reg.registerUser({ name: 'alice' });
      expect(() =>
        reg.setTenantEntitlement({
          tenantId: tenant.tenantId,
          offeringId: 'ghost-offering',
          enabled: true,
        }),
      ).toThrow(/registry_invalid_entitlement/);
    } finally {
      reg.close();
    }
  });

  it('账号集 ⊆ 租户集：越级启用即拒；收窄（禁用）方向总是允许', async () => {
    const reg = await makeService();
    try {
      const { tenant, user } = reg.registerUser({ name: 'alice' });
      const offering = reg.createModelOffering({
        displayName: 'M',
        providerRef: 'p1',
        modelId: 'm1',
      });
      // 租户集未勾 → 账号集显式启用越级即拒
      expect(() =>
        reg.setUserEntitlement({
          userId: user.userId,
          offeringId: offering.offeringId,
          enabled: true,
        }),
      ).toThrow(/registry_invalid_entitlement/);
      // 收窄方向（禁用）允许
      expect(() =>
        reg.setUserEntitlement({
          userId: user.userId,
          offeringId: offering.offeringId,
          enabled: false,
        }),
      ).not.toThrow();
      // 租户集勾选后可显式启用
      reg.setTenantEntitlement({
        tenantId: tenant.tenantId,
        offeringId: offering.offeringId,
        enabled: true,
      });
      const ent = reg.setUserEntitlement({
        userId: user.userId,
        offeringId: offering.offeringId,
        enabled: true,
      });
      expect(ent.enabled).toBe(true);
      expect(ent.tenantId).toBe(tenant.tenantId);
    } finally {
      reg.close();
    }
  });

  it('账号集撤销回「继承租户集」态（行删除）', async () => {
    const reg = await makeService();
    try {
      const { tenant, user } = reg.registerUser({ name: 'alice' });
      const offering = reg.createModelOffering({
        displayName: 'M',
        providerRef: 'p1',
        modelId: 'm1',
      });
      reg.setTenantEntitlement({
        tenantId: tenant.tenantId,
        offeringId: offering.offeringId,
        enabled: true,
      });
      reg.setUserEntitlement({ userId: user.userId, offeringId: offering.offeringId, enabled: false });
      expect(reg.listUserEntitlements(user.userId)).toHaveLength(1);
      reg.revokeUserEntitlement({ userId: user.userId, offeringId: offering.offeringId });
      expect(reg.listUserEntitlements(user.userId)).toHaveLength(0);
    } finally {
      reg.close();
    }
  });

  it('m1 级联：租户不勾/撤销 = 账号集同事务重置（重新勾选不静默复活旧 allow）', async () => {
    const reg = await makeService();
    try {
      const { tenant, user } = reg.registerUser({ name: 'alice' });
      const offering = reg.createModelOffering({
        displayName: 'M',
        providerRef: 'p1',
        modelId: 'm1',
      });
      reg.setTenantEntitlement({
        tenantId: tenant.tenantId,
        offeringId: offering.offeringId,
        enabled: true,
      });
      reg.setUserEntitlement({ userId: user.userId, offeringId: offering.offeringId, enabled: true });
      // 租户停用：账号集 allow 行随集收敛重置（不变式恒成立）
      reg.setTenantEntitlement({
        tenantId: tenant.tenantId,
        offeringId: offering.offeringId,
        enabled: false,
      });
      expect(reg.listUserEntitlements(user.userId)).toHaveLength(0);
      // 重新勾选不复活旧 allow
      reg.setTenantEntitlement({
        tenantId: tenant.tenantId,
        offeringId: offering.offeringId,
        enabled: true,
      });
      expect(reg.listUserEntitlements(user.userId)).toHaveLength(0);
      // revoke 同款级联
      reg.setUserEntitlement({ userId: user.userId, offeringId: offering.offeringId, enabled: true });
      reg.revokeTenantEntitlement({
        tenantId: tenant.tenantId,
        offeringId: offering.offeringId,
      });
      expect(reg.listUserEntitlements(user.userId)).toHaveLength(0);
    } finally {
      reg.close();
    }
  });
});

describe('E2 两账号不同集互不可用（判据：model_not_entitled）', () => {
  it('同租户两账号：A 收窄禁用则 A 拒（user_set）B 通', async () => {
    const reg = await makeService();
    try {
      const { tenant, user: alice } = reg.registerUser({ name: 'alice' });
      const bob = await reg.createUserInTenant({ tenantId: tenant.tenantId, name: 'bob' });
      const offering = reg.createModelOffering({
        displayName: 'M',
        providerRef: 'p1',
        modelId: 'm1',
      });
      reg.setTenantEntitlement({
        tenantId: tenant.tenantId,
        offeringId: offering.offeringId,
        enabled: true,
      });
      reg.setUserEntitlement({
        userId: alice.userId,
        offeringId: offering.offeringId,
        enabled: false,
      });

      const aliceVerdict = reg.resolveSubjectEntitlement(
        { tenantId: tenant.tenantId, userId: alice.userId },
        { provider: 'p1', model: 'm1' },
      );
      expect(aliceVerdict).toMatchObject({ status: 'not_entitled', reason: 'user_set' });
      expect(
        reg.resolveSubjectEntitlement(
          { tenantId: tenant.tenantId, userId: bob.userId },
          { provider: 'p1', model: 'm1' },
        ).status,
      ).toBe('resolved');

      // run 准入执法（判据原文：两账号不同集互不可用）——主体是可信 userId（评审 M2：
      // 不取 senderId；派发面入口填充 Trigger.userId）
      const check = adm.createRunAdmissionChecker(reg);
      const runInput = {
        registryManaged: true,
        tenantId: tenant.tenantId as string,
        userId: alice.userId as string,
        ref: { provider: 'p1', model: 'm1' },
      };
      expect(() => check(runInput)).toThrow(/model_not_entitled/);
      expect(() => check({ ...runInput, userId: bob.userId as string })).not.toThrow();
    } finally {
      reg.close();
    }
  });

  it('两租户集不同：未勾租户的账号 run 拒（tenant_set）', async () => {
    const reg = await makeService();
    try {
      const { tenant: t1, user: alice } = reg.registerUser({ name: 'alice' });
      const { tenant: t2, user: carol } = reg.registerUser({ name: 'carol' });
      const offering = reg.createModelOffering({
        displayName: 'M',
        providerRef: 'p1',
        modelId: 'm1',
      });
      reg.setTenantEntitlement({ tenantId: t1.tenantId, offeringId: offering.offeringId, enabled: true });

      const verdict = reg.resolveSubjectEntitlement(
        { tenantId: t2.tenantId, userId: carol.userId },
        { provider: 'p1', model: 'm1' },
      );
      expect(verdict).toMatchObject({ status: 'not_entitled', reason: 'tenant_set' });

      const check = adm.createRunAdmissionChecker(reg);
      expect(() =>
        check({
          registryManaged: true,
          tenantId: t2.tenantId as string,
          userId: carol.userId as string,
          ref: { provider: 'p1', model: 'm1' },
        }),
      ).toThrow(/model_not_entitled/);
      expect(() =>
        check({
          registryManaged: true,
          tenantId: t1.tenantId as string,
          userId: alice.userId as string,
          ref: { provider: 'p1', model: 'm1' },
        }),
      ).not.toThrow();
    } finally {
      reg.close();
    }
  });
});

describe('E2 run 准入 checker 执法码族与显式边界', () => {
  it('offering_disabled / model_not_found 映射（文案脱敏：无供给坐标）', async () => {
    const reg = await makeService();
    try {
      const { tenant, user } = reg.registerUser({ name: 'alice' });
      const offering = reg.createModelOffering({
        displayName: 'M',
        providerRef: 'p1',
        modelId: 'm1',
      });
      reg.setTenantEntitlement({ tenantId: tenant.tenantId, offeringId: offering.offeringId, enabled: true });
      reg.updateModelOffering({ offeringId: offering.offeringId, patch: { enabled: false } });
      const check = adm.createRunAdmissionChecker(reg);
      const base = {
        registryManaged: true,
        tenantId: tenant.tenantId as string,
        userId: user.userId as string,
      };
      const disabledErr = (() => {
        try {
          check({ ...base, ref: { provider: 'p1', model: 'm1' } });
          return '';
        } catch (err) {
          return String(err);
        }
      })();
      expect(disabledErr).toMatch(/offering_disabled/);
      // m8：错误文案不回显 providerRef/modelId 供给坐标（不变量 6 精神）
      expect(disabledErr).not.toContain('p1/m1');
      expect(() => check({ ...base, ref: { provider: 'p1', model: 'ghost' } })).toThrow(
        /model_not_found/,
      );
    } finally {
      reg.close();
    }
  });

  it('显式边界：legacy（目录空）/ 无 ref / 无租户主体 = 不执法', async () => {
    const reg = await makeService();
    try {
      const check = adm.createRunAdmissionChecker(reg);
      const base = { registryManaged: true, userId: 'u', ref: { provider: 'p', model: 'm' } };
      // 目录空 = fork 5a legacy 直通
      expect(() => check({ ...base, tenantId: 't' })).not.toThrow();
      reg.createModelOffering({ displayName: 'M', providerRef: 'p1', modelId: 'm1' });
      // 无 ref（definition 无 model 引用 / resolver 缺席）= 不执法
      expect(() => check({ registryManaged: true, tenantId: 't', userId: 'u' })).not.toThrow();
      // 无租户主体（未接身份层的创建路径）= 不执法
      expect(() => check({ registryManaged: true, userId: 'u', ref: { provider: 'p1', model: 'm1' } })).not.toThrow();
    } finally {
      reg.close();
    }
  });

  it('M3 豁免：config agents（registryManaged=false）不入权益执法', async () => {
    const reg = await makeService();
    try {
      const { tenant } = reg.registerUser({ name: 'alice' });
      reg.createModelOffering({ displayName: 'M', providerRef: 'p1', modelId: 'm1' });
      const check = adm.createRunAdmissionChecker(reg);
      // 目录已配置但未勾租户集——config agent 直接放行（平台自己的钥匙自己管）
      expect(() =>
        check({
          registryManaged: false,
          tenantId: tenant.tenantId as string,
          userId: 'anyone',
          ref: { provider: 'p1', model: 'm1' },
        }),
      ).not.toThrow();
    } finally {
      reg.close();
    }
  });

  it('无账号主体（渠道盲区/fork 7）只判租户集：勾了即放行', async () => {
    const reg = await makeService();
    try {
      const { tenant, user } = reg.registerUser({ name: 'alice' });
      const offering = reg.createModelOffering({
        displayName: 'M',
        providerRef: 'p1',
        modelId: 'm1',
      });
      reg.setTenantEntitlement({ tenantId: tenant.tenantId, offeringId: offering.offeringId, enabled: true });
      // 即便账号层有收窄禁用，无账号主体的 run 不适用账号集（显式盲区，非捷径）
      reg.setUserEntitlement({ userId: user.userId, offeringId: offering.offeringId, enabled: false });
      const check = adm.createRunAdmissionChecker(reg);
      expect(() =>
        check({
          registryManaged: true,
          tenantId: tenant.tenantId as string,
          userId: null,
          ref: { provider: 'p1', model: 'm1' },
        }),
      ).not.toThrow();
    } finally {
      reg.close();
    }
  });
});

describe('E2 权益 CRUD 与审计锚（词表 20：entitlement_set/removed）', () => {
  it('set→list→revoke 往返 + 审计动作与 targetType', async () => {
    const records: AuditRecord[] = [];
    const reg = await makeService((r) => records.push(r));
    try {
      const { tenant, user } = reg.registerUser({ name: 'alice' });
      const offering = reg.createModelOffering({
        displayName: 'M',
        providerRef: 'p1',
        modelId: 'm1',
      });
      reg.setTenantEntitlement({
        tenantId: tenant.tenantId,
        offeringId: offering.offeringId,
        enabled: true,
      });
      reg.setUserEntitlement({ userId: user.userId, offeringId: offering.offeringId, enabled: false });
      expect(reg.listTenantEntitlements(tenant.tenantId)).toHaveLength(1);
      expect(reg.listUserEntitlements(user.userId)).toHaveLength(1);
      reg.revokeUserEntitlement({ userId: user.userId, offeringId: offering.offeringId });
      reg.revokeTenantEntitlement({ tenantId: tenant.tenantId, offeringId: offering.offeringId });
      expect(reg.listTenantEntitlements(tenant.tenantId)).toHaveLength(0);

      const actions = records.map((r) => r.action);
      expect(actions).toContain('entitlement_set');
      expect(actions).toContain('entitlement_removed');
      const setRec = records.find((r) => r.action === 'entitlement_set' && r.targetType === 'tenant_entitlement');
      expect(setRec?.tenantId).toBe(tenant.tenantId);
      expect(records.some((r) => r.targetType === 'user_entitlement')).toBe(true);
    } finally {
      reg.close();
    }
  });

  it('revoke 不存在的行 fail-loud（registry_invalid_entitlement）', async () => {
    const reg = await makeService();
    try {
      const { tenant } = reg.registerUser({ name: 'alice' });
      expect(() =>
        reg.revokeTenantEntitlement({ tenantId: tenant.tenantId, offeringId: 'ghost' }),
      ).toThrow(/registry_invalid_entitlement/);
    } finally {
      reg.close();
    }
  });
});
