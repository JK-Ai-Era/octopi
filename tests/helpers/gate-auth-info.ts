/**
 * 测试装配：请求鉴权注解推导（§9.5 单源后的 router 直调装配）。
 *
 * `protocols/http.ts` 的 `resolveAuthInfo` 是凭证判定的唯一权威实现（生产链：闸门
 * 解析一次写注解 → router 纯读注解）。router 单元测试直调 `WebApiRouter.handle` 时
 * 没有闸门，用本工厂按同一判定规则从请求凭证生成注解——**镜像而非重实现**：
 * 真链路漂移由 tests/gateway/trust-model-gate.test.ts（真闸）与
 * tests/gateway/registry-identity-single-source.test.ts（真闸→真 router）锚定。
 *
 * 装配纪律（安全判据换轴教训）：测试必须构造**真实装配形态**——
 * keyless 部署 = `noToken: { kind: 'open' }`，不是「没给 authInfoOf」；
 * 未标注在 router 新契约下 fail-closed（'invalid'），不代表任何部署形态。
 */
import type { IncomingMessage } from 'node:http';
import type { HttpAuthInfo } from '@octopi-agent/gateway/protocols/http.js';
export type {
  User,
  UserId,
  TenantId,
} from '@octopi-agent/engine/harness/governance/registry/types.js';
import type {
  User,
  UserId,
  TenantId,
} from '@octopi-agent/engine/harness/governance/registry/types.js';

/**
 * 构造全字段 registry User fixture（Branded id / tenantId 由本工厂统一收口）。
 * 覆盖参数用普通 string/字面量，Branded 收口只发生在本工厂内。
 */
export function mkUser(
  userId: string,
  overrides: {
    tenantId?: string;
    name?: string;
    isPlatformAdmin?: boolean;
    role?: User['role'];
    status?: User['status'];
  } = {},
): User {
  return {
    userId: userId as UserId,
    tenantId: (overrides.tenantId ?? 't-default') as TenantId,
    name: overrides.name ?? userId,
    isPlatformAdmin: overrides.isPlatformAdmin ?? false,
    role: overrides.role ?? 'member',
    status: overrides.status ?? 'active',
    createdAt: 1,
  };
}

/**
 * 按请求凭证生成鉴权注解（测试装配镜像；判定规则对「测试所表达的调用方形态」与
 * `resolveAuthInfo` 逐格一致，但**覆盖形态有限**，评审 MINOR-2 界定）：
 *
 * 已镜像：token 头在场 → 解析成功 = registry 身份（open 形态下为 `open.registry`）；
 * 解析失败 = 坏凭证（open 形态下 `registry: null`，身份面 fail-loud）；无 token 头
 * = `noToken`（缺省 `{ kind: 'apiKey' }` = 宿主控制台调用；keyless 部署传
 * `{ kind: 'open' }`）。
 *
 * **不覆盖**（与真闸有意不同，勿在单元测试指望）：①不解析 Authorization——
 * key+token 双凭证（真闸 `{kind:'apiKey', registry}`=能力+收窄并存）与 'none'
 * 无凭证格不出于本镜像；②`noToken` 缺省是「测试调用方语义」非部署语义。两格
 * 由真链锚 `tests/gateway/registry-identity-single-source.test.ts` 覆盖。
 *
 * 装配纪律（安全判据换轴教训）：测试必须构造**真实装配形态**——
 * keyless 部署 = `noToken: { kind: 'open' }`，不是「没给 authInfoOf」；
 * 未标注在 router 新契约下 fail-closed（'invalid'），不代表任何部署形态。
 */
export function authInfoForTest(
  req: IncomingMessage,
  opts: {
    resolveToken: (token: string) => User | null;
    noToken?: Extract<HttpAuthInfo, { kind: 'apiKey' | 'open' }>;
  },
): HttpAuthInfo {
  const raw = req.headers['x-registry-token'];
  const token = typeof raw === 'string' ? raw.trim() : '';
  const noToken = opts.noToken ?? { kind: 'apiKey' as const };
  if (!token) return noToken;
  const identity = opts.resolveToken(token);
  if (noToken.kind === 'open') return { kind: 'open', registry: identity };
  return identity ? { kind: 'registry', identity } : { kind: 'badRegistry' };
}
