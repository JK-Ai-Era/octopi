# Octopi 贡献指南

> **语言说明**：英文版见 [CONTRIBUTING.md](./CONTRIBUTING.md)。本文为中文对译；任何变更须在同一 commit 内双语同落，两版不一致时以英文为准。
> 本文档面向 Octopi 项目的开发者和贡献者。
> 如果你是集成开发者（选用 Octopi 作为 Agent 底座），请参考 [architecture.zh.md](./architecture.zh.md) 中的公共 API 示例。

## 环境要求

- Node.js >= 24（持久层使用内置 `node:sqlite`，无需原生 SQLite 扩展编译）
- TypeScript 6.x（根包/engine/gateway 构建；`packages/webui` 用 5.x）；两者都来自
  `devDependencies`，`npm install` 即可

## 开发命令

```bash
# 构建（根包 + 四个子包）
npm run build          # clean → core → engine → gateway → webui → 根 tsc → 资产 → schema → bin

# 测试——统一走 npm 脚本：它替你带上 --experimental-vm-modules
npm test               # 全量套件（根 tests/** 与 packages/webui 测试）
npm run test:coverage

# 单个文件 / 名称过滤
npm test -- tests/core-engine.test.ts
npm test -- -t "SecurityGuard"

# 类型检查
npm run lint           # eslint + 测试类型检查 + webui tsc
npm run typecheck      # 测试类型检查（对已知错误基线）

# 开发（各包各自 watch 自己的 tsc 目标）
npm run dev            # 仅根 src/（tsc --watch）
npm --prefix packages/engine run dev   # 单包 watch；core/gateway 同理
npm run web            # webui vite dev server
```

`npm test` / `npm run test:coverage` 已带上 `--experimental-vm-modules`。裸 `npx vitest run` 当前
也能跑，但走 npm 脚本能保证所有贡献者用同一套 flag。

## 架构分层

项目采用四层洋葱架构 + DDD 领域组织：

| 层 | 目录 | 职责 | 依赖 |
|---|---|---|---|
| Core（内核） | `packages/core/src/core/` | 机制原语 + 接口契约 + 核心类型（共享词汇表） | 无外部依赖（依赖地板） |
| Loop | `packages/core/src/loop/` | 纯执行循环（`agentLoop`、`callModel`） | Core 类型与纯工具（无状态、无 I/O） |
| Harness | `packages/engine/src/harness/` | 产品域组织（见 `docs/domains.md`） | 依赖 Core + Loop |
| Integration | `packages/engine/src/integration/` + `packages/gateway/src/` | 外部系统适配 | 依赖 Core + Loop + Harness |

套件包（`src/cli/`、`src/init.ts`、配置 IO）不在这四层之内，负责把它们组合起来；
`packages/webui` 是由 gateway 托管的预构建控制台。

详细架构见 [docs/architecture.zh.md](./architecture.zh.md)；长期不变量见 [架构宪法](./north-star.zh.md)。
实现状态与开放项见 [docs/KNOWN-ISSUES.zh.md](./KNOWN-ISSUES.zh.md) 与 [CHANGELOG](../CHANGELOG.md)。

**开发注意（宪法已落地的运行时语义）：**

- `effectPolicy`（省略 `mode` 缺省 `workspace`；`octopi init` 缺省 `project`）：工具效应模式 + L2 + turn undo（文件/记忆/shell snapshot）+ host-gate + `shellJournal`/`undoLimit`；`toolIsolation` 仅 cwd 布局（I5）。多 Session 写文件用 `session-subdir` 或 `project` 模式。LLM 工具调用必填 `purpose`（行动简述）。
- compact 键 = `(sessionId, agentId)`；勿用纯 sessionId 共享 Agent compact（E4）
- 公用能力 `harness/context/capabilities/`：summary/compact **不是** LLM 工具面；tools 只消费 `SummaryPort`；prompt/policy/算法不得写进 `plugin-ecosystem/tools`；E4 会话 compact 状态不在 capabilities
- 工具结果进主会话前：**L1 硬顶**（`maxReturnChars`）必须生效；禁止「先回原文再由 Agent 调 summary」作为防撑爆主路径
- Session 锁/租约键 = `sessionId`；Gateway 注入**共享** `InProcessSessionLock`；跨进程勿假设内存锁有效（E2/E7）
- Gateway 默认注入 Session ACL；`preferredAgentId` ≠ `primaryAgentId`；handoff 默认 host-only（I3/E6）
- SessionStore 为 sessionId 一等：`load(sessionId)` / `save(sessionId, data)`；目录 `OCTOPI_HOME/sessions/`（唯一 runtime 后端 `JsonlSessionStore`）
  - **`save` 对已有会话 metadata 按 `load` 基线做三方合并**：调用方改动的键胜出，但值相对基线未改动的键（含长驻 run 对象携带的陈旧数组值）不覆盖磁盘现值；无基线对象退化为浅合并（磁盘键不被陈旧空对象抹掉）；**删键必须 `updateMetadata`**（如 `abortedTurn`、`setSessionModel(null)`）
  - `contextDetachIndex` 是 `messages` **下标**；任何改写 `messages` 的路径（写回过滤 / truncate）必须同步钳制或重算
  - 改 `session.messages` 的 Gateway 路径（如 `truncateMessagesFrom`）须持 **同一 `sessionLease`**，避免与 Runner 写回竞态
  - 上下文租约 `session.idleExpiryMs`：**opt-in**，只截 LLM 默认窗口，不删 Discourse；超窗走 compact，新开用 `/new`
- 历史检索：`session_search` / `session_read`（Information 原文，≠ `memory_search` 命题）；索引投影见内部规格（不对外）
- Config 变更：编辑 `packages/engine/src/config-schema/` 的 Zod schema + 根 `src/config-schema/` 组合层，然后运行 `npm run generate:schema`（`src/config-schema.ts` 只是兼容转出口；`octopi.schema.json` 是生成物，勿手改）。保持 `octopi.example.json` 对生成 schema 有效

**依赖方向：外 → 内。修改内层时必须确认不影响外层。** 具体次序：Integration → Harness → Loop → Core（Loop 建立在 Core 类型之上；Core 绝不 import Loop）。

## 测试规范

```bash
# 全量测试
npm test

# 单个测试文件
npm test -- tests/core-engine.test.ts

# 按测试名过滤
npm test -- -t "SecurityGuard"
```

**测试文件命名：** `tests/<module>.test.ts`（webui 组件测试与源码同目录，形如
`packages/webui/src/**/*.test.{ts,tsx}`，同一次运行会一起收）。

**当前测试分布：** 见仓库 `tests/**`（summary/compact/document 公用能力测试在
`tests/harness/capabilities/`）。

| 测试领域 | 覆盖范围 |
|---|---|
| Loop 协议 | agentLoop 纯函数、callModel、错误分类、terminate/finishReason/phase 契约 |
| Harness 门面 | Agent.run、AgentBuilder、SessionAwareRunner、可靠性包装 |
| 安全 | SecurityGuard、RiskEvaluator、DefaultRiskPolicy、ShellParser |
| 上下文管理 | ContextEngine、DefaultMessageSelector、BudgetAllocator、turn 信封、ContextLayer/Assembler、主动摘要 |
| 公用能力 capabilities | SummaryPort 类型 / `summarizeFn` 注入、CompactEngine、document 端口（`tests/harness/capabilities/`） |
| 会话任务 / 过程监督 | SessionTaskService、task_* 工具、DefaultRunGuard |
| Plugin 系统 | Manifest-first Loader、贡献注册表、PluginManager Hook |
| Skill 管理 | SkillManager 两阶段加载 |
| 工具系统 | DefaultToolBus、工具注册/替换、插件工具授权 |
| 自主子系统 | SubsystemRuntime、SenseEngine、ThinkExecutor、SignalBus |
| 委派 | DelegateService、DelegateTransport、AgentRegistry、RunnerChildRunPort |
| 并发控制 | ProviderPool、SessionGate、RateLimiter |
| 可观测性 | TraceCollector、MetricsAggregator、ObserverBridge（Telemetry） |
| Run Observatory | ObserverHub、resolveObserverConfig、security/memory/tool.effect 投影、store 会话守卫 |
| 集成 | OpenAI/Anthropic Provider、MCP Client |
| 录制回放 | RecordingProvider、ReplayProvider、ChaosProvider |
| 架构门禁 | 分层依赖方向（boundaries）、domains.yaml 目录清单（domains-catalog，`tests/architecture/`） |

## 代码规范

- TypeScript strict mode
- ESM（`"type": "module"`）
- 导入使用 `.js` 后缀（TypeScript ESM 要求）
- 注释使用 JSDoc 格式
- 文件头部必须有模块说明注释

## 文档同步规范

**核心原则：代码变更必须同步更新文档。**

| 变更类型 | 需要更新的文档 |
|----------|---------------|
| 新增/修改核心接口 | `docs/architecture.md` 对应章节 + `CHANGELOG.md` |
| 新增 Plugin hook | `docs/plugin-system.md` + `docs/architecture.md`（如涉及） |
| 新增模块 | `docs/architecture.md` + 模块内 `README.md` |
| Observer / 配置 `observer` | `docs/observer-domain.md` + `docs/architecture.md` + `octopi.schema.json` / `octopi.example.json` |
| 公用能力 summary/compact | `docs/context-layer-contracts.md` + `docs/architecture.md` + `packages/engine/src/harness/README.md` + `packages/engine/src/harness/context/README.md` + schema/example；内部规格（不对外） |
| 修改层间依赖 / 分层 | `docs/architecture.md`；不得违反 [架构宪法](./north-star.zh.md) 与本文件「依赖方向」 |
| 模块增删改名、文件移动、`arch/*.md` 结构树变更 | `bash arch/check-sync.sh` 必须通过（见 `arch/sync-protocol.md`）；红灯当门禁处理，绝不削弱检查器。**仅维护者适用**：`arch/` 被 gitignore（内部交接文档），新克隆里没有 `arch/check-sync.sh` |
| 修改架构不变量 | **`docs/north-star.md`**（须显式评审）+ `CHANGELOG.md` |
| 测试数量变化 | `README.md` + `CHANGELOG.md` |

### 模块 README 同步

修改任何模块时，同步更新该模块目录下的 `README.md`：

- **职责变化** — 更新"职责"和"不做什么"部分
- **新增/删除文件** — 更新"文件说明"部分
- **依赖变化** — 更新"依赖"部分
- **新增模块** — 创建对应的 `README.md`

### 文档更新检查清单

提交前确认：

- [ ] `docs/architecture.md` 对应章节是否更新（若涉及）
- [ ] 被修改模块的 `README.md` 是否已更新（职责 / 文件说明 / 依赖）
- [ ] 新增的接口/类型是否有文档说明
- [ ] 测试数量是否更新
- [ ] `CHANGELOG.md` 是否记录变更
- [ ] 公共文档变更已在本 commit 内双语同落（英文为准）
- [ ] 未违反 [架构宪法](./north-star.zh.md) 不变量（现行清单见 `north-star.md` §2）

### 架构文档修订戳

`architecture.md` 不设文档级语义化版本（原 v0.x 方案自 v0.36.0 后从未维护，现正式退役）。实质性修改 `architecture.md` 时更新其头部修订戳 **`修订：<日期>（<仓库版本> 时点）`**；完整历史在 git，用户可见的架构变更记入 `CHANGELOG.md`。

## 新增模块检查清单

新增一个模块时：

1. 确定它属于哪一层（Loop / Core / Harness / Integration / Gateway / 套件 `src/`）
2. 在对应层的 `index.ts` 中导出
3. 在 `src/index.ts` 中添加导出（如果是公共 API）
4. 编写测试文件 `tests/<module>.test.ts`
5. 更新 `docs/architecture.md` 对应章节（若对外可见行为/结构变化）
6. 更新 `CHANGELOG.md`

## Plugin 开发

Plugin 目录结构（Manifest v1 完整契约见 [Plugin 系统文档](plugin-system.zh.md)）：

```
my-plugin/
├── octopi.plugin.json   ← Manifest v1（`apiVersion: "1"`）——无版本 manifest 在 import 前即被拒
├── index.js             ← 编译后的 ESM 入口（路径在 manifest 中声明；`definePlugin`）
└── package.json
```

注意：manifest 是安装期声明权威（`entry`、`engine.octopi` 版本范围；`contributes` 必须与入口实际注册一致）；**注册 ≠ 挂载**——贡献的 Tool 只有列入目标 Agent 的 `tools.allow` 才会暴露。

## 提交与 Pull Request 规范

- **Commit 格式**：[Conventional Commits](https://www.conventionalcommits.org/)——`<type>(<scope>): <description>`；type 取 `feat` / `fix` / `refactor` / `docs` / `test` / `chore` / `perf` / `ci`。`<description>` 必须用**英文**。每个 commit 单一职责。
- **每个 content commit 在同一 commit 内完成发行杂务**：按分段规则选版本号（major=用户显式要求；minor=重大功能或架构变更；patch=其余），运行 `npm run release:prep -- <X.Y.Z>`，向 `CHANGELOG.md` 顶部插入 `## v<X.Y.Z> (YYYY-MM-DD)` 条目，代码 + 版本文件 + `CHANGELOG.md` 一并提交。**此处不打 tag**——tag 标记的是发布，不是版本 bump（见下文）。
- **公共文档双语同步**：`docs/*`、`README.md`、`CONTRIBUTING.md` 的任何改动必须在**同一 commit** 内同时落到英文文件与其 `*.zh.md` 对译；英文版为准。
- **开 PR 前**：本地 `npm run lint` 与 `npm test` 通过；按[文档同步规范](#文档同步规范)更新文档；变更不违反[架构宪法](./north-star.zh.md)不变量。

### 发行版本（五包锁步）

自 **v0.56.0** 起，`octopi-agent` 与 `@octopi-agent/{core,engine,gateway,webui}` **始终同一版本号**，内部依赖钉死为该版本（非 `^`）。

```sh
npm run release:prep -- 0.56.0      # 五包同号 + 依赖钉版
npm run release:print               # 打印发布顺序
npm run publish:dry                 # 打包 + 检查 tarball + 问 registry，不上传

# 发布（tag 就是发布按钮，且必须打在已推送的 main 上）：
git push origin main && git tag v0.56.0 && git push origin v0.56.0
```

版本 bump 落在**每个 content commit**（见上文）；发布由 **tag 驱动**，且 **tag 只在发布时打**：发布 = 打一个 `v<X.Y.Z>` tag 并推送（**一次只推一个，绝不 `git push --tags`**——每个 tag 都是一次独立发布），随后跑完整 CI，再按 `core → engine → gateway → webui → octopi-agent` 依赖序发布五个包（`node scripts/publish.mjs`，凭证为 repo secret `NPM_TOKEN`；已在 registry 上的版本自动跳过，失败重跑从断点续发），分支 push 不发布。tag 必须等于五包版本号、且其提交必须在 `main` 上；比 registry 上 `latest` 更旧的版本会被拒发。完整纪律见 `AGENTS.md` → Version Numbering Rules / Changelog Discipline。

## 许可证与贡献授权

本项目采用 **Apache License 2.0**（见仓库根目录 [`LICENSE`](../LICENSE) 与 [`NOTICE`](../NOTICE)）。

向本项目提交 Contribution（含 Pull Request、补丁、文档修订）即表示：

1. 你同意该 Contribution 以 **Apache-2.0** 条款授权给项目（无需另行签署 CLA，除非维护者另行要求）；
2. 你授予项目及后续使用者 Apache-2.0 §3 所述的**专利许可**（含专利报复条款）；
3. 你确认有权作出上述授权（例如：工作成果不侵犯第三方权利，或已获雇主/权利人同意）。

修改过的文件请保留原有版权与许可证声明；新增文件建议附带 Apache-2.0 文件头或依赖根目录 `LICENSE` / `NOTICE`。
