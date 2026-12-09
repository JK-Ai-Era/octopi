/**
 * 任务执行会话回放（arch/jobs.md §5）。
 *
 * 呈现复用工作台同一条链：`ConversationAdapter.buildHistoryItems`（systemPrompt
 * 在投影层跳过）→ `ConversationItemCard`（与聊天视图同一套渲染件）。禁止原始文本
 * dump——systemPrompt/信封不得出现在回放里。
 */
import { useEffect, useState } from 'react';
import type { ConversationItem } from '@octopi-agent/gateway/web/conversation/types';
import { ConversationAdapter } from '@octopi-agent/gateway/web/conversation/adapter.js';
import type { OctopiClient } from '@octopi-agent/gateway/web/sdk/client';
import { useT } from '../i18n/react';
import { ConversationItemCard } from './ConversationItemCard';

export function JobsRunTranscript(props: {
  client: OctopiClient;
  sessionId: string;
  /** 固定会话的人工续聊入口；ephemeral 不传（一次性执行现场，不给交互入口） */
  onOpenInWorkspace?: (sessionId: string) => void;
}): React.ReactElement {
  const t = useT();
  const [state, setState] = useState<{ loading: boolean; items: ConversationItem[]; error?: string }>(
    { loading: true, items: [] },
  );

  useEffect(() => {
    let alive = true;
    setState({ loading: true, items: [] });
    props.client
      .getSessionMessages(props.sessionId, { limit: 200, direction: 'forward' })
      .then((page) => {
        if (alive) {
          setState({
            loading: false,
            items: ConversationAdapter.buildHistoryItems(page.messages, props.sessionId),
          });
        }
      })
      .catch((err: unknown) => {
        if (alive) {
          setState({
            loading: false,
            items: [],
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
      {state.items.map((item) => (
        <ConversationItemCard key={item.id} item={item} />
      ))}
      {!state.loading && !state.error && state.items.length === 0 ? (
        <div className="jobs-hint">{t('jobs.session.emptyTranscript')}</div>
      ) : null}
    </div>
  );
}