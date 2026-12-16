/**
 * 回复关联器（arch/outbound-messaging.md §2 两级匹配）——纯函数语义钉。
 * 确定性递减：message-id > quoted-text > conversation-window > unlinked。
 */
import { describe, expect, it } from 'vitest';
import {
  correlateReply,
  DEFAULT_REPLY_WINDOW_MS,
  type ReplyToHint,
} from '../packages/engine/src/harness/activation/notifications/reply-correlator.js';
import type { OutboundLogEntry } from '../packages/engine/src/harness/activation/notifications/outbound-log.js';
import type { ChannelReplyTo } from '../packages/engine/src/harness/extension/plugin-ecosystem/channel-types.js';

function entry(over: Partial<OutboundLogEntry>): OutboundLogEntry {
  return {
    ref: 'msg-a',
    endpointId: 'ep-1',
    kind: 'tool',
    channel: 'weixin',
    conversationId: 'user@im.wechat',
    content: '今晚 8 点开会',
    sentAt: 1_000,
    status: 'sent',
    ...over,
  };
}

const ctx = {
  channel: 'weixin',
  conversationId: 'user@im.wechat',
  at: 2_000,
};

describe('correlateReply — L1a message-id 直连', () => {
  it('providerMessageId 命中即回锚（跨会话引用也认——引用是显式意图）', () => {
    const e = entry({ ref: 'msg-1', providerMessageId: '18446744073709551615', conversationId: 'other-peer' });
    const got = correlateReply(ctx, { messageId: '18446744073709551615' }, [e]);
    expect(got).toEqual({ method: 'message-id', ref: 'msg-1', entry: e });
  });

  it('provider id 以渠道实例为命名域：异渠道同 id 不误配', () => {
    const e = entry({ ref: 'msg-1', channel: 'feishu', providerMessageId: 'om_x' });
    expect(correlateReply({ ...ctx, channel: 'weixin' }, { messageId: 'om_x' }, [e]).method).toBe('unlinked');
  });

  it('Message-ID 尖括号归一后同域（mailparser/nodemailer 括号形态 vs 裸 id）', () => {
    const e = entry({ ref: 'msg-1', providerMessageId: '<om-1@corp.com>' });
    expect(correlateReply(ctx, { messageId: 'om-1@corp.com' }, [e]).ref).toBe('msg-1');
    const bare = entry({ ref: 'msg-2', providerMessageId: 'om-2@corp.com' });
    expect(correlateReply(ctx, { messageId: '<om-2@corp.com>' }, [bare]).ref).toBe('msg-2');
  });

  it('多命中（id 碰撞）取最近一条；同一时刻并列 = unlinked 终止不落兜底', () => {
    const older = entry({ ref: 'msg-1', providerMessageId: 'om_x', sentAt: 500 });
    const newer = entry({ ref: 'msg-2', providerMessageId: 'om_x', sentAt: 1_500 });
    expect(correlateReply(ctx, { messageId: 'om_x' }, [older, newer]).ref).toBe('msg-2');
    // 并列在**异会话**（此前假绿：并列记录与 ctx 同会话，靠 L2 并列巧合通过），
    // 且同会话存在更新出站——若失配后错误落 L2 会返回 conversation-window；
    // 钉死：显式锚点并列 = unlinked 终止（review H1/L4）
    const tiedA = entry({ ref: 'msg-3', providerMessageId: 'om_y', sentAt: 1_000, conversationId: 'peer-a' });
    const tiedB = entry({ ref: 'msg-4', providerMessageId: 'om_y', sentAt: 1_000, conversationId: 'peer-b' });
    const newerSameConv = entry({ ref: 'msg-5', sentAt: 1_900 });
    expect(correlateReply(ctx, { messageId: 'om_y' }, [tiedA, tiedB, newerSameConv]).method).toBe('unlinked');
  });

  it('显式 id 锚点失配不落会话时间窗兜底（review H1：失配 = unlinked 可见）', () => {
    const unrelated = entry({ ref: 'msg-1', sentAt: 1_900 });
    expect(correlateReply(ctx, { messageId: 'om-miss' }, [unrelated]).method).toBe('unlinked');
  });

  it('id 直连不受时间窗限制（id 唯一性即确定性；窗口只约束弱匹配）', () => {
    const old = entry({ ref: 'msg-1', providerMessageId: 'om_x', sentAt: ctx.at - DEFAULT_REPLY_WINDOW_MS * 3 });
    expect(correlateReply(ctx, { messageId: 'om_x' }, [old]).ref).toBe('msg-1');
  });

  it('Message-ID 多值/嵌套括号形态不剥（如实比较，不畸形匹配，review L2）', () => {
    const e = entry({ ref: 'msg-1', providerMessageId: '<a@b>' });
    expect(correlateReply(ctx, { messageId: '<a@b> <c@d>' }, [e]).method).toBe('unlinked');
    expect(correlateReply(ctx, { messageId: '< a@b >' }, [e]).method).toBe('unlinked');
  });

  it('failed 记录从未送达、不可能被引用：不参与匹配', () => {
    const e = entry({ ref: 'msg-1', providerMessageId: 'om_x', status: 'failed' });
    expect(correlateReply(ctx, { messageId: 'om_x' }, [e]).method).toBe('unlinked');
  });
});

describe('correlateReply — L1b quoted-text 回锚', () => {
  it('内容包含匹配（容忍部分引用），同会话时间窗内最近一条优先', () => {
    const older = entry({ ref: 'msg-1', content: '今晚 8 点开会，请准备材料', sentAt: 500 });
    const newer = entry({ ref: 'msg-2', content: '今晚 8 点开会', sentAt: 1_500 });
    const got = correlateReply(ctx, { quotedText: '今晚 8 点开会' }, [older, newer]);
    expect(got).toEqual({ method: 'quoted-text', ref: 'msg-2', entry: newer });
  });

  it('空白差异不敏感（归一化比对）', () => {
    const e = entry({ ref: 'msg-1', content: '今晚  8 点\n开会' });
    expect(correlateReply(ctx, { quotedText: '今晚 8 点 开会' }, [e]).ref).toBe('msg-1');
  });

  it('同一时刻并列多条命中 = 歧义 unlinked，不猜', () => {
    const a = entry({ ref: 'msg-1', content: '好的', sentAt: 1_000 });
    const b = entry({ ref: 'msg-2', content: '好的', sentAt: 1_000 });
    expect(correlateReply(ctx, { quotedText: '好的' }, [a, b]).method).toBe('unlinked');
  });

  it('messageId 优先于 quotedText（确定性递减）', () => {
    const byId = entry({ ref: 'msg-1', providerMessageId: 'om_x', content: 'A', sentAt: 500 });
    const byText = entry({ ref: 'msg-2', content: 'A', sentAt: 1_500 });
    const got = correlateReply(ctx, { messageId: 'om_x', quotedText: 'A' }, [byId, byText]);
    expect(got.method).toBe('message-id');
    expect(got.ref).toBe('msg-1');
  });

  it('id 不中时 quotedText 兜底', () => {
    const byText = entry({ ref: 'msg-2', content: 'A', sentAt: 1_500 });
    const got = correlateReply(ctx, { messageId: 'om-miss', quotedText: 'A' }, [byText]);
    expect(got).toEqual({ method: 'quoted-text', ref: 'msg-2', entry: byText });
  });

  it('显式 quotedText 失配不落会话时间窗兜底（review H1）', () => {
    const unrelated = entry({ ref: 'msg-1', content: '完全无关的内容', sentAt: 1_900 });
    expect(correlateReply(ctx, { quotedText: '不存在的引用' }, [unrelated]).method).toBe('unlinked');
    // 纯空白引用 = 无锚点语义（等价 hint 空），走 L2 兜底
    expect(correlateReply(ctx, { quotedText: '   ' }, [unrelated]).method).toBe('conversation-window');
  });
});

describe('correlateReply — L2 会话时间窗兜底与 unlinked', () => {
  it('无锚点命中时同会话时间窗内最近一条兜底', () => {
    const older = entry({ ref: 'msg-1', sentAt: 500 });
    const newer = entry({ ref: 'msg-2', sentAt: 1_500 });
    const got = correlateReply(ctx, undefined, [older, newer]);
    expect(got).toEqual({ method: 'conversation-window', ref: 'msg-2', entry: newer });
  });

  it('时间窗外（默认 24h）不兜底——unlinked 如实', () => {
    const stale = entry({ ref: 'msg-1', sentAt: ctx.at - DEFAULT_REPLY_WINDOW_MS - 1 });
    expect(correlateReply(ctx, undefined, [stale]).method).toBe('unlinked');
    // opts.windowMs 可覆盖
    expect(correlateReply(ctx, undefined, [stale], { windowMs: DEFAULT_REPLY_WINDOW_MS * 2 }).ref).toBe('msg-1');
  });

  it('时间窗边界含等号（恰 24h 在窗内）；windowMs=0 只配同一时刻', () => {
    const edge = entry({ ref: 'msg-1', sentAt: ctx.at - DEFAULT_REPLY_WINDOW_MS });
    expect(correlateReply(ctx, undefined, [edge]).ref).toBe('msg-1');
    const instant = entry({ ref: 'msg-2', sentAt: ctx.at });
    expect(correlateReply(ctx, undefined, [instant], { windowMs: 0 }).ref).toBe('msg-2');
    const justBefore = entry({ ref: 'msg-3', sentAt: ctx.at - 1 });
    expect(correlateReply(ctx, undefined, [justBefore], { windowMs: 0 }).method).toBe('unlinked');
  });

  it('非法 windowMs（负数/非有限）fail-loud 不静默', () => {
    expect(() => correlateReply(ctx, undefined, [], { windowMs: -1 })).toThrow(/invalid_window_ms/);
    expect(() => correlateReply(ctx, undefined, [], { windowMs: Number.NaN })).toThrow(/invalid_window_ms/);
  });

  it('回复时间早于出站（时钟/乱序）不匹配', () => {
    const future = entry({ ref: 'msg-1', sentAt: ctx.at + 1 });
    expect(correlateReply(ctx, undefined, [future]).method).toBe('unlinked');
  });

  it('异会话记录不进时间窗兜底（wechat 会话边界）', () => {
    const other = entry({ ref: 'msg-1', conversationId: 'other-peer' });
    expect(correlateReply(ctx, undefined, [other]).method).toBe('unlinked');
  });

  it('空集/无锚点 = unlinked（hint 为空对象亦然）', () => {
    expect(correlateReply(ctx, undefined, []).method).toBe('unlinked');
    expect(correlateReply(ctx, {} as ReplyToHint, []).method).toBe('unlinked');
  });
});

// 形状钉（review L3）：ReplyToHint 与 SPI ChannelReplyTo 手抄同形——用 keyof 集合
// 双向包含断言防单边漂移（双向 extends 对全可选字段太松，抓不住新增字段；keyof 能）
//（零插件依赖是刻意的，编译期钉形状补诚实性）
type _KeysExact = keyof ReplyToHint extends keyof ChannelReplyTo
  ? keyof ChannelReplyTo extends keyof ReplyToHint
    ? true
    : never
  : never;
const _shapeCheck: _KeysExact = true;
void _shapeCheck;
