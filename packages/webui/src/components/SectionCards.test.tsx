// @vitest-environment jsdom
/**
 * SectionCards — 脏态与回执渲染 + 稳定序列化。
 *
 * 覆盖（大哥 2026-12-20 反馈）：改了未保存时状态必须显示「未保存修改」，
 * 绝不显示「✓ 已保存（需重启生效）」；保存后（非脏）才显示回执。
 */
import { render } from '@testing-library/react';
import { describe, expect, it, vi } from 'vitest';
import { SectionCard, APPLY_BADGE_KEYS } from './SectionCards';
import { stableSerialize } from './SchemaForm';

vi.mock('../i18n/react', () => ({
  useT: () => (key: string) => key,
}));

describe('徽标/回执文案分家', () => {
  it('生效级徽标绝不冒充保存回执（无「已保存」字样）', () => {
    // 徽标只说生效时机；「✓ 已保存…」只属于 APPLY_LABEL_KEYS（保存回执）
    expect(APPLY_BADGE_KEYS['restart-required']).toBe('settingsFace.badgeRestart');
    expect(APPLY_BADGE_KEYS['next-run']).toBe('settingsFace.badgeNextRun');
    expect(APPLY_BADGE_KEYS.hot).toBe('settingsFace.badgeHot');
    for (const key of Object.values(APPLY_BADGE_KEYS)) {
      expect(key.startsWith('settingsFace.apply')).toBe(false);
    }
  });
});

describe('stableSerialize', () => {
  it('键序无关；undefined 叶子按缺席算（清空=删除，与提交语义一致）', () => {
    expect(stableSerialize({ a: 1, b: { c: 2, d: 3 } })).toBe(
      stableSerialize({ b: { d: 3, c: 2 }, a: 1 }),
    );
    expect(stableSerialize({ a: undefined, b: 1 })).toBe(stableSerialize({ b: 1 }));
    expect(stableSerialize({ a: 1 })).not.toBe(stableSerialize({ a: 2 }));
  });
});

describe('SectionCard 脏态/回执', () => {
  it('dirty=true → 显示未保存修改、隐藏回执', () => {
    const { container } = render(
      <SectionCard title="测试卡" dirty receipt={{ applied: 'restart-required' }}>
        <div>body</div>
      </SectionCard>,
    );
    expect(container.textContent).toContain('settingsFace.unsavedChanges');
    expect(container.textContent).not.toContain('settingsFace.applyRestart');
  });

  it('dirty=false → 显示回执（生效级文案）', () => {
    const { container } = render(
      <SectionCard title="测试卡" dirty={false} receipt={{ applied: 'restart-required' }}>
        <div>body</div>
      </SectionCard>,
    );
    expect(container.textContent).toContain('settingsFace.applyRestart');
    expect(container.textContent).not.toContain('settingsFace.unsavedChanges');
  });
});
