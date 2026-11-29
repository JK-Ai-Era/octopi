# openai-compat

Factory Provider contribution (`openai-compat`) for OpenAI-compatible endpoints
that need **dialect tuning** the built-in `api: "openai"` adapter (strict
OpenAI shape) intentionally does not guess.

> When the endpoint speaks strict OpenAI-compatible protocol (standard
> `Authorization: Bearer` auth, no extra body fields), use the built-in
> `api: "openai"` + `baseUrl` instead — no plugin needed. This plugin is only
> for endpoints that deviate. For DeepSeek (thinking defaults on, effort band,
> `reasoning_content` echo) use the `deepseek` factory plugin instead.

Factory plugins ship with Octopi and are loaded read-only from the package;
enable and configure them in `octopi.json`:

## What it covers

| Gap | Option |
|---|---|
| Custom auth header (e.g. `X-Api-Key`) | `auth.header` + `auth.prefix` |
| Static extra headers | `extraHeaders` |
| Extra body fields (`enable_thinking`, `chat_template_kwargs`, …) | `extraBody` (merged **under** standard fields) |
| Thinking parameter dialect | `thinking` (`value` / `boolean` / `object` / `fragment` modes) |
| Explicit `off` wire shape (vendors whose thinking defaults to on) | `thinking.values.off` |
| Assistant reasoning echo in history (`reasoning_content` contracts) | `echoReasoning` |
| Non-standard reasoning field in responses | `reasoningField` (default `reasoning_content`) |
| Non-standard endpoint path | `path` (default `/chat/completions`) |

## Configure

```json
{
  "models": {
    "providers": {
      "my-gateway": {
        "baseUrl": "https://llm-gateway.internal/v1",
        "apiKey": "${MY_GATEWAY_KEY}",
        "plugin": "openai-compat",
        "models": [{ "id": "kimi-k2", "reasoning": true, "contextWindow": 131072 }],
        "options": {
          "auth": { "header": "X-Api-Key" },
          "thinking": { "field": "enable_thinking", "mode": "boolean" },
          "extraBody": { "chat_template_kwargs": { "enable_thinking": true } }
        }
      }
    }
  }
}
```

`plugin: "openai-compat"` and `api: "openai"` are mutually exclusive (exactly
one must be set). The API key always travels through the credential channel
(`apiKey`, `${ENV_VAR}` recommended) — never through `options`. `options` is
echoed verbatim to the Web console and written to disk as-is, so **never put
credentials there** (including "custom auth header" values).

## `options.thinking` modes

- `value` (default): send the thinking level string as the field value.
  `values` may override per level, e.g. `{ "high": "max" }`.
- `boolean`: send `true` when thinking is on (per-level `values` must be
  booleans).
- `object`: send an object; default `{ "type": "enabled", "level": <level> }`,
  overridable per level via `values`.
- `fragment`: each `values[level]` is a raw request-body fragment merged
  as-is — for multi-field shapes (a switch object **plus** an effort field).
  Every non-`off` level must be configured explicitly (fail loud), so a
  requested level can never be silently dropped.

`off` is a level like any other: `values.off` is sent when configured (vendors
whose thinking defaults to on need an explicit disable), and omitted when not.
With no `thinkingLevel` requested, nothing is sent in any mode.

## `options.echoReasoning`

`true` echoes each assistant message's reasoning summary back under
`reasoningField` (e.g. DeepSeek's `reasoning_content` contract). When unset or
`false`, the neutral `reasoning` field is dropped before the request goes out —
it never travels under its own name.

## Behavior contract

- `chat` / `stream` / `isAvailable` (GET `/models`) / `getModelInfo(s)` /
  `dispose` implement the Core `ModelProvider` contract.
- Models declaring `reasoning: false` reject explicit `thinkingLevel` requests
  (fail loud instead of silently dropping the parameter).
- `dispose()` aborts in-flight requests **including streaming bodies**; the host
  calls it at the end of a fixed grace window on config hot-replace (with a
  logged force-disposal — the window is not a per-request drain) and for every
  instance on shutdown. The request timeout is a connection timeout (until the
  response headers arrive); long streaming bodies are bounded by `dispose()` and
  run cancellation, not by that timer.
- Unknown `finish_reason` values map to `error` (never `stop`), so filtered or
  rejected answers cannot look successful.
