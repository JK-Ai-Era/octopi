// @vitest-environment jsdom
/**
 * TenantMembersPanel — 租户成员管理面回归锚（M2）。
 *
 * 断言真实行为而非存在性：加载渲染成员行、加人 POST body、角色切换 PATCH、
 * 重置密码回执、403 → 权限提示文案（而非裸错误）。假测试教训（M1 评审 M5）：
 * 每个用例必须能被「删掉对应 UI 逻辑」打红。
 */
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { render, screen, cleanup, fireEvent, waitFor } from '@testing-library/react';
import { TenantMembersPanel } from './TenantMembersPanel';
import { setLang } from '../i18n/core';
import { setRegistryToken } from '../console-key';

interface RecordedCall {
  url: string;
  method: string;
  headers: Record<string, string>;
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
      calls.push({
        url: String(url),
        method,
        headers: init?.headers ?? {},
        body: init?.body ? JSON.parse(init.body) : undefined,
      });
      const r = responder(String(url), method);
      return {
        ok: r.ok,
        status: r.status,
        json: async () => r.body,
        // parseJsonResponse 错误分支走 text() 解析 {error}
        text: async () => JSON.stringify(r.body),
      } as unknown as Response;
    }),
  );
}

const SELF_OK = {
  tenant: { tenantId: 't-1', name: 'acme', createdAt: 1 },
  members: [
    { userId: 'u-admin', tenantId: 't-1', name: 'alice', isPlatformAdmin: true, role: 'admin', status: 'active', createdAt: 1 },
    { userId: 'u-mem', tenantId: 't-1', name: 'bob', isPlatformAdmin: false, role: 'member', status: 'active', createdAt: 2 },
  ],
};

function defaultResponder(url: string, method: string): RouteResult {
  if (url.endsWith('/registry/tenants/self') && method === 'GET') {
    return { ok: true, status: 200, body: { ok: true, data: SELF_OK } };
  }
  if (url.endsWith('/registry/me') && method === 'GET') {
    return { ok: true, status: 200, body: { ok: true, data: { user: SELF_OK.members[0] } } };
  }
  return { ok: true, status: 200, body: { ok: true, data: {} } };
}

beforeEach(() => {
  setLang('zh');
  localStorage.clear();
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

describe('TenantMembersPanel — 列表渲染', () => {
  it('渲染成员行：名字/角色/平台 admin 徽标/「我」标记', async () => {
    stubFetch(defaultResponder);
    render(<TenantMembersPanel />);
    await waitFor(() => expect(screen.getByText('bob')).toBeTruthy());
    expect(screen.getByText('alice')).toBeTruthy();
    // 「我」= alice（registryMe 返回 u-admin）
    expect(screen.getByText('(我)')).toBeTruthy();
    // 平台 admin 徽标
    expect(screen.getByText('平台 admin')).toBeTruthy();
    // 租户名
    expect(screen.getByText('acme')).toBeTruthy();
  });

  it('平台 admin 行的「降为 member」禁用（m5：服务端不变式恒拒的操作不提供）', async () => {
    stubFetch(defaultResponder);
    render(<TenantMembersPanel />);
    await waitFor(() => expect(screen.getByText('bob')).toBeTruthy());
    // alice = 平台 admin + role admin：其降级按钮 disabled 且带锁定提示
    const demoteBtn = screen.getByText('降为 member');
    expect((demoteBtn as HTMLButtonElement).disabled).toBe(true);
    expect(demoteBtn.closest('button')?.title).toBe('平台 admin 的角色由平台管理，不可在租户内降级。');
    // bob = 普通 member：升级按钮正常可用
    expect((screen.getByText('任命为 admin') as HTMLButtonElement).disabled).toBe(false);
  });
});

describe('TenantMembersPanel — 管理动作', () => {
  it('加人：POST /registry/tenants/self/users 携带 name/password/role', async () => {
    stubFetch(defaultResponder);
    render(<TenantMembersPanel />);
    await waitFor(() => expect(screen.getByText('bob')).toBeTruthy());

    const inputs = document.querySelectorAll('input');
    // 表单顺序：用户名 / 初始密码
    fireEvent.change(inputs[0]!, { target: { value: 'carol' } });
    fireEvent.change(inputs[1]!, { target: { value: 'pw-secure-1' } });
    fireEvent.click(screen.getByText('加入'));

    await waitFor(() => {
      const post = calls.find((c) => c.method === 'POST' && c.url.endsWith('/registry/tenants/self/users'));
      expect(post).toBeTruthy();
    });
    const post = calls.find((c) => c.method === 'POST' && c.url.endsWith('/registry/tenants/self/users'))!;
    expect(post.body).toEqual({ name: 'carol', password: 'pw-secure-1', role: 'member' });
    // 双层凭据各走各的头（m4：删掉 client 的 registryToken 传参此断言必红）
    expect(post.headers.Authorization).toBe('Bearer injected-key');
    expect(post.headers['X-Registry-Token']).toBe('rt-1');
  });

  it('角色切换：PATCH /registry/tenants/self/users/:id 传 {role: admin}（member → admin）', async () => {
    stubFetch(defaultResponder);
    render(<TenantMembersPanel />);
    await waitFor(() => expect(screen.getByText('bob')).toBeTruthy());

    // bob 行的「任命为 admin」
    fireEvent.click(screen.getByText('任命为 admin'));
    await waitFor(() => {
      const patch = calls.find(
        (c) => c.method === 'PATCH' && c.url.endsWith('/registry/tenants/self/users/u-mem'),
      );
      expect(patch).toBeTruthy();
    });
    const patch = calls.find((c) => c.method === 'PATCH' && c.url.endsWith('/registry/tenants/self/users/u-mem'))!;
    expect(patch.body).toEqual({ role: 'admin' });
  });

  it('停用：PATCH .../users/:id 传 {status: disabled}（confirm 后发出）', async () => {
    stubFetch(defaultResponder);
    vi.spyOn(window, 'confirm').mockReturnValue(true);
    render(<TenantMembersPanel />);
    await waitFor(() => expect(screen.getByText('bob')).toBeTruthy());

    // bob 行（status=active）的「停用」——alice 也是 active 也有「停用」，取第 2 个（u-mem）
    fireEvent.click(screen.getAllByText('停用')[1]!);
    await waitFor(() => {
      const patch = calls.find(
        (c) => c.method === 'PATCH' && c.url.endsWith('/registry/tenants/self/users/u-mem'),
      );
      expect(patch).toBeTruthy();
    });
    const patch = calls.find((c) => c.method === 'PATCH' && c.url.endsWith('/registry/tenants/self/users/u-mem'))!;
    expect(patch.body).toEqual({ status: 'disabled' });
  });

  it('重置密码：POST .../password 传 {password}（回执后收起输入）', async () => {
    stubFetch(defaultResponder);
    render(<TenantMembersPanel />);
    await waitFor(() => expect(screen.getByText('bob')).toBeTruthy());

    fireEvent.click(screen.getAllByText('重置密码')[0]!);
    const pwInput = await screen.findByPlaceholderText('重置密码');
    fireEvent.change(pwInput, { target: { value: 'new-pass-9999' } });
    fireEvent.click(screen.getByText('重置'));

    await waitFor(() => {
      const post = calls.find(
        (c) => c.method === 'POST' && c.url.endsWith('/registry/tenants/self/users/u-admin/password'),
      );
      expect(post).toBeTruthy();
    });
    const post = calls.find(
      (c) => c.method === 'POST' && c.url.endsWith('/registry/tenants/self/users/u-admin/password'),
    )!;
    expect(post.body).toEqual({ password: 'new-pass-9999' });
  });

  it('移除：DELETE /registry/tenants/self/users/:id（confirm 后发出）', async () => {
    stubFetch(defaultResponder);
    vi.spyOn(window, 'confirm').mockReturnValue(true);
    render(<TenantMembersPanel />);
    await waitFor(() => expect(screen.getByText('bob')).toBeTruthy());

    fireEvent.click(screen.getAllByText('移除')[0]!);
    await waitFor(() => {
      const del = calls.find((c) => c.method === 'DELETE' && c.url.endsWith('/registry/tenants/self/users/u-admin'));
      expect(del).toBeTruthy();
    });
  });

  it('移除：confirm 取消时不发 DELETE（门禁真实拦）', async () => {
    stubFetch(defaultResponder);
    vi.spyOn(window, 'confirm').mockReturnValue(false);
    render(<TenantMembersPanel />);
    await waitFor(() => expect(screen.getByText('bob')).toBeTruthy());

    fireEvent.click(screen.getAllByText('移除')[0]!);
    await new Promise((r) => setTimeout(r, 30));
    expect(calls.some((c) => c.method === 'DELETE')).toBe(false);
  });

  it('动作级 403 → 权限提示文案（run() 分支，非裸错误）', async () => {
    stubFetch((url, method) => {
      if (method === 'PATCH' && /\/registry\/tenants\/self\/users\/u-mem$/.test(url)) {
        return { ok: false, status: 403, body: { ok: false, error: 'registry_forbidden: tenant admin role required' } };
      }
      return defaultResponder(url, method);
    });
    render(<TenantMembersPanel />);
    await waitFor(() => expect(screen.getByText('bob')).toBeTruthy());

    fireEvent.click(screen.getByText('任命为 admin'));
    await waitFor(() => expect(screen.getByText('需要租户 admin 权限才能管理成员。')).toBeTruthy());
  });
});

describe('TenantMembersPanel — 错误态', () => {
  it('无租户身份：渲染引导空态且零请求（F1 结构守卫，fetch 一次都不许发）', async () => {
    setRegistryToken('');
    stubFetch(defaultResponder);
    render(<TenantMembersPanel />);
    await waitFor(() => expect(screen.getByText('需要租户身份')).toBeTruthy());
    expect(screen.getByText(/本页管理操作需要租户身份登录后使用/)).toBeTruthy();
    // 内层面板不挂载 = load 不执行 = 零 fetch（删掉 RegistryIdentityGate 此断言必红）
    expect(calls).toHaveLength(0);
  });

  it('403 registry_forbidden → 权限提示文案（非裸错误）', async () => {
    stubFetch((url, method) => {
      if (url.endsWith('/registry/tenants/self') && method === 'GET') {
        return { ok: false, status: 403, body: { ok: false, error: 'registry_forbidden: tenant admin role required' } };
      }
      return defaultResponder(url, method);
    });
    render(<TenantMembersPanel />);
    await waitFor(() => expect(screen.getByText('需要租户 admin 权限才能管理成员。')).toBeTruthy());
  });

  it('加载失败显示含原因的错误行', async () => {
    stubFetch((url, method) => {
      if (url.endsWith('/registry/tenants/self') && method === 'GET') {
        return { ok: false, status: 500, body: { ok: false, error: 'registry_tenant_not_found: t-1' } };
      }
      return defaultResponder(url, method);
    });
    render(<TenantMembersPanel />);
    await waitFor(() => expect(screen.getByText(/加载成员失败/)).toBeTruthy());
    expect(screen.getByText(/registry_tenant_not_found/)).toBeTruthy();
  });
});

describe('TenantMembersPanel — E2 per-user 权益收窄（m4：删展开区/置灰即红）', () => {
  const ENT_VIEW = {
    entitlements: [],
    tenantEntitlements: [
      { tenantId: 't-1', offeringId: 'o-1', enabled: true, quotaPolicyId: null, createdAt: 1, updatedAt: 1 },
    ],
    catalog: [
      { offeringId: 'o-1', displayName: 'GPT-Test', contextWindow: 200000, reasoning: null, enabled: true },
      { offeringId: 'o-2', displayName: 'Other-M', contextWindow: null, reasoning: null, enabled: true },
    ],
  };

  function entResponder(url: string, method: string): RouteResult {
    if (url.includes('/registry/tenants/self')) {
      return { ok: true, status: 200, body: { ok: true, data: SELF_OK } };
    }
    if (url.includes('/registry/me')) {
      return {
        ok: true,
        status: 200,
        body: { ok: true, data: SELF_OK.members[0] },
      };
    }
    if (url.includes('/registry/entitlements/user/u-mem') && method === 'GET') {
      return { ok: true, status: 200, body: { ok: true, data: ENT_VIEW } };
    }
    return { ok: true, status: 200, body: { ok: true, data: {} } };
  }

  it('展开「权益收窄」拉 per-user 读面并渲染目录行', async () => {
    stubFetch(entResponder);
    render(<TenantMembersPanel />);
    await waitFor(() => expect(screen.getByText('bob')).toBeTruthy());
    // 每个成员行都有「权益收窄」按钮；bob = members[1]
    fireEvent.click(screen.getAllByText('权益收窄')[1]);
    await waitFor(() => {
      expect(calls.some((c) => c.url.includes('/registry/entitlements/user/u-mem') && c.method === 'GET')).toBe(true);
    });
    await waitFor(() => expect(screen.getByText('GPT-Test')).toBeTruthy());
  });

  it('切「禁用」发 PUT body {offeringId, enabled:false}', async () => {
    stubFetch(entResponder);
    render(<TenantMembersPanel />);
    await waitFor(() => expect(screen.getByText('bob')).toBeTruthy());
    fireEvent.click(screen.getAllByText('权益收窄')[1]);
    await waitFor(() => expect(screen.getByText('GPT-Test')).toBeTruthy());
    const select = screen.getByLabelText('GPT-Test 权益模式');
    fireEvent.change(select, { target: { value: 'deny' } });
    await waitFor(() => {
      const put = calls.find((c) => c.method === 'PUT' && c.url.includes('/registry/entitlements/user/u-mem'));
      expect(put?.body).toEqual({ offeringId: 'o-1', enabled: false });
    });
  });

  it('租户集未勾的 offering：allow 选项置灰（fail-closed 可视）', async () => {
    stubFetch(entResponder);
    render(<TenantMembersPanel />);
    await waitFor(() => expect(screen.getByText('bob')).toBeTruthy());
    fireEvent.click(screen.getAllByText('权益收窄')[1]);
    await waitFor(() => expect(screen.getByText('Other-M')).toBeTruthy());
    const select = screen.getByLabelText('Other-M 权益模式') as HTMLSelectElement;
    const allowOption = Array.from(select.options).find((o) => o.value === 'allow');
    expect(allowOption?.disabled).toBe(true);
  });
});
