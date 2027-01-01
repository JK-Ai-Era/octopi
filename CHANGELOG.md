# Changelog

Entries of the **current minor** only; every completed minor segment is archived under
[`changelog/`](./changelog/) (see the index at the end). New entries are prepended at the top
of the entry section — write rules live in `AGENTS.md` → Changelog Discipline.

---

## v0.163.28 (2027-01-02)

### fix(config): wizard completion re-attests the security fingerprint

Field report: after finishing `octopi init --web` in an org mode, a newly created member's first chat failed with `security_config_drift: … (changed: deploymentMode); restart required to re-attest`.

Root cause: the wizard writes `deploymentMode` / `language` into `octopi.json`; both are **security boundary sections** in the integrity fingerprint. The completion path (`OnboardingService` → `onConfigApplied` → `ConfigApplyService.applyFromDisk`) hot-applied the config but never went through the console attestation channel (`reattestAfterSecurityWrite`) — every other console write path (agent CRUD, section writes, cleanup) does. So the startup fingerprint stayed stale and the very next run was refused for anyone.

Fix: `applyFromDisk` now calls `reattestAfterSecurityWrite(snapshot, ['deploymentMode', 'language'], 'onboarding')` — the whitelist is exactly what the wizard declares it writes (out-of-scope changes still refuse attestation, so a pre-existing tamper cannot be washed), and the warnings are returned in the result. Regression anchor added in `tests/config-apply.test.ts`.

## v0.163.27 (2027-01-02)

### fix(storage): frozen skill index temp file collides under same-millisecond concurrent saves

CI failure: `tests/skill-freeze.test.ts` — `FileFrozenSkillIndexStore.save` raced on the same temp path. The temp name was `${target}.tmp-${process.pid}-${Date.now()}`: two concurrent saves in the same process within the same millisecond resolve to the **same** file, the winner's `finally` deletes it (`rm(tmp)`), and the loser's `link(tmp, target)` then fails with ENOENT. Temp name now includes `randomUUID()` (matching the existing pattern in `playwright.ts`), so every save owns its temp file. Regression anchor strengthened to 16-way concurrent `Promise.all` (the old name necessarily collides; verified stable over 8 consecutive runs).

## v0.163.26 (2027-01-02)

### fix(onboarding): drop the "initialization method" step

The Web wizard's second page asked the user to pick CLI vs Web — pointless once the user ran `octopi init --web` (or plain `octopi init` in a terminal): the entry point **is** the choice. Removed the `init-mode` step from the shared state machine (ONBOARDING_STEPS: 8 → 7), along with the `InitMode` type, `OnboardingChoices.initMode` field, its validation branch, the CLI's no-op branch, the Web render case and the four i18n keys. `choices.initMode` is no longer rendered to the client. README (en/zh) and arch §3 step table synced to seven steps.

## v0.163.25 (2027-01-02)

### fix(webui): settings search box can no longer be prefilled with the browser-saved username

Field report: the settings search input rendered as `<input type="search" ... value="admin">`. The code never sets `admin`: `query` starts as `useState('')` and the post-render DOM check shows the input is written by the **browser password manager** (the account sub-page carries password fields; the manager fills the saved username into the nearest text-like input on remount). `autoComplete="off"` (v0.163.22 defense) does not stop password managers.

Harder defense: the search box is extracted into a controlled `SettingsSearchBox` that is `readOnly` by default (password managers do not fill read-only fields), becomes editable on focus and returns to read-only on blur; a ref effect also realigns the DOM value to the controlled state if anything writes it anyway. Regression anchors: readOnly + empty on mount, editable while focused, controlled value/clear button.

## v0.163.24 (2027-01-02)

### fix(webui): wizard provider detail panel sits under the selected card

The access-mode picker / Base URL / API key detail panel was rendered after the whole provider list (bottom of the page) instead of directly under the selected provider card — selecting a provider near the top of the list meant scrolling past every other provider to find the inputs. The panel now renders inside the selected card's `.wizard-card-group`, immediately below the card button. Regression anchor asserts the detail panel is the selected group's second child and that the selected group is the first (top) group.

## v0.163.23 (2027-01-02)

### fix(init): wizard completion no longer lands in personal mode; provider page absorbs the API-key step

Two field reports on `octopi init --web`:

- **After finishing the wizard in an org mode the console still came up as personal** (the v0.163.21 reload fix did not hold on a real machine). Root cause: `serve-webui` captured `--deployment-mode` from argv **once at startup**, and on first boot the config has no `deploymentMode` at all — the wizard writes it later, so `/octopi-config.js` kept serving the startup snapshot and `requiresLogin()` stayed false after the reload. Fix: `webuiStartCommand` passes `--config-path` and serve-webui re-reads `deploymentMode` / `language` from `octopi.json` **per request** (`liveWebSettings`; unreadable → startup snapshot fallback). Verified end to end against a live serve-webui process: same process flips from no `deploymentMode` to `multi-organization` as soon as the file changes.
- **Provider step polish + API key merged into the same page** (nine-step state machine → eight, CLI and Web share it): the access-mode picker is now a set of selectable option cards (radiogroup with notes) instead of a raw `<select>`, the selected provider's detail panel holds access mode / custom Base URL / API key together, and the standalone `api-key` step is gone (`provider` validates the key too; key hints and `requiresApiKey` are per access mode, so keyless presets like Ollama show no key field). Switching provider clears the previous provider's draft key / overrides / access mode — both client-side and in `mergeOnboardingChoices` (a stale key must not leak into the new provider's `.env` line). Probe failure's "re-enter key" now lands on `provider`.

## v0.163.22 (2027-01-02)

### fix(settings): menu visibility narrowed by role (no permission → not shown); search-box autofill defense

Third field report on v0.163.20 (two issues):

- **Member accounts could see model catalog / entitlements / tenant & members menus** — the settings face rendered `registry`-class panels for any login and left the permission error to the panel internals. Ruled otherwise on the machine: **items without configuration rights are not shown at all**. The viewer is now four-tier (`host-face | platform-admin | tenant-admin | member`, from `registryMe`: isPlatformAdmin > role=admin > member, fail-closed member) and the access-class matrix is re-anchored cell-by-cell in `settings-access.test.ts` (new classes `account` / `tenant-admin` / `platform-ops`). Registry management panels align with the E-series authorization semantics (catalog = platform face; entitlements/members/agents/usage/mounts = tenant face; account & channel bindings = signed-in/owner face); host-face no longer sees registry panels (personal deployments lose the dead "needs tenant identity" menus).
- **Settings search box showed a prefilled `admin`** (re-appeared after switching sub-pages): browser password manager autofill (the account sub-page carries password fields; the manager fills the username into the nearest text-like input on every remount). Defense: the search box declares `autoComplete="off"` and a non-form field name; the change-password inputs already declare `current-password`/`new-password` semantics. Browser-side behaviour itself cannot be unit-anchored — stated as such.

## v0.163.21 (2027-01-02)

### fix(init): wizard completion reloads for a fresh runtime-config; key copy corrected + `octopi serve key` recovery

Second field report on v0.163.20 (two issues):

- **Org-mode deployment still landed in the console with "需要租户身份" and no account menu** (the v0.163.18 login-gate fix held in tests but not on the machine). Root cause, two layers deep: `requiresLogin()` reads `injectedConfig()` — a **page-load-time snapshot** — so after the wizard's apply writes the new deployment mode, the login gate keeps judging the old mode; and the token clear ran in an effect (post-render) while the gate recomputation ran synchronously in `onDone` (ordering inversion). Fix: wizard completion now clears the stale registry token and **reloads the page** — runtime-config re-injects fresh, the login gate judges the new mode (org modes land on the login page), and the account menu renders by the real identity. Same shape as the logout finish.
- **Access-key copy was stale**: it pointed at `channels[type=http].apiKey` in the config file — a retired key in a retired location. Since the B-1 secure-by-default change the key lives in `~/.octopi/.env` (`OCTOPI_HTTP_ACCESS_KEY`) and the channel config stores only a `${…}` reference. Wizard/login-page copy now states the real location and the recovery path.
- **New `octopi serve key`**: shows the console access key again when forgotten (plaintext on stdout for piping, provenance notes on stderr; four states — key / env-ref / none / unreadable — via the same `readConsoleAccessKey` single source). New anchor `tests/cli-serve-key.test.ts` (4).

## v0.163.20 (2027-01-02)

### feat(account): top-bar account menu (username + popover)

- The app header's far right now carries a persistent account identity (username) — click opens a popover with the account card (name, role with platform-admin badge, organization) plus **change password** (inline form, shared `ChangePasswordForm`) and **sign out** (shared `signOut` helper). No registry identity (personal/host deployments) renders nothing — zero-placeholder, consistent with the bell/badge philosophy.
- `ChangePasswordForm` / `signOut` extracted from `AccountPanel` as single-source shared pieces consumed by both the settings panel and the popover (no duplicated auth flows). New anchor `AccountMenu.test.tsx` (4: zero-placeholder, popover content, inline change-password POST, sign-out revocation).

## v0.163.19 (2027-01-02)

### feat(account): WebUI personal account management (⑤) + wizard password-field copy

- **Account panel** (Settings → system → Account): signed-in account name, role (with platform-admin badge), organization; **change own password** (current-password verification, ≥8 chars, other sessions revoked while the current one stays online); **sign out** (server-side token revocation best-effort, local credentials always cleared, back to the login page). Falls back to tenantId display when the org detail is not readable (plain members).
- **New self-service endpoints**: `POST /registry/me/password` (`RegistryService.changeOwnPassword` — old-password check via the shared `verifyUserPassword` single source extracted from `authenticate`; audit action `user_password_changed` records revoked-session count) and SDK `registryChangeOwnPassword` / `registryLogout`. `registry_invalid_credentials` maps to 401 in `sendError` (same semantics as login; precise code wins over the `registry_invalid` family).
- **Wizard copy** (deployment-test feedback): the password field now reads "设置 admin 管理员密码 / Set the admin password" — the admin username is `admin` (env `OCTOPI_ADMIN_NAME` override), stated explicitly instead of implied.
- Panels register through the exhaustive `PANEL_IDS` / `PANEL_ACCESS` (`account: 'registry'`) with the fail-closed settings-access reconciliation test. New regression anchors: `tests/gateway/account-self-service.test.ts` (5), `AccountPanel.test.tsx` (5).

## v0.163.18 (2027-01-02)

### fix(init): deployment-test feedback batch — wizard UX, stale credentials, login gate (4 of 5)

Field feedback from a fresh-machine `octopi init --web` deployment test (v0.163.17):

- **Elevated privileged-declaration default unified to yes** (was `n` on the `serve start` gate while the init wizard chain already defaulted `y` — two answers to the same question). Brings the gate in line with the 2026-12-26 ruling ("elevated scenarios default y too; Enter starts, privilegedAck still recorded; decline explicitly with n"). Prompt copy now states the default. Behaviour anchor updated (`wizard-prompt-lifecycle`).
- **Provider step**: every card click now renders selection state before advancing (a failed submit no longer looks like "clicks do nothing"); the access-mode picker and custom Base URL form render directly under the selected card (`wizard-provider-detail` in the single-column grid) instead of at the bottom of the 10+-card list. Single-mode providers skip the picker (unchanged).
- **Stale-credential fix (root cause of the post-wizard 401 and "需要租户身份")**: re-initialization issues a new console key and a new registry.db, but the browser kept the old localStorage credentials (which outrank the served key injection). The wizard's closing step now writes the freshly issued console key over the stored one and clears the stale registry token; `App` recomputes the login gate on wizard completion instead of trusting the initial `loggedIn` snapshot (an old token used to fake "logged in", skipping the login page and leaving every tenant panel at "need tenant identity").
- **Login-gate path parity with CLI init**: after the wizard completes, the deployment lands on the login page (org modes) exactly like the CLI-init flow — same underlying engine state machine/apply for both renderers, only the credential handoff differed.
- WebUI account management (identity/org display, logout, password change) is tracked separately.

## v0.163.17 (2027-01-02)

### fix(tests): governance table baseline moved into the repo (CI ENOENT)

- CI failed with `ENOENT arch/config-governance.md`: the governance test (defence 3, "table ⇄ schema sync") compared the schema gov annotations against a generated table that lived in **gitignored** `arch/` — an in-repo test with an out-of-repo baseline. Local runs were green only because the developer's `arch/` working tree exists; a CI checkout never contains it. (Swept the suite: this was the only test reading files under `arch/`.)
- Root fix, not a skip: the generated all-key ownership table now lands at repo root `gov-ownership-table.md` (same family as `octopi.schema.json` — generated, checked in, single source), and `tests/config-governance.test.ts` reconciles against that file. `arch/config-governance.md` keeps the narrative; its table block is replaced by a pointer (no two copies of one table). Regeneration unchanged: `GOV_TABLE_WRITE=1 npx vitest run tests/config-governance.test.ts`.
- Verified in CI semantics: the test passes in a `git worktree` checkout with no `arch/` directory at all (the exact ENOENT condition), plus the full suite (8102) and lint.

## v0.163.16 (2027-01-02)

### test(gateway): keyless-deployment fixtures use production-shape auth annotations (§9.5 NIT-2)

- Six `isHostFace`-axis test files (`service-restart`, `plugins-toggle-write`, `gateway-notification-endpoints`, `plugins-detail-routing`, `gateway-approval-attribution`, `knowledge-describe-gateway`) now express the keyless deployment as `authInfoForTest(noToken: {kind:'open'})` instead of omitting `authInfoOf` (unannotated = fail-closed `invalid`, which represents no deployment). Zero expectation changes: the swap is cell-equivalent on every asserted axis — host-capability gate 503s, PII `redactTarget` = `!isHostFace` (capability axis, verified at the consumption points before the swap), routing, and approval attribution (`approverIdentity` DI). Closes the last item of the §9.5 review disposition (NIT-3 stays: the unannotated 401 copy keeps the verbatim legacy string by design).

## v0.163.15 (2027-01-02)

### refactor(gateway): registry identity resolution single-sourced at the gate (config-governance §9.5)

- Token→identity resolution now happens exactly once, at the gate (`resolveAuthInfo`, all deployment modes — `open` no longer short-circuits without parsing); the gate annotation (`HttpAuthInfo`) carries the full registry `User` record. `WsTenantIdentity` (3-field) is retired: `RegistryIdentity = User` (name/role/status/createdAt ride along; `/registry/me` and usage/quota `user.role` checks read the full record). NOTE: exported-type rename for `@octopi-agent/gateway/protocols/http.js` consumers.
- Router identity verdicts are annotation-only: `resolveRequestUser`, `configAuthGate` and the registry layer no longer read the `X-Registry-Token` header or call `registry.resolveToken` (the logout face keeps one raw-token read — revocation needs the token value: data, not verdict). The behaviour matrix is preserved cell-for-cell in production assemblies (real-gate→real-router anchor `tests/gateway/registry-identity-single-source.test.ts`, incl. capability cells: token-only is refused by the host-only `/metrics`, key+token passes both dimensions). Two degenerate assemblies now fail loud instead of silently double-parsing: token use without `resolveRegistryIdentity` wired (was: router self-parse narrowing; now 401 — wire the hook; the daemon always does) and unannotated router-direct calls (fail-closed, mirroring `isHostFace`).
- Independent review (del-26b57380): 0 BLOCKER / 0 MAJOR. `none` (no-credential) verdict tightened to fail-closed (unreachable today; guards future exempt faces); test assembly mirror scope documented (`tests/helpers/gate-auth-info.ts`); host-face fixtures use full `User` records. Also fixes a latent test defect found during review: `gateway-ws-auth.test.ts` injected the identity hook under a nonexistent option name (`resolveWsIdentity`) — it was never wired; renamed to the real option (those tests now exercise the production hook and are stricter for it).

## v0.163.14 (2027-01-01)

### feat(engine): audit T0 tamper-proofing — chain verification wired, out-of-band audit-dir writes alerted and refused (ops-privileged-mode §9)

- `OpsAuditJournal.verifyAndAlert()`: full-chain verification at ledger load (runner ledger + gateway `ops.registry.jsonl`), alerting on break — `ops.audit.chain_broken` entry appended (tail intact) plus `console.error`; tail-corrupt degrades to log-only because append refuses to rechain (designed fail-loud, never launders tampering).
- `OpsAuditedFileEffects.auditPaths`: file-effect writes touching the audit dir are **越权写审计目录** — recorded as `ops.audit.write_detected` and refused with `ops_audit_write_refused`. `writeFile`/`appendFile` refused preventively (the write never happens); `record*` forms keep the undo record first, then refuse (honest tiering for tool-side writes). Ledger appends use raw fs and bypass the decorator — no self-interference.
- `octopi ops audit verify`: read-only on-demand chain verification for the host (exit 1 on break). Event vocabulary += `ops.audit.chain_broken`, `ops.audit.write_detected`.
- Honest tiering (principle 8): shell direct writes to the audit dir remain un-interceptable at write time — chain verification is the backstop; T0 is accident-grade tamper evidence, non-repudiation stays with the P5 export envelope.
- Anchors: `tests/harness/ops-audit.test.ts`「T0 防篡改接线」(verifyAndAlert broken-chain + tail-corrupt, preventive refusal, record* undo-then-refuse, rename dual-end, non-audit paths unchanged).

## v0.163.13 (2027-01-01)

### feat(gateway): trust-model closure — host face ⇔ console key; tenants authenticate by registry token only (config-governance §9.4 方向 a)

- Gate (`protocols/http.ts`) dual-channel admission: console key = host face; valid `X-Registry-Token` = tenant identity (`resolveRegistryIdentity` shared by HTTP gate and WS auth frames). Bad credential → 401 fail-loud **including key bearers** (「该头在场则坏凭证 401」aligned across gate and router). The "no header = host face" premise is now gate-enforced: headerless requests past the gate necessarily hold the console key.
- WS: `registryToken`-only auth = tenant connection (`authedVia='registry'`); A2 host gate tightened — host-target chat requires a console-key-authenticated connection.
- "Gate-passed = host" consumer sweep (independent review del-4738bd20 + re-review del-7a4a2605): router `approverIdentity` (config-state) authorization criteria replaced by `isHostFace(req)` (per-request auth conclusion, `authInfoOf` DI, unannotated = fail-closed) across service/restart, fleet (previously ungated), plugin toggle/config, skills review/enable, jobs (`jobHostGate`), notification endpoints & channel instances (`endpointWriteGate`), security-key writes (`refuseUnauthenticatedSecurityWrite`), danger-section writes, config rollback, host session/run faces; visibility/redaction criteria on the same axis; `/health` agents tenant-filtered like `GET /agents`. `denyHostFace` unified (registry = 403 `registry_forbidden`, unauthenticated = 503 legacy copy). **`isHostFace` accepts only `kind==='apiKey'`** — keyless (`open`) deployments keep the established "unauthenticated deployments refused" semantics (re-review BLOCKER-1).
- `/registry/login` gate-exempt (password = own credential); passwordless name-login requires host face + strict loopback (`remote===''` fail-closed); password login per-IP rate limit (in-flight counting; success never clears the bucket).
- `/registry/register` policy guard: host face or platform admin (identity single-source `resolveRequestUser`; "first registration has no bare-network grab surface" holds for apiKey deployments only — documented). SDK `fetchSessionFile` uses `buildHeaders()` (registryToken included).
- Tests: `host-face-gate` (23-face registry-403 sweep + 23-face open-503 + fail-closed + /health filter), `trust-model-gate` (gate matrix, built-in faces, WS, A2, real-wired exemption, keyless end-to-end), `registry-api` (register policy, name-login prerequisite, rate-limit anchors).

## v0.163.12 (2027-01-01)

### fix(config): host self-privilege boundary — drift coverage widened, attest chain scoped, dead security keys refused at startup

Closes arch/config-governance.md §9.3 (ops-privileged-mode §4.3 three items):

- **Drift coverage widened to the deploy/hostDerived domain** (`SECURITY_BOUNDARY_SECTIONS`
  single source in `config-integrity.ts`): subsystems, knowledge.service/projects, web,
  gateway, documents, observability, observer, fleet, agentRuntime, language, deploymentMode
  now enter the security fingerprint alongside effectPolicy/security/agents/plugins — an
  agent-side write to any of them is drift (refuse new runs + `ops.config.security_changed`).
- **Attest-chain coverage ledger**: generic section writes now re-attest **unconditionally**
  (the widened fingerprint would otherwise false-trip console writes to observer etc.; the
  anti-white-wash `allowedChanged` scope still refuses to attest changes outside the write's
  own section), and `cleanupUnknownKeys` re-attests scoped to the removed keys' segments
  (cleanup can never launder pre-existing drift). **Plugin writes and rollback deliberately
  keep the no-reattest restart-confirm semantics** (`plugin-config-write.test.ts` /
  `config.rollback.attest_skipped` anchors) — the scoped attest chain cannot wash those
  drift states either.
- **Dead config keys must never stand in for a live gate** (§9 checklist, v0.48
  `security.preset` lesson): unknown keys inside the security boundary domain
  (effectPolicy/security/agents/plugins/deploy surfaces) now fail startup with
  `config_unknown_security_key` instead of a silent warn-and-strip; unknown keys elsewhere
  keep the warn behavior (legacy compatible). `isSecurityBoundaryKey` is the single source.
- Guards: §9.3 判据锁 (no boundary-domain section is `apply: 'hot'`), boundary-domain drift
  anchors, dead-key startup anchors (`tests/config-dead-security-key.test.ts`), scoped
  cleanup-attest anchor. `ops-privileged-mode.md` §9 checklist updated (audit-hash-chain
  item remains open — P2 audit batch, honestly left unchecked).

## v0.163.11 (2027-01-01)

### feat(config): role-tiered settings face — gateway authz gate + WebUI rendering by role

Closes arch/config-governance.md §9.2 (tenant-management-plane M2「按角色渲染」):

- **Gateway `configAuthGate`** (`web/api/router.ts`): every `/config/*` read/write is now
  gated by identity × gov.auth. No `X-Registry-Token` = host-face (unchanged semantics per
  multi-tenancy.md §9.1); a registry identity gets 403 `config_forbidden` on host-ops-class
  targets ("host console only") and needs platform admin for everything else (tenant-admin /
  member are refused outright); bad credentials 401. Section write authority = **strictest
  leaf in the section** (`getConfigSectionAuth` — mixed sections like `knowledge` resolve to
  host-ops), custom routes use per-path `getConfigPathAuth` (`models.level` = platform-admin,
  `models.providers`/`embedding`/`rerank`/`decision`/`browser.engine` = host-ops).
- **Section registry**: `ConfigSectionSpec.auth` derived at load from the Zod segment schema
  gov tags (single source; `SECTION_AUTH_NO_SCHEMA` covers language/web/gateway/channels,
  all host-ops per the matrix). `GET /config/sections` (new) serves the spec list incl. `auth`
  so the frontend never copies the section list.
- **WebUI role rendering** (`components/settings-access.ts` + `SettingsWorkspace`): viewer
  (host-face / platform-admin / registry-user) × access class (always / registry /
  platform-admin / host-face) filters subgroups and items; `PANEL_ACCESS` is an exhaustive
  `Record<SettingsPanelId,…>` anchored by test. Fail-closed: unknown identity or missing
  section auth hides (less visibility, never more). Server gate remains the real authorization.
- Guards: 4th config-governance line — section-auth derivation cross-checked against the
  composed suite schema (engine/suite drift = red); role-gate route matrix
  (`tests/gateway/config-role-gate.test.ts`); pure filter matrix (`settings-access.test.ts`).
- Residual tension registered (arch §9.4, awaiting ruling): §9.1 host-face trust assumes the
  console key is host-ops-only, but M-12 shares it with every remote login — deliberately
  omitting the registry header falls back to host-face. Not changed here (settled trust model).

## v0.163.10 (2027-01-01)

### fix(config): remove definition whitelist dead keys (name/description)

- Whitelist narrowed to `model`/`persona`/`tools`/`skills` (`src/registry-bridge.ts`
  `ALLOWED_DEFINITION_KEYS`). New input carrying `name`/`description` is now rejected with
  `registry_invalid_definition` and a tailored hint (display metadata lives on the agent
  record's `name` column) instead of the misleading "host-governed" message. Both keys were
  provably dead: `normalizeConfigRaw` strips them, `resolveAgentDefinition` never reads them,
  `AgentRecord` has no `description` column — same shape as the 2026-12-05 `contextEngine`
  removal (config-governance.md §9.1 closed).
- Legacy data migration: `registry/db.ts` strips the removed keys from stored definition JSON
  on every open (idempotent, behavior-neutral — the values never took effect). Single source
  `REMOVED_DEFINITION_KEYS` shared by the migration and the bridge's error hint.
- `octopi agent new` wizard no longer writes `name`/`description` into the definition JSON
  (record.name is the display source); its preset description was never consumed there.
- `DEFINITION_FACE_KEYS` removed from `config-schema/gov.ts` (no consumers left); the whitelist
  cross-check now requires every whitelist key to map to a `gov.scope='tenant'` config key with
  no definition-face exceptions.
- Tests: dead-key rejection anchor (`registry-bridge.test.ts`), legacy-strip migration anchor
  (`registry-admin-face.test.ts`), fixture sync (`tenancy-session-gate`, `e1-model-catalog`,
  webui `RegistryAdminPanels`).

## v0.163.9 (2027-01-01)

### feat(config): key-level governance metadata (gov tags) + three-guard tests

- **Config governance plane** (arch/config-governance.md, ratified 2027-01-01): three laws
  (blast-radius decides the owning tier / tenants reference supplies, never create them /
  governance overrides may only tighten) × two axes (scope `platform|tenant|user` × auth
  `host-ops|platform-admin|tenant-admin|owner`) with a monotone-override rule. Five classes
  A–E map to seven GOV class codes (`deploy`/`supply`/`supplyRouting`/`govern`/`hostDerived`/
  `asset`/`tune`); E (engine tuning knobs) is closed as platform-default, not delegated.
- `packages/engine/src/config-schema/gov.ts`: `GOV` class constants + `resolveGovLeaves`
  (leaf walk with inheritance merge) + `resolveGovAtPath` + `findIncompleteGov`. Tags ride
  Zod `.meta({ gov })` and flow through `toJSONSchema` (machine-readable; `.meta` is
  non-mutating so shared fragments are safe to tag at use sites). Segment-level tags at the
  composition sites (`engine.ts`, `src/config-schema/index.ts`), leaf exceptions at definition
  sites (`agent.ts` whitelist four keys = asset; `models.ts` providers effective=next-run /
  level=supplyRouting; `substrate.ts` knowledge safety keys; `browser.ts` network/confirm).
- `tests/config-governance.test.ts` three guards: ① full-leaf coverage (every key classified —
  an unclassified new key fails CI) ② **whitelist cross-check mechanizing MAJ-5**: every
  registry-definition whitelist key must map to a `gov.scope='tenant'` config key
  (`ALLOWED_DEFINITION_KEYS` exported from `src/registry-bridge.ts` as the single source);
  `name`/`description` are definition-face-only keys (proved stripped by `normalizeConfigRaw`)
  ③ arch doc table sync — the full key→governance table in `arch/config-governance.md` §4 is
  schema-derived (`GOV_TABLE_WRITE=1 npx vitest run tests/config-governance.test.ts`
  regenerates) and drift-checked in CI.
- No behavior change: pure metadata + tests + docs. `octopi.schema.json` regenerated (gov keys
  flow through). Known findings registered in arch §9 (definition `name`/`description` dead
  keys; settings face lacks role-tiered rendering; host-mode agent self-privilege surface).

## v0.163.8 (2027-01-01)

### feat(registry): model offerings must resolve to a configured L1 provider/model

- `RegistryService`: new `ModelSupplierCatalog` injection (`createModelSupplierCatalog` shared
  factory → `flattenModels` single source). `createModelOffering` and `updateModelOffering`
  (when rewiring `providerRef`/`modelId`) reject refs that miss `models.providers` with
  `registry_invalid_model_ref` (HTTP 400, same family as the definition write soft-check).
  No catalog attached / no `models` context = unchecked (legacy boundary, same as fork 5a).
  Orphan handling: only rewiring is checked — an offering whose L1 entry changed can still be
  disabled/renamed; runtime `resolveModelEntitlement` semantics unchanged.
- `ModelCatalogPanel` (WebUI): provider / model inputs are now two-level `<select>` dropdowns
  fed by `/config/models` (`getConfigModels`, the same `models.providers` list); L1 load
  failure surfaces an explicit degraded notice (`modelCatalog.suppliersLoadFailed`).
  Bilingual i18n added (`selectProvider` / `selectModel` / `suppliersLoadFailed`).
- **Wiring fix (E1 leftover)**: `gateway.attachRegistryModelRefResolver` was called by daemon
  *before* `gateway.start()`, when `this.registry` did not exist yet — `this.registry?.attach…`
  was a silent no-op, so the E1 definition write soft-check never ran on the production path.
  Now both the ref resolver and the supplier catalog are staged (`pendingModelRefResolver` /
  `pendingModelSupplierCatalog`) and attached right after `RegistryService.create` in `start()`.
  Daemon wires `createModelSupplierCatalog` alongside `createModelRefResolver`.
- Tests: `tests/e1-model-catalog.test.ts` (supplier check on create/update, orphan disable/rename,
  read-modify-write patch keeps original wiring, no-catalog boundary, shared factory shape guards),
  `tests/gateway-registry-api.test.ts` (HTTP 400 mapping incl. user input containing `_not_found`),
  `tests/gateway/registry-attach-wiring.test.ts` (attach-before-start wiring, stop→start re-attach,
  set-once double-attach), `ModelCatalogPanel.test.tsx` (two-level dropdown filtering, L1
  load-failure / empty-L1 notices, disabled submit).
- Tester review (1 MAJOR + 8 MINOR + 5 NIT) all fixed: orphan boundary test now truly constructs
  an orphan; dropdown tests assert real filtering; gateway staging made set-once; rewire check
  compares values (not field presence); supplier catalog guards malformed raw config (null instead
  of 500); error-code family mapping anchored on the code prefix; startup warns when resolver /
  supplier catalog are not attached; empty-L1 UI notice + stale-selection cleanup + dedupe.
- Full suite green (732 files / 8003 tests); lint + typecheck clean.

## v0.163.7 (2026-12-31)

### test(registry): E4 route + migration regression coverage (closes MINOR-4 / NIT-3)

- `tests/gateway/e4-account-routes.test.ts` (route-level, review MINOR-4): PATCH status →
  `setUserStatus` + disabled token 401, passwordless-login disabled → 401 (anti-enumeration),
  invalid status → 400 `registry_invalid_status`, role·status compound/neither → 400
  `registry_invalid_patch`.
- `tests/e4-account-lifecycle.test.ts` (review NIT-3): pre-E4 schema (users without `status`,
  `model_offerings` without `offering_type`) → migration adds columns, existing row defaults
  `status='active'`.
- Full suite green (732 files / 7992 tests); lint + typecheck clean.

## v0.163.6 (2026-12-31)

### feat(webui): member-panel disable/enable + status badge (E4 §4 face)

- `TenantMembersPanel`: per-member **Disable/Enable** action (calls `registrySetUserStatus`;
  disable behind a confirm) + a **disabled** status badge. Authorization semantics stay in
  `RegistryService` (single source) — the UI surfaces the server's 409 (`registry_last_admin`)
  rather than re-implementing the last-active-admin rule. Closes the §4:131 member-panel gap
  registered in `enterprise-platform.md` §9 (E4 enforcement + API shipped in v0.163.5).
- Bilingual i18n (`tenant-admin.ts` zh/en): `statusDisabled`, `actionDisable`, `actionEnable`,
  `disableConfirm`.
- Tests: `TenantMembersPanel.test.tsx` disable-action case (PATCH `{status:'disabled'}` behind
  confirm). Full suite green (731 files / 7987 tests); lint + typecheck clean.

## v0.163.5 (2026-12-31)

### feat(registry): E4 account lifecycle — users.status, disabled 三闸, token-revocation closeout, offeringType extension slot

- **Data model** (`arch/enterprise-platform.md` §5/§6-E4): `users.status ∈ {active, disabled}`
  (schema migration, same-batch precedent as `role`) + `model_offerings.offering_type`
  (`model` | `feature` — **schema-only extension slot**, feature semantics not implemented per §7).
- **disabled 三闸** (criterion: a disabled account is rejected at all three gates):
  ① **登录拒** — `authenticate` + passwordless name login return `null`/401 (same shape as a
  wrong password, anti-enumeration); ② **auth_tokens 全撤** — `setUserStatus(disabled)` revokes
  all session tokens (in one transaction); ③ **新 run 准入拒** — `createRunAdmissionChecker`
  throws `user_disabled` at the account level (before registry/tenant scoping — config agents
  included). Existing runs drain (no mid-run abort).
- **Token-revocation closeout** (OP-TEN-3): `resetUserPassword` revokes all session tokens
  (regression-tested); `resolveToken` now also deletes a disabled account's token row (prevents
  revival on re-enable); `issueToken` refuses disabled accounts (defense in depth).
- **Last-active-admin guards** (review MAJOR-1 fix): `setUserStatus`/`setUserRole`/`removeUser`
  all use an **active**-aware admin count (`countActiveAdminsInTenant`/`countActivePlatformAdmins`
  single source; disabled admins don't hold a slot) — closing a lockout bypass where one could
  disable an admin then demote/remove the last active one.
- **API/SDK contract**: `PATCH /registry/tenants/self/users/:id` accepts `role` XOR `status`;
  `RegistryUserDto.status`, `RegistryOfferingDto.offeringType`, `registrySetUserStatus` added.
- **Review (Tester)**: verified each finding; fixed MAJOR-1 (guard bypass) + MINOR-1/2/3/6/7/8
  (admission scope + §9 registration, token cleanup, test un-masking, DTO, error-code prefix,
  transaction) + NIT-1; the E4 scope tension (§4:131 WebUI panel vs §6-E4 steps) is registered
  in §9 (enforcement + API shipped; WebUI member-panel button is a §4 follow-up).
- Also fixes a pre-existing E3 test typecheck debt (`tests/e3-quota.test.ts` import path +
  `ReliabilityConfig`/`LLMResponse` literals) that was breaking `npm run lint`.
- Tests: `tests/e4-account-lifecycle.test.ts` (11 — three-gate rejection, enable recovery,
  un-masked token revocation, last-active-admin regression, status default, offeringType).
  Full suite green (731 files / 7986 tests); lint + typecheck clean.

## v0.163.4 (2026-12-31)

### feat(governance): E3 quota & metering — per-subject period budgets, usage ledger, dual-point enforcement, usage dashboard

- **Data model** (`arch/enterprise-platform.md` §2.1/§2.2): new `quota_policies`
  (per-subject period totals, `scope+subject_id` unique, two-level user??tenant
  resolution) + `usage_records` in `usage.db` (single writer = gateway). Quota
  semantics is "how much this user/tenant may burn this period" (§1 orthogonality
  + §3 `quotaState(userId)`) — **not** per-offering; the reserved per-offering
  `quota_policy_id` columns stay null (future per-model granularity).
- **Metering** (zero new measurement points): `remoteExecute` captures the run-end
  `usageLedger` snapshot (`run.guard.metrics`) and persists it with the attribution
  triad (tenantId/userId/periodKey) + offeringId → `usage_records`. Ledger is the
  truth; dashboard is a rebuildable projection.
- **Admission enforcement** (`quota_exceeded`, criterion ①): `createRunAdmissionChecker`
  now checks `quotaStateFor` after entitlements (independent of catalog/ref);
  over-quota registry runs are rejected at dispatch (fail-loud, unit/used/limit/period
  in the message).
- **Run-internal enforcement** (criterion ①): remaining quota is converted into a
  per-run `policyUnits` ceiling injected via `RunRequest.quotaRemaining` → dispatcher →
  Runner → `runAgentWithReliability` (min-merged, "tighten-only"). Reuses the P2/P3
  control ladder (wrap-up → stop → `policy_stopped`) with an honest quota message
  (only attributed when the quota ceiling is the binding constraint).
- **Usage dashboard** (criterion ②): `/usage/self` (member, read-only) + `/usage/summary`
  (platform/tenant admin, tenant-filtered) + `/registry/quota*` (admin CRUD) + SDK +
  `UsageDashboardPanel` (bilingual, settings-face two-level IA). Ledger aggregation
  equals dashboard numbers (rebuildable).
- **Review (Tester)**: fixed 2 BLOCKER (metering event-type mismatch `run.guard.metrics`;
  `/usage/*` routing → 404) + 5 MAJOR (cross-tenant `usageByOffering` leak, period
  mismatch, quota-message mis-attribution, silent metering gap / handle leak, test
  harness cast) + selected MINORs (limits unit whitelist, tenant-scoped usage lookup,
  audit tenant attribution, barrel export, dashboard unit display, limits parse guard,
  subject-existence validation). Spec boundaries registered in §9 (cost/unit policy,
  period anchor, no-tenant runs, export).
- Tests: `tests/e3-quota.test.ts` (quota eval, two-level resolution, admission reject,
  ledger=dashboard aggregation, injection→policy event) + `tests/gateway/usage-quota-routes.test.ts`
  (routing/auth/cross-tenant/period). Full suite green (728 files / 7969 tests).

## v0.163.3 (2026-12-31)

### fix(tools): file_search exact counts for single-file searches (+ honest exactness flag)

- Single-file `path` roots no longer stop scanning at `max_results`: the returned
  `matches` array is still capped, but `totalMatches` and `matchedFiles[].matches`
  are now exact — `totalMatches === 1` proves exactly one matching line (counts are
  per matching line; `lineMatches` dedupes in-line repeats). Previously the probe
  always reported `truncated: true` with a lower-bound count, so uniqueness could
  never be proven from a capped result.
- New contract field `totalMatchesExact` (review MAJOR): uniqueness claims hold only
  when it is true. A mid-read failure (new `diagnostics.filesScanFailed`) marks the
  result not-exact with a hint instead of silently claiming exactness — stream read
  errors were previously swallowed.
- Directory roots keep the early-stop lower-bound semantics (performance on large
  trees; pinned by test), with one cleanup (review MINOR): the context_lines final
  flush can no longer leak one match past the cap — overflow matches are neither
  retained nor counted (`totalMatches === matches.length === cap`).
- Contract surfaces synced: `SearchResult` JSDoc (per-line counting, exactness
  preconditions), tool description + `path`/`max_results` parameter docs, age-view
  comment (l1_cap does not affect counts).
- Tests: `tests/harness/builtin-tools.test.ts` +3 and assertions extended (exact
  count at cap with matchedFiles, the previously-impossible uniqueness probe,
  directory lower-bound pinned, context_lines deferred-count exactness, the
  final-flush leak regression, chmod-000 mid-read failure ⇒ `totalMatchesExact=false`).
  Full suite 7956 green (9 skip), lint 0, arch/check-sync green. Independent review
  (1 MAJOR / 3 MINOR / 3 NIT) verified finding-by-finding and all fixed or accepted
  with rationale (F7 directory exactly-at-cap stays conservatively truncated — old
  semantics, intentionally kept).

## v0.163.2 (2026-12-31)

### feat(registry): channel run principal — binding owner (「谁的 bot 谁负责」)

- **Channel run principal landed (decision 2026-12-31, option a)**: channel sessions'
  run subject = `binding.ownerUserId` — "whose bot, who is accountable". Account-set
  narrowing / admission now judge the owner's account for channel runs. (Quota
  attribution will follow this owner semantic at E3 — fork 4a; this change does no
  metering.)
- `bindings` gains `owner_user_id` (nullable): default = binding creator; explicit
  owner assignment/change is a tenant-level admin action (shared `assertTenantAdmin`
  gate); explicit owner outside the binding tenant is rejected
  (`registry_cross_tenant_owner`; "unknown id" and "other tenant" return the same
  error — no existence oracle). Legacy rows stay NULL = unowned: channel runs fall
  back to tenant-set-only judging (explicit legacy semantic, pinned by drill tests).
- Owner-anchor integrity (independent-review MAJOR fixes): deleting a binding owned by
  someone else requires tenant/platform admin (blocks the delete-and-recreate bypass of
  the owner gate); `removeUser` refuses while the user still owns bindings
  (`registry_user_owns_bindings`, HTTP 409) — an owner is transferred or removed
  explicitly, never left dangling (a dangling owner would silently drop account
  narrowing to tenant-set-only).
- Trusted principal channel unchanged (`Trigger.userId`); the fill happens at the
  channel dispatch plane (`gateway handleInboundMessage`): authenticated principal
  (WS/REST identity) wins; channel messages without identity fall back to binding owner.
  The admission checker is untouched (E2 dispatch-plane enforcement stands). Registered
  boundary: explicit-addressed / binding-less routes and unowned bindings have no
  account principal (tenant-set-only judging) — same class as the host-face no-account
  boundary (arch/enterprise-platform.md §9).
- Scope note: option b (「谁指挥 agent 就只能用谁的权限」) belongs to the planned
  tenant-level/platform-level agent topic — separate initiative, recorded in
  arch/enterprise-platform.md §9.
- Management surface: `ownerUserId` on `POST/PATCH /registry/bindings` (admin-gated
  change; invalid non-string values are rejected 400, never silently defaulted;
  response DTO carries `ownerUserId`), SDK `RegistryBindingDto.ownerUserId`, WebUI
  channel bindings panel owner chip + edit selector (owner sent only when actually
  changed; members-load failure is surfaced, not swallowed).
- Tests: `tests/registry-bindings.test.ts` (default owner pinned to creator, explicit
  same-tenant owner write, cross-tenant owner 400, member forbidden / tenant admin
  change with DB read-back, delete-guard and removeUser-guard regressions, HTTP
  passthrough + validation, pre-migration legacy DB upgrade path) and **tenancy-drill
  station 7** (end-to-end: unauthenticated channel message → owner account narrowed →
  `model_not_entitled` with no LLM call; owner switched to an un-narrowed account →
  runs normally; legacy unowned binding → tenant-set-only judging). Full suite 7950
  green (9 skip), lint 0, arch/check-sync green. Independent review (2 MAJOR /
  8 MINOR / 4 NIT) verified finding-by-finding; both MAJORs fixed with regression
  tests, remaining items fixed or registered as boundaries in arch/enterprise-platform.md §9.

## v0.163.1 (2026-12-31)

### feat(registry): enterprise resource governance E2 — entitlements + run admission

- **Entitlements (L3, `tenant_entitlements` / `user_entitlements`)**: tenant set
  (tenant admin picks within the platform-visible catalog, fork 2a) ⊇ account set
  (per-user narrowing). Fail-closed convergence — account set cannot exceed tenant set
  cannot exceed catalog: over-level writes rejected (`registry_invalid_entitlement`,
  HTTP 400). Tenant uncheck/revoke cascades account-set reset in-transaction (re-checking
  never silently revives stale allow rows). `removeUser` clears orphan rows.
- **Run admission enforcement at the dispatch plane** (`gateway remoteExecute`): the
  checker runs where registry + trusted principal + agent provenance are all available
  (review M1/M2/M3 root fix — the earlier Agent.run-layer enforcement was removed as a
  wrong-layer design: untrusted senderId principal, no agent provenance). Codes:
  `model_not_found` / `offering_disabled` / `model_not_entitled`; error text is
  tenant-safe (display name only, no providerRef/modelId supply coordinates — invariant 6
  spirit). Host config agents exempt (§9: platform's own keys); registry-managed only.
- **Trusted principal channel** (`Trigger.userId`, T4b tenantId propagation pattern):
  filled from WS/REST authenticated identity — never `senderId` (client-supersonable,
  review M2). `SessionData.ownerUserId` storage anchor added (fork 7). Channel scenarios
  remain an account-set blind spot (channel session owner definition pending decision —
  registered in arch/enterprise-platform.md §9).
- **Scope**: primary model reference only (modelRefResolver single source); fallback
  chains and message-level modelOverride are registered pre-E3 boundaries.
- Management API `GET/PUT/DELETE /registry/entitlements/{tenant|user}/…` (two-level gate:
  platform admin all, tenant admin own tenant; user-plane cross-tenant unified 404 — no
  existence oracle; unsupported methods 405) + WebUI "Model entitlements" subpage
  (`models.entitlements`) + per-user narrowing expander in the members panel
  (inherit/allow/deny with fail-closed visuals). Tenant-facing catalog serialization
  forced through `toTenantOfferingView` (route tests anchor the call).
- Audit vocabulary 20 (+`entitlement_set`/`entitlement_removed`; targetTypes
  `tenant_entitlement`/`user_entitlement`).
- Independent review fixes (4 MAJOR / 9 MINOR / 3 NIT): dispatch-plane enforcement
  (production path was fail-open behind a test seam), trusted principal instead of
  senderId, config-agent exemption, cascade reset, orphan cleanup, routing 405/404/
  GET-symmetry, assembly snapshot staleness (resolved by removal), de-identified error
  text, gate-branch test anchors, audit-vocabulary JSDoc drift.
- Tests: `tests/e2-entitlements.test.ts` (12) + route gate anchors (23 in
  `gateway-registry-api`) + members-panel narrowing (3) + **tenancy-drill station 6**
  (end-to-end dispatch: disabled-account run rejected `model_not_entitled` with no LLM
  call; enabled account runs normally). Full suite 7938 green (9 skip), lint 0,
  arch/check-sync green.

## v0.163.0 (2026-12-31)

### feat(registry): enterprise resource governance E1 — model catalog

- **Model catalog** (`model_offerings`, platform asset): create/update/disable offerings.
  `providerRef`/`modelId` are platform-face wiring; `toTenantOfferingView` strips them for
  tenant-facing serialization (invariant 6). Management API `GET/POST/PATCH
  /registry/offerings` (platform-admin gate, fork 2a) + WebUI "Model catalog" settings
  subpage (`models.catalog`: create / rename / disable). `UNIQUE (provider_ref, model_id)`:
  re-wiring or re-enabling goes through PATCH of the existing row (no delete — audit anchor).
- **`resolveModelEntitlement` single source**: resolved / disabled / not_found / legacy
  verdicts against the catalog. **fork 5a** — empty catalog = legacy pass-through (existing
  deployments unaffected); a non-empty catalog (even all-disabled rows) counts as enabled.
- **Definition-write soft check**: `createAgent`/`updateAgent` validate every model
  reference (`model` + `fallbackModels`) via `createModelRefResolver` (shared factory
  resolving through `resolveModelConfig` — level names, exact `provider/model` ids incl.
  provider keys containing `/`). Bad refs rejected at write time (`registry_invalid_model_ref`,
  HTTP 400); wired by daemon and CLI wizard; onboarding seeding exempt (host self-assembly).
- **Audit**: 18-action vocabulary (+`offering_created`/`offering_updated`, targetType
  `model_offering`, tenant `platform` sentinel).
- Independent review fixes (3 MAJOR / 5 MINOR / 3 NIT): HTTP status mapping via the
  existing `*_exists` naming convention (409, no new map); resolver moved from hand-rolled
  string splitting to the `resolveModelConfig` single source (level-map + fallbacks);
  CLI write path wired; panel false-empty state + 403 symmetry; `contextWindow`
  positive-integer validation; aria labels.
- Tests: `tests/e1-model-catalog.test.ts` (13 cases incl. shared-factory regressions) +
  route-level anchors in `tests/gateway-registry-api.test.ts` (403/201/409/400) +
  `ModelCatalogPanel.test.tsx` (4 cases, real-request assertions). Full suite green, lint 0.

## Index

| Segment | Location |
|---------|----------|
| v0.163 | this file (current) |
| v0.162 | [changelog/v0.162.md](./changelog/v0.162.md) |
| v0.161 | [changelog/v0.161.md](./changelog/v0.161.md) |
| v0.160 | [changelog/v0.160.md](./changelog/v0.160.md) |
| v0.159 | [changelog/v0.159.md](./changelog/v0.159.md) |
| v0.158 | [changelog/v0.158.md](./changelog/v0.158.md) |
| v0.157 | [changelog/v0.157.md](./changelog/v0.157.md) |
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
