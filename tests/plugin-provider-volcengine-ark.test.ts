/**
 * volcengine-ark 出厂插件 + anthropic-compat 方言机制
 *
 * 火山方舟 Anthropic 协议端点的 thinking wire 适配。预设以 2026-12-02 实测为
 * 准（scratch/volcengine-ark-plugin/findings.md，探针打真实 /api/plan）：
 * - glm-5.x 始终思考：thinking.disabled → 400，effort none/minimal/low 均仍思考
 * - kimi-k3.x 接受 thinking.disabled 且真关（官方文档注「不使用 thinking 参数」是误导）
 * - deepseek-v4.x thinking.disabled 真关；effort:none 不真关（勿用作 off 形状）
 * - enabled + output_config.effort 组合三家族均接受
 */
import { describe, it, expect, vi } from 'vitest';
import {
  AnthropicCompatProvider,
  parseAnthropicCompatOptions,
} from '@octopi-agent/engine/plugin-sdk/anthropic-compat';
import type { PluginProviderFactoryContext } from '@octopi-agent/engine/plugin-sdk/api';
import type { ModelCapability } from '@octopi-agent/engine/config.js';
import type { LLMRequest, ModelProvider } from '@octopi-agent/core/interfaces/model-provider.js';

/** wire 测试缝（wireBodyFor 是公开方法，但不在 ModelProvider 接口上） */
type WireBuilder = {
  wireBodyFor(request: LLMRequest, mode: 'chat' | 'stream'): Record<string, unknown>;
};

function contextFor(
  models: Array<string | { name: string; reasoning?: boolean }>,
  api?: 'openai-completions' | 'anthropic-messages',
): PluginProviderFactoryContext {
  return {
    providerName: 'ark',
    baseUrl: api === 'openai-completions' ? 'https://ark.example.test/api/v3' : 'https://ark.example.test/api/plan',
    apiKey: 'k',
    models: models.map((m) => (typeof m === 'string' ? { name: m } : m)),
    ...(api === undefined ? {} : { api }),
    options: {},
  };
}

const req = (thinkingLevel?: LLMRequest['thinkingLevel']): LLMRequest => ({
  messages: [],
  ...(thinkingLevel === undefined ? {} : { thinkingLevel }),
});

/** 深/中/低三档片段（方舟形状） */
const arkLevels = {
  off: { thinking: { type: 'disabled' } },
  low: { thinking: { type: 'enabled' }, output_config: { effort: 'low' } },
  medium: { thinking: { type: 'enabled' }, output_config: { effort: 'high' } },
  high: { thinking: { type: 'enabled' }, output_config: { effort: 'max' } },
};

describe('parseAnthropicCompatOptions（方言选项校验）', () => {
  it('合法选项解析通过；unexpressible 缺省不注入', () => {
    const parsed = parseAnthropicCompatOptions({
      families: [{ match: '^deepseek', thinking: { values: arkLevels } }],
    });
    expect(parsed.families).toHaveLength(1);
    expect(parsed.families[0].match).toBe('^deepseek');
    expect(parsed.families[0].thinking.values.off).toEqual({ thinking: { type: 'disabled' } });
    expect(parsed.unexpressible).toBeUndefined();
  });

  it('fail-loud：families 非数组 / match 非法 / 未知档位 / 非法策略均拒绝；空数组合法（标准形状回落）', () => {
    // 空数组 = 无家族方言，全部走内置标准形状（DeepSeek anthropic 线形态）
    expect(parseAnthropicCompatOptions({ families: [] }).families).toEqual([]);
    expect(parseAnthropicCompatOptions({}).families).toEqual([]);
    expect(() => parseAnthropicCompatOptions({ families: 'nope' as never })).toThrow(/must be an array/);
    expect(() => parseAnthropicCompatOptions({ families: [{ match: '[', thinking: { values: {} } }] })).toThrow(/valid regex/);
    expect(() =>
      parseAnthropicCompatOptions({ families: [{ match: '^x', thinking: { values: { ultra: {} } } }] }),
    ).toThrow(/unknown level/);
    expect(() =>
      parseAnthropicCompatOptions({
        families: [{ match: '^x', thinking: { values: { low: {} }, unexpressible: 'silent' } }],
      }),
    ).toThrow(/clamp-lowest\|throw/);
    expect(() => parseAnthropicCompatOptions({ families: [{ match: '^x', thinking: { values: {} } }], unexpressible: 'nope' }))
      .toThrow(/options.unexpressible/);
  });
});

describe('AnthropicCompatProvider（方言 wire 映射）', () => {
  it('协议族守卫：api=openai-completions 构造 fail-loud（机制只适配 anthropic-messages）', () => {
    expect(
      () =>
        new AnthropicCompatProvider(
          contextFor([{ name: 'deepseek-v4.1-flash' }], 'openai-completions'),
          parseAnthropicCompatOptions({ families: [{ match: '^deepseek', thinking: { values: arkLevels } }] }),
        ),
    ).toThrow(/not an Anthropic-protocol endpoint/);
  });

  it('档位→方言片段；undefined 不管理；off 发显式关闭形状', () => {
    const p = new AnthropicCompatProvider(
      contextFor([{ name: 'deepseek-v4.1-flash', reasoning: true }]),
      parseAnthropicCompatOptions({ families: [{ match: '^deepseek', thinking: { values: arkLevels } }] }),
    );
    const body = (level?: LLMRequest['thinkingLevel']) => p.wireBodyFor(req(level), 'chat');
    expect(body('off')).toMatchObject({ thinking: { type: 'disabled' } });
    expect(body('low')).toMatchObject({ thinking: { type: 'enabled' }, output_config: { effort: 'low' } });
    expect(body('medium')).toMatchObject({ output_config: { effort: 'high' } });
    expect(body('high')).toMatchObject({ output_config: { effort: 'max' } });
    expect(body()).not.toHaveProperty('thinking');
    expect(body()).not.toHaveProperty('output_config');
    // 方言片段不携带 budget_tokens（方舟 thinking 形状只有 type）
    expect(body('low').thinking).not.toHaveProperty('budget_tokens');
  });

  it('off 形状按家族知识发送，不受未声明影响；reasoning:false 模型不发送', () => {
    const p = new AnthropicCompatProvider(
      contextFor([{ name: 'deepseek-v4.1-flash' }]),
      parseAnthropicCompatOptions({ families: [{ match: '^deepseek', thinking: { values: arkLevels } }] }),
    );
    // 未声明 reasoning：家族形状已对端点验证，照发 off 形状
    expect(p.wireBodyFor(req('off'), 'chat')).toMatchObject({ thinking: { type: 'disabled' } });
    // 显式声明无推理：off 平凡满足，不发送
    const plain = new AnthropicCompatProvider(
      contextFor([{ name: 'deepseek-v4.1-flash', reasoning: false }]),
      parseAnthropicCompatOptions({ families: [{ match: '^deepseek', thinking: { values: arkLevels } }] }),
    );
    expect(plain.wireBodyFor(req('off'), 'chat')).not.toHaveProperty('thinking');
  });

  it('reasoning:false 模型拒绝任何思考档位（与标准形状同语义）', () => {
    const p = new AnthropicCompatProvider(
      contextFor([{ name: 'deepseek-v4.1-flash', reasoning: false }]),
      parseAnthropicCompatOptions({ families: [{ match: '^deepseek', thinking: { values: arkLevels } }] }),
    );
    expect(() => p.wireBodyFor(req('low'), 'chat')).toThrow(/no reasoning support/);
  });

  it('不可表达档位：clamp-lowest 显式降档（告警去重）；throw fail-loud', () => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    try {
      const clamp = new AnthropicCompatProvider(
        contextFor([{ name: 'glm-5.3', reasoning: true }]),
        parseAnthropicCompatOptions({
          families: [{ match: '^glm', thinking: { values: { low: arkLevels.low, high: arkLevels.high } } }],
        }),
      );
      expect(clamp.wireBodyFor(req('off'), 'chat')).toMatchObject({ output_config: { effort: 'low' } });
      expect(clamp.wireBodyFor(req('off'), 'chat')).toMatchObject({ output_config: { effort: 'low' } });
      // (model, level) 告警去重
      expect(warn).toHaveBeenCalledTimes(1);
      expect(warn.mock.calls[0][0]).toMatch(/degraded explicitly to "low"/);

      const strict = new AnthropicCompatProvider(
        contextFor([{ name: 'glm-5.3', reasoning: true }]),
        parseAnthropicCompatOptions({
          families: [{ match: '^glm', thinking: { values: { low: arkLevels.low }, unexpressible: 'throw' } }],
        }),
      );
      expect(() => strict.wireBodyFor(req('off'), 'chat')).toThrow(/not expressible on model "glm-5.3"/);
    } finally {
      warn.mockRestore();
    }
  });

  it('getThinkingLevels 按模型取可表达集；无匹配家族退回标准全四档；不传模型名取并集', () => {
    const p = new AnthropicCompatProvider(
      contextFor([{ name: 'deepseek-v4.1-flash', reasoning: true }, { name: 'glm-5.3', reasoning: true }]),
      parseAnthropicCompatOptions({
        families: [
          { match: '^deepseek', thinking: { values: arkLevels } },
          { match: '^glm', thinking: { values: { low: arkLevels.low, medium: arkLevels.medium, high: arkLevels.high } } },
        ],
      }),
    );
    expect(p.getThinkingLevels('deepseek-v4.1-flash')).toEqual(['off', 'low', 'medium', 'high']);
    expect(p.getThinkingLevels('glm-5.3')).toEqual(['low', 'medium', 'high']);
    expect(p.getThinkingLevels('unknown-model')).toEqual(['off', 'low', 'medium', 'high']);
    expect(p.getThinkingLevels()).toEqual(['off', 'low', 'medium', 'high']);
  });

  it('无匹配家族退回标准 Anthropic 形状（enabled+budget_tokens / disabled）', () => {
    const p = new AnthropicCompatProvider(
      contextFor([{ name: 'other-model', reasoning: true }]),
      parseAnthCompatOptionsSafe(),
    );
    expect(p.wireBodyFor({ ...req('low'), maxTokens: 4096 }, 'chat'))
      .toMatchObject({ thinking: { type: 'enabled', budget_tokens: 2048 } });
    expect(p.wireBodyFor(req('off'), 'chat')).toMatchObject({ thinking: { type: 'disabled' } });
  });

  it('getThinkingLevels 只报方言可表达集（reasoning=false 的 [] 由 resolver 合成层裁剪）', () => {
    const p = new AnthropicCompatProvider(
      contextFor([{ name: 'glm-5.3', reasoning: true }]),
      parseAnthropicCompatOptions({
        families: [{ match: '^glm', thinking: { values: { low: arkLevels.low } } }],
      }),
    );
    // 机制层返回方言集合；reasoning=false 的 [] 由 composeThinkingLevels 裁剪（thinking-level.test.ts 已覆盖）
    expect(p.getThinkingLevels('glm-5.3')).toEqual(['low']);
  });
});

/** 方言表存在但不匹配目标模型 → 标准形状回退的配置 */
function parseAnthCompatOptionsSafe() {
  return parseAnthropicCompatOptions({ families: [{ match: '^deepseek', thinking: { values: arkLevels } }] });
}

describe('plugins/volcengine-ark 出厂预设（实测方言矩阵）', () => {
  async function arkProvider(
    models: ModelCapability[],
    api?: 'openai-completions' | 'anthropic-messages',
  ): Promise<(ModelProvider & WireBuilder) | null> {
    const { resolvePluginProviderOption } = await import('../src/config.js');
    const { createProviderFromConfig } = await import('@octopi-agent/engine/config.js');
    const { factoryPluginsRoot } = await import(
      '@octopi-agent/engine/harness/extension/plugin-ecosystem/plugins/loader.js'
    );
    if (factoryPluginsRoot() === null) return null; // 源码直跑无出厂目录
    const opt = await resolvePluginProviderOption({ plugins: undefined } as never);
    return (await createProviderFromConfig(
      'volcengine-ark',
      {
        baseUrl: api === 'openai-completions' ? 'https://ark.cn-beijing.volces.com/api/v3' : 'https://ark.cn-beijing.volces.com/api/plan',
        apiKey: 'ark-test',
        ...(api === undefined ? {} : { api }),
        plugin: 'volcengine-ark',
        models,
      },
      opt,
    )) as ModelProvider & WireBuilder;
  }

  it('deepseek 家族：off=thinking.disabled；档位带 low/high/max', async () => {
    const p = await arkProvider([{ id: 'deepseek-v4.1-flash', reasoning: true }]);
    if (!p) return;
    expect(p.name).toBe('volcengine-ark');
    const body = p.wireBodyFor({ messages: [], thinkingLevel: 'off', maxTokens: 4096 }, 'chat');
    expect(body).toMatchObject({ thinking: { type: 'disabled' } });
    expect(p.wireBodyFor({ messages: [], thinkingLevel: 'low', maxTokens: 4096 }, 'chat'))
      .toMatchObject({ output_config: { effort: 'low' } });
    expect(p.wireBodyFor({ messages: [], thinkingLevel: 'medium', maxTokens: 4096 }, 'chat'))
      .toMatchObject({ output_config: { effort: 'high' } });
    expect(p.wireBodyFor({ messages: [], thinkingLevel: 'high', maxTokens: 4096 }, 'chat'))
      .toMatchObject({ output_config: { effort: 'max' } });
  });

  it('kimi 家族：off=thinking.disabled（实测可用，文档误导）', async () => {
    const p = await arkProvider([{ id: 'kimi-k3.1-pro', reasoning: true }]);
    if (!p) return;
    expect(p.wireBodyFor({ messages: [], thinkingLevel: 'off', maxTokens: 4096 }, 'chat'))
      .toMatchObject({ thinking: { type: 'disabled' } });
  });

  it('glm 家族：off 不可表达 → 显式降档 low（不发 disabled，杜绝 400）', async () => {
    const p = await arkProvider([{ id: 'glm-5.3', reasoning: true }]);
    if (!p) return;
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    try {
      const body = p.wireBodyFor({ messages: [], thinkingLevel: 'off', maxTokens: 4096 }, 'chat');
      expect(body).not.toMatchObject({ thinking: { type: 'disabled' } });
      expect(body).toMatchObject({ thinking: { type: 'enabled' }, output_config: { effort: 'low' } });
    } finally {
      warn.mockRestore();
    }
  });

  it('可表达集随模型走：glm 无 off，deepseek 全四档', async () => {
    const p = await arkProvider([
      { id: 'deepseek-v4.1-flash', reasoning: true },
      { id: 'glm-5.3', reasoning: true },
    ]);
    if (!p) return;
    expect(p.getThinkingLevels!('deepseek-v4.1-flash')).toEqual(['off', 'low', 'medium', 'high']);
    expect(p.getThinkingLevels!('glm-5.3')).toEqual(['low', 'medium', 'high']);
    expect(p.getThinkingLevels!('kimi-k3.1-pro')).toEqual(['off', 'low', 'medium', 'high']);
  });

  it('api+plugin 叠加：openai-completions 线走 openai-compat（thinking+output_config 片段、off 不发形状）', async () => {
    const p = await arkProvider([{ id: 'deepseek-v4.1-flash', reasoning: true }], 'openai-completions');
    if (!p) return;
    const body = p.wireBodyFor({ messages: [], thinkingLevel: 'low', maxTokens: 4096 }, 'chat');
    expect(body).toMatchObject({ thinking: { type: 'enabled' }, output_config: { effort: 'low' } });
    // openai 线上 off 不发任何思考形状（glm 家族 disabled 会 400；vendor default 生效）
    const offBody = p.wireBodyFor({ messages: [], thinkingLevel: 'off', maxTokens: 4096 }, 'chat');
    expect(offBody).not.toHaveProperty('thinking');
    expect(offBody).not.toHaveProperty('output_config');
  });

  it('api+plugin 叠加：anthropic-messages 线与无 api（缺省 anthropic）行为一致', async () => {
    const withApi = await arkProvider([{ id: 'deepseek-v4.1-flash', reasoning: true }], 'anthropic-messages');
    const noApi = await arkProvider([{ id: 'deepseek-v4.1-flash', reasoning: true }]);
    if (!withApi || !noApi) return;
    const body = withApi.wireBodyFor({ messages: [], thinkingLevel: 'off', maxTokens: 4096 }, 'chat');
    expect(body).toMatchObject({ thinking: { type: 'disabled' } });
    expect(noApi.wireBodyFor({ messages: [], thinkingLevel: 'off', maxTokens: 4096 }, 'chat'))
      .toMatchObject({ thinking: { type: 'disabled' } });
  });

  it('注册记录声明 defaultApi: anthropic-messages（探测/发现按缺省协议族判别的依据）', async () => {
    const { factoryPluginsRoot } = await import(
      '@octopi-agent/engine/harness/extension/plugin-ecosystem/plugins/loader.js'
    );
    if (factoryPluginsRoot() === null) return; // 源码直跑无出厂目录
    const { resolvePluginProviderOption } = await import('../src/config.js');
    const { resolvePluginProvider } = await resolvePluginProviderOption({ plugins: undefined } as never);
    expect(resolvePluginProvider!('volcengine-ark')?.defaultApi).toBe('anthropic-messages');
    expect(resolvePluginProvider!('deepseek')?.defaultApi).toBe('openai-completions');
  });
});
