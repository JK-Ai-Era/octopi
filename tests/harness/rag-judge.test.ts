/**
 * RagJudge — createSystemOneRagJudge：请求形状 / 判决映射 / 守约校验
 */

import { describe, it, expect } from 'vitest';
import {
  createSystemOneRagJudge,
  tryCreateRagJudgeFromModels,
  RAG_JUDGE_QUESTIONS,
  RAG_JUDGE_DEFAULT_MAX_CANDIDATES,
  RAG_JUDGE_DEFAULT_BUDGET_MS,
} from '@octopi-agent/engine/harness/knowledge/rag-judge.js';
import type {
  SystemOneClient,
  SystemOneResult,
} from '@octopi-agent/engine/harness/capabilities/model-clients/systemone.js';

interface Capture {
  state?: unknown;
  questions?: unknown;
  opts?: { timeoutMs?: number };
}

function fakeClient(
  answers: SystemOneResult['answers'],
  capture?: Capture,
): SystemOneClient {
  return {
    name: 'fake',
    async decide(state, questions, opts) {
      if (capture) {
        capture.state = state;
        capture.questions = questions;
        capture.opts = opts;
      }
      return { answers };
    },
  };
}

const CHOICE_ANSWER = {
  type: 'choice',
  choice: 'answer',
  probabilities: { answer: 0.7, supplement: 0.2, ask_user: 0.1 },
  confidence: 0.55,
} as const;

describe('createSystemOneRagJudge', () => {
  it('请求形状：state=真实数据（问题+候选节选），固定两问（noul can_answer + choice next_action）', async () => {
    const capture: Capture = {};
    const judge = createSystemOneRagJudge(
      fakeClient(
        {
          can_answer: { type: 'noul', noul: 0.8 },
          next_action: CHOICE_ANSWER,
        },
        capture,
      ),
    );

    await judge.judge({
      query: '合规数据保留策略是什么',
      candidates: [
        { path: 'docs/a.md', startLine: 3, endLine: 9, text: '日志保留 180 天。' },
      ],
    });

    const state = capture.state as Record<string, unknown>;
    expect(state.question).toBe('合规数据保留策略是什么');
    expect(state.candidates).toEqual([
      { source: 'docs/a.md:3-9', excerpt: '日志保留 180 天。' },
    ]);
    const questions = capture.questions as Record<string, { type: string; criteria?: unknown }>;
    expect(questions.can_answer?.type).toBe('noul');
    expect(questions.next_action?.type).toBe('choice');
    expect(Object.keys((questions.next_action?.criteria ?? {}) as object).sort()).toEqual([
      'answer',
      'ask_user',
      'supplement',
    ]);
    expect(RAG_JUDGE_QUESTIONS.next_action?.type).toBe('choice');
  });

  it('输入负载有界：候选条数/节选/query 均截断；无行号的 source 不带区间', async () => {
    const capture: Capture = {};
    const judge = createSystemOneRagJudge(
      fakeClient(
        {
          can_answer: { type: 'noul', noul: 0.5 },
          next_action: CHOICE_ANSWER,
        },
        capture,
      ),
      { maxCandidates: 2, maxCharsPerCandidate: 5, maxQueryChars: 4 },
    );

    await judge.judge({
      query: '一二三四五六七八',
      candidates: [
        { path: 'a', text: '1234567890' },
        { path: 'b', text: 'x' },
        { path: 'c', text: 'y' },
      ],
    });

    const state = capture.state as { question: string; candidates: { source: string; excerpt: string }[] };
    expect(state.question).toBe('一二三四');
    expect(state.candidates).toEqual([
      { source: 'a', excerpt: '12345' },
      { source: 'b', excerpt: 'x' },
    ]);
  });

  it('判决映射：next_action 胜出项 → verdict；confidence/canAnswer 原样透出', async () => {
    for (const [choice, verdict] of [
      ['answer', 'answer'],
      ['supplement', 'supplement'],
      ['ask_user', 'ask_user'],
    ] as const) {
      const judge = createSystemOneRagJudge(
        fakeClient({
          can_answer: { type: 'noul', noul: 0.42 },
          next_action: {
            type: 'choice',
            choice,
            probabilities: { [choice]: 1 },
            confidence: 0.31,
          },
        }),
      );
      const out = await judge.judge({ query: 'q', candidates: [{ path: 'p', text: 't' }] });
      expect(out).toEqual({ verdict, confidence: 0.31, canAnswer: 0.42 });
    }
  });

  it('协议违例上抛（消费点降级）：缺答案/形状错/胜出项越界', async () => {
    const cases: SystemOneResult['answers'][] = [
      // 缺 next_action（协议原子性在客户端已拦，这里防自建客户端漏检）
      { can_answer: { type: 'noul', noul: 1 } },
      // next_action 形状错
      {
        can_answer: { type: 'noul', noul: 1 },
        next_action: { type: 'noul', noul: 1 },
      },
      // 胜出项越界
      {
        can_answer: { type: 'noul', noul: 1 },
        next_action: {
          type: 'choice',
          choice: 'dance',
          probabilities: { dance: 1 },
          confidence: 1,
        },
      },
      // 缺 can_answer
      { next_action: CHOICE_ANSWER },
    ];
    for (const answers of cases) {
      const judge = createSystemOneRagJudge(fakeClient(answers));
      await expect(
        judge.judge({ query: 'q', candidates: [{ path: 'p', text: 't' }] }),
      ).rejects.toThrow(/rag-judge protocol violation/);
    }
  });

  it('客户端拒绝原样上抛（调用失败 ≠ 违例，都由消费点降级）', async () => {
    const judge = createSystemOneRagJudge({
      name: 'boom',
      async decide() {
        throw new Error('network down');
      },
    });
    await expect(
      judge.judge({ query: 'q', candidates: [{ path: 'p', text: 't' }] }),
    ).rejects.toThrow('network down');
  });
});

describe('createSystemOneRagJudge — 数值守约与默认负载帽', () => {
  it('confidence/noul 非数或越界 → protocol violation 上抛（坏数值不进观测面）', async () => {
    const cases: SystemOneResult['answers'][] = [
      {
        can_answer: { type: 'noul', noul: 1.5 },
        next_action: CHOICE_ANSWER,
      },
      {
        can_answer: { type: 'noul', noul: Number.NaN },
        next_action: CHOICE_ANSWER,
      },
      {
        can_answer: { type: 'noul', noul: 0.5 },
        next_action: {
          type: 'choice',
          choice: 'answer',
          probabilities: { answer: 1 },
          confidence: Number.POSITIVE_INFINITY,
        },
      },
    ];
    for (const answers of cases) {
      const judge = createSystemOneRagJudge(fakeClient(answers));
      await expect(
        judge.judge({ query: 'q', candidates: [{ path: 'p', text: 't' }] }),
      ).rejects.toThrow(/rag-judge protocol violation/);
    }
  });

  it('默认负载帽单源：RAG_JUDGE_DEFAULT_MAX_CANDIDATES=6，缺省即截 6 条', async () => {
    expect(RAG_JUDGE_DEFAULT_MAX_CANDIDATES).toBe(6);
    const capture: Capture = {};
    const judge = createSystemOneRagJudge(
      fakeClient(
        {
          can_answer: { type: 'noul', noul: 0.5 },
          next_action: CHOICE_ANSWER,
        },
        capture,
      ),
    );
    await judge.judge({
      query: 'q',
      candidates: Array.from({ length: 8 }, (_, i) => ({ path: `p${i}`, text: `t${i}` })),
    });
    const state = capture.state as { candidates: unknown[] };
    expect(state.candidates).toHaveLength(6);
  });

  it('瘦身默认帽（2026-12-19 定标）：query 截 500、节选截 200', async () => {
    const capture: Capture = {};
    const judge = createSystemOneRagJudge(
      fakeClient(
        { can_answer: { type: 'noul', noul: 0.5 }, next_action: CHOICE_ANSWER },
        capture,
      ),
    );
    await judge.judge({
      query: '问'.repeat(2000),
      candidates: [{ path: 'p', text: '材'.repeat(1000) }],
    });
    const state = capture.state as { question: string; candidates: { excerpt: string }[] };
    expect(state.question).toHaveLength(500);
    expect(state.candidates[0].excerpt).toHaveLength(200);
  });

  it('判决预算（B）：缺省 10s 透传 timeoutMs；自定义生效；非法回落缺省（评审口径）', async () => {
    const answers: SystemOneResult['answers'] = {
      can_answer: { type: 'noul', noul: 0.5 },
      next_action: CHOICE_ANSWER,
    };
    const c1: Capture = {};
    await createSystemOneRagJudge(fakeClient(answers, c1)).judge({
      query: 'q',
      candidates: [{ path: 'p', text: 't' }],
    });
    expect(c1.opts?.timeoutMs).toBe(RAG_JUDGE_DEFAULT_BUDGET_MS);
    // 与只读预算单源派生：12s − 4s 余量（检索/精排/传输）
    expect(RAG_JUDGE_DEFAULT_BUDGET_MS).toBe(8_000);

    const c2: Capture = {};
    await createSystemOneRagJudge(fakeClient(answers, c2), { budgetMs: 3000 }).judge({
      query: 'q',
      candidates: [{ path: 'p', text: 't' }],
    });
    expect(c2.opts?.timeoutMs).toBe(3000);

    for (const bad of [0, NaN, -5, Number.POSITIVE_INFINITY, '3000', null]) {
      const c3: Capture = {};
      await createSystemOneRagJudge(fakeClient(answers, c3), {
        budgetMs: bad as unknown as number,
      }).judge({
        query: 'q',
        candidates: [{ path: 'p', text: 't' }],
      });
      expect(c3.opts?.timeoutMs).toBe(8_000);
    }
  });

  it('判决超时（B）原样上抛（消费点降级 score 分档由 knowledge-rag-judge 测试锁定）', async () => {
    const judge = createSystemOneRagJudge({
      name: 'slow',
      async decide(_s, _q, opts) {
        throw new Error(`aborted after ${String(opts?.timeoutMs)}ms`);
      },
    });
    await expect(
      judge.judge({ query: 'q', candidates: [{ path: 'p', text: 't' }] }),
    ).rejects.toThrow(/aborted after 8000ms/);
  });
});

describe('tryCreateRagJudgeFromModels（boot 单源工厂）', () => {
  it('未配置 → null 不告警；配置损坏（缺 baseUrl）→ null + onWarn 显式降级', () => {
    const warns: string[] = [];
    const onWarn = (m: string) => warns.push(m);

    expect(tryCreateRagJudgeFromModels(undefined, onWarn)).toBeNull();
    expect(tryCreateRagJudgeFromModels({} as never, onWarn)).toBeNull();
    expect(warns).toHaveLength(0);

    // hasDecisionClue 命中（有 model）但缺 baseUrl → 创建期 fail-loud 被 tryCreate 吞并告警
    const broken = tryCreateRagJudgeFromModels(
      { decision: { model: 'm' } } as never,
      onWarn,
    );
    expect(broken).toBeNull();
    expect(warns.some((w) => w.includes('[decision] systemone client disabled'))).toBe(true);

    // 配置齐全 → judge 可用（name 带前缀）
    const ok = tryCreateRagJudgeFromModels(
      { decision: { model: 'm', baseUrl: 'http://127.0.0.1:1' } } as never,
      onWarn,
    );
    expect(ok?.name).toContain('systemone-rag-judge');
  });
});
