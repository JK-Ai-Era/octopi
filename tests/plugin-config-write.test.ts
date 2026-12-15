/**
 * ConfigApplyService.setPluginEnabled（P2；arch/plugin-management-webui.md §2）：
 * 写 `entries[id].enabled` —— 单次 write 合并（保留 config/hooks）、恒 restart-required
 * （安全字段不热应用）、**不重锚**（保留配置漂移逼重启 + 宿主确认，对齐 resetRuntimeConfig
 * 对顶层安全段的既有语义）、未知/路径 id 拒绝。
 */
import { describe, it, expect } from 'vitest';
import { ConfigApplyService } from '../packages/gateway/src/gateway/config-apply.js';
import type { ConfigAuditEntry } from '../packages/gateway/src/gateway/config-apply.js';
import type { ConfigAdminPort } from '@octopi-agent/engine/config-admin/port.js';
import type { Gateway } from '@octopi-agent/gateway/gateway/gateway.js';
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
    manifest: m,
    path,
    source: 'local',
    registered: true,
  } as unknown as LoadedPlugin;
}

function stubAdmin(raw: Record<string, unknown>): ConfigAdminPort {
  return {
    read: () => ({ raw: structuredClone(raw), hash: 'h1' }),
    write: (
      mutator: (r: Record<string, unknown>) => void,
      expectedHash?: string,
    ) => {
      if (expectedHash !== undefined && expectedHash !== 'h1') {
        throw new Error(`conflict: expected h1, got ${expectedHash}`);
      }
      const next = structuredClone(raw);
      mutator(next);
      for (const key of Object.keys(raw)) delete raw[key];
      Object.assign(raw, next);
      return Promise.resolve({ hash: 'h2', backupPath: '/tmp/backup.json', warnings: [] });
    },
    validateWriteScope: () => ({ ok: true, errors: [] }),
    listBackups: () => [],
  } as unknown as ConfigAdminPort;
}

function makeService(
  raw: Record<string, unknown>,
  audits: ConfigAuditEntry[],
  opts: { manifest?: PluginManifest; diagnostics?: PluginDiagnostic[] } = {},
): ConfigApplyService {
  const gateway = {
    getPluginManager: () => ({
      getAllPlugins: () => [loaded(opts.manifest ?? manifest({ id: 'deepseek' }))],
      getDiagnostics: () => opts.diagnostics ?? [],
    }),
  };
  return new ConfigApplyService({
    gateway: gateway as unknown as Gateway,
    configAdmin: stubAdmin(raw),
    providerFactory: () => Promise.reject(new Error('unused in this test')),
    auditSink: (entry: ConfigAuditEntry) => {
      audits.push(entry);
    },
  } as unknown as ConstructorParameters<typeof ConfigApplyService>[0]);
}

describe('setPluginEnabled（写盘恒 restart-required）', () => {
  it('写 entries[id].enabled 并保留既有 config/hooks；结果 applied=restart-required', async () => {
    const raw: Record<string, unknown> = {
      plugins: {
        entries: { deepseek: { enabled: true, config: { region: 'cn' }, hooks: { timeoutMs: 5000 } } },
      },
    };
    const audits: ConfigAuditEntry[] = [];
    const result = await makeService(raw, audits).setPluginEnabled('deepseek', false, 'h1');
    expect(result).toMatchObject({ hash: 'h2', applied: 'restart-required', backupPath: '/tmp/backup.json' });
    expect((raw.plugins as Record<string, unknown>).entries).toEqual({
      deepseek: { enabled: false, config: { region: 'cn' }, hooks: { timeoutMs: 5000 } },
    });
  });

  it('无 entries 条目时创建 { enabled }；不隐式携带业务配置', async () => {
    const raw: Record<string, unknown> = {};
    await makeService(raw, []).setPluginEnabled('deepseek', true, 'h1');
    expect((raw.plugins as Record<string, unknown>).entries).toEqual({ deepseek: { enabled: true } });
  });

  it('未知 id / 路径 id 拒绝（防错拼写写垃圾条目；manifest 读失败行不可启停）', async () => {
    const service = makeService({}, []);
    await expect(service.setPluginEnabled('nope', true, 'h1')).rejects.toThrow(/not found in current discovery/);
    await expect(
      service.setPluginEnabled('/Users/jk/plugins/broken', true, 'h1'),
    ).rejects.toThrow(/path id/);
  });

  it('不重锚安全指纹（无 config.reattest）：保留漂移态逼重启 + 宿主确认', async () => {
    const raw: Record<string, unknown> = {};
    const audits: ConfigAuditEntry[] = [];
    await makeService(raw, audits).setPluginEnabled('deepseek', false, 'h1');
    expect(audits.map((entry) => entry.action)).toEqual(['plugin.disable']);
  });
});

describe('setPluginConfig（合并语义写盘，P2b）', () => {
  it('patch 逐键 upsert + unset 显式删键；enabled/hooks 结构保留', async () => {
    const raw: Record<string, unknown> = {
      plugins: {
        entries: {
          deepseek: { enabled: true, config: { a: 1, b: 'x', c: true }, hooks: { timeoutMs: 5000 } },
        },
      },
    };
    const result = await makeService(raw, []).setPluginConfig(
      'deepseek',
      { b: 'y', d: 2 },
      ['c'],
      'h1',
    );
    expect(result).toMatchObject({ applied: 'restart-required', hash: 'h2' });
    expect((raw.plugins as Record<string, unknown>).entries).toEqual({
      deepseek: { enabled: true, config: { a: 1, b: 'y', d: 2 }, hooks: { timeoutMs: 5000 } },
    });
  });

  it("B1 延伸：'[redacted]' 占位值拒收（防 UI 脱敏占位落盘覆盖真 secret）", async () => {
    const service = makeService({}, []);
    await expect(service.setPluginConfig('deepseek', { token: '[redacted]' }, [], 'h1')).rejects.toThrow(
      /redacted/,
    );
    // 深扫：嵌套对象里的占位同样拒收
    await expect(
      service.setPluginConfig('deepseek', { nested: { t: '[redacted]' } }, [], 'h1'),
    ).rejects.toThrow(/redacted/);
  });

  it('同键 patch+unset 冲突显式报错（不静默裁决）', async () => {
    await expect(
      makeService({}, []).setPluginConfig('deepseek', { a: 1 }, ['a'], 'h1'),
    ).rejects.toThrow(/both patched and unset/);
  });

  it('manifest configSchema 校验失败拒写（Ajv 错误透传）', async () => {
    const strict = manifest({
      id: 'deepseek',
      configSchema: { type: 'object', properties: { port: { type: 'number' } } },
    });
    await expect(
      makeService({}, [], { manifest: strict }).setPluginConfig('deepseek', { port: 'abc' }, [], 'h1'),
    ).rejects.toThrow(/config validation failed/);
  });

  it('两层校验语义（arch §3）：插件级=默认值层 partial——免顶层 required 但 provided 键仍全量校验', async () => {
    // required 住实例级：插件级空配置不再炸（feishu appId 事故回归钉）
    const layered = manifest({
      id: 'feishu',
      // channel 贡献 → configSchema 描述实例级 options，插件级=默认值层（partial 裁决依据）
      contributes: { channels: ['feishu'] },
      configSchema: {
        type: 'object',
        properties: {
          appId: { type: 'string', minLength: 1 },
          policy: {
            type: 'object',
            properties: { dmMode: { type: 'string', enum: ['open', 'allowlist', 'disabled'] } },
            required: ['dmMode'],
            additionalProperties: false,
          },
        },
        required: ['appId'],
        additionalProperties: false,
      },
    });
    const service = makeService({}, [], { manifest: layered });
    // partial：顶层 required 不施——不带 appId 也能写默认值层
    await expect(
      service.setPluginConfig('feishu', { policy: { dmMode: 'open' } }, [], 'h1'),
    ).resolves.toMatchObject({ applied: 'restart-required' });
    // provided 键不放水：类型/enum/嵌套 required/未知键仍拒
    await expect(service.setPluginConfig('feishu', { appId: 42 }, [], 'h1')).rejects.toThrow(
      /config validation failed/,
    );
    await expect(
      service.setPluginConfig('feishu', { policy: { dmMode: 'yolo' } }, [], 'h1'),
    ).rejects.toThrow(/config validation failed/);
    await expect(
      service.setPluginConfig('feishu', { policy: {} }, [], 'h1'),
    ).rejects.toThrow(/config validation failed/);
    await expect(service.setPluginConfig('feishu', { bogus: 1 }, [], 'h1')).rejects.toThrow(
      /config validation failed/,
    );
  });

  it('manifest 不可读（禁用行 + 盘上无 manifest）拒绝写（fail-closed，不盲写）', async () => {
    const broken: PluginDiagnostic = {
      id: 'broken',
      status: 'failed',
      stage: 'manifest',
      reason: 'bad manifest',
      path: '/nonexistent/plugin-dir',
    };
    const service = makeService({}, [], {
      manifest: undefined,
      diagnostics: [broken],
    });
    await expect(service.setPluginConfig('broken', { a: 1 }, [], 'h1')).rejects.toThrow(
      /unreadable|not found/,
    );
  });

  it('不重锚：审计只记 plugin.config.update', async () => {
    const audits: ConfigAuditEntry[] = [];
    await makeService({ plugins: { entries: { deepseek: { config: { a: 1 } } } } }, audits).setPluginConfig(
      'deepseek',
      { a: 2 },
      [],
      'h1',
    );
    expect(audits.map((entry) => entry.action)).toEqual(['plugin.config.update']);
  });
});
