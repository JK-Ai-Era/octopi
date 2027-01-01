// @vitest-environment jsdom
/**
 * AccountMenu — 顶栏账户菜单回归锚（⑤ 延伸）。
 *
 * 断言真实行为：无身份零占位、用户名标识渲染、弹层开合与账户信息、改密按钮
 * 展开表单并 POST、退出登录撤销+清本地凭据。每个用例须能被「删掉对应 UI 逻辑」打红。
 */
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { render, screen, cleanup, fireEvent, waitFor } from '@testing-library/react';
import { AccountMenu } from './AccountMenu';
import { setLang } from '../i18n/core';
import { setRegistryToken, getRegistryToken } from '../console-key';

let calls: Array<{ url: string; method: string; body: unknown }> = [];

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

const ME = {
  userId: 'u-1',
  tenantId: 't-1',
  name: 'admin',
  isPlatformAdmin: true,
  role: 'admin',
  status: 'active',
  createdAt: 1,
};

function defaultResponder(url: string, method: string): RouteResult {
  if (url.endsWith('/registry/me') && method === 'GET') {
    return { ok: true, status: 200, body: { ok: true, data: { user: ME } } };
  }
  if (url.endsWith('/registry/tenants/self') && method === 'GET') {
    return {
      ok: true,
      status: 200,
      body: { ok: true, data: { tenant: { tenantId: 't-1', name: 'acme', createdAt: 1 }, members: [ME] } },
    };
  }
  return { ok: true, status: 200, body: { ok: true, data: {} } };
}

beforeEach(() => {
  setLang('zh');
  setRegistryToken('tok-menu');
});

afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
});

describe('AccountMenu — 顶栏标识与弹层', () => {
  it('无 registry 身份零占位（me 失败不渲染入口）', async () => {
    stubFetch(() => ({ ok: false, status: 401, body: { ok: false, error: 'registry_invalid_credentials' } }));
    const { container } = render(<AccountMenu />);
    await waitFor(() => expect(container.querySelector('.account-menu')).toBeNull());
  });

  it('渲染用户名标识；点击弹层显示账户信息', async () => {
    stubFetch(defaultResponder);
    render(<AccountMenu />);
    await waitFor(() => expect(screen.getByTitle('账户菜单')).toBeTruthy());
    expect(screen.getByTitle('账户菜单').textContent).toContain('admin');
    fireEvent.click(screen.getByTitle('账户菜单'));
    await waitFor(() => expect(screen.getByRole('dialog')).toBeTruthy());
    expect(screen.getByRole('dialog').textContent).toContain('acme');
    expect(screen.getByRole('dialog').textContent).toContain('admin（组织管理员）');
  });

  it('改密按钮展开表单；提交 POST /registry/me/password', async () => {
    stubFetch((url, method) => {
      if (url.endsWith('/registry/me/password') && method === 'POST') {
        return { ok: true, status: 200, body: { ok: true, data: { tokensRevoked: 1 } } };
      }
      return defaultResponder(url, method);
    });
    render(<AccountMenu />);
    await waitFor(() => expect(screen.getByTitle('账户菜单')).toBeTruthy());
    fireEvent.click(screen.getByTitle('账户菜单'));
    fireEvent.click(screen.getByRole('button', { name: '修改密码' }));
    const inputs = document.querySelectorAll('input[type="password"]');
    expect(inputs.length).toBe(3);
    fireEvent.change(inputs[0]!, { target: { value: 'old-pass-123' } });
    fireEvent.change(inputs[1]!, { target: { value: 'new-pass-456' } });
    fireEvent.change(inputs[2]!, { target: { value: 'new-pass-456' } });
    fireEvent.click(screen.getByRole('button', { name: '修改密码' }));
    await waitFor(() => {
      const call = calls.find((c) => c.url.endsWith('/registry/me/password'));
      expect(call?.body).toEqual({ currentPassword: 'old-pass-123', newPassword: 'new-pass-456' });
    });
  });

  it('退出登录：撤销并清除本地凭据', async () => {
    stubFetch(defaultResponder);
    render(<AccountMenu />);
    await waitFor(() => expect(screen.getByTitle('账户菜单')).toBeTruthy());
    fireEvent.click(screen.getByTitle('账户菜单'));
    fireEvent.click(screen.getByRole('button', { name: '退出登录' }));
    await waitFor(() => {
      expect(calls.some((c) => c.url.endsWith('/registry/logout') && c.method === 'POST')).toBe(true);
      expect(getRegistryToken() ?? '').toBe('');
    });
  });
});
