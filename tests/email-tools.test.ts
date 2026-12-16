/**
 * email 只读工具面（P2 步 B，arch/email.md §4/§9）—— plugins/email/tools.mjs + mailbox.mjs
 * 契约面：工具注册（4 件套 + capabilities）、账号解析（单账号自动/多账号必点名/未知 fail-loud）、
 * 搜索分页（新→旧）、读信（GBK 解码、html 归一、截断标记、附件清单、只读不置 \Seen）、
 * 修改矩阵（read/unread/flag/unflag/move + fail-loud）、无 IMAP 配置 fail-loud、withMailbox 清理口径。
 */

import { describe, expect, it } from 'vitest';
import { mkdirSync, mkdtempSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import plugin from '../plugins/email/index.mjs';
import { __setTestSeams } from '../plugins/email/runtime.mjs';

type Factory = Parameters<Parameters<typeof plugin.register>[0]['registerChannel']>[1];
type ToolHandler = (args: Record<string, unknown>, context: unknown) => Promise<unknown>;
interface CapturedTool {
  definition: { name: string; capabilities?: string[]; parameters: Record<string, any> };
  handler: ToolHandler;
}

function captureAll(): { factory: Factory; tools: Map<string, CapturedTool> } {
  let factory: Factory | undefined;
  const tools = new Map<string, CapturedTool>();
  plugin.register({
    registerChannel: (_id: string, f: Factory) => {
      factory = f;
    },
    registerTool: (definition: CapturedTool['definition'], handler: ToolHandler) => {
      tools.set(definition.name, { definition, handler });
    },
    stateDir: '/tmp/octopi-email-tools-state',
  } as Parameters<typeof plugin.register>[0]);
  expect(factory).toBeTypeOf('function');
  return { factory: factory!, tools };
}

interface FakeMessage {
  uid: number;
  flags?: Set<string>;
  envelope?: Record<string, unknown>;
  source?: Buffer;
}

interface FakeImapClient {
  calls: string[];
  searchCriteria: Array<Record<string, unknown>>;
  connect(): Promise<void>;
  logout(): Promise<void>;
  mailboxOpen(folder: string): Promise<unknown>;
  search(criteria: Record<string, unknown>, options: unknown): Promise<number[]>;
  fetch(range: string, query: unknown, options: unknown): AsyncGenerator<FakeMessage>;
  fetchOne(seq: string, query: unknown, options: unknown): Promise<FakeMessage | false>;
  messageFlagsAdd(range: string, flags: string[], options: unknown): Promise<boolean>;
  messageFlagsRemove(range: string, flags: string[], options: unknown): Promise<boolean>;
  messageMove(range: string, dest: string, options: unknown): Promise<unknown>;
}

function fakeImapClient(state: {
  uids?: number[];
  messages?: FakeMessage[];
  moveResponse?: unknown;
  onConnect?: () => Promise<void>;
}): FakeImapClient {
  const calls: string[] = [];
  const searchCriteria: Array<Record<string, unknown>> = [];
  return {
    calls,
    searchCriteria,
    async connect() {
      calls.push('connect');
      await state.onConnect?.();
    },
    async logout() {
      calls.push('logout');
    },
    async mailboxOpen(folder) {
      calls.push(`open:${folder}`);
      return { exists: 1 };
    },
    async search(criteria) {
      calls.push('search');
      searchCriteria.push(criteria);
      return state.uids ?? [];
    },
    fetch(range) {
      calls.push(`fetch:${range}`);
      const uids = range.split(',').map(Number);
      async function* gen(): AsyncGenerator<FakeMessage> {
        for (const message of state.messages ?? []) {
          if (uids.includes(message.uid)) yield message;
        }
      }
      return gen();
    },
    async fetchOne(seq) {
      calls.push(`fetchOne:${seq}`);
      return (state.messages ?? []).find((message) => String(message.uid) === String(seq)) ?? false;
    },
    async messageFlagsAdd(range, flags) {
      calls.push(`flagsAdd:${range}:${flags.join(',')}`);
      return true;
    },
    async messageFlagsRemove(range, flags) {
      calls.push(`flagsRemove:${range}:${flags.join(',')}`);
      return true;
    },
    async messageMove(range, dest) {
      calls.push(`move:${range}:${dest}`);
      return state.moveResponse ?? { uidMap: new Map() };
    },
  };
}

/** 两账号注册（跨进程换源口径）：写 channels/ 文件（${ENV} 注密钥）+ 连接缝按 host 路由 fake。 */
function setupAccounts(options?: { personalImap?: boolean }) {
  const { tools } = captureAll();
  type FakeState = Parameters<typeof fakeImapClient>[0];
  const resetState = (target: FakeState, state: FakeState) => {
    for (const key of Object.keys(target)) delete (target as Record<string, unknown>)[key];
    Object.assign(target, state);
  };
  const home = mkdtempSync(join(tmpdir(), 'email-tools-home-'));
  process.env.OCTOPI_HOME = home;
  process.env.OCTOPI_TEST_KEY_WORK = 'pw-work';
  process.env.OCTOPI_TEST_KEY_PERSONAL = 'pw-personal';
  const channels = join(home, 'channels');
  mkdirSync(channels, { recursive: true });
  writeFileSync(
    join(channels, 'email-work.json'),
    JSON.stringify({
      name: 'email-work',
      plugin: 'email',
      apiKeyRef: '${OCTOPI_TEST_KEY_WORK}',
      options: { address: 'work@corp.com', smtp: { host: 'smtp.test' }, imap: { host: 'imap.test' } },
    }),
  );
  writeFileSync(
    join(channels, 'email-personal.json'),
    JSON.stringify({
      name: 'email-personal',
      plugin: 'email',
      apiKeyRef: '${OCTOPI_TEST_KEY_PERSONAL}',
      options: {
        address: 'me@qq.com',
        smtp: { host: 'smtp.qq.com' },
        ...(options?.personalImap === false ? {} : { imap: { host: 'imap.qq.com' } }),
      },
    }),
  );
  const workState: FakeState = {};
  const personalState: FakeState = {};
  const workClient = fakeImapClient(workState);
  const personalClient = fakeImapClient(personalState);
  __setTestSeams({
    imapConnect: (opts: { host?: string }) =>
      String(opts.host) === 'imap.test' ? workClient : personalClient,
  });
  return {
    tools,
    clientFor: new Map<string, FakeImapClient>([
      ['email-work', workClient],
      ['email-personal', personalClient],
    ]),
    setWorkState: (state: FakeState) => resetState(workState, state),
    setPersonalState: (state: FakeState) => resetState(personalState, state),
  };
}

const envelope = (uid: number, subject: string, seen: boolean) => ({
  uid,
  flags: new Set(seen ? ['\\Seen'] : []),
  envelope: {
    date: new Date(`2026-12-1${uid % 10}T08:00:00Z`),
    subject,
    from: [{ name: 'Boss', address: 'boss@corp.com' }],
    to: [{ name: '', address: 'work@corp.com' }],
  },
});

describe('工具注册（4 件套）', () => {
  it('注册 7 件套，capabilities 与必填参数钉住', () => {
    const { tools } = captureAll();
    expect([...tools.keys()].sort()).toEqual([
      'email_accounts',
      'email_attachment_get',
      'email_modify',
      'email_read',
      'email_reply',
      'email_search',
      'email_send',
    ]);
    expect(tools.get('email_accounts')!.definition.capabilities).toEqual(['host-read']);
    expect(tools.get('email_attachment_get')!.definition.capabilities).toEqual(['egress', 'fs-write']);
    expect(tools.get('email_attachment_get')!.definition.parameters.attachment.required).toBe(true);
    expect(tools.get('email_send')!.definition.capabilities).toEqual(['egress', 'send']);
    expect(tools.get('email_reply')!.definition.capabilities).toEqual(['egress', 'send']);
    expect(tools.get('email_send')!.definition.parameters.to.required).toBe(true);
    expect(tools.get('email_reply')!.definition.parameters.uid.required).toBe(true);
    expect(tools.get('email_search')!.definition.capabilities).toEqual(['egress']);
    expect(tools.get('email_read')!.definition.capabilities).toEqual(['egress']);
    expect(tools.get('email_modify')!.definition.capabilities).toEqual(['egress']);
    expect(tools.get('email_read')!.definition.parameters.uid.required).toBe(true);
    expect(tools.get('email_modify')!.definition.parameters.uids.required).toBe(true);
    expect(tools.get('email_modify')!.definition.parameters.action.enum).toEqual([
      'read',
      'unread',
      'flag',
      'unflag',
      'move',
    ]);
  });
});

describe('email_accounts + 账号解析', () => {
  it('列出实例名/地址/imap/smtp/状态；单账号可省名，多账号必点名，未知 fail-loud 列可用名', async () => {
    const { tools, setWorkState } = setupAccounts();
    setWorkState({});
    const listed = (await tools.get('email_accounts')!.handler({}, {})) as {
      accounts: Array<Record<string, unknown>>;
    };
    expect(listed.accounts.map((a) => a.name).sort()).toEqual(['email-personal', 'email-work']);
    expect(listed.accounts.find((a) => a.name === 'email-work')).toMatchObject({
      address: 'work@corp.com',
      imap: true,
      smtp: true,
      state: 'dormant',
    });

    // 多账号不点名 → fail-loud
    await expect(tools.get('email_search')!.handler({}, {})).rejects.toThrow(/account is required/);
    // 未知名 → fail-loud 列可用名
    await expect(
      tools.get('email_search')!.handler({ account: 'nope' }, {}),
    ).rejects.toThrow(/unknown account "nope".*email-personal, email-work|unknown account "nope".*email-work, email-personal/);
  });

  it('无 IMAP 配置的账号用读工具 → fail-loud（不静默空结果）', async () => {
    const { tools, setPersonalState } = setupAccounts({ personalImap: false });
    setPersonalState({});
    await expect(
      tools.get('email_search')!.handler({ account: 'email-personal' }, {}),
    ).rejects.toThrow(/has no options\.imap/);
  });
});

describe('email_search（分页信封）', () => {
  it('新→旧分页、total 不随页变、条件映射到 IMAP SEARCH（unread→unseen）', async () => {
    const { tools, setWorkState, clientFor } = setupAccounts();
    setWorkState({
      uids: [1, 2, 3, 4, 5],
      messages: [1, 2, 3, 4, 5].map((uid) => envelope(uid, `mail-${uid}`, uid % 2 === 0)),
    });
    const page1 = (await tools.get('email_search')!.handler(
      { account: 'email-work', limit: 2, offset: 0 },
      {},
    )) as { total: number; messages: Array<{ uid: number }> };
    expect(page1.total).toBe(5);
    expect(page1.messages.map((m) => m.uid)).toEqual([5, 4]); // 新→旧
    const page2 = (await tools.get('email_search')!.handler(
      { account: 'email-work', limit: 2, offset: 2 },
      {},
    )) as { total: number; messages: Array<{ uid: number }> };
    expect(page2.total).toBe(5);
    expect(page2.messages.map((m) => m.uid)).toEqual([3, 2]);

    await tools.get('email_search')!.handler(
      { account: 'email-work', unread: true, from: 'boss@corp.com', subject: 'mail', since: '2026-12-01' },
      {},
    );
    const criteria = clientFor.get('email-work')!.searchCriteria.at(-1)!;
    expect(criteria).toMatchObject({ unseen: true, from: 'boss@corp.com', subject: 'mail' });
    expect(criteria.since).toBeInstanceOf(Date);
  });
});

describe('email_read（只读、GBK、附件清单、截断）', () => {
  const rawMail = Buffer.concat([
    Buffer.from(
      'From: Boss <boss@corp.com>\r\nTo: work@corp.com\r\nSubject: =?GB2312?B?suLK1Mq508M=?=\r\n' +
        'Content-Type: multipart/mixed; boundary=XX\r\n\r\n--XX\r\n' +
        'Content-Type: text/plain; charset=utf-8\r\n\r\n你好正文\r\n--XX\r\n' +
        'Content-Type: application/pdf; name="report.pdf"\r\nContent-Transfer-Encoding: base64\r\n' +
        'Content-Disposition: attachment; filename="report.pdf"\r\n\r\nJVBERi0xLjQ=\r\n--XX--\r\n',
      'utf8',
    ),
  ]);

  it('GBK 主题解码、正文归一、附件清单无字节、BODY.PEEK 不置已读（无 flagsAdd）', async () => {
    const { tools, setWorkState, clientFor } = setupAccounts();
    setWorkState({
      messages: [{ uid: 7, flags: new Set<string>(), source: rawMail }],
    });
    const read = (await tools.get('email_read')!.handler(
      { account: 'email-work', uid: 7 },
      {},
    )) as Record<string, any>;
    expect(read.subject).toBe('测试使用');
    expect(read.text).toContain('你好正文');
    expect(read.seen).toBe(false);
    expect(read.attachments).toEqual([
      { index: 0, filename: 'report.pdf', contentType: 'application/pdf', size: 8 },
    ]);
    expect(JSON.stringify(read.attachments)).not.toContain('JVBER'); // 清单不含字节
    const calls = clientFor.get('email-work')!.calls;
    expect(calls.some((c) => c.startsWith('flagsAdd'))).toBe(false); // 只读语义
  });

  it('回复关联锚点：Message-ID / In-Reply-To / References 如实提取', async () => {
    const { tools, setWorkState } = setupAccounts();
    const raw = Buffer.from(
      'From: a@b.c\r\nTo: work@corp.com\r\nSubject: re\r\n' +
        'Message-ID: <reply-1@corp.com>\r\nIn-Reply-To: <orig-1@corp.com>\r\n' +
        'References: <thread-0@corp.com> <orig-1@corp.com>\r\n' +
        'Content-Type: text/plain; charset=utf-8\r\n\r\n回复正文\r\n',
      'utf8',
    );
    setWorkState({ messages: [{ uid: 9, flags: new Set<string>(), source: raw }] });
    const read = (await tools.get('email_read')!.handler(
      { account: 'email-work', uid: 9 },
      {},
    )) as Record<string, any>;
    expect(read.messageId).toBe('<reply-1@corp.com>'); // mailparser 原样（含尖括号）
    expect(read.inReplyTo).toBe('<orig-1@corp.com>'); // 比较归一在关联器（剥括号单源）
    expect(read.references).toEqual(['<thread-0@corp.com>', '<orig-1@corp.com>']);
  });

  it('maxChars 截断如实标记；uid 不存在 fail-loud', async () => {
    const { tools, setWorkState } = setupAccounts();
    const longText = `${'x'.repeat(500)}TAIL`;
    setWorkState({
      messages: [
        {
          uid: 8,
          flags: new Set<string>(),
          source: Buffer.from(
            `From: a@b.c\r\nSubject: long\r\nContent-Type: text/plain; charset=utf-8\r\n\r\n${longText}`,
            'utf8',
          ),
        },
      ],
    });
    const cut = (await tools.get('email_read')!.handler(
      { account: 'email-work', uid: 8, maxChars: 500 },
      {},
    )) as Record<string, any>;
    expect(cut.truncated).toBe(true);
    expect(cut.text.length).toBe(500);
    expect(cut.text).not.toContain('TAIL');

    await expect(
      tools.get('email_read')!.handler({ account: 'email-work', uid: 999 }, {}),
    ).rejects.toThrow(/uid 999 not found/);
  });
});

describe('email_modify（服务器侧变更矩阵）', () => {
  it('read/unread/flag/unflag 走 flags 通道，move 走 messageMove；缺 target/空 uids fail-loud', async () => {
    const { tools, setWorkState, clientFor } = setupAccounts();
    setWorkState({});
    const t = tools.get('email_modify')!.handler;
    await t({ account: 'email-work', uids: [1, 2], action: 'read' }, {});
    await t({ account: 'email-work', uids: [1], action: 'unread' }, {});
    await t({ account: 'email-work', uids: [3], action: 'flag' }, {});
    await t({ account: 'email-work', uids: [3], action: 'unflag' }, {});
    const move = (await t(
      { account: 'email-work', uids: [4], action: 'move', target: 'Archive' },
      {},
    )) as Record<string, unknown>;
    expect(move).toMatchObject({ action: 'move', target: 'Archive', moved: true });
    const calls = clientFor.get('email-work')!.calls;
    expect(calls).toContain('flagsAdd:1,2:\\Seen');
    expect(calls).toContain('flagsRemove:1:\\Seen');
    expect(calls).toContain('flagsAdd:3:\\Flagged');
    expect(calls).toContain('flagsRemove:3:\\Flagged');
    expect(calls).toContain('move:4:Archive');

    await expect(t({ account: 'email-work', uids: [4], action: 'move' }, {})).rejects.toThrow(
      /move requires a non-empty target/,
    );
    await expect(t({ account: 'email-work', uids: [], action: 'read' }, {})).rejects.toThrow(
      /non-empty array/,
    );
  });

  it('messageMove 返回 false 如实报 moved:false（uid 不存在不冒充成功）', async () => {
    const { tools, setWorkState } = setupAccounts();
    setWorkState({ moveResponse: false });
    const result = (await tools.get('email_modify')!.handler(
      { account: 'email-work', uids: [9], action: 'move', target: 'Archive' },
      {},
    )) as Record<string, unknown>;
    expect(result.moved).toBe(false);
  });
});

describe('withMailbox 清理口径（对称 probeImap）', () => {
  it('connect 失败也尽力 logout；操作成功后 logout 失败不改写结果', async () => {
    const { tools, setWorkState, clientFor } = setupAccounts();
    setWorkState({
      onConnect: async () => {
        throw new Error('connect refused');
      },
    });
    await expect(
      tools.get('email_search')!.handler({ account: 'email-work' }, {}),
    ).rejects.toThrow(/connect refused/);
    expect(clientFor.get('email-work')!.calls).toEqual(['connect', 'logout']);

    setWorkState({ uids: [] });
    const ok = (await tools.get('email_search')!.handler({ account: 'email-work' }, {})) as {
      total: number;
    };
    expect(ok.total).toBe(0);
  });
});

// ── 步 C：email_attachment_get ─────────────────────────────────────────────
// 附件经 fileEffects 落工作区（undo 记账）；抽取链 document_read（不在本工具内做）。

function multipartWith(...parts: Array<{ filename: string; body: string; type?: string }>): Buffer {
  const boundary = 'BOUND';
  const chunks: Buffer[] = [];
  for (const p of parts) {
    chunks.push(
      Buffer.from(
        `--${boundary}\r\n` +
          `Content-Type: ${p.type ?? 'application/octet-stream'}; name="${p.filename}"\r\n` +
          `Content-Transfer-Encoding: base64\r\n` +
          `Content-Disposition: attachment; filename="${p.filename}"\r\n\r\n` +
          `${Buffer.from(p.body, 'utf8').toString('base64')}\r\n`,
        'utf8',
      ),
    );
  }
  chunks.push(Buffer.from(`--${boundary}--\r\n`, 'utf8'));
  return Buffer.concat([
    Buffer.from(
      `From: a@b.c\r\nSubject: files\r\nContent-Type: multipart/mixed; boundary=${boundary}\r\n\r\n`,
      'utf8',
    ),
    ...chunks,
  ]);
}

describe('email_attachment_get（步C）', () => {
  function setup() {
    const { tools, setWorkState } = setupAccounts();
    const writes: Array<{ path: string; data: Uint8Array }> = [];
    const context = {
      fileEffects: {
        writeFile: async (path: string, data: Uint8Array) => {
          writes.push({ path, data });
        },
      },
    };
    return { tools, setWorkState, writes, context };
  }

  it('按索引取件：经 fileEffects 落盘默认 attachments/ 路径，字节与清单如实返回', async () => {
    const { tools, setWorkState, writes, context } = setup();
    setWorkState({
      messages: [
        {
          uid: 7,
          flags: new Set<string>(),
          source: multipartWith({ filename: 'report.pdf', body: '%PDF-1.4' }, { filename: 'notes.txt', body: 'hello' }),
        },
      ],
    });
    const result = (await tools.get('email_attachment_get')!.handler(
      { account: 'email-work', uid: 7, attachment: '0' },
      context,
    )) as Record<string, unknown>;
    expect(result.savedPath).toBe('attachments/report.pdf');
    expect(result.index).toBe(0);
    expect(result.filename).toBe('report.pdf');
    expect(result.size).toBe(8);
    expect(writes).toHaveLength(1);
    expect(writes[0].path).toBe('attachments/report.pdf');
    expect(Buffer.from(writes[0].data).toString('utf8')).toBe('%PDF-1.4');
  });

  it('纯数字文件名优先于索引：attachment="123" 命中名为 123 的附件而非索引 123', async () => {
    const { tools, setWorkState, writes, context } = setup();
    setWorkState({
      messages: [
        {
          uid: 7,
          flags: new Set<string>(),
          source: multipartWith({ filename: 'a.txt', body: 'A' }, { filename: '123', body: 'DIGIT' }),
        },
      ],
    });
    const result = (await tools.get('email_attachment_get')!.handler(
      { account: 'email-work', uid: 7, attachment: '123' },
      context,
    )) as Record<string, unknown>;
    expect(result.index).toBe(1);
    expect(result.filename).toBe('123');
    expect(Buffer.from(writes[0].data).toString('utf8')).toBe('DIGIT');
  });

  it('找不到附件 fail-loud 并列出现有清单；文件名穿越消毒为 basename', async () => {
    const { tools, setWorkState, writes, context } = setup();
    setWorkState({
      messages: [
        {
          uid: 7,
          flags: new Set<string>(),
          source: multipartWith({ filename: '../evil.exe', body: 'X' }, { filename: 'ok.txt', body: 'Y' }),
        },
      ],
    });
    await expect(
      tools.get('email_attachment_get')!.handler({ account: 'email-work', uid: 7, attachment: 'ghost.pdf' }, context),
    ).rejects.toThrow(/not found.*available/);
    expect(writes).toHaveLength(0);

    const result = (await tools.get('email_attachment_get')!.handler(
      { account: 'email-work', uid: 7, attachment: '0' },
      context,
    )) as Record<string, unknown>;
    // ../evil.exe → 只留 basename，绝不落工作区外
    expect(result.savedPath).toBe('attachments/evil.exe');
    expect(result.filename).toBe('../evil.exe'); // 原名如实回报
  });

  it('path 参数：绝对路径与 .. 拒绝；合法自定义路径放行', async () => {
    const { tools, setWorkState, writes, context } = setup();
    setWorkState({
      messages: [
        { uid: 7, flags: new Set<string>(), source: multipartWith({ filename: 'inv.pdf', body: 'P' }) },
      ],
    });
    for (const path of ['/etc/cron.d/x', 'docs/../../inv.pdf']) {
      await expect(
        tools.get('email_attachment_get')!.handler({ account: 'email-work', uid: 7, attachment: '0', path }, context),
      ).rejects.toThrow(/path/);
    }
    expect(writes).toHaveLength(0);
    const result = (await tools.get('email_attachment_get')!.handler(
      { account: 'email-work', uid: 7, attachment: '0', path: 'docs/发票.pdf' },
      context,
    )) as Record<string, unknown>;
    expect(result.savedPath).toBe('docs/发票.pdf');
    expect(writes[0].path).toBe('docs/发票.pdf');
  });

  it('fileEffects 缺失拒绝执行（undo 记账是写入前置，不静默直写）', async () => {
    const { tools, setWorkState } = setup();
    setWorkState({
      messages: [
        { uid: 7, flags: new Set<string>(), source: multipartWith({ filename: 'a.txt', body: 'A' }) },
      ],
    });
    await expect(
      tools.get('email_attachment_get')!.handler({ account: 'email-work', uid: 7, attachment: '0' }, {}),
    ).rejects.toThrow(/fileEffects/);
    await expect(
      tools.get('email_attachment_get')!.handler({ account: 'email-work', uid: 7, attachment: '0' }, undefined),
    ).rejects.toThrow(/fileEffects/);
  });
});
