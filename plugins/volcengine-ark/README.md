# volcengine-ark — Volcano Ark provider adapter (factory plugin)

Provider contribution `volcengine-ark`: the **thinking dialect** of Volcano
Ark (火山方舟), layered on the provider entry's declared `api` protocol
family — `api` picks the protocol base, `plugin: "volcengine-ark"` layers the
dialect on top. Message conversion, streaming, timeouts and the standard
protocol shape all come from the built-in adapters (via
`@octopi-agent/engine/plugin-sdk/anthropic-compat` /
`plugin-sdk/openai-compat`); this plugin only carries the per-family wire
presets.

## Why

Ark's thinking wire is not standard Anthropic:

| level | wire sent |
|---|---|
| `off` | `thinking: {type: "disabled"}` (families that support disabling) |
| `low` | `thinking: {type: "enabled"}` + `output_config: {effort: "low"}` |
| `medium` | … `output_config: {effort: "high"}` |
| `high` | … `output_config: {effort: "max"}` |
| unset | nothing sent (vendor default) |

- Depth is controlled by `output_config.effort`, not `budget_tokens` (Ark
  ignores `budget_tokens`; the standard shape's token budgets do not apply).
- Band mapping is order-preserving band alignment (our top band to the vendor
  top band), consistent with the `deepseek` factory plugin: the official
  per-model normalization table collapses each supported family to exactly
  three effective bands (`low` / `high` / `max`).

## Config

`models.providers` entry declaring its protocol family via `api` and layering
this dialect via `plugin` (both Anthropic-protocol plan endpoints and
OpenAI-protocol `/api/v3` endpoints are supported; omit `api` only for pure
Anthropic-protocol legacy wiring):

```json
{
  "volcengine-agent-plan": {
    "baseUrl": "https://ark.cn-beijing.volces.com/api/plan",
    "apiKey": "...",
    "api": "anthropic-messages",
    "plugin": "volcengine-ark",
    "models": [{ "id": "deepseek-v4.1-flash", "reasoning": true }]
  }
}
```

On the OpenAI protocol family (`"api": "openai-completions"`, baseUrl
`https://ark.cn-beijing.volces.com/api/v3`) the same thinking fields
(`thinking.type` + `output_config.effort`) are sent on Chat Completions
requests; `off` sends no shape there (per-family off support relies on the
Anthropic line).

`options` (all optional) merges over the preset:

- `families` — replaces the preset family table wholesale
  (`[{ match: "^deepseek", thinking: { values: { off: {...}, low: {...}, … } } }]`)
- `unexpressible` — `"clamp-lowest"` (default) or `"throw"`: what to do when
  a thinking level has no wire shape for the matched family

## Families (probe-verified 2026-12-02 against `/api/plan`)

| family | off | notes |
|---|---|---|
| `^deepseek` (deepseek-v4.1-flash, …) | `thinking:{type:"disabled"}` ✓ | `output_config.effort:"none"` does **not** reliably disable thinking (probe) — do not use it as the off shape |
| `^kimi` (kimi-k3.1-pro, …) | `thinking:{type:"disabled"}` ✓ | the official docs note "always thinking, don't use the thinking parameter" is **misleading** — `disabled` works and really disables (probe) |
| `^glm` (glm-5.3, glm-5.4, …) | **not expressible** | always-thinking models: `thinking.type:"disabled"` is rejected (400 `thinking.type disabled is not supported by this model`) and `effort` `none`/`minimal`/`low` all map to `low` (still thinking). `off` degrades explicitly to `low` with a warning, or throws with `unexpressible: "throw"` |

Unmatched models fall back to the standard Anthropic shape.

Official references (append `.md` to any doc URL for Markdown):
`deep-thinking.md` (thinking.type / reasoning_effort + per-model
normalization table), `messages-api.md` (`output_config.effort`,
`thinking.type` incl. `adaptive`), `model-parameter-support.md`.

## Known limitations

- Thinking-block echo in multi-turn history (Ark returns `thinking` blocks
  with `signature` and documents verbatim echo) is **not** implemented — same
  known gap as the built-in anthropic adapter (see `arch/thinking-level.md`).
  Ark currently tolerates the omission.
- `doubao-*` families are intentionally not preset (unprobed); add them via
  `options.families` after verifying against your endpoint.
