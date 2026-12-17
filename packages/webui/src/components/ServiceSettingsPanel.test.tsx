// @vitest-environment jsdom
/**
 * ServiceSettingsPanel —「保存并测试连接」回归锚。
 *
 * 语义背景：网关有两个 /health——
 * - GET /health：HTTP adapter 公开存活探针，形状 `{status:'ok',adapter:'http',…}`（无 ok/data）；
 * - GET /api/v1/health：Web API 认证面，形状 `{ok:true,data:{agents:[…]}}`（过 Bearer 闸）。
 * 连接测试必须打认证面；此前打 /health 导致永远「连接被拒（HTTP 200）」。
 */
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { render, screen, cleanup, fireEvent, waitFor } from '@testing-library/react';
import { ServiceSettingsPanel } from './ServiceSettingsPanel';
import { setLang } from '../i18n/core';
import { setConsoleKey } from '../console-key';

interface RecordedCall {
  url: string;
  headers: Record<string, string>;
}

let calls: RecordedCall[] = [];

function stubFetch(responder: (url: string) => { ok: boolean; status: number; body: unknown }): void {
  calls = [];
  vi.stubGlobal(
    'fetch',
    vi.fn(async (url: string, init?: { headers?: Record<string, string> }) => {
      calls.push({ url: String(url), headers: init?.headers ?? {} });
      const r = responder(String(url));
      return {
        ok: r.ok,
        status: r.status,
        json: async () => r.body,
      } as unknown as Response;
    }),
  );
}

beforeEach(() => {
  setLang('zh');
  localStorage.clear();
  setConsoleKey('');
  window.__OCTOPI_GATEWAY__ = { baseUrl: 'http://gw.test:18180', apiKey: 'injected-key' };
});

afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
  window.__OCTOPI_GATEWAY__ = null;
});

describe('ServiceSettingsPanel — 连接测试', () => {
  it('打认证面 /api/v1/health（带 Bearer），200 且 ok:true 显示已连接与 agents 数', async () => {
    stubFetch(() => ({
      ok: true,
      status: 200,
      body: { ok: true, data: { status: 'ok', agents: [{ id: 'a1' }, { id: 'a2' }] } },
    }));
    render(<ServiceSettingsPanel />);
    fireEvent.click(screen.getByText('保存并测试连接'));
    await waitFor(() =>
      expect(screen.getByText('已连接 http://gw.test:18180（agents: 2）')).toBeTruthy(),
    );
    expect(calls).toHaveLength(1);
    expect(calls[0]!.url).toBe('http://gw.test:18180/api/v1/health');
    expect(calls[0]!.headers.Authorization).toBe('Bearer injected-key');
  });

  it('401 时如实报「连接被拒（HTTP 401）」', async () => {
    stubFetch(() => ({ ok: false, status: 401, body: { error: 'Unauthorized: invalid or missing API key' } }));
    render(<ServiceSettingsPanel />);
    fireEvent.click(screen.getByText('保存并测试连接'));
    await waitFor(() =>
      expect(screen.getByText('连接被拒（HTTP 401）——请检查 API Key。')).toBeTruthy(),
    );
  });

  it('网络失败报「连不上」', async () => {
    vi.stubGlobal(
      'fetch',
      vi.fn(async () => {
        throw new Error('Failed to fetch');
      }),
    );
    render(<ServiceSettingsPanel />);
    fireEvent.click(screen.getByText('保存并测试连接'));
    await waitFor(() => expect(screen.getByText('连不上：Failed to fetch')).toBeTruthy());
  });
});
