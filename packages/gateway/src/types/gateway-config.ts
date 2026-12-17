/**
 * Gateway 配置类型
 *
 * Integration 层类型。Gateway 是 Integration 层组件。
 */

import type { AgentDefinition } from '@octopi-agent/engine/harness/shared/types/agent-definition.js';

export interface GatewayConfig {
  port?: number;
  agents: AgentDefinition[];
  /**
   * 委派编排（arch/delegation.md §8）。
   * `maxActiveDelegationsPerSession` 是失控防护，不是并发闸（D9）。
   */
  /** fleet 期望状态播种（P0c Q3=A；arch/service-topology-p0c.md §4.1） */
  fleet?: {
    /** 每版本期望副本数（RouteConfig.replicasPerVersion 播种值） */
    replicasPerVersion?: number;
    /** run lease TTL 毫秒（P1-2 §7.2；活动事件续租 + 超长兜底回收） */
    leaseTtlMs?: number;
  };
  delegation?: {
    maxActiveDelegationsPerSession?: number;
  };
  /** Run 安全阀/策略；见 arch/budget-redesign.md（无 nominal token hard） */
  budgetPolicy?: {
    maxSteps?: number;
    maxToolCalls?: number;
    maxWallClockMs?: number;
  };
  session?: {
    dmScope?: 'main' | 'per-peer' | 'per-channel-peer' | 'per-conversation';
    /** 上下文租约（毫秒）；显式配置才生效 */
    idleExpiryMs?: number;
  };
  /**
   * 多租户渠道锚定（arch/multi-tenancy.md §9）：
   * 未绑定流量（无 bindings 行且无 legacy channelBindings 命中）的兜底策略——
   * `fallback`（默认，存量首 agent 兜底）| `reject`（拒收，日志明示不静默）。
   */
  tenancy?: {
    unboundChannelPolicy?: 'fallback' | 'reject';
  };
  /** 工具效应隔离策略（宪法 I5）；默认 none */
  toolIsolation?: 'none' | 'session-subdir' | 'session-lock';
  /** ToolEffectPolicy（P3/P4）；onClose 用于会话关闭时残留 undo */
  effectPolicy?: import('@octopi-agent/engine').EffectPolicyConfig;
  /** ops P2 §4.3/§8.4：安全配置漂移守卫（宿主锚定 + run 起点复核，漂移拒新 run） */
  securityIntegrity?: import('@octopi-agent/engine/harness/run/runner.js').SessionAwareRunnerConfig['securityIntegrity'];
  /**
   * 配置文件绝对路径。boot 纯数据交接无法携带 {@link securityIntegrity} 活对象
   * （JSON 剥掉 recheck/reattest 方法），run 实例子进程按此路径自建守卫。
   */
  configPath?: string;
  /** 命名凭证库策略（SEC-3c）；requireBindings=true 时无绑定凭证不可 resolve */
  credentials?: {
    requireBindings?: boolean;
  };
  /**
   * HITL 异步确认 webhook 通道（ops P5 双通道之一；`gateway.hitlWebhook` 进程面覆盖）。
   * 待确认推送 owner 侧端点（HMAC-SHA256 签名）；决策可回 REST（channel=webhook）。
   * 超时 deny 不可配。
   */
  hitlWebhook?: {
    url: string;
    secret?: string;
  };
  /** Session ACL 角色目录（E6）；缺省内置五角色 */
  sessionAcl?: import('@octopi-agent/engine/harness/governance/session-acl/types.js').SessionAclConfig;
  /** send_file 外发限额；缺省 maxBytes=2GB，maxReleasesPerSession 不限 */
  fileSend?: {
    maxBytes?: number;
    maxReleasesPerSession?: number;
  };
  /** 可观测性（trace 落盘 / 采集意图）；与 config-bridge 同源，接线见 engine `wireObservability` */
  observability?: import('@octopi-agent/engine/config.js').HarnessConfig['observability'];
  /** 会话封存/回收站保留策略（arch/session-archive-recycle.md §6）；与 config-bridge 同源 */
  archives?: import('@octopi-agent/engine/config.js').HarnessConfig['archives'];
  /** 模型调用空闲超时（chunk 间最大静默，含首 token 等待），毫秒 */
  modelCallIdleTimeoutMs?: number;
  /** 模型调用绝对超时（单次调用总时长上限），毫秒 */
  modelCallAbsoluteTimeoutMs?: number;
  /** 回退链单节点等待首个内容 chunk 的上限，毫秒（仅在存在下一候选时生效） */
  modelCallFallbackAttemptTtftMs?: number;
  /** 回退链失败节点的降级窗口，毫秒（缺省等于 fallbackAttemptTtftMs） */
  modelCallFallbackDegradeTtlMs?: number;
  /** 回退链单节点非流式整响应上限，毫秒（缺省 240000） */
  modelCallFallbackChatAttemptMs?: number;  /**
   * 激活宿主构造参数（coalesce 窗口在 new AgentRuntime 时固定）。
   * Escalate/AgentSignal 由 daemon 经 configureAgentRuntime 挂载。
   */
  agentRuntime?: {
    coalesceWindowMs?: number;
    expectedMaxConcurrentRuns?: number;
    coalesceBufferLimit?: number;
  };
  /**
   * 服务进程控制面（宿主注入，如 `octopi serve` 的 daemon 接线）：
   * restart() 安排本服务进程退出并由宿主拉起新实例（重启服务）。
   * 缺省 = 部署未接线（内嵌/直跑场景）——重启 API 报 `service_restart_unavailable`，
   * 不伪造成功。
   */
  serviceControl?: {
    /**
     * 安排服务重启（拉起 respawn 助手 + 让本进程退出）。
     * @returns 已安排（不代表新实例已就绪）
     */
    restart(): Promise<void>;
  };
  /** SessionSchedule 预算与兜底 tick */
  schedules?: {
    maxOpenPerSession?: number;
    maxWakesPerHour?: number;
    tickIntervalMs?: number;
  };
  /** 产品 Observer 通道（Run 观测；生产可 summary/off） */
  observer?: import('@octopi-agent/engine/harness/observability/observer/types.js').ObserverConfig;
  /** context 域（constitution / contextAssembler；唯一声明面，与 config-bridge 同源） */
  context?: import('@octopi-agent/engine/config.js').HarnessConfig['context'];
  /** contextEngine 段（主动压缩 / 老化 / 工作目标）；与 config-bridge 同源 */
  contextEngine?: import('@octopi-agent/engine/config.js').ContextEngineConfig;
  /** runGuard 段；与 config-bridge 同源 */
  runGuard?: import('@octopi-agent/engine/config.js').RunGuardJsonConfig;
  /** security 段；与 config-bridge 同源 */
  security?: import('@octopi-agent/engine/config.js').HarnessConfig['security'];
  memory?: import('@octopi-agent/engine/config.js').HarnessConfig['memory'];
  /** 子系统框架配置（审计目录 / allow / deny）；与 config-bridge 同源 */
  subsystems?: import('@octopi-agent/engine/config.js').HarnessConfig['subsystems'];
  /** 认知图（cognition.steward.* 子系统参数）；与 config-bridge 同源 */
  cognition?: import('@octopi-agent/engine/config.js').HarnessConfig['cognition'];
  /** Wisdom 判断范式（wisdom.steward.* 子系统参数）；与 config-bridge 同源 */
  wisdom?: import('@octopi-agent/engine/config.js').HarnessConfig['wisdom'];
  /** 插件段（docs/plugin-system.md：启动时扫描 loadPaths）；整段透传，子键不丢 */
  plugins?: import('@octopi-agent/engine/config.js').HarnessConfig['plugins'];
  /** 并发控制（ProviderPool / SessionGate）；与 config-bridge 同源 */
  concurrency?: import('@octopi-agent/engine/config.js').HarnessConfig['concurrency'];
  /** Knowledge 全局缺省（agents[].knowledge.recall 覆盖） */
  knowledge?: import('@octopi-agent/engine/config.js').HarnessConfig['knowledge'];
  /** 公用能力 documents（DocumentPort 读抽取） */
  documents?: import('@octopi-agent/engine/config.js').HarnessConfig['documents'];
  /** file_read 图像查看成本闸（arch/file-read-image-view.md §2.5；工具面装配用） */
  imageView?: import('@octopi-agent/engine/config.js').HarnessConfig['imageView'];
  /** 公用能力 summary（L1/L2 压缩；全局工具面装配用，§10 tool 面随执行节点） */
  summary?: import('@octopi-agent/engine/config.js').HarnessConfig['summary'];
  /** web search（web_search 工具面装配用） */
  webSearch?: import('@octopi-agent/engine/config.js').HarnessConfig['webSearch'];
  /** browser（browser_* 工具面装配用；缺省默认开） */
  browser?: import('@octopi-agent/engine/config.js').HarnessConfig['browser'];
  /** models.embedding — 向量检索配置（memory 等共用） */
  embedding?: import('@octopi-agent/engine/config.js').EmbeddingModelConfig;
  /** models.rerank — 重排配置（knowledge/memory 共用） */
  rerank?: import('@octopi-agent/engine/config.js').RerankModelConfig;
  /** models.decision — 决策配置（门控/路由等微决策共用） */
  decision?: import('@octopi-agent/engine/config.js').DecisionModelConfig;
  /** models.providers — 供 embedding 继承 baseUrl/apiKey */
  modelProviders?: Record<string, import('@octopi-agent/engine/config.js').ModelProviderConfig>;
  /** models.level — 模型分级名（WebUI 模型目录） */
  levels?: Record<string, { primary: string; fallback?: string[] }>;
}
