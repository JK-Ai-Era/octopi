/**
 * 插件 provider「跳过 + 归因」契约（arch/plugin-system-v1.md §P5「插件缺失处置拍板」）。
 *
 * 钉住红线：
 * - 「适配插件未注册」是**唯一**可跳过的构造失败（typed PluginProviderUnavailableError）；
 * - 跳过 = 爆炸半径收口：一个坏引用不再炸整张 provider map（其余条目照常加载）；
 * - 无收集器时 fail-closed 兜底照旧抛错（防调用方漏接线退化成误导性 unknown provider）；
 * - 插件工厂抛错等其他失败维持 fail-closed，绝不吞；
 * - 模型绑定解析到被跳过条目 → 归因报错（点名适配插件），绝不报误导性 "unknown provider"；
 * - 真未知 provider 的报错保持原样。
 */
import { describe, it, expect } from 'vitest';
import {
  createProviderFromConfig,
  isPluginProviderUnavailable,
  PluginProviderUnavailableError,
  type ModelProviderConfig,
} from '@octopi-agent/engine/config.js';
import {
  resolveProviders,
  buildFromConfig,
} from '@octopi-agent/engine/harness/agent/config-bridge.js';
import {
  buildPluginAdminRows,
  buildProviderPluginStates,
} from '../packages/gateway/src/gateway/plugin-admin.js';

const pluginCfg = (plugin: string): ModelProviderConfig => ({
  baseUrl: 'http://127.0.0.1:1',
  apiKey: '',
  plugin,
  models: [{ id: 'm', name: 'm' }],
});

const builtinCfg: ModelProviderConfig = {
  baseUrl: 'http://127.0.0.1:1',
  apiKey: '',
  api: 'openai-completions',
  models: [{ id: 'm', name: 'm' }],
};

describe('PluginProviderUnavailableError（typed 跳过判据）', () => {
  it('插件 provider 未注册 → typed 错误携带 provider 名与贡献 id', async () => {
    const err = await createProviderFromConfig('dp', pluginCfg('deepseek'), {
      resolvePluginProvider: () => undefined,
    }).then(
      () => null,
      (e: unknown) => e,
    );
    expect(err).toBeInstanceOf(PluginProviderUnavailableError);
    const typed = err as PluginProviderUnavailableError;
    expect(typed.providerName).toBe('dp');
    expect(typed.pluginRef).toBe('deepseek');
    expect(isPluginProviderUnavailable(typed)).toBe(true);
    expect(isPluginProviderUnavailable(new Error('other'))).toBe(false);
  });
});

describe('resolveProviders 跳过语义', () => {
  it('跳过 + 记录：坏引用不炸其余条目（爆炸半径收口）', async () => {
    const skipped = new Map<string, PluginProviderUnavailableError>();
    const providers = await resolveProviders(
      {
        models: { providers: { dp: pluginCfg('deepseek'), good: builtinCfg } },
      } as never,
      { resolvePluginProvider: () => undefined, skippedProviders: skipped },
    );
    expect([...providers.keys()]).toEqual(['good']);
    expect(skipped.get('dp')?.pluginRef).toBe('deepseek');
  });

  it('无收集器 fail-closed 兜底：照旧抛 typed 错误（防漏接线误导）', async () => {
    await expect(
      resolveProviders({ models: { providers: { dp: pluginCfg('deepseek') } } } as never, {
        resolvePluginProvider: () => undefined,
      }),
    ).rejects.toBeInstanceOf(PluginProviderUnavailableError);
  });

  it('其他插件构造失败不跳过（fail-closed 不得演变成通用吞错）', async () => {
    const skipped = new Map<string, PluginProviderUnavailableError>();
    await expect(
      resolveProviders({ models: { providers: { dp: pluginCfg('deepseek') } } } as never, {
        resolvePluginProvider: () =>
          ({ factory: async () => { throw new Error('factory boom'); } }) as never,
        skippedProviders: skipped,
      }),
    ).rejects.toThrow('factory boom');
    expect(skipped.size).toBe(0);
  });
});

describe('模型绑定归因（use 时报真实原因）', () => {
  it('绑定到被跳过 provider → 归因到适配插件，不报 unknown provider', async () => {
    const err = await buildFromConfig(
      {
        models: { providers: { dp: pluginCfg('deepseek') } },
        agents: [{ id: 'a1', model: { provider: 'dp', model: 'm' } }],
      } as never,
      { delegation: false, resolvePluginProvider: () => undefined },
    ).then(
      () => null,
      (e: unknown) => e,
    );
    const message = err instanceof Error ? err.message : String(err);
    expect(message).toContain('adaptation plugin "deepseek" is not registered');
    expect(message).not.toContain('unknown provider');
  });

  it('真未知 provider 保持原报错（归因只对跳过记录生效）', async () => {
    const err = await buildFromConfig(
      {
        models: { providers: { good: builtinCfg } },
        agents: [{ id: 'a1', model: { provider: 'ghost', model: 'm' } }],
      } as never,
      { delegation: false },
    ).then(
      () => null,
      (e: unknown) => e,
    );
    const message = err instanceof Error ? err.message : String(err);
    expect(message).toContain('references unknown provider "ghost"');
    expect(message).not.toContain('adaptation plugin');
  });

  it('批量构建全量语义保留：无 onlyAgents 时一坏绑定整包 fail-fast（归因到适配插件）', async () => {
    // 全量构建维持整包 fail-fast（有意选择）；调用方要收窄就用 onlyAgents（下一用例）
    const err = await buildFromConfig(
      {
        models: { providers: { dp: pluginCfg('deepseek'), good: builtinCfg } },
        agents: [
          { id: 'healthy', model: { provider: 'good', model: 'm' } },
          { id: 'broken', model: { provider: 'dp', model: 'm' } },
        ],
      } as never,
      { delegation: false, resolvePluginProvider: () => undefined },
    ).then(
      () => null,
      (e: unknown) => e,
    );
    const message = err instanceof Error ? err.message : String(err);
    expect(message).toContain('adaptation plugin "deepseek" is not registered');
    expect(message).not.toContain('unknown provider');
  });

  it('B2 拍板「只构所需 agent」：onlyAgents 收窄后坏绑定的无关 agent 不拖垮目标', async () => {
    // CLI `octopi run --agent X` 即走此路径（buildFromConfigFile 转发 onlyAgents）；
    // 委派目标经 ensureAgent 惰性挂载按需补建（挂载失败收口 build_failed，只砸那一次委派）
    const agents = await buildFromConfig(
      {
        models: { providers: { dp: pluginCfg('deepseek'), good: builtinCfg } },
        agents: [
          { id: 'healthy', model: { provider: 'good', model: 'm' } },
          { id: 'broken', model: { provider: 'dp', model: 'm' } },
        ],
      } as never,
      { delegation: false, resolvePluginProvider: () => undefined, onlyAgents: ['healthy'] },
    );
    expect(Array.from(agents.keys())).toEqual(['healthy']);
  });
});

describe('buildProviderPluginStates（配置页警告数据源）', () => {
  // 评审 M1：rows 必须由真实 buildPluginAdminRows 产出——归因标签拼写契约
  // （`models.providers.<key>`）改一处拼写时，手写 rows 的测试仍会全绿而 UI 静默全变
  // not-installed；真实链路让拼写契约成为被测对象。
  const mkManifest = (id: string, providers: string[]): Record<string, unknown> => ({
    apiVersion: '1',
    id,
    version: '1.0.0',
    name: id,
    entry: './index.js',
    engine: { octopi: '>=0 <1' },
    configSchema: { type: 'object' },
    contributes: { providers },
  });
  const loadedFixture = (id: string, providers: string[], path: string): unknown => ({
    id,
    name: id,
    version: '1.0.0',
    path,
    manifest: mkManifest(id, providers),
    definition: {},
    source: 'local',
    registered: true,
  });

  const rawConfig = {
    // blockList 路径（判定来源/原因与 diagnostics 的 policy/blocklisted 故事一致）
    plugins: { blockList: ['deepseek'] },
    models: {
      providers: {
        dp: { plugin: 'deepseek' }, // 禁用 owner（diagnostics 行）
        ok: { plugin: 'ds-api' }, // enabled + 已注册（贡献 id 归因）
        badref: { plugin: 'dsx' }, // 评审 M2：误把插件 id 作贡献 id → 运行时解析不到
        fp: { plugin: 'broken' }, // 加载失败 owner
        np: { plugin: 'ghost' }, // 无归因
        plain: { api: 'openai-completions' }, // 无 plugin 键
      },
    },
  };
  const rows = buildPluginAdminRows({
    loaded: [loadedFixture('dsx', ['ds-api'], '/plugins/dsx')],
    diagnostics: [
      { id: 'deepseek', status: 'disabled', stage: 'policy', reason: 'blocklisted', path: '/plugins/deepseek' },
      { id: 'broken', status: 'failed', stage: 'manifest', reason: 'Plugin manifest is not valid JSON', path: '/plugins/broken' },
    ],
    rawConfig,
    factoryRoot: '/factory',
    readManifest: (p: string) =>
      p === '/plugins/deepseek' ? (mkManifest('deepseek', ['deepseek']) as never) : null,
  } as never).plugins;
  // 运行时注册单源判据：本例仅贡献 id 'ds-api' 真正注册（镜像 manager 严格贡献 id 匹配）
  const isRegistered = (ref: string): boolean => ref === 'ds-api';

  it('三态 + 诚实缺失 + 注册证据（disabled/failed/enabled/not-installed）', () => {
    const states = buildProviderPluginStates(rawConfig as never, rows, isRegistered);
    // 禁用 owner（真实归因：config ref → diagnostics 行）
    expect(states.dp).toMatchObject({ state: 'disabled', pluginId: 'deepseek', reason: 'blocklisted' });
    // 加载失败 owner
    expect(states.fp).toMatchObject({ state: 'failed', pluginId: 'broken' });
    // enabled 且运行时确有注册（贡献 id 归因）
    expect(states.ok).toMatchObject({ state: 'enabled', pluginId: 'dsx' });
    // 评审 M2：归因命中（插件 id 拼写）但运行时解析不到 → 不假绿，如实 not-installed + 精确原因
    expect(states.badref).toMatchObject({ state: 'not-installed', pluginId: 'dsx' });
    expect(states.badref?.reason).toContain('provides no provider contribution');
    // 无任何插件可归因 → 诚实缺失
    expect(states.np).toEqual({ ref: 'ghost', state: 'not-installed' });
    // 无 plugin 键不入表
    expect(states.plain).toBeUndefined();
  });
});
