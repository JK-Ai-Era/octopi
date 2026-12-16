/**
 * send_message 发送链护栏与全链钉（review del-1392f9b4 M2/M1/H1 集成面）：
 * (a) 三闸：停用/未配对/超限拒发且不留出站记录（发送历史与真实尝试一致）；
 * (b) adapter 失败：status:'failed' 留痕 + target 脱敏后上抛；成功：status:'sent' + 归属；
 * (c) 记账失败不掩盖送达（review M1）：不回写 failed、错误语义分明、不重发；
 * (d) message_tool_call → messageToolResult 全链：handleRunHostNotify 登记回执路由 +
 *     fleet replyKey 解配对回源实例（H1 的集成面钉，防 2026-12-11 同形态回归）。
 */

import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { Gateway } from '@octopi-agent/gateway/gateway/gateway.js';
import { InMemorySessionStore } from '@octopi-agent/engine/integration/storage/memory.js';
import type { AgentDefinition } from '@octopi-agent/engine/harness/shared/types/agent-definition.js';
import { EndpointRegistry } from '@octopi-agent/engine/harness/activation/notifications/registry.js';
import { EndpointService } from '@octopi-agent/engine/harness/activation/notifications/service.js';
import { OutboundLog } from '@octopi-agent/engine/harness/activation/notifications/outbound-log.js';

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
  { send: (msg: Record<string, unknown>) => Promise<void | { providerMessageId?: string }> }
>;

function setup(
  adapterSend?: (msg: Record<string, unknown>) => Promise<void | { providerMessageId?: string }>,
) {
  const gateway = new Gateway(
    { agents: [makeAgent('assistant')], knowledge: { service: { manageLocal: false } } } as never,
    new InMemorySessionStore(),
  );
  const send = adapterSend ?? vi.fn(async () => undefined);
  const registry = new EndpointRegistry(join(dir, 'notifications'));
  const outboundLog = new OutboundLog(join(dir, 'notifications', 'outbound.jsonl'));
  const endpointService = new EndpointService(registry, async () => undefined);
  const channels: FakeChannels = new Map([['feishu', { send }]]);
  const g = gateway as unknown as {
    endpointRegistry: EndpointRegistry;
    endpointService: EndpointService;
    outboundLog: OutboundLog;
    channels: FakeChannels;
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
  return { gateway, g, registry, outboundLog, send };
}

function addEndpoint(
  registry: EndpointRegistry,
  id: string,
  opts: {
    enabled?: boolean;
    rateLimit?: { perHour?: number; perDay?: number };
    pair?: boolean;
  } = {},
): void {
  const created = registry.create({
    id,
    name: '测试端点',
    channel: 'feishu',
    target: 'me@corp.com',
    ...(opts.enabled === undefined ? {} : { enabled: opts.enabled }),
    ...(opts.rateLimit === undefined ? {} : { rateLimit: opts.rateLimit }),
  });
  if (opts.pair !== false) {
    registry.update(
      id,
      (raw) => ({ ...raw, pairing: { state: 'paired', pairedAt: 1 } }),
      created.hash,
    );
  }
}

describe('sendViaEndpoint 三闸（review M2a）', () => {
  it('回执 providerMessageId 填进出站记录（回复关联 L1 锚点）；无回执如实缺省', async () => {
    const { g, registry, outboundLog } = setup(async () => ({ providerMessageId: 'om-x' }));
    addEndpoint(registry, 'endpoint-receipt');
    const entry = await g.sendViaEndpoint('endpoint-receipt', 'hi', { kind: 'tool' });
    expect(entry.providerMessageId).toBe('om-x');
    expect(outboundLog.list({ ref: entry.ref }).entries[0]?.providerMessageId).toBe('om-x');
    // 无回执（void）不编造
    const bare = setup();
    addEndpoint(bare.registry, 'endpoint-bare');
    const bareEntry = await bare.g.sendViaEndpoint('endpoint-bare', 'hi', { kind: 'tool' });
    expect(bareEntry.providerMessageId).toBeUndefined();
    expect(bare.outboundLog.list({ ref: bareEntry.ref }).entries[0]?.providerMessageId).toBeUndefined();
  });

  it('停用/未配对/超限各自拒发且不留出站记录；allowUnpaired 仅测试发送放行', async () => {
    const { g, registry, outboundLog, send } = setup();
    // 停用
    addEndpoint(registry, 'endpoint-off', { enabled: false });
    await expect(g.sendViaEndpoint('endpoint-off', 'hi', { kind: 'tool' })).rejects.toThrow(
      /endpoint_disabled/,
    );
    // 未配对（配对 = 发送授权）
    addEndpoint(registry, 'endpoint-u', { pair: false });
    await expect(g.sendViaEndpoint('endpoint-u', 'hi', { kind: 'tool' })).rejects.toThrow(
      /endpoint_unpaired/,
    );
    // 限速（perHour=1：首次成功后第二次拒）
    addEndpoint(registry, 'endpoint-r', { rateLimit: { perHour: 1 } });
    await g.sendViaEndpoint('endpoint-r', 'first', { kind: 'tool' });
    await expect(g.sendViaEndpoint('endpoint-r', 'second', { kind: 'tool' })).rejects.toThrow(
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
});

describe('adapter 失败留痕与脱敏（review M2b/L7）', () => {
  it('失败写 status:failed + target 脱敏后上抛；成功写 sent + 归属', async () => {
    const send = vi.fn(async (msg: Record<string, unknown>) => {
      if (msg.content === 'boom') throw new Error('SMTP 550 me@corp.com rejected');
    });
    const { g, registry, outboundLog } = setup(send);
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
    const { g, registry } = setup(send);
    addEndpoint(registry, 'endpoint-a');
    (g as unknown as { outboundLog: unknown }).outboundLog = {
      append: () => {
        throw new Error('disk full');
      },
      list: () => ({ entries: [], errors: [] }),
    };
    await expect(g.sendViaEndpoint('endpoint-a', 'hi', { kind: 'tool' })).rejects.toThrow(
      /outbound_log_append_failed \(message WAS delivered\)/,
    );
    expect(send).toHaveBeenCalledTimes(1); // 已送达，绝不因记账失败重发
  });
});

describe('message_tool_call 全链（review M2d/H1 集成面）', () => {
  it('notify 执行 → messageToolResult 经 fleet 回执路由回源实例', async () => {
    const { gateway, registry } = setup();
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
