# Changelog

Entries of the **current minor** only; every completed minor segment is archived under
[`changelog/`](./changelog/) (see the index at the end). New entries are prepended at the top
of the entry section — write rules live in `AGENTS.md` → Changelog Discipline.

---

## v0.157.2 (2026-12-18)

### feat(knowledge): RAG 后置判断试点 — RagJudge（三段式把关：粗排→重排→决策）

- **RagJudge 端口 + SystemOne 实现**（`harness/knowledge/rag-judge.ts`）：检索/重排产出候选后，
  以决策模型单次前向做「能否回答/下一步动作」快速裁决——固定两问（`can_answer` noul +
  `next_action` choice[answer|supplement|ask_user]），判决驱动 grounding 模式档：answer→inject、
  supplement→hint（材料相关但不足）、ask_user→none（交还对话反问）。state 传真实数据（问题+
  候选节选），负载有界（6 条 × 600 字符 / query 2000，工厂可覆盖）；协议守约校验（缺答案/形状错/
  胜出项越界）上抛，绝不带坏判决降级成坏注入。
- **判决→模式档契约**：judge 调档、score 分档管命中集资格；recall=hint 禁 inject 硬约束不放行；
  judge 判可答而 scoreFloor 通过集为空时取 hintable 头部（`inject_judge_answer_rescued` 如实标注，
  hint 地板仍是硬相关性底线）。
- **降级契约**（与 rerank 同构）：运行期把关失败/违例 → score 分档原行为 + warn + usedJudge 缺省，
  检索不因把关失败；创建期配置错经 `tryCreateSystemOneClientFromModels` 显式告警降级。未配置
  `models.decision` 时零行为变化。
- **配置面**：`knowledge.ragJudge: 'auto' | 'off'`（默认 auto = 配置了 models.decision 即把关；
  agents[].knowledge 覆盖全局）；轨线一次贯通——config.ts → zod(substrate/agent) →
  `knowledgeTuningFromConfig` → 检索器构造/每调用 → `/ground` 查询参数 → Client 适配器 →
  run-assembly（per-agent 缺省）。
- **接线**：engine-thread / query-worker 重建 SystemOneClient → RagJudge（boot models 子集扩
  `decision`）；local-stack 支持注入；KnowledgeBootModels/注释同步。
- **观测**：AutoGroundDecision 新增 `usedJudge`/`judgeVerdict`/`judgeConfidence`（additive）；
  GroundingPack 与 grounding 合成消息 metadata 同步透出（reason 串按档命名：
  `inject_judge_answer[_rescued]`/`hint_judge_supplement`/`hint_suppress_inject`/`none_judge_ask_user`）。
- 测试：rag-judge 单元 5 例（请求形状/负载有界/判决映射/协议违例上抛/客户端拒绝）、
  knowledge-rag-judge 集成 8 例（四档映射/hard 约束/降级/关闭/无候选不调用）、
  boot-config 映射 1 例、client-grounding defaultRagJudge 2 例。
- 真实冒烟（llama.cpp `active-decision-model`）：可答场景判决 `answer`（canAnswer 0.97，
  干扰项未骗过把关）；不可答场景判决 `ask_user`（canAnswer 0.0002）。
- **独立评审修复**（Tester，1 blocker / 2 major / 6 minor / 4 nit，逐条核实后修）：
  B-1 纯读路径 `read-http.ts` `/ground` 漏收 `ragJudge`（真实 db 走 Search Worker，agent 级
  覆盖被静默吞掉）→ 与 recall 同轨贯通 + 回归锚；M-1 `judgeConfidence`/`canAnswer` 未进
  GroundingPack/消息 metadata → 观测四字段全链透出（judgeMeta 单点组装）；M-2 manageLocal
  子进程 stdio 丢弃导致降级 warn 不可见 → `ready()` 快照暴露 rerank/ragJudge 创建可用态
  （`retriever.capabilities`）+ 父侧回读宣告（对称 sqlite-vec 先例）；m-1 try 收窄（映射编程错
  照常抛）+ 越界判决兜底降级 + switch default；m-2 rescue 注入集对齐送审前缀（单源负载帽
  `RAG_JUDGE_DEFAULT_MAX_CANDIDATES`；600 字符节选 vs 全文注记 give-up）；m-3
  `hint_suppress_inject` 语义如实（无注入集时不谎称压制）；m-4 数值守约（confidence/noul
  有限数 + [0,1]）；m-5 `AgentDefinition.knowledge` 补 `ragJudge` 类型 + run-assembly 去强转；
  m-6 docs/knowledge(.zh).md 双语补 RAG 后置判断小节与配置表行；n-1 根 barrel 对称导出；
  n-2 canAnswer 透出；n-3 local-stack 模式参数；n-4 `tryCreateRagJudgeFromModels` 单源工厂
  （engine-thread/query-worker 共用）。测试补锚：read-http 转发回归、观测四字段、压制语义、
  协议违例降级、数值域、默认负载帽、工厂降级、capabilities。

## v0.157.1 (2026-12-18)

### fix(knowledge): 进程停机不再落库中止态；暂停源不再误报「索引中」且提供「继续索引」

- **停机 ≠ 用户中止**：`KnowledgeIngest.dispose()` 原先调 `abortJobs()`，把 graceful shutdown
  （网关 SIGTERM/重启）写成 `knowledge_source_control.aborted=1` 持久化，重启后无人恢复——所有源
  永久停摆（向量停在 12099/12994、任务卡 queued）。改为 `jobControl.abortInMemory()` 只打断内存
  信号不落库；`runJob` 在 `disposed` 时保留 `running`（不标 done/failed/cancelled），下次启动由
  `reclaimOrphanRunningJobs` 回收为 `queued` 续跑；`EmbedRunner` 与 `ensureEmbedJob` 增加
  `disposed` 门控。真正用户级中止（`abortJobs`）语义不变、仍跨重启持久。
- **视图统计口径**：`statsForSourceIds()` 新增 `abortedSources`；`jobsQueued`/`jobsRunning` 排除
  已暂停源（否则 aborted 源的冻结任务被当成「待检查/索引中」）。
- **WebUI 知识库面板**：全部可见源暂停时 `hasActiveIndexing=false`，统计行显示「已暂停 N 源」，
  `继续索引` 按钮条件纳入 `abortedSources > 0`（中英文案同步）。
- 测试：knowledge-abort-persist 新增 2 例（dispose 不落库且重启可续跑；暂停源统计口径），
  KnowledgeAdminPanel 新增 1 例（暂停态不显示「索引中」、显示继续按钮）。

## v0.157.0 (2026-12-18)

### feat(models): decision model support — models.decision + SystemOneClient (TypeSafe System One)

- **`models.decision` 配置**（与 embedding/rerank 平级单槽）：model/baseUrl/path/apiKey/headers/
  maxQuestions/timeoutMs + provider 引用鉴权继承（`apiKey:""` = 强制无鉴权）；suite→gateway
  五路映射（守卫测试同步）；schema 重生成；example 样例（顺带把 rerank 样例里的个人端口换成
  llama.cpp 默认端口示例）。
- **SystemOneClient**（`capabilities/model-clients/systemone.ts`）：`{state, questions}` 请求
  （noul/choice/score 三类类型化问题），前置校验 fail-fast（问题数 ≤16/协议上限 32、choice
  2–255、score 2–10、instructions 非空），**全量概率结构原样解析**（probabilities/confidence/
  legend 不重算不归一，confidence 语义注释标明为分布集中度），协议原子性校验（缺任一答案即
  协议违例抛错）。鉴权头收编 `auth-headers.ts` 单源（rerank 同用，消除双份实现）。
- **`systemone-from-models` 工厂**：启用判据（model/baseUrl/provider 任一线索；单模型托管可不写
  model）、provider 引用继承 baseUrl/apiKey、缺 baseUrl fail-loud、boot 期 tryCreate warn 降级
  （消费点维持现有路径）。
- **WebUI 决策分区**：表单 + 实时拼接预览（预览即契约，与客户端同一拼接实现）+ `PUT/DELETE
  /config/models/decision` + 脱敏视图；配置回滚 L3 段对比纳入 models.decision。
- **实测修正**（llama.cpp Artemis-Decision-9B 真实调用）：score 答案 `probabilities` 为索引
  字符串→概率**对象**（非数组）、`legend` 为索引→描述对象——解析双形态兼容并原样保留。
  冒烟 PASS：noul/choice/score 三类问题返回全量概率结构（`usage.output_tokens` 恒 0）。
- 测试：systemone-client（请求形状/校验/解析/鉴权，11 例）、systemone-from-models（3 例）、
  endpoint-url systemone（2 例）、config-apply decision（2 例）、WebUI 决策分区（1 例）。
- **独立评审修复**（Tester，0 blocker / 1 major / 5 minor / 5 nit，逐条核实后修）：
  M-1 WebUI 保存丢未建模键（`headers`/`provider`/`request`）→ 三表单统一 `mergeExtras`
  透传袋（表单未建模键原样保留、apiKey 脱敏占位绝不回写）；m-1 协议解析补跨字段一致性
  （choice∈probabilities、score∈0..n-1、分布/legend 与 criteria 对齐、confidence∈[0,1]）；
  m-2 启用判据收编单源 `hasDecisionClue`（修 `??` 空串短路，引擎/服务端/前端三处同源）；
  m-3 embedding 鉴权头收编 `auth-headers.ts`（「唯一实现点」声明归真）；m-4 构造拼接改走
  `resolveSystemOneRequestUrl` 单源（预览即契约）；m-5 harness 公开面补 systemone 导出；
  n-1/n-2/n-3/n-4 校验对称、空容器 state/负 timeoutMs 拒绝、文案补 provider、关闭态可保存。
- **基建根修**（顺带还债）：webui tsconfig 原以严口径（noUnusedLocals + ES2022 lib）直查
  engine/core **源码**，clean build 震掉增量缓存即爆出存量死代码与 lib 差异全量误报——
  paths 改指向两包构建声明（dist/*.d.ts），消费方不再 type-check 别人源码。

## v0.156.4 (2026-12-18)

### fix(webui): drop machine-specific port from rerank Base URL hint

- rerank 分区 Base URL 提示不再写死 `127.0.0.1:18380`（个人部署端口会误导他人），改为通用
  「主机:端口」描述；placeholder 换成 llama.cpp 官方默认端口示例 `http://localhost:8080`。
  中英文案 + 面板测试同步。

## v0.156.3 (2026-12-18)

### fix(cli): WebUI API 重启必失败——respawn 强杀兜底与其进程位置结构性冲突

**现场**（2026-12-18 gateway.log 429472-429493）：WebUI 重启后 respawn 报
`old Gateway PID is still alive after kill — not starting a replacement`，服务空窗直到手动
`octopi serve start`。旧网关并非卡死——graceful 停机（channel 停止 + run 实例清理）实测
~65-70s 后自行正常退出（`[EXIT] code=0`）。

**根因**（三因素叠加 = 停机 >30s 时 API 重启必失败）：

1. 等待窗 `RESPAWN_WAIT_MS` 30s < 实际停机时长（run 实例清理慢）；
2. 超时走「强杀兜底」，但 respawn 助手由旧网关进程内拉起——旧网关是其**父进程**，
   `killProcess` 防自残守卫（不杀 self/ancestor）**必然拒绝**，该兜底在 API 重启路径上
   结构性永远走不通；
3. `killProcess` 返回值（是否确认退出）被丢弃——「拒绝杀（进程在优雅退出轨道）」与
   「杀了没死（真卡死）」同判为失败，不拉替代进程。

**修复**：

- `RESPAWN_WAIT_MS` 30s → 90s（盖过实测停机 + 余量）；新增 `RESPAWN_GRACE_WAIT_MS` 30s：
  强杀被守卫拒绝时按「旧网关在优雅退出轨道」处理，**继续等退出、退完照样收敛重拉**；
  两窗尽仍活才 fail-loud（诚实保留，不半重启）。
- respawn 消费 `killProcess` 返回值（确认退出 / 拒绝杀分流）；日志区分两种情形。
- WebUI `ServiceRestartButton` 恢复轮询封顶 90s → 150s（对齐 respawn 最坏路径
  90s 退出窗 + 30s 拒杀宽限 + 启动 ~10s + 恢复识别）。
- 测试：新增「拒杀后自行退完照样重拉（现场回归）」「拒杀且两窗尽仍活 fail-loud」两个
  时序分支用例（deps 注入，不真杀进程）。

## v0.156.2 (2026-12-18)

### feat(webui): live endpoint composition preview on settings page (embedding + rerank)

- **配置页实时拼接预览**：embedding/rerank 分区填 Base URL / Path 时，下方实时显示自动拼出的
  最终请求 URL。粘完整端点（如 `…/v1/embeddings`）会如实亮出双拼结果（`…/v1/embeddings/embeddings`），
  用户一眼可辨——不做启发式检测/纠正（检测清单永远列不全），只把事实摆出来。
  **预览即契约**：预览与真实请求共用同一份拼接实现，永不错位。
- **端点拼接收编单一实现点**（`capabilities/model-clients/endpoint-url.ts`）：embedding.ts 与
  rerank.ts 各自私有的 `joinUrl`/`defaultPath` 双份实现（评审已注记债）收编为共享模块；
  `normalizeEndpointBase`（trim + 去尾斜杠）成为唯一 base 判据——纯空白 baseUrl 现在在构造期
  fail-loud（rerank）/ 回落缺省端点（embedding），不再拼出荒谬 URL。
- 测试：`endpoint-url.test.ts`（缺省/显式 path/双拼如实输出/空白判据，8 例）、rerank 构造期
  空白 baseUrl fail-loud、面板预览联动（双拼亮出/正确填法/空态，2 例）。

## v0.156.1 (2026-12-18)

### feat(webui/config): rerank config surface on settings page + explicit embedding path field

- **配置页重排模型分区（models.rerank）**：与向量模型并列的独立表单——协议方言
  `cohere|voyage|tei|http`、模型名、Base URL、请求 Path、API Key（留空=保留现有；`${VAR}`
  形态）、精排条数 topN、超时；保存/移除均为 restart-required（rerank provider 在知识子进程
  启动装配）。全链路打通：`getModelsView` 脱敏视图（redactRerank，apiKey 只回显形态）→
  `PUT/DELETE /config/models/rerank`（config-apply `updateRerank`/`clearRerank`；apiKey 留空
  保留 + RedactedSecret 占位符还原，与 embedding 共用单一实现 `mergeRetainedApiKey`）→ SDK
  `updateModelRerank`/`clearModelRerank` → WebUI 表单。配置回滚的 L3 段对比纳入 models.rerank。
- **embedding 表单请求 Path 提升为带标签字段**：原先与批量/超时挤在同一无标签行里易被漏看；
  语义 = Base URL 为 API 前缀（可含 `/v1` 版本段），path 缺省 `/embeddings` 自动拼接
  （llama.cpp：Base URL 填到 `http://127.0.0.1:18380/v1`，或 path 显式 `/v1/embeddings`；
  勿把完整端点路径塞进 Base URL）。中英文案同步。
- 测试：config-apply models.rerank 用例（写盘/apiKey 留空保留/占位符还原/脱敏/clear/必填
  fail-loud）、WebUI 表单保存与校验拦截用例。

## v0.156.0 (2026-12-18)

### feat(models): rerank provider + models.rerank config (knowledge hybrid precision ranking)

- **models.rerank**（新配置节点，鉴权语义镜像 models.embedding）：协议方言
  `cohere|voyage|tei|http` + `provider` 引用继承 baseUrl/apiKey（显式 `apiKey:""` = 无鉴权）
  + `request` 全字段映射（queryField/documentsField/topNField/modelField/resultsPath/indexField/
  scoreField/extraBody）+ `topN`/`timeoutMs`。Zod 与 `octopi.schema.json` 同步；suite→gateway
  顶层映射扩为四路（providers/level/embedding/rerank，映射守卫测试同步锁）。
- **HttpRerankProvider**（新 capability 模块 `harness/capabilities/model-clients/`）：业界三方言
  预设——cohere（llama.cpp/vLLM/Jina/Cohere：`documents`+`top_n`→`results`）、voyage
  （`top_k`→`data` 信封）、tei（`texts`，裸数组 `[{index,score}]`，不发 model/topN）——加 `http`
  全映射兜底；每预设发干净请求（不双写字段，防严格校验 server 拒绝），响应归一 `{index, score}`
  降序。**分数契约**：score 仅单次调用批内可比（llama.cpp bge-reranker 为原始 logit，可为负），
  只可排序、不可作阈值/跨批比较，客户端不伪造归一化。启用但缺 baseUrl **fail-loud**（无规范
  缺省主机；静默降级会造就「配了不生效」假接线）。
- **KnowledgeRetriever 精排**：融合候选后重排，**只改顺序不改融合分**（autoGround 分档地板不动）；
  `HybridSearchResult.usedRerank` 显式标记；重排调用失败降级回融合序（usedRerank=false），检索
  不因精排故障失败；协议子集/非法下标按融合序补尾不丢 hit；单候选池不发起无意义调用。
- 测试：`rerank-provider.test.ts`（方言请求形状/信封归一/logit 契约/fail-loud/鉴权继承 10 例）、
  `knowledge-retriever-rerank.test.ts`（重排生效/分数不动/失败降级/补尾/单候选 5 例）。

### refactor(knowledge): consolidate boot models threading (embeddingModels → models)

- knowledge boot 链逐层内联复制的 `embeddingModels` 结构类型（11 处 `{providers?, embedding?}`）
  收编为单一真相源 `KnowledgeBootModels`（`boot-config.ts`；providers/embedding/rerank），字段
  改名 `models`（内部 API；gateway KnowledgeStartOpts/测试同步）。rerank 配置随同一通道进
  Worker，Worker 内重建 provider（与 embedding 同判）。
- 假接线回归锁：`buildKnowledgeServiceBootFile` hop 锁测试补 models（含 rerank）过桥断言；
  rerank 创建期配置错只吞该错并显式 warn（服务不崩，检索退融合排序）。
- 后续（按 arch/decision-embedding-rerank.md）：memory hybrid 精排接入、models.decision
  （System One 决策客户端）P2。

---

## v0.155.4 (2026-12-17)

### feat(webui): sidebar agent cards show each agent's running-session count

- The agent picker card shows a running-count badge (`{count} 运行中` / `{count}
  running`), reusing the session-card `running` projection (server-annotated active run)
  and its pulsing badge; delegated child sessions (`spawnBy`) are excluded (sub-work
  surfaces in the sub-session panel), while job-run sessions count as independent work.
- Counts derive from a full `listSessions()` snapshot instead of the store's `sessions`
  state: that list is agent-scoped after an agent switch (scoped `sessions` events drop
  other agents' run transitions), so deriving from it would read every other agent as
  zero. The snapshot is refreshed on connect/reconnect, debounced (1s) on session events,
  on focus/visibility, and by a 15s visible-page poll; a failed fetch keeps the last
  snapshot (the badge is an indicator, not a ledger).
- Zero running sessions render no badge at all — never a fake `0`.
- Coverage: `agent-running.test.ts` (counting rules incl. `spawnBy` exclusion and
  job-origin inclusion) plus two DOM cases in `ChatWorkspace.auto-session.test.tsx`.
  Webui suite: 253 tests green.

### refactor(webui): dense two-line agent list cards

- The sidebar agent picker drops the heavy stacked cards for dense rows in the DESIGN.md
  layer-band language: line 1 = mono agent id + effect-mode pill (micro color dot +
  text), line 2 = running-state slot. The old inline badge colors (`#b33`/`#176`/
  `#446`+rgba) were off-token and failed dark-theme contrast; pills now use theme-token
  semantic colors (host=error, untrusted=info, project/workspace=ok).
- The model name is dropped from the card (low information value per owner); the
  effect-mode source (agent/global/default) remains as the pill's tooltip. The status
  slot keeps a 14px min height so runs starting/ending never shift the list.

---

## v0.155.3 (2026-12-17)

### Fixed

- **Service settings connection test no longer reports a false "rejected (HTTP 200)"**:
  `ServiceSettingsPanel` probed the HTTP adapter's public `/health` liveness probe
  (`{status:'ok',adapter:'http',…}`, no `ok`/`data` fields) while checking `res.ok && body.ok`,
  so the check could never succeed against a healthy gateway and always showed the API-Key
  error copy. The probe now targets the authenticated Web API endpoint `/api/v1/health`
  (`{ok:true,data:{agents:[…]}}`), with `ServiceSettingsPanel.test.tsx` covering the
  `/api/v1/health` request, the `ok` success path, 401 rejection, and network failure.

## v0.155.2 (2026-12-17)

### Fixed

- **Trait-addressed delegation no longer fails at execution**: `DelegateService.dispatch()`
  resolved a `trait` target to a concrete agent but built `DelegateRequest.to` from the raw
  target, leaving `to.agentId` empty; the child executor only reads `to.agentId` and returned
  `delegate_request: unresolved target agentId` immediately. The request now carries the
  resolved `agentId` (the original `trait` is preserved as the addressing source). Covered by
  a regression assertion in `tests/harness/delegation.test.ts`; delegation tests pass (104/104).

## v0.155.1 (2026-12-17)

### Added

- **`octopi doctor` ARC008: sealed-id collision detection and `--fix`**: reports live
  sessions sharing a session id with a sealed archive row (the legacy deadlock form,
  liveness checked against both the meta index and on-disk session files) and resolves
  each seal group by backing up **every** bundle in the group to `archives/backup/` before
  purging the group (purge is group-wide — non-colliding siblings are never destroyed
  unbacked). Groups with unsettled members are skipped with a warning (reconcile first);
  each group is fixed independently so one failure cannot abort the run.

## v0.155.0 (2026-12-17)

### Fixed

- **Session ids are never reused after sealing (fixes the delete/archive/restore
  deadlock)**: channel keys are deterministic, so deleting a session and receiving the next
  message from the same peer resurrected a new session under the same id, which collided
  with its own trash row — `entry_exists` on delete/archive, `session_id_conflict` on
  restore, permanently wedged. Admission now separates the conversation key from the
  session instance (`gateway/session-instance.ts`): a live instance continues under its id,
  and once the key is sealed the next free `键#N` instance is allocated (sealed ids are
  never reused). Explicit ids are never renumbered and are refused when sealed, being
  deleted, or using the reserved `#N` suffix form (`session_id_reserved`). Liveness
  accounting covers file-backed sessions (crash windows with data files but no index
  entry), so such ids are never re-allocated over.
- **Deletion admission mutex (narrows OP-WEB-3)**: sealing marks its group in a refcounted
  `deletingSessions` set (concurrent deletes do not unlock early), admission routes around
  deleting ids, dispatch re-checks right before the run starts, and a post-seal re-check
  removes stray late write-backs. The residual window is documented in
  `arch/open-problems.md` (root fix pending distributed run leases).
- **`purge` keeps hot-store remnants when a live session shares the id**: purging a sealed
  row whose id has been resurrected no longer deletes the live session's events log,
  attachments dir and wire dumps (loud warning instead).
- **`entry_exists` / `session_id_conflict` errors point at the remedy** (restore, purge, or
  `octopi doctor --fix`); InMemory store `list()` projection tolerates partial rows.

---

## Index

| Segment | Location |
|---------|----------|
| v0.155 | this file (current) |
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
