/**
 * 会话租户归属取值 —— core `SessionMeta.tenantId` 文档规定的「存储层单一取值点」
 * 表达式的唯一实现：`SessionData.tenantId ?? meta.tenantId`（legacy 投影）。
 *
 * 权威字段是顶层 `SessionData.tenantId`（创建时写入，不可变）；`meta.tenantId` 是
 * legacy 投影。两者可能不同步（meta 索引丢条目 / 非 JSONL 后端 / 旧归档时 meta 面
 * 缺字段）——**不要在别处再拼规则**（core/types/session.ts 同文约束；反例见
 * gateway `resolveActorTenant` 注释：只读 meta 会在回落面把非 default 租户会话
 * 错当 default）。
 *
 * @param session - 会话（或任何带 tenantId/meta.tenantId 的投影形状）
 * @returns 归属租户；两处都缺 = undefined（调用方决定缺省语义，如 DEFAULT_TENANT_ID）
 */
export function sessionTenantOf(session: {
  tenantId?: string;
  meta?: { tenantId?: string };
}): string | undefined {
  return session.tenantId ?? session.meta?.tenantId;
}
