/**
 * AgentRuntime.listActiveRuns — 在途 Run 快照（服务重启预检「哪个会话正在运行」的数据源）。
 *
 * 钉住：dispatch 登记即入快照（requestId/agentId/sessionId 如实）；终态后清空；
 * 同会话多 Run 不合并丢失。执行面在独立进程（run-serve-child）不影响登记——
 * 登记发生在 dispatch（gateway 进程内），不在执行腿。
 */
import { describe, it, expect } from 'vitest';
import { AgentRuntime } from '@octopi-agent/engine/harness/activation/runtime.js';
import type { Trigger, RunRequest } from '@octopi-agent/engine/harness/activation/types.js';
import type { AgentEvent } from '@octopi-agent/core/primitives/event-bus.js';

function trigger(id: string, sessionId: string): Trigger {
  return {
    id,
    type: 'message',
    agentId: 'a1',
    sessionId,
    payload: { kind: 'user_message', content: 'hi' },
  };
}

/** 让 dispatch 同步段（ActiveRun 登记）跑完 */
async function tick(): Promise<void> {
  await new Promise((resolve) => setTimeout(resolve, 0));
}

describe('AgentRuntime.listActiveRuns', () => {
  it('在途 Run 入快照；终态后清空；同会话多 Run 逐条保留', async () => {
    const runtime = new AgentRuntime({});
    const gates: Array<() => void> = [];
    runtime.registerAgent({
      agentId: 'a1',
      dispatcher: {
        execute: async function* (req: RunRequest) {
          await new Promise<void>((resolve) => gates.push(resolve));
          yield { type: 'run.completed', sessionId: req.sessionId } as unknown as AgentEvent;
        },
      },
      resolveSession: (t) => t.sessionId ?? 'a1:main',
    });
    await runtime.start();

    expect(runtime.listActiveRuns()).toEqual([]);

    const p1 = runtime.dispatch(trigger('t1', 's1'));
    const p2 = runtime.dispatch(trigger('t2', 's1'));
    const p3 = runtime.dispatch(trigger('t3', 's2'));
    await tick();

    const snapshot = runtime.listActiveRuns();
    expect(snapshot).toHaveLength(3);
    expect(snapshot.map((r) => r.sessionId).sort()).toEqual(['s1', 's1', 's2']);
    expect(Array.from(new Set(snapshot.map((r) => r.agentId)))).toEqual(['a1']);
    for (const run of snapshot) {
      expect(typeof run.requestId).toBe('string');
      expect(run.requestId.length).toBeGreaterThan(0);
    }

    // 全部放行 → 快照清空（终态登记注销）
    for (const open of gates) open();
    await Promise.all([p1, p2, p3]);
    expect(runtime.listActiveRuns()).toEqual([]);
    await runtime.stop();
  });
});
