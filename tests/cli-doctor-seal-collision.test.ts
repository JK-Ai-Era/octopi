/**
 * doctor ARC008：撞 id 封存冲突（活会话 × 封存行）检测与 --fix 解卡
 *
 * 事故形态（2026-12-17）：历史版本「对话键当实例 id + 删除后同键复活」留下
 * 热库活会话与回收站封存行共用同一 id —— 删除/归档/恢复三向死锁。
 * --fix = 备份封存包 → purge 封存行（撞 id 防御保证活会话热数据不损分毫）。
 */
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { existsSync, mkdirSync, mkdtempSync, readdirSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { JsonlSessionStore } from '@octopi-agent/engine/integration/storage/jsonl.js';
import {
  SessionArchiveService,
  type SessionArchiveStorePort,
} from '@octopi-agent/engine/integration/storage/archives/service.js';
import type { SessionData } from '@octopi-agent/engine/harness/session/types.js';

let home: string;
let prevHome: string | undefined;

beforeEach(() => {
  home = mkdtempSync(join(tmpdir(), 'octopi-doctor-collision-'));
  prevHome = process.env.OCTOPI_HOME;
  process.env.OCTOPI_HOME = home;
});

afterEach(() => {
  if (prevHome === undefined) delete process.env.OCTOPI_HOME;
  else process.env.OCTOPI_HOME = prevHome;
  rmSync(home, { recursive: true, force: true });
});

function minimalSession(id: string): SessionData {
  return {
    id,
    agentId: 'a1',
    messages: [{ role: 'user', content: 'hi' }],
    meta: {
      id,
      agentId: 'a1',
      tenantId: 'default',
      status: 'idle',
      createdAt: 1,
      lastInteractionAt: 1,
      updatedAt: 1,
    },
    metadata: {},
    tasks: [],
  } as unknown as SessionData;
}

/** 造一对撞 id：seal(k) 后同 id 活会话复活落盘（事故形态） */
async function makeCollision(): Promise<{
  store: JsonlSessionStore;
  service: SessionArchiveService;
}> {
  const sessionsDir = join(home, 'sessions');
  const archivesDir = join(home, 'archives');
  const store = new JsonlSessionStore({ sessionsDir });
  const service = new SessionArchiveService({
    sessionsDir,
    archivesDir,
    store: store as unknown as SessionArchiveStorePort,
    trashRetentionDays: 30,
    autoArchive: { enabled: false, recentRetentionDays: 30, forceDays: 90, retentionDays: 180 },
  });
  await store.save('k', minimalSession('k'));
  await service.seal({ sessionId: 'k', state: 'trashed', sealedBy: 'trash' });
  // 活会话复活 + 热库旁路数据（事故形态）
  await store.save('k', minimalSession('k'));
  mkdirSync(join(sessionsDir, 'k', 'attachments'), { recursive: true });
  writeFileSync(join(sessionsDir, 'k', 'attachments', 'a.bin'), 'live-data');
  writeFileSync(join(sessionsDir, 'k.events.jsonl'), '{"e":1}');
  return { store, service };
}

describe('doctor ARC008 撞 id 解卡', () => {
  it('detect 报撞 id；--fix 备份包 + purge 封存行，活会话数据不损分毫', async () => {
    const { store, service } = await makeCollision();
    const { collectSealCollisions, detectArchiveResidue, applyArchiveResidueFixes } = await import(
      '../src/cli/doctor/archive-residue.js'
    );

    const collisions = collectSealCollisions(home);
    expect(collisions.map((c) => c.sessionId)).toEqual(['k']);

    const findings = await detectArchiveResidue();
    const arc008 = findings.find((f) => f.id === 'ARC008');
    expect(arc008).toBeDefined();
    expect(arc008!.message).toContain('k');
    expect(arc008!.fixable).toBe(true);

    const { notes } = await applyArchiveResidueFixes();
    expect(notes.some((n) => n.includes('backed up'))).toBe(true);
    expect(notes.some((n) => n.includes('collision resolved'))).toBe(true);

    // 封存行与包已清；备份包在
    expect(collectSealCollisions(home)).toHaveLength(0);
    expect(existsSync(join(home, 'archives', 'sessions', 'k.tar.gz'))).toBe(false);
    const backupRoot = join(home, 'archives', 'backup');
    const backupDirs = readdirSync(backupRoot);
    expect(backupDirs.length).toBe(1);
    expect(readdirSync(join(backupRoot, backupDirs[0]!))).toContain('k.tar.gz');

    // 活会话热库数据分毫不动（撞 id 防御）
    expect(await store.load('k')).not.toBeNull();
    expect(existsSync(join(home, 'sessions', 'k', 'attachments', 'a.bin'))).toBe(true);
    expect(existsSync(join(home, 'sessions', 'k.events.jsonl'))).toBe(true);
    service.close();
  });

  it('无撞 id 时不动 archives（不误报不误删）', async () => {
    const { collectSealCollisions } = await import('../src/cli/doctor/archive-residue.js');
    expect(collectSealCollisions(home)).toHaveLength(0);
  });

  it('组级撞 id：整组备份后 purge（未撞 id 兄弟不裸删）；同组多撞去重不崩', async () => {
    const sessionsDir = join(home, 'sessions');
    const archivesDir = join(home, 'archives');
    const store = new JsonlSessionStore({ sessionsDir });
    const service = new SessionArchiveService({
      sessionsDir,
      archivesDir,
      store: store as unknown as SessionArchiveStorePort,
      trashRetentionDays: 30,
      autoArchive: { enabled: false, recentRetentionDays: 30, forceDays: 90, retentionDays: 180 },
    });
    await store.save('p', minimalSession('p'));
    await store.save('c1', minimalSession('c1'));
    await store.save('c2', minimalSession('c2'));
    await service.seal({
      sessionId: 'p',
      state: 'trashed',
      sealedBy: 'trash',
      groupSessionIds: ['c1', 'c2'],
    });
    // 事故形态：组内 p、c1 复活落盘（同组多撞 id）；c2 未复活（合法封存兄弟）
    await store.save('p', minimalSession('p'));
    await store.save('c1', minimalSession('c1'));
    service.close();

    const { collectSealCollisions, applyArchiveResidueFixes } = await import(
      '../src/cli/doctor/archive-residue.js'
    );
    const collisions = collectSealCollisions(home);
    expect(collisions.map((c) => c.sessionId).sort()).toEqual(['c1', 'p']);

    const { notes } = await applyArchiveResidueFixes();
    // 同组去重：只解一次，不出现第二条 purge 报 not found 打断 --fix
    expect(notes.filter((n) => n.includes('collision resolved'))).toHaveLength(1);
    expect(notes.some((n) => n.includes('failed'))).toBe(false);

    // 组内全部成员的包都已备份——未撞 id 的兄弟 c2 也不能裸删（purge 是组级销毁）
    const backupRoot = join(home, 'archives', 'backup');
    const backupDirs = readdirSync(backupRoot);
    const backed = readdirSync(join(backupRoot, backupDirs[0]!));
    expect(backed).toContain('p.tar.gz');
    expect(backed).toContain('c1.tar.gz');
    expect(backed).toContain('c2.tar.gz');

    // 整组清空，活会话数据不损
    expect(collectSealCollisions(home)).toHaveLength(0);
    expect(await store.load('p')).not.toBeNull();
    expect(await store.load('c1')).not.toBeNull();
    expect(existsSync(join(archivesDir, 'sessions', 'p.tar.gz'))).toBe(false);
    expect(existsSync(join(archivesDir, 'sessions', 'c1.tar.gz'))).toBe(false);
    expect(existsSync(join(archivesDir, 'sessions', 'c2.tar.gz'))).toBe(false);
  });
});
