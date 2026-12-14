/**
 * email 出厂插件 IMAP 连接层（P2 步 A，arch/email.md §9）—— plugins/email/imap.mjs
 * 契约面：buildImapOptions auth 装配（对称 buildSmtpOptions）、logger 恒关、
 * probeImap 探针语义（connect 成败/logout 清理）、check() 双探针（SMTP verify + IMAP login）、
 * options.imap 校验（host 必填/密钥红线/imapUser 白名单）。
 */

import { describe, expect, it } from 'vitest';
import plugin from '../plugins/email/index.mjs';
import { buildImapOptions, probeImap } from '../plugins/email/imap.mjs';

type Factory = Parameters<Parameters<typeof plugin.register>[0]['registerChannel']>[1];
type EmailAdapter = ReturnType<Factory>;

interface FakeImapClient {
  connect(): Promise<void>;
  logout(): Promise<void>;
  calls: string[];
}

function fakeImapClient(behavior: {
  onConnect?: () => Promise<void>;
  onLogout?: () => Promise<void>;
}): FakeImapClient {
  const calls: string[] = [];
  return {
    calls,
    async connect() {
      calls.push('connect');
      await behavior.onConnect?.();
    },
    async logout() {
      calls.push('logout');
      await behavior.onLogout?.();
    },
  };
}

function captureFactory(): Factory {
  let factory: Factory | undefined;
  plugin.register({
    registerChannel: (id: string, f: Factory) => {
      expect(id).toBe('email');
      factory = f;
    },
    registerTool: () => undefined,
    stateDir: '/tmp/octopi-email-imap-state',
  } as Parameters<typeof plugin.register>[0]);
  expect(factory).toBeTypeOf('function');
  return factory!;
}

function buildViaFactory(ctx: {
  channelName: string;
  apiKey?: string;
  options?: Record<string, unknown>;
  imapConnect?: Parameters<typeof probeImap>[1];
}): EmailAdapter {
  return captureFactory()({ ...ctx, apiKey: ctx.apiKey ?? '' } as Parameters<Factory>[0]);
}

interface FakeTransport {
  name: string;
  version: string;
  send: (mail: unknown, cb: (err: Error | null, info?: unknown) => void) => void;
  verify?: () => Promise<unknown>;
  close: () => void;
}

function fakeTransport(verify?: () => Promise<unknown>): FakeTransport {
  return {
    name: 'fake',
    version: '1.0.0',
    send: (_mail, cb) => cb(null, {}),
    verify,
    close: () => undefined,
  };
}

const fullOptions = (transport: FakeTransport, imap?: Record<string, unknown>) =>
  ({
    address: 'me@corp.com',
    smtp: { host: 'smtp.test', port: 587, ...transport },
    ...(imap ? { imap } : {}),
  }) as unknown as Record<string, unknown>;

describe('buildImapOptions', () => {
  it('apiKey wires auth { user, pass }; imapUser overrides; empty key = no auth', () => {
    expect(buildImapOptions({ host: 'h' }, 'pw', 'me@corp.com')).toEqual({
      host: 'h',
      logger: false,
      auth: { user: 'me@corp.com', pass: 'pw' },
    });
    expect(buildImapOptions({ host: 'h' }, 'pw', 'me@corp.com', 'auth@corp.com')).toEqual({
      host: 'h',
      logger: false,
      auth: { user: 'auth@corp.com', pass: 'pw' },
    });
    expect(buildImapOptions({ host: 'h' }, '', 'me@corp.com')).toEqual({ host: 'h', logger: false });
  });

  it('passes through non-secret options but forces logger off (config cannot enable protocol logging)', () => {
    const assembled = buildImapOptions(
      { host: 'imap.test', port: 143, secure: false, logger: true },
      'pw',
      'me@corp.com',
    );
    expect(assembled.port).toBe(143);
    expect(assembled.secure).toBe(false);
    expect(assembled.logger).toBe(false);
  });
});

describe('probeImap', () => {
  it('ok path: connect then logout; failure path: detail + cleanup logout attempted', async () => {
    const good = fakeImapClient({});
    await expect(probeImap({ host: 'h' }, () => good)).resolves.toEqual({ ok: true });
    expect(good.calls).toEqual(['connect', 'logout']);

    const bad = fakeImapClient({
      onConnect: async () => {
        throw new Error('login failed');
      },
    });
    await expect(probeImap({ host: 'h' }, () => bad)).resolves.toEqual({
      ok: false,
      detail: 'login failed',
    });
    // 清理 logout 尽力而为（connect 失败后可能抛"未连接"，被吞但会被调用）
    expect(bad.calls).toEqual(['connect', 'logout']);
  });

  it('logout failure after successful connect: ok=true 但 detail 如实附带（探针结论=登录可达）', async () => {
    const flaky = fakeImapClient({
      onLogout: async () => {
        throw new Error('socket gone');
      },
    });
    await expect(probeImap({ host: 'h' }, () => flaky)).resolves.toEqual({
      ok: true,
      detail: 'logout after probe failed: socket gone',
    });
  });
});

describe('check() 双探针（SMTP verify + IMAP login）', () => {
  it('无 imap 配置：只做 SMTP verify，不触 IMAP（行为与 P1 一致）', async () => {
    const adapter = buildViaFactory({
      channelName: 'email-work',
      options: fullOptions(fakeTransport(async () => true)),
      imapConnect: () => {
        throw new Error('must not be called');
      },
    });
    await expect(adapter.check()).resolves.toEqual({ state: 'running' });
  });

  it('双侧都好 → running；IMAP 登录失败 → degraded 带 imap detail', async () => {
    const okClient = fakeImapClient({});
    const okAdapter = buildViaFactory({
      channelName: 'email-work',
      apiKey: 'pw',
      options: fullOptions(fakeTransport(async () => true), { host: 'imap.test' }),
      imapConnect: () => okClient,
    });
    await expect(okAdapter.check()).resolves.toEqual({ state: 'running' });
    expect(okClient.calls).toEqual(['connect', 'logout']);

    const badAdapter = buildViaFactory({
      channelName: 'email-work',
      apiKey: 'pw',
      options: fullOptions(fakeTransport(async () => true), { host: 'imap.test' }),
      imapConnect: () =>
        fakeImapClient({
          onConnect: async () => {
            throw new Error('auth failed: invalid credentials');
          },
        }),
    });
    await expect(badAdapter.check()).resolves.toEqual({
      state: 'degraded',
      detail: 'imap probe failed: auth failed: invalid credentials',
    });
  });

  it('SMTP verify 先行失败时不触 IMAP（如实报 SMTP 侧）；check 不改生命周期状态', async () => {
    const adapter = buildViaFactory({
      channelName: 'email-work',
      apiKey: 'pw',
      options: fullOptions(fakeTransport(async () => false), { host: 'imap.test' }),
      imapConnect: () => {
        throw new Error('must not be called');
      },
    });
    expect(await adapter.check()).toEqual({
      state: 'degraded',
      detail: 'smtp verify did not confirm connectivity (transport may not support verify)',
    });
    expect(adapter.status()).toEqual({ state: 'dormant' });
  });
});

describe('options.imap 校验', () => {
  it('必须是含 host 的对象；imapUser 进白名单；密钥红线照旧', () => {
    const base = { address: 'a@b.c', smtp: { host: 'h' } };
    expect(() => buildViaFactory({ channelName: 'x', options: { ...base, imap: 'imap.test' } })).toThrow(
      /options\.imap must be an object/,
    );
    expect(() => buildViaFactory({ channelName: 'x', options: { ...base, imap: {} } })).toThrow(
      /options\.imap\.host/,
    );
    expect(() =>
      buildViaFactory({
        channelName: 'x',
        options: { ...base, imapUser: 'u@corp.com', imap: { host: 'h' } },
      }),
    ).not.toThrow();
    expect(() =>
      buildViaFactory({ channelName: 'x', options: { ...base, imap: { host: 'h', pass: 'LEAK' } } }),
    ).toThrow(/secrets go through apiKey/);
  });
});
