/**
 * Ownership — 归属双字段（tenantId / ownerUserId）的唯一归一实现
 * （multi-tenancy §3；channels / jobs / notifications 实体共用——安全判定收敛
 * 单一实现，勿在各域手抄）。读侧容缺=默认归属；隔离语义后置 registry 启用。
 *
 * @module
 */

/** 归属缺省值（读侧容缺） */
export const DEFAULT_TENANT_ID = 'default';
export const DEFAULT_OWNER_USER_ID = 'default';

/** 归属键形态：防路径形态注入（这些值将来进 registry 键/文件路径） */
const OWNER_KEY_PATTERN = /^[A-Za-z0-9._-]{1,64}$/;

/**
 * 归属键校验（清单式调用方消费 problem；通过时返回 null）。
 *
 * @param value - 原始值（缺省=默认归属，合法）
 * @param field - 字段名（报错用）
 * @returns 问题文本（合法= null）
 */
export function ownerKeyProblem(value: unknown, field: string): string | null {
  if (value === undefined || value === null || value === '') return null;
  if (typeof value !== 'string') return `${field} must be a string`;
  // 纯点段拒：'.'/'..' 会成路径形态（点虽在安全字符集内，但独占一段是穿越/别名形态）
  if (/^\.+$/.test(value)) return `${field} must not be dot-only`;
  if (!OWNER_KEY_PATTERN.test(value)) return `${field} must match [A-Za-z0-9._-]{1,64}`;
  return null;
}

/**
 * 归属键归一（throw 式调用方直接用；清单式调用方先 ownerKeyProblem）。
 *
 * @param value - 原始值
 * @param field - 字段名（报错用）
 * @returns 归一后的归属键（缺省=默认）
 * @throws Error 校验问题文本（调用方按域错误类型包装）
 */
export function normalizeOwnerKey(value: unknown, field: string): string {
  const problem = ownerKeyProblem(value, field);
  if (problem !== null) throw new Error(problem);
  if (value === undefined || value === null || value === '') {
    return field === 'tenantId' ? DEFAULT_TENANT_ID : DEFAULT_OWNER_USER_ID;
  }
  return String(value);
}
