// @vitest-environment jsdom
/**
 * ClientToolCallCard「挂载即 resolve」的重渲染回归锚（2026-12-03 报告：
 * send_file 时用户不在 session，running 中切回也不回执，一直等到超时）。
 *
 * 曾经的根因：SendFileBody / HtmlUiBody 的自动 resolve effect 把
 * `firedRef.current = true` 置在 setTimeout 回调**之前**，而 effect 依赖
 * `[locked, onReady]`——onReady 是父组件内联箭头，每次重渲染都是新引用，
 * 于是任何一次重渲染都会 cleanup 掉还没触发的 0ms timer，随后 effect 因
 * firedRef 已置位直接 return，onReady 永远不再触发。切回会话的 openSession
 * 必然产生重渲染突发（多批 setState + listSessionFiles await + live overlay
 * 重取），所以「切回不补回执、挂到超时」。
 *
 * 修复：firedRef 只在回调真正执行时置位 + latest-ref 回调。本文件钉住
 * 「重渲染不吞回执」。注意：delivery 语义（A）下 send_file / html_ui display
 * 在 Host 侧即投递即完成、不再挂 pending（见 gateway-client-tools 测试），
 * 本卡的自动 resolve 只服务残余 pending 路径，仍必须可靠。
 */
import { describe, it, expect, vi, afterEach } from 'vitest';
import { render, cleanup, waitFor, act } from '@testing-library/react';
import { ClientToolCallCard } from './ClientToolCallCard';
import type { ClientToolCallDto, OctopiClient } from '@octopi-agent/gateway/web/sdk/client';

function makeClient(): { client: OctopiClient; resolve: ReturnType<typeof vi.fn> } {
  const resolve = vi.fn().mockResolvedValue({});
  const client = { resolveClientToolCall: resolve } as unknown as OctopiClient;
  return { client, resolve };
}

const sendFileCall = {
  id: 'call-1',
  name: 'send_file',
  sessionId: 's1',
  args: { path: '/tmp/x.txt' },
  state: 'pending',
  createdAt: 1000,
  fileRef: { fileId: 'f1', name: 'x.txt', mime: 'text/plain', sizeBytes: 3 },
} as unknown as ClientToolCallDto;

const htmlDisplayCall = {
  id: 'call-2',
  name: 'html_ui',
  sessionId: 's1',
  args: { title: 't', html: '<p>hi</p>', mode: 'display', height: 200 },
  state: 'pending',
  createdAt: 1000,
} as unknown as ClientToolCallDto;

const flushDeferred = async () => {
  await act(async () => {
    await new Promise((r) => setTimeout(r, 10));
  });
};

describe('ClientToolCallCard auto-resolve', () => {
  afterEach(() => {
    cleanup();
    vi.restoreAllMocks();
  });

  it('send_file resolves on mount when no re-render intervenes', async () => {
    const { client, resolve } = makeClient();
    render(
      <ClientToolCallCard
        call={sendFileCall}
        client={client}
        sessionId="s1"
        busy={false}
        onResolved={() => {}}
      />,
    );
    await waitFor(() => expect(resolve).toHaveBeenCalledTimes(1));
  });

  it('send_file still resolves when a re-render lands before the deferred onReady', async () => {
    const { client, resolve } = makeClient();
    const render1 = render(
      <ClientToolCallCard
        call={sendFileCall}
        client={client}
        sessionId="s1"
        busy={false}
        onResolved={() => {}}
      />,
    );
    // 模拟切回会话时 openSession 的下一批 setState：重渲染、onReady 引用变化
    render1.rerender(
      <ClientToolCallCard
        call={sendFileCall}
        client={client}
        sessionId="s1"
        busy={false}
        onResolved={() => {}}
      />,
    );
    await flushDeferred();
    expect(resolve).toHaveBeenCalledTimes(1);
  });

  it('html_ui form 不得自动 resolve（输入型等人）', async () => {
    const { client, resolve } = makeClient();
    render(
      <ClientToolCallCard
        call={{
          ...htmlDisplayCall,
          id: 'call-3',
          args: { title: 't', html: '<form></form>', mode: 'form', height: 200 },
        }}
        client={client}
        sessionId="s1"
        busy={false}
        onResolved={() => {}}
      />,
    );
    await flushDeferred();
    expect(resolve).not.toHaveBeenCalled();
  });

  it('html_ui display still resolves when a re-render lands before the deferred onDisplayReady', async () => {
    const { client, resolve } = makeClient();
    const render1 = render(
      <ClientToolCallCard
        call={htmlDisplayCall}
        client={client}
        sessionId="s1"
        busy={false}
        onResolved={() => {}}
      />,
    );
    render1.rerender(
      <ClientToolCallCard
        call={htmlDisplayCall}
        client={client}
        sessionId="s1"
        busy={false}
        onResolved={() => {}}
      />,
    );
    await flushDeferred();
    expect(resolve).toHaveBeenCalledTimes(1);
  });
});
