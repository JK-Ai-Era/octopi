# Context Layer 契约设计

> 状态：契约已落地（`packages/engine/src/harness/context/layer-types.ts` / `assembler.ts` / `layers.ts`）  
> 范围：**只定契约与最小装配闭环**；各层业务实现后续逐个打磨。  
> 日期：契约定稿于 v0.26；随实现持续更新（最近同步 2026-11-24，对齐 v0.130.1）  
> **语言说明**：英文版见 [context-layer-contracts.md](./context-layer-contracts.md)。本文为中文对译，变更须双语同步。

---

## 1. 分工：谁管 system，谁管窗口

| 组件 | 职责 | 不负责 |
|------|------|--------|
| **Constitution preamble** | 全局运行宪法（product/custom/off）；固定 system 最前，预算预扣 | 层内容、检索 |
| **ContextLayer** | 单层内容如何产生（取数 + 格式化 + 层内截断） | 全局预算、拼接顺序 |
| **DefaultContextAssembler** | 宪法 preamble + 多层预算竞争、纳入/丢弃、拼 system prompt、产出 manifest | 检索打分、消息压缩 |
| **ContextEngine**（现有） | 消息窗口选择 / 路由 / 压缩（Information 层） | system prompt 里有什么 |

```
Constitution + Layer Providers ──► ContextAssembler ──► systemPrompt ──► ContextEngine.assemble ──► LLM
     │                                      │                      │
     └── 检索/格式化                      manifest              消息窗口压缩
```

**Information（历史消息）不是 ContextLayer**，继续由 `DefaultContextEngine` 管理。

### 概念模型 vs 契约层（八层口径）

| 口径 | 列表 | 含义 |
|------|------|------|
| **产品八层**（权威） | Wisdom → Persona → Skill → Knowledge → Cognition → Memory → **Runtime** → **Information** | Runtime = 第 7 层（Run 活态，system）；Information = 第 8 层（session 消息） |
| **ContextLayer 契约（system）** | wisdom → persona → skill → knowledge → cognition → memory → **runtime** | **= 产品第 1–7 层**；只描述 system prompt 片段 |

- **恒等式**：产品八层 = system ContextLayer（7）+ Information（消息窗口，1）。实现 id 不必增删。
- **Runtime**：产品第 7 层；收编 `injectedContext`（会话任务 / guidance），归属 **Run**，不进消息窗口。
- **Information**：产品第 8 层；session / 消息历史；**禁止**作为 ContextLayer 塞进 `DefaultContextAssembler`。
- 装配不变量：Assembler 只产 systemPrompt + manifest；消息窗口永远走 ContextEngine。
- 所有权与 Session/Agent/Run 对齐见 [架构宪法](./north-star.zh.md)。

---

## 2. System 层标识与默认参数（产品八层之 1–7）

| id | order（位置） | priority（保序） | share（份额） | droppable | 当前 provider 来源 |
|----|---------------|------------------|---------------|-----------|-------------------|
| wisdom | 10 | 70 | 0.12 | yes | `WisdomStore.selectForInjection`（core+scenario+trial 轮转） |
| persona | 20 | **100** | 0.35 | **no** | `PersonaSource` / Runner resolve |
| skill | 30 | 60 | 0.15 | yes | `SkillManager.formatForPrompt()` |
| knowledge | 40 | 40 | 0.12 | yes | `KnowledgeCatalogProvider`（Tier 0 catalog） |
| cognition | 50 | 20 | 0.06 | yes | `ConceptGraphStore.spreadingActivate`（语义种子仅显式开启：`semanticSeedCount` 自 v0.136.1 缺省 0） |
| memory | 60 | 30 | 0.10 | yes | `MemoryStore.retrieve` |
| runtime | 70 | 80 | 0.10 | yes | session tasks / guidance（`volatileContext`；`injectedContext` 为旧合并形态） |

说明：

- **order ≠ priority**：order 决定在 system prompt 中的先后；priority 决定总预算不够时谁先留下。
- **defaultShare**：历史参考值，**不再**驱动 Assembler 配额；需要单层限制时配置 `context.contextAssembler.layerShares`（硬顶）。
- **runtime** 是产品八层第 7 层（system 侧，归属 Run），收编现有 Runner 的 `injectedContext`（会话任务 / 子系统 guidance），靠近对话侧；**不是** Information。
- **placement（E8）**：层声明 `placement: 'system' | 'snapshot'`（缺省 `'system'`）。query 相关择取（Memory / Cognition / Wisdom）与每 run 动态注入（Runtime：datetime / tasks / guidance）为 `'snapshot'`；稳定片段（Persona / Skill / Knowledge catalog / Runtime 锚点：workspace / root instructions）留 `'system'`。`'snapshot'` 层装配进本轮用户消息（`<turn_start id>`）内的 **`<turn_context>`**——**绝不**进 system prompt（宪法 E8：缓存稳定前缀 + 历史全回放）。

---

## 3. 契约要点（`ContextLayer`）

```ts
interface ContextLayer {
  id: ContextLayerId;
  priority: number;      // 预算竞争，越大越先保留
  defaultShare: number;  // 历史参考值——不再驱动 Assembler 配额
  droppable: boolean;    // 超预算能否整层丢弃（persona=false）
  order: number;         // system prompt 位置
  placement?: 'system' | 'snapshot';  // E8：'snapshot' → <turn_start> 用户消息内 turn_context，绝不进 system prompt

  fingerprint?(ctx): Promise<string | null> | string | null;
  assemble(ctx: LayerAssembleContext): Promise<LayerContent | null>;
}
```

设计不变量：

1. 层只产出自己的片段，**不得**改写其他层。
2. `assemble` 抛错 **不拖垮** 整体装配（Assembler 隔离并在 manifest 记录）。
3. 返回 `null` / 空文本 = 本层无内容（manifest 标 `empty`）。
4. 层 **不得假设** 自己一定被纳入最终 system。
5. 层自报 `tokens` 会被 Assembler 用统一 `TokenEstimator` 覆写。
6. 装配产物中每层正文包 **`<layer name="…">`**（显示名与产品八层一致：Wisdom/Persona/…/Runtime），便于 LLM 识别归属；层内可另有自己的标题。

---

## 4. 装配算法（DefaultContextAssembler）

**预算推导（每轮，`createDefaultSystemPromptAssembler`）：**

- **systemBudget**：`context.contextAssembler.systemBudgetTokens`（绝对值，优先）→ 否则 `systemBudgetRatio`（默认 `0.22`，schema 范围 0.05–0.5）× `contextWindow`，下限 2000。窗口未知且无绝对预算 → `skippedBudget: true`：层照常装配但**不做** token 硬裁（窗口未知从不构成丢 system prompt 的理由）。
- **快照组（E8）**：`placement: 'snapshot'` 的层作为**第二组**单独装配，独立预算 `context.contextAssembler.snapshotBudgetTokens`（默认不限），产出 `runtimeSnapshot` 送入本轮 `<turn_context>`；manifest 记录 `usedSnapshotTokens` 与逐条 `placement`。`pluginRuntimeSnapshot`（插件 `before_prompt_build` 贡献）传入装配器并入快照 `RuntimeLayer` 正文，随该层计入 `usedSnapshotTokens`（不再拼在层外）。
- **消息插槽（turn_context 中非 ContextLayer 的载体）**：自动召回语料（`knowledge_grounding`）与会话附件文本（`session_attachments`）作为 turn 信封槽位送达，不是 ContextLayer。槽正文定形后 Runner 发出 `context.slots.assembled`（`MessageSlotView[]`），Gateway/Store 合并进 `ContextLayersSnapshot.messageSlots` / `usedSlotTokens`（与 `usedSnapshotTokens` 分开记账）。两条槽位视图始终发出——正文为空时产出 `status: 'empty'`、`included: false`、`tokens: 0`（空槽不写入 turn_context，但观测面仍显示插槽行）。grounding 元信息带 `mode / query / hitCount / coverage / sources`（grounding 已执行时，空槽也保留 meta，query 仍可见）。

**预算语义（system 组，`DefaultContextAssembler`）：**

1. **默认只控总预算**：`contentBudget = systemBudget − structureReserve − preambleTokens`——宪法 preamble 预扣，不参与层竞争
2. 各层按实际内容**并行** `assemble`（层间独立）；**不**按 `defaultShare` 做全局配额
3. 按 **priority 从高到低**占用总预算（同级按 `order`）；droppable 层装不下则截到剩余——但有最小可用地板（约 40 token，低于则整层丢弃）——或直接丢弃；**非 droppable** 层（persona）**超预算也保留**，manifest 标注 `system budget exhausted but kept`
4. **可选硬顶**：`layerShares[id]` 配置了才生效 —— `maxTokens = floor(contentBudget × share)`（程序化 `layerOverflowRatio`，默认 `1.0`，可放宽硬顶）；超出先截到硬顶再竞争总量；未配置层无单层上限
5. 按 `order` 用 `\n\n---\n\n` 拼接，每层正文包 `<layer name="…">`
6. 返回 `{ systemPrompt, manifest }`

**固定协议块（永远在最前，`createDefaultSystemPromptAssembler`）：** 交付的 system prompt = `Turn 阅读规则 + tool purpose 说明 + 降级标记禁令 + 装配正文`。这些块是缓存稳定常量、不是层内容；无任何层时照样返回。

**指纹缓存：** Assembler 维护按 session 的指纹表（键 `layerId#system|snapshot`，双 Runtime 实例不共用键空间；FIFO 256 session；会话关闭 `clearSession`），经 `getFingerprint` 供调试/测试读取。当前**仅作观测**——`assemble` 仍每轮执行（层可能依赖 query），缓存复用留给后续层实现。

**托管 systemPrompt 与会话落盘：**

- Loop 每轮将 `context.systemPrompt` 以 `role=system` + `metadata.source='systemPrompt'` 注入 messages
- **Session 持久化保留该消息**（审计：可事后还原「本轮 system 是什么」）
- **Web 聊天历史不回放**：`buildHistoryItems` 跳过 `source==='systemPrompt'` 与特征明显的人格长 system
- 运行时可观测仍走 `context.layers.assembled` / 上下文面板，不依赖聊天气泡

**可观测通道：**

- manifest 旋钮（`context.contextAssembler.*`）：`includeLayerPreview`（默认开——截断预览）配 `layerPreviewChars`（默认 400），以及 `includeLayerContent`（默认开——`manifest.layers[].content` 存全文，供 Web 上下文检查器；**绝不进模型输入**）
- 逐条 `budgetTokens` 只在该层配置了 `layerShares` 硬顶时写入（缺省 = 无单层配额）；`manifest.shares` 同样只记显式配置的比例
- **WS 广播 `context.layers.assembled` 与 `context.slots.assembled` 会剥离 `content`**（preview 保留）；UI 点选层/插槽时经 `GET /sessions/:id/context/layers` 拉取全文
- `manifest.query` / `manifest.querySource`（OP-RECALL-3 R1 装配日志）：本轮 layer query 实文（≤600 字摘录，归因窗口以此为单源）与来源标注（`trigger` / `messages` / `fallback` / `topicHints` / `thin` / `empty`）
- **装配实录归档**：`context.layers.assembled` 打平落 `<sid>.events.jsonl`（与 run 时间线同行形），剥离层 `content` **与 `preview`**——层摘录不落盘、不随会话归档包迁移（隐私保留决策，2026-12-07）
- Gateway `lastContextLayers` FIFO 上限 256 session

---

## 5. 薄适配层（as-built）

| 类 | 做什么 | 刻意不做 |
|----|--------|----------|
| `PersonaLayer` | 包装已加载人格文本 | 文件监听（仍归 PersonaSource） |
| `SkillLayer` | 包装 `formatForPrompt()` | 按任务匹配加载全文 |
| `RuntimeLayer` | 包装每轮动态注入（双实例：锚点 `'system'` / 易变 `'snapshot'`） | — |
| `PluginRuntimeSnapshotLayer` | Plugin Collect 贡献作为预算内 Runtime 快照（`<plugin-contribution>`，XML 转义防伪造成兄弟标签）；Runner 将渲染正文传入装配器并入快照 `RuntimeLayer`（随 manifest / `usedSnapshotTokens` 记账） | systemPrompt 覆写——贡献绝不打补丁进 system prompt |
| `KnowledgeLayer` | `KnowledgeCatalogProvider` → Tier 0 catalog 格式化 | 内容检索 / embedding（归 Knowledge 服务） |
| `MemoryLayer` | `retrieve({text, limit, minSimilarity})` + 置信注入过滤（shadow/deleted 排除） | 衰减策略调参（曲线在 `memory/decay-policy.ts`，由 govern 执行） |
| `CognitionLayer` | `spreadingActivate` + 召回双模式渲染：概念卡（`名字（kind）：description`）+ 强关系行（`A —[rel]→ B (关系一句话)`）；术语触发定义卡 + 1–2 跳影响面邻域；弱边只作成员资格（无「相关：…」折叠行）；释义/名字单行化；行级装箱截断（整行原子、连通子图成组按激活分取舍、尾部 in-band「已省略 N 个概念 / M 条关系」标注）；语义种子显式开启（`semanticSeedCount` 缺省 0=暂关，等 OP-9R） | 共现升格、假因果写入（归 cognition-gates） |
| `WisdomLayer` | 小核心（factory 范式）+ 场景匹配 + trial 轮转（`trialMaxItems` / `includeTrial`，弱相关搭车 + exposure 升序）+ maxim 排版；使用（used）只由结局环记账——注入不记 applied（曝光≠使用，OP-RECALL-3 R3） | embedding/llm 匹配（归后续） |
| `createDefaultLayers` | 只注册有依赖的层 | 自动发现 |

后续打磨任一层时：**只换 `assemble` 实现或替换类，不改契约。**

---

## 6. 与现有生产路径的关系

**已接线（P0）：**

```
Runner.handle
  → persona resolve（PersonaSource 热更新，不变）
  → session compact 播种（E4 键 = sessionId × agentId）
  → session tasks / guidance → volatileContext（E8；`injectedContext` 为旧合并形态）
  → createDefaultSystemPromptAssembler（E8 双组）
       system 组:   固定协议块 + 宪法 preamble + Persona + Skill + Knowledge + Runtime(锚点)
       snapshot 组: Memory + Cognition + Wisdom + Runtime(易变: datetime/tasks/guidance) → runtimeSnapshot
  → runContext.systemPrompt（写入 RunScope，不回写共享 Agent）；
    runtimeSnapshot 搭本轮用户消息的 `<turn_context>` 送达（绝不进 system prompt）
  → convertToLlm → DefaultContextEngine（**Information**：消息窗口 + 主动摘要）
  → AssembleResult.compactState → Agent.setSessionCompactState(sessionId, agentId)
  → Runner save 前 writeSessionCompact → SessionData.contextCompacts[agentId]
```

- Builder `build()` 默认挂 Assembler；装配失败回退旧字符串拼接  
- 未显式 `.summarize()` 时，Builder 用主模型自动挂 `createProviderSummarize`  
- `config-bridge` / capabilities 解析链：`summary.model`（显式，先命中；legacy 的 `contextEngine.summaryModel` 已于 v0.98.21 移除）→ `models.level.<summary.modelLevel | mini>` → mini → standard → 主模型（附着 policy 时 policy 级 model/level 覆盖优先）  
- 可用 `.disableAutoSummarize()` 关闭自动摘要  
- **Skill**：build 时双层发现——先扫共享层（`OCTOPI_HOME/skills/`），再扫 per-agent 覆盖层（`skillDirectory` 或 `home/skills`，同名 skill 覆盖层赢）；设置 `agents[].skills` 时按清单过滤，每轮注入 `<available_skills>`  
- **Memory 召回**：`builder.memoryStore`；config-bridge 与 Gateway 从 `home/agent.db` 建 `SqliteMemoryStore`。**Knowledge**：system 只注入 catalog（`builder.knowledgeCatalog`）；catalog 为**标签化** `id/name/type/status/scale/location` + `purpose`/`topics`；源/索引/外源 ingest 见 `docs/knowledge.md`
- **MemoryStore 单实例**：`AgentBuilder.build()` 在 `buildCore` 前用 `builder.memoryStore` 注册 `memory_store`/`memory_search`；MemoryLayer 召回与 `memory.steward.*` 入库同一实例。Gateway **不再**用进程级 `InMemoryMemoryStore` 挂全局 memory 工具
- **压缩状态落盘（E4）**：权威桶 `SessionData.contextCompacts[agentId]`；`contextCompact` 为 primary/单 agent 兼容视图。Jsonl `*.state.json` 持久化。`Agent` 内存桥键 = `(sessionId, agentId)`。**不同 agent 不互相借用 compact**。手动压缩：`SessionAwareRunner.compactSession`（与 handle **共 session 锁**，排队；勿仅依赖 `status==='processing'`）
- **公用能力 Summary / Compact**（`harness/context/capabilities/`，横切，不计入业务领域计数）。**两族摘要——刻意不合并**（旧承诺「压缩中间段摘要复用 Summary(Port)」**改判否决**：抽取式 ≠ 交接式）：
  - **SummaryPort（族 B｜内容抽取）**：面向工具/旁路的 LLM 摘要 + 信息提取；Policy 数据化；`ContentChannel` ⊥ `ContentKind`（**无** `tool_output` kind）
  - **工具 L1/L2**：决策在 tools 端；L1 `maxReturnChars` 硬顶始终生效；L2 经 SummaryPort；`summarize=off` 仍 L1；`file_read`+code 默认不 L2
  - **CompactEngine（族 A｜会话交接）**：调用方可指定头尾条数 / 目标 token / 模式；`DefaultContextEngine.structuralCompact` **委托**该引擎；中间段摘要是**交接式摘要**（四段式模板、当前会话模型 + 同形前缀缓存、禁 mini 档），经单一 `SummarizeFunction` 执行——**不经 SummaryPort**；**E4 状态仍只在 ContextEngine / Session 路径**
  - **structured_json（族 B）**：L0 解析 + L1 `fields`/`fieldTypes` 轻量契约（`structuredError`）；完整 Schema 可选端口
  - 配置：`summary` / `models.level.mini`；内部设计规格（不对外）
  - **P2 子系统包装暂缓**：当前消费方为 tools L1/L2（SummaryPort）与会话 compact（CompactEngine）；出现旁路/事件批处理需求时再挂 `subsystems/content-summary|compact`
- **跨域 Document 抽取**（`harness/capabilities/document`，非 Context 专用）：session 附件 / knowledge ingest / document 工具共用；唯一装配 `createDocumentPortFromConfig(documents.*)`。Context 层不直接持有 DocumentPort。

**主动摘要（防长会话失忆）：**

- 路径 A 触发线**两条都保留**并取 `min`（刻意不用 legacy 命名，防被当成死代码清掉）：
  - **目标线** `targetTokens × compactFallbackRatio`（默认 `200000` / `3`）——与窗口解耦，防长会话失忆（只挂窗口比例时 1M 窗口永不触发）
  - **窗口比例线** `messagesBudget × proactiveCompactRatio`（默认 `0.6`）——防小窗口/已知窗口（如 256k）在硬溢出前仍未触发
- **预算不变量**（唯一硬约束）：`input_tokens + max_tokens ≤ contextWindow`。分配器（`DefaultBudgetAllocator`）先扣 `maxOutputTokens`，再扣固定开销（system + tools + 请求信封），剩余为 `messagesLimit`（历史硬上限）；`messagesBudget` 是软策略提示。强制点（消息选择、溢出压缩目标）一律用 `messagesLimit`，不得使用软值
  - `maxOutputTokens` 预留是硬的；比例回退（`contextEngine.outputRatio` / `minOutputReserve` / `maxOutputReserve`，默认 20% 夹 2k–8k）只在模型输出上限未知时生效。请求信封预留 500 token。历史一点都装不下时分配器报 `infeasible`——调用方 fail-loud，不发空壳请求
  - **`contextAssembler.compactTargetTokens`** 在物理窗口未知时提供策略目标（手动/结构压缩预算）；该模式下分配器按软目标处理（消息下限兜底 1000），绝不当物理边界
  - 决策读数（触发线、溢出装得下判据）经**校准**：按 model 分 key 的 `ContextSizeLedger` 用 provider 实测 usage 学习 EMA 比率（偏离门 + 逃逸重锚）；入账样本不足 2 个时回落实测锚定或裸估算
- `targetTokens: 0` 只挂窗口比例线。触发判据量**老化请求体量**（实际发送内容的保守上界），B2 稳态不会误触发（防双机制打架，单测锁死）。再压缩还要求自上次压缩以来 token 实质增长（偶发兜底，不是周期性重压）
- **装配层永不降级消息**。粘滞重建只做重组（`head + 摘要 + 覆盖点之后增量原文 + tail`），降级动作单源归 compact 能力。重建边界每次请求都滑动，在那里降级等于每请求改写一次历史、摧毁前缀缓存（实测命中率 98% → 29%，1.5 小时 31.3M 未命中输入 token）
- `DefaultContextEngine.proactiveCompactRatio`（默认 `0.6`）是窗口比例线系数。**`0` 禁止发起新的路径 A 压缩（不只禁 LLM），不丢弃已有粘滞压缩视图**（`previousSummary` / `lastProactiveMessageCount` 仍重建 `head + 摘要 + 覆盖点之后增量 + tail`）。turn 内（最近真实 user 之后已有工具活动）同样可以发起 LLM 摘要（方案 E 修订 2026-11-07：整 turn 禁令让 agent 长 turn 全程目标线失效）；活动工作记录改由活跃窗口保护——`contextEngine.midTurnProtectLastN`（默认 `50`，取 `max(protectLastN, midTurnProtectLastN)`），进行中的工具步骤/证据/推理链不进压缩选段
- 视图超兜底线时，在硬溢出前压缩中间段（任意时刻；turn 内选段遵守活跃窗口 tail）
- 增量很小（或 `proactiveCompactRatio=0`）时用 `previousSummary` + **`lastProactiveMessageCount` 之后的消息** + head/tail 重建，不重复打 LLM，也**绝不打回全量历史**
- `fallbackTruncate` / 溢出降级是 **middle 替换体**：归档说明 + 工具调用账本（**每次调用只留 `name + purpose`**，error 附在对应调用行下逐字保留、永不省略）+ 近尾——禁止「只留 4 条」。账本是**单级**形态（约 16x 压缩）——下方 overflow 收敛阶梯可按更紧的近尾档重复修整为同一账本
- LLM 摘要吃**原文**工具输出（F-b：机械降级只作用于丢弃体）；`error` 字段永不省略
- 配置：`octopi.json` → `contextEngine.targetTokens` / `contextEngine.compactFallbackRatio` / `contextEngine.proactiveCompactRatio` / `contextEngine.midTurnProtectLastN`

**主动 LLM 摘要冷却（`proactiveCooldownMs`，默认 30s，`0` 关闭）：**

- 冷却期内即使增量达到再摘要阈值，也**优先缓存重建**，避免单 turn 主动摘要 + 硬溢出摘要双打 LLM
- **overflow = 纯机械收敛阶梯（Q1–Q3，2026-11-08，`arch/overflow-redesign.md`）**——零 LLM、无目标线、无每 turn 名额、无冷却（这些是「overflow 带 LLM 摘要」时代的止血补丁；Q1：请求装不进 provider 窗口时 provider 也做不了摘要）。阶梯逐级执行、有限三档（档间可能 no-op，靠档位而非缩减保证终止）请求：
  1. **第 0 轮 overflow aging**：tool_result 长值降级（与历史老化同算法同阈值）只作用于**视图**（原文不动；豁免 turn 首窗与 freezeBatch 批次限定，全历史都是候选）——本轮装得下则不写任何转换记录
  2. **第 1–3 轮工具执行账本化**：近尾保护档 **50 → 20 → 5** 递降。可账本化对象=**工具执行段**（`assistant(toolCalls)` + `tool(result)` 对，边界对齐）；user 消息（最不可再生）、assistant 文本、合成占位（contextLedger/contextSummary）跳过保留原位。每档对**原视图独立**重算（幂等；不累积截断吞掉前轮 purpose 账本）
  3. **L3 终局**：连最小保底档都装不下（用户文本/在飞工作超预算（不可再生不可砍）预算）→ 发 `context.compact.error`（`context_overflow_unrecoverable`）——session 不再适合继续工作，或当前 model 不适合任务规模；换 session 或更大窗口模型。fail-loud，不得伪装
  - 装得下判据 = 「**装得下**」（aged 视图估算 ≤ 决策预算），不是「selector 报溢出段」；provider 是唯一判据（无目标线——F 类 provider 400 反馈真窗口大小是副作用，P2）
  - 收敛产物 = ledger/degrade 记录（covers 按原文对象身份定位）；无记录的轮保持 usage 锚（什么都没变 → 不打回裸估算）
  - 中止语义：已中止的 run 跳过全部收敛写入（残缺产物污染历史），事件对仍以 `end{cancelled:true}` 闭合
- **已知边界**：`protectLastN = 20` 时，若冷却窗口内新增消息数 > `protectLastN`，则中间新增消息既不在旧摘要覆盖范围、也不在当前 tail 中，需等冷却结束后的下一轮 assemble 才会进入 LLM 视图  
  - 30s 内刷 20+ 条不常见；自动化/子系统高频写会话时可把 `proactiveCooldownMs` 调小或设为 `0`
- 配置：`octopi.json` → `contextEngine.proactiveCooldownMs`

**压缩可观测事件（UI 防「假卡死」）：**

- `AssembleParams.emit` → Builder 桥到 EventBus
- `context.compact.start` / `end` / `error`（`reason: proactive|overflow`，`cached` 标记缓存重建）
- 失败不中断本轮（回退截断）；UI 订阅后可显示「正在压缩上下文…」

**LLM 消息契约（P1 修复）：**

- 托管 system（`metadata.source === 'systemPrompt'`）在 `buildLlmMessages` 中跳过，避免与 `systemPrompt` 参数重复注入
- 压缩摘要 / 截断说明使用 **`role: 'user'`** + `metadata.source === 'contextSummary'`，不产生中段 system
- **Turn 信封（E8 + 全回放）**：每条真实用户输入 **一次定形** 为
  `<turn_start id="tN" at="…"> <turn_context authority="ephemeral" …>…槽位…</turn_context> <user_message>…</user_message> </turn_start>`。
  turn 以尾标 `<turn_end id="tN"/>` 关闭（`metadata.source: 'turnEnd'`）。
  易变槽位（runtime snapshot / knowledge grounding / session attachments）只存在于 `<turn_context>` 内。
  `buildLlmMessages` **全回放历史**（append-only）：旧 turn_context 与 turn_end 留在请求中以保住前缀缓存。
  陈旧择取靠 turn 作用域 +「以新为准」语义约束（且不进 `previousSummary`），**不靠删除**。
  Web 聊天回放只显示 `<user_message>`，隐藏 `turnEnd`。
- **视图权威**：runner 的 `baseMsgs` 视图（session 日志 detach 切片，含已定形 `turn_start` 用户消息）必须
  **无条件**替换 `runContext.messages`。禁止剥除历史 turn 槽位——剥除是历史中部改写，每 user 轮打穿 provider 前缀缓存。
- **压缩注记禁止进 system prompt**：`droppedSummary` / 截断说明只作观测（消息侧 `contextSummary` 已告知模型）。
  请求头动态文本会使全缓存失效。
- 无 metadata 的外部 system 消息仍原样保留
- **历史老化（B2，视图级）**：跨轮工具结果超出近期窗口的部分，在 `buildLlmMessages` 内降级为结构化指针（工具名 + 参数要点 + 结果轮廓 + **归档说明（勿重跑）**）——**仅视图级**，session 日志保全量原文。老化为**批量冻结**（边界只以 `freezeBatch` 为步长成批推进；绝不在 recency 边界逐轮改写——历史中部改写会烧掉前缀缓存）且 **write-once**（指针字节恒定；计划按完整历史计算，绝不按裁剪视图重算边界）。当前 run（老化边界钉在 run 起点——锚点带 `metadata.runId` 归因，插话开启的 turn 不推进边界；compact/isMidTurn 仍按 turn 边界，有意分域）与最近 `rawWindow` 条原文保留；**error 结果永不降级**（错误可追溯性优先）；仅当指针严格小于原文才降级。被老化调用的**参数**同步降级（`ageToolArgs`，默认开）：键名恒保留，且**定位字段**（`path`/`file`/`glob`/`pattern`/`cwd`）与 `command` 头部恒为原文——它们是「这条调用碰了哪里」的唯一锚点，省略会使指针历史无法辨认（实测曾有 53% 的 `path` 被省略）。因此 `maxAgedArgChars` **只约束内容值**，定位字段不占该预算。指针正文同时携带结果总长（`result N chars:`），因为轮廓只保留头部——否则 `file_search` 指针会被读成「只匹配到显示的那几条」。参数是上下文中唯一无界增长的成分——结果变成指针后参数仍是原文（实测其总量达指针本体的 1.1 倍，随 session 长度线性增长）。`id`/`name` 不动、`arguments` 仍是合法 JSON，调用/结果配对结构不变。配置：`contextEngine.historyAging`
- **引擎注入不是用户发言**：reliability 注入（wrap-up / planning steer / noop-hint / truncate notice）统一 `metadata.source: 'engineHint'`（入 `ENGINE_CARRIER_SOURCES`）。turn 边界判定（`isMidTurn`）与 B2 老化边界（钉在 run 起点锚点）必须忽略它们——不得把 `[System: …]` 文案当成新 user 轮次

**前缀稳定性验证（`octopi llm-diff`）：**

provider 前缀缓存只认**上一次请求**的字节前缀，所以装配视图（Observer `context.llm`）回答不了「断在哪」——
它既没有 tools，也没有 provider 侧变换。开启 `observability.llmRequestDump.enabled: true` 后，每次 LLM 调用把
逐字节的 wire body 落到 `<OCTOPI_HOME>/logs/llm-requests/<sessionId>/<id>.json`，同时写一份轻量
`index.jsonl`（每消息 hash + 长度、`toolsHash`、usage、TTFT、结果）。

```sh
octopi llm-diff                      # 最近更新的 session，展示最近 20 次调用
octopi llm-diff <sessionId> --limit 0 --json
```

相邻调用逐单元比对，判定为 `identical`、`append-only`（缓存安全）、`truncated`（尾部被删）或 `diverged`
（历史中部改写）。分歧会给出首个不同消息的下标、role，以及该消息内部的字符偏移与前后片段。`tools` 变化单独
标记——它同样会使缓存失效，但不影响消息前缀判定。

当分歧由**历史老化**造成（工具结果被改写为 `[aged tool result · pointer]`）时，报告会追加老化成本/收益：
这一批从此后每次调用中减掉多少 token、一次性重算了多少 token，以及折算出的回本调用次数。`--cache-discount`
（默认 `0.1`）设定缓存命中的价格比例。老化的判据是「减掉的量能否摊掉一次重算」——**小批次可能净亏**，
回本行会直接把这种情况暴露出来。

dump **默认关闭**（写盘量 ≈ 请求字节 × 每轮调用次数）；`maxCallsPerSession`（默认 200）按 session 保留最新
调用并同步压缩索引。身份取自 RunScope，因此同一 provider 跨 session 复用时共享同一个 sink。

**已接线（含 P1/P2 层扩展）：**

- Builder 可注入 `wisdomStore` / `cognitionStore`；**`wireAgentBuilder`（config-bridge / Gateway / createAgent 共用）**在 agent home 的 `AgentDatabase` 上挂 Memory/Wisdom/Cognition，并 discover `skills/`（唯一 discover 出口）；Gateway 叠加 Knowledge catalog / tools
- Gateway 为 agent 设置 `builder.agentHome(home)` + `builder.agentId(id)`，Memory SQLite（agent.db）挂在 agent home；**无** extract 落盘目录
- 默认 `createDefaultSystemPromptAssembler` 在依赖存在时注册 Wisdom / Cognition 层
- `octopi.json` → `context.contextAssembler.includeLayerPreview` / `layerPreviewChars` / `includeLayerContent` 控制 manifest 携带的 Web 上下文面板内容（预览与全文；见 §4 可观测通道）
- `GET /api/v1/agents/:id/context/health` 暴露 store 计数（数据面健康）
- Knowledge 不再使用进程内命题 Store；catalog / 索引 / grounding 见 `docs/knowledge.md`

---

## 7. 刻意不做（长期边界）

- 不实现 embedding 检索 / 相关性重排  
- 不改 `DefaultContextEngine` **消息窗口选择**算法本身（结构压缩算法已委托 `capabilities/compact`，状态键仍 E4）

---

## 8. 相关文件

| 文件 | 说明 |
|------|------|
| `packages/engine/src/harness/context/layer-types.ts` | 契约 + 默认 order/priority/share |
| `packages/engine/src/harness/context/assembler.ts` | `DefaultContextAssembler` |
| `packages/engine/src/harness/context/layers.ts` | 薄适配层 + `createDefaultLayers` |
| `packages/engine/src/harness/context/system-prompt-assembler.ts` | Runner 每轮 system 装配端口（预算推导、E8 双组、固定协议块） |
| `packages/engine/src/harness/context/budget-allocator.ts` | `DefaultBudgetAllocator`——唯一硬预算不变量（`input_tokens + max_tokens ≤ contextWindow`） |
| `packages/engine/src/harness/context/turn-envelope.ts` | E8 turn 信封（`<turn_start>` / `<turn_context>` / `<turn_end>`） |
| `packages/engine/src/harness/context/tool-result-aging.ts` | B2 历史老化计划（视图级降级、批量冻结、write-once） |
| `packages/engine/src/harness/context/layer-snapshot.ts` / `layer-health.ts` | Web DTO（`AssembleManifest` → UI 快照）/ 数据面健康探针 |
| `packages/engine/src/harness/context/context-size-ledger.ts` | 决策读数校准（按 model 的比率 vs provider 实测） |
| `packages/engine/src/harness/context/summarize.ts` | `createProviderSummarize`（族 A 会话模型执行闭包）+ `pickSummarizeProvider`（族 B 旁路挑选：mini→standard→primary） |
| `packages/engine/src/harness/context/capabilities/**` | SummaryPort / CompactEngine 公用能力 |
| `tests/harness/context-layer-contracts.test.ts` | 契约行为测试 |
| `tests/harness/context-wiring-p0.test.ts` | 接线回归 |
