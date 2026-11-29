# deepseek

Factory Provider contribution (`deepseek`) — the DeepSeek wire contract, ready
to use without hand-copied recipes:

- **Thinking defaults ON**: `thinkingLevel: "off"` sends
  `thinking: { "type": "disabled" }` explicitly (DeepSeek has no "unmanaged"
  position once you manage the switch).
- **Effort band mapping**: the official normalization table maps into bands
  (`minimal→low … max/ultra→max`), so our three levels go
  `low→low / medium→high / high→max` (top band to top band).
  <https://api-docs.deepseek.com/zh-cn/guides/thinking_mode/>
- **`reasoning_content` history echo**: assistant reasoning summaries travel
  back under `reasoning_content` (the documented contract for requests carrying
  `tools`). The neutral `reasoning` field never travels under its own name.

Factory plugins ship with Octopi and are loaded read-only from the package.

## Configure

```json
{
  "models": {
    "providers": {
      "deepseek": {
        "baseUrl": "https://api.deepseek.com",
        "apiKey": "${DEEPSEEK_API_KEY}",
        "plugin": "deepseek",
        "models": [{ "id": "deepseek-flash", "reasoning": true, "contextWindow": 131072 }]
      }
    }
  }
}
```

`plugin: "deepseek"` and `api: "..."` are mutually exclusive (exactly one must
be set). The API key always travels through the credential channel (`apiKey`,
`${ENV_VAR}` recommended) — never through `options`.

## Tuning

The preset is the default; `models.providers[key].options` overrides any
top-level field of the shared openai-compat surface (see
`plugins/openai-compat/README.md`): `auth`, `extraHeaders`, `extraBody`,
`thinking`, `reasoningField`, `echoReasoning`, `path`. Top-level replacement is
shallow — passing `thinking` replaces the whole preset block.
