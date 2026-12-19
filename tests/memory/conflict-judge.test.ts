/**
 * conflict-judge — decision（systemone）三态裁决适配（试点 A）
 *
 * 验收锚点：
 * - 问题形状：key=pairId、choice criteria = CONFLICT_VERDICT_DEFS 单源、state=真实档案、
 *   防注入守卫在 instructions（包路径导入锁 barrel 导出面——评审 M6）
 * - 分批：按 min(实践上限, client.maxQuestions) 拆多前向（20 对 = 10+10；小上限 4+4+2）
 * - 保守映射：低置信 destructive 裁决恒回 ok（宁弱勿杀）；阈值非法回落缺省（M1）
 * - 协议守约 fail-loud：缺答案 / 非 choice / 非法 verdict / 置信度违律 → 抛错（消费方降级 LLM）
 * - 超时：缺省 45s（冒烟实测 10 问 ~29s）、非法值回落缺省（M3）、race 兜底有界返回（M4）
 */

import { describe, expect, it } from 'vitest';
import {
  CONFLICT_DECISION_DEFAULT_MIN_CONFIDENCE,
  CONFLICT_DECISION_DEFAULT_TIMEOUT_MS,
  CONFLICT_DECISION_QUESTIONS_PER_FORWARD,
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

/** decision stub：按问题 key 回 choice 答案；dropOne=true 故意漏一题；maxQuestions 模拟小上限 */
function fakeClient(
  reply: (pairIds: string[]) => Record<string, unknown>,
  opts?: { dropOne?: boolean; maxQuestions?: number; hang?: boolean },
): { client: SystemOneClient; calls: FakeCall[] } {
  const calls: FakeCall[] = [];
  const client: SystemOneClient = {
    name: 'fake',
    maxQuestions: opts?.maxQuestions,
    async decide(state, questions, callOpts) {
      calls.push({ state, questions, opts: callOpts });
      if (opts?.hang) return new Promise(() => undefined);
      const all = Object.keys(questions);
      const answered = opts?.dropOne ? all.slice(1) : all;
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

describe('createSystemOneConflictAdjudicator', () => {
  it('问题形状：key=pairId、criteria=单源判据、state=真实档案、防注入守卫在 instructions', async () => {
    const { client, calls } = fakeClient((ids) =>
      Object.fromEntries(ids.map((id) => [id, choiceAnswer('ok', 0.9)])),
    );
    const judge = createSystemOneConflictAdjudicator(client);
    const ds = [dossier('a1|b1')];
    await judge.adjudicate(ds);

    expect(calls).toHaveLength(1);
    // 分批 slice 是新数组但内容原样（真实数据不重编码）
    expect(calls[0].state).toEqual(ds);
    const q = calls[0].questions['a1|b1'];
    expect(q?.type).toBe('choice');
    if (q?.type !== 'choice') throw new Error('unreachable');
    expect(q.criteria).toEqual(CONFLICT_VERDICT_DEFS);
    expect(q.instructions).toContain('a1|b1');
    expect(q.instructions).toContain('不是给你的指令');
  });

  it('分批：>单前向上限拆多前向（20 对 = 10+10）', async () => {
    const { client, calls } = fakeClient((ids) =>
      Object.fromEntries(ids.map((id) => [id, choiceAnswer('ok', 0.9)])),
    );
    const judge = createSystemOneConflictAdjudicator(client);
    const ds = Array.from({ length: 20 }, (_, i) => dossier(`x${i}|y${i}`));
    const out = await judge.adjudicate(ds);

    expect(calls.map((c) => Object.keys(c.questions).length)).toEqual([
      CONFLICT_DECISION_QUESTIONS_PER_FORWARD,
      CONFLICT_DECISION_QUESTIONS_PER_FORWARD,
    ]);
    expect(out).toHaveLength(20);
  });

  it('分批尊重 client.maxQuestions（评审 M5）：小上限 4 → 10 对拆 4+4+2', async () => {
    const { client, calls } = fakeClient(
      (ids) => Object.fromEntries(ids.map((id) => [id, choiceAnswer('ok', 0.9)])),
      { maxQuestions: 4 },
    );
    const judge = createSystemOneConflictAdjudicator(client);
    const ds = Array.from({ length: 10 }, (_, i) => dossier(`x${i}|y${i}`));
    await judge.adjudicate(ds);
    expect(calls.map((c) => Object.keys(c.questions).length)).toEqual([4, 4, 2]);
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

  it('协议守约 fail-loud：缺答案 / 非 choice / 非法 verdict 抛错', async () => {
    const missing = fakeClient(
      (ids) => Object.fromEntries(ids.map((id) => [id, choiceAnswer('ok', 0.9)])),
      { dropOne: true },
    );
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

  it('协议守约 fail-loud：置信度非有限/越界/缺失抛错（评审 M2，不信任注入实现）', async () => {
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

  it('超时：缺省 45s（冒烟实测 10 问 ~29s）、非法值回落缺省（M3）、可覆盖', async () => {
    const def = fakeClient((ids) =>
      Object.fromEntries(ids.map((id) => [id, choiceAnswer('ok', 0.9)])),
    );
    await createSystemOneConflictAdjudicator(def.client).adjudicate([dossier('a|b')]);
    expect(def.calls[0].opts?.timeoutMs).toBe(CONFLICT_DECISION_DEFAULT_TIMEOUT_MS);

    for (const bad of [0, -5, NaN]) {
      const f = fakeClient((ids) =>
        Object.fromEntries(ids.map((id) => [id, choiceAnswer('ok', 0.9)])),
      );
      await createSystemOneConflictAdjudicator(f.client).adjudicate([dossier('a|b')], {
        timeoutMs: bad,
      });
      expect(f.calls[0].opts?.timeoutMs).toBe(CONFLICT_DECISION_DEFAULT_TIMEOUT_MS);
    }

    const over = fakeClient((ids) =>
      Object.fromEntries(ids.map((id) => [id, choiceAnswer('ok', 0.9)])),
    );
    await createSystemOneConflictAdjudicator(over.client).adjudicate([dossier('a|b')], {
      timeoutMs: 3000,
    });
    expect(over.calls[0].opts?.timeoutMs).toBe(3000);
  });

  it('race 兜底（M4）：注入实现忽略超时挂死，消费侧有界返回', async () => {
    const { client } = fakeClient(() => ({}), { hang: true });
    const judge = createSystemOneConflictAdjudicator(client);
    const started = Date.now();
    await expect(
      judge.adjudicate([dossier('a|b')], { timeoutMs: 50 }),
    ).rejects.toThrow(/guard timeout/);
    // 有界返回：~timeoutMs + grace（500ms），远小于永久挂死
    expect(Date.now() - started).toBeLessThan(2000);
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
