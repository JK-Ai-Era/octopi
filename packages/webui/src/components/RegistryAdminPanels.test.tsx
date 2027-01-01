// @vitest-environment jsdom
/**
 * RegistryAgentsPanel / ChannelBindingsPanel / RegistryMountsPanel — M2 管理面回归锚。
 *
 * 断言关键动作的真实请求（创建 body、删除 purge query、删除路径）与 403 权限回执；
 * 每个用例能被「删掉对应 UI 逻辑」打红（M1 评审 M5 假测试教训）。
 */
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { render, screen, cleanup, fireEvent, waitFor } from '@testing-library/react';
import { RegistryAgentsPanel } from './RegistryAgentsPanel';
import { ChannelBindingsPanel } from './ChannelBindingsPanel';
import { RegistryMountsPanel } from './RegistryMountsPanel';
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

const AGENTS_OK = [
  {
    agentId: 'a-1',
    tenantId: 't-1',
    ownerUserId: 'u-1',
    visibility: 'private',
    name: 'helper',
    definition: '{"model":"m"}',
    homeRef: null,
    createdAt: 1,
    updatedAt: 1,
  },
];

function agentsResponder(url: string, method: string): RouteResult {
  if (url.endsWith('/registry/agents') && method === 'GET') {
    return { ok: true, status: 200, body: { ok: true, data: AGENTS_OK } };
  }
  if (url.endsWith('/registry/tenants/self') && method === 'GET') {
    return {
      ok: true,
      status: 200,
      body: {
        ok: true,
        data: {
          tenant: { tenantId: 't-1', name: 'acme', createdAt: 1 },
          members: [
            { userId: 'u-1', tenantId: 't-1', name: 'alice', isPlatformAdmin: true, role: 'admin', status: 'active', createdAt: 1 },
            { userId: 'u-2', tenantId: 't-1', name: 'bob', isPlatformAdmin: false, role: 'member', status: 'active', createdAt: 2 },
          ],
        },
      },
    };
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

describe('RegistryAgentsPanel', () => {
  it('列表渲染 agent 行（名字/visibility）', async () => {
    stubFetch(agentsResponder);
    render(<RegistryAgentsPanel />);
    await waitFor(() => expect(screen.getByText('helper')).toBeTruthy());
    // 行内与编辑表单的 option 各有一份文案：取首处（行内 badge）
    expect(screen.getAllByText('private（仅 owner）')[0]).toBeTruthy();
  });

  it('创建：POST /registry/agents 携带 name/definition/visibility', async () => {
    stubFetch(agentsResponder);
    render(<RegistryAgentsPanel />);
    await waitFor(() => expect(screen.getByText('helper')).toBeTruthy());

    // 排除 purge 复选框后的第一个文本输入 = 新建名称
    const inputs = document.querySelectorAll('input:not([type="checkbox"])');
    fireEvent.change(inputs[0]!, { target: { value: 'second' } });
    const textarea = document.querySelector('textarea');
    // definition 内容用合法白名单键（name/description 为死键，2027-01-01 起服务端拒绝）
    fireEvent.change(textarea!, { target: { value: '{"model":"m"}' } });
    fireEvent.click(screen.getByText('创建'));

    await waitFor(() => {
      expect(calls.some((c) => c.method === 'POST' && c.url.endsWith('/registry/agents'))).toBe(true);
    });
    const post = calls.find((c) => c.method === 'POST' && c.url.endsWith('/registry/agents'))!;
    expect(post.body).toEqual({ name: 'second', definition: '{"model":"m"}', visibility: 'private' });
  });

  it('删除：勾选 purge 后 DELETE URL 带 ?purge=true', async () => {
    stubFetch(agentsResponder);
    vi.spyOn(window, 'confirm').mockReturnValue(true);
    render(<RegistryAgentsPanel />);
    await waitFor(() => expect(screen.getByText('helper')).toBeTruthy());

    fireEvent.click(screen.getByText('同时回收家当（purge）'));
    fireEvent.click(screen.getByText('删除'));

    await waitFor(() => {
      expect(calls.some((c) => c.method === 'DELETE' && c.url.includes('/registry/agents/a-1'))).toBe(true);
    });
    const del = calls.find((c) => c.method === 'DELETE' && c.url.includes('/registry/agents/a-1'))!;
    expect(del.url).toContain('?purge=true');
  });

  it('owner 转移：PATCH body 仅含 {ownerUserId}（m1 真覆盖：选第二成员）', async () => {
    stubFetch((url, method) => {
      if (url.endsWith('/registry/agents/a-1') && method === 'PATCH') {
        return { ok: true, status: 200, body: { ok: true, data: { ...AGENTS_OK[0], ownerUserId: 'u-2' } } };
      }
      return agentsResponder(url, method);
    });
    render(<RegistryAgentsPanel />);
    await waitFor(() => expect(screen.getByText('helper')).toBeTruthy());

    fireEvent.click(screen.getByText('编辑'));
    // 页面 combobox 顺序：编辑 visibility → 编辑 owner → 新建 visibility；owner 是 [1]
    const ownerSelect = (await screen.findAllByRole('combobox'))[1]!;
    fireEvent.change(ownerSelect, { target: { value: 'u-2' } });
    fireEvent.click(screen.getByText('保存'));

    await waitFor(() => {
      expect(calls.some((c) => c.method === 'PATCH' && c.url.endsWith('/registry/agents/a-1'))).toBe(true);
    });
    const patch = calls.find((c) => c.method === 'PATCH' && c.url.endsWith('/registry/agents/a-1'))!;
    // 只带变化字段——删掉 ownerUserId 判定逻辑本用例必红
    expect(patch.body).toEqual({ ownerUserId: 'u-2' });
    expect(patch.body).not.toHaveProperty('definition');
    expect(patch.body).not.toHaveProperty('name');
    expect(patch.body).not.toHaveProperty('visibility');
  });

  it('降级回执：create 返回 runtimeAttachError → notice 显示且列表刷新后仍在（F5/M1 锚）', async () => {
    stubFetch((url, method) => {
      if (url.endsWith('/registry/agents') && method === 'POST') {
        return {
          ok: true,
          status: 201,
          body: {
            ok: true,
            data: {
              ...AGENTS_OK[0],
              agentId: 'a-2',
              name: 'second',
              runtimeAttached: false,
              runtimeAttachError: 'definition missing persona',
            },
          },
        };
      }
      return agentsResponder(url, method);
    });
    render(<RegistryAgentsPanel />);
    await waitFor(() => expect(screen.getByText('helper')).toBeTruthy());

    const inputs = document.querySelectorAll('input:not([type="checkbox"])');
    fireEvent.change(inputs[0]!, { target: { value: 'second' } });
    fireEvent.click(screen.getByText('创建'));

    // notice 渲染 + run() 内 load() 全量刷新后仍在（删 captureNotice 此断言必红）
    await waitFor(() => expect(screen.getByText(/运行时挂载降级：definition missing persona/)).toBeTruthy());
  });

  it('降级回执：delete 返回 purgeError → 显示「家当回收降级」（F5/M1 锚）', async () => {
    stubFetch((url, method) => {
      if (url.endsWith('/registry/agents/a-1') && method === 'DELETE') {
        return {
          ok: true,
          status: 200,
          body: {
            ok: true,
            data: { deleted: true, purged: false, purgeError: 'runtime bridge has no purge capability; home kept' },
          },
        };
      }
      return agentsResponder(url, method);
    });
    vi.spyOn(window, 'confirm').mockReturnValue(true);
    render(<RegistryAgentsPanel />);
    await waitFor(() => expect(screen.getByText('helper')).toBeTruthy());

    fireEvent.click(screen.getByText('删除'));
    await waitFor(() =>
      expect(screen.getByText(/家当回收降级：runtime bridge has no purge capability/)).toBeTruthy(),
    );
    // 派生语义：purge 一次性意图已复位（下次删除默认保留家当）
    expect((screen.getByText('同时回收家当（purge）') as HTMLInputElement).closest('label')?.querySelector('input')?.checked).toBe(false);
  });

  it('删除：confirm=false 时不发 DELETE（门禁真实拦）', async () => {
    stubFetch(agentsResponder);
    vi.spyOn(window, 'confirm').mockReturnValue(false);
    render(<RegistryAgentsPanel />);
    await waitFor(() => expect(screen.getByText('helper')).toBeTruthy());

    fireEvent.click(screen.getByText('删除'));
    await new Promise((r) => setTimeout(r, 30));
    expect(calls.some((c) => c.method === 'DELETE')).toBe(false);
  });

  it('删除：purge 勾选时确认文案明示「永久回收」（M3 反语义回归锚）', async () => {
    stubFetch(agentsResponder);
    const confirmSpy = vi.spyOn(window, 'confirm').mockReturnValue(false);
    render(<RegistryAgentsPanel />);
    await waitFor(() => expect(screen.getByText('helper')).toBeTruthy());

    fireEvent.click(screen.getByText('同时回收家当（purge）'));
    fireEvent.click(screen.getByText('删除'));
    expect(confirmSpy).toHaveBeenCalledTimes(1);
    expect(confirmSpy.mock.calls[0]![0]).toContain('永久回收');
    // 未勾选时回到「家当保留」文案
    fireEvent.click(screen.getByText('同时回收家当（purge）'));
    fireEvent.click(screen.getByText('删除'));
    expect(confirmSpy.mock.calls[1]![0]).toContain('家当保留');
    expect(confirmSpy.mock.calls[1]![0]).not.toContain('永久回收');
  });
});

describe('ChannelBindingsPanel', () => {
  it('列表渲染绑定行（platform/identity → agent 名 + 策略）', async () => {
    stubFetch((url, method) => {
      if (url.endsWith('/registry/bindings') && method === 'GET') {
        return {
          ok: true,
          status: 200,
          body: {
            ok: true,
            data: [
              {
                bindingId: 'b-1',
                tenantId: 't-1',
                platform: 'weixin',
                identity: 'bot-a',
                agentId: 'a-1',
                ownerUserId: 'u-1',
                sessionPolicy: 'per-chat',
                createdAt: 1,
              },
            ],
          },
        };
      }
      return agentsResponder(url, method);
    });
    render(<ChannelBindingsPanel />);
    await waitFor(() => expect(screen.getByText(/weixin \/ bot-a/)).toBeTruthy());
    expect(screen.getByText('→ helper')).toBeTruthy();
    expect(screen.getAllByText('per-chat（每群/每对话）')[0]).toBeTruthy();
  });

  it('owner chip：具名 owner 解析成员名；null=无主（legacy）', async () => {
    stubFetch((url, method) => {
      if (url.endsWith('/registry/bindings') && method === 'GET') {
        return {
          ok: true,
          status: 200,
          body: {
            ok: true,
            data: [
              {
                bindingId: 'b-1',
                tenantId: 't-1',
                platform: 'weixin',
                identity: 'bot-a',
                agentId: 'a-1',
                ownerUserId: 'u-1',
                sessionPolicy: 'per-chat',
                createdAt: 1,
              },
              {
                bindingId: 'b-2',
                tenantId: 't-1',
                platform: 'weixin',
                identity: 'bot-legacy',
                agentId: 'a-1',
                ownerUserId: null,
                sessionPolicy: 'per-user',
                createdAt: 1,
              },
            ],
          },
        };
      }
      return agentsResponder(url, method);
    });
    render(<ChannelBindingsPanel />);
    await waitFor(() => expect(screen.getByText(/weixin \/ bot-a/)).toBeTruthy());
    // 具名 owner 解析成员名（u-1 = alice）
    expect(screen.getByText(/归属（bot 主人）: alice/)).toBeTruthy();
    // null = 无主 legacy
    expect(screen.getByText(/归属（bot 主人）: 无主（legacy）/)).toBeTruthy();
  });

  it('owner 仅实际变更时随 PATCH 携带（只改策略不带 owner——非 admin 不误撞闸）', async () => {
    stubFetch((url, method) => {
      if (url.endsWith('/registry/bindings') && method === 'GET') {
        return {
          ok: true,
          status: 200,
          body: {
            ok: true,
            data: [
              {
                bindingId: 'b-1',
                tenantId: 't-1',
                platform: 'weixin',
                identity: 'bot-a',
                agentId: 'a-1',
                ownerUserId: 'u-1',
                sessionPolicy: 'per-user',
                createdAt: 1,
              },
            ],
          },
        };
      }
      if (url.endsWith('/registry/bindings/b-1') && method === 'PATCH') {
        return { ok: true, status: 200, body: { ok: true, data: {} } };
      }
      return agentsResponder(url, method);
    });
    render(<ChannelBindingsPanel />);
    await waitFor(() => expect(screen.getByText(/weixin \/ bot-a/)).toBeTruthy());

    // 只改策略 → PATCH 不带 ownerUserId
    fireEvent.click(screen.getByText('编辑'));
    let selects = document.querySelectorAll('select');
    fireEvent.change(selects[1]!, { target: { value: 'per-message' } });
    fireEvent.click(screen.getByText('保存'));
    await waitFor(() => expect(calls.some((c) => c.method === 'PATCH')).toBe(true));
    const patch1 = calls.find((c) => c.method === 'PATCH')!;
    expect(patch1.body).not.toHaveProperty('ownerUserId');

    // 再改 owner → PATCH 带 ownerUserId（删掉「仅变更时携带」判定本用例必红）
    await waitFor(() => expect(screen.getAllByText('编辑').length).toBeGreaterThan(0));
    fireEvent.click(screen.getAllByText('编辑')[0]!);
    selects = document.querySelectorAll('select');
    fireEvent.change(selects[2]!, { target: { value: 'u-2' } });
    fireEvent.click(screen.getByText('保存'));
    await waitFor(() => expect(calls.filter((c) => c.method === 'PATCH').length).toBe(2));
    const patch2 = calls.filter((c) => c.method === 'PATCH')[1]!;
    // 只钉「owner 变更时携带」这一行为；policy 经重载回显为服务端值，不耦合
    expect(patch2.body).toMatchObject({ ownerUserId: 'u-2' });
  });

  it('编辑下拉含当前绑定目标兜底（m2 锚：绑到不可见 agent 时显示原值不错行）', async () => {
    stubFetch((url, method) => {
      if (url.endsWith('/registry/bindings') && method === 'GET') {
        return {
          ok: true,
          status: 200,
          body: {
            ok: true,
            data: [
              {
                bindingId: 'b-1',
                tenantId: 't-1',
                platform: 'weixin',
                identity: 'bot-a',
                agentId: 'a-hidden',
                ownerUserId: 'u-1',
                sessionPolicy: 'per-user',
                createdAt: 1,
              },
            ],
          },
        };
      }
      return agentsResponder(url, method);
    });
    render(<ChannelBindingsPanel />);
    await waitFor(() => expect(screen.getByText(/weixin \/ bot-a/)).toBeTruthy());
    // 不可见 agent 的名字解析走 id 兜底
    expect(screen.getByText('→ a-hidden')).toBeTruthy();

    fireEvent.click(screen.getByText('编辑'));
    // 编辑下拉必须含当前值 a-hidden（否则受控 select 显示第一项 = 错 agent）
    const agentSelect = (await screen.findAllByRole('combobox'))[0] as HTMLSelectElement;
    const optionValues = Array.from(agentSelect.querySelectorAll('option')).map((o) => o.value);
    expect(optionValues).toContain('a-hidden');
    expect(agentSelect.value).toBe('a-hidden');
  });

  it('创建：POST /registry/bindings 携带 platform/identity/agentId/sessionPolicy', async () => {
    stubFetch((url, method) => {
      if (url.endsWith('/registry/bindings') && method === 'GET') {
        return { ok: true, status: 200, body: { ok: true, data: [] } };
      }
      return agentsResponder(url, method);
    });
    render(<ChannelBindingsPanel />);
    await waitFor(() => expect(screen.getByText('暂无渠道绑定')).toBeTruthy());

    const inputs = document.querySelectorAll('input');
    fireEvent.change(inputs[0]!, { target: { value: 'telegram' } });
    fireEvent.change(inputs[1]!, { target: { value: 'bot-tg' } });
    const agentSelect = document.querySelectorAll('select')[0]!;
    fireEvent.change(agentSelect, { target: { value: 'a-1' } });
    fireEvent.click(screen.getByText('创建'));

    await waitFor(() => {
      expect(calls.some((c) => c.method === 'POST' && c.url.endsWith('/registry/bindings'))).toBe(true);
    });
    const post = calls.find((c) => c.method === 'POST' && c.url.endsWith('/registry/bindings'))!;
    expect(post.body).toEqual({
      platform: 'telegram',
      identity: 'bot-tg',
      agentId: 'a-1',
      sessionPolicy: 'per-user',
    });
  });
});

describe('RegistryMountsPanel', () => {
  const MOUNTS_RESPONDER = (url: string, method: string): RouteResult => {
    if (url.includes('/registry/knowledge-sources') && method === 'GET') {
      return {
        ok: true,
        status: 200,
        body: {
          ok: true,
          data: [{ sourceId: 'ks-1', scope: 'tenant', tenantId: 't-1', name: 'docs', createdAt: 1 }],
        },
      };
    }
    if (url.endsWith('/registry/mounts') && method === 'GET') {
      return { ok: true, status: 200, body: { ok: true, data: [] } };
    }
    return { ok: true, status: 200, body: { ok: true, data: {} } };
  };

  it('渲染知识源行（名称/所有权）', async () => {
    stubFetch(MOUNTS_RESPONDER);
    render(<RegistryMountsPanel />);
    await waitFor(() => expect(screen.getAllByText('docs').length).toBeGreaterThan(0));
    expect(screen.getAllByText('tenant（本租户）')[0]).toBeTruthy();
  });

  it('建挂载：session 消费方要求并携带 agentId', async () => {
    stubFetch(MOUNTS_RESPONDER);
    render(<RegistryMountsPanel />);
    await waitFor(() => expect(screen.getAllByText('docs').length).toBeGreaterThan(0));

    // select 顺序（DOM）：kind（源表单）→ 消费方类型 → 知识源。切 session → 出现「所属 Agent」输入
    const selects = document.querySelectorAll('select');
    fireEvent.change(selects[1]!, { target: { value: 'session' } });
    fireEvent.change(await screen.findByLabelText('消费方 ID（agentId / sessionId）'), {
      target: { value: 'sess-9' },
    });
    fireEvent.change(await screen.findByLabelText('所属 Agent（session 挂载必填）'), {
      target: { value: 'a-1' },
    });
    const sourceSelect = document.querySelectorAll('select')[2]!;
    fireEvent.change(sourceSelect, { target: { value: 'ks-1' } });
    fireEvent.click(screen.getByText('挂载'));

    await waitFor(() => {
      expect(calls.some((c) => c.method === 'POST' && c.url.endsWith('/registry/mounts'))).toBe(true);
    });
    const post = calls.find((c) => c.method === 'POST' && c.url.endsWith('/registry/mounts'))!;
    expect(post.body).toEqual({ consumerType: 'session', consumerId: 'sess-9', sourceId: 'ks-1', agentId: 'a-1' });
  });

  it('登记知识源：POST /registry/knowledge-sources 携带 name/location/kind', async () => {
    stubFetch(MOUNTS_RESPONDER);
    render(<RegistryMountsPanel />);
    await waitFor(() => expect(screen.getAllByText('docs').length).toBeGreaterThan(0));

    fireEvent.change(screen.getByLabelText('名称'), { target: { value: 'handbook' } });
    fireEvent.change(screen.getByLabelText('位置（目录路径 / URL）'), {
      target: { value: '/data/handbook' },
    });
    fireEvent.click(screen.getByText('登记'));

    await waitFor(() => {
      expect(calls.some((c) => c.method === 'POST' && c.url.endsWith('/registry/knowledge-sources'))).toBe(true);
    });
    const post = calls.find((c) => c.method === 'POST' && c.url.endsWith('/registry/knowledge-sources'))!;
    expect(post.body).toEqual({ name: 'handbook', location: '/data/handbook', kind: 'directory' });
  });
});
