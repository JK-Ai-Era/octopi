# Changelog

Entries of the **current minor** only; every completed minor segment is archived under
[`changelog/`](./changelog/) (see the index at the end). New entries are prepended at the top
of the entry section — write rules live in `AGENTS.md` → Changelog Discipline.

---

## v0.158.5 (2026-12-22)

### fix(session): stale save must not roll back fileReleases/clientToolCalls metadata

**问题**：`send_file` 发送的文件在刷新页面 / 切换会话 / 重启服务后从文件面板点开报 `file fetch failed: 404`（审计 `file.denied: not_released_or_wrong_session`）。根因是 `save()` 的 metadata 浅合并只护「缺键」不护「旧值」：Runner 在 t0 加载的长驻 `session` 对象已带有旧的 `metadata.fileReleases` 数组（第一个文件），运行中第二次 `send_file` 经 `updateMetadata` 写入的新数组（[旧, 新]）在回合末整包 `save` 时被旧数组原样覆盖 → 新文件从持久化索引消失；重启后 `FileReleaseService` hydrate 不到该 fileId → 404。同一会话第一个文件能留下、后续每个都丢，面板里两文件时旧的可读新的 404。

**调整**：
- **SessionStore 契约**：`save` 对已有会话 metadata 按 `load` 时挂载的基线快照（`SESSION_METADATA_BASE` 符号）做**三方合并**——调用方改动过的键胜出，值与基线相同的键（陈旧快照）保留磁盘现值；无基线对象退化为原浅合并（调用方键优先、删键仍必须 `updateMetadata`）
- **core/types/session.ts**：`attachSessionMetadataBase` / `readSessionMetadataBase` / `mergeSessionMetadataForSave` 单一实现；`save` 成功后刷新调用方对象基线（同对象多次 save 不被误判陈旧）
- **JsonlSessionStore / InMemorySessionStore**：`load` 挂载基线，`save` 走三方合并；标题三键 `titleUpdatedAt` 仲裁保持原样
- **测试**：`session-metadata-preserve` 补「陈旧非空数组值 save 不得回滚新增条目」（Jsonl + InMemory）；`docs/CONTRIBUTING(.zh).md` 契约同步

### fix(files): snapshot released bytes at send_file time — source deletion no longer 404s

**问题**：`send_file` 索引只存源文件绝对路径指针，源文件随后被清理（如 workspace scratch 清理）后内容 API 返回 404（审计 `file.denied: source_missing`），已「送达」的文件不可再读。

**调整**：
- **release 即快照**：`FileReleaseService` 注入 `resolveSnapshotPath`，release 通过校验/限额后将字节 `copyFile` → tmp → `rename` 到 `<sessions>/<sid>/released/<fileId>`；拷贝失败 fail-closed（`file.rejected: snapshot_failed`，不签发）
- **读取优先快照**：`FileReleaseRecord` / `FileReleaseIndexEntry` 增加 `snapshotPath`（旧索引条目无此字段回退源路径 `absPath`）；`readContent` 返回实际 `contentPath`，路由按 `contentPath` 流式下发
- **会话附属目录生命周期**：`harness/session/attachments/paths.ts` 增加 `SESSION_RELEASED_DIR` / `resolveSessionReleasedDir`（gateway 接线复用同一约定）；会话删除/封存搬运与归档恢复目录列表加入 `released`
- **测试**：`gateway-file-release` 补源文件删除后仍可读、快照写入失败拒绝签发、重启 + 源删除仍可读

---

## v0.158.4 (2026-12-22)

### docs(agents): settings-face sync constraint in AGENTS.md

- Config/schema change workflow now carries the settings-face sync checklist in
  the same change set: bilingual `settingsFace.fields.*` labels, `section-registry.ts`
  entries for new sections (both test-enforced — skipping turns CI red), and
  `.meta({default})` updated in the same commit whenever a runtime default changes
  (the one sync point with no mechanical guard against code-default drift).

### feat(engine/webui): full default-value sweep — 225 schema defaults traced to consumption sites

- **Complete default inventory** ("把代码中有缺省默认的都拉出来"): every registered
  config field was swept against its runtime consumption fallback (`?? literal`,
  `DEFAULT_*` constants, destructuring/guard-style defaults). 225 verified defaults
  are now `.meta({ default })` on the Zod schemas — 60 top-level fields + 165 nested
  leaves — each traced to a file:line evidence entry (catalog kept in the workspace
  as `scratch/default-sweep/findings.md` + `annotated.json`).
- **Machine-reconciled**: generated `octopi.schema.json` defaults were compared
  entry-by-entry against the annotation catalog (165/165 nested match + top-level
  spot checks). The metadata also enriches editor autocomplete.
- **Nothing fabricated**: mode-derived effectPolicy fields, opt-in objects, "no
  default" fields (runGuard.hardLimit/hardWallClockMs, budgetPolicy units/pricing,
  …) and dynamic paths (`<OCTOPI_HOME>/…`) carry no made-up values; quirks documented
  in field descriptions instead (e.g. fallbackDegradeTtlMs defaults to the fallback
  attempt TTFT; webSearch.fallbacks auto-appends a duckduckgo fallback).
- **JSON editor default template**: object fields now render a placeholder built from
  nested leaf defaults ("默认：" + pretty JSON), making whole-object/leaf defaults
  visible on the settings page — the largest previously-dark surface.

### fix(webui): dirty-state hint on settings cards; scalar control draft display; apply-level badge wording

- **Status reflects unsaved edits**: section cards no longer keep showing
  "✓ 已保存（需重启生效）" while the form has unsaved modifications. Dirty state
  switches the status line to "● 未保存修改（点「保存」后写盘）"; the save receipt
  only shows when the form matches what is on disk. Saving remains explicit
  (no live saving).
- **JSON/list drafts count as edits**: dirty detection compares rendered drafts at
  text level, so half-typed or invalid JSON immediately flips the status (previously
  only fully-parsed values counted and mid-edit JSON looked "unchanged"). After a
  successful save the form remounts clean.
- **Apply-level badge wording**: the badge next to the card title now states the
  apply level ("需重启生效" / "新 run 生效" / "保存即生效") instead of reusing the
  save-receipt wording "✓ 已保存（…）" — a badge describes when changes take effect,
  never claims a save happened.
- **Scalar sections**: the control now follows the draft value — previously editing
  an enum/scalar section snapped the control back to the loaded value until save.

### feat(webui/engine): settings field labels, descriptions, default hints and control polish

- **Field labels & descriptions** (capability-face polish on the new settings page):
  generic-section fields no longer render raw key names. Resolution chain: i18n copy
  (`settingsFace.fields.<section>.<key>.label/.desc`, zh + en) → humanized key →
  schema description. Bilingual labels cover every field of all generic/readonly
  sections; conservative one-line descriptions cover everything except the
  effectPolicy security cluster (labels only — copy is added gradually where
  semantics are verified). A reconciliation test reddens when a new schema field
  ships without a label.
- **Default hints on every control kind**: enum / JSON / list fields now show the
  schema default ("默认：X") when unset, matching the text/number/boolean hints
  (hint only — never pre-filled; the "未设置就是未设置" semantics are kept).
- **Verified defaults as schema metadata**: 16 fields (contextEngine ×8, modelCall ×2,
  schedules ×3, archives, session, webSearch) carry `.meta({ default })` traced to
  their consumption-site fallbacks; unverified fields carry no default — nothing is
  guessed. The metadata flows into `octopi.schema.json` editor autocomplete as well.
- **Control polish**: styled `<select>` (custom chevron) and checkbox (checked state,
  hover/focus) under `.schema-form`, token-based; shared by plugin config forms.

### feat(webui/gateway/engine): settings face P1 — 7-group config surface with generic section API

- **7-group settings IA** (`arch/settings-face.md`): left group list → full-width card flow
  (card specs: standard / full-width composite / entry). Existing panels (models, agents,
  browser, skills, plugins) move in unchanged; `#settings-services` deep link maps to the
  System & governance group.
- **Generic config-section API**: `GET/PUT /api/v1/config/sections/:name` backed by a
  section registry (`packages/engine/src/config-admin/section-registry.ts`) — 40 top-level
  sections registered with group / apply level / presentation / risk. Section JSON Schemas
  are generated live from the Zod schemas (single source of truth for field definitions).
  GET redacts secrets (`[redacted]` echo keeps stored values); writes use an optimistic
  hash lock, full-config validation before write, and keep the pre-write backup.
- **Security guards**: danger sections (security/credentials/tenancy/toolIsolation/
  effectPolicy/webSearch/…) refuse unauthenticated writes and re-attest the security
  fingerprint after write (same chain as agent.update); §4.3.1 hot-apply-forbidden
  effectPolicy leaves and `knowledge.projects.allowPublic` reject generic changes;
  a secret-smuggling guard rejects "keep stored key + change sibling fields" writes;
  GET never ships values of custom/readonly sections; `${VAR:-plaintext-default}`,
  `Authorization` and object-valued secret leaves are redacted. Config rollback now
  requires an authenticated console (restoring old backups can relax security sections).
- **Honest apply levels**: generic section writes report `restart-required` (no runtime
  config reload exists yet — a P2 `reloadRuntimeConfig` will downgrade per consumption
  point). Write warnings (unknown keys) surface in the card instead of being dropped.
- **UI**: unknown-keys cleanup banner restored (regression from the prototype rewrite);
  scalar sections (e.g. `toolIsolation`) render enum controls and are writable; object
  arrays render as JSON editors; invalid JSON drafts block save; secret inputs revert to
  the baseline value on clear; the appearance card adds product language (`language`
  section: set / clear) separated from the per-user UI language.
- Tests: `tests/config-sections.test.ts` (24 cases incl. guards/redaction/reattest),
  `packages/webui/src/components/settings-groups.test.ts` (registry ↔ render-list
  reconciliation), SchemaForm secret/draft cases. Full suite 7643 passed; lint green;
  `arch/check-sync.sh` green.

---

## Index

| Segment | Location |
|---------|----------|
| v0.158 | this file (current) |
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
