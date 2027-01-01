/**
 * 配置治理元数据（arch/config-governance.md）—— 键级归属治理的唯一标注面。
 *
 * 三条法则（拍板 2027-01-01）：
 * 1. **外溢判定**：改动后果越过租户边界 → 平台统一；只在租户内生效 → 租户可配。
 * 2. **引用不创建**：租户对供给面（providers / 渠道连接 / 凭证）永远是引用不是创建。
 * 3. **单调收紧**：治理类的层级叠加只允许收紧方向（防「租户配置 = 提权通道」，MAJ-5）。
 *
 * 与 `config-admin/section-registry.ts` 的分工（勿混为双真相源）：
 * - **本模块（键级）**：这个键归谁的事（scope）、谁能写（auth）、下层能否覆盖
 *   （overridable）、消费点生效边界（effective，按 arch/config-hot-reload.md L0–L3 考证）。
 * - **section-registry（段级）**：设置页**写路径**的能力面（writable / risk / apply）。
 *   其 generic 段 `apply` 当前一律 `restart-required` 是保守占位（P2 逐段降级时
 *   以本模块 `effective` 考证值为准）。
 *
 * 标注方式：`.meta({ gov: … })`（Zod 自定义键直通 `toJSONSchema`，机读）。
 * 段级标注在组合处（engine.ts / index.ts），叶级例外在定义处；子节点缺省继承
 * 最近祖先，子节点标注**逐字段合并**（只写差异字段即可）。全叶覆盖由
 * `tests/config-governance.test.ts` 强制。
 *
 * @module
 */

/** 归属层级：这条配置管谁的事 */
export type GovScope = 'platform' | 'tenant' | 'user';

/** 最低授权角色：多租户形态下可写此键的最低角色（单机形态角色塌缩为运维者一人） */
export type GovAuth = 'host-ops' | 'platform-admin' | 'tenant-admin' | 'owner';

/** 下层覆盖语义（单调收紧法则的载体） */
export type GovOverridable = 'none' | 'tighten' | 'full';

/**
 * 消费点生效边界（与 `config-admin` ConfigApplyLevel 同值域）：
 * - `hot` —— 写注册表即生效（L0）
 * - `next-run` —— 新 run 生效，在跑 run 用旧值跑完（L1/L2）
 * - `restart-required` —— 需重启（L3 及未考证项）
 */
export type GovEffective = 'hot' | 'next-run' | 'restart-required';

/** 键级归属治理四元组 */
export interface GovMeta {
  scope: GovScope;
  auth: GovAuth;
  overridable: GovOverridable;
  effective: GovEffective;
}

/** 打标载体：`.meta({ gov: … })` 允许逐字段部分标注（缺省继承祖先） */
export type GovMetaPatch = Partial<GovMeta>;

/**
 * 五类典型治理谱系（arch/config-governance.md §3 矩阵的代码常量）。
 *
 * - A 部署面 `deploy`：端口/拓扑/子系统/插件装载 —— 平台统一，宿主运维（文件/重启级）。
 * - B 供给面 `supply*`：provider 连接（宿主 config+vault，E 系列拍板 1）、模型档路由。
 * - C 治理面 `govern*`：平台定基线，租户只允许收紧方向（配额/权利/限额）。
 *   `hostDerived` 是 C 的宿主派生子类：租户面出现即拒（MAJ-5）。
 * - D 资产面 `asset`：agent 定义白名单键 —— 租户自有资产，owner 自治。
 * - E 调参面 `tune`：引擎行为调参 —— 平台默认，暂不下放（2027-01-01 拍板收口）。
 */
export const GOV = {
  /** A 部署面 */
  deploy: {
    scope: 'platform',
    auth: 'host-ops',
    overridable: 'none',
    effective: 'restart-required',
  },
  /** B 供给面 · 连接/接入（provider、embedding/rerank/decision 服务端点） */
  supply: {
    scope: 'platform',
    auth: 'host-ops',
    overridable: 'none',
    effective: 'restart-required',
  },
  /** B 供给面 · 目录/路由（models.level 档位路由；E 系列 L2 目录的 config 侧）。
   * effective 考证：setModelLevels + invalidateAllAgentBuilds（section-registry
   * models 定制路径 apply=next-run）——在跑 run 用旧档跑完，新 run 生效。 */
  supplyRouting: {
    scope: 'platform',
    auth: 'platform-admin',
    overridable: 'none',
    effective: 'next-run',
  },
  /** C 治理面 · 基线（租户可收紧；机制已有先例：quota_policies scope=tenant|user） */
  govern: {
    scope: 'platform',
    auth: 'platform-admin',
    overridable: 'tighten',
    effective: 'restart-required',
  },
  /** C 治理面 · 宿主派生（租户输入面出现即拒；MAJ-5 教训的正向标签） */
  hostDerived: {
    scope: 'platform',
    auth: 'host-ops',
    overridable: 'none',
    effective: 'next-run',
  },
  /** D 资产面 · agent 定义白名单键（owner 自治；租户内引用） */
  asset: {
    scope: 'tenant',
    auth: 'owner',
    overridable: 'full',
    effective: 'next-run',
  },
  /** E 调参面 · 平台默认暂不下放（引擎行为一致性 > 租户差异化） */
  tune: {
    scope: 'platform',
    auth: 'platform-admin',
    overridable: 'none',
    effective: 'restart-required',
  },
} as const satisfies Record<string, GovMeta>;

/** 解析后的叶子归属（全键归属表的一行） */
export interface GovLeaf {
  /** 叶路径（数组元素归一化为 `[]`，record 值归一化为 `<name>`） */
  path: string;
  /** 继承合并后的完整四元组（字段缺失 = 未覆盖，测试报错） */
  gov: Partial<GovMeta>;
  /** 是否直接标注（false = 纯继承；全键表可标注来源） */
  declared: boolean;
}

/** auth 权序（owner 最低 → host-ops 最高）：段写权取段内最严叶、判权比较用 */
export const GOV_AUTH_RANK: Record<GovAuth, number> = {
  owner: 0,
  'tenant-admin': 1,
  'platform-admin': 2,
  'host-ops': 3,
};

/**
 * 取更严 auth（权序高者；缺标按 host-ops fail-closed）。
 *
 * @param a - 候选之一（缺失按 host-ops）
 * @param b - 候选之二（缺失按 host-ops）
 * @returns 更严的 auth
 */
export function strictestGovAuth(a: GovAuth | undefined, b: GovAuth | undefined): GovAuth {
  const ra = GOV_AUTH_RANK[a ?? 'host-ops'];
  const rb = GOV_AUTH_RANK[b ?? 'host-ops'];
  return ra >= rb ? (a ?? 'host-ops') : (b ?? 'host-ops');
}

interface JsonSchemaNode {
  $ref?: string;
  type?: string | string[];
  properties?: Record<string, JsonSchemaNode>;
  items?: JsonSchemaNode;
  oneOf?: JsonSchemaNode[];
  anyOf?: JsonSchemaNode[];
  enum?: unknown[];
  const?: unknown;
  additionalProperties?: boolean | JsonSchemaNode;
  gov?: GovMetaPatch;
  [key: string]: unknown;
}

/**
 * 递归展开 JSON Schema 叶子并解析 gov 归属（继承合并）。
 *
 * 解析语义：节点自身 `gov` 逐字段覆盖继承值（只写差异字段即可）；
 * 叶子判定与数组/record 归一化同 `arch/audit-declared-side.mjs`。
 *
 * @param jsonSchema - `z.toJSONSchema` 的输出（组合 schema）
 * @returns 全部叶子的归属（路径排序）
 */
export function resolveGovLeaves(jsonSchema: unknown): GovLeaf[] {
  const root = jsonSchema as JsonSchemaNode;
  const leaves: GovLeaf[] = [];

  const resolve = (node: JsonSchemaNode | undefined): JsonSchemaNode | undefined => {
    if (node && typeof node.$ref === 'string') {
      let cur: JsonSchemaNode | undefined = root;
      for (const seg of node.$ref.replace(/^#\//, '').split('/')) {
        cur = cur?.[seg] as JsonSchemaNode | undefined;
      }
      // $ref 位置自身的 gov 标注优先于目标节点（使用点标注）
      return cur ? { ...cur, gov: { ...cur.gov, ...node.gov } } : node;
    }
    return node;
  };

  const walk = (
    rawNode: JsonSchemaNode | undefined,
    path: string,
    inherited: Partial<GovMeta>,
  ): void => {
    const node = resolve(rawNode);
    if (!node || typeof node !== 'object') return;

    const own = node.gov ?? {};
    const merged: Partial<GovMeta> = { ...inherited, ...own };
    const declared = Object.keys(own).length > 0;

    if (node.oneOf || node.anyOf) {
      const variants = (node.oneOf ?? node.anyOf) as JsonSchemaNode[];
      const objVariants = variants
        .map(resolve)
        .filter((v): v is JsonSchemaNode => !!v && !!(v.type === 'object' || v.properties));
      if (objVariants.length === 0) {
        leaves.push({ path: `${path}<union>`, gov: merged, declared });
        return;
      }
      for (const v of objVariants) {
        const cond = v.const ?? v.enum ?? v.default;
        walk(v, cond !== undefined && path ? `${path}<${JSON.stringify(cond)}>` : path, merged);
      }
      return;
    }

    if (node.type === 'array' || (node.items && !node.properties)) {
      const item = resolve(node.items);
      if (item && (item.properties || item.oneOf || item.anyOf)) {
        walk(item, `${path}[]`, merged);
      } else {
        leaves.push({ path: `${path}[]`, gov: merged, declared });
      }
      return;
    }

    if (node.properties) {
      for (const [key, sub] of Object.entries(node.properties)) {
        walk(sub, path ? `${path}.${key}` : key, merged);
      }
      return;
    }

    // record 型（additionalProperties 是值 schema）
    if (
      node.additionalProperties !== undefined &&
      node.additionalProperties !== true &&
      node.additionalProperties !== false
    ) {
      const val = resolve(node.additionalProperties as JsonSchemaNode);
      if (val && typeof val === 'object' && Object.keys(val).length > 0) {
        walk(val, `${path || '<root>'}.<name>`, merged);
      } else {
        leaves.push({ path: `${path || '<root>'}.<name>`, gov: merged, declared });
      }
      return;
    }

    leaves.push({ path: path || '<root>', gov: merged, declared });
  };

  walk(root, '', {});
  return leaves.sort((a, b) => a.path.localeCompare(b.path));
}

/**
 * 解析单条配置路径的 gov 归属（继承合并）。
 *
 * 路径语法与叶子表一致：`.` 分段；`[]` 段 = 数组元素；`<name>` 段 = record 值。
 * 供白名单交叉校验定位「definition 键 → agents[].<key>」节点用（union 节点
 * 可能不是叶子，`resolveGovLeaves` 覆盖不到，须按节点解析）。
 *
 * @param jsonSchema - `z.toJSONSchema` 的输出（组合 schema）
 * @param path - 配置路径（如 `agents[].model`）
 * @returns 继承合并后的归属；路径不存在返回 null
 */
export function resolveGovAtPath(
  jsonSchema: unknown,
  path: string,
): Partial<GovMeta> | null {
  const root = jsonSchema as JsonSchemaNode;
  let node: JsonSchemaNode | undefined = root;
  let merged: Partial<GovMeta> = { ...(root.gov ?? {}) };

  const resolveRef = (n: JsonSchemaNode | undefined): JsonSchemaNode | undefined => {
    if (n && typeof n.$ref === 'string') {
      let cur: JsonSchemaNode | undefined = root;
      for (const seg of n.$ref.replace(/^#\//, '').split('/')) {
        cur = cur?.[seg] as JsonSchemaNode | undefined;
      }
      return cur ? { ...cur, gov: { ...cur.gov, ...n.gov } } : n;
    }
    return n;
  };

  for (const rawSeg of path.split('.').filter((s) => s.length > 0)) {
    if (!node) return null;
    if (rawSeg === '<name>') {
      if (node.additionalProperties === undefined || node.additionalProperties === true || node.additionalProperties === false) return null;
      node = resolveRef(node.additionalProperties as JsonSchemaNode);
    } else if (rawSeg === '[]') {
      node = resolveRef(node.items);
    } else if (rawSeg.endsWith('[]')) {
      // `name[]` 合写段：先降属性再降数组元素
      const name = rawSeg.slice(0, -2);
      node = resolveRef(node.properties?.[name]);
      if (!node) return null;
      merged = { ...merged, ...(node.gov ?? {}) };
      node = resolveRef(node.items);
    } else {
      node = resolveRef(node.properties?.[rawSeg]);
    }
    if (!node) return null;
    merged = { ...merged, ...(node.gov ?? {}) };
  }
  return merged;
}

/**
 * 断言全部叶子的 gov 四元组完整（字段缺失即未覆盖）。
 *
 * @param leaves - `resolveGovLeaves` 输出
 * @returns 缺字段的叶子描述（空数组 = 全覆盖）
 */
export function findIncompleteGov(leaves: GovLeaf[]): string[] {
  const required: (keyof GovMeta)[] = ['scope', 'auth', 'overridable', 'effective'];
  const bad: string[] = [];
  for (const leaf of leaves) {
    const missing = required.filter((k) => leaf.gov[k] === undefined);
    if (missing.length > 0) {
      bad.push(`${leaf.path}: missing ${missing.join(', ')}`);
    }
  }
  return bad;
}
