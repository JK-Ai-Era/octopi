/**
 * R5 cognition 种子质量（OP-RECALL-3 第四批）
 *
 * 钉三件事：
 * 1. description needle 分级——「op」类 2 字 latin 不再吸起含 "octopi" 的描述大块（吸引子坏例）；
 * 2. 黏连拆分——latin+CJK 黏连 token 补单脚本子种子，真问题不再零召回（漏报正例）；
 * 3. name/alias 语义不变（短 latin 在命名面仍有辨识度）。
 */

import { describe, it, expect } from 'vitest';
import {
  InMemoryConceptGraph,
  createSeedMatcher,
  deriveQuerySeeds,
} from '@octopi-agent/engine/harness/memory/index.js';

describe('description needle 分级（R5：latin ≥3，CJK ≥2）', () => {
  const cands = [
    { name: '范式甲', description: 'octopi 的注入范式' },
    { name: '范式乙', description: 'octopi 的种子范式' },
  ];

  it('吸引子坏例：2 字 latin 种子不再命中 octopi 描述', () => {
    const m = createSeedMatcher(['op']);
    expect(cands.map((c) => m(c.name, c.description, undefined))).toEqual([false, false]);
  });

  it('阈值位移后的既有行为：3 字 latin 仍做子串包含（非词边界，残留见 spec §6）', () => {
    const m = createSeedMatcher(['oct']);
    expect(cands.map((c) => m(c.name, c.description, undefined))).toEqual([true, true]);
  });

  it('CJK 2 字种子照常命中描述（中文双字即成词）', () => {
    const m = createSeedMatcher(['注入']);
    expect(m('范式甲', 'octopi 的注入范式', undefined)).toBe(true);
    expect(m('范式甲', 'octopi 的种子范式', undefined)).toBe(false);
  });

  it('name/alias 语义不变：短 latin 在命名面仍可包含命中', () => {
    const m = createSeedMatcher(['op']);
    expect(m('operator 范式', '随便', undefined)).toBe(true);
    expect(m('范式甲', '随便', ['operator 别名'])).toBe(true);
  });
});

describe('黏连拆分（R5：latin+CJK 黏连 token 补单脚本子种子）', () => {
  it('cognition层和 → 补 cognition 子种子（不挤占主种子）', () => {
    const seeds = deriveQuerySeeds('cognition层和 wisdom层 的召回逻辑');
    expect(seeds).toContain('cognition层和');
    expect(seeds).toContain('cognition');
    expect(seeds).toContain('wisdom');
    // 主种子在前、子种子缀后
    expect(seeds.indexOf('cognition层和')).toBeLessThan(seeds.indexOf('cognition'));
  });

  it('纯 CJK / 纯 latin 不拆（单脚本 token 语义不变）', () => {
    const pure = deriveQuerySeeds('召回逻辑是啥');
    expect(pure).not.toContain('召回');
    const latin = deriveQuerySeeds('recall quality');
    expect(latin).toEqual(['recall', 'quality']);
  });

  it('latin run <3 不成子种子（与 needle 分级 latin 侧同门槛）', () => {
    const seeds = deriveQuerySeeds('xy层的逻辑');
    expect(seeds).not.toContain('xy');
    expect(seeds).toContain('xy层的逻辑');
  });

  it('只拆 latin：CJK 片段不进种子表（分词内核不产、拆分面也不产；minTokenLength=1 不漏单字）', () => {
    // 「层和/的遥测」类跨词片段不进种子表——拆分面只补 latin 单跑，CJK 片段零新增
    const s1 = deriveQuerySeeds('cognition层和 wisdom层');
    expect(s1).toContain('cognition');
    expect(s1).toContain('wisdom');
    expect(s1.filter((s) => /^[\u3400-\u4dbf\u4e00-\u9fff]+$/.test(s))).toEqual([]);
    // minTokenLength=1 不漏单字 CJK
    const s2 = deriveQuerySeeds('ab层', { minTokenLength: 1 });
    expect(s2).not.toContain('层');
  });

  it('子种子上限与去重：不挤占主种子、独立封顶', () => {
    const seeds = deriveQuerySeeds('cognition层和 wisdom层 memory池', { maxSeeds: 1 });
    // 主种子截断 + 整句兜底照旧；extras 独立封顶 maxSeeds 且不与主种子重复
    expect(seeds[0]).toBe('cognition层和');
    expect(seeds[1]).toContain('cognition层和');
    const extras = seeds.slice(2);
    expect(extras.length).toBeLessThanOrEqual(1);
    for (const e of extras) expect(['cognition', 'wisdom', 'memory']).toContain(e);
  });
});

describe('种子质量 e2e（真实查询回归）', () => {
  it('吸引子坏例：「op 是什么」不拉起含 octopi 描述的概念块', async () => {
    const graph = new InMemoryConceptGraph();
    for (const [name, desc] of [
      ['范式甲', 'octopi 的注入范式'],
      ['范式乙', 'octopi 的种子范式'],
      ['范式丙', 'octopi 的装配范式'],
    ] as const) {
      const r = await graph.admitConcept({ name, kind: 'construct', description: desc, supportCount: 2 });
      await graph.promote([r.id!], 'active');
    }
    const g = await graph.spreadingActivate(deriveQuerySeeds('op 是什么'));
    expect(g.nodes).toEqual([]);
  });

  it('漏报正例：黏连查询能召回描述含 cognition 的概念', async () => {
    const graph = new InMemoryConceptGraph();
    const r = await graph.admitConcept({
      name: '召回图谱',
      kind: 'construct',
      description: 'cognition 子图召回的组织方式',
      supportCount: 2,
    });
    await graph.promote([r.id!], 'active');
    const g = await graph.spreadingActivate(deriveQuerySeeds('cognition层和 的图谱'));
    expect(g.nodes.map((n) => n.name)).toContain('召回图谱');
  });

  it('漏报正例：直呼概念名照常召回（反向匹配不变）', async () => {
    const graph = new InMemoryConceptGraph();
    const r = await graph.admitConcept({ name: '上下文切片锚定', kind: 'method', supportCount: 2 });
    await graph.promote([r.id!], 'active');
    const g = await graph.spreadingActivate(deriveQuerySeeds('上下文切片锚定 怎么用'));
    expect(g.nodes.map((n) => n.name)).toContain('上下文切片锚定');
  });
});
