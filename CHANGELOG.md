# Changelog

Entries of the **current minor** only; every completed minor segment is archived under
[`changelog/`](./changelog/) (see the index at the end). New entries are prepended at the top
of the entry section — write rules live in `AGENTS.md` → Changelog Discipline.

---

## v0.141.6 (2026-12-10)

### feat(security): model-output leak circuit breaker (strike 3/10) + surface gated events in web/TUI

Closes the two follow-ups of v0.141.5.

**Leak circuit breaker** — same rule as the tool-side critical-block breaker
(3 blocks within a sliding window of 10, anti-bypass parity: benign outputs
occupy slots too, evicting old records without resetting). Unit: one slot per
model output; only `block` (withheld output) counts as a strike — `redact`
keeps the answer and `audit` only records, mirroring "critical only, not warn".
On trip: `shouldStopAfterStep` stops the run after the batch, `engine.end`
carries `stopReason='security_stopped'`, and the `runStopped` collect message
carries the self-heal verdict copy ("判定无法自愈…请由用户重新发起").

**Strike accounting is single-point at `onStepComplete`** (one call per step)
with a per-message WeakMap mark shared by both gate wiring points (the loop
passes the same message object to the event stream and the hook): each output
gets exactly one window slot and one `security.model_output.gated` event
regardless of which wiring point observed the violation first. The mark merges
scans by union (blocked wins; violation count takes the max so an audit-mode
rescan of unchanged content cannot double-count). Consequence: the
`security.model_output.gated` event now flows through `pendingSecurityEvents`
into the handle stream for **all** step kinds — the runner-side direct
`emitObserved` (which reached only observer/EventBus, invisible to web/TUI, and
double-fired for audit where content is unchanged) is gone.

**Self-heal feedback** (tool-side feedback symmetry): a blocked output on a
continuing run (tool batch, not yet tripped) gets an `engineHint` user message
with violation-type labels and strike progress ("最近 10 次输出内拦截 2/3，达 3
次将中止任务") — never matched text (descriptions embed matched fragments).
Blocked final text steps keep the block notice as the in-history signal.

**web/TUI surfacing** — all three consumers get a light notice branch for
`security.model_output.gated`, deliberately **not** reusing `security_blocked`'s
terminal handling (gated is not a stop gate; `isProcessing`/streaming state stay
untouched):
- web conversation adapter: system item (`blocked`/`warning`/`error` by action;
  terminal trips show the circuit-break copy);
- web runtime store: inspector field `lastModelOutputGated` (independent of
  `lastBlockedReason`, whose tool-block semantics must not be conflated);
- TUI: system line via the shared copy.
Shared copy `modelOutputGatedCopy` (zh/en) lives beside `securityBlockedCopy`;
the notice carries violation-type labels and strike progress only.

Regression pins: `tests/harness/model-output-strike.test.ts` (4 cases: 3/10 trip
with `should_stop` + `security_stopped` + `runStopped` copy + hint chain 1/3, 2/3;
window eviction by benign outputs without reset; redact/audit never strike;
dual-wiring single-event single-slot), adapter gated notices (3 cases), store
inspector (1 case), `modelOutputGatedCopy` unit. Verified: 6836 tests green,
`npm run typecheck` / `npm run lint` / build clean.

Known gaps unchanged from v0.141.5 (streamed previews, 100k scan truncation,
block-shaped content masking, `sanitized` channel). New: the TUI gated notice is
covered by copy unit + typecheck only (no TuiApp instantiation harness — same
coverage posture as the existing `security.blocked` TUI branch).

---

## v0.141.5 (2026-12-10)

### feat(security): wire the model-output gate (checkModelOutput) into the run loop

`checkModelOutput` (sensitive-data patterns + deterministic prompt-leak fragment
matching) previously had **no production call site** — the gap noted in v0.141.4
is now closed. Deterministic checks only (no LLM judging): verbatim prompt dumps
and secret-shaped spans are caught; paraphrased leaks are out of scope by design.

**Wiring** — one disposition implementation
(`harness/governance/security/model-output-gate.ts`) at two idempotent points,
because tool-call steps announce `assistant_message` **before** `onStepComplete`
(agent-loop "announce before tool events") while text steps finalize inside it:
run-agent `onStepComplete` (text steps + step summaries) and the runner's event
loop **before incremental persist** (tool steps — the gate mutates the shared
message object before any serialization, so `sessions/*.jsonl` never sees the
raw text; verified by a probe-store regression test asserting every
`syncMessages` payload).

**Disposition by violation type + range** (intentionally different from the
tool-output severity gate — model output is a display surface):
`prompt_leak` → withhold the finalized text (block notice carries only type
labels and a count — the gate never echoes matched text, whose descriptions
embed the first 30 matched chars); violations with `range` → per-span masking
`[redacted]` with overlapping ranges merged first (a raw `api_key=…AKIA…` double
hit used to swallow legitimate trailing text); everything else → pass + event.
`SecurityCheckResult.enforce?: 'block' | 'audit'` (new, filled by every
DefaultSecurityGuard check) makes `audit` deployments record-only, as documented
on `SecurityGuardConfig.enforce`. A guard throwing degrades open with a warn
(never kills the run).

**Events**: model-output gates emit the new registered event
`security.model_output.gated` (action / types / count; no content) — never
`security_blocked`, whose semantics (stopReason candidate, "tool call blocked"
copy, TUI terminal handling) would mislabel audit/redact and race the run's
stop attribution. Baseline is the run-scoped assembled system prompt passed
explicitly (`checkModelOutput(output, systemPrompt)`; third-party guards should
prefer the parameter — ignoring it falls back to the shared `setSystemPrompt`
value and keeps the concurrent-run interleaving risk).

Known gaps (deliberate): `llm_stream_delta` previews already streamed cannot be
recalled; >100k outputs share the existing truncation scan blind spot;
non-string content is only whole-replaced on `prompt_leak` (masking is
string-span based); `sanitized?: string` is not consumed (semantics undefined);
web/TUI surfacing of `security.model_output.gated` and repeat-leak strike
termination are follow-ups; the tool-output channel's block notice still echoes
matched descriptions (pre-existing).

Regression pins (`tests/harness/model-output-guard.test.ts`, 11 cases): real
DefaultSecurityGuard end-to-end leak trip (echoed system message → withheld),
tool-step leak covered at both wiring points, run-scoped baseline equals the
actual sent system message, span masking, overlapping-range merge, audit
record-only, third-party degenerate shapes (empty violations), the persist
probe, and the tool-output empty-violations path (shared
`worstOutputViolation` crash fix). Verified: 6827 tests green,
`npm run typecheck` / `npm run lint` / build clean.

---

## v0.141.4 (2026-12-09)

### fix(security): leak baseline is now the run's effective template prompt

`SecurityGuard.setSystemPrompt` — the prompt-leak baseline consumed by
`checkPromptLeak` — was only synced inside the persona-resolver branch of
`SessionAwareRunner.handle`. Runs driven by `RunConfig.systemPrompt` (delegated
child runs: persona + orchestration directive + parent marker) skip that branch,
so their baseline stayed at the build-time seed: persona hot-edits went stale and
the composed delegation segment was never covered at all.

The baseline is now fed from **one point after `basePrompt` is final** and equals
the run's effective template segment (`RunConfig.systemPrompt` / resolver persona
/ build fallback — every branch, value-verified against the resolver path).
Explicitly **not** fed: assembler layers and session injections (template-level,
not "current session"). Empty template clears the baseline (`''`); note
DefaultSecurityGuard only runs leak detection for baselines > 50 chars (existing
threshold).

Contract clarification (behavior change for embedders):
`SecurityGuardConfig.systemPrompt` is now documented as a **build-time seed**,
not a per-run override — the per-run feed overwrites it (the resolver path
already did so for file-persona agents; now consistent for all paths). A fixed
baseline requires injecting a custom guard via `builder.security()`.

Known gaps (documented at the feed site, deliberately out of this change):
`checkModelOutput` has **no production call site** — the output gate is not
wired into the run loop (`arch/overview.md` OutputGuard row overstates this), so
prompt-leak detection cannot fire yet regardless of baseline; and the baseline
is agent-scoped single-value state on a harness shared across sessions —
concurrent runs with differing templates can interleave (harmless while the gate
is unwired; needs run-scoped baseline when wiring it).

Regression pins (`tests/harness/security-guard-prompt-sync.test.ts`, spy guard
via `builder.security()`): delegation-shaped `RunConfig.systemPrompt` feed (built
with the production `buildChildSystemPrompt` composer), file persona, inline
persona, resolver-failure fallback, never-had persona build fallback — each
asserting the exact feed sequence (single call) and run completion. Verified:
6816 tests green, `npm run typecheck` / `npm run lint` clean.

---

## v0.141.3 (2026-12-09)

### fix(delegation): delegated child runs now carry the child agent's own persona

Delegated child agents were running **without any persona**. Two root causes
stacked on one pipe:

1. `DelegatableAgent.persona` (string channel) was fed the wrong value at every
   wiring site: Gateway (`gateway.ts`) and `run-serve-child.ts` passed
   `typeof agent.persona === 'string' ? … : undefined`, but
   `resolveAgentDefinition` always produces an `AgentPersona` **object** — so it
   was `undefined` every time; `config-bridge` passed the persona **directory
   path**, which `buildChildSystemPrompt` would have spliced verbatim into the
   prompt.
2. The orchestration directive (arch/delegation-contract.md §9.4:
   `systemPrompt = template persona + directive`) occupies `RunConfig.systemPrompt`,
   which makes `SessionAwareRunner.handle` skip the disk persona resolver
   (it only resolves when `!basePrompt`). The directive displaced the persona.

Fix (option A — §9.4 composition kept): persona **content** is now resolved
from the child runner itself (`SessionAwareRunner.resolvePersonaNow()`, the same
source normal runs use — file persona re-read per call with hot-update
semantics, inline `systemPrompt` otherwise). The empty-value semantics mirror
`handle` branch by branch (hot-deleted → empty; never-had → keep the build-time
fallback). Resolution failures **propagate** and the delegation wiring
(`resolvePersonaOf`) degrades explicitly to a persona-less child with an
`agentId`-attributed warning — a persona outage no longer fails the delegation.

**Public API change**: `DelegatableAgent.persona?: string` is **removed**;
persona derivation is internal (`wiring` reads the attached runner directly),
so new attach sites cannot forget to wire it. Embedders constructing
`DelegatableAgent` must drop the `persona` field.

Regression pins (`tests/harness/delegation-persona.test.ts`): file persona
content + hot edits, inline systemPrompt, hot-delete → `''`, never-had → build
fallback, resolver failure propagation, `createChildRunExecutor` composition
(resolved persona + directive + parent marker), and an attach → dispatch bridge
case covering both the happy path and the degrade path. Verified: 6811 tests
green, `npm run typecheck` / `npm run lint` clean, `arch/check-sync.sh` green.

Known limitation (pre-existing, unchanged): runs that fall back to the default
tools prompt as "persona" can claim tools the rights-capped tool face no longer
offers — equal for normal and delegated runs.

---

## v0.141.2 (2026-12-09)

### test(memory): de-flaky the poison-entry rotation case (9R-a follow-up)

`cognition-name-key-alias.test.ts` 「毒条目不阻塞队列」went red on CI and
passed on rerun — a coin-flip test, not a product regression. Root cause:
the case relied on admission order to fix the rotation-queue order, but
back-to-back `admitConcept` calls land in the same `Date.now()` millisecond
and concept ids are random UUID slices (`AgentDatabase.generateId`), so
`ORDER BY updated_at ASC, id ASC` tiebreaks on a random id — L1/L2's
first-in-queue role swaps ~50% of the time and the final assertion
(L1 stays at `embedding_version = 0`) fails when L1 gets processed second
and succeeds. The product path (failures rotate to the queue tail, retried
next batch) behaved correctly in both orders.

Fix: the fixture pins the two rows' `updated_at` explicitly, making the
queue order deterministic. Verified: 5 consecutive runs green
(previously 1 local + 1 CI failure observed), `tests/memory` 508 green.

---

## v0.141.1 (2026-12-09)

### chore(schema): commit regenerated octopi.schema.json missed by the v0.139/v0.141 batches

The config-surface additions of the semantic-pipeline batches
(`semanticMatchThreshold`/`semanticFullHitThreshold` in v0.140.0;
`warnNodes`/`warnEdges` in v0.141.0) edited Zod in
`config-schema/substrate.ts` but the regenerated `octopi.schema.json` was
never included in those commits — the editor-autocomplete/validation schema
lagged the source of truth. Regenerated via `npm run generate:schema`;
the delta is exactly those four optional fields (example stays valid —
no field is required). Found during the changelog archive review.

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

## Index


| Segment | Location |
|---------|----------|
| v0.141 | this file (current) |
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
