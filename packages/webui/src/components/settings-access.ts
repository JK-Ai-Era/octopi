/**
 * 设置面角色过滤（arch/config-governance.md §2 两轴 → tenant-management-plane.md M2
 * 「管理面按角色渲染」）：viewer × 条目访问类 → 可见性。
 *
 * 真机拍板（2027-01-02）：**无权限的设置项不显示**（此前「registry 类对任何登录身份
 * 可见、面板内部自己降级」被否——member 看见一堆点进去全是权限错误的菜单）。
 * viewer 四档：host-face / platform-admin / tenant-admin / member。
 *
 * 判权依据随 `GET /config/sections` 段清单下发（spec.auth 段权，前端不手抄段清单）；
 * 面板访问类在 {@link PANEL_ACCESS} 单点声明（Record 穷尽 + 对账测试锚定）。
 * 仅渲染层过滤——服务端 `config_forbidden` / registry 闸才是真授权。
 */
import type { SettingsItem, SettingsPanelId, SettingsSubgroup } from './SettingsWorkspace';

/**
 * 观察者：host-face=未挂 registry 身份（multi-tenancy.md §9.1 宿主面）；其余为 registry
 * 登录身份按角色分档（isPlatformAdmin > role='admin' > member；判明前 fail-closed=member）。
 */
export type SettingsViewer = 'host-face' | 'platform-admin' | 'tenant-admin' | 'member';

/**
 * 条目访问类（观察者可见性矩阵见 {@link canView}，对账测试逐格锚定）：
 * - always：恒可见（about）
 * - account：登录身份可见（个人面/owner 语义面；host-face 无 registry 身份=隐藏）
 * - tenant-admin：租户管理面（tenant-admin + platform-admin）
 * - platform-admin：平台面（仅 platform-admin 登录身份，如模型目录）
 * - platform-ops：平台治理段卡（host-face 或 platform-admin——host-face 是运维全集）
 * - host-face：宿主运维面（仅 host-face；登录身份按 §9.1 双维不看运维面）
 */
export type SettingsAccessClass =
  | 'always'
  | 'account'
  | 'tenant-admin'
  | 'platform-admin'
  | 'platform-ops'
  | 'host-face';

/**
 * 定制/非注册表面板的访问类（Record 穷尽保证不漏新面板；段卡访问类由 spec.auth 派生，
 * 不在此表）。registry 管理面按授权语义归档（E 系列：目录=平台面，权益/成员/agents/
 * 用量/挂载=租户面，账户与渠道绑定=登录身份面）。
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
  tenantMembers: 'tenant-admin',
  registryAgents: 'tenant-admin',
  modelCatalog: 'platform-admin',
  entitlements: 'tenant-admin',
  usageDashboard: 'tenant-admin',
  channelBindings: 'account',
  registryMounts: 'tenant-admin',
  account: 'account',
};

/**
 * 条目访问类：面板查 {@link PANEL_ACCESS}；段卡按段权映射——host-ops 段 = host-face
 * 专属，其余 = 平台治理段（host-face 或 platform-admin）。段权缺失（清单未取到）
 * fail-closed 按 host-face（少可见方向）。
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
  return auth === 'host-ops' ? 'host-face' : 'platform-ops';
}

/**
 * 条目对观察者是否可见（渲染层）。矩阵（对账测试逐格锚定，勿凭印象改）：
 *
 * | 类 \ 观察者   | host-face | platform-admin | tenant-admin | member |
 * |---------------|-----------|----------------|--------------|--------|
 * | always        | ✓         | ✓              | ✓            | ✓      |
 * | account       | ✗         | ✓              | ✓            | ✓      |
 * | tenant-admin  | ✗         | ✓              | ✓            | ✗      |
 * | platform-admin| ✗         | ✓              | ✗            | ✗      |
 * | platform-ops  | ✓         | ✓              | ✗            | ✗      |
 * | host-face     | ✓         | ✗              | ✗            | ✗      |
 *
 * @param access - 条目访问类
 * @param viewer - 观察者
 * @returns 可见性
 */
export function canView(access: SettingsAccessClass, viewer: SettingsViewer): boolean {
  switch (access) {
    case 'always':
      return true;
    case 'account':
      return viewer !== 'host-face';
    case 'tenant-admin':
      return viewer === 'tenant-admin' || viewer === 'platform-admin';
    case 'platform-admin':
      return viewer === 'platform-admin';
    case 'platform-ops':
      return viewer === 'host-face' || viewer === 'platform-admin';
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
