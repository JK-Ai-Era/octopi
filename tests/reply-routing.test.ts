/**
 * 批 B-2 回复路由与收件箱：ReplyLog / PendingQuestionStore / routeInboundReply
 * 纯函数语义钉（arch/outbound-messaging.md §3/§5）。
 */
import { mkdtempSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { ReplyLog } from '../packages/engine/src/harness/activation/notifications/reply-log.js';
import {
  PendingQuestionStore,
  PendingQuestionExistsError,
} from '../packages/engine/src/harness/activation/notifications/pending-questions.js';
import {
  isTargetSender,
  routeInboundReply,
  type ReplyRouteEndpoint,
  type ReplyRouteInput,
} from '../packages/engine/src/harness/activation/notifications/reply-router.js';
import type { ReplyCorrelation } from '../packages/engine/src/harness/activation/notifications/reply-correlator.js';

let dir: string;
beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), 'reply-log-'));
});
afterEach(() => {
  // tmp 目录清理纪律与 send-message-guard 对称（review L6：不留残留）
  rmSync(dir, { recursive: true, force: true });
});

const hit: ReplyCorrelation = { method: 'message-id', ref: 'msg-1' };
const miss: ReplyCorrelation = { method: 'unlinked' };
const ep: ReplyRouteEndpoint = {
  id: 'endpoint-1',
  target: 'user@im.wechat',
  replyPolicy: 'trigger',
  acceptReplyFrom: 'target-only',
};
const sender = { senderId: 'user@im.wechat', conversationId: 'user@im.wechat' };

function input(over: Partial<ReplyRouteInput>): ReplyRouteInput {
  const correlation = over.correlation ?? hit;
  return {
    correlation,
    // 显式锚点默认跟随关联结果（hit → 有锚点；miss → 无锚点）；H1 用例显式覆盖
    hint: correlation.method !== 'unlinked' ? { messageId: 'om-1' } : undefined,
    endpoint: ep,
    sender,
    pendingForConversation: [],
    hasSovereignSession: false,
    ...over,
  };
}

describe('ReplyLog', () => {
  it('落账与列取：默认只列 inbox，includeConsumed 显示全量；按 ref 过滤', () => {
    const log = new ReplyLog(join(dir, 'replies.jsonl'));
    const a = log.append({
      channel: 'weixin', conversationId: 'u', senderId: 'u', content: '好',
      correlation: { method: 'unlinked' }, disposition: 'inbox', attribution: 'target', reason: 'unlinked',
    });
    log.append({
      channel: 'weixin', conversationId: 'u', senderId: 'u', content: '收到',
      correlation: { method: 'message-id', messageRef: 'msg-9' }, endpointId: 'e1',
      disposition: 'claimed', attribution: 'target', claim: { questionId: 'q-1', via: 'reply-anchor' },
    });
    expect(log.list().entries.map((e) => e.ref)).toEqual([a.ref]);
    expect(log.list({ includeConsumed: true }).entries).toHaveLength(2);
    expect(log.list({ includeConsumed: true, ref: 'msg-9' }).entries[0]?.disposition).toBe('claimed');
  });

  it('损坏行如实进 errors 不静默吞；文件不存在 = 空', () => {
    const path = join(dir, 'replies.jsonl');
    writeFileSync(path, '{"ref":"rep-1","at":1,"disposition":"inbox"}\nnot-json\n', { mode: 0o600 });
    const log = new ReplyLog(path);
    const got = log.list({ includeConsumed: true });
    expect(got.entries.map((e) => e.ref)).toEqual(['rep-1']);
    expect(got.errors).toHaveLength(1);
    expect(new ReplyLog(join(dir, 'none.jsonl')).list().entries).toEqual([]);
  });

  it('落盘权限 0600（密钥同款纪律）', () => {
    const log = new ReplyLog(join(dir, 'replies.jsonl'));
    log.append({
      channel: 'c', conversationId: 'u', senderId: 'u', content: 'x',
      correlation: { method: 'unlinked' }, disposition: 'inbox', attribution: 'target', reason: 'unlinked',
    });
    expect(statSync(join(dir, 'replies.jsonl')).mode & 0o777).toBe(0o600);
  });

  it('ref 覆盖（review M3：claim 记账「先生成后写两处」的同源面）', () => {
    const log = new ReplyLog(join(dir, 'replies.jsonl'));
    const written = log.append({
      ref: 'rep-pre',
      channel: 'c', conversationId: 'u', senderId: 'u', content: 'x',
      correlation: { method: 'unlinked' }, disposition: 'claimed', attribution: 'target',
    });
    expect(written.ref).toBe('rep-pre');
    expect(log.list({ includeConsumed: true }).entries[0]?.ref).toBe('rep-pre');
  });

  it('limit 入参闸（review L1：非法 limit fail-loud 不静默回落）', () => {
    const log = new ReplyLog(join(dir, 'replies.jsonl'));
    expect(() => log.list({ limit: 0 })).toThrow(/invalid_limit/);
    expect(() => log.list({ limit: 1.5 })).toThrow(/invalid_limit/);
  });

  it('租户读闸（review H3）：异租户拒、无租户行可见（tenantGateAllows 同源语义）', () => {
    const log = new ReplyLog(join(dir, 'replies.jsonl'));
    log.append({
      channel: 'c', conversationId: 'u', senderId: 'u', content: '租户甲',
      correlation: { method: 'unlinked' }, disposition: 'inbox', attribution: 'target', reason: 'unlinked',
      tenantId: 'tenant-a',
    });
    log.append({
      channel: 'c', conversationId: 'u', senderId: 'u', content: '无租户',
      correlation: { method: 'unlinked' }, disposition: 'inbox', attribution: 'target', reason: 'unlinked',
    });
    const forA = log.list({ includeConsumed: true, tenantId: 'tenant-a' });
    expect(forA.entries.map((e) => e.content)).toEqual(['无租户', '租户甲']);
    const forB = log.list({ includeConsumed: true, tenantId: 'tenant-b' });
    expect(forB.entries.map((e) => e.content)).toEqual(['无租户']);
  });
});

describe('PendingQuestionStore', () => {
  it('单飞约束：同对话第二个登记显式抛 pending_question_exists', () => {
    const store = new PendingQuestionStore();
    const first = store.register({ channel: 'weixin', conversationId: 'u', messageRef: 'msg-1', prompt: '选哪个？' });
    expect(() =>
      store.register({ channel: 'weixin', conversationId: 'u', prompt: '再问一个' }),
    ).toThrow(PendingQuestionExistsError);
    // 异对话不受单飞限制
    expect(store.register({ channel: 'weixin', conversationId: 'v', prompt: 'x' }).questionId).toBeTruthy();
    expect(store.pendingFor('weixin', 'u').map((q) => q.questionId)).toEqual([first.questionId]);
  });

  it('first-wins 认领：仅 pending 可认领；二次认领返回 null（late-reply 语义）', () => {
    const store = new PendingQuestionStore();
    const q = store.register({ channel: 'c', conversationId: 'u', messageRef: 'msg-1', prompt: 'p' });
    const claimed = store.claim(q.questionId, { content: 'A', via: 'reply-anchor', replyRef: 'rep-1' });
    expect(claimed?.status).toBe('answered');
    expect(claimed?.answer?.via).toBe('reply-anchor');
    expect(store.claim(q.questionId, { content: 'B', via: 'auto-attributed', replyRef: 'rep-2' })).toBeNull();
  });

  it('release 仅对 pending 生效并留痕原因', () => {
    const store = new PendingQuestionStore();
    const q = store.register({ channel: 'c', conversationId: 'u', prompt: 'p' });
    expect(store.release(q.questionId, 'timeout')).toBe(true);
    expect(store.get(q.questionId)?.releasedReason).toBe('timeout');
    expect(store.release(q.questionId, 'again')).toBe(false);
    expect(store.claim(q.questionId, { content: 'x', via: 'reply-anchor', replyRef: 'r' })).toBeNull();
  });

  it('attachMessageRef：仅 pending 且未挂 ref 时回填（B-3 先占单飞后发送）', () => {
    const store = new PendingQuestionStore();
    const q = store.register({ channel: 'c', conversationId: 'u', prompt: 'p' });
    expect(store.attachMessageRef(q.questionId, 'msg-1')).toBe(true);
    expect(store.attachMessageRef(q.questionId, 'msg-2')).toBe(false); // 已挂不覆盖
    expect(store.get(q.questionId)?.messageRef).toBe('msg-1');
  });

  it('waitFor：认领唤醒 answered；超时翻转 timeout（不留 pending 尸体）', async () => {
    const store = new PendingQuestionStore();
    const q = store.register({ channel: 'c', conversationId: 'u', prompt: 'p' });
    const waiting = store.waitFor(q.questionId, 5_000);
    // 多 waiter 同唤（review M6）
    const waiting2 = store.waitFor(q.questionId, 5_000);
    store.claim(q.questionId, { content: 'A', via: 'reply-anchor', replyRef: 'r' });
    expect(await waiting).toMatchObject({ kind: 'answered', answer: { content: 'A' } });
    expect(await waiting2).toMatchObject({ kind: 'answered', answer: { content: 'A' } });
    // 超时路径（另一个问题，1ms 真等）
    const q2 = store.register({ channel: 'c', conversationId: 'v', prompt: 'p' });
    expect(await store.waitFor(q2.questionId, 1)).toEqual({ kind: 'timeout' });
    expect(store.get(q2.questionId)?.status).toBe('released');
    expect(store.get(q2.questionId)?.releasedReason).toBe('timeout');
  });

  it('waitFor 入参防御（review L4）：非法 timeoutMs fail-loud reject', async () => {
    const store = new PendingQuestionStore();
    const q = store.register({ channel: 'c', conversationId: 'u', prompt: 'p' });
    await expect(store.waitFor(q.questionId, Number.POSITIVE_INFINITY)).rejects.toThrow(/invalid_timeout_ms/);
    await expect(store.waitFor(q.questionId, 0)).rejects.toThrow(/invalid_timeout_ms/);
  });

  it('waitFor：release 唤醒 released；未知问题即回 released（不悬挂）', async () => {
    const store = new PendingQuestionStore();
    const q = store.register({ channel: 'c', conversationId: 'u', prompt: 'p' });
    const waiting = store.waitFor(q.questionId, 5_000);
    store.release(q.questionId, 'cancelled');
    expect(await waiting).toEqual({ kind: 'released', reason: 'cancelled' });
    expect(await store.waitFor('q-nope', 5_000)).toEqual({ kind: 'released', reason: 'unknown_question' });
  });
});

describe('routeInboundReply — 三层裁决', () => {
  it('L1：锚点认领 pending 优先于端点策略（await 注入面恒可用）', () => {
    const q = {
      questionId: 'q-1', channel: 'weixin', conversationId: 'u', messageRef: 'msg-1',
      askedAt: 1, prompt: 'p', status: 'pending' as const,
    };
    const decided = routeInboundReply(input({
      pendingForConversation: [q],
      anchorQuestion: q, // 调用方经 store.byMessageRef 解析（任意状态）
      endpoint: { ...ep, replyPolicy: 'inbox' }, // 即便 inbox 策略也不拦截认领
    }));
    expect(decided).toEqual({ kind: 'claim-pending', questionId: 'q-1', via: 'reply-anchor' });
  });

  it('first-wins 后续回复压制（§4）：问题已 settled → late-reply 强制 inbox，覆盖 trigger 策略', () => {
    const answered = {
      questionId: 'q-1', channel: 'weixin', conversationId: 'u', messageRef: 'msg-1',
      askedAt: 1, prompt: 'p', status: 'answered' as const,
      answer: { content: 'A', via: 'reply-anchor' as const, at: 2, replyRef: 'rep-1' },
    };
    const decided = routeInboundReply(input({ anchorQuestion: answered }));
    expect(decided).toEqual({ kind: 'inbox', reason: 'late-reply', attribution: 'target' });
  });

  it('await 降级压制（review H2 承诺兑现）：awaitDegraded 消息的引用回复强制 inbox', () => {
    const decided = routeInboundReply(input({ anchorAwaitDegraded: true }));
    expect(decided).toEqual({ kind: 'inbox', reason: 'await-degraded', attribution: 'target' });
  });

  it('端点策略：trigger 目标本人 → trigger-run；inbox 策略 → 收件箱', () => {
    expect(routeInboundReply(input({}))).toEqual({ kind: 'trigger-run', messageRef: 'msg-1', endpointId: 'endpoint-1' });
    const inb = routeInboundReply(input({ endpoint: { ...ep, replyPolicy: 'inbox' } }));
    expect(inb).toEqual({ kind: 'inbox', reason: 'policy-inbox', attribution: 'target' });
  });

  it('acceptReplyFrom=target-only：非目标本人（群成员）→ 收件箱标非本人；anyone 放行', () => {
    const member = { senderId: 'ou_member', conversationId: 'oc_group', isGroupChat: true };
    const decided = routeInboundReply(input({ sender: member }));
    expect(decided).toEqual({ kind: 'inbox', reason: 'non-target', attribution: 'non-target' });
    const anyone = routeInboundReply(input({ sender: member, endpoint: { ...ep, acceptReplyFrom: 'anyone' } }));
    expect(anyone.kind).toBe('trigger-run');
  });

  it('resume-origin（批 C）：目标本人引用回复 → 唤醒源头会话续跑（originSessionId 来自出站记录）', () => {
    const withOrigin: ReplyCorrelation = {
      ...hit,
      entry: {
        ref: 'msg-1', endpointId: 'endpoint-1', kind: 'tool', channel: 'weixin',
        conversationId: 'user@im.wechat', content: 'hi', sentBySessionId: 'sess-origin',
        sentAt: 1, status: 'sent',
      },
    };
    const decided = routeInboundReply(input({
      correlation: withOrigin,
      endpoint: { ...ep, replyPolicy: 'resume-origin' },
    }));
    expect(decided).toEqual({
      kind: 'resume-origin', messageRef: 'msg-1', endpointId: 'endpoint-1', originSessionId: 'sess-origin',
    });
  });

  it('resume-origin 源头缺失（job/test 发送无发起会话）→ 显式收件箱 no-origin-session（不猜目标）', () => {
    const noOrigin: ReplyCorrelation = {
      ...hit,
      entry: {
        ref: 'msg-1', endpointId: 'endpoint-1', kind: 'job-notify', channel: 'weixin',
        conversationId: 'user@im.wechat', content: 'hi', sentByTaskId: 'job-1',
        sentAt: 1, status: 'sent',
      },
    };
    const decided = routeInboundReply(input({
      correlation: noOrigin,
      endpoint: { ...ep, replyPolicy: 'resume-origin' },
    }));
    expect(decided).toEqual({ kind: 'inbox', reason: 'no-origin-session', attribution: 'target' });
  });

  it('resume-origin 压制序照常：认领优先，late-reply/await-degraded/非本人 覆盖策略（注入面最大更要严）', () => {
    const withOrigin: ReplyCorrelation = {
      ...hit,
      entry: {
        ref: 'msg-1', endpointId: 'endpoint-1', kind: 'tool', channel: 'weixin',
        conversationId: 'user@im.wechat', content: 'hi', sentBySessionId: 'sess-origin',
        sentAt: 1, status: 'sent',
      },
    };
    const resumeEp = { ...ep, replyPolicy: 'resume-origin' as const };
    // L1 认领优先于端点策略（await 回复进工具结果槽，恒可用）
    const pendingQ = {
      questionId: 'q-1', channel: 'weixin', conversationId: 'u', messageRef: 'msg-1',
      askedAt: 1, prompt: 'p', status: 'pending' as const,
    };
    expect(routeInboundReply(input({ correlation: withOrigin, endpoint: resumeEp, anchorQuestion: pendingQ })))
      .toEqual({ kind: 'claim-pending', questionId: 'q-1', via: 'reply-anchor' });
    // 问题已 settled → late-reply 强制 inbox（覆盖策略）
    const answered = {
      ...pendingQ, status: 'answered' as const,
      answer: { content: 'A', via: 'reply-anchor' as const, at: 2, replyRef: 'rep-1' },
    };
    expect(routeInboundReply(input({ correlation: withOrigin, endpoint: resumeEp, anchorQuestion: answered })))
      .toEqual({ kind: 'inbox', reason: 'late-reply', attribution: 'target' });
    // await 降级承诺 → 强制 inbox
    expect(routeInboundReply(input({ correlation: withOrigin, endpoint: resumeEp, anchorAwaitDegraded: true })))
      .toEqual({ kind: 'inbox', reason: 'await-degraded', attribution: 'target' });
    // 身份闸（target-only）：非目标本人不进源头会话
    const member = { senderId: 'ou_member', conversationId: 'oc_group', isGroupChat: true };
    expect(routeInboundReply(input({ correlation: withOrigin, endpoint: resumeEp, sender: member })))
      .toEqual({ kind: 'inbox', reason: 'non-target', attribution: 'non-target' });
  });

  it('resume-origin 身份面（review L6）：群聊 conversationId==target 不冒充本人；anyone 显式放行', () => {
    const withOrigin: ReplyCorrelation = {
      ...hit,
      entry: {
        ref: 'msg-1', endpointId: 'endpoint-1', kind: 'tool', channel: 'weixin',
        conversationId: 'user@im.wechat', content: 'hi', sentBySessionId: 'sess-origin',
        sentAt: 1, status: 'sent',
      },
    };
    const resumeEp = { ...ep, replyPolicy: 'resume-origin' as const };
    // 群聊护栏：conversationId 恰等于 target，但群内他人发言 → 非本人（不注入源头会话）
    const groupMember = { senderId: 'ou_member', conversationId: 'user@im.wechat', isGroupChat: true };
    expect(routeInboundReply(input({ correlation: withOrigin, endpoint: resumeEp, sender: groupMember })))
      .toEqual({ kind: 'inbox', reason: 'non-target', attribution: 'non-target' });
    // acceptReplyFrom=anyone 是端点显式配置才开的放行（缺省 target-only 不放大）
    expect(
      routeInboundReply(input({
        correlation: withOrigin,
        endpoint: { ...resumeEp, acceptReplyFrom: 'anyone' },
        sender: groupMember,
      })),
    ).toEqual({
      kind: 'resume-origin', messageRef: 'msg-1', endpointId: 'endpoint-1', originSessionId: 'sess-origin',
    });
  });

  it('锚点命中但端点缺失 → inbox 留痕 endpoint-missing（不猜去向）', () => {
    const decided = routeInboundReply(input({ endpoint: undefined }));
    expect(decided).toEqual({ kind: 'inbox', reason: 'endpoint-missing', attribution: 'non-target' });
  });

  it('L2：无锚点且主权会话活跃 → passthrough（不打断在聊的用户）', () => {
    const decided = routeInboundReply(input({
      correlation: miss,
      hasSovereignSession: true,
      pendingForConversation: [{
        questionId: 'q-1', channel: 'weixin', conversationId: 'u', messageRef: 'msg-1',
        askedAt: 1, prompt: 'p', status: 'pending' as const,
      }],
    }));
    expect(decided).toEqual({ kind: 'passthrough' });
  });

  it('L3：无锚点、无主权、恰一个挂起 → 认领并标 auto-attributed（协议唯一推断）', () => {
    const q = {
      questionId: 'q-9', channel: 'weixin', conversationId: 'user@im.wechat', messageRef: 'msg-1',
      askedAt: 1, prompt: 'p', status: 'pending' as const,
    };
    const decided = routeInboundReply(input({ correlation: miss, pendingForConversation: [q] }));
    expect(decided).toEqual({ kind: 'claim-pending', questionId: 'q-9', via: 'auto-attributed' });
  });

  it('L3 身份闸（review H2）：非问题归属对话本人不认领——如实透传不冒充答案', () => {
    const q = {
      questionId: 'q-9', channel: 'weixin', conversationId: 'user@im.wechat', messageRef: 'msg-1',
      askedAt: 1, prompt: 'p', status: 'pending' as const,
    };
    const decided = routeInboundReply(input({
      correlation: miss,
      sender: { senderId: 'member-1', conversationId: 'user@im.wechat', isGroupChat: true },
      pendingForConversation: [q],
    }));
    expect(decided).toEqual({ kind: 'passthrough' });
  });

  it('H1：显式锚点失配 = unlinked 进收件箱——不落 L2 透传、不落 L3 认领', () => {
    const q = {
      questionId: 'q-9', channel: 'weixin', conversationId: 'user@im.wechat', messageRef: 'msg-1',
      askedAt: 1, prompt: 'p', status: 'pending' as const,
    };
    // 失配 + 对话空闲 + 恰一个挂起——若落 L3 会被错认成答案；钉死 inbox/unlinked
    const decided = routeInboundReply(input({
      correlation: miss,
      hint: { quotedText: '被引文本' },
      pendingForConversation: [q],
    }));
    expect(decided).toEqual({ kind: 'inbox', reason: 'unlinked', attribution: 'target' });
  });

  it('H2：L1 认领也过身份闸——非目标本人不得认领挂起问题答案', () => {
    const q = {
      questionId: 'q-1', channel: 'weixin', conversationId: 'u', messageRef: 'msg-1',
      askedAt: 1, prompt: 'p', status: 'pending' as const,
    };
    const decided = routeInboundReply(input({
      pendingForConversation: [q],
      anchorQuestion: q,
      sender: { senderId: 'ou_member', conversationId: 'oc_group', isGroupChat: true },
    }));
    expect(decided).toEqual({ kind: 'inbox', reason: 'non-target', attribution: 'non-target' });
  });

  it('L3：占位窗口不认领（review M1）：messageRef 未挂=问题未发出，消息如实透传', () => {
    const q = {
      questionId: 'q-9', channel: 'weixin', conversationId: 'user@im.wechat', messageRef: undefined,
      askedAt: 1, prompt: 'p', status: 'pending' as const,
    };
    const decided = routeInboundReply(input({ correlation: miss, pendingForConversation: [q] }));
    expect(decided).toEqual({ kind: 'passthrough' });
  });

  it('无挂起/无主权/无锚点 → passthrough（普通新消息，既有行为）', () => {
    expect(routeInboundReply(input({ correlation: miss }))).toEqual({ kind: 'passthrough' });
    const two = [
      { questionId: 'q-1', channel: 'c', conversationId: 'u', askedAt: 1, prompt: 'p', status: 'pending' as const },
      { questionId: 'q-2', channel: 'c', conversationId: 'u', askedAt: 2, prompt: 'p', status: 'pending' as const },
    ];
    expect(routeInboundReply(input({ correlation: miss, pendingForConversation: two }))).toEqual({ kind: 'passthrough' });
  });
});

describe('isTargetSender（acceptReplyFrom 身份口径）', () => {
  it('senderId 同值（weixin/邮件域）= 本人；feishu p2p 对话即本人；群成员 = 非本人', () => {
    expect(isTargetSender(sender, 'user@im.wechat')).toBe(true);
    expect(isTargetSender({ senderId: 'ou_x', conversationId: 'oc_1' }, 'oc_1')).toBe(true);
    expect(isTargetSender({ senderId: 'ou_x', conversationId: 'oc_1', isGroupChat: true }, 'oc_1')).toBe(false);
    expect(isTargetSender({ senderId: 'ou_x', conversationId: 'oc_2' }, 'oc_1')).toBe(false);
    expect(isTargetSender(sender, '')).toBe(false);
  });
});
