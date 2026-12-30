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

function offeringsResponder(url: string, method: string): RouteResult {
  if (url.endsWith('/registry/offerings') && method === 'GET') {
    return { ok: true, status: 200, body: { ok: true, data: OFFERINGS_OK } };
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

  it('创建：POST /registry/offerings 携带 displayName/providerRef/modelId', async () => {
    stubFetch(offeringsResponder);
    render(<ModelCatalogPanel />);
    await waitFor(() => expect(screen.getByText('GPT-Test')).toBeTruthy());

    const inputs = document.querySelectorAll('input');
    fireEvent.change(inputs[0]!, { target: { value: 'Claude-X' } });
    fireEvent.change(inputs[1]!, { target: { value: 'anthropic-main' } });
    fireEvent.change(inputs[2]!, { target: { value: 'claude-x' } });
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
