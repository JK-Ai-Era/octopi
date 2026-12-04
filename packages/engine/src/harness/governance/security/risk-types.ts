/**
 * Risk Assessment Types — 风险评估核心类型
 *
 * Phase 3a: Shell 命令解析 + 风险评估引擎
 * 贯穿整个安全层：解析器 → 风险评估 → 降级策略 → 安全智能体
 */

// ── Shell 命令解析结果 ──

/** 重定向信息 */
export interface Redirect {
  type: 'overwrite' | 'append' | 'input';
  target: string;
}

/** 管道/链式命令的连接方式 */
export type Connector = '|' | '&&' | '||' | ';' | '&' | '\n';

/** 解析后的单条命令段 */
export interface ParsedSegment {
  /** 命令名（第一个非重定向 token） */
  command: string;
  /** 原始参数（不含重定向） */
  args: string[];
  /** 重定向列表 */
  redirects: Redirect[];
  /** 是否通过 sudo 执行 */
  isSudo: boolean;
  /** wrapper 命令链（如 sudo -u postgres env VAR=val → ['sudo', 'env']） */
  wrappers: string[];
  /** 原始文本（解析前） */
  raw: string;
}

/** 完整的 Shell 命令解析结果 */
export interface ParsedCommand {
  /** 原始命令字符串 */
  raw: string;
  /** 拆分后的命令段 */
  segments: ParsedSegment[];
  /** 连接方式 */
  connectors: Connector[];
  /** 是否包含管道到解释器（| sh, | bash, | python3, | node 等） */
  hasShellPipe: boolean;
  /** 是否包含内联代码执行（python -c, node -e, bash -c 等） */
  hasInlineCode: boolean;
  /** 是否包含子 shell（$(...) 或反引号） */
  hasSubshell: boolean;
  /** 是否包含后台执行（&） */
  hasBackground: boolean;
  /**
   * 解析不确定：tree-sitter 无法确定性解析（语法树含 ERROR）后回退 fallback 引擎。
   * 风险分档应附加「结构不确定」因子，不允许静默当正常结果。
   */
  uncertain?: boolean;
  /** 未挂载到命令段的重定向（如 `> file` 单独成句）：目标仍参与路径风险评估 */
  orphanRedirects?: Redirect[];
}

// ── 风险等级 ──

export type RiskLevel = 'low' | 'medium' | 'high' | 'critical' | 'unknown';

// ── 风险因素 ──

export interface RiskFactor {
  /** 风险来源 */
  source: 'operation' | 'target' | 'method' | 'combination';
  /** 描述（类别级；不含调用方输入的自定义文本，防被工具参数放大） */
  description: string;
  /** 贡献的风险等级 */
  level: RiskLevel;
  /**
   * 结构化的目标路径（受信写根判定用）。
   * 只由评估器从工具参数提取后写入，不从 description 反解（反解脆弱且易被伪造）。
   */
  path?: string;
  /** 该路径的操作面：写/删可被受信写根降级；读不适用（读本来就 medium 仅记录） */
  pathOp?: 'write' | 'delete' | 'read';
  /**
   * 操作指引（面向 LLM 的自愈提示）：被拦后该换哪个工具/通道、需要什么前提。
   * 与 description 分开承载——description 守「类别级、不含调用方输入」契约，
   * guidance 可含目标路径与通道条件（arch/trusted-write-roots.md §2.5）。
   */
  guidance?: string;
  /**
   * 命中并触发降级的受信写根（审计用；结构化而非从 description 反解）。
   * 仅当该因子因 grant 被降级为 medium 时存在。
   */
  grant?: string;
  /** 降级前的等级（仅 grant 降级时存在；审计要能回答「从什么降到什么」） */
  levelBefore?: RiskLevel;
  /** 降级后的等级（目前恒为 medium；显式存以防未来多档降级） */
  levelAfter?: RiskLevel;
}

// ── 安全替代方案 ──

export interface SafeAlternative {
  /** 降级描述 */
  description: string;
  /** 替代命令（可选） */
  command?: string;
  /** 替代步骤（多步降级） */
  steps?: string[];
}

// ── 风险决策 ──

export interface RiskDecision {
  /** 整体风险等级 */
  level: RiskLevel;
  /** 风险因素列表 */
  factors: RiskFactor[];
  /** 降级方案（high 风险时提供） */
  alternative?: SafeAlternative;
  /** 决策理由（人类可读） */
  reason: string;
  /**
   * 强不确定（解析结构性不确定等）：需安全智能体过目。
   * 与等级正交——始终触发 risk_unknown 事件上报，但不改变等级判定与拦截行为。
   */
  uncertain?: boolean;
}

// ── 路径风险分类 ──

export type PathRisk = 'safe' | 'normal' | 'sensitive' | 'protected';

// ── 工具类型分类 ──

export type ToolCategory = 'shell' | 'file' | 'http' | 'eval' | 'other';
