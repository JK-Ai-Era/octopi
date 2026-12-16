/**
 * job_* 工具执行器闸门测试（arch/jobs.md §3.6）
 *
 * 三道闸：① agentId 自限（跨 agent 不可见不可控）② createdBy 溯源
 * ③ run_now 快速 ack（不在 run 内等结算——防 E1 会话队列互锁）。
 */

import { describe, expect, it } from 'vitest';
import {
  executeJobToolAction,
  type JobToolDeps,
} from '@octopi-agent/engine/harness/activation/jobs/tools.js';
import type { JobDefinition, JobRun } from '@octopi-agent/engine/harness/activation/jobs/types.js';

function fakeJob(overrides: Partial<JobDefinition> = {}): JobDefinition {
  return {
    id: 'job-a1',
    name: 'job',
    enabled: true,
    agentId: 'agent-a',
    tenantId: 'default',
    ownerUserId: 'default',
    model: 'inherit',
    schedule: { every: '10m' },
    session: { mode: 'ephemeral', autoArchive: true, compactAfterSuccess: true },
    prompt: 'p',
    notify: { template: 'brief' },
    catchUp: 'skip',
    onOverlap: 'skip',
    createdAt: 1,
    updatedAt: 1,
    ...overrides,
  };
}

function fakeRun(overrides: Partial<JobRun> = {}): JobRun {
  return {
    id: 'run-1',
    jobId: 'job-a1',
    trigger: 'manual',
    status: 'queued',
    promptHash: 'h',
    createdAt: 2,
    ...overrides,
  };
}

function fakeDeps(overrides: Partial<JobToolDeps> = {}): JobToolDeps {
  const jobs = new Map<string, JobDefinition>([
    ['job-a1', fakeJob()],
    ['job-b1', fakeJob({ id: 'job-b1', agentId: 'agent-b' })],
  ]);
  return {
    list: () => [...jobs.values()].map((job) => ({ job, hash: `h-${job.id}` })),
    get: (id) => {
      const job = jobs.get(id);
      return job ? { job, hash: `h-${id}` } : null;
    },
    create: (input) => {
      const job = fakeJob({ ...input, id: 'job-new' } as Partial<JobDefinition>);
      jobs.set(job.id, job);
      return { job, hash: 'h-new' };
    },
    update: (id, mutate) => {
      const job = jobs.get(id)!;
      const next = mutate({ ...job }) as unknown as JobDefinition;
      jobs.set(id, next);
      return { job: next, hash: `h-${id}-2` };
    },
    runNow: () => ({ run: fakeRun(), settled: Promise.resolve(fakeRun({ status: 'ok' })) }),
    listRuns: () => [fakeRun()],
    ...overrides,
  };
}

describe('job_* 执行器三道闸（§3.6）', () => {
  it('list 只见自己的任务（跨 agent 隔离）', async () => {
    const deps = fakeDeps();
    const mine = (await executeJobToolAction('list', {}, { agentId: 'agent-a' }, deps)) as Array<{
      job: { id: string };
    }>;
    expect(mine.map((x) => x.job.id)).toEqual(['job-a1']);
  });

  it('get/update/run_now 跨 agent 一律 job_forbidden', async () => {
    const deps = fakeDeps();
    for (const action of ['get', 'run_now'] as const) {
      await expect(
        executeJobToolAction(action, { jobId: 'job-b1' }, { agentId: 'agent-a' }, deps),
      ).rejects.toThrow('job_forbidden');
    }
    await expect(
      executeJobToolAction('update', { jobId: 'job-b1', name: 'x' }, { agentId: 'agent-a' }, deps),
    ).rejects.toThrow('job_forbidden');
  });

  it('get 不存在的任务 → job_not_found', async () => {
    await expect(
      executeJobToolAction('get', { jobId: 'nope' }, { agentId: 'agent-a' }, fakeDeps()),
    ).rejects.toThrow('job_not_found');
  });

  it('create 强制 agentId 自限 + createdBy 溯源 agent:<id>', async () => {
    const deps = fakeDeps();
    // 显式指向别的 agent → 拒
    await expect(
      executeJobToolAction(
        'create',
        { name: 'n', agentId: 'agent-b', schedule: { every: '10m' }, prompt: 'p' },
        { agentId: 'agent-a' },
        deps,
      ),
    ).rejects.toThrow('job_forbidden');
    // 正常创建：agentId 固定为调用者，createdBy 记 agent 来源
    const created = (await executeJobToolAction(
      'create',
      { name: 'n', schedule: { every: '10m' }, prompt: 'p' },
      { agentId: 'agent-a' },
      deps,
    )) as { job: JobDefinition };
    expect(created.job.agentId).toBe('agent-a');
    expect(created.job.createdBy).toBe('agent:agent-a');
  });

  it('update 不允许把任务迁给别的 agent', async () => {
    await expect(
      executeJobToolAction(
        'update',
        { jobId: 'job-a1', agentId: 'agent-b' },
        { agentId: 'agent-a' },
        fakeDeps(),
      ),
    ).rejects.toThrow('job_forbidden');
  });

  it('run_now 快速 ack：只回启动记录，不等结算', async () => {
    let settledCalled = false;
    const deps = fakeDeps({
      runNow: () => ({
        run: fakeRun({ status: 'queued' }),
        settled: new Promise<JobRun>((resolve) => {
          settledCalled = true;
          setImmediate(() => resolve(fakeRun({ status: 'ok' })));
        }),
      }),
    });
    const result = (await executeJobToolAction(
      'run_now',
      { jobId: 'job-a1' },
      { agentId: 'agent-a' },
      deps,
    )) as JobRun;
    expect(result.status).toBe('queued');
    // settled promise 被构造（结算在后台继续），但调用方拿到的是启动记录
    expect(settledCalled).toBe(true);
  });
});describe('job_* 具通知面人类绑定闸（评审 P2-13）', () => {
  it('create 指定 notify.instances → job_forbidden（出站通道不由 agent 代选）', async () => {
    const deps = fakeDeps();
    await expect(
      executeJobToolAction(
        'create',
        {
          name: 'n',
          schedule: { every: '30m' },
          prompt: 'p',
          notify: { instances: ['endpoint-x'], template: 'brief' },
        },
        { agentId: 'agent-a' },
        deps,
      ),
    ).rejects.toThrow('job_forbidden');
  });

  it('create 不带 notify 或 notify 无 instances 放行（不通知语义）', async () => {
    const deps = fakeDeps();
    await expect(
      executeJobToolAction(
        'create',
        { name: 'n', schedule: { every: '30m' }, prompt: 'p' },
        { agentId: 'agent-a' },
        deps,
      ),
    ).resolves.toBeDefined();
    await expect(
      executeJobToolAction(
        'create',
        { name: 'n2', schedule: { every: '30m' }, prompt: 'p', notify: { template: 'brief' } },
        { agentId: 'agent-a' },
        deps,
      ),
    ).resolves.toBeDefined();
  });

  it('update 中 notify 键显式拒绝（不静默剥离）', async () => {
    const deps = fakeDeps();
    await expect(
      executeJobToolAction(
        'update',
        { jobId: 'job-a1', notify: { instances: ['endpoint-x'] } },
        { agentId: 'agent-a' },
        deps,
      ),
    ).rejects.toThrow('job_forbidden');
  });
});