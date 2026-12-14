/**
 * JobNotifySpec → 发送路由解析（arch/notification-endpoints.md §4）。
 *
 * 新形状 `{ instance }`：查通知端点注册表，**只有启用（enabled）且配对生效（paired）的
 * 端点才发**——配对码授权与停用开关两道闸都在这一处（arch/notification-endpoints.md §3.1）。
 * 旧形状 `{ channel, target }` 只读兼容原样路由（无隐式重写，升级提示在 JobService.open
 * 的启动告警）。解析失败 fail-loud 返回 error（进 JobRun.notifyError），绝不静默跳过——
 * 连"旧形状声明了 channel 却没有 target"也是 error 而不是 skip。
 */

import type { JobNotifySpec } from '../jobs/types.js';
import type { EndpointRegistry } from './registry.js';

/** 解析结果：skip=不通知 | route=可发送 | error=fail-loud 进 notifyError */
export type NotifyResolution =
  | { kind: 'skip' }
  | { kind: 'route'; channel: string; target: string }
  | { kind: 'error'; error: string };

/**
 * 解析任务通知到渠道发送路由（多渠道版）。
 *
 * `instances` 多选逐项解析，**每项独立成败**——一个端点坏/未配对不影响其余端点
 * （发送侧独立循环，错误聚合进 notifyError）。`instance` 单数（早期形状）与旧形状
 * `{channel,target}` 只读兼容、归一化为单项数组。
 *
 * @param notify - 任务通知声明（缺省/none = 不通知）
 * @param endpoints - 通知端点注册表（instance(s) 形状解析用）
 * @returns 逐项解析结果数组（空数组 = 不通知）；route 的 channel/target 直接喂 adapter.send
 */
export function resolveJobNotifyRoutes(
  notify: JobNotifySpec | undefined,
  endpoints: EndpointRegistry | undefined,
): NotifyResolution[] {
  if (!notify) return [];
  const ids =
    notify.instances !== undefined
      ? notify.instances
      : notify.instance !== undefined
        ? [notify.instance]
        : undefined;
  if (ids !== undefined) {
    return ids.map((id) => resolveOneEndpoint(id, endpoints));
  }
  if (notify.channel !== undefined && notify.channel !== 'none') {
    // 旧形状只读兼容；声明了 channel 却没有 target = 声明残缺 → error（不当"未配置"吞）
    if (!notify.target) {
      return [{ kind: 'error', error: `notify_target_missing: ${notify.channel}` }];
    }
    return [{ kind: 'route', channel: notify.channel, target: notify.target }];
  }
  return [];
}

function resolveOneEndpoint(
  id: string,
  endpoints: EndpointRegistry | undefined,
): NotifyResolution {
  if (!endpoints) {
    return { kind: 'error', error: `endpoint_registry_unavailable: ${id}` };
  }
  let record;
  try {
    record = endpoints.read(id);
  } catch (err) {
    // id 形状非法（containment 护栏拒绝）/ 文件损坏 / IO 失败都算解析失败——
    // fail-loud 进 notifyError，错误里带上端点 id 与原因（可行动诊断）
    return {
      kind: 'error',
      error: `endpoint_invalid: ${id}: ${err instanceof Error ? err.message : String(err)}`,
    };
  }
  if (!record) return { kind: 'error', error: `endpoint_not_found: ${id}` };
  const endpoint = record.endpoint;
  if (!endpoint.enabled) {
    return { kind: 'error', error: `endpoint_disabled: ${id}` };
  }
  const pairing = endpoint.pairing;
  if (pairing.state !== 'paired') {
    return { kind: 'error', error: `endpoint_not_paired: ${id} (${pairing.state})` };
  }
  return { kind: 'route', channel: endpoint.channel, target: endpoint.target };
}

/**
 * 单路由解析（兼容面：`instance` 单数/旧形状/none 的一对一语义）。
 * 多选场景请用 resolveJobNotifyRoutes。
 *
 * @param notify - 任务通知声明（缺省/none = 不通知）
 * @param endpoints - 通知端点注册表
 * @returns 解析结果（route 的 channel/target 直接喂 adapter.send）
 */
export function resolveJobNotifyRoute(
  notify: JobNotifySpec | undefined,
  endpoints: EndpointRegistry | undefined,
): NotifyResolution {
  const results = resolveJobNotifyRoutes(notify, endpoints);
  if (results.length === 0) return { kind: 'skip' };
  if (results.length === 1) return results[0]!;
  // 多路由被当单路由消费（不应发生）：fail-loud 而不是悄悄取第一个
  return {
    kind: 'error',
    error: `notify_multi_route_unsupported: ${results.length} routes resolved; use resolveJobNotifyRoutes`,
  };
}
