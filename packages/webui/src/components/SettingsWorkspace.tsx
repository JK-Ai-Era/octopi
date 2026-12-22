/**
 * SettingsWorkspace — 设置页二层 IA 壳（arch/settings-face.md §2：七大组 → 25 子页）。
 *
 * 左导航两层：大组名只做组标题（不可点），小分组子页为可点项；右侧单子页卡片流。
 * 子页清单 SUBGROUPS 是渲染与对账测试共用的单一声明（评审 M5 纪律）：注册表加段
 * 而子页漏排时测试红灯，能力目录不允许悄悄缺角。页内排序原则「机制 → 参数 → 边界」。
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
import { SchemaSectionCard } from './SectionCards';
import { UnknownKeysCard } from './UnknownKeysCard';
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
 * 未知键/备份/归档入口）。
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
  items: readonly SettingsItem[];
}

export interface SettingsWorkspaceProps {
  /** 深链切页请求（token 递增防重放）：变更时切到目标子页 */
  openSubgroupRequest?: { id: string; token: number } | null;
  /** 跨面跳转（缺省则入口卡/面板内的跨面动作静默降级） */
  onNavigate?: (target: SettingsNavTarget) => void;
}

/**
 * 25 子页清单（顺序 = 左导航顺序；页内 items 顺序 = 展示顺序）。
 * 拆分与排序按功能逻辑：每组内「核心对象 → 参数调优 → 边界治理」，
 * danger 段垫在所属功能尾部。
 */
export const SUBGROUPS: readonly SettingsSubgroup[] = [
  // ── 组1 模型与推理 ──
  { id: 'models.providers', group: 'models', label: 'settingsFace.subProviders', desc: 'settingsFace.subProvidersDesc', items: [{ kind: 'panel', id: 'modelSettings' }] },
  { id: 'models.call', group: 'models', label: 'settingsFace.subModelCall', desc: 'settingsFace.subModelCallDesc', items: [{ kind: 'section', name: 'modelCall' }, { kind: 'section', name: 'defaults' }] },
  // ── 组2 Agents 与协作 ──
  { id: 'agents.agents', group: 'agents', label: 'settingsFace.subAgentsManage', desc: 'settingsFace.subAgentsManageDesc', items: [{ kind: 'panel', id: 'agentSettings' }] },
  { id: 'agents.session', group: 'agents', label: 'settingsFace.subSession', desc: 'settingsFace.subSessionDesc', items: [{ kind: 'section', name: 'session' }, { kind: 'section', name: 'sessionAcl' }] },
  { id: 'agents.delegation', group: 'agents', label: 'settingsFace.subDelegation', desc: 'settingsFace.subDelegationDesc', items: [{ kind: 'section', name: 'delegation' }] },
  // ── 组3 能力与工具 ──
  { id: 'capabilities.browser', group: 'capabilities', label: 'settingsFace.subBrowser', desc: 'settingsFace.subBrowserDesc', items: [{ kind: 'panel', id: 'browserSettings' }] },
  { id: 'capabilities.websearch', group: 'capabilities', label: 'settingsFace.subWebSearch', desc: 'settingsFace.subWebSearchDesc', items: [{ kind: 'section', name: 'webSearch' }] },
  { id: 'capabilities.documents', group: 'capabilities', label: 'settingsFace.subDocuments', desc: 'settingsFace.subDocumentsDesc', items: [{ kind: 'section', name: 'documents' }, { kind: 'section', name: 'imageView' }] },
  { id: 'capabilities.extensions', group: 'capabilities', label: 'settingsFace.subExtensions', desc: 'settingsFace.subExtensionsDesc', items: [{ kind: 'panel', id: 'plugins' }, { kind: 'panel', id: 'skillReview' }, { kind: 'section', name: 'subsystems' }] },
  { id: 'capabilities.integrations', group: 'capabilities', label: 'settingsFace.subIntegrations', desc: 'settingsFace.subIntegrationsDesc', items: [{ kind: 'panel', id: 'integrations' }] },
  // ── 组4 知识与记忆 ──
  { id: 'knowledge.knowledge', group: 'knowledge', label: 'settingsFace.subKnowledge', desc: 'settingsFace.subKnowledgeDesc', items: [{ kind: 'section', name: 'knowledge' }] },
  { id: 'knowledge.distillation', group: 'knowledge', label: 'settingsFace.subDistillation', desc: 'settingsFace.subDistillationDesc', items: [{ kind: 'section', name: 'memory' }, { kind: 'section', name: 'cognition' }, { kind: 'section', name: 'wisdom' }] },
  // ── 组5 上下文与质量 ──
  { id: 'context.assembly', group: 'context', label: 'settingsFace.subContextAssembly', desc: 'settingsFace.subContextAssemblyDesc', items: [{ kind: 'section', name: 'contextEngine' }, { kind: 'section', name: 'context' }] },
  { id: 'context.summary', group: 'context', label: 'settingsFace.subContextSummary', desc: 'settingsFace.subContextSummaryDesc', items: [{ kind: 'section', name: 'summary' }] },
  // ── 组6 运行与保障 ──
  { id: 'runtime.limits', group: 'runtime', label: 'settingsFace.subRunLimits', desc: 'settingsFace.subRunLimitsDesc', items: [{ kind: 'section', name: 'budgetPolicy' }, { kind: 'section', name: 'runGuard' }] },
  { id: 'runtime.concurrency', group: 'runtime', label: 'settingsFace.subConcurrency', desc: 'settingsFace.subConcurrencyDesc', items: [{ kind: 'section', name: 'concurrency' }, { kind: 'section', name: 'agentRuntime' }] },
  { id: 'runtime.schedules', group: 'runtime', label: 'settingsFace.subSchedules', desc: 'settingsFace.subSchedulesDesc', items: [{ kind: 'section', name: 'schedules' }] },
  { id: 'runtime.data', group: 'runtime', label: 'settingsFace.subRunData', desc: 'settingsFace.subRunDataDesc', items: [{ kind: 'panel', id: 'archivesEntry' }, { kind: 'section', name: 'archives' }, { kind: 'section', name: 'fileSend' }] },
  { id: 'runtime.fleet', group: 'runtime', label: 'settingsFace.subFleet', desc: 'settingsFace.subFleetDesc', items: [{ kind: 'section', name: 'fleet' }] },
  // ── 组7 系统与治理 ──
  { id: 'system.observability', group: 'system', label: 'settingsFace.subObservability', desc: 'settingsFace.subObservabilityDesc', items: [{ kind: 'section', name: 'observer' }, { kind: 'section', name: 'observability' }] },
  { id: 'system.access', group: 'system', label: 'settingsFace.subAccess', desc: 'settingsFace.subAccessDesc', items: [{ kind: 'section', name: 'security' }, { kind: 'section', name: 'credentials' }, { kind: 'section', name: 'tenancy' }] },
  { id: 'system.toolsafety', group: 'system', label: 'settingsFace.subToolSafety', desc: 'settingsFace.subToolSafetyDesc', items: [{ kind: 'section', name: 'toolIsolation' }, { kind: 'section', name: 'effectPolicy' }] },
  { id: 'system.appearance', group: 'system', label: 'settingsFace.subAppearance', desc: 'settingsFace.subAppearanceDesc', items: [{ kind: 'panel', id: 'appearance' }] },
  { id: 'system.services', group: 'system', label: 'settingsFace.subServices', desc: 'settingsFace.subServicesDesc', items: [{ kind: 'panel', id: 'service' }, { kind: 'section', name: 'web' }, { kind: 'section', name: 'gateway' }, { kind: 'section', name: 'channels' }, { kind: 'panel', id: 'about' }] },
  { id: 'system.governance', group: 'system', label: 'settingsFace.subGovernance', desc: 'settingsFace.subGovernanceDesc', items: [{ kind: 'panel', id: 'unknownKeys' }, { kind: 'panel', id: 'configBackup' }] },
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

  const sub = SUBGROUPS.find((s) => s.id === subId) ?? SUBGROUPS[0]!;
  const group = GROUPS.find((g) => g.id === sub.group) ?? GROUPS[0]!;

  return (
    <div style={{ display: 'flex', gap: 16, padding: 16, height: 'calc(100vh - 48px)', overflow: 'hidden' }}>
      {/* 左：两层导航（大组名=组标题不可点；子页=可点项） */}
      <nav style={{ display: 'grid', gap: 2, alignContent: 'start', minWidth: 170, overflowY: 'auto' }}>
        <div className="small muted" style={{ padding: '4px 8px' }}>
          {t('settingsFace.navHeader')}
        </div>
        {GROUPS.map((item) => (
          <Fragment key={item.id}>
            <div
              className="small muted"
              style={{ padding: '10px 8px 2px', fontSize: 11, letterSpacing: 0.4 }}
            >
              {t(item.label)}
            </div>
            {SUBGROUPS.filter((s) => s.group === item.id).map((s) => (
              <button
                key={s.id}
                onClick={() => goSub(s.id)}
                className={subId === s.id ? 'btn-primary small' : 'btn-ghost small'}
                style={{ textAlign: 'left' }}
              >
                {t(s.label)}
              </button>
            ))}
          </Fragment>
        ))}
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
