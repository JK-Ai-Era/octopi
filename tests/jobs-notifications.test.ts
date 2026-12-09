/**
 * 通知中心派生视图测试（arch/jobs.md §4）：通知 = job_runs × notification_reads，
 * 无第二真相源；IM 失败只记 notifyError 不连坐 Run。
 */

import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  JobService,
  type JobWakeupResult,
} from '@octopi-agent/engine/harness/activation/jobs/service.js';
import { JobStore } from '@octopi-agent/engine/harness/activation/jobs/store.js';

const dirs: string[] = [];
const disposers: Array<() => void> = [];

async function makeService(
  wakeup?: () => Promise<JobWakeupResult>,
  opts?: { maxConsecutiveFailures?: number },
): Promise<{ service: JobService; dir: string }> {
  const dir = mkdtempSync(join(tmpdir(), 'octopi-jobs-notify-'));
  dirs.push(dir);
  const service = new JobService({
    jobsDir: join(dir, 'jobs'),
    dbPath: join(dir, 'jobs.db'),
    wakeup: wakeup ?? (async () => ({ status: 'ran' as const })),
    ensureSession: async () => ({ sessionId: `sess-${Math.random().toString(36).slice(2, 8)}`, created: true }),
    ...opts,
  });
  await service.open();
  disposers.push(() => service.dispose());
  return { service, dir };
}

function newJob(service: JobService): string {
  const { job } = service.create({
    name: 'n',
    agentId: 'a',
    schedule: { every: '30m' },
    prompt: 'p',
  });
  return job.id;
}

afterEach(() => {
  while (disposers.length > 0) {
    disposers.pop()?.();
  }
});

describe('通知中心派生视图', () => {
  it('执行后产生通知；标记已读后 unread 消失；全部已读可用', async () => {
    const { service } = await makeService();
    const id1 = newJob(service);
    const id2 = newJob(service);
    await service.runNow(id1).settled;
    await service.runNow(id2).settled;

    const all = service.listNotifications();
    expect(all).toHaveLength(2);
    expect(all.every((n) => !n.read)).toBe(true);

    service.markNotificationRead(all[0]!.id);
    const afterOne = service.listNotifications({ unreadOnly: true });
    expect(afterOne).toHaveLength(1);

    service.markAllNotificationsRead();
    expect(service.listNotifications({ unreadOnly: true })).toHaveLength(0);
    expect(service.listNotifications()).toHaveLength(2); // 已读不删除，只是已读
  });

  it('recordRunResult 填摘要与 notifyError（不改状态机）', async () => {
    const { service } = await makeService();
    const id = newJob(service);
    const { run, settled } = service.runNow(id);
    const done = await settled;
    service.recordRunResult(run.id, {
      resultSummary: '昨日概览：……',
      notifyError: 'channel_not_found: feishu (retry: channel_not_found: feishu)',
    });

    const rows = service.listRuns(id);
    const row = rows.find((r) => r.id === done.id)!;
    expect(row.status).toBe('ok'); // 状态未被结果管道改动
    expect(row.resultSummary).toBe('昨日概览：……');
    expect(row.notifyError).toContain('channel_not_found');

    const [n] = service.listNotifications();
    expect(n?.resultSummary).toBe('昨日概览：……');
  });

  it('跳过执行也产生通知（失败可见性）', async () => {
    const { service } = await makeService();
    const id = newJob(service);
    // 人为置 inflight：连跑两次，第二次撞车 skip
    const first = service.runNow(id);
    const second = service.runNow(id).run;
    expect(second.status).toBe('skipped');
    await first.settled;

    const notices = service.listNotifications();
    expect(notices.some((n) => n.status === 'skipped')).toBe(true);
    expect(notices.some((n) => n.status === 'ok')).toBe(true);
  });

  it('fire 永不 reject：wakeup 返回畸形结果也合成 failed 记录（快速 ack 丢弃 settled 不炸进程）', async () => {
    const { service } = await makeService(async () => undefined as never);
    const id = newJob(service);
    // 结算尾部会因畸形结果抛 TypeError（外层 try 无 catch）——必须被 fire 包装层吃掉
    const settled = await service.runNow(id).settled;
    expect(settled.status).toBe('failed');
    expect(settled.error).toContain('internal:');
  });

  it('JobStore 已读表可重建（delete 不动 runs）', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'octopi-jobs-store-'));
    const store = await JobStore.create({ dbPath: join(dir, 'jobs.db') });
    store.insertRun({
      id: 'run-1',
      jobId: 'job-1',
      trigger: 'schedule',
      status: 'ok',
      promptHash: 'h',
      createdAt: Date.now(),
    });
    store.markNotificationRead('run-1', Date.now());
    expect(store.notificationReads().get('run-1')).toBeGreaterThan(0);
    store.markAllNotificationsRead(Date.now());
    store.close();
  });
});describe('评审修复回归（P0-1 / P1-1 / P2-4 / P2-8）', () => {
  it('P0-1：>2^31-1 ms 的 delay 不被钳成 1ms 刻点火（分段臂）', async () => {
    const { service } = await makeService();
    // 25d > 24.85d（2^31-1 ms）——修复前 Node  1ms → 立刻真跑一次
    const { job } = service.create({
      name: 'monthly',
      agentId: 'a',
      schedule: { every: '25d' },
      prompt: 'p',
    });
    await new Promise((r) => setTimeout(r, 60));
    expect(service.listRuns(job.id)).toHaveLength(0); // 60ms 绝不点火
    expect(service.list()[0]?.nextFireAt).toBeGreaterThan(Date.now() + 24 * 3_600_000);
  });

  it('P1-1：长 run 跨槽 → 记聚合 skip 续未来槽，不无限补跑', async () => {
    vi.useFakeTimers();
    try {
      let release!: () => void;
      const gate = new Promise<void>((resolve) => {
        release = resolve;
      });
      const dir = mkdtempSync(join(tmpdir(), 'octopi-jobs-overrun-'));
      const service = new JobService({
        jobsDir: join(dir, 'jobs'),
        dbPath: join(dir, 'jobs.db'),
        wakeup: async () => {
          await gate;
          return { status: 'ran' as const };
        },
        ensureSession: async () => ({ sessionId: 's', created: true }),
      });
      await service.open();
      const { job } = service.create({
        name: 'overrun',
        agentId: 'a',
        schedule: { every: '5m' },
        prompt: 'p',
      });

      // 10:00 到点开跑（run 挂起），随后时间再前进 30 分钟（跨过 5 个槽）后放行
      await vi.advanceTimersByTimeAsync(5 * 60_000 + 50);
      await vi.advanceTimersByTimeAsync(30 * 60_000);
      release();
      await vi.advanceTimersByTimeAsync(0);

      const runs = service.listRuns(job.id);
      const okCount = runs.filter((r) => r.status === 'ok').length;
      const skipped = runs.filter((r) => r.status === 'skipped');
      expect(okCount).toBe(1); // 跑一次，绝不 back-to-back
      expect(skipped.some((r) => (r.error ?? '').startsWith('overlap:'))).toBe(true);
      // 臂在未来槽：不再立刻点火
      await vi.advanceTimersByTimeAsync(60_000);
      expect(service.listRuns(job.id)).toHaveLength(runs.length);
      service.dispose();
    } finally {
      vi.useRealTimers();
    }
  });

  it('P2-4：停用任务清空 nextFireAt（不再显示"下次点火"）', async () => {
    const { service } = await makeService();
    const { job } = service.create({
      name: 'pause-me',
      agentId: 'a',
      schedule: { every: '30m' },
      prompt: 'p',
    });
    expect(service.list()[0]?.nextFireAt).toBeGreaterThan(0);
    service.update(job.id, (raw) => ({ ...raw, enabled: false }));
    expect(service.list()[0]?.nextFireAt).toBeUndefined();
  });

  it('P2-8：autoPaused 穿 validate 投影到 list()（徽标不再死代码）', async () => {
    const { service } = await makeService(
      async () => ({ status: 'failed', error: 'boom' }),
      { maxConsecutiveFailures: 2 },
    );
    const { job } = service.create({
      name: 'flaky',
      agentId: 'a',
      schedule: { every: '30m' },
      prompt: 'p',
    });
    await service.runNow(job.id).settled;
    await service.runNow(job.id).settled;
    const item = service.list().find((i) => i.job.id === job.id);
    expect(item?.job.enabled).toBe(false);
    expect(item?.job.autoPaused?.reason).toContain('consecutive_failures');
    // 重启读回同样可见（声明面透传，非内存态）
    const reread = service.get(job.id)?.job;
    expect(reread?.autoPaused?.at).toBeGreaterThan(0);
  });
});