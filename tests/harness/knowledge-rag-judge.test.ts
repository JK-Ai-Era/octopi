/**
 * RAG 后置判断（三段式把关）— KnowledgeRetriever.autoGround 判决→模式档
 *
 * 契约：judge 调档，score 分档管命中集资格（recall=hint 禁 inject 仍硬约束）；
 * judge 失败降级到 score 分档（warn + usedJudge 缺省）。
 */

import { describe, it, expect, afterEach, vi } from 'vitest';
import { mkdtemp, writeFile, mkdir, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { KnowledgeSourceStore } from '@octopi-agent/engine/harness/knowledge/source-store.js';
import { KnowledgeIngest } from '@octopi-agent/engine/harness/knowledge/ingest.js';
import { KnowledgeRetriever, isKnowledgeRuntimeWarn, type KnowledgeRuntimeWarn } from '@octopi-agent/engine/harness/knowledge/retriever.js';
import { handleKnowledgeReadHttp } from '@octopi-agent/engine/harness/knowledge/read-http.js';
import {
  GroundingAssembler,
  formatKnowledgeGroundingMessage,
} from '@octopi-agent/engine/harness/knowledge/grounding.js';
import type {
  RagJudge,
  RagJudgeOutcome,
} from '@octopi-agent/engine/harness/knowledge/rag-judge.js';

async function setup() {
  const root = await mkdtemp(join(tmpdir(), 'kn-judge-'));
  const store = await KnowledgeSourceStore.open({ dbPath: ':memory:' });
  const ingest = new KnowledgeIngest({ sourceStore: store });
  const dir = join(root, 'docs');
  await mkdir(dir, { recursive: true });
  await writeFile(join(dir, 'a.md'), '# a\n\nspecific compliance retention policy text\n', 'utf8');
  const src = store.register({
    kind: 'directory',
    location: dir,
    scopeRef: { level: 'global', key: 'global' },
    displayName: 'docs',
  });
  await ingest.ingestSource(src.id);
  await ingest.idle();
  return {
    store,
    ingest,
    root,
    cleanup: async () => {
      ingest.dispose();
      store.database.close();
      await rm(root, { recursive: true, force: true });
    },
  };
}

function stubJudge(
  outcome: RagJudgeOutcome | Error,
  calls: { count: number },
): RagJudge {
  return {
    name: 'stub',
    async judge() {
      calls.count += 1;
      if (outcome instanceof Error) throw outcome;
      return outcome;
    },
  };
}

describe('RAG 后置判断（judge 调档）', () => {
  let ctx: Awaited<ReturnType<typeof setup>>;

  afterEach(async () => {
    vi.restoreAllMocks();
    await ctx?.cleanup();
  });

  it('judge=answer 且 score 地板通过 → inject（usedJudge/judgeVerdict/judgeConfidence 齐全）', async () => {
    ctx = await setup();
    const calls = { count: 0 };
    const r = new KnowledgeRetriever({
      sourceStore: ctx.store,
      indexStore: ctx.ingest.indexStore,
      injectMinScore: 0.05,
      hintMinScore: 0.01,
      minCoverage: 0,
      ragJudgeProvider: stubJudge(
        { verdict: 'answer', confidence: 0.55, canAnswer: 0.9 },
        calls,
      ),
    });
    const d = await r.autoGround('compliance retention policy', { agentId: 'a1' });
    expect(calls.count).toBe(1);
    expect(d.mode).toBe('inject');
    expect(d.reason).toBe('inject_judge_answer');
    expect(d.usedJudge).toBe(true);
    expect(d.judgeVerdict).toBe('answer');
    expect(d.judgeConfidence).toBe(0.55);
    expect(d.hits.length).toBeGreaterThan(0);
  });

  it('judge=answer 但 score 地板未过 → 取 hintable 头部 rescue inject（理由如实注明）', async () => {
    ctx = await setup();
    const r = new KnowledgeRetriever({
      sourceStore: ctx.store,
      indexStore: ctx.ingest.indexStore,
      injectMinScore: 0.9, // 高地板：部分覆盖查询的分数过不了
      hintMinScore: 0.01,
      minCoverage: 0,
      ragJudgeProvider: stubJudge(
        { verdict: 'answer', confidence: 0.55, canAnswer: 0.9 },
        { count: 0 },
      ),
    });
    // 覆盖少数查询词 → 融合分低于 0.9（injectable 空），但 ≥0.01 可判
    const d = await r.autoGround('quantum banana unrelated compliance', { agentId: 'a1' });
    expect(d.mode).toBe('inject');
    expect(d.reason).toBe('inject_judge_answer_rescued');
    expect(d.usedJudge).toBe(true);
    expect(d.judgeVerdict).toBe('answer');
    expect(d.hits.length).toBeGreaterThan(0);
    expect(d.hits.length).toBeLessThanOrEqual(4); // maxChunks
    // rescue 注入集全部来自送审前缀（分数低于 scoreFloor 的 hintable 头部）
    for (const h of d.hits) {
      expect(h.score).toBeLessThan(0.9);
      expect(h.score).toBeGreaterThanOrEqual(0.01);
    }
  });

  it('recall=hint + injectable 为空：rescue 也被压制，reason 如实（hint_judge_answer 非压制）', async () => {
    ctx = await setup();
    const r = new KnowledgeRetriever({
      sourceStore: ctx.store,
      indexStore: ctx.ingest.indexStore,
      recall: 'hint',
      injectMinScore: 0.9,
      hintMinScore: 0.01,
      minCoverage: 0,
      ragJudgeProvider: stubJudge(
        { verdict: 'answer', confidence: 0.55, canAnswer: 0.9 },
        { count: 0 },
      ),
    });
    const d = await r.autoGround('quantum banana unrelated compliance', { agentId: 'a1' });
    expect(d.mode).toBe('hint');
    expect(d.reason).toBe('hint_judge_answer'); // 没有可压制的注入集，不得谎称 suppressed
    expect(d.usedJudge).toBe(true);
  });

  it('协议违例判决 → 同判降级 score 分档（不炸检索、不带坏判决注入）', async () => {
    ctx = await setup();
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    const r = new KnowledgeRetriever({
      sourceStore: ctx.store,
      indexStore: ctx.ingest.indexStore,
      injectMinScore: 0.05,
      hintMinScore: 0.01,
      minCoverage: 0,
      // 自定义端口返回越界判决：消费点兜底必须拦下
      ragJudgeProvider: stubJudge(
        { verdict: 'dance' as never, confidence: 0.5, canAnswer: 0.5 },
        { count: 0 },
      ),
    });
    const d = await r.autoGround('compliance retention policy', { agentId: 'a1' });
    expect(d.mode).toBe('inject');
    expect(d.reason).toBe('inject');
    expect(d.usedJudge).toBeUndefined();
    expect(warn).toHaveBeenCalledWith(
      expect.stringContaining('rag judge degraded to score floors: unexpected judge verdict'),
    );
  });

  it('judge=supplement → hint（材料相关但不足）', async () => {
    ctx = await setup();
    const r = new KnowledgeRetriever({
      sourceStore: ctx.store,
      indexStore: ctx.ingest.indexStore,
      injectMinScore: 0.05,
      hintMinScore: 0.01,
      minCoverage: 0,
      ragJudgeProvider: stubJudge(
        { verdict: 'supplement', confidence: 0.55, canAnswer: 0.3 },
        { count: 0 },
      ),
    });
    const d = await r.autoGround('compliance retention policy', { agentId: 'a1' });
    expect(d.mode).toBe('hint');
    expect(d.reason).toBe('hint_judge_supplement');
    expect(d.hint).toContain('相关的材料');
    expect(d.usedJudge).toBe(true);
  });

  it('judge=ask_user → none（材料不能答，交还对话）', async () => {
    ctx = await setup();
    const r = new KnowledgeRetriever({
      sourceStore: ctx.store,
      indexStore: ctx.ingest.indexStore,
      injectMinScore: 0.05,
      hintMinScore: 0.01,
      minCoverage: 0,
      ragJudgeProvider: stubJudge(
        { verdict: 'ask_user', confidence: 0.55, canAnswer: 0.1 },
        { count: 0 },
      ),
    });
    const d = await r.autoGround('compliance retention policy', { agentId: 'a1' });
    expect(d.mode).toBe('none');
    expect(d.reason).toBe('none_judge_ask_user');
    expect(d.usedJudge).toBe(true);
  });

  it('hard 约束不放行：recall=hint 时 judge=answer 仍 hint（hint_suppress_inject）', async () => {
    ctx = await setup();
    const r = new KnowledgeRetriever({
      sourceStore: ctx.store,
      indexStore: ctx.ingest.indexStore,
      recall: 'hint',
      injectMinScore: 0.05,
      hintMinScore: 0.01,
      minCoverage: 0,
      ragJudgeProvider: stubJudge(
        { verdict: 'answer', confidence: 0.55, canAnswer: 0.9 },
        { count: 0 },
      ),
    });
    const d = await r.autoGround('compliance retention policy', { agentId: 'a1' });
    expect(d.mode).toBe('hint');
    expect(d.reason).toBe('hint_suppress_inject');
    expect(d.usedJudge).toBe(true);
  });

  it('judge 失败 → 降级 score 分档（warn + usedJudge 缺省，检索不因把关失败）', async () => {
    ctx = await setup();
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    const r = new KnowledgeRetriever({
      sourceStore: ctx.store,
      indexStore: ctx.ingest.indexStore,
      injectMinScore: 0.05,
      hintMinScore: 0.01,
      minCoverage: 0,
      ragJudgeProvider: stubJudge(new Error('decision service down'), { count: 0 }),
    });
    const d = await r.autoGround('compliance retention policy', { agentId: 'a1' });
    expect(d.mode).toBe('inject'); // floor 既有行为
    expect(d.reason).toBe('inject');
    expect(d.usedJudge).toBeUndefined();
    expect(warn).toHaveBeenCalledWith(
      expect.stringContaining('rag judge degraded to score floors: decision service down'),
    );
  });

  it('运行期降级经注入 onWarn 上送（scope 契约；sink 替换后不再走 console）', async () => {
    ctx = await setup();
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    const received: KnowledgeRuntimeWarn[] = [];
    const r = new KnowledgeRetriever({
      sourceStore: ctx.store,
      indexStore: ctx.ingest.indexStore,
      injectMinScore: 0.05,
      hintMinScore: 0.01,
      minCoverage: 0,
      ragJudgeProvider: stubJudge(new Error('decision service down'), { count: 0 }),
      onWarn: (w) => received.push(w),
    });
    const d = await r.autoGround('compliance retention policy', { agentId: 'a1' });
    expect(d.mode).toBe('inject'); // 降级路径不受影响
    expect(received).toHaveLength(1);
    expect(received[0]!.scope).toBe('rag-judge');
    expect(received[0]!.message).toContain('rag judge degraded to score floors: decision service down');
    expect(isKnowledgeRuntimeWarn(received[0])).toBe(true);
    expect(warn).not.toHaveBeenCalled();
  });

  it('ragJudge=off（每调用覆盖）→ judge 不被调用，恒走 score 分档', async () => {
    ctx = await setup();
    const calls = { count: 0 };
    const r = new KnowledgeRetriever({
      sourceStore: ctx.store,
      indexStore: ctx.ingest.indexStore,
      injectMinScore: 0.05,
      hintMinScore: 0.01,
      minCoverage: 0,
      ragJudgeProvider: stubJudge(
        { verdict: 'ask_user', confidence: 0.55, canAnswer: 0.1 },
        calls,
      ),
    });
    const d = await r.autoGround('compliance retention policy', {
      agentId: 'a1',
      ragJudge: 'off',
    });
    expect(calls.count).toBe(0);
    expect(d.mode).toBe('inject');
    expect(d.usedJudge).toBeUndefined();
  });

  it('无候选（hint 地板以上为空）→ judge 不被调用，none/no_hit', async () => {
    ctx = await setup();
    const calls = { count: 0 };
    const r = new KnowledgeRetriever({
      sourceStore: ctx.store,
      indexStore: ctx.ingest.indexStore,
      injectMinScore: 0.05,
      hintMinScore: 0.01,
      minCoverage: 0,
      ragJudgeProvider: stubJudge(
        { verdict: 'answer', confidence: 0.55, canAnswer: 0.9 },
        calls,
      ),
    });
    const d = await r.autoGround('zzzz qqqq xxxx wwww', { agentId: 'a1' });
    expect(calls.count).toBe(0);
    expect(d.mode).toBe('none');
    expect(d.reason).toBe('no_hit');
    expect(d.usedJudge).toBeUndefined();
  });
});

describe('观测与纯读轨（独立评审补锚）', () => {
  const emptyDecision = {
    mode: 'none',
    hits: [],
    reason: 'no_hit',
    coverage: 1,
    scoreFloor: 0.72,
  };

  it('read-http /ground 转发 ragJudge/recall（回归锚：纯读路径不得吞参数）', async () => {
    const captured: Array<Record<string, unknown>> = [];
    const search = {
      async getPrincipal() {
        return { id: 'a1' };
      },
      async autoGround(q: Record<string, unknown>) {
        captured.push(q);
        return emptyDecision;
      },
    };
    const deps = { meta: search, search, tokens: [], autoRegisterPrincipals: false } as never;

    const call = async (query: string): Promise<string> => {
      const req = {
        method: 'GET',
        url: `/v1/principals/a1/ground?${query}`,
        headers: {},
      } as never;
      let body = '';
      const res = {
        writeHead() {},
        end(chunk?: unknown) {
          if (chunk) body = String(chunk);
        },
      } as never;
      const handled = await handleKnowledgeReadHttp(deps, req, res, {
        tenantId: 't1',
        gatewayId: 'g1',
      });
      expect(handled).toBe(true);
      return body;
    };

    const body = await call('q=compliance%20retention&recall=hint&ragJudge=off');
    expect(body).toContain('"ok":true');
    expect(captured[0]?.recall).toBe('hint');
    expect(captured[0]?.ragJudge).toBe('off');

    // 非法值不透传（与 http-app 同判）
    await call('q=x&ragJudge=weird');
    expect(captured[1]?.ragJudge).toBeUndefined();
  });

  it('GroundingPack 与合成消息 metadata 携带 judge 观测四字段', async () => {
    const port = {
      async autoGround() {
        return {
          mode: 'hint' as const,
          hits: [],
          hint: '存在与本问相关的材料（1 处）：a.md',
          reason: 'hint_judge_supplement',
          coverage: 1,
          scoreFloor: 0.5,
          usedJudge: true,
          judgeVerdict: 'supplement',
          judgeConfidence: 0.55,
          judgeCanAnswer: 0.3,
        };
      },
    };
    const asm = new GroundingAssembler({ retriever: port as never, skipIfUserTokensBelow: 0 });
    const pack = await asm.assemble({
      agentId: 'a1',
      sessionId: 's',
      messages: [
        { role: 'user', content: 'compliance retention policy document', timestamp: Date.now() },
      ],
    });
    expect(pack.usedJudge).toBe(true);
    expect(pack.judgeVerdict).toBe('supplement');
    expect(pack.judgeConfidence).toBe(0.55);
    expect(pack.judgeCanAnswer).toBe(0.3);
    const msg = formatKnowledgeGroundingMessage(pack);
    expect(msg?.metadata).toMatchObject({
      usedJudge: true,
      judgeVerdict: 'supplement',
      judgeConfidence: 0.55,
      judgeCanAnswer: 0.3,
    });
  });

  it('retriever.capabilities = 创建可用态（策略开关不算能力缺失）', () => {
    const bare = new KnowledgeRetriever({ sourceStore: {} as never, indexStore: {} as never });
    expect(bare.capabilities).toEqual({ rerank: false, ragJudge: false });

    const judge = stubJudge({ verdict: 'answer', confidence: 0.5, canAnswer: 0.5 }, { count: 0 });
    const wired = new KnowledgeRetriever({
      sourceStore: {} as never,
      indexStore: {} as never,
      rerankProvider: { name: 'r', async rerank() { return []; } } as never,
      ragJudgeProvider: judge,
    });
    expect(wired.capabilities).toEqual({ rerank: true, ragJudge: true });

    const off = new KnowledgeRetriever({
      sourceStore: {} as never,
      indexStore: {} as never,
      ragJudgeProvider: judge,
      ragJudge: 'off',
    });
    expect(off.capabilities.ragJudge).toBe(true);
  });
});

describe('isKnowledgeRuntimeWarn（进程/线程边界守卫）', () => {
  it('契约形状收、坏形状拒（消息是数据，不得崩消费者）', () => {
    expect(isKnowledgeRuntimeWarn({ scope: 'rerank', message: 'x' })).toBe(true);
    expect(isKnowledgeRuntimeWarn({ scope: 'rag-judge', message: '' })).toBe(true);
    expect(isKnowledgeRuntimeWarn({ scope: 'other', message: 'x' })).toBe(false);
    expect(isKnowledgeRuntimeWarn({ scope: 'rerank' })).toBe(false);
    expect(isKnowledgeRuntimeWarn(null)).toBe(false);
    expect(isKnowledgeRuntimeWarn('warn')).toBe(false);
    expect(isKnowledgeRuntimeWarn({ type: 'warn', warn: { scope: 'rerank', message: 'x' } })).toBe(false);
  });
});
