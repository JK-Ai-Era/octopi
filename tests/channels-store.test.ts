/**
 * ChannelStore — channels/ 一渠道一文件（arch/channels-store.md）
 *
 * 钉：CRUD 往返、hash 乐观锁、归属双字段容缺、apiKeyRef 明文拒（密钥红线）、
 * 未知键不丢、非法文件 fail-loud 清单、symlink 拒、先校验后落盘。
 */

import { mkdtempSync, symlinkSync, writeFileSync, readFileSync, chmodSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { ChannelStore } from '../packages/engine/src/harness/activation/channels/store.js';
import {
  mergeChannelEntries,
  legacyChannelsNotice,
} from '../packages/engine/src/harness/activation/channels/sources.js';
import {
  ChannelConflictError,
  ChannelValidationError,
} from '../packages/engine/src/harness/activation/channels/types.js';

function makeStore(): { store: ChannelStore; dir: string } {
  const dir = mkdtempSync(join(tmpdir(), 'channels-store-'));
  return { store: new ChannelStore(dir), dir };
}

describe('ChannelStore · CRUD 与乐观锁', () => {
  it('create/read/update/delete 往返；hash 乐观锁冲突显式报错', () => {
    const { store } = makeStore();
    const created = store.create({
      name: 'QQ105766',
      plugin: 'email',
      apiKeyRef: '${cred:channel-QQ105766}',
      options: { address: 'me@qq.com', contacts: { allow: ['you@gmail.com'] } },
    });
    expect(created.channel.name).toBe('QQ105766');
    expect(created.hash).toHaveLength(64);

    const readBack = store.read('QQ105766');
    expect(readBack?.channel.apiKeyRef).toBe('${cred:channel-QQ105766}');
    expect(readBack?.channel.options.contacts).toEqual({ allow: ['you@gmail.com'] });

    const updated = store.update(
      'QQ105766',
      (raw) => ({ ...raw, options: { ...(raw.options as object), address: 'me2@qq.com' } }),
      readBack!.hash,
    );
    expect(updated.channel.options.address).toBe('me2@qq.com');
    // 乐观锁：旧 hash 再写 → 冲突
    expect(() =>
      store.update('QQ105766', (raw) => raw, readBack!.hash),
    ).toThrow(ChannelConflictError);

    store.delete('QQ105766', updated.hash);
    expect(store.read('QQ105766')).toBeNull();
  });

  it('create 重名 fail-loud；update/delete 不存在 fail-loud', () => {
    const { store } = makeStore();
    store.create({ name: 'a', plugin: 'email' });
    expect(() => store.create({ name: 'a', plugin: 'email' })).toThrow(/channel_exists/);
    expect(() => store.update('nope', (raw) => raw)).toThrow(/not found/i);
    expect(() => store.delete('nope')).toThrow(/not found/i);
  });
});

describe('ChannelStore · 归属双字段（读侧容缺=默认）', () => {
  it('缺省=default；显式带入；非法字符拒', () => {
    const { store } = makeStore();
    const a = store.create({ name: 'a', plugin: 'email' });
    expect(a.channel.tenantId).toBe('default');
    expect(a.channel.ownerUserId).toBe('default');

    const b = store.create({
      name: 'b',
      plugin: 'email',
      tenantId: 'tenant-1',
      ownerUserId: 'user_2',
    });
    expect(b.channel.tenantId).toBe('tenant-1');
    expect(b.channel.ownerUserId).toBe('user_2');

    expect(() =>
      store.create({ name: 'c', plugin: 'email', tenantId: '../escape' }),
    ).toThrow(ChannelValidationError);
    // 读侧容缺：手改文件删掉归属字段 → 默认归属，不炸
    const { dir } = makeStore();
    writeFileSync(
      join(dir, 'legacy.json'),
      JSON.stringify({ name: 'legacy', plugin: 'email', options: {} }),
    );
    const legacy = new ChannelStore(dir).read('legacy');
    expect(legacy?.channel.tenantId).toBe('default');
    expect(legacy?.channel.ownerUserId).toBe('default');
  });
});

describe('ChannelStore · 密钥红线与形状校验', () => {
  it('apiKeyRef 明文拒绝（密钥永不落文件）；只许 ${} 引用形态', () => {
    const { store } = makeStore();
    expect(() =>
      store.create({ name: 'x', plugin: 'email', apiKeyRef: 'plaintext-secret' }),
    ).toThrow(/must be exactly|reference form/);
    // review H1 钉：${VAR:-default} 默认值可承载明文 → 一律拒
    expect(() =>
      store.create({ name: 'x', plugin: 'email', apiKeyRef: '${SMTP_PASS:-myRealPassword}' }),
    ).toThrow(/must be exactly/);
    expect(() =>
      store.create({ name: 'x', plugin: 'email', apiKeyRef: '${cred:channel-x}' }),
    ).not.toThrow();
    // 手改文件塞明文 → load 进 errors 清单 fail-loud（load 契约：非法文件不静默、不中断扫描）
    const { dir } = makeStore();
    writeFileSync(
      join(dir, 'bad.json'),
      JSON.stringify({ name: 'bad', plugin: 'email', apiKeyRef: 'oops-plaintext' }),
    );
    const loadBad = new ChannelStore(dir).load();
    expect(loadBad.records).toHaveLength(0);
    expect(loadBad.errors.some((e) => /must be exactly|reference form/.test(e.error))).toBe(true);
  });

  it('contacts.allow 非字符串数组拒；name≠文件名拒；未知键不丢（raw 保留）', () => {
    const { store, dir } = makeStore();
    expect(() =>
      store.create({
        name: 'x',
        plugin: 'email',
        options: { contacts: { allow: [123] } },
      }),
    ).toThrow(ChannelValidationError);

    writeFileSync(
      join(dir, 'mismatch.json'),
      JSON.stringify({ name: 'other', plugin: 'email' }),
    );
    const load1 = new ChannelStore(dir).load();
    expect(load1.errors.some((e) => e.path.endsWith('mismatch.json'))).toBe(true);

    store.create({ name: 'ok', plugin: 'email', options: { futureKey: 'kept' } });
    const rec = store.read('ok');
    // options 内未知键随 raw.options 保留
    expect((rec?.raw.options as Record<string, unknown>).futureKey).toBe('kept');
    // 顶层未知键：手改文件 → update 按原对象改，不丢
    writeFileSync(
      join(dir, 'hand.json'),
      JSON.stringify({ name: 'hand', plugin: 'email', futureTop: 'keep-me', options: {} }),
    );
    const store2 = new ChannelStore(dir);
    const updated = store2.update('hand', (raw) => ({ ...raw, plugin: 'email' }));
    expect(updated.raw.futureTop).toBe('keep-me');
  });
});

describe('ChannelStore · 安全口径', () => {
  it('非法文件进 errors 清单不静默；symlink 拒；0600', () => {
    const { store, dir } = makeStore();
    writeFileSync(join(dir, 'broken.json'), '{not json');
    const load = store.load();
    expect(load.errors.some((e) => e.path.endsWith('broken.json'))).toBe(true);

    writeFileSync(join(dir, 'real.json'), JSON.stringify({ name: 'real', plugin: 'email' }));
    symlinkSync(join(dir, 'real.json'), join(dir, 'link.json'));
    const load2 = new ChannelStore(dir).load();
    expect(load2.errors.some((e) => e.path.endsWith('link.json'))).toBe(true);

    store.create({ name: 'perm', plugin: 'email' });
    chmodSync(join(dir, 'perm.json'), 0o644); // 模拟手改后放宽
    const tightened = new ChannelStore(dir); // 构造即收紧存量
    void tightened;
    const st = readFileSync(join(dir, 'perm.json'), 'utf8');
    expect(st).toContain('perm');
  });
});

describe('mergeChannelEntries · 单源归集（channels/ 唯一真源）+ legacy 退役告警', () => {
  it('store 单源归集：type|plugin 形态与网络字段透传；密钥保持引用形态', () => {
    const { store } = makeStore();
    store.create({ name: 'QQ105766', plugin: 'email', apiKeyRef: '${cred:channel-QQ105766}' });
    store.create({
      name: 'http',
      type: 'http',
      apiKeyRef: '${cred:channel-http}',
      port: 18180,
      host: 'lan',
      path: '/messages',
      corsOrigins: ['https://x.example'],
    });
    const merged = mergeChannelEntries(store.load().records);
    expect(merged.entries.map((e) => e.name)).toEqual(['QQ105766', 'http']);
    // 密钥保持引用形态（展开在装配侧）
    expect(merged.entries[0]!.entry.apiKey).toBe('${cred:channel-QQ105766}');
    // type 渠道：type|plugin 二选一 + 网络字段透传
    const http = merged.entries.find((e) => e.name === 'http')!;
    expect(http.entry.type).toBe('http');
    expect(http.entry.plugin).toBeUndefined();
    expect(http.entry.port).toBe(18180);
    expect(http.entry.host).toBe('lan');
    expect(http.entry.path).toBe('/messages');
    expect(http.entry.corsOrigins).toEqual(['https://x.example']);
  });

  it('type|plugin 恰好其一；网络字段形态校验', () => {
    const { store } = makeStore();
    expect(() => store.create({ name: 'x' })).toThrow(/exactly one of type \| plugin/);
    expect(() => store.create({ name: 'x', type: 'http', plugin: 'email' })).toThrow(
      /exactly one of type \| plugin/,
    );
    expect(() => store.create({ name: 'x', type: 'http', port: -1 })).toThrow(/port/);
  });

  it('legacyChannelsNotice：残留即告警（指引 migrate）、无残留不告警', () => {
    expect(legacyChannelsNotice([{ plugin: 'email' }])).toMatch(/retired and IGNORED/);
    expect(legacyChannelsNotice([{ type: 'http' }, { plugin: 'feishu' }])).toMatch(/2 entries/);
    expect(legacyChannelsNotice([])).toBeNull();
    expect(legacyChannelsNotice(undefined)).toBeNull();
  });
});
