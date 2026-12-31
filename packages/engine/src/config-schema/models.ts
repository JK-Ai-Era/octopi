/**
 * models / defaults — 模型目录段（→ @octopi-agent/engine）
 *
 * @module
 */
import { z } from 'zod';
import { InlineModelConfigSchema } from './shared.js';
import { GOV } from './gov.js';

const ModelInputTypeSchema = z.enum(['text', 'image', 'audio', 'video']);

const ModelCapabilitySchema = z.object({
  /** 模型 id（请求的 `model` 字段，如 `deepseek-flash`） */
  id: z.string().min(1),
  /** 展示名（仅 UI/清单显示；绝不进请求——请求模型 = id） */
  name: z.string().optional(),
  reasoning: z.boolean().optional(),
  input: z.array(ModelInputTypeSchema).optional(),
  contextWindow: z.number().positive().optional(),
  maxTokens: z.number().positive().optional(),
  /** 模型级采样温度：子系统与辅助调用未显式指定时采用；未配置则不发送 */
  temperature: z.number().min(0).max(2).optional(),
});

const ModelProviderConfigSchema = z.object({
  baseUrl: z.string().min(1),
  /** API Key；省略 = upsert 时保留现有值；'' = 明确无鉴权（keyless，如 Ollama）；推荐 `${ENV_VAR}` 引用 */
  apiKey: z.string().optional(),
  /** API 协议族（默认 openai-completions）；与 plugin 可叠加：plugin 提供协议族上的方言 */
  api: z.enum(['openai-completions', 'anthropic-messages']).optional(),
  /** 插件 Provider 贡献 id；可选叠加在 api 之上（方言/预设）；缺省路由按 api 走内置适配器 */
  plugin: z.string().min(1).optional(),
  models: z.array(ModelCapabilitySchema).min(1),
  timeoutSeconds: z.number().positive().optional(),
  /** 插件自定义旋钮（secret 键由 manifest secretOptions 声明并在回显面脱敏；长期密钥仍只走 apiKey） */
  options: z.record(z.string(), z.unknown()).optional(),
}).superRefine((v, ctx) => {
  // 至少要声明路由：api | plugin 恰好缺省（都未设置）时报错（工厂处 fail-loud 二道闸）
  if (v.api === undefined && v.plugin === undefined) {
    ctx.addIssue({
      code: z.ZodIssueCode.custom,
      message: 'one of api | plugin must be set',
    });
  }
});

const LevelConfigSchema = z.object({
  primary: z.string().min(1),
  fallback: z.array(z.string().min(1)).optional(),
});

/**
 * Embedding 模型配置（models.embedding）
 *
 * 放在 models 下：embedding 可能被 memory / knowledge / plugin 等多处复用。
 * 未配置（或 enabled=false）时各存储退化为关键词检索。
 *
 * 远程/无 Key：`apiKey` 可省略或为 ""（不发 Authorization）；亦可用 type=http
 * 自定义 path + 请求/响应字段，对接任意 JSON embedding 服务。
 */
const EmbeddingHttpMappingSchema = z.object({
  inputField: z.string().min(1).optional(),
  modelField: z.string().min(1).optional(),
  embeddingsPath: z.string().min(1).optional(),
  itemEmbeddingPath: z.string().min(1).optional(),
  extraBody: z.record(z.string(), z.unknown()).optional(),
});

const EmbeddingModelConfigSchema = z.object({
  /** 显式关闭（缺省视为开启；仅当节点存在时才启用向量） */
  enabled: z.boolean().optional(),
  /** 嵌入 API 协议；缺省按 provider/baseUrl 推断（openai 兼容） */
  type: z.enum(['openai', 'ollama', 'http', 'custom']).optional(),
  /** 引用 models.providers 中的 key，继承 baseUrl；apiKey 仅在未写出时继承 */
  provider: z.string().min(1).optional(),
  /** 模型名（如 text-embedding-3-small / bge-m3） */
  model: z.string().min(1),
  baseUrl: z.string().min(1).optional(),
  /** API Key；"" 或省略 = 不发送鉴权（适合内网/无鉴权远程） */
  apiKey: z.string().optional(),
  apiKeyHeader: z.string().optional(),
  apiKeyPrefix: z.string().optional(),
  path: z.string().min(1).optional(),
  headers: z.record(z.string(), z.string()).optional(),
  request: EmbeddingHttpMappingSchema.optional(),
  supportsBatch: z.boolean().optional(),
  /** 单次批量上限（百炼 qwen3.7-text-embedding=20；超出自动切片） */
  maxBatchSize: z.number().int().positive().optional(),
  timeoutMs: z.number().int().positive().optional(),
  /** 显式配置时才写入请求体 dimensions；未配置由服务端决定（勿假定 1536） */
  dimensions: z.number().int().positive().optional(),
  /** 向量检索引擎：auto=优先 sqlite-vec，不可用时退回 JS 余弦 */
  vectorEngine: z.enum(['auto', 'js', 'sqlite-vec']).optional(),
  /** sqlite-vec 扩展路径（可选；默认用 npm 包内置二进制） */
  sqliteVecExtensionPath: z.string().min(1).optional(),
});

const RerankHttpMappingSchema = z.object({
  queryField: z.string().min(1).optional(),
  documentsField: z.string().min(1).optional(),
  /** 空字符串 = 不发送（tei 缺省） */
  topNField: z.string().optional(),
  /** 空字符串 = 不发送（tei 缺省） */
  modelField: z.string().optional(),
  /** 响应结果数组路径：`results` / `data`；空字符串 = 根即数组（tei） */
  resultsPath: z.string().optional(),
  indexField: z.string().min(1).optional(),
  scoreField: z.string().min(1).optional(),
  extraBody: z.record(z.string(), z.unknown()).optional(),
});

/**
 * Rerank 模型配置（models.rerank）
 *
 * 放在 models 节点下：knowledge / memory 等可共用同一重排服务。
 * 未配置（或 enabled=false）时检索维持现有向量/关键词排序。
 */
const RerankModelConfigSchema = z.object({
  /** 显式关闭（缺省视为开启；仅当节点存在时才启用重排） */
  enabled: z.boolean().optional(),
  /** 协议方言；缺省 cohere（llama.cpp/vLLM/Jina/Cohere 共用） */
  type: z.enum(['cohere', 'voyage', 'tei', 'http']).optional(),
  /** 引用 models.providers 中的 key，继承 baseUrl；apiKey 仅在未写出时继承 */
  provider: z.string().min(1).optional(),
  /** 模型名（如 bge-reranker / rerank-v3.5） */
  model: z.string().min(1),
  baseUrl: z.string().min(1).optional(),
  /** API Key；显式 "" = 强制无鉴权；未写出且配了 provider 时继承 provider 的 apiKey；否则不发鉴权头 */
  apiKey: z.string().optional(),
  apiKeyHeader: z.string().optional(),
  apiKeyPrefix: z.string().optional(),
  /** 请求 path；缺省 cohere/voyage=/v1/rerank，tei=/rerank */
  path: z.string().min(1).optional(),
  headers: z.record(z.string(), z.string()).optional(),
  request: RerankHttpMappingSchema.optional(),
  /** 精排返回条数上限（服务端取 top N，其余候选由调用方按融合序补尾）；调用方可覆盖 */
  topN: z.number().int().positive().optional(),
  timeoutMs: z.number().int().positive().optional(),
});

/**
 * 决策模型（TypeSafe System One 协议）。
 * 放在 models 节点下：recall 门控 / RAG 后置判断 / 路由分派等微决策共用。
 * 未配置（或 enabled=false）时消费点维持现有路径（可降级）。
 */
const DecisionModelConfigSchema = z.object({
  /** 显式关闭（缺省视为开启；仅当节点存在时才启用决策路径） */
  enabled: z.boolean().optional(),
  /** 协议类型；现仅 systemone 一种 */
  type: z.literal('systemone').optional(),
  /** 引用 models.providers 中的 key，继承 baseUrl；apiKey 仅在未写出时继承 */
  provider: z.string().min(1).optional(),
  /** 模型名：自托管路由端点（llama.cpp/Ollama）必填；单模型托管可省 */
  model: z.string().min(1).optional(),
  baseUrl: z.string().min(1).optional(),
  /** API Key；显式 "" = 强制无鉴权；未写出且配了 provider 时继承 provider 的 apiKey；否则不发鉴权头 */
  apiKey: z.string().optional(),
  apiKeyHeader: z.string().optional(),
  apiKeyPrefix: z.string().optional(),
  /** 请求 path；缺省 /v1/systemone（百炼 = /compatible-mode/v1/systemone） */
  path: z.string().min(1).optional(),
  /** 平台特有头透传（如火山方舟 ark-beta-systemone-api: true） */
  headers: z.record(z.string(), z.string()).optional(),
  /** 单次调用问题数上限（缺省 16；协议上限 32，百炼限 16） */
  maxQuestions: z.number().int().min(1).max(32).optional(),
  timeoutMs: z.number().int().positive().optional(),
});

export const ModelsConfigSchema = z.object({
  providers: z
    .record(z.string(), ModelProviderConfigSchema)
    .meta({ gov: { effective: 'next-run' } }),
  level: z.record(z.string(), LevelConfigSchema).optional().meta({ gov: GOV.supplyRouting }),
  embedding: EmbeddingModelConfigSchema.optional(),
  rerank: RerankModelConfigSchema.optional(),
  decision: DecisionModelConfigSchema.optional(),
});

export const ModelDefinitionSchema = z.object({
  id: z.string().optional(),
  provider: z.string().min(1),
  model: z.string().min(1),
  maxTokens: z.number().positive().optional(),
  contextWindow: z.number().positive().optional(),
  fallbackModels: z.array(z.union([z.string().min(1), InlineModelConfigSchema])).optional(),
  /**
   * 思考档位（Host policy）：run 的 loop 初始值 + 插件动态切换 ceiling。
   * 缺省 = 不管理（Provider 服务端默认）；off = 显式关闭。
   */
  thinking: z.enum(['off', 'low', 'medium', 'high']).optional(),
});

export const DefaultsSchema = z.object({
  contextWindow: z.number().positive().optional(),
});

export const EmbeddingModelConfigSchemaExport = EmbeddingModelConfigSchema;
export const RerankModelConfigSchemaExport = RerankModelConfigSchema;
export const DecisionModelConfigSchemaExport = DecisionModelConfigSchema;
export const ModelProviderConfigSchemaExport = ModelProviderConfigSchema;
export const ModelCapabilitySchemaExport = ModelCapabilitySchema;
