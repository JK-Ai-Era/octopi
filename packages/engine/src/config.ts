/**
 * Engine config types + factories (arch/npm-package-split.md §10.3).
 * IO (loadConfig) and gateway mapping stay in the root package.
 */
import type { ToolPolicy } from '@octopi-agent/core/types.js';
import type { ModelConfig as _ModelConfig } from './harness/shared/types/agent-definition.js';
import { getRunScope } from './harness/run/run-scope.js';
import type { ModelProvider } from '@octopi-agent/core/interfaces/model-provider.js';
import type { PluginProviderModelEntry } from './harness/extension/plugin-ecosystem/plugins/api.js';
import { channelInstanceNameError } from './harness/extension/plugin-ecosystem/plugins/manifest.js';
import type { BrowserStealthConfig } from './harness/extension/plugin-ecosystem/tools/browser-types.js';
import { DEFAULT_CONTEXT_WINDOW } from '@octopi-agent/core/types/model-info.js';

/** 产品默认上下文窗口（与 core/types/model-info 一致，未声明能力时按此预算） */
export { DEFAULT_CONTEXT_WINDOW };


// ── Agent 配置 ──

/**
 * Agent 配置
 *
 * persona 字段支持两种形式：
 * - string: persona 目录路径（文件式 persona）
 * - object: 内联 persona 定义（向后兼容 v0.1.x）
 */
export interface AgentConfig {
  /** Agent 唯一标识 */
  id: string;
  /** Agent home 目录：persona、skills 的根目录（session 在 OCTOPI_HOME/sessions；memory/wisdom 走 AgentDatabase SQLite） */
  home?: string;
  /** 沙箱工作目录：agent 工具操作的 cwd，默认为 home 下的 workspace 子目录；支持 ~ 形态（使用点展开） */
  workspace?: string;
  /** ToolEffectPolicy（P3） */
  effectPolicy?: import('./harness/extension/execution-environment/effect-policy.js').EffectPolicyConfig;
  /**
   * Persona 配置（向后兼容：string 形式等价于 home）
   * - string: persona 目录路径（已废弃，请使用 home）
   * - object: 内联 persona 定义
   */
  persona?: string | {
    name?: string;
    description?: string;
    systemPrompt: string;
  };
  /**
   * 模型配置
   *
   * 两种形式：
   * - string: 引用 models[] 中的 id，或 "provider/model" 格式
   * - object: 内联模型配置（向后兼容）
   */
  model: string | _ModelConfig;
  /** 工具策略 */
  tools?: ToolPolicy;
  /** Skill 目录 */
  skillDirectory?: string;
  /** 启用的 Skill 列表 */
  skills?: string[];
  /** 技能审查策略（skill-creator；缺省 human：human/llm-gated/auto） */
  skillReviewPolicy?: 'human' | 'llm-gated' | 'auto';
  /** 技能审查委托目标（reviewer agent id；llm-gated 前置，缺省退化 human） */
  skillReviewAgent?: string;
  /** Channel 绑定 */
  channelBindings?: Record<string, string>;
  /** Session ACL 天花板（E6 L1） */
  maxSessionRights?: import('@octopi-agent/engine/harness/governance/session-acl/types.js').SessionRights;
  /** Knowledge 召回姿态（覆盖全局 knowledge.recall；见 arch/knowledge-layer.md） */
  knowledge?: {
    recall?: KnowledgeRecallMode;
    /** RAG 后置判断（覆盖全局 knowledge.ragJudge）：auto = 配置了 models.decision 即把关；off = 显式关闭 */
    ragJudge?: KnowledgeRagJudgeMode;
  };
  /** 特质标签（arch/delegation.md §9.2：供父 agent 按特质发现委派目标）；无权限语义 */
  traits?: string[];
  /** 委派策略（arch/delegation.md §9.2）；整段可省略 = 用 DEFAULT_DELEGATION_POLICY（委派默认开启）*/
  delegation?: {
    /** 能否被委派（默认 true；显式 false = 只能被用户直接对话） */
    callable: boolean;
    /** 允许哪些 agentId 调我（缺省 = 任意） */
    callableBy?: string[];
    /** 我能不能再委派、获得 delegate_* 工具（默认 true） */
    canDelegate: boolean;
    /** 递归上限（默认 1 = 我能派子，子不能再派；runaway 兜底） */
    maxDepth?: number;
    /** 被委派时的权利天花板（只能收紧不能放宽，D3） */
    rightsCeiling?: import('@octopi-agent/engine/harness/governance/session-acl/types.js').SessionRights;
    /** 委派预算上限（请求预算与此取交集） */
    budget?: {
      maxSteps?: number;
      maxTokens?: number;
      timeoutMs?: number;
    };
  };
}

/**
 * Knowledge 内容召回模式
 * - off：只 catalog；深度走 knowledge_search/read
 * - hint：只提示「有相关材料」，不自动注入正文
 * - hybrid：高分 inject + 中分 hint（引擎缺省）
 * - inject：更积极自动注入（嵌入式/文档问答）
 */
export type KnowledgeRecallMode = 'off' | 'hint' | 'hybrid' | 'inject';

/**
 * Knowledge RAG 后置判断模式（决策模型把关）
 * - auto：配置了 models.decision 时对候选做「能否回答/下一步动作」裁决（缺省）
 * - off：显式关闭，恒走 score 分档
 * 未配置 models.decision 时两种取值均无效果（无 judge 可用）。
 */
export type KnowledgeRagJudgeMode = 'auto' | 'off';

/** Knowledge 全局配置（agents[].knowledge 覆盖 recall 等） */
export interface KnowledgeRuntimeConfig {
  /** 跨租户共享闸（B-5）：allowPublic 缺省 false=禁止创建 visibility='public' 项目 */
  projects?: {
    allowPublic?: boolean;
  };
  /** Knowledge Service 连接（v2：Gateway 不打开 knowledge.db）；对齐 KnowledgeConfigSchema */
  service?: {
    baseUrl?: string;
    token?: string;
    /** 缺省 true：serve 时拉起本地 Knowledge；false 则只连 baseUrl */
    manageLocal?: boolean;
    /** manageLocal 本地监听端口（缺省 18280） */
    port?: number;
    timeoutMs?: number;
    connectTimeoutMs?: number;
  };
  /** true = Knowledge 不可用则 run 失败（默认 fail-open） */
  required?: boolean;
  recall?: KnowledgeRecallMode;
  /** RAG 后置判断（agents[].knowledge.ragJudge 覆盖）：auto = 配置了 models.decision 即把关 */
  ragJudge?: KnowledgeRagJudgeMode;
  autoInject?: {
    minScore?: number;
    maxChunks?: number;
    budgetTokens?: number;
    budgetRatio?: number;
    maxBudgetTokens?: number;
    minCoverage?: number;
  };
  hint?: {
    minScore?: number;
  };
  /** hybrid 融合 keyword 权重（默认 0.45） */
  keywordWeight?: number;
  catalog?: {
    maxEntries?: number;
    showProgress?: 'off' | 'bucket' | 'exact';
    autoDescribe?: boolean;
    groupByScope?: boolean;
  };
  query?: {
    includePriorUserTurns?: number;
    skipIfUserTokensBelow?: number;
  };
  /** Phase B 向量化（v0.98.11 起取代 index.phaseB / index.embedding / index.embedSecretPolicy） */
  embed?: {
    /** false = 纯关键词索引（不外发 embed）；缺省 true */
    enabled?: boolean;
    embedBatch?: number;
    embedMinIntervalMs?: number;
    embedConcurrency?: number;
    /** embedding 外发前敏感形态策略（默认 redact） */
    embedSecretPolicy?: 'allow' | 'redact' | 'skip';
  };
  index?: {
    hybridKeyword?: boolean;
    queue?: { maxDepth?: number };
    /**
     * 索引文件限额（按格式分级；缺省见 DEFAULT_KNOWLEDGE_FILE_LIMITS）
     * 机器资源不足时下调 maxBytes / hardMaxFileBytes
     */
    files?: {
      /** 超格式上限：partial=截断入索引（默认）| skip=整文件跳过 */
      oversize?: 'partial' | 'skip';
      /** 兜底/未归类格式上限 */
      maxFileBytes?: number;
      /** 绝对内存闸门（partial 也拒绝） */
      hardMaxFileBytes?: number;
      maxBytes?: {
        text?: number;
        pdf?: number;
        officeDoc?: number;
        sheet?: number;
      };
      partial?: {
        maxSheets?: number;
        maxRowsPerSheet?: number;
        maxPdfPages?: number;
        maxTextChars?: number;
      };
      parseTimeoutMs?: number;
      parseTimeoutPerMBMs?: number;
      maxParseTimeoutMs?: number;
    };
  };
  load?: {
    parseConcurrency?: number;
    /** fs watch debounce ms（默认 800；原 index.phaseA.debounceMs） */
    debounceMs?: number;
    diskWatermarkAlert?: boolean;
  };
  promotion?: {
    metrics?: { minSessions?: number; minHits?: number };
    stewardOnConverge?: boolean;
  };
  /** 会话附件（OP-15） */
  attachments?: {
    maxFiles?: number;
    maxFileBytes?: number;
    maxTotalBytes?: number;
    allowedExtensions?: string[];
    inject?: {
      fullTextMaxChars?: number;
      recallTopK?: number;
      intent?: 'llm' | 'off';
      intentTimeoutMs?: number;
      emptyMessagePrompt?: string;
    };
  };
}

// ── Web Search 配置 ──

/** 单个 web search provider slot */
export interface WebSearchProviderSlot {
  /** 实现类型 */
  api: 'duckduckgo' | 'tavily' | 'brave' | 'serper' | 'mimo';
  /** API Key（支持 ${ENV_VAR}；duckduckgo 可省略） */
  apiKey?: string;
  /** 覆盖默认 baseUrl */
  baseUrl?: string;
  /** 覆盖默认超时（毫秒） */
  timeoutMs?: number;
  /** MiMo 专用：模型 ID（默认 mimo-v2.5-pro） */
  model?: string;
  /** MiMo 专用：搜索关键词数上限（max_keyword，默认 3） */
  maxKeyword?: number;
  /** MiMo 专用：是否强制搜索（force_search，默认 true） */
  forceSearch?: boolean;
  /** MiMo 专用：用户位置（approximate） */
  userLocation?: { country?: string; region?: string; city?: string };
}

/** web_search 工具顶层配置 */
export interface WebSearchToolConfig {
  /** 主 provider（providers 的 key）；未指定时取 providers 第一个 */
  provider?: string;
  /** 失败降级链（provider key 列表） */
  fallbacks?: string[];
  /** 默认返回条数（默认 5） */
  defaultLimit?: number;
  /** 全局超时（毫秒，默认 15000） */
  timeoutMs?: number;
  /** provider 映射 */
  providers?: Record<string, WebSearchProviderSlot>;
}

/** browser_* 工具顶层配置（arch/browser-capability.md §3.8） */
export interface BrowserToolConfig {
  /** 工具面注册开关（缺省 true = 拍板默认开） */
  enabled?: boolean;
  /** 后端引擎（auto = playwright；stealth = 隐身链；rebrowser / camoufox = 单后端直钉） */
  engine?: 'auto' | 'playwright' | 'stealth' | 'rebrowser' | 'camoufox' | 'cdp-attach' | 'cloud';
  /** attach 端点（engine=cdp-attach 用；缺省 http://127.0.0.1:9222） */
  attach?: { endpoint?: string };
  /** 持久 profile（P2；storageState 归档于 OCTOPI_HOME/browser-profiles） */
  profiles?: { persist?: boolean; defaultProfile?: string };
  /** 浏览器来源：chromium（管理版）| chrome（系统 Chrome） */
  channel?: 'chromium' | 'chrome';
  headless?: boolean;
  /** 工具/动作超时（毫秒，默认 30000） */
  timeoutMs?: number;
  /** 快照序列化预算（字符，默认 8000） */
  snapshotMaxChars?: number;
  /** 会话空闲回收（毫秒；<=0 不回收；缺省 1800000 = 30 分钟） */
  sessionIdleTimeoutMs?: number;
  viewport?: { width: number; height: number };
  locale?: string;
  network?: {
    /** 域名 allow/deny（deny 优先；`*.suffix` 通配；缺省无限制） */
    domains?: { allow?: string[]; deny?: string[] };
    /** 私网/环回放行（缺省 false） */
    allowPrivateNetwork?: boolean;
  };
  /** stealth（P3）：fallback 链由服务层消费；humanize 透传工具层 */
  stealth?: BrowserStealthConfig;
  /**
   * 敏感动作确认闸门三档（2026-11-20 拍板）：
   * `strict` = 所有非 GET 过闸（含页内 fetch/XHR）；`standard`（缺省）= 仅文档级
   * （表单提交/密码/上传）；`off` = 全放开。
   */
  confirm?: 'strict' | 'standard' | 'off';
}

/**
 * Session 配置（合并了旧的 store + session 节点）
 */
export interface SessionConfig {
  /** DM 作用域: main / per-peer / per-channel-peer / per-conversation */
  dmScope?: 'main' | 'per-peer' | 'per-channel-peer' | 'per-conversation';
  /**
   * 上下文租约（毫秒）。**显式配置才生效**；缺省关闭。
   *
   * 闲置超过该值后，下一轮 LLM 默认消息窗口从租约点截断（Discourse 全量保留，
   * 可用 session_search / session_read 查旧内容）。与 memory 冷沉淀解耦。
   */
  idleExpiryMs?: number;
}

/**
 * Tenancy 配置 — 多租户渠道锚定策略（arch/multi-tenancy.md §9）
 */
export interface TenancyConfig {
  /** 未绑定流量兜底：`fallback`（默认，存量首 agent）| `reject`（拒收，日志明示） */
  unboundChannelPolicy?: 'fallback' | 'reject';
}

// ── Plugin 配置 ──

/**
 * Plugin 配置
 */
export interface PluginConfig {
  /** Plugin 目录扫描路径 */
  loadPaths?: string[];
  /** 宿主允许的插件 ID；未配置 = 不限制 */
  allowList?: string[];
  /** 宿主明确阻止的插件 ID，优先于其他启用决策 */
  blockList?: string[];
  /** 插件启停与业务配置；单纯存在 config 不代表启用 */
  entries?: Record<string, {
    enabled?: boolean;
    config?: Record<string, unknown>;
  }>;
}



// ── Store 配置 ──




// ── Channel 配置 ──

/**
 * 监听 host 配置值
 *
 * - `local`（默认）：仅本机访问
 * - `lan`：局域网访问（绑定全部网卡）
 * - 具体 IP / 主机名：绑定该地址
 */
export type NetworkHostConfig = 'local' | 'lan' | (string & {});

/**
 * 判定 listen 地址是否仅回环可达（B-1：无钥告警分级依据——非回环 = 网络敞开）
 *
 * @param host - `resolveListenHost` 解析后的 listen 地址
 * @returns 是否回环（127/8 · ::1 · localhost）
 */
export function isLoopbackListenHost(host: string): boolean {
  return /^(127\.\d{1,3}\.\d{1,3}\.\d{1,3}|::1|localhost)$/i.test(host.trim());
}

/**
 * 将 host 配置解析为 HTTP listen 地址
 *
 * @param host - 配置值（`local` / `lan` / IP / 主机名）
 * @returns listen 用的 host 字符串
 */
export function resolveListenHost(host?: NetworkHostConfig): string {
  if (!host || host === 'local') return '127.0.0.1';
  if (host === 'lan') return '0.0.0.0';
  return host;
}

/**
 * 将 host 配置解析为 Vite `--host` 参数
 *
 * @param host - 配置值（`local` / `lan` / IP / 主机名）
 * @returns 传给 Vite 的 host 参数
 */
export function resolveViteHostArg(host?: NetworkHostConfig): string {
  if (!host || host === 'local') return 'localhost';
  if (host === 'lan') return '0.0.0.0';
  return host;
}

/**
 * 判断 host 配置是否对局域网开放
 *
 * @param host - 配置值
 * @returns 是否非仅本机
 */
export function isLanHost(host?: NetworkHostConfig): boolean {
  if (!host || host === 'local') return false;
  if (host === 'lan') return true;
  return host !== '127.0.0.1' && host !== 'localhost' && host !== '::1';
}

/**
 * Channel 配置
 */
export interface ChannelConfig {
  /** 内置通道类型（http）；与 plugin 二选一（恰好其一） */
  type?: string;
  /** 插件 Channel 贡献 id（manifest contributes.channels）；与 type 二选一 */
  plugin?: string;
  /** 渠道实例名（可选，仅 plugin 路由）：缺省 = plugin 贡献 id；同插件多实例各自命名（如 feishu-bot-1、email-work） */
  name?: string;
  /** 端口（HTTP channel 用） */
  port?: number;
  /**
   * 监听 host（HTTP channel 用）
   *
   * `local`（默认，仅本机）| `lan`（局域网）| 具体 IP/主机名
   */
  host?: NetworkHostConfig;
  /** 路径（HTTP channel 用） */
  path?: string;
  /** API Key（HTTP channel 认证；插件通道的凭证通道，推荐 `${ENV_VAR}` 引用） */
  apiKey?: string;
  /**
   * bot 凭证归属租户（arch/multi-tenancy.md §9 Q11=a 渠道锚定）：
   * 消息进入先按此定租户，再查 bindings 表路由。缺省 = DEFAULT_TENANT_ID（存量域）。
   */
  tenantId?: string;
  /** 允许的 CORS 源 */
  corsOrigins?: string[];
  /** 插件自定义旋钮（非密钥；原样透传） */
  options?: Record<string, unknown>;
}



// ── Budget Policy 配置（octopi.json 形状）──

/**
 * BudgetPolicyJsonConfig — octopi.json 中的 budgetPolicy 字段
 *
 * 见 arch/budget-redesign.md：
 * - 默认 **无** nominal token hard（Σ nominalTotalTokens 不作为出厂熔断）
 * - P0：仅 wall-clock 安全阀 + 可显式 steps/tool 上限
 * - P2：控制梯配置（wrap-up 策略）
 * - P3：扩展 usd / uncached 等 opt-in 单位；键名仅 budgetPolicy（无 budget）
 */
export interface BudgetPolicyJsonConfig {
  /** 安全阀：最大运行时间毫秒（默认 6h） */
  maxWallClockMs?: number;
  /** 最大迭代次数。仅显式设置时硬停 */
  maxSteps?: number;
  /** 最大工具调用次数。仅显式设置时硬停 */
  maxToolCalls?: number;
  // ── P2 控制梯配置 ──
  /** Policy 触达时的行为：'stop' 立即停止 | 'wrap_up_then_stop' 先总结再停止（默认） */
  onPolicyHit?: 'stop' | 'wrap_up_then_stop';
  /** wrap-up 窗口的轮次数（默认 3） */
  wrapUpSteps?: number;
  /** context 轴 wrap-up 触发阈值比例（默认 0.85） */
  contextWrapUpRatio?: number;
  // ── P3 Policy 单位配置 ──
  /** 预算单位配置（仅显式配置才启用 hard） */
  units?: {
    /** 最大花费（币种由 pricing 决定） */
    maxCost?: number;
    /** 最大 uncached input tokens */
    maxUncachedInputTokens?: number;
    /** 最大 output tokens */
    maxOutputTokens?: number;
    /** 最大 LLM 调用次数 */
    maxLlmCalls?: number;
  };
  /** 模型定价（用于 cost 估算，币种自定义） */
  pricing?: Record<string, {
    /** 每 1M input tokens 价格 */
    inputPer1M: number;
    /** 每 1M cached input tokens 价格（可选） */
    cachedInputPer1M?: number;
    /** 每 1M output tokens 价格 */
    outputPer1M: number;
  }>;
  /** advisory 告警配置 */
  advisory?: {
    /** 告警单位 */
    unit: 'wall_clock_ms' | 'cost' | 'uncached_input_tokens' | 'output_tokens' | 'llm_calls';
    /** 告警阈值 */
    threshold: number;
  };
}

// ── RunGuard 配置（octopi.json 形状）──

/**
 * RunGuardJsonConfig — octopi.json 中的 runGuard 字段形状
 *
 * 过程监督，与 budget 组合：Budget 管资源，RunGuard 管行为是否跑飞。
 * 通过检查点机制实现：每 N 轮迭代审查一次，决定继续/恢复/终止。
 *
 * 注意：与 harness/run/run-guard 的 `RunGuardConfig`（实现配置）同结构但不同名，
 * 避免调用方 import 错模块。
 */
export interface RunGuardJsonConfig {
  /** 是否启用（默认 true） */
  enabled?: boolean;
  /** 基础检查间隔（迭代数，默认 15） */
  checkpointInterval?: number;
  /** 最小检查间隔（默认 5） */
  minCheckpointInterval?: number;
  /** 最大检查间隔（默认 50） */
  maxCheckpointInterval?: number;
  /** 启用 LLM 审查（默认 true） */
  enableLLMReview?: boolean;
  /** LLM 审查频率（每 N 个检查点审查一次，默认 3） */
  llmReviewInterval?: number;
  /**
   * 审查用的模型
   *
   * 支持两种格式：
   * - 模型名（如 "qwen-turbo"）：使用主 provider
   * - 完整名（如 "ollama/qwen3:4b"）：使用指定 provider
   */
  llmModel?: string;
  /** 硬上限：最大迭代数（默认 1000） */
  hardLimit?: number;
  /** 硬上限：最大 wall-clock 时间（毫秒，默认 10 小时） */
  hardWallClockMs?: number;
}

// ── Agent Runtime 配置（octopi.json 形状）──

/**
 * AgentRuntimeJsonConfig — long-lived 激活宿主（arch/agent-runtime.md）
 *
 * 消息路径始终经 Runtime dispatch。
 * Escalate/AgentSignal 等 Source：**配置块存在才挂载**；不要则不写该块（无 enabled 总开关）。
 */
export interface AgentRuntimeJsonConfig {
  /** 默认合批窗口 ms（建议 300–500） */
  coalesceWindowMs?: number;
  /** 合批缓冲条目上限（防事件风暴） */
  coalesceBufferLimit?: number;
  /** 期望最大并发 Run（仅观测/告警；硬闸归 SessionGate） */
  expectedMaxConcurrentRuns?: number;
  /**
   * 子系统 escalate → 唤醒主 Agent。
   * 需与 Subsystem 使用同一 EventBus（Gateway 已接 gatewayBus）。
   */
  escalate?: {
    /** 事件缺 agentId 时的默认目标 */
    defaultAgentId?: string;
    /** 默认同时订 subsystem.signal.escalate 与 subsystem.escalate */
    eventType?: string | string[];
  };
  /** 订阅 runtime.agent_signal（多 Agent 通知）；默认随 escalate 一起挂 */
  agentSignal?: boolean;
}

/**
 * SessionSchedule 预算 / 兜底（arch/session-schedules.md P1）
 */
export interface SchedulesJsonConfig {
  /** 每会话未闭合作业上限；0 = 不限（默认 50） */
  maxOpenPerSession?: number;
  /** 每小时 wakeup 点火上限（进程级）；0 = 不限（默认 120） */
  maxWakesPerHour?: number;
  /** 兜底扫描间隔 ms（默认 60000）；0 = 关闭 */
  tickIntervalMs?: number;
}



// ── 上下文引擎配置 ──

/**
 * 上下文引擎配置
 *
 * 控制上下文管理行为：消息选择、压缩策略、预算分配。
 */
export interface ContextEngineConfig {
  /** 引擎类型（默认 'default'） */
  type?: 'default' | 'custom';
  /** 头部保护消息数（默认 5） */
  protectFirstN?: number;
  /** 尾部保护消息数（默认 20） */
  protectLastN?: number;
  /**
   * turn 内活跃窗口条数（默认 50）：工具活动进行中（isMidTurn）时主动压缩选段的
   * tail 扩大到 max(protectLastN, 本值)，进行中的工具步骤/证据/推理链不进选段。
   * 2026-11-07 方案 E 修订：取代「turn 内禁 LLM 摘要」。条数上限，token 密集的
   * 短 turn 仍有已知限制（见 CHANGELOG v0.102.2 已接受风险）。
   */
  midTurnProtectLastN?: number;
  /** 摘要软目标预算（P1c 缺省 clamp(2%, 2k, 8k)）：可配置 ratioPct/minTokens/maxTokens */
  summaryBudget?: { ratioPct?: number; minTokens?: number; maxTokens?: number };
  /**
   * 窗口比例线：消息 token / messagesBudget 超过该比例时，
   * 在硬溢出前先主动压缩（默认 0.6）。
   * `0` = **禁止发起新的**路径 A 压缩（不只禁 LLM；目标线/窗口比例线同闸）；**不**丢弃已有
   * `previousSummary` 粘滞视图（粘滞重建仍生效）。turn 内（工具活动中）同样打 LLM
   * （2026-11-07 方案 E 修订），活动记录由 `midTurnProtectLastN` 活跃窗口保护。
   */
  proactiveCompactRatio?: number;
  /**
   * 主动 LLM 摘要冷却 ms（默认 30000；0 = 不冷却）。
   * 冷却期内优先缓存重建，降低单 turn 双摘要。
   */
  proactiveCooldownMs?: number;
  /**
   * 单次摘要 LLM 调用预算 ms（默认 300000；0 = 不设预算，只受 provider 超时约束）。
   * 超时即中止摘要请求并按 onSummarizeFail 降级——防止 provider 挂死时 UI 全程假等。
   * 中断不续做：下一轮重新发起压缩即可。
   */
  summarizeTimeoutMs?: number;
  /**
   * 历史工具结果批量冻结老化（F1-B2）：当前 run 永不老化、近 rawWindow 条跨轮原文、
   * 更旧按 freezeBatch 成批降级为结构化指针（视图级、write-once、禁渐进）。
   */
  historyAging?: {
    /** 总开关（默认 true） */
    enabled?: boolean;
    /** 跨轮原文保留条数（默认 40） */
    rawWindow?: number;
    /**
     * 批量冻结步长（默认 20；最小 1）。
     * ⚠️ 1 = 逐候选即降级（等同渐进老化、每轮烧前缀缓存，仅调试用）；
     * 生产取值应 ≥ 每轮工具结果数。
     */
    freezeBatch?: number;
    /** 指针目标字符数（默认 400；是目标非硬顶） */
    maxPointerChars?: number;
  };
  /**
   * 工作目标 token（与窗口解耦，F1-B3）：目标线 = targetTokens × compactFallbackRatio，
   * 与窗口比例线取 min。默认 200000；0 = 只挂窗口比例线（proactiveCompactRatio）。
   */
  targetTokens?: number;
  /**
   * 目标线倍数（默认 3）。触发线 = targetTokens × compactFallbackRatio；
   * 须 > B2 老化稳态，否则双机制打架。窗口比例线始终并存。
   */
  compactFallbackRatio?: number;
  /** 输出预留比例（默认 0.20） */
  outputRatio?: number;
  /** 输出预留最小值（默认 2000） */
  minOutputReserve?: number;
  /** 输出预留最大值（默认 8000） */
  maxOutputReserve?: number;
}

/**
 * 公用能力 summary 配置（harness/context/capabilities）
 */
export interface SummaryCapabilityConfig {
  /** 模型档名；缺省解析链使用 summary */
  modelLevel?: string;
  /** 显式 provider/model */
  model?: string;
  defaultInputBudgetTokens?: number;
  safetyMarginTokens?: number;
  oversizedStrategy?: 'map_reduce' | 'window' | 'truncate_fallback' | 'fail';
  gate?: {
    minTokens?: number;
    minBytes?: number;
    respectPolicyBudget?: boolean;
  };
  /** policy id → 整策略对象（全量替换） */
  policies?: Record<string, unknown>;
  tools?: {
    maxReturnChars?: number;
    http_request?: Record<string, unknown>;
    file_read?: Record<string, unknown>;
  } & Record<string, unknown>;
  cache?: {
    enabled?: boolean;
    ttlMs?: number;
    maxEntries?: number;
  };
}

/**
 * file_read 图像查看成本闸（arch/file-read-image-view.md §2.5；缺省值见 tools/image-view.ts）
 */
export interface ImageViewConfig {
  /** 降采样目标长边（px） */
  maxEdge?: number;
  /** 编码后字节上限（超限 fail-loud） */
  maxBytes?: number;
  /** 输入像素上限（解码前拒绝） */
  maxPixels?: number;
  /** JPEG/WebP 有损编码质量 */
  quality?: number;
}

/**
 * 公用能力 documents（DocumentPort 读抽取）
 */
export interface DocumentsCapabilityConfig {
  extract?: {
    enabled?: boolean;
    backend?: 'auto' | 't0-only';
    timeoutMs?: number;
    maxFileBytes?: number;
    allowedRoots?: string[];
  };
  legacy?: {
    converter?: 'none' | 'soffice' | 'remote';
    sofficePath?: string | null;
    cacheDir?: string | null;
    cacheMaxBytes?: number;
    timeoutMs?: number;
    maxInputBytes?: number;
  };
}

/**
 * system prompt 层装配器配置（七层 ContextAssembler）
 *
 * 与 contextEngine 分工：本配置管 **system 总预算与可选单层硬顶**；
 * contextEngine 管 **消息窗口压缩**。
 *
 * 预算语义：默认只控 system 总量 + priority 竞争；
 * `layerShares` 仅对显式配置的层生效（硬顶 = contentBudget × share）。
 */
export interface ContextAssemblerConfig {
  /** system 预算占 contextWindow 比例（默认 0.22）；窗口未知时不生效 */
  systemBudgetRatio?: number;
  /** 显式 system 预算 token（窗口未知时仍可用，优先于 ratio） */
  systemBudgetTokens?: number;
  /**
   * 易变快照组（E8，placement='snapshot' 层）的 token 预算。
   * 缺省不设上限；设置后快照组超预算按层优先级截断/丢弃。
   */
  snapshotBudgetTokens?: number;
  /** 显式压缩目标 token；窗口未知时用于结构压缩/assemble 预算 */
  compactTargetTokens?: number;
  /**
   * 单层硬顶：层 id → contentBudget 比例 [0,1]。
   * 默认不配置 = 无单层配额。配置了的层超出会先被截断到硬顶。
   */
  layerShares?: Partial<Record<'wisdom' | 'persona' | 'skill' | 'knowledge' | 'cognition' | 'memory' | 'runtime', number>>;
  /**
   * 是否在 AssembleManifest.layers[].preview 写入层正文截断（默认 true）
   * 开启后 Web「上下文」面板可展示层预览；正文不进入模型输入。
   */
  includeLayerPreview?: boolean;
  /** preview 最大字符数（默认 400） */
  layerPreviewChars?: number;
  /**
   * 是否在 AssembleManifest.layers[].content 写入层正文全文（默认 true）
   * 点选层时 Web 展示具体内容。
   */
  includeLayerContent?: boolean;
}

/** 全局运行宪法配置 */
export interface ConstitutionConfig {
  mode: 'product' | 'custom' | 'off';
  /** custom 模式必填 */
  path?: string | null;
}



// ── 集中模型配置 ──

/**
 * 集中模型定义
 *
 * 在 models[] 中集中定义，agent 通过 id 或 "provider/model" 引用。
 * 避免多 agent 使用同一模型时重复配置。
 */
export interface ModelDefinition {
  /** 模型唯一标识（可选，默认为 "provider/model"） */
  id?: string;
  /** Provider 名称（引用 providers[].name） */
  provider: string;
  /** 模型名称 */
  model: string;
  /** 最大 token 数 */
  maxTokens?: number;
  /** 上下文窗口大小 */
  contextWindow?: number;
  /** 失败时的备选模型（支持 string 引用或内联配置） */
  fallbackModels?: (string | ModelDefinition)[];
}



/**
 * 全局默认值
 */
export interface Defaults {
  /**
   * 默认上下文窗口（仅当用户显式配置时生效）。
   * 未配置时模型 contextWindow 保持未知，不自动填 200k。
   */
  contextWindow?: number;
}





// ── 模型能力声明 ──

/** 模型输入类型 */
export type ModelInputType = 'text' | 'image' | 'audio' | 'video';

/** 单个模型能力定义（models.providers[].models[] 中的元素） */
export interface ModelCapability {
  /** 模型 ID（provider 内唯一，如 "mimo-v2.5-pro"） */
  id: string;
  /** 模型名称（实际发送给 API 的名称，默认等于 id） */
  name?: string;
  /** 是否支持推理/思考模式 */
  reasoning?: boolean;
  /** 支持的输入类型 */
  input?: ModelInputType[];
  /** 上下文窗口大小 */
  contextWindow?: number;
  /** 最大输出 token 数 */
  maxTokens?: number;
  /** 模型级采样温度：请求未显式指定时由 provider 采用；未配置则不发送 */
  temperature?: number;
}



/** Provider 定义（新格式，嵌入在 models.providers 中） */
export interface ModelProviderConfig {
  /** API 基础 URL */
  baseUrl: string;
  /** API Key（支持 ${ENV_VAR} 语法）；省略/空 = 不发鉴权（keyless） */
  apiKey?: string;
  /** API 协议族；与 plugin 可叠加（plugin 在协议族上做方言），缺省 openai-completions */
  api?: 'openai-completions' | 'anthropic-messages';
  /** 插件 Provider 贡献 id（manifest contributes.providers）；可选叠加在 api 之上 */
  plugin?: string;
  /** 此 provider 下的模型列表 */
  models: ModelCapability[];
  /** 请求超时（秒） */
  timeoutSeconds?: number;
  /**
   * 插件自定义旋钮（按 contributes.providers 契约由插件自行校验）。
   * 仅放非密钥配置；密钥只走 apiKey（credential 通道），出现在此处视为配置错误。
   */
  options?: Record<string, unknown>;
}



/** 模型级别定义（primary + fallback 降级链） */
export interface LevelConfig {
  /** 主模型，格式: provider/model */
  primary: string;
  /** 降级模型列表（按优先级排列，格式: provider/model） */
  fallback?: string[];
}

/** 模型级别映射表（级别名 → 级别定义） */
export type LevelMap = Record<string, LevelConfig>;

/** Embedding API 协议 */
export type EmbeddingApiType = 'openai' | 'ollama' | 'http' | 'custom';

/** 向量检索引擎 */
export type VectorEngineChoice = 'auto' | 'js' | 'sqlite-vec';

/** HTTP 请求/响应字段映射（通用远程 embedding） */
export interface EmbeddingHttpMappingConfig {
  inputField?: string;
  modelField?: string;
  embeddingsPath?: string;
  itemEmbeddingPath?: string;
  extraBody?: Record<string, unknown>;
}

/**
 * Embedding 模型配置（models.embedding）
 *
 * 放在 models 节点下：memory / knowledge / plugin 等可共用同一 embedding。
 * 未配置时检索退化为关键词路径。
 *
 * 鉴权：apiKey 可省略或 ""（不发 Authorization），适合内网/无鉴权远程。
 * provider 仅在 apiKey 未写出时继承其凭据。
 */
export interface EmbeddingModelConfig {
  /** 显式关闭；缺省视为开启（仅当节点存在时才启用向量） */
  enabled?: boolean;
  /** 嵌入 API 协议；缺省按 provider/baseUrl 推断（openai 兼容） */
  type?: EmbeddingApiType;
  /** 引用 models.providers 的 key，继承 baseUrl；apiKey 仅在未写出时继承 */
  provider?: string;
  /** 模型名 */
  model: string;
  baseUrl?: string;
  /** API Key；"" 或省略且未继承 = 不发送鉴权头 */
  apiKey?: string;
  /** Key 所在 Header；默认 Authorization。"" = 不发送 */
  apiKeyHeader?: string;
  /** Key 前缀；Authorization 默认 "Bearer " */
  apiKeyPrefix?: string;
  /** 请求 path；openai 默认 /embeddings，ollama 默认 /api/embeddings */
  path?: string;
  /** 额外请求头 */
  headers?: Record<string, string>;
  /** 通用 HTTP 字段映射 */
  request?: EmbeddingHttpMappingConfig;
  /** 是否支持批量（仅单条接口时设 false） */
  supportsBatch?: boolean;
  /** 单次批量上限（百炼 qwen3.7-text-embedding=20；超出自动切片） */
  maxBatchSize?: number;
  /** 请求超时 ms */
  timeoutMs?: number;
  /** 向量维度（会作为请求体 dimensions 下发） */
  dimensions?: number;
  /** 向量检索引擎；auto=优先 sqlite-vec，失败退回 JS */
  vectorEngine?: VectorEngineChoice;
  /** sqlite-vec 扩展路径（可选） */
  sqliteVecExtensionPath?: string;
}

/** Rerank API 协议方言 */
export type RerankApiType = 'cohere' | 'voyage' | 'tei' | 'http';

/** Rerank HTTP 请求/响应字段映射（type=http 或覆盖预设默认） */
export interface RerankHttpMappingConfig {
  /** 请求体查询字段（各预设缺省 `query`） */
  queryField?: string;
  /** 请求体文档列表字段（cohere/voyage=`documents`，tei=`texts`） */
  documentsField?: string;
  /** 请求体返回条数字段（cohere=`top_n`，voyage=`top_k`）；空字符串 = 不发送（tei 缺省） */
  topNField?: string;
  /** 请求体模型字段；空字符串 = 不发送（tei 缺省不发送） */
  modelField?: string;
  /** 响应结果数组路径：`results` / `data`；空字符串 = 根即数组（tei） */
  resultsPath?: string;
  /** 结果条目下标字段，默认 `index` */
  indexField?: string;
  /** 结果条目分数字段：`relevance_score` / `score` */
  scoreField?: string;
  /** 附加到请求体的静态字段 */
  extraBody?: Record<string, unknown>;
}

/**
 * Rerank 模型配置（models.rerank）
 *
 * 放在 models 节点下：knowledge / memory 等可共用同一重排服务。
 * 未配置（或 enabled=false）时检索维持现有向量/关键词排序。
 *
 * 鉴权语义与 {@link EmbeddingModelConfig} 一致：
 * - `apiKey` 为 `""`：强制无鉴权（即使 provider 有 key）
 * - `apiKey` 未写出且配置了 `provider`：继承该 provider 的 apiKey
 * - 两者都没有：无鉴权
 */
export interface RerankModelConfig {
  /** 显式关闭（缺省视为开启；仅当节点存在时才启用重排） */
  enabled?: boolean;
  /** 协议方言；缺省 cohere（llama.cpp/vLLM/Jina/Cohere 共用） */
  type?: RerankApiType;
  /** 引用 models.providers 的 key，继承 baseUrl；apiKey 仅在未写出时继承 */
  provider?: string;
  /** 模型名（如 bge-reranker / rerank-v3.5） */
  model: string;
  baseUrl?: string;
  /** API Key；"" 或省略 = 不发送鉴权（适合内网/无鉴权远程） */
  apiKey?: string;
  apiKeyHeader?: string;
  apiKeyPrefix?: string;
  /** 请求 path；缺省 cohere/voyage=/v1/rerank，tei=/rerank */
  path?: string;
  /** 额外请求头 */
  headers?: Record<string, string>;
  /** 通用 HTTP 字段映射（覆盖预设默认） */
  request?: RerankHttpMappingConfig;
  /** 精排返回条数上限（服务端取 top N，其余候选由调用方按融合序补尾）；调用方可覆盖 */
  topN?: number;
  /** 请求超时 ms */
  timeoutMs?: number;
}

/**
 * DecisionModelConfig — 决策模型配置（TypeSafe System One 协议，POST …/v1/systemone）
 *
 * 放在 models 节点下：recall 门控 / RAG 后置判断 / 路由分派等微决策共用一份。
 * 未配置（或 enabled=false）时消费点维持现有路径（LLM 往返或启发式），可降级。
 *
 * 协议单一（无方言）：平台差异只有 base 路径与可选头（如火山方舟
 * ark-beta-systemone-api），用 `path`/`headers` 透传。
 *
 * 鉴权语义与 {@link EmbeddingModelConfig} 一致：
 * - `apiKey` 为 `""`：强制无鉴权（即使 provider 有 key）
 * - `apiKey` 未写出且配置了 `provider`：继承该 provider 的 apiKey
 * - 两者都没有：无鉴权
 */
export interface DecisionModelConfig {
  /** 显式关闭（缺省视为开启；仅当节点存在时才启用决策路径） */
  enabled?: boolean;
  /** 协议类型；现仅 systemone 一种（与 embedding/rerank 配置面同形） */
  type?: 'systemone';
  /** 引用 models.providers 的 key，继承 baseUrl；apiKey 仅在未写出时继承 */
  provider?: string;
  /** 模型名：自托管路由端点（llama.cpp/Ollama）必填；单模型托管可省 */
  model?: string;
  baseUrl?: string;
  /** API Key；显式 "" = 强制无鉴权；未写出且配了 provider 时继承 provider 的 apiKey；否则不发鉴权头 */
  apiKey?: string;
  apiKeyHeader?: string;
  apiKeyPrefix?: string;
  /** 请求 path；缺省 /v1/systemone（百炼 = /compatible-mode/v1/systemone） */
  path?: string;
  /** 平台特有头透传（如火山方舟 ark-beta-systemone-api: true） */
  headers?: Record<string, string>;
  /** 单次调用问题数上限（缺省 16；协议上限 32，百炼限 16） */
  maxQuestions?: number;
  /** 请求超时 ms */
  timeoutMs?: number;
}

/** 新格式的 models 配置 */
export interface ModelsConfig {
  /** Provider 映射（key = provider 名称） */
  providers: Record<string, ModelProviderConfig>;
  /** 模型级别映射（子系统通过级别名引用具体模型） */
  level?: LevelMap;
  /** Embedding 模型配置（可选；多处可复用） */
  embedding?: EmbeddingModelConfig;
  /** Rerank 模型配置（可选；knowledge/memory 共用） */
  rerank?: RerankModelConfig;
  /** Decision 决策模型配置（可选；门控/路由等微决策共用） */
  decision?: DecisionModelConfig;
}



// ── 完整配置 ──

/** 自主子系统配置（框架级：搜索路径与审计；子系统自身参数写在各自 config.yaml） */
/** ModelCallConfig — octopi.json 中的 modelCall 字段（引擎模型调用 watchdog 超时） */
export interface ModelCallConfig {
  /** 流式 chunk 间最大静默（含首 token 等待），毫秒 */
  idleTimeoutMs?: number;
  /** 单次模型调用总时长上限，毫秒 */
  absoluteTimeoutMs?: number;
  /** 回退链单节点等待首个内容 chunk 的上限，毫秒 */
  fallbackAttemptTtftMs?: number;
  /** 回退链失败节点的降级窗口，毫秒（缺省等于 fallbackAttemptTtftMs） */
  fallbackDegradeTtlMs?: number;
  /** 回退链单节点非流式整响应上限，毫秒（缺省 240000） */
  fallbackChatAttemptMs?: number;
}

export interface SubsystemsConfig {
  /**
   * 审计日志目录（默认 `~/.octopi/audit`）。
   * `false` = 显式关闭子系统审计。
   */
  auditDir?: string | false;
  /** 允许注册：id / packageId / `memory.steward.*` 前缀 */
  allowlist?: string[];
  /** 禁止注册（deny 优先） */
  denylist?: string[];
}

/**
 * 完整配置文件结构（v0.3.0）
 */
export interface HarnessConfig {
  /** 自主子系统配置 */
  subsystems?: SubsystemsConfig;
  /**
   * 委派编排（arch/delegation.md §8）。
   * `maxActiveDelegationsPerSession` 是失控防护，不是并发闸（D9）。
   */
  delegation?: {
    maxActiveDelegationsPerSession?: number;
  };

  /** Agent 列表 */
  agents: AgentConfig[];
  /** 模型配置（集中定义 provider + model） */
  models: ModelsConfig;
  /** 全局默认值 */
  defaults?: Defaults;
  /** Plugin 配置 */
  plugins?: PluginConfig;
  /** Run 安全阀 / 策略（budgetPolicy；无默认 token hard） */
  budgetPolicy?: BudgetPolicyJsonConfig;
  /** fleet 期望状态播种（P0c Q3=A；arch/service-topology-p0c.md §4.1） */
  fleet?: { replicasPerVersion?: number };
  /** 过程监督配置（行为监督；与 budget 组合） */
  runGuard?: RunGuardJsonConfig;
  /** 模型调用 watchdog 超时（modelCall 段） */
  modelCall?: ModelCallConfig;
  /** 激活宿主（long-lived；Escalate/AgentSignal 等） */
  agentRuntime?: AgentRuntimeJsonConfig;
  /** SessionSchedule 预算与兜底 tick */
  schedules?: SchedulesJsonConfig;
  /** 会话封存/回收站保留策略（arch/session-archive-recycle.md §6） */
  archives?: import('./config-schema/archives.js').ArchivesConfig;
  /** 上下文引擎配置 */
  contextEngine?: ContextEngineConfig;
  /** 公用能力 summary（harness/context/capabilities） */
  summary?: SummaryCapabilityConfig;
  /** 公用能力 documents（DocumentPort 读抽取） */
  documents?: DocumentsCapabilityConfig;
  /** file_read 图像查看成本闸 */
  imageView?: ImageViewConfig;
  /** system prompt 七层装配器 / 全局宪法（唯一声明面：context 域；v0.98.11 起顶层简写已删除） */
  context?: {
    constitution?: ConstitutionConfig;
    contextAssembler?: ContextAssemblerConfig;
  };
  /** Memory 写入/置信度策略 */
  memory?: {
    profile?: 'personal_assistant' | 'embedded_interactive' | 'embedded_headless';
    /**
     * 召回注入门控（decision 模型三档判决 adopt/demote/drop）：
     * auto = 配置了 models.decision 即把关（显式 memory_search 不过闸）；off = 显式关闭。
     * 把关失败/超时降级回现状注入。
     */
    recallJudge?: 'auto' | 'off';
    /** 门控每轮总预算 ms（分批到预算尽；超时降级回现状注入） */
    recallJudgeTimeoutMs?: number;
    /** 自动补录开关（默认 true）；false 时不启动 BackfillTrigger */
    backfill?: {
      enabled?: boolean;
      /** 空闲漂移阈值 ms（默认 20min） */
      idleDelayMs?: number;
      /** 覆盖差扫描间隔 ms（默认 6h） */
      gapScanMs?: number;
      /** 密度预筛最少 user 轮次（默认 2） */
      minUserTurns?: number;
      /** 密度预筛最少实质字符量（默认 200） */
      minTotalChars?: number;
    };
    /** 按类型衰减曲线（govern 每轮 decay()） */
    decay?: {
      typeParams?: Partial<
        Record<'fact' | 'method' | 'norm', { idleDays?: number; factor?: number; min?: number }>
      >;
    };
    /** health 双脉搏阈值（MemoryHealthProbe） */
    health?: {
      intervalMs?: number;
      shadowBacklogLimit?: number;
      limits?: Partial<Record<'fact' | 'method' | 'norm', number>>;
    };
    confidence?: {
      injectMinScore?: number;
      channelPriors?: Partial<Record<'user_directive' | 'decision' | 'fail_fix' | 'model_inference' | 'admin', number>>;
    };
    /** 检索相关性地板与混合排序（自动注入宁缺毋滥） */
    retrieval?: {
      /** 向量路径最低余弦相似度（显式固定地板；缺省 = 校准地板，fallback 0.35） */
      minSimilarity?: number;
      /** 混合排序相似度权重（默认 0.65） */
      similarityWeight?: number;
      /** 关键词路径最低命中分（默认 3） */
      minKeywordScore?: number;
      /** 锚点精确命中旁路（标识符硬匹配地板下再准入） */
      anchorBypass?: {
        /** 默认 true */
        enabled?: boolean;
        /** 每查询再准入上限（默认 2） */
        limit?: number;
        /** 锚点命中排序加成（默认 0.05） */
        rankBoost?: number;
      };
      /** near-miss 采样带宽 δ（[floor−δ, floor) 落选条目记本地遥测；默认 0.05） */
      nearMissDelta?: number;
      /** 召回地板校准（无关题库对活语料取最佳分位数；显式 minSimilarity 永远优先） */
      calibration?: {
        /** 默认 true */
        enabled?: boolean;
        /** 无关查询最佳分的分位（默认 0.95） */
        quantile?: number;
        /** 触发校准的最小活语料条数（默认 20） */
        minCorpusSize?: number;
        /** 校准有效期天数（默认 14） */
        maxAgeDays?: number;
        /** 语料变化触发重算的倍率，双向（默认 1.5） */
        sizeChangeRatio?: number;
        /** 无关题库：内置（默认）或部署侧自定义列表（≥30 条） */
        querySet?: 'bundled' | string[];
      };
    };
    gates?: {
      maxLength?: Partial<Record<'fact' | 'method' | 'norm', number>>;
    };
  };
  /** Cognition 概念图谱（arch/cognition-graph-formation.md）；steward 调参面在子系统 config.yaml metadata.config */
  cognition?: {
    enabled?: boolean;
    relations?: {
      causesMinIndependentMemories?: number;
    };
    identity?: {
      mergeThreshold?: number;
      candidateBandHi?: number;
      semanticSeedMaxDistance?: number;
      semanticSeedEmbedTimeoutMs?: number;
    };
    capacity?: {
      stopNodes?: number;
      stopEdges?: number;
      /** 容量三态 warn 水位（出生闸 warn 档收紧 MDL 门槛触发线；报表同源 stats().capacityLevel） */
      warnNodes?: number;
      warnEdges?: number;
    };
  };
  /** Wisdom 判断范式（arch/wisdom-layer-formation.md）；steward 调参面在子系统 config.yaml metadata.config */
  wisdom?: {
    enabled?: boolean;
    capacity?: {
      hardCap?: number;
    };
    injection?: {
      coreMaxItems?: number;
      scenarioMaxItems?: number;
      /** trial 轮转试用名额（缺省 1——弱相关搭车轮转，R4；0 = 关闭轮转） */
      trialMaxItems?: number;
      trialVisible?: boolean;
      /** 语义场景匹配阈值（OP-5；缺省 0.40 / 0.60，随部署 embedding 模型可调） */
      semanticMatchThreshold?: number;
      semanticFullHitThreshold?: number;
    };
  };
  /** Knowledge 检索/召回（全局缺省；agents[].knowledge.recall 可覆盖） */
  knowledge?: KnowledgeRuntimeConfig;
  /**
   * 安全策略（安全不可绕过：无总开关）
   *
   * 硬边界与 ToolCallRiskPolicy 始终执行；此处只调处置/范围/灵敏度。
   */
  /**
   * 命名凭证库策略（SEC-3c）
   * 默认：有绑定则强制；无绑定可解析。requireBindings=true 时无绑定即拒。
   */
  credentials?: {
    requireBindings?: boolean;
  };

  security?: {
    /**
     * 风险命中后的处置（硬边界不受影响）
     * - `block`（默认）：按 severity 拦截
     * - `audit`：只记事件，不拦
     */
    enforce?: 'block' | 'audit';
    /** 注入检测灵敏度 */
    injectionSensitivity?: 'low' | 'medium' | 'high';
    /**
     * 工具/引擎出站网络门禁（http_request、Knowledge 默认）
     * 默认拒私网/环回/metadata；内网目标需显式 allowPrivateNetwork
     */
    network?: {
      /** 显式放行私网/环回（lab/内网）；metadata/链路本地始终拒绝 */
      allowPrivateNetwork?: boolean;
    };
    /** 绝对路径额外允许范围 */
    allowedPaths?: string[];
  };
  /** Channel 列表 */
  channels?: ChannelConfig[];
  /** Session 配置 */
  session?: SessionConfig;
  /** 多租户渠道锚定策略（arch/multi-tenancy.md §9） */
  tenancy?: TenancyConfig;
  /**
   * 工具效应隔离策略（宪法 I5）
   *
   * - `none`（默认）：多 Session 共享 agent.workspace
   * - `session-subdir`：cwd → `<workspace>/<sessionId>/`
   * - `session-lock`：共享路径；同 sessionId 由 Runner 锁串行（不路径隔离）
   */
  toolIsolation?: 'none' | 'session-subdir' | 'session-lock';
  /** ToolEffectPolicy 运行模式（P3） */
  effectPolicy?: import('./harness/extension/execution-environment/effect-policy.js').EffectPolicyConfig;
  /**
   * Session ACL 角色目录（E6）
   *
   * 缺省使用内置五角色；可覆盖/新增。handoff 默认仅宿主。
   */
  sessionAcl?: import('@octopi-agent/engine/harness/governance/session-acl/types.js').SessionAclConfig;
  /**
   * send_file 外发限额
   *
   * - `maxBytes`：单文件上限（字节）；缺省 2GB
   * - `maxReleasesPerSession`：每会话 release 次数；缺省 / 0 = 不限
   */
  fileSend?: {
    maxBytes?: number;
    maxReleasesPerSession?: number;
  };
  /** 并发控制配置 */
  concurrency?: {
    /** 多 Key Provider 负载均衡池 */
    providerPool?: {
      /** 池中的 slot 列表 */
      slots: Array<{
        /** 引用 providers[].name */
        provider: string;
        /** 权重（默认 1） */
        weight?: number;
        /** slot 级限流配置（覆盖全局默认） */
        rateLimit?: {
          requestsPerMinute: number;
          burstCapacity?: number;
          maxWaitMs?: number;
        };
      }>;
      /** 路由配置 */
      routing?: {
        /** 路由策略（默认 sticky） */
        strategy?: 'sticky' | 'round-robin' | 'least-loaded';
        /** 粘滞超时（毫秒，默认 1800000） */
        stickyTtlMs?: number;
        /** 故障转移模式（默认 auto） */
        failover?: 'auto' | 'manual';
      };
      /** 全局默认限流配置 */
      rateLimit?: {
        requestsPerMinute: number;
        burstCapacity?: number;
        maxWaitMs?: number;
      };
    };
    /** Session 并发控制 */
    sessionGate?: {
      /** 最大并发 session 数（默认 50） */
      maxConcurrent?: number;
      /** 排队超时（毫秒，默认 30000） */
      waitTimeoutMs?: number;
    };
  };
  /** 网络搜索配置（web_search 工具） */
  webSearch?: WebSearchToolConfig;
  /** 浏览器操作配置（browser_* 工具；缺省默认开） */
  browser?: BrowserToolConfig;
  /** Web UI 运行配置 */
  web?: {
    /** Web UI 源码目录（含 package.json）；未设置时按 CLI 内置顺序探测 */
    dir?: string;
    /**
     * Web UI / Gateway 监听 host
     *
     * `local`（默认，仅本机）| `lan`（局域网）| 具体 IP/主机名。
     * 与 `channels[].host` 各自生效；局域网访问两者都需放开。
     */
    host?: NetworkHostConfig;
  };
  /** 产品 Observer 通道（开发/测试 Run 现场；生产可 summary/off） */
  observer?: import('@octopi-agent/engine/harness/observability/observer/types.js').ObserverConfig;
  /** 可观测性配置 */
  observability?: {
    /** 日志级别: 0=FATAL, 1=ERROR, 2=WARN, 3=INFO, 4=DEBUG, 5=TRACE */
    level?: number;
    /** 控制台输出级别（null = 不输出到控制台） */
    consoleLevel?: number | null;
    /** Trace 文件输出目录（null = 不输出到文件） */
    traceDir?: string | null;
    /** 是否记录流式 delta（数据量大，默认关闭） */
    captureStreamDeltas?: boolean;
    /** 是否记录完整模型请求 */
    captureModelRequest?: boolean;
    /**
     * LLM wire dump：把 provider 实际发送的完整请求体按 session 落盘，用于比对前缀稳定性
     *
     * 默认关闭。落盘根目录缺省 `<OCTOPI_HOME>/logs/llm-requests`；
     * 分析命令：`octopi llm-diff [sessionId]`。
     *
     * 生效路径：`octopi serve`（CLI daemon 自建共享 sink）。库嵌入方可把
     * `createWireDumpSink()` 的结果经 `createProviderFromConfig(name, pc, { wireDump })` 注入。
     * 配置面只含纯数据（不含 `resolveContext` 等运行时钩子）。
     */
    llmRequestDump?: import('./integration/providers/wire-dump.js').WireDumpConfig;
    /**
     * 事件循环停滞看门狗（缺省开启）
     *
     * worker 心跳检测主循环冻结（2026-10-28 事故的自检器官）；报告落
     * `<OCTOPI_HOME>/logs/loop-watchdog.jsonl`，macOS 缺省自动 `sample` 抓阻塞栈。
     * 存在合法长同步作业的部署应放宽 `stallThresholdMs`。
     */
    loopWatchdog?: import('./integration/observability/loop-watchdog.js').LoopWatchdogOptions;
  };
}

/**
 * 判断 models 字段是否为新格式（ModelsConfig 对象）
 */

/**
 * 从 ModelsConfig 提取所有模型的扁平列表（供 resolveModelConfig 查找）
 */
export function flattenModels(config: ModelsConfig): NormalizedModelInfo[] {
  const result: NormalizedModelInfo[] = [];
  for (const [providerName, pc] of Object.entries(config.providers)) {
    for (const mc of pc.models) {
      result.push({
        id: `${providerName}/${mc.id}`,
        provider: providerName,
        // 请求模型字段 = 目录 id；`name` 是纯展示名，绝不进请求（曾被误当 model 发出 → API 400）
        model: mc.id,
        contextWindow: mc.contextWindow,
        maxTokens: mc.maxTokens,
      });
    }
  }
  return result;
}



export function resolveModelConfig(
  modelRef: string | _ModelConfig,
  models: NormalizedModelInfo[],
  defaults?: Defaults,
  levelMap?: Record<string, { primary: string; fallback?: string[] }>,
): _ModelConfig {
  // 仅当用户配置了 defaults.contextWindow 时才作为兜底；不自动猜 200k
  const defaultContextWindow = defaults?.contextWindow;

  // 内联对象（向后兼容）— 未写的 contextWindow 保持 undefined（未知）
  if (typeof modelRef === 'object') {
    const resolved = { ...modelRef };
    if (resolved.contextWindow == null && defaultContextWindow != null) {
      resolved.contextWindow = defaultContextWindow;
    }
    resolved.fallbackModels = resolveFallbackModels(resolved.fallbackModels as any, models, defaults, 1);
    return resolved;
  }

  // level 档位名（如 "standard"）→ 按 levelMap primary 解析（递归不传 levelMap，禁止 level→level 链）
  const level = levelMap?.[modelRef];
  if (level) {
    const resolved = resolveModelConfig(level.primary, models, defaults);
    const fallbacks = (level.fallback ?? []).map((f) => resolveModelConfig(f, models, defaults));
    if (fallbacks.length > 0) {
      resolved.fallbackModels = fallbacks;
    }
    return resolved;
  }

  // string 引用：按 id 查找（格式为 "provider/modelId"）
  const ref = modelRef;
  const found = models.find(m => m.id === ref);

  if (found) {
    return {
      provider: found.provider,
      model: found.model,
      contextWindow: found.contextWindow ?? defaultContextWindow,
      fallbackModels: resolveFallbackModels(undefined, models, defaults),
    };
  }

  // 兜底：尝试解析 "provider/model" 格式
  const slashIdx = ref.indexOf('/');
  if (slashIdx > 0) {
    return {
      provider: ref.slice(0, slashIdx),
      model: ref.slice(slashIdx + 1),
      contextWindow: defaultContextWindow,
    };
  }

  throw new Error(
    `Cannot resolve model "${ref}". ` +
    `Available models: ${(models ?? []).map(m => m.id ?? `${m.provider}/${m.model}`).join(', ') || '(none)'}`
  );
}

/**
 * 定义写入软校验的 model 引用解析工厂（E1 评审 MAJOR-2/3 收口）：从 definition
 * 提取 `model` 引用（string 档位名 / 复合 id / 内联对象）并按**运行时配置**解析成
 * `(provider, model)` 对列表（含对象形态 `fallbackModels` 展开）——解析语义与运行时
 * 完全同源（`resolveModelConfig`：levelMap 档位 → flattenModels 精确 id → 复合串兜底），
 * 不做第二套字符串切分。引用解析失败（坏引用）异常穿透，由 RegistryService 包装
 * `registry_invalid_model_ref` 拒写入。
 *
 * @param getRawConfig - 现取 raw 配置（热更可见）的回调
 * @returns ModelRefResolver（null = 非 JSON / 无 model 引用 / 无模型配置上下文——不校验）
 */
export function createModelRefResolver(
  getRawConfig: () => { models?: ModelsConfig; defaults?: Defaults },
): (definitionJson: string) => { provider: string; model: string }[] | null {
  return (definitionJson: string): { provider: string; model: string }[] | null => {
    let parsed: unknown;
    try {
      parsed = JSON.parse(definitionJson);
    } catch {
      return null; // 非 JSON：写入面 requireJson 先行拒
    }
    if (typeof parsed !== 'object' || parsed === null || Array.isArray(parsed)) return null;
    const modelRef = (parsed as { model?: unknown }).model;
    if (modelRef === undefined || modelRef === null) return null;
    const raw = getRawConfig();
    if (!raw?.models) return null; // 无模型配置上下文：不校验
    const cfg = resolveModelConfig(
      modelRef as string | _ModelConfig,
      flattenModels(raw.models),
      raw.defaults,
      raw.models.level,
    );
    const out = [{ provider: cfg.provider, model: cfg.model }];
    for (const fb of cfg.fallbackModels ?? []) {
      out.push({ provider: fb.provider, model: fb.model });
    }
    return out;
  };
}

/**
 * L1 供给清单工厂（E1 目录 offering 写入校验，E3 收尾补丁）：把 `models.providers`
 * 的全部 `(provider, model)` 对摊平给 RegistryService 做 offering 接线校验——与
 * `createModelRefResolver` 同一 `flattenModels` 单源，不做第二套切分。
 *
 * @param getRawConfig - 现取 raw 配置（热更可见）的回调
 * @returns ModelSupplierCatalog（null = 无 models 配置上下文——不校验）
 */
export function createModelSupplierCatalog(
  getRawConfig: () => { models?: ModelsConfig },
): () => { provider: string; model: string }[] | null {
  return (): { provider: string; model: string }[] | null => {
    const raw = getRawConfig();
    const models = raw?.models;
    if (!models || typeof models !== 'object') return null; // 无模型配置上下文：不校验
    // 形状守卫（raw 来自 FileConfigService 仅 JSON.parse，无 Zod）：providers 缺失或
    // 某 provider 缺 models[] 时 flattenModels 会抛 TypeError（→ 路由 500）——按
    // 「供给上下文不可用」降级为 null（不校验），不把坏配置升级成未分类崩溃。
    const providers = (models as { providers?: unknown }).providers;
    if (!providers || typeof providers !== 'object' || Array.isArray(providers)) return null;
    for (const pc of Object.values(providers as Record<string, unknown>)) {
      if (!pc || typeof pc !== 'object' || !Array.isArray((pc as { models?: unknown }).models)) {
        return null;
      }
    }
    return flattenModels(models).map((m) => ({ provider: m.provider, model: m.model }));
  };
}



/**
 * 解析回退模型列表
 *
 * 将 (string | ModelConfig)[] 统一解析为 ModelConfig[]。
 * string 引用按 resolveModelConfig 同样的逻辑查找。
 */
const MAX_FALLBACK_DEPTH = 5;

function resolveFallbackModels(
  fallbacks: Array<string | _ModelConfig> | undefined,
  models: NormalizedModelInfo[],
  defaults?: Defaults,
  depth: number = 0,
): _ModelConfig[] | undefined {
  if (depth >= MAX_FALLBACK_DEPTH) {
    console.warn('[config] Fallback model nesting exceeds maximum depth, truncating');
    return undefined;
  }
  if (!fallbacks || fallbacks.length === 0) return undefined;
  return fallbacks.map(fb => {
    if (typeof fb === 'string') {
      const found = models.find(m => m.id === fb);
      if (found) {
        return {
          provider: found.provider,
          model: found.model,
          contextWindow: found.contextWindow ?? defaults?.contextWindow,
        };
      }
      const slashIdx = fb.indexOf('/');
      if (slashIdx > 0) {
        return {
          provider: fb.slice(0, slashIdx),
          model: fb.slice(slashIdx + 1),
          contextWindow: defaults?.contextWindow,
        };
      }
      throw new Error(`Cannot resolve fallback model "${fb}"`);
    }
    const m = fb as _ModelConfig;
    return {
      provider: m.provider,
      model: m.model,
      maxTokens: m.maxTokens,
      contextWindow: m.contextWindow ?? defaults?.contextWindow,
      fallbackModels: resolveFallbackModels(m.fallbackModels, models, defaults, depth + 1),
    };
  });
}

/** 内部使用的规范化配置（loadConfig 输出） */
export interface NormalizedHarnessConfig extends HarnessConfig {
  /** 从 models.providers 提取的扁平模型列表 */
  flatModels: NormalizedModelInfo[];
  /** 从 models.level 解析的级别映射（已规范化） */
  levelMap?: LevelMap;
}



/** 扁平化的模型信息（供 resolveModelConfig 查找） */
export interface NormalizedModelInfo {
  id: string;
  provider: string;
  model: string;
  contextWindow?: number;
  maxTokens?: number;
}

// ── Provider 工厂 ──

// ── 观测装配（F3/D5）──

/**
 * 按 `observability.llmRequestDump` 配置构造 wire dump sink
 *
 * 放在组合根（本文件）而非 Harness：Harness 不得依赖 Integration（层规则）。
 * `octopi serve`（CLI daemon）与库嵌入（config-bridge）共用本函数，避免两套接线漂移。
 * provider 被跨 session 复用，身份只能在调用瞬间从 RunScope 取。
 *
 * @param cfg - `observability.llmRequestDump` 配置段
 * @returns sink；未启用时 undefined
 */
export async function createWireDumpSinkFromConfig(
  cfg?: import('./integration/providers/wire-dump.js').WireDumpConfig,
): Promise<import('./integration/providers/wire-dump.js').WireDumpSink | undefined> {
  if (!cfg?.enabled) return undefined;
  // 与 withWireDump 一致按需加载：dump 未启用时 fs/crypto 不进常规 provider 创建路径
  const { createWireDumpSink } = await import('./integration/providers/wire-dump.js');
  return createWireDumpSink({
    dir: cfg.dir,
    maxCallsPerSession: cfg.maxCallsPerSession,
    maxBodyBytes: cfg.maxBodyBytes,
    maxResponseChars: cfg.maxResponseChars,
    resolveContext: () => {
      const scope = getRunScope();
      return scope
        ? { sessionId: scope.sessionId, agentId: scope.agentId, runId: scope.runId }
        : undefined;
    },
  });
}

/**
 * 适配插件未注册（禁用/加载失败/未安装）导致 provider 无法构造的专用错误。
 *
 * 构造循环按此类型「跳过 + 记录」（跳过仅限此情形，其他构造错误照旧 fail-loud），
 * 模型绑定解析再按记录做归因报错——arch/plugin-system-v1.md §P5「插件缺失处置拍板」。
 */
export class PluginProviderUnavailableError extends Error {
  /** 配置键（models.providers 的 key） */
  readonly providerName: string;
  /** 适配插件的 provider 贡献 id（models.providers[].plugin） */
  readonly pluginRef: string;

  /**
   * @param providerName - 配置键
   * @param pluginRef - 插件 provider 贡献 id
   */
  constructor(providerName: string, pluginRef: string) {
    super(
      `Provider "${providerName}": adaptation plugin provider "${pluginRef}" is not registered ` +
        `(plugin disabled, failed, or not installed) — provider not loaded`,
    );
    this.name = 'PluginProviderUnavailableError';
    this.providerName = providerName;
    this.pluginRef = pluginRef;
  }
}

/**
 * 判断错误是否为「适配插件未注册」——构造循环跳过语义的唯一判据。
 *
 * @param err - 捕获的错误
 * @returns 是否为插件 provider 不可用错误
 */
export function isPluginProviderUnavailable(err: unknown): err is PluginProviderUnavailableError {
  return err instanceof PluginProviderUnavailableError;
}

/**
 * 从 ModelProviderConfig 创建 ModelProvider 实例
 *
 * `api` 选择内置适配器（OpenAI / Anthropic）；`plugin` 路由到插件 Provider 工厂，
 * 可叠加在 `api` 之上（插件按协议族做方言）；两者都未设置时报错。
 * 使用动态 import 以支持 ESM。
 *
 * @param name - provider 名称
 * @param pc - provider 配置
 * @param options - 可选：wire dump sink（诊断用，见 `observability.llmRequestDump`）；
 *   `resolvePluginProvider` 解析插件 Provider 工厂（`pc.plugin` 必需）
 * @returns provider 实例（wire dump → 原生 provider 的装饰链；LLM 计时已 observability 化进 model.call.*）
 */
export async function createProviderFromConfig(
  name: string,
  pc: ModelProviderConfig,
  options?: {
    wireDump?: import('./integration/providers/wire-dump.js').WireDumpSink;
    resolvePluginProvider?: (
      ref: string,
    ) => import('./harness/extension/plugin-ecosystem/plugins/contribution-registry.js').PluginProviderRecord | undefined;
  },
): Promise<ModelProvider> {
  if (pc.api === undefined && pc.plugin === undefined) {
    throw new Error(`Provider "${name}": one of api | plugin must be set`);
  }
  // 契约（config-schema/models.ts §ModelCapability）：id = 请求的 model 字段，
  // name 仅展示（绝不进请求）。PluginProviderModelEntry.name 是「模型标识符」槽位
  // （与 ModelInfo.name 同义，providers 按它建模/查能力）——必须喂 id，不能喂展示名：
  // 喂展示名会让 defaultModel/对话探针发 "MiMo V2.6 Pro" 这种非法 model（400
  // Unsupported model），并让能力表按展示名索引、运行时 getModelInfo(id) 恒 miss。
  const models: PluginProviderModelEntry[] = pc.models.map((m) => {
    const entry: PluginProviderModelEntry = { name: m.id };
    if (m.contextWindow !== undefined) entry.contextWindow = m.contextWindow;
    if (m.maxTokens !== undefined) entry.maxOutputTokens = m.maxTokens;
    if (m.temperature !== undefined) entry.temperature = m.temperature;
    if (m.reasoning !== undefined) entry.reasoning = m.reasoning;
    if (m.input !== undefined) entry.input = m.input;
    return entry;
  });
  const defaultModel = pc.models[0]?.id;

  let decorate: (inner: ModelProvider) => ModelProvider = (inner) => inner;
  if (options?.wireDump) {
    // 仅诊断路径才加载 wire dump（fs/crypto 不进入常规 provider 创建）。
    // dump 必须贴在真实 provider 上才能拿到 `wireBodyFor`。
    const { withWireDump } = await import('./integration/providers/wire-dump.js');
    const sink = options.wireDump;
    decorate = (inner: ModelProvider) => withWireDump(inner, sink);
  }

  if (pc.plugin !== undefined) {
    const record = options?.resolvePluginProvider?.(pc.plugin);
    if (!record) {
      // typed 错误 = 构造循环的跳过判据（唯一可跳过情形）；归因信息随错误携带
      throw new PluginProviderUnavailableError(name, pc.plugin);
    }
    const built = await record.factory({
      providerName: name,
      baseUrl: pc.baseUrl,
      apiKey: pc.apiKey ?? '',
      models,
      ...(defaultModel === undefined ? {} : { defaultModel }),
      ...(pc.timeoutSeconds === undefined ? {} : { timeoutMs: pc.timeoutSeconds * 1000 }),
      ...(pc.api === undefined ? {} : { api: pc.api }),
      options: pc.options ?? {},
    });
    // 最小契约校验 + name 绑定：工厂结果必须挂在配置键下，
    // 否则 gateway 按 provider.name 注册会挂到错误的名字上
    for (const method of ['chat', 'stream', 'isAvailable'] as const) {
      if (typeof built?.[method] !== 'function') {
        throw new Error(`Provider "${name}": plugin provider "${pc.plugin}" factory returned an invalid ModelProvider (missing ${method})`);
      }
    }
    if (built.name !== name) {
      throw new Error(`Provider "${name}": plugin provider "${pc.plugin}" factory returned provider.name "${built.name}"; it must equal the config key "${name}"`);
    }
    // 出生 = 宿主验收：校验通过后登记工厂产物本身（先于 decorate——wire-dump
    // 副本的 dispose 转发链要闭合到退役标记上）。查询返回产物，插件私有方法
    // 只存在于产物上；宿主路由可能经装饰副本（仅 SPI 成员）转发到它。
    if (record.acceptInstance && !record.acceptInstance(built, name)) {
      console.warn(
        `Provider "${name}": plugin provider instance cannot be retirement-tracked (frozen/sealed); contribution lookup will report it as never instantiated`,
      );
    }
    return decorate(built);
  }

  const apiType = pc.api === 'anthropic-messages' ? 'anthropic' : 'openai';

  if (apiType === 'anthropic') {
    const { AnthropicProvider } = await import('./integration/providers/anthropic.js');
    return decorate(new AnthropicProvider({ name, apiKey: pc.apiKey ?? '', baseUrl: pc.baseUrl, models, defaultModel, timeoutMs: pc.timeoutSeconds ? pc.timeoutSeconds * 1000 : undefined }));
  }

  const { OpenAIProvider } = await import('./integration/providers/openai.js');
  return decorate(new OpenAIProvider({ name, apiKey: pc.apiKey ?? '', baseUrl: pc.baseUrl, models, defaultModel, timeoutMs: pc.timeoutSeconds ? pc.timeoutSeconds * 1000 : undefined }));
}

/**
 * 从 `channels[]` 配置条目创建插件 Channel Adapter。
 *
 * `plugin` 路由到插件 Channel 工厂（`contributes.channels` 命名贡献）；
 * 内置 `type: 'http'` 由 daemon 的 HttpChannelAdapter 装配，不走本函数。
 * 与 `createProviderFromConfig` 同闸：type | plugin 恰好其一，工厂是第二道闸。
 *
 * @param entry - channels[] 配置条目
 * @param resolvePluginChannel - 解析插件 Channel 工厂（`entry.plugin` 必需）
 * @returns ChannelAdapter 实例（最小契约校验，name 绑定渠道实例名 `entry.name ?? 贡献 id`）
 */
export async function createChannelAdapterFromConfig(
  entry: ChannelConfig,
  resolvePluginChannel: (
    ref: string,
  ) => import('./harness/extension/plugin-ecosystem/plugins/contribution-registry.js').PluginChannelRecord | undefined,
): Promise<import('./harness/extension/plugin-ecosystem/channel-types.js').ChannelAdapter> {
  if ((entry.type === undefined) === (entry.plugin === undefined)) {
    throw new Error('Channel: exactly one of type | plugin must be set');
  }
  if (entry.plugin === undefined) {
    throw new Error(`Channel type "${entry.type}" has no built-in adapter (built-ins: http); use "plugin" for plugin channels`);
  }
  const ref = entry.plugin;
  // 渠道实例名：entry.name 显式命名（同插件多实例，如 feishu-bot-1 / email-work）；
  // 缺省回落贡献 id —— 存量单实例行为不变。装配闸自卫：直调/测试绕过 schema 也拒坏名。
  if (entry.name !== undefined) {
    const nameError = channelInstanceNameError(entry.name);
    if (nameError !== null) {
      throw new Error(`Channel "${ref}": channels[].name ${nameError}`);
    }
  }
  const channelName = entry.name ?? ref;
  const record = resolvePluginChannel(ref);
  if (!record) {
    throw new Error(
      `Channel "${ref}": plugin channel "${ref}" is not registered (plugin disabled, failed, or not discovered)`,
    );
  }
  const built = await record.factory({
    channelName,
    apiKey: entry.apiKey ?? '',
    options: entry.options ?? {},
  });
  // 最小契约校验 + name 绑定：工厂结果必须挂在渠道实例名下，
  // 否则 gateway 按 adapter.name 注册、回复按 msg.channel 路由都会错位
  for (const member of ['start', 'send', 'stop'] as const) {
    if (typeof built?.[member] !== 'function') {
      throw new Error(`Channel "${channelName}": plugin channel factory returned an invalid ChannelAdapter (missing ${member})`);
    }
  }
  if (built.name !== channelName) {
    throw new Error(
      entry.name === undefined
        ? `Channel "${channelName}": plugin channel factory returned adapter.name "${built.name}"; it must equal the contribution id "${ref}"`
        : `Channel "${channelName}": plugin channel factory returned adapter.name "${built.name}"; it must equal the channel instance name "${channelName}" (channels[].name)`,
    );
  }
  // 出生 = 宿主验收：校验通过后登记实例，与 provider 同语义。
  // label 传渠道实例名（同贡献多实例不互顶替；热更替换同名实例仍正确退役旧者）
  if (record.acceptInstance && !record.acceptInstance(built, channelName)) {
    console.warn(
      `Channel "${channelName}": plugin channel instance cannot be retirement-tracked (frozen); contribution lookup will report it as never instantiated`,
    );
  }
  return built;
}

/**
 * 按 `observability` 配置构造 RunTelemetry 工厂（F3/D5 接线，组合根）
 *
 * TraceCollector → TraceLogger 按 `outputDir` 逐条同步落 JSONL（即 `traceDir`，无缓冲丢失风险）；
 * `level` / `consoleLevel` 与配置的 0–5 数值同构（FATAL=0 … TRACE=5，schema 已校验范围）。
 * `consoleLevel` 缺省 null：trace 走文件通道，不向 gateway.log 混入控制台副本（要副本显式配置）。
 *
 * @param cfg - `observability` 配置段（level / consoleLevel / traceDir / capture*）
 * @param options - 可选：trace 文件名前缀（多 agent 归属标识）
 * @returns RunTelemetry 工厂（供 `AgentBuilder.telemetryFactory()` 注入）
 */
export async function createTelemetryFactoryFromConfig(
  cfg: NonNullable<HarnessConfig['observability']>,
  options?: { filePrefix?: string },
): Promise<import('./harness/observability/run-telemetry.js').RunTelemetryFactory> {
  const { createRunTelemetry } = await import('./integration/observability/run-telemetry.js');
  const { TraceCollector } = await import('./integration/observability/trace-collector.js');
  const { getRunScope } = await import('./harness/run/run-scope.js');
  type TraceLevel = import('./integration/observability/trace-events.js').TraceLevel;
  // 配置 0–5 与 TraceLevel 数值同构；schema 保证 0-5 整数
  const level = (cfg.level ?? 3) as TraceLevel;
  const consoleLevel = (cfg.consoleLevel ?? null) as TraceLevel | null;
  // 前缀进文件名：非法字符替换，防 agentId 越界成路径
  const filePrefix = options?.filePrefix?.replace(/[^\w.-]/g, '_');
  return (traceOptions) =>
    createRunTelemetry({
      ...traceOptions,
      // model.call.* 归因：LoopObserver 路径经 RunScope ALS 取 sessionId/agentId（与 wire dump 同法）
      resolveContext: () => {
        const scope = getRunScope();
        return scope ? { sessionId: scope.sessionId, agentId: scope.agentId } : {};
      },
      collector: new TraceCollector({
        ...traceOptions,
        level,
        consoleLevel,
        outputDir: cfg.traceDir ?? null,
        ...(filePrefix ? { filePrefix } : {}),
      }),
    });
}

/**
 * 按 `observability` 配置接线 AgentBuilder 观测装配（F3/D5）
 *
 * - 落盘：`traceDir / level / consoleLevel` → TraceCollector → JSONL
 * - 采集意图：`captureStreamDeltas / captureModelRequest` → `AgentBuilder.trace()`
 * - 工厂显式注入，不依赖包入口 `setRunTelemetryFactory` 副作用
 *   （serve / 子路径 import 时该副作用未必执行过，不能拿它当接线）
 *
 * @param builder - 目标 builder（`build()` 之前调用）
 * @param cfg - `observability` 配置段；缺省时不做任何事
 * @param options - 可选：trace 文件名前缀（一般传 agentId）
 */
export async function wireObservability(
  builder: import('./harness/agent/builder.js').AgentBuilder,
  cfg: HarnessConfig['observability'] | undefined,
  options?: { filePrefix?: string },
): Promise<void> {
  if (!cfg) return;
  builder.telemetryFactory(await createTelemetryFactoryFromConfig(cfg, options));
  builder.trace({
    captureStreamDeltas: cfg.captureStreamDeltas,
    captureModelRequest: cfg.captureModelRequest,
    // metrics 读取口未暴露（Builder 无 getTelemetry）且 LatencyTracker 无界：
    // 暴露读取口前不启用，避免长驻 serve 只写不读的内存增长
    enableMetrics: false,
  });
}
