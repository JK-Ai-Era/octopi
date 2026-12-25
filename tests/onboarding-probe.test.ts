/**
 * 探针鉴权头回归（评审 B1）：probeProvider 必须把展开后的真 key 放进
 * Authorization，绝不能把 `${VAR}` 字面量发出去（曾导致非 Ollama 路径恒 401）。
 * 起本地假 HTTP 端点断言请求头——真实 provider 链路，无 seam。
 */

import { afterEach, describe, expect, it } from 'vitest';
import { createServer, type Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import { fileURLToPath } from 'node:url';
import { probeProvider } from '../packages/engine/src/config-admin/onboarding-apply.js';
import type { OnboardingChoices } from '../packages/engine/src/config-admin/onboarding.js';
import {
  listProviderPresets,
  listProviderAccessModes,
} from '../packages/engine/src/config-admin/model-presets.js';

/** 仓库根 plugins/（出厂插件源码目录；测试直跑无 dist/plugins） */
const repoPluginsDir = fileURLToPath(new URL('../plugins/', import.meta.url));

let server: Server | undefined;
afterEach(() => {
  server?.close();
  server = undefined;
});

function baseChoices(overrides: Partial<OnboardingChoices> = {}): OnboardingChoices {
  return {
    lang: 'zh',
    initMode: 'cli',
    deploymentMode: 'personal',
    providerId: 'custom',
    providerOverrides: { baseUrl: '' }, // 由各用例填
    apiKey: 'sk-real-secret-123',
    modelId: 'test-model',
    ...overrides,
  };
}

describe('probeProvider 鉴权头（B1 回归）', () => {
  it('Authorization 带真 key、不含 ${ 占位符字面量', async () => {
    const seen: Array<{ url: string; auth: string | undefined }> = [];
    server = createServer((req, res) => {
      seen.push({ url: req.url ?? '', auth: req.headers.authorization });
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end('{}');
    });
    await new Promise<void>((r) => server!.listen(0, '127.0.0.1', r));
    const port = (server!.address() as AddressInfo).port;

    const outcome = await probeProvider(
      baseChoices({ providerOverrides: { baseUrl: `http://127.0.0.1:${port}/v1` } }),
    );

    expect(outcome).toBe('ok'); // 假端点 200 → 探针通过
    expect(seen.length).toBeGreaterThan(0);
    const auth = seen[0].auth ?? '';
    expect(auth).toBe('Bearer sk-real-secret-123');
    expect(auth).not.toContain('${'); // B1 病灶判据
  });

  it('连接失败不误判为 auth（isAvailable 折叠异常为 false；四类归并锚在 classifyProbeError 单测）', async () => {
    const outcome = await probeProvider(
      baseChoices({ providerOverrides: { baseUrl: 'http://127.0.0.1:1/v1' } }),
    );
    expect(['network', 'server']).toContain(outcome);
  });

  it('401/403 归类为 auth（不再折叠成"服务端异常"——key 与端点不匹配是可修问题）', async () => {
    server = createServer((_req, res) => {
      res.writeHead(401, { 'content-type': 'application/json' });
      res.end('{"error":{"message":"Invalid API Key","code":"401"}}');
    });
    await new Promise<void>((r) => server!.listen(0, '127.0.0.1', r));
    const port = (server!.address() as AddressInfo).port;
    const outcome = await probeProvider(
      baseChoices({ providerOverrides: { baseUrl: `http://127.0.0.1:${port}/v1` } }),
    );
    expect(outcome).toBe('auth');
  });

  it('插件型预设（deepseek）经出厂插件工厂构建 provider，探针真的发出请求（不再折叠成 server）', async () => {
    const seen: Array<{ url: string; auth: string | undefined }> = [];
    server = createServer((req, res) => {
      seen.push({ url: req.url ?? '', auth: req.headers.authorization });
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end('{"data":[]}');
    });
    await new Promise<void>((r) => server!.listen(0, '127.0.0.1', r));
    const port = (server!.address() as AddressInfo).port;

    const outcome = await probeProvider(
      baseChoices({
        providerId: 'deepseek',
        accessModeId: 'standard',
        apiKey: 'sk-deepseek-test',
        modelId: 'deepseek-flash',
        providerOverrides: { baseUrl: `http://127.0.0.1:${port}` },
      }),
      { factoryRoot: repoPluginsDir },
    );

    expect(outcome).toBe('ok');
    expect(seen.length).toBeGreaterThan(0);
    expect(seen[0]!.auth).toBe('Bearer sk-deepseek-test');
  });

  it('对话探针发的是模型 id，不是展示名（name 只展示，绝不进请求）', async () => {
    const bodies: string[] = [];
    server = createServer((req, res) => {
      if ((req.url ?? '').endsWith('/models')) {
        res.writeHead(404, { 'content-type': 'application/json' });
        res.end('{"error":{"message":"no route"}}');
        return;
      }
      let b = '';
      req.on('data', (c) => (b += String(c)));
      req.on('end', () => {
        bodies.push(b);
        res.writeHead(400, { 'content-type': 'application/json' }); // 400 = 连通成立
        res.end('{"error":{"message":"model..."}}');
      });
    });
    await new Promise<void>((r) => server!.listen(0, '127.0.0.1', r));
    const port = (server!.address() as AddressInfo).port;
    const outcome = await probeProvider({
      ...baseChoices({
        providerId: 'mimo',
        accessModeId: 'token-plan',
        apiKey: 'tp-test',
        modelId: 'mimo-v2.6-pro',
        providerOverrides: { baseUrl: `http://127.0.0.1:${port}/v1` },
      }),
    });
    expect(outcome).toBe('ok');
    expect(bodies.length).toBeGreaterThan(0);
    // 旧实现发的是展示名 "MiMo V2.6 Pro"（被服务端 400 Unsupported model）
    expect(JSON.parse(bodies[0]!).model).toBe('mimo-v2.6-pro');
  });
});

describe('全预设 × 全接入方式：探针必须能构造 provider 并发出请求', () => {
  it('每一个预设/接入方式都走通 probeProvider（插件型预设同样）', async () => {
    const hits: string[] = [];
    server = createServer((req, res) => {
      hits.push(req.url ?? '');
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end('{"data":[]}');
    });
    await new Promise<void>((r) => server!.listen(0, '127.0.0.1', r));
    const base = `http://127.0.0.1:${(server!.address() as AddressInfo).port}`;

    const failures: string[] = [];
    for (const preset of listProviderPresets()) {
      for (const mode of listProviderAccessModes(preset)) {
        const modelId = preset.custom ? 'my-model' : (preset.models[0]?.id ?? 'my-model');
        const outcome = await probeProvider(
          baseChoices({
            providerId: preset.id,
            accessModeId: mode.id,
            apiKey: 'sk-probe-test',
            modelId,
            providerOverrides: { baseUrl: base },
          }),
          { factoryRoot: repoPluginsDir },
        );
        if (outcome !== 'ok') failures.push(`${preset.id}/${mode.id}: ${outcome}`);
      }
    }
    expect(failures).toEqual([]);
    expect(hits.length).toBeGreaterThan(0);
  });
});
