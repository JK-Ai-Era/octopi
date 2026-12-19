/**
 * turn_context 消息插槽（knowledge_grounding / session_attachments）与插件快照记账
 */

import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { AgentBuilder } from '@octopi-agent/engine/harness/agent/builder.js';
import { InMemorySessionStore } from '@octopi-agent/engine/integration/storage/memory.js';
import { createDefaultSystemPromptAssembler } from '@octopi-agent/engine/harness/context/system-prompt-assembler.js';
import { SessionAttachmentService } from '@octopi-agent/engine/harness/session/attachments/service.js';
import { parseTurnEnvelope } from '@octopi-agent/engine/harness/context/turn-envelope.js';
import type { ModelProvider, LLMRequest } from '@octopi-agent/core/interfaces/model-provider.js';
import type { Message } from '@octopi-agent/core/types.js';
import type { AgentEvent } from '@octopi-agent/core/primitives/event-bus.js';

function createMockProvider(capture?: (req: LLMRequest) => void): ModelProvider {
  return {
    name: 'mock',
    defaultModel: 'm',
    async chat(req: LLMRequest) {
      capture?.(req);
      return { content: 'ok', model: 'm', finishReason: 'stop' as const };
    },
    async *stream() {
      yield { type: 'done' as const };
    },
    async isAvailable() {
      return true;
    },
    getModelInfo() {
      return { name: 'm', contextWindow: 32000 };
    },
    getModelInfos() {
      return [{ name: 'm', contextWindow: 32000 }];
    },
  };
}

function userMsg(text: string, metadata?: Record<string, unknown>): Message {
  return { role: 'user', content: text, timestamp: Date.now(), ...(metadata ? { metadata } : {}) };
}

describe('createDefaultSystemPromptAssembler 插件快照并入 runtime 层', () => {
  it('pluginRuntimeSnapshot 进快照 runtime 层，manifest 记账且标记已并入', async () => {
    const asm = createDefaultSystemPromptAssembler({ constitution: { mode: 'off' } });
    const pluginText = '<plugin-contribution plugin="acme.hint">\nhello plugin\n</plugin-contribution>';
    const result = await asm.assemble({
      sessionId: 's1',
      messages: [userMsg('hi')],
      persona: 'You are octopi.',
      volatileContext: '<runtime>turn1</runtime>',
      pluginRuntimeSnapshot: pluginText,
      contextWindow: 32000,
    });
    expect(result.pluginSnapshotIncluded).toBe(true);
    expect(result.runtimeSnapshot).toContain(pluginText);
    const runtimeRow = result.manifest?.layers.find(
      (l) => l.id === 'runtime' && l.placement === 'snapshot',
    );
    expect(runtimeRow?.included).toBe(true);
    expect(runtimeRow?.content).toContain('acme.hint');
    expect(runtimeRow?.tokens ?? 0).toBeGreaterThan(0);
  });

  it('只有插件快照（无 volatileContext）也产快照，不提前空退', async () => {
    const asm = createDefaultSystemPromptAssembler({ constitution: { mode: 'off' } });
    const result = await asm.assemble({
      sessionId: 's1',
      messages: [userMsg('hi')],
      persona: '',
      pluginRuntimeSnapshot: '<plugin-contribution plugin="acme.x">body</plugin-contribution>',
      contextWindow: 32000,
    });
    expect(result.pluginSnapshotIncluded).toBe(true);
    expect(result.runtimeSnapshot).toContain('acme.x');
  });
});

describe('Runner context.slots.assembled', () => {
  let sessionsDir: string;

  beforeEach(async () => {
    sessionsDir = await mkdtemp(join(tmpdir(), 'octopi-slots-'));
  });

  afterEach(async () => {
    await rm(sessionsDir, { recursive: true, force: true });
  });

  it('发出 grounding 与 session_attachments 插槽视图（与信封槽正文同源），并留在信封槽里', async () => {
    const captured: LLMRequest[] = [];
    const provider = createMockProvider((req) => captured.push(req));
    const svc = new SessionAttachmentService({ sessionsDir });
    const attachment = await svc.save('s-slots', {
      name: 'notes.md',
      data: '# attachment facts\n\nretention policy is seven years',
    });

    const groundingHitText = 'retention policy: keep records for seven years';
    const { runner } = await new AgentBuilder()
      .model(provider)
      .systemPrompt('You are test-agent.')
      .store(new InMemorySessionStore())
      .runnerConfig({ sessionsDir, sessionAttachmentInject: { intent: 'off' } })
      .knowledgeGrounding(
        {
          async autoGround() {
            return {
              mode: 'inject' as const,
              hits: [
                {
                  chunkId: 'c1' as never,
                  sourceId: 'src-1',
                  path: 'policies/retention.md',
                  ordinal: 0,
                  text: groundingHitText,
                  startLine: 1,
                  endLine: 3,
                  score: 0.9,
                },
              ],
              reason: 'hit',
              coverage: 0.85,
              scoreFloor: 0.72,
            };
          },
        },
        { skipIfUserTokensBelow: 0 },
      )
      .build();

    const observed: AgentEvent[] = [];
    runner.setObservedEventSink((event) => observed.push(event));

    const input = userMsg('What is the retention policy?', {
      attachmentIds: [attachment.id],
    });
    for await (const _ of runner.handle('s-slots', input, {
      systemPrompt: '',
      agentId: 'a',
      sessionId: 's-slots',
    })) {
      // drain
    }

    // 信封槽正文仍在（grounding + attachments）
    const envelopeMsg = captured[0]?.messages.find(
      (m) => m.role === 'user' && parseTurnEnvelope(m.content) !== null,
    );
    const env = parseTurnEnvelope(envelopeMsg?.content);
    expect(env?.slots.map((s) => s.tag)).toEqual(
      expect.arrayContaining(['knowledge_grounding', 'session_attachments']),
    );

    // 插槽视图事件：meta 与 tokens 落账
    const slotEvent = observed.find((e) => e.type === 'context.slots.assembled');
    expect(slotEvent).toBeTruthy();
    const slotData = slotEvent!.data as {
      slots: Array<{
        tag: string;
        included: boolean;
        tokens: number;
        chars: number;
        meta?: Record<string, unknown>;
        preview?: string;
        content?: string;
      }>;
      usedSlotTokens?: number;
    };
    const groundingSlot = slotData.slots.find((s) => s.tag === 'knowledge_grounding');
    expect(groundingSlot?.included).toBe(true);
    expect(groundingSlot?.tokens).toBeGreaterThan(0);
    expect(groundingSlot?.meta).toMatchObject({
      mode: 'inject',
      query: 'What is the retention policy?',
      hitCount: 1,
      coverage: 0.85,
      sources: ['policies/retention.md'],
    });
    expect(groundingSlot?.content).toContain(groundingHitText);
    expect(groundingSlot?.preview).toBeTruthy();

    const attachmentSlot = slotData.slots.find((s) => s.tag === 'session_attachments');
    expect(attachmentSlot?.included).toBe(true);
    expect(attachmentSlot?.content).toContain('retention policy is seven years');

    expect(slotData.usedSlotTokens).toBe(
      (groundingSlot?.tokens ?? 0) + (attachmentSlot?.tokens ?? 0),
    );
  });

  it('无 grounding 无附件时也发 context.slots.assembled（两条 empty 插槽）', async () => {
    const provider = createMockProvider();
    const { runner } = await new AgentBuilder()
      .model(provider)
      .systemPrompt('You are test-agent.')
      .store(new InMemorySessionStore())
      .runnerConfig({ sessionsDir })
      .build();

    const observed: AgentEvent[] = [];
    runner.setObservedEventSink((event) => observed.push(event));

    for await (const _ of runner.handle('s-none', userMsg('hello there'), {
      systemPrompt: '',
      agentId: 'a',
      sessionId: 's-none',
    })) {
      // drain
    }
    const slotEvent = observed.find((e) => e.type === 'context.slots.assembled');
    expect(slotEvent).toBeTruthy();
    const slotData = slotEvent!.data as {
      slots: Array<{ tag: string; status: string; included: boolean; tokens: number; chars: number }>;
      usedSlotTokens?: number;
    };
    expect(slotData.slots.map((s) => s.tag)).toEqual([
      'knowledge_grounding',
      'session_attachments',
    ]);
    for (const slot of slotData.slots) {
      expect(slot).toMatchObject({ status: 'empty', included: false, tokens: 0, chars: 0 });
    }
    expect(slotData.usedSlotTokens).toBeUndefined();
  });
});
