/**
 * 会话条目卡片（工作台与定时任务执行回放共用的唯一渲染件）。
 *
 * 从 ChatWorkspace 抽出：同一套 user/assistant/tool/system 呈现（Markdown 正文、
 * 思考折叠、工具卡、系统提示条）。禁止在别处另起一套原始文本 dump——呈现语义
 * 只有这一份。数据面配 `ConversationAdapter.buildHistoryItems`（systemPrompt 在
 * 投影层跳过，见 gateway web/conversation/adapter.ts）。
 */
import { useState } from 'react';
import { useT } from '../i18n/react';
import { MarkdownMessage } from './MarkdownMessage';
import { ErrorCard, classifyFlowError } from './ErrorCard';
import type {
  ConversationItem,
  UserConversationItem,
  AssistantConversationItem,
  ToolConversationItem,
  SystemConversationItem,
} from '@octopi-agent/gateway/web/conversation/types';

export function formatTimestamp(ts: number | undefined | null): string {
  if (!ts || typeof ts !== 'number' || isNaN(ts)) return '';
  const d = new Date(ts);
  if (isNaN(d.getTime())) return '';
  const now = new Date();
  const isToday = d.getFullYear() === now.getFullYear() && d.getMonth() === now.getMonth() && d.getDate() === now.getDate();
  const time = d.toLocaleTimeString(undefined, { hour: '2-digit', minute: '2-digit' });
  if (isToday) return time;
  const isSameYear = d.getFullYear() === now.getFullYear();
  const dateStr = isSameYear
    ? d.toLocaleDateString(undefined, { month: '2-digit', day: '2-digit' })
    : d.toLocaleDateString(undefined, { year: 'numeric', month: '2-digit', day: '2-digit' });
  return `${dateStr} ${time}`;
}

// ── Tool Card (shared between conversation and timeline) ──

export function ToolCard({ item }: { item: ToolConversationItem }) {
  const [expanded, setExpanded] = useState(false);
  const t = useT();
  const statusColor = item.status === 'success' ? 'var(--color-ok)' : item.status === 'error' ? 'var(--color-error)' : 'var(--color-warn)';
  const hasDetails = item.args !== undefined || item.result !== undefined || item.summary !== undefined;

  return (
    <div className="msg-tool">
      <div
        className="msg-tool-header"
        onClick={() => hasDetails && setExpanded(v => !v)}
      >
        {hasDetails && (
          <span className={`expand-arrow ${expanded ? 'expand-arrow-open' : ''}`}>▶</span>
        )}
        <span className="msg-tool-name" style={{ color: statusColor }}>
          {item.purpose ? `${item.toolName}: ${item.purpose}` : item.toolName}
        </span>
        <span className={item.status === 'error' ? 'status-error' : item.status === 'success' ? 'status-ok' : 'status-warn'}>{item.status}</span>
        <span className="small muted">{item.toolCallId}</span>
      </div>

      {item.status === 'running' && (
        <div className="tool-progress">
          <div className="tool-progress-bar" />
        </div>
      )}

      {item.error && (() => {
        // 域×档：工具错误不套 provider 文案——可自救（self-heal）低调一行不进卡，
        // 仅内部异常（support）才出错误卡（带诊断 ID + raw 折叠，统一走 ErrorCard）
        const c = classifyFlowError(item.error, 'tool');
        if (c.level === 'self-heal') {
          return (
            <div className="small muted" style={{ marginTop: 4 }} title={item.error}>
              ⚠ {c.title}——{c.detail}
            </div>
          );
        }
        return (
          <div style={{ marginTop: 4 }}>
            <ErrorCard item={{ id: `tool-${item.id}`, at: Date.now(), ...c }} />
          </div>
        );
      })()}

      {expanded && (
        <div className="msg-tool-details">
          {item.args !== undefined && (
            <div style={{ marginBottom: 6 }}>
              <div style={{ fontWeight: 600, marginBottom: 2 }}>{t('chatWorkspace.toolArgs')}</div>
              <pre>{typeof item.args === 'string' ? item.args : JSON.stringify(item.args, null, 2)}</pre>
            </div>
          )}
          {item.result !== undefined && (
            <div style={{ marginBottom: 6 }}>
              <div style={{ fontWeight: 600, marginBottom: 2 }}>{t('chatWorkspace.toolResult')}</div>
              <pre>{typeof item.result === 'string' ? item.result : JSON.stringify(item.result, null, 2)}</pre>
            </div>
          )}
          {item.summary && (
            <div>
              <div style={{ fontWeight: 600, marginBottom: 2 }}>{t('chatWorkspace.toolSummary')}</div>
              <div className="small muted">{item.summary}</div>
            </div>
          )}
        </div>
      )}
    </div>
  );
}

// ── Conversation Item Card ──

export function ConversationItemCard({
  item,
  onBranch,
  onEditResend,
}: {
  item: ConversationItem;
  onBranch?: (sourceIndex: number) => void;
  onEditResend?: (sourceIndex: number | undefined, content: string) => void;
}) {
  const [editing, setEditing] = useState(false);
  const [draft, setDraft] = useState('');
  const t = useT();
  switch (item.role) {
    case 'user': {
      const u = item as UserConversationItem;
      // 会话第一条用户气泡没有「更早历史」可分叉
      const canBranch = typeof u.sourceIndex === 'number' && u.sourceIndex > 0 && onBranch;
      return (
        <div className="msg-user">
          <div className={`msg-user-bubble${editing ? ' editing' : ''}`}>
            <div className="msg-user-label">
              {t('chatWorkspace.roleUser')}
              {canBranch && (
                <button
                  className="btn-secondary"
                  style={{ marginLeft: 8, padding: '1px 8px', fontSize: 12 }}
                  title={t('chatWorkspace.branchTitle')}
                  onClick={() => onBranch!(u.sourceIndex!)}
                >
                  {t('chatWorkspace.branch')}
                </button>
              )}
              {u.editResendable && onEditResend && !editing && (
                <button
                  className="btn-secondary"
                  style={{ marginLeft: 8, padding: '1px 8px', fontSize: 12 }}
                  title={t('chatWorkspace.editResendTitle')}
                  onClick={() => {
                    setDraft(u.content);
                    setEditing(true);
                  }}
                >
                  {t('chatWorkspace.editResend')}
                </button>
              )}
            </div>
            {editing ? (
              <div style={{ marginTop: 6 }}>
                <textarea
                  className="msg-user-edit"
                  value={draft}
                  onChange={(e) => setDraft(e.target.value)}
                  rows={5}
                  autoFocus
                />
                <div className="small" style={{ marginTop: 8, display: 'flex', gap: 8, justifyContent: 'flex-end' }}>
                  <button
                    className="btn-primary"
                    onClick={() => {
                      const text = draft.trim();
                      if (!text) return;
                      setEditing(false);
                      onEditResend?.(u.sourceIndex, text);
                    }}
                  >
                    {t('chatWorkspace.resend')}
                  </button>
                  <button className="btn-secondary" onClick={() => setEditing(false)}>
                    {t('chatWorkspace.cancel')}
                  </button>
                </div>
              </div>
            ) : (
              <div className="msg-user-content">{u.content}</div>
            )}
          </div>
        </div>
      );
    }
    case 'assistant': {
      const a = item as AssistantConversationItem;
      const borderColor = a.status === 'streaming' ? '#93c5fd' : a.status === 'error' ? '#fca5a5' : 'var(--color-border)';
      return (
        <div className="msg-assistant">
          <div className="msg-assistant-header">
            <span>{t('chatWorkspace.roleAssistant')}</span>
            {a.status === 'streaming' && (
              // 仅思考流（llm_thinking_delta）阶段正文仍为空：显示「思考中」；正文出现后才进入「流式输出中」
              <span className="status-ok">· {a.content.trim() ? t('chatWorkspace.statusStreaming') : t('chatWorkspace.statusThinking')}</span>
            )}
            {a.status === 'error' && <span className="status-error">· {t('chatWorkspace.statusError')}</span>}
            {a.status === 'aborted' && <span className="status-neutral">· {t('chatWorkspace.statusAborted')}</span>}
            {formatTimestamp(a.createdAt) && <span className="muted">{formatTimestamp(a.createdAt)}</span>}
          </div>
          <div className="panel msg-assistant-body" style={{ borderColor }}>
            {a.reasoning && a.reasoning.trim() && (
              <details className="msg-reasoning">
                <summary className="small muted">{t('chatWorkspace.reasoning')}</summary>
                <div className="msg-reasoning-body small muted">
                  <MarkdownMessage content={a.reasoning} />
                </div>
              </details>
            )}
            <div className="msg-assistant-content">
              {a.content ? (
                <MarkdownMessage content={a.content} />
              ) : a.reasoning ? (
                // 仅有思考时正文留白，思考已在上方折叠区
                null
              ) : a.error ? (
                <span className="muted small">{t('chatWorkspace.errorSeeBelow')}</span>
              ) : (
                t('chatWorkspace.emptyContent')
              )}
            </div>
            {a.error && (() => {
              const c = classifyFlowError(a.error, 'provider');
              return (
                <div className="small status-error" style={{ marginTop: 6 }} title={a.error}>
                  ⚠ {c.title}——{c.detail}
                  {c.diagnosticId ? t('chatWorkspace.diagnosticId', { id: c.diagnosticId }) : ''}
                </div>
              );
            })()}
          </div>
        </div>
      );
    }
    case 'tool':
      return <ToolCard item={item as ToolConversationItem} />;
    case 'system': {
      const s = item as SystemConversationItem;
      const variant = (s.kind === 'error' || s.kind === 'blocked') ? 'msg-system-error'
        : s.kind === 'warning' ? 'msg-system-warning' : 'msg-system-info';
      return (
        <div className="msg-system">
          <div className={`msg-system-inner ${variant}`}>
            <strong>{s.kind}</strong>
            <span className="muted">{s.message}</span>
            {formatTimestamp(s.createdAt) && <span className="muted" style={{ marginLeft: 6 }}>{formatTimestamp(s.createdAt)}</span>}
          </div>
        </div>
      );
    }
    default:
      return null;
  }
}
