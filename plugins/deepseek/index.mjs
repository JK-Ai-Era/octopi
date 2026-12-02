/**
 * deepseek — factory Provider contribution `deepseek`.
 *
 * API-protocol-aware DeepSeek wire contract (2026-12-03: api+plugin layering).
 *
 * - `api: "openai-completions"` (default; `https://api.deepseek.com`) over the
 *   openai-compat mechanism (`@octopi-agent/engine/plugin-sdk/openai-compat`):
 *   - thinking defaults ON: `off` must send an explicit disable shape
 *   - effort band mapping (official normalization table, band-aligned):
 *     low→low / medium→high / high→max (our top band to their top band)
 *     <https://api-docs.deepseek.com/zh-cn/guides/thinking_mode/>
 *   - `reasoning_content` history echo (documented contract on requests
 *     carrying `tools`; echoed under `reasoningField`)
 *
 * - `api: "anthropic-messages"` (`https://api.deepseek.com/anthropic`):
 *   probe-verified 2026-12-03 (thinking-block evidence, see README) that the
 *   endpoint accepts the *standard* Anthropic shapes — `thinking:{type:'disabled'}`
 *   truly turns thinking off (0 thinking chars), omitting the field keeps it
 *   on, `enabled` + `budget_tokens` works, and budget>=max_tokens is not
 *   rejected (looser than upstream Anthropic). So this line passes the
 *   provider options straight to the anthropic-compat mechanism with NO
 *   dialect families — empty families fall back to the built-in standard
 *   wire (enabled + band budgets, disabled for off), which is already correct.
 *
 * The openai-line preset below is the default; `models.providers[key].options`
 * overrides any top-level field (e.g. `path`, `extraHeaders`, `auth`).
 */

import { OpenAICompatProvider, parseOpenAICompatOptions } from '@octopi-agent/engine/plugin-sdk/openai-compat';
import { AnthropicCompatProvider, parseAnthropicCompatOptions } from '@octopi-agent/engine/plugin-sdk/anthropic-compat';

const DEEPSEEK_DEFAULT_OPTIONS = {
  thinking: {
    mode: 'fragment',
    values: {
      off: { thinking: { type: 'disabled' } },
      low: { thinking: { type: 'enabled' }, reasoning_effort: 'low' },
      medium: { thinking: { type: 'enabled' }, reasoning_effort: 'high' },
      high: { thinking: { type: 'enabled' }, reasoning_effort: 'max' },
    },
  },
  reasoningField: 'reasoning_content',
  echoReasoning: true,
};

export default {
  id: 'deepseek',
  register(api) {
    api.registerProvider('deepseek', (context) => {
      if (context.api === 'anthropic-messages') {
        // Anthropic 线：标准形状即可（2026-12-03 探针实测，见 README）。
        // 家族为空 = 机制回落内置默认 wire；options 原样透传（用户可自行加家族方言）。
        return new AnthropicCompatProvider(context, parseAnthropicCompatOptions(context.options ?? {}));
      }
      const merged = { ...DEEPSEEK_DEFAULT_OPTIONS, ...(context.options ?? {}) };
      return new OpenAICompatProvider(context, parseOpenAICompatOptions(merged));
    }, {
      // 缺省协议族 = 工厂无 api 时的分支（openai 线）；探测/发现按此判别
      defaultApi: 'openai-completions',
    });
  },
};
