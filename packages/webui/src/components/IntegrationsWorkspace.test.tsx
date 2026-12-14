// @vitest-environment jsdom
/**
 * 集成页冒烟 + 配对输入闸（review del-6d10bdcf #17 回归钉）：
 * 空码不可提交（防误点烧尝试次数），满 6 位才可回填并携带正确参数。
 * 渠道组「新建端点」按钮必须有可见反应（打开表单并带入渠道实例——「没反应」回归钉）。
 * SDK 模块整体替换成 stub 跑组件自取数据路径（基建为仓库现有 jsdom/testing-library，
 * 组件测试先例见同目录 AccessKeyGate/AgentSettingsPanel 等）。
 */

import { beforeEach, describe, expect, it, vi } from 'vitest';
import { fireEvent, render, waitFor, within } from '@testing-library/react';
import type { EndpointSummaryDto } from '@octopi-agent/gateway/web/sdk/client';
import { getLang, translate } from '../i18n/core';

const mocks = vi.hoisted(() => ({
  listNotificationEndpoints: vi.fn(),
  listJobChannels: vi.fn(),
  requestNotificationEndpointPairing: vi.fn(),
  verifyNotificationEndpointPairing: vi.fn(),
  testNotificationEndpoint: vi.fn(),
  deleteNotificationEndpoint: vi.fn(),
  createNotificationEndpoint: vi.fn(),
  updateNotificationEndpoint: vi.fn(),
}));

vi.mock('@octopi-agent/gateway/web/sdk/client', () => ({
  OctopiClient: class {
    listNotificationEndpoints = mocks.listNotificationEndpoints;
    listJobChannels = mocks.listJobChannels;
    requestNotificationEndpointPairing = mocks.requestNotificationEndpointPairing;
    verifyNotificationEndpointPairing = mocks.verifyNotificationEndpointPairing;
    testNotificationEndpoint = mocks.testNotificationEndpoint;
    deleteNotificationEndpoint = mocks.deleteNotificationEndpoint;
    createNotificationEndpoint = mocks.createNotificationEndpoint;
    updateNotificationEndpoint = mocks.updateNotificationEndpoint;
  },
}));

import { IntegrationsWorkspace } from './IntegrationsWorkspace';

function endpointFixture(over: Partial<EndpointSummaryDto> = {}): EndpointSummaryDto {
  return {
    id: 'endpoint-a',
    name: '邮箱A',
    channel: 'email',
    target: 'me@corp.com',
    template: 'brief',
    enabled: true,
    rateLimit: null,
    pairing: { state: 'paired', pairedAt: 1 },
    usage: { hourCount: 0, dayCount: 0 },
    hash: 'h1',
    updatedAt: 1,
    ...over,
  };
}

describe('IntegrationsWorkspace', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    mocks.listJobChannels.mockResolvedValue([]);
  });

  it('端点列表渲染（组件自取数据路径）', async () => {
    mocks.listNotificationEndpoints.mockResolvedValue({
      endpoints: [endpointFixture()],
      errors: [],
    });
    const { getByText } = render(<IntegrationsWorkspace />);
    await waitFor(() => expect(getByText('邮箱A')).toBeTruthy());
  });

  it('配对码输入闸：空码不可提交、满 6 位才可回填且带正确参数（#17）', async () => {
    mocks.listNotificationEndpoints.mockResolvedValue({
      endpoints: [endpointFixture({ pairing: { state: 'unpaired' } })],
      errors: [],
    });
    mocks.verifyNotificationEndpointPairing.mockResolvedValue(endpointFixture());
    const { container, getByText } = render(<IntegrationsWorkspace />);
    await waitFor(() => expect(getByText('邮箱A')).toBeTruthy());

    const input = container.querySelector<HTMLInputElement>('input.jobs-code-input');
    expect(input).toBeTruthy();
    const row = input?.parentElement;
    expect(row).toBeTruthy();
    // 语义定位（accessible name），不依赖 class/位置结构
    const verifyLabel = translate(getLang(), 'integrations.pairing.verify');
    const verifyBtn = within(row!).getByRole('button', {
      name: verifyLabel,
    }) as HTMLButtonElement;
    // 初始空码：回填按钮禁用（误点不烧尝试次数）
    expect(verifyBtn.disabled).toBe(true);
    fireEvent.change(input!, { target: { value: '123456' } });
    expect(verifyBtn.disabled).toBe(false);
    fireEvent.click(verifyBtn);
    await waitFor(() =>
      expect(mocks.verifyNotificationEndpointPairing).toHaveBeenCalledWith(
        'endpoint-a',
        '123456',
      ),
    );
  });

  it('渠道组「新建端点」按钮：打开表单并带入渠道实例（"没反应"回归钉）', async () => {
    mocks.listNotificationEndpoints.mockResolvedValue({ endpoints: [], errors: [] });
    mocks.listJobChannels.mockResolvedValue([
      { name: 'feishu', state: 'running' },
      { name: 'weixin', state: 'running' },
    ]);
    const { container, getByText, getAllByRole } = render(<IntegrationsWorkspace />);
    await waitFor(() => expect(getByText('feishu')).toBeTruthy());

    // 分组按钮（每渠道实例一个）——点击必须有可见反应：表单开 + 渠道实例已带入
    const addButtons = getAllByRole('button').filter((b) =>
      b.textContent?.includes('新建端点'),
    ) as HTMLButtonElement[];
    expect(addButtons.length).toBeGreaterThan(0);
    fireEvent.click(addButtons[0]);

    const selects = Array.from(container.querySelectorAll('select'));
    const channelSelect = selects.find((s) => s.querySelector('option[value=""]'))!;
    await waitFor(() => expect(channelSelect.value).toBe('feishu'));
    // 可见反馈：flash 带渠道实例名（"没反应"→ 有明确反应）
    expect(getByText('已在上方表单带入渠道实例 feishu')).toBeTruthy();
  });
});
