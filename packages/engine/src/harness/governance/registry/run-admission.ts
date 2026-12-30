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
 * - **只判 registry 托管 agent**（§9：宿主 config agents 不入权益执法——平台自己的
 *   钥匙自己管）；`registryManaged=false` 直接放行。
 * - 主体解析在**触发面**（Trigger.userId 填充时）：认证 identity 优先 → session owner
 *   （fork 7「配额归 session owner」）→ 无账号主体（只判租户集）。**不取 senderId**
 *   ——senderId 客户端可自报，评审 M2）。
 * - **渠道场景是账号集盲区**：渠道 senderId 不是 registry userId，渠道会话的 owner
 *   定义待拍板（fork 7「适配器可信 sender 落地后再细分」）——渠道 run 现阶段只判
 *   租户集，账号集 deny 对其不生效（这是 fork 7 拍板的 MVP 形态，不是放行捷径）。
 * - 只判 agent definition 的**主 model 引用**；fallback 链与消息级 modelOverride 不入
 *   E2 判定（E3 前的登记边界）。
 * - 无租户主体（未接身份层的创建路径）= 不执法（库嵌入形态无 registry）。
 */

import type { RegistryService } from './service.js';
import type { EntitlementSubject } from './types.js';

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

/**
 * 构造 run 准入 checker（E2）。
 *
 * @param registry - 权益判定单源（`resolveSubjectEntitlement`）
 * @returns checker；命中 `model_not_found` / `offering_disabled` / `model_not_entitled`
 *   时 throw（fail-loud，run 不启动）
 */
export function createRunAdmissionChecker(registry: RegistryService): RunAdmissionChecker {
  return (input) => {
    if (!input.registryManaged) return;
    const ref = input.ref ?? undefined;
    if (!ref || !input.tenantId) return;
    const userId = input.userId ?? null;
    const subject: EntitlementSubject = {
      tenantId: input.tenantId as EntitlementSubject['tenantId'],
      userId: (userId ?? null) as EntitlementSubject['userId'],
    };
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
        return;
    }
  };
}
