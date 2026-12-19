# Memory

> **Language note**: This English edition is the **working authority**. The Chinese translation is [`memory.zh.md`](./memory.zh.md). Keep both in sync.
> Layer 6 of the eight-layer context. Still improves future decisions and behavior after the conversation window (Information) is gone.  
> Aimed at integrators and product readers; implementation details live in source and internal specs.

---

## 1. Core Ideas

| Axiom | Meaning |
|------|------|
| **The unit is a proposition** | What is recorded is a checkable, actionable proposition — not a summary, counter, or activity log |
| **Better empty than noisy** | Zero entries is legal. Content with no evidence, no anchors, and no effect on future behavior must not enter the store |
| **Many writers, one admission gate** | Agent self-writes / subsystem backfill / admin API all pass the same gating and confidence rules |
| **Intent to the LLM, enforcement in code** | “Is this worth remembering?” and “which class is it?” are model judgments; shape, provenance, and safety are enforced by code |
| **Confidence is earned** | Tentative at write time, reinforced by retrieval and time; no manual “confirm” UI required |

Memory is **not** a conversation backup, not a task list, not an external document store. Those belong elsewhere (Session / Tasks / Knowledge).

---

## 2. Value Model: Three Proposition Classes

| type | Answers | Examples |
|------|------|------|
| **fact** | What is true now | Environment facts, settled technical choices, project conventions confirmed in session |
| **method** | How to handle similar problems more effectively | Situation → action → reason (reusable practice) |
| **norm** | How we should / should not act later | Behavior switches (“never commit octopi.json”) |

Do not store: open loops (in-progress tasks), external static material, persona/platform rules, secrets, statistical sentences (“there are 3 constraints”).

**Freshness**: every memory has **`recorded` (when it entered the store)**; time-sensitive facts may also carry **`as of` (when the proposition held)** — distinguishing “when we wrote it down” from “what was true then”. Both recall paths (MemoryLayer injection / `memory_search`) include these times for comparison with Runtime’s `Current datetime`.

---

## 3. Write Path

```text
                    ┌─ Agent salience → memory_store (primary channel)
User / session ────┼─ Steward.backfill (after convergence; can be disabled)
                    └─ Admin API / integrators
                              │
                              ▼
               Slots: type / proposition / evidence
                    / future_use / anchors / channel
                              │
                    confidence tentative + structural gates
                              │
                              ▼
                       MemoryStore (agent.db)
```

The **primary channel** is guided by the product constitution (system preamble): write only on salience hits (preferences / constraints / decisions / fail→fix / stable facts / explicit user request). Zero entries is normal.

**Backfill (`Steward.backfill`)** after session convergence (hard end / idle drift) extracts missed propositions from Session originals; disable with `memory.backfill.enabled: false` to save LLM cost.

**Gating (structural)** rejects: empty propositions, too short/too long, no evidence, fake evidence, statistical sentences, activity logs, no retrieval anchors, injection shapes, secrets, and similar. Rejections carry a reason code and are observable.

**Confidence (channel tentative)** sets `status` at write time:

| status | Meaning |
|--------|------|
| `shadow` | Searchable, **not injected** into system by default (hypothesis-level) |
| `active` | Recallable and injectable |
| `strengthened` | Reinforced by time/use; looser injection |

---

## 4. Read Path

| Path | Behavior |
|------|------|
| **MemoryLayer** | Recalls active/strengthened for the current task and splices them into the system prompt (each with `recorded` / `as of`); excludes shadow / deleted |
| **`memory_search`** | LLM-initiated retrieval; includes shadow (weak leads); excludes deleted; results carry `recordedAt` / `asOf` |
| **`memory_store`** | Write; optional `as_of` (when the proposition held) and `supersedes_id` to replace outdated conclusions (soft-deletes the old entry) |

Division of labor with **`session_search`**: Memory = distilled propositions; Session = originals and process.

**Relevance floor (better empty than noisy)**: the vector path filters by cosine similarity, ranked as `similarityWeight·sim + (1-w)·(importance×confidence×decay)`; the keyword path requires hit score ≥ `minKeywordScore` (default 3; CJK sliding-window bigrams get half weight). No hits returns empty; when embedding succeeds but fails the floor, keyword fallback is **not** used. Config under `memory.retrieval`.

The floor itself is **calibrated per deployment**, not a fixed constant (a cosine that means "noise" differs by embedding model and corpus): an offline irrelevant-question set (bundled cross-domain trivia, ~150 questions; replaceable via `calibration.querySet`, ≥30 questions) is scored against the live corpus and the P95 of its best scores becomes the floor. Recomputation is triggered by model change, corpus growth (≥1.5×), or age (14d) — corpus/age recomputes cost zero embedding calls (question embeddings are cached per vector-space signature), while a model change re-embeds the question set once. An explicit `minSimilarity` (config or query) always wins over the calibrated value — calibration only fills the "nobody configured it" gap, so the config sample deliberately omits `minSimilarity` (set it only to pin the floor manually). Config under `memory.retrieval.calibration`.

**Anchor exact-hit bypass** (identifier recall; vector path only): when the query exactly hits an entry's `anchors` (path / version string / uppercase error code such as `EPIPE` — whole-token match for Latin, whitespace-insensitive substring for CJK), that entry is re-admitted even below the floor — capped at `anchorBypass.limit` (default 2) per query and ranked after vector hits; anchor hits that pass the floor get a small rank boost (`limit: 0` disables re-admission but keeps the boost). This is a retrieval bypass, **not** keyword backfill; generic short anchors (`git`, `拍板`) never bypass. It governs recall independently of `minSimilarity` (that knob is the cosine floor only). Config under `memory.retrieval.anchorBypass`.

**Recall telemetry** (local measurement only): `near_miss` samples (entries that fell in `[floor−δ, floor)` on vector retrieves with a floor > 0, δ = `nearMissDelta`), `anchor_bypass` firings (recorded per *admit* — a hit can still be cut by `limit`; anchor identity is kept as a hash, not raw text), and a top-1 cosine histogram. The sample table rotates per kind (≤1000 rows and 30-day TTL — both module constants); the histogram is a cumulative per-signature aggregate (no window), bumped only by retrieves that actually produced results. All of it stays in `agent.db`, never enters Memory/Cognition, never leaves the machine. A daily `memory.steward.calibrate` batch task recomputes a stale floor for idle deployments (backstop to the lazy retrieve-path trigger), recomputes early when the near-miss rate crosses `nearMissWarnRatio`, and reports "floor possibly too high" without auto-lowering it.

**Recall query**: default = the latest user message; if that utterance is a pure acknowledgment (“continue”, “ok”), look back at most 2 earlier user intents and splice task-topic clues (open goals + current step). A standalone new question uses only that sentence, without task/context bleed.

**Recall injection gate (`memory.recallJudge`)**: when a **decision model** is configured (`models.decision`, TypeSafe System One), every recall that passes the confidence floor is further gated before injection — each candidate is scored `adopt` (inject as-is) / `demote` (inject last, marked `⚠ 降权`, cut first under budget pressure) / `drop` (not injected; nothing is lost — `memory_search` still surfaces it). The gate runs on the **injection path only**: explicit `memory_search` is never gated. **Batched partial gating** (2026-12-19 local calibration): judging runs as serial mini-batches (2 questions per batch, each batch's state carrying only its own candidates — state size dominates per-question cost: a 3-question batch costs ~4.2s with 3 candidates vs ~15.2s with 16) within one total time budget (`recallJudgeTimeoutMs`, default 8s, hot ≈ 2 batches = top 4 candidates covered). Whatever fits is judged; whatever does not is left ungated (= injected as-is). Per-batch verdicts are individually protocol-verified; a failing batch (call error / timeout / protocol violation) is dropped and judging stops — its already-verified verdicts still apply. Only when a round yields zero verdicts and a failure occurred does the judge throw, degrading the whole round to today's ungated injection (warn; the recall is never thinned because the gate broke). A batch failure inside a round that already produced verdicts is warned once per round (`[Memory] recall judge batch failed after N judged`) and does **not** enter the consumer's consecutive-failure backoff — partial verdicts still apply, so back-firing would only discard good judgments. **Conservative mapping**: a `drop` verdict with confidence below `0.8` is treated as `demote` — dropping an entry silently loses a user directive, demoting only adds marked noise (local 9B measurements: marginal entries get `drop` verdicts in the coin-flip confidence band). `auto` (default) = gate whenever `models.decision` is configured; `off` = never. Cost on a local 9B: ~3–4s per 2-question batch hot (query = the user question body via the canonical envelope parser, capped at 500 chars — slimmed 2026-12-19 after full-size state measured 6–9s per batch; the layer query is envelope-stripped and already capped at 600, the recall judge trims the joined main+fallback query to 500), minutes when the model is cold-loaded — the agent wiring fires a best-effort warmup probe at startup so the cold load lands in idle time. Candidates beyond the 16-candidate input ceiling in one turn are left ungated (= injected as-is).

---

## 5. Governance (`Steward.govern`)

On a schedule (default daily) it “tidies the shelves” of the memory store and **does not create new propositions** (the one exception: the semantic sweep's duplicate merges consolidate existing entries into a canonical one — see below):

1. **Continuous decay** — lower `decayFactor` on per-type idle curves (method goes stale faster; norm is more stable)
2. **Soft delete** — junk re-check, shadow expiry, long-unused, capacity overflow, near-duplicate merge (`winnerId` auditable)
3. **Protect list** — high-confidence user instructions, recently strengthened entries, high-scoring norms, safety/environment tags are not casually deleted
4. **Earning** — entries still retrieved get weak reinforcement; shadow entries retrieved multiple times can promote to active

Soft-delete only, recoverable, dry-runnable. Governance signals do not pollute the main session.

**Semantic sweep (conflict adjudication)**: beyond the deterministic rules, the govern pass periodically sweeps for *semantic* duplicates and contradictions (an embedding funnel pairs candidates; text similarity only screens, never decides). Each pair is adjudicated `duplicate` / `contradiction` / `ok` — by the **decision model** when `models.decision` is configured (one request per pair: the request's `state` carries only that pair's dossier and exactly one question — the server re-prefills the shared state for every question, so packing many pairs into one shared state multiplies cost by the question count), falling back to the existing **LLM** adjudication when the decision model is absent or every pair fails (`adjudicator: 'auto'` default; `'llm'` forces the LLM path). A single pair whose request fails (timeout / protocol violation / budget exhausted) is **deferred** — recorded as conservative `ok` with `deferred: true` and re-proposed next run — without sinking the rest of the batch; only when *every* pair is unavailable does the batch fall back to the LLM path. Verdicts follow a conservative mapping: a `duplicate`/`contradiction` verdict with confidence below `adjudicateMinConfidence` (default 0.8, calibrated on 36 real pairs — executed precision ≈93%, misjudged pairs are only delayed — executed as `ok`, re-proposed next run) is executed as `ok` (nothing merged or superseded). **Known residual**: occasional high-confidence misjudgments pass any threshold, and the `duplicate` class is the weakest (7/12 in calibration) — the `dryRun` report is the last line of defense; human spot-check before enabling real deletion. **`dryRun` stays `true` by default**: the sweep reports every verdict with its confidence for human spot-check before any real merge/supersede is enabled. Duplicate merges fall back to the template entry's text as the canonical proposition (decision verdicts carry no merged text). Cost: one small request per pair (~3s per pair on a local 9B; ~600 tokens billed per pair vs ~4.3k for the old shared-state shape) inside a total budget `adjudicateTimeoutMs` (default 120s; each pair's timeout is capped at twice its fair share of the remaining budget so one hung pair cannot starve the rest). Tuning lives in the subsystem config `metadata.config.semanticSweep` (`adjudicator`, `adjudicateMinConfidence`, `adjudicateTimeoutMs`, `adjudicateMaxBatch`, `candidateBand`).

**Trigger times (backfill)**: immediately on hard session end (close / `/new`); idle drift (default 20min); coverage-gap scan as a backstop. Dedup via a coverage table avoids burning LLM cost twice.

---

## 6. Configuration

```json
{
  "memory": {
    "profile": "embedded_interactive",
    "backfill": {
      "enabled": true,
      "idleDelayMs": 1200000,
      "gapScanMs": 21600000,
      "minUserTurns": 2
    },
    "decay": {
      "typeParams": {
        "method": { "idleDays": 21, "factor": 0.93, "min": 0.1 }
      }
    },
    "health": {
      "intervalMs": 3600000,
      "shadowBacklogLimit": 50,
      "limits": { "fact": 200, "method": 100, "norm": 150 }
    },
    "confidence": { "injectMinScore": 0.55 },
    "recallJudge": "auto",
    "recallJudgeTimeoutMs": 8000,
    "retrieval": {
      "similarityWeight": 0.65,
      "minKeywordScore": 3,
      "anchorBypass": { "enabled": true, "limit": 2, "rankBoost": 0.05 },
      "nearMissDelta": 0.05,
      "calibration": { "enabled": true, "quantile": 0.95, "minCorpusSize": 20, "maxAgeDays": 14, "sizeChangeRatio": 1.5 }
    },
    "gates": { "maxLength": { "fact": 400, "method": 500, "norm": 300 } }
  }
}
```

| Key | Role |
|----|------|
| `profile` | Channel prior (`personal_assistant` / `embedded_interactive` / `embedded_headless`) |
| `backfill.enabled` | Auto-backfill switch (default on); does not affect govern |
| `decay.typeParams` | Decay idle / step / floor per fact/method/norm |
| `health.*` | Inventory levels / shadow backlog probe thresholds (governance dual pulse) |
| `confidence` / `gates` | Injection score floor, structural lengths |
| `retrieval.*` | Retrieval relevance floor and hybrid ranking (auto-injection better empty than noisy); `anchorBypass` = identifier hard-match re-admission below the floor; `calibration` = per-deployment floor measurement |
| `recallJudge` / `recallJudgeTimeoutMs` | Recall injection gate (decision model `adopt`/`demote`/`drop` before injection; `auto` (default) = gated when `models.decision` is configured, `off` = never; total judging budget per turn, default 8s — batched partial gating, judged top-down until the budget runs out) |

---

## 7. Boundaries

| Not Memory | Belongs to |
|-------------|------|
| Conversation originals / process | Session (`session_search`) |
| In-progress tasks / open loops | Session Tasks |
| API docs, static material | Knowledge |
| Persona, tone, platform rules | Persona / Constitution |
| Second-pass distillation of thinking patterns | Wisdom / Cognition (internal formation spec, not public) |

Persistence is **per-agent** `agent.db` (built-in `node:sqlite`, Node ≥ 24). Memory shares the database with Cognition/Wisdom but uses different tables; **memory.steward writes Memory only**; Cognition is derived from propositions by `cognition.steward.conceptualize`.

---

## 8. Quality Bar

1. Prefer zero memories over one entry with no evidence, no anchors, and no effect on future behavior.  
2. The unit is a proposition, not a summary.  
3. Intent understanding does not go into regex; structural enforcement does not guess semantics.  
4. All writers share one gate; governance is auditable, soft-deletable, recoverable.

---

## Related

- Knowledge (exogenous corpus): [docs/knowledge.md](./knowledge.md)
- Layer contracts and system assembly: `docs/context-layer-contracts.md`
- Architecture overview: `docs/architecture.md`
- Implementation entry: `packages/engine/src/harness/memory/`
