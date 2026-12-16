/**
 * FileConfigService 单测：乐观锁冲突 / 写前校验失败不动盘 / 备份 / ${ENV} 保留 / 串行写
 */
import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import { lstatSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { FileConfigService } from '../src/config-service.js';
import { ConfigConflictError } from '../packages/engine/src/config-admin/port.js';
import { detectUnknownConfigKeys, assertNoUnknownConfigKeys } from '../src/config-schema/unknown-keys.js';
import { OctopiConfigSchema } from '../src/config-schema/index.js';

/** 最小合法配置（过 OctopiConfigSchema 校验） */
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
    },
    agents: [{ id: 'assistant', model: 'openai/gpt-5.5' }],
  };
}

describe('FileConfigService', () => {
  let dir: string;
  let configPath: string;
  let service: FileConfigService;

  beforeEach(() => {
    // 模拟 daemon 运行环境：loadConfig 启动时已解析的 env 在写校验时同样生效
    process.env.TEST_OPENAI_KEY = 'sk-test-env';
    dir = mkdtempSync(join(tmpdir(), 'octopi-config-service-'));
    configPath = join(dir, 'octopi.json');
    writeFileSync(configPath, `${JSON.stringify(minimalConfig(), null, 2)}\n`, 'utf-8');
    service = new FileConfigService({ configPath });
  });

  afterEach(() => {
    delete process.env.TEST_OPENAI_KEY;
    rmSync(dir, { recursive: true, force: true });
  });

  it('read 返回 raw（${ENV} 占位符不展开）与 hash', () => {
    const snap = service.read();
    const providers = snap.raw.models as { providers: Record<string, { apiKey: string }> };
    expect(providers.providers.openai!.apiKey).toBe('${TEST_OPENAI_KEY}');
    expect(snap.hash).toMatch(/^[0-9a-f]{64}$/);
  });

  it('write 成功：写后 hash 更新 + 留备份 + ${ENV} 原样保留', async () => {
    const before = service.read();
    const result = await service.write((raw) => {
      const models = raw.models as { providers: Record<string, Record<string, unknown>> };
      models.providers.openai!.baseUrl = 'https://proxy.example.com/v1';
    }, before.hash);

    const text = readFileSync(configPath, 'utf-8');
    expect(text).toContain('https://proxy.example.com/v1');
    expect(text).toContain('${TEST_OPENAI_KEY}');
    expect(result.hash).not.toBe(before.hash);
    expect(result.hash).toBe(service.read().hash);
    expect(readFileSync(result.backupPath, 'utf-8')).toContain('https://api.openai.com/v1');
  });

  it('乐观锁：expectedHash 过期抛 ConfigConflictError 且盘上不变', async () => {
    const stale = service.read();
    // 模拟外部手改
    const external = minimalConfig();
    (external.models as { providers: Record<string, { baseUrl: string }> }).providers.openai!.baseUrl =
      'https://external.example.com/v1';
    writeFileSync(configPath, `${JSON.stringify(external, null, 2)}\n`, 'utf-8');

    await expect(
      service.write((raw) => {
        (raw.models as Record<string, unknown>).providers = {};
      }, stale.hash),
    ).rejects.toBeInstanceOf(ConfigConflictError);

    expect(readFileSync(configPath, 'utf-8')).toContain('https://external.example.com/v1');
  });

  it('写前校验失败：抛错且盘上不变、无备份产生', async () => {
    const before = service.read();
    await expect(
      service.write((raw) => {
        // 非法配置：agents 置空（model 必填结构被破坏）
        raw.agents = 'not-an-array';
      }, before.hash),
    ).rejects.toThrow();

    expect(readFileSync(configPath, 'utf-8')).toContain('"assistant"');
    const backups = readdirSync(dir).filter((f) => f.includes('.bak.'));
    expect(backups).toHaveLength(0);
  });

  it('${VAR} 未解析：允许保存（keyless/后配 env），写回保留占位符', async () => {
    const before = service.read();
    delete process.env.TEST_OPENAI_KEY;
    // apiKey optional：未解析占位符展开为空但校验通过（请求时才 401；启动不变式保持）
    const result = await service.write((raw) => {
      const models = raw.models as { providers: Record<string, Record<string, unknown>> };
      models.providers.openai!.apiKey = '${UNSET_ENV_VAR}';
    }, before.hash);
    expect(result.hash).toBe(service.read().hash);
    const text = readFileSync(configPath, 'utf-8');
    expect(text).toContain('${UNSET_ENV_VAR}');
    process.env.TEST_OPENAI_KEY = 'sk-test-env';
  });

  it('并发写串行：同 hash 双写不交错，第二次正确冲突', async () => {
    const before = service.read();
    const p1 = service.write((raw) => {
      (raw as Record<string, unknown>).session = { dmScope: 'main' };
    }, before.hash);
    const p2 = service.write((raw) => {
      (raw as Record<string, unknown>).session = { dmScope: 'per-peer' };
    }, before.hash);

    const r1 = await p1;
    await expect(p2).rejects.toBeInstanceOf(ConfigConflictError);

    const final = service.read();
    expect(final.hash).toBe(r1.hash);
    expect((final.raw.session as { dmScope: string }).dmScope).toBe('main');
  });
});

describe('unknown config keys（防 Zod strip 吞 typo）', () => {
  it('detectUnknownConfigKeys：嵌套 typo 被揪出，合法键不误报', () => {
    const raw = {
      models: {
        providers: {
          openai: {
            baseUrl: 'https://api.openai.com/v1',
            apiKey: '${K}',
            api: 'openai-completions',
            models: [{ id: 'gpt-5.5' }],
            tieoutSeconds: 60, // typo：timeoutSeconds
          },
        },
      },
      agents: [{ id: 'assistant', model: 'openai/gpt-5.5', effctPolicy: { mode: 'host' } }], // typo：effectPolicy
    };
    const unknown = detectUnknownConfigKeys(raw);
    expect(unknown).toContain('models.providers.openai.tieoutSeconds');
    expect(unknown).toContain('agents[0].effctPolicy');
    expect(unknown).toHaveLength(2);
  });

  it('v0.98.12 删除键变未知键（BREAKING 迁移的告警面）', () => {
    const raw = {
      models: {
        providers: {
          p: {
            baseUrl: 'https://x/v1',
            apiKey: '${K}',
            api: 'openai-completions',
            models: [{ id: 'm' }],
          },
        },
      },
      contextEngine: { enableLLMSummary: true },
      summary: { cache: { backend: 'file', dir: '/tmp/s' } },
      agents: [{ id: 'a', model: { provider: 'p', model: 'm', temperature: 0.7 } }],
    };
    const unknown = detectUnknownConfigKeys(raw);
    expect(unknown).toContain('contextEngine.enableLLMSummary');
    expect(unknown).toContain('summary.cache.backend');
    expect(unknown).toContain('summary.cache.dir');
    expect(unknown).toContain('agents[0].model.temperature');
  });

  it('v0.98.16 session 收紧为显式 schema：session 内 typo 变未知键', () => {
    const raw = {
      ...minimalConfig(),
      session: { dmScope: 'main', idleExpireMs: 1000 }, // typo：idleExpiryMs
    };
    const unknown = detectUnknownConfigKeys(raw);
    expect(unknown).toContain('session.idleExpireMs');
  });

  it('v0.155.0 agentRuntime.schedule 兼容层删净：残留键变未知键且 schema strip（不执行）', () => {
    const raw = {
      ...minimalConfig(),
      agentRuntime: {
        schedule: [{ agentId: 'assistant', intervalMs: 60000, content: 'tick' }],
      },
    };
    // 告警面：命中未知键政策（启动只告警不阻断）——引导迁移到 ~/.octopi/jobs/
    const unknown = detectUnknownConfigKeys(raw);
    expect(unknown).toContain('agentRuntime.schedule');
    // 执行面：schema strip 该键——旧配置不再产生任何定时执行路径
    const parsed = OctopiConfigSchema.safeParse(raw);
    expect(parsed.success).toBe(true);
    expect((parsed.data as { agentRuntime?: Record<string, unknown> }).agentRuntime?.schedule).toBeUndefined();
  });

  it('assertNoUnknownConfigKeys：typo 拒绝（写路径 fail-loud）', () => {
    expect(() => assertNoUnknownConfigKeys(minimalConfig())).not.toThrow();
    expect(() =>
      assertNoUnknownConfigKeys({ ...minimalConfig(), notARealKey: 1 }),
    ).toThrow(/unknown config key/);
  });

  it('#2 锚：legacy 键（budget 等迁移消费）不误杀——回滚到旧备份不被拒', () => {
    // budget 是 legacy 键：迁移消费后不应算 typo（否则 P3 前的备份全部无法回滚）
    const legacy = { ...minimalConfig(), budget: { dailyUsd: 10 } };
    expect(detectUnknownConfigKeys(legacy)).toEqual([]);
    expect(() => assertNoUnknownConfigKeys(legacy)).not.toThrow();
  });

  it('方案3 锚：写路径未知键不阻断——保存成功且 warnings 上抛', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'octopi-unknown-warn-'));
    try {
      const configPath = join(dir, 'octopi.json');
      writeFileSync(configPath, `${JSON.stringify(minimalConfig(), null, 2)}\n`, 'utf-8');
      const svc = new FileConfigService({ configPath });
      const before = svc.read();
      const result = await svc.write((raw) => {
        (raw as Record<string, unknown>).notARealKey = 1;
      }, before.hash);
      // 保存成功（不抛），warnings 提示该键运行时会被忽略
      expect(result.warnings).toContain('notARealKey');
      // 盘上保留该键（不静默删除——用户数据，等显式清理）
      expect('notARealKey' in svc.read().raw).toBe(true);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it('$schema 等元数据键不报（误报修复锚）', () => {
    const withMeta = { ...minimalConfig(), $schema: './octopi.schema.json' };
    expect(detectUnknownConfigKeys(withMeta)).toEqual([]);
  });
});

describe('FileConfigService — symlink 配置（stow/dotfiles 形态）', () => {
  let dir: string;
  let realPath: string;
  let linkPath: string;

  beforeEach(() => {
    process.env.TEST_OPENAI_KEY = 'sk-test-env';
    dir = mkdtempSync(join(tmpdir(), 'octopi-config-symlink-'));
    // dotfiles 形态：真实文件在仓库目录，运行位置的 octopi.json 是指向它的符号链接
    const repoDir = join(dir, 'dotfiles', 'octopi');
    mkdirSync(repoDir, { recursive: true });
    realPath = join(repoDir, 'octopi.json');
    writeFileSync(realPath, `${JSON.stringify(minimalConfig(), null, 2)}\n`, 'utf-8');
    mkdirSync(join(dir, 'home'), { recursive: true });
    linkPath = join(dir, 'home', 'octopi.json');
    symlinkSync(realPath, linkPath);
  });

  afterEach(() => {
    delete process.env.TEST_OPENAI_KEY;
    rmSync(dir, { recursive: true, force: true });
  });

  it('写回后链接仍是链接、真实文件被更新（原子替换不压平 symlink）', async () => {
    const service = new FileConfigService({ configPath: linkPath });
    const before = service.read();
    const result = await service.write((raw) => {
      const models = raw.models as { providers: Record<string, Record<string, unknown>> };
      models.providers.openai!.baseUrl = 'https://proxy.example.com/v1';
    }, before.hash);

    // 链接仍是链接（lstat 不跟随）
    expect(lstatSync(linkPath).isSymbolicLink()).toBe(true);
    // 真实文件被更新（通过链接读回同一份新内容）
    expect(readFileSync(realPath, 'utf-8')).toContain('https://proxy.example.com/v1');
    expect(service.read().hash).toBe(result.hash);
    // 备份是旧内容，放在配置路径旁（运行时产物，不落进 dotfiles 仓库目录）
    expect(readFileSync(result.backupPath, 'utf-8')).toContain('https://api.openai.com/v1');
    expect(dirname(result.backupPath)).toBe(join(dir, 'home'));
  });
});
