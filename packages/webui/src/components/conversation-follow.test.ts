import { describe, it, expect } from 'vitest';
import {
  BOTTOM_FOLLOW_THRESHOLD_PX,
  PIN_ANCHOR_TOLERANCE_PX,
  initialScrollFollow,
  reduceScrollEvent,
  type ScrollFollowState,
} from './conversation-follow';

/** 模拟已钉底的容器：scrollTop 已被浏览器钳到 scrollHeight - clientHeight */
function pinned(height: number, clientHeight = 800): ScrollFollowState & { bottom: number } {
  const bottom = height - clientHeight;
  return {
    stickToBottom: true,
    pinnedScrollTop: bottom,
    pinnedScrollHeight: height,
    bottom,
  };
}

describe('reduceScrollEvent（会话流粘底跟随意图）', () => {
  it('内容长高把底部推远、视口未动：保持跟随并请求重钉底（并发工具卡片回归）', () => {
    // 钉底时高 1000（bottom=200），随后多个工具卡片插入长到 1300；
    // scroll 事件此刻才派发：距底 300 > 阈值，但视口未上移且内容长高 → 不得判成用户上滑
    const state = pinned(1000);
    const next = reduceScrollEvent(state, {
      scrollTop: state.bottom,
      scrollHeight: 1300,
      clientHeight: 800,
    });
    expect(next.stickToBottom).toBe(true);
    expect(next.repin).toBe(true);
    expect(next.pinnedScrollTop).toBe(state.bottom);
  });

  it('内容长高后用户只回退 1px：仍视为内容增长，继续跟随', () => {
    const state = pinned(1000);
    const next = reduceScrollEvent(state, {
      scrollTop: state.bottom - PIN_ANCHOR_TOLERANCE_PX,
      scrollHeight: 1300,
      clientHeight: 800,
    });
    expect(next.stickToBottom).toBe(true);
    expect(next.repin).toBe(true);
  });

  it('用户滚离底部（内容未长高）：打断跟随并清空参考', () => {
    const state = pinned(1000);
    const next = reduceScrollEvent(state, {
      scrollTop: state.bottom - 300,
      scrollHeight: 1000,
      clientHeight: 800,
    });
    expect(next.stickToBottom).toBe(false);
    expect(next.repin).toBe(false);
    expect(next.pinnedScrollTop).toBeNull();
    expect(next.pinnedScrollHeight).toBeNull();
  });

  it('内容未长高、用户缓慢上滑翻过阈值后立即打断（不被增长判定弹回）', () => {
    const start = pinned(5800);
    let state: ScrollFollowState = start;
    // 距底 ≤ 阈值内：保持跟随并前移参考（轻微滚动被阈值吸收）
    for (let d = 1; d <= BOTTOM_FOLLOW_THRESHOLD_PX; d++) {
      const next = reduceScrollEvent(state, {
        scrollTop: start.bottom - d,
        scrollHeight: 5800,
        clientHeight: 800,
      });
      expect(next.stickToBottom).toBe(true);
      expect(next.repin).toBe(false);
      state = next;
    }
    // 越过阈值 1px：内容高度没变 → 确实是用户上滑，必须停下来，不得弹回底部
    const past = reduceScrollEvent(state, {
      scrollTop: start.bottom - BOTTOM_FOLLOW_THRESHOLD_PX - 1,
      scrollHeight: 5800,
      clientHeight: 800,
    });
    expect(past.stickToBottom).toBe(false);
    expect(past.repin).toBe(false);
  });

  it('内容长高 + 用户上滑：视口确实上移后打断跟随', () => {
    const state = pinned(1000);
    const next = reduceScrollEvent(state, {
      scrollTop: state.bottom - 100,
      scrollHeight: 1300,
      clientHeight: 800,
    });
    expect(next.stickToBottom).toBe(false);
  });

  it('用户手动回到底部恢复跟随并重建参考', () => {
    const state: ScrollFollowState = {
      stickToBottom: false,
      pinnedScrollTop: null,
      pinnedScrollHeight: null,
    };
    const next = reduceScrollEvent(state, {
      scrollTop: 500,
      scrollHeight: 1300,
      clientHeight: 800,
    });
    expect(next.stickToBottom).toBe(true);
    expect(next.repin).toBe(false);
    expect(next.pinnedScrollTop).toBe(500);
    expect(next.pinnedScrollHeight).toBe(1300);
  });

  it('不跟随时距底仍远：保持不跟随', () => {
    const next = reduceScrollEvent(
      { stickToBottom: false, pinnedScrollTop: null, pinnedScrollHeight: null },
      { scrollTop: 100, scrollHeight: 2000, clientHeight: 800 },
    );
    expect(next.stickToBottom).toBe(false);
  });

  it('内容收缩被钳回底部：仍在底部，保持跟随', () => {
    const state = pinned(1000);
    const next = reduceScrollEvent(state, {
      scrollTop: 100, // 新 max = 900 - 800 = 100
      scrollHeight: 900,
      clientHeight: 800,
    });
    expect(next.stickToBottom).toBe(true);
    expect(next.repin).toBe(false);
  });

  it('跟随态缺少参考（尚未钉底）：按距底阈值判定，不吞用户上滑', () => {
    const state = initialScrollFollow();
    const atThreshold = reduceScrollEvent(state, {
      scrollTop: 1800 - 800 - BOTTOM_FOLLOW_THRESHOLD_PX,
      scrollHeight: 1800,
      clientHeight: 800,
    });
    expect(atThreshold.stickToBottom).toBe(true);

    const pastThreshold = reduceScrollEvent(state, {
      scrollTop: 1800 - 800 - BOTTOM_FOLLOW_THRESHOLD_PX - 1,
      scrollHeight: 1800,
      clientHeight: 800,
    });
    expect(pastThreshold.stickToBottom).toBe(false);
  });

  it('follow=false 时残留参考不得吞事件：一律按距底重算（可回底恢复）', () => {
    const stale: ScrollFollowState = {
      stickToBottom: false,
      pinnedScrollTop: 5000,
      pinnedScrollHeight: 6300,
    };
    const away = reduceScrollEvent(stale, { scrollTop: 5000, scrollHeight: 6300, clientHeight: 800 });
    expect(away.stickToBottom).toBe(false);
    expect(away.pinnedScrollTop).toBeNull();
    const backToBottom = reduceScrollEvent(stale, { scrollTop: 5500, scrollHeight: 6300, clientHeight: 800 });
    expect(backToBottom.stickToBottom).toBe(true);
  });
});
