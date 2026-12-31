/**
 * E1 模型目录（arch/enterprise-platform.md §6 E1）。
 *
 * 四项判据：解析单源 / legacy 直通（fork 5a）/ 租户只见 offeringId（不变量 6）/
 * 词表审计锚；另含定义写入软校验与 UNIQUE 冲突语义。
 */
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import type { ModelRefResolver } from '../packages/engine/src/harness/governance/registry/service.js';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

type Svc = Awaited<
  ReturnType<
    typeof import('../packages/engine/src/harness/governance/registry/service.js').RegistryService.create
  >
>;
type ServiceModule = typeof import('../packages/engine/src/harness/governance/registry/service.js');

let home: string;
let mod: ServiceModule;

beforeEach(async () => {
  home = mkdtempSync(join(tmpdir(), 'e1-catalog-'));
  mod = await import('../packages/engine/src/harness/governance/registry/service.js');
});

afterEach(() => {
  rmSync(home, { recursive: true, force: true });
});

async function makeService(
  options?: Parameters<ServiceModule['RegistryService']['create']>[0],
): Promise<Svc> {
  return mod.RegistryService.create({ dbPath: join(home, `registry-${Math.random()}.db`), ...options });
}

describe('E1 resolveModelEntitlement 解析单源', () => {
  it('resolved / disabled / not_found 三态判定', async () => {
    const reg = await makeService();
    try {
      const offering = reg.createModelOffering({
        displayName: 'GPT-Test',
        providerRef: 'p1',
        modelId: 'm1',
      });
      expect(reg.resolveModelEntitlement({ provider: 'p1', model: 'm1' })).toEqual({
        status: 'resolved',
        offering,
      });
      expect(reg.resolveModelEntitlement({ provider: 'p1', model: 'm2' })).toEqual({
        status: 'not_found',
      });
      reg.updateModelOffering({ offeringId: offering.offeringId, patch: { enabled: false } });
      const disabled = reg.resolveModelEntitlement({ provider: 'p1', model: 'm1' });
      expect(disabled.status).toBe('disabled');
    } finally {
      reg.close();
    }
  });

  it('fork 5a：目录未配置 = legacy 直通；表非空（含全 disabled）= 已配置', async () => {
    const reg = await makeService();
    try {
      expect(reg.resolveModelEntitlement({ provider: 'whatever', model: 'x' })).toEqual({
        status: 'legacy',
      });
      const offering = reg.createModelOffering({
        displayName: '停用条目',
        providerRef: 'p1',
        modelId: 'm1',
        enabled: false,
      });
      // 显式停用 ≠ 未配置：目录已启用，引用必须命中 enabled 条目
      expect(reg.resolveModelEntitlement({ provider: 'p1', model: 'm1' }).status).toBe('disabled');
      expect(reg.resolveModelEntitlement({ provider: 'p2', model: 'm2' })).toEqual({
        status: 'not_found',
      });
      expect(offering.enabled).toBe(false);
    } finally {
      reg.close();
    }
  });

  it('UNIQUE (providerRef, modelId)：重复条目 fail-loud，换接线冲突同拒', async () => {
    const reg = await makeService();
    try {
      reg.createModelOffering({ displayName: 'a', providerRef: 'p1', modelId: 'm1' });
      expect(() =>
        reg.createModelOffering({ displayName: 'b', providerRef: 'p1', modelId: 'm1' }),
      ).toThrow(/registry_offering_exists/);
      const other = reg.createModelOffering({ displayName: 'c', providerRef: 'p2', modelId: 'm2' });
      expect(() =>
        reg.updateModelOffering({
          offeringId: other.offeringId,
          patch: { providerRef: 'p1', modelId: 'm1' },
        }),
      ).toThrow(/registry_offering_exists/);
    } finally {
      reg.close();
    }
  });
});

describe('E1 不变量 6：租户只见 offeringId', () => {
  it('toTenantOfferingView 剥除 providerRef/modelId（供给接线不出租户序列化）', async () => {
    const reg = await makeService();
    try {
      const offering = reg.createModelOffering({
        displayName: 'GPT-Test',
        providerRef: 'secret-provider',
        modelId: 'secret-model',
        contextWindow: 200000,
        reasoning: true,
      });
      const view = mod.toTenantOfferingView(offering);
      expect(Object.keys(view).sort()).toEqual(
        ['contextWindow', 'displayName', 'enabled', 'offeringId', 'reasoning'].sort(),
      );
      expect(JSON.stringify(view)).not.toContain('secret-provider');
      expect(JSON.stringify(view)).not.toContain('secret-model');
    } finally {
      reg.close();
    }
  });
});

describe('E1 词表审计锚', () => {
  it('offering_created / offering_updated 走 sink，归属 platform 哨兵域', async () => {
    const records: unknown[] = [];
    const reg = await makeService({ auditSink: (r) => records.push(r) });
    try {
      const offering = reg.createModelOffering({
        displayName: 'GPT-Test',
        providerRef: 'p1',
        modelId: 'm1',
        actorUserId: 'admin-1' as never,
      });
      reg.updateModelOffering({
        offeringId: offering.offeringId,
        patch: { enabled: false },
        actorUserId: 'admin-1' as never,
      });
      expect(records).toHaveLength(2);
      const [created, updated] = records as Array<{
        action: string;
        actorUserId: string | null;
        tenantId: string;
        targetType: string;
        targetId: string;
        detail?: Record<string, unknown>;
      }>;
      expect(created.action).toBe('offering_created');
      expect(created.targetType).toBe('model_offering');
      expect(created.tenantId).toBe('platform');
      expect(created.actorUserId).toBe('admin-1');
      expect(created.detail).toMatchObject({ providerRef: 'p1', modelId: 'm1' });
      expect(updated.action).toBe('offering_updated');
      expect(updated.targetId).toBe(offering.offeringId);
      expect(updated.detail?.after).toMatchObject({ enabled: false });
    } finally {
      reg.close();
    }
  });

  it('sink 抛错显式降级不回滚管理动作（M3 同款语义）', async () => {
    const reg = await makeService({
      auditSink: () => {
        throw new Error('ledger down');
      },
    });
    try {
      const offering = reg.createModelOffering({
        displayName: 'a',
        providerRef: 'p1',
        modelId: 'm1',
      });
      // 动作已生效（不回滚）
      expect(reg.getModelOffering(offering.offeringId)).not.toBeNull();
    } finally {
      reg.close();
    }
  });
});

describe('E1 定义写入软校验（modelRefResolver 注入）', () => {
  // 玩具 resolver（仅服务层语义测试用）：真实解析链单测见「createModelRefResolver 共享工厂」组
  const resolver: ModelRefResolver = (definitionJson) => {
    const parsed = JSON.parse(definitionJson) as { model?: unknown };
    if (typeof parsed.model === 'string') {
      const [provider, model] = parsed.model.split('/');
      return provider && model ? [{ provider, model }] : [];
    }
    return [];
  };

  it('目录配置后：坏引用写入即拒（create + update），好引用放行', async () => {
    const reg = await makeService({ modelRefResolver: resolver });
    try {
      reg.createModelOffering({ displayName: 'ok', providerRef: 'p1', modelId: 'm1' });
      const { tenant, user } = reg.registerUser({ name: 'alice' });
      const base = { tenantId: tenant.tenantId, ownerUserId: user.userId };

      expect(() =>
        reg.createAgent({ ...base, name: 'good', definition: JSON.stringify({ model: 'p1/m1' }) }),
      ).not.toThrow();
      expect(() =>
        reg.createAgent({ ...base, name: 'bad', definition: JSON.stringify({ model: 'p9/m9' }) }),
      ).toThrow(/registry_invalid_model_ref.*not in the model catalog/);

      const good = reg.createAgent({
        ...base,
        name: 'patched',
        definition: JSON.stringify({ model: 'p1/m1' }),
      });
      expect(() =>
        reg.updateAgent({
          agentId: good.agentId,
          viewerUserId: user.userId,
          patch: { definition: JSON.stringify({ model: 'p1/gone' }) },
        }),
      ).toThrow(/registry_invalid_model_ref.*not in the model catalog/);
    } finally {
      reg.close();
    }
  });

  it('disabled 条目写入即拒；无 model 引用 / 无 resolver = 不校验（legacy 边界）', async () => {
    const reg = await makeService({ modelRefResolver: resolver });
    try {
      const offering = reg.createModelOffering({
        displayName: 'off',
        providerRef: 'p1',
        modelId: 'm1',
        enabled: false,
      });
      const { tenant, user } = reg.registerUser({ name: 'bob' });
      const base = { tenantId: tenant.tenantId, ownerUserId: user.userId };

      expect(() =>
        reg.createAgent({ ...base, name: 'uses-off', definition: JSON.stringify({ model: 'p1/m1' }) }),
      ).toThrow(/registry_invalid_model_ref.*catalogued but disabled/);
      // 无 model 引用：不校验
      expect(() =>
        reg.createAgent({ ...base, name: 'no-model', definition: JSON.stringify({ name: 'x' }) }),
      ).not.toThrow();
      expect(offering.enabled).toBe(false);
    } finally {
      reg.close();
    }

    // 无 resolver（CLI 面）：目录配置了也不校验（登记边界，fork 5a）
    const bare = await makeService();
    try {
      bare.createModelOffering({ displayName: 'a', providerRef: 'p1', modelId: 'm1' });
      const { tenant, user } = bare.registerUser({ name: 'carol' });
      expect(() =>
        bare.createAgent({
          tenantId: tenant.tenantId,
          ownerUserId: user.userId,
          name: 'unchecked',
          definition: JSON.stringify({ model: 'p9/m9' }),
        }),
      ).not.toThrow();
    } finally {
      bare.close();
    }
  });

  it('目录未配置 = legacy 直通：坏引用也不拒（fork 5a）', async () => {
    const reg = await makeService({ modelRefResolver: resolver });
    try {
      const { tenant, user } = reg.registerUser({ name: 'dave' });
      expect(() =>
        reg.createAgent({
          tenantId: tenant.tenantId,
          ownerUserId: user.userId,
          name: 'legacy',
          definition: JSON.stringify({ model: 'anything/goes' }),
        }),
      ).not.toThrow();
    } finally {
      reg.close();
    }
  });
});

describe('E1 offering 供给校验（L1 models.providers 单源；E3 收尾补丁）', () => {
  const catalog = () => [
    { provider: 'openai-main', model: 'gpt-x' },
    { provider: 'anthropic-main', model: 'claude-x' },
  ];

  it('createModelOffering：命中 L1 供给放行；provider 不存在 / model 不在该 provider 下均拒', async () => {
    const reg = await makeService({ modelSupplierCatalog: catalog });
    try {
      expect(() =>
        reg.createModelOffering({ displayName: 'ok', providerRef: 'openai-main', modelId: 'gpt-x' }),
      ).not.toThrow();

      // provider 拼错
      expect(() =>
        reg.createModelOffering({ displayName: 'bad-p', providerRef: 'nope', modelId: 'gpt-x' }),
      ).toThrow(/registry_invalid_model_ref.*must match a configured model/);
      // provider 对但 model 不在该 provider 的 models[] 里（跨 provider 串用也拒）
      expect(() =>
        reg.createModelOffering({ displayName: 'bad-m', providerRef: 'openai-main', modelId: 'claude-x' }),
      ).toThrow(/registry_invalid_model_ref/);
    } finally {
      reg.close();
    }
  });

  it('updateModelOffering：换接线校验；只改 enabled/displayName 的孤儿条目仍可停用改名', async () => {
    // 可变供给清单：用于真构造「孤儿」（L1 配置之后改了）
    let entries = [
      { provider: 'openai-main', model: 'gpt-x' },
      { provider: 'anthropic-main', model: 'claude-x' },
    ];
    const reg = await makeService({ modelSupplierCatalog: () => entries });
    try {
      const o = reg.createModelOffering({
        displayName: 'ok',
        providerRef: 'openai-main',
        modelId: 'gpt-x',
      });
      // 换到坏接线 → 拒
      expect(() =>
        reg.updateModelOffering({ offeringId: o.offeringId, patch: { modelId: 'no-such-model' } }),
      ).toThrow(/registry_invalid_model_ref/);
      // 合法换接线 → 过
      expect(
        reg.updateModelOffering({ offeringId: o.offeringId, patch: { providerRef: 'anthropic-main', modelId: 'claude-x' } })
          .providerRef,
      ).toBe('anthropic-main');

      // ── 孤儿：L1 之后改了（anthropic-main/claude-x 被删）──
      entries = [{ provider: 'openai-main', model: 'gpt-x' }];
      // 只停用不触发校验（若删掉条件分支改无条件校验，此处会红）
      expect(
        reg.updateModelOffering({ offeringId: o.offeringId, patch: { enabled: false } }).enabled,
      ).toBe(false);
      // 只改名不触发校验
      expect(
        reg.updateModelOffering({ offeringId: o.offeringId, patch: { displayName: 'renamed' } }).displayName,
      ).toBe('renamed');
      // 读-改-写 PATCH 传回原 wiring 值（值未变）不触发校验（F5）
      expect(
        reg.updateModelOffering({
          offeringId: o.offeringId,
          patch: { displayName: 'renamed-2', providerRef: 'anthropic-main', modelId: 'claude-x' },
        }).displayName,
      ).toBe('renamed-2');
      // 换到中坏接线仍拒（孤儿可停可改，不可再换到不存在的供给）
      expect(() =>
        reg.updateModelOffering({ offeringId: o.offeringId, patch: { providerRef: 'nope', modelId: 'x' } }),
      ).toThrow(/registry_invalid_model_ref/);
    } finally {
      reg.close();
    }
  });

  it('未装配供给清单 = 不校验（登记边界，fork 5a 同语义）', async () => {
    const reg = await makeService();
    try {
      expect(() =>
        reg.createModelOffering({ displayName: 'a', providerRef: 'any', modelId: 'any' }),
      ).not.toThrow();
    } finally {
      reg.close();
    }
  });

  it('createModelSupplierCatalog 共享工厂：flattenModels 单源摊平 provider/models；无 models 配置 → null', async () => {
    const { createModelSupplierCatalog } = await import('../packages/engine/src/config.js');
    const models = {
      providers: {
        'openai-main': { baseUrl: 'http://y', api: 'openai-completions', models: [{ id: 'gpt-x' }, { id: 'gpt-y' }] },
      },
    };
    expect(createModelSupplierCatalog(() => ({ models: models as never }))()).toEqual([
      { provider: 'openai-main', model: 'gpt-x' },
      { provider: 'openai-main', model: 'gpt-y' },
    ]);
    expect(createModelSupplierCatalog(() => ({}))()).toBeNull();
    // F6：坏形状（手改坏配置）降级为 null 而非 TypeError 升级 500
    expect(createModelSupplierCatalog(() => ({ models: {} as never }))()).toBeNull();
    expect(
      createModelSupplierCatalog(() => ({
        models: { providers: { p: {} } } as never,
      }))(),
    ).toBeNull();
  });
});

describe('E1 createModelRefResolver 共享工厂（评审 MAJOR-2 回归锚）', () => {
  it('level 档位名经 levelMap 解析；复合 id 精确匹配优先（provider 含 / 不误杀）', async () => {
    const { createModelRefResolver } = await import('../packages/engine/src/config.js');
    const models = {
      providers: {
        'a/b': { baseUrl: 'http://x', api: 'openai-completions', models: [{ id: 'c' }] },
        'openai-main': { baseUrl: 'http://y', api: 'openai-completions', models: [{ id: 'gpt-x' }] },
      },
      level: { standard: { primary: 'openai-main/gpt-x' } },
    };
    const factory = createModelRefResolver(() => ({ models: models as never }));
    // level 档位名（wizard 主路径）：经 levelMap 解析到真实 (provider, model)
    expect(factory(JSON.stringify({ model: 'standard' }))).toEqual([
      { provider: 'openai-main', model: 'gpt-x' },
    ]);
    // 复合 id 精确匹配优先：provider 键含 / 时不被首斜杠切分误杀（MAJOR-2 误杀回归）
    expect(factory(JSON.stringify({ model: 'a/b/c' }))).toEqual([{ provider: 'a/b', model: 'c' }]);
  });

  it('对象形态 fallbackModels 展开逐个校验；坏引用异常穿透；无引用/非 JSON → null', async () => {
    const { createModelRefResolver } = await import('../packages/engine/src/config.js');
    const models = {
      providers: {
        'openai-main': { baseUrl: 'http://y', api: 'openai-completions', models: [{ id: 'gpt-x' }] },
      },
    };
    const factory = createModelRefResolver(() => ({ models: models as never }));
    // fallbackModels（评审 MAJOR-2 漏检回归）：主引用 + 回退逐个解析
    expect(
      factory(
        JSON.stringify({
          model: { provider: 'p', model: 'm', fallbackModels: ['openai-main/gpt-x'] },
        }),
      ),
    ).toEqual([
      { provider: 'p', model: 'm' },
      { provider: 'openai-main', model: 'gpt-x' },
    ]);
    // 坏引用（无斜杠且不在配置）：resolveModelConfig fail-loud 穿透
    expect(() => factory(JSON.stringify({ model: 'nope' }))).toThrow(/Cannot resolve model/);
    // 无引用 / 非 JSON：不校验
    expect(factory(JSON.stringify({ name: 'x' }))).toBeNull();
    expect(factory('not json')).toBeNull();
    // 无模型配置上下文：不校验
    expect(createModelRefResolver(() => ({}))(JSON.stringify({ model: 'a/b' }))).toBeNull();
  });
});
