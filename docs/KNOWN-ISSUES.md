# Known Issues

**Language note:** Chinese translation lives in [`KNOWN-ISSUES.zh.md`](./KNOWN-ISSUES.zh.md).

> Last updated: 2026-12-06. This file lists only **confirmed known problems and traps that users / integrating developers can actually hit**. How things work belongs in `docs/`; what changed lives in `CHANGELOG`.

## Session / ACL

- **No physical isolation floor on Windows**: write confinement is best-effort (ACLs) and there is no Job Object / restricted-token helper yet — do not treat `untrusted` / jail settings as a sandbox there.
- **Tool output rated high/critical is blocked with no confirm path**: the output scan has no pre-confirmation semantics — a run can be stopped by its tool output even after the call itself was approved.
- **No distributed Session Lease yet** (implementation landing next): until it ships, never point multiple gateway processes at one `OCTOPI_HOME` — the in-process lock is not a cross-process guard.

## Knowledge external-source outbound

- **Source URLs with embedded credentials are capability-bearing**: treat skill-level `sources[]` as untrusted input.
- **`credential_bindings` is allow-by-default when empty** (compatibility): set `credentials.requireBindings: true` (or run `effectPolicy.mode=untrusted`) for fail-closed credential gating.
- **Secret-echo redaction is value-based and registry-bound**: secrets materialized through credential resolution are replaced with `[redacted]` at the tool-result exit (URL-encoded variants included). Matching boundaries — truncated, custom-transformed or chunk-split echoes are not matched; secrets shorter than 8 characters are never substring-redacted; an **already-registered** low-entropy value (e.g. a word-like password) over-redacts any ordinary text that happens to contain the same substring (and a rotated-away value keeps scrubbing until its 24h TTL lapses); values that are substrings of the `[redacted]` placeholder are skipped; non-plain containers (Map/Set/class instances/binary) are not walked. Coverage boundaries — material that never passes through credential resolution (user-pasted secrets, `secretMode: 'env'` values read directly by shell commands) is outside the registry, as are secrets resolved inside worker threads (knowledge ingest runs in the Writer Worker — the registry is per-process); hook observation points (`onToolCallComplete` / `after_tool_call` params) see pre-scrub results.
- **No true IP pinning**: network-guard re-validates addresses at connect/lookup only; extreme threat models need custom pinning (inject `lookup` / `filterAddresses`).
- **Outbound SSRF protection covers `http_request` / Knowledge only**: shell `curl` / `wget` have no outbound gate unless the L4 jail sets `network: deny`.
- **No built-in OAuth flow or refresh**: an `oauth2_client` credential is sent as bearer only when already exchanged to an access token — you own token renewal; expiry surfaces as a 401 on the next call.

## Knowledge index / vectors

- **Huge Office tables can be skipped**: extraction has a cancelable timeout — oversized sheets may land as `parse_timeout` skips (by design, no infinite retries).
- **file-watch can miss events**: a reconcile scan (~60s) backfills gaps — new files can lag up to a minute.
- **Secret-skipped embeds leave tombstones**: `dimensions=0` chunks are never re-embedded automatically — `octopi doctor` reports them (KN009); run reprocess on affected sources after fixing embed credentials/policy.

## Browser tools

- **No network-layer egress limit for the browser**: `browser.network` gates every request (redirects included) at the interception layer, but the browser process itself is an open network channel (proxy / whitelist egress is future work).
- **Browser DNS is not re-validated at connect**: `assertUrlAllowed` checks resolve-time addresses only — no DNS-rebinding TOCTOU closure inside the browser engine (same caveat as network-guard).
- **Write gate is deduped per method+origin within a session**: `browser.confirm` is a three-tier switch — `"strict"` gates every non-GET request (including page-script fetch/XHR), `"standard"` (default) gates document-level actions only (forms, uploads, password fill), `"off"` disables the gates entirely. With gating on, one approval for `POST https://x` covers further writes to that origin in the same session (revoke by closing the session).
- **Attach sessions police only their own page**: in `cdp-attach` mode the request policy/confirmation gates cover the session's page (popups from it are closed, not governed); other tabs in the user's real browser are untouched and ungated.
- **Popups are closed on sight (single-page contract)**: `target="_blank"` / `window.open` windows are not covered by the session's request policy (CDP interception is per-page); they are closed + recorded, but the popup's very first request can race the close (full target-birth interception is future work).
- **Persistent profiles are shared per OCTOPI_HOME**: `browser.profiles.defaultProfile` gives every agent on the same runtime home one shared login state; per-tenant/agent profile scoping is an open item (`arch/browser-capability.md` §5). A write gate approved once per `method+origin` in a session also covers later writes of the same shape (including page-script writes after a form-submit approval).
- **Screenshots land as files, not inline images**: tool results are text-only at the LLM boundary — `browser_screenshot` returns a file path; the model cannot "see" the image.
- **Stealth is mitigation, not immunity**: `rebrowser` patches automation leaks (Runtime.enable, navigator.webdriver, stack fingerprints) but its documented scope limits leave the `HeadlessChrome` UA token and the fingerprint surface (canvas/WebGL/fonts) untouched — that axis is covered by `camoufox` (different engine/fingerprint) or `cdp-attach` (a real browser). CAPTCHA-grade scoring also weighs IP reputation; `stealth.humanize` only addresses the behavior/timing axis.
- **Camoufox backend residuals**: requests that do not pass through `context.route` (WebSockets, service-worker fetches) bypass the per-hop redirect walk; `camoufox-js` is an experimental port (Apify) pinned to `playwright-core <1.63` — hence the isolated provider directory (`browser-providers/camoufox`), which keeps that pin and its native deps out of the host dependency tree.
