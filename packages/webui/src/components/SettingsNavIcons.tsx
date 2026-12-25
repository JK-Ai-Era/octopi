/**
 * SettingsNavIcons — 设置页左导航子页图标（24×24 描线几何，统一 stroke 风格）。
 *
 * 图标只做导航识别，不做装饰：形状刻意保持简单几何（与截图参考的描线风一致），
 * 单色随 currentColor，明暗主题都成立。新增子页必须配图标（对账测试断言全覆盖）。
 */

import type { JSX } from 'react';

export const NAV_ICON_NAMES = [
  'search',
  'providers',
  'call',
  'agents',
  'session',
  'delegation',
  'browser',
  'websearch',
  'documents',
  'plugins',
  'skills',
  'subsystems',
  'integrations',
  'knowledge',
  'distillation',
  'assembly',
  'summary',
  'limits',
  'concurrency',
  'schedules',
  'data',
  'fleet',
  'observability',
  'access',
  'toolsafety',
  'appearance',
  'services',
  'governance',
  'members',
  'registry',
  'route',
  'mounts',
] as const;
export type SettingsIconName = (typeof NAV_ICON_NAMES)[number];

const PATHS: Record<SettingsIconName, JSX.Element> = {
  search: (
    <>
      <circle cx="11" cy="11" r="6" />
      <path d="M20 20l-4.7-4.7" />
    </>
  ),
  providers: (
    <>
      <path d="M4 8l8-4 8 4-8 4-8-4z" />
      <path d="M4 12l8 4 8-4" />
      <path d="M4 16l8 4 8-4" />
    </>
  ),
  call: (
    <>
      <path d="M4 7h9M19 7h1M4 12h3M11 12h9M4 17h12M20 17h0" />
      <circle cx="15.5" cy="7" r="2.2" />
      <circle cx="8.5" cy="12" r="2.2" />
      <circle cx="17.5" cy="17" r="2.2" />
    </>
  ),
  agents: (
    <>
      <circle cx="12" cy="8" r="3.5" />
      <path d="M5.5 20c.8-3.6 3.5-5.5 6.5-5.5s5.7 1.9 6.5 5.5" />
    </>
  ),
  session: (
    <path d="M5 5h14a1 1 0 011 1v9a1 1 0 01-1 1h-8l-5 4v-4H5a1 1 0 01-1-1V6a1 1 0 011-1z" />
  ),
  delegation: (
    <>
      <circle cx="6" cy="6" r="2" />
      <circle cx="6" cy="18" r="2" />
      <circle cx="18" cy="12" r="2" />
      <path d="M8 6h3.5a4.5 4.5 0 014.5 4.5M8 18h3.5a4.5 4.5 0 004.5-4.5" />
    </>
  ),
  browser: (
    <>
      <circle cx="12" cy="12" r="8" />
      <path d="M4 12h16" />
      <path d="M12 4c2.5 2.4 2.5 13.6 0 16M12 4c-2.5 2.4-2.5 13.6 0 16" />
    </>
  ),
  websearch: (
    <>
      <circle cx="11" cy="11" r="6" />
      <path d="M20 20l-4.7-4.7" />
    </>
  ),
  documents: (
    <>
      <path d="M7 3h7l4 4v13a1 1 0 01-1 1H7a1 1 0 01-1-1V4a1 1 0 011-1z" />
      <path d="M14 3v4h4" />
    </>
  ),
  plugins: (
    <>
      <path d="M9 3v5M15 3v5" />
      <path d="M6 8h12v3a6 6 0 01-12 0V8z" />
      <path d="M12 17v4" />
    </>
  ),
  skills: (
    <path d="M12 3l2.6 5.5 6 .8-4.4 4.2 1.1 6L12 16.7l-5.3 2.8 1.1-6-4.4-4.2 6-.8z" />
  ),
  subsystems: (
    <>
      <rect x="4" y="4" width="7" height="7" rx="1.5" />
      <rect x="13" y="4" width="7" height="7" rx="1.5" />
      <rect x="4" y="13" width="7" height="7" rx="1.5" />
      <rect x="13" y="13" width="7" height="7" rx="1.5" />
    </>
  ),
  integrations: (
    <>
      <path d="M9.5 14.5l5-5" />
      <path d="M8 12l-2 2a3 3 0 004.2 4.2l2-2M16 12l2-2a3 3 0 00-4.2-4.2l-2 2" />
    </>
  ),
  knowledge: (
    <>
      <path d="M12 7c-2-2-5-2.5-8-2v12c3-.5 6 0 8 2 2-2 5-2.5 8-2V5c-3-.5-6 0-8 2z" />
      <path d="M12 7v12" />
    </>
  ),
  distillation: <path d="M4 5h16l-6 7v6l-4 2v-8z" />,
  assembly: (
    <>
      <rect x="4" y="4" width="16" height="16" rx="2" />
      <path d="M4 10h16M10 10v10" />
    </>
  ),
  summary: (
    <>
      <path d="M8 4v4H4M16 4v4h4M8 20v-4H4M16 20v-4h4" />
      <rect x="9" y="9" width="6" height="6" rx="1" />
    </>
  ),
  limits: <path d="M12 3l7 3v5c0 4.5-2.8 7.8-7 9-4.2-1.2-7-4.5-7-9V6z" />,
  concurrency: (
    <>
      <path d="M6.5 8A7 7 0 0117 6.5M17.5 16A7 7 0 017 17.5" />
      <path d="M17 3v4h-4M7 21v-4h4" />
    </>
  ),
  schedules: (
    <>
      <circle cx="12" cy="12" r="8" />
      <path d="M12 7.5V12l3 2.5" />
    </>
  ),
  data: (
    <>
      <rect x="4" y="5" width="16" height="4" rx="1" />
      <path d="M6 9v10h12V9" />
      <path d="M10 13h4" />
    </>
  ),
  fleet: (
    <>
      <rect x="4" y="5" width="16" height="6" rx="1.5" />
      <rect x="4" y="13" width="16" height="6" rx="1.5" />
      <path d="M8 8h.01M8 16h.01" />
    </>
  ),
  observability: (
    <>
      <path d="M2.5 12S6 6 12 6s9.5 6 9.5 6-3.5 6-9.5 6-9.5-6-9.5-6z" />
      <circle cx="12" cy="12" r="2.5" />
    </>
  ),
  access: (
    <>
      <circle cx="9" cy="14" r="4" />
      <path d="M12 11l8-8M17 6l2 2M14 9l2 2" />
    </>
  ),
  toolsafety: (
    <>
      <rect x="5" y="11" width="14" height="9" rx="2" />
      <path d="M8 11V8a4 4 0 018 0v3" />
    </>
  ),
  appearance: (
    <>
      <circle cx="12" cy="12" r="4" />
      <path d="M12 3v2.5M12 18.5V21M3 12h2.5M18.5 12H21M5.6 5.6l1.8 1.8M16.6 16.6l1.8 1.8M18.4 5.6l-1.8 1.8M7.4 16.6l-1.8 1.8" />
    </>
  ),
  services: (
    <>
      <path d="M12 4v8" />
      <path d="M7.5 6.5a7 7 0 109 0" />
    </>
  ),
  governance: (
    <>
      <path d="M5 7l2 2 3.5-3.5M5 15l2 2 3.5-3.5" />
      <path d="M13 7.5h6M13 15.5h6" />
    </>
  ),
  members: (
    <>
      <circle cx="9" cy="8" r="3" />
      <path d="M4 19c0-2.8 2.2-5 5-5s5 2.2 5 5" />
      <circle cx="16.5" cy="9.5" r="2.2" />
      <path d="M15 14.6c2.7.3 4.7 2.4 4.7 4.9" />
    </>
  ),
  registry: (
    <>
      <ellipse cx="12" cy="6" rx="7" ry="2.8" />
      <path d="M5 6v12c0 1.5 3.1 2.8 7 2.8s7-1.3 7-2.8V6" />
      <path d="M5 12c0 1.5 3.1 2.8 7 2.8s7-1.3 7-2.8" />
    </>
  ),
  route: (
    <>
      <circle cx="6" cy="6" r="2" />
      <circle cx="18" cy="6" r="2" />
      <circle cx="18" cy="18" r="2" />
      <path d="M8 6h4a4 4 0 014 4v6" />
      <path d="M6 8v10h10" />
    </>
  ),
  mounts: (
    <>
      <path d="M10 14l-2 2a3.5 3.5 0 01-5-5l2-2" />
      <path d="M14 10l2-2a3.5 3.5 0 015 5l-2 2" />
      <path d="M9 15l6-6" />
    </>
  ),
};

/** 子页/搜索框图标（描线随 currentColor；name 由 NAV_ICON_NAMES 穷尽） */
export function NavIcon({ name, size = 18 }: { name: SettingsIconName; size?: number }): JSX.Element {
  return (
    <svg
      width={size}
      height={size}
      viewBox="0 0 24 24"
      fill="none"
      stroke="currentColor"
      strokeWidth={1.7}
      strokeLinecap="round"
      strokeLinejoin="round"
      aria-hidden="true"
    >
      {PATHS[name]}
    </svg>
  );
}
