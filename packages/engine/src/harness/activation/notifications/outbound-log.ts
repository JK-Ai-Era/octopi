/**
 * OutboundLog — 出站消息记录（arch/outbound-messaging.md §1）
 *
 * 真源：`<OCTOPI_HOME>/notifications/outbound.jsonl`（append-only JSONL，单行一事件）。
 * 两个消费面：
 * ① **回复关联锚点**：messageRef（`ref`）是批 B replyTo 两级匹配的回锚面；
 * ② **发送历史**：管理面同源数据（时间/端点/结果/错误）。
 *
 * 安全红线：**配对码消息绝不进本记录**——明文码不落盘（EndpointPairing 同口径）；
 * 且配对消息不提供回复关联锚点，用户回复的码只走 `verifyPairing` 专属流，
 * 不会被消息回复关联（L1）误路由成普通回复。
 *
 * 落盘纪律：append-only 单行 JSON；写失败 fail-loud（发送已发生在真实世界，
 * 历史缺行必须显式可见，不静默吞）。
 */

import { appendFileSync, existsSync, mkdirSync, readFileSync } from 'node:fs';
import { dirname } from 'node:path';
import { randomUUID } from 'node:crypto';
import { restrictToOwner } from '../../../file-mode.js';

/** 发起来源（谁发的） */
export type OutboundKind =
  /** agent 工具 `send_message` */
  | 'tool'
  /** 定时任务结果通知（arch/jobs.md §4） */
  | 'job-notify'
  /** 管理面「测试发送」 */
  | 'test';

/** 出站记录单条（= messageRef 本体 + 发送历史语义） */
export interface OutboundLogEntry {
  /** 本地出站 id（回复关联锚点；工具返回的 messageRef） */
  ref: string;
  /** 通知端点 id */
  endpointId: string;
  /** 发起来源 */
  kind: OutboundKind;
  /** 渠道实例名（冗余自端点：端点删除后历史仍可读） */
  channel: string;
  /** 渠道语义地址（冗余自端点，同上） */
  conversationId: string;
  /** 发送内容（quotedText 关联的比对面；0600 目录下同端点 target 同级敏感度） */
  content: string;
  /** 出站附件审计（仅名称/类型/大小——不落绝对路径） */
  attachments?: Array<{ name: string; mime: string; sizeBytes: number; kind?: string }>;
  /** 发起会话（工具发送时；resume-origin/trigger 元数据来源） */
  sentBySessionId?: string;
  /** 发起定时任务（job-notify 时） */
  sentByTaskId?: string;
  /** provider 消息 id（adapter.send 回执 ChannelSendReceipt.providerMessageId 填充；
   *  provider 无 id 时缺省——回复关联 L1 的回锚面） */
  providerMessageId?: string;
  /** await 降级标记（arch/outbound-messaging.md §4）：此消息的 awaitReply 未挂起
   *（通道忙/单飞冲突）——其**引用回复承诺进 inbox**（路由层强制，覆盖端点策略） */
  awaitDegraded?: true;
  /** 请求原文（审计面：content 是实际送达内容——await 引导语等宿主尾注会拼进
   *  content；此处留模型原文，review M5「审计两全」） */
  requestedContent?: string;
  /** 发送时间（epoch ms） */
  sentAt: number;
  /** 发送结果 */
  status: 'sent' | 'failed';
  /** 失败原因（status=failed 时） */
  error?: string;
}

/**
 * 出站消息记录（append-only）。
 *
 * @param path - 记录文件路径（outbound.jsonl）
 */
export class OutboundLog {
  constructor(private readonly path: string) {
    // 存量文件同样收紧（appendFileSync 的 mode 只对新建生效；记录含明文消息内容，
    // 与端点文件同敏感度）。收紧失败 fail-loud（restrictToOwner 契约），不静默降级
    if (existsSync(path)) {
      restrictToOwner(path, 'file');
    }
  }

  /**
   * 追加一条出站记录。
   *
   * @param entry - 记录内容（ref/sentAt 缺省时生成）
   * @returns 补全 ref/sentAt 后的记录
   * @throws Error 落盘失败（fail-loud：发送历史缺行必须显式可见）
   */
  append(entry: Omit<OutboundLogEntry, 'ref' | 'sentAt'> & { ref?: string; sentAt?: number }): OutboundLogEntry {
    const full: OutboundLogEntry = {
      ...entry,
      ref: entry.ref ?? `msg-${randomUUID()}`,
      sentAt: entry.sentAt ?? Date.now(),
    };
    const dir = dirname(this.path);
    if (!existsSync(dir)) mkdirSync(dir, { recursive: true, mode: 0o700 });
    try {
      appendFileSync(this.path, `${JSON.stringify(full)}\n`, { mode: 0o600 });
    } catch (err) {
      throw new Error(
        `outbound_log_append_failed: ${this.path}: ${err instanceof Error ? err.message : String(err)}`,
      );
    }
    return full;
  }

  /**
   * 读出站记录（新→旧）。损坏行跳过并计数上抛为 errors（fail-loud 不静默吞行）。
   *
   * @param filter - 可选过滤（端点 id / ref / kind）
   * @returns 记录列表与损坏行错误
   */
  list(filter?: { endpointId?: string; ref?: string; kind?: OutboundKind }): {
    entries: OutboundLogEntry[];
    errors: Array<{ line: number; error: string }>;
  } {
    if (!existsSync(this.path)) return { entries: [], errors: [] };
    const entries: OutboundLogEntry[] = [];
    const errors: Array<{ line: number; error: string }> = [];
    const lines = readFileSync(this.path, 'utf8').split('\n');
    for (const [i, line] of lines.entries()) {
      if (line.trim() === '') continue;
      try {
        const parsed = JSON.parse(line) as OutboundLogEntry;
        if (
          (filter?.endpointId !== undefined && parsed.endpointId !== filter.endpointId) ||
          (filter?.ref !== undefined && parsed.ref !== filter.ref) ||
          (filter?.kind !== undefined && parsed.kind !== filter.kind)
        ) {
          continue;
        }
        entries.push(parsed);
      } catch (err) {
        errors.push({ line: i + 1, error: err instanceof Error ? err.message : String(err) });
      }
    }
    entries.reverse();
    return { entries, errors };
  }
}
