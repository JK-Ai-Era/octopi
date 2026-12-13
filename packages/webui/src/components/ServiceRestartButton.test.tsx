// @vitest-environment jsdom
/**
 * ServiceRestartButton — 重启流程（产品规约）：
 * - 无在途 Run → 直接重启（ack=[]）；恢复判定 = 新实例身份（/health startedAt 变化）
 *   结构性确认，退路才是「先见不可达再见可达」；
 * - 有在途 Run → 列会话二次确认（取消 = 不重启，不发第二次请求）；
 * - 确认 → 携带确认清单重发；
 * - 503（未接线/无认证）与轮询超时 → 明示失败，不假装成功。
 */
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { render, screen, cleanup, fireEvent, waitFor } from '@testing-library/react';
import { ServiceRestartButton } from './ServiceRestartButton';
import type { OctopiClient, ServiceRestartResultDto } from '@octopi-agent/gateway/web/sdk/client';
import { setLang } from '../i18n/core';

function makeClient(opts: {
  results: ServiceRestartResultDto[];
  health?: () => Promise<unknown>;
}): { client: OctopiClient; requests: string[][] } {
  const requests: string[][] = [];
  const results = [...opts.results];
  const health = vi.fn(opts.health ?? (() => Promise.resolve({ status: 'ok', agents: [], startedAt: 99 })));
  const client = {
    requestServiceRestart: vi.fn(async (ack: string[]) => {
      requests.push(ack);
      const next = results.shift();
      if (!next) throw new Error('unexpected extra request');
      return next;
    }),
    health,
  } as unknown as OctopiClient;
  return { client, requests };
}

describe('ServiceRestartButton', () => {
  beforeEach(() => {
    setLang('zh');
  });
  afterEach(() => {
    cleanup();
    vi.restoreAllMocks();
  });

  it('无在途 Run → 直接重启（ack=[]）；恢复以新实例身份（startedAt 变化）确认', async () => {
    // 基线（安排前）= 旧实例 1000；轮询 = 新实例 2000——无需观测到断连即确认恢复
    let healthCalls = 0;
    const { client, requests } = makeClient({
      results: [{ status: 'restarting' }],
      health: () => {
        healthCalls += 1;
        return Promise.resolve({ status: 'ok', agents: [], startedAt: healthCalls === 1 ? 1000 : 2000 });
      },
    });
    render(<ServiceRestartButton client={client} pollIntervalMs={5} pollTimeoutMs={2000} />);
    fireEvent.click(screen.getByTestId('service-restart-button'));
    await waitFor(() =>
      expect(screen.getByTestId('service-restart-status').textContent).toContain('服务已恢复'),
    );
    expect(requests).toEqual([[]]);
  });

  it('重启过快、断连窗口未被采样（startedAt 已换）→ 同样确认恢复（评审 m1 钉子）', async () => {
    // 全程可达：基线 1000 → 轮询 9999（新实例）；旧「必须先见不可达」逻辑会假报超时
    let healthCalls = 0;
    const { client } = makeClient({
      results: [{ status: 'restarting' }],
      health: () => {
        healthCalls += 1;
        return Promise.resolve({ status: 'ok', agents: [], startedAt: healthCalls === 1 ? 1000 : 9999 });
      },
    });
    render(<ServiceRestartButton client={client} pollIntervalMs={5} pollTimeoutMs={2000} />);
    fireEvent.click(screen.getByTestId('service-restart-button'));
    await waitFor(() =>
      expect(screen.getByTestId('service-restart-status').textContent).toContain('服务已恢复'),
    );
  });

  it('旧服务端无 startedAt → 退路：先见不可达再见可达才算恢复', async () => {
    // 基线请求失败（baseline=null）→ 轮询：一次不可达 → 一次可达 → 恢复
    let healthCalls = 0;
    const { client } = makeClient({
      results: [{ status: 'restarting' }],
      health: () => {
        healthCalls += 1;
        if (healthCalls === 1) return Promise.reject(new Error('baseline unreachable'));
        if (healthCalls === 2) return Promise.reject(new Error('connection refused'));
        return Promise.resolve({ status: 'ok', agents: [] });
      },
    });
    render(<ServiceRestartButton client={client} pollIntervalMs={5} pollTimeoutMs={2000} />);
    fireEvent.click(screen.getByTestId('service-restart-button'));
    await waitFor(() =>
      expect(screen.getByTestId('service-restart-status').textContent).toContain('服务已恢复'),
    );
  });

  it('身份未变且从未断连 → 不算恢复（防把旧实例当新实例），超时如实失败', async () => {
    const { client } = makeClient({
      results: [{ status: 'restarting' }],
      health: () => Promise.resolve({ status: 'ok', agents: [], startedAt: 1000 }),
    });
    render(<ServiceRestartButton client={client} pollIntervalMs={5} pollTimeoutMs={40} />);
    fireEvent.click(screen.getByTestId('service-restart-button'));
    await waitFor(() =>
      expect(screen.getByTestId('service-restart-status').textContent).toContain('重启失败'),
    );
    expect(screen.getByTestId('service-restart-status').textContent).toContain('超时');
  });

  it('有在途 Run → 列会话二次确认（含 runCount）；确认后携确认清单重发', async () => {
    const confirmSpy = vi.spyOn(window, 'confirm').mockReturnValue(true);
    // health：基线（旧实例）→ 递归再取基线 → 轮询（新实例）
    let healthCalls = 0;
    const { client, requests } = makeClient({
      results: [
        {
          status: 'runs_active',
          runningSessions: [
            { sessionId: 's1', agentIds: ['a1'], title: '日报会话', runCount: 1 },
            { sessionId: 's2', agentIds: ['a1'], title: null, runCount: 2 },
          ],
        },
        { status: 'restarting' },
      ],
      health: () => {
        healthCalls += 1;
        return Promise.resolve({ status: 'ok', agents: [], startedAt: healthCalls < 3 ? 1000 : 2000 });
      },
    });
    render(<ServiceRestartButton client={client} pollIntervalMs={5} pollTimeoutMs={2000} />);
    fireEvent.click(screen.getByTestId('service-restart-button'));
    await waitFor(() =>
      expect(screen.getByTestId('service-restart-status').textContent).toContain('服务已恢复'),
    );
    expect(confirmSpy).toHaveBeenCalledTimes(1);
    const message = String(confirmSpy.mock.calls[0]?.[0] ?? '');
    expect(message).toContain('日报会话');
    expect(message).toContain('s2');
    expect(message).toContain('1 个 run');
    expect(message).toContain('重启服务会中断这些会话');
    expect(requests).toEqual([[], ['s1', 's2']]);
  });

  it('确认框取消 → 不发第二次请求（取消可取消重启），回到可再点状态', async () => {
    const confirmSpy = vi.spyOn(window, 'confirm').mockReturnValue(false);
    const { client, requests } = makeClient({
      results: [
        {
          status: 'runs_active',
          runningSessions: [{ sessionId: 's1', agentIds: ['a1'], title: null, runCount: 1 }],
        },
      ],
    });
    render(<ServiceRestartButton client={client} pollIntervalMs={5} pollTimeoutMs={2000} />);
    fireEvent.click(screen.getByTestId('service-restart-button'));
    await waitFor(() =>
      expect(screen.getByTestId('service-restart-button').hasAttribute('disabled')).toBe(false),
    );
    expect(confirmSpy).toHaveBeenCalledTimes(1);
    expect(requests).toEqual([[]]);
    expect(screen.queryByTestId('service-restart-status')).toBeNull();
  });

  it('部署不可重启（503）→ 明示原因，不假装已重启', async () => {
    const { client, requests } = makeClient({
      results: [
        {
          status: 'unavailable',
          error: 'service_restart_unavailable: this deployment has no service control wiring',
        },
      ],
    });
    render(<ServiceRestartButton client={client} pollIntervalMs={5} pollTimeoutMs={2000} />);
    fireEvent.click(screen.getByTestId('service-restart-button'));
    await waitFor(() =>
      expect(screen.getByTestId('service-restart-status').textContent).toContain(
        'service_restart_unavailable',
      ),
    );
    expect(requests).toEqual([[]]);
  });
});
