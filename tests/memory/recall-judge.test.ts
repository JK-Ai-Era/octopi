/**
 * 记忆召回注入门控（RecallJudge）回归锚：
 * - 判决协议形状（逐条 choice 判决，分批编排）与守约校验（越界判决/坏数值 = 抛错降级）
 * - MemoryLayer 三档处置（adopt 照常 / demote 尾随+标注 / drop 不注入）与失败降级回现状
 * - 工厂降级（未配置/配置损坏 = null + warn，装配照常）
 */

import { describe, it, expect, vi } from 'vitest';
import { InMemoryMemoryStore } from '@octopi-agent/engine/harness/memory/store.js';
import { MemoryLayer } from '@octopi-agent/engine/harness/context/layers.js';
import {
  createSystemOneRecallJudge,
  tryCreateRecallJudgeFromModels,
  effectiveRecallVerdict,
  runRecallJudge,
  RECALL_JUDGE_DEFAULT_TIMEOUT_MS,
} from '@octopi-agent/engine/harness/memory/recall-judge.js';
import type {
  RecallJudge,
  RecallJudgeCandidate,
  RecallJudgeDecision,
  RecallJudgeInput,
  RecallJudgeVerdict,
} from '@octopi-agent/engine/harness/memory/recall-judge.js';
import type {
  SystemOneClient,
  SystemOneQuestion,
  SystemOneResult,
  SystemOneState,
} from '@octopi-agent/engine/harness/capabilities/model-clients/systemone.js';
import {
  warmUpSystemOneClient,
  SYSTEMONE_WARMUP_TIMEOUT_MS,
} from '@octopi-agent/engine/harness/capabilities/model-clients/systemone.js';
import type { LayerAssembleContext } from '@octopi-agent/engine/harness/context/layer-types.js';
import type { MemoryEntry, MemoryStore } from '@octopi-agent/engine/harness/memory/types.js';

/** 记忆条目假件：content 含检索词 widget（关键词 content 命中 = 3 = 地板） */
function memEntry(content: string, extra?: Partial<MemoryEntry>) {
  return {
    type: 'fact' as const,
    content,
    source: 'test',
    confidence: 0.9,
    importance: 0.8,
    tags: [],
    channel: 'decision' as const,
    status: 'active' as const,
    ...extra,
  };
}

function ctx(query: string): LayerAssembleContext {
  return {
    sessionId: 's1',
    messages: [{ role: 'user', timestamp: Date.now(), content: query }],
    query,
    tokenBudget: 4000,
    systemBudget: 8000,
  };
}

/** 脚本化 judge：按候选 id 指定判决；记录调用入参 */
function scriptedJudge(
  verdicts: Record<string, RecallJudgeVerdict>,
  opts?: { throwMessage?: string; unknownId?: boolean; confidence?: number },
): RecallJudge & { calls: { input: RecallJudgeInput; opts?: { timeoutMs?: number; signal?: AbortSignal } }[] } {
  const calls: { input: RecallJudgeInput; opts?: { timeoutMs?: number; signal?: AbortSignal } }[] = [];
  const confidence = opts?.confidence ?? 0.9;
  return {
    name: 'scripted',
    calls,
    async judge(input, callOpts) {
      calls.push({ input, opts: callOpts });
      if (opts?.throwMessage) throw new Error(opts.throwMessage);
      const decisions: RecallJudgeDecision[] = Object.entries(verdicts).map(
        ([id, verdict]) => ({ id, verdict, confidence }),
      );
      // 真篡改出未知 id（追加而非替换——评审 B-5：旧 fixture 空判决下从不触发）
      if (opts?.unknownId) {
        decisions.push({ id: 'not-a-candidate', verdict: 'adopt', confidence: 0.9 });
      }
      return decisions;
    },
  };
}

/** 模拟 SystemOneClient：记录调用，返回脚本答案 */
function mockClient(answers: Record<string, unknown>): SystemOneClient & {
  captured: { state: SystemOneState; questions: Record<string, SystemOneQuestion>; opts?: { timeoutMs?: number } }[];
} {
  const captured: { state: SystemOneState; questions: Record<string, SystemOneQuestion>; opts?: { timeoutMs?: number } }[] = [];
  return {
    name: 'mock',
    captured,
    async decide(state, questions, opts) {
      captured.push({ state, questions, opts });
      return { answers } as unknown as SystemOneResult;
    },
  };
}

const choiceAnswer = (choice: string, confidence = 0.8) => ({
  type: 'choice',
  choice,
  probabilities: { adopt: choice === 'adopt' ? 0.8 : 0.1, demote: choice === 'demote' ? 0.8 : 0.1, drop: choice === 'drop' ? 0.8 : 0.1 },
  confidence,
});

describe('createSystemOneRecallJudge 协议形状与守约', () => {
  const candidates = [
    { id: 'a', type: 'fact', content: '记忆 A', futureUse: '何时用 A', asOf: 1_700_000_000_000 },
    { id: 'b', type: 'method', content: '记忆 B' },
    { id: 'c', type: 'norm', content: '记忆 C' },
  ];

  it('单批逐条 choice 判决（批上限 ≥ 候选数 = 单前向全量）：state 真实数据 + 问题 id 与候选对位', async () => {
    const client = mockClient({
      m0: choiceAnswer('adopt'),
      m1: choiceAnswer('demote'),
      m2: choiceAnswer('drop'),
    });
    const judge = createSystemOneRecallJudge(client, { maxQuestionsPerBatch: 3 });
    const decisions = await judge.judge({ query: '怎么部署', candidates });

    expect(client.captured).toHaveLength(1);
    const { state, questions } = client.captured[0];
    const s = state as { question: string; memories: { ref: string; type: string; content: string; when?: string; asOf?: string }[] };
    expect(s.question).toBe('怎么部署');
    expect(s.memories.map((m) => m.ref)).toEqual(['m0', 'm1', 'm2']);
    expect(s.memories[0]).toMatchObject({ type: 'fact', content: '记忆 A', when: '何时用 A' });
    expect(s.memories[0].asOf).toBe(new Date(1_700_000_000_000).toISOString());
    expect(Object.keys(questions)).toEqual(['m0', 'm1', 'm2']);
    for (const q of Object.values(questions)) {
      expect(q.type).toBe('choice');
      if (q.type === 'choice') expect(Object.keys(q.criteria).sort()).toEqual(['adopt', 'demote', 'drop']);
    }

    expect(decisions).toEqual([
      { id: 'a', verdict: 'adopt', confidence: 0.8 },
      { id: 'b', verdict: 'demote', confidence: 0.8 },
      { id: 'c', verdict: 'drop', confidence: 0.8 },
    ]);
  });

  it('超时：缺省短超时走协议缺省，callOpts 覆盖真实透传到客户端', async () => {
    const answers = { m0: choiceAnswer('adopt') };
    const clientDefault = mockClient(answers);
    await createSystemOneRecallJudge(clientDefault).judge({ query: 'q', candidates: candidates.slice(0, 1) });
    // 分批语义下传给客户端的是剩余预算（≤ 缺省值；毫秒流逝使精确值断言 flake）
    expect(clientDefault.captured[0].opts?.timeoutMs).toBeLessThanOrEqual(RECALL_JUDGE_DEFAULT_TIMEOUT_MS);
    expect(clientDefault.captured[0].opts?.timeoutMs).toBeGreaterThan(RECALL_JUDGE_DEFAULT_TIMEOUT_MS - 100);

    const clientOverride = mockClient(answers);
    await createSystemOneRecallJudge(clientOverride).judge(
      { query: 'q', candidates: candidates.slice(0, 1) },
      { timeoutMs: 1234 },
    );
    // 评审 B-5-2：断言覆盖值真的到了客户端（分批语义下传的是剩余预算：≤ 覆盖值）
    expect(clientOverride.captured[0].opts?.timeoutMs).toBeLessThanOrEqual(1234);
    expect(clientOverride.captured[0].opts?.timeoutMs).toBeGreaterThan(1200);
  });

  it('超出 maxCandidates 的候选不判决（子集契约：调用方按 adopt 现状注入）', async () => {
    const client = mockClient({ m0: choiceAnswer('adopt'), m1: choiceAnswer('drop') });
    const judge = createSystemOneRecallJudge(client, { maxCandidates: 2 });
    const decisions = await judge.judge({ query: 'q', candidates });
    expect(Object.keys(client.captured[0].questions)).toEqual(['m0', 'm1']);
    expect(decisions.map((d) => d.id)).toEqual(['a', 'b']);
  });

  it('守约校验：缺答案 / 类型不符 / 越界判决 / 置信度越界 → 抛错（消费点降级）', async () => {
    const base = { m0: choiceAnswer('adopt'), m1: choiceAnswer('adopt'), m2: choiceAnswer('adopt') };
    const cases: Record<string, Record<string, unknown>> = {
      // 缺首批判（m0 缺失 = 批 1 违例）：零判决 → 上抛（消费点降级）
      'missing answer': { m1: choiceAnswer('adopt'), m2: choiceAnswer('adopt') },
      'wrong type': { ...base, m1: { type: 'noul', noul: 0.5 } },
      'unknown verdict': { ...base, m1: choiceAnswer('yeet') },
      'confidence out of range': { ...base, m1: choiceAnswer('adopt', 1.5) },
    };
    for (const [name, answers] of Object.entries(cases)) {
      const judge = createSystemOneRecallJudge(mockClient(answers));
      await expect(judge.judge({ query: 'q', candidates }), name).rejects.toThrow(/protocol violation/);
    }
  });
});

describe('MemoryLayer 召回门控（三档处置 + 失败降级回现状）', () => {
  async function storeWith(ids: [string, string, string]): Promise<MemoryStore> {
    const store = new InMemoryMemoryStore();
    await store.store(memEntry(`widget 记忆甲 ${ids[0]}`));
    await store.store(memEntry(`widget 记忆乙 ${ids[1]}`));
    await store.store(memEntry(`widget 记忆丙 ${ids[2]}`));
    return store;
  }

  /** 依内容标记定位三条目 id（假件 store 随机 id） */
  async function idsByContent(store: MemoryStore): Promise<string[]> {
    const found = await store.retrieve({ text: 'widget', includeShadow: true });
    return found.map((e) => e.id);
  }

  it('adopt/demote/drop：drop 不注入、demote 尾随且标注、丢弃数记 manifest', async () => {
    const store = await storeWith(['甲', '乙', '丙']);
    const [a, b, c] = await idsByContent(store);
    const judge = scriptedJudge({ [a]: 'adopt', [b]: 'demote', [c]: 'drop' });
    const layer = new MemoryLayer({ store, judge, judgeTimeoutMs: 1234 });

    const content = await layer.assemble(ctx('widget 部署问题'));
    expect(content).not.toBeNull();
    const text = content!.text;
    expect(text).toContain('记忆甲');
    // 降权标注挂在行尾（时间后缀之后）
    expect(text).toMatch(/记忆乙[^\n]*⚠ 降权/);
    expect(text).not.toContain('记忆丙');
    // demote 尾随 adopt
    expect(text.indexOf('记忆甲')).toBeLessThan(text.indexOf('记忆乙'));
    // 丢弃不静默 + 超时透传
    expect(content!.dropped).toContain('recall-judge: dropped 1');
    expect(judge.calls[0].opts?.timeoutMs).toBe(1234);
    // sources 只含实际注入（drop 不入账）
    expect(content!.sources?.sort()).toEqual([a, b].sort());
  });

  it('低置信 drop 保守降为 demote（宁弱勿杀：置信度 0.53 < 0.8 地板）', async () => {
    const store = await storeWith(['甲', '乙', '丙']);
    const [a, b, c] = await idsByContent(store);
    // 甲 adopt；乙/丙 低置信 drop → 处置降 demote（一条不丢，全尾随标注）
    const judge = scriptedJudge({ [a]: 'adopt', [b]: 'drop', [c]: 'drop' }, { confidence: 0.53 });
    const layer = new MemoryLayer({ store, judge });
    const content = await layer.assemble(ctx('widget 部署问题'));
    expect(content).not.toBeNull();
    expect(content!.text).toMatch(/记忆乙[^\n]*⚠ 降权/);
    expect(content!.text).toMatch(/记忆丙[^\n]*⚠ 降权/);
    expect(content!.dropped).toBeUndefined(); // 一条没丢
  });

  it('judge 故障 → 降级回现状：全部注入、无标注、不抛错', async () => {
    const store = await storeWith(['甲', '乙', '丙']);
    const judge = scriptedJudge({}, { throwMessage: 'service down' });
    const layer = new MemoryLayer({ store, judge });
    const content = await layer.assemble(ctx('widget 部署问题'));
    expect(content).not.toBeNull();
    expect(content!.text).toContain('记忆甲');
    expect(content!.text).toContain('记忆乙');
    expect(content!.text).toContain('记忆丙');
    expect(content!.text).not.toContain('⚠ 降权');
    expect(content!.dropped).toBeUndefined();
  });

  it('判决 id 不属候选（违例）→ 降级回现状注入', async () => {
    const store = await storeWith(['甲', '乙', '丙']);
    const judge = scriptedJudge({}, { unknownId: true });
    const layer = new MemoryLayer({ store, judge });
    const content = await layer.assemble(ctx('widget 部署问题'));
    expect(content).not.toBeNull();
    expect(content!.text).toContain('记忆甲');
    expect(content!.text).toContain('记忆丙');
    expect(content!.text).not.toContain('⚠ 降权');
  });

  it('全 drop → 不注入（null）', async () => {
    const store = await storeWith(['甲', '乙', '丙']);
    const ids = await idsByContent(store);
    const judge = scriptedJudge(Object.fromEntries(ids.map((id) => [id, 'drop' as const])));
    const layer = new MemoryLayer({ store, judge });
    expect(await layer.assemble(ctx('widget 部署问题'))).toBeNull();
  });

  it('缺省无 judge = 现状：全部注入、无标注', async () => {
    const store = await storeWith(['甲', '乙', '丙']);
    const layer = new MemoryLayer({ store });
    const content = await layer.assemble(ctx('widget 部署问题'));
    expect(content).not.toBeNull();
    expect(content!.text).toContain('记忆甲');
    expect(content!.text).not.toContain('⚠ 降权');
    expect(content!.dropped).toBeUndefined();
  });

  it('回退 query 进 judge 语料（评审 B-2）：纯应答轮的任务线索对判官可见', async () => {
    const store = new InMemoryMemoryStore();
    await store.store(memEntry('继续：octopi 测试用 npm test 跑（vitest）'));
    const judge = scriptedJudge({}); // 空判决 = 全 adopt（只验 judge 入参）
    const layer = new MemoryLayer({ store, judge });
    await layer.assemble({
      sessionId: 's1',
      messages: [
        { role: 'user', timestamp: Date.now() - 10_000, content: 'octopi 测试怎么跑' },
        { role: 'user', timestamp: Date.now(), content: '继续' },
      ],
      query: '继续',
      tokenBudget: 4000,
      systemBudget: 8000,
    } as LayerAssembleContext);
    const judgeQuery = judge.calls[0].input.query;
    expect(judgeQuery).toContain('继续');
    expect(judgeQuery).toContain('octopi 测试怎么跑'); // 回退检索语料（更早用户意图）
  });

  it('全 drop → warn 留痕 + null（评审 B-4：区分「无召回」与「判官全删」）', async () => {
    const store = await storeWith(['甲', '乙', '丙']);
    const ids = await idsByContent(store);
    const judge = scriptedJudge(Object.fromEntries(ids.map((id) => [id, 'drop' as const])));
    const layer = new MemoryLayer({ store, judge });
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => undefined);
    try {
      expect(await layer.assemble(ctx('widget 部署问题'))).toBeNull();
      expect(warn.mock.calls.map((c) => String(c[0])).join('\n')).toContain('dropped all 3');
    } finally {
      warn.mockRestore();
    }
  });

  it('连续故障退避（评审 B-3）：3 次失败后停火一段，不再每轮白等', async () => {
    const store = await storeWith(['甲', '乙', '丙']);
    const judge = scriptedJudge({}, { throwMessage: 'service down' });
    const layer = new MemoryLayer({ store, judge });
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => undefined);
    try {
      await layer.assemble(ctx('widget 部署问题'));
      await layer.assemble(ctx('widget 部署问题'));
      await layer.assemble(ctx('widget 部署问题'));
      expect(judge.calls).toHaveLength(3);
      const warned = warn.mock.calls.map((c) => String(c[0])).join('\n');
      expect(warned).toContain('backing off');
      // 退避窗口内不再触碰 judge（第 4 轮直接现状注入）
      await layer.assemble(ctx('widget 部署问题'));
      expect(judge.calls).toHaveLength(3);
    } finally {
      warn.mockRestore();
    }
  });

  it('judge 挂死也不拖死装配（总兜底超时 + 信号取消，评审 B-3）', async () => {
    const store = await storeWith(['甲', '乙', '丙']);
    const hang: RecallJudge = { name: 'hang', judge: () => new Promise(() => undefined) };
    const layer = new MemoryLayer({ store, judge: hang, judgeTimeoutMs: 30 });
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => undefined);
    try {
      const content = await layer.assemble(ctx('widget 部署问题'));
      expect(content).not.toBeNull(); // 降级回现状注入
      expect(content!.text).toContain('记忆甲');
    } finally {
      warn.mockRestore();
    }
  });
});

describe('分批编排（部分门控：总预算内串行小批、部分判决生效）', () => {
  const mkCandidates = (n: number): RecallJudgeCandidate[] =>
    Array.from({ length: n }, (_, i) => ({ id: `c${i}`, type: 'fact', content: `记忆 ${i}` }));

  /** 按调用回显答案的 mock：每问回 choice；支持逐调用延迟/失败/坏判决脚本；记录 opts */
  function echoClient(script?: {
    delayMs?: number[];
    failAtCall?: number;
    badVerdictAtCall?: number;
    maxQuestions?: number;
  }): SystemOneClient & {
    captured: {
      state: SystemOneState;
      questions: Record<string, SystemOneQuestion>;
      opts?: { timeoutMs?: number };
    }[];
  } {
    const captured: {
      state: SystemOneState;
      questions: Record<string, SystemOneQuestion>;
      opts?: { timeoutMs?: number };
    }[] = [];
    return {
      name: 'echo',
      captured,
      ...(script?.maxQuestions !== undefined ? { maxQuestions: script.maxQuestions } : {}),
      async decide(state, questions, opts) {
        const call = captured.length;
        captured.push({ state, questions, opts });
        const delay = script?.delayMs?.[call] ?? 0;
        if (delay > 0) await new Promise((r) => setTimeout(r, delay));
        if (script?.failAtCall === call) throw new Error('endpoint down');
        const answers: Record<string, unknown> = {};
        for (const key of Object.keys(questions)) {
          answers[key] = choiceAnswer(script?.badVerdictAtCall === call ? 'yeet' : 'adopt');
        }
        return { answers } as unknown as SystemOneResult;
      },
    };
  }

  const stateRefs = (c: { state: SystemOneState }): string[] =>
    (c.state as { memories: { ref: string }[] }).memories.map((m) => m.ref);

  it('默认批=2 切批：5 候选 → 3 批 [2,2,1]，ref 全局对位、state 只含本批候选', async () => {
    const client = echoClient();
    const decisions = await createSystemOneRecallJudge(client).judge({
      query: 'q',
      candidates: mkCandidates(5),
    });
    expect(client.captured.map((c) => Object.keys(c.questions))).toEqual([
      ['m0', 'm1'],
      ['m2', 'm3'],
      ['m4'],
    ]);
    // state 逐批只带本批候选（定标：state 体积是每问成本主放大器）
    expect(client.captured.map(stateRefs)).toEqual([['m0', 'm1'], ['m2', 'm3'], ['m4']]);
    expect(decisions.map((d) => d.id)).toEqual(['c0', 'c1', 'c2', 'c3', 'c4']);
  });

  it('批失败 → 丢该批 + 停止后续批，已验真部分生效（宁弱勿杀）', async () => {
    const client = echoClient({ failAtCall: 1 });
    const decisions = await createSystemOneRecallJudge(client).judge({
      query: 'q',
      candidates: mkCandidates(5),
    });
    expect(decisions.map((d) => d.id)).toEqual(['c0', 'c1']); // 批 1 生效
    expect(client.captured).toHaveLength(2); // 批 3 不再打
  });

  it('第一批失败（零判决）→ 上抛，消费点降级现状注入（含连续失败退避）', async () => {
    const client = echoClient({ failAtCall: 0 });
    await expect(
      createSystemOneRecallJudge(client).judge({ query: 'q', candidates: mkCandidates(5) }),
    ).rejects.toThrow('endpoint down');
  });

  it('批协议违例 → 丢该批 + 停 + 部分返回；首批违例（零判决）→ 上抛', async () => {
    const partial = echoClient({ badVerdictAtCall: 1 });
    const decisions = await createSystemOneRecallJudge(partial).judge({
      query: 'q',
      candidates: mkCandidates(5),
    });
    expect(decisions.map((d) => d.id)).toEqual(['c0', 'c1']);

    const whole = echoClient({ badVerdictAtCall: 0 });
    await expect(
      createSystemOneRecallJudge(whole).judge({ query: 'q', candidates: mkCandidates(5) }),
    ).rejects.toThrow(/protocol violation/);
  });

  it('预算耗尽：批间按 deadline 停止，已判部分生效；逐批剩余预算递减透传', async () => {
    // 批 1 完成于 ~15ms（已完成的判决有效——decide 落定即验真入库）；批 2 开始前
    // 批间检查已过 deadline(5ms) → 不打。15ms 延迟只会更长，断言无 flake。
    const client = echoClient({ delayMs: [15] });
    const decisions = await createSystemOneRecallJudge(client).judge(
      { query: 'q', candidates: mkCandidates(5) },
      { timeoutMs: 5 },
    );
    expect(client.captured).toHaveLength(1);
    expect(decisions.map((d) => d.id)).toEqual(['c0', 'c1']);

    // 剩余预算逐批递减（2ms 延迟保证时钟严格前进；锁「每批 timeoutMs = 剩余预算」
    // 而非完整预算——mock 记录 opts 后回放 bug 不可隐藏）
    const client2 = echoClient({ delayMs: [2, 2] });
    await createSystemOneRecallJudge(client2).judge(
      { query: 'q', candidates: mkCandidates(4) },
      { timeoutMs: 1000 },
    );
    expect(client2.captured).toHaveLength(2);
    expect(client2.captured[0].opts?.timeoutMs).toBeLessThanOrEqual(1000);
    expect(client2.captured[1].opts?.timeoutMs).toBeLessThan(
      client2.captured[0].opts?.timeoutMs ?? 0,
    );
  });

  it('批大小按 client.maxQuestions 收敛（协议上限保护，与 conflict-judge 同规）', async () => {
    const client = echoClient({ maxQuestions: 1 });
    await createSystemOneRecallJudge(client).judge({ query: 'q', candidates: mkCandidates(3) });
    expect(client.captured.map((c) => Object.keys(c.questions).length)).toEqual([1, 1, 1]);
  });

  it('timeoutMs 非法（0/NaN/负）回落缺省预算（不静默全放行也不把 NaN 传给客户端）', async () => {
    for (const bad of [0, NaN, -5]) {
      const client = echoClient();
      await createSystemOneRecallJudge(client).judge(
        { query: 'q', candidates: mkCandidates(3) },
        { timeoutMs: bad },
      );
      expect(client.captured[0].opts?.timeoutMs).toBeGreaterThan(
        RECALL_JUDGE_DEFAULT_TIMEOUT_MS - 100,
      );
    }
  });

  it('预算内批失败 → warn 留痕（部分失败不静默，评审 m5）', async () => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => undefined);
    try {
      const client = echoClient({ failAtCall: 1 });
      const decisions = await createSystemOneRecallJudge(client).judge(
        { query: 'q', candidates: mkCandidates(5) },
        { timeoutMs: 5000 },
      );
      expect(decisions).toHaveLength(2);
      expect(warn.mock.calls.map((c) => String(c[0])).join('\n')).toContain(
        'batch failed after 2 judged',
      );
    } finally {
      warn.mockRestore();
    }
  });

  it('maxQuestionsPerBatch 阈值自守卫：0 / NaN / 负数 回落缺省 2', async () => {
    for (const bad of [0, NaN, -1, 0.5]) {
      const client = echoClient();
      await createSystemOneRecallJudge(client, { maxQuestionsPerBatch: bad }).judge({
        query: 'q',
        candidates: mkCandidates(5),
      });
      // 5 候选按缺省批 2 切 [2,2,1]（批 1 不是批 5）；0.5 回落缺省而非 floor=0 饿死
      expect(client.captured.map((c) => Object.keys(c.questions).length)).toEqual([2, 2, 1]);
    }
  });

  it('调用方取消不吞批失败：abort 时立即上抛', async () => {
    const ac = new AbortController();
    // 模拟内置客户端契约：decide 响应 signal abort 即 reject（不理会 signal 的
    // 自定义实现由 runRecallJudge 的 guard 兜底，非本层责任）
    const client: SystemOneClient = {
      name: 'abortable-hang',
      decide: (_state, _questions, opts) =>
        new Promise((_res, rej) => {
          opts?.signal?.addEventListener('abort', () => rej(new Error('recall-judge aborted')));
        }),
    };
    const pending = createSystemOneRecallJudge(client).judge(
      { query: 'q', candidates: mkCandidates(3) },
      { timeoutMs: 5000, signal: ac.signal },
    );
    pending.catch(() => undefined);
    ac.abort();
    await expect(pending).rejects.toThrow(/aborted/);
  });
});

describe('tryCreateRecallJudgeFromModels 工厂降级', () => {
  it('未配置 decision → null；配置完好 → 有 judge；enabled=false → null；坏配置 → null + warn', () => {
    expect(tryCreateRecallJudgeFromModels(null)).toBeNull();
    expect(tryCreateRecallJudgeFromModels({})).toBeNull();

    const ok = tryCreateRecallJudgeFromModels({
      decision: { baseUrl: 'http://127.0.0.1:18380', model: 'active-decision-model' },
    });
    expect(ok?.name).toContain('systemone-recall-judge');

    expect(
      tryCreateRecallJudgeFromModels({
        decision: { enabled: false, baseUrl: 'http://x', model: 'm' },
      }),
    ).toBeNull();

    const warns: string[] = [];
    const broken = tryCreateRecallJudgeFromModels(
      { decision: { model: 'm' } }, // 有启用线索但缺 baseUrl → 创建抛错
      (msg) => warns.push(msg),
    );
    expect(broken).toBeNull();
    expect(warns.join('\n')).toContain('systemone client disabled');
  });
});

describe('warmUpSystemOneClient 预热探针（best-effort）+ barrel 导出锁', () => {
  it('发出一发最小 noul 问题、带等待上限；失败被吞不外抛（评审 m4）', async () => {
    const captured: {
      state: SystemOneState;
      questions: Record<string, SystemOneQuestion>;
      opts?: { timeoutMs?: number };
    }[] = [];
    const client: SystemOneClient = {
      name: 'warm-stub',
      async decide(state, questions, opts) {
        captured.push({ state, questions, opts });
        throw new Error('cold'); // 探针失败必须被吞（fire-and-forget 契约）
      },
    };
    expect(() => warmUpSystemOneClient(client)).not.toThrow();
    await new Promise((r) => setTimeout(r, 0));
    expect(captured).toHaveLength(1);
    expect(captured[0].opts?.timeoutMs).toBe(SYSTEMONE_WARMUP_TIMEOUT_MS);
    expect(Object.values(captured[0].questions)[0].type).toBe('noul');
  });

  it('barrel 导出面：RECALL_JUDGE_MAX_QUESTIONS_PER_BATCH 经 memory 与 harness 公开入口可达', async () => {
    const mem = await import('@octopi-agent/engine/harness/memory/index.js');
    expect(mem.RECALL_JUDGE_MAX_QUESTIONS_PER_BATCH).toBe(2);
    const h = await import('@octopi-agent/engine/harness/index.js');
    expect(h.RECALL_JUDGE_MAX_QUESTIONS_PER_BATCH).toBe(2);
  });
});

describe('runRecallJudge 验真 + 兜底（评审 B-1/B-3）', () => {
  const one: RecallJudgeCandidate[] = [{ id: 'a', type: 'fact', content: 'A' }];

  it('重复 id / 越界 verdict / NaN 或越界 confidence → 抛协议违例（消费点降级）', async () => {
    const mk = (decisions: RecallJudgeDecision[]): RecallJudge => ({
      name: 'stub',
      judge: async () => decisions,
    });
    const bad: RecallJudgeDecision[][] = [
      [
        { id: 'a', verdict: 'adopt', confidence: 0.5 },
        { id: 'a', verdict: 'drop', confidence: 0.9 },
      ],
      [{ id: 'a', verdict: 'DROP' as never, confidence: 0.9 }],
      [{ id: 'a', verdict: 'drop', confidence: NaN }],
      [{ id: 'a', verdict: 'drop', confidence: Number.POSITIVE_INFINITY }],
      [{ id: 'a', verdict: 'drop', confidence: undefined as never }],
      [{ id: 'a', verdict: 'adopt', confidence: 1.5 }],
    ];
    for (const decisions of bad) {
      await expect(
        runRecallJudge(mk(decisions), { query: 'q', candidates: one }),
        JSON.stringify(decisions),
      ).rejects.toThrow(/protocol violation/);
    }
  });

  it('effectiveRecallVerdict：非有限置信度保守降 demote；0.8 边界照杀', () => {
    expect(effectiveRecallVerdict({ id: 'x', verdict: 'drop', confidence: 0.8 })).toBe('drop');
    expect(effectiveRecallVerdict({ id: 'x', verdict: 'drop', confidence: 0.799 })).toBe('demote');
    expect(effectiveRecallVerdict({ id: 'x', verdict: 'drop', confidence: NaN })).toBe('demote');
    expect(effectiveRecallVerdict({ id: 'x', verdict: 'drop', confidence: Number.POSITIVE_INFINITY })).toBe('demote');
    expect(effectiveRecallVerdict({ id: 'x', verdict: 'adopt', confidence: 0.1 })).toBe('adopt');
  });

  it('自定义 judge 挂死 → 兜底超时有界返回；abort 信号立即中止', async () => {
    const hang: RecallJudge = { name: 'hang', judge: () => new Promise(() => undefined) };
    await expect(
      runRecallJudge(hang, { query: 'q', candidates: one }, { timeoutMs: 30 }),
    ).rejects.toThrow(/guard timeout/);

    const ac = new AbortController();
    const pending = runRecallJudge(hang, { query: 'q', candidates: one }, {
      timeoutMs: 5000,
      signal: ac.signal,
    });
    ac.abort();
    await expect(pending).rejects.toThrow(/aborted/);
  });
});
