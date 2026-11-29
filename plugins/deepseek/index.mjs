/**
 * deepseek — factory Provider contribution `deepseek`.
 *
 * DeepSeek wire contract over the shared dialect mechanism
 * (`@octopi-agent/engine/plugin-sdk/openai-compat`):
 *   - thinking defaults ON: `off` must send an explicit disable shape
 *   - effort band mapping (official normalization table, band-aligned):
 *     low→low / medium→high / high→max (our top band to their top band)
 *     <https://api-docs.deepseek.com/zh-cn/guides/thinking_mode/>
 *   - `reasoning_content` history echo (documented contract on requests
 *     carrying `tools`; echoed under `reasoningField`)
 *
 * The preset below is the default; `models.providers[key].options` overrides
 * any top-level field (e.g. `path`, `extraHeaders`, `auth`).
 */

import { OpenAICompatProvider, parseOpenAICompatOptions } from '@octopi-agent/engine/plugin-sdk/openai-compat';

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
      const merged = { ...DEEPSEEK_DEFAULT_OPTIONS, ...(context.options ?? {}) };
      return new OpenAICompatProvider(context, parseOpenAICompatOptions(merged));
    });
  },
};
