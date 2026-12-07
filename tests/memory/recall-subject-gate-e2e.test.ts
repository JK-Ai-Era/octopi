/**
 * 召回主题闸端到端（OP-RECALL-2 P2'）— 回退组材 + MemoryLayer 透传 + 四坏例夹具
 *
 * 四坏例 = 2026-12-07 生产实录原句（无主题话语确定性召同套垃圾）：断言「无垃圾
 * 注入」——平坦被丢后回退只允许注入任务语料，或不注入；正例/反误杀断言不受损。
 */

import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import { AgentDatabase, SqliteMemoryStore } from '@octopi-agent/engine/harness/memory/sqlite/index.js';
import type { EmbeddingProvider } from '@octopi-agent/engine/harness/memory/sqlite/embedding.js';
import { MemoryLayer } from '@octopi-agent/engine/harness/context/layers.js';
import {
  extractLayerFallbackQuery,
  type LayerAssembleContext,
} from '@octopi-agent/engine/harness/context/layer-types.js';
import type { MemoryStore } from '@octopi-agent/engine/harness/memory/types.js';

type Msg = Parameters<typeof extractLayerFallbackQuery>[0][number];

function msg(text: string, source?: string): Msg {
  return {
    role: 'user',
    content: text,
    ...(source ? { metadata: { source } } : {}),
  } as Msg;
}

// ── 轴向嵌入夹具（同 recall-fallback.test.ts：标签定轴，规则认生产原句）──

function createAxialEmbedding(
  rules: Array<{ pattern: RegExp; axis: number; mark: number }>,
  dimensions = 12,
): EmbeddingProvider {
  const embed = (text: string): number[] => {
    const vec = new Array(dimensions).fill(0);
    let axis = 5;
    let mark = 1;
    const tagged = /\[a(\d+)\]=(\d*\.?\d+)/.exec(text);
    if (tagged) {
      axis = Math.min(5, parseInt(tagged[1]!, 10));
      mark = Math.min(1, Math.max(0, parseFloat(tagged[2]!)));
    } else {
      const rule = rules.find((r) => r.pattern.test(text));
      if (rule) {
        axis = rule.axis;
        mark = rule.mark;
      }
    }
    vec[axis * 2] = mark;
    vec[axis * 2 + 1] = Math.sqrt(Math.max(0, 1 - mark * mark));
    return vec;
  };
  return {
    name: 'axial-e2e-mock',
    dimensions,
    embed: async (t) => embed(t),
    embedBatch: async (ts) => ts.map(embed),
  };
}

function baseEntry(content: string) {
  return {
    type: 'fact' as const,
    content,
    source: 's',
    confidence: 0.9,
    importance: 0.9,
    tags: [],
    status: 'active' as const,
    channel: 'model_inference' as const,
  };
}

/** §1 四坏例（生产实录原句） */
const BAD_CASES = [
  '你拟的回复内容，翻译成中文我看下',
  '现在跑的就是0.138.2 呀',
  '把修复的情况，拟一个回复',
  '你有没有发现，当前召回的memory内容…没关系',
];

// 规则顺序敏感：正例规则必须先于任务规则（「OP-RECALL-1 的验收标准」含 OP-RECALL）
const RULES = [
  { pattern: /验收标准|EPIPE|changelog|验证型宣称|^second$/, axis: 2, mark: 1 },
  { pattern: /OP-RECALL|召回治理/, axis: 1, mark: 1 },
  { pattern: /你拟的回复内容|现在跑的就是|把修复的情况|你有没有发现/, axis: 0, mark: 1 },
];

const GARBAGE_MARKERS = ['官网拍板', '压缩摘要预算', '门户规范', '遥测姿态', '发布纪律'];
const TASK_MARKER = '任务主题条目';
const GOOD_MARKER = '正例条目';

describe('extractLayerFallbackQuery 组材', () => {
  it('排除当前句、跳过纯应答、取 ≤2 条更早意图、追加 topicHints', () => {
    const messages = [
      msg('更早意图三 OP-RECALL-1'),
      msg('继续'),
      msg('更早意图二 EPIPE'),
      msg('更早意图一 changelog'),
      msg('你拟的回复内容，翻译成中文我看下'),
    ];
    const out = extractLayerFallbackQuery(messages, { topicHints: 'OP-RECALL-2 治理' });
    expect(out).toBe('更早意图一 changelog\n更早意图二 EPIPE\nOP-RECALL-2 治理');
  });

  it('纯应答更早消息不算意图（跳过继续/好）', () => {
    const out = extractLayerFallbackQuery(
      [msg('继续'), msg('好'), msg('你拟的回复内容，翻译成中文我看下')],
      { topicHints: '任务标题' },
    );
    expect(out).toBe('任务标题');
  });

  it('无材料返回空串（调用方不得发起回退）', () => {
    expect(extractLayerFallbackQuery([msg('你拟的回复内容，翻译成中文我看下')])).toBe('');
  });

  it('引擎载体插槽不算用户发言', () => {
    const out = extractLayerFallbackQuery(
      [msg('旧记忆择取文本', 'runtimeSnapshot'), msg('你拟的回复内容，翻译成中文我看下')],
      { topicHints: '任务标题' },
    );
    expect(out).toBe('任务标题');
  });
});

describe('MemoryLayer 回退材料透传', () => {
  function spyStore(): { store: MemoryStore; seen: Array<Record<string, unknown>> } {
    const seen: Array<Record<string, unknown>> = [];
    const store = {
      retrieve: async (q: Record<string, unknown>) => {
        seen.push(q);
        return [];
      },
    } as unknown as MemoryStore;
    return { store, seen };
  }

  function ctx(over: Partial<LayerAssembleContext>): LayerAssembleContext {
    return {
      sessionId: 's1',
      messages: [],
      tokenBudget: 4000,
      systemBudget: 8000,
      ...over,
    };
  }

  it('有材料 → fallbackQuery 传入 store', async () => {
    const { store, seen } = spyStore();
    const layer = new MemoryLayer({ store });
    await layer.assemble(
      ctx({
        messages: [msg('更早意图 EPIPE'), msg('你拟的回复内容，翻译成中文我看下')],
        query: '你拟的回复内容，翻译成中文我看下',
        topicHints: '任务标题',
      }),
    );
    expect(seen).toHaveLength(1);
    expect(seen[0]!.fallbackQuery).toBe('更早意图 EPIPE\n任务标题');
  });

  it('无材料不传 fallbackQuery', async () => {
    const { store, seen } = spyStore();
    const layer = new MemoryLayer({ store });
    await layer.assemble(
      ctx({ messages: [msg('你拟的回复内容，翻译成中文我看下')], query: '你拟的回复内容，翻译成中文我看下' }),
    );
    expect(seen[0]!.fallbackQuery).toBeUndefined();
  });

  it('与主 query 同文不传（薄应答场景主 query 已含任务线索）', async () => {
    const { store, seen } = spyStore();
    const layer = new MemoryLayer({ store });
    await layer.assemble(ctx({ messages: [], query: '任务标题', topicHints: '任务标题' }));
    expect(seen[0]!.fallbackQuery).toBeUndefined();
  });
});

describe('四坏例端到端（生产坏例形状 + 回退任务语料）', () => {
  let db: AgentDatabase;
  let layer: MemoryLayer;

  beforeEach(async () => {
    db = await AgentDatabase.create({ dbPath: ':memory:' });
    const store = new SqliteMemoryStore(db, {
      embeddingProvider: createAxialEmbedding(RULES),
      vectorEngine: 'js',
    });
    // 轴 0 平坦垃圾带（top1−top5 = 0.06 < ε，top1 < τ）——生产坏例的同域规范
    const garbageMarks = [0.58, 0.6, 0.61, 0.62, 0.64];
    for (let i = 0; i < GARBAGE_MARKERS.length; i++) {
      await store.store(baseEntry(`${GARBAGE_MARKERS[i]} [a0]=${garbageMarks[i]}`));
    }
    // 轴 1 任务语料：突出命中 + 尾部（回退重查的合法产出）
    await store.store(baseEntry(`${TASK_MARKER}：OP-RECALL 治理进展 [a1]=0.85`));
    for (const m of [0.4, 0.38, 0.36, 0.34]) {
      await store.store(baseEntry(`${TASK_MARKER} 尾部 [a1]=${m}`));
    }
    // 轴 2 正例语料：突出分布（真问题与反误杀对照）
    await store.store(baseEntry(`${GOOD_MARKER}主 [a2]=0.9`));
    await store.store(baseEntry(`${GOOD_MARKER}次一 [a2]=0.5`));
    await store.store(baseEntry(`${GOOD_MARKER}次二 [a2]=0.45`));
    layer = new MemoryLayer({ store });
  });

  afterEach(() => db.close());

  function ctxFor(badUtterance: string, opts?: { withMaterial?: boolean }): LayerAssembleContext {
    const messages = opts?.withMaterial === false
      ? [msg(badUtterance)]
      : [msg('研究一下 open-problems 中的 OP-RECALL-1 条目'), msg(badUtterance)];
    return {
      sessionId: 's1',
      messages,
      query: badUtterance,
      topicHints: opts?.withMaterial === false ? undefined : 'OP-RECALL-2 垃圾召回治理：updateAccess 断回路',
      tokenBudget: 4000,
      systemBudget: 8000,
    };
  }

  for (const bad of BAD_CASES) {
    it(`坏例「${bad}」→ 无垃圾注入（回退只允许任务语料）`, async () => {
      const result = await layer.assemble(ctxFor(bad));
      expect(result).not.toBeNull();
      // 平坦垃圾带被丢 → 回退任务语料救回；产出中不得出现垃圾条目
      expect(result!.text).toContain(TASK_MARKER);
      for (const g of GARBAGE_MARKERS) expect(result!.text).not.toContain(g);
    });

    it(`坏例「${bad}」无回退材料 → 不注入`, async () => {
      const result = await layer.assemble(ctxFor(bad, { withMaterial: false }));
      expect(result).toBeNull();
    });
  }

  it('正例「OP-RECALL-1 的验收标准是什么」照常召回且不掺任务', async () => {
    const result = await layer.assemble(ctxFor('OP-RECALL-1 的验收标准是什么'));
    expect(result).not.toBeNull();
    expect(result!.text).toContain(GOOD_MARKER);
    expect(result!.text).not.toContain(TASK_MARKER);
  });

  it('正例「把 v0.138.2 的 changelog 翻译成中文」照常召回且不掺任务', async () => {
    const result = await layer.assemble(ctxFor('把 v0.138.2 的 changelog 翻译成中文'));
    expect(result).not.toBeNull();
    expect(result!.text).toContain(GOOD_MARKER);
    expect(result!.text).not.toContain(TASK_MARKER);
  });

  it('正例「EPIPE 错误怎么修」照常召回且不掺任务', async () => {
    const result = await layer.assemble(ctxFor('EPIPE 错误怎么修'));
    expect(result).not.toBeNull();
    expect(result!.text).toContain(GOOD_MARKER);
    expect(result!.text).not.toContain(TASK_MARKER);
  });

  it('真新问题（地板空集）+ 有回退材料 → 不掺任务（闸未判决不回退）', async () => {
    // 该句不命中任何夹具规则 → 轴 5 与全部条目正交 → 地板空集、闸未判决
    const result = await layer.assemble(ctxFor('这话查不着任何语料条目'));
    expect(result).toBeNull();
  });

  it('反误杀：中文陈述句「这是验证型宣称的处理」照常召回', async () => {
    const result = await layer.assemble(ctxFor('这是验证型宣称的处理'));
    expect(result).not.toBeNull();
    expect(result!.text).toContain(GOOD_MARKER);
    expect(result!.text).not.toContain(TASK_MARKER);
  });

  it('反误杀：单词话语「second」照常召回', async () => {
    const result = await layer.assemble(ctxFor('second'));
    expect(result).not.toBeNull();
    expect(result!.text).toContain(GOOD_MARKER);
    expect(result!.text).not.toContain(TASK_MARKER);
  });
});
