# floo

Tool contributions (`floo_list_tools`, `floo_call_tool`) for
[Floo](https://getfloo.com): build and run production web apps with your
agent, with hosting, Postgres, auth, scheduled jobs and storage managed
through Floo's remote MCP server.

The plugin is a thin, dependency-free MCP client (Streamable HTTP, Node
`fetch` only). It discovers Floo's tools with `tools/list` and forwards calls
with `tools/call`, so the agent always sees the current Floo tool set without
a plugin update.

## Install

No dependencies to install. Point `plugins.loadPaths` at the
`examples/plugins` directory (or copy this folder into your plugin load
path).

## Configure

Get a Floo API key (see <https://getfloo.com/docs/guides/mcp>), then expose
it as the `FLOO_KEY` environment variable and enable the plugin:

```json
{
  "plugins": {
    "loadPaths": ["~/.octopi/plugins"],
    "entries": {
      "floo": { "enabled": true, "config": {} }
    }
  }
}
```

| Field | Where | Meaning |
|---|---|---|
| `FLOO_KEY` | environment | Floo API key, sent as `Authorization: Bearer <key>`. Preferred. |
| `config.apiKey` | plugin config | Same key via config instead of the environment. Declared in `secretOptions`, so the Host redacts it in config echo surfaces. |
| `config.endpoint` | plugin config | MCP endpoint override. Default `https://api.getfloo.com/mcp`; must be https (http only for localhost). |

Remember the fail-closed tool policy: an agent only sees these tools when its
`tools.allow` lists `floo_list_tools` / `floo_call_tool` (or `"*"`).

## Behavior notes

- `floo_list_tools` returns each Floo tool's name, description and
  `inputSchema`; `floo_call_tool` takes `{ name, arguments }` and returns the
  MCP tool result verbatim.
- The MCP session is initialized lazily on first use and re-initialized once
  if the server drops it. A missing API key fails the tool call with setup
  instructions instead of blocking plugin registration.
- Floo tools can deploy apps and change production resources. Gate them with
  the same ToolPolicy / approval setup you use for other egress tools.

Floo offers a 7-day free trial.
