/**
 * 配置段注册表（arch/settings-face.md §4）—— 设置页能力门面的段登记与通用段纯逻辑。
 *
 * 定位：「哪些顶层段可以通用编辑、属于哪个分组、以什么生效级、什么风险」的单一
 * 真相源；WebUI 经 gateway 接口消费（**前端不手抄段清单**）。与 `octopi.schema.json`
 * 同源（字段定义在 Zod 段 schema，本模块现场生成段级 JSON Schema）。
 *
 * 生效级口径（评审 H3 修正后，2026-12-20）：**无内存配置刷新机制前，通用段写一律
 * `restart-required`**——`updateSection` 只写盘、不刷新 gateway 运行时配置对象，
 * 所谓「新 run 生效」并不成立（level 路由的 next-run 只存在于 setModelLevels 的
 * 定制热应用路径）。宁可如实报「需重启」，不虚报生效。P2 落地 reloadRuntimeConfig
 * （写盘 → 刷新运行时 config → invalidateAllAgentBuilds）后，再按各段消费点把
 * per-call / agent-build 读取的段逐个降级为 `next-run` 乃至 `hot`，并在
 * `applyBasis` 记录消费点依据。
 *
 * `apply` 字段对 `custom` 段（models/agents/channels）描述的是其**定制面板写路径**
 * 的生效级（存在真实热应用）；对 `generic` 段描述 `updateSection` 的生效级。
 *
 * 模块纪律（依赖方向）：只 import zod 与同包 config-schema；gateway 消费本模块
 * 的接口；webui 只做呈现。
 */
import { z } from 'zod';

import { engineConfigSchema } from '../config-schema/engine.js';
import { GOV_AUTH_RANK, resolveGovAtPath, resolveGovLeaves, type GovAuth } from '../config-schema/gov.js';
import { SECTION_REDACTED } from './secret-keys.js';

/** 热应用生效级（与 gateway ConfigApplyResult.applied 同一值域） */
export type ConfigApplyLevel = 'hot' | 'next-run' | 'restart-required';

/** 设置页 7 组（arch/settings-face.md §2；顺序 = 左组列表顺序） */
export type ConfigSectionGroup =
  | 'models'
  | 'agents'
  | 'capabilities'
  | 'knowledge'
  | 'context'
  | 'runtime'
  | 'system';

/** 呈现类型：generic=通用段卡 / custom=定制面板 / entry=入口卡 / readonly=只读展示 */
export type ConfigSectionUi = 'generic' | 'custom' | 'entry' | 'readonly';

/** 通用段登记项 */
export interface ConfigSectionSpec {
  /** octopi.json 顶层键（段名） */
  section: string;
  /** 设置页分组 */
  group: ConfigSectionGroup;
  /** 呈现类型 */
  ui: ConfigSectionUi;
  /** 热应用生效级（口径见文件头；generic 段当前一律 restart-required） */
  apply: ConfigApplyLevel;
  /** 生效级判定依据（考证出处 / 保守理由；考证过才降级） */
  applyBasis: string;
  /** 风险级：danger=安全敏感写（无认证拒写 + 写后安全指纹重锚） */
  risk: 'normal' | 'danger';
  /** 是否允许通用写（custom/readonly 不可经通用 API 写） */
  writable: boolean;
  /**
   * 段写权（arch/config-governance.md §2 两轴之 auth）：现场派生自 Zod 段 schema 的
   * gov 标注——**段内最严叶**（混合段如 knowledge：host-ops 叶决定整段只走宿主面），
   * 缺标 fail-closed host-ops。路由判权与 WebUI 角色渲染共同消费（勿手填、勿复制）。
   */
  auth: GovAuth;
}

/** P1 保守口径：无热刷新机制，generic 一律 restart-required（P2 逐段降级） */
const RESTART: ConfigApplyLevel = 'restart-required';
const RESTART_BASIS_GENERIC =
  'P1 无运行时配置刷新机制（updateSection 只写盘）；P2 reloadRuntimeConfig 后按消费点降级';
const RESTART_BASIS_STARTUP = 'gateway 启动期装配（构造快照），重启才生效';
const RESTART_BASIS_GENERIC_REFUSED = '定制面板独占写路径；生效级由该路径的热应用决定';

/** 产品语言枚举（compose `language` 字段与通用段表单的单一真相源，评审 L1）。
 * 提前于段权派生定义：getSectionJsonSchema('language') 引用它，而 CONFIG_SECTIONS
 * 的 auth 派生在模块求值期执行——const 不提升，后置会 TDZ。 */
export const PRODUCT_LANGUAGES = ['zh', 'en'] as const;

const BASE_CONFIG_SECTIONS: readonly Omit<ConfigSectionSpec, 'auth'>[] = [
  // ── 组1 模型与推理 ──
  { section: 'models', group: 'models', ui: 'custom', apply: 'next-run', applyBasis: 'provider/level 定制路径有真实热应用（updateProvider 清缓存 / setModelLevels + invalidateAllAgentBuilds）', risk: 'normal', writable: false },
  { section: 'modelCall', group: 'models', ui: 'generic', apply: RESTART, applyBasis: RESTART_BASIS_GENERIC, risk: 'normal', writable: true },
  { section: 'defaults', group: 'models', ui: 'generic', apply: RESTART, applyBasis: RESTART_BASIS_GENERIC, risk: 'normal', writable: true },

  // ── 组2 Agents 与协作 ──
  { section: 'agents', group: 'agents', ui: 'custom', apply: 'hot', applyBasis: 'createAgent/updateAgent 定制路径：写盘→安全署名→热应用（assertHotApplyAllowed 把关）', risk: 'danger', writable: false },
  { section: 'delegation', group: 'agents', ui: 'generic', apply: RESTART, applyBasis: RESTART_BASIS_GENERIC, risk: 'normal', writable: true },
  { section: 'sessionAcl', group: 'agents', ui: 'generic', apply: RESTART, applyBasis: RESTART_BASIS_GENERIC, risk: 'danger', writable: true },
  { section: 'session', group: 'agents', ui: 'generic', apply: RESTART, applyBasis: RESTART_BASIS_GENERIC, risk: 'normal', writable: true },

  // ── 组3 能力与工具 ──
  { section: 'browser', group: 'capabilities', ui: 'custom', apply: 'next-run', applyBasis: 'engine 定制路径写 + agent 构建装配', risk: 'normal', writable: false },
  // danger 注记（评审 M2）：provider `baseUrl` 可配 → 匿名方可把密钥外送第三方
  // （保占位密钥 + 改 baseUrl 的「改邻键保密钥」同型）。无认证拒写是外泄面封堵。
  { section: 'webSearch', group: 'capabilities', ui: 'generic', apply: RESTART, applyBasis: RESTART_BASIS_GENERIC, risk: 'danger', writable: true },
  { section: 'documents', group: 'capabilities', ui: 'generic', apply: RESTART, applyBasis: RESTART_BASIS_GENERIC, risk: 'normal', writable: true },
  { section: 'imageView', group: 'capabilities', ui: 'generic', apply: RESTART, applyBasis: RESTART_BASIS_GENERIC, risk: 'normal', writable: true },
  { section: 'plugins', group: 'capabilities', ui: 'custom', apply: RESTART, applyBasis: RESTART_BASIS_STARTUP, risk: 'danger', writable: false },
  { section: 'skills', group: 'capabilities', ui: 'entry', apply: 'hot', applyBasis: '技能文件双层发现，评审队列即时生效', risk: 'normal', writable: false },
  { section: 'subsystems', group: 'capabilities', ui: 'generic', apply: RESTART, applyBasis: RESTART_BASIS_GENERIC, risk: 'danger', writable: true },

  // ── 组4 知识与记忆 ──
  { section: 'knowledge', group: 'knowledge', ui: 'generic', apply: RESTART, applyBasis: RESTART_BASIS_GENERIC, risk: 'normal', writable: true },
  { section: 'memory', group: 'knowledge', ui: 'generic', apply: RESTART, applyBasis: RESTART_BASIS_GENERIC, risk: 'normal', writable: true },
  { section: 'cognition', group: 'knowledge', ui: 'generic', apply: RESTART, applyBasis: RESTART_BASIS_GENERIC, risk: 'normal', writable: true },
  { section: 'wisdom', group: 'knowledge', ui: 'generic', apply: RESTART, applyBasis: RESTART_BASIS_GENERIC, risk: 'normal', writable: true },

  // ── 组5 上下文与质量 ──
  { section: 'contextEngine', group: 'context', ui: 'generic', apply: RESTART, applyBasis: RESTART_BASIS_GENERIC, risk: 'normal', writable: true },
  { section: 'summary', group: 'context', ui: 'generic', apply: RESTART, applyBasis: RESTART_BASIS_GENERIC, risk: 'normal', writable: true },
  { section: 'context', group: 'context', ui: 'generic', apply: RESTART, applyBasis: RESTART_BASIS_GENERIC, risk: 'normal', writable: true },

  // ── 组6 运行与保障 ──
  { section: 'budgetPolicy', group: 'runtime', ui: 'generic', apply: RESTART, applyBasis: RESTART_BASIS_GENERIC, risk: 'normal', writable: true },
  { section: 'runGuard', group: 'runtime', ui: 'generic', apply: RESTART, applyBasis: RESTART_BASIS_GENERIC, risk: 'normal', writable: true },
  { section: 'schedules', group: 'runtime', ui: 'generic', apply: RESTART, applyBasis: RESTART_BASIS_GENERIC, risk: 'normal', writable: true },
  { section: 'archives', group: 'runtime', ui: 'generic', apply: RESTART, applyBasis: RESTART_BASIS_GENERIC, risk: 'normal', writable: true },
  { section: 'fileSend', group: 'runtime', ui: 'generic', apply: RESTART, applyBasis: RESTART_BASIS_GENERIC, risk: 'normal', writable: true },
  { section: 'agentRuntime', group: 'runtime', ui: 'generic', apply: RESTART, applyBasis: RESTART_BASIS_GENERIC, risk: 'normal', writable: true },
  { section: 'concurrency', group: 'runtime', ui: 'generic', apply: RESTART, applyBasis: RESTART_BASIS_GENERIC, risk: 'normal', writable: true },
  { section: 'fleet', group: 'runtime', ui: 'readonly', apply: RESTART, applyBasis: RESTART_BASIS_STARTUP, risk: 'danger', writable: false },

  // ── 组7 系统与治理 ──
  { section: 'observer', group: 'system', ui: 'generic', apply: RESTART, applyBasis: RESTART_BASIS_STARTUP + '（ObserverHub 构造装配）', risk: 'normal', writable: true },
  { section: 'observability', group: 'system', ui: 'generic', apply: RESTART, applyBasis: RESTART_BASIS_GENERIC, risk: 'normal', writable: true },
  // danger 段：无认证拒写（router 闸）+ 写后安全指纹重锚（reattestAfterSecurityWrite，评审 H1）
  { section: 'security', group: 'system', ui: 'generic', apply: RESTART, applyBasis: RESTART_BASIS_GENERIC, risk: 'danger', writable: true },
  { section: 'credentials', group: 'system', ui: 'generic', apply: RESTART, applyBasis: RESTART_BASIS_GENERIC, risk: 'danger', writable: true },
  { section: 'tenancy', group: 'system', ui: 'generic', apply: RESTART, applyBasis: RESTART_BASIS_GENERIC, risk: 'danger', writable: true },
  { section: 'toolIsolation', group: 'system', ui: 'generic', apply: RESTART, applyBasis: RESTART_BASIS_GENERIC, risk: 'danger', writable: true },
  { section: 'effectPolicy', group: 'system', ui: 'generic', apply: RESTART, applyBasis: RESTART_BASIS_GENERIC, risk: 'danger', writable: true },
  // ui = 呈现类型（外观卡定制渲染）；writable = 通用段 API 可写（外观卡调 updateConfigSection）
  { section: 'language', group: 'system', ui: 'custom', apply: RESTART, applyBasis: 'CLI/webui/tui 在 serve 启动读取（src/cli/webui.ts）；写盘后需重启，非「刷新页面」', risk: 'normal', writable: true },
  { section: 'web', group: 'system', ui: 'readonly', apply: RESTART, applyBasis: RESTART_BASIS_STARTUP + '（端口/绑定）', risk: 'danger', writable: false },
  { section: 'gateway', group: 'system', ui: 'readonly', apply: RESTART, applyBasis: RESTART_BASIS_STARTUP + '（端口/绑定）', risk: 'danger', writable: false },
  // channels 已迁出 octopi.json（ChannelStore / channels/ 目录），CLI 配置管理只留只读兼容面
  { section: 'channels', group: 'system', ui: 'readonly', apply: RESTART, applyBasis: RESTART_BASIS_GENERIC_REFUSED, risk: 'normal', writable: false },
];

/** 无段 schema 的段（compose 枚举 / readonly 进程面）显式 auth（gov 表：均 host-ops）；
 * 与 suite 侧 gov 标注的一致性由 tests/config-governance.test.ts 对账锚定 */
const SECTION_AUTH_NO_SCHEMA: Record<string, GovAuth> = {
  language: 'host-ops',
  web: 'host-ops',
  gateway: 'host-ops',
  channels: 'host-ops',
};

/**
 * 段写权派生（arch/config-governance.md §2）：段内**最严叶** auth——混合段
 * （如 knowledge：多数叶 platform-admin、service.* 为 host-ops）整段从最严者，
 * 否则平台级身份可借整段写越权改 host-ops 叶。缺标 fail-closed host-ops。
 *
 * @param section - octopi.json 顶层键
 * @returns 段写权（gov.auth）
 */
export function getConfigSectionAuth(section: string): GovAuth {
  const schema = getSectionJsonSchema(section);
  if (!schema) return SECTION_AUTH_NO_SCHEMA[section] ?? 'host-ops';
  let acc: GovAuth | undefined;
  for (const leaf of resolveGovLeaves(schema)) {
    const auth = leaf.gov.auth ?? 'host-ops';
    if (acc === undefined || GOV_AUTH_RANK[auth] > GOV_AUTH_RANK[acc]) acc = auth;
  }
  return acc ?? 'host-ops';
}

/**
 * 配置路径写权（定制路由判权用）：节点自身 gov.auth（继承合并）；缺标/未命中
 * fail-closed host-ops。`path` 为段内点号路径（非空，如 `level`、`providers`）；
 * 整段写权用 {@link getConfigSectionAuth}（最严叶语义不同，勿混用）。
 *
 * @param section - octopi.json 顶层键
 * @param path - 段内点号路径
 * @returns 该节点写权（gov.auth）
 */
export function getConfigPathAuth(section: string, path: string): GovAuth {
  const schema = getSectionJsonSchema(section);
  if (!schema) return SECTION_AUTH_NO_SCHEMA[section] ?? 'host-ops';
  return resolveGovAtPath(schema, path)?.auth ?? 'host-ops';
}

/** 段登记（auth 现场派生自 Zod 段 schema gov 标注——判权单源，勿手填） */
export const CONFIG_SECTIONS: readonly ConfigSectionSpec[] = BASE_CONFIG_SECTIONS.map((s) => ({
  ...s,
  auth: getConfigSectionAuth(s.section),
}));

/** 生效级对应的回执文案键（webui 用；此处不引 UI 文案） */
export const APPLY_LEVEL_LABEL_KEYS = {
  hot: 'settingsFace.applyHot',
  'next-run': 'settingsFace.applyNextRun',
  'restart-required': 'settingsFace.applyRestart',
} as const;

/**
 * 保护叶子（评审 M2）：这些叶子的变更**一律拒绝通用写**——它们是「需重启 + 宿主
 * 确认」（arch/ops-privileged-mode.md §4.3.1）或跨租户任命类治理面，人工改配置
 * 文件是唯一通道。键路径为段内点号路径；`*` 匹配任意对象键。
 */
export const PROTECTED_SECTION_LEAVES: Readonly<Record<string, readonly string[]>> = {
  // §4.3.1 热改禁区（jail/onJailUnavailable/privilegedAck/effects/escalation/opsAudit…）
  // 与 agent.update 的 assertHotApplyAllowed 同口径：console 不得成为绕过通道
  effectPolicy: [
    'jail',
    'onJailUnavailable',
    'privilegedAck',
    'effects',
    'escalation',
    'opsAudit',
    'opsAuditPath',
    'opsAuditExportPath',
    'dangerousCommands',
    'transactionRoots',
    'pathDenylist',
    'refuseFinalSymlink',
  ],
  // 跨租户共享项目的部署级任命（substrate schema 注释明确「真源在跨租户命名空间」）
  knowledge: ['projects.allowPublic'],
};

const INDEX_BY_NAME = new Map(CONFIG_SECTIONS.map((s) => [s.section, s]));

/**
 * 按段名取登记项。
 *
 * @param section - octopi.json 顶层键
 * @returns 登记项；未登记返回 undefined
 */
export function getConfigSection(section: string): ConfigSectionSpec | undefined {
  return INDEX_BY_NAME.get(section);
}

/**
 * 全量登记清单（拷贝）。
 *
 * @returns 段登记项数组
 */
export function listConfigSections(): ConfigSectionSpec[] {
  return [...CONFIG_SECTIONS];
}

/**
 * 是否允许通用段写（settings 通用卡/定制卡 → `ConfigApplyService.updateSection`）。
 *
 * 与 `ui` 解耦：`ui` 是呈现类型（language 走外观定制卡），`writable` 才是
 * 通用写 API 的准入判据。
 *
 * @param section - octopi.json 顶层键
 * @returns 段登记且 writable
 */
export function isGenericWritableSection(section: string): boolean {
  return INDEX_BY_NAME.get(section)?.writable === true;
}

export { isConfigPlaceholder, isSecretConfigKey, SECTION_REDACTED, redactSectionSecrets } from './secret-keys.js';

/**
 * 占位回填（PUT 时 `[redacted]` = 保持现值）。
 *
 * 边界（评审 L2）：数组按索引对应回填——客户端重排/删项后占位会映射到别的元素；
 * 值恰为字面量 `[redacted]` 且盘上无现值时该键被丢弃。这些语义为有意取舍，
 * 安全方向（不产生「猜出来」的新值）。
 *
 * @param incoming - 客户端提交值
 * @param stored - 盘上现值
 * @returns 解析后的落盘值
 */
export function resolveSectionEchoes(incoming: unknown, stored: unknown): unknown {
  return resolveWalk(incoming, stored);
}

function resolveWalk(incoming: unknown, stored: unknown): unknown {
  if (incoming === SECTION_REDACTED) return stored;
  if (incoming === null || typeof incoming !== 'object') return incoming;
  if (Array.isArray(incoming)) return incoming.map((v, i) => resolveWalk(v, Array.isArray(stored) ? stored[i] : undefined));
  const storedObj = (stored && typeof stored === 'object' && !Array.isArray(stored) ? stored : {}) as Record<string, unknown>;
  const out: Record<string, unknown> = {};
  for (const [k, v] of Object.entries(incoming as Record<string, unknown>)) {
    out[k] = resolveWalk(v, storedObj[k]);
  }
  return out;
}

/**
 * 保护叶子守卫（评审 M2）：{@link PROTECTED_SECTION_LEAVES} 登记的叶子有任何变更
 * （含删除）即拒绝。`*` 路径段匹配任意对象键。
 *
 * @param section - octopi.json 顶层键
 * @param incoming - 提交段值
 * @param stored - 盘上现值
 * @throws 有保护叶子变更时抛错（fail-loud：提示人工改配置文件 + 重启）
 */
export function assertProtectedLeavesUnchanged(section: string, incoming: unknown, stored: unknown): void {
  const leaves = PROTECTED_SECTION_LEAVES[section];
  if (!leaves) return;
  for (const path of leaves) {
    const segs = path.split('.');
    const before = getWalk(stored, segs);
    const after = getWalk(incoming, segs);
    if (JSON.stringify(before ?? null) !== JSON.stringify(after ?? null)) {
      throw new Error(
        `config_section_protected_leaf: ${section}.${path} 需重启 + 宿主确认（arch/ops-privileged-mode.md §4.3.1）——请人工编辑配置文件后重启`,
      );
    }
  }
}

function getWalk(value: unknown, segs: string[]): unknown {
  let cur = value;
  for (const seg of segs) {
    if (cur === null || typeof cur !== 'object') return undefined;
    if (seg === '*') {
      // 任意键：在当前对象的所有值里找（用于 providers.*.apiKey 类路径）
      const vals = Array.isArray(cur) ? cur : Object.values(cur as Record<string, unknown>);
      return vals.map((v) => getWalk(v, segs.slice(segs.indexOf(seg) + 1)));
    }
    cur = Array.isArray(cur) ? undefined : (cur as Record<string, unknown>)[seg];
  }
  return cur;
}

/**
 * 密钥外送守卫（评审 M2 纵深）：提交里**占位回填的密钥叶子**（`[redacted]` → 保持
 * 盘上明文）所在的对象，不允许同请求变更其他键（典型攻击：保密钥 + 改 `baseUrl`
 * 把保存的密钥外送第三方）。要改兄弟键请同时重新填写密钥。
 *
 * @param incoming - 客户端提交值（占位未解析）
 * @param stored - 盘上现值
 * @throws 存在「占位保密钥 + 改兄弟键」时抛错
 */
export function assertNoSecretSmuggling(incoming: unknown, stored: unknown): void {
  smuggleWalk(incoming, stored, '');
}

function smuggleWalk(incoming: unknown, stored: unknown, path: string): void {
  if (incoming === SECTION_REDACTED) return;
  if (incoming === null || typeof incoming !== 'object' || Array.isArray(incoming)) {
    if (Array.isArray(incoming) && Array.isArray(stored)) {
      incoming.forEach((v, i) => smuggleWalk(v, stored[i], `${path}[${i}]`));
    }
    return;
  }
  const obj = incoming as Record<string, unknown>;
  const storedObj = (stored && typeof stored === 'object' && !Array.isArray(stored) ? stored : {}) as Record<string, unknown>;
  // 「保密钥」= 占位且盘上确有现值可回填（占位无现值时解析为 undefined，无外泄面）
  const keepsSecret = (k: string, v: unknown): boolean =>
    v === SECTION_REDACTED && storedObj[k] !== undefined;
  const hasKeptSecret = Object.entries(obj).some(([k, v]) => keepsSecret(k, v));
  if (hasKeptSecret) {
    for (const [k, v] of Object.entries(obj)) {
      if (keepsSecret(k, v)) continue;
      if (JSON.stringify(v ?? null) !== JSON.stringify(storedObj[k] ?? null)) {
        throw new Error(
          `config_section_secret_smuggling: ${path || '(root)'} 含保持现值的密钥（${SECTION_REDACTED}）时不得同时变更其他键（防「改邻键保密钥」外送）——请重新填写密钥或分步修改`,
        );
      }
    }
    return;
  }
  for (const [k, v] of Object.entries(obj)) {
    smuggleWalk(v, storedObj[k], path ? `${path}.${k}` : k);
  }
}

/**
 * 叶子路径 diff（审计摘要用）：返回「发生变化的叶子点号路径」列表，值不上审计
 * （审计日志不该成为第二个明文面）。数组以 `[i]` 下标入路径。
 *
 * @param before - 旧值
 * @param after - 新值
 * @param prefix - 路径前缀（内部递归用）
 * @returns 变化叶子路径（含新增/删除/修改）
 */
export function diffLeafPaths(before: unknown, after: unknown, prefix = ''): string[] {
  if (JSON.stringify(before ?? null) === JSON.stringify(after ?? null)) return [];
  const bothObjects =
    before !== null && after !== null && typeof before === 'object' && typeof after === 'object' &&
    Array.isArray(before) === Array.isArray(after);
  if (!bothObjects) return [prefix || '(root)'];
  const keys = new Set([
    ...Object.keys((before ?? {}) as object),
    ...Object.keys((after ?? {}) as object),
  ]);
  const out: string[] = [];
  for (const k of keys) {
    const b = (before as Record<string, unknown>)[k];
    const a = (after as Record<string, unknown>)[k];
    out.push(...diffLeafPaths(b, a, prefix ? `${prefix}.${k}` : k));
  }
  return out;
}

/**
 * 段级 JSON Schema（通用段卡表单的数据源；由 Zod 段 schema 现场生成，
 * 与 `octopi.schema.json` 同源——字段定义单一真相源在 Zod）。
 *
 * `language` 不在 engine 段（compose 顶层枚举）在此特判；`web`/`gateway`
 * 为 readonly 进程面段，不提供 schema。
 *
 * @param section - octopi.json 顶层键
 * @returns JSON Schema 对象；无 schema 的段返回 undefined
 */
export function getSectionJsonSchema(section: string): Record<string, unknown> | undefined {
  if (section === 'language') {
    return {
      type: 'string',
      enum: [...PRODUCT_LANGUAGES],
      description: 'Product language shared by CLI/webui/tui (default zh)',
    };
  }
  const shape = (engineConfigSchema as unknown as { shape: Record<string, z.ZodTypeAny> }).shape;
  const schema = shape[section];
  if (!schema) return undefined;
  return z.toJSONSchema(schema, { io: 'input', unrepresentable: 'any' }) as Record<string, unknown>;
}
