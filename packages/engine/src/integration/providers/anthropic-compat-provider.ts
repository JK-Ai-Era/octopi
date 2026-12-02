/**
 * Anthropic-compatible dialect mechanism for provider plugin authors.
 *
 * Wraps the built-in `anthropic` adapter (which speaks only the standard
 * Anthropic shape) with per-model-family thinking dialect mapping for
 * Anthropic-protocol endpoints whose thinking wire is non-standard — e.g.
 * Volcano Ark (`/api/plan`, `/api/coding`): `thinking.type` + nested
 * `output_config.effort`, and per-family off support (some families cannot
 * disable thinking at all). Family knowledge (which model speaks which shape)
 * is vendor knowledge and lives in factory plugins (`plugins/volcengine-ark`,
 * …); this module only provides the mechanism:
 *
 *   - `values`: per-thinkingLevel request-body fragments (any body keys)
 *   - `unexpressible`: policy when a level has no fragment
 *     (`clamp-lowest` explicit degradation / `throw` fail-loud); per-family
 *     or one top-level default
 *   - per-model family selection by regex against the model name
 *   - `getThinkingLevels(modelName)` derivation so the UI only offers
 *     expressible levels
 *
 * Per-instance tuning arrives via `models.providers[key].options`
 * (`families` replaces the preset wholesale; `unexpressible` overrides the
 * policy); unmatched models fall back to the standard Anthropic shape.
 * Wire evidence and per-family mappings: see the factory plugin README.
 */

import type { ModelInfo } from '@octopi-agent/core/types.js';
import { THINKING_LEVELS, type ThinkingLevel } from '@octopi-agent/core/types/thinking-level.js';
import type { PluginProviderFactoryContext } from '../../harness/extension/plugin-ecosystem/plugins/api.js';
import {
  AnthropicProvider,
  type AnthropicThinkingContext,
  type AnthropicThinkingWireResult,
} from './anthropic.js';

/** thinkingLevel → 请求体片段（方言形状；插件预设提供） */
export type AnthropicThinkingFragment = Record<string, unknown>;

/** 不可表达档位的处理策略 */
export type AnthropicUnexpressiblePolicy = 'clamp-lowest' | 'throw';

/** 一家模型方言：per-level wire 片段 + 不可表达档位策略 */
export interface AnthropicFamilyThinking {
  /**
   * per-level 请求体片段。缺席的档位 = 该方言不可表达
   * （如「始终思考」模型没有 off）。
   */
  values: Partial<Record<ThinkingLevel, AnthropicThinkingFragment>>;
  /**
   * 请求了不可表达档位时的策略（缺省取顶层 `unexpressible`）：
   * - `clamp-lowest`：显式降档到可表达的最低档并告警（能力声明
   *   getThinkingLevels 已向 UI 隐去该档；这是运行时的显式降级，不是静默吞掉）
   * - `throw`：fail-loud 报错，不伪装能表达
   */
  unexpressible?: AnthropicUnexpressiblePolicy;
}

/** 模型家族方言条目（首个匹配生效） */
export interface AnthropicCompatFamily {
  /** 模型名匹配（大小写不敏感正则源串，如 `^deepseek`） */
  match: string;
  thinking: AnthropicFamilyThinking;
}

/** {@link AnthropicCompatProvider} 解析后的配置 */
export interface AnthropicCompatOptions {
  families: AnthropicCompatFamily[];
  /** 顶层缺省策略（家族未单独声明时生效；缺省 clamp-lowest） */
  unexpressible?: AnthropicUnexpressiblePolicy;
}

/** `models.providers[key].options` 原始形状（经 {@link parseAnthropicCompatOptions} 校验） */
export interface AnthropicCompatRawOptions {
  families?: unknown;
  unexpressible?: unknown;
}

const UNEXPRESSIBLE_POLICIES = new Set<string>(['clamp-lowest', 'throw']);

/**
 * 校验并归一化 anthropic-compat 方言选项（fail-loud：形状不符即抛）。
 *
 * `families` 可为空数组——空方言集是「无家族差异、全部走内置标准形状」的
 * 正当表达（如 DeepSeek Anthropic 端点：探针实测标准形状即正确，无需家族
 * 方言）；缺省（undefined）同样归一为空。非数组抛错。
 *
 * @param raw - `models.providers[key].options` 原始值（插件预设合并后）
 * @returns 解析后的方言选项
 */
export function parseAnthropicCompatOptions(raw: AnthropicCompatRawOptions): AnthropicCompatOptions {
  const familiesRaw = raw.families ?? [];
  if (!Array.isArray(familiesRaw)) {
    throw new Error('anthropic-compat: options.families must be an array');
  }
  const topUnexpressible = raw.unexpressible;
  if (topUnexpressible !== undefined && (typeof topUnexpressible !== 'string' || !UNEXPRESSIBLE_POLICIES.has(topUnexpressible))) {
    throw new Error('anthropic-compat: options.unexpressible must be clamp-lowest|throw');
  }
  const families: AnthropicCompatFamily[] = [];
  for (const [index, entry] of familiesRaw.entries()) {
    if (typeof entry !== 'object' || entry === null || Array.isArray(entry)) {
      throw new Error(`anthropic-compat: options.families[${index}] must be an object`);
    }
    const family = entry as Record<string, unknown>;
    const match = family.match;
    if (typeof match !== 'string' || match.length === 0) {
      throw new Error(`anthropic-compat: options.families[${index}].match must be a non-empty regex source string`);
    }
    try {
      new RegExp(match, 'i');
    } catch {
      throw new Error(`anthropic-compat: options.families[${index}].match is not a valid regex: ${match}`);
    }
    const thinking = family.thinking;
    if (typeof thinking !== 'object' || thinking === null || Array.isArray(thinking)) {
      throw new Error(`anthropic-compat: options.families[${index}].thinking must be an object`);
    }
    const thinkingObj = thinking as Record<string, unknown>;
    const values = thinkingObj.values;
    if (typeof values !== 'object' || values === null || Array.isArray(values)) {
      throw new Error(`anthropic-compat: options.families[${index}].thinking.values must be an object keyed by thinking level`);
    }
    for (const [level, fragment] of Object.entries(values as Record<string, unknown>)) {
      if (!(THINKING_LEVELS as readonly string[]).includes(level)) {
        throw new Error(`anthropic-compat: options.families[${index}].thinking.values has unknown level "${level}"`);
      }
      if (typeof fragment !== 'object' || fragment === null || Array.isArray(fragment)) {
        throw new Error(`anthropic-compat: options.families[${index}].thinking.values.${level} must be a request-body fragment object`);
      }
    }
    const unexpressible = thinkingObj.unexpressible;
    if (unexpressible !== undefined && (typeof unexpressible !== 'string' || !UNEXPRESSIBLE_POLICIES.has(unexpressible))) {
      throw new Error(`anthropic-compat: options.families[${index}].thinking.unexpressible must be clamp-lowest|throw`);
    }
    families.push({
      match,
      thinking: {
        values: values as AnthropicFamilyThinking['values'],
        ...(unexpressible === undefined ? {} : { unexpressible: unexpressible as AnthropicUnexpressiblePolicy }),
      },
    });
  }
  return {
    families,
    ...(topUnexpressible === undefined ? {} : { unexpressible: topUnexpressible as AnthropicUnexpressiblePolicy }),
  };
}

/** 编译后的家族条目 */
interface CompiledFamily {
  re: RegExp;
  thinking: AnthropicFamilyThinking;
}

/**
 * Anthropic 协议方言 provider：内置 anthropic 适配器 + 按模型家族的 thinking
 * wire 映射。消息转换、流式解析、超时等全部复用内置实现，只覆盖
 * {@link AnthropicCompatProvider.buildThinkingWire} 与
 * {@link AnthropicCompatProvider.getThinkingLevels}。
 */
export class AnthropicCompatProvider extends AnthropicProvider {
  private readonly families: CompiledFamily[];
  private readonly defaultUnexpressible: AnthropicUnexpressiblePolicy;
  /** 显式降级告警去重（每 provider 实例每 (model, level) 一次） */
  private readonly warned = new Set<string>();

  /**
   * 协议族守卫：anthropic-compat 只适配 Anthropic 协议端点。api 缺省
   * openai-completions（与内置路由同缺省）；显式声明 openai-completions 时
   * fail-loud——形状对不上协议族，方言片发过去只会被忽略或报错。
   *
   * @param context - 插件 provider 工厂上下文（api 为协议族声明）
   */
  constructor(context: PluginProviderFactoryContext, opts: AnthropicCompatOptions) {
    if (context.api !== undefined && context.api !== 'anthropic-messages') {
      throw new Error(
        `anthropic-compat: api "${context.api}" is not an Anthropic-protocol endpoint; ` +
          'this dialect mechanism only adapts anthropic-messages (use an openai-compat plugin instead)',
      );
    }
    super({
      name: context.providerName,
      apiKey: context.apiKey,
      baseUrl: context.baseUrl,
      models: context.models.map(
        (m): ModelInfo => ({
          name: m.name,
          contextWindow: m.contextWindow,
          maxOutputTokens: m.maxOutputTokens,
          temperature: m.temperature,
          reasoning: m.reasoning,
          input: m.input,
        }),
      ),
      defaultModel: context.defaultModel,
      timeoutMs: context.timeoutMs,
    });
    this.families = opts.families.map((family) => ({ re: new RegExp(family.match, 'i'), thinking: family.thinking }));
    this.defaultUnexpressible = opts.unexpressible ?? 'clamp-lowest';
  }

  private familyFor(modelName: string): CompiledFamily | undefined {
    return this.families.find((family) => family.re.test(modelName));
  }

  /**
   * 档位可表达集：按模型家族推导（values 有片段的档位）；无匹配家族退回标准
   * 形状全四档；不传 modelName 返回全部家族的并集。
   *
   * @param modelName - 模型名（可选）
   * @returns 可表达档位集合
   */
  getThinkingLevels(modelName?: string): ThinkingLevel[] {
    if (modelName !== undefined) {
      const family = this.familyFor(modelName);
      if (family === undefined) return super.getThinkingLevels(modelName);
      return THINKING_LEVELS.filter((level) => family.thinking.values[level] !== undefined);
    }
    if (this.families.length === 0) return super.getThinkingLevels();
    return THINKING_LEVELS.filter((level) => this.families.some((family) => family.thinking.values[level] !== undefined));
  }

  /**
   * thinkingLevel → 方言请求体片段（按模型家族）。
   *
   * 语义：`undefined` 档位不发送（不管理）；reasoning:false 的模型拒绝任何思考
   * 档位（off 视为平凡满足，不发送）；其余按家族片段表达——家族知识优先于
   * 「未声明」（片段形状已对目标端点验证，不受 models[].reasoning 声明影响）。
   * 无匹配家族时退回标准 Anthropic 形状（含标准的「仅对声明 reasoning 的模型
   * 发 off 形状」守卫）。方言片段不携带 budget_tokens，无 temperature=1 约束。
   *
   * @param ctx - thinking wire 上下文
   * @returns 请求体片段与采样约束标记
   */
  protected buildThinkingWire(ctx: AnthropicThinkingContext): AnthropicThinkingWireResult {
    const level = ctx.request.thinkingLevel;
    if (level === undefined) return { body: {} };
    const family = this.familyFor(ctx.modelName);
    if (family === undefined) return super.buildThinkingWire(ctx);
    if (ctx.modelInfo?.reasoning === false) {
      if (level === 'off') return { body: {} };
      throw new Error(`Model "${ctx.modelName}" declares no reasoning support; cannot honor thinkingLevel "${level}"`);
    }
    const fragment = family.thinking.values[level];
    if (fragment !== undefined) return { body: fragment };
    const policy = family.thinking.unexpressible ?? this.defaultUnexpressible;
    if (policy === 'throw') {
      throw new Error(
        `thinkingLevel "${level}" is not expressible on model "${ctx.modelName}" ` +
        `(dialect family /${family.re.source}/ has no shape for it; see getThinkingLevels)`,
      );
    }
    for (const candidate of THINKING_LEVELS) {
      const degraded = family.thinking.values[candidate];
      if (degraded === undefined) continue;
      const key = `${ctx.modelName}:${level}`;
      if (!this.warned.has(key)) {
        this.warned.add(key);
        console.warn(
          `[octopi] anthropic-compat: thinkingLevel "${level}" is not expressible on model "${ctx.modelName}"; ` +
          `degraded explicitly to "${candidate}" (vendor capability limit)`,
        );
      }
      return { body: degraded };
    }
    return { body: {} };
  }
}
