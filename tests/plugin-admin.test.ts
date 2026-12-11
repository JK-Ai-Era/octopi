/**
 * plugin-admin — WebUI 插件管理面聚合（arch/plugin-management-webui.md §2）。
 *
 * 钉住：列表行投影（运行态/启停判定/贡献计数/反向引用归因/出厂标记）、
 * 诊断合并与全局伪 id 分流、详情脱敏（**fail-closed**：manifest 不可读全量打码）、
 * legacy 别名与 legacy `plugins.configs` 的 entries 命中。
 */
import { describe, it, expect } from 'vitest';
import {
  buildPluginAdminRows,
  buildPluginAdminDetail,
  redactSecrets,
  collectPluginReferences,
} from '../packages/gateway/src/gateway/plugin-admin.js';
// 类型与 plugin-admin 同 specifier（dist 解析），避免 src/dist 双类型身份
import type { LoadedPlugin, PluginDiagnostic } from '@octopi-agent/engine/harness/extension/plugin-ecosystem/plugins/loader.js';
import type { PluginManifest } from '@octopi-agent/engine/harness/extension/plugin-ecosystem/plugins/manifest.js';

function manifest(input: Partial<PluginManifest> & Pick<PluginManifest, 'id'>): PluginManifest {
  return {
    apiVersion: '1',
    version: '1.0.0',
    name: input.id,
    entry: './index.js',
    engine: { octopi: '>=0 <1' },
    configSchema: { type: 'object' },
    ...input,
  };
}

function loaded(m: PluginManifest, path = '/plugins/x'): LoadedPlugin {
  return {
    id: m.id,
    name: m.name,
    version: m.version,
    description: m.description,
    manifest: m,
    path,
    source: 'local',
    registered: true,
  } as unknown as LoadedPlugin;
}

const RAW_CONFIG = {
  models: { providers: { 'deepseek-main': { plugin: 'deepseek', api: 'openai-completions' } } },
  channels: [{ type: 'http' }, { plugin: 'feishu', apiKey: '${FEISHU_SECRET}' }],
  plugins: {
    entries: {
      'deepseek': { enabled: true, config: { token: 'plain-token', region: 'cn' }, hooks: { timeoutMs: 5000 } },
    },
  },
};

describe('buildPluginAdminRows', () => {
  it('注册插件行：元数据 + 启停判定 + 贡献计数 + 反向引用', () => {
    const m = manifest({
      id: 'deepseek',
      name: 'DeepSeek 方言',
      description: 'desc',
      secretOptions: ['token'],
      contributes: { providers: ['deepseek'], hooks: ['message_received', 'message_sent'] },
    });
    const { plugins, issues } = buildPluginAdminRows({
      loaded: [loaded(m)],
      diagnostics: [{ id: 'deepseek', status: 'registered', stage: 'publish', reason: 'registered', path: '/plugins/x' }],
      rawConfig: RAW_CONFIG,
      factoryRoot: null,
    });
    expect(issues).toEqual([]);
    expect(plugins).toHaveLength(1);
    const row = plugins[0]!;
    expect(row).toMatchObject({
      id: 'deepseek',
      name: 'DeepSeek 方言',
      version: '1.0.0',
      description: 'desc',
      source: { path: '/plugins/x', factory: false },
      enable: { enabled: true, decidedBy: 'entries' },
      runtime: { status: 'registered' },
      contributions: { providers: 1, tools: 0, commands: 0, hooks: 2, services: 0, channels: 0 },
      referencedBy: ['models.providers.deepseek-main'],
    });
  });

  it('出厂目录下的插件标记 factory=true', () => {
    const m = manifest({ id: 'openai-compat' });
    const { plugins } = buildPluginAdminRows({
      loaded: [loaded(m, '/app/dist/plugins/openai-compat')],
      diagnostics: [],
      rawConfig: {},
      factoryRoot: '/app/dist/plugins',
    });
    expect(plugins[0]!.source.factory).toBe(true);
  });

  it('禁用插件行：readManifest 回读补元数据；无回读时 name 回落 id 且贡献未知为 null', () => {
    const m = manifest({ id: 'acme', name: 'ACME', legacyPluginIds: ['acme-old'] });
    const diagnostic: PluginDiagnostic = {
      id: 'acme',
      status: 'disabled',
      stage: 'policy',
      reason: 'disabled by configuration or manifest default',
      path: '/plugins/acme',
    };
    const withRead = buildPluginAdminRows({
      loaded: [],
      diagnostics: [diagnostic],
      rawConfig: { plugins: { entries: { 'acme-old': { enabled: false } } } },
      factoryRoot: null,
      readManifest: () => m,
    });
    expect(withRead.plugins[0]).toMatchObject({
      name: 'ACME',
      runtime: { status: 'disabled', stage: 'policy' },
      enable: { enabled: false, decidedBy: 'entries' },
    });

    const withoutRead = buildPluginAdminRows({
      loaded: [],
      diagnostics: [diagnostic],
      rawConfig: {},
      factoryRoot: null,
    });
    expect(withoutRead.plugins[0]!.name).toBe('acme');
    // m4：manifest 不可读 = 贡献面未知（null），不是「声明为零」
    expect(withoutRead.plugins[0]!.contributions).toBeNull();
    expect(withRead.plugins[0]!.contributions).not.toBeNull();
  });

  it('全局伪 id 诊断（无 path）不进列表行，归入 issues；真插件同名（带 path）不误归', () => {
    const { plugins, issues } = buildPluginAdminRows({
      loaded: [],
      diagnostics: [
        { id: 'discovery', status: 'failed', stage: 'publish', reason: 'New discovery has no publishable plugins' },
        { id: 'unknown', status: 'failed', stage: 'publish', reason: 'boom' },
        // N4：'discovery' 是合法插件 id；真插件诊断带 path，必须进列表行
        { id: 'discovery', status: 'failed', stage: 'manifest', reason: 'bad manifest', path: '/plugins/discovery' },
      ],
      rawConfig: {},
      factoryRoot: null,
    });
    expect(issues).toHaveLength(2);
    expect(plugins).toHaveLength(1);
    expect(plugins[0]!.id).toBe('discovery');
    expect(plugins[0]!.source.path).toBe('/plugins/discovery');
  });

  it('M2：反向引用按贡献 id 归因到贡献所属插件（plugin 字段引用贡献 id，非插件 id）', () => {
    const m = manifest({
      id: 'acme-pack',
      contributes: { providers: ['acme-chat'], channels: ['acme-im'] },
    });
    const { plugins } = buildPluginAdminRows({
      loaded: [loaded(m)],
      diagnostics: [],
      rawConfig: {
        models: { providers: { main: { plugin: 'acme-chat' } } },
        channels: [{ plugin: 'acme-im' }],
      },
      factoryRoot: null,
    });
    expect(plugins[0]!.referencedBy).toEqual(['models.providers.main', 'channels[0]']);
  });

  it('m1：legacy plugins.configs 是纯业务配置——不隐式启用（回落 manifest 缺省，与 CFG013 语义一致）', () => {
    const m = manifest({ id: 'legacy-plugin' });
    const { plugins } = buildPluginAdminRows({
      loaded: [loaded(m)],
      diagnostics: [],
      rawConfig: { plugins: { configs: { 'legacy-plugin': { region: 'cn' } } } },
      factoryRoot: null,
    });
    // 迁移把 legacy 值整体包成 { config }：无 enabled 键 → 缺省 true，decidedBy='default'
    expect(plugins[0]!.enable).toMatchObject({ enabled: true, decidedBy: 'default' });
  });
});

describe('buildPluginAdminDetail', () => {
  const m = manifest({
    id: 'deepseek',
    name: 'DeepSeek 方言',
    secretOptions: ['token'],
    requiresPlugins: ['acme'],
    legacyPluginIds: ['deepseek-old'],
    contributes: { providers: ['deepseek'], commands: [{ name: 'ds', sessionOps: ['abort_run'] }] },
    engine: { octopi: '>=999 <1000' },
  });

  it('detail：doctor 注入渲染检查结果；未注入/失败 = null（不假 ok）', () => {
    const base = {
      loaded: [loaded(m)],
      diagnostics: [],
      rawConfig: {},
      factoryRoot: null,
    };
    const withDoctor = buildPluginAdminDetail(
      {
        ...base,
        runDoctor: () => ({
          id: 'deepseek',
          healthy: false,
          findings: [{ id: 'PLG003', severity: 'error', message: 'requires newer engine' }],
        }),
      },
      'deepseek',
    );
    expect(withDoctor!.doctor).toMatchObject({ healthy: false });
    expect(withDoctor!.doctor!.findings[0]!.id).toBe('PLG003');

    const withoutDoctor = buildPluginAdminDetail(base, 'deepseek');
    expect(withoutDoctor!.doctor).toBeNull();
  });

  it('secretOptions 脱敏、legacy 别名命中 entries、engine 兼容判定为真值', () => {
    const detail = buildPluginAdminDetail(
      {
        loaded: [loaded(m)],
        diagnostics: [],
        rawConfig: {
          plugins: {
            entries: {
              'deepseek-old': {
                enabled: true,
                config: { token: 'plain-token', region: 'cn' },
                hooks: { timeoutMs: 5000 },
              },
            },
          },
        },
        factoryRoot: null,
      },
      'deepseek',
    );
    expect(detail).toBeDefined();
    expect(detail!.entryConfig.key).toBe('deepseek-old');
    expect(detail!.entryConfig.values).toEqual({ token: '[redacted]', region: 'cn' });
    expect(detail!.secretOptions).toEqual(['token']);
    expect(detail!.hookPolicy).toEqual({ timeoutMs: 5000 });
    expect(detail!.requiresPlugins).toEqual(['acme']);
    expect(detail!.legacyPluginIds).toEqual(['deepseek-old']);
    // '>=999 <1000' 对当前 engine 版本必不兼容（判定非占位）
    expect(detail!.engine).toEqual({ octopi: '>=999 <1000', compatible: false });
    expect(detail!.contributes.commands).toEqual([{ name: 'ds', sessionOps: ['abort_run'] }]);
  });

  it('B1：manifest 不可读 → 密钥面未知 → 配置值全量打码（fail-closed，绝不明文回显）', () => {
    const detail = buildPluginAdminDetail(
      {
        loaded: [],
        diagnostics: [
          { id: 'acme', status: 'failed', stage: 'manifest', reason: 'bad manifest', path: '/plugins/acme' },
        ],
        rawConfig: {
          plugins: { entries: { acme: { config: { apiKey: 'sk-live-123', region: 'cn' } } } },
        },
        factoryRoot: null,
        readManifest: () => null,
      },
      'acme',
    );
    expect(detail).toBeDefined();
    expect(detail!.secretOptions).toBeNull();
    expect(detail!.entryConfig.values).toEqual({ apiKey: '[redacted]', region: '[redacted]' });
    expect(JSON.stringify(detail)).not.toContain('sk-live-123');
  });

  it('路径 id 可寻址详情（manifest 读失败行的 id 是目录路径）', () => {
    const detail = buildPluginAdminDetail(
      {
        loaded: [],
        diagnostics: [
          {
            id: '/Users/jk/plugins/broken',
            status: 'failed',
            stage: 'manifest',
            reason: 'bad manifest',
            path: '/Users/jk/plugins/broken',
          },
        ],
        rawConfig: {},
        factoryRoot: null,
        readManifest: () => null,
      },
      '/Users/jk/plugins/broken',
    );
    expect(detail).toBeDefined();
    expect(detail!.id).toBe('/Users/jk/plugins/broken');
  });

  it('m1：legacy plugins.configs 命中 entryConfig（entries 优先，configs 回落）', () => {
    const detail = buildPluginAdminDetail(
      {
        loaded: [loaded(m)],
        diagnostics: [],
        rawConfig: {
          plugins: { configs: { 'deepseek-old': { token: 'legacy-token', extra: 'e' } } },
        },
        factoryRoot: null,
      },
      'deepseek',
    );
    expect(detail!.entryConfig.key).toBe('deepseek-old');
    expect(detail!.entryConfig.values).toEqual({ token: '[redacted]', extra: 'e' });
  });

  it('未发现的 id 返回 undefined', () => {
    expect(
      buildPluginAdminDetail(
        { loaded: [], diagnostics: [], rawConfig: {}, factoryRoot: null },
        'nope',
      ),
    ).toBeUndefined();
  });
});

describe('redactSecrets / collectPluginReferences', () => {
  it('secret 键脱敏，非 secret 键原样；无值键不造值', () => {
    expect(redactSecrets({ token: 'x', region: 'cn', unset: undefined }, ['token'])).toEqual({
      token: '[redacted]',
      region: 'cn',
      unset: undefined,
    });
  });

  it('B1 fail-closed：secretOptions=null（密钥面未知）→ 全量打码', () => {
    expect(redactSecrets({ token: 'x', region: 'cn' }, null)).toEqual({
      token: '[redacted]',
      region: '[redacted]',
    });
  });

  it('引用收集覆盖 providers 与 channels 两处 plugin 字段（键 = 配置里的贡献 id）', () => {
    const refs = collectPluginReferences(RAW_CONFIG);
    expect(refs.get('deepseek')).toEqual(['models.providers.deepseek-main']);
    expect(refs.get('feishu')).toEqual(['channels[1]']);
    expect(refs.has('http')).toBe(false);
  });
});
