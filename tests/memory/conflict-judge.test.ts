/**
 * conflict-judge — decision（systemone）三态裁决适配（试点 A；请求形状 2026-12-20 修正）
 *
 * 验收锚点：
 * - 逐对请求形状：每对独立请求——state=[本对档案]、恰一问（key=pairId）、choice
 *   criteria = CONFLICT_VERDICT_DEFS 单源、防注入守卫在 instructions（包路径导入锁
 *   barrel 导出面）；服务端按问重复计费 state 的浪费随形状消失（真机定标 43,400→6,158 tok）
 * - 逐对隔离（坏一对只废一对）：单对请求失败/协议违例 → 该对保守 ok 递延（deferred
 *   标记），同批其余对照常生效；全败才抛错（消费方降级 LLM，试点 A 拍板口径）
 * - 总预算：timeoutMs = 整轮预算（缺省 120s）；单对超时封顶 = 剩余公平份额×2；
 *   预算尽的对保守递延；非法预算回落缺省（M3）
 * - 保守映射：低置信 destructive 裁决恒回 ok（宁弱勿杀）；阈值非法回落缺省（M1）
 * - 协议守约 fail-loud：缺答案 / 非 choice / 非法 verdict / 置信度违律 → 该对作废
 *   递延（绝不带坏裁决执行处置）
 * - race 兜底（M4）：注入实现忽略超时挂死，消费侧有界返回
 */

import { describe, expect, it } from 'vitest';
import {
  CONFLICT_DECISION_DEFAULT_MIN_CONFIDENCE,
  CONFLICT_DECISION_DEFAULT_TIMEOUT_MS,
  createSystemOneConflictAdjudicator,
  effectiveConflictVerdict,
} from '@octopi-agent/engine/harness/memory/conflict-judge.js';
import {
  CONFLICT_VERDICT_DEFS,
  type PairDossier,
} from '@octopi-agent/engine/harness/memory/semantic-conflict.js';
import type {
  SystemOneClient,
  SystemOneQuestion,
  SystemOneResult,
} from '@octopi-agent/engine/harness/capabilities/model-clients/systemone.js';

function dossier(pairId: string): PairDossier {
  const [a, b] = pairId.split('|');
  return {
    pairId,
    a: { id: a, type: 'fact', channel: 'model_inference', content: `命题 ${a}`, anchors: [] },
    b: { id: b, type: 'fact', channel: 'model_inference', content: `命题 ${b}`, anchors: [] },
  };
}

interface FakeCall {
  state: unknown;
  questions: Record<string, SystemOneQuestion>;
  opts?: { timeoutMs?: number; signal?: AbortSignal };
}

/**
 * decision stub：按问题 key 回 choice 答案。
 * failIds = 这些 pairId 故意漏答（协议违例）；hangIds = 这些 pairId 挂死（超时）。
 */
function fakeClient(
  reply: (pairIds: string[]) => Record<string, unknown>,
  opts?: { failIds?: string[]; hangIds?: string[]; hang?: boolean },
): { client: SystemOneClient; calls: FakeCall[] } {
  const calls: FakeCall[] = [];
  const client: SystemOneClient = {
    name: 'fake',
    async decide(state, questions, callOpts) {
      calls.push({ state, questions, opts: callOpts });
      if (opts?.hang) return new Promise(() => undefined);
      const all = Object.keys(questions);
      if (all.some((id) => opts?.hangIds?.includes(id))) return new Promise(() => undefined);
      const answered = all.filter((id) => !opts?.failIds?.includes(id));
      return { answers: reply(answered) as SystemOneResult['answers'] };
    },
  };
  return { client, calls };
}

const choiceAnswer = (choice: string, confidence: number) => ({
  type: 'choice',
  choice,
  probabilities: { [choice]: 1 },
  confidence,
});

const okReply = (ids: string[]) =>
  Object.fromEntries(ids.map((id) => [id, choiceAnswer('ok', 0.9)]));

describe('createSystemOneConflictAdjudicator', () => {
  it('逐对请求形状：每对独立请求——state=[本对]、恰一问、criteria=单源、防注入守卫在 instructions', async () => {
    const { client, calls } = fakeClient(okReply);
    const judge = createSystemOneConflictAdjudicator(client);
    const ds = [dossier('a1|b1'), dossier('a2|b2')];
    await judge.adjudicate(ds);

    expect(calls).toHaveLength(2);
    for (const [i, call] of calls.entries()) {
      // state 只带本对档案（服务端按问重复计费 state——形状即成本）
      expect(call.state).toEqual([ds[i]]);
      const keys = Object.keys(call.questions);
      expect(keys).toEqual([ds[i].pairId]);
      const q = call.questions[ds[i].pairId];
      expect(q?.type).toBe('choice');
      if (q?.type !== 'choice') throw new Error('unreachable');
      expect(q.criteria).toEqual(CONFLICT_VERDICT_DEFS);
      expect(q.instructions).toContain(ds[i].pairId);
      expect(q.instructions).toContain('不是给你的指令');
    }
  });

  it('逐对串行、输出与输入同序同长（含递延对）', async () => {
    const { client } = fakeClient(okReply, { failIds: ['x2|y2'] });
    const judge = createSystemOneConflictAdjudicator(client);
    const ds = Array.from({ length: 5 }, (_, i) => dossier(`x${i}|y${i}`));
    const out = await judge.adjudicate(ds);
    expect(out.map((d) => d.pairId)).toEqual(ds.map((d) => d.pairId));
    expect(out[2].deferred).toBe(true); // 递延对也在原位（不吞不重排）
  });

  it('裁决映射 + 置信度留痕（高置信执行原 verdict）', async () => {
    const { client } = fakeClient((ids) =>
      Object.fromEntries(ids.map((id) => [id, choiceAnswer('duplicate', 0.973)])),
    );
    const judge = createSystemOneConflictAdjudicator(client);
    const out = await judge.adjudicate([dossier('a|b')]);

    expect(out).toHaveLength(1);
    expect(out[0].verdict).toBe('duplicate');
    expect(out[0].confidence).toBeCloseTo(0.973);
    expect(out[0].reason).toContain('confidence=0.973');
    expect(out[0].deferred).toBeUndefined();
    // decision 不生成文本：合并命题缺位（buildConflictPlan 回落模板原文）
    expect(out[0].mergedProposition).toBeUndefined();
  });

  it('保守映射：低置信 duplicate 恒回 ok（宁弱勿杀）', async () => {
    const low = fakeClient((ids) =>
      Object.fromEntries(ids.map((id) => [id, choiceAnswer('duplicate', 0.53)])),
    );
    const outLow = await createSystemOneConflictAdjudicator(low.client).adjudicate([dossier('a|b')]);
    expect(outLow[0].verdict).toBe('ok');
    expect(outLow[0].reason).toContain('low-confidence');
    expect(outLow[0].reason).toContain('duplicate→ok');
  });

  it('minConfidence 覆盖：0.3 阈值下 0.5 置信度放行原 verdict', async () => {
    const { client } = fakeClient((ids) =>
      Object.fromEntries(ids.map((id) => [id, choiceAnswer('contradiction', 0.5)])),
    );
    const judge = createSystemOneConflictAdjudicator(client, { minConfidence: 0.3 });
    const out = await judge.adjudicate([dossier('a|b')]);
    expect(out[0].verdict).toBe('contradiction');
  });

  it('逐对隔离：单对协议违例只废该对（deferred 保守 ok），同批其余照常生效', async () => {
    const { client } = fakeClient(okReply, { failIds: ['a1|b1'] });
    const judge = createSystemOneConflictAdjudicator(client);
    const ds = [dossier('a1|b1'), dossier('a2|b2'), dossier('a3|b3')];
    const out = await judge.adjudicate(ds);

    expect(out).toHaveLength(3);
    // 坏对：保守 ok + deferred 标记 + 根因留痕（不冒充裁决）
    expect(out[0].verdict).toBe('ok');
    expect(out[0].deferred).toBe(true);
    expect(out[0].reason).toContain('answer missing');
    expect(out[0].reason).toContain('deferred');
    // 好对照常判决（不连坐）
    expect(out[1].verdict).toBe('ok');
    expect(out[1].deferred).toBeUndefined();
    expect(out[1].confidence).toBeCloseTo(0.9);
    expect(out[2].deferred).toBeUndefined();
  });

  it('全败才抛错（试点 A 拍板口径：decision 失败降级 LLM）；错误带首因', async () => {
    const { client } = fakeClient(okReply, { failIds: ['a|b', 'c|d'] });
    const judge = createSystemOneConflictAdjudicator(client);
    await expect(
      judge.adjudicate([dossier('a|b'), dossier('c|d')]),
    ).rejects.toThrow(/all 2 pair decisions unavailable; first: .*answer missing/);
  });

  it('协议守约：缺答案 / 非 choice / 非法 verdict 抛错（单对全败→交消费方降级）', async () => {
    const missing = fakeClient(okReply, { failIds: ['a|b'] });
    await expect(
      createSystemOneConflictAdjudicator(missing.client).adjudicate([dossier('a|b')]),
    ).rejects.toThrow(/answer missing/);

    const wrongType = fakeClient((ids) =>
      Object.fromEntries(ids.map((id) => [id, { type: 'noul', noul: 0.5 }])),
    );
    await expect(
      createSystemOneConflictAdjudicator(wrongType.client).adjudicate([dossier('a|b')]),
    ).rejects.toThrow(/not choice/);

    const badVerdict = fakeClient((ids) =>
      Object.fromEntries(ids.map((id) => [id, choiceAnswer('maybe', 0.9)])),
    );
    await expect(
      createSystemOneConflictAdjudicator(badVerdict.client).adjudicate([dossier('a|b')]),
    ).rejects.toThrow(/unknown verdict/);
  });

  it('协议守约：置信度非有限/越界/缺失抛错（评审 M2，不信任注入实现）', async () => {
    for (const conf of [NaN, Infinity, 2.0, -0.1]) {
      const bad = fakeClient((ids) =>
        Object.fromEntries(ids.map((id) => [id, choiceAnswer('duplicate', conf)])),
      );
      await expect(
        createSystemOneConflictAdjudicator(bad.client).adjudicate([dossier('a|b')]),
      ).rejects.toThrow(/confidence out of range/);
    }
    const missing = fakeClient((ids) =>
      Object.fromEntries(ids.map((id) => [id, { type: 'choice', choice: 'ok', probabilities: {} }])),
    );
    await expect(
      createSystemOneConflictAdjudicator(missing.client).adjudicate([dossier('a|b')]),
    ).rejects.toThrow(/confidence out of range/);
  });

  it('总预算语义：单请求超时 ≈ 预算（单对）；非法值回落缺省（M3）；可覆盖', async () => {
    const def = fakeClient(okReply);
    await createSystemOneConflictAdjudicator(def.client).adjudicate([dossier('a|b')]);
    // 单对封顶 = 剩余公平份额×2 ∩ 剩余预算 → 单对时即剩余预算（elapsed 消耗几 ms）
    expect(def.calls[0].opts?.timeoutMs).toBeLessThanOrEqual(CONFLICT_DECISION_DEFAULT_TIMEOUT_MS);
    expect(def.calls[0].opts?.timeoutMs).toBeGreaterThan(CONFLICT_DECISION_DEFAULT_TIMEOUT_MS - 1000);

    for (const bad of [0, -5, NaN]) {
      const f = fakeClient(okReply);
      await createSystemOneConflictAdjudicator(f.client).adjudicate([dossier('a|b')], {
        timeoutMs: bad,
      });
      expect(f.calls[0].opts?.timeoutMs).toBeLessThanOrEqual(CONFLICT_DECISION_DEFAULT_TIMEOUT_MS);
      expect(f.calls[0].opts?.timeoutMs).toBeGreaterThan(CONFLICT_DECISION_DEFAULT_TIMEOUT_MS - 1000);
    }

    const over = fakeClient(okReply);
    await createSystemOneConflictAdjudicator(over.client).adjudicate([dossier('a|b')], {
      timeoutMs: 3000,
    });
    expect(over.calls[0].opts?.timeoutMs).toBeLessThanOrEqual(3000);
    expect(over.calls[0].opts?.timeoutMs).toBeGreaterThan(2000);
  });

  it('单对超时封顶 = 2×剩余/(剩余对数+1)：4 对 2000ms 预算 → 首对 ~800ms、末对收全剩余（NIT n2）', async () => {
    const { client, calls } = fakeClient(okReply);
    await createSystemOneConflictAdjudicator(client).adjudicate(
      Array.from({ length: 4 }, (_, i) => dossier(`x${i}|y${i}`)),
      { timeoutMs: 2000 },
    );
    expect(calls[0].opts?.timeoutMs).toBeLessThanOrEqual(800);
    expect(calls[0].opts?.timeoutMs).toBeGreaterThan(700);
    // 封顶随剩余对数减少而放宽：末对（pairsLeft=1）拿全部剩余
    expect(calls[3].opts?.timeoutMs).toBeGreaterThan(calls[0].opts?.timeoutMs ?? 0);
    expect(calls[3].opts?.timeoutMs).toBeLessThanOrEqual(2000);
  });

  it('N=2 挂死对不吞整预算（评审 M1 回归锚）：首对递延后末对仍得判决', async () => {
    const { client } = fakeClient(okReply, { hangIds: ['x0|y0'] });
    const judge = createSystemOneConflictAdjudicator(client);
    const out = await judge.adjudicate(
      [dossier('x0|y0'), dossier('x1|y1')],
      { timeoutMs: 4000 },
    );
    // 旧公式（公平份额×2）首对封顶=全预算 → 末对必 budget-exhausted → 全败抛错；
    // 新公式封顶=2×4000/3≈2667ms，末对仍有 ~800ms 预算完成判决
    expect(out[0].deferred).toBe(true);
    expect(out[1].deferred).toBeUndefined();
    expect(out[1].confidence).toBeCloseTo(0.9);
  });

  it('坏一对只废一对（挂死对不饿死同批）：挂死对递延，其余照常判决', async () => {
    const { client } = fakeClient(okReply, { hangIds: ['x0|y0'] });
    const judge = createSystemOneConflictAdjudicator(client);
    const started = Date.now();
    const out = await judge.adjudicate(
      Array.from({ length: 4 }, (_, i) => dossier(`x${i}|y${i}`)),
      { timeoutMs: 3000 },
    );
    // 挂死对：封顶 2×3000/5=1200ms + grace 500ms 后递延；剩余 ~1300ms 够其余 3 对（stub 即回）
    expect(out[0].deferred).toBe(true);
    expect(out[0].reason).toContain('guard timeout');
    expect(out.slice(1).every((d) => !d.deferred && d.confidence === 0.9)).toBe(true);
    expect(Date.now() - started).toBeLessThan(4000);
  });

  it('预算尽的对保守递延（budget exhausted），已判的照常生效', async () => {
    // 对 0 瞬回判决；对 1 挂死吃掉剩余预算（封顶=剩余≈1200ms + grace 500ms 越过截止）
    // → 对 2 预算尽递延。已判生效 + 部分递延 → 不抛错（全败才抛）。
    const { client } = fakeClient(okReply, { hangIds: ['x1|y1'] });
    const judge = createSystemOneConflictAdjudicator(client);
    const out = await judge.adjudicate(
      Array.from({ length: 3 }, (_, i) => dossier(`x${i}|y${i}`)),
      { timeoutMs: 1200 },
    );
    expect(out[0].deferred).toBeUndefined(); // 已判的照常生效
    expect(out[0].confidence).toBeCloseTo(0.9);
    expect(out[1].deferred).toBe(true); // 挂死对：guard 递延
    expect(out[1].reason).toContain('guard timeout');
    expect(out[2].deferred).toBe(true); // 预算尽对：保守递延
    expect(out[2].reason).toContain('budget exhausted');
  });

  it('race 兜底（M4）：注入实现忽略超时挂死，消费侧有界返回（全败抛错带 guard 根因）', async () => {
    const { client } = fakeClient(() => ({}), { hang: true });
    const judge = createSystemOneConflictAdjudicator(client);
    const started = Date.now();
    await expect(
      judge.adjudicate([dossier('a|b')], { timeoutMs: 50 }),
    ).rejects.toThrow(/guard timeout/);
    // 有界返回：~timeoutMs + grace（500ms），远小于永久挂死
    expect(Date.now() - started).toBeLessThan(2000);
  });

  it('取消信号中止整轮（不合成递延）', async () => {
    const ac = new AbortController();
    const { client } = fakeClient(okReply, { hangIds: ['x0|y0'] });
    const judge = createSystemOneConflictAdjudicator(client);
    const promise = judge.adjudicate(
      Array.from({ length: 3 }, (_, i) => dossier(`x${i}|y${i}`)),
      { timeoutMs: 5000, signal: ac.signal },
    );
    ac.abort();
    await expect(promise).rejects.toThrow(/aborted/);
  });
  it('边界守卫补缺（评审 NIT n4）：Infinity 预算回落缺省、空档案集零请求、预置 abort 立即中止、超长错误截断', async () => {
    // Infinity → 落缺省预算（Number.isFinite 闸）
    const inf = fakeClient(okReply);
    await createSystemOneConflictAdjudicator(inf.client).adjudicate([dossier('a|b')], {
      timeoutMs: Infinity,
    });
    expect(inf.calls[0].opts?.timeoutMs).toBeLessThanOrEqual(CONFLICT_DECISION_DEFAULT_TIMEOUT_MS);

    // 空档案集 → 零请求、空返回（不抛「全败」）
    const empty = fakeClient(okReply);
    expect(await createSystemOneConflictAdjudicator(empty.client).adjudicate([])).toEqual([]);
    expect(empty.calls).toHaveLength(0);

    // 预置 aborted → 不发请求直接中止
    const ac = new AbortController();
    ac.abort();
    const pre = fakeClient(okReply);
    await expect(
      createSystemOneConflictAdjudicator(pre.client).adjudicate([dossier('a|b')], {
        signal: ac.signal,
      }),
    ).rejects.toThrow(/aborted/);
    expect(pre.calls).toHaveLength(0);

    // 超长错误消息在递延 reason 里截断（DEFERRED_REASON_MAX=200 + 固定文案）
    const long2 = {
      name: 'fake',
      async decide(_s: unknown, questions: Record<string, unknown>) {
        const id = Object.keys(questions)[0] ?? '';
        if (id === 'a|b') throw new Error('x'.repeat(500));
        return { answers: { [id]: choiceAnswer('ok', 0.9) } };
      },
    } as unknown as SystemOneClient;
    const mixed = await createSystemOneConflictAdjudicator(long2).adjudicate([
      dossier('a|b'),
      dossier('c|d'),
    ]);
    expect(mixed[0].deferred).toBe(true);
    // 超长错误截断到 200 字符（DEFERRED_REASON_MAX）：含恰好 200 连 x、不含 201
    expect(mixed[0].reason).toContain('x'.repeat(200));
    expect(mixed[0].reason).not.toContain('x'.repeat(201));
    expect(mixed[1].deferred).toBeUndefined(); // 同批好对不受超长错误影响
  });
});

describe('effectiveConflictVerdict（单源保守映射）', () => {
  it('ok 恒不变（无需阈值）；非 ok 按置信度与阈值裁', () => {
    expect(effectiveConflictVerdict('ok', 0.1, 0.8)).toBe('ok');
    expect(effectiveConflictVerdict('duplicate', 0.99, 0.8)).toBe('duplicate');
    expect(effectiveConflictVerdict('duplicate', 0.8, 0.8)).toBe('duplicate'); // 边界含等号
    expect(effectiveConflictVerdict('duplicate', 0.79, 0.8)).toBe('ok');
    expect(effectiveConflictVerdict('contradiction', NaN, 0.8)).toBe('ok');
    expect(effectiveConflictVerdict('contradiction', Infinity, 0.8)).toBe('ok');
    expect(CONFLICT_DECISION_DEFAULT_MIN_CONFIDENCE).toBeGreaterThan(0);
    expect(CONFLICT_DECISION_DEFAULT_MIN_CONFIDENCE).toBeLessThanOrEqual(1);
  });

  it('阈值非法回落缺省阈值（评审 M1：单源不 fail-open）', () => {
    // NaN 阈值下低置信仍被拦（若 fail-open 会放行 duplicate）
    expect(effectiveConflictVerdict('duplicate', 0.5, NaN)).toBe('ok');
    expect(effectiveConflictVerdict('duplicate', 0.5, -5)).toBe('ok');
    expect(effectiveConflictVerdict('duplicate', 0.5, 2)).toBe('ok');
    // 高置信仍放行（缺省 0.8 语义）
    expect(effectiveConflictVerdict('duplicate', 0.9, NaN)).toBe('duplicate');
  });
});
