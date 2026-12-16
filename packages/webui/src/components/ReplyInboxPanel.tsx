/**
 * ReplyInboxPanel — 回复收件箱管理面（arch/outbound-messaging.md §5「管理面可见」）。
 *
 * 「关联失败宁可 unlinked 可见」的可见性保证：去向为收件箱的回复（含关联失败、
 * 非本人、策略拦截）在此只读展示；消费面在 agent 的 read_replies 工具。
 * 未认证读取正文脱敏（contentRedacted）——面板如实显示「需认证查看」。
 */
import { useCallback, useEffect, useState } from 'react';
import { useT } from '../i18n/react';

/** 结构化 client 依赖（OctopiClient 满足；便于测试注入） */
export interface ReplyInboxClient {
  listNotificationReplies(opts?: {
    endpointId?: string;
    ref?: string;
    includeConsumed?: boolean;
    limit?: number;
  }): Promise<{
    replies: Array<{
      ref: string;
      at: number;
      channel: string;
      senderLabel?: string;
      content: string;
      contentRedacted?: boolean;
      correlation: { method: string; messageRef?: string };
      disposition: 'claimed' | 'triggered' | 'resumed' | 'inbox';
      attribution: 'target' | 'non-target';
      reason?: string;
    }>;
    errors: string[];
  }>;
}

function dispositionLabel(d: string, t: ReturnType<typeof useT>): string {
  if (d === 'claimed') return t('integrations.replies.claimed');
  if (d === 'triggered') return t('integrations.replies.triggered');
  if (d === 'resumed') return t('integrations.replies.resumed');
  return t('integrations.replies.inbox');
}

export function ReplyInboxPanel({ client }: { client: ReplyInboxClient }): React.ReactElement {
  const t = useT();
  const [replies, setReplies] = useState<Awaited<ReturnType<ReplyInboxClient['listNotificationReplies']>>['replies']>([]);
  const [errors, setErrors] = useState<string[]>([]);
  const [loadError, setLoadError] = useState<string | null>(null);
  const [loading, setLoading] = useState(false);

  const refresh = useCallback(async () => {
    setLoading(true);
    try {
      // 默认只列收件箱面（去向=待拉取）；已消费去向经工具 includeConsumed 看
      const view = await client.listNotificationReplies({ limit: 20 });
      setReplies(view.replies);
      setErrors(view.errors);
      setLoadError(null);
    } catch (err) {
      setLoadError(err instanceof Error ? err.message : String(err));
    } finally {
      setLoading(false);
    }
  }, [client]);

  useEffect(() => {
    void refresh();
  }, [refresh]);

  return (
    <section className="integration-section" aria-label={t('integrations.replies.title')}>
      <div className="integration-head">
        <h3>{t('integrations.replies.title')}</h3>
        <button type="button" className="btn-ghost" onClick={() => void refresh()} disabled={loading}>
          {t('integrations.replies.refresh')}
        </button>
      </div>
      <p className="integration-item-sub">{t('integrations.replies.hint')}</p>
      {loadError !== null && <p className="integration-item-error">{loadError}</p>}
      {errors.map((e, i) => (
        // key 用序号（review L6：重复损坏行文本会撞 key）
        <p key={`${i}-${e.slice(0, 12)}`} className="integration-item-error">
          {t('integrations.replies.corrupt')}: {e}
        </p>
      ))}
      {loading ? (
        // 加载中不显空态（review L6：假空=把加载中说成「暂无」）
        <p className="integration-item-sub">…</p>
      ) : replies.length === 0 ? (
        <p className="integration-item-sub">{t('integrations.replies.empty')}</p>
      ) : (
        <ul className="integration-list">
          {replies.map((r) => (
            <li key={r.ref} className="integration-row">
              <div className="integration-row-main">
                <strong>{r.senderLabel ?? r.channel}</strong>
                <span className="integration-item-sub">{new Date(r.at).toLocaleString()}</span>
                <span className="integration-item-sub">{dispositionLabel(r.disposition, t)}</span>
                {/* 账面诚实（review L7）：未续跑/未认领的 machine reason 不能吞成「收件箱」 */}
                {r.reason ? <span className="integration-item-sub">({r.reason})</span> : null}
                <span className="integration-item-sub">
                  {r.attribution === 'target' ? t('integrations.replies.target') : t('integrations.replies.nonTarget')}
                </span>
                {r.correlation.messageRef ? (
                  <span className="integration-item-sub">→ {r.correlation.messageRef}</span>
                ) : (
                  <span className="integration-item-sub">{t('integrations.replies.unlinked')}</span>
                )}
              </div>
              <div className="integration-item-sub">
                {r.contentRedacted === true ? t('integrations.replies.redacted') : r.content}
              </div>
            </li>
          ))}
        </ul>
      )}
    </section>
  );
}
