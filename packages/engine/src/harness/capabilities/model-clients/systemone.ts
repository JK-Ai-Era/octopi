/**
 * SystemOne Client — 决策模型标准协议（TypeSafe System One，POST …/v1/systemone）
 *
 * 协议单一（无方言）：各平台差异只有 base 路径（`/v1/systemone` vs
 * `/compatible-mode/v1/systemone`）、鉴权与可选头（火山 `ark-beta-systemone-api: true`）
 * —— 用 `path`/`headers` 透传，不需要预设枚举。
 *
 * 请求 `{state, questions}`（noul/choice/score 三类类型化问题），单次前向返回每个
 * 问题的概率分布，不生成文本（usage.output_tokens 恒 0）。
 *
 * **响应解析**：保留 probabilities/confidence/legend 全量结构化输出——决策模型的
 * 价值是「带分布的判断」而不是一句话答案。客户端不重算、不归一化，原样透出；
 * `confidence = (max p − 1/n)/(1 − 1/n)` 是分布集中度，**不是**胜出概率。
 *
 * **前置校验**（fail-fast，省一次网络往返）：问题数 ≤ maxQuestions（缺省 16，
 * 协议上限 32）、choice 选项 2–255、score 档位 2–10、instructions 非空。
 * 协议原子性（全返回或整体报错）：响应缺任一问题的答案即协议违例，抛错。
 *
 * @module
 */

import { resolveSystemOneRequestUrl } from './endpoint-url.js';
import { buildAuthHeaders } from './auth-headers.js';

/** noul：是非判断（criteria 可选给出「是/否」语义） */
export interface SystemOneNoulQuestion {
  type: 'noul';
  instructions: string;
  criteria?: { true: string; false: string };
}

/** choice：单选分类（criteria 必填：{选项名: 描述}） */
export interface SystemOneChoiceQuestion {
  type: 'choice';
  instructions: string;
  criteria: Record<string, string>;
}

/** score：有序评分（criteria 必填：从低到高的档位描述） */
export interface SystemOneScoreQuestion {
  type: 'score';
  instructions: string;
  criteria: string[];
}

export type SystemOneQuestion =
  | SystemOneNoulQuestion
  | SystemOneChoiceQuestion
  | SystemOneScoreQuestion;

/** 待决策业务状态：传真实数据而非提示词 */
export type SystemOneState = string | Record<string, unknown> | unknown[];

/** noul 答案：「是」的概率 */
export interface SystemOneNoulAnswer {
  type: 'noul';
  /** 「是」的概率 ∈ [0,1] */
  noul: number;
}

/** choice 答案：胜出项 + 全选项概率分布 */
export interface SystemOneChoiceAnswer {
  type: 'choice';
  /** 胜出项 */
  choice: string;
  /** 全选项概率分布（和为 1） */
  probabilities: Record<string, number>;
  /** 分布集中度 (max p − 1/n)/(1 − 1/n)——不是胜出概率 */
  confidence: number;
}

/** score 答案：概率加权档位 + 全量分布 + 档位图例 */
export interface SystemOneScoreAnswer {
  type: 'score';
  /** 概率加权平均档位索引 0..n-1 */
  score: number;
  /**
   * 各档概率（和为 1）。形状原样保留：数组 或 键为索引字符串的对象
   * （llama.cpp Artemis 实测为 `{"0":…,"1":…,"2":…}` 对象）。
   */
  probabilities: number[] | Record<string, number>;
  /** 档位图例（索引→描述），服务端原样透出（实测为索引字符串→描述对象） */
  legend: string[] | Record<string, string>;
  /** 分布集中度 (max p − 1/n)/(1 − 1/n) */
  confidence: number;
}

export type SystemOneAnswer = SystemOneNoulAnswer | SystemOneChoiceAnswer | SystemOneScoreAnswer;

export interface SystemOneUsage {
  input_tokens?: number;
  /** 恒 0（协议约定：不生成文本，延迟/成本与输出长度无关） */
  output_tokens?: number;
  [extra: string]: unknown;
}

/** decide() 返回：全量结构化判断（不做归一化/重算） */
export interface SystemOneResult {
  model?: string;
  answers: Record<string, SystemOneAnswer>;
  usage?: SystemOneUsage;
}

export interface SystemOneConfig {
  /** 协议类型；现仅 systemone 一种（保留字段与 embedding/rerank 配置面同形） */
  type?: 'systemone';
  /** API base（不含 path） */
  endpoint?: string;
  /** 兼容字段：等同 endpoint */
  baseUrl?: string;
  /** 请求 path；缺省 /v1/systemone（百炼 = /compatible-mode/v1/systemone） */
  path?: string;
  /** 模型名：自托管路由端点（llama.cpp/Ollama）必填；单模型托管可省 */
  model?: string;
  /** API Key；空/缺省不发送鉴权头 */
  apiKey?: string;
  apiKeyHeader?: string;
  apiKeyPrefix?: string;
  /** 平台特有头透传（如火山方舟 ark-beta-systemone-api: true） */
  headers?: Record<string, string>;
  /** 单次调用问题数上限（缺省 16；协议上限 32，百炼限 16） */
  maxQuestions?: number;
  /** 请求超时 ms（默认 30000） */
  timeoutMs?: number;
}

export interface SystemOneClient {
  /** 提供者名称 */
  readonly name: string;
  /** 单前向问题数上限（配置面 maxQuestions）；分批消费方据此取批大小（conflict 逐对请求后恒 1 问/请求，不再消费此值） */
  readonly maxQuestions?: number;
  /**
   * 对 state 提出一组类型化问题，单次前向返回全量概率结构。
   *
   * @param state - 待决策业务状态（真实数据而非提示词）
   * @param questions - {问题id: 类型化问题}，问题 id 由调用方定义
   * @param opts - 可选覆盖：model（覆盖配置模型名）、timeoutMs（覆盖超时）
   * @returns 全量结构化判断（probabilities/confidence/legend 原样透出）
   */
  decide(
    state: SystemOneState,
    questions: Record<string, SystemOneQuestion>,
    opts?: { model?: string; timeoutMs?: number; signal?: AbortSignal },
  ): Promise<SystemOneResult>;
}

/** 问题数缺省上限（协议上限 32、百炼 16；取保守值） */
const DEFAULT_MAX_QUESTIONS = 16;
/** 协议硬上限 */
const HARD_MAX_QUESTIONS = 32;

/** 预热探针等待上限（独立于判决超时：本值只限探针自身等待冷载；断开不中断服务端
 * 加载——2026-12-19 实测客户端 abort 后冷载照常完成，探针有效性不受本上限影响） */
export const SYSTEMONE_WARMUP_TIMEOUT_MS = 120_000;

/**
 * 冷启动预热（best-effort）：后台发一发最小 noul 问题，把 decision 模型的冷载
 * （本机 9B 分钟级）做在空闲时，而不是撞在首个真实判决的超时预算上。
 *
 * 无条件下发的取舍（评审 m4）：decisionClient 注入即消费面承诺（recall 门控、
 * 子系统裁决都可能用），逐一判定消费面启用状态的复杂度高于多发一发探针的代价
 * （本机 ~0.45s/发；云端每个 agent 挂载一发）。多 agent 各自探针在单槽模型上串行
 * 排队 ~1s 量级，不阻塞装配。不做取消/去重：探针进程生命周期即弃，悬空请求由
 * 超时上限自清。
 *
 * @param client - systemone 决策客户端
 */
export function warmUpSystemOneClient(client: SystemOneClient): void {
  void client
    .decide(
      { question: 'warmup', memories: [] },
      { warm: { type: 'noul', instructions: 'warmup probe' } },
      { timeoutMs: SYSTEMONE_WARMUP_TIMEOUT_MS },
    )
    .catch(() => undefined); // 吞并范围：探针一切失败（网络/超时/协议），无功能影响
}

/**
 * 前置校验（fail-fast，省一次网络往返）。
 *
 * @param questions - 调用方问题集
 * @param maxQuestions - 问题数上限
 * @throws 问题数超限、id/类型/说明/选项形状非法
 */
export function validateSystemOneQuestions(
  questions: Record<string, SystemOneQuestion>,
  maxQuestions: number,
): void {
  const ids = Object.keys(questions ?? {});
  if (ids.length === 0) {
    throw new Error('SystemOne questions must not be empty');
  }
  if (ids.length > maxQuestions) {
    throw new Error(`SystemOne question count ${ids.length} exceeds limit ${maxQuestions}`);
  }
  for (const id of ids) {
    if (!id.trim()) {
      throw new Error('SystemOne question id must not be empty');
    }
    const q = questions[id] as unknown as Record<string, unknown> | undefined;
    if (!q || typeof q !== 'object') {
      throw new Error(`SystemOne question "${id}" must be an object`);
    }
    const instructions = q.instructions;
    if (typeof instructions !== 'string' || !instructions.trim()) {
      throw new Error(`SystemOne question "${id}" requires non-empty instructions`);
    }
    switch (q.type) {
      case 'noul': {
        const c = q.criteria;
        if (c !== undefined) {
          const cr = c as Record<string, unknown>;
          if (
            !cr ||
            typeof cr !== 'object' ||
            typeof cr.true !== 'string' ||
            !cr.true.trim() ||
            typeof cr.false !== 'string' ||
            !cr.false.trim()
          ) {
            throw new Error(
              `SystemOne question "${id}" criteria must be {true: non-empty, false: non-empty}`,
            );
          }
        }
        break;
      }
      case 'choice': {
        const cr = q.criteria as Record<string, unknown> | undefined;
        if (!cr || typeof cr !== 'object' || Array.isArray(cr)) {
          throw new Error(`SystemOne choice question "${id}" requires criteria object`);
        }
        const keys = Object.keys(cr);
        if (keys.length < 2 || keys.length > 255) {
          throw new Error(
            `SystemOne choice question "${id}" criteria must have 2..255 options (got ${keys.length})`,
          );
        }
        for (const k of keys) {
          if (!k.trim() || typeof cr[k] !== 'string' || !(cr[k] as string).trim()) {
            throw new Error(`SystemOne choice question "${id}" criteria entries must be {name: non-empty description}`);
          }
        }
        break;
      }
      case 'score': {
        const cr = q.criteria;
        if (!Array.isArray(cr)) {
          throw new Error(`SystemOne score question "${id}" requires criteria array`);
        }
        if (cr.length < 2 || cr.length > 10) {
          throw new Error(
            `SystemOne score question "${id}" criteria must have 2..10 levels (got ${cr.length})`,
          );
        }
        for (const level of cr) {
          if (typeof level !== 'string' || !level.trim()) {
            throw new Error(`SystemOne score question "${id}" criteria levels must be non-empty strings`);
          }
        }
        break;
      }
      default:
        throw new Error(
          `SystemOne question "${id}" has unknown type ${JSON.stringify(q.type)} (expected noul|choice|score)`,
        );
    }
  }
}

function parseProbabilityValue(id: string, key: string, v: unknown): number {
  if (typeof v !== 'number' || !Number.isFinite(v) || v < 0 || v > 1) {
    throw new Error(`SystemOne answer "${id}" has invalid probability for "${key}": ${JSON.stringify(v)}`);
  }
  return v;
}

function parseConfidence(id: string, v: unknown): number {
  // confidence = (max p − 1/n)/(1 − 1/n) 恒在 [0,1]（max p ≥ 1/n）；留 1e-6 浮点容忍
  if (typeof v !== 'number' || !Number.isFinite(v) || v < -1e-6 || v > 1 + 1e-6) {
    throw new Error(`SystemOne answer "${id}" has invalid confidence: ${JSON.stringify(v)}`);
  }
  return v;
}

function parseLegend(id: string, v: unknown): string[] | Record<string, string> {
  if (Array.isArray(v)) {
    if (!v.every((x) => typeof x === 'string')) {
      throw new Error(`SystemOne answer "${id}" has invalid legend (array of strings expected)`);
    }
    return v as string[];
  }
  if (v && typeof v === 'object') {
    const rec = v as Record<string, unknown>;
    if (!Object.values(rec).every((x) => typeof x === 'string')) {
      throw new Error(`SystemOne answer "${id}" has invalid legend (string map expected)`);
    }
    return rec as Record<string, string>;
  }
  throw new Error(`SystemOne answer "${id}" has invalid legend: ${JSON.stringify(v)}`);
}

/**
 * 解析单个答案（按发问契约严格解析；答案自带 type 且不一致 = 协议违例）。
 *
 * @param id - 问题 id（错误信息用）
 * @param raw - 响应中的原始答案
 * @param question - 发问时的问题（类型与 criteria 即答案契约）
 * @returns 类型化答案（全量概率结构原样透出）
 */
function parseAnswer(id: string, raw: unknown, question: SystemOneQuestion): SystemOneAnswer {
  const obj = (raw ?? {}) as Record<string, unknown>;
  const expected = question.type;
  if (typeof obj.type === 'string' && obj.type !== expected) {
    throw new Error(
      `SystemOne answer "${id}" has type "${obj.type}" but question is "${expected}"`,
    );
  }
  switch (expected) {
    case 'noul': {
      const noul = obj.noul;
      if (typeof noul !== 'number' || !Number.isFinite(noul) || noul < 0 || noul > 1) {
        throw new Error(`SystemOne answer "${id}" has invalid noul: ${JSON.stringify(noul)}`);
      }
      return { type: 'noul', noul };
    }
    case 'choice': {
      const choice = obj.choice;
      if (typeof choice !== 'string' || !choice) {
        throw new Error(`SystemOne answer "${id}" has invalid choice: ${JSON.stringify(choice)}`);
      }
      const probs = obj.probabilities;
      if (!probs || typeof probs !== 'object' || Array.isArray(probs)) {
        throw new Error(`SystemOne answer "${id}" missing probabilities object`);
      }
      const entries = Object.entries(probs as Record<string, unknown>);
      if (entries.length === 0) {
        throw new Error(`SystemOne answer "${id}" has empty probabilities`);
      }
      const probabilities: Record<string, number> = {};
      for (const [k, v] of entries) {
        probabilities[k] = parseProbabilityValue(id, k, v);
      }
      // 跨字段一致性：胜出项必在分布内；分布键集与发问选项对齐（协议：全选项分布）
      if (!Object.hasOwn(probabilities, choice)) {
        throw new Error(
          `SystemOne answer "${id}" choice "${choice}" missing from probabilities`,
        );
      }
      const asked = Object.keys(question.criteria ?? {});
      if (
        asked.length > 0 &&
        (asked.length !== entries.length ||
          !asked.every((k) => Object.hasOwn(probabilities, k)))
      ) {
        throw new Error(
          `SystemOne answer "${id}" probabilities keys do not match question criteria`,
        );
      }
      return { type: 'choice', choice, probabilities, confidence: parseConfidence(id, obj.confidence) };
    }
    case 'score': {
      const score = obj.score;
      if (typeof score !== 'number' || !Number.isFinite(score)) {
        throw new Error(`SystemOne answer "${id}" has invalid score: ${JSON.stringify(score)}`);
      }
      const probs = obj.probabilities;
      let probabilities: number[] | Record<string, number>;
      let count: number;
      if (Array.isArray(probs)) {
        if (probs.length === 0) {
          throw new Error(`SystemOne answer "${id}" has empty probabilities`);
        }
        probabilities = probs.map((v, i) => parseProbabilityValue(id, String(i), v));
        count = probs.length;
      } else if (probs && typeof probs === 'object') {
        const rec: Record<string, number> = {};
        for (const [k, v] of Object.entries(probs as Record<string, unknown>)) {
          rec[k] = parseProbabilityValue(id, k, v);
        }
        if (Object.keys(rec).length === 0) {
          throw new Error(`SystemOne answer "${id}" has empty probabilities`);
        }
        probabilities = rec;
        count = Object.keys(rec).length;
      } else {
        throw new Error(`SystemOne answer "${id}" missing probabilities`);
      }
      // 跨字段一致性：score = 概率加权档位索引 0..n-1；分布条数与发问档位对齐
      if (score < -1e-9 || score > count - 1 + 1e-9) {
        throw new Error(
          `SystemOne answer "${id}" score ${score} out of range 0..${count - 1}`,
        );
      }
      const levels = question.criteria;
      if (Array.isArray(levels) && levels.length > 0 && levels.length !== count) {
        throw new Error(
          `SystemOne answer "${id}" probabilities count ${count} does not match criteria levels ${levels.length}`,
        );
      }
      const legend = parseLegend(id, obj.legend);
      // legend 键/长度与分布对齐（对象形键须为合法索引；数组形等长）
      if (Array.isArray(legend)) {
        if (legend.length !== count) {
          throw new Error(`SystemOne answer "${id}" legend length does not match probabilities`);
        }
      } else {
        for (const k of Object.keys(legend)) {
          if (!/^\d+$/.test(k) || Number(k) >= count) {
            throw new Error(`SystemOne answer "${id}" legend has invalid index "${k}"`);
          }
        }
      }
      return {
        type: 'score',
        score,
        probabilities,
        legend,
        confidence: parseConfidence(id, obj.confidence),
      };
    }
    default: {
      // 校验层已挡未知类型；此处不可达——保持穷尽而不装懂
      const never: never = expected;
      throw new Error(`SystemOne unreachable question type: ${String(never)}`);
    }
  }
}

interface HttpSystemOneOptions {
  name: string;
  url: string;
  model?: string;
  apiKey: string;
  apiKeyHeader?: string;
  apiKeyPrefix?: string;
  headers?: Record<string, string>;
  maxQuestions: number;
  timeoutMs: number;
}

class HttpSystemOneClient implements SystemOneClient {
  readonly name: string;
  readonly maxQuestions?: number;
  private readonly opts: HttpSystemOneOptions;

  constructor(opts: HttpSystemOneOptions) {
    this.opts = opts;
    this.name = opts.name;
    this.maxQuestions = opts.maxQuestions;
  }

  private buildHeaders(): Record<string, string> {
    return {
      'Content-Type': 'application/json',
      ...(this.opts.headers ?? {}),
      ...buildAuthHeaders(this.opts),
    };
  }

  async decide(
    state: SystemOneState,
    questions: Record<string, SystemOneQuestion>,
    opts?: { model?: string; timeoutMs?: number; signal?: AbortSignal },
  ): Promise<SystemOneResult> {
    if (state === null || state === undefined) {
      throw new Error('SystemOne state must not be empty');
    }
    if (typeof state === 'string' && !state.trim()) {
      throw new Error('SystemOne state must not be empty');
    }
    if (typeof state === 'object' && Object.keys(state).length === 0) {
      // 空对象/空数组与「must not be empty」语义一致：拒绝而非静默发空状态
      throw new Error('SystemOne state must not be empty');
    }
    const overrideTimeout = opts?.timeoutMs;
    if (overrideTimeout !== undefined && (!Number.isFinite(overrideTimeout) || overrideTimeout <= 0)) {
      throw new Error(`SystemOne timeoutMs must be a positive number (got ${String(overrideTimeout)})`);
    }
    validateSystemOneQuestions(questions, this.opts.maxQuestions);

    const model = (opts?.model ?? this.opts.model ?? '').trim();
    const body: Record<string, unknown> = { state, questions };
    if (model) body.model = model;

    const res = await fetch(this.opts.url, {
      method: 'POST',
      headers: this.buildHeaders(),
      body: JSON.stringify(body),
      // 超时与调用方取消并联：run 取消时请求立即中止，不必等满超时（评审 B-3）
      signal: opts?.signal
        ? AbortSignal.any([AbortSignal.timeout(opts?.timeoutMs ?? this.opts.timeoutMs), opts.signal])
        : AbortSignal.timeout(opts?.timeoutMs ?? this.opts.timeoutMs),
    });
    // 读回响应体失败不掩盖主错误路径：保持空串仅作状态/解析两路的附注来源
    const rawText = await res.text().catch(() => '');
    if (!res.ok) {
      throw new Error(
        // 附带响应体摘录（不受信外部内容，仅 200 字符）供排障；不含请求头/密钥
        `SystemOne request failed: ${res.status} ${res.statusText} ${rawText.slice(0, 200)}`.slice(0, 400),
      );
    }
    let payload: unknown = {};
    if (rawText) {
      try {
        payload = JSON.parse(rawText);
      } catch {
        throw new Error(`SystemOne response is not valid JSON: ${rawText.slice(0, 200)}`);
      }
    }
    return this.parseResult(payload, questions);
  }

  private parseResult(
    payload: unknown,
    questions: Record<string, SystemOneQuestion>,
  ): SystemOneResult {
    const obj = (payload ?? {}) as Record<string, unknown>;
    const answersRaw = obj.answers;
    if (!answersRaw || typeof answersRaw !== 'object' || Array.isArray(answersRaw)) {
      throw new Error('SystemOne response missing answers object');
    }
    const answers: Record<string, SystemOneAnswer> = {};
    for (const [id, q] of Object.entries(questions)) {
      const raw = (answersRaw as Record<string, unknown>)[id];
      if (raw === undefined) {
        // 协议原子性（全返回或整体报错）：缺答案即协议违例，不补不猜
        throw new Error(`SystemOne response missing answer for question "${id}"`);
      }
      answers[id] = parseAnswer(id, raw, q);
    }
    return {
      ...(typeof obj.model === 'string' ? { model: obj.model } : {}),
      answers,
      ...(obj.usage && typeof obj.usage === 'object'
        ? { usage: obj.usage as SystemOneUsage }
        : {}),
    };
  }
}

/**
 * 创建 SystemOneClient。
 *
 * @param config - 端点/鉴权/校验上限配置
 * @returns 决策客户端
 * @throws 缺 baseUrl（决策服务无缺省主机）或 maxQuestions 越界
 */
export function createSystemOneClient(config: SystemOneConfig): SystemOneClient {
  // 拼接走单源 resolveSystemOneRequestUrl（预览即契约：WebUI 显示的就是这里请求的）
  const url = resolveSystemOneRequestUrl({
    baseUrl: config.endpoint || config.baseUrl,
    path: config.path,
  });
  if (!url) {
    throw new Error('SystemOne config requires baseUrl (no default host for decision providers)');
  }
  const maxQuestions = config.maxQuestions ?? DEFAULT_MAX_QUESTIONS;
  if (
    !Number.isInteger(maxQuestions) ||
    maxQuestions < 1 ||
    maxQuestions > HARD_MAX_QUESTIONS
  ) {
    throw new Error(
      `SystemOne maxQuestions must be an integer in 1..${HARD_MAX_QUESTIONS} (got ${String(config.maxQuestions)})`,
    );
  }
  return new HttpSystemOneClient({
    name: 'systemone',
    url,
    model: config.model,
    apiKey: config.apiKey ?? '',
    apiKeyHeader: config.apiKeyHeader,
    apiKeyPrefix: config.apiKeyPrefix,
    headers: config.headers,
    maxQuestions,
    timeoutMs: config.timeoutMs ?? 30_000,
  });
}
