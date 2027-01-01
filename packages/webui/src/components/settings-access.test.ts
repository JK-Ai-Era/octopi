/**
 * 设置面角色过滤对账锚（真机拍板 2027-01-02：**无权限的设置项不显示**——
 * 「registry 类对任何登录身份可见、面板内部降级」被否）。矩阵逐格锚定：
 * 访问类 × 观察者（4 档）不得凭印象改；改语义先改此表再改实现。
 */
import { describe, it, expect } from 'vitest';
import { SUBGROUPS } from './SettingsWorkspace';
import {
  canView,
  canViewItem,
  filterSubgroups,
  itemAccess,
  PANEL_ACCESS,
  type SettingsAccessClass,
  type SettingsViewer,
} from './settings-access';

const ALL_ACCESS: SettingsAccessClass[] = [
  'always',
  'account',
  'tenant-admin',
  'platform-admin',
  'platform-ops',
  'host-face',
];
const ALL_VIEWERS: SettingsViewer[] = ['host-face', 'platform-admin', 'tenant-admin', 'member'];

describe('settings-access（M2 按角色渲染）', () => {
  it('访问类 × 观察者可见性矩阵（逐格锚定）', () => {
    const expected: Record<SettingsAccessClass, Record<SettingsViewer, boolean>> = {
      always: { 'host-face': true, 'platform-admin': true, 'tenant-admin': true, member: true },
      account: { 'host-face': false, 'platform-admin': true, 'tenant-admin': true, member: true },
      'tenant-admin': { 'host-face': false, 'platform-admin': true, 'tenant-admin': true, member: false },
      'platform-admin': { 'host-face': false, 'platform-admin': true, 'tenant-admin': false, member: false },
      'platform-ops': { 'host-face': true, 'platform-admin': true, 'tenant-admin': false, member: false },
      'host-face': { 'host-face': true, 'platform-admin': false, 'tenant-admin': false, member: false },
    };
    for (const access of ALL_ACCESS) {
      for (const viewer of ALL_VIEWERS) {
        expect({ access, viewer, visible: canView(access, viewer) }).toEqual({
          access,
          viewer,
          visible: expected[access][viewer],
        });
      }
    }
  });

  it('PANEL_ACCESS：registry 管理面按授权语义归档（真机点名的三个菜单对 member 隐藏）', () => {
    const auth = new Map<string, string>();
    // member 视角：模型目录/模型权益/租户与成员全隐（真机反馈的三个）
    for (const id of ['modelCatalog', 'entitlements', 'tenantMembers'] as const) {
      expect(canView(PANEL_ACCESS[id], 'member')).toBe(false);
    }
    // 租户面（权益/成员/agents/用量/挂载）：tenant-admin 可见、member 不可见
    for (const id of ['entitlements', 'tenantMembers', 'registryAgents', 'usageDashboard', 'registryMounts'] as const) {
      expect({ id, access: PANEL_ACCESS[id] }).toEqual({ id, access: 'tenant-admin' });
    }
    // 模型目录 = 平台面（仅 platform-admin）；账户与渠道绑定 = 登录身份面
    expect(PANEL_ACCESS.modelCatalog).toBe('platform-admin');
    expect(PANEL_ACCESS.account).toBe('account');
    expect(PANEL_ACCESS.channelBindings).toBe('account');
    // 穷尽性：每个面板都有访问类且映射成立
    for (const id of Object.keys(PANEL_ACCESS) as Array<keyof typeof PANEL_ACCESS>) {
      expect(ALL_ACCESS).toContain(PANEL_ACCESS[id]);
      expect(typeof itemAccess({ kind: 'panel', id }, auth)).toBe('string');
    }
  });

  it('段卡：host-ops 段 host-face 专属，其余平台治理段（host-face/平台 admin），缺清单 fail-closed', () => {
    const auth = new Map([['security', 'platform-admin'], ['effectPolicy', 'host-ops']]);
    expect(itemAccess({ kind: 'section', name: 'effectPolicy' }, auth)).toBe('host-face');
    expect(itemAccess({ kind: 'section', name: 'security' }, auth)).toBe('platform-ops');
    expect(itemAccess({ kind: 'section', name: 'ghost' }, auth)).toBe('host-face');
    expect(canView(itemAccess({ kind: 'section', name: 'security' }, auth), 'member')).toBe(false);
  });

  it('filterSubgroups：隐藏不可见条目、整页空则隐藏子页', () => {
    const auth = new Map([['security', 'platform-admin'], ['effectPolicy', 'host-ops']]);

    // member：只剩 always + account 类面板（about / account / channelBindings），管理面全隐
    const forMember = filterSubgroups(SUBGROUPS, 'member', auth);
    const memberItems = forMember.flatMap((s) => s.items);
    expect(memberItems.every((i) => canViewItem(i, 'member', auth))).toBe(true);
    expect(memberItems.some((i) => i.kind === 'panel' && ['modelCatalog', 'entitlements', 'tenantMembers'].includes(i.id))).toBe(false);

    // tenant-admin：租户面在（entitlements/tenantMembers），模型目录不在，host-face 板不在
    const forTenantAdmin = filterSubgroups(SUBGROUPS, 'tenant-admin', auth);
    const taIds = forTenantAdmin.flatMap((s) => s.items).map((i) => (i.kind === 'panel' ? i.id : `section:${i.name}`));
    expect(taIds).toContain('entitlements');
    expect(taIds).toContain('tenantMembers');
    expect(taIds).not.toContain('modelCatalog');

    // platform-admin：模型目录在；host-face 板不在（如 models.providers 子页整页隐）
    const forAdmin = filterSubgroups(SUBGROUPS, 'platform-admin', auth);
    expect(forAdmin.some((s) => s.id === 'models.providers')).toBe(false);
    expect(forAdmin.flatMap((s) => s.items).some((i) => i.kind === 'panel' && i.id === 'modelCatalog')).toBe(true);

    // host-face：host-ops 面板/段在，registry 管理面全隐
    const forHost = filterSubgroups(SUBGROUPS, 'host-face', auth);
    const hostItems = forHost.flatMap((s) => s.items);
    expect(hostItems.some((i) => i.kind === 'panel' && i.id === 'modelSettings')).toBe(true);
    expect(hostItems.some((i) => i.kind === 'panel' && ['modelCatalog', 'entitlements', 'tenantMembers', 'account'].includes(i.id))).toBe(false);
  });
});
