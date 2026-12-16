/**
 * JobNotifySpec → 发送路由解析（arch/notification-endpoints.md §4）。
 *
 * `{ instances }`：查通知端点注册表，**只有启用（enabled）且配对生效（paired）的
 * 端点才发**——配对码授权与停用开关两道闸都在这一处（arch/notification-endpoints.md §3.1）。
 * 过渡形状（旧 {channel,target}、单数 instance、'none' 魔法值）已删净（2026-12-17 拍板
 * 「不留过渡兼容」）——校验层显式拒，不进到这里。解析失败 fail-loud 返回 error
 * （进 JobRun.notifyError），绝不静默跳过。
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
 * （发送侧独立循环，错误聚合进 notifyError）。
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
  const ids = notify.instances;
  if (ids !== undefined) {
    return ids.map((id) => resolveOneEndpoint(id, endpoints));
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
