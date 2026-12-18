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
 * 流解析器与 chat 响应解析共用。判据输出是**分流**（dispatch / intercept），不是一刀切：
 *
 * - **dispatch**（形态干净）：按真调用派发，由工具层纠错回传——`Tool "x" not found.
 *   Did you mean "file_read"?`（tool-name-suggestion）/ 参数解析错误回传。模型会对
 *   错名/坏参自愈重试（实测模型会用简写错名，如 read≠file_edit）。unregistered-name
 *   与 invalid-args-json **不作为拦截判据**：它们是可纠错错误，纠错通道比拦截更有恢复力。
 * - **intercept**（碎片形态 = 线上碎片证据）：malformed-name / oversized-name /
 *   missing-id，或无 tools 请求（fail-closed：summarize/compact 等无工具轮次收到任何
 *   tool_call 必是伪块）。拦截不派发，以 `InterceptedToolCall` 结构化留痕（判据 + 原文
 *   碎片，随响应 → assistant 消息 metadata 流转），**绝不写入 content/reasoning**——
 *   回灌即伪造模型原文，且工具调用形状文本进 transcript 会被模型模仿（实测 `edit`
 *   错名出现 33 次并被逐轮模仿，见 core/loop/tool-name-suggestion.ts 动机注释）。
 *   run 的自愈续跑归 Harness（reliability.interceptionRetry 纠错提示 + 限次显式停止）。
 *
 * 已知 give-up（如实声明）：
 * - 形态干净的撕裂伪块（事故 case 1 形态：name=edit + 合法 JSON + 有 id）会走 dispatch：
 *   name 未注册时代价是一条 not-found 纠错回传；但若撕裂块的 name **恰好命中已注册
 *   工具名**且参数合法，会真实派发执行——此时成本不是纠错回传而是一次真实工具执行
 *   （防线在工具策略 allow 清单与 HITL 闸门，见下条）。判据无法区分它与「模型错名
 *   真调用」——两者同形，选择可纠错通道而非拦截。
 * - 判据无法区分「知道注册清单的网关伪造已注册工具名 + 合法 id + 合法 JSON 参数」与
 *   真调用——**本层不是安全边界**；恶意/被控网关的防护仍在工具策略（allow 清单）
 *   与 HITL 闸门。
 *
 * 兼容口径：OpenAI 协议允许 tool_call 缺 id（本地推理服务常见），openai 系调用方
 * 传 `requireId: false`；Anthropic 协议 id 必填，anthropic 线保持 `requireId: true`。
 *
 * @module integration/providers/stream-guard
 */

import type {
  InterceptedToolCall,
  InterceptedToolCallReason,
} from '@octopi-agent/core/interfaces/model-provider.js';

/**
 * 判据命中原因（观测明细；一条伪块可命中多条）。
 * 契约单源在 core（{@link InterceptedToolCallReason}），此处为别名保持旧导入面。
 */
export type VendorSeamReason = InterceptedToolCallReason;

/** 一次拦截的观测记录（一块一条；reasons 内可含多判据。不记原文，防泄漏） */
export interface VendorSeamHit {
  /** 命中判据明细 */
  reasons: VendorSeamReason[];
  /** 伪块 name 的长度（不记原文） */
  nameLength: number;
}

/** stream-guard 分流判定结果 */
export interface StreamGuardVerdict {
  /**
   * dispatch = 按真调用派发（工具层纠错回传）；intercept = 拦截留痕
   * （不派发、不写入 content/reasoning，随 InterceptedToolCall 流转）
   */
  action: 'dispatch' | 'intercept';
  /** 命中判据明细（dispatch 时也可非空——如 unregistered-name）。观测出口仅拦截路径
   *  （recordSeamHit）；派发路径的排障线索在工具层 not-found 回执（transcript 可见） */
  reasons: VendorSeamReason[];
}

/** 协议上限：OpenAI / Anthropic 的工具名均为 ≤64 字符；更长必是正文碎片 */
const MAX_TOOL_NAME_LENGTH = 64;

/**
 * name 是否呈正文碎片形状（非标识符语法）。
 *
 * 探针证据：ark 撕出的 name 形如「JSON 片段」「带换行的 XML 例句」「中文叙述句」。
 * 真实工具名（含 MCP 长名）是标识符形状，不会命中本判据。空串同判碎片
 * （真调用不会缺名）。
 *
 * @param name - tool_use / tool_calls 的 name 字段原文
 */
function isFragmentShapedName(name: string): boolean {
  if (name.length === 0) return true;
  if (name.includes('\n') || name.includes('\r')) return true;
  if (/["'`{}<>]/.test(name)) return true;
  if (/\s/.test(name.trim().slice(1, -1))) return true; // 内部空白（首尾 trim 后）
  if (/[\u4e00-\u9fff]/.test(name)) return true; // 中文叙述句特征
  return false;
}

/**
 * 伪 tool_call 分流判定（anthropic 块级 / openai tool_call 装配级 / chat 响应级共用）。
 *
 * 判据全量收集（观测），再按**形态**分流：
 * - intercept（线上碎片证据）：malformed-name / oversized-name / missing-id，
 *   或注册清单为空（fail-closed：无 tools 轮次收到任何 tool_call 必是伪块）
 * - dispatch（形态干净）：其余情况。unregistered-name / invalid-args-json 不拦截——
 *   错名/坏参是可纠错错误，派发后由工具层纠错通道（not-found 建议 / 参数解析
 *   错误回传）让模型自愈，比拦截更有恢复力。
 *
 * @param name - 待判定的工具名
 * @param id - 工具调用 id（可为 undefined，按缺失处理）
 * @param argsJson - 装配完成的 arguments 原文
 * @param registeredTools - 本次请求注册的工具名集合（ground truth）
 * @param opts - 可选豁免：`allowNoArgs` 容忍空参数（合法工具可无参调用）；
 *   `requireId=false` 关闭 missing-id 判据（openai 系协议 id 可缺）；
 *   `skipArgsCheck` 跳过参数 JSON 判据（半装配冲刷点用——partial args 判不了；
 *   仅影响 reasons 观测，invalid-args-json 不参与拦截分流）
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
  const malformed = isFragmentShapedName(trimmedName);
  if (malformed) reasons.push('malformed-name');
  const oversized = trimmedName.length > MAX_TOOL_NAME_LENGTH;
  if (oversized) reasons.push('oversized-name');
  const missingId = opts.requireId !== false && !id;
  if (missingId) reasons.push('missing-id');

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

  // 分流：碎片形态证据（或无 tools fail-closed）→ 拦截；形态干净 → 派发纠错
  const failClosedNoTools = registeredTools.size === 0;
  const action: StreamGuardVerdict['action'] =
    malformed || oversized || missingId || failClosedNoTools ? 'intercept' : 'dispatch';
  return { action, reasons };
}

/**
 * 观测记录 + 立即告警（命中即报，不等流结束——成功路径不留静默窗口）。
 * 只记 reason 与长度，不记原文——毒样本原文可能含敏感/正文内容
 * （原文碎片走 InterceptedToolCall 结构化留痕，不进日志）。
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
    `[octopi] stream-guard: pseudo tool_call intercepted (${verdict.reasons.join(',')}) nameLen=${nameLength} provider="${providerName}" — recorded as intercepted, not dispatched, never written to content`,
  );
}

/**
 * 从请求的 tools 定义提取注册名集合。
 *
 * @param tools - LLMRequest.tools（LLMToolDefinition 形状）
 * @returns 注册工具名集合；无 tools 时为空集（此时任何 tool_call 都判拦截，fail-closed）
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
 * chat（非流式）响应级守卫：与流式同判据分流伪 tool_call（m5 兜底——
 * empty_stream fallback 与直接 chat() 消费者不过流守卫，伪块会直接派发）。
 *
 * chat 路径的 arguments 已被解析成对象（原始字符串可能已丢失），参数 JSON
 * 判据在这里近似为「对象可序列化」——主力判据仍是 name 形态/id；这是 chat 级
 * 的已知弱化，与流式判定形成纵深而非替代。
 *
 * @param calls - chat 响应里的工具调用（name/arguments 已解析）
 * @param registeredTools - 本次请求注册的工具名集合
 * @param seamHitsOut - 命中记录（观测用）
 * @param providerName - provider 名（告警定位）
 * @param requireId - 是否启用 missing-id 判据（anthropic true / openai 系 false）
 * @param rawArgsOf - 取调用参数原文（留痕用；无原始文本时序列化对象）
 * @returns kept=放行的真调用；intercepted=拦截留痕（不进 content，随响应流转）
 */
export function guardChatToolCalls(
  calls: Array<{ id?: string; name: string; arguments: unknown }>,
  registeredTools: ReadonlySet<string>,
  seamHitsOut: VendorSeamHit[],
  providerName: string,
  requireId: boolean,
  rawArgsOf: (call: { id?: string; name: string; arguments: unknown }) => string,
): { kept: Array<{ id?: string; name: string; arguments: unknown }>; intercepted: InterceptedToolCall[] } {
  const kept: Array<{ id?: string; name: string; arguments: unknown }> = [];
  const intercepted: InterceptedToolCall[] = [];
  for (const call of calls) {
    let argsJson = rawArgsOf(call);
    if (!argsJson) {
      try { argsJson = JSON.stringify(call.arguments ?? {}); } catch { argsJson = '[unserializable]'; }
    }
    const verdict = judgeToolCall(call.name, call.id, argsJson, registeredTools, {
      allowNoArgs: true,
      requireId,
    });
    if (verdict.action === 'intercept') {
      recordSeamHit(seamHitsOut, verdict, (call.name ?? '').length, providerName);
      intercepted.push({ reasons: verdict.reasons, name: call.name ?? '', argumentsJson: argsJson });
    } else {
      kept.push(call);
    }
  }
  return { kept, intercepted };
}
