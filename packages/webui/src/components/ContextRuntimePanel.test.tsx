// @vitest-environment jsdom
/**
 * ContextRuntimePanel — 压缩进行中「已等待 Ns」必须走秒（M-5，2026-11-07 评审）。
 *
 * 事故形态：provider 静默期没有任何新事件 → React 不重渲染 → elapsed 冻结在 0s，
 * 用户无法判断时间在流逝。修复 = compact.active 期间挂 1s tick 强制刷新。
 */
import { describe, it, expect, vi, afterEach } from 'vitest';
import { render, screen, cleanup, act, fireEvent } from '@testing-library/react';
import { ContextRuntimePanel } from './ContextRuntimePanel';
import type { InspectorState } from '@octopi-agent/gateway/web/runtime/store';
import type { ViewMode } from '@octopi-agent/gateway/web/conversation/types';

function inspectorWithCompact(startedAt: number): InspectorState {
  return {
    compact: {
      active: true,
      reason: 'proactive',
      phase: 'summarize',
      requestChars: 2_130_000,
      requestTokens: 750_000,
      timeoutMs: 300_000,
      startedAt,
    },
  } as unknown as InspectorState;
}

function renderPanel(inspector: InspectorState, viewMode: ViewMode = 'history') {
  return render(
    <ContextRuntimePanel
      inspector={inspector}
      viewMode={viewMode}
      runStatus="waiting"
      sessionId="s1"
      agentId="a1"
      connection="connected"
    />,
  );
}

/** 取当前渲染的「已等待 Ns」数字（compactText 渲染在多个槽位，取第一个）；不存在返回 undefined */
function elapsedOnScreen(): number | undefined {
  const nodes = screen.getAllByText(/已等待 \d+s/);
  const m = nodes[0]?.textContent?.match(/已等待 (\d+)s/);
  return m ? Number(m[1]) : undefined;
}

describe('ContextRuntimePanel 压缩 elapsed tick', () => {
  afterEach(() => {
    cleanup();
    vi.useRealTimers();
  });

  it('compact.active 期间「已等待 Ns」随秒推进（fake timers）', () => {
    vi.useFakeTimers();
    const startedAt = Date.now() - 3000;
    renderPanel(inspectorWithCompact(startedAt));

    const t0 = elapsedOnScreen();
    expect(t0).toBeDefined();

    act(() => {
      vi.advanceTimersByTime(2000);
    });
    const t1 = elapsedOnScreen();
    expect(t1, '1s tick 必须驱动数字走秒').toBe(t0! + 2);

    act(() => {
      vi.advanceTimersByTime(1000);
    });
    expect(elapsedOnScreen()).toBe(t1! + 1);
  });

  it('摘要请求体量显示 token 口径（不再把 JSON 字符数与顶栏 token 并排）', () => {
    vi.useFakeTimers();
    renderPanel(inspectorWithCompact(Date.now()));
    // 事故形态：面板曾显示「966K 字符」，与顶栏「341.2k tokens」量纲不同却视觉相当
    const text = screen.getAllByText(/摘要请求已发出/)[0]?.textContent ?? '';
    expect(text).toContain('750.0k tokens');
    expect(text).not.toMatch(/字符/);
  });

  it('缺 token 估算时降级显示字符并如实标注单位（不冒充 token）', () => {
    vi.useFakeTimers();
    const inspector = {
      compact: {
        active: true,
        reason: 'manual',
        phase: 'summarize',
        requestChars: 988_962,
        startedAt: Date.now(),
      },
    } as unknown as InspectorState;
    renderPanel(inspector);
    const text = screen.getAllByText(/摘要请求已发出/)[0]?.textContent ?? '';
    expect(text).toContain('966K 字符');
  });

  it('compact 不活跃时无 tick 文本（不泄漏「进行中」）', () => {
    vi.useFakeTimers();
    const inspector = {
      compact: { active: false, error: 'summarize_timeout:300000ms' },
    } as unknown as InspectorState;
    renderPanel(inspector);
    expect(screen.queryByText(/已等待/)).toBeNull();
  });

  it('视图模式取值本地化（history/runtime/hybrid → 历史/实时/混合）', () => {
    const cases: Array<[ViewMode, string]> = [
      ['history', '历史'],
      ['runtime', '实时'],
      ['hybrid', '混合'],
    ];
    for (const [mode, label] of cases) {
      renderPanel(inspectorWithCompact(Date.now()), mode);
      expect(screen.getByText(`视图模式: ${label}`)).toBeTruthy();
      cleanup();
    }
  });

  it('易变组渲染消息插槽子块并独立分账 usedSlotTokens', () => {
    const inspector = {
      compact: { active: false },
      contextLayers: {
        sessionId: 's1',
        systemBudget: 8000,
        usedTokens: 100,
        usedSnapshotTokens: 100,
        usedSlotTokens: 200,
        shares: {},
        enabledLayerIds: ['memory'],
        layers: [
          {
            id: 'memory',
            placement: 'snapshot',
            status: 'included',
            included: true,
            tokens: 100,
            priority: 30,
            order: 60,
            droppable: true,
          },
        ],
        messageSlots: [
          {
            tag: 'knowledge_grounding',
            status: 'included',
            included: true,
            tokens: 120,
            chars: 480,
            meta: { mode: 'inject', hitCount: 2 },
            preview: 'preview text',
          },
          {
            tag: 'session_attachments',
            status: 'included',
            included: true,
            tokens: 80,
            chars: 320,
            preview: 'attachment preview',
          },
        ],
      },
    } as unknown as InspectorState;

    renderPanel(inspector);
    expect(screen.getByText('消息插槽 · turn_context')).toBeTruthy();
    expect(screen.getByText('知识检索')).toBeTruthy();
    expect(screen.getByText('会话附件')).toBeTruthy();
    expect(screen.getByText('used · 插槽')).toBeTruthy();
    expect(screen.getAllByText(/knowledge_grounding/).length).toBeGreaterThan(0);
    expect(screen.getAllByText(/session_attachments/).length).toBeGreaterThan(0);
  });

  it('两条空插槽也渲染为插槽行（不隐藏），详情保留 query', () => {
    const inspector = {
      compact: { active: false },
      contextLayers: {
        sessionId: 's1',
        systemBudget: 8000,
        usedTokens: 100,
        usedSnapshotTokens: 100,
        query: '召回查询',
        shares: {},
        enabledLayerIds: ['memory'],
        layers: [
          {
            id: 'memory',
            placement: 'snapshot',
            status: 'included',
            included: true,
            tokens: 100,
            priority: 30,
            order: 60,
            droppable: true,
          },
        ],
        messageSlots: [
          {
            tag: 'knowledge_grounding',
            status: 'empty',
            included: false,
            tokens: 0,
            chars: 0,
            meta: { mode: 'none', query: '召回查询', hitCount: 0 },
          },
          {
            tag: 'session_attachments',
            status: 'empty',
            included: false,
            tokens: 0,
            chars: 0,
          },
        ],
      },
    } as unknown as InspectorState;
    renderPanel(inspector);
    expect(screen.getByText('消息插槽 · turn_context')).toBeTruthy();
    expect(screen.getByText('知识检索')).toBeTruthy();
    expect(screen.getByText('会话附件')).toBeTruthy();
    expect(screen.queryByText(/本轮未注入消息插槽/)).toBeNull();

    // 展开知识检索空插槽：meta 中仍有 query
    fireEvent.click(screen.getByText('knowledge_grounding'));
    expect(screen.getAllByText('召回查询').length).toBeGreaterThanOrEqual(1);
    cleanup();
  });

  it('wisdom/cognition/memory 层详情展示本轮召回 query', () => {
    const layerBase = {
      placement: 'snapshot',
      status: 'included',
      included: true,
      tokens: 10,
      priority: 30,
      order: 60,
      droppable: true,
    };
    const inspector = {
      compact: { active: false },
      contextLayers: {
        sessionId: 's1',
        systemBudget: 8000,
        usedTokens: 100,
        usedSnapshotTokens: 30,
        query: '为什么部署脚本失败了',
        shares: {},
        enabledLayerIds: ['wisdom', 'cognition', 'memory'],
        layers: [
          { ...layerBase, id: 'wisdom', content: '# 思维框架' },
          { ...layerBase, id: 'cognition', content: '# 相关概念' },
          { ...layerBase, id: 'memory', content: '# 相关记忆' },
        ],
      },
    } as unknown as InspectorState;
    renderPanel(inspector);
    for (const id of ['wisdom', 'cognition', 'memory']) {
      fireEvent.click(screen.getAllByText(id)[0]!);
      expect(screen.getAllByText('为什么部署脚本失败了').length).toBeGreaterThan(0);
    }
    cleanup();
  });

  it('旧快照缺 messageSlots 时保留显式空态兜底', () => {
    const inspector = {
      compact: { active: false },
      contextLayers: {
        sessionId: 's1',
        systemBudget: 8000,
        usedTokens: 100,
        usedSnapshotTokens: 100,
        shares: {},
        enabledLayerIds: ['memory'],
        layers: [
          {
            id: 'memory',
            placement: 'snapshot',
            status: 'included',
            included: true,
            tokens: 100,
            priority: 30,
            order: 60,
            droppable: true,
          },
        ],
      },
    } as unknown as InspectorState;
    renderPanel(inspector);
    expect(screen.getByText('消息插槽 · turn_context')).toBeTruthy();
    expect(screen.getByText(/本轮未注入消息插槽/)).toBeTruthy();
    cleanup();
  });
});
