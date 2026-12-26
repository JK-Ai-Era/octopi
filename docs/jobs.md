# Scheduled Jobs

Jobs are **config-level recurring tasks** for a main agent: on a cron or interval
schedule, the agent runs a prompt unattended — each fire is its own run. They
differ from `timer_*` / `schedule_*` (session-scoped, agent-initiated): jobs live
in configuration, survive sessions, and are managed in the WebUI.

## Data model

```text
~/.octopi/
  jobs/job-<id>.json   # declaration (single source of truth; human-editable)
  jobs.db              # run projection (job_runs + read state; sole writer: JobService)
```

A job file holds `name`, `enabled`, `agentId`, `model` (`"inherit"` or a model
id), `schedule` (`{"cron": "0 9 * * *"}` or `{"every": "30m"}`), `session`
strategy, `prompt`, `notify`, `catchUp`, `onOverlap`, and `createdBy`
provenance. Files are written atomically (temp + rename) with a hash-based
optimistic lock; hand-written unknown keys are preserved on rewrite.

**Schedule guardrails**: minimum fire interval is 5 minutes (`* * * * *` is
rejected with an explicit error), with a per-hour wake budget. Invalid job files
are surfaced in the WebUI and skipped — never silently fixed.

**Session strategy**:

- `ephemeral` — a fresh session per fire, auto-archived after the run (job
  sessions are hidden from the workspace history list).
- `fixed` — one persistent session; after each **successful** run the session is
  compacted automatically (failed runs keep their context intact for
  inspection). If a previous compaction has not finished at the next fire, the
  run starts anyway.

## Execution semantics

Fires are accounted **before** dispatch (at-most-once). A run that is still in
flight at the next fire causes that fire to be recorded as `skipped`
(`onOverlap: skip`). `runNow` (WebUI button, REST, or tool) acks immediately and
settles in the background — outcomes land in `job_runs`. After N consecutive
failures (default 3) the job is auto-paused with an explicit marker.

Scheduled runs are **unattended**: `ask_user` is refused fail-loud and
confirmation gates fail fast — nobody is watching, so no path may block waiting
for a human.

## Script gate (pre-agent script)

A job may declare an optional `script` that runs **before** the agent phase, so a
cheap, deterministic check can decide whether the agent is woken at all (a pure
script job costs zero tokens):

```jsonc
"script": {
  "command": "node",                 // run via execFile — no shell
  "args": ["scripts/check.mjs"],
  "cwd": "scripts",                  // workspace-relative; absolute paths and ".." are rejected
  "timeoutMs": 60000,                // default 60s, hard cap 10min
  "wakeWhen": "exitNonZero",         // always | exitNonZero | stdoutNonEmpty | never
  "promptOutputBytes": 16384,        // cap injected into the prompt (default 16KB, max 64KB)
  "maxOutputBytes": 1048576          // cap kept on disk (default and hard cap 1MB)
}
```

`wakeWhen` decides whether the agent phase runs after the script: `always`
(default when `prompt` is set), `exitNonZero` (a non-zero exit is a *signal*,
not a failure), `stdoutNonEmpty`, `never` (pure script — also forced when
`prompt` is omitted). A fire whose script does not wake the agent creates no
session and consumes no tokens.

Output is tiered: full stdout/stderr goes to
`~/.octopi/jobs/output/<runId>.log` (up to `maxOutputBytes`, truncation
marked); `resultSummary` and notifications keep a 2KB head; the agent prompt
receives a `<script_output>` block capped at `promptOutputBytes` (head 3/4 +
tail 1/4, explicit truncation marker, labelled as data — not instructions).

**Approval gate**: any script **authored or modified by an agent** (marked
`scriptAuthor: "agent"`) — whether the agent creates the job or edits the
script of a job the user owns — lands disabled with `pendingApproval` and never
arms or fires until a human approves it (`POST /jobs/:id/approve`; reject with
`POST /jobs/:id/reject`). Approval is bound to an execution fingerprint (all
script fields + wakeWhen + schedule + agentId/tenantId; the prompt is not
bound): changing any of them — by the agent, by the user, or by hand — clears
the approval and returns the job to pending (a hand edit shows up as
`approval_stale` at arm/fire time). Scripts the user wrote themselves (WebUI /
hand-written files, `scriptAuthor: "user"`) need no approval, and a user edit of
an agent's script does **not** auto-approve: it becomes pending again. The
Enable toggle does not substitute for approval: `PATCH /jobs/:id` with
`enabled: true` on a pending script job is rejected (`job_approval_required`),
and the UI disables Enable while the job is pending.

Scripts run with a **scrubbed environment** (deny-by-default allowlist — PATH,
HOME, LANG, TMPDIR and similar; host secrets and API keys are not inherited)
plus `OCTOPI_JOB_RUN_ID`. Output is written owner-only to
`~/.octopi/jobs/output/<runId>.log` (stdout plus a `--- stderr ---` section;
the newest 500 files are kept); a failed run appends a stderr tail to its error.

Guardrails: gate stages and pure script jobs may fire as often as every minute
(the 5-minute minimum exists only to cap LLM runs); they consume no wake budget —
the hourly wake budget is charged only when the agent is actually woken.
Non-zero exits count as failures except under `wakeWhen: exitNonZero`.

## Result notifications

Every run completion is a notification (derived from `job_runs`, no second
source of truth) and appears in the WebUI notification bell. A job may also
push results to an IM channel (`brief` summary or `full` result text). Push
failures are retried once, then recorded as `notifyError` on the run — they
never affect the run itself. The channel selector enumerates registered
channels automatically (plugins included).

## Agent tools

Agents can manage their own jobs: `job_list`, `job_get`, `job_create`,
`job_update`, `job_run_now`. Creation is scoped to the calling agent
(`createdBy: "agent:<id>"` provenance); cross-agent management is rejected.
Standard `tools.allow/ask/deny` policy applies.

## WebUI

The **Jobs** page (top bar) lists jobs with schedule, next fire and last run
status; the detail pane shows run history with the full session transcript per
run, and a "run now" action. The form validates cron expressions live with a
next-3-fires preview, exposes the optional pre-agent script (command / args /
cwd / wakeWhen / timeout / caps), and allows an empty prompt when a script is
set (pure script). Agent-created script jobs show a **Pending approval** badge
in the list and an approve / reject banner in the detail pane (run now is
disabled while pending); run rows show the script exit code.

## Migration

The legacy `agentRuntime.schedule` list has been **removed** (2026-12-17): the
config key is gone and legacy entries are no longer executed. Any leftover in
`octopi.json` surfaces as an unknown-key startup warning (nothing is rewritten
automatically); recreate those jobs as `~/.octopi/jobs/` files (WebUI form or
hand-written JSON).

See also: [Session schedules](session-schedules.md) (session-scoped, agent-initiated timers).