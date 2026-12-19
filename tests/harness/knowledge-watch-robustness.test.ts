/**
 * watch 健壮性 — 漏事件/在途去重丢更新/仅 touch 不循环
 */
import { describe, expect, it, afterEach } from 'vitest';
import { mkdtemp, mkdir, writeFile, rm, utimes, stat } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { resolveCanonicalLocation } from '@octopi-agent/engine/harness/knowledge/location.js';
import { KnowledgeSourceStore } from '@octopi-agent/engine/harness/knowledge/source-store.js';
import { KnowledgeIngest } from '@octopi-agent/engine/harness/knowledge/ingest.js';
import { LocalKnowledgeWriteService } from '@octopi-agent/engine/harness/knowledge/writer-service.js';

describe('knowledge watch robustness', () => {
  let cleanup: (() => Promise<void>) | null = null;

  afterEach(async () => {
    if (cleanup) {
      await cleanup();
      cleanup = null;
    }
  });

  async function makeIngest(opts?: { debounceMs?: number }): Promise<{
    root: string;
    store: KnowledgeSourceStore;
    ingest: KnowledgeIngest;
  }> {
    const root = resolveCanonicalLocation(await mkdtemp(join(tmpdir(), 'octopi-kn-watch-')));
    const store = await KnowledgeSourceStore.open({ dbPath: ':memory:' });
    const ingest = new KnowledgeIngest({
      sourceStore: store,
      parseConcurrency: 2,
      ...(opts?.debounceMs != null ? { debounceMs: opts.debounceMs } : {}),
    });
    cleanup = async () => {
      ingest.dispose();
      store.database.close();
      await rm(root, { recursive: true, force: true });
    };
    return { root, store, ingest };
  }

  type IngestInternals = {
    ensureParseCoverage(sourceId: string): Promise<number>;
    pendingReparse: Set<string>;
    parseOne(sourceId: string, filePath: string, signal?: AbortSignal): Promise<boolean>;
    runningParse: number;
    runningEmbed: number;
  };

  async function settle(store: KnowledgeSourceStore, ingest: KnowledgeIngest, timeoutMs = 10_000): Promise<void> {
    const internals = ingest as unknown as IngestInternals;
    const deadline = Date.now() + timeoutMs;
    let quiet = 0;
    while (Date.now() < deadline) {
      const row = store.database.raw
        .prepare(`SELECT COUNT(*) AS n FROM knowledge_jobs WHERE status IN ('queued','running')`)
        .get() as { n: number };
      if (row.n === 0 && internals.runningParse === 0 && internals.runningEmbed === 0) {
        quiet += 1;
        if (quiet >= 3) return;
      } else {
        quiet = 0;
      }
      await new Promise((r) => setTimeout(r, 15));
    }
    throw new Error('knowledge ingest did not settle');
  }

  it('watch 漏事件：缺口补扫按 size/mtime 识别已索引文件变更并重新解析', async () => {
    const { root, store, ingest } = await makeIngest();
    const dir = join(root, 'docs');
    await mkdir(dir, { recursive: true });
    const file = join(dir, 'a.md');
    await writeFile(file, '# A\n\nqqqoldtoken content\n', 'utf8');

    const src = store.register({
      kind: 'directory',
      location: dir,
      scopeRef: { level: 'global', key: 'global' },
      displayName: 'watch-miss',
      sync: { strategy: 'watch', enabled: true, debounceMs: 10 },
    });
    await ingest.ingestSource(src.id);
    await settle(store, ingest);
    expect(ingest.indexStore.search('qqqoldtoken', { sourceIds: [src.id] }).length).toBeGreaterThan(0);

    // 模拟 watch 漏掉事件：只改盘，不调用 handleFsChange
    await writeFile(file, '# A\n\nqqqnewtoken content\n', 'utf8');
    const now = new Date(Date.now() + 2000);
    await utimes(file, now, now);

    const internals = ingest as unknown as IngestInternals;
    const added = await internals.ensureParseCoverage(src.id);
    expect(added).toBeGreaterThanOrEqual(1);
    await settle(store, ingest);

    expect(ingest.indexStore.search('qqqnewtoken', { sourceIds: [src.id] }).length).toBeGreaterThan(0);
    expect(ingest.indexStore.search('qqqoldtoken', { sourceIds: [src.id] })).toHaveLength(0);

    // 已对齐后再次补扫不得重复入队
    expect(await internals.ensureParseCoverage(src.id)).toBe(0);
  });

  it('仅 touch（内容 hash 未变）补扫一次后刷新 stat，不反复入队', async () => {
    const { root, store, ingest } = await makeIngest();
    const dir = join(root, 'docs');
    await mkdir(dir, { recursive: true });
    const file = join(dir, 'touch.md');
    await writeFile(file, '# Touch\n\nqqqsamesame content\n', 'utf8');

    const src = store.register({
      kind: 'directory',
      location: dir,
      scopeRef: { level: 'global', key: 'global' },
      displayName: 'touch',
      sync: { strategy: 'watch', enabled: true, debounceMs: 10 },
    });
    await ingest.ingestSource(src.id);
    await settle(store, ingest);
    expect(ingest.indexStore.getFile(src.id, file)?.status).toBe('indexed');

    const later = new Date(Date.now() + 3000);
    await utimes(file, later, later);

    const internals = ingest as unknown as IngestInternals;
    expect(await internals.ensureParseCoverage(src.id)).toBeGreaterThanOrEqual(1);
    await settle(store, ingest);

    const st = await stat(file);
    const rec = ingest.indexStore.getFile(src.id, file)!;
    expect(rec.status).toBe('indexed');
    expect(rec.mtime).toBe(Math.floor(st.mtimeMs));
    expect(rec.size).toBe(st.size);

    // stat 已刷新：不得把同一处 touch 当成持续变更
    expect(await internals.ensureParseCoverage(src.id)).toBe(0);
    expect(ingest.indexStore.search('qqqsamesame', { sourceIds: [src.id] }).length).toBeGreaterThan(0);
  });

  it('解析在途时到达的 watch 变更不丢：当前任务终态后补跑', async () => {
    const { root, store, ingest } = await makeIngest();
    const dir = join(root, 'docs');
    await mkdir(dir, { recursive: true });
    const file = join(dir, 'live.md');
    await writeFile(file, '# Live\n\nqqqv0 content\n', 'utf8');

    const src = store.register({
      kind: 'directory',
      location: dir,
      scopeRef: { level: 'global', key: 'global' },
      displayName: 'in-flight',
      sync: { strategy: 'watch', enabled: true, debounceMs: 10 },
    });
    await ingest.ingestSource(src.id);
    await settle(store, ingest);

    const internals = ingest as unknown as IngestInternals;
    const origParseOne = internals.parseOne.bind(ingest);
    let calls = 0;
    let release!: () => void;
    const gate = new Promise<void>((resolve) => {
      release = resolve;
    });
    let markStarted!: () => void;
    const started = new Promise<void>((resolve) => {
      markStarted = resolve;
    });
    internals.parseOne = async (sid, p, signal) => {
      calls += 1;
      if (calls === 1) {
        markStarted();
        await gate;
      }
      return origParseOne(sid, p, signal);
    };

    // 第一次变更启动 parse，并被 gate 挡住（处于 running）
    await writeFile(file, '# Live\n\nqqqv1 content\n', 'utf8');
    ingest.handleFsChange(src.id, file, 'change');
    await started;

    // 第二次变更到达：同文件 parse 已在途，入队会被去重丢弃 → 必须记待补跑
    await writeFile(file, '# Live\n\nqqqv2 content\n', 'utf8');
    ingest.handleFsChange(src.id, file, 'change');
    const key = `${src.id}:${file}`;
    const deadline = Date.now() + 2000;
    while (!internals.pendingReparse.has(key) && Date.now() < deadline) {
      await new Promise((r) => setTimeout(r, 10));
    }
    expect(internals.pendingReparse.has(key)).toBe(true);

    release();
    const settleDeadline = Date.now() + 3000;
    while (calls < 2 && Date.now() < settleDeadline) {
      await new Promise((r) => setTimeout(r, 10));
    }
    await settle(store, ingest);

    expect(calls).toBeGreaterThanOrEqual(2);
    expect(internals.pendingReparse.has(key)).toBe(false);
    expect(ingest.indexStore.search('qqqv2', { sourceIds: [src.id] }).length).toBeGreaterThan(0);
    expect(ingest.indexStore.search('qqqv1', { sourceIds: [src.id] })).toHaveLength(0);
  });

  it('writer-service：sync 更新启停 watcher，删源停止 watcher', async () => {
    const root = resolveCanonicalLocation(await mkdtemp(join(tmpdir(), 'octopi-kn-watch-ws-')));
    const dir = join(root, 'docs');
    await mkdir(dir, { recursive: true });
    await writeFile(join(dir, 'a.md'), '# A\n\nbody\n', 'utf8');

    const store = await KnowledgeSourceStore.open({ dbPath: ':memory:' });
    const write = new LocalKnowledgeWriteService({ db: store.database, allowPublic: true });
    const watchers = (write.ingest as unknown as { watchers: Map<string, unknown> }).watchers;
    cleanup = async () => {
      await write.dispose();
      store.database.close();
      await rm(root, { recursive: true, force: true });
    };

    const identity = { tenantId: 'default', gatewayId: 'gw-local' };
    const created = await write.registerSource(identity, {
      kind: 'directory',
      location: dir,
      scopeRef: { level: 'global', key: 'global' },
      displayName: 'ws-watch',
      sync: { strategy: 'watch', enabled: true },
    });
    const waitHas = async (want: boolean): Promise<void> => {
      const deadline = Date.now() + 3000;
      while (watchers.has(created.id) !== want && Date.now() < deadline) {
        await new Promise((r) => setTimeout(r, 10));
      }
      expect(watchers.has(created.id)).toBe(want);
    };

    await waitHas(true);

    await write.updateSource(identity, created.id, { sync: { enabled: false } });
    await waitHas(false);

    await write.updateSource(identity, created.id, {
      sync: { enabled: true, strategy: 'watch' },
    });
    await waitHas(true);

    await write.removeSource(identity, created.id);
    await waitHas(false);
  });
});
