/**
 * 设置页 SUBGROUPS ↔ 段注册表对账（评审 M5 漂移防线的二层 IA 版）：
 * 子页清单是渲染与本测试共用的单一声明——注册表加段而子页漏排时这里红灯，
 * 能力目录不允许悄悄缺角。
 */
import { describe, it, expect } from 'vitest';
import { CONFIG_SECTIONS, getSectionJsonSchema } from '@octopi-agent/engine/config-admin/section-registry.js';
import { zh, en } from '../i18n/messages';
import { PANEL_IDS, SUBGROUPS, subMatchesQuery, type SettingsPanelId, type SettingsTab } from './SettingsWorkspace';
import { NAV_ICON_NAMES } from './SettingsNavIcons';

const sectionNames = SUBGROUPS.flatMap((sg) =>
  sg.items.flatMap((item) => (item.kind === 'section' ? [item.name] : [])),
);
const panelIds = SUBGROUPS.flatMap((sg) =>
  sg.items.flatMap((item) => (item.kind === 'panel' ? [item.id] : [])),
);
const byName = new Map(CONFIG_SECTIONS.map((s) => [s.section, s]));

/** custom/entry 段的定制面板映射（新增此类段而漏配面板时「定制段面板映射」用例红灯） */
const CUSTOM_SECTION_PANELS: Record<string, SettingsPanelId> = {
  models: 'modelSettings',
  agents: 'agentSettings',
  browser: 'browserSettings',
  plugins: 'plugins',
  skills: 'skillReview',
  language: 'appearance',
};

describe('settings SUBGROUPS 对账', () => {
  it('子页 id 唯一且与所属组同前缀（深链 #settings/<组>/<子页> 同构）', () => {
    const ids = SUBGROUPS.map((s) => s.id);
    expect(new Set(ids).size).toBe(ids.length);
    for (const sg of SUBGROUPS) {
      expect(sg.id.startsWith(`${sg.group}.`), `子页 ${sg.id} 的 id 前缀应为 ${sg.group}.`).toBe(true);
    }
  });

  it('子页非空', () => {
    for (const sg of SUBGROUPS) {
      expect(sg.items.length, `子页 ${sg.id} 为空（空页不该出现在左导航）`).toBeGreaterThan(0);
    }
  });

  it('清单里的段名都已登记在注册表', () => {
    for (const section of sectionNames) {
      expect(byName.has(section), `SUBGROUPS 含未登记段 ${section}`).toBe(true);
    }
  });

  it('注册表的 generic 段全部入清单且恰好一次（能力目录无缺角）', () => {
    for (const spec of CONFIG_SECTIONS) {
      if (spec.ui !== 'generic') continue;
      const count = sectionNames.filter((n) => n === spec.section).length;
      expect(count, `generic 段 ${spec.section} 应恰好排入一个子页（现 ${count} 处）`).toBe(1);
    }
  });

  it('注册表的 readonly 段全部入清单且恰好一次（只读展示也在能力目录内）', () => {
    for (const spec of CONFIG_SECTIONS) {
      if (spec.ui !== 'readonly') continue;
      const count = sectionNames.filter((n) => n === spec.section).length;
      expect(count, `readonly 段 ${spec.section} 应恰好排入一个子页（现 ${count} 处）`).toBe(1);
    }
  });

  it('段卡清单无重复；custom/entry 段不进通用卡清单', () => {
    expect(new Set(sectionNames).size).toBe(sectionNames.length);
    for (const section of sectionNames) {
      const spec = byName.get(section)!;
      expect(['generic', 'readonly'], `${section} 的 ui=${spec.ui} 不应进通用卡清单`).toContain(spec.ui);
    }
  });

  it('定制段面板映射：每个 custom/entry 段有面板且面板已排入子页', () => {
    for (const spec of CONFIG_SECTIONS) {
      if (spec.ui !== 'custom' && spec.ui !== 'entry') continue;
      const panel = CUSTOM_SECTION_PANELS[spec.section];
      expect(panel, `custom/entry 段 ${spec.section} 缺面板映射`).toBeTruthy();
      expect(panelIds, `段 ${spec.section} 的面板 ${panel} 未排入任何子页`).toContain(panel);
    }
  });

  it('段归属一致：段卡所在子页的组 = 注册表登记的组', () => {
    for (const sg of SUBGROUPS) {
      for (const item of sg.items) {
        if (item.kind !== 'section') continue;
        const spec = byName.get(item.name)!;
        expect(spec.group, `段 ${item.name} 登记在组 ${spec.group}，却排入 ${sg.group} 的子页 ${sg.id}`).toBe(sg.group);
      }
    }
  });

  it('面板恰好出现一次（PANEL_IDS 全覆盖无重复）', () => {
    expect(new Set(panelIds).size).toBe(panelIds.length);
    for (const panel of PANEL_IDS) {
      expect(panelIds, `面板 ${panel} 未排入任何子页`).toContain(panel);
    }
    for (const id of panelIds) {
      expect(PANEL_IDS, `SUBGROUPS 含未注册面板 ${id}`).toContain(id);
    }
  });

  it('7 组齐全且每组至少一个子页（缺一组 = 左导航断档）', () => {
    const groups = new Set(SUBGROUPS.map((s) => s.group));
    expect([...groups].sort()).toEqual(
      (['models', 'agents', 'capabilities', 'knowledge', 'context', 'runtime', 'system'] as SettingsTab[]).sort(),
    );
  });

  it('子页标题/描述文案齐全（zh+en，不允许裸奔键名）', () => {
    const missing: string[] = [];
    for (const sg of SUBGROUPS) {
      for (const key of [sg.label, sg.desc]) {
        if (!(key in zh)) missing.push(`zh:${key}`);
        if (!(key in en)) missing.push(`en:${key}`);
      }
    }
    expect(missing, `缺少子页文案: ${missing.join(', ')}`).toEqual([]);
  });
});

describe('通用段字段 label 文案对账', () => {
  it('generic/readonly 段的每个 schema 字段都有 settingsFace.fields.<段>.<键>.label', () => {
    // 新增 schema 字段而漏写 label 时这里红灯——字段不允许在设置页裸奔键名
    const missing: string[] = [];
    for (const spec of CONFIG_SECTIONS) {
      if (spec.ui !== 'generic' && spec.ui !== 'readonly') continue;
      const schema = getSectionJsonSchema(spec.section) as
        | { properties?: Record<string, unknown> }
        | undefined;
      for (const key of Object.keys(schema?.properties ?? {})) {
        const labelKey = `settingsFace.fields.${spec.section}.${key}.label`;
        if (!(labelKey in zh)) missing.push(labelKey);
      }
    }
    expect(missing, `缺少字段 label 文案: ${missing.join(', ')}`).toEqual([]);
  });
});

describe('导航图标与搜索匹配', () => {
  it('每个子页都配已注册图标（新增子页漏配图标红灯）', () => {
    for (const sg of SUBGROUPS) {
      expect(NAV_ICON_NAMES, `子页 ${sg.id} 的图标 ${sg.icon} 未注册`).toContain(sg.icon);
    }
  });

  it('subMatchesQuery：标题/描述文案命中，段/面板/子页标识也命中；空查询全过', () => {
    const text = (k: string): string => (zh as Record<string, string>)[k] ?? k;
    const limits = SUBGROUPS.find((s) => s.id === 'runtime.limits')!;
    const toolsafety = SUBGROUPS.find((s) => s.id === 'system.toolsafety')!;

    expect(subMatchesQuery(limits, '', text)).toBe(true);
    expect(subMatchesQuery(limits, '护栏', text)).toBe(true); // zh 标题命中
    expect(subMatchesQuery(toolsafety, 'effectPolicy', text)).toBe(true); // 段标识直达
    expect(subMatchesQuery(toolsafety, 'TOOLSAFETY', text)).toBe(true); // 子页 id，大小写不敏感
    expect(subMatchesQuery(toolsafety, '不存在的词', text)).toBe(false);
  });
});
