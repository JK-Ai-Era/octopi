/**
 * 会话 id 复用撞车全链回归（2026-12-17 删除卡死事故）：
 *
 * 事故形态：渠道确定性键当实例 id → 删除封存后同键新消息复活同 id 会话 →
 * 再删命中 entry_exists（在册封存行）→ 删除/归档/恢复三向死锁。
 *
 * 契约（本测试钉住）：
 * - 删 → 同键再来消息 → 新实例改号 `键#2`（不再同 id 复活）→ 再删成功，无限循环无撞车
 * - 同键活实例续聊（不新开号）
 * - 显式 id 复用已删会话 → 拒收（不落僵尸）
 * - createSession 显式 id 命中封存行 → session_deleted 拒绝
 * - 残留僵尸（热库同 id + 在册封存行）→ 删除报 entry_exists 且指路 doctor
 */
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { Gateway } from '@octopi-agent/gateway/gateway/gateway.js';
import { JsonlSessionStore } from '@octopi-agent/engine/integration/storage/jsonl.js';
import { EndpointRegistry } from '@octopi-agent/engine/harness/activation/notifications/registry.js';
import { EndpointService } from '@octopi-agent/engine/harness/activation/notifications/service.js';
import { OutboundLog } from '@octopi-agent/engine/harness/activation/notifications/outbound-log.js';
import { ReplyLog, newReplyRef } from '@octopi-agent/engine/harness/activation/notifications/reply-log.js';
import { PendingQuestionStore } from '@octopi-agent/engine/harness/activation/notifications/pending-questions.js';
import type { AgentDefinition } from '@octopi-agent/engine/harness/shared/types/agent-definition.js';
import type { SessionData } from '@octopi-agent/engine/harness/session/types.js';

let home: string;
let prevHome: string | undefined;

beforeEach(() => {
  home = mkdtempSync(join(tmpdir(), 'octopi-id-reuse-'));
  prevHome = process.env.OCTOPI_HOME;
  process.env.OCTOPI_HOME = home;
});

afterEach(() => {
  if (prevHome === undefined) delete process.env.OCTOPI_HOME;
  else process.env.OCTOPI_HOME = prevHome;
  rmSync(home, { recursive: true, force: true });
});

function makeAgent(id: string): AgentDefinition {
  return {
    id,
    home: '',
    workspace: '',
    persona: { name: id, description: '', systemPrompt: 'test' },
    tools: { allow: ['*'] },
    model: { provider: 'openai', model: 'gpt-5-mini' },
  } as unknown as AgentDefinition;
}

function msgFixture(over: Record<string, unknown> = {}): Record<string, unknown> {
  return {
    id: 'om-1',
    channel: 'feishu',
    senderId: 'ou_1',
    conversationId: 'ou_1',
    content: 'hi',
    metadata: {},
    ...over,
  };
}

/** 最小会话快照（模拟 runner「加载或创建」落盘） */
function minimalSession(id: string): SessionData {
  return {
    id,
    agentId: 'default',
    messages: [{ role: 'user', content: 'hi' }],
    meta: {
      id,
      agentId: 'default',
      tenantId: 'default',
      status: 'idle',
      createdAt: 1000,
      lastInteractionAt: 1000,
      updatedAt: 1000,
    },
    metadata: {},
    tasks: [],
  } as unknown as SessionData;
}

async function setup() {
  const sessionStore = new JsonlSessionStore({ sessionsDir: join(home, 'sessions') });
  const gateway = new Gateway(
    {
      agents: [makeAgent('default')],
      session: { dmScope: 'per-peer' },
      knowledge: { service: { manageLocal: false } },
    } as never,
    sessionStore,
  );
  const dispatched: Array<{ agentId?: string; sessionId?: string }> = [];
  const g = gateway as unknown as {
    runtime: {
      listAgents(): Array<{ agentId: string }>;
      registerAgent(spec: unknown): void;
      hasActiveRun(): boolean;
      hasActiveRunForSession(id: string): boolean;
      dispatch(
        trigger: { agentId?: string; sessionId?: string },
        opts?: unknown,
      ): Promise<{ status: string; results?: unknown[] }>;
    };
    endpointRegistry: EndpointRegistry;
    endpointService: EndpointService;
    outboundLog: OutboundLog;
    channels: Map<string, { send: (msg: Record<string, unknown>) => Promise<void> }>;
    replyLog: ReplyLog;
    replyPendingQuestions: PendingQuestionStore;
    newReplyRef: () => string;
    started: boolean;
    handleInboundMessage(msg: Record<string, unknown>): Promise<void>;
  };
  g.runtime = {
    listAgents: () => [{ agentId: 'default' }],
    registerAgent: () => undefined,
    hasActiveRun: () => false,
    hasActiveRunForSession: () => false,
    dispatch: async (trigger) => {
      dispatched.push(trigger);
      const id = trigger.sessionId ?? 'anon';
      if (!(await sessionStore.load(id))) {
        await sessionStore.save(id, minimalSession(id));
      }
      return { status: 'completed', results: [] };
    },
  };
  const registry = new EndpointRegistry(join(home, 'notifications'));
  g.endpointRegistry = registry;
  g.endpointService = new EndpointService(registry, async () => undefined);
  g.outboundLog = new OutboundLog(join(home, 'notifications', 'outbound.jsonl'));
  g.channels = new Map([['feishu', { send: vi.fn(async () => undefined) }]]);
  g.replyLog = new ReplyLog(join(home, 'notifications', 'replies.jsonl'));
  g.replyPendingQuestions = new PendingQuestionStore();
  g.newReplyRef = newReplyRef;
  g.started = true;
  return { gateway, g, sessionStore, dispatched };
}

describe('会话 id 复用撞车回归（键≠实例）', () => {
  it('删 → 同键再来消息 → 改号 #2 新实例 → 再删成功（无限循环无撞车）', async () => {
    const { gateway, g, dispatched } = await setup();

    await g.handleInboundMessage(msgFixture({ id: 'm1' }));
    expect(dispatched.at(-1)?.sessionId).toBe('default:ou_1');

    const del1 = await gateway.deleteSession('default:ou_1');
    expect(del1.sealed).toBe(1);

    // 同键复活：新实例改号，不再同 id 复活（事故根因点）
    await g.handleInboundMessage(msgFixture({ id: 'm2' }));
    expect(dispatched.at(-1)?.sessionId).toBe('default:ou_1#2');

    // 再删：不再 entry_exists
    const del2 = await gateway.deleteSession('default:ou_1#2');
    expect(del2.sealed).toBe(1);

    await g.handleInboundMessage(msgFixture({ id: 'm3' }));
    expect(dispatched.at(-1)?.sessionId).toBe('default:ou_1#3');
  });

  it('同键活实例续聊（不新开号）', async () => {
    const { gateway, g, dispatched } = await setup();

    await g.handleInboundMessage(msgFixture({ id: 'm1' }));
    await g.handleInboundMessage(msgFixture({ id: 'm2' }));
    expect(dispatched.map((t) => t.sessionId)).toEqual(['default:ou_1', 'default:ou_1']);

    // 删除后（键已封存）→ 改号；改号实例活跃期间继续续聊 #2
    await gateway.deleteSession('default:ou_1');
    await g.handleInboundMessage(msgFixture({ id: 'm3' }));
    await g.handleInboundMessage(msgFixture({ id: 'm4' }));
    expect(dispatched.map((t) => t.sessionId).slice(2)).toEqual(['default:ou_1#2', 'default:ou_1#2']);
  });

  it('显式 id 复用已删会话 → 拒收（不落僵尸）', async () => {
    const { gateway, g, dispatched } = await setup();

    await g.handleInboundMessage(msgFixture({ id: 'm1' }));
    await gateway.deleteSession('default:ou_1');
    const before = dispatched.length;

    await g.handleInboundMessage(msgFixture({ id: 'm2', metadata: { sessionId: 'default:ou_1' } }));
    expect(dispatched.length).toBe(before);

    // 派生后缀命名空间保留：显式点名 `#N` 形态同样拒收（不落僵尸、不撞派生实例）
    await g.handleInboundMessage(msgFixture({ id: 'm3', metadata: { sessionId: 'default:ou_1#2' } }));
    expect(dispatched.length).toBe(before);
  });

  it('createSession 显式 id 命中封存行 → session_deleted 拒绝', async () => {
    const { gateway, g } = await setup();

    await g.handleInboundMessage(msgFixture({ id: 'm1' }));
    await gateway.deleteSession('default:ou_1');

    await expect(
      gateway.createSession({ agentId: 'default', sessionId: 'default:ou_1' }),
    ).rejects.toThrow(/session_deleted/);
    // 派生后缀命名空间保留：显式 id 不得占用 `#N` 形态
    await expect(
      gateway.createSession({ agentId: 'default', sessionId: 'default:ou_1#2' }),
    ).rejects.toThrow(/session_id_reserved/);
  });

  it('残留僵尸（热库同 id + 在册封存行）→ 删除报 entry_exists 并指路 doctor', async () => {
    const { gateway, g, sessionStore, dispatched } = await setup();

    await g.handleInboundMessage(msgFixture({ id: 'm1' }));
    await gateway.deleteSession('default:ou_1');
    // 模拟事故前夜的复活（admission 无互斥时代的落盘）：同 id 再落热库
    await sessionStore.save('default:ou_1', minimalSession('default:ou_1'));
    void dispatched;

    await expect(gateway.deleteSession('default:ou_1')).rejects.toThrow(
      /entry_exists[\s\S]*octopi doctor/,
    );
  });
});
