/**
 * Core 类型子模块 barrel — Kernel 词汇表
 */

// ── 消息系统 ──
export type {
  MessageRole,
  MessageSource,
  TextBlock,
  ImageBlock,
  AudioBlock,
  VideoBlock,
  FileBlock,
  ContentBlock,
  ToolCall,
  ToolResult,
  Message,
} from './messages.js';
export { getTextContent, hasMediaContent } from './messages.js';

// ── 模型能力 / 工具策略 ──
export type {
  ModelInputType,
  ModelInfo,
  ToolPolicy,
} from './agent-definition.js';
export { modelAcceptsInput } from './agent-definition.js';
export { DEFAULT_CONTEXT_WINDOW } from './model-info.js';

// ── Session ──
export type { SessionStatus, SessionMeta, SessionSpawnLink, JobSessionOrigin, SessionAgentMatchPick, TenantId } from './session.js';
export { sessionMatchesAgent, DEFAULT_TENANT_ID, PLATFORM_TENANT_ID } from './session.js';

// ── Step ──
export type { TokenUsage, Step } from './step.js';
export {
  emptyTokenUsage,
  makeTokenUsage,
  nominalTotalTokens,
  reportedPromptTokens,
} from './step.js';

// ── 工具系统 ──
export { TOOL_CAPABILITIES } from './tools.js';
export type {
  ToolParameter,
  ToolDefinition,
  ToolCapability,
  ToolExecutionContext,
  ToolHandler,
  RegisteredTool,
  ToolResultAger,
  ToolResultAgingInput,
  ToolSource,
  HitlDecision,
  ConfirmOutcome,
} from './tools.js';

// ── 队列 / 思考级别 ──
export type { QueueMode } from './queue-mode.js';
export type { ThinkingLevel } from './thinking-level.js';

// 测试编排词表见 harness/shared/events/scenario-events.ts
