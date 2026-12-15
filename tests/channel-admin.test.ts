/**
 * 渠道实例管理（arch/integrations-ux.md）—— ConfigApplyService channels CRUD。
 *
 * 覆盖：secret→凭证库（`${cred:channel-<name>}` 引用入 config、明文不落 octopi.json）、
 * 明文 apiKey 拒收、重名/引用检查、http 控制台条目不可管、乐观锁冲突、脱敏投影、体检委托。
 */
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { ConfigConflictError } from '@octopi-agent/engine/config-admin/port.js';
import { resolveCredentialRefSync } from '@octopi-agent/engine/harness/governance/credentials/vault-ref.js';
import { redactSecretValues } from '@octopi-agent/engine/harness/governance/credentials/secret-registry.js';
import { ConfigApplyService } from '@octopi-agent/gateway/gateway/config-apply.js';
import type {
  ConfigAdminPort,
  ConfigAdminSnapshot,
} from '@octopi-agent/engine/config-admin/port.js';

let home: string;
let savedHome: string | undefined;
let savedKey: string | undefined;

beforeEach(() => {
  home = mkdtempSync(join(tmpdir(), 'octopi-channel-admin-'));
  savedHome = process.env.OCTOPI_HOME;
  savedKey = process.env.OCTOPI_CREDENTIALS_KEY;
  process.env.OCTOPI_HOME = home;
  process.env.OCTOPI_CREDENTIALS_KEY = '0f'.repeat(32);
});

afterEach(() => {
  if (savedHome === undefined) delete process.env.OCTOPI_HOME;
  else process.env.OCTOPI_HOME = savedHome;
  if (savedKey === undefined) delete process.env.OCTOPI_CREDENTIALS_KEY;
  else process.env.OCTOPI_CREDENTIALS_KEY = savedKey;
  rmSync(home, { recursive: true, force: true });
});

function fakeConfigAdmin(initial: Record<string, unknown>): ConfigAdminPort {
  const state = structuredClone(initial);
  let seq = 0;
  let hash = 'h0';
  return {
    read: (): ConfigAdminSnapshot => ({ raw: structuredClone(state), hash }),
    write: async (mutate, expectedHash) => {
      if (expectedHash !== hash) throw new ConfigConflictError(hash);
      mutate(state);
      seq += 1;
      hash = `h${seq}`;
      return { hash, backupPath: '/tmp/backup', warnings: [] };
    },
  } as ConfigAdminPort;
}

function fakeGateway(over: Record<string, unknown> = {}) {
  return {
    getChannelStatuses: () => [{ name: 'feishu', state: 'running' }],
    listNotificationEndpoints: () => ({ endpoints: [], errors: [] }),
    checkChannelInstance: async (name: string) => ({ name, state: 'not_active' }),
    // schema 三消费接线（arch/plugins-distribution.md §3）：写校验/表单数据源
    validateChannelOptions: over.validateChannelOptions ?? (() => undefined),
    getPluginConfigSchema: over.getPluginConfigSchema ?? (() => null),
    getPluginSecretOptions: over.getPluginSecretOptions ?? (() => null),
    ...over,
  };
}

function makeService(configAdmin: ConfigAdminPort, gateway: unknown): ConfigApplyService {
  return new ConfigApplyService({
    gateway,
    configAdmin,
    auditSink: vi.fn(),
  } as never);
}

const baseConfig = {
  channels: [
    { type: 'http', port: 18180, apiKey: 'console-secret' },
    { plugin: 'weixin', name: 'weixin', options: { corpid: 'corp' }, apiKey: '${WEIXIN_SECRET}' },
  ],
};

describe('渠道实例管理', () => {
  it('secret→凭证库；config 只存 ${cred:…} 引用；脱敏投影无明文', async () => {
    const configAdmin = fakeConfigAdmin(baseConfig);
    const service = makeService(configAdmin, fakeGateway());
    const created = await service.createChannelInstance({
      plugin: 'email',
      name: 'email-work',
      options: { address: 'me@corp.com', smtp: { host: 'smtp.corp.com', port: 587, secure: false } },
      secret: 's3cret-pass',
    });
    expect(created.restartRequired).toBe(true);
    // 落 channels/ 一渠道一文件（apiKeyRef 引用形态），明文不进任何声明文件
    const file = JSON.parse(
      readFileSync(join(home, 'channels', 'email-work.json'), 'utf8'),
    ) as Record<string, unknown>;
    expect(file.apiKeyRef).toBe('${cred:channel-email-work}');
    const raw = configAdmin.read().raw as { channels: Array<Record<string, unknown>> };
    expect(raw.channels.find((c) => c.name === 'email-work')).toBeUndefined();
    expect(JSON.stringify(raw)).not.toContain('s3cret-pass');
    expect(JSON.stringify(file)).not.toContain('s3cret-pass');
    // 凭证库可解析出明文
    expect(resolveCredentialRefSync(home, 'channel-email-work')).toBe('s3cret-pass');
    // 脱敏投影：只报 set/ref，不出值
    const view = service.getChannelsView();
    const projected = view.channels.find((c) => c.name === 'email-work')!;
    expect(projected.secret).toEqual({ set: true, ref: 'cred' });
    expect(JSON.stringify(view)).not.toContain('s3cret-pass');
    // 单源投影：只有 channels/ 条目；legacy（weixin）与 http 控制台条目都不进视图
    expect(view.channels.map((c) => c.name)).toEqual(['email-work']);
  });

  it('明文 apiKey 拒收（必须走 secret）；secret 与 apiKey 互斥', async () => {
    const service = makeService(fakeConfigAdmin(baseConfig), fakeGateway());
    await expect(
      service.createChannelInstance({ plugin: 'email', name: 'x', options: {}, apiKey: 'plain' }),
    ).rejects.toThrow(/channel_invalid.*\$\{/);
    await expect(
      service.createChannelInstance({
        plugin: 'email',
        name: 'x',
        options: {},
        apiKey: '${ENV_X}',
        secret: 'p',
      }),
    ).rejects.toThrow(/channel_invalid.*mutually exclusive/);
  });

  it('重名 409 语义（channels/ 唯一真源）；legacy/http 条目不参与管理面', async () => {
    const service = makeService(fakeConfigAdmin(baseConfig), fakeGateway());
    await service.createChannelInstance({ plugin: 'email', name: 'weixin', options: {} });
    await expect(
      service.createChannelInstance({ plugin: 'email', name: 'weixin', options: {} }),
    ).rejects.toThrow(/channel_exists/);
    // legacy（octopi.json channels[]）已退役：管理面只见 channels/，按名查不到
    await expect(service.updateChannelInstance('http', { options: {} })).rejects.toThrow(
      /channel_not_found/,
    );
    await expect(service.deleteChannelInstance('never-migrated')).rejects.toThrow(
      /channel_not_found/,
    );
  });

  it('删除引用检查：有端点引用 fail-loud（channel_in_use）', async () => {
    const gateway = fakeGateway({
      listNotificationEndpoints: () => ({
        endpoints: [{ id: 'endpoint-a', channel: 'chan-a' }],
        errors: [],
      }),
    });
    const service = makeService(fakeConfigAdmin(baseConfig), gateway);
    await service.createChannelInstance({ plugin: 'email', name: 'chan-a', options: {} });
    await expect(service.deleteChannelInstance('chan-a')).rejects.toThrow(/channel_in_use/);
  });

  it('删除成功后文件移除；乐观锁冲突传播 ConfigConflictError；legacy 只读', async () => {
    const configAdmin = fakeConfigAdmin(baseConfig);
    const service = makeService(configAdmin, fakeGateway());
    await service.createChannelInstance({ plugin: 'email', name: 'chan-b', options: {} });
    // 冲突先行（过期 hash → ConfigConflictError 透传）
    await expect(service.updateChannelInstance('chan-b', { options: {} }, 'stale-hash')).rejects.toThrow(
      ConfigConflictError,
    );
    await service.deleteChannelInstance('chan-b');
    expect(existsSync(join(home, 'channels', 'chan-b.json'))).toBe(false);
    // legacy 条目已退役：管理面按名查不到（octopi.json channels[] 不读取）
    await expect(service.updateChannelInstance('weixin', { options: {} })).rejects.toThrow(
      /channel_not_found/,
    );
    await expect(service.deleteChannelInstance('weixin')).rejects.toThrow(
      /channel_not_found/,
    );
    // octopi.json 的 channels[] 原样保留（迁移是显式动作：octopi migrate channels）
    expect(
      (configAdmin.read().raw as { channels?: unknown[] }).channels,
    ).toHaveLength(2);
  });

  it('体检委托 gateway.checkChannelInstance（未注册如实 not_active）', async () => {
    const service = makeService(fakeConfigAdmin(baseConfig), fakeGateway());
    const result = await service.checkChannelInstance('weixin');
    expect(result.state).toBe('not_active');
  });

  it('#4 options 密钥形态键拒绝（含嵌套）；明文只能走 secret', async () => {
    const service = makeService(fakeConfigAdmin(baseConfig), fakeGateway());
    await expect(
      service.createChannelInstance({
        plugin: 'email',
        name: 'x',
        options: { password: 'leak' },
      }),
    ).rejects.toThrow(/secret-shaped|options\.password/);
    await expect(
      service.createChannelInstance({
        plugin: 'email',
        name: 'x',
        options: { smtp: { auth: 'leak' } },
      }),
    ).rejects.toThrow(/secret-shaped|options\.smtp\.auth/);
  });

  it('#5 legacy 条目已退役：不占名、不进视图（旧「有效名占名」语义随兼容层移除）', async () => {
    const configAdmin = fakeConfigAdmin({ channels: [{ plugin: 'email', options: {} }] });
    const service = makeService(configAdmin, fakeGateway());
    await expect(
      service.createChannelInstance({ plugin: 'email', name: 'email', options: {} }),
    ).resolves.toMatchObject({ restartRequired: true });
    expect(service.getChannelsView().channels.map((c) => c.name)).toEqual(['email']);
  });

  it('#7 builtin 实例（type 形）：不可删除、网络面可编辑、插件实例传网络字段拒', async () => {
    // channels/ 手放内置 http 实例（声明真源：一渠道一文件）
    mkdirSync(join(home, 'channels'), { recursive: true });
    writeFileSync(
      join(home, 'channels', 'http.json'),
      JSON.stringify({
        name: 'http',
        type: 'http',
        apiKeyRef: '${cred:channel-http}',
        host: 'lan',
        path: '/messages',
        options: {},
      }),
      'utf8',
    );
    const configAdmin = fakeConfigAdmin(baseConfig);
    const service = makeService(configAdmin, fakeGateway());

    // 不可删除（拍板 2026-12-15）：删除=鉴权静默降级，不是断连——管理面拒绝
    await expect(service.deleteChannelInstance('http')).rejects.toThrow(/channel_builtin/);
    expect(existsSync(join(home, 'channels', 'http.json'))).toBe(true);

    // 网络面编辑（builtin 专属）：落文件顶层
    await expect(
      service.updateChannelInstance('http', {
        host: '127.0.0.1',
        port: 18181,
        path: '/msg',
        corsOrigins: ['https://a.example'],
      }),
    ).resolves.toMatchObject({ restartRequired: true });
    const file = JSON.parse(readFileSync(join(home, 'channels', 'http.json'), 'utf8')) as Record<
      string,
      unknown
    >;
    expect(file.host).toBe('127.0.0.1');
    expect(file.port).toBe(18181);
    expect(file.path).toBe('/msg');
    expect(file.corsOrigins).toEqual(['https://a.example']);

    // 网络面形态校验 fail-loud（对称 validateChannelDefinition）
    await expect(service.updateChannelInstance('http', { port: 70000 })).rejects.toThrow(/port/);
    await expect(service.updateChannelInstance('http', { path: 'no-slash' })).rejects.toThrow(
      /channel_invalid/,
    );

    // 插件实例传网络字段 = 拒绝（不静默忽略）
    await service.createChannelInstance({ plugin: 'email', name: 'email-x', options: {} });
    await expect(service.updateChannelInstance('email-x', { host: 'lan' })).rejects.toThrow(
      /channel_invalid/,
    );

    // 投影：builtin 标记 + 网络面回显（builtin 才有）
    const view = service.getChannelsView();
    const httpRow = view.channels.find((c) => c.name === 'http')!;
    expect(httpRow.builtin).toBe(true);
    expect(httpRow.host).toBe('127.0.0.1');
    expect(httpRow.port).toBe(18181);
    const emailRow = view.channels.find((c) => c.name === 'email-x')!;
    expect(emailRow.builtin).toBe(false);
    expect(emailRow.host).toBeUndefined();
  });

  it('#8 builtin 不可清空密钥（鉴权降级旁路封死）；update 未知字段 fail-loud', async () => {
    mkdirSync(join(home, 'channels'), { recursive: true });
    writeFileSync(
      join(home, 'channels', 'http.json'),
      JSON.stringify({
        name: 'http',
        type: 'http',
        apiKeyRef: '${cred:channel-http}',
        host: 'lan',
        options: {},
      }),
      'utf8',
    );
    const service = makeService(fakeConfigAdmin(baseConfig), fakeGateway());

    // 空 secret / 空 apiKey = 清空密钥 → 与 delete 同一不变量，builtin 拒绝（review #1 旁路封死）
    await expect(service.updateChannelInstance('http', { secret: '' })).rejects.toThrow(
      /channel_builtin/,
    );
    await expect(service.updateChannelInstance('http', { apiKey: '' })).rejects.toThrow(
      /channel_builtin/,
    );
    const file = JSON.parse(readFileSync(join(home, 'channels', 'http.json'), 'utf8')) as Record<
      string,
      unknown
    >;
    expect(file.apiKeyRef).toBe('${cred:channel-http}');

    // 未知字段 fail-loud（review #8）：身份字段静默丢弃 = 隐性坑，显式拒绝
    await expect(
      service.updateChannelInstance('http', { plugin: 'email' } as never),
    ).rejects.toThrow(/not updatable/);
    await expect(
      service.updateChannelInstance('http', { type: 'weixin' } as never),
    ).rejects.toThrow(/not updatable/);
    await service.createChannelInstance({ plugin: 'email', name: 'email-y', options: {} });
    await expect(
      service.updateChannelInstance('email-y', { name: 'renamed' } as never),
    ).rejects.toThrow(/not updatable/);
  });

  it('#6 apiKey 只许本实例 cred 引用或 env 引用；跨域 ${cred:…} 拒绝', async () => {
    const service = makeService(fakeConfigAdmin(baseConfig), fakeGateway());
    await expect(
      service.createChannelInstance({
        plugin: 'email',
        name: 'x',
        options: {},
        apiKey: '${cred:some-llm-key}',
      }),
    ).rejects.toThrow(/channel_invalid.*cross-binding/);
    // 本实例 cred 引用与 env 引用放行
    await expect(
      service.createChannelInstance({
        plugin: 'email',
        name: 'x',
        options: {},
        apiKey: '${cred:channel-x}',
      }),
    ).resolves.toMatchObject({ restartRequired: true });
    await expect(
      service.createChannelInstance({
        plugin: 'email',
        name: 'y',
        options: {},
        apiKey: '${MY_SMTP_PASS}',
      }),
    ).resolves.toMatchObject({ restartRequired: true });
  });

  it('#2 明文经 vault-ref 解析后进打码注册表（redactSecretValues 覆盖）', async () => {
    const service = makeService(fakeConfigAdmin(baseConfig), fakeGateway());
    await service.createChannelInstance({
      plugin: 'email',
      name: 'scrub',
      options: {},
      secret: 'scrub-me-please',
    });
    expect(resolveCredentialRefSync(home, 'channel-scrub')).toBe('scrub-me-please');
    const scrubbed = redactSecretValues({ note: 'value=scrub-me-please!' });
    expect(JSON.stringify(scrubbed)).not.toContain('scrub-me-please');
  });

  it('#7 过期凭证拒绝解析（credential_ref_unresolved）', async () => {
    const { CredentialStore } = await import(
      '@octopi-agent/engine/harness/governance/credentials/store.js'
    );
    const store = await CredentialStore.openDefault(home);
    store.set({
      name: 'expired-cred',
      kind: 'api_key',
      secretValue: 'old',
      expiresAt: Date.now() - 1000,
    } as never);
    expect(() => resolveCredentialRefSync(home, 'expired-cred')).toThrow(
      /credential_ref_unresolved.*expired/,
    );
  });

  it('#3 更新失败（冲突）不触碰现役密钥（写序反转回归钉）', async () => {
    const configAdmin = fakeConfigAdmin(baseConfig);
    const service = makeService(configAdmin, fakeGateway());
    await service.createChannelInstance({
      plugin: 'email',
      name: 'rot',
      options: {},
      secret: 'old-pass',
    });
    await expect(
      service.updateChannelInstance('rot', { secret: 'new-pass' }, 'stale-hash'),
    ).rejects.toThrow(ConfigConflictError);
    // 配置写失败 → 凭证库未被写入：现役密钥保持旧值（不静默换钥）
    expect(resolveCredentialRefSync(home, 'channel-rot')).toBe('old-pass');
  });

  it('#1 FileConfigService 写前校验管线含 ${cred:…} 解析（blocker 全链回归钉）', async () => {
    const { FileConfigService } = await import('../src/config-service.js');
    const { CredentialStore } = await import(
      '@octopi-agent/engine/harness/governance/credentials/store.js'
    );
    const configPath = join(home, 'octopi.json');
    writeFileSync(
      configPath,
      readFileSync(join(process.cwd(), 'octopi.example.json'), 'utf8'),
      'utf8',
    );
    const store = await CredentialStore.openDefault(home);
    store.set({ name: 'channel-fcs', kind: 'api_key', secretValue: 'fcs-pass' });
    const svc = new FileConfigService({ configPath });
    const pushChannel = (raw: Record<string, unknown>, entry: Record<string, unknown>) => {
      raw.channels = [...((raw.channels as unknown[] | undefined) ?? []), entry];
    };
    // 正向：引用可解析 → 写成功（修复前此写被 credential_ref_unresolved 炸掉）
    const { hash } = svc.read();
    await expect(
      svc.write(
        (raw) => pushChannel(raw, { plugin: 'email', name: 'fcs', apiKey: '${cred:channel-fcs}', options: {} }),
        hash,
      ),
    ).resolves.toMatchObject({ hash: expect.any(String) });
    // 反向：悬空引用 → 写 fail-loud（不放行 boot 即炸的配置）
    const { hash: h2 } = svc.read();
    await expect(
      svc.write(
        (raw) =>
          pushChannel(raw, { plugin: 'email', name: 'fcs2', apiKey: '${cred:channel-missing}', options: {} }),
        h2,
      ),
    ).rejects.toThrow(/credential_ref_unresolved/);
  });

  it('v0.147.2 回归钉：创建实例全链（vault 无该名）——写前校验展开新 ${cred:} 不再 500', async () => {
    const { FileConfigService } = await import('../src/config-service.js');
    const configPath = join(home, 'octopi.json');
    writeFileSync(
      configPath,
      readFileSync(join(process.cwd(), 'octopi.example.json'), 'utf8'),
      'utf8',
    );
    const svc = new FileConfigService({ configPath });
    const apply = makeService(svc as unknown as ConfigAdminPort, fakeGateway());
    // 复现 QQ 邮箱 500：config 写前校验展开 ${cred:channel-QQ}，凭证还没落库
    // （旧写序=storeSecret 在 config 写成功后）→ credential_ref_unresolved。修复=vault 先行。
    const result = await apply.createChannelInstance({
      plugin: 'email',
      name: 'QQ',
      options: {},
      secret: 'auth-code-123',
    });
    expect(result.restartRequired).toBe(true);
    expect(resolveCredentialRefSync(home, 'channel-QQ')).toBe('auth-code-123');
    const raw = JSON.parse(readFileSync(configPath, 'utf8')) as {
      channels?: unknown;
    };
    // 换轨：声明落 channels/QQ.json（apiKeyRef 引用形态），octopi.json 不再承载
    expect(raw.channels).toBeUndefined();
    const file = JSON.parse(
      readFileSync(join(home, 'channels', 'QQ.json'), 'utf8'),
    ) as Record<string, unknown>;
    expect(file.apiKeyRef).toBe('${cred:channel-QQ}');
  });

  it('v0.147.2 回归钉：config 写失败 → 新名凭证回滚（零残留）', async () => {
    const { FileConfigService } = await import('../src/config-service.js');
    const configPath = join(home, 'octopi.json');
    writeFileSync(
      configPath,
      readFileSync(join(process.cwd(), 'octopi.example.json'), 'utf8'),
      'utf8',
    );
    const svc = new FileConfigService({ configPath });
    const apply = makeService(svc as unknown as ConfigAdminPort, fakeGateway());
    await expect(
      apply.createChannelInstance(
        { plugin: 'email', name: 'QQ2', options: {}, secret: 'auth-code-123' },
        'stale-hash',
      ),
    ).rejects.toThrow(ConfigConflictError);
    // vault 已回滚：新名不存在（否则留孤儿凭证=静默残片）
    expect(() => resolveCredentialRefSync(home, 'channel-QQ2')).toThrow(
      /credential_ref_unresolved/,
    );
  });
});

describe('schema 三消费接线（arch/plugins-distribution.md §3）', () => {
  it('create/update 写路径挂 validateChannelOptions；schema 违例 fail-loud 不落盘', async () => {
    const configAdmin = fakeConfigAdmin(baseConfig);
    const calls: Array<{ ref: string; options: Record<string, unknown> }> = [];
    const service = makeService(
      configAdmin,
      fakeGateway({
        validateChannelOptions: (ref: string, options: Record<string, unknown>) => {
          calls.push({ ref, options });
          if (options.mode === 'bogus') throw new Error('channel_options_invalid: mode');
        },
      }),
    );
    // 违例：拒绝且不落 channels/ 文件
    await expect(
      service.createChannelInstance({
        plugin: 'weixin',
        name: 'weixin-bad',
        options: { mode: 'bogus' },
      }),
    ).rejects.toThrow(/channel_options_invalid/);
    expect(existsSync(join(home, 'channels', 'weixin-bad.json'))).toBe(false);
    // 合法 create：校验被带插件 id 调用后放行
    await service.createChannelInstance({
      plugin: 'weixin',
      name: 'weixin-ok',
      options: { mode: 'good' },
    });
    // update 同口径：违例拒绝
    await expect(
      service.updateChannelInstance('weixin-ok', { options: { mode: 'bogus' } }),
    ).rejects.toThrow(/channel_options_invalid/);
    expect(calls.map((c) => c.ref)).toEqual(['weixin', 'weixin', 'weixin']);
  });

  it('投影挂 configSchema/secretOptions（表单数据源）；未知贡献缺省=前端降级 JSON', async () => {
    const configAdmin = fakeConfigAdmin(baseConfig);
    const schema = {
      type: 'object',
      properties: { token: { type: 'string' }, retries: { type: 'integer', default: 3 } },
    };
    const service = makeService(
      configAdmin,
      fakeGateway({
        getPluginConfigSchema: (kind: string, ref: string) =>
          kind === 'channel' && ref === 'weixin' ? schema : null,
        getPluginSecretOptions: (kind: string, ref: string) =>
          kind === 'channel' && ref === 'weixin' ? ['token'] : null,
      }),
    );
    await service.createChannelInstance({ plugin: 'weixin', name: 'w1', options: {} });
    await service.createChannelInstance({ plugin: 'email', name: 'e1', options: {} });
    const view = service.getChannelsView();
    const w1 = view.channels.find((c) => c.name === 'w1');
    const e1 = view.channels.find((c) => c.name === 'e1');
    expect(w1?.configSchema).toEqual(schema);
    expect(w1?.secretOptions).toEqual(['token']);
    // 未知贡献（email 无 schema）：不带字段 = 前端恒 JSON 表单
    expect(e1 && 'configSchema' in e1).toBe(false);
    expect(e1 && 'secretOptions' in e1).toBe(false);
  });

  it('H1 脱敏链（review）：投影 secretOptions 键打码；占位提交恢复现值，绝不落占位/明文出服务端', async () => {
    const configAdmin = fakeConfigAdmin(baseConfig);
    const service = makeService(
      configAdmin,
      fakeGateway({
        getPluginSecretOptions: (kind: string, ref: string) =>
          kind === 'channel' && ref === 'weixin' ? ['verifyCode'] : null,
      }),
    );
    await service.createChannelInstance({
      plugin: 'weixin',
      name: 'w-sec',
      options: { verifyCode: 'plain-12345', mode: 'good' },
    });
    // 投影：secretOptions 键打码（RedactedSecret 视图），非声明键原样
    const view = service.getChannelsView();
    const w = view.channels.find((c) => c.name === 'w-sec');
    expect(w?.options.verifyCode).toEqual({ configured: true, ref: 'literal' });
    expect(w?.options.mode).toBe('good');
    expect(JSON.stringify(view)).not.toContain('plain-12345');
    // update 带占位 → 恢复现值落盘（占位绝不写进 channels/ 文件）
    await service.updateChannelInstance('w-sec', {
      options: { verifyCode: { configured: true, ref: 'literal' }, mode: 'better' },
    });
    const onDisk = () =>
      JSON.parse(readFileSync(join(home, 'channels', 'w-sec.json'), 'utf8')) as {
        options: Record<string, unknown>;
      };
    expect(onDisk().options.verifyCode).toBe('plain-12345');
    expect(onDisk().options.mode).toBe('better');
    // 带新值 → 替换（用户显式输入的新 secret 正常落盘）
    await service.updateChannelInstance('w-sec', {
      options: { verifyCode: 'plain-67890', mode: 'best' },
    });
    expect(onDisk().options.verifyCode).toBe('plain-67890');
  });
});
