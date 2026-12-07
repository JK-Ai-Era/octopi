/**
 * OP-RECALL-3 R1 query 新鲜度契约
 *
 * - trigger 直传优先于 messages 回看（消息面缺位/压缩保留/重建漂移免疫——t27/t28 类疑点的契约防线）
 * - 薄应答沿 extractLayerQuery 回退语义（更早意图 + topicHints）
 * - manifest.query / querySource 是装配日志单源（归因窗口与装配实录事件共用）
 */

import { describe, it, expect } from 'vitest';
import {
  extractLayerQuery,
  extractLayerQueryWithSource,
} from '@octopi-agent/engine/harness/context/layer-types.js';
import { createDefaultSystemPromptAssembler } from '@octopi-agent/engine/harness/context/index.js';
import type { Message } from '@octopi-agent/core/types.js';
import type { WisdomStore, WisdomInjectPick } from '@octopi-agent/engine/harness/memory/types.js';

const user = (text: string): Message => ({ role: 'user', content: text, timestamp: 1 });

describe('extractLayerQueryWithSource 来源标注', () => {
  it('非薄最近消息 → messages', () => {
    const r = extractLayerQueryWithSource([user('部署脚本挂了怎么查')]);
    expect(r).toEqual({ text: '部署脚本挂了怎么查', source: 'messages' });
  });

  it('薄应答 → fallback（拼更早意图 + 任务线索）', () => {
    const r = extractLayerQueryWithSource([user('部署脚本挂了怎么查'), user('好')], {
      topicHints: '运维任务',
    });
    expect(r.source).toBe('fallback');
    expect(r.text).toContain('部署脚本挂了怎么查');
    expect(r.text).toContain('运维任务');
  });

  it('无用户消息：仅任务线索 → topicHints；全无 → empty', () => {
    expect(extractLayerQueryWithSource([], { topicHints: '任务A' })).toEqual({
      text: '任务A',
      source: 'topicHints',
    });
    expect(extractLayerQueryWithSource([])).toEqual({ text: '', source: 'empty' });
  });

  it('extractLayerQuery 与 WithSource 单源同文本', () => {
    const msgs = [user('部署脚本挂了怎么查'), user('好')];
    expect(extractLayerQuery(msgs, { topicHints: 'h' })).toBe(
      extractLayerQueryWithSource(msgs, { topicHints: 'h' }).text,
    );
  });
});

describe('装配面 query 新鲜度契约', () => {
  /** 假 WisdomStore：记录层实际收到的 query 文本 */
  function mkWisdom(): { store: WisdomStore; texts: string[] } {
    const texts: string[] = [];
    const store = {
      selectForInjection: async (q: { text: string }) => {
        texts.push(q.text);
        return [] as WisdomInjectPick[];
      },
      touchApplied: async () => {},
    } as unknown as WisdomStore;
    return { store, texts };
  }

  async function assembleWith(input: {
    query?: string;
    messages?: Message[];
    topicHints?: string;
  }): Promise<{ query?: string; querySource?: string; texts: string[] }> {
    const { store, texts } = mkWisdom();
    const assembler = createDefaultSystemPromptAssembler({ wisdomStore: store });
    const out = await assembler.assemble({
      sessionId: 's',
      messages: input.messages ?? [],
      ...(input.query === undefined ? {} : { query: input.query }),
      persona: 'p',
      contextWindow: 8000,
      ...(input.topicHints === undefined ? {} : { topicHints: input.topicHints }),
    });
    return { query: out.manifest?.query, querySource: out.manifest?.querySource, texts };
  }

  it('t27 类回归：消息面缺位时 trigger 直传仍然作 query', async () => {
    const r = await assembleWith({ query: '现在 cognition 层的召回逻辑是什么', messages: [] });
    expect(r.querySource).toBe('trigger');
    expect(r.query).toBe('现在 cognition 层的召回逻辑是什么');
    expect(r.texts).toEqual(['现在 cognition 层的召回逻辑是什么']);
  });

  it('t28 类回归：trigger 优先于陈旧消息面（紧邻的上一轮话语不许挤占）', async () => {
    const r = await assembleWith({
      query: '新问题：cognition 检索质量',
      messages: [user('更早的问题'), user('上一轮的旧问题')],
    });
    expect(r.querySource).toBe('trigger');
    expect(r.texts).toEqual(['新问题：cognition 检索质量']);
  });

  it('正常路径零变化：trigger 与消息回看同文本 ⇒ 与 extractLayerQuery 一致', async () => {
    const msgs = [user('部署脚本挂了怎么查')];
    const r = await assembleWith({ query: '部署脚本挂了怎么查', messages: msgs });
    expect(r.query).toBe(extractLayerQuery(msgs));
    expect(r.querySource).toBe('trigger');
  });

  it('长 trigger 按 600 字契约截断（层 query 是检索摘录不是全文）', async () => {
    const long = 'x'.repeat(2000);
    const r = await assembleWith({ query: long, messages: [] });
    expect(r.query).toBe('x'.repeat(600));
    expect(r.texts).toEqual(['x'.repeat(600)]);
  });

  it('非薄 trigger 不追加 topicHints（独立新问题不掺任务语料）', async () => {
    const r = await assembleWith({
      query: '新问题：部署脚本',
      messages: [],
      topicHints: '任务C',
    });
    expect(r.query).toBe('新问题：部署脚本');
    expect(r.querySource).toBe('trigger');
    expect(r.texts).toEqual(['新问题：部署脚本']);
  });

  it('退化薄应答（无补剂）记 thin，与 fallback 区分归因', async () => {
    const r = await assembleWith({ query: '好', messages: [user('好')] });
    expect(r.querySource).toBe('thin');
    expect(r.texts).toEqual(['好']);
  });

  it('无 trigger：沿消息回看（source=messages）', async () => {
    const r = await assembleWith({ messages: [user('部署脚本挂了怎么查')] });
    expect(r.querySource).toBe('messages');
    expect(r.texts).toEqual(['部署脚本挂了怎么查']);
  });

  it('薄应答 trigger：回退语义保留（更早意图 + topicHints，source=fallback）', async () => {
    const r = await assembleWith({
      query: '好',
      messages: [user('部署脚本挂了怎么查'), user('好')],
      topicHints: '运维任务',
    });
    expect(r.querySource).toBe('fallback');
    expect(r.texts).toHaveLength(1);
    expect(r.texts[0]).toContain('部署脚本挂了怎么查');
    expect(r.texts[0]).toContain('运维任务');
  });

  it('薄应答无更早意图：仅任务线索（source=topicHints）', async () => {
    const r = await assembleWith({ query: '继续', messages: [user('继续')], topicHints: '任务B' });
    expect(r.querySource).toBe('topicHints');
    expect(r.texts).toEqual(['继续\n任务B']);
  });
});
