/**
 * 会话面板实时事件桥（判据单源）—— run 节点显式桥与 web store 消费侧共用。
 *
 * 背景：`session.task.*` / `session.schedule.*` 只发在构建侧本地 EventBus
 * （SessionTaskService / SessionScheduleService 直发），既不进 Runner 的
 * execute 流也不经 emitObserved/sink。两进程的可见性路径不同：
 *
 * - **run 节点（run-serve-child，生产执行腿）**：本地 bus 没有通用广播出口，
 *   必须显式桥到 notify('session_event')（gateway 侧再转 WS / 喂 hub）。
 *   漏桥的症状：UI 面板（任务 / 日程）要刷新页面（走 REST 重取）才看得到变化。
 * - **gateway 进程**：gatewayBus 有通用 WS 广播分支（构造器里 onAll，凡带
 *   sessionId 的非终态事件均 broadcastEvent），**不**再显式桥——重复注册只会
 *   双帧上 WS。
 *
 * 判据与消费侧保持前缀对称（web/runtime/store.ts 以 `session.task.` /
 * `session.schedule.` 前缀认领事件）：新增子类型两端自动贯通，不再需要手工
 * 同步转发清单（此前 gateway / run-serve-child 各维护一份类型列表，已发生漂移）。
 */

import type {
  AgentEvent,
  Disposable,
  EventBus,
} from '@octopi-agent/core/primitives/event-bus.js';

/**
 * 判断事件类型是否属于「会话面板实时事件」（run 节点须显式桥接转发）。
 *
 * @param type 事件类型字符串
 * @returns 命中 `session.task.` / `session.schedule.` 前缀时为 true
 */
export function isSessionPanelBridgeEvent(type: string): boolean {
  return type.startsWith('session.task.') || type.startsWith('session.schedule.');
}

/**
 * 把会话面板事件从本地总线桥接到 forward（notify / WS 广播）。
 * 每条总线**注册一次**（桥是 bus 级、与 agent 无关；挂 per-agent 钩子会叠加
 * listener，同一事件被转发 N 份）。
 *
 * @param bus 构建侧本地事件总线（进程单例）
 * @param forward 逐事件回调；sessionId 缺失的事件由回调自行丢弃
 * @param extraTypes 额外按**精确类型**转发的事件（不做前缀匹配，如 run.scope.llm）
 * @returns 订阅句柄（dispose 取消转发）
 */
export function bridgeSessionPanelEvents(
  bus: EventBus,
  forward: (event: AgentEvent) => void,
  extraTypes: readonly string[] = [],
): Disposable {
  return bus.onAll((event) => {
    if (isSessionPanelBridgeEvent(event.type) || extraTypes.includes(event.type)) {
      forward(event);
    }
  });
}
