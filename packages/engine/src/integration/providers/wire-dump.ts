/**
 * LLM Wire Dump — 把 provider 实际发送的请求体按 session 落盘
 *
 * 目的：前缀缓存是否命中，只取决于「本次请求输入前缀 vs 上一次请求」的逐字节一致性。
 * 现有观测（Observer `context.llm`）只能看到 ContextEngine 出口的 role/content 视图，
 * 既不含 tools，也不含 provider 侧变换（Anthropic system 提升、OpenAI sanitize/flatten），
 * 因此无法回答「前缀到底在哪一条消息、哪个字节断开」。
 *
 * 落盘形态（每个调用两份）：
 * - `<dir>/<session>/<id>.json`  —— 完整请求体（wire body，逐字节同实际发送）
 * - `<dir>/<session>/index.jsonl` —— 轻量索引（每消息 hash/长度 + toolsHash + 结果/usage）
 *
 * 设计约束：
 * - 默认关闭（写盘量按请求体 × 调用次数计，长 session 可能很大）。
 * - 写入串行排队且不阻塞调用方（fire-and-forget）；`flush()` 供测试/优雅退出等待。
 * - 每 session 环形上限 `maxCallsPerSession`：超出后删除最旧的 body 文件并压缩索引。
 *
 * @module integration/providers/wire-dump
 */

import { createHash, randomBytes } from 'node:crypto';
import { appendFileSync, existsSync, mkdirSync, readFileSync, readdirSync, unlinkSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import type { TokenUsage } from '@octopi-agent/core/types/step.js';
import { elidedCharsMarker } from '@octopi-agent/core/elision.js';
import type { LLMRequest, ModelProvider } from '@octopi-agent/core/interfaces/model-provider.js';
import { getOctopiHome } from '../../paths.js';
import {
  readHttpStatus,
  readStreamDiag,
} from './provider-diagnostics.js';
import { readAttemptBudgetExhausted } from '../../harness/run/reliability/fallback-provider.js';

/** 调用方身份（由 harness 侧解析，integration 不反向依赖 harness） */
export interface WireDumpContext {
  sessionId?: string;
  agentId?: string;
  runId?: string;
}

/**
 * 落盘配置（纯数据，可出现在 `octopi.json`）
 *
 * 不含 `resolveContext` 等运行时钩子：配置面只表达「写到哪、写多少」，
 * 钩子只能由代码在构造 sink 时注入。
 */
export interface WireDumpConfig {
  /** 是否启用（缺省关闭；CLI daemon 按此开关构造 sink） */
  enabled?: boolean;
  /** 落盘根目录；缺省 `<OCTOPI_HOME>/logs/llm-requests` */
  dir?: string;
  /** 每 session 保留的调用条数（环形，缺省 200） */
  maxCallsPerSession?: number;
  /** 单次请求体落盘上限（字节，缺省 8_000_000）；超出则只写索引 */
  maxBodyBytes?: number;
  /** 响应留痕（正文+finishReason）截断上限（字符，缺省 2_000） */
  maxResponseChars?: number;
}

/** sink 构造选项 = 配置 + 运行时身份解析 */
export interface WireDumpHookOptions extends WireDumpConfig {
  /** 调用瞬间解析当前 run 身份 */
  resolveContext?: () => WireDumpContext | undefined;
}

/** 一次捕获的输入（provider 侧已构造完毕的 wire body） */
export interface WireCaptureInput {
  provider: string;
  model: string;
  mode: 'chat' | 'stream';
  body: Record<string, unknown>;
}

/** 调用收尾信息 */
export interface WireCallResult {
  outcome: 'ok' | 'error' | 'abandoned';
  usage?: TokenUsage;
  /** 首个 chunk 到达耗时（仅 stream） */
  ttftMs?: number;
  durationMs: number;
  /** 失败原因（仅 error；由包装层从错误对象提取，观测专用） */
  error?: WireCallErrorInfo;
  /** 响应留痕（成功也记；内容过滤拒答是 200 内联） */
  response?: WireCallResponseInfo;
}

/**
 * 失败留痕
 *
 * 此前 result 记录只有 `outcome: 'error'`，一次 52 分钟停滞只能靠耗时反推原因。
 * 这里补上错误类型、消息、HTTP 状态码与流内心跳计数，使「上游静默」可被直接读出。
 */
export interface WireCallErrorInfo {
  /** 错误构造器名（TypeError / Error / AbortError …） */
  name?: string;
  /** 错误消息（截断，避免超长响应体撑爆索引） */
  message: string;
  /** 上游 HTTP 状态码（非 2xx 时由 provider 附加） */
  httpStatus?: number;
  /** 系统错误码（ECONNRESET / UND_ERR_SOCKET …） */
  code?: string;
  /** 流内保活心跳数：>0 表示上游连接活着但未产出内容 */
  keepalives?: number;
  /** 流内已产出的内容 chunk 数 */
  contentChunks?: number;
  /** 流内已读取字节数 */
  streamBytes?: number;
  /** 首个 wire 字节到达时刻（epoch ms）：区分「首包前静默」与「中段断流」 */
  firstBytesAt?: number;
  /** 最后一个 wire 字节到达时刻（epoch ms）：回答「被掐前 wire 到底动没动」 */
  lastBytesAt?: number;
  /** 是否读到协议终止（done / EOF） */
  sawEnd?: boolean;
  /** 回退链单节点预算耗尽时的预算值（毫秒）；存在即「节点只是慢」，非用户取消 */
  attemptBudgetMs?: number;
  /** stream-guard 伪 tool_use 拦截命中明细（命中即报已发告警，此处留痕） */
  seamHits?: import('./stream-guard.js').VendorSeamHit[];
}

/**
 * 响应留痕（成功也记）
 *
 * 内容过滤拒答常以 200 内联返回（reasoning 照常、正文被替换成罐头拒答），
 * 错误面完全看不出来；不记响应正文就无法回答「为什么被判 high risk」。
 */
export interface WireCallResponseInfo {
  /** 响应正文（截断至 maxResponseChars；content 增量累积，空正文不落字段） */
  text?: string;
  /** 推理增量汇总（同截断；部分拒答只留 reasoning，须一并留痕） */
  reasoning?: string;
  /** 响应中的工具调用原始留痕（见 {@link WireToolCallTrace}） */
  toolCalls?: WireToolCallTrace[];
  /** 结束原因（stop / tool_calls / length / error） */
  finishReason?: string;
}

/**
 * 响应中的工具调用原始留痕（OP-TOOL-1）
 *
 * 用途：OP-TOOL-1 事故（工具执行参数被 `…[N chars]` 降级标记污染）无法裁决
 * 「标记是模型原始输出就有，还是引擎在派发前替换」——请求 dump 只有输入侧，
 * 缺响应侧 tool_call 原文。这里把模型输出的 arguments **原文**留痕，
 * 复现时与会话落盘/实际执行的参数逐字对比即可一锤定音。
 */
export interface WireToolCallTrace {
  /** tool_call id（会话落盘的对账主键；缺失时按 index 聚合并标 ambiguous） */
  id?: string;
  name: string;
  /**
   * 模型原始 arguments 文本（stream 按增量拼接的原文；chat 无原文可用时
   * 为解析后对象的 JSON 序列化——此时非逐字节原始，以 `raw: false` 标注）
   */
  arguments: string;
  /**
   * arguments 全长（字符；`arguments` 被截断时大于其长度）。raw:true 时为
   * 原文长度；raw:false 时为序列化长度（非原文，长度指纹仅供参考）
   */
  argumentsChars: number;
  /** arguments 超出 {@link TOOL_CALL_ARGS_CAPTURE_CAP} 被显式截断（头+尾保全，绝不静默） */
  truncated?: true;
  /** arguments 是否为逐字节原文（stream=true；chat 序列化=false） */
  raw: boolean;
  /** 模型输出的 arguments 是非法 JSON、解析侧已丢原文（chat 路径的最坏情况，显式标注） */
  parseError?: true;
  /** 无法可靠区分 tool_call 边界（id 与 index 全缺时的聚合）：内容可能混入多条调用 */
  ambiguous?: true;
  /** 流是否完整走到 done（false = 断流/提前退出，args 可能只是半截，勿当全量证据） */
  complete?: boolean;
}

/**
 * 单条 tool_call arguments 留痕上限（字符）：超出则头+尾保全、中间显式省略
 * （降级标记是尾锚定形态，只留头部会挖掉唯一需要的证据——OP-TOOL-1 评审 M6）。
 * 与 {@link RESPONSE_CAPTURE_HARD_CAP} 同为捕获护栏常数；如运营上需要按部署
 * 调整再升配置字段（wire-dump 既有硬护栏先例：MAX_ERROR_MESSAGE_CHARS）。
 */
export const TOOL_CALL_ARGS_CAPTURE_CAP = 65_536;

/** 超限时保留的尾部长度（尾锚定证据区） */
const TOOL_CALL_ARGS_TAIL_KEEP = 16_384;

/**
 * chat 路径的 arguments 序列化（无原文可用；序列化失败不遮蔽真实响应）
 *
 * @param args - 解析后的参数对象
 * @returns JSON 文本（失败降级为 String()）
 */
function stringifyArgsForTrace(args: unknown): string {
  try {
    return JSON.stringify(args ?? {}) ?? String(args);
  } catch {
    return String(args);
  }
}

/**
 * 响应留痕构造：正文/推理为空时不落字段——chat 与 stream 共用同一形态，
 * 下游不得按 `text === ''` 与 `=== undefined` 分叉解读（对称性）。
 *
 * @param text - 响应正文
 * @param reasoning - 推理汇总
 * @param finishReason - 结束原因
 * @param toolCalls - 工具调用原始留痕（无工具调用时不传）
 * @returns 留痕对象；四项皆空时 undefined
 */
function buildWireResponse(
  text: string,
  reasoning: string,
  finishReason: string | undefined,
  toolCalls?: WireToolCallTrace[],
): WireCallResponseInfo | undefined {
  const info: WireCallResponseInfo = {};
  if (text.length > 0) info.text = text;
  if (reasoning.length > 0) info.reasoning = reasoning;
  if (toolCalls && toolCalls.length > 0) info.toolCalls = toolCalls;
  if (finishReason !== undefined) info.finishReason = finishReason;
  return Object.keys(info).length > 0 ? info : undefined;
}

/**
 * 构造单条 tool_call 留痕：全文留痕、超上限显式截断（记全长，不静默）
 *
 * @param name - 工具名
 * @param argsText - arguments 文本（stream 原文 / chat 序列化）
 * @param raw - 是否逐字节原文
 * @returns 留痕对象
 */
/**
 * 构造单条 tool_call 留痕：超上限时头+尾保全、中间显式省略（记全长，不静默）
 *
 * @param name - 工具名
 * @param argsText - arguments 文本（stream 原文 / chat 序列化）
 * @param raw - 是否逐字节原文
 * @param extra - id / complete / parseError / ambiguous 附加留痕
 * @returns 留痕对象
 */
function buildToolCallTrace(
  name: string,
  argsText: string,
  raw: boolean,
  extra: Pick<WireToolCallTrace, 'id' | 'complete' | 'parseError' | 'ambiguous'> = {},
): WireToolCallTrace {
  const overCap = argsText.length > TOOL_CALL_ARGS_CAPTURE_CAP;
  let argumentsText = argsText;
  if (overCap) {
    const headLen = TOOL_CALL_ARGS_CAPTURE_CAP - TOOL_CALL_ARGS_TAIL_KEEP;
    const omitted = argsText.length - headLen - TOOL_CALL_ARGS_TAIL_KEEP;
    argumentsText =
      `${argsText.slice(0, headLen)}` +
      `\n${elidedCharsMarker(omitted, 'wire-dump capture')}\n` +
      `${argsText.slice(-TOOL_CALL_ARGS_TAIL_KEEP)}`;
  }
  return {
    name,
    arguments: argumentsText,
    argumentsChars: argsText.length,
    ...(overCap ? { truncated: true as const } : {}),
    raw,
    ...extra,
  };
}

/** 单次调用的收尾句柄 */
export interface WireCallHandle {
  id: string;
  finish(result: WireCallResult): void;
}

/** provider 侧依赖的唯一接口 */
export interface WireDumpSink {
  capture(input: WireCaptureInput): WireCallHandle | undefined;
  /** 等待已排队写入落地 */
  flush(): Promise<void>;
}

/** 索引中的前缀单元（与 provider wire 消息一一对应） */
interface WireUnit {
  role: string;
  /** 该单元 JSON 序列化后的 UTF-16 字符数（与 `WirePrefixDiff.stableChars` 同单位） */
  len: number;
  /** 该单元 JSON 序列化后的短 hash */
  hash: string;
}

/** index.jsonl 的 request 行 */
export interface WireDumpRequestRecord {
  type: 'request';
  id: string;
  at: number;
  n: number;
  sessionId?: string;
  agentId?: string;
  runId?: string;
  provider: string;
  model: string;
  mode: 'chat' | 'stream';
  msgCount: number;
  chars: number;
  bodyBytes: number;
  /** 超出 maxBodyBytes：body 未落盘 */
  oversize: boolean;
  toolCount: number;
  toolsHash: string;
  roles: string[];
  lens: number[];
  hashes: string[];
  file?: string;
}

/** index.jsonl 的 result 行 */
export interface WireDumpResultRecord {
  type: 'result';
  id: string;
  at: number;
  outcome: 'ok' | 'error' | 'abandoned';
  durationMs: number;
  ttftMs?: number;
  error?: WireCallErrorInfo;
  response?: WireCallResponseInfo;
  usage?: {
    inputCachedTokens: number;
    inputUncachedTokens: number;
    inputCacheWriteTokens: number;
    inputReportedTokens?: number;
    outputTokens: number;
    cacheAware: boolean;
  };
}

export type WireDumpIndexRecord = WireDumpRequestRecord | WireDumpResultRecord;

/** 错误消息落盘上限（字符）：上游错误体可能带整段响应，撑爆索引无意义 */
const MAX_ERROR_MESSAGE_CHARS = 800;

/** 流式响应正文累积硬上限（字符）：装饰器层的内存护栏，最终截断在 sink 的 maxResponseChars */
const RESPONSE_CAPTURE_HARD_CAP = 16_384;

/**
 * 把错误提取成可落盘的留痕
 *
 * 只读取观测属性（Symbol 键），不解析 message 文本：分类决策依赖 message，
 * 落盘侧再做正则解析会让「记录」与「决策」两套口径漂移。
 *
 * @param err - 调用失败时的原始错误
 * @returns 可序列化的错误留痕
 */
export function describeWireError(err: unknown): WireCallErrorInfo {
  const isError = err instanceof Error;
  const message = isError ? err.message : String(err);
  const info: WireCallErrorInfo = {
    message: message.length > MAX_ERROR_MESSAGE_CHARS ? `${message.slice(0, MAX_ERROR_MESSAGE_CHARS)}…` : message,
  };
  if (isError && err.name) info.name = err.name;

  if (typeof err === 'object' && err !== null) {
    const code = (err as { code?: unknown }).code;
    if (typeof code === 'string') info.code = code;
  }

  const httpStatus = readHttpStatus(err);
  if (httpStatus !== undefined) info.httpStatus = httpStatus;

  // 回退链单节点预算耗尽：与「用户主动取消」在留痕里必须可辨，
  // 否则「节点只是慢」会被误读成「用户点了停止」。
  const budgetMs = readAttemptBudgetExhausted(err);
  if (budgetMs !== undefined) info.attemptBudgetMs = budgetMs;

  const diag = readStreamDiag(err);
  if (diag) {
    info.keepalives = diag.keepalives;
    info.contentChunks = diag.contentChunks;
    info.streamBytes = diag.bytes;
    info.firstBytesAt = diag.firstBytesAt;
    info.lastBytesAt = diag.lastBytesAt;
    info.sawEnd = diag.sawEnd;
    if (diag.seamHits && diag.seamHits.length > 0) info.seamHits = diag.seamHits;
  }

  return info;
}

/** 缺省落盘根目录 */
export function defaultWireDumpDir(): string {
  return join(getOctopiHome(), 'logs', 'llm-requests');
}

/**
 * 从 wire body 提取前缀单元文本（比对与落盘的唯一权威顺序）
 *
 * **本函数的单元序列 ≠ token 顺序**：缓存前缀的真实顺序是 `tools → system → messages`，
 * 而这里只产出 `system → messages`，tools 另记 `toolsHash`（见 {@link extractWireUnits}
 * 调用点）。tools 不能作为单元加入本序列：它一变整条前缀即失效，已由 diff 的
 * `toolsChanged → cacheableChars=0` 单独裁决，重复计入会把 stableChars 算错。
 *
 * dump 落盘 body 的 JSON **key 顺序**（`model/max_tokens/messages/system/tools`）只是
 * provider 代码里对象字面量的书写顺序，被 `JSON.stringify` 保留下来，
 * **同样不是 token 顺序**——翻看 dump 时若按 key 先后推断缓存结构会得出相反结论
 * （实测：摘要请求未命中仅 6,890 token = 尾部新增两条消息，system+tools 的 94,949
 * 字符一次未重算）。
 *
 * - OpenAI 形态：`body.messages`（system 作为 messages[0]）
 * - Anthropic 形态：顶层 `system`（字符串）+ `body.messages`；system 在 wire 语义
 *   上位于**messages 之前**（但仍晚于 tools）
 *
 * @param body - provider 实际发送的请求体
 * @returns 前缀单元（role + 该单元 JSON 文本）
 */
export function wireUnitPayloads(body: Record<string, unknown>): Array<{ role: string; text: string }> {
  const payloads: Array<{ role: string; text: string }> = [];
  const messages = Array.isArray(body.messages) ? (body.messages as unknown[]) : [];

  // 顶层 system 在 wire 语义上永远位于最前，无条件作为首单元：
  // 若某 body 同时含 inline system 消息（第三方 provider 可能如此），漏掉顶层 system
  // 会让它的变化完全不触发 divergence。OpenAI/Anthropic 都不会产生这种并存。
  const system = body.system;
  if (typeof system === 'string' && system.length > 0) {
    payloads.push({ role: 'system', text: JSON.stringify({ role: 'system', content: system }) });
  }

  for (const msg of messages) {
    const role =
      msg != null && typeof msg === 'object' && typeof (msg as { role?: unknown }).role === 'string'
        ? ((msg as { role: string }).role)
        : 'unknown';
    payloads.push({ role, text: JSON.stringify(msg ?? null) });
  }

  return payloads;
}

/**
 * 从 wire body 提取用于前缀比对的最小单元序列
 *
 * @param body - provider 实际发送的请求体
 * @returns 前缀单元（role/len/hash）
 */
export function extractWireUnits(body: Record<string, unknown>): WireUnit[] {
  return wireUnitPayloads(body).map((p) => ({ role: p.role, len: p.text.length, hash: shortHash(p.text) }));
}

/** 目录名安全化：sessionId 可能含 `:` `/` 等 */
export function sanitizeSessionDirName(sessionId: string): string {
  return sessionId.replace(/[^A-Za-z0-9._-]/g, '_') || '_unknown';
}

/**
 * 创建 wire dump sink
 *
 * @param options - 落盘目录 / 环形上限 / 身份解析
 * @returns sink；capture 返回的句柄用于回填结果
 */
export function createWireDumpSink(options: WireDumpHookOptions = {}): WireDumpSink {
  const rootDir = options.dir ?? defaultWireDumpDir();
  const maxCalls = options.maxCallsPerSession ?? 200;
  const maxBodyBytes = options.maxBodyBytes ?? 8_000_000;
  const maxResponseChars = options.maxResponseChars ?? 2_000;
  const resolveContext = options.resolveContext;

  let seq = 0;
  let queue: Promise<void> = Promise.resolve();
  // 调用 id 的实例段：同进程内可能有多个 sink（daemon + 一次 CLI run），
  // 各自 seq 从 1 起、Date.now() 同毫秒，只靠 at+seq 会撞 id，裁剪时连新行一起删掉
  const instanceTag = randomBytes(4).toString('hex');
  /** session 目录 → 已写调用 id（升序），用于环形裁剪 */
  const writtenBySession = new Map<string, string[]>();
  const primedSessions = new Set<string>();

  const enqueue = (task: () => void): void => {
    queue = queue.then(() => task()).catch(() => {
      // 观测 fail-open：写盘失败绝不影响请求路径（唯一失败面是本模块自身的 IO）
    });
  };

  const sessionDirPath = (sessionId: string): string =>
    join(rootDir, sanitizeSessionDirName(sessionId));

  /**
   * 首次写入某 session 时，用磁盘现有索引恢复环形状态（进程重启不覆盖旧文件）
   *
   * 以 index.jsonl 的 request 行顺序为准：oversize 调用没有 body 文件，只扫目录会漏掉它们，
   * 导致这些行的环形逐出永远不发生。旧目录（索引尚未生成）才退回按 body 文件名恢复。
   */
  const primeSession = (dir: string): void => {
    if (primedSessions.has(dir)) return;
    primedSessions.add(dir);
    const indexPath = join(dir, 'index.jsonl');
    try {
      if (existsSync(indexPath)) {
        const ids = readFileSync(indexPath, 'utf8')
          .split('\n')
          .filter((line) => line.trim().length > 0)
          .map((line) => {
            try {
              const rec = JSON.parse(line) as WireDumpIndexRecord;
              return rec.type === 'request' ? rec.id : null;
            } catch {
              // 半行（进程被杀）没有 id 可供恢复；后续行仍可读
              return null;
            }
          })
          .filter((id): id is string => id != null);
        writtenBySession.set(dir, ids);
        return;
      }
      if (!existsSync(dir)) return;
      const ids = readdirSync(dir)
        .filter((f) => f.endsWith('.json'))
        .map((f) => f.slice(0, -'.json'.length))
        .sort(compareCallIds);
      writtenBySession.set(dir, ids);
    } catch {
      writtenBySession.set(dir, []);
    }
  };

  /** 环形裁剪：删除最旧 body 文件并压缩索引（保持 index 与现存 body 一致） */
  const trimSession = (dir: string): void => {
    const ids = writtenBySession.get(dir) ?? [];
    if (ids.length <= maxCalls) return;
    const remove = ids.splice(0, ids.length - maxCalls);
    const removeSet = new Set(remove);
    for (const id of remove) {
      try {
        unlinkSync(join(dir, `${id}.json`));
      } catch {
        // 文件可能已被人工清理；索引压缩仍按 removeSet 进行
      }
    }
    const indexPath = join(dir, 'index.jsonl');
    try {
      if (!existsSync(indexPath)) return;
      const records = readFileSync(indexPath, 'utf8')
        .split('\n')
        .filter((line) => line.trim().length > 0)
        .map((line) => {
          try {
            return JSON.parse(line) as WireDumpIndexRecord;
          } catch {
            return null;
          }
        })
        .filter((rec): rec is WireDumpIndexRecord => rec != null)
        .filter((rec) => !removeSet.has(rec.id));
      // 没有对应 request 行的 result（旧数据/人工删行后）一并清掉，避免孤儿行无限累积
      const liveIds = new Set(records.filter((rec) => rec.type === 'request').map((rec) => rec.id));
      const kept = records
        .filter((rec) => rec.type === 'request' || liveIds.has(rec.id))
        .map((rec) => JSON.stringify(rec));
      writeFileSync(indexPath, kept.length > 0 ? `${kept.join('\n')}\n` : '');
    } catch {
      // 索引压缩失败仅导致索引偏大；body 已删，diff 侧按缺失 body 降级为纯 hash 比对
    }
  };

  const capture = (input: WireCaptureInput): WireCallHandle => {
    const ctx = resolveContext?.();
    const sessionId = ctx?.sessionId ?? '_unscoped';
    const dir = sessionDirPath(sessionId);
    const at = Date.now();
    seq += 1;
    const n = seq;
    // 实例段保证跨 sink / 跨进程唯一：at+seq 在同毫秒内会重复
    const id = `${at}-${n}-${instanceTag}`;

    // 序列化/哈希在调用方线程完成：body 在此刻定型（排队期间不会被后续代码改写），
    // 只有落盘 I/O 进入队列——「不阻塞调用方」指不等待磁盘。
    const units = extractWireUnits(input.body);
    const bodyJson = JSON.stringify(input.body);
    const bodyBytes = Buffer.byteLength(bodyJson, 'utf8');
    const oversize = bodyBytes > maxBodyBytes;
    const toolJson = input.body.tools ? JSON.stringify(input.body.tools) : '';
    const toolsHash = toolJson ? shortHash(toolJson) : '';
    const chars = units.reduce((sum, u) => sum + u.len, 0);

    const request: WireDumpRequestRecord = {
      type: 'request',
      id,
      at,
      n,
      sessionId: ctx?.sessionId,
      agentId: ctx?.agentId,
      runId: ctx?.runId,
      provider: input.provider,
      model: input.model,
      mode: input.mode,
      msgCount: units.length,
      chars,
      bodyBytes,
      oversize,
      toolCount: Array.isArray(input.body.tools) ? (input.body.tools as unknown[]).length : 0,
      toolsHash,
      roles: units.map((u) => u.role),
      lens: units.map((u) => u.len),
      hashes: units.map((u) => u.hash),
      file: oversize ? undefined : `${id}.json`,
    };

    enqueue(() => {
      mkdirSync(dir, { recursive: true });
      primeSession(dir);
      if (!oversize) {
        writeFileSync(join(dir, `${id}.json`), bodyJson);
      }
      const ids = writtenBySession.get(dir) ?? [];
      ids.push(id);
      writtenBySession.set(dir, ids);
      appendFileSync(join(dir, 'index.jsonl'), `${JSON.stringify(request)}\n`);
      trimSession(dir);
    });

    return {
      id,
      finish: (result) => {
        const record: WireDumpResultRecord = {
          type: 'result',
          id,
          at: Date.now(),
          outcome: result.outcome,
          durationMs: Math.max(0, Math.round(result.durationMs)),
          ttftMs: result.ttftMs != null ? Math.max(0, Math.round(result.ttftMs)) : undefined,
          ...(result.error ? { error: result.error } : {}),
          ...(result.response
            ? {
                response: {
                  ...result.response,
                  ...(result.response.text != null
                    ? { text: result.response.text.slice(0, maxResponseChars) }
                    : {}),
                  ...(result.response.reasoning != null
                    ? { reasoning: result.response.reasoning.slice(0, maxResponseChars) }
                    : {}),
                },
              }
            : {}),
          usage: result.usage
            ? {
                inputCachedTokens: result.usage.inputCachedTokens,
                inputUncachedTokens: result.usage.inputUncachedTokens,
                inputCacheWriteTokens: result.usage.inputCacheWriteTokens,
                inputReportedTokens: result.usage.inputReportedTokens,
                outputTokens: result.usage.outputTokens,
                cacheAware: result.usage.cacheAware,
              }
            : undefined,
        };
        enqueue(() => {
          // 该调用的 request 行已被环形裁剪（长流式调用可能在收尾前被逐出）：
          // 再追加 result 只会留下永远不被逐出的孤儿行，直接丢弃
          const ids = writtenBySession.get(dir);
          if (!ids?.includes(id)) return;
          appendFileSync(join(dir, 'index.jsonl'), `${JSON.stringify(record)}\n`);
        });
      },
    };
  };

  return {
    capture,
    flush: () => queue,
  };
}

/** 16 位短 hash（sha256 前 8 字节）——足够区分前缀单元，日志体积可控 */
function shortHash(text: string): string {
  return createHash('sha256').update(text).digest('hex').slice(0, 16);
}

/**
 * 调用 id 形如 `<at>-<n>-<instanceTag>`：按 `at`、`n` 数值比较，其余段按字符串
 *
 * 整体字典序会把 `n=10` 排到 `n=2` 之前，环形逐出会因此删错调用。
 *
 * @param a - 调用 id
 * @param b - 调用 id
 * @returns 比较结果（<0 / 0 / >0）
 */
function compareCallIds(a: string, b: string): number {
  const pa = a.split('-');
  const pb = b.split('-');
  for (let i = 0; i < Math.max(pa.length, pb.length); i++) {
    const sa = pa[i] ?? '';
    const sb = pb[i] ?? '';
    const na = Number(sa);
    const nb = Number(sb);
    if (sa !== '' && sb !== '' && Number.isFinite(na) && Number.isFinite(nb)) {
      if (na !== nb) return na - nb;
    } else if (sa !== sb) {
      return sa < sb ? -1 : 1;
    }
  }
  return 0;
}

// ── Provider 装饰器 ──

/** provider 侧可选的 wire body 构造能力（与内部发送路径共用同一 builder） */
export interface WireBodyBuilder {
  /**
   * 构造实际发送的请求体
   *
   * @param request - 原始 LLM 请求
   * @param mode - chat 或 stream（stream 会附加流式开关）
   * @returns 与 provider 内部发送的 body 一致的对象
   */
  wireBodyFor(request: LLMRequest, mode: 'chat' | 'stream'): Record<string, unknown>;
}

/**
 * 给 provider 套一层 wire dump 装饰器
 *
 * 请求体由 provider 自己的 `wireBodyFor` 构造（同一 builder），装饰器只负责落盘与计时；
 * 不支持该能力的 provider 原样透传（不落盘）。
 *
 * @param inner - 真实 provider
 * @param sink - 落盘 sink
 * @returns 透传装饰器
 */
export function withWireDump(inner: ModelProvider, sink: WireDumpSink): ModelProvider {
  const builder = inner as Partial<WireBodyBuilder>;
  const buildBody = (request: LLMRequest, mode: 'chat' | 'stream'): Record<string, unknown> | null => {
    if (typeof builder.wireBodyFor !== 'function') return null;
    try {
      return builder.wireBodyFor.call(inner, request, mode);
    } catch {
      // 观测 fail-open：body 构造失败绝不能影响真实请求（唯一失败面是本模块自身的判定）
      return null;
    }
  };
  const modelOf = (request: LLMRequest): string => request.model ?? inner.defaultModel ?? '';
  /** 捕获失败（hash/序列化异常）不得影响真实请求 */
  const tryCapture = (request: LLMRequest, mode: 'chat' | 'stream'): WireCallHandle | undefined => {
    try {
      const body = buildBody(request, mode);
      if (!body) return undefined;
      return sink.capture({ provider: inner.name, model: modelOf(request), mode, body });
    } catch {
      return undefined;
    }
  };

  return {
    name: inner.name,
    defaultModel: inner.defaultModel,
    models: inner.models,
    isAvailable: () => inner.isAvailable(),
    getModelInfo: (modelName: string) => inner.getModelInfo(modelName),
    getModelInfos: () => inner.getModelInfos(),
    getThinkingLevels: (modelName?: string) => inner.getThinkingLevels?.(modelName),
    chat: async (request) => {
      const handle = tryCapture(request, 'chat');
      const startedAt = Date.now();
      try {
        const res = await inner.chat(request);
        let toolCalls: WireToolCallTrace[] | undefined;
        if (res.toolCalls?.length) {
          toolCalls = res.toolCalls.map((tc) =>
            buildToolCallTrace(tc.name, stringifyArgsForTrace(tc.arguments), false, {
              ...(tc.id ? { id: tc.id } : {}),
              complete: true,
              // 解析失败原文已丢（call-model 就地置 {}）：必须显式标注，防误当全量证据
              ...(tc.argumentsParseError !== undefined ? { parseError: true as const } : {}),
            }),
          );
        }
        handle?.finish({
          outcome: 'ok',
          usage: res.usage,
          durationMs: Date.now() - startedAt,
          response: buildWireResponse(res.content, res.reasoning ?? '', res.finishReason, toolCalls),
        });
        return res;
      } catch (err) {
        handle?.finish({ outcome: 'error', durationMs: Date.now() - startedAt, error: describeWireError(err) });
        throw err;
      }
    },
    stream: async function* (request) {
      const handle = tryCapture(request, 'stream');
      if (!handle) {
        yield* inner.stream(request);
        return;
      }
      const startedAt = Date.now();
      let ttftMs: number | undefined;
      let usage: TokenUsage | undefined;
      let sawDone = false;
      let completed = false;
      let failed = false;
      let failedErr: unknown;
      /** 响应留痕累积（收尾统一截断；硬上限防流式长输出撑内存） */
      let responseText = '';
      let reasoningText = '';
      let contentChunksSeen = 0;
      let finishReason: string | undefined;
      /**
       * tool_call 原文留痕（OP-TOOL-1 裁决物证）：优先按 id 聚合、退化按 index，
       * id 与 index 全缺时聚到同一槽并显式标 ambiguous（宁可标不可伪精确）
       */
      const toolCallTraces = new Map<string, { id?: string; name: string; args: string; ambiguous?: true }>();
      const AMBIGUOUS_KEY = '\u0000ambiguous';
      try {
        for await (const chunk of inner.stream(request)) {
          if (ttftMs == null) ttftMs = Date.now() - startedAt;
          if (chunk.type === 'done') {
            sawDone = true;
            finishReason = chunk.finishReason;
          }
          if (chunk.type === 'tool_call' && chunk.toolCall) {
            const tc = chunk.toolCall;
            const key = tc.id ?? (tc.index !== undefined ? `idx:${tc.index}` : AMBIGUOUS_KEY);
            const existing = toolCallTraces.get(key);
            const entry = existing ?? { name: '', args: '' };
            if (tc.id) entry.id = tc.id;
            if (tc.name) entry.name = tc.name;
            entry.args += tc.arguments ?? '';
            if (existing && key === AMBIGUOUS_KEY) entry.ambiguous = true;
            toolCallTraces.set(key, entry);
          }
          // done 携带全文的实现：仅当本流没有 content 增量时采用，避免正文重复一份
          if (chunk.type === 'content' && typeof chunk.content === 'string') {
            contentChunksSeen += 1;
            responseText += chunk.content;
          } else if (chunk.type === 'reasoning' && typeof chunk.content === 'string') {
            reasoningText += chunk.content;
          } else if (chunk.type === 'done' && typeof chunk.content === 'string' && contentChunksSeen === 0) {
            responseText += chunk.content;
          }
          // usage 通常只在 done chunk 上；任何 chunk 携带都取，避免缺哨兵时丢掉已消耗额度
          if (chunk.usage) usage = chunk.usage;
          yield chunk;
        }
        completed = true;
      } catch (err) {
        failed = true;
        failedErr = err;
        throw err;
      } finally {
        const toolCalls = [...toolCallTraces.values()].map((entry) =>
          buildToolCallTrace(entry.name, entry.args, true, {
            ...(entry.id ? { id: entry.id } : {}),
            ...(entry.ambiguous ? { ambiguous: true as const } : {}),
            // 断流/提前退出的半截捕获必须与全量可辨（勿误判「模型只输出了一半」）
            complete: sawDone || completed,
          }),
        );
        // 单个超大 chunk 也能顶穿上限：截断必须在累积之后
        const response = buildWireResponse(
          responseText.slice(0, RESPONSE_CAPTURE_HARD_CAP),
          reasoningText.slice(0, RESPONSE_CAPTURE_HARD_CAP),
          finishReason,
          toolCalls,
        );
        handle.finish({
          // 正常读完但服务端没发 done 哨兵（代理断流/兼容实现）不等于消费者放弃：
          // 判 abandoned 会把真实完成记成"提前中断"，并误报给 llm-diff
          outcome: failed ? 'error' : sawDone || completed ? 'ok' : 'abandoned',
          usage,
          ttftMs,
          durationMs: Date.now() - startedAt,
          ...(response ? { response } : {}),
          ...(failed ? { error: describeWireError(failedErr) } : {}),
        });
      }
    },
    // 转发 dispose：否则 wire dump 开启时，退役/停机回收会对装饰实例静默失效
    ...(typeof inner.dispose === 'function' ? { dispose: () => inner.dispose?.() } : {}),
  };
}
