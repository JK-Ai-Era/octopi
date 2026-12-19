# Changelog

Entries of the **current minor** only; every completed minor segment is archived under
[`changelog/`](./changelog/) (see the index at the end). New entries are prepended at the top
of the entry section — write rules live in `AGENTS.md` → Changelog Discipline.

---

## v0.157.24 (2026-12-20)

### fix(knowledge): watch sync no longer drops incremental edits

- **In-flight dedupe keeps a trailing reparse**: a watch change arriving while
  the same file's `parse_file` job is still queued/running used to be dropped
  silently by the enqueue dedupe. It is now recorded in `pendingReparse` and
  re-enqueued after that job reaches a terminal state (done/failed);
  abort/shutdown/remove clear the pending set.
- **Parse-gap scan detects changed files**: `ensureParseCoverage` now also
  re-enqueues `indexed` files whose discovered disk `size`/`mtime` differ from
  the stored record, closing the missed/dropped-watch-event hole. When the
  content hash is unchanged (`isFresh`), `touchFileStat` refreshes only
  `size`/`mtime` so touch-only edits do not re-enqueue forever.
- **Per-source debounce honored**: `sync.debounceMs` is a source-level
  override; when unset, the global `knowledge.load.debounceMs` applies.
- **Watcher lifecycle follows source changes**: `updateSource` restarts/stops
  the watcher on `sync`/`location` changes; `removeSource` stops it before
  purge.
- Tests: `tests/harness/knowledge-watch-robustness.test.ts` covers missed
  events, touch-only no-loop, in-flight change retention, and watcher
  lifecycle. `docs/knowledge.md` + `.zh.md` synced.

## v0.157.23 (2026-12-20)

### fix(webui): context panel volatile layers — empty message slots stay visible and recall layers show their query

Two presentation inconsistencies between the volatile-group layers and the two
message slots in the WebUI context panel:

- **Empty message slots are no longer hidden**: `buildMessageSlotView` used to
  return `null` for an empty body, so `knowledge_grounding` / `session_attachments`
  disappeared whenever they had no content while the volatile layers always
  rendered empty rows. It now returns an explicit `status: 'empty'`,
  `included: false`, `tokens: 0`, `chars: 0` view; Runner always emits
  `context.slots.assembled` with both slot views (empty slots are still not
  written into `<turn_context>` — only the observation surface shows them).
  Grounding meta (`mode / query / hitCount / coverage / sources`) is kept for
  empty grounding slots whenever grounding ran, so the query stays visible.
- **Query shown on wisdom / cognition / memory layers**: expanding one of these
  query-picked snapshot layers now renders the turn's recall `query` in the
  detail KV grid (from `ContextLayersSnapshot.query`), matching the
  `meta.query` already shown on the knowledge-grounding slot.
- Empty slots render a zero-width token bar (no phantom sliver).
- Panel tests cover empty-slot rows, query display on all three recall layers,
  and the legacy missing-`messageSlots` fallback; engine tests updated for the
  `empty` slot view and always-emitted slots event.
- Docs: `docs/context-layer-contracts.md` + `.zh.md` updated together.

## v0.157.22 (2026-12-20)

### fix(memory): conflict sweep rides per-pair decision requests — the shared-state shape billed N× state and always timed out

Runtime evidence (govern 00:27 run + probe replays on the live 9B): the sweep
packed all 10 candidate pairs into one shared `state` and asked 10 questions in a
single systemone forward — but the server treats **every question as an
independent forward over the full state** (measured `usage`: 43,400 tokens =
4,340 × 10, exact) with no cross-question KV reuse. The 10-pair forward took
69.3s against a 45s timeout, so `decision=degraded` / `llm_fallback` was the only
possible outcome in production — the decision path never actually completed.

- **Request shape** (conflict-judge.ts): one request per pair — `state` carries
  only that pair's dossier and exactly one question. Same 10 pairs: 6,158 tokens
  / 28.3s (~3s per request), an 86% token cut; the ctx-8192 truncation risk of the
  fat shared state disappears with the single-request size. (Self-contained
  questions in one request measured 24.5s but re-approach the context wall on fat
  libraries — per-pair wins on robustness.)
- **Total budget semantics** (`adjudicateTimeoutMs`, default 45s → **120s**):
  now the round budget shared by all per-pair requests (aligned with the recall
  gate's per-round budget), replacing the old per-forward timeout. Each pair's
  request is capped at **2×remaining/(pairsLeft+1)** — one hung pair eats at most
  twice the average share and the rest are always left a third of the budget
  (the naive "2× fair share" collapsed to "all remaining" at pairsLeft≤2, review
  M1). Round upper bound ≈ budget + hung-pairs × 500ms guard grace; govern
  `maxDurationMs` 240s still covers decision budget + LLM fallback worst path
  (assuming the default `adjudicateMaxBatch` 10 — re-check headroom if raised).
- **Per-pair failure isolation** (new `deferred` marker on `ConflictDecision`):
  a failed pair (timeout / protocol violation / budget exhausted) becomes a
  conservative `ok` with `deferred: true` and a root-cause reason — zero action,
  re-proposed next run — while the rest of the batch is judged normally. Only
  when *every* pair is unavailable does the adjudicator throw and the handler
  fall back to the LLM path (pilot A's mandate). Abort still cancels the round
  outright (never synthesized into deferrals).
- **Report** (govern handler): `decisionDeferred` count in the sweep line +
  `conflictSweep` telemetry; `decisions[]` carries `deferred`; `okPairs` counts
  only genuinely-judged `ok` pairs (deferred pairs are their own bucket, so the
  report buckets sum to `batch`); the advisory `semantic_sweep_decision_degraded`
  now also fires on partial deferral (`fallback: 'none'`), so persistent endpoint
  flakiness is visible.
- `CONFLICT_DECISION_QUESTIONS_PER_FORWARD` removed (the per-forward question cap
  is meaningless per-pair) — **public barrel exports trimmed accordingly**
  (breaking for any external consumer importing that constant; no in-repo refs
  remain).
- Cost-model fix for the record: the earlier "superlinear in questions×state"
  reading was this billing artifact, not model slowness — single-sequence prefill
  is ~205 tok/s (≈ the M4 GPU ceiling for 9B Q4; `n-gpu-layers` changes nothing,
  verified by CPU-time sampling) and multi-question batches only add aggregate
  throughput (~626 tok/s), never token savings.
- Tests: conflict-judge 17 (per-pair shape/order, partial-failure isolation,
  all-fail throw, fair-share timeout cap, budget-exhaustion deferral, guard
  race, abort semantics) + govern-sweep-handler 15 (per-pair decision path,
  partial-deferral report + advisory). Docs: memory.md + memory.zh.md §5 (both
  languages, one commit).

Full suite 7606 passed / 9 skipped (711 files); build + lint green.

## v0.157.21 (2026-12-19)

### fix(knowledge): ground timeout root-caused — slim judge state + judge budget; grounding query strips the turn envelope

Runtime symptom (recurring since 12-17): `knowledge_http_timeout … after 12000ms
(service busy or blocked)` on turn grounding. Root cause measured on the live 9B:
the RagJudge state (2000-char query + 6 candidates × 600-char excerpts) took **13.4s
alone** — blowing the 12s read budget on every full-size round — and queued behind
the recall gate's decision calls the wall clock hit 19.2s.

- **State slimming** (rag-judge.ts, recall-judge.ts): query capped at 500 chars,
  candidate excerpts at 200 — measured 13.4s → ~5.5s solo, 19.2s → 8.7s concurrent.
  The recall judge's query cap likewise 2000 → 500 (its `ctx.query` is long text too).
- **Envelope-stripped grounding query** (grounding.ts): `resolveGroundingQuery` now
  extracts the user question body via the canonical `extractUserMessageText` (entity-
  unescaping, last-`user_message`-block semantics — single source, review M1) — the
  turn envelope puts boilerplate first and the actual question last, so the blind
  `slice(0, 2000)` kept boilerplate and could squeeze the real question out of the
  window (why grounding quality looked "sometimes fine, sometimes off").
- **Judge budget** (rag-judge.ts, `RAG_JUDGE_DEFAULT_BUDGET_MS` = 8s, threshold-guarded):
  derived from the read budget single source (`KNOWLEDGE_DEFAULT_READ_TIMEOUT_MS` =
  12s, now exported from client.ts) minus a 4s reserve for search/rerank/transfer —
  judge overruns degrade to score tiering like any judge failure. A self-timeout
  trade-off, not a hard guarantee: the outer 12s read timeout still backstops the
  whole call (wording corrected after review M2).
- Cost-model note: recall-gate batch cost with the slim query is ~3–4s (the 3.1s
  calibration used a short query — corrected in docs); "top-4 judged within 8s" holds
  under the slim cap.
- Tests: rag-judge +4 (slim caps, budget transmit, invalid-budget fallback, timeout
  propagates to consumer degradation), knowledge-grounding +2 (envelope stripping,
  500-char default cap); barrel exports `RAG_JUDGE_DEFAULT_BUDGET_MS`. Docs:
  knowledge.md + knowledge.zh.md degradation line (budget semantics) and
  memory.md + memory.zh.md cost line (both languages, one commit).
- **Independent review** (fresh-eyes, del-e5594ffe — 0 BLOCKER / 2 MAJOR / 7 MINOR,
  every claim verified against code and dispositioned): M1 — the hand-rolled
  `userMessageBody` was a second envelope parser (no entity-unescaping, first-block
  instead of last-block, raw fallback on malformed envelopes) → deleted in favor of
  the canonical `extractUserMessageText` (single source) + boundary tests; M2 — the
  10s judge budget left only 2s for search/rerank/transfer and the "never dragged"
  wording over-promised → budget derived from the single-source read budget
  (`KNOWLEDGE_DEFAULT_READ_TIMEOUT_MS` = 12s − 4s reserve = 8s, exported from
  client.ts), wording corrected (self-timeout trade-off; the outer read timeout
  still backstops); m1–m3 — stale "2000 / 600 chars / ~4s" comments unified to
  500 / 200 / ~5.5s; m4 — the timeout test's name over-claimed consumer degradation
  (already locked by knowledge-rag-judge tests) → renamed instead of duplicating
  anchors; m5 — envelope boundary cases added (entity text, fake tag in slots,
  last-block, maxChars override); m6 — invalid-budget cases extended to
  Infinity/non-numbers; m7 — docs name the layer-query pipeline (envelope-stripped
  600-char layer query + fallback join, trimmed to 500).

Full suite 7600 passed / 9 skipped (711 files); build + lint green.

## v0.157.20 (2026-12-19)

### fix(memory): recall gate rides a time budget — batched partial gating replaces the single-forward bet

Runtime evidence from the first live hours (gateway restart 2026-12-19): both
recall-gate calls timed out and degraded to ungated injection. Root cause in two
layers: model cold-load (minutes for the local 9B) made the first call a guaranteed
loss, and the single forward of up to 16 questions (~62s measured on real candidate
state) blew the 8s budget even hot — the 8s timeout had been calibrated on the
tiny-state benchmark that the 2026-12-19 cost-model correction already refuted.

- **Batched partial gating** (harness/memory/recall-judge.ts): judging now runs as
  serial mini-batches (`RECALL_JUDGE_MAX_QUESTIONS_PER_BATCH` = 2, threshold-guarded
  — invalid values fall back to the default) within one total budget
  (`recallJudgeTimeoutMs`, default 8s; semantics = total deadline, no longer a
  per-forward timeout). Each batch's state carries only its own candidates — local
  calibration: a 3-question batch costs ~4.2s with 3 candidates vs ~15.2s with 16;
  2-question batches ≈ 3.1s, so a hot 8s budget covers the top 4 candidates.
  Whatever does not fit stays ungated = injected as-is (consumer semantics
  unchanged — MemoryLayer zero-diff).
- Per-batch protocol verification (`verifyBatchAnswers`, single source): a failing
  batch (call error / timeout / protocol violation) is dropped and judging stops —
  its already-verified verdicts still apply. Only zero-verdict + failure throws
  (whole-round degradation + consecutive-failure backoff preserved). Caller abort
  is never swallowed.
- **Startup warmup** (wire-agent-builder.ts): a best-effort 1-question probe fires
  when the shared systemone client is wired, so the model's cold load lands in idle
  time instead of the first real judgment (both live timeouts were cold-load kills;
  warm calls measured at 0.45–0.49s/question, tiny state).
- Calibration (real 16-candidate state, hot, double-run): 16q/16c ≈ 62s · 3q/3c ≈
  4.2s · 3q/16c ≈ 15.2s · 1q/1c ≈ 1.7s · 2q/2c ≈ 3.1s. Also confirmed on the llama.
  cpp multi-model proxy: the three models co-reside (no swap contention — embed
  16ms alongside hot systemone).
- **Independent review** (fresh-eyes, del-c22e94cb — 0 BLOCKER / 1 MAJOR / 5 MINOR + 4 NIT,
  every claim verified against code and dispositioned): M1 — the default-budget test
  still asserted the exact 8000 while the batch loop transmits remaining budget
  (flake on any 1ms tick) → interval assertions on both paths; m1 — the budget-stop
  test's mock ignored `timeoutMs`, locking a fake behavior and hiding the remaining-
  budget transmit → mock records opts, deterministic deadline-stop case plus a strict
  per-batch budget-decrease assertion; m2 — seven stale "per-judgment timeout"
  comments across config schema / config / layers / builder / assembler / tests now
  say "per-turn total budget"; m3 — `RECALL_JUDGE_MAX_QUESTIONS_PER_BATCH` exported
  from both barrels (parallel-value symmetry) + package-path export lock; m4 —
  warmup extracted as `warmUpSystemOneClient` with a named `SYSTEMONE_WARMUP_TIMEOUT_MS`
  constant (no magic 120s), rationale for unconditional fire documented, behavior
  test added; m5 — batch failure inside a round that already produced verdicts now
  warns once (`recall judge batch failed after N judged`) instead of silent swallow,
  documented as not entering the consumer backoff; n1 — per-batch abort check; n2 —
  batch size clamped by `client.maxQuestions`; n3 — invalid `timeoutMs` (0/NaN/negative)
  falls back to the default budget; n4 — arch doc updated (obsolete 600ms+447ms×n
  formula struck) and verdict/confidence predicates unified into `assertVerdictConfidence`.
- Docs: docs/memory.md + docs/memory.zh.md gate paragraph + config tables (both
  languages, one commit).

Full suite 7594 passed / 9 skipped (711 files); build + lint green.

## v0.157.19 (2026-12-19)

### feat(memory): semantic-sweep conflict adjudication rides the decision model (pilot A)

- **What**: `memory.steward.govern`'s OP-2 semantic sweep now adjudicates each candidate
  pair `duplicate` / `contradiction` / `ok` via the **decision model** (TypeSafe System One,
  one single-forward batch, up to 10 pair questions) whenever `models.decision` is
  configured. The existing **LLM** adjudication is the degrade path: decision missing,
  `adjudicator: 'llm'` forced, or any decision failure (call error / timeout / protocol
  violation / coverage violation) falls back to it with `decisionError` recorded
  (`adjudicator: 'llm_fallback'`) — never a skipped batch. First consumer of the new
  `decisionClient` subsystem dependency. `dryRun` default remains **`true`** (unchanged).
- **Protocol adapter** (`harness/memory/conflict-judge.ts`): one `choice` question per pair;
  criteria come from `CONFLICT_VERDICT_DEFS` — a single source shared with the LLM system
  prompt, so the two adjudication paths cannot drift on the three-state semantics (the
  prompt text is byte-identical after the extraction). State = real dossiers. Per-forward
  chunk = 10 (`CONFLICT_DECISION_QUESTIONS_PER_FORWARD`; default question ceiling 16,
  hard 32 — the chunk also honors the client's configured `maxQuestions` when smaller). Answers
  are validated at the consumer entry like RecallJudge's single truth gate: missing answer /
  non-choice / unknown verdict throws → LLM fallback; a bad verdict never executes a
  disposal.
- **Conservative mapping** (`effectiveConflictVerdict`, single source): a
  `duplicate`/`contradiction` verdict with confidence < `adjudicateMinConfidence` (default
  0.8) — or non-finite confidence — is executed as `ok` (nothing merged/superseded; the pair
  is re-proposed next run). **Calibration smoke** (36 real semantic pairs against the local
  Artemis 9B): overall 83% — contradiction 11/12, ok 12/12, duplicate 7/12 (paraphrase
  recognition is the weak class: rewrite pairs misjudged as contradiction/ok). Threshold
  scan: θ=0.8 blocks 5/6 misjudgments at executed precision 14/15 ≈ 93%, the 4 correctly
  demoted verdicts are merely deferred; θ=0.9 doubles the deferrals, θ≤0.6 lets high-
  confidence misjudgments through. **Known residual**: occasional high-confidence
  misjudgments (0.878 observed on a true duplicate) are unblockable by any threshold —
  `dryRun` human spot-check stays the last line of defense, and real deletion
  (`dryRun: false`) should not be enabled on duplicate-heavy stores until spot-checks pass.
- **Declared give-up**: decision verdicts carry no merged proposition (the model does not
  generate text) — duplicate merges fall back to the template entry's text as the canonical
  proposition (existing `buildConflictPlan` semantics: no invented text).
- **Cost model (smoke-measured, fixes the earlier tiny-state benchmark)**: real-dossier
  state dominates the forward — 10 questions ≈ 29s, 16 ≈ 56s on the local 9B (~3s per
  question including its dossier; tiny state was 10× optimistic). Production constants
  derived from this: per-forward chunk 10, `adjudicateTimeoutMs` default 45s calibrated
  from the smoke, govern `maxDurationMs` 120s → 240s so the
  worst path (decision timeout + LLM fallback) still fits.
- **Wiring**: `AgentBuilder.decisionClient()` registers the systemone client as a subsystem
  dependency (`runtimeInject.requires: ['decisionClient']` — tolerated-missing: absent means
  the handler keeps the LLM path); `wire-agent-builder` creates it from `models.decision`
  with provider-key inheritance via `tryCreateSystemOneClientFromModels` (create-time config
  errors warn-degrade to null). The sweep report/telemetry (`conflictSweep`) gains
  `adjudicator`, `decisionError`, and per-verdict `confidence`.
- **Tests**: `tests/memory/conflict-judge.test.ts` (8) — question shape + single-source
  criteria + injection guard, chunking (20 = 10+10), conservative mapping (low/non-finite
  confidence), minConfidence override, protocol fail-loud (missing/non-choice/unknown
  verdict), timeout default + override, mapping unit cases; `tests/memory/govern-sweep-handler.test.ts`
  +5 — decision-first (LLM never invoked), decision failure → LLM fallback with trace,
  protocol violation → fallback without executing bad verdicts, low-confidence → zero
  disposal + reason trace, forced `adjudicator: 'llm'`.
- **Independent review** (fresh-eyes, del-9c9d8abd — 0 BLOCKER / 0 MAJOR / 7 MINOR + 5 NIT,
  every claim verified against code and dispositioned): M1 — `effectiveConflictVerdict`
  guards its own threshold (invalid → default; no fail-open on NaN/negative, single source
  does not delegate its boundary); M2 — the adapter now enforces the RecallJudge numeric
  contract (confidence must be a finite number in [0,1] ± 1e-6, else protocol violation →
  LLM fallback — injected clients are not trusted); M3 — invalid `adjudicateTimeoutMs`
  (0/negative/NaN) falls back to the 45s default instead of silently killing the decision
  path; M4 — per-forward consumer-side race guard (+500ms grace) bounds returns even against
  a timeout-ignoring injected client; M5 — chunk size honors the client's `maxQuestions`
  (`SystemOneClient.maxQuestions` exposed); M6 — barrels export the full public signature
  (`PairDossier`/`PairSide`/`ConflictDecision`/`ConflictVerdict`/`CONFLICT_VERDICT_DEFS`)
  and `conflict-judge.test.ts` now imports via package paths to lock it; M7 — decision-path
  `dryRun` default zero-write regression anchor added (the coverage-violation branch is
  unreachable defense-in-depth via the built-in adapter — anchored by
  `verifyVerdictCoverage` unit tests + a code comment). NITs: chunk/ceiling wording fixed
  (default 16 / hard 32), unverifiable "was 15s" dropped, docs name the multi-forward case +
  the unblockable-misjudgment residual + `adjudicateTimeoutMs` (both languages), wire
  creates one shared systemone client for recall-judge + decisionClient, and decision
  degradation now emits an advisory `semantic_sweep_decision_degraded` alert signal.
- Docs: `docs/memory.md` + `docs/memory.zh.md` §5 semantic-sweep paragraph + subsystem
  config pointer (both languages in one commit; also closes the previously undocumented
  sweep surface and tightens the "does not create new propositions" claim to name the
  canonical-merge exception).

Full suite 7582 passed / 9 skipped (711 files); build + lint green.

## v0.157.18 (2026-12-19)

### feat(models): harden the three shared model sections — URL-shaped apiKey guard + per-section connection test

- **What**: the WebUI settings page's embedding/rerank/decision sections (`models.embedding` /
  `models.rerank` / `models.decision`) gain two guards against the config mistake that
  silently broke the decision path (apiKey accidentally holding the base URL → every
  SystemOne call 401 → judges degrade):
  1. **Save/test-time apiKey guard**: an apiKey starting with `http://` or `https://` is
     rejected before any request (all three sections) with a clear message
     ("API Key looks like a URL…") — the field's only previous validation was non-empty.
  2. **Test connection button** per section: `POST /config/models/{embedding|rerank|decision}/test`
     — does not write config; uses the form's current values (apiKey omitted → falls back to
     the stored value via the same `mergeRetainedApiKey` semantics as PUT; redacted
     placeholders restored; `${VAR}`/`${cred:…}` expanded like runtime; provider reference
     inheritance works) and sends one minimal real request: embedding `embed('connectivity test')`
     (explicit `dimensions` mismatch is a failure naming both numbers), rerank
     `rerank(query, [doc1, doc2])` (returns score summary), decision one `noul` question on
     `/v1/systemone`. Returns `{ok, detail?, error?}` — HTTP errors are normalized into
     `error` (status + truncated body excerpt, no credentials).
- **Gateway**: `ConfigApplyService.testModelCapability(kind, incoming)` (new
  `ModelCapabilityKind`/`ModelCapabilityTestResult` exports) + router route
  `/config/models/(embedding|rerank|decision)/test` + SDK
  `testModelEmbedding/testModelRerank/testModelDecision` (new `ModelCapabilityTestResultDto`).
- **WebUI**: `apiKeyLooksLikeUrl` guard in `saveEmbedding`/`saveRerank`/`saveDecision` and all
  three test handlers; three test-result states cleared on reload; test buttons + result
  lines in each section's action row; new i18n keys (zh/en): `testConnectionButton`,
  `testPassed`, `apiKeyLooksLikeUrl`.
- **Tests**: `tests/config-apply.test.ts` (+3) — embedding dimension check + stored-key
  fallback + `${VAR}` expansion + explicit apiKey; rerank score summary + 401 normalized;
  decision `/v1/systemone` request shape + `noul` detail + missing-clue rejection.
  `ModelSettingsPanel.test.tsx` (+4) — URL-shaped apiKey blocks save & test (zero PUT/POST
  across all three sections), decision test POST body/shape + success line, failure line,
  embedding/rerank route split.
- **Server-side guard (review M-2)**: the same URL-shaped-apiKey rejection is enforced in
  `updateEmbedding`/`updateRerank`/`updateDecision` (throw, nothing written) and in
  `testModelCapability` (`ok:false`, no request sent) — the guard no longer depends on the WebUI.
- **Review (Tester, del-f638bbd5)**: 3 MAJOR + 8 MINOR verified and dispositioned —
  M-1 secrets scrubbed from test error messages (expanded apiKey/provider keys replaced with
  `***` before returning, so a provider 401 body echoing the key no longer leaks to the UI);
  M-2 server-side guard (above); M-3 test 1 strengthened (embedding/rerank test buttons
  exercised under URL state, per-section result asserted); m-1 disabled config gets an
  explicit「已禁用」message; m-3 editing a field clears that section's stale test result;
  m-4 test runs clear the top error/notice and the three save handlers share the URL-check
  ordering; m-5 test coverage expanded (request body/headers, RedactedSecret placeholder
  restore, provider-inheritance path, hash unchanged = no write, enabled=false);
  m-6 new route-contract test `tests/gateway/config-models-test-route.test.ts`;
  m-7 switch with fail-loud default; m-8 result rows are `role="status"` and a no-detail
  success message. Give-ups: server detail/error strings stay Chinese (matches the
  existing testProvider convention); provider-section apiKey field untouched (out of scope).
- Verification: build + lint green; full suite 7564 passed / 9 skipped (710 files).

## v0.157.17 (2026-12-19)

### feat(memory): recall injection gate — per-candidate decision-model verdicts before injection

- **What**: recalls that pass the confidence floor are now gated right before injection when
  a decision model is configured (`models.decision`, TypeSafe System One). One single-forward
  judgment per turn scores each candidate `adopt` (inject as-is) / `demote` (inject last,
  marked `⚠ 降权`, cut first under budget pressure) / `drop` (not injected; `memory_search`
  still surfaces it). The gate runs on the **injection path only** — explicit `memory_search`
  is never gated (same philosophy as the landscape gate).
- **Protocol**: state = query + candidate memories (`ref: m0..mN`, real data not prompts),
  one `choice` question per candidate (within the 16-question protocol ceiling; overflow
  candidates stay ungated = current behavior). Verdicts are validated as a unique subset of
  the candidate ids; any protocol violation is thrown to the degrade path — a bad verdict is
  never trusted to drop a memory.
- **Conservative mapping** (`effectiveRecallVerdict`, single source): a `drop` verdict with
  confidence < 0.8 is executed as `demote`. Rationale from real-Artemis smoke: marginal
  entries get `drop` verdicts in the coin-flip confidence band (0.53), and the cost
  asymmetry is sharp — dropping wrongly loses a user directive silently, demoting wrongly
  only adds marked noise. High-confidence drops (0.99 for off-topic) are still executed.
- **Degrade contract** (same shape as RagJudge): judge failure / timeout / protocol
  violation → warn + today's ungated injection. The recall is never thinned because the
  gate broke. Per-judgment timeout default 8s (measured on the local 9B router: ~3.1s
  steady, ~5s cold) — `memory.recallJudgeTimeoutMs` overrides.
- **Config**: `memory.recallJudge: 'auto' | 'off'` (default `auto` = gated whenever
  `models.decision` is configured; `off` never) + `memory.recallJudgeTimeoutMs`. Wired via
  `wire-agent-builder` (models.decision incl. provider key inheritance; gateway passes
  `cfg.decision` through).
- **Independent review** (Tester, del-a61cbe92 — MAJOR B-1/B-2/B-3 + MINOR B-4/B-5/B-6/B-7
  all verified and dispositioned): B-1 — verdict/confidence are now validated at the consumer
  entry (`runRecallJudge`, single source for all judge implementations), and
  `effectiveRecallVerdict` treats non-finite confidence conservatively as `demote` (a NaN
  `drop` can never delete a memory); B-2 — the judge's query now carries the fallback query
  (candidates rescued via earlier-intent/topic-hint fallback were being judged against the
  acknowledgment utterance alone); B-3 — a `Promise.race` guard bounds the assembly path even
  against a hung custom judge, `ctx.signal` cancellation reaches the HTTP request
  (`AbortSignal.any`), and consecutive judge failures back off (3 failures → 60s skip) so an
  unreachable decision endpoint no longer costs every turn a full timeout; B-4 — all-drop
  now warns (`recall judge dropped all N`) since the manifest is unreachable on a null layer;
  B-5 — two fake-coverage fixtures fixed (unknown-id case actually mutates; timeout override
  now asserted at the client) plus duplicate-id / NaN / 0.8-boundary / hang / abort cases;
  B-6 — `octopi.example.json` gained the `memory.recallJudge` keys; B-7 — `memory/index.ts`
  re-exports the recall-judge surface (aligned with the RagJudge precedent).
- **Tests**: `tests/memory/recall-judge.test.ts` (18) — protocol shape, per-candidate
  verdict mapping, timeout defaults, overflow subset contract, protocol-violation degrade,
  three-verdict layer disposition, low-confidence-drop→demote, fallback-query visibility,
  all-drop warn, failure backoff, hung-judge guard, factory degradation.
  Real-Artemis smoke additionally verified per-index verdict discrimination end-to-end
  (relevant `adopt` 0.998 / off-topic `drop` 0.997 / marginal → demoted by the mapping).
- Docs: `docs/memory.md` + `docs/memory.zh.md` (Read Path gate paragraph + config table +
  overflow semantics); `octopi.example.json` template in sync with the schema.

## v0.157.16 (2026-12-19)

### fix(session): close the cross-process RMW window on the sessions.json meta index (design-record gap §9.1-14)

- **Problem**: `withMetaLock`'s meta-index read-modify-write queue serialized writers only
  *within* one process. gateway and run-serve child processes both write `sessions.json`
  (the per-session meta index): concurrent RMW read-old-write-old silently dropped entries
  (ms-scale window; session data files were never lost — only the index). The T5 drill
  recorded this on 2026-11-14 and parked it as §9.1-14.
- **Fix**: `integration/storage/file-lock.ts` — a cross-process advisory lock built on
  `open(lockPath, 'wx')` (O_CREAT|O_EXCL) with stale-lock reclaim (mtime beyond 10s **and**
  the recorded holder pid is dead) and fail-loud acquire timeout. `withMetaLock` now runs
  every meta RMW inside `withFileLock` — in-process queue (fast path) + OS-level
  cross-process exclusion as one choke point for all four meta RMW sites. Release
  verifies lock ownership (pid match) before unlink.
- **Declared premise**: single machine (pid liveness is only meaningful locally — same
  premise as `atomic-tmp`). Multi-machine shared OCTOPI_HOME remains P2-1 session-serve's
  single-writer territory. Residual risk (documented): pid reuse can briefly wedge a
  stale lock; the acquire timeout fails loud with a clear message instead of writing
  unlocked.
- **Independent review** (Tester, del-a61cbe92: 1 BLOCKER / 2 MAJOR / 5 MINOR — all verified
  and dispositioned): BLOCKER A-1 — the first draft's stale reclaim (`stat → read → unlink`)
  had an unlink ABA race: two reclaimers could both pass the staleness check and the second
  one would delete the first reclaimer's *fresh* lock, re-opening the exact RMW window this
  change closes. Fixed by serializing reclaimers under an O_EXCL `${lock}.reclaim` guard with
  a re-check inside (the unlink is now bound to the staleness verdict), plus link-based
  acquisition (lock content appears atomically — no half-written lock state). MAJOR A-2:
  `restoreMeta` on an empty sessions dir now mkdirs before locking. MINOR A-3/A-4/A-5
  (orphan-free acquire on write failure, non-ENOENT release errors surface as warn, no
  half-lock window) fixed by the same redesign; A-6 (child processes load `dist`, not the
  vitest src alias) guarded by a dist-freshness assertion; A-7 gaps covered by three new
  anchors (double-reclaimer race, alive-holder no-steal on aged mtime, handover-safe release).
  Two residual windows are documented in the module header (pid reuse; guard-reclaim
  triple-interleave) — both fail loud rather than corrupt.
- **Tests**: `tests/session-store-cross-process-lock.test.ts` (9) — real child-process
  collision (3 processes × 8 saves, no entry lost, no lock residue) plus the four lock
  semantics and the reclaim-race anchor. Negative-control evidence: with the lock temporarily
  removed the collision anchor reproduces the loss (`run-a-5..7` entries gone), proving
  the race condition in the anchor is real.

## v0.157.15 (2026-12-19)

### fix(knowledge): stamp source ownership at register; fold the patch-UPDATE side channels into upsertRow

- **Problem** (design-record gap #20): `KnowledgeSourceStore.register`'s
  `opts.registeredBy`/`visibility` — and `tenantId` — never reached the
  `knowledge_sources` row (`upsertRow` did not write the columns), while the returned
  domain object claimed `tenantId`. Callers declaring ownership A silently got column
  defaults (`default`/`private`): the read funnel and management asserts then judged the
  row as someone else's (fail-silent ownership lie). The production write path only worked
  around it with a raw patch UPDATE — two write paths for one piece of state.
- **Fix**: `register` writes all three columns in the single `upsertRow` statement
  (conflict-update included); `rowToSource` round-trips them (columns are
  `NOT NULL DEFAULT`; missing fields normalize to the defaults, `visibility` non-`public`
  normalizes to `private`). The `registerSource`/`updateSource` side-channel UPDATEs are
  deleted — ownership and visibility flow through the store's single writer. Wire
  anti-forgery stripping is unchanged.
- **Independent review (1 major / 4 minor / 1 nit, all dispositioned)**:
  - MAJOR-1: routing wire `visibility` through `register` opts also leaked into implicit
    `createProject` — a source-level `visibility:'public'` could flip the **project** row
    public, bypassing the `allowPublic` + platform-claim gates. Source visibility no longer
    touches project rows (regression-locked).
  - MINOR-1: the "legacy NULL round-trip" claim deleted — those columns are
    `NOT NULL DEFAULT`; a `?? null` write would have hit the constraint.
  - MINOR-2: `updateSource` had lost its `typeof === 'string'` guard on `patch.visibility`
    (`null` → NOT NULL 500). The governance enum is now validated at the wire boundary:
    `visibility` accepts only `'public' | 'private'` (types narrowed accordingly); anything
    else fails loud as a 400-class error instead of being silently written or crashing.
  - MINOR-3: re-registering an existing id rewrites ownership (whole-row snapshot
    semantics) — documented on `register` and pinned by test.
  - MINOR-4: tests assert persisted row fields (not just in-memory results) and cover the
    writer-service paths (identity strip, platform-no-claim parity, update visibility).
- **Tests**: `tests/harness/knowledge-source-ownership.test.ts` (11); the warn-IPC e2e
  fixture re-pins true gateway ownership (`gw-test`) end-to-end.

## v0.157.14 (2026-12-19)

### docs(knowledge): document multi-gateway registration ownership semantics

- The **Multiple Gateways** line (one Service backing many Gateways) previously carried no
  visibility semantics at all, which silently misled: a sibling gateway does **not** share
  the view. `docs/knowledge.md` (+ zh mirror) now state the current behavior plainly: rows
  are stamped with the registering `gatewayId` (`registered_by`); a gateway sees its own
  sources plus `public` ones — other gateways' private sources stay invisible even within
  the same tenant; the stamp also gates management (update/delete) and progress-event
  visibility; single-gateway deployments never observe the funnel.
- Described as-is (current behavior), not as intent. The tenant↔gateway relationship and
  the funnel's convergence roadmap (tenant + mounts visibility, `registered_by` demoted to
  an audit field) are pinned in the internal design record (arch/multi-tenancy.md §9.2,
  not tracked here); docs flip to the new semantics when that lands.

## v0.157.13 (2026-12-19)

### feat(knowledge): runtime degrade warns ride the Service IPC channel to the parent

- **Problem** (P3 follow-up from the RAG judge pilot, M-2 item): under manageLocal the
  knowledge Service child's stdio is discarded, so runtime degrade warns (rerank falls
  back to fused order, rag judge falls back to score floors) were invisible to operators —
  `usedRerank`/`usedJudge` showed only *that* the step did not run, never *why*.
- **Mechanism**: `KnowledgeRetriever` gained a single-source warn sink
  (`onWarn?: (warn: KnowledgeRuntimeWarn) => void`, default `console.warn`;
  `KnowledgeRuntimeWarn = { scope: 'rerank' | 'rag-judge', message }` plus the boundary
  guard `isKnowledgeRuntimeWarn`). The warn rides the existing channels hop by hop:
  Query Worker / Engine thread (`parentPort` `{type:'warn'}` message) → `serve.ts` →
  `knowledge-serve-child` (`process.send`) → `startKnowledgeServiceProcess` parent-side
  forwarder → `KnowledgeRuntime` announce (`[Knowledge] …` console + lifecycle event
  `knowledge.degrade.warn`). Badly-shaped messages are rejected at every receive point
  (messages are data; they must never crash a consumer).
- **Semantics unchanged**: identical degrade behavior and warn text (grep-continuity);
  only visibility moved. Warn details are capped at 2000 chars at the contract ingress
  (external error text must not become an amplification surface). Console warns stay
  full-frequency — a hot failing loop can still flood `gateway.log` (accepted give-up:
  frequency remains visible; only the lifecycle broadcast is bounded).
- **Tests** (+6): injected-sink contract, boundary-guard accept/reject, envelope→forwarder
  handler (garbage rejected), a **real-IPC end-to-end** (pre-seeded corpus + dead rerank
  endpoint → the degrade warn travels retriever → Query Worker → child `process.send` →
  fork IPC → parent forwarder), a real Query Worker hop, and gateway announce
  (full-frequency console + rate-limited lifecycle + stop-gate). Dead endpoints are
  allocated-then-released ports, never a fixed port.
- **Independent review** (Tester: 0 blocker / 3 major / 5 minor / 4 nit — every finding
  verified against the code, true ones fixed): M1 creation-time factory warns now ride the
  same channel (they were still swallowed inside the stdio-discarded child); M2
  generation/stopped gate on the parent announce + failed-start reclamation (unbind
  forwarder and stop the orphan child — the latter also closes a pre-existing orphan
  hole); M3 the real-IPC end-to-end added and the emit-based test renamed to state
  exactly what it pins. m1 boot-window warn listener moved before the engine boot wait;
  m2 default-sink fallback at the worker client + worker-only semantics documented; m3
  lifecycle broadcast rate-limited per scope (1/min); m4 callback exceptions isolated at
  every receive point; m5 docs scoped to manageLocal; n1 format single-sourced
  (`defaultKnowledgeWarnSink`). Accepted give-ups: the contract module stays in
  `retriever.ts` (n3 — no cycles, boundary imports verified).
  `docs/knowledge(.zh).md` updated in both languages.

## v0.157.12 (2026-12-19)

### feat(webui): integrations page activity redesign, scrollable layout, readable audit feed

- **Layout**: `.integration-workspace` now fills the shell and scrolls vertically with the
  standard 16px page padding (previously overflow was clipped and content had no margin).
- **Config / Activity split**: the selected-instance detail pane gained `配置 | 活动` tabs.
  Delivery log and reply inbox moved out of the page footer into `IntegrationActivityPanel`
  under the Activity tab, always scoped to the selected instance (audit by endpoint id of
  the instance's endpoints, replies by channel instance name) with no scope toggle; both
  sources auto-load on entering the tab, share one refresh button, surface failures
  independently, and never render an empty state while loading.
- **Audit feed readability**: all 13 notification audit event types are localized (unknown
  types still fall back to the raw value); badge colors now use the real theme tokens
  (`--color-ok/warn/info/error` + backgrounds, replacing nonexistent
  `--color-success/--color-warning/--color-text-muted` references) so statuses are legible
  in light and dark themes; detail fields are humanized (`expiresAt` → local time,
  `changed` → localized field list, remaining `key: value`). Feed rows put the endpoint
  name before the status badge for consistent alignment.
- **Cleanup**: removed `ReplyInboxPanel` (superseded by `IntegrationActivityPanel`);
  reply-inbox behavior pins (unlinked visibility, redaction, corrupt lines/load failure
  surfacing, no fake empty while loading) migrated to `IntegrationActivityPanel.test.tsx`.

## v0.157.11 (2026-12-19)

### fix(webui/gateway): sticky-bottom follow survives tool bursts; session switch/refresh no longer loses or misorders history

- **Problem 1 (auto-scroll)**: with concurrent tools, content growth/layout shifts could
  be misread as the user scrolling up, stopping follow and leaving the newest card below
  the fold; timeline reordering by mixed timestamps could also insert cards above the
  viewport and trigger browser scroll anchoring.
  - `conversation-follow` now tracks both the pinned `scrollTop` and pinned
    `scrollHeight`: a scroll event only stops follow when the viewport actually moved up
    without content growth; growth/layout shifts keep follow and request an immediate
    re-pin. `ChatWorkspace` applies the re-pin and disables browser scroll anchoring on
    the conversation scroller (which manages its own scrolling + prepend compensation).
- **Problem 2 (incomplete / misordered history after switch or refresh)**:
  - Conversation timeline no longer sorts conversation items by `createdAt`; item order
    is the authoritative message/event order. History timestamps (server clock) and live
    item timestamps (browser clock) were mixed and the same-ms id tie-break could put the
    final reply before its execution steps. `mergeTimelineNodes` keeps conversation order
    and only interleaves auxiliary nodes (approvals/questions/errors/files/views) by time.
  - `ConversationAdapter.applyEvent` now uses the event's server timestamp for item
    `createdAt`; `step.end` replay after hydration is idempotent against a same-content
    history tail (without swallowing legitimate same-text new turns).
  - `LiveRunTracker` keeps a tool batch's finished-but-not-yet-persisted tools
    (`completedTools`) until the next step boundary, because agent-loop persists the tool
    message only after the whole batch finishes; `applyLiveRunOverlay` synthesizes both
    running and completed tools so a refresh mid-batch no longer drops finished cards.
  - `openSession` hardening: events for the session being opened are buffered and
    replayed after committing the snapshot (`timestamp >= snapshotAt`, new field on the
    messages API) instead of landing in a placeholder cache that replaced the whole
    history; placeholder cache entries are marked `historySeeded: false` and never
    substitute server history; a complete cache now preserves history pagination cursors
    and adapter state on background updates; concurrent opens are last-wins via an open
    token (also guarding `ChatWorkspace.openSessionInner`); metadata panels are refreshed
    after the sorted snapshot boundary.
- **Tests**: new `conversation-timeline.test.ts`, refreshed `conversation-follow.test.ts`,
  new `tests/web/runtime-open-session-hydration.test.ts`, plus `LiveRunTracker` /
  `applyLiveRunOverlay` / `ConversationAdapter` replay regression cases. Full lint/build
  green.

## v0.157.10 (2026-12-19)

### fix(webui): deleting/archiving the active session stays in the empty state instead of auto-opening another agent's session

- **Root cause**: the `sessions` listener auto-opened a session whenever there was no active
  session and the list was non-empty, so the empty state left by deleting/archiving the current
  session was treated as a fresh load: the subsequent `refreshSessions` / `session.removed`
  broadcast picked `readLastSession()` (global max-`at` slot across agents) and jumped to
  another agent's session. Candidates and lastSession lookup were also not scoped to the
  current agent.
- **Change**:
  - Auto-open is now a one-shot window consumed at the first non-empty `sessions` list of a
    load (`initialAutoOpenCheckedRef`); afterwards an empty state stays empty.
  - Candidate filtering and lastSession lookup are scoped to the current agent
    (`readLastSessionForAgent`), removing the cross-agent `setAgentId` jump on restore; the
    `connection` listener mirrors `agentsRef` synchronously so the first `sessions` event can
    resolve the current agent before re-render.
- **Test**: regression cases cover archive-then-empty-state (no jump to another agent) and
  initial auto-open staying within the current agent; the test FakeClient also stubs the
  mount-time session-corpus endpoints.

## v0.157.9 (2026-12-18)

### fix(webui): load session corpus chip on mount instead of waiting for popover click

- **Why**: `SessionCorpusMenu` refreshed only when the popover opened (`if (open) void refresh()`), so opening or refreshing the page left the composer「语料」chip showing `0` until the user clicked it.
- **Change**: the chip now loads on mount and whenever the session is established/switched, while opening the popover still refreshes to pick up external changes. A request sequence guard prevents stale responses from overwriting a newer session's state.
- **Test**: new `SessionCorpusMenu.test.tsx` covers mount load and delayed `sessionId` establishment.

## v0.157.8 (2026-12-18)

### feat(attachments): session attachment limit recalibration — 32 files / 100MB per file / 500MB total, plus near-cap usage hint

- **Why**: `maxFiles: 8` guarded an implicit "per-turn reference corpus" assumption while real
  usage is a session working set that accumulates; the count maps to no real resource (disk is
  billed by bytes via `maxTotalBytes`, per-turn context by `inject.*` budgets), so normal
  accumulation hit a hard wall long before any resource was strained. PDFs/PPTs also tripped
  the 25MB per-file cap easily.
- **Change** (limit defaults: explicit `knowledge.attachments.*` overrides keep winning):
  - `DEFAULT_ATTACHMENT_LIMITS`: 8 files / 25MB per file / 50MB total → **32 / 100MB / 500MB**
    (`octopi.example.json` mirrors the values; `arch/knowledge-session-attachments.md` §4.1 now
    records the limit→resource mapping "one resource, one gate" and the tuning rationale).
  - **Soft top**: new `GET /api/v1/sessions/:id/attachments/limits` (+ SDK
    `OctopiClient.getSessionAttachmentLimits`) feeds a usage line in the attachments panel
    (`用量 3/32 个 · 12MB/500MB`); at ≥80% of either dimension a near-limit hint steers users to
    the exits (promote to project / delete). Hard caps still reject fail-loud at upload; a
    failed limits fetch only hides the optional usage line (no fabricated data).
  - **Transport**: the upload request-body cap is now derived from the effective limits
    (`max(maxBodyBytes, ⌈4/3 × max(maxFileBytes, maxTotalBytes)⌉ + 64KB)`, base64 inflation)
    so the transport never undercuts the configured caps — a 100MB file used to be rejected
    by a 64MiB body cap (~48MiB raw) while the config claimed 100MB. Oversize requests now
    fail **413 payload_too_large** instead of falling into the generic 500. (JSON+base64
    batch transport itself remains; streaming/multipart is future work.)
- **Verification**: tests pin the new defaults (accumulating >8 files under defaults), the
  routes (derived upload body cap passes what `maxBodyBytes` alone would reject; oversize →
  413; `limits` never resolves as an attachment id under DELETE), and the panel meter /
  near-limit warning (both count- and byte-side thresholds) / failure degradation.
  Full suite green; `npm run lint` green.

---

## v0.157.7 (2026-12-18)

### fix(gateway): interjection late-reply capture — admission anchor moved into the run event stream

- **Root cause**: reply capture for a continued human interjection depended on the relative
  arrival order of `session.inbox.appended` (fork IPC notify) and `step.start`/`step.end`
  (HTTP NDJSON run stream). The two transports give no ordering guarantee: when
  `step.start`/`step.end` were processed first, the armed continuation listener missed its
  step boundary and the late reply to the interjecting message was silently dropped (observed
  as an occasional CI failure in `tests/interjection-inbox.test.ts`; same risk in production).
- **Fix**:
  - Runner attaches the consumed inbox trigger ids (`admittedTriggerIds`) to its next adapted
    stream event — the same ordered stream as `step.start`/`step.end`. The gateway arms the
    continuation listener from that in-band marker before fanning out the event; the IPC
    `session.inbox.appended` event is now observation/UI-only. Stream events after inbox
    consumption gain an optional `data.admittedTriggerIds` field.
  - Pending continuation capture is registered **before** the `inboxOffer` RPC and cancelled
    on non-`continued` results, closing the window where the run child consumes the entry
    before the gateway registers the capture.
  - Armed listeners bind to the run stream that armed them (`streamToken`), so late events
    from another run stream (e.g. the previous run's `engine.end`) cannot drop a new run's
    capture.
- **Verification**: new regression tests cover the runner in-stream anchor
  (`tests/harness/run-inbox-interject.test.ts`) and the delayed-IPC-notify late reply
  (`tests/interjection-inbox.test.ts`, fails before the fix). Full suite 7477 passed / 9
  skipped; `npm run lint` green.

---

## v0.157.6 (2026-12-18)

### fix(providers): stream-guard dispatch/intercept triage — no more content forgery; clean wrong-name calls self-heal via tool-layer correction, intercepted pseudo blocks via structured records + bounded retry

- **Root cause** (user-reported regression): since v0.138.10 the stream-guard treated every
  tool call whose name was missing from the request's registered tool list as a gateway-extractor
  pseudo block and restored `name {args}` lossy text into assistant `content`/`reasoning`. A
  model misnaming a tool (`read`≠`file_read`) was therefore forged into the transcript as text,
  the turn ended with zero tool calls, and the loop closed the run as `completed` — the task
  died silently. Tool-call-shaped text in the transcript is also imitated by the model
  (measured: `edit` misfires ×33, see `core/loop/tool-name-suggestion.ts`).
- **New semantics** (`stream-guard` dispatch/intercept triage, documented give-ups):
  - Fragment-shaped artifacts (malformed/oversized/missing-id names, or any tool call on a
    no-tools request) are **intercepted**: never dispatched and never written into content or
    reasoning (M6 provenance restore removed as well) — recorded as `InterceptedToolCall`
    (reasons + raw fragment) flowing `done.intercepted → LLMResponse.intercepted → assistant
    message metadata.streamGuard`.
  - Shape-clean calls with wrong names or bad argument JSON are **dispatched** to the existing
    tool-layer correction channels (`Tool "x" not found. Did you mean "file_read"?` /
    arguments parse errors), restoring the pre-v0.138.10 self-heal loop.
  - A shape-clean torn fragment whose name happens to be registered will really execute —
    the guard is not a security boundary (tool-policy allow-list + HITL gates are); declared
    in the module header alongside the dispatch give-up.
- **Self-heal continuation** (`reliability.interceptionRetry`, default maxAttempts 2): the
  interception record is echoed back as a correction hint (dual-branch: re-issue the call with
  a registered name / continue the task; fragment echo truncated and labeled untrusted) via
  the followUp seam on zero-tool turns and capped direct injection on mixed turns, so the run
  continues instead of dying. Consecutive unproductive intercepted turns exhaust `maxAttempts`
  and stop **visibly** (`run_guard_stopped` + user-facing reason), never as `completed`.
  `maxAttempts<=0` opts sub-runs out entirely (think executor; same semantics as
  `emptyResponseRetry: 0`).
- **Chat-path parity**: bad argument JSON in chat responses now carries `argumentsParseError`
  (the loop refuses execution and feeds the error back) instead of being silently swallowed
  into `{}` and executed with empty args.
- **Request hygiene**: empty assistant messages (no content, no tool calls, no reasoning) are
  filtered from LLM requests — `normalizeMessagesForLlm` aligned with ContextEngine's
  `shouldSkipMessage`; strict endpoints reject empty text.

## v0.157.5 (2026-12-18)

### fix(webui): drop the "(product L1–L7)" suffix from the System group title

- The Context panel's System group heading now reads "System · 缓存稳定前缀" / "System ·
  cache-stable prefix" without the "(product L1–L7)" annotation.

## v0.157.4 (2026-12-18)

### fix(webui): always render the message-slots sub-block with an explicit empty state

- The Context panel volatile group previously hid the "Message slots · turn_context"
  sub-block when `messageSlots` was empty, so a turn without grounding or attachments
  looked like the feature was missing. The sub-block now always renders inside the
  volatile group and shows an explicit empty hint ("No message slots injected this turn
  (no knowledge_grounding / session_attachments)…") when no slot was injected. zh/en copy
  and panel test added.

## v0.157.3 (2026-12-18)

### feat(context): message slots (knowledge_grounding / session_attachments) in the Context panel volatile group + plugin snapshot accounting

- **Message-slot views (not ContextLayers)**: `layer-snapshot.ts` adds `MessageSlotView`,
  `buildMessageSlotView`, and `withMessageSlots` (`ContextLayersSnapshot.messageSlots` /
  `usedSlotTokens`, accounted separately from `usedSnapshotTokens`; optional fields keep old
  snapshots compatible). Slot tags reuse `turn-envelope.ts`'s `SLOT_TAGS` as the single
  source; previews cap at 400 chars, matching layer previews.
- **Runner collection and event**: before `bakeTurnStart`, `messageSlots` are built from the
  same slot bodies handed to `joinSlotXml` (`knowledge_grounding` carries
  `mode / query / hitCount / coverage / sources` meta; `session_attachments` carries the
  attachment text); empty slots are omitted. New observed event `context.slots.assembled`
  (type + constant in `agent-event-map.ts`); the existing `context.layers.assembled`
  ordering is unchanged.
- **Plugin snapshot counted in the manifest**: Runner passes `pluginRuntimeSnapshot` into
  `SystemPromptAssembler`, which folds it into the snapshot `RuntimeLayer` body and returns
  `pluginSnapshotIncluded` — plugin contributions are now counted in that layer and in the
  manifest / `usedSnapshotTokens`, and are no longer appended outside the layer (custom
  assemblers that omit the flag keep the legacy append behavior).
- **Gateway / Hub / Store**: `context.slots.assembled` merges into the session context
  snapshot (gateway REST keeps full content; WebUI store and background session caches merge
  alike; the next `context.layers.assembled` replaces the snapshot and clears old slots).
  WS broadcasts and Hub payload stripping also strip slot `content` (preview kept). Web SDK
  DTO adds `MessageSlotViewDto` / `messageSlots` / `usedSlotTokens`.
- **WebUI Context panel**: the volatile group gains a "Message slots · turn_context"
  sub-block (rows and detail reuse layer styles without L numbers; detail shows meta and
  body, refreshing full content via REST). The budget bar and legend include slot segments,
  metrics add `used · slots`, and the total reads "layers + slots"; zh/en copy synced.
- **Docs**: `docs/context-layer-contracts(.zh).md` document message slots, plugin-snapshot
  folding into the runtime layer, and the WS strip scope.
- Tests: snapshot unit tests (build/merge/clear), WS strip, store merge and next-turn clear,
  gateway cross-process bridge merge, Runner integration (real grounding + attachment slots
  from the same envelope source / no event for empty slots), WebUI panel render and
  accounting assertions.

### docs(changelog): rewrite v0.156.0+ entries in English; archive v0.155 and v0.156

- Entries from v0.156.0 through v0.157.3 are rewritten from Chinese to English (public
  changelog language is English).
- v0.155 and v0.156 (completed minor segments, 5 entries each) are moved verbatim into
  `changelog/v0.155.md` and `changelog/v0.156.md`; `CHANGELOG.md` now carries the current
  v0.157 segment only and the index table reflects v0.157 as current.

## v0.157.2 (2026-12-18)

### feat(knowledge): RAG post-judgment pilot — RagJudge (three-stage gating: coarse → rerank → decision)

- **RagJudge port + SystemOne implementation** (`harness/knowledge/rag-judge.ts`): after
  retrieval/rerank yields candidates, a single forward pass of the decision model makes a
  quick "can it answer / next action" judgment — two fixed questions (`can_answer` noul +
  `next_action` choice[answer|supplement|ask_user]); the verdict drives the grounding mode:
  answer→inject, supplement→hint (relevant material but insufficient), ask_user→none (hand
  back to conversation). State carries real data (question + candidate excerpts) with a
  bounded payload (6 items × 600 chars / query 2000, overridable in the factory); protocol
  contract violations (missing answer / malformed shape / out-of-range winning option) are
  thrown — a bad verdict never degrades into a bad injection.
- **Verdict→mode contract**: the judge adjusts the mode band while score banding governs hit
  eligibility; the hard constraint forbidding inject under recall=hint is not relaxed; when
  the judge says answerable but the scoreFloor-passing set is empty, the hintable head is
  used (`inject_judge_answer_rescued` labeled honestly; the hint floor remains the hard
  relevance baseline).
- **Degradation contract** (isomorphic to rerank): runtime judge failure/violation → score
  banding original behavior + warn + `usedJudge` absent; retrieval never fails because of a
  judge failure; creation-time config errors degrade loudly via
  `tryCreateSystemOneClientFromModels`. Zero behavior change when `models.decision` is not
  configured.
- **Config surface**: `knowledge.ragJudge: 'auto' | 'off'` (default auto = gate whenever
  `models.decision` is configured; `agents[].knowledge` overrides global); single-thread
  wire: config.ts → zod(substrate/agent) → `knowledgeTuningFromConfig` → retriever
  construction/per-call → `/ground` query param → Client adapter → run-assembly (per-agent
  default).
- **Wiring**: engine-thread / query-worker rebuild SystemOneClient → RagJudge (boot models
  subset adds `decision`); local-stack supports injection; KnowledgeBootModels/comments
  synced.
- **Observability**: AutoGroundDecision adds `usedJudge` / `judgeVerdict` / `judgeConfidence`
  (additive); GroundingPack and the grounding synthetic message metadata surface them too
  (reason strings named by band: `inject_judge_answer[_rescued]` /
  `hint_judge_supplement` / `hint_suppress_inject` / `none_judge_ask_user`).
- Tests: rag-judge unit 5 cases (request shape / bounded payload / verdict mapping /
  protocol violation throws / client rejection), knowledge-rag-judge integration 8 cases
  (four-band mapping / hard constraint / degradation / off / no-candidate no-call),
  boot-config mapping 1 case, client-grounding defaultRagJudge 2 cases.
- Real smoke test (llama.cpp `active-decision-model`): answerable scenario verdict
  `answer` (canAnswer 0.97; distractors did not fool the gate); unanswerable scenario
  verdict `ask_user` (canAnswer 0.0002).
- **Independent review fixes** (Tester; 1 blocker / 2 major / 6 minor / 4 nit, each
  verified before fixing): B-1 pure-read path `read-http.ts` `/ground` missed `ragJudge`
  (real db goes via Search Worker; agent-level override silently dropped) → wired like
  recall + regression anchor; M-1 `judgeConfidence`/`canAnswer` missing from
  GroundingPack/message metadata → all four observability fields surfaced end-to-end
  (single-point judgeMeta assembly); M-2 manageLocal child stdio discarded hid degradation
  warnings → `ready()` snapshot exposes rerank/ragJudge creation availability
  (`retriever.capabilities`) + parent-side readback announcement (mirrors the sqlite-vec
  precedent); m-1 narrowed try (mapping programming errors still throw) + out-of-range
  verdict fallback degradation + switch default; m-2 injection set for rescue aligns with
  the reviewed prefix (single-source payload cap `RAG_JUDGE_DEFAULT_MAX_CANDIDATES`;
  600-char excerpts vs full-text noted as give-up); m-3 `hint_suppress_inject` semantics
  honest (does not claim suppression when the inject set is empty); m-4 numeric contract
  (confidence/noul finite numbers + [0,1]); m-5 `AgentDefinition.knowledge` adds `ragJudge`
  type + run-assembly drops casts; m-6 docs/knowledge(.zh).md bilingual RAG post-judgment
  section and config-table row; n-1 symmetric root barrel exports; n-2 canAnswer surfaced;
  n-3 local-stack mode parameter; n-4 `tryCreateRagJudgeFromModels` single-source factory
  (shared by engine-thread/query-worker). Added test anchors: read-http forwarding
  regression, four observability fields, suppression semantics, protocol violation
  degradation, numeric domains, default payload cap, factory degradation, capabilities.

## v0.157.1 (2026-12-18)

### fix(knowledge): process shutdown no longer persists aborted state; paused sources no longer misreport "indexing" and offer "resume indexing"

- **Shutdown ≠ user abort**: `KnowledgeIngest.dispose()` previously called `abortJobs()`,
  persisting graceful shutdown (gateway SIGTERM/restart) as
  `knowledge_source_control.aborted=1` with nothing to resume after restart — all sources
  stalled forever (vectors stuck at 12099/12994, jobs stuck queued). Now it calls
  `jobControl.abortInMemory()` (interrupts the in-memory signal only, nothing persisted);
  `runJob` keeps `running` when `disposed` (not marked done/failed/cancelled), and the next
  boot reclaims it to `queued` via `reclaimOrphanRunningJobs`; `EmbedRunner` and
  `ensureEmbedJob` gain `disposed` gates. Real user-level abort (`abortJobs`) semantics
  unchanged and still persist across restarts.
- **View stats accounting**: `statsForSourceIds()` adds `abortedSources`;
  `jobsQueued`/`jobsRunning` exclude paused sources (frozen jobs of aborted sources were
  reported as "pending/indexing").
- **WebUI knowledge panel**: when all visible sources are paused `hasActiveIndexing=false`,
  the stats line shows "N sources paused", and the "Resume indexing" button condition
  includes `abortedSources > 0` (zh/en copy synced).
- Tests: knowledge-abort-persist adds 2 cases (dispose does not persist and restart
  resumes; paused-source stats), KnowledgeAdminPanel adds 1 case (paused state does not
  show "indexing" and shows the resume button).

## v0.157.0 (2026-12-18)

### feat(models): decision model support — models.decision + SystemOneClient (TypeSafe System One)

- **`models.decision` config** (a single slot alongside embedding/rerank):
  model/baseUrl/path/apiKey/headers/maxQuestions/timeoutMs + provider reference auth
  inheritance (`apiKey:""` = force no auth); suite→gateway five-way mapping (guard tests
  synced); schema regenerated; example entries (also replaced personal ports in rerank
  examples with llama.cpp default port examples).
- **SystemOneClient** (`capabilities/model-clients/systemone.ts`): `{state, questions}`
  requests (noul/choice/score typed questions), fail-fast pre-validation (≤16 questions /
  protocol limit 32, choice 2–255, score 2–10, non-empty instructions), full probability
  structures parsed as-is (probabilities/confidence/legend never recomputed or normalized;
  confidence semantically documented as distribution concentration), protocol atomicity
  check (any missing answer = protocol violation, throws). Auth headers consolidated into
  `auth-headers.ts` single source (shared with rerank, removing the duplicate
  implementation).
- **`systemone-from-models` factory**: enable criteria (any of model/baseUrl/provider
  clue; single-model hosting may omit model), provider reference inherits baseUrl/apiKey,
  missing baseUrl fail-loud, boot tryCreate warn degradation (call sites keep the current
  path).
- **WebUI decision section**: form + live composed preview (preview is the contract, same
  composition code as the client) + `PUT/DELETE /config/models/decision` + redacted view;
  config rollback L3 segment diff includes models.decision.
- **Real-call corrections** (llama.cpp Artemis-Decision-9B): score answer `probabilities`
  is an index→probability object (not an array) and `legend` is an index→description
  object — the parser accepts both shapes and preserves them as-is. Smoke PASS:
  noul/choice/score all return full probability structures (`usage.output_tokens` always
  0).
- Tests: systemone-client (request shape/validation/parsing/auth, 11 cases),
  systemone-from-models (3 cases), endpoint-url systemone (2 cases), config-apply decision
  (2 cases), WebUI decision section (1 case).
- **Independent review fixes** (Tester; 0 blocker / 1 major / 5 minor / 5 nit, each
  verified before fixing): M-1 WebUI save dropped unmodeled keys
  (`headers`/`provider`/`request`) → unified `mergeExtras` passthrough bag for the three
  forms (unmodeled keys preserved, redacted apiKey placeholder never written back); m-1
  protocol parsing adds cross-field consistency (choice∈probabilities, score∈0..n-1,
  distributions/legend aligned with criteria, confidence∈[0,1]); m-2 enable criteria
  consolidated into single-source `hasDecisionClue` (fixing the `??` empty-string
  short-circuit; same source in engine/server/frontend); m-3 embedding auth headers
  consolidated into `auth-headers.ts` (making the "single implementation point" claim
  true); m-4 constructor composition goes through `resolveSystemOneRequestUrl` single
  source (preview is the contract); m-5 harness public surface exports systemone;
  n-1/n-2/n-3/n-4 validation symmetry, reject empty-container state / negative timeoutMs,
  copy mentions provider, saving allowed when disabled.
- **Infrastructure root fix** (debt paid alongside): webui tsconfig previously
  type-checked engine/core sources under stricter settings (noUnusedLocals + ES2022 lib),
  so a clean build broke the incremental cache and surfaced all pre-existing dead code and
  lib differences — paths now point at the two packages' built declarations
  (dist/*.d.ts); consumers no longer type-check other packages' sources.

---

## Index

| Segment | Location |
|---------|----------|
| v0.157 | this file (current) |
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
