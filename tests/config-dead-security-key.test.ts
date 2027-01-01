/**
 * §9「死配置键不冒充安全」（v0.48 `security.preset` 教训）：安全边界域的未知键
 * 不是 typo——它可能正被当成安全闸使用（闸门恒为假）。启动即拒（fail-loud）；
 * 安全域之外的未知键维持 warn（存量兼容，不改变行为）。
 */
import { describe, expect, it } from 'vitest';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { loadConfig } from '../src/config.js';

function loadWith(extra: Record<string, unknown>): void {
  const dir = mkdtempSync(join(tmpdir(), 'octopi-dead-key-'));
  try {
    const configPath = join(dir, 'octopi.json');
    // 合法基配置（schema 要求 agents + models.providers）：让校验过、死键检查说话
    writeFileSync(
      configPath,
      JSON.stringify({
        models: {
          providers: { p: { baseUrl: 'https://x.example.com/v1', apiKey: 'sk-x', api: 'openai-completions', models: [{ id: 'm' }] } },
          level: { standard: { primary: 'p/m' } },
        },
        agents: [{ id: 'a', model: 'p/m' }],
        ...extra,
      }),
      'utf-8',
    );
    loadConfig(configPath);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

describe('死配置键不冒充安全（启动期 fail-loud）', () => {
  it('v0.48 逐案：security.preset（schema 不存在的安全闸）→ 启动即拒', () => {
    expect(() => loadWith({ security: { preset: { enforce: 'block' } } })).toThrow(
      /config_unknown_security_key.*security\.preset/s,
    );
  });

  it('安全边界域各顶层域的未知键均拒（effectPolicy / agents / plugins / 部署段）', () => {
    for (const extra of [
      { effectPolicy: { securityPreset: { enforce: 'block' } } },
      { agents: [{ id: 'a', model: 'p/m', effectPolicy: { secureMode: 'strict' } }] },
      // plugins schema 是 strictObject：未知键在 schema 层更早被拒（同向 fail-loud）——
      // 分层防线任一出口说话都算「不静默通过」
      { plugins: { loadPaths: [], allowLists: [] } },
      { subsystems: { sandboxed: true } },
      { knowledge: { service: { adminToken: 'x' } } },
    ]) {
      expect(() => loadWith(extra), JSON.stringify(extra)).toThrow(
        /config_unknown_security_key|Unrecognized key/,
      );
    }
  });

  it('安全域之外的未知键维持 warn（存量兼容——启动不拒行为不变）', () => {
    // defaults 不在安全边界域：未知键只告警，loadConfig 照常返回
    expect(() => loadWith({ defaults: { totallyUnknownKnob: 1 } })).not.toThrow();
  });
});
