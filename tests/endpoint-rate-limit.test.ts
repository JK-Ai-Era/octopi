/**
 * 端点发送限速（arch/notification-endpoints.md §3 rateLimit 三层配置的端点级执行面）：
 * 超限 fail-loud、成功才记账、窗口翻篇归零（review #2b）。
 */

import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { EndpointRegistry } from '@octopi-agent/engine/harness/activation/notifications/registry.js';
import { EndpointService } from '@octopi-agent/engine/harness/activation/notifications/service.js';

let dir: string;
let now: number;

beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), 'octopi-endpoint-rate-'));
  now = 1_800_000_000_000; // 固定时钟（小时/天窗口确定性）
});

afterEach(() => {
  rmSync(dir, { recursive: true, force: true });
});

function makeService(limits: { perHour?: number; perDay?: number }): {
  service: EndpointService;
  registry: EndpointRegistry;
} {
  const registry = new EndpointRegistry(join(dir, `notifications-${Math.random().toString(36).slice(2)}`), () => now);
  const created = registry.create({
    id: 'endpoint-a',
    name: '日报→我',
    channel: 'email-work',
    target: 'me@corp.com',
    rateLimit: limits,
  });
  registry.update(
    'endpoint-a',
    (raw) => ({ ...raw, pairing: { state: 'paired', pairedAt: 1 } }),
    created.hash,
  );
  return { service: new EndpointService(registry, async () => undefined, { now: () => now }), registry };
}

describe('EndpointService — 发送限速（rateLimit 真执行）', () => {
  it('perHour 闸：超限抛 endpoint_rate_limited；窗口翻篇归零', () => {
    const { service } = makeService({ perHour: 2, perDay: 100 });
    service.checkSendAllowed('endpoint-a');
    service.recordSend('endpoint-a');
    service.checkSendAllowed('endpoint-a');
    service.recordSend('endpoint-a');
    expect(() => service.checkSendAllowed('endpoint-a')).toThrow(/endpoint_rate_limited/);

    now += 3_600_000; // 下一个小时窗
    expect(() => service.checkSendAllowed('endpoint-a')).not.toThrow();
  });

  it('perDay 闸独立生效；未配置 rateLimit 的端点不限', () => {
    const { service } = makeService({ perDay: 1 });
    service.recordSend('endpoint-a');
    expect(() => service.checkSendAllowed('endpoint-a')).toThrow(/endpoint_rate_limited/);
    // 小时窗推进不重置天窗
    now += 3_600_000;
    expect(() => service.checkSendAllowed('endpoint-a')).toThrow(/endpoint_rate_limited/);
    now += 86_400_000;
    expect(() => service.checkSendAllowed('endpoint-a')).not.toThrow();

    const registry = new EndpointRegistry(join(dir, 'notifications-unlimited'), () => now);
    registry.create({ id: 'endpoint-b', name: 'B', channel: 'feishu', target: 'oc_1' });
    const unlimited = new EndpointService(registry, async () => undefined, { now: () => now });
    for (let i = 0; i < 50; i += 1) unlimited.recordSend('endpoint-b');
    expect(() => unlimited.checkSendAllowed('endpoint-b')).not.toThrow();
  });
});
