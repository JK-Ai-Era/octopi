# Changelog

Entries of the **current minor** only; every completed minor segment is archived under
[`changelog/`](./changelog/) (see the index at the end). New entries are prepended at the top
of the entry section — write rules live in `AGENTS.md` → Changelog Discipline.

---

## v0.141.0 (2026-12-09)

### Govern semantic conflict sweep (OP-2 three-way verdict) + OP-9 governance hygiene

The memory deduplication problem ("purpose 规范" living as 5-7 near-duplicate
propositions) now has a structural cure: `memory.steward.govern` gained a
semantic conflict sweep — embedding funnel → batched LLM adjudication
(duplicate / contradiction / ok) → disposition. **dryRun-first**: the sweep
ships reporting-only (`semanticSweep.dryRun` defaults `true`); real deletion
opens only after manual spot-check of verdict quality.

- **Duplicate** → LLM merges a canonical proposition; a **new canonical entry**
  carries it and the whole cluster (connected components, same type only)
  supersedes to it (`deletedMeta.winnerId`). No in-place content overwrite:
  provenance survives in the soft-deleted rows, embeddings stay clean, shadow
  rows never become merge targets.
- **Contradiction** → strong-channel opposition auto-supersedes (mirrors the
  write-path correction rule; dual-strong = newest wins); weak-channel pairs
  derate (×0.8, first marking only — idempotent across runs) and coexist with
  bidirectional `conflictWith` marks awaiting human adjudication.
- **Verdict binding (review B1)**: adjudications must cover exactly the sent
  batch — forged/out-of-batch pairIds (`stray_verdict`) or missing pairs
  (`incomplete_verdicts`) fail loudly; the plan layer only sees batch
  endpoints. Mis-merges are irreversible; `宁可 ok 不可错杀` is enforced in
  code, not just in the prompt.
- **Exposure ①②**: `conflictWith` flows through `memory_search` results and
  MemoryLayer injection (`⚠ 冲突待裁决`) so agents can surface conflicts in
  conversation (ask_user) and the govern report/telemetry carries a full
  `conflictSweep` section. ③ (WebUI panel) deferred.
- **Protection & scope**: sweep dispositions only touch active, unprotected
  entries (`isProtected` single-source); shadow entries are never merge
  targets. Already-marked pairs are not re-sent (starvation + double-derate
  both gone). Vector-dimension mismatches skip instead of throwing; any
  unexpected exception degrades to `sweep_exception` without swallowing the
  deterministic governance report.
- **OP-9 warn tier**: the capacity `warn` level now actually tightens birth
  admission (MDL votes 2→3) via a single-source `mdlMinFor` shared by the gate
  **and** the birth-candidate promotion threshold (a promotion-side hardcode
  was the bypass). `warnNodes`/`warnEdges` are real config fields
  (schema+wire), and `stats().capacityLevel` is the single source both the
  birth gate and the consolidate report read (no second threshold set).
- **OP-9 anchor:missing GC (conservative subset)**: concepts whose support
  propositions have all vanished are garbage-collected; partially dangling
  `memory_ids` are trimmed (support counts stop lying). Soft-deleted
  propositions still count as support (supersede chains don't kill concepts).
  The full spec chain (source unload → anchor marking) is honestly recorded
  as not implemented in consolidate's SKIPPED_STEPS/SUBSYSTEM.md.
- Review findings B1/M1-M10 fixed (incl. M1: hybrid retrieval projection was
  silently dropping `conflict_with`, rendering exposure dead on the sqlite
  path); minors 1-4/6/8-10 fixed; 5/7 parked in the ledger. Tests: 26 new
  cases incl. handler-level integration (dryRun default, verdict binding,
  degradation), sqlite exposure surface, idempotent derating, and the real
  candidate-promotion branch.



---

## v0.140.0 (2026-12-09)

### Semantic scenario matching for Wisdom injection (OP-5) + attribution record-based routing

Wisdom scenario matching was literal segmentation only (substring + 2-gram
overlap), so synonym rewrites never matched (`scenarioMatchDetail`). Now
it is "literal full-hit bypass + semantic adjudication" (the OP-RECALL-1
shape), with LLM never on the per-turn path:

- **Semantic matcher** (`createEmbeddingScenarioMatcher`): batched
  embedding (a per-entry serial loop would degrade into N×timeout on a
  failing endpoint), entry-vector cache keyed on (id, scenario) with
  overwrite semantics, query single-slot cache, empty vectors never cached,
  batch failure degrades to the literal path with a `failureCount`
  observable for threshold calibration.
- **Verdict matrix**: literal ≥3-char full hit bypasses semantic judgment
  (strong evidence stands); weak/no literal falls through to semantic
  (≥ 0.40 match, ≥ 0.60 = trial semantic admission ticket); `antiScenarios`
  exclusion stays literal-conservative (semantic similarity ≠ applicability);
  sub-threshold semantic scores never inflate the score on any path.
- **Record-based attribution routing (review F1)**: semantic hits are
  carried with the pick → layer manifest → runner → attribution window
  (`semanticHitIds`, persisted). The attribution router treats recorded
  semantic hits as scenario-mandatory — recomputation was unsound (vector
  state is not deterministically replayable) and, worse, silently demoted
  semantic hits to the global 2-slot sample pool whose windows then close
  forever, feeding the 30-day `zero_apply_floor` retirement. The learning
  loop is now closed end to end.
- **`[试用]` marker follows entry status**, not the landing bucket (a
  semantic ticket can land a trial entry in the scenario bucket; the
  unverified-hypothesis marker must travel with it).
- **Config surface** (no hardcoded tunables): `wisdom.injection.
  semanticMatchThreshold` / `semanticFullHitThreshold` (defaults 0.40/0.60
  — conservative seeds pending real-corpus calibration; observation surface
  = inject telemetry `semantic_hits` + matcher `failureCount`).
- Shared collection helper `collectSemanticScores` (single usable-status
  filter for both stores; review F8). Tests: 12 cases incl. store-level
  provider wiring, cache invalidation, poison-vector non-caching, and the
  record-based attribution round trip.



---

## v0.139.0 (2026-12-09)

### Concept name_key normalization + name/description re-embedding + alias index (OP-9R 9R-a)

The semantic-pipeline foundation for memory/cognition dedup and recall:

- **`concepts.name_key` materialized column**: normalization goes through the
  JS single source of truth (`normName`), root-fixing the dual-scheme misses
  where SQLite `LOWER()` (ASCII-only folding) disagreed with JS `toLowerCase`
  (Unicode-aware) — `CAFÉ`/`café` variants now resolve to one concept.
  Legacy rows are backfilled idempotently on open.
- **name + description re-embedding**: the write side embeds
  `conceptEmbeddingText(name, description)` (was name-only — short-name
  vectors were coarse: query→name pairs only scored 0.41–0.59). A new
  `embedding_version` column marks the format; description changes invalidate
  the vector on the spot (version → 0, with or without a provider), and the
  consolidate tick back-fills legacy rows 50/tick (re-entrant, failed entries
  rotate to the queue tail so poison rows cannot block the head; batch
  failure degrades explicitly instead of interrupting the tick).
- **`concept_alias_keys` materialized index** (source of truth remains the
  `concepts.aliases` column): cross-name merge/adjudication aliases are
  queryable via `findByAliasKey`, mounted via `attachAlias` — honoring the
  2026-11-19 decision that cross-name candidates never auto-merge and aliases
  are only attached after adjudication. All alias write points
  (resolveMerge / admit / birth-candidate clearing) sync the index in the
  same transaction; deleted concepts drop their alias rows (no orphans);
  corrupt alias JSON fails loud instead of silently overwriting.
- **API note**: `ConceptGraphStore` gains three methods
  (`attachAlias` / `findByAliasKey` / `reembedLegacyConcepts`) — a
  type-level breaking change for external implementors of this exported
  interface (both in-tree implementations updated).
- **Transition window (registered)**: until the legacy re-embed pass finishes
  (≈5 days at current corpus size, up to ≈200 days at capacity ceiling),
  old name-only and new vectors share the KNN space and near-neighbor
  quality is degraded; the `candidateBandHi`/`mergeThreshold` calibration
  predates this change and will be re-measured after the pass completes.
- Tests: 13 cases (legacy-schema ALTER migration, Unicode-folding merge,
  alias mount/query/merge-sync, single-row re-embed, corrupt-JSON fail-loud,
  poison-entry rotation, embedBatch throw path); review findings F1–F11
  fixed or explicitly registered before landing.



---

## v0.138.11 (2026-12-09)

### PulseScheduler persistent phase + overdue catch-up (OP-9R 9R-b)

Pulse ticks were driven by in-process `setInterval`, so any `intervalMs`
longer than the gateway's uptime starved structurally — every restart reset
the phase and the tick never came (the `runOnStart` first hop of v0.118.33
was only a stopgap). This lands the root fix:

- **Persistent phase**: each pulse key's `lastFireAt` is kept in
  `OCTOPI_HOME/pulse-phase.json` via the new `PulsePhaseStore` port
  (`JsonPulsePhaseStore`: atomic tmp+rename; corrupt file = loud warn +
  empty table). An **arm-time anchor** is recorded on first sight, so keys
  that have never fired still carry a phase — cold keys survive restart
  loops too.
- **Overdue catch-up**: on first sight of a key, an overdue phase
  (`now − last ≥ intervalMs`) fires exactly one catch-up hop and the timer
  re-arms from there. `PulseSpec.catchUp` (`'skip' | 'fire_once'`, value
  domain aligned with `ScheduleCatchUp`) defaults to `fire_once` — pulses
  are idempotent governance ticks, so catching up is safe; session
  schedules keep their `skip` default to avoid surprising user tasks. No
  producer sets `catchUp` yet, so all existing pulses run the default.
  `runOnStart` keys keep first-hop semantics (at most one hop per key at
  startup, no double fire).
- **Fire accounting on dispatch** (success and failure alike): a failing
  tick must not re-arm an immediate catch-up retry loop; the debt is left
  for the next period. `stop()` keeps the phase (shutdown-restart continuity).
- **Grace-pruned phase**: `pulseInventory` reports an unreachable instance
  as a plain absence (`Promise.allSettled` skips it), so a single absence
  is *not* an unsubscribe — phase entries are dropped only after 3
  consecutive resync absences (also prunes orphans left by offline
  removals). Subsystem `config.yaml` comments updated to match (the
  "no catch-up / timers reset on restart" notes were stale).
- Tests: 11 new cases (cold-key catch-up across restart, absence grace,
  skip/`runOnStart` merge, failed-fire accounting, store failure
  degradation, catch-up normalization); `tests/bootstrap-replicas.test.ts`
  now isolates `OCTOPI_HOME` (it previously wrote state files into the
  developer's real home).

Also riding in this working batch (not part of the scheduler fix): the
internal `arch/open-problems.md` ledger review pass (internal handoff
ledger, not tracked in git) — OP-6 archived (decay type curves landed;
continuous model / lazy decay parked behind real demand), decisions
recorded for OP-2 / OP-5 / OP-9 / OP-9R / OP-10, and 9R-b marked landed
above (its `trigger.source` side-item is explicitly parked: the audit
write point could not be located and is not being changed blind).



### Stream guard: pseudo tool_call interception against gateway stream pollution

Frame-level forensics (2026-12 incident) pinned the root cause outside the
engine: xiaomimimo (token-plan-cn / api) and volcengine ark gateways run a
tool-call extractor over the whole output stream (including thinking) and
divert tool-call-shaped text into fake `tool_use` blocks — names taken from
quoted text (registered `file_edit` yielded name=`edit`), thinking text
hollowed out, prose torn into fragments. deepseek gateways are clean
(0/15 probes + 0/5295 historical calls). This lands the engine-side defense.

- **`stream-guard.ts`** (single judgment implementation, shared by all
  provider parse paths): fake-block criteria — name not in the request's
  registered tool list (ground truth; fail-closed with no `tools`), fragment
  shape (newlines/braces/quotes/CJK), >64 chars (protocol cap), empty id
  (Anthropic only; OpenAI-compat tolerates missing ids), non-JSON args
  (skipped for half-assembled flushes). Interception never dispatches;
  the fragment is restored as text (lossy — documented) with immediate
  `console.warn` per hit (never silent) and `ProviderStreamDiag.seamHits`
  for wire-dump error capture.
- **Provenance-aware restore**: fragments torn out of `thinking` are restored
  into the `reasoning` channel (thinking never leaks into content); prose
  fragments restore into content.
- **finishReason normalization**: when all tool_calls are intercepted,
  `finishReason` collapses `tool_calls` → `stop` (stays consistent with
  dispatched toolCalls) — stream and chat paths alike.
- **Chat path guarded too** (`guardChatToolCalls`): `empty_stream` fallback
  and direct `chat()` consumers can no longer bypass the guard.
- **Concurrency-safe**: guard state is per-stream local (provider instances
  are registry singletons shared across concurrent runs).
- Tests: 27 cases in `tests/stream-guard.test.ts` — incident-frame replays
  (xiaomi thinking-tear, ark fragment spray, deepseek clean control),
  criteria units, boundary cases (64-char names, id-less calls, partial-args
  flush, parallel streams, chat interception, observability).
---

## Index


| Segment | Location |
|---------|----------|
| v0.141 | this file (current) |
| v0.138 | [changelog/v0.138.md](./changelog/v0.138.md) |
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
