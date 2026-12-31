/**
 * Run 准入执法（E2，arch/enterprise-platform.md §3 执法点 2）。
 *
 * **执法点在派发面**（gateway dispatcher/remoteExecute，控制面）——判定需要
 * registry、可信主体、agent 来源三者齐备，只有派发面同时拥有（评审 M1/M2/M3 修本：
 * 执法不放 Agent.run 层，那里主体来源是 senderId、无法区分 config/registry agent）。
 * checker throw = 准入拒绝（run 不启动：执行腿不派发、消息不落盘）。
 *
 * 执法码族（§3）：`model_not_found` / `offering_disabled` / `model_not_entitled`。
 * 错误文案只带租户可见的 displayName（不变量 6 精神：不回显 providerRef/modelId 供给坐标）。
 *
 * 判定范围与显式边界（如实声明，勿误读为全覆盖）：
 * - **disabled 账号闸（E4 三闸③）是账号级**：先于下述 registry 收窄执行——只要触发面带
 *   `userId` 且该账号 disabled，一律拒（config agent 也拦）；无账号主体（userId=null）不判。
 * - **权益/配额只判 registry 托管 agent**（§9：宿主 config agents 不入权益执法——平台自己的
 *   钥匙自己管）；`registryManaged=false` 对权益/配额直接放行。
 * - 主体解析在**触发面**（Trigger.userId 填充时）：认证 identity 优先 → 渠道
 *   binding.ownerUserId（拍板「谁的 bot 谁负责」，2026-12-31）→ 无账号主体（只判
 *   租户集）。**不取 senderId**——senderId 客户端可自报，评审 M2）。
 * - 渠道无主 binding（ownerUserId=null，存量 legacy）与显式寻址/无绑定路由 = 无账号
 *   主体，只判租户集（登记边界，arch/enterprise-platform.md §9）。
 * - 只判 agent definition 的**主 model 引用**；fallback 链与消息级 modelOverride 不入
 *   E2 判定（E3 前的登记边界）。
 * - 无租户主体（未接身份层的创建路径）= 不执法（库嵌入形态无 registry）。
 */

import type { RegistryService } from './service.js';
import type { EntitlementSubject, QuotaUsage, UserId } from './types.js';
import { quotaExceededMessage } from './quota.js';

/** checker 输入 = 派发面准入原料（registry 域不反向依赖 activation 类型） */
export interface RunAdmissionInput {
  /** registry 托管 agent 才执法（config agents 豁免，§9） */
  registryManaged: boolean;
  /** 可信租户主体（Trigger.tenantId / session 归属）；缺省 = 不执法 */
  tenantId?: string;
  /**
   * 可信用户主体（Trigger.userId：触发面解析好——认证 identity 优先、session owner
   * 兜底（fork 7）；**不取 senderId**，评审 M2）。缺省 = 无账号主体（只判租户集）。
   */
  userId?: string | null;
  /** agent definition 的主 model 引用（createModelRefResolver 单源解析所得） */
  ref?: { provider: string; model: string } | null;
}

/** run 准入判定：throw Error（执法码族开头）= 拒绝启动 */
export type RunAdmissionChecker = (input: RunAdmissionInput) => void;

/** createRunAdmissionChecker 可选依赖（E3 配额：usage.db 是 gateway 单写者，已用注入） */
export interface RunAdmissionDeps {
  /**
   * 主体本周期已用（逐单位聚合，来自 usage 台账）。缺省 = 不执法配额（E2 only）。
   * registry 不背用量存储——由派发面（gateway）注入 usage.db 聚合结果。
   */
  quotaUsed?: (subject: EntitlementSubject) => QuotaUsage;
  /** 周期锚定时刻（测试注入；缺省 Date.now()） */
  now?: () => number;
}

/**
 * 构造 run 准入 checker（E2 权益 + E3 配额，同点同链）。
 *
 * 执法顺序：权益（model_not_found/offering_disabled/model_not_entitled）→ 配额
 * （quota_exceeded）。配额是 per-subject 周期总额，与 model ref 无关——即便目录未配
 * 置（legacy）/无主 model ref，registry 托管 run 仍判配额（预算独立于目录）。
 *
 * @param registry - 权益/配额判定单源（`resolveSubjectEntitlement` + `quotaStateFor`）
 * @param deps - 可选配额已用注入（见 RunAdmissionDeps）
 * @returns checker；命中执法码族时 throw（fail-loud，run 不启动）
 */
export function createRunAdmissionChecker(
  registry: RegistryService,
  deps?: RunAdmissionDeps,
): RunAdmissionChecker {
  return (input) => {
    const userId = input.userId ?? null;
    // E4 三闸③（新 run 准入拒，arch/enterprise-platform.md §5）：disabled 账号不启动**任何**新 run
    // ——账号级闸，先于 agent 类型/租户收窄（config agent 一并拦：账号锁出不看 agent 归属）。
    // 本 checker 只在派发/启动期跑——存量 run 已过准入，不受影响（不腰斩）。无账号主体
    // （userId=null）不判（登记边界 §9）。
    if (userId) {
      const u = registry.getUser(userId as UserId);
      if (u?.status === 'disabled') {
        throw new Error('user_disabled: account is disabled');
      }
    }
    if (!input.registryManaged) return;
    if (!input.tenantId) return;
    const subject: EntitlementSubject = {
      tenantId: input.tenantId as EntitlementSubject['tenantId'],
      userId: (userId ?? null) as EntitlementSubject['userId'],
    };
    // E2 权益（仅当有主 model ref；legacy/no-ref 跳过权益但仍判配额）
    const ref = input.ref ?? undefined;
    if (ref) {
      const verdict = registry.resolveSubjectEntitlement(subject, ref);
      switch (verdict.status) {
        case 'not_found':
          // 脱敏：不回显供给坐标（不变量 6）；displayName 是租户可见面
          throw new Error(`model_not_found: requested model is not in the model catalog`);
        case 'disabled':
          throw new Error(
            `offering_disabled: ${verdict.offering.displayName} is disabled in the model catalog`,
          );
        case 'not_entitled':
          throw new Error(
            `model_not_entitled: ${verdict.offering.displayName} is not entitled for this ${verdict.reason === 'tenant_set' ? 'tenant' : 'account'}`,
          );
        case 'legacy':
        case 'resolved':
          break;
      }
    }
    // E3 配额（per-subject 周期总额，独立于目录/权益）：已用由派发面注入
    if (deps?.quotaUsed) {
      const used = deps.quotaUsed(subject);
      const quotaState = registry.quotaStateFor(subject, used, deps.now ? deps.now() : Date.now());
      if (quotaState.exhausted) {
        throw new Error(quotaExceededMessage(quotaState));
      }
    }
  };
}
