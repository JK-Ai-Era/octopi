/**
 * 无人值守语义行为测试（arch/jobs.md §3.5）
 *
 * 定时 Run（timer 主体）没有人在看：ask_user 必须 fail-loud 拒答而非挂起，
 * 否则提问无超时挂起 → Run 不结束 → onOverlap skip 吞掉后续点火（静默死锁）。
 */

import { describe, expect, it } from 'vitest';
import {
  createAskUserTool,
  type AskUserCallback,
} from '@octopi-agent/engine/harness/extension/plugin-ecosystem/tools/ask-user.js';
import type { ToolExecutionContext } from '@octopi-agent/core/types/tools.js';

function invoke(
  tool: ReturnType<typeof createAskUserTool>,
  context: Partial<ToolExecutionContext>,
): Promise<{ answer: string | null; error?: string }> {
  return tool.handler(
    { question: '要不要继续？', options: ['继续', '停止'] },
    context as ToolExecutionContext,
  ) as Promise<{ answer: string | null; error?: string }>;
}

describe('ask_user 无人值守拒答（§3.5 双防线之一）', () => {
  it('unattended=true：立即 fail-loud，不挂起、不触达回调', async () => {
    let called = 0;
    const callback: AskUserCallback = async () => {
      called += 1;
      return '答案';
    };
    const tool = createAskUserTool(callback);
    const result = await invoke(tool, { sessionId: 's1', agentId: 'a1', unattended: true });
    expect(result.answer).toBeNull();
    expect(result.error).toContain('unattended run');
    expect(result.error).toContain('record any open question in the result');
    expect(called).toBe(0);
  });

  it('unattended 缺省：照常走回调等答案（交互回合不受影响）', async () => {
    const callback: AskUserCallback = async () => '继续';
    const tool = createAskUserTool(callback);
    const result = await invoke(tool, { sessionId: 's1', agentId: 'a1' });
    expect(result.answer).toBe('继续');
  });

  it('unattended=false 显式：同样走回调', async () => {
    let called = 0;
    const callback: AskUserCallback = async () => {
      called += 1;
      return 'ok';
    };
    const tool = createAskUserTool(callback);
    const result = await invoke(tool, { sessionId: 's1', agentId: 'a1', unattended: false });
    expect(called).toBe(1);
    expect(result.answer).toBe('ok');
  });
});