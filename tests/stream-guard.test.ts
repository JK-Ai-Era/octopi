/**
 * stream-guard 回放测试 — 2026-12 网关抽取器事故的引擎侧兜底验收
 *
 * 背景（根因已帧级钉死，见 workspace 排查文档「十、根因实锤」）：
 * xiaomimimo（token-plan-cn / api）与 volcengine ark 网关对流（含 thinking）
 * 跑工具调用抽取器——流中出现工具调用形状文本即被改道成伪 tool_use 块：
 *   1. xiaomi-coding: thinking 块中间插入 name="edit"（注册名是 file_edit）的伪块，
 *      input_json_delta 为引用文本参数原文；thinking→tool_use→thinking 非法交错
 *   2. volcengine ark: 正文讲解工具语法的例句被撕成 10 个伪块，name 是正文碎片
 *      （JSON 片段、XML 例句、含换行的叙述文本），id 为空
 *   3. deepseek 对照组：15 次同形态探针全干净（零误报是验收红线）
 *
 * 测试策略：按事故帧结构重建 SSE mock（不复制毒样本原文，防泄漏 + 防再触发），
 * 断言「伪块拦截不派发 + 回灌 content + 观测命中 + 真调用照常 + 对照组零误伤」。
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
  restoreAsContent,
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
        return;
      }
      controller.close();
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

describe('stream-guard — anthropic 面伪 tool_use 拦截回灌', () => {
  function makeProvider() {
    return new AnthropicProvider({
      name: 'anthropic',
      apiKey: 'k',
      baseUrl: 'https://example.invalid',
      models: [{ name: 'm', maxOutputTokens: 100 }],
      defaultModel: 'm',
    });
  }

  it('thinking 中被撕出的伪块（name 不在注册清单 + 撞 XML 标签名）：拦截、回灌 reasoning、finishReason 归一', async () => {
    // 事故形态重建：thinking 块中途插入伪 tool_use（name=edit 是被引用文本里的标签名，
    // 注册名是 file_edit；input 是引用文本的参数原文），之后 thinking 又出现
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

    // 伪块被拦截：流中不出现 tool_call chunk
    const toolCalls = chunks.filter((c) => c.type === 'tool_call');
    expect(toolCalls).toHaveLength(0);
    // M6 provenance：碎片撕自 thinking——回灌 reasoning 通道（thinking 绝不进 content 契约）
    const reasoning = chunks.filter((c) => c.type === 'reasoning').map((c) => c.content ?? '').join('');
    expect(reasoning).toContain('edit');
    expect(reasoning).toContain('new_text');
    // thinking 原文两侧都在（撕裂前后半无损）
    expect(reasoning).toContain('Let me quote the XML form');
    expect(reasoning).toContain('as I was saying');
    // content 通道干净（无 thinking 泄漏）
    const contents = chunks.filter((c) => c.type === 'content').map((c) => c.content ?? '').join('');
    expect(contents).toBe('');
    // M2 归一：stop_reason=tool_use 但零派发调用 → finishReason 自洽为 stop
    expect(chunks.at(-1)?.type).toBe('done');
    expect(chunks.at(-1)?.finishReason).toBe('stop');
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
    // 无任何回灌 content
    expect(chunks.filter((c) => c.type === 'content')).toHaveLength(1); // 只有正文那段
  });

  it('deepseek 对照形态（thinking→text 干净流）：零拦截零回灌', async () => {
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
  });

  it('ark 形态：正文碎片 name（含换行例句 + id 空）：全部拦截回灌', async () => {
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
    // 两个伪块都回灌进 content
    const contents = chunks.filter((c) => c.type === 'content').map((c) => c.content ?? '').join('');
    expect(contents).toContain('name-and-arguments shape');
    expect(contents).toContain('weather');
    expect(contents).toContain('Beijing');
  });
});

describe('stream-guard — openai-compat 面伪 tool_calls 拦截回灌', () => {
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

  it('碎片 tool_call（name 不在清单 + 参数非法 JSON）：拦截回灌', async () => {
    const frames = [
      openaiFrame({ choices: [{ delta: { content: 'Log shows ' } }] }),
      openaiFrame({ choices: [{ delta: { tool_calls: [{ index: 0, id: 'call_1', function: { name: 'edit', arguments: '{"new_text": "hel' } }] } }] }),
      'data: [DONE]\n\n',
    ];
    const p = makeProvider();
    const restore = stubGlobalFetch(frames);
    try {
      const chunks = await drain(p.stream({ messages: [{ role: 'user', content: 'hi' } as never], tools: TOOLS }));

      expect(chunks.filter((c) => c.type === 'tool_call')).toHaveLength(0);
      const contents = chunks.filter((c) => c.type === 'content').map((c) => c.content ?? '').join('');
      expect(contents).toContain('edit');
      expect(contents).toContain('new_text');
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

describe('stream-guard — openai.ts 内置面（deepseek 线）伪 tool_calls 拦截回灌', () => {
  function makeProvider() {
    return new OpenAIProvider({
      name: 'openai',
      apiKey: 'k',
      baseUrl: 'https://example.invalid',
      models: [{ name: 'm', maxOutputTokens: 100 }],
      defaultModel: 'm',
    });
  }

  it('碎片 tool_call（name 不在清单）：拦截回灌，deepseek 干净流不受影响', async () => {
    const frames = [
      `data: ${JSON.stringify({ choices: [{ delta: { content: 'Log shows ' } }] })}\n\n`,
      `data: ${JSON.stringify({ choices: [{ delta: { tool_calls: [{ index: 0, id: 'call_1', function: { name: 'edit', arguments: '{"new_text": "hel' } }] } }] })}\n\n`,
      'data: [DONE]\n\n',
    ];
    const p = makeProvider();
    (p as unknown as { fetch: unknown }).fetch = (async () => sseResponse(frames)) as typeof fetch;

    const chunks = await drain(p.stream({ messages: [{ role: 'user', content: 'hi' } as never], tools: TOOLS }));

    // 伪块拦截（openai.ts 自造 id，id 判据不可用；unregistered-name 命中）
    expect(chunks.filter((c) => c.type === 'tool_call')).toHaveLength(0);
    const contents = chunks.filter((c) => c.type === 'content').map((c) => c.content ?? '').join('');
    expect(contents).toContain('edit');
    expect(contents).toContain('new_text');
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

describe('stream-guard — 判据单元（judgeToolCall 分支）', () => {
  const reg = new Set(['file_edit']);

  it('未注册名（决定性判据）', () => {
    expect(judgeToolCall('edit', 'call_1', '{}', reg)).toMatchObject({ fake: true });
    expect(judgeToolCall('edit', 'call_1', '{}', reg).reasons).toContain('unregistered-name');
  });

  it('碎片形状（换行/花括号/引号/中文）', () => {
    for (const name of ['weather\n<city>B</city>', 'na}me', "it's", '中文叙述']) {
      expect(judgeToolCall(name, 'id', '{}', reg).reasons).toContain('malformed-name');
    }
  });

  it('超长 name：65+ 字符判伪；64（协议上限）内合法名不误伤', () => {
    const over = 'a'.repeat(65);
    expect(judgeToolCall(over, 'id', '{}', reg).reasons).toContain('oversized-name');
    // 64 是协议上限：注册的 64 字符长名（MCP 风格）不得被 oversized 误伤
    const n64 = 'a'.repeat(64);
    expect(judgeToolCall(n64, 'id', '{}', new Set([n64])).reasons).not.toContain('oversized-name');
    expect(judgeToolCall(n64, 'id', '{}', new Set([n64])).fake).toBe(false);
  });

  it('id 缺失：requireId（anthropic）判伪；openai 系豁免不判', () => {
    expect(judgeToolCall('file_edit', undefined, '{}', reg).reasons).toContain('missing-id');
    expect(judgeToolCall('file_edit', '', '{}', reg).reasons).toContain('missing-id');
    // OpenAI 协议容忍缺 id（本地推理服务常见）：requireId:false 时不判伪
    expect(judgeToolCall('file_edit', undefined, '{}', reg, { requireId: false }).reasons).not.toContain('missing-id');
    expect(judgeToolCall('file_edit', undefined, '{"path":"/a"}', reg, { requireId: false }).fake).toBe(false);
  });

  it('参数非合法 JSON 对象', () => {
    expect(judgeToolCall('file_edit', 'id', '{"path": ', reg).reasons).toContain('invalid-args-json');
    expect(judgeToolCall('file_edit', 'id', '"just a string"', reg).reasons).toContain('invalid-args-json');
    expect(judgeToolCall('file_edit', 'id', '[1,2]', reg).reasons).toContain('invalid-args-json');
  });

  it('合法调用不判伪', () => {
    expect(judgeToolCall('file_edit', 'id', '{"path": "/a"}', reg).fake).toBe(false);
  });

  it('空参数 + allowNoArgs 不判伪；空参数且未豁免时 JSON 空串按 {} 容错', () => {
    expect(judgeToolCall('file_edit', 'id', '', reg, { allowNoArgs: true }).fake).toBe(false);
    expect(judgeToolCall('file_edit', 'id', '', reg).fake).toBe(false);
  });

  it('无 tools 请求（注册清单空）：任何 tool_use 都判伪（fail-closed）', () => {
    const empty = registeredToolNames(undefined);
    expect(judgeToolCall('anything', 'id', '{}', empty).fake).toBe(true);
  });

  it('registeredToolNames 从 LLMToolDefinition 提取', () => {
    const names = registeredToolNames([{ type: 'function', function: { name: 'a', description: '', parameters: {} } }, { name: 'b' }]);
    expect([...names].sort()).toEqual(['a', 'b']);
  });

  it('回灌形态：name + 参数原文拼接（有损还原）；双空给占位', () => {
    expect(restoreAsContent('edit', '{"new_text": "hello"}')).toBe('edit {"new_text": "hello"}');
    expect(restoreAsContent('<function=edit>', '')).toBe('<function=edit>');
    expect(restoreAsContent('', '')).toContain('pseudo tool_call');
  });

  it('skipArgsCheck（半装配冲刷豁免）：partial args 不判伪', () => {
    expect(judgeToolCall('file_edit', 'id', '{"a": 1', reg).reasons).toContain('invalid-args-json');
    expect(judgeToolCall('file_edit', 'id', '{"a": 1', reg, { skipArgsCheck: true }).fake).toBe(false);
  });

  it('观测记录：一块一条（reasons 数组聚合）', () => {
    const hits: VendorSeamHit[] = [];
    const warn = console.warn;
    const warnings: string[] = [];
    console.warn = (msg: string) => { warnings.push(String(msg)); };
    try {
      recordSeamHit(hits, { fake: true, reasons: ['unregistered-name', 'missing-id'] }, 5, 'prov');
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
      openaiFrame({ choices: [{ delta: { tool_calls: [{ index: 0, id: 'x', function: { name: 'edit', arguments: '{}' } }] } }] }),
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
    } finally {
      restore();
    }
  });

  it('m5：chat 路径同判据拦截（empty_stream fallback 不绕开守卫）', async () => {
    const body = JSON.stringify({
      choices: [{
        message: {
          content: 'Log shows ',
          tool_calls: [{ id: 'call_1', function: { name: 'edit', arguments: '{"new_text": "hello"}' } }],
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
    expect(resp.content).toContain('edit'); // 回灌正文
    expect(resp.content).toContain('new_text');
    expect(resp.finishReason).toBe('stop'); // M2 chat 版归一
  });

  it('观测：流中拦截即告警（不等流结束）', async () => {
    const frames = [
      openaiFrame({ choices: [{ delta: { tool_calls: [{ index: 0, id: 'x', function: { name: 'edit', arguments: '{}' } }] } }] }),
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
      expect(warnings.some((w) => w.includes('stream-guard') && w.includes('unregistered-name'))).toBe(true);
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
    // 每次 fetch 按调用序返回不同流：流 1 注册 file_edit（调用应放行）、流 2 注册 other_tool（file_edit 应判伪）
    const respA = sseResponse([
      openaiFrame({ choices: [{ delta: { tool_calls: [{ index: 0, id: 'c1', function: { name: 'file_edit', arguments: '{}' } }] } }] }),
      'data: [DONE]\n\n',
    ]);
    const respB = sseResponse([
      openaiFrame({ choices: [{ delta: { tool_calls: [{ index: 0, id: 'c2', function: { name: 'file_edit', arguments: '{}' } }] } }] }),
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
      // 流 B：注册清单只有 other_tool → file_edit 判伪拦截（不受流 A 干扰）
      expect(b.filter((c) => c.type === 'tool_call')).toHaveLength(0);
    } finally {
      // 实例 fetch 注入无需还原（测试局部 provider 实例）
    }
  });
});
