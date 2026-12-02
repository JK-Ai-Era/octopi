/**
 * volcengine-ark — factory Provider contribution `volcengine-ark`.
 *
 * Volcano Ark (火山方舟) thinking dialect per API protocol family
 * (`api` on the provider entry; `plugin` layers this dialect on top):
 *
 *   - `anthropic-messages` (`/api/plan`, `/api/coding`,
 *     `/api/compatible/v1/messages`) over the anthropic-compat mechanism
 *     (`@octopi-agent/engine/plugin-sdk/anthropic-compat`):
 *     off → `thinking:{type:'disabled'}` where the family supports it;
 *     low/medium/high → `thinking:{type:'enabled'}` + `output_config.effort`
 *     low/high/max (our top band to the vendor top band). GLM-5.x is
 *     always-thinking: off is not expressible and degrades explicitly to the
 *     lightest band (or throws with `unexpressible:'throw'`).
 *   - `openai-completions` (`/api/v3`) over the openai-compat mechanism
 *     (`@octopi-agent/engine/plugin-sdk/openai-compat`): Ark's
 *     OpenAI-compatible Chat Completions accepts `thinking.type` +
 *     `output_config.effort` request fields (not `reasoning_effort`), with
 *     the same family capabilities and band mapping; off shape where the
 *     family supports it.
 *
 * Wire evidence (2026-12-02/03 probes): see README.md — two documented
 * behaviors were overturned by probing and the preset follows the probes.
 * The presets below are the default; `models.providers[key].options` merges
 * over them (`families` replaces wholesale; `unexpressible` overrides the
 * degradation policy).
 */

import { AnthropicCompatProvider, parseAnthropicCompatOptions } from '@octopi-agent/engine/plugin-sdk/anthropic-compat';
import { OpenAICompatProvider, parseOpenAICompatOptions } from '@octopi-agent/engine/plugin-sdk/openai-compat';

/** level 片段：enabled + 方舟 effort 档（三家有效带一致） */
const arkLevel = (effort) => ({ thinking: { type: 'enabled' }, output_config: { effort } });

/** 家族方言表（anthropic-messages 与 openai-completions 共用：Ark 两条
 *  协议线对相同模型家族的思考能力矩阵一致，wire 字段同为
 *  thinking.type + output_config.effort） */
const FAMILIES = [
  {
    // DeepSeek V4.1 家族：off 走 thinking.disabled（实测真关）；
    // `output_config.effort:'none'` 实测**不**真关思考，勿改用。
    match: '^deepseek',
    thinking: {
      values: {
        off: { thinking: { type: 'disabled' } },
        low: arkLevel('low'),
        medium: arkLevel('high'),
        high: arkLevel('max'),
      },
    },
  },
  {
    // Kimi K3.1 家族：off 走 thinking.disabled（实测真关——官方文档注
    // 「不使用 thinking 参数」是误导）。档位带 low/low/high/max 按官方
    // 兼容映射表：low·medium→low、high→high、xhigh·max→max。
    match: '^kimi',
    thinking: {
      values: {
        off: { thinking: { type: 'disabled' } },
        low: arkLevel('low'),
        medium: arkLevel('high'),
        high: arkLevel('max'),
      },
    },
  },
  {
    // GLM-5.3/5.4 家族：始终思考。`thinking.type:'disabled'` 被拒（400
    // "thinking.type disabled is not supported by this model"，本插件的
    // 立项现场）；effort none/minimal/low 均映射为 low（仍思考）。off 不
    // 可表达 → 显式降档到 lowest（或 options.unexpressible:'throw' 报错）。
    match: '^glm',
    thinking: {
      values: {
        low: arkLevel('low'),
        medium: arkLevel('high'),
        high: arkLevel('max'),
      },
    },
  },
];

export default {
  id: 'volcengine-ark',
  register(api) {
    api.registerProvider('volcengine-ark', (context) => {
      if (context.api === 'openai-completions') {
        // OpenAI 协议线（/api/v3 chat completions）：thinking.type + output_config.effort
        // 同形状进 Chat Completions 请求体；off 一律不发形状（两可家族由 anthropic 线
        // 显式关；此处 glm 会发 disabled 被 400，宁可不上 off 形状）。
        const values = {
          low: arkLevel('low'),
          medium: arkLevel('high'),
          high: arkLevel('max'),
        };
        const top = { thinking: { mode: 'fragment', values }, ...(context.options ?? {}) };
        return new OpenAICompatProvider(context, parseOpenAICompatOptions(top));
      }
      // Anthropic 协议线（缺省：/api/plan、/api/coding、/compatible/v1/messages）
      const merged = { families: FAMILIES, ...(context.options ?? {}) };
      return new AnthropicCompatProvider(context, parseAnthropicCompatOptions(merged));
    }, {
      // 缺省协议族 = 工厂无 api 时的分支（anthropic 线）；探测/发现按此判别
      defaultApi: 'anthropic-messages',
    });
  },
};
