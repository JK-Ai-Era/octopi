/**
 * 出站消息面（arch/outbound-messaging.md，批 A 发送面）：
 * ① 端点 replyPolicy/acceptReplyFrom 校验归一（三值全量生效，批 C）；
 * ② OutboundLog 出站记录（messageRef 锚点 + 发送历史，损坏行 fail-loud）；
 * ③ send_message 执行器（executeMessageToolAction 入参闸 + 结果形状）。
 */

import { appendFileSync, mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { EndpointRegistry } from '@octopi-agent/engine/harness/activation/notifications/registry.js';
import { EndpointService } from '@octopi-agent/engine/harness/activation/notifications/service.js';
import {
  EndpointValidationError,
  validateEndpointDefinition,
} from '@octopi-agent/engine/harness/activation/notifications/types.js';
import { OutboundLog } from '@octopi-agent/engine/harness/activation/notifications/outbound-log.js';
import {
  createMessageToolDefinitions,
  executeMessageToolAction,
} from '@octopi-agent/engine/harness/activation/notifications/tools.js';

let dir: string;

beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), 'octopi-outbound-msg-'));
});

afterEach(() => {
  rmSync(dir, { recursive: true, force: true });
});

const BASE_RAW = { name: '日报→我', channel: 'email-work', target: 'me@corp.com' };

describe('端点 replyPolicy/acceptReplyFrom 校验归一', () => {
  it('缺省归一为显式 inbox / target-only（手改文件读回不漂移）', () => {
    const ep = validateEndpointDefinition({ ...BASE_RAW }, 'endpoint-a', 1);
    expect(ep.replyPolicy).toBe('inbox');
    expect(ep.acceptReplyFrom).toBe('target-only');
  });

  it('显式 trigger / anyone 保留', () => {
    const ep = validateEndpointDefinition(
      { ...BASE_RAW, replyPolicy: 'trigger', acceptReplyFrom: 'anyone' },
      'endpoint-a',
      1,
    );
    expect(ep.replyPolicy).toBe('trigger');
    expect(ep.acceptReplyFrom).toBe('anyone');
  });

  it('resume-origin 已放行（批 C，v2 重开）——归一保留不回落', () => {
    const ep = validateEndpointDefinition(
      { ...BASE_RAW, replyPolicy: 'resume-origin' },
      'endpoint-a',
      1,
    );
    expect(ep.replyPolicy).toBe('resume-origin');
  });

  it('非法值拒（fail-loud）', () => {
    expect(() =>
      validateEndpointDefinition({ ...BASE_RAW, replyPolicy: 'fax' }, 'endpoint-a', 1),
    ).toThrow(/replyPolicy must be/);
    expect(() =>
      validateEndpointDefinition({ ...BASE_RAW, acceptReplyFrom: 'friends' }, 'endpoint-a', 1),
    ).toThrow(/acceptReplyFrom must be/);
  });
});

describe('EndpointService.update 白名单含 replyPolicy/acceptReplyFrom', () => {
  it('可经更新面改写并落盘回环；未知键仍 fail-loud 拒', () => {
    const registry = new EndpointRegistry(join(dir, 'notifications'));
    const created = registry.create({ id: 'endpoint-a', name: 'A', channel: 'feishu', target: 'oc_1' });
    registry.update('endpoint-a', (raw) => ({ ...raw, pairing: { state: 'paired', pairedAt: 1 } }), created.hash);
    const service = new EndpointService(registry, async () => undefined);
    const updated = service.update('endpoint-a', { replyPolicy: 'trigger', acceptReplyFrom: 'anyone' });
    expect(updated.endpoint.replyPolicy).toBe('trigger');
    expect(updated.endpoint.acceptReplyFrom).toBe('anyone');
    expect(() => service.update('endpoint-a', { pairing: { state: 'paired' } } as never)).toThrow(
      /not updatable/,
    );
  });
});

describe('OutboundLog 出站记录', () => {
  it('append 生成 ref/sentAt，list 新→旧读回', () => {
    const log = new OutboundLog(join(dir, 'outbound.jsonl'));
    const a = log.append({
      endpointId: 'endpoint-a',
      kind: 'tool',
      channel: 'feishu',
      conversationId: 'oc_1',
      content: '第一条',
      status: 'sent',
    });
    const b = log.append({
      endpointId: 'endpoint-b',
      kind: 'job-notify',
      channel: 'email',
      conversationId: 'me@corp.com',
      content: '第二条',
      status: 'failed',
      error: 'boom',
    });
    expect(a.ref).toMatch(/^msg-/);
    expect(a.sentAt).toBeGreaterThan(0);
    const { entries, errors } = log.list();
    expect(errors).toEqual([]);
    expect(entries.map((e) => e.ref)).toEqual([b.ref, a.ref]);
    expect(entries[0]?.error).toBe('boom');
  });

  it('list 过滤（endpointId/ref/kind）；损坏行进 errors 不静默吞', () => {
    const log = new OutboundLog(join(dir, 'outbound.jsonl'));
    log.append({
      endpointId: 'endpoint-a',
      kind: 'tool',
      channel: 'feishu',
      conversationId: 'oc_1',
      content: 'x',
      status: 'sent',
    });
    const kept = log.append({
      endpointId: 'endpoint-b',
      kind: 'test',
      channel: 'email',
      conversationId: 'me@corp.com',
      content: 'y',
      status: 'sent',
    });
    expect(log.list({ endpointId: 'endpoint-b' }).entries).toHaveLength(1);
    expect(log.list({ ref: kept.ref }).entries).toHaveLength(1);
    expect(log.list({ kind: 'tool' }).entries).toHaveLength(1);
    appendFileSync(join(dir, 'outbound.jsonl'), '{broken json\n');
    const after = log.list();
    expect(after.entries).toHaveLength(2);
    expect(after.errors).toHaveLength(1);
  });
});

describe('executeMessageToolAction（send_message 执行器）', () => {
  const actor = { agentId: 'default', sessionId: 'sess-1' };
  const emptyRead = async () => ({ replies: [], errors: [] as string[] });
  const emptyList = async () => ({ endpoints: [], errors: [] as string[] });

  it('成功：返回 { messageRef, delivered }，deps 收到 trim 后入参+归属', async () => {
    const send = vi.fn(async (endpointId: string, content: string, opts: { sentBySessionId?: string }) => {
      expect(endpointId).toBe('endpoint-a');
      expect(content).toBe('你好');
      expect(opts.sentBySessionId).toBe('sess-1');
      return { ref: 'msg-123' };
    });
    const result = (await executeMessageToolAction(
      'send',
      { endpoint: '  endpoint-a  ', content: '你好' },
      actor,
      { send, readReplies: emptyRead, listEndpoints: emptyList },
    )) as { messageRef: string; delivered: boolean };
    expect(result).toEqual({ messageRef: 'msg-123', delivered: true });
  });

  it('入参闸：缺 endpoint/content 或空串 fail-loud', async () => {
    const send = vi.fn(async () => ({ ref: 'x' }));
    await expect(executeMessageToolAction('send', { content: 'hi' }, actor, { send, readReplies: emptyRead, listEndpoints: emptyList })).rejects.toThrow(
      /endpoint is required/,
    );
    await expect(
      executeMessageToolAction('send', { endpoint: ' ', content: 'hi' }, actor, { send, readReplies: emptyRead, listEndpoints: emptyList }),
    ).rejects.toThrow(/endpoint is required/);
    await expect(
      executeMessageToolAction('send', { endpoint: 'endpoint-a', content: '' }, actor, { send, readReplies: emptyRead, listEndpoints: emptyList }),
    ).rejects.toThrow(/content is required/);
    expect(send).not.toHaveBeenCalled();
  });

  it('空 sessionId fail-loud（messageRef 归属不可静默丢，review L4）', async () => {
    const send = vi.fn(async () => ({ ref: 'x' }));
    await expect(
      executeMessageToolAction(
        'send',
        { endpoint: 'endpoint-a', content: 'hi' },
        { agentId: 'a', sessionId: '' },
        { send, readReplies: emptyRead, listEndpoints: emptyList },
      ),
    ).rejects.toThrow(/missing sessionId/);
    expect(send).not.toHaveBeenCalled();
  });

  it('非法 action 拒；发送链错误原样上抛（不吞不假成功）', async () => {
    await expect(
      executeMessageToolAction('delete' as never, {}, actor, {
        send: async () => ({ ref: 'x' }),
        readReplies: emptyRead, listEndpoints: emptyList,
      }),
    ).rejects.toThrow(/message_tool_invalid_action/);
    await expect(
      executeMessageToolAction('send', { endpoint: 'endpoint-a', content: 'hi' }, actor, {
        send: async () => {
          throw new Error('endpoint_unpaired: x');
        },
        readReplies: emptyRead, listEndpoints: emptyList,
      }),
    ).rejects.toThrow(/endpoint_unpaired/);
  });

  it('unattended 随 actor 透传给 deps.send（peer 端点 allowUnattended 授权闸的判据输入）', async () => {
    const send = vi.fn(async () => ({ ref: 'msg-0' }));
    const deps = { send, readReplies: emptyRead, listEndpoints: emptyList };
    await executeMessageToolAction(
      'send',
      { endpoint: 'endpoint-a', content: 'hi' },
      { ...actor, unattended: true },
      deps,
    );
    expect((send.mock.calls[0] as unknown[] | undefined)?.[2]).toMatchObject({
      sentBySessionId: actor.sessionId,
      unattended: true,
    });
    // 有人在场（缺省）不带该键——不放大语义，仅显式透传
    await executeMessageToolAction('send', { endpoint: 'endpoint-a', content: 'hi' }, actor, deps);
    expect((send.mock.calls[1] as unknown[] | undefined)?.[2]).toMatchObject({
      sentBySessionId: actor.sessionId,
    });
    expect((send.mock.calls[1] as unknown[] | undefined)?.[2]).not.toHaveProperty('unattended');
  });

  it('send await：结果面透传 reply/degraded（B-3 语义面）', async () => {
    const send = vi.fn(async () => ({ ref: 'msg-1', reply: { content: 'A', via: 'reply-anchor' as const } }));
    const got = (await executeMessageToolAction(
      'send',
      { endpoint: 'endpoint-a', content: 'hi', awaitReply: true },
      actor,
      { send, readReplies: emptyRead, listEndpoints: emptyList },
    )) as Record<string, unknown>;
    expect(got).toEqual({ messageRef: 'msg-1', delivered: true, reply: { content: 'A', via: 'reply-anchor' } });
    expect((send.mock.calls[0] as unknown[] | undefined)?.[2]).toMatchObject({ awaitReply: true });
    // 超时面：reply:null + 显式标注（绝不假完成）
    const timeoutSend = vi.fn(async () => ({ ref: 'msg-2', reply: null, degraded: 'timeout:no_reply' as const }));
    const timed = (await executeMessageToolAction(
      'send',
      { endpoint: 'endpoint-a', content: 'hi', awaitReply: true, timeout: 1000 },
      actor,
      { send: timeoutSend, readReplies: emptyRead, listEndpoints: emptyList },
    )) as Record<string, unknown>;
    expect(timed).toEqual({ messageRef: 'msg-2', delivered: true, reply: null, degraded: 'timeout:no_reply' });
    expect((timeoutSend.mock.calls[0] as unknown[] | undefined)?.[2]).toMatchObject({ timeoutMs: 1000 });
  });

  it('send await 参数闸（B-3）：awaitReply 只认布尔、timeout 只认正有限数且 ≤1h', async () => {
    const send = vi.fn(async () => ({ ref: 'x' }));
    const deps = { send, readReplies: emptyRead, listEndpoints: emptyList };
    await expect(executeMessageToolAction('send', { endpoint: 'e', content: 'c', awaitReply: 'true' }, actor, deps)).rejects.toThrow(/awaitReply/);
    await expect(executeMessageToolAction('send', { endpoint: 'e', content: 'c', timeout: -1 }, actor, deps)).rejects.toThrow(/timeout/);
    await expect(executeMessageToolAction('send', { endpoint: 'e', content: 'c', timeout: Number.POSITIVE_INFINITY }, actor, deps)).rejects.toThrow(/timeout/);
    // review L5：timeout 无 awaitReply = 无意义组合——显式拒绝，不静默作废
    await expect(executeMessageToolAction('send', { endpoint: 'e', content: 'c', timeout: 1000 }, actor, deps)).rejects.toThrow(/requires awaitReply/);
    await expect(executeMessageToolAction('send', { endpoint: 'e', content: 'c', awaitReply: true, timeout: 3_600_001 }, actor, deps)).rejects.toThrow(/1h/);
    expect(send).not.toHaveBeenCalled();
  });

  it('attachments：数组 trim 后透传给 deps.send（带 agentId），结果回附件数', async () => {
    const send = vi.fn(async () => ({ ref: 'msg-att' }));
    const got = (await executeMessageToolAction(
      'send',
      { endpoint: 'endpoint-a', content: '报告见附件', attachments: [' report.md ', 'out/chart.png'] },
      actor,
      { send, readReplies: emptyRead, listEndpoints: emptyList },
    )) as Record<string, unknown>;
    expect(got).toEqual({ messageRef: 'msg-att', delivered: true, attachments: 2 });
    expect((send.mock.calls[0] as unknown[] | undefined)?.[2]).toMatchObject({
      sentBySessionId: 'sess-1',
      agentId: 'default',
      attachments: ['report.md', 'out/chart.png'],
    });
  });

  it('attachments：非数组 / 空数组 / 非字符串项 / 超上限 fail-loud（不调 deps.send）', async () => {
    const send = vi.fn(async () => ({ ref: 'x' }));
    const deps = { send, readReplies: emptyRead, listEndpoints: emptyList };
    await expect(
      executeMessageToolAction('send', { endpoint: 'e', content: 'c', attachments: 'a.md' }, actor, deps),
    ).rejects.toThrow(/attachments must be an array/);
    await expect(
      executeMessageToolAction('send', { endpoint: 'e', content: 'c', attachments: [] }, actor, deps),
    ).rejects.toThrow(/must not be empty/);
    await expect(
      executeMessageToolAction('send', { endpoint: 'e', content: 'c', attachments: ['ok.md', 7] }, actor, deps),
    ).rejects.toThrow(/attachments\[1\]/);
    await expect(
      executeMessageToolAction('send', { endpoint: 'e', content: 'c', attachments: ['  '] }, actor, deps),
    ).rejects.toThrow(/attachments\[0\]/);
    await expect(
      executeMessageToolAction(
        'send',
        { endpoint: 'e', content: 'c', attachments: Array.from({ length: 11 }, (_, i) => `f${i}.md`) },
        actor,
        deps,
      ),
    ).rejects.toThrow(/at most 10/);
    expect(send).not.toHaveBeenCalled();
  });

  it('mentions：校验（非数组/空/非字符串/超上限）fail-loud；合法数组透传并回传数量', async () => {
    const send = vi.fn(async () => ({ ref: 'msg-m' }));
    const deps = { send, readReplies: emptyRead, listEndpoints: emptyList };
    await expect(
      executeMessageToolAction('send', { endpoint: 'e', content: 'c', mentions: 'ou_a' }, actor, deps),
    ).rejects.toThrow(/mentions must be an array/);
    await expect(
      executeMessageToolAction('send', { endpoint: 'e', content: 'c', mentions: [] }, actor, deps),
    ).rejects.toThrow(/mentions must not be empty/);
    await expect(
      executeMessageToolAction('send', { endpoint: 'e', content: 'c', mentions: ['ou_a', ''] }, actor, deps),
    ).rejects.toThrow(/mentions\[1\]/);
    await expect(
      executeMessageToolAction(
        'send',
        { endpoint: 'e', content: 'c', mentions: Array.from({ length: 21 }, (_, i) => `u${i}`) },
        actor,
        deps,
      ),
    ).rejects.toThrow(/at most 20/);
    expect(send).not.toHaveBeenCalled();
    const got = (await executeMessageToolAction(
      'send',
      { endpoint: 'e', content: 'c', mentions: [' ou_a ', 'ou_b'] },
      actor,
      deps,
    )) as Record<string, unknown>;
    expect(got).toEqual({ messageRef: 'msg-m', delivered: true, mentions: 2 });
    expect((send.mock.calls[0] as unknown[] | undefined)?.[2]).toMatchObject({ mentions: ['ou_a', 'ou_b'] });
  });

  it('read_replies：过滤参数透传 + 返回 { replies, total, errors }', async () => {
    const readReplies = vi.fn(async (filter: Record<string, unknown>) => {
      expect(filter).toEqual({ ref: 'msg-1', endpointId: 'e1', includeConsumed: true, limit: 5 });
      return { replies: [{ ref: 'rep-1' }], errors: ['corrupt line 3 skipped'] };
    }) as unknown as import('../packages/engine/src/harness/activation/notifications/tools.js').MessageToolDeps['readReplies'];
    const got = (await executeMessageToolAction(
      'read_replies',
      { ref: ' msg-1 ', endpointId: ' e1 ', includeConsumed: true, limit: 5 },
      actor,
      { send: async () => ({ ref: 'x' }), readReplies, listEndpoints: emptyList },
    )) as { replies: unknown[]; total: number; errors: string[] };
    // errors 随行上浮（review L2：损坏行不静默吞）
    expect(got).toEqual({ replies: [{ ref: 'rep-1' }], total: 1, errors: ['corrupt line 3 skipped'] });
  });

  it('read_replies：入参闸（非法 ref/endpointId/limit/includeConsumed fail-loud，不透传半吊子过滤）', async () => {
    const readReplies = vi.fn(async () => ({ replies: [], errors: [] }));
    const deps = { send: async () => ({ ref: 'x' }), readReplies, listEndpoints: emptyList };
    await expect(executeMessageToolAction('read_replies', { ref: '  ' }, actor, deps)).rejects.toThrow(/ref/);
    await expect(executeMessageToolAction('read_replies', { endpointId: 7 }, actor, deps)).rejects.toThrow(/endpointId/);
    await expect(executeMessageToolAction('read_replies', { limit: 0 }, actor, deps)).rejects.toThrow(/limit/);
    await expect(executeMessageToolAction('read_replies', { limit: 1.5 }, actor, deps)).rejects.toThrow(/limit/);
    // review L3："true"/1 不静默当 false——布尔语义只认布尔
    await expect(executeMessageToolAction('read_replies', { includeConsumed: 'true' }, actor, deps)).rejects.toThrow(/includeConsumed/);
    await expect(executeMessageToolAction('read_replies', { includeConsumed: 1 }, actor, deps)).rejects.toThrow(/includeConsumed/);
    expect(readReplies).not.toHaveBeenCalled();
  });

  it('createMessageToolDefinitions：消息工具族三件（list_endpoints/send_message/read_replies），handler 经 bridge', async () => {
    const call = vi.fn(async () => ({ messageRef: 'm1', delivered: true }));
    const tools = createMessageToolDefinitions({ call });
    expect(tools.map((t) => t.definition.name)).toEqual(['list_endpoints', 'send_message', 'read_replies']);
    const tool = tools.find((t) => t.definition.name === 'send_message')!;
    expect(tool.definition.parameters.endpoint?.required).toBe(true);
    // list_endpoints 零参面（发现用）
    expect(tools.find((t) => t.definition.name === 'list_endpoints')!.definition.parameters).toEqual({});
    expect(tool.definition.parameters.content?.required).toBe(true);
    const result = await tool.handler({ endpoint: 'endpoint-a', content: 'hi' }, {} as never);
    expect(result).toEqual({ messageRef: 'm1', delivered: true });
    expect(call).toHaveBeenCalledWith('send', { endpoint: 'endpoint-a', content: 'hi' }, expect.anything());
    // read_replies 也经同一桥（action 词位区分）
    await tools.find((t) => t.definition.name === 'read_replies')!.handler({ ref: 'msg-1' }, {} as never);
    expect(call).toHaveBeenCalledWith('read_replies', { ref: 'msg-1' }, expect.anything());
    // list_endpoints 同桥零参面（handler 经 bridge 发 ('list_endpoints', {})）
    await tools.find((t) => t.definition.name === 'list_endpoints')!.handler({}, {} as never);
    expect(call).toHaveBeenCalledWith('list_endpoints', {}, expect.anything());
  });
});

describe('registry.create 穿透新字段（review H2 钉）', () => {
  it('create 带 replyPolicy/acceptReplyFrom 落盘读回保留（含 resume-origin 三值）', () => {
    const registry = new EndpointRegistry(join(dir, 'notifications-create'));
    const created = registry.create({
      id: 'endpoint-a',
      name: 'A',
      channel: 'feishu',
      target: 'oc_1',
      replyPolicy: 'trigger',
      acceptReplyFrom: 'anyone',
    });
    expect(created.endpoint.replyPolicy).toBe('trigger');
    expect(created.endpoint.acceptReplyFrom).toBe('anyone');
    // 落盘面读回同样保留——create raw 未丢字段（曾静默回落默认值，review H2）
    expect(registry.read('endpoint-a')?.endpoint.replyPolicy).toBe('trigger');
    expect(registry.read('endpoint-a')?.endpoint.acceptReplyFrom).toBe('anyone');
    // resume-origin：create 面放行（批 C）并原样保留，绝不静默回落 inbox
    const resumed = registry.create({
      id: 'endpoint-b',
      name: 'B',
      channel: 'feishu',
      target: 'oc_2',
      replyPolicy: 'resume-origin',
    });
    expect(resumed.endpoint.replyPolicy).toBe('resume-origin');
    expect(registry.read('endpoint-b')?.endpoint.replyPolicy).toBe('resume-origin');
  });
});

describe('list_endpoints 端点发现面（工具补缺，2026-12-17 大哥提）', () => {
  const actor = { agentId: 'default', sessionId: 'sess-1' };

  it('执行器：零参调用转 deps.listEndpoints，返回 { endpoints, total, errors }', async () => {
    const listEndpoints = vi.fn(async () => ({
      endpoints: [
        {
          id: 'endpoint-a',
          name: 'A',
          channel: 'weixin189',
          enabled: true,
          targetMode: 'self' as const,
          allowUnattended: false,
          pairing: { state: 'paired' as const },
          replyPolicy: 'inbox' as const,
          acceptReplyFrom: 'target-only' as const,
          sendable: true,
        },
      ],
      errors: ['bad.json: corrupt'],
    }));
    const got = (await executeMessageToolAction('list_endpoints', {}, actor, {
      send: vi.fn(),
      readReplies: async () => ({ replies: [], errors: [] }),
      listEndpoints,
    })) as { endpoints: unknown[]; total: number; errors: string[] };
    expect(got.total).toBe(1);
    expect(got.errors).toEqual(['bad.json: corrupt']);
    expect(listEndpoints).toHaveBeenCalledWith(actor);
    // PII 契约面在 gateway 组合钉（send-message-guard）按真实投影断言——
    // engine 层 mock 返回形状由本用例构造，此处断言键级无 target 属同义反复，不重复钉
  });

  it('入参闸：零参面拒收任何入参（模型误解形状时 fail-loud 纠正）', async () => {
    const listEndpoints = vi.fn(async () => ({ endpoints: [], errors: [] }));
    const deps = {
      send: vi.fn(),
      readReplies: async () => ({ replies: [], errors: [] }),
      listEndpoints,
    };
    await expect(
      executeMessageToolAction('list_endpoints', { channel: 'weixin' }, actor, deps),
    ).rejects.toThrow(/no arguments accepted \(got: channel\)/);
    // 非对象入参同样拒（review L1：Object.keys(42) 静默空键被当合法零参的窗口封死）
    await expect(executeMessageToolAction('list_endpoints', 42 as never, actor, deps)).rejects.toThrow(
      /non-object/,
    );
    await expect(
      executeMessageToolAction('list_endpoints', ['x'] as never, actor, deps),
    ).rejects.toThrow(/non-object/);
    expect(listEndpoints).not.toHaveBeenCalled();
  });
});
