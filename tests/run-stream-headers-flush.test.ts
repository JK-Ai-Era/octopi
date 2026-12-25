/**
 * run 事件流「首字节 ≠ 首个事件」回归锚。
 *
 * 事故形态（2026-12-26，session default-web-1798190865827）：长会话上下文装配 26s+，
 * 期间 run-serve-child 的 `/runs` 只 `writeHead(200)` 而未刷头——Node 在首次
 * `res.write` 前不会把响应头发上 socket，于是网关侧 undici 的 `headersTimeout`
 * （`RUN_STREAM_HEADERS_TIMEOUT_MS` = 30s）到期抛 `TypeError: fetch failed`，日志报成
 * `[Gateway Error] run_remote: startRun transport failed (fetch failed)`，网关随即断连，
 * 子进程按 client-disconnected 把 run 中止（`run end reason=aborted`），用户消息没有回答。
 *
 * 断言两件事：
 *   1) 机制对照组：同一个「首事件延迟」服务，不刷头时 300ms 首字节预算必然打穿，
 *      刷头后客户端立刻拿到 200（响应头不再等第一个事件）；
 *   2) 根因守卫：run-serve-child 的 `/runs` 必须在 `writeHead` 后、进入流写入循环前
 *      `res.flushHeaders()`。
 */

import { describe, expect, it } from 'vitest';
import { createServer } from 'node:http';
import { once } from 'node:events';
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import {
  createStreamDispatcher,
  providerFetch,
} from '@octopi-agent/engine/integration/providers/fetch-timeout.js';

/** 首个流事件之前的延迟（模拟长会话上下文装配） */
const FIRST_EVENT_DELAY_MS = 2_000;
/** 首字节预算（把生产 30s 缩到毫秒级复现同一机制；留足余量避免与 undici 计时器竞争） */
const HEADERS_BUDGET_MS = 500;

/**
 * 起一个最小 run 协议服务：先手写响应头，延迟后才写第一个事件。
 *
 * @param flush - 是否在 writeHead 后立即 flushHeaders（对照组 = false）
 * @returns 端口与关闭函数
 */
async function startDelayedFirstEventServer(
  flush: boolean,
): Promise<{ port: number; close: () => Promise<void> }> {
  const server = createServer((req, res) => {
    if (req.method !== 'POST' || req.url !== '/runs') {
      res.writeHead(404).end();
      return;
    }
    req.resume();
    req.on('end', () => {
      res.writeHead(200, { 'content-type': 'application/x-ndjson' });
      if (flush) res.flushHeaders();
      setTimeout(() => {
        res.write('{"type":"event","event":{"type":"step_start","timestamp":1}}\n');
        res.write('{"type":"event","event":{"type":"step_end","timestamp":2}}\n');
        res.end('{"type":"done"}\n');
      }, FIRST_EVENT_DELAY_MS).unref();
    });
  });
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  const address = server.address();
  const port = typeof address === 'object' && address ? address.port : 0;
  return {
    port,
    close: () =>
      new Promise<void>((resolve) => {
        server.closeAllConnections?.();
        server.close(() => resolve());
      }),
  };
}

describe('run 事件流：响应头不得等第一个事件', () => {
  it('对照组——不 flushHeaders 时，首事件延迟会打穿首字节预算', async () => {
    const srv = await startDelayedFirstEventServer(false);
    const dispatcher = createStreamDispatcher(HEADERS_BUDGET_MS);
    try {
      await expect(
        providerFetch(`http://127.0.0.1:${srv.port}/runs`, {
          method: 'POST',
          headers: { 'content-type': 'application/json' },
          body: '{}',
          dispatcher,
        }),
      ).rejects.toThrow(/fetch failed/i);
    } finally {
      await dispatcher.close();
      await srv.close();
    }
  });

  it('flushHeaders 后响应头立即到达，首事件延迟不再触发 headersTimeout', async () => {
    const srv = await startDelayedFirstEventServer(true);
    const dispatcher = createStreamDispatcher(HEADERS_BUDGET_MS);
    try {
      const res = await providerFetch(`http://127.0.0.1:${srv.port}/runs`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: '{}',
        dispatcher,
      });
      expect(res.status).toBe(200);
      // bodyTimeout=0：拿到头之后的静默（装配/工具执行）合法，终态仍须完整可读
      expect(await res.text()).toContain('"type":"done"');
    } finally {
      await dispatcher.close();
      await srv.close();
    }
  });

  it('根因守卫：run-serve-child 的 /runs 必须在 writeHead 后立即 flushHeaders', () => {
    const relPath = (p: string): string => fileURLToPath(new URL(p, import.meta.url));
    const src = readFileSync(
      relPath('../packages/gateway/src/gateway/run-serve-child.ts'),
      'utf8',
    );
    const runsStart = src.indexOf("url.pathname === '/runs'");
    expect(runsStart, '/runs 处理块应存在').toBeGreaterThan(0);
    const runsHandler = src.slice(runsStart, src.indexOf('sendJson(res, 404', runsStart));

    const writeHeadIdx = runsHandler.indexOf('res.writeHead(200');
    expect(writeHeadIdx, '/runs 应手写 200 响应头').toBeGreaterThan(0);
    const flushIdx = runsHandler.indexOf('res.flushHeaders()');
    expect(
      flushIdx,
      '/runs 必须在 writeHead 后立即 flushHeaders()（否则首个事件前的装配会打穿网关 headersTimeout）',
    ).toBeGreaterThan(writeHeadIdx);
    expect(
      flushIdx,
      'flushHeaders 必须在进入流写入循环之前（晚于首事件就失去意义）',
    ).toBeLessThan(runsHandler.indexOf('for await (const event of stream)'));
  });
});
