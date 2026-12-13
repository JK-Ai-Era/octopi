// @vitest-environment jsdom
/**
 * PluginsPanel — 设置页「插件」tab（P1 只读盘点）。
 *
 * 钉住：列表状态徽标（运行中/已禁用+判定来源/失败@阶段）、全局诊断横幅
 * fail-loud、详情 secret 脱敏回显与空态文案。启停开关与认证 503 属 P2 用例。
 */
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { render, screen, cleanup, fireEvent, waitFor } from '@testing-library/react';
import { PluginsPanel } from './PluginsPanel';
import { setLang } from '../i18n/core';

const LIST_DATA = {
  plugins: [
    {
      id: 'deepseek',
      name: 'DeepSeek 方言',
      version: '1.0.0',
      description: 'desc',
      source: { path: '/plugins/deepseek', factory: false },
      enable: { enabled: true, decidedBy: 'entries' },
      runtime: { status: 'registered' },
      contributions: { providers: 1, tools: 0, commands: 0, hooks: 2, services: 0, channels: 0 },
      referencedBy: ['models.providers.deepseek-main'],
    },
    {
      id: 'acme',
      name: 'acme',
      source: { path: '/plugins/acme', factory: false },
      enable: { enabled: false, decidedBy: 'blockList', reason: 'blocklisted' },
      runtime: { status: 'disabled', stage: 'policy', reason: 'blocklisted' },
      contributions: { tools: 3, commands: 0, hooks: 0, services: 0, providers: 0, channels: 0 },
      referencedBy: [],
    },
    {
      id: 'broken',
      name: 'broken',
      source: { path: '/plugins/broken', factory: false },
      enable: { enabled: true, decidedBy: 'default' },
      runtime: { status: 'failed', stage: 'manifest', reason: 'Plugin manifest is not valid JSON' },
      contributions: { tools: 0, commands: 0, hooks: 0, services: 0, providers: 0, channels: 0 },
      referencedBy: [],
    },
    {
      id: 'solo',
      name: 'solo 插件',
      version: '1.0.0',
      source: { path: '/plugins/solo', factory: false },
      enable: { enabled: true, decidedBy: 'entries' },
      runtime: { status: 'registered' },
      contributions: { tools: 0, commands: 0, hooks: 0, services: 0, providers: 0, channels: 0 },
      referencedBy: [],
    },
    {
      id: 'feishu',
      name: '飞书渠道',
      description: 'feishu channel',
      source: { path: '/plugins/feishu', factory: false },
      enable: { enabled: true, decidedBy: 'default' },
      runtime: { status: 'registered' },
      contributions: { providers: 0, tools: 0, commands: 0, hooks: 0, services: 0, channels: 1 },
      referencedBy: ['channels.feishu'],
    },
  ],
  issues: [{ id: 'discovery', status: 'failed', stage: 'publish', reason: 'New discovery has no publishable plugins' }],
  hash: 'h1',
};

const DETAIL_DATA = {
  detail: {
    ...LIST_DATA.plugins[0],
    apiVersion: '1',
    entry: './index.js',
    engine: { octopi: '>=0 <1', compatible: true },
    requiresPlugins: ['acme'],
    legacyPluginIds: ['deepseek-old'],
    secretOptions: ['token'],
    configSchema: { type: 'object' },
    entryConfig: { key: 'deepseek', values: { token: '[redacted]', region: 'cn' } },
    contributes: { providers: ['deepseek'], tools: [], commands: [], hooks: ['message_sent'], services: [], channels: [] },
    doctor: {
      healthy: true,
      findings: [
        { id: 'PLG001', severity: 'ok', message: 'octopi.plugin.json parsed' },
        { id: 'PLG003', severity: 'ok', message: 'engine 0.143.2 satisfies >=0 <1' },
      ],
    },
    diagnostics: [{ id: 'deepseek', status: 'registered', stage: 'publish', reason: 'registered' }],
  },
  hash: 'h1',
};

/** 无引用插件详情（禁用不加确认步的对照组） */
const SOLO_DETAIL = {
  detail: {
    ...LIST_DATA.plugins[3],
    apiVersion: '1',
    requiresPlugins: [],
    legacyPluginIds: [],
    secretOptions: [],
    entryConfig: { key: 'solo', values: {} },
    contributes: { providers: [], tools: [], commands: [], hooks: [], services: [], channels: [] },
    doctor: null,
    diagnostics: [],
  },
  hash: 'h1',
};

/** 仅渠道引用的插件详情（降级指引对照组：无 provider 引用 → 不给通用协议退路提示） */
const FEISHU_DETAIL = {
  detail: {
    ...LIST_DATA.plugins[4],
    apiVersion: '1',
    requiresPlugins: [],
    legacyPluginIds: [],
    secretOptions: ['appSecret'],
    entryConfig: { key: 'feishu', values: { appSecret: '[redacted]' } },
    contributes: { providers: [], tools: [], commands: [], hooks: [], services: [], channels: ['feishu'] },
    doctor: null,
    diagnostics: [],
  },
  hash: 'h1',
};

const BROKEN_DETAIL = {
  detail: {
    ...LIST_DATA.plugins[2],
    apiVersion: '1',
    requiresPlugins: [],
    legacyPluginIds: [],
    // B1 fail-closed：manifest 不可读 → 密钥面未知 → 全量打码
    secretOptions: null,
    entryConfig: { key: 'broken', values: { apiKey: '[redacted]', region: '[redacted]' } },
    contributes: { providers: [], tools: [], commands: [], hooks: [], services: [], channels: [] },
    diagnostics: [
      { id: 'broken', status: 'failed', stage: 'manifest', reason: 'Plugin manifest is not valid JSON' },
    ],
  },
  hash: 'h1',
};

/** 桩掉 fetch：/plugins 列表 + /plugins/:id 详情 + P2 启停 POST；记录调用供断言 */
let fetchCalls: Array<{ url: string; method: string; body?: string }> = [];

function stubFetch(): void {
  fetchCalls = [];
  vi.stubGlobal(
    'fetch',
    vi.fn(async (url: string, init?: { method?: string; body?: string }) => {
      const method = init?.method ?? 'GET';
      const pathname = new URL(String(url)).pathname;
      fetchCalls.push({ url: pathname, method, body: init?.body });
      const respond = (data: unknown): unknown => ({
        ok: true,
        json: async () => ({ ok: true, data }),
      }) as unknown as Response;
      if (method === 'POST' && /\/plugins\/[^/]+\/(enable|disable)$/.test(pathname)) {
        return respond({ hash: 'h2', applied: 'restart-required', backupPath: '/tmp/b', warnings: [] });
      }
      if (method === 'PATCH' && pathname.endsWith('/config')) {
        return respond({ hash: 'h2', applied: 'restart-required', backupPath: '/tmp/b', warnings: [] });
      }
      if (pathname.endsWith('/plugins/deepseek')) return respond(DETAIL_DATA);
      if (pathname.endsWith('/plugins/broken')) return respond(BROKEN_DETAIL);
      if (pathname.endsWith('/plugins/solo')) return respond(SOLO_DETAIL);
      if (pathname.endsWith('/plugins/feishu')) return respond(FEISHU_DETAIL);
      if (pathname.endsWith('/plugins')) return respond(LIST_DATA);
      return respond(null);
    }),
  );
}

describe('PluginsPanel（P1 只读盘点）', () => {
  beforeEach(() => {
    setLang('zh');
    stubFetch();
  });
  afterEach(() => {
    cleanup();
    vi.unstubAllGlobals();
  });

  it('列表渲染三种运行态徽标（运行中/已禁用+判定来源/失败@阶段）与全局诊断横幅', async () => {
    render(<PluginsPanel />);
    await waitFor(() => expect(screen.getByTestId('plugin-row-deepseek')).toBeTruthy());
    expect(screen.getByText('DeepSeek 方言')).toBeTruthy();
    expect(screen.getAllByText('运行中').length).toBeGreaterThan(0);
    expect(screen.getByText(/已禁用/)).toBeTruthy();
    expect(screen.getByText(/被 blockList 拦截/)).toBeTruthy();
    expect(screen.getByText(/失败@manifest/)).toBeTruthy();
    // 全局诊断 fail-loud：不静默吞
    const issues = screen.getByTestId('plugin-global-issues');
    expect(issues.textContent).toContain('New discovery has no publishable plugins');
  });

  it('点击行加载详情：secret 脱敏回显 + 反向引用 + 诊断', async () => {
    render(<PluginsPanel />);
    await waitFor(() => expect(screen.getByTestId('plugin-row-deepseek')).toBeTruthy());
    fireEvent.click(screen.getByTestId('plugin-row-deepseek'));
    await waitFor(() => {
      const detail = screen.getByTestId('plugin-detail');
      expect(detail.textContent).toContain('[redacted]');
      expect(detail.textContent).toContain('models.providers.deepseek-main');
      expect(detail.textContent).toContain('message_sent');
      // P3：doctor 检查结果（PLG0xx）渲染进诊断区
      expect(screen.getByTestId('plugin-doctor').textContent).toContain('PLG001');
    });
    // 密钥值绝不回显明文
    expect(screen.getByTestId('plugin-detail').textContent).not.toContain('plain-token');
  });

  it('B1 fail-closed 呈现：manifest 不可读时明示全部脱敏，明文绝不回显', async () => {
    render(<PluginsPanel />);
    await waitFor(() => expect(screen.getByTestId('plugin-row-broken')).toBeTruthy());
    fireEvent.click(screen.getByTestId('plugin-row-broken'));
    await waitFor(() => {
      const detail = screen.getByTestId('plugin-detail');
      expect(detail.textContent).toContain('配置值已全部脱敏');
      expect(detail.textContent).toContain('[redacted]');
    });
    const text = screen.getByTestId('plugin-detail').textContent ?? '';
    expect(text).not.toContain('sk-');
    expect(text).not.toMatch(/"apiKey": "(?!\[redacted\])/);
  });

  it('P2 启停：开关写盘（乐观锁 hash + disable 端点）并显示「需重启生效」横幅', async () => {
    // deepseek 有引用（models.providers.deepseek-main）：禁用前必须过后果确认
    const confirmSpy = vi.spyOn(window, 'confirm').mockReturnValue(true);
    render(<PluginsPanel />);
    await waitFor(() => expect(screen.getByTestId('plugin-row-deepseek')).toBeTruthy());
    fireEvent.click(screen.getByTestId('plugin-row-deepseek'));
    await waitFor(() => expect(screen.getByText('禁用')).toBeTruthy());
    fireEvent.click(screen.getByText('禁用'));
    await waitFor(() => {
      const banner = screen.getByTestId('plugin-restart-banner');
      expect(banner.textContent).toContain('需重启生效');
      // 引导重启：横幅内直接给出重启入口（不再是纯 CLI 提示）
      expect(banner.querySelector('[data-testid="service-restart-button"]')).toBeTruthy();
    });
    expect(confirmSpy).toHaveBeenCalledTimes(1);
    expect(confirmSpy.mock.calls[0]![0]).toContain('models.providers.deepseek-main');
    // provider 类引用有通用协议退路 → 降级指引必须在场
    expect(confirmSpy.mock.calls[0]![0]).toContain('降级路径');
    const post = fetchCalls.find((c) => c.method === 'POST');
    expect(post?.url).toContain('/plugins/deepseek/disable');
    expect(JSON.parse(post?.body ?? '{}')).toEqual({ hash: 'h1' });
    confirmSpy.mockRestore();
  });

  it('禁用被引用插件：确认框取消则不发任何写请求', async () => {
    const confirmSpy = vi.spyOn(window, 'confirm').mockReturnValue(false);
    render(<PluginsPanel />);
    await waitFor(() => expect(screen.getByTestId('plugin-row-deepseek')).toBeTruthy());
    fireEvent.click(screen.getByTestId('plugin-row-deepseek'));
    await waitFor(() => expect(screen.getByText('禁用')).toBeTruthy());
    fireEvent.click(screen.getByText('禁用'));
    expect(confirmSpy).toHaveBeenCalledTimes(1);
    expect(fetchCalls.filter((c) => c.method === 'POST')).toEqual([]);
    expect(screen.queryByTestId('plugin-restart-banner')).toBeNull();
    confirmSpy.mockRestore();
  });

  it('无引用禁用不加确认步（止血阀不设摩擦）', async () => {
    const confirmSpy = vi.spyOn(window, 'confirm').mockReturnValue(true);
    render(<PluginsPanel />);
    await waitFor(() => expect(screen.getByTestId('plugin-row-solo')).toBeTruthy());
    fireEvent.click(screen.getByTestId('plugin-row-solo'));
    await waitFor(() => expect(screen.getByText('禁用')).toBeTruthy());
    fireEvent.click(screen.getByText('禁用'));
    await waitFor(() => expect(screen.getByTestId('plugin-restart-banner')).toBeTruthy());
    expect(confirmSpy).not.toHaveBeenCalled();
    expect(fetchCalls.find((c) => c.method === 'POST')?.url).toContain('/plugins/solo/disable');
    confirmSpy.mockRestore();
  });

  it('降级指引：仅渠道引用的禁用确认不给通用协议退路提示', async () => {
    const confirmSpy = vi.spyOn(window, 'confirm').mockReturnValue(true);
    render(<PluginsPanel />);
    await waitFor(() => expect(screen.getByTestId('plugin-row-feishu')).toBeTruthy());
    fireEvent.click(screen.getByTestId('plugin-row-feishu'));
    await waitFor(() => expect(screen.getByText('禁用')).toBeTruthy());
    fireEvent.click(screen.getByText('禁用'));
    await waitFor(() =>
      expect(fetchCalls.find((c) => c.method === 'POST')?.url).toContain('/plugins/feishu/disable'),
    );
    expect(confirmSpy).toHaveBeenCalledTimes(1);
    expect(confirmSpy.mock.calls[0]![0]).toContain('channels.feishu');
    // 渠道类引用没有通用协议退路 → 不得给降级指引（不做无根据的承诺）
    expect(confirmSpy.mock.calls[0]![0]).not.toContain('降级路径');
    confirmSpy.mockRestore();
  });

  it('P2b 配置编辑：密钥键草稿留空不回显、改动键进 patch、合并语义保存', async () => {
    render(<PluginsPanel />);
    await waitFor(() => expect(screen.getByTestId('plugin-row-deepseek')).toBeTruthy());
    fireEvent.click(screen.getByTestId('plugin-row-deepseek'));
    await waitFor(() => expect(screen.getByText('编辑配置')).toBeTruthy());
    fireEvent.click(screen.getByText('编辑配置'));
    await waitFor(() => expect(screen.getByTestId('plugin-config-editor')).toBeTruthy());
    // 密钥键不回显：草稿为空 + 占位提示（'[redacted]' 绝不进输入框）
    const secretInput = screen.getByPlaceholderText('密钥已配置，留空保持') as HTMLInputElement;
    expect(secretInput.value).toBe('');
    // 改动非密钥键 → 只该键进 patch
    const regionInput = screen.getByDisplayValue('"cn"') as HTMLInputElement;
    fireEvent.change(regionInput, { target: { value: '"us"' } });
    fireEvent.click(screen.getByText('保存配置'));
    await waitFor(() => expect(screen.getByTestId('plugin-restart-banner')).toBeTruthy());
    const patchCall = fetchCalls.find((c) => c.method === 'PATCH');
    expect(patchCall?.url).toContain('/plugins/deepseek/config');
    const body = JSON.parse(patchCall?.body ?? '{}');
    expect(body).toMatchObject({ config: { region: 'us' }, unset: [], hash: 'h1' });
    expect(JSON.stringify(body)).not.toContain('token'); // 留空保持的密钥键不进 patch
  });

  it('空列表渲染空态文案', async () => {
    vi.stubGlobal(
      'fetch',
      vi.fn(async () =>
        ({ ok: true, json: async () => ({ ok: true, data: { plugins: [], issues: [], hash: 'h' } }) }) as unknown as Response,
      ),
    );
    render(<PluginsPanel />);
    await waitFor(() => expect(screen.getByText(/未发现插件/)).toBeTruthy());
  });
});
