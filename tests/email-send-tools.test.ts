import { describe, expect, it } from 'vitest';
import { mkdtemp, readFile, writeFile, mkdir } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import plugin from '../plugins/email/index.mjs';
import { __setTestSeams } from '../plugins/email/runtime.mjs';
import { appendSendAudit } from '../plugins/email/send-audit.mjs';

type Factory = Parameters<Parameters<typeof plugin.register>[0]['registerChannel']>[1];
type ToolHandler = (args: Record<string, unknown>, context: unknown) => Promise<unknown>;
type ToolDef = { name: string; capabilities: string[]; parameters: Record<string, { required?: boolean }> };

interface SentMail {
  data: Record<string, unknown>;
}

function fakeSmtp(sent: SentMail[]) {
  return {
    sendMail(message: Record<string, unknown>) {
      sent.push({ data: message });
      return Promise.resolve({ messageId: '<sent@fake>' });
    },
    close() {},
  };
}

function fakeImapClient(original: Record<string, unknown>) {
  const calls: string[] = [];
  return {
    calls,
    async connect() {
      calls.push('connect');
    },
    async logout() {
      calls.push('logout');
    },
    async mailboxOpen(folder: string) {
      calls.push(`open:${folder}`);
      return { exists: 1 };
    },
    async fetchOne(seq: string) {
      calls.push(`fetchOne:${seq}`);
      return { uid: Number(seq), flags: new Set<string>(), source: original.source };
    },
  };
}

async function setup(options?: {
  sendConfirm?: string;
  allow?: string[];
  sendAuditPath?: string;
}) {
  const base = await mkdtemp(join(tmpdir(), 'email-send-'));
  const stateDir = join(base, 'state');
  await mkdir(stateDir, { recursive: true });
  const workspace = join(base, 'ws');
  await mkdir(workspace, { recursive: true });
  const auditPath = options?.sendAuditPath ?? join(base, 'audit', 'notifications.jsonl');

  let factory: Factory | undefined;
  const tools = new Map<string, { definition: ToolDef; handler: ToolHandler }>();
  plugin.register({
    registerChannel: (_id: string, f: Factory) => {
      factory = f;
    },
    registerTool: (definition: ToolDef, handler: ToolHandler) => {
      tools.set(definition.name, { definition, handler });
    },
    stateDir,
    ensureStateDir: async () => stateDir,
    pluginConfig: { sendAuditPath: auditPath },
  } as Parameters<typeof plugin.register>[0]);

  const sent: SentMail[] = [];
  // 跨进程换源口径：账号落 channels/ 文件（${ENV} 注密钥）；连接器走测试缝
  process.env.OCTOPI_HOME = base;
  process.env.OCTOPI_TEST_SEND_KEY = 'pw';
  const channels = join(base, 'channels');
  await mkdir(channels, { recursive: true });
  await writeFile(
    join(channels, 'email-work.json'),
    JSON.stringify({
      name: 'email-work',
      plugin: 'email',
      apiKeyRef: '${OCTOPI_TEST_SEND_KEY}',
      options: {
        address: 'me@corp.com',
        smtp: { host: 'smtp.test' },
        ...(options?.allow ? { contacts: { allow: options.allow } } : {}),
        ...(options?.sendConfirm ? { sendConfirm: options.sendConfirm } : {}),
      },
    }),
  );
  __setTestSeams({ createTransport: () => fakeSmtp(sent) });

  return { base, stateDir, workspace, auditPath, tools, sent };
}

const originalSource = Buffer.from(
  [
    'From: Boss <boss@corp.com>',
    'To: me@corp.com, team@corp.com',
    'Cc: cc@corp.com',
    'Subject: Q4 review',
    'Message-ID: <orig@corp.com>',
    // 多引用头：钉 mailparser 归一化（空白拆分）与 reply 线程串联
    'References: <r1@x> <r2@x>',
    'Content-Type: text/plain; charset=utf-8',
    '',
    'Please review.',
  ].join('\r\n'),
  'utf8',
);

interface HandlerContext {
  cwd: string;
  unattended?: boolean;
  confirmEffect?: (intent: Record<string, unknown>) => Promise<unknown>;
}

async function auditRows(auditPath: string): Promise<Array<Record<string, any>>> {
  try {
    const raw = await readFile(auditPath, 'utf8');
    return raw
      .split('\n')
      .filter((line) => line.trim())
      .map((line) => JSON.parse(line));
  } catch {
    return [];
  }
}

describe('email_send · 发送授权第二级端到端', () => {
  it('recipients-known + 白名单命中 → 自动发，无 HITL；审计 sent + 地址簿积累', async () => {
    const t = await setup({ allow: ['@partner.com'] });
    const result = (await t.tools.get('email_send')!.handler(
      { to: ['friend@partner.com'], subject: 'Hi', text: 'Hello there' },
      { cwd: t.workspace } satisfies HandlerContext,
    )) as Record<string, any>;
    expect(result.sent).toBe(true);
    expect(result.decision).toBe('allow');
    expect(t.sent).toHaveLength(1);
    const rows = await auditRows(t.auditPath);
    expect(rows).toHaveLength(1);
    expect(rows[0].type).toBe('email_send');
    expect(rows[0].detail.result).toBe('sent');
    expect(rows[0].detail.to).toBe('friend@partner.com');
    // 地址簿积累：再次发送无需白名单
    const again = (await t.tools.get('email_send')!.handler(
      { to: ['friend@partner.com'], subject: 'Re: Hi', text: 'Again' },
      { cwd: t.workspace } satisfies HandlerContext,
    )) as Record<string, any>;
    expect(again.decision).toBe('allow');
  });

  it('未知收件人 → confirmEffect 收到预览；approve 后发送，approver 归因入审计', async () => {
    const t = await setup({});
    const seen: Array<Record<string, unknown>> = [];
    const result = (await t.tools.get('email_send')!.handler(
      { to: ['stranger@y.com'], subject: 'Q', text: 'body' },
      {
        cwd: t.workspace,
        confirmEffect: async (intent) => {
          seen.push(intent);
          return { decision: 'approve', approver: 'user' };
        },
      } satisfies HandlerContext,
    )) as Record<string, any>;
    expect(result.sent).toBe(true);
    expect(result.decision).toBe('confirm');
    expect(String(seen[0].description)).toContain('stranger@y.com');
    const rows = await auditRows(t.auditPath);
    expect(rows[0].detail.approver).toBe('user');
  });

  it('approve 拒绝 → 不发送、fail-loud、审计 denied', async () => {
    const t = await setup({});
    await expect(
      t.tools.get('email_send')!.handler(
        { to: ['stranger@y.com'], subject: 'Q', text: 'body' },
        {
          cwd: t.workspace,
          confirmEffect: async () => 'deny',
        } satisfies HandlerContext,
      ),
    ).rejects.toThrow(/denied by approver/);
    expect(t.sent).toHaveLength(0);
    const rows = await auditRows(t.auditPath);
    expect(rows[0].detail.result).toBe('denied');
  });

  it('需要审批但 confirmEffect 缺失 → 拒绝执行（fail-loud），不发送', async () => {
    const t = await setup({});
    await expect(
      t.tools.get('email_send')!.handler(
        { to: ['stranger@y.com'], subject: 'Q', text: 'body' },
        { cwd: t.workspace } satisfies HandlerContext,
      ),
    ).rejects.toThrow(/no confirmEffect/);
    expect(t.sent).toHaveLength(0);
  });

  it('unattended + always 模式 → 拒绝并 fail-loud 记账（无审批者）', async () => {
    const t = await setup({ sendConfirm: 'always', allow: ['@corp.com'] });
    await expect(
      t.tools.get('email_send')!.handler(
        { to: ['known@corp.com'], subject: 'job report', text: 'auto' },
        { cwd: t.workspace, unattended: true } satisfies HandlerContext,
      ),
    ).rejects.toThrow(/denied.*unattended/s);
    expect(t.sent).toHaveLength(0);
    const rows = await auditRows(t.auditPath);
    expect(rows[0].detail.result).toBe('denied');
  });

  it('无条件升格：可执行附件即使收件人 known 也走审批', async () => {
    const t = await setup({ allow: ['@corp.com'] });
    await writeFile(join(t.workspace, 'run.bat'), 'echo hi', 'utf8');
    const seen: Array<Record<string, unknown>> = [];
    await t.tools.get('email_send')!.handler(
      {
        to: ['known@corp.com'],
        subject: 'tool',
        text: 'see attach',
        attachments: ['run.bat'],
      },
      {
        cwd: t.workspace,
        confirmEffect: async (intent) => {
          seen.push(intent);
          return 'approve';
        },
      } satisfies HandlerContext,
    );
    expect(seen).toHaveLength(1);
    expect(String(seen[0].description)).toContain('run.bat');
  });

  it('附件路径闸：绝对路径与 .. 拒绝；合法附件落信（字节完整）', async () => {
    const t = await setup({ allow: ['@corp.com'] });
    await writeFile(join(t.workspace, 'note.txt'), 'content-bytes', 'utf8');
    await expect(
      t.tools.get('email_send')!.handler(
        { to: ['a@corp.com'], subject: 's', text: 't', attachments: ['../evil.txt'] },
        { cwd: t.workspace } satisfies HandlerContext,
      ),
    ).rejects.toThrow(/\.\.|workspace-relative/);
    await t.tools.get('email_send')!.handler(
      { to: ['a@corp.com'], subject: 's', text: 't', attachments: ['note.txt'] },
      { cwd: t.workspace } satisfies HandlerContext,
    );
    const mail = t.sent[0];
    const attachments = mail.data.attachments as Array<{ filename: string; content: Buffer }>;
    expect(attachments).toHaveLength(1);
    expect(attachments[0].filename).toBe('note.txt');
    expect(attachments[0].content.toString('utf8')).toBe('content-bytes');
  });

  it('审计面损坏 fail-loud 且不谎报：仅审计写失败时 sent + auditError 如实并存、限速计数独立落（H3）', async () => {
    // 审计路径指向目录 → appendSecure lstat 拒非常规文件：发送成功但 auditError 如实标注
    const dir = await mkdtemp(join(tmpdir(), 'audit-dir-'));
    const t = await setup({ allow: ['@corp.com'], sendAuditPath: dir });
    const result = (await t.tools.get('email_send')!.handler(
      { to: ['a@corp.com'], subject: 's', text: 't' },
      { cwd: t.workspace } satisfies HandlerContext,
    )) as Record<string, any>;
    expect(result.sent).toBe(true);
    expect(String(result.auditError)).toMatch(/not a regular file|EISDIR|illegal operation/i);
    expect(t.sent).toHaveLength(1);
    // H3 钉：审计写失败不影响限速计数数据源（独立计数文件已落）
    const { countRecentSends } = await import('../plugins/email/send-audit.mjs');
    const counts = await countRecentSends(t.stateDir, 'email-work', Date.now());
    expect(counts.lastHour).toBe(1);
  });

  it('email_send 空收件人 fail-loud', async () => {
    const t = await setup({});
    await expect(
      t.tools.get('email_send')!.handler(
        { to: [], subject: 's', text: 't' },
        { cwd: t.workspace } satisfies HandlerContext,
      ),
    ).rejects.toThrow();
  });
});

describe('email_reply · 线程归并与收件人继承', () => {
  it('imapConnect 缝覆盖：replyAll 展开逐人继承、排除自身、线程头组装', async () => {
    const base = await mkdtemp(join(tmpdir(), 'email-reply-'));
    const stateDir = join(base, 'state');
    await mkdir(stateDir, { recursive: true });
    const workspace = join(base, 'ws');
    await mkdir(workspace, { recursive: true });
    const auditPath = join(base, 'audit', 'notifications.jsonl');

    const tools = new Map<string, { definition: ToolDef; handler: ToolHandler }>();
    plugin.register({
      registerChannel: () => undefined,
      registerTool: (definition: ToolDef, handler: ToolHandler) => {
        tools.set(definition.name, { definition, handler });
      },
      stateDir,
      ensureStateDir: async () => stateDir,
      pluginConfig: { sendAuditPath: auditPath },
    } as Parameters<typeof plugin.register>[0]);

    const sent: SentMail[] = [];
    const imap = fakeImapClient({ source: originalSource });
    // 跨进程换源：账号落 channels/ 文件（${ENV} 注密钥）+ 连接缝
    process.env.OCTOPI_HOME = base;
    process.env.OCTOPI_TEST_SEND_KEY = 'pw';
    const channels = join(base, 'channels');
    await mkdir(channels, { recursive: true });
    await writeFile(
      join(channels, 'email-work.json'),
      JSON.stringify({
        name: 'email-work',
        plugin: 'email',
        apiKeyRef: '${OCTOPI_TEST_SEND_KEY}',
        options: {
          address: 'me@corp.com',
          smtp: { host: 'smtp.test' },
          imap: { host: 'imap.test' },
          contacts: { allow: ['@corp.com'] },
        },
      }),
    );
    __setTestSeams({ createTransport: () => fakeSmtp(sent), imapConnect: () => imap });

    const result = (await tools.get('email_reply')!.handler(
      { uid: 7, replyAll: true, text: 'LGTM' },
      { cwd: workspace } satisfies HandlerContext,
    )) as Record<string, any>;
    expect(result.sent).toBe(true);
    expect(result.to).toEqual(['boss@corp.com', 'team@corp.com']); // 回复发件人+原 to，排除自身
    expect(result.cc).toEqual(['cc@corp.com']);
    expect(result.subject).toBe('Re: Q4 review');
    const mail = sent[0];
    expect(mail.data.inReplyTo).toBe('<orig@corp.com>');
    const refs = mail.data.references as string[];
    // 线程串联：原 references 逐个保留 + 追加被回信的 Message-ID
    expect(refs).toEqual(['<r1@x>', '<r2@x>', '<orig@corp.com>']);
    // 归一化语义钉：多引用必须逐元素（mailparser 空白拆分），绝不并成单个整串
    expect(refs.some((r) => r.includes(' '))).toBe(false);
  });
});
