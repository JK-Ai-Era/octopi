// @vitest-environment jsdom
/**
 * ModelCatalogPanel — E1 平台目录面板回归锚。
 *
 * 断言关键动作的真实请求（创建 body、停用 PATCH body/URL）与 403 权限回执；
 * 每个用例能被「删掉对应 UI 逻辑」打红（M1 评审 M5 假测试教训）。
 */
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { render, screen, cleanup, fireEvent, waitFor } from '@testing-library/react';
import { ModelCatalogPanel } from './ModelCatalogPanel';
import { setLang } from '../i18n/core';
import { setRegistryToken } from '../console-key';

interface RecordedCall {
  url: string;
  method: string;
  body: unknown;
}

let calls: RecordedCall[] = [];

interface RouteResult {
  ok: boolean;
  status: number;
  body: unknown;
}

function stubFetch(responder: (url: string, method: string) => RouteResult): void {
  calls = [];
  vi.stubGlobal(
    'fetch',
    vi.fn(async (url: string, init?: { method?: string; body?: string }) => {
      const method = init?.method ?? 'GET';
      calls.push({ url: String(url), method, body: init?.body ? JSON.parse(init.body) : undefined });
      const r = responder(String(url), method);
      return {
        ok: r.ok,
        status: r.status,
        json: async () => r.body,
        text: async () => JSON.stringify(r.body),
      } as unknown as Response;
    }),
  );
}

const OFFERINGS_OK = [
  {
    offeringId: 'o-1',
    displayName: 'GPT-Test',
    providerRef: 'openai-main',
    modelId: 'gpt-test',
    contextWindow: 200000,
    reasoning: true,
    enabled: true,
    createdAt: 1,
    updatedAt: 1,
  },
];

/** L1 模型配置视图（models.providers）：目录面板下拉来源 */
const CONFIG_MODELS_OK = {
  providers: [
    {
      name: 'openai-main',
      baseUrl: 'https://api.openai.test',
      api: 'openai-completions',
      models: [{ id: 'gpt-test', name: 'GPT Test' }],
    },
    {
      name: 'anthropic-main',
      baseUrl: 'https://api.anthropic.test',
      api: 'anthropic-messages',
      models: [{ id: 'claude-x', name: 'Claude X' }],
    },
  ],
  level: {},
  embedding: null,
  rerank: null,
  decision: null,
  hash: 'h-1',
};

function offeringsResponder(url: string, method: string): RouteResult {
  if (url.endsWith('/registry/offerings') && method === 'GET') {
    return { ok: true, status: 200, body: { ok: true, data: OFFERINGS_OK } };
  }
  if (url.endsWith('/config/models') && method === 'GET') {
    return { ok: true, status: 200, body: { ok: true, data: CONFIG_MODELS_OK } };
  }
  return { ok: true, status: 200, body: { ok: true, data: {} } };
}

beforeEach(() => {
  setLang('zh');
  localStorage.clear();
  // 面板有无租户身份门（M2b）：测试必须持 token 才走管理面
  setRegistryToken('rt-1');
  window.__OCTOPI_GATEWAY__ = { baseUrl: 'http://gw.test:18180', apiKey: 'injected-key' };
});

afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
  setRegistryToken('');
  window.__OCTOPI_GATEWAY__ = null;
});

describe('ModelCatalogPanel', () => {
  it('列表渲染条目（displayName + 平台面 providerRef/modelId + 状态）', async () => {
    stubFetch(offeringsResponder);
    render(<ModelCatalogPanel />);
    await waitFor(() => expect(screen.getByText('GPT-Test')).toBeTruthy());
    expect(screen.getByText('openai-main/gpt-test')).toBeTruthy();
    expect(screen.getByText('启用')).toBeTruthy();
  });

  it('创建：provider/model 下拉来自 L1 配置，POST 携带 displayName/providerRef/modelId', async () => {
    stubFetch(offeringsResponder);
    render(<ModelCatalogPanel />);
    await waitFor(() => expect(screen.getByText('GPT-Test')).toBeTruthy());

    // provider 下拉列出 L1 两个 provider；model 下拉初始禁用（未选 provider）
    const providerSel = screen.getByLabelText('provider（models.providers 键）') as HTMLSelectElement;
    const modelSel = screen.getByLabelText('model id') as HTMLSelectElement;
    expect(providerSel.querySelectorAll('option')).toHaveLength(3); // placeholder + 2 provider
    expect(providerSel.textContent).toContain('openai-main');
    expect(providerSel.textContent).toContain('anthropic-main');
    expect(modelSel.disabled).toBe(true);

    fireEvent.change(screen.getByLabelText('展示名'), { target: { value: 'Claude-X' } });
    fireEvent.change(providerSel, { target: { value: 'anthropic-main' } });

    // 两级过滤：选 anthropic-main 后 model 下拉只列 claude-x（不含 openai-main 的 gpt-test）
    await waitFor(() => expect(modelSel.disabled).toBe(false));
    expect(modelSel.querySelectorAll('option')).toHaveLength(2); // placeholder + claude-x
    expect(modelSel.textContent).toContain('Claude X (claude-x)');
    expect(modelSel.textContent).not.toContain('gpt-test');
    // 未选 model 前「添加」禁用（不可误提交）
    expect((screen.getByText('添加') as HTMLButtonElement).disabled).toBe(true);

    fireEvent.change(modelSel, { target: { value: 'claude-x' } });
    expect((screen.getByText('添加') as HTMLButtonElement).disabled).toBe(false);
    fireEvent.click(screen.getByText('添加'));

    await waitFor(() => {
      const post = calls.find((c) => c.method === 'POST');
      expect(post).toBeTruthy();
      expect(post!.url).toContain('/registry/offerings');
      expect(post!.body).toEqual({
        displayName: 'Claude-X',
        providerRef: 'anthropic-main',
        modelId: 'claude-x',
      });
    });
  });

  it('L1 配置拉取失败：显式降级回执 + 下拉无选项 + 提交不可用', async () => {
    stubFetch((url, method) => {
      if (url.endsWith('/config/models') && method === 'GET') {
        return { ok: false, status: 500, body: { ok: false, error: 'config_admin_failed' } };
      }
      return offeringsResponder(url, method);
    });
    render(<ModelCatalogPanel />);
    await waitFor(() => expect(screen.getByText('GPT-Test')).toBeTruthy());
    await waitFor(() =>
      expect(screen.getByText(/加载 L1 模型配置失败/)).toBeTruthy(),
    );
    const providerSel = screen.getByLabelText('provider（models.providers 键）') as HTMLSelectElement;
    expect(providerSel.querySelectorAll('option')).toHaveLength(1); // 只有 placeholder
    expect(screen.queryByText('openai-main')).toBeNull();
    expect((screen.getByText('添加') as HTMLButtonElement).disabled).toBe(true);
  });

  it('L1 为空（非失败）：给出解释文案（不是只见空下拉）', async () => {
    stubFetch((url, method) => {
      if (url.endsWith('/config/models') && method === 'GET') {
        return { ok: true, status: 200, body: { ok: true, data: { ...CONFIG_MODELS_OK, providers: [] } } };
      }
      return offeringsResponder(url, method);
    });
    render(<ModelCatalogPanel />);
    await waitFor(() => expect(screen.getByText('GPT-Test')).toBeTruthy());
    await waitFor(() => expect(screen.getByText(/L1 models\.providers 为空/)).toBeTruthy());
  });

  it('停用切换：PATCH /registry/offerings/:id body {enabled:false}', async () => {
    stubFetch(offeringsResponder);
    render(<ModelCatalogPanel />);
    await waitFor(() => expect(screen.getByText('GPT-Test')).toBeTruthy());

    fireEvent.click(screen.getByText('停用'));
    await waitFor(() => {
      const patch = calls.find((c) => c.method === 'PATCH');
      expect(patch).toBeTruthy();
      expect(patch!.url).toContain('/registry/offerings/o-1');
      expect(patch!.body).toEqual({ enabled: false });
    });
  });

  it('403 → 平台 admin 专属回执', async () => {
    stubFetch(() => ({
      ok: false,
      status: 403,
      body: { ok: false, error: 'registry_forbidden: platform admins manage the model catalog' },
    }));
    render(<ModelCatalogPanel />);
    await waitFor(() =>
      expect(screen.getByText('模型目录为平台 admin 专属（fork 2a）。')).toBeTruthy(),
    );
  });
});
