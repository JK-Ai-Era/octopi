/**
 * M3 审计与账本租户化回归（arch/tenant-management-plane.md M3）：
 * 1. RegistryAuditSink 管理操作审计：16 动作全覆盖（谁改了谁的什么）；sink 抛错不回滚管理动作
 * 2. ops 账本租户键（缺口 #10）：origin.tenantId 单点注入（会话归属 > principal > config）
 * 3. sessions.index.db 租户列 + prefilter 收口（MIN-4）：default 域同口径 + 存量 NULL 兜底
 * 4. Port 租户硬闸（MIN-4）：loadSession 单源（search/open 不出界）+ tools 传 context.tenantId
 */
import { describe, it, expect, afterEach, vi } from 'vitest';
import { mkdtemp, rm } from 'node:fs/promises';
import { DatabaseSync } from 'node:sqlite';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { RegistryService } from '@octopi-agent/engine/harness/governance/registry/service.js';
import type { RegistryAuditRecord } from '@octopi-agent/engine/harness/governance/registry/service.js';
import { SessionAwareRunner } from '@octopi-agent/engine/harness/run/runner.js';
import { withRunScope } from '@octopi-agent/engine/harness/run/run-scope.js';
import { registeredToolToAgentTool } from '@octopi-agent/engine/harness/agent/registered-tool-adapter.js';
import { JsonlSessionStore } from '@octopi-agent/engine/integration/storage/jsonl.js';
import { createSqliteSessionIndex } from '@octopi-agent/engine/integration/storage/session-index.js';
import {
  readOpsAuditEntries,
  verifyOpsAuditChain,
} from '@octopi-agent/engine/harness/extension/execution-environment/ops-audit.js';
import { createSessionHistoryPort } from '@octopi-agent/engine/harness/session/history/index.js';
import { createSessionHistoryTools } from '@octopi-agent/engine/harness/extension/plugin-ecosystem/tools/session-history.js';
import type { SessionData } from '@octopi-agent/engine/harness/session/types.js';
import type { Agent } from '@octopi-agent/engine/harness/run/agent/index.js';
import type { Message } from '@octopi-agent/core/types.js';
import type { TenantId } from '@octopi-agent/engine/harness/governance/registry/types.js';
import { makeToolContext } from './helpers/tool-context.js';

function session(id: string, agentId: string, messages: SessionData['messages'], tenantId?: string): SessionData {
  return {
    id,
    agentId,
    primaryAgentId: agentId,
    meta: {
      id,
      agentId,
      channelId: 'test',
      peerId: 'user',
      status: 'idle',
      createdAt: Date.now() - 10_000,
      sessionStartedAt: Date.now() - 10_000,
      lastInteractionAt: Date.now(),
      updatedAt: Date.now(),
      participantAgentIds: [agentId],
      ...(tenantId ? { tenantId: tenantId as TenantId } : {}),
    },
    messages,
    steps: [],
    metadata: {},
    tasks: [],
  };
}

/** 单 turn 脚本 agent（run 走通即可，与模型无关；夹具同 ops-audit-runner.test.ts） */
function scriptedAgent(): Agent {
  return {
    context: { systemPrompt: '', messages: [] as Message[], tools: [] },
    contextSessionId: 'default',
    tools: [],
    model: { name: 'mock', defaultModel: 'm' },
    config: {},
    harness: {},
    setSystemPrompt: () => {},
    setContextSessionId: () => {},
    setSessionCompactState: () => {},
    getSessionCompactState: () => undefined,
    toolsForSession: () => [],
    setOnAfterStep: () => {},
    notifyAfterStep: async () => {},
    run: async function* (
      _s?: AbortSignal,
      _h?: unknown,
      opts?: { context?: { messages: Message[] } },
    ) {
      opts?.context?.messages.push({ role: 'assistant', content: 'ans', timestamp: Date.now() });
      yield { type: 'step_end', timestamp: Date.now(), hasToolCalls: false, phase: 'final', usage: undefined } as never;
      yield { type: 'agent_end', reason: 'completed', timestamp: Date.now() } as never;
    },
  } as unknown as Agent;
}

describe('registry 管理操作审计（RegistryAuditSink，M3）', () => {
  let registry: RegistryService | undefined;
  afterEach(() => registry?.close());

  it('16 种管理动作全覆盖：谁改了谁的什么，actorUserId/tenantId 如实', async () => {
    const records: RegistryAuditRecord[] = [];
    registry = await RegistryService.create({
      dbPath: ':memory:',
      auditSink: (r) => records.push(r),
    });

    const a = registry.registerUser({ name: 'alice' });
    const alice = a.user.userId;
    const tA = a.tenant.tenantId;
    const member = await registry.createUserInTenant({ tenantId: tA, name: 'm1' });
    registry.setUserRole({ userId: member.userId, role: 'admin', viewerUserId: alice });
    registry.setUserRole({ userId: member.userId, role: 'member', viewerUserId: alice });
    const agentId = registry.createAgent({ tenantId: tA, ownerUserId: alice, name: 'a1' }).agentId;
    registry.updateAgent({ agentId, viewerUserId: alice, patch: { name: 'a2' } });
    registry.updateAgent({ agentId, viewerUserId: alice, patch: { ownerUserId: member.userId } });
    registry.updateAgent({ agentId, viewerUserId: alice, patch: { ownerUserId: alice } });
    const binding = registry.createBinding({
      tenantId: tA,
      platform: 'weixin',
      identity: 'u1',
      agentId,
      viewerUserId: alice,
    });
    registry.updateBinding({
      bindingId: binding.bindingId,
      tenantId: tA,
      viewerUserId: alice,
      patch: { sessionPolicy: 'per-message' },
    });
    registry.deleteBinding({ bindingId: binding.bindingId, tenantId: tA, viewerUserId: alice });
    const src = registry.createKnowledgeSource({ scope: 'tenant', tenantId: tA, name: 'src' });
    const mount = registry.createMount({
      tenantId: tA,
      consumerType: 'agent',
      consumerId: agentId,
      sourceType: 'knowledge',
      sourceId: src.sourceId,
    });
    registry.deleteMount({ mountId: mount.mountId, tenantId: tA });
    registry.deleteKnowledgeSource({ sourceId: src.sourceId, viewerTenantId: tA, isPlatformAdmin: false });
    await registry.resetUserPassword({ userId: member.userId, password: 'pw-new-password', viewerUserId: alice });
    registry.removeUser({ userId: member.userId, viewerUserId: alice });
    registry.deleteAgent({ agentId, viewerUserId: alice });

    // 16 种动作全覆盖（agent_updated / agent_owner_transferred 共用 updateAgent 落点）
    const actions = new Set(records.map((r) => r.action));
    expect([...actions].sort()).toEqual(
      [
        'agent_created',
        'agent_deleted',
        'agent_owner_transferred',
        'agent_updated',
        'binding_created',
        'binding_deleted',
        'binding_updated',
        'knowledge_source_created',
        'knowledge_source_deleted',
        'mount_created',
        'mount_deleted',
        'user_created',
        'user_password_reset',
        'user_registered',
        'user_removed',
        'user_role_set',
      ].sort(),
    );

    // 每条记录都有完整锚（谁改了谁的什么）；全部落在 alice 租户
    for (const r of records) {
      expect(r.tenantId).toBe(tA);
      expect(r.targetType).toBeTruthy();
      expect(r.targetId).toBeTruthy();
    }

    // actorUserId 如实：viewerUserId 闸的动作记操作者；无主操作（自注册/创建面）记 null
    const byAction = (action: string) => records.filter((r) => r.action === action);
    for (const action of [
      'user_role_set',
      'user_removed',
      'user_password_reset',
      'agent_created',
      'agent_updated',
      'agent_owner_transferred',
      'agent_deleted',
      'binding_created',
      'binding_updated',
      'binding_deleted',
    ]) {
      for (const r of byAction(action)) expect(r.actorUserId).toBe(alice);
    }
    for (const r of byAction('user_registered')) expect(r.actorUserId).toBeNull();
    for (const r of byAction('user_created')) expect(r.actorUserId).toBeNull();

    // owner 转移留 from→to 痕迹（两次转移各有账）
    const transfers = byAction('agent_owner_transferred');
    expect(transfers).toHaveLength(2);
    expect(transfers[0].detail).toMatchObject({ ownerFrom: alice, ownerTo: member.userId });
    expect(transfers[1].detail).toMatchObject({ ownerFrom: member.userId, ownerTo: alice });

    // role 变更留旧→新
    const roleSets = byAction('user_role_set');
    expect(roleSets[0].detail).toMatchObject({ roleFrom: 'member', roleTo: 'admin' });
    expect(roleSets[1].detail).toMatchObject({ roleFrom: 'admin', roleTo: 'member' });
  });

  it('sink 抛错不回滚管理动作，且降级申报显式可见（评审 M5）', async () => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    try {
      registry = await RegistryService.create({
        dbPath: ':memory:',
        auditSink: () => {
          throw new Error('ledger disk full');
        },
      });
      // 管理动作照常生效（auditSink 失败只降级申报）
      const a = registry.registerUser({ name: 'alice' });
      expect(a.user.userId).toBeTruthy();
      expect(registry.getUser(a.user.userId)).not.toBeNull();
      // 降级不是静默：显式 warn 带动作名（取证时空洞必须可见）
      expect(warn).toHaveBeenCalledWith(
        expect.stringContaining('admin audit DEGRADED'),
        expect.any(Error),
      );
    } finally {
      warn.mockRestore();
    }
  });

  it('actorUserId 经 input 传入时如实落账（评审 M5：创建面不丢可得信息）', async () => {
    const records: RegistryAuditRecord[] = [];
    registry = await RegistryService.create({
      dbPath: ':memory:',
      auditSink: (r) => records.push(r),
    });
    const a = registry.registerUser({ name: 'alice' });
    await registry.createUserInTenant({
      tenantId: a.tenant.tenantId,
      name: 'm1',
      actorUserId: a.user.userId,
    });
    const created = records.find((r) => r.action === 'user_created');
    expect(created?.actorUserId).toBe(a.user.userId);
    expect(created?.tenantId).toBe(a.tenant.tenantId);
  });
});

describe('ops 账本租户键（origin.tenantId，缺口 #10）', () => {
  let home: string;
  afterEach(async () => {
    if (home) await rm(home, { recursive: true, force: true });
  });

  it('会话归属租户注入 origin.tenantId（meta 优先），hash 链不破', async () => {
    home = await mkdtemp(join(tmpdir(), 'octopi-m3-ops-'));
    const store = new JsonlSessionStore({ sessionsDir: join(home, 'sessions') });
    await store.save('s1', session('s1', 'a1', [], 't-meta'));
    const journalPath = join(home, 'ops.jsonl');
    const runner = new SessionAwareRunner(scriptedAgent(), {} as never, store, {
      opsAuditPath: journalPath,
      securityIntegrity: {
        fingerprint: 'anchor-hash',
        recheck: () => ({ ok: true, changed: [], currentFingerprint: 'anchor-hash' }),
      },
    });

    for await (const _ev of runner.handle(
      's1',
      { role: 'user', content: 'hi', timestamp: Date.now() } as Message,
      // principal 也给租户——meta 归属必须赢（会话归属优先）
      { agentId: 'a1', principal: { tenantId: 't-claim' } } as never,
    )) {
      // drain
    }

    const entries = readOpsAuditEntries(journalPath);
    expect(entries.length).toBeGreaterThan(0);
    for (const entry of entries) {
      const origin = entry.data.origin as Record<string, unknown> | undefined;
      expect(origin?.tenantId).toBe('t-meta');
    }
    // 补键不破链：整链可自证
    expect(verifyOpsAuditChain(entries).ok).toBe(true);
  });

  it('meta 缺租户 → principal 补锚；准入拒绝经 origin.tenantId 补锚', async () => {
    home = await mkdtemp(join(tmpdir(), 'octopi-m3-ops2-'));
    const store = new JsonlSessionStore({ sessionsDir: join(home, 'sessions') });
    await store.save('s1', session('s1', 'a1', []));
    const journalPath = join(home, 'ops.jsonl');
    const runner = new SessionAwareRunner(scriptedAgent(), {} as never, store, {
      opsAuditPath: journalPath,
      securityIntegrity: {
        fingerprint: 'anchor-hash',
        recheck: () => ({ ok: true, changed: [], currentFingerprint: 'anchor-hash' }),
      },
    });

    // 准入拒绝（run 起点前，锚未落定）：origin.tenantId 补锚
    runner.recordAdmissionRefusal(
      'ops.knowledge.run_refused',
      { reason: 'm3-test' },
      { agentId: 'a1', sessionId: 's1', tenantId: 't-adm' },
    );
    // 正常 run：meta 无租户 → principal.tenantId 补锚
    for await (const _ev of runner.handle(
      's1',
      { role: 'user', content: 'hi', timestamp: Date.now() } as Message,
      { agentId: 'a1', principal: { tenantId: 't-claim' } } as never,
    )) {
      // drain
    }

    const entries = readOpsAuditEntries(journalPath);
    const refusal = entries.find((e) => e.event === 'ops.knowledge.run_refused');
    expect((refusal?.data.origin as Record<string, unknown>)?.tenantId).toBe('t-adm');
    const rest = entries.filter((e) => e !== refusal);
    expect(rest.length).toBeGreaterThan(0);
    for (const entry of rest) {
      expect((entry.data.origin as Record<string, unknown>)?.tenantId).toBe('t-claim');
    }
    expect(verifyOpsAuditChain(entries).ok).toBe(true);
  });

  it('meta/principal 均缺 → config.tenantId 兜底锚（第三档）', async () => {
    home = await mkdtemp(join(tmpdir(), 'octopi-m3-ops3-'));
    const store = new JsonlSessionStore({ sessionsDir: join(home, 'sessions') });
    await store.save('s1', session('s1', 'a1', []));
    const journalPath = join(home, 'ops.jsonl');
    const runner = new SessionAwareRunner(scriptedAgent(), {} as never, store, {
      opsAuditPath: journalPath,
      tenantId: 't-cfg',
      securityIntegrity: {
        fingerprint: 'anchor-hash',
        recheck: () => ({ ok: true, changed: [], currentFingerprint: 'anchor-hash' }),
      },
    });

    for await (const _ev of runner.handle(
      's1',
      { role: 'user', content: 'hi', timestamp: Date.now() } as Message,
      { agentId: 'a1' } as never,
    )) {
      // drain
    }

    const entries = readOpsAuditEntries(journalPath);
    expect(entries.length).toBeGreaterThan(0);
    for (const entry of entries) {
      expect((entry.data.origin as Record<string, unknown>)?.tenantId).toBe('t-cfg');
    }
    expect(verifyOpsAuditChain(entries).ok).toBe(true);
  });
});

describe('sessions.index.db 租户列 + prefilter 收口（MIN-4）', () => {
  let home: string;
  afterEach(async () => {
    if (home) await rm(home, { recursive: true, force: true });
  });

  it('upsert 落租户列；prefilter 按租户收口，缺省 = 全量（宿主面）', async () => {
    home = await mkdtemp(join(tmpdir(), 'octopi-m3-index-'));
    const index = await createSqliteSessionIndex({ dbPath: join(home, 'i.db') });
    const store = new JsonlSessionStore({ sessionsDir: join(home, 'sessions'), index });
    await store.save(
      's-t1',
      session('s-t1', 'agent-a', [{ role: 'user', content: 'tenant one needle', timestamp: 1 }], 't1'),
    );
    await store.save(
      's-t2',
      session('s-t2', 'agent-a', [{ role: 'user', content: 'tenant two needle', timestamp: 2 }], 't2'),
    );
    await store.save(
      's-def',
      session('s-def', 'agent-a', [{ role: 'user', content: 'default needle', timestamp: 3 }]),
    );

    const ids = async (tenantId?: string) => {
      const out = await index.prefilter({ terms: ['needle'], mode: 'keyword', tenantId });
      return (out ?? []).map((c) => c.sessionId).sort();
    };
    expect(await ids('t1')).toEqual(['s-t1']);
    expect(await ids('t2')).toEqual(['s-t2']);
    // default 域语义：缺省租户的会话归 'default'
    expect(await ids('default')).toEqual(['s-def']);
    // 缺省 tenantId = 宿主面全量语义
    expect(await ids()).toEqual(['s-def', 's-t1', 's-t2']);
    index.close();
  });

  it('存量 NULL 租户列 = 未知放行（评审 M2）：不假阴、硬闸终判，upsert 回填', async () => {
    home = await mkdtemp(join(tmpdir(), 'octopi-m3-index2-'));
    const dbPath = join(home, 'i.db');
    let index = await createSqliteSessionIndex({ dbPath });
    const store = new JsonlSessionStore({ sessionsDir: join(home, 'sessions'), index });
    // 权威租户 = t1（存量迁移前的行 tenant_id 未回填）
    await store.save(
      's-legacy',
      session('s-legacy', 'agent-a', [{ role: 'user', content: 'legacy needle', timestamp: 1 }], 't1'),
    );
    index.close();

    // 模拟迁移前存量行：tenant_id 未回填（NULL）
    const raw = new DatabaseSync(dbPath);
    raw.exec('UPDATE sessions SET tenant_id = NULL');
    raw.close();

    index = await createSqliteSessionIndex({ dbPath });
    // 新 index 实例要配新 store：旧 store 绑的是已 close 的连接（索引写会静默降级）
    const store2 = new JsonlSessionStore({ sessionsDir: join(home, 'sessions'), index });
    const legacyIds = async (tenantId?: string) => {
      const out = await index.prefilter({ terms: ['needle'], mode: 'keyword', tenantId });
      return (out ?? []).map((c) => c.sessionId);
    };
    // 未知行放行（不按 default 排除）：t1 与 default 查询都拿得到候选——
    // prefilter 只缩候选，绝不当「确信空集」把权威租户会话滤掉（M2 假阴性回归）
    expect(await legacyIds('t1')).toEqual(['s-legacy']);
    expect(await legacyIds('default')).toEqual(['s-legacy']);
    // 缺省 = 全量
    expect(await legacyIds()).toEqual(['s-legacy']);

    // 硬闸终判（M2 回归核心）：候选进得来，t1 可见、default 被硬闸挡
    const history = createSessionHistoryPort({ store: store2, index });
    const seenByT1 = await history.search({ query: 'needle', agentId: 'agent-a', tenantId: 't1' });
    expect(seenByT1.sessions.map((s) => s.sessionId)).toEqual(['s-legacy']);
    const seenByDefault = await history.search({ query: 'needle', agentId: 'agent-a', tenantId: 'default' });
    expect(seenByDefault.sessions).toHaveLength(0);

    // 回填：下次 upsert 覆盖 NULL（存量迁移注释的承诺）——此后 default 查询不再出候选
    await store2.save(
      's-legacy',
      session('s-legacy', 'agent-a', [{ role: 'user', content: 'legacy needle', timestamp: 1 }], 't1'),
    );
    expect(await legacyIds('t1')).toEqual(['s-legacy']);
    expect(await legacyIds('default')).toEqual([]);
    index.close();
  });
});

describe('Port 租户硬闸（MIN-4，loadSession 单源）', () => {
  let home: string;
  afterEach(async () => {
    if (home) await rm(home, { recursive: true, force: true });
  });

  it('search/open 不出界：跨租户按不存在处理；缺省 = 宿主面全量', async () => {
    home = await mkdtemp(join(tmpdir(), 'octopi-m3-gate-'));
    const index = await createSqliteSessionIndex({ dbPath: join(home, 'i.db') });
    const store = new JsonlSessionStore({ sessionsDir: join(home, 'sessions'), index });
    await store.save(
      's-t1',
      session('s-t1', 'agent-a', [{ role: 'user', content: 'tenant scoped needle', timestamp: 1 }], 't1'),
    );
    const history = createSessionHistoryPort({ store, index });

    // open 硬闸：同租户可读、跨租户 null、缺省宿主面可读
    expect(await history.open({ sessionId: 's-t1', agentId: 'agent-a', tenantId: 't1' })).not.toBeNull();
    expect(await history.open({ sessionId: 's-t1', agentId: 'agent-a', tenantId: 't2' })).toBeNull();
    expect(await history.open({ sessionId: 's-t1', agentId: 'agent-a' })).not.toBeNull();

    // search 同口径
    const same = await history.search({ query: 'needle', agentId: 'agent-a', tenantId: 't1' });
    expect(same.sessions.map((s) => s.sessionId)).toEqual(['s-t1']);
    const cross = await history.search({ query: 'needle', agentId: 'agent-a', tenantId: 't2' });
    expect(cross.sessions).toHaveLength(0);
    const host = await history.search({ query: 'needle', agentId: 'agent-a' });
    expect(host.sessions.map((s) => s.sessionId)).toEqual(['s-t1']);
    index.close();
  });

  it('tools 层传 context.tenantId（session_search / session_read 收口）', async () => {
    home = await mkdtemp(join(tmpdir(), 'octopi-m3-tools-'));
    const store = new JsonlSessionStore({ sessionsDir: join(home, 'sessions') });
    await store.save(
      's-t1',
      session('s-t1', 'agent-a', [{ role: 'user', content: 'tool scoped needle', timestamp: 1 }], 't1'),
    );
    const history = createSessionHistoryPort({ store });
    const [searchTool, readTool] = createSessionHistoryTools({ history });

    const crossSearch = (await searchTool.handler(
      { query: 'needle' },
      makeToolContext({ agentId: 'agent-a', tenantId: 't2' }),
    )) as { sessions: unknown[] };
    expect(crossSearch.sessions).toHaveLength(0);

    const sameSearch = (await searchTool.handler(
      { query: 'needle' },
      makeToolContext({ agentId: 'agent-a', tenantId: 't1' }),
    )) as { sessions: Array<{ sessionId: string }> };
    expect(sameSearch.sessions.map((s) => s.sessionId)).toEqual(['s-t1']);

    const crossRead = (await readTool.handler(
      { session_id: 's-t1' },
      makeToolContext({ agentId: 'agent-a', tenantId: 't2' }),
    )) as { found: boolean };
    expect(crossRead.found).toBe(false);

    const sameRead = (await readTool.handler(
      { session_id: 's-t1' },
      makeToolContext({ agentId: 'agent-a', tenantId: 't1' }),
    )) as { found: boolean };
    expect(sameRead.found).toBe(true);
  });

  it('归属取值单源（评审 M1）：顶层 tenantId、meta 缺键的会话不误判 default', async () => {
    home = await mkdtemp(join(tmpdir(), 'octopi-m3-top-'));
    const index = await createSqliteSessionIndex({ dbPath: join(home, 'i.db') });
    const store = new JsonlSessionStore({ sessionsDir: join(home, 'sessions'), index });
    // 权威形态：tenantId 在顶层（SessionData.tenantId），meta legacy 投影缺键
    // （meta 索引丢条目/旧归档的形态——gateway resolveActorTenant 注释点名的回落面）
    const s = session('s-top', 'agent-a', [{ role: 'user', content: 'top level needle', timestamp: 1 }]);
    delete (s.meta as { tenantId?: string }).tenantId;
    s.tenantId = 't1' as NonNullable<typeof s.tenantId>;
    await store.save('s-top', s);

    // 硬闸/索引/预筛三处都走 sessionTenantOf：t1 可见（修复前会误判 default）
    const history = createSessionHistoryPort({ store, index });
    const byT1 = await history.search({ query: 'needle', agentId: 'agent-a', tenantId: 't1' });
    expect(byT1.sessions.map((x) => x.sessionId)).toEqual(['s-top']);
    const byDefault = await history.search({ query: 'needle', agentId: 'agent-a', tenantId: 'default' });
    expect(byDefault.sessions).toHaveLength(0);
    expect(await history.open({ sessionId: 's-top', agentId: 'agent-a', tenantId: 't1' })).not.toBeNull();
    expect(await history.open({ sessionId: 's-top', agentId: 'agent-a', tenantId: 'default' })).toBeNull();
    // 索引落值同源（顶层优先）
    const hits = await index.prefilter({ terms: ['needle'], mode: 'keyword', tenantId: 't1' });
    expect((hits ?? []).map((c) => c.sessionId)).toEqual(['s-top']);
    index.close();
  });
});

describe('工具上下文注入链（评审 M4：registered-tool-adapter 枚举点）', () => {
  it('adapter 从 RunScope.principal 注入 tenantId/runId（漏字段不退化宿主面）', async () => {
    let received: { tenantId?: string; runId?: string } | undefined;
    const tool = {
      definition: { name: 'probe', description: '', parameters: {} },
      handler: async (_args: unknown, ctx: { tenantId?: string; runId?: string }) => {
        received = ctx;
        return 'ok';
      },
    } as never;
    const agentTool = registeredToolToAgentTool(tool) as unknown as {
      execute: (id: string, args: unknown) => Promise<unknown>;
    };
    const scope = {
      sessionId: 's1',
      agentId: 'a1',
      runId: 'r1',
      principal: { tenantId: 't-adapt' },
      toolRuntime: { messages: [] },
    } as never;
    async function* gen(): AsyncGenerator<unknown> {
      yield await agentTool.execute('tc1', {});
    }
    for await (const _ev of withRunScope(scope, gen())) {
      // drain
    }
    expect(received?.tenantId).toBe('t-adapt');
    expect(received?.runId).toBe('r1');
  });
});
