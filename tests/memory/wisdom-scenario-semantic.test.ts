/**
 * OP-5 场景匹配语义化：字面旁路 + 语义主判（embedding），LLM 不进每轮路径
 */
import { describe, expect, it } from 'vitest';
import { InMemoryWisdomStore } from '../../packages/engine/src/harness/memory/wisdom.js';
import {
  collectSemanticScores,
  createEmbeddingScenarioMatcher,
  pickForInjection,
  scenarioMatchDetail,
  SEMANTIC_MATCH_THRESHOLD,
  SEMANTIC_FULL_HIT_THRESHOLD,
} from '../../packages/engine/src/harness/memory/wisdom-formation.js';
import { selectAttributionCandidates } from '../../packages/engine/src/harness/memory/wisdom-attribution.js';
import type {
  AdmitWisdomInput,
  WisdomAttributionWindow,
  WisdomEntry,
} from '../../packages/engine/src/harness/memory/types.js';
import type { EmbeddingProvider } from '../../packages/engine/src/harness/memory/sqlite/embedding.js';

/** 可预测向量 fake：按语义家族给正交/夹角向量（同族相似度 1，跨族 0，模糊族≈0.5） */
function fakeProvider(): EmbeddingProvider & { calls: string[] } {
  const calls: string[] = [];
  const embed = async (text: string): Promise<number[]> => {
    calls.push(text);
    if (/并发|竞态|锁|race|lock/i.test(text)) return [1, 0, 0];
    if (/烘焙|蛋糕|bak/i.test(text)) return [0, 1, 0];
    if (/模糊族/.test(text)) return [0.5, 0.866, 0]; // 与并发族 cos≈0.5
    return [0, 0, 1];
  };
  return {
    name: 'fake-topic',
    dimensions: 3,
    calls,
    embed,
    async embedBatch(batch: string[]) {
      return Promise.all(batch.map((t) => embed(t)));
    },
  } as unknown as EmbeddingProvider & { calls: string[] };
}

interface SeedInput {
  statement: string;
  problemTypes: string[];
  signals?: string[];
  antiScenarios?: string[];
  initialStatus?: string;
}

async function admit(store: InMemoryWisdomStore, partial: SeedInput): Promise<WisdomEntry> {
  const r = await store.admit({
    statement: partial.statement,
    scenario: {
      problemTypes: partial.problemTypes,
      signals: partial.signals ?? [],
      antiScenarios: partial.antiScenarios ?? [],
    },
    effect: { posture: 'p' },
    derivedFrom: { memoryIds: ['m1', 'm2'] },
    kind: 'generalize',
    origin: 'factory',
    initialStatus: partial.initialStatus,
  } as unknown as AdmitWisdomInput);
  if (r.action === 'rejected') throw new Error(`admit rejected: ${r.reason}`);
  const entry = await store.get(r.id!);
  if (!entry) throw new Error('entry missing');
  return entry;
}

describe('OP-5 场景匹配语义化', () => {
  it('同义改写语义命中：字面 0 分但语义同族 → 命中（旧字面实现漏）', async () => {
    const store = new InMemoryWisdomStore();
    const entry = await admit(store, {
      statement: '并发写先串行',
      problemTypes: ['并发竞态'],
    });
    // 查询不含任何场景词字面（英文改写），旧实现 score=0
    const before = scenarioMatchDetail(entry, 'race condition in locks');
    expect(before.score).toBe(0);
    expect(before.via).toBe('none');
    const after = scenarioMatchDetail(entry, 'race condition in locks', 1);
    expect(after.score).toBe(1);
    expect(after.via).toBe('semantic');
    expect(after.excluded).toBe(false);
  });

  it('语义 trial 入场券：≥FULL 阈值 fullHit；中间档只给分不给券', () => {
    const entry = {
      id: 'w',
      scenario: { problemTypes: ['并发竞态'] },
    } as unknown as WisdomEntry;
    expect(SEMANTIC_FULL_HIT_THRESHOLD).toBeGreaterThan(SEMANTIC_MATCH_THRESHOLD);
    const strong = scenarioMatchDetail(entry, 'x', SEMANTIC_FULL_HIT_THRESHOLD);
    expect(strong.fullHit).toBe(true);
    const mid = scenarioMatchDetail(entry, 'x', SEMANTIC_MATCH_THRESHOLD);
    expect(mid.score).toBeGreaterThanOrEqual(SEMANTIC_MATCH_THRESHOLD);
    expect(mid.fullHit).toBe(false);
  });

  it('字面 fullHit 旁路不受语义影响；低于阈值的语义分不抬分（评审 F4）', () => {
    const entry = {
      id: 'w',
      scenario: { problemTypes: ['并发竞态处理'] },
    } as unknown as WisdomEntry;
    const m = scenarioMatchDetail(entry, '修复并发竞态处理的 bug', 0);
    expect(m.fullHit).toBe(true);
    expect(m.via).toBe('literal');
    // 0.39 < matchThreshold：不得混进 score（旁路与主判同一阈值口径）
    const low = scenarioMatchDetail(entry, '修复并发竞态处理的 bug', SEMANTIC_MATCH_THRESHOLD - 0.01);
    expect(low.score).toBe(m.score);
  });

  it('anti 排除不被语义翻案（语义相似 ≠ 适用）', () => {
    const entry = {
      id: 'w',
      scenario: { problemTypes: ['烘焙'], antiScenarios: ['医疗'] },
    } as unknown as WisdomEntry;
    const m = scenarioMatchDetail(entry, '烘焙 医疗 记录', 1);
    expect(m.excluded).toBe(true);
    expect(m.score).toBe(0);
  });

  it('低于阈值的语义不进（字面 0 + 弱语义 = 不命中）', () => {
    const entry = {
      id: 'w',
      scenario: { problemTypes: ['并发竞态'] },
    } as unknown as WisdomEntry;
    const m = scenarioMatchDetail(entry, 'x', SEMANTIC_MATCH_THRESHOLD - 0.01);
    expect(m.score).toBe(0);
    expect(m.fullHit).toBe(false);
    expect(m.via).toBe('none');
  });

  it('matcher：批量相似度同族 1 / 跨族 0；条目向量缓存、查询单槽缓存', async () => {
    const provider = fakeProvider();
    const matcher = createEmbeddingScenarioMatcher(provider);
    const e1 = {
      id: 'w1',
      scenario: { problemTypes: ['并发竞态'] },
    } as unknown as WisdomEntry;
    const text = 'race condition in locks';
    const first = await matcher.similarities([e1], text);
    expect(first.get('w1')).toBe(1);
    const second = await matcher.similarities([e1], text);
    expect(second.get('w1')).toBe(1);
    // 条目 embedBatch 一次 + query 一次 = 2 次（缓存生效）
    expect(provider.calls).toHaveLength(2);
    const other = {
      id: 'w2',
      scenario: { problemTypes: ['烘焙'] },
    } as unknown as WisdomEntry;
    const mixed = await matcher.similarities([e1, other], text);
    expect(mixed.get('w1')).toBe(1);
    expect(mixed.get('w2')).toBe(0);
  });

  it('matcher 缓存失效：scenario 变化即重嵌；updatedAt 不触发（评审 F3）', async () => {
    const provider = fakeProvider();
    const matcher = createEmbeddingScenarioMatcher(provider);
    const base = {
      id: 'w1',
      updatedAt: 1,
      scenario: { problemTypes: ['并发竞态'] },
    } as unknown as WisdomEntry;
    await matcher.similarities([base], 'race condition in locks');
    const callsAfterFirst = provider.calls.length;
    // updatedAt 变（判决/衰减都会刷）：不重嵌（签名不含它，键不含它——评审 F3）
    await matcher.similarities(
      [{ ...base, updatedAt: 999 }] as unknown as Array<Pick<WisdomEntry, 'id' | 'scenario'>>,
      'race condition in locks',
    );
    expect(provider.calls).toHaveLength(callsAfterFirst);
    // scenario 变：重嵌
    await matcher.similarities(
      [{ ...base, scenario: { problemTypes: ['烘焙'] } }] as unknown as WisdomEntry[],
      'race condition in locks',
    );
    expect(provider.calls.length).toBeGreaterThan(callsAfterFirst);
  });

  it('matcher 嵌入失败降级空表 + 计数；空向量不入缓存（评审 F2/F9）', async () => {
    const provider = fakeProvider();
    provider.embedBatch = async () => {
      throw new Error('embedding down');
    };
    const matcher = createEmbeddingScenarioMatcher(provider);
    const entry = {
      id: 'w',
      scenario: { problemTypes: ['并发竞态'] },
    } as unknown as WisdomEntry;
    expect((await matcher.similarities([entry], 'x')).size).toBe(0);
    expect(matcher.failureCount).toBe(1);

    // 空查询向量不缓存：恢复后同文本能重试成功
    provider.embedBatch = async (batch: string[]) => Promise.all(batch.map(() => [1, 0, 0]));
    let firstQueryEmpty = true;
    provider.embed = async (text: string) => {
      if (firstQueryEmpty) {
        firstQueryEmpty = false;
        return [];
      }
      return [1, 0, 0];
    };
    const m2 = createEmbeddingScenarioMatcher(provider);
    expect((await m2.similarities([entry], 'q')).size).toBe(0); // 查询空向量 → 空表
    expect((await m2.similarities([entry], 'q')).get('w')).toBe(1); // 重试成功，不被坏缓存封死
  });

  it('pickForInjection：语义命中进桶并带 semanticHit（记录制）；trial 语义入场券生效', async () => {
    const store = new InMemoryWisdomStore();
    const normal = await admit(store, { statement: '并发写先串行', problemTypes: ['并发竞态'] });
    const trial = await admit(store, {
      statement: '并发先建序',
      problemTypes: ['并发竞态'],
      initialStatus: 'trial',
    });
    const provider = fakeProvider();
    const matcher = createEmbeddingScenarioMatcher(provider);
    const text = 'race condition in locks';
    const semanticScores = await collectSemanticScores(matcher, [normal, trial], text);
    const picks = pickForInjection([normal, trial], text, { semanticScores });
    const byId = new Map(picks.map((p) => [p.entry.id, p]));
    // factory 起源 = core 常驻；语义命中标记照样带（归因按命中记）
    expect(byId.get(normal.id)!.bucket).toBe('core');
    expect(byId.get(normal.id)!.semanticHit).toBe(true);
    // trial 永不 core；语义 ≥ FULL 阈值（同族 = 1）→ 语义入场券进 scenario 桶
    expect(byId.get(trial.id)!.bucket).toBe('scenario');
    expect(byId.get(trial.id)!.semanticHit).toBe(true);
    // 纯字面对照：不传语义分 = trial 无入场券（旧口径）
    const literalOnly = pickForInjection([normal, trial], text);
    expect(literalOnly.filter((p) => p.bucket === 'scenario')).toHaveLength(0);
  });

  it('无 provider 的 store：selectForInjection 退回纯字面（现状兜底）', async () => {
    const store = new InMemoryWisdomStore();
    await admit(store, { statement: '并发写先串行', problemTypes: ['并发竞态'] });
    const picks = await store.selectForInjection({ text: 'race condition in locks' });
    // factory 条目照常 core 常驻；但无语义分 → 无 scenario 桶命中
    expect(picks.filter((p) => p.bucket === 'scenario')).toHaveLength(0);
    expect(picks.map((p) => p.bucket)).toEqual(['core']);
  });

  it('store 接线：带 provider 的 store 端到端语义命中（评审 F10 假绿防线）', async () => {
    const provider = fakeProvider();
    const store = new InMemoryWisdomStore({ embeddingProvider: provider });
    await admit(store, {
      statement: '并发写先串行',
      problemTypes: ['并发竞态'],
      initialStatus: 'trial',
    });
    const picks = await store.selectForInjection({ text: 'race condition in locks' });
    expect(picks.map((p) => p.bucket)).toEqual(['scenario']); // 语义入场券端到端生效
    expect(picks[0]!.semanticHit).toBe(true);
  });

  it('归因记录制：semanticHitIds 的窗口进 scenario 必判（不落 sampled，评审 F1）', async () => {
    const store = new InMemoryWisdomStore();
    const trial = await admit(store, {
      statement: '并发先建序',
      problemTypes: ['并发竞态'],
      initialStatus: 'trial',
    });
    // 窗口 query 与场景零字面重合——纯重算会漏；语义命中靠落账
    const window = {
      id: 'waw1',
      sessionId: 's',
      query: 'race condition in locks',
      outcome: 'completed',
      injectedIds: [trial.id],
      semanticHitIds: [trial.id],
      citations: [],
      createdAt: 1,
    } as unknown as WisdomAttributionWindow;
    const cands = selectAttributionCandidates([window], [trial]);
    expect(cands.map((c) => ({ id: c.entry.id, route: c.route }))).toEqual([
      { id: trial.id, route: 'scenario' },
    ]);
    // 对照：不落账则按字面重算 → 落 sampled（全局抽样池，被挤掉即窗口空转关闭）
    // ——这正是评审 F1 的坑：语义命中若不落账，必判席位被降为抽样席位
    const noHit = selectAttributionCandidates([{ ...window, semanticHitIds: [] } as WisdomAttributionWindow], [trial]);
    expect(noHit.map((c) => c.route)).toEqual(['sampled']);
  });
});
