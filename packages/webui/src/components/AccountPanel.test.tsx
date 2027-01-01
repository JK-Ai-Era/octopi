// @vitest-environment jsdom
/**
 * AccountPanel — 个人账户面回归锚（⑤）。
 *
 * 断言真实行为而非存在性：账户信息渲染、改密码 POST body 与回执、两次不一致
 * 预检拦截（不发请求）、退出登录撤销 + 本地凭据清除。每个用例须能被「删掉对应
 * UI 逻辑」打红（假测试教训 M1 评审 M5）。
 */
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { render, screen, cleanup, fireEvent, waitFor } from '@testing-library/react';
import { AccountPanel } from './AccountPanel';
import { setLang } from '../i18n/core';
import { setRegistryToken, getRegistryToken } from '../console-key';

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

/** 按 URL+method 分发 stub 响应；记录每次调用供断言 */
function stubFetch(responder: (url: string, method: string) => RouteResult): void {
  calls = [];
  vi.stubGlobal(
    'fetch',
    vi.fn(async (url: string, init?: { method?: string; headers?: Record<string, string>; body?: string }) => {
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
  setRegistryToken('tok-account');
});

afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
});

describe('AccountPanel — 账户信息渲染', () => {
  it('渲染账户名、角色与所属组织', async () => {
    stubFetch(defaultResponder);
    render(<AccountPanel />);
    await waitFor(() => expect(screen.getByText('admin')).toBeTruthy());
    expect(screen.getByText(/平台 admin/)).toBeTruthy();
    expect(screen.getByText(/acme/)).toBeTruthy();
    expect(screen.getByText(/admin（组织管理员）/)).toBeTruthy();
  });

  it('组织详情无权限时降级显示 tenantId（不阻断账户面）', async () => {
    stubFetch((url, method) => {
      if (url.endsWith('/registry/tenants/self') && method === 'GET') {
        return { ok: false, status: 403, body: { ok: false, error: 'registry_forbidden' } };
      }
      return defaultResponder(url, method);
    });
    render(<AccountPanel />);
    await waitFor(() => expect(screen.getByText('admin')).toBeTruthy());
    expect(screen.getByText(/t-1/)).toBeTruthy();
  });
});

describe('AccountPanel — 自改密码', () => {
  it('提交改密码：POST /registry/me/password 带三字段，成功回执含撤会话数', async () => {
    stubFetch((url, method) => {
      if (url.endsWith('/registry/me/password') && method === 'POST') {
        return { ok: true, status: 200, body: { ok: true, data: { tokensRevoked: 2 } } };
      }
      return defaultResponder(url, method);
    });
    render(<AccountPanel />);
    await waitFor(() => expect(screen.getByText('admin')).toBeTruthy());
    const inputs = document.querySelectorAll('input[type="password"]');
    fireEvent.change(inputs[0]!, { target: { value: 'old-pass-123' } });
    fireEvent.change(inputs[1]!, { target: { value: 'new-pass-456' } });
    fireEvent.change(inputs[2]!, { target: { value: 'new-pass-456' } });
    fireEvent.click(screen.getByRole('button', { name: '修改密码' }));
    await waitFor(() => {
      const call = calls.find((c) => c.url.endsWith('/registry/me/password'));
      expect(call).toBeTruthy();
      expect(call?.body).toEqual({ currentPassword: 'old-pass-123', newPassword: 'new-pass-456' });
    });
    await waitFor(() => expect(screen.getByText(/已退出 2 个其他登录会话/)).toBeTruthy());
  });

  it('两次输入不一致：预检拦截，不发请求', async () => {
    stubFetch(defaultResponder);
    render(<AccountPanel />);
    await waitFor(() => expect(screen.getByText('admin')).toBeTruthy());
    const inputs = document.querySelectorAll('input[type="password"]');
    fireEvent.change(inputs[0]!, { target: { value: 'old-pass-123' } });
    fireEvent.change(inputs[1]!, { target: { value: 'new-pass-456' } });
    fireEvent.change(inputs[2]!, { target: { value: 'different-789' } });
    fireEvent.click(screen.getByRole('button', { name: '修改密码' }));
    await waitFor(() => expect(screen.getByText(/两次输入的新密码不一致/)).toBeTruthy());
    expect(calls.some((c) => c.url.endsWith('/registry/me/password'))).toBe(false);
  });
});

describe('AccountPanel — 退出登录', () => {
  it('调 logout 撤销并清除本地凭据', async () => {
    stubFetch(defaultResponder);
    render(<AccountPanel />);
    await waitFor(() => expect(screen.getByText('admin')).toBeTruthy());
    fireEvent.click(screen.getByRole('button', { name: '退出登录' }));
    await waitFor(() => {
      expect(calls.some((c) => c.url.endsWith('/registry/logout') && c.method === 'POST')).toBe(true);
      expect(getRegistryToken() ?? '').toBe('');
    });
  });
});
