/**
 * PendingQuestionStore — 挂起问题存储（arch/outbound-messaging.md §3/§4）
 *
 * 「发消息等答案」的共享存储面：B-2 立最小面（登记/first-wins 认领/释放 +
 * 单飞约束），B-3 的 `send_message(awaitReply)` 时序与 OP-RG-6 双传输在此
 * 之上消费。gateway 内存态（跨重启丢挂起属已知 give-up，B-3 超时面兜底）。
 *
 * 纪律：
 * - **单飞约束**：每 (channel, conversationId) 同时最多一个 pending——从根上
 *   消灭「这条回复答的是哪问」的多义性；第二个登记显式抛 `pending_question_exists`；
 * - **first-wins**：认领只成功一次，后续回复由调用方落 inbox（late-reply）；
 * - L3 auto-attributed 认领必须由调用方标注，本存储如实记录不猜。
 */

import { randomBytes } from 'node:crypto';

export interface PendingQuestion {
  /** 挂起问题引用（q-*，不透明） */
  questionId: string;
  channel: string;
  conversationId: string;
  /** 发问所依附的出站 messageRef（await 挂起时必有；回复锚点回锚面） */
  messageRef?: string;
  askedAt: number;
  /** 问题文本（归属留痕用；不进模型） */
  prompt: string;
  /** 发起方会话/run（B-3 唤醒目标） */
  sessionId?: string;
  runId?: string;
  status: 'pending' | 'answered' | 'released';
  answer?: { content: string; via: 'reply-anchor' | 'auto-attributed'; at: number; replyRef: string };
  releasedReason?: string;
}

export interface PendingQuestionInput {
  channel: string;
  conversationId: string;
  messageRef?: string;
  prompt: string;
  sessionId?: string;
  runId?: string;
}

export class PendingQuestionExistsError extends Error {
  constructor(readonly existingQuestionId: string) {
    super(`pending_question_exists: ${existingQuestionId}`);
    this.name = 'PendingQuestionExistsError';
  }
}

export class PendingQuestionStore {
  private readonly questions = new Map<string, PendingQuestion>();

  /**
   * 登记一个挂起问题（单飞约束：同对话已有 pending 即抛）。
   *
   * @param input - 挂起问题要素
   * @returns 登记后的挂起问题
   * @throws PendingQuestionExistsError 同对话已有 pending
   */
  register(input: PendingQuestionInput): PendingQuestion {
    const existing = this.pendingFor(input.channel, input.conversationId)[0];
    if (existing) throw new PendingQuestionExistsError(existing.questionId);
    const question: PendingQuestion = {
      questionId: `q-${randomBytes(8).toString('hex')}`,
      askedAt: Date.now(),
      ...input,
      status: 'pending',
    };
    this.questions.set(question.questionId, question);
    return question;
  }

  /**
   * first-wins 认领：仅 pending 可认领；已 answered/released 返回 null（调用方
   * 把后续回复落 inbox，late-reply 语义）。
   *
   * @param questionId - 目标问题
   * @param answer - 答案（正文 + 归属方式 + 回复记录引用）
   * @returns 认领后的问题；不可认领返回 null
   */
  claim(
    questionId: string,
    answer: { content: string; via: 'reply-anchor' | 'auto-attributed'; replyRef: string },
  ): PendingQuestion | null {
    const q = this.questions.get(questionId);
    if (!q || q.status !== 'pending') return null;
    q.status = 'answered';
    q.answer = { ...answer, at: Date.now() };
    return q;
  }

  /**
   * 释放挂起（超时/取消）；仅 pending 生效。
   *
   * @param questionId - 目标问题
   * @param reason - 释放原因（如实留痕）
   * @returns 是否释放成功
   */
  release(questionId: string, reason: string): boolean {
    const q = this.questions.get(questionId);
    if (!q || q.status !== 'pending') return false;
    q.status = 'released';
    q.releasedReason = reason;
    return true;
  }

  /**
   * 指定对话的 pending 列表（单飞下至多一条）。
   *
   * @param channel - 渠道实例
   * @param conversationId - 会话
   * @returns pending 问题（新→旧）
   */
  pendingFor(channel: string, conversationId: string): PendingQuestion[] {
    return [...this.questions.values()]
      .filter((q) => q.status === 'pending' && q.channel === channel && q.conversationId === conversationId)
      .sort((a, b) => b.askedAt - a.askedAt);
  }

  /**
   * 按 id 取问题（任意状态）。
   *
   * @param questionId - 问题引用
   * @returns 问题或 undefined
   */
  get(questionId: string): PendingQuestion | undefined {
    return this.questions.get(questionId);
  }

  /**
   * 全量 pending（管理面/诊断）。
   *
   * @returns 所有 pending 问题（新→旧）
   */
  listPending(): PendingQuestion[] {
    return [...this.questions.values()]
      .filter((q) => q.status === 'pending')
      .sort((a, b) => b.askedAt - a.askedAt);
  }
}
