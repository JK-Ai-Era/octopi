/**
 * P5c — Plugin Channel: WeChat ClawBot (iLink Bot API) real plugin.
 *
 * The committed suite drives the real plugin code over an injected fetch
 * transport — no network, no WeChat account. The live pairing/traffic test is
 * exercised separately against a real WeChat account.
 *
 * Semantics under test (pairing redesign): start() is dormant when unpaired —
 * pairing is an on-demand interaction via the management surface (WebUI Pair button), never a
 * startup blocker or a request storm.
 */
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { mkdtempSync, rmSync, readFileSync, writeFileSync, existsSync, mkdirSync } from 'node:fs';
import { join, dirname } from 'node:path';
import { tmpdir } from 'node:os';
import { fileURLToPath } from 'node:url';
import { PluginManager } from '@octopi-agent/engine/harness/extension/plugin-ecosystem/plugins/manager.js';
import weixinPlugin, {
  createWeixinChannelAdapter,
  encodeClientVersion,
  isTrustedHost,
  makeWechatUin,
  migrateLegacyState,
  migrateSingleInstanceState,
  parseOptions,
  toChannelMessage,
  queryPairingState,
  normalizeRecentConversations,
  rememberConversationIn,
  parseJsonPreservingIds,
} from '../plugins/weixin/index.mjs';
import { expectRestrictedToOwner } from './helpers/file-mode.js';

const PLUGINS_SRC_DIR = fileURLToPath(new URL('../plugins', import.meta.url));

let root: string;

beforeEach(() => {
  root = mkdtempSync(join(tmpdir(), 'octopi-weixin-'));
});

afterEach(() => {
  rmSync(root, { recursive: true, force: true });
});

/** Fake transport: records calls; responses come from a scripted handler. */
function fakeTransport() {
  const calls: Array<{ url: string; method: string; body?: Record<string, unknown>; headers: Record<string, string> }> = [];
  let handler: (url: string, init: { method?: string; body?: string; headers?: Record<string, string> }) => Record<string, unknown> | string | Promise<Record<string, unknown> | string> =
    () => ({ ret: 0 });
  const fetchImpl = async (url: string, init: { method?: string; body?: string; headers?: Record<string, string> } = {}) => {
    calls.push({
      url,
      method: init.method ?? 'GET',
      body: init.body ? JSON.parse(init.body) : undefined,
      headers: init.headers ?? {},
    });
    const out = await handler(url, init);
    return {
      ok: true,
      json: async () => (typeof out === 'string' ? JSON.parse(out) : out),
      // 原文返回：uint64 id 测试用（对象中转会先把大数失真——保真解析测的就是原文）
      text: async () => (typeof out === 'string' ? out : JSON.stringify(out)),
    };
  };
  return {
    fetch: fetchImpl as unknown as typeof globalThis.fetch,
    calls,
    on(h: typeof handler) { handler = h; },
  };
}

const silentLogger = { log() {}, error() {} };
const fastDeps = (t: ReturnType<typeof fakeTransport>) => ({
  fetch: t.fetch,
  logger: silentLogger,
  sleep: () => new Promise<void>((r) => setImmediate(r)),
  randomId: () => 'rid-1',
});
const ctxFor = (statePath: string, options: Record<string, unknown> = {}) => ({
  channelName: 'weixin',
  apiKey: '',
  options: { statePath, ...options },
});
const BASEURL = 'https://im-bot.weixin.qq.com';

function inboundMessage(over: Record<string, unknown> = {}): Record<string, unknown> {
  return {
    seq: 1,
    message_id: 1001,
    from_user_id: 'user@im.wechat',
    to_user_id: 'bot@im.bot',
    client_id: 'c-1',
    create_time_ms: 1700000000000,
    session_id: 'sess-1',
    message_type: 1,
    message_state: 0,
    context_token: 'ctx-secret-1',
    item_list: [{ type: 1, text_item: { text: 'hello' } }],
    ...over,
  };
}

async function flush() {
  for (let i = 0; i < 20; i += 1) await new Promise((r) => setTimeout(r, 1));
}

// ─────────────────────────────────────────────────────────────
// 1. helpers / options
// ─────────────────────────────────────────────────────────────

describe('weixin plugin — helpers and options', () => {
  it('encodeClientVersion / makeWechatUin / isTrustedHost', () => {
    expect(encodeClientVersion('2.4.6')).toBe(132102);
    expect(makeWechatUin()).toMatch(/^[A-Za-z0-9+/=]+$/);
    expect(isTrustedHost('https://im-bot.weixin.qq.com/base')).toBe(true);
    expect(isTrustedHost('https://weixin.qq.com')).toBe(true);
    expect(isTrustedHost('http://im-bot.weixin.qq.com')).toBe(false);
    expect(isTrustedHost('https://evil.example.com')).toBe(false);
    expect(isTrustedHost('https://weixin.qq.com.evil.com')).toBe(false);
  });

  it('parseOptions fails loud on unknown/malformed options', () => {
    expect(() => parseOptions({ mystery: 1 })).toThrow(/unknown option/);
    expect(() => parseOptions({ statePath: '' })).toThrow(/statePath/);
    expect(() => parseOptions({ verifyCode: 'abc' })).toThrow(/numeric/);
    expect(() => parseOptions({ loginTimeoutMs: -1 })).toThrow(/positive/);
    // allowHosts may widen trust (any host name); https is enforced at use time.
    expect(parseOptions({ allowHosts: ['extra.example.com'] }).allowHosts).toEqual(['extra.example.com']);
    expect(() => parseOptions({ allowHosts: [''] })).toThrow(/non-empty/);
  });

  it('parseOptions defaults statePath under OCTOPI_HOME and validates allowHosts', () => {
    const opts = parseOptions({});
    expect(opts.statePath.endsWith('weixin-clawbot-state.json')).toBe(true);
    expect(opts.loginTimeoutMs).toBe(300000);
    expect(parseOptions({ allowHosts: ['extra.weixin.qq.com'] }).allowHosts).toEqual(['extra.weixin.qq.com']);
  });
});

// ─────────────────────────────────────────────────────────────
// 2. message mapping (context_token never exposed)
// ─────────────────────────────────────────────────────────────

describe('weixin plugin — uint64 id 保真解析', () => {
  it('message_id/msg_id/svr_id 裸数值引号化为字符串（>2^53 不失真）', () => {
    const parsed = parseJsonPreservingIds('{"ret":0,"message_id":18446744073709551615,"msg_id":9007199254740993,"other":123}');
    expect(parsed).toEqual({
      ret: 0,
      message_id: '18446744073709551615',
      msg_id: '9007199254740993',
      other: 123, // 非 id 键不改（数值语义保持）
    });
  });

  it('字符串边界感知：正文里的伪键不被误改，已引号化的 id 原样', () => {
    const parsed = parseJsonPreservingIds(
      '{"text_item":{"text":"say \\"message_id\\":123"},"svr_id":"v1:abc","nested":{"svr_id":42}}',
    );
    expect(parsed).toEqual({
      text_item: { text: 'say "message_id":123' },
      svr_id: 'v1:abc', // 字符串形态（v1:…）不触碰
      nested: { svr_id: '42' }, // 嵌套同名键同样保真
    });
  });

  it('转义引号不扰乱扫描', () => {
    const parsed = parseJsonPreservingIds('{"a":"he said \\"svr_id\\":7 ok","svr_id":7}');
    expect(parsed).toEqual({ a: 'he said "svr_id":7 ok', svr_id: '7' });
  });

  it('浮点/指数形态值不截断（fail-safe 保留数值，绝不产出坏 JSON）', () => {
    const parsed = parseJsonPreservingIds('{"svr_id":42.5,"msg_id":4e3}');
    expect(parsed).toEqual({ svr_id: 42.5, msg_id: 4000 });
  });

  it('前导零非法 JSON 形态不静默修复——留给 JSON.parse 如实失败（review L1）', () => {
    expect(() => parseJsonPreservingIds('{"svr_id":0123}')).toThrow();
  });
});

describe('weixin plugin — message mapping', () => {
  it('maps text messages and keeps context_token inside the adapter store', () => {
    const store = new Map<string, string>();
    const mapped = toChannelMessage('weixin', inboundMessage({ item_list: [{ type: 1, text_item: { text: 'line1' } }, { type: 1, text_item: { text: 'line2' } }] }), store);
    expect(mapped).toEqual({
      id: '1001',
      channel: 'weixin',
      senderId: 'user@im.wechat',
      content: 'line1\nline2',
      conversationId: 'user@im.wechat',
      timestamp: 1700000000000,
      metadata: { sessionId: 'sess-1' },
    });
    expect(store.get('1001')).toBe('ctx-secret-1');
    expect(JSON.stringify(mapped)).not.toContain('ctx-secret-1');
  });

  it('ignores the bot own messages (loop guard) and media-only content', () => {
    const store = new Map<string, string>();
    expect(toChannelMessage('weixin', inboundMessage({ message_type: 2 }), store)).toBeNull();
    expect(toChannelMessage('weixin', inboundMessage({ item_list: [{ type: 2, image_item: { media: {} } }] }), store)).toBeNull();
    expect(toChannelMessage('weixin', inboundMessage({ item_list: [] }), store)).toBeNull();
  });

  it('skips group messages explicitly (reply target unverified, review #23)', () => {
    const store = new Map<string, string>();
    expect(toChannelMessage('weixin', inboundMessage({ group_id: 'g@im.group' }), store)).toBeNull();
  });

  it('extracts the reply anchor from item ref_msg (svr_id wins; text fallback; give-up on fragment-only)', () => {
    const store = new Map<string, string>();
    // id 直连锚点：svr_id = 被引消息 message_id（收发均可）
    const byId = toChannelMessage('weixin', inboundMessage({
      item_list: [{ type: 1, text_item: { text: '好的' }, ref_msg: { svr_id: '18446744073709551615' } }],
    }), store);
    expect(byId?.replyTo).toEqual({ messageId: '18446744073709551615' });
    // message_item.msg_id 兜底 + 被引全文 → quotedText（两个社区形状都收）
    const both = toChannelMessage('weixin', inboundMessage({
      item_list: [{
        type: 1,
        text_item: { text: '收到' },
        ref_msg: { message_item: { type: 1, msg_id: '1001', text_item: { text: '今晚 8 点开会' } } },
      }],
    }), store);
    expect(both?.replyTo).toEqual({ messageId: '1001', quotedText: '今晚 8 点开会' });
    // svr_id 优先于 message_item.msg_id（协议：wins when both are present）
    const win = toChannelMessage('weixin', inboundMessage({
      item_list: [{ type: 1, text_item: { text: 'x' }, ref_msg: { svr_id: 2002, message_item: { msg_id: 1001 } } }],
    }), store);
    expect(win?.replyTo?.messageId).toBe('2002');
    // 平铺 text 形状（weilink RefMessage）
    const flat = toChannelMessage('weixin', inboundMessage({
      item_list: [{ type: 1, text_item: { text: 'x' }, ref_msg: { text: '旧形状文本' } }],
    }), store);
    expect(flat?.replyTo).toEqual({ quotedText: '旧形状文本' });
    // 仅片段（partial_text）不重建——无 id 无全文时如实无锚点，关联器走 unlinked 不猜
    const frag = toChannelMessage('weixin', inboundMessage({
      item_list: [{ type: 1, text_item: { text: 'x' }, ref_msg: { partial_text: { start: '今', end: '会' } } }],
    }), store);
    expect(frag?.replyTo).toBeUndefined();
    // svr_id 为空串/0 = 缺省占位，回落 message_item.msg_id（review M3：`??` 不挡空串）
    const fallback = toChannelMessage('weixin', inboundMessage({
      item_list: [{ type: 1, text_item: { text: 'x' }, ref_msg: { svr_id: '', message_item: { msg_id: '1001' } } }],
    }), store);
    expect(fallback?.replyTo?.messageId).toBe('1001');
    const zeroFallback = toChannelMessage('weixin', inboundMessage({
      item_list: [{ type: 1, text_item: { text: 'x' }, ref_msg: { svr_id: 0, message_item: { msg_id: 42 } } }],
    }), store);
    expect(zeroFallback?.replyTo?.messageId).toBe('42');
    // 无引用 = 无 replyTo（绝不猜测性填充）
    const plain = toChannelMessage('weixin', inboundMessage({}), store);
    expect(plain?.replyTo).toBeUndefined();
  });
});

// ─────────────────────────────────────────────────────────────
// 3. dormant start + on-demand pairing (pairing redesign)
// ─────────────────────────────────────────────────────────────

describe('weixin plugin — dormant start and on-demand pairing', () => {
  const statePath = () => join(root, 'state.json');

  it('start is dormant when unpaired — no network calls, send says to pair', async () => {
    const t = fakeTransport();
    const adapter = createWeixinChannelAdapter(ctxFor(statePath()), fastDeps(t));
    await adapter.start(async () => {});
    expect(t.calls).toHaveLength(0);
    await expect(adapter.send({ channel: 'weixin', conversationId: 'u', content: 'x' })).rejects.toThrow(/not paired/);
    await adapter.stop(); // must not crash on a null session (regression)
  });

  it('status() reports dormant when unpaired and running after pairing', async () => {
    const t = fakeTransport();
    const adapter = createWeixinChannelAdapter(ctxFor(statePath()), fastDeps(t));
    expect(adapter.status()).toEqual({ state: 'dormant', detail: 'not started' });
    await adapter.start(async () => {});
    expect(adapter.status()).toEqual({ state: 'dormant', detail: 'not paired — pair from the WebUI (Integrations → weixin instance → Pair)' });
    t.on((url) => {
      if (url.includes('get_bot_qrcode')) return { ret: 0, qrcode: 'qr-1', qrcode_img_content: 'QRDATA' };
      if (url.includes('get_qrcode_status')) return { ret: 0, status: 'confirmed', bot_token: 'tok-1', baseurl: BASEURL, ilink_bot_id: 'b1', ilink_user_id: 'u1' };
      return { ret: 0 };
    });
    await adapter.pair();
    await adapter.pairingPromise;
    expect(adapter.status().state).toBe('running');
    await adapter.stop();
    expect(adapter.status()).toEqual({ state: 'dormant', detail: 'not started' });
  });

  it('status() reports degraded with the poll error while backing off', async () => {
    const t = fakeTransport();
    let polls = 0;
    t.on((url) => {
      if (url.includes('get_bot_qrcode')) return { ret: 0, qrcode: 'qr-1', qrcode_img_content: 'QRDATA' };
      if (url.includes('get_qrcode_status')) return { ret: 0, status: 'confirmed', bot_token: 'tok-1', baseurl: BASEURL, ilink_bot_id: 'b1', ilink_user_id: 'u1' };
      if (url.includes('getupdates')) {
        polls += 1;
        throw new Error('ECONNRESET');
      }
      return { ret: 0 };
    });
    const adapter = createWeixinChannelAdapter(ctxFor(statePath()), fastDeps(t));
    await adapter.start(async () => {});
    await adapter.pair();
    await adapter.pairingPromise;
    // Let at least one failing poll tick happen, then the loop backs off.
    await new Promise((r) => setTimeout(r, 20));
    expect(polls).toBeGreaterThan(0);
    const s = adapter.status();
    expect(s.state).toBe('degraded');
    expect(s.detail).toContain('ECONNRESET');
    await adapter.stop();
  });

  it('pair() returns a QR immediately and activates polling after confirmation', async () => {
    const t = fakeTransport();
    t.on((url) => {
      if (url.includes('get_bot_qrcode')) return { ret: 0, qrcode: 'qr-1', qrcode_img_content: 'QRDATA' };
      if (url.includes('get_qrcode_status')) return { ret: 0, status: 'confirmed', bot_token: 'tok-1', baseurl: BASEURL, ilink_bot_id: 'b1', ilink_user_id: 'u1' };
      return { ret: 0 };
    });
    const adapter = createWeixinChannelAdapter(ctxFor(statePath()), fastDeps(t)) as ReturnType<typeof createWeixinChannelAdapter> & { pairingPromise: Promise<void> | null };
    await adapter.start(async () => {});
    const result = await adapter.pair();
    expect(result.status).toBe('awaiting_scan');
    expect(result.qrContent).toBe('QRDATA');
    await adapter.pairingPromise;
    expect(JSON.parse(readFileSync(statePath(), 'utf8'))).toMatchObject({ bot_token: 'tok-1', baseurl: BASEURL });
    expect(t.calls.some((c) => c.url.includes('notifystart'))).toBe(true);
    await adapter.stop();
  });

  it('pair() guards concurrency and reports already_paired', async () => {
    const t = fakeTransport();
    let statusCalls = 0;
    t.on((url) => {
      if (url.includes('get_bot_qrcode')) return { ret: 0, qrcode: 'qr-1', qrcode_img_content: 'QRDATA' };
      if (url.includes('get_qrcode_status')) {
        statusCalls += 1;
        return { ret: 0, status: statusCalls === 1 ? 'confirmed' : 'wait', ...(statusCalls === 1 ? { bot_token: 'tok-1', baseurl: BASEURL } : {}) };
      }
      return { ret: 0 };
    });
    const adapter = createWeixinChannelAdapter(ctxFor(statePath()), fastDeps(t)) as ReturnType<typeof createWeixinChannelAdapter> & { pairingPromise: Promise<void> | null };
    await adapter.start(async () => {});
    const first = await adapter.pair();
    expect(first.status).toBe('awaiting_scan');
    const second = await adapter.pair();
    expect(second.status).toBe('pairing_in_progress');
    await adapter.pairingPromise;
    const third = await adapter.pair();
    expect(third.status).toBe('already_paired');
    await adapter.stop();
  });

  it('pair() claims its guard synchronously (parallel calls never double-pair)', async () => {
    const t = fakeTransport();
    t.on((url) => {
      if (url.includes('get_bot_qrcode')) return { ret: 0, qrcode: 'qr-1', qrcode_img_content: 'QRDATA' };
      return { ret: 0, status: 'confirmed', bot_token: 'tok-1', baseurl: 'https://im-bot.weixin.qq.com' };
    });
    const adapter = createWeixinChannelAdapter(ctxFor(statePath()), fastDeps(t)) as ReturnType<typeof createWeixinChannelAdapter> & { pairingPromise: Promise<void> | null };
    await adapter.start(async () => {});
    // Parallel invocation — the race the guard must win (review #1).
    const [a, b] = await Promise.all([adapter.pair(), adapter.pair()]);
    const statuses = [a.status, b.status].sort();
    expect(statuses).toEqual(['awaiting_scan', 'pairing_in_progress']);
    // Exactly one QR was fetched — no duplicate pairers/poll loops.
    expect(t.calls.filter((c) => c.url.includes('get_bot_qrcode'))).toHaveLength(1);
    await adapter.pairingPromise;
    await adapter.stop();
  });

  it('login() gives up after 5 expired QR codes and goes dormant (storm guard)', async () => {
    writeFileSync(statePath(), JSON.stringify({ bot_token: 'tok-old', baseurl: BASEURL, get_updates_buf: '' }));
    const t = fakeTransport();
    let qrCount = 0;
    let polls = 0;
    t.on((url) => {
      if (url.includes('getupdates')) { polls += 1; return { ret: 0, errcode: -14, errmsg: 'expired' }; }
      if (url.includes('get_bot_qrcode')) { qrCount += 1; return { ret: 0, qrcode: `qr-${qrCount}`, qrcode_img_content: 'QR' }; }
      if (url.includes('get_qrcode_status')) return { ret: 0, status: 'expired' };
      return { ret: 0 };
    });
    const errLog: string[] = [];
    const adapter = createWeixinChannelAdapter(ctxFor(statePath(), { loginTimeoutMs: 60_000 }), {
      ...fastDeps(t),
      logger: { log() {}, error(...a: unknown[]) { errLog.push(String(a[0])); } },
      sleep: () => new Promise<void>((r) => setImmediate(r)),
    });
    await adapter.start(async () => {});
    await flush();
    await adapter.stop();
    // login ran, hit the 5-QR cap (exactly one round of 5 QR fetches) …
    expect(errLog.some((l) => l.includes('re-pairing failed'))).toBe(true);
    expect(qrCount).toBe(5);
    // … and the channel went dormant instead of re-login churning forever
    // (PAIRING_EXHAUSTED → session cleared, state file removed, loop stopped).
    expect(errLog.some((l) => l.includes('channel dormant'))).toBe(true);
    expect(existsSync(statePath())).toBe(false);
  });
});

// ─────────────────────────────────────────────────────────────
// 4. receive loop / send / stop (paired state)
// ─────────────────────────────────────────────────────────────

describe('weixin plugin — adapter behavior (paired)', () => {
  const statePath = () => join(root, 'state.json');

  function pairedState() {
    return JSON.stringify({ bot_token: 'tok-1', baseurl: BASEURL, ilink_bot_id: 'b1', ilink_user_id: 'u1', get_updates_buf: 'buf-0' });
  }

  it('a response without `ret` is success (real iLink envelope) and delivers messages', async () => {
    writeFileSync(statePath(), pairedState());
    const t = fakeTransport();
    let polls = 0;
    t.on((url) => {
      if (url.includes('getupdates')) {
        polls += 1;
        // Real success responses omit ret/errcode/errmsg entirely.
        return polls === 1
          ? { msgs: [inboundMessage()], get_updates_buf: 'buf-1' }
          : { msgs: [], get_updates_buf: 'buf-1' };
      }
      return {};
    });
    const adapter = createWeixinChannelAdapter(ctxFor(statePath()), fastDeps(t));
    const got: unknown[] = [];
    await adapter.start(async (msg) => { got.push(msg); });
    await flush();
    await adapter.stop();
    expect(got).toHaveLength(1);
    expect(JSON.parse(readFileSync(statePath(), 'utf8')).get_updates_buf).toBe('buf-1');
  });

  it('delivers inbound text to the handler, advances + persists the cursor', async () => {
    writeFileSync(statePath(), pairedState());
    const t = fakeTransport();
    let polls = 0;
    t.on((url) => {
      if (url.includes('getupdates')) {
        polls += 1;
        return polls === 1
          ? { ret: 0, msgs: [inboundMessage()], get_updates_buf: 'buf-1', longpolling_timeout_ms: 35000 }
          : { ret: 0, msgs: [], get_updates_buf: 'buf-1', longpolling_timeout_ms: 35000 };
      }
      return { ret: 0 };
    });
    const adapter = createWeixinChannelAdapter(ctxFor(statePath()), fastDeps(t));
    const got: unknown[] = [];
    await adapter.start(async (msg) => { got.push(msg); });
    await flush();
    await adapter.stop();
    expect(got).toHaveLength(1);
    expect(JSON.parse(readFileSync(statePath(), 'utf8')).get_updates_buf).toBe('buf-1');
  });

  it('replies carry the inbound context_token and target the sender', async () => {
    writeFileSync(statePath(), pairedState());
    const t = fakeTransport();
    let polls = 0;
    t.on((url) => {
      if (url.includes('getupdates')) {
        polls += 1;
        return polls === 1
          ? { ret: 0, msgs: [inboundMessage()], get_updates_buf: 'buf-1' }
          : { ret: 0, msgs: [], get_updates_buf: 'buf-1' };
      }
      return { ret: 0 };
    });
    const adapter = createWeixinChannelAdapter(ctxFor(statePath()), fastDeps(t));
    await adapter.start(async () => {});
    await flush();
    await adapter.send({ channel: 'weixin', conversationId: 'user@im.wechat', content: 'reply **md**', replyToId: '1001' });
    const sent = t.calls.find((c) => c.url.includes('sendmessage'));
    expect(sent?.body?.msg).toMatchObject({
      to_user_id: 'user@im.wechat',
      client_id: 'rid-1',
      message_type: 2,
      message_state: 2,
      context_token: 'ctx-secret-1',
      item_list: [{ type: 1, text_item: { text: 'reply **md**' } }],
    });
    expect(sent?.headers?.Authorization).toBe('Bearer tok-1');
    await adapter.stop();
  });

  it('send() 回执：sendmessage 响应 message_id 保真为 providerMessageId（uint64 不失真）', async () => {
    writeFileSync(statePath(), pairedState());
    const t = fakeTransport();
    t.on((url) => {
      if (url.includes('sendmessage')) {
        // 原文响应：>2^53 的 uint64 id 经 float64 会失真——保真解析必须逐位保留
        return '{"ret":0,"message_id":18446744073709551615}';
      }
      return { ret: 0 };
    });
    const adapter = createWeixinChannelAdapter(ctxFor(statePath()), fastDeps(t));
    await adapter.start(async () => {});
    await expect(
      adapter.send({ channel: 'weixin', conversationId: 'user@im.wechat', content: 'hi' }),
    ).resolves.toEqual({ providerMessageId: '18446744073709551615' });
    await adapter.stop();
  });

  it('sends without context_token when the reply has no replyToId (degraded path)', async () => {
    writeFileSync(statePath(), pairedState());
    const t = fakeTransport();
    const adapter = createWeixinChannelAdapter(ctxFor(statePath()), { ...fastDeps(t), randomId: () => 'rid-2' });
    await adapter.start(async () => {});
    await adapter.send({ channel: 'weixin', conversationId: 'user@im.wechat', content: 'plain' });
    const sent = t.calls.find((c) => c.url.includes('sendmessage'));
    const sentMsg = sent?.body as { msg?: Record<string, unknown> } | undefined;
    expect(sentMsg?.msg?.context_token).toBeUndefined();
    expect(sentMsg?.msg?.client_id).toBe('rid-2');
    await adapter.stop();
  });

  it('business failure (ret != 0) on send fails loud', async () => {
    writeFileSync(statePath(), pairedState());
    const t = fakeTransport();
    t.on((url) => (url.includes('sendmessage') ? { ret: -2, errcode: -2, errmsg: 'prepare failed' } : { ret: 0 }));
    const adapter = createWeixinChannelAdapter(ctxFor(statePath()), fastDeps(t));
    await adapter.start(async () => {});
    await expect(adapter.send({ channel: 'weixin', conversationId: 'u', content: 'x' })).rejects.toThrow(/ret=-2/);
    await adapter.stop();
  });

  it('errcode=-14 triggers re-pairing and restarts the connection', async () => {
    writeFileSync(statePath(), pairedState());
    const t = fakeTransport();
    let polls = 0;
    t.on((url) => {
      if (url.includes('getupdates')) {
        polls += 1;
        return polls === 1 ? { ret: 0, errcode: -14, errmsg: 'token expired' } : { ret: 0, msgs: [], get_updates_buf: 'buf-1' };
      }
      if (url.includes('get_bot_qrcode')) return { ret: 0, qrcode: 'qr-re', qrcode_img_content: 'QR' };
      if (url.includes('get_qrcode_status')) return { ret: 0, status: 'confirmed', bot_token: 'tok-2', baseurl: BASEURL };
      return { ret: 0 };
    });
    const adapter = createWeixinChannelAdapter(ctxFor(statePath()), fastDeps(t));
    await adapter.start(async () => {});
    await flush();
    await adapter.stop();
    expect(t.calls.some((c) => c.url.includes('get_bot_qrcode'))).toBe(true);
    const notifystarts = t.calls.filter((c) => c.url.includes('notifystart'));
    expect(notifystarts.length).toBe(2);
    expect(JSON.parse(readFileSync(statePath(), 'utf8')).bot_token).toBe('tok-2');
  });

  it('handler errors never kill the poll loop (next message still delivers)', async () => {
    writeFileSync(statePath(), pairedState());
    const t = fakeTransport();
    let polls = 0;
    t.on((url) => {
      if (url.includes('getupdates')) {
        polls += 1;
        return { ret: 0, msgs: [inboundMessage({ message_id: 2000 + polls })], get_updates_buf: `buf-${polls}` };
      }
      return { ret: 0 };
    });
    const adapter = createWeixinChannelAdapter(ctxFor(statePath()), fastDeps(t));
    const seen: number[] = [];
    await adapter.start(async (msg) => {
      seen.push(Number((msg as { id: string }).id));
      throw new Error('boom');
    });
    await flush();
    await adapter.stop();
    // First message threw — the loop kept polling and delivered the next one.
    expect(seen.length).toBeGreaterThanOrEqual(2);
    expect(seen[0]).toBe(2001);
    expect(seen[1]).toBe(2002);
  });

  it('stop notifies notifystop and survives its failure; send before start fails loud', async () => {
    writeFileSync(statePath(), pairedState());
    const t = fakeTransport();
    t.on((url) => (url.includes('notifystop') ? { ret: -99, errmsg: 'nope' } : { ret: 0 }));
    const adapter = createWeixinChannelAdapter(ctxFor(statePath()), fastDeps(t));
    await expect(adapter.send({ channel: 'weixin', conversationId: 'u', content: 'x' })).rejects.toThrow(/not started/);
    await adapter.start(async () => {});
    await adapter.stop();
    await adapter.stop();
    expect(t.calls.filter((c) => c.url.includes('notifystop'))).toHaveLength(1);
  });
});

// ─────────────────────────────────────────────────────────────
// 5. loader contract (manifest tools ['weixin_status'] ↔ registerTool)
// ─────────────────────────────────────────────────────────────

describe('weixin example plugin — loader contract', () => {
  it('registers the weixin channel contribution and the weixin_status tool', async () => {
    const manager = new PluginManager({
      loadPaths: [PLUGINS_SRC_DIR],
      entries: { weixin: { enabled: true } },
    });
    await manager.discover();
    expect(manager.getDiagnostics().find((d) => d.id === 'weixin')?.status).toBe('registered');
    expect(manager.resolveChannelFactory('weixin')?.id).toBe('weixin');
    const tool = manager.getTools().find((t) => t.definition.name === 'weixin_status');
    expect(tool).toBeDefined();
    expect(tool?.definition.capabilities).toEqual(['host-read']);
  });
});

// ─────────────────────────────────────────────────────────────
// 6. login QR state machine (driven via pair(); review #30 coverage)
// ─────────────────────────────────────────────────────────────

describe('weixin plugin — login QR state machine via pair()', () => {
  const statePath = () => join(root, 'state.json');

  function pairDrive(statuses: Array<Record<string, unknown>>, qr = 'qr-1') {
    const t = fakeTransport();
    let i = 0;
    t.on((url) => {
      if (url.includes('get_bot_qrcode')) return { ret: 0, qrcode: qr, qrcode_img_content: 'QRDATA' };
      if (url.includes('get_qrcode_status')) return { ret: 0, ...(statuses[Math.min(i++, statuses.length - 1)]) };
      return { ret: 0 };
    });
    return t;
  }

  // 权限位断言单独成例并平台门控：Windows 无 POSIX 位语义（保护面是目录 ACL），
  // 报告里要显式显示 skip，而不是被内联 if 悄悄跳过。策略见 helpers/file-mode。
  it('walks wait → scaned → confirmed and persists state', async () => {
    const t = pairDrive([{ status: 'wait' }, { status: 'scaned' }, { status: 'confirmed', bot_token: 'tok-1', baseurl: 'https://im-bot.weixin.qq.com', ilink_bot_id: 'b1', ilink_user_id: 'u1' }]);
    const adapter = createWeixinChannelAdapter(ctxFor(statePath()), fastDeps(t)) as ReturnType<typeof createWeixinChannelAdapter> & { pairingPromise: Promise<void> | null };
    await adapter.start(async () => {});
    await adapter.pair();
    await adapter.pairingPromise;
    const state = JSON.parse(readFileSync(statePath(), 'utf8'));
    expect(state).toMatchObject({ bot_token: 'tok-1', baseurl: 'https://im-bot.weixin.qq.com', get_updates_buf: '' });
    await adapter.stop();
  });

  // 两平台都真跑：POSIX 断 0600，Windows 断 NTFS ACL（示例插件已用 icacls 真实收紧）
  it('persists the pairing state with owner-only access', async () => {
    const t = pairDrive([{ status: 'wait' }, { status: 'scaned' }, { status: 'confirmed', bot_token: 'tok-1', baseurl: 'https://im-bot.weixin.qq.com', ilink_bot_id: 'b1', ilink_user_id: 'u1' }]);
    const adapter = createWeixinChannelAdapter(ctxFor(statePath()), fastDeps(t)) as ReturnType<typeof createWeixinChannelAdapter> & { pairingPromise: Promise<void> | null };
    await adapter.start(async () => {});
    await adapter.pair();
    await adapter.pairingPromise;
    expectRestrictedToOwner(statePath(), 'file');
    await adapter.stop();
  });

  it('expired ends the wait and tells the user to pair again from the WebUI (pair path)', async () => {
    const errLog: string[] = [];
    const logger = { log() {}, error(...a: unknown[]) { errLog.push(String(a[0])); } };
    const t = pairDrive([{ status: 'expired' }]);
    const adapter = createWeixinChannelAdapter(ctxFor(statePath(), { loginTimeoutMs: 30_000 }), { ...fastDeps(t), logger }) as ReturnType<typeof createWeixinChannelAdapter> & { pairingPromise: Promise<void> | null };
    await adapter.start(async () => {});
    await adapter.pair();
    await adapter.pairingPromise;
    // The pair() path does NOT auto-refetch on expiry — it reports and yields
    // back to the WebUI pairing entry (the single recovery entry, review #8).
    expect(t.calls.filter((c) => c.url.includes('get_bot_qrcode'))).toHaveLength(1);
    expect(errLog.some((l) => l.includes('expired before confirmation'))).toBe(true);
    await adapter.stop();
  });

  it('need_verifycode fails loud without options.verifyCode and passes it when configured', async () => {
    const errLog: string[] = [];
    const logger = { log() {}, error(...a: unknown[]) { errLog.push(String(a[0])); } };
    const t = pairDrive([{ status: 'need_verifycode' }]);
    const adapter = createWeixinChannelAdapter(ctxFor(statePath()), { ...fastDeps(t), logger });
    await adapter.start(async () => {});
    await adapter.pair();
    await (adapter as unknown as { pairingPromise: Promise<void> }).pairingPromise;
    expect(errLog.some((l) => l.includes('verify code'))).toBe(true);

    const t2 = pairDrive([{ status: 'need_verifycode' }, { status: 'confirmed', bot_token: 'tok-3', baseurl: 'https://im-bot.weixin.qq.com' }]);
    const adapter2 = createWeixinChannelAdapter(ctxFor(statePath(), { verifyCode: '123456' }), fastDeps(t2)) as ReturnType<typeof createWeixinChannelAdapter> & { pairingPromise: Promise<void> | null };
    await adapter2.start(async () => {});
    await adapter2.pair();
    await adapter2.pairingPromise;
    const statusCalls = t2.calls.filter((c) => c.url.includes('get_qrcode_status'));
    expect(statusCalls.every((c) => c.url.includes('verify_code=123456'))).toBe(true);
    await adapter2.stop();
  });

  it('refuses untrusted redirect_host and untrusted confirmed baseurl (security)', async () => {
    const errLog: string[] = [];
    const logger = { log() {}, error(...a: unknown[]) { errLog.push(String(a[0])); } };
    const t = pairDrive([{ status: 'scaned_but_redirect', redirect_host: 'https://evil.example.com' }]);
    const adapter = createWeixinChannelAdapter(ctxFor(statePath()), { ...fastDeps(t), logger });
    await adapter.start(async () => {});
    await adapter.pair();
    await (adapter as unknown as { pairingPromise: Promise<void> }).pairingPromise;
    expect(errLog.some((l) => l.includes('untrusted redirect_host'))).toBe(true);

    const t2 = pairDrive([{ status: 'confirmed', bot_token: 'tok-9', baseurl: 'https://evil.example.com' }]);
    const errLog2: string[] = [];
    const adapter2 = createWeixinChannelAdapter(ctxFor(statePath()), { ...fastDeps(t2), logger: { log() {}, error(...a: unknown[]) { errLog2.push(String(a[0])); } } }) as ReturnType<typeof createWeixinChannelAdapter> & { pairingPromise: Promise<void> | null };
    await adapter2.start(async () => {});
    await adapter2.pair();
    await adapter2.pairingPromise;
    expect(errLog2.some((l) => l.includes('untrusted baseurl'))).toBe(true);
  });

  it('login requests never carry the bot token (Authorization must be absent)', async () => {
    const t = pairDrive([{ status: 'confirmed', bot_token: 'tok-1', baseurl: 'https://im-bot.weixin.qq.com' }]);
    const adapter = createWeixinChannelAdapter(ctxFor(statePath()), fastDeps(t)) as ReturnType<typeof createWeixinChannelAdapter> & { pairingPromise: Promise<void> | null };
    await adapter.start(async () => {});
    await adapter.pair();
    await adapter.pairingPromise;
    await adapter.stop();
    const loginCalls = t.calls.filter((c) => c.url.includes('get_bot_qrcode') || c.url.includes('get_qrcode_status'));
    expect(loginCalls.length).toBeGreaterThan(0);
    for (const c of loginCalls) {
      expect(c.headers.Authorization).toBeUndefined();
    }
    // Business calls DO carry it.
    const notify = t.calls.find((c) => c.url.includes('notifystart'));
    expect(notify?.headers.Authorization).toBe('Bearer tok-1');
  });
});

describe('weixin state + vault (P6-4)', () => {
  const statePath = () => join(root, 'state.json');

  function pairDrive(statuses: Array<Record<string, unknown>>, qr = 'qr-1') {
    const t = fakeTransport();
    let i = 0;
    t.on((url) => {
      if (url.includes('get_bot_qrcode')) return { ret: 0, qrcode: qr, qrcode_img_content: 'QRDATA' };
      if (url.includes('get_qrcode_status')) return { ret: 0, ...(statuses[Math.min(i++, statuses.length - 1)]) };
      return { ret: 0 };
    });
    return t;
  }

  function fakeSecrets() {
    const store = new Map<string, string>();
    return {
      store,
      secrets: {
        async get(key: string) { return store.get(key) ?? null; },
        async set(key: string, value: string) { store.set(key, value); },
        async delete(key: string) { return store.delete(key); },
      },
    };
  }

  it('stores bot_token in the injected vault and runtime state in the file', async () => {
    const { store, secrets } = fakeSecrets();
    const t = pairDrive([{ status: 'confirmed', bot_token: 'tok-v', baseurl: BASEURL }]);
    const sp = statePath();
    const adapter = createWeixinChannelAdapter(ctxFor(sp), { ...fastDeps(t), secrets }) as ReturnType<typeof createWeixinChannelAdapter> & { pairingPromise: Promise<void> | null };
    await adapter.start(async () => {});
    await adapter.pair();
    await adapter.pairingPromise;

    expect(store.get('bot_token.weixin')).toBe('tok-v');
    const onDisk = JSON.parse(readFileSync(sp, 'utf8')) as Record<string, unknown>;
    expect(onDisk.bot_token).toBeUndefined();
    expect(onDisk.baseurl).toBe(BASEURL);
    await adapter.stop();
  });

  it('restores the session from vault token + runtime file across restarts', async () => {
    const { store, secrets } = fakeSecrets();
    const sp = statePath();
    const t1 = pairDrive([{ status: 'confirmed', bot_token: 'tok-v', baseurl: BASEURL }]);
    const first = createWeixinChannelAdapter(ctxFor(sp), { ...fastDeps(t1), secrets }) as ReturnType<typeof createWeixinChannelAdapter> & { pairingPromise: Promise<void> | null };
    await first.start(async () => {});
    await first.pair();
    await first.pairingPromise;
    await first.stop();

    // Restart: the file has no token — the session must come back from the vault.
    const t2 = fakeTransport();
    const second = createWeixinChannelAdapter(ctxFor(sp), { ...fastDeps(t2), secrets });
    await second.start(async () => {});
    const notify = t2.calls.find((c) => c.url.includes('notifystart'));
    expect(notify?.headers.Authorization).toBe('Bearer tok-v');
    await second.stop();
  });

  it('moves an inline bot_token from the state file into the vault on first save', async () => {
    const { store, secrets } = fakeSecrets();
    const sp = statePath();
    writeFileSync(sp, JSON.stringify({ bot_token: 'legacy-tok', baseurl: BASEURL }));
    const t = fakeTransport();
    const adapter = createWeixinChannelAdapter(ctxFor(sp), { ...fastDeps(t), secrets });

    await adapter.start(async () => {});
    expect(store.get('bot_token.weixin')).toBe('legacy-tok');
    const onDisk = JSON.parse(readFileSync(sp, 'utf8')) as Record<string, unknown>;
    expect(onDisk.bot_token).toBeUndefined();
    await adapter.stop();
  });

  it('vault write failure keeps the token inline and logs loudly (no silent token loss)', async () => {
    const errLog: string[] = [];
    const logger = { log() {}, error(...a: unknown[]) { errLog.push(String(a[0])); } };
    const secrets = {
      async get() { return null; },
      async set() { throw new Error('credential master key not configured'); },
      async delete() { return true; },
    };
    const t = pairDrive([{ status: 'confirmed', bot_token: 'tok-keep', baseurl: BASEURL }]);
    const sp = statePath();
    const adapter = createWeixinChannelAdapter(ctxFor(sp), { ...fastDeps(t), logger, secrets }) as ReturnType<typeof createWeixinChannelAdapter> & { pairingPromise: Promise<void> | null };
    await adapter.start(async () => {});
    await adapter.pair();
    await adapter.pairingPromise;

    // The token survives on disk (inline form) and the failure is loud.
    const onDisk = JSON.parse(readFileSync(sp, 'utf8')) as Record<string, unknown>;
    expect(onDisk.bot_token).toBe('tok-keep');
    expect(errLog.some((l) => l.includes('vault write failed') && l.includes('master key'))).toBe(true);
    // Degraded mode is reported once per process, not on every state save
    // (cursor saves must not bury the log under repeated vault errors).
    expect(errLog.filter((l) => l.includes('vault write failed')).length).toBeLessThanOrEqual(1);
    await adapter.stop();
  });

  it('migrateLegacyState adopts the old credentials/ location exactly once', () => {
    const savedHome = process.env.OCTOPI_HOME;
    process.env.OCTOPI_HOME = root;
    try {
      const legacy = join(root, 'credentials', 'weixin-clawbot-state.json');
      mkdirSync(dirname(legacy), { recursive: true });
      writeFileSync(legacy, JSON.stringify({ bot_token: 'old', baseurl: BASEURL }));
      const target = join(root, 'plugin-state', 'weixin', 'weixin-clawbot-state.json');

      expect(migrateLegacyState(target)).toBe(true);
      expect(existsSync(legacy)).toBe(false);
      expect(JSON.parse(readFileSync(target, 'utf8')).bot_token).toBe('old');
      // Idempotent: a present target is never overwritten.
      expect(migrateLegacyState(target)).toBe(false);
    } finally {
      if (savedHome === undefined) delete process.env.OCTOPI_HOME;
      else process.env.OCTOPI_HOME = savedHome;
    }
  });

  it('migrateSingleInstanceState adopts the old single-instance state exactly once (multi-instance)', () => {
    const dir = join(root, 'mig-single');
    mkdirSync(dir, { recursive: true });
    const legacy = join(dir, 'weixin-clawbot-state.json');
    writeFileSync(legacy, JSON.stringify({ bot_token: 'old', baseurl: BASEURL }));
    const target = join(dir, 'weixin-clawbot-state.weixin.json');
    expect(migrateSingleInstanceState(target)).toBe(true);
    expect(existsSync(target)).toBe(true);
    expect(existsSync(legacy)).toBe(false);
    // Idempotent: a present target is never overwritten.
    expect(migrateSingleInstanceState(target)).toBe(false);
  });

  it('two bots keep separate vault keys — the second pairing never overwrites the first token', async () => {
    const { store, secrets } = fakeSecrets();
    const driveA = pairDrive([{ status: 'confirmed', bot_token: 'tok-a', baseurl: BASEURL }]);
    const driveB = pairDrive([{ status: 'confirmed', bot_token: 'tok-b', baseurl: BASEURL }]);
    const spA = join(root, 'state-a.json');
    const spB = join(root, 'state-b.json');
    const a = createWeixinChannelAdapter({ channelName: 'weixin-a', apiKey: '', options: { statePath: spA } }, { ...fastDeps(driveA), secrets }) as ReturnType<typeof createWeixinChannelAdapter> & { pairingPromise: Promise<void> | null };
    const b = createWeixinChannelAdapter({ channelName: 'weixin-b', apiKey: '', options: { statePath: spB } }, { ...fastDeps(driveB), secrets }) as ReturnType<typeof createWeixinChannelAdapter> & { pairingPromise: Promise<void> | null };
    await a.start(async () => {});
    await a.pair();
    await a.pairingPromise;
    await b.start(async () => {});
    await b.pair();
    await b.pairingPromise;

    // 共享 secrets namespace 下 per-instance key 各自独立（撞 key 防护钉）
    expect(store.get('bot_token.weixin-a')).toBe('tok-a');
    expect(store.get('bot_token.weixin-b')).toBe('tok-b');
    await a.stop();
    await b.stop();
  });

  it('legacy shared vault key is adopted and deleted by the weixin instance (review M4)', async () => {
    const { store, secrets } = fakeSecrets();
    store.set('bot_token', 'tok-legacy');
    const sp = join(root, 'state-adopt.json');
    writeFileSync(sp, JSON.stringify({ baseurl: BASEURL, get_updates_buf: '' }));
    const t = fakeTransport();
    const adapter = createWeixinChannelAdapter({ channelName: 'weixin', apiKey: '', options: { statePath: sp } }, { ...fastDeps(t), secrets });
    await adapter.start(async () => {});
    // 收养迁移：共享 key → per-instance key，旧 key 删除
    expect(store.get('bot_token.weixin')).toBe('tok-legacy');
    expect(store.has('bot_token')).toBe(false);
    await adapter.stop();
  });
});

// ─────────────────────────────────────────────────────────────
// 8. factory migration ownership + queryPairingState (review M1/M2/M4 pins)
// ─────────────────────────────────────────────────────────────

describe('weixin factory migration ownership + queryPairingState (review M1/M2/M3/M4)', () => {
  it('factory migration ownership: only the `weixin` instance adopts the legacy state (M1)', async () => {
    const dir = join(root, 'factory-mig');
    mkdirSync(dir, { recursive: true });
    writeFileSync(join(dir, 'weixin-clawbot-state.json'), JSON.stringify({ bot_token: 'old', baseurl: BASEURL }));
    const factories: Array<(ctx: unknown) => Promise<unknown>> = [];
    weixinPlugin.register({
      registerChannel: (_name: string, f: (ctx: unknown) => Promise<unknown>) => factories.push(f),
      registerTool: () => undefined,
      ensureStateDir: async () => dir,
      secrets: null,
      pluginConfig: {},
    } as never);
    // weixin-2 先构造（字典序反而靠前的场景）：不得偷走旧单实例状态
    await factories[0]({ channelName: 'weixin-2', apiKey: '', options: {} });
    expect(existsSync(join(dir, 'weixin-clawbot-state.json'))).toBe(true);
    expect(existsSync(join(dir, 'weixin-clawbot-state.weixin-2.json'))).toBe(false);
    // weixin 构造：owner 收养旧状态
    await factories[0]({ channelName: 'weixin', apiKey: '', options: {} });
    expect(existsSync(join(dir, 'weixin-clawbot-state.weixin.json'))).toBe(true);
    expect(existsSync(join(dir, 'weixin-clawbot-state.json'))).toBe(false);
  });

  it('queryPairingState rejects invalid instance names — path traversal never reads files (M2)', async () => {
    await expect(
      queryPairingState({ instance: '../../etc/passwd', stateDir: root, channelsDir: join(root, 'channels'), secrets: null }),
    ).rejects.toThrow(/invalid instance name/);
  });

  it('queryPairingState: unreadable vault reports unknown, never a fake not_paired (M3)', async () => {
    const dir = join(root, 'qp-unknown');
    mkdirSync(join(dir, 'channels'), { recursive: true });
    writeFileSync(join(dir, 'weixin-clawbot-state.weixin.json'), JSON.stringify({ baseurl: BASEURL, get_updates_buf: '' }), 'utf8');
    const secrets = { get: async () => { throw new Error('vault locked'); } };
    const r = await queryPairingState({ instance: 'weixin', stateDir: dir, channelsDir: join(dir, 'channels'), secrets });
    expect(r.state).toBe('unknown');
    expect(r.paired).toBeNull();
  });

  it('queryPairingState judges with the adapter: token + trusted baseurl (M3)', async () => {
    const dir = join(root, 'qp-host');
    mkdirSync(join(dir, 'channels'), { recursive: true });
    // 有 token 但 baseurl 不过信任域 → 不算 paired（与 adapter.loadState 同判据）
    writeFileSync(join(dir, 'weixin-clawbot-state.weixin.json'), JSON.stringify({ bot_token: 't', baseurl: 'https://evil.example.com', get_updates_buf: '' }), 'utf8');
    const r = await queryPairingState({ instance: 'weixin', stateDir: dir, channelsDir: join(dir, 'channels'), secrets: null });
    expect(r.paired).toBe(false);
  });

  it('queryPairingState: legacy file pending migration → legacy_pending, read-only (M3)', async () => {
    const dir = join(root, 'qp-legacy');
    mkdirSync(join(dir, 'channels'), { recursive: true });
    writeFileSync(join(dir, 'weixin-clawbot-state.json'), JSON.stringify({ bot_token: 't', baseurl: BASEURL }), 'utf8');
    const r = await queryPairingState({ instance: 'weixin', stateDir: dir, channelsDir: join(dir, 'channels'), secrets: null });
    expect(r.state).toBe('legacy_pending');
    expect(r.paired).toBeNull();
    // 只读语义：工具绝不抢跑迁移
    expect(existsSync(join(dir, 'weixin-clawbot-state.json'))).toBe(true);
  });

  it('queryPairingState respects a declared custom statePath (M3)', async () => {
    const dir = join(root, 'qp-custom');
    mkdirSync(join(dir, 'channels'), { recursive: true });
    const custom = join(dir, 'custom-state.json');
    writeFileSync(custom, JSON.stringify({ bot_token: 't', baseurl: BASEURL }), 'utf8');
    writeFileSync(
      join(dir, 'channels', 'weixin.json'),
      JSON.stringify({ name: 'weixin', plugin: 'weixin', apiKeyRef: '', options: { statePath: custom } }),
      'utf8',
    );
    const r = await queryPairingState({ instance: 'weixin', stateDir: dir, channelsDir: join(dir, 'channels'), secrets: null });
    expect(r.paired).toBe(true);
  });
});

// ─────────────────────────────────────────────────────────────
// 9. recent conversations (endpoint target picker source)
// ─────────────────────────────────────────────────────────────

describe('recent conversations (endpoint target picker source)', () => {
  it('normalizeRecentConversations: validates, dedupes first-wins, caps', () => {
    expect(normalizeRecentConversations(undefined)).toEqual([]);
    expect(normalizeRecentConversations('junk')).toEqual([]);
    const raw = [
      { conversationId: 'c1', lastSeenMs: 1 },
      { conversationId: 'c1', lastSeenMs: 2 }, // dup — first occurrence wins
      { conversationId: '', lastSeenMs: 3 }, // empty id — dropped
      { conversationId: 'c2', lastSeenMs: 4, extra: 'x' }, // extra fields tolerated
      'garbage',
    ];
    expect(normalizeRecentConversations(raw)).toEqual([
      { conversationId: 'c1', lastSeenMs: 1 },
      { conversationId: 'c2', lastSeenMs: 4 },
    ]);
    expect(
      normalizeRecentConversations(
        Array.from({ length: 30 }, (_, i) => ({ conversationId: `c${i}`, lastSeenMs: i })),
        3,
      ),
    ).toHaveLength(3);
  });

  it('rememberConversationIn: newest first, repeats move to front, capped at 20', () => {
    const list: Array<{ conversationId: string; lastSeenMs: number }> = [];
    rememberConversationIn(list, 'a', 1);
    rememberConversationIn(list, 'b', 2);
    rememberConversationIn(list, 'a', 3);
    expect(list).toEqual([
      { conversationId: 'a', lastSeenMs: 3 },
      { conversationId: 'b', lastSeenMs: 2 },
    ]);
    rememberConversationIn(list, '', 9); // empty id ignored
    expect(list).toHaveLength(2);
    for (let i = 0; i < 25; i += 1) rememberConversationIn(list, `x${i}`, i);
    expect(list).toHaveLength(20);
  });

  it('inbound messages feed listConversations and persist in the state file', async () => {
    const sp = join(root, 'state-recent.json');
    writeFileSync(sp, JSON.stringify({ baseurl: BASEURL, get_updates_buf: '', bot_token: 'tok-1' }));
    const t = fakeTransport();
    let polls = 0;
    t.on((url) => {
      if (url.includes('getupdates')) {
        polls += 1;
        return polls === 1
          ? { ret: 0, msgs: [inboundMessage({ message_id: 9001, from_user_id: 'conv-9' })], get_updates_buf: 'buf-1' }
          : { ret: 0, msgs: [], get_updates_buf: 'buf-1' };
      }
      return { ret: 0 };
    });
    const adapter = createWeixinChannelAdapter(
      { channelName: 'weixin', apiKey: '', options: { statePath: sp } },
      fastDeps(t),
    );
    await adapter.start(async () => {});
    await flush();
    expect(await adapter.listConversations()).toEqual([
      { conversationId: 'conv-9', lastSeenMs: expect.any(Number) },
    ]);
    await adapter.stop();
    // 采集随 cursor save 落盘（重启后仍在）
    expect(JSON.parse(readFileSync(sp, 'utf8')).recent_conversations).toEqual([
      { conversationId: 'conv-9', lastSeenMs: expect.any(Number) },
    ]);
  });

  it('token-expiry re-login keeps recent conversations — missing field never wipes history (review F1)', async () => {
    const sp = join(root, 'state-relogin.json');
    writeFileSync(sp, JSON.stringify({ baseurl: BASEURL, get_updates_buf: '', bot_token: 'tok-1' }));
    const t = fakeTransport();
    let polls = 0;
    t.on((url) => {
      if (url.includes('getupdates')) {
        polls += 1;
        if (polls === 1) {
          return { ret: 0, msgs: [inboundMessage({ message_id: 9002, from_user_id: 'conv-re' })], get_updates_buf: 'buf-1' };
        }
        if (polls === 2) return { ret: 0, errcode: -14, errmsg: 'expired' };
        return { ret: 0, msgs: [], get_updates_buf: 'buf-1' };
      }
      // 重登走配对确认响应（不含 recent_conversations 字段——F1 的清空路径）
      if (url.includes('get_bot_qrcode')) return { ret: 0, qrcode: 'qr-r', qrcode_img_content: 'QR' };
      if (url.includes('get_qrcode_status')) return { ret: 0, status: 'confirmed', bot_token: 'tok-2', baseurl: BASEURL };
      return { ret: 0 };
    });
    const adapter = createWeixinChannelAdapter(
      { channelName: 'weixin', apiKey: '', options: { statePath: sp } },
      fastDeps(t),
    );
    await adapter.start(async () => {});
    await flush();
    await flush();
    await flush();
    expect(t.calls.some((c) => c.url.includes('get_bot_qrcode'))).toBe(true); // 重登确实发生
    // 重登（服务端响应无 recent_conversations 字段）不得抹掉历史会话
    expect(await adapter.listConversations()).toEqual([
      { conversationId: 'conv-re', lastSeenMs: expect.any(Number) },
    ]);
    await adapter.stop();
    expect(JSON.parse(readFileSync(sp, 'utf8')).recent_conversations).toEqual([
      { conversationId: 'conv-re', lastSeenMs: expect.any(Number) },
    ]);
  });
});
