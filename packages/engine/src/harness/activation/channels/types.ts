/**
 * Channels Store — 渠道账号声明的类型与校验（arch/channels-store.md）
 *
 * 文件 = 声明真源（~/.octopi/channels/<name>.json）。归属双字段对齐 multi-tenancy §3：
 * tenantId（所有权锚）+ ownerUserId（管理归属），读侧容缺=默认归属。
 */

import { createHash } from 'node:crypto';

/** 归属缺省值（读侧容缺；隔离语义后置 registry 启用） */
export const DEFAULT_TENANT_ID = 'default';
export const DEFAULT_OWNER_USER_ID = 'default';

/** 渠道账号声明（一渠道一文件的正文） */
export interface ChannelDefinition {
  /** 渠道实例名（与文件名一致；安全字符集） */
  name: string;
  /** 插件贡献 id（如 email / feishu / weixin） */
  plugin: string;
  /** 密钥引用形态（${cred:…} / ${ENV} 等）；明文永不落文件。缺省=装配时无密钥 */
  apiKeyRef: string;
  /** 插件选项（address/smtp/imap/contacts/sendConfirm/sendGuardrails…） */
  options: Record<string, unknown>;
  /** 所有权锚（multi-tenancy §3）；缺省 default */
  tenantId: string;
  /** 管理归属；缺省 default */
  ownerUserId: string;
  createdAt: number;
  updatedAt: number;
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
  if (value === undefined || value === null || value === '') {
    return field === 'tenantId' ? DEFAULT_TENANT_ID : DEFAULT_OWNER_USER_ID;
  }
  if (typeof value !== 'string') {
    throw new ChannelValidationError(`${field} must be a string`);
  }
  if (!/^[A-Za-z0-9._-]{1,64}$/.test(value)) {
    throw new ChannelValidationError(`${field} must match [A-Za-z0-9._-]{1,64}`);
  }
  return value;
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
  if (typeof raw.plugin !== 'string' || raw.plugin.trim() === '') {
    throw new ChannelValidationError('plugin is required');
  }
  if (raw.options !== undefined && (typeof raw.options !== 'object' || raw.options === null || Array.isArray(raw.options))) {
    throw new ChannelValidationError('options must be an object');
  }
  const options = { ...((raw.options as Record<string, unknown>) ?? {}) };
  if (options.contacts !== undefined) {
    options.contacts = validateContacts(options.contacts);
    if (options.contacts === undefined) delete options.contacts;
  }
  if (raw.apiKeyRef !== undefined && typeof raw.apiKeyRef !== 'string') {
    throw new ChannelValidationError('apiKeyRef must be a string (credential reference form)');
  }
  // 密钥红线：文件里只许引用形态，明文拒绝（${...} 形态或空）
  const apiKeyRef = raw.apiKeyRef as string | undefined;
  if (apiKeyRef !== undefined && apiKeyRef !== '' && !apiKeyRef.startsWith('${')) {
    throw new ChannelValidationError(
      'apiKeyRef must be a reference form (${cred:…}/${ENV}); plaintext secrets never land in channel files',
    );
  }
  const now = opts.now;
  return {
    name,
    plugin: raw.plugin.trim(),
    apiKeyRef: apiKeyRef ?? '',
    options,
    tenantId: normalizeOwnerKey(raw.tenantId, 'tenantId'),
    ownerUserId: normalizeOwnerKey(raw.ownerUserId, 'ownerUserId'),
    createdAt: typeof raw.createdAt === 'number' ? raw.createdAt : now,
    updatedAt: typeof raw.updatedAt === 'number' ? raw.updatedAt : now,
  };
}
