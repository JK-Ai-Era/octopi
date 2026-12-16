// @vitest-environment jsdom
/**
 * ReplyInboxPanel（arch/outbound-messaging.md §5 管理面可见）回归钉：
 * - 收件箱条目渲染：未关联如实显示「未关联」（关联失败绝不静默消失）。
 * - contentRedacted：未认证读取正文不出，显示脱敏提示（不装有内容）。
 * - errors/加载失败上浮（fail-loud，不静默当空）。
 * - 刷新按钮重新拉取。
 */
import { describe, expect, it, vi } from 'vitest';
import { fireEvent, render, screen, waitFor } from '@testing-library/react';
import { ReplyInboxPanel, type ReplyInboxClient } from './ReplyInboxPanel';

function clientFixture(over: Partial<Awaited<ReturnType<ReplyInboxClient['listNotificationReplies']>>> = {}): ReplyInboxClient & {
  listNotificationReplies: ReturnType<typeof vi.fn>;
} {
  const listNotificationReplies = vi.fn(async () => ({
    replies: [
      {
        ref: 'rep-1',
        at: 1_700_000_000_000,
        channel: 'weixin',
        senderLabel: '大哥',
        content: '好的',
        correlation: { method: 'unlinked' },
        disposition: 'inbox' as const,
        attribution: 'target' as const,
        reason: 'unlinked' as const,
      },
    ],
    errors: [],
    ...over,
  }));
  return { listNotificationReplies };
}

describe('ReplyInboxPanel', () => {
  it('渲染收件箱条目；未关联如实标注（unlinked 可见红线）', async () => {
    const client = clientFixture();
    const { container, findByText } = render(<ReplyInboxPanel client={client} />);
    await findByText('好的');
    expect(container.textContent).toContain('大哥');
    expect(container.textContent).toContain('未关联');
  });

  it('contentRedacted：正文不出，显示脱敏提示', async () => {
    const client = clientFixture({
      replies: [
        {
          ref: 'rep-2',
          at: 1,
          channel: 'feishu',
          content: '',
          contentRedacted: true,
          correlation: { method: 'message-id', messageRef: 'msg-1' },
          disposition: 'inbox',
          attribution: 'non-target',
          reason: 'non-target',
        },
      ],
      errors: [],
    });
    const { findByText, container } = render(<ReplyInboxPanel client={client} />);
    await findByText('（正文需认证后查看）');
    expect(container.textContent).toContain('msg-1');
    expect(container.textContent).toContain('非目标本人');
  });

  it('损坏行错误与加载失败都上浮（fail-loud 不静默）', async () => {
    const ok = clientFixture({ errors: ['corrupt line skipped: x'] });
    const { findByText } = render(<ReplyInboxPanel client={ok} />);
    await findByText(/记录损坏/);

    const failing: ReplyInboxClient = {
      listNotificationReplies: vi.fn(async () => {
        throw new Error('reply_log_unavailable');
      }),
    };
    const { findByText: findErr } = render(<ReplyInboxPanel client={failing} />);
    await findErr('reply_log_unavailable');
  });

  it('加载中不假空（review L6：不把加载中说成「暂无」）', async () => {
    let resolve!: (v: Awaited<ReturnType<ReplyInboxClient['listNotificationReplies']>>) => void;
    const pending = new Promise<Awaited<ReturnType<ReplyInboxClient['listNotificationReplies']>>>((r) => {
      resolve = r;
    });
    const client: ReplyInboxClient = { listNotificationReplies: vi.fn(() => pending) };
    const { queryByText, findByText } = render(<ReplyInboxPanel client={client} />);
    // 挂起中：不渲染空态文案
    expect(queryByText('暂无待处理回复')).toBeNull();
    resolve({ replies: [], errors: [] });
    await findByText('暂无待处理回复');
  });

  it('刷新按钮重新拉取', async () => {
    const client = clientFixture();
    render(<ReplyInboxPanel client={client} />);
    await waitFor(() => expect(client.listNotificationReplies).toHaveBeenCalledTimes(1));
    fireEvent.click(screen.getByRole('button', { name: '刷新' }));
    await waitFor(() => expect(client.listNotificationReplies).toHaveBeenCalledTimes(2));
  });
});
