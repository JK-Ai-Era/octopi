/**
 * email 出厂插件（SMTP 出站渠道适配器）—— plugins/email/
 * 契约面：真实加载路径（PluginLoader { id, register } 契约）、多实例命名、
 * 收件人/主题/html 取值、密钥红线（任意深度）、auth 装配、失败降级、诚实探针、生命周期。
 */

import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';
import { PluginLoader } from '@octopi-agent/engine/harness/extension/plugin-ecosystem/plugins/loader.js';
import plugin, { buildSmtpOptions } from '../plugins/email/index.mjs';

interface CapturedMail {
  data: {
    from?: unknown;
    to?: unknown;
    subject?: unknown;
    text?: unknown;
    html?: unknown;
  };
}

interface FakeTransport {
  name: string;
  version: string;
  send: (mail: { data: CapturedMail['data'] }, cb: (err: Error | null, info?: unknown) => void) => void;
  verify?: () => Promise<unknown>;
  close: () => void;
}

type Factory = Parameters<Parameters<typeof plugin.register>[0]['registerChannel']>[1];
type EmailAdapter = ReturnType<Factory>;

function captureFactory(): Factory {
  let factory: Factory | undefined;
  plugin.register({
    registerChannel: (id: string, f: Factory) => {
      expect(id).toBe('email');
      factory = f;
    },
    registerTool: () => undefined,
    stateDir: '/tmp/octopi-email-channel-state',
  } as Parameters<typeof plugin.register>[0]);
  expect(factory).toBeTypeOf('function');
  return factory!;
}

function buildViaFactory(ctx: {
  channelName: string;
  apiKey?: string;
  options?: Record<string, unknown>;
}): EmailAdapter {
  return captureFactory()({ ...ctx, apiKey: ctx.apiKey ?? '' });
}

function fakeTransport(
  onSend: (mail: { data: CapturedMail['data'] }, cb: (err: Error | null, info?: unknown) => void) => void,
  verify?: () => Promise<unknown>,
): FakeTransport {
  return {
    name: 'fake',
    version: '1.0.0',
    send: onSend,
    verify,
    close: () => undefined,
  };
}

const smtpWith = (transport: FakeTransport) =>
  ({
    address: 'me@corp.com',
    smtp: { host: 'smtp.test', port: 587, ...transport },
  } as unknown as Record<string, unknown>);

describe('email 出厂插件 — 真实加载路径（PluginLoader 契约）', () => {
  it('PluginLoader 真实 discover 成功注册 email 渠道（导出形状 { id, register } + manifest 一致）', async () => {
    const factoryPluginsDir = fileURLToPath(new URL('../plugins', import.meta.url));
    const loader = new PluginLoader({
      loadPaths: [factoryPluginsDir],
      includeFactoryPlugins: false,
      engineVersion: '0.146.2',
      entries: {},
    });
    const loaded = await loader.discover();
    const email = loaded.find((p) => p.manifest.id === 'email');
    // discover 失败的插件不进 loaded（assertActualContributions 还会核对 channels 贡献）
    expect(email, `email plugin not loaded; diagnostics=${JSON.stringify(loader.getDiagnostics())}`).toBeDefined();
    expect(email!.manifest.contributes?.channels).toEqual(['email']);
    expect((plugin as { id: unknown }).id).toBe('email');
    expect((plugin as { register: unknown }).register).toBeTypeOf('function');
  });

  it('entry 形状与 loader.ts 的校验条件逐项一致（防再回归）', () => {
    const manifest = JSON.parse(
      readFileSync(fileURLToPath(new URL('../plugins/email/octopi.plugin.json', import.meta.url)), 'utf8'),
    ) as { id: string };
    expect((plugin as { id: unknown }).id).toBe(manifest.id);
    expect(typeof (plugin as { register: unknown }).register).toBe('function');
  });
});

describe('email 出厂插件 — channel factory', () => {
  it('builds adapters named by the instance name (multi-instance)', () => {
    const options = smtpWith(fakeTransport((_mail, cb) => cb(null, {})));
    const first = buildViaFactory({ channelName: 'email-work', options });
    const second = buildViaFactory({ channelName: 'email-personal', apiKey: 'pw', options });
    expect(first.name).toBe('email-work');
    expect(second.name).toBe('email-personal');
  });

  it('rejects missing address / smtp.host, unknown option keys, and secrets at any depth', () => {
    expect(() => buildViaFactory({ channelName: 'email-x', options: { smtp: { host: 'h' } } })).toThrow(
      /options\.address/,
    );
    expect(() => buildViaFactory({ channelName: 'email-x', options: { address: 'a@b.c' } })).toThrow(
      /options\.smtp/,
    );
    expect(() =>
      buildViaFactory({ channelName: 'email-x', options: { address: 'a@b.c', smtp: { host: 'h' }, typo: 1 } }),
    ).toThrow(/unknown option "typo"/);
    // 密钥红线：任意深度（nodemailer 官方 auth 形态、tls.passphrase 等）
    for (const smtp of [
      { host: 'h', pass: 'LEAK' },
      { host: 'h', auth: { user: 'u', pass: 'LEAK' } },
      { host: 'h', tls: { passphrase: 'LEAK' } },
    ]) {
      expect(() =>
        buildViaFactory({ channelName: 'email-x', options: { address: 'a@b.c', smtp } }),
      ).toThrow(/secrets go through apiKey/);
    }
    expect(() =>
      buildViaFactory({
        channelName: 'email-x',
        options: { address: 'a@b.c', smtp: { host: 'h' }, imap: { host: 'h', auth: { pass: 'L' } } },
      }),
    ).toThrow(/secrets go through apiKey/);
  });

  it('buildSmtpOptions: apiKey wires auth { user, pass }; smtpUser overrides; empty key = no auth', () => {
    expect(buildSmtpOptions({ host: 'h' }, 'pw', 'me@corp.com')).toEqual({
      host: 'h',
      auth: { user: 'me@corp.com', pass: 'pw' },
    });
    expect(buildSmtpOptions({ host: 'h' }, 'pw', 'me@corp.com', 'auth@corp.com')).toEqual({
      host: 'h',
      auth: { user: 'auth@corp.com', pass: 'pw' },
    });
    expect(buildSmtpOptions({ host: 'h' }, '', 'me@corp.com')).toEqual({ host: 'h' });
  });

  it('send(): to from conversationId, subject/html from metadata, from = address', async () => {
    const sent: Array<{ data: CapturedMail['data'] }> = [];
    const adapter = buildViaFactory({
      channelName: 'email-work',
      apiKey: 'pw',
      options: smtpWith(
        fakeTransport((mail, cb) => {
          sent.push(mail);
          cb(null, {});
        }),
      ),
    });
    await adapter.start(async () => undefined);
    await adapter.send({
      channel: 'email-work',
      conversationId: 'you@corp.com',
      content: '第一行主题\n正文正文',
      metadata: { subject: '日报 12/14', html: '<b>hi</b>' },
    });
    expect(sent).toHaveLength(1);
    expect(sent[0]!.data.from).toBe('me@corp.com');
    expect(sent[0]!.data.to).toEqual(['you@corp.com']);
    expect(sent[0]!.data.subject).toBe('日报 12/14');
    expect(sent[0]!.data.text).toBe('第一行主题\n正文正文');
    expect(sent[0]!.data.html).toBe('<b>hi</b>');
  });

  it('send(): subject falls back to the first content line (empty → "octopi notification", ≤120 chars, 不切坏代理对)', async () => {
    const sent: Array<{ data: CapturedMail['data'] }> = [];
    const adapter = buildViaFactory({
      channelName: 'email-work',
      options: smtpWith(
        fakeTransport((mail, cb) => {
          sent.push(mail);
          cb(null, {});
        }),
      ),
    });
    await adapter.start(async () => undefined);
    await adapter.send({ channel: 'email-work', conversationId: 'a@x.com, b@x.com', content: '第一行是主题\n第二行' });
    expect(sent[0]!.data.subject).toBe('第一行是主题');
    expect(sent[0]!.data.to).toEqual(['a@x.com', 'b@x.com']);

    await adapter.send({ channel: 'email-work', conversationId: 'a@x.com', content: '   \n正文' });
    expect(sent[1]!.data.subject).toBe('octopi notification');

    await adapter.send({ channel: 'email-work', conversationId: 'a@x.com', content: `${'x'.repeat(300)}😀tail` });
    expect((sent[2]!.data.subject as string).length).toBeLessThanOrEqual(121);
    expect(sent[2]!.data.subject as string).not.toMatch(/[\uD800-\uDBFF]$/); // 不留孤立高代理项

    await expect(
      adapter.send({ channel: 'email-work', conversationId: ' , ', content: 'x' }),
    ).rejects.toThrow(/no recipients/);
  });

  it('send() 回执：服务器 messageId → providerMessageId（回复关联 L1 锚点）；无回执如实空', async () => {
    const sent: CapturedMail[] = [];
    const adapter = buildViaFactory({
      channelName: 'email-work',
      options: smtpWith(
        fakeTransport((mail, cb) => {
          sent.push(mail);
          cb(null, { messageId: '<om-1@corp.com>' });
        }),
      ),
    });
    await adapter.start(async () => undefined);
    await expect(
      adapter.send({ channel: 'email-work', conversationId: 'a@x.com', content: '主题\n正文' }),
    ).resolves.toEqual({ providerMessageId: '<om-1@corp.com>' });
    // 无回执（info 无 messageId）时如实缺省，不编造
    const bare = buildViaFactory({
      channelName: 'email-work2',
      options: smtpWith(fakeTransport((_mail, cb) => cb(null, {}))),
    });
    await bare.start(async () => undefined);
    await expect(
      bare.send({ channel: 'email-work2', conversationId: 'a@x.com', content: 'x' }),
    ).resolves.toEqual({});
  });

  it('send() failure degrades status with detail and rethrows', async () => {
    const adapter = buildViaFactory({
      channelName: 'email-work',
      options: smtpWith(
        fakeTransport((_mail, cb) => {
          cb(new Error('smtp down'));
        }),
      ),
    });
    await adapter.start(async () => undefined);
    await expect(
      adapter.send({ channel: 'email-work', conversationId: 'you@corp.com', content: 'x' }),
    ).rejects.toThrow(/smtp down/);
    expect(adapter.status()).toEqual({ state: 'degraded', detail: 'smtp down' });
  });

  it('check(): 纯探针——verify()===true 才 running；false/undefined 如实 degraded；不改生命周期状态', async () => {
    const okAdapter = buildViaFactory({
      channelName: 'email-work',
      options: smtpWith(fakeTransport((_m, cb) => cb(null, {}), async () => true)),
    });
    await expect(okAdapter.check()).resolves.toEqual({ state: 'running' });

    // nodemailer 包装层对无 verify 的 transport 返回 false 而非抛错——必须如实 degraded
    const falseAdapter = buildViaFactory({
      channelName: 'email-work',
      options: smtpWith(fakeTransport((_m, cb) => cb(null, {}), async () => false)),
    });
    expect(await falseAdapter.check()).toEqual({
      state: 'degraded',
      detail: 'smtp verify did not confirm connectivity (transport may not support verify)',
    });

    const undefinedAdapter = buildViaFactory({
      channelName: 'email-work',
      options: smtpWith(fakeTransport((_m, cb) => cb(null, {}), async () => undefined)),
    });
    expect((await undefinedAdapter.check()).state).toBe('degraded');

    // 探针不动生命周期：未 start 的适配器 check 后 status 仍是 dormant
    expect(okAdapter.status()).toEqual({ state: 'dormant' });
  });

  it('lifecycle: start→running；send 成功不把未 start 报成 running；stop 清 detail', async () => {
    const failing = { data: [] as Array<{ data: CapturedMail['data'] }> };
    const adapter = buildViaFactory({
      channelName: 'email-work',
      options: smtpWith(
        fakeTransport((mail, cb) => {
          failing.data.push(mail);
          cb(new Error('boom'));
        }),
      ),
    });
    expect(adapter.status()).toEqual({ state: 'dormant' });
    // 未 start 时发送失败→degraded；随后成功→回落 dormant（而非 running）
    await expect(
      adapter.send({ channel: 'email-work', conversationId: 'a@x.com', content: 'x' }),
    ).rejects.toThrow(/boom/);
    expect(adapter.status()).toEqual({ state: 'degraded', detail: 'boom' });
    await adapter.stop();
    expect(adapter.status()).toEqual({ state: 'dormant' }); // stop 清 detail

    const okAdapter = buildViaFactory({
      channelName: 'email-work',
      options: smtpWith(fakeTransport((_m, cb) => cb(null, {}))),
    });
    await okAdapter.start(async () => undefined);
    expect(okAdapter.status()).toEqual({ state: 'running' });
    await okAdapter.stop();
    expect(okAdapter.status()).toEqual({ state: 'dormant' });
  });
});
