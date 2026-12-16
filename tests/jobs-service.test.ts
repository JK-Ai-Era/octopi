/**
 * jobs（配置驱动定时任务）行为测试（arch/jobs.md §8）
 *
 * 盖：声明校验（cron 最小间隔闸）/ registry hash 乐观锁 / 点火记账 /
 * 车 skip / 失败记账与连续失败自动暂停 / fixed 绑定回写 / catchUp / jobOrigin 投影。
 */

import { mkdtempSync, rmSync, writeFileSync, readFileSync, existsSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { JobService } from '@octopi-agent/engine/harness/activation/jobs/service.js';
import {
  JobRegistry,
} from '@octopi-agent/engine/harness/activation/jobs/registry.js';
import { JobStore } from '@octopi-agent/engine/harness/activation/jobs/store.js';
import {
  JobConflictError,
  JobValidationError,
  resolveJobSchedule,
  validateJobDefinition,
} from '@octopi-agent/engine/harness/activation/jobs/types.js';
import { InMemorySessionStore } from '@octopi-agent/engine/harness/session/in-memory-store.js';
import type { SessionData } from '@octopi-agent/engine/harness/session/types.js';

const BASE_JOB = {
  name: '晨报',
  agentId: 'assistant',
  schedule: { every: '5m' },
  session: { mode: 'ephemeral' },
  prompt: '生成晨报',
};

describe('jobs 明校验', () => {
  it('cron 最小间隔闸：* * * * * 绝', () => {
    expect(() => resolveJobSchedule({ cron: '* * * * *' }, Date.now())).toThrow(
      /minimum interval/,
    );
  });

  it('cron 合法（每天 9 点）；every 下限 5m', () => {
    const spec = resolveJobSchedule({ cron: '0 9 * * *' }, Date.now());
    expect(spec.kind).toBe('cron');
    expect(spec.nextFireAt).toBeGreaterThan(Date.now());
    expect(() => resolveJobSchedule({ every: '1m' }, Date.now())).toThrow(/interval/);
  });

  it('过渡形状 notify 显式拒（删净，历史任务迁移为 instances）；ephemeral 拒收 fixed 专属字段', () => {
    const now = Date.now();
    expect(() =>
      validateJobDefinition(
        { ...BASE_JOB, notify: { channel: 'feishu', template: 'brief' } },
        { id: 'job-a', now },
      ),
    ).toThrow(/notify\.channel is removed/);
    expect(() =>
      validateJobDefinition(
        { ...BASE_JOB, session: { mode: 'ephemeral', compactAfterSuccess: true } },
        { id: 'job-b', now },
      ),
    ).toThrow(/compactAfterSuccess/);
  });

  it('onOverlap 仅支持 skip（queue 未实现，fail-loud）', () => {
    expect(() =>
      validateJobDefinition({ ...BASE_JOB, onOverlap: 'queue' }, { id: 'job-c', now: Date.now() }),
    ).toThrow(/onOverlap/);
  });
});

describe('JobRegistry（jobs/ 文件面）', () => {
  let dir: string;
  beforeEach(() => {
    dir = mkdtempSync(join(tmpdir(), 'octopi-jobs-'));
  });
  afterEach(() => {
    rmSync(dir, { recursive: true, force: true });
  });

  it('create/update/delete + hash 乐观锁冲突显式报错', () => {
    const registry = new JobRegistry(dir);
    const created = registry.create({ id: 'job-x', ...BASE_JOB });
    expect(created.job.enabled).toBe(true);
    expect(existsSync(join(dir, 'job-x.json'))).toBe(true);

    // 乐观锁命中：更新成功
    const updated = registry.update(
      'job-x',
      (raw) => ({ ...raw, name: '晨报 v2' }),
      created.hash,
    );
    expect(updated.job.name).toBe('晨报 v2');

    // 用旧 hash 再写 → JobConflictError（并发手改不静默覆盖）
    expect(() =>
      registry.update('job-x', (raw) => ({ ...raw, name: 'x' }), created.hash),
    ).toThrow(JobConflictError);

    registry.delete('job-x', updated.hash);
    expect(existsSync(join(dir, 'job-x.json'))).toBe(false);
  });

  it('更新保留手写未知键；改坏的声明不落盘', () => {
    const registry = new JobRegistry(dir);
    registry.create({ id: 'job-y', ...BASE_JOB });
    // 手改加入未知键
    const path = join(dir, 'job-y.json');
    const raw = JSON.parse(readFileSync(path, 'utf8'));
    raw.myCustomKey = 42;
    writeFileSync(path, JSON.stringify(raw));
    const record = registry.read('job-y')!;
    const updated = registry.update('job-y', (r) => ({ ...r, name: 'N' }), record.hash);
    expect(updated.raw.myCustomKey).toBe(42);

    // 改坏（prompt 置空）→ 验失败且文件不变
    expect(() => registry.update('job-y', (r) => ({ ...r, prompt: '' }))).toThrow(
      JobValidationError,
    );
    expect(JSON.parse(readFileSync(path, 'utf8')).name).toBe('N');
  });

  it('非法文件跳过但进 errors（不静默）', () => {
    const registry = new JobRegistry(dir);
    registry.create({ id: 'job-ok', ...BASE_JOB });
    writeFileSync(join(dir, 'job-bad.json'), '{ not json');
    const { records, errors } = registry.load();
    expect(records).toHaveLength(1);
    expect(errors).toHaveLength(1);
    expect(errors[0]!.path).toContain('job-bad.json');
  });
});

describe('JobService 点火与记账', () => {
  let dir: string;
  let dbPath: string;

  beforeEach(() => {
    dir = mkdtempSync(join(tmpdir(), 'octopi-jobs-'));
    dbPath = join(dir, 'jobs.db');
  });
  afterEach(() => {
    rmSync(dir, { recursive: true, force: true });
  });

  function makeService(overrides?: Partial<ConstructorParameters<typeof JobService>[0]>) {
    return new JobService({
      jobsDir: join(dir, 'jobs'),
      dbPath,
      tickIntervalMs: 0,
      ...overrides,
    });
  }

  it('runNow：先记账再 wakeup，Run 成功记 ok + promptHash 溯源', async () => {
    const seen: Array<{ runId?: string; sessionId: string }> = [];
    const service = makeService({
      ensureSession: async () => ({ sessionId: 'sess-1', created: true }),
      wakeup: async (trigger) => {
        seen.push({ sessionId: trigger.sessionId ?? '' });
        return { status: 'ran' };
      },
    });
    await service.open();
    const { job } = service.create({ ...BASE_JOB });
    const run = await service.runNow(job.id).settled;
    expect(run.status).toBe('ok');
    expect(run.sessionId).toBe('sess-1');
    expect(run.trigger).toBe('manual');
    expect(run.promptHash).toHaveLength(16);
    expect(seen).toHaveLength(1);

    const rows = service.listRuns(job.id);
    expect(rows).toHaveLength(1);
    expect(rows[0]!.status).toBe('ok');
    service.dispose();
  });

  it('撞车 skip：上次未跑完又点火 → 记 skipped，不进 dispatch', async () => {
    let release!: () => void;
    const gate = new Promise<void>((resolve) => {
      release = resolve;
    });
    let wakeCount = 0;
    const service = makeService({
      ensureSession: async () => ({ sessionId: 's', created: true }),
      wakeup: async () => {
        wakeCount += 1;
        await gate;
        return { status: 'ran' as const };
      },
    });
    await service.open();
    const { job } = service.create({ ...BASE_JOB });

    const first = service.runNow(job.id).settled;
    await new Promise((r) => setTimeout(r, 10)); // 让第一次进入 inflight
    const second = service.runNow(job.id).run;
    expect(second.status).toBe('skipped');
    expect(second.error).toContain('overlap');
    expect(wakeCount).toBe(1);

    release();
    const firstRun = await first;
    expect(firstRun.status).toBe('ok');
    service.dispose();
  });

  it('失败记账 + 连续失败自动暂停（写回 enabled=false）', async () => {
    const service = makeService({
      maxConsecutiveFailures: 2,
      ensureSession: async () => ({ sessionId: 's', created: true }),
      wakeup: async () => ({ status: 'failed' as const, error: 'boom' }),
    });
    await service.open();
    const { job } = service.create({ ...BASE_JOB });

    const r1 = await service.runNow(job.id).settled;
    expect(r1.status).toBe('failed');
    expect(r1.error).toBe('boom');
    expect(service.list()[0]!.consecutiveFailures).toBe(1);
    expect(service.get(job.id)!.job.enabled).toBe(true);

    const r2 = await service.runNow(job.id).settled;
    expect(r2.status).toBe('failed');
    expect(service.get(job.id)!.job.enabled).toBe(false);
    const fileRaw = JSON.parse(
      readFileSync(join(dir, 'jobs', `${job.id}.json`), 'utf8'),
    );
    expect(fileRaw.autoPaused.reason).toContain('consecutive_failures');
    service.dispose();
  });

  it('fixed 会话：首次执行创建并回写绑定；后续复用', async () => {
    const service = makeService({
      ensureSession: async (input) => {
        if (input.job.session.fixedSessionId) {
          return { sessionId: input.job.session.fixedSessionId, created: false };
        }
        return { sessionId: 'fixed-sess', created: true };
      },
      wakeup: async () => ({ status: 'ran' as const }),
    });
    await service.open();
    const { job } = service.create({
      ...BASE_JOB,
      session: { mode: 'fixed', compactAfterSuccess: true },
    });
    expect(job.session.fixedSessionId).toBeUndefined();

    await service.runNow(job.id).settled;
    const after = service.get(job.id)!.job;
    expect(after.session.fixedSessionId).toBe('fixed-sess');

    const run2 = await service.runNow(job.id).settled;
    expect(run2.sessionId).toBe('fixed-sess');
    service.dispose();
  });

  it('热生效：update 改配置即重臂；hash 突 409 语义', async () => {
    const service = makeService({
      ensureSession: async () => ({ sessionId: 's', created: true }),
      wakeup: async () => ({ status: 'ran' as const }),
    });
    await service.open();
    const { job, hash } = service.create({ ...BASE_JOB });
    const before = service.list()[0]!.nextFireAt!;

    const updated = service.update(
      job.id,
      (raw) => ({ ...raw, schedule: { every: '30m' } }),
      hash,
    );
    const after = service.list()[0]!.nextFireAt!;
    expect(after).toBeGreaterThan(before);
    expect(() =>
      service.update(job.id, (raw) => ({ ...raw, name: 'x' }), hash),
    ).toThrow(JobConflictError);
    expect(updated.job.schedule.every).toBe('30m');
    service.dispose();
  });

  it('catchUp=fire_once：错过点火重启后补一枪', async () => {
    const service = makeService({
      ensureSession: async () => ({ sessionId: 's', created: true }),
      wakeup: async () => ({ status: 'ran' as const }),
    });
    await service.open();
    const { job } = service.create({ ...BASE_JOB, catchUp: 'fire_once' });
    // 模拟停机错过：state.nextFireAt 到过去
    const store = await JobStore.create({ dbPath });
    store.updateState(job.id, { nextFireAt: Date.now() - 60_000 });
    store.close();
    service.dispose();

    const service2 = makeService({
      ensureSession: async () => ({ sessionId: 's', created: true }),
      wakeup: async () => ({ status: 'ran' as const }),
    });
    await service2.open();
    await new Promise((r) => setTimeout(r, 50));
    const runs = service2.listRuns(job.id);
    expect(runs.some((r) => r.trigger === 'schedule')).toBe(true);
    service2.dispose();
  });
});

describe('jobOrigin 投影（工作台隐藏）', () => {
  it('InMemorySessionStore list 保留 jobOrigin', async () => {
    const store = new InMemorySessionStore();
    const session: SessionData = {
      id: 's1',
      agentId: 'assistant',
      meta: {
        id: 's1',
        agentId: 'assistant',
        channelId: 'web',
        peerId: 'web-ui',
        status: 'idle',
        createdAt: 1,
        sessionStartedAt: 1,
        lastInteractionAt: 1,
        updatedAt: 1,
      },
      messages: [],
      steps: [],
      metadata: {},
      tasks: [],
      jobOrigin: { jobId: 'job-1', runId: 'run_1' },
    };
    await store.save('s1', session);
    const list = await store.list();
    expect(list.find((s) => s.id === 's1')?.jobOrigin).toEqual({
      jobId: 'job-1',
      runId: 'run_1',
    });
  });

  it('陈旧整包 save 不得抹掉 jobOrigin（只增不清，同 spawnBy 口径）', async () => {
    const store = new InMemorySessionStore();
    const base: SessionData = {
      id: 's2',
      agentId: 'assistant',
      meta: {
        id: 's2',
        agentId: 'assistant',
        channelId: 'web',
        peerId: 'web-ui',
        status: 'idle',
        createdAt: 1,
        sessionStartedAt: 1,
        lastInteractionAt: 1,
        updatedAt: 1,
      },
      messages: [],
      steps: [],
      metadata: {},
      tasks: [],
      jobOrigin: { jobId: 'job-2' },
    };
    await store.save('s2', base);
    // 从零构造的陈旧对象（无 jobOrigin）整包 save
    const stale: SessionData = { ...base, jobOrigin: undefined };
    await store.save('s2', stale);
    const list = await store.list();
    expect(list.find((s) => s.id === 's2')?.jobOrigin).toEqual({ jobId: 'job-2' });
  });
});