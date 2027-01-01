/**
 * SettingsWorkspace — 设置页二层 IA 壳（arch/settings-face.md §2：七大组 → 32 子页）。
 *
 * 左导航两层（图标 + 子页项）+ 顶部搜索过滤框；大组名只做组标题（不可点），
 * 小分组子页为可点项；右侧单子页卡片流。子页清单 SUBGROUPS 是渲染与对账测试
 * 共用的单一声明（评审 M5 纪律）：注册表加段而子页漏排时测试红灯，能力目录
 * 不允许悄悄缺角。页内排序原则「机制 → 参数 → 边界」。
 *
 * 卡片三种规格：全宽复合卡（定制面板原样内嵌）、标准卡（SchemaSectionCard 通用段
 * 闭环）、入口卡（跨面工作台，如归档与回收站）。保存沿用配置热生效 L0–L3 + hash
 * 乐观锁；生效级徽标如实回执。上次访问子页持久化（localStorage），深链经
 * openSubgroupRequest 切页（token 防重放）。
 */

import { Fragment, useEffect, useState } from 'react';
import { ModelSettingsPanel } from './ModelSettingsPanel';
import { AgentSettingsPanel } from './AgentSettingsPanel';
import { ConfigBackupPanel } from './ConfigBackupPanel';
import { ServiceSettingsPanel } from './ServiceSettingsPanel';
import { AppearanceSettingsPanel } from './AppearanceSettingsPanel';
import { AboutPanel } from './AboutPanel';
import { BrowserSettingsPanel } from './BrowserSettingsPanel';
import { SkillReviewPanel } from './SkillReviewPanel';
import { PluginsPanel } from './PluginsPanel';
import { IntegrationsWorkspace } from './IntegrationsWorkspace';
import { TenantMembersPanel } from './TenantMembersPanel';
import { AccountPanel } from './AccountPanel';
import { RegistryAgentsPanel } from './RegistryAgentsPanel';
import { ModelCatalogPanel } from './ModelCatalogPanel';
import { EntitlementsPanel } from './EntitlementsPanel';
import { UsageDashboardPanel } from './UsageDashboardPanel';
import { ChannelBindingsPanel } from './ChannelBindingsPanel';
import { RegistryMountsPanel } from './RegistryMountsPanel';
import { SchemaSectionCard } from './SectionCards';
import { UnknownKeysCard } from './UnknownKeysCard';
import { NavIcon, type SettingsIconName } from './SettingsNavIcons';
import { filterSubgroups, type SettingsViewer } from './settings-access';
import { makeRegistryClient } from './registry-admin';
import { getRegistryToken } from '../console-key';
import { useT } from '../i18n/react';
import type { MessageKey } from '../i18n/core';

export type SettingsTab =
  | 'models'
  | 'agents'
  | 'capabilities'
  | 'knowledge'
  | 'context'
  | 'runtime'
  | 'system';

/** 跨面跳转目标（集成面板→定时任务；归档入口卡→归档工作台） */
export type SettingsNavTarget = 'playground' | 'jobs' | 'knowledge' | 'archives';

/**
 * 面板注册（穷尽性由 Record 保证；对账测试断言「面板恰好出现一次」）：
 * 定制面板（模型/Agents/浏览器/插件/技能/外观）+ 非注册表面板（集成/服务/关于/
 * 未知键/备份/归档入口）+ 租户管理面（成员/registry agents/渠道绑定/知识挂载，M2）。
 */
export const PANEL_IDS = [
  'modelSettings',
  'agentSettings',
  'browserSettings',
  'plugins',
  'skillReview',
  'integrations',
  'appearance',
  'service',
  'about',
  'unknownKeys',
  'configBackup',
  'archivesEntry',
  'tenantMembers',
  'registryAgents',
  'modelCatalog',
  'entitlements',
  'usageDashboard',
  'channelBindings',
  'registryMounts',
  'account',
] as const;
export type SettingsPanelId = (typeof PANEL_IDS)[number];

/** 子页条目：定制面板或通用段卡（页内按数组序渲染） */
export type SettingsItem =
  | { kind: 'panel'; id: SettingsPanelId }
  | { kind: 'section'; name: string };

/** 小分组 = 一个设置子页面 */
export interface SettingsSubgroup {
  /** 子页 id：`<group>.<slug>`——与深链 `#settings/<group>/<slug>` 同构 */
  id: string;
  group: SettingsTab;
  label: MessageKey;
  desc: MessageKey;
  /** 左导航图标（SettingsNavIcons；对账测试断言全覆盖） */
  icon: SettingsIconName;
  items: readonly SettingsItem[];
}

export interface SettingsWorkspaceProps {
  /** 深链切页请求（token 递增防重放）：变更时切到目标子页 */
  openSubgroupRequest?: { id: string; token: number } | null;
  /** 跨面跳转（缺省则入口卡/面板内的跨面动作静默降级） */
  onNavigate?: (target: SettingsNavTarget) => void;
}

/**
 * 32 子页清单（顺序 = 左导航顺序；页内 items 顺序 = 展示顺序）。
 * 拆分与排序按功能逻辑：每组内「核心对象 → 参数调优 → 边界治理」，
 * danger 段垫在所属功能尾部。
 */
export const SUBGROUPS: readonly SettingsSubgroup[] = [
  // ── 组1 模型与推理 ──
  { id: 'models.providers', group: 'models', label: 'settingsFace.subProviders', desc: 'settingsFace.subProvidersDesc', icon: 'providers', items: [{ kind: 'panel', id: 'modelSettings' }] },
  { id: 'models.catalog', group: 'models', label: 'settingsFace.subModelCatalog', desc: 'settingsFace.subModelCatalogDesc', icon: 'providers', items: [{ kind: 'panel', id: 'modelCatalog' }] },
  { id: 'models.entitlements', group: 'models', label: 'settingsFace.subModelEntitlements', desc: 'settingsFace.subModelEntitlementsDesc', icon: 'providers', items: [{ kind: 'panel', id: 'entitlements' }] },
  { id: 'models.usage', group: 'models', label: 'settingsFace.subUsage', desc: 'settingsFace.subUsageDesc', icon: 'providers', items: [{ kind: 'panel', id: 'usageDashboard' }] },
  { id: 'models.call', group: 'models', label: 'settingsFace.subModelCall', desc: 'settingsFace.subModelCallDesc', icon: 'call', items: [{ kind: 'section', name: 'modelCall' }, { kind: 'section', name: 'defaults' }] },
  // ── 组2 Agents 与协作 ──
  { id: 'agents.agents', group: 'agents', label: 'settingsFace.subAgentsManage', desc: 'settingsFace.subAgentsManageDesc', icon: 'agents', items: [{ kind: 'panel', id: 'agentSettings' }] },
  { id: 'agents.registry', group: 'agents', label: 'settingsFace.subRegistryAgents', desc: 'settingsFace.subRegistryAgentsDesc', icon: 'registry', items: [{ kind: 'panel', id: 'registryAgents' }] },
  { id: 'agents.bindings', group: 'agents', label: 'settingsFace.subBindings', desc: 'settingsFace.subBindingsDesc', icon: 'route', items: [{ kind: 'panel', id: 'channelBindings' }] },
  { id: 'agents.session', group: 'agents', label: 'settingsFace.subSession', desc: 'settingsFace.subSessionDesc', icon: 'session', items: [{ kind: 'section', name: 'session' }, { kind: 'section', name: 'sessionAcl' }] },
  { id: 'agents.delegation', group: 'agents', label: 'settingsFace.subDelegation', desc: 'settingsFace.subDelegationDesc', icon: 'delegation', items: [{ kind: 'section', name: 'delegation' }] },
  // ── 组3 能力与工具 ──
  { id: 'capabilities.browser', group: 'capabilities', label: 'settingsFace.subBrowser', desc: 'settingsFace.subBrowserDesc', icon: 'browser', items: [{ kind: 'panel', id: 'browserSettings' }] },
  { id: 'capabilities.websearch', group: 'capabilities', label: 'settingsFace.subWebSearch', desc: 'settingsFace.subWebSearchDesc', icon: 'websearch', items: [{ kind: 'section', name: 'webSearch' }] },
  { id: 'capabilities.documents', group: 'capabilities', label: 'settingsFace.subDocuments', desc: 'settingsFace.subDocumentsDesc', icon: 'documents', items: [{ kind: 'section', name: 'documents' }, { kind: 'section', name: 'imageView' }] },
  { id: 'capabilities.plugins', group: 'capabilities', label: 'settingsFace.subPlugins', desc: 'settingsFace.subPluginsDesc', icon: 'plugins', items: [{ kind: 'panel', id: 'plugins' }] },
  { id: 'capabilities.skills', group: 'capabilities', label: 'settingsFace.subSkills', desc: 'settingsFace.subSkillsDesc', icon: 'skills', items: [{ kind: 'panel', id: 'skillReview' }] },
  { id: 'capabilities.subsystems', group: 'capabilities', label: 'settingsFace.subSubsystems', desc: 'settingsFace.subSubsystemsDesc', icon: 'subsystems', items: [{ kind: 'section', name: 'subsystems' }] },
  { id: 'capabilities.integrations', group: 'capabilities', label: 'settingsFace.subIntegrations', desc: 'settingsFace.subIntegrationsDesc', icon: 'integrations', items: [{ kind: 'panel', id: 'integrations' }] },
  // ── 组4 知识与记忆 ──
  { id: 'knowledge.knowledge', group: 'knowledge', label: 'settingsFace.subKnowledge', desc: 'settingsFace.subKnowledgeDesc', icon: 'knowledge', items: [{ kind: 'section', name: 'knowledge' }] },
  { id: 'knowledge.mounts', group: 'knowledge', label: 'settingsFace.subMounts', desc: 'settingsFace.subMountsDesc', icon: 'mounts', items: [{ kind: 'panel', id: 'registryMounts' }] },
  { id: 'knowledge.distillation', group: 'knowledge', label: 'settingsFace.subDistillation', desc: 'settingsFace.subDistillationDesc', icon: 'distillation', items: [{ kind: 'section', name: 'memory' }, { kind: 'section', name: 'cognition' }, { kind: 'section', name: 'wisdom' }] },
  // ── 组5 上下文与质量 ──
  { id: 'context.assembly', group: 'context', label: 'settingsFace.subContextAssembly', desc: 'settingsFace.subContextAssemblyDesc', icon: 'assembly', items: [{ kind: 'section', name: 'contextEngine' }, { kind: 'section', name: 'context' }] },
  { id: 'context.summary', group: 'context', label: 'settingsFace.subContextSummary', desc: 'settingsFace.subContextSummaryDesc', icon: 'summary', items: [{ kind: 'section', name: 'summary' }] },
  // ── 组6 运行与保障 ──
  { id: 'runtime.limits', group: 'runtime', label: 'settingsFace.subRunLimits', desc: 'settingsFace.subRunLimitsDesc', icon: 'limits', items: [{ kind: 'section', name: 'budgetPolicy' }, { kind: 'section', name: 'runGuard' }] },
  { id: 'runtime.concurrency', group: 'runtime', label: 'settingsFace.subConcurrency', desc: 'settingsFace.subConcurrencyDesc', icon: 'concurrency', items: [{ kind: 'section', name: 'concurrency' }, { kind: 'section', name: 'agentRuntime' }] },
  { id: 'runtime.schedules', group: 'runtime', label: 'settingsFace.subSchedules', desc: 'settingsFace.subSchedulesDesc', icon: 'schedules', items: [{ kind: 'section', name: 'schedules' }] },
  { id: 'runtime.data', group: 'runtime', label: 'settingsFace.subRunData', desc: 'settingsFace.subRunDataDesc', icon: 'data', items: [{ kind: 'panel', id: 'archivesEntry' }, { kind: 'section', name: 'archives' }, { kind: 'section', name: 'fileSend' }] },
  { id: 'runtime.fleet', group: 'runtime', label: 'settingsFace.subFleet', desc: 'settingsFace.subFleetDesc', icon: 'fleet', items: [{ kind: 'section', name: 'fleet' }] },
  // ── 组7 系统与治理 ──
  { id: 'system.observability', group: 'system', label: 'settingsFace.subObservability', desc: 'settingsFace.subObservabilityDesc', icon: 'observability', items: [{ kind: 'section', name: 'observer' }, { kind: 'section', name: 'observability' }] },
  { id: 'system.access', group: 'system', label: 'settingsFace.subAccess', desc: 'settingsFace.subAccessDesc', icon: 'access', items: [{ kind: 'section', name: 'security' }, { kind: 'section', name: 'credentials' }] },
  { id: 'system.account', group: 'system', label: 'settingsFace.subAccount', desc: 'settingsFace.subAccountDesc', icon: 'members', items: [{ kind: 'panel', id: 'account' }] },
  { id: 'system.tenancy', group: 'system', label: 'settingsFace.subTenancy', desc: 'settingsFace.subTenancyDesc', icon: 'members', items: [{ kind: 'panel', id: 'tenantMembers' }, { kind: 'section', name: 'tenancy' }] },
  { id: 'system.toolsafety', group: 'system', label: 'settingsFace.subToolSafety', desc: 'settingsFace.subToolSafetyDesc', icon: 'toolsafety', items: [{ kind: 'section', name: 'toolIsolation' }, { kind: 'section', name: 'effectPolicy' }] },
  { id: 'system.appearance', group: 'system', label: 'settingsFace.subAppearance', desc: 'settingsFace.subAppearanceDesc', icon: 'appearance', items: [{ kind: 'panel', id: 'appearance' }] },
  { id: 'system.services', group: 'system', label: 'settingsFace.subServices', desc: 'settingsFace.subServicesDesc', icon: 'services', items: [{ kind: 'panel', id: 'service' }, { kind: 'section', name: 'web' }, { kind: 'section', name: 'gateway' }, { kind: 'section', name: 'channels' }, { kind: 'panel', id: 'about' }] },
  { id: 'system.governance', group: 'system', label: 'settingsFace.subGovernance', desc: 'settingsFace.subGovernanceDesc', icon: 'governance', items: [{ kind: 'panel', id: 'unknownKeys' }, { kind: 'panel', id: 'configBackup' }] },
];

/** 7 组定义（顺序 = 左导航组标题顺序） */
const GROUPS: Array<{ id: SettingsTab; label: MessageKey; desc: MessageKey }> = [
  { id: 'models', label: 'settingsFace.groupModels', desc: 'settingsFace.groupModelsDesc' },
  { id: 'agents', label: 'settingsFace.groupAgents', desc: 'settingsFace.groupAgentsDesc' },
  { id: 'capabilities', label: 'settingsFace.groupCapabilities', desc: 'settingsFace.groupCapabilitiesDesc' },
  { id: 'knowledge', label: 'settingsFace.groupKnowledge', desc: 'settingsFace.groupKnowledgeDesc' },
  { id: 'context', label: 'settingsFace.groupContext', desc: 'settingsFace.groupContextDesc' },
  { id: 'runtime', label: 'settingsFace.groupRuntime', desc: 'settingsFace.groupRuntimeDesc' },
  { id: 'system', label: 'settingsFace.groupSystem', desc: 'settingsFace.groupSystemDesc' },
];

/**
 * 子页搜索匹配：命中标题/描述文案，或段/面板/子页标识（大小写不敏感）。
 * 搜「effectPolicy」能直达工具执行安全——标识也进匹配面。
 */
export function subMatchesQuery(
  sub: SettingsSubgroup,
  query: string,
  text: (key: MessageKey) => string,
): boolean {
  const q = query.trim().toLowerCase();
  if (!q) return true;
  const haystack = [
    text(sub.label),
    text(sub.desc),
    sub.id,
    ...sub.items.map((item) => (item.kind === 'section' ? item.name : item.id)),
  ]
    .join(' ')
    .toLowerCase();
  return haystack.includes(q);
}

/** 常用段的卡片标题文案（缺省回落段名） */
const SECTION_TITLE_KEYS: Record<string, MessageKey> = {
  modelCall: 'settingsFace.sectionModelCall',
  defaults: 'settingsFace.sectionDefaults',
  delegation: 'settingsFace.sectionDelegation',
  sessionAcl: 'settingsFace.sectionSessionAcl',
  session: 'settingsFace.sectionSession',
  webSearch: 'settingsFace.sectionWebSearch',
  documents: 'settingsFace.sectionDocuments',
  imageView: 'settingsFace.sectionImageView',
  subsystems: 'settingsFace.sectionSubsystems',
  knowledge: 'settingsFace.sectionKnowledge',
  memory: 'settingsFace.sectionMemory',
  cognition: 'settingsFace.sectionCognition',
  wisdom: 'settingsFace.sectionWisdom',
  contextEngine: 'settingsFace.sectionContextEngine',
  summary: 'settingsFace.sectionSummary',
  context: 'settingsFace.sectionContext',
  budgetPolicy: 'settingsFace.sectionBudgetPolicy',
  runGuard: 'settingsFace.sectionRunGuard',
  schedules: 'settingsFace.sectionSchedules',
  archives: 'settingsFace.sectionArchives',
  fileSend: 'settingsFace.sectionFileSend',
  agentRuntime: 'settingsFace.sectionAgentRuntime',
  concurrency: 'settingsFace.sectionConcurrency',
  security: 'settingsFace.sectionSecurity',
  credentials: 'settingsFace.sectionCredentials',
  tenancy: 'settingsFace.sectionTenancy',
  toolIsolation: 'settingsFace.sectionToolIsolation',
  effectPolicy: 'settingsFace.sectionEffectPolicy',
  observer: 'settingsFace.sectionObserver',
  observability: 'settingsFace.sectionObservability',
};

/** 通用段标准卡（标题按 i18n 映射，缺省回落段名） */
function Section({ name }: { name: string }): JSX.Element {
  const t = useT();
  const key = SECTION_TITLE_KEYS[name];
  return <SchemaSectionCard section={name} title={key ? t(key) : name} />;
}

/** 归档入口卡（6.4）：数据操作工作台不混入配置节奏，设置内留门 */
function ArchivesEntryCard({ onOpen }: { onOpen: () => void }): JSX.Element {
  const t = useT();
  return (
    <div className="panel settings-card" style={{ display: 'grid', gap: 8 }}>
      <h3 style={{ margin: 0 }}>{t('settingsFace.archivesEntryTitle')}</h3>
      <p className="small muted" style={{ margin: 0 }}>
        {t('settingsFace.archivesEntryDesc')}
      </p>
      <div>
        <button type="button" className="btn-secondary small" onClick={onOpen}>
          {t('settingsFace.archivesEntryOpen')}
        </button>
      </div>
    </div>
  );
}

/** 面板注册渲染（Record 保证面板 id 穷尽；面板只在所属子页挂载） */
function renderPanel(id: SettingsPanelId, onNavigate: SettingsWorkspaceProps['onNavigate']): JSX.Element {
  const renderers: Record<SettingsPanelId, () => JSX.Element> = {
    modelSettings: () => <ModelSettingsPanel />,
    agentSettings: () => <AgentSettingsPanel />,
    browserSettings: () => <BrowserSettingsPanel />,
    plugins: () => <PluginsPanel />,
    skillReview: () => <SkillReviewPanel />,
    integrations: () => <IntegrationsWorkspace onOpenJobs={onNavigate ? () => onNavigate('jobs') : undefined} />,
    appearance: () => <AppearanceSettingsPanel />,
    service: () => <ServiceSettingsPanel />,
    about: () => <AboutPanel />,
    unknownKeys: () => <UnknownKeysCard />,
    configBackup: () => <ConfigBackupPanel />,
    archivesEntry: () => <ArchivesEntryCard onOpen={() => onNavigate?.('archives')} />,
    tenantMembers: () => <TenantMembersPanel />,
    registryAgents: () => <RegistryAgentsPanel />,
    modelCatalog: () => <ModelCatalogPanel />,
    entitlements: () => <EntitlementsPanel />,
    usageDashboard: () => <UsageDashboardPanel />,
    channelBindings: () => <ChannelBindingsPanel />,
    registryMounts: () => <RegistryMountsPanel />,
    account: () => <AccountPanel />,
  };
  return renderers[id]();
}

const LAST_SUB_KEY = 'octopi.settings.lastSubgroup';

/** 上次访问子页（非法/缺失回落首子页；存储不可用同样回落） */
function loadLastSubgroup(): string {
  try {
    const saved = localStorage.getItem(LAST_SUB_KEY);
    if (saved && SUBGROUPS.some((s) => s.id === saved)) return saved;
  } catch {
    // 存储不可用：回落首子页
  }
  return 'models.providers';
}

export function SettingsWorkspace({ openSubgroupRequest, onNavigate }: SettingsWorkspaceProps): JSX.Element {
  const t = useT();
  const [subId, setSubId] = useState<string>(loadLastSubgroup);
  const [query, setQuery] = useState('');

  // 深链切页：请求对象变更即响应（同一请求不重放；无效 id 忽略）
  useEffect(() => {
    const id = openSubgroupRequest?.id;
    if (!id || !SUBGROUPS.some((s) => s.id === id)) return;
    setSubId(id);
    try {
      localStorage.setItem(LAST_SUB_KEY, id);
    } catch {
      // 存储不可用：本次会话生效
    }
  }, [openSubgroupRequest]);

  const goSub = (id: string): void => {
    setSubId(id);
    try {
      localStorage.setItem(LAST_SUB_KEY, id);
    } catch {
      // 存储不可用：本次会话生效
    }
  };

  // ── 角色过滤（M2 按角色渲染）：viewer 判定 + 段权清单（spec.auth） ──
  const [viewer, setViewer] = useState<SettingsViewer | null>(() =>
    getRegistryToken() ? null : 'host-face',
  );
  const [sectionAuth, setSectionAuth] = useState<ReadonlyMap<string, string>>(new Map());
  useEffect(() => {
    if (!getRegistryToken()) return; // 宿主面（§9.1）：无 registry 身份 = 全量可见
    const client = makeRegistryClient();
    let alive = true;
    void client.registryMe().then(
      (me) => {
        // 角色分档（真机拍板：无权限设置项不显示）：platform-admin > tenant-admin > member
        if (alive) {
          setViewer(me.isPlatformAdmin ? 'platform-admin' : me.role === 'admin' ? 'tenant-admin' : 'member');
        }
      },
      () => {
        // 身份不可判 → 少可见（fail-closed 按 member）
        if (alive) setViewer('member');
      },
    );
    void client.listConfigSections().then(
      (specs) => {
        if (alive) setSectionAuth(new Map(specs.map((s) => [s.section, s.auth])));
      },
      () => {
        // 段权取不到 → 空表：段卡按 fail-closed 全隐（少可见）
      },
    );
    return () => {
      alive = false;
    };
  }, []);

  const viewerNow: SettingsViewer = viewer ?? 'member'; // 未判明前少可见（fail-closed）
  const accessible = filterSubgroups(SUBGROUPS, viewerNow, sectionAuth);
  const sub = accessible.find((s) => s.id === subId) ?? accessible[0] ?? SUBGROUPS[0]!;
  const group = GROUPS.find((g) => g.id === sub.group) ?? GROUPS[0]!;
  const visible = accessible.filter((s) => subMatchesQuery(s, query, t));

  return (
    <div style={{ display: 'flex', gap: 16, padding: 16, height: 'calc(100vh - 48px)', overflow: 'hidden' }}>
      {/* 左：搜索过滤 + 两层导航（大组名=组标题不可点；子页=图标+可点项） */}
      <nav className="settings-nav">
        <div className="settings-nav-search">
          <NavIcon name="search" size={16} />
          <input
            type="search"
            value={query}
            onChange={(e) => setQuery(e.target.value)}
            placeholder={t('settingsFace.searchPlaceholder')}
            aria-label={t('settingsFace.searchPlaceholder')}
            // 浏览器密码管理器会把登录用户名灌进页面里它误认的文本框（真机：搜索框被
            // 自动填充 admin）——搜索框非表单字段，显式关自动填充
            autoComplete="off"
            name="settings-search"
          />
          {query && (
            <button
              type="button"
              className="settings-nav-clear"
              onClick={() => setQuery('')}
              aria-label={t('settingsFace.searchClear')}
            >
              ×
            </button>
          )}
        </div>
        {visible.length === 0 && (
          <div className="small muted" style={{ padding: '10px 8px' }}>
            {t('settingsFace.searchNoMatch')}
          </div>
        )}
        {GROUPS.map((item) => {
          const subs = visible.filter((s) => s.group === item.id);
          if (subs.length === 0) return null;
          return (
            <Fragment key={item.id}>
              <div className="settings-nav-group">{t(item.label)}</div>
              {subs.map((s) => (
                <button
                  key={s.id}
                  onClick={() => goSub(s.id)}
                  className={subId === s.id ? 'settings-nav-item settings-nav-item-active' : 'settings-nav-item'}
                >
                  <NavIcon name={s.icon} />
                  {t(s.label)}
                </button>
              ))}
            </Fragment>
          );
        })}
      </nav>
      {/* 右：单子页卡片流（全宽纵向流） */}
      <div style={{ flex: 1, minWidth: 0, overflow: 'auto' }}>
        <div style={{ display: 'grid', gap: 16, maxWidth: 980, paddingBottom: 24 }}>
          <div>
            <div className="small muted">{t(group.label)} ›</div>
            <h2 style={{ margin: 0 }}>{t(sub.label)}</h2>
            <div className="small muted">{t(sub.desc)}</div>
          </div>

          {/* 子页条目：SUBGROUPS 单一声明驱动渲染（与对账测试共源） */}
          {sub.items.map((item) =>
            item.kind === 'panel' ? (
              <Fragment key={`panel-${item.id}`}>{renderPanel(item.id, onNavigate)}</Fragment>
            ) : (
              <Section key={`section-${item.name}`} name={item.name} />
            ),
          )}
        </div>
      </div>
    </div>
  );
}
