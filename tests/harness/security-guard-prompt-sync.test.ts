/**
 * SecurityGuard 泄露基线同步（统一收口，2026-12-09 评审 n1）。
 *
 * 契约：泄露基线 = 本次 run 实际生效的**模板段**（basePrompt：runConfig 显式 prompt /
 * resolver 现读 persona / build fallback），runner 在 basePrompt 定型后单一喂入点同步。
 * 此前仅 persona resolver 分支内同步——`runConfig.systemPrompt` 驱动的 run（委派子 run）
 * 从不刷新基线：persona 热编辑后过期、composed 段（persona + 编排指令）完全缺失，
 * prompt_leak 碎片匹配因此失配（旧路径对文件 persona 的 build 播种值并非全盲）。
 *
 * 只喂模板段，不喂装配层/会话注入（模板级，非「当前会话」）。
 * 出口闸已接线（v0.141.5，model-output-gate 双接线位）：闸优先用 run 作用域全装配
 * prompt 显式传参，本喂入值只作直接调用方的缺省基线；并发 run 交错风险随显式传参消解。
 */

import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { AgentBuilder } from '@octopi-agent/engine/harness/agent/builder.js';
import type { ModelProvider } from '@octopi-agent/core/interfaces/model-provider.js';
import type { SecurityGuard } from '@octopi-agent/core/interfaces/security-guard.js';
import {
  buildChildSystemPrompt,
} from '@octopi-agent/engine/harness/collaboration/delegation/child-run.js';

function makeMockProvider(): ModelProvider {
  return {
    name: 'm',
    defaultModel: 'm',
    async chat() {
      return { content: 'ok', model: 'm', finishReason: 'stop' as const };
    },
    async *stream() {
      yield { type: 'done' as const };
    },
    async isAvailable() {
      return true;
    },
    getModelInfo() {
      return { name: 'm', contextWindow: 8000 };
    },
    getModelInfos() {
      return [{ name: 'm', contextWindow: 8000 }];
    },
  } as unknown as ModelProvider;
}

/** 记录 setSystemPrompt 全部喂入的 spy guard（全部检查放行） */
function makeSpyGuard() {
  const prompts: string[] = [];
  const clean = { isClean: true, violations: [] };
  const guard: SecurityGuard = {
    checkUserInput: () => clean,
    checkToolOutput: () => clean,
    checkModelOutput: () => clean,
    checkToolCall: () => clean,
    checkBehavior: () => clean,
    setSystemPrompt: (prompt: string) => {
      prompts.push(prompt);
    },
  };
  return { guard, prompts };
}

/** 跑一轮并完整消耗事件流（handle 是 async generator；漏耗 = 函数体不执行的假绿源） */
async function runOnce(
  runner: {
    handle: (
      sid: string,
      msg: { role: 'user'; content: string; timestamp: number },
      cfg: { systemPrompt: string; agentId: string; sessionId: string },
    ) => AsyncGenerator<{ type: string }>;
  },
  sid: string,
  systemPrompt: string,
): Promise<string[]> {
  const eventTypes: string[] = [];
  for await (const ev of runner.handle(
    sid,
    { role: 'user', content: 'hi', timestamp: Date.now() },
    { systemPrompt, agentId: 'a1', sessionId: sid },
  )) {
    eventTypes.push(ev.type);
  }
  return eventTypes;
}

describe('SecurityGuard 泄露基线 = 本次 run 实际生效的模板段', () => {
  let personaDir: string;

  beforeEach(() => {
    personaDir = mkdtempSync(join(tmpdir(), 'octopi-guard-prompt-'));
  });

  afterEach(() => {
    rmSync(personaDir, { recursive: true, force: true });
  });

  it('runConfig.systemPrompt 驱动的 run（委派形态）也喂入基线，且不被磁盘 persona 覆盖', async () => {
    writeFileSync(join(personaDir, 'AGENTS.md'), 'You are a dedicated tester.');
    const { guard, prompts } = makeSpyGuard();
    const built = await new AgentBuilder()
      .model(makeMockProvider())
      .persona(personaDir)
      .security(guard)
      .build();

    // 用生产 composer 拼装（格式漂移可测到）；断言整条喂入序列 = 恰好一次
    const composed = buildChildSystemPrompt(
      { persona: 'You are a dedicated tester.' },
      'main',
    );
    const eventTypes = await runOnce(built.runner, 's-deleg', composed);

    expect(prompts).toEqual([composed]);
    expect(eventTypes).toContain('engine.end');
  });

  it('resolver 磁盘 persona 正常 run：基线 = persona 内容（既有行为保持）', async () => {
    writeFileSync(join(personaDir, 'AGENTS.md'), 'You are a dedicated tester.');
    const { guard, prompts } = makeSpyGuard();
    const built = await new AgentBuilder()
      .model(makeMockProvider())
      .persona(personaDir)
      .security(guard)
      .build();

    const eventTypes = await runOnce(built.runner, 's-persona', '');

    expect(prompts).toEqual(['You are a dedicated tester.']);
    expect(eventTypes).toContain('engine.end');
  });

  it('内联 persona（无 resolver）：基线 = 内联内容（此前只在 build 播种、run 从不刷新）', async () => {
    const { guard, prompts } = makeSpyGuard();
    const built = await new AgentBuilder()
      .model(makeMockProvider())
      .systemPrompt('inline persona body')
      .security(guard)
      .build();

    await runOnce(built.runner, 's-inline', '');

    expect(prompts).toEqual(['inline persona body']);
  });

  it('resolver 读盘失败：基线 = 上次干净 persona（与 handle 回退语义一致）', async () => {
    writeFileSync(join(personaDir, 'AGENTS.md'), 'You are a dedicated tester.');
    const { guard, prompts } = makeSpyGuard();
    const built = await new AgentBuilder()
      .model(makeMockProvider())
      .persona(personaDir)
      .security(guard)
      .build();
    built.runner.setSystemPromptResolver(async () => {
      throw new Error('disk down');
    }, 'seed');

    await runOnce(built.runner, 's-throw', '');

    // lastCleanPersonaPrompt = build 时播种的 persona 内容
    expect(prompts).toEqual(['You are a dedicated tester.']);
  });

  it('从未有 persona（空目录）：基线 = build fallback（默认 tools prompt），run 正常收尾', async () => {
    const { guard, prompts } = makeSpyGuard();
    const built = await new AgentBuilder()
      .model(makeMockProvider())
      .persona(personaDir)
      .security(guard)
      .build();

    const eventTypes = await runOnce(built.runner, 's-never', '');

    expect(prompts).toEqual([built.agent.context.systemPrompt || '']);
    expect(prompts[0].length).toBeGreaterThan(0);
    expect(eventTypes).toContain('engine.end');
  });
});
