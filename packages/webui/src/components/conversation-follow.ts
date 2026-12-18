/**
 * 会话流“粘底跟随”状态归约（纯逻辑；DOM 滚动由 ChatWorkspace 执行）。
 *
 * 语义：stickToBottom 表达用户意图“跟随最新输出”。只有用户把视口滚离底部才打断跟随；
 * 内容长高把底部推远不是用户意图，必须继续跟随并重钉底。
 *
 * 归属依据由「位置 + 内容高度」两条事实组成：
 * - pinnedScrollTop：最近一次钉底/确认在底部时的实际 scrollTop；
 * - pinnedScrollHeight：同一时刻内容总高度。
 * 跟随中的 scroll 事件：
 * - 距底 ≤ 阈值：仍在底部（含用户轻滚/布局回缩后回到底部）→ 保持跟随并前移参考；
 * - 视口未向上移动（scrollTop ≥ 参考 - 容差）且内容长高（scrollHeight > 参考高度）：
 *   是内容/布局增长或滚动锚定把底部推远 → 保持跟随并让调用方立即重钉底；
 * - 其余：用户确实把视口滚离底部 → 打断跟随；距底 ≤ 阈值时自然恢复。
 * 只看「距底距离」会在并发工具卡片批量插入后把自家回响/内容增长误判成用户上滑，
 * 使后续输出停在视口外且跟随永久停摆（v0.118 的锚点方案在锚点被清空/内容略动后仍会触发）。
 */

export interface ScrollMetrics {
  scrollTop: number;
  scrollHeight: number;
  clientHeight: number;
}

export interface ScrollFollowState {
  /** 用户意图：跟随输出滚到底（用户上滑后 false；回到底部或新一轮回复恢复 true） */
  stickToBottom: boolean;
  /** 最近一次钉底/确认在底部时的 scrollTop；跟随态下尽量保持非 null */
  pinnedScrollTop: number | null;
  /** 最近一次钉底/确认在底部时的 scrollHeight（用于区分内容增长与用户上移） */
  pinnedScrollHeight: number | null;
}

export interface ScrollFollowResult extends ScrollFollowState {
  /** 内容长高把底部推远（视口未上移）：调用方应立即重新钉底 */
  repin: boolean;
}

/** 距底部 ≤ 该阈值视为“在底部”：轻微布局抖动不打断跟随 */
export const BOTTOM_FOLLOW_THRESHOLD_PX = 48;

/** 与参考位置误差 ≤ 该阈值的 scrollTop 变化视为“视口未向上移动”（布局漂移/自家回响） */
export const PIN_ANCHOR_TOLERANCE_PX = 2;

/** 跟随态初始状态（打开会话/新一轮回复时恢复） */
export function initialScrollFollow(): ScrollFollowState {
  return { stickToBottom: true, pinnedScrollTop: null, pinnedScrollHeight: null };
}

/**
 * scroll 事件的跟随意图归约。
 *
 * @param state 当前跟随状态
 * @param metrics 事件发生时滚动容器的度量
 * @returns 归约后的跟随状态与是否需要重钉底（不可变；调用方整体替换）
 */
export function reduceScrollEvent(
  state: ScrollFollowState,
  metrics: ScrollMetrics,
): ScrollFollowResult {
  const { scrollTop, scrollHeight, clientHeight } = metrics;
  const maxScrollTop = Math.max(0, scrollHeight - clientHeight);
  const distanceToBottom = maxScrollTop - scrollTop;
  const atBottom = distanceToBottom <= BOTTOM_FOLLOW_THRESHOLD_PX;

  if (!state.stickToBottom) {
    // 不跟随：只有用户回到底部才恢复；恢复即以当前位置为参考
    return atBottom
      ? { stickToBottom: true, pinnedScrollTop: scrollTop, pinnedScrollHeight: scrollHeight, repin: false }
      : { stickToBottom: false, pinnedScrollTop: null, pinnedScrollHeight: null, repin: false };
  }

  if (atBottom) {
    // 仍在底部：跟随并前移参考（供后续增长/用户滚动比对）
    return { stickToBottom: true, pinnedScrollTop: scrollTop, pinnedScrollHeight: scrollHeight, repin: false };
  }

  const refTop = state.pinnedScrollTop;
  const refHeight = state.pinnedScrollHeight;
  if (refTop !== null && refHeight !== null) {
    const contentGrew = scrollHeight > refHeight;
    const movedUp = scrollTop < refTop - PIN_ANCHOR_TOLERANCE_PX;
    if (contentGrew && !movedUp) {
      // 内容长高（卡片追加/布局变化/滚动锚定）把底部推远，视口未向上移动：继续跟随并重钉底
      return { stickToBottom: true, pinnedScrollTop: refTop, pinnedScrollHeight: refHeight, repin: true };
    }
    // 内容高度未增长却距底变远，或视口确实上移：按用户滚离底部处理
    return { stickToBottom: false, pinnedScrollTop: null, pinnedScrollHeight: null, repin: false };
  }

  // 跟随态缺少参考（初始/旧状态，尚未钉过底）：无增长证据可依，按距底判定——
  // 已超阈值视为用户滚离，不吞用户意图（正常接线在每次钉底后都会写入参考）。
  return { stickToBottom: false, pinnedScrollTop: null, pinnedScrollHeight: null, repin: false };
}
