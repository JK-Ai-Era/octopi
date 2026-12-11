/**
 * @octopi-agent/engine — Harness 10 域 + Integration 库能力（Agent.run() 运行时）
 *
 * 不含 gateway / cli / 预构建 WebUI（见 arch/npm-package-split.md §3.3）。
 */

// ============================================================
// Core 层（Kernel 契约 re-export）
// ============================================================

export { DefaultEventBus, NoopEventBus } from '@octopi-agent/core/primitives/event-bus.js';
export { AgentEvents } from './harness/shared/events/agent-event-map.js';
export type { AgentEventMap, KnownAgentEventType, TypedAgentEvent } from './harness/shared/events/agent-event-map.js';
export type { AgentEvent, EventHandler, Disposable } from '@octopi-agent/core/primitives/event-bus.js';
export { DefaultSecurityGuard } from './harness/governance/security/default-security-guard.js';
export { BudgetPolicyEngine, DEFAULT_BUDGET } from './harness/run/budget/budget.js';
export type { BudgetPolicyConfig } from './harness/run/budget/budget.js';
export { UsageLedger } from './harness/governance/accounting/usage-ledger.js';
export type { UsageLedgerSnapshot } from './harness/governance/accounting/usage-ledger.js';
export {
  emptyTokenUsage,
  makeTokenUsage,
  nominalTotalTokens,
  reportedPromptTokens,
} from '@octopi-agent/core/types/step.js';
export type { TokenUsage } from '@octopi-agent/core/types/step.js';

export type { ModelProvider, LLMRequest, LLMResponse, LLMStreamChunk, LLMToolDefinition } from '@octopi-agent/core/interfaces/model-provider.js';
/** 领域富模型（注册/权限/参数校验）；LLM 传输格式见 LLMToolDefinition */
export type { ToolDefinition, RegisteredTool, ToolHandler, ToolParameter, ToolSource, ToolExecutionContext } from '@octopi-agent/core/types/tools.js';
export type { ErrorStrategy, ErrorAction, OverflowAction } from '@octopi-agent/core/interfaces/error-strategy.js';
export type { SecurityAction } from '@octopi-agent/core/security-guard.js';
export type { Observer, Span, LogLevel } from '@octopi-agent/core/interfaces/observer.js';
export type { SessionStore, SessionListFilter } from '@octopi-agent/core/interfaces/session-store.js';
export type { SessionData, SessionLifecycleMeta, SessionLifecycleStatus, MemoryExtractionStatus } from './harness/session/types.js';

export type {
  ContextEngine,
  ContextEngineInfo,
  AssembleParams,
  AssembleResult,
  IngestParams,
  AfterStepParams,
  TokenEstimator,
  SummarizeFunction,
  MessageSelector,
  SelectResult,
  SelectOptions,
  BudgetAllocator,
  BudgetAllocateParams,
  BudgetAllocateResult,
  ContextSizeSnapshot,
} from './harness/context/types.js';
export { contextSizeSnapshot, isContextSizeSnapshot } from './harness/context/types.js';

// ============================================================
// Harness 层
// ============================================================

// 观测装配：注册 Integration 默认工厂，使 AgentBuilder.trace() 一行生效
import { setRunTelemetryFactory } from './harness/observability/run-telemetry.js';
import { createRunTelemetry } from './integration/observability/run-telemetry.js';
setRunTelemetryFactory(createRunTelemetry);

export { setRunTelemetryFactory, getRunTelemetryFactory } from './harness/observability/run-telemetry.js';
export type { RunTelemetry, RunTelemetryFactory } from './harness/observability/run-telemetry.js';
export { createRunTelemetry } from './integration/observability/run-telemetry.js';

export { AgentBuilder, createAgent, DefaultErrorStrategy, isSubsystemAllowed, discoverSubsystemSpecs } from './harness/agent/builder.js';
export type { AgentTraceOptions } from './harness/agent/builder.js';
export type { AgentBuildOptions, AgentBuildResult, AgentBuildCoreResult } from './harness/agent/builder.js';
export type { ChannelAdapter, ChannelMessage, ChannelReply } from './harness/extension/plugin-ecosystem/channel-types.js';
export { Agent } from './harness/run/agent/index.js';
export type { AgentOptions, RunIdentity } from './harness/run/agent/index.js';
export type { HarnessLoopEvent, BudgetControlEvent, ControlStopMetric, PolicyUnit } from './harness/run/reliability/harness-events.js';
export { SessionAwareRunner } from './harness/run/runner.js';
export {
  DEFAULT_TOOL_ISOLATION,
  resolveToolIsolationCwd,
} from './harness/extension/execution-environment/isolation.js';
export type { ToolIsolationMode } from './harness/extension/execution-environment/isolation.js';
export {
  TurnFileUndoLog,
  commitSessionFileUndo,
  discardSessionFileUndo,
  resolveSessionUndoPaths,
  resolveSessionUndoOnClose,
  createUnconfiguredFileEffects,
  createUnconfiguredMemoryEffects,
} from './harness/extension/execution-environment/undo-log.js';
export {
  TurnMemoryJournal,
  JournaledMemoryStore,
  createMemoryRestorer,
  discardMemoryUndo,
} from './harness/extension/execution-environment/memory-undo.js';
export type {
  MemoryUndoEntry,
  MemoryEffectRestorer,
  DiscardMemoryEffectsResult,
} from './harness/extension/execution-environment/memory-undo.js';
export type { MemoryEffectJournal, MemoryEffectDomain } from '@octopi-agent/core/types/tools.js';
export {
  resolveEffectiveEffectPolicy,
  mergeEffectPolicy,
  requiresJail,
  buildOpsJailState,
  isPathAllowed,
  isToolAllowedOnSurface,
  DEFAULT_EFFECT_RUN_MODE,
  readSessionEffectOverrides,
  normalizeTransactionRoots,
  mergeTransactionRoots,
  SESSION_EFFECT_OVERRIDES_KEY,
} from './harness/extension/execution-environment/effect-policy.js';
export {
  ProcessSandbox,
  createProcessSandbox,
  assessL4ProcessMinimum,
  probeProcessIsolation,
  scrubEnv,
  killProcessTree,
  supervisedSpawnProfile,
} from './harness/extension/execution-environment/index.js';
export type {
  ProcessIsolationProfile,
  IsolationBackend,
  L4ProcessAssessment,
} from './harness/extension/execution-environment/process-isolation.js';
export {
  runWithToolLimits,
  resolveToolTimeoutMs,
  ToolTimeoutError,
} from './harness/extension/execution-environment/resource-limits.js';
export type {
  EffectIntent,
  ConfirmEffect,
  ConfirmEffectDecision,
  UntrustedAdmission,
  JailIntent,
  OnJailUnavailable,
  OpsJailState,
  ToolSurface,
  SecurityDegradation,
  SessionEffectOverrides,
} from './harness/extension/execution-environment/effect-policy.js';
export type {
  EffectRunMode,
  EffectPolicyConfig,
  EffectiveEffectPolicy,
  PathContainment,
  ShellEscapePolicy,
} from './harness/extension/execution-environment/effect-policy.js';
export {
  scanOrphanSessionUndo,
} from './harness/extension/execution-environment/undo-log.js';
export { scanOrphanSessionTransform } from './harness/session/transform-store.js';
export type {
  SessionUndoPaths,
  FileUndoEntry,
  DiscardFileEffectsResult,
  DiscardConflictReason,
  EditResendResult,
  NotReversedEffects,
  NotReversedReason,
  UndoLimitConfig,
  OrphanUndoDir,
} from './harness/extension/execution-environment/undo-log.js';
export type { ShellJournalMode } from './harness/extension/execution-environment/effect-policy.js';
export type { ToolFileEffects } from '@octopi-agent/core/types/tools.js';
export { InProcessSessionLock } from './harness/run/concurrency/session-lease.js';
export type { SessionLease } from './harness/run/concurrency/session-lease.js';
export {
  SessionAclService,
  BUILTIN_SESSION_ROLES,
  computeEffectiveRights,
} from './harness/governance/session-acl/index.js';
export type {
  SessionRights,
  EffectiveSessionRights,
  SessionParticipant,
  SessionAclConfig,
  PrincipalRef,
  SessionSwitchMode,
  SwitchSessionResult,
} from './harness/governance/session-acl/types.js';
export type { SessionSwitchRecord } from './harness/session/types.js';
export type { RunAuditRecord } from './harness/activation/types.js';
export { loadPersona, composePersonas, PersonaSource } from './harness/agent/persona.js';

export { DefaultContextEngine } from './harness/context/default-context-engine.js';
export type { DefaultContextEngineConfig } from './harness/context/default-context-engine.js';
export { HeuristicTokenEstimator, estimateTextTokens } from './harness/context/index.js';
export { DefaultMessageSelector } from './harness/context/message-selector.js';
export { DefaultBudgetAllocator } from './harness/context/budget-allocator.js';

export { CapabilityEnforcer, PluginTrustLevel } from './harness/governance/security/capability-enforcer.js';

export { PluginManager } from './harness/extension/plugin-ecosystem/plugins/manager.js';
export { definePlugin } from './harness/extension/plugin-ecosystem/plugins/entry.js';
export type { OctopiPluginDefinition } from './harness/extension/plugin-ecosystem/plugins/entry.js';
export { PluginApi } from './harness/extension/plugin-ecosystem/plugins/api.js';
export { PluginLoader, resolvePluginEnableState } from './harness/extension/plugin-ecosystem/plugins/loader.js';
export type { LoadedPlugin, PluginLoaderConfig, PluginEntryConfig, PluginDiagnostic, PluginEnableState } from './harness/extension/plugin-ecosystem/plugins/loader.js';
export {
  doctorPlugin,
  collectPluginFiles,
  listPluginFiles,
  diffPluginCopy,
} from './harness/extension/plugin-ecosystem/plugins/doctor.js';
export type { PluginFinding, PluginDoctorResult, PluginFileInventory } from './harness/extension/plugin-ecosystem/plugins/doctor.js';
export { PluginContributionRegistry } from './harness/extension/plugin-ecosystem/plugins/contribution-registry.js';
export { validateManifest, parseManifest, validatePluginConfig, PLUGIN_API_VERSION } from './harness/extension/plugin-ecosystem/plugins/manifest.js';
export type { PluginManifest, PluginContributions, PluginHookName, PluginSessionOpName } from './harness/extension/plugin-ecosystem/plugins/manifest.js';

export { DefaultSkillManager, FileSystemSkillSource } from './harness/extension/plugin-ecosystem/skills/manager.js';
export type { SkillSource, DiscoveredSkill } from './harness/extension/plugin-ecosystem/skills/manager.js';
export type { SkillDefinition, SkillManager, SkillLoadResult, SkillFileEntry, SkillFileLoadResult } from './harness/extension/plugin-ecosystem/skills/types.js';
export type { SkillLoadVerdict, SkillLoadGuard } from './harness/extension/plugin-ecosystem/skills/lifecycle.js';
/** 产品装配 DTO（非 Kernel）；ModelInfo/ToolPolicy 仍从 core/types 导出 */
export type { AgentPersona, ModelConfig, AgentDefinition } from './harness/shared/types/agent-definition.js';

export { DefaultToolBus } from './harness/extension/plugin-ecosystem/tools/tool-bus.js';
export {
  buildToolLlmParameters,
  prepareHandlerArgs,
  readToolCallPurpose,
  resolveToolCallPurpose,
  sanitizeToolJsonSchema,
  toolDeclaresPurpose,
  TOOL_PURPOSE_PARAM,
  TOOL_PURPOSE_SYSTEM_NOTE,
} from './harness/agent/tool-purpose.js';

export {
  createClientTool,
  makeClientToolCallId,
  ClientToolRegistry,
  DEFAULT_CLIENT_TOOL_TIMEOUT_MS,
} from './harness/extension/plugin-ecosystem/client-tools/index.js';
export type {
  ClientToolCall,
  ClientToolCallId,
  ClientToolCallOutcome,
  ClientToolDescriptor,
  ClientToolDeviceMeta,
  ClientToolErrorReason,
  ClientToolInvoker,
  ClientToolInteraction,
  ClientToolName,
  ClientToolProvider,
  ClientToolFileRef,
  ClientToolResult,
  ClientToolSensitivity,
  ClientToolRouteDecision,
} from './harness/extension/plugin-ecosystem/client-tools/index.js';
export { getBuiltinTools, createShellTool, createFileReadTool, createFileWriteTool, createFileDeleteTool, createFileListTool } from './harness/extension/plugin-ecosystem/tools/builtin.js';
export { createFileSearchTool } from './harness/extension/plugin-ecosystem/tools/file-search.js';
export { createToolSet } from './harness/extension/plugin-ecosystem/tools/tool-set.js';
export { readGitStatusSnapshot, parsePorcelainV2 } from './harness/extension/plugin-ecosystem/tools/git-status-snapshot.js';
export type {
  GitStatusSnapshot,
  GitStatusSnapshotBody,
  GitStatusSnapshotOptions,
  GitStatusEntry,
  GitStatusBranch,
  GitStatusCounts,
  GitStatusGroup,
  GitStatusKind,
} from './harness/extension/plugin-ecosystem/tools/git-status-snapshot.js';
export { createSummaryPort, applyToolOutputGate, createCompactEngine } from './harness/context/capabilities/index.js';
export { createDefaultDocumentPort, createDocumentPortFromConfig, DocumentExtractError } from './harness/capabilities/document/index.js';
export type { SummaryPort, SummaryPolicy, ContentUnit, ToolSummarySupport, CompactEngine, CompactOutcome, CompactTransportOutcome } from './harness/context/capabilities/index.js';
export { toCompactTransport } from './harness/context/capabilities/compact/types.js';
export type { DocumentPort, ExtractResult, ExtractSource } from './harness/capabilities/document/index.js';
export type { ToolSet, ToolSetConfig } from './harness/extension/plugin-ecosystem/tools/tool-set.js';
export { createWebSearchTool } from './harness/extension/plugin-ecosystem/tools/web-search.js';
export type { WebSearchToolOptions } from './harness/extension/plugin-ecosystem/tools/web-search.js';
export {
  createSessionHistoryPort,
  resolveHistoryAccess,
} from './harness/session/history/index.js';
export {
  createSessionHistoryTools,
  createSessionSearchTool,
  createSessionReadTool,
} from './harness/extension/plugin-ecosystem/tools/session-history.js';
export type {
  SessionHistoryPort,
  SessionHistoryQuery,
  SessionHistorySearchResult,
} from './harness/session/history/index.js';

export { buildFromConfig } from './harness/agent/config-bridge.js';
export type { BuiltAgent } from './harness/agent/config-bridge.js';

// ── Delegation（L2 委派契约层；arch/delegation.md）──
export {
  DefaultAgentRegistry,
  DelegationStore,
  DelegateService,
  DelegateResolutionError,
  InProcessTransport,
  RunnerChildRunPort,
  createChildRunExecutor,
  createDelegationNotifier,
  renderDelegationNotice,
  wireDelegation,
  createDelegationRuntime,
  AgentRegistryEvents,
  DelegationEvents,
  DELEGATION_SCHEMA_VERSION,
  DEFAULT_DELEGATION_OUTPUT_CHARS,
  normalizeMaxOutputChars,
} from './harness/collaboration/delegation/index.js';
export type {
  Delegation,
  DelegateRequest,
  DelegateResult,
  AgentHandle,
  AgentRegistry,
  AgentInfo,
  AgentQuery,
  AgentRelation,
  AgentRelationType,
  AgentDelegationPolicy,
  DelegateTransport,
  DelegatableAgent,
  DelegationRuntime,
} from './harness/collaboration/delegation/index.js';

// ============================================================
// Integration 层（engine 库能力）
// ============================================================

export { JsonlSessionStore } from './integration/storage/jsonl.js';
export { InMemorySessionStore } from './integration/storage/memory.js';
export { SessionArchiveManager } from './integration/storage/archive-manager.js';
export type { ArchiveManagerOptions } from './integration/storage/archive-manager.js';
export {
  createSqliteSessionIndex,
  rebuildSessionIndexFromStore,
  ensureSessionIndexFresh,
} from './integration/storage/session-index.js';
export type {
  SessionIndexBackend,
  SessionIndexSink,
} from './integration/storage/session-index.js';

export { NoopObserver } from './integration/observability/noop-observer.js';
export { LogObserver } from './integration/observability/log-observer.js';
export { TraceLogger, TraceCollector, getTraceLogger, resetTraceLogger, TraceLevel, TRACE_LEVEL_NAMES, TRACE_EVENTS, ConsoleExporter, JsonlFileExporter, WebhookExporter, createExporter, MetricsAggregator, formatMetricsSnapshot, ObserverBridge } from './integration/observability/index.js';
export type { TraceEvent, TraceLoggerConfig, TraceCollectorConfig, TraceExporter, ExporterConfig, AnyExporterConfig, MetricsSnapshot, LatencyStats, MetricsAggregatorConfig, ObserverBridgeConfig } from './integration/observability/index.js';

export { OpenAIProvider } from './integration/providers/openai.js';
export type { OpenAIProviderConfig } from './integration/providers/openai.js';
export { AnthropicProvider } from './integration/providers/anthropic.js';
export type { AnthropicProviderConfig } from './integration/providers/anthropic.js';

export {
  createDuckDuckGoProvider,
  createTavilyProvider,
  createBraveProvider,
  createSerperProvider,
  createMimoProvider,
  createWebSearchProviderFromSlot,
  resolveWebSearchProviders,
  createWebSearchWithFallback,
} from './integration/web-search/index.js';
export type {
  WebSearchProvider,
  WebSearchOptions,
  WebSearchResponse,
  WebSearchResultItem,
  WebSearchConfig,
  WebSearchProviderSlotConfig,
  ResolvedWebSearchProviders,
} from './integration/web-search/index.js';

// ============================================================
// Config（类型 + 工厂）
// ============================================================

export {
  createProviderFromConfig,
  createChannelAdapterFromConfig,
  resolveModelConfig,
  flattenModels,
  resolveListenHost,
  resolveViteHostArg,
  isLanHost,
} from './config.js';
export type {
  ModelsConfig,
  ModelProviderConfig,
  ModelCapability,
  ModelInputType,
  NormalizedHarnessConfig,
  NormalizedModelInfo,
  HarnessConfig,
  AgentConfig,
  ContextEngineConfig,
  ContextAssemblerConfig,
  ChannelConfig,
  PluginConfig,
  Defaults,
  NetworkHostConfig,
  WebSearchToolConfig,
  WebSearchProviderSlot,
} from './config.js';
export { engineConfigSchema } from './config-schema/engine.js';
export type { EngineConfig } from './config-schema/engine.js';
export { getBuiltinModelInfo, mergeWithBuiltinInfo } from './builtin-model-info.js';

// ============================================================
// Core types（Kernel 词汇表）
// ============================================================

export * from '@octopi-agent/core/types.js';
export { getTextContent, hasMediaContent } from '@octopi-agent/core/types.js';

// （AsyncTaskStore 已随 orchestration 收窄删除，见 arch/delegation.md §12.2）
export type {
  MemoryStore, MemoryEntry, MemoryType, MemoryQuery, MemoryStats,
  WisdomStore, WisdomEntry, WisdomStatus, WisdomOrigin, WisdomKind,
  WisdomScenario, WisdomEffect, WisdomDerivation, WisdomOutcomes,
  AdmitWisdomInput, AdmitWisdomResult, WisdomInjectQuery, WisdomInjectPick, WisdomStats,
  ConceptGraphStore, ConceptNode, ConceptEdge, ConceptGraph,
  ConceptKind, ConceptRelationType, ConceptStatus, EvidenceClass, EdgeBasis,
  AdmitConceptInput, AdmitConceptResult, AdmitEdgeInput, AdmitEdgeResult,
  SpreadingActivateOptions, ActivatedGraph, ConceptGraphStats, DecayResult,
  MergeCandidate, ConceptGateReason,
  KnowledgeCatalogItem, KnowledgeCatalogProvider,
  Planner, Reflector, AgentState,
} from './harness/index.js';
export type {
  McpClient, McpManager, McpServerConfig, McpToolDefinition, McpToolResult,
} from './harness/extension/plugin-ecosystem/mcp/types.js';
export type {
  MessageChannel, ProcessMessage,
} from './harness/collaboration/delegation/message-channel-types.js';
export type { HitlDecision } from '@octopi-agent/core/types/tools.js';
export {
  HitlDecisionCache,
  defaultHitlCache,
  resolveHitlDecision,
} from './harness/governance/human-in-the-loop/decision-cache.js';
export type {
  HitlChannel, HitlCacheScope,
} from './harness/governance/human-in-the-loop/decision-cache.js';
export type {
  SandboxProvider, Workspace, IsolationLevel, SandboxConfig, SandboxResult,
} from './harness/extension/execution-environment/types.js';
export type {
  EventSource, EventSourceDescriptor, ExternalEvent,
} from './harness/activation/event-source-types.js';
