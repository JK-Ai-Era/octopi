/**
 * 摘要输出闸门：结构判据收窄与误伤收口（2026-12-04 修复①-⑤）
 *
 * 事故形态（session default-web-1796207620579）：摘要把 `octopi run` 的 stdout 日志
 * `[tool] file_list`（语料里出现 81 次）作为证据引用，被 `\[…\]` 角色标记判据
 * （大小写不敏感 + anywhere）判成对话体续写 → 首试被拒 → 加严重试因「Do not copy
 * input lines」与证据指针要求结构性互斥再拒 → 连续两次压缩全走机械截断，
 * 4 × 333k token 请求作废。
 *
 * 修复对照：
 * ① 正向模板校验（handoverTemplatePresent）：标题在位 = 交接书在履行契约，作调节器；
 * ② 形状判据收窄：代码区豁免 + 行首结构位 + 大小写敏感（与 formatMessagesAsText 同形）；
 * ③ 形状 + echo 联动：零星形状命中 + 标题在位 = 软信号（留痕不否决）；密集命中硬判；
 * ④ 针对性重试：命中字面量进指令；引文性回声误伤（命中全在代码区）不重试——
 *    散文复读是真污染，必须保留重试（评审 M1 修正判据）；
 * ⑤ 证据留痕：reason 带命中串 + 回声计量；事件带命中片段 + 被拒全文。
 */
import { describe, it, expect, vi } from 'vitest';
import type { Message } from '@octopi-agent/core/types.js';
import type { LLMMessage } from '@octopi-agent/core/interfaces/model-provider.js';
import {
  detectShapeHits,
  inspectSummaryOutput,
  handoverTemplatePresent,
} from '@octopi-agent/engine/harness';
import { createCompactEngine } from '@octopi-agent/engine/harness/context/capabilities/compact/engine.js';

function userMsg(text: string): Message {
  return { role: 'user', content: text, timestamp: Date.now() };
}

/** 事故形状的合法交接书：四段标题 + 证据表里引用 `[tool]` 日志字面量 */
const HANDOVER_WITH_LOG_QUOTES = [
  '# 交接摘要',
  '## 1. Goal & status: 容器内工具面复验完成。',
  '## 2. Open items & commitments: 等 Runta workspace 排队。',
  '## 3. Conclusions & decisions: 深层产品缺陷修复已提交（3ee076c3）。',
  '## 4. Evidence pointers:',
  '- 容器输出：`octopi 0.137.5 installed`、`[tool] file_list`、`{"toolCalls":["file_list"],"steps":2,"exitCode":0}`',
  '- `FILE_LIST_TRACE>>> [tool] file_list | [tool] file_list`（工具真实执行痕迹）',
  '- 反引号外也提到日志格式 [tool] <name> 的行，正文引用不应命中形状判据',
].join('\n');

describe('事故回归（2026-12-04）：证据引用不判 transcript_shape', () => {
  it('交接书引用 `[tool]` 日志字面量（反引号内/外）→ 干净通过', () => {
    const result = inspectSummaryOutput(HANDOVER_WITH_LOG_QUOTES, '输入语料');
    expect(result.reason).toBeNull();
    expect(result.templateOk).toBe(true);
    expect(result.hits ?? []).toHaveLength(0);
  });

  it('小写 [tool] 行首、无标题也不命中（大小写敏感：渲染器角色标记恒为大写）', () => {
    const result = inspectSummaryOutput('[tool] file_list 真实执行了\n[tool] memory_store', 'src');
    expect(result.reason).toBeNull();
    expect(result.hits ?? []).toHaveLength(0);
  });
});

describe('形状判据收窄（修复②）：结构位 + 代码豁免 + 大小写敏感', () => {
  it('大写 [TOOL] 行首（渲染器同形）→ 命中；无标题输出硬判 transcript_shape', () => {
    const result = inspectSummaryOutput('正文\n[TOOL]\n复读了一段工具结果', 'src');
    expect(result.reason).toBe('transcript_shape');
    expect(result.hits?.[0]?.rule).toBe('role_marker');
    expect(result.retryable).toBe(true);
  });

  it('角色标记带 agentId 后缀（[ASSISTANT(default)]）同样命中', () => {
    const hits = detectShapeHits('[ASSISTANT(default)]\n继续干活');
    expect(hits.map((h) => h.rule)).toContain('role_marker');
  });

  it('代码块/行内代码里的形状字面量豁免（引用日志/代码不是续写）', () => {
    const text = [
      '复现步骤输出：',
      '```',
      '[ASSISTANT]',
      '<invoke name="file_list">',
      '```',
      '渲染器格式见 `[USER]` 标记行。',
    ].join('\n');
    expect(detectShapeHits(text)).toHaveLength(0);
  });

  it('工具标签只认行首（正文「Tool Calls: 字段」不命中）', () => {
    expect(detectShapeHits('统计 Tool Calls: 字段的出现次数')).toHaveLength(0);
    expect(detectShapeHits('Tool Calls:\n  - file_list({})')).toHaveLength(1);
    expect(detectShapeHits('Tool Results:\n  - file_list: ok')).toHaveLength(1);
  });

  it('对话体行（User: 开头）命中 dialogue_line', () => {
    const hits = detectShapeHits('User: 反馈了两个问题');
    expect(hits.map((h) => h.rule)).toContain('dialogue_line');
  });
});

describe('正向模板校验（修复①）与形状联动（修复③）', () => {
  const TITLES = [
    '1. Goal & status: 进行中。',
    '2. Open items & commitments: 无。',
    '3. Conclusions & decisions: 已拍板。',
    '4. Evidence pointers: tests/x.test.ts.',
  ];

  it('handoverTemplatePresent：四段标题 ≥3 判在位，缺位不单独否决', () => {
    expect(handoverTemplatePresent(TITLES.join('\n'))).toBe(true);
    expect(handoverTemplatePresent(TITLES.slice(0, 3).join('\n'))).toBe(true);
    expect(handoverTemplatePresent(TITLES.slice(0, 2).join('\n'))).toBe(false);
    expect(handoverTemplatePresent('一段纯散文摘要，没有标题。')).toBe(false);
  });

  it('标题在位 + 零星形状命中 → 软信号（reason=null 但命中留痕）', () => {
    const text = [...TITLES, '证据：\n[TOOL]\n这是被引用的一行日志'].join('\n');
    const result = inspectSummaryOutput(text, 'src');
    expect(result.reason).toBeNull();
    expect(result.templateOk).toBe(true);
    expect(result.hits?.length).toBeGreaterThan(0);
  });

  it('标题在位 + 密集形状命中（粘连转录尾巴）→ 仍硬判', () => {
    const transcriptTail = Array.from({ length: 6 }, (_, i) => `[ASSISTANT]\n第 ${i} 段续写`).join('\n');
    const result = inspectSummaryOutput([...TITLES, transcriptTail].join('\n'), 'src');
    expect(result.reason).toBe('transcript_shape');
    expect(result.retryable).toBe(true);
  });

  it('密度边界：4 命中 = 软信号，5 命中 = 硬判（SHAPE_DENSITY_HARD_MIN）', () => {
    const tail = (n: number) => Array.from({ length: n }, (_, i) => `[ASSISTANT]\n第 ${i} 段续写`).join('\n');
    const soft = inspectSummaryOutput([...TITLES, tail(4)].join('\n'), 'src');
    expect(soft.reason).toBeNull();
    expect(soft.hits?.length).toBe(4);
    const hard = inspectSummaryOutput([...TITLES, tail(5)].join('\n'), 'src');
    expect(hard.reason).toBe('transcript_shape');
  });

  it('合并裁决（评审 M2）：echo 同时命中时密度形状定性优先，不被回声分支短路', () => {
    // 标题 + 密集角色标记 + 整段粘贴输入（echo ≥60%）：结构退化是机制，按 transcript_shape 记账
    const replay = Array.from({ length: 8 }, (_, i) => `回声素材-${i}-` + 'x'.repeat(150)).join('\n');
    const transcriptTail = Array.from({ length: 5 }, (_, i) => `[ASSISTANT]\n第 ${i} 段续写`).join('\n');
    const text = [TITLES.join('\n'), transcriptTail, replay].join('\n');
    const result = inspectSummaryOutput(text, replay);
    expect(result.reason).toBe('transcript_shape');
    expect(result.echo?.contaminated).toBe(true);
    expect(result.retryable).toBe(true);
  });
});

describe('重试政策（修复④）与证据留痕（修复⑤）', () => {
  const long = (i: number) => `msg${i}-` + 'x'.repeat(150);
  const messages = Array.from({ length: 8 }, (_, i) => userMsg(long(i)));
  const TITLES4 = [
    '## 1. Goal & status: 干活',
    '## 2. Open items & commitments: 无',
    '## 3. Conclusions & decisions: 无',
    '## 4. Evidence pointers:',
  ].join('\n');

  it('散文复读 + 标题 = 真复读（评审 M1）：保留针对性重试，重试干净即接受', async () => {
    // 标题 + 未加引号的整段粘贴（echo ≥60%）——2026-10-28 失效模式，闸门最该救的场景
    const echoHeavy = `${TITLES4}\n${[long(0), long(1), long(2)].join('\n')}`;
    const summarize = vi
      .fn(async (_m: LLMMessage[], _o?: unknown): Promise<string> => '')
      .mockResolvedValueOnce(echoHeavy)
      .mockResolvedValueOnce(TITLES4);
    const engine = createCompactEngine();
    const out = await engine.compactMessages(messages, {
      mode: 'structure_only',
      protectHead: 0,
      protectTail: 0,
      summarizeFn: summarize,
      previousSummary: 'old handover',
    });

    expect(summarize).toHaveBeenCalledTimes(2); // 复读不是误伤：必须给第二次机会
    const retryTail = String((summarize.mock.calls[1]![0] as LLMMessage[]).at(-1)!.content);
    expect(retryTail).toContain('replayed input passages');
    expect(out.fresh).toBe(true);
  });

  it('引文性回声误伤（命中全在代码区）不重试：单次调用直接降级，reason 带回声计量', async () => {
    // 标题 + 围栏内引用长日志行（echo ≥60% 但全是引文）：重试只会逼模型砍证据，直接降级
    const citationHeavy = [TITLES4, '```', long(0), long(1), long(2), '```'].join('\n');
    const summarize = vi.fn(async () => citationHeavy);
    const events: Array<Record<string, unknown>> = [];
    const engine = createCompactEngine();
    const out = await engine.compactMessages(messages, {
      mode: 'structure_only',
      protectHead: 0,
      protectTail: 0,
      summarizeFn: summarize,
      previousSummary: 'old handover',
      emit: (e) => events.push(e as never),
    });

    expect(summarize).toHaveBeenCalledTimes(1); // 不烧第二次全价请求
    expect(out.reason).toMatch(/^summarize_failed:contaminated_output:verbatim_echo:echo=\d+\/\d+chars$/);
    expect(out.summary).toBe('old handover'); // 旧摘要兜底，坏摘要不落盘
    const contamination = events.filter((e) => e.type === 'compact.contamination');
    expect(contamination).toHaveLength(1);
    expect(contamination[0]).toMatchObject({ verdict: 'verbatim_echo', attempt: 1, willRetry: false });
    expect(contamination[0]!.templateOk).toBe(true);
    // 修复⑤：被拒全文留痕（销毁前的证据）
    expect(String(contamination[0]!.rejectedText)).toContain('Evidence pointers');
  });

  it('可重试类走针对性重试：命中字面量进指令，二次干净即接受', async () => {
    const summarize = vi
      .fn(async (_m: LLMMessage[], _o?: unknown): Promise<string> => '')
      .mockResolvedValueOnce('继续干活：\n[ASSISTANT]\n再来一次调用工具')
      .mockResolvedValueOnce('1. Goal & status: ok\n2. Open items & commitments: 无\n3. Conclusions & decisions: 无\n4. Evidence pointers: 无');
    const engine = createCompactEngine();
    const out = await engine.compactMessages(messages, {
      mode: 'structure_only',
      protectHead: 0,
      protectTail: 0,
      summarizeFn: summarize,
    });

    expect(summarize).toHaveBeenCalledTimes(2);
    const retryTail = String((summarize.mock.calls[1]![0] as LLMMessage[]).at(-1)!.content);
    expect(retryTail).toContain('`[ASSISTANT]`'); // 命中字面量以反引号给出（F15 反自命中）
    expect(retryTail).toContain('quote such strings only inside backticks');
    expect(out.fresh).toBe(true);
  });

  it('二次仍污染 → 抛错信息带命中字面量，事件带命中片段 + 被拒全文', async () => {
    const summarize = vi.fn(async () => '继续干活：\n[TOOL]\n复读了一段');
    const events: Array<Record<string, unknown>> = [];
    const engine = createCompactEngine();
    const out = await engine.compactMessages(messages, {
      mode: 'structure_only',
      protectHead: 0,
      protectTail: 0,
      summarizeFn: summarize,
      emit: (e) => events.push(e as never),
    });

    expect(summarize).toHaveBeenCalledTimes(2);
    expect(out.reason).toContain('contaminated_output:transcript_shape:hit=[TOOL]');
    const contamination = events.filter((e) => e.type === 'compact.contamination');
    expect(contamination).toHaveLength(2);
    expect(contamination[0]).toMatchObject({ verdict: 'transcript_shape', attempt: 1, willRetry: true });
    expect(contamination[1]).toMatchObject({ verdict: 'transcript_shape', attempt: 2, willRetry: false });
    for (const e of contamination) {
      expect(Array.isArray(e.hitExcerpts)).toBe(true);
      expect(String(e.rejectedText)).toContain('复读了一段');
    }
  });

  it('reason 计量并列（评审 m3）：echo 与 hit 同时命中时两者都进 reason', async () => {
    // 无标题 + 零星形状命中 + 散文粘贴（echo ≥60%）：verbatim_echo 定性，但 hit 也要留痕
    const echoHeavy = `[TOOL]\n被引用的一行\n${[long(0), long(1), long(2)].join('\n')}`;
    const summarize = vi.fn(async () => echoHeavy);
    const engine = createCompactEngine();
    const out = await engine.compactMessages(messages, {
      mode: 'structure_only',
      protectHead: 0,
      protectTail: 0,
      summarizeFn: summarize,
      emit: () => {},
    });
    expect(out.reason).toMatch(/:echo=\d+\/\d+chars:hit=\[TOOL\]$/);
  });

  it('被拒全文留痕超上限：头+尾保全、显式省略标记（评审 m6）', async () => {
    const huge = `[TOOL]\n${'x'.repeat(70_000)}\ntail-evidence-line`;
    const summarize = vi.fn(async () => huge);
    const events: Array<Record<string, unknown>> = [];
    const engine = createCompactEngine();
    await engine.compactMessages(messages, {
      mode: 'structure_only',
      protectHead: 0,
      protectTail: 0,
      summarizeFn: summarize,
      emit: (e) => events.push(e as never),
    });
    const contamination = events.filter((e) => e.type === 'compact.contamination');
    const rejected = String(contamination[0]!.rejectedText);
    expect(rejected).toContain('compact gate capture'); // 显式省略标记（不静默截断）
    expect(rejected).toContain('tail-evidence-line'); // 尾锚定证据区保全
    expect(rejected.length).toBeLessThan(65_536 + 128);
  });
});
