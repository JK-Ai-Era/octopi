/**
 * endpoint-url — 端点拼接唯一实现点（客户端与 WebUI 配置预览共用）。
 *
 * 「预览显示什么，运行期就请求什么」的契约由本测试锁：双拼案例（baseUrl 粘
 * 完整端点）如实输出双拼结果——预览的职责是把它亮给用户看，不做启发式纠正。
 */
import { describe, it, expect } from 'vitest';
import {
  embeddingDefaultBase,
  embeddingDefaultPath,
  joinEndpointUrl,
  rerankDefaultPath,
  resolveEmbeddingRequestUrl,
  resolveRerankRequestUrl,
  resolveSystemOneRequestUrl,
  systemoneDefaultPath,
} from '../../packages/engine/src/harness/capabilities/model-clients/endpoint-url.js';

describe('joinEndpointUrl', () => {
  it('base 去尾斜杠、path 补首斜杠（纯拼接）', () => {
    expect(joinEndpointUrl('http://h:1/', '/x')).toBe('http://h:1/x');
    expect(joinEndpointUrl('http://h:1', 'x')).toBe('http://h:1/x');
  });
});

describe('embedding 端点', () => {
  it('缺省 base/path：openai 与 ollama 各按协议', () => {
    expect(embeddingDefaultBase('openai')).toBe('https://api.openai.com/v1');
    expect(embeddingDefaultPath('openai')).toBe('/embeddings');
    expect(resolveEmbeddingRequestUrl({ type: 'openai' })).toBe(
      'https://api.openai.com/v1/embeddings',
    );
    expect(resolveEmbeddingRequestUrl({ type: 'ollama' })).toBe(
      'http://localhost:11434/api/embeddings',
    );
  });

  it('显式 path 覆盖缺省；baseUrl 空/全斜杠回落缺省 base', () => {
    expect(
      resolveEmbeddingRequestUrl({ type: 'openai', baseUrl: 'http://127.0.0.1:18380/v1', path: '/v1/embeddings' }),
    ).toBe('http://127.0.0.1:18380/v1/v1/embeddings');
    expect(resolveEmbeddingRequestUrl({ type: 'ollama', baseUrl: '///' })).toBe(
      'http://localhost:11434/api/embeddings',
    );
  });

  it('baseUrl 粘完整端点 → 如实输出双拼（预览把坑亮出来）', () => {
    expect(
      resolveEmbeddingRequestUrl({ type: 'openai', baseUrl: 'http://127.0.0.1:18380/v1/embeddings' }),
    ).toBe('http://127.0.0.1:18380/v1/embeddings/embeddings');
  });
});

describe('rerank 端点', () => {
  it('缺省 path：tei=/rerank，其余=/v1/rerank；显式 path 覆盖', () => {
    expect(rerankDefaultPath('tei')).toBe('/rerank');
    expect(rerankDefaultPath('cohere')).toBe('/v1/rerank');
    expect(resolveRerankRequestUrl({ type: 'cohere', baseUrl: 'http://127.0.0.1:18380' })).toBe(
      'http://127.0.0.1:18380/v1/rerank',
    );
    expect(resolveRerankRequestUrl({ type: 'tei', baseUrl: 'http://h' })).toBe('http://h/rerank');
    expect(
      resolveRerankRequestUrl({ type: 'cohere', baseUrl: 'http://h', path: '/api/rerank' }),
    ).toBe('http://h/api/rerank');
  });

  it('baseUrl 未填 → null（启用必填，构造期 fail-loud 的预览态）', () => {
    expect(resolveRerankRequestUrl({ type: 'cohere' })).toBeNull();
    expect(resolveRerankRequestUrl({ type: 'cohere', baseUrl: '  ' })).toBeNull();
  });

  it('baseUrl 粘完整端点 → 如实输出双拼（预览把坑亮出来）', () => {
    expect(
      resolveRerankRequestUrl({ type: 'cohere', baseUrl: 'http://127.0.0.1:18380/v1/rerank' }),
    ).toBe('http://127.0.0.1:18380/v1/rerank/v1/rerank');
  });
});

describe('systemone 端点', () => {
  it('缺省 path=/v1/systemone；显式 path 覆盖（百炼 compatible-mode）', () => {
    expect(systemoneDefaultPath()).toBe('/v1/systemone');
    expect(systemoneDefaultPath('')).toBe('/v1/systemone');
    expect(systemoneDefaultPath('/compatible-mode/v1/systemone')).toBe(
      '/compatible-mode/v1/systemone',
    );
    expect(resolveSystemOneRequestUrl({ baseUrl: 'http://127.0.0.1:18380' })).toBe(
      'http://127.0.0.1:18380/v1/systemone',
    );
    expect(
      resolveSystemOneRequestUrl({
        baseUrl: 'https://ws.cn-beijing.maas.aliyuncs.com',
        path: '/compatible-mode/v1/systemone',
      }),
    ).toBe('https://ws.cn-beijing.maas.aliyuncs.com/compatible-mode/v1/systemone');
  });

  it('baseUrl 未填/纯空白 → null；粘完整端点 → 如实输出双拼', () => {
    expect(resolveSystemOneRequestUrl({})).toBeNull();
    expect(resolveSystemOneRequestUrl({ baseUrl: '   ' })).toBeNull();
    expect(resolveSystemOneRequestUrl({ baseUrl: 'http://h/v1/systemone' })).toBe(
      'http://h/v1/systemone/v1/systemone',
    );
  });
});
