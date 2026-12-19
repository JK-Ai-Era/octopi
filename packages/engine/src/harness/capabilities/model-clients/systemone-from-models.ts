/**
 * 从 ModelsConfig.decision 创建 SystemOneClient
 *
 * 配置放在 models 下：recall 门控 / RAG 后置判断 / 路由分派等微决策共用。
 * 未配置或 enabled=false 时返回 null，消费点维持现有路径（可降级）。
 *
 * 鉴权语义（对齐 rerank-from-models）：
 * - `decision.apiKey` 为 `""`：强制无鉴权（即使 provider 有 key）
 * - `decision.apiKey` 未写出且配置了 `provider`：继承该 provider 的 apiKey
 * - 两者都没有：无鉴权
 *
 * @module
 */

import type { DecisionModelConfig, ModelProviderConfig, ModelsConfig } from '../../../config.js';
import {
  createSystemOneClient,
  type SystemOneClient,
  type SystemOneConfig,
} from './systemone.js';

export { warmUpSystemOneClient, SYSTEMONE_WARMUP_TIMEOUT_MS } from './systemone.js';

/**
 * 从 models.decision 解析 baseUrl / apiKey（可引用 models.providers）。
 *
 * @param decision - decision 配置节点
 * @param providers - models.providers（provider 引用的继承源）
 * @returns 解析后的端点/凭据
 */
export function resolveDecisionEndpoint(
  decision: DecisionModelConfig,
  providers?: Record<string, ModelProviderConfig>,
): { baseUrl?: string; apiKey?: string } {
  let baseUrl = decision.baseUrl;
  let apiKey = decision.apiKey;

  if (decision.provider && providers?.[decision.provider]) {
    const p = providers[decision.provider];
    baseUrl = baseUrl ?? p.baseUrl;
    if (apiKey === undefined) apiKey = p.apiKey;
  }

  return { baseUrl, apiKey };
}

/**
 * models.decision 启用线索判据（唯一实现点：引擎工厂 / config-apply / WebUI 校验共用）。
 * trim 后 model / baseUrl / provider 任一非空即视为已配置（单模型托管可不写 model）。
 */
export function hasDecisionClue(decision: {
  model?: unknown;
  baseUrl?: unknown;
  provider?: unknown;
}): boolean {
  const nonEmpty = (v: unknown): boolean => typeof v === 'string' && v.trim().length > 0;
  return nonEmpty(decision.model) || nonEmpty(decision.baseUrl) || nonEmpty(decision.provider);
}

/**
 * 判断 models.decision 是否启用决策路径。
 */
export function isDecisionEnabled(models?: ModelsConfig | null): boolean {
  const d = models?.decision;
  if (!d) return false;
  if (d.enabled === false) return false;
  return hasDecisionClue(d);
}

/**
 * 创建 SystemOneClient。
 *
 * @returns 未启用时为 null（消费点维持现有路径）
 * @throws 配置启用但缺 baseUrl（且 provider 也未提供）时 fail-loud
 */
export function createSystemOneClientFromModels(
  models?: ModelsConfig | null,
): SystemOneClient | null {
  if (!isDecisionEnabled(models)) return null;
  const d = models!.decision!;

  const { baseUrl, apiKey } = resolveDecisionEndpoint(d, models?.providers);
  const config: SystemOneConfig = {
    type: 'systemone',
    model: d.model,
    baseUrl,
    endpoint: baseUrl,
    path: d.path,
    apiKey: apiKey ?? '',
    apiKeyHeader: d.apiKeyHeader,
    apiKeyPrefix: d.apiKeyPrefix,
    headers: d.headers,
    maxQuestions: d.maxQuestions,
    timeoutMs: d.timeoutMs,
  };
  return createSystemOneClient(config);
}

/**
 * boot 接线用：创建失败（配置错）显式降级为 null——仅吞创建期配置错，
 * 经 onWarn 上报（缺省 console.warn），消费点维持现有路径，服务不因 decision
 * 配置损坏而起不来。运行期决策故障由消费点按其降级语义处理。
 */
export function tryCreateSystemOneClientFromModels(
  models?: ModelsConfig | null,
  onWarn: (msg: string) => void = console.warn,
): SystemOneClient | null {
  try {
    return createSystemOneClientFromModels(models);
  } catch (err) {
    onWarn(
      `[decision] systemone client disabled: ${err instanceof Error ? err.message : String(err)}`,
    );
    return null;
  }
}
