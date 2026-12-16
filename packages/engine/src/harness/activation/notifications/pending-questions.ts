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

/**
 * 对话键归一（单源）：忙判定/单飞/L3 匹配同一口径——大小写与两端空白不参与
 * 比较（review L1：邮件地址大小写、配置空白会导致静默失配）。
 *
 * @param conversationId - 原始会话 id
 * @returns 归一后的比较键
 */
export function normalizeConversationId(conversationId: string): string {
  return conversationId.trim().toLowerCase();
}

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
  /** 等待者（B-3 await 时序）：claim/release 时逐一唤醒；每 waiter 只 settle 一次 */
  private readonly waiters = new Map<string, Set<(result: PendingWaitResult) => void>>();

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
    this.pruneSettled();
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
    this.notify(questionId, { kind: 'answered', answer: q.answer });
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
    this.notify(questionId, reason === 'timeout' ? { kind: 'timeout' } : { kind: 'released', reason });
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
    const key = normalizeConversationId(conversationId);
    return [...this.questions.values()]
      .filter(
        (q) =>
          q.status === 'pending' &&
          q.channel === channel &&
          normalizeConversationId(q.conversationId) === key,
      )
      .sort((a, b) => b.askedAt - a.askedAt);
  }

  /**
   * 按出站 messageRef 找问题（**任意状态**——first-wins 后续回复的压制判定
   * 需要知道「这条消息曾是问题且已 settled」）。
   *
   * @param messageRef - 出站 messageRef
   * @returns 匹配问题（同 ref 多条时取最近）或 undefined
   */
  byMessageRef(messageRef: string): PendingQuestion | undefined {
    return [...this.questions.values()]
      .filter((q) => q.messageRef === messageRef)
      .sort((a, b) => b.askedAt - a.askedAt)[0];
  }

  /** 终态条目裁剪（review L3：answered/released 永不清理会单调增长）：
   *  只裁 settled 且超过保留窗的（晚到回复的 late-reply 判定要靠历史） */
  private pruneSettled(): void {
    const cutoff = Date.now() - 48 * 60 * 60_000;
    for (const [id, q] of this.questions) {
      if (q.status !== 'pending' && q.askedAt < cutoff) this.questions.delete(id);
    }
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

  /**
   * 回锚出站 messageRef（B-3 await：先占单飞后发送，ref 发送后才回填）。
   * 仅 pending 且未挂 ref 时生效。
   *
   * @param questionId - 目标问题
   * @param messageRef - 发问所依附的出站 messageRef
   * @returns 是否回填成功
   */
  attachMessageRef(questionId: string, messageRef: string): boolean {
    const q = this.questions.get(questionId);
    if (!q || q.status !== 'pending' || q.messageRef !== undefined) return false;
    q.messageRef = messageRef;
    return true;
  }

  /**
   * 等待答案/超时/释放（B-3 await 时序核心）。计时器在本方法内起（unref）；
   * 超时走 release('timeout')——状态翻转不留 pending 尸体，等待者同时被唤醒。
   *
   * @param questionId - 目标问题
   * @param timeoutMs - 超时毫秒（正有限数；入参闸在工具层）
   * @returns 等待结果（answered/timeout/released 三态）
   */
  waitFor(questionId: string, timeoutMs: number): Promise<PendingWaitResult> {
    // 入参防御（review L4）：共享 store 不托付安全给调用层——Infinity/NaN 会被
    // setTimeout 静默钳成立即超时，那是假语义
    if (!Number.isFinite(timeoutMs) || timeoutMs <= 0) {
      return Promise.reject(new Error(`invalid_timeout_ms: ${String(timeoutMs)}`));
    }
    const q = this.questions.get(questionId);
    if (!q) return Promise.resolve({ kind: 'released', reason: 'unknown_question' });
    if (q.status === 'answered') {
      // 防御（review L4）：answered 无 answer 不死等——如实 released
      return q.answer
        ? Promise.resolve({ kind: 'answered', answer: q.answer })
        : Promise.resolve({ kind: 'released', reason: 'answered_without_answer' });
    }
    if (q.status === 'released') {
      return Promise.resolve(
        q.releasedReason === 'timeout' ? { kind: 'timeout' } : { kind: 'released', reason: q.releasedReason ?? 'released' },
      );
    }
    return new Promise((resolve) => {
      const settle = (result: PendingWaitResult): void => {
        clearTimeout(timer);
        resolve(result);
      };
      const timer = setTimeout(() => {
        // 超时翻转状态并经 notify 唤醒；release 失败（已被先到回复认领）时
        // 认领的 notify 已经 settle 过——双 settle 被 waiters 一次性语义挡掉
        this.release(questionId, 'timeout');
      }, timeoutMs);
      timer.unref?.();
      let set = this.waiters.get(questionId);
      if (!set) {
        set = new Set();
        this.waiters.set(questionId, set);
      }
      set.add(settle);
    });
  }

  private notify(questionId: string, result: PendingWaitResult): void {
    const set = this.waiters.get(questionId);
    if (!set) return;
    this.waiters.delete(questionId);
    for (const settle of set) settle(result);
  }
}

/** await 等待结果（arch/outbound-messaging.md §4：超时显式、绝不假完成） */
export type PendingWaitResult =
  | { kind: 'answered'; answer: NonNullable<PendingQuestion['answer']> }
  | { kind: 'timeout' }
  | { kind: 'released'; reason: string };
