# Changelog

Entries of the **current minor** only; every completed minor segment is archived under
[`changelog/`](./changelog/) (see the index at the end). New entries are prepended at the top
of the entry section — write rules live in `AGENTS.md` → Changelog Discipline.

---

## v0.145.2 (2026-12-14)

### fix(cli): unify the restart semantics across CLI and API

`octopi serve restart` now means exactly what the restart API means: the
gateway process tree only (the gateway plus the run/knowledge services it
manages) — the Web UI is left untouched. Full-stack restart is explicit:
`octopi serve stop` + `octopi serve start` (start/stop own the Web UI
lifecycle; restart never touches it — the ownership matrix is pinned by
tests/cli-serve-lifecycle.test.ts). The API's respawn helper shares the same
start half (`serveStartCommand({ webui: false })`).

---

## v0.145.1 (2026-12-14)

### fix(webui): trim the service-restart hint sentence

Drop the redundant lead sentence from the Settings → Services restart hint
(both languages); the remaining text covers the actual caveats (brief
unavailability, in-flight sessions listed and confirmed).

---

## v0.145.0 (2026-12-14)

### feat(service): service restart API + guided restart in the console (restart only)

`POST /api/v1/service/restart` restarts the gateway service — restart only,
never a stop — and refuses to interrupt runs silently: it first lists the
sessions with runs in flight (`409 service_restart_runs_active` +
`runningSessions`), and only an acknowledgment covering those sessions passes
the gate (re-checked at confirm time, so runs that started inside the
confirmation window get their own refusal). Unauthenticated deployments get
`503 service_restart_unauthenticated` (same gate as plugin toggles — restart is
not a pure stop-the-bleed move); deployments without service-control wiring
(embedded / manual run) get `503 service_restart_unavailable` instead of a fake
success.

- **Mechanics**: the gateway spawns a detached `octopi serve respawn <pid>`
  helper — wait for the dying gateway to exit, then `serveStartCommand` (the
  single daemon-spawn source: pid file, port preflight, readiness wait, log
  marker) — and shuts itself down gracefully after the 202 flushes. WebUI is
  intentionally left running: the restart swaps the gateway process tree only.
  Repeat triggers are idempotent
  (one respawn helper); a stuck old process is force-killed past a 30s grace,
  and a helper that cannot converge fails loud in gateway.log instead of
  half-restarting.
- **Console**: Settings → Services gains a service-management card with the
  restart button — with runs in flight the confirmation dialog lists the
  sessions ("restart will interrupt them") and Cancel aborts; after the
  go-ahead the button polls `/health` and confirms recovery by **instance
  identity** (`startedAt` changes across the restart; servers without it fall
  back to observe-outage-then-reachability, so the old process's last breath is
  never mistaken for the new instance; timeout reports failure honestly). The
  Plugins page's "needs restart" banner now offers the same guided restart
  inline, so enable/disable → restart is one guided flow.
- `AgentRuntime.listActiveRuns()` is the preflight data source: registration is
  dispatch-level (gateway process), so runs executing in run-serve children
  still show up; in-run sub-runs ride their parent session's entry.

---

## v0.144.1 (2026-12-12)

### feat(run): narrow agent builds to what the run needs (B2 decision)

`buildFromConfig` / `buildFromConfigFile` gain `onlyAgents`, and `octopi run`
passes its target agent — a broken binding on an unrelated agent no longer
takes the run down (the batch fail-fast was killing `octopi run --agent X`
because *another* agent's adapter plugin was unavailable). Delegation targets
are lazily mounted on demand via the same `ensureAgent` get-or-mount semantics
the run-serve child already uses: a broken delegate target fails only that
delegation (`build_failed` attribution), and `listConfiguredAgents` keeps
`available_targets` honest (unbuilt-but-declarable targets listed; the
delegation elevation pre-check's `effectPolicyMode` derives through the shared
`mergeEffectPolicy` source, never hand-copied). Full-batch builds without
`onlyAgents` intentionally stay fail-fast.

docs/plugin-system.md(.zh) scope note updated in both languages; the v0.144.0
"open product decision" note is resolved.

---

## v0.144.0 (2026-12-12)

### feat(plugin): unavailable adapter plugins — skip, attribute, warn

When a `models.providers[].plugin` reference cannot be resolved (adapter plugin
disabled / failed / not installed), provider construction now **skips that entry
and records the reason** instead of failing the whole provider set — one broken
reference no longer takes down every run at boot, and `octopi serve` still
starts (the daemon registration loop is covered). Exactly this one failure class
is skipped (`PluginProviderUnavailableError`, typed); every other construction
error keeps its previous fail-closed semantics; there is **no automatic
fallback** — the wire protocol is never guessed.

- **Use-time attribution**: model binding to a skipped provider fails fast
  naming the adaptation plugin (not "unknown provider") plus recovery paths;
  truly unknown providers keep the old message.
- **Visibility**: `GET /config/models` gains per-entry `pluginState`
  (enabled/disabled/failed/not-installed — `enabled` is registration-backed via
  the runtime factory resolver, so a mis-typed contribution id cannot show
  green); `GET /health` gains `providerPluginIssues` (degrades to `[]` when the
  config is unreadable — the liveness probe never 500s); the Models settings
  page warns next to the adapter-plugin field with the recovery hint (lookup is
  keyed on the saved entry; unsaved plugin edits honestly show no state).
- **Scope** (docs/plugin-system.md(.zh) updated in both languages): run-serve
  boot, the daemon registration loop and provider hot-reload are covered; the
  batch build API (buildFromConfig / buildFromConfigFile) intentionally stays
  batch fail-fast — a broken agent binding still fails the build with the
  attributed error (open product decision: narrowing `octopi run` to build only
  its requested agent).
- **B-layer declared auto-degradation is closed** (rejected 2026-12-12): no
  manifest contract change; recovery is manual (re-enable + restart, or drop the
  `plugin` key for the generic `api`).

Independent review (del-d6810a46) findings dispositioned: B1 daemon loop gap
(fixed), B2 batch fail-fast (scoped + pinned by test, decision surfaced), M1
test fidelity (states tests now run the real admin attribution pipeline), M2
false-green on plugin-id spelling (registration-backed `enabled`), m1 UI rename
edge, m3 SDK health type, m4 health probe hardening. Write-back fail-loud (m0)
unchanged — existing norm; manual model-switch error wording (n1) noted as
follow-up.

---

## v0.143.7 (2026-12-12)

### feat(webui/plugins): generic-protocol degradation hint on disable confirm

Provider-type reverse references (`models.providers[].plugin`) now carry a
degradation path in the disable confirm: enhancement-adapter plugins (e.g.
dialect parsing over OpenAI-compatible) keep a generic-protocol fallback —
remove the `plugin` key and configure `baseUrl`. Channel-type references get
no such hint (no generic fallback exists — no ungrounded promises). This is
the guidance layer only; the declared fallback (manifest `base` + loud
degraded mode) is scheduled with the P5 provider plugin work.

---

## v0.143.6 (2026-12-12)

### fix(webui/plugins): disable-confirm wording names both failure phases

The consequence dialog implied "new runs are refused **until restart**" —
sounding like restart fixes things, when restart is exactly when the broken
references start failing: the run child constructs the whole `modelProviders`
map at boot, so a disabled-but-referenced plugin makes every new run throw at
startup on provider construction. The dialog now states both phases (drift
guard before restart; construction failure after) plus the recovery path.

---

## v0.143.5 (2026-12-12)

### feat(webui/plugins): consequence confirm before disabling a referenced plugin

Disabling a plugin that has reverse references (`models.providers[].plugin` /
`channels[].plugin`) is a destructive action — the UI now opens a confirm
dialog naming the affected references and stating that new runs will be
refused until restart (window.confirm, matching AgentSettingsPanel precedent).
Unreferenced disables and enables stay one-click: the disable valve keeps no
extra friction where the blast radius is empty. Deliberately no "unbreakable
plugin" lock — see the design discussion: disable remains the break-glass
lever, mandatory capabilities belong in built-ins, and a manifest-declared
`required` flag would be a persistence vector.

---

## v0.143.4 (2026-12-12)

### fix(gateway): route jobToolResult replies through the fleet reply route

The point-to-point reply leg of cross-channel tool pairing (run-host `notify` →
gateway executes → `control` reply) routes by a key registered at notify time.
The `FleetRunBackend.control()` routing table covered `approvalReply` /
`clientToolResult` / `askUserReply` but not `jobToolResult`, so every `job_*`
tool call from a run had its reply refused by the unrouteable fallback while the
caller discarded the `ok:false` response: the side effect was applied (job file
and projection written) but the tool stayed pending forever, the whole parallel
batch of tool results never landed, and the run never finished — with zero log
output. The reply now routes by `jobTool:<callId>`, exactly the key
`job_tool_call` registers. All three reply consumers now leave a loud trace when
a reply is not delivered (`run-protocol` control-response contract: never
swallow `ok:false`); the `askUserReply` chain also got a terminal catch so a
failed error-outcome redelivery cannot crash the process as an unhandled
rejection. A reply that cannot be delivered is not recoverable at the reply leg
— the tool call still ends in failure — but it is now diagnosable from the log.
Impact: any `job_*` tool call issued from an agent run since the jobs bridge
landed (~2026-12-10) hung this way; jobs created through those calls did land
and remain armed. Verification: fleet reply-route tests pin all four reply types
and were confirmed red without the routing fix (control experiment); jobs and
run cross-channel suites green (50 tests).

---

## v0.143.3 (2026-12-12)

### refactor(engine/plugins): doctor core down to engine + doctor view in plugin detail (P3)

The `octopi plugin doctor` check core (PLG001–010, file inventory and
source/deployment diff helpers) moves from `src/cli/plugin-tools.ts` to
`packages/engine/.../plugins/doctor.ts` as the single source shared by the CLI
and the gateway; the suite re-exports the moved symbols so all existing call
sites and tests are unchanged (41 behavior tests stay green through the move).
The plugin-management detail view now embeds doctor findings (`detail.doctor`,
injected `runDoctor` degrades to `null` on any failure — never a fake ok) and
renders PLG0xx findings alongside loader diagnostics.

---

## v0.143.2 (2026-12-12)

### feat(webui/plugins): plugin business-config write (P2b, merge semantics)

`PATCH /api/plugins/:id/config` edits `entries[id].config` with explicit merge
semantics: per-key upsert plus `unset: string[]` for removals, so redacted
secret keys never need to round-trip ("leave empty to keep" in the UI). The
masking placeholder `'[redacted]'` is rejected write-side (deep scan) so a
masked echo can never overwrite a real secret. Merged results are validated
against the manifest `configSchema` (`validatePluginConfig`); when the manifest
is unreadable the write is refused outright — never blind-write unvalidatable
config. Same two-way auth gate (`plugin_config_unauthenticated`), same hash
optimistic lock, same restart-required / no-re-anchor posture as P2a. UI gets a
per-key config editor (password inputs for secret keys, explicit remove, JSON
value parsing with string fallback).

---

## v0.143.1 (2026-12-11)

### feat(webui/plugins): plugin enable/disable write surface (P2, restart-required)

`POST /api/plugins/:id/enable|disable` writes `entries[id].enabled` through the
config write-back channel (hash optimistic lock). Per the settled decision the
gate is **two-way**: both directions require an authenticated deployment
(`plugin_toggle_unauthenticated`, 503) — unlike skills, a plugin disable can
break provider references and refuse new runs, so it is not a pure stop-bleed.
Writes are always `applied: 'restart-required'` and deliberately do **not**
re-anchor the security fingerprint: the drift guard keeps refusing new runs
until restart + host confirmation (same posture as `resetRuntimeConfig` for
top-level security fields). UI gets an enable/disable toggle (hidden with an
explanatory note when allow/block decisions win or the row is a manifest-failure
path id) and a "saved · restart required" banner naming the restart command.
Unknown and path ids are refused write-side.

---

## v0.143.0 (2026-12-11)

### feat(webui/plugins): plugin management page P1 — read-only inventory in WebUI settings

New "Plugins" tab in WebUI settings (`PluginsPanel`) backed by two read-only
gateway endpoints (`GET /api/plugins`, `GET /api/plugins/:id`): per-plugin
manifest projection (name/version/engine-range compatibility/contributions),
runtime state (registered / disabled / failed with loader stage + reason),
enable decision with its source, reverse references (`models.providers[].plugin`
/ `channels[].plugin`, disable-impact warning), and fail-closed secret redaction
(entry config values are masked per `manifest.secretOptions`; when the manifest
is unreadable the secret surface is unknown and **all** values are masked).

Enable-decision semantics get a single source: new exported
`resolvePluginEnableState()` in the engine plugin loader (blockList > allowList >
entries > manifest.enabledByDefault > default true) is now shared by the loader's
own `isEligible` and the admin view — no duplicated policy. Aggregation lives in
a pure module (`packages/gateway/src/gateway/plugin-admin.ts`); manifest metadata
for disabled/failed plugins is best-effort re-read from disk via `parseManifest`
(never imports plugin code). Global discovery diagnostics (`discovery`/`unknown`
pseudo ids) surface in an explicit `issues` array instead of being swallowed.

Write actions (enable/disable/config edit, restart-required semantics + auth
gate) and `octopi plugin doctor` engine consolidation are P2/P3 follow-ups per
`arch/plugin-management-webui.md`.

---

## v0.142.8 (2026-12-11)

### feat(plugins): Floo example plugin — dependency-free remote MCP tool bridge (PR #3, contributed by @pdonohoe02)

Adds `examples/plugins/floo/`, a tool-contributing example plugin modeled on
`examples/plugins/weixin-clawbot`: `floo_list_tools` discovers the tool set of
Floo's remote MCP server (Streamable HTTP at `api.getfloo.com/mcp`) via
`tools/list`, and `floo_call_tool` forwards `tools/call` verbatim — so new
remote tools appear without a plugin update. Zero existing files changed; the
plugin is opt-in and only mounted when its tools are listed in the target
agent's `tools.allow` (registration ≠ exposure).

Contract verification before landing: manifest vs plugin loader
(`contributes.tools` matches the two `registerTool` calls; `secretOptions:
["apiKey"]` declared against `configSchema`; `engine.octopi >=0.105.4`;
endpoint https-only with localhost exception), parameter shape against the rich
`ToolParameter` model (`required` per property), `capabilities: ['egress']`
tags, and a fake-fetch protocol round-trip (initialize → notifications →
tools/list → tools/call, SSE + JSON replies, session header). CI green on the
PR head.

Known follow-up (also flagged to the author): the MCP client's
re-initialize-and-retry path re-dispatches `tools/call` once on *any* failure —
including ambiguous outcomes where the remote side may already have applied a
side effect — so a lost/mismatched reply can double-execute a non-idempotent
Floo tool (deploys!). Retry scope should shrink to idempotent methods or proven
session-expiry signals; tool errors should surface to the agent instead of
being blind-retried.

---

## v0.142.7 (2026-12-11)

### fix(gateway): session schedule events reach the WebUI live — the schedule panel no longer needs a page refresh

After an agent called `schedule_set`, the right-rail schedule panel only
updated on a full page refresh. `session.schedule.*` events are emitted by
`SessionScheduleService` on the build-side local EventBus — they never enter
the Runner execute stream — and the only bridge to the UI was an explicit
per-type forwarding list in the host wiring (`session.task.*` on both legs,
plus `run.scope.llm` on the run node) which never listed the schedule types.
Refresh "worked" only because openSession REST-fetches
`/sessions/:id/schedules`; the web store already consumed `session.schedule.*`
by prefix — the events simply never arrived.

The forwarding seam is now single-source
(`gateway/gateway/session-bridge-events.ts`): one prefix predicate
(`session.task.` / `session.schedule.`) mirrored by the store's consumption
(task matching there was an exact three-type list and is now prefix-based
too), so new subtypes flow end-to-end without touching a hand-kept type list —
the two diverging copies of that list are what let this gap open in the first
place. The run node (run-serve-child, the production execution leg) registers
the bridge **once** on its local bus at startup; registering it inside the
per-agent `onBuilt` hook stacked one listener per mounted agent and forwarded
every event N times (lazy delegation mounts made that grow without bound). The
gateway in-process seam keeps no explicit bridge at all: its `gatewayBus`
already has a generic WS broadcast for every sessionId-bearing non-terminal
event, so the old per-type forwarder there was redundant and produced double
frames — and that seam is test-only (`buildAgent` has no production caller).
`run.scope.llm` forwarding on the run node is preserved unchanged (MIN-2).

Verified: 6906 tests green. The new protocol-level e2e anchor
(run-remote-backend: real forked run node + fake LLM) drives an actual
`schedule_set` tool call and asserts the host receives `session_event` /
`session.schedule.created` — the exact wire this bug cut; unit tests pin the
bridge seam against a real `SessionScheduleService` plus the store's panel
update. An independent review pass (P1–P5) was checked line-by-line against
the code and every finding addressed: test coverage of the wiring (P1), the
per-agent duplicate registration (P2), the redundant gateway-seam broadcast
(P3), the comment/prefix asymmetry (P4); lint/typecheck and arch/check-sync
green.

---

## v0.142.6 (2026-12-11)

### fix(delegation): configured-but-unbuilt targets are resolvable — "if it's configured, you can delegate to it"

The delegation `AgentRegistry` is populated attach-on-build, so after every
gateway/run-node restart a configured target that had not yet been built in
that process resolved as `delegate target not found` — and `available_targets`
misleadingly listed only the built ones (the recovery hint then sent callers
looking for the wrong id). Resolution now falls back to the declared `agents[]`
view: a configured-but-unbuilt target is mounted on demand (get-or-mount via
`host.ensureMounted`, same as /runs) before the child runs. Mount failure is
fail-loud (`build_failed`, whether the hook returns false or throws).
Authorization strictly precedes the mount side effect: tenant (§8), delegation
policy and the A2 elevation pre-check are decided from declared data first (a
cross-tenant or elevating request never triggers a build), and trait selection
walks candidates in order so one broken declaration cannot block the rest.
`available_targets` now lists declared targets marked `built: false` and the
retry hint explains lazy mounting. run-serve-child registers every built agent
into the registry — being delegate-*able* to (`callable`) is independent of
`canDelegate`, which still gates the `delegate_*` tool surface (F5 trade-off:
the runtime/registry substrate is created unconditionally, idle cost accepted).

Verified: 6899 tests green (new group pins fallback dispatch, lazy mount,
build_failed on false/throw, policy/tenant/elevation pre-mount rejection with
zero build side effects, trait fall-through and all-failed fail-loud),
lint/typecheck clean. Independent review pass (F1–F9) findings addressed in
full; first review run exceeded its own reading budget and was re-run bounded.

---

## v0.142.5 (2026-12-10)

### fix(skills): CLI decisions are anchored to the reviewed submission

**BREAKING (CLI)**: `octopi skill approve|reject` now takes the **submission id
you inspected** instead of the skill id — `octopi skill approve <agentId>
<submissionId>` (take it from `skill list` / `skill show`). The verdict is
issued with `expectedSubmissionId`, so if a same-name re-submission lands
between `show` and `approve`, the decision is refused with a conflict instead
of silently applying to a package nobody reviewed ("inspect A, approve B").
The `skillReviewPolicy=auto` path is anchored the same way.
`skill enable|disable|show|list` are unchanged.

Verified: 6887 tests green (new CLI regression group: deciding on a superseded
generation is refused; the anchored approval materializes exactly the reviewed
generation; an unknown submission id errors out without touching state),
lint/typecheck clean.

---

## v0.142.4 (2026-12-10)

### fix(skills): split the two content-hash meanings — the review anchor now survives revision submits

`record.contentHash` served two meanings at once: `submit()` overwrote it with
the new staging hash, while `admit()`'s drift check compares it against the
on-disk installed copy. Revising an already-installed skill therefore looked
like "hash drift" at the very next discover, voiding the submission anchor
(`submissionId` cleared) — after which that submission could never be approved
(`review_conflict: … current none` in the review UI; `staging_changed_since_submit`
via CLI). Now `record.contentHash` always means "hash of the registered on-disk
content" (submit keeps it; only materialize/drift-refresh update it) and the
audited hash lives on the submission row (`skill_submissions.content_hash`,
idempotent ALTER migration; legacy rows without an anchor fail-loud on decision
and must be resubmitted — no shadow path). `review()`'s staging check anchors
the submission hash and re-validates the staging copy before materializing
(symlinks don't enter the content hash). Drift voids now also supersede the
orphaned pending submission instead of leaving it stuck in the queue.

### feat(skills): `superseded` submission status — same-name re-submission retires older pending rows

Re-submitting a skill now marks its other `pending_review` rows `superseded`
(single atomic UPDATE), and the decision surface refuses any non-`pending_review`
submission — the review queue only carries the newest generation instead of
accumulating stale rows. WebUI badge vocabulary, `skill_status` submission view
and the review preview carry the new status/anchor fields.

Verified: 6884 tests green (new regression group pins the exact defect — a
revision submit must not trip the drift path against the unchanged disk copy),
lint/typecheck/build clean. Known gap flagged by review and left open pending
maintainer decision (pre-existing): CLI `octopi skill approve|reject` decides
without `expectedSubmissionId`, leaving an "inspect A, approve B" window if a
re-submission lands between `show` and `approve`.

---

## v0.142.3 (2026-12-10)

### test(interjection): pipeline dump on waitFor timeout — turn the CI flake into evidence

CI failed the MAJ-1 redelivery anchor (`interjection-inbox.test.ts` 判据①') with
a bare `waitFor timeout` — no way to tell which hop stalled. Analysis shows the
failure is not attributable to the 0.142.x jobs batch (the diff on every shared
file is pure-additive — 511 insertions, 0 deletions — and 35/35 local runs pass
under isolation, CPU saturation and parallel contention; the anchor itself
takes ~350ms against a 15s budget). The failure shape (old answer delivered
correctly; redelivered answer never arrives) matches a timing-dependent
consume-vs-queue branch in the interjection machinery, adjacent to the
documented §2.1-1 residual. Rather than inflate timeouts, the two redelivery
waits now dump the full pipeline state (channel replies, LLM call count,
broadcast event types) on timeout so the next occurrence identifies the exact
stall point. Assertions untouched.

Verified: interjection-inbox 4/4 green, lint clean.

---

## v0.142.2 (2026-12-10)

### fix(jobs): run transcript reuses the workspace conversation rendering

The run-history viewer was a raw text dump — including the systemPrompt and
turn envelopes. It now rides the exact workspace pipeline:
`ConversationAdapter.buildHistoryItems` (systemPrompt is skipped at the
projection layer; machine-generated summaries render as system notices) into
`ConversationItemCard`, extracted from `ChatWorkspace` into a shared module so
the two surfaces cannot drift into separate presentation rules. Same Markdown
rendering, reasoning fold, tool cards and system notices as the chat view.

Verified: 6880 tests / 644 files green (ChatWorkspace's own suite exercises the
extracted module unchanged), build / typecheck / lint clean.

---

## v0.142.1 (2026-12-10)

### fix(jobs): run-history transcript affordances follow archive semantics

Real-world test surfaced the run-history viewer offering "查看会话" for
auto-archived ephemeral jobs — those sessions are sealed after the run and the
message endpoint answers 404-as-500. The history row now shows the **result
summary** for every run (it lives in `jobs.db`, unaffected by archiving) and
offers the read-only transcript only when the session is actually viewable
(fixed sessions, or ephemeral with `autoArchive: false`). "在工作台打开" is
now fixed-session-only by definition — its semantics is the human takeover
entry (continue the conversation that the next fire resumes), which is
meaningless for one-shot ephemeral runs.

Verified: 6880 tests / 644 files green (3 new pins for the visibility rule),
build / typecheck / lint clean.

---

## v0.142.0 (2026-12-10)

### feat(jobs): config-driven scheduled jobs — jobs/ config source, WebUI management page, unattended-run semantics, result notifications, job_* tools

New capability surface for recurring unattended agent runs, replacing the bare
`agentRuntime.schedule` array (still executed read-only with a startup warning —
migrate entries into `~/.octopi/jobs/`).

**Data model** — declaration and projection deliberately split:
`~/.octopi/jobs/job-<id>.json` is the single source of truth (one file per job,
atomic temp+rename writes, hash optimistic lock, hand-written unknown keys
preserved on rewrite); `~/.octopi/jobs.db` holds run accounting only
(`job_runs`, `notification_reads`, fire state; sole writer `JobService`).
`createdBy` records provenance (`user` vs `agent:<id>`).

**Execution** — fires are accounted before dispatch (at-most-once); `onOverlap`
is `skip` by decision: slots missed while a run is in flight are recorded as one
aggregated `skipped` row and the timer re-arms on the next future slot — never
back-to-back catch-up. `runNow` acks immediately and settles in the background.
`accepted` is a distinct non-success state (trigger merged into an active run:
no success notification, no compaction). Timer arming is sliced at 2^31-1 ms
(`MAX_TIMEOUT_MS`) — Node silently clamps longer delays to 1 ms, which turned
>24.85-day schedules into runaway firing loops. After N consecutive failures
(default 3) a job auto-pauses with an explicit `autoPaused` marker.

**Unattended semantics** — scheduled runs never block on humans: `ask_user` is
refused fail-loud and effect confirmation gates fail fast (both are deadlocks
when nobody is watching). `fire()` never rejects by contract — quick-ack callers
drop the settle promise, and an internal failure becomes a persisted `failed`
row rather than an unhandled rejection.

**Fixed sessions** — one persistent session per job, bound with ownership checks
(`session_binding_forbidden` for another agent's session); after each
**successful** run the session is compacted (failed runs keep their context; a
pending compaction never blocks the next fire). Result summaries are bounded to
the current run via the trigger marker, so fixed-session history is never
leaked into notifications.

**Notifications** — the notification center is a derived view of `job_runs` (no
second source of truth; terminal states only) plus per-run read state; the
top-bar bell hides entirely when empty. Optional IM push (brief/full templates;
truncation is annotated, never silent) enumerates registered channels
automatically (`getChannelStatuses()` minus built-ins — new channel plugins
appear with zero changes), retries once, and records `notifyError` without
affecting the run. Notification channel/target are human-configured: the
`job_*` write tools reject them (prompt-injection exfiltration surface).

**WebUI** — new "定时任务" page (top bar, between Playground and Knowledge):
job list, detail with run history (expandable session transcripts), live
cron/interval preview backed by core `parseCron`/`nextFireTime` (no copied
schedule math), and a form that preserves fixed-session bindings and `every`
shapes on edit. Job execution sessions are hidden from the workspace history
(`jobOrigin` projection, mirroring `spawnBy`).

**job_* tools** — `job_list/get/create/update/run_now`, guarded: agents manage
only their own jobs (cross-agent access is `job_forbidden`), creation stamps
`createdBy: agent:<id>`, and schedule validation is shared with the service
(≥5-minute minimum interval, `* * * * *` rejected). The tools ride a
`job_tool_call`/`jobToolResult` notify/control pair so the gateway `JobService`
stays the single writer.

**Security** — jobs/notifications REST sits behind the A2 host gate (host-mode
agents require an authenticated console; list/notifications are implicitly
filtered without identity), same judgment source as the sessions surface
(`getAgentEffectiveMode`).

Public docs: `docs/jobs.md` / `docs/jobs.zh.md`. Design record: `arch/jobs.md`
(internal).

Verification: 6877 tests / 644 files green (43 new behavior tests covering fire
accounting, overlap-skip, sliced arming, overrun aggregation, catch-up, hot
re-arm, hash conflict, auto-pause, tool guards, unattended refuse, notification
derivation, form round-trip fidelity), `npm run typecheck` / `npm run lint` /
`npm run build` clean, `arch/check-sync.sh` green. An independent review of the
full diff (1 P0 + 3 P1 + 13 P2 + 3 P3 findings) was verified against the code
and fixed before landing; known debt: client/server schedule-validation
duplication (UI samples 3 fires vs server 6) and gateway-level e2e coverage for
the host gate and fixed-session ownership.

---

## Index


| Segment | Location |
|---------|----------|
| v0.142 | this file (current) |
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
