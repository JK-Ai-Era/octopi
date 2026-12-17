/**
 * 端点 URL 拼接 —— embedding / rerank / systemone 客户端与 WebUI 配置预览的唯一实现点。
 *
 * 预览显示什么，运行期就请求什么：两侧共用本模块，不维护第二份拼接逻辑。
 */

/**
 * embedding 缺省 API base（未填 baseUrl 时真实请求也用它）
 *
 * @param type - 协议类型（ollama 走本机缺省端点，其余走 OpenAI 缺省）
 * @returns 缺省 API base
 */
export function embeddingDefaultBase(type: string): string {
  return type === 'ollama' ? 'http://localhost:11434' : 'https://api.openai.com/v1';
}

/**
 * embedding 请求 path 缺省：显式 path 优先；ollama=/api/embeddings，其余=/embeddings
 *
 * @param type - 协议类型（openai/ollama/http/custom）
 * @param custom - 显式 path（可选）
 * @returns 请求 path
 */
export function embeddingDefaultPath(type: string, custom?: string): string {
  if (custom) return custom;
  return type === 'ollama' ? '/api/embeddings' : '/embeddings';
}

/**
 * rerank 请求 path 缺省：显式 path 优先；tei=/rerank，其余=/v1/rerank
 *
 * @param type - 协议类型（cohere/voyage/tei/http）
 * @param custom - 显式 path（可选）
 * @returns 请求 path
 */
export function rerankDefaultPath(type: string, custom?: string): string {
  if (custom) return custom;
  return type === 'tei' ? '/rerank' : '/v1/rerank';
}

/**
 * 拼接 API base 与请求 path（base 去尾斜杠、path 补首斜杠，纯拼接无防重）
 *
 * @param base - API base（不含 path）
 * @param path - 请求 path
 * @returns 最终请求 URL
 */
export function joinEndpointUrl(base: string, path: string): string {
  const b = base.replace(/\/+$/, '');
  const p = path.startsWith('/') ? path : `/${path}`;
  return `${b}${p}`;
}

/**
 * API base 归一（客户端与预览同一判据）：trim + 去尾斜杠；空/纯空白 → ''
 *
 * @param base - 原始 API base（可空）
 * @returns 归一后的 API base
 */
export function normalizeEndpointBase(base?: string): string {
  return (base ?? '').trim().replace(/\/+$/, '');
}

/**
 * embedding 最终请求 URL —— 缺省 base/path 与客户端构造完全一致（预览即契约）。
 *
 * @param opts - type 协议类型；baseUrl 可空（空/纯空白回落缺省 base）；path 显式覆盖缺省
 * @returns 最终请求 URL
 */
export function resolveEmbeddingRequestUrl(opts: {
  type: string;
  baseUrl?: string;
  path?: string;
}): string {
  const base = normalizeEndpointBase(opts.baseUrl) || embeddingDefaultBase(opts.type);
  return joinEndpointUrl(base, embeddingDefaultPath(opts.type, opts.path));
}

/**
 * rerank 最终请求 URL。启用必填 baseUrl（构造期 fail-loud）——未填/纯空白返回 null。
 *
 * @param opts - type 协议类型；baseUrl 可空；path 显式覆盖缺省
 * @returns 最终请求 URL；baseUrl 未填时 null
 */
export function resolveRerankRequestUrl(opts: {
  type: string;
  baseUrl?: string;
  path?: string;
}): string | null {
  const base = normalizeEndpointBase(opts.baseUrl);
  if (!base) return null;
  return joinEndpointUrl(base, rerankDefaultPath(opts.type, opts.path));
}

/**
 * systemone 请求 path 缺省：显式 path 优先；否则 /v1/systemone
 *
 * @param custom - 显式 path（可选；百炼 = /compatible-mode/v1/systemone）
 * @returns 请求 path
 */
export function systemoneDefaultPath(custom?: string): string {
  if (custom) return custom;
  return '/v1/systemone';
}

/**
 * systemone 最终请求 URL。启用必填 baseUrl（构造期 fail-loud）——未填/纯空白返回 null。
 *
 * @param opts - baseUrl 可空；path 显式覆盖缺省
 * @returns 最终请求 URL；baseUrl 未填时 null
 */
export function resolveSystemOneRequestUrl(opts: {
  baseUrl?: string;
  path?: string;
}): string | null {
  const base = normalizeEndpointBase(opts.baseUrl);
  if (!base) return null;
  return joinEndpointUrl(base, systemoneDefaultPath(opts.path));
}
