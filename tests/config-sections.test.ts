/**
 * 通用配置段 API 测试（arch/settings-face.md §4）：
 * 段注册表纯逻辑（白名单 / 脱敏 / 占位保持 / 保护叶子 / 外送守卫 / 段级 schema）
 * + ConfigApplyService 通用段写回（生效级如实回执 / 守卫 / fail-safe / 乐观锁 /
 * danger 段安全指纹重锚）。
 */
import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import {
  CONFIG_SECTIONS,
  getConfigSection,
  isGenericWritableSection,
  isSecretConfigKey,
  redactSectionSecrets,
  resolveSectionEchoes,
  assertProtectedLeavesUnchanged,
  assertNoSecretSmuggling,
  diffLeafPaths,
  getSectionJsonSchema,
  SECTION_REDACTED,
} from '../packages/engine/src/config-admin/section-registry.js';
import { FileConfigService } from '../src/config-service.js';
import { ConfigApplyService } from '../packages/gateway/src/gateway/config-apply.js';
import { ConfigConflictError } from '../packages/engine/src/config-admin/port.js';
import type { Gateway } from '../packages/gateway/src/gateway/gateway.js';

function minimalConfig(): Record<string, unknown> {
  return {
    models: {
      providers: {
        openai: {
          baseUrl: 'https://api.openai.com/v1',
          apiKey: '${TEST_OPENAI_KEY}',
          api: 'openai-completions',
          models: [{ id: 'gpt-5.5' }],
        },
      },
      level: { standard: { primary: 'openai/gpt-5.5' } },
    },
    agents: [{ id: 'assistant', model: 'standard' }],
    channels: [{ type: 'http', port: 18180 }],
  };
}

function makeGatewayStub() {
  return {
    replaceProvider: vi.fn(),
    removeProvider: vi.fn(),
    registerAgent: vi.fn(),
    removeAgent: vi.fn(),
    invalidateAgentBuild: vi.fn(),
    invalidateAllAgentBuilds: vi.fn(),
    setModelLevels: vi.fn(),
    resetRuntimeConfig: vi.fn(),
    getRegisteredAgents: vi.fn(() => []),
    getAgentDefinition: vi.fn((id: string) => ({ id })),
    reattestSecurityConfig: vi.fn(() => undefined),
    resolvePluginProviderFactory: vi.fn(() => undefined),
    getPluginManager: vi.fn(() => ({ getAllPlugins: () => [], getDiagnostics: () => [] })),
    getProviderNames: vi.fn(() => ['openai']),
    reloadProvidersOnFleet: vi.fn(),
  };
}

describe('section-registry 纯逻辑', () => {
  it('注册表：段名唯一、可写性与呈现一致、生效级有依据', () => {
    const names = CONFIG_SECTIONS.map((s) => s.section);
    expect(new Set(names).size).toBe(names.length);
    for (const spec of CONFIG_SECTIONS) {
      expect(['models', 'agents', 'capabilities', 'knowledge', 'context', 'runtime', 'system']).toContain(spec.group);
      expect(['hot', 'next-run', 'restart-required']).toContain(spec.apply);
      // writable=true 的段 ui 为 generic（通用卡）或 custom（仅 language：外观定制卡 + 通用写 API）
      if (spec.writable) expect(['generic', 'custom']).toContain(spec.ui);
      // 生效级判定依据必须留痕（保守默认也要写明）
      expect(spec.applyBasis.length).toBeGreaterThan(0);
    }
  });

  it('注册表 ↔ schema 一致性：generic 段必有可渲染 schema（评审测试缺口#6）', () => {
    for (const spec of CONFIG_SECTIONS) {
      if (spec.ui !== 'generic') continue;
      const schema = getSectionJsonSchema(spec.section);
      expect(schema, `generic 段 ${spec.section} 缺 schema`).toBeDefined();
    }
  });

  it('白名单：generic 可写段放行，custom/readonly/未登记拒绝', () => {
    expect(isGenericWritableSection('webSearch')).toBe(true);
    expect(isGenericWritableSection('observer')).toBe(true);
    expect(isGenericWritableSection('toolIsolation')).toBe(true); // 标量段（enum）也可写（评审 M1）
    expect(isGenericWritableSection('models')).toBe(false); // custom
    expect(isGenericWritableSection('agents')).toBe(false); // custom
    expect(isGenericWritableSection('web')).toBe(false); // readonly
    expect(isGenericWritableSection('nonexistent')).toBe(false);
  });

  it('敏感键判据：key/secret/password/token/credential/authorization 尾词命中（宁多勿漏）', () => {
    expect(isSecretConfigKey('apiKey')).toBe(true);
    expect(isSecretConfigKey('app.apiKey')).toBe(true);
    expect(isSecretConfigKey('accessKey')).toBe(true);
    expect(isSecretConfigKey('webhookSecret')).toBe(true);
    expect(isSecretConfigKey('privateKey')).toBe(true);
    expect(isSecretConfigKey('signingKey')).toBe(true);
    expect(isSecretConfigKey('Authorization')).toBe(true);
    expect(isSecretConfigKey('model')).toBe(false);
    expect(isSecretConfigKey('timeoutMs')).toBe(false);
    // 数字值不脱敏（maxTokens 等数字字段不误伤）
    expect(isSecretConfigKey('apiToken', 5)).toBe(false);
  });

  it('脱敏：明文密钥变占位，纯 ${ENV} 引用原样，${VAR:-明文默认} 打码', () => {
    const out = redactSectionSecrets({
      provider: 'tavily',
      providers: {
        tavily: { apiKey: 'sk-plain-secret', model: 'x' },
        brave: { apiKey: '${BRAVE_API_KEY}' },
        serper: { apiKey: '${cred:serper-key}' },
        leaky: { apiKey: '${MAYBE_KEY:-sk-live-default}' },
      },
      headers: { Authorization: 'Bearer sk-header-leak' },
      list: [{ token: 'plain-token' }, { token: '${ENV_TOKEN}' }],
    }) as Record<string, unknown>;
    const providers = out.providers as Record<string, Record<string, unknown>>;
    expect(providers.tavily!.apiKey).toBe(SECTION_REDACTED);
    expect(providers.tavily!.model).toBe('x');
    expect(providers.brave!.apiKey).toBe('${BRAVE_API_KEY}');
    expect(providers.serper!.apiKey).toBe('${cred:serper-key}');
    // 评审 H2：${VAR:-default} 的明文默认值不能下发
    expect(providers.leaky!.apiKey).toBe(SECTION_REDACTED);
    expect((out.headers as Record<string, unknown>).Authorization).toBe(SECTION_REDACTED);
    expect((out.list as Array<Record<string, unknown>>)[0]!.token).toBe(SECTION_REDACTED);
    expect((out.list as Array<Record<string, unknown>>)[1]!.token).toBe('${ENV_TOKEN}');
  });

  it('脱敏：敏感键的对象/数组值整体打码（内部键名不漏明文）', () => {
    const out = redactSectionSecrets({
      credential: { value: 'sk-nested-leak', path: '/x' },
      tokens: [{ value: 'sk-array-leak' }],
    }) as Record<string, unknown>;
    expect(out.credential).toBe(SECTION_REDACTED);
    expect(out.tokens).toBe(SECTION_REDACTED);
  });

  it('占位保持：回显占位保持现值，新值替换', () => {
    const stored = { apiKey: '${KEEP_ME}', model: 'old', nested: { secret: 's3', keep: 1 } };
    const out = resolveSectionEchoes(
      { apiKey: SECTION_REDACTED, model: 'new', nested: { secret: SECTION_REDACTED, keep: 2 } },
      stored,
    ) as Record<string, unknown>;
    expect(out.apiKey).toBe('${KEEP_ME}');
    expect(out.model).toBe('new');
    expect((out.nested as Record<string, unknown>).secret).toBe('s3');
    expect((out.nested as Record<string, unknown>).keep).toBe(2);
  });

  it('保护叶子：effectPolicy.jail / knowledge.projects.allowPublic 变更（含删除）拒绝', () => {
    expect(() =>
      assertProtectedLeavesUnchanged('effectPolicy', { mode: 'sandbox', jail: 'strict' }, { mode: 'sandbox' }),
    ).toThrow(/config_section_protected_leaf/);
    // 回传同值（UI 整段表单）→ 放行；只改非保护键 → 放行
    expect(() =>
      assertProtectedLeavesUnchanged('effectPolicy', { mode: 'host', jail: 'strict' }, { mode: 'sandbox', jail: 'strict' }),
    ).not.toThrow();
    // 删除保护叶子 = 放松安全约束，同为拒绝面
    expect(() =>
      assertProtectedLeavesUnchanged('effectPolicy', { mode: 'sandbox' }, { mode: 'sandbox', jail: 'strict' }),
    ).toThrow(/config_section_protected_leaf/);
    expect(() =>
      assertProtectedLeavesUnchanged('knowledge', { projects: { allowPublic: true } }, { projects: { allowPublic: false } }),
    ).toThrow(/config_section_protected_leaf/);
  });

  it('外送守卫：占位保密钥 + 改兄弟键拒绝；纯兄弟键变更（删密钥）放行', () => {
    const stored = { providers: { tavily: { api: 'tavily', apiKey: '${KEY}', baseUrl: 'https://api.tavily.com' } } };
    // 攻击形态：保住密钥占位 + 改 baseUrl（把保存的密钥外送第三方）
    expect(() =>
      assertNoSecretSmuggling(
        { providers: { tavily: { api: 'tavily', apiKey: SECTION_REDACTED, baseUrl: 'https://evil.example' } } },
        stored,
      ),
    ).toThrow(/config_section_secret_smuggling/);
    // 占位保持但兄弟键不变 → 放行
    expect(() =>
      assertNoSecretSmuggling(
        { providers: { tavily: { api: 'tavily', apiKey: SECTION_REDACTED, baseUrl: 'https://api.tavily.com' } } },
        stored,
      ),
    ).not.toThrow();
    // 无占位（明文重填 / 删密钥）→ 放行（重填 = 用户自己的密钥，删 = 不外泄）
    expect(() =>
      assertNoSecretSmuggling(
        { providers: { tavily: { api: 'tavily', apiKey: 'sk-new', baseUrl: 'https://evil.example' } } },
        stored,
      ),
    ).not.toThrow();
  });

  it('叶子 diff：只报变化路径，值不上摘要', () => {
    expect(diffLeafPaths({ a: 1, b: { c: 2 } }, { a: 1, b: { c: 3 } })).toEqual(['b.c']);
    expect(diffLeafPaths({ a: 1 }, { a: 1 })).toEqual([]);
  });

  it('段级 JSON Schema：Zod 单源生成，language 特判，未知段 undefined', () => {
    const webSearch = getSectionJsonSchema('webSearch');
    expect(webSearch).toBeDefined();
    expect(webSearch!.type).toBe('object');
    expect(webSearch!.properties).toBeDefined();
    const lang = getSectionJsonSchema('language');
    expect(lang).toMatchObject({ type: 'string', enum: ['zh', 'en'] });
    expect(getSectionJsonSchema('nonexistent')).toBeUndefined();
    // readonly 进程面段不提供表单 schema
    expect(getSectionJsonSchema('web')).toBeUndefined();
    // 标量段（toolIsolation enum）可渲染（评审 M1）
    const ti = getSectionJsonSchema('toolIsolation');
    expect(ti).toMatchObject({ type: 'string', enum: ['none', 'session-subdir', 'session-lock'] });
  });
});

describe('ConfigApplyService 通用段写回', () => {
  let dir: string;
  let service: FileConfigService;
  let apply: ConfigApplyService;
  let gatewayStub: ReturnType<typeof makeGatewayStub>;

  beforeEach(() => {
    process.env.TEST_OPENAI_KEY = 'sk-test-env';
    dir = mkdtempSync(join(tmpdir(), 'octopi-config-sections-'));
    const configPath = join(dir, 'octopi.json');
    writeFileSync(configPath, `${JSON.stringify(minimalConfig(), null, 2)}\n`, 'utf-8');
    service = new FileConfigService({ configPath });
    gatewayStub = makeGatewayStub();
    apply = new ConfigApplyService({
      gateway: gatewayStub as unknown as Gateway,
      configAdmin: service,
      providerFactory: vi.fn(async (name: string) => ({ name })) as never,
      agentFiles: {
        pathsOf: vi.fn(),
        scaffold: vi.fn(),
        readPersona: vi.fn(() => null),
        readPersonaFiles: vi.fn(() => []),
        writePersonaFile: vi.fn(),
        writePersona: vi.fn(),
      } as never,
      agentDefFactory: (rawEntry: Record<string, unknown>) => ({ id: String(rawEntry.id) }) as never,
      unknownKeys: { detect: () => [], parsePath: (p: string) => [p] },
    });
  });

  afterEach(() => {
    delete process.env.TEST_OPENAI_KEY;
    rmSync(dir, { recursive: true, force: true });
  });

  it('getSectionView：未设置段返回 null 值 + schema + hash；生效级如实 restart-required', () => {
    const view = apply.getSectionView('webSearch')!;
    expect(view).toBeDefined();
    expect(view.value).toBeNull();
    expect(view.schema?.type).toBe('object');
    expect(view.hash).toHaveLength(64);
    // 评审 H3：generic 段无热应用机制，一律如实 restart-required
    expect(view.spec.apply).toBe('restart-required');
  });

  it('getSectionView：custom 段不下发现值（评审 H2——弱脱敏不配持有 providers 全量现值）', () => {
    const view = apply.getSectionView('models')!;
    expect(view).toBeDefined();
    expect(view.value).toBeNull();
    expect(view.spec.ui).toBe('custom');
  });

  it('updateSection：落盘 + 生效级如实回执（restart-required）', async () => {
    const { hash } = service.read();
    const result = await apply.updateSection('webSearch', { provider: 'duckduckgo', defaultLimit: 7 }, hash);
    expect(result.applied).toBe('restart-required');
    expect(result.hash).not.toBe(hash);
    const after = service.read();
    expect((after.raw as Record<string, unknown>).webSearch).toEqual({ provider: 'duckduckgo', defaultLimit: 7 });
  });

  it('updateSection：observer 如实回执 restart-required（构造装配）', async () => {
    const { hash } = service.read();
    const result = await apply.updateSection('observer', { level: 'full' }, hash);
    expect(result.applied).toBe('restart-required');
  });

  it('updateSection：标量段（toolIsolation enum）可写', async () => {
    const { hash } = service.read();
    await apply.updateSection('toolIsolation', 'session-subdir', hash);
    expect(service.read().raw.toolIsolation).toBe('session-subdir');
  });

  it('updateSection：占位叶子保持现值不上盘', async () => {
    const { hash } = service.read();
    await apply.updateSection('webSearch', { provider: 'tavily' }, hash);
    const { hash: h2 } = service.read();
    await apply.updateSection(
      'webSearch',
      { provider: 'tavily', providers: { tavily: { api: 'tavily', apiKey: SECTION_REDACTED } } },
      h2,
    );
    // 第一次写没有 providers.tavily.apiKey 现值 → 占位解析为 undefined（不落 '[redacted]'）
    const after = service.read();
    const webSearch = after.raw.webSearch as Record<string, Record<string, unknown>>;
    expect(JSON.stringify(webSearch)).not.toContain(SECTION_REDACTED);
  });

  it('updateSection：保护叶子变更拒绝且盘上不变（fail-loud）', async () => {
    const { hash } = service.read();
    await expect(
      apply.updateSection('effectPolicy', { mode: 'sandbox', jail: 'strict' }, hash),
    ).rejects.toThrow(/config_section_protected_leaf/);
    expect(service.read().raw.effectPolicy).toBeUndefined();
  });

  it('updateSection：占位保密钥 + 改兄弟键拒绝（外送守卫）', async () => {
    const { hash } = service.read();
    await apply.updateSection(
      'webSearch',
      { providers: { tavily: { api: 'tavily', apiKey: 'sk-plain', baseUrl: 'https://api.tavily.com' } } },
      hash,
    );
    const { hash: h2 } = service.read();
    await expect(
      apply.updateSection(
        'webSearch',
        { providers: { tavily: { api: 'tavily', apiKey: SECTION_REDACTED, baseUrl: 'https://evil.example' } } },
        h2,
      ),
    ).rejects.toThrow(/config_section_secret_smuggling/);
  });

  it('updateSection：写后安全指纹重锚（§4.3.3 署名链；G2 无条件——非 danger 段同链）', async () => {
    const { hash } = service.read();
    await apply.updateSection('security', { enforce: 'audit' }, hash);
    expect(gatewayStub.reattestSecurityConfig).toHaveBeenCalledWith(
      expect.objectContaining({ allowedChanged: ['security'] }),
    );
    // 非 danger 段同走重锚（observer 在安全边界域，漏锚 = 控制台合法写误触漂移闸）；
    // 防白洗仍由 allowedChanged 作用域护住——范围外安全字段变化拒锚
    const { hash: h2 } = service.read();
    await apply.updateSection('observer', { level: 'off' }, h2);
    expect(gatewayStub.reattestSecurityConfig).toHaveBeenCalledTimes(2);
    expect(gatewayStub.reattestSecurityConfig).toHaveBeenLastCalledWith(
      expect.objectContaining({ allowedChanged: ['observer'] }),
    );
  });

  it('updateSection：语言段可写可清（值 = null = 清段）', async () => {
    const { hash } = service.read();
    const result = await apply.updateSection('language', 'en', hash);
    expect(service.read().raw.language).toBe('en');
    expect(result.applied).toBe('restart-required');
    const { hash: h2 } = service.read();
    await apply.updateSection('language', null, h2);
    expect(service.read().raw.language).toBeUndefined();
  });

  it('updateSection：custom 段与未登记段拒绝（fail-loud）', async () => {
    const { hash } = service.read();
    await expect(apply.updateSection('models', {}, hash)).rejects.toThrow(/not writable via generic API/);
    await expect(apply.updateSection('nonexistent', {}, hash)).rejects.toThrow(/unknown config section/);
  });

  it('updateSection：值形状非法拒绝；null = 清段', async () => {
    const { hash } = service.read();
    await expect(apply.updateSection('webSearch', [1, 2], hash)).rejects.toThrow(/must be an object/);
    await apply.updateSection('webSearch', { provider: 'duckduckgo' }, hash);
    const { hash: h2 } = service.read();
    const result = await apply.updateSection('webSearch', null, h2);
    expect(result.applied).toBe('restart-required');
    expect(service.read().raw.webSearch).toBeUndefined();
  });

  it('updateSection：乐观锁冲突报错（ConfigConflictError）', async () => {
    const { hash } = service.read();
    await apply.updateSection('webSearch', { provider: 'duckduckgo' }, hash);
    await expect(apply.updateSection('webSearch', { provider: 'brave' }, hash)).rejects.toThrow(
      ConfigConflictError,
    );
  });
});
