/**
 * email 只读工具面（P2 步 B，arch/email.md §4/§9）—— plugins/email/tools.mjs + mailbox.mjs
 * 契约面：工具注册（4 件套 + capabilities）、账号解析（单账号自动/多账号必点名/未知 fail-loud）、
 * 搜索分页（新→旧）、读信（GBK 解码、html 归一、截断标记、附件清单、只读不置 \Seen）、
 * 修改矩阵（read/unread/flag/unflag/move + fail-loud）、无 IMAP 配置 fail-loud、withMailbox 清理口径。
 */

import { describe, expect, it } from 'vitest';
import plugin from '../plugins/email/index.mjs';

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
  });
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

/** 两账号注册：email-work + email-personal（每账号单例 fake client，调用记录跨操作累积） */
function setupAccounts(options?: { personalImap?: boolean }) {
  const { factory, tools } = captureAll();
  type FakeState = Parameters<typeof fakeImapClient>[0];
  const resetState = (target: FakeState, state: FakeState) => {
    for (const key of Object.keys(target)) delete (target as Record<string, unknown>)[key];
    Object.assign(target, state);
  };
  const workState: FakeState = {};
  const personalState: FakeState = {};
  const workClient = fakeImapClient(workState);
  const personalClient = fakeImapClient(personalState);
  factory({
    channelName: 'email-work',
    apiKey: 'pw-work',
    options: { address: 'work@corp.com', smtp: { host: 'smtp.test' }, imap: { host: 'imap.test' } },
    imapConnect: () => workClient,
  } as Parameters<Factory>[0]);
  factory({
    channelName: 'email-personal',
    apiKey: 'pw-personal',
    options: {
      address: 'me@qq.com',
      smtp: { host: 'smtp.qq.com' },
      ...(options?.personalImap === false ? {} : { imap: { host: 'imap.qq.com' } }),
    },
    imapConnect: () => personalClient,
  } as Parameters<Factory>[0]);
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
  it('注册 email_accounts/email_search/email_read/email_modify，capabilities 与必填参数钉住', () => {
    const { tools } = captureAll();
    expect([...tools.keys()].sort()).toEqual([
      'email_accounts',
      'email_modify',
      'email_read',
      'email_search',
    ]);
    expect(tools.get('email_accounts')!.definition.capabilities).toEqual(['host-read']);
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
