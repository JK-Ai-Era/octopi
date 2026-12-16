/**
 * ReplyLog — 回复落账（arch/outbound-messaging.md §5：unlinked 可见收件箱）
 *
 * append-only JSONL（0600）：每条入站回复都留痕一条（claimed / triggered / resumed /
 * inbox 全量），disposition 区分去向。「宁可 unlinked 可见，不猜」的可见性
 * 面：关联失败的回复也在册，管理面与 read_replies 都能看到。
 */

import { closeSync, existsSync, mkdirSync, openSync, readFileSync, writeSync } from 'node:fs';
import { dirname } from 'node:path';
import { randomBytes } from 'node:crypto';
import type { ReplyCorrelationMethod } from './reply-correlator.js';
import { restrictToOwner } from '../../../file-mode.js';
import { tenantGateAllows } from '../../knowledge/tenant-gate.js';

/**
 * 生成回复记录引用（rep-*，不透明）。claim 记账需要「先生成后写两处」（挂起问题
 * 答案 + 落账），故单独导出——格式与 ReplyLog 落盘同源，不许第二处手搓。
 *
 * @returns 新引用
 */
export function newReplyRef(): string {
  return `rep-${randomBytes(8).toString('hex')}`;
}

/** 回复记录展示面（read_replies 工具与管理面 API 同源；路由 id 不出） */
export interface ReplyLogView {
  ref: string;
  at: number;
  channel: string;
  senderLabel?: string;
  /** 回复正文（redactContent 时为空串且 contentRedacted=true） */
  content: string;
  contentRedacted?: boolean;
  correlation: { method: ReplyCorrelationMethod; messageRef?: string };
  disposition: 'claimed' | 'triggered' | 'resumed' | 'inbox';
  attribution: 'target' | 'non-target';
  reason?: string;
}

/**
 * 回复记录 → 展示面（脱敏映射单源：senderId/conversationId 路由 id 恒不出）。
 *
 * @param entry - 落账记录
 * @param opts - `redactContent`：未认证管理面读取（正文/展示名不出）
 * @returns 展示面
 */
export function toReplyLogView(entry: ReplyLogEntry, opts?: { redactContent?: boolean }): ReplyLogView {
  // 脱敏 = 从同一 base 删字段（review M1：两分支手工重建会单边漂移——删比抄安全）
  const { senderLabel, content: _content, ...rest } = {
    ref: entry.ref,
    at: entry.at,
    channel: entry.channel,
    ...(entry.senderLabel ? { senderLabel: entry.senderLabel } : {}),
    content: entry.content,
    correlation: entry.correlation,
    disposition: entry.disposition,
    attribution: entry.attribution,
    ...(entry.reason ? { reason: entry.reason } : {}),
  };
  if (opts?.redactContent) {
    return { ...rest, content: '', contentRedacted: true };
  }
  return { ...rest, senderLabel, content: entry.content };
}

export interface ReplyLogEntry {
  /** 回复记录引用（rep-*，不透明；非消息 id） */
  ref: string;
  /** 落账时间（gateway 本地时钟） */
  at: number;
  channel: string;
  conversationId: string;
  senderId: string;
  /** 展示名（脱敏责任在调用方） */
  senderLabel?: string;
  /** 回复正文 */
  content: string;
  /** 回复锚点原样（adapter 提取；无锚点不带） */
  replyTo?: { messageId?: string; quotedText?: string };
  /** 关联结果（含未命中的 method 留痕） */
  correlation: { method: ReplyCorrelationMethod; messageRef?: string };
  /** 关联到的出站端点（关联未命中时无） */
  endpointId?: string;
  /** 去向：pending 认领 / trigger 新 run / resume 源头会话 / 收件箱 */
  disposition: 'claimed' | 'triggered' | 'resumed' | 'inbox';
  /** 身份口径（acceptReplyFrom 消费面） */
  attribution: 'target' | 'non-target';
  /** disposition=claimed 时的认领信息 */
  claim?: { questionId: string; via: 'reply-anchor' | 'auto-attributed' };
  /** disposition=inbox 时的可见原因（fail-visible 留痕）。历史条目可能带只写旧值
   *  `policy-not-implemented`（v0.150–v0.152）——读侧按字符串透传不校验（review L2） */
  reason?:
    | 'policy-inbox'
    | 'non-target'
    | 'unlinked'
    | 'late-reply'
    | 'await-degraded'
    | 'no-origin-session'
    | 'origin-load-failed'
    | 'tenant-mismatch'
    | 'endpoint-missing'
    | 'trigger-failed'
    | 'resume-failed';
  /** trigger run 的会话（disposition=triggered） */
  triggerSessionId?: string;
  /** resume run 的会话（disposition=resumed，源头会话） */
  resumeSessionId?: string;
  /** 归属租户（渠道 bot 归属锚；缺省视作 default——读侧 tenantGateAllows 统一裁决） */
  tenantId?: string;
}

export interface ReplyLogFilter {
  /** 关联到的出站 messageRef */
  ref?: string;
  endpointId?: string;
  channel?: string;
  /** 租户读闸（tenantGateAllows 同源语义：无租户行可见；仅限此租户 + default） */
  tenantId?: string;
  /** true = 连 claimed/triggered/resumed 一起列（默认只列 inbox 可拉取面） */
  includeConsumed?: boolean;
  since?: number;
  limit?: number;
}

export class ReplyLog {
  /**
   * @param filePath - 落盘路径（notifications/replies.jsonl；权限纪律与 OutboundLog
   *   同款：存量文件构造时 restrictToOwner 收紧、目录 0700）
   */
  constructor(private readonly filePath: string) {
    // 存量/被预创建的文件同样收紧（openSync 的 mode 只对新建生效；记录含私信正文
    // 与发送者 id，与端点文件同敏感度）。收紧失败 fail-loud（restrictToOwner 契约）
    if (existsSync(filePath)) {
      restrictToOwner(filePath, 'file');
    }
  }

  /**
   * 落账一条回复（ref/at 缺省自动生成；写失败如实抛——绝不静默丢回复）。
   *
   * @param entry - 回复记录（ref/at 可选覆盖——claim 记账需「先生成后写两处」同源）
   * @returns 落账后的完整记录
   */
  append(entry: Omit<ReplyLogEntry, 'ref' | 'at'> & Partial<Pick<ReplyLogEntry, 'ref' | 'at'>>): ReplyLogEntry {
    const record: ReplyLogEntry = {
      ...entry,
      ref: entry.ref ?? newReplyRef(),
      at: entry.at ?? Date.now(),
    };
    const dir = dirname(this.filePath);
    if (!existsSync(dir)) mkdirSync(dir, { recursive: true, mode: 0o700 });
    const fd = openSync(this.filePath, 'a', 0o600);
    try {
      writeSync(fd, `${JSON.stringify(record)}\n`);
    } finally {
      closeSync(fd);
    }
    return record;
  }

  /**
   * 列取回复记录（损坏行进 errors，不静默吞）。
   *
   * @param filter - 过滤（默认只列 disposition='inbox' 的可拉取面）
   * @returns 记录（新→旧）+ 损坏行错误
   */
  list(filter?: ReplyLogFilter): { entries: ReplyLogEntry[]; errors: string[] } {
    const errors: string[] = [];
    if (filter?.limit !== undefined && (!Number.isInteger(filter.limit) || filter.limit <= 0)) {
      throw new Error(`invalid_limit: ${String(filter.limit)}`);
    }
    if (!existsSync(this.filePath)) return { entries: [], errors };
    const entries: ReplyLogEntry[] = [];
    let lineNo = 0;
    for (const line of readFileSync(this.filePath, 'utf8').split('\n')) {
      lineNo += 1;
      if (line.trim() === '') continue;
      try {
        entries.push(JSON.parse(line) as ReplyLogEntry);
      } catch {
        // 只报行号不带行内容（review M1：损坏行前缀已含私信正文——错误文本本身
        // 是泄漏面）；行内容要查就去文件（0600）
        errors.push(`corrupt line ${lineNo} skipped`);
      }
    }
    const limit = filter?.limit ?? 50;
    const filtered = entries
      .filter((e) => (filter?.includeConsumed ? true : e.disposition === 'inbox'))
      .filter((e) => (filter?.ref === undefined ? true : e.correlation.messageRef === filter.ref))
      .filter((e) => (filter?.endpointId === undefined ? true : e.endpointId === filter.endpointId))
      .filter((e) => (filter?.channel === undefined ? true : e.channel === filter.channel))
      // 租户读闸（tenantGateAllows 单源：无租户行可见、平台租户全见、异租户拒）
      .filter((e) => (filter?.tenantId === undefined ? true : tenantGateAllows(e.tenantId, { tenantId: filter.tenantId })))
      .filter((e) => (filter?.since === undefined ? true : e.at >= filter.since));
    // 新→旧；同一毫秒并列按**后落账优先**（稳定排序保留文件序会让并列时旧条
    // 沉底反显——tiebreak 用文件序逆序，review 后钉正）
    const sorted = filtered
      .map((e, i) => ({ e, i }))
      .sort((a, b) => b.e.at - a.e.at || b.i - a.i)
      .slice(0, limit > 0 ? limit : 50)
      .map(({ e }) => e);
    return { entries: sorted, errors };
  }
}
