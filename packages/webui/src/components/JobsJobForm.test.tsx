// @vitest-environment jsdom
/**
 * JobsJobForm 回归钉（review del-6d10bdcf #18.4）：
 * 1) `instance:<id>` 往返不丢（此前编辑往返静默丢 instance、任务悄悄停通知的数据丢失 bug）；
 * 2) 端点选择器未配对/停用置灰不可选（#5）；已删除端点的 instance 值原样保留可选（round-trip 保真）。
 */

import { describe, expect, it, vi } from 'vitest';
import { fireEvent, render, waitFor } from '@testing-library/react';
import type {
  JobInputDto,
  JobListItemDto,
  OctopiClient,
} from '@octopi-agent/gateway/web/sdk/client';
import {
  JobFormDrawer,
  defaultJobForm,
  jobFormFromDef,
  jobFormToInput,
} from './JobsJobForm';

function jobFixture(notify: JobInputDto['notify']): JobListItemDto['job'] {
  return {
    id: 'job-1',
    name: 'daily',
    agentId: 'default',
    prompt: 'do it',
    schedule: { every: '30m' },
    session: { mode: 'ephemeral' },
    notify,
    catchUp: 'skip',
    enabled: true,
    createdAt: 1,
    updatedAt: 1,
  };
}

describe('notify 多选往返回归钉（jobFormFromDef ↔ jobFormToInput）', () => {
  it('端点实例多选：编辑往返不丢（数据丢失 bug 回归钉）', () => {
    const f = jobFormFromDef(jobFixture({ instances: ['endpoint-x', 'endpoint-y'], template: 'full' }));
    expect(f.notifyInstances).toEqual(['endpoint-x', 'endpoint-y']);
    const input = jobFormToInput(f);
    expect(input.notify).toEqual({ instances: ['endpoint-x', 'endpoint-y'], template: 'full' });
  });

  it('单数 instance 形状：编辑保存升级为 instances（显式迁移，数据不丢）', () => {
    const f = jobFormFromDef(jobFixture({ instance: 'endpoint-x', template: 'full' }));
    expect(f.notifyInstances).toEqual(['endpoint-x']);
    expect(jobFormToInput(f).notify).toEqual({ instances: ['endpoint-x'], template: 'full' });
  });

  it('旧 {channel,target} 形状只读兼容：往返原样、不改写（未动 notify 不丢目标）', () => {
    const f = jobFormFromDef(jobFixture({ channel: 'weixin', target: 'oc_1', template: 'brief' }));
    expect(f.notifyLegacy).toEqual({ channel: 'weixin', target: 'oc_1' });
    expect(f.notifyInstances).toEqual([]);
    expect(jobFormToInput(f).notify).toEqual({
      channel: 'weixin',
      target: 'oc_1',
      template: 'brief',
    });
  });

  it('legacy 任务勾选端点即替换旧配置（显式改写）', () => {
    const f = jobFormFromDef(jobFixture({ channel: 'weixin', target: 'oc_1', template: 'brief' }));
    f.notifyInstances = ['endpoint-x'];
    expect(jobFormToInput(f).notify).toEqual({ instances: ['endpoint-x'], template: 'brief' });
  });

  it('none 形状与已删除端点的实例值均原样往返', () => {
    expect(jobFormToInput(jobFormFromDef(jobFixture({ channel: 'none' }))).notify).toEqual({
      channel: 'none',
      template: 'brief',
    });
    // 已删除/未知端点：id 原样保留（绝不静默改写或丢弃）
    const gone = 'endpoint-已删除_2024';
    const f = jobFormFromDef(jobFixture({ instances: [gone], template: 'brief' }));
    expect(f.notifyInstances).toEqual([gone]);
    expect(jobFormToInput(f).notify).toEqual({ instances: [gone], template: 'brief' });
  });
});

describe('JobFormDrawer — 端点选择器渲染矩阵', () => {
  function drawerProps(overrides: Partial<Parameters<typeof JobFormDrawer>[0]> = {}) {
    return {
      client: {} as unknown as OctopiClient, // endpoints 注入时不触网
      mode: 'create' as const,
      initial: defaultJobForm([]),
      agents: [],
      models: [{ id: 'inherit' }],
      channels: [{ name: 'weixin', state: 'ok' }],
      endpoints: [
        { id: 'endpoint-a', name: 'A', enabled: true, pairingState: 'paired' },
        { id: 'endpoint-b', name: 'B', enabled: true, pairingState: 'unpaired' },
        { id: 'endpoint-c', name: 'C', enabled: false, pairingState: 'paired' },
      ],
      submitting: false,
      errorText: null,
      conflictText: null,
      onSubmit: vi.fn(),
      onCancel: vi.fn(),
      ...overrides,
    };
  }

  function notifyCheckboxes(container: HTMLElement): HTMLInputElement[] {
    return Array.from(container.querySelectorAll<HTMLInputElement>('input.jobs-notify-ep'));
  }

  it('已配对可勾；未配对/停用置灰不可勾（design §3.2）', () => {
    const { container } = render(<JobFormDrawer {...drawerProps()} />);
    const boxes = notifyCheckboxes(container);
    expect(boxes).toHaveLength(3);
    expect(boxes[0]!.disabled).toBe(false);
    expect(boxes[1]!.disabled).toBe(true);
    expect(boxes[2]!.disabled).toBe(true);
  });

  it('已删除端点的实例值显式保留且 round-trip 不吞', () => {
    const initial = { ...defaultJobForm([]), notifyInstances: ['endpoint-gone'] };
    const { container } = render(<JobFormDrawer {...drawerProps({ initial })} />);
    expect(container.textContent).toContain('endpoint-gone');
    const input = jobFormToInput(initial);
    expect(input.notify).toEqual({ instances: ['endpoint-gone'], template: 'brief' });
  });

  it('复选受控：勾选/取消即进表单状态', () => {
    const { container } = render(<JobFormDrawer {...drawerProps()} />);
    const boxes = notifyCheckboxes(container);
    fireEvent.click(boxes[0]!);
    expect(boxes[0]!.checked).toBe(true);
    fireEvent.click(boxes[0]!);
    expect(boxes[0]!.checked).toBe(false);
  });

  it('端点加载错误上浮显示（不静默缺项——review 同款诚实钉）', async () => {
    const client = {
      listNotificationEndpoints: vi.fn().mockResolvedValue({
        endpoints: [],
        errors: [{ path: 'notifications/ep-broken.json', error: 'target must be non-empty' }],
      }),
    } as unknown as OctopiClient;
    const { getByText } = render(
      <JobFormDrawer {...drawerProps({ client, endpoints: undefined })} />,
    );
    await waitFor(() =>
      expect(getByText(/ep-broken\.json: target must be non-empty/)).toBeTruthy(),
    );
  });

  it('端点拉取失败 fail-loud 上浮（不吞成"没有端点"）', async () => {
    const client = {
      listNotificationEndpoints: vi.fn().mockRejectedValue(new Error('boom')),
    } as unknown as OctopiClient;
    const { getByText } = render(
      <JobFormDrawer {...drawerProps({ client, endpoints: undefined })} />,
    );
    await waitFor(() => expect(getByText(/listNotificationEndpoints: boom/)).toBeTruthy());
  });
});
