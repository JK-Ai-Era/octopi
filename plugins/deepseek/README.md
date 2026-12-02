# deepseek

Factory Provider contribution (`deepseek`) — the DeepSeek wire contract, ready
to use without hand-copied recipes. API-protocol-aware (2026-12-03): the
provider entry declares its protocol family via `api` and layers this
dialect via `plugin`; the factory branches accordingly.

- **`api: "openai-completions"`** (default; `https://api.deepseek.com`) —
  the openai-compat mechanism:
  - **Thinking defaults ON**: `thinkingLevel: "off"` sends
    `thinking: { "type": "disabled" }` explicitly (DeepSeek has no "unmanaged"
    position once you manage the switch).
  - **Effort band mapping**: the official normalization table maps into bands
    (`minimal→low … max/ultra→max`), so our three levels go
    `low→low / medium→high / high→max` (top band to top band).
    <https://api-docs.deepseek.com/zh-cn/guides/thinking_mode/>
  - **`reasoning_content` history echo**: assistant reasoning summaries travel
    back under `reasoning_content` (the documented contract for requests
    carrying `tools`). The neutral `reasoning` field never travels under its
    own name.
- **`api: "anthropic-messages"`** (`https://api.deepseek.com/anthropic`) —
  no dialect needed: probe-verified 2026-12-03 that the endpoint accepts the
  standard Anthropic shapes (`thinking:{type:'disabled'}` truly turns
  thinking off; omitting the field keeps the vendor default; `enabled` +
  `budget_tokens` works; `budget_tokens >= max_tokens` is not rejected —
  looser than upstream Anthropic). The factory returns the anthropic-compat
  mechanism with **empty families**, i.e. the built-in standard wire.

Factory plugins ship with Octopi and are loaded read-only from the package.

## Configure

```json
{
  "models": {
    "providers": {
      "deepseek": {
        "baseUrl": "https://api.deepseek.com",
        "apiKey": "${DEEPSEEK_API_KEY}",
        "api": "openai-completions",
        "plugin": "deepseek",
        "models": [{ "id": "deepseek-flash", "reasoning": true, "contextWindow": 131072 }]
      },
      "deepseek-anthropic": {
        "baseUrl": "https://api.deepseek.com/anthropic",
        "apiKey": "${DEEPSEEK_API_KEY}",
        "api": "anthropic-messages",
        "plugin": "deepseek",
        "models": [{ "id": "deepseek-v4-pro", "reasoning": true }]
      }
    }
  }
}
```

`api` (protocol family) and `plugin` (this dialect) compose: at least one
must be set; `api` defaults to `openai-completions` when omitted. The API key
always travels through the credential channel (`apiKey`, `${ENV_VAR}`
recommended) — never through `options`.

## Tuning

The preset is the default for the openai line; `models.providers[key].options`
overrides any top-level field of the shared openai-compat surface (see
`plugins/openai-compat/README.md`): `auth`, `extraHeaders`, `extraBody`,
`thinking`, `reasoningField`, `echoReasoning`, `path`. Top-level replacement
is shallow — passing `thinking` replaces the whole preset block. On the
anthropic line, `options` goes to the anthropic-compat surface
(`families`, `unexpressible`); empty options keep the standard wire.
