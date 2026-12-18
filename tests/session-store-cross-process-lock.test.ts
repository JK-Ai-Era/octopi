/**
 * sessions.json 元索引跨进程 RMW 回归锚（arch/multi-tenancy.md §9.1-14）：
 *
 * withMetaLock 的进程内队列挡不住 gateway 与 run-serve 子进程同写一份
 * sessions.json——read-modify-write 读旧写旧丢条目。file-lock.ts 的 O_EXCL 锁
 * 在 RMW 整段上加跨进程互斥。本锚用**真子进程**对撞验证（emit 模拟 ≠ 真 IPC，
 * 同理进程内并发 ≠ 跨进程并发）。
 */

import { describe, it, expect } from 'vitest';
import { execFile, spawnSync } from 'node:child_process';
import {
  mkdtempSync,
  readFileSync,
  rmSync,
  utimesSync,
  writeFileSync,
  accessSync,
  statSync,
} from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { promisify } from 'node:util';
import { JsonlSessionStore } from '@octopi-agent/engine/integration/storage/jsonl.js';
import { withFileLock } from '@octopi-agent/engine/integration/storage/file-lock.js';

const execFileAsync = promisify(execFile);

/**
 * 子进程经 package exports 加载 dist（本进程 vitest 走 src alias）：
 * dist 落后源码 = 子进程测的是旧代码（评审 A-6）。本锚前置 build。
 */
function assertChildTargetFresh(): void {
  const src = join(process.cwd(), 'packages/engine/src/integration/storage/jsonl.ts');
  const dist = join(process.cwd(), 'packages/engine/dist/integration/storage/jsonl.js');
  let distMtime: number;
  try {
    distMtime = statSync(dist).mtimeMs;
  } catch {
    throw new Error('dist missing: run `npm run build` before this cross-process anchor');
  }
  if (distMtime < statSync(src).mtimeMs) {
    throw new Error('dist is older than src: run `npm run build` before this cross-process anchor');
  }
}

/** 子进程写入器：同目录并发 save（RMW 对撞），起跑前齐射屏障 300ms */
const CHILD_SCRIPT = `
import { JsonlSessionStore } from '@octopi-agent/engine/integration/storage/jsonl.js';
const dir = process.env.RACE_DIR;
const prefix = process.env.RACE_PREFIX;
const count = Number(process.env.RACE_COUNT);
const mk = (id) => ({
  id,
  agentId: 'a',
  meta: { id, agentId: 'a', channelId: 'c', peerId: 'p', status: 'idle',
    createdAt: 1, sessionStartedAt: 1, lastInteractionAt: 1, updatedAt: 1 },
  messages: [],
  steps: [],
  metadata: {},
});
const store = new JsonlSessionStore({ sessionsDir: dir });
await new Promise((r) => setTimeout(r, 300));
for (let i = 0; i < count; i++) await store.save(prefix + '-' + i, mk(prefix + '-' + i));
`;

function deadPid(): number {
  // 已退出子进程的 pid：在测试窗口内被复用的概率可忽略
  return spawnSync(process.execPath, ['-e', '']).pid ?? 999999;
}

/** 双回收者对撞：同一把陈旧死锁前齐射，临界区进出记共享日志（评审 A-1 回归锚） */
const RECLAIM_CHILD = `
import { withFileLock } from '@octopi-agent/engine/integration/storage/file-lock.js';
import { appendFileSync } from 'node:fs';
const lock = process.env.RACE_LOCK;
const log = process.env.RACE_LOG;
await new Promise((r) => setTimeout(r, 250));
await withFileLock(
  lock,
  async () => {
    appendFileSync(log, 'enter ' + process.pid + ' ' + Date.now() + '\\n');
    await new Promise((r) => setTimeout(r, 60));
    appendFileSync(log, 'exit ' + process.pid + ' ' + Date.now() + '\\n');
  },
  { staleMs: 1000, timeoutMs: 8000, retryIntervalMs: 5 },
);
`;

describe('file-lock 原语（O_EXCL 占有 + 陈旧回收 + fail-loud 超时）', () => {
  it('并发临界区互斥：不重叠', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'file-lock-'));
    const lockPath = join(dir, 'x.lock');
    try {
      let inCritical = false;
      let overlaps = 0;
      const enter = async (): Promise<void> => {
        if (inCritical) overlaps += 1;
        inCritical = true;
        await new Promise((r) => setTimeout(r, 30));
        inCritical = false;
      };
      await Promise.all([
        withFileLock(lockPath, enter),
        withFileLock(lockPath, enter),
        withFileLock(lockPath, enter),
      ]);
      expect(overlaps).toBe(0);
      // 释放后不留锁文件
      expect(() => accessSync(lockPath)).toThrow();
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it('陈旧锁（死 pid + mtime 超龄）被回收，不阻塞', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'file-lock-'));
    const lockPath = join(dir, 'x.lock');
    try {
      writeFileSync(lockPath, JSON.stringify({ pid: deadPid(), at: Date.now() - 60_000 }));
      const past = new Date(Date.now() - 60_000);
      utimesSync(lockPath, past, past);
      // 占有成功即证明回收发生（否则 1s 超时抛错）
      await withFileLock(lockPath, async () => undefined, { staleMs: 5_000, timeoutMs: 1_000 });
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it('存活持有方不被窃取：占有等待超时 fail-loud', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'file-lock-'));
    const lockPath = join(dir, 'x.lock');
    try {
      // 自身 pid = 存活；mtime 也不陈旧
      writeFileSync(lockPath, JSON.stringify({ pid: process.pid, at: Date.now() }));
      await expect(
        withFileLock(lockPath, async () => undefined, { staleMs: 5_000, timeoutMs: 150, retryIntervalMs: 20 }),
      ).rejects.toThrow(/timed out/);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it('fn 抛错仍释放锁（下个持有方立即可得）', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'file-lock-'));
    const lockPath = join(dir, 'x.lock');
    try {
      await expect(
        withFileLock(lockPath, async () => {
          throw new Error('boom');
        }),
      ).rejects.toThrow('boom');
      expect(() => accessSync(lockPath)).toThrow();
      let ran = false;
      await withFileLock(lockPath, async () => {
        ran = true;
      }, { timeoutMs: 500 });
      expect(ran).toBe(true);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it('存活持有方即使 mtime 超龄也不被窃取（陈旧判定含 pid 存活，评审 A-7-2）', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'file-lock-'));
    const lockPath = join(dir, 'x.lock');
    try {
      writeFileSync(lockPath, JSON.stringify({ pid: process.pid, at: Date.now() - 60_000 }));
      const past = new Date(Date.now() - 60_000);
      utimesSync(lockPath, past, past);
      await expect(
        withFileLock(lockPath, async () => undefined, { staleMs: 5_000, timeoutMs: 200, retryIntervalMs: 20 }),
      ).rejects.toThrow(/timed out/);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it('锁被换手后旧持有者释放不误删新锁（归属校验，评审 A-7-3）', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'file-lock-'));
    const lockPath = join(dir, 'x.lock');
    try {
      await withFileLock(lockPath, async () => {
        // 模拟换手：持有期间锁被换成「他人」的锁
        writeFileSync(lockPath, JSON.stringify({ pid: deadPid(), at: Date.now() }));
      });
      const content = JSON.parse(readFileSync(lockPath, 'utf-8')) as { pid: number };
      expect(content.pid).not.toBe(process.pid);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it('双回收者同时回收同一陈旧死锁：临界区不重叠（unlink ABA 回归锚，评审 A-1）', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'file-lock-reclaim-'));
    try {
      const lockPath = join(dir, 'x.lock');
      const logPath = join(dir, 'log.txt');
      writeFileSync(lockPath, JSON.stringify({ pid: deadPid(), at: Date.now() - 60_000 }));
      const past = new Date(Date.now() - 60_000);
      utimesSync(lockPath, past, past);
      writeFileSync(logPath, '');
      await Promise.all(
        [1, 2].map(() =>
          execFileAsync(process.execPath, ['--input-type=module', '-e', RECLAIM_CHILD], {
            cwd: process.cwd(),
            env: { ...process.env, RACE_LOCK: lockPath, RACE_LOG: logPath },
          }),
        ),
      );
      const rows = readFileSync(logPath, 'utf-8')
        .trim()
        .split('\n')
        .map((l) => l.split(' ') as [string, string, string]);
      expect(rows).toHaveLength(4); // 两个回收者都进过临界区
      const spans = new Map<string, { enter: number; exit: number }>();
      for (const [kind, pid, ts] of rows) {
        const span = spans.get(pid) ?? { enter: 0, exit: 0 };
        if (kind === 'enter') span.enter = Number(ts);
        else span.exit = Number(ts);
        spans.set(pid, span);
      }
      const [s1, s2] = [...spans.values()];
      const overlap = s1.enter < s2.exit && s2.enter < s1.exit;
      expect(overlap).toBe(false);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  }, 30_000);
});

describe('JsonlSessionStore 元索引跨进程 RMW（§9.1-14 回归锚）', () => {
  it('3 子进程 × 8 save 对撞：元索引条目一条不丢、锁文件无残留', async () => {
    assertChildTargetFresh();
    const dir = mkdtempSync(join(tmpdir(), 'session-cross-proc-'));
    try {
      const children = ['gw', 'run-a', 'run-b'].map((prefix) =>
        execFileAsync(process.execPath, ['--input-type=module', '-e', CHILD_SCRIPT], {
          cwd: process.cwd(),
          env: { ...process.env, RACE_DIR: dir, RACE_PREFIX: prefix, RACE_COUNT: '8' },
        }),
      );
      await Promise.all(children);

      const index = JSON.parse(
        readFileSync(join(dir, 'sessions.json'), 'utf-8'),
      ) as Record<string, unknown>;
      const expected = ['gw', 'run-a', 'run-b'].flatMap((p) =>
        Array.from({ length: 8 }, (_, i) => `${p}-${i}`),
      );
      expect(Object.keys(index).sort()).toEqual(expected.sort());
      // 无锁文件残留（归属校验释放）
      expect(() => accessSync(join(dir, 'sessions.json.lock'))).toThrow();
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  }, 30_000);

  it('同进程双实例（模块级队列仍在）：并发 save 不丢条目', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'session-same-proc-'));
    try {
      const storeA = new JsonlSessionStore({ sessionsDir: dir });
      const storeB = new JsonlSessionStore({ sessionsDir: dir });
      const mk = (id: string) => ({
        id,
        agentId: 'a',
        meta: {
          id,
          agentId: 'a',
          channelId: 'c',
          peerId: 'p',
          status: 'idle' as const,
          createdAt: 1,
          sessionStartedAt: 1,
          lastInteractionAt: 1,
          updatedAt: 1,
        },
        messages: [],
        steps: [],
        metadata: {},
      }) as never;
      await Promise.all([
        storeA.save('a-1', mk('a-1')),
        storeB.save('b-1', mk('b-1')),
        storeA.save('a-2', mk('a-2')),
        storeB.save('b-2', mk('b-2')),
      ]);
      const listed = await storeA.list();
      expect(listed.map((m) => m.id).sort()).toEqual(['a-1', 'a-2', 'b-1', 'b-2']);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});
