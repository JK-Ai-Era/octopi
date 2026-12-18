// @vitest-environment jsdom
/**
 * IntegrationActivityPanel（集成页「活动」页签）回归钉：
 * - 默认按选中实例归属过滤（发送记录按端点 id、回复按渠道实例名），可切「全部实例」。
 * - 回复收件箱：未关联如实显示「未关联」（关联失败绝不静默消失）。
 * - contentRedacted：正文不出，显示脱敏提示（不装有内容）。
 * - errors/加载失败上浮（fail-loud，不静默当空）；加载中不假空。
 * - 进入即自动加载两个数据源；刷新按钮重新拉取。
 */
import { describe, expect, it, vi } from 'vitest';
import { fireEvent, render, screen, waitFor } from '@testing-library/react';
import {
  IntegrationActivityPanel,
  type ActivityClient,
  type ActivityReplyEntry,
} from './IntegrationActivityPanel';

function reply(over: Partial<ActivityReplyEntry> = {}): ActivityReplyEntry {
  return {
    ref: 'rep-1',
    at: 1_700_000_000_000,
    channel: 'email',
    senderLabel: '大哥',
    content: '好的',
    correlation: { method: 'unlinked' },
    disposition: 'inbox',
    attribution: 'target',
    reason: 'unlinked',
    ...over,
  };
}

function clientFixture(
  over: Partial<Awaited<ReturnType<ActivityClient['listNotificationReplies']>>> = {},
): ActivityClient & {
  listNotificationAuditLog: ReturnType<typeof vi.fn>;
  listNotificationReplies: ReturnType<typeof vi.fn>;
} {
  const listNotificationAuditLog = vi.fn(async () => [
    { ts: 1_700_000_000_000, type: 'pairing_issued', endpointId: 'endpoint-a' },
  ]);
  const listNotificationReplies = vi.fn(async () => ({
    replies: [reply()],
    errors: [],
    ...over,
  }));
  return { listNotificationAuditLog, listNotificationReplies };
}

const ENDPOINTS = [
  { id: 'endpoint-a', name: '邮箱A', channel: 'email' },
  { id: 'endpoint-b', name: '微信B', channel: 'weixin' },
];

describe('IntegrationActivityPanel', () => {
  it('只显示当前实例归属的活动；端点显示名字而非裸 id；无范围切换', async () => {
    const client = clientFixture();
    client.listNotificationAuditLog.mockResolvedValue([
      { ts: 1_700_000_000_000, type: 'pairing_issued', endpointId: 'endpoint-a' },
      { ts: 1_700_000_000_001, type: 'pairing_verified', endpointId: 'endpoint-b' },
    ]);
    const { container, findByText, queryByText } = render(
      <IntegrationActivityPanel client={client} instanceName="email" endpoints={ENDPOINTS} />,
    );
    await findByText('发码');
    expect(container.textContent).toContain('邮箱A');
    expect(queryByText('授权通过')).toBeNull();
    expect(container.textContent).not.toContain('endpoint-a');
    expect(screen.queryByRole('button', { name: '全部实例' })).toBeNull();
    expect(screen.queryByRole('button', { name: '此实例' })).toBeNull();
  });

  it('事件类型全量本地化且 detail 可读化（非 key=value、不外泄原始枚举）', async () => {
    const client = clientFixture();
    client.listNotificationAuditLog.mockResolvedValue([
      { ts: 1_700_000_000_000, type: 'endpoint_created', endpointId: 'endpoint-a' },
      {
        ts: 1_700_000_000_001,
        type: 'endpoint_updated',
        endpointId: 'endpoint-a',
        detail: { changed: 'name,channel,target' },
      },
      {
        ts: 1_700_000_000_002,
        type: 'pairing_issued',
        endpointId: 'endpoint-a',
        detail: { expiresAt: 1_700_000_000_000 },
      },
      { ts: 1_700_000_000_003, type: 'custom_unknown_event', endpointId: 'endpoint-a' },
    ]);
    const { container, findByText } = render(
      <IntegrationActivityPanel client={client} instanceName="email" endpoints={ENDPOINTS} />,
    );
    await findByText('新建端点');
    expect(container.textContent).toContain('更新端点');
    expect(container.textContent).toContain('变更: 名称, 渠道, 目标');
    expect(container.textContent).toContain('有效期至');
    expect(container.textContent).not.toContain('endpoint_created');
    expect(container.textContent).not.toContain('changed=');
    // 未知类型诚实原样显示，不硬造标签
    expect(container.textContent).toContain('custom_unknown_event');
  });

  it('回复收件箱：按实例过滤并如实标注未关联（unlinked 可见红线）', async () => {
    const client = clientFixture({
      replies: [
        reply(),
        reply({ ref: 'rep-other', channel: 'weixin', content: '别的实例', senderLabel: '路人' }),
      ],
      errors: [],
    });
    const { container, findByText, queryByText } = render(
      <IntegrationActivityPanel client={client} instanceName="email" endpoints={ENDPOINTS} />,
    );
    fireEvent.click(screen.getByRole('tab', { name: /回复收件箱/ }));
    await findByText('好的');
    expect(container.textContent).toContain('大哥');
    expect(container.textContent).toContain('未关联');
    expect(queryByText('别的实例')).toBeNull();
  });

  it('contentRedacted：正文不出，显示脱敏提示', async () => {
    const client = clientFixture({
      replies: [
        reply({
          ref: 'rep-2',
          channel: 'feishu',
          content: '',
          contentRedacted: true,
          correlation: { method: 'message-id', messageRef: 'msg-1' },
          attribution: 'non-target',
          reason: 'non-target',
        }),
      ],
      errors: [],
    });
    const { findByText, container } = render(
      <IntegrationActivityPanel client={client} instanceName="feishu" endpoints={ENDPOINTS} />,
    );
    fireEvent.click(screen.getByRole('tab', { name: /回复收件箱/ }));
    await findByText('（正文需认证后查看）');
    expect(container.textContent).toContain('msg-1');
    expect(container.textContent).toContain('非目标本人');
  });

  it('损坏行错误与加载失败都上浮（fail-loud 不静默）', async () => {
    const ok = clientFixture({ errors: ['corrupt line skipped: x'] });
    const { findByText, unmount } = render(
      <IntegrationActivityPanel client={ok} instanceName="email" endpoints={ENDPOINTS} />,
    );
    fireEvent.click(screen.getByRole('tab', { name: /回复收件箱/ }));
    await findByText(/记录损坏/);
    unmount();

    const failing: ActivityClient = {
      listNotificationAuditLog: vi.fn(async () => []),
      listNotificationReplies: vi.fn(async () => {
        throw new Error('reply_log_unavailable');
      }),
    };
    const { findByText: findErr } = render(
      <IntegrationActivityPanel client={failing} instanceName="email" endpoints={ENDPOINTS} />,
    );
    fireEvent.click(screen.getByRole('tab', { name: /回复收件箱/ }));
    await findErr('reply_log_unavailable');
  });

  it('加载中不假空（不把加载中说成「暂无」）', async () => {
    let resolve!: (v: Awaited<ReturnType<ActivityClient['listNotificationReplies']>>) => void;
    const pending = new Promise<Awaited<ReturnType<ActivityClient['listNotificationReplies']>>>(
      (r) => {
        resolve = r;
      },
    );
    const client: ActivityClient = {
      listNotificationAuditLog: vi.fn(async () => []),
      listNotificationReplies: vi.fn(() => pending),
    };
    const { queryByText, findByText } = render(
      <IntegrationActivityPanel client={client} instanceName="email" endpoints={ENDPOINTS} />,
    );
    fireEvent.click(screen.getByRole('tab', { name: /回复收件箱/ }));
    expect(queryByText('暂无待处理回复')).toBeNull();
    resolve({ replies: [], errors: [] });
    await findByText('暂无待处理回复');
  });

  it('进入即自动加载；刷新按钮重新拉取两个数据源', async () => {
    const client = clientFixture();
    render(
      <IntegrationActivityPanel client={client} instanceName="email" endpoints={ENDPOINTS} />,
    );
    await waitFor(() => {
      expect(client.listNotificationAuditLog).toHaveBeenCalledTimes(1);
      expect(client.listNotificationReplies).toHaveBeenCalledTimes(1);
    });
    fireEvent.click(screen.getByRole('button', { name: '刷新' }));
    await waitFor(() => {
      expect(client.listNotificationAuditLog).toHaveBeenCalledTimes(2);
      expect(client.listNotificationReplies).toHaveBeenCalledTimes(2);
    });
  });
});
