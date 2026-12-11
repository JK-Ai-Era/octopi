/**
 * resolvePluginEnableState — 启停判定单源（arch/plugin-management-webui.md §1.3）。
 *
 * loader 的 isEligible 与 WebUI 插件管理面共用该函数；本测试钉住判定优先级
 * （blockList > allowList > entries > manifest.enabledByDefault > 缺省 true）与
 * 诊断同源文案，防止两侧判定漂移。
 */
import { describe, it, expect } from 'vitest';
import { resolvePluginEnableState } from '@octopi-agent/engine/harness/extension/plugin-ecosystem/plugins/loader.js';

describe('resolvePluginEnableState 判定优先级', () => {
  it('blockList 命中 id 即拦截，优先于 entries.enabled=true', () => {
    const state = resolvePluginEnableState(['acme.search'], false, {
      blockList: ['acme.search'],
      entries: { 'acme.search': { enabled: true } },
    });
    expect(state).toEqual({ enabled: false, decidedBy: 'blockList', reason: 'blocklisted' });
  });

  it('blockList 命中 legacyPluginIds 别名同样拦截', () => {
    const state = resolvePluginEnableState(['acme.search', 'acme-old'], undefined, {
      blockList: ['acme-old'],
    });
    expect(state.enabled).toBe(false);
    expect(state.decidedBy).toBe('blockList');
  });

  it('allowList 存在但未包含 → 未启用；包含 → 启用（缺省 true）', () => {
    const out = resolvePluginEnableState(['a'], undefined, { allowList: ['b'] });
    expect(out).toEqual({ enabled: false, decidedBy: 'allowList', reason: 'not in allowList' });
    const inside = resolvePluginEnableState(['a'], undefined, { allowList: ['a'] });
    expect(inside).toEqual({ enabled: true, decidedBy: 'default' });
  });

  it('entries.enabled=false → 未启用（decidedBy=entries）', () => {
    const state = resolvePluginEnableState(['a'], true, { entries: { a: { enabled: false } } });
    expect(state).toEqual({
      enabled: false,
      decidedBy: 'entries',
      reason: 'disabled by configuration or manifest default',
    });
  });

  it('entries.enabled=true 覆盖 manifest.enabledByDefault=false', () => {
    const state = resolvePluginEnableState(['a'], false, { entries: { a: { enabled: true } } });
    expect(state).toEqual({ enabled: true, decidedBy: 'entries' });
  });

  it('manifest.enabledByDefault=false 单独生效（decidedBy=manifest）', () => {
    const state = resolvePluginEnableState(['a'], false, {});
    expect(state.decidedBy).toBe('manifest');
    expect(state.enabled).toBe(false);
  });

  it('entries 经 legacy 别名命中同样算 entries 判定', () => {
    const state = resolvePluginEnableState(['a', 'a-old'], undefined, {
      entries: { 'a-old': { enabled: false } },
    });
    expect(state.decidedBy).toBe('entries');
    expect(state.enabled).toBe(false);
  });

  it('多身份同时配置 = 身份冲突 → 未启用且如实报冲突', () => {
    const state = resolvePluginEnableState(['a', 'a-old'], undefined, {
      entries: { a: { enabled: true }, 'a-old': { enabled: true } },
    });
    expect(state.enabled).toBe(false);
    expect(state.decidedBy).toBe('entries');
    expect(state.reason).toContain('multiple identities');
  });

  it('无任何配置 → 缺省启用（loader 语义：缺省 true）', () => {
    expect(resolvePluginEnableState(['a'], undefined, {})).toEqual({ enabled: true, decidedBy: 'default' });
  });
});
