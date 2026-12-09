/**
 * Web store 对 security.model_output.gated 的轻记录：inspector.lastModelOutputGated
 * 独立字段（不覆盖 lastBlockedReason 的工具拦截语义；gated 非停止闸门）。
 */

import { describe, expect, it } from 'vitest';
import { OctopiRuntimeStore } from '@octopi-agent/gateway/web/runtime/store.js';
import type { OctopiClient } from '@octopi-agent/gateway/web/sdk/client.js';

function makeMockClient(): OctopiClient {
  return {
    on: () => undefined,
    connect: () => undefined,
    disconnect: () => undefined,
    updateOptions: () => undefined,
    sendSubscribe: () => undefined,
    getAgents: async () => [],
    getModels: async () => ({ models: [], agents: [] }),
    listSessions: async () => [],
    getSession: async (sessionId: string) => ({
      meta: { sessionId, agentId: 'default', status: 'idle', updatedAt: Date.now() },
    }),
    getSessionTasks: async () => [],
    listApprovals: async () => [],
    listClientToolCalls: async () => [],
    listQuestions: async () => [],
    getSessionMessages: async () => ({ messages: [] }),
    getSessionContextLayers: async () => null,
    getAgentContextHealth: async () => null,
    getSessionModel: async () => null,
  } as unknown as OctopiClient;
}

type StoreInternals = {
  applyEvent: (eventSessionId: string | undefined, event: { type: string; data?: Record<string, unknown> }) => void;
  getState: () => { chat: { inspector: Record<string, unknown> } };
};

describe('OctopiRuntimeStore gated inspector 轻记录', () => {
  it('block 带 strike 进度、redact/audit 记动作；不覆盖 lastBlockedReason', () => {
    const store = new OctopiRuntimeStore(makeMockClient());
    const s = store as unknown as StoreInternals;

    s.applyEvent('s1', { type: 'security.blocked', data: { reason: 'tool denied' } });
    expect(s.getState().chat.inspector.lastBlockedReason).toBe('tool denied');

    s.applyEvent('s1', {
      type: 'security.model_output.gated',
      data: { action: 'block', types: ['prompt_leak'], count: 1, strike: 2, strikeLimit: 3 },
    });
    const inspector = s.getState().chat.inspector;
    expect(inspector.lastModelOutputGated).toBe('block（prompt_leak） 2/3');
    // 独立字段：工具拦截语义不被 gated 覆盖
    expect(inspector.lastBlockedReason).toBe('tool denied');

    s.applyEvent('s1', { type: 'security.model_output.gated', data: { action: 'redact', types: [], count: 1 } });
    expect(s.getState().chat.inspector.lastModelOutputGated).toBe('redact');

    s.applyEvent('s1', {
      type: 'security.model_output.gated',
      data: { action: 'block', types: ['prompt_leak'], count: 3, strike: 3, strikeLimit: 3, terminal: true },
    });
    expect(s.getState().chat.inspector.lastModelOutputGated).toBe('block（prompt_leak） 3/3 熔断');
  });
});
