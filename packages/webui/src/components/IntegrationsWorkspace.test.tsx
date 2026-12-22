// @vitest-environment jsdom
/**
 * 集成页（Master-Detail 布局，arch/integrations-ux.md §2）回归钉：
 * - 配对输入闸（review del-6d10bdcf #17）：空码不可提交、满 6 位才可回填并携带正确参数。
 * - email 向导提交 → payload 落 options/secret + 重启提示（凭证红线回归）。
 * - 删除渠道实例：确认后调用删除 API。
 * - 「添加端点」模态带入选中实例（原「没反应」回归钉的新形态：模态开 + 渠道已带入）。
 * - 发送记录时间线：加载按钮拉取审计只读投影。
 * SDK 模块整体替换成 stub 跑组件自取数据路径（基建为仓库现有 jsdom/testing-library）。
 */

import { beforeEach, describe, expect, it, vi } from 'vitest';
import { fireEvent, render, waitFor, within } from '@testing-library/react';
import type {
  ChannelInstanceSummaryDto,
  EndpointSummaryDto,
} from '@octopi-agent/gateway/web/sdk/client';
import { getLang, translate } from '../i18n/core';

const mocks = vi.hoisted(() => ({
  listNotificationEndpoints: vi.fn(),
  requestNotificationEndpointPairing: vi.fn(),
  verifyNotificationEndpointPairing: vi.fn(),
  testNotificationEndpoint: vi.fn(),
  deleteNotificationEndpoint: vi.fn(),
  createNotificationEndpoint: vi.fn(),
  updateNotificationEndpoint: vi.fn(),
  listChannelInstances: vi.fn(),
  createChannelInstance: vi.fn(),
  updateChannelInstance: vi.fn(),
  pairChannelInstance: vi.fn(),
  listChannelConversations: vi.fn().mockResolvedValue([]),
  deleteChannelInstance: vi.fn(),
  checkChannelInstance: vi.fn(),
  listNotificationAuditLog: vi.fn(),
  listNotificationReplies: vi.fn(),
}));

// jsdom 无 canvas：qrcode 的 toDataURL 用 canvas 渲染——mock 掉渲染面（扫码目标
// 仍由组件传入，逻辑由断言钉住；浏览器生产环境是真 canvas）
vi.mock('qrcode', () => ({
  default: { toDataURL: async (text: string) => `data:image/png;base64,MOCK-${text.length}` },
}));

vi.mock('@octopi-agent/gateway/web/sdk/client', () => ({
  OctopiClient: class {
    listNotificationEndpoints = mocks.listNotificationEndpoints;
    requestNotificationEndpointPairing = mocks.requestNotificationEndpointPairing;
    verifyNotificationEndpointPairing = mocks.verifyNotificationEndpointPairing;
    testNotificationEndpoint = mocks.testNotificationEndpoint;
    deleteNotificationEndpoint = mocks.deleteNotificationEndpoint;
    createNotificationEndpoint = mocks.createNotificationEndpoint;
    updateNotificationEndpoint = mocks.updateNotificationEndpoint;
    listChannelInstances = mocks.listChannelInstances;
    createChannelInstance = mocks.createChannelInstance;
    updateChannelInstance = mocks.updateChannelInstance;
    pairChannelInstance = mocks.pairChannelInstance;
    listChannelConversations = mocks.listChannelConversations;
    deleteChannelInstance = mocks.deleteChannelInstance;
    checkChannelInstance = mocks.checkChannelInstance;
    listNotificationAuditLog = mocks.listNotificationAuditLog;
    listNotificationReplies = mocks.listNotificationReplies;
  },
}));

import { IntegrationsWorkspace } from './IntegrationsWorkspace';

function endpointFixture(over: Partial<EndpointSummaryDto> = {}): EndpointSummaryDto {
  return {
    id: 'endpoint-a',
    name: '邮箱A',
    channel: 'email',
    target: 'me@corp.com',
    targetMode: 'self',
    allowUnattended: false,
    enabled: true,
    rateLimit: null,
    replyPolicy: 'inbox',
    acceptReplyFrom: 'target-only',
    pairing: { state: 'paired', pairedAt: 1 },
    usage: { hourCount: 0, dayCount: 0 },
    hash: 'h1',
    updatedAt: 1,
    ...over,
  };
}

function instanceFixture(
  over: Partial<ChannelInstanceSummaryDto> = {},
): ChannelInstanceSummaryDto {
  return {
    name: 'email',
    plugin: 'email',
    options: {},
    secret: { set: true, ref: 'cred' },
    builtin: false,
    state: 'running',
    ...over,
  } as ChannelInstanceSummaryDto;
}

describe('IntegrationsWorkspace', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    mocks.listChannelInstances.mockResolvedValue({ channels: [], hash: 'h0' });
    mocks.listNotificationEndpoints.mockResolvedValue({ endpoints: [], errors: [] });
    mocks.listNotificationAuditLog.mockResolvedValue([]);
    mocks.listNotificationReplies.mockResolvedValue({ replies: [], errors: [] });
  });

  it('Master-Detail：选中实例渲染其端点（组件自取数据路径）', async () => {
    mocks.listChannelInstances.mockResolvedValue({
      channels: [instanceFixture()],
      hash: 'h1',
    });
    mocks.listNotificationEndpoints.mockResolvedValue({
      endpoints: [endpointFixture()],
      errors: [],
    });
    const { getByText } = render(<IntegrationsWorkspace />);
    // 右栏详情显示该实例挂的端点
    await waitFor(() => expect(getByText('邮箱A')).toBeTruthy());
  });

  it('配对码输入闸：空码不可提交、满 6 位才可回填且带正确参数（#17）', async () => {
    mocks.listChannelInstances.mockResolvedValue({
      channels: [instanceFixture()],
      hash: 'h1',
    });
    mocks.listNotificationEndpoints.mockResolvedValue({
      endpoints: [endpointFixture({ pairing: { state: 'unpaired' } })],
      errors: [],
    });
    mocks.verifyNotificationEndpointPairing.mockResolvedValue(endpointFixture());
    const { getByText, getByRole } = render(<IntegrationsWorkspace />);
    await waitFor(() => expect(getByText('邮箱A')).toBeTruthy());

    // 点「发配对码」→ 打开配对模态
    const sendLabel = translate(getLang(), 'integrations.pairing.send');
    fireEvent.click(getByRole('button', { name: sendLabel }));

    // 模态里的配对码输入框（integration-code-input）
    const input = document.querySelector<HTMLInputElement>('input.integration-code-input');
    expect(input).toBeTruthy();
    const verifyLabel = translate(getLang(), 'integrations.pairing.verify');
    const dialog = getByRole('dialog');
    const verifyBtn = within(dialog).getByRole('button', {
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

  it('peer 端点不出「发授权码」按钮（创建即授权，§3.1）；self 未配对照旧可发码', async () => {
    mocks.listChannelInstances.mockResolvedValue({
      channels: [instanceFixture()],
      hash: 'h1',
    });
    mocks.listNotificationEndpoints.mockResolvedValue({
      endpoints: [
        endpointFixture({
          id: 'endpoint-peer',
          name: '客户',
          target: 'client@corp.com',
          targetMode: 'peer',
          allowUnattended: true,
          pairing: { state: 'unpaired' },
        }),
        endpointFixture({ id: 'endpoint-self', name: '我', pairing: { state: 'unpaired' } }),
      ],
      errors: [],
    });
    const { getByText, getAllByRole } = render(<IntegrationsWorkspace />);
    await waitFor(() => expect(getByText('客户')).toBeTruthy());
    // peer 状态徽标走归属语义（不是「待授权」）
    expect(getByText(translate(getLang(), 'integrations.state.peerAuthorized'))).toBeTruthy();
    // 发授权码按钮只剩 self 端点一个（peer 无码可发）
    const sendLabel = translate(getLang(), 'integrations.pairing.send');
    expect(getAllByRole('button', { name: sendLabel })).toHaveLength(1);
  });

  it('「添加端点」模态：打开并带入选中实例（原「没反应」回归钉的新形态）', async () => {
    mocks.listChannelInstances.mockResolvedValue({
      channels: [instanceFixture({ name: 'feishu', plugin: 'feishu' })],
      hash: 'h1',
    });
    mocks.listNotificationEndpoints.mockResolvedValue({ endpoints: [], errors: [] });
    const { getByRole, getAllByText } = render(<IntegrationsWorkspace />);
    await waitFor(() => expect(getAllByText('feishu').length).toBeGreaterThan(0));

    // 「+ 添加端点」→ 打开端点模态（必须有可见反应：模态出现）
    const addLabel = translate(getLang(), 'integrations.addEndpoint');
    fireEvent.click(getByRole('button', { name: addLabel }));
    await waitFor(() => expect(getByRole('dialog')).toBeTruthy());
    // 模态已带入选中实例的 channel（提交时 channel=feishu）
    const dialog = getByRole('dialog');
    const nameInput = within(dialog).getByPlaceholderText(
      translate(getLang(), 'integrations.form.namePlaceholder'),
    ) as HTMLInputElement;
    fireEvent.change(nameInput, { target: { value: '日报→我' } });
    // 目标必填：端点模态里非 name 的文本框即 target（name 已用 placeholder 精确定位）
    const textboxes = within(dialog).getAllByRole('textbox') as HTMLInputElement[];
    const targetInput = textboxes.find((el) => el !== nameInput)!;
    fireEvent.change(targetInput, { target: { value: 'me@corp.com' } });
    fireEvent.click(
      within(dialog).getByRole('button', {
        name: translate(getLang(), 'integrations.form.save'),
      }),
    );
    await waitFor(() =>
      expect(mocks.createNotificationEndpoint).toHaveBeenCalledWith(
        expect.objectContaining({ name: '日报→我', channel: 'feishu' }),
      ),
    );
  });

  it('渠道实例 email 向导：填表单提交 → payload 落 options/secret + 重启提示', async () => {
    mocks.listNotificationEndpoints.mockResolvedValue({ endpoints: [], errors: [] });
    mocks.createChannelInstance.mockResolvedValue({ hash: 'h1', restartRequired: true });
    const { getByText, getAllByRole } = render(<IntegrationsWorkspace />);
    await waitFor(() => expect(getByText('新建渠道实例')).toBeTruthy());

    // 「新建渠道实例」按钮（页头 + 空态卡各一）→ 打开实例模态（取第一个）
    const newBtns = getAllByRole('button', { name: '新建渠道实例' });
    expect(newBtns.length).toBeGreaterThan(0);
    fireEvent.click(newBtns[0]);
    await waitFor(() => expect(document.querySelector('[role="dialog"]')).toBeTruthy());
    const dialog = document.querySelector('[role="dialog"]') as HTMLElement;
    fireEvent.click(within(dialog).getByText('email（SMTP/IMAP 收发邮件）'));
    const setInput = (placeholder: string, value: string) => {
      const el = document.querySelector<HTMLInputElement>(`input[placeholder="${placeholder}"]`)!;
      fireEvent.change(el, { target: { value } });
    };
    setInput('email-work', 'email-work');
    setInput('me@corp.com', 'me@corp.com');
    setInput('smtp.corp.com', 'smtp.corp.com');
    const password = document.querySelector<HTMLInputElement>('input[type="password"]')!;
    fireEvent.change(password, { target: { value: 's3cret' } });
    fireEvent.click(within(dialog as HTMLElement).getByText('保存'));

    await waitFor(() =>
      expect(mocks.createChannelInstance).toHaveBeenCalledWith(
        expect.objectContaining({
          plugin: 'email',
          name: 'email-work',
          secret: 's3cret',
          expectedHash: 'h0',
          options: expect.objectContaining({
            address: 'me@corp.com',
            smtp: { host: 'smtp.corp.com', port: 587, secure: false },
          }),
        }),
      ),
    );
    // IMAP 留空 = 只发不收：options 不带 imap 键
    expect(mocks.createChannelInstance.mock.calls[0][0].options.imap).toBeUndefined();
    expect(getByText('已保存；重启服务后生效。')).toBeTruthy();
  });

  it('渠道实例 email 向导：填 IMAP 服务器 → options.imap 落配置（端口 993/TLS 隐式默认）', async () => {
    mocks.listNotificationEndpoints.mockResolvedValue({ endpoints: [], errors: [] });
    mocks.createChannelInstance.mockResolvedValue({ hash: 'h1', restartRequired: true });
    const { getByText, getAllByRole } = render(<IntegrationsWorkspace />);
    await waitFor(() => expect(getByText('新建渠道实例')).toBeTruthy());
    const newBtns = getAllByRole('button', { name: '新建渠道实例' });
    fireEvent.click(newBtns[0]);
    await waitFor(() => expect(document.querySelector('[role="dialog"]')).toBeTruthy());
    const dialog = document.querySelector('[role="dialog"]') as HTMLElement;
    fireEvent.click(within(dialog).getByText('email（SMTP/IMAP 收发邮件）'));
    const setInput = (placeholder: string, value: string) => {
      const el = document.querySelector<HTMLInputElement>(`input[placeholder="${placeholder}"]`)!;
      fireEvent.change(el, { target: { value } });
    };
    setInput('email-work', 'email-work');
    setInput('me@corp.com', 'me@corp.com');
    setInput('smtp.corp.com', 'smtp.corp.com');
    setInput('imap.qq.com', 'imap.qq.com');
    fireEvent.click(within(dialog as HTMLElement).getByText('保存'));

    await waitFor(() =>
      expect(mocks.createChannelInstance).toHaveBeenCalledWith(
        expect.objectContaining({
          options: expect.objectContaining({
            imap: { host: 'imap.qq.com', port: 993, secure: true },
          }),
        }),
      ),
    );
    // 未填 IMAP 登录用户 → 不产生 imapUser 键
    expect(mocks.createChannelInstance.mock.calls[0][0].options.imapUser).toBeUndefined();
  });

  it('渠道实例 email 向导：白名单 textarea 按行进 options.contacts.allow；留空不产生键', async () => {
    mocks.listNotificationEndpoints.mockResolvedValue({ endpoints: [], errors: [] });
    mocks.createChannelInstance.mockResolvedValue({ hash: 'h2', restartRequired: true });
    const { getByText, getAllByRole, container } = render(<IntegrationsWorkspace />);
    await waitFor(() => expect(getByText('新建渠道实例')).toBeTruthy());
    fireEvent.click(getAllByRole('button', { name: '新建渠道实例' })[0]);
    await waitFor(() => expect(document.querySelector('[role="dialog"]')).toBeTruthy());
    const dialog = document.querySelector('[role="dialog"]') as HTMLElement;
    const setInput = (placeholder: string, value: string) => {
      const el = document.querySelector<HTMLInputElement>(`input[placeholder="${placeholder}"]`)!;
      fireEvent.change(el, { target: { value } });
    };
    setInput('email-work', 'email-work');
    setInput('me@corp.com', 'me@corp.com');
    setInput('smtp.corp.com', 'smtp.corp.com');
    const allow = container.ownerDocument.querySelector('textarea')!;
    fireEvent.change(allow, { target: { value: 'you@gmail.com\n\n  @corp.com  \n' } });
    fireEvent.click(within(dialog).getByText('保存'));

    await waitFor(() =>
      expect(mocks.createChannelInstance.mock.calls[0][0].options.contacts).toEqual({
        allow: ['you@gmail.com', '@corp.com'],
      }),
    );
  });

  it('删除渠道实例：确认后调用删除 API', async () => {
    mocks.listChannelInstances.mockResolvedValue({
      channels: [instanceFixture({ name: 'email-work' })],
      hash: 'h1',
    });
    mocks.deleteChannelInstance.mockResolvedValue({ hash: 'h2', restartRequired: true });
    const confirmSpy = vi.spyOn(window, 'confirm').mockReturnValue(true);
    try {
      const { getByText } = render(<IntegrationsWorkspace />);
      await waitFor(() => expect(getByText('email-work')).toBeTruthy());
      // 限定详情头里的删除按钮（端点行也有「删除」，#25 歧义钉）
      const detailHead = document.querySelector('.integration-detail-head')!;
      fireEvent.click(within(detailHead as HTMLElement).getByText('删除'));
      await waitFor(() => expect(mocks.deleteChannelInstance).toHaveBeenCalledWith('email-work'));
      expect(getByText('已保存；重启服务后生效。')).toBeTruthy();
    } finally {
      confirmSpy.mockRestore();
    }
  });

  it('活动页签：进入即自动加载发送记录，按选中实例归属过滤并渲染本地化事件', async () => {
    mocks.listChannelInstances.mockResolvedValue({
      channels: [instanceFixture({ name: 'email' })],
      hash: 'h1',
    });
    mocks.listNotificationEndpoints.mockResolvedValue({
      endpoints: [endpointFixture()],
      errors: [],
    });
    mocks.listNotificationAuditLog.mockResolvedValue([
      { ts: 1_700_000_000_000, type: 'pairing_issued', endpointId: 'endpoint-a' },
    ]);
    const { getByText, getByRole, container } = render(<IntegrationsWorkspace />);
    await waitFor(() => expect(getByText('邮箱A')).toBeTruthy());
    // 配置页签不预加载活动数据
    expect(mocks.listNotificationAuditLog).not.toHaveBeenCalled();
    fireEvent.click(getByRole('tab', { name: '活动' }));
    await waitFor(() => expect(mocks.listNotificationAuditLog).toHaveBeenCalled());
    // 已知类型本地化渲染（非原始枚举）；端点显示名字而非裸 id
    await waitFor(() => expect(getByText('发码')).toBeTruthy());
    expect(container.textContent).toContain('邮箱A');
    expect(container.textContent).not.toContain('endpoint-a');
  });

  it('builtin 实例：不可删除、不建端点（按钮不渲染，明示原因），编辑可用（拍板 2026-12-15）', async () => {
    mocks.listChannelInstances.mockResolvedValue({
      channels: [
        instanceFixture({
          name: 'http',
          plugin: 'http',
          builtin: true,
          host: 'lan',
          port: 18180,
          path: '/messages',
        }),
      ],
      hash: 'h1',
    });
    const { getByText, queryByRole } = render(<IntegrationsWorkspace />);
    await waitFor(() => expect(getByText('http')).toBeTruthy());
    const detailHead = document.querySelector('.integration-detail-head') as HTMLElement;
    // 编辑按钮在（builtin 可编辑）
    expect(within(detailHead).getByText('编辑')).toBeTruthy();
    // 删除按钮不渲染（内置控制台渠道不可删），明示原因
    expect(within(detailHead).queryByText('删除')).toBeNull();
    expect(getByText('内置控制台渠道：不可删除')).toBeTruthy();
    // 端点区：「+ 添加端点」按钮不渲染（文案取 i18n 单源，防假绿断言），明示原因
    const addLabel = translate(getLang(), 'integrations.addEndpoint');
    expect(queryByRole('button', { name: addLabel })).toBeNull();
    expect(getByText('控制台渠道不是外发渠道，不支持通知端点')).toBeTruthy();
  });

  it('编辑渠道实例：向导字段回显 + 保存调 updateChannelInstance（密钥留空不动、非向导键保留）', async () => {
    mocks.listChannelInstances.mockResolvedValue({
      channels: [
        instanceFixture({
          name: 'QQ105766',
          options: {
            address: 'zqguo@qq.com',
            smtp: { host: 'smtp.qq.com', port: 587, secure: false },
            // 非向导键（review #2）：编辑保存必须保留，不得被整体重建静默丢弃
            sendConfirm: 'always',
            sendGuardrails: { maxPerDay: 10 },
          },
        }),
      ],
      hash: 'h1',
    });
    mocks.updateChannelInstance.mockResolvedValue({ hash: 'h2', restartRequired: true });
    const { getByText } = render(<IntegrationsWorkspace />);
    await waitFor(() => expect(getByText('QQ105766')).toBeTruthy());
    const detailHead = document.querySelector('.integration-detail-head') as HTMLElement;
    fireEvent.click(within(detailHead).getByText('编辑'));
    await waitFor(() => expect(document.querySelector('[role="dialog"]')).toBeTruthy());
    // 回显既有 options
    expect(document.querySelector<HTMLInputElement>('input[value="zqguo@qq.com"]')).toBeTruthy();
    // 补 IMAP 段（QQ105766 现实场景）→ 保存
    const imapHostInput = document.querySelector<HTMLInputElement>('input[placeholder="imap.qq.com"]')!;
    fireEvent.change(imapHostInput, { target: { value: 'imap.qq.com' } });
    const dialog = document.querySelector('[role="dialog"]') as HTMLElement;
    fireEvent.click(within(dialog).getByText('保存'));
    await waitFor(() =>
      expect(mocks.updateChannelInstance).toHaveBeenCalledWith(
        'QQ105766',
        expect.objectContaining({
          options: expect.objectContaining({
            address: 'zqguo@qq.com',
            imap: { host: 'imap.qq.com', port: 993, secure: true },
          }),
        }),
      ),
    );
    // 密钥留空 = 不动（不产生 secret 键）
    expect(mocks.updateChannelInstance.mock.calls[0][1].secret).toBeUndefined();
    // 非向导键保留（基底合并，不整体重建）（review #2 钉）
    expect(mocks.updateChannelInstance.mock.calls[0][1].options.sendConfirm).toBe('always');
    expect(mocks.updateChannelInstance.mock.calls[0][1].options.sendGuardrails).toEqual({
      maxPerDay: 10,
    });
  });

  it('编辑模态关闭即清草稿（#20 同源红线）：编辑框密码不串入新建表单', async () => {
    mocks.listChannelInstances.mockResolvedValue({
      channels: [
        instanceFixture({
          name: 'email-work',
          options: { address: 'a@b.c', smtp: { host: 's', port: 587, secure: false } },
        }),
      ],
      hash: 'h1',
    });
    const { getByText, getAllByRole } = render(<IntegrationsWorkspace />);
    await waitFor(() => expect(getByText('email-work')).toBeTruthy());
    const detailHead = document.querySelector('.integration-detail-head') as HTMLElement;
    fireEvent.click(within(detailHead).getByText('编辑'));
    await waitFor(() => expect(document.querySelector('[role="dialog"]')).toBeTruthy());
    // 在编辑框输入明文密码，随后取消
    const pw = document.querySelector<HTMLInputElement>('input[type="password"]')!;
    fireEvent.change(pw, { target: { value: 'typed-secret' } });
    const dialog = document.querySelector('[role="dialog"]') as HTMLElement;
    fireEvent.click(within(dialog).getByText('取消'));
    // 打开新建模态：密码/表单值不得残留
    fireEvent.click(getAllByRole('button', { name: '新建渠道实例' })[0]);
    await waitFor(() => expect(document.querySelector('[role="dialog"]')).toBeTruthy());
    const newPw = document.querySelector<HTMLInputElement>('input[type="password"]')!;
    expect(newPw.value).toBe('');
    const nameInput = document.querySelector<HTMLInputElement>('input[placeholder="email-work"]')!;
    expect(nameInput.value).toBe('');
  });

  it('pairable 实例渲染「配对」按钮，点击经 pairChannelInstance 弹配对模态（拍板 2026-12-15）', async () => {
    mocks.listChannelInstances.mockResolvedValue({
      channels: [
        instanceFixture({ name: 'weixin', plugin: 'weixin', pairable: true, state: 'dormant' }),
      ],
      hash: 'h1',
    });
    mocks.pairChannelInstance.mockResolvedValue({
      name: 'weixin',
      result: { status: 'awaiting_scan', qrContent: 'weixin://pair/xyz', message: 'scan me' },
    });
    const { getByText } = render(<IntegrationsWorkspace />);
    await waitFor(() => expect(getByText('weixin')).toBeTruthy());
    const detailHead = document.querySelector('.integration-detail-head') as HTMLElement;
    // 配对按钮只对 pairable（SPI pair()）实例渲染
    fireEvent.click(within(detailHead).getByText('扫码配对'));
    await waitFor(() => expect(mocks.pairChannelInstance).toHaveBeenCalledWith('weixin'));
    // 配对模态弹出（QR 由 qrcode 本地渲染为 data URL，扫码目标不外泄）
    await waitFor(() => expect(document.querySelector('[role="dialog"]')).toBeTruthy());
    expect(getByText('扫码配对 · weixin')).toBeTruthy();
    await waitFor(() => {
      const img = document.querySelector<HTMLImageElement>('img[alt="扫码配对二维码"]');
      expect(img?.src.startsWith('data:image/png')).toBe(true);
    });
  });

  it('非 pairable 实例不渲染「配对」按钮', async () => {
    mocks.listChannelInstances.mockResolvedValue({
      channels: [instanceFixture({ name: 'email-work', state: 'running' })],
      hash: 'h1',
    });
    const { getByText, queryByText } = render(<IntegrationsWorkspace />);
    await waitFor(() => expect(getByText('email-work')).toBeTruthy());
    expect(queryByText('扫码配对')).toBeNull();
  });
});

describe('集成页补强（2026-12-15 三项）', () => {
  it('新建渠道实例：weixin 零配置分支（只需实例名，凭据随扫码配对）', async () => {
    mocks.listNotificationEndpoints.mockResolvedValue({ endpoints: [], errors: [] });
    mocks.createChannelInstance.mockResolvedValue({ hash: 'h1', restartRequired: true });
    const { getAllByRole, getByText } = render(<IntegrationsWorkspace />);
    await waitFor(() => expect(getByText('新建渠道实例')).toBeTruthy());
    fireEvent.click(getAllByRole('button', { name: '新建渠道实例' })[0]);
    await waitFor(() => expect(document.querySelector('[role="dialog"]')).toBeTruthy());
    const dialog = document.querySelector('[role="dialog"]') as HTMLElement;
    // 类型下拉切换到 weixin（旧版 disabled 拦路的手动配置，现已放开）
    fireEvent.change(within(dialog).getByRole('combobox'), { target: { value: 'weixin' } });
    // weixin 分支不渲染 email 向导字段（SMTP/IMAP 与本类型无关）
    expect(document.querySelector('input[placeholder="smtp.corp.com"]')).toBeNull();
    fireEvent.change(within(dialog).getByPlaceholderText('email-work'), { target: { value: 'weixin-2' } });
    fireEvent.click(
      within(dialog).getByRole('button', { name: translate(getLang(), 'integrations.form.save') }),
    );
    await waitFor(() =>
      expect(mocks.createChannelInstance).toHaveBeenCalledWith(
        expect.objectContaining({ plugin: 'weixin', name: 'weixin-2', options: {} }),
      ),
    );
  });

  it('端点 target 选择器：有最近会话时渲染下拉，选择即填入 target', async () => {
    mocks.listChannelConversations.mockResolvedValueOnce([
      { conversationId: 'conv-1', lastSeenMs: 1797330000000 },
    ]);
    mocks.listChannelInstances.mockResolvedValue({
      channels: [instanceFixture({ name: 'weixin-2', plugin: 'weixin' })],
      hash: 'h1',
    });
    mocks.listNotificationEndpoints.mockResolvedValue({ endpoints: [], errors: [] });
    const { getByRole, getByText } = render(<IntegrationsWorkspace />);
    await waitFor(() => expect(getByText('weixin-2')).toBeTruthy());
    const addLabel = translate(getLang(), 'integrations.addEndpoint');
    fireEvent.click(getByRole('button', { name: addLabel }));
    await waitFor(() => expect(getByRole('dialog')).toBeTruthy());
    const dialog = getByRole('dialog');
    // 候选到达后渲染选择器（无 SPI/无数据时不渲染，回落手动填写）
    await waitFor(() => expect(within(dialog).getByText(/conv-1/)).toBeTruthy());
    const selects = within(dialog).getAllByRole('combobox');
    const picker = selects[selects.length - 1] as HTMLSelectElement;
    fireEvent.change(picker, { target: { value: 'conv-1' } });
    const targetInput = within(dialog).getByPlaceholderText(
      translate(getLang(), 'integrations.form.targetPlaceholder'),
    ) as HTMLInputElement;
    expect(targetInput.value).toBe('conv-1');
  });

  it('feishu 创建分支：App ID/Secret 必填校验 + options.appId 与 secret 落库（review F5/F7）', async () => {
    mocks.listNotificationEndpoints.mockResolvedValue({ endpoints: [], errors: [] });
    mocks.createChannelInstance.mockClear();
    mocks.createChannelInstance.mockResolvedValue({ hash: 'h1', restartRequired: true });
    const { getAllByRole, getByText } = render(<IntegrationsWorkspace />);
    await waitFor(() => expect(getByText('新建渠道实例')).toBeTruthy());
    fireEvent.click(getAllByRole('button', { name: '新建渠道实例' })[0]);
    await waitFor(() => expect(document.querySelector('[role="dialog"]')).toBeTruthy());
    const dialog = document.querySelector('[role="dialog"]') as HTMLElement;
    fireEvent.change(within(dialog).getByRole('combobox'), { target: { value: 'feishu' } });
    fireEvent.change(within(dialog).getByPlaceholderText('email-work'), { target: { value: 'feishu-2' } });
    // 缺 App ID/Secret：fail-loud 拒绝（实例域文案，不是端点域）
    fireEvent.click(within(dialog).getByRole('button', { name: translate(getLang(), 'integrations.form.save') }));
    await waitFor(() =>
      expect(within(dialog).getByText(translate(getLang(), 'integrations.instance.form.required'))).toBeTruthy(),
    );
    expect(mocks.createChannelInstance).not.toHaveBeenCalled();
    fireEvent.change(within(dialog).getByPlaceholderText('cli_a0xxxxxxxxxxxxxx'), { target: { value: 'cli_test' } });
    const secretInput = dialog.querySelector('input[type="password"]') as HTMLInputElement;
    fireEvent.change(secretInput, { target: { value: 'sec-1' } });
    fireEvent.click(within(dialog).getByRole('button', { name: translate(getLang(), 'integrations.form.save') }));
    await waitFor(() =>
      expect(mocks.createChannelInstance).toHaveBeenCalledWith(
        expect.objectContaining({
          plugin: 'feishu',
          name: 'feishu-2',
          options: { appId: 'cli_test' },
          secret: 'sec-1',
        }),
      ),
    );
  });

  it('最近会话查询失败：显示失败提示（与「无数据」可区分），手动填写仍可用（review F3/F7）', async () => {
    mocks.listChannelConversations.mockRejectedValueOnce(new Error('boom'));
    mocks.listChannelInstances.mockResolvedValue({
      channels: [instanceFixture({ name: 'weixin-2', plugin: 'weixin' })],
      hash: 'h1',
    });
    mocks.listNotificationEndpoints.mockResolvedValue({ endpoints: [], errors: [] });
    const { getByRole, getByText } = render(<IntegrationsWorkspace />);
    await waitFor(() => expect(getByText('weixin-2')).toBeTruthy());
    fireEvent.click(getByRole('button', { name: translate(getLang(), 'integrations.addEndpoint') }));
    await waitFor(() => expect(getByRole('dialog')).toBeTruthy());
    // 失败提示上浮（不是静默空）
    await waitFor(() =>
      expect(
        within(getByRole('dialog')).getByText(translate(getLang(), 'integrations.form.conversationsUnavailable')),
      ).toBeTruthy(),
    );
    // 手动填写照常可用
    const targetInput = within(getByRole('dialog')).getByPlaceholderText(
      translate(getLang(), 'integrations.form.targetPlaceholder'),
    ) as HTMLInputElement;
    fireEvent.change(targetInput, { target: { value: 'me@corp.com' } });
    expect(targetInput.value).toBe('me@corp.com');
  });

  // ── schema 驱动通用配置表单（arch/plugins-distribution.md §3 三消费①）──
  // 服务端投影对 secretOptions 键下发 RedactedSecret 占位（review H1：明文不进浏览器）
  const secretPlaceholder = { configured: true, ref: 'literal' };
  const schemaInstance = () =>
    instanceFixture({
      name: 'weixin-s',
      plugin: 'weixin',
      options: { corpid: 'corp1', token: secretPlaceholder },
      configSchema: {
        type: 'object',
        properties: {
          corpid: { type: 'string', description: 'Corp ID' },
          token: { type: 'string' },
          retries: { type: 'integer', default: 3 },
        },
      },
      secretOptions: ['token'],
    });

  it('有 configSchema：编辑渲染 SchemaForm（secretOptions=密码框），保存合成 options 提交', async () => {
    mocks.updateChannelInstance.mockResolvedValue({ hash: 'h2', restartRequired: true });
    mocks.listChannelInstances.mockResolvedValue({
      channels: [schemaInstance()],
      hash: 'h1',
    });
    const { getByText, getByDisplayValue } = render(<IntegrationsWorkspace />);
    await waitFor(() => expect(getByText('weixin-s')).toBeTruthy());
    const detailHead = document.querySelector('.integration-detail-head') as HTMLElement;
    fireEvent.click(within(detailHead).getByText('编辑'));
    await waitFor(() => expect(document.querySelector('[role="dialog"]')).toBeTruthy());
    // schema 表单渲染现值（非 JSON textarea 主面）
    expect(getByDisplayValue('corp1')).toBeTruthy();
    // secretOptions 键渲染密码框，且不回显占位/明文（review H1；
    // 明文负向钉见 SchemaForm.test「密码框永不回显现值」）
    const dialog = document.querySelector('[role="dialog"]') as HTMLElement;
    const pwd = dialog.querySelector('input[type="password"]') as HTMLInputElement;
    expect(pwd).toBeTruthy();
    expect(pwd.value).toBe('');
    // 改字段后保存 → 合成 options（undefined 键剔除；schema 默认值不强塞）
    fireEvent.change(getByDisplayValue('corp1'), { target: { value: 'corp2' } });
    fireEvent.click(within(dialog).getByText(translate(getLang(), 'integrations.form.save')));
    await waitFor(() =>
      expect(mocks.updateChannelInstance).toHaveBeenCalledWith(
        'weixin-s',
        expect.objectContaining({
          // secret 键占位原样往返（服务端 resolveEchoPlaceholders 恢复现值）；
          // 用户输入新值才替换——绝无明文落 options
          options: { corpid: 'corp2', token: secretPlaceholder },
        }),
      ),
    );
  });

  it('「高级（JSON）」切换：双向定格不丢值；JSON 态保存走解析路径', async () => {
    mocks.updateChannelInstance.mockResolvedValue({ hash: 'h2', restartRequired: true });
    mocks.listChannelInstances.mockResolvedValue({
      channels: [schemaInstance()],
      hash: 'h1',
    });
    const { getByText, getByDisplayValue } = render(<IntegrationsWorkspace />);
    await waitFor(() => expect(getByText('weixin-s')).toBeTruthy());
    const detailHead = document.querySelector('.integration-detail-head') as HTMLElement;
    fireEvent.click(within(detailHead).getByText('编辑'));
    await waitFor(() => expect(document.querySelector('[role="dialog"]')).toBeTruthy());
    const dialog = document.querySelector('[role="dialog"]') as HTMLElement;
    // 表单→JSON：表单态定格进文本
    fireEvent.change(getByDisplayValue('corp1'), { target: { value: 'corp3' } });
    fireEvent.click(
      within(dialog).getByText(translate(getLang(), 'integrations.instance.form.schemaAdvanced')),
    );
    const textarea = dialog.querySelector('textarea') as HTMLTextAreaElement;
    // 定格值=表单态（secret 键是占位对象，不是明文——review H1）
    expect(JSON.parse(textarea.value)).toEqual({ corpid: 'corp3', token: secretPlaceholder });
    // JSON→表单：解析回填（不丢用户编辑）
    fireEvent.change(textarea, { target: { value: '{"corpid":"corp4","token":"tok"}' } });
    fireEvent.click(
      within(dialog).getByText(translate(getLang(), 'integrations.instance.form.schemaBackToForm')),
    );
    expect(getByDisplayValue('corp4')).toBeTruthy();
    // JSON 态保存走解析路径
    fireEvent.click(
      within(dialog).getByText(translate(getLang(), 'integrations.instance.form.schemaAdvanced')),
    );
    fireEvent.click(within(dialog).getByText(translate(getLang(), 'integrations.form.save')));
    await waitFor(() =>
      expect(mocks.updateChannelInstance).toHaveBeenCalledWith(
        'weixin-s',
        expect.objectContaining({ options: { corpid: 'corp4', token: 'tok' } }),
      ),
    );
  });

  it('无 configSchema：恒 JSON 表单（无「高级」切换），提交走解析路径', async () => {
    mocks.updateChannelInstance.mockResolvedValue({ hash: 'h2', restartRequired: true });
    mocks.listChannelInstances.mockResolvedValue({
      // 非 email（email 走向导分支）非 builtin → generic 形态
      channels: [instanceFixture({ name: 'plug-s', plugin: 'someplug', options: { address: 'a@b.c' } })],
      hash: 'h1',
    });
    const { getByText } = render(<IntegrationsWorkspace />);
    await waitFor(() => expect(getByText('plug-s')).toBeTruthy());
    const detailHead = document.querySelector('.integration-detail-head') as HTMLElement;
    fireEvent.click(within(detailHead).getByText('编辑'));
    await waitFor(() => expect(document.querySelector('[role="dialog"]')).toBeTruthy());
    const dialog = document.querySelector('[role="dialog"]') as HTMLElement;
    // 无 schema：切换按钮不渲染
    expect(
      within(dialog).queryByText(translate(getLang(), 'integrations.instance.form.schemaAdvanced')),
    ).toBeNull();
    const textarea = dialog.querySelector('textarea') as HTMLTextAreaElement;
    expect(JSON.parse(textarea.value)).toEqual({ address: 'a@b.c' });
  });
});
