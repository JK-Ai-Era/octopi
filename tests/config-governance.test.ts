/**
 * 配置治理面校验（arch/config-governance.md §6）——三条防线：
 *
 * 1. **全叶覆盖**：OctopiConfigSchema 每个叶子的 gov 四元组（scope/auth/overridable/effective）
 *    必须完整——新增配置键忘了归类 = 测试红。
 * 2. **白名单交叉（MAJ-5 机器化）**：registry definition 白名单
 *    （src/registry-bridge.ts ALLOWED_DEFINITION_KEYS，唯一真相源）里每个 config 映射键
 *    必须标为租户资产（gov.scope='tenant'）——把治理键加进白名单、或把白名单键改判宿主派生
 *    = 测试红。
 * 3. **归属表同步**：repo 根 gov-ownership-table.md（生成物，随库入库）的全键归属表与
 *    schema gov 标注一致。重生成：GOV_TABLE_WRITE=1 npx vitest run tests/config-governance.test.ts。
 *    对账基线必须入库——基线放 gitignored 的 arch/ 时 CI 不可见（2027-01-02 CI 教训）。
 *
 * @module
 */
import { readFileSync, writeFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { z } from 'zod';
import { describe, expect, it } from 'vitest';

import { OctopiConfigSchema } from '../src/config-schema/index.js';
import {
  findIncompleteGov,
  GOV_AUTH_RANK,
  resolveGovAtPath,
  resolveGovLeaves,
  type GovAuth,
} from '../packages/engine/src/config-schema/gov.js';
import { CONFIG_SECTIONS } from '../packages/engine/src/config-admin/section-registry.js';
import { isSecurityBoundaryKey } from '../packages/engine/src/harness/agent/config-integrity.js';
import { ALLOWED_DEFINITION_KEYS } from '../src/registry-bridge.js';

const jsonSchema = z.toJSONSchema(OctopiConfigSchema, {
  io: 'input',
  unrepresentable: 'any',
});
const leaves = resolveGovLeaves(jsonSchema);

const TABLE_PATH = fileURLToPath(new URL('../gov-ownership-table.md', import.meta.url));
const TABLE_BEGIN = '<!-- gov-table:begin -->';
const TABLE_END = '<!-- gov-table:end -->';

function renderTable(): string {
  const rows = leaves.map(
    (l) => `| ${l.path} | ${l.gov.scope} | ${l.gov.auth} | ${l.gov.overridable} | ${l.gov.effective} |`,
  );
  return [
    TABLE_BEGIN,
    '| 键路径 | scope | auth | overridable | effective |',
    '| --- | --- | --- | --- | --- |',
    ...rows,
    TABLE_END,
  ].join('\n');
}

function extractTable(doc: string): string {
  const begin = doc.indexOf(TABLE_BEGIN);
  const end = doc.indexOf(TABLE_END);
  if (begin < 0 || end < begin) {
    throw new Error(`gov-ownership-table.md: missing ${TABLE_BEGIN} / ${TABLE_END} markers`);
  }
  return doc.slice(begin, end + TABLE_END.length);
}

describe('config governance（gov-ownership-table.md）', () => {
  it('全叶覆盖：每个叶子的 gov 四元组完整（新增键必须归类）', () => {
    const incomplete = findIncompleteGov(leaves);
    expect(incomplete, `未归类的叶子（在 engine.ts 段级标注或定义处补 gov）：\n${incomplete.join('\n')}`).toEqual([]);
  });

  it('白名单交叉（MAJ-5 机器化）：definition 白名单键 ⊆ 租户资产键', () => {
    // 白名单已无「定义面专用键」（2027-01-01 name/description 死键移除）：每个键都必须
    // 在 AgentConfigSchema 有对应属性且标 tenant——死键/治理键混入白名单 = 测试红。
    for (const key of ALLOWED_DEFINITION_KEYS) {
      const gov = resolveGovAtPath(jsonSchema, `agents[].${key}`);
      expect(gov, `白名单键 "${key}" 在 AgentConfigSchema 无对应属性（白名单与 schema 脱节）`).not.toBeNull();
      expect(
        gov!.scope,
        `白名单键 "${key}" 的 gov.scope 必须是 tenant（租户可写）——治理键进白名单 = 自提权面（评审 MAJ-5）`,
      ).toBe('tenant');
    }
  });

  it('段权派生与组合 schema 一致（engine 段注册表 × suite gov 标注对账）', () => {
    // suite 侧组合 schema（带段级标注）按段聚合最严叶 → 与 engine 侧派生（段 schema 最严叶）
    // 必须一致；无段 schema 的段（language/web/gateway/channels）由 NO_SCHEMA 显式表承担，
    // 同样对账。段权是路由判权与 WebUI 角色渲染的单源，漂移 = 授权面错位。
    const sectionLeafAuth = new Map<string, GovAuth>();
    for (const leaf of leaves) {
      const top = (leaf.path.split(/[.[]/)[0] ?? '') as string;
      if (!top) continue;
      const auth = (leaf.gov.auth ?? 'host-ops') as GovAuth;
      const cur = sectionLeafAuth.get(top);
      if (cur === undefined || GOV_AUTH_RANK[auth] > GOV_AUTH_RANK[cur]) {
        sectionLeafAuth.set(top, auth);
      }
    }
    for (const spec of CONFIG_SECTIONS) {
      const expected = sectionLeafAuth.get(spec.section) ?? 'host-ops';
      expect(spec.auth, `段 ${spec.section} 权派生漂移（engine 段注册表 × suite 标注）`).toBe(expected);
    }
  });

  it('安全边界段不进热应用（§4.3.1 判据锁：deploy/hostDerived 域无 hot 段）', () => {
    // 修复批③：安全边界域（死键域）的段——可写则必须 restart-required/next-run，
    // 绝不许 apply:'hot'（安全字段 = 重启生效 + 宿主署名）；readonly 段天然无写路径
    for (const spec of CONFIG_SECTIONS) {
      if (!isSecurityBoundaryKey(spec.section)) continue;
      if (!spec.writable) continue;
      expect(
        spec.apply,
        `段 ${spec.section} 属安全边界域却 apply='${spec.apply}'——安全字段不进热应用（§4.3.1）`,
      ).not.toBe('hot');
    }
  });

  it('全键归属表与 schema gov 标注同步（gov-ownership-table.md）', () => {
    const doc = readFileSync(TABLE_PATH, 'utf8');
    const rendered = renderTable();
    if (process.env.GOV_TABLE_WRITE === '1' && extractTable(doc) !== rendered) {
      writeFileSync(TABLE_PATH, doc.replace(extractTable(doc), rendered), 'utf8');
    }
    expect(
      extractTable(readFileSync(TABLE_PATH, 'utf8')),
      '归属表与 schema 脱节——GOV_TABLE_WRITE=1 npx vitest run tests/config-governance.test.ts 重生成',
    ).toBe(rendered);
  });
});
