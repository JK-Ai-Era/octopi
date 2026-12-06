# Changelog

Entries of the **current minor** only; every completed minor segment is archived under
[`changelog/`](./changelog/) (see the index at the end). New entries are prepended at the top
of the entry section — write rules live in `AGENTS.md` → Changelog Discipline.

---

## v0.137.29 (2026-12-07)

### docs: drop the Embeddable qualifier across the repo

Category-word decision (2026-12): the only category word is **Agent Engine /
Agent 引擎**. The "Embeddable / 可嵌入" qualifier is retired — while the bare
category word is still unclaimed, a qualifier only self-segments the product
and gives up the word position. Swept `README.md`/`README.zh.md`,
`docs/north-star.md`/`.zh.md`, `AGENTS.md`, the `@octopi-agent/engine` README
and package description, the `src/index.ts` and `packages/engine/src/index.ts`
headers, and the core README heading (可嵌入门禁 → 依赖门禁). Historical
changelog entries are not retro-edited, and the knowledge subsystem's
technical `embeddable` (vectorizable) flag is not a category word.

Also lands two small memory-doc corrections from the same working batch: the
`Steward.govern` cadence is documented as daily (matches
`memory-steward/govern/config.yaml` → `interval: 86400000`; the old "1h" was
wrong), and the README memory paragraph drops the "zero memories" aside.

## v0.137.28 (2026-12-06)

### docs: give the secret-redaction traps their own KNOWN-ISSUES section

The secret-redaction trap list sat under "Knowledge external-source outbound"
next to the `credential_bindings` bullet, which misfiled a cross-cutting
tool-result concern as a knowledge-outbound issue. It now lives in its own
"Secrets / credential redaction" section (+zh). Also fixes a comment/layout
slip in `credentials/store.ts` (`findByScope`).

## v0.137.27 (2026-12-06)

### fix(engine): register env-sourced credentials at vault open; scrub registry is process-lifetime (SEC-17)

- `secretMode: 'env'` values now enter the redaction registry at
  `CredentialStore.open` / `set` instead of only at first `resolve` — a future
  tool that surfaces process env would otherwise echo them unscrubbed. (Known
  context, verified case by case: the built-in shell tool spawns with a curated
  PATH-only environment and privileged exec scrubs env; plugin tools run
  in-process and could still surface env values, which is exactly what this
  registration defends against. This is preventive registration, not a fix for
  a demonstrated leak.)
- The redaction registry drops its 24h TTL: entries live for the process
  lifetime. The TTL's only effect was silently resuming leaks in long-running
  processes (rotated-away and env-sourced values stopped being scrubbed after
  24h). Registry growth now comes only from secret rotation (Set-deduplicated,
  one or two entries per rotated value); matching cost is linear in that count
  with the sort cached until the next registration.
- `secretEnv` is trimmed on write so lookup, resolution and registration share
  one naming convention (a whitespace-padded variable name previously resolved
  to nothing while its trimmed value could still get registered).
- `docs/KNOWN-ISSUES.md` (+zh) is trimmed to the outward-facing traps only;
  internal boundaries live in the `secret-registry` module docs. This also
  corrects the previous entry's inaccurate claim that shell commands can read
  env-sourced secrets (shell child env is PATH-only by design).

## v0.137.26 (2026-12-06)

### fix(engine): redact credential echoes at the tool-result exit by value (SEC-17 batch 2)

The remaining SEC-17 leak channel was the echo channel: a server (or page, or
file) can send a resolved secret back inside a tool result, where it would
reach the model context, session storage and llm-request dumps. Key-name
redaction cannot close it — an echo has no known field names — so the redaction
is value-based and registry-bound, never heuristic:

- `CredentialStore.revealSecret` (the single plaintext-materialization point
  per process, shared by `reveal`/`resolve`) registers each resolved secret in
  `governance/credentials/secret-registry`; `resolve` additionally registers the
  composed request-header values (basic-auth's base64 form contains no plaintext
  substring) and their prefix-stripped tokens. Registration is in-memory, never
  persisted.
- The loop's tool-result exit scrubs registered values out of tool results,
  error texts and partial outputs before they reach observers, `tool_end`
  events, the transcript and every downstream serializer — one injected
  `scrubToolResult` hook (`AgentLoopConfig`), wired once in `run-agent`, applied
  symmetrically on both execution paths including immediate (validation /
  admission-failure) results and `afterToolCall` rewrites. Matching is literal
  (longest-first, plus the URL-encoded variant), so unregistered values such as
  hashes and UUIDs are never touched by shape heuristics; an already-registered
  low-entropy value can still over-redact coincidental substrings.
- Known boundaries (full list in the `secret-registry` module docs):
  truncated, custom-transformed or chunk-split echoes are not matched; secrets
  shorter than 8 characters are never substring-redacted; non-plain containers
  are not walked; secrets that never pass through credential resolution
  (user-pasted text) are outside the registry; worker-side resolution (knowledge
  ingest runs in the Writer Worker thread) does not register in the main
  thread; hook observation points (`onToolCallComplete` / `after_tool_call`
  params) see pre-scrub results (covered by the existing OP-PLUGIN
  audit-desensitization item). The outward-facing traps are listed in
  `docs/KNOWN-ISSUES.md` (+zh).
- Tests cover registration (bearer + basic forms), result/error/partial-output
  scrubbing with zero plaintext in transcript/events/replay, the run-agent
  wiring and caller-scrub composition (drift guards), the sequential immediate
  path and `afterToolCall` rewrites, and the boundaries (short values,
  URL-encoded variants, zero shape-heuristic hits).

Existing persisted plaintext (sessions/events/dumps) is batch 3 and still under
discussion; credential rotation is recommended independently of it.

## v0.137.25 (2026-12-06)

### fix(engine): keep credential injection out of the transcript (SEC-17)

`http_request` credential injection used to write resolved auth headers in
place into `args.headers`, and `args` aliases `toolCall.arguments` — the
transcript object that feeds session storage (`toolCalls[].arguments`), tool
events (`tool.exec.*` args) and every replayed model request. A GTM session
left the dev.to API key verbatim in 150+ persisted spots and the model copied
it onward once. Two layers close the channel:

- `http_request` merges resolved credential headers into a working copy of
  `args.headers`; `args` is never mutated. Explicit-header override semantics
  ("credential as base, explicit headers win", case-insensitive) are unchanged.
- The loop now hands the whole tool-argument pipeline a `structuredClone`d
  working copy of `toolCall.arguments` at pipeline entry (before `before_tool_call`
  transforms / `prepareArguments` / validation / the handler), so no handler or
  plugin tool can reach the transcript object through its arguments again; the
  plugin hook `call` view is a deep copy for the same reason. Guard/validation
  consumers share that one working copy with the handler. A provider-supplied
  argument object that is not structured-cloneable fails loud as a single
  tool-call error instead of executing with it.
- Observable change for embedders: `prepareToolArguments` / `beforeToolCall` /
  `afterToolCall` callbacks and plugin `before_tool_call` / `after_tool_call`
  hooks now receive working copies — in-place mutation of arguments no longer
  lands in the transcript. The sanctioned transform path (returning a value) is
  unchanged.
- Tests: injection keeps `args` secret-free with override semantics intact
  (SEC-3 suite) and a mutating handler leaves `toolCall.arguments`, the message
  transcript and replayed model requests untouched
  (`tests/loop-args-isolation.test.ts`, incl. batch continuation on an
  unclonable argument).

Scope note: this closes the credential-injection channel only. Value-based
result redaction (echo channel) and cleanup of already-persisted plaintext are
batch 2, still under discussion in `arch/security-open-issues.md` (SEC-17).

## v0.137.24 (2026-12-06)

### feat(webui): rework the skill review face — own settings tab, queue triage, wrapping

The skill review queue was crammed into the Agents tab as raw flex rows: long
summaries wrapped unbounded, submission status showed as bare English tokens,
and a long SKILL.md preview line widened the whole page.

- Skill review moves out of the Agents tab into its own settings tab; the panel
  keeps its per-agent selector and review/enable semantics unchanged.
- Queue rows become a structured grid (skill id / status badge / single-line
  clamped summary with tooltip / fixed action column). Submission and registry
  statuses render as localized badges (pending / approved / rejected); unknown
  statuses still render raw instead of being swallowed.
- Queue triage: an "All / Pending only" filter, and per-skill folding — each
  group shows only its newest submission (`createdAt` desc, stable on ties) with
  an explicit "N earlier" expander; historical revisions stay previewable and
  adjudicable against their own submission id.
- Settings pages get one content padding (`.settings-card`, 20px/24px aligned
  with `.set-panel`): Appearance / Service / Browser and the skill review page
  no longer hug the card edges. `.panel` itself is untouched (it also serves
  chat tool cards and onboarding).
- Long unbroken content in the preview (SKILL.md frontmatter URLs, file paths,
  finding messages) wraps (`pre-wrap` + `overflow-wrap: anywhere`), and the
  settings scroll container takes `min-width: 0` so no future long line can
  widen the whole page again.

## v0.137.23 (2026-12-05)

### fix(config): stop defaulting the `skills` allowlist on agent creation

Creating an agent (WebUI wizard and `octopi agent new` CLI wizard) copied the
role preset's skill-bundle ids into `agents[].skills` / the registry definition,
silently turning a preset bundle into an allowlist. Any skill later dropped into
the agent's skills directory then never reached the index until the allowlist
was hand-edited — a manual copy looked broken.

- New agents no longer get a `skills` key by default: discovery enables every
  skill in the directory (shared layer + per-agent override). The allowlist
  remains a first-class explicit narrowing knob (`agents[].skills`).
- Preset skill bundles are still materialized to `skills/<id>/SKILL.md` at
  creation; only the config/definition allowlist default is dropped (both the
  WebUI create payload and the registry `definition` JSON).
- `octopi init`'s default agent already omitted the key; unchanged. Existing
  agent configs are untouched.

## v0.137.22 (2026-12-05)

### refactor(config): drop the dead `contextEngine` key from agent definitions

**BREAKING (config):** registry agent definitions carrying `contextEngine` are
now rejected (`"contextEngine" is host-governed and not allowed in agent
definition`). Delete the key if you have one: it has been accepted and silently
ignored since v0.7.1 and never had a single consumer. The only effective surface
is the global `config.contextEngine`. No migration is offered on purpose — the
key never did anything, so no working definition can depend on it.

- `AgentDefinition.contextEngine?: string` removed from the type (it never
  matched the real `ContextEngineConfig` object shape, was never mapped by
  `resolveAgentDefinition`, and no code ever read it).
- Registry definition whitelist is now `name/description/model/persona/tools/
  skills`; the whitelist previously blessed the dead key by copying the type
  surface without checking for consumers.

## v0.137.21 (2026-12-05)

### fix(security): `tools.allow/deny` is enforced at the Agent tool face — bare `agent.run()` included

The policy funnel only lived in `SessionAwareRunner.filterToolsForSessionRights`.
`Agent.run()` consumed the unfiltered tool list, so a config-created agent
honoured `tools.allow/deny` on the runner but not on the bare library path
(`build({ mode: 'core' })` + `agent.run()`, README's documented entry).

- `isToolFacePermitted(name, source, policy?, rights?)` — new single source for
  the tool-face gate (plugin-source default + name/capability funnel), shared by
  the runner (with session-rights intersection), the Agent face and prompt
  rendering. Runner semantics are unchanged (literal extraction).
- `Agent` takes `toolPolicy`; `run()` filters the LLM tool face through the gate
  whenever a policy is declared. No policy = mechanism layer: the mount face is
  untouched and the execution gate remains the boundary for plugin tools.
- The mount surface (`agent.context.tools`, `security.setRegisteredTools`) is
  deliberately **not** filtered — locked contract: denial surfaces at the LLM
  face and at execution, not by unmounting.
- `RuntimeToolContextProvider` seeds `agentToolPolicy` so the execution gate sees
  the same policy as the face (review M1: a policy-allowed plugin tool is now
  actually executable on bare `agent.run()`, not just visible).
- The default system prompt is generated after all tools register and renders
  the filtered face (review m3): it no longer advertises tools the agent cannot
  call.
- Docs: `docs/plugin-system.md` + `.zh.md` describe the enforcement boundary.

## v0.137.20 (2026-12-05)

### fix(subsystems): subsystem tool face = the process-wide tool universe

`tools.mode: full` resolved subsystem tools with a hardcoded
`listForAgent('default')`, and `subset` looked names up in the global layer only
(`getTool(name)`). Agent-mounted plugin tools were therefore invisible to
subsystems unless the agent happened to be named `default`; `subset` silently
skipped names it could not find and quietly degraded the subsystem.

- `ToolBus.listAll()` (new): global registrations ∪ every per-agent mount — the
  tool universe a process-wide consumer should see. **BREAKING (types):**
  external `ToolBus` implementers must add `listAll()`.
- `resolveTools`: `full` uses `listAll()`; `subset` resolves against the same
  universe and **fails loudly** (`subsystem_tools_unresolved: …`) at first
  trigger when a declared name is missing, instead of silently dropping it.
- Subsystems serve every agent and deliberately do **not** follow one agent's
  `tools.allow` (that policy governs the runner's LLM tool surface).
  `docs/autonomous-subsystem.md` + `.zh.md` updated to the new semantics.

## v0.137.19 (2026-12-05)

### fix(security): empty `tools.allow` is fail-closed — no more "empty = unrestricted"

The WebUI label, the schema comment, and `docs/plugin-system` all promised
"empty allow = unrestricted", but the two product assembly paths disagreed:

- Gateway (`serve` / WebUI): `resolveAgentDefinition` materialized a missing
  `tools` as `{allow: [], deny: []}`, and the filter funnel
  (`runner.filterToolsForSessionRights` → `isToolPermitted`) read that as
  deny-all.
- Headless (`octopi run`, `buildFromConfig` / `buildFromConfigFile`): the same
  missing `tools` left `agentToolPolicy` **unset**, and the runner's
  `if (!agentToolPolicy && !sessionToolRights) return true` short-circuited —
  every builtin, MCP, client and delegation tool stayed visible.

Decision (2026-12-05): an empty or omitted `tools.allow` grants **no** tool on
the agent's runner tool surface, for builtin and plugin sources alike. Granting
everything must be explicit (`"*"`), so the authorization is visible in config
and reviewable.

- `wireAgentBuilder` now normalizes `agentToolPolicy` at the one boundary both
  product paths share: missing `tools`, `tools: {}`, and `allow: []` all become
  `allow: []` (deny-all). The policy is pinned after `extraRunnerConfig`, so a
  host extra cannot silently reopen the old fail-open default. Direct
  `AgentBuilder` use (and `Agent.run()` on a hand-built runtime) remains the
  mechanism layer and still requires the host to supply/honour `agentToolPolicy`.
- `createAgent` — the simplest embedding entry — explicitly passes
  `tools: { allow: ["*"] }`, because the tools a host registers there are the
  tool surface it asked for. Without this the new fail-closed default would have
  silently removed every tool it registered (regression caught in review).
- `normalizeToolRights` (session-ACL layer) no longer collapses `allow: []` to
  unrestricted; the "input-side ergonomics" exception is gone (it was dead code
  waiting to fail open).
- WebUI: label now says "empty = no tools; * = all"; the new-agent wizard writes
  `tools: { allow: ["*"] }` explicitly instead of relying on an implicit default.
- WebUI: saving an unchanged agent no longer sends `tools` at all. Previously
  every save materialized `{allow: [], deny: []}`, freezing the display default
  into config instead of leaving the field untouched.
- Docs (EN+ZH), the JSON Schema description, and the internal arch map now
  state the same fail-closed rule.

Upgrade note: a config that never set `tools`, that set only `tools.deny`
without an `allow`, or that used `tools: {}` now has **no** tools on every entry
point (gateway already behaved this way for the first case; headless changes
here). `tools: { "allow": [] }` also means no tools. Add
`"tools": { "allow": ["*"] }` (or an explicit list) to restore the old surface;
to exclude a few tools, combine `"allow": ["*"]` with `"deny": [...]` — a deny
list alone is not an implicit "all".

### fix(config): keep `agents[].tools.denyCapabilities` through the definition mapping

`resolveAgentDefinition` copied only `allow`/`deny`, so a config-declared
capability blacklist was dropped before it reached `agentToolPolicy` — the value
parsed, validated, and then silently never applied. The mapping now forwards the
field, with a regression test locking the config → `AgentDefinition` hop (the
earlier coverage only exercised hand-built policies, not this hop).

### fix(config): keep `agents[].tools.denyCapabilities` through the definition mapping

`resolveAgentDefinition` copied only `allow`/`deny`, so a config-declared
capability blacklist was dropped before it reached `agentToolPolicy` — the value
parsed, validated, and then silently never applied. The mapping now forwards the
field, with a regression test locking the config → `AgentDefinition` hop (the
earlier coverage only exercised hand-built policies, not this hop).

## v0.137.18 (2026-12-05)

### fix(security): SEC-18 — interpreter heredocs were parsed as shell commands and bypassed the gate

`python3 - <<'EOF'` writes files but was never inspected. The parser splits the
heredoc **body** by shell grammar, so the code became "commands":

```
segments: [
  { command: 'python3', args: ['-'] },
  { command: 'open("/etc/nginx/x","w").write("y")' },   // body treated as a command
  { command: 'PYEOF' },
]
```

Two consequences stacked: the path inside the body never reached `classifyPath`,
and the fake command names graded `unknown` — which produces no violation, so
the call proceeded. Measured: `python3 <<EOF` writing `/etc/nginx/x` graded
`unknown`, i.e. **invisible**.

`bash <<EOF` was already handled correctly (its body *is* shell, so `>` was
parsed), which is why the gap looked narrower than it was.

Fix: interpreter heredoc bodies go through the **same** `INLINE_DANGEROUS_PATTERNS`
and protected-path grading as `python3 -c`, and the pseudo-segments (body lines
plus the terminator) are excluded from segment evaluation so they cannot pollute
the verdict with `unknown`.

Two details that decided the implementation:

- **Quoted delimiters produce no redirect at all.** `<<'EOF'` and `<<"EOF"` —
  the most common forms — yield `redirects: []` from the parser (measured), so
  the obvious `seg.redirects` route silently never fires. Blocks are extracted
  from `parsed.raw` instead, with the delimiter matched by regex.
- **read must not be graded as write.** `open(path)` defaults to read mode;
  only explicit write flags (`"w"`, `"a"`, `"x"`) or write APIs (`writeFile`,
  `write_text`, `.write(`) count. Without this, `print(open("/etc/hosts").read())`
  graded `critical` — a false positive worse than the gap itself.

Grading after the fix: interpreter heredoc writing a protected path → `critical`
(same as `>`); writing an ordinary path → `medium` (same as `python3 -c`, so
normal work is not blocked); reading a protected path → `high`; shell heredoc
unchanged.

Known give-up: heredoc-derived `critical` carries no structured `path`, so a
`transactionRoots` grant does not downgrade it. Test 48 pins that as evidence
rather than letting it drift into "allow".

Tests: 7 new cases (42–48) covering quoted and unquoted delimiters, node and
python, read-vs-write, ordinary-path non-regression, shell-heredoc invariance,
and the grant carve-out. Full suite 6521 passed / 0 failed.

---

## v0.137.17 (2026-12-05)

### feat(security): the grant now covers `high` too — but not metadata changes

`transactionRoots` only downgraded `critical`. A live eval run showed why that
is not enough: the nginx task's `chown -R www-data /var/www/html` graded `high`
(`normal` path + recursive), went to `confirm`, and failed closed to `block`
because nothing was there to confirm. The grant had been declared for `/var`
and still the run was denied — the same shape of contradiction the grant exists
to remove, one tier down.

The downgrade surface is now `critical` **and** `high` → `medium` (warn +
execute + record), inside the declared roots. Rationale recorded from the
decision: `high → confirm` under unattended execution is indistinguishable from
denial, so leaving `high` outside the grant makes a declared root unusable for
exactly the operations ops agents perform (recursive copies, ownership fixes).

Reversibility stays a hard precondition, and it is refined per factor rather
than per command: `chown` / `chmod` / `chgrp` also carry `high` factors inside a
grant, but the shell journal snapshots **content only** (`path` / `hash` /
`size` in `ShellInventoryEntry`) and does not record ownership or mode bits.
Downgrading those would be claiming a rollback capability that does not exist,
so any batch containing a metadata mutation is left undowgraded — a conservative
carve-out rather than a silent gap.

Two projection fixes were found under way, both the same failure class that
already bit this feature once:
- `grant`, `levelBefore` and `levelAfter` were not projected by
  `DefaultToolCallRiskPolicy`, so `security.authorized_write` read
  `grant: undefined` even when a downgrade had happened. Audit now answers
  "authorized by which root, from which level".
- The metadata check has to scan the whole factor batch: `chown` is reported as
  its **own** low-level operation factor (`写入操作: chown`), so a per-factor
  check let the sibling path factor through.

Also confirmed by running the real eval (not just unit tests): with the grant
declared, `file_edit` and `file_write` into `/etc/nginx/**` all execute, and
`ops.system_path.write {insideRoots: true, authorized: true}` is written to the
audit ledger. The earlier `nginx-request-logging` trial scored 1.0 but by a
different route (`python3 <<EOF` heredoc writes, which the shell parser does
not classify) — worth noting as its own gap: interpreter payloads are not
inspected.

Known give-ups (unchanged, now stated precisely):
- `chown` / `chmod` inside a grant stay `high` — the journal cannot undo them.
- `file_delete` on a protected path stays blocked at the hard boundary (spec §7).

Tests: 6 new cases (36–41) — metadata carve-out, `high` downgrade, denylist
precedence over `high`, unknown suppression, default-zero-change, and audit
fields. Full suite 6514 passed / 0 failed.

---

## v0.137.16 (2026-12-05)

### feat(security): breaker window — 3 blocks within the last 10 tool calls, not 3 per run

The security circuit breaker counted critical blocks **cumulatively per run**.
That is the wrong shape for long tasks: two genuine blocks during exploration
(a mistyped path, a config attempt that hit a protected file) plus one later
misfire would kill a run that had been behaving for an hour — and the agent was
already self-healing between them.

The rule is now a **sliding window**: 3 critical blocks within the last 10 tool
calls stops the run. Distance between blocks matters again; sustained
wall-battering is still caught immediately (3 consecutive blocks trip on the
third call, unchanged).

Anti-bypass is preserved deliberately. Every tool call enters the window —
executed, blocked, confirmed, or rejected — and benign calls **do not clear**
the counter, they only push older entries out. To escape the window one would
have to interleave 7+ benign calls between blocks while still landing 3 blocks
inside any 10-call span, which is more work than fixing the behavior.

Two counters, kept separate on purpose:
- `criticalBlockWindow` — the sliding window, sole input to the breaker;
  entries are pushed at the top of `beforeToolCall` so no early-return path
  (budget, kill switch, tool-rights) can skip accounting, and the just-pushed
  slot is flipped to `true` when the guard blocks.
- `criticalBlockTotal` — how many blocks this run has ever seen. Not used for
  judging; it is the audit fact, and it keeps the strike evidence from
  disappearing as the window slides.

`security_blocked` now carries `windowSize`, `windowUsed` and `total` alongside
`strike`/`strikeLimit`, so a post-mortem can tell "3 blocks in 3 calls" from
"3 blocks spread over 10". Feedback text says "最近 10 次工具调用内" rather
than "同一 run 内累计", which was actively misleading the model about how much
headroom remained.

Known give-up: the window is measured in tool calls, not wall-clock or steps.
A run that idles between blocks keeps its history — which is the intent
(10 calls is the unit of "recently"), but a model that blocks once per 11 calls
indefinitely will never trip the breaker. Accepted: it also never stops making
progress, and each block is still audited.

Tests: 13 in `security-circuit-break.test.ts`, including three new window cases
— early blocks scrolling out of range no longer accumulate (4 blocks, run
completes), two clusters of 2 never reach 3 in any window, and 3 consecutive
blocks still trip on the third call.

---

## v0.137.15 (2026-12-05)

### fix(security): the grant was reading labels, not paths — trusted write roots never actually fired

`ResolvedEffectPolicy.transactionRoots` was an array of **semantic labels**
(`'workspace' | 'memory' | 'host'`), not paths, while
`EffectPolicyConfig.transactionRoots` is an array of **paths**. Same name, two
meanings. v0.137.14 wired the resolved value straight into the trusted-write
context, so the grant received `['workspace','memory','host']` and matched it
against `/etc/...` — a comparison that can never succeed.

Effect: the downgrade **silently never triggered**. Every protected-path write
stayed `critical`, and the 3-strike breaker still fired. The unit tests passed
because they injected a hand-written context; the real config path was broken
end to end. Caught by testing against a live instance, not by the suite.

Fix is structural, not a call-site patch: the two meanings now have different
names in the type system — `transactionRootKinds` (labels) and
`declaredTransactionRoots` (absolute paths). Comparing a path against a kind is
now a **compile error** (`TS2367`, which the test typechecker caught while this
change was being written), so the mistake cannot be reintroduced by a future
call site. `builder` and `runner` both read `declaredTransactionRoots`.

`declaredTransactionRoots` deliberately excludes the workspace: it is the tool
base directory, not an authorization to write system paths.

Tests: the suite previously proved the evaluator honors a grant but never that
the config reaches it. Added configuration→resolution→guard end-to-end cases
(33–35) that assert `medium` through the real `DefaultSecurityGuard` +
`DefaultToolCallRiskPolicy`, and 32 that pins the failure mode (labels as paths
→ `critical`).

### fix(security): SEC-17 — in-place editors bypassed the risk gate entirely

`sed -i`, `perl -i`, `awk -i inplace` and `dd of=` write files but were in
neither `READ_ONLY_COMMANDS` nor `WRITE_COMMANDS`. They graded `unknown`, the
guard produced no violation, and the command **executed with no path check at
all** — `sed -i s/a/b/ /etc/nginx/nginx.conf` came back `isClean: true` even
outside any grant. Wider than the bug fixed in 0.137.14: this one needed no
misconfiguration.

These commands now go through the same path grading as `>` redirection and
`file_write`: protected → `critical`, sensitive → `high`, ordinary → `low`.
Recognition is per-command because each has its own in-place syntax
(`-i.bak`, `-pi`, `-Ei`, `-i inplace`, `of=`); `hasInPlaceFlag` is the single
source both the read-only branch and the write branch consult, so a command can
never be "read-only" in one place and "write" in the other.

Two adjacent corrections that fell out of the same gap:
- `sed`/`perl`/`awk` without their in-place flag used to grade `unknown`; they
  are ordinary read filters and now grade `low`.
- Recognized in-place writes honor the grant like any other shell write: inside
  `transactionRoots` **and** with `shellJournal: snapshot` they downgrade to
  `medium`; without the journal they stay `critical` (reversibility is a
  precondition, not a formality).

Known give-up, unchanged: in-place targets that are not statically resolvable
(`sed -i ... "$FILE"`) grade `unknown` on the target factor rather than being
guessed.

Tests: 12 new cases (19–30) covering each syntax, the read-only forms, grant
interaction, and denylist precedence.

---

## v0.137.14 (2026-12-05)

### feat(security): trusted write roots — effect-policy grants now reach the security guard

The containment gate (`effect-policy.isPathAllowed`) and the risk gate
(`security-guard.evaluateRisk`) were two unconnected worlds: declaring
`effectPolicy.transactionRoots: ["/etc/nginx"]` authorized the path for tool
effects, yet writes there still graded `critical` and tripped the 3-strike
breaker. A host saying "this directory is yours to manage" was overruled by a
second gate that never read the declaration — contradicting our own principle
`transaction range ≈ auto-allow range` (`arch/tool-effect-policy.md` §4). For
ops agents this meant `/etc/nginx/nginx.conf` was unwritable through any
channel; for the eval harness it meant a task that legitimately configures a
service could never pass.

- **Grade, not bypass**: a protected-path write/delete whose target falls
  inside a declared transaction root becomes `medium` (warn + execute) instead
  of `critical` (block). `medium` is the only "allow but record" tier —
  `high` maps to `confirm`, which fails closed to `block` unattended (eval/CI
  would still be denied).
- **Reversibility is a precondition, per channel, and it is a fact not a
  guess**: only `file_write`/`file_edit` are grantable (their writes go through
  `ToolFileEffects`→`TurnFileUndoLog`); `file_rename`/`file_copy` are excluded
  because a *directory* rename records nothing (`file-ops.ts:197`),
  `file_delete`/`file_rmdir` are excluded because the hard boundary blocks
  protected-path deletion before the risk policy ever runs, and `priv_exec` is
  excluded because its handler keeps no journal. `shell` writes downgrade only
  with `shellJournal: snapshot`. No record → stays `critical`.
- **Shell targets are normalized before matching**: `/etc/nginx/../ssh/x`
  lexically starts with `/etc/nginx` and used to hit the grant; the structured
  path is now the same `normalizePath` output the classifier uses.
- **denylist uses the real contract**: it is a *root-relative glob*
  (`validateDenyPattern` rejects leading `/`), matched through
  `matchesDenyPattern` over the same candidate set `platform.ts` uses. The
  first version compared absolute prefixes and was silently inert.
- **`unknown` cannot be laundered**: if any factor in the same batch is
  `unknown`, no downgrade is applied at all — otherwise the `unknown` rule
  (放行) would have turned a granted `critical` into an allow.
- **Session roots reach the risk gate too**: `runner` pushes the merged
  session-scoped `transactionRoots` into the policy, closing the same
  containment/risk divergence at session level.
- **Fail-closed at the feature boundary**: a malformed `TrustedWriteContext`
  thrown from a custom caller falls back to the undowngraded decision instead of
  letting the guard's exception path grade it `medium`.
- **Default unchanged**: without `transactionRoots` nothing moves; `/etc`
  writes remain `critical` and 3-strike still applies (regression-locked).
- **`pathDenylist` wins** over any grant; segment-boundary matching so
  `/etc/nginx` never covers `/etc/nginx-evil` or `/etc/passwd`.
- **Self-healing guidance (new `RiskFactor.guidance`)**: a blocked protected
  write now tells the model to use `file_write`/`file_edit` (undo-logged,
  grantable) and that shell redirection needs `shellJournal` — previously
  `suggestDegradation().alternative` was computed but never consumed, leaving
  agents to guess a channel and burn strikes. Guidance is placed first so the
  240-char feedback clip cannot truncate it.
- **Audit gap closed**: `OpsAuditedFileEffects` previously skipped *any* write
  inside the effect roots, so an authorized `/etc` write left no trace. It now
  records `ops.system_path.write` with `{insideRoots:true, authorized:true}`
  for protected paths — same event vocabulary, no new event name to learn.
- **Symmetry fix**: `DefaultToolCallRiskPolicy.assess()` now projects
  `path`/`pathOp`/`guidance` — without it the downgrade and the guidance
  vanished at the policy boundary.
- **Adjacent bug found and fixed**: `classifyPath` was called without `cwd`
  for file tools, so a relative path under `/etc` graded `safe`; the
  structured path is now the normalized absolute path (same source as
  classification).

Found during implementation, **reported not fixed** (out of scope, tracked in
`arch/trusted-write-roots.md` §8): `sed -i`/`awk`/`perl -i` are absent from
`WRITE_COMMANDS`, so an in-place edit of a protected path grades `unknown`,
produces no violation, and **executes** — a pre-existing bypass wider than the
problem this change addresses.

Spec: `arch/trusted-write-roots.md`. Tests: `tests/trusted-write-roots.test.ts`
(21 cases). Docs: `docs/process-isolation{,.zh}.md` §6c.

---

## v0.137.13 (2026-12-04)

### feat(engine): classify run failures by source boundary — model-layer vs engine-side

The exit-code taxonomy had a hole (surfaced during eval forensics): a disk
failure (`EACCES`/`ENOSPC` on `OCTOPI_HOME/sessions`) surfaced through the same
`engine.error` channel as an LLM failure and exited `2` ("model failure") —
telling CI/eval consumers "retry may help" for an engine-side breakage that
retrying cannot fix.

- **Classification axis = which boundary the error crossed**, decided
  structurally at the emitter — never by text sniffing. The loop (the only
  layer that knows) tags its two error terminals with `errorOrigin`:
  `'model'` for a definitive LLM call failure, `'host'` for a `beforeStep`
  host-callback failure. Runner-side emitters tag explicitly where they exist:
  session-ACL denial (`reason: 'denied'`) and the telemetry close-out carry
  `kind: 'internal'`. Note the CLI's error terminal is driven by **stream
  escapes** (thrown) — the close-out `engine.error` is an observer-side event,
  not a stream event — and escapes are classified internal by construction
  (the loop never throws business errors).
- **`engine.error` gains `kind: 'model' | 'internal'`** plus `reason` (fine
  class). The fine class is produced **at the classification point**: the loop
  classifies the raw error (`classifyError`, single-sourced with the
  ErrorStrategy's classifier) and rides it out as `errorReason` on the terminal
  event — before `withAbortGuidance` wrapping can strip `name`/status codes
  (re-classifying the wrapper degrades `content_filter` and structured statuses
  to `unknown`). `adaptLoopEvent` only re-classifies as a fallback for
  third-party loops; engine-side fine values include `denied` (hook denials
  carry it from the emitter that knows). Additive: the raw `error` payload is
  untouched, so `withAbortGuidance` / extension-hook error unwrapping keep
  working unchanged. Missing `kind` behaves as `'model'` (the pre-existing
  behavior; never silently flips an old caller into the new code). Note:
  `engine.error.reason` also feeds the observer timeline's generic `reason`
  field (additive semantics on that telemetry surface).
- **Exit codes split honestly**: `2` = model-layer failure (its original
  meaning, retry may help), new **`6` = engine-side failure/denied** (internal,
  persistence, authorization — blind retry is meaningless). The `--json`
  summary gains `errorKind` (the fine class) on error terminals. On a mixed
  failure the first error keeps the classification (terminal causal order) and
  the second is printed to stderr — never swallowed.

Tests: producer-level locks in `tests/loop-error-origin.test.ts` (both loop
terminals driven end-to-end: structured `status: 429` survives to
`errorReason: 'rate_limit'` — the pre-wrap classification regression — and a
`beforeStep` throw tags `host`); source-boundary adapter mapping (model→auth /
host→internal / absent→model / event `errorReason` precedence) in
run-stop-visibility; e2e `EACCES` on a read-only `sessions/` dir → exit 6 +
`errorKind: 'internal'` (gated to POSIX non-root per the file-mode helper
conventions — `chmod` protection is meaningless on Windows/root); e2e 401 →
exit 2 + `errorKind: 'auth'` (assertions unconditional).
Docs: `arch/headless-run-cli.md` §2 table (rows 2/6 + classification rule),
`octopi --help`, README + README.zh in lockstep.

## v0.137.12 (2026-12-04)

### fix(cli): headless `octopi run` persists session transcripts and exits 5 on engine-stopped runs

Two gaps in `octopi run`'s forensic/contract surface, both surfaced by eval
rehearsal (FrontierHarness adapter) runs:

- **Sessions were never persisted.** `sessions/<sid>/` only ever got the empty
  `undo/` dir — no `.jsonl`, no transcript, no `runStopped` credential. Root
  cause: `buildFromConfigFile` left the session store at the builder's
  `InMemorySessionStore` default. Per the documented contract ("it does not pick
  session storage for you", README) the **host** must inject one — gateway does
  (`createDefaultStore` → `JsonlSessionStore`), the CLI run host never did. Now
  `run` injects `JsonlSessionStore` @ `OCTOPI_HOME/sessions` (the sole runtime
  session backend, same one gateway/daemon use) through a new additive
  `BuildFromConfigOptions.store` + `buildFromConfigFile(path, { store })`
  passthrough (one instance shared across agents). The library default is
  unchanged: `buildFromConfigFile` still chooses nothing.
- **Engine-stopped runs exited 0.** A run terminated by the engine
  (`loopEnd=should_stop` — security circuit break, budget/context/policy,
  run-guard supervisor) reported as normal completion: "not finished" looked
  done. The exit-code table gains **`5` = engine-stopped or missing terminal**,
  and exit 0 now requires the terminal credential (`engine.end
  reason='completed'`) — a stream that ends without `engine.end` no longer
  counts as success. `engine.end` carries `stopReason` under P5 terminal
  semantics (only when `reason='should_stop'`, so a single self-healed
  `security_blocked` on a normally completed run is never misreported as
  stopped — mirrors `run.timing`'s `effectiveStopReason`). The `--json` summary
  now prints on every in-contract run-phase terminal (failures included; the
  fatal catch-all and pre-run setup errors print none) **as its own line** —
  streamed text is newline-terminated first so the summary always parses — with
  the real `exitCode` and `stopReason` (the stop gate only, when one fired).
  Code 2's documented scope widens from "model failure" to "run failure (model
  or engine internals)": with persistence on, a disk error surfaces through the
  same `engine.error` channel and the CLI does not classify error kinds.
- **`--session` stays single-shot.** Persistence could have turned a reused id
  into an accidental resume (whole history into the LLM window, or a stray turn
  inside a real web session). An explicit `--session` matching an existing
  session is refused (exit 1) — resuming is chat's `--resume`, not this command.
  Known boundary, now documented in README: `JsonlSessionStore` serializes
  writers **in-process** only; several processes sharing one `OCTOPI_HOME`
  (e.g. `octopi run` beside a live gateway) can race the shared `sessions.json`
  meta index — transcript files are atomic and survive — cross-process locking
  is tracked with P2-1.

Docs: README + README.zh exit-code/summary lists and the `{ store }` host hook
with its cross-process meta-index caveat (bilingual in lockstep), `octopi
--help` codes + single-shot `--session` line, `arch/headless-run-cli.md`
§2 contract table and §4 scope note.
Tests assert disk facts, not traces: transcript read-back at the persistence
boundary (jsonl holds the user/assistant messages and the `runStopped`
credential with `"stopReason"`), exit code 5 end-to-end via a
`budgetPolicy.maxToolCalls` hard stop (infinite tool-calling mock with streamed
partial text and varying purposes — so the identical-call supervisor cannot
steal the stop gate and the summary-line integrity is exercised against glue),
a failure-terminal summary lock (`--json` on the 401 path), a `--session`
reuse-refusal lock, and a P5 payload unit lock in run-stop-visibility
(should_stop carries `stopReason`; completed never does).

## v0.137.11 (2026-12-04)

### fix(context): summary contamination gate stops rejecting quoted evidence — structural narrowing, positive template check, targeted retry, rejection forensics

- **Problem** (session `default-web-1796207620579`): two consecutive compactions
  both failed with `summarize_failed:contaminated_output:transcript_shape` and
  fell back to mechanical truncation. Root cause: the shape detector
  `\[(ASSISTANT|USER|TOOL|SYSTEM)\]` matched case-insensitively **anywhere**, so
  a handover quoting `octopi run`'s stdout log line `[tool] file_list` (81
  occurrences in that transcript) was judged "dialogue-continuation pollution";
  the generic strict retry ("Do not copy input lines") structurally conflicts
  with the template's evidence-pointer requirement, so the retry re-hit and both
  attempts were discarded — 4 × 333k-token requests wasted — and the gate left no
  evidence of what it had matched.
- **① Positive template check**: `handoverTemplatePresent` (four section titles,
  single-sourced in `handover.ts` alongside the instruction) acts as a
  *moderator*: with titles present, stray shape hits become a soft signal
  (recorded, not rejecting unless dense); title absence alone never rejects (a
  clean prose summary carries content, it is not the amnesia this gate guards).
- **② Shape detection narrowed to structural positions**: code spans / fenced
  blocks are exempt (quoting logs/code is required evidence behavior; only
  *closed* fences are exempt — a stray unclosed fence no longer blinds the rest
  of the output); role markers match line-start + uppercase only (the exact
  shape `formatMessagesAsText` emits, incl. `[ROLE(agentId)]`); `Tool Calls:` /
  `Tool Results:` line-start; tool-call syntax anywhere but outside code.
- **③ Shape × echo linkage (combined adjudication)**: structural evidence
  classifies first — dense shape hits (≥5, a glued transcript tail) report
  `transcript_shape` even when the echo rule also fires; hard `transcript_shape`
  otherwise requires a missing template structure; the echo ratio rule (0.6,
  fixed 2026-11-13) is unchanged.
- **④ Targeted retry**: the strict retry suffix is built per verdict and carries
  the matched literals backticked (F15-safe: code spans are exempt and role
  markers are case-sensitive now). No-retry class = **citation-only echo**
  (every echoed line appears only inside code spans — the retry could only
  force the model to drop template-required evidence); prose replay — the
  2026-10-28 failure mode — keeps its one targeted retry.
- **⑤ Rejection forensics**: `contaminated_output:*` errors now carry the echo
  meter and the first hit literal side by side (the UI toast shows *why*);
  `compact.contamination` events carry `templateOk/retryable/willRetry/
  hitExcerpts/rejectedText` (full output capped at ~64k chars, head+tail
  preserved with the explicit elision marker) — the gate never destroys an
  output without leaving evidence. The proactive/manual event mappings are
  unified in one projection (`mapContaminationEvent`) plus a bounded daemon-log
  warn line (manual-path events do not reach `events.jsonl`, which is archived
  at run end only).
- **Known give-ups**: replay inside a *closed* fence evades the shape rule (the
  echo rule still judges it — its ratio runs on the full text); localized or
  abbreviated section titles lower `templateOk`, which turns a single stray
  shape hit into a hard verdict plus one targeted retry (the retry's
  "four-section structure" instruction normally recovers on the second call).
- **Note**: public type `ContaminationResult` gains a **required** `templateOk`
  field (plus optional forensics fields) — external constructors must supply it.
- **Tests**: new `tests/harness/summary-gate-structure.test.ts` (incident
  regression — `[tool]` evidence quoting passes clean; narrowing / soft signal /
  density boundary / combined adjudication / retry policy / forensics), a
  citation-misfire integration case in `tests/harness/contamination-observability.test.ts`,
  and updated targeted-retry assertions in
  `tests/harness/capabilities/compact-handover.test.ts`.

## v0.137.10 (2026-12-04)

### fix(config): atomic config write-back no longer flattens a symlinked octopi.json

- **Problem**: `FileConfigService.writeNow`'s tmp+rename replaced the
  `configPath` **link itself** — when `octopi.json` is a symlink (stow / dotfiles
  setups, real file tracked in a repo, link at the runtime location), a WebUI
  save or the privileged-ack auto-write flattened the link into a regular file
  and the real repo file silently kept the old content (next `git status` clean,
  a later `stow` could revert the update).
- **Fix**: the write flow now locks onto `realpathSync(configPath)` as its single
  target — read, mode copy, tmp file placement and the atomic rename all land on
  the real file, so the symlink survives and the tracked file is what gets
  updated. The backup stays beside the configured path (a runtime artifact, kept
  out of the user's dotfiles repo).
- Applies to every writer of the shared path: WebUI config save, config-apply
  helpers, and the elevated-startup `privilegedAck` auto-record from v0.137.9.
- Tests: `tests/config-service.test.ts` gains a dotfiles-shaped case (real file
  in a repo dir, symlink at the runtime path) asserting the link stays a link,
  the real file is updated, and the backup holds the old content beside the
  configured path.

## v0.137.9 (2026-12-04)

### feat(cli): elevated startup refusal is now one bilingual confirmation — auto-record privilegedAck and restart

- **Problem**: the elevated-startup gate (`privileged_declaration_required`) only
  printed manual edit instructions (add `effectPolicy.privilegedAck` to your config
  file yourself, then re-run) — a wall of text users unfamiliar with their machine
  could not act on.
- **Interactive confirm (both call sites)**: on an interactive terminal (`serve
  start` parent after detecting the gate marker, and a directly-run `serve fg`) the
  CLI now asks once, bilingually, whether to start Octopi with system administrator
  (root/admin) privileges — explaining the consequence and the normal-terminal
  escape hatch first. The built-in confirm answers **no on plain Enter**: a
  privileged deployment must never be granted silently.
- **Confirm = record + restart**: on yes the acknowledgement is written to the
  top-level `effectPolicy.privilegedAck` of the actually-loaded config file
  (`user-confirmed-at-cli-<ISO>`, parallel to init's `user-confirmed-at-init-<ISO>`)
  and startup is retried automatically — exactly once, so a confirmation loop can
  never spin. The prompt discloses the declaration is persistent (future elevated
  starts proceed without asking; delete the field to bring the question back).
  If the retry is refused again, dedicated troubleshooting guidance is printed
  (never "add the field again" — it is already written) plus the log pointers,
  and the run fails loud.
- **Write path = the existing config write-back single source**: the auto-write
  delegates to `FileConfigService` (same pipeline as `loadConfig`: load `.env` →
  expand → migrate → validate — legacy configs that load fine also write fine;
  unquoted `${ENV}` placeholders are refused with a targeted message instead of a
  misleading schema error; quoted placeholders are preserved verbatim; concurrent
  edits are caught by the optimistic hash check instead of silently overwritten;
  automatic backup + atomic tmp+rename with permissions preserved).
- **Decline / non-interactive fall back to the manual notice unchanged**: the
  daemon child keeps writing the machine-readable marker to gateway.log for the
  parent; piped/CI stdin and redirected stdout get the manual edit instructions.
  A failed auto-write reports the error and falls back to manual — never
  disguised as confirmed.
- **Consent standard aligned across surfaces**: the init wizard's elevated
  "start services now?" confirm (which records `user-confirmed-at-init-<ISO>`)
  also defaults to **no** when a privileged declaration is due — plain Enter never
  grants a privileged deployment anywhere (previously Enter accepted).
- **Structure**: top-level `effectPolicy.privilegedAck` read/write moved to a
  shared `src/cli/privileged-ack.ts` (was inline in the onboarding wizard); both
  refusal call sites share one `handlePrivilegedStartupRefusal` branch (retry-once
  contract tested); the shared prompt session follows "whoever opens it closes
  it" (`promptsActive`) so the CLI confirm can never clobber a foreign wizard
  session; `docs/process-isolation.md` + `.zh.md` updated in both languages.
  Error prefix renamed `onboarding_privileged_ack:` → `privileged_ack:` (the
  module is shared now — ops grep should follow).
- Tests: `tests/wizard-prompt-lifecycle.test.ts` (new, fake-stdin driven: Enter
  and EOF are never consent, session release/ownership, `isInteractiveTerminal`
  matrix), `tests/privileged-ack.test.ts` (moved + 4 new: legacy-key config
  writes fine, unquoted placeholder refused without touching the file, quoted
  placeholder preserved verbatim, concurrent write conflict reported instead of
  silently overwritten), and 18
  new cases in `tests/cli-serve-failure-diagnosis.test.ts` (prompt/accept/decline/
  retry-exhausted copy, confirmed → real write with ack read-back, decline leaves
  the config untouched, non-interactive and non-`<top>` scope → manual without
  prompting, write failure → manual carrying the error, handler restart-once and
  no-re-prompt red lights).

## v0.137.8 (2026-12-04)

### fix(security): SEC-12 closed — protected-path reads grade `medium` on file tools too

- File-tool reads of protected paths (`file_read` / `file_list` / `file_search` /
  `file_stat` / `file_copy.from`) now grade `medium` (record-only), unifying the
  read tier with shell read-only commands (policy decision 2026-12-04, option 1:
  the shell-vs-file downgrade channel is accepted so unattended diagnostics are
  not fail-closed denied). Credential-dir reads stay `high` (exfil-chain
  posture unchanged); protected writes and rename-delete faces stay `critical`.
- Symmetry regression locks the unification: `file_read /etc/passwd` ≡
  `cat /etc/passwd` = `medium`; `.ssh` reads `high` on both paths; write faces
  `critical` on both paths.

## v0.137.7 (2026-12-04)

### fix(security): critical blocks now self-heal first — run aborts only at a 3-strike circuit break

- **Self-heal on critical blocks**: a critical SecurityGuard hit still blocks the
  call unconditionally, but no longer aborts the run. The blocked tool result
  returns classification-level feedback to the model (category + the caller's own
  input + `N/3` strike count + remediation guidance) so it can recover. Internal
  rule text (regex sources, protected-path lists) is never echoed back.
- **Circuit break (policy decision 2026-12-04, plan B)**: the 3rd cumulative
  critical block within one run aborts the task with a fail-loud message carrying
  the full strike chain (numbered hits, capped at 10 with an explicit overflow
  note). Counting is run-cumulative, not consecutive — interleaving benign calls
  cannot dodge the break — and resets across runs (volatile run-level state).
  Aborting is deterministic for single- and multi-tool batches (the stop runs
  through the `shouldStopAfterStep` ladder after batch close, replacing the old
  `terminate` flag whose effect depended on batch composition: a lone critical in
  a multi-call batch previously did not stop the run at all).
- **Visible evidence**: `security_blocked` events carry additive
  `strike`/`strikeLimit`/`terminal`/`userMessage`/`detail` fields; the terminal
  strike feeds the existing `runStopped` session proof ("安全策略停止" + strike
  chain) via `stopMessage`/`stopDetail`. Scope: input-side `checkToolCall`
  criticals only — output-side `checkToolOutput` criticals already return
  suppressed-plus-feedback without aborting and are deliberately not counted.
- **Observability honesty (review M1)**: `stopReason` no longer drives the recorded
  run end reason on its own — a self-healed run that completes after a block now
  records `completed` in run.timing / Observer (was `security_stopped`); the raw
  gate candidate stays in its own `stopReason` field. Strike descriptions embedded
  in feedback / evidence are clipped at 240 chars with an explicit truncation
  marker (audit events keep the full text).
- Tests: new `tests/harness/security-circuit-break.test.ts` (10 cases: self-heal,
  cumulative counting, in-batch strikes, per-call strike counting, event ordering,
  consumer seam, no cross-run carry-over, non-critical blocks not counted, feedback
  redaction with real rule tokens) plus 4 runStopped/run.timing proof cases; one
  legacy assertion updated to the new contract (block still verified, single
  critical no longer terminates).

## v0.137.6 (2026-12-04)

### fix(security): close the SEC-9…SEC-16 review batch (tool-class escape, risk-tier gaps, cross-call RCE)

- **SEC-9 (blocker)**: `file_copy` / `file_rename` / `file_mkdir` / `file_rmdir` /
  `file_stat` escaped both guard layers (name-set blind spot + `from`/`to` never
  extracted). Tool classification now derives from registry capability tags
  (`tool-capabilities.ts` single source; name sets remain only as untagged
  fallback); path extraction covers `path`/`file`/`filename`/`from`/`to`; the
  protected-path delete hard boundary covers `file_rename`'s `from` (rename =
  delete(from) + overwrite(to)) and `file_rmdir`.
- **SEC-10**: recursive delete/write of `normal` paths (home, arbitrary absolute)
  grades `high` (was `medium` auto-pass — `rm -rf ~` now enters the confirm
  gate); destructive targets with variable/command-substitution (`rm -rf $TARGET`)
  no longer classify as `safe`: `high` when recursive, `unknown` factor otherwise.
  Glob targets still classify by literal prefix (`/tmp/old-*` unaffected).
- **SEC-11**: cross-call "download → execute" is detected — the dead
  `recentToolCalls` parameter is wired through `evaluateRisk`, and the guard
  keeps a run-scoped bounded shell-call ledger. Graded `high` (confirm gate),
  not hard-blocked: cross-call file freshness is uncertain, so a human decides.
- **SEC-12**: read-only file-reading commands (`cat`/`grep`/`find`…) grade their
  targets: credential-dir reads `high` (parity with `file_read`, closing the
  `cat ~/.ssh/id_rsa | curl …` exfil chain); protected-path reads `medium`
  (record-only — system reads are the unattended-ops diagnostic channel, and
  `high` would fail-closed deny T1 unattended runs). The remaining protected-tier
  divergence vs file tools is recorded as an open policy question in
  `arch/security-open-issues.md` SEC-12.
- **SEC-13**: parse failure no longer disarms the structured hard boundaries —
  conservative string backstops (`detectCatastrophicRawString` /
  `detectDiskWipeRawString` / `detectDownloadPipeRawString`) fire on
  `parsed:false`, matching segment command positions so `echo "rm -rf /"` text
  does not trip them. Coverage is intentionally narrow (catastrophic delete /
  disk wipe / download-pipe); other write classes on unparseable input stay on
  the `unknown` → risk_unknown channel.
- **SEC-14**: env-derived temp prefixes (`TMP`/`TEMP`/`TMPDIR`/`os.tmpdir()`) are
  validated against shadowing high-value paths (the protected-path list moved
  into `temp-path.ts` as the single source); `TMP=/etc` no longer demotes
  `/etc/*` to `safe`.
- **SEC-15**: `priv_exec` argv (`cmd` + `args[]`) is joined and scanned through
  the shell classifiers — catastrophic deletes on the privileged channel are
  hard-blocked; note that dangerous privileged argv may now double-confirm
  (guard high-risk gate + priv_exec pre-exec gate) by design.
- **SEC-16**: package-manager commands baseline `medium` (record + pass);
  `runner`/`dynamic-code` tools (`project_run`, `package_install`) likewise
  `medium` — supply-chain surface is no longer silently `low`.
- Tests: ~30 regression cases added in `tests/harness/security.test.ts`
  (incl. guard-level hard-boundary and ledger integration cases); the
  `npm install`/`npm test` expectations move `low` → `medium` per SEC-16.
  Full suite 6371 passed; lint / build / `arch/check-sync.sh` green.
- Security ledger updated: `arch/security-open-issues.md` records the batch
  (1 blocker + 4 major + 3 minor) with verified annotations for the two
  to-verify items (`checkPromptLeak` = fragment-substring backstop; file-ops
  `from`/`to` do pass L2 `resolveToolPath`, so SEC-9's blast radius is
  `pathContainment: none/soft` deployments incl. the `octopi init` default).

### fix(security): harden the batch after independent line review (H1/H2 + 7 mediums)

Independent-review follow-ups (all findings verified against code before
fixing; two proposals partially rejected with reasons recorded in
`arch/security-open-issues.md`):

- **H1**: `classifyPath` now lexically collapses `.`/`..` segments
  (`posix.resolve`/`win32.resolve`, pure-lexical) — `rm -rf /tmp/..`
  (equivalent to wiping `/`) and `> /tmp/../etc/x` were graded `safe`.
- **H2**: protected list gains macOS realpath duals (`/private/etc/`,
  `/private/var/`); env temp prefixes gain `/private` duals for `/var`·`/tmp`
  roots. `rm /private/etc/passwd` was `low`; `TMP=/private` used to demote
  the real `/etc` to `safe` through the SEC-14 check.
- **M1**: `file_copy`'s `from` grades as a **read** (protected → `high`
  confirm) instead of write (`critical` block); `file_rename`'s `from` stays
  delete/write semantics.
- **M2** (honesty half): path extraction covers `paths[]` arrays; file-class
  tools with zero extracted paths no longer claim "target safe" (honest
  wording). The "return unknown on zero paths" proposal was rejected: `task_*`
  / `git_*` / `session_*` are fs-tagged but path-less by design — unknown
  there would flood the risk_unknown channel.
- **M3**: `unknown` factors are no longer swallowed by `low`/`medium`
  (`rm $TARGET && npm install` degraded to silent medium); high/critical
  still win (stronger gate first).
- **M4** (wording): the shell-call ledger is **session-scoped** (bounded 100×20)
  — the earlier "run-scoped" wording was wrong. Cross-run matches within one
  session are intended (download in run A, execute in run B is the same
  attack), not a false positive.
- **M5**: cross-call download→exec also matches relative-vs-absolute tail
  forms (`curl -o /tmp/s.sh` × `bash s.sh`); strict equality kept when both
  sides are absolute.
- **M6**: `priv_exec` argv joins with per-element quoting (safe-char tokens
  stay bare so the dangerous-pattern scans keep matching) — literal `;`/`rm`
  arguments to `echo` no longer fabricate shell structure and hard-block.
- **M7**: read targets with variable/command-substitution forms grade
  `unknown` (surfaced) instead of silently `low`.
- **L2/L3/L7**: `find -delete`/`-exec` grades by delete semantics; home-subdir
  `TMPDIR` is accepted (only ancestors of home/protected are rejected);
  tool classification takes the stricter of name-set vs capabilities (closes
  the explicit-empty-caps downgrade); shared cross-platform `isAbsolutePath`;
  misc cleanups. Loose test assertions tightened; 15 review-regression cases
  added.
- Accepted give-ups (documented, not fixed): hand-copied `DELETE_PATH_ARGS`
  residual under `enforce: audit`; macOS case-insensitive volume matching in
  the pure-string classifier; `checkPromptLeak` remains a substring backstop.
  The SEC-12 protected-read tier divergence (shell `medium` vs `file_read`
  `high`) remains an **open policy question** for the maintainer.

---

## v0.137.5 (2026-12-03)

### test(cli): lock headless `ask_user` non-registration in the tool surface

- The tool-surface regression test now asserts the first request's tool-name
  list directly: `file_list` present, `ask_user` absent. Headless registers
  no `ask_user` (no UI to answer it — the tool is not created at all, not
  created-and-ignored); this semantics lock was lost when the assertion was
  rewritten around request-body evidence.

---

## v0.137.4 (2026-12-03)

### fix(cli): wire the global tool surface into `octopi run` (headless)

- `octopi run` now assembles the global built-in tool surface via
  `assembleGlobalTools` (the same single source the gateway run path uses):
  `file_*`, `shell`, `git_*`, `http_request`, `browser_*`, `session_search/read`
  … Previously the headless path only had the builder's fallback management
  tools (`task_*`/`schedule_*`/`skill_*`/`memory_*`) — benchmark runs failed
  with `Tool "file_list" not found` (caught by FrontierHarness rehearsal).
  Plugin-contributed tools remain gateway-only for now (`.pluginTools()`
  wiring) — headless plugin tools are a follow-up.
- Security/strategy config is honored on the headless path (was hardcoded):
  `credentials.requireBindings`, `security.network.allowPrivateNetwork` and
  `sessionAcl` now flow through exactly as daemon/gateway read them.
- `document_*` port construction failures now warn explicitly instead of a
  silent `catch → null` (a deliberate fail-loud config error such as
  `documents.legacy.converter="remote"` was being swallowed).
- `buildFromConfigFile(path, { config })` accepts a pre-parsed config —
  `octopi run` parses once (no duplicated config warnings, no TOCTOU window).
- Assembly failures exit `1` (build failure); `4` (fatal fallback) now has a
  producer: the `run` command wraps `runCommand` and exits 4 on uncaught
  errors, matching the exit-code table.
- `BuiltAgent` exposes `providers` (host-side tool assembly needs the
  registry); `assemble.ts` `askUser` is now `AskUserCallback | undefined`
  (headless registers no `ask_user` — nothing to answer it; the property
  itself stays required, so a missing explicit decision is still a compile
  error). Additive for consumers; source-breaking only for code that
  constructs `BuiltAgent` object literals.
- Regression lock: `tests/cli-run.test.ts` asserts request-body facts — the
  first request's tool schema registers `file_list`, and the second request's
  `role:"tool"` result is a real directory listing. The `[tool]` trace and the
  exit code are *not* evidence: `tool_start` fires before tool lookup, so an
  unknown tool still prints a trace and exits 0.
- Design notes in `arch/headless-run-cli.md` §4.5 (incl. effect-roots
  semantics: `agent.workspace` / `--cwd` configure the file-tool roots;
  without either, strict containment fails closed).

---

## v0.137.3 (2026-12-03)

### feat(webui): 模型行补 input 输入类型编辑（text/image/audio/video）

此前 `models.providers[].models[].input` 在 WebUI 只透传不编辑（防保存丢数据），手动
加的模型无法声明输入模态——而契约是未声明 = 纯文本（core `modelAcceptsInput`），
多模态模型不声明 input 时图像等内容会被 `convertMessage` 降级。本次补齐表单闭环：

- 模型行新增「输入类型」勾选组（text/image/audio/video；固定顺序 = 序列化顺序；
  组级 `role=group` 无障碍名）。勾选态判据唯一走 core `modelAcceptsInput`（不做散点
  复制）；至少保留一项——取消最后一个勾选不生效（未声明行保持未声明，不产生
  静默声明）。
- 序列化：未触碰的行不写 `input` 键（保持「未声明」）；编辑过的行按勾选集显式落盘；
  已声明值（含空数组 `[]`）原样往返——此前空数组保存会被静默改成「未声明」，
  而 `modelAcceptsInput([])` 与未声明的判定相反，属语义翻转。
- i18n 中英 6 键（`modelSettings.fieldInput` / `fieldInputHint` / `inputText…Video`）。
- 回归锚 `ModelSettingsPanel.test.tsx` 6 例：透传不丢（含空数组往返）、编辑落盘且
  不动他行、取消最后一个不生效、未声明行主路径（勾图像落盘 ['text','image']）、
  防静默声明。全量套件通过。

已知边界：「测试连通并拉取」不自动探测 input（provider /models 端点无模态信息），
保持预设带值 + 手动勾选；引擎目前仅对非文本模态做门控（'text' 恒放行），不含
text 的声明（如 ['image']）属预留语义；同表单的 `temperature` 仍为透传不编辑
（同缺口，另行补）。

---

## v0.137.2 (2026-12-03)

### fix(client-tools): send_file / html_ui display 投递即完成，不再挂起等 UI 回执

**问题**（2026-12-03 大哥报告）：send_file 发文件时用户不在 session，工具一直 running
等「客户端回执」；running 中切回 session 也不补回执，一直挂到 TTL 超时。

**根因**（两层）：
- 直接 bug：WebUI `ClientToolCallCard`「挂载即 resolve」的 effect 竞态——`firedRef`
  在 setTimeout 回调前就置位，而 effect 依赖 `[locked, onReady]`（onReady 每渲染
  新内联引用），任何一次重渲染都会 cleanup 掉未触发的 timer，随后 effect 因
  firedRef 已置位直接 return，回执永不补发。切回会话的 `openSession` 必然产生
  渲染突发（多批 setState + `listSessionFiles` await + live overlay 重取），
  回执被吞、挂到 `ttlAt` 超时。
- 结构根因：回执定义是「UI 挂载卡片」，把**送达**与**被看见**耦合——文件已持久化
  （file release + 历史重建 FileCard），用户不在场却阻塞 Run 到超时，还把送达
  误报 `expired` 失败给 LLM。

**改动**：
- **delivery 语义**（`gateway/gateway/client-tools-host.ts`）：`send_file` 与
  `html_ui`（mode≠form）**投递即完成**——`releaseFile`/`saveHtmlAsset` 成功即终态
  `succeeded`（结果 `data.delivered:true`，send_file 附 fileId/name/mime/sizeBytes），
  不挂 pending、不发 `client_tool.pending`、**不需要 live 路由**（无 provider
  照常投递；路由有则记 targetClientInstanceId 审计）。判定唯一实现
  `isDeliveryCall`（按名判定，产品契约不随客户端 descriptor 漂移；send_file 恒是；
  html_ui 仅 mode='form' 等人）；迟到 UI 回执按已终态拒。输入型（html_ui form /
  photo_capture）仍挂 pending 等人（`arch/client-tools.md` §4.5）。资产落盘失败
  fail-loud 返回 error，不谎报 delivered。
- **effect 竞态修复**（webui `ClientToolCallCard.tsx`）：firedRef 只在回调真正
  执行时置位 + latest-ref 回调（`ClientToolCallCard.resolve.test.tsx` 回归锚，
  修复前 2/3 失败；含 form 模式不得自动回执的负向锚）。
- **WebUI born-terminal 展示接线**（`ChatWorkspace.tsx`）：终态 call 随
  `clientToolCalls` 事件合并 html_ui 预览（`webViewsFromCalls`）；live 新到文件
  聚焦右栏文件 tab（对齐旧 onFileRef 行为）。openSession 恢复窗口抑制聚焦、
  空态不收文件不聚焦——防刷新自动打开会话弹「文件」模态浮层抢焦点。
- **openSession 竞态窗口**（`web/runtime/store.ts`）：`clientToolCalls` 拉取与
  live 事件的陈旧窗口改**单调合并**（`pickClientToolCall` 终态优先 = 唯一规则，
  live 入口同规则防终态回退；`mergeClientToolCalls` 并集 + 尾部 200 上限）；
  切换分支订阅建立后重取一次补齐 chat 提交前丢失的事件（带会话守卫防跨会话污染）。
- 契约文案更新（html_ui `{shown:true}` → `{delivered:true}`；卡片残余回执路径同步）；
  `fileRefFromToolResult` 保持对旧 `{shown:true}` 历史结果兼容（含用例）。

**测试**：`gateway-client-tools`（send_file 投递即完成 / 无 live 路由可投递 /
迟到回执被拒；html_ui display 即完成、无路由可投递、资产落盘失败 fail-loud、
form 仍等人）、`ClientToolCallCard.resolve`（重渲染不吞回执 + form 不自动回执）、
`client-tool-calls-merge`（单调规则 / 截尾 8 用例）。独立评审（fresh-eyes）2 major
4 minor 已核实修复；全量 6334 passed / 9 skipped，lint、五包 build 绿。

**已知限制**：WebUI 心跳只覆盖 activeSessionId，切走 >90s provider 过期——
输入型工具在用户久离后调用仍 `client_unavailable` 快速失败（同属「在场耦合」，
本次未动，另行处理）。

---

## v0.137.1 (2026-12-03)

### feat(providers): volcengine-ark factory plugin + anthropic-compat dialect mechanism

- **火山方舟 thinking 方言适配**（出厂插件 `plugins/volcengine-ark`，`plugin: "volcengine-ark"`）：
  Anthropic 协议端点（`/api/plan`、`/api/coding`）的 `thinking.type` + `output_config.effort`
  wire——off → `thinking:{type:'disabled'}`（deepseek / kimi 实测真关），低/中/高 →
  `enabled` + effort `low`/`high`/`max`（顶档对顶档带映射，三家有效档位带一致）。
  **GLM-5.x 始终思考**（`thinking.type:'disabled'` 400 = 本插件立项现场）：off 不可表达，
  显式降档 `low` 并告警（`options.unexpressible:'throw'` 可改 fail-loud）。
- **实测纠偏**（17 探针打真实 `/api/plan`，两处官方文档被推翻，预设以实测为准）：
  kimi-k3.x 接受 `thinking.disabled` 且真关（文档注「不使用 thinking 参数」误导）；
  deepseek-v4.x 的 `output_config.effort:'none'` **不**真关思考（文档称 none→关），
  off 形状必须走 `thinking.disabled`。证据与方言矩阵见插件 README 与
  `arch/thinking-level.md` 续二。
- **机制**：`@octopi-agent/engine/plugin-sdk/anthropic-compat`
  （`integration/providers/anthropic-compat-provider.ts`：per-family thinking 片段、
  `unexpressible: clamp-lowest|throw`、按模型名正则选家族；厂商插件只带预设常量）。
  `anthropic.ts` 抽出 `buildThinkingWire` 缝合点——默认标准 Anthropic 形状逐字保持
  （thinking-level 既有 18 用例不改自过）。**能力声明按模型细化**：
  `ModelProvider.getThinkingLevels(modelName?)` 增可选模型名（多方言 provider 的可表达集
  按模型而异；glm 无 off，UI 档位裁剪随之精确），resolver 合成层已接。
- **api+plugin 叠加（2026-12-03 大哥拍板）**：`api`（协议族，anthropic-messages /
  openai-completions）与 `plugin`（方言叠加）从「恰好其一」放宽为「可同设、至少其一」——
  schema superRefine 与 `createProviderFromConfig` 工厂同闸改宽。`PluginProviderFactoryContext`
  新增可选 `api`，插件工厂按协议族分支：volcengine-ark 双线（anthropic-messages →
  anthropic-compat 家族方言；openai-completions（`/api/v3`）→ openai-compat 片段，off 不发
  形状）；**deepseek 同步双分支**——anthropic 线（`api.deepseek.com/anthropic`）探针实测
  接受全部标准形状（disabled 真关 / enabled+budget_tokens 可用 / budget≥max_tokens 不报
  400），走 anthropic-compat **空家族** = 内置标准 wire，openai 线保持既有方言；两机制
  构造器各加协议族守卫（配错 fail-loud）。anthropic-compat `families` 放宽可空（空方言集 =
  标准形状回落的正当表达）。预设表：deepseek 预设补 `api: openai-completions`，其
  anthropic 接入方式与方舟 agent-plan / coding-plan anthropic 方式补对应 `plugin` 叠加。
  WebUI 模型设置页改版：API 协议下拉对所有 provider 可见（插件 provider 不再只读锁死），
  新增「适配插件」字段（datalist 建议出厂贡献，留空 = 内置适配器）；`testProvider`
  模型发现按 api 协议族探测，**纯 plugin 无 api 的存量接线按插件注册声明的
  `defaultApi` 回落**（`PluginProviderRegistration.defaultApi` 新字段：工厂内部分支
  的诚实镜像——volcengine-ark 声明 anthropic-messages、deepseek 声明
  openai-completions；未声明的插件仍 fail-loud 拒绝探测）；example 增 volcengine-ark
  叠加示例。向后兼容：仅 `plugin` 的旧接线仍合法（方舟 anthropic 线缺省语义不变）。
- 测试：`plugin-provider-volcengine-ark.test.ts` 17 用例（解析 fail-loud / 方言映射 /
  显式降档与去重告警 / 三家族预设端到端 / api 叠加双线与守卫 / 空家族回落 /
  defaultApi 注册声明）；deepseek 双分支端到端用例；config-apply 探测用例
  （defaultApi 回落 → degraded、未声明 fail-loud）；路由用例改叠加语义；
  全量 6316 passed / 9 skipped，lint、五包 build、arch/check-sync 绿。
- 已知限制：thinking 块（含 signature）多轮回传未做（方舟现容忍，与 anthropic 既有
  遗留同项，单独立项）；doubao 家族未探针不预设（`options.families` 可扩）。

---

## v0.137.0 (2026-12-02)

### chore(release): open v0.137 minor — archive v0.136 segment

- **Minor bump 0.136.37 → 0.137.0**（五包 lockstep：octopi-agent 与
  @octopi-agent/{core,engine,gateway,webui}）。
- **v0.136 段归档**：33 条（2026-11-27 – 2026-12-02）原文迁至
  [`changelog/v0.136.md`](./changelog/v0.136.md)；索引表 v0.136 行由
  `this file (current)` 改指向归档文件，v0.137 接任 current。
- 本条目即新 minor 段首条；后续条目按 Changelog Discipline 顶部前置。

---

## Index


| Segment | Location |
|---------|----------|
| v0.137 | this file (current) |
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
