/**
 * Stream Guard — 供应商网关「工具调用抽取器」误改道的引擎侧兜底
 *
 * 背景（2026-12 tool-call 泄漏事故，根因已帧级钉死）：xiaomimimo（token-plan-cn / api）
 * 与 volcengine ark 网关在流上跑工具调用抽取器——输出流（含 thinking）中出现工具调用
 * 形状文本（XML 标签、name+arguments JSON）即被改道成伪 tool_use 块：
 * - name 是正文碎片（探针实测：注册 file_edit，撕出 name=edit / name 为含换行的例句片段）
 * - thinking 被挖洞、正文被撕碎
 *
 * 本模块是唯一判据实现（one source of truth），anthropic / openai / openai-compat
 * 流解析器与 chat 响应解析共用：
 * - 伪块拦截：绝不派发执行
 * - 回灌：按正文近似还原（name + arguments 拼回；**有损**——被解析掉的标签/引号结构
 *   不可完美复原，注释与回灌文本均如实体现）
 * - 观测：每次命中记一条 VendorSeamHit 并立即 console.warn（命中即报，不等流结束），
 *   错误路径经 ProviderStreamDiag.seamHits 进 wire-dump 留痕
 *
 * 安全边界（已知 give-up）：判据无法区分「知道注册清单的网关伪造已注册工具名 +
 * 合法 id + 合法 JSON 参数」与真调用——**本层不是安全边界**，只防事故形态的碎片
 * 改道（name 来自被引用文本、id 缺失、参数拼不成 JSON）；恶意/被控网关的防护
 * 仍在工具策略（allow 清单）与 HITL 闸门。
 *
 * 兼容口径：OpenAI 协议允许 tool_call 缺 id（本地推理服务常见），openai 系调用方
 * 传 `requireId: false`；Anthropic 协议 id 必填，anthropic 线保持 `requireId: true`。
 *
 * @module integration/providers/stream-guard
 */

/** 判据命中原因（观测明细；一条伪块可命中多条） */
export type VendorSeamReason =
  | 'unregistered-name' // name 不在本次请求注册的工具清单（探针实锤：edit≠file_edit）
  | 'malformed-name' // name 非标识符形状（含空白/换行/引号/花括号等正文碎片特征）
  | 'oversized-name' // name 超协议上限（64；真实工具名是短标识符）
  | 'missing-id' // tool_use id 为空（ark 实测 id:""；仅在 requireId=true 时判）
  | 'invalid-args-json'; // 参数装配后非合法 JSON 对象（半装配冲刷时豁免）

/** 一次伪块的观测记录（一块一条；reasons 内可含多判据。不记原文，防泄漏） */
export interface VendorSeamHit {
  /** 命中判据明细 */
  reasons: VendorSeamReason[];
  /** 伪块 name 的长度（不记原文） */
  nameLength: number;
}

/** stream-guard 判定结果 */
export interface StreamGuardVerdict {
  /** true = 伪块，拦截并回灌 */
  fake: boolean;
  /** 命中判据明细（fake=false 时为空数组） */
  reasons: VendorSeamReason[];
}

/** 协议上限：OpenAI / Anthropic 的工具名均为 ≤64 字符；更长必是正文碎片 */
const MAX_TOOL_NAME_LENGTH = 64;

/**
 * name 是否呈正文碎片形状（非标识符语法）。
 *
 * 探针证据：ark 撕出的 name 形如「JSON 片段」「带换行的 XML 例句」「中文叙述句」。
 * 真实工具名（含 MCP 长名）是标识符形状，不会命中本判据。
 *
 * @param name - tool_use / tool_calls 的 name 字段原文
 */
function isFragmentShapedName(name: string): boolean {
  if (name.includes('\n') || name.includes('\r')) return true;
  if (/["'`{}<>]/.test(name)) return true;
  if (/\s/.test(name.trim().slice(1, -1))) return true; // 内部空白（首尾 trim 后）
  if (/[\u4e00-\u9fff]/.test(name)) return true; // 中文叙述句特征
  return false;
}

/**
 * 伪 tool_use 判定（anthropic 块级 / openai tool_call 装配级 / chat 响应级共用）。
 *
 * 判据全部来自事故帧级证据（见调查文档「十、根因实锤」）；命中任一即伪：
 * - name 不在注册清单（决定性判据——网关抽取器的 name 来自被引用文本）
 * - name 呈正文碎片形状 / 超协议上限（64）
 * - id 为空（仅 requireId=true 时判——Anthropic 协议 id 必填；OpenAI 兼容面容忍缺 id）
 * - arguments 装配后不是合法 JSON 对象（碎片拼不出合法调用；skipArgsCheck 时豁免）
 *
 * 注意：unregistered-name 是强判据但依赖调用方传入注册清单；无 tools 请求中
 * 任何 tool_use 都必然是伪块（清单为空集，fail-closed）。
 *
 * @param name - 待判定的工具名
 * @param id - 工具调用 id（可为 undefined，按缺失处理）
 * @param argsJson - 装配完成的 arguments 原文
 * @param registeredTools - 本次请求注册的工具名集合（ground truth）
 * @param opts - 可选豁免：`allowNoArgs` 容忍空参数（合法工具可无参调用）；
 *   `requireId=false` 关闭 missing-id 判据（openai 系协议 id 可缺）；
 *   `skipArgsCheck` 跳过参数 JSON 判据（半装配冲刷点用——partial args 判不了）
 */
export function judgeToolCall(
  name: string,
  id: string | undefined,
  argsJson: string,
  registeredTools: ReadonlySet<string>,
  opts: { allowNoArgs?: boolean; requireId?: boolean; skipArgsCheck?: boolean } = {},
): StreamGuardVerdict {
  const reasons: VendorSeamReason[] = [];
  const trimmedName = (name ?? '').trim();

  if (!registeredTools.has(trimmedName)) reasons.push('unregistered-name');
  if (isFragmentShapedName(trimmedName)) reasons.push('malformed-name');
  if (trimmedName.length > MAX_TOOL_NAME_LENGTH) reasons.push('oversized-name');
  if (opts.requireId !== false && !id) reasons.push('missing-id');

  if (!opts.skipArgsCheck) {
    const trimmedArgs = (argsJson ?? '').trim();
    if (!opts.allowNoArgs || trimmedArgs.length > 0) {
      let parsed: unknown;
      try {
        parsed = JSON.parse(trimmedArgs || '{}');
      } catch {
        reasons.push('invalid-args-json');
        parsed = undefined;
      }
      if (parsed !== undefined && (typeof parsed !== 'object' || parsed === null || Array.isArray(parsed))) {
        reasons.push('invalid-args-json');
      }
    }
  }

  return { fake: reasons.length > 0, reasons };
}

/**
 * 伪块回灌：把拦截下的 tool_use 原文按正文近似还原（**有损**）。
 *
 * 被解析成 name/arguments 后，原始文本的标签与引号结构已不可完美复原
 * （给定与回显的已知 give-up，见调查文档）；此处以「name + 参数原文」拼接
 * 作为最大近似，足以把被撕走的内容还原进正文流。
 *
 * @param name - 伪块的 name 原文
 * @param argsJson - 伪块的 arguments 原文（可能是不完整碎片）
 * @returns 回灌进流的文本（非空；name/args 双空时给占位说明）
 */
export function restoreAsContent(name: string, argsJson: string): string {
  const n = (name ?? '').trim();
  const a = (argsJson ?? '').trim();
  if (n && a) return `${n} ${a}`;
  return n || a || '[stream-guard: empty pseudo tool_call restored]';
}

/**
 * 观测记录 + 立即告警（命中即报，不等流结束——成功路径不留静默窗口）。
 * 只记 reason 与长度，不记原文——毒样本原文可能含敏感/正文内容。
 *
 * @param hits - 累加数组（原地追加，一块一条）
 * @param verdict - 已命中的判定结果
 * @param nameLength - name 长度
 * @param providerName - provider 名（告警定位用）
 */
export function recordSeamHit(
  hits: VendorSeamHit[],
  verdict: StreamGuardVerdict,
  nameLength: number,
  providerName: string,
): void {
  hits.push({ reasons: verdict.reasons, nameLength });
  console.warn(
    `[octopi] stream-guard: pseudo tool_call intercepted (${verdict.reasons.join(',')}) nameLen=${nameLength} provider="${providerName}" — restored to text, not dispatched`,
  );
}

/**
 * 从请求的 tools 定义提取注册名集合。
 *
 * @param tools - LLMRequest.tools（LLMToolDefinition 形状）
 * @returns 注册工具名集合；无 tools 时为空集（此时任何 tool_use 都判伪）
 */
export function registeredToolNames(
  tools: readonly unknown[] | undefined,
): ReadonlySet<string> {
  if (!tools) return new Set();
  const names = new Set<string>();
  for (const t of tools) {
    const def = t as { function?: { name?: string }; name?: string };
    const n = def?.function?.name ?? def?.name;
    if (typeof n === 'string' && n) names.add(n);
  }
  return names;
}

/**
 * chat（非流式）响应级守卫：与流式同判据过滤伪 tool_call（m5 兜底——
 * empty_stream fallback 与直接 chat() 消费者不过流守卫，伪块会直接派发）。
 *
 * chat 路径的 arguments 已被解析成对象（原始字符串可能已丢失），参数 JSON
 * 判据在这里近似为「对象可序列化」——主力判据仍是 name/注册清单/id；
 * 这是 chat 级的已知弱化，与流式判定形成纵深而非替代。
 *
 * @param calls - chat 响应里的工具调用（name/arguments 已解析）
 * @param registeredTools - 本次请求注册的工具名集合
 * @param seamHitsOut - 命中记录（观测用）
 * @param providerName - provider 名（告警定位）
 * @param requireId - 是否启用 missing-id 判据（anthropic true / openai 系 false）
 * @param rawArgsOf - 取调用参数原文（回灌用；无原始文本时序列化对象）
 * @returns kept=放行的真调用；restoredText=伪块回灌文本（追加进 content）
 */
export function guardChatToolCalls(
  calls: Array<{ id?: string; name: string; arguments: unknown }>,
  registeredTools: ReadonlySet<string>,
  seamHitsOut: VendorSeamHit[],
  providerName: string,
  requireId: boolean,
  rawArgsOf: (call: { id?: string; name: string; arguments: unknown }) => string,
): { kept: Array<{ id?: string; name: string; arguments: unknown }>; restoredText: string } {
  const kept: Array<{ id?: string; name: string; arguments: unknown }> = [];
  const restored: string[] = [];
  for (const call of calls) {
    let argsJson = rawArgsOf(call);
    if (!argsJson) {
      try { argsJson = JSON.stringify(call.arguments ?? {}); } catch { argsJson = '[unserializable]'; }
    }
    const verdict = judgeToolCall(call.name, call.id, argsJson, registeredTools, {
      allowNoArgs: true,
      requireId,
    });
    if (verdict.fake) {
      recordSeamHit(seamHitsOut, verdict, (call.name ?? '').length, providerName);
      restored.push(restoreAsContent(call.name, argsJson));
    } else {
      kept.push(call);
    }
  }
  return { kept, restoredText: restored.join('') };
}
