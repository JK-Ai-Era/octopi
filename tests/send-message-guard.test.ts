/**
 * send_message 发送链护栏与全链钉（review del-1392f9b4 M2/M1/H1 集成面）：
 * (a) 三闸：停用/未配对/超限拒发且不留出站记录（发送历史与真实尝试一致）；
 * (b) adapter 失败：status:'failed' 留痕 + target 脱敏后上抛；成功：status:'sent' + 归属；
 * (c) 记账失败不掩盖送达（review M1）：不回写 failed、错误语义分明、不重发；
 * (d) message_tool_call → messageToolResult 全链：handleRunHostNotify 登记回执路由 +
 *     fleet replyKey 解配对回源实例（H1 的集成面钉，防 2026-12-11 同形态回归）。
 */

import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { realpath, readFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { Gateway } from '@octopi-agent/gateway/gateway/gateway.js';
import { InMemorySessionStore } from '@octopi-agent/engine/integration/storage/memory.js';
import type { AgentDefinition } from '@octopi-agent/engine/harness/shared/types/agent-definition.js';
import { EndpointRegistry } from '@octopi-agent/engine/harness/activation/notifications/registry.js';
import { EndpointService } from '@octopi-agent/engine/harness/activation/notifications/service.js';
import { OutboundLog } from '@octopi-agent/engine/harness/activation/notifications/outbound-log.js';
import { ReplyLog, newReplyRef } from '@octopi-agent/engine/harness/activation/notifications/reply-log.js';
import { PendingQuestionStore } from '@octopi-agent/engine/harness/activation/notifications/pending-questions.js';
import { DEFAULT_TENANT_ID } from '@octopi-agent/core/types.js';

let dir: string;

beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), 'octopi-send-guard-'));
});

afterEach(() => {
  rmSync(dir, { recursive: true, force: true });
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

type FakeChannels = Map<
  string,
  {
    send: (msg: Record<string, unknown>) => Promise<void | { providerMessageId?: string }>;
    capabilities?: { attachments?: boolean; mentions?: boolean; replyInThread?: boolean };
  }
>;

async function setup(
  adapterSend?: (msg: Record<string, unknown>) => Promise<void | { providerMessageId?: string }>,
) {
  const sessionStore = new InMemorySessionStore();
  const gateway = new Gateway(
    { agents: [makeAgent('assistant')], knowledge: { service: { manageLocal: false } } } as never,
    sessionStore,
  );
  const send = adapterSend ?? vi.fn(async () => undefined);
  const registry = new EndpointRegistry(join(dir, 'notifications'));
  const outboundLog = new OutboundLog(join(dir, 'notifications', 'outbound.jsonl'));
  const endpointService = new EndpointService(registry, async () => undefined);
  const channels: FakeChannels = new Map([['feishu', { send }]]);
  const replyLog = new ReplyLog(join(dir, 'notifications', 'replies.jsonl'));
  const replyPending = new PendingQuestionStore();
  const g = gateway as unknown as {
    endpointRegistry: EndpointRegistry;
    endpointService: EndpointService;
    outboundLog: OutboundLog;
    channels: FakeChannels;
    replyLog: ReplyLog;
    replyPendingQuestions: PendingQuestionStore;
    newReplyRef: () => string;
    applyReplyRouting: (
      msg: Record<string, unknown>,
      sessionKey: string,
      body: string,
    ) => Promise<
      | { outcome: 'consume' }
      | {
          outcome: 'dispatch';
          dispatchSessionId: string;
          overrideAgentId?: string;
          content: string;
          triggerMetadata?: Record<string, unknown>;
          commitReplyLog?: (dispatchOk: boolean) => void;
        }
    >;
    messageToolDeps: () => {
      send: (
        endpointId: string,
        content: string,
        opts: Record<string, unknown>,
      ) => Promise<Record<string, unknown>>;
    };
    conversationSessions: Map<string, string>;
    channelTenants: Map<string, string>;
    jobService?: { get(id: string): { job: Record<string, unknown>; hash: string } | undefined };
    started: boolean;
    runtime: {
      listAgents(): Array<{ agentId: string }>;
      registerAgent(spec: unknown): void;
      hasActiveRun(): boolean;
      dispatch(
        trigger: { agentId?: string; sessionId?: string },
        opts?: unknown,
      ): Promise<{ status: string; results?: unknown[] }>;
    };
    handleInboundMessage(msg: Record<string, unknown>): Promise<void>;
    resolveSessionAgent(
      sessionId: string,
      expectedTenant: string,
    ): Promise<
      | { ok: true; agent: { id: string } }
      | { ok: false; reason: 'no-origin-session' | 'origin-load-failed' | 'tenant-mismatch' }
    >;
    store: {
      save(sessionId: string, data: unknown): Promise<void>;
      load(sessionId: string): Promise<unknown>;
      delete(sessionId: string): Promise<void>;
    };
    sendViaEndpoint: (
      endpointId: string,
      content: string,
      opts: Record<string, unknown>,
    ) => Promise<{ ref: string; providerMessageId?: string }>;
  };
  g.endpointRegistry = registry;
  g.endpointService = endpointService;
  g.outboundLog = outboundLog;
  g.channels = channels;
  g.replyLog = replyLog;
  g.replyPendingQuestions = replyPending;
  g.newReplyRef = newReplyRef;
  // 发送租户闸的缺省发送者（生产工具发送必带 actor 会话，此处播种其存在）。
  // 形状须为合法 SessionData：admission 的实例分配会 store.list() 投影元数据
  await g.store.save('sess-1', {
    id: 'sess-1',
    agentId: 'assistant',
    primaryAgentId: 'assistant',
    messages: [],
    meta: {
      id: 'sess-1',
      agentId: 'assistant',
      tenantId: 'default',
      status: 'idle',
      createdAt: 1,
      lastInteractionAt: 1,
      updatedAt: 1,
    },
    metadata: {},
    tasks: [],
  } as never);
  // 发送租户闸的 job 归属查询面（生产=JobService）：缺省 fake 按 ownership 容缺 default
  g.jobService = { get: (id: string) => ({ job: { id }, hash: 'h' }) };
  return { gateway, g, registry, outboundLog, replyLog, replyPending, send, sessionStore };
}

function addEndpoint(
  registry: EndpointRegistry,
  id: string,
  opts: {
    enabled?: boolean;
    rateLimit?: { perHour?: number; perDay?: number };
    pair?: boolean;
    targetMode?: 'self' | 'peer';
    allowUnattended?: boolean;
  } = {},
): void {
  const created = registry.create({
    id,
    name: '测试端点',
    channel: 'feishu',
    target: 'me@corp.com',
    ...(opts.targetMode === undefined ? {} : { targetMode: opts.targetMode }),
    ...(opts.allowUnattended === undefined ? {} : { allowUnattended: opts.allowUnattended }),
    ...(opts.enabled === undefined ? {} : { enabled: opts.enabled }),
    ...(opts.rateLimit === undefined ? {} : { rateLimit: opts.rateLimit }),
  });
  // 配对只服务 self 目标（§3.1）；peer 创建即授权，且 peer+pairing 是非法状态
  if (opts.pair !== false && (opts.targetMode ?? 'self') === 'self') {
    registry.update(
      id,
      (raw) => ({ ...raw, pairing: { state: 'paired', pairedAt: 1 } }),
      created.hash,
    );
  }
}

/** 取 messageToolDeps（private）：发现面钉走与生产同一实现 */
function messageDeps(g: unknown): {
  listEndpoints(actor: {
    agentId: string;
    sessionId: string;
    unattended?: boolean;
  }): Promise<{ endpoints: Array<Record<string, unknown>>; errors: string[] }>;
} {
  return (
    g as unknown as {
      messageToolDeps(): {
        listEndpoints(actor: {
          agentId: string;
          sessionId: string;
          unattended?: boolean;
        }): Promise<{ endpoints: Array<Record<string, unknown>>; errors: string[] }>;
      };
    }
  ).messageToolDeps();
}

describe('sendViaEndpoint 三闸（review M2a）', () => {
  it('回执 providerMessageId 填进出站记录（回复关联 L1 锚点）；无回执如实缺省', async () => {
    const { g, registry, outboundLog } = await setup(async () => ({ providerMessageId: 'om-x' }));
    addEndpoint(registry, 'endpoint-receipt');
    const entry = await g.sendViaEndpoint('endpoint-receipt', 'hi', { kind: 'tool', sentBySessionId: 'sess-1' });
    expect(entry.providerMessageId).toBe('om-x');
    expect(outboundLog.list({ ref: entry.ref }).entries[0]?.providerMessageId).toBe('om-x');
    // 无回执（void）不编造
    const bare = await setup();
    addEndpoint(bare.registry, 'endpoint-bare');
    const bareEntry = await bare.g.sendViaEndpoint('endpoint-bare', 'hi', { kind: 'tool', sentBySessionId: 'sess-1' });
    expect(bareEntry.providerMessageId).toBeUndefined();
    expect(bare.outboundLog.list({ ref: bareEntry.ref }).entries[0]?.providerMessageId).toBeUndefined();
  });

  it('停用/未配对/超限各自拒发且不留出站记录；allowUnpaired 仅测试发送放行', async () => {
    const { g, registry, outboundLog, send } = await setup();
    // 停用
    addEndpoint(registry, 'endpoint-off', { enabled: false });
    await expect(g.sendViaEndpoint('endpoint-off', 'hi', { kind: 'tool', sentBySessionId: 'sess-1' })).rejects.toThrow(
      /endpoint_disabled/,
    );
    // 未配对（self 目标：配对 = 发送授权）
    addEndpoint(registry, 'endpoint-u', { pair: false });
    await expect(g.sendViaEndpoint('endpoint-u', 'hi', { kind: 'tool', sentBySessionId: 'sess-1' })).rejects.toThrow(
      /endpoint_not_paired/,
    );
    // 限速（perHour=1：首次成功后第二次拒）
    addEndpoint(registry, 'endpoint-r', { rateLimit: { perHour: 1 } });
    await g.sendViaEndpoint('endpoint-r', 'first', { kind: 'tool', sentBySessionId: 'sess-1' });
    await expect(g.sendViaEndpoint('endpoint-r', 'second', { kind: 'tool', sentBySessionId: 'sess-1' })).rejects.toThrow(
      /endpoint_rate_limited/,
    );
    // 被拒的尝试一律不出站记录（历史与真实发送一致），只有成功那 1 条
    expect(outboundLog.list().entries).toHaveLength(1);
    expect(send).toHaveBeenCalledTimes(1);
    // allowUnpaired（测试发送语义：配对前后均可用）放行未配对端点
    await g.sendViaEndpoint('endpoint-u', 'test', { kind: 'test', allowUnpaired: true });
    expect(send).toHaveBeenCalledTimes(2);
    expect(outboundLog.list().entries).toHaveLength(2);
  });

  it('peer 端点：创建即授权——有人在场放行；无人值守未勾 allowUnattended 显式拒（§3.1 拍板 A）', async () => {
    const { g, registry, send } = await setup();
    addEndpoint(registry, 'endpoint-peer', { targetMode: 'peer' });
    addEndpoint(registry, 'endpoint-peer-auto', { targetMode: 'peer', allowUnattended: true });
    // 有人在场的工具发送：无需配对即放（创建即授权）
    await g.sendViaEndpoint('endpoint-peer', 'hi', { kind: 'tool', sentBySessionId: 'sess-1' });
    // 无人值守（job 通知）：未勾自动发送 → 显式拒，绝不静默外发
    await expect(
      g.sendViaEndpoint('endpoint-peer', 'report', { kind: 'job-notify', sentByTaskId: 'job-1' }),
    ).rejects.toThrow(/endpoint_unattended_denied/);
    // 工具发送但 run 无人值守（timer 触发）同拒
    await expect(
      g.sendViaEndpoint('endpoint-peer', 'hi', {
        kind: 'tool',
        sentBySessionId: 'sess-1',
        unattended: true,
      }),
    ).rejects.toThrow(/endpoint_unattended_denied/);
    // 勾了 allowUnattended 的 peer 端点：job 通知放行
    await g.sendViaEndpoint('endpoint-peer-auto', 'report', {
      kind: 'job-notify',
      sentByTaskId: 'job-1',
    });
    expect(send).toHaveBeenCalledTimes(2);
    // 拒绝的两次不留出站记录
    expect(
      (g as unknown as { outboundLog: { list(): { entries: unknown[] } } }).outboundLog.list().entries,
    ).toHaveLength(2);
  });
});

describe('adapter 失败留痕与脱敏（review M2b/L7）', () => {
  it('失败写 status:failed + target 脱敏后上抛；成功写 sent + 归属', async () => {
    const send = vi.fn(async (msg: Record<string, unknown>) => {
      if (msg.content === 'boom') throw new Error('SMTP 550 me@corp.com rejected');
    });
    const { g, registry, outboundLog } = await setup(send);
    addEndpoint(registry, 'endpoint-a');
    await expect(
      g.sendViaEndpoint('endpoint-a', 'boom', { kind: 'tool', sentBySessionId: 'sess-1' }),
    ).rejects.toThrow(/\[target\]/);
    const entry = await g.sendViaEndpoint('endpoint-a', 'ok', {
      kind: 'tool',
      sentBySessionId: 'sess-1',
    });
    expect(entry.ref).toMatch(/^msg-/);
    const { entries } = outboundLog.list();
    expect(entries).toHaveLength(2);
    // 新→旧：sent 在前、failed 在后
    expect(entries[0]?.status).toBe('sent');
    expect(entries[0]?.sentBySessionId).toBe('sess-1');
    expect(entries[1]?.status).toBe('failed');
    expect(entries[1]?.error).toContain('[target]');
    expect(entries[1]?.error).not.toContain('me@corp.com');
  });
});

describe('记账失败不掩盖送达（review M1）', () => {
  it('出站记录失败：错误语义分明（message WAS delivered），不回写 failed、不重发', async () => {
    const send = vi.fn(async () => undefined);
    const { g, registry } = await setup(send);
    addEndpoint(registry, 'endpoint-a');
    (g as unknown as { outboundLog: unknown }).outboundLog = {
      append: () => {
        throw new Error('disk full');
      },
      list: () => ({ entries: [], errors: [] }),
    };
    await expect(g.sendViaEndpoint('endpoint-a', 'hi', { kind: 'tool', sentBySessionId: 'sess-1' })).rejects.toThrow(
      /outbound_log_append_failed \(message WAS delivered\)/,
    );
    expect(send).toHaveBeenCalledTimes(1); // 已送达，绝不因记账失败重发
  });
});

describe('message_tool_call 全链（review M2d/H1 集成面）', () => {
  it('notify 执行 → messageToolResult 经 fleet 回执路由回源实例', async () => {
    const { gateway, registry } = await setup();
    addEndpoint(registry, 'endpoint-a');
    const controls: Array<Record<string, unknown>> = [];
    (gateway as unknown as { fleet: { register: (e: unknown) => void } }).fleet.register({
      record: {
        instanceId: 'seam',
        version: 'self',
        buildRef: 'self',
        port: 0,
        pid: -1,
        state: 'ready',
        startedAt: Date.now(),
        load: { inFlightRuns: 0, queued: 0 },
      },
      backend: {
        startRun: () => {
          throw new Error('seam: startRun not wired in this test seam');
        },
        control: async (op: Record<string, unknown>) => {
          controls.push(op);
          return { ok: true };
        },
        health: async () => ({ mountedAgents: 0, inFlightRuns: 0, retiredRunners: 0 }),
      },
    });
    await (
      gateway as unknown as {
        handleRunHostNotify: (n: Record<string, unknown>, instanceId: string) => Promise<void>;
      }
    ).handleRunHostNotify(
      {
        type: 'message_tool_call',
        callId: 'mc1',
        sessionId: 'sess-1',
        agentId: 'assistant',
        action: 'send',
        args: { endpoint: 'endpoint-a', content: 'hello' },
      },
      'seam',
    );
    // case 内执行腿为 void (async ...)()，回执异步到达——轮询等待（防脆弱定长 sleep）
    for (let i = 0; i < 100 && controls.length === 0; i += 1) {
      await new Promise((r) => setTimeout(r, 5));
    }
    expect(controls).toHaveLength(1);
    expect(controls[0]).toMatchObject({ type: 'messageToolResult', callId: 'mc1' });
    const outcome = (
      controls[0] as { outcome: { ok: boolean; result?: { messageRef?: string } } }
    ).outcome;
    expect(outcome.ok).toBe(true);
    expect(outcome.result?.messageRef).toMatch(/^msg-/);
  });
});

// ─────────────────────────────────────────────────────────────
// applyReplyRouting 集成钉（批 B-2，arch/outbound-messaging.md §3/§5）：
// 真实 Gateway + 真实 ReplyLog/PendingQuestionStore/EndpointRegistry 走裁决消费。
// ─────────────────────────────────────────────────────────────

function msgFixture(over: Record<string, unknown>): Record<string, unknown> {
  return {
    id: 'm-1',
    channel: 'feishu',
    senderId: 'ou_user',
    senderName: '大哥',
    content: '好的',
    conversationId: 'oc_1',
    timestamp: Date.now(),
    ...over,
  };
}

/** 唯一回执的 fake 发送（L1 锚点逐条可辨） */
function sendWithReceipt() {
  let n = 0;
  return vi.fn(async () => ({ providerMessageId: `om-${++n}` }));
}

describe('applyReplyRouting 裁决消费（批 B-2）', () => {
  it('L1 锚点认领 pending：先于端点策略；store answered + 落账 claimed；replyRef 与落账 ref 同源', async () => {
    const { g, replyLog, replyPending } = await setup(sendWithReceipt());
    addEndpoint(g.endpointRegistry, 'endpoint-r', {});
    const sent = await g.sendViaEndpoint('endpoint-r', '问题：选哪个？', { kind: 'tool', sentBySessionId: 'sess-1' });
    const q = replyPending.register({
      channel: 'feishu',
      conversationId: 'oc_1',
      messageRef: sent.ref,
      prompt: '选哪个？',
    });
    const routed = await g.applyReplyRouting(
      // 目标本人（senderId 同端点目标）；非本人会被身份闸拦（见 H2 钉）
      msgFixture({ senderId: 'me@corp.com', replyTo: { messageId: sent.providerMessageId } }),
      'sess-chat',
      '选 A',
    );
    expect(routed).toEqual({ outcome: 'consume' });
    expect(replyPending.get(q.questionId)?.answer).toMatchObject({ content: '选 A', via: 'reply-anchor' });
    const logged = replyLog.list({ includeConsumed: true }).entries;
    expect(logged[0]?.disposition).toBe('claimed');
    expect(logged[0]?.correlation.messageRef).toBe(sent.ref);
    // M3 钉：挂起答案回查的 replyRef 必须就是落账记录的 ref
    expect(replyPending.get(q.questionId)?.answer?.replyRef).toBe(logged[0]?.ref);
  });

  it('inbox 策略：consume 落账（policy-inbox）；trigger 策略：新会话+内容锚点行+metadata.reply', async () => {
    const { g, replyLog } = await setup(sendWithReceipt());
    // inbox 策略（目标本人回复 → 策略拦截进收件箱）
    addEndpoint(g.endpointRegistry, 'endpoint-in', {});
    const s1 = await g.sendViaEndpoint('endpoint-in', '通知 X', { kind: 'tool', sentBySessionId: 'sess-1' });
    const r1 = await g.applyReplyRouting(
      msgFixture({ conversationId: 'me@corp.com', replyTo: { messageId: s1.providerMessageId } }),
      'sess-chat',
      '收到',
    );
    expect(r1).toEqual({ outcome: 'consume' });
    expect(replyLog.list().entries[0]).toMatchObject({ disposition: 'inbox', reason: 'policy-inbox', attribution: 'target' });
    // trigger 策略（job-notify 带任务锚——M6：「来自任务 Y」进锚点行与元数据）
    const created = g.endpointRegistry.create({
      id: 'endpoint-tr',
      name: 'T',
      channel: 'feishu',
      target: 'oc_1',
      replyPolicy: 'trigger',
    });
    g.endpointRegistry.update('endpoint-tr', (raw) => ({ ...raw, pairing: { state: 'paired', pairedAt: 1 } }), created.hash);
    const s2 = await g.sendViaEndpoint('endpoint-tr', '任务结果：42', { kind: 'job-notify', sentByTaskId: 'job-42' });
    const r2 = await g.applyReplyRouting(
      msgFixture({ conversationId: 'oc_1', replyTo: { messageId: s2.providerMessageId } }),
      'sess-chat',
      '太棒了',
    );
    expect(r2.outcome).toBe('dispatch');
    if (r2.outcome !== 'dispatch') throw new Error('unreachable');
    expect(r2.dispatchSessionId).toMatch(/^sess-chat:reply:/); // 新会话，不夺主权键
    expect(r2.content).toContain('任务结果：42'); // 模型可见面：原消息锚点（确定性事实）
    expect(r2.content).toContain('job-42'); // M6：来自任务 Y
    expect(r2.content).toContain('太棒了');
    expect(r2.triggerMetadata?.reply).toMatchObject({ messageRef: s2.ref, endpointId: 'endpoint-tr', sentByTaskId: 'job-42' });
    // M5 钉：dispatch 结果已知才记账——commit 后才出现 triggered
    expect(replyLog.list({ includeConsumed: true }).entries.some((e) => e.disposition === 'triggered')).toBe(false);
    r2.commitReplyLog?.(true);
    expect(replyLog.list({ includeConsumed: true }).entries[0]?.disposition).toBe('triggered');
  });

  it('M5：dispatch 失败不假记 triggered——如实 inbox/trigger-failed 可见', async () => {
    const { g, replyLog } = await setup(sendWithReceipt());
    const created = g.endpointRegistry.create({
      id: 'endpoint-f',
      name: 'F',
      channel: 'feishu',
      target: 'oc_1',
      replyPolicy: 'trigger',
    });
    g.endpointRegistry.update('endpoint-f', (raw) => ({ ...raw, pairing: { state: 'paired', pairedAt: 1 } }), created.hash);
    const s = await g.sendViaEndpoint('endpoint-f', '问：？', { kind: 'tool', sentBySessionId: 'sess-1' });
    const r = await g.applyReplyRouting(
      msgFixture({ conversationId: 'oc_1', replyTo: { messageId: s.providerMessageId } }),
      'sess-chat',
      '答',
    );
    if (r.outcome !== 'dispatch') throw new Error('expected trigger-run');
    r.commitReplyLog?.(false);
    expect(replyLog.list({ includeConsumed: true }).entries[0]).toMatchObject({
      disposition: 'inbox',
      reason: 'trigger-failed',
    });
  });

  it('L3 唯一挂起 auto-attributed：无锚点+对话空闲+恰一个 pending；非本人 → inbox non-target', async () => {
    const { g, replyLog, replyPending } = await setup(sendWithReceipt());
    const q = replyPending.register({ channel: 'feishu', conversationId: 'oc_1', messageRef: 'msg-x', prompt: 'p' });
    // 对话空闲：sessionKey 无历史（InMemorySessionStore 空）
    const routed = await g.applyReplyRouting(msgFixture({}), 'sess-fresh', '就选 B');
    expect(routed).toEqual({ outcome: 'consume' });
    expect(replyPending.get(q.questionId)?.answer).toMatchObject({ via: 'auto-attributed' });
    // M4 钉：L3 认领的归因必须按问题归属对话判（不再恒记 non-target）
    expect(replyLog.list({ includeConsumed: true }).entries[0]).toMatchObject({
      disposition: 'claimed',
      claim: { questionId: q.questionId, via: 'auto-attributed' },
      attribution: 'target',
    });
    // 非目标本人（群成员）+ target-only → inbox 标非本人
    addEndpoint(g.endpointRegistry, 'endpoint-n', {});
    const s = await g.sendViaEndpoint('endpoint-n', '问：？', { kind: 'tool', sentBySessionId: 'sess-1' });
    const r2 = await g.applyReplyRouting(
      msgFixture({
        senderId: 'ou_member',
        metadata: { chatType: 'group' },
        replyTo: { messageId: s.providerMessageId },
      }),
      'sess-fresh',
      '我来答',
    );
    expect(r2).toEqual({ outcome: 'consume' });
    expect(replyLog.list().entries[0]).toMatchObject({ disposition: 'inbox', reason: 'non-target', attribution: 'non-target' });
  });

  it('无锚点无挂起 → passthrough（L2/普通消息走既有消息流）', async () => {
    const { g } = await setup(sendWithReceipt());
    const routed = await g.applyReplyRouting(msgFixture({}), 'sess-chat', '今天天气？');
    expect(routed).toEqual({ outcome: 'dispatch', dispatchSessionId: 'sess-chat', content: '今天天气？' });
  });

  it('resume-origin（批 C）：回复派发回源头会话、会话自己的 agent 续跑；commit 落账 resumed', async () => {
    const { g, replyLog } = await setup(sendWithReceipt());
    const created = g.endpointRegistry.create({
      id: 'endpoint-ro', name: 'R', channel: 'feishu', target: 'me@corp.com',
      replyPolicy: 'resume-origin',
    });
    g.endpointRegistry.update('endpoint-ro', (raw) => ({ ...raw, pairing: { state: 'paired', pairedAt: 1 } }), created.hash);
    await g.store.save('sess-origin', { primaryAgentId: 'assistant', messages: [] });
    const sent = await g.sendViaEndpoint('endpoint-ro', '忙吗？', { kind: 'tool', sentBySessionId: 'sess-origin' });
    const routed = await g.applyReplyRouting(
      msgFixture({ senderId: 'me@corp.com', conversationId: 'me@corp.com', replyTo: { messageId: sent.providerMessageId } }),
      'sess-chat',
      '不忙',
    );
    if (routed.outcome !== 'dispatch') throw new Error('expected dispatch');
    expect(routed.dispatchSessionId).toBe('sess-origin'); // 目标=源头会话，不是"当前"
    expect(routed.overrideAgentId).toBe('assistant'); // 会话自己的 agent 续跑不换脑
    expect(routed.content).toContain('不忙');
    expect((routed.triggerMetadata as { reply?: Record<string, unknown> }).reply).toMatchObject({
      messageRef: sent.ref,
      sentBySessionId: 'sess-origin',
    });
    routed.commitReplyLog?.(true);
    expect(replyLog.list({ includeConsumed: true }).entries[0]).toMatchObject({
      disposition: 'resumed',
      resumeSessionId: 'sess-origin',
    });
  });

  it('resume-origin 账面诚实：dispatch 失败 → resume-failed；源头会话不可寻 → no-origin-session 不复活', async () => {
    const { g, replyLog } = await setup(sendWithReceipt());
    const created = g.endpointRegistry.create({
      id: 'endpoint-ro', name: 'R', channel: 'feishu', target: 'me@corp.com',
      replyPolicy: 'resume-origin',
    });
    g.endpointRegistry.update('endpoint-ro', (raw) => ({ ...raw, pairing: { state: 'paired', pairedAt: 1 } }), created.hash);
    // ① 会话存在但 dispatch 失败：不假记 resumed
    await g.store.save('sess-origin', { primaryAgentId: 'assistant', messages: [] });
    const s1 = await g.sendViaEndpoint('endpoint-ro', '问1', { kind: 'tool', sentBySessionId: 'sess-origin' });
    const r1 = await g.applyReplyRouting(
      msgFixture({ senderId: 'me@corp.com', conversationId: 'me@corp.com', replyTo: { messageId: s1.providerMessageId } }),
      'sess-chat', '答1',
    );
    if (r1.outcome !== 'dispatch') throw new Error('expected dispatch');
    r1.commitReplyLog?.(false);
    expect(replyLog.list({ includeConsumed: true }).entries[0]).toMatchObject({
      disposition: 'inbox', reason: 'resume-failed',
    });
    // ② 发送后源头会话被删 → 显式 no-origin-session，不复活空会话
    await g.store.save('sess-deleted', { primaryAgentId: 'assistant', messages: [] });
    const s2 = await g.sendViaEndpoint('endpoint-ro', '问2', { kind: 'tool', sentBySessionId: 'sess-deleted' });
    await g.store.delete('sess-deleted');
    const r2 = await g.applyReplyRouting(
      msgFixture({ senderId: 'me@corp.com', conversationId: 'me@corp.com', replyTo: { messageId: s2.providerMessageId } }),
      'sess-chat', '答2',
    );
    expect(r2).toEqual({ outcome: 'consume' });
    // list() 新在前——s2 刚落账的条目在 [0]
    expect(replyLog.list({ includeConsumed: true }).entries[0]).toMatchObject({
      disposition: 'inbox', reason: 'no-origin-session',
    });
    // ③ 租户不符（review M3 闸）：发送闸已拦跨租户新发（见「发送租户闸」钉）——
    // 此处直写 OutboundLog 模拟遗留/异源出站记录，验 resume 侧纵深闸不跨租户注入
    await g.store.save('sess-xtenant', { primaryAgentId: 'assistant', tenantId: 'tenant-x', messages: [] });
    g.outboundLog.append({
      ref: 'msg-x3', endpointId: 'endpoint-ro', kind: 'tool', channel: 'feishu',
      conversationId: 'me@corp.com', content: '问3', sentBySessionId: 'sess-xtenant',
      sentAt: 1, status: 'sent', providerMessageId: 'om-x3',
    });
    const r3 = await g.applyReplyRouting(
      msgFixture({ senderId: 'me@corp.com', conversationId: 'me@corp.com', replyTo: { messageId: 'om-x3' } }),
      'sess-chat', '答3',
    );
    expect(r3).toEqual({ outcome: 'consume' });
    expect(replyLog.list({ includeConsumed: true }).entries[0]).toMatchObject({
      disposition: 'inbox', reason: 'tenant-mismatch',
    });
  });

  it('M2 接线钉：handleInboundMessage 全链消费 overrideAgentId（源头 agent 续跑不换脑）', async () => {
    const { g, replyLog } = await setup(sendWithReceipt());
    const created = g.endpointRegistry.create({
      id: 'endpoint-ro', name: 'R', channel: 'feishu', target: 'me@corp.com',
      replyPolicy: 'resume-origin',
    });
    g.endpointRegistry.update('endpoint-ro', (raw) => ({ ...raw, pairing: { state: 'paired', pairedAt: 1 } }), created.hash);
    await g.store.save('sess-origin', { primaryAgentId: 'assistant', messages: [] });
    const sent = await g.sendViaEndpoint('endpoint-ro', '忙吗？', { kind: 'tool', sentBySessionId: 'sess-origin' });
    // fake runtime 记录 dispatch 入参（= dispatchChannelMessage 实际消费的接线面）
    const dispatched: Array<{ agentId?: string; sessionId?: string }> = [];
    g.runtime = {
      listAgents: () => [],
      registerAgent: () => {},
      hasActiveRun: () => false,
      dispatch: async (trigger) => {
        dispatched.push({ agentId: trigger.agentId, sessionId: trigger.sessionId });
        return { status: 'completed', results: [] };
      },
    };
    g.started = true;
    await g.handleInboundMessage(msgFixture({
      senderId: 'me@corp.com', conversationId: 'me@corp.com',
      replyTo: { messageId: sent.providerMessageId },
    }));
    // 接线断言（review M2）：Trigger 走源头会话 + 源头会话自己的 agent，不是对话绑定面
    expect(dispatched).toEqual([{ agentId: 'assistant', sessionId: 'sess-origin' }]);
    expect(replyLog.list({ includeConsumed: true }).entries[0]).toMatchObject({
      disposition: 'resumed', resumeSessionId: 'sess-origin',
    });
  });

  it('resolveSessionAgent fail-closed（review L1/L6）：加载失败区别于缺失；agent 未注册不误配', async () => {
    const { g } = await setup(sendWithReceipt());
    await g.store.save('sess-ghost', { primaryAgentId: 'ghost', messages: [] });
    await g.store.save('sess-ok', { primaryAgentId: 'assistant', messages: [] });
    // agent 未注册 → no-origin-session（不误配给别的 agent）
    expect(await g.resolveSessionAgent('sess-ghost', DEFAULT_TENANT_ID)).toEqual({ ok: false, reason: 'no-origin-session' });
    // 会话缺失 → no-origin-session
    expect(await g.resolveSessionAgent('sess-missing', DEFAULT_TENANT_ID)).toEqual({ ok: false, reason: 'no-origin-session' });
    // 加载失败 → origin-load-failed（review L1：不冒充「会话不存在」）
    const originalLoad = g.store.load.bind(g.store);
    g.store.load = async () => { throw new Error('io'); };
    expect(await g.resolveSessionAgent('sess-ok', DEFAULT_TENANT_ID)).toEqual({ ok: false, reason: 'origin-load-failed' });
    g.store.load = originalLoad;
    // 正常：会话自己的 agent
    expect(await g.resolveSessionAgent('sess-ok', DEFAULT_TENANT_ID)).toMatchObject({ ok: true, agent: { id: 'assistant' } });
  });
});

describe('send_message awaitReply 时序（批 B-3）', () => {
  it('answered：挂起到认领，答案进工具结果槽；发送内容带 L1 引导语', async () => {
    const { g, replyPending, send } = await setup(sendWithReceipt());
    addEndpoint(g.endpointRegistry, 'endpoint-a', {});
    const pendingSend = g.messageToolDeps().send('endpoint-a', '问题：选哪个？', {
      awaitReply: true,
      timeoutMs: 5_000,
      sentBySessionId: 'sess-1',
    });
    // 发送链走完后 messageRef 才回锚（attachMessageRef 在 sendViaEndpoint 返回后）；
    // 租户闸的 load await 使 adapter 调用落在微任务——先等一拍再读 mock
    await new Promise((r) => setTimeout(r, 0));
    // 发送内容带 §6 await 引导语
    expect((vi.mocked(send).mock.calls[0]?.[0] as { content: string }).content).toContain('引用回复此条即可');
    // messageRef 已回锚
    const q = replyPending.pendingFor('feishu', 'me@corp.com')[0]!;
    expect(q.messageRef).toBeTruthy(); // attachMessageRef 已回锚
    replyPending.claim(q.questionId, { content: '选 A', via: 'reply-anchor', replyRef: 'rep-1' });
    expect(await pendingSend).toMatchObject({
      reply: { content: '选 A', via: 'reply-anchor' },
    });
  });

  it('timeout：reply=null + 显式未回复标注（绝不假完成）；挂起翻转不留尸体', async () => {
    const { g, replyPending } = await setup(sendWithReceipt());
    addEndpoint(g.endpointRegistry, 'endpoint-a', {});
    const got = await g.messageToolDeps().send('endpoint-a', '问', { awaitReply: true, timeoutMs: 1, sentBySessionId: 'sess-1' });
    expect(got).toMatchObject({ reply: null, degraded: 'timeout:no_reply' });
    expect(replyPending.pendingFor('feishu', 'me@corp.com')).toEqual([]);
  });

  it('通道忙降级：目标对话在聊（入站活动窗口内）→ 显式 degraded，不挂起不失败', async () => {
    const { g, replyPending } = await setup(sendWithReceipt());
    addEndpoint(g.endpointRegistry, 'endpoint-a', {});
    // 真实判定路径（review M6）：定位映射 + 会话历史活跃（isSovereignActive 单源）
    g.conversationSessions.set('feishu:me@corp.com', 'sess-busy');
    await g.store.save('sess-busy', {
      messages: [{ timestamp: Date.now() }],
    });
    const got = await g.messageToolDeps().send('endpoint-a', '问', { awaitReply: true, timeoutMs: 5_000, sentBySessionId: 'sess-1' });
    expect(got).toMatchObject({ degraded: 'channel_busy:converted_to_inbox' });
    expect('reply' in got).toBe(false);
    expect(replyPending.pendingFor('feishu', 'me@corp.com')).toEqual([]); // 未挂起
  });

  it('单飞冲突降级：同对话已有挂起 → 显式 degraded（消息照发不静默）', async () => {
    const { g, replyPending, send } = await setup(sendWithReceipt());
    addEndpoint(g.endpointRegistry, 'endpoint-a', {});
    const existing = replyPending.register({ channel: 'feishu', conversationId: 'me@corp.com', prompt: '先来的' });
    const got = await g.messageToolDeps().send('endpoint-a', '后来的', { awaitReply: true, timeoutMs: 5_000, sentBySessionId: 'sess-1' });
    expect(got).toMatchObject({ degraded: 'single_flight_conflict:converted_to_inbox' });
    expect(vi.mocked(send).mock.calls).toHaveLength(1); // 消息照发
    // review M6：降级动作不得破坏既有挂起（先到问题仍 pending 可被答）
    expect(replyPending.get(existing.questionId)?.status).toBe('pending');
  });

  it('H1a 钉：答案认领不把对话标忙——认领后紧接第二次 await 不降级（会话历史事实源）', async () => {
    const { g, replyPending } = await setup(sendWithReceipt());
    addEndpoint(g.endpointRegistry, 'endpoint-a', {});
    // 第一次 await + 立即认领（答案不进会话历史）
    const first = g.messageToolDeps().send('endpoint-a', '第一问', { awaitReply: true, timeoutMs: 5_000, sentBySessionId: 'sess-1' });
    await new Promise((r) => setTimeout(r, 0));
    const q1 = replyPending.pendingFor('feishu', 'me@corp.com')[0]!;
    replyPending.claim(q1.questionId, { content: '答一', via: 'reply-anchor', replyRef: 'rep-1' });
    expect(await first).toMatchObject({ reply: { content: '答一' } });
    // 第二次 await：不因刚才的认领被 busy 降级（忙判定看会话历史而非入站流）
    const second = await g.messageToolDeps().send('endpoint-a', '第二问', { awaitReply: true, timeoutMs: 1, sentBySessionId: 'sess-1' });
    expect(second.degraded).toBe('timeout:no_reply'); // 正常挂起并超时，非 busy 降级
  });

  it('发送失败：挂起撤掉（release send-failed）并原样报错，不留等不到答案的挂起', async () => {
    const { g, replyPending } = await setup(async () => {
      throw new Error('adapter_down');
    });
    addEndpoint(g.endpointRegistry, 'endpoint-a', {});
    await expect(
      g.messageToolDeps().send('endpoint-a', '问', { awaitReply: true, timeoutMs: 5_000, sentBySessionId: 'sess-1' }),
    ).rejects.toThrow(/adapter_down/);
    expect(replyPending.pendingFor('feishu', 'me@corp.com')).toEqual([]);
  });
});

describe('list_endpoints 发现面（gateway deps 组合，2026-12-17）', () => {
  /** 端点归属手改（registry.create 归属显式入参是登记后置项，现状只有手改文件路径可带入） */
  const setTenant = (registry: EndpointRegistry, id: string, tenantId: string): void => {
    const rec = registry.read(id)!;
    registry.update(id, (raw) => ({ ...raw, tenantId }), rec.hash);
  };

  it('租户收口（H1/H2 修复钉）：同租户可见、异租户/缺省归属不可见——取源走 SessionData.tenantId 顶层字段', async () => {
    const { g, registry } = await setup();
    await g.store.save('sess-a', { primaryAgentId: 'assistant', tenantId: 'tenant-a', messages: [] });
    addEndpoint(registry, 'endpoint-mine');
    setTenant(registry, 'endpoint-mine', 'tenant-a'); // 真同租户行（不是 create 归一的 default）
    addEndpoint(registry, 'endpoint-x');
    setTenant(registry, 'endpoint-x', 'tenant-x'); // 异租户
    addEndpoint(registry, 'endpoint-default'); // create 归一 default——对 tenant-a 是异租户
    const deps = messageDeps(g);
    const { endpoints } = await deps.listEndpoints({ agentId: 'assistant', sessionId: 'sess-a' });
    const ids = endpoints.map((e) => e.id);
    // 修复前的假绿恰因 actorTenant 被读成 default（meta 投影缺省回落）——同租户行可见、
    // default 行不可见才证明取源是 tenant-a 顶层字段
    expect(ids).toContain('endpoint-mine');
    expect(ids).not.toContain('endpoint-x');
    expect(ids).not.toContain('endpoint-default');
    // PII 口径：发现面绝不回 target 键（send_message 返回面同一红线）
    expect(JSON.stringify(endpoints)).not.toMatch(/"target":/);
    expect(JSON.stringify(endpoints)).not.toContain('me@corp.com');
  });

  it('sendable 派生 = 静态资格面 ∩ 发送租户闸谓词（M2 同源）：enabled/配对/渠道锚各有显式 reason', async () => {
    const { g, registry } = await setup(); // sess-1 = default；渠道锚缺省也是 default（匹配）
    addEndpoint(registry, 'endpoint-ok');
    addEndpoint(registry, 'endpoint-off', { enabled: false });
    addEndpoint(registry, 'endpoint-unpaired', { pair: false });
    const deps = messageDeps(g);
    const { endpoints } = await deps.listEndpoints({ agentId: 'assistant', sessionId: 'sess-1' });
    expect(endpoints).toHaveLength(3);
    const byId = new Map(endpoints.map((e) => [e.id as string, e]));
    expect(byId.get('endpoint-ok')).toMatchObject({ sendable: true });
    expect(byId.get('endpoint-off')).toMatchObject({ sendable: false, reason: 'endpoint_disabled' });
    expect(byId.get('endpoint-unpaired')).toMatchObject({ sendable: false, reason: 'endpoint_not_paired' });
    // 渠道锚失配（M2）：发送闸会 tenant_mismatch 的端点，发现面不报 sendable:true
    (g as unknown as { channelTenants: Map<string, string> }).channelTenants.set('feishu', 'tenant-b');
    const after = await deps.listEndpoints({ agentId: 'assistant', sessionId: 'sess-1' });
    expect(after.endpoints.find((e) => e.id === 'endpoint-ok')).toMatchObject({
      sendable: false,
      reason: 'tenant_mismatch',
    });
  });

  it('sendable 与调用在场性联动（§3.1）：peer 端点有人在场可发、无人值守未勾则显式 reason', async () => {
    const { g, registry } = await setup();
    addEndpoint(registry, 'endpoint-peer', { targetMode: 'peer' });
    addEndpoint(registry, 'endpoint-peer-auto', { targetMode: 'peer', allowUnattended: true });
    const deps = messageDeps(g);
    // 有人在场：创建即授权（peer 不看配对）
    const attended = await deps.listEndpoints({ agentId: 'assistant', sessionId: 'sess-1' });
    const byId = new Map(attended.endpoints.map((e) => [e.id as string, e]));
    expect(byId.get('endpoint-peer')).toMatchObject({
      sendable: true,
      targetMode: 'peer',
      allowUnattended: false,
    });
    expect(byId.get('endpoint-peer-auto')).toMatchObject({ sendable: true });
    // 无人值守：未勾 allowUnattended 显式拒（reason 可行动），勾了的照常可发
    const unattendedView = await deps.listEndpoints({
      agentId: 'assistant',
      sessionId: 'sess-1',
      unattended: true,
    });
    const byId2 = new Map(unattendedView.endpoints.map((e) => [e.id as string, e]));
    expect(byId2.get('endpoint-peer')).toMatchObject({
      sendable: false,
      reason: 'endpoint_unattended_denied',
    });
    expect(byId2.get('endpoint-peer-auto')).toMatchObject({ sendable: true });
  });

  it('坏文件 errors（M1）：只报文件名+固定文案（无绝对路径/配置片段），按缺省归属过租户闸', async () => {
    const { g, registry } = await setup();
    await g.store.save('sess-a', { primaryAgentId: 'assistant', tenantId: 'tenant-a', messages: [] });
    addEndpoint(registry, 'endpoint-ok');
    // 坏文件（解析失败 → 归属不可知 → 缺省 default 户）
    const { writeFileSync } = await import('node:fs');
    const dir = (registry as unknown as { dir: string }).dir;
    writeFileSync(join(dir, 'endpoint-broken.json'), '{ not json');
    const deps = messageDeps(g);
    // default 会话（缺省归属同户）：可见坏文件，但只有文件名+固定文案
    const asDefault = await deps.listEndpoints({ agentId: 'assistant', sessionId: 'sess-1' });
    expect(asDefault.errors).toEqual(['endpoint-broken.json: invalid endpoint file']);
    expect(asDefault.errors.join('\n')).not.toContain(dir); // 绝对路径不出
    // 异租户会话：坏文件 errors 不可见（端点 id 不跨租户泄漏）
    const asTenantA = await deps.listEndpoints({ agentId: 'assistant', sessionId: 'sess-a' });
    expect(asTenantA.errors).toEqual([]);
    // 总数与列表不含坏文件（只上浮 errors，不混入 endpoints；total 由执行器层加）
    expect(asDefault.endpoints).toHaveLength(1);
  });
});

describe('发送租户闸（OP-MSG-1 残留收口，2026-12-17）', () => {
  it('跨租户拒发：A 租户会话不得借 default 渠道 bot 发信（tenant_mismatch，不出站记录）', async () => {
    const { g, registry, outboundLog, send } = await setup();
    addEndpoint(registry, 'endpoint-a');
    await g.store.save('sess-x', { primaryAgentId: 'assistant', tenantId: 'tenant-x', messages: [] });
    await expect(
      g.sendViaEndpoint('endpoint-a', 'hi', { kind: 'tool', sentBySessionId: 'sess-x' }),
    ).rejects.toThrow(/tenant_mismatch/);
    expect(outboundLog.list().entries).toHaveLength(0); // 拒发即无发送历史
    expect(send).not.toHaveBeenCalled();
  });

  it('同租户放行（渠道锚 == 会话租户）；归属不可判 fail-closed；test 发送宿主豁免', async () => {
    const { g, registry, outboundLog, send } = await setup();
    addEndpoint(registry, 'endpoint-a');
    await g.store.save('sess-x', { primaryAgentId: 'assistant', tenantId: 'tenant-x', messages: [] });
    // 同租户：锚定 tenant-x 后放行
    g.channelTenants.set('feishu', 'tenant-x');
    await g.sendViaEndpoint('endpoint-a', 'hi', { kind: 'tool', sentBySessionId: 'sess-x' });
    expect(outboundLog.list().entries).toHaveLength(1);
    // 归属不可判（无 session/task 归属）→ fail-closed 拒发，不放行不猜
    await expect(g.sendViaEndpoint('endpoint-a', 'hi', { kind: 'tool' })).rejects.toThrow(
      /sender_tenant_unknown/,
    );
    // 测试发送是宿主操作（WebUI 认证面已过）——豁免，无需归属
    await g.sendViaEndpoint('endpoint-a', 'test', { kind: 'test', allowUnpaired: true });
    expect(send).toHaveBeenCalledTimes(2);
    expect(outboundLog.list().entries).toHaveLength(2);
  });

  it('job 通知按任务归属判（ownership 容缺 default）：tenant-x 任务不得借 default 渠道', async () => {
    const { g, registry, outboundLog } = await setup();
    addEndpoint(registry, 'endpoint-a');
    g.jobService = {
      get: (id: string) =>
        id === 'job-x' ? { job: { id, tenantId: 'tenant-x' }, hash: 'h' } : { job: { id }, hash: 'h' },
    };
    // 任务归属 tenant-x vs 渠道锚 default → 拒
    await expect(
      g.sendViaEndpoint('endpoint-a', 'n', { kind: 'job-notify', sentByTaskId: 'job-x' }),
    ).rejects.toThrow(/tenant_mismatch/);
    // 任务容缺 default（ownership 读侧语义）→ 放行
    await g.sendViaEndpoint('endpoint-a', 'n', { kind: 'job-notify', sentByTaskId: 'job-d' });
    expect(outboundLog.list().entries).toHaveLength(1);
  });

  it('归属不可判三分支全钉（review M4）：job 无记录 / 会话读取失败分账；test 豁免含跨租户锚', async () => {
    const { g, registry, outboundLog, send } = await setup();
    addEndpoint(registry, 'endpoint-a');
    // job 查无记录 → sender_tenant_unknown（缺失），不放行不猜
    g.jobService = { get: () => undefined };
    await expect(
      g.sendViaEndpoint('endpoint-a', 'n', { kind: 'job-notify', sentByTaskId: 'job-gone' }),
    ).rejects.toThrow(/sender_tenant_unknown/);
    // 会话读取失败 → sender_tenant_unavailable（review M3：不冒充「不存在」）
    const originalLoad = g.store.load.bind(g.store);
    g.store.load = async () => { throw new Error('io'); };
    await expect(
      g.sendViaEndpoint('endpoint-a', 'n', { kind: 'tool', sentBySessionId: 'sess-1' }),
    ).rejects.toThrow(/sender_tenant_unavailable/);
    g.store.load = originalLoad;
    // test 豁免覆盖第二语义：锚定 tenant-x（与任何调用方不符）仍放行——豁免整个闸
    g.channelTenants.set('feishu', 'tenant-x');
    await g.sendViaEndpoint('endpoint-a', 'test', { kind: 'test', allowUnpaired: true });
    expect(send).toHaveBeenCalledTimes(1);
    expect(outboundLog.list().entries).toHaveLength(1);
    // 全部拒发分支零出站记录（拒发即无发送历史）
  });

  it('工具入参无法伪造 kind（review M4 关键不变量）：deps().send 恒以 kind=tool 进出站记录', async () => {
    const { g, registry, outboundLog } = await setup();
    addEndpoint(registry, 'endpoint-a');
    // 即便调用面塞入 kind/sentByTaskId（类型外字段），出站记录仍为 tool——kind 由
    // messageToolDeps 硬编码（gateway.ts），工具入参 schema（tools.ts）根本不含该参数
    await g.messageToolDeps().send('endpoint-a', 'x', {
      sentBySessionId: 'sess-1',
      kind: 'test',
      sentByTaskId: 'job-x',
    } as never);
    expect(outboundLog.list().entries[0]?.kind).toBe('tool');
  });

  it('闸拒发时 await 挂起无泄漏（review M4）：归属闸在发送前抛错，不留等不到答案的挂起', async () => {
    const { g, replyPending } = await setup();
    addEndpoint(g.endpointRegistry, 'endpoint-a', {});
    await expect(
      g.messageToolDeps().send('endpoint-a', '问', {
        awaitReply: true, timeoutMs: 5_000, sentBySessionId: 'sess-gone',
      }),
    ).rejects.toThrow(/sender_tenant_unknown/);
    expect(replyPending.pendingFor('feishu', 'me@corp.com')).toEqual([]);
  });

  it('双 DEFAULT 常量漂移哨兵（review L4）：core 与 ownership 的缺省租户键必须同值', async () => {
    const { DEFAULT_TENANT_ID: ownershipDefault } = await import(
      '@octopi-agent/engine/harness/activation/ownership.js'
    );
    expect(DEFAULT_TENANT_ID).toBe(ownershipDefault);
  });
});

describe('send_message attachments（宿主路径策略 + 能力闸 + 审计）', () => {
  async function withWorkspace() {
    const received: Array<Record<string, unknown>> = [];
    const harness = await setup(async (msg) => {
      received.push(msg);
    });
    const ws = join(dir, 'ws');
    mkdirSync(ws, { recursive: true });
    writeFileSync(join(ws, 'report.md'), 'hello');
    writeFileSync(join(ws, 'chart.png'), Buffer.from([0x89, 0x50, 0x4e, 0x47, 1, 2, 3, 4]));
    writeFileSync(join(ws, '.env'), 'SECRET=1');
    writeFileSync(join(dir, 'outside.txt'), 'nope');
    // 生产由 gateway.agents 提供；测试注入同名映射
    (harness.g as unknown as { agents: Map<string, unknown> }).agents = new Map([
      ['assistant', { workspace: ws }],
    ]);
    harness.g.channels.set('feishu', {
      send: harness.send,
      capabilities: { attachments: true, mentions: true },
    });
    addEndpoint(harness.registry, 'endpoint-att');
    return { ...harness, received, ws };
  }

  it('send_message 结构化 mentions：能力闸 fail-loud + 合法透传为 ChannelMention', async () => {
    const { g, received, outboundLog } = await withWorkspace();
    const got = await g.messageToolDeps().send('endpoint-att', 'hi', {
      agentId: 'assistant',
      sentBySessionId: 'sess-1',
      mentions: ['ou_a', 'ou_b'],
    });
    expect(got.ref).toMatch(/^msg-/);
    expect(received[0]?.mentions).toEqual([{ id: 'ou_a' }, { id: 'ou_b' }]);
    expect(outboundLog.list().entries).toHaveLength(1);
    // 未声明 mentions 能力的渠道 fail-loud，不发不记
    g.channels.set('feishu', { send: g.channels.get('feishu')!.send, capabilities: { attachments: true } });
    await expect(
      g.messageToolDeps().send('endpoint-att', 'hi', {
        agentId: 'assistant',
        sentBySessionId: 'sess-1',
        mentions: ['ou_a'],
      }),
    ).rejects.toThrow(/mentions_unsupported/);
    expect(received).toHaveLength(1);
    expect(outboundLog.list().entries).toHaveLength(1);
  });

  it('send_message 附件：校验→绝对路径→adapter.send（含元数据）+ 出站审计（不含路径）', async () => {
    const { g, outboundLog, received, ws } = await withWorkspace();
    const got = await g.messageToolDeps().send('endpoint-att', '见附件', {
      agentId: 'assistant',
      sentBySessionId: 'sess-1',
      attachments: ['report.md', 'chart.png'],
    });
    expect(got.ref).toMatch(/^msg-/);
    expect(received).toHaveLength(1);
    expect(received[0]?.attachments).toEqual([
      {
        path: await realpath(join(ws, 'report.md')),
        name: 'report.md',
        mime: 'text/markdown',
        kind: 'file',
        sizeBytes: 5,
      },
      {
        path: await realpath(join(ws, 'chart.png')),
        name: 'chart.png',
        mime: 'image/png',
        kind: 'image',
        sizeBytes: 8,
      },
    ]);
    const entry = outboundLog.list().entries[0];
    expect(entry?.attachments).toEqual([
      { name: 'report.md', mime: 'text/markdown', sizeBytes: 5, kind: 'file' },
      { name: 'chart.png', mime: 'image/png', sizeBytes: 8, kind: 'image' },
    ]);
    expect(JSON.stringify(entry)).not.toContain(ws);
  });

  it('越界 / 敏感文件 / 不存在 fail-loud（attachment_rejected），不发不记', async () => {
    const { g, outboundLog, received } = await withWorkspace();
    await expect(
      g.messageToolDeps().send('endpoint-att', 'x', {
        agentId: 'assistant',
        sentBySessionId: 'sess-1',
        attachments: [join(dir, 'outside.txt')],
      }),
    ).rejects.toThrow(/attachment_rejected.*PATH_FORBIDDEN/);
    await expect(
      g.messageToolDeps().send('endpoint-att', 'x', {
        agentId: 'assistant',
        sentBySessionId: 'sess-1',
        attachments: ['.env'],
      }),
    ).rejects.toThrow(/attachment_rejected.*SENSITIVE_PATH/);
    await expect(
      g.messageToolDeps().send('endpoint-att', 'x', {
        agentId: 'assistant',
        sentBySessionId: 'sess-1',
        attachments: ['missing.md'],
      }),
    ).rejects.toThrow(/attachment_rejected.*file not found/);
    expect(received).toHaveLength(0);
    expect(outboundLog.list().entries).toHaveLength(0);
  });

  it('adapter 未声明 capabilities.attachments → attachments_unsupported（绝不静默丢附件）', async () => {
    const { g, outboundLog, received } = await withWorkspace();
    g.channels.set('feishu', {
      send: async (msg) => {
        received.push(msg);
      },
    });
    await expect(
      g.messageToolDeps().send('endpoint-att', 'x', {
        agentId: 'assistant',
        sentBySessionId: 'sess-1',
        attachments: ['report.md'],
      }),
    ).rejects.toThrow(/attachments_unsupported/);
    expect(received).toHaveLength(0);
    expect(outboundLog.list().entries).toHaveLength(0);
  });

  it('附件缺 agent/session 上下文 → attachments_requires_agent_context（不猜根）', async () => {
    const { g, received } = await withWorkspace();
    await expect(
      g.messageToolDeps().send('endpoint-att', 'x', {
        sentBySessionId: '',
        attachments: ['report.md'],
      }),
    ).rejects.toThrow(/attachments_requires_agent_context/);
    expect(received).toHaveLength(0);
  });

  it('入站附件收编：插件中转文件 → 会话附件区（同一附件根，宿主水合/只读/回发闭环）', async () => {
    const { g } = await withWorkspace();
    const prevHome = process.env.OCTOPI_HOME;
    process.env.OCTOPI_HOME = join(dir, 'octopi-home');
    try {
      const pluginInbound = join(dir, 'octopi-home', 'plugin-state', 'feishu', 'inbound');
      mkdirSync(pluginInbound, { recursive: true });
      const src = join(pluginInbound, 'shot.png');
      const bytes = Buffer.from([0x89, 0x50, 0x4e, 0x47, 9, 8, 7, 6]);
      writeFileSync(src, bytes);
      const refs = await (
        g as unknown as {
          adoptInboundAttachments: (
            sessionId: string,
            raw: unknown,
          ) => Promise<Array<{ id: string; name: string; path: string; kind?: string }>>;
        }
      ).adoptInboundAttachments('sess-in', [
        {
          id: 'feishu:fk',
          name: 'shot.png',
          mime: 'image/png',
          sizeBytes: bytes.length,
          path: src,
          kind: 'image',
        },
        { id: 'feishu:missing', name: 'ghost.png', path: join(pluginInbound, 'missing.png'), kind: 'image' },
      ]);
      expect(refs).toHaveLength(2);
      const adopted = refs[0]!;
      expect(adopted.id).not.toBe('feishu:fk');
      expect(adopted.path).toContain(join('sessions', 'sess-in', 'attachments'));
      expect(adopted.kind).toBe('image');
      expect(await readFile(adopted.path)).toEqual(bytes);
      // 宿主是复制不是搬移：插件中转文件原样保留（由插件保留期清理）
      expect(await readFile(src)).toEqual(bytes);
      // 单条失败保留原 ref（不丢消息上的附件信息；水合阶段会显式标注原因）
      expect(refs[1]?.path).toBe(join(pluginInbound, 'missing.png'));
    } finally {
      if (prevHome === undefined) delete process.env.OCTOPI_HOME;
      else process.env.OCTOPI_HOME = prevHome;
    }
  });
});
