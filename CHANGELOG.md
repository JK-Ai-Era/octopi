# Changelog

Entries of the **current minor** only; every completed minor segment is archived under
[`changelog/`](./changelog/) (see the index at the end). New entries are prepended at the top
of the entry section — write rules live in `AGENTS.md` → Changelog Discipline.

---

## v0.136.37 (2026-12-02)

### feat(cli): add `octopi run` — headless single-shot execution

- New `octopi run [prompt] | --file <path>` command: one prompt through the full
  agent mechanism (same config bridge as the gateway: persona, tools, skills,
  memory, session persistence), no TUI, no gateway, no init wizard.
- Exit-code contract for CI / benchmark harnesses: `0` completed, `1` setup,
  `2` model failure (via `engine.error`), `3` `--timeout` abort, `4` fatal.
  `--json` prints a summary line (sessionId, steps, toolCalls, durationMs).
- Flags: `--file/-f`, `--agent`, `--session`, `--cwd`, `--model`, `--quiet/-q`,
  `--timeout <ms>`, `--json`.
- `ask_user` stays unregistered (no UI to answer it); high-risk confirmation
  keeps its fail-safe reject — headless inherits both, no new code paths.
- Design: `arch/headless-run-cli.md`; tests: `tests/cli-run.test.ts`
  (exit-code table, SSE-mock end-to-end, error paths).

---

## v0.136.36 (2026-12-02)

### docs(agents): clarify context assembly placement in the eight-layer summary

- **AGENTS.md「Context Intelligence」概括句补 placement 双组语义**（大哥拍板 2026-12-02；源自 GTM P2 写作中实证踩坑——误信 knowledge 索引旧快照的「前七层构成 system prompt」口径）：原句 "System prompt (ContextLayer contract, layers 1–7 including Runtime)" 可读成「1–7 层构成 system prompt」，而实际 1–7 层内容按**稳定/易变双组**装配——稳定内容冻结 system prompt 前缀（write-once，保缓存），易变内容（随查询择取的 Memory/Cognition/Wisdom、datetime、任务快照）装配为 turn 级 `runtimeSnapshot`，永不进 system prompt（E8）。本条仅增补一句 placement 语义，与 `docs/context-layer-contracts.md` + 宪法 E8 对齐。
- **生效面**：AGENTS.md 概括句一处；无代码/测试消费方（层契约文档与宪法原文未动）。

## v0.136.35 (2026-12-01)

### feat(engine): add sixth always-on stance "Revisit is not progress" to the constitution

- **宪法 C 章新增第六条常驻范式「Revisit is not progress」**（大哥拍板 2026-12-01；源自 AWS 迁移排查中的真实推理打转——对组织归属悬案在无新输入下反复思考，被大哥定位为「反复思考 ≠ 反复取证」）：开放问题（未证实根因 / 证据冲突 / 等待信息的设计分叉）只在有新输入（新事实、新测试结果、新消息）时保持开放。先问「是否改变下一步动作」：不改变 → 以一条附注（最可能读法 + 备选读法）停放并继续，停放即披露（no guessing / surface what you find 不要求转圈）；改变 → 一次性收口（一次端到端验证或一次直接提问）。无新输入的重访 = 循环不是思考，停放换轨；停放问题永不主导执行。与 Think to the root 第 4 点配对：决策的终止器是选择，悬案的终止器是停放。
- **计数更新**：C 章开篇 "the five below are always on" → "the six below"（全文件仅此一处 five，已核对）。
- **生效面**：`load-constitution.ts` 整文注入 system prompt，无解析/计数逻辑；测试无正文快照（`constitution-tool-names.test.ts` 仅查工具名一致性），无需消费方适配。

## v0.136.34 (2026-12-01)

### fix(engine): bind tool-call purpose language to the user's latest message

- **purpose 契约补语言绑定**（官网公开实例多语实测驱动）：此前 stub（`Call purpose: what + why, ≤120 chars`）与 `TOOL_PURPOSE_SYSTEM_NOTE` 都不约束语言，只有英文示例暗示——多语部署实测中工具参数语言被模型推理语言（常为中文）漂移：英文提问偶发中文 purpose，persona 层远端指令压不住。现 stub 加 `in the user's message language`（近端，贴参数生成位）、全局注记加一句 `Write it in the language of the user's latest message.`，示例标注 `(English)` 防被当语言模板；两处同向由防漂移测试锁定。
- **生效面**：全部署、全部工具（含 MCP 转换、委派子 run）——purpose 语言跟随用户最新消息语言。stub 防漂移上限 60→80（允许且仅允许此一句增量，防再膨胀回 55×157 字符重复文案时代）。
- 测试：`tests/harness/tool-purpose.test.ts` 更新防漂移断言（长度上限 + 语言绑定同向）；全量 6287 passed / 9 skipped，lint、五包 build、`arch/check-sync.sh` 全绿。`arch/tool-call-purpose.md` 演进表补「语言绑定」行。

## v0.136.33 (2026-11-30)

### fix(config): zero-config factory plugin routing works on the library path

- **修 `resolvePluginProviderOption` 出厂插件发现短路**：「无 `plugins.loadPaths` 即跳过发现」写于出厂插件层（v0.136.27）之前，导致 README 旗舰承诺「`plugin: "deepseek"` 零配置即得」在库路径上是坏的——`buildFromConfigFile` / `octopi health` / 无用户插件的 daemon 一律报 `plugin provider "deepseek" is not registered`（Gateway 路径不受影响，其 discoverPlugins 不走此短路）。修复：仅当无 loadPaths **且**无出厂插件目录（`factoryPluginsRoot() === null`，源码直跑布局）时才跳过发现。官网集成评估（2026-11-30）中经探针复现后回本体修复，不在部署侧绕行。
- 测试：`tests/config-plugin-provider-option.test.ts`（3 用例：零 loadPaths 解析出厂贡献 / README 零配置示例端到端创建 provider / allowList 语义不回归）；全量 6287 passed / 9 skipped，lint、五包 build 全绿。

## v0.136.32 (2026-11-30)

### fix(engine): handover summary template requires time anchors on volatile status claims

- **交接摘要模板补「时间锚纪律」**（大哥拍板，源自 2026-11-30 摘要质量评估的真实漂移案例）：易变状态断言（push/tag 状态、领先计数、服务状态等）必须标注截至时刻，让接手方区分「生成时为真」与「持续有效的承诺」。规则行并入 `HANDOVER_SUMMARY_TASK`（F8 模板单源，manual/proactive/overflow 全路径共用），只写要求不带示例——对齐反回声纪律（负面示例会教坏模型）。
- 测试：`tests/harness/capabilities/compact-handover.test.ts` 补 `time anchor` 断言防漂移；21 passed，lint 全绿。

## v0.136.31 (2026-11-30)

### perf(engine): default remaining auxiliary LLM calls to thinking off

- **三处机械辅助调用收口 `thinkingLevel: 'off'`**（接 v0.136.30 摘要两处，全辅助面已关）：①run-guard LLM 判定（一词 OK/CONCERN/STOP 映射）；②附件意图识别（分类小 JSON，`maxTokens` 缺省 300——thinking 计入生成配额会直接截断 JSON）；③子系统 `chatForCompleteOutput`（memory steward 归纳/cognition 概念化等认知生成的完整性包装）。**③的截断账**：其重试语义靠 `finish=length` 触发放大重试，thinking token 挤占生成配额会推高截断率——off 把配额全留给业务输出，不只是省钱。三处均为行为常量（机械任务非部署 tunable），不设配置覆盖口。
- **`SubsystemLLMPortChatRequest` 契约补 `thinkingLevel?`**（+ port 组装体透传）：此前子系统调用面无法表达思考档位。
- 测试：三处各加缺省 off 断言（run-guard mock 捕获 / session-attachments intent / consolidate-handler 全请求断言）；全量 6284 passed / 9 skipped，lint、五包 build 全绿。

## v0.136.30 (2026-11-30)

### perf(engine): default auxiliary summary calls to thinking off

- **压缩摘要（summary executor）与工具输出摘要（`createProviderSummarize`）默认 `thinkingLevel: 'off'`**（大哥拍板）：机械抽取/浓缩任务思考增益边际，但长输入 × 思考输出的成本与延迟是实打实的；此前两处不带 thinkingLevel = 不管理，在「默认思考」端点（DeepSeek/mimo 类）上每个摘要调用都在白烧思考 token。显式 off 语义（v0.136.29）落地后此默认才真正可表达。
- **前缀缓存不受影响**（实测证据）：mimo 同前缀三连探针（enabled → disabled → disabled）——thinking 参数变化后仍命中 `cache_read`，缓存键 = 渲染 prompt 字节（tools→system→messages），「同形前缀吃缓存」的摘要设计不被打破；顺带确认 per-message 调档同样不破缓存。探针留 `scratch/mimo-cache-probe.mjs` 可回归。
- **可覆盖**：`SummaryPolicy.thinkingLevel` / `CreateProviderSummarizeOptions.thinkingLevel`（缺省 'off'；要开思考的策略/调用方传具体档位），对称 `temperature` 的既有覆盖模式。
- 测试：`tests/harness/context-wiring-p0.test.ts` 新增 2 用例（两个调用点各一：缺省 off + 可覆盖，成对防漂移）；全量 6284 passed / 9 skipped，lint、五包 build 全绿。

## v0.136.29 (2026-11-30)

### fix(engine): explicit thinking disable for anthropic shape; capability-aware thinking control

- **anthropic 标准形状补全显式关闭**（实测发现：mimo 类「默认思考」端点上不发参数关不掉）：`thinkingLevel: 'off'` 且模型声明 `reasoning: true` 时发送 `thinking: {type:'disabled'}`（标准 Messages API 的显式关闭形状，mimo 端点实测接受且真关）；`undefined` 维持不管理=不发；`reasoning:false`/未声明的模型不发 thinking 参数（端点可能不认）。openai 标准形状不变（协议无显式关闭字段，off=不发；「默认思考」端点的显式关走 `values.off` 插件映射）。
- **empty_stream 告警文案拆分**：「流式响应中断」只留给真传输故障；流正常结束但无正文改为「流式响应未包含正文，已切换为同步获取」——排查过一次被旧文案引向传输层，措辞不再混用。
- **WebUI 思考控件能力三态**（大哥拍板）：①模型未声明 `reasoning`（≠true）→ 控件隐藏（未声明不猜测）；②标准协议（provider 无适配插件）→ 二态「默认/关/开」（档深值集随厂商不给虚假档位承诺，开 = wire `medium`、深度交提供商，tooltip 注明）；③适配插件（catalog 新增 `thinkingAdapted`，来源 `models.providers[].plugin`）→ 全档「默认/关/低/中/高」，缺档灰置不变。换模型后档位不适用自动回默认。
- 测试：`tests/thinking-level.test.ts` 新增 3 用例（off 显式 disabled / 显式关仅发声明 reasoning 的模型 + reasoning:false 与未声明不发 + fail-loud 不变 / 档位 enabled+budget 映射）；全量 6282 passed / 9 skipped，lint、五包 build 全绿。

## v0.136.28 (2026-11-30)

### feat(webui): per-message thinking level control with capability-aware gating

- **对话界面消息级思考档位**（大哥拍板「每条消息可调」）：输入区新增五态选择器（默认/关/低/中/高）；「默认」= 不发送 thinkingLevel（Provider 服务端默认），「关」= 显式 `off`——两语义分开不合并。每条消息经既有消息级覆盖链进 `RunConfig.thinkingLevel`（`metadata.thinkingLevel` → `Trigger.metadata.thinkingLevelOverride` → `RunRequest` → `RunConfig`，与 `modelOverride` 全链对称；消息级 > agent 播种 `agents[].model.thinking`，Host policy ceiling 钳制不变）。委派子 run 同档继承。per-session localStorage 持久（与输入草稿同思路）；换模型后非法档自动回默认。
- **supportedLevels 能力面**（「有的 provider 不提供 thinking / 各家档位值集不同」）：新增 `ModelProvider.getThinkingLevels?()`（可选）——档位可表达集从 wire 映射配置推导（单一真相源：`openai-compat` 的 `fragment` 模式取 `values` 键集、`off` 需显式形状才可表达；`value`/`boolean`/`object` 全四档；未配置 thinking = 不管理）；内置 openai/anthropic 全四档。合成进 `ModelCatalogEntry.thinkingLevels`（模型 `reasoning:false` → `[]` 明确不支持）→ gateway catalog → WebUI：不支持整体禁用、已知缺档灰置（wire 层必 fail-loud 的档不给选）、未知不裁剪（运行时拒绝显式报错兜底）。各家档位值集差异仍是插件映射层职责，UI 只讲中立四档。
- **白名单闸**：core 新增 `THINKING_LEVELS` 常量与 `isThinkingLevel` 守卫；客户端可控的 `metadata.thinkingLevel` 在 `channel-message-source` 入口校验，非法档位 warn + 显式丢弃（不进 RunConfig）。
- 测试：`tests/thinking-level.test.ts` 新增 6 用例（`thinkingLevelsOf` 推导 3：不管理/value 全档/fragment 键集与 off 表达；白名单桥 2：合法透传/非法 warn 丢弃；catalog 合成 1：reasoning=false→[]、能力透传、未知不下发）；全量 6279 passed / 9 skipped，lint、五包 build 全绿。

## v0.136.27 (2026-11-30)

### feat(engine): wire thinkingLevel end to end — host policy, neutral reasoning contract, vendor dialects via provider plugins

- 接线（`arch/thinking-level.md`）：`RunConfig.thinkingLevel`（run 契约入口）与 `agents[].model.thinking`（octopi.json 配置默认，经 gateway `run-assembly` 注入 `runConfigDefaults`）→ `runScope.thinkingLevel` → Harness Host policy → loop。修复「ThinkingLevel 内环完整、静态入口全断」的悬空面——此前 `runScope.thinkingLevel` 无任何调用方写入，只有插件 `before_iteration` transform 能切换思考档位，非插件部署永远无法请求 reasoning
- **Host policy**（`StepUpdate.thinkingLevel` 注释指定的授权层，本次建立）：`runScope.thinkingLevel` 双职——首步播种为 loop 初始值，并作为 `beforeStep`（含插件 transform）动态切换的 ceiling：只能收紧，放宽钳回 ceiling；`undefined` = 不管理，`off` = 显式关闭。`clampThinkingLevel` 落 harness shared types
- **中立契约**：`LLMMessage.reasoning`（与 `LLMResponse.reasoning` 对称）——loop 回退转换与 ContextEngine `buildLlmMessages` 两条链把 `metadata.reasoning` 送进请求面；chat（非流式）路径补捕获 `reasoning_content`（此前仅流式累积，`response.reasoning` 不对称）。built-in openai 适配器只认标准 OpenAI 形状（`reasoning_effort: low|medium|high`，off/undefined 不发送；vendor 值集不统一不强发参数），anthropic budget_tokens 映射不变
- **各家 wire 方言由出厂 provider 插件承载**（`plugins/` 随 npm 包只读分发，加载面=出厂∪用户目录）：`plugins/deepseek`（DeepSeek 契约产品化——`plugin: "deepseek"` 零配置即得 thinking 档位带映射 low→low / medium→high / high→max、思考默认开启的显式 off 形状、`reasoning_content` 历史回传）与 `plugins/openai-compat`（通用形状调节：thinking 四模式含 `fragment` 多字段片段、`thinking.values.off`、`echoReasoning`、`reasoningField`、自定义 auth/extraHeaders/extraBody/path）。机制单源 `@octopi-agent/engine/plugin-sdk/openai-compat`（`integration/providers/openai-compat-provider.ts`），厂商插件只带预设不复制实现；`examples/plugins/openai-compat-dialect` 升格为出厂插件后移除。DeepSeek provider 预设（config-admin 生成器）展开产物即 `plugin: "deepseek"`——api|plugin 恰好其一贯穿预设表 / DTO / 向导 / 设置面板，从预设新建即得契约适配（手改旧配置不受影响）。Anthropic 标准形状已在 built-in（`anthropic.ts`）；anthropic 兼容变体插件与 OpenAI Responses API（built-in 第三标准适配器）记入 `arch/plugin-system-v1.md` 版图，等真实消费者
- 已知边界（显式不静默）：anthropic extended-thinking 的 thinking block（含 signature）多轮流回传未实现，单独立项；loop 对 `prepareNextStep` 返回的 `StepUpdate.thinkingLevel` 静默忽略（现状不变，均记于 `arch/thinking-level.md` 遗留）
- 测试：`tests/thinking-level.test.ts` 9 用例（clamp 序语义 / 标准形状映射与 off 语义 / `reasoning:false` 拒绝 / 播种 / ceiling 钳制与放行 / 历史 reasoning 入请求面）；`tests/plugin-provider.test.ts` 新增 4 用例（fragment 多字段 + 显式 off 配方 / fragment 未配置档位 fail-loud / deepseek 出厂预设零配置 wire / echoReasoning 回传与中立字段剥离）；`tests/config-admin.test.ts` 新增 deepseek 预设插件路由用例（api|plugin 恰好其一结构断言）；全量 6273 passed / 9 skipped，lint、五包 build、`arch/check-sync` 全绿

## v0.136.26 (2026-11-30)

### feat(engine): browser_act fill credential_ref — vault-sourced fills never enter tool args or results

- `browser_act` fill 新增 `credential_ref` 参数：按名引用 CredentialStore 凭证（`store.reveal`，SEC-3c 同源语义——绑定检查 / 租户域锚定 / 过期校验 / `requireBindings` 只紧不松），密文在引擎侧解析后只进内存填充值——**不进工具参数、工具结果与效应账本**（账本只记凭证名，`browser.act.credentialFill.attempt` / `.credentialFill` 成对，意图与事实分离）；仅 fill、与 `value` 互斥、store 缺席 / 无档 / 无材料一律 fail-loud
- **密文填充一律过确认闸且不受 `confirm: off` 豁免**（新敏感种类 `credentialFill`）：保险库密文是模型不可见的值，人工闸是唯一控制点，缺确认通道 fail-closed；密码框沿用 `passwordField` 种类；审批卡两个分支都显名凭证（只显名不显密文）
- **结果面脱敏单点**：会话记住经 credential_ref 注入的密文，快照 / act / goto / extract 的一切字符串字段命中即整段 `[redacted]`（整段替换，无部分回显）——覆盖 text 输入 value 回显、contenteditable 的 innerText 名字回显、页面反射文本、URL 串带密文；密码框值另按 `type` 豁免（模型自填的密码同样不回显）；密文填充走 `locator.fill` 原子替换、不走逐键拟人化（追加语义在中断重试时会留半截密文）
- 契约：`PageAction.fill.secret` 标记密文值（实现方禁止日志 / 持久化 / 回显）；接线：`tool-set.ts` 将顶层 `credentials` / `requireCredentialBindings` 同源分发给浏览器工具（与 `http_request.credential` 共用一个凭证库）
- 经独立评审一轮收敛：评审发现 F1–F10 全数处置（blocker「非密码字段密文经快照回流」以结果面脱敏关闭，覆盖面大于评审建议的 DOM 标记方案）；F5 记为已知边界——填入的是凭证 secret 原文、对 kind 无感知，`header_map` 复合密文不适合填表
- 测试：`tests/harness/browser-tools.test.ts` 新增 12 用例（互斥 / 非 fill / 空名 / 无 store / 无档 fail-loud + consumer·绑定传递 / 密文入字段且账本结果零明文 / 密码种类保留 + 闸卡显名 / 闸拒绝不执行 / confirm:off 仍过闸 / tool-set 转发 / 真栈双回显路径回归 + 密码值不回显）；全量 6259 passed / 9 skipped，lint 与五包 build 绿

### docs: correct six inaccurate README claims (EN + zh)

- 主张审计（GTM §5.1 A–F）落地修正，中英同改：①工具环检测不再借用「Rabin–Karp」算法名，改述为稳定内容哈希指纹（实际 `sha256(stableStringify(params)).digest('hex').slice(0,16)`，`harness/run/concurrency/tool-loop-detection-core.ts` → `digestStable`）；②「Six degradation strategies」改七种预定义降级（`degradation.ts` 实际七种：curl|sh 落盘、内联代码落盘、安全删除、安全 force push、sudo 安装、安全 chmod、安全重定向）；③Client Tools 清单剔除零实现的 `mic_listen`/`voice_play`（全仓 `*.ts` 零命中）；④Shell 解析改述为主引擎 tree-sitter + 四层字符串解析器为降级防线（`shell-parser-treesitter.ts` / `shell-parser-fallback.ts`）；⑤「两层 TaskSupervisor」旧名改正为 RunGuard；⑥出厂子系统四件改五件（补 `planning-judge`，语义裁判，经 events 桥启用，`dist/subsystems` 实证出厂）
- `docs/domains.yaml`：「横切能力（2）」标题计数勘正为 3（与 `capability_count: 3` 及清单一致）
- 依据：官网仓 `docs/octopi-gtm-plan-2026-11.md` §5.1 主张审计（2026-11-29 全量重核）

## v0.136.24 (2026-11-29)

### fix(engine): export createFileDeleteTool from the package root

- 包根此前只导出 read/write/list/search 五件，`createFileDeleteTool` 仅 `harness` 桶可达——同一族工厂两个顶层桶口径不一致（写工具在、删工具缺，属加导出时漏行）；根桶补齐，两桶导出面就此对称
- 测试：`tests/harness/tool-factory-exports.test.ts` 契约清单补入 `createFileDeleteTool`（根桶+ harness 桶双侧钉住）

## v0.136.23 (2026-11-29)

### fix(engine): export createFileSearchTool from the public barrels

- 包根与 `harness` 桶此前只导出 `createFileReadTool`/`createFileListTool`，`createFileSearchTool` 只在 `tools/index.ts` 可达——外部宿主想搭只读沙箱（read/list/search 三件套）只能 `getBuiltinTools()` 全量再过滤，与 read/list 的直导口径不对称（官网 repo 工具面迁移时暴露）；现两桶补直达导出，源自定义模块 `tools/file-search.js`
- 测试：`tests/harness/tool-factory-exports.test.ts` 钉住导出面契约——具名导入即编译期锚，导出被删测试即红

## v0.136.22 (2026-11-29)

### fix(engine): budget config entry fail-loud; stop default clobber

- `BudgetPolicyEngine` 构造入口新增 `normalizeBudgetConfig`（校验单一落点，`satisfies` 锁定键集防漂移）：未知预算键抛错（`maxIterations` 等旧词汇不再被静默吞成「无上限」——官网 `.budget({maxIterations})` 事故的病灶）；`maxSteps`/`maxToolCalls` 须为正整数（0/负数此前等价「未设」，静默丢意图）、`maxWallClockMs` 须为正数
- 修复隐性缺陷：显式 `undefined` 预算键（`wireBudget` 对未设键恒传此形状）会经 spread 覆盖出厂 6h wall-clock 安全阀——只配 `maxSteps` 的部署此前实际没有 wall-clock 兜底；现剥离未设键，出厂安全阀恒在
- JSON 配置（octopi.json）未知键维持既有 P3 政策不变（启动告警不阻断、写回路径 fail-loud），本次只收紧编程 API 入口
- 测试：`tests/resource-budget.test.ts` 新增入口校验 4 用例；清掉一行 `maxSteps: 0` 死代码（其注释正是「0=未启用」旧静默约定残留）

## v0.136.21 (2026-11-29)

### feat(engine): file_read numbered line output for citation-ready reads

- `file_read` 新增 `numbered` 可选布尔参数：为 `true` 时返回正文每行行首带绝对行号（`12: code`），与 `file_search` 的 `file:line` 引用口径一致；offset 分页行号连续；在输出门控之前标号——数字随行走，任何截断保留策略下与内容对齐（已知 give-up：前缀计入截断预算并进入摘要输入，换取行号绝不漂移）；结果带 `numbered` 回执字段（正文被摘要取代时回报 `false`，杜绝「以为拿到了行号」）
- `offset` / `limit` 非法值（非正整数）fail-loud——与 `view`/`numbered` 同族；此前非整数 `offset` 会产出小数行号锚点（`2.5: line`）且静默放行
- 测试：`tests/harness/file-read-numbered.test.ts` 7 用例（全量/分页/缺省/非法值/回执/offset-limit 校验/截断对齐）

## v0.136.20 (2026-11-29)

### docs(changelog): entries first, archive index moved to the end

- `CHANGELOG.md` 结构调整：当前 minor 条目移到 intro 之后（读者先看到最新版本记录），归档索引表移到文件末尾；intro 同步更新措辞。条目与索引行零丢失（16 entries / 135 index rows 对照 HEAD 验证）
- `AGENTS.md` → Changelog Discipline 同步新结构：布局定义、checklist 插入位置、写规则 1（Where）/ 6（Index）/ 7（Anchor）五处更新

## v0.136.19 (2026-11-28)

### fix(webui): rename skill layer's snapshot row to「临时新增技能」in context panel

- 上下文面板 L3「技能」的易变份是 skill-delta（会话中途临时新增的技能增量块），与稳定份的
  技能索引同名易误导；易变份显示名改为「临时新增技能」（en: Session-added skills），稳定份
  保持「技能」
- 实现：`layerDisplayName` 按 placement 分流（沿用 rowRoleLabel 先例），卡片标题与两处预算条
  tooltip 三处同源替换；i18n zh/en 补 `contextRuntime.layerSkillSnapshot`

## v0.136.18 (2026-11-28)

### fix(webui): copy button dead in non-secure contexts — silent catch hid total failure

- CopyButton 只用 `navigator.clipboard.writeText`——该 API 仅存在于安全上下文（HTTPS/localhost），
  经 http + 局域网 IP 访问 webui 时 `navigator.clipboard` 为 undefined，点击抛 TypeError 被空
  catch 静默吞掉（真机报告：点复制没有任何效果）；且原实现即使成功亦零反馈
- 修法：①Clipboard API 不可用/失败时兜底 textarea + `execCommand('copy')`（全上下文可用）；
  ②按钮两秒「已复制 / 复制失败」反馈，失败不再静默（fail loud）；补 CopyButton 三态回归测试
  （API 路径 / 兜底路径 / 双失败显式反馈）
- 顺手修语言角标误显 "hljs js"：`replace('language-','')` 未考虑 rehype-highlight 注入的 `hljs`
  类，改 `match(/language-(\S+)/)` 提取

## v0.136.17 (2026-11-28)

### fix(webui): restore code-block wrapping — dead `.md-code-block pre` selector left blocks clipped

- MarkdownMessage 的 pre renderer 把 `<pre>` 换成 `div.md-code-block`（承载复制按钮/语言角标），
  样式表 `.md-code-block pre { padding/overflow-x }` 因此成为死选择器从未命中任何节点——实际显示
  由 `.md-code { white-space: pre }`（不换行）+ `.md-code-block { overflow: hidden }`（裁剪）决定，
  超宽行既不换行也不出滚动条、被直接裁掉（用户可见：长行代码块/引用块显示不全）
- 修法：滚动/换行职责移回真实节点 `.md-code`——`white-space: pre-wrap` + `word-break: break-word`
  （长 token 亦可断），并救回死规则中设计本意的 `padding: 12px 14px`；死选择器删除并留注释说明
  renderer/样式漂移成因。软换行不影响 CopyButton 提取的文本与复制内容

## v0.136.16 (2026-11-28)

### test(knowledge): 形态闸用例改平台无关构造——修 CI Linux 假绿

- CI（Linux）暴露两处「macOS alias 偶然绿」的假构造：`join(outside,'x','..','docs')`
  被 `path.join` 折叠成 canonical 形态（macOS 靠 `/var`↔`/private/var` alias 才非自洽），
  Linux 上 `/tmp` 自洽 → 形态闸用例不抛而红
- 修法：非 canonical 形态改**字符串拼接保留 `..`**（不被 join 折叠）——构造与平台
  alias 无关，Linux/macOS 同行为；形态闸本身无改动（行为契约不变）
- 教训（第三次栽同类，已记忆）：测试构造路径形态勿依赖平台 alias（macOS）/大小写
  （win32）/join 折叠差异——CI 的另一平台会揭穿假绿



### fix(test): align run-guard-escalation assertion with renamed 'spin hint' fixture

- v0.136.14 改名时 fixture 自由文本 `reason: 'loop hint'` 已改 `'spin hint'`，但
  `toContain('loop hint')` 断言漏改（改名扫描只覆盖带引号独立字面量，漏了子串形态），CI 红；
  本提交补齐断言，run-guard-escalation 8 tests 绿
- 全仓 `loop` 复扫：失败义残留清零（其余均为结构义 src/loop、loop_end hook、loopDetection、
  loop-watchdog 等，保留）

## v0.136.14 (2026-11-28)

### refactor(run-guard)!: rename RunFailureKind 'loop' to 'spin' — resolve collision with agentLoop structural meaning

- **BREAKING**（对消费 `failureKind === 'loop'` 字面量的下游）：失败形态 taxonomy 中
  「原地打转」的英文标签 `loop` → `spin`（"spin one's wheels" = 原地打转，与中文名逐字对应）。
  动因：`loop` 在 agent 语境的结构义（`agentLoop` 执行循环、事件循环、tool-loop 检测）与
  失败义多处撞车；`RunFailureKind` JSDoc 已注明更名缘由
- 同步改齐：`default-run-guard` 规则产出（external_critical / repeated_identical_call）与
  注释、`default-security-guard` 归口注释、测试 4 文件（mock 词表与断言）、README 中英
  六词表（Spin · Thrash · Drift · Stall · Blowup · Burn）
- 结构义 `loop` 全部保留：`src/loop`（Layer 1）、architecture 层名、`loop-watchdog`、
  tool-loop 检测；历史记录（changelog/、arch/）不改写，旧文中的 `loop` 为更名前标签
- 验证：全量 6231 tests passed（598 文件）；五包 build（tsc strict）绿

## v0.136.13 (2026-11-28)

### fix(knowledge/registry): R5 残余双收口——附件管线租户断言 + GET /agents 读身份过滤

- **附件管线租户断言**（T3d 残余②）：`makeAttachmentSearchable` 的附件源落**会话 agent 的
  归属租户域**（`agentOwnershipTenant` 单源；config agent = DEFAULT 存量域），不再无
  claim 落 DEFAULT——多租户下他租户 agent 检索不到本租户附件。宿主管线豁免资格
  （`fenceExemptGranted`）显式声明语义不变（拍板 2a）；`createKnowledgeSource` 围栏豁免
  条件对齐 MAJOR-3a 语义（平台 admin ∨ 宿主管线显式声明）
- **GET /agents 读身份收口**（§9.1-17）：host 面/平台 admin = 全量（运维语义不变）；
  注册用户 = 本租户 agents（`agentOwnershipTenant` 归属单源），**不得枚举他租户
  agent id**；无效 token → 401
- 回归测试 5 例（附件 claim=agent 归属域 + 豁免资格 + canonical；agents 列表 host/admin/
  租户用户/无效 token 四态）；变异检查 2 项（断过滤/断附件 claim）均恰好对应锚变红；
  全量 6231 tests passed（598 文件）；build+lint 绿
- 至此 R5 家族登记残余全部收口（§9.1-15/16/17/18/19 + T3d 残余①②③已闭环）



### feat(knowledge): MAJOR-3a 读取复判——围栏强度不再依赖「所有写面都接对」

- 大哥拍板 (1a)(2a)：ingest 读取时刻复判内部态（零信任兜底）+ 附件管线显式豁免标记。
  行级 `fence_exempt` 标记（schema 列）语义 = **登记面资格 ∧ 指向内部态**：
  - 资格（`WriteIdentity.fenceExemptGranted`，受信链 gateway→client→writer-service，
    头 `x-octopi-fence-exempt`）只有登记面可声明：host 面/平台 admin（`writer.isPlatformAdmin`）
    或宿主管线（`makeAttachmentSearchable` 显式，拍板 2a）；**绝不接受 wire 声明**
  - ∧ 内部态（`deriveFenceExempt` 单源推导）收窄标记：外部行恒 0——资格者登记的行日后被
    换向到内部态时，drift 闸 + 无标记复判双重拦截，不因「登记过」白送豁免
  - `location` 变更即重算（admin 把内部态源改到外部 → 标记收回）
- **ingest 读取复判**（`ingestSource` + `sourceOwnsPath` 全读取路径）：按行上标记跑
  `isKnowledgeLocationAllowed`，denied → 源级 error `location_forbidden`（幂等去重、
  不覆盖 disabled）。兜住：存量内部态行（升迁后首检即报，引导删除/经豁免重新登记）、
  未来漏接的写面、绕写面直写库的行
- 实现中自我纠错（如实记录）：初版「派生式」（fenceExempt=无豁免判定 denied）会让所有
  内部态行（含恶意直写行）自动带标、复判全放行——标记必须含**登记面资格**一项，故走
  受信链传 `fenceExemptGranted` 而非从 location 纯派生
- 回归测试 2 例（无标记拒/带标放行为锚；派生矩阵：无资格恒 0、资格∧内部态=1、改指向
  重算、无资格不得借 update 洗豁免）；变异检查 2 项（断复判段/断资格分支）均恰好对应
  锚变红；全量 6226 tests passed（597 文件）；build+lint 绿



### feat(knowledge): 知识源 location 租户围栏——R5 收口（内部态禁入 + 形态闸 + 漂移闸下沉读取点）

- 大哥拍板口径：知识=外部世界的信息，围栏划在**运行时内部态**——`~/.octopi/` 树整体禁入
  knowledge 源（唯一放行 `workspace/<写者租户>/**`），树外全可引；session 导出件（外部
  导出目录）可引，内部态原路径由规则自动覆盖；host 面（无 X-Registry-Token）与平台
  admin 豁免（运维口子，如索引 sessions/ 做排查）
- **写面围栏（带豁免）**：gateway `createKnowledgeSource` **与 `updateKnowledgeSource`**
  + registry 面 `POST /registry/knowledge-sources`（有调用方权威处）；判定单源
  `isKnowledgeLocationAllowed(writer, kind, rawLocation)`（`location.ts`，realpath 解析
  防软链绕过，只裁决不抛异常：`location_forbidden`→403 / `location_invalid`→400）。大小写
  变体（macOS/Windows）不绕围栏——containment 折叠仅限围栏判定，查找层「大小写变体是
  不同身份」契约不变（C2′）
- **写入形态闸（反判定后换向 TOCTOU）**：落库用**裁决出的 canonical**（判定与落库同一
  字符串）；writer-service 漏斗 `assertStableCanonicalLocation`——本地类 location 必须
  已是 canonical 且自洽，否则 `location_must_be_canonical` 拒（不替调用方 resolve＝不把
  换向结果洗白入库）。**行为变化**：直接调写入 API 须传 canonical 形态（登记面已代劳）
- **完整性闸下沉到读取点**（TOCTOU/软链换向防护）：`sourceOwnsPath` 对本地类源先验
  `resolveCanonicalLocation(location) === location`，不自洽报 `location_drift` 拒读——
  walk/queued parse/reprocess 共用一闸；ingest 入口漂移报错同文案幂等去重、不覆盖用户
  手动停用（disabled）状态
- 路径身份契约收口（实现中发现）：canonical 形态存储与本库「alias 容忍」身份
  （`realIdentitySync`；既有契约 C2′「purge 走别名路径不得漏删」）冲突——收口为「登记
  快照 canonical + 查找/归属层 alias 容忍（`sourceOwnsPath` realpath 优先，软链逃逸仍拒）
  + 测试夹具 root 统一 canonical 化」
- doctor KN016 `--fix` 反洗白：改写目标解析进内部态则**拒改**并报 KN017（引导删除/重建，
  确需内部态的运维源走豁免重新登记）；改写成功一并复位 `status='pending'` 与 errors
- 独立评审 13 项全处置（fix-then-ship）：2 blocker（PATCH 无闸 / 大小写绕过）+ 4 major
  （形态闸 TOCTOU / 漂移闸只挡 walk / 测试锚缺失 / ingest 兜底闸**待拍板另批**）+ 4 minor
  （doctor 洗白 / 错误契约 / 错误刷屏 / 文档夸大）+ 3 nit。回归测试 13 例（围栏基础/大小写
  变体/裁决契约/形态闸/漂移行为/读取闸/PATCH 围栏/registry 面围栏/doctor 反洗白）；
  变异检查 3 项（断 create/PATCH 围栏、断读取闸）均恰好对应锚变红；全量 6224 tests
  passed（597 文件）；build+lint 绿
- **残余（待拍板）**：ingest 读取时刻是否复判内部态（兜住存量行/未来新写面；涉及运维
  口子改源级豁免标记与附件管线定位）——见 arch/multi-tenancy.md §9.1-19 残余项



### feat(doctor): 知识面归属归一化——R4 归属回填落地（KN012–KN015）

- 大哥拍板「做归属回填」。doctor 新增 `knowledge-attribution` 模块：按「行的域 = 归属对象
  的域」检测并归位断言收口前的错域残行——agent 键行（project_agents/agent_visibility）→
  agent 归属域；session overlay 行 → 会话 agent 归属域（state.json 解析）；project 域源 →
  其项目登记行域（M1）。目标域已有同键行 → 删残行保规范行；歧义/解析不了只报不动（KN015）；
  整批事务、幂等、`--fix data` 显式执行、支持 dry-run
- 归属判定抽 `agentOwnershipTenantOf` 单源（registry service 导出，gateway 与 doctor 共用）
- 实测（大哥单租户实例）：`doctor` 报「2 row(s) checked, all aligned」——用户∈default 租户、
  agent 全 config 的形态下存量资产本就自洽，无需迁移；工具面向第二租户出现后的多租户部署
- 回归测试 5 例（移归/删残/歧义/会话解析/dry-run）；全量 6211 tests passed；lint 绿

## v0.136.9 (2026-11-28)

### fix(knowledge): 管理面创建链按写者租户落域——回到「用户建的项目/源挂用户所属租户」设计

- 背景（设计核对结论）：「用户建的项目/源默认挂用户所属租户、公共项目复选框暂缓」是既定设计；
  偏差在实现——控制台创建链没接用户身份，私有项目/源恒落 DEFAULT 域（T3a 护栏语义），
  租户用户的资产落错域、也供给不了自己的租户 agent
- 修复：router 新增 `resolveWriter` 单源（X-Registry-Token 在场 = 用户所属租户；host 面
  无头 = DEFAULT 存量域；坏凭证 401 fail-loud）→ 建/改/删项目与源全链按写者租户断言落域；
  project 级源仍继承项目登记行归属域（M1 不变）
- 公共项目 = platform 共享面仅 host 面/平台 admin（`registry_forbidden`，与 registry 面
  「scope=platform 仅平台 admin」同语义）；「新建→公共」复选框继续暂缓，但 API 不洞开
- §9.1-15 收口：session overlay 三条（set/replace/clear）按目标 agent 归属域断言 +
  clear legacy 残行补偿；封存清理路径收编统一 clear 入口；agent 写路由归属闸抽
  `gateAgentWrite` 单源（F1 visibility 路由与 overlay 三写路由共用）
- 独立评审（del-20b4aef7，fix-then-ship）处置：R1 域继承冒用他域 claim → 建源授权
  （项目行按写者读身份解析，platform 项目仅平台 admin，读不到 fail-loud）；R2 管理面
  读/检索口收口（项目/源列表、检索、overlay 四条 GET 按读身份收口，admin/host = platform
  全量、普通用户 = 本租户）；R3 host 运维豁免不丢（管理写域与调用者域拆开）；R6 写错误
  映射 403/404/409；R7 删项目诚实回报 removed；R8 replace 残行补偿
- 待拍板（arch/multi-tenancy.md §9.1-18/19）：存量 DEFAULT 资产的迁移/兼容策略；
  用户建源 location 的租户围栏（是否限 workspace 内路径）
- 残余语义（如实记录，arch/multi-tenancy.md T3d）：平台 admin 带 registry token 的控制台
  会话新建落其个人租户，存量 config agent（DEFAULT 域）挂不了——设计语义如此；
  附件/session 级源创建管线仍无断言（随附件管线另行审视）
- 回归测试：`tests/gateway/knowledge-write-attribution.test.ts`（落域断言/源继承项目域/
  overlay 断言/clear 补偿）、`tests/knowledge-admin-write-attribution.test.ts`（HTTP 面
  归属/public 闸/overlay 归属闸）；变异检查（断掉归属传参）精确复现并变红
- 验证：全量 6200 tests passed；`npm run lint` 通过；arch/check-sync 绿

## v0.136.8 (2026-11-28)

### chore(changelog): 补 roll 账——已完结 minor 段 v0.130–v0.135 归档

- 按 Changelog Discipline roll 规则补账（F4 纪律债清偿）：v0.130–v0.135 六段共 32 条
  整体搬入 `changelog/v0.13X.md`（verbatim，新档带标准前言）；`CHANGELOG.md` 只保留
  当前 minor（v0.136）条目
- 索引改「一行一 minor、newest first」：v0.136 = this file (current)，v0.135–v0.130
  转链接（v0.131–v0.135 五行此前缺失，一并补齐）
- 验证：40 条 `## v` 标题与搬迁前集合逐一 diff 比对，零丢失

## v0.136.7 (2026-11-28)

### fix(knowledge): 管理面挂载写路径按 agent 归属租户断言——修复跨租户「假成功」（F1）

- 根因：webui 管理面挂载（gateway `setKnowledgeVisibility` → `client.visibility()`）不带
  租户断言，写域降级 DEFAULT（T3a 护栏语义）——visibility 行落错域：勾选显示「已挂载」
  而 agent 的 run 永远看不见；且写身份非 agent 归属域，§6「挂载不出租户」验不出越域
- 修复：`client.visibility()` 增租户断言（对齐 `setAgentVisibility`/`createProject` 既有
  机制）；gateway 经 registry 解析目标 agent 归属租户（非 registry agent = 存量 default
  域）断言写入。越域挂载由既有 `projectGate*` 写侧防绕过闸按断言身份 fail-loud
  （单源判定，不复制可见性规则）；列表面不动（§9.1 宿主面全量列表 = 正确语义）
- 残行补偿：撤销（unassign/unhide）对非 default 归属 agent 追加一次 DEFAULT 域撤销，
  防断言收口前的残行让复选框「取消不掉」（只清 legacy 域残行；补偿失败不翻转主操作，告警点名）
- 写路由租户闸（独立评审 MAJ-1 放大面收口）：`POST /agents/:id/knowledge/visibility`
  在 X-Registry-Token 在场时按身份收口，registry agent 跨租户改挂载/屏蔽 → 403
  `registry_cross_tenant_agent`（与 createSession 归属闸同形；无头 = 宿主面语义不变）
- 同族缺口登记（未修，防误读为完成态，arch/multi-tenancy.md §9.1-15/16/17）：
  ①session overlay 直写路径仍无断言；②管理面项目/源供给仍 DEFAULT 域（控制台无法为
  租户 agent 供给项目/源，租户供给须走 registry 受管面）；③`GET /agents` 无身份过滤（枚举面）
- 回归测试：`tests/harness/knowledge-visibility-tenant.test.ts`（越域 fail-loud / 域落点
  按域撤销实证 / platform 公共跨租户 / 失败不留行）、`tests/gateway/knowledge-visibility-tenant.test.ts`
  （registry 归属解析 / 残行补偿 / 全链路真 client 断言头上行实证）；变异检查（去掉断言头）精确复现假成功并变红
- 验证：全量 6190 tests passed；`npm run lint` 通过；arch/check-sync 绿

## v0.136.6 (2026-11-28)

### fix(webui): 知识项目挂载勾选记账到被勾行 agent——修复「无论选哪个只落第一个 agent」

- 根因：`KnowledgeAdminPanel.toggleMount` 调 `setKnowledgeVisibility` 用的是面板 props
  `agentId`（App 当前 agent，兜底 `'default'`），而非挂载列表复选框所在行的 agent；
  服务端按 `/agents/:id/knowledge/visibility` 记账，导致整列勾选都落到同一个 agent
- 修复：`toggleMount` 显式接收目标 agent 并按行记账；同文件隐藏列表 `toggle`
  本就按行传参，不受影响
- 回归测试：`KnowledgeAdminPanel.test.tsx` 锁「assign/unassignProject 首参 = 被勾行
  agent」；变异检查（临时回退 bug 逻辑）精确复现症状并变红
- 验证：webui 155 tests passed；`npm run lint`（eslint + typecheck-tests +
  `tsc -p packages/webui --noEmit`）通过

## v0.136.5 (2026-11-27)

### fix(test): CI lint TS18048——runtimeSnapshot 可空收窄

- `tests/harness/wisdom-cognition-layer.test.ts` m6 断言强化用例中 `result.runtimeSnapshot`
  未收窄即 `.split`，CI typecheck-tests 报 TS18048；改 `(result.runtimeSnapshot ?? '')`
- 流程教训：提交前检查加入 `npm run lint`（typecheck-tests 只在 lint 链里跑，
  仅跑 build 不覆盖测试类型面）
- 验证：lint 0 new errors；19 tests passed

## v0.136.4 (2026-11-27)

### fix(context): R6 独立评审修复（1 blocker + 4 major）——「永不切半」端到端成立

fresh-eyes 独立评审对 v0.136.3 报 1 blocker / 4 major / 8 minor，逐条对码核实后修复：

- **B1（blocker）行级原子端到端成立**：装配兜底 `truncateTextToTokens` 从字符前缀二分
  改为**整行前缀装箱**（永不切半行；单行超预算整体弃+诚实记账，不产出残片）；尾部
  「（装配截断：已省略尾部 N 行）」in-band 标注 + `dropped` 双记账；标注按位数上界预留
  预算（含换行分隔符——修复预留台账 off-by-one），总额恒 ≤ maxTokens
- **M1 计量单源**：CognitionLayer 装箱改用统一 `HeuristicTokenEstimator`（层内启发式
  与装配预算不再两套口径，消除 2 倍超发放大器）
- **M2 台账含渲染期字面量**：装箱实测最终渲染全文（header/分隔/标注都计入）
- **M3 洪水兜住**：无 layerShares 层无单层上限（既有设计）——洪水由行级兜底截断+记账
  优雅处理（旧行为是字符切半 + 观测面不符）
- **M4 降级路径（取舍语义定版）**：组原子优先（连通子图成组按激活分取舍）；组装不下时
  **行级兜底**（组内前缀保序、停在首个装不下的行、组间继续）——单种子查询（单分量
  生产主形态）不再退化全有/全无，省略标注照常出现。硬不变量（整行原子/诚实标注/
  装不下即 empty）不变，仅放宽组原子偏好；若需严格全有/全无可回退
- dropped 双记账合并（层内注记与装配截断注记都保留，观测面与上屏一致）
- minor：name 120 字上限（与 gloss 对称）；兜底零预算守卫语义收紧（装不下任何完整行
  → 整体弃）；契约测试对齐行级原子语义并加半行结构断言；测试数字勘误
- 测试：6184 passed / 9 skipped（兜底行级原子/严格预算/单行超预算整体弃/M4 单分量降级）；
  build 绿

## v0.136.3 (2026-11-27)

### feat(context): R6 行级装箱截断——整行原子、成组取舍、in-band 省略标注

CognitionLayer 截断从字符切片改为行级装箱（R6 拍板规格收尾）：

- **整行原子（永不切半）**：装箱单位=完整行；取代 `truncateToBudget` 字符切片（会切半行）
- **连通子图成组按激活分取舍**：弱边也绑成员资格；关系行与卡片同组同进退（不拆散
  邻域）；组序按组内最优节点的扩散激活序
- **尾部 in-band 标注**：「（已省略 N 个概念 / M 条关系）」+ manifest `dropped` 双记，
  丢弃不静默
- **单行超软顶保完整**：首行例外准入（软顶让位于行完整性）；装不下任何完整行即层
  empty（`null`，不产出残片）；零预算 → empty
- 契约同步：docs/context-layer-contracts（中英）§8.2、arch §8.2 格式说明
- 测试：6180 passed / 9 skipped（整行原子/组取舍/in-band 标注/零预算/超软顶行为锁定）；
  build 绿

## v0.136.2 (2026-11-27)

### fix(context): R5′ 独立评审修复（3 major + 5 minor）——渲染信任边界与召回精度

fresh-eyes 独立评审对 v0.136.0/1 报 0 blocker / 3 major / 7 minor，逐条对码核实后修复：

- **M1 渲染信任边界**：概念卡 `name`/边端点单行化（`singleLine`，换行不得伪造注入行——
  上批边释义立的规矩补到 name 面）；命名门结构层拒收换行/控制字符名（新 gate reason
  `name_single_line`，防新增脏数据；渲染兜底防存量）
- **M2 召回精度**：反向包含匹配按文字系分流——纯拉丁名只认**词边界**（`'truncate'` 不再
  命中概念 `run`→假定义卡）；CJK 名保持子串包含（无空格直呼语义不变）；拉丁词边界直呼
  （`MutexLease和会话的关系`）仍命中
- **M3 文档漂移**：`context-layer-contracts`（中英同批）§2/§8.2 同步 R6 格式与种子暂关；
  arch §8.2 示例块重写（概念卡+关系行，废「相关：」折叠）；recall-repair 状态行更新 +
  R4 拍板出处补记
- minor：未注册层不再注记 degraded（registered 门）；邻域卡片预算 16 + 丢弃记 `dropped`
  注记（不静默丢）；`sources` 只报实际保留概念；释义截断带省略号（不产生看似完整的残缺
  定义）；「术语缺席」反向断言强化（断言整层不产出而非文本恰好没有）；CHANGELOG 旋钮
  措辞如实（部署配置面未开）；死行清理、gloss 上提模块级
- 测试：6177 passed / 9 skipped（M1 gate+渲染兜底、M2 词边界/CJK 语义、m1 registered 门
  回归）；build 绿

## v0.136.1 (2026-11-27)

### chore(context): R4 收尾——语义种子暂关（等 OP-9R），layer-health 如实 degraded

- **语义种子默认暂关**：`semanticSeedCount` 缺省 4 → 0（单源常量
  `DEFAULT_SEMANTIC_SEED_COUNT`，R4 拍板 2026-11-20：绝对距离带无区分力，无关对与相关对
  距离域重叠）；程序化传参可恢复（`contextAssembler({ cognitionSemanticSeedCount })`；
  部署配置面未开此旋钮）
- **layer-health 如实 degraded**：builder 两个 `contextHealth` 接线点传语义种子装配事实
  （单源 `semanticSeedsCapableFact()`：store 具能力且配置上限 > 0）——暂关/能力缺失都注记
  `semantic_seeds_unavailable`，不冒充能力在线；事实未知时不注记
- 测试：6174 passed / 9 skipped（D 验收形态改显式 opt-in、默认暂关断言、degraded 正反向）

## v0.136.0 (2026-11-27)

### feat(context): R5′ 召回双模式——术语触发 + 影响面（R6 格式渲染，废除裸名折叠行）

认知层召回按 2026-11-26 拍板的双模式重排（P1 定义权 / P2 影响结构）：

- **术语触发（P1）**：上下文/查询出现内部术语 → 出生定义卡注入（口径原文上屏，再锚
  先验）；术语缺席不注入（非常驻——与已否决 A（shadow 常驻低权）的边界）
- **影响面（P2）**：命中概念 → 1–2 跳关系/约束邻域上屏——关系行 + 邻点概念卡，从单
  概念见全局牵连
- **R6 格式渲染**（规格 2026-11-20 拍板）：概念卡 `名字（kind）：description`（孤点/弱边
  端点/低激活一视同仁，语义本体不丢弃）；关系行强边 `A —[rel]→ B (关系一句话)`；弱边
  只作邻域成员资格不伪造成因果格式；**废除裸名「相关：…」折叠行**（零信息量病根）
- **召回池 = 出生概念**（票≥2 或定义直生，出生即 active）；候选区/未出生概念天然不
  召回——R5「shadow 永冻」死锁随 R7′ 出生通道结构性消失
- 支撑命题正文仍禁入（§8.3 底线不变，归 Memory 层按正文召回）
- 测试：6173 passed / 9 skipped（术语触发/非常驻/影响面邻域/裸名废除行为锁定）


---

## Index


| Segment | Location |
|---------|----------|
| v0.136 | this file (current) |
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
