/**
 * Compact 引擎 — 头尾保护 + 中间段摘要 + 截断兜底
 *
 * 会话 E4 状态与 Session 持久化不在此域。
 *
 * @module harness/context/capabilities/compact/engine
 */

import type { Message } from '@octopi-agent/core/types.js';
import { getTextContent } from '@octopi-agent/core/types.js';
import { elidedCharsMarker } from '@octopi-agent/core/elision.js';
import { isCannedRefusalText } from '@octopi-agent/core/loop/canned-refusal.js';
import type { LLMMessage, LLMToolDefinition } from '@octopi-agent/core/interfaces/model-provider.js';
import { HeuristicTokenEstimator } from '../../token-estimator.js';
import { toolResultBody } from '../../tool-result-body.js';
import { buildPolicyRegistry } from '../summary/resolver.js';
import type { SummaryPolicy } from '../summary/types.js';
import {
  buildHandoverPrompt,
  buildHandoverUserContent,
  clampSummaryProviderCap,
  handoverTemplatePresent,
} from './handover.js';
import { asSummaryMessage, MECHANICAL_NOTICE_STRUCTURAL } from './messages.js';
import { alignViewSplit } from './view-split.js';
import { mechanicalDegrade } from './mechanical.js';
import { estimateLLMMessages } from '../../token-estimator.js';
import type {
  CompactEngine,
  CompactMode,
  CompactOptions,
  CompactOutcome,
  CompactTokenEstimator,
  CreateCompactEngineOptions,
} from './types.js';

function defaultEstimator(): CompactTokenEstimator {
  const e = new HeuristicTokenEstimator();
  return {
    estimateMessages: (m) => e.estimateMessages(m),
    estimateText: (t) => e.estimateText(t),
  };
}

/** 摘要任务/指令/合并语义已单源化到 ./handover.ts（F8 模板统一）——此处仅保留算法与闸门。 */

/** 针对性加严重试指令（2026-12-04 修复④）：按判定原因 + 命中字面量定制，替代通用禁令。
 *
 * 为什么废弃通用「Do not copy input lines」：它与交接书模板的证据要求（④ Evidence
 * pointers：引文件路径/commit id/测试名/错误串）结构性互斥——指令在命令模型违反模板。
 * 2026-11-13（证据行回声误伤）与 2026-12-04（`[tool]` 日志引用误伤）两次事故同属
 * 这一冲突家族。针对性指令只约束**形态**（引用保持在反引号内、不续写对话体），
 * 不禁止引用本身。
 *
 * F15 反自命中：命中的字面量以反引号包裹给出——闸门对反引号内容豁免且角色标记
 * 大小写敏感（修复②③），指令里带字面量不再可能被闸门判中。
 *
 * @param verdict - 首次判定结论（含命中明细）
 * @returns 追加到尾部 user 指令的加严文本
 */
function buildStrictRetrySuffix(verdict: ContaminationResult): string {
  const hitLiterals = (verdict.hits ?? [])
    .slice(0, 3)
    .map((h) => `\`${h.literal.replace(/`/g, '')}\``)
    .join(', ');
  const hitNote = hitLiterals
    ? ` Your previous attempt contained transcript-shaped strings such as ${hitLiterals} - quote such strings only inside backticks.`
    : '';
  switch (verdict.reason) {
    case 'canned_refusal':
      return '\n\nIMPORTANT: your previous attempt was a refusal, not a summary. Produce the handoff summary in the required four-section structure.';
    case 'verbatim_echo':
      return (
        `\n\nIMPORTANT: your previous attempt replayed input passages (about ${verdict.echo?.hitChars ?? 0} echoed characters). ` +
        `Write fresh prose only; keep evidence pointers to short file paths / ids instead of copying whole input lines.${hitNote}`
      );
    case 'transcript_shape':
      return (
        '\n\nIMPORTANT: your previous attempt continued the dialogue transcript instead of summarizing. ' +
        'Write ONLY the fresh handoff summary in the required four-section structure - no dialogue transcript, ' +
        `no role-marker lines, no raw tool-call syntax (describe calls in words).${hitNote}`
      );
    default:
      return '\n\nIMPORTANT: write fresh prose only - no dialogue transcript, no role-marker lines, no tool-call syntax.';
  }
}

/** 代码留白（形状判据豁免区，2026-12-04 修复②）：fenced code block 与 inline code span
 * 的内容不判形状。摘要把日志/代码/命令输出放反引号里引用是模板要求的证据行为
 * （F4：引用≠污染）——2026-12-04 误伤事故的直接根因（`[tool] file_list` 在反引号内
 * 被角色标记判据命中）。
 *
 * 围栏只豁免**闭合**的（评审 m2）：未闭合的 ``` 一路吞到文末会把截断输出的后半段
 * 判据全部关掉——而截断恰恰是闸门最该工作的时刻。未闭合围栏的内容照常判形状；
 * 闭合围栏里的成段复读逃过形状判据，但回声判据（规则三）在全量文本上生效，逃不掉。
 * 已知 give-up：闭合围栏内的**零星**形状痕迹不可见（不成段即不构成复读）。 */
function blankCodeRegions(text: string): string {
  return text
    .replace(/```[\s\S]*?```/g, (m) => m.replace(/[^\n]/g, ' '))
    .replace(/`[^`\n]*`/g, (m) => ' '.repeat(m.length));
}

/** 形状判据（2026-12-04 修复② 收窄）：只认**结构位**的转录体痕迹。
 *
 * 收窄前是 anywhere + 大小写不敏感的 `\[(ASSISTANT|USER|TOOL|SYSTEM)\]`，把正文引用的
 * 小写 `[tool]`（`octopi run` 的 stdout 日志格式，事故会话里出现 81 次）判成对话体
 * 续写 → 摘要被拒 → 加严重试再拒 → 机械截断。收窄原则：判据测「输出整体是转录体」
 * 这个结构退化，不测「正文提到过转录体词汇」——
 * - 角色标记：行首 + 大写（与 formatMessagesAsText 实际产出 `[TOOL]`/`[ASSISTANT(id)]`
 *   同形；小写日志引用不命中）；
 * - 对话体行：行首 `Assistant:/Human:/User:/System:`（他家转录体的行首形态）；
 * - 工具标签：行首 `Tool Calls:`/`Tool Results:`（渲染器的结构标签行）；
 * - 工具调用语法：anywhere（词表足够特异，正文误伤罕见），但代码区豁免。 */
const TRANSCRIPT_ROLE_MARKER = /^\[(ASSISTANT|USER|TOOL|SYSTEM)(\([^\)\n]{1,64}\))?\](?=[ \t]|$)/m;
const TRANSCRIPT_DIALOGUE_LINE = /^[ \t]*(Assistant|Human|User|System):/im;
const TRANSCRIPT_TOOL_LABEL = /^Tool (Calls|Results):/m;
const TRANSCRIPT_TOOL_SYNTAX = /<function[=_]|<\/?tool_call|<invoke[ \t]|<\/?tool_use|<parameter[ >]|antml:/i;

/** 单条形状命中（取证留痕，2026-12-04 修复⑤） */
export interface ShapeHit {
  /** 命中的判据名 */
  rule: 'role_marker' | 'dialogue_line' | 'tool_label' | 'tool_syntax';
  /** 命中字面量（单行化） */
  literal: string;
  /** 命中位置（代码留白后文本的偏移） */
  index: number;
  /** 上下文片段（前后各 ~40 字符，单行化、有界） */
  excerpt: string;
}

/** 单个判据最多留痕的命中数（取证有界；必须 ≥ SHAPE_DENSITY_HARD_MIN，否则密度硬判
 * 在单判据密集命中时永远够不到线——留痕上限不得裁掉裁决依据） */
const SHAPE_HITS_PER_RULE = 8;

/** 形状命中密度硬判线（2026-12-04 修复③ 的保守下限）：零星命中 + 标题在位 = 引用
 * 误伤（软信号放行）；≥N 条结构位命中 = 输出整体携带转录结构（粘连的转录尾巴），
 * 标题救不了，必须硬判——否则「四段标题 + 转录尾巴」的半退化输出会被放行。 */
const SHAPE_DENSITY_HARD_MIN = 5;

/** 单行化 + 截断（取证片段/错误消息用） */
function toSingleLine(s: string): string {
  return s.replace(/\s+/g, ' ').trim();
}

/**
 * 提取形状命中（含取证片段）：在代码留白后的文本上跑结构位判据。
 *
 * @param text - 模型输出（原始文本；内部自行做代码留白）
 * @returns 命中列表（按位置排序；含字面量/偏移/上下文片段）
 */
export function detectShapeHits(text: string): ShapeHit[] {
  const stripped = blankCodeRegions(text);
  const hits: ShapeHit[] = [];
  const rules: Array<[ShapeHit['rule'], RegExp]> = [
    ['role_marker', TRANSCRIPT_ROLE_MARKER],
    ['dialogue_line', TRANSCRIPT_DIALOGUE_LINE],
    ['tool_label', TRANSCRIPT_TOOL_LABEL],
    ['tool_syntax', TRANSCRIPT_TOOL_SYNTAX],
  ];
  for (const [rule, re] of rules) {
    const global = new RegExp(re.source, re.flags.includes('g') ? re.flags : `${re.flags}g`);
    let m: RegExpExecArray | null;
    let count = 0;
    while ((m = global.exec(stripped)) !== null && count < SHAPE_HITS_PER_RULE) {
      const start = Math.max(0, m.index - 40);
      const end = Math.min(stripped.length, m.index + m[0].length + 40);
      hits.push({
        rule,
        literal: toSingleLine(m[0]).slice(0, 64),
        index: m.index,
        excerpt: toSingleLine(stripped.slice(start, end)).slice(0, 160),
      });
      count += 1;
      if (m[0].length === 0) global.lastIndex += 1;
    }
  }
  hits.sort((a, b) => a.index - b.index);
  return hits;
}

/** 回声判据参数（2026-11-13 修正，见 {@link detectSummaryContamination} 的规则三说明） */
export interface EchoVerdict {
  hits: number;
  hitChars: number;
  textChars: number;
  contaminated: boolean;
}

/** 单行最短长度：短于此的片段（标题、表头、空行）重复出现不构成复读证据 */
const ECHO_MIN_LINE_CHARS = 40;

/** 回声占比阈值：命中的输入字符占输出 ≥ 该比例才判复读。
 *
 * 修正前是「命中 ≥3 行」的计数分支，与四段式模板的「④ Evidence pointers」要求
 * 直接冲突——模板要求写文件路径/commit id/测试名，而这些行几乎必然 ≥40 字符且
 * 逐字出现在输入里。三条合法证据就触发整包重发（2026-11-13 实测：348k token、
 * +59s）。判据改为纯比例：复读的本质是「输出基本就是输入的回声」，与命中几条
 * 无关；引用三条短路径（占比极低）不应与复读整段正文等价。 */
const ECHO_RATIO_THRESHOLD = 0.6;

/**
 * 判定 `text` 是否构成对 `sourceText` 的逐字复读。
 *
 * 判据是**长度占比**而非行数：复读的失效模式是「输出基本等于输入片段」，而不是
 * 「引用了若干条证据」。四条以上互不相同的证据行如果只占输出很小比例，仍是合法
 * 交接书（模板明确允许引用证据行）。
 *
 * @param text - 模型输出
 * @param sourceText - 回声比对源
 * @returns 命中量与判定
 */
export function evaluateEcho(text: string, sourceText: string): EchoVerdict {
  let hits = 0;
  let hitChars = 0;
  // 逐行比对：只统计 ≥ ECHO_MIN_LINE_CHARS 的行，且同一行只计一次（split 会产出重复行）
  for (const line of new Set(sourceText.split('\n').map((l) => l.trim()))) {
    if (line.length < ECHO_MIN_LINE_CHARS) continue;
    if (!text.includes(line)) continue;
    hits += 1;
    hitChars += line.length;
  }
  const textChars = text.length;
  const contaminated = hitChars >= ECHO_MIN_LINE_CHARS && hitChars >= textChars * ECHO_RATIO_THRESHOLD;
  return { hits, hitChars, textChars, contaminated };
}

/**
 * 回声命中是否**全部**落在代码区（引文性回声 = 误伤家族，评审 M1 修正）：
 * 复读散文/未加引号的原文出现在代码区外 → 真复读；只在反引号/围栏内出现的长行
 * 是模板要求的证据引用（F4：引用≠污染）。
 *
 * 这是「误伤类不重试」的机制性判据：2026-11-13 的证据行误伤已由 0.6 比例判据
 * 解决（纯引用够不到 60%），`templateOk && echo` 的绝大多数是**真复读**
 * （2026-10-28 失效模式）——把「标题在位」当误伤信号会剥夺闸门最该救的场景
 * 的唯一一次重试（评审 M1 探针实证）。只有「回声全是引文」才说明重试只会
 * 逼模型砍证据换通过。
 *
 * @param text - 模型输出
 * @param sourceText - 回声比对源
 * @returns 是否至少有一条回声命中、且无一条以非引用形态出现
 */
function echoHitsAreCitationsOnly(text: string, sourceText: string): boolean {
  const stripped = blankCodeRegions(text);
  let sawHit = false;
  for (const line of new Set(sourceText.split('\n').map((l) => l.trim()))) {
    if (line.length < ECHO_MIN_LINE_CHARS) continue;
    if (!text.includes(line)) continue;
    sawHit = true;
    if (!stripped.includes(line)) continue;
    return false;
  }
  return sawHit;
}

/** 污染判定结果（含可观测明细）。`reason` 为 null = 通过（可能带软信号命中）。 */
export interface ContaminationResult {
  reason: 'canned_refusal' | 'transcript_shape' | 'verbatim_echo' | null;
  /** 回声明细（已做回声比对时填充，无论是否判污染） */
  echo?: EchoVerdict;
  /** 正向模板校验（修复①）：交接书四段标题在位。调节器——缺位本身不否决任何输出，
   *  只加重形状/回声信号的严重度（真续写产不出四段标题） */
  templateOk: boolean;
  /** 形状命中明细（修复⑤；软信号也留痕）。缺省 = 无命中 */
  hits?: ShapeHit[];
  /** 判定为污染时是否值得针对性重试（修复④）：false = 引文性回声误伤
   *  （{@link echoHitsAreCitationsOnly}），重试只会逼模型砍模板必需的证据换通过，
   *  直接降级、不烧第二次全价请求 */
  retryable?: boolean;
}

/**
 * 输出闸门：判定摘要输出是否污染（回声/对话体续写）。
 *
 * 失效模式（2026-10-28 实测）：模型把对话样本当语料续写，产出「assistant 半句 + 逐字
 * tool-call」的原文复读，使折叠掉的中段信息全丢。
 *
 * 判定阶梯（2026-12-04 重构，规则零为正向校验；评审 M2 后为**合并裁决**而非 return
 * 优先级——结构证据先于回声定性，密度信号不被回声分支短路）：
 * 0. `templateOk`（{@link handoverTemplatePresent}）——正向结构校验，**调节器**：
 *    标题在位时零星形状命中降为软信号（留痕不否决）；标题缺位时形状命中硬判。
 * 1. `canned_refusal` —— 正文恰为内容过滤罐头拒答（整段精确匹配，长输出不可能命中）。
 * 2. `transcript_shape` —— **结构位**形状命中（修复② 收窄：代码豁免/行首/大小写
 *    敏感，见 {@link detectShapeHits}）。硬判条件 = 命中密集（粘连的转录尾巴，
 *    标题救不了；**回声同时命中时也以此定性**——结构退化是机制，回声只是伴随）
 *    或缺模板结构（真续写产不出四段标题）；否则软信号。
 * 3. `verbatim_echo` —— **按长度占比**判复读（见 {@link evaluateEcho}；2026-11-13
 *    拍板的比例判据未改）。硬判。retryable 判据（评审 M1 修正）：只有「回声命中
 *    全部落在代码区」（{@link echoHitsAreCitationsOnly}，引文性回声）才是误伤类
 *    不重试——散文复读（2026-10-28 失效模式）必须保留唯一一次针对性重试。
 *
 * 「模板缺位」单独**不**否决任何输出：无标题但干净的散文摘要携带内容，不是本闸门
 * 守护的静默失忆——把好摘要拒掉只会换来机械降级，同样是丢内容（2026-12-04 教训）。
 *
 * 规则三的判据在 2026-11-13 由「命中 ≥3 行」改为「命中字符占比 ≥60%」：旧计数分支
 * 与四段式模板的证据行要求结构性冲突——模板要求写文件路径/commit id/测试名，这些行
 * 几乎必然 ≥40 字符且逐字出现在输入里，三条合法证据即触发整包重发。
 *
 * @param text - 模型输出
 * @param sourceText - 「模型实际看到的会话文本」投影（回声比对源；不得含指令本身——
 *   指令的四段式标题会合法出现在输出里）
 * @returns 判定结果（含命中/回声明细，供可观测上报与取证）
 */
export function inspectSummaryOutput(text: string, sourceText?: string): ContaminationResult {
  const templateOk = handoverTemplatePresent(text);
  // 内容过滤罐头拒答：网关 200 内联拒答（正文被替换成固定英文罐头）不是摘要，
  // 一律判污染——交由既有的「一次针对性加严重试 → 二次抛错降级」链路处理
  if (isCannedRefusalText(text)) {
    return { reason: 'canned_refusal', templateOk, retryable: true };
  }
  const hits = detectShapeHits(text);
  const echo = sourceText ? evaluateEcho(text, sourceText) : undefined;
  // 合并裁决（评审 M2）：结构证据先于回声定性——密度命中 = 输出整体携带转录结构，
  // 「标题 + 粘连转录尾巴 + 成段复读」按 transcript_shape 记账，密度信号不被短路
  if (echo?.contaminated && hits.length >= SHAPE_DENSITY_HARD_MIN) {
    return { reason: 'transcript_shape', echo, templateOk, hits, retryable: true };
  }
  if (echo?.contaminated) {
    // 误伤类不重试（修复④；评审 M1 修正判据）：只有引文性回声（命中全在代码区）
    // 才是误伤——重试只会逼模型砍模板必需的证据换通过，直接降级留痕。
    // 散文复读是真污染（2026-10-28 失效模式），必须保留唯一一次针对性重试。
    const citationOnly = echoHitsAreCitationsOnly(text, sourceText!);
    return {
      reason: 'verbatim_echo',
      echo,
      templateOk,
      ...(hits.length > 0 ? { hits } : {}),
      retryable: !(templateOk && citationOnly),
    };
  }
  if (hits.length > 0 && (hits.length >= SHAPE_DENSITY_HARD_MIN || !templateOk)) {
    return { reason: 'transcript_shape', echo, templateOk, hits, retryable: true };
  }
  return { reason: null, echo, templateOk, ...(hits.length > 0 ? { hits } : {}) };
}

/**
 * 输出闸门（字串版）：保留旧签名供既有调用方与测试使用。
 *
 * @param text - 模型输出
 * @param sourceText - 回声比对源
 * @returns 命中原因；干净返回 null
 */
export function detectSummaryContamination(text: string, sourceText?: string): string | null {
  return inspectSummaryOutput(text, sourceText).reason;
}

/** 被拒输出留痕上限（字符）：头+尾保全、中间显式省略——尾锚定证据区防挖掉命中点
 * （与 wire-dump 的 TOOL_CALL_ARGS_CAPTURE_CAP 同一留痕形态） */
const REJECTED_TEXT_CAPTURE_CAP = 65_536;
const REJECTED_TEXT_TAIL_KEEP = 8_192;

/**
 * 被拒输出全文留痕（修复⑤）：判定器销毁输出前必须留下证据。
 *
 * 2026-12-04 事故排查只能拿到 llm-requests 的 2000 字符预览，第二次重试的命中点
 * 无法逐字定位——「有结论没证据」的 reason 字符串不满足 fail-loud 口径。
 *
 * @param text - 被拒的摘要输出全文
 * @returns 有界留痕（超出上限头+尾保全 + 显式省略标记）
 */
function clampRejectedText(text: string): string {
  if (text.length <= REJECTED_TEXT_CAPTURE_CAP) return text;
  const headLen = REJECTED_TEXT_CAPTURE_CAP - REJECTED_TEXT_TAIL_KEEP;
  const omitted = text.length - headLen - REJECTED_TEXT_TAIL_KEEP;
  return `${text.slice(0, headLen)}\n${elidedCharsMarker(omitted, 'compact gate capture')}\n${text.slice(-REJECTED_TEXT_TAIL_KEEP)}`;
}

/** 污染抛错消息：reason + 命中取证摘要（单行、有界）。错误消息会进 UI 告警与
 * outcome.reason——事故排查必须一眼看到「为什么被拒」。回声计量与形状命中**并列**
 * 给出（评审 m3：两者同时命中时不得互相吞掉——回声数字是 verbatim_echo 的判据）。 */
function contaminatedError(verdict: ContaminationResult): string {
  const parts: string[] = [];
  if (verdict.echo?.contaminated) {
    parts.push(`echo=${verdict.echo.hitChars}/${verdict.echo.textChars}chars`);
  }
  if (verdict.hits?.length) {
    parts.push(`hit=${toSingleLine(verdict.hits[0]!.literal).slice(0, 40)}`);
  }
  return `contaminated_output:${verdict.reason}${parts.length > 0 ? `:${parts.join(':')}` : ''}`;
}

/**
 * 带输出闸门的摘要执行：首次污染给一次**针对性**加严重试，二次污染抛错交
 * onSummarizeFail 降级。
 *
 * 重试政策（2026-12-04 修复④；评审 M1 修正判据）：
 * - retryable=true（真污染可重写：拒答/续写/散文复读）→ 一次针对性加严重试
 *   （按判定原因 + 命中字面量定制指令，见 {@link buildStrictRetrySuffix}）；
 * - retryable=false（引文性回声误伤：回声命中全在代码区，重试只会逼模型砍模板
 *   必需的证据换通过）→ 不重试，直接抛错降级。
 *   注意区分：散文复读（2026-10-28 失效模式、2026-12-04 事故探针 A）是**真污染**，
 *   必须保留这次重试——「标题在位」不是误伤信号（评审 M1：0.6 比例判据之下
 *   templateOk && echo 的绝大多数就是批量复读）。
 *
 * 可观测（2026-11-13；修复⑤ 扩展）：每次闸门判定都通过 `onVerdict` 上报，且携带
 * 本次输出全文——判定器销毁输出前必须留下证据（命中片段 + 全文留痕随事件流出）。
 *
 * @param invoke - 摘要调用（retryFor 非空时附加针对性加严指令）
 * @param sourceText - 回声比对源（喂给模型的输入文本）
 * @param onVerdict - 判定回调（尝试序号 + 结论 + 本次输出全文）
 * @returns 干净摘要文本
 * @throws provider 错误，或 `contaminated_output:*`（二次污染/不可重试污染）
 */
async function invokeGuardedSummarize(
  invoke: (retryFor?: ContaminationResult) => Promise<string>,
  sourceText: string,
  onVerdict?: (attempt: number, verdict: ContaminationResult, outputText: string) => void,
): Promise<string> {
  let text = await invoke(undefined);
  const first = inspectSummaryOutput(text, sourceText);
  onVerdict?.(1, first, text);
  if (first.reason) {
    // 误伤类不重试：结构性可判定的误伤（见 retryable 注释），重试是纯浪费
    if (first.retryable === false) {
      throw new Error(contaminatedError(first));
    }
    text = await invoke(first);
    const again = inspectSummaryOutput(text, sourceText);
    onVerdict?.(2, again, text);
    if (again.reason) {
      throw new Error(contaminatedError(again));
    }
  }
  return text;
}

/** 摘要软目标预算（P1c 拍板缺省 clamp(2%, 2k, 8k)）。
 *
 * 软目标语义：只写进指令当「尽量控制在 N tokens」，禁止作为 provider max_tokens 硬顶
 * （硬截断产生静默半截摘要，业务完整性优先）。公式即拍板三参数 clamp(2%, 2k, 8k)，
 * 不附加「不超过输入」等未记录规则（评审 F13：规格外规则会与模型互相算计）。
 *
 * @param tokensBefore - 输入 token 估算
 * @param budget - 可配置 ratioPct/minTokens/maxTokens
 * @returns 软目标 token 数
 */
export function summarySoftTargetTokens(
  tokensBefore: number,
  budget?: { ratioPct?: number; minTokens?: number; maxTokens?: number },
): number {
  const ratioPct = budget?.ratioPct ?? 2;
  const minTokens = budget?.minTokens ?? 2000;
  const maxTokens = budget?.maxTokens ?? 8000;
  const target = Math.floor((tokensBefore * ratioPct) / 100);
  return Math.min(Math.max(target, minTokens), maxTokens);
}

function formatMessagesAsText(messages: Message[]): string {
  const parts: string[] = [];
  for (const msg of messages) {
    // 归因保留（模型 2）：多 agent 共线的摘要不得张冠李戴
    // （惯例出处 session/history/port.ts renderMessage 的 role(agentId)；此处大写+方括号仅排版差异）
    const role = msg.agentId ? `${msg.role.toUpperCase()}(${msg.agentId})` : msg.role.toUpperCase();
    const content = getTextContent(msg.content);
    if (msg.role === 'assistant' && msg.toolCalls?.length) {
      const calls = msg.toolCalls
        .map((tc) => `  - ${tc.name}(${JSON.stringify(tc.arguments)})`)
        .join('\n');
      parts.push(`[${role}]\n${content}\nTool Calls:\n${calls}`);
    } else if (msg.role === 'tool' && msg.toolResults?.length) {
      const results = msg.toolResults
        .map((tr) => `  - ${tr.name}: ${toolResultBody(tr)}`)
        .join('\n');
      parts.push(`[${role}]\nTool Results:\n${results}`);
    } else if (content) {
      parts.push(`[${role}]\n${content}`);
    }
  }
  return parts.join('\n\n---\n\n');
}

/**
 * 创建 CompactEngine
 *
 * @param options - 缺省 protect / estimator
 * @returns CompactEngine
 */
/**
 * v0.98.10 移除 summaryPort：残留传参必须 fail-loud——与 P0「配置了不生效须出声」同一原则，
 * 禁止静默忽略后走 summarizeFn/截断降级（行为切换必须显式可见）。
 *
 * @param o - 待检配置对象（CompactOptions / CreateCompactEngineOptions）
 * @param where - 报错定位（入口名）
 */
function rejectRemovedSummaryPort(o: unknown, where: string): void {
  if (o !== null && typeof o === 'object' && 'summaryPort' in o) {
    throw new Error(
      `not_implemented: summaryPort was removed in v0.98.10 (${where}) — inject summarizeFn instead (see CHANGELOG breaking note)`,
    );
  }
}

export function createCompactEngine(options?: CreateCompactEngineOptions): CompactEngine {
  rejectRemovedSummaryPort(options, 'createCompactEngine');
  const defaults = {
    // 能力层缺省与 DefaultContextEngine protectFirstN 同源（5，2026-10-28 拍板交接快照头 5）
    protectHead: options?.defaultProtectHead ?? 5,
    protectTail: options?.defaultProtectTail ?? 20,
    targetTokens: options?.defaultTargetTokens,
    mode: (options?.defaultMode ?? 'structure_only') as CompactMode,
  };

  async function summarizeMiddle(
    middleText: string,
    opts: CompactOptions,
    maxTokens: number,
  ): Promise<{
    summary?: string;
    coverage?: CompactOutcome['coverage'];
    error?: string;
    /** 是否真正发起过摘要 LLM 调用（成功/失败均算）——与 CompactOutcome.summarizeAttempted 同义 */
    summarizeAttempted: boolean;
    /** fresh 摘要响应的 provider 实测输出 tokens（onUsage 回传，2026-11-08；无回传缺省） */
    outputTokens?: number;
  }> {
    const summarizeFn = opts.summarizeFn;
    let summaryOutputTokens: number | undefined;
    const registry = buildPolicyRegistry();
    let policy: SummaryPolicy = registry['conversation_default']!;
    if (typeof opts.summarizePolicy === 'string' && registry[opts.summarizePolicy]) {
      policy = registry[opts.summarizePolicy]!;
    } else if (opts.summarizePolicy && typeof opts.summarizePolicy === 'object') {
      policy = opts.summarizePolicy;
    }

    // 中段文本化为空（消息全无正文无工具）：不发空摘要请求——空 user / 空 New content
    // 过不了严格网关，且会让模型凭空产出；按摘要失败降级（onSummarizeFail 接管）
    if (!middleText.trim()) {
      return { error: 'empty_middle', summarizeAttempted: false };
    }

    if (summarizeFn) {
      // 交接式契约单源（F8 模板统一）：模板/指令/合并语义全走 handover.ts，
      // previousSummary 只有一种格式在迭代合并（P2 后 manual/proactive/overflow 唯一执行管道）
      const prompt = buildHandoverPrompt({
        maxTokens,
        summarizePolicy: policy,
        previousSummary: opts.previousSummary,
        foldRange: opts.foldRange,
        taskSnapshot: opts.taskSnapshot,
      });
      // 缓存优先：requestView（会话同形 tools+system+history）+ 尾部 user 指令。
      // 禁止把指令塞进 system 或重排历史——否则打穿前缀缓存。
      const buildPrefixed = (): LLMMessage[] => [
        ...opts.requestView?.messages!,
        { role: 'user', content: prompt.tailUser },
      ];
      // 无 requestView 回退「policy system + 文本化中段」（旁路/旧调用）：
      // tool_call-only assistant / 缺 tool_call_id 的 tool 消息会被严格网关 400。
      const buildTextify = (): LLMMessage[] => [
        { role: 'system', content: prompt.instruction },
        { role: 'user', content: buildHandoverUserContent(opts, middleText) },
      ];
      // 回声比对源 = 模型实际看到的会话文本投影（评审 F2）：前缀分支含 head/middle/tail
      // 全量历史，只比 middleText 会漏掉 head/tail 区回声；指令本身不得进比对源（四段式标题
      // 会合法出现在输出里）。
      const prefixEchoSource = (): string =>
        (opts.requestView?.messages ?? []).map((m) => String(m.content ?? '')).join('\n');

      let usePrefix = Boolean(opts.requestView?.messages?.length);
      let llmMessages = usePrefix ? buildPrefixed() : buildTextify();
      // 回声源：仅前缀分支才用调用方覆盖（前缀含既有摘要占位时，占位正文不得参与判定）；
      // textify 分支的比对源必须是它自己发给模型的文本（middleText）
      let echoSource = usePrefix ? (opts.echoSource ?? prefixEchoSource()) : middleText;

      // 硬顶 = 软目标 4 倍保险丝（P1c 禁硬截断/静默半截），再按窗口钳制（评审 F5）：
      // provider 多按 input+max_tokens ≤ window 校验，压缩恰在会话最满时触发，保险丝可能把
      // 请求顶出窗口——放不下就改走文本化中段旁路（cache-miss 如实降级），仍放不下则如实失败。
      const hardCap = (opts.maxSummaryTokens ?? maxTokens) * 4;
      // 工具面也是请求体的一部分（前缀 tools → system → messages）：窗口钳制必须把它
      // 算进输入成本，否则「放得下」的判定会漏掉整包 tool schema（几十 k tokens）。
      // 只有 prefix 分支才发 tools——textify 分支 system 指令不同、缓存必 miss，
      // 带工具面是纯成本，还会把旁路本身顶出窗口（2026-11-12 评审 MAJ-1）。
      const prefixTools = opts.requestView?.tools;
      const toolsTokensFor = (withTools: boolean): number => {
        if (!withTools || !prefixTools?.length) return 0;
        const est = opts.estimator as { estimateTools?: (t: LLMToolDefinition[]) => number } | undefined;
        return est?.estimateTools?.(prefixTools) ?? new HeuristicTokenEstimator().estimateTools(prefixTools);
      };
      const windowCapOf = (msgs: LLMMessage[], withTools: boolean): number =>
        clampSummaryProviderCap({
          hardCap,
          // estimateLLMMessages 口径含 tool_calls/content block/消息开销（tool_calls 全量计入）
          inputTokens: estimateLLMMessages(msgs) + toolsTokensFor(withTools),
          contextWindow: opts.contextWindow,
          maxOutputTokens: opts.maxOutputTokens,
        });
      let providerMaxTokens = windowCapOf(llmMessages, usePrefix);
      // F22 可观测：无前缀/被迫旁路 = cache-miss，如实上报，不静默换请求形状
      if (!usePrefix) {
        opts.emit?.({ type: 'compact.summarize_fallback', reason: 'no_prefix', cached: false });
      }
      if (providerMaxTokens < 256 && usePrefix) {
        usePrefix = false;
        llmMessages = buildTextify();
        echoSource = middleText;
        providerMaxTokens = windowCapOf(llmMessages, false);
        opts.emit?.({ type: 'compact.summarize_fallback', reason: 'window_guard', cached: false });
      }
      if (providerMaxTokens < 256) {
        // F8R-06 可观测：最终失败也是 cache-miss 旁路结果，与旁路切换对称上报
        opts.emit?.({ type: 'compact.summarize_fallback', reason: 'window_exhausted', cached: false });
        return { error: 'window_exhausted:summary request cannot fit the model window', summarizeAttempted: false };
      }

      try {
        const invoke = (retryFor?: ContaminationResult): Promise<string> => {
          // 重试重置（评审 M1）：重试产生的是新响应——被丢弃响应的 outputTokens
          // 不得串给最终摘要；每次 invoke 从零收集
          summaryOutputTokens = undefined;
          const msgs = retryFor
            ? [
                ...llmMessages.slice(0, -1),
                {
                  ...llmMessages[llmMessages.length - 1]!,
                  content: `${String(llmMessages[llmMessages.length - 1]!.content)}${buildStrictRetrySuffix(retryFor)}`,
                },
              ]
            : llmMessages;
          return summarizeFn(msgs, {
            previousSummary: opts.previousSummary,
            maxTokens: providerMaxTokens,
            // 工具面同形（2026-11-12）：缓存前缀 = tools → system → messages，缺 tools 时
            // 前缀从第一字节断开，整段历史退化为冷 prefill。
            // 只在 prefix 分支发：textify 分支 system 不同、缓存必 miss，带工具面是纯成本
            // 且会挤占窗口（评审 MAJ-1）。
            //
            // 不传 toolChoice（2026-11-13 实测）：'none' 不是对所有 provider 中性的标记。
            // DeepSeek 收到 tool_choice:'none' 会把 tools 整个从 prompt 渲染中剔除
            //（实测 prompt 8117 → 6286 tokens），于是落入「无工具面」那个独立缓存空间，
            // 与会话前缀零重叠（实测 3.7% 命中）。Anthropic 侧才是中性的。
            // 「禁止调用」由指令 + summarize_tool_call_emitted fail-loud 守卫承担——
            // 为了一个 provider-specific 的软提示牺牲整段前缀缓存不划算。
            ...(usePrefix && prefixTools && prefixTools.length > 0 ? { tools: prefixTools } : {}),
            ...(opts.signal ? { signal: opts.signal } : {}),
            // outputTokens 真值收集（2026-11-08）：摘要产物体量以 provider 实测为准
            onUsage: (u) => {
              summaryOutputTokens = u.outputTokens;
            },
          });
        };
        const text = await invokeGuardedSummarize(invoke, echoSource, (attempt, verdict, outputText) => {
          // 闸门判定如实上报（fail-loud）：ui 与日志都该看见「被判污染 + 重试」，
          // 而不是只显示「已等待 Ns」。修复⑤：命中片段 + 被拒全文一并留痕——
          // 判定器销毁输出前必须留下证据（2026-12-04 事故零证据教训）
          const willRetry = attempt === 1 && verdict.reason !== null && verdict.retryable !== false;
          opts.emit?.({
            type: 'compact.contamination',
            verdict: verdict.reason ?? 'clean',
            attempt,
            willRetry,
            templateOk: verdict.templateOk,
            textChars: outputText.length,
            ...(verdict.retryable !== undefined ? { retryable: verdict.retryable } : {}),
            ...(verdict.echo
              ? {
                  echoHits: verdict.echo.hits,
                  echoHitChars: verdict.echo.hitChars,
                }
              : {}),
            ...(verdict.hits?.length
              ? { hitExcerpts: verdict.hits.slice(0, 3).map((h) => h.excerpt) }
              : {}),
            ...(verdict.reason ? { rejectedText: clampRejectedText(outputText) } : {}),
          });
        });
        // 空白摘要（空串/纯空白）按失败降级（旧 LLMSummaryCompressor 的 trim 守卫在此收口）：
        // 空白冒充 fresh 摘要会把 previousSummary 写成空白并推进覆盖点——静默失忆红线
        if (!text.trim()) {
          return { error: 'empty_output', summarizeAttempted: true };
        }
        return { summary: text, coverage: 'full', summarizeAttempted: true, outputTokens: summaryOutputTokens };
      } catch (err) {
        // 吞两类抛错并转 error 通道交 onSummarizeFail 降级：① provider 报错/超时；
        // ② 闸门二次污染（contaminated_output:*）。try 内无其他可抛代码，无其他路径可至此
        return { error: err instanceof Error ? err.message : String(err), summarizeAttempted: true };
      }
    }

    return { error: 'no_summarizer', summarizeAttempted: false };
  }

  async function compactCore(
    items: Message[] | string,
    opts: CompactOptions,
  ): Promise<CompactOutcome> {
    const isMessages = Array.isArray(items);
    const messages = isMessages ? items : [];
    const text = isMessages ? formatMessagesAsText(items) : items;
    const estimator = opts.estimator ?? options?.estimator ?? defaultEstimator();
    const tokensBefore = isMessages
      ? estimator.estimateMessages(messages)
      : estimator.estimateText(text);
    // 摘要段真值替换（2026-11-08 outputTokens 真值）：摘要产物体量以 provider 实测输出
    // tokens 为准，估算只作无回传兜底——压缩计量「放着真值用估算」是三数字核对暴露的
    // 口径缺陷（问题 2 拍板：能用真实值的地方换真实值）。
    const afterWithSummaryTruth = (
      baseTokens: number,
      summaryText: string | undefined,
      outputTokens: number | undefined,
    ): number =>
      outputTokens != null && summaryText
        ? baseTokens - estimator.estimateText(summaryText) + outputTokens
        : baseTokens;

    // 边界归一：负数无契约语义，按 0 处理（slice 对负数是另一套语义，会切出意外视图）
    const protectHead = Math.max(0, opts.protectHead ?? defaults.protectHead);
    const protectTail = Math.max(0, opts.protectTail ?? defaults.protectTail);
    const mode = opts.mode ?? defaults.mode;
    const targetTokens = opts.targetTokens ?? defaults.targetTokens;
    const onFail = opts.onSummarizeFail ?? 'truncate';

    const unitCount = isMessages ? messages.length : 1;
    if (unitCount === 0 || (isMessages && messages.length === 0) || (!isMessages && !text.trim())) {
      return { ok: true, compacted: false, reason: 'empty', tokensBefore, summarizeAttempted: false, view: items, summary: opts.previousSummary };
    }

    // 已在目标内且非 force 语义：mode auto 时跳过
    if (mode === 'auto' && targetTokens != null && tokensBefore <= targetTokens) {
      return { ok: true, compacted: false, reason: 'within_target', tokensBefore, summarizeAttempted: false, view: items, summary: opts.previousSummary };
    }

    opts.emit?.({ type: 'compact.start', reason: mode });

    if (mode === 'head_tail_only') {
      if (!isMessages) {
        const headChars = Math.floor(text.length * 0.2);
        const tailChars = Math.floor(text.length * 0.2);
        // 太短无可拆中段（len<5 时 20%×2 皆为 0）：原样返回不丢正文（与消息路径 too_short 同语义）
        if (headChars === 0 && tailChars === 0) {
          return { ok: true, compacted: false, reason: 'too_short', tokensBefore, summarizeAttempted: false, view: text };
        }
        // slice(-0) === slice(0) 返回全量：tailChars=0 时尾段必须显式取空
        const view = `${text.slice(0, headChars)}\n\n[middle removed]\n\n${tailChars > 0 ? text.slice(-tailChars) : ''}`;
        return {
          ok: true,
          compacted: true,
          reason: 'head_tail_only',
          tokensBefore,
          tokensAfter: estimator.estimateText(view),
          summarizeAttempted: false,
          view,
          droppedSummary: 'middle removed without LLM',
        };
      }
      if (messages.length <= protectHead + protectTail) {
        return { ok: true, compacted: false, reason: 'too_short', tokensBefore, summarizeAttempted: false, view: messages };
      }
      // #10 修复：边界对齐（不拆 tool_call/tool_result 对）；protectN 为期望条数
      const { headEnd, tailStart } = alignViewSplit(messages, protectHead, protectTail);
      const head = messages.slice(0, headEnd);
      const tail = messages.slice(tailStart);
      const dropped = messages.length - head.length - tail.length;
      // 对齐后无可丢弃（tail 退到 headEnd）：不得插占位冒充压缩（tokensAfter 会反涨，评审 P3 F）
      if (dropped <= 0) {
        opts.emit?.({ type: 'compact.end', reason: 'too_short', cached: true });
        return {
          ok: true,
          compacted: false,
          reason: 'too_short',
          tokensBefore,
          tokensAfter: tokensBefore,
          summary: opts.previousSummary,
          fresh: false,
          summarizeAttempted: false,
          view: messages,
        };
      }
      const placeholder = asSummaryMessage(`${MECHANICAL_NOTICE_STRUCTURAL} dropped ${dropped} middle messages (head_tail_only)`);
      const view = [...head, placeholder, ...tail];
      return {
        ok: true,
        compacted: true,
        reason: 'head_tail_only',
        tokensBefore,
        tokensAfter: estimator.estimateMessages(view),
        summary: placeholder.content as string,
        summarizeAttempted: false,
        view,
        droppedSummary: `${dropped} messages removed without LLM`,
      };
    }

    if (mode === 'summary_only') {
      const maxTokens = opts.maxSummaryTokens ?? summarySoftTargetTokens(tokensBefore, opts.summaryBudget);
      const summarized = await summarizeMiddle(text, opts, maxTokens);
      if (!summarized.summary) {
        if (onFail === 'keep_partial' && opts.previousSummary && isMessages) {
          // #10 修复：尾段对齐（tail 不得起于孤儿 tool 结果）；protectTail=0 时尾段为空
          const { tailStart } = alignViewSplit(messages, 0, protectTail);
          const view = [asSummaryMessage(opts.previousSummary), ...messages.slice(tailStart)];
          return { ok: true, compacted: true, reason: 'partial', tokensBefore, tokensAfter: estimator.estimateMessages(view), summary: opts.previousSummary, fresh: false, summarizeAttempted: summarized.summarizeAttempted, view };
        }
        if (isMessages) {
          // 机械降级（单级 purpose 账本）：旧摘要留 summary 字段
          // （视图由 sticky 重建注入，覆盖点不推进——宁可胖不丢）。
          // 账本已是最小形态：仍超预算时报 mechanical_over_budget，不再丢条目。
          const degraded = mechanicalDegrade(messages, { targetTokens, estimator });
          return {
            ok: true,
            compacted: true,
            reason: degraded.overBudget
              ? `summarize_failed:${summarized.error ?? 'no_output'}:mechanical_over_budget`
              : `summarize_failed:${summarized.error ?? 'no_output'}`,
            tokensBefore,
            tokensAfter: degraded.tokensAfter,
            // 摘要失败时旧摘要仍有效：summary 字段保留之（机械占位永不冒充摘要）
            summary: opts.previousSummary,
            fresh: false,
            summarizeAttempted: summarized.summarizeAttempted,
            view: degraded.result,
            droppedSummary: degraded.droppedSummary ?? 'middle degraded; summarizer unavailable',
          };
        }
        const view = text.slice(0, 500);
        return {
          ok: true,
          compacted: true,
          reason: `summarize_failed:${summarized.error ?? 'no_output'}`,
          tokensBefore,
          summary: opts.previousSummary,
          fresh: false,
          summarizeAttempted: summarized.summarizeAttempted,
          view,
        };
      }
      // 摘要即完整更新（previousSummary 已随 prompt 交给 summarizeFn 合并；
      // 与 summary executor 同一「迭代式更新」契约），不得再事后拼接
      const summary = summarized.summary;
      if (!isMessages) {
        return {
          ok: true,
          compacted: true,
          reason: 'summary_only',
          tokensBefore,
          tokensAfter: afterWithSummaryTruth(estimator.estimateText(summary), summary, summarized.outputTokens),
          summary,
          fresh: true,
          summarizeAttempted: summarized.summarizeAttempted,
          summaryOutputTokens: summarized.outputTokens,
          coverage: summarized.coverage,
          view: summary,
        };
      }
      const view = [asSummaryMessage(summary)];
      return {
        ok: true,
        compacted: true,
        reason: 'summary_only',
        tokensBefore,
        tokensAfter: afterWithSummaryTruth(estimator.estimateMessages(view), summary, summarized.outputTokens),
        summary,
        fresh: true,
        summarizeAttempted: summarized.summarizeAttempted,
        summaryOutputTokens: summarized.outputTokens,
        coverage: summarized.coverage,
        view,
        droppedSummary: `Conversation compressed from ${tokensBefore} tokens`,
      };
    }

    // structure_only（默认）。'auto' 无独立执行体：仅在上方做 within_target 短路后
    // 落到这里与 structure_only 同路径（新增 mode 分支时勿误改此隐式契约）
    if (!isMessages) {
      const maxTokens = opts.maxSummaryTokens ?? summarySoftTargetTokens(tokensBefore, opts.summaryBudget);
      const summarized = await summarizeMiddle(text, opts, maxTokens);
      if (!summarized.summary) {
        const head = text.slice(0, Math.max(200, Math.floor(text.length * 0.15)));
        const tail = text.slice(-Math.max(200, Math.floor(text.length * 0.15)));
        const view = `${head}\n\n${MECHANICAL_NOTICE_STRUCTURAL}\n\n${tail}`;
        return {
          ok: true,
          compacted: true,
          reason: 'structure_truncate',
          tokensBefore,
          tokensAfter: estimator.estimateText(view),
          // 摘要失败时旧摘要仍有效：summary 字段保留之（与 messages 失败兜底同款）
          summary: opts.previousSummary,
          fresh: false,
          summarizeAttempted: summarized.summarizeAttempted,
          view,
        };
      }
      // 摘要即完整更新（同上：迭代式更新契约，不再事后拼接）
      const summary = summarized.summary;
      const view = `${text.slice(0, 200)}\n\n[Conversation Summary]\n${summary}\n\n${text.slice(-200)}`;
      return {
        ok: true,
        compacted: true,
        reason: 'structure_only',
        tokensBefore,
        tokensAfter: afterWithSummaryTruth(estimator.estimateText(view), summary, summarized.outputTokens),
        summary,
        fresh: true,
        summarizeAttempted: summarized.summarizeAttempted,
        summaryOutputTokens: summarized.outputTokens,
        coverage: summarized.coverage,
        view,
      };
    }

    if (messages.length <= protectHead + protectTail) {
      return { ok: true, compacted: false, reason: 'too_short', tokensBefore, summarizeAttempted: false, view: messages, summary: opts.previousSummary };
    }

    // #10 修复：head/tail 边界对齐（不拆 tool_call/tool_result 对）——protectN 为期望条数，
    // 对齐后实际条数可能不同（head 缩 / tail 扩）；protectTail=0 时尾段自然为空
    const { headEnd, tailStart } = alignViewSplit(messages, protectHead, protectTail);
    const head = messages.slice(0, headEnd);
    const middle = messages.slice(headEnd, tailStart);
    const tail = messages.slice(tailStart);

    const headTailTokens = estimator.estimateMessages(head) + estimator.estimateMessages(tail);
    const maxSummaryTokens =
      opts.maxSummaryTokens ?? summarySoftTargetTokens(tokensBefore, opts.summaryBudget);

    // 摘要素材（M-4）：有 previousSummary + freshMessages 时只文本化未覆盖新消息——
    // 合并契约保证完整性，已覆盖历史不以 raw middle 复发（textify 旁路曾重现 2.13MB
    // 事故形状）。无摘要兜底 = 全量 middle（首次压缩无合并输入，完整性优先）。
    // N2 配套（评审 del-e1ee43ef）：空 fresh 段也回退全量 middle——宁可这一次请求胖，
    // 不得丢内容；调用方已有 already_covered 守门，空段常态不达这里。
    const summarizeSource =
      opts.freshMessages?.length && opts.previousSummary ? opts.freshMessages : middle;
    const middleText = formatMessagesAsText(summarizeSource);
    const summarized = await summarizeMiddle(middleText, opts, maxSummaryTokens);

    // 摘要即完整更新（previousSummary 已随 prompt 交给 summarizeFn 合并）。
    // 失败语义（B′ 机械降级阶梯）：旧摘要兜底走 summary 字段/状态（视图由 sticky 重建
    // 注入，覆盖点不推进——宁可胖不丢）；keep_partial 显式要求旧摘要进视图；
    // 其余走打码（不丢轮次）→ 账本截断，与自动路径旧 fallbackTruncate 形状一致。
    if (!summarized.summary) {
      if (onFail === 'keep_partial' && opts.previousSummary) {
        const view = [...head, asSummaryMessage(opts.previousSummary), ...tail];
        return {
          ok: true,
          compacted: true,
          reason: `summarize_failed:${summarized.error ?? 'no_output'}`,
          tokensBefore,
          tokensAfter: estimator.estimateMessages(view),
          summary: opts.previousSummary,
          fresh: false,
          summarizeAttempted: summarized.summarizeAttempted,
          view,
        };
      }
      const degraded = mechanicalDegrade(middle, { targetTokens, estimator });
      const view = [...head, ...degraded.result, ...tail];
      return {
        ok: true,
        compacted: true,
        reason: degraded.overBudget
          ? `summarize_failed:${summarized.error ?? 'no_output'}:mechanical_over_budget`
          : `summarize_failed:${summarized.error ?? 'no_output'}`,
        tokensBefore,
        tokensAfter: estimator.estimateMessages(view),
        // 摘要失败时旧摘要仍有效：summary 字段保留之（机械占位永不冒充摘要）
        summary: opts.previousSummary,
        fresh: false,
        summarizeAttempted: summarized.summarizeAttempted,
        view,
        droppedSummary:
          degraded.droppedSummary ?? `${middle.length} messages degraded; summarizer failed`,
      };
    }

    const summary = summarized.summary;
    const view = [...head, asSummaryMessage(summary), ...tail];
    const tokensAfter = afterWithSummaryTruth(estimator.estimateMessages(view), summary, summarized.outputTokens);
    opts.emit?.({ type: 'compact.end', reason: mode, cached: false });

    return {
      ok: true,
      compacted: true,
      reason: 'structure_only',
      tokensBefore,
      tokensAfter,
      summary,
      fresh: true,
      summarizeAttempted: summarized.summarizeAttempted,
      summaryOutputTokens: summarized.outputTokens,
      coverage: summarized.coverage ?? (middle.length > 0 ? 'partial' : 'full'),
      view,
      droppedSummary: `Structural compact: head=${head.length} middle=${middle.length} tail=${tail.length}`,
    };
  }

  return {
    compactMessages: async (messages, opts) => {
      rejectRemovedSummaryPort(opts, 'compactMessages');
      return compactCore(messages, opts ?? {});
    },
    compactText: async (text, opts) => {
      rejectRemovedSummaryPort(opts, 'compactText');
      return compactCore(text, opts ?? {});
    },
  };
}
