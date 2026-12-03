/**
 * serve start 失败路径：日志尾读取 + 人话诊断映射
 *
 * 契约：任何启动失败都必须给出
 *   原因（从子进程日志翻译） + 出路（下一步命令） + 证据位置（日志/前台调试）
 */

import { describe, test, expect, beforeEach, afterEach, vi } from 'vitest';
import { mkdirSync, writeFileSync, rmSync, existsSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { tmpdir } from 'node:os';
import {
  diagnoseStartupFailure,
  readLogTail,
  getGatewayLogPath,
  readKnowledgeLinesSince,
  waitForKnowledgeLines,
  detectPrivilegedDeclarationFailure,
  renderPrivilegedDeclarationNotice,
  renderPrivilegedDeclarationPrompt,
  renderPrivilegedDeclarationAccepted,
  renderPrivilegedDeclarationDeclined,
  renderPrivilegedDeclarationRetryExhausted,
  resolvePrivilegedDeclarationRefusal,
  handlePrivilegedStartupRefusal,
  resolveElevatedDeclarationScope,
} from '../src/cli/daemon.js';
import { assertPrivilegedDeclaration } from '@octopi-agent/engine/harness/extension/execution-environment/privileged-exec.js';
import { readTopLevelPrivilegedAck } from '../src/cli/privileged-ack.js';

let tempDir: string;
let logPath: string;
let prevHome: string | undefined;

beforeEach(() => {
  tempDir = join(tmpdir(), `octopi-diagnose-${Date.now()}-${Math.random().toString(36).slice(2)}`);
  mkdirSync(tempDir, { recursive: true });
  logPath = join(tempDir, 'gateway.log');
  prevHome = process.env.OCTOPI_HOME;
  process.env.OCTOPI_HOME = tempDir;
});

afterEach(() => {
  if (prevHome === undefined) delete process.env.OCTOPI_HOME;
  else process.env.OCTOPI_HOME = prevHome;
  if (existsSync(tempDir)) rmSync(tempDir, { recursive: true, force: true });
});

describe('getGatewayLogPath', () => {
  test('lives under OCTOPI_HOME/logs/gateway.log', () => {
    expect(getGatewayLogPath()).toBe(join(tempDir, 'logs', 'gateway.log'));
  });
});

describe('readLogTail', () => {
  test('missing file returns empty array', () => {
    expect(readLogTail(join(tempDir, 'nope.log'))).toEqual([]);
  });

  test('returns last non-empty lines up to maxLines', () => {
    mkdirSync(dirname(logPath), { recursive: true });
    writeFileSync(logPath, 'line1\n\nline2\nline3\nline4\n', 'utf-8');
    expect(readLogTail(logPath, 2)).toEqual(['line3', 'line4']);
    expect(readLogTail(logPath)).toHaveLength(4);
  });
});

describe('readKnowledgeLinesSince', () => {
  const marker = '--- octopi serve start 2026-10-08T18:07:31.397Z port=18180 ---';

  test('excludes [Knowledge] lines from previous runs (appended log)', () => {
    mkdirSync(dirname(logPath), { recursive: true });
    writeFileSync(
      logPath,
      [
        '[Knowledge] manageLocal child started (port=18280, pid=1)',
        '[Knowledge] state=ready',
        '',
        marker,
        '[config] Loading config',
        '[HTTP Adapter] Listening on 127.0.0.1:18180',
      ].join('\n'),
      'utf-8',
    );
    expect(readKnowledgeLinesSince(logPath, marker)).toEqual([]);
  });

  test('returns only [Knowledge] lines after the current start marker', () => {
    mkdirSync(dirname(logPath), { recursive: true });
    writeFileSync(
      logPath,
      [
        '[Knowledge] stale from previous run',
        marker,
        '[HTTP Adapter] Listening on 127.0.0.1:18180',
        '[Knowledge] manageLocal child started (port=18280, pid=2)',
        '[Knowledge] state=ready',
      ].join('\n'),
      'utf-8',
    );
    expect(readKnowledgeLinesSince(logPath, marker)).toEqual([
      '[Knowledge] manageLocal child started (port=18280, pid=2)',
      '[Knowledge] state=ready',
    ]);
  });

  test('missing file returns empty array', () => {
    expect(readKnowledgeLinesSince(join(tempDir, 'nope.log'), marker)).toEqual([]);
  });
});

describe('waitForKnowledgeLines', () => {
  const marker = '--- octopi serve start 2026-10-08T18:07:31.397Z port=18180 ---';

  test('returns once a terminal [Knowledge] line appears (startup race)', async () => {
    mkdirSync(dirname(logPath), { recursive: true });
    writeFileSync(logPath, `${marker}\n[HTTP Adapter] Listening\n`, 'utf-8');

    // 模拟 Knowledge 在端口就绪后才写日志
    setTimeout(() => {
      writeFileSync(
        logPath,
        `${marker}\n[HTTP Adapter] Listening\n[Knowledge] state=ready\n`,
        'utf-8',
      );
    }, 150);

    const lines = await waitForKnowledgeLines(logPath, marker, 2_000);
    expect(lines.some((l) => l.includes('state=ready'))).toBe(true);
  });

  test('times out with partial/empty lines when Knowledge never logs', async () => {
    mkdirSync(dirname(logPath), { recursive: true });
    writeFileSync(logPath, `${marker}\n[HTTP Adapter] Listening\n`, 'utf-8');

    const lines = await waitForKnowledgeLines(logPath, marker, 250);
    expect(lines).toEqual([]);
  });
});

describe('diagnoseStartupFailure', () => {
  const base = { port: 18180, configPath: undefined, logPath: '/home/u/.octopi/logs/gateway.log' };

  test('EADDRINUSE → 端口被抢 + 重试/换端口出路', () => {
    const lines = diagnoseStartupFailure({
      ...base,
      logTail: ['Error: listen EADDRINUSE: address already in use 127.0.0.1:18180'],
    }).join('\n');
    expect(lines).toContain('EADDRINUSE');
    expect(lines).toContain('18180');
    expect(lines).toContain('octopi serve start');
    expect(lines).toContain('--port');
    expect(lines).toContain('Full log:');
    expect(lines).toContain('Foreground debug:');
  });

  test('module not found → 重装出路', () => {
    const lines = diagnoseStartupFailure({
      ...base,
      logTail: ["Error: Cannot find module '@octopi-agent/engine/xxx.js'"],
    }).join('\n');
    expect(lines).toContain('installation may be incomplete');
    expect(lines).toContain('npm install');
  });

  test('config not found → init 出路', () => {
    const lines = diagnoseStartupFailure({
      ...base,
      logPath: '/x/gateway.log',
      logTail: ['Error: Config file not found. Searched:', '  1. ./octopi.json'],
    }).join('\n');
    expect(lines).toContain('Config file not found');
    expect(lines).toContain('octopi init');
  });

  test('config invalid → 指出配置文件', () => {
    const lines = diagnoseStartupFailure({
      ...base,
      configPath: '/etc/octopi/octopi.json',
      logTail: ['Error: Config validation failed:', '  agents.0.model: required'],
    }).join('\n');
    expect(lines).toContain('Configuration is invalid: /etc/octopi/octopi.json');
    expect(lines).toContain('Fix the field');
  });

  test('unknown error → 原样展示日志尾部', () => {
    const lines = diagnoseStartupFailure({
      ...base,
      logTail: ['weird stack line A', 'weird stack line B'],
    });
    expect(lines.join('\n')).toContain('weird stack line A');
    expect(lines.join('\n')).toContain('weird stack line B');
  });

  test('empty log → 明说没有输出，仍给出证据位置', () => {
    const lines = diagnoseStartupFailure({ ...base, logTail: [] }).join('\n');
    expect(lines).toContain('log is empty');
    expect(lines).toContain('Full log:');
    expect(lines).toContain('octopi serve fg');
  });

  test('every branch ends with log path and foreground debug hint', () => {
    const cases = [
      { logTail: ['EADDRINUSE'] },
      { logTail: ['Cannot find module x'] },
      { logTail: ['Config file not found'] },
      { logTail: ['Config validation failed'] },
      { logTail: ['random'] },
      { logTail: [] as string[] },
    ];
    for (const c of cases) {
      const out = diagnoseStartupFailure({ ...base, ...c });
      expect(out.join('\n')).toContain(`Full log: ${base.logPath}`);
      expect(out.join('\n')).toContain('octopi serve fg');
    }
  });
});

describe('detectPrivilegedDeclarationFailure', () => {
  const marker = '--- octopi serve start 2026-10-31T16:23:15.219Z port=18180 ---';
  const refusalLine =
    '⛔ privileged_declaration_required (<top>) — 高权限启动已被拒绝 / elevated startup refused';

  test('returns scope for a refusal after the current start marker', () => {
    mkdirSync(dirname(logPath), { recursive: true });
    writeFileSync(
      logPath,
      [marker, '[config] Loading config from /home/u/.octopi/octopi.json', refusalLine].join('\n'),
      'utf-8',
    );
    expect(detectPrivilegedDeclarationFailure(logPath, marker)).toBe('<top>');
  });

  test('scope is parsed verbatim (parser stays scope-agnostic)', () => {
    mkdirSync(dirname(logPath), { recursive: true });
    writeFileSync(logPath, [marker, 'privileged_declaration_required (worker-1): …'].join('\n'), 'utf-8');
    expect(detectPrivilegedDeclarationFailure(logPath, marker)).toBe('worker-1');
  });

  test('missing start marker (rotated/replaced log) returns null instead of misattributing', () => {
    mkdirSync(dirname(logPath), { recursive: true });
    writeFileSync(logPath, [refusalLine, '[config] Loading config from /home/u/.octopi/octopi.json'].join('\n'), 'utf-8');
    expect(detectPrivilegedDeclarationFailure(logPath, marker)).toBeNull();
  });

  test('ignores a refusal from a previous run (appended log)', () => {
    mkdirSync(dirname(logPath), { recursive: true });
    writeFileSync(
      logPath,
      [refusalLine, marker, '[config] Loading config from /home/u/.octopi/octopi.json'].join('\n'),
      'utf-8',
    );
    expect(detectPrivilegedDeclarationFailure(logPath, marker)).toBeNull();
  });

  test('missing log file returns null', () => {
    expect(detectPrivilegedDeclarationFailure(join(tempDir, 'nope.log'), marker)).toBeNull();
  });
});

describe('renderPrivilegedDeclarationNotice', () => {
  const configPath = 'C:\\Users\\James\\.octopi\\octopi.json';
  const topLines = renderPrivilegedDeclarationNotice({ scope: '<top>', configPath });
  const topText = topLines.join('\n');

  test('first line carries the machine-readable marker and scope', () => {
    expect(topLines[0]).toContain('privileged_declaration_required (<top>)');
  });

  test('explains the consequence and names the config file with a privilegedAck example', () => {
    expect(topText).toContain('系统管理员');
    expect(topText).toContain('elevated (root/admin) privileges');
    expect(topText).toContain(configPath);
    expect(topText).toContain('privilegedAck');
    expect(topText).toContain('windows-admin-by-design');
  });

  test('restart hint: neutral by default, names the command only when told to', () => {
    expect(topText).toContain('重新启动 Octopi');
    expect(topText).toContain('restart Octopi');
    expect(topText).not.toContain('octopi serve');

    const withCmd = renderPrivilegedDeclarationNotice({
      scope: '<top>',
      configPath,
      restartCommand: 'octopi serve start',
    }).join('\n');
    expect(withCmd).toContain("重新运行 'octopi serve start'");
    expect(withCmd).toContain("re-run 'octopi serve start'");
  });

  test('example is paste-safe: no // comments (octopi.json is strict JSON)', () => {
    expect(topText).not.toContain('//');
  });

  test('scope only affects the marker line; fix instructions stay top-level (deployment-scoped ack)', () => {
    const agentText = renderPrivilegedDeclarationNotice({ scope: 'worker-1', configPath }).join('\n');
    expect(agentText).toContain('privileged_declaration_required (worker-1)');
    expect(agentText).toContain('顶层 effectPolicy');
    expect(agentText).toContain('top-level effectPolicy');
    expect(agentText).not.toContain('agents 数组');
    expect(agentText).not.toContain('overrides the top level');
  });
});

describe('resolveElevatedDeclarationScope', () => {
  test('top-level ack satisfies the gate even when an agent block lacks it (the case that used to fail)', () => {
    const cfg = {
      effectPolicy: { privilegedAck: 'windows-admin-by-design' },
      agents: [{ id: 'default', effectPolicy: { mode: 'project', transactionRoots: ['/tmp/x'] } }],
    };
    const declaration = resolveElevatedDeclarationScope(cfg);
    expect(declaration.name).toBe('<top>');
    expect(declaration.ack).toBe('windows-admin-by-design');
    expect(() =>
      assertPrivilegedDeclaration({ elevated: true, privilegedAck: declaration.ack, scope: declaration.name }),
    ).not.toThrow();
  });

  test('an agent-block ack can never satisfy the deployment gate (no top-level ack → refuse)', () => {
    const cfg = {
      effectPolicy: undefined,
      agents: [{ id: 'default', effectPolicy: { privilegedAck: 'agent-scoped' } }],
    };
    const declaration = resolveElevatedDeclarationScope(cfg);
    expect(declaration.ack).toBeUndefined();
    try {
      assertPrivilegedDeclaration({ elevated: true, privilegedAck: declaration.ack, scope: declaration.name });
      expect.unreachable('must refuse without the top-level declaration');
    } catch (err) {
      expect((err as Error).message).toContain('privileged_declaration_required (<top>)');
    }
  });

  test('non-elevated runs are unaffected', () => {
    const declaration = resolveElevatedDeclarationScope({});
    expect(() =>
      assertPrivilegedDeclaration({ elevated: false, privilegedAck: declaration.ack, scope: declaration.name }),
    ).not.toThrow();
  });
});

describe('renderPrivilegedDeclarationPrompt', () => {
  const configPath = 'C:\\Users\\James\\.octopi\\octopi.json';
  const text = renderPrivilegedDeclarationPrompt({ configPath }).join('\n');

  test('bilingual risk explanation: consequence + normal-terminal escape hatch', () => {
    expect(text).toContain('【中文】');
    expect(text).toContain('[EN]');
    expect(text).toContain('系统管理员（root/admin）权限启动 Octopi');
    expect(text).toContain('elevated (root/admin) privileges');
    expect(text).toContain('普通用户权限的终端');
    expect(text).toContain('normal (non-admin) terminal');
  });

  test('promises the automatic ack write into this config file, then restart', () => {
    expect(text).toContain(configPath);
    expect(text).toContain('自动');
    expect(text).toContain('privilegedAck');
    expect(text).toContain('records the acknowledgement');
    expect(text).toContain('重新启动');
    expect(text).toContain('then restarts');
  });

  test('carries the bilingual confirmation question', () => {
    const lines = renderPrivilegedDeclarationPrompt({ configPath });
    expect(text).toContain('请问你是否确定使用系统管理员（root/admin）权限启动 Octopi？');
    expect(lines[lines.length - 1]).toContain('Are you sure you want to start Octopi');
  });

  test('discloses that the declaration persists (informed consent, not a one-shot)', () => {
    expect(text).toContain('此后高权限启动不再询问');
    expect(text).toContain('future elevated starts proceed without asking');
    expect(text).toContain('手动删除 privilegedAck 字段');
    expect(text).toContain('delete the privilegedAck field');
  });
});

describe('renderPrivilegedDeclarationAccepted / Declined', () => {
  test('acceptance echoes the exact recorded ack value (user-verifiable)', () => {
    const text = renderPrivilegedDeclarationAccepted('user-confirmed-at-cli-2026-12-04T04:00:00Z').join('\n');
    expect(text).toContain('user-confirmed-at-cli-2026-12-04T04:00:00Z');
    expect(text).toContain('privilegedAck');
    expect(text).toContain('正在重新启动 Octopi');
    expect(text).toContain('restarting Octopi');
  });

  test('decline cancels startup and points at a normal terminal (both languages)', () => {
    const text = renderPrivilegedDeclarationDeclined().join('\n');
    expect(text).toContain('已取消启动');
    expect(text).toContain('Startup cancelled');
    expect(text).toContain('普通用户权限的终端');
    expect(text).toContain('normal (non-admin) terminal');
  });
});

describe('resolvePrivilegedDeclarationRefusal', () => {
  let cfgPath: string;

  beforeEach(async () => {
    // init 脚手架同款配置：自动写入必须落进真实形态的配置
    const { generateDefaultConfig } = await import('../src/init.js');
    const base = generateDefaultConfig(tempDir) as Record<string, unknown>;
    cfgPath = join(tempDir, 'octopi.json');
    writeFileSync(cfgPath, JSON.stringify(base, null, 2), 'utf8');
    vi.spyOn(console, 'log').mockImplementation(() => {});
  });

  afterEach(() => {
    vi.restoreAllMocks();
  });

  test('confirm → auto-writes user-confirmed-at-cli-* and returns the recorded ack', async () => {
    const resolution = await resolvePrivilegedDeclarationRefusal({
      scope: '<top>',
      configPath: cfgPath,
      interactive: true,
      confirmFn: async () => true,
    });
    if (resolution.action !== 'confirmed') throw new Error(`expected confirmed, got ${resolution.action}`);
    expect(resolution.ack).toMatch(/^user-confirmed-at-cli-\d{4}-\d{2}-\d{2}T/);
    expect(readTopLevelPrivilegedAck(cfgPath)).toBe(resolution.ack);
  });

  test('decline → declined and the config stays untouched', async () => {
    const resolution = await resolvePrivilegedDeclarationRefusal({
      scope: '<top>',
      configPath: cfgPath,
      interactive: true,
      confirmFn: async () => false,
    });
    expect(resolution.action).toBe('declined');
    expect(readTopLevelPrivilegedAck(cfgPath)).toBeUndefined();
  });

  test('the bilingual question reaches the confirm primitive', async () => {
    const questions: string[] = [];
    await resolvePrivilegedDeclarationRefusal({
      scope: '<top>',
      configPath: cfgPath,
      interactive: true,
      confirmFn: async (q) => {
        questions.push(q);
        return false;
      },
    });
    expect(questions.join('\n')).toContain('确认');
    expect(questions.join('\n')).toContain('Confirm');
  });

  test('non-interactive (daemon child / piped stdin) → manual without prompting or writing', async () => {
    let called = false;
    const resolution = await resolvePrivilegedDeclarationRefusal({
      scope: '<top>',
      configPath: cfgPath,
      interactive: false,
      confirmFn: async () => {
        called = true;
        return true;
      },
    });
    expect(resolution).toEqual({ action: 'manual', reason: 'non-interactive' });
    expect(called).toBe(false);
    expect(readTopLevelPrivilegedAck(cfgPath)).toBeUndefined();
  });

  test('non-<top> scope → manual (auto-write only defined for the deployment ack)', async () => {
    let called = false;
    const resolution = await resolvePrivilegedDeclarationRefusal({
      scope: 'worker-1',
      configPath: cfgPath,
      interactive: true,
      confirmFn: async () => {
        called = true;
        return true;
      },
    });
    expect(resolution).toEqual({ action: 'manual', reason: 'scope' });
    expect(called).toBe(false);
    expect(readTopLevelPrivilegedAck(cfgPath)).toBeUndefined();
  });

  test('ack write failure → manual + reason with the error (never disguised as confirmed)', async () => {
    const resolution = await resolvePrivilegedDeclarationRefusal({
      scope: '<top>',
      configPath: cfgPath,
      interactive: true,
      confirmFn: async () => true,
      writeAckFn: () => {
        throw new Error('disk full');
      },
    });
    if (resolution.action !== 'manual' || resolution.reason !== 'ack-write-failed') {
      throw new Error(`expected manual/ack-write-failed, got ${JSON.stringify(resolution)}`);
    }
    expect(resolution.error).toContain('disk full');
    expect(readTopLevelPrivilegedAck(cfgPath)).toBeUndefined();
  });
});

describe('renderPrivilegedDeclarationRetryExhausted', () => {
  const text = renderPrivilegedDeclarationRetryExhausted().join('\n');

  test('does not send the user to add the already-written field again; names real possible causes', () => {
    expect(text).not.toContain('加入 privilegedAck 字段');
    expect(text).not.toContain('add a privilegedAck field');
    expect(text).toContain('-c');
    expect(text).toContain('被其他程序改回');
    expect(text).toContain('reverted or overwritten');
  });

  test('bilingual, and still offers the normal-terminal escape hatch', () => {
    expect(text).toContain('【中文】');
    expect(text).toContain('[EN]');
    expect(text).toContain('普通用户权限的终端');
    expect(text).toContain('normal (non-admin) terminal');
    expect(text).toContain('不再询问');
    expect(text).toContain('not asking again');
  });
});

describe('handlePrivilegedStartupRefusal', () => {
  let cfgPath: string;

  beforeEach(async () => {
    const { generateDefaultConfig } = await import('../src/init.js');
    const base = generateDefaultConfig(tempDir) as Record<string, unknown>;
    cfgPath = join(tempDir, 'octopi.json');
    writeFileSync(cfgPath, JSON.stringify(base, null, 2), 'utf8');
    vi.spyOn(console, 'log').mockImplementation(() => {});
    vi.spyOn(console, 'error').mockImplementation(() => {});
  });

  afterEach(() => {
    vi.restoreAllMocks();
  });

  test('confirm → restart exactly once, always carrying privilegedRetry:true', async () => {
    const restarts: Array<{ privilegedRetry: true }> = [];
    const outcome = await handlePrivilegedStartupRefusal({
      scope: '<top>',
      configPath: cfgPath,
      interactive: true,
      privilegedRetry: false,
      restart: async (o) => {
        restarts.push(o);
      },
      confirmFn: async () => true,
    });
    expect(outcome).toEqual({ outcome: 'restarted' });
    expect(restarts).toEqual([{ privilegedRetry: true }]);
    expect(readTopLevelPrivilegedAck(cfgPath)).toMatch(/^user-confirmed-at-cli-/);
  });

  test('privilegedRetry=true（重启后仍被拒）→ 不再询问、不写、不再重启（防确认循环的红灯）', async () => {
    let asked = false;
    let restarted = false;
    const outcome = await handlePrivilegedStartupRefusal({
      scope: '<top>',
      configPath: cfgPath,
      interactive: true,
      privilegedRetry: true,
      restart: async () => {
        restarted = true;
      },
      confirmFn: async () => {
        asked = true;
        return true;
      },
    });
    expect(outcome).toEqual({ outcome: 'retry-exhausted' });
    expect(asked).toBe(false);
    expect(restarted).toBe(false);
    expect(readTopLevelPrivilegedAck(cfgPath)).toBeUndefined();
  });

  test('拒绝 → declined 且不重启、不写盘', async () => {
    let restarted = false;
    const outcome = await handlePrivilegedStartupRefusal({
      scope: '<top>',
      configPath: cfgPath,
      interactive: true,
      privilegedRetry: false,
      restart: async () => {
        restarted = true;
      },
      confirmFn: async () => false,
    });
    expect(outcome).toEqual({ outcome: 'declined' });
    expect(restarted).toBe(false);
    expect(readTopLevelPrivilegedAck(cfgPath)).toBeUndefined();
  });

  test('写入失败 → manual/ack-write-failed 带错误、不重启、不伪装 confirmed', async () => {
    let restarted = false;
    const outcome = await handlePrivilegedStartupRefusal({
      scope: '<top>',
      configPath: cfgPath,
      interactive: true,
      privilegedRetry: false,
      restart: async () => {
        restarted = true;
      },
      confirmFn: async () => true,
      writeAckFn: () => {
        throw new Error('disk full');
      },
    });
    expect(outcome).toEqual({ outcome: 'manual', reason: 'ack-write-failed', error: 'disk full' });
    expect(restarted).toBe(false);
    expect(readTopLevelPrivilegedAck(cfgPath)).toBeUndefined();
  });
});
