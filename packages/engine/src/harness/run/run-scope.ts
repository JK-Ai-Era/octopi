/**
 * Run 作用域 — 跨切面身份与工具运行时（ALS）
 *
 * 宪法 I1：可变上下文只活在 Run。本模块承载 **身份与旁路读取**
 * （sessionId / agentId / systemPrompt / toolRuntime），供 convertToLlm、
 * 工具 handler、RunGuard checkpoint 使用；messages 工作区仍经
 * `Agent.run({ context })` 的 AgentContext 显式传递。
 *
 * @module harness/run/run-scope
 */

import { AsyncLocalStorage } from 'node:async_hooks';
import { randomBytes } from 'node:crypto';
import type { Message } from '@octopi-agent/core/types.js';
import type { ToolFileEffects } from '@octopi-agent/core/types/tools.js';
import type { ToolPolicy } from '@octopi-agent/core/types/agent-definition.js';
import type { ToolIsolationMode } from '../extension/execution-environment/isolation.js';

/** 工具执行时可见的 Run 运行时上下文 */
export interface RunToolRuntime {
  sessionId: string;
  agentId: string;
  messages: Message[];
  /** 工具 cwd（解析自 RunConfig.cwd / agent.workspace + toolIsolation） */
  cwd?: string;
  /** 本 Run 生效的工具效应隔离模式（I5） */
  isolation?: ToolIsolationMode;
  /** 只读会话附件根（OP-15）；不改变 toolIsolation 语义 */
  attachmentRoots?: string[];
  /** 本轮文件效应写入口（L3 undo；ToolEffectPolicy） */
  fileEffects: ToolFileEffects;
  /** 本轮记忆面 journal（L3 P2） */
  memoryEffects: import("@octopi-agent/core/types/tools.js").MemoryEffectJournal;
  /** 图像降级判据能力半区（与 wire 同穿；镜像 ToolExecutionContext.modelInput） */
  modelInput?: import("@octopi-agent/core/types/agent-definition.js").ModelInputType[];
  /** 会话附件写入口（附件路线；镜像 ToolExecutionContext.attachments） */
  attachments?: import("@octopi-agent/core/types/tools.js").ToolAttachmentStore;
  /** L2 允许根 */
  pathRoots?: string[];
  /** Session undo roots that file tools must not write (D6-a) */
  undoRoots?: string[];
  /** Jail network posture for shell/exec */
  networkPolicy?: 'open' | 'deny' | 'allowlist';
  /** Credential binding strict mode (SEC-3c); untrusted / config */
  requireCredentialBindings?: boolean;
  /** D7 require jail */
  requireJail?: boolean;
  /** 授权无笼（effectPolicy.jail=none）：跳过 jail 包裹，注记 disabled_by_config */
  disableJail?: boolean;
  /** jail $HOME write (project/host) */
  homeWrite?: boolean;
  /** Run-level securityDegraded hook */
  noteSecurityDegraded?: (reason: string) => void;
  /** 人类输入等待回传（预算 wall-clock 扣减）；由 run-agent 挂接 per-run Budget */
  noteHumanWait?: (ms: number) => void;
  /** 无人值守回合（arch/jobs.md §3.5；镜像 ToolExecutionContext.unattended）：timer 主体的 Run，交互闸 fail-fast */
  unattended?: boolean;
  /** ops 审计回传（ops P2）：动作/越权写入 → 统一审计账本 */
  recordOpsEvent?: (record: { event: string; data: Record<string, unknown> }) => void;
  /** L2 级别 */
  pathContainment?: "strict" | "soft" | "none";
  /** 拒绝最终组件为符号链接的文件读写（来自 effectPolicy.refuseFinalSymlink） */
  refuseFinalSymlink?: boolean;
  /** 拒绝清单（glob）；空 = 不拒绝 */
  pathDenylist?: readonly string[];
  confirmEffect?: import("@octopi-agent/core/types/tools.js").ToolExecutionContext["confirmEffect"];
  effectChannel?: "engine" | "host-gate";
  /** 提权策略（ops P3/P4，resolved）：priv_exec 匹配面（allowlist 全等 / full 全量） */
  escalation?: {
    policy: "none" | "allowlist" | "full";
    via: "sudo" | "direct";
    allow: Array<{ cmd: string; args?: string[]; confirm?: boolean }>;
  };
  /** 危险命令减速带 resolved（§6）：full 档 pre-exec 闸 + 确认超时（超时一律 deny） */
  dangerousCommands?: {
    policy: "confirm" | "deny" | "off";
    timeoutMs: number;
  };
  /** 会话参与者身份（SEC-2 / ops P5）：提权审计 requester 入账 */
  sessionParticipants?: Array<{ agentId: string; roleId: string }>;
  /** kill switch 哨兵路径（ops P5）：beforeToolCall 逐工具闸的检查面 */
  killSwitchPaths?: string[];
  /** 特权部署标记（§5 P4/§8.1）：jail=none / full 档 / root 进程——UI 常驻 `PRIVILEGED` 数据源 */
  privileged?: boolean;
  /** L1 processLimits（false = 不强制 timeoutMs 看门狗） */
  processLimits?: boolean;
  /** shell 工具策略（gateEffect；deny=拒绝 shell） */
  shellEscape?: "deny" | "confirm" | "allow";
  /** shell 记账深度 */
  shellJournal?: "snapshot" | "off";
  shellJournalLimit?: { maxFiles?: number; maxBytes?: number; maxFileSize?: number };
  /** SEC-2 session participant tool surface (per-run; not on shared harness) */
  sessionToolRights?: {
    allow?: string[];
    deny?: string[];
    denyCapabilities?: string[];
  };
  /**
   * 本 Run 的 effective session rights（E6 计算结果）。
   *
   * 供工具层读取以实现 D3「权限随调用传播」——委派时把**父的有效权限**
   * 作为天花板传给子，子只能在父的权限内行事，不得借委派提权。
   */
  sessionRights?: import('../governance/session-acl/types.js').EffectiveSessionRights;
  /** SEC-2 static agent tool policy (agents[].tools) */
  agentToolPolicy?: ToolPolicy;
}

/** 一次 Run 的作用域身份（I1） */
export interface RunScope {
  sessionId: string;
  agentId: string;
  /**
   * 本 episode 的 Run 标识（与宪法 Run=(sessionId, agentId, …) 对齐）。
   * 由 Runner 在组装 RunScope 时生成；Observer/审计共用，不另造第二套 ID。
   */
  runId?: string;
  /** Read-only Host Principal; supplied by the caller, never by a plugin. */
  principal?: { actorId?: string; actorType?: string; tenantId?: string };
  /** Current effective input, used by extension attribution and collection. */
  prompt?: string;
  /** Host-owned per-Run model snapshot; plugin transforms must use the Host resolver. */
  resolvedModel?: import('./model/types.js').ResolvedModel;
  /** Host-only allowlist resolver for iteration model transforms. */
  resolveConfiguredModel?: (selection: { provider: string; model: string }) => import('./model/types.js').ResolvedModel | null;
  thinkingLevel?: import('@octopi-agent/core/types.js').ThinkingLevel;
  extensionSnapshotBudgetTokens?: number;
  iteration?: number;
  /** 本轮 systemPrompt 装配结果；供 convertToLlm / 层装配 */
  systemPrompt?: string;
  /**
   * 本 Run 实际发送的工具清单（与 loop 的 toolDefs 同源 = run 级 AgentContext.tools）。
   * 估算与请求必须量同一集合（F1-B3「尺子与作用域同源」）：convertToLlm 若回退
   * 实例级 agent.context.tools，会话过滤面不同会产出系统性错位估算（2026-11-07：
   * 委派子会话首步实测 23,811 / 估算 5,643，毒对进台账后被锚外推放大 5.4×）。
   * M-6：实现须**活读**（getter 读 run context 当前 tools）——beforeStep 可替换
   * tools 数组，快照会让估算与请求在 run 中途分叉；回退链止于「无 tools = 0 个」。
   */
  tools?: import('@octopi-agent/core/loop/types.js').AgentTool[];
  /**
   * turn 级 Knowledge grounding（arch/knowledge-layer.md §4.4）。
   * 内容命中不进 system；消息侧插槽 source='knowledgeGrounding'。
   */
  grounding?: {
    query: string;
    mode: 'inject' | 'hint' | 'none';
    hitCount: number;
    coverage?: number;
    tokens: number;
  };
  /** 工具运行时上下文；缺省时由 Provider 回退 */
  toolRuntime?: RunToolRuntime;
  /** Agent 模板 revision（Reserved：AgentRevision 绑 Run） */
  agentRevision?: string;
  /**
   * 交接式摘要素材的活来源（F8R-05）：惰性渲染当前会话 task 快照。
   * 装配/摘要时现取——session.tasks 与 SessionTaskService attachSession 是同一
   * 内存对象，run 内任务变更即刻可见；避免自动压缩用注入历史里的旧副本。
   */
  taskSnapshot?: () => string;
}

let runIdSeq = 0;

/**
 * 生成与 RunScope 对齐的 runId（含 sessionId/agentId，可读且可排序）
 *
 * @param sessionId - 会话 id
 * @param agentId - Agent id
 * @param at - 起始时间戳
 * @returns runId
 */
export function createRunId(sessionId: string, agentId: string, at: number = Date.now()): string {
  runIdSeq += 1;
  // 随机后缀：seq 是进程内计数（重启归零），同毫秒 + 同会话 + 重启的极端序列
  // 曾可碰撞并 run——runId 自 v0.120.5 起是老化 run 边界的语义载体，碰撞会把
  // 两个 run 并成一个保护域；随机后缀消掉这条理论路径（评审 del-5ca70159 P3-11）
  const rand = randomBytes(4).readUInt32BE(0).toString(36);
  return `run_${at.toString(36)}_${runIdSeq.toString(36)}_${rand}_${sessionId}_${agentId}`;
}

const runScopeStorage = new AsyncLocalStorage<RunScope>();

/**
 * 在 RunScope 上下文中驱动 generator（每步 next 进入同一 store）
 *
 * @param scope - 本 run 的作用域身份
 * @param gen - 事件流
 * @yields 原 generator 事件
 */
export async function* withRunScope<T>(
  scope: RunScope,
  gen: AsyncGenerator<T>,
): AsyncGenerator<T> {
  while (true) {
    const result = await runScopeStorage.run(scope, () => gen.next());
    if (result.done) {
      return result.value;
    }
    yield result.value;
  }
}

/**
 * 读取当前 RunScope
 *
 * @returns 当前作用域；不在 run 中时 undefined
 */
export function getRunScope(): RunScope | undefined {
  return runScopeStorage.getStore();
}

/**
 * 在既有 RunScope 上下文中执行 fn。
 *
 * 供 ALS 边界之外的回调（CDP/事件回调等 socket 驱动路径）重入运行期上下文——
 * 否则宿主 `confirmEffect` 这类按 `getRunScope()` 定界的能力在回调里拿不到 scope。
 *
 * @param scope - 本 run 的作用域身份（handler 执行期捕获）
 * @param fn - 在该作用域内执行的函数（同步调用其内部的 scope 读取即可）
 * @returns fn 的返回值
 */
export function runInScope<T>(scope: RunScope, fn: () => T): T {
  return runScopeStorage.run(scope, fn);
}

/**
 * 读取当前 run 的 sessionId
 *
 * @param fallback - 无 ALS 时的回退（如 Agent.contextSessionId）
 * @returns sessionId
 */
export function getRunSessionId(fallback?: string): string | undefined {
  return runScopeStorage.getStore()?.sessionId ?? fallback;
}
