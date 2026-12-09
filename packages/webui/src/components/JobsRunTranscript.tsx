/**
 * 执行历史的会话全文查看器（arch/jobs.md §5）：折叠展开按需拉取消息，
 * 只读渲染（jobOrigin 会话在工作台历史隐藏，此为其唯一日常查看入口）。
 */

import { useEffect, useState } from 'react';
import { OctopiClient, type MessageRecord } from '@octopi-agent/gateway/web/sdk/client';
import { useT } from '../i18n/react';

function contentText(content: unknown): string {
  if (typeof content === 'string') return content;
  if (Array.isArray(content)) {
    return content
      .map((block) => {
        if (typeof block === 'string') return block;
        if (block && typeof block === 'object' && 'text' in block) {
          const text = (block as { text?: unknown }).text;
          return typeof text === 'string' ? text : '';
        }
        return '';
      })
      .filter(Boolean)
      .join('\n');
  }
  return '';
}

export interface JobsRunTranscriptProps {
  client: OctopiClient;
  sessionId: string;
  onOpenInWorkspace?: (sessionId: string) => void;
}

/** 次执行的会话全文（懒加载；失败显式展示错误，不吞） */
export function JobsRunTranscript(props: JobsRunTranscriptProps): React.ReactElement {
  const t = useT();
  const [state, setState] = useState<{ loading: boolean; messages: MessageRecord[]; error?: string }>(
    { loading: true, messages: [] },
  );

  useEffect(() => {
    let alive = true;
    setState({ loading: true, messages: [] });
    props.client
      .getSessionMessages(props.sessionId, { limit: 200, direction: 'forward' })
      .then((page) => {
        if (alive) setState({ loading: false, messages: page.messages });
      })
      .catch((err: unknown) => {
        if (alive) {
          setState({
            loading: false,
            messages: [],
            error: err instanceof Error ? err.message : String(err),
          });
        }
      });
    return () => {
      alive = false;
    };
  }, [props.client, props.sessionId]);

  return (
    <div className="jobs-transcript">
      {props.onOpenInWorkspace ? (
        <div className="jobs-transcript-actions">
          <button
            type="button"
            className="btn-ghost small"
            onClick={() => props.onOpenInWorkspace?.(props.sessionId)}
          >
            {t('jobs.session.openInPlayground')}
          </button>
        </div>
      ) : null}
      {state.loading ? <div className="jobs-hint">…</div> : null}
      {state.error ? <div className="jobs-banner error">{state.error}</div> : null}
      {state.messages.map((msg, i) => (
        <div key={`${msg.index ?? i}`} className={`jobs-transcript-msg role-${msg.role}`}>
          <div className="jobs-transcript-role">{msg.role}</div>
          <pre className="jobs-transcript-body">{contentText(msg.content)}</pre>
        </div>
      ))}
      {!state.loading && !state.error && state.messages.length === 0 ? (
        <div className="jobs-hint">—</div>
      ) : null}
    </div>
  );
}