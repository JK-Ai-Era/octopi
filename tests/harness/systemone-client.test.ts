/**
 * SystemOneClient — 协议请求形状、前置校验与全量概率结构解析
 *
 * 核心不变量：
 * 1. 请求 {state, questions}，model 可选；协议单一无方言（差异全在 path/headers 透传）
 * 2. 前置校验 fail-fast：问题数上限、choice 2–255、score 2–10、instructions 非空
 * 3. 全量概率结构原样保留（probabilities/confidence/legend 不重算不归一）
 * 4. 协议原子性：缺任一答案 = 协议违例，抛错（不补不猜）
 * 5. 鉴权语义与 rerank 同源（buildAuthHeaders）：apiKey "" = 不发；apiKeyHeader "" = 强制不发
 */

import { describe, it, expect, afterEach, vi } from 'vitest';
import {
  createSystemOneClient,
  validateSystemOneQuestions,
  type SystemOneQuestion,
} from '@octopi-agent/engine/harness/capabilities/model-clients/systemone.js';

interface CapturedCall {
  url: string;
  headers: Record<string, string>;
  body: Record<string, unknown>;
}

function stubFetch(response: { payload?: unknown; raw?: string; status?: number }): {
  calls: CapturedCall[];
} {
  const calls: CapturedCall[] = [];
  vi.stubGlobal(
    'fetch',
    vi.fn(async (url: string, init: RequestInit) => {
      calls.push({
        url,
        headers: (init.headers ?? {}) as Record<string, string>,
        body: JSON.parse(String(init.body)) as Record<string, unknown>,
      });
      return {
        ok: (response.status ?? 200) < 400,
        status: response.status ?? 200,
        statusText: 'OK',
        text: async () => response.raw ?? JSON.stringify(response.payload ?? {}),
      } as unknown as Response;
    }),
  );
  return { calls };
}

afterEach(() => {
  vi.unstubAllGlobals();
});

const QUESTIONS: Record<string, SystemOneQuestion> = {
  urgency: { type: 'noul', instructions: '这条信息是否表达紧急性？' },
  topic: {
    type: 'choice',
    instructions: '属于哪个主题？',
    criteria: { system: '系统运维', cooking: '烹饪' },
  },
};

describe('SystemOne 请求形状', () => {
  it('{state, questions, model} + Bearer 鉴权 + 平台头透传', async () => {
    const { calls } = stubFetch({
      payload: {
        model: 'active-decision-model',
        answers: {
          urgency: { type: 'noul', noul: 0.145 },
          topic: {
            type: 'choice',
            choice: 'system',
            probabilities: { system: 0.9987, cooking: 0.0013 },
            confidence: 0.9975,
          },
        },
        usage: { input_tokens: 224, output_tokens: 0 },
      },
    });
    const client = createSystemOneClient({
      baseUrl: 'http://127.0.0.1:18380',
      model: 'active-decision-model',
      apiKey: 'sk-test',
      headers: { 'ark-beta-systemone-api': 'true' },
    });
    const result = await client.decide('磁盘使用率 95%，服务响应超时', QUESTIONS);

    expect(calls).toHaveLength(1);
    expect(calls[0]!.url).toBe('http://127.0.0.1:18380/v1/systemone');
    expect(calls[0]!.headers.Authorization).toBe('Bearer sk-test');
    expect(calls[0]!.headers['ark-beta-systemone-api']).toBe('true');
    expect(calls[0]!.body.model).toBe('active-decision-model');
    expect(calls[0]!.body.state).toBe('磁盘使用率 95%，服务响应超时');
    expect(Object.keys(calls[0]!.body.questions as object)).toEqual(['urgency', 'topic']);

    // 全量概率结构原样保留
    expect(result.model).toBe('active-decision-model');
    expect(result.answers.urgency).toEqual({ type: 'noul', noul: 0.145 });
    expect(result.answers.topic).toEqual({
      type: 'choice',
      choice: 'system',
      probabilities: { system: 0.9987, cooking: 0.0013 },
      confidence: 0.9975,
    });
    expect(result.usage).toEqual({ input_tokens: 224, output_tokens: 0 });
  });

  it('显式 path 覆盖缺省（百炼 compatible-mode）；opts.model 覆盖配置模型', async () => {
    const { calls } = stubFetch({
      payload: { answers: { urgency: { type: 'noul', noul: 0.5 } } },
    });
    const client = createSystemOneClient({
      baseUrl: 'https://ws.cn-beijing.maas.aliyuncs.com',
      path: '/compatible-mode/v1/systemone',
      model: 'decision-model',
    });
    await client.decide({ disk: '95%' }, { urgency: { type: 'noul', instructions: '紧急？' } }, {
      model: 'override-model',
    });
    expect(calls[0]!.url).toBe('https://ws.cn-beijing.maas.aliyuncs.com/compatible-mode/v1/systemone');
    expect(calls[0]!.body.model).toBe('override-model');
  });

  it('score 答案保留 legend/probabilities/confidence 全量结构（实测对象形）', async () => {
    stubFetch({
      payload: {
        answers: {
          severity: {
            type: 'score',
            score: 1.9776,
            probabilities: { '0': 0.0007, '1': 0.0209, '2': 0.9783 },
            legend: { '0': '不紧急', '1': '一般', '2': '紧急' },
            confidence: 0.9664,
          },
        },
      },
    });
    const client = createSystemOneClient({ baseUrl: 'http://x', model: 'm' });
    const result = await client.decide('s', {
      severity: {
        type: 'score',
        instructions: '紧急程度？',
        criteria: ['不紧急', '一般', '紧急'],
      },
    });
    expect(result.answers.severity).toEqual({
      type: 'score',
      score: 1.9776,
      probabilities: { '0': 0.0007, '1': 0.0209, '2': 0.9783 },
      legend: { '0': '不紧急', '1': '一般', '2': '紧急' },
      confidence: 0.9664,
    });
  });

  it('score 概率为数组形态同样接受（原样保留）', async () => {
    stubFetch({
      payload: {
        answers: {
          severity: {
            type: 'score',
            score: 1,
            probabilities: [0.2, 0.8],
            legend: ['低', '高'],
            confidence: 0.6,
          },
        },
      },
    });
    const client = createSystemOneClient({ baseUrl: 'http://x', model: 'm' });
    const result = await client.decide('s', {
      severity: { type: 'score', instructions: '程度？', criteria: ['低', '高'] },
    });
    expect(result.answers.severity).toEqual({
      type: 'score',
      score: 1,
      probabilities: [0.2, 0.8],
      legend: ['低', '高'],
      confidence: 0.6,
    });
  });
});

describe('前置校验 fail-fast（不发请求）', () => {
  it('空问题 / 超限 / 非法形状抛错', () => {
    expect(() => validateSystemOneQuestions({}, 16)).toThrow(/must not be empty/);
    expect(() =>
      validateSystemOneQuestions(
        { a: { type: 'noul', instructions: 'x' }, b: { type: 'noul', instructions: 'y' } },
        1,
      ),
    ).toThrow(/exceeds limit 1/);
    expect(() =>
      validateSystemOneQuestions(
        { q: { type: 'choice', instructions: 'x', criteria: { only: '一项不够' } } },
        16,
      ),
    ).toThrow(/2\.\.255/);
    expect(() =>
      validateSystemOneQuestions(
        { q: { type: 'score', instructions: 'x', criteria: ['a', 'b', 'c', 'd', 'e', 'f', 'g', 'h', 'i', 'j', 'k'] } },
        16,
      ),
    ).toThrow(/2\.\.10/);
    expect(() =>
      validateSystemOneQuestions({ q: { type: 'noul', instructions: '  ' } }, 16),
    ).toThrow(/instructions/);
    expect(() =>
      validateSystemOneQuestions({ q: { type: 'weird', instructions: 'x' } as never }, 16),
    ).toThrow(/unknown type/);
  });

  it('decide 拒绝空 state；构造期 maxQuestions 越界 fail-loud', async () => {
    const client = createSystemOneClient({ baseUrl: 'http://x', model: 'm' });
    await expect(client.decide('', { q: { type: 'noul', instructions: 'x' } })).rejects.toThrow(
      /state/,
    );
    expect(() =>
      createSystemOneClient({ baseUrl: 'http://x', model: 'm', maxQuestions: 33 }),
    ).toThrow(/maxQuestions/);
    expect(() =>
      createSystemOneClient({ baseUrl: 'http://x', model: 'm', maxQuestions: 0 }),
    ).toThrow(/maxQuestions/);
    expect(() => createSystemOneClient({ model: 'm' })).toThrow(/baseUrl/);
  });
});

describe('响应解析契约', () => {
  it('缺答案（协议原子性违例）→ 抛错，不补不猜', async () => {
    stubFetch({ payload: { answers: { urgency: { type: 'noul', noul: 0.5 } } } });
    const client = createSystemOneClient({ baseUrl: 'http://x', model: 'm' });
    await expect(client.decide('s', QUESTIONS)).rejects.toThrow(/missing answer for question "topic"/);
  });

  it('答案 type 与发问不一致 / 非法概率 / 缺 confidence → 抛错', async () => {
    stubFetch({
      payload: {
        answers: {
          urgency: { type: 'choice', noul: 0.5 },
          topic: { type: 'choice', choice: 'system', probabilities: { system: 0.9, cooking: 0.1 }, confidence: 0.8 },
        },
      },
    });
    const client = createSystemOneClient({ baseUrl: 'http://x', model: 'm' });
    await expect(client.decide('s', QUESTIONS)).rejects.toThrow(/type "choice" but question is "noul"/);

    stubFetch({
      payload: {
        answers: {
          urgency: { type: 'noul', noul: 0.5 },
          topic: { type: 'choice', choice: 'system', probabilities: { system: 1.5 }, confidence: 0.8 },
        },
      },
    });
    await expect(client.decide('s', QUESTIONS)).rejects.toThrow(/invalid probability/);

    stubFetch({
      payload: {
        answers: {
          urgency: { type: 'noul', noul: 0.5 },
          topic: { type: 'choice', choice: 'system', probabilities: { system: 0.9, cooking: 0.1 } },
        },
      },
    });
    await expect(client.decide('s', QUESTIONS)).rejects.toThrow(/invalid confidence/);
  });

  it('非 2xx / 非法 JSON fail-loud；错误信息带状态与体摘录', async () => {
    stubFetch({ status: 404, raw: 'no such route' });
    const client = createSystemOneClient({ baseUrl: 'http://x', model: 'm' });
    await expect(client.decide('s', { q: { type: 'noul', instructions: 'x' } })).rejects.toThrow(
      /SystemOne request failed: 404/,
    );

    stubFetch({ raw: 'not-json' });
    await expect(client.decide('s', { q: { type: 'noul', instructions: 'x' } })).rejects.toThrow(
      /not valid JSON/,
    );
  });
});

describe('鉴权语义（与 rerank 同源）', () => {
  it('apiKey 空 = 不发鉴权头；apiKeyHeader "" = 强制不发', async () => {
    const { calls } = stubFetch({
      payload: { answers: { q: { type: 'noul', noul: 0.5 } } },
    });
    const q = { q: { type: 'noul' as const, instructions: 'x' } };

    const noKey = createSystemOneClient({ baseUrl: 'http://x', model: 'm' });
    await noKey.decide('s', q);
    expect(calls[0]!.headers.Authorization).toBeUndefined();

    const explicitOff = createSystemOneClient({
      baseUrl: 'http://x',
      model: 'm',
      apiKey: 'sk-1',
      apiKeyHeader: '',
    });
    await explicitOff.decide('s', q);
    expect(calls[1]!.headers.Authorization).toBeUndefined();

    const customHeader = createSystemOneClient({
      baseUrl: 'http://x',
      model: 'm',
      apiKey: 'sk-2',
      apiKeyHeader: 'X-Api-Key',
    });
    await customHeader.decide('s', q);
    expect(calls[2]!.headers['X-Api-Key']).toBe('sk-2');
    expect(calls[2]!.headers.Authorization).toBeUndefined();
  });
});

describe('校验/鉴权补强（评审缺口锚）', () => {
  it('前置校验走 decide 路径确实零网络请求', async () => {
    const { calls } = stubFetch({
      payload: {
        answers: {
          a: { type: 'noul', noul: 0.5 },
          b: { type: 'noul', noul: 0.5 },
        },
      },
    });
    const client = createSystemOneClient({ baseUrl: 'http://x', model: 'm' });
    // 两题在限内：正常走 decide（恰 1 次网络请求）
    await expect(
      client.decide('s', {
        a: { type: 'noul', instructions: 'x' },
        b: { type: 'noul', instructions: 'y' },
      }),
    ).resolves.toBeDefined();
    expect(calls).toHaveLength(1);

    // 超限：前置校验拦截，零网络请求
    const limited = createSystemOneClient({ baseUrl: 'http://x', model: 'm', maxQuestions: 1 });
    await expect(
      limited.decide('s', {
        a: { type: 'noul', instructions: 'x' },
        b: { type: 'noul', instructions: 'y' },
      }),
    ).rejects.toThrow(/exceeds limit/);
    expect(calls).toHaveLength(1);
  });

  it('显式 apiKey ""（无 provider）= 强制无鉴权；显式 apiKeyPrefix 生效', async () => {
    const { calls } = stubFetch({
      payload: { answers: { q: { type: 'noul', noul: 0.5 } } },
    });
    const q = { q: { type: 'noul' as const, instructions: 'x' } };

    const noAuth = createSystemOneClient({ baseUrl: 'http://x', model: 'm', apiKey: '' });
    await noAuth.decide('s', q);
    expect(calls[0]!.headers.Authorization).toBeUndefined();

    const customPrefix = createSystemOneClient({
      baseUrl: 'http://x',
      model: 'm',
      apiKey: 'tok',
      apiKeyPrefix: 'Token ',
    });
    await customPrefix.decide('s', q);
    expect(calls[1]!.headers.Authorization).toBe('Token tok');

    const barePrefix = createSystemOneClient({
      baseUrl: 'http://x',
      model: 'm',
      apiKey: 'tok2',
      apiKeyPrefix: '',
      apiKeyHeader: 'X-Key',
    });
    await barePrefix.decide('s', q);
    expect(calls[2]!.headers['X-Key']).toBe('tok2');
  });

  it('opts.timeoutMs 负数 fail-loud（不交给 AbortSignal 抛 RangeError）', async () => {
    const { calls } = stubFetch({
      payload: { answers: { q: { type: 'noul', noul: 0.5 } } },
    });
    const client = createSystemOneClient({ baseUrl: 'http://x', model: 'm' });
    await expect(
      client.decide('s', { q: { type: 'noul', instructions: 'x' } }, { timeoutMs: -1 }),
    ).rejects.toThrow(/timeoutMs/);
    expect(calls).toHaveLength(0);
  });
});
