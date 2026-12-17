# Changelog

Entries of the **current minor** only; every completed minor segment is archived under
[`changelog/`](./changelog/) (see the index at the end). New entries are prepended at the top
of the entry section — write rules live in `AGENTS.md` → Changelog Discipline.

---

## v0.155.3 (2026-12-17)

### Fixed

- **Service settings connection test no longer reports a false "rejected (HTTP 200)"**:
  `ServiceSettingsPanel` probed the HTTP adapter's public `/health` liveness probe
  (`{status:'ok',adapter:'http',…}`, no `ok`/`data` fields) while checking `res.ok && body.ok`,
  so the check could never succeed against a healthy gateway and always showed the API-Key
  error copy. The probe now targets the authenticated Web API endpoint `/api/v1/health`
  (`{ok:true,data:{agents:[…]}}`), with `ServiceSettingsPanel.test.tsx` covering the
  `/api/v1/health` request, the `ok` success path, 401 rejection, and network failure.

## v0.155.2 (2026-12-17)

### Fixed

- **Trait-addressed delegation no longer fails at execution**: `DelegateService.dispatch()`
  resolved a `trait` target to a concrete agent but built `DelegateRequest.to` from the raw
  target, leaving `to.agentId` empty; the child executor only reads `to.agentId` and returned
  `delegate_request: unresolved target agentId` immediately. The request now carries the
  resolved `agentId` (the original `trait` is preserved as the addressing source). Covered by
  a regression assertion in `tests/harness/delegation.test.ts`; delegation tests pass (104/104).

## v0.155.1 (2026-12-17)

### Added

- **`octopi doctor` ARC008: sealed-id collision detection and `--fix`**: reports live
  sessions sharing a session id with a sealed archive row (the legacy deadlock form,
  liveness checked against both the meta index and on-disk session files) and resolves
  each seal group by backing up **every** bundle in the group to `archives/backup/` before
  purging the group (purge is group-wide — non-colliding siblings are never destroyed
  unbacked). Groups with unsettled members are skipped with a warning (reconcile first);
  each group is fixed independently so one failure cannot abort the run.

## v0.155.0 (2026-12-17)

### Fixed

- **Session ids are never reused after sealing (fixes the delete/archive/restore
  deadlock)**: channel keys are deterministic, so deleting a session and receiving the next
  message from the same peer resurrected a new session under the same id, which collided
  with its own trash row — `entry_exists` on delete/archive, `session_id_conflict` on
  restore, permanently wedged. Admission now separates the conversation key from the
  session instance (`gateway/session-instance.ts`): a live instance continues under its id,
  and once the key is sealed the next free `键#N` instance is allocated (sealed ids are
  never reused). Explicit ids are never renumbered and are refused when sealed, being
  deleted, or using the reserved `#N` suffix form (`session_id_reserved`). Liveness
  accounting covers file-backed sessions (crash windows with data files but no index
  entry), so such ids are never re-allocated over.
- **Deletion admission mutex (narrows OP-WEB-3)**: sealing marks its group in a refcounted
  `deletingSessions` set (concurrent deletes do not unlock early), admission routes around
  deleting ids, dispatch re-checks right before the run starts, and a post-seal re-check
  removes stray late write-backs. The residual window is documented in
  `arch/open-problems.md` (root fix pending distributed run leases).
- **`purge` keeps hot-store remnants when a live session shares the id**: purging a sealed
  row whose id has been resurrected no longer deletes the live session's events log,
  attachments dir and wire dumps (loud warning instead).
- **`entry_exists` / `session_id_conflict` errors point at the remedy** (restore, purge, or
  `octopi doctor --fix`); InMemory store `list()` projection tolerates partial rows.

## v0.154.4 (2026-12-17)

### Added

- **Server-side diagnostic ids for web API errors (closes OP-WEB-6)**: every `ok:false`
  error payload now carries a `diagnosticId` minted at the single `json()` response point
  and logged as `[WebAPI] <method> <path> -> <status> diag=<id> …` (path only — query
  strings never logged; error text truncated). The SDK forwards the id through the
  string-only error channel (`诊断 ID：xxx` convention, same as the conversation adapter,
  which now also stamps it onto the assistant item error and logs it). The web UI no longer
  mints random ids at render time: `diagnosticIdFor()` extracts the logged id (falling back
  to a stable text hash), so the error card, the system notice and the gateway log always
  show the same id; user-action cards display it too when the write side issued one.

## v0.154.3 (2026-12-17)

### Fixed

- **`frozen-skill-index` dir naming now matches the seal relocation manifest**: the frozen
  skill index store wrote `<sessionsDir>/<raw sessionId>/frozen-skill-index.json` while the
  store/seal relocation manifest looks up `toSessionFileName(sessionId)` — ids containing
  `:`/`@` (channel sessions) diverged and the file survived deletion/sealing as hot-store
  residue. The store now derives its path through `toSessionFileName` (single naming source
  per `session-filename.ts` contract); regression test covers colon-bearing ids.

## v0.154.2 (2026-12-17)

### Added

- **`list_endpoints` tool (messaging tool family gap)**: `send_message` endpoint ids were
  undiscoverable (the tool knows the id shape but not which endpoints exist) — adds a
  zero-argument read-only discovery surface `list_endpoints()` → `{ endpoints, total, errors }`.
  The view carries `id/name/channel/enabled/pairing.state/replyPolicy/acceptReplyFrom/
  sendable(+reason)`; **target and other PII are never included** (same red line as the
  `send_message` return surface); the list is scoped by the calling session's tenant
  (`tenantGateAllows` shared gate, same policy as `read_replies`); `sendable` mirrors the
  guard rails' static eligibility **and the send tenant-gate predicate** (channel anchor,
  single-sourced with `sendViaEndpoint`) so the discovery surface never reports a sendable
  endpoint the send gate would refuse. Rate limits stay dynamic and are not pre-judged here.
  Wiring is isomorphic with `send_message`/`read_replies` (action word + `MessageToolDeps.
  listEndpoints` facade + gateway executor; redaction reuses the `projectEndpointSummary`
  single-source projection). The `run-protocol` hand-copied action mirror is collapsed onto
  `MessageToolAction` (adding a word no longer touches two places).

### Fixed

- **Independent review disposition (2H/2M/4L)**: H1 — the calling tenant was read from the
  `meta.tenantId` legacy projection (absent outside JSONL index rows → silent `default`
  fallback misplaced cross-tenant visibility) and session-read failures fell open; both
  `list_endpoints` and `read_replies` now resolve the tenant from the authoritative top-level
  `SessionData.tenantId` through one helper and fail loud on read errors. H2 — the tenant pin
  was green by coincidence (the mis-read made both sides `default`); rewritten with true
  same-tenant rows and the default-owned row asserted invisible. M1 — corrupt-file errors no
  longer leak absolute paths or validator-interpolated values (basename + fixed wording,
  attributed to the default owner and tenant-gated like any row). M2 — `sendable` now shares
  the send gate's channel-anchor predicate (`tenantMaySendViaChannel` single source).
  L1 — non-object args to the zero-arg surface are refused; L2/L4 — comment drift fixed,
  a tautological assertion removed, handler-bridge and error-visibility pins added.

---

## v0.154.1 (2026-12-17)

### Changed (BREAKING)

- **Legacy `agentRuntime.schedule` compat layer deleted** (owner decision "可删", deprecated-path
  closure): the schema key `agentRuntime.schedule` and the gateway compat loading branch
  (read-only execution + startup warning) are fully removed — **old config no longer executes**.
  Leftovers in `octopi.json` fall under the unknown-config-key policy (startup warns, does not
  block, never rewrites the user's file); recreate those jobs as `~/.octopi/jobs/` files via the
  WebUI "定时任务" page. The `ScheduleSource` component itself is kept (public generic
  TriggerSource on the export surface); only its config-driven mount entry is removed. Docs
  synced: `arch/jobs.md` §2.4, `docs/jobs.md`/`docs/jobs.zh.md` Migration sections (both languages).

### Docs

- **Changelog language + archive housekeeping** (owner directive): entries from v0.147.1 onward
  translated to English (v0.147.0 and earlier were already English); completed minor segments
  v0.146–v0.153 archived to `changelog/` per Changelog Discipline. The version label initially
  bumped to 0.155.0 for the compat-layer removal is corrected to 0.154.1 (patch) — a compat-layer
  deletion is not a new capability surface and does not open a new minor segment.

---

## v0.154.0 (2026-12-17)

### Changed (BREAKING)

- **Transitional compat deleted** (owner decision: "no transitional compat, don't leave traps for
  future development"): `JobNotifySpec` collapses to the single shape
  `{ instances?: string[]; template }` — the old `{channel,target}`, singular `instance`, and the
  `none` magic value are all **explicitly rejected at the validation layer** (`notify.* is removed`;
  historical job files should migrate to instances; existing ones already migrated once).
  `isLegacyNotify`/`resolveJobNotifyRoute` (the singular compat surface) are deleted; task
  notifications **always go through the single `sendViaEndpoint` send chain** (the direct adapter
  bypass is deleted — guard rails + tenant gate + outbound records; the historical "send history
  silently missing rows" gap closes with the removal); the WebUI `notifyLegacy` round-trip and
  legacy hints are deleted; the `job_create`/`job_update` tool schemas no longer declare a notify
  parameter (human-binding gate: an agent must not pick notification endpoints on a human's behalf).

### Added

- **Explicit ownership input on job create** (multi-tenancy §3 write surface landed):
  `tenantId`/`ownerUserId` are written into the job file at creation (previously registry.create
  dropped them and always defaulted) — REST `JobInputDto` carries them explicitly, agent tool
  creates take the actor's attribution via the bridge (gateway fills from `AgentDefinition.tenantId`,
  unresolvable agent = fail-loud), WebUI host-side = DEFAULT (host-asset semantics). **Ownership is
  fixed at creation and immutable** (update/tool surfaces symmetric with UPDATABLE_FIELDS).

### Fixed

- The endpoint-deletion reference check now matches `notify.instances` (review H1: the old-key
  check had silently let `endpoint_in_use` pass); the Jobs detail page renders notifications from
  instances (review M3: regression where single-shape jobs always showed "no notification");
  non-object `notify` input fails loud (review L3); the error-code mapping drops the
  `notify_target_missing` leftover; DTO/WebUI legacy fields and magic values deleted.
- Review del-1636104b (2H/6M/4L) fully dispositioned; registered gaps: `sendJobNotification`
  gateway-chain test coverage, `ownerUserId` has no agent-side source (AgentDefinition only has
  tenantId).

---

## Index

| Segment | Location |
|---------|----------|
| v0.154 | this file (current) |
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
