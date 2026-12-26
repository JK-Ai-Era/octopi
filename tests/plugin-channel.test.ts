/**
 * P5b — Plugin Channel contributions (Feishu).
 *
 * Covers: manifest↔register contract, createChannelAdapterFromConfig routing
 * (type | plugin), Gateway factory resolution + registerChannel hardening, and
 * the real example plugin (plugins/feishu) normalization over
 * an injected SDK fake (the real long connection is exercised in live testing;
 * the committed suite must not depend on the example's node_modules).
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { existsSync, mkdtempSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { fileURLToPath } from 'node:url';
import { PluginManager } from '@octopi-agent/engine/harness/extension/plugin-ecosystem/plugins/manager.js';
import { ChannelConfigSchema } from '@octopi-agent/engine/config-schema/agent.js';
import { createChannelAdapterFromConfig } from '@octopi-agent/engine/config.js';
import { Gateway } from '@octopi-agent/gateway/gateway/gateway.js';
import { InMemorySessionStore } from '@octopi-agent/engine/integration/storage/memory.js';
import type { AgentDefinition } from '@octopi-agent/engine/harness/shared/types/agent-definition.js';
import type { ChannelMessage, ChannelReply } from '@octopi-agent/engine/harness/extension/plugin-ecosystem/channel-types.js';
import {
  attachmentSendInput,
  classifyFeishuError,
  createFeishuChannelAdapter,
  parseOptions,
  toChannelMessage,
} from '../plugins/feishu/index.mjs';

const PLUGINS_SRC_DIR = fileURLToPath(new URL('../plugins', import.meta.url));

let root: string;

beforeEach(() => {
  root = mkdtempSync(join(tmpdir(), 'octopi-plugin-channel-'));
});

afterEach(() => {
  rmSync(root, { recursive: true, force: true });
});

function writePlugin(dir: string, id: string, body: string, channels?: string[]): void {
  mkdirSync(dir, { recursive: true });
  writeFileSync(join(dir, 'octopi.plugin.json'), JSON.stringify({
    id,
    apiVersion: '1',
    version: '1.0.0',
    name: id,
    entry: './index.mjs',
    engine: { octopi: '>=0.1.0' },
    configSchema: { type: 'object' },
    ...(channels ? { contributes: { channels } } : {}),
  }));
  writeFileSync(join(dir, 'index.mjs'), body);
}

function makeManager(loadPaths: string[], entries: Record<string, { enabled: boolean }>): PluginManager {
  return new PluginManager({ loadPaths, entries });
}

/** Fake SDK module driving the real feishu adapter code. */
function fakeLark() {
  const calls: {
    created: Array<Record<string, unknown>>;
    connect: number;
    disconnect: number;
    send: Array<{ to: string; input: unknown; opts: unknown }>;
    updatedCards: Array<{ messageId: string; card: unknown }>;
  } = { created: [], connect: 0, disconnect: 0, send: [], updatedCards: [] };
  const handlers = new Map<string, (payload: unknown) => void>();
  const channel = {
    logger: { debug() {}, info() {}, warn() {}, error() {} },
    on(name: string, handler: (payload: unknown) => void) {
      handlers.set(name, handler);
    },
    async connect() { calls.connect += 1; },
    async disconnect() { calls.disconnect += 1; },
    async send(to: string, input: unknown, opts: unknown) {
      calls.send.push({ to, input, opts });
      return { messageId: 'om-out' };
    },
    async updateCard(messageId: string, card: unknown) {
      calls.updatedCards.push({ messageId, card });
    },
  };
  const lark = {
    createLarkChannel(opts: Record<string, unknown>) {
      calls.created.push(opts);
      return channel;
    },
  };
  return { lark, calls, handlers, channel };
}

function normalizedMessage(over: Partial<Record<string, unknown>> = {}): Record<string, unknown> {
  return {
    messageId: 'om-1',
    chatId: 'oc_chat',
    chatType: 'p2p',
    senderId: 'ou_user',
    senderName: '大哥',
    content: 'hello',
    rawContentType: 'text',
    resources: [],
    mentions: [],
    mentionAll: false,
    mentionedBot: false,
    createTime: 1700000000000,
    ...over,
  };
}

// ─────────────────────────────────────────────────────────────
// 1. manifest ↔ register 契约（与 providers 同语义）
// ─────────────────────────────────────────────────────────────

describe('plugin channel contributions — loader contract', () => {
  it('declared + registered loads and resolves the factory', async () => {
    const loadRoot = join(root, 'plugins');
    writePlugin(join(loadRoot, 'p1'), 'p1', `
      export default { id: 'p1', register(api) {
        api.registerChannel('chan-a', () => ({ name: 'chan-a' }));
      } };`, ['chan-a']);
    const manager = makeManager([loadRoot], { p1: { enabled: true } });
    await manager.discover();
    expect(manager.getDiagnostics().find((d) => d.id === 'p1')?.status).toBe('registered');
    expect(manager.resolveChannelFactory('chan-a')?.pluginId).toBe('p1');
  });

  it('declared but not registered fails the plugin', async () => {
    const loadRoot = join(root, 'plugins');
    writePlugin(join(loadRoot, 'p1'), 'p1', `export default { id: 'p1', register() {} };`, ['chan-a']);
    const manager = makeManager([loadRoot], { p1: { enabled: true } });
    await manager.discover();
    const diagnostic = manager.getDiagnostics().find((d) => d.id === 'p1');
    expect(diagnostic?.status).toBe('failed');
    expect(diagnostic?.reason).toContain('Declared channel "chan-a" was not registered');
  });

  it('registered but not declared fails the plugin', async () => {
    const loadRoot = join(root, 'plugins');
    writePlugin(join(loadRoot, 'p1'), 'p1', `
      export default { id: 'p1', register(api) {
        api.registerChannel('chan-a', () => ({ name: 'chan-a' }));
      } };`);
    const manager = makeManager([loadRoot], { p1: { enabled: true } });
    await manager.discover();
    const diagnostic = manager.getDiagnostics().find((d) => d.id === 'p1');
    expect(diagnostic?.status).toBe('failed');
    expect(diagnostic?.reason).toContain('Channel "chan-a" is not declared in manifest');
  });

  it('two plugins declaring the same channel id reject the second', async () => {
    const loadRoot = join(root, 'plugins');
    writePlugin(join(loadRoot, 'p1'), 'p1', `
      export default { id: 'p1', register(api) {
        api.registerChannel('chan-a', () => ({ name: 'chan-a' }));
      } };`, ['chan-a']);
    writePlugin(join(loadRoot, 'p2'), 'p2', `
      export default { id: 'p2', register(api) {
        api.registerChannel('chan-a', () => ({ name: 'chan-a' }));
      } };`, ['chan-a']);
    const manager = makeManager([loadRoot], { p1: { enabled: true }, p2: { enabled: true } });
    await manager.discover();
    expect(manager.getDiagnostics().find((d) => d.id === 'p2')?.status).toBe('failed');
    expect(manager.getDiagnostics().find((d) => d.id === 'p2')?.reason).toContain('conflicts');
  });

  it('registerChannel rejects built-in message labels (http, ws) and invalid ids', async () => {
    for (const reserved of ['http', 'ws']) {
      const loadRoot = join(root, `plugins-${reserved}`);
      writePlugin(join(loadRoot, 'p1'), 'p1', `
        export default { id: 'p1', register(api) {
          api.registerChannel('${reserved}', () => ({ name: '${reserved}' }));
        } };`, [reserved]);
      const manager = makeManager([loadRoot], { p1: { enabled: true } });
      await manager.discover();
      const diagnostic = manager.getDiagnostics().find((d) => d.id === 'p1');
      expect(diagnostic?.status, `reserved id ${reserved}`).toBe('failed');
      expect(diagnostic?.reason).toContain('reserved by built-in adapters');
    }
    const loadRoot = join(root, 'plugins-bad');
    writePlugin(join(loadRoot, 'p1'), 'p1', `
      export default { id: 'p1', register(api) {
        api.registerChannel('Bad Name', () => ({ name: 'Bad Name' }));
      } };`);
    const manager = makeManager([loadRoot], { p1: { enabled: true } });
    await manager.discover();
    const diagnostic = manager.getDiagnostics().find((d) => d.id === 'p1');
    expect(diagnostic?.status).toBe('failed');
    expect(diagnostic?.reason).toContain('invalid channel contribution');
  });

  it('registerChannel rejects duplicates and invalid ids', async () => {
    const loadRoot = join(root, 'plugins');
    writePlugin(join(loadRoot, 'p1'), 'p1', `
      export default { id: 'p1', register(api) {
        api.registerChannel('chan-a', () => ({ name: 'chan-a' }));
        api.registerChannel('chan-a', () => ({ name: 'chan-a' }));
      } };`, ['chan-a']);
    const manager = makeManager([loadRoot], { p1: { enabled: true } });
    await manager.discover();
    expect(manager.getDiagnostics().find((d) => d.id === 'p1')?.status).toBe('failed');
    expect(manager.getDiagnostics().find((d) => d.id === 'p1')?.reason).toContain('duplicate channel');
  });

  it('real example manifest registers the feishu channel contribution', async () => {
    const manager = makeManager([PLUGINS_SRC_DIR], { feishu: { enabled: true } });
    await manager.discover();
    expect(manager.getDiagnostics().find((d) => d.id === 'feishu')?.status).toBe('registered');
    expect(manager.resolveChannelFactory('feishu')?.id).toBe('feishu');
  });

  it('两层校验语义：插件级免顶层 required（feishu 加载回归钉）；实例级 options 仍拦 required', async () => {
    // feishu configSchema required=['appId']——appId 住实例级 channels[].options；
    // 插件级 plugins.entries.<id>.config 是默认值层，空配置不得炸加载（2026-12-16 事故钉）
    const manager = makeManager([PLUGINS_SRC_DIR], { feishu: { enabled: true } });
    await manager.discover();
    expect(manager.getDiagnostics().find((d) => d.id === 'feishu')?.status).toBe('registered');
    // 实例级 = 完整值：缺 appId 仍 fail-loud（required 只在实例写路径生效）
    expect(() => manager.validateContributionOptions('feishu', { policy: { dmMode: 'open' } })).toThrow(
      /config validation failed/,
    );
    expect(() =>
      manager.validateContributionOptions('feishu', { appId: 'cli_ok', policy: { dmMode: 'open' } }),
    ).not.toThrow();
  });
});

// ─────────────────────────────────────────────────────────────
// 2. createChannelAdapterFromConfig：type | plugin 路由
// ─────────────────────────────────────────────────────────────

describe('createChannelAdapterFromConfig — plugin routing', () => {
  const goodAdapter = (name: string) => ({
    name,
    start: async () => {},
    send: async () => {},
    stop: async () => {},
  });

  const resolve = (record: unknown) => () => record as never;

  it('exactly one of type | plugin must be set (both / neither)', async () => {
    await expect(createChannelAdapterFromConfig({}, resolve(goodAdapter('x')))).rejects.toThrow(/exactly one of type \| plugin/);
    await expect(createChannelAdapterFromConfig({ type: 'http', plugin: 'x' }, resolve(goodAdapter('x')))).rejects.toThrow(/exactly one of type \| plugin/);
  });

  it('unknown built-in type fails loud with the built-in list', async () => {
    await expect(createChannelAdapterFromConfig({ type: 'telegram' }, resolve(goodAdapter('x')))).rejects.toThrow(/no built-in adapter/);
  });

  it('unresolved plugin contribution fails closed with the real reason', async () => {
    await expect(
      createChannelAdapterFromConfig({ plugin: 'feishu' }, resolve(undefined)),
    ).rejects.toThrow(/not registered \(plugin disabled, failed, or not discovered\)/);
  });

  it('factory result must implement the minimal contract', async () => {
    await expect(
      createChannelAdapterFromConfig(
        { plugin: 'feishu' },
        resolve({ pluginId: 'demo', id: 'feishu', factory: () => ({ name: 'feishu', start: async () => {} }) }),
      ),
    ).rejects.toThrow(/missing send/);
  });

  it('factory result name must equal the channel instance name', async () => {
    await expect(
      createChannelAdapterFromConfig(
        { plugin: 'feishu' },
        resolve({ pluginId: 'demo', id: 'feishu', factory: () => goodAdapter('wrong') }),
      ),
    ).rejects.toThrow(/must equal the contribution id "feishu"/);
    await expect(
      createChannelAdapterFromConfig(
        { plugin: 'feishu', name: 'feishu-bot-1' },
        resolve({ pluginId: 'demo', id: 'feishu', factory: () => goodAdapter('feishu') }),
      ),
    ).rejects.toThrow(/must equal the channel instance name "feishu-bot-1"/);
  });

  it('passes channelName / apiKey / options through verbatim and binds the name', async () => {
    let seen: Record<string, unknown> | undefined;
    const adapter = await createChannelAdapterFromConfig(
      { plugin: 'feishu', apiKey: 'secret-ref', options: { appId: 'cli_1', policy: { dmMode: 'open' } } },
      resolve({
        pluginId: 'demo',
        id: 'feishu',
        factory: (ctx: Record<string, unknown>) => {
          seen = ctx;
          return goodAdapter(ctx.channelName as string);
        },
      }),
    );
    expect(adapter.name).toBe('feishu');
    expect(seen).toEqual({
      channelName: 'feishu',
      apiKey: 'secret-ref',
      options: { appId: 'cli_1', policy: { dmMode: 'open' } },
    });
  });

  it('channels[].name names the instance; same plugin can build multiple instances', async () => {
    const seenNames: unknown[] = [];
    const factory = (ctx: Record<string, unknown>) => {
      seenNames.push(ctx.channelName);
      return goodAdapter(ctx.channelName as string);
    };
    const record = { pluginId: 'demo', id: 'feishu', factory };
    const first = await createChannelAdapterFromConfig({ plugin: 'feishu', name: 'feishu-bot-1' }, resolve(record));
    const second = await createChannelAdapterFromConfig({ plugin: 'feishu', name: 'feishu-bot-2' }, resolve(record));
    const unnamed = await createChannelAdapterFromConfig({ plugin: 'feishu' }, resolve(record));
    expect(first.name).toBe('feishu-bot-1');
    expect(second.name).toBe('feishu-bot-2');
    expect(unnamed.name).toBe('feishu');
    expect(seenNames).toEqual(['feishu-bot-1', 'feishu-bot-2', 'feishu']);
  });

  it('registers accepted instances under the channel instance name (multi-instance safe)', async () => {
    const labels: string[] = [];
    const record = {
      pluginId: 'demo',
      id: 'feishu',
      factory: (ctx: { channelName: string }) => goodAdapter(ctx.channelName),
      acceptInstance: (_instance: object, label: string) => {
        labels.push(label);
        return true;
      },
    };
    await createChannelAdapterFromConfig({ plugin: 'feishu', name: 'feishu-bot-1' }, resolve(record));
    await createChannelAdapterFromConfig({ plugin: 'feishu', name: 'feishu-bot-2' }, resolve(record));
    await createChannelAdapterFromConfig({ plugin: 'feishu' }, resolve(record));
    // label 传实例名：实例表按 (kind,key,label) 顶替，label 相同会把先注册的实例标成 retired
    expect(labels).toEqual(['feishu-bot-1', 'feishu-bot-2', 'feishu']);
  });

  it('rejects empty / malformed / reserved instance names at the assembly gate', async () => {
    const record = { pluginId: 'demo', id: 'feishu', factory: () => goodAdapter('x') };
    await expect(
      createChannelAdapterFromConfig({ plugin: 'feishu', name: '' }, resolve(record)),
    ).rejects.toThrow(/must match/);
    await expect(
      createChannelAdapterFromConfig({ plugin: 'feishu', name: 'feishu bot' }, resolve(record)),
    ).rejects.toThrow(/must match/);
    await expect(
      createChannelAdapterFromConfig({ plugin: 'feishu', name: 'ws' }, resolve(record)),
    ).rejects.toThrow(/reserved/);
  });
});

describe('ChannelConfigSchema — instance name gates', () => {
  it('rejects instance names colliding with built-in adapters', () => {
    expect(ChannelConfigSchema.safeParse({ plugin: 'feishu', name: 'http' }).success).toBe(false);
    expect(ChannelConfigSchema.safeParse({ plugin: 'feishu', name: 'ws' }).success).toBe(false);
  });

  it('rejects malformed names and name on the type route; allows named plugin entries', () => {
    expect(ChannelConfigSchema.safeParse({ plugin: 'feishu', name: 'bad name!' }).success).toBe(false);
    expect(ChannelConfigSchema.safeParse({ plugin: 'feishu', name: '' }).success).toBe(false);
    expect(ChannelConfigSchema.safeParse({ type: 'http', name: 'public-http' }).success).toBe(false);
    expect(ChannelConfigSchema.safeParse({ plugin: 'feishu', name: 'feishu-bot-1' }).success).toBe(true);
    expect(ChannelConfigSchema.safeParse({ plugin: 'feishu' }).success).toBe(true);
  });
});

// ─────────────────────────────────────────────────────────────
// 3. Gateway 发现 + 工厂解析 + registerChannel 加固
// ─────────────────────────────────────────────────────────────

describe('Gateway discover + channel factory resolution', () => {
  it('discoverPlugins → resolvePluginChannelFactory → registerChannel (duplicate rejected)', async () => {
    const agent: AgentDefinition = {
      id: 'tester',
      home: join(root, 'agent'),
      workspace: join(root, 'workspace'),
      persona: { name: 'T', description: '', systemPrompt: 'S' },
      model: { provider: 'mock', model: 'm' },
      tools: { allow: [] },
    };
    const gateway = new Gateway(
      {
        agents: [agent],
        knowledge: { service: { manageLocal: false } },
        plugins: {
          loadPaths: [PLUGINS_SRC_DIR],
          entries: { feishu: { enabled: true } },
        },
      },
      new InMemorySessionStore(),
    );
    try {
      await gateway.discoverPlugins();
      expect(gateway.resolvePluginChannelFactory('feishu')?.id).toBe('feishu');
      const adapter = {
        name: 'demo-chan',
        start: async () => {},
        send: async () => {},
        stop: async () => {},
      };
      gateway.registerChannel(adapter);
      expect(() => gateway.registerChannel(adapter)).toThrow(/already registered/);
    } finally {
      await gateway.stop();
    }
  });
});

// ─────────────────────────────────────────────────────────────
// 4. 飞书适配器（注入 SDK fake 的真实插件代码）
// ─────────────────────────────────────────────────────────────

describe('feishu example plugin — options validation', () => {
  it('requires appId and rejects unknown / malformed options (fail loud)', () => {
    expect(() => parseOptions({})).toThrow(/appId is required/);
    expect(() => parseOptions({ appId: 'cli_1', mystery: 1 })).toThrow(/unknown option\(s\): mystery/);
    expect(() => parseOptions({ appId: 'cli_1', policy: { nope: true } })).toThrow(/unknown policy key\(s\): nope/);
    expect(() => parseOptions({ appId: 'cli_1', policy: { dmMode: 'everyone' } })).toThrow(/dmMode must be one of/);
    expect(() => parseOptions({ appId: 'cli_1', policy: { dmAllowlist: [1] } })).toThrow(/must be an array of non-empty strings/);
    expect(() => parseOptions({ appId: 'cli_1', policy: { requireMention: 'yes' } })).toThrow(/must be a boolean/);
  });

  it('rejects dmMode "pair" — the SDK would silently treat it as open', () => {
    expect(() => parseOptions({ appId: 'cli_1', policy: { dmMode: 'pair' } })).toThrow(/not implemented by the SDK/);
  });

  it('defaults: requireMention true, respondToMentionAll false; explicit values win', () => {
    expect(parseOptions({ appId: 'cli_1' }).policy).toEqual({
      requireMention: true,
      respondToMentionAll: false,
    });
    expect(parseOptions({ appId: 'cli_1', policy: { requireMention: false } }).policy.requireMention).toBe(false);
  });
});

describe('feishu example plugin — adapter behavior', () => {
  const ctx = { channelName: 'feishu', apiKey: 'app-secret', options: { appId: 'cli_1' } };

  it('requires apiKey through the credential channel', () => {
    const { lark } = fakeLark();
    expect(() => createFeishuChannelAdapter({ ...ctx, apiKey: '' }, lark)).toThrow(/apiKey is required/);
  });

  it('start wires events, awaits connect, and maps messages to ChannelMessage', async () => {
    const { lark, calls, handlers } = fakeLark();
    const adapter = createFeishuChannelAdapter(ctx, lark);
    const got: ChannelMessage[] = [];
    await adapter.start(async (msg) => { got.push(msg); });
    expect(calls.connect).toBe(1);
    expect(calls.created[0]).toMatchObject({
      appId: 'cli_1',
      appSecret: 'app-secret',
      transport: 'websocket',
      source: 'octopi-plugin:feishu',
      policy: { requireMention: true, respondToMentionAll: false },
    });

    handlers.get('message')?.(normalizedMessage());
    await new Promise((r) => setTimeout(r, 0));
    expect(got).toEqual([{
      id: 'om-1',
      channel: 'feishu',
      senderId: 'ou_user',
      senderName: '大哥',
      content: 'hello',
      conversationId: 'oc_chat',
      timestamp: 1700000000000,
      metadata: { chatType: 'p2p' },
    }]);
  });

  it('promotes replyToMessageId to the first-class replyTo anchor and keeps thread metadata', async () => {
    const { lark, handlers } = fakeLark();
    const adapter = createFeishuChannelAdapter(ctx, lark);
    const got: ChannelMessage[] = [];
    await adapter.start(async (msg) => { got.push(msg); });
    handlers.get('message')?.(normalizedMessage({
      threadId: 'omt_1', rootId: 'om_root', replyToMessageId: 'om_parent',
    }));
    await new Promise((r) => setTimeout(r, 0));
    expect(got[0]?.metadata).toEqual({ chatType: 'p2p', threadId: 'omt_1', rootId: 'om_root' });
    // 回复关联锚点（arch/outbound-messaging.md §2）：feishu 原生 reply message_id 一族
    expect(got[0]?.replyTo).toEqual({ messageId: 'om_parent' });
  });

  it('send() 回执：SendResult.messageId → providerMessageId（回复关联 L1 锚点）', async () => {
    // 证据：SDK typings（plugins/feishu/node_modules/@larksuiteoapi/node-sdk/types，
    // `interface SendResult { messageId: string }` + `send(...): Promise<SendResult>`）；
    // fake 的返回形状按该类型钉，实现侧无 messageId 时如实空回执
    const { lark, calls } = fakeLark();
    const adapter = createFeishuChannelAdapter(ctx, lark);
    await adapter.start(async () => {});
    await expect(
      adapter.send({ channel: 'feishu', conversationId: 'oc_chat', content: 'hi' }),
    ).resolves.toEqual({ providerMessageId: 'om-out' });
    expect(calls.send).toHaveLength(1);
    await adapter.stop();
  });

  it('skips media/card messages — SDK placeholder text is never fabricated as user input', async () => {
    const { lark, handlers } = fakeLark();
    const adapter = createFeishuChannelAdapter(ctx, lark);
    const got: ChannelMessage[] = [];
    await adapter.start(async (msg) => { got.push(msg); });
    // 真实 SDK 形状：image 归一化为 `![image](img_key)`（非空 content）+ resources
    handlers.get('message')?.(normalizedMessage({ content: '![image](img_v3_key)', rawContentType: 'image' }));
    handlers.get('message')?.(normalizedMessage({ content: '[file]', rawContentType: 'file', resources: [{ type: 'file', fileKey: 'f1' }] }));
    handlers.get('message')?.(normalizedMessage({ content: '   ', rawContentType: 'text' }));
    await new Promise((r) => setTimeout(r, 0));
    expect(got).toHaveLength(0);
    // post（富文本）真实文字照常转发
    handlers.get('message')?.(normalizedMessage({ content: '真实文字', rawContentType: 'post' }));
    await new Promise((r) => setTimeout(r, 0));
    expect(got).toHaveLength(1);
  });

  it('isolates handler errors from the SDK event chain', async () => {
    const { lark, handlers } = fakeLark();
    const adapter = createFeishuChannelAdapter(ctx, lark);
    await adapter.start(async () => { throw new Error('boom'); });
    expect(() => handlers.get('message')?.(normalizedMessage())).not.toThrow();
    await new Promise((r) => setTimeout(r, 0));
  });

  it('reject and error events never throw into the SDK', () => {
    const { lark, handlers } = fakeLark();
    const adapter = createFeishuChannelAdapter(ctx, lark);
    void adapter.start(async () => {});
    expect(() => handlers.get('reject')?.({ messageId: 'om-1', chatId: 'oc', senderId: 'ou', reason: 'no_mention' })).not.toThrow();
    expect(() => handlers.get('error')?.(Object.assign(new Error('ws down'), { code: 'unknown' }))).not.toThrow();
  });

  it('send maps ChannelReply to (chat, markdown, replyTo)', async () => {
    const { lark, calls } = fakeLark();
    const adapter = createFeishuChannelAdapter(ctx, lark);
    await adapter.start(async () => {});
    const reply: ChannelReply = { channel: 'feishu', conversationId: 'oc_chat', content: '**line1**\nline2', replyToId: 'om-1' };
    await adapter.send(reply);
    expect(calls.send).toEqual([{ to: 'oc_chat', input: { markdown: '**line1**\nline2' }, opts: { replyTo: 'om-1' } }]);
    await adapter.send({ channel: 'feishu', conversationId: 'oc_chat', content: 'plain' });
    expect(calls.send[1]?.opts).toBeUndefined();
  });

  it('send before start fails loud; stop is idempotent', async () => {
    const { lark, calls } = fakeLark();
    const adapter = createFeishuChannelAdapter(ctx, lark);
    await expect(adapter.send({ channel: 'feishu', conversationId: 'oc', content: 'x' })).rejects.toThrow(/not started/);
    await adapter.start(async () => {});
    await adapter.stop();
    await adapter.stop();
    expect(calls.disconnect).toBe(1);
  });

  it('start twice fails loud', async () => {
    const { lark } = fakeLark();
    const adapter = createFeishuChannelAdapter(ctx, lark);
    await adapter.start(async () => {});
    await expect(adapter.start(async () => {})).rejects.toThrow(/already started/);
  });

  it('connect failure cleans up the SDK side and rethrows (stop() after failed start is safe)', async () => {
    const { lark, calls, channel } = fakeLark();
    channel.connect = async () => { calls.connect += 1; throw new Error('handshake failed'); };
    const adapter = createFeishuChannelAdapter(ctx, lark);
    await expect(adapter.start(async () => {})).rejects.toThrow(/handshake failed/);
    expect(calls.disconnect).toBe(1);
    // 失败后状态复位：可重新 start
    channel.connect = async () => { calls.connect += 1; };
    await adapter.start(async () => {});
    expect(calls.connect).toBe(2);
  });

  it('events arriving after stop are ignored explicitly (no stale handler calls)', async () => {
    const { lark, handlers, channel } = fakeLark();
    const adapter = createFeishuChannelAdapter(ctx, lark);
    const got: ChannelMessage[] = [];
    await adapter.start(async (msg) => { got.push(msg); });
    await adapter.stop();
    handlers.get('message')?.(normalizedMessage());
    handlers.get('reject')?.({ messageId: 'om-1', chatId: 'oc', senderId: 'ou', reason: 'no_mention' });
    handlers.get('error')?.(new Error('late'));
    await new Promise((r) => setTimeout(r, 0));
    expect(got).toHaveLength(0);
  });

  it('stop keeps state on disconnect failure so stop can be retried', async () => {
    const { lark, calls, channel } = fakeLark();
    let fail = true;
    channel.disconnect = async () => {
      calls.disconnect += 1;
      if (fail) throw new Error('disconnect failed');
    };
    const adapter = createFeishuChannelAdapter(ctx, lark);
    await adapter.start(async () => {});
    fail = true;
    await expect(adapter.stop()).rejects.toThrow(/disconnect failed/);
    // 状态保留：重试 stop 成功后才清态，绝不产生第二连接
    fail = false;
    await adapter.stop();
    expect(calls.disconnect).toBe(2);
    await adapter.stop();
    expect(calls.disconnect).toBe(2);
  });
});

describe('feishu example plugin — message mapping unit', () => {
  it('toChannelMessage returns null without text and maps ids/labels', () => {
    expect(toChannelMessage('feishu', normalizedMessage({ content: '' }))).toBeNull();
    const mapped = toChannelMessage('feishu', normalizedMessage({ senderName: undefined }));
    expect(mapped).not.toBeNull();
    expect(mapped?.channel).toBe('feishu');
    expect(mapped?.senderName).toBeUndefined();
    expect(mapped?.metadata).toEqual({ chatType: 'p2p' });
  });

  it('toChannelMessage: resource-only media maps with empty content; non-text placeholder text is never used', () => {
    const media = toChannelMessage(
      'feishu',
      normalizedMessage({
        content: '![image](img_key)',
        rawContentType: 'image',
        resources: [{ type: 'image', fileKey: 'img_key' }],
      }),
    );
    expect(media?.content).toBe('');
    // 非文本类型且无 resources → null（占位符不转发）
    expect(
      toChannelMessage('feishu', normalizedMessage({ content: '[file]', rawContentType: 'file' })),
    ).toBeNull();
  });

  it('attachmentSendInput maps kinds to SDK SendInput variants (fileName defaults to basename)', () => {
    expect(attachmentSendInput({ path: '/tmp/a.png', kind: 'image' })).toEqual({ image: { source: '/tmp/a.png' } });
    expect(attachmentSendInput({ path: '/tmp/a.mp3', kind: 'audio' })).toEqual({ audio: { source: '/tmp/a.mp3' } });
    expect(attachmentSendInput({ path: '/tmp/a.mp4', kind: 'video' })).toEqual({ video: { source: '/tmp/a.mp4' } });
    expect(attachmentSendInput({ path: '/tmp/report.pdf' })).toEqual({
      file: { source: '/tmp/report.pdf', fileName: 'report.pdf' },
    });
    expect(() => attachmentSendInput({ path: '' })).toThrow(/readable path/);
  });
});

describe('feishu example plugin — media / management surface', () => {
  const ctx = { channelName: 'feishu', apiKey: 'app-secret', options: { appId: 'cli_1' } };

  it('parseOptions media: defaults and validation', () => {
    const opts = parseOptions({ appId: 'cli_1' });
    expect(opts.media).toEqual({
      maxInboundBytes: 20 * 1024 * 1024,
      maxOutboundBytes: 100 * 1024 * 1024,
      retentionDays: 7,
    });
    expect(parseOptions({ appId: 'cli_1', media: { retentionDays: 0 } }).media.retentionDays).toBe(0);
    expect(() => parseOptions({ appId: 'cli_1', media: 1 })).toThrow(/media must be an object/);
    expect(() => parseOptions({ appId: 'cli_1', media: { maxInboundBytes: -1 } })).toThrow(/maxInboundBytes/);
    expect(() => parseOptions({ appId: 'cli_1', media: { maxOutboundBytes: -1 } })).toThrow(/maxOutboundBytes/);
    expect(() => parseOptions({ appId: 'cli_1', media: { retentionDays: -1 } })).toThrow(/retentionDays/);
    expect(() => parseOptions({ appId: 'cli_1', media: { nope: 1 } })).toThrow(/unknown media option/);
  });

  it('send(): attachments map to image/file sends; replyTo anchors only the first message', async () => {
    const { lark, calls } = fakeLark();
    const adapter = createFeishuChannelAdapter(ctx, lark);
    await adapter.start(async () => {});
    const pngPath = join(root, 'a.png');
    const pdfPath = join(root, 'b.pdf');
    const png2Path = join(root, 'c.png');
    writeFileSync(pngPath, Buffer.from([0x89, 0x50, 0x4e, 0x47, 1, 2, 3, 4]));
    writeFileSync(pdfPath, 'pdf');
    writeFileSync(png2Path, 'x');
    await adapter.send({
      channel: 'feishu',
      conversationId: 'oc_chat',
      content: '看附件',
      replyToId: 'om-1',
      attachments: [
        { path: pngPath, kind: 'image', name: 'a.png' },
        { path: pdfPath, kind: 'file', name: 'b.pdf' },
      ],
    });
    expect(calls.send).toEqual([
      { to: 'oc_chat', input: { markdown: '看附件' }, opts: { replyTo: 'om-1' } },
      { to: 'oc_chat', input: { image: { source: pngPath } }, opts: undefined },
      { to: 'oc_chat', input: { file: { source: pdfPath, fileName: 'b.pdf' } }, opts: undefined },
    ]);
    calls.send.length = 0;
    // 空正文 + 附件：不发空文本消息
    await adapter.send({
      channel: 'feishu',
      conversationId: 'oc_chat',
      content: '',
      attachments: [{ path: png2Path, kind: 'image' }],
    });
    expect(calls.send).toEqual([
      { to: 'oc_chat', input: { image: { source: png2Path } }, opts: undefined },
    ]);
    await adapter.stop();
  });

  it('send(): oversize attachment fails before any send; mid-batch failure surfaces partial_delivery', async () => {
    const big = join(root, 'big.bin');
    writeFileSync(big, Buffer.alloc(32));
    const small = join(root, 'small.png');
    writeFileSync(small, 'x');
    const { lark, calls, channel } = fakeLark();
    const adapter = createFeishuChannelAdapter(
      { ...ctx, options: { appId: 'cli_1', media: { maxOutboundBytes: 16 } } },
      lark,
    );
    await adapter.start(async () => {});
    await expect(
      adapter.send({
        channel: 'feishu',
        conversationId: 'oc_chat',
        content: 'too big',
        attachments: [{ path: big, kind: 'file', name: 'big.bin' }],
      }),
    ).rejects.toThrow(/attachment too large/);
    expect(calls.send).toHaveLength(0);

    // 第二条失败：明确 partial_delivery（已发 1/2）
    let sent = 0;
    channel.send = async (_to: string, input: unknown, opts: unknown) => {
      sent += 1;
      calls.send.push({ to: _to, input, opts });
      if (sent === 2) throw new Error('upload_failed: boom');
      return { messageId: `om-${sent}` };
    };
    await expect(
      adapter.send({
        channel: 'feishu',
        conversationId: 'oc_chat',
        content: 'cap',
        attachments: [{ path: small, kind: 'image', name: 'small.png' }],
      }),
    ).rejects.toThrow(/partial_delivery: 1 of 2 parts already delivered/);
    await adapter.stop();
  });

  it('inbound media: resources are downloaded into stateDir/inbound and delivered as metadata.attachments', async () => {
    const { lark, handlers, channel } = fakeLark();
    const pngBytes = Buffer.from([0x89, 0x50, 0x4e, 0x47, 1, 2, 3, 4]);
    (channel as Record<string, unknown>).downloadResource = async (fileKey: string) =>
      fileKey === 'img1' ? pngBytes : Buffer.from('file-bytes');
    const stateDir = join(root, 'feishu-state');
    const adapter = createFeishuChannelAdapter(ctx, lark, { stateDir });
    const got: ChannelMessage[] = [];
    await adapter.start(async (msg) => { got.push(msg); });
    handlers.get('message')?.(normalizedMessage({
      rawContentType: 'image',
      content: '![image](img1)',
      resources: [{ type: 'image', fileKey: 'img1', fileName: 'cat.png' }],
    }));
    await new Promise((r) => setTimeout(r, 20));
    expect(got).toHaveLength(1);
    expect(got[0]?.content).toBe('');
    const atts = ((got[0]?.metadata as { attachments?: Array<Record<string, unknown>> } | undefined)?.attachments) ?? [];
    expect(atts).toHaveLength(1);
    expect(atts[0]).toMatchObject({ id: 'feishu:img1', name: 'cat.png', kind: 'image', mime: 'image/png', sizeBytes: 8 });
    expect(existsSync(atts[0]!.path as string)).toBe(true);
    expect((atts[0]!.path as string).startsWith(join(stateDir, 'inbound'))).toBe(true);
    expect(readFileSync(atts[0]!.path as string).equals(pngBytes)).toBe(true);
    await adapter.stop();
  });

  it('status() mirrors the SDK connection state; listConversations records recent chats', async () => {
    const { lark, channel, handlers } = fakeLark();
    let state = 'connected';
    (channel as Record<string, unknown>).getConnectionStatus = () => ({ state, reconnectAttempts: 2 });
    const stateDir = join(root, 'feishu-state-2');
    const adapter = createFeishuChannelAdapter(ctx, lark, { stateDir });
    expect(adapter.status?.()).toEqual({ state: 'dormant', detail: 'not started' });
    await adapter.start(async () => {});
    expect(adapter.status?.()).toEqual({ state: 'running' });
    state = 'reconnecting';
    expect(adapter.status?.()).toEqual({ state: 'degraded', detail: 'reconnecting to Feishu (attempt 2)' });
    handlers.get('message')?.(normalizedMessage({ chatId: 'oc_a', messageId: 'm1' }));
    handlers.get('message')?.(normalizedMessage({ chatId: 'oc_b', messageId: 'm2' }));
    await new Promise((r) => setTimeout(r, 0));
    const convs = (await adapter.listConversations?.()) ?? [];
    expect(convs.map((c) => c.conversationId)).toEqual(['oc_b', 'oc_a']);
    expect(existsSync(join(stateDir, 'feishu-recent.feishu.json'))).toBe(true);
    await adapter.stop();
  });

  it('F10/F11: domain/handshakeTimeoutMs/allowedFileDirs validate + forward to the SDK; SDK error code is preserved', async () => {
    expect(() => parseOptions({ appId: 'cli_1', domain: ' ' })).toThrow(/domain/);
    expect(() => parseOptions({ appId: 'cli_1', handshakeTimeoutMs: 0 })).toThrow(/handshakeTimeoutMs/);
    expect(() => parseOptions({ appId: 'cli_1', allowedFileDirs: [''] })).toThrow(/allowedFileDirs/);
    expect(parseOptions({ appId: 'cli_1' }).domain).toBeUndefined();
    const { lark, calls } = fakeLark();
    const adapter = createFeishuChannelAdapter(
      {
        ...ctx,
        options: {
          appId: 'cli_1',
          domain: 'lark',
          handshakeTimeoutMs: 5000,
          allowedFileDirs: ['/tmp/attachments'],
        },
      },
      lark,
    );
    await adapter.start(async () => {});
    expect(calls.created[0]).toMatchObject({
      domain: 'lark',
      handshakeTimeoutMs: 5000,
      outbound: { allowedFileDirs: ['/tmp/attachments'] },
    });
    await adapter.stop();
    const outboundAdapter = createFeishuChannelAdapter(
      {
        ...ctx,
        options: {
          appId: 'cli_1',
          allowedFileDirs: ['/tmp/attachments'],
          outbound: { textChunkLimit: 2000, ssrfGuard: true, retry: { maxAttempts: 2, baseDelayMs: 100 } },
          safety: {
            dedup: { ttl: 60000, maxEntries: 100 },
            chatQueue: { enabled: true },
            batch: { text: { delayMs: 50 }, media: { maxItems: 4 } },
          },
        },
      },
      lark,
    );
    await outboundAdapter.start(async () => {});
    expect(calls.created[1]).toMatchObject({
      outbound: {
        textChunkLimit: 2000,
        ssrfGuard: true,
        retry: { maxAttempts: 2, baseDelayMs: 100 },
        allowedFileDirs: ['/tmp/attachments'],
      },
      safety: {
        dedup: { ttl: 60000, maxEntries: 100 },
        chatQueue: { enabled: true },
        batch: { text: { delayMs: 50 }, media: { maxItems: 4 } },
      },
    });
    await outboundAdapter.stop();
    expect(() => parseOptions({ appId: 'cli_1', outbound: { nope: 1 } })).toThrow(/unknown outbound option/);
    expect(() => parseOptions({ appId: 'cli_1', outbound: { textChunkLimit: 0 } })).toThrow(/textChunkLimit/);
    expect(() => parseOptions({ appId: 'cli_1', safety: { nope: 1 } })).toThrow(/unknown safety option/);
    expect(() => parseOptions({ appId: 'cli_1', safety: { batch: { text: { delayMs: -1 } } } })).toThrow(
      /delayMs/,
    );
    const tagged = classifyFeishuError(Object.assign(new Error('rate limited'), { code: 'rate_limited' }));
    expect(tagged.message).toBe('feishu-channel: send failed [rate_limited]: rate limited');
    expect(tagged.code).toBe('rate_limited');
    const plain = new Error('plain');
    expect(classifyFeishuError(plain)).toBe(plain);
  });

  it('F9: inbound mentions are structured; outbound mentions + replyInThread anchor only the first send', async () => {
    const mapped = toChannelMessage('feishu', {
      messageId: 'om-m',
      chatId: 'oc_1',
      chatType: 'group',
      senderId: 'ou_sender',
      content: '@_user_1 hi',
      rawContentType: 'text',
      createTime: 1,
      mentions: [
        { key: '@_user_1', openId: 'ou_a', name: 'Alice', isBot: false },
        { key: '@_user_2', name: 'no-id' }, // dropped: no provider id
        { key: '@_user_3', userId: 'u_b', name: 'Bob' },
      ],
    });
    expect(mapped?.mentions).toEqual([
      { id: 'ou_a', name: 'Alice', isBot: false },
      { id: 'u_b', name: 'Bob' },
    ]);
    const { lark, calls } = fakeLark();
    const adapter = createFeishuChannelAdapter(ctx, lark);
    await adapter.start(async () => {});
    const png = join(root, 'f9.png');
    writeFileSync(png, 'x');
    await adapter.send({
      channel: 'feishu',
      conversationId: 'oc_chat',
      content: '看这里',
      replyToId: 'om-1',
      replyInThread: true,
      mentions: [{ id: 'ou_a', name: 'Alice' }],
      attachments: [{ path: png, kind: 'image', name: 'f9.png' }],
    });
    expect(calls.send[0]).toEqual({
      to: 'oc_chat',
      input: { markdown: '看这里' },
      opts: {
        replyTo: 'om-1',
        replyInThread: true,
        mentions: [{ key: 'ou_a', openId: 'ou_a', name: 'Alice' }],
      },
    });
    expect(calls.send[1]?.opts).toBeUndefined();
    await expect(
      adapter.send({
        channel: 'feishu',
        conversationId: 'oc_chat',
        content: '',
        mentions: [{ id: 'ou_a' }],
        attachments: [{ path: png, kind: 'image' }],
      }),
    ).rejects.toThrow(/mentions require a text body/);
    await expect(
      adapter.send({ channel: 'feishu', conversationId: 'oc_chat', content: 'x', replyInThread: true }),
    ).rejects.toThrow(/replyInThread requires replyToId/);
    await expect(
      adapter.send({
        channel: 'feishu',
        conversationId: 'oc_chat',
        content: 'x',
        mentions: [{ id: '  ' }],
      }),
    ).rejects.toThrow(/non-empty id/);
    expect(adapter.capabilities).toEqual({
      attachments: true,
      mentions: true,
      replyInThread: true,
      cards: true,
    });
    await adapter.stop();
  });

  it('F5: real forwarded content types are forwarded verbatim; media placeholders stay excluded', () => {
    const base = {
      chatId: 'oc_g',
      chatType: 'group',
      senderId: 'ou_s',
      senderName: 'Alice',
      createTime: 5,
    };
    const forward = toChannelMessage('feishu', {
      ...base,
      messageId: 'om-fwd',
      rawContentType: 'merge_forward',
      content: '<forwarded_messages>\n[2026-01-01] Alice:\n    hello\n</forwarded_messages>',
    });
    expect(forward?.content).toContain('<forwarded_messages>');
    expect(forward?.senderName).toBe('Alice');
    const share = toChannelMessage('feishu', {
      ...base,
      messageId: 'om-share',
      rawContentType: 'share_chat',
      content: '<group_card id="oc_target"/>',
    });
    expect(share?.content).toBe('<group_card id="oc_target"/>');
    const card = toChannelMessage('feishu', {
      ...base,
      messageId: 'om-card',
      rawContentType: 'interactive',
      content: '卡片标题\n卡片正文',
    });
    expect(card?.content).toBe('卡片标题\n卡片正文');
    const imagePlaceholder = toChannelMessage('feishu', {
      ...base,
      messageId: 'om-img',
      rawContentType: 'image',
      content: '![image](img_key)',
      resources: [],
    });
    expect(imagePlaceholder).toBeNull();
    const stickerPlaceholder = toChannelMessage('feishu', {
      ...base,
      messageId: 'om-sticker',
      rawContentType: 'sticker',
      content: '[sticker]',
      resources: [],
    });
    expect(stickerPlaceholder).toBeNull();
  });

  it('F6: question card send/update and cardAction → ChannelInteraction normalization', async () => {
    const { lark, calls, handlers } = fakeLark();
    const adapter = createFeishuChannelAdapter(ctx, lark);
    await adapter.start(async () => {});
    const interactions: Array<Record<string, unknown>> = [];
    adapter.setInteractionHandler?.((evt) => {
      interactions.push(evt as unknown as Record<string, unknown>);
    });
    const card = { question: '选一个', options: ['甲', '乙'], contextId: 'q-1' };
    const receipt = await adapter.sendQuestionCard?.('oc_chat', card);
    expect(receipt).toEqual({ providerMessageId: 'om-out' });
    const sentCard = calls.send[0]?.input as { card: Record<string, unknown> } | undefined;
    expect((sentCard?.card.header as { title: { content: string } }).title.content).toBe('选一个');
    const actions = sentCard?.card.elements as Array<{ actions: Array<{ value: Record<string, unknown> }> }>;
    expect(actions.map((a) => a.actions[0]?.value)).toEqual([
      { qid: 'q-1', answer: '甲' },
      { qid: 'q-1', answer: '乙' },
    ]);
    await adapter.markQuestionCardAnswered?.('om-out', { ...card, selected: '甲' });
    expect(calls.updatedCards).toHaveLength(1);
    expect(calls.updatedCards[0]?.messageId).toBe('om-out');
    expect(JSON.stringify(calls.updatedCards[0]?.card)).toContain('甲');
    handlers.get('cardAction')?.({
      messageId: 'om-out',
      chatId: 'oc_chat',
      operator: { openId: 'ou_clicker' },
      action: { value: { qid: 'q-1', answer: '甲' }, tag: 'button' },
    });
    await new Promise((r) => setTimeout(r, 0));
    expect(interactions).toEqual([
      {
        channel: 'feishu',
        conversationId: 'oc_chat',
        userId: 'ou_clicker',
        messageId: 'om-out',
        answer: '甲',
        contextId: 'q-1',
      },
    ]);
    await adapter.stop();
  });
});

// ─────────────────────────────────────────────────────────────
// 5. 配置闸 / 会话作用域 / Gateway 生命周期（评审 #5 补强）
// ─────────────────────────────────────────────────────────────

describe('ChannelConfigSchema — type | plugin first gate', () => {
  it('accepts exactly one of type | plugin', () => {
    expect(ChannelConfigSchema.parse({ type: 'http', port: 18180 }).type).toBe('http');
    const pluginEntry = ChannelConfigSchema.parse({ plugin: 'feishu', apiKey: 'k', options: { appId: 'cli_1' } });
    expect(pluginEntry.plugin).toBe('feishu');
    expect(() => ChannelConfigSchema.parse({})).toThrow();
    expect(() => ChannelConfigSchema.parse({ type: 'http', plugin: 'feishu' })).toThrow();
  });
});

describe('Gateway buildSessionKey — dmScope (incl. per-conversation)', () => {
  const msg = (over: Partial<ChannelMessage> = {}): ChannelMessage => ({
    id: 'om-1',
    channel: 'feishu',
    senderId: 'ou_1',
    content: 'hi',
    conversationId: 'oc_1',
    timestamp: 1,
    ...over,
  });

  const keyFor = (dmScope: 'main' | 'per-peer' | 'per-channel-peer' | 'per-conversation', message: ChannelMessage = msg()): string => {
    const gateway = new Gateway(
      {
        agents: [{
          id: 'tester',
          home: join(root, 'agent'),
          workspace: join(root, 'workspace'),
          persona: { name: 'T', description: '', systemPrompt: 'S' },
          model: { provider: 'mock', model: 'm' },
          tools: { allow: [] },
        }],
        knowledge: { service: { manageLocal: false } },
        session: { dmScope },
      },
      new InMemorySessionStore(),
    );
    return (gateway as unknown as {
      buildSessionKey: (agent: { id: string }, m: ChannelMessage) => string;
    }).buildSessionKey({ id: 'tester' }, message);
  };

  it('maps all four scopes', () => {
    expect(keyFor('main')).toBe('tester:main');
    expect(keyFor('per-peer')).toBe('tester:ou_1');
    expect(keyFor('per-channel-peer')).toBe('tester:feishu:ou_1');
    expect(keyFor('per-conversation')).toBe('tester:feishu:oc_1');
  });

  it('client sessionId always wins', () => {
    expect(keyFor('per-conversation', msg({ metadata: { sessionId: 'sess-x' } }))).toBe('sess-x');
  });
});

describe('Gateway channel lifecycle — startup buffer + reverse stop (P5b review)', () => {
  const makeAgent = () => ({
    id: 'tester',
    home: join(root, 'agent'),
    workspace: join(root, 'workspace'),
    persona: { name: 'T', description: '', systemPrompt: 'S' },
    model: { provider: 'mock', model: 'm' },
    tools: { allow: [] },
  });
  const gatewayConfig = () => ({
    agents: [makeAgent()],
    knowledge: { service: { manageLocal: false } } as never,
  });

  it('stops channels in reverse registration order', async () => {
    const order: string[] = [];
    const mk = (name: string) => ({
      name,
      start: async () => {},
      send: async () => {},
      stop: async () => { order.push(name); },
    });
    const gateway = new Gateway(gatewayConfig(), new InMemorySessionStore());
    gateway.registerChannel(mk('chan-a'));
    gateway.registerChannel(mk('chan-b'));
    await gateway.start();
    await gateway.stop();
    expect(order).toEqual(['chan-b', 'chan-a']);
  });

  it('getChannelStatuses: adapters without status() default to running after start', async () => {
    const gateway = new Gateway(gatewayConfig(), new InMemorySessionStore());
    gateway.registerChannel({ name: 'plain', start: async () => {}, send: async () => {}, stop: async () => {} });
    expect(gateway.getChannelStatuses()).toEqual([
      { name: 'plain', state: 'dormant', detail: 'not started', pairable: false },
    ]);
    await gateway.start();
    expect(gateway.getChannelStatuses()).toEqual([{ name: 'plain', state: 'running', pairable: false }]);
    await gateway.stop();
  });

  it('getChannelStatuses: adapters with status() surface their own state verbatim', async () => {
    const gateway = new Gateway(gatewayConfig(), new InMemorySessionStore());
    gateway.registerChannel({
      name: 'sick',
      start: async () => {},
      send: async () => {},
      stop: async () => {},
      status: () => ({ state: 'degraded', detail: 'poll failing (3 in a row): ECONNRESET' }),
    });
    await gateway.start();
    expect(gateway.getChannelStatuses()).toEqual([
      { name: 'sick', state: 'degraded', detail: 'poll failing (3 in a row): ECONNRESET', pairable: false },
    ]);
    await gateway.stop();
  });

  it('pairChannelInstance: 404 no live instance / 400 not pairable / pair() passthrough (review M4)', async () => {
    const gateway = new Gateway(gatewayConfig(), new InMemorySessionStore());
    gateway.registerChannel({ name: 'plain', start: async () => {}, send: async () => {}, stop: async () => {} });
    gateway.registerChannel({
      name: 'bot',
      start: async () => {},
      send: async () => {},
      stop: async () => {},
      pair: async () => ({ status: 'awaiting_scan' as const, qrContent: 'QRDATA' }),
    });
    await gateway.start();
    // pairable 能力探测随状态投影（WebUI 按钮依据）
    expect(gateway.getChannelStatuses().find((c) => c.name === 'bot')?.pairable).toBe(true);
    expect(gateway.getChannelStatuses().find((c) => c.name === 'plain')?.pairable).toBe(false);
    await expect(gateway.pairChannelInstance('nope')).rejects.toThrow(/channel_not_found/);
    await expect(gateway.pairChannelInstance('plain')).rejects.toThrow(/channel_not_pairable/);
    const result = await gateway.pairChannelInstance('bot');
    expect(result.result.qrContent).toBe('QRDATA');
    await gateway.stop();
  });

  it('listChannelConversations: 404 no live instance / empty without SPI / passthrough (picker source)', async () => {
    const gateway = new Gateway(gatewayConfig(), new InMemorySessionStore());
    gateway.registerChannel({ name: 'plain', start: async () => {}, send: async () => {}, stop: async () => {} });
    gateway.registerChannel({
      name: 'chatty',
      start: async () => {},
      send: async () => {},
      stop: async () => {},
      listConversations: async () => [
        { conversationId: 'c2', lastSeenMs: 20 },
        { conversationId: 'c1', lastSeenMs: 10 },
      ],
    });
    await gateway.start();
    await expect(gateway.listChannelConversations('nope')).rejects.toThrow(/channel_not_found/);
    // 无 listConversations SPI 的渠道：空列表（UI 回落手动填写），不是错误
    expect(await gateway.listChannelConversations('plain')).toEqual([]);
    expect(await gateway.listChannelConversations('chatty')).toEqual([
      { conversationId: 'c2', lastSeenMs: 20 },
      { conversationId: 'c1', lastSeenMs: 10 },
    ]);
    await gateway.stop();
  });

  it('getChannelStatuses: a throwing status() degrades that channel without breaking health', async () => {
    const gateway = new Gateway(gatewayConfig(), new InMemorySessionStore());
    gateway.registerChannel({
      name: 'bad-probe',
      start: async () => {},
      send: async () => {},
      stop: async () => {},
      status: () => { throw new Error('probe exploded'); },
    });
    await gateway.start();
    const statuses = gateway.getChannelStatuses();
    expect(statuses[0]?.state).toBe('degraded');
    expect(statuses[0]?.detail).toContain('probe exploded');
    await gateway.stop();
  });

  it('partial channel failure degrades: failed adapter is stopped and dropped, others proceed', async () => {
    const stopCalls: string[] = [];
    const gateway = new Gateway(gatewayConfig(), new InMemorySessionStore());
    gateway.registerChannel({
      name: 'chan-bad',
      start: async () => { throw new Error('boom'); },
      send: async () => {},
      stop: async () => { stopCalls.push('chan-bad'); },
    });
    gateway.registerChannel({
      name: 'chan-good',
      start: async () => {},
      send: async () => {},
      stop: async () => { stopCalls.push('chan-good'); },
    });
    await gateway.start();
    expect(stopCalls).toEqual(['chan-bad']); // failed one got best-effort stop
    await gateway.stop();
    expect(stopCalls).toEqual(['chan-bad', 'chan-good']);
  });

  it('all channels failing aborts startup with AggregateError (real reasons attached)', async () => {
    const gateway = new Gateway(gatewayConfig(), new InMemorySessionStore());
    gateway.registerChannel({ name: 'a', start: async () => { throw new Error('ea'); }, send: async () => {}, stop: async () => {} });
    gateway.registerChannel({ name: 'b', start: async () => { throw new Error('eb'); }, send: async () => {}, stop: async () => {} });
    const err = await gateway.start().then(() => null, (e: unknown) => e as AggregateError);
    expect(err).toBeInstanceOf(AggregateError);
    expect((err as AggregateError).message).toContain('a (ea)');
    expect((err as AggregateError).message).toContain('b (eb)');
    expect((err as AggregateError).errors).toHaveLength(2);
    await gateway.stop();
  });

  it('a failed built-in http channel is fatal even when others start', async () => {
    const gateway = new Gateway(gatewayConfig(), new InMemorySessionStore());
    const goodStopped: string[] = [];
    gateway.registerChannel({ name: 'http', start: async () => { throw new Error('EADDRINUSE'); }, send: async () => {}, stop: async () => {} });
    gateway.registerChannel({ name: 'chan-good', start: async () => {}, send: async () => {}, stop: async () => { goodStopped.push('x'); } });
    const err = await gateway.start().then(() => null, (e: unknown) => e as AggregateError);
    expect(err).toBeInstanceOf(AggregateError);
    expect((err as AggregateError).message).toContain('EADDRINUSE');
    expect(goodStopped).toEqual(['x']); // fatal path stops what did start
    await gateway.stop();
  });

  it('buffers inbound messages during startup and replays them after ready', async () => {
    const error = vi.spyOn(console, 'error').mockImplementation(() => {});
    try {
      const gateway = new Gateway(gatewayConfig(), new InMemorySessionStore());
      const inbound: ChannelMessage = {
        id: 'om-early',
        channel: 'chan-a',
        senderId: 'ou_1',
        content: 'sent while starting',
        conversationId: 'oc_1',
        timestamp: 1,
      };
      gateway.registerChannel({
        name: 'chan-a',
        // 通道先于 gateway readiness 收到消息（真实场景：后启动通道仍在握手）
        start: async (handler) => { await handler(inbound); },
        // 失败触发点随远程执行腿迁移：run 失败落 dispatchResult.status='failed'
        //（[Gateway Error] 覆盖正文、不抛出），回放循环的 catch 面由发送段失败命中——
        // 语义锚不变：缓冲→按序回放→单条失败逐条记录且不阻断其余。
        send: async () => { throw new Error('im downstream unavailable'); },
        stop: async () => {},
      });
      await gateway.start();
      // 缓冲已回放（不再排队）；消息到达全链（发送段失败 → 逐条记录，即"已回放"的直接证据）
      expect((gateway as unknown as { pendingInbound: ChannelMessage[] }).pendingInbound).toHaveLength(0);
      expect(
        error.mock.calls.some((c) => String(c[0]).includes('Queued inbound message') && String(c[0]).includes('failed after startup')),
      ).toBe(true);
      await gateway.stop();
    } finally {
      error.mockRestore();
    }
  });

  it('H3: dispatch calls adapter.typing(start) before the run and typing(stop) once it settles', async () => {
    const gateway = new Gateway(gatewayConfig(), new InMemorySessionStore());
    const typing: Array<{ conversationId: string; state: string }> = [];
    let inboundHandler: ((msg: ChannelMessage) => Promise<void>) | undefined;
    gateway.registerChannel({
      name: 'chan-t',
      start: async (handler) => {
        inboundHandler = handler;
      },
      send: async () => {},
      stop: async () => {},
      typing: (conversationId, state) => {
        typing.push({ conversationId, state });
      },
    });
    await gateway.start();
    await inboundHandler!({
      id: 'om-typing',
      channel: 'chan-t',
      senderId: 'ou_1',
      content: 'hello',
      conversationId: 'oc_typing',
      timestamp: 2,
    });
    await new Promise((r) => setTimeout(r, 0));
    expect(typing).toEqual([
      { conversationId: 'oc_typing', state: 'start' },
      { conversationId: 'oc_typing', state: 'stop' },
    ]);
    await gateway.stop();
  });

  it('F9: replies to an inbound thread message set replyInThread only when the adapter declares it', async () => {
    for (const supported of [true, false]) {
      const gateway = new Gateway(gatewayConfig(), new InMemorySessionStore());
      const replies: Array<Record<string, unknown>> = [];
      let inboundHandler: ((msg: ChannelMessage) => Promise<void>) | undefined;
      gateway.registerChannel({
        name: 'chan-thread',
        start: async (handler) => {
          inboundHandler = handler;
        },
        send: async (reply) => {
          replies.push(reply as unknown as Record<string, unknown>);
        },
        stop: async () => {},
        ...(supported ? { capabilities: { replyInThread: true } } : {}),
      });
      await gateway.start();
      await inboundHandler!({
        id: 'om-thread',
        channel: 'chan-thread',
        senderId: 'ou_1',
        content: 'hi',
        conversationId: 'oc_thread',
        timestamp: 3,
        metadata: { chatType: 'group', threadId: 'omt_1' },
      });
      await new Promise((r) => setTimeout(r, 0));
      expect(replies.length).toBeGreaterThan(0);
      expect(replies[0]?.replyInThread).toBe(supported ? true : undefined);
      await gateway.stop();
    }
  });

  it('H4: ask_user for a channel-originated run asks in the channel; same-sender reply answers it first-wins', async () => {
    const gateway = new Gateway(gatewayConfig(), new InMemorySessionStore());
    const sent: Array<{ conversationId: string; content: string }> = [];
    let handler: ((msg: ChannelMessage) => Promise<void>) | undefined;
    gateway.registerChannel({
      name: 'chan-ask',
      start: async (h) => {
        handler = h;
      },
      send: async (reply) => {
        sent.push({ conversationId: reply.conversationId, content: reply.content });
      },
      stop: async () => {},
    });
    await gateway.start();
    const g = gateway as unknown as {
      channelRunOrigins: Map<
        string,
        { channel: string; conversationId: string; senderId: string; messageId: string }
      >;
    };
    g.channelRunOrigins.set('sess-ask', {
      channel: 'chan-ask',
      conversationId: 'oc_ask',
      senderId: 'ou_ask',
      messageId: 'om-q',
    });
    const answerP = gateway.askUser({
      sessionId: 'sess-ask',
      agentId: 'tester',
      question: '继续吗？',
      options: ['是', '否'],
    });
    await new Promise((r) => setTimeout(r, 0));
    expect(sent).toHaveLength(1);
    expect(sent[0]?.content).toContain('继续吗？');
    expect(sent[0]?.content).toContain('1. 是');
    expect(sent[0]?.content).toContain('2. 否');
    // m3：控制命令（/stop）不当作答案消费，待答仍在
    await handler!({
      id: 'om-cmd',
      channel: 'chan-ask',
      senderId: 'ou_ask',
      content: '/stop',
      conversationId: 'oc_ask',
      timestamp: 7,
    });
    expect(
      (gateway as unknown as { channelPendingQuestions: Map<string, unknown> }).channelPendingQuestions.size,
    ).toBe(1);
    // 非原提问人（群聊其他人）不认领
    await handler!({
      id: 'om-other',
      channel: 'chan-ask',
      senderId: 'ou_other',
      content: '2',
      conversationId: 'oc_ask',
      timestamp: 8,
    });
    // 原提问人回数字 → 映射到选项文本
    await handler!({
      id: 'om-ans',
      channel: 'chan-ask',
      senderId: 'ou_ask',
      content: '2',
      conversationId: 'oc_ask',
      timestamp: 9,
    });
    await expect(answerP).resolves.toBe('否');
    const cancelledP = gateway.askUser({ sessionId: 'sess-ask', agentId: 'tester', question: '再问？' });
    await new Promise((r) => setTimeout(r, 0));
    gateway.cancelPendingQuestions('sess-ask');
    await expect(cancelledP).resolves.toBe('__ask_user_cancelled__');
    expect(sent.some((m) => m.content.includes('问题已取消'))).toBe(true);
    await gateway.stop();
  });

  it('F6: ask_user with options sends a question card when supported; card click answers and updates the card', async () => {
    const gateway = new Gateway(gatewayConfig(), new InMemorySessionStore());
    const textSent: string[] = [];
    const cards: Array<Record<string, unknown>> = [];
    const marked: Array<Record<string, unknown>> = [];
    let interactionHandler: ((evt: Record<string, unknown>) => Promise<void> | void) | undefined;
    gateway.registerChannel({
      name: 'chan-card',
      capabilities: { cards: true },
      start: async () => {},
      send: async (reply) => {
        textSent.push(reply.content);
      },
      stop: async () => {},
      sendQuestionCard: async (conversationId, card) => {
        cards.push({ conversationId, card });
        return { providerMessageId: 'om-card-1' };
      },
      markQuestionCardAnswered: async (messageId, card) => {
        marked.push({ messageId, card });
      },
      setInteractionHandler: (handler) => {
        interactionHandler = handler as unknown as (evt: Record<string, unknown>) => Promise<void> | void;
      },
    });
    await gateway.start();
    const g = gateway as unknown as {
      channelRunOrigins: Map<
        string,
        { channel: string; conversationId: string; senderId: string; messageId: string }
      >;
    };
    g.channelRunOrigins.set('sess-card', {
      channel: 'chan-card',
      conversationId: 'oc_card',
      senderId: 'ou_card',
      messageId: 'om-q',
    });
    const answerP = gateway.askUser({
      sessionId: 'sess-card',
      agentId: 'tester',
      question: '选一个',
      options: ['甲', '乙'],
    });
    await new Promise((r) => setTimeout(r, 0));
    expect(textSent).toHaveLength(0); // 卡片已发，不再发文本
    expect(cards).toEqual([{ conversationId: 'oc_card', card: expect.objectContaining({ question: '选一个', options: ['甲', '乙'] }) }]);
    const cardCtx = (cards[0]?.card as { contextId?: string } | undefined)?.contextId;
    expect(cardCtx).toBeTruthy();
    // 非提问人点击不认领
    await interactionHandler?.({
      channel: 'chan-card',
      conversationId: 'oc_card',
      userId: 'ou_intruder',
      messageId: 'om-card-1',
      contextId: cardCtx,
      answer: '甲',
    });
    // M1：错配 contextId（旧卡片）不认领
    await interactionHandler?.({
      channel: 'chan-card',
      conversationId: 'oc_card',
      userId: 'ou_card',
      messageId: 'om-card-1',
      contextId: 'q-old',
      answer: '甲',
    });
    expect(marked).toHaveLength(0);
    // 提问人点击 → 答案 + 卡片回显已选
    await interactionHandler?.({
      channel: 'chan-card',
      conversationId: 'oc_card',
      userId: 'ou_card',
      messageId: 'om-card-1',
      contextId: cardCtx,
      answer: '乙',
    });
    await expect(answerP).resolves.toBe('乙');
    expect(marked).toHaveLength(1);
    expect(marked[0]).toMatchObject({ messageId: 'om-card-1', card: { selected: '乙' } });
    await gateway.stop();
  });

  it('H4 approval: tool approval for a channel run is asked in the channel; clicker answers and card shows the choice', async () => {
    const gateway = new Gateway(gatewayConfig(), new InMemorySessionStore());
    const cards: Array<Record<string, unknown>> = [];
    const marked: Array<Record<string, unknown>> = [];
    let interactionHandler: ((evt: Record<string, unknown>) => Promise<void> | void) | undefined;
    gateway.registerChannel({
      name: 'chan-appr',
      capabilities: { cards: true },
      start: async () => {},
      send: async () => {},
      stop: async () => {},
      sendQuestionCard: async (conversationId, card) => {
        cards.push({ conversationId, card });
        return { providerMessageId: 'om-appr-1' };
      },
      markQuestionCardAnswered: async (messageId, card) => {
        marked.push({ messageId, card });
      },
      setInteractionHandler: (handler) => {
        interactionHandler = handler as unknown as (evt: Record<string, unknown>) => Promise<void> | void;
      },
    });
    await gateway.start();
    const g = gateway as unknown as {
      channelRunOrigins: Map<
        string,
        { channel: string; conversationId: string; senderId: string; messageId: string }
      >;
      pendingApprovals: Map<string, { status: string }>;
    };
    g.channelRunOrigins.set('sess-appr', {
      channel: 'chan-appr',
      conversationId: 'oc_appr',
      senderId: 'ou_appr',
      messageId: 'om-q',
    });
    const decisionP = gateway.requestApproval({
      sessionId: 'sess-appr',
      agentId: 'tester',
      request: {
        kind: 'high_risk',
        toolName: 'bash',
        arguments: { command: 'rm -rf /tmp/x' },
        riskLevel: 'high',
        riskDescription: '删除目录',
        actionDescription: '执行 rm -rf /tmp/x',
      },
      timeoutMs: 60_000,
    });
    await new Promise((r) => setTimeout(r, 0));
    expect(cards).toHaveLength(1);
    const approvalCard = cards[0]?.card as
      | { question?: string; options?: string[]; contextId?: string }
      | undefined;
    expect(String(approvalCard?.question)).toContain('需要审批：bash');
    expect(approvalCard?.options).toEqual(['批准（本次）', '批准（本会话）', '始终批准', '拒绝']);
    // 非提问人点击不认领；空 userId（M4）也不认领
    await interactionHandler?.({
      channel: 'chan-appr',
      conversationId: 'oc_appr',
      userId: 'ou_other',
      messageId: 'om-appr-1',
      contextId: approvalCard?.contextId,
      answer: '批准（本次）',
    });
    await interactionHandler?.({
      channel: 'chan-appr',
      conversationId: 'oc_appr',
      userId: '',
      messageId: 'om-appr-1',
      contextId: approvalCard?.contextId,
      answer: '批准（本次）',
    });
    expect([...g.pendingApprovals.values()][0]?.status).toBe('pending');
    // M1：旧卡片/错配 contextId 不认领
    await interactionHandler?.({
      channel: 'chan-appr',
      conversationId: 'oc_appr',
      userId: 'ou_appr',
      messageId: 'om-appr-1',
      contextId: 'approval:old',
      answer: '批准（本次）',
    });
    expect([...g.pendingApprovals.values()][0]?.status).toBe('pending');
    // 提问人点击「批准（本次）」
    await interactionHandler?.({
      channel: 'chan-appr',
      conversationId: 'oc_appr',
      userId: 'ou_appr',
      messageId: 'om-appr-1',
      contextId: approvalCard?.contextId,
      answer: '批准（本次）',
    });
    await expect(decisionP).resolves.toMatchObject({ decision: 'approve' });
    expect(marked[0]).toMatchObject({ messageId: 'om-appr-1', card: { selected: '已批准（本次）' } });
    // M3：cancelPendingApprovals 清理渠道待答并回显卡片
    const secondApproval = gateway.requestApproval({
      sessionId: 'sess-appr',
      agentId: 'tester',
      request: {
        kind: 'high_risk',
        toolName: 'bash',
        arguments: { command: 'rm -rf /tmp/y' },
        riskLevel: 'high',
        riskDescription: '删除目录',
        actionDescription: '执行 rm -rf /tmp/y',
      },
      timeoutMs: 60_000,
    });
    await new Promise((r) => setTimeout(r, 0));
    const pendingMap = (gateway as unknown as { channelPendingQuestions: Map<string, unknown> })
      .channelPendingQuestions;
    expect(pendingMap.size).toBe(1);
    gateway.cancelPendingApprovals('sess-appr');
    expect(pendingMap.size).toBe(0);
    await expect(secondApproval).resolves.toMatchObject({ decision: 'deny' });
    await gateway.stop();
  });

  it('H4 approval (text fallback): numbered options; invalid reply is not consumed; number approves', async () => {
    const gateway = new Gateway(gatewayConfig(), new InMemorySessionStore());
    const texts: string[] = [];
    let handler: ((msg: ChannelMessage) => Promise<void>) | undefined;
    gateway.registerChannel({
      name: 'chan-appr-text',
      start: async (h) => {
        handler = h;
      },
      send: async (reply) => {
        texts.push(reply.content);
      },
      stop: async () => {},
    });
    await gateway.start();
    const g = gateway as unknown as {
      channelRunOrigins: Map<string, { channel: string; conversationId: string; senderId: string; messageId: string }>;
      pendingApprovals: Map<string, { status: string }>;
      channelPendingQuestions: Map<string, unknown>;
    };
    g.channelRunOrigins.set('sess-atxt', {
      channel: 'chan-appr-text',
      conversationId: 'oc_atxt',
      senderId: 'ou_atxt',
      messageId: 'om-q',
    });
    const decisionP = gateway.requestApproval({
      sessionId: 'sess-atxt',
      agentId: 'tester',
      request: {
        kind: 'high_risk',
        toolName: 'bash',
        arguments: { command: 'rm -rf /tmp/z' },
        riskLevel: 'high',
        riskDescription: '删除目录',
        actionDescription: '执行 rm -rf /tmp/z',
      },
      timeoutMs: 60_000,
    });
    await new Promise((r) => setTimeout(r, 0));
    expect(texts[0]).toContain('1. 批准（本次）');
    // 无效回答：不消费（待答仍在，审批仍 pending）
    await handler!({
      id: 'om-bad',
      channel: 'chan-appr-text',
      senderId: 'ou_atxt',
      content: '免了吧',
      conversationId: 'oc_atxt',
      timestamp: 11,
    });
    expect(g.channelPendingQuestions.size).toBe(1);
    expect([...g.pendingApprovals.values()][0]?.status).toBe('pending');
    // 数字编号 → 批准（本次）
    await handler!({
      id: 'om-good',
      channel: 'chan-appr-text',
      senderId: 'ou_atxt',
      content: '1',
      conversationId: 'oc_atxt',
      timestamp: 12,
    });
    await expect(decisionP).resolves.toMatchObject({ decision: 'approve' });
    expect(g.channelPendingQuestions.size).toBe(0);
    await gateway.stop();
  });
});
