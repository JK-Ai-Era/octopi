/**
 * 设置面角色过滤（arch/config-governance.md §2 两轴 → tenant-management-plane.md M2
 * 「管理面按角色渲染」）：viewer × 条目访问类 → 可见性。
 *
 * 判权依据随 `GET /config/sections` 段清单下发（spec.auth 段权，前端不手抄段清单）；
 * 面板访问类在 {@link PANEL_ACCESS} 单点声明（Record 穷尽 + 对账测试锚定）。
 * 仅渲染层过滤——服务端 `config_forbidden` 闸（router configAuthGate）才是真授权。
 */
import type { SettingsItem, SettingsPanelId, SettingsSubgroup } from './SettingsWorkspace';

/** 观察者：host-face=未挂 registry 身份（multi-tenancy.md §9.1 宿主面）；其余为 registry 登录身份 */
export type SettingsViewer = 'host-face' | 'platform-admin' | 'registry-user';

/**
 * 条目访问类：always=恒可见 / registry=租户管理面（各面板自身服务端闸为准）/
 * platform-admin=平台治理面 / host-face=宿主面专属（gov.auth=host-ops 的段与定制面板）。
 */
export type SettingsAccessClass = 'always' | 'registry' | 'platform-admin' | 'host-face';

/**
 * 定制/非注册表面板的访问类（Record 穷尽保证不漏新面板；段卡访问类由 spec.auth 派生，
 * 不在此表）。registry 类面板对任何身份可见——其内部按 registry 角色渲染，服务端闸为准。
 */
export const PANEL_ACCESS: Record<SettingsPanelId, SettingsAccessClass> = {
  modelSettings: 'host-face',
  agentSettings: 'host-face',
  browserSettings: 'host-face',
  plugins: 'host-face',
  skillReview: 'host-face',
  integrations: 'host-face',
  appearance: 'host-face',
  service: 'host-face',
  about: 'always',
  unknownKeys: 'host-face',
  configBackup: 'host-face',
  archivesEntry: 'host-face',
  tenantMembers: 'registry',
  registryAgents: 'registry',
  modelCatalog: 'registry',
  entitlements: 'registry',
  usageDashboard: 'registry',
  channelBindings: 'registry',
  registryMounts: 'registry',
  account: 'registry',
};

/**
 * 条目访问类：面板查 {@link PANEL_ACCESS}；段卡按段权映射——host-ops 段 = host-face 专属，
 * 其余 = 平台治理面。段权缺失（清单未取到）fail-closed 按 host-face（少可见方向）。
 *
 * @param item - 子页条目（面板或通用段卡）
 * @param sectionAuth - 段名 → gov.auth（来自 `GET /config/sections`）
 * @returns 访问类
 */
export function itemAccess(
  item: SettingsItem,
  sectionAuth: ReadonlyMap<string, string>,
): SettingsAccessClass {
  if (item.kind === 'panel') return PANEL_ACCESS[item.id];
  const auth = sectionAuth.get(item.name);
  if (auth === undefined) return 'host-face';
  return auth === 'host-ops' ? 'host-face' : 'platform-admin';
}

/**
 * 条目对观察者是否可见（渲染层）。
 *
 * @param access - 条目访问类
 * @param viewer - 观察者
 * @returns 可见性
 */
export function canView(access: SettingsAccessClass, viewer: SettingsViewer): boolean {
  switch (access) {
    case 'always':
    case 'registry':
      return true;
    case 'platform-admin':
      return viewer !== 'registry-user';
    case 'host-face':
      return viewer === 'host-face';
  }
}

/**
 * 条目过滤（单条）。
 *
 * @param item - 子页条目
 * @param viewer - 观察者
 * @param sectionAuth - 段名 → gov.auth
 * @returns 可见性
 */
export function canViewItem(
  item: SettingsItem,
  viewer: SettingsViewer,
  sectionAuth: ReadonlyMap<string, string>,
): boolean {
  return canView(itemAccess(item, sectionAuth), viewer);
}

/**
 * 子页清单过滤：隐藏不可见条目，条目全隐的子页整页隐藏。
 *
 * @param subs - 全量子页
 * @param viewer - 观察者
 * @param sectionAuth - 段名 → gov.auth
 * @returns 过滤后的子页（items 已裁剪）
 */
export function filterSubgroups(
  subs: readonly SettingsSubgroup[],
  viewer: SettingsViewer,
  sectionAuth: ReadonlyMap<string, string>,
): SettingsSubgroup[] {
  const out: SettingsSubgroup[] = [];
  for (const s of subs) {
    const items = s.items.filter((i) => canViewItem(i, viewer, sectionAuth));
    if (items.length > 0) out.push({ ...s, items });
  }
  return out;
}
