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
  normalizeContextTokens,
  rememberUserTokenIn,
  buildChannelVersion,
  normalizeRecentInboundIds,
  rememberInboundIdIn,
  normalizeInboundJournal,
  normalizeQuoteCache,
  rememberQuoteIn,
  lookupQuoteIn,
  escapeUnderscoreForWeixin,
  aesEcbEncrypt,
  aesEcbDecrypt,
  aesEcbPaddedSize,
  parseAesKeyBase64,
  parseAesKeyHex,
  pruneInboundDir,
  extractInboundMediaItems,
  safeFileName,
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

  it('ignores the bot own messages (loop guard); media-only maps with empty content; voice transcript becomes text', () => {
    const store = new Map<string, string>();
    expect(toChannelMessage('weixin', inboundMessage({ message_type: 2 }), store)).toBeNull();
    // 媒体消息现在可转发（content ''，附件由 poll loop 下载后挂 metadata.attachments）
    const mediaOnly = toChannelMessage('weixin', inboundMessage({ item_list: [{ type: 2, image_item: { media: {} } }] }), store);
    expect(mediaOnly?.content).toBe('');
    expect(extractInboundMediaItems(inboundMessage({ item_list: [{ type: 2, image_item: { media: {} } }] }))).toHaveLength(1);
    // 语音转写（voice_item.text）直接作为文本内容
    const voice = toChannelMessage('weixin', inboundMessage({ item_list: [{ type: 3, voice_item: { text: '语音转写内容' } }] }), store);
    expect(voice?.content).toBe('语音转写内容');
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


// ─────────────────────────────────────────────────────────────
// 4. media + context_token persistence
// ─────────────────────────────────────────────────────────────

/** Richer fake fetch for media tests: JSON API responses AND binary CDN responses. */
function mediaTransport(opts: {
  api: (url: string, body: Record<string, unknown>) => Record<string, unknown>;
  upload?: (url: string, init: { body?: unknown }) => Response;
  download?: (url: string) => Response;
}) {
  const calls: Array<{ url: string; json?: Record<string, unknown>; rawBody?: unknown }> = [];
  const fetchImpl = async (
    url: string,
    init: { method?: string; body?: unknown; headers?: Record<string, string> } = {},
  ): Promise<Response> => {
    if (typeof init.body === 'string') {
      const body = JSON.parse(init.body) as Record<string, unknown>;
      calls.push({ url, json: body });
      const out = opts.api(url, body);
      return new Response(JSON.stringify(out), {
        status: 200,
        headers: { 'content-type': 'application/json' },
      });
    }
    if ((init.method ?? 'GET') === 'POST') {
      calls.push({ url, rawBody: init.body });
      return opts.upload ? opts.upload(url, { body: init.body }) : new Response('', { status: 500 });
    }
    calls.push({ url });
    return opts.download ? opts.download(url) : new Response('', { status: 500 });
  };
  return { fetch: fetchImpl as unknown as typeof globalThis.fetch, calls };
}

describe('weixin plugin — media and context_token persistence', () => {
  const statePath = () => join(root, 'state-media.json');
  const paired = () =>
    JSON.stringify({ bot_token: 'tok-1', baseurl: BASEURL, get_updates_buf: 'buf-0' });

  it('options.media defaults + validation', () => {
    const opts = parseOptions({});
    expect(opts.media).toEqual({
      maxInboundBytes: 20 * 1024 * 1024,
      maxOutboundBytes: 100 * 1024 * 1024,
      retentionDays: 7,
    });
    expect(parseOptions({ media: { retentionDays: 0 } }).media.retentionDays).toBe(0);
    expect(() => parseOptions({ media: 'x' })).toThrow(/media must be an object/);
    expect(() => parseOptions({ media: { maxInboundBytes: 0 } })).toThrow(/maxInboundBytes/);
    expect(() => parseOptions({ media: { maxOutboundBytes: 0 } })).toThrow(/maxOutboundBytes/);
    expect(() => parseOptions({ media: { retentionDays: -1 } })).toThrow(/retentionDays/);
    expect(() => parseOptions({ media: { nope: 1 } })).toThrow(/unknown media option/);
  });

  it('AES helpers: padded size, roundtrip, key parsing', () => {
    expect(aesEcbPaddedSize(0)).toBe(16);
    expect(aesEcbPaddedSize(15)).toBe(16);
    expect(aesEcbPaddedSize(16)).toBe(32);
    const key = Buffer.alloc(16, 7);
    const plain = Buffer.from('hello weixin');
    expect(aesEcbDecrypt(aesEcbEncrypt(plain, key), key).equals(plain)).toBe(true);
    expect(parseAesKeyBase64(Buffer.from(key).toString('base64')).equals(key)).toBe(true);
    expect(
      parseAesKeyBase64(Buffer.from(key.toString('hex'), 'utf8').toString('base64')).equals(key),
    ).toBe(true);
    expect(parseAesKeyHex(key.toString('hex')).equals(key)).toBe(true);
    expect(() => parseAesKeyBase64(Buffer.from('short').toString('base64'))).toThrow(/aes_key/);
    expect(() => parseAesKeyHex('zz')).toThrow(/aeskey/);
  });

  it('context_token helpers: normalize + cap (oldest evicted)', () => {
    expect(
      normalizeContextTokens({ a: 'tok-a', b: { token: 'tok-b', updatedAt: 5 }, c: { token: '' } }),
    ).toEqual({
      a: { token: 'tok-a', updatedAt: 0 },
      b: { token: 'tok-b', updatedAt: 5 },
    });
    const map: Record<string, { token: string; updatedAt: number }> = {};
    rememberUserTokenIn(map, 'u1', 't1', 1, 2);
    rememberUserTokenIn(map, 'u2', 't2', 2, 2);
    rememberUserTokenIn(map, 'u3', 't3', 3, 2);
    expect(Object.keys(map)).toEqual(['u2', 'u3']);
  });

  it('inbound context_token is persisted per user and reused after restart without replyToId', async () => {
    writeFileSync(statePath(), paired());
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
    const first = createWeixinChannelAdapter(ctxFor(statePath()), fastDeps(t));
    await first.start(async () => {});
    await flush();
    await first.stop();
    const persisted = JSON.parse(readFileSync(statePath(), 'utf8'));
    expect(persisted.context_tokens['user@im.wechat']).toMatchObject({ token: 'ctx-secret-1' });

    // 重启：新适配器从 state 读回 context_tokens，主动发送（无 replyToId）仍带 token
    const t2 = fakeTransport();
    const second = createWeixinChannelAdapter(ctxFor(statePath()), fastDeps(t2));
    await second.start(async () => {});
    await second.send({ channel: 'weixin', conversationId: 'user@im.wechat', content: 'after restart' });
    const sent = t2.calls.find((c) => c.url.includes('sendmessage'));
    const sentMsg = sent?.body as { msg?: Record<string, unknown> } | undefined;
    expect(sentMsg?.msg?.context_token).toBe('ctx-secret-1');
    await second.stop();
  });

  it('re-login clears persisted context_tokens (protocol: clear on re-login)', async () => {
    writeFileSync(
      statePath(),
      JSON.stringify({
        bot_token: 'tok-1',
        baseurl: BASEURL,
        get_updates_buf: 'buf-0',
        context_tokens: { 'user@im.wechat': { token: 'ctx-old', updatedAt: 1 } },
      }),
    );
    const t = fakeTransport();
    let polls = 0;
    t.on((url) => {
      if (url.includes('getupdates')) {
        polls += 1;
        if (polls === 1) return { ret: 0, errcode: -14, errmsg: 'expired' };
        return { ret: 0, msgs: [], get_updates_buf: 'buf-1' };
      }
      if (url.includes('get_bot_qrcode')) return { ret: 0, qrcode: 'qr-re', qrcode_img_content: 'QR' };
      if (url.includes('get_qrcode_status')) return { ret: 0, status: 'confirmed', bot_token: 'tok-2', baseurl: BASEURL };
      return { ret: 0 };
    });
    const adapter = createWeixinChannelAdapter(ctxFor(statePath()), fastDeps(t));
    await adapter.start(async () => {});
    await flush();
    await flush();
    await flush();
    await adapter.stop();
    const persisted = JSON.parse(readFileSync(statePath(), 'utf8'));
    expect(persisted.context_tokens ?? {}).toEqual({});
  });

  it('outbound media: upload flow (getuploadurl → AES-128-ECB CDN POST → one-item sendmessage)', async () => {
    writeFileSync(statePath(), paired());
    const { createHash } = await import('node:crypto');
    const md5 = (b: Buffer) => createHash('md5').update(b).digest('hex');
    const imageBytes = Buffer.from([0x89, 0x50, 0x4e, 0x47, 1, 2, 3, 4]);
    const fileBytes = Buffer.from('pdf-hello');
    const videoBytes = Buffer.from('video-bytes');
    const imagePath = join(root, 'pic.png');
    const filePath = join(root, '报告.txt');
    const videoPath = join(root, 'clip.mp4');
    writeFileSync(imagePath, imageBytes);
    writeFileSync(filePath, fileBytes);
    writeFileSync(videoPath, videoBytes);
    let uploads = 0;
    const uploadBodies: unknown[] = [];
    const mt = mediaTransport({
      api: (url) => {
        if (url.includes('getuploadurl')) {
          return { ret: 0, upload_param: `up-${uploads + 1}`, upload_full_url: '' };
        }
        if (url.includes('sendmessage')) return { ret: 0, message_id: 777 };
        return { ret: 0 };
      },
      upload: (_url, init) => {
        uploads += 1;
        uploadBodies.push(init.body);
        return new Response('', { status: 200, headers: { 'x-encrypted-param': `enc-${uploads}` } });
      },
    });
    const adapter = createWeixinChannelAdapter(ctxFor(statePath()), {
      fetch: mt.fetch,
      logger: silentLogger,
      sleep: () => new Promise<void>((r) => setImmediate(r)),
      randomId: () => 'rid-media',
      stateDir: join(root, 'wx-state'),
    });
    await adapter.start(async () => {});
    const receipt = await adapter.send({
      channel: 'weixin',
      conversationId: 'user@im.wechat',
      content: '看附件',
      attachments: [
        { path: imagePath, kind: 'image', name: 'pic.png' },
        { path: filePath, kind: 'file', name: '报告.txt' },
        { path: videoPath, kind: 'video', name: 'clip.mp4' },
      ],
    });
    expect(receipt).toEqual({ providerMessageId: '777' });
    const sendCalls = mt.calls.filter((c) => c.url.includes('sendmessage'));
    expect(sendCalls).toHaveLength(4); // 文本 + 图片 + 文件 + 视频（每条一个 item）
    expect((sendCalls[0]?.json?.msg as Record<string, unknown>)?.item_list).toEqual([
      { type: 1, text_item: { text: '看附件' } },
    ]);
    const uploadCalls = mt.calls.filter((c) => c.url.includes('getuploadurl'));
    expect(uploadCalls).toHaveLength(3);
    expect(uploadCalls.map((c) => c.json?.media_type)).toEqual([1, 3, 2]);
    const firstUpload = uploadCalls[0]!.json!;
    expect(firstUpload).toMatchObject({
      media_type: 1,
      to_user_id: 'user@im.wechat',
      rawsize: imageBytes.length,
      filesize: aesEcbPaddedSize(imageBytes.length),
      no_need_thumb: true,
    });
    expect(firstUpload.rawfilemd5).toBe(md5(imageBytes));
    expect(firstUpload.aeskey).toMatch(/^[0-9a-f]{32}$/);
    expect(uploadBodies[0]).toBeInstanceOf(Uint8Array);
    expect((uploadBodies[0] as Uint8Array).length).toBe(aesEcbPaddedSize(imageBytes.length));
    expect(mt.calls.some((c) => c.url.includes('/c2c/upload?encrypted_query_param=up-1&filekey='))).toBe(true);
    const imageItem = (sendCalls[1]!.json!.msg as { item_list: Array<Record<string, unknown>> }).item_list[0];
    expect(imageItem).toEqual({
      type: 2,
      image_item: {
        media: {
          encrypt_query_param: 'enc-1',
          aes_key: Buffer.from(firstUpload.aeskey as string, 'utf8').toString('base64'),
          encrypt_type: 1,
        },
        mid_size: aesEcbPaddedSize(imageBytes.length),
        hd_size: aesEcbPaddedSize(imageBytes.length),
      },
    });
    const fileUpload = uploadCalls[1]!.json!;
    const fileItem = (sendCalls[2]!.json!.msg as { item_list: Array<Record<string, unknown>> }).item_list[0];
    expect(fileItem).toEqual({
      type: 4,
      file_item: {
        media: {
          encrypt_query_param: 'enc-2',
          aes_key: Buffer.from(fileUpload.aeskey as string, 'utf8').toString('base64'),
          encrypt_type: 1,
        },
        file_name: '报告.txt',
        len: String(fileBytes.length),
        md5: md5(fileBytes),
      },
    });
    const videoUpload = uploadCalls[2]!.json!;
    expect(videoUpload).toMatchObject({ media_type: 2, rawsize: videoBytes.length });
    const videoItem = (sendCalls[3]!.json!.msg as { item_list: Array<Record<string, unknown>> }).item_list[0];
    expect(videoItem).toEqual({
      type: 5,
      video_item: {
        media: {
          encrypt_query_param: 'enc-3',
          aes_key: Buffer.from(videoUpload.aeskey as string, 'utf8').toString('base64'),
          encrypt_type: 1,
        },
        video_size: aesEcbPaddedSize(videoBytes.length),
        video_md5: md5(videoBytes),
      },
    });
    await adapter.stop();
  });

  it('outbound audio attachment is rejected before any message is sent (no partial send)', async () => {
    writeFileSync(statePath(), paired());
    const audioPath = join(root, 'voice.mp3');
    writeFileSync(audioPath, 'mp3');
    const mt = mediaTransport({
      api: (url) => (url.includes('sendmessage') ? { ret: 0, message_id: 1 } : { ret: 0 }),
    });
    const adapter = createWeixinChannelAdapter(ctxFor(statePath()), {
      fetch: mt.fetch,
      logger: silentLogger,
      sleep: () => new Promise<void>((r) => setImmediate(r)),
      randomId: () => 'rid-audio',
      stateDir: join(root, 'wx-state-audio'),
    });
    await adapter.start(async () => {});
    await expect(
      adapter.send({
        channel: 'weixin',
        conversationId: 'user@im.wechat',
        content: 'caption',
        attachments: [{ path: audioPath, kind: 'audio', name: 'voice.mp3' }],
      }),
    ).rejects.toThrow(/outbound voice is not supported/);
    expect(mt.calls.filter((c) => c.url.includes('sendmessage'))).toHaveLength(0);
    await adapter.stop();
  });

  it('mid-batch provider failure surfaces partial_delivery (1 of 2 parts already delivered)', async () => {
    writeFileSync(statePath(), paired());
    const imgPath = join(root, 'partial.png');
    writeFileSync(imgPath, Buffer.from([0x89, 0x50, 0x4e, 0x47, 1, 2, 3, 4]));
    let uploads = 0;
    let sends = 0;
    const mt = mediaTransport({
      api: (url) => {
        if (url.includes('getuploadurl')) return { ret: 0, upload_param: 'up-p', upload_full_url: '' };
        if (url.includes('sendmessage')) {
          sends += 1;
          return sends === 1 ? { ret: 0, message_id: 11 } : { ret: -2, errmsg: 'denied' };
        }
        return { ret: 0 };
      },
      upload: () => {
        uploads += 1;
        return new Response('', { status: 200, headers: { 'x-encrypted-param': `enc-${uploads}` } });
      },
    });
    const adapter = createWeixinChannelAdapter(ctxFor(statePath()), {
      fetch: mt.fetch,
      logger: silentLogger,
      sleep: () => new Promise<void>((r) => setImmediate(r)),
      randomId: () => 'rid-part',
      stateDir: join(root, 'wx-state-part'),
    });
    await adapter.start(async () => {});
    await expect(
      adapter.send({
        channel: 'weixin',
        conversationId: 'user@im.wechat',
        content: 'cap',
        attachments: [{ path: imgPath, kind: 'image', name: 'partial.png' }],
      }),
    ).rejects.toThrow(/partial_delivery: 1 of 2 parts already delivered/);
    expect(sends).toBe(2);
    await adapter.stop();
  });

  it('inbound media with declared Content-Length over maxInboundBytes is refused before buffering', async () => {
    writeFileSync(statePath(), paired());
    let polls = 0;
    let downloaded = false;
    const mt = mediaTransport({
      api: (url) => {
        if (url.includes('getupdates')) {
          polls += 1;
          return polls === 1
            ? {
                ret: 0,
                get_updates_buf: 'buf-1',
                msgs: [
                  inboundMessage({
                    message_id: 2004,
                    item_list: [
                      {
                        type: 2,
                        image_item: {
                          aeskey: '00112233445566778899aabbccddeeff',
                          media: { encrypt_query_param: 'q-big', full_url: '' },
                        },
                      },
                    ],
                  }),
                ],
              }
            : { ret: 0, msgs: [], get_updates_buf: 'buf-1' };
        }
        return { ret: 0 };
      },
      download: () => {
        downloaded = true;
        return new Response('x', { status: 200, headers: { 'content-length': '999' } });
      },
    });
    const adapter = createWeixinChannelAdapter(ctxFor(statePath(), { media: { maxInboundBytes: 8 } }), {
      fetch: mt.fetch,
      logger: silentLogger,
      sleep: () => new Promise<void>((r) => setImmediate(r)),
      randomId: () => 'rid-big',
      stateDir: join(root, 'wx-state-big'),
    });
    const got: unknown[] = [];
    await adapter.start(async (msg) => {
      got.push(msg);
    });
    await flush();
    await adapter.stop();
    // 声明长度 999 > 8+16 → readBodyWithCap 直接拒绝（未读取 body）
    expect(downloaded).toBe(true);
    expect(got).toHaveLength(0);
  });

  it('inbound image media is decrypted from the CDN into stateDir/inbound as metadata.attachments', async () => {
    writeFileSync(statePath(), paired());
    const pngBytes = Buffer.from([0x89, 0x50, 0x4e, 0x47, 9, 8, 7, 6]);
    const keyHex = '00112233445566778899aabbccddeeff';
    const cipher = aesEcbEncrypt(pngBytes, Buffer.from(keyHex, 'hex'));
    let polls = 0;
    const mt = mediaTransport({
      api: (url) => {
        if (url.includes('getupdates')) {
          polls += 1;
          return polls === 1
            ? {
                ret: 0,
                get_updates_buf: 'buf-1',
                msgs: [
                  inboundMessage({
                    message_id: 2002,
                    item_list: [
                      {
                        type: 2,
                        image_item: {
                          aeskey: keyHex,
                          media: { encrypt_query_param: 'q-img', full_url: '' },
                        },
                      },
                    ],
                  }),
                ],
              }
            : { ret: 0, msgs: [], get_updates_buf: 'buf-1' };
        }
        return { ret: 0 };
      },
      download: (url) => {
        expect(url).toContain('/c2c/download?encrypted_query_param=q-img');
        return new Response(cipher, { status: 200 });
      },
    });
    const stateDir = join(root, 'wx-state-2');
    const adapter = createWeixinChannelAdapter(ctxFor(statePath()), {
      fetch: mt.fetch,
      logger: silentLogger,
      sleep: () => new Promise<void>((r) => setImmediate(r)),
      randomId: () => 'rid-in',
      stateDir,
    });
    const got: Array<Record<string, unknown>> = [];
    await adapter.start(async (msg) => {
      got.push(msg as unknown as Record<string, unknown>);
    });
    await flush();
    await adapter.stop();
    expect(got).toHaveLength(1);
    expect(got[0]?.content).toBe('');
    const atts =
      (got[0]?.metadata as { attachments?: Array<Record<string, unknown>> } | undefined)?.attachments ?? [];
    expect(atts).toHaveLength(1);
    expect(atts[0]).toMatchObject({ kind: 'image', mime: 'image/png', sizeBytes: pngBytes.length });
    expect((atts[0]!.path as string).startsWith(join(stateDir, 'inbound'))).toBe(true);
    expect(readFileSync(atts[0]!.path as string).equals(pngBytes)).toBe(true);
  });

  it('untrusted media full_url is refused (no fetch); media-only message is not delivered', async () => {
    writeFileSync(statePath(), paired());
    let polls = 0;
    let downloaded = false;
    const mt = mediaTransport({
      api: (url) => {
        if (url.includes('getupdates')) {
          polls += 1;
          return polls === 1
            ? {
                ret: 0,
                get_updates_buf: 'buf-1',
                msgs: [
                  inboundMessage({
                    message_id: 2003,
                    item_list: [
                      {
                        type: 2,
                        image_item: { media: { full_url: 'https://evil.example.com/pic.png' } },
                      },
                    ],
                  }),
                ],
              }
            : { ret: 0, msgs: [], get_updates_buf: 'buf-1' };
        }
        return { ret: 0 };
      },
      download: () => {
        downloaded = true;
        return new Response('nope', { status: 500 });
      },
    });
    const adapter = createWeixinChannelAdapter(ctxFor(statePath()), {
      fetch: mt.fetch,
      logger: silentLogger,
      sleep: () => new Promise<void>((r) => setImmediate(r)),
      randomId: () => 'rid-evil',
      stateDir: join(root, 'wx-state-3'),
    });
    const got: unknown[] = [];
    await adapter.start(async (msg) => {
      got.push(msg);
    });
    await flush();
    await adapter.stop();
    expect(downloaded).toBe(false);
    expect(got).toHaveLength(0);
  });

  it('sendmessage ret=-2 is classified as SEND_REJECTED with the 24h-window hint', async () => {
    writeFileSync(statePath(), paired());
    const t = fakeTransport();
    t.on((url) => (url.includes('sendmessage') ? { ret: -2, errmsg: 'denied' } : { ret: 0 }));
    const adapter = createWeixinChannelAdapter(ctxFor(statePath()), fastDeps(t));
    await adapter.start(async () => {});
    let caught: (Error & { code?: string }) | undefined;
    try {
      await adapter.send({ channel: 'weixin', conversationId: 'user@im.wechat', content: 'x' });
    } catch (err) {
      caught = err as Error & { code?: string };
    }
    expect(caught?.code).toBe('SEND_REJECTED');
    expect(caught?.message).toContain('24h');
    await adapter.stop();
  });

  it('pruneInboundDir removes files older than retentionDays', async () => {
    const dir = join(root, 'prune');
    mkdirSync(dir, { recursive: true });
    const oldFile = join(dir, 'old.png');
    const newFile = join(dir, 'new.png');
    writeFileSync(oldFile, 'old');
    writeFileSync(newFile, 'new');
    const { utimesSync } = await import('node:fs');
    const old = new Date(Date.now() - 10 * 86_400_000);
    utimesSync(oldFile, old, old);
    pruneInboundDir(dir, 7);
    expect(existsSync(oldFile)).toBe(false);
    expect(existsSync(newFile)).toBe(true);
  });

  it('safeFileName sanitizes traversal and control characters', () => {
    expect(safeFileName('../../etc/passwd')).toBe('passwd');
    expect(safeFileName('..')).toBe('');
    expect(safeFileName('a\u0000b.txt')).toBe('ab.txt');
  });
});

// ─────────────────────────────────────────────────────────────
// 5. reliability: protocol version (W8), inbound journal (W6), quote cache (W7)
// ─────────────────────────────────────────────────────────────

describe('weixin plugin — reliability (W6/W7/W8)', () => {
  const statePath = () => join(root, 'state-rel.json');
  const paired = (extra: Record<string, unknown> = {}) =>
    JSON.stringify({ bot_token: 'tok-1', baseurl: BASEURL, get_updates_buf: 'buf-0', ...extra });

  it('W8: version helpers + options defaults/validation', () => {
    expect(parseOptions({}).channelVersion).toBe('2.4.10');
    expect(parseOptions({}).routeTag).toBeUndefined();
    expect(parseOptions({ channelVersion: 'v3.0.0-beta.1' }).channelVersion).toBe('v3.0.0-beta.1');
    expect(() => parseOptions({ channelVersion: '2.4' })).toThrow(/channelVersion/);
    expect(() => parseOptions({ routeTag: ' ' })).toThrow(/routeTag/);
    expect(encodeClientVersion('2.4.10')).toBe(132106);
    expect(encodeClientVersion('v3.0.1-rc.1')).toBe(196609);
    expect(encodeClientVersion('garbage')).toBe(0);
    expect(buildChannelVersion('2.4.10')).toBe('2.4.10/octopi');
    expect(buildChannelVersion('3.0.1/hermes-1.2.0')).toBe('3.0.1/octopi');
    expect(() => buildChannelVersion('hermes-1.2.0')).toThrow(/invalid protocol version/);
  });

  it('W8: configured version + routeTag reach the wire (header, base_info, URL)', async () => {
    writeFileSync(statePath(), paired());
    const t = fakeTransport();
    t.on((url) => {
      if (url.includes('getupdates')) return { ret: 0, msgs: [], get_updates_buf: 'buf-1' };
      return { ret: 0 };
    });
    const adapter = createWeixinChannelAdapter(
      ctxFor(statePath(), { channelVersion: '3.0.1/hermes-1.2.0', routeTag: 'canary' }),
      fastDeps(t),
    );
    await adapter.start(async () => {});
    await flush();
    await adapter.stop();
    const poll = t.calls.find((c) => c.url.includes('getupdates'));
    expect(poll?.url).toContain('_cradle_hostname=gcanary');
    expect(poll?.headers['SKRouteTag']).toBe('canary');
    expect(poll?.headers['iLink-App-ClientVersion']).toBe(String(encodeClientVersion('3.0.1')));
    expect(poll?.body?.base_info).toMatchObject({
      channel_version: '3.0.1/octopi',
      bot_agent: expect.any(String),
    });
  });

  it('W8: server version rejection surfaces CHANNEL_VERSION_UNSUPPORTED with an actionable hint', async () => {
    writeFileSync(statePath(), paired());
    const t = fakeTransport();
    t.on((url) => {
      if (url.includes('getupdates')) return { ret: 0, msgs: [], get_updates_buf: 'buf-1' };
      if (url.includes('sendmessage')) {
        return { ret: -1, errmsg: 'please upgrade WeChat interface version in OpenClaw' };
      }
      return { ret: 0 };
    });
    const adapter = createWeixinChannelAdapter(ctxFor(statePath()), fastDeps(t));
    await adapter.start(async () => {});
    await expect(
      adapter.send({ channel: 'weixin', conversationId: 'user@im.wechat', content: 'hi' }),
    ).rejects.toMatchObject({
      code: 'CHANNEL_VERSION_UNSUPPORTED',
      message: expect.stringMatching(/client version 2\.4\.10\/octopi.*options\.channelVersion/),
    });
    await adapter.stop();
  });

  it('W6: journal + new cursor persist before handler settles; settle clears journal and records dedupe key', async () => {
    writeFileSync(statePath(), paired());
    const t = fakeTransport();
    t.on((url) => {
      if (url.includes('getupdates')) {
        return {
          ret: 0,
          get_updates_buf: 'buf-1',
          msgs: [inboundMessage({ message_id: 9001, item_list: [{ type: 1, text_item: { text: 'journaled' } }] })],
        };
      }
      return { ret: 0 };
    });
    const adapter = createWeixinChannelAdapter(ctxFor(statePath()), fastDeps(t));
    let release!: () => void;
    const gate = new Promise<void>((r) => {
      release = r;
    });
    const got: string[] = [];
    await adapter.start(async (msg) => {
      got.push(msg.content);
      await gate;
    });
    await flush();
    const onDisk = JSON.parse(readFileSync(statePath(), 'utf8'));
    expect(onDisk.get_updates_buf).toBe('buf-1');
    expect(onDisk.inbound_journal).toHaveLength(1);
    expect(onDisk.inbound_journal[0]).toMatchObject({
      key: 'user@im.wechat:9001',
      msg: expect.objectContaining({ message_id: '9001' }),
    });
    expect(got).toEqual(['journaled']);
    release();
    await flush();
    const after = JSON.parse(readFileSync(statePath(), 'utf8'));
    expect(after.inbound_journal).toEqual([]);
    expect(after.recent_inbound_ids).toContain('user@im.wechat:9001');
    // 同一批被服务端重投（相同 message_id）→ 去重，不重复交付
    expect(got).toEqual(['journaled']);
    await adapter.stop();
  });

  it('W6: crash-left journal entry replays on start, and server redelivery is deduped', async () => {
    const msg = inboundMessage({
      message_id: 9100,
      item_list: [{ type: 1, text_item: { text: 'from journal' } }],
    });
    writeFileSync(
      statePath(),
      paired({
        inbound_journal: [{ jid: 'j-1', key: 'user@im.wechat:9100', msg }],
        recent_inbound_ids: [],
      }),
    );
    const t = fakeTransport();
    t.on((url) => {
      if (url.includes('getupdates')) return { ret: 0, get_updates_buf: 'buf-1', msgs: [msg] };
      return { ret: 0 };
    });
    const adapter = createWeixinChannelAdapter(ctxFor(statePath()), fastDeps(t));
    const got: Array<{ id: string; content: string }> = [];
    await adapter.start(async (m) => {
      got.push({ id: m.id, content: m.content });
    });
    await flush();
    await adapter.stop();
    expect(got).toEqual([{ id: '9100', content: 'from journal' }]);
    const onDisk = JSON.parse(readFileSync(statePath(), 'utf8'));
    expect(onDisk.inbound_journal).toEqual([]);
    expect(onDisk.recent_inbound_ids).toContain('user@im.wechat:9100');
  });

  it('W6/W7 helpers: normalize ids/journal/quote cache', () => {
    expect(normalizeRecentInboundIds(['a', 'b', 'a', '', 3], 2)).toEqual(['b', 'a']);
    const list: string[] = [];
    rememberInboundIdIn(list, 'a', 2);
    rememberInboundIdIn(list, 'b', 2);
    rememberInboundIdIn(list, 'c', 2);
    expect(list).toEqual(['b', 'c']);
    expect(
      normalizeInboundJournal([
        { jid: 'j1', key: 'k1', msg: { message_id: 1 } },
        { jid: '', key: 'k2', msg: { message_id: 2 } },
        { jid: 'j3', key: 'k3', msg: 'not-object' },
        null,
      ]),
    ).toEqual([{ jid: 'j1', key: 'k1', msg: { message_id: 1 } }]);

    const cache: Record<string, { text: string; ts: number }> = {};
    const base = Date.now();
    rememberQuoteIn(cache, 'u1', [1, 'msg-1'], 'full text', base);
    expect(lookupQuoteIn(cache, 'u1', '1')).toBe('full text');
    expect(lookupQuoteIn(cache, 'u1', 'msg-1')).toBe('full text');
    expect(lookupQuoteIn(cache, 'u2', '1')).toBeUndefined();
    expect(lookupQuoteIn(cache, 'u1', undefined)).toBeUndefined();
    const tooOld = base + 31 * 24 * 3600 * 1000;
    expect(normalizeQuoteCache(cache, 5000, tooOld)).toEqual({});
    expect(
      normalizeQuoteCache(
        { 'u1:1': { text: 'x', ts: base }, 'u1:2': { text: '', ts: base }, 'u1:3': { text: 'y', ts: base + 1 } },
        1,
        base + 500,
      ),
    ).toEqual({ 'u1:3': { text: 'y', ts: base + 1 } });
  });

  it('W7: quote cache backfills quotedText (replacing a partial fragment) from the referenced message', async () => {
    writeFileSync(statePath(), paired({ quote_cache: {} }));
    let polls = 0;
    const first = inboundMessage({
      message_id: 7001,
      item_list: [{ type: 1, text_item: { text: '原问题内容' } }],
    });
    const reply = inboundMessage({
      message_id: 7002,
      item_list: [
        {
          type: 1,
          text_item: { text: '继续追问' },
          ref_msg: { svr_id: '7001', message_item: { text_item: { text: '原问' } } },
        },
      ],
    });
    const t = fakeTransport();
    t.on((url) => {
      if (url.includes('getupdates')) {
        polls += 1;
        return polls === 1
          ? { ret: 0, get_updates_buf: 'buf-1', msgs: [first, reply] }
          : { ret: 0, get_updates_buf: 'buf-1', msgs: [] };
      }
      return { ret: 0 };
    });
    const adapter = createWeixinChannelAdapter(ctxFor(statePath()), fastDeps(t));
    const got: Array<Record<string, unknown>> = [];
    await adapter.start(async (m) => {
      got.push(m as unknown as Record<string, unknown>);
    });
    await flush();
    await adapter.stop();
    expect(got).toHaveLength(2);
    const replyTo = got[1]?.replyTo as Record<string, unknown>;
    expect(replyTo?.messageId).toBe('7001');
    expect(replyTo?.quotedText).toBe('原问题内容');
    const onDisk = JSON.parse(readFileSync(statePath(), 'utf8'));
    expect(onDisk.quote_cache).toBeUndefined();
    const quoteDisk = JSON.parse(readFileSync(`${statePath()}.quotes.json`, 'utf8'));
    expect(quoteDisk['user@im.wechat:7001']?.text).toBe('原问题内容');
  });

  it('W4: typing start fetches a ticket via getconfig + sendtyping 1; stop cancels with the cached ticket', async () => {
    writeFileSync(statePath(), paired());
    const t = fakeTransport();
    let configCalls = 0;
    t.on((url) => {
      if (url.includes('getupdates')) return { ret: 0, msgs: [], get_updates_buf: 'buf-1' };
      if (url.includes('getconfig')) {
        configCalls += 1;
        return { ret: 0, typing_ticket: 'ticket-1' };
      }
      if (url.includes('sendtyping')) return { ret: 0 };
      return { ret: 0 };
    });
    const adapter = createWeixinChannelAdapter(ctxFor(statePath()), fastDeps(t));
    await adapter.start(async () => {});
    adapter.typing?.('user@im.wechat', 'start');
    await flush();
    adapter.typing?.('user@im.wechat', 'stop');
    await flush();
    await adapter.stop();
    expect(configCalls).toBe(1);
    const getconfig = t.calls.find((c) => c.url.includes('getconfig'));
    expect(getconfig?.url).toContain('ilink/bot/getconfig');
    expect(getconfig?.headers.Authorization).toBe('Bearer tok-1');
    expect(getconfig?.body).toMatchObject({
      ilink_user_id: 'user@im.wechat',
      base_info: { channel_version: '2.4.10/octopi' },
    });
    const typingCalls = t.calls.filter((c) => c.url.includes('sendtyping'));
    expect(typingCalls.map((c) => c.body?.status)).toEqual([1, 2]);
    expect(typingCalls[0]?.body).toMatchObject({
      ilink_user_id: 'user@im.wechat',
      typing_ticket: 'ticket-1',
      status: 1,
    });
    expect(typingCalls[1]?.body).toMatchObject({ typing_ticket: 'ticket-1', status: 2 });
  });

  it('W4: typing failures are silent (no getconfig ticket → no sendtyping; unpaired → no calls)', async () => {
    // unpaired adapter: typing is a no-op
    const t0 = fakeTransport();
    const unpaired = createWeixinChannelAdapter(ctxFor(join(root, 'unpaired-state.json')), fastDeps(t0));
    await unpaired.start(async () => {});
    unpaired.typing?.('user@im.wechat', 'start');
    await flush();
    await unpaired.stop();
    expect(t0.calls).toHaveLength(0);

    // paired but getconfig refuses (ret != 0): returns no ticket → no sendtyping, nothing thrown
    writeFileSync(statePath(), paired());
    const t = fakeTransport();
    t.on((url) => {
      if (url.includes('getupdates')) return { ret: 0, msgs: [], get_updates_buf: 'buf-1' };
      if (url.includes('getconfig')) return { ret: -1, errmsg: 'config unavailable' };
      return { ret: 0 };
    });
    const adapter = createWeixinChannelAdapter(ctxFor(statePath()), fastDeps(t));
    await adapter.start(async () => {});
    expect(() => adapter.typing?.('user@im.wechat', 'start')).not.toThrow();
    await flush();
    adapter.typing?.('user@im.wechat', 'stop');
    await flush();
    await adapter.stop();
    expect(t.calls.some((c) => c.url.includes('getconfig'))).toBe(true);
    expect(t.calls.some((c) => c.url.includes('sendtyping'))).toBe(false);
  });

  it('W10: escapeMarkdownUnderscore is opt-in, preserves code, and transforms the sent text', async () => {
    expect(parseOptions({}).escapeMarkdownUnderscore).toBe(false);
    expect(parseOptions({ escapeMarkdownUnderscore: true }).escapeMarkdownUnderscore).toBe(true);
    expect(() => parseOptions({ escapeMarkdownUnderscore: 'yes' })).toThrow(/escapeMarkdownUnderscore/);
    expect(escapeUnderscoreForWeixin('use_channel_name here')).toBe('use＿channel＿name here');
    expect(escapeUnderscoreForWeixin('run `a_b` then __bold__')).toBe('run `a_b` then ＿＿bold＿＿');
    expect(escapeUnderscoreForWeixin('```js\na_b\n```\nplain_x')).toBe('```js\na_b\n```\nplain＿x');
    expect(escapeUnderscoreForWeixin('no underscores')).toBe('no underscores');

    writeFileSync(statePath(), paired());
    const t = fakeTransport();
    t.on((url) => {
      if (url.includes('getupdates')) return { ret: 0, msgs: [], get_updates_buf: 'buf-1' };
      if (url.includes('sendmessage')) return { ret: 0, message_id: 55 };
      return { ret: 0 };
    });
    const adapter = createWeixinChannelAdapter(
      ctxFor(statePath(), { escapeMarkdownUnderscore: true }),
      fastDeps(t),
    );
    await adapter.start(async () => {});
    await adapter.send({
      channel: 'weixin',
      conversationId: 'user@im.wechat',
      content: 'file_name 与 `snake_case`',
    });
    await adapter.stop();
    const sent = t.calls.find((c) => c.url.includes('sendmessage'));
    expect((sent?.body?.msg as { item_list: Array<{ text_item: { text: string } }> }).item_list[0]?.text_item.text).toBe(
      'file＿name 与 `snake_case`',
    );
  });
});
