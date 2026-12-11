/**
 * floo — Tool contributions `floo_list_tools` / `floo_call_tool` (Floo).
 *
 * Floo lets an agent build and run production web apps: hosting, Postgres,
 * auth, scheduled jobs and storage, managed through its remote MCP server
 * (Streamable HTTP at https://api.getfloo.com/mcp). This plugin is a thin,
 * dependency-free MCP client over Node's fetch: it discovers Floo's tools
 * with `tools/list` and forwards calls with `tools/call`, so new Floo tools
 * appear without a plugin update.
 *
 * Auth: a Floo API key as `Authorization: Bearer <key>`, read from the
 * `FLOO_KEY` environment variable or the secret `apiKey` plugin config
 * option (declared in `secretOptions`, so the Host redacts it in config
 * echo surfaces). The key is never logged.
 */

const DEFAULT_ENDPOINT = 'https://api.getfloo.com/mcp';
const PROTOCOL_VERSION = '2025-03-26';
const CONFIG_KEYS = ['endpoint', 'apiKey'];

/** Parse and validate plugin config. Fails loud. */
export function parseConfig(raw, env = process.env) {
  const cfg = raw && typeof raw === 'object' && !Array.isArray(raw) ? raw : {};
  const unknown = Object.keys(cfg).filter((k) => !CONFIG_KEYS.includes(k));
  if (unknown.length > 0) {
    throw new Error(`floo: unknown config option(s): ${unknown.join(', ')}`);
  }
  const endpoint = cfg.endpoint ?? DEFAULT_ENDPOINT;
  let url;
  try {
    url = new URL(endpoint);
  } catch {
    throw new Error(`floo: config.endpoint is not a valid URL: ${endpoint}`);
  }
  const isLocalhost = url.hostname === 'localhost' || url.hostname === '127.0.0.1';
  if (url.protocol !== 'https:' && !(url.protocol === 'http:' && isLocalhost)) {
    throw new Error('floo: config.endpoint must use https (http is allowed only for localhost)');
  }
  const apiKey = (typeof cfg.apiKey === 'string' && cfg.apiKey) || env.FLOO_KEY || '';
  if (!apiKey) {
    throw new Error(
      'floo: a Floo API key is required — set the FLOO_KEY environment variable ' +
        'or the secret `apiKey` plugin config option (see https://getfloo.com/docs/guides/mcp)',
    );
  }
  return { endpoint: url.toString(), apiKey };
}

/**
 * Extract the JSON-RPC response for `id` from a Streamable HTTP reply, which
 * is either a plain JSON body or an SSE stream of `data:` lines.
 */
export function parseMcpResponse(text, id) {
  const trimmed = text.trim();
  if (!trimmed) return null;
  const candidates = [];
  if (trimmed.startsWith('{')) {
    candidates.push(trimmed);
  } else {
    for (const line of trimmed.split('\n')) {
      const data = line.startsWith('data:') ? line.slice(5).trim() : '';
      if (data && data !== '[DONE]') candidates.push(data);
    }
  }
  for (const candidate of candidates) {
    let message;
    try {
      message = JSON.parse(candidate);
    } catch {
      continue;
    }
    if (message && message.id === id) return message;
  }
  return null;
}

/**
 * Build a minimal Floo MCP client. `fetch` is injectable so tests can drive
 * the protocol without the network.
 */
export function createFlooMcpClient(config, deps = {}) {
  const doFetch = deps.fetch ?? globalThis.fetch;
  let nextId = 1;
  let sessionId = null;
  let initialized = null;

  async function post(payload, signal) {
    const response = await doFetch(config.endpoint, {
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        accept: 'application/json, text/event-stream',
        authorization: `Bearer ${config.apiKey}`,
        'mcp-protocol-version': PROTOCOL_VERSION,
        ...(sessionId ? { 'mcp-session-id': sessionId } : {}),
      },
      body: JSON.stringify(payload),
      signal,
    });
    const issued = response.headers?.get?.('mcp-session-id');
    if (issued) sessionId = issued;
    const text = await response.text();
    if (!response.ok) {
      const hint =
        response.status === 401 || response.status === 403
          ? ' (check the Floo API key in FLOO_KEY / config.apiKey)'
          : '';
      throw new Error(`floo: MCP request failed with HTTP ${response.status}${hint}`);
    }
    return text;
  }

  async function request(method, params, signal) {
    const id = nextId++;
    const text = await post({ jsonrpc: '2.0', id, method, params }, signal);
    const message = parseMcpResponse(text, id);
    if (!message) {
      throw new Error(`floo: no JSON-RPC response for ${method} in the MCP reply`);
    }
    if (message.error) {
      throw new Error(`floo: MCP ${method} error ${message.error.code ?? ''}: ${message.error.message ?? 'unknown error'}`);
    }
    return message.result;
  }

  function ensureInitialized(signal) {
    initialized ??= (async () => {
      await request(
        'initialize',
        {
          protocolVersion: PROTOCOL_VERSION,
          capabilities: {},
          clientInfo: { name: 'octopi-plugin-floo', version: '0.1.0' },
        },
        signal,
      );
      await post({ jsonrpc: '2.0', method: 'notifications/initialized' }, signal);
    })().catch((error) => {
      initialized = null;
      sessionId = null;
      throw error;
    });
    return initialized;
  }

  async function call(method, params, signal) {
    await ensureInitialized(signal);
    try {
      return await request(method, params, signal);
    } catch (error) {
      // A stale session (server restart / expiry) surfaces as a failed
      // request; re-initialize once and retry before giving up.
      if (!sessionId) throw error;
      sessionId = null;
      initialized = null;
      await ensureInitialized(signal);
      return request(method, params, signal);
    }
  }

  return {
    async listTools(signal) {
      const result = await call('tools/list', {}, signal);
      return (result?.tools ?? []).map((tool) => ({
        name: tool.name,
        description: tool.description ?? '',
        inputSchema: tool.inputSchema ?? { type: 'object' },
      }));
    },
    async callTool(name, args, signal) {
      if (typeof name !== 'string' || name.length === 0) {
        throw new Error('floo: tool name is required (see floo_list_tools)');
      }
      const toolArgs = args ?? {};
      if (typeof toolArgs !== 'object' || Array.isArray(toolArgs)) {
        throw new Error('floo: tool arguments must be an object');
      }
      return call('tools/call', { name, arguments: toolArgs }, signal);
    },
  };
}

export default {
  id: 'floo',
  register(api) {
    // Resolve config lazily so a missing key fails the tool call with a
    // clear message instead of blocking plugin registration at startup.
    let client = null;
    const getClient = () => {
      client ??= createFlooMcpClient(parseConfig(api.pluginConfig));
      return client;
    };

    api.registerTool(
      {
        name: 'floo_list_tools',
        description:
          'List the tools offered by Floo\'s remote MCP server (deploy and run web apps, ' +
          'provision Postgres, auth, scheduled jobs, storage). Call this first, then pass a ' +
          'tool name and its arguments (per the returned inputSchema) to floo_call_tool.',
        parameters: {},
        capabilities: ['egress'],
      },
      async (_args, ctx) => getClient().listTools(ctx?.abortSignal),
    );

    api.registerTool(
      {
        name: 'floo_call_tool',
        description:
          'Call one Floo MCP tool by name with an arguments object matching its inputSchema ' +
          '(discover names and schemas with floo_list_tools). Use this to deploy apps and ' +
          'manage their Postgres, auth, scheduled jobs and storage on Floo.',
        parameters: {
          name: { type: 'string', description: 'Floo MCP tool name, e.g. from floo_list_tools', required: true },
          arguments: { type: 'object', description: 'Arguments object for the tool, per its inputSchema' },
        },
        capabilities: ['egress'],
      },
      async (args, ctx) => getClient().callTool(args?.name, args?.arguments, ctx?.abortSignal),
    );
  },
};
