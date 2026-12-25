/**
 * 租户管理面四面板（成员/registry agents/渠道绑定/知识挂载）共享工具：
 * client 工厂与错误分类口径单源（防四处复制漂移）。
 */

import { OctopiClient } from '@octopi-agent/gateway/web/sdk/client';
import { resolveDefaultBase } from '../gateway-base';
import { getConsoleKey, getRegistryToken } from '../console-key';

/**
 * 构造带双层凭据的 registry 管理 client。
 *
 * @returns OctopiClient 实例（apiKey 宿主闸 + X-Registry-Token 租户身份）
 */
export function makeRegistryClient(): OctopiClient {
  return new OctopiClient({
    baseUrl: resolveDefaultBase(),
    apiKey: getConsoleKey() || undefined,
    registryToken: getRegistryToken() || undefined,
  });
}

/**
 * 提取错误消息文本。
 *
 * @param err - 捕获的异常
 * @returns 人类可读消息
 */
export function errorMessage(err: unknown): string {
  return err instanceof Error ? err.message : String(err);
}

/**
 * 判定是否授权拒绝（registry_forbidden：需 admin / owner 权限）。
 *
 * @param err - 捕获的异常
 * @returns true = 授权拒绝（UI 转权限提示而非错误态）
 */
export function isForbiddenError(err: unknown): boolean {
  return errorMessage(err).includes('registry_forbidden');
}

/**
 * 当前是否持有租户身份（registryToken）。
 * 管理面端点前置要求 X-Registry-Token；无身份时面板不得发请求（否则 401 会被
 * 鉴权守卫误归因并整页 reload——评审 M2 的循环面），只渲染引导空态。
 *
 * @returns true = 无租户身份（面板应停在引导态）
 */
export function needsRegistryIdentity(): boolean {
  return !getRegistryToken();
}
