/**
 * 跨段可复用 schema 片段（未来归 @octopi-agent/engine）
 *
 * @module
 */
import { z } from 'zod';
import { isConfigPathShape } from '../paths.js';

// 路径语义的唯一实现在 zod-free 的 paths.ts（harness 运行时同样引用）；此处转出
// 保持 schema 消费方的导入面不变。
export { expandHomePath, isConfigPathShape } from '../paths.js';

/** 配置路径字段（workspace / transactionRoots 等）：绝对路径或 ~ 形态 */
export const ConfigPathSchema = z
  .string()
  .min(1)
  .refine(isConfigPathShape, {
    message: 'must be an absolute path or ~-prefixed (~/…, ~\\…, or bare ~)',
  })
  .describe('Absolute path or ~-prefixed (~/…, ~\\…, bare ~); ~user is not supported');

/** 监听 host：local（默认仅本机）| lan（局域网）| 具体 IP/主机名 */
export const NetworkHostSchema = z.union([
  z.enum(['local', 'lan']),
  z.string().min(1),
]);

/** Session 权利字段（ACL E6；agent.maxSessionRights / 角色 defaults） */
export const ToolRightsSchema = z.object({
  /** 工具名白名单：省略 = 不按名称限制（仍受 deny 约束）；`[]` = 全部禁止 */
  allow: z.array(z.string().min(1)).optional(),
  /** 工具名黑名单（优先于 allow） */
  deny: z.array(z.string().min(1)).optional(),
  /** 能力标签黑名单（exec / egress / send / dynamic-code / …，D5-a） */
  denyCapabilities: z.array(z.string().min(1)).optional(),
});

export const SessionRightsSchema = z.object({
  canRun: z.boolean().optional(),
  readScope: z.enum(['full', 'from_grant', 'summary_tail', 'none']).optional(),
  writeMemory: z.boolean().optional(),
  canManageTasks: z.boolean().optional(),
  canHandoff: z.boolean().optional(),
  /** SEC-2 per-tool surface；缺省不额外限制 */
  toolRights: ToolRightsSchema.optional(),
});

export const InlinePersonaSchema = z.object({
  name: z.string().optional(),
  description: z.string().optional(),
  systemPrompt: z.string({ error: 'Inline persona must have a systemPrompt' }).min(1, 'systemPrompt cannot be empty'),
});

export const ToolPolicySchema = z.object({
  /**
   * 工具名白名单（fail-closed）：`[]` 或缺省 = 不允许任何工具；`['*']` = 全部；
   * 其余 = 仅列出的工具。deny 始终优先——只想排除少数工具时写
   * `allow: ['*']` + `deny: [...]`。
   */
  allow: z
    .array(z.string().min(1))
    .optional()
    .describe(
      'Tool name allowlist (fail-closed): empty or omitted = no tools; "*" = all; deny always wins',
    ),
  /** 工具名黑名单（优先于 allow） */
  deny: z.array(z.string().min(1)).optional(),
  /** 能力标签黑名单（agents[].tools.denyCapabilities；与 session toolRights.denyCapabilities 同漏斗） */
  denyCapabilities: z.array(z.string().min(1)).optional(),
});

export const InlineModelConfigSchema = z.object({
  provider: z.string().min(1),
  model: z.string().min(1),
  maxTokens: z.number().positive().optional(),
  contextWindow: z.number().positive().optional(),
  thinking: z.enum(['off', 'low', 'medium', 'high']).optional(),
});

export const ModelConfigSchema = z.object({
  provider: z.string({ error: 'Agent must specify a model provider' }).min(1),
  model: z.string({ error: 'Agent must specify a model' }).min(1),
  maxTokens: z.number().positive().optional(),
  contextWindow: z.number().positive('contextWindow must be a positive number').optional(),
  fallbackModels: z.array(z.union([z.string().min(1), InlineModelConfigSchema])).optional(),
  /**
   * 思考档位（Host policy）：run 的 loop 初始值 + 插件动态切换 ceiling。
   * 缺省 = 不管理（Provider 服务端默认）；off = 显式关闭。见 arch/thinking-level.md。
   */
  thinking: z.enum(['off', 'low', 'medium', 'high']).optional(),
});
