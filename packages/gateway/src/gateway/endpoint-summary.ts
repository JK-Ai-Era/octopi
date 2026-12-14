/**
 * 通知端点公共投影（单源）：gateway accessor 与测试共用同一实现。
 *
 * 安全契约：绝不携带 codeHash/salt 等配对材料（明文码不落盘，材料也不出 API）；
 * 未认证读取可脱敏 `target`（收件人 PII，registry 0600 同一口径）。
 */

/**
 * 端点记录 → 公共投影。
 *
 * @param record - 端点文件记录（含乐观锁 hash）
 * @param opts - redactTarget：脱敏收件人（未认证读取用）
 * @returns 公共投影对象（无任何配对材料）
 */
export function projectEndpointSummary(
  record: { endpoint: Record<string, unknown>; hash: string },
  opts?: { redactTarget?: boolean },
): Record<string, unknown> {
  const e = record.endpoint;
  const pairing = e.pairing as Record<string, unknown> | undefined;
  const win = e.rateWindow as
    | { hourKey?: number; hourCount?: number; dayKey?: number; dayCount?: number }
    | undefined;
  const now = Date.now();
  // usage 按窗口 key 归一：过期窗口的计数不冒充"今日/本小时"
  const hourCount = win?.hourKey === Math.floor(now / 3_600_000) ? (win.hourCount ?? 0) : 0;
  const dayCount = win?.dayKey === Math.floor(now / 86_400_000) ? (win.dayCount ?? 0) : 0;
  return {
    id: e.id,
    name: e.name,
    channel: e.channel,
    target: opts?.redactTarget ? '' : e.target,
    template: e.template,
    enabled: e.enabled,
    rateLimit: e.rateLimit ?? null,
    pairing: {
      state: pairing?.state ?? 'unpaired',
      ...(typeof pairing?.expiresAt === 'number' ? { expiresAt: pairing.expiresAt } : {}),
      ...(typeof pairing?.lockedUntil === 'number' ? { lockedUntil: pairing.lockedUntil } : {}),
      ...(typeof pairing?.pairedAt === 'number' ? { pairedAt: pairing.pairedAt } : {}),
    },
    usage: { hourCount, dayCount },
    hash: record.hash,
    updatedAt: e.updatedAt,
  };
}
