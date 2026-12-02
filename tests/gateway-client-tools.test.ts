/**
 * Client Tool Host（Gateway 侧）— pending / 路由 / resolve
 */

import { describe, it, expect, vi } from 'vitest';
import { makeToolContext } from './helpers/tool-context.js';
import { ClientToolRegistry, ClientStreamTransport } from '@octopi-agent/engine/harness/extension/plugin-ecosystem/client-tools/index.js';
import type {
  ClientToolDescriptor,
} from '@octopi-agent/engine/harness/extension/plugin-ecosystem/client-tools/index.js';
import type { RegisteredTool as CoreRegisteredTool } from '@octopi-agent/core/types/tools.js';
import { ClientToolHost } from '@octopi-agent/gateway/gateway/client-tools-host.js';
import type { ClientToolHostDeps } from '@octopi-agent/gateway/gateway/client-tools-host.js';

const noteForm: ClientToolDescriptor = {
  name: 'note_form',
  description: 'Form on client returns value.',
  parameters: { title: { type: 'string', description: 'title', required: true } },
  interaction: 'ui',
  resultKinds: ['value'],
};

const photoCapture: ClientToolDescriptor = {
  name: 'photo_capture',
  description: 'Capture photo asset.',
  parameters: { purpose: { type: 'string', description: 'purpose', required: true } },
  interaction: 'device',
  device: { class: 'sensor', sensitivity: 'sensitive', consent: 'strict' },
  resultKinds: ['asset'],
};

function makeHost() {
  const registry = new ClientToolRegistry();
  const registered: CoreRegisteredTool[] = [];
  const unregistered: string[] = [];
  const agentOps: unknown[] = [];
  const events: Array<{ sessionId: string; type: string; data: Record<string, unknown> }> = [];

  const host = new ClientToolHost({
    registry,
    registerGlobalTool: (tool) => {
      registered.push(tool);
    },
    unregisterGlobalTool: (name) => {
      unregistered.push(name);
    },
    syncAgentTools: (ops) => {
      agentOps.push(ops);
    },
    emitSessionEvent: (sessionId, event) => {
      events.push({ sessionId, type: event.type, data: event.data });
    },
    makeCallId: () => 'ctc_test1',
    defaultTimeoutMs: 5_000,
  });

  return { host, registry, registered, unregistered, agentOps, events };
}

describe('ClientToolHost', () => {
  it('installs tools on register; unregister keeps the tool installed (tool surface is sticky)', () => {
    const { host, registered, unregistered, agentOps } = makeHost();
    const r1 = host.registerClientTools({
      sessionId: 's1',
      clientInstanceId: 'web-1',
      descriptors: [noteForm],
    });
    expect(r1.toolNames).toEqual(['note_form']);
    expect(registered.map((t) => t.definition.name)).toEqual(['note_form']);
    expect(agentOps.length).toBe(1);

    const r2 = host.unregisterClientTools({ sessionId: 's1', clientInstanceId: 'web-1' });
    // 会话级能力面确实少了一个 provider（UI 事件依据）
    expect(r2.removedNames).toEqual(['note_form']);
    // 但工具面不卸载：`tools` 位于缓存前缀最前，增删会让整段历史前缀失效（方案 A）。
    // 第二拍是空 ops 的纯可见性刷新，不是 remove。
    expect(unregistered).toEqual([]);
    expect(agentOps.length).toBe(2);
    expect(agentOps[1]).toEqual([]);
    expect(host.visibilitySnapshot().installed).toEqual(['note_form']);
  });

  it('emits client_tools.changed with session-level added/removed names', () => {
    const { host, events } = makeHost();
    host.registerClientTools({
      sessionId: 's1',
      clientInstanceId: 'web-1',
      descriptors: [noteForm],
    });
    const reg = events.find((e) => e.type === 'client_tools.changed');
    expect(reg?.data.addedNames).toEqual(['note_form']);
    expect(reg?.data.toolNames).toEqual(['note_form']);
    expect(reg?.data.removedNames).toEqual([]);

    host.registerClientTools({
      sessionId: 's1',
      clientInstanceId: 'web-2',
      descriptors: [photoCapture],
    });
    const reg2 = events.filter((e) => e.type === 'client_tools.changed').at(-1);
    expect(reg2?.data.addedNames).toEqual(['photo_capture']);

    host.unregisterClientTools({ sessionId: 's1', clientInstanceId: 'web-1' });
    const unreg = events.filter((e) => e.type === 'client_tools.changed').at(-1);
    expect(unreg?.data.removedNames).toEqual(['note_form']);
    expect(unreg?.data.toolNames).toEqual(['photo_capture']);
  });

  it('工具面粘滞：会话见过即保留可见性，liveness 抖动不改变 tools schema（方案 A）', () => {
    const { host } = makeHost();
    const filter = host.createVisibilityFilter();
    // 未安装 = 不是客户端工具（谓词对非客户端工具恒放行；此处工具本就不在列表里）
    expect(filter('s1', 'note_form')).toBe(true);

    host.registerClientTools({ sessionId: 's1', clientInstanceId: 'web-1', descriptors: [noteForm] });
    expect(filter('s1', 'note_form')).toBe(true);
    const before = host.visibilitySnapshot();
    expect(before.installed).toEqual(['note_form']);
    expect(before.everLive).toEqual([{ sessionId: 's1', toolName: 'note_form' }]);

    // provider 掉线（切换会话/关标签页）——可见性**不变**
    host.unregisterClientTools({ sessionId: 's1', clientInstanceId: 'web-1' });
    expect(filter('s1', 'note_form')).toBe(true);
    const after = host.visibilitySnapshot();
    expect(after.installed).toEqual(['note_form']);
    expect(after.live).toEqual([]);
    expect(after.everLive).toEqual([{ sessionId: 's1', toolName: 'note_form' }]);
    // 其他会话仍未见过 → 恒不可见（粘滞 ≠ 全放行）
    expect(filter('s2', 'note_form')).toBe(false);

    // 重新上线：工具面完全不变，前缀缓存不受影响
    host.registerClientTools({ sessionId: 's1', clientInstanceId: 'web-1', descriptors: [noteForm] });
    const again = host.visibilitySnapshot();
    expect(again.installed).toEqual(['note_form']);
    expect(again.everLive).toEqual([{ sessionId: 's1', toolName: 'note_form' }]);
  });

  it('可见性周期刷新无条件续期（内容未变也必须推，否则 TTL 到期整批消失）', () => {
    vi.useFakeTimers();
    try {
      const { host, agentOps } = makeHost();
      host.registerClientTools({ sessionId: 's1', clientInstanceId: 'web-1', descriptors: [noteForm] });
      const baseline = agentOps.length;
      host.startVisibilityRefresh();
      // 稳态（内容无变化）连推两拍
      vi.advanceTimersByTime(90_000);
      expect(agentOps.length).toBeGreaterThan(baseline);
      expect(agentOps.at(-1)).toEqual([]); // 空 ops = 纯可见性刷
      host.stopVisibilityRefresh();
    } finally {
      vi.useRealTimers();
    }
  });

  it('does not emit client_tools.changed when re-registering same tools', () => {
    const { host, events } = makeHost();
    host.registerClientTools({
      sessionId: 's1',
      clientInstanceId: 'web-1',
      descriptors: [noteForm],
    });
    const before = events.filter((e) => e.type === 'client_tools.changed').length;
    host.registerClientTools({
      sessionId: 's1',
      clientInstanceId: 'web-1',
      descriptors: [noteForm],
    });
    const after = events.filter((e) => e.type === 'client_tools.changed').length;
    expect(after).toBe(before);
  });

  it('does not failover when original call is sensitive even if alt is public', async () => {
    const { host, registered } = makeHost();
    const sensitiveForm: ClientToolDescriptor = {
      name: 'note_form',
      description: 'sensitive variant',
      parameters: {
        title: { type: 'string', description: 't', required: true },
        purpose: { type: 'string', description: 'why', required: true },
      },
      interaction: 'device',
      device: { class: 'sensor', sensitivity: 'sensitive', consent: 'strict' },
      resultKinds: ['value'],
    };
    host.registerClientTools({
      sessionId: 's1',
      clientInstanceId: 'web-1',
      descriptors: [sensitiveForm],
    });
    // 解析会钉 web-1（唯一 sensitive）
    const tool = registered.find((t) => t.definition.name === 'note_form')!;
    const p = tool.handler(
      { title: 'x', purpose: 'demo' },
      makeToolContext({ sessionId: 's1', agentId: 'a1' }),
    );
    await Promise.resolve();
    const call = host.listSessionCalls('s1')[0]!;
    expect(call.sensitivity).toBe('sensitive');

    // 同名 public 端加入后再掉线原端 —— 不得换到 public
    host.registerClientTools({
      sessionId: 's1',
      clientInstanceId: 'web-2',
      descriptors: [noteForm],
    });
    host.unregisterClientTools({ sessionId: 's1', clientInstanceId: 'web-1' });
    const after = host.getCall(call.id)!;
    expect(after.state).toBe('failed');
    expect(after.outcome).toMatchObject({ status: 'error', reason: 'client_unavailable' });
    await expect(p).resolves.toMatchObject({ error: 'client_unavailable' });
  });

  it('stamps call.processing from descriptor and resolve may override', async () => {
    const { host, registered } = makeHost();
    host.registerClientTools({
      sessionId: 's1',
      clientInstanceId: 'web-1',
      descriptors: [{ ...noteForm, name: 'ocr_local', processing: 'local' }],
    });
    const tool = registered.find((t) => t.definition.name === 'ocr_local')!;
    const p = tool.handler(
      { title: 'x' },
      makeToolContext({ sessionId: 's1', agentId: 'a1' }),
    );
    await Promise.resolve();
    const call = host.listSessionCalls('s1')[0]!;
    expect(call.processing).toBe('local');
    host.resolveCall(call.id, {
      status: 'ok',
      result: { kind: 'value', data: { text: 'ok' } },
      processing: 'local',
    });
    await p;
    expect(host.getCall(call.id)?.processing).toBe('local');
  });

  it('fails over pending non-sensitive call when target unregisters', async () => {
    const { host, registered, events } = makeHost();
    host.registerClientTools({
      sessionId: 's1',
      clientInstanceId: 'web-1',
      descriptors: [noteForm],
    });
    host.registerClientTools({
      sessionId: 's1',
      clientInstanceId: 'web-2',
      descriptors: [noteForm],
    });
    host.heartbeat({ sessionId: 's1', clientInstanceId: 'web-2', now: Date.now() + 1_000 });
    const tool = registered.find((t) => t.definition.name === 'note_form')!;
    const p = tool.handler(
      { title: 'x' },
      makeToolContext({ sessionId: 's1', agentId: 'a1' }),
    );
    await Promise.resolve();
    const call = host.listSessionCalls('s1')[0]!;
    expect(call.targetClientInstanceId).toBe('web-2');

    host.unregisterClientTools({ sessionId: 's1', clientInstanceId: 'web-2' });
    const after = host.getCall(call.id)!;
    expect(after.state).toBe('pending');
    expect(after.targetClientInstanceId).toBe('web-1');
    expect(
      events.some((e) => e.type === 'client_tool.pending' && e.data.reason === 'failover'),
    ).toBe(true);

    host.resolveCall(call.id, {
      status: 'ok',
      result: { kind: 'value', data: { ok: true } },
    });
    await p;
  });

  it('does not fail over sensitive tool when target unregisters', async () => {
    const { host, registered } = makeHost();
    host.registerClientTools({
      sessionId: 's1',
      clientInstanceId: 'ios-1',
      descriptors: [photoCapture],
    });
    host.registerClientTools({
      sessionId: 's1',
      clientInstanceId: 'ios-2',
      descriptors: [photoCapture],
    });
    // sensitive 多候选 invoke 直接失败；改为钉一家再测掉线
    host.unregisterClientTools({ sessionId: 's1', clientInstanceId: 'ios-2' });
    const tool = registered.find((t) => t.definition.name === 'photo_capture')!;
    const p = tool.handler(
      { purpose: 'scan' },
      makeToolContext({ sessionId: 's1', agentId: 'a1' }),
    );
    await Promise.resolve();
    const call = host.listSessionCalls('s1')[0]!;
    host.unregisterClientTools({ sessionId: 's1', clientInstanceId: 'ios-1' });
    const after = host.getCall(call.id)!;
    expect(after.state).toBe('failed');
    expect(after.outcome).toMatchObject({ status: 'error', reason: 'client_unavailable' });
    await expect(p).resolves.toMatchObject({ error: 'client_unavailable' });
  });

  it('installs stream domain tools when descriptor.stream is set', async () => {
    const events: Array<{ type: string; data: Record<string, unknown> }> = [];
    const registry = new ClientToolRegistry();
    const transport = new ClientStreamTransport({
      emitEvent: (e) => events.push({ type: e.type, data: e.data }),
      defaultMaxDurationMs: 0,
      makeStreamId: () => 'cs_watch1',
    });
    const registered: CoreRegisteredTool[] = [];
    const host = new ClientToolHost({
      registry,
      streamTransport: transport,
      registerGlobalTool: (tool) => registered.push(tool),
      unregisterGlobalTool: () => {},
      syncAgentTools: () => {},
      emitSessionEvent: () => {},
    });
    host.registerClientTools({
      sessionId: 's1',
      clientInstanceId: 'web-1',
      descriptors: [
        {
          name: 'page_metrics_watch',
          description: 'watch page metrics',
          parameters: {},
          interaction: 'silent',
          resultKinds: ['value'],
          stream: { direction: 'source', handleKey: 'watchId' },
        },
      ],
    });
    const tool = registered.find((t) => t.definition.name === 'page_metrics_watch')!;
    const out = (await tool.handler({}, makeToolContext({ sessionId: 's1', agentId: 'a1' }))) as {
      kind: string;
      data: Record<string, unknown>;
    };
    expect(out.kind).toBe('value');
    expect(out.data.watchId).toBe('cs_watch1');
    expect(events.some((e) => e.type === 'client_stream.opened')).toBe(true);
  });

  it('invoke routes to client and resolve completes waiter', async () => {
    const { host, registered, events } = makeHost();
    host.registerClientTools({
      sessionId: 's1',
      clientInstanceId: 'web-1',
      descriptors: [noteForm],
    });

    const tool = registered[0]!;
    const invokePromise = tool.handler(
      { title: 'hello' },
      makeToolContext({ sessionId: 's1', agentId: 'a1' }),
    );

    // pending 事件已广播
    await Promise.resolve();
    expect(events.some((e) => e.type === 'client_tool.pending')).toBe(true);

    const calls = host.listSessionCalls('s1');
    expect(calls).toHaveLength(1);
    expect(calls[0]!.name).toBe('note_form');
    expect(calls[0]!.targetClientInstanceId).toBe('web-1');

    const resolved = host.resolveCall(calls[0]!.id, {
      status: 'ok',
      result: { kind: 'value', data: { title: 'hello', body: 'x' } },
    }, 'user-1');
    expect(resolved?.state).toBe('succeeded');
    expect(resolved?.completedByPrincipalId).toBe('user-1');

    const out = (await invokePromise) as { kind: string; data: unknown };
    expect(out.kind).toBe('value');
    expect(out.data).toEqual({ title: 'hello', body: 'x' });
    expect(events.some((e) => e.type === 'client_tool.resolved')).toBe(true);
    expect(host.listSessionCalls('s1')).toHaveLength(0);
  });

  it('rejects sensitive tool when two clients provide it', async () => {
    const { host, registered } = makeHost();
    host.registerClientTools({
      sessionId: 's1',
      clientInstanceId: 'a',
      descriptors: [photoCapture],
    });
    host.registerClientTools({
      sessionId: 's1',
      clientInstanceId: 'b',
      descriptors: [photoCapture],
    });

    // 两个 provider 时不应 install 两次同名；handler 仍一个
    const tool = registered.find((t) => t.definition.name === 'photo_capture');
    expect(tool).toBeTruthy();
    const out = (await tool!.handler(
      { purpose: 'scan' },
      makeToolContext({ sessionId: 's1', agentId: 'a1' }),
    )) as { error: string; hint?: string };
    expect(out.error).toBe('unsupported');
    expect(out.hint).toMatch(/sensitive/);
  });

  it('cancelSessionCalls wakes pending with cancelled', async () => {
    const { host, registered } = makeHost();
    host.registerClientTools({
      sessionId: 's1',
      clientInstanceId: 'web-1',
      descriptors: [noteForm],
    });
    const tool = registered[0]!;
    const p = tool.handler({ title: 't' }, makeToolContext({ sessionId: 's1', agentId: 'a1' }));
    await Promise.resolve();
    host.cancelSessionCalls('s1');
    const out = (await p) as { error: string };
    expect(out.error).toBe('cancelled');
  });

  it('unregister while pending fails call with client_unavailable', async () => {
    const { host, registered } = makeHost();
    host.registerClientTools({
      sessionId: 's1',
      clientInstanceId: 'web-1',
      descriptors: [noteForm],
    });
    const tool = registered[0]!;
    const p = tool.handler({ title: 't' }, makeToolContext({ sessionId: 's1', agentId: 'a1' }));
    await Promise.resolve();
    host.unregisterClientTools({ sessionId: 's1', clientInstanceId: 'web-1' });
    const out = (await p) as { error: string };
    expect(out.error).toBe('client_unavailable');
  });

  it('keeps the shared tool registered for every session once installed (sticky surface)', () => {
    const { host, registered, unregistered } = makeHost();
    host.registerClientTools({
      sessionId: 's1',
      clientInstanceId: 'web-1',
      descriptors: [noteForm],
    });
    host.registerClientTools({
      sessionId: 's2',
      clientInstanceId: 'web-2',
      descriptors: [noteForm],
    });
    expect(registered.filter((t) => t.definition.name === 'note_form')).toHaveLength(1);

    // 逐个下线：会话级能力面各自减少，但工具面（全局 tool 列表）始终不卸载
    const r = host.unregisterClientTools({ sessionId: 's1', clientInstanceId: 'web-1' });
    expect(r.removedNames).toEqual(['note_form']);
    expect(unregistered).toEqual([]);

    const r2 = host.unregisterClientTools({ sessionId: 's2', clientInstanceId: 'web-2' });
    expect(r2.removedNames).toEqual(['note_form']);
    expect(unregistered).toEqual([]);
    expect(host.visibilitySnapshot().installed).toEqual(['note_form']);
  });

  it('host abortSignal cancels pending call', async () => {
    const { host, registered } = makeHost();
    host.registerClientTools({
      sessionId: 's1',
      clientInstanceId: 'web-1',
      descriptors: [noteForm],
    });
    const ac = new AbortController();
    const tool = registered[0]!;
    const p = tool.handler(
      { title: 't' },
      makeToolContext({ sessionId: 's1', agentId: 'a1', abortSignal: ac.signal }),
    );
    await Promise.resolve();
    expect(host.listSessionCalls('s1')).toHaveLength(1);
    ac.abort();
    const out = (await p) as { error: string };
    expect(out.error).toBe('cancelled');
    expect(host.listSessionCalls('s1')).toHaveLength(0);
  });

  it('persists terminal call and keeps it in recent list', async () => {
    const registry = new ClientToolRegistry();
    const persisted: Array<{ id: string; state: string }> = [];
    const host = new ClientToolHost({
      registry,
      registerGlobalTool: () => {},
      unregisterGlobalTool: () => {},
      syncAgentTools: () => {},
      emitSessionEvent: () => {},
      persistCall: (call) => {
        persisted.push({ id: call.id, state: call.state });
      },
      makeCallId: () => 'ctc_persist1',
      defaultTimeoutMs: 5_000,
    });
    host.registerClientTools({
      sessionId: 's1',
      clientInstanceId: 'web-1',
      descriptors: [noteForm],
    });
    const tool = host.createInvoker();
    const invokeP = tool(
      {
        name: 'note_form',
        args: { title: 't' },
        sessionId: 's1',
        agentId: 'a1',
        callId: 'ctc_persist1',
        ttlAt: Date.now() + 5_000,
      },
      makeToolContext({ sessionId: 's1', agentId: 'a1' }),
    );
    await Promise.resolve();
    host.resolveCall('ctc_persist1', {
      status: 'ok',
      result: { kind: 'value', data: { ok: true } },
    });
    await invokeP;
    expect(persisted).toEqual([{ id: 'ctc_persist1', state: 'succeeded' }]);
    const recent = host.listRecentTerminalCalls('s1');
    expect(recent).toHaveLength(1);
    expect(recent[0]!.id).toBe('ctc_persist1');
  });
});

describe('ClientToolHost send_file delivery', () => {
  const sendFile: ClientToolDescriptor = {
    name: 'send_file',
    description: 'Release a gateway file for the user.',
    parameters: {
      path: { type: 'string', description: 'path', required: true },
      title: { type: 'string', description: 'title' },
      purpose: { type: 'string', description: 'purpose' },
    },
    interaction: 'ui',
    resultKinds: ['value'],
    processing: 'server',
  };

  function makeSendFileHost(releaseFile: ClientToolHostDeps['releaseFile']) {
    const registry = new ClientToolRegistry();
    const events: Array<{ type: string; data: Record<string, unknown> }> = [];
    const host = new ClientToolHost({
      registry,
      registerGlobalTool: () => {},
      unregisterGlobalTool: () => {},
      syncAgentTools: () => {},
      emitSessionEvent: (_sid, event) => {
        events.push({ type: event.type, data: event.data });
      },
      releaseFile,
      makeCallId: () => 'ctc_send1',
      defaultTimeoutMs: 5_000,
    });
    host.registerClientTools({
      sessionId: 's1',
      clientInstanceId: 'web-1',
      descriptors: [sendFile],
    });
    return { host, events };
  }

  it('completes at delivery time without UI receipt (born-terminal)', async () => {
    const { host, events } = makeSendFileHost(async () => ({
      fileId: 'f_abc',
      name: 'report.md',
      mime: 'text/markdown',
      sizeBytes: 20,
    }));

    const invoker = host.createInvoker();
    const outcome = await invoker(
      {
        name: 'send_file',
        args: { path: 'report.md', title: 'report' },
        sessionId: 's1',
        agentId: 'a1',
        callId: 'ctc_send1',
        ttlAt: Date.now() + 5_000,
      },
      makeToolContext({ sessionId: 's1', agentId: 'a1' }),
    );

    // 投递即完成：不挂 pending、不等 UI 挂载回执
    expect(outcome.status).toBe('ok');
    if (outcome.status === 'ok' && outcome.result.kind === 'value') {
      expect(outcome.result.data).toEqual({
        delivered: true,
        fileId: 'f_abc',
        name: 'report.md',
        mime: 'text/markdown',
        sizeBytes: 20,
      });
    }
    expect(events.some((e) => e.type === 'client_tool.pending')).toBe(false);
    const resolved = events.find((e) => e.type === 'client_tool.resolved');
    expect(resolved).toBeTruthy();
    const call = resolved!.data.call as {
      state: string;
      fileRef?: { fileId: string; name: string; mime: string; sizeBytes: number };
      args: Record<string, unknown>;
      preview?: unknown;
    };
    expect(call.state).toBe('succeeded');
    expect(call.fileRef?.fileId).toBe('f_abc');
    expect(call.fileRef?.mime).toBe('text/markdown');
    expect(call.preview).toBeUndefined();
    expect(call.args.path).toBe('report.md');
    // 已终态：迟到的 UI 回执被拒（不再存在可丢的回执）
    expect(
      host.resolveCall('ctc_send1', {
        status: 'ok',
        result: { kind: 'value', data: { shown: true } },
      }),
    ).toBeNull();
  });

  it('completes even with no live client (delivery needs no route)', async () => {
    const registry = new ClientToolRegistry();
    const host = new ClientToolHost({
      registry,
      registerGlobalTool: () => {},
      unregisterGlobalTool: () => {},
      syncAgentTools: () => {},
      emitSessionEvent: () => {},
      releaseFile: async () => ({
        fileId: 'f_orphan',
        name: 'a.txt',
        mime: 'text/plain',
        sizeBytes: 1,
      }),
      makeCallId: () => 'ctc_send2',
      defaultTimeoutMs: 5_000,
    });
    // 不注册任何 client provider：delivery 不依赖 live 路由

    const invoker = host.createInvoker();
    const outcome = await invoker(
      {
        name: 'send_file',
        args: { path: 'a.txt' },
        sessionId: 's1',
        agentId: 'a1',
        callId: 'ctc_send2',
        ttlAt: Date.now() + 5_000,
      },
      makeToolContext({ sessionId: 's1', agentId: 'a1' }),
    );
    expect(outcome.status).toBe('ok');
    expect(host.getCall('ctc_send2')?.state).toBe('succeeded');
  });

  it('maps PATH_FORBIDDEN to permission_denied without hanging', async () => {
    const { host, events } = makeSendFileHost(async () => {
      throw new Error('PATH_FORBIDDEN: path not under allowed roots');
    });

    const invoker = host.createInvoker();
    const outcome = await invoker(
      {
        name: 'send_file',
        args: { path: '/etc/passwd' },
        sessionId: 's1',
        agentId: 'a1',
        callId: 'ctc_send1',
        ttlAt: Date.now() + 5_000,
      },
      makeToolContext({ sessionId: 's1', agentId: 'a1' }),
    );
    expect(outcome.status).toBe('error');
    if (outcome.status === 'error') {
      expect(outcome.reason).toBe('permission_denied');
    }
    expect(events.some((e) => e.type === 'client_tool.pending')).toBe(false);
  });

  it('rejects missing path before invoke', async () => {
    const { host } = makeSendFileHost(async () => ({
      fileId: 'f_x',
      name: 'x',
      mime: 'text/plain',
      sizeBytes: 1,
    }));
    const invoker = host.createInvoker();
    const outcome = await invoker(
      {
        name: 'send_file',
        args: {},
        sessionId: 's1',
        agentId: 'a1',
        callId: 'ctc_send1',
        ttlAt: Date.now() + 5_000,
      },
      makeToolContext({ sessionId: 's1', agentId: 'a1' }),
    );
    expect(outcome.status).toBe('error');
    if (outcome.status === 'error') {
      expect(outcome.reason).toBe('invalid_arguments');
    }
  });
});

describe('ClientToolHost html_ui delivery semantics', () => {
  const htmlUi: ClientToolDescriptor = {
    name: 'html_ui',
    description: 'HTML UI on client.',
    parameters: {
      title: { type: 'string', description: 'title', required: true },
      html: { type: 'string', description: 'html', required: true },
      mode: { type: 'string', description: 'mode', enum: ['display', 'form'] },
    },
    interaction: 'ui',
    resultKinds: ['value'],
  };

  function makeHtmlHost() {
    const registry = new ClientToolRegistry();
    const events: Array<{ type: string; data: Record<string, unknown> }> = [];
    const host = new ClientToolHost({
      registry,
      registerGlobalTool: () => {},
      unregisterGlobalTool: () => {},
      syncAgentTools: () => {},
      emitSessionEvent: (_sid, event) => {
        events.push({ type: event.type, data: event.data });
      },
      saveHtmlAsset: async () => ({ assetId: 'att1', mime: 'text/html', sizeBytes: 3 }),
      makeCallId: () => 'ctc_html1',
      defaultTimeoutMs: 5_000,
    });
    host.registerClientTools({
      sessionId: 's1',
      clientInstanceId: 'web-1',
      descriptors: [htmlUi],
    });
    return { host, events };
  }

  it('display mode completes at delivery time', async () => {
    const { host, events } = makeHtmlHost();
    const invoker = host.createInvoker();
    const outcome = await invoker(
      {
        name: 'html_ui',
        args: { title: 't', html: '<p>x</p>', mode: 'display' },
        sessionId: 's1',
        agentId: 'a1',
        callId: 'ctc_html1',
        ttlAt: Date.now() + 5_000,
      },
      makeToolContext({ sessionId: 's1', agentId: 'a1' }),
    );
    expect(outcome.status).toBe('ok');
    if (outcome.status === 'ok' && outcome.result.kind === 'value') {
      expect(outcome.result.data).toEqual({ delivered: true });
    }
    expect(events.some((e) => e.type === 'client_tool.pending')).toBe(false);
  });

  it('form mode still waits for the user', async () => {
    const { host, events } = makeHtmlHost();
    const invoker = host.createInvoker();
    const invokeP = invoker(
      {
        name: 'html_ui',
        args: { title: 't', html: '<form></form>', mode: 'form' },
        sessionId: 's1',
        agentId: 'a1',
        callId: 'ctc_html1',
        ttlAt: Date.now() + 5_000,
      },
      makeToolContext({ sessionId: 's1', agentId: 'a1' }),
    );
    await Promise.resolve();
    expect(events.some((e) => e.type === 'client_tool.pending')).toBe(true);

    host.resolveCall('ctc_html1', {
      status: 'ok',
      result: { kind: 'value', data: { submitted: true, values: { a: 1 } } },
    });
    const outcome = await invokeP;
    expect(outcome.status).toBe('ok');
  });

  it('display mode delivers even with no live client (no route needed)', async () => {
    const registry = new ClientToolRegistry();
    const host = new ClientToolHost({
      registry,
      registerGlobalTool: () => {},
      unregisterGlobalTool: () => {},
      syncAgentTools: () => {},
      emitSessionEvent: () => {},
      saveHtmlAsset: async () => ({ assetId: 'att1', mime: 'text/html', sizeBytes: 3 }),
      makeCallId: () => 'ctc_html2',
      defaultTimeoutMs: 5_000,
    });
    // 不注册任何 client provider：delivery 不依赖 live 路由

    const invoker = host.createInvoker();
    const outcome = await invoker(
      {
        name: 'html_ui',
        args: { title: 't', html: '<p>x</p>', mode: 'display' },
        sessionId: 's1',
        agentId: 'a1',
        callId: 'ctc_html2',
        ttlAt: Date.now() + 5_000,
      },
      makeToolContext({ sessionId: 's1', agentId: 'a1' }),
    );
    expect(outcome.status).toBe('ok');
  });

  it('display mode fails loud when html asset save fails (no false delivered)', async () => {
    const registry = new ClientToolRegistry();
    const host = new ClientToolHost({
      registry,
      registerGlobalTool: () => {},
      unregisterGlobalTool: () => {},
      syncAgentTools: () => {},
      emitSessionEvent: () => {},
      saveHtmlAsset: async () => {
        throw new Error('disk full');
      },
      makeCallId: () => 'ctc_html3',
      defaultTimeoutMs: 5_000,
    });

    const invoker = host.createInvoker();
    const outcome = await invoker(
      {
        name: 'html_ui',
        args: { title: 't', html: '<p>x</p>', mode: 'display' },
        sessionId: 's1',
        agentId: 'a1',
        callId: 'ctc_html3',
        ttlAt: Date.now() + 5_000,
      },
      makeToolContext({ sessionId: 's1', agentId: 'a1' }),
    );
    expect(outcome.status).toBe('error');
    if (outcome.status === 'error') {
      expect(outcome.reason).toBe('internal');
      expect(outcome.hint).toMatch(/html asset save failed/);
    }
  });
});
