# Memory

> **语言说明**：英文版见 [memory.md](./memory.md)。本文为中文对译，变更须双语同步。
> 八层上下文中的第 6 层。在对话窗口（Information）消失之后，仍能改善未来决策与行为。  
> 面向集成方与产品读者；实现细节见源码与内部规格。

---

## 1. 核心理念

| 公理 | 含义 |
|------|------|
| **单位是命题** | 记的是可检验、可行动的命题，不是摘要、计数、活动日志 |
| **宁缺毋滥** | 0 条合法。无证据、无锚点、不改变未来行为的内容不得入库 |
| **写者多样，准入同一** | Agent 自写 / 子系统补录 / 管理 API 走同一门控与置信度 |
| **意图归 LLM，执法归代码** | 「是否值得记住」「属于哪类」由模型判断；形态、溯源、安全由代码强制 |
| **置信度是挣得的** | 写入时暂定，经检索与时间强化；不依赖人工「确认」UI |

Memory **不是**对话备份、不是任务列表、不是外部文档库。这些各有归属（Session / Tasks / Knowledge）。

---

## 2. 价值模型：三类命题

| type | 回答 | 例子 |
|------|------|------|
| **fact** | 现在什么是真的 | 环境事实、已定技术选型、会话确认的项目约定 |
| **method** | 同类问题怎么做更有效 | 情境 → 动作 → 原因（可复用做法） |
| **norm** | 以后应 / 不应如何行动 | 行为开关（「禁止提交 octopi.json」） |

不入库：开放回路（进行中任务）、外部静态资料、人格/平台规则、密钥、统计句（「有 3 条约束」）。

**时效**：每条记忆有 **`recorded`（入库时刻）**；时效敏感的 fact 可另写 **`as of`（命题成立时刻）**——区分「何时记下」与「当时什么为真」。召回两条路径（MemoryLayer 注入 / `memory_search`）都会带上这些时间，供与 Runtime 的 `Current datetime` 对照。

---

## 3. 写入

```text
                    ┌─ Agent 显著时 memory_store（主通道）
用户 / 会话 ────────┼─ Steward.backfill（收敛后补录，可关）
                    └─ 管理 API / 集成方
                              │
                              ▼
              槽位：type / proposition / evidence
                    / future_use / anchors / channel
                              │
                    confidence 暂定 + 结构门控
                              │
                              ▼
                      MemoryStore（agent.db）
```

**主通道**由产品宪法（system preamble）引导：只有显著性命中才写（偏好/约束/决策/fail→fix/稳定事实/用户明确要求）。0 条是常态。

**补录（Steward.backfill）**在会话收敛后（硬收敛 / 空闲漂移）从 Session 原文提取遗漏命题；可用 `memory.backfill.enabled: false` 关闭以省 LLM 成本。

**门控（结构）**拒绝：空命题、过短/过长、无证据、伪证据、统计句、活动日志、无检索锚点、注入形态、密钥等。拒绝带 reason code，可观测。

**置信度（channel 暂定）**写入时定 `status`：

| status | 含义 |
|--------|------|
| `shadow` | 可搜索、**默认不注入** system（假设级） |
| `active` | 可召回注入 |
| `strengthened` | 经时间/使用强化，注入更宽松 |

---

## 4. 读取

| 路径 | 行为 |
|------|------|
| **MemoryLayer** | 按当前任务召回 active/strengthened，拼进 system prompt（每条带 `recorded` / `as of`）；不含 shadow / 已删 |
| **`memory_search`** | LLM 主动检索；含 shadow（弱线索）；排除已删；结果含 `recordedAt` / `asOf` |
| **`memory_store`** | 写入；可选 `as_of`（命题成立时刻）与 `supersedes_id` 替换过时结论（软删旧条） |

与 **`session_search`** 分工：Memory = 蒸馏命题；Session = 原文与过程。

**相关性地板（宁缺毋滥）**：向量路径按余弦相似度过滤，排序为 `similarityWeight·sim + (1-w)·(importance×confidence×decay)`；关键词路径要求命中分 ≥ `minKeywordScore`（默认 3；CJK 滑窗二元组权重减半）。无命中返回空；embedding 成功但不过地板时**不**用关键词回填。配置见 `memory.retrieval`。

地板本身按**部署校准**，不是固定常量（「多少算噪声」随 embedding 模型与语料而变）：离线无关题库（内置跨域常识 ~150 题，可经 `calibration.querySet` 替换，≥30 条）对活语料逐条取最佳分，其 **P95 即地板**。模型变化、语料增长（≥1.5×）或超期（14 天）触发重算——语料/超期重算**零嵌入 API 成本**（题库查询嵌入按向量空间签名缓存），换模型则题库重嵌一次。显式 `minSimilarity`（配置或 query）永远压过校准值——校准只填「没人配置」的空，所以配置示例**有意不写** `minSimilarity`（仅在要手动钉死地板时才设）。配置见 `memory.retrieval.calibration`。

**锚点精确命中旁路**（标识符召回；仅向量路径）：查询精确命中条目 `anchors`（路径/版本串/全大写错误码如 `EPIPE`——拉丁走整 token 匹配、CJK 走忽略空白的子串匹配）时，该条目即使低于地板也再准入——每查询上限 `anchorBypass.limit`（默认 2），排在向量命中之后；过地板的锚点命中获得小幅排序加成（`limit: 0` 只关再准入，不影响加成）。这是检索旁路，**不是**关键词回填；泛词短锚（`git`、「拍板」）不旁路。旁路独立于 `minSimilarity`（后者只是余弦地板）。配置见 `memory.retrieval.anchorBypass`。

**召回遥测**（仅本地计量）：`near_miss` 样本（向量检索中落在 `[floor−δ, floor)` 的落选条目，仅 floor > 0 时采样，δ = `nearMissDelta`）、`anchor_bypass` 触发记录（按*准入*计——仍可能被 `limit` 截断；锚点只存哈希不存原文）与 top-1 余弦分布桶。样本表按类轮转（≤1000 行 + 30 天 TTL，均为模块常量）；分布桶是按签名分域的**累计聚合**（无时间窗），仅由有产出的检索递增。全部只落 `agent.db`，不进 Memory/Cognition、不离机。日批 `memory.steward.calibrate` 任务兜底重算空闲部署的过期地板（检索路径惰性触发之外的补充），near-miss 率越过 `nearMissWarnRatio` 时提前重算并报告「地板可能过高」（不自动降）。

**召回 query**：默认 = 最近用户消息；若该句是纯应答（「继续」「好」），回看最多 2 条更早用户意图，并拼接任务主题线索（未闭合 goal + 当前步骤）。独立新问题只用本句，不掺任务/上文。

**召回注入门控（`memory.recallJudge`）**：配置了**决策模型**（`models.decision`，TypeSafe System One）时，通过置信地板的每次召回在注入前还要过一道门控——逐条候选判 `adopt`（照常注入）/ `demote`（排到末尾、标注 `⚠ 降权`、预算紧张时先裁）/ `drop`（不注入；无损失——`memory_search` 仍能搜到）。门控**只作用于注入路径**：显式 `memory_search` 永不过闸。**分批部分门控**（2026-12-19 本机定标）：判决按串行小批执行（每批 2 问、state 只带本批候选——state 体积是每问成本的主放大器：同 3 问批，3 候选 ~4.2s vs 16 候选 ~15.2s），总时间预算 = `recallJudgeTimeoutMs`（缺省 8s，热态 ≈ 2 批 = 覆盖 top 4 候选）。预算内判到哪算哪，没判到的不门控（= 照常注入）。每批判决独立协议验真；某批失败（调用错/超时/协议违例）丢该批并停止——已验真的判决仍然生效。仅当一轮零判决且有失败时整体上抛，降级回现状注入（warn，召回绝不因把关坏了而缺条）。已有判决轮内的批失败每轮 warn 一条（`[Memory] recall judge batch failed after N judged`），**不进**消费端连续失败退避——部分判决仍有效，退避只会连好判决一起丢。**保守映射**：置信度低于 `0.8` 的 `drop` 判决按 `demote` 处置——丢一条记忆会静默丢掉一条用户指令，降权只是多几行带标注的噪音（本机 9B 实测：边缘样本的 `drop` 判决常落在抛硬币置信区）。`auto`（默认）= 配置了 `models.decision` 即把关；`off` = 从不。成本（本机 9B）：每 2 问批热态 ~3–4s（query = 经 canonical 信封解析器取出的用户问题正文、截 500 字——2026-12-19 瘦身，满尺寸 state 实测单批 6–9s；层 query 已剥信封并截 600，recall judge 对主+fallback 拼接结果截 500），模型冷载时分钟级——agent 接线在启动时发一发 best-effort 预热探针，把冷载做在空闲时。单轮候选超出 16 条输入上限的部分不门控（= 照常注入）。

---

## 5. 治理（Steward.govern）

定时（默认每天一次）对记忆库「理架」，**不产生新命题**（唯一例外：语义巡检的 duplicate 合并会把既有条目收敛成一条 canonical——见下）：

1. **连续衰减** — 按类型 idle 曲线降低 `decayFactor`（method 更易过时，norm 更稳）
2. **软删除** — 垃圾复检、shadow 过期、长期未用、容量溢出、近重复合并（`winnerId` 可审计）
3. **保护名单** — 高置信用户指令、近期强化、高分 norm、安全/环境 tag 不被误删
4. **挣得** — 仍被检索的条目弱强化；shadow 被多次检索可晋升 active

只软删、可恢复、可 dryRun。治理信号不污染主会话。

**语义巡检（冲突裁决）**：在确定性规则之外，治理轮还会周期性巡检*语义*重复与对立（embedding 漏斗成对，文本相似度只做粗筛、不做判定）。每对裁决 `duplicate` / `contradiction` / `ok`——配置了 `models.decision` 时由**决策模型**承担（**每对一个独立请求**：请求的 `state` 只带本对档案、恰一问——服务端对每个问题都会重新 prefill 共享 state，把多对塞进同一份共享 state 会让成本乘以问题数），决策模型缺失或**全部对**失败即降级**现行 LLM 裁决**（`adjudicator: 'auto'` 缺省；`'llm'` 强制 LLM 路径）。**单对失败只废该对**：请求失败（超时/协议违例/预算耗尽）的对按保守 `ok` **递延**（`deferred: true` 留痕、下轮重提），不连坐同批其余对。裁决走保守映射：置信度低于 `adjudicateMinConfidence`（缺省 0.8，36 对真实样本标定——执行精度 ≈93%，被拦下的对只是延迟、下轮重提）的 `duplicate`/`contradiction` 一律按 `ok` 执行（不合并、不 supersede）。**已知残余**：个别高置信误判任何阈值拦不住，且 `duplicate` 类最弱（标定 7/12）——`dryRun` 报告是最后防线，开启实删前须人工抽查。**`dryRun` 缺省 `true`**：巡检报告逐对裁决与置信度，人工抽查过后才开启实合并/实 supersede。duplicate 合并的规范命题回落模板条目原文（decision 裁决不生成合并文本）。成本：每对一次小请求（本机 9B ~3s/对，每对计费 ~600 tokens，旧共享 state 形状为 ~4.3k），总预算 `adjudicateTimeoutMs`（缺省 120s；单对超时封顶=剩余预算公平份额×2，挂死对不饿死同批）。调参在子系统配置 `metadata.config.semanticSweep`（`adjudicator`、`adjudicateMinConfidence`、`adjudicateTimeoutMs`、`adjudicateMaxBatch`、`candidateBand`）。

**触发时机（补录）**：会话硬收敛（结束 / `/new`）立即；空闲漂移（默认 20min）；覆盖差扫描兜底。带覆盖表去重，避免重复烧钱。

---

## 6. 配置

```json
{
  "memory": {
    "profile": "embedded_interactive",
    "backfill": {
      "enabled": true,
      "idleDelayMs": 1200000,
      "gapScanMs": 21600000,
      "minUserTurns": 2
    },
    "decay": {
      "typeParams": {
        "method": { "idleDays": 21, "factor": 0.93, "min": 0.1 }
      }
    },
    "health": {
      "intervalMs": 3600000,
      "shadowBacklogLimit": 50,
      "limits": { "fact": 200, "method": 100, "norm": 150 }
    },
    "confidence": { "injectMinScore": 0.55 },
    "recallJudge": "auto",
    "recallJudgeTimeoutMs": 8000,
    "retrieval": {
      "similarityWeight": 0.65,
      "minKeywordScore": 3,
      "anchorBypass": { "enabled": true, "limit": 2, "rankBoost": 0.05 },
      "nearMissDelta": 0.05,
      "calibration": { "enabled": true, "quantile": 0.95, "minCorpusSize": 20, "maxAgeDays": 14, "sizeChangeRatio": 1.5 }
    },
    "gates": { "maxLength": { "fact": 400, "method": 500, "norm": 300 } }
  }
}
```

| 键 | 作用 |
|----|------|
| `profile` | 通道先验（`personal_assistant` / `embedded_interactive` / `embedded_headless`） |
| `backfill.enabled` | 自动补录开关（默认开）；不影响 govern |
| `decay.typeParams` | 按 fact/method/norm 的衰减 idle / 步进 / 下限 |
| `health.*` | 库存水位 / shadow 积压探测阈值（触发治理双脉搏） |
| `confidence` / `gates` | 注入分数地板、结构长度 |
| `retrieval.*` | 检索相关性地板与混合排序（自动注入宁缺毋滥）；`anchorBypass` = 标识符硬匹配地板下再准入；`calibration` = 按部署测量地板 |
| `recallJudge` / `recallJudgeTimeoutMs` | 召回注入门控（注入前决策模型 `adopt`/`demote`/`drop` 三档；`auto`（默认）= 配置了 `models.decision` 即把关，`off` = 从不；每轮判决总预算缺省 8s——分批部分门控，自 top 向下判到预算尽） |

---

## 7. 边界

| 不是 Memory | 归属 |
|-------------|------|
| 对话原文 / 过程 | Session（`session_search`） |
| 进行中任务 / 开放回路 | Session Tasks |
| API 文档、静态资料 | Knowledge |
| 人格、语气、平台规则 | Persona / Constitution |
| 思维范式二次提炼 | Wisdom / Cognition（内部形成规格，不对外） |

持久化为 **per-agent** `agent.db`（内置 `node:sqlite`，Node ≥ 24）。Memory 与 Cognition/Wisdom 同库不同表；**memory.steward 只写 Memory**，Cognition 由 `cognition.steward.conceptualize` 从命题派生。

---

## 8. 质量口径

1. 宁可 0 条记忆，不可 1 条无证据、无锚点、不改变未来行为的条目。  
2. 单位是命题，不是摘要。  
3. 意图理解不进正则；结构执法不猜语义。  
4. 所有写者同一门控；治理可审计、可软删、可恢复。

---

## 相关

- Knowledge（外生语料）：[docs/knowledge.zh.md](./knowledge.zh.md)
- 层契约与 system 装配：`docs/context-layer-contracts.zh.md`
- 架构总览：`docs/architecture.zh.md`
- 实现入口：`packages/engine/src/harness/memory/`
