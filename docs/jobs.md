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
next-3-fires preview.

## Migration

The legacy `agentRuntime.schedule` list has been **removed** (2026-12-17): the
config key is gone and legacy entries are no longer executed. Any leftover in
`octopi.json` surfaces as an unknown-key startup warning (nothing is rewritten
automatically); recreate those jobs as `~/.octopi/jobs/` files (WebUI form or
hand-written JSON).

See also: [Session schedules](session-schedules.md) (session-scoped, agent-initiated timers).