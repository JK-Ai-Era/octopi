/**
 * stream-guard 回放测试 — 2026-12 网关抽取器事故的引擎侧兜底验收（v2 语义）
 *
 * 背景（根因已帧级钉死，见 workspace 排查文档「十、根因实锤」）：
 * xiaomimimo（token-plan-cn / api）与 volcengine ark 网关对流（含 thinking）
 * 跑工具调用抽取器——流中出现工具调用形状文本即被改道成伪 tool_use 块。
 *
 * v2 语义（回灌撤销后）：拦截产物**绝不写入 content/reasoning**（碎片不是模型
 * 原文，回灌即伪造；且同形文本会被模型模仿），只做结构化留痕（done.intercepted /
 * response.intercepted → 消息 metadata），纠错续跑归 reliability；形态干净的错名
 * 坏参照常派发，由工具层纠错通道自愈（用户回归：read≠file_file 曾被回灌正文断任务）。
 *
 * 测试策略：按事故帧结构重建 SSE mock（不复制毒样本原文，防泄漏 + 防再触发），
 * 断言「碎片拦截留痕不伪造正文 + 干净错名派发纠错 + 真调用照常 + 对照组零误伤」。
 */
import { describe, it, expect } from 'vitest';
import { AnthropicProvider } from '@octopi-agent/engine/integration/providers/anthropic.js';
import { OpenAIProvider } from '@octopi-agent/engine/integration/providers/openai.js';
import { OpenAICompatProvider, parseOpenAICompatOptions } from '@octopi-agent/engine/integration/providers/openai-compat-provider.js';
import type { LLMStreamChunk, LLMToolDefinition } from '@octopi-agent/core/interfaces/model-provider.js';
import {
  judgeToolCall,
  recordSeamHit,
  registeredToolNames,
} from '@octopi-agent/engine/integration/providers/stream-guard.js';
import type { VendorSeamHit } from '@octopi-agent/engine/integration/providers/stream-guard.js';

/** SSE 流 mock：按帧序列产出（模拟网关毒帧形态） */
function sseResponse(frames: string[]): Response {
  const encoder = new TextEncoder();
  let i = 0;
  const body = new ReadableStream<Uint8Array>({
    pull(controller) {
      if (i < frames.length) {
        controller.enqueue(encoder.encode(frames[i++]));
      } else {
        controller.close();
      }
    },
  });
  return new Response(body, { status: 200, headers: { 'content-type': 'text/event-stream' } });
}

/** 收集整条流 */
async function drain(gen: AsyncGenerator<LLMStreamChunk>): Promise<LLMStreamChunk[]> {
  const out: LLMStreamChunk[] = [];
  for await (const c of gen) out.push(c);
  return out;
}

/** 注册的工具清单（模拟真实请求） */
const TOOLS: LLMToolDefinition[] = [
  { type: 'function', function: { name: 'file_edit', description: 'Edit a file', parameters: { type: 'object' } } },
];
const OTHER_TOOLS: LLMToolDefinition[] = [
  { type: 'function', function: { name: 'other_tool', description: '', parameters: { type: 'object' } } },
];

const anthropicFrame = (obj: Record<string, unknown>) =>
  `event: ${obj.type}\ndata: ${JSON.stringify(obj)}\n\n`;

describe('stream-guard — anthropic 面伪 tool_use 分流', () => {
  function makeProvider() {
    return new AnthropicProvider({
      name: 'anthropic',
      apiKey: 'k',
      baseUrl: 'https://example.invalid',
      models: [{ name: 'm', maxOutputTokens: 100 }],
      defaultModel: 'm',
    });
  }

  it('thinking 中被撕出但形态干净的伪块（name=edit+合法 JSON+有 id，事故 case 1）：走派发纠错通道（已知 give-up），不伪造 reasoning', async () => {
    // 事故形态重建：thinking 块中途插入伪 tool_use（name=edit 是被引用文本里的标签名，
    // 注册名是 file_edit；input 是引用文本的参数原文），之后 thinking 又出现。
    // 形态干净（标识符名+id 齐+合法 JSON）与「模型错名真调用」同形——判据不可分，
    // 分流归 dispatch：由工具层 `Tool "edit" not found. Did you mean "file_edit"?` 纠错。
    const frames = [
      anthropicFrame({ type: 'message_start', message: { id: 'm1' } }),
      anthropicFrame({ type: 'content_block_start', index: 0, content_block: { type: 'thinking' } }),
      anthropicFrame({ type: 'content_block_delta', index: 0, delta: { type: 'thinking_delta', thinking: 'Let me quote the XML form: ' } }),
      anthropicFrame({ type: 'content_block_stop', index: 0 }),
      anthropicFrame({ type: 'content_block_start', index: 1, content_block: { type: 'tool_use', id: 'call_abc', name: 'edit', input: {} } }),
      anthropicFrame({ type: 'content_block_delta', index: 1, delta: { type: 'input_json_delta', partial_json: '{"new_text": "hello"}' } }),
      anthropicFrame({ type: 'content_block_stop', index: 1 }),
      anthropicFrame({ type: 'content_block_start', index: 2, content_block: { type: 'thinking' } }),
      anthropicFrame({ type: 'content_block_delta', index: 2, delta: { type: 'thinking_delta', thinking: ' ...as I was saying.' } }),
      anthropicFrame({ type: 'content_block_stop', index: 2 }),
      anthropicFrame({ type: 'message_delta', delta: { stop_reason: 'tool_use' } }),
      anthropicFrame({ type: 'message_stop' }),
    ];
    const p = makeProvider();
    (p as unknown as { fetch: unknown }).fetch = (async () => sseResponse(frames)) as typeof fetch;

    const chunks = await drain(p.stream({ messages: [{ role: 'user', content: 'hi' } as never], tools: TOOLS }));

    // 形态干净 → 派发（工具层纠错回传，模型可自愈）
    const toolCalls = chunks.filter((c) => c.type === 'tool_call');
    expect(toolCalls).toHaveLength(1);
    expect(toolCalls[0].toolCall?.name).toBe('edit');
    // thinking 原文两侧都在，且**不回灌**任何伪造碎片（new_text 是伪块参数，不是思考）
    const reasoning = chunks.filter((c) => c.type === 'reasoning').map((c) => c.content ?? '').join('');
    expect(reasoning).toContain('Let me quote the XML form');
    expect(reasoning).toContain('as I was saying');
    expect(reasoning).not.toContain('new_text');
    // content 通道干净
    expect(chunks.filter((c) => c.type === 'content')).toHaveLength(0);
    // 有派发调用 → finishReason 保持 tool_calls，无拦截留痕
    const done = chunks.at(-1);
    expect(done?.type).toBe('done');
    expect(done?.finishReason).toBe('tool_calls');
    expect(done?.intercepted).toBeUndefined();
  });

  it('thinking 中撕出的碎片形态伪块（name 含尖括号）：拦截留痕，绝不回 reasoning/content（通道不伪造）', async () => {
    const frames = [
      anthropicFrame({ type: 'message_start', message: { id: 'm1' } }),
      anthropicFrame({ type: 'content_block_start', index: 0, content_block: { type: 'thinking' } }),
      anthropicFrame({ type: 'content_block_delta', index: 0, delta: { type: 'thinking_delta', thinking: 'Let me quote the XML form: ' } }),
      anthropicFrame({ type: 'content_block_stop', index: 0 }),
      anthropicFrame({ type: 'content_block_start', index: 1, content_block: { type: 'tool_use', id: 'call_abc', name: '<function=edit>', input: {} } }),
      anthropicFrame({ type: 'content_block_delta', index: 1, delta: { type: 'input_json_delta', partial_json: '{"new_text": "hello"}' } }),
      anthropicFrame({ type: 'content_block_stop', index: 1 }),
      anthropicFrame({ type: 'content_block_start', index: 2, content_block: { type: 'thinking' } }),
      anthropicFrame({ type: 'content_block_delta', index: 2, delta: { type: 'thinking_delta', thinking: ' ...as I was saying.' } }),
      anthropicFrame({ type: 'content_block_stop', index: 2 }),
      anthropicFrame({ type: 'message_delta', delta: { stop_reason: 'tool_use' } }),
      anthropicFrame({ type: 'message_stop' }),
    ];
    const p = makeProvider();
    (p as unknown as { fetch: unknown }).fetch = (async () => sseResponse(frames)) as typeof fetch;

    const chunks = await drain(p.stream({ messages: [{ role: 'user', content: 'hi' } as never], tools: TOOLS }));

    // 碎片形态 → 拦截不派发
    expect(chunks.filter((c) => c.type === 'tool_call')).toHaveLength(0);
    // 通道零伪造：reasoning 只有原思考、content 空
    const reasoning = chunks.filter((c) => c.type === 'reasoning').map((c) => c.content ?? '').join('');
    expect(reasoning).toContain('Let me quote the XML form');
    expect(reasoning).toContain('as I was saying');
    expect(reasoning).not.toContain('function=edit');
    expect(reasoning).not.toContain('new_text');
    expect(chunks.filter((c) => c.type === 'content')).toHaveLength(0);
    // 结构化留痕：done.intercepted 携带原文碎片（可追回）
    const done = chunks.at(-1);
    expect(done?.type).toBe('done');
    expect(done?.intercepted).toHaveLength(1);
    expect(done?.intercepted?.[0].name).toBe('<function=edit>');
    expect(done?.intercepted?.[0].argumentsJson).toContain('new_text');
    expect(done?.intercepted?.[0].reasons).toContain('malformed-name');
    // M2 归一：stop_reason=tool_use 但零派发调用 → finishReason 自洽为 stop
    expect(done?.finishReason).toBe('stop');
  });

  it('m5 回归：id 与 name 双空的 tool_use 块：过守卫拦截留痕，不静默丢弃', async () => {
    const frames = [
      anthropicFrame({ type: 'message_start', message: { id: 'm1' } }),
      anthropicFrame({ type: 'content_block_start', index: 0, content_block: { type: 'tool_use', id: '', name: '', input: {} } }),
      anthropicFrame({ type: 'content_block_stop', index: 0 }),
      anthropicFrame({ type: 'message_delta', delta: { stop_reason: 'tool_use' } }),
      anthropicFrame({ type: 'message_stop' }),
    ];
    const p = makeProvider();
    (p as unknown as { fetch: unknown }).fetch = (async () => sseResponse(frames)) as typeof fetch;

    const chunks = await drain(p.stream({ messages: [{ role: 'user', content: 'hi' } as never], tools: TOOLS }));

    // 空块也走守卫（isToolBlock 标志，非真值判断）：拦截留痕而非静默丢弃
    expect(chunks.filter((c) => c.type === 'tool_call')).toHaveLength(0);
    const done = chunks.at(-1);
    expect(done?.intercepted).toHaveLength(1);
    expect(done?.intercepted?.[0].reasons).toContain('malformed-name');
    expect(done?.intercepted?.[0].reasons).toContain('missing-id');
    expect(done?.finishReason).toBe('stop');
  });

  it('真 tool_use（name 在注册清单、id 齐、参数合法 JSON）：照常派发不误伤', async () => {
    const frames = [
      anthropicFrame({ type: 'message_start', message: { id: 'm1' } }),
      anthropicFrame({ type: 'content_block_start', index: 0, content_block: { type: 'text' } }),
      anthropicFrame({ type: 'content_block_delta', index: 0, delta: { type: 'text_delta', text: 'calling tool' } }),
      anthropicFrame({ type: 'content_block_stop', index: 0 }),
      anthropicFrame({ type: 'content_block_start', index: 1, content_block: { type: 'tool_use', id: 'toolu_01', name: 'file_edit', input: {} } }),
      anthropicFrame({ type: 'content_block_delta', index: 1, delta: { type: 'input_json_delta', partial_json: '{"path": "/tmp/a", "old_text": "x", "new_text": "y"}' } }),
      anthropicFrame({ type: 'content_block_stop', index: 1 }),
      anthropicFrame({ type: 'message_delta', delta: { stop_reason: 'tool_use' } }),
      anthropicFrame({ type: 'message_stop' }),
    ];
    const p = makeProvider();
    (p as unknown as { fetch: unknown }).fetch = (async () => sseResponse(frames)) as typeof fetch;

    const chunks = await drain(p.stream({ messages: [{ role: 'user', content: 'hi' } as never], tools: TOOLS }));

    const toolCalls = chunks.filter((c) => c.type === 'tool_call');
    expect(toolCalls).toHaveLength(1);
    expect(toolCalls[0].toolCall?.name).toBe('file_edit');
    expect(toolCalls[0].toolCall?.id).toBe('toolu_01');
    expect(JSON.parse(toolCalls[0].toolCall?.arguments ?? '')).toMatchObject({ path: '/tmp/a' });
    // 无任何伪造正文
    expect(chunks.filter((c) => c.type === 'content')).toHaveLength(1); // 只有正文那段
    expect(chunks.at(-1)?.intercepted).toBeUndefined();
  });

  it('deepseek 对照形态（thinking→text 干净流）：零拦截零伪造', async () => {
    const frames = [
      anthropicFrame({ type: 'message_start', message: { id: 'm1' } }),
      anthropicFrame({ type: 'content_block_start', index: 0, content_block: { type: 'thinking' } }),
      anthropicFrame({ type: 'content_block_delta', index: 0, delta: { type: 'thinking_delta', thinking: 'thinking about formats' } }),
      anthropicFrame({ type: 'content_block_stop', index: 0 }),
      anthropicFrame({ type: 'content_block_start', index: 1, content_block: { type: 'text' } }),
      anthropicFrame({ type: 'content_block_delta', index: 1, delta: { type: 'text_delta', text: 'the JSON form and the XML form are both text shapes.' } }),
      anthropicFrame({ type: 'content_block_stop', index: 1 }),
      anthropicFrame({ type: 'message_delta', delta: { stop_reason: 'end_turn' } }),
      anthropicFrame({ type: 'message_stop' }),
    ];
    const p = makeProvider();
    (p as unknown as { fetch: unknown }).fetch = (async () => sseResponse(frames)) as typeof fetch;

    const chunks = await drain(p.stream({ messages: [{ role: 'user', content: 'hi' } as never], tools: TOOLS }));

    expect(chunks.filter((c) => c.type === 'tool_call')).toHaveLength(0);
    // 正文原样输出（零拦截）
    expect(chunks.filter((c) => c.type === 'content')).toHaveLength(1);
    expect(chunks.filter((c) => c.type === 'reasoning')).toHaveLength(1);
    expect(chunks.at(-1)?.intercepted).toBeUndefined();
  });

  it('ark 形态：正文碎片 name（含换行例句 + id 空）：全部拦截留痕，正文只保留原文', async () => {
    // 事故形态：正文讲解工具语法的例句被撕成多个伪块，name 是正文碎片、id 空
    const frames = [
      anthropicFrame({ type: 'message_start', message: { id: 'm1' } }),
      anthropicFrame({ type: 'content_block_start', index: 0, content_block: { type: 'text' } }),
      anthropicFrame({ type: 'content_block_delta', index: 0, delta: { type: 'text_delta', text: 'The XML form looks like ' } }),
      anthropicFrame({ type: 'content_block_stop', index: 0 }),
      // 伪块 1：name 是含空格/花括号的 JSON 片段文本，id 空
      anthropicFrame({ type: 'content_block_start', index: 1, content_block: { type: 'tool_use', id: '', name: 'name-and-arguments shape', input: {} } }),
      anthropicFrame({ type: 'content_block_delta', index: 1, delta: { type: 'input_json_delta', partial_json: '{}' } }),
      anthropicFrame({ type: 'content_block_stop', index: 1 }),
      // 伪块 2：name 是带换行的 XML 例句碎片
      anthropicFrame({ type: 'content_block_start', index: 2, content_block: { type: 'tool_use', id: '', name: 'weather\n<city>Beijing</city>', input: {} } }),
      anthropicFrame({ type: 'content_block_delta', index: 2, delta: { type: 'input_json_delta', partial_json: '{}' } }),
      anthropicFrame({ type: 'content_block_stop', index: 2 }),
      anthropicFrame({ type: 'content_block_start', index: 3, content_block: { type: 'text' } }),
      anthropicFrame({ type: 'content_block_delta', index: 3, delta: { type: 'text_delta', text: ' ...and that is the XML form.' } }),
      anthropicFrame({ type: 'content_block_stop', index: 3 }),
      anthropicFrame({ type: 'message_delta', delta: { stop_reason: 'end_turn' } }),
      anthropicFrame({ type: 'message_stop' }),
    ];
    const p = makeProvider();
    (p as unknown as { fetch: unknown }).fetch = (async () => sseResponse(frames)) as typeof fetch;

    const chunks = await drain(p.stream({ messages: [{ role: 'user', content: 'hi' } as never], tools: TOOLS }));

    expect(chunks.filter((c) => c.type === 'tool_call')).toHaveLength(0);
    // 正文只保留模型原话——碎片绝不伪造回 content
    const contents = chunks.filter((c) => c.type === 'content').map((c) => c.content ?? '').join('');
    expect(contents).toContain('The XML form looks like');
    expect(contents).toContain('and that is the XML form.');
    expect(contents).not.toContain('name-and-arguments');
    expect(contents).not.toContain('Beijing');
    // 两个伪块都进结构化留痕（原文可追回）
    const done = chunks.at(-1);
    expect(done?.intercepted).toHaveLength(2);
    expect(done?.intercepted?.map((i) => i.reasons).flat()).toContain('malformed-name');
    expect(done?.intercepted?.map((i) => i.reasons).flat()).toContain('missing-id');
  });
});

describe('stream-guard — openai-compat 面伪 tool_calls 分流', () => {
  function makeProvider() {
    // 最小 factory context + parseOpenAICompatOptions 归一化（与插件真实构造路径同构）
    return new OpenAICompatProvider(
      {
        providerName: 'compat',
        baseUrl: 'https://example.invalid',
        apiKey: 'k',
        models: [{ name: 'm' }],
        defaultModel: 'm',
        options: {},
      } as never,
      parseOpenAICompatOptions({}),
    );
  }

  const openaiFrame = (obj: Record<string, unknown>) =>
    `data: ${JSON.stringify(obj)}\n\n`;

  /** openai-compat 用全局 fetch（无注入点）：stub globalThis.fetch，用后还原 */
  function stubGlobalFetch(frames: string[]): () => void {
    const g = globalThis as { fetch: typeof fetch };
    const orig = g.fetch;
    g.fetch = (async () => sseResponse(frames)) as typeof fetch;
    return () => { g.fetch = orig; };
  }

  it('错名 + 坏参数 JSON（形态干净）：派发走工具层纠错，不伪造正文', async () => {
    const frames = [
      openaiFrame({ choices: [{ delta: { content: 'Log shows ' } }] }),
      openaiFrame({ choices: [{ delta: { tool_calls: [{ index: 0, id: 'call_1', function: { name: 'edit', arguments: '{"new_text": "hel' } }] } }] }),
      'data: [DONE]\n\n',
    ];
    const p = makeProvider();
    const restore = stubGlobalFetch(frames);
    try {
      const chunks = await drain(p.stream({ messages: [{ role: 'user', content: 'hi' } as never], tools: TOOLS }));

      // 形态干净（标识符名+id 齐）→ 派发：坏 JSON 由 Loop 记 argumentsParseError 纠错回传
      const toolCalls = chunks.filter((c) => c.type === 'tool_call');
      expect(toolCalls).toHaveLength(1);
      expect(toolCalls[0].toolCall?.name).toBe('edit');
      // 正文零伪造
      const contents = chunks.filter((c) => c.type === 'content').map((c) => c.content ?? '').join('');
      expect(contents).toBe('Log shows ');
      expect(chunks.at(-1)?.intercepted).toBeUndefined();
    } finally {
      restore();
    }
  });

  it('碎片形态 name（含花括号）：拦截留痕，content 只保留原文', async () => {
    const frames = [
      openaiFrame({ choices: [{ delta: { content: 'Log shows ' } }] }),
      openaiFrame({ choices: [{ delta: { tool_calls: [{ index: 0, id: 'call_1', function: { name: 'na}me', arguments: '{"new_text": "hello"}' } }] } }] }),
      'data: [DONE]\n\n',
    ];
    const p = makeProvider();
    const restore = stubGlobalFetch(frames);
    try {
      const chunks = await drain(p.stream({ messages: [{ role: 'user', content: 'hi' } as never], tools: TOOLS }));

      expect(chunks.filter((c) => c.type === 'tool_call')).toHaveLength(0);
      const contents = chunks.filter((c) => c.type === 'content').map((c) => c.content ?? '').join('');
      expect(contents).toBe('Log shows ');
      const done = chunks.at(-1);
      expect(done?.intercepted).toHaveLength(1);
      expect(done?.intercepted?.[0].name).toBe('na}me');
      expect(done?.intercepted?.[0].reasons).toContain('malformed-name');
      expect(done?.finishReason).toBe('stop');
    } finally {
      restore();
    }
  });

  it('真 tool_call（注册名 + 合法参数 JSON）：照常派发', async () => {
    const frames = [
      openaiFrame({ choices: [{ delta: { tool_calls: [{ index: 0, id: 'call_1', function: { name: 'file_edit', arguments: '{"path":"/a"}' } }] } }] }),
      'data: [DONE]\n\n',
    ];
    const p = makeProvider();
    const restore = stubGlobalFetch(frames);
    try {
      const chunks = await drain(p.stream({ messages: [{ role: 'user', content: 'hi' } as never], tools: TOOLS }));

      const toolCalls = chunks.filter((c) => c.type === 'tool_call');
      expect(toolCalls).toHaveLength(1);
      expect(toolCalls[0].toolCall?.name).toBe('file_edit');
      expect(chunks.filter((c) => c.type === 'content')).toHaveLength(0);
    } finally {
      restore();
    }
  });

  it('无参数合法工具（allowNoArgs）：空参数不判伪', async () => {
    const frames = [
      openaiFrame({ choices: [{ delta: { tool_calls: [{ index: 0, id: 'call_1', function: { name: 'file_edit', arguments: '' } }] } }] }),
      'data: [DONE]\n\n',
    ];
    const p = makeProvider();
    const restore = stubGlobalFetch(frames);
    try {
      const chunks = await drain(p.stream({ messages: [{ role: 'user', content: 'hi' } as never], tools: TOOLS }));

      expect(chunks.filter((c) => c.type === 'tool_call')).toHaveLength(1);
    } finally {
      restore();
    }
  });
});

describe('stream-guard — openai.ts 内置面（deepseek 线）伪 tool_calls 分流', () => {
  function makeProvider() {
    return new OpenAIProvider({
      name: 'openai',
      apiKey: 'k',
      baseUrl: 'https://example.invalid',
      models: [{ name: 'm', maxOutputTokens: 100 }],
      defaultModel: 'm',
    });
  }

  it('错名真调用（read≠file_read，用户回归案例）：派发走 not-found 纠错，绝不写入正文', async () => {
    // 用户回归：以前错名调用会被回灌成正文（read {"file": "n/a", ...}），run 静默断掉。
    // v2 语义：形态干净的错名调用照常派发，工具层 `Tool "read" not found. Did you mean…` 纠错。
    const frames = [
      `data: ${JSON.stringify({ choices: [{ delta: { content: 'Log shows ' } }] })}\n\n`,
      `data: ${JSON.stringify({ choices: [{ delta: { tool_calls: [{ index: 0, id: 'call_1', function: { name: 'read', arguments: '{"file": "n/a", "path": "/x/gateway.ts", "offset": 9500, "limit": 110}' } }] } }] })}\n\n`,
      'data: [DONE]\n\n',
    ];
    const p = makeProvider();
    (p as unknown as { fetch: unknown }).fetch = (async () => sseResponse(frames)) as typeof fetch;

    const chunks = await drain(p.stream({ messages: [{ role: 'user', content: 'hi' } as never], tools: TOOLS }));

    const toolCalls = chunks.filter((c) => c.type === 'tool_call');
    expect(toolCalls).toHaveLength(1);
    expect(toolCalls[0].toolCall?.name).toBe('read');
    // 正文干净：错名调用绝不变成 `read {"file": "n/a", ...}` 正文
    const contents = chunks.filter((c) => c.type === 'content').map((c) => c.content ?? '').join('');
    expect(contents).toBe('Log shows ');
    expect(chunks.at(-1)?.intercepted).toBeUndefined();
  });

  it('碎片 tool_call（name 含尖括号）：拦截留痕，content 干净', async () => {
    const frames = [
      `data: ${JSON.stringify({ choices: [{ delta: { content: 'Log shows ' } }] })}\n\n`,
      `data: ${JSON.stringify({ choices: [{ delta: { tool_calls: [{ index: 0, id: 'call_1', function: { name: '<function=edit>', arguments: '{"new_text": "hel"}' } }] } }] })}\n\n`,
      'data: [DONE]\n\n',
    ];
    const p = makeProvider();
    (p as unknown as { fetch: unknown }).fetch = (async () => sseResponse(frames)) as typeof fetch;

    const chunks = await drain(p.stream({ messages: [{ role: 'user', content: 'hi' } as never], tools: TOOLS }));

    expect(chunks.filter((c) => c.type === 'tool_call')).toHaveLength(0);
    const contents = chunks.filter((c) => c.type === 'content').map((c) => c.content ?? '').join('');
    expect(contents).toBe('Log shows ');
    const done = chunks.at(-1);
    expect(done?.intercepted).toHaveLength(1);
    expect(done?.intercepted?.[0].reasons).toContain('malformed-name');
  });

  it('真 tool_call（注册名）：照常派发', async () => {
    const frames = [
      `data: ${JSON.stringify({ choices: [{ delta: { tool_calls: [{ index: 0, id: 'call_1', function: { name: 'file_edit', arguments: '{"path":"/a"}' } }] } }] })}\n\n`,
      'data: [DONE]\n\n',
    ];
    const p = makeProvider();
    (p as unknown as { fetch: unknown }).fetch = (async () => sseResponse(frames)) as typeof fetch;

    const chunks = await drain(p.stream({ messages: [{ role: 'user', content: 'hi' } as never], tools: TOOLS }));

    const toolCalls = chunks.filter((c) => c.type === 'tool_call');
    expect(toolCalls).toHaveLength(1);
    expect(toolCalls[0].toolCall?.name).toBe('file_edit');
  });
});

describe('stream-guard — 判据单元（judgeToolCall 分流）', () => {
  const reg = new Set(['file_edit']);

  it('unregistered-name：形态干净 → dispatch（错名走工具层纠错，不拦截）', () => {
    const verdict = judgeToolCall('edit', 'call_1', '{}', reg);
    expect(verdict.action).toBe('dispatch');
    expect(verdict.reasons).toContain('unregistered-name');
  });

  it('碎片形状（换行/花括号/引号/中文/空串）→ intercept', () => {
    for (const name of ['weather\n<city>B</city>', 'na}me', "it's", '中文叙述', '']) {
      expect(judgeToolCall(name, 'id', '{}', reg).action).toBe('intercept');
      expect(judgeToolCall(name, 'id', '{}', reg).reasons).toContain('malformed-name');
    }
  });

  it('超长 name：65+ 字符拦截；64（协议上限）内合法名不误伤', () => {
    const over = 'a'.repeat(65);
    expect(judgeToolCall(over, 'id', '{}', reg).action).toBe('intercept');
    expect(judgeToolCall(over, 'id', '{}', reg).reasons).toContain('oversized-name');
    // 64 是协议上限：注册的 64 字符长名（MCP 风格）不得被 oversized 误伤
    const n64 = 'a'.repeat(64);
    expect(judgeToolCall(n64, 'id', '{}', new Set([n64])).reasons).not.toContain('oversized-name');
    expect(judgeToolCall(n64, 'id', '{}', new Set([n64])).action).toBe('dispatch');
  });

  it('id 缺失：requireId（anthropic）拦截；openai 系豁免不判', () => {
    expect(judgeToolCall('file_edit', undefined, '{}', reg).action).toBe('intercept');
    expect(judgeToolCall('file_edit', undefined, '{}', reg).reasons).toContain('missing-id');
    expect(judgeToolCall('file_edit', '', '{}', reg).reasons).toContain('missing-id');
    // OpenAI 协议容忍缺 id（本地推理服务常见）：requireId:false 时不判 missing-id
    expect(judgeToolCall('file_edit', undefined, '{"path":"/a"}', reg, { requireId: false }).reasons).not.toContain('missing-id');
    expect(judgeToolCall('file_edit', undefined, '{"path":"/a"}', reg, { requireId: false }).action).toBe('dispatch');
  });

  it('参数非合法 JSON：记 invalid-args-json 但不拦截（坏 JSON 由 Loop 解析错误纠错）', () => {
    for (const args of ['{"path": ', '"just a string"', '[1,2]']) {
      const verdict = judgeToolCall('file_edit', 'id', args, reg);
      expect(verdict.reasons).toContain('invalid-args-json');
      expect(verdict.action).toBe('dispatch');
    }
  });

  it('合法调用：dispatch 且零判据', () => {
    const verdict = judgeToolCall('file_edit', 'id', '{"path": "/a"}', reg);
    expect(verdict.action).toBe('dispatch');
    expect(verdict.reasons).toHaveLength(0);
  });

  it('空参数 + allowNoArgs 不判伪；空参数且未豁免时 JSON 空串按 {} 容错', () => {
    expect(judgeToolCall('file_edit', 'id', '', reg, { allowNoArgs: true }).action).toBe('dispatch');
    expect(judgeToolCall('file_edit', 'id', '', reg).action).toBe('dispatch');
  });

  it('无 tools 请求（注册清单空）：任何 tool_use 都拦截（fail-closed）', () => {
    const empty = registeredToolNames(undefined);
    expect(judgeToolCall('anything', 'id', '{}', empty).action).toBe('intercept');
    expect(judgeToolCall('anything', 'id', '{}', empty).reasons).toContain('unregistered-name');
  });

  it('registeredToolNames 从 LLMToolDefinition 提取', () => {
    const names = registeredToolNames([{ type: 'function', function: { name: 'a', description: '', parameters: {} } }, { name: 'b' }]);
    expect([...names].sort()).toEqual(['a', 'b']);
  });

  it('skipArgsCheck（半装配冲刷豁免）：partial args 不记 invalid-args-json', () => {
    expect(judgeToolCall('file_edit', 'id', '{"a": 1', reg).reasons).toContain('invalid-args-json');
    expect(judgeToolCall('file_edit', 'id', '{"a": 1', reg, { skipArgsCheck: true }).reasons).not.toContain('invalid-args-json');
  });

  it('观测记录：一块一条（reasons 数组聚合），命中即报', () => {
    const hits: VendorSeamHit[] = [];
    const warn = console.warn;
    const warnings: string[] = [];
    console.warn = (msg: string) => { warnings.push(String(msg)); };
    try {
      recordSeamHit(hits, { action: 'intercept', reasons: ['unregistered-name', 'missing-id'] }, 5, 'prov');
    } finally {
      console.warn = warn;
    }
    expect(hits).toHaveLength(1); // 一块一条，不是一判据一条
    expect(hits[0].reasons).toEqual(['unregistered-name', 'missing-id']);
    // 命中即报：立即告警，不等流结束
    expect(warnings.join('')).toContain('stream-guard');
    expect(warnings.join('')).toContain('unregistered-name');
  });
});

describe('stream-guard — 边界回归（评审 m8 补齐）', () => {
  const openaiFrame = (obj: Record<string, unknown>) =>
    `data: ${JSON.stringify(obj)}\n\n`;

  function stubGlobalFetch(frames: string[] | Response): () => void {
    const g = globalThis as { fetch: typeof fetch };
    const orig = g.fetch;
    g.fetch = (async () => (Array.isArray(frames) ? sseResponse(frames) : frames)) as typeof fetch;
    return () => { g.fetch = orig; };
  }

  function makeCompat() {
    return new OpenAICompatProvider(
      {
        providerName: 'compat',
        baseUrl: 'https://example.invalid',
        apiKey: 'k',
        models: [{ name: 'm' }],
        defaultModel: 'm',
        options: {},
      } as never,
      parseOpenAICompatOptions({}),
    );
  }

  it('M4：openai 系缺 id 的合法调用照常派发（requireId=false 豁免）', async () => {
    const frames = [
      openaiFrame({ choices: [{ delta: { tool_calls: [{ index: 0, function: { name: 'file_edit', arguments: '{"path":"/a"}' } }] } }] }),
      'data: [DONE]\n\n',
    ];
    const p = makeCompat();
    const restore = stubGlobalFetch(frames);
    try {
      const chunks: LLMStreamChunk[] = [];
      for await (const c of p.stream({ messages: [{ role: 'user', content: 'hi' } as never], tools: TOOLS })) chunks.push(c);

      const toolCalls = chunks.filter((c) => c.type === 'tool_call');
      expect(toolCalls).toHaveLength(1);
      expect(toolCalls[0].toolCall?.name).toBe('file_edit');
    } finally {
      restore();
    }
  });

  it('M5：同键（同 index）新 id + 分片参数：半装配冲刷不丢真调用', async () => {
    const frames = [
      // 旧 buffer 参数只到一半时被新 id 抢占——partial args 豁免 JSON 判据
      openaiFrame({ choices: [{ delta: { tool_calls: [{ index: 0, id: 'a', function: { name: 'file_edit', arguments: '{"a": 1' } }] } }] }),
      openaiFrame({ choices: [{ delta: { tool_calls: [{ index: 0, id: 'b', function: { name: 'file_edit', arguments: '{"b": 2}' } }] } }] }),
      'data: [DONE]\n\n',
    ];
    const p = makeCompat();
    const restore = stubGlobalFetch(frames);
    try {
      const chunks: LLMStreamChunk[] = [];
      for await (const c of p.stream({ messages: [{ role: 'user', content: 'hi' } as never], tools: TOOLS })) chunks.push(c);

      const toolCalls = chunks.filter((c) => c.type === 'tool_call');
      expect(toolCalls).toHaveLength(2);
      expect(toolCalls[0].toolCall?.arguments).toBe('{"a": 1'); // 半装配原文保留（交给 Loop 拼装/记录）
      expect(toolCalls[1].toolCall?.arguments).toBe('{"b": 2}');
    } finally {
      restore();
    }
  });

  it('M2：伪块全拦 + finish_reason=tool_calls → done 归一 stop（openai-compat）', async () => {
    const frames = [
      openaiFrame({ choices: [{ delta: { tool_calls: [{ index: 0, id: 'x', function: { name: 'na}me', arguments: '{}' } }] } }] }),
      openaiFrame({ choices: [{ delta: {}, finish_reason: 'tool_calls' }] }),
      'data: [DONE]\n\n',
    ];
    const p = makeCompat();
    const restore = stubGlobalFetch(frames);
    try {
      const chunks: LLMStreamChunk[] = [];
      for await (const c of p.stream({ messages: [{ role: 'user', content: 'hi' } as never], tools: TOOLS })) chunks.push(c);

      expect(chunks.filter((c) => c.type === 'tool_call')).toHaveLength(0);
      const done = chunks.at(-1);
      expect(done?.type).toBe('done');
      expect(done?.finishReason).toBe('stop'); // 零派发调用与 finishReason 自洽
      expect(done?.intercepted).toHaveLength(1); // 留痕随 done 流转
    } finally {
      restore();
    }
  });

  it('m5：chat 路径同判据拦截（empty_stream fallback 不绕开守卫），且不伪造正文', async () => {
    const body = JSON.stringify({
      choices: [{
        message: {
          content: 'Log shows ',
          tool_calls: [{ id: 'call_1', function: { name: 'na}me', arguments: '{"new_text": "hello"}' } }],
        },
        finish_reason: 'tool_calls',
      }],
      model: 'm',
    });
    const p = new OpenAIProvider({
      name: 'openai',
      apiKey: 'k',
      baseUrl: 'https://example.invalid',
      models: [{ name: 'm', maxOutputTokens: 100 }],
      defaultModel: 'm',
    });
    (p as unknown as { fetch: unknown }).fetch = (async () => new Response(body, { status: 200, headers: { 'content-type': 'application/json' } })) as typeof fetch;
    const resp = await p.chat({ messages: [{ role: 'user', content: 'hi' } as never], tools: TOOLS });

    expect(resp.toolCalls).toBeUndefined(); // 伪块不派发
    expect(resp.content).toBe('Log shows '); // 零伪造：碎片绝不混进正文
    expect(resp.intercepted).toHaveLength(1); // 结构化留痕
    expect(resp.intercepted?.[0].name).toBe('na}me');
    expect(resp.finishReason).toBe('stop'); // M2 chat 版归一
  });

  it('m5：chat 路径错名真调用（形态干净）：保留派发，不伪造正文（用户回归）', async () => {
    const body = JSON.stringify({
      choices: [{
        message: {
          content: 'Log shows ',
          tool_calls: [{ id: 'call_1', function: { name: 'read', arguments: '{"path": "/x"}' } }],
        },
        finish_reason: 'tool_calls',
      }],
      model: 'm',
    });
    const p = new OpenAIProvider({
      name: 'openai',
      apiKey: 'k',
      baseUrl: 'https://example.invalid',
      models: [{ name: 'm', maxOutputTokens: 100 }],
      defaultModel: 'm',
    });
    (p as unknown as { fetch: unknown }).fetch = (async () => new Response(body, { status: 200, headers: { 'content-type': 'application/json' } })) as typeof fetch;
    const resp = await p.chat({ messages: [{ role: 'user', content: 'hi' } as never], tools: TOOLS });

    expect(resp.toolCalls).toHaveLength(1);
    expect(resp.toolCalls?.[0].name).toBe('read');
    expect(resp.content).toBe('Log shows ');
    expect(resp.intercepted).toBeUndefined();
  });

  it('M1 回归：chat 路径坏参数 JSON（形态干净）→ 派发但携带 argumentsParseError（不吞成空参数执行）', async () => {
    const body = JSON.stringify({
      choices: [{
        message: {
          content: '',
          tool_calls: [{ id: 'call_1', function: { name: 'file_edit', arguments: '{"path": ' } }],
        },
        finish_reason: 'tool_calls',
      }],
      model: 'm',
    });
    const p = new OpenAIProvider({
      name: 'openai',
      apiKey: 'k',
      baseUrl: 'https://example.invalid',
      models: [{ name: 'm', maxOutputTokens: 100 }],
      defaultModel: 'm',
    });
    (p as unknown as { fetch: unknown }).fetch = (async () => new Response(body, { status: 200, headers: { 'content-type': 'application/json' } })) as typeof fetch;
    const resp = await p.chat({ messages: [{ role: 'user', content: 'hi' } as never], tools: TOOLS });

    // 形态干净 → 派发；但坏 JSON 必须携带 argumentsParseError（Loop 据此拒绝执行
    // 并纠错回传），绝不静默吞成空参数真实执行
    expect(resp.toolCalls).toHaveLength(1);
    expect(resp.toolCalls?.[0].argumentsParseError).toContain('Invalid JSON');
    expect(resp.toolCalls?.[0].arguments).toEqual({});
  });

  it('观测：流中拦截即告警（不等流结束）', async () => {
    const frames = [
      openaiFrame({ choices: [{ delta: { tool_calls: [{ index: 0, id: 'x', function: { name: 'na}me', arguments: '{}' } }] } }] }),
      'data: [DONE]\n\n',
    ];
    const p = makeCompat();
    const restore = stubGlobalFetch(frames);
    const warn = console.warn;
    const warnings: string[] = [];
    console.warn = (msg: string) => { warnings.push(String(msg)); };
    try {
      const chunks: LLMStreamChunk[] = [];
      for await (const c of p.stream({ messages: [{ role: 'user', content: 'hi' } as never], tools: TOOLS })) chunks.push(c);

      expect(chunks.filter((c) => c.type === 'tool_call')).toHaveLength(0);
      // 命中即报：告警已产生（recordSeamHit 内 console.warn）
      expect(warnings.some((w) => w.includes('stream-guard') && w.includes('malformed-name'))).toBe(true);
    } finally {
      console.warn = warn;
      restore();
    }
  });

  it('并发流互不踩踏：同 provider 实例并行两流、注册清单各自独立', async () => {
    const p = new OpenAIProvider({
      name: 'openai',
      apiKey: 'k',
      baseUrl: 'https://example.invalid',
      models: [{ name: 'm', maxOutputTokens: 100 }],
      defaultModel: 'm',
    });
    // 每次 fetch 按调用序返回不同流：流 1 注册 file_edit（调用应放行）、流 2 注册 other_tool
    const respA = sseResponse([
      openaiFrame({ choices: [{ delta: { tool_calls: [{ index: 0, id: 'c1', function: { name: 'file_edit', arguments: '{}' } }] } }] }),
      'data: [DONE]\n\n',
    ]);
    const respB = sseResponse([
      openaiFrame({ choices: [{ delta: { tool_calls: [{ index: 0, id: 'c2', function: { name: 'na}me', arguments: '{}' } }] } }] }),
      'data: [DONE]\n\n',
    ]);
    const queue = [respA, respB];
    (p as unknown as { fetch: unknown }).fetch = (async () => queue.shift()!) as typeof fetch;
    try {
      const [a, b] = await Promise.all([
        drain(p.stream({ messages: [{ role: 'user', content: 'hi' } as never], tools: TOOLS })),
        drain(p.stream({ messages: [{ role: 'user', content: 'hi' } as never], tools: OTHER_TOOLS })),
      ]);
      // 流 A：注册清单含 file_edit → 派发（不受流 B 干扰）
      expect(a.filter((c) => c.type === 'tool_call')).toHaveLength(1);
      // 流 B：碎片形态 name → 拦截留痕（不受流 A 干扰）
      expect(b.filter((c) => c.type === 'tool_call')).toHaveLength(0);
      expect(b.at(-1)?.intercepted).toHaveLength(1);
    } finally {
      // 实例 fetch 注入无需还原（测试局部 provider 实例）
    }
  });
});
