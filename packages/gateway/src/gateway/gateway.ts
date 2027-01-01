/**
 * Gateway — 核心守护进程
 *
 * 三层架构 Integration 层组件。
 * 职责：组装 Agent + 挂载协议适配器 + 管理生命周期。
 *
 * 架构：
 *   外部消息 → Channel Adapter → Gateway → SessionAwareRunner → Agent → LLM
 *
 * 使用方式：
 * ```ts
 * const gateway = new Gateway({ agents: [myAgent] });
 * gateway.registerProvider(openaiProvider);
 * gateway.registerChannel(httpAdapter);
 * gateway.registerTool(myTool);
 * await gateway.start();
 * ```
 */

import type { EndpointFileRecord } from '@octopi-agent/engine/harness/activation/notifications/registry.js';
import { projectEndpointSummary, type EndpointSummary } from './endpoint-summary.js';
import type { RegisteredTool, SessionMeta } from '@octopi-agent/core/types.js';
import { agentOwnershipTenantOf } from '@octopi-agent/engine/harness/governance/registry/service.js';
import {
  isKnowledgeLocationAllowed,
  resolveCanonicalLocation,
} from '@octopi-agent/engine/harness/knowledge/location.js';
import { DEFAULT_TENANT_ID, PLATFORM_TENANT_ID } from '@octopi-agent/core/types.js';
import type { AgentId, Binding, TenantId } from '@octopi-agent/engine/harness/governance/registry/types.js';
import { isContextSizeSnapshot } from '@octopi-agent/engine/harness/context/types.js';
import { readTitleState } from '@octopi-agent/core/types/session.js';
import { elidedCharsMarker } from '@octopi-agent/core/elision.js';
import type { AgentDefinition, ModelConfig } from '@octopi-agent/engine/harness/shared/types/agent-definition.js';
import { normalizeOwnerKey } from '@octopi-agent/engine/harness/activation/ownership.js';
import type {
  ChannelAdapter,
  ChannelAttachment,
  ChannelMessage,
  ChannelMention,
  ChannelInteraction,
  ChannelQuestionCard,
  ChannelConversation,
  ChannelPairingResult,
  ChannelReply,
} from '@octopi-agent/engine/harness/extension/plugin-ecosystem/channel-types.js';
import type { JsonSchema } from '@octopi-agent/engine/harness/extension/plugin-ecosystem/plugins/manifest.js';
import type { GitStatusSnapshot } from '@octopi-agent/engine/harness/extension/plugin-ecosystem/tools/git-status-snapshot.js';
import type { EffectPolicyConfig, ProcessIsolationProfile } from '@octopi-agent/engine';
import { mergeEffectPolicy } from '@octopi-agent/engine';
import { expandHomePath } from '@octopi-agent/engine/paths.js';
import { resolveSessionReleasedDir } from '@octopi-agent/engine/harness/session/attachments/paths.js';
import { KNOWLEDGE_SOURCE_KINDS } from '@octopi-agent/engine/harness/knowledge/location.js';
import { SessionArchiveService, type ArchiveEntryInfo } from '@octopi-agent/engine/integration/storage/archives/service.js';
import {
  nextRetentionRunAt,
  shouldRunRetention,
} from '@octopi-agent/engine/integration/storage/archives/retention-job.js';
import { bundlePathFor } from '@octopi-agent/engine/integration/storage/archives/read.js';
import type { GatewayConfig } from '../types/gateway-config.js';

import type { HookContext } from '@octopi-agent/engine/harness/shared/types/hook-context.js';
import type { AgentEvent } from '@octopi-agent/core/primitives/event-bus.js';
import {
  buildContextLayersSnapshot,
  emptyContextLayersSnapshot,
  withMessageSlots,
  type ContextLayersSnapshot,
  type MessageSlotView,
} from '@octopi-agent/engine/harness/context/layer-snapshot.js';
import type {
  AssembleManifest,
  ContextLayerId,
} from '@octopi-agent/engine/harness/context/layer-types.js';
import type { ModelProvider } from '@octopi-agent/core/interfaces/model-provider.js';
import type { Observer } from '@octopi-agent/core/interfaces/observer.js';
import type { SessionStore } from '@octopi-agent/core/interfaces/session-store.js';
import type { SessionData } from '@octopi-agent/engine/harness/session/types.js';
import { applyUserTitle, maybeUpdateSessionTitle } from './session-title.js';
import { resolveReviewDelegation } from './skill-lifecycle-host.js';
import type { StreamingChannelAdapter } from '../protocols/http.js';
import { projectUserMessageContent } from '../web/conversation/projection.js';
import { toSessionFileName } from '@octopi-agent/core/session-filename.js';
import {
  allocateDerivedSessionId,
  isDerivedInstanceId,
  resolveExplicitSessionId,
  type SessionInstanceLookup,
} from './session-instance.js';
import type { Message } from '@octopi-agent/core/types.js';
import { createHmac, randomUUID } from 'node:crypto';
import { basename, join } from 'node:path';
import { existsSync } from 'node:fs';
import { appendFile, mkdir, readFile, rm } from 'node:fs/promises';
import { CircuitBreaker } from '@octopi-agent/engine/harness/run/reliability/circuit-breaker.js';
import { isTurnStartContent } from '@octopi-agent/engine/harness/context/turn-envelope.js';
import { isTurnInput } from '@octopi-agent/engine/harness/context/layer-types.js';
import { wrapProviderWithCircuitBreaker } from '@octopi-agent/engine/harness/run/reliability/provider-wrapper.js';
import { resolveModel, resolveModelRef, resolveCatalogEntry, parseModelRef } from '@octopi-agent/engine/harness/run/model/index.js';
import { PluginManager } from '@octopi-agent/engine/harness/extension/plugin-ecosystem/plugins/manager.js';
import type { PluginProviderRecord, PluginChannelRecord } from '@octopi-agent/engine/harness/extension/plugin-ecosystem/plugins/contribution-registry.js';
import {
  ClientToolRegistry,
  ClientStreamTransport,
  type ClientStreamChannel,
  type ClientStreamSampleInput,
  type ClientToolCall,
  type ClientToolCallId,
  type ClientToolCallOutcome,
  type ClientToolDescriptor,
} from '@octopi-agent/engine/harness/extension/plugin-ecosystem/client-tools/index.js';
import { ClientToolHost } from './client-tools-host.js';
import { FileReleaseService, type FileReleaseIndexEntry } from './file-release.js';
import { getOctopiHome } from '@octopi-agent/engine/paths.js';
import { CommandRouter } from '@octopi-agent/engine/harness/extension/plugin-ecosystem/commands/router.js';
import {
  createBuiltinCommands,
  createClientCatalogCommand,
  issuesFromRegistry,
  skillCommandsFromManager,
  loadUserCommandDefs,
  pluginCommandsFromManager,
  type BuiltinHost,
} from '@octopi-agent/engine/harness/extension/plugin-ecosystem/commands/index.js';
import type { CommandCatalogItem, CommandDefinition, CommandResult, PrincipalRef, SessionOp, SessionReadView } from '@octopi-agent/engine/harness/extension/plugin-ecosystem/commands/types.js';
import { CommandAuditJournal } from './command-audit.js';
import { PluginServiceSupervisor } from '@octopi-agent/engine/harness/extension/plugin-ecosystem/hooks/services.js';
import type { PluginServiceRecord } from '@octopi-agent/engine/harness/extension/plugin-ecosystem/plugins/contribution-registry.js';
import { IssueRegistry } from '@octopi-agent/engine/harness/observability/diagnostics/registry.js';
import type { SystemIssue } from '@octopi-agent/engine/harness/observability/diagnostics/types.js';

import { DefaultEventBus } from '@octopi-agent/core/primitives/event-bus.js';
import { SessionAwareRunner } from '@octopi-agent/engine/harness/run/runner.js';
import { getRunScope } from '@octopi-agent/engine/harness/run/run-scope.js';
import {
  buildToolLlmParameters,
  prepareHandlerArgs,
  resolveToolCallPurpose,
} from '@octopi-agent/engine/harness/agent/tool-purpose.js';
import { AgentRuntime, ExplicitRouter } from '@octopi-agent/engine/harness/activation/index.js';
import type { InProcessAgentHandle } from '@octopi-agent/engine/harness/run/run-host.js';
import { RemoteRunBackend } from './remote-run-backend.js';
import { PulseScheduler } from './pulse-scheduler.js';
import { JsonPulsePhaseStore } from './pulse-phase-store.js';
import { FleetRunBackend, type InstanceBackend } from './supervise/fleet-backend.js';
import { FleetOps, type SpawnOutcome } from './supervise/ops.js';
import type { InstanceRecord } from './supervise/registry.js';
import { InstanceRegistry, RouteConfig } from './supervise/registry.js';
import type {
  ClientToolVisibilitySnapshot,
  ClientToolWireSpec,
  RunHostNotify,
} from '@octopi-agent/engine/harness/activation/run-protocol.js';
import { InProcessSessionLock } from '@octopi-agent/engine/harness/run/concurrency/session-lease.js';
import { RunAssembly, toolApprovalToRequestInput, approvalOutcomeToHitlAskResult } from './run-assembly.js';
import { dispatchChannelMessage } from '@octopi-agent/engine/integration/agent-runtime/channel-message-source.js';
import { correlateReply } from '@octopi-agent/engine/harness/activation/notifications/reply-correlator.js';
import { routeInboundReply, isTargetSender, SOVEREIGNTY_IDLE_MS } from '@octopi-agent/engine/harness/activation/notifications/reply-router.js';
import { PendingQuestionExistsError, normalizeConversationId } from '@octopi-agent/engine/harness/activation/notifications/pending-questions.js';
import { DEFAULT_AWAIT_TIMEOUT_MS } from '@octopi-agent/engine/harness/activation/notifications/tools.js';
import { SessionAclService } from '@octopi-agent/engine/harness/governance/session-acl/service.js';
import type { HitlDecision, MemoryEffectJournal, ToolFileEffects } from '@octopi-agent/core/types/tools.js';
import { defaultHitlCache } from '@octopi-agent/engine/harness/governance/human-in-the-loop/decision-cache.js';
import { ObserverHub } from '@octopi-agent/engine/harness/observability/observer/hub.js';
import type {
  RunMessagesSnapshot,
  RunObservatorySnapshot,
} from '@octopi-agent/engine/harness/observability/observer/types.js';

// Web REST 骨架所需的 Gateway 扩展类型
// ================================================================

/** 服务重启预检行：在途 Run 的会话（POST /service/restart 409 载荷与确认清单） */
export interface ServiceRunningSession {
  sessionId: string;
  /** 在途 Run 归属 agent（同会话多 agent 时并列） */
  agentIds: string[];
  /** 会话标题（meta 投影；无标题为 null） */
  title: string | null;
  /** 该会话在途 Run 数 */
  runCount: number;
}

/** Pending approval 请求载荷（SEC-7 单模型） */
export interface PendingApprovalRequest {
  id: string;
  /** high_risk 工具确认 | host-gate 效应确认 */
  kind: 'high_risk' | 'effect';
  toolName: string;
  arguments: Record<string, unknown>;
  riskLevel: 'low' | 'medium' | 'high' | 'critical' | 'unknown';
  riskDescription: string;
  actionDescription: string;
}

/** 审批作用域（映射 HitlDecision） */
export type ApprovalScope = 'once' | 'session' | 'always';

/** Pending approval 视图 */
export interface PendingApprovalView {
  id: string;
  sessionId: string;
  agentId: string;
  request: PendingApprovalRequest;
  status: 'pending' | 'approved' | 'rejected';
  createdAt: number;
  /** 引擎确认窗截止时刻（与 ops 审计 confirm_timeout 同一时刻口径；迟到点击记 rejected/late，不补记 approved） */
  deadlineAt?: number;
  updatedAt?: number;
  decidedAt?: number;
  decisionReason?: string;
  decisionScope?: ApprovalScope;
  /** ops P5：谁批的（宿主归因；未知缺省，不编造） */
  decidedBy?: string;
  /** ops P5：经哪条通道（gateway 事件 | webhook 回执） */
  decisionChannel?: 'gateway' | 'webhook' | 'channel';
}

/** ask_user 待答问题视图 */
export interface PendingQuestionView {
  id: string;
  sessionId: string;
  agentId: string;
  question: string;
  options?: string[];
  status: 'pending' | 'answered' | 'cancelled';
  createdAt: number;
  updatedAt?: number;
  decidedAt?: number;
  answer?: string;
}

/**
 * cancel 时回给等待方的哨兵值。
 * 工具侧识别后抛 abort 错误，不得把空串当用户回答。
 */
export const ASK_USER_CANCELLED = '__ask_user_cancelled__';

/** 渠道审批卡/文本选项（H4 审批回调面）：选项文本 → resolvePendingApproval 输入。 */
const CHANNEL_APPROVAL_OPTIONS = ['批准（本次）', '批准（本会话）', '始终批准', '拒绝'] as const;
const CHANNEL_APPROVAL_ACTIONS: Record<
  string,
  { action: 'approve' | 'reject'; scope?: ApprovalScope }
> = {
  '批准（本次）': { action: 'approve', scope: 'once' },
  '批准（本会话）': { action: 'approve', scope: 'session' },
  '始终批准': { action: 'approve', scope: 'always' },
  '拒绝': { action: 'reject' },
};

/** Normalized risk level for approval display（已迁 run-assembly.ts，随 confirmHighRisk 尾部） */

/** RegisteredTool → AgentTool（热更新已 build Agent 的 client tool）。
 * 实现已迁 engine（harness/agent/registered-tool-adapter.ts，客户端工具面随 run 节点，
 * P0b）；此处保留导出面供既有测试。 */
export { registeredToolToAgentTool } from '@octopi-agent/engine/harness/agent/registered-tool-adapter.js';

/**
 * knowledge.required 准入判定（纯函数）：`required: true` 且知识运行时未达 `ready`
 * 时返回拒绝原因（run 起点复核用）；`required` 非 true 时恒放行（fail-open 缺省）。
 *
 * `degraded` / `disabled` / 启动中（ref 未落定）均判不可用；远程（baseUrl）Service
 * 无独立连接探测，状态以运行时已知值为准。
 *
 * @param required - `knowledge.required` 配置值
 * @param state - Knowledge 运行时状态（`getKnowledgeState()` 同源：boot 失败 = `degraded`）
 * @returns 拒绝原因（含稳定前缀 `knowledge_required:`）；放行时 undefined
 */
export function knowledgeRequiredAdmissionError(
  required: boolean | undefined,
  state: import('./knowledge-runtime.js').KnowledgeRuntimeState | 'starting',
): string | undefined {
  if (required !== true) return undefined;
  return state === 'ready'
    ? undefined
    : `knowledge_required: Knowledge Service is not ready (state=${state}); run refused by knowledge.required`;
}

/**
 * Knowledge 准入闸门闭包工厂（单源：run-serve-child 与测试共用，勿再手抄包装形状）。
 *
 * @param required - `knowledge.required` 政策（缺省 fail-open）
 * @param getState - 运行时状态读取（boot 快照 / syncKnowledgeState 镜像）
 * @returns RunHost.admissionGate 闭包（拒因含稳定前缀 `knowledge_required:`）
 */
export function makeKnowledgeAdmissionGate(
  required: boolean | undefined,
  getState: () => import('./knowledge-runtime.js').KnowledgeRuntimeState | 'starting',
): NonNullable<
  import('@octopi-agent/engine/harness/run/run-host.js').RunHostOptions['admissionGate']
> {
  return () => {
    const state = getState();
    const error = knowledgeRequiredAdmissionError(required, state);
    return error ? { event: 'ops.knowledge.run_refused', error, state } : undefined;
  };
}

/** WebUI 模型目录条目（与 harness/run/model ModelCatalogEntry 对齐） */
export interface ModelCatalogItem {
  id: string;
  provider: string;
  model: string;
  /** 未配置时为 null（未知，不猜测） */
  contextWindow: number | null;
  maxOutputTokens?: number;
  /** 能力声明（models.providers[].models[] 透传；未声明不下发） */
  reasoning?: boolean;
  /** thinkingLevel 档位可表达集（[] = 明确不支持；缺省 = 不管理/未知） */
  thinkingLevels?: Array<'off' | 'low' | 'medium' | 'high'>;
  /** true = provider 经适配插件路由（档位映射受契约保证，可暴露全档）；缺省 = 标准协议（UI 只给开/关） */
  thinkingAdapted?: boolean;
  input?: Array<'text' | 'image' | 'audio' | 'video'>;
  known: boolean;
  source: string;
}

/**
 * 客户端工具桥效应账本 fail-loud 桩（m2）：gateway 侧执行腿拿不到 run 节点的
 * ToolFileEffects/MemoryEffectJournal（undo 记账在 run 进程），按 AGENTS.md
 * 「未实现即 throw，禁假数据桩」——调用方（客户端工具 handler）显式失败而非静默空转。
 * 同步 throw（F6）：异步 reject 在 fire-and-forget 调用点会变 unhandled rejection，
 * 同步抛留在调用方帧内可被其 try/catch 捕获（与 run-host 的 not_implemented 同形态）。
 */
function notImplementedEffect(surface: string): () => Promise<never> {
  return () => {
    throw new Error(`not_implemented: client tool bridge has no ${surface} journal (run-node side only)`);
  };
}

const bridgeFileEffects: ToolFileEffects = {
  writeFile: notImplementedEffect('file write'),
  appendFile: notImplementedEffect('file append'),
  recordDelete: notImplementedEffect('file delete'),
  recordCreate: notImplementedEffect('file create'),
  recordRename: notImplementedEffect('file rename'),
  recordOverwrite: notImplementedEffect('file overwrite'),
  noteNotReversed: notImplementedEffect('not-reversed'),
};

const bridgeMemoryEffects: MemoryEffectJournal = {
  recordInsert: notImplementedEffect('memory insert'),
  recordUpdate: notImplementedEffect('memory update'),
  recordDelete: notImplementedEffect('memory delete'),
};

/** `resolveCatalogEntry` 结果 → WebUI 目录条目（唯一转换点，防两处字面量漂移） */
function toCatalogItem(e: {
  id: string;
  provider: string;
  model: string;
  contextWindow: number | null;
  maxOutputTokens?: number;
  reasoning?: boolean;
  thinkingLevels?: Array<'off' | 'low' | 'medium' | 'high'>;
  input?: Array<'text' | 'image' | 'audio' | 'video'>;
  known: boolean;
  source: string;
}, thinkingAdapted?: boolean): ModelCatalogItem {
  return {
    id: e.id,
    provider: e.provider,
    model: e.model,
    contextWindow: e.contextWindow,
    maxOutputTokens: e.maxOutputTokens,
    reasoning: e.reasoning,
    ...(e.thinkingLevels === undefined ? {} : { thinkingLevels: e.thinkingLevels }),
    ...(thinkingAdapted ? { thinkingAdapted: true } : {}),
    input: e.input,
    known: e.known,
    source: e.source,
  };
}

/** Agent 默认模型摘要 */
export interface AgentModelSummary {
  agentId: string;
  /** agent 配置的默认模型 id（`provider/model`） */
  defaultModelId: string;
}

/** WebUI 模型目录 */
export interface ModelCatalog {
  models: ModelCatalogItem[];
  agents: AgentModelSummary[];
  /** models.level 分级名（mini/standard/pro 等） */
  levels?: Record<string, { primary: string; fallback?: string[] }>;
}

/** session 模型选择结果 */
export interface SessionModelView {
  sessionId: string;
  agentId: string;
  /** 当前生效模型 id；null 表示沿用 agent 默认 */
  modelId: string | null;
  defaultModelId: string;
  /** 当前生效模型的能力快照（UI 只读，禁止再猜窗口） */
  resolved?: ModelCatalogItem;
}

// ================================================================
// 默认 Session Store（OCTOPI_HOME/sessions）
// ================================================================

/**
 * 投影门面（P1-1a / MAJ-1 修复）：包任意 SessionStore 的写口，写后补投影。
 * 投影装配与 store 来源解耦——生产组合根注入 store（daemon.ts）与默认工厂同走
 * 本包装（单一挂点=本门面；store 构造钩子不承担投影）。I2：投影失败仅 warn。
 */
function projectStore<T>(
  inner: SessionStore<T>,
  hooks: { project: (sessionId: string) => Promise<void>; remove: (sessionId: string) => Promise<void> },
): SessionStore<T> {
  const after = async (sessionId: string): Promise<void> => {
    await hooks.project(sessionId);
  };
  return {
    load: (sessionId) => inner.load(sessionId),
    save: async (sessionId, data) => {
      await inner.save(sessionId, data);
      await after(sessionId);
    },
    ...(inner.updateMetadata
      ? {
          updateMetadata: async (
            sessionId: string,
            mutate: (meta: Record<string, unknown>) => void | Record<string, unknown>,
          ): Promise<void> => {
            await inner.updateMetadata!(sessionId, mutate);
            await after(sessionId);
          },
        }
      : {}),
    ...(inner.syncMessages
      ? {
          syncMessages: async (sessionId: string, messages: readonly unknown[]): Promise<void> => {
            await inner.syncMessages!(sessionId, messages);
            await after(sessionId);
          },
        }
      : {}),
    list: (filter) => inner.list(filter),
    delete: async (sessionId, options) => {
      // options（relocateTo）如实转发：封存搬迁走本门面时不得吞参数（吞了=空包丢正文）
      await inner.delete(sessionId, options);
      await hooks.remove(sessionId);
    },
    exists: (sessionId) => inner.exists(sessionId),
  };
}

/** 投影索引装配（MAJ-1：与 store 来源解耦的单点创建；失败仅 warn 降级 scan-only，I2） */
async function createProjectionIndex(): Promise<
  import('@octopi-agent/engine/integration/storage/session-index.js').SessionIndexBackend | undefined
> {
  try {
    const { createSqliteSessionIndex } = await import(
      '@octopi-agent/engine/integration/storage/session-index.js'
    );
    const index = await createSqliteSessionIndex({
      dbPath: join(getOctopiHome(), 'sessions.index.db'),
    });
    await index.ensureSchema();
    return index;
  } catch (err) {
    console.warn(
      `[Gateway] session index unavailable (search degrades to scan-only): ${err instanceof Error ? err.message : String(err)}`,
    );
    return undefined;
  }
}

/**
 * 无显式 store 时，在 OCTOPI_HOME/sessions 创建持久化 JSONL store。
 * 禁止改回 SqliteSessionStore（已删除；见 arch/session-history-search.md）。
 *
 */
async function createDefaultStore(_agents: AgentDefinition[]): Promise<SessionStore<SessionData>> {
  // SessionStore 构造成本高（环形缓冲/目录扫描）：首次解析后缓存；显式 store 则不触发。
  // 投影不在此挂（MAJ-1 修复）：装配统一走 projectStore 门面，与 store 来源解耦。
  const { JsonlSessionStore } = await import('@octopi-agent/engine/integration/storage/jsonl.js');
  return new JsonlSessionStore({
    sessionsDir: join(getOctopiHome(), 'sessions'),
  });
}

/**
 * git-status 读缓存 TTL（毫秒，单调时钟）：短窗去重，多标签页/多客户端不重复
 * spawn git。资源护栏按代码常量管理（同 sandbox 16MB 上限、工具 8k 输出门先例）。
 *
 * 刻意不做成配置项：TTL 只在「多客户端/多标签页同键并发」时有意义，单客户端
 * 下前端 `inFlightRef` 自互斥已足够；且 `web.gitStatusPollSeconds` 是**客户端轮询**
 * 参数（CLI 读后写进 /octopi-config.js），Gateway 进程不读 `web` 段——真要开放
 * 得新开网关侧配置面，为三个调不动的护栏常量付这个价不划算。
 */
const GIT_STATUS_CACHE_TTL_MS = 1_000;

/** git-status 并发上限（不同键的并发）：超出报 `git_status_busy`（429） */
const GIT_STATUS_MAX_CONCURRENCY = 4;

/** git-status 读缓存条目上限（超出淘汰最旧） */
const GIT_STATUS_CACHE_MAX_ENTRIES = 256;

/** LLM describe boot sweep 单次上限（存量启发式源批量升级的滴灌预算；余量留给后续 boot） */
const DESCRIBE_BOOT_SWEEP_CAP = 20;

/**
 * 并发闸门：上限内发放一次性归还句柄，超出返回 null。
 *
 * @param max - 同时在飞的最大数量（必须为正整数）
 * @returns tryAcquire 发放归还句柄（null=满）；句柄幂等，重复调用只归还一次
 */
export function createConcurrencyGate(max: number): {
  tryAcquire: () => (() => void) | null;
} {
  if (!Number.isInteger(max) || max <= 0) {
    throw new Error(`gate_invalid: max must be a positive integer (got ${String(max)})`);
  }
  let active = 0;
  return {
    tryAcquire: () => {
      if (active >= max) return null;
      active += 1;
      let released = false;
      return () => {
        if (released) return;
        released = true;
        active -= 1;
      };
    },
  };
}

/** 启动窗口期入站消息缓冲上限（防御性容量，超限拒收并 fail loud） */
const PENDING_INBOUND_CAP = 100;

/** await 路径发送硬预算（review M4）：adapter.send 悬挂不得永久占单飞——
 *  超预算按发送失败撤挂起报错；timeout 参数语义 = 「等回复」时长，从此后起算 */
const SEND_AWAIT_BUDGET_MS = 30_000;

/**
 * 已送达但记账失败（arch/outbound-messaging.md §4；review M3）：消息**已到用户
 * 手里**——调用方绝不应重发（重发 = 用户重复收信）。`ref` 仅在出站记录已落时有。
 */
class DeliveredUnaccountedError extends Error {
  constructor(message: string, readonly ref?: string) {
    super(message);
    this.name = 'DeliveredUnaccountedError';
  }
}

export class Gateway {
  /** 已注册的 Agent */
  private agents = new Map<string, AgentDefinition>();
  /** git-status 读缓存（key 含路径+隔离签名+maxEntries；单调时钟 TTL，超限淘汰最旧） */
  private gitStatusCache = new Map<
    string,
    { expiresAtMono: number; payload: GitStatusSnapshot & { path: string } }
  >();
  /** git-status 单飞表：同键并发共享同一次读（缓存 miss 不各自 spawn git） */
  private gitStatusInflight = new Map<
    string,
    Promise<GitStatusSnapshot & { path: string }>
  >();
  /** git-status 并发闸门（约束不同键的并发） */
  private gitStatusGate = createConcurrencyGate(GIT_STATUS_MAX_CONCURRENCY);
  /** 已注册的 Channel Adapter */
  private channels = new Map<string, ChannelAdapter>();
  /** bot 凭证归属锚（§9 Q11=a）：渠道 label → 租户 id */
  private channelTenants = new Map<string, TenantId>();
  /** Plugin Manager */
  private pluginManager: PluginManager;
  private readonly commandAudit!: CommandAuditJournal;
  /** 插件发现幂等位：PluginLoader 不去重，重复 discover 会双注册 hooks/命令 */
  private pluginsDiscovered = false;
  /** Session Store */
  private store!: SessionStore<SessionData>;
  /** 检索投影（P1-1 单写者=gateway 门面；I2 可重建非权威，undefined=降级 scan-only） */
  private sessionIndex?: import('@octopi-agent/engine/integration/storage/session-index.js').SessionIndexBackend;
  /** 投影补差节流（per session，run 写后通知合并；见 handleRunHostNotify） */
  private readonly projectionThrottle = new Map<string, { last: number; timer?: ReturnType<typeof setTimeout> }>();
  /** Gateway 配置 */
  private config: GatewayConfig;
  /** DM 作用域 */
  private dmScope: string;
  /** Ready is true only after all required plugin services have started. */
  private started = false;
  private starting = false;
  private stopping = false;
  /** 服务重启已安排（requestServiceRestart 幂等闸：不拉第二个 respawn 助手） */
  private serviceRestartPending = false;
  /** 本服务实例的启动时刻（/health startedAt：重启恢复判定的新旧实例身份依据） */
  private readonly serviceStartedAt = Date.now();
  /** 重启探测/安排在途（并发触发共享同一次结果，防双助手；完成后清空） */
  private serviceRestartProbe: Promise<
    { restarting: true } | { restarting: false; runningSessions: ServiceRunningSession[] }
  > | null = null;
  /**
   * 启动窗口期（channels 逐个 start、gateway_start hook 未完）的入站消息缓冲，
   * started=true 后按序回放。上限防御内存膨胀；超限拒收（fail loud）。
   */
  private pendingInbound: ChannelMessage[] = [];
  private pluginServices!: PluginServiceSupervisor;
  private readonly activeChannels = new Set<ChannelAdapter>();
  /** 事件监听器 */
  private listeners: Array<(event: AgentEvent) => void> = [];
  /** Provider */
  private providers = new Map<string, ModelProvider>();
  /** 热更退役 provider（延迟回收；stop 兜底排空） */
  private retiredProviders: ModelProvider[] = [];
  /** 工具 */
  private tools: RegisteredTool[] = [];
  /** 客户端工具桥在途执行腿（callId → 中止句柄；client_tool_cancel 撤销） */
  private readonly clientToolAborts = new Map<string, AbortController>();
  /** 每 agent 记忆逆放器（L3 P2） */
  private memoryRestorers = new Map<string, import('@octopi-agent/engine').MemoryEffectRestorer>();
  /** 委派编排运行时（arch/delegation.md）惰性创建 */
  private delegationRuntime?: import('@octopi-agent/engine/harness/collaboration/delegation/wiring.js').DelegationRuntime;
  /** ensureDelegationRuntime 首建合流（防并发双建；仅缓存成功创建的 runtime） */
  private delegationRuntimePromise?: Promise<
    import('@octopi-agent/engine/harness/collaboration/delegation/wiring.js').DelegationRuntime | undefined
  >;
  /** 委派未启用诊断日志只打一次 */
  private delegationSkippedLogged = false;
  /**
   * run 托管契约缝（arch/service-topology.md §4）：挂载槽 / in-flight 计数 /
   * P0b 起执行面在 run 实例进程（RemoteRunBackend；InProcess 脚手架已删）。
   * 已注记旁路（P0b 收口，见 §9）：构建期 Runner 装配（buildAgent 内
   * setObserverHub/setModelResolver）与 delegation 子 run（attach 持裸 runner）。
   */
  /** run 实例后端（P0b：执行面唯一 remote 实现；start() 时 fork run 实例子进程） */
  private runBackend?: RemoteRunBackend;
  /** 路由期望状态（Q3=A：运行态 + config 播种；fleet 与 ops 同源） */
  private readonly fleetRoute = RouteConfig.seed({ versionPointer: 'self' });
  /** fleet 路由面（P0c-2）：N 个 run 实例当一个服务路由；对内呈现 RunBackend 契约 */
  private readonly fleet = new FleetRunBackend({ route: this.fleetRoute });
  /** 脉搏调度器（P0c A′）：run 实例周期任务的唯一触发源（§5.4 触发面归 gateway） */
  private pulseScheduler?: PulseScheduler;
  /** 实例事实登记（MAJ-4：ops 的 registry；自举实例同登记） */
  private readonly fleetRegistry = new InstanceRegistry();
  /** 生命周期 ops（MAJ-4：§5.2 原语；web /api/v1/fleet/* 消费） */
  private fleetOps?: FleetOps;
  /** 装配测试缝专用会话锁（生产锁在 run 实例进程内；见 assembly getSessionLock） */
  private readonly seamSessionLock = new InProcessSessionLock();
  /** 流式 adapter 引用（用于广播事件） */
  private streamingAdapters: StreamingChannelAdapter[] = [];
  /** RUN_EVENT 已广播的 Loop 事件对象（总线原始副本去重，防双投） */
  private readonly wrappedRunEvents = new WeakSet<object>();
  /** 每个 provider 的熔断器 */
  private circuitBreakers = new Map<string, CircuitBreaker>();
  /** 默认 store 的异步初始化 Promise（未传入 store 时） */
  private _storeReady = false;
  /** Web Runtime pending approvals（confirmHighRisk / confirmEffect） */
  private pendingApprovals = new Map<string, PendingApprovalView>();
  private approvalResolvers = new Map<
    string,
    (decision: HitlDecision | import('@octopi-agent/core/types/tools.js').ConfirmOutcome) => void
  >();
  /** ask_user 待答（UI 答完 resolve 等待工具） */
  private pendingQuestions = new Map<string, PendingQuestionView>();
  private questionResolvers = new Map<string, (answer: string) => void>();
  /**
   * 渠道派发的 Run 来源（H4）：派发期间写入、Run 结束清理；ask_user 到达时
   * 据此把问题送回原渠道会话，实现「IM 里问答」。
   */
  private channelRunOrigins = new Map<
    string,
    { channel: string; conversationId: string; senderId: string; messageId: string; refs?: number }
  >();
  /**
   * 渠道侧待答问题（单飞：channel + conversationId → 问题）。
   * 同会话同提问人的下一条文本消息 first-wins 认领为答案。
   */
  private channelPendingQuestions = new Map<
    string,
    {
      kind: 'question' | 'approval';
      questionId?: string;
      approvalId?: string;
      sessionId: string;
      channel: string;
      conversationId: string;
      senderId: string;
      options?: string[];
      /** F6 卡片按钮：发出的卡片消息 id 与规格（用于点击后回显已选） */
      messageId?: string;
      card?: ChannelQuestionCard;
    }
  >();
  /** Client Tool（客户端能力 → tool 面）*/
  private clientToolRegistry = new ClientToolRegistry();
  private clientStreamTransport!: ClientStreamTransport;
  private clientTools!: ClientToolHost;
  private fileReleases!: FileReleaseService;
  private sessionMetaQueues = new Map<string, Promise<void>>();
  /** 会话最近一次七层装配快照（含 content，仅 REST）；FIFO 防泄漏 */
  private lastContextLayers = new Map<string, ContextLayersSnapshot>();
  private static readonly MAX_CONTEXT_LAYERS_SESSIONS = 256;
  /** 产品 Observer 通道（Run 现场） */
  private observerHub: ObserverHub;
  /** models.level — 供 WebUI 模型目录展示分级名 */
  private modelLevels?: Record<string, { primary: string; fallback?: string[] }>;
  /** 激活宿主（arch/agent-runtime.md）；消息路径经 dispatch */
  private runtime: AgentRuntime;
  private gatewayBus: DefaultEventBus;
  /** AgentSignalSource 已挂到 AgentRuntime（委派 notify 推送的接收端） */
  private agentSignalMounted = false;
  /** ensureAgentSignalSource in-flight 合流（成功后置 mounted；失败清缓存留重试口） */
  private agentSignalSourcePromise?: Promise<void>;
  /** agentRuntime.agentSignal === false：显式关闭推送（委派退化为 poll + 状态提示） */
  private agentSignalPushDisabled = false;
  /** Session ACL（E6）；缺省内置五角色 */
  private sessionAcl: SessionAclService;
  /** 会话日程（arch/session-schedules.md）；进程级单例 + schedules.db */
  private sessionSchedules?: import('@octopi-agent/engine/harness/session/schedules/service.js').SessionScheduleService;
  /** 配置驱动定时任务（arch/jobs.md）；进程级单例 + jobs/ + jobs.db */
  private jobService?: import('@octopi-agent/engine/harness/activation/jobs/service.js').JobService;
  /** 通知端点注册表（arch/notification-endpoints.md）：~/.octopi/notifications/，jobs 通知解析用 */
  private endpointRegistry?: import('@octopi-agent/engine/harness/activation/notifications/registry.js').EndpointRegistry;
  /** 通知端点服务（配对码发信 + 发送限速；arch/notification-endpoints.md §3.1/§3） */
  private endpointService?: import('@octopi-agent/engine/harness/activation/notifications/service.js').EndpointService;
  private outboundLog?: import('@octopi-agent/engine/harness/activation/notifications/outbound-log.js').OutboundLog;
  /** 回复落账（批 B-2）：unlinked 可见收件箱 + 全量去向留痕（notifications/replies.jsonl） */
  private replyLog?: import('@octopi-agent/engine/harness/activation/notifications/reply-log.js').ReplyLog;
  /** 挂起问题存储（批 B-2 最小面；B-3 awaitReply 时序消费）：单飞约束 + first-wins
   *（注意与 ask_user 的 pendingQuestions Map（OP-RG-6 控制台待答）分轨——双传输共享
   * 语义但存储面独立，见 arch/outbound-messaging.md §4） */
  private replyPendingQuestions?: import('@octopi-agent/engine/harness/activation/notifications/pending-questions.js').PendingQuestionStore;
  /** 回复记录引用生成（与 ReplyLog 同源格式；claim 记账需要先生成后写两处） */
  private newReplyRef?: () => string;
  /** 目标对话 → 会话键映射（B-3 忙判定的定位素材；review H1：活跃度不在这里
   *  存——活跃度单源 = 会话历史（isSovereignActive），此表只回答「该对话的
   *  主权会话是哪个」。入站消息登记；有界，超限淘汰最旧） */
  private readonly conversationSessions = new Map<string, string>();

  /** 删除/封存进行中的会话 id → 引用计数（OP-WEB-3 准入互斥）：期间不再向同 id 准入，
   * 防落盘复活。计数而非布尔：并发删除/组重叠封存不得在先结束一方时提前解锁 */
  private readonly deletingSessions = new Map<string, number>();

  /** 标记删除中（引用计数 +1） */
  private pinDeleting(ids: Iterable<string>): void {
    for (const id of ids) this.deletingSessions.set(id, (this.deletingSessions.get(id) ?? 0) + 1);
  }

  /** 释放删除中标记（引用计数 -1；归零才解锁） */
  private releaseDeleting(ids: Iterable<string>): void {
    for (const id of ids) {
      const n = (this.deletingSessions.get(id) ?? 0) - 1;
      if (n > 0) this.deletingSessions.set(id, n);
      else this.deletingSessions.delete(id);
    }
  }

  /** 是否删除/封存进行中 */
  private isDeletingSession(id: string): boolean {
    return this.deletingSessions.has(id);
  }

  /** 对话定位键（归一单源 normalizeConversationId——忙判定/单飞/L3 同口径，
   *  review L1：大小写与空白不参与比较） */
  private conversationKey(channel: string, conversationId: string): string {
    return `${channel}:${normalizeConversationId(conversationId)}`;
  }

  /**
   * 主权会话活跃判定（**单源**——入站 L2 与 await 通道忙共用，review H1）：
   * 会话最后一条消息落在 SOVEREIGNTY_IDLE_MS 内 = 正在交互；会话不存在 =
   * 不活跃；加载失败 = 按活跃（fail-safe——宁可让消息走对话流也不误推进 L3
   * 认领/误放 await 挂起，review M9 同族），并留痕不静默。
   *
   * @param sessionKey - 主权会话键
   * @returns 是否活跃
   */
  private async isSovereignActive(sessionKey: string): Promise<boolean> {
    let loadFailed = false;
    const existing = await this.store.load(sessionKey).catch((err: unknown) => {
      loadFailed = true;
      console.warn(`[Gateway] sovereignty check: session load failed (${sessionKey}): ${err instanceof Error ? err.message : String(err)}; treating as active (fail-safe)`);
      return null;
    });
    if (loadFailed) return true;
    const history = existing?.messages ?? [];
    const lastAt = history.length > 0 ? (history[history.length - 1]?.timestamp ?? 0) : 0;
    return lastAt >= Date.now() - SOVEREIGNTY_IDLE_MS;
  }

  /**
   * 源头会话续跑的执行 agent 解析（resume-origin，arch/outbound-messaging.md §5）：
   * 会话续跑不换脑——跑的是**会话自己的 agent**。fail-closed 三分支（fail loud）：
   * 租户不符（跨租户注入闸，review M3——与 read_replies 租户收口同口径）/
   * 加载失败（区别于会话缺失，review L1）/ 会话或 agent 不可寻。三分支都不
   * 复活空会话、不错配 agent，由调用方显式落收件箱对应 reason。
   *
   * @param sessionId - 源头会话 id（OutboundLogEntry.sentBySessionId）
   * @param expectedTenant - 回复所属租户域（渠道 bot 归属锚，缺省 DEFAULT）
   * @returns 成功 = 会话归属 agent；失败 = 收件箱 reason（去向诚实可辨）
   */
  private async resolveSessionAgent(
    sessionId: string,
    expectedTenant: string,
  ): Promise<
    | { ok: true; agent: AgentDefinition }
    | { ok: false; reason: 'no-origin-session' | 'origin-load-failed' | 'tenant-mismatch' }
  > {
    let existing: import('@octopi-agent/engine/harness/session/types.js').SessionData | null;
    try {
      existing = await this.store.load(sessionId);
    } catch (err) {
      console.warn(
        `[Gateway] resume-origin: session load failed (${sessionId}): ${err instanceof Error ? err.message : String(err)}`,
      );
      return { ok: false, reason: 'origin-load-failed' };
    }
    if (!existing) {
      console.warn(
        `[Gateway] resume-origin: origin session not found (${sessionId}); routing to inbox (no-origin-session)`,
      );
      return { ok: false, reason: 'no-origin-session' };
    }
    const tenant = existing.tenantId ?? DEFAULT_TENANT_ID;
    if (tenant !== expectedTenant) {
      console.warn(
        `[Gateway] resume-origin: tenant mismatch (session=${sessionId}, sessionTenant=${tenant}, channelTenant=${expectedTenant}); routing to inbox (tenant-mismatch)`,
      );
      return { ok: false, reason: 'tenant-mismatch' };
    }
    const agentId = existing.primaryAgentId ?? existing.agentId ?? '';
    const agent = agentId === '' ? undefined : this.agents.get(agentId);
    if (!agent) {
      console.warn(
        `[Gateway] resume-origin: origin agent not resolvable (${sessionId} -> "${agentId}"); routing to inbox (no-origin-session)`,
      );
      return { ok: false, reason: 'no-origin-session' };
    }
    return { ok: true, agent };
  }
  /**
   * 渠道租户锚（arch/multi-tenancy.md §9 Q11=a）：bot 凭证归属，缺省 DEFAULT。
   * 「锚查询+缺省」语义一律走此单源；账面写入的「有锚才写」语义（ReplyLog/Trigger
   * 的 tenantId 条件键）在调用点显式判断 undefined——两者语义不同，勿混用。
   */
  private channelTenant(channel: string): import('@octopi-agent/core/types.js').TenantId {
    return this.channelTenants.get(channel) ?? DEFAULT_TENANT_ID;
  }
  /** 租户与定义面（arch/multi-tenancy.md，Q12）：registry.db 进程内单例 */
  private registry?: import('@octopi-agent/engine/harness/governance/registry/service.js').RegistryService;
  /**
   * 暂存待挂的 model 引用解析器（E1 软校验）：daemon 在 start() 前调用 attach——
   * 那会儿 registry 还没创建，必须暂存到 start() 里 registry 就位后再挂（否则是空操作）。
   */
  private pendingModelRefResolver?: import('@octopi-agent/engine/harness/governance/registry/service.js').ModelRefResolver;
  /** 暂存待挂的 L1 供给清单（E1 offering 写入校验）：同上，start() 前注入、registry 就位后挂 */
  private pendingModelSupplierCatalog?: import('@octopi-agent/engine/harness/governance/registry/service.js').ModelSupplierCatalog;
  /** E2 run 准入执法 checker（registry 创建时构造；run-assembly 注入） */
  private _runAdmission?: import('@octopi-agent/engine/harness/governance/registry/run-admission.js').RunAdmissionChecker;
  /** E3 用量台账（usage.db，gateway 单写者）：计量落点 + quotaState used + 看板 */
  private _usageStore?: import('@octopi-agent/engine/harness/governance/accounting/usage-store.js').UsageStore;
  /** E3 周期键单源（registry/quota.ts quotaPeriodKey；init 时暂存供 sync 侧用） */
  private _quotaPeriodKey?: (at?: number) => string;
  /** registry 托管 agent 运行时桥（T2）：家当物化 + 定义换装；宿主注入（daemon，start 前） */
  private registryAgentBridge?: {
    materialize(
      record: import('@octopi-agent/engine/harness/governance/registry/types.js').AgentRecord,
    ): Promise<AgentDefinition>;
    /** 显式家当回收（fork 3a purge 口）；旧桥实现可不带（未接 = 不支持 purge） */
    purge?(
      record: import('@octopi-agent/engine/harness/governance/registry/types.js').AgentRecord,
    ): Promise<void>;
  };
  /** 会话标题更新去重（同 session 并发只跑一次） */
  private titleUpdatePromises = new Map<string, Promise<void>>();
  /** 进行中又有新触发时的 trailing 标记 */
  private titleUpdatePending = new Set<string>();
  /** Knowledge Service（manageLocal + Client）；Promise 缓存防并发双启动 */
  private knowledgeRuntimePromise?: Promise<
    import('./knowledge-runtime.js').GatewayKnowledgeRuntime
  >;
  /** start() 完成后的 runtime 实例，供 /health 同步读取 */
  private knowledgeRuntimeRef?: import('./knowledge-runtime.js').GatewayKnowledgeRuntime;
  /** 启动过程状态：ref 未就绪时用，避免 /health 把 starting 误报成 disabled */
  private knowledgeBootState: 'idle' | 'starting' | 'failed' = 'idle';
  /** 产品问题面 */
  private issueRegistry: IssueRegistry;
  /** 会话内 /xxx 命令调用面 */
  private commandRouter: CommandRouter;
  /** user/skill 命令是否已装载（启动时装载，不依赖 buildAgent） */
  private commandSourcesReady = false;
  /** 技能生命周期宿主（skill-state 懒建 + per-agent 缓存；与 run-serve-child 共用一份实现） */
  private skillLifecycleHost?: import('./skill-lifecycle-host.js').SkillLifecycleHost;
  /** 技能索引冻结存取（session 附属文件；无状态，懒建单例） */
  private frozenSkillIndexStore?: import('@octopi-agent/engine/harness/context/skill-freeze.js').FrozenSkillIndexStore;

  /**
   * 技能生命周期服务（skill-creator 能力；arch/skill-creation-design.md）。
   * 启用闸门 + skill_submit/skill_status 的单一实现来源。
   *
   * @param agentId - agent id
   * @returns 生命周期服务；skill-state 打开失败时 undefined（无闸门降级并告警）
   */
  private async skillLifecycleFor(
    agentId: string,
  ): Promise<
    import('@octopi-agent/engine/harness/extension/plugin-ecosystem/skills/lifecycle.js').SkillLifecycle | undefined
  > {
    const { createSkillLifecycleHost } = await import('./skill-lifecycle-host.js');
    this.skillLifecycleHost ??= createSkillLifecycleHost({
      // 审查策略供给 + llm-gated 的审查模型解析（agents[].skillReviewPolicy）
      getReviewPolicy: (id) => this.agents.get(id)?.skillReviewPolicy,
      resolveModel: (id) => this.resolveAgentReviewModel(id),
    });
    return this.skillLifecycleHost.get(agentId);
  }

  /**
   * 审查委托模型解析（P4 独立审查者）：经 `agents[].skillReviewAgent` 委托的
   * reviewer agent 模型——独立于被审 agent，消除自审。守卫与告警在
   * `resolveReviewDelegation` 单一实现（自指拒绝/目标缺失退 human/同模型告警）。
   *
   * @param agentId - 被审 agent id（其 config 声明委托目标）
   * @returns 委托 reviewer 的 provider+model；无有效委托时 null
   */
  private resolveAgentReviewModel(
    agentId: string,
  ): { provider: ModelProvider; model?: string } | null {
    return resolveReviewDelegation(
      agentId,
      this.agents,
      this.providers,
      (m) => console.warn(`[Gateway] ${m}`),
    );
  }

  /**
   * 技能管理面：注册表 + 审查队列列表（REST/CLI 共用语义，实现在 SkillLifecycle）。
   *
   * @param agentId - agent id
   * @returns { skills, submissions }；skill-state 不可用时抛错（fail-loud）
   */
  async skillList(agentId: string): Promise<{
    skills: unknown[];
    submissions: unknown[];
  }> {
    const lifecycle = await this.skillLifecycleFor(agentId);
    if (!lifecycle) throw new Error('skill-state unavailable');
    return { skills: lifecycle.list(), submissions: lifecycle.listSubmissions() };
  }

  /**
   * 技能审查预览（设计 §5 内容面：staging 文件清单 + SKILL.md 全文）。
   *
   * @param agentId - agent id
   * @param submissionId - 审查单 id
   * @returns 预览 DTO（不含内部路径）；不存在返回 null
   */
  async skillPreview(agentId: string, submissionId: string): Promise<unknown> {
    const lifecycle = await this.skillLifecycleFor(agentId);
    if (!lifecycle) throw new Error('skill-state unavailable');
    return lifecycle.previewSubmission(submissionId);
  }

  /**
   * 技能审查裁决（人工审查面）。
   *
   * @param input - agentId / skillId / verdict / by / findings
   * @returns 裁决后的登记条目
   */
  async skillReview(input: {
    agentId: string;
    skillId: string;
    verdict: 'approved' | 'rejected';
    by?: string;
    findings?: string;
    /** 审查锚点（强烈建议）：预览过的 submission 代；换代即 conflict（防「审 A 批 B」） */
    expectedSubmissionId?: string;
  }): Promise<unknown> {
    const lifecycle = await this.skillLifecycleFor(input.agentId);
    if (!lifecycle) throw new Error('skill-state unavailable');
    const result = await lifecycle.review({
      skillId: input.skillId,
      verdict: input.verdict,
      // 审查者署名由 router 取认证身份（approverIdentity）；缺省 unauthenticated
      //（不收客户端自报——可仿冒=审计撒谎，B-1 拍板 2026-11-18）
      by: input.by ?? 'unauthenticated',
      findings: input.findings,
      expectedSubmissionId: input.expectedSubmissionId,
    });
    if (!result.ok) throw new Error(result.error);
    return result.record;
  }

  /**
   * 技能启停开关（运维维度；disable = 出事一键下线）。
   *
   * @param input - agentId / skillId / enabled
   * @returns 更新后登记条目
   */
  async skillSetEnabled(input: {
    agentId: string;
    skillId: string;
    enabled: boolean;
  }): Promise<unknown> {
    const lifecycle = await this.skillLifecycleFor(input.agentId);
    if (!lifecycle) throw new Error('skill-state unavailable');
    return lifecycle.setEnabled(input.skillId, input.enabled);
  }

  /** run 侧执行装配（P0b 自 buildAgent 抽出；面接线经 hooks）。懒建：首次构建时全部字段已就绪 */
  private assemblyInstance?: RunAssembly;
  private get assembly(): RunAssembly {
    this.assemblyInstance ??= new RunAssembly({
      config: this.config,
      providers: this.providers,
      getCircuitBreaker: (name) => this.getCircuitBreaker(name),
      store: this.store,
      events: this.gatewayBus,
      getPluginTools: () => this.pluginManager.getTools(),
      getHookPort: () => this.pluginManager.getHookPort(),
      globalTools: this.tools,
      getObserverHub: () => this.observerHub,
      getSkillLifecycle: (agentId) => this.skillLifecycleFor(agentId),
      getFrozenSkillIndexStore: async () => {
        // sessionsDir 收敛到会话存储的唯一真相（可配置；硬编码 home/sessions 会
        // 与自定义 store 分叉 → 冻结文件既不随会话归档/删除，也可能错位复用）
        if (!this.frozenSkillIndexStore) {
          const { createFrozenSkillIndexStore } = await import('./skill-lifecycle-host.js');
          const storeSessionsDir = (this.store as { sessionsDir?: string }).sessionsDir;
          this.frozenSkillIndexStore = createFrozenSkillIndexStore({
            sessionsDir: storeSessionsDir,
          });
        }
        return this.frozenSkillIndexStore;
      },
      getSessionLock: () => this.seamSessionLock,
      getSessionAcl: () => this.sessionAcl,
      getSessionSchedules: () => this.sessionSchedules,
      getCurrentAgentDefinition: (agentId) => this.agents.get(agentId),
      getKnowledgeClient: () => this.getKnowledgeClient(),
      getKnowledgeRuntime: async () => ({ state: this.getKnowledgeState() }),
      requestApproval: (input) => this.requestApproval(input),
      registerSkillCommands: (agentId, skillManager) => this.registerSkillCommands(skillManager),
      registerUserCommands: (agentId, commandsDir) => this.registerUserCommands(agentId, commandsDir),
      registerMemoryRestorer: (agentId, restorer) => {
        this.memoryRestorers.set(agentId, restorer as never);
      },
      onBuilt: async ({ agent, built }) => {
        // 会话面板事件（任务 / 日程）无需在此显式桥接：gateway 进程的 gatewayBus
        // 有通用 WS 广播分支（构造器里 gatewayBus.onAll，凡带 sessionId 的非终态
        // 事件均 broadcastEvent）。run 节点才需要显式桥（run-serve-child 启动时
        // 经 bridgeSessionPanelEvents 注册一次）——勿在此重复注册，否则同一事件
        // 双帧上 WS（store 幂等掩盖，但违背可见性契约）。

        // Client Tool 会话可见性：无 live client 的 tool 不进该 session 的 LLM tool 面
        built.agent.setToolVisibilityFilter(this.clientTools.createVisibilityFilter());

        // 委派编排（arch/delegation.md §7/§14）：惰性构建，attach 后该 agent 可被委派/可发委派。
        // notify 通道：接收端 AgentSignalSource 默认随委派接线补挂（ensureDelegationRuntime），
        // 与 notifier 同源同生命周期；显式 agentSignal:false 时退化为 poll + 状态提示。
        // TODO(P0b 脚手架缝): 本缝（gateway buildAgent 测试缝）无 RunHost 可路由，子 run
        // 仍持裸 runner——生产路径已收口（run-serve-child S1，arch/service-topology.md §9.5）；
        // 本债务随 buildAgent 脚手架删除时一并处置（§9 已注记）。
        (await this.ensureDelegationRuntime())?.attach({
          agentId: agent.id,
          // A2 权限域闸（2026-11-27）：按生效模式声明，供委派闸判沙箱→host
          effectPolicyMode: this.getAgentEffectiveMode(agent.id),
          agent: built.agent,
          runner: built.runner,
          store: this.store,
          traits: agent.traits,
          // §8 委派限本租户：目标归属随注册入委派注册表（缺省 = DEFAULT 存量域）
          ...(agent.tenantId === undefined ? {} : { tenantId: agent.tenantId }),
          delegation: agent.delegation,
          registerTools: built.registerTools,
        });
      },
    });
    return this.assemblyInstance;
  }

  /** 封存服务（归档/回收站；懒构造唯一实例，close 于 stopLifecycle） */
  private archiveSvc?: SessionArchiveService;
  /** ensureStore 捕获的权威 store（投影门面的 inner；封存 port 扩展面从此取） */
  private rawStore?: SessionStore<SessionData>;
  /** 每日保留任务（到期 purge + 自动冷归档） */
  private archiveRetentionTimer?: NodeJS.Timeout;

  constructor(config: GatewayConfig, store?: SessionStore<SessionData>) {
    this.config = config;
    this.commandAudit = new CommandAuditJournal(() => join(getOctopiHome(), 'audit'));
    this.dmScope = config.session?.dmScope ?? 'main';
    this.pluginManager = new PluginManager({
      loadPaths: config.plugins?.loadPaths ?? [],
      ...(config.plugins?.allowList === undefined ? {} : { allowList: config.plugins.allowList }),
      ...(config.plugins?.blockList === undefined ? {} : { blockList: config.plugins.blockList }),
      ...(config.plugins?.entries === undefined ? {} : { entries: config.plugins.entries }),
    });
    this.pluginManager.setToolApprovalSink(async (event, request) => {
      const outcome = await this.requestApproval(toolApprovalToRequestInput(event, request));
      // Express the raw HitlDecision (scopes included) so the engine cache can honor
      // approve_session / approve_always; the Host never caches (SEC-7 single model).
      return approvalOutcomeToHitlAskResult(outcome);
    });
    this.pluginServices = new PluginServiceSupervisor((service, error) => {
      this.reportPluginServiceFailure(service, error);
    }, this.pluginManager.getHookAudit());
    this.sessionAcl = new SessionAclService(config.sessionAcl);
    // run 实例执行腿随 start() 起（RemoteRunBackend fork run 实例子进程；§5.4 分离）：
    // 准入闸门/compact 解析/审批桥/重投等执行面接线全部在 run 侧（run-serve-child），
    // gateway 只保留触发面与控制面（control op + notify 处理）。
    this.issueRegistry = new IssueRegistry();
    this.commandRouter = this.createCommandRouter();
    this.clientStreamTransport = new ClientStreamTransport({
      emitEvent: (event) => {
        const agentId = (event as { agentId?: string }).agentId;
        const ev = {
          type: event.type,
          sessionId: event.sessionId,
          timestamp: event.timestamp,
          ...(agentId ? { agentId } : {}),
          data: event.data,
        } as unknown as AgentEvent;
        this.emitEvent(ev);
        for (const adapter of this.streamingAdapters) {
          adapter.broadcastEvent(event.sessionId, ev, agentId);
        }
      },
    });
    this.fileReleases = new FileReleaseService({
      auditDir: join(getOctopiHome(), 'audit'),
      maxBytes: config.fileSend?.maxBytes,
      maxReleasesPerSession: config.fileSend?.maxReleasesPerSession,
      resolveSnapshotPath: (sessionId, fileId) =>
        join(resolveSessionReleasedDir(join(getOctopiHome(), 'sessions'), sessionId), fileId),
      persistIndex: async (sessionId, entries) => {
        await this.patchSessionMetadata(sessionId, (meta) => {
          meta.fileReleases = entries;
        });
      },
      loadIndex: async (sessionId) => {
        await this.ensureStore();
        const session = await this.store.load(sessionId);
        const raw = session?.metadata?.fileReleases;
        return Array.isArray(raw) ? (raw as FileReleaseIndexEntry[]) : [];
      },
    });
    this.clientTools = new ClientToolHost({
      registry: this.clientToolRegistry,
      streamTransport: this.clientStreamTransport,
      registerGlobalTool: (tool) => {
        this.tools.push(tool);
      },
      unregisterGlobalTool: (name) => {
        this.tools = this.tools.filter((t) => t.definition.name !== name);
      },
      syncAgentTools: (ops) => this.syncClientToolsToAgents(ops),
      providerLiveTtlMs: 90_000,
      persistCall: (call) => this.persistClientToolCall(call),
      releaseFile: async (input) => {
        const { allowedRoots, resolveBases } = await this.resolveOutboundRoots(
          input.agentId,
          input.sessionId,
        );
        const result = await this.fileReleases.release({
          sessionId: input.sessionId,
          agentId: input.agentId,
          runId: input.runId,
          toolName: input.toolName,
          toolCallId: input.toolCallId,
          path: input.path,
          name: input.name,
          purpose: input.purpose,
          clientInstanceId: input.clientInstanceId,
          allowedRoots,
          resolveBases,
        });
        return result.fileRef;
      },
      saveHtmlAsset: async (input) => {
        const svc = await this.getAttachmentService();
        const att = await svc.save(input.sessionId, {
          name: input.name,
          mime: 'text/html',
          data: Buffer.from(input.html, 'utf8'),
        });
        return {
          assetId: att.id,
          mime: att.mime || 'text/html',
          sizeBytes: att.sizeBytes ?? Buffer.byteLength(input.html, 'utf8'),
        };
      },
      emitSessionEvent: (sessionId, event) => {
        const ev = event as unknown as AgentEvent;
        this.emitEvent(ev);
        for (const adapter of this.streamingAdapters) {
          adapter.broadcastEvent(sessionId, ev, event.agentId);
        }
      },
    });
    // Gateway EventBus：RuntimeEvents 进可观测总线，并转发到 Gateway listeners（不变量 #6）
    this.gatewayBus = new DefaultEventBus();
    this.observerHub = new ObserverHub(config.observer);
    this.runtime = new AgentRuntime({
      router: new ExplicitRouter(),
      events: this.gatewayBus,
      defaultCoalesceMs: config.agentRuntime?.coalesceWindowMs,
      coalesceBufferLimit: config.agentRuntime?.coalesceBufferLimit,
      admission: {
        expectedMaxConcurrentRuns: config.agentRuntime?.expectedMaxConcurrentRuns,
      },
    });
    this.gatewayBus.onAll((event) => {
      this.emitEvent(event);
      if (event.type === 'context.layers.assembled' && event.sessionId) {
        this.rememberContextLayers(event.sessionId, event);
      }
      if (event.type === 'context.slots.assembled' && event.sessionId) {
        this.rememberContextSlots(event.sessionId, event);
      }
      // Observer 通道：Runner 在 emit 时直采 Hub（避免与 bus 双计 timeline/lifecycle）
      // Gateway 只保留产品 Context Map；不再二次 ingestEvent
      // Runtime 的统一 run-event 是所有 Trigger（含后台续跑）的唯一 WS 扇出口。
      // 内部 EventBus 不再承担流式/终态的客户端广播，避免两套可见性契约。
      if (event.type === 'runtime.run.event' && event.sessionId) {
        const runEvent = (event.data as { event?: AgentEvent } | undefined)?.event;
        if (runEvent) {
          this.wrappedRunEvents.add(runEvent);
          for (const adapter of this.streamingAdapters) {
            adapter.broadcastEvent(event.sessionId, runEvent, runEvent.agentId ?? event.agentId);
          }
        }
        return;
      }
      // Loop 事件在总线上还有 emitObserved 的原始副本（同一对象）：
      // 已由 RUN_EVENT 广播过，这里跳过；只有观测专属事件（run.timing /
      // session.inbox.appended 等）继续走下面的广播分支。
      if (this.wrappedRunEvents.has(event)) return;
      if (
        event.sessionId &&
        !Gateway.isTerminalWsEvent(event.type)
      ) {
        // WS 不广播层正文全文（content）；点选层时 UI 经 REST 拉取
        const out =
          event.type === 'context.layers.assembled' ||
          event.type === 'context.slots.assembled'
            ? stripLayerContentFromEvent(event)
            : event;
        for (const adapter of this.streamingAdapters) {
          adapter.broadcastEvent(event.sessionId, out as never, event.agentId);
        }
      }
    });
    if (store) {
      this.store = store;
    } else {
      // 延迟初始化：启动时解析默认持久化 store
      // store 解析与投影装配统一在 ensureStore（与来源解耦，MAJ-1）
    }

    // Issue → WS 广播
    this.issueRegistry.subscribe((ev) => this.broadcastIssue(ev));
    // doctor 兜底：崩溃残留 undo 目录
    void this.scanOrphanUndo().catch(() => undefined);

    // 注册配置中定义的 agents
    for (const agent of config.agents) {
      this.agents.set(agent.id, agent);
    }

    this.modelLevels = config.levels;
  }

  /**
   * 设置 models.level 映射（daemon 启动注入 / L0 热更新）；同步 GatewayConfig 影子
   *
   * @param levels - level 映射；undefined 仅清展示源（启动路径兼容）
   */
  /** 当前运行时 provider 名单（applyFromDisk 对比删除用；只读快照） */
  getProviderNames(): string[] {
    return [...this.providers.keys()];
  }

  setModelLevels(levels: Record<string, { primary: string; fallback?: string[] }> | undefined): void {
    this.modelLevels = levels;
    this.config.levels = levels;
  }

  /** 激活宿主（Escalate/AgentSignal 等 Source 挂载用） */
  getAgentRuntime(): AgentRuntime {
    return this.runtime;
  }

  /**
   * 按配置挂载 Runtime Sources（Escalate / AgentSignal）。
   * 应在 start() 之前调用；与 gatewayBus 同源。
   */
  async configureAgentRuntime(cfg: {
    escalate?: { defaultAgentId?: string; eventType?: string | string[] };
    /**
     * 挂载 AgentSignalSource（agent_signal 通知）三态：
     * true=挂载；false=显式关闭（委派 notify 推送随之关闭）；
     * 缺省=本方法不挂载，委派接线时按需补挂（ensureDelegationRuntime）。
     */
    agentSignal?: boolean;
  }): Promise<void> {
    if (cfg.escalate) {
      const { EscalateBridge } = await import(
        '@octopi-agent/engine/harness/activation/sources/escalate-bridge.js'
      );
      this.runtime.addSource(
        new EscalateBridge({
          events: this.gatewayBus,
          defaultAgentId: cfg.escalate.defaultAgentId,
          eventType: cfg.escalate.eventType,
        }),
      );
      console.log(
        `[Gateway] AgentRuntime EscalateBridge (defaultAgentId=${cfg.escalate.defaultAgentId ?? 'n/a'})`,
      );
    }
    // agentSignal 三态：true=挂载；false=显式关闭（委派 notify 推送随之关闭）；
    // 缺省=此处不挂载，委派接线时按需补挂（ensureDelegationRuntime）。
    // 注意：notifier 只在 ensureDelegationRuntime 首建 runtime 时按当时的
    // agentSignalPushDisabled 决定，运行期重配推送开关不生效（当前无此路径）。
    this.agentSignalPushDisabled = cfg.agentSignal === false;
    const wantsAgentSignal =
      cfg.agentSignal === true ||
      (cfg.agentSignal !== false && !!cfg.escalate?.defaultAgentId);
    if (wantsAgentSignal) {
      await this.ensureAgentSignalSource();
    }
  }

  /**
   * 幂等挂载 AgentSignalSource——委派 notify 推送的接收端。
   *
   * notify 链路：notifier -> emitAgentSignal(gatewayBus) -> AgentSignalSource
   * -> Trigger -> 父 Run。接收端缺失时通知会发进无人监听的总线，因此
   * 「装不装 notifier」必须与「挂没挂本 Source」保持一致（见 ensureDelegationRuntime）。
   */
  private async ensureAgentSignalSource(): Promise<void> {
    if (this.agentSignalMounted) return;
    // in-flight 合流：并发调用共用一次 import + 挂载；成功后才置 mounted
    //（先置位会让 import/addSource 失败变成永久「假挂载」），失败清缓存留重试口
    if (!this.agentSignalSourcePromise) {
      this.agentSignalSourcePromise = (async () => {
        const { AgentSignalSource } = await import(
          '@octopi-agent/engine/harness/activation/sources/agent-signal.js'
        );
        this.runtime.addSource(new AgentSignalSource({ events: this.gatewayBus }));
        this.agentSignalMounted = true;
        console.log('[Gateway] AgentRuntime AgentSignalSource mounted');
      })().catch((err) => {
        this.agentSignalSourcePromise = undefined;
        throw err;
      });
    }
    await this.agentSignalSourcePromise;
  }

  

// ================================================================
  // 生命周期
  // ================================================================


  /**
   * 确保 store 已就绪（解析默认 store 的异步初始化）
   */
  private async ensureStore(): Promise<void> {
    if (this._storeReady) return;
    const raw = this.store ?? (await createDefaultStore(this.config.agents));
    this.rawStore = raw;
    // 投影单写者=gateway 门面（MAJ-1 修复）：装配与 store 来源解耦——注入 store
    //（生产组合根 daemon.ts）与默认工厂同走投影门面，写口写后补投影。
    this.sessionIndex = await createProjectionIndex();
    this.store = projectStore(raw, {
      project: (sessionId) => this.upsertProjection(sessionId),
      remove: (sessionId) => this.removeProjection(sessionId),
    });
    this._storeReady = true;
  }

  async start(): Promise<void> {
    await this.ensureStore();

    if (this.started || this.starting) return;
    if (this.stopping) throw new Error('Gateway is stopping');
    this.starting = true;
    try {
      await this.startLifecycle();
    } catch (error) {
      await this.rollbackFailedStart();
      throw error;
    } finally {
      this.starting = false;
    }
  }

  private async rollbackFailedStart(): Promise<void> {
    this.started = false;
    if (this.pendingInbound.length > 0) {
      // 启动未完成即失败：显式命名被丢弃的消息，不静默吞
      console.error(
        `[Gateway] Dropping ${this.pendingInbound.length} inbound message(s) queued during failed startup`,
      );
      this.pendingInbound = [];
    }
    for (const adapter of [...this.activeChannels].reverse()) {
      this.activeChannels.delete(adapter);
      try {
        await adapter.stop();
      } catch {
        // A failed adapter may not own an active listener; retain the original startup error.
      }
    }
    await this.pluginServices.stop(this.pluginManager.getServices());
    this.clientTools.stopVisibilityRefresh();
    this.sessionSchedules?.dispose();
    this.sessionSchedules = undefined;
    this.jobService?.dispose();
    this.jobService = undefined;
    // 封存服务：停每日保留任务并关注册表句柄（下次 start 懒重建）
    if (this.archiveRetentionTimer) {
      clearTimeout(this.archiveRetentionTimer);
      this.archiveRetentionTimer = undefined;
    }
    this.archiveSvc?.close();
    this.archiveSvc = undefined;
    this._usageStore?.close();
    this._usageStore = undefined;
    this.registry?.close();
    this.registry = undefined;
    try {
      await this.runtime.stop();
    } catch {
      // Runtime.stop is idempotent; do not hide the startup failure behind cleanup errors.
    }
    try {
      this.knowledgeProgressForward?.();
      this.knowledgeProgressForward = undefined;
      const knowledge = await this.knowledgeRuntimePromise?.catch(() => undefined);
      await knowledge?.stop();
    } catch {
      // Preserve the original startup error; optional Knowledge failures are already observable.
    }
    this.knowledgeRuntimePromise = undefined;
    this.knowledgeRuntimeRef = undefined;
    this.knowledgeBootState = 'idle';
  }

  private async startLifecycle(): Promise<void> {
    // 模型超时口径自检（2026-10-27 事故）：配置写 900s 却因 undici 默认 300s 从未生效。
    // 只告警不改行为——把隐含的优先级关系摊到启动日志里。
    {
      const { checkTimeoutCoherence, logTimeoutCoherence } = await import(
        '@octopi-agent/engine/integration/providers/timeout-coherence.js'
      );
      const providerTimeouts: Record<string, number | undefined> = {};
      for (const [name, p] of Object.entries(this.config.modelProviders ?? {})) {
        providerTimeouts[name] = p.timeoutSeconds;
      }
      const chainLengths = Array.from(this.agents.values()).map(
        (a) => 1 + (a.model?.fallbackModels?.length ?? 0),
      );
      logTimeoutCoherence(
        checkTimeoutCoherence({
          idleTimeoutMs: this.config.modelCallIdleTimeoutMs,
          absoluteTimeoutMs: this.config.modelCallAbsoluteTimeoutMs,
          providerTimeouts,
          fallbackAttemptTtftMs: this.config.modelCallFallbackAttemptTtftMs,
          maxFallbackChainLength: chainLengths.length > 0 ? Math.max(...chainLengths) : undefined,
        }),
      );
    }

    // 插件发现（docs/plugin-system.md）：扫描 plugins.loadPaths，注册 hooks / 命令 / provider 工厂。
    // 幂等：PluginLoader.discover 不做去重，stop→start 重复 discover 会双注册 hooks/命令
    await this.discoverPlugins();

    // 会话日程：Service open() 惰性建库；wakeup 接 AgentRuntime（arch/session-schedules.md）
    {
      // start 重试时先拆掉旧实例，避免双 writer / 双 timer
      this.clientTools.stopVisibilityRefresh();
      this.sessionSchedules?.dispose();
      this.sessionSchedules = undefined;
      const { SessionScheduleService } = await import(
        '@octopi-agent/engine/harness/session/schedules/service.js'
      );
      const { getOctopiHome } = await import('@octopi-agent/engine/paths.js');
      const { join } = await import('node:path');
      this.sessionSchedules = new SessionScheduleService({
        dbPath: join(getOctopiHome(), 'schedules.db'),
        events: this.gatewayBus,
        ...(this.config.schedules?.maxOpenPerSession !== undefined
          ? { maxOpenPerSession: this.config.schedules.maxOpenPerSession }
          : {}),
        ...(this.config.schedules?.maxWakesPerHour !== undefined
          ? { maxWakesPerHour: this.config.schedules.maxWakesPerHour }
          : {}),
        ...(this.config.schedules?.tickIntervalMs !== undefined
          ? { tickIntervalMs: this.config.schedules.tickIntervalMs }
          : {}),
      });
      await this.sessionSchedules.open();
      this.sessionSchedules.setWakeup((trigger) => {
        void this.runtime.dispatch(trigger).catch((err) => {
          console.error(
            '[Gateway] session schedule wake dispatch failed:',
            err instanceof Error ? err.message : err,
          );
        });
      });
      this.sessionSchedules.setNotify(async ({ schedule, content }) => {
        // notify：只落会话消息，不 dispatch Run。
        //
        // 必须与 Runner.handle 共 sessionLease：Runner 整个 Run 期间持锁，且
        // `syncMessages` 以自身内存序列为权威（检测到旁路写入即整文件重写）。
        // 无锁写入的通知会被下一次增量同步判为「漂移」而整包抹掉——UI 已广播
        // 但历史里没有这条消息，且无任何错误可观测（2026-11-04 定位）。
        //
        // 语义：通知不打断当前 Run，延迟到 Run 结束才落库（大哥 2026-11-04 确认）。
        // setNotify 调用方是 `void Promise.resolve(...)`，不会堵 tick；多个待写
        // 通知按 FIFO 排队，各自独立完成。
        // 通知写路径归 run 节点（写者单点 §3）：与 Runner.handle 共 sessionLock 的
        // 语义由 RunHost.sessionAppendMessage 承接（无锁写会被增量同步判漂移整包抹除）。
        await this.getRunBackend()
          .control({
            type: 'sessionAppendMessage',
            sessionId: schedule.sessionId,
            message: {
              role: 'user',
              content,
              timestamp: Date.now(),
              agentId: schedule.agentId,
              metadata: {
                source: 'runtime',
                origin: 'session_schedule',
                scheduleId: schedule.id,
                delivery: 'notify',
                triggerType: 'schedule',
              },
            },
          })
          .catch((err: unknown) => {
            console.error('[Gateway] schedule notify append failed:', err);
          });
      });
      console.log('[Gateway] SessionScheduleService ready (schedules.db)');
    }

    // 配置驱动定时任务（arch/jobs.md）：jobs/ 明 + jobs.db 影；点火接 AgentRuntime。
    // 宿主职责：wakeup（dispatch 等收尾）+ ensureSession（ephemeral 新建 / fixed ）。
    {
      // start 重试先拆旧实例，避免双 writer / 双 timer
      this.jobService?.dispose();
      this.jobService = undefined;
      const { JobService } = await import(
        '@octopi-agent/engine/harness/activation/jobs/service.js'
      );
      const { getOctopiHome } = await import('@octopi-agent/engine/paths.js');
      const { join } = await import('node:path');
      const { EndpointRegistry } = await import(
        '@octopi-agent/engine/harness/activation/notifications/registry.js'
      );
      this.endpointRegistry = new EndpointRegistry(join(getOctopiHome(), 'notifications'));
      const { EndpointService } = await import(
        '@octopi-agent/engine/harness/activation/notifications/service.js'
      );
      const { appendNotificationAudit, notificationAuditPath } = await import(
        './notification-audit.js'
      );
      const notificationAuditPathResolved = notificationAuditPath(getOctopiHome());
      // 出站消息记录（arch/outbound-messaging.md §1）：messageRef 锚点 + 发送历史。
      // 与端点注册表同址（notifications/），配对码消息绝不进本记录（红线见 outbound-log.ts）。
      const { OutboundLog } = await import(
        '@octopi-agent/engine/harness/activation/notifications/outbound-log.js'
      );
      this.outboundLog = new OutboundLog(join(getOctopiHome(), 'notifications', 'outbound.jsonl'));
      // 回复落账 + 挂起问题（arch/outbound-messaging.md §3/§5，批 B-2）：
      // unlinked 可见收件箱（replies.jsonl）与 await 挂起面（单飞约束）。
      const { ReplyLog, newReplyRef } = await import(
        '@octopi-agent/engine/harness/activation/notifications/reply-log.js'
      );
      const { PendingQuestionStore } = await import(
        '@octopi-agent/engine/harness/activation/notifications/pending-questions.js'
      );
      this.replyLog = new ReplyLog(join(getOctopiHome(), 'notifications', 'replies.jsonl'));
      this.replyPendingQuestions = new PendingQuestionStore();
      this.newReplyRef = newReplyRef;
      // 渠道实例分类器（端点指向护栏）：单源工厂 createChannelKindResolver（store 读取
      // + isBuiltinChannel 判据）——builtin 控制台渠道（http 接入面）不是外发渠道，
      // 不挂通知端点；声明不可读 fail-closed 转域错误。
      const { createChannelKindResolver } = await import(
        '@octopi-agent/engine/harness/activation/channels/store.js'
      );
      const resolveChannelKind = createChannelKindResolver(join(getOctopiHome(), 'channels'));
      // 配对码发信 = 端点的 channel 实例 + 目标（arch/notification-endpoints.md §3.1：
      // 明文码只随这条消息送达目标）。同时承载发送限速记账。
      // 结构化审计 sink：JSONL 落 audit/notifications.jsonl（0600）；sink 失败由
      // EndpointService.emitAudit 告警降级，不阻断主操作。
      this.endpointService = new EndpointService(
        this.endpointRegistry,
        async (endpoint, code) => {
          const adapter = this.channels.get(endpoint.channel);
          if (!adapter) {
            throw new Error(`channel_not_found: ${endpoint.channel}`);
          }
          await adapter.send({
            channel: endpoint.channel,
            conversationId: endpoint.target,
            content: `端点「${endpoint.name}」配对码：${code}（10 分钟内有效）`,
            metadata: { subject: '[octopi] 通知端点配对' },
          });
        },
        {
          audit: (event) => appendNotificationAudit(notificationAuditPathResolved, event),
          resolveChannelKind,
        },
      );
      const { agentWorkspaceDir } = await import('@octopi-agent/engine/paths.js');
      this.jobService = new JobService({
        jobsDir: join(getOctopiHome(), 'jobs'),
        dbPath: join(getOctopiHome(), 'jobs.db'),
        events: this.gatewayBus,
        // 脚本门（arch/jobs.md 附录 A）：cwd 限定在任务所属 agent 的 workspace
        resolveWorkspace: (job) => agentWorkspaceDir(getOctopiHome(), job.tenantId, job.agentId),
        // 纯脚本 run / 门阶段未命中 / 脚本失败：走同一收尾管道（通知中心 + IM 通知）
        onScriptSettled: (job, run, outcome) => {
          void this.handleJobRunSettled(
            job,
            { metadata: { jobRunId: run.id } },
            outcome,
            run.resultSummary,
          );
        },
      });
      this.jobService.setWakeup(async (trigger, job) => {
        let mapped: { status: 'ran' | 'accepted' | 'skipped' | 'failed'; error?: string; reason?: string };
        try {
          const result = await this.runtime.dispatch(trigger);
          if (result.status === 'ran' || result.status === 'accepted') {
            mapped = { status: result.status };
          } else if (result.status === 'skipped') {
            mapped = { status: 'skipped', reason: result.reason };
          } else if ('error' in result) {
            mapped = { status: 'failed', error: result.error };
          } else {
            // fan-out 失败聚合（单 agent 触发不走此分支；保全联合类型）
            mapped = { status: 'failed', error: 'dispatch failed (fanout)' };
          }
        } catch (err) {
          mapped = { status: 'failed', error: err instanceof Error ? err.message : String(err) };
        }
        // 收尾管道（arch/jobs.md §3.2/§4）：结果摘要 → IM 通知 → 归档/压缩，见 handleJobRunSettled。
        void this.handleJobRunSettled(job, trigger, mapped);
        return mapped;
      });
      this.jobService.setEnsureSession(async ({ job, runId }) => {
        if (job.session.mode === 'fixed' && job.session.fixedSessionId) {
          const existing = await this.findSession(job.session.fixedSessionId);
          if (existing) {
            // 归属闸（arch/jobs.md §3.2）：fixedSessionId 是声明面可写字段，
            // 不校验就会把无人值守 Run 注进别的 agent 的会话（跨租户污染/外泄面）。
            if (existing.meta.agentId !== job.agentId) {
              throw new Error(
                `session_binding_forbidden: session ${job.session.fixedSessionId} belongs to another agent`,
              );
            }
            return { sessionId: job.session.fixedSessionId, created: false };
          }
          await this.createSession({
            agentId: job.agentId,
            sessionId: job.session.fixedSessionId,
            jobOrigin: { jobId: job.id, runId },
          });
          return { sessionId: job.session.fixedSessionId, created: true };
        }
        const meta = await this.createSession({
          agentId: job.agentId,
          jobOrigin: { jobId: job.id, runId },
        });
        return { sessionId: meta.id, created: true };
      });
      await this.jobService.open();
      console.log('[Gateway] JobService ready (jobs/ + jobs.db)');
    }

    // 租户与定义面（arch/multi-tenancy.md，Q12）：registry.db 进程内起步，
    // API 按服务化契约设计（分布式时迁 C 机服务、调用面不变）
    {
      // start 重试同样先拆旧实例，避免双 writer
      this._usageStore?.close();
      this.registry?.close();
      const { RegistryService } = await import(
        '@octopi-agent/engine/harness/governance/registry/service.js'
      );
      const { getOctopiHome } = await import('@octopi-agent/engine/paths.js');
      const { join } = await import('node:path');
      // M3 管理操作审计（缺口「谁改了谁的」）：registry 管理动作落专用 hash 链账本
      // `audit/ops.registry.jsonl`（管理动作非 agent run 事件，不进 ops.<agentId>.jsonl；
      // 同一 OpsAuditJournal 机制，gateway 进程 = 单写者）。单写者是**进程级约定**而非
      // 强制（评审 m3）：同 OCTOPI_HOME 起第二个 gateway 会撞 seq——受 CLI pid 文件
      // advisory 防护，多进程共写不在本账本保证内。sink 抛错由 service 降级申报，
      // 不回滚管理动作。actorUserId 无主操作如实记 null（见 RegistryAuditRecord）。
      const { OpsAuditJournal } = await import(
        '@octopi-agent/engine/harness/extension/execution-environment/ops-audit.js'
      );
      const registryJournal = new OpsAuditJournal({
        path: join(getOctopiHome(), 'audit', 'ops.registry.jsonl'),
      });
      // 装载即全链校验 + 断链告警（ops §9「hash 链校验」接线，T0 档）
      registryJournal.verifyAndAlert();
      this.registry = await RegistryService.create({
        dbPath: join(getOctopiHome(), 'registry.db'),
        auditSink: (record) => {
          registryJournal.append('ops.registry.admin_action', { ...record });
        },
        // model 引用软校验的 resolver 由宿主装配面后设（attachRegistryModelRefResolver，
        // daemon 注入 createModelRefResolver 共享工厂——raw 配置在 daemon 手里）；
        // 不经装配 = 不校验（登记边界，同 onboarding 播种面）。
      });
      // daemon 在 start() 前 attach 的 resolver / 供给清单于此刻挂载（此前 registry 未建，
      // 直接挂会是空操作——E1 软校验与 offering 供给校验的生产链路靠这一步真正接通）。
      if (this.pendingModelRefResolver) {
        this.registry.attachModelRefResolver(this.pendingModelRefResolver);
      } else {
        // 装配漏了 vs 故意不装配在运行期不可区分 → 启动期点名（与 channelTenants 漂移告警同规）
        console.warn(
          '[Gateway] model ref resolver not attached — agent definition model refs are not soft-checked (call attachRegistryModelRefResolver)',
        );
      }
      if (this.pendingModelSupplierCatalog) {
        this.registry.attachModelSupplierCatalog(this.pendingModelSupplierCatalog);
      } else {
        console.warn(
          '[Gateway] model supplier catalog not attached — offering providerRef/modelId are not L1-checked (call attachRegistryModelSupplierCatalog)',
        );
      }
      // E2 run 准入执法：checker 随 registry 构造（先于 assembly 懒建；toolPolicy 同构）
      const { createRunAdmissionChecker } = await import(
        '@octopi-agent/engine/harness/governance/registry/run-admission.js'
      );
      // E3 用量台账（usage.db，gateway 单写者）：计量落点 + quotaState used + 看板。
      // 单写者纪律与 ops.registry.jsonl 同进程；quota 已用注入 checker（registry 不背用量存储）。
      const { UsageStore } = await import(
        '@octopi-agent/engine/harness/governance/accounting/usage-store.js'
      );
      const { quotaPeriodKey } = await import(
        '@octopi-agent/engine/harness/governance/registry/quota.js'
      );
      this._usageStore = await UsageStore.create({
        dbPath: join(getOctopiHome(), 'usage.db'),
      });
      this._quotaPeriodKey = quotaPeriodKey;
      this._runAdmission = createRunAdmissionChecker(this.registry, {
        quotaUsed: (subject) =>
          this._usageStore!.usageForPeriod(subject.tenantId, subject.userId, quotaPeriodKey()),
      });
      console.log('[Gateway] RegistryService ready (registry.db)');
      // 渠道锚校验（评审 MIN-9）：拼错的 tenantId 不静默降级 DEFAULT——启动期点名
      for (const [label, anchor] of this.channelTenants) {
        if (anchor !== DEFAULT_TENANT_ID && !this.registry.hasTenant(anchor)) {
          console.warn(
            `[Gateway] Channel "${label}" is anchored to unknown tenant "${anchor}" — bindings will never match; check channels[].tenantId`,
          );
        }
      }
      // T2 桥接线：registry 托管 agent 装载为可跑定义（物化 + 注册）；单个失败不阻启动
      if (this.registryAgentBridge) {
        await this.syncRegistryAgents();
      }
    }

    console.log('[Gateway] Starting...');
    console.log(`[Gateway] Agents: ${Array.from(this.agents.keys()).join(', ') || '(none)'}`);
    console.log(`[Gateway] Channels: ${Array.from(this.channels.keys()).join(', ') || '(none)'}`);

    // SEC-4: surface unsafe effect mode when Web is on (visibility, not a hard stop)
    const effStatus = this.getEffectPolicyStatus();
    if (effStatus.configuredMode) {
      console.log(`[Gateway] effectPolicy.mode: ${effStatus.configuredMode}`);
    } else {
      console.log(
        `[Gateway] effectPolicy.mode: (unset) → engine default ${effStatus.engineDefaultMode}`,
      );
    }
    for (const w of effStatus.warnings) {
      console.warn(`[Gateway] WARNING ${w}`);
    }

    const knowledgeBoot = this.bootKnowledgeRuntime();

    // ── run 实例进程（P0b：执行面唯一 remote 实现；§5.4 触发面/执行面分离）──
    // boot 纯数据交接（config + agentDefinitions + knowledge 端点）；执行腿随注册进触发面。
    // 启动收敛（replicasPerVersion 声明式副本数）：自举 N 个同构建副本（run-0 为首副本，
    // 与版本化 spawn 同一条路）；多副本时新会话按最闲分配（pickLeastLoaded）真正负载均衡。
    // 运行期副本跌落不自动补拉（reconcile 循环归 P2-4 跨机配额，与 placement 一体）。
    const replicas = Math.max(1, this.config.fleet?.replicasPerVersion ?? 1);
    try {
      for (let i = 0; i < replicas; i++) {
        const instanceId = `run-${i}`;
        const backend = await this.spawnRunInstance(instanceId, 'self');
        // P0c-2：实例入 fleet（事实登记 + 路由面）。
        // 换代语义：start() 重试/重启时同槽位先注销旧登记（旧实例进程已随上次 stop 收摊）。
        this.fleet.unregister(instanceId);
        this.fleetRegistry.remove(instanceId);
        const record: InstanceRecord = {
          instanceId,
          // 'self' 哨兵 = 与 gateway 同构建的自举实例
          version: 'self',
          buildRef: 'self',
          port: backend.info.port,
          pid: backend.info.pid,
          state: 'ready',
          startedAt: Date.now(),
          load: { inFlightRuns: 0, queued: 0 },
        };
        this.fleetRegistry.add(record);
        this.fleet.register({ record, backend });
        if (i === 0) this.runBackend = backend;
        console.log(
          `[Gateway] run instance "${instanceId}" ready: pid=${backend.info.pid} port=${backend.info.port}`,
        );
      }
    } catch (err) {
      // 自举中途失败：收摊已起副本再上抛（不留孤儿进程/幽灵登记——fail-loud 但干净）
      for (const entry of this.fleet.list()) {
        this.fleet.unregister(entry.record.instanceId);
        this.fleetRegistry.remove(entry.record.instanceId);
        await entry.backend.stop().catch(() => undefined);
      }
      throw err;
    }
    console.log(
      `[Gateway] run instances: ${replicas} replica(s) up (fleet.replicasPerVersion=${replicas})`,
    );

    // MAJ-4：ops 运维面（spawn/probe/scale/promote/rollback/drain）；自举实例同一 registry/fleet，
    // roll-forward 闭环成立（spawn 新版本 → promote → drain 自举）。
    // MIN-4：RouteConfig config 播种（Q3=A：运行态 + 播种，重启回落默认）。
    this.fleetRoute.replicasPerVersion = this.config.fleet?.replicasPerVersion ?? 1;
    this.fleet.setLeaseTtlMs(this.config.fleet?.leaseTtlMs ?? 43_200_000);
    this.fleetOps = new FleetOps({
      fleet: this.fleet,
      registry: this.fleetRegistry,
      route: this.fleetRoute,
      spawnInstance: (_version, buildRef, instanceId) => this.spawnRunInstance(instanceId, buildRef),
      probeOptions: () => ({ securityIntegrityConfigured: this.config.securityIntegrity !== undefined }),
    });

    // 旧月度冷备一次性迁移（§8）先走：转完的 bundle 才进注册表/检索面；
    // 迁移与 retention 各自幂等、都进服务串行队列，无顺序死锁
    void this.migrateLegacyMonthlyArchives()
      .then((r) => {
        for (const w of r.warnings) console.warn(`[Gateway] ${w}`);
        if (r.converted.length > 0 || r.filesRemoved.length > 0) {
          console.log(
            `[Gateway] legacy archive migration: converted=${r.converted.length} skipped=${r.skipped.length} filesRemoved=${r.filesRemoved.length}`,
          );
        }
      })
      .catch((err: unknown) =>
        console.warn(
          `[Gateway] legacy archive migration failed: ${err instanceof Error ? err.message : String(err)}`,
        ),
      )
      // 封存保留任务：启动对账（补崩溃矩阵遗留）+ 到期清除/自动冷归档（每日幂等）
      .finally(() => this.startArchiveRetention());

    // P0c A′ 脉搏单源：run 实例的周期任务由 gateway 调度器单发驱动（实例零 self-arm 定时器，
    // arch/service-topology-p0c.md §3）。key 为实例自述的 opaque 键；归属决策在调度器、
    // 归属表在 fleet（§5.2 pulse lease，单一事实源）。
    this.pulseScheduler = new PulseScheduler({
      fleet: {
        pulseInventory: () => this.fleet.pulseInventory(),
        pulse: async (key) => {
          const r = await this.fleet.control({ type: 'pulse', key });
          if (!r.ok) throw new Error(r.error.message);
        },
        setPulseOwner: (key, instanceId) => this.fleet.setPulseOwner(key, instanceId),
        resolvePulseOwner: (key) => this.fleet.resolvePulseOwner(key),
        clearPulseOwner: (key) => this.fleet.clearPulseOwner(key),
      },
      // 相位持久（OP-9R 根治）：点火时刻跨重启接续，长 interval 不再因重启清零饿死
      phaseStore: new JsonPulsePhaseStore(join(getOctopiHome(), 'pulse-phase.json')),
    });
    await this.pulseScheduler.start();
    for (const agent of this.agents.values()) {
      this.registerRuntimeAgent(agent);
    }

    // Plugin 已注册命令合入 + user/skill 命令装载（必须在收消息前）
    try {
      this.registerPluginCommands();
    } catch (err) {
      console.warn(`[Gateway] plugin command register failed: ${err instanceof Error ? err.message : String(err)}`);
    }
    await this.ensureCommandSources();

    await this.runtime.start();
    // Ready 前必须拿到 Knowledge 终态，保证启动日志与 /health 一致
    await knowledgeBoot;
    // M2：run 侧准入态同步（syncKnowledgeState 生产点）。镜像契约三段缺一漏事件：
    // ① getKnowledgeRuntime() 内 rt.onStateChange 先于 rt.start 订阅（迁移全捕）；
    // ② RemoteRunBackend.start 的 boot 快照（attach 时点态）；
    // ③ 此处 knowledgeBoot 后补推（封 ②快照读取→runBackend 赋值间的窗口）。
    // 教训（2026-11-10 错层事故）：本对象是 AgentRuntime（执行面）——知识态镜像的
    // 迁移源头是 GatewayKnowledgeRuntime，不得挂错层。
    this.pushKnowledgeStateToRun();
    // M2-5：可见性周期刷（run 侧镜像的新鲜度生产者；unref timer，stop() 兜底清）
    this.clientTools.startVisibilityRefresh();
    // knowledge.required 与知识终态核对：未达 ready 显式告警（fail-closed——此后拒一切新 run）
    if (this.config.knowledge?.required === true && this.getKnowledgeState() !== 'ready') {
      console.warn(
        `[Gateway] knowledge.required=true but Knowledge state=${this.getKnowledgeState()} — ` +
          'all new runs will be refused until it recovers (restart the gateway to retry boot)',
      );
    }
    await this.pluginServices.start(this.pluginManager.getServices());
    const startedChannels: ChannelAdapter[] = [];
    const failedChannels: Array<{ name: string; error: unknown }> = [];
    for (const [name, adapter] of this.channels) {
      console.log(`[Gateway] Starting channel: ${name}`);
      try {
        if (typeof adapter.setInteractionHandler === 'function') {
          adapter.setInteractionHandler((evt) => this.handleChannelInteraction(evt));
        }
        await adapter.start(async (msg) => {
          await this.handleInboundMessage(msg);
        });
        startedChannels.push(adapter);
        this.activeChannels.add(adapter);
      } catch (error) {
        const reason = error instanceof Error ? error.message : String(error);
        console.error(`[Gateway] Channel "${name}" failed to start: ${reason}`);
        failedChannels.push({ name, error });
        // A dead channel must stay visible after startup (review #5/#12): the
        // issue is broadcast to WS and stays queryable, unlike a console line.
        this.issueRegistry.report({
          id: `other:channel.start.failed:${name}`,
          domain: 'other',
          code: 'channel.start.failed',
          severity: 'error',
          title: `Channel ${name} failed to start`,
          detail: reason,
        });
        // Drop the adapter from the routing tables so replayed startup-window
        // messages and event broadcasts cannot reach a dead adapter (review #13).
        this.channels.delete(name);
        this.streamingAdapters = this.streamingAdapters.filter((a) => a !== adapter);
        try {
          // Note the contract: stop() may be called after a failed start().
          await adapter.stop();
        } catch (stopError) {
          this.issueRegistry.report({
            id: `other:channel.stop.failed:${name}`,
            domain: 'other',
            code: 'channel.stop.failed',
            severity: 'error',
            title: `Channel ${name} failed to stop during rollback`,
            detail: stopError instanceof Error ? stopError.message : String(stopError),
          });
        }
      }
    }
    // Fatal when everything failed (original semantics) or when the built-in
    // http channel failed — a gateway "Ready" with no HTTP/WS listener is a
    // lie (review #5). Fail with the real reasons attached (review #4).
    const httpFailed = failedChannels.some((f) => f.name === 'http');
    if (httpFailed || (startedChannels.length === 0 && failedChannels.length > 0)) {
      await this.pluginServices.stop(this.pluginManager.getServices());
      const names = failedChannels
        .map((f) => `${f.name} (${f.error instanceof Error ? f.error.message : String(f.error)})`)
        .join('; ');
      for (const adapter of startedChannels) {
        try {
          await adapter.stop();
        } catch {
          // Best-effort teardown on the fatal path; the startup failure is what we surface.
        }
      }
      this.activeChannels.clear();
      if (this.pendingInbound.length > 0) {
        console.error(`[Gateway] Dropping ${this.pendingInbound.length} inbound message(s) queued during failed startup`);
        this.pendingInbound = [];
      }
      throw new AggregateError(
        failedChannels.map((f) => f.error),
        `Channel startup failed (${failedChannels.length} of ${failedChannels.length + startedChannels.length}): ${names}`,
      );
    }
    await this.pluginManager.getHookPort().observe('gateway_start', {
      sessionId: 'system', agentId: 'host', phase: 'started',
    });
    this.started = true;
    // 回放启动窗口期排队的入站消息（保序；单条失败不阻断其余）
    const pending = this.pendingInbound;
    this.pendingInbound = [];
    for (const queued of pending) {
      try {
        await this.handleInboundMessage(queued);
      } catch (error) {
        console.error(
          `[Gateway] Queued inbound message ${queued.channel}:${queued.senderId} failed after startup:`,
          error,
        );
      }
    }
    console.log(`[Gateway] Ready. ${this.agents.size} agent(s), ${startedChannels.length} channel(s)`);
  }

  /** 拉起 Knowledge Service（manageLocal / 远程）；失败只降级，不拖死 Gateway */
  private async bootKnowledgeRuntime(): Promise<void> {
    try {
      const krt = await this.getKnowledgeRuntime();
      console.log(`[Gateway] knowledge runtime: ${krt.state}`);
    } catch (kErr) {
      this.knowledgeBootState = 'failed';
      console.warn(
        `[Gateway] knowledge runtime start failed: ${kErr instanceof Error ? kErr.message : String(kErr)}`,
      );
    }
  }

  /**
   * 租户与定义面服务（arch/multi-tenancy.md）。未启动时 undefined。
   */
  getRegistry(): import('@octopi-agent/engine/harness/governance/registry/service.js').RegistryService | undefined {
    return this.registry;
  }

  /**
   * 注入 model 引用软校验解析器（E1 评审 MAJOR-2/3；daemon 在 start() 前调用，set-once）：
   * 共享工厂 `createModelRefResolver`（走 resolveModelConfig 单源，raw 配置现取）。
   * registry 未就位（start() 前）时暂存，start() 里 registry 创建后再挂（此前直接
   * `this.registry?.attach…` 是空操作——软校验实际没接上）。
   *
   * @param resolver - definition model 引用解析回调
   */
  attachRegistryModelRefResolver(
    resolver: import('@octopi-agent/engine/harness/governance/registry/service.js').ModelRefResolver,
  ): void {
    // set-once：重复装配 fail-loud（与 RegistryService.attachModelRefResolver 同义）；
    // 先校验再写 pending，避免抛错后 live registry 与 pending 漂移（评审 F4）
    if (this.pendingModelRefResolver !== undefined) {
      throw new Error('registry_model_ref_resolver_already_attached: resolver is already set');
    }
    this.pendingModelRefResolver = resolver;
    if (this.registry) {
      this.registry.attachModelRefResolver(resolver);
    }
  }

  /**
   * 注入 L1 供给清单（E1 offering 写入校验；daemon 在 start() 前调用，set-once）：
   * 共享工厂 `createModelSupplierCatalog`（flattenModels 单源）。同 resolver 一样
   * 支持 start() 前暂存、registry 就位后挂载；重复装配 fail-loud。
   *
   * @param catalog - 返回 models.providers 全部 (provider, model) 对的回调
   * @throws registry_model_supplier_catalog_already_attached 重复装配
   */
  attachRegistryModelSupplierCatalog(
    catalog: import('@octopi-agent/engine/harness/governance/registry/service.js').ModelSupplierCatalog,
  ): void {
    if (this.pendingModelSupplierCatalog !== undefined) {
      throw new Error(
        'registry_model_supplier_catalog_already_attached: supplier catalog is already set',
      );
    }
    this.pendingModelSupplierCatalog = catalog;
    if (this.registry) {
      this.registry.attachModelSupplierCatalog(catalog);
    }
  }

  /**
   * 注入 registry agent 运行时桥（arch/multi-tenancy.md T2；daemon 在 start() 前调用）。
   *
   * @param bridge - 家当物化 + 定义换装实现（suite 侧 registry-bridge）
   */
  setRegistryAgentBridge(bridge: {
    materialize(
      record: import('@octopi-agent/engine/harness/governance/registry/types.js').AgentRecord,
    ): Promise<AgentDefinition>;
    purge?(
      record: import('@octopi-agent/engine/harness/governance/registry/types.js').AgentRecord,
    ): Promise<void>;
  }): void {
    this.registryAgentBridge = bridge;
  }

  /**
   * registry 托管 agent 家当显式回收（fork 3a purge 口；缺省删除不调用——undo/取证优先）。
   *
   * @param record - registry agent 记录（路径派生身份锚）
   * @returns 是否回收（false = 桥未接或未实现 purge，显式降级不装成功）
   */
  async purgeRegistryAgentHome(
    record: import('@octopi-agent/engine/harness/governance/registry/types.js').AgentRecord,
  ): Promise<boolean> {
    const purge = this.registryAgentBridge?.purge;
    if (!purge) return false;
    await purge(record);
    return true;
  }

  /**
   * registry 托管 agent → 可跑注册（物化家当 + registerAgent + 失效旧构建）。
   * 定义不完整/非法时抛错（调用方决定是否降级；启动装载按单个失败告警继续）。
   *
   * @param record - registry agent 记录（归属与身份权威）
   * @returns 是否实际挂上运行时（未接桥 = false，数据面可用但不产运行时）
   */
  /**
   * provider 热重建广播到 run fleet（评审 B4 深层：run worker 独立进程的 provider 表随热应用同步）。
   *
   * @param modelProviders - 展开后的 providers 快照（与 boot 交接同形态）
   */
  async reloadProvidersOnFleet(modelProviders: Record<string, unknown>): Promise<void> {
    for (const entry of this.fleet.list()) {
      try {
        await entry.backend.control({ type: 'reloadProviders', modelProviders }, { timeoutMs: 5000 });
      } catch (err) {
        console.warn(
          `[Gateway] run instance ${entry.record.instanceId} reloadProviders failed: ${err instanceof Error ? err.message : String(err)}`,
        );
      }
    }
  }

  /**
   * registry → 运行时全量同步（幂等 attach）。启动装载与向导播种后热同步（评审 B2）共用。
   *
   * @returns attached 成功数；failed 失败 agentId 列表（单个失败不阻塞——启动语义）
   */
  async syncRegistryAgents(): Promise<{ attached: number; failed: string[] }> {
    const failed: string[] = [];
    let attached = 0;
    if (!this.registryAgentBridge || !this.registry) return { attached, failed };
    for (const record of this.registry.listAllAgents()) {
      try {
        await this.attachRegistryAgent(record);
        attached += 1;
      } catch (err) {
        failed.push(record.agentId as string);
        console.warn(
          `[Gateway] registry agent ${record.agentId} attach failed: ${err instanceof Error ? err.message : String(err)}`,
        );
      }
    }
    return { attached, failed };
  }

  async attachRegistryAgent(
    record: import('@octopi-agent/engine/harness/governance/registry/types.js').AgentRecord,
  ): Promise<boolean> {
    const bridge = this.registryAgentBridge;
    if (!bridge) {
      // 显式降级：数据面 CRUD 与运行时装配是两份契约；未接桥 = 不产运行时（库嵌入形态）
      console.warn(`[Gateway] registry agent ${record.agentId}: runtime bridge not configured (data plane only)`);
      return false;
    }
    const def = await bridge.materialize(record);
    this.registerAgent(def);
    await this.invalidateAgentBuild(record.agentId);
    return true;
  }

  /**
   * registry agent 运行时摘除（删除/退役；数据面删除归 RegistryService）。
   *
   * @param agentId - agent id
   */
  detachRegistryAgent(agentId: string): void {
    this.removeAgent(agentId);
  }

  /**
   * Knowledge 运行时同步状态快照（供 /health）。不编造 ready。
   *
   * @returns starting=启动中；disabled=未启用/未拉起；ready/degraded 来自 runtime 实测
   */
  getKnowledgeState(): import('./knowledge-runtime.js').KnowledgeRuntimeState | 'starting' {
    if (this.knowledgeRuntimeRef) return this.knowledgeRuntimeRef.state;
    if (this.knowledgeBootState === 'starting') return 'starting';
    if (this.knowledgeBootState === 'failed') return 'degraded';
    return 'disabled';
  }

  /**
   * Channel adapter health snapshot (供 /health)。Adapters without status()
   * fall back to the truthful default: started adapters are `running` (the
   * start/stop contract is symmetric), not-yet-started ones are `dormant`. A
   * throwing status() is degraded, not fatal — health must not break on one
   * sick adapter.
   *
   * @returns Per-channel state in registration order
   */
  getChannelStatuses(): Array<{ name: string; state: string; detail?: string; pairable?: boolean }> {
    return [...this.channels.entries()].map(([name, adapter]) => {
      // pairable：SPI 可选 pair() 存在 = 管理面可发起扫码配对（如 weixin）
      const pairable = typeof adapter.pair === 'function';
      if (typeof adapter.status !== 'function') {
        return this.activeChannels.has(adapter)
          ? { name, state: 'running', pairable }
          : { name, state: 'dormant', detail: 'not started', pairable };
      }
      try {
        const status = adapter.status();
        return {
          name,
          state: status.state,
          ...(status.detail === undefined ? {} : { detail: status.detail }),
          pairable,
        };
      } catch (error) {
        return {
          name,
          state: 'degraded',
          detail: `status() failed: ${error instanceof Error ? error.message : String(error)}`,
          pairable,
        };
      }
    });
  }

  /**
   * 渠道实例配对（管理面操作，拍板 2026-12-15）：调活 adapter 的 SPI 可选 pair()
   * 取扫码目标。WebUI → 本方法直达主进程活实例——weixin_pair 工具的跨进程
   * 「no live instance」病就此消解；agent 工具侧只留状态查询（weixin_status）。
   *
   * @param name - 渠道实例名
   * @returns 配对结果（qrContent = 扫码目标，非密钥）
   * @throws `channel_not_found`（无活实例）/ `channel_not_pairable`（该渠道无配对语义）
   */
  async pairChannelInstance(name: string): Promise<{ name: string; result: ChannelPairingResult }> {
    const adapter = this.channels.get(name);
    if (!adapter) {
      throw new Error(
        `channel_not_found: channel instance "${name}" has no live instance (the Host has not instantiated it)`,
      );
    }
    if (typeof adapter.pair !== 'function') {
      throw new Error(
        `channel_not_pairable: channel instance "${name}" does not support pairing (no pair() on its adapter)`,
      );
    }
    const result = await adapter.pair();
    return { name, result };
  }

  /**
   * 端点 target 选择器数据源（管理面只读）：活 adapter 的最近入站会话。
   * 无 listConversations SPI 的渠道返回空列表（UI 回落手动填写）。
   *
   * @param name - 渠道实例名
   * @returns 最近会话（新→旧）
   * @throws `channel_not_found`（无活实例）
   */
  async listChannelConversations(name: string): Promise<ChannelConversation[]> {
    const adapter = this.channels.get(name);
    if (!adapter) {
      throw new Error(
        `channel_not_found: channel instance "${name}" has no live instance (the Host has not instantiated it)`,
      );
    }
    if (typeof adapter.listConversations !== 'function') return [];
    return adapter.listConversations();
  }

  /**
   * EffectPolicy visibility (SEC-4): configured vs engine default vs warnings.
   * Engine default is workspace when `mode` is omitted; scaffold sets host explicitly.
   */
  getEffectPolicyStatus(): {
    configuredMode?: string;
    effectiveMode: string;
    engineDefaultMode: string;
    webEnabled: boolean;
    warnings: string[];
  } {
    const configuredMode = this.config.effectPolicy?.mode;
    const engineDefaultMode = 'workspace';
    const effectiveMode = configuredMode ?? engineDefaultMode;
    const webEnabled = !!(
      (this.config as { web?: unknown }).web ||
      (this.config as { webui?: unknown }).webui
    );
    const warnings: string[] = [];
    if (webEnabled && effectiveMode === 'host') {
      warnings.push(
        'web_enabled_with_host_mode: full tool capability (shell, no path jail). Multi-tenant should use workspace|untrusted.',
      );
    }
    if (webEnabled && effectiveMode === 'project') {
      warnings.push(
        'web_enabled_with_project_mode: coding mode, not an isolation mode (shell may touch paths outside roots).',
      );
    }
    return { configuredMode, effectiveMode, engineDefaultMode, webEnabled, warnings };
  }

  /**
   * 特权部署状态（ops P4，`arch/ops-privileged-mode.md` §5 P4/§8.1）：
   * WebUI / CLI 常驻 `PRIVILEGED` 标记的数据源。
   *
   * active = 任一 effectPolicy 授权无笼（`jail: none`）/ 全量提权（`escalation: full`）
   * / 本进程高权限（root·elevated，行为探测而非配置位）。授权态 ≠ 降级：不进
   * securityDegraded，只做常驻可见性。
   */
  async getPrivilegedStatus(): Promise<{ active: boolean; reasons: string[] }> {
    const reasons: string[] = [];
    const policies: Array<{ scope: string; policy?: EffectPolicyConfig }> = [
      { scope: 'top', policy: this.config.effectPolicy },
      ...Array.from(this.agents.entries()).map(([id, agent]) => ({
        scope: id,
        policy: (agent as { effectPolicy?: EffectPolicyConfig }).effectPolicy,
      })),
    ];
    for (const { scope, policy } of policies) {
      if (policy?.jail === 'none') reasons.push(`${scope}: jail=none`);
      if (policy?.escalation?.policy === 'full') reasons.push(`${scope}: escalation=full`);
    }
    const { isProcessElevated } = await import(
      '@octopi-agent/engine/harness/extension/execution-environment/privileged-exec.js'
    );
    if (await isProcessElevated()) reasons.push('process: elevated (root/admin)');
    return { active: reasons.length > 0, reasons };
  }

  /**
   * Session effect roots (SEC / ToolEffectPolicy): configured roots + session temporary roots.
   * Temporary roots are append-only and die with the session.
   */
  async getSessionEffectRoots(sessionId: string): Promise<{
    sessionId: string;
    temporaryRoots: string[];
    configuredRoots: string[];
    mode?: string;
  }> {
    // 显式挑字段：私有 helper 多带 effectPolicyConfig/workspace，不得外泄进 HTTP 契约
    const { sessionId: id, temporaryRoots, configuredRoots, mode } =
      await this.resolveSessionEffectRoots(sessionId);
    return { sessionId: id, temporaryRoots, configuredRoots, mode };
  }

  /**
   * Derive the session's effect roots (throws when the session is missing).
   * Shared by the roots API and the git-status containment check.
   */
  private async resolveSessionEffectRoots(sessionId: string): Promise<{
    sessionId: string;
    temporaryRoots: string[];
    configuredRoots: string[];
    mode?: string;
    /** 原始 effectPolicy 配置（供 resolveEffectiveEffectPolicy 推导 jail 等） */
    effectPolicyConfig?: EffectPolicyConfig;
    workspace?: string;
  }> {
    const session = await this.store.load(sessionId);
    if (!session) {
      throw new Error(`Session "${sessionId}" not found`);
    }
    const { readSessionEffectOverrides } = await import('@octopi-agent/engine');
    const temporaryRoots =
      readSessionEffectOverrides(session.metadata).transactionRoots ?? [];

    const agentId = session.primaryAgentId ?? session.agentId;
    // 策略来源唯一权威：运行时注册表（registerAgent → buildAgent）。config.agents
    // 影子查找已清理（P2）：注册表条目（AgentDefinition）自带 effectPolicy/workspace，
    // 逐键兜底合并全局缺省（2026-11-26 拍板；transactionRoots 并集）。`~` 形态统一展开后输出。
    // MAJ-5 租户隔离（F-1）：registry 派生的 agent 自成一套，不兜底、不并集全局根。
    const agentDef = this.agents.get(agentId);
    const eff: EffectPolicyConfig | undefined = mergeEffectPolicy(
      this.config.effectPolicy as EffectPolicyConfig | undefined,
      agentDef?.effectPolicy,
      { agentStandalone: agentDef?.effectPolicyStandalone === true },
    );
    const workspaceRaw = agentDef?.workspace?.trim() || undefined;
    const workspace = workspaceRaw ? expandHomePath(workspaceRaw) : undefined;
    const extra = (eff?.transactionRoots ?? [])
      .filter(Boolean)
      .map((r) => expandHomePath(r.trim()));
    const configuredRoots = [...(workspace ? [workspace] : []), ...extra];
    return {
      sessionId,
      temporaryRoots,
      configuredRoots,
      mode: eff?.mode,
      effectPolicyConfig: eff,
      workspace,
    };
  }

  /**
   * Effective effect-policy mode for one agent — sole authority: runtime registry
   * + `mergeEffectPolicy` per-key fallback (identical computation to
   * `resolveSessionEffectRoots`). Used by the unauthenticated host-agent access
   * gate (A2 扩围拍板 2026-11-27): host-mode agents must not be driven — config
   * writes, chat, session reads, delegation, webhooks — without an authenticated
   * console.
   *
   * @param agentId - agent id (unknown ids resolve to the engine default, i.e.
   *   non-host; the caller's own not-found path reports the 404)
   * @returns effective mode string ('workspace' when set nowhere)
   */
  getAgentEffectiveMode(agentId: string): string {
    const agentDef = this.agents.get(agentId);
    const eff: EffectPolicyConfig | undefined = mergeEffectPolicy(
      this.config.effectPolicy as EffectPolicyConfig | undefined,
      agentDef?.effectPolicy,
      { agentStandalone: agentDef?.effectPolicyStandalone === true },
    );
    return eff?.mode ?? 'workspace';
  }

  /**
   * Effective mode of the agent owning one session (host-access gate helper).
   *
   * @param sessionId - session id
   * @returns effective mode, or undefined when the session does not exist
   *   (the caller's own not-found path reports the 404)
   */
  async getAgentEffectiveModeBySession(sessionId: string): Promise<string | undefined> {
    const session = await this.store.load(sessionId);
    if (!session) return undefined;
    return this.getAgentEffectiveMode(session.primaryAgentId ?? session.agentId);
  }

  /**
   * Structured git status for one directory under this session's effect roots
   * (WebUI Git tab). Read-only and context-free: git runs through the engine's
   * hardened runner (the git_* tools' git-config isolation — hooks/filters
   * neutralized, `--no-optional-locks`, so polling cannot disturb real git
   * operations). Isolation parity with the agent's tools: the jail backend is
   * used whenever the host offers one (same as tool runs), the fence roots are
   * passed as jail roots so bwrap namespaces still see the whole work tree, and
   * the runner's shared `requiresJail(eff)` turns jail-setup failure into a
   * hard error (fail-closed) for untrusted sessions instead of the supervised
   * fallback. Other context knobs (homeWrite/network) stay off here.
   *
   * Fencing note: this is a capability boundary, not a security boundary — any
   * caller allowed to add session effect roots can widen it. The fence validates
   * the requested directory itself (lexical + realpath, symlink-proof); `git
   * status` then reports the whole discovered work tree, which may reach above
   * the requested directory (git semantics).
   *
   * @param sessionId - session whose roots fence the request
   * @param rawPath - absolute directory path (a root or inside one; `~/` expanded)
   * @param options - maxEntries cap passthrough
   * @returns path echo (canonical) + snapshot (isRepo=false is a state, not an error)
   * @throws Error `path_invalid` / `path_not_allowed` / `path_not_found` /
   *          `git_not_found` / `git_status_failed`
   */
  async getSessionGitStatus(
    sessionId: string,
    rawPath: string,
    options?: { maxEntries?: number },
  ): Promise<GitStatusSnapshot & { path: string }> {
    const roots = await this.resolveSessionEffectRoots(sessionId);
    const path = await import('node:path');
    const fs = await import('node:fs/promises');
    const expandHome = expandHomePath;
    const trimmed = rawPath.trim();
    if (!trimmed || trimmed.includes('\0')) {
      throw new Error('path_invalid: path must be non-empty and contain no NUL byte');
    }
    const expanded = expandHome(trimmed);
    if (!path.isAbsolute(expanded)) {
      throw new Error(`path_invalid: "${rawPath}" must be an absolute path`);
    }
    const lexTarget = path.resolve(expanded);
    const casefold = (p: string) => (process.platform === 'win32' ? p.toLowerCase() : p);
    const under = (parent: string, child: string): boolean => {
      const rel = path.relative(casefold(parent), casefold(child));
      return rel === '' || (rel !== '..' && !rel.startsWith(`..${path.sep}`) && !path.isAbsolute(rel));
    };
    const rootsLex = [...roots.configuredRoots, ...roots.temporaryRoots].map((root) =>
      path.resolve(expandHome(root)),
    );
    // 围栏先于存在性检查：越界路径一律 path_not_allowed，不泄露目标是否存在。
    if (!rootsLex.some((r) => under(r, lexTarget))) {
      throw new Error(`path_not_allowed: "${lexTarget}" is outside this session's roots`);
    }
    // Symlink-proof fence, second stage: containment must also hold on the
    // canonical path — `/ws/link -> /etc` passes the lexical check but fails
    // this one. git then runs at the validated canonical path, closing the
    // check-vs-use race on the target side.
    const realTarget = await fs.realpath(lexTarget).catch(() => {
      // Swallows the fs error detail (ENOENT/EACCES/…): the picker only offers
      // existing roots, so any realpath failure is stale or invalid picker
      // state, reported uniformly as not-found (lexical fence already passed).
      throw new Error(`path_not_found: "${lexTarget}" does not exist or is not readable`);
    });
    const rootsReal = await Promise.all(
      rootsLex.map((lex) => fs.realpath(lex).catch(() => lex)),
    );
    if (!rootsReal.some((r) => under(r, realTarget))) {
      throw new Error(`path_not_allowed: "${lexTarget}" resolves outside this session's roots`);
    }
    const st = await fs.stat(realTarget).catch(() => null);
    if (!st) {
      throw new Error(`path_not_found: "${lexTarget}" does not exist or is not readable`);
    }
    if (!st.isDirectory()) {
      throw new Error(`path_not_found: "${lexTarget}" is not a directory`);
    }
    // ── 隔离对齐（留观①）：先推导后节流——untrusted admission 拒绝不得被缓存旁路。
    // jail 后端可用即进（与工具同路径）；围栏根集合作为 jail roots 传入（bwrap
    // 命名空间只挂列名根，缺了会把上级 .git 判成非仓库）；requiresJail(eff) 与
    // runner 同源，把 untrusted 的 jail 建立失败从「回落 supervised」变成硬错误。
    const {
      readGitStatusSnapshot,
      resolveEffectiveEffectPolicy,
      requiresJail,
      probeProcessIsolation,
    } = await import('@octopi-agent/engine');
    const eff = resolveEffectiveEffectPolicy(
      roots.effectPolicyConfig ?? {},
      roots.workspace,
      await probeProcessIsolation(),
    );
    const requireJail = requiresJail(eff);

    // ── 读节流（留观④）──
    // 键含请求维度（maxEntries）与隔离签名（requireJail + jailRoots）：不同会话的
    // 隔离语义绝不互串——untrusted 的 fail-closed 判定、bwrap 可见性都不会被另一
    // 会话的缓存条目旁路；同键并发走单飞共享一次读，闸门只约束不同键的并发。
    const cacheKey = [
      realTarget,
      String(options?.maxEntries ?? 'default'),
      requireJail ? 'jail' : 'open',
      [...rootsLex].sort().join(','),
    ].join('\0');
    const cached = this.gitStatusCache.get(cacheKey);
    if (cached) {
      if (cached.expiresAtMono > performance.now()) return cached.payload;
      this.gitStatusCache.delete(cacheKey); // 惰性淘汰
    }
    const inflight = this.gitStatusInflight.get(cacheKey);
    if (inflight) return inflight;
    const release = this.gitStatusGate.tryAcquire();
    if (!release) {
      throw new Error('git_status_busy: too many concurrent git status reads; retry shortly');
    }
    const task = (async () => {
      try {
        const snapshot = await readGitStatusSnapshot(realTarget, {
          ...options,
          requireJail,
          jailRoots: rootsLex,
        });
        // 冻结防消费方原地变异污染缓存
        const payload = Object.freeze({ path: realTarget, ...snapshot });
        this.gitStatusCache.set(cacheKey, {
          expiresAtMono: performance.now() + GIT_STATUS_CACHE_TTL_MS,
          payload,
        });
        while (this.gitStatusCache.size > GIT_STATUS_CACHE_MAX_ENTRIES) {
          const oldest = this.gitStatusCache.keys().next().value;
          if (oldest === undefined) break;
          this.gitStatusCache.delete(oldest);
        }
        return payload;
      } finally {
        release();
        this.gitStatusInflight.delete(cacheKey);
      }
    })();
    this.gitStatusInflight.set(cacheKey, task);
    return task;
  }

  /**
   * Append a session-temporary transaction root (does not loosen containment).
   *
   * @throws Error when session missing or path invalid
   */
  async addSessionEffectRoot(sessionId: string, rawPath: string): Promise<{
    temporaryRoots: string[];
  }> {
    const { normalizeTransactionRoots, readSessionEffectOverrides, SESSION_EFFECT_OVERRIDES_KEY } =
      await import('@octopi-agent/engine');
    const session = await this.store.load(sessionId);
    if (!session) {
      throw new Error(`Session "${sessionId}" not found`);
    }
    const next = normalizeTransactionRoots([rawPath]);
    const add = next[0]!;
    await this.patchSessionMetadata(sessionId, (meta) => {
      const cur = readSessionEffectOverrides(meta).transactionRoots ?? [];
      const addKey = process.platform === 'win32' ? add.toLowerCase() : add;
      const merged = cur.filter(
        (p: string) => (process.platform === 'win32' ? p.toLowerCase() : p) !== addKey,
      );
      merged.push(add);
      meta[SESSION_EFFECT_OVERRIDES_KEY] = {
        ...((meta[SESSION_EFFECT_OVERRIDES_KEY] as object) ?? {}),
        transactionRoots: merged,
      };
    });
    return {
      temporaryRoots:
        readSessionEffectOverrides(
          (await this.store.load(sessionId))?.metadata,
        ).transactionRoots ?? [],
    };
  }

  /**
   * Remove one session-temporary transaction root.
   */
  async removeSessionEffectRoot(sessionId: string, rawPath: string): Promise<{
    temporaryRoots: string[];
  }> {
    const { normalizeTransactionRoots, readSessionEffectOverrides, SESSION_EFFECT_OVERRIDES_KEY } =
      await import('@octopi-agent/engine');
    const session = await this.store.load(sessionId);
    if (!session) {
      throw new Error(`Session "${sessionId}" not found`);
    }
    const target = normalizeTransactionRoots([rawPath])[0]!;
    const tKey = process.platform === 'win32' ? target.toLowerCase() : target;
    await this.patchSessionMetadata(sessionId, (meta) => {
      const cur = readSessionEffectOverrides(meta).transactionRoots ?? [];
      const kept = cur.filter(
        (p: string) => (process.platform === 'win32' ? p.toLowerCase() : p) !== tKey,
      );
      if (kept.length === 0) {
        delete meta[SESSION_EFFECT_OVERRIDES_KEY];
      } else {
        meta[SESSION_EFFECT_OVERRIDES_KEY] = {
          ...((meta[SESSION_EFFECT_OVERRIDES_KEY] as object) ?? {}),
          transactionRoots: kept,
        };
      }
    });
    return {
      temporaryRoots:
        readSessionEffectOverrides(
          (await this.store.load(sessionId))?.metadata,
        ).transactionRoots ?? [],
    };
  }

  /**
   * 会话关闭策略（effectPolicy.onClose）：commit=manual 时残留 undo 的处理。
   * 缺省 commit（保留效应）；discard = 逆放 agent 效应。
   */
  async applySessionClosePolicy(sessionId: string): Promise<'committed' | 'discarded' | 'none'> {
    const { resolveSessionUndoOnClose, resolveEffectiveEffectPolicy } = await import(
      '@octopi-agent/engine'
    );
    const { getOctopiHome } = await import('@octopi-agent/engine/paths.js');
    const { join } = await import('node:path');
    const sessionsDir = join(getOctopiHome(), 'sessions');
    const agentId = await this.store
      .load(sessionId)
      .then((s) => s?.primaryAgentId ?? s?.agentId)
      .catch(() => undefined);
    const agentEff = this.agents.get(agentId ?? '')?.effectPolicy as
      | { onClose?: string }
      | undefined;
    const onClose =
      (agentEff?.onClose as 'commit' | 'discard' | undefined)
      ?? (this.config.effectPolicy?.onClose as 'commit' | 'discard' | undefined)
      ?? 'commit';
    const memoryRestorer = agentId ? this.memoryRestorers.get(agentId) : undefined;
    return resolveSessionUndoOnClose({
      sessionsDir,
      sessionId,
      onClose,
      memoryRestorer,
    });
  }

  /**
   * 删除会话 = 移入回收站（软删，arch/session-archive-recycle.md §2）：
   * 整组（spawnBy 子会话级联）封存为 trashed，TTL（缺省 30 天）到期由保留任务销毁；
   * 已手动归档的会话改标 trashed（归档 → 回收站）。幂等：不存在视为成功。
   *
   * @param sessionId - 目标会话
   * @throws Run 在途（session_running: …）——在途封存会让落盘于封存之后的 Run 把会话写回来，必须先停再封。
   *   残余竞态（OP-WEB-3 已大幅收窄，2026-12-17）：admission deleting 互斥 + dispatch 前终检 +
   *   封后复查撤销迟到写回；剩余窄窗（dispatch→Runner 物化）由 active-run 守卫与复查兜底，
   *   分布式 Lease 根治项见 KNOWN-ISSUES。
   *   与「会话 id 复用」契约（gateway/session-instance.ts）配套：sealed id 永不复用，
   *   同键复活走 `键#N` 改号，删除/归档/恢复不再与封存行撞 entry_exists。
   */
  async deleteSession(sessionId: string): Promise<{ sealed: number; purgeAt: number | null }> {
    await this.ensureStore();
    const svc = this.getArchiveService();
    if (!svc) {
      // 无封存能力的 store（InMemory 等非落盘后端）：删除=立即硬删（无处可封）。
      // 这是能力分支而非双实现——有封存能力的 store 一律走软删，不落此路。
      await this.hardDeleteSession(sessionId);
      return { sealed: 0, purgeAt: null };
    }
    const session = await this.store.load(sessionId);
    if (!session) {
      // 幂等：删除已不在热库的会话视为成功；仅 archived → trashed 改标（已 trashed 再删
      // 不重置 TTL，防误触拉长回收站寿命）
      const entry = svc.list().find((e) => e.sessionId === sessionId);
      if (entry && entry.state === 'archived') {
        const marked = await svc.trash(sessionId);
        return { sealed: marked.length, purgeAt: marked[0]?.purgeAt ?? null };
      }
      return { sealed: 0, purgeAt: null };
    }
    const { sealed } = await this.sealSessionGroup(sessionId, { state: 'trashed', sealedBy: 'trash' });
    return { sealed: sealed.length, purgeAt: sealed[0]?.purgeAt ?? null };
  }

  /** 硬删（无封存能力 store 的删除路径；原 deleteSession 语义：守卫→关账→删→广播） */
  private async hardDeleteSession(sessionId: string): Promise<void> {
    const session = await this.store.load(sessionId);
    if (!session) {
      // 幂等：删除已不存在的会话视为成功（多端并发删除不互相报错）
      return;
    }
    // OP-WEB-3 准入互斥（与 sealSessionGroup 同口径）：删除期间同 id 不再准入
    this.pinDeleting([sessionId]);
    try {
      if (this.runtime.hasActiveRunForSession(sessionId)) {
        throw new Error(`session_running: cannot delete "${sessionId}" while a run is active`);
      }
      this.cancelPendingApprovals(sessionId);
      this.cancelPendingQuestions(sessionId);
      this.clearHitlSessionCache(sessionId);
      await this.applySessionClosePolicy(sessionId);
      this.sessionSchedules?.purgeSession(sessionId);
      // 删前二次校验，收窄守卫到删除之间的 Run 准入窗口
      if (this.runtime.hasActiveRunForSession(sessionId)) {
        throw new Error(`session_running: cannot delete "${sessionId}" while a run is active`);
      }
      await this.store.delete(sessionId);
      // 其他已订阅端同步移除卡片，避免点开已删会话才报错
      this.broadcastSessionEvent('session.removed', sessionId, {}, session.agentId ?? session.meta.agentId);
    } finally {
      this.releaseDeleting([sessionId]);
    }
  }

  /** 手动归档会话（永久封存，可恢复；级联组整组）。要求会话在热库。 */
  async archiveSession(sessionId: string): Promise<{ sealed: number }> {
    await this.ensureStore();
    const session = await this.store.load(sessionId);
    if (!session) {
      throw new Error(`Session "${sessionId}" not found`);
    }
    const { sealed } = await this.sealSessionGroup(sessionId, { state: 'archived', sealedBy: 'manual' });
    return { sealed: sealed.length };
  }

  /** 封存子系统不可用（store 无 relocate 能力）时 fail loud，不静默降级 */
  private requireArchiveService(): SessionArchiveService {
    const svc = this.getArchiveService();
    if (!svc) {
      throw new Error(
        'archive_unavailable: session store lacks relocate support (archive/trash disabled for this backend)',
      );
    }
    return svc;
  }

  /**
   * 恢复封存会话（级联组整组解封回热库）
   *
   * @param sessionId - 组内任一会话 id
   * @returns 恢复的会话 id 与显式降级警告（如 knowledge 重登记待 P1）
   */
  async restoreArchive(
    sessionId: string,
  ): Promise<{ restored: string[]; warnings: string[] }> {
    await this.ensureStore();
    const svc = this.requireArchiveService();
    const { restored, warnings } = await svc.restore(sessionId);
    for (const entry of restored) {
      // 其他已订阅端把卡片放回列表（与 session.removed 对称）
      this.broadcastSessionEvent('session.restored', entry.sessionId, {}, entry.agentId);
    }
    return { restored: restored.map((e) => e.sessionId), warnings };
  }

  /**
   * 彻底删除封存会话（不可逆；级联组整组销毁）
   *
   * @param sessionId - 组内任一会话 id
   * @returns 销毁的会话 id 与警告
   */
  async purgeArchive(
    sessionId: string,
  ): Promise<{ purged: string[]; warnings: string[] }> {
    await this.ensureStore();
    return this.requireArchiveService().purge(sessionId);
  }

  /**
   * 清空回收站（组级彻底删除全部 trashed 条目；不可逆）。
   * 未就绪（phase != ready）的组显式跳过并入 warnings，不中断其余组销毁。
   *
   * @param onlyTenantId - 非宿主调用方限定本租户（null/缺省=全部）
   * @returns 销毁的会话 id、累计字节与显式警告
   */
  async purgeTrash(
    onlyTenantId?: string | null,
  ): Promise<{ purged: string[]; bytes: number; warnings: string[] }> {
    await this.ensureStore();
    const svc = this.requireArchiveService();
    const entries = svc
      .list('trashed')
      .filter((e) => !onlyTenantId || e.tenantId === onlyTenantId);
    // 组级去重：整组一次 purge（组内一致性由服务的组守卫保证）
    const groups = new Map<string, ArchiveEntryInfo[]>();
    for (const e of entries) {
      const members = groups.get(e.groupSealId);
      if (members) members.push(e);
      else groups.set(e.groupSealId, [e]);
    }
    const purged: string[] = [];
    const warnings: string[] = [];
    for (const [groupSealId, members] of groups) {
      const unsettled = members.filter((m) => m.phase !== 'ready');
      if (unsettled.length > 0) {
        warnings.push(
          `archive: group ${groupSealId} skipped (${unsettled
            .map((m) => `${m.sessionId}=${m.phase}`)
            .join(', ')}); not ready to purge`,
        );
        continue;
      }
      try {
        const result = await svc.purge(members[0].sessionId);
        purged.push(...result.purged);
        warnings.push(...result.warnings);
      } catch (err) {
        // fail loud + 继续其余组：清空回收站是尽力批处理，单组失败不吞、不中断
        warnings.push(
          `archive: purge group ${groupSealId} failed: ${err instanceof Error ? err.message : String(err)}`,
        );
      }
    }
    const bytesById = new Map(entries.map((e) => [e.sessionId, e.bytes]));
    const bytes = purged.reduce((sum, id) => sum + (bytesById.get(id) ?? 0), 0);
    return { purged, bytes, warnings };
  }

  /**
   * 归档包导出（P3 bundle 下载）：注册表行 + bundle 路径。
   * 任何状态可见（含回收站——TTL 前抢救）；非 ready 行包不可信，显式拒绝。
   *
   * @param sessionId - 会话 id
   * @returns 条目 + 包路径；无此条目返回 null
   */
  async getArchiveExport(
    sessionId: string,
  ): Promise<{ entry: ArchiveEntryInfo; bundlePath: string } | null> {
    await this.ensureStore();
    const svc = this.getArchiveService();
    if (!svc) return null;
    const entry = svc.list().find((e) => e.sessionId === sessionId);
    if (!entry) return null;
    if (entry.phase !== 'ready') {
      throw new Error(`entry_not_ready: "${sessionId}" is ${entry.phase}`);
    }
    return { entry, bundlePath: bundlePathFor(join(getOctopiHome(), 'archives'), sessionId) };
  }

  /**
   * 列出封存条目（归档/回收站）
   *
   * @param state - 状态过滤（缺省全部）
   * @returns 条目列表
   */
  async listArchives(state?: 'archived' | 'trashed'): Promise<ArchiveEntryInfo[]> {
    await this.ensureStore();
    return this.requireArchiveService().list(state);
  }

  /**
   * 封存整组（trash / manual 共用）：组级在途守卫 → 组内关账（undo/pending/Hitl）→
   * 封前二次守卫 → seal → 广播移除。
   *
   * @param sessionId - 组根（用户点删的那个）
   * @param opts.state - 封存状态
   * @param opts.sealedBy - 封存来源
   * @throws 任一成员 Run 在途（整组拒绝，不半封）
   */
  private async sealSessionGroup(
    sessionId: string,
    opts: { state: 'archived' | 'trashed'; sealedBy: 'manual' | 'trash' | 'auto' },
  ): Promise<import('@octopi-agent/engine/integration/storage/archives/service.js').SealResult> {
    const group = await this.resolveSealGroup(sessionId);
    // OP-WEB-3 准入互斥：封存期间同 id 不再准入（admission 认 deleting 态），
    // 收窄「守卫与封存之间新准入 Run 落盘复活」窗口
    this.pinDeleting(group.map((m) => m.id));
    try {
      for (const meta of group) {
        if (this.runtime.hasActiveRunForSession(meta.id)) {
          throw new Error(`session_running: cannot delete "${meta.id}" while a run is active`);
        }
      }
      for (const meta of group) {
        this.cancelPendingApprovals(meta.id);
        this.cancelPendingQuestions(meta.id);
        this.clearHitlSessionCache(meta.id);
        await this.applySessionClosePolicy(meta.id);
      }
      // 封前二次校验，收窄守卫到封存之间的 Run 准入窗口
      for (const meta of group) {
        if (this.runtime.hasActiveRunForSession(meta.id)) {
          throw new Error(`session_running: cannot delete "${meta.id}" while a run is active`);
        }
      }
      const svc = this.requireArchiveService();
      const result = await svc.seal({
        sessionId,
        state: opts.state,
        sealedBy: opts.sealedBy,
        groupSessionIds: group.map((m) => m.id).filter((id) => id !== sessionId),
      });
      for (const meta of group) {
        // 其他已订阅端同步移除卡片，避免点开已删会话才报错
        this.broadcastSessionEvent('session.removed', meta.id, {}, meta.agentId);
      }
      // 归档观测（P4 契约，tests/plugin-hook-session-archive.test.ts）：导出+热库清空后
      // 才发 session_end(reason=archived)；trashed=删除≠归档不发
      if (opts.state === 'archived') {
        for (const entry of result.sealed) {
          try {
            await this.pluginManager.getHookPort().observe('session_end', {
              sessionId: entry.sessionId,
              agentId: entry.agentId,
              reason: 'archived',
            });
          } catch {
            // swallow: 观测失败不能撤销已完成的封存（hook adapter 自留失败记录）
          }
        }
      }
      // 封后复查（OP-WEB-3 残余收口）：准入互斥后仍可能有封存前已准入的 Run 在
      // 封存后落盘复活同 id（幽灵会话，会与封存行撞成 entry_exists 死锁）——正常
      // 路径实例分配已保证不再同 id 重建，此处出现即竞态残余：撤销复活并明示
      for (const entry of result.sealed) {
        const resurrected = await this.store.load(entry.sessionId);
        if (resurrected) {
          console.warn(
            `[Gateway] session "${entry.sessionId}" reappeared after seal (admission race); removing the stray write-back`,
          );
          await this.store.delete(entry.sessionId);
        }
      }
      return result;
    } finally {
      this.releaseDeleting(group.map((m) => m.id));
    }
  }

  /**
   * 解析级联封存组：自身 + 全部 spawnBy 后代（同租户；整组共进退，恢复也整组）
   *
   * @param sessionId - 组根
   * @returns 组内 meta 列表（含根；spawnBy 链）
   */
  private async resolveSealGroup(sessionId: string): Promise<SessionMeta[]> {
    const sessions = await this.store.list();
    const root = sessions.find((m) => m.id === sessionId);
    if (!root) return [];
    const tenant = root.tenantId ?? DEFAULT_TENANT_ID;
    const childrenOf = new Map<string, SessionMeta[]>();
    for (const meta of sessions) {
      const parent = meta.spawnBy?.parentSessionId;
      if (!parent) continue;
      if ((meta.tenantId ?? DEFAULT_TENANT_ID) !== tenant) continue;
      const arr = childrenOf.get(parent) ?? [];
      arr.push(meta);
      childrenOf.set(parent, arr);
    }
    const out: SessionMeta[] = [root];
    const seen = new Set<string>([sessionId]);
    const queue = [sessionId];
    while (queue.length > 0) {
      const cur = queue.shift()!;
      for (const child of childrenOf.get(cur) ?? []) {
        if (seen.has(child.id)) continue;
        seen.add(child.id);
        out.push(child);
        queue.push(child.id);
      }
    }
    return out;
  }

  /**
   * 构造/返回封存服务（唯一实例；ensureStore 之后调用）。
   * store 无 relocate 扩展面（InMemory 等）→ null（能力缺失，调用方分支）；
   * 有扩展面则构造失败如实上抛（有封存能力的部署不允许静默失去封存）。
   */
  private getArchiveService(): SessionArchiveService | null {
    if (this.archiveSvc) return this.archiveSvc;
    const home = getOctopiHome();
    const raw = this.rawStore as
      | (SessionStore<SessionData> & {
          sessionsDir?: string;
          restoreMeta?: (meta: SessionMeta) => Promise<void>;
          listByLifecycle?: (
            lifecycle: 'active' | 'recent' | 'archived',
          ) => Promise<SessionMeta[]>;
        })
      | undefined;
    if (!raw?.restoreMeta || !raw.listByLifecycle || !raw.sessionsDir) {
      return null;
    }
    const restoreMeta = raw.restoreMeta.bind(raw);
    const listByLifecycle = raw.listByLifecycle.bind(raw);
    this.archiveSvc = new SessionArchiveService({
      // 会话目录跟注入 store 走（评审 major-6：写死 OCTOPI_HOME/sessions 会对别处 store 错靶）
      sessionsDir: raw.sessionsDir,
      archivesDir: join(home, 'archives'),
      store: {
        // 写口走投影门面：delete 含 hooks.remove 投影摘除、save 写后补投影（恢复重建复用同一挂点）
        load: (id) => this.store.load(id),
        save: (id, data) => this.store.save(id, data),
        delete: (id, options) => this.store.delete(id, options),
        restoreMeta,
        listByLifecycle,
      },
      schedules: {
        snapshotForArchive: (id) => this.sessionSchedules?.snapshotForArchive(id) ?? [],
        purgeSession: (id) => this.sessionSchedules?.purgeSession(id) ?? 0,
        restoreForArchive: (rows) => {
          this.sessionSchedules?.restoreForArchive(rows as never[]);
        },
      },
      knowledge: {
        purgeSessionSources: async (sessionId, sourceIds, agentId) => {
          // 失败不回滚封存（knowledge service 不可用不应阻断删除）；doctor 扫描兜底，审计留痕
          for (const sourceId of sourceIds) {
            try {
              await this.removeKnowledgeSource(sourceId);
            } catch (err) {
              console.warn(
                `[Gateway] purge knowledge source failed (${sourceId}): ${err instanceof Error ? err.message : String(err)}`,
              );
            }
          }
          if (agentId) {
            try {
              // 走统一入口：agent 归属域断言 + 残行补偿（§9.1-15 收口同规则）
              await this.clearKnowledgeSessionVisibility(agentId, sessionId);
            } catch (err) {
              console.warn(
                `[Gateway] clear knowledge session visibility failed (${sessionId}): ${err instanceof Error ? err.message : String(err)}`,
              );
            }
          }
        },
        restoreSessionSources: async (sessionId, sources) => {
          // 恢复后重登记可检索附件源（封存时旧源已 purge，注册新源并回写 manifest 的
          // searchableSourceId）。单附件失败不阻断恢复，逐条进 warnings 显式降级
          const warnings: string[] = [];
          const svc = await this.getAttachmentService();
          const byPath = new Map(svc.list(sessionId).map((i) => [i.path, i]));
          for (const s of sources) {
            const item = s.attachmentFile ? byPath.get(s.attachmentFile) : undefined;
            if (!item) {
              warnings.push(
                `archive: ${sessionId} attachment ${s.attachmentFile ?? s.sourceId} missing after restore; searchable source not re-registered`,
              );
              continue;
            }
            try {
              await this.makeAttachmentSearchable(sessionId, item.id);
            } catch (err) {
              warnings.push(
                `archive: ${sessionId} re-register searchable source for ${item.name} failed: ${err instanceof Error ? err.message : String(err)}`,
              );
            }
          }
          return warnings;
        },
      },
      wireDumpDir:
        this.config.observability?.llmRequestDump?.dir ??
        join(home, 'logs', 'llm-requests'),
      includeLlmDumps: this.config.archives?.includeLlmDumps === true,
      ...(this.config.archives?.trashRetentionDays !== undefined
        ? { trashRetentionDays: this.config.archives.trashRetentionDays }
        : {}),
      ...(this.config.archives?.autoArchive !== undefined
        ? { autoArchive: this.config.archives.autoArchive }
        : {}),
    });
    return this.archiveSvc;
  }

  /**
   * 旧月度冷备 → bundle 一次性迁移（§8；幂等：已在册/热库同 id 跳过，全转后删旧文件）。
   * 两阶段：先整批落热库（spawnBy 组关系自然恢复），再逐条走 sealSessionGroup
   * （关账 + spawnBy 级联 + 广播，与自动冷归档同一条组级通道）。旧文件任何一条
   * 未转成（坏行/热库撞 id/封存失败）都保留原文件，交 doctor 收尾——删源只发生在
   * 「该文件全部条目已入册」之后。
   */
  async migrateLegacyMonthlyArchives(): Promise<{
    converted: string[];
    skipped: string[];
    filesRemoved: string[];
    warnings: string[];
  }> {
    const { findLegacyMonthlyFiles, readLegacyMonthlyEntries } = await import(
      '@octopi-agent/engine/integration/storage/archives/migration.js'
    );
    const archivesDir = join(getOctopiHome(), 'archives');
    const files = await findLegacyMonthlyFiles(archivesDir);
    const converted: string[] = [];
    const skipped: string[] = [];
    const filesRemoved: string[] = [];
    const warnings: string[] = [];
    if (files.length === 0) return { converted, skipped, filesRemoved, warnings };
    await this.ensureStore();
    const svc = this.getArchiveService();
    if (!svc) {
      warnings.push('archive: legacy migration skipped (session store lacks relocate support)');
      return { converted, skipped, filesRemoved, warnings };
    }
    const already = new Set(svc.list().map((e) => e.sessionId));

    // 阶段 1：整批落热库（热库撞 id 绝不覆盖——MAJ-6 同源原则；坏行计数随文件记账）
    const pending: string[] = [];
    const perFile: Array<{ file: string; ids: string[]; unreadable: number; failed: boolean }> = [];
    for (const file of files) {
      const record = { file, ids: [] as string[], unreadable: 0, failed: false };
      perFile.push(record);
      let parsed;
      try {
        parsed = await readLegacyMonthlyEntries(file);
      } catch (err) {
        warnings.push(
          `archive: legacy file ${file} unreadable, kept: ${err instanceof Error ? err.message : String(err)}`,
        );
        record.failed = true;
        continue;
      }
      record.unreadable = parsed.unreadable;
      if (parsed.unreadable > 0) {
        // 坏行只存在于源文件：显式告警 + 不删源（删了即丢）
        warnings.push(
          `archive: legacy file ${file} has ${parsed.unreadable} unreadable line(s); source kept`,
        );
      }
      for (const entry of parsed.entries) {
        record.ids.push(entry.sessionId);
        if (already.has(entry.sessionId)) {
          skipped.push(entry.sessionId);
          continue;
        }
        try {
          const hot = await this.store.load(entry.sessionId);
          if (hot) {
            warnings.push(`archive: legacy entry ${entry.sessionId} skipped (hot session with same id exists)`);
            record.failed = true;
            continue;
          }
          await this.store.save(entry.sessionId, entry.data);
          pending.push(entry.sessionId);
        } catch (err) {
          warnings.push(
            `archive: legacy entry ${entry.sessionId} conversion failed: ${err instanceof Error ? err.message : String(err)}`,
          );
          record.failed = true;
        }
      }
    }

    // 阶段 2：逐条组级封存（组内成员随组入册，already 记账防重复）
    for (const id of pending) {
      if (already.has(id)) continue;
      try {
        const result = await this.sealSessionGroup(id, { state: 'archived', sealedBy: 'auto' });
        for (const s of result.sealed) {
          already.add(s.sessionId);
          converted.push(s.sessionId);
        }
      } catch (err) {
        warnings.push(
          `archive: legacy entry ${id} seal failed: ${err instanceof Error ? err.message : String(err)}`,
        );
      }
    }

    // 阶段 3：删源判定（全部条目入册 且 无坏行 且 无失败）
    for (const record of perFile) {
      const allSealed = record.ids.every((id) => already.has(id));
      if (!record.failed && record.unreadable === 0 && allSealed) {
        await rm(record.file, { force: true });
        filesRemoved.push(record.file);
      }
    }
    return { converted, skipped, filesRemoved, warnings };
  }

  /** 封存保留任务：启动对账 + 槽位触发的到期清除/自动冷归档（每日 04:30 本地，幂等可补跑） */
  private startArchiveRetention(): void {
    if (this.archiveRetentionTimer) return;
    const svc = this.getArchiveService();
    if (!svc) {
      console.warn(
        '[Gateway] archive subsystem disabled: session store lacks relocate support (trash/auto-archive unavailable)',
      );
      return;
    }
    void svc
      .reconcile()
      .then((report) => {
        for (const w of report.warnings) console.warn(`[Gateway] archive reconcile: ${w}`);
      })
      .catch((err: unknown) =>
        console.warn(
          `[Gateway] archive reconcile failed: ${err instanceof Error ? err.message : String(err)}`,
        ),
      )
      // reconcile 先结清未就绪行，再做槽位补跑（§7 顺序）；任务体幂等，
      // reconcile 失败也照跑（purge 组守卫只接受 ready，不会误伤未就绪行）
      .finally(() => this.runArchiveRetentionIfDue());
    this.scheduleArchiveRetention();
  }

  /** 槽位判定后跑一轮保留任务；成功后落盘 retention.lastRun（同槽重复启动跳过、跨槽漏跑补跑） */
  private runArchiveRetentionIfDue(): void {
    const svc = this.getArchiveService();
    if (!svc) return;
    const raw = svc.getMeta('retention.lastRun');
    const parsed = raw === null ? NaN : Number(raw);
    const lastRun = Number.isFinite(parsed) ? parsed : null;
    if (!shouldRunRetention(lastRun, Date.now())) return;
    void this.runArchiveRetention()
      .then(() => {
        // 只在跑完后落盘：中途失败不记槽，下次启动/触发补跑（任务幂等，重复无副作用）
        this.getArchiveService()?.setMeta('retention.lastRun', String(Date.now()));
      })
      .catch((err: unknown) =>
        console.warn(
          `[Gateway] archive retention run failed: ${err instanceof Error ? err.message : String(err)}`,
        ),
      );
  }

  /** 每日槽位对齐的触发链（setTimeout 到点重排，不累积 interval 漂移） */
  private scheduleArchiveRetention(): void {
    const delay = Math.max(nextRetentionRunAt(Date.now()) - Date.now(), 1_000);
    this.archiveRetentionTimer = setTimeout(() => {
      this.runArchiveRetentionIfDue();
      this.scheduleArchiveRetention();
    }, delay);
    this.archiveRetentionTimer.unref?.();
  }

  /**
   * 跑一轮保留任务（到期 purge + 自动冷归档；在跑 run 的会话跳过自动封存）。
   * 幂等可补跑；正常由 04:30 槽位调度驱动，公开供运维/测试直调。
   */
  async runArchiveRetention(): Promise<void> {
    try {
      await this.ensureStore();
      const svc = this.getArchiveService();
      if (!svc) return;
      const report = await svc.runRetention(undefined, (id) =>
        this.runtime.hasActiveRunForSession(id),
      );
      // 自动冷归档走组级封存（关账 + spawnBy 级联 + 广播）；服务只提名候选（评审 major-3）
      const sealed = new Set<string>(svc.list().map((e) => e.sessionId));
      for (const id of report.autoArchiveCandidates) {
        if (sealed.has(id)) continue; // 已在册 / 已随组封存（级联组成员整组记账）
        try {
          const result = await this.sealSessionGroup(id, { state: 'archived', sealedBy: 'auto' });
          for (const s of result.sealed) sealed.add(s.sessionId);
        } catch (err) {
          console.warn(
            `[Gateway] auto-archive ${id} skipped: ${err instanceof Error ? err.message : String(err)}`,
          );
        }
      }
      for (const w of report.warnings) console.warn(`[Gateway] archive retention: ${w}`);
    } catch (err) {
      console.warn(
        `[Gateway] archive retention failed: ${err instanceof Error ? err.message : String(err)}`,
      );
    }
  }

  async stop(): Promise<void> {
    if (!this.started || this.stopping) return;
    this.stopping = true;
    this.started = false;
    // 先停脉搏调度（不再向 run 实例发脉搏），再停执行面
    this.pulseScheduler?.stop();
    // 插话回复捕获清扫（MIN-2）：pending/armed timer 收掉，防残留活 timer
    this.clearAllContinuationListeners();
    try {
      await this.stopLifecycle();
    } finally {
      this.stopping = false;
    }
  }

  private async stopLifecycle(): Promise<void> {
    await this.pluginManager.getHookPort().observe('gateway_stop', {
      sessionId: 'system', agentId: 'host', phase: 'stopping',
    });
    this.cancelAllPendingHitl();
    this.gitStatusCache.clear();
    this.gitStatusInflight.clear();
    this.clientTools.stopVisibilityRefresh();
    this.sessionSchedules?.dispose();
    this.sessionSchedules = undefined;
    this.jobService?.dispose();
    this.jobService = undefined;
    this._usageStore?.close();
    this._usageStore = undefined;
    this.registry?.close();
    this.registry = undefined;
    // 委派运行时持有送达回执订阅（常驻 gatewayBus）：停机回收 + 清缓存，
    // 允许下次 start/接线重建（否则重复创建会累积订阅闭包）
    this.delegationRuntime?.dispose();
    this.delegationRuntime = undefined;
    this.delegationRuntimePromise = undefined;
    // 进程退出：按 onClose 收掉所有残留 turn undo（缺省 commit）
    try {
      const { resolveSessionUndoOnClose, resolveSessionUndoPaths } = await import(
        '@octopi-agent/engine'
      );
      const { getOctopiHome } = await import('@octopi-agent/engine/paths.js');
      const { join } = await import('node:path');
      const { readdir, stat } = await import('node:fs/promises');
      const sessionsDir = join(getOctopiHome(), 'sessions');
      const onClose =
        (this.config.effectPolicy?.onClose as 'commit' | 'discard' | undefined) ?? 'commit';
      const names = await readdir(sessionsDir).catch(() => [] as string[]);
      for (const name of names) {
        const undoRoot = join(sessionsDir, name, 'undo');
        try {
          await stat(undoRoot);
        } catch {
          continue;
        }
        const memRestorer = await this.store
          .load(name)
          .then((s) => this.memoryRestorers.get(s?.primaryAgentId ?? s?.agentId ?? ''))
          .catch(() => undefined);
        await resolveSessionUndoOnClose({
          sessionsDir,
          sessionId: name,
          onClose,
          memoryRestorer: memRestorer,
          // 本进程收尾只收残留；他人活跃进程（并行 daemon / 正在跑的测试）的 undo 不许动
          skipLiveForeign: true,
        }).catch(() => undefined);
      }
    } catch {
      // stop 路径 fail-open，不阻断关闭
    }

    console.log('[Gateway] Stopping...');
    // 先断 SSE，再关 Knowledge Service（server.close 会等长连接排空）
    try {
      this.knowledgeProgressForward?.();
      this.knowledgeProgressForward = undefined;
      const kn = await this.knowledgeRuntimePromise?.catch(
        () => null as import('./knowledge-runtime.js').GatewayKnowledgeRuntime | null,
      );
      this.knowledgeRuntimePromise = undefined;
      this.knowledgeRuntimeRef = undefined;
      this.knowledgeBootState = 'idle';
      if (kn) {
        await kn.stop();
      }
    } catch (kStopErr) {
      console.warn(
        `[Gateway] knowledge stop failed: ${kStopErr instanceof Error ? kStopErr.message : String(kStopErr)}`,
      );
    }
    for (const [name, adapter] of [...this.channels].reverse()) {
      if (!this.activeChannels.delete(adapter)) continue;
      console.log(`[Gateway] Stopping channel: ${name}`);
      try {
        await adapter.stop();
      } catch (error) {
        this.issueRegistry.report({
          id: `other:channel.stop.failed:${name}`,
          domain: 'other',
          code: 'channel.stop.failed',
          severity: 'error',
          title: `Channel ${name} failed to stop`,
          detail: error instanceof Error ? error.message : String(error),
        });
      }
    }

    // F7：停机先撤销在途客户端工具腿并清表——否则 WS 已断的 pending promise 挂到 TTL、
    // 表项永不清算（本 diff 新增的在途状态，生命周期须随停机闭环）。先撤腿再停 backend，
    // 结算回执（clientToolResult）赶在通道关闭前发出。
    for (const abort of this.clientToolAborts.values()) {
      abort.abort(new Error('gateway stopping'));
    }
    this.clientToolAborts.clear();
    // 释放 Runner 后台 timer（BackfillTrigger / HealthProbe / SubsystemRuntime）+ 退役回收。
    // await 到位（m8）：否则 gateway 先退、boot/子进程清理与进程退出竞态
    try {
      for (const entry of this.fleet.list()) {
        this.fleet.unregister(entry.record.instanceId);
        await entry.backend.stop().catch((err: unknown) => {
          console.warn(
            `[Gateway] stop of "${entry.record.instanceId}" failed: ${err instanceof Error ? err.message : String(err)}`,
          );
        });
      }
      this.runBackend = undefined;
    } catch {
      // stop 路径 fail-open，不阻断关闭
    }

    // 释放 provider transport（keep-alive dispatcher 的连接池）；
    // 经 Promise 桥接，dispose 的同步/异步异常都落进 catch，不阻断关闭
    for (const provider of this.providers.values()) {
      try {
        await Promise.resolve().then(() => provider.dispose?.());
      } catch {
        // stop 路径 fail-open，不阻断关闭
      }
    }
    this.providers.clear();
    for (const provider of this.retiredProviders.splice(0)) {
      try {
        await Promise.resolve().then(() => provider.dispose?.());
      } catch {
        // stop 路径 fail-open，不阻断关闭
      }
    }

    await this.runtime.stop();
    await this.pluginServices.stop(this.pluginManager.getServices());
    console.log('[Gateway] Stopped.');
  }

  // ================================================================
  // 注册接口
  // ================================================================

  registerAgent(agent: AgentDefinition): void {
    this.agents.set(agent.id, agent);
    console.log(`[Gateway] Registered agent: ${agent.id}`);
  }

  // ================================================================
  // 配置热应用（arch/config-hot-reload.md §3）
  // ================================================================

  /**
   * 下线 agent：摘注册表 + 摘 runtime dispatcher（触发不再派发）+ 退役构建缓存
   * （home/persona 文件态保留；在跑 run 跑完自然结束）
   *
   * @param agentId - 要摘除的 agent id
   */
  removeAgent(agentId: string): void {
    this.agents.delete(agentId);
    this.runtime.unregisterAgent(agentId);
    void this.getRunBackend()
      .control({ type: 'retireAgent', agentId })
      .catch((err: unknown) => {
        console.error('[Gateway] retire agent failed:', err);
      });
  }

  /**
   * 取注册表条目（配置热应用 persona 归属解析用）
   *
   * @param agentId - agent id
   * @returns AgentDefinition；未注册返回 undefined
   */
  getAgentDefinition(agentId: string): AgentDefinition | undefined {
    return this.agents.get(agentId);
  }

  /**
   * 全量重置配置面运行时（回滚用）：providers / agents / levels 换成给定集合。
   * 退役的 agent 构建走 retireRunner（in-flight 跑完再 dispose）。
   *
   * @param providers - provider 实例 + raw 配置（影子同步）
   * @param agentDefs - agent 定义全集（调用方随后 registerAgent + invalidate）
   * @param levels - level 映射（undefined = 清空）
   */
  resetRuntimeConfig(
    providers: Array<{ name: string; config: Record<string, unknown>; instance: ModelProvider }>,
    agentDefs: AgentDefinition[],
    levels: Record<string, { primary: string; fallback?: string[] }> | undefined,
  ): void {
    // 位移实例必须退役（与 replaceProvider/removeProvider 同语义）：
    // 裸删/裸覆盖会让旧实例既不 dispose 也不进退役窗口（资源泄漏）
    for (const name of [...this.providers.keys()]) {
      const existing = this.providers.get(name);
      const replacement = providers.find((p) => p.name === name);
      if (existing && (!replacement || replacement.instance !== existing)) {
        this.retireProvider(existing);
      }
      if (!replacement) this.providers.delete(name);
    }
    for (const p of providers) {
      this.providers.set(p.name, p.instance);
      if (this.config.modelProviders) {
        this.config.modelProviders[p.name] = p.config as unknown as import('@octopi-agent/engine/config.js').ModelProviderConfig;
      }
    }
    // 影子同步清理（#5）：移除不在回滚集合中的 provider 影子（防幽灵模型进目录）
    if (this.config.modelProviders) {
      for (const name of Object.keys(this.config.modelProviders)) {
        if (!providers.some((p) => p.name === name)) delete this.config.modelProviders[name];
      }
    }
    for (const id of [...this.agents.keys()]) {
      if (!agentDefs.some((d) => d.id === id)) this.removeAgent(id);
    }
    this.setModelLevels(levels);
    console.log(`[Gateway] Runtime config reset: ${providers.length} providers, ${agentDefs.length} agents`);
  }

  /**
   * 热失效 agent 构建缓存（L1）：**立即重建并覆盖注册**（runtime.registerAgent 为 upsert，
   * 不摘除 → Schedule/触发派发零窗口，不丢排队触发）；在跑 run 用旧构建跑完（旧 runner
   * 的 dispatcher 已被覆盖，in-flight 流仍由旧 runner 服务）。
   *
   * @param agentId - 失效的 agent id
   */
  async invalidateAgentBuild(agentId: string): Promise<void> {
    // 热重建归 run 节点（reloadAgent = 退役旧体 + 重建 + 重挂；并发单飞在 RunHost.ensureMounted）。
    // 执行腿是稳定 remote dispatcher（按 agentId 现查路由）：无需重注册，零窗口不变。
    const def = this.agents.get(agentId);
    if (!def) return;
    try {
      const res = await this.getRunBackend().control({
        type: 'reloadAgent',
        agentId,
        definition: def as unknown as Record<string, unknown>,
      });
      if (!res.ok) throw new Error(res.error.message);
      console.log(`[Gateway] Rebuilt agent after config change: ${agentId}`);
    } catch (err) {
      // 构建失败降级（#6 fail-honest）：注册表仍保留新 def，缓存留空由下一条消息
      // 惰性重建——绝不让回滚/批量热更循环中途断裂（否则运行时半更新）。
      console.warn(`[Gateway] eager rebuild failed for "${agentId}"（下次消息惰性重建）: ${String(err)}`);
    }
  }

  /** 热失效全部 agent 构建（level 路由变更等影响面难精确枚举时） */
  async invalidateAllAgentBuilds(): Promise<void> {
    for (const agentId of this.agents.keys()) {
      await this.invalidateAgentBuild(agentId);
    }
  }

  /**
   * console 受控写署名确认（ops P2 §8.4「WebUI 署名通道」）：config-apply 写盘成功后
   * 重新锚定安全指纹——console API 是带鉴权的宿主管理面，等价于人工重启的署名动作。
   * 边界：绕过 console API 直改配置文件仍判漂移（拒新 run 不变）。
   *
   * P0b：run 实例子进程持独立守卫（boot 纯数据无法携带方法），本方法重锚后
   * 经 `reattestSecurity` control op 同步子进程（service-topology §7.3）。
   *
   * @returns 旧→新指纹与变化字段；宿主未接线守卫时 undefined
   */
  reattestSecurityConfig(options: {
    /** 写后原文 hash（防 TOCTOU） */
    expectHash: string;
    /** 本次写声明允许变化的顶层安全字段（防白洗） */
    allowedChanged: string[];
  }):
    | { previousFingerprint: string; fingerprint: string; changed: string[] }
    | undefined {
    const guard = this.config.securityIntegrity;
    if (!guard?.reattest) return undefined;
    const result = guard.reattest(options);
    console.log(
      `[Gateway] Security config re-attested via console apply（changed: ${result.changed.join(', ') || '无'}，${result.previousFingerprint.slice(0, 8)} → ${result.fingerprint.slice(0, 8)}）`,
    );
    // 漂移处置编排（P1-3，service-topology-p1.md §5；Q2=(a) 优先 reattest 重锚定，
    // 失败实例滚动替换）：fleet 形态走 FleetOps.remediateDrift；单实例形态退化为
    // 直接 control 同步。任一失败降级 warning（gateway 已锚；子进程维持漂移拒 run，
    // 与 config-apply 署名失败同 fail-closed 语义，重启采纳盘上配置兜底）。
    const reattestOp = {
      type: 'reattestSecurity' as const,
      expectHash: options.expectHash,
      allowedChanged: options.allowedChanged,
    };
    const fleetOps = this.fleetOps;
    if (fleetOps) {
      void fleetOps
        .remediateDrift(reattestOp)
        .then((res) => {
          if (res.failed.length > 0) {
            console.warn(
              `[Gateway] drift remediation incomplete（失败实例保持漂移态，新 run 仍拒直至替换/重启）: ${res.failed.join('; ')}`,
            );
          } else if (res.replaced.length > 0) {
            console.log(
              `[Gateway] drift remediated（重锚定 ${res.reattested.length} 实例，滚动替换 ${res.replaced.join(', ')}）`,
            );
          }
        })
        .catch((err: unknown) => {
          console.warn(
            `[Gateway] run-instance security re-attest failed（子进程守卫保持漂移，新 run 仍拒直至重启）: ${err instanceof Error ? err.message : String(err)}`,
          );
        });
    } else if (this.runBackend) {
      void this.runBackend
        .control(reattestOp)
        .then((res) => {
          if (!res.ok) {
            console.warn(
              `[Gateway] run-instance security re-attest failed（子进程守卫保持漂移，新 run 仍拒直至重启）: ${res.error.message}`,
            );
          }
        })
        .catch((err: unknown) => {
          console.warn(
            `[Gateway] run-instance security re-attest failed（子进程守卫保持漂移，新 run 仍拒直至重启）: ${err instanceof Error ? err.message : String(err)}`,
          );
        });
    }
    return result;
  }

  /**
   * 热替换 provider（L2）：注册表替换 + 影子同步 + 失效引用它的 agent 构建。
   *
   * @param provider - 新 provider 实例（同名替换）
   * @param providerConfig - 对应 raw 配置片段（同步 GatewayConfig 影子，供后续 build 用）
   * @param referencedAgentIds - 引用该 provider 的 agent id（调用方经 findProviderReferences 计算）
   */
  async replaceProvider(
    provider: ModelProvider,
    providerConfig: Record<string, unknown>,
    referencedAgentIds: string[],
  ): Promise<void> {
    const previous = this.providers.get(provider.name);
    this.providers.set(provider.name, provider);
    if (previous && previous !== provider) this.retireProvider(previous);
    if (this.config.modelProviders) {
      this.config.modelProviders[provider.name] =
        providerConfig as unknown as import('@octopi-agent/engine/config.js').ModelProviderConfig;
    }
    for (const agentId of referencedAgentIds) {
      await this.invalidateAgentBuild(agentId);
    }
    console.log(`[Gateway] Hot-replaced provider: ${provider.name}`);
  }

  /**
   * 热删除 provider（L2）：注册表/影子摘除 + 失效引用它的 agent 构建。
   * 引用完整性（拒绝删除）由调用方经 findProviderReferences 把关。
   *
   * @param name - provider 名
   * @param referencedAgentIds - 引用该 provider 的 agent id
   */
  async removeProvider(name: string, referencedAgentIds: string[]): Promise<void> {
    const previous = this.providers.get(name);
    this.providers.delete(name);
    if (previous) this.retireProvider(previous);
    if (this.config.modelProviders) {
      delete this.config.modelProviders[name];
    }
    for (const agentId of referencedAgentIds) {
      await this.invalidateAgentBuild(agentId);
    }
    console.log(`[Gateway] Hot-removed provider: ${name}`);
  }


  /**
   * 渠道实例体检（管理面「体检」按钮）：调用适配器 `check()` 活探针。
   * 未注册实例 / 无 check 能力如实回报（不装懂）。
   *
   * @param name - 渠道实例名（channels[].name）
   * @returns 探针结果（state 取适配器口径；未注册=not_active，无能力=not_supported）
   */
  async checkChannelInstance(
    name: string,
  ): Promise<{ name: string; state: string; detail?: string }> {
    const adapter = this.channels.get(name);
    if (!adapter) {
      return {
        name,
        state: 'not_active',
        detail: 'channel adapter not registered (saved instances activate after restart)',
      };
    }
    if (typeof adapter.check !== 'function') {
      return { name, state: 'not_supported', detail: 'this channel adapter has no active probe (check())' };
    }
    const status = await adapter.check();
    return { name, state: status.state, ...(status.detail ? { detail: status.detail } : {}) };
  }

  registerChannel(adapter: ChannelAdapter, options?: { tenantId?: string }): void {
    if (this.channels.has(adapter.name)) {
      throw new Error(
        `Channel "${adapter.name}" is already registered — one adapter per channel instance name (channels[].name, or the plugin id when unnamed); rename the instance or remove the duplicate channels[] entry`,
      );
    }
    this.channels.set(adapter.name, adapter);
    // bot 凭证归属锚（arch/multi-tenancy.md §9 Q11=a）：渠道 label → 租户；
    // 消息进入先按此定租户，再查 bindings 表路由。缺省 DEFAULT_TENANT_ID（存量域）。
    this.channelTenants.set(adapter.name, (options?.tenantId ?? DEFAULT_TENANT_ID) as TenantId);
    // 检测是否支持流式广播
    if ('broadcastEvent' in adapter && typeof adapter.broadcastEvent === 'function') {
      this.streamingAdapters.push(adapter as StreamingChannelAdapter);
    }
    // 注册中止回调
    if ('onAbort' in adapter) {
      (adapter as any).onAbort = (sessionId: string) => this.abortSession(sessionId);
    }
    // 注册欢迎消息扩展（agent 信息 + 命令目录 + open issues）。
    // 未认证枚举收口（§9.1）：扩展随 auth_ok 按连接身份下发——宿主面全量；
    // 租户身份收窄为可见集。可见性与 canSubscribe 同口径（ws-identity-hooks 单源语义）：
    // registry agent 走 listAgents（private=仅 owner / tenant=租户共享）；config agent
    // （registry 无记录）= DEFAULT 域资产，仅 DEFAULT 租户身份可见。
    // 收窄范围钉死（评审 m5）：agents 过滤见上；commands=命令面板（纯 UI 亲和项，
    // 不含宿主状态）对全部身份下发；issues=宿主运维面（provider/配置问题清单）
    // 只对宿主面/平台 admin 下发，租户身份置空。
    if ('onWelcome' in adapter) {
      (adapter as any).onWelcome = (identity?: import('../protocols/http.js').RegistryIdentity) => {
        type AgentKey = import('@octopi-agent/engine/harness/governance/registry/types.js').AgentId;
        type UserKey = import('@octopi-agent/engine/harness/governance/registry/types.js').UserId;
        let visibleIds: Set<string> | null = null;
        if (identity && !identity.isPlatformAdmin) {
          visibleIds = new Set(
            this.registry
              ?.listAgents({
                tenantId: identity.tenantId as TenantId,
                viewerUserId: identity.userId as UserKey,
              })
              .map((a) => a.agentId as string) ?? [],
          );
        }
        const agents = Array.from(this.agents.entries())
          .filter(([id]) => {
            if (!visibleIds) return true;
            const record = this.registry?.getAgent(id as AgentKey);
            // config agent（registry 无记录）= DEFAULT 域资产（canSubscribe 同口径）
            return record ? visibleIds.has(id) : identity!.tenantId === DEFAULT_TENANT_ID;
          })
          .map(([id, agent]) => ({
            id,
            model: agent.model,
          }));
        return {
          agents,
          commands: this.getCommandCatalog(),
          issues: visibleIds ? [] : this.listSystemIssues('open'),
        };
      };
    }
    console.log(`[Gateway] Registered channel: ${adapter.name}`);
  }

  /**
   * 设置渠道 label 的 bot 归属锚（builtin 双 label 场景：HttpChannelAdapter 同时出
   * `http`/`ws` 两种消息 label，锚须逐 label 补齐）。
   *
   * @param label - 消息 label（ChannelMessage.channel）
   * @param tenantId - 归属租户 id
   */
  setChannelTenant(label: string, tenantId: string): void {
    this.channelTenants.set(label, tenantId as TenantId);
  }

  registerTool(tool: RegisteredTool, agentId?: string): void {
    const name = tool.definition.name;
    // Dedupe by name: last explicit registration wins in the gateway list;
    // ToolBus still refuses silent replace when building agents unless toolReplace.
    const idx = this.tools.findIndex((t) => t.definition.name === name);
    if (idx >= 0) {
      console.warn(`[Gateway] tool "${name}" replaced in global list`);
      this.tools[idx] = tool;
    } else {
      this.tools.push(tool);
    }
  }

  /**
   * 撤销「已验收但从未装机」的 provider 实例（config-apply 预构建后中止）：
   * 移除其实例登记并复活被它顶替的在役实例，保持「live = 宿主路由」不变量。
   *
   * @param instance - 预构建后被丢弃的实例
   */
  discardProviderInstance(instance: object): void {
    this.pluginManager.discardInstance(instance);
  }

  /**
   * manifest `secretOptions` 声明的插件旋钮键（config 回显脱敏用）。
   *
   * @param kind - 贡献种类（provider / channel）
   * @param ref - 贡献 id（非插件贡献或未声明时返回空）
   */
  getPluginSecretOptions(kind: 'provider' | 'channel', ref: string): string[] | null {
    return this.pluginManager.getContributionSecretOptions(kind, ref);
  }

  /**
   * 渠道 options 写路径校验（schema 三消费②）：贡献 manifest configSchema
   * fail-loud；未知贡献/空壳 schema 放行。
   *
   * @param plugin - 渠道贡献 id
   * @param options - 待写入 options
   * @throws schema 违例
   */
  validateChannelOptions(plugin: string, options: Record<string, unknown>): void {
    this.pluginManager.validateContributionOptions(plugin, options);
  }

  /** 贡献 configSchema（表单渲染数据源；未知贡献 = null → 前端降级 JSON 表单） */
  getPluginConfigSchema(kind: 'provider' | 'channel', ref: string): JsonSchema | null {
    return this.pluginManager.getContributionConfigSchema(kind, ref);
  }

  registerProvider(provider: ModelProvider): void {
    // 本收口不退役旧实例：热更走 replaceProvider/removeProvider（那里的旧实例进
    // retireProvider() 延迟窗口回收），进程级收口由 stop() 兜底。
    if (this.providers.has(provider.name)) {
      console.warn(`[Gateway] provider "${provider.name}" replaced without retirement (hot-replace should use replaceProvider)`);
    }
    this.providers.set(provider.name, provider);
    console.log(`[Gateway] Registered provider: ${provider.name}`);
  }

  /** 插件 Provider 工厂解析（models.providers[].plugin → 命名贡献）。 */
  resolvePluginProviderFactory(ref: string): PluginProviderRecord | undefined {
    return this.pluginManager.resolveProviderFactory(ref);
  }

  /**
   * provider 是否经适配插件路由（models.providers[].plugin 非空）。
   *
   * @param providerName - provider 配置名
   * @returns true = 档位映射受插件契约保证
   */
  private isPluginProvider(providerName: string): boolean {
    return this.config.modelProviders?.[providerName]?.plugin !== undefined;
  }

  /** 插件 Channel 工厂解析（channels[].plugin → 命名贡献）。 */
  resolvePluginChannelFactory(ref: string): PluginChannelRecord | undefined {
    return this.pluginManager.resolveChannelFactory(ref);
  }

  /**
   * 插件发现（幂等）。provider 创建等启动早期步骤可提前调用；
   * start() 内部亦会调用，重复调用安全。
   */
  async discoverPlugins(): Promise<void> {
    if (this.pluginsDiscovered) return;
    try {
      const loaded = await this.pluginManager.discover();
      this.pluginsDiscovered = true;
      console.log(
        loaded.length > 0
          ? `[Gateway] plugins loaded: ${loaded.map((p) => p.id).join(', ')}`
          : '[Gateway] plugins loaded: (none)',
      );
      for (const diagnostic of this.pluginManager.getDiagnostics()) {
        if (diagnostic.status === 'registered') continue;
        console.warn(
          `[Gateway] plugin ${diagnostic.id} ${diagnostic.status} at ${diagnostic.stage}: ${diagnostic.reason}`,
        );
      }
    } catch (err) {
      // 吞掉发现期错误（单个插件坏包不阻断网关启动）；保留 warn 与插件名定位，
      // pluginsDiscovered 不置位，下次 start 可重试
      console.warn(
        `[Gateway] plugin discovery failed: ${err instanceof Error ? err.message : String(err)}`,
      );
    }
  }

  /** 退役 provider 的延迟回收窗口（毫秒）。语义是"给在跑 run 的宽限"，不是逐请求排空。 */
  private static readonly PROVIDER_RETIRE_DISPOSE_DELAY_MS = 30 * 60_000;

  /**
   * 退役 provider：固定宽限窗口后 dispose。ModelProvider 契约没有 in-flight 计数，
   * 因此这里是窗口语义（不是 drain 保证）；窗口内旧实例继续服务，窗口外强制回收并告警。
   * 进程级收口由 stop() 全量排空。
   */
  private retireProvider(provider: ModelProvider): void {
    // 逻辑退役即刻生效（路由已摘除）；dispose 宽限窗口是物理兜底
    this.pluginManager.retireInstance(provider);
    this.retiredProviders.push(provider);
    const timer = setTimeout(() => {
      const idx = this.retiredProviders.indexOf(provider);
      if (idx < 0) return;
      this.retiredProviders.splice(idx, 1);
      console.warn(`[Gateway] retired provider "${provider.name}" force-disposed after ${Gateway.PROVIDER_RETIRE_DISPOSE_DELAY_MS / 60_000}min grace window (runs still using it will be interrupted)`);
      Promise.resolve()
        .then(() => provider.dispose?.())
        .catch((err) => {
          // 退役回收 fail-open：dispose 失败不阻断热更；进程级收口由 stop() 兜底
          console.warn(`[Gateway] retired provider "${provider.name}" dispose failed:`, err);
        });
    }, Gateway.PROVIDER_RETIRE_DISPOSE_DELAY_MS);
    timer.unref?.();
  }

  on(listener: (event: AgentEvent) => void): void {
    this.listeners.push(listener);
  }

  getPluginManager(): PluginManager {
    return this.pluginManager;
  }

  private reportPluginServiceFailure(service: PluginServiceRecord, error: unknown): void {
    this.issueRegistry.report({
      id: `plugins:service.failed:${service.pluginId}:${service.serviceId}`,
      domain: 'plugins',
      code: 'plugin.service.failed',
      severity: 'error',
      title: `Plugin service ${service.pluginId}/${service.serviceId} failed`,
      detail: error instanceof Error ? error.message : String(error),
      refs: [{ label: `plugin: ${service.pluginId}`, pluginId: service.pluginId }],
    });
  }

  /**
   * 中止指定 session 的正在运行的 agent
   * 归属：Runtime 持有 AbortController；Gateway 转调（arch/agent-runtime.md §8.1）
   */
  abortSession(sessionId: string): void {
    this.cancelPendingQuestions(sessionId);
    this.cancelPendingApprovals(sessionId);
    this.clearHitlSessionCache(sessionId);
    this.clientTools.cancelSessionCalls(sessionId, 'session aborted');
    for (const agentId of this.agents.keys()) {
      this.runtime.abort(agentId, sessionId);
    }
  }

  // ================================================================
  // Commands / System Issues（arch/slash-commands.md · arch/system-issues.md）
  // ================================================================

  getIssueRegistry(): IssueRegistry {
    return this.issueRegistry;
  }

  /**
   * doctor：扫描会话 undo 孤儿目录（崩溃残留）并登记 Issue。
   *
   * @returns 孤儿列表
   */
  async scanOrphanUndo(): Promise<Array<{
    sessionDirName: string;
    undoRoot: string;
    entries: number;
    hasMemory: boolean;
    hasNotReversed: boolean;
  }>> {
    const { scanOrphanSessionUndo, scanOrphanSessionTransform } = await import('@octopi-agent/engine');
    const { getOctopiHome } = await import('@octopi-agent/engine/paths.js');
    const { join } = await import('node:path');
    const sessionsDir = join(getOctopiHome(), 'sessions');
    const orphans = await scanOrphanSessionUndo(sessionsDir).catch(() => [] as never[]);
    if (orphans.length > 0) {
      const list = orphans
        .map((o) => `${o.sessionDirName}(${o.entries} entries)`)
        .join(', ');
      this.issueRegistry.report({
        id: 'orphan-session-undo',
        domain: 'other',
        code: 'undo_orphan_dirs',
        severity: 'warning',
        title: '发现残留 undo 目录',
        detail: `崩溃或异常退出后未清理的 turn undo：${list}。可对最后一轮执行编辑重发 discard，或手动删除 sessions/*/undo。`,
        refs: orphans.slice(0, 5).map((o) => ({ label: o.sessionDirName, path: o.undoRoot })),
        actions: [{ id: 'doctor', label: '重新扫描' }],
      });
    } else {
      this.issueRegistry.resolve('orphan-session-undo');
    }
    // F6：transform 账本孤儿（会话已删、账本残留——含用户内容的摘要正文）
    const orphanTransforms = await scanOrphanSessionTransform(sessionsDir).catch(() => [] as never[]);
    if (orphanTransforms.length > 0) {
      const list = orphanTransforms
        .map((o) => `${o.sessionDirName}(${o.ledgerFiles} ledgers/${o.blobFiles} blobs)`)
        .join(', ');
      this.issueRegistry.report({
        id: 'orphan-session-transform',
        domain: 'other',
        code: 'transform_orphan_dirs',
        severity: 'warning',
        title: '发现残留转换记录账本',
        detail: `会话已删除但转换记录仍在：${list}。含压缩摘要正文（用户内容派生），可手动删除 sessions/*/transform。`,
        refs: orphanTransforms.slice(0, 5).map((o) => ({ label: o.sessionDirName, path: o.transformRoot })),
        actions: [{ id: 'doctor', label: '重新扫描' }],
      });
    } else {
      this.issueRegistry.resolve('orphan-session-transform');
    }
    return orphans;
  }

  getCommandRouter(): CommandRouter {
    return this.commandRouter;
  }

  getCommandCatalog(): CommandCatalogItem[] {
    return this.commandRouter.listCatalog();
  }

  listSystemIssues(status?: SystemIssue['status']): SystemIssue[] {
    return this.issueRegistry.list(status ? { status } : undefined);
  }

  private createCommandRouter(): CommandRouter {
    const issueRegistry = this.issueRegistry;
    const host: BuiltinHost = {
      hasActiveRun: (sessionId, agentId) => this.runtime.hasActiveRun(agentId, sessionId),
      currentModel: (sessionId, agentId) => {
        // 同步路径仅能读缓存；完整值走 view（execute 入参）
        void agentId;
        void sessionId;
        return undefined;
      },
      listModels: () =>
        this.getModelCatalog().models.map((m) => ({
          id: `${m.provider}/${m.model}`,
          description: m.known ? m.source : undefined,
        })),
      listIssues: issuesFromRegistry(issueRegistry),
      listCatalogNames: () =>
        this.commandRouter.listDefinitions().map((d) => ({
          name: d.name,
          description: d.description,
          usage: d.usage,
          source: d.source,
        })),
    };

    const router = new CommandRouter({ issueRegistry });
    for (const def of createBuiltinCommands(host)) {
      router.register(def, 'builtin');
    }
    router.register(createClientCatalogCommand(), 'builtin:client');
    return router;
  }

  /** Skill command 桥接（启动 / buildAgent 发现 skill 后调用；冲突进 Issue） */
  registerSkillCommands(skills: import('@octopi-agent/engine/harness/extension/plugin-ecosystem/skills/types.js').SkillManager): void {
    const defs = skillCommandsFromManager(skills, (id) => skills.load(id));
    // ref = skillId：同 skill 重载 upsert；不同 skill 同 command 名可冲突
    for (const skill of skills.list()) {
      if (!skill.command) continue;
      const def = defs.find((d) => d.name === skill.command);
      if (def) {
        this.commandRouter.register(def, `skill:${skill.id}`);
      }
    }
  }

  /** 用户 commands/*.md（agent.home/commands） */
  registerUserCommands(agentId: string, directory: string): void {
    const loaded = loadUserCommandDefs(directory);
    for (const { definition, ref } of loaded) {
      this.commandRouter.register(definition, ref);
    }
    if (loaded.length) {
      console.log(
        `[Gateway] user commands for ${agentId}: ${loaded.map((x) => '/' + x.definition.name).join(', ')}`,
      );
    }
  }

  /**
   * 启动时注册各 agent 的 user/skill 命令。
   * 必须在命令裁决前完成——否则 /help 进 Loop 前看不到自定义命令。
   */
  async ensureCommandSources(): Promise<void> {
    if (this.commandSourcesReady) return;
    this.commandSourcesReady = true;
    for (const agent of this.agents.values()) {
      if (!agent.home) continue;
      // AgentDefinition 是宿主可编程注入的边界：`~` 在此展开（与 builder/config 同规），
      // 否则 join() 会在进程 cwd 下拼出字面 `~/…` 目录。
      const home = expandHomePath(agent.home.trim());
      try {
        this.registerUserCommands(agent.id, join(home, 'commands'));
      } catch (err) {
        console.warn(
          `[Gateway] user command load failed for agent "${agent.id}": ${err instanceof Error ? err.message : String(err)}`,
        );
      }
      const skillDir = agent.skillDirectory
        ? expandHomePath(agent.skillDirectory.trim())
        : join(home, 'skills');
      try {
        // 双层发现（与 run-assembly 同规）：共享层先扫、agent 层同名赢。
        // 不按存在性过滤（层角色恒定 [shared, agent]，缺失目录 discover 天然跳过）
        const { getOctopiHome, sharedSkillsDir } = await import('@octopi-agent/engine/paths.js');
        const sharedDir = sharedSkillsDir(getOctopiHome());
        const skillDirs = [sharedDir, skillDir].filter((d) => !!d);
        if (skillDirs.length > 0) {
          const { DefaultSkillManager } = await import(
            '@octopi-agent/engine/harness/extension/plugin-ecosystem/skills/manager.js'
          );
          // 准入闸门：未过审/停用技能的 command 不注册（设计 §6.2「审查通过后才注册」）
          const lifecycle = await this.skillLifecycleFor(agent.id);
          const skillManager = new DefaultSkillManager(undefined, {
            ...(agent.skills ? { only: agent.skills } : {}),
            ...(lifecycle ? { gate: lifecycle } : {}),
            // 消费期漂移锚定（§12.3）：/name 命令展开与 skill_read 共用同一守卫
            ...(lifecycle ? { loadGuard: lifecycle } : {}),
          });
          await skillManager.discover(skillDirs);
          this.registerSkillCommands(skillManager);
        }
      } catch (err) {
        console.warn(
          `[Gateway] skill command load failed for agent "${agent.id}": ${err instanceof Error ? err.message : String(err)}`,
        );
      }
    }
  }

  /** Plugin registerCommand → Router（plugin load 后调用） */
  registerPluginCommands(): void {
    for (const { definition: def, ref } of pluginCommandsFromManager(this.pluginManager)) {
      const r = this.commandRouter.register(def, ref);
      if (!r.ok) {
        this.issueRegistry.report({
          id: `commands:command.conflict:${def.name}`,
          domain: 'commands',
          code: 'command.conflict',
          severity: 'warning',
          title: `命令 /${def.name} 冲突`,
          detail: `plugin 命令注册冲突（${r.reason}）`,
          refs: [{ label: `plugin: ${ref}`, pluginId: ref }],
        });
      }
    }
  }

  private buildSessionReadView(sessionId: string, agentId: string): SessionReadView {
    return {
      sessionId,
      agentId,
      hasActiveRun: this.runtime.hasActiveRun(agentId, sessionId),
    };
  }

  /**
   * Authorize every Plugin SessionOp before applying any operation. Only the
   * effective manifest registry supplies grants; handler output supplies none.
   *
   * @param definition - Mounted Command returned by CommandRouter
   * @param executionSource - Host-assigned identity of the activated Router entry
   * @param ops - Operations returned by the handler
   * @param result - Mutable result sanitized on denial
   * @param principal - Host-supplied caller for the audit record
   * @param sessionId - Session that would receive the effects
   * @param agentId - Agent responsible for the command's Session
   * @returns Whether the entire operation batch may be applied
   */
  private async authorizePluginSessionOps(
    definition: CommandDefinition | undefined,
    executionSource: { source: string; ref: string } | undefined,
    ops: SessionOp[] | undefined,
    result: CommandResult,
    principal: PrincipalRef,
    sessionId: string,
    agentId: string,
  ): Promise<boolean> {
    if (definition?.source !== 'plugin') return true;
    // Only applySessionOps may mint this client-routing field after new_session.
    delete result.newSessionId;
    const pluginId = executionSource?.source === 'plugin' ? executionSource.ref : undefined;
    if (result.enterLoop || result.messages) {
      if (definition.kind !== 'prompt' || ops?.length) {
        delete result.enterLoop;
        delete result.messages;
      } else if (!result.enterLoop || !result.messages?.length) {
        delete result.enterLoop;
        delete result.messages;
      }
    }
    if (!ops?.length) return true;
    const declared = pluginId
      ? this.pluginManager.getCommandSessionOps(pluginId, definition.name)
      : undefined;
    const granted = new Set(declared ?? []);
    const deniedOps = [...new Set(ops.map((op) => op.op).filter((op) => !granted.has(op)))];
    if (declared && deniedOps.length === 0) return true;

    const requestedOps = ops.map((op) => op.op);
    delete result.sessionOps;
    delete result.enterLoop;
    delete result.messages;
    delete result.newSessionId;
    result.status = 'denied';
    result.display = {
      type: 'text',
      text: `命令 /${definition.name} 被 Host 拒绝：请求了未声明的 SessionOp（${deniedOps.join(', ') || requestedOps.join(', ')}）。本次未执行任何会话操作。`,
    };
    result.effects = [{
      kind: 'command_denied',
      summary: `Plugin ${pluginId ?? 'unknown'} /${definition.name}: ${requestedOps.join(', ')}`,
    }];
    try {
      await this.commandAudit.appendDenied({
        type: 'command_denied',
        at: Date.now(),
        sessionId,
        agentId,
        command: definition.name,
        source: 'plugin',
        pluginId: pluginId ?? 'unknown',
        principal,
        requestedOps,
        deniedOps,
        reason: declared ? 'undeclared_session_ops' : 'unregistered_contribution',
      });
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      // The operation is already denied; a missing audit sink must be a visible
      // durable-system failure, not a reason to apply the forbidden operation.
      console.error(`[Gateway] command_denied audit write failed: ${message}`);
      this.issueRegistry.report({
        id: 'commands:command.audit_failed',
        domain: 'commands',
        code: 'command.audit_failed',
        severity: 'error',
        title: 'Command 拒绝审计写入失败',
        detail: message,
        refs: [{ label: `plugin: ${pluginId ?? 'unknown'}`, pluginId }],
      });
    }
    return false;
  }

  private async applySessionOps(
    sessionId: string,
    agentId: string,
    ops: SessionOp[] | undefined,
    result: { newSessionId?: string; display?: { type: 'text' | 'markdown' | 'json'; text: string }; status?: string },
  ): Promise<{ ok: boolean; error?: string }> {
    if (!ops?.length) return { ok: true };
    for (const op of ops) {
      try {
        switch (op.op) {
          case 'abort_run':
            this.runtime.abort(agentId, sessionId);
            this.abortSession(sessionId);
            break;
          case 'new_session': {
            // 硬收敛：把当前会话标 recent 并带 sessionText，供补录触发（不阻塞切换）
            try {
              const old = await this.store.load(sessionId);
              if (old) {
                const sessionText = (old.messages ?? [])
                  .filter((m) => {
                    const kind = m.metadata?.kind;
                    return kind !== 'command' && kind !== 'command_result';
                  })
                  .map((m) => `[${m.role}] ${typeof m.content === 'string' ? m.content : JSON.stringify(m.content ?? '')}`)
                  .join('\n')
                  .slice(0, 8000);
                const now = Date.now();
                old.lifecycle = { lifecycle: 'recent', endedAt: now };
                old.meta.updatedAt = now;
                await this.store.save(sessionId, old);
                this.gatewayBus.emit({
                  type: 'session.lifecycle.updated',
                  timestamp: now,
                  agentId,
                  sessionId,
                  data: {
                    lifecycle: 'recent',
                    lastInteractionAt: old.meta.lastInteractionAt,
                    sessionText,
                    reason: 'new_session',
                  },
                });
              }
            } catch {
              // 切换会话不因补录快照失败而中断
            }
            const meta = await this.createSession({ agentId });
            result.newSessionId = meta.id;
            break;
          }
          case 'set_model':
            await this.setSessionModel(sessionId, op.model, agentId);
            break;
          case 'compact': {
            const outcome = await this.compactSession(sessionId, agentId);
            // 结果播报（评审 del-d0830117 F8）：回执说结果而非「requested」——
            // 本 op 完成后才广播，说「将在下一缝执行」会与时序不符
            result.display = {
              type: 'text',
              text: outcome.compacted
                ? `🗜️ Compact done: ${outcome.tokensBefore} → ${outcome.tokensAfter} tokens.`
                : `🗜️ Compact not applied: ${outcome.reason ?? 'unknown reason'}`,
            };
            break;
          }
          case 'set_preferred_agent':
            // reserved；V1 不落地
            break;
          default:
            break;
        }
      } catch (err) {
        const msg = err instanceof Error ? err.message : String(err);
        // 单 op 失败：收成 error，仍继续后续 op / 终态广播，避免 UI 卡死
        result.status = 'error';
        result.display = {
          type: 'text',
          text: `命令已接收，但执行副作用失败：${msg}`,
        };
        return { ok: false, error: msg };
      }
    }
    return { ok: true };
  }

  private async appendCommandDiscourse(
    sessionId: string,
    agentId: string,
    raw: string,
    displayText: string,
    extra?: Record<string, unknown>,
  ): Promise<void> {
    try {
      const session = await this.store.load(sessionId);
      if (!session) return;
      const now = Date.now();
      session.messages.push({
        role: 'user',
        content: raw,
        timestamp: now,
        agentId,
        metadata: { kind: 'command', ...extra },
      });
      session.messages.push({
        role: 'assistant',
        content: displayText,
        timestamp: now + 1,
        agentId,
        metadata: { kind: 'command_result', ...extra },
      });
      session.meta.updatedAt = now;
      session.meta.lastInteractionAt = now;
      await this.store.save(sessionId, session);
    } catch {
      // 留痕失败不阻断命令结果回放（Discourse 投影可重建）
    }
  }

  private broadcastCommandResult(sessionId: string, payload: Record<string, unknown>, agentId?: string): void {
    const event = {
      type: 'command.result',
      sessionId,
      timestamp: Date.now(),
      ...(agentId ? { agentId } : {}),
      data: payload,
    } as unknown as AgentEvent;
    this.emitEvent(event);
    for (const adapter of this.streamingAdapters) {
      adapter.broadcastEvent(sessionId, event, agentId);
    }
  }

  /**
   * control 命令终态：合成 step.end，让 Web/TUI 清 streaming 并展示 display 文案。
   * 命令不进 Loop，不会由 Runner 产出 step.end。
   * **不带 error:true**——Loop 的 step.end+error 表示重试/waiting，会把命令结果打回运行态。
   * 纯文本（type=text）转 Markdown 硬换行；markdown 原样。
   */
  private broadcastCommandTurnEnd(
    sessionId: string,
    content: string,
    displayType: 'text' | 'markdown' | 'json' = 'text',
    agentId?: string,
  ): void {
    const raw = content ?? '';
    const text = displayType === 'text' ? raw.split('\n').join('  \n') : raw;
    const event = {
      type: 'step.end',
      sessionId,
      timestamp: Date.now(),
      ...(agentId ? { agentId } : {}),
      data: {
        content: text,
        phase: 'final',
        hasToolCalls: false,
        fromCommand: true,
      },
    } as unknown as AgentEvent;
    this.emitEvent(event);
    for (const adapter of this.streamingAdapters) {
      adapter.broadcastEvent(sessionId, event, agentId);
    }
  }

  private broadcastIssue(ev: { type: string; issue?: SystemIssue; id?: string; status?: string }): void {
    const event = {
      type: ev.type === 'resolved' ? 'system.issue.resolved' : 'system.issue',
      sessionId: '*',
      timestamp: Date.now(),
      data: ev.type === 'resolved' ? { id: ev.id, status: ev.status } : { issue: ev.issue },
    } as unknown as AgentEvent;
    this.emitEvent(event);
    for (const adapter of this.streamingAdapters) {
      // 系统级问题：广播给全部 WS 会话
      adapter.broadcastEvent('*', event);
    }
  }

  // ================================================================
  // Web Runtime: read/write surface for REST skeleton
  // ================================================================

  getRegisteredAgents(): Array<{
    id: string;
    model: ModelConfig;
    /** Effective effectPolicy.mode (agent → global → engine default workspace) */
    effectMode: string;
    /** Where the mode came from */
    effectModeSource: 'agent' | 'global' | 'default';
  }> {
    const globalMode = this.config.effectPolicy?.mode;
    return Array.from(this.agents.entries()).map(([id, agent]) => {
      // 注册表唯一权威（P2 影子清理）：AgentDefinition 自带 effectPolicy
      const agentMode = agent.effectPolicy?.mode;
      const effectMode = agentMode ?? globalMode ?? 'workspace';
      const effectModeSource: 'agent' | 'global' | 'default' = agentMode
        ? 'agent'
        : globalMode
          ? 'global'
          : 'default';
      return { id, model: agent.model, effectMode, effectModeSource };
    });
  }

  /**
   * WebUI 模型目录
   *
   * @returns 已注册 provider 的全部模型 + agent 默认模型 + level 映射
   */
  getModelCatalog(): ModelCatalog {
    const seen = new Map<string, ModelCatalogItem>();
    const models: ModelCatalogItem[] = [];

    const push = (entry: ModelCatalogItem, opts?: { preferAgentExplicit?: boolean }) => {
      const prev = seen.get(entry.id);
      if (prev) {
        // agent 默认模型的配置窗口优先（与 session model 视图一致）
        if (opts?.preferAgentExplicit && entry.known && entry.contextWindow != null) {
          seen.set(entry.id, entry);
          const idx = models.findIndex(m => m.id === entry.id);
          if (idx >= 0) models[idx] = entry;
        }
        return;
      }
      seen.set(entry.id, entry);
      models.push(entry);
    };

    const catalogOf = (
      providerName: string,
      modelName: string,
      explicit?: { contextWindow?: number; maxOutputTokens?: number },
    ): ModelCatalogItem => {
      const e = resolveCatalogEntry({
        providerName,
        modelName,
        providers: this.providers,
        explicit,
      });
      return toCatalogItem(e, this.isPluginProvider(providerName));
    };

    for (const [providerName, provider] of this.providers) {
      // provider.models 含纯字符串模型（无能力字段）；必须入 catalog，窗口可为 null
      const declaredNames = provider.models ?? [];
      const names = new Set<string>([
        ...declaredNames,
        ...(provider.defaultModel ? [provider.defaultModel] : []),
      ]);
      for (const name of names) {
        push(catalogOf(providerName, name));
      }
      for (const info of provider.getModelInfos()) {
        push(catalogOf(providerName, info.name, {
          contextWindow: info.contextWindow,
          maxOutputTokens: info.maxOutputTokens,
        }));
      }
    }

    const agents: AgentModelSummary[] = [];
    for (const [id, agent] of this.agents) {
      const defaultModelId = `${agent.model.provider}/${agent.model.model}`;
      // agent 配置的 explicit 窗口优先于 provider 无能力条目
      push(catalogOf(agent.model.provider, agent.model.model, {
        contextWindow: agent.model.contextWindow,
        maxOutputTokens: agent.model.maxTokens,
      }), { preferAgentExplicit: true });
      agents.push({ agentId: id, defaultModelId });
    }

    models.sort((a, b) => a.id.localeCompare(b.id));
    return {
      models,
      agents,
      ...(this.modelLevels ? { levels: this.modelLevels } : {}),
    };
  }

  /**
   * 查询 session 当前模型选择
   *
   * @param sessionId - 会话 id
   * @param agentId - 可选 agent 过滤
   * @returns 模型视图；session 不存在时返回 null
   */
  async getSessionModel(sessionId: string, _agentId?: string): Promise<SessionModelView | null> {
    const session = await this.store.load(sessionId);
    if (!session) return null;
    return this.buildSessionModelView(session);
  }

  private buildSessionModelView(session: SessionData): SessionModelView {
    const agent = this.agents.get(session.agentId);
    const defaultModelId = agent
      ? `${agent.model.provider}/${agent.model.model}`
      : '';
    const modelId = this.readSessionModelId(session.metadata);
    const effectiveId = modelId ?? defaultModelId;
    const resolved = effectiveId
      ? this.catalogItemForRef(effectiveId, agent)
      : undefined;
    return {
      sessionId: session.id,
      agentId: session.agentId,
      modelId,
      defaultModelId,
      resolved,
    };
  }

  private catalogItemForRef(
    modelRef: string,
    agent: AgentDefinition | undefined,
  ): ModelCatalogItem | undefined {
    const parsed = parseModelRef(modelRef, agent?.model.provider);
    const providerName = parsed.provider ?? agent?.model.provider;
    if (!providerName) return undefined;
    const isDefault = agent
      ? modelRef === `${agent.model.provider}/${agent.model.model}`
      || parsed.model === agent.model.model
      : false;
    const e = resolveCatalogEntry({
      providerName,
      modelName: parsed.model,
      providers: this.providers,
      explicit: isDefault
        ? {
            contextWindow: agent?.model.contextWindow,
            maxOutputTokens: agent?.model.maxTokens,
          }
        : undefined,
    });
    return toCatalogItem(e, this.isPluginProvider(providerName));
  }

  /**
   * 设置 session 级模型选择
   *
   * @param sessionId - 会话 id
   * @param modelRef - `provider/model`、裸模型名或 null（恢复 agent 默认）
   * @param agentId - 可选 agent
   * @returns 更新后的模型视图
   */
  async setSessionModel(
    sessionId: string,
    modelRef: string | null,
    _agentId?: string,
  ): Promise<SessionModelView> {
    const session = await this.store.load(sessionId);
    if (!session) {
      throw new Error(`Session "${sessionId}" not found`);
    }

    const agent = this.agents.get(session.agentId);
    const defaultProvider = agent?.model.provider;

    // 先算出目标 model 值，再原子写入 metadata（删键必须走 updateMetadata）
    let nextModel: { provider: string; model: string } | undefined;
    if (modelRef !== null && modelRef !== '') {
      const parsed = parseModelRef(modelRef, defaultProvider);
      const providerName = parsed.provider ?? defaultProvider;
      if (!providerName) {
        throw new Error(`Cannot resolve provider for model "${modelRef}"`);
      }
      const provider = this.providers.get(providerName);
      if (!provider) {
        throw new Error(`LLM provider "${providerName}" not found`);
      }
      // 规范化存储为 provider/model
      nextModel = {
        provider: providerName,
        model: parsed.model,
      };
    }

    await this.patchSessionMetadata(sessionId, (meta) => {
      if (nextModel) {
        meta.model = nextModel;
      } else {
        delete meta.model;
      }
    });

    const fresh = await this.store.load(sessionId);
    if (fresh) {
      fresh.meta.updatedAt = Date.now();
      await this.store.save(fresh.id, fresh);
      return this.buildSessionModelView(fresh);
    }
    return this.buildSessionModelView(session);
  }

  private readSessionModelId(metadata: Record<string, unknown> | undefined): string | null {
    const raw = metadata?.model;
    if (typeof raw === 'string' && raw.trim()) return raw.trim();
    if (raw && typeof raw === 'object') {
      const obj = raw as { provider?: unknown; model?: unknown };
      if (typeof obj.model === 'string' && obj.model) {
        return typeof obj.provider === 'string' && obj.provider
          ? `${obj.provider}/${obj.model}`
          : obj.model;
      }
    }
    return null;
  }

  /**
   * 手动结构压缩（不依赖 contextWindow）
   *
   * 与 SessionAwareRunner.handle **共用 session 锁**（E1/E4）。
   * 权威互斥是锁，不是 status==='processing'；同 sessionId 的 run/compact 排队。
   * Compact 键 = (sessionId, agentId)；全量 messages 仍保留在 session store。
   *
   * @param sessionId - 会话 id
   * @param agentId - 可选 agent（避免全 agent 扫描；缺省用 session.agentId）
   * @returns 压缩结果
   */
  async compactSession(
    sessionId: string,
    agentId?: string,
  ): Promise<import('@octopi-agent/engine').CompactTransportOutcome> {
    const session = await this.store.load(sessionId);
    if (!session) {
      throw new Error(`Session "${sessionId}" not found`);
    }

    // E4：compact 键使用调用方 agentId（缺省 primary）；不静默改键
    const effectiveAgentId = agentId ?? session.primaryAgentId ?? session.agentId;
    // 解析（systemPrompt/tools/摘要绑定/进度双缝）在 run 侧（RunHost）；未挂载即懒建。
    // 传输层预算：**不设限**（显式 null）。三段构成不可预算——session 锁等待（同会话
    // run 在跑则排队，上界=run 时长）+ 首次 mount 装配 + summarize LLM 调用（任务层
    // summarizeTimeoutMs 已兜底降级）。设任何固定界都会把「还在排队/跑」误报成失败
    // （任务侧照常落盘）；UI 侧有「压缩中…」+ 计时反馈，非零反馈假死（MAJ-2 修法）。
    const res = await this.getRunBackend().control(
      {
        type: 'compact',
        sessionId,
        agentId: effectiveAgentId,
      },
      { timeoutMs: null },
    );
    if (!res.ok) throw new Error(res.error.message);
    return res.result as import('@octopi-agent/engine').CompactTransportOutcome;
  }

  getProviderSummaries(): Array<{ name: string; circuitBreaker: { state: string; failureCount: number } }> {
    const result: Array<{ name: string; circuitBreaker: { state: string; failureCount: number } }> = [];
    for (const [name] of this.providers) {
      const cb = this.circuitBreakers.get(name);
      result.push({ name, circuitBreaker: cb ? cb.snapshot() : { state: 'closed', failureCount: 0 } });
    }
    return result;
  }

  /** 会话列表项：meta + 实时运行态投影（不落盘，供 UI 识别正在跑的会话） */
  async listSessions(agentId?: string, tenantId?: string): Promise<Array<SessionMeta & { running: boolean }>> {
    const filter = {
      ...(agentId ? { agentId } : {}),
      ...(tenantId ? { tenantId: tenantId as import('@octopi-agent/core/types.js').TenantId } : {}),
    };
    const sessions = await this.store.list(Object.keys(filter).length > 0 ? filter : undefined);
    return sessions.map((meta) => ({
      ...meta,
      running: this.runtime.hasActiveRunForSession(meta.id),
    }));
  }

  /**
   * 本服务实例启动时刻（epoch ms）：/health 的 `startedAt` 数据源，
   * 重启恢复判定以此区分新旧实例（比「见过一次断连」启发式结构性可靠）。
   *
   * @returns 实例启动时刻（epoch ms）
   */
  getServiceStartedAt(): number {
    return this.serviceStartedAt;
  }

  /**
   * 服务重启预检：在途 Run 归属会话清单（重启会中断这些会话）。
   * 数据源 = 激活宿主 activeRuns（消息/定时/任务/委派触发的 Run 都在此登记）；
   * run 内部子 run 不单独登记，其父会话在列——中断波及面如实覆盖。
   *
   * @returns 在途 Run 会话（按会话聚合；标题从会话 meta 投影取）
   */
  async listRunningSessions(): Promise<ServiceRunningSession[]> {
    const active = this.runtime.listActiveRuns();
    if (active.length === 0) return [];
    const bySession = new Map<string, { agentIds: Set<string>; runCount: number }>();
    for (const run of active) {
      const entry = bySession.get(run.sessionId) ?? { agentIds: new Set<string>(), runCount: 0 };
      entry.agentIds.add(run.agentId);
      entry.runCount += 1;
      bySession.set(run.sessionId, entry);
    }
    // 标题来源 = store.list 的 meta 投影（store.load 是全量转录，查询面不碰）
    const metas = await this.store.list();
    const titleById = new Map(metas.map((meta) => [meta.id, meta.title ?? null]));
    return Array.from(bySession.entries()).map(([sessionId, entry]) => ({
      sessionId,
      agentIds: Array.from(entry.agentIds),
      title: titleById.get(sessionId) ?? null,
      runCount: entry.runCount,
    }));
  }

  /**
   * 服务重启（POST /service/restart 语义单源）：在途 Run 会话必须被显式确认，
   * 未确认即拒并返回清单；全部确认（或无在途 Run）才交 serviceControl 安排重启。
   * 二次调用核对当次快照——确认清单过期（新 Run 出现）会再次拒。确认以确认时刻的
   * 快照为准：安排后到停机之间（亚秒窗口）新开的 Run 不再复核（如实口径，不承诺零缺口）。
   *
   * 并发语义：探测/安排在途时后来的调用共享同一次结果（不拉第二个 respawn 助手）；
   * 重启已安排后幂等返回 restarting。
   *
   * @param acknowledgedSessionIds - 调用方已确认可中断的会话 id
   * @returns restarting=true 已安排重启；否则返回未被确认的在途会话清单
   * @throws Error `service_restart_unavailable` — 部署未接线 serviceControl
   */
  async requestServiceRestart(
    acknowledgedSessionIds: string[],
  ): Promise<{ restarting: true } | { restarting: false; runningSessions: ServiceRunningSession[] }> {
    if (!this.config.serviceControl) {
      throw new Error(
        'service_restart_unavailable: this deployment has no service control wiring (embedded or manual run) — restart the host process instead',
      );
    }
    // 重启已安排：幂等返回，不拉第二个 respawn 助手
    if (this.serviceRestartPending) return { restarting: true };
    // 并发触发（双击/双标签页/代理重试）：共享在途探测结果——抢先置位在任何 await 之前，
    // 否则两次调用都会穿过闸、各拉一个助手（pid 文件竞态，评审 M1）
    if (this.serviceRestartProbe) return this.serviceRestartProbe;
    const probe = (async () => {
      const runningSessions = await this.listRunningSessions();
      const acked = new Set(acknowledgedSessionIds);
      const unacked = runningSessions.filter((s) => !acked.has(s.sessionId));
      if (unacked.length > 0) return { restarting: false as const, runningSessions };
      await this.config.serviceControl!.restart();
      this.serviceRestartPending = true;
      return { restarting: true as const };
    })();
    this.serviceRestartProbe = probe;
    try {
      return await probe;
    } finally {
      this.serviceRestartProbe = null;
    }
  }

  /**
   * 直接子会话列表（委派 `spawnBy` 归属投影，arch/delegation.md D7；右栏"子会话"数据源）。
   *
   * 按 createdAt 倒序（id 次级键防同毫秒抖动）；含实时 running 投影（注：与 listSessions
   * 同源，读 gateway 进程内 activeRuns；run 拆到独立进程的拓扑下可能恒 false——继承限制）。
   * **不按 agentId 收口**：子会话归属子 agent，父子归组以 `spawnBy.parentSessionId` 为准；
   * tenantId 做纵深防御（子会话随父继承租户，正常恒命中）。仅直接子会话；
   * 嵌套委派沿 `spawnBy` 链逐层下钻（UI 语义，不在本查询递归）。
   *
   * @param parentSessionId - 父会话 id
   * @returns 直接子会话（meta + running）
   */
  async listChildSessions(parentSessionId: string): Promise<Array<SessionMeta & { running: boolean }>> {
    const sessions = await this.store.list();
    // 父存在性用索引判（store.load 会全量解析消息转录，对查询端点太重）
    const parent = sessions.find((meta) => meta.id === parentSessionId);
    if (!parent) {
      throw new Error(`Session "${parentSessionId}" not found`);
    }
    const parentTenant = parent.tenantId ?? DEFAULT_TENANT_ID;
    return sessions
      .filter(
        (meta) =>
          meta.spawnBy?.parentSessionId === parentSessionId &&
          (meta.tenantId ?? DEFAULT_TENANT_ID) === parentTenant,
      )
      .sort((a, b) => b.createdAt - a.createdAt || (a.id < b.id ? 1 : -1))
      .map((meta) => ({
        ...meta,
        running: this.runtime.hasActiveRunForSession(meta.id),
      }));
  }

  /**
   * 手动重命名会话标题（titleSource=user，永不被自动摘要覆盖）。
   *
   * 标题是用户数据：写 `session.metadata` 三键（updateMetadata 通道，与 pinnedAt 同款），
   * 长驻 run 的整包 save 不回滚；列表侧由 SessionStore 投影为 SessionMeta.title。
   *
   * @param sessionId - 目标会话
   * @param title - 用户标题
   * @returns 更新后的 SessionMeta
   */
  async renameSession(sessionId: string, title: string): Promise<SessionMeta> {
    const session = await this.store.load(sessionId);
    if (!session) {
      throw new Error(`Session "${sessionId}" not found`);
    }
    const applied = applyUserTitle(session, title);
    if (!applied) {
      throw new Error('title must not be empty');
    }
    const trio = readTitleState(session.metadata);
    await this.patchSessionMetadata(sessionId, (meta) => {
      meta.title = trio.title;
      meta.titleSource = trio.titleSource;
      meta.titleUpdatedAt = trio.titleUpdatedAt;
    });
    this.broadcastSessionUpdated(sessionId, applied, 'user', session.agentId ?? session.meta.agentId);
    return session.meta;
  }

  /**
   * 置顶 / 取消置顶会话（SessionMeta.pinnedAt；历史列表置顶排序）。
   *
   * 置顶是用户数据，写 `session.metadata.pinnedAt`（updateMetadata 通道）：
   * 长驻 run 对象的整包 save 只浅合并 metadata、不抹本键；写 meta 会在 Run 落盘时被回写抹掉。
   * 列表侧由 SessionStore 投影为 SessionMeta.pinnedAt。
   *
   * @param sessionId - 目标会话
   * @param pinned - true=置顶（pinnedAt=now），false=取消置顶
   * @returns 更新后的 SessionMeta
   */
  async setSessionPinned(sessionId: string, pinned: boolean): Promise<SessionMeta> {
    const existing = await this.store.load(sessionId);
    if (!existing) {
      throw new Error(`Session "${sessionId}" not found`);
    }
    const at = Date.now();
    await this.patchSessionMetadata(sessionId, (meta) => {
      if (pinned) {
        meta.pinnedAt = at;
      } else {
        // metadata 键 save 浅合并删不掉，必须 updateMetadata 真删
        delete meta.pinnedAt;
      }
    });
    const updated = await this.store.load(sessionId);
    const pinnedAt = pinned ? at : undefined;
    const meta: SessionMeta = { ...(updated?.meta ?? existing.meta), pinnedAt };
    this.broadcastSessionMeta(sessionId, {
      pinnedAt: pinnedAt ?? null,
      updatedAt: Date.now(),
    }, existing.agentId ?? existing.meta.agentId);
    return meta;
  }

  /**
   * turn 落盘后异步更新标题（snippet / 小模型摘要）；失败不影响主流程。
   *
   * 同 session 串行；进行中再触发则标记 trailing，结束后补跑一次，避免丢掉第二轮升级。
   *
   * @param sessionId - 目标会话
   */
  /**
   * continued 消息的晚到回复：被接续进活跃 Run 后，回答在后续 turn 才产生。
   * 由事件转发触发、恰好发送一次（与同步回复路径互斥，评审 F3）。
   */
  private async sendLateChannelReply(
    msg: ChannelMessage,
    sessionKey: string,
    agentId: string,
    content: string,
  ): Promise<void> {
    try {
      const adapter = this.channels.get(msg.channel);
      const inboundThreadId = (msg.metadata as { threadId?: unknown } | undefined)?.threadId;
      const channelReply: ChannelReply = {
        channel: msg.channel,
        conversationId: msg.conversationId,
        content,
        replyToId: msg.id,
        ...(typeof inboundThreadId === 'string' &&
        inboundThreadId !== '' &&
        adapter?.capabilities?.replyInThread === true
          ? { replyInThread: true }
          : {}),
      };
      const stopTyping = (): void => {
        const typing = adapter?.typing;
        if (typeof typing !== 'function') return;
        void Promise.resolve()
          .then(() => typing.call(adapter, msg.conversationId, 'stop'))
          .catch(() => {});
      };
      const vote = await this.pluginManager.getHookPort().vote('message_sending', {
        sessionId: sessionKey, agentId, reply: channelReply,
      });
      if (vote.decision !== 'allow') {
        stopTyping();
        return;
      }
      if (adapter && channelReply.content) {
        try {
          await adapter.send(channelReply);
          stopTyping();
          await this.pluginManager.getHookPort().observe('message_sent', {
            sessionId: sessionKey, agentId, reply: channelReply, success: true,
          });
        } catch (error) {
          stopTyping();
          await this.pluginManager.getHookPort().observe('message_sent', {
            sessionId: sessionKey, agentId, reply: channelReply, success: false,
            error: error instanceof Error ? error.message : String(error),
          });
          throw error;
        }
      }
    } catch (err) {
      console.warn(
        `[Gateway] late channel reply failed (session=${sessionKey}): ${err instanceof Error ? err.message : String(err)}`,
      );
    }
  }

  private scheduleSessionTitleUpdate(sessionId: string): void {
    if (this.titleUpdatePromises.has(sessionId)) {
      this.titleUpdatePending.add(sessionId);
      return;
    }
    const run = async (): Promise<void> => {
      try {
        await maybeUpdateSessionTitle(sessionId, {
          load: (id) => this.store.load(id),
          patchMetadata: (id, mutate) => this.patchSessionMetadata(id, mutate),
          providers: this.providers,
          modelLevels: this.modelLevels,
          resolveFallback: (session) => this.resolveTitleModelRef(session),
          onTitleUpdated: (id, title, titleSource, agentId) =>
            this.broadcastSessionUpdated(id, title, titleSource, agentId),
        });
      } catch (err) {
        // 标题是展示元数据；失败保持原标题，不阻断对话
        console.warn(
          `[SessionTitle] update failed (session=${sessionId}): ${err instanceof Error ? err.message : String(err)}`,
        );
      }
    };
    const task = (async () => {
      try {
        await run();
      } finally {
        this.titleUpdatePromises.delete(sessionId);
        if (this.titleUpdatePending.delete(sessionId)) {
          this.scheduleSessionTitleUpdate(sessionId);
        }
      }
    })();
    this.titleUpdatePromises.set(sessionId, task);
  }

  private resolveTitleModelRef(session: SessionData): { provider: ModelProvider; model?: string } | null {
    const agentId = session.primaryAgentId ?? session.agentId;
    const agentDef = this.agents.get(agentId);
    const modelRef = this.readSessionModelId(session.metadata);
    const tryResolve = (ref: string): { provider: ModelProvider; model?: string } | null => {
      const slash = ref.indexOf('/');
      if (slash <= 0) return null;
      const providerName = ref.slice(0, slash);
      const model = ref.slice(slash + 1);
      const provider = this.providers.get(providerName);
      return provider ? { provider, model } : null;
    };
    if (modelRef) {
      const bound = tryResolve(modelRef);
      if (bound) return bound;
    }
    if (agentDef) {
      const bound = tryResolve(`${agentDef.model.provider}/${agentDef.model.model}`);
      if (bound) return bound;
      const provider = this.providers.get(agentDef.model.provider);
      if (provider) return { provider, model: agentDef.model.model };
    }
    return null;
  }

  private broadcastSessionUpdated(
    sessionId: string,
    title: string,
    titleSource: 'snippet' | 'auto' | 'user',
    agentId?: string,
  ): void {
    this.broadcastSessionMeta(sessionId, { title, titleSource }, agentId);
  }

  /** 会话展示元数据变更广播（title / pinnedAt 等），消费方按需取键 */
  private broadcastSessionMeta(sessionId: string, data: Record<string, unknown>, agentId?: string): void {
    this.broadcastSessionEvent('session.updated', sessionId, data, agentId);
  }

  /** 会话级广播（session.updated / session.removed），消费方按 type 与 data 取义 */
  private broadcastSessionEvent(
    type: string,
    sessionId: string,
    data: Record<string, unknown>,
    agentId?: string,
  ): void {
    const event = {
      type,
      sessionId,
      timestamp: Date.now(),
      ...(agentId ? { agentId } : {}),
      data: { sessionId, updatedAt: Date.now(), ...data },
    } as unknown as AgentEvent;
    this.emitEvent(event);
    for (const adapter of this.streamingAdapters) {
      adapter.broadcastEvent(sessionId, event, agentId);
    }
  }

  async createSession(options: {
    agentId: string;
    sessionId?: string;
    metadata?: Record<string, unknown>;
    /** 归属租户（arch/multi-tenancy.md）；缺省 DEFAULT_TENANT_ID（未接身份层的创建路径） */
    tenantId?: import('@octopi-agent/core/types.js').TenantId;
    /** 定时任务会话标记（arch/jobs.md §3.2）：工作台历史隐藏 */
    jobOrigin?: { jobId: string; runId?: string };
  }): Promise<SessionMeta> {
    const agent = this.agents.get(options.agentId);
    if (!agent) {
      throw new Error(`Agent "${options.agentId}" not found`);
    }

    // sessionId 缺省则生成；未对传入值做 Windows 非法字符清洗（缺清洗为既有风险，另行处理）
    const sessionId = options.sessionId ?? `${options.agentId}-web-${Date.now()}`;
    // MIN-5 归属盖章：显式 tenantId 优先（身份层），否则锚 agent 归属（registry agent
    // = 租户资产；config agent = DEFAULT 存量域）——「跑在 A、归属 default」的错位从源头堵
    const tenantId = (options.tenantId ?? this.agentOwnershipTenant(options.agentId)) as import('@octopi-agent/core/types.js').TenantId;
    // 封存互斥（sealed id 永不复用，session-instance.ts 契约）：显式 id 命中封存行/
    // 删除中一律拒绝——显式 id 是实例身份，不走派生键的改号分配；复用会让删除/归档/
    // 恢复与封存行撞成 entry_exists 死锁。`键#N` 后缀命名空间为分配器保留，
    // 显式 id 不得占用（否则会被当派生实例续聊/撞号）
    if (isDerivedInstanceId(sessionId)) {
      throw new Error(
        `session_id_reserved: "${sessionId}" uses the reserved #N instance suffix; pick a different id`,
      );
    }
    if (this.isDeletingSession(sessionId)) {
      throw new Error(`session_deleting: "${sessionId}" is being deleted; create a different id`);
    }
    const sealedEntry = this.getArchiveService()?.find(sessionId);
    if (sealedEntry) {
      throw new Error(
        `session_deleted: "${sessionId}" has a sealed copy (state=${sealedEntry.state}); restore it or create a new session id`,
      );
    }
    // MAJ-6 存在性闸：已存在的会话绝不覆盖重写（jsonl 整文件重写=清空正文+过户归属）。
    // 同 agent 同归属 = 幂等创建（重试友好，返回既有）；不一致 = fail-loud（防会话劫持）
    const existing = await this.store.load(sessionId);
    if (existing) {
      const sameAgent = existing.meta.agentId === options.agentId;
      const sameTenant = (existing.meta.tenantId ?? DEFAULT_TENANT_ID) === tenantId;
      if (!sameAgent || !sameTenant) {
        throw new Error(`session_exists: "${sessionId}" is owned by another agent/tenant (refusing to overwrite)`);
      }
      return existing.meta;
    }
    const session: SessionData = {
      id: sessionId,
      agentId: options.agentId,
      tenantId,
      primaryAgentId: options.agentId,
      meta: {
        id: sessionId,
        agentId: options.agentId,
        tenantId,
        channelId: 'web',
        peerId: 'web-ui',
        status: 'idle',
        createdAt: Date.now(),
        sessionStartedAt: Date.now(),
        lastInteractionAt: Date.now(),
        updatedAt: Date.now(),
      },
      messages: [],
      steps: [],
      metadata: options.metadata ?? {},
      tasks: [],
      ...(options.jobOrigin ? { jobOrigin: { ...options.jobOrigin } } : {}),
    };

    await this.store.save(sessionId, session);
    await this.pluginManager.getHookPort().observe('session_start', {
      sessionId,
      agentId: options.agentId,
      reason: 'created',
    });
    return session.meta;
  }


  /**
   * 查找 session（sessionId 一等；无需遍历 agent）
   */
  private async findSession(sessionId: string): Promise<SessionData | null> {
    return this.store.load(sessionId);
  }

  async getSessionView(sessionId: string, _agentId?: string): Promise<{
    meta: SessionMeta;
    messageCount: number;
    stepCount: number;
    taskCount?: number;
    abortedTurn?: { userMessageIndex: number; at?: number };
    /** provider 实测 prompt（runner 持久化；usage/stale 单源，无实测不猜） */
    promptTokensActual?: number;
    /** 请求视图估算（校准后，最近一次 assemble 口径；压缩后清空待下轮重算） */
    viewTokensEst?: number;
    /** 全量原文估算（仅 Run 页签展示） */
    rawTokens?: number;
    contextWindow?: number;
    /** 当前上下文大小显示槽（runner 持久化；web 顶栏「xxx / xxx」前段唯一取数源） */
    contextSize?: import('@octopi-agent/engine').ContextSizeSnapshot;
  } | null> {
    const session = await this.store.load(sessionId);
    if (!session) return null;
    const raw = session.metadata?.abortedTurn as
      | { userMessageIndex: number; at?: number }
      | undefined;
    let abortedTurn: { userMessageIndex: number; at?: number } | undefined;
    if (raw && typeof raw.userMessageIndex === 'number') {
      const idx = raw.userMessageIndex;
      const msg = session.messages[idx];
      // 过期判定（正向口径）：只有开轮信封（turn_start）才计「新轮已盖过」。
      // 引擎载体（turn_end / runStopped…）与 schedule notify（role=user 但不开轮）
      // 不得据此判标记过期；开轮路径必打 turn_start 信封（runner.bakeTurnStart 无条件定形）
      let hasNewerTurn = false;
      if (msg) {
        for (let i = idx + 1; i < session.messages.length; i++) {
          const later = session.messages[i];
          if (later.role === 'user' && isTurnStartContent(later.content)) {
            hasNewerTurn = true;
            break;
          }
        }
      }
      // 被标记的下标本身必须是该 turn 的用户输入（开轮信封，或 abort 抢在定形前的裸输入）：
      // legacy/损坏标记（指向载体或 notify）暴露出去会让截断点切错位置，重发叠出重复用户轮
      if (isTurnInput(msg) && !hasNewerTurn) {
        abortedTurn = raw;
      }
    }
    const metaNum = (key: string): number | undefined => {
      const v = session.metadata?.[key];
      return typeof v === 'number' ? v : undefined;
    };
    const promptTokensActual = metaNum('promptTokensActual');
    const viewTokensEst = metaNum('viewTokensEst');
    const rawTokens = metaNum('rawTokens');
    const contextWindow = metaNum('contextWindow');
    // contextSize 显示槽（web 顶栏唯一取数源）：形状守卫走共享实现（metadata 是自由 JSON，
    // 手改/旧版本残留不得把垃圾值当读数显示；评审 F-4 单一守卫）
    const contextSizeRaw = session.metadata?.contextSize;
    const contextSize = isContextSizeSnapshot(contextSizeRaw) ? contextSizeRaw : undefined;
    // 存量校正（P0-C）：旧 metadata.contextTokens 混装实测/估算、来源不可区分，
    // 恢复路径显式清除、不再映射为实测（下次 run 由 runner 持久化新字段补位）。
    // best-effort：读路径不得因清理失败打不开会话（runner 收尾路径会兜底再清）
    if (session.metadata && 'contextTokens' in session.metadata && this.store.updateMetadata) {
      try {
        await this.store.updateMetadata(sessionId, (meta) => {
          delete meta.contextTokens;
        });
      } catch (err) {
        // 只吞清理失败：视图加载不受影响，残留旧键由下次 run 的收尾 persist 真删
        console.warn(
          `[ctx] session=${sessionId} legacy contextTokens cleanup failed: ${err instanceof Error ? err.message : String(err)}`,
        );
      }
    }
    if (promptTokensActual !== undefined) {
      console.log(
        `[ctx] session=${sessionId} writer=stale field=promptTokensActual value=${promptTokensActual} (restore)`,
      );
    }
    if (viewTokensEst !== undefined) {
      console.log(`[ctx] session=${sessionId} writer=estimate field=viewTokensEst value=${viewTokensEst} (restore)`);
    }
    if (rawTokens !== undefined) {
      console.log(`[ctx] session=${sessionId} writer=estimate field=rawTokens value=${rawTokens} (restore)`);
    }
    if (contextSize !== undefined) {
      console.log(
        `[ctx] session=${sessionId} writer=${contextSize.source === 'usage' ? 'usage' : 'compact'} field=contextSize value=${contextSize.tokens} (restore)`,
      );
    }
    return {
      meta: session.meta,
      messageCount: session.messages.length,
      stepCount: session.steps.length,
      taskCount: session.tasks?.length ?? 0,
      abortedTurn,
      promptTokensActual,
      viewTokensEst,
      rawTokens,
      contextWindow,
      contextSize,
    };
  }

  /**
   * 编辑重发准备：从 `fromIndex` 起截断（含），丢掉被中止轮的用户输入与残片。
   * 调用方随后用 sendChat 发送编辑后的用户消息（同会话，不建分支）。
   *
   * 与 Runner.handle 共 sessionLease，避免与 in-flight 写回竞态。
   */
  async truncateMessagesFrom(sessionId: string, fromIndex: number): Promise<{
    messageCount: number;
    fileEffects: import('@octopi-agent/engine').DiscardFileEffectsResult;
  }> {
    // 语义整体在 run 节点（RunHost.truncateMessagesFrom：校验/租约下标/abortedTurn/
    // 文件效应逆放）；写者单点 §3，与 Runner.handle 共 sessionLock。
    const res = await this.getRunBackend().control({
      type: 'truncateMessagesFrom',
      sessionId,
      fromIndex,
    });
    if (!res.ok) {
      throw new Error(res.error.message);
    }
    return res.result as {
      messageCount: number;
      fileEffects: import('@octopi-agent/engine').DiscardFileEffectsResult;
    };
  }

  /**
   * 会话任务列表（只读，供 UI）
   */
  async getSessionTasks(sessionId: string, _agentId?: string): Promise<SessionData['tasks']> {
    const session = await this.store.load(sessionId);
    if (!session) {
      throw new Error(`Session "${sessionId}" not found`);
    }
    return (session.tasks ?? []).map((t) => ({ ...t }));
  }

  /** 会话日程列表（只读投影，arch/session-schedules.md P2） */
  async getSessionSchedules(
    sessionId: string,
  ): Promise<Array<Record<string, unknown>>> {
    const session = await this.store.load(sessionId);
    if (!session) {
      throw new Error(`Session "${sessionId}" not found`);
    }
    const items = this.sessionSchedules?.list(sessionId, { activeOnly: false }) ?? [];
    return items.map((s) => ({
      id: s.id,
      sessionId: s.sessionId,
      kind: s.kind,
      status: s.status,
      nextFireAt: s.nextFireAt,
      fireAt: s.fireAt,
      intervalMs: s.intervalMs,
      cron: s.cron,
      runCount: s.runCount,
      maxRuns: s.maxRuns,
      title: s.payload.title,
      prompt: s.payload.text,
      delivery: s.payload.delivery,
      catchUp: s.catchUp,
      coalesceKey: s.coalesceKey,
      createdAt: s.createdBy.at,
      createdByRunId: s.createdBy.runId,
      lastFireAt: s.lastFireAt,
      lastError: s.lastError,
    }));
  }

  /** 日程控制：cancel / pause / resume */
  async controlSchedule(
    sessionId: string,
    scheduleId: string,
    action: 'cancel' | 'pause' | 'resume',
    reason?: string,
  ): Promise<Record<string, unknown>> {
    if (!this.sessionSchedules) {
      throw new Error('SessionScheduleService not ready');
    }
    const existing = this.sessionSchedules.get(scheduleId);
    if (!existing || existing.sessionId !== sessionId) {
      throw new Error(`Schedule not found in session: ${scheduleId}`);
    }
    const next =
      action === 'cancel'
        ? this.sessionSchedules.cancel(scheduleId, reason)
        : action === 'pause'
          ? this.sessionSchedules.pause(scheduleId)
          : this.sessionSchedules.resume(scheduleId);
    return {
      id: next.id,
      status: next.status,
      nextFireAt: next.nextFireAt,
      runCount: next.runCount,
    };
  }

  // ── 配置驱动定时任务（arch/jobs.md）──

  private requireJobService(): NonNullable<
    import('@octopi-agent/engine/harness/activation/jobs/service.js').JobService
  > {
    if (!this.jobService) {
      throw new Error('JobService not ready');
    }
    return this.jobService;
  }

  /** 任务列表（声明 + 运行投影：nextFireAt / lastRun / consecutiveFailures） */
  listJobs(): ReturnType<NonNullable<typeof this.jobService>['list']> {
    return this.requireJobService().list();
  }

  /** 任务详情（含 hash，供乐观锁编辑） */
  getJob(id: string): { job: Record<string, unknown>; hash: string } {
    const record = this.requireJobService().get(id);
    if (!record) {
      throw new Error(`Job not found: ${id}`);
    }
    return record as unknown as { job: Record<string, unknown>; hash: string };
  }

  /** 新建任务（声明面；WebUI/REST 来源记 'user' 溯源；归属双字段显式入参容缺 default） */
  createJob(input: {
    name: string;
    agentId: string;
    model?: string;
    schedule: Record<string, unknown>;
    session?: Record<string, unknown>;
    prompt: string;
    /** 前置脚本（script gate，arch/jobs.md 附录 A） */
    script?: Record<string, unknown>;
    notify?: Record<string, unknown>;
    catchUp?: string;
    /** 归属双字段（multi-tenancy §3）：显式入参，创建即写入 */
    tenantId?: string;
    ownerUserId?: string;
  }): { job: Record<string, unknown>; hash: string } {
    return this.requireJobService().create({
      ...input,
      createdBy: 'user',
    }) as unknown as {
      job: Record<string, unknown>;
      hash: string;
    };
  }

  /**
   * 更新任务（hash 乐观锁）：patch 整组替换已知声明字段，未知键保留；
   * 冲突抛 JobConflictError（409），校验失败抛 JobValidationError（400）。
   */
  updateJob(
    id: string,
    patch: Record<string, unknown>,
    expectedHash?: string,
  ): { job: Record<string, unknown>; hash: string } {
    const known = [
      'name',
      'enabled',
      'agentId',
      'model',
      'schedule',
      'session',
      'prompt',
      'script',
      'notify',
      'catchUp',
      // 归属双字段（tenantId/ownerUserId）**不在可改清单**——归属创建即定（显式入参
      // 只发生在 create，review M1）；改归属 = 删重建，与工具面 UPDATABLE_FIELDS 对称
    ];
    const cleanPatch = Object.fromEntries(
      Object.entries(patch).filter(([key]) => known.includes(key)),
    );
    return this.requireJobService().update(
      id,
      (raw) => ({ ...raw, ...cleanPatch, updatedAt: Date.now() }),
      expectedHash,
    ) as unknown as { job: Record<string, unknown>; hash: string };
  }

  /** 删除任务（hash 乐观锁可选；执行历史保留） */
  deleteJob(id: string, expectedHash?: string): void {
    this.requireJobService().delete(id, expectedHash);
  }

  /** 批准确认闸（arch/jobs.md 附录 A.4）：批准绑定执行指纹并启用（仅 agent 创建的 script 任务） */
  approveJob(
    id: string,
    expectedHash?: string,
    actor?: string,
  ): { job: Record<string, unknown>; hash: string } {
    return this.requireJobService().approve(id, {
      ...(expectedHash !== undefined ? { expectedHash } : {}),
      ...(actor !== undefined ? { actor } : {}),
    }) as unknown as { job: Record<string, unknown>; hash: string };
  }

  /** 拒绝确认闸：保持 disabled + rejectedAt（不自动删） */
  rejectJob(id: string, expectedHash?: string): { job: Record<string, unknown>; hash: string } {
    return this.requireJobService().reject(id, {
      ...(expectedHash !== undefined ? { expectedHash } : {}),
    }) as unknown as { job: Record<string, unknown>; hash: string };
  }

  // ── 通知端点（arch/notification-endpoints.md §3/§3.2）──

  private requireEndpointRegistry(): NonNullable<
    import('@octopi-agent/engine/harness/activation/notifications/registry.js').EndpointRegistry
  > {
    if (!this.endpointRegistry) {
      throw new Error('notification endpoints not ready');
    }
    return this.endpointRegistry;
  }

  private requireEndpointService(): NonNullable<
    import('@octopi-agent/engine/harness/activation/notifications/service.js').EndpointService
  > {
    if (!this.endpointService) {
      throw new Error('notification endpoints not ready');
    }
    return this.endpointService;
  }

  /** 端点公共投影：绝不带 codeHash/salt 等配对材料（review #6 口径；单源实现见 endpoint-summary.ts） */
  private endpointSummary(
    record: EndpointFileRecord,
    opts?: { redactTarget?: boolean },
  ): EndpointSummary {
    return projectEndpointSummary(record, opts);
  }

  /** 端点列表（公共投影）+ 损坏文件错误（fail-loud 上浮，不静默消失——对齐 listJobErrors） */
  listNotificationEndpoints(opts?: { redactTarget?: boolean }): {
    endpoints: EndpointSummary[];
    errors: Array<{ path: string; error: string }>;
  } {
    const loaded = this.requireEndpointRegistry().load();
    return {
      endpoints: loaded.records.map((record) => this.endpointSummary(record, opts)),
      errors: loaded.errors,
    };
  }

  /**
   * 端点详情（公共投影 + hash 供乐观锁编辑）。
   * 与列表同口径（arch/notification-endpoints.md §3.2「未认证 GET 脱敏 target」）：
   * 未认证读取一律 redactTarget——单端点 GET 不得成为 PII 旁路（写操作本就 503，
   * 编辑/配对均在认证态发生，脱敏不伤合法流）。
   */
  getNotificationEndpoint(id: string, opts?: { redactTarget?: boolean }): EndpointSummary {
    const record = this.requireEndpointRegistry().read(id);
    if (!record) {
      throw new Error(`Endpoint not found: ${id}`);
    }
    return this.endpointSummary(record, opts);
  }

  /** 新建端点。self 目标配对初始态 unpaired；peer 目标创建即授权（§3.1）。
   * id 缺省时按 name 生成，中文名回落随机后缀 */
  createNotificationEndpoint(input: {
    id?: string;
    name: string;
    channel: string;
    target: string;
    /** 目标归属（缺省 self；peer = 创建即授权，arch/notification-endpoints.md §3.1） */
    targetMode?: 'self' | 'peer';
    /** 无人值守自动发送同意（仅 peer） */
    allowUnattended?: boolean;
    rateLimit?: { perHour?: number; perDay?: number };
    /** 回复路由策略（arch/outbound-messaging.md §5；缺省 inbox；联合单源 = engine types） */
    replyPolicy?: import('@octopi-agent/engine/harness/activation/notifications/types.js').EndpointReplyPolicy;
    /** 回复者身份口径（缺省 target-only） */
    acceptReplyFrom?: 'target-only' | 'anyone';
    enabled?: boolean;
  }): EndpointSummary {
    // 必填校验 fail-loud（review #8）：不把 TypeError 当 400 文案
    for (const [key, value] of Object.entries({
      name: input.name,
      channel: input.channel,
      target: input.target,
    })) {
      if (typeof value !== 'string' || value.trim() === '') {
        throw new Error(`endpoint_invalid: ${key} is required (non-empty string)`);
      }
    }
    const slug =
      input.name
        .toLowerCase()
        .replace(/[^a-z0-9_.-]+/g, '-')
        .replace(/^-+|-+$/g, '')
        .slice(0, 32) || 'x';
    // 随机后缀防同名同毫秒碰撞（review #8）
    const id = input.id ?? `endpoint-${slug}-${Date.now().toString(36).slice(-4)}${Math.random().toString(36).slice(2, 6)}`;
    const record = this.requireEndpointService().create({ ...input, id });
    return this.endpointSummary(record);
  }

  /**
   * 更新端点（hash 乐观锁；改 channel/target 自动作废重配）
   *
   * @param id - 端点 id
   * @param changes - 可改字段
   * @param expectedHash - 乐观锁
   * @returns 公共投影
   */
  updateNotificationEndpoint(
    id: string,
    changes: Record<string, unknown>,
    expectedHash?: string,
  ): EndpointSummary {
    const record = this.requireEndpointService().update(
      id,
      changes as Parameters<NonNullable<typeof this.endpointService>['update']>[1],
      expectedHash,
    );
    return this.endpointSummary(record);
  }

  /**
   * 删除端点（hash 乐观锁可选）。引用检查（arch/notification-endpoints.md §6 拍板：
   * 删端点必须级联检查引用任务并显式提示，不能静默失效）——有任务引用时 fail-loud 拒绝。
   */
  deleteNotificationEndpoint(id: string, expectedHash?: string): void {
    const referencing = this.jobService
      ?.list()
      .filter((item) =>
        ((item.job as { notify?: { instances?: string[] } }).notify?.instances ?? []).includes(id),
      )
      .map((item) => (item.job as { id: string }).id);
    if (referencing && referencing.length > 0) {
      throw new Error(
        `endpoint_in_use: "${id}" is referenced by job(s): ${referencing.join(', ')} — re-point or delete those jobs first`,
      );
    }
    // 删除经 service（审计埋点单源在 EndpointService，见 notification-audit.ts）
    this.requireEndpointService().delete(id, expectedHash);
  }

  /**
   * 发起配对：经端点的渠道把配对码发到目标（明文码只随该消息送达，API 响应不含码）
   *
   * @param id - 端点 id
   * @returns { endpointId, expiresAt }
   */
  async requestNotificationEndpointPairing(id: string): Promise<{ endpointId: string; expiresAt: number }> {
    const issued = await this.requireEndpointService().requestPairing(id);
    return { endpointId: issued.endpointId, expiresAt: issued.expiresAt };
  }

  /**
   * 回填配对码（成功 → paired 生效）
   *
   * @param id - 端点 id
   * @param code - 6 位码
   * @returns 公共投影
   */
  verifyNotificationEndpointPairing(id: string, code: string): EndpointSummary {
    const record = this.requireEndpointService().verifyPairing(id, code);
    return this.endpointSummary(record);
  }

  /**
   * 测试发送（人工按下的样例信；配对前后均可用——配对码本身就是一次送达证明）
   *
   * @param id - 端点 id
   * @returns 发送结果
   */
  async testNotificationEndpoint(id: string): Promise<{ sent: true; channel: string; target: string }> {
    const record = this.requireEndpointRegistry().read(id);
    if (!record) {
      throw new Error(`Endpoint not found: ${id}`);
    }
    // 测试发送同走单源发送链（限速闸+记账+出站记录）；allowUnpaired：配对前后均可用
    // ——配对码本身就是一次送达证明（arch/notification-endpoints.md §3.2）
    await this.sendViaEndpoint(
      id,
      `[octopi] 测试消息：端点「${record.endpoint.name}」发送链路正常`,
      {
        kind: 'test',
        allowUnpaired: true,
        metadata: { subject: '[octopi] 通知端点测试' },
      },
    );
    return { sent: true, channel: record.endpoint.channel, target: record.endpoint.target };
  }

  /** 立即执行（不 arm 改配置，不改 nextFireAt；快速 ack，结算落 job_runs） */
  runJobNow(id: string): Record<string, unknown> {
    return this.requireJobService().runNow(id).run as unknown as Record<string, unknown>;
  }

  /** 执行历史（新→旧，分页） */
  listJobRuns(
    id: string,
    opts?: { limit?: number; offset?: number },
  ): Array<Record<string, unknown>> {
    return this.requireJobService().listRuns(id, opts) as unknown as Array<
      Record<string, unknown>
    >;
  }

  /** 声明加载错误（非法 job 文件，供管理页 fail-loud 展示） */
  listJobErrors(): Array<{ path: string; error: string }> {
    return this.requireJobService().getErrors();
  }

  /** IM 通知渠道枚举（arch/jobs.md §4）：已注册渠道滤掉内置 http/ws；新渠道插件自动出现 */
  listJobNotificationChannels(): Array<{ name: string; state: string; detail?: string }> {
    return this.getChannelStatuses().filter((c) => !['http', 'ws'].includes(c.name));
  }

  /**
   * 任务 Run 收尾管道（arch/jobs.md §3.2/§4）：结果摘要回填 → IM 结果通知
   * （成败都发；失败重试一次后记 notifyError，绝不连坐 Run）→ ephemeral 档 →
   * fixed 成功后自动压缩（拍板：成功才压；压缩按会话锁 FIFO，下次点火不等压缩直接跑）。
   * 全程 best-effort：单步失败只 warn + 记账，不抛。
   */
  private async handleJobRunSettled(
    job: import('@octopi-agent/engine/harness/activation/jobs/types.js').JobDefinition,
    trigger: { sessionId?: string; metadata?: { jobRunId?: string } },
    outcome: { status: 'ran' | 'accepted' | 'skipped' | 'failed'; error?: string; reason?: string },
    summaryOverride?: string,
  ): Promise<void> {
    const runId = trigger.metadata?.jobRunId;
    try {
      // 1. 结果摘要：只取**本次 run** 的 assistant 产出。界定靠触发消息标记
      // （toTrigger 写入 run="<runId>"）——fixed 会话含用户私聊，绝不能把旧内容
  // 当本次结果外发；找不到标记则宁缺勿错（空摘要 + 通知写"无输出"）。
      // 无会话的纯脚本 run（summaryOverride）直接用它（脚本 stdout 摘要）。
      let summary = summaryOverride ?? '';
      if (trigger.sessionId) {
        const session = await this.store.load(trigger.sessionId).catch(() => null);
        const messages = session?.messages ?? [];
        let startIdx = 0;
        const marker = runId ? `run="${runId}"` : '';
        if (marker) {
          for (let i = messages.length - 1; i >= 0; i -= 1) {
            const msg = messages[i] as { role?: string; content?: unknown };
            if (
              msg.role === 'user' &&
              this.jobMessageText(msg.content).includes(marker)
            ) {
              startIdx = i + 1;
              break;
            }
          }
        }
        if (!marker || startIdx > 0) {
          for (let i = messages.length - 1; i >= startIdx; i -= 1) {
            const msg = messages[i] as { role?: string; content?: unknown };
            if (msg.role === 'assistant') {
              summary = this.jobMessageText(msg.content);
              break;
            }
          }
        }
      }
      if (runId && summary) {
        this.jobService?.recordRunResult(runId, { resultSummary: summary.slice(0, 4000) });
      }

      // 2. IM 结果通知（通知中心是基座：run 行本身即通知；IM 为可选推送面）
      // 脚本门 run：brief 通知带脚本退出码（arch/jobs.md 附录 A.3）
      const runRow = runId ? this.jobService?.getRun(runId) : null;
      const notifyError = await this.sendJobNotification(
        job,
        outcome,
        summary,
        runId,
        runRow?.scriptExitCode,
      );
      if (runId && notifyError) {
        this.jobService?.recordRunResult(runId, { notifyError });
      }

      // 3. 档 / 压缩
      if (trigger.sessionId) {
        if (job.session.mode === 'ephemeral' && job.session.autoArchive !== false) {
          await this.archiveSession(trigger.sessionId).catch((err: unknown) => {
            console.warn(
              '[Gateway] job run auto-archive failed:',
              err instanceof Error ? err.message : err,
            );
          });
        } else if (
          job.session.mode === 'fixed' &&
          job.session.compactAfterSuccess &&
          (outcome.status === 'ran' || outcome.status === 'accepted')
        ) {
          await this.compactSession(trigger.sessionId, job.agentId).catch((err: unknown) => {
            console.warn(
              '[Gateway] job run post-compact failed:',
              err instanceof Error ? err.message : err,
            );
          });
        }
      }
    } catch (err) {
      console.warn(
        '[Gateway] job run settled handler failed:',
        err instanceof Error ? err.message : err,
      );
    }
  }

  /**
   * 回复路由（批 B-2，arch/outbound-messaging.md §3/§5）：入站消息归属裁决与消费。
   * 三层：L1 锚点认领 > 端点策略 > L2 主权透传 > L3 唯一挂起（auto-attributed）。
   *
   * @param msg - 入站消息（replyTo 锚点由 adapter 提取）
   * @param sessionId - 本对话的会话实例 id（键≠实例，admission 已分配；L2 主权判定基准）
   * @param body - 回复正文（命令处理后的内容）
   * @returns consume = 已认领/入收件箱（不再走消息流）；dispatch = 按参数继续派发
   */
  private async applyReplyRouting(
    msg: ChannelMessage,
    sessionId: string,
    body: string,
  ): Promise<
    | { outcome: 'consume' }
    | {
        outcome: 'dispatch';
        dispatchSessionId: string;
        /** 执行 agent 覆盖（resume-origin：源头会话自己的 agent 续跑，不换脑） */
        overrideAgentId?: string;
        content: string;
        triggerMetadata?: Pick<
          NonNullable<import('@octopi-agent/engine/harness/activation/types.js').Trigger['metadata']>,
          'reply'
        >;
        /** trigger 去向的延迟落账（review M5：dispatch 结果已知才记账——失败
         *  如实记 inbox/trigger-failed，不假记 triggered） */
        commitReplyLog?: (dispatchOk: boolean) => void;
      }
  > {
    const replyLog = this.requireReplyLog();
    const pending = this.requirePendingQuestions();
    // L2 主权判定（单源 isSovereignActive，review H1：与 await 通道忙同一事实源）
    const hasSovereignSession = await this.isSovereignActive(sessionId);

    // 关联（§2 两级匹配）；ctx.at 用本地时钟（reply-correlator M1 契约）
    const correlation: import('@octopi-agent/engine/harness/activation/notifications/reply-correlator.js').ReplyCorrelation =
      msg.replyTo
        ? correlateReply(
            { channel: msg.channel, conversationId: msg.conversationId, at: Date.now() },
            msg.replyTo,
            this.requireOutboundLog().list().entries,
          )
        : { method: 'unlinked' };

    // 端点解析（关联命中时）：策略 + 身份口径消费面
    let endpoint: import('@octopi-agent/engine/harness/activation/notifications/reply-router.js').ReplyRouteEndpoint | undefined;
    let anchor: import('@octopi-agent/engine/harness/activation/notifications/outbound-log.js').OutboundLogEntry | undefined;
    if (correlation.method !== 'unlinked' && correlation.entry) {
      anchor = correlation.entry;
      const record = this.endpointRegistry?.read(anchor.endpointId) ?? null;
      if (record) {
        endpoint = {
          id: anchor.endpointId,
          target: record.endpoint.target,
          replyPolicy: record.endpoint.replyPolicy ?? 'inbox',
          acceptReplyFrom: record.endpoint.acceptReplyFrom ?? 'target-only',
        };
      }
    }

    const sender: import('@octopi-agent/engine/harness/activation/notifications/reply-router.js').ReplyRouteSender = {
      senderId: msg.senderId,
      conversationId: msg.conversationId,
      ...((msg.metadata as { chatType?: unknown } | undefined)?.chatType === 'group'
        ? { isGroupChat: true }
        : {}),
    };
    const decision = routeInboundReply({
      correlation,
      ...(msg.replyTo ? { hint: msg.replyTo } : {}),
      ...(endpoint ? { endpoint } : {}),
      // first-wins 后续压制 / await 降级压制的事实源（§4「后续回复全进收件箱」；
      // review H2/M1：锚点问题任意状态都查，late-reply/降级强制 inbox 覆盖策略）
      ...(correlation.ref === undefined
        ? {}
        : { anchorQuestion: pending.byMessageRef(correlation.ref) }),
      ...(anchor?.awaitDegraded === true ? { anchorAwaitDegraded: true } : {}),
      sender,
      pendingForConversation: pending.pendingFor(msg.channel, msg.conversationId),
      hasSovereignSession,
    });

    // 归因（review M4）：端点目标 > 锚点出站会话 > 本消息会话（L3/无锚点场景）；
    // inbox 裁决直接用路由器归因（与身份闸同判据，日志与裁决不打架）
    const attribution: 'target' | 'non-target' =
      decision.kind === 'inbox'
        ? decision.attribution
        : isTargetSender(sender, endpoint?.target ?? anchor?.conversationId ?? msg.conversationId)
          ? 'target'
          : 'non-target';
    const base = {
      channel: msg.channel,
      conversationId: msg.conversationId,
      senderId: msg.senderId,
      ...(msg.senderName ? { senderLabel: msg.senderName } : {}),
      content: body,
      ...(msg.replyTo ? { replyTo: msg.replyTo } : {}),
      correlation: {
        method: correlation.method,
        ...(correlation.ref ? { messageRef: correlation.ref } : {}),
      },
      ...(anchor ? { endpointId: anchor.endpointId } : {}),
      attribution,
      // 归属租户 = 渠道 bot 归属锚（读侧 tenantGateAllows 统一裁决；缺省 default）
      ...(this.channelTenants.get(msg.channel) ? { tenantId: this.channelTenants.get(msg.channel) } : {}),
    };

    // 回复派发公共载荷（trigger / resume-origin 同格式同源，平行值保持对称）：
    // 模型可见面 = 内容锚点行（确定性事实：原消息摘录，非猜测摘要）；
    // metadata.reply 走记账（compiler 透传）
    const replyDispatchPayload = (
      messageRef: string,
      endpointId: string,
    ): {
      content: string;
      triggerMetadata: Pick<
        NonNullable<import('@octopi-agent/engine/harness/activation/types.js').Trigger['metadata']>,
        'reply'
      >;
    } => {
      const taskLabel = anchor?.sentByTaskId ? `，任务 ${anchor.sentByTaskId}` : '';
      const kindLabel =
        anchor?.kind === 'job-notify' ? '任务通知' : anchor?.kind === 'test' ? '测试发送' : '工具发送';
      const excerpt = (anchor?.content ?? '').replace(/\s+/g, ' ').slice(0, 200);
      return {
        content: `〔对消息 ${messageRef} 的回复（${kindLabel}${taskLabel}）；原消息：${excerpt}〕\n${body}`,
        triggerMetadata: {
          reply: {
            messageRef,
            method: correlation.method,
            endpointId,
            ...(anchor?.kind ? { kind: anchor.kind } : {}),
            ...(anchor?.sentBySessionId ? { sentBySessionId: anchor.sentBySessionId } : {}),
            ...(anchor?.sentByTaskId ? { sentByTaskId: anchor.sentByTaskId } : {}),
          },
        },
      };
    };

    switch (decision.kind) {
      case 'claim-pending': {
        // first-wins：先抢认领（引用需先生成——认领与落账两处同源，review M3：
        // replyRef 必须就是落账 ref，否则挂起答案回查不到留痕记录）
        const replyRef = this.requireNewReplyRef()();
        const claimed = pending.claim(decision.questionId, {
          content: body,
          via: decision.via,
          replyRef,
        });
        if (!claimed) {
          // 竞态迟到（已被先到回复认领）：late-reply 如实落收件箱，不丢
          replyLog.append({ ...base, disposition: 'inbox', reason: 'late-reply' });
          return { outcome: 'consume' };
        }
        replyLog.append({
          ref: replyRef,
          ...base,
          disposition: 'claimed',
          claim: { questionId: decision.questionId, via: decision.via },
        });
        return { outcome: 'consume' };
      }
      case 'inbox': {
        replyLog.append({ ...base, disposition: 'inbox', reason: decision.reason });
        return { outcome: 'consume' };
      }
      case 'trigger-run': {
        // §5 trigger：新会话 + 关联元数据「对消息 X 的回复，来自任务 Y」。
        // 落账延迟到 dispatch 结果已知（review M5：dispatch 失败不得假记 triggered）
        const dispatchSessionId = `${sessionId}:reply:${randomUUID().slice(0, 8)}`;
        return {
          outcome: 'dispatch',
          dispatchSessionId,
          ...replyDispatchPayload(decision.messageRef, decision.endpointId),
          commitReplyLog: (dispatchOk: boolean): void => {
            replyLog.append(
              dispatchOk
                ? { ...base, disposition: 'triggered', triggerSessionId: dispatchSessionId }
                : { ...base, disposition: 'inbox', reason: 'trigger-failed' },
            );
          },
        };
      }
      case 'resume-origin': {
        // §5 resume-origin：沿 messageRef 唤醒**源头会话**续跑（sentBySessionId——
        // 不是回复到达时的"当前"会话）。会话续跑不换脑——跑的是会话自己的 agent；
        // 注入面最大（§7），身份闸已在上方统一裁过（target-only 非本人不进）。
        // fail-closed：租户闸（review M3）/ 加载失败（review L1）/ 源头不可寻 →
        // 各自显式收件箱 reason（不复活空会话、不跨租户注入）；落账延迟到
        // dispatch 结果已知（同 trigger：失败不得假记 resumed）
        const originTenant = this.channelTenant(msg.channel);
        const resolution = await this.resolveSessionAgent(decision.originSessionId, originTenant);
        if (!resolution.ok) {
          replyLog.append({ ...base, disposition: 'inbox', reason: resolution.reason });
          return { outcome: 'consume' };
        }
        this.ensureRuntimeAgent(resolution.agent);
        const dispatchSessionId = decision.originSessionId;
        return {
          outcome: 'dispatch',
          dispatchSessionId,
          overrideAgentId: resolution.agent.id,
          ...replyDispatchPayload(decision.messageRef, decision.endpointId),
          commitReplyLog: (dispatchOk: boolean): void => {
            replyLog.append(
              dispatchOk
                ? { ...base, disposition: 'resumed', resumeSessionId: dispatchSessionId }
                : { ...base, disposition: 'inbox', reason: 'resume-failed' },
            );
          },
        };
      }
      case 'passthrough':
        return { outcome: 'dispatch', dispatchSessionId: sessionId, content: body };
    }
  }

  /** ReplyLog 访问器（未挂载 fail-loud，不装空日志） */
  private requireReplyLog(): NonNullable<
    import('@octopi-agent/engine/harness/activation/notifications/reply-log.js').ReplyLog
  > {
    if (!this.replyLog) {
      throw new Error('reply_log_unavailable: ReplyLog is not initialized');
    }
    return this.replyLog;
  }

  /** PendingQuestionStore 访问器（未挂载 fail-loud） */
  private requirePendingQuestions(): NonNullable<
    import('@octopi-agent/engine/harness/activation/notifications/pending-questions.js').PendingQuestionStore
  > {
    if (!this.replyPendingQuestions) {
      throw new Error('pending_questions_unavailable: PendingQuestionStore is not initialized');
    }
    return this.replyPendingQuestions;
  }

  /** 回复引用生成器访问器（未挂载 fail-loud；格式与 ReplyLog 同源） */
  private requireNewReplyRef(): () => string {
    if (!this.newReplyRef) {
      throw new Error('reply_log_unavailable: reply ref generator is not initialized');
    }
    return this.newReplyRef;
  }

  /** OutboundLog 访问器（未挂载 fail-loud，不装空日志） */
  private requireOutboundLog(): NonNullable<
    import('@octopi-agent/engine/harness/activation/notifications/outbound-log.js').OutboundLog
  > {
    if (!this.outboundLog) {
      throw new Error('outbound_log_unavailable: OutboundLog is not initialized');
    }
    return this.outboundLog;
  }

  /**
   * 单源发送链（arch/outbound-messaging.md §1）：端点护栏（enabled + 发送授权 + 限速）→
   * adapter.send → 限速记账 → 出站记录（messageRef）。jobs 通知 / send_message 工具 /
   * 测试发送共用本链——发送真相源只有一条。
   *
   * 授权语义（arch/notification-endpoints.md §3.1）：self 目标配对 = 发送授权；
   * peer 目标创建即授权，无人值守发送另需 `allowUnattended` 显式同意——
   * 判定单源 = engine `endpointSendAuthorized`。测试发送（kind='test'，宿主操作）
   * 豁免授权闸（`allowUnpaired`）。
   *
   * @param endpointId - 端点 id
   * @param content - 发送内容
   * @param opts - 发起来源与归属
   * @returns 出站记录（`ref` 即工具返回的 messageRef）
   * @throws Error 端点不可发（不存在/停用/未配对/超限）或发送失败（失败已留痕 status=failed）
   */
  private async sendViaEndpoint(
    endpointId: string,
    content: string,
    opts: {
      kind: import('@octopi-agent/engine/harness/activation/notifications/outbound-log.js').OutboundKind;
      sentBySessionId?: string;
      sentByTaskId?: string;
      allowUnpaired?: boolean;
      /** 无人值守发送（job 通知恒 true；工具发送 = ToolExecutionContext.unattended 透传） */
      unattended?: boolean;
      /** await 降级消息（引用回复承诺进 inbox——落账 awaitDegraded，路由层强制） */
      awaitDegraded?: boolean;
      /** 请求原文（审计留痕：content 可能带宿主尾注如 await 引导语） */
      requestedContent?: string;
      /** adapter 元数据（如 email subject）；不进出站记录 */
      metadata?: Record<string, unknown>;
      /** 出站附件（宿主已校验绝对路径；adapter 须声明 capabilities.attachments） */
      attachments?: ChannelAttachment[];
      /** 结构化 @（provider 原生 id；adapter 须声明 capabilities.mentions） */
      mentions?: ChannelMention[];
    },
  ): Promise<
    import('@octopi-agent/engine/harness/activation/notifications/outbound-log.js').OutboundLogEntry
  > {
    const record = this.requireEndpointRegistry().read(endpointId);
    if (!record) {
      throw new Error(`endpoint_not_found: ${endpointId}`);
    }
    const ep = record.endpoint;
    // 发送租户闸（OP-MSG-1 残留收口，2026-12-17 拍板「补上」）：调用方租户 == 渠道
    // 租户锚（arch/multi-tenancy.md §9「租户锚 = bot 凭证归属」；凭证纪律「租户只引
    // 自己的」）。绑定设计早已在（渠道→租户锚 + 端点配对→目标用户），此为**发送点
    // 执法**：多租户下 A 租户不得借 B 租户渠道 bot 发信。归属口径：工具发送按会话
    // 归属、job 通知按任务归属（ownership 单源容缺 default；create 归属显式入参已
    // 落地——WebUI/REST body 显式传、agent 工具=actor 归属，WebUI 宿主面=DEFAULT）、
    // 测试发送豁免（调用方纪律：唯一入口在宿主认证闸内，非本闸内约束）。先于端点
    // 状态/限速检查（review L1：跨租户调用不得借错误差异探测端点状态、不耗限速）。
    // 归属不可判 → fail-closed 拒发（缺失与读取失败分账，review M3）。
    if (opts.kind !== 'test') {
      let callerTenant: string | undefined;
      let senderUnavailable = false;
      if (opts.sentByTaskId !== undefined) {
        const jobRecord = this.requireJobService().get(opts.sentByTaskId);
        callerTenant = jobRecord
          ? normalizeOwnerKey(jobRecord.job.tenantId, 'tenantId')
          : undefined;
      } else if (opts.sentBySessionId !== undefined) {
        let senderSession: import('@octopi-agent/engine/harness/session/types.js').SessionData | null | undefined;
        try {
          senderSession = await this.store.load(opts.sentBySessionId);
        } catch (err) {
          // 只吞「会话读取失败」并转成显式不可判——不冒充会话不存在（review M3）；
          // 原错误进 daemon 日志供定位
          console.warn(
            `[Gateway] send tenant gate: session load failed (${opts.sentBySessionId}): ${err instanceof Error ? err.message : String(err)}`,
          );
          senderUnavailable = true;
        }
        if (!senderUnavailable) {
          callerTenant = senderSession ? senderSession.tenantId ?? DEFAULT_TENANT_ID : undefined;
        }
      }
      if (callerTenant === undefined) {
        throw new Error(
          senderUnavailable
            ? 'sender_tenant_unavailable: cannot read sender session — refusing to send'
            : 'sender_tenant_unknown: cannot attribute sender tenant (session/job not found) — refusing to send',
        );
      }
      const anchorTenant = this.channelTenant(ep.channel);
      if (!this.tenantMaySendViaChannel(callerTenant, ep.channel)) {
        // 定位细节只进 daemon 日志：对外错误不带租户 id/渠道名（review L2 跨租户
        // 标识不进错误文本——模型上下文与工具结果都是跨租户可见面）
        console.warn(
          `[Gateway] send refused: tenant mismatch (sender=${callerTenant}, channel=${ep.channel}, anchor=${anchorTenant}, endpoint=${endpointId})`,
        );
        throw new Error('tenant_mismatch: sender may not send via this channel');
      }
    }
    if (!ep.enabled) {
      throw new Error(`endpoint_disabled: "${endpointId}" is disabled`);
    }
    if (!opts.allowUnpaired) {
      // 授权闸单源 = engine endpointSendAuthorized（arch/notification-endpoints.md §3.1）：
      // self=配对；peer=创建即授权但无人值守需 allowUnattended。job-notify 天然无人值守，
      // 工具发送看 ToolExecutionContext.unattended 透传；测试发送走 allowUnpaired 豁免
      const { endpointSendAuthorized } = await import(
        '@octopi-agent/engine/harness/activation/notifications/types.js'
      );
      const auth = endpointSendAuthorized(ep, {
        unattended: opts.kind === 'job-notify' || opts.unattended === true,
      });
      if (!auth.ok) {
        throw new Error(
          auth.reason === 'endpoint_not_paired'
            ? `endpoint_not_paired: "${endpointId}" is not paired (pairing authorizes sends to self targets)`
            : `endpoint_unattended_denied: "${endpointId}" does not accept unattended sends (peer target without allowUnattended)`,
        );
      }
    }
    this.requireEndpointService().checkSendAllowed(endpointId);
    const adapter = this.channels.get(ep.channel);
    if (!adapter) {
      throw new Error(`channel_not_found: ${ep.channel}`);
    }
    const attachments =
      opts.attachments !== undefined && opts.attachments.length > 0 ? opts.attachments : undefined;
    // 能力闸（fail-loud，绝不静默丢附件）：adapter 必须显式声明 attachments 能力
    if (attachments !== undefined && adapter.capabilities?.attachments !== true) {
      throw new Error(`attachments_unsupported: channel "${ep.channel}" cannot send attachments`);
    }
    const mentions =
      opts.mentions !== undefined && opts.mentions.length > 0 ? opts.mentions : undefined;
    // 能力闸（fail-loud，绝不静默丢 @）：adapter 必须显式声明 mentions 能力
    if (mentions !== undefined && adapter.capabilities?.mentions !== true) {
      throw new Error(`mentions_unsupported: channel "${ep.channel}" cannot send structured mentions`);
    }
    const base = {
      endpointId,
      kind: opts.kind,
      channel: ep.channel,
      conversationId: ep.target,
      content,
      ...(attachments === undefined
        ? {}
        : {
            attachments: attachments.map((a) => ({
              name: a.name ?? a.path.split(/[\\/]/).pop() ?? a.path,
              mime: a.mime ?? 'application/octet-stream',
              sizeBytes: a.sizeBytes ?? 0,
              ...(a.kind === undefined ? {} : { kind: a.kind }),
            })),
          }),
      ...(opts.sentBySessionId === undefined ? {} : { sentBySessionId: opts.sentBySessionId }),
      ...(opts.sentByTaskId === undefined ? {} : { sentByTaskId: opts.sentByTaskId }),
      ...(opts.awaitDegraded === true ? { awaitDegraded: true as const } : {}),
      ...(opts.requestedContent === undefined ? {} : { requestedContent: opts.requestedContent }),
    } as const;
    // 对外错误脱敏（review L7）：SMTP/IM 错误常回显收件地址/正文片段——错误文本进
    // 出站记录与模型上下文前，一律把 target 换成占位
    const redact = (text: string): string => text.split(ep.target).join('[target]');
    // 回执（可选）：provider 出站消息 id 是回复关联 L1 的回锚面（arch/outbound-messaging.md §2）；
    // adapter 未实现/provider 无 id 时为空——如实缺省，不编造
    let receipt: import('@octopi-agent/engine/harness/extension/plugin-ecosystem/channel-types.js').ChannelSendReceipt | void;
    try {
      receipt = await adapter.send({
        channel: ep.channel,
        conversationId: ep.target,
        content,
        ...(attachments === undefined ? {} : { attachments }),
        ...(mentions === undefined ? {} : { mentions }),
        ...(opts.metadata === undefined ? {} : { metadata: opts.metadata }),
      });
    } catch (err) {
      // 仅 adapter 发送失败走此路：留痕（脱敏）后上抛，调用方决定重试/记账。
      // 留痕再失败只告警不覆盖主错误——发送失败才是真相，不得被记账失败顶替
      const message = redact(err instanceof Error ? err.message : String(err));
      try {
        this.requireOutboundLog().append({ ...base, status: 'failed', error: message });
      } catch (logErr) {
        console.warn(
          '[Gateway] outbound log append failed (send failure stands):',
          logErr instanceof Error ? logErr.message : logErr,
        );
      }
      const redacted = new Error(message);
      if (err instanceof Error && err.name) redacted.name = err.name;
      const errCode = (err as { code?: unknown } | null | undefined)?.code;
      if (typeof errCode === 'string' && errCode !== '') {
        (redacted as Error & { code?: string }).code = errCode;
      }
      throw redacted;
    }
    // 已送达（发送事实成立）：记账失败各自 fail-loud 且语义分明，绝不回写
    // status:'failed' 掩盖送达、绝不让重试造成用户重复收信（review M1）
    let entry: import('@octopi-agent/engine/harness/activation/notifications/outbound-log.js').OutboundLogEntry;
    try {
      entry = this.requireOutboundLog().append({
        ...base,
        status: 'sent',
        // 纯空白回执视为无回执（存 trim 后值；脏空白不落盘，review L6）
        ...(receipt && typeof receipt.providerMessageId === 'string' && receipt.providerMessageId.trim() !== ''
          ? { providerMessageId: receipt.providerMessageId.trim() }
          : {}),
      });
    } catch (err) {
      // 已送达但记账失败（review M3）：结构化抛错（delivered 事实随错误走）——
      // 调用方据此**绝不重发**（重发 = 用户重复收信）
      throw new DeliveredUnaccountedError(
        `outbound_log_append_failed (message WAS delivered): ${err instanceof Error ? err.message : String(err)}`,
      );
    }
    try {
      this.requireEndpointService().recordSend(endpointId);
    } catch (err) {
      throw new DeliveredUnaccountedError(
        `rate_record_failed (message WAS delivered): ${err instanceof Error ? err.message : String(err)}`,
        entry.ref,
      );
    }
    return entry;
  }

  /**
   * IM 结果通知（arch/jobs.md §4）：brief / full 模板；发送失败重试一次，仍失败
   * 返回错误串由调用方记 `notifyError`——通知失败不连坐 Run（拍板）。
   *
   * @returns 失败原因；成功或无需通知返回 undefined
   */
  private async sendJobNotification(
    job: import('@octopi-agent/engine/harness/activation/jobs/types.js').JobDefinition,
    outcome: { status: string; error?: string; reason?: string },
    summary: string,
    runId?: string,
    scriptExitCode?: number | null,
  ): Promise<string | undefined> {
    // 路由解析（arch/notification-endpoints.md §5）：instances 逐项查端点注册表（配对闸），
    // 单数 instance/旧形状 channel+target 只读兼容归一；解析失败 fail-loud 进 notifyError。
    const { resolveJobNotifyRoutes } = await import(
      '@octopi-agent/engine/harness/activation/notifications/resolve-notify.js'
    );
    const resolutions = resolveJobNotifyRoutes(job.notify, this.endpointRegistry);
    if (resolutions.length === 0) {
      return undefined;
    }
    const ok = outcome.status === 'ran' || outcome.status === 'accepted';
    // full 模板超长时 fail-loud 标注（arch/jobs.md §4.1：不静默截）；
    // brief 的 200 字摘要是摘要语义本身，不算截断。
    const FULL_LIMIT = 4000;
    const fullText =
      summary.length > FULL_LIMIT
        ? `${summary.slice(0, FULL_LIMIT)}\n…（已截断，共 ${summary.length} 字，完整结果见 WebUI）`
        : summary;
    const briefLines = [
      `[${job.name}] ${ok ? '✓ 成功' : '✗ 败'} · ${job.id}${runId ? ` · ${runId}` : ''}`,
      ok
        ? summary.slice(0, 200) || '（本次执行无输出）'
        : `错误: ${outcome.error ?? outcome.reason ?? outcome.status}`,
    ];
    if (scriptExitCode !== undefined) {
      briefLines.push(`脚本退出码: ${scriptExitCode ?? '—'}`);
    }
    const brief = briefLines.join('\n');
    const content =
      job.notify?.template === 'full' && ok ? `${brief}\n\n${fullText || '（本次执行无输出）'}` : brief;

    // 多端点独立发送、独立成败（一个失败不连坐其余）；错误聚合进 notifyError（端点 id 前缀可行动）
    const endpointIds = job.notify?.instances;
    const failures: string[] = [];
    for (const [i, resolution] of resolutions.entries()) {
      const endpointId = endpointIds?.[i];
      const label = endpointId ?? `route#${i + 1}`;
      if (resolution.kind === 'error') {
        failures.push(`${label}: ${resolution.error}`);
        continue;
      }
      if (resolution.kind !== 'route') continue; // skip（多路由面不产生；闭合类型）
      if (!endpointId) {
        // 过渡形状删净（2026-12-17）后 route 必来自端点解析——失配即结构性异常，fail-loud
        failures.push(`${label}: route_without_endpoint: notify.instances 与解析结果失配`);
        continue;
      }
      if (this.endpointService) {
        // 限速闸在重试环外：超限直接进该端点失败项，不浪费重试（不影响其余端点）
        try {
          this.endpointService.checkSendAllowed(endpointId);
        } catch (err) {
          failures.push(`${label}: ${err instanceof Error ? err.message : String(err)}`);
          continue;
        }
      }
      // 单源发送链（arch/outbound-messaging.md §1）：一切任务通知走 sendViaEndpoint
      //（护栏+租户闸+出站记录）——无直发 adapter 的旁路。
      const sendOnce = async (): Promise<void> => {
        await this.sendViaEndpoint(endpointId, content, {
          kind: 'job-notify',
          sentByTaskId: job.id,
        });
      };
      try {
        await sendOnce();
      } catch (err) {
        const first = err instanceof Error ? err.message : String(err);
        // 护栏类错误（端点不可发/限速/渠道缺失）重试不改变结果——直接记失败项，
        // 不浪费重试（限速闸语义仍在重试环外）；其余按发送失败重试一次（review L8）
        if (
          /^(endpoint_not_found|endpoint_disabled|endpoint_not_paired|endpoint_unattended_denied|endpoint_rate_limited|channel_not_found|tenant_mismatch|sender_tenant_unknown|sender_tenant_unavailable):/.test(
            first,
          )
        ) {
          failures.push(`${label}: ${first}`);
          continue;
        }
        try {
          await sendOnce();
        } catch (err2) {
          const second = err2 instanceof Error ? err2.message : String(err2);
          failures.push(`${label}: ${first} (retry: ${second})`);
        }
      }
    }
    return failures.length > 0 ? failures.join('; ') : undefined;
  }

  /** 消息文本提取（content: string | block[] → plain text） */
  private jobMessageText(content: unknown): string {
    if (typeof content === 'string') return content;
    if (Array.isArray(content)) {
      return content
        .map((block) => {
          if (typeof block === 'string') return block;
          if (block && typeof block === 'object' && 'text' in block) {
            const text = (block as { text?: unknown }).text;
            return typeof text === 'string' ? text : '';
          }
          return '';
        })
        .filter(Boolean)
        .join('\n');
    }
    return '';
  }

  /** 通知列表（通知中心：job_runs 生视图，arch/jobs.md §4） */
  listNotifications(opts?: { unreadOnly?: boolean; limit?: number }): Array<
    Record<string, unknown> & { read: boolean }
  > {
    return this.requireJobService().listNotifications(opts) as unknown as Array<
      Record<string, unknown> & { read: boolean }
    >;
  }

  /** 标记单条通知已读 */
  markNotificationRead(runId: string): void {
    this.requireJobService().markNotificationRead(runId);
  }

  /** 标记全部已读 */
  markAllNotificationsRead(): void {
    this.requireJobService().markAllNotificationsRead();
  }

  /**
   * 调用方租户取源（单源）：`SessionData.tenantId` 顶层字段（权威取值点，core/types/session.ts
   * 「存储层单一取值点，不要在别处再拼规则」）——**不是** `meta.tenantId` legacy 投影
   *（仅 JSONL 索引条目携带；非 JSONL/索引缺失时会静默回落 default，把非默认租户会话错当
   * default 租户，跨租户可见性错位）。会话读取失败 fail-loud（读面不 fail-open——
   * 发送闸分账 fail-closed 的读面同语义：宁可报错不装默认）。
   *
   * @param actor - 调用者（run 侧 context）
   * @returns 调用会话归属租户
   * @throws Error 会话不存在或读取失败（如实回给模型）
   */
  private async resolveActorTenant(actor: { agentId: string; sessionId: string }): Promise<TenantId> {
    let session: import('@octopi-agent/engine/harness/session/types.js').SessionData | null;
    try {
      session = await this.store.load(actor.sessionId);
    } catch (err) {
      throw new Error(
        `actor_tenant_unavailable: cannot read calling session — ${err instanceof Error ? err.message : String(err)}`,
      );
    }
    if (!session) {
      throw new Error(`actor_session_not_found: ${actor.sessionId}`);
    }
    // engine SessionData.tenantId 是裸 string（core 的 TenantId 是 Branded）——在此收口
    // 为 branded（权威常量同源，缺省 = DEFAULT_TENANT_ID）
    return (session.tenantId ?? DEFAULT_TENANT_ID) as TenantId;
  }

  /** 发送租户闸谓词（单源）：调用方租户 == 渠道租户锚。sendViaEndpoint 发送闸与
   *  list_endpoints 发现面 sendable 同用——勿在两处各写一份比较（会漂移）。 */
  private tenantMaySendViaChannel(callerTenant: string, channel: string): boolean {
    return callerTenant === this.channelTenant(channel);
  }

  /**
   * 出站文件路径策略的允许根（单源：send_file 与 send_message 附件同用）：
   * 工作区 + 会话工作区子目录 + 会话附件根（OP-15）。`resolveBases` 顺序 = 子目录优先。
   */
  private async resolveOutboundRoots(
    agentId: string,
    sessionId: string,
  ): Promise<{
    workspace?: string;
    sessionSubdir?: string;
    attachmentsRoot: string;
    allowedRoots: string[];
    resolveBases: string[];
  }> {
    // sessionId 会拼进允许根（workspace/<sessionId>）——拒绝路径分隔符/点段，
    // 防构造出的会话 id 把 containment 根放宽到工作区之外（单源守卫：send_file 同受益）
    if (
      typeof sessionId !== 'string' ||
      sessionId === '' ||
      sessionId === '.' ||
      sessionId === '..' ||
      /[\\/\0]/.test(sessionId)
    ) {
      throw new Error('invalid_arguments: session id is not a single safe path segment');
    }
    const agent = this.agents.get(agentId);
    const { resolve: pathResolve } = await import('node:path');
    const { getOctopiHome: homeFn, expandHomePath } = await import('@octopi-agent/engine/paths.js');
    const { resolveSessionAttachmentsPaths } = await import(
      '@octopi-agent/engine/harness/session/attachments/paths.js'
    );
    const workspace = agent?.workspace?.trim()
      ? pathResolve(expandHomePath(agent.workspace.trim()))
      : undefined;
    const sessionSubdir = workspace ? pathResolve(workspace, sessionId) : undefined;
    const sessionsDir = pathResolve(homeFn(), 'sessions');
    const attachmentsRoot = resolveSessionAttachmentsPaths(sessionsDir, sessionId).root;
    const allowedRoots = [workspace, sessionSubdir, pathResolve(attachmentsRoot)].filter(
      (r): r is string => Boolean(r),
    );
    const resolveBases = [sessionSubdir, workspace, pathResolve(attachmentsRoot)].filter(
      (r): r is string => Boolean(r),
    );
    return {
      ...(workspace ? { workspace } : {}),
      ...(sessionSubdir ? { sessionSubdir } : {}),
      attachmentsRoot,
      allowedRoots,
      resolveBases,
    };
  }

  /**
   * `send_message` 附件路径校验（单源 = `checkOutboundFile`，与 send_file 同一策略）：
   * 相对路径按会话根探测 → realpath → allowed roots → 敏感名拦截 → 大小上限。
   * 任何一条失败 fail-loud（错误含原始路径与原因，供模型纠正）。
   *
   * @param agentId - 调用方 agent（决定工作区根）
   * @param sessionId - 调用方会话（决定会话子目录与附件根）
   * @param paths - 工具入参的附件路径（已由执行器做过非空/数量闸）
   * @returns 宿主校验后的附件清单（绝对路径 + 元数据）
   */
  private async resolveChannelAttachments(
    agentId: string,
    sessionId: string,
    paths: string[],
  ): Promise<ChannelAttachment[]> {
    if (paths.length === 0) return [];
    if (!agentId || !sessionId) {
      throw new Error('attachments_requires_agent_context: agent/session context missing for attachment validation');
    }
    const { checkOutboundFile, MAX_FILE_BYTES_DEFAULT } = await import('./file-release.js');
    const { allowedRoots, resolveBases } = await this.resolveOutboundRoots(agentId, sessionId);
    const maxBytes = this.config.fileSend?.maxBytes ?? MAX_FILE_BYTES_DEFAULT;
    const out: ChannelAttachment[] = [];
    for (const p of paths) {
      const checked = await checkOutboundFile({ path: p, allowedRoots, resolveBases, maxBytes });
      if (!checked.ok) {
        throw new Error(`attachment_rejected: ${p}: ${checked.detail}`);
      }
      const kind: ChannelAttachment['kind'] = checked.mime.startsWith('image/')
        ? 'image'
        : checked.mime.startsWith('audio/')
          ? 'audio'
          : checked.mime.startsWith('video/')
            ? 'video'
            : 'file';
      out.push({
        path: checked.absPath,
        name: checked.name,
        mime: checked.mime,
        kind,
        sizeBytes: checked.sizeBytes,
      });
    }
    return out;
  }

  /**
   * 渠道入站附件收编：插件把媒体下载到自己的 stateDir 作临时中转
   * （`ChannelMessage.metadata.attachments`），宿主在派发前把字节复制进会话附件区
   * （OP-15）并改写 ref.path 到附件根内——图片水合（imageAttachRoot）、只读工具根、
   * 出站附件 allowedRoots 全部只认会话附件区，原地引用会成孤岛。
   * 单条失败保留原 ref 并告警（不丢消息上的附件信息；hydration 会显式标注原因）。
   */
  private async adoptInboundAttachments(
    sessionId: string,
    raw: unknown,
  ): Promise<
    Array<{ id: string; name: string; mime?: string; sizeBytes?: number; path: string; kind?: string }>
  > {
    if (!Array.isArray(raw) || raw.length === 0) return [];
    const { readFile, realpath, stat } = await import('node:fs/promises');
    const { join, sep } = await import('node:path');
    const { getOctopiHome } = await import('@octopi-agent/engine/paths.js');
    // m5：只收编插件 stateDir（<octopiHome>/plugin-state 下）的常规文件，
    // realpath 复核防符号链接逃逸，并设宿主侧字节上限（不盲信插件自守）。
    const pluginRoot = join(getOctopiHome(), 'plugin-state');
    let realPluginRoot: string;
    try {
      realPluginRoot = await realpath(pluginRoot);
    } catch {
      realPluginRoot = pluginRoot;
    }
    const refs: Array<{ id: string; name: string; mime?: string; sizeBytes?: number; path: string; kind?: string }> = [];
    for (const item of raw) {
      if (!item || typeof item !== 'object') continue;
      const ref = item as {
        id?: unknown;
        name?: unknown;
        mime?: unknown;
        sizeBytes?: unknown;
        path?: unknown;
        kind?: unknown;
      };
      if (typeof ref.path !== 'string' || ref.path === '') continue;
      const name = typeof ref.name === 'string' && ref.name ? ref.name : 'attachment';
      const kind = typeof ref.kind === 'string' ? ref.kind : undefined;
      const mime = typeof ref.mime === 'string' ? ref.mime : undefined;
      try {
        const real = await realpath(ref.path);
        if (real !== realPluginRoot && !real.startsWith(realPluginRoot + sep)) {
          throw new Error('inbound attachment is outside the plugin state dir');
        }
        const fileStat = await stat(real);
        if (!fileStat.isFile()) throw new Error('inbound attachment is not a regular file');
        if (fileStat.size > 100 * 1024 * 1024) {
          throw new Error(`inbound attachment too large (${fileStat.size} bytes > 104857600)`);
        }
        const data = await readFile(real);
        const svc = await this.getAttachmentService();
        const saved = await svc.save(sessionId, {
          name,
          ...(mime === undefined ? {} : { mime }),
          data,
          allowAnyExtension: true,
        });
        refs.push({
          id: saved.id,
          name: saved.name,
          ...(saved.mime ? { mime: saved.mime } : {}),
          sizeBytes: saved.sizeBytes,
          path: join(svc.attachmentRoot(sessionId), saved.path),
          ...(kind === undefined ? {} : { kind }),
        });
      } catch (error) {
        console.warn(
          `[Gateway] inbound attachment adopt failed (${name}): ${error instanceof Error ? error.message : String(error)}`,
        );
        refs.push({
          id: typeof ref.id === 'string' ? ref.id : `inbound:${name}`,
          name,
          ...(mime === undefined ? {} : { mime }),
          ...(typeof ref.sizeBytes === 'number' ? { sizeBytes: ref.sizeBytes } : {}),
          path: ref.path,
          ...(kind === undefined ? {} : { kind }),
        });
      }
    }
    return refs;
  }

  /** send_message/read_replies/list_endpoints 工具执行器依赖（arch/outbound-messaging.md §1/§5）：桥到 sendViaEndpoint 单源发送链 + 回复收件箱 + 端点发现面 */
  private messageToolDeps(): import(
    '@octopi-agent/engine/harness/activation/notifications/tools.js'
  ).MessageToolDeps {
    return {
      send: async (endpointId, content, opts) => {
        // 附件：路径策略单源校验（checkOutboundFile）→ 绝对路径清单；失败在发送前 fail-loud
        const attachments = opts.attachments?.length
          ? await this.resolveChannelAttachments(
              opts.agentId ?? '',
              opts.sentBySessionId ?? '',
              opts.attachments,
            )
          : undefined;
        const sendOpts = {
          kind: 'tool' as const,
          ...(opts.sentBySessionId === undefined ? {} : { sentBySessionId: opts.sentBySessionId }),
          ...(opts.unattended === true ? { unattended: true as const } : {}),
          ...(attachments !== undefined ? { attachments } : {}),
          ...(opts.mentions !== undefined && opts.mentions.length > 0
            ? { mentions: opts.mentions.map((id) => ({ id })) }
            : {}),
        };
        if (opts.awaitReply !== true) {
          const r = await this.sendViaEndpoint(endpointId, content, sendOpts);
          return { ref: r.ref };
        }
        // await 时序（arch/outbound-messaging.md §4）：挂起到答案/超时；降级路径
        //（通道忙/单飞冲突）显式说明不挂起——fail loud, degrade explicitly。
        // §6 await 引导语：L1 引用关联引导（await 调用恒追加；降级路径同样受益
        // ——引用回复被 awaitDegraded 压制进 inbox，承诺兑现为机制）。双语尾注
        //（语言探测后置）；已含引导语则不重复（review M5）。
        const timeoutMs = opts.timeoutMs ?? DEFAULT_AWAIT_TIMEOUT_MS;
        const guide = '\n（引用回复此条即可 / quote-reply this message）';
        const body = content.includes('引用回复此条即可') ? content : `${content}${guide}`;
        const sendOptsFull = { ...sendOpts, requestedContent: content };
        const pending = this.requirePendingQuestions();
        const record = this.endpointRegistry?.read(endpointId) ?? null;
        // 端点缺失走发送链 fail-loud（护栏语义单源，这里不另造错误面）
        const channel = record?.endpoint.channel ?? '';
        const conversationId = record?.endpoint.target ?? '';
        // 通道忙判定（review H1 单源）：目标对话的主权会话活跃——与入站 L2 共用
        // isSovereignActive（同一会话历史事实源）；映射由入站消息登记
        const sovereignKey = this.conversationSessions.get(this.conversationKey(channel, conversationId));
        if (sovereignKey !== undefined && (await this.isSovereignActive(sovereignKey))) {
          // 通道忙：用户正在聊——消息照发、await 不挂；**引用回复承诺进 inbox**
          //（entry.awaitDegraded → 路由层强制压制端点策略，review H2：
          //  converted_to_inbox 标签兑现为机制而非文案）
          const r = await this.sendViaEndpoint(endpointId, body, { ...sendOptsFull, awaitDegraded: true });
          return { ref: r.ref, degraded: 'channel_busy:converted_to_inbox' };
        }
        let question;
        try {
          // 先占单飞再发送（单飞真正防并发：同对话第二个 await 显式降级）
          question = pending.register({
            channel,
            conversationId,
            prompt: content,
            ...(opts.sentBySessionId === undefined ? {} : { sessionId: opts.sentBySessionId }),
          });
        } catch (err) {
          if (err instanceof PendingQuestionExistsError) {
            const r = await this.sendViaEndpoint(endpointId, body, { ...sendOptsFull, awaitDegraded: true });
            return { ref: r.ref, degraded: 'single_flight_conflict:converted_to_inbox' };
          }
          throw err;
        }
        let ref: string;
        let unaccounted = false;
        try {
          // 发送硬预算（review M4）：adapter.send 悬挂不得永久占单飞——超预算按
          // 发送失败撤挂起报错；timeout 语义 = 「等回复」时长，发送后起算
          const r = await Promise.race([
            this.sendViaEndpoint(endpointId, body, sendOptsFull),
            new Promise<never>((_, reject) => {
              const budget = setTimeout(
                () => reject(new Error(`send_timeout: adapter.send did not settle within ${SEND_AWAIT_BUDGET_MS}ms`)),
                SEND_AWAIT_BUDGET_MS,
              );
              budget.unref?.();
            }),
          ]);
          ref = r.ref;
        } catch (err) {
          if (!(err instanceof DeliveredUnaccountedError)) {
            // 消息没发出去：挂起撤掉、原样报错（绝不留一个等不到答案的挂起）
            pending.release(question.questionId, 'send-failed');
            throw err;
          }
          // 已送达但记账失败（review M3）：绝不报失败诱导重发——有 ref 继续挂起
          //（答案仍可回来，结果带 delivered_but_unaccounted 标注）；无 ref 无锚
          // 可回，撤挂起但如实报「已送达」
          if (err.ref === undefined) {
            pending.release(question.questionId, 'unaccounted');
            return { ref: 'unaccounted', reply: null, degraded: 'delivered_but_unaccounted' };
          }
          ref = err.ref;
          unaccounted = true;
        }
        pending.attachMessageRef(question.questionId, ref);
        const wait = await pending.waitFor(question.questionId, timeoutMs);
        const note = unaccounted ? { degraded: 'delivered_but_unaccounted' as const } : {};
        if (wait.kind === 'answered') {
          return { ref, reply: { content: wait.answer.content, via: wait.answer.via }, ...note };
        }
        if (wait.kind === 'timeout') {
          // 超时显式「未回复」（§1：reply=null + 标注，绝不假完成）；迟到回复走
          // first-wins：后续到 inbox（路由层 late-reply 压制，§4 兑现）
          return { ref, reply: null, degraded: 'timeout:no_reply' };
        }
        return { ref, reply: null, degraded: 'released:before_reply' };
      },
      // 回复收件箱读面（review H3：按调用会话租户收口——tenantGateAllows 同源闸；
      // review L2：损坏行错误随行上浮，工具面与管理面同套可见性纪律）
      readReplies: async (filter, actor) => {
        const { toReplyLogView } = await import(
          '@octopi-agent/engine/harness/activation/notifications/reply-log.js'
        );
        // 调用方租户：resolveActorTenant 单源（顶层字段 + fail-loud；原 meta.tenantId
        // legacy 投影在非 JSONL/索引缺失时会静默回落 default 造成跨租户可见性错位）
        const actorTenant = await this.resolveActorTenant(actor);
        const { entries, errors } = this.requireReplyLog().list({
          ...(filter.ref === undefined ? {} : { ref: filter.ref }),
          ...(filter.endpointId === undefined ? {} : { endpointId: filter.endpointId }),
          ...(filter.includeConsumed === undefined ? {} : { includeConsumed: filter.includeConsumed }),
          ...(filter.limit === undefined ? {} : { limit: filter.limit }),
          tenantId: actorTenant,
        });
        return {
          replies: entries.map((e) => toReplyLogView(e)),
          errors,
        };
      },
      // 端点发现面（只读；arch/outbound-messaging.md §1）：按调用会话租户收口
      // （tenantGateAllows 同源闸，与 readReplies 同口径）；target 等 PII 不出
      // （send_message 返回面「不回 target」同一口径）——脱敏走 projectEndpointSummary
      // 单源（redactTarget），工具面不手抄第二套投影。
      listEndpoints: async (actor) => {
        const actorTenant = await this.resolveActorTenant(actor);
        const { tenantGateAllows } = await import(
          '@octopi-agent/engine/harness/knowledge/tenant-gate.js'
        );
        const loaded = this.requireEndpointRegistry().load();
        const { endpointSendAuthorized } = await import(
          '@octopi-agent/engine/harness/activation/notifications/types.js'
        );
        const unattended = actor.unattended === true;
        const endpoints = loaded.records
          .filter((r) => tenantGateAllows(r.endpoint.tenantId, { tenantId: actorTenant }))
          .map((r) => {
            const summary = projectEndpointSummary(r, { redactTarget: true });
            // sendable = 护栏静态资格面（enabled + 发送授权单源 endpointSendAuthorized：
            // self=已配对；peer 看调用是否无人值守）∩ 发送租户闸谓词（channelTenant
            // 同源——发送时 tenant_mismatch 的端点不在发现面报 sendable:true，不造失真）。
            // 限速是发送时动态拒绝、channel 缺 adapter 是运行态，均不在发现面预判。
            const anchorOk = this.tenantMaySendViaChannel(actorTenant, summary.channel);
            const auth = endpointSendAuthorized(r.endpoint, { unattended });
            const sendable = summary.enabled && auth.ok && anchorOk;
            return {
              id: summary.id,
              name: summary.name,
              channel: summary.channel,
              enabled: summary.enabled,
              targetMode: summary.targetMode,
              allowUnattended: summary.allowUnattended,
              pairing: { state: summary.pairing.state },
              replyPolicy: summary.replyPolicy,
              acceptReplyFrom: summary.acceptReplyFrom,
              sendable,
              ...(sendable
                ? {}
                : {
                    reason: (!summary.enabled
                      ? 'endpoint_disabled'
                      : !auth.ok
                        ? auth.reason
                        : 'tenant_mismatch') as
                      | 'endpoint_disabled'
                      | 'endpoint_not_paired'
                      | 'endpoint_unattended_denied'
                      | 'tenant_mismatch',
                  }),
            };
          });
        // 坏文件错误的可见性纪律（M1）：只报文件名 + 固定文案——不出绝对路径（宿主用户名）、
        // 不带校验层内插原值（配置片段不进模型上下文）；坏文件归属不可知按缺省归属
        //（DEFAULT，normalizeOwnerKey 同口径）过租户闸，异租户收不到（跨租户端点 id 不泄漏）
        const errors = tenantGateAllows(DEFAULT_TENANT_ID, { tenantId: actorTenant })
          ? loaded.errors.map((e) => `${basename(e.path)}: invalid endpoint file`)
          : [];
        return {
          endpoints,
          errors,
        };
      },
    };
  }

  /**
   * 管理面回复收件箱读面（arch/outbound-messaging.md §5「管理面可见」）。
   * 未认证读取 redactContent（正文/展示名不出）——私信内容与会话同敏。
   *
   * @param filter - 过滤（同 ReplyLog.list）
   * @param opts - `redactContent`：未认证读取
   * @returns 回复展示面 + 损坏行错误（上浮不吞）
   */
  async listNotificationReplies(
    filter: {
      ref?: string;
      endpointId?: string;
      channel?: string;
      includeConsumed?: boolean;
      since?: number;
      limit?: number;
    },
    opts?: { redactContent?: boolean },
  ): Promise<{ replies: unknown[]; errors: string[] }> {
    const { toReplyLogView } = await import(
      '@octopi-agent/engine/harness/activation/notifications/reply-log.js'
    );
    const { entries, errors } = this.requireReplyLog().list(filter);
    return {
      replies: entries.map((e) => toReplyLogView(e, opts)),
      errors,
    };
  }

  /** job_* 工具执行器依赖（arch/jobs.md §3.6）：桥到 JobService 唯一写者 */
  private jobToolDeps(): import(
    '@octopi-agent/engine/harness/activation/jobs/tools.js'
  ).JobToolDeps {
    const svc = this.requireJobService();
    return {
      list: () => svc.list() as unknown as unknown[],
      get: (id: string) => svc.get(id),
      create: (input) => svc.create(input as never),
      update: (id, mutate, expectedHash, opts) => svc.update(id, mutate, expectedHash, opts),
      runNow: (id) => svc.runNow(id),
      listRuns: (id, opts) => svc.listRuns(id, opts) as unknown as unknown[],
    };
  }

  async getSessionMessages(
    sessionId: string,
    options: {
      limit: number;
      cursor?: string;
      agentId?: string;
      /** backward = 从末尾向前取页（打开会话默认）；forward = 从头向后 */
      direction?: 'forward' | 'backward';
    },
  ): Promise<{
    messages: Array<Message & { index: number }>;
    nextCursor?: string;
    total: number;
    hasMore: boolean;
    /**
     * 快照边界（服务端时钟，取在读盘之前）：打开会话时在窗口内收到的事件时间戳
     * ≥ 该值才可能未被本快照覆盖，前端只重放这些事件（< 该值已反映在 messages/live 中）。
     */
    snapshotAt: number;
    /** 在途 Run 现场快照（盲窗 overlay）：未定形的流式正文 / running 工具；Run 不活跃缺省 */
    live?: import('../protocols/live-run-tracker.js').LiveRunOverlay;
  }> {
    // load 之前取边界：事件时间戳早于它表示消息落盘早于读取开始，必在本次快照内
    const snapshotAt = Date.now();
    const session = await this.store.load(sessionId);
    if (!session) {
      throw new Error(`Session "${sessionId}" not found`);
    }
    const live = this.collectLiveRun(sessionId);

    const total = session.messages.length;
    const decodeCursor = (c: string): number => Number(Buffer.from(c, 'base64').toString('utf-8'));
    const encodeCursor = (n: number): string => Buffer.from(String(n)).toString('base64');

    if (options.direction === 'backward') {
      // cursor = 本页的 exclusive end 下标；缺省 = 末尾
      const end = options.cursor ? decodeCursor(options.cursor) : total;
      const safeEnd = Number.isFinite(end) ? Math.min(Math.max(end, 0), total) : total;
      const start = Math.max(0, safeEnd - options.limit);
      const slice = session.messages.slice(start, safeEnd);
      return {
        messages: slice.map((m, i) => ({ ...m, index: start + i })),
        nextCursor: start > 0 ? encodeCursor(start) : undefined,
        total,
        hasMore: start > 0,
        snapshotAt,
        ...(live ? { live } : {}),
      };
    }

    const offset = options.cursor ? decodeCursor(options.cursor) : 0;
    const safeOffset = Number.isFinite(offset) ? Math.max(offset, 0) : 0;
    const slice = session.messages.slice(safeOffset, safeOffset + options.limit);
    const nextOffset = safeOffset + slice.length;
    return {
      messages: slice.map((m, i) => ({ ...m, index: safeOffset + i })),
      nextCursor: nextOffset < total ? encodeCursor(nextOffset) : undefined,
      total,
      hasMore: nextOffset < total,
      snapshotAt,
      ...(live ? { live } : {}),
    };
  }

  /**
   * 会话全部 user 角色消息记录（turn 定位索引用轻量投影）。
   *
   * 只做传输层过滤（role === 'user'，含机器生成的 user 角色条目）；
   * 「哪条是真实用户 turn」的语义分类由 web 层 ConversationAdapter 统一执行，
   * 服务端不复制该规则。index 为 session.messages 绝对下标（与分叉/截断口径一致）。
   * content 经 projectUserMessageContent 变换：取用户原文后截断并重新定形为合法
   * turn_start 信封——信封不得被截断破坏（engine 不变量，详见 projection.ts）；
   * metadata 原样保留，分类不受影响。
   */
  async getSessionUserMessages(
    sessionId: string,
  ): Promise<{ messages: Array<Message & { index: number }> }> {
    const session = await this.store.load(sessionId);
    if (!session) {
      throw new Error(`Session "${sessionId}" not found`);
    }
    const messages: Array<Message & { index: number }> = [];
    session.messages.forEach((m, i) => {
      if (m.role !== 'user') return;
      messages.push({ ...m, content: projectUserMessageContent(m.content), index: i });
    });
    return { messages };
  }

  /** 从流式 adapter 聚合在途 Run 现场（盲窗 overlay）；无流式 adapter 或 Run 不活跃返回 undefined */
  private collectLiveRun(sessionId: string): import('../protocols/live-run-tracker.js').LiveRunOverlay | undefined {
    for (const adapter of this.streamingAdapters) {
      const live = adapter.getLiveRun?.(sessionId);
      if (live) return live;
    }
    return undefined;
  }

  /**
   * 从历史会话切出前缀，新建分支会话（Discourse 复制，不改原会话）。
   *
   * `beforeIndex` 为 session.messages 下标，新会话包含 `[0, beforeIndex)`，
   * **不含**下标 beforeIndex 那条（落在用户气泡上 = 不含该条）。
   */
  async branchSession(
    sessionId: string,
    options: { beforeIndex: number; agentId?: string },
  ): Promise<SessionMeta> {
    const src = await this.store.load(sessionId);
    if (!src) {
      throw new Error(`Session "${sessionId}" not found`);
    }
    const beforeIndex = options.beforeIndex;
    if (!Number.isInteger(beforeIndex) || beforeIndex < 0 || beforeIndex > src.messages.length) {
      throw new Error(`beforeIndex out of range: ${beforeIndex}`);
    }

    const agentId = options.agentId ?? src.primaryAgentId ?? src.agentId;
    const newSessionId = `${agentId}-branch-${Date.now()}`;
    const now = Date.now();
    const prefix = src.messages.slice(0, beforeIndex).map((m) => ({ ...m }));

    const { readSessionCompact, writeSessionCompact } = await import(
      '@octopi-agent/engine/harness/session/compact.js'
    );
    const compactSnap = readSessionCompact(src, agentId);

    const session: SessionData = {
      id: newSessionId,
      // 分叉=复制用户数据：租户随源会话（落到 default 等同把租户数据投公共桶）
      tenantId: src.tenantId ?? src.meta.tenantId,
      agentId: src.agentId,
      primaryAgentId: src.primaryAgentId ?? src.agentId,
      preferredAgentId: src.preferredAgentId,
      meta: {
        id: newSessionId,
        agentId: src.agentId,
        tenantId: src.tenantId ?? src.meta.tenantId,
        channelId: src.meta.channelId ?? 'web',
        peerId: src.meta.peerId ?? 'web-ui',
        status: 'idle',
        createdAt: now,
        sessionStartedAt: now,
        lastInteractionAt: now,
        updatedAt: now,
      },
      messages: prefix,
      steps: [],
      // 不复制 tasks / clientToolCalls / fileReleases / 附件体；只留溯源
      metadata: {
        parentSessionId: sessionId,
        branchFromIndex: beforeIndex,
        branchedAt: now,
      },
      tasks: [],
    };
    // compact 作前缀种子（E4：写到新 session 键下，不借用）
    if (compactSnap) {
      writeSessionCompact(session, agentId, compactSnap);
    }
    // 转换记录账本随 fork 复制（内容锚点随消息复制一起存活）。复制失败降级由
    // 旧快照迁移兜底（幂等门 = 账本非空）；两者都没有则新会话从原文开始。
    {
      const { copySessionTransformDir } = await import(
        '@octopi-agent/engine/harness/session/transform-store.js'
      );
      const copied = await copySessionTransformDir(
        join(getOctopiHome(), 'sessions'),
        sessionId,
        newSessionId,
      ).catch(() => false);
      if (!copied) {
        console.warn(
          `[gateway] fork transform ledger copy failed or absent (${sessionId} -> ${newSessionId}); falls back to legacy snapshot migration`,
        );
      }
    }

    await this.store.save(newSessionId, session);
    return session.meta;
  }

  async getMemoryStats(): Promise<Record<string, unknown> | null> {
    // 预留：当前 Gateway 未持有 MemoryStore，返回 null 表示未配置。
    return null;
  }

  // ── Knowledge 源注册（OCTOPI_HOME/knowledge/knowledge.db）──

  /** 会话附件服务（OP-15；懒加载） */
  private attachmentServicePromise?: Promise<
    import('@octopi-agent/engine/harness/session/attachments/service.js').SessionAttachmentService
  >;

  /**
   * 会话附件服务（OCTOPI_HOME/sessions/&lt;sid&gt;/attachments）
   */
  async getAttachmentService(): Promise<
    import('@octopi-agent/engine/harness/session/attachments/service.js').SessionAttachmentService
  > {
    if (!this.attachmentServicePromise) {
      this.attachmentServicePromise = (async () => {
        const { SessionAttachmentService } = await import(
          '@octopi-agent/engine/harness/session/attachments/service.js'
        );
        const { getOctopiHome } = await import('@octopi-agent/engine/paths.js');
        const { join } = await import('node:path');
        const att = this.config.knowledge?.attachments;
        const documentPort = await this.getDocumentPort();
        return new SessionAttachmentService({
          sessionsDir: join(getOctopiHome(), 'sessions'),
          documentPort,
          limits: {
            ...(att?.maxFiles != null ? { maxFiles: att.maxFiles } : {}),
            ...(att?.maxFileBytes != null ? { maxFileBytes: att.maxFileBytes } : {}),
            ...(att?.maxTotalBytes != null ? { maxTotalBytes: att.maxTotalBytes } : {}),
            ...(att?.allowedExtensions?.length
              ? { allowedExtensions: att.allowedExtensions }
              : {}),
          },
        });
      })();
    }
    return this.attachmentServicePromise;
  }

  private documentPortPromise?: Promise<
    import('@octopi-agent/engine/harness/capabilities/document/types.js').DocumentPort | null
  >;

  /**
   * DocumentPort（documents.extract.enabled === false 时为 null）
   */
  async getDocumentPort(): Promise<
    import('@octopi-agent/engine/harness/capabilities/document/types.js').DocumentPort | null
  > {
    if (!this.documentPortPromise) {
      this.documentPortPromise = (async () => {
        const extract = this.config.documents?.extract;
        if (extract?.enabled === false) return null;
        const { createDocumentPortFromConfig } = await import(
          '@octopi-agent/engine/harness/capabilities/document/index.js'
        );
        return createDocumentPortFromConfig(this.config.documents);
      })();
    }
    return this.documentPortPromise;
  }

  /**
   * 列出会话附件
   */
  async listSessionAttachments(
    sessionId: string,
  ): Promise<import('@octopi-agent/engine/harness/session/attachments/types.js').SessionAttachment[]> {
    const svc = await this.getAttachmentService();
    return svc.list(sessionId);
  }

  /**
   * 会话附件限额（服务端生效值；UI 用量/软顶提示用）。
   * 当前限额为服务级全局生效（`knowledge.attachments.*`）；sessionId 预留每会话覆盖，暂不参与取值。
   */
  async getSessionAttachmentLimits(
    _sessionId: string,
  ): Promise<
    Pick<
      import('@octopi-agent/engine/harness/session/attachments/types.js').AttachmentLimits,
      'maxFiles' | 'maxFileBytes' | 'maxTotalBytes'
    >
  > {
    const svc = await this.getAttachmentService();
    const { maxFiles, maxFileBytes, maxTotalBytes } = svc.limitsConfig;
    return { maxFiles, maxFileBytes, maxTotalBytes };
  }

  /**
   * 上传会话附件（JSON + base64 或 utf8 文本）
   */
  async uploadSessionAttachments(
    sessionId: string,
    files: Array<{ name: string; mime?: string; dataBase64?: string; text?: string }>,
  ): Promise<import('@octopi-agent/engine/harness/session/attachments/types.js').SessionAttachment[]> {
    const svc = await this.getAttachmentService();
    const out: import('@octopi-agent/engine/harness/session/attachments/types.js').SessionAttachment[] = [];
    for (const f of files) {
      const data = f.dataBase64
        ? Buffer.from(f.dataBase64, 'base64')
        : Buffer.from(f.text ?? '', 'utf8');
      out.push(await svc.save(sessionId, { name: f.name, mime: f.mime, data }));
    }
    return out;
  }

  /**
   * 删除单条会话附件（若已 make-searchable 则顺带 purge Knowledge source）
   */
  async deleteSessionAttachment(sessionId: string, attachmentId: string): Promise<boolean> {
    const svc = await this.getAttachmentService();
    const item = svc.get(sessionId, attachmentId);
    if (!item) return false;
    const removed = await svc.delete(sessionId, attachmentId);
    if (removed && item.searchableSourceId) {
      try {
        await this.removeKnowledgeSource(item.searchableSourceId);
      } catch (err) {
        console.warn(
          `[Gateway] purge searchable source failed (${item.searchableSourceId}): ${err instanceof Error ? err.message : String(err)}`,
        );
      }
    }
    return removed;
  }

  /**
   * 归入项目：移动到项目 directory 源（OP-15 promote）
   */
  async promoteSessionAttachment(
    sessionId: string,
    attachmentId: string,
    opts: { projectKey: string; targetSourceId?: string },
  ): Promise<{ attachment: import('@octopi-agent/engine/harness/session/attachments/types.js').SessionAttachment; targetPath: string }> {
    const svc = await this.getAttachmentService();
    const client = await this.getKnowledgeClient();
    const all = (await client.listSources()) as unknown as Array<{
      id: string;
      kind: string;
      location: string;
      scopeRef: { level: string; key: string };
    }>;
    const sources = all.filter(
      (s) =>
        s.scopeRef.level === 'project' &&
        s.scopeRef.key === opts.projectKey &&
        (s.kind === 'directory' || s.kind === 'file' || s.kind === 'workspace'),
    );
    const target = opts.targetSourceId
      ? sources.find((s) => s.id === opts.targetSourceId)
      : sources.find((s) => s.kind === 'directory') ?? sources[0];
    if (opts.targetSourceId && !target) {
      throw new Error(`targetSourceId not found in project "${opts.projectKey}": ${opts.targetSourceId}`);
    }
    if (!target) {
      throw new Error(
        `project "${opts.projectKey}" has no directory/file source to receive the attachment; create one first`,
      );
    }

    const { rename, mkdir, access } = await import('node:fs/promises');
    const { join, dirname } = await import('node:path');
    void dirname;
    const item = svc.get(sessionId, attachmentId);
    if (!item) throw new Error(`attachment not found: ${attachmentId}`);
    const from = svc.resolveAbsolutePath(sessionId, attachmentId);
    const destDir =
      target.kind === 'file' ? dirname(target.location) : target.location;
    await mkdir(destDir, { recursive: true });
    const to = join(destDir, item.name);
    try {
      await access(to);
      throw new Error(`target already has a file named ${item.name}`);
    } catch (err) {
      if (err instanceof Error && err.message.startsWith('target already')) throw err;
      // 不存在则继续 move
    }
    await rename(from, to);
    // 若有抽取伴生且不同名，一并移动
    if (item.extractPath && item.extractPath !== item.path) {
      const fromExtract = join(svc.attachmentRoot(sessionId), item.extractPath);
      const toExtract = join(destDir, item.extractPath);
      try {
        await rename(fromExtract, toExtract);
      } catch {
        // 伴生缺失不阻断 promote
      }
    }
    const marked = await svc.markPromoted(sessionId, attachmentId, {
      projectKey: opts.projectKey,
      targetSourceId: target.id,
    });
    return { attachment: marked, targetPath: to };
  }

  /**
   * 附件升为可检索：注册 scopeRef=session 的 Knowledge source 并 ingest
   */
  async makeAttachmentSearchable(
    sessionId: string,
    attachmentId: string,
  ): Promise<{
    attachment: import('@octopi-agent/engine/harness/session/attachments/types.js').SessionAttachment;
    sourceId: string;
    status: string;
  }> {
    const svc = await this.getAttachmentService();
    const item = svc.get(sessionId, attachmentId);
    if (!item) throw new Error(`attachment not found: ${attachmentId}`);
    if (item.status === 'promoted') {
      throw new Error('attachment already promoted to project');
    }
    if (item.searchableSourceId) {
      const client = await this.getKnowledgeClient();
      try {
        const existing = (await client.getSource(
          item.searchableSourceId,
        )) as unknown as { id: string; status: string };
        if (existing) {
          return {
            attachment: item,
            sourceId: existing.id,
            status: existing.status,
          };
        }
      } catch {
        // 源已删则继续注册
      }
    }
    const abs = svc.resolveAbsolutePath(sessionId, attachmentId);
    // 租户断言（R5 残余收口，arch/multi-tenancy.md T3d 残余②）：附件源落**会话 agent 的
    // 归属租户域**（agentOwnershipTenant 单源；config agent = DEFAULT 存量域），不再无
    // claim 落 DEFAULT——多租户下他租户 agent 检索不到本租户附件
    const session = await this.store.load(sessionId);
    const agentId = session?.primaryAgentId ?? session?.agentId;
    const ownerTenant = agentId ? this.agentOwnershipTenant(agentId) : undefined;
    const source = await this.createKnowledgeSource(
      {
      kind: 'file',
      // 写入形态闸要求 canonical（location.ts assertStableCanonicalLocation）；
      // 本管线是宿主管线（显式豁免资格，见下），自行 canonical 化
      location: resolveCanonicalLocation(abs),
      scopeRef: { level: 'session', key: sessionId },
      displayName: item.name,
      description: `会话附件 · ${item.name}`,
      sync: { strategy: 'manual', enabled: true },
      },
      // 拍板 2a（2026-11-28）：附件=用户导入自己的外部文件（存于 sessions/attachments，
      // 内容非内部态机密）——宿主管线显式声明豁免资格，行级 fenceExempt 落标可查
      ownerTenant ? { tenantId: ownerTenant, isPlatformAdmin: false } : undefined,
      { fenceExemptGranted: true },
    );
    const re = await this.reindexKnowledgeSource(source.id, { full: true, watch: false });
    const marked = await svc.markSearchable(sessionId, attachmentId, source.id);
    return { attachment: marked, sourceId: source.id, status: re.status };
  }

  /**
   * 解析 chat 消息附件指针（TriggerAttachmentRef）
   */
  async resolveAttachmentRefs(
    sessionId: string,
    attachmentIds: unknown,
  ): Promise<import('@octopi-agent/engine/harness/activation/types.js').TriggerAttachmentRef[]> {
    if (!Array.isArray(attachmentIds) || attachmentIds.length === 0) return [];
    const svc = await this.getAttachmentService();
    const { join: pathJoin } = await import('node:path');
    const refs: import('@octopi-agent/engine/harness/activation/types.js').TriggerAttachmentRef[] = [];
    for (const id of attachmentIds) {
      if (typeof id !== 'string') continue;
      const item = svc.get(sessionId, id);
      if (!item || item.status === 'promoted') continue;
      const abs = svc.resolveAbsolutePath(sessionId, id);
      const extractAbs = item.extractPath
        ? pathJoin(svc.attachmentRoot(sessionId), item.extractPath)
        : abs;
      refs.push({
        id: item.id,
        name: item.name,
        mime: item.mime,
        sizeBytes: item.sizeBytes,
        path: extractAbs,
        kind: item.kind,
      });
    }
    return refs;
  }

  /**
   * Knowledge Service 运行时（懒启动 manageLocal 或远程 baseUrl）。
   */
  async getKnowledgeRuntime(): Promise<
    import('./knowledge-runtime.js').GatewayKnowledgeRuntime
  > {
    if (!this.knowledgeRuntimePromise) {
      this.knowledgeBootState = 'starting';
      this.knowledgeRuntimePromise = (async () => {
        const { GatewayKnowledgeRuntime } = await import('./knowledge-runtime.js');
        const rt = new GatewayKnowledgeRuntime();
        // 知识态镜像 ①：订阅先于 rt.start——任何迁移（含 boot 期 ready/degraded）都推送；
        // runBackend 未起时推送安全 no-op，attach 快照 + attach 后补推封剩余窗口。
        rt.onStateChange(() => this.pushKnowledgeStateToRun());
        const kn = this.config.knowledge;
        const { getOctopiHome } = await import('@octopi-agent/engine/paths.js');
        const { resolveKnowledgePaths, knowledgeTuningFromConfig } = await import(
          '@octopi-agent/engine/harness/knowledge/index.js'
        );
        const { sqliteVecOption } = await import(
          '@octopi-agent/engine/harness/memory/sqlite/sqlite-vec.js'
        );
        const paths = resolveKnowledgePaths(getOctopiHome());
        const models = {
          providers: this.config.modelProviders ?? {},
          embedding: this.config.embedding,
          rerank: this.config.rerank,
          decision: this.config.decision,
        };
        const embForVec = this.config.embedding as
          | { vectorEngine?: 'auto' | 'js' | 'sqlite-vec'; sqliteVecExtensionPath?: string }
          | undefined;
        const tuning = knowledgeTuningFromConfig(this.config.knowledge);
        await rt.start(kn?.service, {
          dataDir: paths.root ?? paths.dbPath.replace(/[/\\][^/\\]+$/, ''),
          gatewayId: process.env.OCTOPI_GATEWAY_ID ?? 'gw-local',
          // broker token 域（arch/multi-tenancy.md T3，评审 MAJ-1）：gateway = 受信 broker，
          // 读口按 x-octopi-tenant 断言收窄；否则非 default 租户 run 全被 tenant_mismatch 拒
          tenantId: PLATFORM_TENANT_ID,
          documentConfig: this.config.documents ?? null,
          models,
          embed: tuning.embed,
          ingest: tuning.ingest,
          retriever: tuning.retriever,
          // v0.98.11 闸门补线：catalog.autoDescribe 必须进 manageLocal 子进程，
          // 否则「false=不自动生成」在 Service 钩子上永远不触发（假接线）
          autoDescribe: tuning.autoDescribe,
          sqliteVec: sqliteVecOption(embForVec?.vectorEngine, embForVec?.sqliteVecExtensionPath),
          // 子进程生命周期观测：WS 可见（exited/restarting/recovered/restart_failed）；
          // recovered 后重挂 SSE 进度订阅并补扫错过的 describe-pending
          onLifecycle: (e) => void this.handleKnowledgeLifecycle(e).catch(() => undefined),
        });
        this.knowledgeRuntimeRef = rt;
        void this.startKnowledgeProgressForwarding().catch(() => undefined);
        return rt;
      })();
    }
    return this.knowledgeRuntimePromise;
  }

  /**
   * run 侧准入态推送（syncKnowledgeState 生产实现，单一出口）。
   * 失败不让调用方崩：run 侧保留旧态，warn 显式可见不静默。
   */
  private pushKnowledgeStateToRun(): void {
    const state = this.getKnowledgeState() as never;
    try {
      // MAJ-2：经 fleet fan-out 同步全部实例（knowledge 准入快照每实例一份，旧快照会 fail-open）
      void this.getRunBackend().control({ type: 'syncKnowledgeState', state }).catch((err: unknown) => {
        console.warn(
          '[Gateway] syncKnowledgeState failed:',
          err instanceof Error ? err.message : String(err),
        );
      });
    } catch (err) {
      console.warn(
        '[Gateway] syncKnowledgeState failed:',
        err instanceof Error ? err.message : String(err),
      );
    }
  }

  /**
   * Knowledge Service 生命周期观测（宿主级，自愈 2026-11-02）：
   * exited/restarting/recovered/restart_failed → WS 事件；recovered 后重挂 SSE
   * 订阅（旧连接随子进程死亡）并补扫错过的 describe-pending。
   */
  private async handleKnowledgeLifecycle(evt: {
    type: string;
    data: Record<string, unknown>;
  }): Promise<void> {
    // P0-1 gateway 侧闸：停机后生命周期事件不得反手拉起新 runtime/SSE
    if (!this.started) return;
    const ts = Date.now();
    const event = {
      type: evt.type,
      sessionId: '*',
      timestamp: ts,
      data: evt.data,
    } as unknown as AgentEvent;
    this.emitEvent(event);
    for (const adapter of this.streamingAdapters) {
      // 系统级生命周期：广播给全部 WS 会话（同 broadcastIssue）
      adapter.broadcastEvent('*', event);
    }
    if (evt.type === 'knowledge.service.recovered') {
      try {
        // 前向订阅幂等门拦的是「已挂」，旧 SSE 已死必须显式作废再重挂；
        // startKnowledgeProgressForwarding 尾部自带 sweep 补扫（勿重复调用）
        this.knowledgeProgressForward?.();
        this.knowledgeProgressForward = undefined;
        await this.startKnowledgeProgressForwarding();
      } catch {
        /* 自愈后重挂失败不影响 run；下次 recovered 再试 */
      }
    }
  }

  /**
   * v2：Gateway **不再直接**打开 knowledge.db；写/读一律经 Knowledge Service。
   * 保留方法名仅作兼容编译面，调用应改为 getKnowledgeClient()。
   */
  async getKnowledgeSourceStore(): Promise<never> {
    throw new Error('knowledge_disabled: use Knowledge Service (getKnowledgeClient)');
  }

  /**
   * Knowledge API（v2）：优先 KnowledgeClient；Service 抛可感知
   */
  async getKnowledgeClient(): Promise<
    import('@octopi-agent/engine/harness/knowledge/client.js').KnowledgeClient
  > {
    const rt = await this.getKnowledgeRuntime();
    const client = rt.knowledgeClient;
    if (!client || rt.state === 'disabled') {
      throw new Error('knowledge_disabled');
    }
    if (rt.state === 'degraded') {
      // 仍尝试调用，失败由上层降级
    }
    return client;
  }

  /** SSE → WS 转发（knowledge.index.progress）；幂等 */
  private knowledgeProgressForward?: () => void;

  async startKnowledgeProgressForwarding(): Promise<void> {
    if (this.knowledgeProgressForward) return;
    const rt = await this.getKnowledgeRuntime();
    if (rt.state === 'disabled' || !rt.knowledgeClient) return;
    const stop = await rt.subscribeProgress((evt) => {
      const event = {
        type: evt.type === 'knowledge.index.progress' ? 'knowledge.index.progress' : evt.type,
        timestamp: Date.now(),
        data: (evt.data ?? {}) as Record<string, unknown>,
      };
      this.emitEvent(event);
      for (const adapter of this.streamingAdapters) {
        adapter.broadcastEvent('*', event);
      }
      // B 方案：Service settle 发 describe-pending → gateway 代生成 LLM 描述
      const d = event.data as { type?: string; status?: string; sourceId?: string };
      if (d?.type === 'source' && d?.status === 'describe-pending' && d.sourceId) {
        this.enqueueKnowledgeDescribe(String(d.sourceId));
      }
    });
    this.knowledgeProgressForward = stop;
    // 启动补偿：处理 gateway 重启期间错过的 describe-pending（启发式已落库、待 LLM 升级）
    void this.sweepKnowledgeDescribe().catch(() => undefined);
  }

  /** LLM describe 升级队列（单飞；失败即弃，启发式保底） */
  private knowledgeDescribeQueue = new Set<string>();
  private knowledgeDescribeRunning = false;

  /**
   * models.level 选型（mini → standard）：describe 是全局后台小任务，与摘要/标题同选型面。
   * 未配置 level = LLM 描述不启用（启发式照旧）——显式配置即开启，不偷偷烧主模型。
   */
  private resolveDescribeModel(): { provider: ModelProvider; model?: string } | null {
    for (const levelName of ['mini', 'standard'] as const) {
      const primary = this.config.levels?.[levelName]?.primary;
      if (!primary) continue;
      const slash = primary.indexOf('/');
      const provider = slash > 0 ? this.providers.get(primary.slice(0, slash)) : undefined;
      if (provider) return { provider, model: primary.slice(slash + 1) };
      // 配了 level 却解析不到 provider：显式告警（勿静默），否则「LLM 描述不生效」无从排查
      console.warn(
        `[Knowledge] describe model unresolved (models.level.${levelName}=${primary}) — llm describe stays heuristic`,
      );
    }
    return null;
  }

  private enqueueKnowledgeDescribe(sourceId: string): void {
    // catalog.autoDescribe=false：全自动链（事件+sweep）整体静默；手动触发不受限
    if (this.config.knowledge?.catalog?.autoDescribe === false) return;
    if (!sourceId) return;
    this.knowledgeDescribeQueue.add(sourceId);
    void this.runKnowledgeDescribeWorker();
  }

  private async runKnowledgeDescribeWorker(): Promise<void> {
    if (this.knowledgeDescribeRunning) return;
    this.knowledgeDescribeRunning = true;
    try {
      // 活队列排水（勿用快照）：处理期间经事件/sweep 新入队的 id 也要被消费
      for (;;) {
        const next = this.knowledgeDescribeQueue.values().next();
        if (next.done) break;
        this.knowledgeDescribeQueue.delete(next.value);
        try {
          await this.upgradeKnowledgeDescribe(next.value);
        } catch (e) {
          console.warn(
            `[Knowledge] llm describe failed (${next.value}): ${e instanceof Error ? e.message : String(e)}`,
          );
        }
      }
    } finally {
      this.knowledgeDescribeRunning = false;
    }
  }

  /**
   * LLM 升级一条 generatedDescription（heuristic → llm）。
   * 素材封锁 / 未配置 models.level / LLM 失败 → 返回 false，启发式保底不动。
   */
  private async upgradeKnowledgeDescribe(sourceId: string): Promise<boolean> {
    // 先判模型再取素材：未配置 models.level 时零 HTTP/SQL 成本
    const bound = this.resolveDescribeModel();
    if (!bound) return false;
    const client = await this.getKnowledgeClient();
    const sample = await client.getDescribeSample(sourceId);
    if (sample.blocked) return false;
    const { buildKnowledgeDescribePort } = await import('./knowledge-describe.js');
    const { generateKnowledgeDescription } = await import(
      '@octopi-agent/engine/harness/knowledge/describe.js'
    );
    const { DESCRIBE_SAMPLE_MAX_CHARS } = await import(
      '@octopi-agent/engine/harness/knowledge/describe-sample.js'
    );
    const r = await generateKnowledgeDescription(sample.meta, sample.sample, {
      enabled: true,
      describePort: buildKnowledgeDescribePort(bound.provider, bound.model),
      sampleChars: DESCRIBE_SAMPLE_MAX_CHARS,
    });
    if (r.source !== 'llm') return false;
    await client.describeSource(sourceId, { description: r.description, source: 'llm' });
    return true;
  }

  /** boot sweep：补处理错过的 describe-pending（事件断线/重启窗口） */
  private async sweepKnowledgeDescribe(): Promise<void> {
    if (this.config.knowledge?.catalog?.autoDescribe === false) return;
    const client = await this.getKnowledgeClient();
    const ids = await client.listDescribePending();
    // 存量部署的启发式源可能很多：单次 boot 限量滴灌（20/boot），避免首发时全语料 LLM 花费
    // （余量留给后续 boot 补扫；不加后台定时器）
    for (const id of ids.slice(0, DESCRIBE_BOOT_SWEEP_CAP)) {
      this.enqueueKnowledgeDescribe(id);
    }
  }

  /**
   * 知识源列表 —— 经 Knowledge Service
   */
  async listKnowledgeSources(
    agentId: string,
    opts?: {
      sessionId?: string;
      scopeLevel?: 'global' | 'project' | 'session';
      projectKey?: string;
    },
    readTenantId?: string,
  ): Promise<import('@octopi-agent/engine/harness/knowledge/types.js').KnowledgeSource[]> {
    const client = await this.getKnowledgeClient();
    await client.ensurePrincipal(agentId).catch(() => undefined);
    const raw = await client.listSources({
      ...(opts?.scopeLevel ? { scopeLevel: opts.scopeLevel } : {}),
      ...(opts?.projectKey ? { projectKey: opts.projectKey } : {}),
      ...(opts?.sessionId ? { sessionId: opts.sessionId } : {}),
      ...(readTenantId ? { tenantId: readTenantId } : {}),
    });
    return raw as unknown as import('@octopi-agent/engine/harness/knowledge/types.js').KnowledgeSource[];
  }

  /**
   * 注册知识源 —— 经 Knowledge Service
   */
  async createKnowledgeSource(
    input: import('@octopi-agent/engine/harness/knowledge/types.js').KnowledgeSourceInput,
    writer?: { tenantId: string; isPlatformAdmin: boolean },
    opts?: { fenceExemptGranted?: boolean },
  ): Promise<import('@octopi-agent/engine/harness/knowledge/types.js').KnowledgeSource> {
    const allowedKinds = new Set(KNOWLEDGE_SOURCE_KINDS);
    const allowedLevels = new Set(['global', 'project', 'session']);
    if (!allowedKinds.has(input.kind)) {
      throw new Error(`invalid kind: ${input.kind}`);
    }
    if (!input.location?.trim()) {
      throw new Error('location is required');
    }
    // R5 location 租户围栏（arch/multi-tenancy.md §9.1-19；单源判定 isKnowledgeLocationAllowed）：
    // 外部世界可引；运行时内部态禁入（本租户 workspace 例外）；host 面/平台 admin 豁免。
    // 无 writer 的内部调用方（附件/恢复管线）不走围栏——宿主管线，非用户外部输入。
    if (writer) {
      const fence = isKnowledgeLocationAllowed(
        // 豁免资格（MAJOR-3a 同语义）：平台 admin 或宿主管线显式声明（opts.fenceExemptGranted）
        {
          tenantId: writer.tenantId,
          fenceExempt: writer.isPlatformAdmin || opts?.fenceExemptGranted === true,
        },
        input.kind,
        input.location,
      );
      if (!fence.allowed) {
        // 错误前缀带裁决码（MINOR-8）：knowledge_location_forbidden → 403；
        // location_invalid → 400（sendKnowledgeWriteError 按前缀映射）
        throw new Error(
          `${fence.code === 'location_forbidden' ? 'knowledge_location_forbidden' : 'location_invalid'}: ${fence.reason}`,
        );
      }
      // MAJOR-5：落库用**裁决出的 canonical**（判定与落库同一字符串，反判定后换向 TOCTOU）
      input = { ...input, location: fence.canonical };
    }
    if (!allowedLevels.has(input.scopeRef?.level)) {
      throw new Error(`invalid scopeRef.level: ${input.scopeRef?.level}`);
    }
    const client = await this.getKnowledgeClient();
    // 落域 = 写者租户（大哥 2026-11-28 拍板）；project 域源继承其项目登记行的归属域
    // （显式 claim，非静默放大——评审 M1）。
    // 归属授权（评审 R1）：域继承不得冒用他域 claim——项目行按**写者读身份**解析（本域
    // 优先、他域私有不可见），platform 公共项目仅平台 admin 可写；读不到 = 不存在/他域
    // 私有 → fail-loud，不静默影子建档
    let claim: string | undefined = writer ? writer.tenantId : undefined;
    if (input.scopeRef.level === 'project') {
      const readScope = writer
        ? writer.isPlatformAdmin
          ? PLATFORM_TENANT_ID
          : writer.tenantId
        : undefined;
      const project = (await client
        .getProject(input.scopeRef.key, readScope ? { tenantId: readScope } : undefined)
        .catch(() => null)) as { tenantId?: string } | null;
      if (writer) {
        if (!project?.tenantId) {
          throw new Error(`knowledge_project_not_found: ${input.scopeRef.key}`);
        }
        claim = project.tenantId;
        if (claim === PLATFORM_TENANT_ID && !writer.isPlatformAdmin) {
          throw new Error('registry_forbidden: platform project sources require platform admin');
        }
      } else if (project?.tenantId) {
        claim = project.tenantId;
      }
    }
    const src = await client.createSource(input as unknown as Record<string, unknown>, {
      ...(claim ? { tenantId: claim } : {}),
      // R5/MAJOR-3a 豁免资格（受信链）：host 面/平台 admin 或宿主管线（opts 内部声明）；
      // 写服务据此推导行级 fenceExempt 标记（∧ 指向内部态）
      fenceExemptGranted: writer?.isPlatformAdmin === true || opts?.fenceExemptGranted === true,
    });
    return src as unknown as import('@octopi-agent/engine/harness/knowledge/types.js').KnowledgeSource;
  }

  /**
   * 更新知识源 —— 经 Knowledge Service
   */
  async updateKnowledgeSource(
    id: string,
    patch: import('@octopi-agent/engine/harness/knowledge/types.js').KnowledgeSourcePatch,
    writer?: { tenantId: string; isPlatformAdmin: boolean },
  ): Promise<import('@octopi-agent/engine/harness/knowledge/types.js').KnowledgeSource | null> {
    const client = await this.getKnowledgeClient();
    // R5 围栏覆盖「改 location」（评审 BLOCKER-1）：与登记同一单源判定 + 同一错误码；
    // 裁决 canonical 落库（MAJOR-5，与 create 同契约）。仅 writer 在场（用户面）判定——
    // 无 writer 的宿主管线（附件/恢复）不走围栏（见 createKnowledgeSource 同注）。
    if (writer && typeof patch.location === 'string') {
      const existing = (await client
        .getSource(id)
        .catch(() => null)) as { kind?: string } | null;
      const kind = (existing?.kind ?? 'directory') as import('@octopi-agent/engine/harness/knowledge/types.js').KnowledgeSourceKind;
      const fence = isKnowledgeLocationAllowed(
        { tenantId: writer.tenantId, fenceExempt: writer.isPlatformAdmin },
        kind,
        patch.location,
      );
      if (!fence.allowed) {
        throw new Error(
          `${fence.code === 'location_forbidden' ? 'knowledge_location_forbidden' : 'location_invalid'}: ${fence.reason}`,
        );
      }
      patch = { ...patch, location: fence.canonical };
    }
    // 管理写域（评审 R3：资产域与调用者域拆开）：admin/host 按目标行归属域（运维豁免不丢），
    // 普通用户按本域，归属由服务端 assertSourceWritable 把关
    const claim = writer ? await this.manageClaimForSource(id, writer) : undefined;
    const updated = await client.patchSource(
      id,
      patch as unknown as Record<string, unknown>,
      {
        ...(claim ? { tenantId: claim } : {}),
        fenceExemptGranted: writer?.isPlatformAdmin === true,
      },
    );
    return updated as unknown as import('@octopi-agent/engine/harness/knowledge/types.js').KnowledgeSource;
  }

  /**
   * 卸载知识源 —— 经 Knowledge Service（解绑 + purge）
   */
  async removeKnowledgeSource(
    id: string,
    writer?: { tenantId: string; isPlatformAdmin: boolean },
  ): Promise<boolean> {
    const client = await this.getKnowledgeClient();
    const claim = writer ? await this.manageClaimForSource(id, writer) : undefined;
    await client.deleteSource(id, claim ? { tenantId: claim } : undefined);
    return true;
  }

  /**
   * 管理面改/删源的写域（评审 R3：资产域与调用者域拆开）：平台 admin/host 按目标行归属域
   * 操作（platform 运维豁免不丢）；普通用户按本域，归属由服务端 assertSourceWritable 把关。
   */
  private async manageClaimForSource(
    sourceId: string,
    writer: { tenantId: string; isPlatformAdmin: boolean },
  ): Promise<string> {
    if (!writer.isPlatformAdmin) return writer.tenantId;
    const client = await this.getKnowledgeClient();
    const src = (await client.getSource(sourceId).catch(() => null)) as { tenantId?: string } | null;
    return src?.tenantId ?? DEFAULT_TENANT_ID;
  }

  /**
   * Project 挂载 / Global 屏蔽 —— 经 Knowledge Service（可选）
   */
  async setKnowledgeVisibility(action: {
    op: 'assignProject' | 'unassignProject' | 'hide' | 'unhide';
    agentId: string;
    projectKey?: string;
    sourceId?: string;
  }): Promise<void> {
    const client = await this.getKnowledgeClient();
    // 写域 = 目标 agent 归属租户（arch/multi-tenancy.md §6，T3c）：visibility 行是「写入物」，
    // 必须落 agent 归属域，其 run 才可见——否则行落 DEFAULT 域、勾选显示已挂载而 agent
    // 永远看不见（假成功）。§6「挂载不出租户」由知识面写侧防绕过闸（projectGate*）按此
    // 身份 fail-loud（单源判定，勿在 gateway 复制可见性规则）。
    const tenantId = this.agentOwnershipTenant(action.agentId);
    // 幽灵 id 告警（评审 MIN-3）：既非 registry 也非运行时的 agent id = 疑似笔误/幽灵写，
    // 行落 DEFAULT 域无人可见（假成功形状）——点名告警，不静默造垃圾
    if (!this.registry?.getAgent(action.agentId as AgentId) && !this.agents.has(action.agentId)) {
      console.warn(
        `[Gateway] knowledge visibility target "${action.agentId}" is neither a registry nor a runtime agent — writing DEFAULT-domain rows`,
      );
    }
    await client.visibility(
      action.agentId,
      action.op,
      { projectKey: action.projectKey, sourceId: action.sourceId },
      { tenantId },
    );
    // 残行补偿（T3c）：租户断言收口前，管理面写入无断言、一律落 DEFAULT 域——对非 default
    // 归属 agent，那些是「面板显示已挂载/已屏蔽但 agent 看不见」的 legacy 残行，按域撤销清不掉。
    // 补偿只清 DEFAULT 域 legacy 残行（agent 本域行已由上一步按域操作）；失败不翻转主操作
    // 结果（主撤销已生效），告警点名残行可能残留——不假报「取消失败」，也不静默吞。
    const isRevoke = action.op === 'unassignProject' || action.op === 'unhide';
    if (isRevoke && tenantId !== DEFAULT_TENANT_ID) {
      try {
        await client.visibility(
          action.agentId,
          action.op,
          { projectKey: action.projectKey, sourceId: action.sourceId },
          { tenantId: DEFAULT_TENANT_ID },
        );
      } catch (err) {
        console.warn(
          `[Gateway] legacy-row compensation for ${action.op} on "${action.agentId}" failed (main revoke already applied; DEFAULT-domain residue may remain): ${err instanceof Error ? err.message : String(err)}`,
        );
      }
    }
  }

  /** agent 归属租户（arch/multi-tenancy.md §5/§6 单源，agentOwnershipTenantOf）：registry 是归属权威；config agent = DEFAULT 存量域 */
  agentOwnershipTenant(agentId: string): string {
    return agentOwnershipTenantOf(this.registry, agentId);
  }

  /**
   * Knowledge 注册表统计 —— 经 Knowledge Service
   */
  async getKnowledgeStats(agentId: string): Promise<Record<string, number>> {
    const client = await this.getKnowledgeClient();
    await client.ensurePrincipal(agentId).catch(() => undefined);
    const stats = await client.stats(agentId);
    return stats as unknown as Record<string, number>;
  }

  /**
   * 项目登记视图（先建项目再挂源）
   */
  async listKnowledgeProjects(readTenantId?: string): Promise<
    Array<{
      projectKey: string;
      displayName?: string;
      sourceCount: number;
      assignedAgentIds: string[];
    }>
  > {
    const client = await this.getKnowledgeClient();
    const rows = await client.listProjects(readTenantId ? { tenantId: readTenantId } : undefined);
    return rows as unknown as Array<{
      projectKey: string;
      displayName?: string;
      sourceCount: number;
      assignedAgentIds: string[];
    }>;
  }

  async createKnowledgeProject(
    projectKey: string,
    displayName?: string,
    visibility?: 'public' | 'private',
    tenantId?: string,
  ): Promise<void> {
    const client = await this.getKnowledgeClient();
    // 落域 = 写者租户（大哥 2026-11-28 拍板：用户建的项目/源默认挂用户所属租户）。
    // 公共项目 = platform 共享面资产：显式断言 claim 'platform' 落 platform 域
    // （arch/multi-tenancy.md §6「跨租户共享唯一合法形态」；无断言的写会降级 DEFAULT 域，
    //  永不放大成 platform 共享）
    await client.createProject(
      { projectKey, displayName, visibility },
      visibility === 'public' ? PLATFORM_TENANT_ID : tenantId,
    );
  }

  async removeKnowledgeProject(
    projectKey: string,
    writer?: { tenantId: string; isPlatformAdmin: boolean },
  ): Promise<boolean> {
    const client = await this.getKnowledgeClient();
    // 管理写域（评审 R3）：admin/host 按目标行归属域删（跨域/公共项目可管）；普通用户按
    // 本域删自己的行。removed 如实回报（评审 R7）：跨域/不存在 = false，不假报成功。
    let claim: string | undefined;
    if (writer) {
      claim = writer.tenantId;
      if (writer.isPlatformAdmin) {
        const row = (await client.getProject(projectKey).catch(() => null)) as {
          tenantId?: string;
        } | null;
        claim = row?.tenantId ?? DEFAULT_TENANT_ID;
      }
    }
    const result = (await client.deleteProject(
      projectKey,
      claim ? { tenantId: claim } : undefined,
    )) as { removed?: boolean } | null;
    return result?.removed === true;
  }

  /**
   * 单源详情 + 索引规模
   */
  async getKnowledgeSourceDetail(sourceId: string): Promise<
    | (import('@octopi-agent/engine/harness/knowledge/types.js').KnowledgeSource & {
        fileCount: number;
        chunkCount: number;
        embeddingCount: number;
        errorFileCount: number;
        skippedFileCount: number;
        assignedAgentIds: string[];
        hiddenForAgentIds: string[];
        jobControl: import('@octopi-agent/engine/harness/knowledge/ingest.js').KnowledgeJobControlState;
      })
    | null
  > {
    const client = await this.getKnowledgeClient();
    let detail: Record<string, unknown> | null = null;
    try {
      detail = (await client.getSource(sourceId)) as Record<string, unknown> | null;
    } catch {
      return null;
    }
    if (!detail) return null;
    const stats = (detail.stats ?? {}) as Record<string, number>;
    const jobControl = (detail.jobControl ?? {
      aborted: false,
      jobsQueued: 0,
      jobsRunning: 0,
      jobsCancelled: 0,
      embedMissing: false,
      canAbort: false,
      canResume: false,
    }) as import('@octopi-agent/engine/harness/knowledge/ingest.js').KnowledgeJobControlState;
    return {
      ...(detail as unknown as import('@octopi-agent/engine/harness/knowledge/types.js').KnowledgeSource),
      fileCount: Number(stats.files ?? 0),
      chunkCount: Number(stats.chunks ?? 0),
      embeddingCount: Number(stats.embeddings ?? 0),
      errorFileCount: Number(stats.errors ?? 0),
      skippedFileCount: Number(stats.skipped ?? 0),
      assignedAgentIds: (detail.assignedAgentIds as string[] | undefined) ?? [],
      hiddenForAgentIds: (detail.hiddenForAgentIds as string[] | undefined) ?? [],
      jobControl,
    };
  }

  /**
   * 源下索引文件列表 —— 经 Knowledge Service
   */
  async listKnowledgeSourceFiles(sourceId: string): Promise<
    import('@octopi-agent/engine/harness/knowledge/index-store.js').IndexedFileRecord[]
  > {
    const client = await this.getKnowledgeClient();
    const files = await client.listFiles(sourceId);
    return files as unknown as import('@octopi-agent/engine/harness/knowledge/index-store.js').IndexedFileRecord[];
  }

  /** 源文件分页：走 Service 服务端分页（禁止全量 listFiles 再本地分） */
  async listKnowledgeSourceFilesPaged(
    sourceId: string,
    opts?: {
      status?: 'indexed' | 'skipped' | 'error' | 'all';
      ext?: string;
      q?: string;
      page?: number;
      pageSize?: number;
    },
  ): Promise<{
    items: Array<
      import('@octopi-agent/engine/harness/knowledge/index-store.js').IndexedFileRecord & {
        ext: string;
      }
    >;
    total: number;
    page: number;
    pageSize: number;
    statusCounts: { indexed: number; skipped: number; error: number };
    extCounts: Array<{ ext: string; n: number }>;
  }> {
    const client = await this.getKnowledgeClient();
    return client.listFilesPaged(sourceId, opts) as unknown as Promise<{
      items: Array<
        import('@octopi-agent/engine/harness/knowledge/index-store.js').IndexedFileRecord & {
          ext: string;
        }
      >;
      total: number;
      page: number;
      pageSize: number;
      statusCounts: { indexed: number; skipped: number; error: number };
      extCounts: Array<{ ext: string; n: number }>;
    }>;
  }

  /**
   * 重做文件：强制重新解析/分块/向量
   *
   * @param sourceId - 源 id
   * @param opts.paths - 指定路径；或
   * @param opts.filter - 按当前列表筛选批量
   * @returns 入队条数
   */
  async reprocessKnowledgeFiles(
    sourceId: string,
    opts: {
      paths?: string[];
      filter?: {
        status?: string;
        ext?: string;
        q?: string;
      };
    },
  ): Promise<{
    ok: true;
    queued: number;
    alreadyActive: number;
    cleanedNonFiles: number;
    resumed: boolean;
    rejected: number;
  }> {
    const paths = opts?.paths?.filter((p) => typeof p === 'string' && p) ?? [];
    const filter = opts?.filter;
    const hasFilter =
      filter != null && (filter.status != null || filter.ext != null || filter.q != null);
    if (paths.length === 0 && !hasFilter) {
      throw new Error('bad_request: paths or filter required');
    }
    const client = await this.getKnowledgeClient();
    const data = await client.reprocess(sourceId, {
      ...(paths.length > 0 ? { paths } : {}),
      ...(hasFilter ? { filter } : {}),
    });
    return { ok: true, ...data };
  }

  /** 路径级任务/文件状态（重做完成跟踪） */
  async knowledgePathJobStates(
    sourceId: string,
    paths: string[],
  ): Promise<
    Array<{
      path: string;
      jobsActive: number;
      fileStatus: string | null;
      chunkCount: number;
      error: string | null;
      exists: boolean;
    }>
  > {
    const client = await this.getKnowledgeClient();
    const [files, jobs] = await Promise.all([
      client.listFiles(sourceId) as unknown as Promise<
        Array<{ path: string; status: string; chunkCount: number; error?: string }>
      >,
      client.jobs({ sourceId }) as unknown as Promise<
        Array<{ path?: string | null; status: string }>
      >,
    ]);
    const byPath = new Map(files.map((f) => [f.path, f]));
    const activeByPath = new Map<string, number>();
    for (const j of jobs) {
      if (!j.path) continue;
      if (j.status !== 'queued' && j.status !== 'running') continue;
      activeByPath.set(j.path, (activeByPath.get(j.path) ?? 0) + 1);
    }
    return paths.map((p) => {
      const f = byPath.get(p);
      return {
        path: p,
        jobsActive: activeByPath.get(p) ?? 0,
        fileStatus: f?.status ?? null,
        chunkCount: f?.chunkCount ?? 0,
        error: f?.error ?? null,
        exists: Boolean(f),
      };
    });
  }

  /**
   * 按路径列 chunk（管理面预览）
   */
  async listKnowledgeChunks(agentId: string, sourceId: string, path: string): Promise<
    Array<{
      id: string;
      path: string;
      text: string;
      startLine: number;
      endLine: number;
    }>
  > {
    const client = await this.getKnowledgeClient();
    await client.ensurePrincipal(agentId).catch(() => undefined);
    const rows = await client.listChunks(agentId, sourceId, path);
    return rows.map((r) => ({
      id: r.id,
      path: r.path,
      text: r.text,
      startLine: r.startLine,
      endLine: r.endLine,
    }));
  }

  /**
   * 宿主直搜（管理面试搜；effective view）—— Knowledge Service
   */
  async searchKnowledge(
    query: string,
    opts: { agentId: string; sessionId?: string; limit?: number; readTenantId?: string },
  ): Promise<import('@octopi-agent/engine/harness/knowledge/retriever.js').HybridSearchResult> {
    const client = await this.getKnowledgeClient();
    await client.ensurePrincipal(opts.agentId).catch(() => undefined);
    const data = await client.search(opts.agentId, query, {
      sessionId: opts.sessionId,
      limit: opts.limit,
      tenantId: opts.readTenantId,
    });
    return data as unknown as import('@octopi-agent/engine/harness/knowledge/retriever.js').HybridSearchResult;
  }

  /**
   * 会话视图 overlay —— 经 Knowledge Service
   */
  async getKnowledgeSessionVisibility(
    agentId: string,
    sessionId: string,
    readTenantId?: string,
  ): Promise<import('@octopi-agent/engine/harness/knowledge/types.js').KnowledgeSessionVisibilityItem[]> {
    const client = await this.getKnowledgeClient();
    await client.ensurePrincipal(agentId).catch(() => undefined);
    const rows = await client.sessionVisibility(
      agentId,
      sessionId,
      readTenantId ? { tenantId: readTenantId } : undefined,
    );
    return rows as unknown as import('@octopi-agent/engine/harness/knowledge/types.js').KnowledgeSessionVisibilityItem[];
  }

  async setKnowledgeSessionVisibility(
    agentId: string,
    sessionId: string,
    item: import('@octopi-agent/engine/harness/knowledge/types.js').KnowledgeSessionVisibilityInput,
  ): Promise<void> {
    const client = await this.getKnowledgeClient();
    // overlay 行是「写入物」，落 agent 归属域（arch/multi-tenancy.md §6，§9.1-15 收口，
    // 与 setKnowledgeVisibility 同规则）
    await client.setSessionVisibility(
      agentId,
      {
        sessionId,
        targetType: item.targetType,
        targetId: item.targetId,
        op: item.op,
      },
      { tenantId: this.agentOwnershipTenant(agentId) },
    );
  }

  async replaceKnowledgeSessionVisibility(
    agentId: string,
    sessionId: string,
    items: readonly import('@octopi-agent/engine/harness/knowledge/types.js').KnowledgeSessionVisibilityInput[],
  ): Promise<void> {
    const client = await this.getKnowledgeClient();
    const tenantId = this.agentOwnershipTenant(agentId);
    // Service 侧 PUT replace（先清后写），不在 Gateway 循环 upsert；落域同 set（§9.1-15）
    await client.replaceSessionVisibility(
      agentId,
      sessionId,
      items.map((i) => ({ targetType: i.targetType, targetId: i.targetId, op: i.op })),
      { tenantId },
    );
    // 残行补偿（评审 R8，与 clear 同规则）：replace 只清断言域——legacy DEFAULT overlay 行
    // 随一次 DEFAULT 域 clear 清掉（不重写）。失败不翻转主操作，告警点名。
    if (tenantId !== DEFAULT_TENANT_ID) {
      try {
        await client.clearSessionVisibility(agentId, sessionId, undefined, {
          tenantId: DEFAULT_TENANT_ID,
        });
      } catch (err) {
        console.warn(
          `[Gateway] legacy-row compensation for replaceSessionVisibility on "${agentId}" failed (main replace already applied; DEFAULT-domain residue may remain): ${err instanceof Error ? err.message : String(err)}`,
        );
      }
    }
  }

  async clearKnowledgeSessionVisibility(
    agentId: string,
    sessionId: string,
    target?: {
      targetType: import('@octopi-agent/engine/harness/knowledge/types.js').KnowledgeVisibilityTargetType;
      targetId: string;
    },
  ): Promise<void> {
    const client = await this.getKnowledgeClient();
    const tenantId = this.agentOwnershipTenant(agentId);
    await client.clearSessionVisibility(agentId, sessionId, target, { tenantId });
    // 残行补偿（T3c 同款）：断言收口前的 DEFAULT 域 legacy overlay 行按域清不掉；撤销是
    // 纯减可见方向，追加一次 DEFAULT 域清理。失败不翻转主操作（主清理已生效），告警点名。
    if (tenantId !== DEFAULT_TENANT_ID) {
      try {
        await client.clearSessionVisibility(agentId, sessionId, target, {
          tenantId: DEFAULT_TENANT_ID,
        });
      } catch (err) {
        console.warn(
          `[Gateway] legacy-row compensation for clearSessionVisibility on "${agentId}" failed (main clear already applied; DEFAULT-domain residue may remain): ${err instanceof Error ? err.message : String(err)}`,
        );
      }
    }
  }

  /**
   * Agent 级 base 可见性摘要（排查辅视图；不含会话 overlay）
   */
  async getKnowledgeVisibility(agentId: string): Promise<{
    hiddenSourceIds: string[];
    globalSources: Array<
      import('@octopi-agent/engine/harness/knowledge/types.js').KnowledgeSource & { hiddenForAgent: boolean }
    >;
    assignedProjects: Array<{
      projectKey: string;
      displayName?: string;
      sourceCount: number;
      assignedAgentIds: string[];
      sources: import('@octopi-agent/engine/harness/knowledge/types.js').KnowledgeSource[];
    }>;
    unassignedProjects: Array<{
      projectKey: string;
      displayName?: string;
      sourceCount: number;
      assignedAgentIds: string[];
    }>;
  }> {
    const client = await this.getKnowledgeClient();
    await client.ensurePrincipal(agentId).catch(() => undefined);
    const vis = await client.getVisibility(agentId);
    const sources = (await client.listSources()) as unknown as Array<
      import('@octopi-agent/engine/harness/knowledge/types.js').KnowledgeSource
    >;
    const projects = (await client.listProjects()) as Array<{
      projectKey: string;
      displayName?: string;
      sourceCount: number;
      assignedAgentIds: string[];
    }>;
    const hiddenSet = new Set(vis.hiddenSourceIds ?? []);
    const assignedKeys = new Set(vis.assignedProjects ?? []);
    const sourcesOfProject = (key: string) =>
      sources.filter((s) => s.scopeRef?.level === 'project' && s.scopeRef?.key === key);
    const isMountedForAgent = (p: { projectKey: string; assignedAgentIds: string[] }) =>
      assignedKeys.has(p.projectKey) || p.assignedAgentIds.includes(agentId);

    return {
      hiddenSourceIds: vis.hiddenSourceIds ?? [],
      globalSources: sources
        .filter((s) => s.scopeRef?.level === 'global')
        .map((s) => ({ ...s, hiddenForAgent: hiddenSet.has(s.id) })),
      assignedProjects: projects.filter(isMountedForAgent).map((p) => ({
        projectKey: p.projectKey,
        displayName: p.displayName,
        sourceCount: p.sourceCount,
        assignedAgentIds: p.assignedAgentIds,
        sources: sourcesOfProject(p.projectKey),
      })),
      unassignedProjects: projects
        .filter((p) => !isMountedForAgent(p))
        .map((p) => ({
          projectKey: p.projectKey,
          displayName: p.displayName,
          sourceCount: p.sourceCount,
          assignedAgentIds: p.assignedAgentIds,
        })),
    };
  }

  /**
   * 提升候选（阈值来自 knowledge.promotion.metrics；stewardOnConverge=false 不产出）
   */
  async getKnowledgePromotionCandidates(): Promise<
    import('@octopi-agent/engine/harness/knowledge/hit-log.js').PromotionCandidate[]
  > {
    const promotion = this.config.knowledge?.promotion;
    // stewardOnConverge=false 不产出候选（v0.51 collectOnConverge 语义：避免假配置）
    if (promotion?.stewardOnConverge === false) return [];
    const client = await this.getKnowledgeClient();
    return (await client.promotionCandidates({
      minSessions: promotion?.metrics?.minSessions,
      minHits: promotion?.metrics?.minHits,
    })) as import('@octopi-agent/engine/harness/knowledge/hit-log.js').PromotionCandidate[];
  }

  /**
   * v2：ingest 移入 Knowledge Service 内；Gateway 不再持有
   */
  async getKnowledgeIngest(): Promise<never> {
    throw new Error('knowledge_disabled: ingest runs in Knowledge Service');
  }

  /**
   * 触发源索引 —— 经 Knowledge Service 委派；HTTP 即刻返回 indexing，不等待整库 parse 完成（大目录会挂住请求且与 UI 轮询读库争用）。
   */
  async reindexKnowledgeSource(
    sourceId: string,
    opts?: { full?: boolean; watch?: boolean },
  ): Promise<{ ok: true; sourceId: string; status: string }> {
    const client = await this.getKnowledgeClient();
    await client.reindex(sourceId);
    return { ok: true, sourceId, status: 'indexing' };
  }

  /**
   * 手动知识索引任务（abort）—— 经 Knowledge Service
   */
  async abortKnowledgeJobs(sourceId?: string): Promise<{
    ok: true;
    cancelledQueued: number;
    abortedRunning: number;
    runningJobs: number;
  }> {
    const client = await this.getKnowledgeClient();
    try {
      const r = (await client.abort(sourceId)) as Record<string, number | boolean>;
      return {
        ok: true,
        cancelledQueued: Number(r.cancelledQueued ?? r.jobsCancelled ?? 0),
        abortedRunning: Number(r.abortedRunning ?? 0),
        runningJobs: Number(r.runningJobs ?? r.jobsRunning ?? 0),
      };
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      if (msg.startsWith('knowledge_http_timeout')) {
        throw new Error(
          `Knowledge Service 无响应（${msg}）；中止指令未确认。若索引卡住请重启 Gateway/Service。`,
        );
      }
      throw err;
    }
  }

  /**
   * /继续索引（resume）—— 经 Knowledge Service
   */
  async resumeKnowledgeJobs(sourceId?: string): Promise<{
    ok: true;
    restoredCancelled: number;
    embedQueued: number;
  }> {
    const client = await this.getKnowledgeClient();
    const r = (await client.resume(sourceId)) as Record<string, number>;
    return {
      ok: true,
      restoredCancelled: r.restoredCancelled ?? 0,
      embedQueued: r.embedQueued ?? 0,
    };
  }

  /**
   * 手动触发 describe：LLM 升级优先（models.level 已配置时），否则/失败回退 Service 启发式。
   * 手动路径不受 catalog.autoDescribe 闸门约束（闸门只管全自动链）。
   */
  async autoDescribeKnowledgeSource(sourceId: string): Promise<void> {
    if (await this.upgradeKnowledgeDescribe(sourceId)) return;
    const client = await this.getKnowledgeClient();
    await client.describeSource(sourceId);
  }

  /**
   * 读取会话最近一次七层装配快照（产品 Context 面板）
   *
   * 所有权：Gateway Map = 产品路径（与 observer.level 无关，始终写入）；
   * ObserverHub 在 observer 开启时另行快照（Run 观测）。
   *
   * @param sessionId - 会话 id
   * @returns 快照；尚未装配过则为 null
   */
  getSessionContextLayers(sessionId: string): ContextLayersSnapshot | null {
    return this.lastContextLayers.get(sessionId) ?? null;
  }

  /**
   * 产品 Observer Hub（Run 观测）
   */
  getObserverHub(): ObserverHub {
    return this.observerHub;
  }

  /**
   * 会话最近一次 Run 观测投影
   *
   * @param sessionId - 会话 id
   * @returns RunObservatorySnapshot；无记录或面板关闭时 null
   */
  getSessionRunObservatory(sessionId: string): RunObservatorySnapshot | null {
    return this.observerHub.getRunObservatory(sessionId);
  }

  /**
   * Run messages 快照（摘要 + 配置允许时的全文）
   *
   * @param sessionId - 会话 id
   * @param options - phase / runId
   * @returns 快照或 null
   */
  getSessionRunMessages(
    sessionId: string,
    options?: { phase?: 'entry' | 'final' | 'llm'; runId?: string; view?: 'workspace' | 'llm' },
  ): RunMessagesSnapshot | null {
    return this.observerHub.getRunMessages(sessionId, options);
  }

  /**
   * 读取 Agent 七层数据面健康（store 计数）
   *
   * 优先：已 build 的 contextHealth probe
   * 回退：按 agent.home 直接扫 skills / agent.db（不依赖懒构建）
   *
   * @param agentId - Agent id
   * @returns 健康快照
   */
  async getAgentContextHealth(agentId: string): Promise<import('@octopi-agent/engine/harness/context/layer-health.js').ContextLayerHealth> {
    // run 侧探针（control contextHealth）；未装载/无探针走下方文件扫描回退（同旧语义）
    const res = await this.getRunBackend().control({ type: 'contextHealth', agentId });
    if (res.ok && res.result) {
      return res.result as import('@octopi-agent/engine/harness/context/layer-health.js').ContextLayerHealth;
    }
    const def = this.agents.get(agentId);
    if (def?.home) {
      const { probeAgentHomeHealth } = await import('@octopi-agent/engine/harness/context/layer-health.js');
      return probeAgentHomeHealth(agentId, expandHomePath(def.home.trim()));
    }
    const { probeContextLayerHealth } = await import('@octopi-agent/engine/harness/context/layer-health.js');
    return probeContextLayerHealth({ agentId, personaLoaded: false });
  }

  /**
   * 产品 Context 面板路径：始终写入 Map（与 observer.level 无关）。
   *
   * Observer Hub 采样归 **Runner.emitObserved**（以及 Builder ContextEngine emit 回调）；
   * Gateway **不要**再 `hub.ingestEvent`，否则 timeline/lifecycle 会双计。
   */
  private rememberContextLayers(sessionId: string, event: AgentEvent): void {
    const data = event.data as
      | {
          manifest?: AssembleManifest;
          enabledLayerIds?: ContextLayerId[];
          query?: string;
          assembledAt?: number;
          fallback?: boolean;
          fallbackError?: string;
        }
      | undefined;
    if (!data?.manifest) return;
    if (
      !this.lastContextLayers.has(sessionId) &&
      this.lastContextLayers.size >= Gateway.MAX_CONTEXT_LAYERS_SESSIONS
    ) {
      const oldest = this.lastContextLayers.keys().next().value;
      if (oldest !== undefined) this.lastContextLayers.delete(oldest);
    }
    this.lastContextLayers.set(
      sessionId,
      buildContextLayersSnapshot({
        manifest: data.manifest,
        enabledLayerIds: data.enabledLayerIds,
        query: data.query,
        assembledAt: data.assembledAt ?? event.timestamp,
        fallback: data.fallback,
        fallbackError: data.fallbackError,
      }),
    );
  }

  /**
   * turn_context 消息插槽（knowledge_grounding / session_attachments）→ 合并进会话快照。
   * 层快照尚未到达（乱序）时以空快照承载插槽，避免插槽静默不可见。
   */
  private rememberContextSlots(sessionId: string, event: AgentEvent): void {
    const data = event.data as { slots?: MessageSlotView[] } | undefined;
    if (!data?.slots) return;
    if (
      !this.lastContextLayers.has(sessionId) &&
      this.lastContextLayers.size >= Gateway.MAX_CONTEXT_LAYERS_SESSIONS
    ) {
      const oldest = this.lastContextLayers.keys().next().value;
      if (oldest !== undefined) this.lastContextLayers.delete(oldest);
    }
    const base = this.lastContextLayers.get(sessionId) ?? emptyContextLayersSnapshot(sessionId);
    this.lastContextLayers.set(sessionId, withMessageSlots(base, data.slots));
  }

  async queryMemory(_options: { q: string; limit: number }): Promise<Record<string, unknown> | null> {
    return null;
  }

  listPendingApprovals(sessionId?: string): PendingApprovalView[] {
    const all = Array.from(this.pendingApprovals.values());
    return sessionId ? all.filter((a) => a.sessionId === sessionId) : all;
  }

  /**
   * 挂起审批并等待 UI 作答（SEC-7 唯一确认通道）。
   * 无人值守 / 取消 → deny（fail-closed）。
   */
  requestApproval(input: {
    sessionId: string;
    agentId: string;
    request: Omit<PendingApprovalRequest, 'id'>;
    timeoutMs?: number;
  }): Promise<HitlDecision | import('@octopi-agent/core/types/tools.js').ConfirmOutcome> {
    const id = randomUUID();
    const timeoutMs = input.timeoutMs ?? 120_000;
    const createdAt = Date.now();
    const view: PendingApprovalView = {
      id,
      sessionId: input.sessionId,
      agentId: input.agentId,
      request: { ...input.request, id },
      status: 'pending',
      createdAt,
      // 决策截止 = 引擎确认窗（timeoutMs）；窗口一关，迟到点击只记 rejected/late——
      // 审批账本与 ops 审计（confirm_timeout）必须是同一个故事
      deadlineAt: timeoutMs > 0 ? createdAt + timeoutMs : undefined,
    };
    return new Promise((resolve) => {
      let settled = false;
      let timer: ReturnType<typeof setTimeout> | undefined;
      const finish = (
        decision: HitlDecision | import('@octopi-agent/core/types/tools.js').ConfirmOutcome,
      ) => {
        if (settled) return;
        settled = true;
        if (timer) clearTimeout(timer);
        this.approvalResolvers.delete(id);
        resolve(decision);
      };
      this.pendingApprovals.set(id, view);
      this.approvalResolvers.set(id, finish);
      // 先广播再淘汰：淘汰只会删更旧的条目，不会波及刚插入的 view
      this.broadcastApprovalEvent(view);
      this.evictOldApprovals(id);
      // ops P5 双通道：gateway 事件（上方广播）+ webhook 推送（失败只告警，另一通道仍在）
      this.notifyHitlWebhook(view, timeoutMs);
      // H4 审批回调面：来源是渠道 Run 时同步把审批送到渠道会话
      void this.deliverApprovalToChannel(id, view);
      if (timeoutMs > 0) {
        // 到点即 settle deny（fail-closed）；deadlineAt 同一时刻，之后的点击只会得到 rejected/late。
        // 与引擎 askWithTimeout 同值：本进程定时器按注册序触发，引擎侧先注册必先定案，
        // 故超时标签永远如实是 confirm_timeout，不会被 gateway 的 deny 抢标
        timer = setTimeout(() => {
          const pending = this.pendingApprovals.get(id);
          if (pending && pending.status === 'pending') {
            pending.status = 'rejected';
            pending.decisionReason = 'timeout';
            pending.decidedAt = Date.now();
            pending.updatedAt = pending.decidedAt;
            this.broadcastApprovalEvent(pending);
          }
          this.dropChannelApproval(id, '已超时（拒绝）');
          // 超时 ≠ 人工拒绝：带 reason 回给引擎（effect 通道无引擎窗，靠它如实标注）
          finish({ decision: 'deny', reason: 'timeout' });
        }, timeoutMs);
        // 不阻塞进程退出；resolver 命中时 timer 成为 no-op
        timer.unref?.();
      }
    });
  }

  resolvePendingApproval(
    approvalId: string,
    input: {
      action: 'approve' | 'reject';
      scope?: ApprovalScope;
      reason?: string;
      /** ops P5：谁批的（宿主归因；未知缺省） */
      approver?: string;
      /** ops P5：经哪条通道（缺省 gateway；webhook 回执标 webhook） */
      channel?: 'gateway' | 'webhook' | 'channel';
    },
  ): PendingApprovalView | null {
    const approval = this.pendingApprovals.get(approvalId);
    if (!approval || approval.status !== 'pending') return null;

    const now = Date.now();
    // 迟到决策（引擎确认窗已关）：如实记 rejected/late 并记录点击者，绝不补记 approved——
    // 否则审批账本说「批了」而 ops 审计说 confirm_timeout，两个故事（正是要治的病）
    if (approval.deadlineAt !== undefined && now > approval.deadlineAt) {
      approval.status = 'rejected';
      approval.decisionReason = 'late';
      approval.decidedAt = now;
      approval.updatedAt = now;
      approval.decidedBy = input.approver;
      approval.decisionChannel = input.channel ?? 'gateway';
      const lateFinish = this.approvalResolvers.get(approvalId);
      this.approvalResolvers.delete(approvalId);
      lateFinish?.('deny');
      this.dropChannelApproval(approvalId, '已过期（拒绝）');
      this.broadcastApprovalEvent(approval);
      return approval;
    }
    const scope: ApprovalScope =
      input.action === 'approve' ? (input.scope ?? 'once') : 'once';
    approval.status = input.action === 'approve' ? 'approved' : 'rejected';
    approval.decisionReason = input.reason;
    approval.decisionScope = input.action === 'approve' ? scope : undefined;
    approval.decidedAt = now;
    approval.updatedAt = now;
    // 确认人身份入账（P5）：谁批的、经哪条通道——与决策一起定格
    approval.decidedBy = input.approver;
    approval.decisionChannel = input.channel ?? 'gateway';

    const decision: HitlDecision =
      input.action !== 'approve'
        ? 'deny'
        : scope === 'session'
          ? 'approve_session'
          : scope === 'always'
            ? 'approve_always'
            : 'approve';
    const finish = this.approvalResolvers.get(approvalId);
    this.approvalResolvers.delete(approvalId);
    this.dropChannelApproval(approvalId, this.channelApprovalLabel(input.action, scope));
    finish?.({
      decision,
      approver: input.approver,
      channel: approval.decisionChannel,
    });
    this.broadcastApprovalEvent(approval);
    return approval;
  }

  /**
   * ops P5 双通道之 webhook：把待确认推送到 owner 侧端点（HMAC-SHA256 签名）。
   * 失败只告警——gateway 通道（WS 广播 + `/approvals`）仍在；两通道全失时靠超时 deny 兜底。
   */
  private notifyHitlWebhook(view: PendingApprovalView, timeoutMs: number): void {
    const hook = this.config.hitlWebhook;
    if (!hook?.url) return;
    const body = JSON.stringify({
      approvalId: view.id,
      sessionId: view.sessionId,
      agentId: view.agentId,
      request: view.request,
      deadlineAt: Date.now() + timeoutMs,
      decide: {
        method: 'POST',
        path: `/api/v1/approvals/${view.id}`,
        fields: ['action', 'scope', 'approver'],
        note: 'set channel=webhook on the decision so the approver is attributed to this channel',
      },
    });
    void fetch(hook.url, {
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        ...(hook.secret
          ? {
              'x-octopi-signature': `sha256=${createHmac('sha256', hook.secret).update(body).digest('hex')}`,
            }
          : {}),
      },
      body,
      signal: AbortSignal.timeout(5000),
    }).catch((err) => {
      console.warn(
        `[Gateway] HITL webhook notify failed (${view.id}): ${err instanceof Error ? err.message : String(err)}`,
      );
    });
  }

  /** 会话结束时取消未决审批（fail-closed deny） */
  cancelPendingApprovals(sessionId: string): void {
    for (const [id, a] of this.pendingApprovals) {
      if (a.sessionId !== sessionId || a.status !== 'pending') continue;
      const now = Date.now();
      a.status = 'rejected';
      a.decisionReason = 'cancelled';
      a.decidedAt = now;
      a.updatedAt = now;
      const finish = this.approvalResolvers.get(id);
      this.approvalResolvers.delete(id);
      this.dropChannelApproval(id, '已取消（Run 中止）');
      // 取消 ≠ 人工拒绝：带来源标注（引擎据此如实报 aborted，不冒充人工拒绝）
      finish?.({ decision: 'deny', reason: 'cancelled' });
      this.broadcastApprovalEvent(a);
    }
  }

  /** 丢掉该 session 的 HITL session-scope 缓存（always 保留） */
  private clearHitlSessionCache(sessionId: string): void {
    defaultHitlCache.clearSession(sessionId);
  }

  /** 进程退出：全部未决审批 / 问题 fail-closed */
  private cancelAllPendingHitl(): void {
    for (const sessionId of new Set(
      [...this.pendingApprovals.values(), ...this.pendingQuestions.values()].map((x) => x.sessionId),
    )) {
      this.cancelPendingApprovals(sessionId);
      this.cancelPendingQuestions(sessionId);
    }
  }

  /**
   * 淘汰超额审批。`keepId` 为刚插入的条目，永不淘汰。
   * 被淘汰的 pending 会标 rejected + 广播，避免 UI 残卡。
   */
  private evictOldApprovals(keepId: string): void {
    const MAX_APPROVALS = 256;
    if (this.pendingApprovals.size <= MAX_APPROVALS) return;
    const terminal = [...this.pendingApprovals.values()]
      .filter((a) => a.status !== 'pending')
      .sort((a, b) => (a.updatedAt ?? a.createdAt) - (b.updatedAt ?? b.createdAt));
    for (const a of terminal) {
      if (this.pendingApprovals.size <= MAX_APPROVALS) break;
      this.pendingApprovals.delete(a.id);
    }
    if (this.pendingApprovals.size > MAX_APPROVALS) {
      const oldest = [...this.pendingApprovals.values()]
        .filter((a) => a.status === 'pending' && a.id !== keepId)
        .sort((a, b) => a.createdAt - b.createdAt);
      for (const a of oldest) {
        if (this.pendingApprovals.size <= MAX_APPROVALS) break;
        const now = Date.now();
        a.status = 'rejected';
        a.decisionReason = 'evicted';
        a.decidedAt = now;
        a.updatedAt = now;
        this.pendingApprovals.delete(a.id);
        const finish = this.approvalResolvers.get(a.id);
        this.approvalResolvers.delete(a.id);
        this.dropChannelApproval(a.id, '已取消（淘汰）');
        // 取消 ≠ 人工拒绝：带来源标注（同上）
        finish?.({ decision: 'deny', reason: 'cancelled' });
        this.broadcastApprovalEvent(a);
      }
    }
  }

  private broadcastApprovalEvent(approval: PendingApprovalView): void {
    const event = {
      type: approval.status === 'pending' ? 'approval.pending' : 'approval.resolved',
      sessionId: approval.sessionId,
      agentId: approval.agentId,
      timestamp: Date.now(),
      data: { approval },
    } as unknown as AgentEvent;
    this.emitEvent(event);
    for (const adapter of this.streamingAdapters) {
      adapter.broadcastEvent(approval.sessionId, event, approval.agentId);
    }
  }

  // ================================================================
  // ask_user：pending questions（工具等待用户回答）
  // ================================================================

  listPendingQuestions(sessionId?: string): PendingQuestionView[] {
    const all = Array.from(this.pendingQuestions.values());
    return sessionId ? all.filter((q) => q.sessionId === sessionId) : all;
  }

  /**
   * 把 ask_user 挂成 pending question，并等待 UI 作答。
   * 供 daemon / builder 注入 AskUserCallback 使用。
   */
  askUser(input: {
    sessionId: string;
    agentId: string;
    question: string;
    options?: string[];
  }): Promise<string> {
    const id = randomUUID().slice(0, 8);
    const view: PendingQuestionView = {
      id,
      sessionId: input.sessionId,
      agentId: input.agentId,
      question: input.question,
      options: input.options,
      status: 'pending',
      createdAt: Date.now(),
    };
    // 先注册 waiter 再广播：emitEvent 同步跑 listener，
    // 若 listener 在事件里立即 resolvePendingQuestion，resolver 必须已在位
    return new Promise<string>((resolve) => {
      this.pendingQuestions.set(id, view);
      this.questionResolvers.set(id, resolve);
      this.evictOldQuestions();
      this.broadcastQuestionEvent(view);
      // H4：来源是渠道 Run 时同步把问题送回渠道会话（失败降级为仅 Web UI，留痕）
      void this.deliverQuestionToChannel(id, view);
    });
  }

  private channelQuestionKey(channel: string, conversationId: string): string {
    return `${channel}:${conversationId.trim().toLowerCase()}`;
  }

  /** H4：把 ask_user 问题发到来源渠道（文本 + 编号选项），登记单飞待答。 */
  private async deliverQuestionToChannel(
    questionId: string,
    view: PendingQuestionView,
  ): Promise<void> {
    const origin = this.channelRunOrigins.get(view.sessionId);
    if (!origin) return;
    const adapter = this.channels.get(origin.channel);
    if (!adapter) {
      console.warn(
        `[Gateway] ask_user channel delivery skipped: channel "${origin.channel}" is not registered`,
      );
      return;
    }
    const key = this.channelQuestionKey(origin.channel, origin.conversationId);
    if (this.channelPendingQuestions.has(key)) {
      console.warn(
        `[Gateway] ask_user channel delivery skipped: ${origin.channel}:${origin.conversationId} already has a pending question`,
      );
      return;
    }
    const lines = [view.question];
    if (view.options && view.options.length > 0) {
      lines.push('');
      view.options.forEach((opt, i) => lines.push(`${i + 1}. ${opt}`));
      lines.push('');
      lines.push('Reply with the number or your answer.');
    }
    // M2：先同步占位（单飞判定与登记之间不跨 await），再异步发送；
    // 发送期间被结算/取消则在返回后发现登记已不在，不再复活。
    const entry: {
      kind: 'question';
      questionId: string;
      sessionId: string;
      channel: string;
      conversationId: string;
      senderId: string;
      options?: string[];
      messageId?: string;
      card?: ChannelQuestionCard;
    } = {
      kind: 'question',
      questionId,
      sessionId: view.sessionId,
      channel: origin.channel,
      conversationId: origin.conversationId,
      senderId: origin.senderId,
      ...(view.options === undefined ? {} : { options: view.options }),
    };
    this.channelPendingQuestions.set(key, entry);
    if (
      view.options !== undefined &&
      view.options.length > 0 &&
      adapter.capabilities?.cards === true &&
      typeof adapter.sendQuestionCard === 'function'
    ) {
      const card: ChannelQuestionCard = { question: view.question, options: [...view.options], contextId: questionId };
      try {
        const receipt = await adapter.sendQuestionCard(origin.conversationId, card);
        const id = (receipt as { providerMessageId?: unknown } | void)?.providerMessageId;
        const providerMessageId = typeof id === 'string' && id !== '' ? id : undefined;
        if (this.channelPendingQuestions.get(key) !== entry) {
          // 卡片发出前已被结算/取消：不再登记，尽力回显已处理
          if (providerMessageId !== undefined) {
            this.markChannelCardBestEffort(origin.channel, origin.conversationId, providerMessageId, card, '已处理');
          }
          return;
        }
        entry.card = card;
        if (providerMessageId !== undefined) entry.messageId = providerMessageId;
        return;
      } catch (error) {
        if (this.channelPendingQuestions.get(key) !== entry) return;
        console.warn(
          `[Gateway] ask_user question card failed (${origin.channel}:${origin.conversationId}), falling back to text: ${error instanceof Error ? error.message : String(error)}`,
        );
      }
    }
    try {
      await adapter.send({
        channel: origin.channel,
        conversationId: origin.conversationId,
        content: lines.join('\n'),
        replyToId: origin.messageId,
      });
    } catch (error) {
      // 发送失败：撤回渠道待答登记，保留 Web UI 通道（留痕不静默）
      if (this.channelPendingQuestions.get(key) === entry) this.channelPendingQuestions.delete(key);
      console.warn(
        `[Gateway] ask_user channel delivery failed (${origin.channel}:${origin.conversationId}): ${error instanceof Error ? error.message : String(error)}`,
      );
    }
  }

  /**
   * F6：卡片按钮点击 → 认领渠道待答（同会话 + 同提问人），回显已选并唤醒 ask_user。
   */
  private async handleChannelInteraction(evt: ChannelInteraction): Promise<void> {
    const key = this.channelQuestionKey(evt.channel, evt.conversationId);
    const pending = this.channelPendingQuestions.get(key);
    if (!pending) return;
    // M4：同会话+原提问人，空 userId 一律拒绝（不 fail-open）
    if (evt.userId === '' || evt.userId !== pending.senderId) return;
    // M1：旧卡片防护——contextId 与卡片消息 id 必须匹配当前待答
    if (pending.card !== undefined && evt.contextId !== pending.card.contextId) return;
    if (pending.messageId !== undefined && evt.messageId !== undefined && evt.messageId !== pending.messageId) {
      return;
    }
    const answer = typeof evt.answer === 'string' ? evt.answer.trim() : '';
    if (answer === '') return;
    this.settleChannelPending(key, pending, answer, evt.userId);
  }

  /** 卡片回显已选（best effort，失败只告警）。 */
  private markChannelCardBestEffort(
    channel: string,
    conversationId: string,
    messageId: string,
    card: ChannelQuestionCard,
    selected: string,
  ): void {
    const adapter = this.channels.get(channel);
    if (!adapter || typeof adapter.markQuestionCardAnswered !== 'function') return;
    void Promise.resolve()
      .then(() => adapter.markQuestionCardAnswered!(messageId, { ...card, selected }))
      .catch((error) => {
        console.warn(
          `[Gateway] channel card update failed (${channel}:${conversationId}): ${error instanceof Error ? error.message : String(error)}`,
        );
      });
  }

  private updateChannelPendingCard(
    pending: { channel: string; conversationId: string; messageId?: string; card?: ChannelQuestionCard },
    selected: string,
  ): void {
    if (pending.messageId === undefined || pending.card === undefined) return;
    this.markChannelCardBestEffort(pending.channel, pending.conversationId, pending.messageId, pending.card, selected);
  }

  /**
   * 统一结算渠道待答（question 或 approval）：数字选项归一；审批只接受选项文本/编号，
   * 无效回答返回 false 且不消费待答（交回正常消息流）。
   */
  private settleChannelPending(
    key: string,
    pending: {
      kind: 'question' | 'approval';
      questionId?: string;
      approvalId?: string;
      channel: string;
      conversationId: string;
      messageId?: string;
      card?: ChannelQuestionCard;
      options?: string[];
    },
    rawAnswer: string,
    userId: string,
  ): boolean {
    let answer = rawAnswer.trim();
    if (pending.options && pending.options.length > 0 && /^\d+$/.test(answer)) {
      const idx = Number.parseInt(answer, 10) - 1;
      if (idx >= 0 && idx < pending.options.length) answer = pending.options[idx]!;
    }
    if (pending.kind === 'approval') {
      const mapped = CHANNEL_APPROVAL_ACTIONS[answer];
      if (!mapped || pending.approvalId === undefined) return false;
      const resolved = this.resolvePendingApproval(pending.approvalId, {
        action: mapped.action,
        ...(mapped.scope === undefined ? {} : { scope: mapped.scope }),
        approver: `channel:${userId}`,
        channel: 'channel',
      });
      if (resolved === null) {
        // 目标已终结（取消/淘汰）：清掉过期登记但不吞这条消息
        if (this.channelPendingQuestions.get(key) === pending) this.channelPendingQuestions.delete(key);
        return false;
      }
      return true;
    }
    if (pending.questionId === undefined) return false;
    const resolved = this.resolvePendingQuestion(pending.questionId, { answer });
    if (resolved === null) {
      if (this.channelPendingQuestions.get(key) === pending) this.channelPendingQuestions.delete(key);
      return false;
    }
    return true;
  }

  /** 清理某审批的渠道待答登记；selected 存在时回显卡片。 */
  private dropChannelApproval(approvalId: string, selected?: string): void {
    for (const [key, pending] of this.channelPendingQuestions) {
      if (pending.kind !== 'approval' || pending.approvalId !== approvalId) continue;
      this.channelPendingQuestions.delete(key);
      if (selected !== undefined) this.updateChannelPendingCard(pending, selected);
    }
  }

  private channelApprovalLabel(action: 'approve' | 'reject', scope?: ApprovalScope): string {
    if (action === 'reject') return '已拒绝';
    if (scope === 'session') return '已批准（本会话）';
    if (scope === 'always') return '已批准（始终）';
    return '已批准（本次）';
  }

  /** H4 审批回调面：把工具审批请求送到来源渠道（优先卡片，回落文本+编号）。 */
  private async deliverApprovalToChannel(approvalId: string, view: PendingApprovalView): Promise<void> {
    const origin = this.channelRunOrigins.get(view.sessionId);
    if (!origin) return;
    const adapter = this.channels.get(origin.channel);
    if (!adapter) {
      console.warn(
        `[Gateway] approval channel delivery skipped: channel "${origin.channel}" is not registered`,
      );
      return;
    }
    const key = this.channelQuestionKey(origin.channel, origin.conversationId);
    if (this.channelPendingQuestions.has(key)) {
      console.warn(
        `[Gateway] approval channel delivery skipped: ${origin.channel}:${origin.conversationId} already has a pending interaction`,
      );
      return;
    }
    const r = view.request;
    const text = [
      `需要审批：${r.toolName}`,
      r.actionDescription,
      `风险：${r.riskLevel}${r.riskDescription ? ` · ${r.riskDescription}` : ''}`,
    ].join('\n');
    const options = [...CHANNEL_APPROVAL_OPTIONS];
    // M2：先同步占位再发送（同问题路径）
    const entry: {
      kind: 'approval';
      approvalId: string;
      sessionId: string;
      channel: string;
      conversationId: string;
      senderId: string;
      options: string[];
      messageId?: string;
      card?: ChannelQuestionCard;
    } = {
      kind: 'approval',
      approvalId,
      sessionId: view.sessionId,
      channel: origin.channel,
      conversationId: origin.conversationId,
      senderId: origin.senderId,
      options,
    };
    this.channelPendingQuestions.set(key, entry);
    if (adapter.capabilities?.cards === true && typeof adapter.sendQuestionCard === 'function') {
      const card: ChannelQuestionCard = { question: text, options, contextId: `approval:${approvalId}` };
      try {
        const receipt = await adapter.sendQuestionCard(origin.conversationId, card);
        const id = (receipt as { providerMessageId?: unknown } | void)?.providerMessageId;
        const providerMessageId = typeof id === 'string' && id !== '' ? id : undefined;
        if (this.channelPendingQuestions.get(key) !== entry) {
          if (providerMessageId !== undefined) {
            this.markChannelCardBestEffort(origin.channel, origin.conversationId, providerMessageId, card, '已处理');
          }
          return;
        }
        entry.card = card;
        if (providerMessageId !== undefined) entry.messageId = providerMessageId;
        return;
      } catch (error) {
        if (this.channelPendingQuestions.get(key) !== entry) return;
        console.warn(
          `[Gateway] approval question card failed (${origin.channel}:${origin.conversationId}), falling back to text: ${error instanceof Error ? error.message : String(error)}`,
        );
      }
    }
    const numbered = [
      text,
      '',
      ...options.map((opt, i) => `${i + 1}. ${opt}`),
      '',
      'Reply with the number.',
    ].join('\n');
    try {
      await adapter.send({
        channel: origin.channel,
        conversationId: origin.conversationId,
        content: numbered,
        replyToId: origin.messageId,
      });
    } catch (error) {
      if (this.channelPendingQuestions.get(key) === entry) this.channelPendingQuestions.delete(key);
      console.warn(
        `[Gateway] approval channel delivery failed (${origin.channel}:${origin.conversationId}): ${error instanceof Error ? error.message : String(error)}`,
      );
    }
  }

  /** 清理某问题的渠道待答登记；selected 存在时回显卡片，notice 走渠道文本通知。 */
  private dropChannelQuestion(questionId: string, notice?: string, selected?: string): void {
    for (const [key, pending] of this.channelPendingQuestions) {
      if (pending.kind !== 'question' || pending.questionId !== questionId) continue;
      this.channelPendingQuestions.delete(key);
      if (selected !== undefined) this.updateChannelPendingCard(pending, selected);
      if (notice) {
        const adapter = this.channels.get(pending.channel);
        if (adapter) {
          void adapter
            .send({ channel: pending.channel, conversationId: pending.conversationId, content: notice })
            .catch((error) => {
              console.warn(
                `[Gateway] ask_user channel notice failed (${pending.channel}:${pending.conversationId}): ${error instanceof Error ? error.message : String(error)}`,
              );
            });
        }
      }
    }
  }

  /**
   * H4：渠道入站消息优先认领 ask_user 待答（同会话 + 同提问人，first-wins）；
   * 纯数字回复映射到对应选项文本。返回 true = 已作为答案消费，不再派发新 Run。
   */
  private async tryClaimChannelQuestionAnswer(msg: ChannelMessage): Promise<boolean> {
    const key = this.channelQuestionKey(msg.channel, msg.conversationId);
    const pending = this.channelPendingQuestions.get(key);
    if (!pending) return false;
    if (msg.senderId !== pending.senderId) return false;
    const content = String(msg.content ?? '').trim();
    if (content === '') return false;
    // 控制命令（/stop、/compact …）交回命令路由，不当作答案消费
    if (content.startsWith('/')) return false;
    return this.settleChannelPending(key, pending, content, msg.senderId);
  }

  /** 用户作答：标记 answered 并唤醒等待中的 ask_user */
  resolvePendingQuestion(questionId: string, input: { answer: string }): PendingQuestionView | null {
    const q = this.pendingQuestions.get(questionId);
    if (!q || q.status !== 'pending') return null;

    const now = Date.now();
    q.status = 'answered';
    q.answer = input.answer;
    q.decidedAt = now;
    q.updatedAt = now;

    const resolve = this.questionResolvers.get(questionId);
    this.questionResolvers.delete(questionId);
    this.dropChannelQuestion(questionId, undefined, input.answer);
    resolve?.(input.answer);
    this.broadcastQuestionEvent(q);
    return q;
  }

  /**
   * 会话中止时取消未答问题，避免工具悬挂。
   * status 记 cancelled（非用户作答）；工具侧应视为 abort/error，不得当用户回答。
   */
  cancelPendingQuestions(sessionId: string): void {
    for (const [id, q] of this.pendingQuestions) {
      if (q.sessionId !== sessionId || q.status !== 'pending') continue;
      const now = Date.now();
      q.status = 'cancelled';
      q.answer = '';
      q.decidedAt = now;
      q.updatedAt = now;
      const resolve = this.questionResolvers.get(id);
      this.questionResolvers.delete(id);
      this.dropChannelQuestion(id, '问题已取消：本次运行已结束。', '已取消');
      // 哨兵唤醒：工具侧识别为取消，不当作用户回答
      resolve?.(ASK_USER_CANCELLED);
      this.broadcastQuestionEvent(q);
    }
  }

  /** 已终态问题保留少量供 UI 对账，防长驻 daemon 无限增长 */
  private evictOldQuestions(): void {
    const MAX_QUESTIONS = 256;
    if (this.pendingQuestions.size <= MAX_QUESTIONS) return;
    const terminal = [...this.pendingQuestions.values()]
      .filter((q) => q.status !== 'pending')
      .sort((a, b) => (a.updatedAt ?? a.createdAt) - (b.updatedAt ?? b.createdAt));
    for (const q of terminal) {
      if (this.pendingQuestions.size <= MAX_QUESTIONS) break;
      this.pendingQuestions.delete(q.id);
    }
    // 极端情况：全是 pending 也硬删最旧（不碰 resolver，避免误唤醒）
    if (this.pendingQuestions.size > MAX_QUESTIONS) {
      const oldest = [...this.pendingQuestions.values()]
        .filter((q) => q.status === 'pending')
        .sort((a, b) => a.createdAt - b.createdAt);
      for (const q of oldest) {
        if (this.pendingQuestions.size <= MAX_QUESTIONS) break;
        this.pendingQuestions.delete(q.id);
        this.dropChannelQuestion(q.id);
      }
    }
  }

  private broadcastQuestionEvent(question: PendingQuestionView): void {
    const event = {
      type: question.status === 'pending' ? 'ask_user.pending' : 'ask_user.resolved',
      sessionId: question.sessionId,
      agentId: question.agentId,
      timestamp: Date.now(),
      data: { question },
    } as unknown as AgentEvent;
    this.emitEvent(event);
    for (const adapter of this.streamingAdapters) {
      adapter.broadcastEvent(question.sessionId, event, question.agentId);
    }
  }

  // ================================================================
  // Client Tools（arch/client-tools.md）
  // ================================================================

  /**
   * 客户端上报能力；新 tool 进入 tool 面。
   */
  registerClientTools(input: {
    sessionId: string;
    clientInstanceId: string;
    platform?: string;
    principalId?: string;
    descriptors: ClientToolDescriptor[];
  }): { toolNames: string[] } {
    return this.clientTools.registerClientTools(input);
  }

  /** 客户端下线；无 provider 的 tool 移出 tool 面 */
  unregisterClientTools(input: {
    sessionId: string;
    clientInstanceId: string;
  }): { removedNames: string[] } {
    return this.clientTools.unregisterClientTools(input);
  }

  /** 已 release 文件列表（不含字节）；重启后自动 hydrate */
  async listSessionFileReleases(sessionId: string) {
    return (await this.fileReleases.listSessionReleases(sessionId)).map((r) => ({
      fileId: r.fileId,
      name: r.name,
      mime: r.mime,
      sizeBytes: r.sizeBytes,
      sourcePathDisplay: r.sourcePathDisplay,
      sourceKind: r.sourceKind,
      toolName: r.toolName,
      createdAt: r.createdAt,
    }));
  }

  /** 文件内容下发（Range 头）；未授权返回 null */
  async getSessionFileContent(
    sessionId: string,
    fileId: string,
    options?: { rangeHeader?: string; clientInstanceId?: string },
  ) {
    return this.fileReleases.readContent(sessionId, fileId, options);
  }

  async listClientToolCalls(sessionId: string): Promise<ClientToolCall[]> {
    await this.ensureStore();
    const live = this.clientTools.listSessionCalls(sessionId);
    const recent = this.clientTools.listRecentTerminalCalls(sessionId);
    const seen = new Set(live.map((c) => c.id).concat(recent.map((c) => c.id)));
    let stored: ClientToolCall[] = [];
    try {
      const session = await this.store.load(sessionId);
      const raw = session?.metadata?.clientToolCalls;
      if (Array.isArray(raw)) {
        stored = (raw as ClientToolCall[]).filter((c) => c?.id && !seen.has(c.id));
      }
    } catch {
      // 历史不可读时只返回内存中的 call
    }
    return [...live, ...recent, ...stored];
  }

  private async persistClientToolCall(call: ClientToolCall): Promise<void> {
    await this.patchSessionMetadata(call.sessionId, (meta) => {
      const key = 'clientToolCalls';
      const prev = Array.isArray(meta[key]) ? (meta[key] as ClientToolCall[]) : [];
      const record: ClientToolCall = { ...call };
      const html = record.args?.html;
      if (typeof html === 'string' && html.length > 64 * 1024) {
        record.args = {
          ...record.args,
          html: `${html.slice(0, 2048)}${elidedCharsMarker(html.length, `assetId=${record.assetId ?? 'n/a'}`)}`,
        };
      }
      const next = prev.filter((c) => c.id !== record.id).concat(record);
      meta[key] = next.slice(-200);
    });
  }

  /**
   * 会话 metadata 原子读改写（含删键）。
   * 与 JsonlSessionStore.updateMetadata 对齐；长驻 run 的 store.save 不得覆盖这些键。
   */
  private async patchSessionMetadata(
    sessionId: string,
    mutate: (meta: Record<string, unknown>) => void,
  ): Promise<void> {
    await this.ensureStore();
    const update = this.store.updateMetadata?.bind(this.store);
    if (update) {
      // 投影由 projectStore 门面写后触发（MAJ-1 单挂点），此处无需补
      await update(sessionId, mutate);
      return;
    }
    // 老 store 无 updateMetadata：退化为串行 load-modify-save（metadata 合并仍由 save 保证）
    await this.withSessionMetadata(sessionId, (session) => {
      const meta = session.metadata ?? (session.metadata = {});
      mutate(meta);
    });
  }

  /** session.metadata 读改写串行（按 sessionId），避免 load→save 丢更新 */
  private async withSessionMetadata(
    sessionId: string,
    mutate: (session: SessionData) => void,
  ): Promise<void> {
    await this.ensureStore();
    const prev = this.sessionMetaQueues.get(sessionId) ?? Promise.resolve();
    const next = prev.catch(() => {}).then(async () => {
      const session = await this.store.load(sessionId);
      if (!session) return;
      mutate(session);
      await this.store.save(sessionId, session);
    });
    this.sessionMetaQueues.set(
      sessionId,
      next.catch(() => {}),
    );
    await next;
  }

  /**
   * 补检索投影（P1-1 单写者=gateway 门面）。I2：投影可重建非权威，失败仅 warn，
   * 不阻断权威写；索引缺失（降级 scan-only）时为空操作。
   *
   * @param sessionId - 会话 id
   */
  private async upsertProjection(sessionId: string): Promise<void> {
    if (!this.sessionIndex) return;
    try {
      const data = await this.store.load(sessionId);
      if (!data) return;
      await this.sessionIndex.upsertFromSession(sessionId, data);
    } catch (err) {
      console.warn(
        `[Gateway] session index upsert failed for ${sessionId}: ${err instanceof Error ? err.message : String(err)}`,
      );
    }
  }

  /**
   * 删投影行（会话删除；I2 同 upsertProjection 的降级语义）。
   *
   * @param sessionId - 会话 id
   */
  /**
   * run 事件归档（P1-3b，Q3=(a)）：append `<sid>.events.jsonl` 旁路（逐行纯数据，
   * 本门面单写）。失败 warn 不阻断（观测面 fail-open；文件可由事件源重放重建）。
   * @param sessionId - 会话 id
   * @param events - run timeline 事件（纯数据行）
   * @returns Promise<void>
   */
  private async archiveRunEvents(
    sessionId: string,
    events: Array<Record<string, unknown>>,
  ): Promise<void> {
    if (events.length === 0) return;
    try {
      const dir = join(getOctopiHome(), 'sessions');
      // sessions 目录随 store 首写懒建；归档是门面写口，目录由写者建（勿吞 ENOENT 丢归档）
      await mkdir(dir, { recursive: true });
      const file = join(dir, `${sessionId}.events.jsonl`);
      const lines = `${events.map((e) => JSON.stringify(e)).join('\n')}\n`;
      await appendFile(file, lines, 'utf8');
    } catch (err) {
      console.warn(
        `[Gateway] run events archive failed for ${sessionId}: ${err instanceof Error ? err.message : String(err)}`,
      );
    }
  }

  /**
   * run 事件回放读口（P1-3b）：读 `<sid>.events.jsonl` 归档行。无历史返回空数组
   * （回放面常态，不是错误）。
   * @param sessionId - 会话 id
   * @returns 事件行（纯数据，时序为归档追加序）
   */
  async readSessionEvents(sessionId: string): Promise<Array<Record<string, unknown>>> {
    const file = join(getOctopiHome(), 'sessions', `${sessionId}.events.jsonl`);
    // MIN-5：行数上限（尾部优先软顶）+ 半写行容错（归档是截断/半写的，不整读失败）
    const MAX_LINES = 5_000;
    try {
      const raw = await readFile(file, 'utf8');
      const lines = raw.split('\n').filter((line) => line.trim().length > 0);
      const out: Array<Record<string, unknown>> = [];
      for (const line of lines.slice(-MAX_LINES)) {
        try {
          out.push(JSON.parse(line) as Record<string, unknown>);
        } catch {
          // 半写行（进程中断留尾）：跳过并继续——回放面容错
        }
      }
      return out;
    } catch (err) {
      if ((err as NodeJS.ErrnoException).code === 'ENOENT') return [];
      throw err;
    }
  }

  private async removeProjection(sessionId: string): Promise<void> {
    if (!this.sessionIndex) return;
    try {
      await this.sessionIndex.remove(sessionId);
    } catch (err) {
      console.warn(
        `[Gateway] session index remove failed for ${sessionId}: ${err instanceof Error ? err.message : String(err)}`,
      );
    }
  }

  /**
   * run 写后通知的节流补投影：每会话窗口内至多一次 upsert（合并高频消息写）。
   * 通知丢失/节流滞后只影响检索新鲜度（非权威，rebuild 兜底），不丢权威数据。
   *
   * @param sessionId - 会话 id
   */
  private scheduleProjectionUpsert(sessionId: string): void {
    const THROTTLE_MS = 3_000;
    // MIN-3：表上限——即时分支不留条目（只留 pending timer 的），防长跑泄漏
    if (this.projectionThrottle.size > 1024) {
      for (const [sid, e] of this.projectionThrottle) {
        if (e.timer === undefined) this.projectionThrottle.delete(sid);
      }
    }
    const entry = this.projectionThrottle.get(sessionId) ?? { last: 0 };
    const now = Date.now();
    if (entry.timer !== undefined) return; // 已有待跑的补差，合并即可
    if (now - entry.last >= THROTTLE_MS) {
      entry.last = now;
      void this.upsertProjection(sessionId);
    } else {
      entry.timer = setTimeout(() => {
        entry.timer = undefined;
        entry.last = Date.now();
        void this.upsertProjection(sessionId);
      }, THROTTLE_MS - (now - entry.last));
      entry.timer.unref?.();
    }
    this.projectionThrottle.set(sessionId, entry);
  }

  getClientToolCall(callId: ClientToolCallId): ClientToolCall | undefined {
    return this.clientTools.getCall(callId);
  }

  listSessionClientTools(sessionId: string): ReturnType<ClientToolHost['listSessionTools']> {
    return this.clientTools.listSessionTools(sessionId);
  }

  /** UI/设备提交结果 */
  resolveClientToolCall(
    callId: ClientToolCallId,
    outcome: ClientToolCallOutcome,
    completedByPrincipalId?: string,
  ): ClientToolCall | null {
    return this.clientTools.resolveCall(callId, outcome, completedByPrincipalId);
  }

  /** 客户端心跳（在线性续期） */
  heartbeatClientTools(input: {
    sessionId: string;
    clientInstanceId: string;
  }): { alive: boolean } {
    return this.clientTools.heartbeat(input);
  }

  // Client Stream（arch/client-tools.md §15.1；Host 通道，非 LLM API）
  openClientStream(input: {
    direction: 'source' | 'sink';
    sessionId: string;
    clientInstanceId: string;
    toolName?: string;
    sampleHint?: string;
    maxDurationMs?: number;
  }): ClientStreamChannel {
    return this.clientStreamTransport.open(input);
  }

  writeClientStreamSamples(
    streamId: string,
    samples: ClientStreamSampleInput[],
  ): boolean {
    return this.clientStreamTransport.writeSamples(streamId, samples);
  }

  closeClientStream(streamId: string, reason?: string): ClientStreamChannel | null {
    return this.clientStreamTransport.close(streamId, reason);
  }

  listClientStreams(sessionId: string): ClientStreamChannel[] {
    return this.clientStreamTransport.list(sessionId);
  }

  getClientStream(streamId: string): ClientStreamChannel | undefined {
    return this.clientStreamTransport.get(streamId);
  }

  /** 把动态 client tool 同步进已 build 的 Agent（E5 下同 session 串行，无需锁 tool 列表） */
  private syncClientToolsToAgents(
    ops: Array<{ op: 'add'; tool: RegisteredTool } | { op: 'remove'; name: string }>,
  ): void {
    // 客户端工具面随 run 节点（setClientTools wire）：definition+source 序列化（handler
    // 不可传输，run 侧桥接回执行）；可见性谓词以快照数据化（run 侧本地求值）。
    const wireOps = ops.map((op) =>
      op.op === 'add'
        ? {
            op: 'add' as const,
            tool: {
              definition: op.tool.definition,
              ...(op.tool.source === undefined ? {} : { source: op.tool.source }),
            },
          }
        : { op: 'remove' as const, name: op.name },
    );
    void this.getRunBackend()
      .control({
        type: 'setClientTools',
        ops: wireOps,
        visibility: this.clientTools.visibilitySnapshot(),
      })
      .catch((err: unknown) => {
        console.error('[Gateway] client tools sync failed:', err);
      });
  }

  // ================================================================
  // 核心消息处理
  // ================================================================

  async send(message: ChannelMessage): Promise<void> {
    await this.handleInboundMessage(message);
  }

  async getSession(sessionId: string): Promise<SessionMeta | undefined> {
    // 真源即会话存储（原「历史 stub 恒返 undefined」已删——在 stub 上建消费者曾造成
    // 单会话租户闸与 WS 订阅闸整体失效（T4b 评审 MAJ-1/2），此方法必须回真源）
    const session = await this.store.load(sessionId);
    return session?.meta;
  }

  // ================================================================
  // 内部
  // ================================================================

  private async handleInboundMessage(msg: ChannelMessage): Promise<void> {
    if (this.stopping) {
      throw new Error('gateway_not_ready: gateway is stopping');
    }
    if (!this.started) {
      // 启动窗口期（先启动的通道可能已收消息，后启动的通道仍在握手）：
      // 缓冲而非丢弃——IM 用户无法像 HTTP 客户端那样重试。
      if (this.pendingInbound.length >= PENDING_INBOUND_CAP) {
        throw new Error(`gateway_not_ready: inbound buffer full (${PENDING_INBOUND_CAP}) during startup`);
      }
      this.pendingInbound.push(msg);
      return;
    }
    console.log(`[Gateway] Inbound message from ${msg.channel}:${msg.senderId} ?"${msg.content.substring(0, 50)}..."`);

    // H4: 渠道 ask_user 待答——同会话同提问人的下一条文本消息优先作为答案，
    // first-wins 消费后不再派发新 Run（避免把回答当新问题跑一轮）。
    if (await this.tryClaimChannelQuestionAnswer(msg)) return;

    // 1. 路由解析（①租户锚 ②绑定表；见 resolveInbound）
    const resolution = this.resolveInbound(msg);
    if (resolution.outcome === 'rejected') {
      console.warn(`[Gateway] Inbound rejected: ${resolution.reason}`);
      return;
    }
    const agent = resolution.agent;

    // 客户端自报 sessionId 的归属闸（评审 MAJ-2-B）：会话键取自客户端时，目标会话
    // 必须属于解析出的 agent（agent 单租户归属 ⇒ 同时挡住跨租户会话读写）；
    // 不一致 fail-loud 拒收，不静默换键。binding 策略在键控上已优先，客户端 id 被忽略。
    const clientSessionId = msg.metadata?.sessionId as string | undefined;
    if (clientSessionId && resolution.binding?.sessionPolicy === undefined) {
      const existing = await this.store.load(clientSessionId);
      if (existing && existing.agentId !== agent.id) {
        console.warn(
          `[Gateway] Inbound rejected: session "${clientSessionId}" belongs to agent "${existing.agentId}", resolved "${agent.id}"`,
        );
        return;
      }
    }

    // MIN-3/MIN-6：per-chat 键控依赖可信 conversationId——**内置适配器**（http/ws）
    // 的缺省哨兵（'default'）意味着「客户端没点名会话」，全渠道合流成一个会话是错的
    // 语义；拒收明示不猜。插件渠道的房间 id 不受此限（真实房间恰叫 default 也放行）
    if (
      resolution.binding?.sessionPolicy === 'per-chat' &&
      (msg.channel === 'http' || msg.channel === 'ws') &&
      (msg.conversationId === undefined || msg.conversationId === '' || msg.conversationId === 'default')
    ) {
      console.warn(
        `[Gateway] Inbound rejected: per-chat binding ${resolution.binding.bindingId} requires a real conversationId (got "${msg.conversationId}")`,
      );
      return;
    }

    // 2. Plugin: message_received
    const sessionKey = this.buildSessionKey(agent, msg, resolution.binding);
    // 会话实例分配（键≠实例，session-instance.ts 单源）：派生键活实例续聊/封存键改号，
    // sealed id 永不复用（否则删除后同键复活与回收站封存行撞车成三向死锁）；显式 id
    // 不改号，命中已封存/删除中即拒收并可见（OP-WEB-3：删除中不再准入）
    const explicitSessionId =
      resolution.binding?.sessionPolicy === undefined ? clientSessionId : undefined;
    let sessionId: string;
    if (explicitSessionId) {
      // `键#N` 后缀为分配器保留命名空间（isDerivedInstanceId）：显式点名此形态会被
      // 派生扫描误当实例续聊/撞号，一律拒收
      if (isDerivedInstanceId(explicitSessionId)) {
        console.warn(
          `[Gateway] Inbound rejected: session id "${explicitSessionId}" uses the reserved #N instance suffix`,
        );
        this.broadcastCommandTurnEnd(
          explicitSessionId,
          '非法会话 ID（#N 后缀为系统保留），请新建会话继续。',
          'text',
          agent.id,
        );
        return;
      }
      const verdict = await resolveExplicitSessionId(explicitSessionId, this.sessionInstanceLookup());
      if (verdict !== 'ok') {
        console.warn(
          `[Gateway] Inbound rejected: session "${explicitSessionId}" is ${verdict === 'deleted' ? 'deleted (sealed copy exists)' : 'being deleted'}`,
        );
        this.broadcastCommandTurnEnd(
          explicitSessionId,
          verdict === 'deleted'
            ? '该会话已删除（回收站存有封存副本），请新建会话继续。'
            : '该会话正在删除中，请稍后新建会话继续。',
          'text',
          agent.id,
        );
        return;
      }
      sessionId = explicitSessionId;
    } else {
      sessionId = await allocateDerivedSessionId(sessionKey, this.sessionInstanceLookup());
    }
    await this.pluginManager.getHookPort().observe('message_received', {
      sessionId,
      agentId: agent.id,
      principal: { actorId: msg.senderId, actorType: 'user' },
      message: msg,
    });

    // 2b. 对话内 /xxx 命令（Intent Ingress）：先于 dispatch；/stop 可抢占
    // 确保 user/skill 命令已装载（热路径兜底；start() 已装载）
    await this.ensureCommandSources();
    let inboundContent = msg.content;
    {
      const view = this.buildSessionReadView(sessionId, agent.id);
      // 尽力补全 model（异步读 store）
      try {
        const session = await this.store.load(sessionId);
        const modelMeta = session?.metadata?.model as { provider?: string; model?: string } | undefined;
        if (modelMeta?.model) {
          view.model = modelMeta.provider
            ? `${modelMeta.provider}/${modelMeta.model}`
            : modelMeta.model;
        }
      } catch {
        // view.model 可缺省
      }

      const principal = { actorId: msg.senderId, actorType: 'user' as const };
      const outcome = await this.commandRouter.execute({
        content: msg.content,
        sessionId,
        agentId: agent.id,
        principal,
        view,
      });

      if (outcome.kind === 'command') {
        const result = outcome.result;
        const authorized = await this.authorizePluginSessionOps(
          outcome.definition,
          outcome.executionSource,
          result.sessionOps,
          result,
          principal,
          sessionId,
          agent.id,
        );
        if (authorized) {
          await this.applySessionOps(sessionId, agent.id, result.sessionOps, result);
        }
        if (result.newSessionId) {
          result.display = {
            type: 'text',
            text: `${result.display.text}\nSession: ${result.newSessionId}`,
          };
        }
        await this.appendCommandDiscourse(sessionId, agent.id, msg.content, result.display.text, {
          status: result.status,
          command: outcome.definition?.name,
          issueId: result.issueId,
        });
        this.broadcastCommandResult(sessionId, {
          status: result.status,
          display: result.display,
          issueId: result.issueId,
          newSessionId: result.newSessionId,
          enterLoop: result.enterLoop === true,
        }, agent.id);

        // prompt 展开：继续进 Loop
        if (result.enterLoop && result.messages?.length) {
          const joined = result.messages.map((m) => m.content).join('\n\n');
          inboundContent = joined;
        } else {
          // control / client / 错误：不进 Loop。
          // 合成 step.end 作终态；**禁止**带 error:true（Loop 语义会把 UI 打回 waiting）
          this.broadcastCommandTurnEnd(
            sessionId,
            result.display.text,
            result.display.type,
            agent.id,
          );

          // IM 短回复（Telegram 等无 WS 事件流的渠道）
          const adapter = this.channels.get(msg.channel);
          if (adapter && result.display.text) {
            try {
              await adapter.send({
                channel: msg.channel,
                conversationId: msg.conversationId,
                content: result.display.text,
                replyToId: msg.id,
              });
            } catch {
              // IM 发送失败不影响已广播的 command_result
            }
          }
          return;
        }
      } else {
        inboundContent = outcome.content;
      }
    }

    // 3. 确保 Runtime 已注册远程执行腿（构建/挂载在 run 实例进程内懒建 get-or-mount）
    this.ensureRuntimeAgent(agent);

    // 对话→会话定位登记（B-3 忙判定素材）：无论消息去向如何，「该对话的主权
    // 会话是哪个」都更新；活跃度单源在 isSovereignActive（会话历史），此表
    // 不承载活跃语义（review H1：答案认领不把对话标忙）
    {
      const key = this.conversationKey(msg.channel, msg.conversationId);
      this.conversationSessions.set(key, sessionId);
      if (this.conversationSessions.size > 4096) {
        const oldest = this.conversationSessions.keys().next().value;
        if (oldest !== undefined) this.conversationSessions.delete(oldest);
      }
    }

    // 3. 回复路由（批 B-2，arch/outbound-messaging.md §3/§5）：L1 锚点认领 /
    // 端点策略消费 / L2 主权透传 / L3 唯一挂起。consume = 已认领或入收件箱
    //（消息不再走消息流）；dispatch = 按裁决参数继续派发（透传或 trigger 新 run）。
    const routed = await this.applyReplyRouting(msg, sessionId, inboundContent);
    if (routed.outcome === 'consume') return;
    // 生效执行 agent（review M1「不换脑」单源）：resume-origin 时 = 源头会话自己的
    // agent，其余去向 = 对话绑定 agent。后续记账/裁决/广播/晚到回复一律用它——
    // 不再各自取 agent.id（跨 agent 时会拿错身份判/错误归因）
    const dispatchAgentId = routed.overrideAgentId ?? agent.id;

    // 4–5. 经激活宿主执行（模型 A）；onEvent 做流式广播（不变量 #6）
    let finalContent = '';
    // continued（插话进活跃 Run）：回复晚于 dispatch 返回，由事件转发触发晚到发送（评审 F3）
    let continuedDelivery = false;
    let continuedReplySent = false;
    // lease_held 重投已排程（插话修复②）：本次拒可见，回答稍后补达——打开晚到发送闸
    let lateReplyExpected = false;
    // 本消息回复正文锁定：首个非 pre_tools 终态 = 本消息所属 turn 的回答（write-once）
    let finalLocked = false;
    // 失败/跳过的合成终态（插话修复③）：vote 后广播，不绕过插件裁决面（MIN-5）
    let synthesizedNotice = '';
    // 会话附件指针（OP-15）：metadata.attachmentIds → Trigger.attachments
    let attachMetadata: Record<string, unknown> = {};
    const rawAttachIds = (msg.metadata as { attachmentIds?: unknown } | undefined)?.attachmentIds;
    if (Array.isArray(rawAttachIds) && rawAttachIds.length > 0) {
      try {
        const refs = await this.resolveAttachmentRefs(sessionId, rawAttachIds);
        if (refs.length > 0) {
          attachMetadata = { attachments: refs };
        }
      } catch (attErr) {
        console.warn(
          `[Gateway] resolve attachments failed (session=${sessionId}): ${attErr instanceof Error ? attErr.message : String(attErr)}`,
        );
      }
    }
    // dispatch 前终检（OP-WEB-3 残余收窄）：分配到此刻之间可能已有删除/封存落定——
    // 已删/删除中的目标不再派发（Runner 的「加载或创建」会把已封存 id 物化回热库 =
    // 复活撞 id）。剩余窗口只有本检查到 Runner 物化之间，届时 Run 已被
    // hasActiveRunForSession 观测、封后复查兜底；分布式 Run lease 仍是根治（KNOWN-ISSUES）
    if (
      this.isDeletingSession(routed.dispatchSessionId) ||
      (await this.sessionInstanceLookup().isSealed(routed.dispatchSessionId))
    ) {
      console.warn(
        `[Gateway] Dispatch refused: session "${routed.dispatchSessionId}" was deleted or is being deleted mid-admission`,
      );
      this.broadcastCommandTurnEnd(
        routed.dispatchSessionId,
        '会话在处理期间被删除，本条消息未执行；请在新会话中重新发送。',
        'text',
        dispatchAgentId,
      );
      return;
    }
    // 渠道插件入站媒体（metadata.attachments，插件 stateDir 暂存）→ 收编进派发会话的
    // 附件区（OP-15）：图片水合 / 只读工具根 / 出站 allowedRoots 全部闭环
    const adoptedInbound = await this.adoptInboundAttachments(
      routed.dispatchSessionId,
      (msg.metadata as { attachments?: unknown } | undefined)?.attachments,
    );
    if (adoptedInbound.length > 0) {
      const prior = (attachMetadata as { attachments?: unknown }).attachments;
      attachMetadata = {
        ...attachMetadata,
        attachments: [...(Array.isArray(prior) ? prior : []), ...adoptedInbound],
      };
    }
    // H3: 过程态提示（typing）——Run 开始点亮、结束（成功/失败/跳过）熄灭；
    // fire-and-forget，插件可省略 typing()；失败只记录，绝不影响派发。
    const typingAdapter = this.channels.get(msg.channel);
    const setChannelTyping = (state: 'start' | 'stop'): void => {
      const typing = typingAdapter?.typing;
      if (typeof typing !== 'function') return;
      void Promise.resolve()
        .then(() => typing.call(typingAdapter, msg.conversationId, state))
        .catch((error) => {
          console.warn(
            `[Gateway] channel typing(${state}) failed (${msg.channel}:${msg.conversationId}): ${error instanceof Error ? error.message : String(error)}`,
          );
        });
    };
    setChannelTyping('start');
    const existingOrigin = this.channelRunOrigins.get(routed.dispatchSessionId);
    if (existingOrigin) {
      // M5：同会话被插话/并发派发时不覆盖仍在进行的 Run 来源，仅加引用计数
      existingOrigin.refs = (existingOrigin.refs ?? 1) + 1;
    } else {
      this.channelRunOrigins.set(routed.dispatchSessionId, {
        channel: msg.channel,
        conversationId: msg.conversationId,
        senderId: msg.senderId,
        messageId: msg.id,
        refs: 1,
      });
    }
    const dispatchResult = await dispatchChannelMessage({
      runtime: this.runtime,
      msg: {
        ...msg,
        // 渠道 run 主体（拍板「谁的 bot 谁负责」）：认证主体（WS/REST）优先；
        // 渠道消息无认证身份 → binding owner 账（无主 binding ownerUserId=null 保持 undefined=只判租户集）
        userId: msg.userId ?? (resolution.binding?.ownerUserId ?? undefined),
        content: routed.content,
        metadata: { ...(msg.metadata ?? {}), ...attachMetadata },
        onDelivery: (delivery) => {
          if (delivery === 'continued' || delivery === 'followup') continuedDelivery = true;
        },
      },
      resolveAgentId: () => dispatchAgentId,
      resolveSessionId: () => routed.dispatchSessionId,
      ...(routed.triggerMetadata ? { triggerMetadata: routed.triggerMetadata } : {}),
      // §9.1-6：触发源租户 = bot 归属锚（新会话归属种子；已有会话以会话归属为准）
      ...(this.channelTenants.get(msg.channel) === undefined
        ? {}
        : { tenantId: this.channelTenants.get(msg.channel) }),
      onEvent: (event) => {
        // WS 已由 runtime.run.event 统一广播；这里只采集频道最终回复。
        if (event.type === 'step.end' && event.data?.content) {
          const isError = (event.data as { error?: boolean } | undefined)?.error === true;
          // 失败尝试的 partial 不是回答：不得当最终回复外发（10-27 事故形态）
          if (!isError) {
            const phase = (event.data as { phase?: string } | undefined)?.phase;
            // 首个非 pre_tools 终态 = 本消息所属 turn 的回答（write-once）：run 因插话
            // 多 turn 时，后续 turn 的回答不得顶掉本消息的回复正文（MAJ-1 观测面之一）
            if (phase !== 'pre_tools' && !finalLocked) {
              finalLocked = true;
              finalContent = event.data.content as string;
              // continued/retryScheduled 的回答晚于 dispatch 返回：恰好发一次（评审 F3/MAJ-2）
              if ((continuedDelivery || lateReplyExpected) && !continuedReplySent && finalContent) {
                continuedReplySent = true;
                void this.sendLateChannelReply(msg, routed.dispatchSessionId, dispatchAgentId, finalContent);
              }
            }
          }
        }
        // 彻底失败的提示统一由下方 dispatchResult.status==='failed' 分支兜底：
        // 抛异常路径的 engine.error 不进事件流（onEvent 看不到），在此设哨兵会漏
      },
    }).finally(() => {
      // 插话/继续（continued）时原 Run 仍在进行：typing 由晚到回复路径熄灭，不提前 stop
      if (!continuedDelivery) setChannelTyping('stop');
      const cur = this.channelRunOrigins.get(routed.dispatchSessionId);
      if (cur) {
        cur.refs = (cur.refs ?? 1) - 1;
        if (cur.refs <= 0) this.channelRunOrigins.delete(routed.dispatchSessionId);
      }
    });

    // trigger 去向延迟落账（review M5）：dispatch 结果已知才记账——failed/skipped
    // 如实记 inbox/trigger-failed，不假记 triggered
    routed.commitReplyLog?.(dispatchResult.status !== 'failed' && dispatchResult.status !== 'skipped');

    if (dispatchResult.status === 'failed') {
      const err =
        'error' in dispatchResult
          ? dispatchResult.error
          : dispatchResult.results
              .map((r) => `${r.agentId}:${r.result.status}`)
              .join(',');
      console.error(`[Gateway] Error processing message:`, err);
      // 失败提示无条件覆盖正文：pre_tools 中间话术 / 部分成功正文都不得冒充最终回答
      //（engine.error 路径经 P1 已返回 status='failed'，抛异常路径同样落此分支）
      // lease_held 延迟重投已排程（human 重投，插话修复②）：本次拒原样可见，回答稍后
      // 经晚到通道补达（lateReplyExpected 打开闭包的晚到发送闸）。
      const retryScheduled =
        'retryScheduled' in dispatchResult && dispatchResult.retryScheduled === true;
      if (retryScheduled) lateReplyExpected = true;
      finalContent = `[Gateway Error] ${err}${retryScheduled ? '（已自动重试，稍后补达）' : ''}`;
      // 失败可见（插话修复③）：错误路径无 run 事件、ws 渠道无 adapter——合成终态
      // 事件让 Web/TUI 看见拒因（IM 渠道由下方 adapter.send 送达同一正文）。
      synthesizedNotice = finalContent;
    } else if (dispatchResult.status === 'skipped') {
      console.warn(`[Gateway] Dispatch skipped: ${dispatchResult.reason}`);
      // 跳过同样要可见（aborted 除外——用户主动中止无需再告知）：保「消息必有回音」。
      if (dispatchResult.reason !== 'aborted') {
        synthesizedNotice = `[Gateway] 消息未处理：${dispatchResult.reason}`;
        finalContent = synthesizedNotice;
      }
    } else {
      // 会话标题：snippet 兜底 / 信号足够时小模型摘要（异步，不阻塞回复）
      this.scheduleSessionTitleUpdate(routed.dispatchSessionId);
    }

    // 6. Plugin: message_sending Vote; no content mutation channel.
    const adapter = this.channels.get(msg.channel);
    // 话题内消息的回复留在同一话题（仅当 inbound 带 threadId 且适配器声明能力）
    const inboundThreadId = (msg.metadata as { threadId?: unknown } | undefined)?.threadId;
    const channelReply: ChannelReply = {
      channel: msg.channel,
      conversationId: msg.conversationId,
      content: finalContent,
      replyToId: msg.id,
      ...(typeof inboundThreadId === 'string' &&
      inboundThreadId !== '' &&
      adapter?.capabilities?.replyInThread === true
        ? { replyInThread: true }
        : {}),
    };

    const sendVote = await this.pluginManager.getHookPort().vote('message_sending', {
      sessionId: routed.dispatchSessionId,
      agentId: dispatchAgentId,
      principal: { actorId: msg.senderId, actorType: 'user' },
      reply: channelReply,
    });

    if (sendVote.decision !== 'allow') {
      console.log(`[Gateway] Reply cancelled by plugin: ${sendVote.reason ?? 'denied'}`);
      return;
    }

    // 失败/跳过的合成终态（插话修复③，MIN-5 归位）：vote 后广播——ws/WebUI 渲染 run
    // 事件流，错误路径无 run 事件时合成 step.end 保「消息必有回音」（不绕过插件裁决面）。
    // 复用 broadcastCommandTurnEnd 的事件形状（fromCommand 仅被 store 消费为「清 streaming
    // 置 idle」）；合成终态不落转录属已登记债务（重载会话后该拒因仅存于渠道回执）。
    if (synthesizedNotice) {
      this.broadcastCommandTurnEnd(routed.dispatchSessionId, synthesizedNotice, 'text', dispatchAgentId);
    }

    // 7. 发送回复（continued 的回复由晚到通道恰好发一次，这里不重复）
    if (!continuedDelivery && adapter && channelReply.content) {
      try {
        await adapter.send(channelReply);
        await this.pluginManager.getHookPort().observe('message_sent', {
          sessionId: routed.dispatchSessionId, agentId: dispatchAgentId, reply: channelReply, success: true,
        });
      } catch (error) {
        await this.pluginManager.getHookPort().observe('message_sent', {
          sessionId: routed.dispatchSessionId, agentId: dispatchAgentId, reply: channelReply, success: false,
          error: error instanceof Error ? error.message : String(error),
        });
        throw error;
      }
    }
  }

  // mountBuilt 已迁 RunAssembly.buildMountSpec（P0b：spec 组装随装配内核，挂载动作归宿主）

  /**
   * 把远程执行腿注册进激活宿主（dispatcher = RemoteRunBackend.startRun 包装；
   * 按 agentId 现查路由，构建/挂载在 run 实例内懒建）。稳定执行腿：热重建无需重注册。
   *
   * @param agent - agent 定义
   */
  private registerRuntimeAgent(agent: AgentDefinition): void {
    if (this.runtime.listAgents().some((a) => a.agentId === agent.id)) return;
    this.runtime.registerAgent({
      agentId: agent.id,
      dispatcher: {
        execute: (req, signal) => this.remoteExecute(req, signal),
        // 协调面「插话」跨进程代理（A）：offer 经 fleet inboxOffer op 到 sticky
        // 实例的 SessionInbox——活跃 Run 接收则插话（复原单体语义），未接收返回
        // 'dispatched' 由 dispatch 照常开新 Run。offer 通道失败同样 fail-open 到
        // 'dispatched'（插话失败不吞消息，宁可新 Run 也要送到）。
        inbox: {
          offer: async (signal) => {
            // 协调面「插话」human 路径（service-topology-p2 §2.1-1 清偿）：human 与
            // 唤醒信号同走 inboxOffer——活跃 Run 接收即注入下一次 LLM 调用位（同 run
            // 多 turn）。MAJ-1 顾虑的「零回复回归」由回复捕获扇出补掉：continued 时把
            // 事件闭包挂上活跃 Run 的流式扇出，晚到回复由调用方既有逻辑恰好发一次。
            // offer 抛错的 fail-open 兜底在 offerToTarget（语义权威点）；这里只管
            // wire 结果翻译（ok:false / 缺 delivery → 'dispatched'）。
            // 回复捕获先**预约登记** pending（早于 RPC）：子进程可能在响应回到网关
            // 之前就已消费条目、把流内准入锚随 step.start 送出——登记晚于流事件会
            // 永久漏捕（armed 时找不到 pending）。非 continued 结果一律撤销登记。
            const triggerId = signal.trigger?.id ?? signal.entryId ?? '';
            const registered = signal.onEvent
              ? this.registerPendingContinuation(signal.sessionId, triggerId, signal.onEvent)
              : false;
            const cancelProvisional = (): void => {
              if (registered) this.cancelPendingContinuation(triggerId);
            };
            const res = await this.fleet
              .control({
                type: 'inboxOffer',
                agentId: signal.agentId,
                sessionId: signal.sessionId,
                entryId: signal.entryId,
                human: signal.human,
                triggerType: signal.triggerType,
                modelOverride: signal.modelOverride,
                modelProvider: signal.modelProvider,
                message: signal.message,
                trigger: signal.trigger,
              })
              .catch((err: unknown) => {
                cancelProvisional();
                throw err;
              });
            if (!res.ok) {
              cancelProvisional();
              return 'dispatched';
            }
            const delivery = (res.result as { delivery?: 'continued' | 'dispatched' | 'duplicate' } | undefined)
              ?.delivery ?? 'dispatched';
            if (delivery !== 'continued') {
              cancelProvisional();
              return delivery;
            }
            try {
              signal.onAdmitted?.('continued');
            } catch {
              // 通知回执抛错不得影响投递语义（admitted 后再翻 'dispatched' = 双投）
            }
            return delivery;
          },
        },
      },
      resolveSession: (trigger) => trigger.sessionId ?? `${agent.id}:main`,
    });
  }

  // ── continued 插话的回复捕获（service-topology-p2 §2.1-1；MAJ-1 修复后形态）──
  // pending：已受理（offer 'continued'，在 RPC 之前预约登记）**未证实入上下文**——
  // 终答生成期的插话会由 inbox 排队到 run 关闭重投，此阶段不得转发生答（否则把上一条
  // 回答错发给插话）。
  // armed：**已证实入上下文**——准入锚来自**执行流内**（runner 在下一个流事件 data 上
  // 带出 admittedTriggerIds；或本 trigger 成为新 run 输入时 remoteExecute 的
  // req.triggers），与 step.start/step.end 走同一条有序传输（HTTP NDJSON），不再依赖
  // IPC session.inbox.appended 与执行流事件的相对到达顺序（跨通道乱序会漏掉 step.start /
  // step.end，曾致晚到回复偶发缺失）。armed 记录绑定武装它的那条 run 流（streamToken），
  // 不接收其他 run 流的事件——旧 run 迟到的 engine.end 不得误杀新 run 的捕获。
  // 此后首个终态 step.end 即本条回答，喂晚到回复闭包恰好发一次。
  private readonly pendingContinuations = new Map<
    string,
    { sessionId: string; onEvent: (event: AgentEvent) => void; timer: ReturnType<typeof setTimeout> }
  >();
  private readonly runContinuationListeners = new Map<
    string,
    Set<{
      fn: (event: AgentEvent) => void;
      timer: ReturnType<typeof setTimeout>;
      streamToken: symbol;
    }>
  >();

  /**
   * 登记 pending 回复捕获（key = triggerId；human 消息 entryId === triggerId）。
   *
   * 判据（MAJ-1 修正版，2026-11-14 实测定案）：offer 'continued' 只证明「已受理」——
   * followUp 续命缝（agent.ts getFollowUpMessages 同喂 consumeMessages）会在纯文本
   * 收尾分支消费条目后**再** yield 上一 turn 的收尾 step.end（旧答），故：
   * ①准入锚 = 执行流内 admittedTriggerIds（注入）/ 本 trigger 成为新 run 输入；
   * ②arm 后首个 `step.start` 之前到达的 step.end 一律不转发不触发（= 旧答收尾）；
   * ③回答 = 其后首个终态 step.end（content 非空、非 error、非 pre_tools）。
   * 顺序正确性由同一条有序执行流保证：旧答 assistant_message → 消费注入并带出
   * admittedTriggerIds → 旧答 step.end → 下一 turn 的 step.start。
   *
   * @param sessionId - 目标会话
   * @param triggerId - 插话 trigger id（与注入消息 metadata.triggerId / run 输入 id 对齐）
   * @param onEvent - 原派发的事件闭包
   * @returns 是否登记成功（triggerId 为空时不登记）
   */
  private registerPendingContinuation(
    sessionId: string,
    triggerId: string,
    onEvent: (event: AgentEvent) => void,
  ): boolean {
    if (!triggerId) return false;
    const existing = this.pendingContinuations.get(triggerId);
    if (existing) clearTimeout(existing.timer);
    const timer = setTimeout(() => {
      this.pendingContinuations.delete(triggerId);
      console.warn(
        `[Gateway] pending continuation expired without consumption (session=${sessionId}, trigger=${triggerId})`,
      );
    }, 15 * 60 * 1000);
    timer.unref?.();
    this.pendingContinuations.set(triggerId, { sessionId, onEvent, timer });
    return true;
  }

  /** 撤销预约登记的 pending（offer 结果非 continued：本条消息走全新 Run/丢弃） */
  private cancelPendingContinuation(triggerId: string): void {
    const pending = this.pendingContinuations.get(triggerId);
    if (!pending) return;
    this.pendingContinuations.delete(triggerId);
    clearTimeout(pending.timer);
  }

  /**
   * 准入信号（执行流内）：条目已入上下文（流事件携带 admittedTriggerIds，或本 trigger
   * 成为新 run 初始输入）。pending 转 armed 并绑定该 run 流——此后该流的事件才喂回复
   * 捕获闭包（错捕判据见 registerPendingContinuation）。
   *
   * @param sessionId - 会话
   * @param triggerIds - 已入上下文的 trigger id 集
   * @param streamToken - 武装来源 run 流的身份（事件扇出按流过滤）
   * @returns void
   */
  private armContinuationListeners(
    sessionId: string,
    triggerIds: string[],
    streamToken: symbol,
  ): void {
    for (const triggerId of triggerIds) {
      const pending = this.pendingContinuations.get(triggerId);
      if (!pending) continue;
      this.pendingContinuations.delete(triggerId);
      clearTimeout(pending.timer);
      const ownerSession = pending.sessionId || sessionId;
      let done = false;
      const record: {
        fn: (event: AgentEvent) => void;
        timer: ReturnType<typeof setTimeout>;
        streamToken: symbol;
        sawStepStart: boolean;
      } = {
        fn: () => undefined,
        timer: setTimeout(() => undefined, 0),
        streamToken,
        sawStepStart: false,
      };
      clearTimeout(record.timer);
      record.fn = (event: AgentEvent): void => {
        if (done) return;
        if (event.type === 'step.start') {
          // 回答 turn 的 LLM 调用边界（见 registerPendingContinuation 判据②）
          record.sawStepStart = true;
        }
        // 判据②：arm 后 step.start 之前的 step.end = 上一 turn 的旧答收尾——
        // 不转发不触发（转发会经调用方闭包的晚到闸把旧答错发给插话，MAJ-1 实测形态）
        if (event.type === 'step.end' && !record.sawStepStart) return;
        try {
          pending.onEvent(event);
        } catch {
          // 插话闭包抛错不得影响活跃 Run 事件流（闭包内晚到回复失败仅 warn，见 sendLateChannelReply）
        }
        if (event.type === 'step.end') {
          const data = (event.data ?? {}) as { content?: unknown; error?: boolean; phase?: string };
          if (data.content && data.error !== true && data.phase !== 'pre_tools') {
            done = true;
            clearTimeout(record.timer);
            this.dropContinuationRecord(ownerSession, record);
          }
        } else if (event.type === 'engine.end' && !record.sawStepStart) {
          // 消费后 run 未及作答即结束（已受理按已送达处理不重投，delegation 语义）：
          // 弃捕获留痕，不静默
          done = true;
          clearTimeout(record.timer);
          this.dropContinuationRecord(ownerSession, record);
          console.warn(
            `[Gateway] continuation consumed but run ended unanswered (session=${ownerSession}, trigger=${triggerId})`,
          );
        }
      };
      record.timer = setTimeout(() => {
        // 武装后 15min 仍无终态 step.end（run 死于消费之后）：到期 warn 不静默。
        // 已知残余：消费后 run 卒于回答之前时，陈旧 armed 会错捕同会话下一 run 的回答
        // （窗窄，at-least-once 语义下消费即视为送达；见 service-topology-p2 §2.1-1）。
        done = true;
        this.dropContinuationRecord(ownerSession, record);
        console.warn(
          `[Gateway] continuation listener expired without terminal step.end (session=${ownerSession}, trigger=${triggerId})`,
        );
      }, 15 * 60 * 1000);
      record.timer.unref?.();
      let set = this.runContinuationListeners.get(ownerSession);
      if (!set) {
        set = new Set();
        this.runContinuationListeners.set(ownerSession, set);
      }
      set.add(record);
    }
  }

  /** 摘除 armed 记录并清空空槽（防按会话无界驻留，MIN-2） */
  private dropContinuationRecord(
    sessionId: string,
    record: {
      fn: (event: AgentEvent) => void;
      timer: ReturnType<typeof setTimeout>;
      streamToken: symbol;
    },
  ): void {
    const set = this.runContinuationListeners.get(sessionId);
    if (!set) return;
    set.delete(record);
    if (set.size === 0) this.runContinuationListeners.delete(sessionId);
  }

  /**
   * 活跃 Run 的流式扇出（remoteExecute 流经事件喂 armed 插话闭包）。
   * 只喂绑定在**本条流**上的记录：旧 run 的迟到事件不得误伤新 run 的捕获。
   *
   * @param sessionId - run 所属会话
   * @param event - 流经事件
   * @param streamToken - 本条 run 流的身份
   * @returns void
   */
  private fanoutContinuationEvents(sessionId: string, event: AgentEvent, streamToken: symbol): void {
    if (event.type === 'llm_stream_delta' || event.type === 'llm_thinking_delta') return;
    const set = this.runContinuationListeners.get(sessionId);
    if (!set || set.size === 0) return;
    for (const record of [...set]) {
      if (record.streamToken !== streamToken) continue;
      try {
        record.fn(event);
      } catch {
        // 单个闭包异常不断流（listener 内部已兜；此处兜 listener 自身抛错）
      }
    }
  }

  /** 停机清扫（MIN-2）：pending/armed 全清 + timer 收掉，防重启/测试残留活 timer */
  private clearAllContinuationListeners(): void {
    for (const pending of this.pendingContinuations.values()) clearTimeout(pending.timer);
    this.pendingContinuations.clear();
    for (const set of this.runContinuationListeners.values()) {
      for (const record of set) clearTimeout(record.timer);
    }
    this.runContinuationListeners.clear();
  }

  /** 消息路径注册（幂等）；构建/挂载由 run 实例懒建（get-or-mount 单飞在 RunHost） */
  private ensureRuntimeAgent(agent: AgentDefinition): void {
    this.registerRuntimeAgent(agent);
  }

  /**
   * 远程执行腿：startRun（NDJSON 事件流）；调用方 signal 中止映射 control 'abort'。
   * 无 inbox：排队语义是 RunDispatcher 的文档化缺省（合并接续为加速优化，声明收敛）。
   *
   * @param req - run 请求（纯数据）
   * @param signal - 调用方中止信号
   * @returns 协议事件流
   */
  private remoteExecute(
    req: import('@octopi-agent/engine/harness/activation/index.js').RunRequest,
    signal?: AbortSignal,
  ): AsyncIterable<AgentEvent> {
    // E2 run 准入（arch/enterprise-platform.md §3 执法点 2；评审 M1 修本：执法在派发面
    // ——registry/可信主体/agent 来源三者齐备处）。throw = run 不启动（执行腿不派发、
    // 消息不落盘）；config agents 豁免（§9）；渠道账号集盲区见 run-admission.ts 边界。
    this._runAdmission?.({
      registryManaged: this.registry?.getAgent(req.agentId as import('@octopi-agent/engine/harness/governance/registry/types.js').AgentId) != null,
      tenantId: req.tenantId ?? req.triggers.map((t) => t.tenantId).find((id) => typeof id === 'string' && id.length > 0),
      userId: req.triggers.map((t) => t.userId).find((id) => typeof id === 'string' && id.length > 0) ?? null,
      ref: this.registry && this.registry.getAgent(req.agentId as import('@octopi-agent/engine/harness/governance/registry/types.js').AgentId)
        ? this.registry.resolvePrimaryModelRef(
            this.registry.getAgent(req.agentId as import('@octopi-agent/engine/harness/governance/registry/types.js').AgentId)!.definition,
          )
        : null,
    });
    // 本条 run 流身份：armed 捕获只吃这条流的事件（旧 run 迟到事件不误杀新 run 捕获）。
    const streamToken = Symbol(`run:${req.requestId}`);
    // 准入信号（MAJ-1）：本 run 的初始输入含待捕获的插话 trigger（inbox 重投/新 run
    // 形态）——条目已入上下文，回复捕获自此转 armed（注入形态的准入随流内事件带出）。
    this.armContinuationListeners(
      req.sessionId,
      req.triggers.map((t) => t.id),
      streamToken,
    );
    // E3 run 内配额注入：主体本周期剩余配额 → policyUnits 天花板（run 内控制梯
    // wrap-up→stop，终态 policy_stopped）。准入已判超配额拒；此处只在未超时注入剩余。
    {
      const qTenantId =
        req.tenantId ??
        req.triggers.map((t) => t.tenantId).find((id) => typeof id === 'string' && id.length > 0);
      const qUserId =
        req.triggers.map((t) => t.userId).find((id) => typeof id === 'string' && id.length > 0) ??
        null;
      const injection = this.computeQuotaInjection(qTenantId, qUserId);
      if (injection) {
        req.quotaRemaining = injection.policyUnits;
        req.quotaMessage = injection.policyMessage;
      }
    }
    const backend = this.getRunBackend();
    const iter = backend.startRun(req);
    // 跨进程 Observer 镜像：Runner 直采进 run 实例自己的 hub，gateway hub（服务
    // /debug/run 与 webui Run 面板）在此按流经事件镜像喂入。跳过流式 delta，
    // 与 Runner emitObserved 口径一致。执行腿恒为远程（getRunBackend fail-loud），
    // 不存在同进程双计；同进程内禁止再加第二路 ingestEvent。
    const mirrorEvent = (event: AgentEvent): void => {
      if (event.type === 'llm_stream_delta' || event.type === 'llm_thinking_delta') return;
      try {
        this.observerHub.ingestEvent(event);
      } catch {
        // 观测 fail-open：镜像失败不中断执行流
      }
    };
    // 流内准入锚（与 step.start/step.end 同一有序传输）：runner 在消费 inbox 条目后的
    // 下一个流事件 data 上带出 admittedTriggerIds——先武装，再扇出同一事件
    //（armed 记录因此能看到随后的本步 step.start）。
    const admitFromStream = (event: AgentEvent): void => {
      if (event.type === 'llm_stream_delta' || event.type === 'llm_thinking_delta') return;
      const ids = (event.data as { admittedTriggerIds?: unknown } | undefined)?.admittedTriggerIds;
      if (!Array.isArray(ids)) return;
      const triggerIds = ids.filter((v): v is string => typeof v === 'string' && v.length > 0);
      if (triggerIds.length > 0) {
        this.armContinuationListeners(req.sessionId, triggerIds, streamToken);
      }
    };
    const fanout = (event: AgentEvent): void => {
      admitFromStream(event);
      this.fanoutContinuationEvents(req.sessionId, event, streamToken);
    };
    // E3 计量（usage.db，gateway 单写者）：捕获流上 run_guard_metrics 的累计 usageLedger，
    // run 终态落台账（归属三键 + offeringId）。fire-and-forget，失败 warn 不断流。
    const usageCapture: {
      snap?: import('@octopi-agent/engine/harness/governance/accounting/usage-ledger.js').UsageLedgerSnapshot;
    } = {};
    const trackUsage = (event: AgentEvent): void => {
      // 事件类型双形态（runner adaptLoopEvent 映射为 'run.guard.metrics' 点号；
      // harness 原生是 'run_guard_metrics' 下划线；hub.ts 同款容忍）
      if (event.type !== 'run.guard.metrics' && event.type !== 'run_guard_metrics') return;
      const ul = (
        event.data as
          | {
              usageLedger?: import('@octopi-agent/engine/harness/governance/accounting/usage-ledger.js').UsageLedgerSnapshot;
            }
          | undefined
      )?.usageLedger;
      if (ul) usageCapture.snap = ul;
    };
    const persistUsage = (): void => {
      void this.persistRunUsage(req, usageCapture.snap);
    };
    const onAbort = (): void => {
      void backend
        .control({ type: 'abort', sessionId: req.sessionId, reason: 'caller_aborted' })
        .catch(() => undefined);
    };
    if (!signal) {
      return (async function* () {
        try {
          for await (const event of iter) {
            mirrorEvent(event);
            fanout(event);
            trackUsage(event);
            yield event;
          }
        } finally {
          persistUsage();
        }
      })();
    }
    signal.addEventListener('abort', onAbort, { once: true });
    return (async function* () {
      try {
        for await (const event of iter) {
          mirrorEvent(event);
          fanout(event);
          trackUsage(event);
          yield event;
        }
      } finally {
        persistUsage();
        signal.removeEventListener('abort', onAbort);
      }
    })();
  }

  /**
   * E3 计量落点：run 终态 UsageLedgerSnapshot → usage_records（usage.db，gateway 单写者）。
   * 归属三键（tenantId/userId/periodKey）+ offeringId（registry 解析，可空）。零新造计量——
   * 只给既有账本快照加持久化去处。失败 warn 不断流（metering 缺口显式申报）。
   *
   * @param req - run 请求（归属来源：tenantId/userId/agentId/sessionId/requestId）
   * @param snap - 流上捕获的累计 usageLedger（run_guard_metrics）
   */
  private async persistRunUsage(
    req: import('@octopi-agent/engine/harness/activation/index.js').RunRequest,
    snap: import('@octopi-agent/engine/harness/governance/accounting/usage-ledger.js').UsageLedgerSnapshot | undefined,
  ): Promise<void> {
    if (!this._usageStore) return;
    if (!snap) {
      // 显式申报计量缺口（M4）：run 未产出 usageLedger（agent_end 前异常中断等）→ 台账缺此 run
      console.warn(
        `[Gateway] usage record skipped (metering gap: no usageLedger snapshot for run ${req.requestId})`,
      );
      return;
    }
    try {
      const { quotaPeriodKey } = await import(
        '@octopi-agent/engine/harness/governance/registry/quota.js'
      );
      const tenantId =
        req.tenantId ??
        req.triggers.map((t) => t.tenantId).find((id) => typeof id === 'string' && id.length > 0) ??
        null;
      const userId =
        req.triggers.map((t) => t.userId).find((id) => typeof id === 'string' && id.length > 0) ??
        null;
      let offeringId: string | null = null;
      const agentRec = this.registry?.getAgent(req.agentId as never);
      if (agentRec && this.registry) {
        const ref = this.registry.resolvePrimaryModelRef(agentRec.definition);
        if (ref) {
          const verdict = this.registry.resolveModelEntitlement(ref);
          if (verdict.status === 'resolved' || verdict.status === 'disabled') {
            offeringId = verdict.offering.offeringId as string;
          }
        }
      }
      this._usageStore.recordUsage({
        ts: Date.now(),
        periodKey: quotaPeriodKey(),
        tenantId,
        userId,
        agentId: req.agentId,
        sessionId: req.sessionId,
        runId: req.requestId,
        offeringId,
        llmCalls: snap.llmCalls,
        inputUncachedTokens: snap.inputUncachedTokens,
        inputCachedTokens: snap.inputCachedTokens,
        inputCacheWriteTokens: snap.inputCacheWriteTokens,
        outputTokens: snap.outputTokens,
        summaryLlmCalls: snap.summaryLlmCalls ?? 0,
        summaryOutputTokens: snap.summaryOutputTokens ?? 0,
        toolCalls: snap.toolCalls,
        elapsedMs: snap.elapsedMs,
      });
    } catch (err) {
      console.warn(
        `[Gateway] usage record persist failed (metering gap for run ${req.requestId}):`,
        err,
      );
    }
  }

  /**
   * E3 run 内配额注入（arch/enterprise-platform.md §3）：主体本周期剩余配额 → policyUnits
   * 天花板 + quota 人话。派发期算出、随 RunRequest 注入（run 内 P2/P3 控制梯 wrap-up→stop，
   * 终态 `policy_stopped`）。无配额策略 = 不注入（legacy 不限）。
   *
   * @param tenantId - 租户主体
   * @param userId - 用户主体（null = 系统/无账号 → 租户聚合）
   * @returns 注入载荷（policyUnits + policyMessage）；无配额 = null
   */
  private computeQuotaInjection(
    tenantId: string | undefined,
    userId: string | null,
  ): { policyUnits: Record<string, number>; policyMessage: string } | null {
    if (!this.registry || !this._usageStore || !this._quotaPeriodKey || !tenantId) return null;
    const subject = { tenantId, userId };
    const policy = this.registry.resolveEffectiveQuotaPolicy(subject);
    if (!policy) return null;
    const used = this._usageStore.usageForPeriod(tenantId, userId, this._quotaPeriodKey());
    const state = this.registry.quotaStateFor(subject, used);
    const policyUnits: Record<string, number> = {};
    for (const u of state.units) {
      if (u.unit === 'uncached_input_tokens') policyUnits.maxUncachedInputTokens = u.remaining;
      else if (u.unit === 'output_tokens') policyUnits.maxOutputTokens = u.remaining;
      else if (u.unit === 'llm_calls') policyUnits.maxLlmCalls = u.remaining;
      // cost/wall_clock_ms/tool_effects 是 evaluateQuota 保留位（不执法）——不注入，
      // 保持准入/run 内两点口径一致（m2）。
    }
    return {
      policyUnits,
      policyMessage: `本月配额已用尽（Monthly quota exhausted for ${state.periodKey}）`,
    };
  }

  /**
   * E3 用量看板（平台/租户 admin，§6-E3 判据 2）：按用户 + 按模型聚合本周期用量，
   * 附每用户配额状态（used/limit/remaining）。数字来自 usage_records 聚合（可重建投影）。
   *
   * @param periodKey - 周期键（'YYYY-MM'）
   * @param tenantFilter - 限定租户（租户 admin 只见本租户；平台 admin 不限）
   * @returns 看板视图（byUser + byOffering）
   */
  usageDashboard(periodKey?: string, tenantFilter?: string): {
    periodKey: string;
    byUser: Array<{
      userId: string | null;
      tenantId: string | null;
      usage: import('@octopi-agent/engine/harness/governance/registry/types.js').QuotaUsage;
      quota: import('@octopi-agent/engine/harness/governance/registry/types.js').QuotaState | null;
    }>;
    byOffering: Array<{
      offeringId: string | null;
      llmCalls: number;
      inputUncachedTokens: number;
      outputTokens: number;
    }>;
  } {
    const pk = periodKey ?? this._quotaPeriodKey?.() ?? new Date().toISOString().slice(0, 7);
    const empty = { periodKey: pk, byUser: [], byOffering: [] };
    if (!this._usageStore || !this.registry) return empty;
    const byOffering = this._usageStore.usageByOffering(pk, tenantFilter);
    const rows = this._usageStore.usageByUser(pk, tenantFilter);
    const byUser = rows.map((r) => {
      const usage: import('@octopi-agent/engine/harness/governance/registry/types.js').QuotaUsage = {
        uncached_input_tokens: r.inputUncachedTokens,
        output_tokens: r.outputTokens,
        llm_calls: r.llmCalls,
      };
      // 周期一致（M2）：quota 状态按 pk 月内时刻求值，与 used 同周期
      const at = Date.parse(`${pk}-01T12:00:00Z`);
      const quota =
        r.tenantId != null
          ? this.registry!.quotaStateFor(
              { tenantId: r.tenantId, userId: r.userId },
              usage,
              at,
            )
          : null;
      return { userId: r.userId, tenantId: r.tenantId, usage, quota };
    });
    return { periodKey: pk, byUser, byOffering };
  }

  /**
   * E3 自助用量（member 只读，§6-E3）：我的本周期用量与剩余配额。
   *
   * @param userId - 调用者用户 id
   * @param tenantId - 调用者租户
   * @param periodKey - 周期键
   * @returns 自助用量视图（used + quotaState）
   */
  usageSelf(
    userId: string,
    tenantId: string,
    periodKey?: string,
  ): {
    periodKey: string;
    usage: import('@octopi-agent/engine/harness/governance/registry/types.js').QuotaUsage;
    quota: import('@octopi-agent/engine/harness/governance/registry/types.js').QuotaState | null;
  } {
    const pk = periodKey ?? this._quotaPeriodKey?.() ?? new Date().toISOString().slice(0, 7);
    const usage = this._usageStore ? this._usageStore.usageForPeriod(tenantId, userId, pk) : {};
    // 周期一致（M2）：quota 状态按 pk 月内时刻求值，与 used 同周期
    const at = Date.parse(`${pk}-01T12:00:00Z`);
    const quota = this.registry ? this.registry.quotaStateFor({ tenantId, userId }, usage, at) : null;
    return { periodKey: pk, usage, quota };
  }

  /**
   * 拉起一个 run 实例进程（自举与版本化 spawn 同一条路，MAJ-4）。
   *
   * @param instanceId - 分配的实例 id（notify 署名 / onExit 清理用）
   * @param buildRef - 构建产物根（'self' = 同构建自举，走 resolveWorkerUrl）
   * @returns 实例执行面（含 info: port/pid）
   */
  private async spawnRunInstance(instanceId: string, buildRef: string): Promise<RemoteRunBackend> {
    let knowledgeInfo: { baseUrl?: string; token?: string; state: string } = {
      state: this.getKnowledgeState(),
    };
    try {
      const kc = await this.getKnowledgeClient();
      knowledgeInfo = { baseUrl: kc.baseUrl, token: kc.token, state: this.getKnowledgeState() };
    } catch {
      // knowledge 未配置：run 侧 knowledge 工具跳过（state: disabled/starting）
    }
    return RemoteRunBackend.start(
      {
        octopiHome: getOctopiHome(),
        config: this.config,
        agentDefinitions: [...this.agents.values()] as unknown as Array<Record<string, unknown>>,
        knowledge: {
          ...(knowledgeInfo.baseUrl === undefined ? {} : { baseUrl: knowledgeInfo.baseUrl }),
          ...(knowledgeInfo.token === undefined ? {} : { token: knowledgeInfo.token }),
          state: knowledgeInfo.state as never,
        },
      },
      {
        buildRef: buildRef === 'self' ? undefined : buildRef,
        onNotify: (n) => void this.handleRunHostNotify(n, instanceId),
        onExit: (code) => {
          // MAJ-5 存活闭环：崩溃实例不得留在路由面（sticky 会话黑洞 / 脉搏打空）
          console.warn(
            `[Gateway] run instance "${instanceId}" exited (code ${String(code)}); evicting from fleet (sticky/pulse/reply routes cleared)`,
          );
          this.fleet.unregister(instanceId);
        },
      },
    );
  }

  // ── fleet 运维面（MAJ-4：§5.2 ops 原语的网关入口，web/api/router.ts 消费）──

  /**
   * fleet 状态快照（事实 + 期望）。
   * @returns 实例记录 + 路由期望
   */
  fleetStatus(): {
    instances: InstanceRecord[];
    route: {
      versionPointer: string;
      replicasPerVersion: number;
      weights: Record<string, number>;
    };
  } {
    return {
      instances: this.fleetRegistry.list(),
      route: {
        versionPointer: this.fleetRoute.versionPointer,
        replicasPerVersion: this.fleetRoute.replicasPerVersion,
        weights: Object.fromEntries(this.fleetRoute.weights),
      },
    };
  }

  /**
   * 权重运行态设置（P1-4 canary，service-topology-p1.md §6）。
   * @param weights - 版本→百分比（和恰为 100；fail-loud）
   * @returns void
   */
  fleetSetWeights(weights: Record<string, number>): void {
    this.requireFleetOps().setWeights(weights);
  }

  /**
   * 副本收敛（service-topology-p1.md §7）：少补 spawn、多退 drain。
   * @param version - 版本标识
   * @param buildRef - 构建产物根（补齐时用）
   * @param n - 目标副本数
   * @returns spawn 结果
   */
  async fleetScale(
    version: string,
    buildRef: string,
    n: number,
  ): Promise<{ ready: InstanceRecord[]; failed: Array<{ record: InstanceRecord; reason: string }> }> {
    return this.requireFleetOps().scale(version, buildRef, n);
  }

  /**
   * @param version - 版本标识
   * @param buildRef - 构建产物根
   * @param n - 副本数（缺省 1）
   * @returns 过门/失败清单
   */
  async fleetSpawn(version: string, buildRef: string, n?: number): Promise<SpawnOutcome> {
    return this.requireFleetOps().spawn(version, buildRef, n);
  }

  /**
   * @param version - 目标版本
   * @returns void
   */
  fleetPromote(version: string): void {
    this.requireFleetOps().promote(version);
  }

  /**
   * @param version - 回滚目标版本
   * @param buildRef - 该版本构建产物根
   * @param n - 副本数
   * @returns spawn 结果（半败不切流量）
   */
  async fleetRollback(version: string, buildRef: string, n?: number): Promise<SpawnOutcome> {
    return this.requireFleetOps().rollback(version, buildRef, n);
  }

  /**
   * @param instanceId - 实例标识
   * @returns void
   */
  async fleetDrain(instanceId: string): Promise<void> {
    await this.requireFleetOps().drain(instanceId);
  }

  private requireFleetOps(): FleetOps {
    if (!this.fleetOps) {
      throw new Error('gateway: fleet ops not started');
    }
    return this.fleetOps;
  }

  /** run 实例路由面（无实例则 fail-loud：执行腿在实例入 fleet 前不可用） */
  private getRunBackend(): FleetRunBackend {
    if (this.fleet.list().length === 0) {
      throw new Error('run backend not started (gateway.start() must run first)');
    }
    return this.fleet;
  }

  /**
   * run 实例宿主通知出口（fork IPC）：审批桥 / 客户端工具执行腿 / 会话事件 /
   * inbox 重投 / 命令注册 / 日志。
   *
   * @param n - 宿主通知（纯数据）
   * @param instanceId - 来源实例（回执类 notify 登记点对点路由，P0c-2 第三类 op）
   */
  private async handleRunHostNotify(n: RunHostNotify, instanceId: string): Promise<void> {
    // run lease 续租（P1-2，Q1：活动事件驱动 + 进程存活判据 + 超长 TTL 兜底）：
    // 任何携带会话 id 的 notify 都是活动证明；run 终态/进程退出走 release/回收。
    if ('sessionId' in n && typeof n.sessionId === 'string') {
      this.fleet.renewRunLease(n.sessionId, instanceId);
    }
    // 回执路由登记：approvalReply / clientToolResult / askUserReply 按此回源实例
    if (n.type === 'approval_request') {
      this.fleet.setReplyRoute(`approval:${n.approvalId}`, instanceId);
    } else if (n.type === 'client_tool_call') {
      this.fleet.setReplyRoute(`clientTool:${n.callId}`, instanceId);
    } else if (n.type === 'job_tool_call') {
      this.fleet.setReplyRoute(`jobTool:${n.callId}`, instanceId);
    } else if (n.type === 'message_tool_call') {
      this.fleet.setReplyRoute(`messageTool:${n.callId}`, instanceId);
    } else if (n.type === 'ask_user_request') {
      this.fleet.setReplyRoute(`askUser:${n.askId}`, instanceId);
    }
    switch (n.type) {
      case 'log':
        console[n.level](n.message);
        return;
      case 'session_saved':
        // P1-1 投影收口：run 节点写后通知，节流补投影（单写者=gateway 门面）
        this.scheduleProjectionUpsert(n.sessionId);
        return;
      case 'session_removed':
        this.projectionThrottle.delete(n.sessionId);
        void this.removeProjection(n.sessionId);
        // MIN-4：events 归档旁路随会话删除（生命周期不留残件）
        void (async () => {
          try {
            await rm(join(getOctopiHome(), 'sessions', `${n.sessionId}.events.jsonl`), {
              force: true,
            });
          } catch (err) {
            console.warn(
              `[Gateway] events sidecar cleanup failed for ${n.sessionId}: ${err instanceof Error ? err.message : String(err)}`,
            );
          }
        })();
        return;
      case 'run_events_archived':
        // run 终态事件归档（P1-3b，Q3=(a)）：随会话 jsonl 旁路 <sid>.events.jsonl，
        // 本门面单写（历史回放面；实时面仍走 session_event → WS）。
        await this.archiveRunEvents(n.sessionId, n.events);
        return;
      case 'redispatch':
        try {
          const res = await this.runtime.dispatch(n.trigger);
          // 未送达必须可见（2026-11-12 委派唤醒链断链教训：lease_held 直拒曾静默吞掉
          // 唤醒）。分级：failed 总是 error；skipped 仅 no_agent 是故障（aborted=
          // 用户主动中止、runtime_stopped=停机窗口，均为正常语义不打 error）。
          const r = (res ?? {}) as { status?: string; reason?: string };
          if (r.status === 'failed' || (r.status === 'skipped' && r.reason === 'no_agent')) {
            console.error(
              `[Gateway] redispatch dispatch not delivered: status=${r.status}${r.reason ? ` reason=${r.reason}` : ''}` +
                ` trigger=${n.trigger.id} type=${n.trigger.type} session=${n.trigger.sessionId ?? '-'}`,
            );
          }
        } catch (err) {
          console.error('[Gateway] run host redispatch failed:', err);
        }
        return;
      case 'session_event': {
        const ev = n.event;
        // 注意：session.inbox.appended 仅作观测/展示事件，不承担回复捕获准入——
        // 它走 IPC notify，而 step.start/step.end 走 HTTP 执行流，两者到达顺序无保证；
        // 准入锚已改走流内 admittedTriggerIds（见 remoteExecute.admitFromStream）。
        // 跨进程 Observer 桥（run 专属事件：layers.assembled / tool.exec.update /
        // compact 进度等，不进 execute 流）：镜像喂 gateway hub + 重建
        // lastContextLayers（上下文页签 REST 数据源）。WS 广播走下方既有路径。
        if (ev.type !== 'llm_stream_delta' && ev.type !== 'llm_thinking_delta') {
          try {
            this.observerHub.ingestEvent(ev);
          } catch {
            // 观测 fail-open：镜像失败不中断事件广播
          }
        }
        if (ev.type === 'context.layers.assembled' && ev.sessionId) {
          this.rememberContextLayers(ev.sessionId, ev);
          // R1 装配日志：装配实录打平（RunTimelineEventView 同形）随 run 归档落
          // <sid>.events.jsonl——快照 query 新鲜度疑点（t27 类）的事后取证面（fail-open）。
          // 前提：run 走 run-serve-child 桥（生产路径）；in-process 分支不归档（若恢复
          // in-process run 需同步补，否则取证面静默缺口）。
          void this.archiveRunEvents(ev.sessionId, [toAssembledArchiveRow(ev)]);
        }
        if (ev.type === 'context.slots.assembled' && ev.sessionId) {
          this.rememberContextSlots(ev.sessionId, ev);
        }
        this.emitEvent(ev);
        for (const adapter of this.streamingAdapters) {
          // 层正文不上 WS（与 runtime.run.event 扇出同契约）：正文经 REST /context/layers 取
          adapter.broadcastEvent(
            n.sessionId,
            stripLayerContentFromEvent(ev),
            (ev as { agentId?: string }).agentId,
          );
        }
        return;
      }
      case 'approval_request': {
        // 审批桥：gateway UI 面裁决 → control 'approvalReply' 解配对（映射单源在 run-assembly）
        try {
          const outcome = await this.requestApproval(n.input);
          await this.getRunBackend().control({
            type: 'approvalReply',
            approvalId: n.approvalId,
            result: approvalOutcomeToHitlAskResult(outcome),
          });
        } catch (err) {
          console.error('[Gateway] approval bridge failed:', err);
          await this.getRunBackend()
            .control({
              type: 'approvalReply',
              approvalId: n.approvalId,
              result: {
                decision: 'deny',
                denyDetail: err instanceof Error ? err.message : String(err),
              },
            })
            .catch(() => undefined);
        }
        return;
      }
      case 'client_tool_call': {
        // 客户端工具执行腿：原 handler（ClientToolHost 构造、闭包经 streamTransport 回客户端）。
        // 载荷还原（m2）：messages 随 notify 真实携带（不再 [] 占位）；abortSignal 用 per-call
        // AbortController（run 侧中止经 client_tool_cancel 撤销，不等 TTL）；效应账本跨进程
        // 不可得 → fail-loud 桩（禁 as never）。
        const tool = this.tools.find((t) => t.definition.name === n.toolName);
        const fail = (message: string): Promise<unknown> =>
          this.getRunBackend()
            .control({
              type: 'clientToolResult',
              callId: n.callId,
              outcome: { ok: false, error: { message } },
            })
            .catch(() => undefined);
        if (!tool) {
          await fail(`client tool "${n.toolName}" not found`);
          return;
        }
        const abort = new AbortController();
        this.clientToolAborts.set(n.callId, abort);
        try {
          if (!Array.isArray(n.messages)) {
            // F8：messages 是契约必填载荷；版本错位/坏 notify 时 fail-loud，
            // 不把 undefined 静默塞进 ToolExecutionContext
            throw new Error(`client_tool_call ${n.callId}: missing messages payload (protocol mismatch?)`);
          }
          const result = await tool.handler(n.args, {
            sessionId: n.sessionId,
            agentId: n.agentId,
            messages: n.messages,
            abortSignal: abort.signal,
            fileEffects: bridgeFileEffects,
            memoryEffects: bridgeMemoryEffects,
          });
          await this.getRunBackend()
            .control({
              type: 'clientToolResult',
              callId: n.callId,
              outcome: { ok: true, result },
            })
            .then((res: { ok: boolean; error?: { message: string } }) => {
              // ok:false = 回执没送到源实例（如回执路由缺失）——run 侧工具将永久
              // pending、整批结果不落。不静默吞（run-protocol 控制响应契约）。
              // 抛错不在此拦：交外层 catch 经 fail() 向 run 侧补发错误结果。
              if (!res.ok) {
                console.error(
                  `[Gateway] clientToolResult reply not delivered (callId ${n.callId}): ${res.error?.message ?? 'unknown'}`,
                );
              }
            });
        } catch (err) {
          await fail(err instanceof Error ? err.message : String(err));
        } finally {
          this.clientToolAborts.delete(n.callId);
        }
        return;
      }
      case 'client_tool_cancel': {
        // run 侧中止联动（m2）：撤销在途执行腿，createClientTool 按 abort 收尾其 pending
        this.clientToolAborts.get(n.callId)?.abort(new Error(n.reason ?? 'run aborted'));
        return;
      }
      case 'job_tool_call': {
        // job_* 工具执行（arch/jobs.md §3.6）：JobService 执行器（唯一写者）+
        // agentId 自限闸；结果经 control 'jobToolResult' 解配对。
        void (async () => {
          let outcome:
            | { ok: true; result: unknown }
            | { ok: false; error: { message: string; name?: string } };
          try {
            const { executeJobToolAction } = await import(
              '@octopi-agent/engine/harness/activation/jobs/tools.js'
            );
            // 归属随桥显式传入（multi-tenancy §3）：工具建的任务归属 = agent 归属。
            // ownerUserId 无 agent 侧取源（AgentDefinition 只有 tenantId）——恒容缺
            // default（管理归属，隔离不依赖它；已知不对称，见 open-problems）。
            // agent 定义不可寻 = 结构性异常（run 正在该 agent 上执行）——fail-loud 不回落
            const jobAgent = this.agents.get(n.agentId);
            if (!jobAgent) {
              throw new Error(`job_tool_agent_unresolvable: ${n.agentId}`);
            }
            const result = await executeJobToolAction(
              n.action,
              n.args,
              {
                agentId: n.agentId,
                ...(jobAgent.tenantId !== undefined ? { tenantId: jobAgent.tenantId } : {}),
              },
              this.jobToolDeps(),
            );
            outcome = { ok: true, result };
          } catch (err) {
            outcome = {
              ok: false,
              error: {
                message: err instanceof Error ? err.message : String(err),
                ...(err instanceof Error && err.name ? { name: err.name } : {}),
              },
            };
          }
          await this.getRunBackend()
            .control({ type: 'jobToolResult', callId: n.callId, outcome })
            .then((res: { ok: boolean; error?: { message: string } }) => {
              // ok:false = 回执没送到源实例（如回执路由缺失）——run 侧工具将永久
              // pending、整批结果不落。不静默吞（run-protocol 控制响应契约）。
              if (!res.ok) {
                console.error(
                  `[Gateway] jobToolResult reply not delivered (callId ${n.callId}): ${res.error?.message ?? 'unknown'}`,
                );
              }
            })
            .catch((err: unknown) => {
              console.warn(
                '[Gateway] jobToolResult reply failed:',
                err instanceof Error ? err.message : err,
              );
            });
        })();
        return;
      }
      case 'message_tool_call': {
        // send_message 工具执行（arch/outbound-messaging.md §1）：sendViaEndpoint
        // 单源发送链（端点护栏+出站记录）；结果经 control 'messageToolResult' 解配对。
        void (async () => {
          let outcome:
            | { ok: true; result: unknown }
            | { ok: false; error: { message: string; name?: string } };
          try {
            const { executeMessageToolAction } = await import(
              '@octopi-agent/engine/harness/activation/notifications/tools.js'
            );
            const result = await executeMessageToolAction(
              n.action,
              n.args,
              {
                agentId: n.agentId,
                sessionId: n.sessionId,
                // 无人值守透传（peer 端点 allowUnattended 授权闸；判据单源 run 侧 Runner 注入）
                ...(n.unattended === true ? { unattended: true } : {}),
              },
              this.messageToolDeps(),
            );
            outcome = { ok: true, result };
          } catch (err) {
            outcome = {
              ok: false,
              error: {
                message: err instanceof Error ? err.message : String(err),
                ...(err instanceof Error && err.name ? { name: err.name } : {}),
              },
            };
          }
          await this.getRunBackend()
            .control({ type: 'messageToolResult', callId: n.callId, outcome })
            .then((res: { ok: boolean; error?: { message: string } }) => {
              // ok:false = 回执没送到源实例——run 侧工具将永久 pending。不静默吞。
              if (!res.ok) {
                console.error(
                  `[Gateway] messageToolResult reply not delivered (callId ${n.callId}): ${res.error?.message ?? 'unknown'}`,
                );
              }
            })
            .catch((err: unknown) => {
              console.warn(
                '[Gateway] messageToolResult reply failed:',
                err instanceof Error ? err.message : err,
              );
            });
        })();
        return;
      }
      case 'ask_user_request': {
        // ask_user 跨通道配对：挂 pending question 等 UI 作答；回执经 control 解配对。
        // 失败如实回 ok:false（子进程侧工具 fail-loud，不吞）。
        void this.askUser({
          sessionId: n.sessionId,
          agentId: n.agentId,
          question: n.question,
          ...(n.options === undefined ? {} : { options: n.options }),
        })
          .then((answer) =>
            this.getRunBackend()
              .control({
                type: 'askUserReply',
                askId: n.askId,
                outcome: { ok: true, answer },
              })
              .then((res: { ok: boolean; error?: { message: string } }) => {
                // ok:false = 回执没送到源实例（如回执路由缺失）——run 侧 ask_user 将
                // 永久 pending。不静默吞（run-protocol 控制响应契约）。
                if (!res.ok) {
                  console.error(
                    `[Gateway] askUserReply not delivered (askId ${n.askId}): ${res.error?.message ?? 'unknown'}`,
                  );
                }
              }),
          )
          .catch((err) =>
            this.getRunBackend()
              .control({
                type: 'askUserReply',
                askId: n.askId,
                outcome: {
                  ok: false,
                  error: { message: err instanceof Error ? err.message : String(err) },
                },
              })
              .then((res: { ok: boolean; error?: { message: string } }) => {
                if (!res.ok) {
                  console.error(
                    `[Gateway] askUserReply (error outcome) not delivered (askId ${n.askId}): ${res.error?.message ?? 'unknown'}`,
                  );
                }
              }),
          )
          // 补发腿的拒绝不留白：链尾留痕，避免 unhandled rejection 打死进程
          .catch((err: unknown) => {
            console.warn(
              '[Gateway] askUserReply reply failed:',
              err instanceof Error ? err.message : err,
            );
          });
        return;
      }
      case 'commands_registered': {
        for (const c of n.commands) {
          this.commandRouter.register(c.definition, c.ref);
        }
        return;
      }
    }
  }

  /**
   * 获取或惰性创建委派编排运行时（arch/delegation.md §7/§14）。
   *
   * notify 通道的接收端（AgentSignalSource）默认随委派接线补挂，
   * 与 notifier 同源（gatewayBus）同生命周期；显式 agentSignal:false 时退化为
   * poll + 状态提示兜底。
   *
   * 任一 agent 声明了 delegation 策略才创建；否则返回 undefined，
   * 不为未使用委派的部署付出开销。
   *
   * @returns 委派运行时；无 agent 声明委派策略时为 undefined
   */
  private async ensureDelegationRuntime(): Promise<
    | import('@octopi-agent/engine/harness/collaboration/delegation/wiring.js').DelegationRuntime
    | undefined
  > {
    if (this.delegationRuntime) return this.delegationRuntime;
    // 首建合流：并发 buildAgent 共用一次创建（防双 runtime / 重复挂工具）；
    // 「无委派 agent」的结果不缓存，后续 agent 到达时重新判定
    if (!this.delegationRuntimePromise) {
      this.delegationRuntimePromise = this.wireDelegationRuntime()
        .then((rt) => {
          if (!rt) this.delegationRuntimePromise = undefined;
          return rt;
        })
        .catch((err) => {
          this.delegationRuntimePromise = undefined;
          throw err;
        });
    }
    return this.delegationRuntimePromise;
  }

  /** ensureDelegationRuntime 的实际构建（并发入口已由 promise 合流） */
  private async wireDelegationRuntime(): Promise<
    import('@octopi-agent/engine/harness/collaboration/delegation/wiring.js').DelegationRuntime | undefined
  > {
    // 先取模块：effectiveDelegationPolicy 在守卫里就要用
    const { createDelegationRuntime, effectiveDelegationPolicy } = await import(
      '@octopi-agent/engine/harness/collaboration/delegation/wiring.js'
    );

    // 委派**缺省默认开启**（arch/delegation.md §9.2）；只有全部 agent 显式关闭才不接线
    const anyDelegating = [...this.agents.values()].some(
      (a) => effectiveDelegationPolicy(a.delegation).canDelegate,
    );
    if (!anyDelegating) {
      if (!this.delegationSkippedLogged) {
        this.delegationSkippedLogged = true;
        const declared = [...this.agents.values()].map((a) => ({
          id: a.id,
          delegation: a.delegation ?? null,
        }));
        console.log(
          '[Gateway] Delegation tools NOT attached (no agent declares `delegation.canDelegate`). ' +
            'Enable by adding to octopi.json → agents[].delegation: ' +
            '{ "callable": true, "canDelegate": true, "maxDepth": 1 } ' +
            `(current agents: ${JSON.stringify(declared)})`,
        );
      }
      return undefined;
    }

    // notify 推送依赖接收端 AgentSignalSource；默认随委派接线补挂。
    // 显式 agentSignal:false 或挂载失败时不装 notifier——发进无人监听总线的通知
    // 不能被误标已送达（那正是曾经的断链故障），退化为 poll + 状态提示兜底。
    let notifyPush = !this.agentSignalPushDisabled;
    if (!notifyPush) {
      console.warn(
        '[Gateway] Delegation wired but notify push DISABLED (agentRuntime.agentSignal=false): ' +
          'results surface via delegate_get/delegate_list or the <delegation_status> hint only',
      );
    } else {
      try {
        await this.ensureAgentSignalSource();
      } catch (err) {
        notifyPush = false;
        console.warn(
          '[Gateway] AgentSignalSource mount failed, delegation notify push off (poll + hint fallback): ' +
            (err instanceof Error ? err.message : String(err)),
        );
      }
    }

    this.delegationRuntime = createDelegationRuntime({
      events: this.gatewayBus,
      notifyPush,
      maxActiveDelegationsPerSession: this.config.delegation?.maxActiveDelegationsPerSession,
    });
    console.log(
      notifyPush
        ? '[Gateway] Delegation runtime wired (shared gatewayBus, notify push on)'
        : '[Gateway] Delegation runtime wired (notify push off: poll + hint fallback)',
    );
    return this.delegationRuntime;
  }

  // buildAgent 内核已迁 RunAssembly（P0b：装配内核单一来源；面接线经 assembly hooks）。
  // 本委托方法保留为测试缝（gateway-plugin-tool / gateway-run-backend 直调或 spyOn）。
  private async buildAgent(agent: AgentDefinition): Promise<import('./run-assembly.js').RunAssemblyResult> {
    return this.assembly.buildAgent(agent);
  }

  /**
   * ①接入解析 + ②绑定解析（arch/service-topology-p2.md §2.3 四级管道前两级）：
   * bot 凭证归属锚定租户（Q11=a）→ bindings 表路由（路由真相源）→
   * legacy channelBindings（存量单租户面）→ 未绑定兜底策略（§9：可配 reject）。
   */
  private resolveInbound(
    msg: ChannelMessage,
  ):
    | { outcome: 'routed'; agent: AgentDefinition; binding?: Binding }
    | { outcome: 'rejected'; reason: string } {
    // 显式寻址优先（WebUI 侧栏选中的 agent / 触发器指定 agent）：metadata.agentId
    // 命中注册表即用——否则向导新建的 agent 永远被 channelBindings/fallback 遮蔽（#14）。
    const explicitId = msg.metadata?.agentId as string | undefined;
    if (explicitId) {
      const explicit = this.agents.get(explicitId);
      if (explicit) {
        // 显式寻址不得跨租户参与（§7 硬边界）：租户锚定 bot 上指向他租户 registry agent
        // 一律拒（config agent=宿主资产不受此闸）。宿主面渠道（锚=DEFAULT）的显式寻址
        // 属 §9.1-3 端点身份面，随 T4b 收口。
        const anchor = this.channelTenant(msg.channel);
        const record = this.registry?.getAgent(explicit.id as AgentId);
        if (record && anchor !== DEFAULT_TENANT_ID && record.tenantId !== anchor) {
          return {
            outcome: 'rejected',
            reason: `explicit agent "${explicit.id}" belongs to another tenant than channel anchor ${anchor}`,
          };
        }
        return { outcome: 'routed', agent: explicit };
      }
    }
    // ② 绑定解析：租户锚（bot 归属）→ (tenantId, platform, identity) → agentId
    const tenantId = this.channelTenant(msg.channel);
    // MIN-4 口径：builtin 适配器双 label（http/ws）同属一个 bot——优先按消息 label 查
    // （存量 platform='ws' 行继续命中），miss 再按适配器 label 归一查（'http'，推荐写法）。
    // 插件渠道 label 即 platform，无别名
    let binding =
      this.registry?.resolveBinding({ tenantId, platform: msg.channel, identity: msg.senderId }) ?? null;
    if (!binding && msg.channel === 'ws') {
      binding = this.registry?.resolveBinding({ tenantId, platform: 'http', identity: msg.senderId }) ?? null;
    }
    if (binding) {
      const bound = this.agents.get(binding.agentId);
      if (bound) return { outcome: 'routed', agent: bound, binding };
      // 绑定指向已消失的 agent：绑定行是「该身份曾被映射到某 agent」的证据，
      // 配置漂移不等于未绑定——一律弃收（不落兜底/legacy，不把流量送去错 agent，
      // 也不靠 unboundPolicy 兜错误配置），warn 明示（评审 MIN-1）
      return {
        outcome: 'rejected',
        reason: `binding ${binding.bindingId} targets missing agent "${binding.agentId}" — dropped (configuration drift)`,
      };
    }
    // legacy channelBindings（存量单租户面）：只扫 DEFAULT 域 agent——registry agent
    // 的定义白名单不含 channelBindings（src/registry-bridge.ts），但不再依赖这个隐式
    // 不变量，域过滤写进代码（评审 MIN-10）
    for (const agent of this.agents.values()) {
      if ((agent.tenantId ?? DEFAULT_TENANT_ID) !== DEFAULT_TENANT_ID) continue;
      if (agent.channelBindings) {
        const binding = agent.channelBindings[msg.channel];
        if (binding) {
          if (binding === '*' || binding === `user:${msg.senderId}`) {
            return { outcome: 'routed', agent };
          }
        }
      }
    }
    // 未绑定流量（§9「落 default 租户兜底策略」）：兜底候选**仅 config 宿主 agent**
    // （tenantId 未声明的宿主资产，宿主显式提供的服务面）——绝不落其他租户的 agent；
    // DEFAULT 租户 registry agent 也不作兜底（它是租户资产，会话归属锚定后会与
    // principal 归属打架——T4b 评审 MAJ-7 场景 A）。可配 reject 明示拒收
    if ((this.config.tenancy?.unboundChannelPolicy ?? 'fallback') === 'reject') {
      return {
        outcome: 'rejected',
        reason: `no binding for ${tenantId}:${msg.channel}:${msg.senderId} (tenancy.unboundChannelPolicy=reject)`,
      };
    }
    const fallback = [...this.agents.values()].find((a) => a.tenantId === undefined);
    if (!fallback) {
      return {
        outcome: 'rejected',
        reason: `no binding for ${tenantId}:${msg.channel}:${msg.senderId} and no default-domain fallback agent`,
      };
    }
    console.warn(`[Gateway] No channel binding match for ${msg.channel}:${msg.senderId}, falling back to default-domain agent "${fallback.id}"`);
    return { outcome: 'routed', agent: fallback };
  }

  private buildSessionKey(agent: AgentDefinition, msg: ChannelMessage, binding?: Binding): string {
    // 会话键以路由解析结果为准（agents 恒以 agent.id 为键，显式命中时与 metadata 一致；
    // fall-through（显式未命中、落绑定/兜底）时不得把陈旧 metadata.agentId 嵌进键——
    // 那会造出「键是死 id、跑的是别的 agent」的错位会话）
    const agentId = agent.id;

    // binding 行挂会话策略（§2.3 ③）：命中绑定时键由策略定义，且**优先于**客户端
    // sessionId——绑定策略是运营面的键控契约，客户端自报 id 不能架空它（评审 MAJ-2-A）
    switch (binding?.sessionPolicy) {
      case 'per-user':
        return `${agentId}:${msg.channel}:${msg.senderId}`;
      case 'per-chat':
        return `${agentId}:${msg.channel}:${msg.conversationId}`;
      case 'per-message':
        return `${agentId}:${msg.channel}:${msg.senderId}:${msg.id}`;
    }

    // 客户端自报 sessionId（WebUI REST/WS 会话续接）：可用，但归属校验在
    // handleInboundMessage 统一做（跨 agent/跨租户会话键 fail-loud 拒收）
    const clientSessionId = msg.metadata?.sessionId as string | undefined;
    if (clientSessionId) {
      return clientSessionId;
    }

    switch (this.dmScope) {
      case 'per-peer':
        return `${agentId}:${msg.senderId}`;
      case 'per-channel-peer':
        return `${agentId}:${msg.channel}:${msg.senderId}`;
      case 'per-conversation':
        // IM 群聊（飞书等）按会话聚合：一个 chat 一个会话，P2P 的 chat 亦稳定
        return `${agentId}:${msg.channel}:${msg.conversationId}`;
      default:
        return `${agentId}:main`;
    }
  }

  /**
   * 会话实例占用查询（live = 元索引 ∪ 磁盘文件名册 / 归档注册表=sealed / deleting=删除中）。
   * live 口径必须覆盖崩溃窗口的「有文件无索引」会话（jsonl.ts：索引最多缺条目、load 仍可读
   * 文件）——只看索引会把这类会话当空闲 id 重用（写进已存在的会话）。名册按调用一次快照
   * （一次索引读 + 一次目录扫描），候选 id 以已知形态精确匹配。
   */
  private sessionInstanceLookup(): SessionInstanceLookup {
    let roster: { ids: Set<string>; stems: Set<string> } | undefined;
    return {
      isLive: async (id) => {
        roster ??= await this.collectLiveRoster();
        return roster.ids.has(id) || roster.stems.has(toSessionFileName(id));
      },
      isSealed: async (id) => this.getArchiveService()?.find(id) !== undefined,
      isDeleting: (id) => this.isDeletingSession(id),
    };
  }

  /** 热库在世名册：元索引 id ∪ 磁盘 jsonl/state 文件名干（toSessionFileName 形态） */
  private async collectLiveRoster(): Promise<{ ids: Set<string>; stems: Set<string> }> {
    const ids = new Set((await this.store.list()).map((m) => m.id));
    const stems = new Set<string>();
    const raw = this.rawStore as { sessionsDir?: string } | undefined;
    const sessionsDir = raw?.sessionsDir ?? join(getOctopiHome(), 'sessions');
    try {
      const { readdir } = await import('node:fs/promises');
      for (const name of await readdir(sessionsDir)) {
        if (name.endsWith('.state.json')) {
          stems.add(name.slice(0, -'.state.json'.length));
        } else if (name.endsWith('.jsonl') && !name.endsWith('.events.jsonl')) {
          stems.add(name.slice(0, -'.jsonl'.length));
        }
      }
    } catch {
      // sessions/ 不可读：名册退化为索引口径（存储健康另有检查面；不静默吞为「空」）
    }
    return { ids, stems };
  }

  private static isTerminalWsEvent(type: string): boolean {
    return (
      type === 'step.end' ||
      type === 'engine.end' ||
      type === 'engine.error' ||
      type === 'aborted' ||
      type === 'interrupted' ||
      type === 'command.result'
    );
  }

  private emitEvent(event: AgentEvent): void {
    for (const listener of this.listeners) {
      try {
        listener(event);
      } catch {
        // listener 错误不应中断流程
      }
    }
  }

  /**
   * 获取或创建 provider 熔断器
   */
  private getCircuitBreaker(providerName: string): CircuitBreaker {
    let cb = this.circuitBreakers.get(providerName);
    if (!cb) {
      cb = new CircuitBreaker({
        failureThreshold: 5,
        recoveryTimeoutMs: 30_000,
        name: providerName,
      });
      this.circuitBreakers.set(providerName, cb);
    }
    return cb;
  }

  /**
   * 获取所有熔断器状态
   */
  getCircuitBreakerStatus(): Record<string, { state: string; failureCount: number }> {
    const result: Record<string, { state: string; failureCount: number }> = {};
    for (const [name, cb] of this.circuitBreakers) {
      result[name] = cb.snapshot();
    }
    return result;
  }
}

/**
 * WS 广播前剥离 context.layers.assembled 的层正文 content 与
 * context.slots.assembled 的插槽正文 content
 *
 * Gateway 缓存/REST 仍保留全文；UI 点选层/插槽时经 REST 拉取。
 * preview 保留在 WS，便于未点选时浏览摘要。
 */
function stripLayerContentFromEvent(event: AgentEvent): AgentEvent {
  const data = event.data as
    | {
        manifest?: AssembleManifest;
        slots?: Array<Record<string, unknown>>;
        [k: string]: unknown;
      }
    | undefined;
  if (!data) return event;
  let next = event;
  if (data.manifest?.layers) {
    next = {
      ...next,
      data: {
        ...(next.data as Record<string, unknown>),
        manifest: {
          ...data.manifest,
          layers: data.manifest.layers.map(({ content: _content, ...rest }) => rest),
        },
      },
    } as AgentEvent;
  }
  if (Array.isArray(data.slots)) {
    next = {
      ...next,
      data: {
        ...(next.data as Record<string, unknown>),
        slots: data.slots.map(({ content: _content, ...rest }) => rest),
      },
    } as AgentEvent;
  }
  return next;
}

/**
 * 装配实录归档行（R1 装配日志）：
 * - 打平 payload 到顶层（`<sid>.events.jsonl` 既有行形状 = RunTimelineEventView 打平）；
 * - 去层正文 `content` **与层摘录 `preview`**——取证只需 query/querySource/层状态，
 *   preview 是用户私有内容摘录（memory/cognition/wisdom 正文前 400 字），不落盘、
 *   不随会话归档包迁移（隐私保留决策，2026-12-07）。
 */
function toAssembledArchiveRow(event: AgentEvent): Record<string, unknown> {
  const { data, ...rest } = stripLayerContentFromEvent(event);
  const d = (data ?? {}) as {
    manifest?: { layers?: Array<Record<string, unknown>> };
    [k: string]: unknown;
  };
  const manifest = d.manifest?.layers
    ? {
        ...d.manifest,
        layers: d.manifest.layers.map(({ preview: _preview, content: _content, ...l }) => l),
      }
    : d.manifest;
  return { ...rest, ...d, ...(d.manifest ? { manifest } : {}) };
}
