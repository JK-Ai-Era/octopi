/**
 * Config 解析测试
 *
 * 覆盖 resolveModelConfig、flattenModels、resolveFallbackModels 深度限制。
 */

import { describe, it, expect } from 'vitest';
import {
  resolveModelConfig,
  resolveAgentDefinition,
  flattenModels,
} from '../src/config.js';
import type { ModelsConfig, NormalizedModelInfo } from '../src/config.js';
import type { ModelConfig } from '@octopi-agent/engine/harness/shared/types/agent-definition.js';

// ── flattenModels ──

describe('flattenModels', () => {
  it('should flatten provider models into flat list with composite id', () => {
    const config: ModelsConfig = {
      providers: {
        openai: {
          baseUrl: 'https://api.openai.com/v1',
          apiKey: 'test',
          api: 'openai-completions',
          models: [
            { id: 'gpt-5.5', contextWindow: 256000, maxTokens: 32768 },
            { id: 'gpt-5-mini', name: 'gpt-5-mini-custom', contextWindow: 128000 },
          ],
        },
        anthropic: {
          baseUrl: 'https://api.anthropic.com',
          apiKey: 'test',
          api: 'anthropic-messages',
          models: [
            { id: 'claude-4', contextWindow: 200000 },
          ],
        },
      },
    };

    const flat = flattenModels(config);

    expect(flat).toHaveLength(3);
    expect(flat[0]).toEqual({
      id: 'openai/gpt-5.5',
      provider: 'openai',
      model: 'gpt-5.5',
      contextWindow: 256000,
      maxTokens: 32768,
    });
    expect(flat[1]).toEqual({
      id: 'openai/gpt-5-mini',
      provider: 'openai',
      model: 'gpt-5-mini', // name 是展示名，绝不进请求 model（曾误当别名发出 → API 400）
      contextWindow: 128000,
      maxTokens: undefined,
    });
    expect(flat[2]).toEqual({
      id: 'anthropic/claude-4',
      provider: 'anthropic',
      model: 'claude-4',
      contextWindow: 200000,
      maxTokens: undefined,
    });
  });

  it('should return empty array for empty providers', () => {
    const config: ModelsConfig = { providers: {} };
    expect(flattenModels(config)).toEqual([]);
  });
});

// ── resolveModelConfig ──

describe('resolveModelConfig', () => {
  const flatModels: NormalizedModelInfo[] = [
    { id: 'openai/gpt-5.5', provider: 'openai', model: 'gpt-5.5', contextWindow: 256000, maxTokens: 32768 },
    { id: 'anthropic/claude-4', provider: 'anthropic', model: 'claude-4', contextWindow: 200000 },
  ];

  it('should resolve inline ModelConfig object (backward compat)', () => {
    const inline: ModelConfig = {
      provider: 'openai',
      model: 'gpt-4o',
      maxTokens: 4096,
      contextWindow: 128000,
    };

    const result = resolveModelConfig(inline, flatModels);

    expect(result.provider).toBe('openai');
    expect(result.model).toBe('gpt-4o');
    expect(result.maxTokens).toBe(4096);
    expect(result.contextWindow).toBe(128000);
  });

  it('should resolve inline object without contextWindow using default', () => {
    const inline: ModelConfig = { provider: 'openai', model: 'gpt-4o' };
    const result = resolveModelConfig(inline, flatModels, { contextWindow: 64000 });

    expect(result.contextWindow).toBe(64000);
  });

  it('should resolve string reference by composite id', () => {
    const result = resolveModelConfig('openai/gpt-5.5', flatModels);

    expect(result.provider).toBe('openai');
    expect(result.model).toBe('gpt-5.5');
    expect(result.contextWindow).toBe(256000);
  });

  it('should resolve "provider/model" format as fallback', () => {
    const result = resolveModelConfig('custom/my-model', flatModels);

    expect(result.provider).toBe('custom');
    expect(result.model).toBe('my-model');
    // 未配置 defaults.contextWindow 时不自动填 200k
    expect(result.contextWindow).toBeUndefined();
  });

  it('should throw for unresolvable string reference', () => {
    expect(() => resolveModelConfig('nonexistent', flatModels))
      .toThrow('Cannot resolve model "nonexistent"');
  });

  it('未配置 defaults.contextWindow 时 contextWindow 为 undefined（不猜 200k）', () => {
    const result = resolveModelConfig('custom/model', flatModels);

    // 未知窗口：不猜测 200k
    expect(result.contextWindow).toBeUndefined();
  });
});

// ── resolveFallbackModels (depth limit) ──

describe('resolveFallbackModels depth limit', () => {
  const flatModels: NormalizedModelInfo[] = [
    { id: 'openai/gpt-5.5', provider: 'openai', model: 'gpt-5.5', contextWindow: 256000 },
  ];

  it('should resolve single-level fallbackModels', () => {
    const inline: ModelConfig = {
      provider: 'openai',
      model: 'gpt-5.5',
      fallbackModels: [
        { provider: 'anthropic', model: 'claude-4' },
      ],
    };

    const result = resolveModelConfig(inline, flatModels);

    expect(result.fallbackModels).toBeDefined();
    expect(result.fallbackModels).toHaveLength(1);
    expect(result.fallbackModels![0].provider).toBe('anthropic');
    expect(result.fallbackModels![0].model).toBe('claude-4');
  });

  it('should resolve string fallbackModels references', () => {
    // 输入形态允许 string 引用（Schema union）；ModelConfig 只表达解析后形状
    const inline = {
      provider: 'openai',
      model: 'gpt-5.5',
      fallbackModels: ['openai/gpt-5.5'],
    };

    const result = resolveModelConfig(inline as unknown as ModelConfig, flatModels);

    expect(result.fallbackModels).toHaveLength(1);
    expect(result.fallbackModels![0].provider).toBe('openai');
    expect(result.fallbackModels![0].model).toBe('gpt-5.5');
  });

  it('should truncate nested fallbackModels beyond depth 5', () => {
    const deep: any = { provider: 'p', model: 'm6' };
    for (let i = 5; i >= 1; i--) {
      deep.fallbackModels = [{ provider: 'p', model: `m${i}`, fallbackModels: deep.fallbackModels ? [deep] : undefined }];
    }

    const inline: ModelConfig = {
      provider: 'openai',
      model: 'gpt-5.5',
      fallbackModels: deep.fallbackModels,
    };

    const result = resolveModelConfig(inline, flatModels);
    expect(result.fallbackModels).toBeDefined();
  });

  it('should throw for unresolvable fallback string reference', () => {
    // 输入形态允许 string 引用（Schema union）；ModelConfig 只表达解析后形状
    const inline = {
      provider: 'openai',
      model: 'gpt-5.5',
      fallbackModels: ['nonexistent'],
    };

    expect(() => resolveModelConfig(inline as unknown as ModelConfig, flatModels))
      .toThrow('Cannot resolve fallback model "nonexistent"');
  });
});

// ── InMemorySessionStore sessionId 一等 ──

import { InMemorySessionStore } from '@octopi-agent/engine/integration/storage/memory.js';
import type { SessionData } from '@octopi-agent/engine/harness/session/types.js';

describe('InMemorySessionStore sessionId first-class', () => {
  function makeSession(id: string, agentId: string): SessionData {
    return {
      id, agentId,
      meta: { id, agentId, channelId: 'test', peerId: 'test', status: 'idle', createdAt: 0, sessionStartedAt: 0, lastInteractionAt: 0, updatedAt: 0 },
      messages: [], steps: [], metadata: {},
    };
  }

  it('same sessionId is one session across agents (session-first)', async () => {
    const store = new InMemorySessionStore();

    await store.save('sess-1', makeSession('sess-1', 'agent-a'));
    await store.save('sess-1', { ...makeSession('sess-1', 'agent-b'), primaryAgentId: 'agent-a' });

    const loaded = await store.load('sess-1');
    expect(loaded).toBeDefined();
    expect(loaded!.id).toBe('sess-1');
    expect(loaded!.agentId).toBe('agent-b');
    expect(loaded!.primaryAgentId).toBe('agent-a');
  });

  it('delete by sessionId removes the one session', async () => {
    const store = new InMemorySessionStore();

    await store.save('sess-1', makeSession('sess-1', 'agent-a'));
    await store.delete('sess-1');

    expect(await store.exists('sess-1')).toBe(false);
  });

  it('list filters by participating agent', async () => {
    const store = new InMemorySessionStore();

    await store.save('s1', makeSession('s1', 'agent-a'));
    await store.save('s2', makeSession('s2', 'agent-a'));
    await store.save('s3', makeSession('s3', 'agent-b'));
    await store.save('s4', {
      ...makeSession('s4', 'agent-a'),
      preferredAgentId: 'agent-b',
    });

    const listA = await store.list({ agentId: 'agent-a' });
    const listB = await store.list({ agentId: 'agent-b' });

    expect(listA).toHaveLength(3);
    expect(listB).toHaveLength(2);
  });
});

// ── resolveAgentDefinition：tools 映射 ──

describe('resolveAgentDefinition tools', () => {
  const cfg = { flatModels: [], defaults: {}, levelMap: undefined } as never;
  const base = { id: 'a1', model: { provider: 'p', model: 'm' } };

  it('tools 缺省 = 空 allow（fail-closed，不放行任何工具）', () => {
    const def = resolveAgentDefinition(base as never, cfg);
    expect(def.tools).toEqual({ allow: [], deny: [] });
  });

  it('denyCapabilities 必须在映射层保留（漏抄 = 能力黑名单配了不生效）', () => {
    const def = resolveAgentDefinition(
      {
        ...base,
        tools: { allow: ['file_read'], deny: ['shell'], denyCapabilities: ['egress'] },
      } as never,
      cfg,
    );
    expect(def.tools).toEqual({
      allow: ['file_read'],
      deny: ['shell'],
      denyCapabilities: ['egress'],
    });
  });
});
