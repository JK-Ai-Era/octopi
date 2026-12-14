/**
 * Channels Store — 渠道账号声明的类型与校验（arch/channels-store.md）
 *
 * 文件 = 声明真源（~/.octopi/channels/<name>.json）。归属双字段对齐 multi-tenancy §3：
 * tenantId（所有权锚）+ ownerUserId（管理归属），读侧容缺=默认归属。
 */

import { createHash } from 'node:crypto';

import { normalizeOwnerKey as normalizeOwnerKeyShared } from '../ownership.js';

// 归属缺省值 re-export（既有引用兼容；归一实现=activation/ownership.ts 单源）
export { DEFAULT_TENANT_ID, DEFAULT_OWNER_USER_ID } from '../ownership.js';

/** 渠道账号声明（一渠道一文件的正文） */
export interface ChannelDefinition {
  /** 渠道实例名（与文件名一致；安全字符集） */
  name: string;
  /** 内置渠道类型（`http`）；与 plugin 恰好其一 */
  type?: string;
  /** 插件贡献 id（如 email / feishu / weixin）；与 type 恰好其一 */
  plugin?: string;
  /** 密钥引用形态（${cred:…} / ${ENV} 等）；明文永不落文件。缺省=装配时无密钥 */
  apiKeyRef: string;
  /** 内置渠道网络面（type 路由；对称 octopi.json ChannelConfig 顶层键） */
  port?: number;
  host?: string;
  path?: string;
  corsOrigins?: string[];
  /** 插件选项（address/smtp/imap/contacts/sendConfirm/sendGuardrails…） */
  options: Record<string, unknown>;
  /** 所有权锚（multi-tenancy §3）；缺省 default */
  tenantId: string;
  /** 管理归属；缺省 default */
  ownerUserId: string;
  createdAt: number;
  updatedAt: number;
}

/**
 * 内置渠道实例判据（单源）：type 形 = 内置控制台接入面（http 等），是接入面不是
 * 外发渠道——不可删除、不可挂通知端点（可编辑）。消费方：管理面删除护栏、
 * 通知端点创建护栏、WebUI builtin 标记，勿各抄一份。
 *
 * @param channel - 渠道声明（只需 type / plugin 两键）
 * @returns true = 内置实例
 */
export function isBuiltinChannel(channel: Pick<ChannelDefinition, 'type' | 'plugin'>): boolean {
  return typeof channel.type === 'string' && channel.type.trim() !== '';
}

/** 校验选项 */
export interface ValidateChannelOptions {
  /** 文件名推导的实例名（声明 name 须一致） */
  name: string;
  now: number;
}

/** 明非法（fail-loud；文件不落盘） */
export class ChannelValidationError extends Error {
  /**
   * @param message - 校验失败原因
   */
  constructor(message: string) {
    super(message);
    this.name = 'ChannelValidationError';
  }
}

/** 乐观锁冲突（hash 不符） */
export class ChannelConflictError extends Error {
  /**
   * @param name - 渠道实例名
   * @param expectedHash - 调用方持有的 hash
   * @param actualHash - 文件当前 hash
   */
  constructor(
    public readonly name: string,
    public readonly expectedHash: string,
    public readonly actualHash: string,
  ) {
    super(`Channel "${name}" conflict: expected hash ${expectedHash}, current ${actualHash}`);
    this.name = 'ChannelConflictError';
  }
}

/**
 * 文件内容 hash（乐观锁口径与 jobs 一致）。
 *
 * @param text - 文件原文
 * @returns sha256 hex
 */
export function contentHash(text: string): string {
  return createHash('sha256').update(text).digest('hex');
}

/**
 * 归属键校验（可选；缺省 default。租户输入白名单精神：安全字符集，防路径/注入形态）。
 *
 * @param value - 原始值
 * @param field - 字段名（报错用）
 * @returns 归一化归属键
 */
function normalizeOwnerKey(value: unknown, field: string): string {
  try {
    return normalizeOwnerKeyShared(value, field);
  } catch (err) {
    // 域错误包装：判定本体单源（activation/ownership.ts），此处只转错误类型
    throw new ChannelValidationError(err instanceof Error ? err.message : String(err));
  }
}

/**
 * contacts 白名单校验（字符串数组；地址/@域名/裸域名，具体匹配语义在插件授权面）。
 *
 * @param value - 原始 contacts
 * @returns 归一化 contacts（无 allow 时为 undefined）
 */
function validateContacts(value: unknown): Record<string, unknown> | undefined {
  if (value === undefined) return undefined;
  if (typeof value !== 'object' || value === null || Array.isArray(value)) {
    throw new ChannelValidationError('options.contacts must be an object');
  }
  const contacts = value as Record<string, unknown>;
  if (contacts.allow !== undefined) {
    if (!Array.isArray(contacts.allow) || contacts.allow.some((item) => typeof item !== 'string')) {
      throw new ChannelValidationError('options.contacts.allow must be an array of strings');
    }
  }
  return contacts;
}

/**
 * 校验并归一化渠道声明（先校验后落盘的前置；未知键保留在 raw 不丢）。
 *
 * @param raw - 文件原始对象
 * @param opts - 校验选项
 * @returns 归一化声明
 * @throws {ChannelValidationError} 声明非法
 */
export function validateChannelDefinition(
  raw: Record<string, unknown>,
  opts: ValidateChannelOptions,
): ChannelDefinition {
  const name = opts.name;
  if (typeof raw.name !== 'string' || raw.name !== name) {
    throw new ChannelValidationError(`name must equal the file name "${name}"`);
  }
  // type | plugin 恰好其一（对称 ChannelConfigSchema 同款闸）
  const rawType = raw.type;
  const rawPlugin = raw.plugin;
  if ((rawType === undefined) === (rawPlugin === undefined)) {
    throw new ChannelValidationError('exactly one of type | plugin must be set');
  }
  if (rawType !== undefined && (typeof rawType !== 'string' || rawType.trim() === '')) {
    throw new ChannelValidationError('type must be a non-empty string');
  }
  if (rawPlugin !== undefined && (typeof rawPlugin !== 'string' || rawPlugin.trim() === '')) {
    throw new ChannelValidationError('plugin must be a non-empty string');
  }
  // 内置渠道网络面（type 路由）：形态校验（对称 ChannelConfigSchema 顶层键）
  if (raw.port !== undefined && (typeof raw.port !== 'number' || !Number.isInteger(raw.port) || raw.port <= 0)) {
    throw new ChannelValidationError('port must be a positive integer');
  }
  if (raw.host !== undefined && (typeof raw.host !== 'string' || raw.host === '')) {
    throw new ChannelValidationError('host must be a non-empty string');
  }
  if (raw.path !== undefined && (typeof raw.path !== 'string' || raw.path === '')) {
    throw new ChannelValidationError('path must be a non-empty string');
  }
  if (raw.corsOrigins !== undefined && (!Array.isArray(raw.corsOrigins) || raw.corsOrigins.some((o) => typeof o !== 'string'))) {
    throw new ChannelValidationError('corsOrigins must be an array of strings');
  }
  if (raw.options !== undefined && (typeof raw.options !== 'object' || raw.options === null || Array.isArray(raw.options))) {
    throw new ChannelValidationError('options must be an object');
  }  const options = { ...((raw.options as Record<string, unknown>) ?? {}) };
  if (options.contacts !== undefined) {
    options.contacts = validateContacts(options.contacts);
    if (options.contacts === undefined) delete options.contacts;
  }
  if (raw.apiKeyRef !== undefined && typeof raw.apiKeyRef !== 'string') {
    throw new ChannelValidationError('apiKeyRef must be a string (credential reference form)');
  }
  // 密钥红线（review H1 收紧）：只许两种精确形态——${cred:NAME}（凭证库引用）与
  // ${VAR}（纯环境变量名）。${VAR:-default} 的默认值可承载明文落文件；${ENV:…} 等
  // 非法形态会被展开层当字面量密码使用——两类一律拒绝。
  const apiKeyRef = raw.apiKeyRef as string | undefined;
  if (apiKeyRef !== undefined && apiKeyRef !== '' && !isSecretReference(apiKeyRef)) {
    throw new ChannelValidationError(
      'apiKeyRef must be exactly ${cred:NAME} or ${VAR}; plaintext or default-valued secrets never land in channel files',
    );
  }
  // 密钥形态键递归拒（review M3）：工具进程与主进程/管理面同一判定（单源在此）
  assertNoSecretShapedOptionKeys(options);
  const now = opts.now;
  return {
    name,
    ...(raw.type !== undefined ? { type: (raw.type as string).trim() } : {}),
    plugin: rawPlugin !== undefined ? (rawPlugin as string).trim() : undefined,
    apiKeyRef: apiKeyRef ?? '',
    ...(typeof raw.port === 'number' ? { port: raw.port } : {}),
    ...(typeof raw.host === 'string' ? { host: raw.host } : {}),
    ...(typeof raw.path === 'string' ? { path: raw.path } : {}),
    ...(Array.isArray(raw.corsOrigins) ? { corsOrigins: [...(raw.corsOrigins as string[])] } : {}),
    options,
    tenantId: normalizeOwnerKey(raw.tenantId, 'tenantId'),
    ownerUserId: normalizeOwnerKey(raw.ownerUserId, 'ownerUserId'),
    createdAt: typeof raw.createdAt === 'number' ? raw.createdAt : now,
    updatedAt: typeof raw.updatedAt === 'number' ? raw.updatedAt : now,
  };
}

/**
 * 密钥引用白名单形态（review H1）：仅 `${cred:NAME}`（凭证库）与 `${VAR}`（纯 env 名）。
 *
 * @param ref - apiKeyRef 原文
 * @returns 是否合法引用形态
 */
export function isSecretReference(ref: string): boolean {
  return /^\$\{cred:[\w.-]+\}$/.test(ref) || /^\$\{[A-Za-z_][\w]*\}$/.test(ref);
}

/** 密钥形态键黑名单（递归拒；auth 不可配置——唯一凭据=apiKeyRef）。 */
const SECRET_SHAPED_KEYS = new Set([
  'password',
  'pass',
  'secret',
  'token',
  'apiKey',
  'api_key',
  'accessKey',
  'access_key',
  'auth',
]);

/**
 * options 内禁密钥形态键（递归）——单源判定（review M3）：gateway 管理面、插件
 * 工具进程、渠道文件校验同用本实现，勿各抄一份。
 *
 * @param value - 待检对象（options 树）
 * @param path - 当前路径（报错用）
 * @throws 命中密钥形态键
 */
export function assertNoSecretShapedOptionKeys(value: unknown, path = 'options'): void {
  if (typeof value !== 'object' || value === null) return;
  for (const [key, child] of Object.entries(value as Record<string, unknown>)) {
    // 取严合并（review M3 单源化）：精确键黑名单 ∪ 子串正则（与 gateway 管理面原语义同宽或更严）
    if (SECRET_SHAPED_KEYS.has(key) || /pass|password|auth|token|secret|apikey|credential/i.test(key)) {
      throw new ChannelValidationError(
        `${path}.${key}: secret-shaped option keys are refused — the only credential is apiKeyRef`,
      );
    }
    assertNoSecretShapedOptionKeys(child, `${path}.${key}`);
  }
}
