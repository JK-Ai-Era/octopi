// @vitest-environment jsdom
/**
 * EntitlementsPanel — E2 权益面板回归锚。
 *
 * 断言关键动作的真实请求（勾选 PUT body、撤销 DELETE URL）与 403 权限回执；
 * 每个用例能被「删掉对应 UI 逻辑」打红（E1 ModelCatalogPanel 同纪律）。
 */
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { render, screen, cleanup, fireEvent, waitFor } from '@testing-library/react';
import { EntitlementsPanel } from './EntitlementsPanel';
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

const VIEW_OK = {
  entitlements: [{ tenantId: 't-1', offeringId: 'o-1', enabled: true, quotaPolicyId: null, createdAt: 1, updatedAt: 1 }],
  catalog: [
    {
      offeringId: 'o-1',
      displayName: 'GPT-Test',
      contextWindow: 200000,
      reasoning: true,
      enabled: true,
    },
  ],
};

function viewResponder(url: string, method: string): RouteResult {
  if (url.includes('/registry/tenants/self') && method === 'GET') {
    return { ok: true, status: 200, body: { ok: true, data: { tenant: { tenantId: 't-1', name: 'Acme', createdAt: 1 }, members: [] } } };
  }
  if (url.includes('/registry/entitlements/tenant/t-1') && method === 'GET') {
    return { ok: true, status: 200, body: { ok: true, data: VIEW_OK } };
  }
  return { ok: true, status: 200, body: { ok: true, data: {} } };
}

beforeEach(() => {
  setLang('zh');
  setRegistryToken('tok-test');
});

afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
});

describe('EntitlementsPanel（E2 租户集勾选）', () => {
  it('渲染目录与勾选态', async () => {
    stubFetch(viewResponder);
    render(<EntitlementsPanel />);
    await waitFor(() => expect(screen.getByText('GPT-Test')).toBeTruthy());
    const box = screen.getByRole('checkbox') as HTMLInputElement;
    expect(box.checked).toBe(true);
  });

  it('取消勾选发 DELETE（撤销语义）', async () => {
    stubFetch(viewResponder);
    render(<EntitlementsPanel />);
    await waitFor(() => expect(screen.getByText('GPT-Test')).toBeTruthy());
    fireEvent.click(screen.getByRole('checkbox'));
    await waitFor(() => {
      const del = calls.find((c) => c.method === 'DELETE');
      expect(del?.url).toContain('/registry/entitlements/tenant/t-1/o-1');
    });
  });

  it('勾选未勾项发 PUT body {offeringId, enabled: true}', async () => {
    stubFetch((url, method) => {
      if (url.includes('/registry/tenants/self')) {
        return { ok: true, status: 200, body: { ok: true, data: { tenant: { tenantId: 't-1', name: 'Acme', createdAt: 1 }, members: [] } } };
      }
      if (url.includes('/registry/entitlements/tenant/t-1') && method === 'GET') {
        return {
          ok: true,
          status: 200,
          body: {
            ok: true,
            data: { entitlements: [], catalog: VIEW_OK.catalog },
          },
        };
      }
      return { ok: true, status: 200, body: { ok: true, data: {} } };
    });
    render(<EntitlementsPanel />);
    await waitFor(() => expect(screen.getByText('GPT-Test')).toBeTruthy());
    fireEvent.click(screen.getByRole('checkbox'));
    await waitFor(() => {
      const put = calls.find((c) => c.method === 'PUT');
      expect(put?.url).toContain('/registry/entitlements/tenant/t-1');
      expect(put?.body).toEqual({ offeringId: 'o-1', enabled: true });
    });
  });

  it('403 显示权限文案', async () => {
    stubFetch((url) => {
      if (url.includes('/registry/tenants/self')) {
        return { ok: false, status: 403, body: { ok: false, error: 'registry_forbidden' } };
      }
      return { ok: true, status: 200, body: { ok: true, data: {} } };
    });
    render(<EntitlementsPanel />);
    await waitFor(() =>
      expect(screen.getByText('需要租户 admin 权限才能管理权益。')).toBeTruthy(),
    );
  });
});
