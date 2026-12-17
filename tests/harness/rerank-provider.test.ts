/**
 * RerankProvider — 协议方言、响应归一、分数契约与鉴权语义
 *
 * 核心不变量：
 * 1. 预设请求形状正确（cohere documents/top_n、voyage top_k、tei texts 且不发 model）
 * 2. 三种信封（results / data / 裸数组）归一为 [{index, score}] 降序
 * 3. 分数原样保留（logit 可为负），客户端不伪造归一化
 * 4. 配置启用但缺 baseUrl = fail-loud；未配置 = null（检索维持融合排序）
 * 5. apiKey "" = 不发鉴权头；provider 引用继承 baseUrl/apiKey
 */

import { describe, it, expect, afterEach, vi } from 'vitest';
import {
  createRerankProvider,
  type RerankResultItem,
} from '@octopi-agent/engine/harness/capabilities/model-clients/rerank.js';
import {
  createRerankProviderFromModels,
  isRerankEnabled,
} from '@octopi-agent/engine/harness/capabilities/model-clients/rerank-from-models.js';

interface CapturedCall {
  url: string;
  headers: Record<string, string>;
  body: Record<string, unknown>;
}

function stubFetch(response: { payload?: unknown; raw?: string; status?: number; ok?: boolean }): {
  calls: CapturedCall[];
} {
  const calls: CapturedCall[] = [];
  vi.stubGlobal(
    'fetch',
    vi.fn(async (url: string, init: RequestInit) => {
      calls.push({
        url,
        headers: (init.headers ?? {}) as Record<string, string>,
        body: JSON.parse(String(init.body)) as Record<string, unknown>,
      });
      return {
        ok: response.ok ?? (response.status ?? 200) < 400,
        status: response.status ?? 200,
        statusText: 'OK',
        text: async () => response.raw ?? JSON.stringify(response.payload ?? {}),
      } as unknown as Response;
    }),
  );
  return { calls };
}

afterEach(() => {
  vi.unstubAllGlobals();
});

describe('HttpRerankProvider 协议方言', () => {
  it('cohere 预设：documents + top_n 请求，results 信封归一降序', async () => {
    const { calls } = stubFetch({
      payload: {
        results: [
          { index: 2, relevance_score: 0.4 },
          { index: 0, relevance_score: 0.9 },
        ],
      },
    });
    const p = createRerankProvider({
      type: 'cohere',
      baseUrl: 'http://x',
      model: 'bge-reranker',
      apiKey: 'sk-test',
    });
    const out = await p!.rerank('q', ['a', 'b', 'c'], 2);

    expect(calls).toHaveLength(1);
    expect(calls[0]!.url).toBe('http://x/v1/rerank');
    expect(calls[0]!.headers['Authorization']).toBe('Bearer sk-test');
    expect(calls[0]!.body).toEqual({
      model: 'bge-reranker',
      query: 'q',
      documents: ['a', 'b', 'c'],
      top_n: 2,
    });
    expect(out).toEqual([
      { index: 0, score: 0.9 },
      { index: 2, score: 0.4 },
    ]);
  });

  it('tei 预设：texts 字段、不发 model/top_n，裸数组 + score 字段', async () => {
    const { calls } = stubFetch({
      payload: [
        { index: 1, score: 0.7 },
        { index: 0, score: 0.2 },
      ],
    });
    const p = createRerankProvider({ type: 'tei', baseUrl: 'http://tei', model: 'bge' });
    const out = await p!.rerank('q', ['a', 'b']);

    expect(calls[0]!.url).toBe('http://tei/rerank');
    expect(calls[0]!.body).toEqual({ query: 'q', texts: ['a', 'b'] });
    expect(out).toEqual([
      { index: 1, score: 0.7 },
      { index: 0, score: 0.2 },
    ]);
  });

  it('voyage 预设：top_k 字段 + data 信封', async () => {
    const { calls } = stubFetch({
      payload: { object: 'list', data: [{ index: 0, relevance_score: 0.5 }] },
    });
    const p = createRerankProvider({
      type: 'voyage',
      baseUrl: 'http://voyage',
      model: 'rerank-2',
      topN: 3,
    });
    const out = await p!.rerank('q', ['a', 'b']);

    expect(calls[0]!.body).toEqual({
      model: 'rerank-2',
      query: 'q',
      documents: ['a', 'b'],
      top_k: 3,
    });
    expect(out).toEqual([{ index: 0, score: 0.5 }]);
  });

  it('http 预设：request 映射覆盖字段名与信封', async () => {
    const { calls } = stubFetch({
      payload: { data: { hits: [{ doc: 1, rel: 0.8 }, { doc: 0, rel: 0.1 }] } },
    });
    const p = createRerankProvider({
      type: 'http',
      baseUrl: 'http://custom',
      path: '/rank',
      model: 'm',
      request: {
        queryField: 'q',
        documentsField: 'docs',
        topNField: '',
        modelField: '',
        resultsPath: 'data.hits',
        indexField: 'doc',
        scoreField: 'rel',
        extraBody: { locale: 'zh' },
      },
    });
    const out = await p!.rerank('query', ['x', 'y']);

    expect(calls[0]!.url).toBe('http://custom/rank');
    expect(calls[0]!.body).toEqual({ q: 'query', docs: ['x', 'y'], locale: 'zh' });
    expect(out).toEqual([
      { index: 1, score: 0.8 },
      { index: 0, score: 0.1 },
    ]);
  });
});

describe('分数契约与切片', () => {
  it('原始 logit 原样保留（负值不被归一化）', async () => {
    stubFetch({
      payload: {
        results: [
          { index: 0, relevance_score: 1.71 },
          { index: 1, relevance_score: -6.51 },
        ],
      },
    });
    const p = createRerankProvider({ type: 'cohere', baseUrl: 'http://x' });
    const out = await p!.rerank('q', ['a', 'b']);
    expect(out.map((r: RerankResultItem) => r.score)).toEqual([1.71, -6.51]);
  });

  it('topN 调用参数覆盖配置默认并本地切片', async () => {
    stubFetch({
      payload: {
        results: [
          { index: 0, relevance_score: 0.9 },
          { index: 1, relevance_score: 0.5 },
          { index: 2, relevance_score: 0.1 },
        ],
      },
    });
    const p = createRerankProvider({ type: 'cohere', baseUrl: 'http://x', topN: 3 });
    const out = await p!.rerank('q', ['a', 'b', 'c'], 1);
    expect(out).toEqual([{ index: 0, score: 0.9 }]);
  });

  it('非 2xx / 非法条目 fail-loud', async () => {
    stubFetch({ payload: { error: 'nope' }, status: 500 });
    const p = createRerankProvider({ type: 'cohere', baseUrl: 'http://x' });
    await expect(p!.rerank('q', ['a'])).rejects.toThrow(/Rerank request failed: 500/);

    stubFetch({
      payload: { results: [{ index: 99, relevance_score: 0.5 }] },
    });
    await expect(p!.rerank('q', ['a'])).rejects.toThrow(/invalid index/);
  });
});

describe('配置解析（models.rerank）', () => {
  it('未配置 / enabled=false → null', () => {
    expect(createRerankProviderFromModels({ providers: {} })).toBeNull();
    expect(
      createRerankProviderFromModels({
        providers: {},
        rerank: { model: 'r1', enabled: false, baseUrl: 'http://x' },
      }),
    ).toBeNull();
    expect(isRerankEnabled({ providers: {} })).toBe(false);
    expect(
      isRerankEnabled({ providers: {}, rerank: { model: 'r1', baseUrl: 'http://x' } }),
    ).toBe(true);
  });

  it('provider 引用继承 baseUrl 与 apiKey；显式 "" 不发鉴权头', async () => {
    const models = {
      providers: {
        llamacpp: { baseUrl: 'http://127.0.0.1:18380', apiKey: 'sk-inherit', models: [{ id: 'stub' }] },
      },
      rerank: { provider: 'llamacpp', model: 'bge-reranker' },
    };
    const p = createRerankProviderFromModels(models);
    const { calls } = stubFetch({ payload: { results: [] } });
    await p!.rerank('q', ['a']);
    expect(calls[0]!.url).toBe('http://127.0.0.1:18380/v1/rerank');
    expect(calls[0]!.headers['Authorization']).toBe('Bearer sk-inherit');

    const keyless = createRerankProviderFromModels({
      providers: {
        llamacpp: { baseUrl: 'http://127.0.0.1:18380', apiKey: 'sk-inherit', models: [{ id: 'stub' }] },
      },
      rerank: { provider: 'llamacpp', model: 'bge-reranker', apiKey: '' },
    });
    const second = stubFetch({ payload: { results: [] } });
    await keyless!.rerank('q', ['a']);
    expect(second.calls[0]!.headers['Authorization']).toBeUndefined();
  });

  it('启用但缺 baseUrl 且 provider 无效 → fail-loud（防「配了不生效」假接线）', () => {
    expect(() =>
      createRerankProviderFromModels({ providers: {}, rerank: { model: 'r1' } }),
    ).toThrow(/baseUrl/);
  });
});

describe('严格映射与解析边界', () => {
  it('显式 scoreField/resultsPath = 精确契约：不猜其它字段', async () => {
    const strict = createRerankProvider({
      type: 'http',
      baseUrl: 'http://x',
      request: { resultsPath: 'data', indexField: 'doc', scoreField: 'rel' },
    });
    // scoreField 显式为 rel：即便响应里有 relevance_score 也不兜底猜
    stubFetch({ payload: { data: [{ doc: 0, relevance_score: 0.5 }] } });
    await expect(strict!.rerank('q', ['a'])).rejects.toThrow(/invalid score/);

    // resultsPath 显式但不存在：不做信封探测，直接抛
    stubFetch({ payload: { results: [{ index: 0, relevance_score: 0.5 }] } });
    await expect(strict!.rerank('q', ['a'])).rejects.toThrow(/missing results array/);
  });

  it('非法 score 类型 / 非法 JSON fail-loud；apiKeyHeader 置空抑制鉴权', async () => {
    stubFetch({ payload: { results: [{ index: 0, relevance_score: 'NaN' }] } });
    const p = createRerankProvider({ type: 'cohere', baseUrl: 'http://x' });
    await expect(p!.rerank('q', ['a'])).rejects.toThrow(/invalid score/);

    stubFetch({ raw: 'not-json' });
    await expect(p!.rerank('q', ['a'])).rejects.toThrow(/not valid JSON/);

    const noHeader = createRerankProvider({
      type: 'cohere',
      baseUrl: 'http://x',
      apiKey: 'sk-1',
      apiKeyHeader: '',
    });
    const second = stubFetch({ payload: { results: [] } });
    await noHeader!.rerank('q', ['a']);
    expect(second.calls[0]!.headers['Authorization']).toBeUndefined();
  });

  it('type 缺省 + request 映射 → http 推断（对齐 embedding inferType）', () => {
    const p = createRerankProviderFromModels({
      providers: {},
      rerank: { model: 'r1', baseUrl: 'http://x', request: { resultsPath: 'data' } },
    });
    expect(p!.name).toBe('http');
  });
});

describe('构造期 baseUrl 归一（与预览同一判据）', () => {
  it('纯空白 baseUrl fail-loud，不拼出荒谬 URL', () => {
    expect(() => createRerankProvider({ type: 'cohere', baseUrl: '   ' })).toThrow(/baseUrl/);
    expect(() => createRerankProvider({ type: 'cohere', baseUrl: '  ///  ' })).toThrow(/baseUrl/);
  });
});
