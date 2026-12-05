/** Plugin Tool mounting and authorization shared by ToolBus, Agent, and Gateway. */

import type { RegisteredTool, ToolPolicy, ToolSource } from '@octopi-agent/core/types.js';
import type { PluginToolRecord } from '../plugins/contribution-registry.js';
import { isToolPermitted } from '../../../governance/session-acl/tool-rights.js';
import type { ToolRights } from '../../../governance/session-acl/types.js';
import { resolveToolCapabilities } from '../../execution-environment/tool-capabilities.js';

/** Plugin Tools never inherit builtin's empty-allow visibility. */
export function isPluginToolPermitted(tool: RegisteredTool, policy?: ToolPolicy): boolean {
  return isPluginToolCallPermitted(tool.definition.name, tool.source, policy);
}

/**
 * 工具面准入单源（SEC-2 列表过滤）：插件源别默认 + 名称/能力漏斗。
 *
 * Runner（session ACL 求交）、Agent（run() 工具面）与 Builder（prompt 渲染）共用
 * 此判定——口径分叉即安全面漂移。SecurityGuard 注册面按锁定契约保留挂载全量
 * （存在性硬边界，不是授权面），不走此闸。
 * `rights` 为 session ACL 层（可缺）；无 policy 且无 rights 时仅插件源别闸生效
 * （插件工具永远不继承 builtin 的空 allow 可见性）。
 */
export function isToolFacePermitted(
  name: string,
  source: ToolSource | undefined,
  policy?: ToolPolicy,
  rights?: ToolRights,
): boolean {
  if (!isPluginToolCallPermitted(name, source, policy)) return false;
  if (!policy && !rights) return true;
  return isToolPermitted(name, resolveToolCapabilities(name), [policy, rights]);
}

/** AgentTool/Runner projection variant: no handler is needed for policy evaluation. */
export function isPluginToolCallPermitted(
  name: string,
  source: ToolSource | undefined,
  policy?: ToolPolicy,
): boolean {
  if (source?.kind !== 'plugin') return true;
  const allow = policy?.allow ?? [];
  if (!(allow.includes('*') || allow.includes(name))) return false;
  if (policy?.deny?.includes('*') || policy?.deny?.includes(name)) return false;
  return true;
}

/** Adapter boundary: the host, not the plugin, assigns the contribution identity. */
export function pluginToolToRegisteredTool(record: PluginToolRecord): RegisteredTool {
  const source: ToolSource = { kind: 'plugin', origin: record.pluginId, trustLevel: 'third-party' };
  return {
    definition: record.definition,
    handler: record.handler,
    source,
    executionMode: record.executionMode ??
      (record.definition.capabilities?.includes('fs-write') ? 'sequential' : undefined),
  };
}

/** Mount only explicitly permitted contributions into an Agent's local ToolBus. */
export function mountPluginTools(
  records: readonly PluginToolRecord[],
  agentId: string,
  policy: ToolPolicy | undefined,
  registerForAgent: (agentId: string, tool: RegisteredTool) => void,
): RegisteredTool[] {
  const mounted: RegisteredTool[] = [];
  for (const record of records) {
    const tool = pluginToolToRegisteredTool(record);
    if (!isPluginToolPermitted(tool, policy)) continue;
    registerForAgent(agentId, tool);
    mounted.push(tool);
  }
  return mounted;
}
