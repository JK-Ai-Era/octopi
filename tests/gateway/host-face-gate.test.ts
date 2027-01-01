/**
 * BLOCKER-1 回归锚（①信任模型收口修复批，评审 del-4738bd20 + 复审 del-7a4a2605）：
 * 「过闸=宿主」消费者清点——router 侧 `approverIdentity`（配置态）判据换轴为
 * `isHostFace(req)`（本次鉴权结论，**只认 console key**）后：
 *
 * 1) registry 身份打宿主运维面**每一条必须 403**（service/restart、fleet 全族、
 *    插件、技能、jobs、通知端点/渠道写、审计、A2 会话面、host agent 写）；
 * 2) 未标注直调（身份缺省）fail-closed = 503；
 * 3) **open 态（无钥部署）同为 503**——A2 族既定「无认证部署拒收」，open ≠ 宿主面
 *    （复审 BLOCKER-1：换轴时曾 fail-open 放开 20+ 面，此组锚防回退）；
 * 4) 宿主面（console key）过闸不受影响；
 * 5) /health agents 与 GET /agents 同口径按租户过滤。
 *
 * 覆盖如实声明：本文件锚 router 级闸行为（身份经 authInfoOf 注入）；真实链路
 * （adapter 闸门标注 → router）由 tests/gateway/trust-model-gate.test.ts 的
 * keyless 端到端用例锚定。config 段写/rollback 的角色闸另有 config-auth-gate 族锚。
 */
import { describe, it, expect } from 'vitest';
import type { IncomingMessage, ServerResponse } from 'node:http';

import { WebApiRouter } from '@octopi-agent/gateway/web/api/router.js';
import type { Gateway } from '@octopi-agent/gateway/gateway/gateway.js';
import { authInfoForTest, mkUser } from '../helpers/gate-auth-info.js';

interface CallResult {
  status: number;
  body: { ok?: boolean; error?: string; data?: unknown } | null;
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
    socket: { remoteAddress: '203.0.113.7' },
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

function makeRouter(authInfoOf: (req: IncomingMessage) => { kind: string } | undefined): WebApiRouter {
  const registryStub = {
    resolveToken: (token: string) => (token === 'tok-tenant' ? mkUser('u1', { tenantId: 't1' }) : null),
    getAgent: () => null,
  };
  const gatewayStub = {
    getRegistry: () => registryStub,
    getAgentEffectiveMode: () => 'host',
    getRegisteredAgents: () => [
      { id: 'a-own', model: 'm' },
      { id: 'a-other', model: 'm' },
    ],
    agentOwnershipTenant: (id: string) => (id === 'a-own' ? 't1' : 't9'),
    // /health 面的其余数据源（stub 最小面）
    getKnowledgeState: () => ({ state: 'ready' }),
    getEffectPolicyStatus: () => ({ mode: 'host' }),
    getChannelStatuses: () => [],
    getServiceStartedAt: () => 1,
    getPrivilegedStatus: async () => ({ privileged: false }),
    listSessions: async () => [],
  };
  return new WebApiRouter({
    gateway: gatewayStub as unknown as Gateway,
    // config 面闸前有 configApply 接线检查——stub 之以便真正打到安全写闸上
    configApply: {
      createAgent: async () => ({}),
      updateAgent: async () => ({}),
      getSectionView: () => undefined,
      updateSection: async () => ({}),
      rollback: async () => ({}),
      listBackups: () => [],
    } as never,
    authInfoOf,
  } as never);
}

const REGISTRY_IDENTITY = () =>
  ({ kind: 'registry', identity: mkUser('u1', { tenantId: 't1' }) }) as const;

const HOST_ROUTES: Array<{ method: string; url: string; body?: unknown }> = [
  { method: 'POST', url: '/api/v1/service/restart', body: { acknowledgedSessionIds: [] } },
  { method: 'POST', url: '/api/v1/fleet', body: {} },
  { method: 'GET', url: '/api/v1/fleet' },
  { method: 'POST', url: '/api/v1/fleet/spawn', body: {} },
  { method: 'POST', url: '/api/v1/fleet/drain', body: {} },
  { method: 'POST', url: '/api/v1/fleet/promote', body: {} },
  { method: 'POST', url: '/api/v1/fleet/rollback', body: {} },
  { method: 'POST', url: '/api/v1/fleet/weights', body: {} },
  { method: 'POST', url: '/api/v1/fleet/scale', body: {} },
  { method: 'POST', url: '/api/v1/plugins/p1/enable', body: { hash: 'h' } },
  { method: 'PATCH', url: '/api/v1/plugins/p1/config', body: { hash: 'h', config: { a: 1 } } },
  { method: 'POST', url: '/api/v1/skills/review', body: { submissionId: 's1', status: 'approved' } },
  { method: 'POST', url: '/api/v1/skills/enable', body: { agentId: 'a1', skillId: 's1', enabled: true } },
  { method: 'POST', url: '/api/v1/jobs', body: { agentId: 'a-host', schedule: '* * * * *', prompt: 'x' } },
  { method: 'POST', url: '/api/v1/notifications/endpoints', body: { kind: 'email' } },
  { method: 'PATCH', url: '/api/v1/notifications/endpoints/ep1', body: {} },
  { method: 'DELETE', url: '/api/v1/notifications/endpoints/ep1' },
  { method: 'POST', url: '/api/v1/channels/instances/i1/pair' },
  { method: 'GET', url: '/api/v1/notifications/audit' },
  { method: 'GET', url: '/api/v1/channels/instances/i1/conversations' },
  { method: 'POST', url: '/api/v1/sessions', body: { agentId: 'a-host' } },
  { method: 'GET', url: '/api/v1/sessions?agentId=a-host' },
  { method: 'POST', url: '/api/v1/config/agents', body: { agent: { id: 'a-host', effectPolicy: { mode: 'host' } } } },
];

describe('宿主运维面 registry 身份全拒（BLOCKER-1）', () => {
  for (const route of HOST_ROUTES) {
    it(`registry 身份 → 403：${route.method} ${route.url}`, async () => {
      const router = makeRouter(REGISTRY_IDENTITY);
      const res = await call(router, route);
      expect(res.status).toBe(403);
      expect(res.body?.error).toContain('registry_forbidden');
    });
  }

  it('未标注直调（身份缺省）→ 503 fail-closed：/service/restart', async () => {
    const router = makeRouter(() => undefined);
    const res = await call(router, HOST_ROUTES[0]!);
    expect(res.status).toBe(503);
    expect(res.body?.error).toContain('service_restart_unauthenticated');
  });

  it('宿主面（console key）→ 过闸不受影响：/fleet/spawn 不被本闸拒', async () => {
    const router = makeRouter(() => ({ kind: 'apiKey' }));
    const res = await call(router, { method: 'POST', url: '/api/v1/fleet/spawn', body: {} });
    // 过闸即达标（下游按 fleet stub 成败另论）——不得落回 403/503 闸文案
    expect([403, 503]).not.toContain(res.status);
    expect(res.body?.error ?? '').not.toContain('fleet_unauthenticated');
    expect(res.body?.error ?? '').not.toContain('registry_forbidden');
  });
});

describe('/health agents 面读身份收口（与 GET /agents 同口径）', () => {
  it('registry 身份只回本租户 agent；无头（宿主面）全量', async () => {
    const router = makeRouter((req) =>
      authInfoForTest(req, {
        resolveToken: (t) => (t === 'tok-tenant' ? mkUser('u1', { tenantId: 't1' }) : null),
        noToken: { kind: 'open' },
      }),
    );
    // registry 身份经闸门注解（§9.5 单源：router 纯读标注，不重解析 token）
    const asTenant = await call(router, { method: 'GET', url: '/api/v1/health', token: 'tok-tenant' });
    expect(asTenant.status).toBe(200);
    const agents = (asTenant.body?.data as { agents: Array<{ id: string }> }).agents;
    expect(agents.map((a) => a.id)).toEqual(['a-own']);

    const asHost = await call(router, { method: 'GET', url: '/api/v1/health' });
    const hostAgents = (asHost.body?.data as { agents: Array<{ id: string }> }).agents;
    expect(hostAgents.map((a) => a.id)).toEqual(['a-own', 'a-other']);
  });
});

describe('无钥部署（open）≠ 宿主面（BLOCKER-1 回归锚）', () => {
  for (const route of HOST_ROUTES) {
    it(`open 态 → 503 无认证部署语义：${route.method} ${route.url}`, async () => {
      const router = makeRouter(() => ({ kind: 'open' }));
      const res = await call(router, route);
      // A2 族既定语义「无认证部署拒收」：open（无钥）与未标注同为 503 存量文案，
      // 不得因「过闸=全网可信」而放行宿主运维面（换轴时的 fail-open 回退即锚此）
      expect(res.status).toBe(503);
      expect(res.body?.error ?? '').not.toContain('registry_forbidden');
    });
  }
});
