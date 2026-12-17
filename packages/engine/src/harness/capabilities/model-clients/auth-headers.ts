/**
 * API Key → 请求头 —— model-clients 家族鉴权头的唯一实现点（rerank / systemone 共用）。
 *
 * 语义：
 * - apiKey 空/缺省：不发送鉴权头（适合内网/无鉴权远程）
 * - apiKeyHeader 显式空串：强制不发送（即使有 key）
 * - apiKeyPrefix 缺省：Authorization 头加 `Bearer `，其余头不加前缀
 *
 * @module
 */

export interface AuthHeaderOptions {
  /** API Key（明文或 `${ENV}` 已解析值）；空/缺省 = 无鉴权 */
  apiKey?: string;
  /** Key 所在 Header；缺省 Authorization。显式空串表示不发送 */
  apiKeyHeader?: string;
  /** Key 前缀；缺省 Authorization 头 `Bearer `、其余头无前缀 */
  apiKeyPrefix?: string;
}

/**
 * 构造鉴权请求头（仅返回鉴权头；与其它头的合并及优先级由调用方决定）。
 *
 * @param opts - 鉴权选项
 * @returns 鉴权头键值对；无鉴权时返回空对象
 */
export function buildAuthHeaders(opts: AuthHeaderOptions): Record<string, string> {
  const key = (opts.apiKey ?? '').trim();
  if (!key) return {};

  const headerName = opts.apiKeyHeader ?? 'Authorization';
  if (!headerName) return {};

  const prefix =
    opts.apiKeyPrefix ?? (headerName.toLowerCase() === 'authorization' ? 'Bearer ' : '');
  return { [headerName]: `${prefix}${key}` };
}
