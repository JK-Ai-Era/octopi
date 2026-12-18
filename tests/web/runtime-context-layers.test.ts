/**
 * Web Runtime Store — context.layers.assembled
 */

import { describe, it, expect, vi } from 'vitest';
import { OctopiRuntimeStore } from '@octopi-agent/gateway/web/runtime/store.js';
import type { OctopiClient, AgentEventEnvelope } from '@octopi-agent/gateway/web/sdk/client.js';
import type { AssembleManifest } from '@octopi-agent/engine/harness/context/layer-types.js';

function mockClient(): OctopiClient & { __emit(e: AgentEventEnvelope): void } {
  const listeners: Record<string, unknown> = {};
  return {
    on(list: Record<string, unknown>) {
      Object.assign(listeners, list);
    },
    connect: vi.fn(),
    disconnect: vi.fn(),
    updateOptions: vi.fn(),
    getSessionContextLayers: vi.fn(async () => null),
    getAgentContextHealth: vi.fn(async () => null),
    __emit(event: AgentEventEnvelope) {
      (listeners.onEvent as (s: string | undefined, e: AgentEventEnvelope) => void)?.('s1', event);
    },
  } as unknown as OctopiClient & { __emit(e: AgentEventEnvelope): void };
}

const manifest: AssembleManifest = {
  sessionId: 's1',
  systemBudget: 4000,
  structureReserve: 50,
  usedTokens: 1200,
  shares: { persona: 0.6, runtime: 0.4 },
  layers: [
    { id: 'persona', included: true, tokens: 1000, budgetTokens: 2370, priority: 100, order: 20 },
    { id: 'runtime', included: false, tokens: 0, budgetTokens: 1580, priority: 80, order: 70, reason: 'empty' },
  ],
};

describe('OctopiRuntimeStore context.layers.assembled', () => {
  it('写入 inspector.contextLayers 并展开七层', () => {
    const client = mockClient();
    const store = new OctopiRuntimeStore(client);

    client.__emit({
      type: 'context.layers.assembled',
      timestamp: 111,
      sessionId: 's1',
      data: {
        sessionId: 's1',
        manifest,
        enabledLayerIds: ['persona', 'runtime'],
        query: 'hello',
        assembledAt: 111,
      },
    } as AgentEventEnvelope);

    const layers = store.getState().chat.inspector.contextLayers;
    expect(layers?.sessionId).toBe('s1');
    expect(layers?.usedTokens).toBe(1200);
    expect(layers?.layers).toHaveLength(7);
    expect(layers?.layers.find((l) => l.id === 'persona')?.included).toBe(true);
    expect(layers?.layers.find((l) => l.id === 'wisdom')?.status).toBe('unregistered');
  });

  it('context.slots.assembled 合并 messageSlots 并独立记账；新一轮装配清空', () => {
    const client = mockClient();
    const store = new OctopiRuntimeStore(client);

    client.__emit({
      type: 'context.layers.assembled',
      timestamp: 200,
      sessionId: 's1',
      data: {
        sessionId: 's1',
        manifest,
        enabledLayerIds: ['persona', 'runtime'],
        assembledAt: 200,
      },
    } as AgentEventEnvelope);

    client.__emit({
      type: 'context.slots.assembled',
      timestamp: 201,
      sessionId: 's1',
      data: {
        sessionId: 's1',
        assembledAt: 201,
        slots: [
          {
            tag: 'knowledge_grounding',
            status: 'included',
            included: true,
            tokens: 120,
            chars: 480,
            meta: { mode: 'inject', query: 'hello', hitCount: 2 },
            preview: 'preview',
          },
          {
            tag: 'session_attachments',
            status: 'included',
            included: true,
            tokens: 80,
            chars: 320,
            preview: 'att',
          },
        ],
      },
    } as AgentEventEnvelope);

    const snap = store.getState().chat.inspector.contextLayers;
    expect(snap?.messageSlots?.map((s) => s.tag)).toEqual([
      'knowledge_grounding',
      'session_attachments',
    ]);
    expect(snap?.usedSlotTokens).toBe(200);
    expect(snap?.usedSnapshotTokens).toBeUndefined();

    // 新一轮装配替换快照 → 旧消息插槽清空
    client.__emit({
      type: 'context.layers.assembled',
      timestamp: 300,
      sessionId: 's1',
      data: { sessionId: 's1', manifest, enabledLayerIds: ['persona'], assembledAt: 300 },
    } as AgentEventEnvelope);
    expect(store.getState().chat.inspector.contextLayers?.messageSlots).toBeUndefined();
  });

  it('多轮装配以最后一轮快照覆盖 inspector.contextLayers', () => {
    const client = mockClient();
    const store = new OctopiRuntimeStore(client);

    for (let i = 0; i < 2; i++) {
      client.__emit({
        type: 'context.layers.assembled',
        timestamp: 100 + i,
        sessionId: 's1',
        data: {
          sessionId: 's1',
          manifest: { ...manifest, usedTokens: 1000 + i * 100 },
          enabledLayerIds: ['persona', 'runtime'],
          assembledAt: 100 + i,
        },
      } as AgentEventEnvelope);
    }

    const layers = store.getState().chat.inspector.contextLayers;
    expect(layers?.usedTokens).toBe(1100);
    expect(layers?.assembledAt).toBe(101);
  });
});
