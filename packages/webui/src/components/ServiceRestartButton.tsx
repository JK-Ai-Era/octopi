/**
 * ServiceRestartButton — 服务重启触发器（设置/服务页与插件页「需重启生效」引导共用）。
 *
 * 流程（产品规约）：POST /service/restart 先探测在途 Run —— 有则列会话
 * 「重启会中断这些会话」二次确认（取消 = 不重启）；受理后轮询 /health 等服务恢复
 * （必须先观测到一次不可达再认恢复，防把旧进程尾声当恢复）。只重启，不做停止。
 */

import { useCallback, useEffect, useRef, useState } from 'react';
import type { OctopiClient } from '@octopi-agent/gateway/web/sdk/client';
import { useT } from '../i18n/react';

type RestartPhase = 'idle' | 'probing' | 'restarting' | 'recovered' | 'failed';

export interface ServiceRestartButtonProps {
  client: OctopiClient;
  /** 按钮样式类（缺省 btn-primary small） */
  className?: string;
  /** 恢复轮询间隔（毫秒；缺省 2000。测试注入用，非部署配置） */
  pollIntervalMs?: number;
  /** 恢复轮询封顶（毫秒；缺省 150000，超时如实报失败）。测试注入用 */
  pollTimeoutMs?: number;
}

/** 恢复轮询缺省节奏：2s 一次、150s 封顶（对齐 respawn 最坏路径：90s 退出窗 +
 * 30s 拒杀宽限 + 启动 ~10s + 恢复识别；超时如实报失败，不无限转圈） */
const DEFAULT_POLL_INTERVAL_MS = 2_000;
const DEFAULT_POLL_TIMEOUT_MS = 150_000;

export function ServiceRestartButton({
  client,
  className,
  pollIntervalMs = DEFAULT_POLL_INTERVAL_MS,
  pollTimeoutMs = DEFAULT_POLL_TIMEOUT_MS,
}: ServiceRestartButtonProps): JSX.Element {
  const t = useT();
  const [phase, setPhase] = useState<RestartPhase>('idle');
  const [detail, setDetail] = useState<string | null>(null);
  /** 卸载后停轮询/停 setState（重启窗口期用户可能切页） */
  const mountedRef = useRef(true);

  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
    };
  }, []);

  /**
   * 等服务恢复（结构性判定优先，评审 m1）：
   * 1. 新实例身份确认——/health 的 startedAt 与重启前基线不同 = 恢复（快慢都成立，
   *    不依赖观测到断连）；
   * 2. 退路（旧服务端无 startedAt / 基线未取到）：先观测到一次不可达再认可达为恢复
   *    （防把旧进程尾声当恢复）。
   * 到点未确认按超时如实失败。
   *
   * @param baselineStartedAt - 重启前旧实例的 startedAt（null = 未知，走退路）
   * @returns 是否在超时前确认恢复（组件已卸载也返回 false）
   */
  const waitRecovered = useCallback(
    async (baselineStartedAt: number | null): Promise<boolean> => {
      const deadline = Date.now() + pollTimeoutMs;
      let sawDown = false;
      while (Date.now() < deadline) {
        if (!mountedRef.current) return false;
        try {
          const health = await client.health();
          if (
            baselineStartedAt !== null &&
            typeof health.startedAt === 'number' &&
            health.startedAt !== baselineStartedAt
          ) {
            return true; // 新实例身份 = 恢复（结构性证据）
          }
          if (sawDown) return true; // 退路：断后可达
          // 仍是旧实例/可达但未见过断连：继续等
        } catch {
          sawDown = true; // 重启窗口内连不上是预期，继续等
        }
        await new Promise((resolve) => setTimeout(resolve, pollIntervalMs));
      }
      return false;
    },
    [client, pollIntervalMs, pollTimeoutMs],
  );

  const requestRestart = useCallback(
    async (acknowledgedSessionIds: string[]): Promise<void> => {
      if (!mountedRef.current) return;
      setPhase('probing');
      setDetail(null);
      try {
        // 旧实例身份基线（尽力而为，在安排重启前取）：恢复判定以此识别新实例
        const baselineStartedAt = await client
          .health()
          .then((h) => h.startedAt ?? null)
          .catch(() => null);
        const result = await client.requestServiceRestart(acknowledgedSessionIds);
        if (!mountedRef.current) return;
        if (result.status === 'runs_active') {
          // 二次确认：列出在途会话；取消 = 不重启（流程在此收口）
          const list = result.runningSessions
            .map((s) =>
              t('serviceRestart.confirmLine', {
                title: s.title ?? s.sessionId,
                agents: s.agentIds.join(', '),
                runs: s.runCount,
              }),
            )
            .join('\n');
          const confirmed = window.confirm(t('serviceRestart.confirmRuns', { list }));
          if (!confirmed) {
            setPhase('idle');
            return;
          }
          await requestRestart(result.runningSessions.map((s) => s.sessionId));
          return;
        }
        if (result.status === 'unavailable') {
          setPhase('failed');
          setDetail(result.error);
          return;
        }
        // restarting：服务即将退出并拉起新实例——轮询等恢复
        setPhase('restarting');
        const recovered = await waitRecovered(baselineStartedAt);
        if (!mountedRef.current) return;
        if (recovered) {
          setPhase('recovered');
        } else {
          setPhase('failed');
          setDetail(t('serviceRestart.waitTimeout'));
        }
      } catch (err) {
        if (!mountedRef.current) return;
        setPhase('failed');
        setDetail(err instanceof Error ? err.message : String(err));
      }
    },
    [client, t, waitRecovered],
  );

  const busy = phase === 'probing' || phase === 'restarting';

  return (
    <span style={{ display: 'inline-flex', gap: 8, alignItems: 'center', flexWrap: 'wrap' }}>
      <button
        className={className ?? 'btn-primary small'}
        disabled={busy}
        data-testid="service-restart-button"
        onClick={() => void requestRestart([])}
      >
        {phase === 'probing'
          ? t('serviceRestart.probing')
          : phase === 'restarting'
            ? t('serviceRestart.restarting')
            : t('serviceRestart.label')}
      </button>
      {phase === 'recovered' && (
        <span className="small status-ok" data-testid="service-restart-status">
          {t('serviceRestart.recovered')}
        </span>
      )}
      {phase === 'failed' && (
        <span className="small status-error" data-testid="service-restart-status">
          {t('serviceRestart.failed', { error: detail ?? '' })}
        </span>
      )}
    </span>
  );
}
