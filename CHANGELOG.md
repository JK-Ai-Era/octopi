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

## v0.138.9 (2026-12-08)

### Cognition seed quality: needle grading + latin-run recovery (OP-RECALL-3 R5)

The concept block was observed flooding with loosely related cards ("op" ⊂
"octopi" pulled in every description mentioning octopi) while true questions
with mixed-script tokens recalled nothing.

- **description needle grading**: pure-latin seeds need **≥3 chars** to match
  descriptions (`op`/`to`-class 2-char attractors are dead); CJK seeds keep
  ≥2 (two Chinese characters are a word). name/alias exact-includes-reverse
  semantics unchanged. Trade-off (deliberate, for the record): 2-char tech
  abbreviations (`ai`/`db`/`ui`/`js`/`io`) no longer match descriptions —
  they remain reachable via name/alias/reverse; 3-char substrings (`oct` ⊂
  "octopi") still match (threshold shift, not word-boundary — residue tracked
  in the spec pending R6 data).
- **adhered-token latin-run recovery**: `cognition层和`-class mixed tokens now
  yield their latin runs (`cognition`) as extra seeds — the adhered whole
  token matched nothing, zero-recalling real questions. Latin runs ≥3 only,
  appended after primary seeds with an independent cap; **zero CJK fragments**
  added (cross-word CJK fragments never enter the seed table — narrowed from
  the first cut after review M1). Additive recall only.
- **Activation margin/tau calibration deliberately NOT shipped**: F1
  principle — R6 telemetry has not accumulated yet (daemon restart pending);
  a margin is suppressive tuning with an unmeasured value. Recorded in the
  spec as the remaining calibration item.
- 12 new tests: attractor bad case ("op 是什么" recalls nothing),
  missed-recall good cases (adhered query + direct concept name), name/alias
  semantics pins, latin-only split (incl. minTokenLength=1 no-single-char),
  sub-seed cap/dedup. Note: `cognition.seeds` telemetry now counts adhered
  sub-seeds (cap 2×maxSeeds+1) — pre/post-R5 telemetry must not be mixed.

Verified: 6706 passed / 9 skipped, lint + typecheck + build green.
Independent review (del-7a71d5fa) resolved: M1 split narrowed to latin-only
(option (a), spec synced), m1/m2 comment accuracy, m3 dead fixture + cap
pins, m4 honest test naming + residue recorded, m5 this bump + entry;
n1/n2/n4 refactors, n3/n5 recorded.

## v0.138.8 (2026-12-07)

### Wisdom pick semantics: core admission, exposure ≠ use, live trial rotation (OP-RECALL-3 R2–R4)

The user-facing complaint ("the wisdom block injects almost all useless
content") traced to three mechanisms, fixed here together with a design hole
the fix uncovered.

- **R2 core admission tightened**: core = `factory` origin only. The old
  "strengthened / ≥2 problemTypes ⇒ always-on core" clause let scenario-bound
  stances (each declaring its own 不适用 bounds) hard-inject every turn
  regardless of the task. Scenario-bucket entry is now the on-demand path;
  core also respects anti-scenario exclusion. (A "strengthened && no
  scenario binding = universal" branch was removed as unreachable — the admit
  gate rejects empty problemTypes for every entry.)
- **R3 exposure ≠ use** (aligned with Memory L0): `WisdomStore.touchApplied`
  and the `WisdomLayer.onInjected` option are **removed** (API change) —
  injection no longer books `applied`. The old loop let always-on core
  entries accumulate 1200+ fake "uses" that fed `wisdomUtility`'s
  rich-get-richer. Policy now reads **`used = assisted + contested`**
  (judge-side evidence only; the judge vocabulary has no `applied` verdict,
  and historical `applied` values are exposure pollution — excluded from
  every threshold, no data migration needed). `contestRate` = judged failure
  rate `contested/(assisted+contested)`. Zero-apply decay anchors on
  `lastOutcomeAt`. `wisdomUtility` counts successful use (`assisted`) only —
  repeatedly-failed entries no longer outrank fresh ones in capacity eviction.
- **R4 trial rotation revived**: the rotation queue was static (sort key
  `applied asc` never moved). Now: **weak-match ride** (rotation pool requires
  `match > 0` — fully unrelated turns carry zero signal and pure noise),
  **exposure-asc ordering** (`wisdom_exposure` selection counter; counts every
  pick incl. budget-truncated ones so the queue cannot jam at a permanently
  truncated head), `trialMaxItems` default 2→1.
- Tests: new distinguishing fixtures that fail under the old semantics
  (assisted-only promotion, judged-rate denominator, legacy-applied zero-apply,
  utility value counting, full-truncation queue progression) plus rewritten
  rotation/admission cases. Public layer contracts updated in both languages.
- Open points recorded in the spec: sleeping strengthened entries retain
  their retirement exemptions while now being on-demand (capacity pressure —
  needs its own governance design); `contested_repair` was already
  unreachable (contested entries are never injected) — both tracked, not
  silently accepted.

Verified: 6694 passed / 9 skipped, lint + typecheck + build green.
Independent review (del-bd863d7a) findings resolved: M1 unreachable branch,
M2 judged-only usage, M3 truncation-proof rotation; m1 anti-respecting core,
m2 stale docs/comments (incl. bilingual contracts), m3 distinguishing tests,
m5 this version bump + entry; n1–n3 cleaned.

## v0.138.7 (2026-12-07)

### Snapshot query freshness contract (OP-RECALL-3 R1)

Production forensics showed delivered snapshots recalling on **earlier turns'**
utterances (one turn recalled on a 26-turn-old question; the next on the
previous turn's). The runner's own message view is fresh — the drift lives in
the message-view plumbing (compaction retention / delivery paths, parked).
This batch makes the recall query immune to any message-view drift at the
contract level, and makes the query actually used observable.

- **Trigger precedence**: the runner passes the current turn's utterance
  explicitly (`SystemPromptAssembleInput.query`); a non-thin trigger wins over
  message-derived queries (messages become the fallback, not the source).
  Thin acks keep the existing fallback semantics (earlier intents +
  `topicHints`). Precedence, normalization and labeling live in one place
  (`extractLayerQueryWithSource`; `extractLayerQuery` delegates).
- **Normalization is shared with the message path** (review M1): envelope
  extraction (`<user_message>`) + trim + the 600-char excerpt cap — the layer
  query is a retrieval excerpt, never full text (long pastes cannot inflate
  retrieval or observability payloads).
- **Assembly log**: `manifest.query` / `manifest.querySource`
  (`trigger` / `messages` / `fallback` / `topicHints` / `thin` / `empty`)
  — single source for the wisdom attribution window and the
  `context.layers.assembled` event; the event is now archived into
  `<sid>.events.jsonl` (flattened to the run-timeline row shape) with layer
  `content` **and `preview`** stripped — layer excerpts are never persisted
  (privacy decision). Future t27-class anomalies are now diagnosable
  post-hoc from the archive.
- 13 new tests: source labeling, trigger precedence incl. the two observed
  regression shapes (missing current message; stale previous-turn message),
  zero-change parity with `extractLayerQuery`, 600-char cap, no task-hint
  contamination of independent questions, degenerate thin labeling.
- Public docs updated in both languages (`docs/context-layer-contracts.md`
  + `.zh.md`): manifest fields + archive posture.

Independent review (del-5f7c17ab) findings resolved: M1 normalization/cap
(single-sourced), M2 archive row flattened, M3 preview stripped from the
archive, M4 barrel exports, M5 `thin` source added, M6 test gaps closed;
N1–N3 comment/shape fixes. Verified: 6691 passed / 9 skipped,
lint + typecheck + build green.

## v0.138.6 (2026-12-07)

### Recall inject telemetry first (OP-RECALL-3 R6)

Data plane for the recall-quality program (query freshness + wisdom/cognition
inject quality, `arch/recall-inject-quality.md`): before any tuning constant is
changed (R2–R5), the injection surface becomes measurable. Counts only — no
text is persisted (no privacy surface, no TTL needed).

- **Tables** (`agent.db`): `layer_inject_stats` (per-layer counters) and
  `wisdom_exposure` (per-entry exposure; the future R4 trial-rotation data
  source — exposure ≠ use, `applied` stays owned by the outcome loop).
- **Counting semantics** (corrected by independent review):
  `kept_core/scenario/trial` count **fully rendered** entries (same wording as
  sources/applied); exposure counts **on-screen** entries (half-truncated
  bullets count too — otherwise R4's exposure-asc rotation would keep
  re-selecting half-shown entries); `partial` = half-shown but not fully kept;
  `dropped` = not fully kept (includes partials); wisdom `empty` only counts
  "query present, zero picks" — empty queries count `query_empty` alone,
  matching the cognition layer so R1's empty-query signal is not cross-
  polluted. Cognition records `assembled` / `empty` / `query_empty` plus
  `seeds` / `seed_hit_nodes` / `activated_nodes` sums.
- **Reliability**: the `LayerInjectTelemetry` sink is wrapped at the layer
  boundary (a throwing sink can never take down layer content — the contract
  is now structural, not documentary); `AgentDatabase` reads surface
  `writeFailed` / `readFailed` (0 ≠ untested, same precedent as
  `recallGateStats`); assembler-level whole-layer rejections bump
  `rejected_by_assembler` so the "layer-kept vs delivered" divergence is
  visible when layerShares caps / snapshot budgets are configured.
- **Wiring**: `AgentBuilder.injectTelemetry` DI → `createDefaultSystemPromptAssembler`
  / `createDefaultLayers` → both layers; `wire-agent-builder` binds
  `AgentDatabase` (independent of wisdom/cognition enablement). No sink → no
  counting (InMemory/test paths untouched).
- 9 new tests (DB roundtrip, layer semantics incl. full-truncation, throwing-
  sink guard, factory wiring sentinel); no-telemetry paths are behavior-
  identical.

## v0.138.5 (2026-12-07)

### Recall fallback retrieval + gate telemetry (OP-RECALL-2 P2')

Completes the recall subject gate: when the L2 landscape gate judges a query
subjectless (flat + below the strong-hit waterline) and nothing was produced,
the injection path retries **once** with fallback material — up to 2 earlier
user intents plus `topicHints` (session task title / current step) — through
the same pipeline and the same gate. Nothing to fall back on, or still flat:
inject nothing (better empty than noisy).

- **Trigger is narrow by design**: gate actually dropped AND zero output.
  Floor-empty does NOT trigger (no verdict — prevents "a real new question
  that finds nothing gets task-topic material stuffed in"); anchor-exempt
  survivors do NOT trigger (an identifier hit means the query has a subject);
  fallback equal to / a subset of the primary query does NOT trigger (thin
  ack turns already carry the task hints — no pointless re-embed).
- `MemoryQuery.fallbackQuery` (optional) executes inside the store pipeline
  (scores/gate live there); `MemoryLayer` composes the material via
  `extractLayerFallbackQuery` (skips the current utterance, thin acks and
  engine carrier slots) and `topicHints` is threaded through layer assembly.
  Explicit `memory_search` is untouched — never gated, never retried.
- **Gate telemetry** (F1 waterline tuning data): `recall_gate_stats`
  monotonic counters per embedding signature (pass / drop / fallback_pass /
  fallback_drop; `pass` only when the gate actually evaluated — keyword
  degradation and floor-empty never count, 0 ≠ untested) read via
  `recallGateStats()` (now surfaces `readFailed` too), plus
  `landscape_drop` / `landscape_fallback_drop` top-1 samples in
  `recall_telemetry` (same 200-char / 1000-per-kind / 30-day posture). The
  memory-steward calibrate report now includes the gate counters.
- Dual-stage (vec→hybrid) verdict attribution: **any stage that actually
  dropped counts as dropped** (OR, not "last stage") — a real verdict must
  not be erased by a sparse second pool; the drop sample records the dropping
  stage's top-1. floor_pass / near-miss bookkeeping now excludes gate-dropped
  retrievals (flat-band tops must not pollute the calibration denominator).
- Review round (`del-46a1fa88`, 1 major + 6 minor + 8 nits): the OR semantics
  above were reconciled with the code comment and spec (the reviewer's
  "last-stage" alternative would silently lose the fallback recovery in the
  split-pool case); the rest of the findings were real and are fixed or
  documented as recorded trade-offs (`ctx.messages` stays strictly required —
  no `?? []` masking). Spec: `arch/recall-subject-gate.md` §8.
- Four production bad-case fixtures (end-to-end through MemoryLayer) assert
  no garbage injection with or without fallback material; §5.2 positives
  (incl. changelog/EPIPE questions) assert normal recall and no task-topic
  mixing on real questions.

Verified: tests/memory 440 green, full suite 6669 passed / 9 skipped,
lint/build green.

## v0.138.4 (2026-12-07)

### fix(memory): sqlite-vec KNN fast path never worked — vec0 has no UPSERT

Found while building the OP-RECALL-2 P2' dual-stage (vec→hybrid) fixture: the
fixture asserted a vec-stage landscape drop but got zero gate evaluations —
`vectorEngineActive` reported `sqlite-vec` while `memory_vec` stayed **empty**.

- `upsertMemoryVector` wrote with `ON CONFLICT … DO UPDATE`; sqlite-vec's vec0
  virtual table does not implement UPSERT, so **every** write threw
  `UPSERT not implemented for virtual table "memory_vec"` and was silently
  swallowed by the callers' try/catch. The KNN fast path has been dead since
  inception: all retrievals silently degraded to the JS-hybrid path despite
  the engine reporting sqlite-vec. (Consequence: the P1' F8.1 "sqlite-vec
  gate" test was a false green — it exercised hybrid.)
- Fix: DELETE + INSERT (the canonical vec0 idiom — vec0 has no UPDATE/UPSERT
  either). Not atomic; a mid-sequence failure can drop one projection row at
  worst (KNN then treats the table as sparse, hybrid backstops), never primary
  data in `memories`.
- **Behavior restore**: deployments configured with sqlite-vec now genuinely
  run the KNN-first path (designed behavior). The vec→hybrid second-judgment
  boundary (spec F5) becomes a live surface from this version on.
- Regression pin: `tests/memory/sqlite-vec-upsert.test.ts` (row lands on
  store, same-id rewrite keeps exactly one row, KNN retrieves it).

Verified: the regression pin reproduces the pre-fix failure (vec rows stay 0)
and passes post-fix; tests/memory 440 green, full suite 6669 green (numbers
measured on the combined tree with the P2' batch landing alongside).

## v0.138.3 (2026-12-07)

### Recall subject gate — L0 access discipline + L2 score-landscape gate (OP-RECALL-2 P1')

Production incident: subjectless utterances (instructions like "translate the
draft to Chinese", meta remarks like "it's already running 0.138.2") used as
the recall query produced **deterministically identical garbage injection**
across turns — generic-sentence embeddings cluster, the same-domain corpus
answers with a flat 0.5–0.7 band above any floor, and injection kept
refreshing the winners' decay (self-reinforcing "recitation set"). Spec:
`arch/recall-subject-gate.md`.

- **L0 — injection is not use**: the memory injection path retrieves with
  `updateAccess: false` — being displayed no longer bumps `access_count` /
  `last_accessed_at`, so decay stays honest and the self-reinforcement loop
  dies. Explicit `memory_search` still counts as use. Known lifecycle
  implication (spec §7): injection-only memories now decay and retire
  normally — earning promotion now requires real use.
- **L2 — score-landscape gate**: injection retrieves set `landscapeGate`;
  when the vector hits are **flat** (top1 − top5 < 0.1) **and** below the
  strong-hit waterline (top1 < 0.75) the vector tier is dropped — the query
  has no discriminative subject in this corpus. Flat ≠ irrelevant: an
  all-relevant flat set (same-topic multi-hits at high scores) is kept via
  the waterline. Anchor exact hits are **exempt without loss** (they stay in
  the vector tier — never demoted into the capped tier-2 channel). Explicit
  `memory_search` is **never gated** (better empty than noisy, one-way).
  Keyword-only stores are out of scope (no vector landscape to judge).
- The text-shape "subjectless" classifier was **rejected during
  implementation** and recorded as a negative constraint: script-run
  tokenization cannot see clause-internal subjects (it misfired on
  declaratives — caught by the wisdom layer regression), and marker rules
  would be the lexicon treadmill the spec forbids. Distribution beats
  lexicon.
- Review round (`del-e8d97d5b`): anchor exemption made lossless (was capped
  at 2 through tier-2), `floor_pass` now bumps only on retrieves that
  produced output on both vector paths, InMemory contract note added, and
  sqlite-vec / exemption / anti-misfire fixtures covered. The waterline
  constants are model-relative risk — registered as tuning knob #1 (gate
  telemetry in P2' is the calibration data).
- Known simplification: task-topic fallback re-query (session task as query
  corpus) and gate telemetry land in P2' per plan.

Verified: 15 new tests (landscape boundaries with float-safe edges,
flat-garbage drop vs explicit passthrough, same-topic keep, standout
placement, lossless anchor exemption, F3 truncation regression, second /
Chinese-declarative anti-misfire fixtures, sqlite-vec path gate, L0 dual-
field contract), `tests/memory` 404 green, full suite 6633 green,
lint/build green.

## v0.138.2 (2026-12-07)

### feat(memory): recall telemetry + steward calibration task (OP-RECALL-1 P3)

Closes the evidence loop of the recall relevance-gate batch:

- **near-miss sampling**: entries that fall in `[floor−δ, floor)` on vector
  retrieves are recorded as tuning samples (entry id, query truncated at 200
  chars, similarity, floor, signature; ≤5 per retrieve) — the OP-RECALL-1
  "near-miss" definition lands as local measurement data. Sampling only fires
  when the floor is > 0 (an explicit `minSimilarity: 0` browse has no
  meaningful band) and only for entries passing the same apply-filters as
  real candidates. δ = `memory.retrieval.nearMissDelta` (default 0.05; 0
  disables sampling).
- **`anchor_bypass` firings** are recorded per admit — admit ≠ delivered: a
  hit can still be cut by `limit`, and anchor identity is kept as a sha256
  prefix, never raw text — and retrieves that actually produce output bump a
  top-1 cosine histogram bucket (FP audit). The sample table rotates per kind
  (≤1000 rows + 30-day TTL); the histogram is a cumulative per-signature
  aggregate (no window). Both bounds are **module constants, not config**.
  Privacy posture: local `agent.db` only, never into Memory/Cognition, never
  outbound (same stance as the knowledge hit-log).
- **`memory.steward.calibrate` batch task**: daily pulse (runOnStart against
  restart starvation) that recomputes a stale floor for idle deployments —
  backstop to the retrieve-path lazy trigger and the retry surface after
  failures (not subject to the 10-minute lazy backoff) — and watches the
  near-miss rate (near-miss samples / retrieves with output): when it crosses
  `nearMissWarnRatio` (default 1.0) the task reports `floor_possibly_too_high`
  and recomputes early. v1 reports, it never auto-lowers the floor (spec
  §3.3). Stores without calibration capability (InMemory) skip silently.

Review round: the near-miss counter now feeds the report with the early-
recompute trigger (F1, the gate item), telemetry rows are honest about
admit-vs-delivered and module-constant bounds (F13/F15), histograms only bump
on retrieves with output and vec/hybrid paths can never double-record (F17),
and the handler duck-checks the full calibration surface (F11). Known
simplification: the "same-session explicit `memory_search` hit" join from the
OP definition is left to steward-side analysis — samples carry entry ids and
timestamps but v1 computes no cross-call correlation. Verified: 14 new tests
(sampling band + volume cap, histogram, bypass rows + boost-only, rotation cap
+ TTL, delta=0 / floor=0 off-switches, vec-path exactly-once, handler ratio/
early-recompute/kept-none/skip/fail-loud), `tests/memory` 388 green, full
suite 6617 green, lint/build green.

---

## v0.138.1 (2026-12-07)

### feat(memory): calibrate the recall relevance floor per deployment (OP-RECALL-1 P2)

The floor stops being a magic constant (`0.35`) and becomes a measured property
of the deployment (embedding model × corpus): a bundled irrelevant-question set
(~150 cross-domain trivia, EN/zh; replaceable via
`memory.retrieval.calibration.querySet`) is scored against the live corpus
(soft-deleted/shadow excluded, current vector-space signature) and the **P95 of
its per-question best scores** becomes the floor — noise that models like
`bge-small-en-v1.5` produce at 0.38–0.48 gets gated at the right height instead
of slipping through a constant that was tuned for someone else's geometry.

- **Resolution chain has one point**: explicit `query.minSimilarity` > explicit
  config `minSimilarity` > calibrated floor > `0.35` fallback. Explicit values
  are never overridden (including wrong ones).
- **Cost structure**: question embeddings are cached per vector-space signature
  (`recall_calibration_queries`), so corpus-growth recomputes are pure local dot
  products — zero embedding API calls; only a model change re-embeds the set.
  Records live in `recall_floor_calibration` (floor/p99/mean/quantile/corpus
  size) keyed by (signature, question-set version).
- **Triggers**: signature change, question-set change, calibration quantile
  change, corpus size ratio ≥ 1.5 (both directions), age ≥ 14d — lazy
  fire-and-forget on retrieve (retrieval never blocks on calibration, and a
  stale measured floor keeps being used rather than regressing to the constant);
  failures back off 10 min so an embedding outage can't re-hammer the question
  set per retrieve. Batch entry `computeRecallFloor()` is ready for the P3
  steward task.
- **Guards**: floor clamped [0.05, 0.95]; <30 samples or <20 live entries write
  no record (fallback stays; already-written floors survive corpus shrink —
  conservative direction). Calibration scans `memories.embedding` — the
  recallable population — not the possibly-sparse vec index, in keyset batches
  that yield the event loop; malformed/dimension-mismatched rows are skipped
  rather than failing the whole run.

Null-side only by design: it controls false positives; identifier recall is
P1's anchor bypass and explicit `memory_search` stays floor-free (known give-up:
paraphrase-class weak matches below the floor are unchanged vs before).
Config: `memory.retrieval.calibration.{enabled,quantile,minCorpusSize,
maxAgeDays,sizeChangeRatio,querySet}` — and the canonical template
(`octopi.example.json`) now **omits `minSimilarity`** on purpose: setting that
key pins the cosine floor verbatim and silently disables calibration.
Verified: 18 new tests (quantile / staleness / resolution chain / signature
isolation / in-flight merge / embed failure / lazy trigger + bge-like null-band
integration with deterministic probes), `tests/memory` 374 green, full suite
green, lint/build green.

---

## v0.138.0 (2026-12-07)

### feat(memory): anchor exact-hit bypass for identifier recall (OP-RECALL-1 P1)

First phase of the recall relevance-gate batch (`arch/recall-relevance-gate.md`).
Vector recall is weakest exactly on identifier tokens (paths / version strings /
error codes), where the fixed `0.35` floor drops true hits while unrelated text
on high-baseline embedding models sails past it. New `anchor-match.ts` gives the
`anchors` field a hard-match channel:

- Latin anchors match as whole-token sequences (`v1` never matches `v10`);
  tokens split at CJK/Latin boundaries, so `修复EPIPE错误` finds `EPIPE`. CJK
  anchors match as substrings (CJK has no word boundaries).
- Specificity gate keeps generic short anchors (`git`, `octopi`, `拍板`) out of
  the bypass — they keep flowing through embedding/keyword only.
- Semantics: identifier hits are **re-admitted below the floor** (cap 2/query,
  `memory.retrieval.anchorBypass.limit`), ranked strictly after floor-passing
  vector hits; hits that pass the floor get a small rank boost (default 0.05).
  This is a retrieval bypass, not keyword backfill — "better empty than noisy"
  stands and body-keyword overlap still dies below the floor. The scan is an
  independent SQL pass (not the 500-row recency-capped candidate pool), so old
  and not-yet-embedded entries are equally reachable.

Decision notes: (1) the approved design's specificity rules (digit/structural
char, ≥8 Latin, ≥3 CJK) exclude short error codes like `EPIPE`, while the phase
acceptance criterion names `EPIPE` explicitly — a fourth rule (≥4 uppercase run
anywhere in the anchor, mixed-script included) was added to satisfy the
contract; lowercase codes (`epipe`) stay out by design. (2) Explicit
`minSimilarity` is pinned to mean "the cosine floor verbatim" (calibration will
never override it); the bypass is an independent admission channel controlled
by `anchorBypass.*`. (3) The vec path hands back to the hybrid fallback when it
has no floor-passing hit, so anchor admits can never short-circuit sparse
vec-table rows. Config:
`memory.retrieval.anchorBypass.{enabled,limit,rankBoost}` (default on / 2 /
0.05; `limit: 0` disables re-admission only). Verified: 22 new tests (match
semantics + store integration incl. the sparse-vec fallback regression),
`tests/memory` 356 green, lint/build green.

### chore(release): open v0.138 minor — archive v0.137 segment

- **Minor bump 0.137.29 → 0.138.0**（五包 lockstep：octopi-agent 与
  @octopi-agent/{core,engine,gateway,webui}）。版本段位：召回相关性门控批次
  （P1→P3，`arch/recall-relevance-gate.md`）为一个功能批次，本条为该批首期
  content commit，开新 minor 段；批内 P2/P3 走该段 patch 递增。
- **v0.137 段归档**：30 条（2026-12-02 – 2026-12-07）原文迁至
  [`changelog/v0.137.md`](./changelog/v0.137.md)；索引表 v0.137 行由
  `this file (current)` 改指向归档文件，v0.138 接任 current。

---

## Index


| Segment | Location |
|---------|----------|
| v0.138 | this file (current) |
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
