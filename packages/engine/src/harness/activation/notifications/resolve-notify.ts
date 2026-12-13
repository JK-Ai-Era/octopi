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
 * 解析任务通知到渠道发送路由
 *
 * @param notify - 任务通知声明（缺省/none = 不通知）
 * @param endpoints - 通知端点注册表（instance 形状解析用）
 * @returns 解析结果（route 的 channel/target 直接喂 adapter.send）
 */
export function resolveJobNotifyRoute(
  notify: JobNotifySpec | undefined,
  endpoints: EndpointRegistry | undefined,
): NotifyResolution {
  if (!notify) return { kind: 'skip' };
  if (notify.instance !== undefined) {
    const id = notify.instance;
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
  if (notify.channel !== undefined && notify.channel !== 'none') {
    // 旧形状只读兼容；声明了 channel 却没有 target = 声明残缺 → error（不当"未配置"吞）
    if (!notify.target) {
      return { kind: 'error', error: `notify_target_missing: ${notify.channel}` };
    }
    return { kind: 'route', channel: notify.channel, target: notify.target };
  }
  return { kind: 'skip' };
}
