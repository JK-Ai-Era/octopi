/**
 * gateway attach-before-start 接线回归（E3 收尾补丁）。
 *
 * daemon 在 `gateway.start()` **之前**调用 `attachRegistryModelRefResolver` /
 * `attachRegistryModelSupplierCatalog`——那会儿 `this.registry` 尚未创建（start() 里才
 * 建）。此前 `this.registry?.attachModelRefResolver(resolver)` 是空操作，resolver 在
 * 生产链路静默丢失。本文件锚定「start() 前 attach → start() 后真生效」。
 */
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { mkdtempSync } from 'node:fs';
import { rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Gateway } from '@octopi-agent/gateway/gateway/gateway.js';
import { InMemorySessionStore } from '@octopi-agent/engine/integration/storage/memory.js';

const tempDirs: string[] = [];
let prevHome: string | undefined;

beforeEach(() => {
  prevHome = process.env.OCTOPI_HOME;
});

afterEach(async () => {
  if (prevHome === undefined) delete process.env.OCTOPI_HOME;
  else process.env.OCTOPI_HOME = prevHome;
  prevHome = undefined;
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop()!;
    await rm(dir, { recursive: true, force: true }).catch(() => undefined);
  }
});

async function makeGateway(): Promise<Gateway> {
  const dir = mkdtempSync(join(tmpdir(), 'registry-attach-'));
  tempDirs.push(dir);
  process.env.OCTOPI_HOME = dir;
  return new Gateway(
    { agents: [], knowledge: { service: { manageLocal: false } } },
    new InMemorySessionStore(),
  );
}

describe('gateway attach-before-start 接线', () => {
  it('start() 前 attach 的 modelSupplierCatalog：start() 后 offering 校验真生效（坏接线拒）', async () => {
    const gateway = await makeGateway();
    // daemon 同款顺序：先 attach，再 start
    gateway.attachRegistryModelSupplierCatalog(() => [{ provider: 'p1', model: 'm1' }]);
    await gateway.start();
    try {
      const registry = gateway.getRegistry()!;
      expect(() =>
        registry.createModelOffering({ displayName: 'bad', providerRef: 'nope', modelId: 'm9' }),
      ).toThrow(/registry_invalid_model_ref/);
      expect(() =>
        registry.createModelOffering({ displayName: 'ok', providerRef: 'p1', modelId: 'm1' }),
      ).not.toThrow();
    } finally {
      await gateway.stop();
    }
  });

  it('start() 前 attach 的 modelRefResolver：start() 后定义写入软校验真生效（坏引用拒）', async () => {
    const gateway = await makeGateway();
    gateway.attachRegistryModelRefResolver((definitionJson) => {
      const parsed = JSON.parse(definitionJson) as { model?: unknown };
      return typeof parsed.model === 'string' && parsed.model.includes('/')
        ? [{ provider: parsed.model.split('/')[0]!, model: parsed.model.split('/').slice(1).join('/') }]
        : [];
    });
    await gateway.start();
    try {
      const registry = gateway.getRegistry()!;
      registry.createModelOffering({ displayName: 'ok', providerRef: 'p1', modelId: 'm1' });
      const { tenant, user } = registry.registerUser({ name: 'wiring-admin' });
      expect(() =>
        registry.createAgent({
          tenantId: tenant.tenantId,
          ownerUserId: user.userId,
          name: 'bad-ref',
          definition: JSON.stringify({ model: 'p9/m9' }),
        }),
      ).toThrow(/registry_invalid_model_ref/);
    } finally {
      await gateway.stop();
    }
  });

  it('stop() → start() 重启后 pending 仍重挂（新建 registry 后供给校验照样生效）', async () => {
    const gateway = await makeGateway();
    gateway.attachRegistryModelSupplierCatalog(() => [{ provider: 'p1', model: 'm1' }]);
    await gateway.start();
    await gateway.stop();
    await gateway.start();
    try {
      const registry = gateway.getRegistry()!;
      expect(() =>
        registry.createModelOffering({ displayName: 'bad', providerRef: 'nope', modelId: 'm9' }),
      ).toThrow(/registry_invalid_model_ref/);
    } finally {
      await gateway.stop();
    }
  }, 30000);

  it('set-once：重复 attach 显式抛 ·_already_attached（与 RegistryService 同义）', async () => {
    const gateway = await makeGateway();
    gateway.attachRegistryModelSupplierCatalog(() => [{ provider: 'p1', model: 'm1' }]);
    expect(() => gateway.attachRegistryModelSupplierCatalog(() => [])).toThrow(
      /registry_model_supplier_catalog_already_attached/,
    );
    gateway.attachRegistryModelRefResolver(() => []);
    expect(() => gateway.attachRegistryModelRefResolver(() => [])).toThrow(
      /registry_model_ref_resolver_already_attached/,
    );
  });
});
