/**
 * EndpointService — 通知端点 CRUD + 配对授权状态机（arch/notification-endpoints.md §3.1）
 *
 * 配对码安全性质：
 * - 明文码只随 sendPairingCode 送达目标——不进返回值、不进 API 投影、不落盘、不进日志；
 * - scrypt 加盐存 hash；回填比对用 timingSafeEqual；
 * - 10 分钟过期（过期=重新发码，重发即换码）；连错 5 次锁 15 分钟；
 *   **锁定期内拒绝发码**（否则重发即重置计数，锁被绕过）；
 * - 改 channel/target = 作废重配（pairing 回 unpaired）；
 * - 发码失败回滚 pending（绝不留无人收到的码悬在盘上）。
 * 全部时长/阈值可配置（options），部署差异不落死常量。
 * 状态转换打审计日志行（无码材料）；结构化审计落 audit/ 随 HTTP 面（P1 步骤 3）接线。
 */

import { randomBytes, randomInt, scryptSync, timingSafeEqual } from 'node:crypto';
import { EndpointRegistry, type EndpointFileRecord } from './registry.js';
import { EndpointValidationError } from './types.js';
import type { NotificationEndpoint } from './types.js';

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
   * @param options - 配对状态机可调参数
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
   * 新建端点（配对初始态 unpaired；未配对不进发送选择器）
   *
   * @param input - 端点声明（不含 id/时间戳/配对态）
   * @returns 写入后的记录
   */
  create(input: {
    id: string;
    name: string;
    channel: string;
    target: string;
    template?: 'brief' | 'full';
    rateLimit?: { perHour?: number; perDay?: number };
    enabled?: boolean;
  }): EndpointFileRecord {
    return this.registry.create(input);
  }

  /**
   * 更新端点。改 channel/target = 作废重配（pairing 强制回 unpaired）。
   *
   * @param id - 端点 id
   * @param changes - 可改字段（name/channel/target/template/rateLimit/enabled）
   * @param expectedHash - 乐观锁
   * @returns 更新后的记录
   * @throws {import('./types.js').EndpointConflictError} 并发修改（检测到的）
   */
  update(
    id: string,
    changes: Partial<
      Pick<NotificationEndpoint, 'name' | 'channel' | 'target' | 'template' | 'rateLimit' | 'enabled'>
    >,
    expectedHash?: string,
  ): EndpointFileRecord {
    // 字段白名单是安全边界（review critical）：pairing / rateWindow / createdAt 等
    // 一律不可经更新面写入——未知键 fail-loud 拒绝，绝不静默忽略。
    const allowed = new Set(['name', 'channel', 'target', 'template', 'rateLimit', 'enabled']);
    for (const key of Object.keys(changes)) {
      if (!allowed.has(key)) {
        throw new EndpointValidationError(
          `update: field "${key}" is not updatable (allowed: ${[...allowed].join(', ')})`,
        );
      }
    }
    return this.registry.update(
      id,
      (raw) => {
        const next: Record<string, unknown> = { ...raw, ...changes };
        // 目标变了，旧配对不再证明控制权：作废重配
        if (next.channel !== raw.channel || next.target !== raw.target) {
          next.pairing = { state: 'unpaired' };
        }
        return next;
      },
      expectedHash,
    );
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
    const now = this.now();
    const current = record.endpoint.pairing;
    if (current.state === 'pending' && current.lockedUntil !== undefined && current.lockedUntil > now) {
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
      try {
        this.registry.update(id, (raw) => ({ ...raw, pairing: { state: 'unpaired' } }), updated.hash);
      } catch (rollbackErr) {
        console.warn(
          `[notifications] pairing rollback failed for "${id}" (left pending): ${rollbackErr instanceof Error ? rollbackErr.message : String(rollbackErr)}`,
        );
      }
      throw new Error(
        `endpoint_pairing_send_failed: "${id}" code not delivered (${err instanceof Error ? err.message : String(err)}); pairing rolled back — request a new code`,
      );
    }
    console.info(`[notifications] pairing_issued: endpoint=${id} target=${updated.endpoint.target} expiresAt=${expiresAt}`);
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
    const pairing = record.endpoint.pairing;
    if (pairing.state !== 'pending') {
      throw new Error(`endpoint_pairing_not_pending: "${id}" is ${pairing.state}`);
    }
    const now = this.now();
    if (pairing.lockedUntil !== undefined && pairing.lockedUntil > now) {
      throw new Error(
        `endpoint_pairing_locked: "${id}" locked until ${new Date(pairing.lockedUntil).toISOString()} (too many wrong codes)`,
      );
    }
    if (pairing.expiresAt <= now) {
      console.info(`[notifications] pairing_expired: endpoint=${id}`);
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
      throw new Error(`endpoint_pairing_code_mismatch: "${id}" attempts ${attempts}/${maxAttempts}`);
    }
    const paired = this.registry.update(
      id,
      (raw) => ({ ...raw, pairing: { state: 'paired', pairedAt: now } }),
      expectedHash ?? record.hash,
    );
    console.info(`[notifications] pairing_verified: endpoint=${id}`);
    return paired;
  }
}
