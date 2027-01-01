/**
 * 设置面角色过滤（settings-access）：viewer × 访问类矩阵 + 段权 fail-closed +
 * 面板访问表穷尽性（PANEL_ACCESS ↔ PANEL_IDS）。
 */
import { describe, expect, it } from 'vitest';

import { PANEL_IDS, SUBGROUPS, type SettingsItem } from './SettingsWorkspace';
import {
  canView,
  canViewItem,
  filterSubgroups,
  itemAccess,
  PANEL_ACCESS,
  type SettingsAccessClass,
  type SettingsViewer,
} from './settings-access';

const ALL_ACCESS: SettingsAccessClass[] = ['always', 'registry', 'platform-admin', 'host-face'];
const ALL_VIEWERS: SettingsViewer[] = ['host-face', 'platform-admin', 'registry-user'];

describe('settings-access（M2 按角色渲染）', () => {
  it('访问类 × 观察者可见性矩阵', () => {
    const expected: Record<SettingsAccessClass, Record<SettingsViewer, boolean>> = {
      always: { 'host-face': true, 'platform-admin': true, 'registry-user': true },
      registry: { 'host-face': true, 'platform-admin': true, 'registry-user': true },
      'platform-admin': { 'host-face': true, 'platform-admin': true, 'registry-user': false },
      'host-face': { 'host-face': true, 'platform-admin': false, 'registry-user': false },
    };
    for (const access of ALL_ACCESS) {
      for (const viewer of ALL_VIEWERS) {
        expect(canView(access, viewer), `${access} × ${viewer}`).toBe(expected[access][viewer]);
      }
    }
  });

  it('段卡访问类：host-ops 段 = host-face 专属；其余 = 平台治理面；段权缺失 fail-closed', () => {
    const auth = new Map([
      ['effectPolicy', 'host-ops'],
      ['security', 'platform-admin'],
      ['archives', 'platform-admin'],
    ]);
    const section = (name: string): SettingsItem => ({ kind: 'section', name });
    expect(itemAccess(section('effectPolicy'), auth)).toBe('host-face');
    expect(itemAccess(section('security'), auth)).toBe('platform-admin');
    // 段权未知（清单未取到）→ host-face（少可见方向）
    expect(itemAccess(section('contextEngine'), auth)).toBe('host-face');
  });

  it('PANEL_ACCESS 穷尽 PANEL_IDS（新面板漏归类 = 测试红）', () => {
    const mapped = Object.keys(PANEL_ACCESS).sort();
    const ids = [...PANEL_IDS].sort();
    expect(mapped).toEqual(ids);
  });

  it('filterSubgroups：隐藏不可见条目、整页空则隐藏子页', () => {
    const auth = new Map([['security', 'platform-admin'], ['effectPolicy', 'host-ops']]);
    // registry-user：registry 面板在、平台段与 host-face 板全隐
    const forUser = filterSubgroups(SUBGROUPS, 'registry-user', auth);
    const userPanels = forUser.flatMap((s) => s.items);
    expect(userPanels.every((i) => i.kind === 'panel')).toBe(true);
    // registry 面板 + about（always）；平台段与 host-face 板全隐
    expect(userPanels.every((i) => ['registry', 'always'].includes(itemAccess(i, auth)))).toBe(true);
    // 模型组只剩 catalog/entitlements/usage（providers 面板与 call 段全隐）
    const modelSubs = forUser.filter((s) => s.group === 'models');
    expect(modelSubs.map((s) => s.id)).toEqual(['models.catalog', 'models.entitlements', 'models.usage']);

    // host-face：全量（32 子页）
    const forHost = filterSubgroups(SUBGROUPS, 'host-face', auth);
    expect(forHost).toHaveLength(SUBGROUPS.length);

    // platform-admin：host-face 板不下发（如 models.providers 子页整页隐）
    const forAdmin = filterSubgroups(SUBGROUPS, 'platform-admin', auth);
    expect(forAdmin.some((s) => s.id === 'models.providers')).toBe(false);
    expect(forAdmin.some((s) => s.id === 'models.catalog')).toBe(true);
    for (const s of forAdmin) {
      for (const i of s.items) {
        expect(canViewItem(i, 'platform-admin', auth)).toBe(true);
      }
    }
  });
});
