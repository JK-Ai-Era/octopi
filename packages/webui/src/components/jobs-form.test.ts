/**
 * 定时任务表单纯函数测试：声明↔表单转换 + 排程预览（core cron 单源）。
 */

import { describe, expect, it } from 'vitest';
import {
  defaultJobForm,
  everyToParts,
  jobFormFromDef,
  jobFormToInput,
  scriptInputOf,
  type JobFormState,
} from './JobsJobForm';
import { transcriptAvailable, workspaceOpenable } from './JobsWorkspace';
import { parseCron, nextFireTime } from '@octopi-agent/core/primitives/cron.js';

// 与组件内 computePreview 同语义的最小镜像：这里锁的是 core 原语行为（单源不复制实现，
// 组件侧预览直接调用 parseCron/nextFireTime）。
function nextFires(expr: string, count = 3): number[] {
  const parsed = parseCron(expr);
  if (!parsed.ok) throw new Error(parsed.error);
  const times: number[] = [];
  let from = Date.now();
  for (let i = 0; i < count; i += 1) {
    const next = nextFireTime(parsed.spec, from);
    times.push(next);
    from = next;
  }
  return times;
}

describe('定时任务表单转换与预览', () => {
  it('默认表单提交为 every 30m + ephemeral', () => {
    const f = defaultJobForm([{ id: 'a', model: { provider: 'p', model: 'm' } }]);
    const input = jobFormToInput(f);
    expect(input.schedule).toEqual({ every: '30m' });
    expect(input.session?.mode).toBe('ephemeral');
    expect((input.notify as { channel?: string } | undefined)?.channel).toBeUndefined(); // 'none' 魔法值已删净：不通知 = 无 instances
  });

  it('round-trip：声明 → 表单 → 声明保真', () => {
    const f: JobFormState = {
      name: '晨报',
      agentId: 'a',
      model: 'inherit',
      scheduleMode: 'cron',
      cron: '0 9 * * *',
      intervalValue: 30,
      intervalUnit: 'm',
      sessionMode: 'fixed',
      fixedSessionId: 'fixed-sess-1',
      autoArchive: true,
      compactAfterSuccess: true,
      prompt: 'p',
      notifyInstances: [],
      notifyTemplate: 'full',
      catchUp: 'fire_once',
      scriptEnabled: false,
      scriptCommand: '',
      scriptArgsText: '',
      scriptCwd: '',
      scriptTimeoutMs: 0,
      scriptWakeWhen: 'always',
      scriptPromptOutputBytes: 0,
      scriptMaxOutputBytes: 0,
    };
    const input = jobFormToInput(f);
    const back = jobFormFromDef({
      ...input,
      id: 'job-x',
      enabled: true,
      createdAt: 1,
      updatedAt: 1,
    } as never);
    expect(back.scheduleMode).toBe('cron');
    expect(back.cron).toBe('0 9 * * *');
    expect(back.sessionMode).toBe('fixed');
    expect(back.fixedSessionId).toBe('fixed-sess-1'); // 编辑不静默解绑（P2-6）
    expect(back.compactAfterSuccess).toBe(true);
    expect(back.notifyTemplate).toBe('full');
    expect(back.catchUp).toBe('fire_once');
  });

  it('every 归一化分解保真（number/秒/分钟形态不改节奏，P2-7）', () => {
    expect(everyToParts('30m')).toEqual({ value: 30, unit: 'm' });
    expect(everyToParts('90m')).toEqual({ value: 90, unit: 'm' }); // 不回退 30m
    expect(everyToParts('5s')).toEqual({ value: 5, unit: 's' });
    expect(everyToParts(3_600_000)).toEqual({ value: 1, unit: 'h' }); // number=ms
    expect(everyToParts('2d')).toEqual({ value: 2, unit: 'd' });
    expect(everyToParts('2h30m')).toBeNull(); // 解析不了如实 null，不猜
    expect(everyToParts(1500)).toBeNull(); // 亚秒不可表示
  });

  it('core cron 预览：每天 9 点连续三次相隔 24h', () => {
    const times = nextFires('0 9 * * *');
    expect(times).toHaveLength(3);
    expect(times[1]! - times[0]!).toBe(24 * 3_600_000);
    expect(times[2]! - times[1]!).toBe(24 * 3_600_000);
    expect(new Date(times[0]!).getHours()).toBe(9);
  });

  it('非法 cron 与高频 cron 都会被 core 拒绝/暴露', () => {
    expect(parseCron('* * * *').ok).toBe(false);
    const fast = nextFires('* * * * *');
    // * * * * * 间隔 1 分钟 < 最小间隔闸（表单层据此报错，服务端同校验）
    expect(fast[1]! - fast[0]!).toBe(60_000);
  });
});
describe('执行历史回放可见性判据（归档语义，2026-12-10 馈）', () => {
  it('ephemeral + autoArchive（含缺省默认）不提供查看会话，只留结果', () => {
    expect(transcriptAvailable({ session: { mode: 'ephemeral', autoArchive: true } } as never)).toBe(false);
    expect(transcriptAvailable({ session: { mode: 'ephemeral' } } as never)).toBe(false); // 缺省即归档
  });

  it('固定会话 / 式关自动归档的 ephemeral 可只读回放', () => {
    expect(transcriptAvailable({ session: { mode: 'fixed' } } as never)).toBe(true);
    expect(transcriptAvailable({ session: { mode: 'ephemeral', autoArchive: false } } as never)).toBe(true);
  });

  it('「在工作台打开」只对固定会话开放（ephemeral 不给交互入口）', () => {
    expect(workspaceOpenable({ session: { mode: 'fixed' } } as never)).toBe(true);
    expect(workspaceOpenable({ session: { mode: 'ephemeral', autoArchive: false } } as never)).toBe(false);
    expect(workspaceOpenable({ session: { mode: 'ephemeral' } } as never)).toBe(false);
  });
});

describe('前置脚本门表单映射（arch/jobs.md 附录 A）', () => {
  it('未启用不声明 script；启用后按字段输出，0 值省略，空命令视为未启用', () => {
    const f = defaultJobForm([]);
    expect(jobFormToInput(f).script).toBeUndefined();
    const g: JobFormState = {
      ...f,
      scriptEnabled: true,
      scriptCommand: 'node',
      scriptArgsText: ' scripts/check.mjs \n\n--flag',
      scriptCwd: 'scripts',
      scriptTimeoutMs: 5000,
      scriptWakeWhen: 'exitNonZero',
      scriptPromptOutputBytes: 0,
      scriptMaxOutputBytes: 2048,
    };
    expect(jobFormToInput(g).script).toEqual({
      command: 'node',
      args: ['scripts/check.mjs', '--flag'],
      cwd: 'scripts',
      timeoutMs: 5000,
      wakeWhen: 'exitNonZero',
      maxOutputBytes: 2048,
    });
    expect(scriptInputOf({ ...g, scriptCommand: '   ' })).toBeUndefined();
  });

  it('声明 → 表单 → 声明 round-trip 保真（纯脚本无 prompt）', () => {
    const input = jobFormToInput({
      ...defaultJobForm([]),
      name: 'x',
      prompt: '',
      scriptEnabled: true,
      scriptCommand: 'node',
      scriptArgsText: 'a.js',
      scriptWakeWhen: 'never',
      scriptPromptOutputBytes: 4096,
    });
    const back = jobFormFromDef({
      ...input,
      id: 'job-1',
      enabled: true,
      createdAt: 1,
      updatedAt: 1,
    } as never);
    expect(back.scriptEnabled).toBe(true);
    expect(back.scriptCommand).toBe('node');
    expect(back.scriptArgsText).toBe('a.js');
    expect(back.scriptWakeWhen).toBe('never');
    expect(back.scriptPromptOutputBytes).toBe(4096);
    expect(jobFormToInput(back).script).toEqual(input.script);
  });
});
