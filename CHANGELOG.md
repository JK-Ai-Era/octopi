# Changelog

Entries of the **current minor** only; every completed minor segment is archived under
[`changelog/`](./changelog/) (see the index at the end). New entries are prepended at the top
of the entry section — write rules live in `AGENTS.md` → Changelog Discipline.

---

## v0.160.8 (2026-12-23)

### fix(test): align knowledge parse-isolation e2e seed with on-disk stats

CI flake: the M3 runtime-degrade warn e2e seeded `knowledge_files` with fake
`size: 10` / `mtime: Date.now()` / `contentHash: 'h1'|'h2'` while the corpus
files on disk had their real stats. The Knowledge Service's startup auto-ingest
(and the reconciler parse-gap scan) compares size/mtime, so it judged both
files changed and re-parsed them; `upsertFile` deletes old chunks before
inserting new ones, letting a mid-flight stats snapshot observe `chunks: 1,
jobsRunning: 1` and fail the precondition probe.

The seed now derives sha256/size/mtime from the actual files, so the walk skips
them as unchanged, no parse job is enqueued, and chunks stay at 2.

---

## v0.160.7 (2026-12-23)

### fix(cli): harden wizard input after the probe-failure menu (rekey path)

Reported: after choosing "重新录 API Key" in the probe-failure menu, typing/pasting
into the API-key prompt appeared to do nothing (no placeholder echo). The rekey
path (`probe` → goto `api-key` → `askText(hidden)`) could not be reproduced on
macOS/Node 24 in a PTY across variants (24/20 rows, arrow/number/chunked Enter,
CRLF, bracketed paste, empty-key loop); the prompt module had two latent
readline-lifecycle hazards that produce exactly that symptom:

- `getRl()` relied on `createInterface` implicitly resuming the stdin that
  `chooseByKeys` pauses in its `finally`. That worked on Node 24/macOS but is not
  guaranteed across platforms/timings — a live readline over a paused stdin is
  silent: no input, no echo. Every use of the shared session now __explicitly__
  `process.stdin.resume()`s (idempotent).
- `chooseByKeys` did not clear `lineQueue`: lines queued while the shared
  readline was idle (e.g. Enter pressed during the seconds-long probe wait) were
  consumed instantly by the next `askText`, so the prompt flashed by and looked
  unresponsive. Taking over stdin in keyboard mode now drops the stale queue
  (keyboard mode never reads it).
- Tests: choose ↔ hidden-input alternation (rekey path still shows `*` echo and
  receives input); stale queued line is cleared by keyboard-select takeover.

---

## v0.160.6 (2026-12-23)

### fix(cli,engine): wizard select viewport + model-id contract (probe/display-name) + probe error classification

Reported: choosing 小米 MiMo → Token Plan on a terminal whose height is smaller
than the provider list made ↑/↓ and number keys look dead after "换一个模型服务";
the probe also reported a generic "服务端异常" despite a correct token-plan key.

- **Select list had no viewport.** The provider picker is 22 items (+ question,
  separator, hint = 25 lines). On a 24-row terminal the frame overflows; on a
  20-row terminal the highlighted row (`❯`) is scrolled off-screen, and the
  `\x1b[NA` repaint is clamped at the top row — the screen looks frozen for
  cursor 0..N even though the state does change. `renderSelectFrame` now takes
  `rows` and windows long lists around the cursor with `↑/↓ 还有 N 项`
  indicators; `chooseByKeys` passes `process.stdout.rows`. Frame height is kept
  ≤ rows-1 so repaint math holds. (Verified in a 20-row PTY.)
- **Provider factory fed the display name as the model identifier.**
  `createProviderFromConfig` used `{ name: m.name ?? m.id }` and
  `defaultModel = models[0]?.name ?? models[0]?.id`, contradicting the
  post-contract (schema: `id` = request model, `name` = display only, never sent).
  With catalog rows carrying display names (e.g. `MiMo V2.6 Pro`), the chat
  probe fallback sent `"model": "MiMo V2.6 Pro"` (400 Unsupported model), and the
  provider capability table was keyed by display name so `getModelInfo(id)`
  always missed at runtime (context window / reasoning silently lost). Now
  `name: m.id`, `defaultModel: models[0].id`. Tests updated to the id contract.
- **Probe failure classification was all "server".** `probeProvider` collapsed
  `isAvailable() === false` into `'server'` — a token-plan key against the
  standard endpoint (401) or a `sk-` key on the token-plan endpoint produced the
  same "服务端异常" message as a real outage. On failure the probe now runs the
  same `discoverProviderModels` diagnostic (`/models` + minimal chat probe) and
  classifies via the shared error classifier: 401/403 → auth, 429 → rate_limit,
  abort/timeout → timeout, etc.
  Note: baseUrl `https://token-plan-cn.xiaomimimo.com/v1` is correct (official
  Quick Access doc) and was verified live with an existing token-plan key.
- Tests: wizard-prompt-select (viewport pure + 20-row TTY repaint bound),
  provider-factory-default-model (id contract), plugin-provider (model entry
  name = id), onboarding-probe (401 → auth; chat probe sends model id).

---

## v0.160.5 (2026-12-23)

### fix(cli): sync all init-path surfaces with the channels migration (B-1 key, TUI/WebUI auth, M12 bind check, -c home)

The channels migration (arch/channels-store.md) moved channel records out of
octopi.json into `~/.octopi/channels/`, but several init-path readers/writers
never followed. Users saw `未知配置键：channels` on every fresh install — and the
damage went deeper than the warning:

- **B-1 console access key was silently dead.** `octopi init` scaffolded the
  random key into the retired `channels[]` key where nothing enforces it — the
  console ran unauthenticated while the wizard displayed a key that did nothing.
  The scaffold now writes `channels/http.json` (`apiKeyRef` in `${VAR}` form)
  with the value in `~/.octopi/.env` (0600). Rationale: the credential-vault
  master key is a user-deployed precondition with no auto-bootstrap
  (docs/plugin-system.md) — vault storage would make fresh init throw; the
  `${VAR}` form is sanctioned by the apiKeyRef red line and matches the
  provider-key deployment surface.
- **`octopi chat` (TUI) regression fixed**: `resolveGatewayApiKey` read the
  retired key, so on fresh installs the TUI connected without auth and was
  rejected. `resolveGatewayUrl` port fallback likewise (now `gateway.port` >
  channels/ record > 18180, matching listen-config priority).
- **WebUI local-key injection + gateway port** (`readConfigWebSettings` /
  `readGatewayPort`) read the retired key: fresh installs hit the login wall
  despite README's "local needs nothing"; un-migrated installs had the dead key
  injected into the browser. Both now read the channels/ store.
- **M12 remote-bind check was bypassable** (`isRemoteBind`): it compared literal
  `lan`/`0.0.0.0` only and ignored `gateway.host` (the highest-priority listener
  host). Now any of gateway.host / http record host / web.host being non-loopback
  (`isLanHost` — concrete IPs included) triggers the personal-mode password
  requirement. First test coverage for this security check.
- **`-c` home split fixed** (M6 invariant): `octopi init -c /path/octopi.json`
  wrote channels/ and .env beside the config while the runtime reads
  OCTOPI_HOME. `initOctopi` now takes a `configPath` option — only the config
  file moves with `-c`; all artifacts land in OCTOPI_HOME.
- **Legacy bridge**: re-running `octopi init` on an install whose octopi.json
  still carries `channels[]` imports the legacy http entry (port/host/path/
  corsOrigins and key value preserved; ref forms kept as-is) instead of
  hardcoding defaults over user settings. `octopi migrate channels` now reports
  skipped entries and where their legacy values went (the `.bak`) instead of
  dropping them silently.
- Single-source reader `config-admin/channel-http.ts` now backs every http
  channel lookup (console key, remote bind, port resolution, TUI, WebUI,
  daemon). Read side never throws (broken channel file ⇒ `unreadable`, not
  `none`); assembly side (daemon) stays fail-loud. Unresolved refs normalize to
  the literal form so the "contains ${" contract is sound. Retired
  `octopi.json channels[]` is never read as live config anywhere (pinned).
- Stale copy swept (EN+ZH where applicable): daemon unauthenticated warnings,
  wizard key-reveal guidance (vault/.env/env-var; cred-vs-env remediation),
  README, docs/plugin-system channel examples. Follow-up: plugin READMEs
  (feishu/weixin) still show pre-migration `channels[]` examples.
- Tests: console-access-key (9), onboarding-access-key (7),
  init-default-config (8: B-1 randomness/idempotency/.env preservation/legacy
  bridge ×2/rollback), onboarding-remote-bind (7: M12 bypass pins),
  cli-webui-helpers (5 reworked to the store), onboarding-web (scaffold shape).

---

## v0.160.4 (2026-12-23)

### feat(cli): init wizard asks for provider access mode (subscription gateways / protocol variants)

- The provider step now has a second question when the chosen provider offers
  more than one access mode (`preset.modes` — e.g. MiMo Token Plan, Qwen Token
  Plan, GLM Anthropic-compatible, xAI US region). The picked mode drives the rest
  of the wizard through the same `resolvePresetMode` single source the Web
  wizard uses: API-key env hint and "where to get a key" hint, the model list
  (modes may replace it), the probe endpoint, and the generated config. Default
  = first option (标准 API), per decision A; `b` on the mode question goes back
  to the provider question within the step. Providers with only the standard API
  are unchanged (no extra question).
- Fixed while wiring: switching providers now clears stale `providerOverrides`
  and `accessModeId` — previously a `custom` provider's typed baseUrl leaked
  through `expandProviderPreset` overrides onto the next provider's endpoint,
  and a stale access mode made `validateStep` reject the new provider.
- Tests: `tests/onboarding-cli-mode.test.ts` — 6 cases (mode question + in-step
  back + single-mode skip + stale-state cleanup + mode-replaced model list +
  mode-specific key hint), pinned to data from the preset single source.

---

## v0.160.3 (2026-12-23)

### fix(engine): swap provider preset list positions of MiMo and Qwen (DashScope)

- `BUILTIN_MODEL_PRESETS` display order (owner request): 小米 MiMo moves to #10
  and 通义千问（百炼 DashScope） to #14; every other preset stays put. Pure block
  move — verified byte-identical as a line multiset. This is the order shown by
  the `octopi init` provider step and every other preset-order consumer (single
  source); no preset data changed.

---

## v0.160.2 (2026-12-23)

### feat(cli): wizard choose() gets keyboard selection (↑/↓) — default is always the first option

- `choose()` now renders a keypress selection list on TTY (stdin+stdout both
  terminals, non-daemon): ↑/↓ circular move, 1-9 jump, Enter confirm, b/Esc =
  back one step, Ctrl+C aborts (terminal restored, then SIGINT re-raised).
  Non-TTY (pipe/CI) keeps the numbered-list fallback with unchanged paste/EOF
  semantics and plain-text output. No third-party TTY dependency: `node:readline`
  raw mode + a pure frame renderer (`renderSelectFrame`), lines display-width
  truncated (CJK = 2 cols, 2-col wrap margin) so redraw row math stays exact; a
  finished step leaves a ✔/↩ summary frame.
- **Breaking** (owner decision 2026-12-23 "默认选项全部停留在第一个选项", executed
  literally: fixed list order, default = first listed item):
  - `choose()` no longer accepts `defaultId`; revisiting a step (back → forward)
    no longer preselects the previous answer;
  - welcome step Enter now picks `English` (was `zh`); the existing-config
    language preselect (M14) is removed as dead;
  - provider step Enter now picks `openai` (was `deepseek`);
  - `--provider` / `--model` no longer preselect anything in interactive mode
    (the m3 "interactive --model default" semantic is dropped; both flags still
    seed the `--yes` non-interactive path). An ℹ️ notice is printed when either
    flag is passed interactively.
- `Ctrl+D` in the keypress UI now follows EOF semantics faithfully: the current
  item is confirmed but `stdinExhausted` is set, so the wizard exits gracefully
  without committing — EOF can no longer masquerade as explicit consent and
  carry a run into config writes / probes / services.
- stdin handover is explicit: the shared readline is suspended by detaching only
  this module's `line`/`close` handlers and closed (its own close cleanup must
  stay attached — detaching everything leaks its input listeners across
  selections); the session is restored afterwards (`promptsActive` ownership
  contract unchanged). Experiment-verified Node 24 facts, pinned in comments:
  readline `close()` explicitly pauses stdin (the keypress decoder needs an
  explicit `resume()` or keypresses silently starve) and `createInterface`
  resumes a paused input on session recreation. All exit paths (confirm / back /
  abort / EOF / stdin error / render failure) restore terminal mode via
  `try/finally`; a stdin `'error'` settles the selection instead of crashing
  raw.
- Tests: `tests/wizard-prompt-select.test.ts` — 23 cases pinning the reducer,
  frame rendering/truncation (display-width based), the TTY driver (default-
  first, digits, back, abort raw-mode restore incl. active-session, Ctrl+D =
  exhausted, stdin error, listener non-accumulation, redraw row math) and the
  line fallback (default-first, byId, no ANSI).

---

## v0.160.1 (2026-12-23)

### fix(gateway): unauthenticated single-endpoint GET no longer leaks recipient target

- `GET /notifications/endpoints/:id` now passes `redactTarget: !approverIdentity`
  like the list endpoint — previously an unauthenticated read returned the raw
  `target` (recipient PII), contradicting `arch/notification-endpoints.md` §3.2
  ("unauthenticated GET redacts target") and turning the detail route into a PII
  bypass around the list's redaction. Authenticated reads (edit/pairing flows)
  are unaffected. Found during independent review of v0.160.0 (reported as
  out-of-scope, owner decision: fix). Regression pinned: unauthenticated list +
  detail both come back with empty `target`.

---

## v0.160.0 (2026-12-23)

### feat(notifications): endpoint send authorization splits by target ownership (targetMode self|peer)

- **Root cause** (user finding): pairing bundled three proofs — reachability,
  target control, owner authorization — and was treated as *the* send
  authorization. For "email to another person" it is incoherent: a third party
  never returns a pairing code (feature dead on arrival), and a mistyped address
  can be "paired" by whoever actually receives the code. The authorization for
  third-party sends is **sender-side** and lives with the owner.
- **`targetMode: self | peer`** on notification endpoints (default `self`, no
  behavior change for existing files):
  - `self` (my mailbox / my conversation): pairing-code authorization unchanged
    (reachability + control proof = unattended pre-authorization);
  - `peer` (client / colleague): **authorized at creation** (owner's explicit
    endpoint creation in the authenticated write gate is the send authorization).
    Pairing is explicitly refused (`endpoint_pairing_not_applicable`).
- **`allowUnattended`** (peer-only, default `false`): unattended sends (job
  notifications, timer-run tool calls — `ToolExecutionContext.unattended` threaded
  through the message-tool bridge) require explicit consent, else fail-loud
  `endpoint_unattended_denied`. Attended tool sends are allowed at creation.
- **Single-source predicate** `endpointSendAuthorized(endpoint, {unattended})`
  in the engine is the only authorization judgment: enforced identically by
  `sendViaEndpoint`, `resolve-notify` (jobs, unattended=true) and the
  `list_endpoints` `sendable` face. The old `endpoint_unpaired` send error is
  unified to `endpoint_not_paired` (retry classifier updated).
- **Anti flip-flop guards**: a peer endpoint carrying `pairing.state != unpaired`
  is invalid (validation refuses — blocks "park a pairing on peer, flip back to
  self to inherit authorization"); switching `targetMode` voids pairing and
  resets mode-scoped fields; `self` + `allowUnattended: true` is refused as a
  meaningless combination. Rate limits / audit / tenant gate apply unchanged —
  guardrails do not loosen for third-party targets.
- **WebUI**: endpoint form gets a target-ownership selector and the peer-only
  "allow unattended auto-send" checkbox; pairing actions render for self targets
  only; jobs endpoint picker selects self=paired, peer=allowUnattended (job
  notifications are always unattended).
- Design: `arch/notification-endpoints.md` §0/§3/§3.1 (2026-12-23 decision A),
  `arch/email.md` §5 first level narrowed, `arch/outbound-messaging.md` §1/§5
  wording aligned. Tests cover the peer matrix (send gate / jobs resolve /
  picker / state machine) — 7.6k suite green.
- **Audit note**: `pairing_voided` detail `reason` now joins change parts with
  `+` (e.g. `channel_changed+target_changed`, `target_mode_changed` added)
  instead of the fixed `channel_and_target_changed` compound — the append-only
  ledger gains new values; old rows keep their historical strings.

---

## Index

| Segment | Location |
|---------|----------|
| v0.160 | this file (current) |
| v0.159 | [changelog/v0.159.md](./changelog/v0.159.md) |
| v0.158 | [changelog/v0.158.md](./changelog/v0.158.md) |
| v0.157 | [changelog/v0.157.md](./changelog/v0.157.md) |
| v0.156 | [changelog/v0.156.md](./changelog/v0.156.md) |
| v0.155 | [changelog/v0.155.md](./changelog/v0.155.md) |
| v0.154 | [changelog/v0.154.md](./changelog/v0.154.md) |
| v0.153 | [changelog/v0.153.md](./changelog/v0.153.md) |
| v0.152 | [changelog/v0.152.md](./changelog/v0.152.md) |
| v0.151 | [changelog/v0.151.md](./changelog/v0.151.md) |
| v0.150 | [changelog/v0.150.md](./changelog/v0.150.md) |
| v0.149 | [changelog/v0.149.md](./changelog/v0.149.md) |
| v0.148 | [changelog/v0.148.md](./changelog/v0.148.md) |
| v0.147 | [changelog/v0.147.md](./changelog/v0.147.md) |
| v0.146 | [changelog/v0.146.md](./changelog/v0.146.md) |
| v0.145 | [changelog/v0.145.md](./changelog/v0.145.md) |
| v0.144 | [changelog/v0.144.md](./changelog/v0.144.md) |
| v0.143 | [changelog/v0.143.md](./changelog/v0.143.md) |
| v0.142 | [changelog/v0.142.md](./changelog/v0.142.md) |
| v0.141 | [changelog/v0.141.md](./changelog/v0.141.md) |
| v0.140 | [changelog/v0.140.md](./changelog/v0.140.md) |
| v0.139 | [changelog/v0.139.md](./changelog/v0.139.md) |
| v0.138 | [changelog/v0.138.md](./changelog/v0.138.md) |
| v0.137 | [changelog/v0.137.md](./changelog/v0.137.md) |
| v0.136 | [changelog/v0.136.md](./changelog/v0.136.md) |
| v0.135 | [changelog/v0.135.md](./changelog/v0.135.md) |
| v0.134 | [changelog/v0.134.md](./changelog/v0.134.md) |
| v0.133 | [changelog/v0.133.md](./changelog/v0.133.md) |
| v0.132 | [changelog/v0.132.md](./changelog/v0.132.md) |
| v0.131 | [changelog/v0.131.md](./changelog/v0.131.md) |
| v0.130 | [changelog/v0.130.md](./changelog/v0.130.md) |
| v0.129 | [changelog/v0.129.md](./changelog/v0.129.md) |
| v0.128 | [changelog/v0.128.md](./changelog/v0.128.md) |
| v0.127 | [changelog/v0.127.md](./changelog/v0.127.md) |
| v0.126 | [changelog/v0.126.md](./changelog/v0.126.md) |
| v0.125 | [changelog/v0.125.md](./changelog/v0.125.md) |
| v0.124 | [changelog/v0.124.md](./changelog/v0.124.md) |
| v0.123 | [changelog/v0.123.md](./changelog/v0.123.md) |
| v0.122 | [changelog/v0.122.md](./changelog/v0.122.md) |
| v0.121 | [changelog/v0.121.md](./changelog/v0.121.md) |
| v0.120 | [changelog/v0.120.md](./changelog/v0.120.md) |
| v0.119 | [changelog/v0.119.md](./changelog/v0.119.md) |
| v0.118 | [changelog/v0.118.md](./changelog/v0.118.md) |
| v0.117 | [changelog/v0.117.md](./changelog/v0.117.md) |
| v0.116 | [changelog/v0.116.md](./changelog/v0.116.md) |
| v0.115 | [changelog/v0.115.md](./changelog/v0.115.md) |
| v0.114 | [changelog/v0.114.md](./changelog/v0.114.md) |
| v0.113 | [changelog/v0.113.md](./changelog/v0.113.md) |
| v0.112 | [changelog/v0.112.md](./changelog/v0.112.md) |
| v0.111 | [changelog/v0.111.md](./changelog/v0.111.md) |
| v0.110 | [changelog/v0.110.md](./changelog/v0.110.md) |
| v0.109 | [changelog/v0.109.md](./changelog/v0.109.md) |
| v0.108 | [changelog/v0.108.md](./changelog/v0.108.md) |
| v0.107 | [changelog/v0.107.md](./changelog/v0.107.md) |
| v0.106 | [changelog/v0.106.md](./changelog/v0.106.md) |
| v0.105 | [changelog/v0.105.md](./changelog/v0.105.md) |
| v0.104 | [changelog/v0.104.md](./changelog/v0.104.md) |
| v0.103 | [changelog/v0.103.md](./changelog/v0.103.md) |
| v0.102 | [changelog/v0.102.md](./changelog/v0.102.md) |
| v0.101 | [changelog/v0.101.md](./changelog/v0.101.md) |
| v0.100 | [changelog/v0.100.md](./changelog/v0.100.md) |
| v0.99 | [changelog/v0.99.md](./changelog/v0.99.md) |
| v0.98 | [changelog/v0.98.md](./changelog/v0.98.md) |
| v0.97 | [changelog/v0.97.md](./changelog/v0.97.md) |
| v0.96 | [changelog/v0.96.md](./changelog/v0.96.md) |
| v0.95 | [changelog/v0.95.md](./changelog/v0.95.md) |
| v0.94 | [changelog/v0.94.md](./changelog/v0.94.md) |
| v0.93 | [changelog/v0.93.md](./changelog/v0.93.md) |
| v0.92 | [changelog/v0.92.md](./changelog/v0.92.md) |
| v0.91 | [changelog/v0.91.md](./changelog/v0.91.md) |
| v0.90 | [changelog/v0.90.md](./changelog/v0.90.md) |
| v0.89 | [changelog/v0.89.md](./changelog/v0.89.md) |
| v0.88 | [changelog/v0.88.md](./changelog/v0.88.md) |
| v0.87 | [changelog/v0.87.md](./changelog/v0.87.md) |
| v0.86 | [changelog/v0.86.md](./changelog/v0.86.md) |
| v0.85 | [changelog/v0.85.md](./changelog/v0.85.md) |
| v0.84 | [changelog/v0.84.md](./changelog/v0.84.md) |
| v0.83 | [changelog/v0.83.md](./changelog/v0.83.md) |
| v0.82 | [changelog/v0.82.md](./changelog/v0.82.md) |
| v0.81 | [changelog/v0.81.md](./changelog/v0.81.md) |
| v0.80 | [changelog/v0.80.md](./changelog/v0.80.md) |
| v0.79 | [changelog/v0.79.md](./changelog/v0.79.md) |
| v0.78 | [changelog/v0.78.md](./changelog/v0.78.md) |
| v0.77 | [changelog/v0.77.md](./changelog/v0.77.md) |
| v0.76 | [changelog/v0.76.md](./changelog/v0.76.md) |
| v0.75 | [changelog/v0.75.md](./changelog/v0.75.md) |
| v0.74 | [changelog/v0.74.md](./changelog/v0.74.md) |
| v0.73 | [changelog/v0.73.md](./changelog/v0.73.md) |
| v0.72 | [changelog/v0.72.md](./changelog/v0.72.md) |
| v0.71 | [changelog/v0.71.md](./changelog/v0.71.md) |
| v0.70 | [changelog/v0.70.md](./changelog/v0.70.md) |
| v0.69 | [changelog/v0.69.md](./changelog/v0.69.md) |
| v0.68 | [changelog/v0.68.md](./changelog/v0.68.md) |
| v0.66 | [changelog/v0.66.md](./changelog/v0.66.md) |
| v0.65 | [changelog/v0.65.md](./changelog/v0.65.md) |
| v0.64 | [changelog/v0.64.md](./changelog/v0.64.md) |
| v0.63 | [changelog/v0.63.md](./changelog/v0.63.md) |
| v0.62 | [changelog/v0.62.md](./changelog/v0.62.md) |
| v0.61 | [changelog/v0.61.md](./changelog/v0.61.md) |
| v0.60 | [changelog/v0.60.md](./changelog/v0.60.md) |
| v0.59 | [changelog/v0.59.md](./changelog/v0.59.md) |
| v0.58 | [changelog/v0.58.md](./changelog/v0.58.md) |
| v0.57 | [changelog/v0.57.md](./changelog/v0.57.md) |
| v0.56 | [changelog/v0.56.md](./changelog/v0.56.md) |
| v0.55 | [changelog/v0.55.md](./changelog/v0.55.md) |
| v0.54 | [changelog/v0.54.md](./changelog/v0.54.md) |
| v0.53 | [changelog/v0.53.md](./changelog/v0.53.md) |
| v0.52 | [changelog/v0.52.md](./changelog/v0.52.md) |
| v0.51 | [changelog/v0.51.md](./changelog/v0.51.md) |
| v0.50 | [changelog/v0.50.md](./changelog/v0.50.md) |
| v0.49 | [changelog/v0.49.md](./changelog/v0.49.md) |
| v0.48 | [changelog/v0.48.md](./changelog/v0.48.md) |
| v0.47 | [changelog/v0.47.md](./changelog/v0.47.md) |
| v0.46 | [changelog/v0.46.md](./changelog/v0.46.md) |
| v0.45 | [changelog/v0.45.md](./changelog/v0.45.md) |
| v0.44 | [changelog/v0.44.md](./changelog/v0.44.md) |
| v0.43 | [changelog/v0.43.md](./changelog/v0.43.md) |
| v0.42 | [changelog/v0.42.md](./changelog/v0.42.md) |
| v0.41 | [changelog/v0.41.md](./changelog/v0.41.md) |
| v0.40 | [changelog/v0.40.md](./changelog/v0.40.md) |
| v0.39 | [changelog/v0.39.md](./changelog/v0.39.md) |
| v0.38 | [changelog/v0.38.md](./changelog/v0.38.md) |
| v0.37 | [changelog/v0.37.md](./changelog/v0.37.md) |
| v0.36 | [changelog/v0.36.md](./changelog/v0.36.md) |
| v0.35 | [changelog/v0.35.md](./changelog/v0.35.md) |
| v0.34 | [changelog/v0.34.md](./changelog/v0.34.md) |
| v0.33 | [changelog/v0.33.md](./changelog/v0.33.md) |
| v0.32 | [changelog/v0.32.md](./changelog/v0.32.md) |
| v0.31 | [changelog/v0.31.md](./changelog/v0.31.md) |
| v0.30 | [changelog/v0.30.md](./changelog/v0.30.md) |
| v0.29 | [changelog/v0.29.md](./changelog/v0.29.md) |
| v0.28 | [changelog/v0.28.md](./changelog/v0.28.md) |
| v0.27 | [changelog/v0.27.md](./changelog/v0.27.md) |
| v0.26 | [changelog/v0.26.md](./changelog/v0.26.md) |
| v0.25 | [changelog/v0.25.md](./changelog/v0.25.md) |
| v0.24 | [changelog/v0.24.md](./changelog/v0.24.md) |
| v0.23 | [changelog/v0.23.md](./changelog/v0.23.md) |
| v0.22 | [changelog/v0.22.md](./changelog/v0.22.md) |
| v0.21 | [changelog/v0.21.md](./changelog/v0.21.md) |
| v0.20 | [changelog/v0.20.md](./changelog/v0.20.md) |
| v0.19 | [changelog/v0.19.md](./changelog/v0.19.md) |
| v0.18 | [changelog/v0.18.md](./changelog/v0.18.md) |
| v0.17 | [changelog/v0.17.md](./changelog/v0.17.md) |
| v0.16 | [changelog/v0.16.md](./changelog/v0.16.md) |
| v0.15 | [changelog/v0.15.md](./changelog/v0.15.md) |
| v0.14 | [changelog/v0.14.md](./changelog/v0.14.md) |
| v0.13 | [changelog/v0.13.md](./changelog/v0.13.md) |
| v0.12 | [changelog/v0.12.md](./changelog/v0.12.md) |
| v0.11 | [changelog/v0.11.md](./changelog/v0.11.md) |
| v0.10 | [changelog/v0.10.md](./changelog/v0.10.md) |
| v0.9 | [changelog/v0.9.md](./changelog/v0.9.md) |
| v0.8 | [changelog/v0.8.md](./changelog/v0.8.md) |
| v0.7 | [changelog/v0.7.md](./changelog/v0.7.md) |
| v0.6 | [changelog/v0.6.md](./changelog/v0.6.md) |
| v0.5 | [changelog/v0.5.md](./changelog/v0.5.md) |
| v0.4 | [changelog/v0.4.md](./changelog/v0.4.md) |
| v0.3 | [changelog/v0.3.md](./changelog/v0.3.md) |
| v0.2 | [changelog/v0.2.md](./changelog/v0.2.md) |
| v0.1 | [changelog/v0.1.md](./changelog/v0.1.md) |
