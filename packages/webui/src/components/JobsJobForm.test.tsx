// @vitest-environment jsdom
/**
 * JobsJobForm 回归钉（review del-6d10bdcf #18.4）：
 * 1) `instance:<id>` 往返不丢（此前编辑往返静默丢 instance、任务悄悄停通知的数据丢失 bug）；
 * 2) 端点选择器未配对/停用置灰不可选（#5）；已删除端点的 instance 值原样保留可选（round-trip 保真）。
 */

import { describe, expect, it, vi } from 'vitest';
import { fireEvent, render } from '@testing-library/react';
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

describe('instance:<id> 往返回归钉（jobFormFromDef ↔ jobFormToInput）', () => {
  it('端点实例形状：编辑往返不丢 instance（数据丢失 bug 回归钉）', () => {
    const f = jobFormFromDef(jobFixture({ instance: 'endpoint-x', template: 'full' }));
    expect(f.notifyChannel).toBe('instance:endpoint-x');
    const input = jobFormToInput(f);
    expect(input.notify).toEqual({ instance: 'endpoint-x', template: 'full' });
  });

  it('旧 {channel,target} 形状只读兼容：往返原样、不改写', () => {
    const f = jobFormFromDef(
      jobFixture({ channel: 'weixin', target: 'oc_1', template: 'brief' }),
    );
    expect(f.notifyChannel).toBe('weixin');
    expect(f.notifyTarget).toBe('oc_1');
    expect(jobFormToInput(f).notify).toEqual({
      channel: 'weixin',
      target: 'oc_1',
      template: 'brief',
    });
  });

  it('none 形状与已删除端点的 instance 值均原样往返', () => {
    expect(jobFormToInput(jobFormFromDef(jobFixture({ channel: 'none' }))).notify).toEqual({
      channel: 'none',
      template: 'brief',
    });
    // 已删除/未知端点：id 原样保留（绝不静默改写或丢弃）
    const gone = 'endpoint-已删除_2024';
    const f = jobFormFromDef(jobFixture({ instance: gone, template: 'brief' }));
    expect(f.notifyChannel).toBe(`instance:${gone}`);
    expect(jobFormToInput(f).notify).toEqual({ instance: gone, template: 'brief' });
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

  function notifySelect(container: HTMLElement): HTMLSelectElement {
    const sel = Array.from(container.querySelectorAll('select')).find(
      (s) => s.querySelector('option[value="none"]') !== null,
    );
    if (!sel) throw new Error('notify select not found');
    return sel;
  }

  it('已配对可选；未配对/停用置灰不可选（design §3.2）', () => {
    const { container } = render(<JobFormDrawer {...drawerProps()} />);
    const sel = notifySelect(container);
    expect(sel.querySelector('option[value="none"]')).toBeTruthy();
    expect(sel.querySelector('option[value="instance:endpoint-a"]')?.hasAttribute('disabled')).toBe(
      false,
    );
    expect(sel.querySelector('option[value="instance:endpoint-b"]')?.hasAttribute('disabled')).toBe(
      true,
    );
    expect(sel.querySelector('option[value="instance:endpoint-c"]')?.hasAttribute('disabled')).toBe(
      true,
    );
  });

  it('已删除端点的 instance 值作为兜底选项保留且可选（round-trip 不吞）', () => {
    const initial = { ...defaultJobForm([]), notifyChannel: 'instance:endpoint-gone' };
    const { container } = render(<JobFormDrawer {...drawerProps({ initial })} />);
    const sel = notifySelect(container);
    expect(sel.value).toBe('instance:endpoint-gone');
    const fallback = sel.querySelector('option[value="instance:endpoint-gone"]');
    expect(fallback).toBeTruthy();
    expect(fallback?.hasAttribute('disabled')).toBe(false);
  });

  it('选择器受控：切换值即进表单状态', () => {
    const { container } = render(<JobFormDrawer {...drawerProps()} />);
    const sel = notifySelect(container);
    fireEvent.change(sel, { target: { value: 'instance:endpoint-a' } });
    expect(sel.value).toBe('instance:endpoint-a');
  });
});
