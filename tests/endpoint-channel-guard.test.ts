/**
 * 通知端点指向护栏（拍板 2026-12-15）：builtin 控制台渠道（http/ws 接入面）不是
 * 外发渠道——不可挂通知端点（create 与 update 改 channel 同拦）。判据单源
 * channels/types.isBuiltinChannel，经 EndpointServiceOptions.resolveChannelKind
 * 注入（缺省不拦 = 嵌入式部署自担）。
 */
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { EndpointRegistry } from '@octopi-agent/engine/harness/activation/notifications/registry.js';
import { EndpointService } from '@octopi-agent/engine/harness/activation/notifications/service.js';
import { createChannelKindResolver } from '@octopi-agent/engine/harness/activation/channels/store.js';
import { isBuiltinChannel } from '@octopi-agent/engine/harness/activation/channels/types.js';

let dir: string;

beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), 'octopi-endpoint-guard-'));
});

afterEach(() => {
  rmSync(dir, { recursive: true, force: true });
});

describe('isBuiltinChannel 判据单源', () => {
  it('type 形 = builtin；plugin 形不是', () => {
    expect(isBuiltinChannel({ type: 'http' })).toBe(true);
    expect(isBuiltinChannel({ plugin: 'email' })).toBe(false);
    expect(isBuiltinChannel({ type: 'http', plugin: undefined })).toBe(true);
    expect(isBuiltinChannel({ type: '  ', plugin: undefined })).toBe(false);
  });
});

describe('EndpointService — builtin 渠道端点护栏', () => {
  it('create/update 指向 builtin 被拒；plugin 放行；缺省分类器不拦', () => {
    const registry = new EndpointRegistry(join(dir, 'notifications-a'));
    const service = new EndpointService(registry, async () => undefined, {
      resolveChannelKind: (channel) => (channel === 'http' ? 'builtin' : 'plugin'),
    });

    expect(() =>
      service.create({ id: 'endpoint-e1', name: 'N', channel: 'http', target: 'sess-1' }),
    ).toThrow(/endpoint_channel_builtin/);
    expect(() =>
      service.create({ id: 'endpoint-e2', name: 'N', channel: 'feishu', target: 'oc_1' }),
    ).not.toThrow();
    // 改 channel 重指向 = 与新建同护栏（防绕过）
    expect(() => service.update('endpoint-e2', { channel: 'http' })).toThrow(/endpoint_channel_builtin/);
    expect(() => service.update('endpoint-e2', { name: 'N2' })).not.toThrow();

    // 缺省（无分类器）不拦：嵌入式部署自担
    const bare = new EndpointService(registry, async () => undefined);
    expect(() =>
      bare.create({ id: 'endpoint-e3', name: 'N', channel: 'http', target: 'sess-1' }),
    ).not.toThrow();
  });
});

describe('createChannelKindResolver（单源组合：store 读取 + 判据）', () => {
  it('builtin→builtin；plugin→plugin；缺失→plugin；声明损坏→unresolvable', () => {
    const channelsDir = join(dir, 'channels');
    mkdirSync(channelsDir, { recursive: true });
    writeFileSync(
      join(channelsDir, 'http.json'),
      JSON.stringify({ name: 'http', type: 'http', apiKeyRef: '', options: {} }),
      'utf8',
    );
    writeFileSync(
      join(channelsDir, 'feishu.json'),
      JSON.stringify({ name: 'feishu', plugin: 'feishu', apiKeyRef: '', options: {} }),
      'utf8',
    );
    writeFileSync(join(channelsDir, 'bad.json'), '{not-json', 'utf8');
    const resolve = createChannelKindResolver(channelsDir);
    expect(resolve('http')).toBe('builtin');
    expect(resolve('feishu')).toBe('plugin');
    expect(resolve('missing')).toBe('plugin');
    expect(resolve('bad')).toBe('unresolvable');
  });

  it('unresolvable → 端点创建被域错误拒绝（endpoint_channel_unresolvable，不漏 500）', () => {
    const channelsDir = join(dir, 'channels-bad');
    mkdirSync(channelsDir, { recursive: true });
    writeFileSync(join(channelsDir, 'bad.json'), '{not-json', 'utf8');
    const registry = new EndpointRegistry(join(dir, 'notifications-bad'));
    const service = new EndpointService(registry, async () => undefined, {
      resolveChannelKind: createChannelKindResolver(channelsDir),
    });
    expect(() =>
      service.create({ id: 'endpoint-e4', name: 'N', channel: 'bad', target: 't' }),
    ).toThrow(/endpoint_channel_unresolvable/);
  });
});
