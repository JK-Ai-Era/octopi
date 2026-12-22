/**
 * 通知端点公共投影（单源）：gateway accessor、SDK DTO 与测试共用同一实现与同一类型——
 * 形状漂移即编译错误（review #12：投影与 DTO 曾只靠注释耦合；`EndpointSummaryDto`
 * 现在是本文件 `EndpointSummary` 的类型别名）。
 *
 * 安全契约：绝不携带 codeHash/salt 等配对材料（明文码不落盘，材料也不出 API）；
 * 未认证读取可脱敏 `target`（收件人 PII，registry 0600 同一口径）。
 *
 * 类型边界说明（give-up 记录）：本文件**不** import 引擎类型——webui 的类型程序
 * （tsconfig paths 直指源码、浏览器语境无 node types）会经 DTO 别名拉进本文件，
 * 引擎源的 node imports 会炸掉 webui 类型检查。输入面以结构镜像
 * `EndpointRecordInput` 声明，**调用点以 `EndpointFileRecord` 赋值即编译期核对**
 * （gateway 构建拦兼容性漂移）；输出面 `EndpointSummary` 与 SDK DTO 同型。
 *
 * 输入假定 registry 校验过的记录（give-up 记录，review del-8fadf492 #2）：缺
 * `pairing` 等畸形输入不再容忍为 `unpaired` 缺省，而是 fail-loud TypeError——
 * 唯一直调用方是测试的敌意夹具，宽容缺省只会在未验证数据路径上掩盖损坏。
 */

/** 输入端点记录的结构面（引擎 `NotificationEndpoint` 只读子集的镜像，见类型边界说明） */
interface EndpointRecordInput {
  id: string;
  name: string;
  channel: string;
  target: string;
  enabled: boolean;
  /** 目标归属（registry 校验归一后必带；self=配对授权、peer=创建即授权） */
  targetMode: 'self' | 'peer';
  /** 无人值守自动发送同意（registry 归一后必带；仅 peer 有意义） */
  allowUnattended: boolean;
  rateLimit?: { perHour?: number; perDay?: number };
  rateWindow?: { hourKey: number; hourCount: number; dayKey: number; dayCount: number };
  /** 回复路由策略（arch/outbound-messaging.md §5；registry 校验归一后必带） */
  replyPolicy: 'inbox' | 'trigger' | 'resume-origin';
  /** 回复者身份口径（同上归一必带） */
  acceptReplyFrom: 'target-only' | 'anyone';
  pairing:
    | { state: 'unpaired' }
    | { state: 'pending'; expiresAt: number; lockedUntil?: number }
    | { state: 'paired'; pairedAt: number };
  updatedAt: number;
}

/**
 * 端点公共投影（API 边界形状）。SDK `EndpointSummaryDto` = 本类型的别名。
 */
export interface EndpointSummary {
  id: string;
  name: string;
  channel: string;
  /** 收件人（redactTarget 时为空串——未认证读取脱敏 PII） */
  target: string;
  /**
   * 目标归属（arch/notification-endpoints.md §3.1）：self=配对码授权
   * （pairing 承载），peer=创建即授权（pairing 恒 unpaired）。
   */
  targetMode: 'self' | 'peer';
  /** 无人值守自动发送同意（仅 peer 有意义；self 恒 false） */
  allowUnattended: boolean;
  enabled: boolean;
  rateLimit: { perHour?: number; perDay?: number } | null;
  /** 回复路由策略（arch/outbound-messaging.md §5；缺省 inbox 由 registry 归一） */
  replyPolicy: 'inbox' | 'trigger' | 'resume-origin';
  /** 回复者身份口径（缺省 target-only） */
  acceptReplyFrom: 'target-only' | 'anyone';
  pairing: {
    state: 'unpaired' | 'pending' | 'paired';
    /** pending 码过期时间 */
    expiresAt?: number;
    /** pending 锁定截止 */
    lockedUntil?: number;
    /** paired 生效时间 */
    pairedAt?: number;
  };
  usage: { hourCount: number; dayCount: number };
  /** 文件内容 hash（乐观锁） */
  hash: string;
  updatedAt: number;
}

/**
 * 端点记录 → 公共投影。
 *
 * @param record - 端点文件记录（含乐观锁 hash）
 * @param opts - redactTarget：脱敏收件人（未认证读取用）
 * @returns 公共投影对象（无任何配对材料）
 */
export function projectEndpointSummary(
  record: { endpoint: EndpointRecordInput; hash: string },
  opts?: { redactTarget?: boolean },
): EndpointSummary {
  const e = record.endpoint;
  const win = e.rateWindow;
  const now = Date.now();
  // usage 按窗口 key 归一：过期窗口的计数不冒充"今日/本小时"
  const hourCount = win?.hourKey === Math.floor(now / 3_600_000) ? (win.hourCount ?? 0) : 0;
  const dayCount = win?.dayKey === Math.floor(now / 86_400_000) ? (win.dayCount ?? 0) : 0;
  return {
    id: e.id,
    name: e.name,
    channel: e.channel,
    target: opts?.redactTarget ? '' : e.target,
    targetMode: e.targetMode,
    allowUnattended: e.allowUnattended,
    enabled: e.enabled,
    rateLimit: e.rateLimit ?? null,
    replyPolicy: e.replyPolicy,
    acceptReplyFrom: e.acceptReplyFrom,
    pairing: {
      state: e.pairing.state,
      ...(e.pairing.state === 'pending' ? { expiresAt: e.pairing.expiresAt } : {}),
      ...(e.pairing.state === 'pending' && e.pairing.lockedUntil !== undefined
        ? { lockedUntil: e.pairing.lockedUntil }
        : {}),
      ...(e.pairing.state === 'paired' ? { pairedAt: e.pairing.pairedAt } : {}),
    },
    usage: { hourCount, dayCount },
    hash: record.hash,
    updatedAt: e.updatedAt,
  };
}
