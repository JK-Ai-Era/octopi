// @vitest-environment jsdom
/**
 * SessionAttachmentsPanel 用量行/软顶提示（arch/knowledge-session-attachments.md §4.1）：
 * 限额可知时渲染用量行，条数或字节任一维度 ≥80% 出近上限软提示；限额拉取失败只隐藏
 * 用量行（不伪造数据），列表照常渲染——硬顶仍在上传处 fail-loud。
 */
import { describe, it, expect, vi, afterEach } from 'vitest';
import { render, screen, cleanup, waitFor } from '@testing-library/react';
import { SessionAttachmentsPanel } from './SessionAttachmentsPanel';
import { zh, en } from '../i18n/messages/observatory';
import type {
  OctopiClient,
  SessionAttachmentDto,
  SessionAttachmentLimitsDto,
} from '@octopi-agent/gateway/web/sdk/client';

function makeItem(id: string, sizeBytes: number): SessionAttachmentDto {
  return {
    id,
    name: `${id}.md`,
    mime: 'text/markdown',
    sizeBytes,
    contentHash: 'sha256:x',
    path: `${id}.md`,
    status: 'parsed',
    kind: 'text',
    createdAt: 1,
  };
}

function makeClient(opts: {
  items?: SessionAttachmentDto[];
  limits?: SessionAttachmentLimitsDto | null;
}): OctopiClient {
  return {
    listSessionAttachments: vi.fn(async () => opts.items ?? []),
    getSessionAttachmentLimits: vi.fn(async () => {
      if (!opts.limits) throw new Error('offline');
      return opts.limits;
    }),
    deleteSessionAttachment: vi.fn(),
    promoteSessionAttachment: vi.fn(),
  } as unknown as OctopiClient;
}

describe('SessionAttachmentsPanel 用量行与软顶提示', () => {
  afterEach(cleanup);

  it('限额可知渲染用量行（含单文件上限）；字节侧 ≥80% 出近上限软提示', async () => {
    render(
      <SessionAttachmentsPanel
        client={makeClient({
          items: [makeItem('a', 1024), makeItem('b', 1024)],
          limits: { maxFiles: 3, maxFileBytes: 1024, maxTotalBytes: 2048 },
        })}
        sessionId="s1"
      />,
    );
    await waitFor(() => expect(screen.getByText(/用量 2\/3 个/)).toBeTruthy());
    expect(screen.getByText(/单文件 ≤ 1\.0KB/)).toBeTruthy();
    // 条数 2/3 未到 80%，但字节 2048B/2048B 已到顶 → 必须出软提示
    expect(screen.getByText(/接近上限/)).toBeTruthy();
  });

  it('条数侧 ≥80% 同样触发软提示（字节远未到）', async () => {
    render(
      <SessionAttachmentsPanel
        client={makeClient({
          items: [makeItem('a', 1), makeItem('b', 1), makeItem('c', 1), makeItem('d', 1)],
          limits: { maxFiles: 5, maxFileBytes: 1024, maxTotalBytes: 1024 * 1024 },
        })}
        sessionId="s1"
      />,
    );
    await waitFor(() => expect(screen.getByText(/用量 4\/5 个/)).toBeTruthy());
    // 4/5 = 80% 恰好触及阈值（5×0.8=4）；字节 4B/1MB 远未到
    expect(screen.getByText(/接近上限/)).toBeTruthy();
  });

  it('用量低于 80% 不出软提示', async () => {
    render(
      <SessionAttachmentsPanel
        client={makeClient({
          items: [makeItem('a', 100)],
          limits: { maxFiles: 32, maxFileBytes: 104857600, maxTotalBytes: 524288000 },
        })}
        sessionId="s1"
      />,
    );
    await waitFor(() => expect(screen.getByText(/用量 1\/32 个/)).toBeTruthy());
    expect(screen.queryByText(/接近上限/)).toBeNull();
  });

  it('限额拉取失败：用量行隐藏（不伪造数据），列表照常渲染', async () => {
    render(
      <SessionAttachmentsPanel
        client={makeClient({ items: [makeItem('a', 100)], limits: null })}
        sessionId="s1"
      />,
    );
    await waitFor(() => expect(screen.getAllByText('a.md').length).toBeGreaterThan(0));
    expect(screen.queryByText(/用量/)).toBeNull();
    expect(screen.queryByText(/接近上限/)).toBeNull();
  });
});

describe('i18n usage/nearLimit 占位符中英一致', () => {
  it('两套字典的插值占位符齐全（键写错不会只坏一种语言）', () => {
    for (const dict of [zh, en]) {
      expect(dict['sessionAttachments.usage']).toContain('{files}');
      expect(dict['sessionAttachments.usage']).toContain('{size}');
      expect(dict['sessionAttachments.usage']).toContain('{perFile}');
      expect(dict['sessionAttachments.nearLimit']).toBeTruthy();
    }
  });
});
