/**
 * IntegrationActivityPanel — 集成页右栏「活动」页签（arch/integrations-ux.md §8）。
 *
 * 配置/活动分层：活动页签只读展示选中渠道实例的运行痕迹——
 * 发送记录（audit/notifications.jsonl 投影）与回复收件箱（replies.jsonl）。
 * 两个数据源进入即自动加载、共用刷新、各自独立 fail-loud；
 * 默认按当前实例归属过滤（审计按端点 id、回复按渠道实例名），可切「全部实例」。
 * 回复收件箱保留可见性红线：关联失败（unlinked）/非目标/策略拦截一律可见，
 * 未认证读取正文脱敏如实显示。
 */
import { useCallback, useEffect, useMemo, useState } from 'react';
import { useT } from '../i18n/react';

/** 审计记录的最小结构面（NotificationAuditRecordDto 满足） */
export interface ActivityAuditEntry {
  ts: number;
  type: string;
  endpointId: string;
  detail?: Record<string, unknown>;
}

/** 回复记录投影（ReplyLogView 满足；便于测试注入） */
export interface ActivityReplyEntry {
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
}

/** 端点归属信息（端点 channel = 渠道实例名） */
export interface ActivityEndpoint {
  id: string;
  name: string;
  channel: string;
}

export interface ActivityClient {
  listNotificationAuditLog(limit?: number): Promise<ActivityAuditEntry[]>;
  listNotificationReplies(opts?: {
    endpointId?: string;
    ref?: string;
    includeConsumed?: boolean;
    limit?: number;
  }): Promise<{ replies: ActivityReplyEntry[]; errors: string[] }>;
}

type ActivityView = 'delivery' | 'replies';

/** 审计事件类型 → 本地化标签；未知类型原样显示（诚实回退，不硬造） */
function auditTypeLabel(type: string, t: ReturnType<typeof useT>): string {
  switch (type) {
    case 'endpoint_created':
      return t('integrations.timeline.endpointCreated');
    case 'endpoint_updated':
      return t('integrations.timeline.endpointUpdated');
    case 'endpoint_deleted':
      return t('integrations.timeline.endpointDeleted');
    case 'pairing_issued':
      return t('integrations.timeline.issued');
    case 'pairing_verified':
      return t('integrations.timeline.verified');
    case 'pairing_voided':
      return t('integrations.timeline.voided');
    case 'update_refused':
      return t('integrations.timeline.updateRefused');
    case 'pairing_issue_refused':
      return t('integrations.timeline.issueRefused');
    case 'pairing_verify_refused':
      return t('integrations.timeline.verifyRefused');
    case 'pairing_send_failed':
      return t('integrations.timeline.sendFailed');
    case 'pairing_code_mismatch':
      return t('integrations.timeline.codeMismatch');
    case 'pairing_expired':
      return t('integrations.timeline.expired');
    case 'send_denied_rate_limit':
      return t('integrations.timeline.deniedRateLimit');
    case 'send_denied_pairing':
      return t('integrations.timeline.deniedPairing');
    default:
      return type;
  }
}

/** 审计事件语气：正常操作中性 / 发码信息 / 通过成功 / 拒绝警告 / 失败错误 */
function auditTone(type: string): string {
  switch (type) {
    case 'pairing_verified':
      return 'ok';
    case 'pairing_issued':
      return 'info';
    case 'update_refused':
    case 'pairing_issue_refused':
    case 'pairing_verify_refused':
    case 'pairing_expired':
    case 'send_denied_rate_limit':
    case 'send_denied_pairing':
      return 'warn';
    case 'pairing_send_failed':
    case 'pairing_code_mismatch':
      return 'error';
    default:
      return 'muted';
  }
}

function dispositionLabel(d: string, t: ReturnType<typeof useT>): string {
  if (d === 'claimed') return t('integrations.replies.claimed');
  if (d === 'triggered') return t('integrations.replies.triggered');
  if (d === 'resumed') return t('integrations.replies.resumed');
  return t('integrations.replies.inbox');
}

function dispositionTone(d: ActivityReplyEntry['disposition']): string {
  return d === 'inbox' ? 'warn' : 'ok';
}

function formatDetailValue(value: unknown): string {
  if (typeof value === 'object' && value !== null) {
    try {
      return JSON.stringify(value);
    } catch {
      // 循环引用等不可序列化值：回退 String，仍显示而非吞掉
      return String(value);
    }
  }
  return String(value);
}

function changedFieldLabel(field: string, t: ReturnType<typeof useT>): string {
  switch (field) {
    case 'name':
      return t('integrations.timeline.fieldName');
    case 'channel':
      return t('integrations.timeline.fieldChannel');
    case 'target':
      return t('integrations.timeline.fieldTarget');
    default:
      return field;
  }
}

/** detail 键值 → 可读元数据：时间戳转本地时间、changed 字段名本地化，未知键保留 key: value */
function formatDetailEntry(
  [key, value]: [string, unknown],
  t: ReturnType<typeof useT>,
): string {
  if (key === 'expiresAt' && typeof value === 'number') {
    return `${t('integrations.timeline.detailExpiresAt')} ${new Date(value).toLocaleString()}`;
  }
  if (key === 'changed' && typeof value === 'string') {
    const fields = value
      .split(',')
      .filter((f) => f.length > 0)
      .map((f) => changedFieldLabel(f, t))
      .join(', ');
    return `${t('integrations.timeline.detailChanged')}: ${fields}`;
  }
  if (key === 'reason') {
    return `${t('integrations.timeline.detailReason')}: ${formatDetailValue(value)}`;
  }
  return `${key}: ${formatDetailValue(value)}`;
}

export function IntegrationActivityPanel({
  client,
  instanceName,
  endpoints,
}: {
  client: ActivityClient;
  instanceName: string;
  endpoints: ActivityEndpoint[];
}): React.ReactElement {
  const t = useT();
  const [view, setView] = useState<ActivityView>('delivery');
  const [audit, setAudit] = useState<ActivityAuditEntry[] | null>(null);
  const [auditError, setAuditError] = useState<string | null>(null);
  const [replies, setReplies] = useState<ActivityReplyEntry[] | null>(null);
  const [replyErrors, setReplyErrors] = useState<string[]>([]);
  const [repliesError, setRepliesError] = useState<string | null>(null);
  const [loading, setLoading] = useState(false);

  const load = useCallback(async () => {
    setLoading(true);
    // 两个源独立取数：单个失败不牵连另一个（fail-loud 到各自错误位，不静默当空）
    const [auditResult, repliesResult] = await Promise.allSettled([
      client.listNotificationAuditLog(),
      client.listNotificationReplies({ limit: 20 }),
    ]);
    if (auditResult.status === 'fulfilled') {
      setAudit(auditResult.value);
      setAuditError(null);
    } else {
      setAuditError(
        auditResult.reason instanceof Error ? auditResult.reason.message : String(auditResult.reason),
      );
    }
    if (repliesResult.status === 'fulfilled') {
      setReplies(repliesResult.value.replies);
      setReplyErrors(repliesResult.value.errors);
      setRepliesError(null);
    } else {
      setRepliesError(
        repliesResult.reason instanceof Error
          ? repliesResult.reason.message
          : String(repliesResult.reason),
      );
    }
    setLoading(false);
  }, [client]);

  useEffect(() => {
    void load();
  }, [load]);

  const instanceEndpointIds = useMemo(
    () => new Set(endpoints.filter((e) => e.channel === instanceName).map((e) => e.id)),
    [endpoints, instanceName],
  );

  const endpointLabel = useCallback(
    (id: string): string => {
      const ep = endpoints.find((e) => e.id === id);
      return ep ? ep.name : t('integrations.state.missing', { id });
    },
    [endpoints, t],
  );

  const visibleAudit = useMemo(() => {
    if (audit === null) return [];
    return audit.filter((e) => instanceEndpointIds.has(e.endpointId));
  }, [audit, instanceEndpointIds]);

  const visibleReplies = useMemo(() => {
    if (replies === null) return [];
    return replies.filter((r) => r.channel === instanceName);
  }, [replies, instanceName]);

  return (
    <section className="integration-section integration-activity" aria-label={t('integrations.activity.title')}>
      <div className="integration-section-head">
        <strong>{t('integrations.activity.title')}</strong>
        <div className="integration-activity-toolbar">
          <button
            type="button"
            className="btn-ghost small"
            disabled={loading}
            onClick={() => void load()}
          >
            {t('integrations.replies.refresh')}
          </button>
        </div>
      </div>
      <p className="integration-item-sub">
        {t('integrations.activity.hintInstance', { name: instanceName })}
      </p>

      <div className="integration-activity-tabs" role="tablist">
        <button
          type="button"
          role="tab"
          aria-selected={view === 'delivery'}
          className={view === 'delivery' ? 'btn-tab btn-tab-active' : 'btn-tab'}
          onClick={() => setView('delivery')}
        >
          {t('integrations.activity.delivery')}
          {audit !== null ? ` (${visibleAudit.length})` : ''}
        </button>
        <button
          type="button"
          role="tab"
          aria-selected={view === 'replies'}
          className={view === 'replies' ? 'btn-tab btn-tab-active' : 'btn-tab'}
          onClick={() => setView('replies')}
        >
          {t('integrations.replies.title')}
          {replies !== null ? ` (${visibleReplies.length})` : ''}
        </button>
      </div>

      {view === 'delivery' ? (
        <div role="tabpanel" className="integration-activity-panel">
          <p className="integration-item-sub">{t('integrations.timeline.hint')}</p>
          {auditError !== null && <div className="dialog-note">{auditError}</div>}
          {audit === null ? (
            auditError === null ? (
              // 加载中不显空态（不把加载中说成「暂无」）
              <p className="integration-item-sub">…</p>
            ) : null
          ) : visibleAudit.length === 0 ? (
            <p className="integration-item-sub">{t('integrations.timeline.empty')}</p>
          ) : (
            <ul className="integration-feed">
              {visibleAudit.map((e, idx) => (
                <li key={`${e.ts}-${idx}`} className="integration-feed-row">
                  <div className="integration-feed-line">
                    <strong className="integration-feed-title">
                      {endpointLabel(e.endpointId)}
                    </strong>
                    <span className={`integration-badge ${auditTone(e.type)}`}>
                      {auditTypeLabel(e.type, t)}
                    </span>
                    <span className="integration-feed-time">
                      {new Date(e.ts).toLocaleString()}
                    </span>
                  </div>
                  {e.detail && Object.keys(e.detail).length > 0 && (
                    <div className="integration-feed-detail">
                      {Object.entries(e.detail).map(([k, v]) => (
                        <span key={k} className="integration-feed-chip">
                          {formatDetailEntry([k, v], t)}
                        </span>
                      ))}
                    </div>
                  )}
                </li>
              ))}
            </ul>
          )}
        </div>
      ) : (
        <div role="tabpanel" className="integration-activity-panel">
          <p className="integration-item-sub">{t('integrations.replies.hint')}</p>
          {repliesError !== null && <div className="dialog-note">{repliesError}</div>}
          {replyErrors.map((err, i) => (
            // key 用序号（重复损坏行文本会撞 key）
            <p key={`${i}-${err.slice(0, 12)}`} className="integration-item-error">
              {t('integrations.replies.corrupt')}: {err}
            </p>
          ))}
          {replies === null ? (
            repliesError === null ? (
              <p className="integration-item-sub">…</p>
            ) : null
          ) : visibleReplies.length === 0 ? (
            <p className="integration-item-sub">{t('integrations.replies.empty')}</p>
          ) : (
            <ul className="integration-feed">
              {visibleReplies.map((r) => (
                <li key={r.ref} className="integration-feed-row">
                  <div className="integration-feed-line">
                    <strong>{r.senderLabel ?? r.channel}</strong>
                    <span className={`integration-badge ${dispositionTone(r.disposition)}`}>
                      {dispositionLabel(r.disposition, t)}
                    </span>
                    <span className="integration-item-sub">
                      {r.attribution === 'target'
                        ? t('integrations.replies.target')
                        : t('integrations.replies.nonTarget')}
                    </span>
                    {r.reason ? (
                      <span className="integration-badge muted">{r.reason}</span>
                    ) : null}
                    <span className="integration-feed-time">{new Date(r.at).toLocaleString()}</span>
                  </div>
                  <p className="integration-reply-content">
                    {r.contentRedacted === true
                      ? t('integrations.replies.redacted')
                      : r.content}
                  </p>
                  <div className="integration-feed-detail">
                    <span className="integration-feed-chip">
                      {r.correlation.messageRef
                        ? `→ ${r.correlation.messageRef}`
                        : t('integrations.replies.unlinked')}
                    </span>
                    <span className="integration-feed-chip">{r.channel}</span>
                  </div>
                </li>
              ))}
            </ul>
          )}
        </div>
      )}
    </section>
  );
}
