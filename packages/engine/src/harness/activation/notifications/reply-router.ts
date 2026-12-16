/**
 * ReplyRouter — 入站回复归属裁决（arch/outbound-messaging.md §3 三层路由 + §5 端点策略）
 *
 * 纯函数、无 I/O。输入 = 关联结果 + 端点策略 + 发送者身份 + 挂起问题面 + 主权
 * 会话判定；输出 = 去向裁决。gateway 消费，顺序（确定性递减）：
 *
 *  1. **L1 锚点认领**：回复锚中出站 messageRef 且该消息挂着 pending question
 *     → 认领（`reply-anchor`）——await 的回复只进工具结果槽，**不受端点
 *     replyPolicy 收窄**（§4 注入面排序，恒可用）；但**身份口径照常生效**
 *     （§7：target-only 下非本人不得认领——收窄注入面不是放开身份闸）；
 *  2. **端点策略**（锚中出站记录时）：`inbox` → 落收件箱；`trigger` → 新 run；
 *     `resume-origin` → 沿 messageRef 唤醒**源头会话**续跑（`sentBySessionId`——
 *     不是回复到达时的"当前"会话；源头缺失 → 显式落收件箱 `no-origin-session`，
 *     不猜目标）；acceptReplyFrom=target-only 时非目标本人 → 收件箱标非本人
 *     （三种策略同一身份闸）；
 *  3. **显式锚点失配/歧义** → `unlinked` 进收件箱可见（§2/§7 红线：显式引用是
 *     确定性意图——失配不猜、不落 L2 透传、不落 L3 认领）；
 *  4. **L2 主权透传**：无锚点且本对话有主权会话 → 走既有消息流（继续聊）；
 *  5. **L3 唯一挂起**：无锚点、无主权会话、恰一个 pending **且发送者是问题
 *     归属对话的本人** → 认领并**必须**标注 `auto-attributed`（协议里唯一的
 *     推断，诚实留痕）；身份不符 = 普通消息如实透传，不冒充答案；
 *  6. 其余 → 透传（普通新消息，既有行为）。
 *
 * 红线：关联失败宁可 unlinked 可见（落收件箱），绝不启发式错路由。
 */

import type { ReplyCorrelation } from './reply-correlator.js';
import type { PendingQuestion } from './pending-questions.js';

// 单源（review L3）：回复策略联合只在 types.ts 定义一次，消费面 re-export——
// 存储/校验/路由三处不得各自手写字面量（值漂移即路由与存储口径分叉）
import type { EndpointReplyPolicy } from './types.js';
export type { EndpointReplyPolicy };
export type EndpointAcceptReplyFrom = 'target-only' | 'anyone';

/**
 * 主权活性窗（L2/L3 分界，§3「正在进行交互」的操作化）：会话最后一条消息落在此
 * 窗口内 = 用户正在聊（主权会话）；窗外视为对话空闲（L3 可认领）。5 分钟是
 * 协议语义常量；调用方可在路由输入侧自行按更紧/更松的判定覆盖 hasSovereignSession。
 */
export const SOVEREIGNTY_IDLE_MS = 5 * 60_000;

export interface ReplyRouteEndpoint {
  id: string;
  target: string;
  replyPolicy: EndpointReplyPolicy;
  acceptReplyFrom: EndpointAcceptReplyFrom;
}

export interface ReplyRouteSender {
  senderId: string;
  conversationId: string;
  /** 群聊标记（feishu chatType='group'；weixin 群消息在 adapter 已拒，恒 false） */
  isGroupChat?: boolean;
}

export interface ReplyRouteInput {
  correlation: ReplyCorrelation;
  /** 回复锚点（SPI ChannelReplyTo）：区分「显式锚点失配」与「无锚点」（review H1） */
  hint?: { messageId?: string; quotedText?: string };
  /** 关联命中时的出站端点（entry.endpointId 解析；端点缺失 = undefined） */
  endpoint?: ReplyRouteEndpoint;
  /** 关联命中的出站消息是否带 await 降级标记（review H2：降级=引用回复承诺进 inbox） */
  anchorAwaitDegraded?: boolean;
  /** 该 messageRef 对应的挂起问题（**任意状态**——first-wins 后续回复压制判定用；
   *  由调用方经 store.byMessageRef 解析传入） */
  anchorQuestion?: PendingQuestion;
  sender: ReplyRouteSender;
  /** 本对话的 pending 问题（单飞下至多一条） */
  pendingForConversation: PendingQuestion[];
  /** L2 判定：本对话有主权会话（正在聊的那个） */
  hasSovereignSession: boolean;
}

export type ReplyRouteDecision =
  | { kind: 'claim-pending'; questionId: string; via: 'reply-anchor' | 'auto-attributed' }
  | { kind: 'trigger-run'; messageRef: string; endpointId: string }
  | {
      kind: 'resume-origin';
      messageRef: string;
      endpointId: string;
      /** 源头会话（`OutboundLogEntry.sentBySessionId`，裁决时已确认非空） */
      originSessionId: string;
    }
  | {
      kind: 'inbox';
      reason:
        | 'policy-inbox'
        | 'non-target'
        | 'unlinked'
        | 'late-reply'
        | 'await-degraded'
        | 'no-origin-session'
        | 'endpoint-missing';
      attribution: 'target' | 'non-target';
    }
  | { kind: 'passthrough' };

/**
 * 身份口径判定（acceptReplyFrom 消费面，§5/§7）：
 * `target-only` 只认目标本人。本人 = senderId 与目标同值（weixin/邮件域），或
 * 回复落在目标会话且非群聊（feishu p2p 域：对话即本人）。群聊内 senderId≠目标
 * 的成员回复 = 非本人（§5：「群成员回复 → inbox 标非本人」）。
 *
 * @param sender - 发送者身份
 * @param target - 端点目标
 * @returns 是否目标本人
 */
export function isTargetSender(sender: ReplyRouteSender, target: string): boolean {
  const norm = (v: string): string => v.trim().toLowerCase();
  const t = norm(target);
  if (t === '') return false;
  if (norm(sender.senderId) === t) return true;
  return norm(sender.conversationId) === t && sender.isGroupChat !== true;
}

/**
 * 入站回复归属裁决（纯函数）。
 *
 * @param input - 裁决要素（见 {@link ReplyRouteInput}）
 * @returns 去向裁决（claim-pending / trigger-run / inbox / passthrough）
 */
export function routeInboundReply(input: ReplyRouteInput): ReplyRouteDecision {
  const { correlation, hint, endpoint, sender, pendingForConversation, hasSovereignSession, anchorQuestion, anchorAwaitDegraded } = input;
  // 显式锚点 = SPI 锚点键有实值（与关联器 hasAnchor 同判据）；空对象/纯空白不算
  const anchored =
    (hint?.messageId?.trim() ?? '') !== '' || (hint?.quotedText?.trim() ?? '') !== '';
  const ref = correlation.method !== 'unlinked' ? correlation.ref : undefined;

  if (anchored) {
    // 显式意图域：只在锚点内做认领/策略消费；失配如实 unlinked 进收件箱
    const target = endpoint?.target ?? correlation.entry?.conversationId ?? '';
    const attribution = attributionOf(sender, target);
    // 身份口径（§7）：acceptReplyFrom 缺省 = target-only；非本人不得认领、
    // 不得进 trigger run（§5：群成员回复 → inbox 标非本人）
    const policy = endpoint?.acceptReplyFrom ?? 'target-only';
    const identityOk = policy !== 'target-only' || attribution === 'target';

    if (ref !== undefined && ref !== '') {
      // L1 认领（§4 恒可用不受 replyPolicy 收窄）——但身份闸照常（review H2）
      const claimable = anchorQuestion?.status === 'pending' ? anchorQuestion : undefined;
      if (claimable && identityOk) {
        return { kind: 'claim-pending', questionId: claimable.questionId, via: 'reply-anchor' };
      }
      // 端点缺失先于身份判（无端点即无 acceptReplyFrom 可裁——如实报缺，不拿
      // 无目标的空比较冒充身份结论）
      if (!endpoint) return { kind: 'inbox', reason: 'endpoint-missing', attribution };
      // 身份是安全面：优先于 late-reply/await-degraded 的去向判定
      if (!identityOk) return { kind: 'inbox', reason: 'non-target', attribution };
      // first-wins 后续回复压制（§4「后续回复全进收件箱」）：该 messageRef 是
      //（或曾是）挂起问题且已 settled → 强制 inbox，**覆盖**端点策略（trigger
      // 不得起新 run——late-reply 是答案语义不是新对话）；await 降级消息的
      // 引用回复同理（review H2：降级=承诺进 inbox，标签兑现为机制）
      if (anchorQuestion !== undefined && anchorQuestion.status !== 'pending') {
        return { kind: 'inbox', reason: 'late-reply', attribution };
      }
      if (anchorAwaitDegraded === true) {
        return { kind: 'inbox', reason: 'await-degraded', attribution };
      }
      if (endpoint.replyPolicy === 'resume-origin') {
        // §5 resume-origin：沿 messageRef 唤醒**源头会话**续跑（不是"当前"）。
        // 源头缺失（job/test 发送没有发起会话）→ 显式 inbox 留痕，不猜目标——
        // 注入面最大的策略绝不落启发式
        const originSessionId = (correlation.entry?.sentBySessionId ?? '').trim();
        if (originSessionId === '') {
          return { kind: 'inbox', reason: 'no-origin-session', attribution };
        }
        return {
          kind: 'resume-origin',
          messageRef: ref,
          endpointId: endpoint.id,
          originSessionId,
        };
      }
      if (endpoint.replyPolicy === 'trigger') {
        return { kind: 'trigger-run', messageRef: ref, endpointId: endpoint.id };
      }
      return { kind: 'inbox', reason: 'policy-inbox', attribution };
    }
    // 显式锚点失配/歧义（review H1）：unlinked 进收件箱可见——不落 L2 透传
    //（不静默混进对话流）、不落 L3 认领（不猜成答案）
    return { kind: 'inbox', reason: 'unlinked', attribution };
  }

  // 无锚点：L2 主权会话透传（用户正在聊的对话流，不打断）
  if (hasSovereignSession) return { kind: 'passthrough' };
  // L3：协议里唯一的推断——恰一个挂起且对话空闲、**问题已发出**（messageRef
  // 已挂——review M1：register 与发送之间的占位窗口不得被答非所问地认领）、
  // 且发送者是问题归属对话的本人（身份口径照常生效，review H2）才归属；
  // 必须标注 auto-attributed
  const only = pendingForConversation.length === 1 ? pendingForConversation[0] : undefined;
  if (only && only.messageRef !== undefined && isTargetSender(sender, only.conversationId)) {
    return { kind: 'claim-pending', questionId: only.questionId, via: 'auto-attributed' };
  }
  return { kind: 'passthrough' };
}

function attributionOf(sender: ReplyRouteSender, target: string): 'target' | 'non-target' {
  return isTargetSender(sender, target) ? 'target' : 'non-target';
}
