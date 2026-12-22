/**
 * EndpointService — 通知端点 CRUD + 配对授权状态机（arch/notification-endpoints.md §3.1）
 *
 * 配对码安全性质：
 * - 明文码只随 sendPairingCode 送达目标——不进返回值、不进 API 投影、不落盘、不进日志；
 * - scrypt 加盐存 hash；回填比对用 timingSafeEqual；
 * - 10 分钟过期（过期=重新发码，重发即换码）；连错 5 次锁 15 分钟；
 *   **锁定期内拒绝发码**（否则重发即重置计数，锁被绕过）；
 * - 改 channel/target/targetMode = 作废重配（pairing 回 unpaired）；
 * - 发码失败回滚 pending（绝不留无人收到的码悬在盘上）。
 * 配对只服务 **self 目标**（arch/notification-endpoints.md §3.1，2026-12-23 拍板 A）：
 * peer 目标创建即授权，requestPairing/verifyPairing 对其显式拒（endpoint_pairing_not_applicable）。
 * 全部时长/阈值可配置（options），部署差异不落死常量。
 * 状态转换打审计日志行（无码材料）；结构化审计经 options.audit sink 外送
 * （gateway 落 audit/notifications.jsonl，0600——sink 失败告警降级不阻断主操作）。
 */

import { randomBytes, randomInt, scryptSync, timingSafeEqual } from 'node:crypto';
import { EndpointRegistry, type EndpointFileRecord } from './registry.js';
import { EndpointValidationError } from './types.js';
import type { NotificationEndpoint } from './types.js';

/**
 * 结构化审计事件（安全事件面）：端点生命周期 + 配对状态转换/拒绝 + 发送限速拒绝。
 * detail 只放事件语义细节（字段名、计数、时间戳），**永不放配对码材料**
 * （code / codeHash / codeSalt）——审计文件不是码的第二落点；渠道错误文本
 * 落账前定向抹码（requestPairing 内）。
 *
 * 显式不审计（arch/notification-endpoints.md §3.1 排除清单）：gateway 侧
 * `endpoint_in_use` 引用拒绝、registry 冲突/未找到、创建校验失败——均为
 * 无状态变更的拒绝，留在 daemon 日志行。
 */
export interface EndpointAuditEvent {
  /** 事件类型（稳定枚举值，供审计消费端解析） */
  type:
    | 'endpoint_created'
    | 'endpoint_updated'
    | 'endpoint_deleted'
    | 'update_refused'
    | 'pairing_issued'
    | 'pairing_send_failed'
    | 'pairing_issue_refused'
    | 'pairing_verified'
    | 'pairing_verify_refused'
    | 'pairing_code_mismatch'
    | 'pairing_expired'
    | 'pairing_voided'
    | 'send_denied_rate_limit';
  /** 端点 id */
  endpointId: string;
  /** 无码材料的补充细节（changed 字段名、reason、计数等） */
  detail?: Record<string, string | number | boolean>;
}

/** 配对状态机可调参数（部署差异暴露为配置，不硬编码） */
export interface EndpointServiceOptions {
  /** 配对码有效期（缺省 10 分钟） */
  pairingTtlMs?: number;
  /** 连错锁定时长（缺省 15 分钟） */
  lockDurationMs?: number;
  /** 连错锁定阈值（缺省 5 次） */
  maxAttempts?: number;
  /** 时钟（测试注） */
  now?: () => number;
  /**
   * 结构化审计 sink（gateway 注入文件落盘；缺省不审计，服务保持 I/O 无关）。
   * 契约为**同步**：返回 Promise 的 sink 是误用，emitAudit 会对拒绝降级告警。
   */
  audit?: (event: EndpointAuditEvent) => void;
  /**
   * 渠道实例分类器（gateway 注入 createChannelKindResolver；判据单源=channels/types
   * .isBuiltinChannel）：builtin 实例是控制台接入面不是外发渠道——不可挂通知端点；
   * 'unresolvable'=声明文件不可读（转域错误，不漏成 500）。缺省不校验（嵌入式部署自担）。
   */
  resolveChannelKind?: (channel: string) => 'builtin' | 'plugin' | 'unresolvable';
}

/**
 * 发码结果（公共投影：不含任何配对码材料——codeHash/codeSalt 也不出 API 边界，
 * 6 位码空间小，hash+盐外泄即可离线穷举）
 */
export interface PairingIssue {
  endpointId: string;
  expiresAt: number;
}

const DEFAULT_PAIRING_TTL_MS = 10 * 60_000;
const DEFAULT_LOCK_DURATION_MS = 15 * 60_000;
const DEFAULT_MAX_ATTEMPTS = 5;

function hashPairingCode(code: string, salt: string): string {
  return scryptSync(code, salt, 32).toString('hex');
}

/**
 * 通知端点服务：CRUD（经 registry）+ 配对授权
 */
export class EndpointService {
  /**
   * @param registry - 端点文件注册表
   * @param sendPairingCode - 把明文配对码投递到端点目标（email/IM 渠道）；失败显式抛错（回滚 pending）
   * @param options - 配对状态机可调参数 + 可选审计 sink
   */
  constructor(
    private readonly registry: EndpointRegistry,
    private readonly sendPairingCode: (endpoint: NotificationEndpoint, code: string) => Promise<void>,
    private readonly options: EndpointServiceOptions = {},
  ) {}

  private now(): number {
    return this.options.now?.() ?? Date.now();
  }

  /**
   * 审计事件外送。sink 失败只告警、不吞、不阻断主操作（显式降级，见
   * arch/notification-endpoints.md §3.1 give-up：审计是记录不是闸门）。
   * 误传 async sink 时其拒绝同样走告警（否则会静默丢失事件）。
   */
  private emitAudit(event: EndpointAuditEvent): void {
    if (!this.options.audit) return;
    try {
      const result = this.options.audit(event) as unknown;
      if (result !== null && typeof (result as { then?: unknown } | null)?.then === 'function') {
        void (result as Promise<void>).catch((err: unknown) => {
          console.warn(
            `[notifications] audit sink rejected (${event.type}/${event.endpointId}): ${err instanceof Error ? err.message : String(err)}`,
          );
        });
      }
    } catch (err) {
      console.warn(
        `[notifications] audit sink failed (${event.type}/${event.endpointId}): ${err instanceof Error ? err.message : String(err)}`,
      );
    }
  }

  /**
   * 新建端点。self 目标配对初始态 unpaired（未配对不进发送选择器）；
   * peer 目标创建即授权（arch/notification-endpoints.md §3.1，2026-12-23 拍板 A），
   * 不进配对流程，无人值守自动发送另需 `allowUnattended` 显式同意。
   *
   * @param input - 端点声明（不含 id/时间戳/配对态）
   * @returns 写入后的记录
   */
  create(input: {
    id: string;
    name: string;
    channel: string;
    target: string;
    targetMode?: import('./types.js').EndpointTargetMode;
    allowUnattended?: boolean;
    rateLimit?: { perHour?: number; perDay?: number };
    replyPolicy?: import('./types.js').EndpointReplyPolicy;
    acceptReplyFrom?: import('./types.js').EndpointReplyFrom;
    enabled?: boolean;
  }): EndpointFileRecord {
    this.assertChannelDeliverable(input.channel);
    const record = this.registry.create(input);
    this.emitAudit({ type: 'endpoint_created', endpointId: input.id });
    return record;
  }

  /**
   * 端点指向护栏：builtin 控制台渠道（http/ws 接入面）不是外发渠道，不挂端点。
   * 判据单源在注入的 resolveChannelKind（channels/store.createChannelKindResolver）。
   *
   * @param channel - 端点指向的渠道实例名
   * @throws {EndpointValidationError} builtin 渠道 / 声明不可读
   */
  private assertChannelDeliverable(channel: string): void {
    const kind = this.options.resolveChannelKind?.(channel);
    if (kind === 'builtin') {
      throw new EndpointValidationError(
        `endpoint_channel_builtin: built-in console channel "${channel}" is an access surface, not a delivery channel — it cannot receive notification endpoints`,
      );
    }
    if (kind === 'unresolvable') {
      // 声明文件损坏/不可读：无法判定 builtin 与否——fail-closed 拒绝并如实报因，
      // 不让 store 异常漏成端点 API 500
      throw new EndpointValidationError(
        `endpoint_channel_unresolvable: channel instance "${channel}" declaration is unreadable — fix channels/${channel}.json first`,
      );
    }
  }

  /**
   * 更新端点。改 channel/target/targetMode = 作废重配（pairing 强制回 unpaired）；
   * 切 targetMode 同时把归属专属授权字段归位（→ self 时 allowUnattended 归 false，
   * 堵「peer 挂 allowUnattended、改回 self 白拿无人值守」的翻转绕过）。
   *
   * @param id - 端点 id
   * @param changes - 可改字段（name/channel/target/targetMode/allowUnattended/rateLimit/enabled/replyPolicy/acceptReplyFrom）
   * @param expectedHash - 乐观锁
   * @returns 更新后的记录
   * @throws {import('./types.js').EndpointConflictError} 并发修改（检测到的）
   */
  update(
    id: string,
    changes: Partial<
      Pick<
        NotificationEndpoint,
        | 'name'
        | 'channel'
        | 'target'
        | 'targetMode'
        | 'allowUnattended'
        | 'rateLimit'
        | 'enabled'
        | 'replyPolicy'
        | 'acceptReplyFrom'
      >
    >,
    expectedHash?: string,
  ): EndpointFileRecord {
    // 字段白名单是安全边界（review critical）：pairing / rateWindow / createdAt 等
    // 一律不可经更新面写入——未知键 fail-loud 拒绝，绝不静默忽略。越权尝试入审计。
    const allowed = new Set([
      'name',
      'channel',
      'target',
      'targetMode',
      'allowUnattended',
      'rateLimit',
      'enabled',
      'replyPolicy',
      'acceptReplyFrom',
    ]);
    for (const key of Object.keys(changes)) {
      if (!allowed.has(key)) {
        this.emitAudit({ type: 'update_refused', endpointId: id, detail: { field: key } });
        throw new EndpointValidationError(
          `update: field "${key}" is not updatable (allowed: ${[...allowed].join(', ')})`,
        );
      }
    }
    let voidedReason: string | undefined;
    let priorPairingState: string | undefined;
    // 改 channel = 重指向：与新建同护栏（builtin 控制台渠道不可成为端点目标，防绕过）
    if (changes.channel !== undefined) this.assertChannelDeliverable(changes.channel);
    const updated = this.registry.update(
      id,
      (raw) => {
        const next: Record<string, unknown> = { ...raw, ...changes };
        priorPairingState = (raw.pairing as { state?: string } | undefined)?.state;
        const prevMode = (raw.targetMode as string | undefined) ?? 'self';
        const nextMode = (next.targetMode as string | undefined) ?? 'self';
        // 指向/归属变了，旧配对不再证明任何事：作废重配（仅当确有配对可作废才记 voided）。
        // 归属切换 = 授权模型切换（配对 ↔ 创建即授权）：专属授权字段一并归位（显式传入
        // 时不拦，无意义组合由校验层 fail-loud）
        const voided: string[] = [];
        if (next.channel !== raw.channel) voided.push('channel_changed');
        if (next.target !== raw.target) voided.push('target_changed');
        if (nextMode !== prevMode) {
          voided.push('target_mode_changed');
          if (changes.allowUnattended === undefined) delete next.allowUnattended;
        }
        if (voided.length > 0) {
          next.pairing = { state: 'unpaired' };
          if (priorPairingState === 'paired' || priorPairingState === 'pending') {
            voidedReason = voided.join('+');
          }
        }
        return next;
      },
      expectedHash,
    );
    const changedKeys = Object.keys(changes);
    // 审计只记变更字段名不记值（PII 最小化）；无实际字段的更新不产生事件
    if (changedKeys.length > 0) {
      this.emitAudit({
        type: 'endpoint_updated',
        endpointId: id,
        detail: { changed: changedKeys.join(',') },
      });
    }
    if (voidedReason !== undefined) {
      this.emitAudit({ type: 'pairing_voided', endpointId: id, detail: { reason: voidedReason } });
    }
    return updated;
  }

  /**
   * 删除端点。引用级联检查在调用方（gateway 需要 jobs 视图，arch/notification-endpoints.md §6）；
   * 本方法只做删除 + 审计。
   *
   * @param id - 端点 id
   * @param expectedHash - 乐观锁
   * @throws 端点不存在或乐观锁冲突（registry 抛错原样上抛，此时不产生 endpoint_deleted 事件）
   */
  delete(id: string, expectedHash?: string): void {
    this.registry.delete(id, expectedHash);
    this.emitAudit({ type: 'endpoint_deleted', endpointId: id });
  }

  /**
   * 发送限速闸（arch/notification-endpoints.md §3 端点级 rateLimit）：超限抛错，
   * 绝不静默放行；未配置 rateLimit 的端点不限。
   *
   * @param id - 端点 id
   * @throws Error 超限（endpoint_rate_limited）或端点不存在
   */
  checkSendAllowed(id: string): void {
    const record = this.registry.read(id);
    if (!record) throw new Error(`endpoint_not_found: ${id}`);
    const limit = record.endpoint.rateLimit;
    if (!limit) return;
    const now = this.now();
    const hourKey = Math.floor(now / 3_600_000);
    const dayKey = Math.floor(now / 86_400_000);
    const win = record.endpoint.rateWindow;
    const hourCount = win?.hourKey === hourKey ? win.hourCount : 0;
    const dayCount = win?.dayKey === dayKey ? win.dayCount : 0;
    if (
      (limit.perHour !== undefined && hourCount >= limit.perHour) ||
      (limit.perDay !== undefined && dayCount >= limit.perDay)
    ) {
      // 未配置的限额不落 -1 哨兵（review #9）：缺省字段直接不出现在 detail
      this.emitAudit({
        type: 'send_denied_rate_limit',
        endpointId: id,
        detail: {
          hourCount,
          dayCount,
          ...(limit.perHour === undefined ? {} : { perHour: limit.perHour }),
          ...(limit.perDay === undefined ? {} : { perDay: limit.perDay }),
        },
      });
      throw new Error(
        `endpoint_rate_limited: "${id}" (hour ${hourCount}/${limit.perHour ?? '∞'}, day ${dayCount}/${limit.perDay ?? '∞'})`,
      );
    }
  }

  /**
   * 发送成功后记账（推进端点文件 rateWindow；hash 乐观锁写回）
   *
   * @param id - 端点 id
   */
  recordSend(id: string): void {
    const now = this.now();
    const hourKey = Math.floor(now / 3_600_000);
    const dayKey = Math.floor(now / 86_400_000);
    this.registry.update(id, (raw) => {
      const prev = (raw.rateWindow ?? {}) as {
        hourKey?: number;
        hourCount?: number;
        dayKey?: number;
        dayCount?: number;
      };
      return {
        ...raw,
        rateWindow: {
          hourKey,
          hourCount: prev.hourKey === hourKey ? (prev.hourCount ?? 0) + 1 : 1,
          dayKey,
          dayCount: prev.dayKey === dayKey ? (prev.dayCount ?? 0) + 1 : 1,
        },
      };
    });
  }

  /**
   * 发起配对：生成 6 位码 → scrypt 落盘 → 经渠道发到目标。
   * 明文码不出现在返回值/文件/日志——只随 sendPairingCode 送达目标。
   * 锁定期内拒绝发码（防"重发重置计数"绕锁 + 防刷目标信箱）。
   *
   * @param id - 端点 id
   * @param expectedHash - 乐观锁
   * @returns 公共投影（端点 id + 过期时间，无配对码材料）
   * @throws {import('./types.js').EndpointConflictError} 并发修改（检测到的）
   */
  async requestPairing(id: string, expectedHash?: string): Promise<PairingIssue> {
    const record = this.registry.read(id);
    if (!record) {
      throw new Error(`Endpoint not found: ${id}`);
    }
    // 配对是 self 目标的授权模型（§3.1）：peer 目标配不出对也无需配对——创建即授权
    if (record.endpoint.targetMode === 'peer') {
      this.emitAudit({
        type: 'pairing_issue_refused',
        endpointId: id,
        detail: { reason: 'target_mode_peer' },
      });
      throw new Error(
        `endpoint_pairing_not_applicable: "${id}" is a peer target — creation is the send authorization; pairing applies only to self targets`,
      );
    }
    const now = this.now();
    const current = record.endpoint.pairing;
    if (current.state === 'pending' && current.lockedUntil !== undefined && current.lockedUntil > now) {
      this.emitAudit({
        type: 'pairing_issue_refused',
        endpointId: id,
        detail: { lockedUntil: current.lockedUntil },
      });
      throw new Error(
        `endpoint_pairing_locked: "${id}" locked until ${new Date(current.lockedUntil).toISOString()} — re-issue refused during cooldown`,
      );
    }
    const code = String(randomInt(0, 1_000_000)).padStart(6, '0');
    const codeSalt = randomBytes(16).toString('hex');
    const expiresAt = now + (this.options.pairingTtlMs ?? DEFAULT_PAIRING_TTL_MS);
    const updated = this.registry.update(
      id,
      (raw) => ({
        ...raw,
        pairing: {
          state: 'pending',
          codeHash: hashPairingCode(code, codeSalt),
          codeSalt,
          expiresAt,
          attempts: 0,
        },
      }),
      expectedHash ?? record.hash,
    );
    try {
      await this.sendPairingCode(updated.endpoint, code);
    } catch (err) {
      // 发送失败：回滚 pending，绝不留无人收到的码悬在盘上。回滚自身的失败只声明不掩盖原始错误。
      let rollback: 'rolled_back' | 'left_pending' = 'rolled_back';
      try {
        this.registry.update(id, (raw) => ({ ...raw, pairing: { state: 'unpaired' } }), updated.hash);
      } catch (rollbackErr) {
        rollback = 'left_pending';
        console.warn(
          `[notifications] pairing rollback failed for "${id}" (left pending): ${rollbackErr instanceof Error ? rollbackErr.message : String(rollbackErr)}`,
        );
      }
      // 渠道错误文本可能回显消息体（内含明文码）：落账前定向抹码 + 截断（review #5）
      const rawMsg = err instanceof Error ? err.message : String(err);
      const safeMsg = rawMsg.split(code).join('[code]').slice(0, 200);
      this.emitAudit({
        type: 'pairing_send_failed',
        endpointId: id,
        detail: { error: safeMsg, rollback },
      });
      throw new Error(
        `endpoint_pairing_send_failed: "${id}" code not delivered (${rawMsg.split(code).join('[code]')}); pairing rolled back — request a new code`,
      );
    }
    console.info(`[notifications] pairing_issued: endpoint=${id} target=${updated.endpoint.target} expiresAt=${expiresAt}`);
    this.emitAudit({ type: 'pairing_issued', endpointId: id, detail: { expiresAt } });
    return { endpointId: id, expiresAt };
  }

  /**
   * 回填配对码完成授权。失败计数持久化；连错锁定；过期要求重新发码。
   *
   * @param id - 端点 id
   * @param code - 用户回填的配对码
   * @param expectedHash - 乐观锁
   * @returns 配对成功后的记录（pairing=paired）
   * @throws {import('./types.js').EndpointConflictError} 并发修改（检测到的）
   */
  verifyPairing(id: string, code: string, expectedHash?: string): EndpointFileRecord {
    const record = this.registry.read(id);
    if (!record) {
      throw new Error(`Endpoint not found: ${id}`);
    }
    // 同 requestPairing：peer 目标不走配对（创建即授权）
    if (record.endpoint.targetMode === 'peer') {
      this.emitAudit({
        type: 'pairing_verify_refused',
        endpointId: id,
        detail: { reason: 'target_mode_peer' },
      });
      throw new Error(
        `endpoint_pairing_not_applicable: "${id}" is a peer target — creation is the send authorization; pairing applies only to self targets`,
      );
    }
    const pairing = record.endpoint.pairing;
    if (pairing.state !== 'pending') {
      this.emitAudit({
        type: 'pairing_verify_refused',
        endpointId: id,
        detail: { reason: 'not_pending' },
      });
      throw new Error(`endpoint_pairing_not_pending: "${id}" is ${pairing.state}`);
    }
    const now = this.now();
    if (pairing.lockedUntil !== undefined && pairing.lockedUntil > now) {
      this.emitAudit({
        type: 'pairing_verify_refused',
        endpointId: id,
        detail: { reason: 'locked', lockedUntil: pairing.lockedUntil },
      });
      throw new Error(
        `endpoint_pairing_locked: "${id}" locked until ${new Date(pairing.lockedUntil).toISOString()} (too many wrong codes)`,
      );
    }
    if (pairing.expiresAt <= now) {
      console.info(`[notifications] pairing_expired: endpoint=${id}`);
      this.emitAudit({ type: 'pairing_expired', endpointId: id });
      throw new Error(`endpoint_pairing_expired: "${id}" code expired; request a new pairing code`);
    }
    const actual = Buffer.from(hashPairingCode(code, pairing.codeSalt), 'hex');
    const expected = Buffer.from(pairing.codeHash, 'hex');
    const ok = actual.length === expected.length && timingSafeEqual(actual, expected);
    const lockDurationMs = this.options.lockDurationMs ?? DEFAULT_LOCK_DURATION_MS;
    const maxAttempts = this.options.maxAttempts ?? DEFAULT_MAX_ATTEMPTS;
    if (!ok) {
      const attempts = pairing.attempts + 1;
      const lockedUntil = attempts >= maxAttempts ? now + lockDurationMs : undefined;
      this.registry.update(
        id,
        (raw) => ({
          ...raw,
          pairing: {
            ...pairing,
            attempts,
            ...(lockedUntil === undefined ? {} : { lockedUntil }),
          },
        }),
        expectedHash ?? record.hash,
      );
      console.info(`[notifications] pairing_code_mismatch: endpoint=${id} attempts=${attempts}/${maxAttempts}${lockedUntil === undefined ? '' : ' locked'}`);
      this.emitAudit({
        type: 'pairing_code_mismatch',
        endpointId: id,
        detail: {
          attempts,
          maxAttempts,
          locked: lockedUntil !== undefined,
          ...(lockedUntil === undefined ? {} : { lockedUntil }),
        },
      });
      throw new Error(`endpoint_pairing_code_mismatch: "${id}" attempts ${attempts}/${maxAttempts}`);
    }
    const paired = this.registry.update(
      id,
      (raw) => ({ ...raw, pairing: { state: 'paired', pairedAt: now } }),
      expectedHash ?? record.hash,
    );
    console.info(`[notifications] pairing_verified: endpoint=${id}`);
    this.emitAudit({ type: 'pairing_verified', endpointId: id });
    return paired;
  }
}
