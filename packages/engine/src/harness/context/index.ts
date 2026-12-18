/**
 * Harness Context 模块导出
 */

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
  ContextCompactReason,
  ContextCompactEvent,
  ContextEmitFn,
  ContextSizeSnapshot,
  OverflowAlertEvent,
  ContextCompactSnapshot,
} from './types.js';
export { contextSizeSnapshot, isContextSizeSnapshot } from './types.js';
export { DefaultContextEngine } from './default-context-engine.js';
export type { DefaultContextEngineConfig } from './default-context-engine.js';
export {
  formatTurnId,
  formatTurnStartContent,
  formatTurnEndContent,
  formatTurnContextXml,
  extractUserMessageText,
  stripTurnContextXml,
  isTurnStartContent,
  isTurnEndContent,
  parseTurnIdFromContent,
  parseTurnEnvelope,
  joinSlotXml,
  unwrapUserText,
  messageText,
  escapeUserMessageText,
} from './turn-envelope.js';
export type { TurnEnvelopeSlot, TurnEnvelopeParts } from './turn-envelope.js';

// ── Token 估算（跨域门面；浏览器侧可直连 token-estimator / token-constants） ──
export { HeuristicTokenEstimator, estimateTextTokens, estimateLLMMessages } from './token-estimator.js';
export {
  CHARS_PER_TOKEN,
  TOOL_RESULT_CHARS_PER_TOKEN,
  JSON_CHARS_PER_TOKEN,
  MESSAGE_OVERHEAD_TOKENS,
  SAFETY_MARGIN,
  IMAGE_TOKEN_ESTIMATE,
  AUDIO_TOKEN_ESTIMATE,
  VIDEO_TOKEN_ESTIMATE,
} from './token-constants.js';

// ── 七层内容契约与装配 ──
export {
  LAYER_ORDER,
  LAYER_PRIORITY,
  LAYER_DEFAULT_SHARE,
  extractLayerQuery,
  extractLayerQueryWithSource,
  extractLayerFallbackQuery,
  isThinLayerQuery,
  hasLayerText,
} from './layer-types.js';
export type {
  ContextLayerId,
  LayerAssembleContext,
  LayerInjectTelemetry,
  LayerQuerySource,
  LayerContent,
  ContextLayer,
  LayerManifestEntry,
  AssembleManifest,
  SystemAssembleResult,
  ContextAssembler,
  ContextAssembleParams,
  ExtractLayerQueryOptions,
} from './layer-types.js';
export { DefaultContextAssembler, truncateTextToTokens } from './assembler.js';
export type { DefaultContextAssemblerConfig } from './assembler.js';
export {
  ALL_LAYER_IDS,
  MESSAGE_SLOT_PREVIEW_CHARS,
  buildContextLayersSnapshot,
  buildMessageSlotView,
  deriveLayerStatus,
  emptyContextLayersSnapshot,
  withMessageSlots,
} from './layer-snapshot.js';
export type {
  ContextLayersSnapshot,
  LayerRuntimeView,
  LayerUiStatus,
  MessageSlotView,
} from './layer-snapshot.js';
export { probeContextLayerHealth, probeAgentHomeHealth } from './layer-health.js';
export type {
  ContextLayerHealth,
  ContextLayerHealthEntry,
  ProbeContextHealthDeps,
} from './layer-health.js';
export {
  PersonaLayer,
  SkillLayer,
  RuntimeLayer,
  KnowledgeLayer,
  MemoryLayer,
  CognitionLayer,
  WisdomLayer,
  createDefaultLayers,
} from './layers.js';
export type { CreateDefaultLayersOptions } from './layers.js';
export type {
  KnowledgeCatalogItem,
  KnowledgeCatalogProvider,
} from '../knowledge/catalog-types.js';
export { createProviderSummarize, pickSummarizeProvider } from './summarize.js';
export type { CreateProviderSummarizeOptions } from './summarize.js';
export { createDefaultSystemPromptAssembler } from './system-prompt-assembler.js';
export { loadConstitution, productConstitutionPath } from './constitution/load-constitution.js';
export type { ConstitutionConfig, ConstitutionMode, LoadedConstitution } from './constitution/load-constitution.js';
export type {
  SystemPromptAssembleInput,
  SystemPromptAssembleOutput,
} from './system-prompt-assembler.js';
export {
  formatRuntimeDatetimeInjection,
  formatRuntimeWorkspaceInjection,
  withRuntimeDatetimeInjection,
  withRuntimeEnvironmentInjection,
} from './runtime-datetime.js';
export {
  clearRootInstructionCache,
  formatRootInstructionsInjection,
  loadRootInstructionDocs,
  loadRootInstructionsInjection,
} from './root-instructions.js';
export type { RootInstructionDoc } from './root-instructions.js';
