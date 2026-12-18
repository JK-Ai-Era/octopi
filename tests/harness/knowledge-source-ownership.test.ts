/**
 * 缺口 #20 修复锁定：KnowledgeSourceStore.register 的 opts 归属三列
 * （tenantId / registeredBy / visibility）真写 source 行——此前 registeredBy/visibility
 * 静默吃列缺省（fail-silent 归属谎言），tenantId 也只落领域对象不落行。
 */
import { describe, expect, it, beforeAll, afterAll } from 'vitest';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { KnowledgeDatabase } from '../../packages/engine/src/harness/knowledge/db.js';
import { KnowledgeSourceStore } from '../../packages/engine/src/harness/knowledge/source-store.js';
import { LocalKnowledgeWriteService } from '../../packages/engine/src/harness/knowledge/writer-service.js';

describe('knowledge source ownership stamping (gap #20)', () => {
  let dir: string;
  let db: KnowledgeDatabase;
  let store: KnowledgeSourceStore;

  beforeAll(async () => {
    dir = await mkdtemp(join(tmpdir(), 'ks-ownership-'));
    db = await KnowledgeDatabase.create({ dbPath: join(dir, 'knowledge.db') });
    store = new KnowledgeSourceStore(db);
  });

  afterAll(async () => {
    db.close();
    await rm(dir, { recursive: true, force: true });
  });

  it('register 的归属三列真写行（声明归属即落库归属）', () => {
    const src = store.register(
      {
        kind: 'directory',
        location: join(dir, 'corpus-a'),
        scopeRef: { level: 'global', key: 'global' },
        displayName: 'owned-a',
      },
      { tenantId: 'tenant-a', registeredBy: 'gw-1', visibility: 'private' },
    );
    // 领域对象与行一致（此前对象带 tenantId、行落 'default'——对象说谎）
    expect(src.tenantId).toBe('tenant-a');
    expect(src.registeredBy).toBe('gw-1');
    expect(src.visibility).toBe('private');

    const row = store.get(src.id)!;
    expect(row.tenantId).toBe('tenant-a');
    expect(row.registeredBy).toBe('gw-1');
    expect(row.visibility).toBe('private');

    const own = { tenantId: 'tenant-a', gatewayId: 'gw-1' };
    const sibling = { tenantId: 'tenant-a', gatewayId: 'gw-2' };
    const foreign = { tenantId: 'tenant-b', gatewayId: 'gw-1' };
    // 网关漏斗（读原始行）：登记网关可见、同租兄弟网关不可见、他租户不可见
    expect(store.isGatewayVisible(row, own)).toBe(true);
    expect(store.isGatewayVisible(row, sibling)).toBe(false);
    expect(store.isTenantVisible(row, own)).toBe(true);
    expect(store.isTenantVisible(row, foreign)).toBe(false);
    // 租户 + 网关合闸后的最终可见性
    expect(store.listVisible('agent-1', undefined, own).map((s) => s.id)).toContain(src.id);
    expect(store.listVisible('agent-1', undefined, sibling).map((s) => s.id)).not.toContain(
      src.id,
    );
  });

  it('register 缺省归属 = default/private（与列缺省行为一致）', () => {
    const src = store.register({
      kind: 'directory',
      location: join(dir, 'corpus-b'),
      scopeRef: { level: 'global', key: 'global' },
      displayName: 'owned-b',
    });
    expect(src.registeredBy).toBe('default');
    expect(src.visibility).toBe('private');
    const row = store.get(src.id)!;
    expect(store.isGatewayVisible(row, { tenantId: 'default', gatewayId: 'default' })).toBe(true);
    expect(store.isGatewayVisible(row, { tenantId: 'default', gatewayId: 'gw-x' })).toBe(false);
  });

  it("register visibility='public' 跨网关共享（唯一逃逸口）", () => {
    const src = store.register(
      {
        kind: 'directory',
        location: join(dir, 'corpus-c'),
        scopeRef: { level: 'global', key: 'global' },
        displayName: 'shared-c',
      },
      { registeredBy: 'gw-1', visibility: 'public' },
    );
    const row = store.get(src.id)!;
    expect(store.isGatewayVisible(row, { tenantId: 'default', gatewayId: 'gw-2' })).toBe(true);
  });

  it('update() 往返不打掉归属（upsertRow 单源写不 clobber）', () => {
    const src = store.register(
      {
        kind: 'directory',
        location: join(dir, 'corpus-d'),
        scopeRef: { level: 'global', key: 'global' },
        displayName: 'owned-d',
      },
      { tenantId: 'tenant-a', registeredBy: 'gw-1', visibility: 'private' },
    );
    const updated = store.update(src.id, { displayName: 'renamed-d' })!;
    expect(updated.displayName).toBe('renamed-d');
    expect(updated.tenantId).toBe('tenant-a');
    expect(updated.registeredBy).toBe('gw-1');
    expect(updated.visibility).toBe('private');
    const row = store.get(src.id)!;
    // DB 读回持久化断言（评审 MINOR-4）：内存对象全对也可能列被写坏
    expect(row.visibility).toBe('private');
    expect(row.registeredBy).toBe('gw-1');
    expect(row.tenantId).toBe('tenant-a');
    expect(store.isGatewayVisible(row, { tenantId: 'tenant-a', gatewayId: 'gw-1' })).toBe(true);
    expect(store.isGatewayVisible(row, { tenantId: 'tenant-a', gatewayId: 'gw-2' })).toBe(false);
  });

  it('update() patch.visibility 落行并翻转共享面', () => {
    const src = store.register(
      {
        kind: 'directory',
        location: join(dir, 'corpus-e'),
        scopeRef: { level: 'global', key: 'global' },
        displayName: 'owned-e',
      },
      { registeredBy: 'gw-1', visibility: 'private' },
    );
    store.update(src.id, { visibility: 'public' });
    const row = store.get(src.id)!;
    expect(row.visibility).toBe('public');
    expect(store.isGatewayVisible(row, { tenantId: 'default', gatewayId: 'gw-2' })).toBe(true);
  });

  it('同 id 重注册 = 整行重写含归属（快照语义，评审 MINOR-3 钉住）', () => {
    const src = store.register(
      {
        kind: 'directory',
        location: join(dir, 'corpus-f'),
        scopeRef: { level: 'global', key: 'global' },
        displayName: 'owned-f',
      },
      { tenantId: 'tenant-a', registeredBy: 'gw-1', visibility: 'private' },
    );
    store.register(
      {
        id: src.id,
        kind: 'directory',
        location: join(dir, 'corpus-f'),
        scopeRef: { level: 'global', key: 'global' },
        displayName: 'owned-f',
      },
      { registeredBy: 'gw-2' },
    );
    const row = store.get(src.id)!;
    expect(row.registeredBy).toBe('gw-2');
    expect(row.tenantId).toBe('default');
    expect(row.visibility).toBe('private');
  });
});

describe('writer-service ownership parity (gap #20)', () => {
  const gwA = { tenantId: 'acme', gatewayId: 'gw-a' };
  const gwB = { tenantId: 'acme', gatewayId: 'gw-b' };
  let store: KnowledgeSourceStore;
  let write: LocalKnowledgeWriteService;
  let raw: KnowledgeDatabase['raw'];

  beforeAll(async () => {
    store = await KnowledgeSourceStore.open({ dbPath: ':memory:' });
    raw = store.database.raw;
    // allowPublic=false：证明 wire 源共享面无法再给项目行开 public 后门（评审 MAJOR-1）
    write = new LocalKnowledgeWriteService({ db: store.database, allowPublic: false });
  });

  it('registerSource 剥离走私归属，按 token 身份落行（visibility 走 opts 合法通道）', async () => {
    const created = await write.registerSource(gwA, {
      kind: 'directory',
      location: '/data/reg-a',
      scopeRef: { level: 'global', key: 'global' },
      displayName: 'A',
      registeredBy: 'evil-gw',
      registered_by: 'evil-gw',
      tenantId: 'evil-tenant',
      tenant_id: 'evil-tenant',
      visibility: 'public',
      sync: { enabled: false, strategy: 'manual' },
    });
    const row = store.get(created.id)!;
    expect(row.registeredBy).toBe('gw-a');
    expect(row.tenantId).toBe('acme');
    expect(row.visibility).toBe('public');
  });

  it('源 visibility 不联动项目行：project scope + wire public → 项目行仍 private（MAJOR-1 回归）', async () => {
    const created = await write.registerSource(gwA, {
      kind: 'directory',
      location: '/data/reg-b',
      scopeRef: { level: 'project', key: 'api' },
      displayName: 'API',
      visibility: 'public',
      sync: { enabled: false, strategy: 'manual' },
    });
    expect(created.id).toBeTruthy();
    const proj = raw
      .prepare('SELECT visibility FROM knowledge_projects WHERE project_key = ?')
      .get('api') as { visibility?: string };
    expect(proj?.visibility).toBe('private');
  });

  it('updateSource visibility 真持久化并翻转共享面', async () => {
    const created = await write.registerSource(gwA, {
      kind: 'directory',
      location: '/data/reg-c',
      scopeRef: { level: 'global', key: 'global' },
      displayName: 'C',
      sync: { enabled: false, strategy: 'manual' },
    });
    expect(store.get(created.id)!.visibility).toBe('private');
    await write.updateSource(gwA, created.id, { visibility: 'public' });
    const row = store.get(created.id)!;
    expect(row.visibility).toBe('public');
    expect(store.isGatewayVisible(row, gwB)).toBe(true);
  });

  it('脏 visibility fail-loud（MINOR-2）：registerSource/updateSource 拒 400 类错误', async () => {
    await expect(
      write.registerSource(gwA, {
        kind: 'directory',
        location: '/data/reg-d',
        scopeRef: { level: 'global', key: 'global' },
        displayName: 'D',
        visibility: 42,
        sync: { enabled: false, strategy: 'manual' },
      }),
    ).rejects.toThrow(/invalid visibility/);
    const created = await write.registerSource(gwA, {
      kind: 'directory',
      location: '/data/reg-e',
      scopeRef: { level: 'global', key: 'global' },
      displayName: 'E',
      sync: { enabled: false, strategy: 'manual' },
    });
    await expect(write.updateSource(gwA, created.id, { visibility: null })).rejects.toThrow(
      /invalid visibility/,
    );
  });

  it('platform token 无 claim → 写域降级 default（parity 锁）', async () => {
    const created = await write.registerSource(
      { tenantId: 'platform', gatewayId: 'gw-p' },
      {
        kind: 'directory',
        location: '/data/reg-f',
        scopeRef: { level: 'global', key: 'global' },
        displayName: 'F',
        sync: { enabled: false, strategy: 'manual' },
      },
    );
    expect(store.get(created.id)!.tenantId).toBe('default');
  });
});
