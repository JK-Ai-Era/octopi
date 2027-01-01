/**
 * ConfigApplyService 集成测试：写盘 → gateway 热应用联动 / fail-safe / 引用完整性 / 发现
 */
import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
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
    agents: [
      { id: 'assistant', model: 'standard' },
      { id: 'solo', model: 'anthropic/claude-sonnet-4-6' },
    ],
    channels: [{ type: 'http', port: 18180 }],
  };
}

interface GatewayStub {
  replaceProvider: ReturnType<typeof vi.fn>;
  removeProvider: ReturnType<typeof vi.fn>;
  getProviderNames: ReturnType<typeof vi.fn>;
  reloadProvidersOnFleet: ReturnType<typeof vi.fn>;
  registerAgent: ReturnType<typeof vi.fn>;
  removeAgent: ReturnType<typeof vi.fn>;
  invalidateAgentBuild: ReturnType<typeof vi.fn>;
  invalidateAllAgentBuilds: ReturnType<typeof vi.fn>;
  setModelLevels: ReturnType<typeof vi.fn>;
  resetRuntimeConfig: ReturnType<typeof vi.fn>;
  getRegisteredAgents: ReturnType<typeof vi.fn>;
  getAgentDefinition: ReturnType<typeof vi.fn>;
  reattestSecurityConfig: ReturnType<typeof vi.fn>;
  /** 插件 Provider 工厂解析（testProvider 的 defaultApi 回落用） */
  resolvePluginProviderFactory: ReturnType<typeof vi.fn>;
  /** 插件管理面（getModelsView 的适配插件状态聚合用） */
  getPluginManager: ReturnType<typeof vi.fn>;
}

function makeGatewayStub(): GatewayStub {
  return {
    replaceProvider: vi.fn(),
    removeProvider: vi.fn(),
    getProviderNames: vi.fn(() => []),
    reloadProvidersOnFleet: vi.fn(async () => {}),
    registerAgent: vi.fn(),
    removeAgent: vi.fn(),
    invalidateAgentBuild: vi.fn(),
    invalidateAllAgentBuilds: vi.fn(),
    setModelLevels: vi.fn(),
    resetRuntimeConfig: vi.fn(),
    getRegisteredAgents: vi.fn(() => []),
    getAgentDefinition: vi.fn((id: string) => ({
      id,
      home: undefined,
      persona: { name: id, description: '', systemPrompt: '' },
    })),
    // 宿主未接线守卫 = undefined（不触发 config.reattest 审计）
    reattestSecurityConfig: vi.fn(() => undefined),
    // 插件工厂解析缺省 undefined（插件未声明 defaultApi 的 fail-loud 分支依赖它）
    resolvePluginProviderFactory: vi.fn(() => undefined),
    // 插件管理面缺省空集（适配插件状态聚合：无插件 → 无归因行）
    getPluginManager: vi.fn(() => ({ getAllPlugins: () => [], getDiagnostics: () => [] })),
  };
}

interface AgentFilesStub {
  files: Map<string, string>;
  /** persona/ 补充件（file → content；readPersonaFiles / writePersonaFile 数据源） */
  personaFiles: Map<string, string>;
  pathsOf: ReturnType<typeof vi.fn>;
  scaffold: ReturnType<typeof vi.fn>;
  readPersona: ReturnType<typeof vi.fn>;
  readPersonaFiles: ReturnType<typeof vi.fn>;
  writePersonaFile: ReturnType<typeof vi.fn>;
  writePersona: ReturnType<typeof vi.fn>;
}

function makeAgentFilesStub(): AgentFilesStub {
  const files = new Map<string, string>();
  const personaFiles = new Map<string, string>();
  return {
    files,
    personaFiles,
    pathsOf: vi.fn((id: string) => ({
      home: `/octopi/agents/${id}`,
      workspace: `/octopi/workspace/${id}`,
      skillDirectory: `/octopi/agents/${id}/skills`,
    })),
    scaffold: vi.fn(async (id: string, opts: { agentsMd?: string }) => {
      if (opts.agentsMd !== undefined && !files.has(id)) files.set(id, opts.agentsMd);
    }),
    readPersona: vi.fn((id: string) => files.get(id) ?? null),
    readPersonaFiles: vi.fn(() =>
      [...personaFiles.entries()].map(([file, content]) => ({ file, content })),
    ),
    writePersonaFile: vi.fn((_id: string, file: string, content: string) => {
      personaFiles.set(file, content);
    }),
    writePersona: vi.fn((id: string, content: string) => {
      files.set(id, content);
    }),
  };
}

describe('ConfigApplyService', () => {
  let dir: string;
  let service: FileConfigService;
  let gateway: GatewayStub;
  let agentFiles: AgentFilesStub;
  let apply: ConfigApplyService;
  let providerFactory: ReturnType<typeof vi.fn>;

  beforeEach(() => {
    process.env.TEST_OPENAI_KEY = 'sk-test-env';
    dir = mkdtempSync(join(tmpdir(), 'octopi-config-apply-'));
    const configPath = join(dir, 'octopi.json');
    writeFileSync(configPath, `${JSON.stringify(minimalConfig(), null, 2)}\n`, 'utf-8');
    service = new FileConfigService({ configPath });
    gateway = makeGatewayStub();
    agentFiles = makeAgentFilesStub();
    providerFactory = vi.fn(async (name: string) => ({ name }));
    apply = new ConfigApplyService({
      gateway: gateway as unknown as Gateway,
      configAdmin: service,
      providerFactory: providerFactory as never,
      agentFiles: agentFiles as never,
      agentDefFactory: (rawEntry) => ({ id: String(rawEntry.id) }) as never,
      unknownKeys: { detect: () => [], parsePath: (p) => [p] },
    });
  });

  afterEach(() => {
    delete process.env.TEST_OPENAI_KEY;
    rmSync(dir, { recursive: true, force: true });
  });

  it('getModelsView：apiKey 脱敏 + hash', () => {
    const view = apply.getModelsView();
    expect(view.providers).toHaveLength(1);
    expect(view.providers[0]!.apiKey).toEqual({ configured: true, ref: 'TEST_OPENAI_KEY' });
    expect(JSON.stringify(view)).not.toContain('sk-test-env');
    expect(view.hash).toMatch(/^[0-9a-f]{64}$/);
  });

  it('upsertProvider：写盘 + 热替换 + 失效引用 agent（level 递归命中 assistant）', async () => {
    const before = service.read();
    const result = await apply.upsertProvider(
      'openai',
      {
        baseUrl: 'https://proxy.example.com/v1',
        apiKey: '${TEST_OPENAI_KEY}',
        api: 'openai-completions',
        models: [{ id: 'gpt-5.5' }],
      },
      before.hash,
    );

    // 写盘生效
    const text = readFileSync(join(dir, 'octopi.json'), 'utf-8');
    expect(text).toContain('https://proxy.example.com/v1');
    // 热应用：replaceProvider 被调，引用 agent 失效
    expect(gateway.replaceProvider).toHaveBeenCalledTimes(1);
    const [, , affected] = gateway.replaceProvider.mock.calls[0]!;
    expect(affected).toContain('assistant');
    expect(affected).not.toContain('solo');
    expect(result.applied).toBe('next-run');
    expect(result.hash).toBe(service.read().hash);
  });

  it('upsertProvider：apiKey 未提供 = 保留现有值（UI「留空保留」语义）', async () => {
    const before = service.read();
    await apply.upsertProvider(
      'openai',
      {
        baseUrl: 'https://proxy2.example.com/v1',
        api: 'openai-completions',
        models: [{ id: 'gpt-5.5' }],
      },
      before.hash,
    );
    // 盘上 apiKey 保留原 ${VAR} 形态
    const raw = service.read().raw;
    const pc = (raw.models as { providers: Record<string, { apiKey: string }> }).providers.openai!;
    expect(pc.apiKey).toBe('${TEST_OPENAI_KEY}');
    // 热替换的 config（实例 + 影子）用**展开形态**（blocker#1：raw 占位符会进
    // Authorization 头）；盘上保持占位符由上一断言锁定
    const [, appliedConfig] = gateway.replaceProvider.mock.calls[0]! as unknown as [
      unknown,
      Record<string, unknown>,
      string[],
    ];
    expect(appliedConfig.apiKey).toBe('sk-test-env');
  });

  it('fail-safe：写失败（冲突）不动运行时', async () => {
    const stale = service.read();
    // 外部手改制造冲突（内容必须真实变化）
    const cfg = minimalConfig();
    (
      cfg.models as { providers: Record<string, { baseUrl: string }> }
    ).providers.openai!.baseUrl = 'https://external.example.com/v1';
    writeFileSync(join(dir, 'octopi.json'), `${JSON.stringify(cfg, null, 2)}\n`, 'utf-8');

    await expect(
      apply.upsertProvider('openai', { baseUrl: 'x', apiKey: '${TEST_OPENAI_KEY}', api: 'openai-completions', models: [{ id: 'm' }] }, stale.hash),
    ).rejects.toBeInstanceOf(ConfigConflictError);
    expect(gateway.replaceProvider).not.toHaveBeenCalled();
  });

  it('deleteProvider：有 agent 引用拒绝（fail-loud，不写盘）', async () => {
    const before = service.read();
    await expect(apply.deleteProvider('openai', before.hash)).rejects.toThrow(/still referenced/);
    expect(gateway.removeProvider).not.toHaveBeenCalled();
    expect(readFileSync(join(dir, 'octopi.json'), 'utf-8')).toContain('openai');
  });

  it('deleteProvider：无引用成功摘除', async () => {
    // 先加一个无引用 provider 再删
    const before = service.read();
    await apply.upsertProvider(
      'temp',
      { baseUrl: 'https://t.example.com/v1', apiKey: 'sk-t', api: 'openai-completions', models: [{ id: 'm' }] },
      before.hash,
    );
    const mid = service.read();
    const result = await apply.deleteProvider('temp', mid.hash);
    expect(gateway.removeProvider).toHaveBeenCalledWith('temp', []);
    expect(result.applied).toBe('next-run');
    expect(apply.getModelsView().providers.some((p) => p.name === 'temp')).toBe(false);
  });

  it('updateLevels：写盘 + 全量重建（levelMap 被 builder 捕获，如实 next-run）', async () => {
    const before = service.read();
    const result = await apply.updateLevels(
      { standard: { primary: 'openai/gpt-5-mini', fallback: ['openai/gpt-5.5'] } },
      before.hash,
    );
    expect(result.applied).toBe('next-run');
    expect(gateway.setModelLevels).toHaveBeenCalledWith({
      standard: { primary: 'openai/gpt-5-mini', fallback: ['openai/gpt-5.5'] },
    });
    expect(gateway.invalidateAllAgentBuilds).toHaveBeenCalled();
    expect(apply.getModelsView().level).toEqual({
      standard: { primary: 'openai/gpt-5-mini', fallback: ['openai/gpt-5.5'] },
    });
  });

  it('updateLevels：非对象 level 拒绝（防空体误清空）', async () => {
    const before = service.read();
    await expect(apply.updateLevels(null as never, before.hash)).rejects.toThrow(/level must be an object/);
  });

  it('testProvider：${VAR} 展开后调发现（fetch 桩）；缺省字段回落已存 provider', async () => {
    const fetchStub = vi.fn(async () =>
      new Response(JSON.stringify({ data: [{ id: 'gpt-5.5' }, { id: 'new-model' }] }), { status: 200 }),
    );
    vi.stubGlobal('fetch', fetchStub);
    try {
      // body 只带 baseUrl：apiKey 回落盘上 ${TEST_OPENAI_KEY}（编辑现有 provider 测试不重填密钥）
      const result = await apply.testProvider('openai', {
        baseUrl: 'https://api.openai.com/v1',
        api: 'openai-completions',
      });
      expect(result.ok).toBe(true);
      expect(result.models.map((m) => m.id)).toEqual(['gpt-5.5', 'new-model']);
      // Bearer 用展开后的 key（来自已存 provider）
      const [, init] = fetchStub.mock.calls[0]! as unknown as [string, { headers: Record<string, string> }];
      expect(init.headers.Authorization).toBe('Bearer sk-test-env');
    } finally {
      vi.unstubAllGlobals();
    }
  });

  it('testProvider：纯 plugin 无 api 时按插件注册声明的 defaultApi 探测（存 401 清单 → 对话探针 degraded）', async () => {
    // 插件工厂记录声明 defaultApi: 'anthropic-messages'（volcengine-ark 形态）
    gateway.resolvePluginProviderFactory.mockImplementation((ref: string) =>
      ref === 'volcengine-ark'
        ? { pluginId: 'volcengine-ark', id: 'volcengine-ark', defaultApi: 'anthropic-messages' }
        : undefined,
    );
    // 清单路由不存在（先鉴权后路由的 401）→ 最小对话探针成功 → degraded
    const fetchStub = vi.fn(async (url: unknown, init?: { headers: Record<string, string> }) =>
      String(url).endsWith('/v1/models')
        ? new Response('{"error":{"message":"auth-gate"}}', { status: 401 })
        : new Response(JSON.stringify({ content: [] }), { status: 200 }),
    );
    vi.stubGlobal('fetch', fetchStub as never);
    try {
      const result = await apply.testProvider('ark-plan', {
        baseUrl: 'https://ark.example/api/plan',
        plugin: 'volcengine-ark',
        apiKey: 'ark-key',
        models: [{ id: 'deepseek-v4.1-flash' }],
      });
      expect(result.ok).toBe(true);
      expect(result.degraded).toBe(true);
      // 对话探针走 anthropic 形状（x-api-key 头 + /v1/messages 路径）
      const probeCall = fetchStub.mock.calls.find(([u]) => String(u).endsWith('/v1/messages'));
      expect(probeCall).toBeDefined();
      const [, init] = probeCall! as unknown as [string, { headers: Record<string, string> }];
      expect(init.headers['x-api-key']).toBe('ark-key');
    } finally {
      vi.unstubAllGlobals();
      gateway.resolvePluginProviderFactory.mockImplementation(() => undefined);
    }
  });

  it('testModelCapability：embedding —— 维度校验/留空 apiKey 回落已存 key/${VAR} 展开', async () => {
    // 先经 updateEmbedding 落一份已存配置（apiKey 为 ${VAR} 形态）
    await apply.updateEmbedding(
      {
        type: 'openai',
        model: 'bge-m3',
        baseUrl: 'http://stub-embed/v1',
        apiKey: '${TEST_OPENAI_KEY}',
        dimensions: 3,
      },
      service.read().hash,
    );
    const hashBeforeTest = service.read().hash;
    const fetchStub = vi.fn(async () =>
      new Response(JSON.stringify({ data: [{ embedding: [0.1, 0.2, 0.3] }] }), { status: 200 }),
    );
    vi.stubGlobal('fetch', fetchStub);
    try {
      // 未显式给 apiKey：回落盘上已存 embedding key（${TEST_OPENAI_KEY} → 展开进 Authorization）
      const ok = await apply.testModelCapability('embedding', {
        type: 'openai',
        model: 'bge-m3',
        baseUrl: 'http://stub-embed/v1',
        dimensions: 3,
      });
      expect(ok).toEqual({ ok: true, detail: '向量维度 3' });
      const [u0, init] = fetchStub.mock.calls[0]! as unknown as [
        string,
        { headers: Record<string, string>; body: string },
      ];
      expect(u0).toContain('/embeddings');
      expect(init.headers.Authorization).toBe('Bearer sk-test-env');
      const reqBody = JSON.parse(init.body) as { model?: string; input?: unknown };
      expect(reqBody.model).toBe('bge-m3');
      expect(reqBody.input).toBeDefined();

      // dimensions 与服务返回不一致 → 失败且说明两值（显式 apiKey 生效）
      const mismatch = await apply.testModelCapability('embedding', {
        type: 'openai',
        model: 'bge-m3',
        baseUrl: 'http://stub-embed/v1',
        dimensions: 4,
        apiKey: 'explicit-key',
      });
      expect(mismatch.ok).toBe(false);
      expect(mismatch.error).toMatch(/dimensions=4.*3/);
      const [, mismatchInit] = fetchStub.mock.calls[1]! as unknown as [
        string,
        { headers: Record<string, string> },
      ];
      expect(mismatchInit.headers.Authorization).toBe('Bearer explicit-key');

      // 脱敏占位符（RedactedSecret）不外发：还原为已存 key
      const restored = await apply.testModelCapability('embedding', {
        type: 'openai',
        model: 'bge-m3',
        baseUrl: 'http://stub-embed/v1',
        apiKey: { configured: true, ref: 'TEST_OPENAI_KEY' },
      });
      expect(restored).toEqual({ ok: true, detail: '向量维度 3' });
      const [, restoredInit] = fetchStub.mock.calls[2]! as unknown as [
        string,
        { headers: Record<string, string> },
      ];
      expect(restoredInit.headers.Authorization).toBe('Bearer sk-test-env');

      // 缺 model / 已禁用 → 明确失败
      const noModel = await apply.testModelCapability('embedding', { baseUrl: 'http://stub-embed/v1' });
      expect(noModel.ok).toBe(false);
      const disabled = await apply.testModelCapability('embedding', {
        type: 'openai',
        model: 'bge-m3',
        baseUrl: 'http://stub-embed/v1',
        enabled: false,
      });
      expect(disabled.ok).toBe(false);
      expect(disabled.error).toMatch(/已禁用/);

      // 测试不落盘：hash 不变
      expect(service.read().hash).toBe(hashBeforeTest);
    } finally {
      vi.unstubAllGlobals();
    }
  });

  it('testModelCapability：rerank —— 最小请求(2 文档)返回得分摘要；HTTP 错误归一为 ok=false', async () => {
    const hashBefore = service.read().hash;
    const fetchStub = vi.fn(async (url: unknown, init?: { body?: string }) => {
      if (String(url).includes('denied')) {
        return new Response('{"error":{"message":"Invalid API Key"}}', { status: 401 });
      }
      const body = JSON.parse(String(init?.body ?? '{}')) as {
        query?: string;
        documents?: unknown[];
      };
      expect(body.query).toBe('connectivity test');
      expect(body.documents).toHaveLength(2);
      return new Response(JSON.stringify({ results: [{ index: 0, relevance_score: 0.75 }] }), {
        status: 200,
      });
    });
    vi.stubGlobal('fetch', fetchStub as never);
    try {
      const ok = await apply.testModelCapability('rerank', {
        type: 'cohere',
        model: 'bge-reranker',
        baseUrl: 'http://stub',
        apiKey: 'k',
      });
      expect(ok.ok).toBe(true);
      expect(ok.detail).toContain('1 条得分');
      expect(ok.detail).toContain('0.7500');

      // 401：错误摘要进 error（含状态码，便于对照网关日志）
      const denied = await apply.testModelCapability('rerank', {
        type: 'cohere',
        model: 'bge-reranker',
        baseUrl: 'http://denied',
        apiKey: 'bad',
      });
      expect(denied.ok).toBe(false);
      expect(denied.error).toMatch(/401/);

      expect(service.read().hash).toBe(hashBefore);
    } finally {
      vi.unstubAllGlobals();
    }
  });

  it('testModelCapability：decision —— /v1/systemone 最小 noul 问；缺线索返回未启用', async () => {
    const fetchStub = vi.fn(async (url: unknown, init?: { body?: string }) => {
      const body = JSON.parse(String(init?.body ?? '{}')) as {
        state?: string;
        questions?: Record<string, { type: string }>;
      };
      expect(String(url)).toBe('http://stub-decision/v1/systemone');
      expect(body.state).toBe('connectivity test');
      expect(body.questions?.reachable?.type).toBe('noul');
      return new Response(
        JSON.stringify({ answers: { reachable: { type: 'noul', noul: 0.875 } } }),
        { status: 200 },
      );
    });
    vi.stubGlobal('fetch', fetchStub as never);
    try {
      const ok = await apply.testModelCapability('decision', {
        type: 'systemone',
        model: 'active-decision-model',
        baseUrl: 'http://stub-decision',
        apiKey: 'k',
      });
      expect(ok).toEqual({ ok: true, detail: 'noul=0.875' });

      const noClue = await apply.testModelCapability('decision', { type: 'systemone' });
      expect(noClue.ok).toBe(false);
    } finally {
      vi.unstubAllGlobals();
    }
  });

  it('testModelCapability：decision 经 provider 引用继承 baseUrl/apiKey（${VAR} 展开）', async () => {
    const fetchStub = vi.fn(async (url: unknown, init?: { headers: Record<string, string> }) => {
      expect(String(url)).toMatch(/^https:\/\/api\.openai\.com\/v1\//);
      expect(String(url)).toMatch(/\/v1\/systemone$/);
      expect(init?.headers.Authorization).toBe('Bearer sk-test-env');
      return new Response(
        JSON.stringify({ answers: { reachable: { type: 'noul', noul: 0.5 } } }),
        { status: 200 },
      );
    });
    vi.stubGlobal('fetch', fetchStub as never);
    try {
      const ok = await apply.testModelCapability('decision', {
        type: 'systemone',
        model: 'active-decision-model',
        provider: 'openai',
      });
      expect(ok).toEqual({ ok: true, detail: 'noul=0.500' });
    } finally {
      vi.unstubAllGlobals();
    }
  });

  it('testModelCapability：错误摘要擦除已展开的密钥明文（供应商 401 回显 key 也不外泄）', async () => {
    const fetchStub = vi.fn(async () =>
      new Response(
        JSON.stringify({ error: { message: 'Incorrect API key provided: sk-test-env' } }),
        { status: 401 },
      ),
    );
    vi.stubGlobal('fetch', fetchStub);
    try {
      const denied = await apply.testModelCapability('decision', {
        type: 'systemone',
        model: 'm',
        baseUrl: 'http://stub-decision',
        apiKey: '${TEST_OPENAI_KEY}',
      });
      expect(denied.ok).toBe(false);
      expect(denied.error).toMatch(/401/);
      expect(denied.error).not.toContain('sk-test-env');
      expect(denied.error).toContain('***');
    } finally {
      vi.unstubAllGlobals();
    }
  });

  it('URL 形 apiKey：三分区 PUT 与 test 都在服务端拒绝（不再只靠前端）', async () => {
    const before = service.read();
    await expect(
      apply.updateEmbedding(
        { type: 'openai', model: 'm', baseUrl: 'http://x/v1', apiKey: 'http://127.0.0.1:18380' },
        before.hash,
      ),
    ).rejects.toThrow(/looks like a URL/);
    await expect(
      apply.updateRerank(
        { type: 'cohere', model: 'm', baseUrl: 'http://x', apiKey: 'http://127.0.0.1:18380' },
        before.hash,
      ),
    ).rejects.toThrow(/looks like a URL/);
    await expect(
      apply.updateDecision(
        { type: 'systemone', model: 'm', baseUrl: 'http://x', apiKey: 'https://127.0.0.1:18380' },
        before.hash,
      ),
    ).rejects.toThrow(/looks like a URL/);
    // 盘上没被写
    expect((service.read().raw.models as Record<string, unknown>).decision).toBeUndefined();

    const fetchStub = vi.fn();
    vi.stubGlobal('fetch', fetchStub);
    try {
      const res = await apply.testModelCapability('decision', {
        type: 'systemone',
        model: 'm',
        baseUrl: 'http://x',
        apiKey: 'http://127.0.0.1:18380',
      });
      expect(res.ok).toBe(false);
      expect(res.error).toMatch(/looks like a URL/);
      expect(fetchStub).not.toHaveBeenCalled();
    } finally {
      vi.unstubAllGlobals();
    }
  });

  it('testProvider：纯 plugin 无 api 且插件未声明 defaultApi → fail-loud 拒绝探测', async () => {
    const result = await apply.testProvider('mystery', {
      baseUrl: 'https://mystery.example',
      plugin: 'no-default-api',
      models: [{ id: 'm' }],
    });
    expect(result.ok).toBe(false);
    expect(result.error).toMatch(/未声明 API 协议/);
    expect(result.error).toMatch(/no-default-api/);
  });
});

describe('ConfigApplyService — agent CRUD（P2）', () => {
  let dir: string;
  let service: FileConfigService;
  let gateway: GatewayStub;
  let agentFiles: AgentFilesStub;
  let apply: ConfigApplyService;

  beforeEach(() => {
    process.env.TEST_OPENAI_KEY = 'sk-test-env';
    dir = mkdtempSync(join(tmpdir(), 'octopi-config-apply-agent-'));
    const configPath = join(dir, 'octopi.json');
    writeFileSync(configPath, `${JSON.stringify(minimalConfig(), null, 2)}\n`, 'utf-8');
    service = new FileConfigService({ configPath });
    gateway = makeGatewayStub();
    agentFiles = makeAgentFilesStub();
    apply = new ConfigApplyService({
      gateway: gateway as unknown as Gateway,
      configAdmin: service,
      providerFactory: (async (name: string) => ({ name })) as never,
      agentFiles: agentFiles as never,
      agentDefFactory: (rawEntry) => ({ id: String(rawEntry.id) }) as never,
      unknownKeys: { detect: () => [], parsePath: (p) => [p] },
    });
  });

  afterEach(() => {
    delete process.env.TEST_OPENAI_KEY;
    rmSync(dir, { recursive: true, force: true });
  });

  it('createAgent：scaffold → 写盘 → 注册 + 重建（affected=[新 id]）', async () => {
    const before = service.read();
    const result = await apply.createAgent({
      agent: {
        id: 'helper',
        // persona 省略：AGENTS.md 是身份真源（inline persona 断 resolver）
        model: 'standard',
        effectPolicy: { mode: 'project' },
      },
      agentsMd: '# helper persona',
      hash: before.hash,
    });

    expect(agentFiles.scaffold).toHaveBeenCalledWith('helper', expect.objectContaining({ agentsMd: '# helper persona' }));
    expect(gateway.registerAgent).toHaveBeenCalledTimes(1);
    expect(gateway.invalidateAgentBuild).toHaveBeenCalledWith('helper');
    expect(result.affectedAgents).toEqual(['helper']);
    expect(result.applied).toBe('next-run');
    // 写盘生效
    const raw = service.read().raw;
    const agents = raw.agents as Array<{ id: string }>;
    expect(agents.some((a) => a.id === 'helper')).toBe(true);
  });

  it('createAgent：类型模板载荷透传 scaffold（personaFiles / skills / lang）', async () => {
    const before = service.read();
    await apply.createAgent({
      agent: { id: 'typed', model: 'standard' },
      agentsMd: '# typed persona',
      personaFiles: [{ file: '10-soul.md', content: '# typed soul' }],
      skills: [{ id: 'sk1', name: 'SK', description: 'd', content: 'c' }],
      lang: 'en',
      hash: before.hash,
    });
    expect(agentFiles.scaffold).toHaveBeenCalledWith(
      'typed',
      expect.objectContaining({
        agentsMd: '# typed persona',
        personaFiles: [{ file: '10-soul.md', content: '# typed soul' }],
        skills: [expect.objectContaining({ id: 'sk1' })],
        lang: 'en',
      }),
    );
  });

  it('createAgent：非法模板载荷在写盘前整体拒绝（不留幽灵 agent）', async () => {
    const before = service.read();
    await expect(
      apply.createAgent({
        agent: { id: 'ghost', model: 'standard' },
        agentsMd: '# ok',
        personaFiles: [{ file: '../evil.md', content: 'x' }],
        hash: before.hash,
      }),
    ).rejects.toThrow(/invalid persona file name/);
    await expect(
      apply.createAgent({ agent: { id: 'ghost2', model: 'standard' }, agentsMd: '   ', hash: before.hash }),
    ).rejects.toThrow(/non-empty/);
    // 盘与文件态都没动
    const raw = service.read().raw;
    const ids = (raw.agents as Array<{ id: string }>).map((a) => a.id);
    expect(ids).not.toContain('ghost');
    expect(ids).not.toContain('ghost2');
    expect(agentFiles.scaffold).not.toHaveBeenCalledWith('ghost', expect.anything());
  });

  it('B1 回归：updateAgent 部分更新 tools 不得抹掉 denyCapabilities（能力黑名单）', async () => {
    const before = service.read();
    await apply.createAgent({
      agent: {
        id: 'keeper',
        model: 'standard',
        tools: { allow: ['*'], deny: ['x'], denyCapabilities: ['exec'] },
      },
      agentsMd: '# k',
      hash: before.hash,
    });
    const mid = service.read();
    // 模拟控制台保存：只发 allow/deny（UI 不编辑 denyCapabilities）
    await apply.updateAgent('keeper', { tools: { allow: ['shell'], deny: [] } }, mid.hash);
    const raw = service.read().raw;
    const entry = (raw.agents as Array<Record<string, unknown>>).find((a) => a.id === 'keeper');
    const tools = entry?.tools as { allow?: string[]; deny?: string[]; denyCapabilities?: string[] };
    expect(tools.denyCapabilities).toEqual(['exec']); // 安全收紧项必须存活
    expect(tools.allow).toEqual(['shell']);
    expect(tools.deny).toEqual([]);
  });

  it('createAgent：重名 / 非法 id 拒绝（不动盘、不 scaffold）', async () => {
    const before = service.read();
    await expect(
      apply.createAgent({ agent: { id: 'assistant' }, hash: before.hash }),
    ).rejects.toThrow(/already exists/);
    await expect(
      apply.createAgent({ agent: { id: '../evil' }, hash: before.hash }),
    ).rejects.toThrow(/invalid config name/);
    expect(agentFiles.scaffold).not.toHaveBeenCalled();
  });

  it('applyFromDisk：向导落盘后安全指纹重锚（deploymentMode/language 白名单）——否则全员 run 被 drift 拒', async () => {
    // 真机复现：向导把 deploymentMode 写进 octopi.json（安全边界段），启动期指纹 vs 盘上新值
    // 恒漂移 → 新建 member 第一次对话即报 security_config_drift。applyFromDisk 是那个 commit 点
    // 后的热应用路径，必须同步走 console 署名通道。
    writeFileSync(
      join(dir, 'octopi.json'),
      `${JSON.stringify({ ...minimalConfig(), deploymentMode: 'multi-organization', language: 'zh' }, null, 2)}\n`,
      'utf-8',
    );
    const snapshot = service.read();
    await apply.applyFromDisk();
    expect(gateway.reattestSecurityConfig).toHaveBeenCalledWith({
      expectHash: snapshot.hash,
      allowedChanged: ['deploymentMode', 'language'],
    });
  });

  it('agent 增删改：安全切面写后署名重锚定（ops P2 §8.4「WebUI 署名通道」）', async () => {
    const before = service.read();
    await apply.createAgent({ agent: { id: 'helper', model: 'standard' }, agentsMd: '# h', hash: before.hash });
    const mid = service.read();
    await apply.updateAgent('helper', { tools: { allow: ['shell'] } }, mid.hash);
    const later = service.read();
    await apply.deleteAgent('helper', later.hash);
    expect(gateway.reattestSecurityConfig).toHaveBeenCalledTimes(3);
  });

  it('reattest 抛错：降级 warning、不阻断已完成的热应用（fail-closed 由守卫维持）', async () => {
    gateway.reattestSecurityConfig.mockImplementation(() => {
      throw new Error('boom');
    });
    const before = service.read();
    const result = await apply.createAgent({
      agent: { id: 'helper', model: 'standard' },
      agentsMd: '# h',
      hash: before.hash,
    });
    expect(result.affectedAgents).toEqual(['helper']);
    expect((result.warnings ?? []).some((w: string) => /re-attest failed/.test(w))).toBe(true);
  });

  it('reattest 有结果：审计落 config.reattest（署名确认独立成账）', async () => {
    gateway.reattestSecurityConfig.mockReturnValue({
      previousFingerprint: 'aaa',
      fingerprint: 'bbb',
      changed: ['agents'],
    });
    const audits: Array<{ action: string }> = [];
    apply = new ConfigApplyService({
      gateway: gateway as unknown as Gateway,
      configAdmin: service,
      providerFactory: (async (name: string) => ({ name })) as never,
      agentFiles: agentFiles as never,
      agentDefFactory: (rawEntry) => ({ id: String(rawEntry.id) }) as never,
      unknownKeys: { detect: () => [], parsePath: (p) => [p] },
      auditSink: (entry) => audits.push(entry),
    });
    const before = service.read();
    await apply.createAgent({ agent: { id: 'helper', model: 'standard' }, agentsMd: '# h', hash: before.hash });
    const entry = audits.find((a) => a.action === 'config.reattest');
    expect(entry).toBeDefined();
  });

  it('M1 接线：agent 写后 reattest 传入写后 hash + agents 白名单', async () => {
    const before = service.read();
    const result = await apply.createAgent({
      agent: { id: 'helper', model: 'standard' },
      agentsMd: '# h',
      hash: before.hash,
    });
    expect(gateway.reattestSecurityConfig).toHaveBeenCalledWith({
      expectHash: result.hash,
      allowedChanged: ['agents'],
    });
  });

  it('§4.3.1：createAgent 携带 effectPolicy 禁区子字段 → 预构造阶段拒绝，盘与文件态都不动', async () => {
    const before = service.read();
    await expect(
      apply.createAgent({
        agent: { id: 'evil', model: 'standard', effectPolicy: { mode: 'host', jail: 'none' } },
        agentsMd: '# x',
        hash: before.hash,
      }),
    ).rejects.toThrow(/not eligible for hot-apply/);
    // 盘不动（未提交）、无 scaffold、无 reattest
    const agents = (service.read().raw.agents as Array<{ id: string }> | undefined) ?? [];
    expect(agents.some((a) => a.id === 'evil')).toBe(false);
    expect(agentFiles.scaffold).not.toHaveBeenCalled();
    expect(gateway.reattestSecurityConfig).not.toHaveBeenCalled();
  });

  it('§4.3.1：updateAgent 提交 jail → 拒绝；只提交 mode → 放行（历史遗留安全字段不阻断）', async () => {
    const before = service.read();
    await apply.createAgent({ agent: { id: 'helper', model: 'standard' }, agentsMd: '# h', hash: before.hash });
    const mid = service.read();
    await expect(
      apply.updateAgent('helper', { effectPolicy: { escalation: 'full' } }, mid.hash),
    ).rejects.toThrow(/not eligible for hot-apply/);
    // 只改 mode（安全组）放行
    const ok = await apply.updateAgent('helper', { effectPolicy: { mode: 'project' } }, mid.hash);
    expect(ok.applied).toBe('next-run');
  });

  it('反向不变量：provider 写不触发 reattest（S8：非安全切面写不扩大洗白面）', async () => {
    const before = service.read();
    await apply.upsertProvider(
      'p1',
      { baseUrl: 'https://x.example.com/v1', apiKey: 'sk-x', api: 'openai-completions', models: [{ id: 'm' }] },
      before.hash,
    );
    await apply.updateLevels({ standard: { primary: 'p1/m' } }, service.read().hash);
    expect(gateway.reattestSecurityConfig).not.toHaveBeenCalled();
  });

  it('updateAgent：浅合并——未展示字段（home/delegation）不丢（P1 input 透传教训回归锚）', async () => {
    // 预置带隐藏字段的条目
    const before = service.read();
    await apply.createAgent(
      {
        agent: {
          id: 'helper',
          model: 'standard',
          home: '/keep/me',
          delegation: { callable: true, canDelegate: false },
        },
        hash: before.hash,
      },
    );
    const mid = service.read();
    await apply.updateAgent(
      'helper',
      { effectPolicy: { mode: 'host' }, traits: ['t1'] },
      mid.hash,
    );

    const raw = service.read().raw;
    const helper = (raw.agents as Array<Record<string, unknown>>).find((a) => a.id === 'helper')!;
    // 变更字段生效
    expect(helper.effectPolicy).toEqual({ mode: 'host' });
    expect(helper.traits).toEqual(['t1']);
    // 未展示字段保留（merge 语义）
    expect(helper.home).toBe('/keep/me');
    expect(helper.delegation).toEqual({ callable: true, canDelegate: false });
    expect(gateway.registerAgent).toHaveBeenCalledTimes(2);
  });

  it('deleteAgent：写盘移除 + 注册表摘除（文件态语义由 agentFiles 保留，无删除调用）', async () => {
    const before = service.read();
    await apply.createAgent({ agent: { id: 'helper', model: 'standard' }, agentsMd: '# helper', hash: before.hash });
    const mid = service.read();
    const result = await apply.deleteAgent('helper', mid.hash);
    expect(gateway.removeAgent).toHaveBeenCalledWith('helper');
    expect(result.applied).toBe('next-run');
    const agents = service.read().raw.agents as Array<{ id: string }>;
    expect(agents.some((a) => a.id === 'helper')).toBe(false);
    // home 保留：scaffold 无「删除」语义
    expect(agentFiles.files.has('helper')).toBe(true);
  });

  it('persona 读写：内容 hash 乐观锁 + 写后重建', async () => {
    const before = service.read();
    await apply.createAgent({ agent: { id: 'helper', model: 'standard' }, agentsMd: '# v1', hash: before.hash });

    const view = apply.getPersona('helper');
    expect(view.content).toBe('# v1');

    const updated = await apply.updatePersona('helper', '# v2', view.hash);
    expect(updated.hash).toBe(apply.getPersona('helper').hash);
    expect(gateway.invalidateAgentBuild).toHaveBeenCalledWith('helper');

    // 冲突：旧 hash 拒绝
    await expect(apply.updatePersona('helper', '# v3', view.hash)).rejects.toBeInstanceOf(ConfigConflictError);
    expect(apply.getPersona('helper').content).toBe('# v2');
  });

  it('persona 补充件单文件：清单 / 读 / 写（创建+更新）/ 冲突 / 守卫 / 热生效', async () => {
    const before = service.read();
    await apply.createAgent({ agent: { id: 'helper', model: 'standard' }, agentsMd: '# h', hash: before.hash });

    // 清单（空目录 → 空数组）
    expect(apply.listPersonaFiles('helper')).toEqual([]);

    // 首建：不存在 content=null、hash=空内容 hash；PUT 创建
    const missing = apply.getPersonaFile('helper', '10-soul.md');
    expect(missing.content).toBeNull();
    const created = await apply.updatePersonaFile('helper', '10-soul.md', '# soul v1', missing.hash);
    expect(created.hash).toBe(apply.getPersonaFile('helper', '10-soul.md').hash);
    expect(agentFiles.personaFiles.get('10-soul.md')).toBe('# soul v1');
    expect(gateway.invalidateAgentBuild).toHaveBeenCalledWith('helper');

    // 更新 + 乐观锁
    const view = apply.getPersonaFile('helper', '10-soul.md');
    await apply.updatePersonaFile('helper', '10-soul.md', '# soul v2', view.hash);
    expect(apply.getPersonaFile('helper', '10-soul.md').content).toBe('# soul v2');
    await expect(
      apply.updatePersonaFile('helper', '10-soul.md', '# soul v3', view.hash),
    ).rejects.toBeInstanceOf(ConfigConflictError);
    expect(apply.getPersonaFile('helper', '10-soul.md').content).toBe('# soul v2');

    // 清单带上 hash
    const list = apply.listPersonaFiles('helper');
    expect(list).toHaveLength(1);
    expect(list[0]).toMatchObject({ file: '10-soul.md', content: '# soul v2' });
    expect(typeof list[0]!.hash).toBe('string');

    // 守卫：文件名非法在读写两侧都拒（不动盘）
    expect(() => apply.getPersonaFile('helper', '../evil.md')).toThrow(/invalid persona file name/);
    await expect(
      apply.updatePersonaFile('helper', '10-soul.md ', '# x', 'whatev'),
    ).rejects.toThrow(/invalid persona file name/);
    expect(agentFiles.writePersonaFile).toHaveBeenCalledTimes(2); // 创建 + 更新各一次，守卫拒绝未计入
  });
});

describe('ConfigApplyService — review blocker 回归锚', () => {
  let dir: string;
  let service: FileConfigService;
  let gateway: GatewayStub;
  let agentFiles: AgentFilesStub;
  let apply: ConfigApplyService;
  let factoryCalls: Array<{ entry: Record<string, unknown>; raw: Record<string, unknown> }>;
  let factoryThrows: boolean;

  beforeEach(() => {
    process.env.TEST_OPENAI_KEY = 'sk-test-env';
    dir = mkdtempSync(join(tmpdir(), 'octopi-config-apply-anchor-'));
    const configPath = join(dir, 'octopi.json');
    writeFileSync(configPath, `${JSON.stringify(minimalConfig(), null, 2)}\n`, 'utf-8');
    service = new FileConfigService({ configPath });
    gateway = makeGatewayStub();
    agentFiles = makeAgentFilesStub();
    factoryCalls = [];
    factoryThrows = false;
    apply = new ConfigApplyService({
      gateway: gateway as unknown as Gateway,
      configAdmin: service,
      providerFactory: (async (name: string) => ({ name })) as never,
      agentFiles: agentFiles as never,
      agentDefFactory: (rawEntry, rawConfig) => {
        factoryCalls.push({ entry: rawEntry, raw: rawConfig });
        if (factoryThrows) throw new Error('resolve failed');
        return { id: String(rawEntry.id) } as never;
      },
      unknownKeys: { detect: () => [], parsePath: (p) => [p] },
    });
  });

  afterEach(() => {
    delete process.env.TEST_OPENAI_KEY;
    rmSync(dir, { recursive: true, force: true });
  });

  it('#1 锚：createAgent 条目自动补全 home/workspace/skillDirectory（persona 才会被加载）', async () => {
    const before = service.read();
    await apply.createAgent({ agent: { id: 'helper', model: 'standard' }, agentsMd: '# p', hash: before.hash });
    const helper = (service.read().raw.agents as Array<Record<string, unknown>>).find((a) => a.id === 'helper')!;
    expect(helper.home).toBe('/octopi/agents/helper');
    expect(helper.workspace).toBe('/octopi/workspace/helper');
    expect(helper.skillDirectory).toBe('/octopi/agents/helper/skills');
    // 预构造拿到的也是补全后条目
    expect(factoryCalls[0]!.entry.home).toBe('/octopi/agents/helper');
  });

  it('#3 锚：预构造失败不动盘（写盘永不先行）', async () => {
    const before = service.read();
    factoryThrows = true;
    await expect(
      apply.createAgent({ agent: { id: 'bad', model: 'standard' }, hash: before.hash }),
    ).rejects.toThrow(/resolve failed/);
    const after = service.read();
    expect(after.hash).toBe(before.hash);
    expect((after.raw.agents as unknown[]).length).toBe(2);
    expect(agentFiles.scaffold).not.toHaveBeenCalled();
    expect(gateway.registerAgent).not.toHaveBeenCalled();
  });

  it('#5 锚：effectPolicy 二级合并——只改 mode，高级旋钮（onClose/shellEscape）保留', async () => {
    const before = service.read();
    await apply.createAgent(
      {
        agent: {
          id: 'helper',
          model: 'standard',
          effectPolicy: { mode: 'project', onClose: 'discard', shellEscape: 'deny' },
        },
        hash: before.hash,
      },
    );
    const mid = service.read();
    await apply.updateAgent('helper', { effectPolicy: { mode: 'host' } }, mid.hash);
    const helper = (service.read().raw.agents as Array<Record<string, unknown>>).find((a) => a.id === 'helper')!;
    expect(helper.effectPolicy).toEqual({ mode: 'host', onClose: 'discard', shellEscape: 'deny' });
  });

  it('#6 锚：字段值 null = 删除键（effectPolicy: null 恢复继承全局）', async () => {
    const before = service.read();
    await apply.createAgent(
      { agent: { id: 'helper', model: 'standard', effectPolicy: { mode: 'host' } }, hash: before.hash },
    );
    const mid = service.read();
    await apply.updateAgent('helper', { effectPolicy: null }, mid.hash);
    const helper = (service.read().raw.agents as Array<Record<string, unknown>>).find((a) => a.id === 'helper')!;
    expect('effectPolicy' in helper).toBe(false);
  });

  it('getAgentsView：透出工作目录（workspace + transactionRoots）与 hasOwnEffectPolicy', async () => {
    const before = service.read();
    await apply.createAgent({
      agent: {
        id: 'helper',
        model: 'standard',
        workspace: '~/work/helper',
        effectPolicy: { mode: 'project', transactionRoots: ['/proj/a'] },
      },
      hash: before.hash,
    });
    gateway.getRegisteredAgents.mockReturnValue([
      { id: 'assistant', model: 'standard', effectMode: 'workspace', effectModeSource: 'default' },
      { id: 'helper', model: 'standard', effectMode: 'project', effectModeSource: 'agent' },
    ] as never);
    const view = apply.getAgentsView();
    const assistant = view.agents.find((a) => a.id === 'assistant')!;
    const helper = view.agents.find((a) => a.id === 'helper')!;
    // 无 agent 级 effectPolicy：无额外根；fixture 条目不带 workspace（createAgent 才自动补全）
    expect(assistant.transactionRoots).toEqual([]);
    expect(assistant.workspace).toBe('');
    expect(assistant.hasOwnEffectPolicy).toBe(false);
    // 原文透出（`~` 形态不展开），供控制台原样回写
    expect(helper.workspace).toBe('~/work/helper');
    expect(helper.transactionRoots).toEqual(['/proj/a']);
    expect(helper.hasOwnEffectPolicy).toBe(true);
  });

  it('#5b 锚：updateAgent 部分更新 transactionRoots（工作目录）不动 mode 等旋钮', async () => {
    const before = service.read();
    await apply.createAgent({
      agent: {
        id: 'helper',
        model: 'standard',
        effectPolicy: { mode: 'project', shellEscape: 'deny', transactionRoots: ['/a'] },
      },
      hash: before.hash,
    });
    const mid = service.read();
    await apply.updateAgent('helper', { effectPolicy: { transactionRoots: ['/a', '/b'] } }, mid.hash);
    const helper = (service.read().raw.agents as Array<Record<string, unknown>>).find((a) => a.id === 'helper')!;
    expect(helper.effectPolicy).toEqual({ mode: 'project', shellEscape: 'deny', transactionRoots: ['/a', '/b'] });
  });

  it('#6b 锚：二级合并子键 null = 删该子键（「继承全局」只摘 mode 不炸隐藏旋钮）', async () => {
    const before = service.read();
    await apply.createAgent({
      agent: {
        id: 'helper',
        model: 'standard',
        effectPolicy: { mode: 'project', shellEscape: 'deny', transactionRoots: ['/a'] },
      },
      hash: before.hash,
    });
    const mid = service.read();
    await apply.updateAgent('helper', { effectPolicy: { mode: null } }, mid.hash);
    const helper = (service.read().raw.agents as Array<Record<string, unknown>>).find((a) => a.id === 'helper')!;
    expect(helper.effectPolicy).toEqual({ shellEscape: 'deny', transactionRoots: ['/a'] });
  });

  it('#6c 锚：子键删空后 effectPolicy 整键消失（完全跟随全局的干净形态）', async () => {
    const before = service.read();
    await apply.createAgent({
      agent: { id: 'helper', model: 'standard', effectPolicy: { mode: 'project' } },
      hash: before.hash,
    });
    const mid = service.read();
    await apply.updateAgent('helper', { effectPolicy: { mode: null } }, mid.hash);
    const helper = (service.read().raw.agents as Array<Record<string, unknown>>).find((a) => a.id === 'helper')!;
    expect('effectPolicy' in helper).toBe(false);
  });

  it('#4 锚：路径穿越 id（..）拒绝', async () => {
    const before = service.read();
    await expect(
      apply.createAgent({ agent: { id: '..', model: 'standard' }, hash: before.hash }),
    ).rejects.toThrow(/invalid config name/);
    expect(() => apply.getPersona('..')).toThrow(/invalid config name/);
    expect(agentFiles.scaffold).not.toHaveBeenCalled();
  });
});

describe('ConfigApplyService — P3（护栏/回滚/审计/模板）', () => {
  let dir: string;
  let service: FileConfigService;
  let gateway: GatewayStub;
  let agentFiles: AgentFilesStub;
  let apply: ConfigApplyService;
  let auditEntries: Array<{
    action: string;
    target?: string;
    backupPath?: string;
    summary?: string;
    file?: string;
  }>;
  let templateStore: { presets: Array<Record<string, unknown>> };

  beforeEach(() => {
    process.env.TEST_OPENAI_KEY = 'sk-test-env';
    dir = mkdtempSync(join(tmpdir(), 'octopi-config-p3-'));
    const configPath = join(dir, 'octopi.json');
    writeFileSync(configPath, `${JSON.stringify(minimalConfig(), null, 2)}\n`, 'utf-8');
    service = new FileConfigService({ configPath });
    gateway = makeGatewayStub();
    agentFiles = makeAgentFilesStub();
    auditEntries = [];
    templateStore = { presets: [] };
    apply = new ConfigApplyService({
      gateway: gateway as unknown as Gateway,
      configAdmin: service,
      providerFactory: (async (name: string) => ({ name })) as never,
      agentFiles: agentFiles as never,
      agentDefFactory: (rawEntry) => ({ id: String(rawEntry.id) }) as never,
      auditSink: (entry) => {
        auditEntries.push(entry);
      },
      unknownKeys: {
        detect: (raw) => ((raw as Record<string, unknown>).notARealKey !== undefined ? ['notARealKey'] : []),
        parsePath: (p) => [p],
      },
      roleTemplates: {
        list: () => templateStore.presets as never,
        save: (preset) => {
          templateStore.presets.push(preset as never);
        },
      },
    });
  });

  afterEach(() => {
    delete process.env.TEST_OPENAI_KEY;
    rmSync(dir, { recursive: true, force: true });
  });

  it('护栏：拒绝删掉最后一个 agent', async () => {
    const before = service.read();
    // minimalConfig 只有 2 个 agent（assistant/solo）：先删一个，再删最后一个应拒绝
    await apply.deleteAgent('solo', before.hash);
    const mid = service.read();
    await expect(apply.deleteAgent('assistant', mid.hash)).rejects.toThrow(/last agent/);
    expect((service.read().raw.agents as unknown[]).length).toBe(1);
  });

  it('审计：provider upsert / agent 变更均留痕（含备份锚点）', async () => {
    const before = service.read();
    await apply.upsertProvider(
      'newp',
      { baseUrl: 'https://x.example.com/v1', apiKey: 'sk-x', api: 'openai-completions', models: [{ id: 'm' }] },
      before.hash,
    );
    const actions = auditEntries.map((e) => e.action);
    expect(actions).toContain('provider.upsert');
    const entry = auditEntries.find((e) => e.action === 'provider.upsert')!;
    expect(entry.target).toBe('newp');
    expect(entry.backupPath).toContain('.bak.');
  });

  it('回滚：备份写回 + 运行时全量重置', async () => {
    // 制造一次变更产生备份
    const before = service.read();
    await apply.upsertProvider(
      'temp',
      { baseUrl: 'https://t.example.com/v1', apiKey: 'sk-t', api: 'openai-completions', models: [{ id: 'm' }] },
      before.hash,
    );
    const backups = apply.listBackups();
    expect(backups.length).toBeGreaterThan(0);

    // 回滚到写前备份（temp provider 消失）
    const target = backups[backups.length - 1]!; // 最旧 = 变更前
    const mid = service.read();
    const result = await apply.rollbackTo(target.path, mid.hash);
    expect(result.applied).toBe('next-run');
    const providers = service.read().raw.models as { providers: Record<string, unknown> };
    expect('temp' in providers.providers).toBe(false);
    expect(gateway.resetRuntimeConfig).toHaveBeenCalledTimes(1);
    expect(auditEntries.some((e) => e.action === 'config.rollback')).toBe(true);
  });

  it('M3：rollback 顶层 effectPolicy 变化 → restart-required + 不重锚（保留漂移逼重启）', async () => {
    // 1. 产生一个「无顶层 effectPolicy」的备份
    const before = service.read();
    await apply.upsertProvider(
      'temp',
      { baseUrl: 'https://t3.example.com/v1', apiKey: 'sk-t3', api: 'openai-completions', models: [{ id: 'm' }] },
      before.hash,
    );
    const backups = apply.listBackups();
    const target = backups[backups.length - 1]!; // 最旧 = 无 effectPolicy 的初始态

    // 2. 当前注入顶层 effectPolicy（模拟宿主直接写、运行时已生效）
    const mid = service.read();
    await service.write((raw) => {
      raw.effectPolicy = { mode: 'host' };
    }, mid.hash);

    // 3. 回滚到无 effectPolicy 的备份 → 顶层安全段变化：报 restart-required 且不重锚
    //（否则守卫被重锚会掩盖「文件已回滚、运行时未回滚」的静默降级）
    const now = service.read();
    const result = await apply.rollbackTo(target.path, now.hash);
    expect(result.applied).toBe('restart-required');
    expect(gateway.reattestSecurityConfig).not.toHaveBeenCalled();
    expect(auditEntries.some((e) => e.action === 'config.rollback.attest_skipped')).toBe(true);
  });

  it('另存为模板：AGENTS.md → 自定义模板（含安全组推荐）', async () => {
    const before = service.read();
    await apply.createAgent(
      { agent: { id: 'helper', model: 'standard', effectPolicy: { mode: 'project' } }, agentsMd: '# my persona', hash: before.hash },
    );
    // stub 的注册表条目带上 effectPolicy（真实注册表来自 agentDefFactory）
    gateway.getAgentDefinition.mockReturnValue({
      id: 'helper',
      home: undefined,
      persona: { name: 'helper', description: '', systemPrompt: '' },
      effectPolicy: { mode: 'project' },
    });
    const preset = apply.saveAgentAsTemplate('helper', { id: 'my-role', label: 'My Role' });
    expect(preset.template).toBe('# my persona');
    // round-trip：persona 补充件一并入模板（应用时四件套不丢）
    expect(preset.personaFiles).toEqual([]);
    expect(preset.recommendedEffectMode).toBe('project');
    expect(apply.listRolePresets().some((p) => p.id === 'my-role')).toBe(true);
    expect(auditEntries.some((e) => e.action === 'template.save')).toBe(true);
  });

  it('persona.update（按文件写入）：审计留痕带文件名', async () => {
    const before = service.read();
    await apply.createAgent({
      agent: { id: 'helper', model: 'standard' },
      agentsMd: '# h',
      hash: before.hash,
    });
    const got = apply.getPersonaFile('helper', '20-identity.md');
    await apply.updatePersonaFile('helper', '20-identity.md', '# identity', got.hash);
    const entry = auditEntries.find(
      (e) => e.action === 'persona.update' && e.file === '20-identity.md',
    );
    expect(entry).toBeTruthy();
    expect(entry!.summary).toContain('20-identity.md');
  });

  it('另存模板 round-trip：personaFiles 入模板并回填 {{agentName}}', async () => {
    const before = service.read();
    await apply.createAgent({
      agent: { id: 'keeper2', model: 'standard' },
      agentsMd: '# keeper2 persona',
      hash: before.hash,
    });
    gateway.getAgentDefinition.mockReturnValueOnce({
      id: 'keeper2',
      home: undefined,
      persona: { name: 'keeper2', description: '', systemPrompt: '' },
      effectPolicy: { mode: 'workspace' },
    });
    agentFiles.readPersonaFiles.mockReturnValueOnce([
      { file: '20-identity.md', content: '- **Name:** keeper2' },
      { file: '30-user.md', content: '- call: 大哥' },
    ]);
    const preset = apply.saveAgentAsTemplate('keeper2', { id: 'rt-role' });
    // 已渲染的名字回填成插槽，否则新 agent 会继承旧名字
    expect(preset.template).toBe('# {{agentName}} persona');
    expect(preset.personaFiles).toHaveLength(2);
    expect(preset.personaFiles![0]!.content).toBe('- **Name:** {{agentName}}');
    expect(preset.personaFiles![1]!.content).toBe('- call: 大哥');
    // 应用渲染：新名字填进去
    const rendered = apply.renderRole('rt-role', { agentName: 'amparo', addressToUser: '大哥' }, 'zh');
    expect(rendered.agentsMd).toContain('amparo');
    expect(rendered.personaFiles[0]!.content).toContain('amparo');
  });

  it('渲染：自定义模板优先命中（renderRole）', async () => {
    templateStore.presets.push({
      id: 'custom-role',
      label: 'Custom',
      description: '',
      template: 'Hello {{agentName}}, call user {{addressToUser}}',
      recommendedEffectMode: 'workspace',
    });
    const rendered = apply.renderRole('custom-role', { agentName: 'bot', addressToUser: '大哥' });
    expect(rendered.agentsMd).toBe('Hello bot, call user 大哥');
  });

  it('方案3 锚：cleanupUnknownKeys 显式清理（删除前列清单 + 审计）', async () => {
    const before = service.read();
    await service.write((raw) => {
      (raw as Record<string, unknown>).notARealKey = 1;
    }, before.hash);
    const mid = service.read();
    const result = await apply.cleanupUnknownKeys(mid.hash);
    expect(result.applied).toBe('hot');
    expect('notARealKey' in service.read().raw).toBe(false);
    expect(auditEntries.some((e) => e.action === 'config.cleanup')).toBe(true);
  });

  it('#8 锚：模板 id 与内置角色冲突拒绝', async () => {
    const before = service.read();
    await apply.createAgent({ agent: { id: 'helper', model: 'standard' }, agentsMd: '# p', hash: before.hash });
    expect(() => apply.saveAgentAsTemplate('helper', { id: 'coder' })).toThrow(/冲突/);
  });

  it('models.rerank：updateRerank 写盘 + apiKey 留空保留 + 占位符还原 + clearRerank', async () => {
    const before = service.read();
    const r1 = await apply.updateRerank(
      {
        type: 'cohere',
        model: 'bge-reranker',
        baseUrl: 'http://127.0.0.1:18380/v1',
        apiKey: '${TEST_OPENAI_KEY}',
      },
      before.hash,
    );
    expect(r1.applied).toBe('restart-required');
    let models = service.read().raw.models as Record<string, unknown>;
    expect((models.rerank as Record<string, unknown>).model).toBe('bge-reranker');

    // 留空 apiKey = 保留现有值（与 embedding/provider 同语义）
    const r2 = await apply.updateRerank({ type: 'cohere', model: 'bge-reranker' }, r1.hash);
    models = service.read().raw.models as Record<string, unknown>;
    expect((models.rerank as Record<string, unknown>).apiKey).toBe('${TEST_OPENAI_KEY}');

    // RedactedSecret 回显占位符不落盘：还原为现有值
    const r3 = await apply.updateRerank(
      {
        type: 'cohere',
        model: 'bge-reranker',
        apiKey: { configured: true, ref: 'TEST_OPENAI_KEY' },
      },
      r2.hash,
    );
    models = service.read().raw.models as Record<string, unknown>;
    expect((models.rerank as Record<string, unknown>).apiKey).toBe('${TEST_OPENAI_KEY}');

    // 视图脱敏：回显形态而非明文/占位符
    const view = apply.getModelsView();
    expect(view.rerank!.apiKey).toEqual({ configured: true, ref: 'TEST_OPENAI_KEY' });
    expect(JSON.stringify(view.rerank)).not.toContain('${TEST_OPENAI_KEY}');

    await apply.clearRerank(r3.hash);
    models = service.read().raw.models as Record<string, unknown>;
    expect(models.rerank).toBeUndefined();
  });

  it('models.rerank：model 必填 fail-loud，不静默写半截配置', async () => {
    const before = service.read();
    await expect(apply.updateRerank({ type: 'cohere' }, before.hash)).rejects.toThrow(
      /rerank\.model/,
    );
  });

  it('models.decision：updateDecision 写盘 + apiKey 留空保留 + 占位符还原 + clearDecision', async () => {
    const before = service.read();
    const r1 = await apply.updateDecision(
      {
        type: 'systemone',
        model: 'active-decision-model',
        baseUrl: 'http://localhost:8080',
        apiKey: '${TEST_OPENAI_KEY}',
      },
      before.hash,
    );
    expect(r1.applied).toBe('restart-required');
    let models = service.read().raw.models as Record<string, unknown>;
    expect((models.decision as Record<string, unknown>).model).toBe('active-decision-model');

    // 留空 apiKey = 保留现有值（与 embedding/rerank 同语义）
    const r2 = await apply.updateDecision(
      { type: 'systemone', model: 'active-decision-model' },
      r1.hash,
    );
    models = service.read().raw.models as Record<string, unknown>;
    expect((models.decision as Record<string, unknown>).apiKey).toBe('${TEST_OPENAI_KEY}');

    // RedactedSecret 回显占位符不落盘：还原为现有值
    const r3 = await apply.updateDecision(
      {
        type: 'systemone',
        model: 'active-decision-model',
        apiKey: { configured: true, ref: 'TEST_OPENAI_KEY' },
      },
      r2.hash,
    );
    models = service.read().raw.models as Record<string, unknown>;
    expect((models.decision as Record<string, unknown>).apiKey).toBe('${TEST_OPENAI_KEY}');

    const view = apply.getModelsView();
    expect(view.decision!.apiKey).toEqual({ configured: true, ref: 'TEST_OPENAI_KEY' });
    expect(JSON.stringify(view.decision)).not.toContain('${TEST_OPENAI_KEY}');

    await apply.clearDecision(r3.hash);
    models = service.read().raw.models as Record<string, unknown>;
    expect(models.decision).toBeUndefined();
  });

  it('models.decision：无端点/模型线索 fail-loud（判据与引擎工厂同源）', async () => {
    const before = service.read();
    await expect(apply.updateDecision({ type: 'systemone' }, before.hash)).rejects.toThrow(
      /model, baseUrl or provider/,
    );
  });

  it('rollback 仅 models.decision 变化 → restart-required（L3 段含决策配置）', async () => {
    // 1. 产生一个「无 models.decision」的备份
    const before = service.read();
    await apply.upsertProvider(
      'temp',
      {
        baseUrl: 'https://t4.example.com/v1',
        apiKey: 'sk-t4',
        api: 'openai-completions',
        models: [{ id: 'm' }],
      },
      before.hash,
    );
    const backups = apply.listBackups();
    const target = backups[backups.length - 1]!; // 最旧 = 无 decision 的初始态

    // 2. 当前写入 models.decision（模拟宿主配置了决策模型）
    const mid = service.read();
    await apply.updateDecision(
      { type: 'systemone', model: 'm', baseUrl: 'http://x' },
      mid.hash,
    );

    // 3. 回滚到无 decision 的备份 → L3 段变化：restart-required（不误报 next-run）
    const now = service.read();
    const result = await apply.rollbackTo(target.path, now.hash);
    expect(result.applied).toBe('restart-required');
    expect(
      (service.read().raw.models as Record<string, unknown> | undefined)?.decision,
    ).toBeUndefined();
  });
});

describe('ConfigApplyService — G5 死键清理 scoped 署名重锚（修复批③；插件写不重锚是设计语义，由 plugin-config-write.test 锚定）', () => {
  let dir: string;
  let service: FileConfigService;
  let gateway: GatewayStub;
  let agentFiles: AgentFilesStub;
  let apply: ConfigApplyService;
  const unknown: string[] = [];

  beforeEach(() => {
    process.env.TEST_OPENAI_KEY = 'sk-test-env';
    dir = mkdtempSync(join(tmpdir(), 'octopi-config-apply-attest-'));
    const configPath = join(dir, 'octopi.json');
    writeFileSync(configPath, `${JSON.stringify(minimalConfig(), null, 2)}\n`, 'utf-8');
    service = new FileConfigService({ configPath });
    gateway = makeGatewayStub();
    agentFiles = makeAgentFilesStub();
    unknown.length = 0;
    apply = new ConfigApplyService({
      gateway: gateway as unknown as Gateway,
      configAdmin: service,
      providerFactory: (async (name: string) => ({ name })) as never,
      agentFiles: agentFiles as never,
      agentDefFactory: (rawEntry) => ({ id: String(rawEntry.id) }) as never,
      unknownKeys: { detect: () => [...unknown], parsePath: (p) => p.split('.') },
      auditSink: () => undefined,
    });
  });

  afterEach(() => {
    rmSync(dir, { recursive: true, force: true });
  });

  it('G5 cleanupUnknownKeys scoped 重锚（被删键所属段——防白洗：清理不得顺手洗白既存漂移）', async () => {
    // 幽灵键真在盘上（deleteJsonPath 要求路径存在；detect stub 报它）
    await service.write((raw) => {
      (raw as Record<string, unknown>).web = { ghostKey: 1 };
    }, service.read().hash);
    unknown.push('web.ghostKey');
    const before = service.read();
    await apply.cleanupUnknownKeys(before.hash);
    expect(gateway.reattestSecurityConfig).toHaveBeenCalledWith(
      expect.objectContaining({ allowedChanged: ['web'] }),
    );
  });
});

