/**
 * RecallJudge — 记忆召回注入门控（三档判决：采用 / 降权 / 丢弃）
 *
 * 记忆召回后、注入前，以决策模型（/v1/systemone）单次前向对**每条**候选记忆做
 * 「该不该用」的快速语义裁决。消费点（MemoryLayer）按判决处置：adopt 照常注入、
 * demote 排后且标注降权、drop 不注入。只门控**注入路径**——显式 `memory_search`
 * 不过闸（与 landscapeGate 同哲学：用户显式检索拿全量）。
 *
 * 协议形状：state 携带真实数据（query + 候选记忆，ref 编号），对每个候选发一个
 * choice 问题（id = `m<index>`），单次前向返回逐条判决（协议上限 16 问）。
 *
 * 降级契约（与 RagJudge 同构）：本模块只负责一次判断；调用失败向上抛，由消费点
 * 降级回现状（全部照常注入 + warn），召回不因把关失败而缺条。
 *
 * @module harness/memory/recall-judge
 */

import type {
  SystemOneClient,
  SystemOneQuestion,
  SystemOneState,
} from '../capabilities/model-clients/systemone.js';
import { tryCreateSystemOneClientFromModels } from '../capabilities/model-clients/systemone-from-models.js';
import type { ModelsConfig } from '../../config.js';

/** 判决三档 */
export type RecallJudgeVerdict = 'adopt' | 'demote' | 'drop';

/** 一次门控的输入：本轮查询 + 召回候选记忆 */
export interface RecallJudgeInput {
  query: string;
  candidates: RecallJudgeCandidate[];
}

export interface RecallJudgeCandidate {
  id: string;
  /** fact | method | norm */
  type: string;
  content: string;
  futureUse?: string;
  /** 命题成立时刻（epoch ms） */
  asOf?: number;
  createdAt?: number;
}

/** 逐条判决（与输入候选对齐） */
export interface RecallJudgeDecision {
  id: string;
  verdict: RecallJudgeVerdict;
  /** 胜出档位的分布集中度 (max p − 1/n)/(1 − 1/n)——不是胜出概率 */
  confidence: number;
}

export interface RecallJudge {
  readonly name: string;
  /**
   * 对候选记忆逐条判决。
   *
   * @param input - 查询 + 候选
   * @param opts.timeoutMs - 覆盖本次判断超时（注入路径每轮发生，须短于通用决策超时）
   * @param opts.signal - 调用方取消信号（run 取消时立即中止等待）
   * @returns 判决（id 对应候选；超出 maxCandidates 的候选不判决，调用方按 adopt 现状注入）
   */
  judge(
    input: RecallJudgeInput,
    opts?: { timeoutMs?: number; signal?: AbortSignal },
  ): Promise<RecallJudgeDecision[]>;
}

/** 合法判决集合（守约校验用；防自定义端口返回越界判决） */
export const RECALL_JUDGE_VERDICTS = new Set<RecallJudgeVerdict>(['adopt', 'demote', 'drop']);

/** 单次前向候选上限（协议问题数上限 16；超出部分不门控 = 维持现状注入） */
export const RECALL_JUDGE_DEFAULT_MAX_CANDIDATES = 16;

const DEFAULT_MAX_CHARS_PER_CANDIDATE = 400;
const DEFAULT_MAX_QUERY_CHARS = 2000;

/** 注入路径缺省判断超时（每轮发生；超时由消费点降级回现状） */
export const RECALL_JUDGE_DEFAULT_TIMEOUT_MS = 8_000;

/**
 * drop 执行所需最低置信度（低于此的 drop 判决降为 demote 处置）。
 *
 * 决策依据（Artemis 真实冒烟 2026-12-19）：边缘相关样本会被判 drop 但落在
 * coin-flip 置信区（实测 0.53），而 drop 的错误代价（一条用户指令被静默丢掉）
 * 远大于 demote 的错误代价（多几行带标注的噪音）——门控是宁弱勿杀的保守偏置。
 * 高置信 drop（实测无关样本 0.99）照杀。
 */
export const RECALL_DROP_MIN_CONFIDENCE = 0.8;

/**
 * 判决 → 处置的保守映射（单源：所有 RecallJudge 消费点共用）：
 * drop 且置信度 < RECALL_DROP_MIN_CONFIDENCE → demote；其余按判决原样。
 * 非有限置信度（NaN/±Infinity/缺失）一律保守降 demote——坏数值绝不能执行 drop。
 *
 * @param decision - 逐条判决（已过 runRecallJudge 守约校验）
 * @returns 实际处置档位
 */
export function effectiveRecallVerdict(decision: RecallJudgeDecision): RecallJudgeVerdict {
  if (decision.verdict === 'drop') {
    if (!Number.isFinite(decision.confidence) || decision.confidence < RECALL_DROP_MIN_CONFIDENCE) {
      return 'demote';
    }
  }
  return decision.verdict;
}

/**
 * 消费点验真入口（单源，评审 B-1）：无论判决来自哪个实现（内置 / 自定义端口），
 * 进处置前必须过同一套守约校验——id 必须属于候选且不重复、verdict 必须在合法集合、
 * confidence 必须有限且落 [0,1]。任何违例抛错，由消费点降级回现状注入
 * （绝不带坏判决丢记忆）。
 *
 * @param decisions - 待验判决
 * @param candidates - 本轮候选（判决 id 的合法域）
 * @throws 协议违例（缺失/重复/未知 id、越界判决、坏置信度）
 */
export function validateRecallDecisions(
  decisions: RecallJudgeDecision[],
  candidates: RecallJudgeCandidate[],
): void {
  const seen = new Set<string>();
  const ids = new Set(candidates.map((c) => c.id));
  for (const d of decisions) {
    if (seen.has(d.id) || !ids.has(d.id)) {
      throw new Error('recall-judge protocol violation: decisions do not match candidates');
    }
    seen.add(d.id);
    if (!RECALL_JUDGE_VERDICTS.has(d.verdict)) {
      throw new Error(`recall-judge protocol violation: unexpected verdict "${String(d.verdict)}"`);
    }
    if (
      typeof d.confidence !== 'number' ||
      !Number.isFinite(d.confidence) ||
      d.confidence < -1e-6 ||
      d.confidence > 1 + 1e-6
    ) {
      throw new Error(
        `recall-judge protocol violation: confidence out of range (${String(d.confidence)})`,
      );
    }
  }
}

/** race 兜底超时宽限（让内置实现的自超时先一步报错，本兜底只防不听话的自定义实现） */
const JUDGE_GUARD_GRACE_MS = 500;

/**
 * 消费点执行入口（单源，评审 B-3）：验真 + 总超时兜底 + 取消传递。
 * 即使自定义实现忽略 `timeoutMs`/`signal` 挂死，这里也保证装配关键路径有界返回。
 *
 * @param judge - 门控实现
 * @param input - 判决输入
 * @param opts.timeoutMs - 单次判断超时（缺省 RECALL_JUDGE_DEFAULT_TIMEOUT_MS）
 * @param opts.signal - 调用方取消信号
 * @returns 验真后的判决（超出候选上限未判者不在其中，调用方按 adopt 处置）
 * @throws 超时 / 取消 / 判决违例（调用方降级回现状注入）
 */
export async function runRecallJudge(
  judge: RecallJudge,
  input: RecallJudgeInput,
  opts?: { timeoutMs?: number; signal?: AbortSignal },
): Promise<RecallJudgeDecision[]> {
  const timeoutMs = opts?.timeoutMs ?? RECALL_JUDGE_DEFAULT_TIMEOUT_MS;
  const judged = judge.judge(input, {
    timeoutMs,
    ...(opts?.signal ? { signal: opts.signal } : {}),
  });
  // race 先返回时（超时/取消）judged 的迟到结局不得变 unhandled rejection
  judged.catch(() => undefined);

  let timer: NodeJS.Timeout | undefined;
  const guard = new Promise<never>((_, reject) => {
    timer = setTimeout(
      () => reject(new Error(`recall-judge guard timeout after ${timeoutMs + JUDGE_GUARD_GRACE_MS}ms`)),
      timeoutMs + JUDGE_GUARD_GRACE_MS,
    );
    timer.unref?.();
  });
  const raced = opts?.signal
    ? Promise.race([judged, guard, abortPromise(opts.signal)])
    : Promise.race([judged, guard]);
  let decisions: RecallJudgeDecision[];
  try {
    decisions = await raced;
  } finally {
    clearTimeout(timer);
  }
  validateRecallDecisions(decisions, input.candidates);
  return decisions;
}

/** abort 信号 → 拒绝 Promise（signal 已 aborted 时立即） */
function abortPromise(signal: AbortSignal): Promise<never> {
  return new Promise((_, reject) => {
    const onAbort = (): void => reject(new Error('recall-judge aborted'));
    if (signal.aborted) onAbort();
    else signal.addEventListener('abort', onAbort, { once: true });
  });
}

/**
 * 逐条判决问题（choice 三档）：criteria 即判决契约。
 *
 * @param index - 候选序号（问题 id = `m<index>`，state.memories 内以 ref 对应）
 * @returns 类型化问题
 */
function questionFor(index: number): SystemOneQuestion {
  return {
    type: 'choice',
    instructions: `对 memories 中 ref=m${index} 的记忆条目，判断它对当前问题的可用性。`,
    criteria: {
      adopt: '与问题相关，可作为判断依据采用',
      demote: '相关性弱或可信度存疑，降权采用（谨慎参考）',
      drop: '与问题无关或不应注入',
    },
  };
}

export interface RecallJudgeOptions {
  /** 候选条数上限（默认 16 = 协议问题数上限） */
  maxCandidates?: number;
  /** 单条候选节选字符上限（默认 400） */
  maxCharsPerCandidate?: number;
  /** query 字符上限（默认 2000） */
  maxQueryChars?: number;
}

/**
 * 以 SystemOneClient 实现门控。
 *
 * @param client - 决策客户端（models.decision 工厂产物）
 * @param opts - 输入负载上限（非部署旋钮，协议负载保护；可注入便于测试）
 * @returns RecallJudge 实现
 */
export function createSystemOneRecallJudge(
  client: SystemOneClient,
  opts?: RecallJudgeOptions,
): RecallJudge {
  const maxCandidates = opts?.maxCandidates ?? RECALL_JUDGE_DEFAULT_MAX_CANDIDATES;
  const maxChars = opts?.maxCharsPerCandidate ?? DEFAULT_MAX_CHARS_PER_CANDIDATE;
  const maxQueryChars = opts?.maxQueryChars ?? DEFAULT_MAX_QUERY_CHARS;

  return {
    name: `systemone-recall-judge(${client.name})`,

    async judge(
      input: RecallJudgeInput,
      callOpts?: { timeoutMs?: number; signal?: AbortSignal },
    ): Promise<RecallJudgeDecision[]> {
      const candidates = input.candidates.slice(0, maxCandidates);
      if (candidates.length === 0) return [];

      // 传真实数据而非提示词（协议约定）：query + 候选记忆（ref 编号）
      const state: SystemOneState = {
        question: input.query.slice(0, maxQueryChars),
        memories: candidates.map((c, i) => ({
          ref: `m${i}`,
          type: c.type,
          content: c.content.slice(0, maxChars),
          ...(c.futureUse ? { when: c.futureUse.slice(0, 200) } : {}),
          ...(c.asOf !== undefined ? { asOf: new Date(c.asOf).toISOString() } : {}),
        })),
      };
      const questions: Record<string, SystemOneQuestion> = {};
      for (let i = 0; i < candidates.length; i++) {
        questions[`m${i}`] = questionFor(i);
      }

      const result = await client.decide(state, questions, {
        // 注入路径每轮发生：缺省短超时（可经 callOpts / memory.recallJudgeTimeoutMs 覆盖）
        timeoutMs: callOpts?.timeoutMs ?? RECALL_JUDGE_DEFAULT_TIMEOUT_MS,
        ...(callOpts?.signal ? { signal: callOpts.signal } : {}),
      });

      // 逐条守约校验（缺答案/坏形状/越界判决 = 服务端违例上抛，由消费点降级成
      // 现状注入——绝不带着坏判决丢记忆）
      return candidates.map((c, i) => {
        const id = `m${i}`;
        const answer = result.answers[id];
        if (!answer || answer.type !== 'choice') {
          throw new Error(`recall-judge protocol violation: "${id}" must be a choice answer`);
        }
        const verdict = answer.choice as RecallJudgeVerdict;
        if (!RECALL_JUDGE_VERDICTS.has(verdict)) {
          throw new Error(`recall-judge protocol violation: unexpected verdict "${answer.choice}"`);
        }
        // 数值守约（与 RagJudge 同规）：置信度必须是有限数且落 [0,1]（浮点容差 1e-6）
        if (
          typeof answer.confidence !== 'number' ||
          !Number.isFinite(answer.confidence) ||
          answer.confidence < -1e-6 ||
          answer.confidence > 1 + 1e-6
        ) {
          throw new Error(
            `recall-judge protocol violation: confidence out of range (${String(answer.confidence)})`,
          );
        }
        return { id: c.id, verdict, confidence: answer.confidence };
      });
    },
  };
}

/**
 * boot 接线单源工厂（wire-agent-builder / 测试共用；与 tryCreateRagJudgeFromModels 同规）：
 * 从 models.decision 创建门控 judge。创建期配置错显式降级为 null（经 onWarn 上报，
 * 缺省 console.warn）——消费点维持现状注入，装配不因 decision 配置损坏而起不来。
 *
 * @param models - models 配置（只需 decision 节）
 * @param onWarn - 创建期告警通道
 * @returns RecallJudge 或 null（未配置/配置损坏）
 */
export function tryCreateRecallJudgeFromModels(
  models?: { decision?: ModelsConfig['decision']; providers?: ModelsConfig['providers'] } | null,
  onWarn: (msg: string) => void = console.warn,
): RecallJudge | null {
  const client = tryCreateSystemOneClientFromModels(
    (models ?? null) as ModelsConfig | null,
    onWarn,
  );
  return client ? createSystemOneRecallJudge(client) : null;
}
