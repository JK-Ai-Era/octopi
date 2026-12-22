/**
 * NotificationEndpoint types — 通知端点声明（arch/notification-endpoints.md）
 *
 * 真源：~/.octopi/notifications/endpoint-*.json（一端点一文件）。
 * 人可手改；写回走 hash 乐观锁（registry.ts，并发冲突显式报错，绝不静默覆盖）。
 * 一个端点 = 渠道实例 + 渠道语义地址 + 目标归属（targetMode）+ 发送授权状态：
 * self 目标配对码授权（回填前仅"待配对"，不进发送选择器）；
 * peer 目标创建即授权（无人值守自动发送另需 allowUnattended 显式同意）。
 */

import { normalizeOwnerKey } from '../ownership.js';

/** 发送限速护栏（可配置；缺省走全局默认，见 arch/email.md §5） */
export interface EndpointRateLimit {
  /** 每小时发送上限（正整数） */
  perHour?: number;
  /** 每日发送上限（正整数） */
  perDay?: number;
}

/**
 * 回复路由策略（arch/outbound-messaging.md §5，人配安全姿态）：
 * - `inbox`（缺省）：回复只进收件箱，不进任何 session
 * - `trigger`：回复作为入站激活事件驱动新一轮 run（新 session）
 * - `resume-origin`：沿 messageRef 唤醒源头会话续跑（消费面 = reply-router 同名联合）
 */
export type EndpointReplyPolicy = 'inbox' | 'trigger' | 'resume-origin';

/**
 * 回复者身份口径（arch/outbound-messaging.md §5）：
 * - `target-only`（缺省）：只认目标本人的回复（群聊他人回复 → inbox 标非本人）
 * - `anyone`：对话内任何人可答
 */
export type EndpointReplyFrom = 'target-only' | 'anyone';

/**
 * 目标归属（arch/notification-endpoints.md §3.1，2026-12-23 拍板 A）：
 * - `self`：自有目标（我的邮箱/我的会话）——**配对码授权**（可达+控制双证，
 *   配对通过 = 无人值守自动发送的预授权）；
 * - `peer`：第三方目标（客户/同事）——配对无意义也拿不到（对方不回码），**创建即授权**
 *   （owner 在认证闸内显式建端点就是发送授权）；无人值守自动发送另需 `allowUnattended`
 *   显式同意（每发送护栏照旧）。
 */
export type EndpointTargetMode = 'self' | 'peer';

/**
 * 配对授权状态（arch/notification-endpoints.md §3.1）：
 * - `unpaired`：未发码（新建或改目标后的初始态；peer 端点恒为此态）
 * - `pending`：已发码待回填（10 分钟过期；连错 5 次锁 15 分钟；重发即换码）
 * - `paired`：已配对生效（self 端点进发送选择器）
 *
 * 改 `channel`/`target`/`targetMode` = 作废重配（service 层强制回到 `unpaired`）。
 * codeHash/scrypt 加盐存储；明文码只随发码消息送达目标（sendPairingCode），不进返回值/不落盘。
 * **配对只是 self 目标的授权模型**：peer 端点的 pending/paired 是非法状态（校验层拒）。
 */
export type EndpointPairing =
  | { state: 'unpaired' }
  | {
      state: 'pending';
      /** scrypt(code, salt) 十六进制 */
      codeHash: string;
      /** 每码独立盐 */
      codeSalt: string;
      /** 过期时间（epoch ms，缺省发码后 10 分钟） */
      expiresAt: number;
      /** 已尝试回填次数（≥5 锁定） */
      attempts: number;
      /** 锁定截止（epoch ms；连错 5 次后 15 分钟） */
      lockedUntil?: number;
    }
  | { state: 'paired'; pairedAt: number };

/** 通知端点声明（endpoint-*.json 文件内容） */
/** 限速窗口记账（epoch 小时/天 key；窗口翻篇计数归零） */
export interface EndpointRateWindow {
  hourKey: number;
  hourCount: number;
  dayKey: number;
  dayCount: number;
}

export interface NotificationEndpoint {
  /** 端点 id（= 文件名去 .json，如 endpoint-daily-report） */
  id: string;
  /** 展示名（进选择器的人话，如「日报→我」） */
  name: string;
  /** 所有权锚（multi-tenancy §3）；缺省 default */
  tenantId: string;
  /** 管理归属；缺省 default */
  ownerUserId: string;
  /** 渠道实例名（channels[].name ?? 插件贡献 id） */
  channel: string;
  /** 渠道语义地址（email=收件人地址；feishu=conversationId） */
  target: string;
  /**
   * 目标归属（缺省 self；存量文件不变）：self=配对授权，peer=创建即授权。
   * 切换归属 = 作废重配（service 层强制）。
   */
  targetMode: EndpointTargetMode;
  /**
   * 无人值守自动发送同意（仅 peer 有意义；self 由配对覆盖、恒 false）：
   * true = job 通知/timer run 可自动发给该第三方目标；false（缺省）= 仅有人在场的
   * 工具发送放行，无人值守一律拒（endpoint_unattended_denied）。
   */
  allowUnattended: boolean;
  /** 限速护栏（缺省全局默认） */
  rateLimit?: EndpointRateLimit;
  /** 发送限速窗口记账（EndpointService.recordSend 推进；按 epoch 小时/天 key 归零） */
  rateWindow?: EndpointRateWindow;
  /**
   * 回复路由策略（arch/outbound-messaging.md §5；缺省 inbox）。
   * 字段先行（批 A 落存储+校验+投影），回复面消费随批 B（OP-MSG-1）。
   */
  replyPolicy: EndpointReplyPolicy;
  /** 回复者身份口径（缺省 target-only；消费随批 B） */
  acceptReplyFrom: EndpointReplyFrom;
  /** 启停开关（停用不进选择器） */
  enabled: boolean;
  /** 配对授权状态 */
  pairing: EndpointPairing;
  createdAt: number;
  updatedAt: number;
}

/** 端点声明非法（文件不落盘） */
export class EndpointValidationError extends Error {
  /** @param message - 具体非法原因 */
  constructor(message: string) {
    super(message);
    this.name = 'EndpointValidationError';
  }
}

/** 并发写冲突（hash 乐观锁失败，绝不静默覆盖） */
export class EndpointConflictError extends Error {
  /**
   * @param id - 端点 id
   * @param expectedHash - 调用方持有的 hash
   * @param actualHash - 文件当前 hash
   */
  constructor(
    readonly id: string,
    readonly expectedHash: string,
    readonly actualHash: string,
  ) {
    super(`endpoint_conflict: "${id}" was modified concurrently (expected ${expectedHash}, actual ${actualHash})`);
    this.name = 'EndpointConflictError';
  }
}

/**
 * 文件内容 hash（乐观锁）。单一事实源：实现暂居 jobs/types.ts
 * `contentHash` 已抽取到 `harness/shared/hash.ts`（单源，与 JobRegistry 共用）。
 */
export { contentHash } from '../../shared/hash.js';

/** 端点 id 形状（与文件名规则同源；jobs 声明面写入时也用它早失败——review #5） */
export const ENDPOINT_ID_RE = /^endpoint-[a-zA-Z0-9_.-]+$/;

/**
 * 端点 id 形状判定
 *
 * @param id - 待判定 id
 * @returns 是否合法端点 id
 */
export function isEndpointId(id: string): boolean {
  return ENDPOINT_ID_RE.test(id);
}

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function requireNonEmptyString(value: unknown, field: string): string {
  if (typeof value !== 'string' || value.trim() === '') {
    throw new EndpointValidationError(`${field} must be a non-empty string`);
  }
  return value;
}

function optionalPositiveInt(value: unknown, field: string): number | undefined {
  if (value === undefined) return undefined;
  if (typeof value !== 'number' || !Number.isInteger(value) || value <= 0) {
    throw new EndpointValidationError(`${field} must be a positive integer`);
  }
  return value;
}

function validatePairing(raw: unknown): EndpointPairing {
  if (!isPlainObject(raw) || typeof raw.state !== 'string') {
    throw new EndpointValidationError('pairing must be an object with a state');
  }
  switch (raw.state) {
    case 'unpaired':
      return { state: 'unpaired' };
    case 'pending': {
      const codeHash = requireNonEmptyString(raw.codeHash, 'pairing.codeHash');
      const codeSalt = requireNonEmptyString(raw.codeSalt, 'pairing.codeSalt');
      const expiresAt = optionalPositiveInt(raw.expiresAt, 'pairing.expiresAt');
      if (expiresAt === undefined) {
        throw new EndpointValidationError('pairing.pending requires expiresAt');
      }
      if (typeof raw.attempts !== 'number' || !Number.isInteger(raw.attempts) || raw.attempts < 0) {
        throw new EndpointValidationError('pairing.attempts must be a non-negative integer');
      }
      const attempts = raw.attempts;
      const lockedUntil = optionalPositiveInt(raw.lockedUntil, 'pairing.lockedUntil');
      return {
        state: 'pending',
        codeHash,
        codeSalt,
        expiresAt,
        attempts,
        ...(lockedUntil === undefined ? {} : { lockedUntil }),
      };
    }
    case 'paired': {
      const pairedAt = optionalPositiveInt(raw.pairedAt, 'pairing.pairedAt');
      if (pairedAt === undefined) {
        throw new EndpointValidationError('pairing.paired requires pairedAt');
      }
      return { state: 'paired', pairedAt };
    }
    default:
      throw new EndpointValidationError(`pairing.state must be unpaired | pending | paired, got "${raw.state}"`);
  }
}

/**
 * 校验端点声明（先校验后落盘：改坏的声明不许进文件）
 *
 * @param raw - 原始 JSON 对象（未知键不丢，返回值只取已知字段）
 * @param id - 端点 id（= 文件名去 .json）
 * @param now - 当前时间（epoch ms，供 updatedAt 归一）
 * @returns 校验后的端点声明
 * @throws {EndpointValidationError} 声明非法
 */
export function validateEndpointDefinition(
  raw: Record<string, unknown>,
  id: string,
  now: number,
): NotificationEndpoint {
  const name = requireNonEmptyString(raw.name, 'name');
  const channel = requireNonEmptyString(raw.channel, 'channel');
  const target = requireNonEmptyString(raw.target, 'target');
  // 目标归属（arch/notification-endpoints.md §3.1）：缺省 self（存量文件行为不变）。
  // 只认「键缺失」为缺省——显式 null/错型一律 fail-loud（不静默纠正，同下文纪律）
  const rawTargetMode = raw.targetMode === undefined ? 'self' : raw.targetMode;
  if (rawTargetMode !== 'self' && rawTargetMode !== 'peer') {
    throw new EndpointValidationError(
      `targetMode must be self | peer, got \"${String(rawTargetMode)}\"`,
    );
  }
  const targetMode = rawTargetMode;
  const allowUnattended = raw.allowUnattended === undefined ? false : raw.allowUnattended;
  if (typeof allowUnattended !== 'boolean') {
    throw new EndpointValidationError('allowUnattended must be a boolean');
  }
  // 无意义组合 fail-loud（不静默纠正）：allowUnattended 是 peer 专属的无人值守同意，
  // self 的无人值守预授权由配对承载——带 true 说明调用方概念错位，必须显式暴露
  if (targetMode === 'self' && allowUnattended) {
    throw new EndpointValidationError(
      'allowUnattended is only meaningful for peer endpoints (self targets are pre-authorized by pairing)',
    );
  }
  const enabled = raw.enabled ?? true;
  if (typeof enabled !== 'boolean') {
    throw new EndpointValidationError('enabled must be a boolean');
  }
  let rateLimit: EndpointRateLimit | undefined;
  if (raw.rateLimit !== undefined) {
    if (!isPlainObject(raw.rateLimit)) {
      throw new EndpointValidationError('rateLimit must be an object');
    }
    const perHour = optionalPositiveInt(raw.rateLimit.perHour, 'rateLimit.perHour');
    const perDay = optionalPositiveInt(raw.rateLimit.perDay, 'rateLimit.perDay');
    rateLimit = {
      ...(perHour === undefined ? {} : { perHour }),
      ...(perDay === undefined ? {} : { perDay }),
    };
  }
  const pairing = validatePairing(raw.pairing ?? { state: 'unpaired' });
  // peer 端点不承载配对（配对不是第三方目标的授权模型，§3.1）：pending/paired 是
  // 非法状态 fail-loud（含改归属未作废配对的手改文件）——绝不静默改写授权材料，
  // 也堵死「peer 挂 paired、改回 self 白拿授权」的翻转绕过
  if (targetMode === 'peer' && pairing.state !== 'unpaired') {
    throw new EndpointValidationError(
      `pairing.state "${pairing.state}" is not applicable to peer endpoints (creation is the authorization) — reset pairing to {"state":"unpaired"} or recreate the endpoint`,
    );
  }
  // 回复策略（arch/outbound-messaging.md §5）：缺省归一为显式值；三值全量生效
  //（resume-origin v2 重开 2026-12-17——身份闸成熟后按 §5 实施）
  const rawReplyPolicy = raw.replyPolicy ?? 'inbox';
  if (
    rawReplyPolicy !== 'inbox' &&
    rawReplyPolicy !== 'trigger' &&
    rawReplyPolicy !== 'resume-origin'
  ) {
    throw new EndpointValidationError(
      `replyPolicy must be inbox | trigger | resume-origin, got "${String(rawReplyPolicy)}"`,
    );
  }
  const replyPolicy = rawReplyPolicy;
  const rawAcceptReplyFrom = raw.acceptReplyFrom ?? 'target-only';
  if (rawAcceptReplyFrom !== 'target-only' && rawAcceptReplyFrom !== 'anyone') {
    throw new EndpointValidationError(
      `acceptReplyFrom must be target-only | anyone, got "${String(rawAcceptReplyFrom)}"`,
    );
  }
  const acceptReplyFrom = rawAcceptReplyFrom;
  // id 真源 = 文件名；文件里的 id 只作自描述，不一致即 fail-loud（绝不静默改写）
  if (raw.id !== undefined && raw.id !== id) {
    throw new EndpointValidationError(`id "${String(raw.id)}" does not match filename-derived id "${id}"`);
  }
  const createdAt = optionalPositiveInt(raw.createdAt, 'createdAt') ?? now;
  // 归属双字段（multi-tenancy §3；判定本体=activation/ownership.ts 单源，此处转域错误）
  let tenantId: string;
  let ownerUserId: string;
  try {
    tenantId = normalizeOwnerKey(raw.tenantId, 'tenantId');
    ownerUserId = normalizeOwnerKey(raw.ownerUserId, 'ownerUserId');
  } catch (err) {
    throw new EndpointValidationError(err instanceof Error ? err.message : String(err));
  }
  return {
    id,
    name,
    channel,
    target,
    targetMode,
    allowUnattended,
    ...(rateLimit === undefined ? {} : { rateLimit }),
    replyPolicy,
    acceptReplyFrom,
    enabled,
    pairing,
    tenantId,
    ownerUserId,
    createdAt,
    // updatedAt 只在写入时推进（registry.create/update 设值）；读路径原样回环，不伪造"刚刚改过"
    updatedAt: optionalPositiveInt(raw.updatedAt, 'updatedAt') ?? now,
    // 限速窗口记账透传（recordSend 推进；形状坏则丢弃并在下次发送重建——计数窗口本就易失）
    ...(isPlainObject(raw.rateWindow)
      ? {
          rateWindow: {
            hourKey: Number(raw.rateWindow.hourKey) || 0,
            hourCount: Number(raw.rateWindow.hourCount) || 0,
            dayKey: Number(raw.rateWindow.dayKey) || 0,
            dayCount: Number(raw.rateWindow.dayCount) || 0,
          },
        }
      : {}),
  };
}

/** 发送授权拒绝码（消费方原样展示，可行动） */
export type EndpointSendDenial = 'endpoint_not_paired' | 'endpoint_unattended_denied';

/**
 * 发送授权判定（**单源**，arch/notification-endpoints.md §3.1）：
 * - `self`：配对 = 发送授权（含无人值守——配对本身就是预授权）；
 * - `peer`：创建即授权；仅当**无人值守**发送且未勾 `allowUnattended` 时拒
 *   （有人在场的工具发送放行，每发送护栏/限速照旧）。
 *
 * 执法点只认本函数：sendViaEndpoint 发送闸、resolve-notify jobs 解析、
 * list_endpoints 发现面 sendable —— 勿在消费方各写一份比较（会漂移）。
 * 停用闸（enabled）与限速闸不在此处（各自独立护栏）。
 *
 * @param endpoint - 端点授权相关子集
 * @param opts - `unattended`：本次发送是否无人值守（job 通知恒 true；工具发送看
 *   `ToolExecutionContext.unattended`，判据单源 Runner 按 principal.actorType==='timer'）
 * @returns 通过 = `{ ok: true }`；拒绝 = `{ ok: false, reason }`（不抛错，调用方决定错误面）
 */
export function endpointSendAuthorized(
  endpoint: Pick<NotificationEndpoint, 'targetMode' | 'pairing' | 'allowUnattended'>,
  opts: { unattended: boolean },
): { ok: true } | { ok: false; reason: EndpointSendDenial } {
  if (endpoint.targetMode === 'peer') {
    return opts.unattended && !endpoint.allowUnattended
      ? { ok: false, reason: 'endpoint_unattended_denied' }
      : { ok: true };
  }
  return endpoint.pairing.state === 'paired'
    ? { ok: true }
    : { ok: false, reason: 'endpoint_not_paired' };
}
