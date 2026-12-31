/**
 * 配置治理面校验（arch/config-governance.md §6）——三条防线：
 *
 * 1. **全叶覆盖**：OctopiConfigSchema 每个叶子的 gov 四元组（scope/auth/overridable/effective）
 *    必须完整——新增配置键忘了归类 = 测试红。
 * 2. **白名单交叉（MAJ-5 机器化）**：registry definition 白名单
 *    （src/registry-bridge.ts ALLOWED_DEFINITION_KEYS，唯一真相源）里每个 config 映射键
 *    必须标为租户资产（gov.scope='tenant'）——把治理键加进白名单、或把白名单键改判宿主派生
 *    = 测试红。
 * 3. **文档表同步**：arch/config-governance.md 的全键归属表与 schema gov 标注一致。
 *    表是生成物：`GOV_TABLE_WRITE=1 npx vitest run tests/config-governance.test.ts` 重生成。
 *
 * @module
 */
import { readFileSync, writeFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { z } from 'zod';
import { describe, expect, it } from 'vitest';

import { OctopiConfigSchema } from '../src/config-schema/index.js';
import {
  DEFINITION_FACE_KEYS,
  findIncompleteGov,
  resolveGovAtPath,
  resolveGovLeaves,
} from '../packages/engine/src/config-schema/gov.js';
import { ALLOWED_DEFINITION_KEYS } from '../src/registry-bridge.js';

const jsonSchema = z.toJSONSchema(OctopiConfigSchema, {
  io: 'input',
  unrepresentable: 'any',
});
const leaves = resolveGovLeaves(jsonSchema);

const DOC_PATH = fileURLToPath(new URL('../arch/config-governance.md', import.meta.url));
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
    throw new Error(`arch/config-governance.md: missing ${TABLE_BEGIN} / ${TABLE_END} markers`);
  }
  return doc.slice(begin, end + TABLE_END.length);
}

describe('config governance（arch/config-governance.md）', () => {
  it('全叶覆盖：每个叶子的 gov 四元组完整（新增键必须归类）', () => {
    const incomplete = findIncompleteGov(leaves);
    expect(incomplete, `未归类的叶子（在 engine.ts 段级标注或定义处补 gov）：\n${incomplete.join('\n')}`).toEqual([]);
  });

  it('白名单交叉（MAJ-5 机器化）：definition 白名单键 ⊆ 租户资产键', () => {
    for (const key of ALLOWED_DEFINITION_KEYS) {
      if (DEFINITION_FACE_KEYS.includes(key)) {
        // 定义面专用键（normalizeConfigRaw 会剥除，不在 config 键面）
        expect(
          resolveGovAtPath(jsonSchema, `agents[].${key}`),
          `${key} 是定义面专用键，不应出现在 AgentConfigSchema`,
        ).toBeNull();
        continue;
      }
      const gov = resolveGovAtPath(jsonSchema, `agents[].${key}`);
      expect(gov, `白名单键 "${key}" 在 AgentConfigSchema 无对应属性（白名单与 schema 脱节）`).not.toBeNull();
      expect(
        gov!.scope,
        `白名单键 "${key}" 的 gov.scope 必须是 tenant（租户可写）——治理键进白名单 = 自提权面（评审 MAJ-5）`,
      ).toBe('tenant');
    }
    for (const key of DEFINITION_FACE_KEYS) {
      expect(
        ALLOWED_DEFINITION_KEYS.has(key),
        `DEFINITION_FACE_KEYS 的 "${key}" 不在白名单内（两处清单脱节）`,
      ).toBe(true);
    }
  });

  it('全键归属表与 schema gov 标注同步（arch/config-governance.md）', () => {
    const doc = readFileSync(DOC_PATH, 'utf8');
    const rendered = renderTable();
    if (process.env.GOV_TABLE_WRITE === '1' && extractTable(doc) !== rendered) {
      writeFileSync(DOC_PATH, doc.replace(extractTable(doc), rendered), 'utf8');
    }
    expect(
      extractTable(readFileSync(DOC_PATH, 'utf8')),
      '归属表与 schema 脱节——GOV_TABLE_WRITE=1 npx vitest run tests/config-governance.test.ts 重生成',
    ).toBe(rendered);
  });
});
