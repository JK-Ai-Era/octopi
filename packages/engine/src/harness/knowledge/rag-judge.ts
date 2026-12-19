/**
 * RagJudge — RAG 后置判断（三段式把关：向量粗排 → 重排 → 决策把关）
 *
 * 检索/重排产出候选后，以决策模型（/v1/systemone）单次前向做「能否回答/下一步
 * 动作」的快速语义裁决，替代纯分数分档。消费点（KnowledgeRetriever.autoGround）
 * 按判决映射 grounding 模式档：answer→inject、supplement→hint、ask_user→none。
 *
 * 降级契约：本模块只负责一次判断；调用失败向上抛，由消费点降级到 score 分档
 * （warn + usedJudge=false），检索不因把关失败。
 *
 * @module harness/knowledge/rag-judge
 */

import type {
  SystemOneClient,
  SystemOneQuestion,
  SystemOneState,
} from '../capabilities/model-clients/systemone.js';
import { tryCreateSystemOneClientFromModels } from '../capabilities/model-clients/systemone-from-models.js';
import { KNOWLEDGE_DEFAULT_READ_TIMEOUT_MS } from './client.js';
import type { ModelsConfig } from '../../config.js';

/** 判决动作（next_action 胜出项） */
export type RagJudgeVerdict = 'answer' | 'supplement' | 'ask_user';

/** 一次把关的输入：用户问题 + 重排后的候选材料 */
export interface RagJudgeInput {
  query: string;
  candidates: RagJudgeCandidate[];
}

export interface RagJudgeCandidate {
  path: string;
  startLine?: number;
  endLine?: number;
  text: string;
}

/** 判决结果（用于观测与映射；不重算概率） */
export interface RagJudgeOutcome {
  verdict: RagJudgeVerdict;
  /** next_action 分布集中度 (max p − 1/n)/(1 − 1/n)——不是胜出概率 */
  confidence: number;
  /** can_answer：「材料能回答」的概率 ∈ [0,1] */
  canAnswer: number;
}

export interface RagJudge {
  readonly name: string;
  judge(input: RagJudgeInput): Promise<RagJudgeOutcome>;
}

/**
 * 把关问题集（固定两问）：
 * - can_answer（noul）：候选材料能否直接回答（观测用连续量）
 * - next_action（choice）：处理动作——判决由它驱动
 */
export const RAG_JUDGE_QUESTIONS: Record<string, SystemOneQuestion> = {
  can_answer: {
    type: 'noul',
    instructions: '候选材料能否直接回答用户问题。',
    criteria: { true: '能直接回答', false: '不能直接回答' },
  },
  next_action: {
    type: 'choice',
    instructions: '基于候选材料处理用户问题时应采取的动作。',
    criteria: {
      answer: '候选材料足以直接回答问题',
      supplement: '材料与问题相关但不足，需要补充检索',
      ask_user: '问题无法由材料回答，需要向用户反问澄清',
    },
  },
};

/** 合法判决集合（消费点兜底校验用；防自定义端口返回越界判决） */
export const RAG_JUDGE_VERDICTS = new Set<RagJudgeVerdict>(['answer', 'supplement', 'ask_user']);

/** 内容输入上限（9B 单前向的负载保护；可在工厂覆盖） */
export const RAG_JUDGE_DEFAULT_MAX_CANDIDATES = 6;
// 2026-12-19 真机定标（满尺寸 state 单跑 13.4s 击穿 grounding 12s 预算）：节选 200、
// query 500 —— can_answer/next_action 判断不需要全文，瘦身把判决实测压回 ~5.5s
const DEFAULT_MAX_CHARS_PER_CANDIDATE = 200;
const DEFAULT_MAX_QUERY_CHARS = 500;

/**
 * 判决内部预算（缺省 8s，与只读预算单源派生留 4s 余量给检索/精排/传输）：判决超时
 * 上抛由消费点降级 score 分档（warn + usedJudge=false）。注意这是「判决自身超时
 * 降级」的取舍而非硬保证——预算跑满时总耗时仍受 grounding 外层 12s 只读超时兜底
 * （宁弱勿杀：宁可 judge 降级，也不让 ground 整体失败）。实测（2026-12-19，瘦身
 * 口径）：solo ~5.5s、与 recall 门控并发排队 ~8.7s——深排队会降级（如实取舍）。
 */
export const RAG_JUDGE_DEFAULT_BUDGET_MS = KNOWLEDGE_DEFAULT_READ_TIMEOUT_MS - 4_000;

export interface RagJudgeOptions {
  /** 候选条数上限（默认 6） */
  maxCandidates?: number;
  /** 单条候选节选字符上限（默认 200） */
  maxCharsPerCandidate?: number;
  /** query 字符上限（默认 500；问题正文经 userMessageBody 提取） */
  maxQueryChars?: number;
  /** 判决内部预算 ms（默认 RAG_JUDGE_DEFAULT_BUDGET_MS；超时降级 score 分档） */
  budgetMs?: number;
}

/**
 * 以 SystemOneClient 实现把关。
 *
 * @param client - 决策客户端（models.decision 工厂产物）
 * @param opts - 输入负载上限（非部署旋钮，协议负载保护；可注入便于测试）
 * @returns RagJudge 实现
 */
export function createSystemOneRagJudge(
  client: SystemOneClient,
  opts?: RagJudgeOptions,
): RagJudge {
  const maxCandidates = opts?.maxCandidates ?? RAG_JUDGE_DEFAULT_MAX_CANDIDATES;
  const maxChars = opts?.maxCharsPerCandidate ?? DEFAULT_MAX_CHARS_PER_CANDIDATE;
  const maxQueryChars = opts?.maxQueryChars ?? DEFAULT_MAX_QUERY_CHARS;
  // 预算阈值自守卫：非法回落缺省（与 recall-judge 同规，不让坏配置拖死主链）
  const rawBudget = opts?.budgetMs;
  const budgetMs =
    typeof rawBudget === 'number' && Number.isFinite(rawBudget) && rawBudget > 0
      ? rawBudget
      : RAG_JUDGE_DEFAULT_BUDGET_MS;

  return {
    name: `systemone-rag-judge(${client.name})`,

    async judge(input: RagJudgeInput): Promise<RagJudgeOutcome> {
      // 传真实数据而非提示词（协议约定）：问题 + 候选节选
      const state: SystemOneState = {
        question: input.query.slice(0, maxQueryChars),
        candidates: input.candidates.slice(0, maxCandidates).map((c) => ({
          source:
            c.startLine != null && c.endLine != null
              ? `${c.path}:${c.startLine}-${c.endLine}`
              : c.path,
          excerpt: c.text.slice(0, maxChars),
        })),
      };

      const result = await client.decide(state, RAG_JUDGE_QUESTIONS, {
        // 判决内部预算（B）：超时上抛 → 消费点降级 score 分档；grounding 主链
        // 不被 judge 拖死（并发排队场景同样兜住）
        timeoutMs: budgetMs,
      });

      const next = result.answers.next_action;
      const can = result.answers.can_answer;
      // 协议原子性已由客户端保证（缺答案即抛）；这里只做形状/取值守约校验，
      // 不符即视为服务端违例上抛，由消费点降级（绝不带着坏判决降级成坏注入）。
      if (!next || next.type !== 'choice') {
        throw new Error('rag-judge protocol violation: next_action must be a choice answer');
      }
      if (!can || can.type !== 'noul') {
        throw new Error('rag-judge protocol violation: can_answer must be a noul answer');
      }
      const verdict = next.choice;
      if (!RAG_JUDGE_VERDICTS.has(verdict as RagJudgeVerdict)) {
        throw new Error(`rag-judge protocol violation: unexpected next_action winner "${verdict}"`);
      }
      // 数值守约（评审 m-4）：置信度/概率必须是有限数且落 [0,1]（浮点容差 1e-6）；
      // 坏数值绝不进观测面
      const inUnitRange = (v: unknown): boolean =>
        typeof v === 'number' && Number.isFinite(v) && v >= -1e-6 && v <= 1 + 1e-6;
      if (!inUnitRange(next.confidence)) {
        throw new Error(
          `rag-judge protocol violation: confidence out of range (${String(next.confidence)})`,
        );
      }
      if (!inUnitRange(can.noul)) {
        throw new Error(`rag-judge protocol violation: noul out of range (${String(can.noul)})`);
      }

      return {
        verdict: verdict as RagJudgeVerdict,
        confidence: next.confidence,
        canAnswer: can.noul,
      };
    },
  };
}

/**
 * boot 接线单源工厂（engine-thread / query-worker 共用；评审 n-4）：
 * 从 models.decision 创建把关 judge。创建期配置错显式降级为 null（经 onWarn 上报，
 * 缺省 console.warn）——消费点维持 score 分档，服务不因 decision 配置损坏而起不来。
 *
 * @param models - boot models 子集（providers/embedding/rerank/decision）
 * @param onWarn - 创建期告警通道
 * @returns RagJudge 或 null（未配置/配置损坏）
 */
export function tryCreateRagJudgeFromModels(
  models?: ModelsConfig | null,
  onWarn: (msg: string) => void = console.warn,
): RagJudge | null {
  const client = tryCreateSystemOneClientFromModels(models, onWarn);
  return client ? createSystemOneRagJudge(client) : null;
}
