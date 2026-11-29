/**
 * openai-compat — factory Provider contribution `openai-compat`.
 *
 * Thin registration over the shared dialect mechanism
 * (`@octopi-agent/engine/plugin-sdk/openai-compat`); all tuning arrives via
 * `models.providers[key].options`. See README.md for the option surface.
 */

import { OpenAICompatProvider, parseOpenAICompatOptions } from '@octopi-agent/engine/plugin-sdk/openai-compat';

export default {
  id: 'openai-compat',
  register(api) {
    api.registerProvider('openai-compat', (context) => {
      return new OpenAICompatProvider(context, parseOpenAICompatOptions(context.options));
    });
  },
};
