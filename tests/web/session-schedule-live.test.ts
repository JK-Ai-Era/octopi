/**
 * 会话面板实时链路回归（日程面板要刷新页面才显示的 bug）：
 * - 桥接缝：SessionScheduleService 发的 `session.schedule.*` 必须被
 *   bridgeSessionPanelEvents 转发（此前 gateway / run-serve-child 两处手工
 *   类型清单漏了日程类型，事件从未到 WS → 面板只能靠刷新页面走 REST 重取）
 * - 判据单源：`session.task.` / `session.schedule.` 前缀命中，其余不转发
 * - 消费侧：store 收 session.schedule.created → schedules 状态更新并广播
 */
import { describe, expect, it } from 'vitest';
import { DefaultEventBus } from '@octopi-agent/core/primitives/event-bus.js';
import type { AgentEvent } from '@octopi-agent/core/primitives/event-bus.js';
import { SessionScheduleService } from '@octopi-agent/engine/harness/session/schedules/service.js';
import {
  bridgeSessionPanelEvents,
  isSessionPanelBridgeEvent,
} from '@octopi-agent/gateway/gateway/session-bridge-events.js';
import { OctopiRuntimeStore } from '@octopi-agent/gateway/web/runtime/store.js';
import type { OctopiClient } from '@octopi-agent/gateway/web/sdk/client.js';

describe('isSessionPanelBridgeEvent', () => {
  it('命中 session.task. / session.schedule. 前缀', () => {
    expect(isSessionPanelBridgeEvent('session.task.created')).toBe(true);
    expect(isSessionPanelBridgeEvent('session.schedule.created')).toBe(true);
    expect(isSessionPanelBridgeEvent('session.schedule.fire_error')).toBe(true);
  });

  it('其余类型不命中（不扩大转发面）', () => {
    expect(isSessionPanelBridgeEvent('run.scope.llm')).toBe(false);
    expect(isSessionPanelBridgeEvent('llm_stream_delta')).toBe(false);
    expect(isSessionPanelBridgeEvent('session.updated')).toBe(false);
    expect(isSessionPanelBridgeEvent('session_scheduled.other')).toBe(false);
  });
});

describe('bridgeSessionPanelEvents（桥接缝）', () => {
  it('真实 SessionScheduleService 的日程事件被转发（回归：漏桥导致面板不实时）', async () => {
    const bus = new DefaultEventBus();
    const forwarded: AgentEvent[] = [];
    bridgeSessionPanelEvents(bus, (event) => forwarded.push(event));

    const service = new SessionScheduleService({ dbPath: ':memory:', events: bus });
    await service.open({ arm: false });
    try {
      const s = await service.set({
        sessionId: 's-a',
        agentId: 'a1',
        delay: '1h',
        payload: { delivery: 'wakeup', text: 'wake me' },
      });

      const created = forwarded.find((e) => e.type === 'session.schedule.created');
      expect(created).toBeDefined();
      const schedule = (created!.data as { schedule?: { id?: string } }).schedule;
      expect(schedule?.id).toBe(s.id);
    } finally {
      service.dispose();
    }
  });

  it('session.task.* 转发；无关事件不转发', () => {
    const bus = new DefaultEventBus();
    const forwarded: AgentEvent[] = [];
    bridgeSessionPanelEvents(bus, (event) => forwarded.push(event));

    bus.emit({ type: 'session.task.updated', timestamp: Date.now(), data: {} });
    bus.emit({ type: 'llm_stream_delta', timestamp: Date.now(), data: {} });
    bus.emit({ type: 'engine.start', timestamp: Date.now(), data: {} });

    expect(forwarded.map((e) => e.type)).toEqual(['session.task.updated']);
  });

  it('extraTypes 按精确类型额外转发（run.scope.llm 保持既有行为）', () => {
    const bus = new DefaultEventBus();
    const forwarded: AgentEvent[] = [];
    bridgeSessionPanelEvents(bus, (event) => forwarded.push(event), ['run.scope.llm']);

    bus.emit({ type: 'run.scope.llm', timestamp: Date.now(), data: {} });
    bus.emit({ type: 'run.scope.ready', timestamp: Date.now(), data: {} });

    expect(forwarded.map((e) => e.type)).toEqual(['run.scope.llm']);
  });
});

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
    getSessionSchedules: async () => [],
    listApprovals: async () => [],
    listClientToolCalls: async () => [],
    listQuestions: async () => [],
    getSessionMessages: async () => ({ messages: [] }),
    getSessionContextLayers: async () => null,
    getAgentContextHealth: async () => null,
    getSessionModel: async () => null,
  } as unknown as OctopiClient;
}

describe('OctopiRuntimeStore 日程事件消费侧', () => {
  it('session.schedule.created → schedules 状态更新 + schedules 事件广播', async () => {
    const store = new OctopiRuntimeStore(makeMockClient());
    await store.openSession('s-a');

    const seen: number[] = [];
    store.addEventListener('schedules', ((e: CustomEvent) => {
      seen.push((e.detail as { schedules: Array<{ id: string }> }).schedules.length);
    }) as EventListener);

    (
      store as unknown as { applyEvent: (sid: string | undefined, e: unknown) => void }
    ).applyEvent('s-a', {
      type: 'session.schedule.created',
      timestamp: Date.now(),
      data: {
        schedule: {
          id: 'sc-1',
          sessionId: 's-a',
          kind: 'once',
          status: 'active',
          nextFireAt: 123,
          fireAt: 123,
          payload: { text: 'wake me', delivery: 'wakeup' },
        },
      },
    });

    const schedules = store.getSchedules();
    expect(schedules).toHaveLength(1);
    expect(schedules[0]!.id).toBe('sc-1');
    expect(schedules[0]!.prompt).toBe('wake me');
    expect(seen).toEqual([1]);
  });
});
