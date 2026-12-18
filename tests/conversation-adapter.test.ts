import { describe, it, expect, beforeEach } from 'vitest';
import { ConversationAdapter } from '@octopi-agent/gateway/web/conversation/adapter.js';
import type {
  ConversationItem,
  AssistantConversationItem,
  ToolConversationItem,
  SystemConversationItem,
  UserConversationItem,
} from '@octopi-agent/gateway/web/conversation/types.js';
import type { AgentEventEnvelope, MessageRecord } from '@octopi-agent/gateway/web/sdk/client.js';

function roleItems(items: ConversationItem[], role: string) {
  return items.filter((i) => i.role === role);
}

describe('ConversationAdapter', () => {
  let adapter: ConversationAdapter;
  let items: ConversationItem[];
  const sid = 'test-session';

  beforeEach(() => {
    adapter = new ConversationAdapter();
    items = [];
  });

  // ──────────────────────────────────
  // buildHistoryItems (static)
  // ──────────────────────────────────

  describe('buildHistoryItems', () => {
    it('maps user messages', () => {
      const msgs: MessageRecord[] = [
        { role: 'user', content: 'hello', timestamp: 1000 },
      ];
      const result = ConversationAdapter.buildHistoryItems(msgs, sid);
      expect(result).toHaveLength(1);
      expect(result[0].role).toBe('user');
      expect((result[0] as UserConversationItem).content).toBe('hello');
      expect(result[0].source).toBe('history');
      expect(result[0].sessionId).toBe(sid);
    });

    it('maps assistant messages as completed', () => {
      const msgs: MessageRecord[] = [
        { role: 'assistant', content: 'hi there', timestamp: 2000 },
      ];
      const result = ConversationAdapter.buildHistoryItems(msgs, sid);
      expect(result).toHaveLength(1);
      const item = result[0] as AssistantConversationItem;
      expect(item.role).toBe('assistant');
      expect(item.status).toBe('completed');
      expect(item.content).toBe('hi there');
    });

    it('maps tool messages', () => {
      const msgs: MessageRecord[] = [
        {
          role: 'tool',
          content: { output: 'ok' },
          timestamp: 3000,
          metadata: { toolName: 'search', toolCallId: 'tc1', isError: false },
        },
      ];
      const result = ConversationAdapter.buildHistoryItems(msgs, sid);
      expect(result).toHaveLength(1);
      const item = result[0] as ToolConversationItem;
      expect(item.role).toBe('tool');
      expect(item.toolName).toBe('search');
      expect(item.toolCallId).toBe('tc1');
      expect(item.status).toBe('success');
    });

    it('maps tool messages with toolResults array (Gateway format)', () => {
      const msgs = [
        {
          role: 'tool',
          content: '',
          timestamp: 3000,
          toolResults: [
            { toolCallId: 'tc1', name: 'search', result: 'found it', isError: false },
            { toolCallId: 'tc2', name: 'read_file', result: null, error: 'permission denied', isError: true },
          ],
        },
      ] as any[];
      const result = ConversationAdapter.buildHistoryItems(msgs, sid);
      expect(result).toHaveLength(2);
      expect((result[0] as ToolConversationItem).toolName).toBe('search');
      expect((result[0] as ToolConversationItem).status).toBe('success');
      expect((result[0] as ToolConversationItem).toolCallId).toBe('tc1');
      expect((result[1] as ToolConversationItem).toolName).toBe('read_file');
      expect((result[1] as ToolConversationItem).status).toBe('error');
      expect((result[1] as ToolConversationItem).error).toContain('permission denied');
    });

    it('maps assistant messages with toolCalls array', () => {
      const msgs = [
        {
          role: 'assistant',
          content: '',
          timestamp: 2000,
          toolCalls: [{ id: 'tc1', name: 'search', arguments: { q: 'test' } }],
        },
      ] as any[];
      const result = ConversationAdapter.buildHistoryItems(msgs, sid);
      expect(result).toHaveLength(1);
      const ast = result[0] as AssistantConversationItem;
      expect(ast.toolCalls).toEqual(['tc1']);
    });

    it('maps tool error messages', () => {
      const msgs: MessageRecord[] = [
        {
          role: 'tool',
          content: 'failed',
          timestamp: 3000,
          metadata: { toolName: 'fetch', toolCallId: 'tc2', isError: true },
        },
      ];
      const result = ConversationAdapter.buildHistoryItems(msgs, sid);
      const item = result[0] as ToolConversationItem;
      expect(item.status).toBe('error');
    });

    it('maps system messages', () => {
      const msgs: MessageRecord[] = [
        { role: 'system', content: 'session started', timestamp: 500 },
      ];
      const result = ConversationAdapter.buildHistoryItems(msgs, sid);
      const item = result[0] as SystemConversationItem;
      expect(item.role).toBe('system');
      expect(item.kind).toBe('info');
      expect(item.message).toBe('session started');
    });

    it('falls back to system for unknown roles', () => {
      const msgs: MessageRecord[] = [
        { role: 'unknown', content: 'something', timestamp: 600 },
      ];
      const result = ConversationAdapter.buildHistoryItems(msgs, sid);
      const item = result[0] as SystemConversationItem;
      expect(item.role).toBe('system');
      expect(item.message).toContain('unknown');
    });

    it('handles array content blocks', () => {
      const msgs: MessageRecord[] = [
        {
          role: 'user',
          content: [{ type: 'text', text: 'hello' }, { type: 'text', text: ' world' }],
          timestamp: 700,
        },
      ];
      const result = ConversationAdapter.buildHistoryItems(msgs, sid);
      expect((result[0] as UserConversationItem).content).toBe('hello world');
    });

    it('handles mixed role conversation', () => {
      const msgs: MessageRecord[] = [
        { role: 'user', content: 'q1', timestamp: 100 },
        { role: 'assistant', content: 'a1', timestamp: 200 },
        { role: 'user', content: 'q2', timestamp: 300 },
        { role: 'assistant', content: 'a2', timestamp: 400 },
      ];
      const result = ConversationAdapter.buildHistoryItems(msgs, sid);
      expect(result).toHaveLength(4);
      expect(result.map((i) => i.role)).toEqual(['user', 'assistant', 'user', 'assistant']);
    });

    it('D8：contextSummary / engineHint 渲染为系统提示条，不冒充用户气泡', () => {
      const msgs: MessageRecord[] = [
        {
          role: 'user',
          content: '[System: planning steer] check plan first',
          timestamp: 800,
          metadata: { source: 'engineHint' },
        },
        {
          role: 'user',
          content: '之前讨论了 A 与 B 的取舍……',
          timestamp: 810,
          metadata: { source: 'contextSummary' },
        },
      ];
      const result = ConversationAdapter.buildHistoryItems(msgs, sid);
      expect(result).toHaveLength(2);
      // 拍板 (b)：保留可见性，但必须是 system 提示条而非用户发言
      expect(roleItems(result, 'user')).toHaveLength(0);
      const hint = result[0] as SystemConversationItem;
      const summary = result[1] as SystemConversationItem;
      expect(hint.role).toBe('system');
      expect(hint.kind).toBe('info');
      expect(hint.message).toContain('[引擎提示]');
      expect(hint.message).toContain('check plan first');
      expect(summary.role).toBe('system');
      expect(summary.message).toContain('[上下文摘要]');
    });

    it('D9：载体插槽/turn 闭标仍隐藏（共享谓词清单）', () => {
      const msgs: MessageRecord[] = [
        { role: 'user', content: 'snap', timestamp: 900, metadata: { source: 'runtimeSnapshot' } },
        { role: 'user', content: 'gnd', timestamp: 901, metadata: { source: 'knowledgeGrounding' } },
        { role: 'user', content: 'att', timestamp: 902, metadata: { source: 'sessionAttachment' } },
        { role: 'user', content: '<turn_end id="t1" />', timestamp: 903, metadata: { source: 'turnEnd' } },
      ];
      const result = ConversationAdapter.buildHistoryItems(msgs, sid);
      expect(result).toHaveLength(0);
    });
  });

  // ──────────────────────────────────
  // applyEvent — streaming flow
  // ──────────────────────────────────

  describe('applyEvent — streaming', () => {
    it('creates streaming assistant on first delta', () => {
      const event: AgentEventEnvelope = { type: 'llm_stream_delta', data: { delta: 'Hi' } };
      const result = adapter.applyEvent(event, sid, items);

      expect(result.changed).toBe(true);
      expect(result.items).toHaveLength(1);
      const ast = result.items[0] as AssistantConversationItem;
      expect(ast.role).toBe('assistant');
      expect(ast.status).toBe('streaming');
      expect(ast.content).toBe('Hi');
      expect(ast.source).toBe('runtime');
      expect(result.streaming.active).toBe(true);
      expect(result.streaming.content).toBe('Hi');
    });

    it('appends deltas to existing streaming item', () => {
      let r = adapter.applyEvent({ type: 'llm_stream_delta', data: { delta: 'Hel' } }, sid, items);
      items = r.items;
      r = adapter.applyEvent({ type: 'llm_stream_delta', data: { delta: 'lo' } }, sid, items);
      items = r.items;

      expect(items).toHaveLength(1);
      expect((items[0] as AssistantConversationItem).content).toBe('Hello');
      expect(r.streaming.content).toBe('Hello');
    });

    it('finalizes streaming on step.end', () => {
      let r = adapter.applyEvent({ type: 'llm_stream_delta', data: { delta: 'partial' } }, sid, items);
      items = r.items;
      r = adapter.applyEvent({ type: 'step.end', data: { content: 'final' } }, sid, items);
      items = r.items;

      const ast = items[0] as AssistantConversationItem;
      expect(ast.status).toBe('completed');
      expect(ast.content).toBe('final');
      expect(r.streaming.active).toBe(false);
      expect(r.streaming.content).toBe('');
    });

    it('keeps streamed content when step.end has no explicit content', () => {
      let r = adapter.applyEvent({ type: 'llm_stream_delta', data: { delta: 'streamed' } }, sid, items);
      items = r.items;
      r = adapter.applyEvent({ type: 'step.end', data: {} }, sid, items);
      items = r.items;

      const ast = items[0] as AssistantConversationItem;
      expect(ast.status).toBe('completed');
      expect(ast.content).toBe('streamed');
    });

    it('失败轮（step.end error:true）：部分流出标 error，不冒充 completed', () => {
      let r = adapter.applyEvent({ type: 'llm_stream_delta', data: { delta: 'partial output' } }, sid, items);
      items = r.items;
      r = adapter.applyEvent({ type: 'step.end', data: { content: 'partial output', error: true } }, sid, items);
      items = r.items;

      const ast = items[0] as AssistantConversationItem;
      expect(ast.status).toBe('error');
      expect(ast.content).toBe('partial output');
      // 失败轮不是空响应：不得发 empty response 警告
      expect(
        items.some(
          (i) => i.role === 'system' && (i as SystemConversationItem).message?.includes('empty response'),
        ),
      ).toBe(false);
    });

    it('失败轮无流式气泡时不得伪造 completed 回复', () => {
      const r = adapter.applyEvent({ type: 'step.end', data: { content: 'partial', error: true } }, sid, items);
      items = r.items;

      expect(items.some((i) => i.role === 'assistant')).toBe(false);
      expect(
        items.some(
          (i) => i.role === 'system' && (i as SystemConversationItem).message?.includes('empty response'),
        ),
      ).toBe(false);
    });

    it('ignores empty deltas', () => {
      const r = adapter.applyEvent({ type: 'llm_stream_delta', data: { delta: '' } }, sid, items);
      expect(r.changed).toBe(false);
      expect(r.items).toHaveLength(0);
    });

    it('does not create a second assistant item when step.end is delivered twice with same content', () => {
      // 模拟非流式：无 streaming item，两次 step.end 携带相同 content
      let r = adapter.applyEvent(
        { type: 'step.end', data: { content: 'final answer' } },
        sid,
        items,
      );
      items = r.items;
      expect(items.filter(i => i.role === 'assistant')).toHaveLength(1);

      r = adapter.applyEvent(
        { type: 'step.end', data: { content: 'final answer' } },
        sid,
        items,
      );
      items = r.items;
      expect(items.filter(i => i.role === 'assistant')).toHaveLength(1);
      expect((items[0] as AssistantConversationItem).content).toBe('final answer');
    });

    it('still creates a new assistant item when step.end content differs', () => {
      let r = adapter.applyEvent(
        { type: 'step.end', data: { content: 'first' } },
        sid,
        items,
      );
      items = r.items;
      r = adapter.applyEvent(
        { type: 'step.end', data: { content: 'second' } },
        sid,
        items,
      );
      items = r.items;
      expect(items.filter(i => i.role === 'assistant')).toHaveLength(2);
    });

    it('engine.start resets step.end dedup fingerprint so same content across runs is kept', () => {
      let r = adapter.applyEvent(
        { type: 'step.end', data: { content: 'same reply' } },
        sid,
        items,
      );
      items = r.items;
      expect(items.filter(i => i.role === 'assistant')).toHaveLength(1);

      r = adapter.applyEvent({ type: 'engine.start', data: {} }, sid, items);
      items = r.items;

      r = adapter.applyEvent(
        { type: 'step.end', data: { content: 'same reply' } },
        sid,
        items,
      );
      items = r.items;
      expect(items.filter(i => i.role === 'assistant')).toHaveLength(2);
    });

    it('does not set changed when step.end is a pure duplicate with no streaming state', () => {
      let r = adapter.applyEvent(
        { type: 'step.end', data: { content: 'once' } },
        sid,
        items,
      );
      items = r.items;
      expect(r.changed).toBe(true);

      r = adapter.applyEvent(
        { type: 'step.end', data: { content: 'once' } },
        sid,
        items,
      );
      expect(r.changed).toBe(false);
    });

    it('surfaces empty final turn as system warning (once)', () => {
      let r = adapter.applyEvent(
        { type: 'step.end', data: { content: '', phase: 'final', hasToolCalls: false } },
        sid,
        items,
      );
      items = r.items;
      expect(r.changed).toBe(true);
      const warnings = items.filter(
        i => i.role === 'system' && String((i as { message?: string }).message).includes('empty response'),
      );
      expect(warnings).toHaveLength(1);

      // 重放同一空 step.end 不得再写一条
      r = adapter.applyEvent(
        { type: 'step.end', data: { content: '', phase: 'final', hasToolCalls: false } },
        sid,
        items,
      );
      const again = r.items.filter(
        i => i.role === 'system' && String((i as { message?: string }).message).includes('empty response'),
      );
      expect(again).toHaveLength(1);
    });

    it('does not warn on empty pre_tools turn (tool calls pending)', () => {
      const r = adapter.applyEvent(
        { type: 'step.end', data: { content: '', phase: 'pre_tools', hasToolCalls: true } },
        sid,
        items,
      );
      const warnings = r.items.filter(
        i => i.role === 'system' && String((i as { message?: string }).message).includes('empty response'),
      );
      expect(warnings).toHaveLength(0);
    });

    it('empty-response warning is per-session, not adapter-global', () => {
      const s1 = 'sess-a';
      const s2 = 'sess-b';
      adapter.applyEvent(
        { type: 'step.end', data: { content: '', phase: 'final', hasToolCalls: false } },
        s1,
        [],
      );
      const r2 = adapter.applyEvent(
        { type: 'step.end', data: { content: '', phase: 'final', hasToolCalls: false } },
        s2,
        [],
      );
      const warnings = r2.items.filter(
        i => i.role === 'system' && String((i as { message?: string }).message).includes('empty response'),
      );
      expect(warnings).toHaveLength(1);
    });
  });

  // ──────────────────────────────────
  // applyEvent — tool lifecycle
  // ──────────────────────────────────

  describe('applyEvent — tools', () => {
    it('creates tool item on tool.exec.start', () => {
      const event: AgentEventEnvelope = {
        type: 'tool.exec.start',
        data: { toolCallId: 'tc1', toolName: 'search' },
      };
      const r = adapter.applyEvent(event, sid, items);

      expect(r.changed).toBe(true);
      const tool = r.items[0] as ToolConversationItem;
      expect(tool.role).toBe('tool');
      expect(tool.toolName).toBe('search');
      expect(tool.toolCallId).toBe('tc1');
      expect(tool.status).toBe('running');
      expect(r.toolIndex['tc1']).toBeDefined();
    });

    it('does not create duplicate tool item for same toolCallId', () => {
      // 第一次 start
      let r = adapter.applyEvent(
        { type: 'tool.exec.start', data: { toolCallId: 'tc1', toolName: 'search' } },
        sid,
        items,
      );
      items = r.items;
      expect(items.filter(i => i.role === 'tool')).toHaveLength(1);

      // 同 toolCallId 再次 start（事件重放 / 历史已有条目）
      r = adapter.applyEvent(
        { type: 'tool.exec.start', data: { toolCallId: 'tc1', toolName: 'search' } },
        sid,
        items,
      );
      items = r.items;
      expect(items.filter(i => i.role === 'tool')).toHaveLength(1);

      // end 应更新同一条目
      r = adapter.applyEvent(
        { type: 'tool.exec.end', data: { toolCallId: 'tc1', result: 'ok' } },
        sid,
        items,
      );
      const tools = r.items.filter(i => i.role === 'tool') as ToolConversationItem[];
      expect(tools).toHaveLength(1);
      expect(tools[0].status).toBe('success');
    });

    it('updates tool to success on tool.exec.end', () => {
      let r = adapter.applyEvent(
        { type: 'tool.exec.start', data: { toolCallId: 'tc1', toolName: 'search' } },
        sid,
        items,
      );
      items = r.items;
      r = adapter.applyEvent(
        { type: 'tool.exec.end', data: { toolCallId: 'tc1', result: 'ok' } },
        sid,
        items,
      );

      const tool = r.items[0] as ToolConversationItem;
      expect(tool.status).toBe('success');
      expect(tool.result).toBe('ok');
    });

    it('updates tool to error on tool.exec.end with isError', () => {
      let r = adapter.applyEvent(
        { type: 'tool.exec.start', data: { toolCallId: 'tc1', toolName: 'fetch' } },
        sid,
        items,
      );
      items = r.items;
      r = adapter.applyEvent(
        { type: 'tool.exec.end', data: { toolCallId: 'tc1', isError: true, result: 'timeout' } },
        sid,
        items,
      );

      const tool = r.items[0] as ToolConversationItem;
      expect(tool.status).toBe('error');
      expect(tool.error).toBe('timeout');
    });

    it('falls back to searching items by toolCallId when toolIndex is empty', () => {
      let r = adapter.applyEvent(
        { type: 'tool.exec.start', data: { toolCallId: 'tc1', toolName: 'search' } },
        sid,
        items,
      );
      items = r.items;

      // 模拟 session 切换后 toolIndex 被清空，但 items 仍在
      adapter.reset();

      r = adapter.applyEvent(
        { type: 'tool.exec.end', data: { toolCallId: 'tc1', result: 'found' } },
        sid,
        items,
      );

      const tool = r.items[0] as ToolConversationItem;
      expect(tool.status).toBe('success');
      expect(tool.result).toBe('found');
    });

    it('getState/restoreState preserves toolIndex across session switch', () => {
      let r = adapter.applyEvent(
        { type: 'tool.exec.start', data: { toolCallId: 'tc1', toolName: 'search' } },
        sid,
        items,
      );
      items = r.items;

      const snapshot = adapter.getState();
      expect(snapshot.toolIndex['tc1']).toBeDefined();

      adapter.reset();
      expect(adapter.getState().toolIndex).toEqual({});

      adapter.restoreState(snapshot);
      r = adapter.applyEvent(
        { type: 'tool.exec.end', data: { toolCallId: 'tc1', result: 'ok' } },
        sid,
        items,
      );

      const tool = r.items[0] as ToolConversationItem;
      expect(tool.status).toBe('success');
    });

    it('links tool calls to assistant item', () => {
      // First create a streaming assistant
      let r = adapter.applyEvent({ type: 'llm_stream_delta', data: { delta: '...' } }, sid, items);
      items = r.items;
      const assistantId = items[0].id;

      // Then start a tool
      r = adapter.applyEvent(
        { type: 'tool.exec.start', data: { toolCallId: 'tc1', toolName: 'run' } },
        sid,
        items,
      );
      items = r.items;

      const ast = items.find((i) => i.id === assistantId) as AssistantConversationItem;
      expect(ast.toolCalls).toContain('tc1');
    });
  });

  // ──────────────────────────────────
  // applyEvent — system notices
  // ──────────────────────────────────

  describe('applyEvent — system notices', () => {
    it('creates aborted notice', () => {
      const r = adapter.applyEvent({ type: 'aborted' }, sid, items);
      const sys = r.items.find((i) => i.role === 'system') as SystemConversationItem;
      expect(sys).toBeDefined();
      expect(sys.kind).toBe('aborted');
    });

    it('creates error notice on engine.error（app 口径：通用通道不冒充模型服务错误）', () => {
      const r = adapter.applyEvent(
        { type: 'engine.error', data: { error: 'something broke' } },
        sid,
        items,
      );
      const sys = r.items.find((i) => i.role === 'system') as SystemConversationItem;
      expect(sys).toBeDefined();
      expect(sys.kind).toBe('error');
      // M7：engine.error 是 Run 终态通用通道 → app 文案，不甩 raw 也不套 provider 文案
      expect(sys.message).toContain('操作失败');
      expect(sys.message).not.toContain('模型服务');
      expect(sys.message).not.toContain('something broke');
    });

    it('creates error notice on model.call.error（provider 口径人话化）', () => {
      const r = adapter.applyEvent(
        { type: 'model.call.error', data: { error: 'something broke' } },
        sid,
        items,
      );
      const sys = r.items.find((i) => i.role === 'system') as SystemConversationItem;
      expect(sys.kind).toBe('error');
      // MINOR-6：system 消息是人话（provider server 兜底文案），不甩 raw
      expect(sys.message).toContain('模型服务出错了');
      expect(sys.message).toContain('诊断 ID'); // support 档兑现诊断 ID 承诺（评审 M5）
      expect(sys.message).not.toContain('something broke');
    });

    it('marks streaming assistant as error on engine.error', () => {
      let r = adapter.applyEvent({ type: 'llm_stream_delta', data: { delta: '...' } }, sid, items);
      items = r.items;
      r = adapter.applyEvent({ type: 'engine.error', data: { error: 'fail' } }, sid, items);

      const ast = r.items.find((i) => i.role === 'assistant') as AssistantConversationItem;
      expect(ast.status).toBe('error');
    });

    it('creates blocked notice（审计语人话化，reason 附注保留可诊断性）', () => {
      const r = adapter.applyEvent(
        { type: 'security.blocked', data: { reason: 'unsafe content' } },
        sid,
        items,
      );
      const sys = r.items.find((i) => i.role === 'system') as SystemConversationItem;
      expect(sys.kind).toBe('blocked');
      expect(sys.message).toContain('已拦截');
      expect(sys.message).toContain('unsafe content');
    });

    it('creates gated notice for model output block（轻提示，类型附注、不回带命中文本）', () => {
      const r = adapter.applyEvent(
        {
          type: 'security.model_output.gated',
          data: { action: 'block', types: ['prompt_leak'], count: 1, strike: 2, strikeLimit: 3 },
        },
        sid,
        items,
      );
      const sys = r.items.find((i) => i.role === 'system') as SystemConversationItem;
      expect(sys.kind).toBe('blocked');
      expect(sys.message).toContain('已拦截');
      expect(sys.message).toContain('prompt_leak');
      expect(sys.message).toContain('2/3');
    });

    it('gated redact → warning notice；gated audit → warning 仅记录', () => {
      let r = adapter.applyEvent(
        { type: 'security.model_output.gated', data: { action: 'redact', types: ['sensitive_data'], count: 1 } },
        sid,
        items,
      );
      let sys = r.items.find((i) => i.role === 'system') as SystemConversationItem;
      expect(sys.kind).toBe('warning');
      expect(sys.message).toContain('已掩码');

      items = r.items;
      r = adapter.applyEvent(
        { type: 'security.model_output.gated', data: { action: 'pass', types: ['sensitive_data'], count: 1 } },
        sid,
        items,
      );
      sys = [...r.items].reverse().find((i) => i.role === 'system') as SystemConversationItem;
      expect(sys.message).toContain('审计');
    });

    it('gated terminal → error 级提示（熔断中止说明）', () => {
      const r = adapter.applyEvent(
        {
          type: 'security.model_output.gated',
          data: { action: 'block', types: ['prompt_leak'], count: 3, strike: 3, strikeLimit: 3, terminal: true },
        },
        sid,
        items,
      );
      const sys = r.items.find((i) => i.role === 'system') as SystemConversationItem;
      expect(sys.kind).toBe('error');
      expect(sys.message).toContain('熔断');
      expect(sys.message).toContain('任务已中止');
    });

    it('creates tools_changed notice with delta', () => {
      const r = adapter.applyEvent(
        {
          type: 'client_tools.changed',
          data: { toolNames: ['note_form', 'photo_capture'], addedNames: ['photo_capture'], removedNames: ['html_ui'] },
        },
        sid,
        items,
      );
      const sys = r.items.find((i) => i.role === 'system') as SystemConversationItem;
      expect(sys).toBeDefined();
      expect(sys.kind).toBe('tools_changed');
      expect(sys.message).toContain('+photo_capture');
      expect(sys.message).toContain('−html_ui');
    });

    it('creates tools_changed notice listing tools when no delta', () => {
      const r = adapter.applyEvent(
        { type: 'client_tools.changed', data: { toolNames: ['note_form'] } },
        sid,
        items,
      );
      const sys = r.items.find((i) => i.role === 'system') as SystemConversationItem;
      expect(sys.kind).toBe('tools_changed');
      expect(sys.message).toContain('note_form');
    });

    it('creates truncated notice', () => {
      const r = adapter.applyEvent(
        { type: 'context.truncated', data: { from: 100, to: 50 } },
        sid,
        items,
      );
      const sys = r.items.find((i) => i.role === 'system') as SystemConversationItem;
      expect(sys.kind).toBe('truncated');
      expect(sys.message).toContain('100');
      expect(sys.message).toContain('50');
    });

    it('creates retry notice', () => {
      const r = adapter.applyEvent({ type: 'empty_response_retry' }, sid, items);
      const sys = r.items.find((i) => i.role === 'system') as SystemConversationItem;
      expect(sys.kind).toBe('retry');
    });

    it('creates warning on budget.exceeded', () => {
      const r = adapter.applyEvent(
        { type: 'budget.exceeded', data: { status: 'exceeded' } },
        sid,
        items,
      );
      const sys = r.items.find((i) => i.role === 'system') as SystemConversationItem;
      expect(sys.kind).toBe('warning');
      expect(sys.message).toContain('exceeded');
    });
  });

  // ──────────────────────────────────
  // injectUserMessage
  // ──────────────────────────────────

  describe('injectUserMessage', () => {
    it('adds a user item', () => {
      const result = adapter.injectUserMessage('hello', sid, items);
      expect(result).toHaveLength(1);
      expect(result[0].role).toBe('user');
      expect((result[0] as UserConversationItem).content).toBe('hello');
      expect(result[0].source).toBe('runtime');
    });

    it('preserves existing items', () => {
      items = adapter.injectUserMessage('first', sid, items);
      items = adapter.injectUserMessage('second', sid, items);
      expect(items).toHaveLength(2);
    });
  });

  // ──────────────────────────────────
  // reset
  // ──────────────────────────────────

  describe('reset', () => {
    it('clears internal state', () => {
      // Build up some state
      let r = adapter.applyEvent({ type: 'llm_stream_delta', data: { delta: '...' } }, sid, []);
      r = adapter.applyEvent(
        { type: 'tool.exec.start', data: { toolCallId: 'tc1', toolName: 'x' } },
        sid,
        r.items,
      );

      adapter.reset();

      // After reset, new events should create fresh items
      r = adapter.applyEvent({ type: 'llm_stream_delta', data: { delta: 'new' } }, sid, []);
      expect(r.items).toHaveLength(1);
      expect((r.items[0] as AssistantConversationItem).content).toBe('new');
    });
  });

  // ──────────────────────────────────
  // Full conversation flow
  // ──────────────────────────────────

  describe('full conversation flow', () => {
    it('handles user → streaming → tool → step.end sequence', () => {
      // User sends message
      items = adapter.injectUserMessage('search something', sid, items);
      expect(items).toHaveLength(1);

      // Assistant starts streaming
      let r = adapter.applyEvent({ type: 'llm_stream_delta', data: { delta: 'Let me...' } }, sid, items);
      items = r.items;
      expect(items).toHaveLength(2);

      // Tool starts
      r = adapter.applyEvent(
        { type: 'tool.exec.start', data: { toolCallId: 'tc1', toolName: 'search' } },
        sid,
        items,
      );
      items = r.items;
      expect(items).toHaveLength(3);

      // Tool finishes
      r = adapter.applyEvent(
        { type: 'tool.exec.end', data: { toolCallId: 'tc1', result: 'found it' } },
        sid,
        items,
      );
      items = r.items;
      const tool = items.find((i) => i.role === 'tool') as ToolConversationItem;
      expect(tool.status).toBe('success');

      // Turn ends
      r = adapter.applyEvent(
        { type: 'step.end', data: { content: 'Here is what I found' } },
        sid,
        items,
      );
      items = r.items;
      const ast = items.find((i) => i.role === 'assistant') as AssistantConversationItem;
      expect(ast.status).toBe('completed');
      expect(ast.content).toBe('Here is what I found');

      // Final state: user + assistant + tool
      expect(items).toHaveLength(3);
      expect(roleItems(items, 'user')).toHaveLength(1);
      expect(roleItems(items, 'assistant')).toHaveLength(1);
      expect(roleItems(items, 'tool')).toHaveLength(1);
    });

    it('handles aborted mid-stream（碎片标 aborted，不冒充 completed/error）', () => {
      let r = adapter.applyEvent({ type: 'llm_stream_delta', data: { delta: 'partial' } }, sid, items);
      items = r.items;
      r = adapter.applyEvent({ type: 'aborted' }, sid, items);
      items = r.items;

      const ast = items.find((i) => i.role === 'assistant') as AssistantConversationItem;
      expect(ast.status).toBe('aborted');

      const sys = items.find((i) => i.role === 'system') as SystemConversationItem;
      expect(sys.kind).toBe('aborted');
      expect(r.streaming.active).toBe(false);
    });

    it('handles error mid-stream', () => {
      let r = adapter.applyEvent({ type: 'llm_stream_delta', data: { delta: '...' } }, sid, items);
      items = r.items;
      r = adapter.applyEvent(
        { type: 'model.call.error', data: { error: 'rate limited' } },
        sid,
        items,
      );
      items = r.items;

      const ast = items.find((i) => i.role === 'assistant') as AssistantConversationItem;
      expect(ast.status).toBe('error');
      expect(ast.error).toBe('rate limited');

      const sys = items.find((i) => i.role === 'system') as SystemConversationItem;
      expect(sys.kind).toBe('error');
    });

    it('all items have stable unique IDs', () => {
      items = adapter.injectUserMessage('q', sid, items);
      let r = adapter.applyEvent({ type: 'llm_stream_delta', data: { delta: 'a' } }, sid, items);
      items = r.items;
      r = adapter.applyEvent(
        { type: 'tool.exec.start', data: { toolCallId: 'tc1', toolName: 'x' } },
        sid,
        items,
      );
      items = r.items;

      const ids = items.map((i) => i.id);
      expect(new Set(ids).size).toBe(ids.length);
    });
  });
});

describe('ConversationAdapter 重放幂等（hydration 缓冲事件重放）', () => {
  const sid = 'replay-sid';

  it('history 已含同文 assistant 时，重放流式 delta + step.end 不产生重复气泡', () => {
    const history = ConversationAdapter.buildHistoryItems(
      [
        { role: 'user', content: 'q', timestamp: 100 },
        { role: 'assistant', content: 'answer', timestamp: 200 },
      ] as MessageRecord[],
      sid,
    );
    const adapter = new ConversationAdapter();
    let items = history;
    let r = adapter.applyEvent(
      { type: 'llm_stream_delta', timestamp: 210, data: { delta: 'ans' } },
      sid,
      items,
    );
    items = r.items;
    r = adapter.applyEvent(
      { type: 'step.end', timestamp: 220, data: { content: 'answer', phase: 'final' } },
      sid,
      items,
    );
    items = r.items;
    const assistants = items.filter((i) => i.role === 'assistant');
    expect(assistants).toHaveLength(1);
    expect((assistants[0] as AssistantConversationItem).content).toBe('answer');
  });

  it('非流式重放 step.end：不因历史 tail 同文而重复追加', () => {
    const history = ConversationAdapter.buildHistoryItems(
      [
        { role: 'user', content: 'q', timestamp: 100 },
        { role: 'assistant', content: 'answer', timestamp: 200 },
      ] as MessageRecord[],
      sid,
    );
    const adapter = new ConversationAdapter();
    const r = adapter.applyEvent(
      { type: 'step.end', timestamp: 220, data: { content: 'answer', phase: 'final' } },
      sid,
      history,
    );
    expect(r.items.filter((i) => i.role === 'assistant')).toHaveLength(1);
  });
});

describe('ConversationAdapter reasoning channel', () => {
  const sid = 'reason-sid';

  it('accumulates llm_thinking_delta into reasoning, not content', () => {
    const adapter = new ConversationAdapter();
    let items: ConversationItem[] = [];
    items = adapter.injectUserMessage('q', sid, items);
    let r = adapter.applyEvent({ type: 'llm_thinking_delta', data: { delta: '思考第一段' } }, sid, items);
    items = r.items;
    r = adapter.applyEvent({ type: 'llm_stream_delta', data: { delta: '部分回复' } }, sid, items);
    items = r.items;
    r = adapter.applyEvent({ type: 'step.end', data: { content: '最终回复', phase: 'final' } }, sid, items);
    items = r.items;

    const ast = items.find((i) => i.role === 'assistant') as AssistantConversationItem;
    expect(ast.content).toBe('最终回复');
    expect(ast.reasoning).toBe('思考第一段');
  });

  it('buildHistoryItems maps metadata.reasoning onto assistant items', () => {
    const msgs: MessageRecord[] = [
      {
        role: 'assistant',
        content: '这是一段回答',
        timestamp: 1000,
        metadata: { reasoning: '合规的思考过程' },
      } as MessageRecord,
    ];
    const result = ConversationAdapter.buildHistoryItems(msgs, sid);
    const ast = result[0] as AssistantConversationItem;
    expect(ast.content).toBe('这是一段回答');
    expect(ast.reasoning).toBe('合规的思考过程');
  });
});

describe('ConversationAdapter tool purpose', () => {
  const sid = 'purpose-sid';

  it('history maps toolResults.purpose and falls back to assistant toolCalls.arguments.purpose', () => {
    const msgs = [
      {
        role: 'assistant',
        content: '',
        timestamp: 1000,
        toolCalls: [
          { id: 'tc1', name: 'file_read', arguments: { purpose: '查看目标文件', path: 'a.json' } },
        ],
      },
      {
        role: 'tool',
        content: '',
        timestamp: 1001,
        toolResults: [
          { toolCallId: 'tc2', name: 'file_write', result: 'ok', purpose: '写入修改内容' },
          { toolCallId: 'tc1', name: 'file_read', result: '{}' },
        ],
      },
    ] as any[];
    const result = ConversationAdapter.buildHistoryItems(msgs, sid);
    const tools = result.filter((i) => i.role === 'tool') as ToolConversationItem[];
    expect(tools).toHaveLength(2);
    const byId = Object.fromEntries(tools.map((t) => [t.toolCallId, t]));
    expect(byId.tc2.purpose).toBe('写入修改内容');
    expect(byId.tc1.purpose).toBe('查看目标文件');
  });
});

// ──────────────────────────────────
// 中止语义（用户主动停止 ≠ 错误）
// ──────────────────────────────────

describe('ConversationAdapter 中止语义', () => {
  const sid = 'abort-session';

  function ev(type: string, data?: Record<string, unknown>): AgentEventEnvelope {
    return { type, timestamp: Date.now(), data: data ?? {} } as AgentEventEnvelope;
  }

  function run(
    adapter: ConversationAdapter,
    events: Array<{ type: string; data?: Record<string, unknown> }>,
  ): ConversationItem[] {
    let items: ConversationItem[] = [];
    for (const e of events) {
      const result = adapter.applyEvent(ev(e.type, e.data), sid, items);
      items = result.items;
    }
    return items;
  }

  function assistants(items: ConversationItem[]): AssistantConversationItem[] {
    return items.filter((i) => i.role === 'assistant') as AssistantConversationItem[];
  }

  function abortNotices(items: ConversationItem[]): SystemConversationItem[] {
    return items.filter(
      (i) => i.role === 'system' && (i as SystemConversationItem).kind === 'aborted',
    ) as SystemConversationItem[];
  }

  it('step.end(error) 先到、中止信号后到 → 碎片翻成 aborted（不是 error）', () => {
    const adapter = new ConversationAdapter();
    const items = run(adapter, [
      { type: 'engine.start' },
      { type: 'llm_thinking_delta', data: { delta: '正在想…' } },
      { type: 'step.end', data: { error: true, content: '', hasToolCalls: false, phase: 'final' } },
      { type: 'engine.end', data: { reason: 'aborted' } },
    ]);
    const a = assistants(items);
    expect(a).toHaveLength(1);
    expect(a[0].status).toBe('aborted');
    expect(abortNotices(items)).toHaveLength(1);
  });

  it('aborted 事件直接收尾（无 step.end）→ 碎片标 aborted；重复信号只加一条通知', () => {
    const adapter = new ConversationAdapter();
    const items = run(adapter, [
      { type: 'engine.start' },
      { type: 'llm_stream_delta', data: { delta: '部分流出' } },
      { type: 'aborted' },
      { type: 'aborted' },
    ]);
    const a = assistants(items);
    expect(a).toHaveLength(1);
    expect(a[0].status).toBe('aborted');
    expect(abortNotices(items)).toHaveLength(1);
  });

  it('正常收尾仍标 completed（中止语义不污染正常轮）', () => {
    const adapter = new ConversationAdapter();
    const items = run(adapter, [
      { type: 'engine.start' },
      { type: 'llm_stream_delta', data: { delta: '答案' } },
      { type: 'step.end', data: { error: false, content: '答案', hasToolCalls: false, phase: 'final' } },
      { type: 'engine.end', data: { reason: 'completed' } },
    ]);
    const a = assistants(items);
    expect(a).toHaveLength(1);
    expect(a[0].status).toBe('completed');
    expect(abortNotices(items)).toHaveLength(0);
  });

  it('中止只作用于本次 run 的碎片：此前已完成轮保持 completed', () => {
    const adapter = new ConversationAdapter();
    const items = run(adapter, [
      // run 1：正常完成
      { type: 'engine.start' },
      { type: 'llm_stream_delta', data: { delta: '第一轮答案' } },
      { type: 'step.end', data: { error: false, content: '第一轮答案', hasToolCalls: false, phase: 'final' } },
      { type: 'engine.end', data: { reason: 'completed' } },
      // run 2：流式碎片被中止
      { type: 'engine.start' },
      { type: 'llm_stream_delta', data: { delta: '碎片' } },
      { type: 'engine.end', data: { reason: 'aborted' } },
    ]);
    const a = assistants(items);
    expect(a).toHaveLength(2);
    expect(a[0].status).toBe('completed');
    expect(a[1].status).toBe('aborted');
  });
});
