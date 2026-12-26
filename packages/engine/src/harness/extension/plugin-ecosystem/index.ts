/**
 * Plugin Ecosystem 领域 — 插件生态
 *
 * 职责：Plugin 系统、Skill 管理、工具注册、MCP 集成、斜杠命令。
 */
export * from './plugins/index.js';
export * from './tools/index.js';
export * from './client-tools/index.js';
export type { ChannelAdapter, ChannelAttachment, ChannelMessage, ChannelReply, ChannelReplyTo, ChannelSendReceipt } from './channel-types.js';
export { BUILTIN_CHANNEL_IDS } from './channel-types.js';
export { DefaultSkillManager, FileSystemSkillSource } from './skills/manager.js';
export type { SkillSource, DiscoveredSkill } from './skills/manager.js';
export type { SkillDefinition, SkillManager, SkillLoadResult, SkillFileEntry, SkillFileLoadResult } from './skills/types.js';
export type { SkillLoadVerdict, SkillLoadGuard } from './skills/lifecycle.js';
export * from './mcp/index.js';
export * from './commands/index.js';
