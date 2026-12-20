/**
 * 设置页 GROUP_SECTIONS ↔ 段注册表对账（评审 M5 漂移防线）：
 * 清单是渲染与本测试共用的单一声明——注册表加段而清单漏排时这里红灯，
 * 能力目录不允许悄悄缺角。
 */
import { describe, it, expect } from 'vitest';
import { CONFIG_SECTIONS, getSectionJsonSchema } from '@octopi-agent/engine/config-admin/section-registry.js';
import { zh } from '../i18n/messages';
import { GROUP_SECTIONS, type SettingsTab } from './SettingsWorkspace';

describe('settings GROUP_SECTIONS 对账', () => {
  const rendered = new Set(Object.values(GROUP_SECTIONS).flatMap((s) => [...s]));

  it('清单里的段名都已登记在注册表', () => {
    const names = new Set(CONFIG_SECTIONS.map((s) => s.section));
    for (const section of rendered) {
      expect(names.has(section), `GROUP_SECTIONS 含未登记段 ${section}`).toBe(true);
    }
  });

  it('注册表的 generic 段全部入清单（能力目录无缺角）', () => {
    for (const spec of CONFIG_SECTIONS) {
      if (spec.ui !== 'generic') continue;
      expect(rendered.has(spec.section), `generic 段 ${spec.section} 未排入任何设置组`).toBe(true);
    }
  });

  it('注册表的 readonly 段全部入清单（只读展示也在能力目录内）', () => {
    for (const spec of CONFIG_SECTIONS) {
      if (spec.ui !== 'readonly') continue;
      expect(rendered.has(spec.section), `readonly 段 ${spec.section} 未排入任何设置组`).toBe(true);
    }
  });

  it('组内无重复段；custom/entry 段不进通用卡清单', () => {
    const all = Object.values(GROUP_SECTIONS).flatMap((s) => [...s]);
    expect(new Set(all).size).toBe(all.length);
    const byName = new Map(CONFIG_SECTIONS.map((s) => [s.section, s]));
    for (const section of all) {
      const spec = byName.get(section)!;
      expect(['generic', 'readonly'], `${section} 的 ui=${spec.ui} 不应进通用卡清单`).toContain(spec.ui);
    }
    // 7 组定义完整（缺一组 = 左组列表断档）
    expect(Object.keys(GROUP_SECTIONS).sort()).toEqual(
      (['models', 'agents', 'capabilities', 'knowledge', 'context', 'runtime', 'system'] as SettingsTab[]).sort(),
    );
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
