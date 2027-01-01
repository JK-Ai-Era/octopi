/**
 * onboarding-cli-mode — provider 步「接入方式」子问的 CLI 渲染回归。
 *
 * 锚点（数据来自 model-presets 单一真相源，与 Web 向导同源）：
 * - MiMo（多接入方式）：standard / token-plan / token-plan-anthropic
 * - xai `us-region`：models **替换**（收窄到 grok-4.7/4.6，标准清单的 Grok 4.3 不在列）
 * - glm `anthropic`：自带 keyHints（「标准与套餐共用…」，与标准 API 的取 key 提示不同）
 */
import { describe, test, expect, afterEach, vi } from 'vitest';
import { PassThrough } from 'node:stream';
import { runStep } from '../src/cli/wizard/onboarding.js';
import type { RunOnboardingOptions } from '../src/cli/wizard/onboarding.js';
import { closePrompts } from '../src/cli/wizard/prompt.js';
import {
  getProviderPreset,
  listProviderAccessModes,
} from '../packages/engine/src/config-admin/model-presets.js';
import { providerChoices } from '../packages/engine/src/config-admin/onboarding.js';
import type { OnboardingChoices } from '../packages/engine/src/config-admin/onboarding.js';

const originalStdin = Object.getOwnPropertyDescriptor(process, 'stdin');
const originalStdout = Object.getOwnPropertyDescriptor(process, 'stdout');

function installIo(): { stdin: PassThrough; writes: () => string } {
  const stdin = new PassThrough();
  let out = '';
  const stdout = new PassThrough();
  stdout.on('data', (d: Buffer | string) => {
    out += String(d);
  });
  Object.defineProperty(process, 'stdin', { value: stdin, configurable: true });
  Object.defineProperty(process, 'stdout', { value: stdout, configurable: true });
  return { stdin, writes: () => out };
}

function restoreIo(): void {
  if (originalStdin) Object.defineProperty(process, 'stdin', originalStdin);
  if (originalStdout) Object.defineProperty(process, 'stdout', originalStdout);
}

function baseChoices(over: Partial<OnboardingChoices> = {}): OnboardingChoices {
  return {
    lang: 'zh',
    deploymentMode: 'personal',
    providerId: '',
    modelId: '',
    apiKey: '',
    ...over,
  } as OnboardingChoices;
}

const opts: RunOnboardingOptions = { configPath: '/tmp/octopi-cli-mode-test/octopi.json', octopiHome: '/tmp/octopi-cli-mode-test' };

/** provider 清单里的显示序号（1 起）——测试不硬编码位置，顺序调整不误伤 */
function providerNo(id: string): string {
  return String(providerChoices().findIndex((p) => p.id === id) + 1);
}

/** 接入方式在清单里的显示序号（1 起，standard 恒为 1） */
function modeNo(presetId: string, modeId: string): string {
  const preset = getProviderPreset(presetId);
  return String(listProviderAccessModes(preset!).findIndex((m) => m.id === modeId) + 1);
}

afterEach(() => {
  vi.restoreAllMocks();
  restoreIo();
  closePrompts();
});

describe('provider 步：接入方式子问', () => {
  test('多接入方式厂商追问方式，答案写入 choices.accessModeId；key 同页录入', async () => {
    const io = installIo();
    const choices = baseChoices();
    const p = runStep('provider', choices, opts);
    io.stdin.write(`${providerNo('mimo')}\n`); // 选厂商
    io.stdin.write(`${modeNo('mimo', 'token-plan')}\n`); // 选接入方式
    io.stdin.write('sk-mimo-key\n'); // 同页录入 key（api-key 步已并入）
    const out = await p;
    expect(out.event.kind).toBe('next');
    expect(choices.providerId).toBe('mimo');
    expect(choices.accessModeId).toBe('token-plan');
    expect(choices.apiKey).toBe('sk-mimo-key');
  });

  test('b 在接入方式问 = 回到厂商问重选（本步内上一问）', async () => {
    const io = installIo();
    const choices = baseChoices();
    const p = runStep('provider', choices, opts);
    io.stdin.write(`${providerNo('mimo')}\n`);
    io.stdin.write('b\n'); // 回到厂商问
    io.stdin.write(`${providerNo('mimo')}\n`); // 重选
    io.stdin.write('1\n'); // 标准 API
    io.stdin.write('sk-mimo-key\n');
    const out = await p;
    expect(out.event.kind).toBe('next');
    expect(choices.providerId).toBe('mimo');
    expect(choices.accessModeId).toBe('standard');
  });

  test('单一标准 API 的厂商不追问（默认项=第一项口径下直接落标准）', async () => {
    const io = installIo();
    const choices = baseChoices();
    const p = runStep('provider', choices, opts);
    io.stdin.write(`${providerNo('openai')}\n`);
    io.stdin.write('sk-openai-key\n');
    const out = await p;
    expect(out.event.kind).toBe('next');
    expect(choices.providerId).toBe('openai');
    expect(choices.accessModeId).toBeUndefined();
  });

  test('免 key 预设不追问 key（ollama）', async () => {
    const io = installIo();
    const choices = baseChoices();
    const p = runStep('provider', choices, opts);
    io.stdin.write(`${providerNo('ollama')}\n`);
    const out = await p;
    expect(out.event.kind).toBe('next');
    expect(choices.providerId).toBe('ollama');
    expect(choices.apiKey).toBe('');
  });

  test('换厂商清理陈旧 providerOverrides 与 accessModeId（custom baseUrl 不得覆盖新厂商端点）', async () => {
    const io = installIo();
    const choices = baseChoices({
      providerId: 'custom',
      accessModeId: 'token-plan',
      providerOverrides: { baseUrl: 'https://stale.example.com/v1' },
    });
    const p = runStep('provider', choices, opts);
    io.stdin.write(`${providerNo('openai')}\n`);
    io.stdin.write('sk-openai-key\n');
    await p;
    expect(choices.providerId).toBe('openai');
    expect(choices.providerOverrides).toBeUndefined();
    expect(choices.accessModeId).toBeUndefined();
  });
});

describe('下游步骤按接入方式解析（同一实现点 resolvePresetMode）', () => {
  test('model 步清单=接入方式的替换清单（xai us-region：Grok 4.3 不在列）', async () => {
    const io = installIo();
    const choices = baseChoices({ providerId: 'xai', accessModeId: 'us-region' });
    const p = runStep('model', choices, opts);
    io.stdin.write('2\n');
    const out = await p;
    expect(out.event.kind).toBe('next');
    expect(choices.modelId).toBe('grok-4.6'); // us-region 清单第二项
    expect(io.writes()).not.toContain('Grok 4.3'); // 标准清单才有 4.3 —— 替换语义成立
    expect(io.writes()).toContain('Grok 4.6');
  });

  test('provider 步并入 key 录入：key 提示按接入方式解析（glm anthropic：「标准与套餐共用」）', async () => {
    const io = installIo();
    const logs: string[] = [];
    vi.spyOn(console, 'log').mockImplementation((...args: unknown[]) => {
      logs.push(args.join(' '));
    });
    const choices = baseChoices();
    const p = runStep('provider', choices, opts);
    io.stdin.write(`${providerNo('glm')}\n`); // 选厂商
    io.stdin.write(`${modeNo('glm', 'anthropic')}\n`); // 选接入方式
    io.stdin.write('sk-test-key\n'); // 同一页录入 key
    const out = await p;
    expect(out.event.kind).toBe('next');
    expect(choices.providerId).toBe('glm');
    expect(choices.accessModeId).toBe('anthropic');
    expect(choices.apiKey).toBe('sk-test-key');
    expect(logs.join('\n')).toContain('标准与套餐共用'); // 该 mode 自带 keyHints，不回落标准提示
  });
});
