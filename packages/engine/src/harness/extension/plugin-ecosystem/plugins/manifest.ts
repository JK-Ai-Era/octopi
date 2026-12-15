/**
 * Installation-time plugin declaration. This module must remain safe to use
 * before importing plugin code.
 */

import Ajv, { type ErrorObject, type ValidateFunction } from 'ajv';
import { z } from 'zod';
import { assertManifestKeysUnique, assertUnique } from './contribution-kinds.js';
import { BUILTIN_CHANNEL_IDS } from '../channel-types.js';

export const PLUGIN_API_VERSION = '1' as const;

export interface JsonSchema {
  type?: 'object' | 'array' | 'string' | 'number' | 'integer' | 'boolean' | 'null';
  properties?: Record<string, JsonSchema>;
  required?: string[];
  additionalProperties?: boolean | JsonSchema;
  items?: JsonSchema;
  enum?: unknown[];
  default?: unknown;
  description?: string;
  minimum?: number;
  maximum?: number;
  minLength?: number;
  maxLength?: number;
  pattern?: string;
  oneOf?: JsonSchema[];
  anyOf?: JsonSchema[];
  allOf?: JsonSchema[];
}

const jsonSchemaSchema: z.ZodType<JsonSchema> = z.lazy(() =>
  z
    .object({
      type: z.enum(['object', 'array', 'string', 'number', 'integer', 'boolean', 'null']).optional(),
      properties: z.record(z.string(), jsonSchemaSchema).optional(),
      required: z.array(z.string().min(1)).optional(),
      additionalProperties: z.union([z.boolean(), jsonSchemaSchema]).optional(),
      items: jsonSchemaSchema.optional(),
      enum: z.array(z.unknown()).min(1).optional(),
      default: z.unknown().optional(),
      description: z.string().optional(),
      minimum: z.number().optional(),
      maximum: z.number().optional(),
      minLength: z.number().int().nonnegative().optional(),
      maxLength: z.number().int().nonnegative().optional(),
      pattern: z.string().optional(),
      oneOf: z.array(jsonSchemaSchema).min(1).optional(),
      anyOf: z.array(jsonSchemaSchema).min(1).optional(),
      allOf: z.array(jsonSchemaSchema).min(1).optional(),
    })
    .strict(),
);

export const PLUGIN_HOOK_NAMES = [
  'before_model_resolve',
  'agent_turn_prepare',
  'before_prompt_build',
  'before_agent_run',
  'before_agent_reply',
  'before_agent_finalize',
  'agent_end',
  'before_tool_call',
  'after_tool_call',
  'message_received',
  'message_sending',
  'message_sent',
  'session_start',
  'session_end',
  'before_compaction',
  'after_compaction',
  'gateway_start',
  'gateway_stop',
  'before_install',
  'before_iteration',
  'after_iteration',
  'loop_end',
] as const;

export type PluginHookName = (typeof PLUGIN_HOOK_NAMES)[number];
export const PLUGIN_SESSION_OP_NAMES = ['abort_run', 'new_session', 'set_model', 'compact', 'set_preferred_agent'] as const;
export type PluginSessionOpName = (typeof PLUGIN_SESSION_OP_NAMES)[number];

export const CONTRIBUTION_NAME_RE = /^[a-zA-Z][a-zA-Z0-9_.-]*$/;

/**
 * 渠道实例名合法性（channels[].name）：与贡献 id 同形状，且不得占用内置消息 label
 * （http/ws 是内置适配器的注册键/消息 label，见 channel-types.ts BUILTIN_CHANNEL_IDS）。
 *
 * @param name - 待校验的渠道实例名
 * @returns 非法原因；合法返回 null
 */
export function channelInstanceNameError(name: string): string | null {
  if (!CONTRIBUTION_NAME_RE.test(name)) {
    return `must match ${CONTRIBUTION_NAME_RE} (same shape as the contribution id)`;
  }
  if ((BUILTIN_CHANNEL_IDS as readonly string[]).includes(name)) {
    return `"${name}" is reserved by built-in adapters`;
  }
  return null;
}
const contributionName = z.string().regex(CONTRIBUTION_NAME_RE, 'must be a stable capability name');
const pluginId = z.string().regex(/^[a-z0-9][a-z0-9._-]*$/, 'must be a lowercase stable plugin id');

const manifestSchema = z
  .object({
    id: pluginId,
    apiVersion: z.literal(PLUGIN_API_VERSION),
    version: z.string().min(1),
    name: z.string().min(1),
    description: z.string().optional(),
    entry: z.string().min(1),
    enabledByDefault: z.boolean().optional(),
    engine: z.object({ octopi: z.string().min(1) }).strict(),
    configSchema: jsonSchemaSchema,
    /**
     * Option keys whose values are secrets (e.g. tokens). The Host redacts
     * them in config echo surfaces (Web console) — values are never shown.
     */
    secretOptions: z.array(contributionName).optional(),
    /**
     * Declare that this plugin's dependencies require npm lifecycle scripts
     * (preinstall/postinstall). This is a requirement declaration, NOT a
     * permission: scripts run only when the OPERATOR consents (CLI
     * --allow-scripts); without consent deployment is refused so a skipped
     * postinstall cannot silently produce a broken plugin.
     */
    installScripts: z.boolean().optional(),
    contributes: z
      .object({
        tools: z.array(contributionName).optional(),
        commands: z
          .array(
            z
              .object({
                name: contributionName,
                sessionOps: z.array(z.enum(PLUGIN_SESSION_OP_NAMES)).optional(),
              })
              .strict(),
          )
          .optional(),
        hooks: z.array(z.enum(PLUGIN_HOOK_NAMES)).optional(),
        services: z.array(contributionName).optional(),
        providers: z.array(contributionName).optional(),
        channels: z.array(contributionName).optional(),
      })
      .strict()
      .optional(),
    requiresPlugins: z.array(pluginId).optional(),
    legacyPluginIds: z.array(pluginId).optional(),
  })
  .strict();

export interface PluginCommandContribution {
  name: string;
  sessionOps?: PluginSessionOpName[];
}

export interface PluginContributions {
  tools?: string[];
  commands?: PluginCommandContribution[];
  hooks?: PluginHookName[];
  /** Stable service ids; required/timeout are trusted Host execution policy. */
  services?: string[];
  /** Stable provider factory ids; referenced by models.providers entries via their `plugin` field. */
  providers?: string[];
  /** Stable channel factory ids; referenced by channels entries via their `plugin` field. */
  channels?: string[];
}

export interface PluginManifest {
  id: string;
  apiVersion: typeof PLUGIN_API_VERSION;
  version: string;
  name: string;
  description?: string;
  entry: string;
  enabledByDefault?: boolean;
  engine: { octopi: string };
  configSchema: JsonSchema;
  /** Option keys whose values are secrets; redacted in config echo surfaces. */
  secretOptions?: string[];
  /** Dependencies require npm lifecycle scripts (requirement, not permission — the operator consents via CLI --allow-scripts). */
  installScripts?: boolean;
  contributes?: PluginContributions;
  requiresPlugins?: string[];
  legacyPluginIds?: string[];
}

/**
 * Validate a declaration without importing the plugin entry.
 *
 * @param raw - Parsed manifest JSON
 * @returns Strictly validated v1 manifest
 */
export function validateManifest(raw: unknown): PluginManifest {
  const result = manifestSchema.safeParse(raw);
  if (!result.success) {
    throw new Error(`Invalid plugin manifest: ${z.prettifyError(result.error)}`);
  }
  const manifest = result.data as PluginManifest;
  assertUnique(manifest.requiresPlugins ?? [], 'requiresPlugins');
  assertUnique(manifest.legacyPluginIds ?? [], 'legacyPluginIds');
  if (manifest.legacyPluginIds?.includes(manifest.id)) {
    throw new Error(`Plugin "${manifest.id}" cannot list itself in legacyPluginIds`);
  }
  assertManifestKeysUnique(manifest);
  createConfigValidator(manifest.configSchema);
  return manifest;
}

/**
 * Parse and validate an octopi.plugin.json document.
 *
 * @param json - Manifest JSON text
 * @returns Strictly validated v1 manifest
 */
export function parseManifest(json: string): PluginManifest {
  let raw: unknown;
  try {
    raw = JSON.parse(json);
  } catch {
    throw new Error('Plugin manifest is not valid JSON');
  }
  return validateManifest(raw);
}

function createConfigValidator(schema: JsonSchema): ValidateFunction {
  const ajv = new Ajv({ allErrors: true, strict: true, allowUnionTypes: false, useDefaults: true });
  return ajv.compile(schema);
}

/**
 * Validate plugin business config before importing the plugin module.
 *
 * 两层配置语义（arch/plugins-distribution.md §3）：manifest `configSchema` 描述
 * 同一形状的两层——**实例级** `channels[].options` 是完整值（required 生效，
 * 写路径 fail-loud）；**插件级** `plugins.entries.<id>.config` 是插件自用的
 * 全局配置（可部分提供，如 email 只写全局 `sendConfirm`）——注意引擎**不做**
 * 两层隐式合并，是否与实例 options 合并由插件自决（review M1：勿把插件自决
 * 的优先级约定说成引擎契约），partial 只免顶层 required，provided 键仍全量
 * 校验（类型/枚举/嵌套 required 不放水）。
 *
 * @param manifest - Validated manifest
 * @param config - Plugin-local business config
 * @param options - `partial: true` = 默认值层校验（免顶层 required）；缺省 = 完整值校验
 * @returns A cloned config, including schema defaults applied by Ajv
 */
export function validatePluginConfig(
  manifest: PluginManifest,
  config: Record<string, unknown> | undefined,
  options?: { partial?: boolean },
): Record<string, unknown> {
  const schema =
    options?.partial === true ? stripTopLevelRequired(manifest.configSchema) : manifest.configSchema;
  const validate = createConfigValidator(schema);
  const value = config === undefined ? {} : structuredClone(config);
  if (!validate(value)) {
    const details = (validate.errors ?? []).map(formatConfigError).join('; ');
    throw new Error(`Plugin "${manifest.id}" config validation failed: ${details}`);
  }
  if (typeof value !== 'object' || value === null || Array.isArray(value)) {
    throw new Error(`Plugin "${manifest.id}" config must be an object`);
  }
  return value as Record<string, unknown>;
}

/** 默认值层视图：去掉顶层 required（嵌套对象的 required 保留——provided 值仍须完整合法） */
function stripTopLevelRequired(schema: JsonSchema): JsonSchema {
  const clone = structuredClone(schema) as Record<string, unknown>;
  delete clone.required;
  return clone as JsonSchema;
}

/**
 * configSchema 的描述面由贡献面决定（arch/plugins-distribution.md §3）：
 * **channel 贡献** → schema 描述实例级 `channels[].options`，插件级
 * `plugins.entries.<id>.config` 只是同形状的可选提供层（可部分提供）→
 * 插件级校验走 partial；**provider/tool 贡献** → schema 描述插件业务配置本身
 * （`plugins.entries.<id>.config` 即完整值）→ full。
 *
 * 混合贡献（channels + providers 同 manifest）的 schema 归属未定义——保守取
 * full（宁可多拦不放水，review M6）；channels + tools（email/weixin 现状）不受
 * 影响，tools 不消费 config。
 *
 * @param manifest - Validated manifest
 * @returns true = 插件级校验应 partial（channel 贡献且无 provider 贡献）
 */
export function configSchemaDescribesChannelOptions(manifest: PluginManifest): boolean {
  return (
    (manifest.contributes?.channels?.length ?? 0) > 0 &&
    (manifest.contributes?.providers?.length ?? 0) === 0
  );
}

function formatConfigError(error: ErrorObject): string {
  const path = error.instancePath || '/';
  return `${path} ${error.message ?? 'is invalid'}`;
}
