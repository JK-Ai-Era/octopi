/**
 * 从 ModelsConfig.rerank 创建 RerankProvider
 *
 * 配置放在 models 下：knowledge / memory 共用。
 * 未配置或 enabled=false 时返回 null，检索侧维持融合排序。
 *
 * 鉴权语义（对齐 embedding-from-models）：
 * - `rerank.apiKey` 为 `""`：强制无鉴权（即使 provider 有 key）
 * - `rerank.apiKey` 未写出且配置了 `provider`：继承该 provider 的 apiKey
 * - 两者都没有：无鉴权
 *
 * 类型推断（对齐 embedding 的 inferType）：显式 `type` 优先；未写出但带
 * `request` 映射 = 全自定义协议（http）；否则缺省 cohere。
 *
 * @module
 */

import type { ModelsConfig, ModelProviderConfig, RerankModelConfig } from '../../../config.js';
import { createRerankProvider, type RerankConfig, type RerankProvider } from './rerank.js';

/**
 * 从 models.rerank 解析 baseUrl / apiKey / 协议方言（可引用 models.providers）。
 *
 * @param rerank - rerank 配置节点
 * @param providers - models.providers（provider 引用的继承源）
 * @returns 解析后的端点/凭据/协议方言
 */
export function resolveRerankEndpoint(
  rerank: RerankModelConfig,
  providers?: Record<string, ModelProviderConfig>,
): { baseUrl?: string; apiKey?: string; type: NonNullable<RerankModelConfig['type']> } {
  let baseUrl = rerank.baseUrl;
  let apiKey = rerank.apiKey;

  if (rerank.provider && providers?.[rerank.provider]) {
    const p = providers[rerank.provider];
    baseUrl = baseUrl ?? p.baseUrl;
    if (apiKey === undefined) apiKey = p.apiKey;
  }

  return { baseUrl, apiKey, type: inferType(rerank) };
}

function inferType(rerank: RerankModelConfig): NonNullable<RerankModelConfig['type']> {
  if (rerank.type) return rerank.type;
  // 全自定义映射 = 显式协议形态（与 embedding inferType 同判）；仅覆盖 path 仍算方言内改道
  if (rerank.request) return 'http';
  return 'cohere';
}

/**
 * 判断 models.rerank 是否启用重排路径。
 */
export function isRerankEnabled(models?: ModelsConfig | null): boolean {
  const rr = models?.rerank;
  if (!rr?.model) return false;
  return rr.enabled !== false;
}

/**
 * 创建 RerankProvider。
 *
 * @returns 未启用时 provider 为 null（检索维持融合排序）
 * @throws 配置启用但缺 baseUrl（且 provider 也未提供）时 fail-loud
 */
export function createRerankProviderFromModels(models?: ModelsConfig | null): RerankProvider | null {
  if (!isRerankEnabled(models)) return null;
  const rr = models!.rerank!;

  const { baseUrl, apiKey, type } = resolveRerankEndpoint(rr, models?.providers);
  const config: RerankConfig = {
    type,
    model: rr.model,
    baseUrl,
    endpoint: baseUrl,
    path: rr.path,
    apiKey: apiKey ?? '',
    apiKeyHeader: rr.apiKeyHeader,
    apiKeyPrefix: rr.apiKeyPrefix,
    headers: rr.headers,
    request: rr.request,
    topN: rr.topN,
    timeoutMs: rr.timeoutMs,
  };
  return createRerankProvider(config);
}

/**
 * boot 接线用：创建失败（配置错）显式降级为 null——仅吞创建期配置错，
 * 经 onWarn 上报（缺省 console.warn），检索退融合排序，服务不因 rerank 配置损坏而起不来。
 * 运行期重排故障不在此路径（KnowledgeRetriever 按批降级并告警）。
 */
export function tryCreateRerankProviderFromModels(
  models?: ModelsConfig | null,
  onWarn: (msg: string) => void = console.warn,
): RerankProvider | null {
  try {
    return createRerankProviderFromModels(models);
  } catch (err) {
    onWarn(
      `[knowledge] rerank provider disabled: ${err instanceof Error ? err.message : String(err)}`,
    );
    return null;
  }
}
