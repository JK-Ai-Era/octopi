// @vitest-environment jsdom
/**
 * ModelSettingsPanel — input 输入模态编辑回归锚。
 *
 * 判据唯一走 core `modelAcceptsInput`（未声明 = 纯文本）；至少保留一项。
 * 1. 不动 input 保存：原样透传（text/image 保留；未声明行不写键；空数组 [] 原样保留）。
 * 2. 勾选编辑落盘：取消图像后保存，input 仅剩 text；不动其他行。
 * 3. 取消最后一个勾选不生效（至少一项不变量）。
 * 4. 未声明行：勾选图像落盘 ['text','image']；点「文本」不产生声明（防静默声明）。
 */
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest';
import { render, screen, cleanup, fireEvent, waitFor, within } from '@testing-library/react';
import { ModelSettingsPanel } from './ModelSettingsPanel';
import { setLang } from '../i18n/core';

interface PutRecord {
  name: string;
  body: { provider: Record<string, unknown>; hash: string };
}
let puts: PutRecord[] = [];

interface RerankPutRecord {
  body: { rerank: Record<string, unknown>; hash: string };
}
let rerankPuts: RerankPutRecord[] = [];

/** 桩掉 fetch：GET /config/models 视图来自 fixture，PUT 记录请求体 */
function stubFetch(): void {
  puts = [];
  rerankPuts = [];
  vi.stubGlobal(
    'fetch',
    vi.fn(async (url: string, init?: { method?: string; body?: string }) => {
      const u = String(url);
      const pathname = new URL(u).pathname;
      const method = (init?.method ?? 'GET').toUpperCase();
      const respond = (data: unknown): unknown =>
        ({ ok: true, json: async () => ({ ok: true, data }) }) as unknown as Response;
      if (method === 'PUT' && /\/config\/models\/providers\/[^/]+$/.test(pathname)) {
        const name = decodeURIComponent(pathname.split('/').pop()!);
        const body = init?.body
          ? (JSON.parse(init.body) as { provider: Record<string, unknown>; hash: string })
          : { provider: {}, hash: '' };
        puts.push({ name, body });
        return respond({
          hash: 'h2',
          applied: 'next-run',
          affectedAgents: [],
          backupPath: '/backup',
        });
      }
      if (method === 'PUT' && pathname.endsWith('/config/models/rerank')) {
        const body = init?.body
          ? (JSON.parse(init.body) as { rerank: Record<string, unknown>; hash: string })
          : { rerank: {}, hash: '' };
        rerankPuts.push({ body });
        return respond({
          hash: 'h2',
          applied: 'restart-required',
          affectedAgents: [],
          backupPath: '/backup',
        });
      }
      if (pathname.endsWith('/config/models')) {
        return respond({
          providers: [
            {
              name: 'openai',
              baseUrl: 'https://api.openai.com/v1',
              api: 'openai-completions',
              apiKey: { configured: true, ref: 'ENV:OPENAI_API_KEY' },
              models: [
                {
                  id: 'gpt-4o',
                  name: 'GPT-4o',
                  input: ['text', 'image'],
                  contextWindow: 128000,
                },
                { id: 'o1-mini', name: 'o1-mini' },
                { id: 'empty-mode', name: 'Empty Mode', input: [] },
              ],
            },
            {
              name: 'deepseek-main',
              baseUrl: 'https://api.deepseek.com',
              plugin: 'deepseek',
              apiKey: { configured: true, ref: 'ENV:DEEPSEEK_API_KEY' },
              models: [{ id: 'deepseek-chat', name: 'DeepSeek Chat' }],
              pluginState: { ref: 'deepseek', pluginId: 'deepseek', state: 'disabled', reason: 'blocklisted' },
            },
          ],
          level: {},
          embedding: null,
          hash: 'h1',
        });
      }
      if (pathname.endsWith('/config/presets/models')) return respond([]);
      return {
        ok: false,
        json: async () => ({ ok: false, error: `unstubbed ${method} ${u}` }),
      } as unknown as Response;
    }),
  );
}

/** 选中 openai provider，等模型行载入（embedding 协议 option 也叫 openai，须按 selector 收窄） */
async function openProvider(): Promise<void> {
  const entry = (): HTMLElement => screen.getByText('openai', { selector: 'span.mono' });
  await waitFor(() => expect(entry()).toBeTruthy());
  fireEvent.click(entry());
  await waitFor(() => expect(screen.getByDisplayValue('gpt-4o')).toBeTruthy());
}

/** 取某模型行的容器（按 id 输入框的当前值定位；展示名可能与 id 相同） */
function rowFor(modelId: string): HTMLElement {
  const idInput = screen
    .getAllByPlaceholderText('model id')
    .find((inp) => (inp as HTMLInputElement).value === modelId);
  const el = idInput?.closest('.set-model-item');
  if (!el) throw new Error(`row not found: ${modelId}`);
  return el as HTMLElement;
}

function saveButton(): HTMLElement {
  return screen.getByText('保存并生效');
}

beforeEach(() => {
  setLang('zh');
  stubFetch();
});

afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
});

describe('ModelSettingsPanel input 输入模态编辑', () => {
  it('不动 input 保存：原样透传（text/image 保留，未声明行不写键，空数组保留）', async () => {
    render(<ModelSettingsPanel />);
    await openProvider();
    fireEvent.click(saveButton());
    await waitFor(() => expect(puts.length).toBe(1));
    const models = puts[0].body.provider.models as Array<Record<string, unknown>>;
    expect(models[0].input).toEqual(['text', 'image']);
    expect(models[1]).not.toHaveProperty('input');
    expect(models[2].input).toEqual([]);
  });

  it('取消图像勾选后保存：input 仅剩 text，且不动其他行', async () => {
    render(<ModelSettingsPanel />);
    await openProvider();
    const imageBox = within(rowFor('gpt-4o')).getByLabelText('图像');
    fireEvent.click(imageBox);
    expect((imageBox as HTMLInputElement).checked).toBe(false);
    fireEvent.click(saveButton());
    await waitFor(() => expect(puts.length).toBe(1));
    const models = puts[0].body.provider.models as Array<Record<string, unknown>>;
    expect(models[0].input).toEqual(['text']);
    expect(models[1]).not.toHaveProperty('input');
  });

  it('取消最后一个勾选不生效（至少一项不变量）', async () => {
    render(<ModelSettingsPanel />);
    await openProvider();
    const row = rowFor('gpt-4o');
    fireEvent.click(within(row).getByLabelText('图像'));
    fireEvent.click(within(row).getByLabelText('文本'));
    expect((within(row).getByLabelText('文本') as HTMLInputElement).checked).toBe(true);
    fireEvent.click(saveButton());
    await waitFor(() => expect(puts.length).toBe(1));
    const models = puts[0].body.provider.models as Array<Record<string, unknown>>;
    expect(models[0].input).toEqual(['text']);
  });

  it('未声明行勾选图像：落盘 [text, image]（主路径）', async () => {
    render(<ModelSettingsPanel />);
    await openProvider();
    fireEvent.click(within(rowFor('o1-mini')).getByLabelText('图像'));
    fireEvent.click(saveButton());
    await waitFor(() => expect(puts.length).toBe(1));
    const models = puts[0].body.provider.models as Array<Record<string, unknown>>;
    expect(models[1].input).toEqual(['text', 'image']);
  });

  it('未声明行不被静默声明：点「文本」不写 input 键', async () => {
    render(<ModelSettingsPanel />);
    await openProvider();
    const row = rowFor('o1-mini');
    expect((within(row).getByLabelText('文本') as HTMLInputElement).checked).toBe(true);
    fireEvent.click(within(row).getByLabelText('文本'));
    fireEvent.click(saveButton());
    await waitFor(() => expect(puts.length).toBe(1));
    const models = puts[0].body.provider.models as Array<Record<string, unknown>>;
    expect(models[1]).not.toHaveProperty('input');
  });

  it('未声明的新行按纯文本展示，保存不写 input 键', async () => {
    render(<ModelSettingsPanel />);
    await openProvider();
    // 未声明行（o1-mini）：文本勾选、其余不勾
    const row = rowFor('o1-mini');
    expect((within(row).getByLabelText('文本') as HTMLInputElement).checked).toBe(true);
    expect((within(row).getByLabelText('图像') as HTMLInputElement).checked).toBe(false);
    fireEvent.click(saveButton());
    await waitFor(() => expect(puts.length).toBe(1));
    const models = puts[0].body.provider.models as Array<Record<string, unknown>>;
    expect(models[1]).not.toHaveProperty('input');
  });
});

describe('ModelSettingsPanel 适配插件警告（跳过+归因方案）', () => {
  it('disabled 态显示三态警告与恢复指引', async () => {
    render(<ModelSettingsPanel />);
    const entry = await screen.findByText('deepseek-main', { selector: 'span.mono' });
    fireEvent.click(entry);
    await waitFor(() => expect(screen.getByTestId('plugin-state-warning')).toBeTruthy());
    const text = screen.getByTestId('plugin-state-warning').textContent ?? '';
    expect(text).toContain('适配插件已被禁用');
    expect(text).toContain('该 provider 不会加载');
    expect(text).toContain('恢复：');
  });

  it('enabled 态（内置适配器无 plugin）不显示警告', async () => {
    render(<ModelSettingsPanel />);
    await openProvider();
    expect(screen.queryByTestId('plugin-state-warning')).toBeNull();
  });
});

describe('ModelSettingsPanel · 重排模型分区', () => {
  it('填写模型名并保存 → PUT /config/models/rerank；apiKey 留空不落键', async () => {
    setLang('zh');
    stubFetch();
    render(<ModelSettingsPanel />);
    await waitFor(() => expect(screen.getByText('重排模型（models.rerank）')).toBeTruthy());
    const section = screen
      .getByText('重排模型（models.rerank）')
      .closest('.set-levels') as HTMLElement;
    fireEvent.change(within(section).getByPlaceholderText('bge-reranker / bge-reranker-v2'), {
      target: { value: 'bge-reranker' },
    });
    fireEvent.click(within(section).getByRole('button', { name: '保存（需重启生效）' }));
    await waitFor(() => expect(rerankPuts).toHaveLength(1));
    expect(rerankPuts[0]!.body.rerank).toMatchObject({ type: 'cohere', model: 'bge-reranker' });
    expect(rerankPuts[0]!.body.rerank.apiKey).toBeUndefined();
  });

  it('重排模型名为空 → 校验拦截，不发请求', async () => {
    setLang('zh');
    stubFetch();
    render(<ModelSettingsPanel />);
    await waitFor(() => expect(screen.getByText('重排模型（models.rerank）')).toBeTruthy());
    const section = screen
      .getByText('重排模型（models.rerank）')
      .closest('.set-levels') as HTMLElement;
    fireEvent.click(within(section).getByRole('button', { name: '保存（需重启生效）' }));
    await waitFor(() =>
      expect(screen.getByText('重排模型名不能为空')).toBeTruthy(),
    );
    expect(rerankPuts).toHaveLength(0);
  });
});

describe('ModelSettingsPanel · 端点拼接预览', () => {
  it('embedding 预览随 baseUrl 联动，双拼如实亮出', async () => {
    setLang('zh');
    stubFetch();
    render(<ModelSettingsPanel />);
    await waitFor(() => expect(screen.getByTestId('embedding-endpoint-preview')).toBeTruthy());
    // 未填 baseUrl：缺省端点 + 标注
    const initial = screen.getByTestId('embedding-endpoint-preview').textContent ?? '';
    expect(initial).toContain('https://api.openai.com/v1/embeddings');
    expect(initial).toContain('缺省端点');

    const section = screen
      .getByText('向量模型（models.embedding）')
      .closest('.set-levels') as HTMLElement;
    // 粘完整端点 → 双拼如实显示（这就是要亮给用户的坑）
    fireEvent.change(within(section).getByPlaceholderText('https://api.openai.com/v1'), {
      target: { value: 'http://127.0.0.1:18380/v1/embeddings' },
    });
    expect(screen.getByTestId('embedding-endpoint-preview').textContent).toBe(
      'http://127.0.0.1:18380/v1/embeddings/embeddings',
    );

    // 正确填法（base 到 /v1）→ 预览即真实请求
    fireEvent.change(within(section).getByPlaceholderText('https://api.openai.com/v1'), {
      target: { value: 'http://127.0.0.1:18380/v1' },
    });
    expect(screen.getByTestId('embedding-endpoint-preview').textContent).toBe(
      'http://127.0.0.1:18380/v1/embeddings',
    );
  });

  it('rerank 预览：未填 baseUrl 显示空态；粘完整端点如实亮出双拼', async () => {
    setLang('zh');
    stubFetch();
    render(<ModelSettingsPanel />);
    await waitFor(() => expect(screen.getByTestId('rerank-endpoint-preview')).toBeTruthy());
    expect(screen.getByTestId('rerank-endpoint-preview').textContent).toBe(
      '填 Base URL 后显示实际请求地址',
    );

    const section = screen
      .getByText('重排模型（models.rerank）')
      .closest('.set-levels') as HTMLElement;
    fireEvent.change(within(section).getByPlaceholderText('http://localhost:8080'), {
      target: { value: 'http://127.0.0.1:18380/v1/rerank' },
    });
    expect(screen.getByTestId('rerank-endpoint-preview').textContent).toBe(
      'http://127.0.0.1:18380/v1/rerank/v1/rerank',
    );

    // 正确填法（base 只到主机）→ 预览即真实请求
    fireEvent.change(within(section).getByPlaceholderText('http://localhost:8080'), {
      target: { value: 'http://127.0.0.1:18380' },
    });
    expect(screen.getByTestId('rerank-endpoint-preview').textContent).toBe(
      'http://127.0.0.1:18380/v1/rerank',
    );
  });
});

describe('ModelSettingsPanel · 决策模型分区', () => {
  it('缺线索前端拦截；填写后保存 → PUT /config/models/decision；预览联动', async () => {
    setLang('zh');
    const puts: Array<{ decision: Record<string, unknown>; hash: string }> = [];
    vi.stubGlobal(
      'fetch',
      vi.fn(async (url: string, init?: { method?: string; body?: string }) => {
        const pathname = new URL(String(url)).pathname;
        const method = (init?.method ?? 'GET').toUpperCase();
        const respond = (data: unknown): unknown =>
          ({ ok: true, json: async () => ({ ok: true, data }) }) as unknown as Response;
        if (method === 'PUT' && pathname.endsWith('/config/models/decision')) {
          puts.push(
            JSON.parse(String(init?.body ?? '{}')) as {
              decision: Record<string, unknown>;
              hash: string;
            },
          );
          return respond({
            hash: 'h2',
            applied: 'restart-required',
            affectedAgents: [],
            backupPath: '/backup',
          });
        }
        if (pathname.endsWith('/config/models/presets')) return respond([]);
        return respond({
          providers: [],
          level: {},
          embedding: null,
          rerank: null,
          decision: null,
          hash: 'h1',
        });
      }),
    );

    render(<ModelSettingsPanel />);
    await waitFor(() => expect(screen.getByText('决策模型（models.decision）')).toBeTruthy());
    const section = screen
      .getByText('决策模型（models.decision）')
      .closest('.set-levels') as HTMLElement;

    // 缺 Base URL/模型名 → 前端拦截，不发请求（与引擎 isDecisionEnabled 判据同源）
    fireEvent.click(within(section).getByRole('button', { name: '保存（需重启生效）' }));
    await waitFor(() =>
      expect(screen.getByText('决策配置至少填 Base URL、模型名或 provider 引用其一')).toBeTruthy(),
    );
    expect(puts).toHaveLength(0);

    fireEvent.change(within(section).getByPlaceholderText('active-decision-model'), {
      target: { value: 'active-decision-model' },
    });
    fireEvent.change(within(section).getByPlaceholderText('http://localhost:8080'), {
      target: { value: 'http://localhost:8080' },
    });
    // 预览即契约：显示的就是运行期真实请求
    expect(screen.getByTestId('decision-endpoint-preview').textContent).toBe(
      'http://localhost:8080/v1/systemone',
    );

    fireEvent.click(within(section).getByRole('button', { name: '保存（需重启生效）' }));
    await waitFor(() => expect(puts).toHaveLength(1));
    expect(puts[0]!.decision).toMatchObject({
      type: 'systemone',
      model: 'active-decision-model',
      baseUrl: 'http://localhost:8080',
    });
  });
});

describe('ModelSettingsPanel · 未建模键透传（评审 M-1 回归锚）', () => {
  it('已有 headers/provider → 保存后仍存在；apiKey 脱敏占位不回写', async () => {
    setLang('zh');
    const puts: Array<Record<string, unknown>> = [];
    vi.stubGlobal(
      'fetch',
      vi.fn(async (url: string, init?: { method?: string; body?: string }) => {
        const pathname = new URL(String(url)).pathname;
        const method = (init?.method ?? 'GET').toUpperCase();
        const respond = (data: unknown): unknown =>
          ({ ok: true, json: async () => ({ ok: true, data }) }) as unknown as Response;
        if (method === 'PUT' && pathname.endsWith('/config/models/decision')) {
          puts.push(
            (JSON.parse(String(init?.body ?? '{}')) as { decision: Record<string, unknown> })
              .decision,
          );
          return respond({
            hash: 'h2',
            applied: 'restart-required',
            affectedAgents: [],
            backupPath: '/b',
          });
        }
        if (pathname.endsWith('/config/models/presets')) return respond([]);
        return respond({
          providers: [],
          level: {},
          embedding: null,
          rerank: null,
          decision: {
            enabled: true,
            type: 'systemone',
            model: 'm',
            provider: 'gw',
            apiKey: { configured: true, ref: 'X' },
            headers: { 'ark-beta-systemone-api': 'true' },
            maxQuestions: 8,
          },
          hash: 'h1',
        });
      }),
    );

    render(<ModelSettingsPanel />);
    await waitFor(() => expect(screen.getByText('决策模型（models.decision）')).toBeTruthy());
    const section = screen
      .getByText('决策模型（models.decision）')
      .closest('.set-levels') as HTMLElement;
    fireEvent.click(within(section).getByRole('button', { name: '保存（需重启生效）' }));
    await waitFor(() => expect(puts).toHaveLength(1));
    const sent = puts[0]!;
    expect(sent.headers).toEqual({ 'ark-beta-systemone-api': 'true' });
    expect(sent.provider).toBe('gw');
    expect(sent.model).toBe('m');
    expect(sent.maxQuestions).toBe(8);
    // 脱敏占位绝不回写（防保存丢数据的另一半：防写脏数据）
    expect(sent.apiKey).toBeUndefined();
  });

  it('仅关闭启用态可无线索保存（评审 n-4）', async () => {
    setLang('zh');
    const puts: Array<Record<string, unknown>> = [];
    vi.stubGlobal(
      'fetch',
      vi.fn(async (url: string, init?: { method?: string; body?: string }) => {
        const pathname = new URL(String(url)).pathname;
        const method = (init?.method ?? 'GET').toUpperCase();
        const respond = (data: unknown): unknown =>
          ({ ok: true, json: async () => ({ ok: true, data }) }) as unknown as Response;
        if (method === 'PUT' && pathname.endsWith('/config/models/decision')) {
          puts.push(
            (JSON.parse(String(init?.body ?? '{}')) as { decision: Record<string, unknown> })
              .decision,
          );
          return respond({
            hash: 'h2',
            applied: 'restart-required',
            affectedAgents: [],
            backupPath: '/b',
          });
        }
        if (pathname.endsWith('/config/models/presets')) return respond([]);
        return respond({
          providers: [],
          level: {},
          embedding: null,
          rerank: null,
          decision: {
            enabled: true,
            type: 'systemone',
            model: 'm',
            baseUrl: 'http://x',
            apiKey: { configured: true, ref: 'X' },
          },
          hash: 'h1',
        });
      }),
    );

    render(<ModelSettingsPanel />);
    await waitFor(() => expect(screen.getByText('决策模型（models.decision）')).toBeTruthy());
    const section = screen
      .getByText('决策模型（models.decision）')
      .closest('.set-levels') as HTMLElement;
    // 关掉启用开关 → 无线索也允许保存
    fireEvent.click(within(section).getByRole('checkbox'));
    fireEvent.click(within(section).getByRole('button', { name: '保存（需重启生效）' }));
    await waitFor(() => expect(puts).toHaveLength(1));
    expect(puts[0]!.enabled).toBe(false);
  });
});

describe('ModelSettingsPanel · 三分区配置加固（apiKey 形似 URL 拦截 + 测试连接）', () => {
  const KEY_PLACEHOLDER = '建议用 ${ENV_VAR} 引用；也可填明文';
  const respond = (data: unknown): unknown =>
    ({ ok: true, json: async () => ({ ok: true, data }) }) as unknown as Response;

  interface CallRecord {
    pathname: string;
    method: string;
    body: Record<string, unknown> | null;
  }

  function stubHardenedFetch(testResult?: unknown): CallRecord[] {
    const calls: CallRecord[] = [];
    vi.stubGlobal(
      'fetch',
      vi.fn(async (url: string, init?: { method?: string; body?: string }) => {
        const pathname = new URL(String(url)).pathname;
        const method = (init?.method ?? 'GET').toUpperCase();
        const body = init?.body ? (JSON.parse(init.body) as Record<string, unknown>) : null;
        calls.push({ pathname, method, body });
        if (pathname.endsWith('/config/models') && method === 'GET') {
          return respond({
            providers: [],
            level: {},
            embedding: null,
            rerank: null,
            decision: null,
            hash: 'h1',
          });
        }
        if (pathname.endsWith('/config/presets/models')) return respond([]);
        if (
          method === 'POST' &&
          /\/config\/models\/(embedding|rerank|decision)\/test$/.test(pathname)
        ) {
          return respond(testResult ?? { ok: true, detail: 'x' });
        }
        if (method === 'PUT') {
          return respond({
            hash: 'h2',
            applied: 'restart-required',
            affectedAgents: [],
            backupPath: '/b',
          });
        }
        return {
          ok: false,
          json: async () => ({ ok: false, error: `unstubbed ${method} ${String(url)}` }),
        } as unknown as Response;
      }),
    );
    return calls;
  }

  const section = (title: string): HTMLElement =>
    screen.getByText(title).closest('.set-levels') as HTMLElement;

  it('三分区：apiKey 填成 URL → 保存与测试连接都被拦下（不产生 PUT/POST）', async () => {
    const calls = stubHardenedFetch();
    render(<ModelSettingsPanel />);
    await waitFor(() => expect(screen.getByText('决策模型（models.decision）')).toBeTruthy());

    // decision
    const d = section('决策模型（models.decision）');
    fireEvent.change(within(d).getByPlaceholderText('active-decision-model'), {
      target: { value: 'active-decision-model' },
    });
    fireEvent.change(within(d).getByPlaceholderText('http://localhost:8080'), {
      target: { value: 'http://127.0.0.1:18380' },
    });
    fireEvent.change(within(d).getByPlaceholderText(KEY_PLACEHOLDER), {
      target: { value: 'http://127.0.0.1:18380' },
    });
    fireEvent.click(within(d).getByRole('button', { name: '保存（需重启生效）' }));
    await waitFor(() => expect(screen.getAllByText(/API Key 形似 URL/).length).toBeGreaterThan(0));
    fireEvent.click(within(d).getByRole('button', { name: '测试连接' }));
    await waitFor(() => expect(within(d).getByText(/API Key 形似 URL/)).toBeTruthy());

    // embedding
    const e = section('向量模型（models.embedding）');
    fireEvent.change(
      within(e).getByPlaceholderText('text-embedding-3-small / bge-m3 / qwen3.7-text-embedding'),
      { target: { value: 'bge-m3' } },
    );
    fireEvent.change(within(e).getByPlaceholderText(KEY_PLACEHOLDER), {
      target: { value: 'https://example.invalid' },
    });
    fireEvent.click(within(e).getByRole('button', { name: '保存（需重启生效）' }));
    await waitFor(() => expect(screen.getAllByText(/API Key 形似 URL/).length).toBeGreaterThan(0));
    // 测试按钮同样被拦：结果落在本分区（不是靠全局错误横幅的空断言）
    fireEvent.click(within(e).getByRole('button', { name: '测试连接' }));
    await waitFor(() => expect(within(e).getByText(/API Key 形似 URL/)).toBeTruthy());

    // rerank
    const r = section('重排模型（models.rerank）');
    fireEvent.change(within(r).getByPlaceholderText('bge-reranker / bge-reranker-v2'), {
      target: { value: 'bge-reranker' },
    });
    fireEvent.change(within(r).getByPlaceholderText(KEY_PLACEHOLDER), {
      target: { value: 'http://x' },
    });
    fireEvent.click(within(r).getByRole('button', { name: '保存（需重启生效）' }));
    await waitFor(() => expect(screen.getAllByText(/API Key 形似 URL/).length).toBeGreaterThan(0));
    fireEvent.click(within(r).getByRole('button', { name: '测试连接' }));
    await waitFor(() => expect(within(r).getByText(/API Key 形似 URL/)).toBeTruthy());

    expect(calls.filter((c) => c.method === 'PUT')).toHaveLength(0);
    expect(calls.filter((c) => c.method === 'POST')).toHaveLength(0);
  });

  it('决策分区：测试连接 POST /config/models/decision/test（表单值入 body）并显示成功摘要', async () => {
    const calls = stubHardenedFetch({ ok: true, detail: 'noul=0.875' });
    render(<ModelSettingsPanel />);
    await waitFor(() => expect(screen.getByText('决策模型（models.decision）')).toBeTruthy());
    const d = section('决策模型（models.decision）');
    fireEvent.change(within(d).getByPlaceholderText('active-decision-model'), {
      target: { value: 'active-decision-model' },
    });
    fireEvent.change(within(d).getByPlaceholderText('http://localhost:8080'), {
      target: { value: 'http://127.0.0.1:18380' },
    });
    fireEvent.change(within(d).getByPlaceholderText(KEY_PLACEHOLDER), {
      target: { value: 'sk-key' },
    });
    fireEvent.click(within(d).getByRole('button', { name: '测试连接' }));
    await waitFor(() =>
      expect(within(d).getByText('✓ 连通成功（noul=0.875）')).toBeTruthy(),
    );
    const post = calls.find(
      (c) => c.method === 'POST' && c.pathname.endsWith('/config/models/decision/test'),
    );
    expect(post?.body?.decision).toMatchObject({
      type: 'systemone',
      model: 'active-decision-model',
      baseUrl: 'http://127.0.0.1:18380',
      apiKey: 'sk-key',
    });
    // 测试不落盘
    expect(calls.filter((c) => c.method === 'PUT')).toHaveLength(0);

    // 改字段即清旧结果（评审 m-3）：陈旧「✓ 连通成功」不得残留
    fireEvent.change(within(d).getByPlaceholderText('active-decision-model'), {
      target: { value: 'other-model' },
    });
    expect(within(d).queryByText('✓ 连通成功（noul=0.875）')).toBeNull();
  });

  it('测试连接失败：显示 ✗ 连通失败 + 服务端原因', async () => {
    stubHardenedFetch({ ok: false, error: 'SystemOne request failed: 401 Unauthorized' });
    render(<ModelSettingsPanel />);
    await waitFor(() => expect(screen.getByText('决策模型（models.decision）')).toBeTruthy());
    const d = section('决策模型（models.decision）');
    fireEvent.change(within(d).getByPlaceholderText('active-decision-model'), {
      target: { value: 'active-decision-model' },
    });
    fireEvent.click(within(d).getByRole('button', { name: '测试连接' }));
    await waitFor(() =>
      expect(
        within(d).getByText('✗ 连通失败：SystemOne request failed: 401 Unauthorized'),
      ).toBeTruthy(),
    );
  });

  it('向量/重排分区：测试连接分别打各自 /test 路由', async () => {
    const calls = stubHardenedFetch({ ok: true, detail: 'ok' });
    render(<ModelSettingsPanel />);
    await waitFor(() => expect(screen.getByText('向量模型（models.embedding）')).toBeTruthy());
    const e = section('向量模型（models.embedding）');
    fireEvent.change(
      within(e).getByPlaceholderText('text-embedding-3-small / bge-m3 / qwen3.7-text-embedding'),
      { target: { value: 'bge-m3' } },
    );
    fireEvent.click(within(e).getByRole('button', { name: '测试连接' }));
    await waitFor(() => expect(within(e).getByText('✓ 连通成功（ok）')).toBeTruthy());

    const r = section('重排模型（models.rerank）');
    fireEvent.change(within(r).getByPlaceholderText('bge-reranker / bge-reranker-v2'), {
      target: { value: 'bge-reranker' },
    });
    fireEvent.click(within(r).getByRole('button', { name: '测试连接' }));
    await waitFor(() => expect(within(r).getByText('✓ 连通成功（ok）')).toBeTruthy());

    const paths = calls.filter((c) => c.method === 'POST').map((c) => c.pathname);
    expect(paths.some((p) => p.endsWith('/config/models/embedding/test'))).toBe(true);
    expect(paths.some((p) => p.endsWith('/config/models/rerank/test'))).toBe(true);
  });
});
