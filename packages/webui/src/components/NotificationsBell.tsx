/**
 * 通知中心铃铛（arch/jobs.md §4）：job_runs 派生视图的轻量查看面。
 *
 * 询 + 打开时刷新；点击条目=已读并跳「定时任务」页。已读态在服务端
 * （notification_reads），多端一致。
 */

import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import {
  OctopiClient,
  type JobNotificationDto,
} from '@octopi-agent/gateway/web/sdk/client';
import { resolveDefaultBase } from '../gateway-base';
import { getConsoleKey, getRegistryToken } from '../console-key';
import { useT } from '../i18n/react';

function shortTime(ts?: number): string {
  if (!ts) return '—';
  return new Date(ts).toLocaleString();
}

export interface NotificationsBellProps {
  /** 点条目后跳「定时任务」管理页 */
  onOpenJobs: () => void;
}

/** 顶栏铃铛 + 下拉通知列表（未读徽标；正常时零占位） */
export function NotificationsBell(props: NotificationsBellProps): React.ReactElement | null {
  const t = useT();
  const client = useMemo(
    () =>
      new OctopiClient({
        baseUrl: resolveDefaultBase(),
        apiKey: getConsoleKey() || undefined,
        registryToken: getRegistryToken() || undefined,
      }),
    [],
  );
  const [items, setItems] = useState<JobNotificationDto[]>([]);
  const [open, setOpen] = useState(false);
  const rootRef = useRef<HTMLDivElement | null>(null);

  const refresh = useCallback(async (): Promise<void> => {
    try {
      setItems(await client.listNotifications({ limit: 20 }));
    } catch {
      // 通知中心是辅助面：拉取失败静默保留旧列表，不打断工作流
    }
  }, [client]);

  useEffect(() => {
    void refresh();
    const timer = window.setInterval(() => void refresh(), 60_000);
    return () => window.clearInterval(timer);
  }, [refresh]);

  useEffect(() => {
    if (!open) return undefined;
    const onDocClick = (e: MouseEvent): void => {
      if (rootRef.current && !rootRef.current.contains(e.target as Node)) {
        setOpen(false);
      }
    };
    document.addEventListener('click', onDocClick);
    return () => document.removeEventListener('click', onDocClick);
  }, [open]);

  const unread = useMemo(() => items.filter((n) => !n.read).length, [items]);
  // 没有任何执行记录时零占位（不摆空铃铛）
  if (items.length === 0) return null;

  return (
    <div className="notifications-bell" ref={rootRef}>
      <button
        type="button"
        className={open ? 'btn-secondary small btn-focus-active' : 'btn-ghost small'}
        onClick={() => {
          setOpen((v) => !v);
          void refresh();
        }}
        aria-label={t('notifications.title')}
      >
        🔔
        {unread > 0 ? <span className="notifications-badge">{unread}</span> : null}
      </button>
      {open ? (
        <div className="notifications-panel">
          <div className="notifications-head">
            <strong>{t('notifications.title')}</strong>
            <button
              type="button"
              className="btn-ghost small"
              onClick={() => {
                void client.markAllNotificationsRead().then(() => refresh());
              }}
            >
              {t('notifications.markAll')}
            </button>
          </div>
          {items.map((n) => (
            <button
              key={n.id}
              type="button"
              className={`notifications-row${n.read ? '' : ' unread'}`}
              onClick={() => {
                void client.markNotificationRead(n.id).then(() => refresh());
                props.onOpenJobs();
                setOpen(false);
              }}
            >
              <span
                className={`chip status-${n.status === 'ok' ? 'ok' : n.status === 'failed' ? 'failed' : 'muted'}`}
              >
                {n.status === 'ok'
                  ? t('jobs.status.ok')
                  : n.status === 'failed'
                    ? t('jobs.status.failed')
                    : t('jobs.status.skipped')}
              </span>
              <span className="notifications-time">{shortTime(n.startedAt ?? n.createdAt)}</span>
              <span className="notifications-summary">
                {n.resultSummary || n.error || '—'}
              </span>
            </button>
          ))}
          {items.length === 0 ? <div className="jobs-hint">{t('notifications.empty')}</div> : null}
        </div>
      ) : null}
    </div>
  );
}