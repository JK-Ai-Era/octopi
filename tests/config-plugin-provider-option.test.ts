/**
 * resolvePluginProviderOption 出厂插件发现（P1 修复回归）：
 *
 * v0.136.27 出厂插件层落地后，`plugin: "deepseek"` 零配置（无 plugins.loadPaths）
 * 是 README 旗舰承诺；但库路径（buildFromConfigFile / octopi health / 无用户插件的
 * daemon）的发现短路写于出厂层之前——无 loadPaths 即跳过发现，零配置路由恒失败
 * （"plugin provider deepseek is not registered"）。修复：仅当无 loadPaths **且**
 * 无出厂插件目录时才跳过发现。
 */
import { describe, it, expect } from 'vitest';
import { resolvePluginProviderOption, type NormalizedHarnessConfig } from '../src/config.js';
import { createProviderFromConfig } from '@octopi-agent/engine/config.js';
import { factoryPluginsRoot } from '@octopi-agent/engine/harness/extension/plugin-ecosystem/plugins/loader.js';

/** 只读 config.plugins 的最小配置面 */
function configWithPlugins(plugins?: Record<string, unknown>): NormalizedHarnessConfig {
  return { plugins } as unknown as NormalizedHarnessConfig;
}

describe('resolvePluginProviderOption 出厂插件发现', () => {
  it('零 loadPaths 不再跳过发现：出厂插件目录存在时仍可解析 deepseek', async () => {
    const { resolvePluginProvider } = await resolvePluginProviderOption(configWithPlugins());
    if (factoryPluginsRoot() === null) {
      // 源码直跑布局（无 dist/plugins）：无出厂目录且无 loadPaths，跳过是正确行为
      expect(resolvePluginProvider).toBeUndefined();
      return;
    }
    expect(resolvePluginProvider).toBeTypeOf('function');
    expect(resolvePluginProvider!('deepseek')?.id).toBe('deepseek');
    expect(resolvePluginProvider!('openai-compat')?.id).toBe('openai-compat');
  });

  it('README 零配置旗舰示例端到端：plugin:"deepseek" 零 options 经库路径创建成功', async () => {
    if (factoryPluginsRoot() === null) return; // 同上，源码直跑无出厂目录
    const opt = await resolvePluginProviderOption(configWithPlugins());
    const provider = await createProviderFromConfig(
      'deepseek',
      {
        baseUrl: 'https://api.deepseek.com',
        apiKey: 'sk-test',
        plugin: 'deepseek',
        models: [{ id: 'deepseek-flash', reasoning: true, contextWindow: 131072 }],
      },
      opt,
    );
    expect(provider.name).toBe('deepseek');
    expect(typeof provider.chat).toBe('function');
  });

  it('deepseek 双分支：api=anthropic-messages 走标准形状（空家族），缺省走 openai-compat', async () => {
    if (factoryPluginsRoot() === null) return;
    const opt = await resolvePluginProviderOption(configWithPlugins());
    // anthropic 线：api+plugin 叠加 → AnthropicCompatProvider（空家族 = 标准 wire）
    const anth = await createProviderFromConfig(
      'deepseek-anthropic',
      {
        baseUrl: 'https://api.deepseek.com/anthropic',
        apiKey: 'sk-test',
        api: 'anthropic-messages',
        plugin: 'deepseek',
        models: [{ id: 'deepseek-v4-pro', reasoning: true }],
      },
      opt,
    );
    expect(anth.name).toBe('deepseek-anthropic');
    const anthWire = (anth as unknown as {
      wireBodyFor(r: { messages: unknown[]; thinkingLevel?: string; maxTokens: number }, mode: 'chat'): Record<string, unknown>;
    }).wireBodyFor({ messages: [], thinkingLevel: 'off', maxTokens: 4096 }, 'chat');
    // 标准 Anthropic off 形状（无家族方言）
    expect(anthWire).toMatchObject({ thinking: { type: 'disabled' } });
    expect((anth as unknown as { getThinkingLevels?: (m?: string) => string[] }).getThinkingLevels?.('deepseek-v4-pro'))
      .toEqual(['off', 'low', 'medium', 'high']);
    // openai 线（缺省 api）：OpenAICompatProvider 方言（off 显式关闭形状）
    const oai = await createProviderFromConfig(
      'deepseek',
      {
        baseUrl: 'https://api.deepseek.com',
        apiKey: 'sk-test',
        plugin: 'deepseek',
        models: [{ id: 'deepseek-flash', reasoning: true, contextWindow: 131072 }],
      },
      opt,
    );
    const oaiWire = (oai as unknown as {
      wireBodyFor(r: { messages: unknown[]; thinkingLevel?: string; maxTokens: number }, mode: 'chat'): Record<string, unknown>;
    }).wireBodyFor({ messages: [], thinkingLevel: 'off', maxTokens: 4096 }, 'chat');
    expect(oaiWire).toMatchObject({ thinking: { type: 'disabled' } });
    const lowWire = (oai as unknown as {
      wireBodyFor(r: { messages: unknown[]; thinkingLevel?: string; maxTokens: number }, mode: 'chat'): Record<string, unknown>;
    }).wireBodyFor({ messages: [], thinkingLevel: 'low', maxTokens: 4096 }, 'chat');
    expect(lowWire).toMatchObject({ thinking: { type: 'enabled' }, reasoning_effort: 'low' });
  });

  it('allowList 语义不回归：显式启用名单仍受尊重', async () => {
    if (factoryPluginsRoot() === null) return;
    const { resolvePluginProvider } = await resolvePluginProviderOption(
      configWithPlugins({ allowList: ['openai-compat'] }),
    );
    expect(resolvePluginProvider!('openai-compat')?.id).toBe('openai-compat');
    expect(resolvePluginProvider!('deepseek')).toBeUndefined();
  });
});
