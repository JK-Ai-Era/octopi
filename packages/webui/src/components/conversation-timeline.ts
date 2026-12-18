/**
 * 会话时间线合并（纯逻辑）。
 *
 * 会话条目（`conversationItems`）的顺序是服务端消息序列 / 事件到达序列的权威顺序，
 * 不得用 createdAt 重排：history 条目时间戳来自服务端消息时间，live 条目来自浏览器
 * Date.now()（并发工具 burst 还会同毫秒），混排会把最新返回结果插到执行过程前面，
 * 或在视口上方插入新节点导致滚动锚定位移、误杀粘底跟随。
 *
 * 辅助节点（审批 / 提问 / 错误卡 / Client Tool / 文件 / WebView）按时间与主序列交错，
 * 但只插入在会话条目之间——会话条目自身永远保持传入顺序。
 */

export interface TimelineNode {
  id: string;
  at: number;
  node: unknown;
}

function safeAt(at: number): number {
  return Number.isFinite(at) ? at : Number.POSITIVE_INFINITY;
}

/**
 * 合并会话条目与辅助节点。
 *
 * @param conversation 会话条目（保持原数组顺序，不重排）
 * @param aux 辅助节点（按 at 升序稳定排序后，插入到第一个 at ≥ 会话节点 at 的位置）
 * @returns 合并后的节点序列（会话条目顺序不变）
 */
export function mergeTimelineNodes<T extends TimelineNode>(
  conversation: readonly T[],
  aux: readonly T[],
): T[] {
  const orderedAux = aux
    .map((node, index) => ({ node, index }))
    .sort((a, b) => safeAt(a.node.at) - safeAt(b.node.at) || a.index - b.index)
    .map((x) => x.node);

  const merged: T[] = [];
  let ai = 0;
  for (const item of conversation) {
    const at = safeAt(item.at);
    while (ai < orderedAux.length && safeAt(orderedAux[ai]!.at) <= at) {
      merged.push(orderedAux[ai]!);
      ai += 1;
    }
    merged.push(item);
  }
  while (ai < orderedAux.length) {
    merged.push(orderedAux[ai]!);
    ai += 1;
  }
  return merged;
}
