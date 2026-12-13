/**
 * 文件注册表权限（拍板 2026-12-14 权限同化）：jobs/ 与 notifications/ 均须「仅本人可访问」。
 * 断言走 tests/helpers/file-mode.ts 单源出口（POSIX 权限位 / Windows icacls 两平台真断），
 * 并覆盖「旧版本留下的宽松目录/文件」升级场景（mkdir mode 对存量不生效的坑）。
 */

import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { JobRegistry } from '@octopi-agent/engine/harness/activation/jobs/registry.js';
import { EndpointRegistry } from '@octopi-agent/engine/harness/activation/notifications/registry.js';
import { expectRestrictedToOwner, loosenForTest } from './helpers/file-mode.js';

let dir: string;

beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), 'octopi-registry-mode-'));
});

afterEach(() => {
  rmSync(dir, { recursive: true, force: true });
});

describe('JobRegistry — 文件权限（拍板 2026-12-14）', () => {
  it('新建：jobs/ 与任务文件仅本人可访问（跨平台真断）', () => {
    const registry = new JobRegistry(join(dir, 'jobs'));
    registry.create({
      id: 'job-a',
      name: 'A',
      agentId: 'default',
      schedule: { cron: '0 9 * * *' },
      prompt: 'x',
    });
    expectRestrictedToOwner(join(dir, 'jobs'), 'dir');
    expectRestrictedToOwner(join(dir, 'jobs', 'job-a.json'), 'file');
  });

  it('升级：旧版本留下的宽松目录/文件在构造时被收紧（review #4）', () => {
    const jobs = join(dir, 'jobs');
    mkdirSync(jobs, { recursive: true });
    writeFileSync(
      join(jobs, 'job-old.json'),
      JSON.stringify({
        name: '旧任务',
        enabled: true,
        agentId: 'default',
        model: 'inherit',
        schedule: { cron: '0 9 * * *' },
        session: { mode: 'ephemeral' },
        prompt: 'x',
      }),
      'utf8',
    );
    loosenForTest(jobs, 'dir');
    loosenForTest(join(jobs, 'job-old.json'), 'file');
    new JobRegistry(jobs); // 构造即收紧
    expectRestrictedToOwner(jobs, 'dir');
    expectRestrictedToOwner(join(jobs, 'job-old.json'), 'file');
  });
});

describe('EndpointRegistry — 文件权限（同 jobs 口径）', () => {
  it('新建：notifications/ 与端点文件仅本人可访问', () => {
    const registry = new EndpointRegistry(join(dir, 'notifications'));
    registry.create({ id: 'endpoint-a', name: 'A', channel: 'feishu', target: 'oc_1' });
    expectRestrictedToOwner(join(dir, 'notifications'), 'dir');
    expectRestrictedToOwner(join(dir, 'notifications', 'endpoint-a.json'), 'file');
  });

  it('升级：宽松存量被构造时收紧', () => {
    const notifications = join(dir, 'notifications');
    mkdirSync(notifications, { recursive: true });
    writeFileSync(
      join(notifications, 'endpoint-old.json'),
      JSON.stringify({ id: 'endpoint-old', name: '旧', channel: 'feishu', target: 'oc_1' }),
      'utf8',
    );
    loosenForTest(notifications, 'dir');
    loosenForTest(join(notifications, 'endpoint-old.json'), 'file');
    new EndpointRegistry(notifications);
    expectRestrictedToOwner(notifications, 'dir');
    expectRestrictedToOwner(join(notifications, 'endpoint-old.json'), 'file');
  });
});
