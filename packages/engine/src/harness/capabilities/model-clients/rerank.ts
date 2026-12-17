/**
 * Rerank Provider — 重排序接口（cross-encoder 精排）
 *
 * 可选增强。未配置时检索维持现有向量/关键词融合排序。
 *
 * 协议方言（业界收敛为三家；条目形状一致 `{index, 分数}` 降序，仅信封/字段名不同）：
 * - `cohere`：Cohere / Jina / vLLM / llama.cpp / Infinity —
 *   `{model, query, documents, top_n}` → `{results:[{index, relevance_score}]}`
 * - `voyage`：`{model, query, documents, top_k}` → `{object:"list", data:[{index, relevance_score}]}`
 * - `tei`：`{query, texts}` → 裸数组 `[{index, score}]`
 * - `http`：通用 JSON 映射（`request` 全字段覆盖任意变体）
 *
 * **分数契约**：score 仅在单次调用批内可比——Cohere/Jina ≈ [0,1]，llama.cpp
 * bge-reranker 为原始 logit（可为负），TEI 任意实数。只可用于排序，不可作阈值
 * 或跨批/跨 provider 比较；需要 [0,1] 语义的调用方自行归一化，客户端不伪造。
 *
 * **映射原则**：`request` 显式写出的字段是**精确契约**（解析失败即抛，不猜别的字段）；
 * 探测兜底只存在于预设缺省（服务端信封不一时的稳健性）。
 *
 * @module
 */

import type { RerankApiType, RerankHttpMappingConfig } from '../../../config.js';

export type { RerankApiType };

/** 单条重排结果：index 回指 documents 下标，score 仅批内可比 */
export interface RerankResultItem {
  index: number;
  score: number;
}

export interface RerankProvider {
  /** 提供者名称（协议方言名） */
  readonly name: string;
  /**
   * 对 documents 相对 query 的相关性重排。
   *
   * @param query - 查询文本
   * @param documents - 候选文档（顺序即下标）
   * @param topN - 返回条数上限（省略 = 配置默认或全部）
   * @returns 按 score 降序的 [(index, score)]；index 回指 documents 下标
   */
  rerank(query: string, documents: string[], topN?: number): Promise<RerankResultItem[]>;
}

export interface RerankConfig {
  /** 协议方言；缺省 cohere（有 request 映射时缺省 http，见 rerank-from-models） */
  type?: RerankApiType;
  /** API base（不含 path） */
  endpoint?: string;
  /** 兼容字段：等同 endpoint */
  baseUrl?: string;
  /** 请求 path；缺省 tei=/rerank，其余=/v1/rerank */
  path?: string;
  /** API Key；空/缺省则不发送鉴权头 */
  apiKey?: string;
  /** Key 所在 Header；默认 Authorization。设为空字符串表示不发送 */
  apiKeyHeader?: string;
  /** Key 前缀；Authorization 默认 "Bearer "，其它 header 默认空 */
  apiKeyPrefix?: string;
  /** 额外请求头 */
  headers?: Record<string, string>;
  /** 字段映射（覆盖预设默认；显式写出的字段按精确契约解析） */
  request?: RerankHttpMappingConfig;
  /** 模型名 */
  model?: string;
  /** 默认精排条数（调用方未指定 topN 时采用）；其余候选由调用方补位 */
  topN?: number;
  /** 请求超时 ms（默认 30000） */
  timeoutMs?: number;
}

interface ResolvedMapping {
  queryField: string;
  documentsField: string;
  /** 空字符串 = 不发送 */
  topNField: string;
  /** 空字符串 = 不发送 */
  modelField: string;
  /** 空字符串 = 根即数组 */
  resultsPath: string;
  indexField: string;
  scoreField: string;
  extraBody?: Record<string, unknown>;
  /** 显式 resultsPath：解析失败即抛（不做信封探测） */
  strictResults: boolean;
  /** 显式 scoreField：只认该字段（不做分数字段兜底） */
  strictScore: boolean;
}

function joinUrl(base: string, path: string): string {
  const b = base.replace(/\/+$/, '');
  const p = path.startsWith('/') ? path : `/${path}`;
  return `${b}${p}`;
}

/** 按点路径取值：`data.hits`（能力层私有实现，不依赖其它域内部工具） */
function getByPath(obj: unknown, path: string): unknown {
  if (!path) return obj;
  let cur: unknown = obj;
  for (const part of path.split('.')) {
    if (cur == null || typeof cur !== 'object') return undefined;
    cur = (cur as Record<string, unknown>)[part];
  }
  return cur;
}

function defaultPath(type: RerankApiType, custom?: string): string {
  if (custom) return custom;
  return type === 'tei' ? '/rerank' : '/v1/rerank';
}

/** 预设默认映射；`request` 逐字段覆盖（显式写出才覆盖） */
function resolveMapping(type: RerankApiType, custom?: RerankHttpMappingConfig): ResolvedMapping {
  const base: ResolvedMapping =
    type === 'tei'
      ? {
          queryField: 'query',
          documentsField: 'texts',
          topNField: '',
          modelField: '',
          resultsPath: '',
          indexField: 'index',
          scoreField: 'score',
          strictResults: false,
          strictScore: false,
        }
      : type === 'voyage'
        ? {
            queryField: 'query',
            documentsField: 'documents',
            topNField: 'top_k',
            modelField: 'model',
            resultsPath: 'data',
            indexField: 'index',
            scoreField: 'relevance_score',
            strictResults: false,
            strictScore: false,
          }
        : {
            queryField: 'query',
            documentsField: 'documents',
            topNField: 'top_n',
            modelField: 'model',
            resultsPath: 'results',
            indexField: 'index',
            scoreField: 'relevance_score',
            strictResults: false,
            strictScore: false,
          };
  return {
    queryField: custom?.queryField ?? base.queryField,
    documentsField: custom?.documentsField ?? base.documentsField,
    topNField: custom?.topNField ?? base.topNField,
    modelField: custom?.modelField ?? base.modelField,
    resultsPath: custom?.resultsPath ?? base.resultsPath,
    indexField: custom?.indexField ?? base.indexField,
    scoreField: custom?.scoreField ?? base.scoreField,
    extraBody: custom?.extraBody,
    // 显式写出即精确契约：解析失败抛错，不猜其它字段（防配置笔误被静默兜底掩盖）
    strictResults: custom?.resultsPath !== undefined,
    strictScore: custom?.scoreField !== undefined,
  };
}

/**
 * 创建 rerank provider
 *
 * @throws 配置了节点但缺 baseUrl 时抛错（无规范缺省主机；静默降级会造就
 * 「配了不生效」的假接线，故 fail-loud）
 * @returns 未配置时返回 null，检索侧维持融合排序
 */
export function createRerankProvider(config?: RerankConfig): RerankProvider | null {
  if (!config) return null;

  const type: RerankApiType = config.type ?? 'cohere';
  const endpoint = (config.endpoint ?? config.baseUrl ?? '').replace(/\/+$/, '');
  if (!endpoint) {
    throw new Error('Rerank config requires baseUrl (no default host for rerank providers)');
  }
  const path = defaultPath(type, config.path);

  return new HttpRerankProvider({
    name: type === 'http' ? 'http' : type,
    url: joinUrl(endpoint, path),
    model: config.model ?? '',
    topN: config.topN,
    apiKey: config.apiKey ?? '',
    apiKeyHeader: config.apiKeyHeader,
    apiKeyPrefix: config.apiKeyPrefix,
    headers: config.headers,
    mapping: resolveMapping(type, config.request),
    timeoutMs: config.timeoutMs ?? 30_000,
  });
}

interface HttpRerankOptions {
  name: string;
  url: string;
  model: string;
  topN?: number;
  apiKey: string;
  apiKeyHeader?: string;
  apiKeyPrefix?: string;
  headers?: Record<string, string>;
  mapping: ResolvedMapping;
  timeoutMs: number;
}

/** 通用 HTTP Rerank（cohere / voyage / tei / 自定义 JSON 均走此实现） */
class HttpRerankProvider implements RerankProvider {
  readonly name: string;
  private readonly opts: HttpRerankOptions;

  constructor(opts: HttpRerankOptions) {
    this.opts = opts;
    this.name = opts.name;
  }

  private buildHeaders(): Record<string, string> {
    const headers: Record<string, string> = {
      'Content-Type': 'application/json',
      ...(this.opts.headers ?? {}),
    };
    const key = (this.opts.apiKey ?? '').trim();
    if (!key) return headers;

    const headerName = this.opts.apiKeyHeader ?? 'Authorization';
    if (!headerName) return headers;

    const prefix =
      this.opts.apiKeyPrefix ??
      (headerName.toLowerCase() === 'authorization' ? 'Bearer ' : '');
    headers[headerName] = `${prefix}${key}`;
    return headers;
  }

  private buildBody(query: string, documents: string[], topN?: number): Record<string, unknown> {
    const { mapping, model } = this.opts;
    const n = topN ?? this.opts.topN;
    const body: Record<string, unknown> = {
      ...(mapping.extraBody ?? {}),
      [mapping.queryField]: query,
      [mapping.documentsField]: documents,
    };
    if (mapping.modelField && model) body[mapping.modelField] = model;
    if (mapping.topNField && n != null && n > 0) body[mapping.topNField] = n;
    return body;
  }

  private parseResults(payload: unknown, docCount: number): RerankResultItem[] {
    const { mapping } = this.opts;
    let arr: unknown;
    if (mapping.resultsPath === '') {
      arr = payload;
    } else {
      arr = getByPath(payload, mapping.resultsPath);
      if (!Array.isArray(arr) && !mapping.strictResults) {
        // 预设缺省的信封探测（服务端 results/data/根不一）；显式映射不走此分支
        arr = getByPath(payload, 'results') ?? getByPath(payload, 'data');
        if (!Array.isArray(arr) && Array.isArray(payload)) arr = payload;
      }
    }
    if (!Array.isArray(arr)) {
      throw new Error(
        `Rerank response missing results array at path "${mapping.resultsPath || '<root>'}"`,
      );
    }

    const out: RerankResultItem[] = [];
    for (const raw of arr) {
      const item = (raw ?? {}) as Record<string, unknown>;
      const idx = item[mapping.indexField];
      const scoreRaw = mapping.strictScore
        ? item[mapping.scoreField]
        : (item[mapping.scoreField] ?? item['relevance_score'] ?? item['score']);
      if (typeof idx !== 'number' || !Number.isInteger(idx) || idx < 0 || idx >= docCount) {
        throw new Error(`Rerank response has invalid index: ${JSON.stringify(idx)}`);
      }
      if (typeof scoreRaw !== 'number' || !Number.isFinite(scoreRaw)) {
        throw new Error(`Rerank response has invalid score: ${JSON.stringify(scoreRaw)}`);
      }
      out.push({ index: idx, score: scoreRaw });
    }
    // 稳定降序；服务端已排序时等价，未排序时兜底归一
    out.sort((a, b) => b.score - a.score);
    return out;
  }

  async rerank(query: string, documents: string[], topN?: number): Promise<RerankResultItem[]> {
    if (documents.length === 0) return [];
    const res = await fetch(this.opts.url, {
      method: 'POST',
      headers: this.buildHeaders(),
      body: JSON.stringify(this.buildBody(query, documents, topN)),
      signal: AbortSignal.timeout(this.opts.timeoutMs),
    });
    // 读回响应体失败不掩盖主错误路径：保持空串仅作状态/解析两路的附注来源
    const rawText = await res.text().catch(() => '');
    if (!res.ok) {
      throw new Error(
        // 附带响应体摘录（不受信外部内容，仅 200 字符）供排障；不含请求头/密钥
        `Rerank request failed: ${res.status} ${res.statusText} ${rawText.slice(0, 200)}`.slice(0, 400),
      );
    }
    let payload: unknown = {};
    if (rawText) {
      try {
        payload = JSON.parse(rawText);
      } catch {
        throw new Error(`Rerank response is not valid JSON: ${rawText.slice(0, 200)}`);
      }
    }
    const parsed = this.parseResults(payload, documents.length);
    const n = topN ?? this.opts.topN;
    return n != null && n > 0 ? parsed.slice(0, n) : parsed;
  }
}
