/**
 * createProviderFromConfig 的 defaultModel 语义（F3-a 统一 provider 工厂的等价性锚点）
 *
 * 契约（config-schema/models.ts §ModelCapability）：`id` = 请求的 `model` 字段，
 * `name` 仅展示（绝不进请求）。provider 工厂的 defaultModel 与模型清单都必须取 id——
 * 曾因取 `name ?? id` 把展示名 "MiMo V2.6 Pro" 发成请求 model（400 Unsupported model）
 * 并让能力表按展示名索引、运行时 getModelInfo(id) 恒 miss。
 */
import { describe, it, expect } from 'vitest';
import { createProviderFromConfig } from '@octopi-agent/engine/config.js';
import type { ModelProviderConfig } from '@octopi-agent/engine/config.js';

function providerConfig(models: ModelProviderConfig['models']): ModelProviderConfig {
  return {
    api: 'openai-completions',
    apiKey: 'test-key',
    baseUrl: 'http://127.0.0.1:1', // 不发起网络请求（仅构造）
    models,
  };
}

describe('createProviderFromConfig defaultModel', () => {
  it('显式传展示名之外的 id（展示名绝不进请求模型）', async () => {
    const provider = await createProviderFromConfig(
      'p',
      providerConfig([{ id: 'id-a', name: 'Display A', contextWindow: 1000 }, { id: 'id-b' }]),
    );
    expect(provider.defaultModel).toBe('id-a');
    // 能力表按请求 model（id）索引：getModelInfo(id) 命中，展示名不命中
    expect(provider.getModelInfo('id-a')).not.toBeNull();
    expect(provider.getModelInfo('Display A')).toBeNull();
  });

  it('无 name 时同样取 models[0].id', async () => {
    const provider = await createProviderFromConfig(
      'p',
      providerConfig([{ id: 'id-a' }]),
    );
    expect(provider.defaultModel).toBe('id-a');
  });

  it('计时装饰器透传 defaultModel 不丢', async () => {
    // 探针装饰链在最外层；defaultModel 若被装饰器吞掉，core loop 会路由到 undefined
    const provider = await createProviderFromConfig(
      'p',
      providerConfig([{ id: 'id-x', name: 'display-x' }]),
    );
    expect(provider.defaultModel).toBe('id-x');
    expect(typeof provider.chat).toBe('function');
    expect(typeof provider.stream).toBe('function');
  });
});
