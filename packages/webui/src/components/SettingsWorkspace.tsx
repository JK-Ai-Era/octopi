/**
 * SettingsWorkspace — 设置页 7 组壳（arch/settings-face.md §2：左组列表 → 右卡片流）。
 *
 * 卡片三种规格：全宽复合卡（模型/Agents/技能/插件/浏览器既有面板原样内嵌）、
 * 标准卡（SchemaSectionCard 通用段闭环）、入口卡（独立管理面）。
 * 保存沿用配置热生效 L0–L3 + hash 乐观锁；生效级徽标如实回执。
 */

import { useState } from 'react';
import { ModelSettingsPanel } from './ModelSettingsPanel';
import { AgentSettingsPanel } from './AgentSettingsPanel';
import { ConfigBackupPanel } from './ConfigBackupPanel';
import { ServiceSettingsPanel } from './ServiceSettingsPanel';
import { AppearanceSettingsPanel } from './AppearanceSettingsPanel';
import { AboutPanel } from './AboutPanel';
import { BrowserSettingsPanel } from './BrowserSettingsPanel';
import { SkillReviewPanel } from './SkillReviewPanel';
import { PluginsPanel } from './PluginsPanel';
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

export interface SettingsWorkspaceProps {
  /** 顶栏帮助按钮 / 深链（#settings / #settings-services）指定的初始分组 */
  initialTab?: SettingsTab;
}

/** 7 组定义（顺序 = 左组列表顺序） */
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

/**
 * 每组的段卡清单（**渲染与注册表对账测试共用的单一声明**，评审 M5）：
 * 渲染直接遍历本清单，测试断言 registry 的 generic/readonly 段全覆盖——
 * 注册表加段而清单漏排时测试红灯，而不是能力目录悄悄缺角。
 */
export const GROUP_SECTIONS: Record<SettingsTab, readonly string[]> = {
  models: ['modelCall', 'defaults'],
  agents: ['delegation', 'sessionAcl', 'session'],
  capabilities: ['webSearch', 'documents', 'imageView', 'subsystems'],
  knowledge: ['knowledge', 'memory', 'cognition', 'wisdom'],
  context: ['contextEngine', 'summary', 'context'],
  runtime: ['budgetPolicy', 'runGuard', 'schedules', 'archives', 'fileSend', 'agentRuntime', 'concurrency', 'fleet'],
  system: ['observer', 'observability', 'security', 'credentials', 'tenancy', 'toolIsolation', 'effectPolicy', 'web', 'gateway', 'channels'],
};

export function SettingsWorkspace({ initialTab = 'models' }: SettingsWorkspaceProps): JSX.Element {
  const t = useT();
  const [tab, setTab] = useState<SettingsTab>(initialTab);
  const group = GROUPS.find((g) => g.id === tab) ?? GROUPS[0]!;

  return (
    <div style={{ display: 'flex', gap: 16, padding: 16, height: 'calc(100vh - 48px)', overflow: 'hidden' }}>
      {/* 左：组列表（固定导航） */}
      <nav style={{ display: 'grid', gap: 4, alignContent: 'start', minWidth: 150 }}>
        <div className="small muted" style={{ padding: '4px 8px' }}>
          {t('settingsFace.navHeader')}
        </div>
        {GROUPS.map((item) => (
          <button
            key={item.id}
            onClick={() => setTab(item.id)}
            className={tab === item.id ? 'btn-primary small' : 'btn-ghost small'}
            style={{ textAlign: 'left' }}
          >
            {t(item.label)}
          </button>
        ))}
      </nav>
      {/* 右：卡片流（全宽纵向流） */}
      <div style={{ flex: 1, minWidth: 0, overflow: 'auto' }}>
        <div style={{ display: 'grid', gap: 16, maxWidth: 980, paddingBottom: 24 }}>
          <div>
            <h2 style={{ margin: 0 }}>{t(group.label)}</h2>
            <div className="small muted">{t(group.desc)}</div>
          </div>

          {/* 定制面板（全宽复合卡） */}
          {tab === 'models' && <ModelSettingsPanel />}
          {tab === 'agents' && <AgentSettingsPanel />}
          {tab === 'capabilities' && (
            <>
              <BrowserSettingsPanel />
              <SkillReviewPanel />
              <PluginsPanel />
            </>
          )}

          {/* 通用段卡：GROUP_SECTIONS 单一声明驱动渲染（与对账测试共源） */}
          {GROUP_SECTIONS[tab].map((name) => (
            <Section key={name} name={name} />
          ))}

          {/* 系统组尾部：外观/服务/备份/关于 */}
          {tab === 'system' && (
            <>
              <AppearanceSettingsPanel />
              <ServiceSettingsPanel />
              <UnknownKeysCard />
              <ConfigBackupPanel />
              <AboutPanel />
            </>
          )}
        </div>
      </div>
    </div>
  );
}
