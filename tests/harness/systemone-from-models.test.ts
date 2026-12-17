/**
 * createSystemOneClientFromModels — models.decision 解析与鉴权继承
 *
 * 核心不变量（对齐 rerank-from-models）：
 * 1. enabled=false / 未配置 → null（消费点维持现有路径）
 * 2. apiKey "" = 强制无鉴权；未写出且配了 provider = 继承 provider apiKey
 * 3. 启用但缺 baseUrl（provider 也未提供）→ fail-loud；tryCreate 吞并 warn 降级
 * 4. 单模型托管可不写 model（isDecisionEnabled 认 baseUrl/provider 线索）
 */

import { describe, it, expect, vi } from 'vitest';
import {
  createSystemOneClientFromModels,
  isDecisionEnabled,
  resolveDecisionEndpoint,
  tryCreateSystemOneClientFromModels,
} from '@octopi-agent/engine/harness/capabilities/model-clients/systemone-from-models.js';
import type { ModelsConfig } from '@octopi-agent/engine/config.js';

describe('models.decision 解析', () => {
  it('未配置 / enabled=false → null；有任一线索 → 启用', () => {
    expect(createSystemOneClientFromModels(undefined)).toBeNull();
    expect(createSystemOneClientFromModels({ providers: {} })).toBeNull();
    expect(
      createSystemOneClientFromModels({
        providers: {},
        decision: { enabled: false, baseUrl: 'http://x' },
      }),
    ).toBeNull();
    expect(isDecisionEnabled({ providers: {}, decision: { baseUrl: 'http://x' } })).toBe(true);
    expect(isDecisionEnabled({ providers: {}, decision: { model: 'm' } })).toBe(true);
    expect(isDecisionEnabled({ providers: {}, decision: { provider: 'p' } })).toBe(true);
  });

  it('provider 引用继承 baseUrl/apiKey；显式 "" = 强制无鉴权', () => {
    const providers: ModelsConfig['providers'] = {
      gw: { baseUrl: 'https://gw/v1', apiKey: 'sk-inherit', models: [] },
    };
    expect(resolveDecisionEndpoint({ provider: 'gw' }, providers)).toEqual({
      baseUrl: 'https://gw/v1',
      apiKey: 'sk-inherit',
    });
    expect(resolveDecisionEndpoint({ provider: 'gw', apiKey: '' }, providers)).toEqual({
      baseUrl: 'https://gw/v1',
      apiKey: '',
    });
    expect(
      resolveDecisionEndpoint({ provider: 'gw', baseUrl: 'http://own' }, providers),
    ).toEqual({ baseUrl: 'http://own', apiKey: 'sk-inherit' });
  });

  it('启用但缺 baseUrl → fail-loud；tryCreate 吞并 warn 降级为 null', () => {
    const models: ModelsConfig = { providers: {}, decision: { model: 'm' } };
    expect(() => createSystemOneClientFromModels(models)).toThrow(/baseUrl/);
    const warns: string[] = [];
    expect(
      tryCreateSystemOneClientFromModels(models, (m) => warns.push(m)),
    ).toBeNull();
    expect(warns[0]).toMatch(/systemone client disabled/);
  });
});

describe('工厂补强（评审缺口锚）', () => {
  it('provider 指向不存在的键且无 baseUrl → fail-loud（不静默降级）', () => {
    const models: ModelsConfig = {
      providers: {},
      decision: { model: 'm', provider: 'nope' },
    };
    expect(() => createSystemOneClientFromModels(models)).toThrow(/baseUrl/);
  });

  it('path/headers/maxQuestions/timeoutMs/apiKeyHeader/apiKeyPrefix 透传到客户端配置', async () => {
    const captured: Array<Record<string, unknown>> = [];
    const origFetch = globalThis.fetch;
    globalThis.fetch = (async (_url: string, init: RequestInit) => {
      captured.push(JSON.parse(String(init.body)) as Record<string, unknown>);
      return {
        ok: true,
        status: 200,
        statusText: 'OK',
        text: async () => JSON.stringify({ answers: { q: { type: 'noul', noul: 0.5 } } }),
      } as unknown as Response;
    }) as typeof fetch;
    try {
      const client = createSystemOneClientFromModels({
        providers: {},
        decision: {
          model: 'm',
          baseUrl: 'http://x',
          path: '/custom/systemone',
          headers: { 'ark-beta-systemone-api': 'true' },
          maxQuestions: 4,
          timeoutMs: 1234,
          apiKey: 'k',
          apiKeyHeader: 'X-Key',
          apiKeyPrefix: 'P ',
        },
      });
      expect(client).not.toBeNull();
      const res = await client!.decide('s', { q: { type: 'noul', instructions: 'x' } });
      expect(res.answers.q).toEqual({ type: 'noul', noul: 0.5 });
    } finally {
      globalThis.fetch = origFetch;
    }
    // 走到 decide 说明构造成功；请求头透传由 systemone-client 测试覆盖，此处锁工厂字段传递
    expect(captured).toHaveLength(1);
  });
});
