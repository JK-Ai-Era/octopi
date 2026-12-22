/**
 * 解析链路进程/线程隔离 — 文本 worker / Knowledge 独立子进程 / DocumentPort worker
 *
 * 回归：Gateway 不得与 Knowledge 共进程；CPU 密集步骤不得占事件循环。
 */
import { describe, expect, it, beforeAll, afterAll } from 'vitest';
import { mkdtemp, writeFile, rm, mkdir, stat } from 'node:fs/promises';
import { createHash } from 'node:crypto';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createServer } from 'node:net';
import { parseTextInWorker } from '../../packages/engine/src/harness/knowledge/parse-text-in-worker.js';
import { startKnowledgeServiceProcess } from '../../packages/engine/src/harness/knowledge/start-service-process.js';
import { createWorkerDocumentPort } from '../../packages/engine/src/harness/capabilities/document/worker-port.js';
import { markdownAdapter, textAdapter } from '../../packages/engine/src/harness/knowledge/adapters.js';
import { buildFtsTokens } from '../../packages/engine/src/harness/knowledge/fts.js';
import { KnowledgeDatabase } from '../../packages/engine/src/harness/knowledge/db.js';
import { KnowledgeSourceStore } from '../../packages/engine/src/harness/knowledge/source-store.js';
import { KnowledgeIndexStore } from '../../packages/engine/src/harness/knowledge/index-store.js';

/** 必死端点：临时占用端口随即释放——比固定端口（如 :9）更不受环境干扰（评审 n4） */
async function deadEndpointUrl(): Promise<string> {
  const srv = createServer();
  await new Promise<void>((resolve) => srv.listen(0, '127.0.0.1', resolve));
  const { port } = srv.address() as { port: number };
  await new Promise<void>((resolve) => srv.close(() => resolve()));
  return `http://127.0.0.1:${port}`;
}

describe('parse isolation (workers / child process)', () => {
  let dir: string;

  beforeAll(async () => {
    dir = await mkdtemp(join(tmpdir(), 'octopi-parse-iso-'));
  });

  afterAll(async () => {
    await rm(dir, { recursive: true, force: true });
  });

  it('parseTextInWorker 与主线程 adapter.chunk 结果一致，且预计算 ftsToks', async () => {
    const body = [
      '# Title',
      '',
      '段落一：知识服务拆分。',
      '',
      '段落二：File 本位防重。',
      '',
      'function hello() { return 1; }',
    ].join('\n');
    const p = join(dir, 'sample.md');
    await writeFile(p, body, 'utf8');

    const parsed = await parseTextInWorker(p, { sizeDecision: 'ok' });
    const expected = markdownAdapter.chunk(body, p);
    expect(parsed.adapterId).toBe('markdown');
    expect(parsed.chunks.map((c) => c.text)).toEqual(expected.map((c) => c.text));
    expect(parsed.chunks.length).toBeGreaterThan(0);
    for (const c of parsed.chunks) {
      expect(c.ftsToks).toBe(buildFtsTokens(c.text, p));
    }
    expect(parsed.contentHash).toMatch(/^[a-f0-9]{64}$/);
  });

  it('parseTextInWorker partial 截断', async () => {
    const body = 'x'.repeat(5000);
    const p = join(dir, 'big.txt');
    await writeFile(p, body, 'utf8');
    const parsed = await parseTextInWorker(p, {
      sizeDecision: 'partial',
      maxTextChars: 100,
    });
    expect(parsed.chunks[0]?.text).toContain('truncated:');
    expect(parsed.contentLength).toBe(5000);
  });

  it('textAdapter 大段无空行不炸且可切', () => {
    const body = Array.from({ length: 20_000 }, (_, i) => `line-${i}-padding-padding`).join('\n');
    const chunks = textAdapter.chunk(body, 'a.txt');
    expect(chunks.length).toBeGreaterThan(10);
    expect(chunks.every((c) => c.text.length <= 2400)).toBe(true);
  });

  it('startKnowledgeServiceProcess 独立子进程监听并 /health 可达', async () => {
    const dbPath = join(dir, 'knowledge.db');
    const handle = await startKnowledgeServiceProcess({
      dbPath,
      port: 0,
      tokens: [{ token: 'test-token', tenantId: 'default', gatewayId: 'gw-test' }],
    });
    try {
      expect(handle.port).toBeGreaterThan(0);
      expect(handle.child.pid).toBeGreaterThan(0);
      expect(handle.child.pid).not.toBe(process.pid);
      const res = await fetch(`http://127.0.0.1:${handle.port}/health`);
      expect(res.ok).toBe(true);
    } finally {
      await handle.stop();
    }
  });

  it('父侧转发器收 warn 信封并拒坏形状（真实 IPC 传输由下方端到端用例覆盖）', async () => {
    const dbPath = join(dir, 'knowledge-warn.db');
    const received: Array<{ scope: string; message: string }> = [];
    const handle = await startKnowledgeServiceProcess({
      dbPath,
      port: 0,
      tokens: [{ token: 'test-token', tenantId: 'default', gatewayId: 'gw-test' }],
      onWarn: (w) => received.push(w),
    });
    try {
      // 直投 'message' 事件只锁「信封→转发器」语义；IPC 序列化/子进程侧见下方端到端用例
      handle.child.emit('message', {
        type: 'warn',
        warn: { scope: 'rerank', message: 'rerank degraded to fused order: boom' },
      });
      expect(received).toEqual([
        { scope: 'rerank', message: 'rerank degraded to fused order: boom' },
      ]);
      // 坏形状与非 warn 信封一律拒收（消息是数据，不得崩父进程）
      handle.child.emit('message', { type: 'warn', warn: 'garbage' });
      handle.child.emit('message', { type: 'warn', warn: { scope: 'x', message: 'y' } });
      handle.child.emit('message', { type: 'ready', port: 1 });
      handle.child.emit('message', null);
      expect(received).toHaveLength(1);
    } finally {
      await handle.stop();
    }
  });

  it('运行期降级 warn 端到端走真实 IPC 上送父侧（检索器→Worker→子进程→父转发器全链，评审 M3）', async () => {
    const dbPath = join(dir, 'knowledge-warn-e2e.db');
    const corpus = join(dir, 'corpus-warn-e2e');
    await mkdir(corpus, { recursive: true });

    // 预置库：Service 起来即可检索（≥2 候选才会走精排）
    const db = await KnowledgeDatabase.create({ dbPath });
    const sources = new KnowledgeSourceStore(db);
    const index = new KnowledgeIndexStore(db);
    // 归属真写（缺口 #20 修复锁定）：register 的 opts.registeredBy 落 source 行，
    // 请求 token 的 gatewayId 与之一致才过网关漏斗
    sources.register(
      {
        kind: 'directory',
        location: corpus,
        scopeRef: { level: 'global', key: 'global' },
        displayName: 'corpus-warn-e2e',
      },
      { registeredBy: 'gw-test' },
    );
    const src = sources.list()[0]!;
    // 种子必须与盘上事实一致（真实 hash/size/mtime）：否则 Service 启动自动 ingest
    // 会把文件判为 changed 重解析，旧 chunk 已删、新 chunk 未写时 stats 读到半成品
    const seedFile = async (name: string, text: string) => {
      const filePath = join(corpus, name);
      const body = `# ${name.replace(/\.md$/, '')}\n\n${text}\n`;
      await writeFile(filePath, body, 'utf8');
      const st = await stat(filePath);
      await index.upsertFile({
        sourceId: src.id,
        path: filePath,
        contentHash: createHash('sha256').update(body).digest('hex'),
        size: st.size,
        mtime: Math.floor(st.mtimeMs),
        adapterId: 'markdown',
        chunks: [{ ordinal: 0, text, startLine: 1, endLine: 1 }],
      });
    };
    await seedFile('a.md', 'alpha shared topic token');
    await seedFile('b.md', 'beta shared topic token');
    db.close();

    // 二分探针：close 后重开同一路径，数据是否落盘；并逐闸点名可见性判定
    const verify = await KnowledgeDatabase.create({ dbPath });
    const vStore = new KnowledgeSourceStore(verify);
    const vList = vStore.list();
    const gateIdentity = { tenantId: 'default', gatewayId: 'gw-test' };
    const vVisible = vStore.listVisible('agent-1', undefined, gateIdentity);
    const persisted = vList.length;
    const s = vList[0];
    const gates = s
      ? {
          tenant: vStore.isTenantVisible(s, gateIdentity),
          gateway: vStore.isGatewayVisible(s, gateIdentity),
          base: vStore.isBaseVisible(s, 'agent-1', undefined, gateIdentity),
        }
      : null;
    verify.close();
    if (persisted !== 1 || vVisible.length !== 1 || !gates?.tenant || !gates.gateway || !gates.base) {
      throw new Error(
        `fixture visibility broken: persisted=${persisted} visible=${vVisible.length} gates=${JSON.stringify(gates)}`,
      );
    }

    const received: Array<{ scope: string; message: string }> = [];
    const handle = await startKnowledgeServiceProcess({
      dbPath,
      port: 0,
      tokens: [{ token: 'test-token', tenantId: 'default', gatewayId: 'gw-test' }],
      models: {
        // 配置有效但端点必死：运行期精排调用失败 → 降级 warn（全链真实走 IPC）
        rerank: { baseUrl: await deadEndpointUrl(), model: 'stub-reranker' },
      },
      onWarn: (w) => received.push(w),
    });
    try {
      // 诊断探针：子进程读侧能看到预置数据（chunks=2）才谈得上检索命中
      const statsRes = await fetch(`http://127.0.0.1:${handle.port}/v1/principals/agent-1/stats`, {
        headers: { authorization: 'Bearer test-token' },
      });
      const stats = ((await statsRes.json()) as { data?: { chunks?: number } }).data ?? {};
      if (stats.chunks !== 2) {
        throw new Error(`child db view unexpected: ${JSON.stringify(stats).slice(0, 300)}`);
      }
      const res = await fetch(
        `http://127.0.0.1:${handle.port}/v1/principals/agent-1/ground?q=${encodeURIComponent('shared topic token')}&limit=5`,
        { headers: { authorization: 'Bearer test-token' } },
      );
      expect(res.ok).toBe(true);
      const body = (await res.json()) as {
        mode?: string;
        hits?: unknown[];
        data?: { mode?: string; hits?: unknown[] };
      };
      // 候选 ≥2 是精排触发前提；检索为空时 fail 出可见原因而不是闷等 warn（信封双形态兼容）
      const ground = body.data ?? body;
      if ((ground.hits?.length ?? 0) < 2) {
        throw new Error(`ground hits < 2, decision = ${JSON.stringify(ground).slice(0, 500)}`);
      }
      // 传输链：检索器降级 → Worker postMessage → 子进程 process.send → fork IPC → 父侧转发器
      await expect.poll(() => received.length, { timeout: 5_000 }).toBeGreaterThan(0);
      expect(received[0]!.scope).toBe('rerank');
      expect(received[0]!.message).toContain('rerank degraded to fused order:');
    } finally {
      await handle.stop();
    }
  }, 20_000);

  it('createWorkerDocumentPort 可抽纯文本', async () => {
    const p = join(dir, 'doc.txt');
    await writeFile(p, 'hello worker port', 'utf8');
    const port = createWorkerDocumentPort({ documentConfig: null });
    const result = await port.extract({ path: p, name: p });
    expect(result.markdown).toContain('hello worker port');
    expect(result.backend).toBeTruthy();
  });
});
