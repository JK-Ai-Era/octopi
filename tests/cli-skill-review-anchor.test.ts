import { mkdtempSync, mkdirSync, writeFileSync, rmSync, readFileSync } from 'fs';
import { join } from 'path';
import { tmpdir } from 'os';
import { afterEach, beforeEach, describe, expect, test, vi } from 'vitest';
import { skillCommand } from '../src/cli/skill.js';
import type { CliArgs } from '../src/cli/args.js';
import { SkillStateDatabase } from '@octopi-agent/engine/harness/extension/plugin-ecosystem/skills/registry.js';
import { SkillLifecycle } from '@octopi-agent/engine/harness/extension/plugin-ecosystem/skills/lifecycle.js';

// ─────────────────────────────────────────────
// CLI 裁决面锚审查单（2026-12-10 拍板甲）：
// approve|reject <agentId> <submissionId> —— 裁决绑定「skill show 看过的那一代」，
// 同名换代后拿旧单裁决只 conflict 拒收，绝不放行没见过的新包（防审 A 批 B）
// ─────────────────────────────────────────────

describe('CLI skill approve/reject 锚审查单裁决', () => {
  let home: string;
  let workspace: string;
  let savedHome: string | undefined;
  let db: SkillStateDatabase;
  let lifecycle: SkillLifecycle;

  beforeEach(async () => {
    home = mkdtempSync(join(tmpdir(), 'cli-skill-home-'));
    workspace = mkdtempSync(join(tmpdir(), 'cli-skill-ws-'));
    savedHome = process.env.OCTOPI_HOME;
    process.env.OCTOPI_HOME = home;
    db = await SkillStateDatabase.create({ dbPath: SkillStateDatabase.resolveDbPath(home) });
    lifecycle = new SkillLifecycle({ db, octopiHome: home, agentId: 'agent-1' });
    vi.spyOn(console, 'log').mockImplementation(() => {});
    vi.spyOn(console, 'error').mockImplementation(() => {});
  });

  afterEach(() => {
    vi.restoreAllMocks();
    db.close();
    process.exitCode = undefined;
    if (savedHome === undefined) delete process.env.OCTOPI_HOME;
    else process.env.OCTOPI_HOME = savedHome;
    rmSync(home, { recursive: true, force: true });
    rmSync(workspace, { recursive: true, force: true });
  });

  function draft(id: string, body = '# how'): string {
    const dir = join(workspace, id);
    mkdirSync(dir, { recursive: true });
    writeFileSync(
      join(dir, 'SKILL.md'),
      `---\nname: ${id}\ndescription: Does the thing. Use when thing needed.\n---\n${body}\n`,
    );
    return dir;
  }

  function cli(subcommand: string, agentId: string, submissionId: string): CliArgs {
    return { subcommand, positional: ['skill', subcommand, agentId, submissionId] };
  }

  test('换代后裁决旧单只 conflict 拒收；锚定新一代批准生效并物化', async () => {
    const a = await lifecycle.submit({ sourceDir: draft('anchored', '# v1') });
    const b = await lifecycle.submit({ sourceDir: draft('anchored', '# v2') });
    if (!a.ok || !b.ok) throw new Error('submit failed');

    // 拿「show 看过的 A 代」去裁决，但锚点已换代 → conflict，不得放行 B 的内容
    await skillCommand(cli('approve', 'agent-1', a.submission.submissionId));
    expect(process.exitCode).toBe(1);
    expect(lifecycle.list()[0].reviewStatus).toBe('pending');

    // 锚定新一代 → 批准生效、物化 v2、启用
    //（exitCode 是进程级粘滞态：成功路径不重置，连跑多命令前手动清）
    process.exitCode = undefined;
    await skillCommand(cli('approve', 'agent-1', b.submission.submissionId));
    expect(process.exitCode ?? 0).toBe(0);
    const record = lifecycle.list()[0];
    expect(record.reviewStatus).toBe('approved');
    expect(record.enabled).toBe(true);
    expect(readFileSync(join(home, 'agents', 'agent-1', 'skills', 'anchored', 'SKILL.md'), 'utf-8')).toContain('# v2');
  });

  test('未知 submissionId → 报错退出，不落任何裁决', async () => {
    const r = await lifecycle.submit({ sourceDir: draft('ghost', '# x') });
    if (!r.ok) throw new Error('submit failed');

    await skillCommand(cli('approve', 'agent-1', 'nosuch-submission'));
    expect(process.exitCode).toBe(1);
    const record = lifecycle.list()[0];
    expect(record.reviewStatus).toBe('pending');
    expect(record.review).toBeUndefined();
  });

  test('reject 同锚：换代后 reject 旧单同样 conflict（不误伤新一代）', async () => {
    const a = await lifecycle.submit({ sourceDir: draft('veto', '# v1') });
    const b = await lifecycle.submit({ sourceDir: draft('veto', '# v2') });
    if (!a.ok || !b.ok) throw new Error('submit failed');

    await skillCommand(cli('reject', 'agent-1', a.submission.submissionId));
    expect(process.exitCode).toBe(1);
    expect(lifecycle.list()[0].reviewStatus).toBe('pending');
  });
});
