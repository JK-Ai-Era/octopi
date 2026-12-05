# 自主子系统 — 开发者指南

> 本文档面向子系统作者，说明子系统规格（spec）的写法、能力边界与审计约定。  
> **语言说明**：英文版见 [autonomous-subsystem.md](./autonomous-subsystem.md)。本文为中文对译，变更须双语同步。

---

## 1. 子系统目录结构

```
# 单 spec 包
subsystems/my-subsystem/
├── config.yaml           # 运行时配置（必需）
├── SUBSYSTEM.md          # LLM 认知指令（system prompt；llm 必需，code 会注入 handler）
├── handler.ts            # 代码逻辑（code/hybrid 模式必需）
├── references/           # 参考知识（可选；loader 暂不扫描）
└── scripts/              # 辅助脚本（可选）

# 多 spec 包（同一 package 下多个子系统 + 共享代码）
subsystems/memory-steward/
├── shared/               # 共享策略（loader 跳过，handler 相对 import）
├── backfill/
│   ├── config.yaml       # id: memory.steward.backfill
│   ├── SUBSYSTEM.md
│   └── handler.ts
└── govern/
    ├── config.yaml       # id: memory.steward.govern
    ├── SUBSYSTEM.md
    └── handler.ts
```

**Loader 规则**：

- 搜索根下一级目录若含 `config.yaml`/`SUBSYSTEM.md` → 单 spec 包
- 否则扫描其子目录；子目录含 spec 则分别 `loadOne`；`shared`/`lib`/`references`/`scripts` 静默跳过
- `packageId` = 包目录名（如 `memory-steward` 或 `safety-guard`）；`packageRoot` = 包路径
- allow/deny 支持：完整 id（`memory.steward.govern`）、packageId（`memory-steward`）、前缀（`memory.steward.*`）

**SUBSYSTEM.md 的角色**：与主 Agent 的 SKILL.md 同类——Markdown 认知指令。

| implementation | 正文如何生效 |
|----------------|--------------|
| `llm` / `hybrid` | → `think.systemPrompt` → 框架 Agent 的 system prompt |
| `code` | 注入 handler 的 `deps.__subsystem_prompt__`，并作为 `llmPort.chat()` 默认 system |

作者文档（依赖表、观测、恢复策略等）请写 `README.md`，不要写进 `SUBSYSTEM.md`。

子系统可从以下位置加载（按优先级，同名覆盖）：

| 位置 | 作用域 | 谁管理 |
|------|--------|--------|
| `<project>/.octopi/subsystems/` | 项目级 | 项目团队 |
| `~/.octopi/subsystems/` | 用户级 | 用户个人 |
| `<octopi-bundle>/subsystems/` | 框架级 | octopi 团队 |
| `node_modules/@octopi-agent/subsystem-*` | npm | npm 包 |
| `node_modules/octopi-subsystem-*` | npm | 社区包 |

---

## 2. 显式必填字段

以下三个字段在 `config.yaml` 中**必须显式声明**，缺失会导致加载失败：

```yaml
# 必填
act:
  mode: none | block | modify | inject

signal:
  severity: info | advisory | warning | critical
  channel: [event, context, steering, escalate]

boundary:
  visibility: isolated | structured | partial | full
  authority: observe | suggest | act | override
  security: sandboxed | trusted | privileged
```

框架不会为这三个字段提供默认值。这是设计约束——子系统的能力边界必须显式声明。

> **`boundary.security` 执行语义**：`sandboxed` 是硬承诺——宿主没有 L4 进程级隔离（bwrap / Seatbelt / Job）时，加载器直接拒绝加载声明 `sandboxed` 的子系统，绝不允许「看起来已沙箱」而实际裸奔（fail-closed）。`trusted | privileged` 仍是**作者声明（advisory）**：运行时不按这两个级别做差异化 I/O 检查。硬约束仍由 `authority`（限制 act.mode）与 `visibility`（裁剪输入）承担。

---

## 3. 信号通道（signal.channel）

`signal.channel` 决定信号如何投递到主系统。框架严格按配置路由，不再仅按 action 推断：

| 通道 | 语义 | 时序 |
|------|------|------|
| `context` | 注入为上下文信息 | 下一次 LLM 调用前生效（`applyPendingInjections`） |
| `steering` | 注入为引导消息 | 当前轮次立即生效（Runner `consumePendingGuidance`） |
| `event` | 通过 EventBus 广播 | 异步，其他子系统可监听 |
| `escalate` | 请求主系统介入 | 当前轮次优先处理（同 steering，escalate 段落排前） |

示例：

```yaml
signal:
  severity: advisory
  channel: [context, event]   # 信号同时注入上下文 + 广播事件
```

---

## 4. 生命周期约束（lifecycle）

```yaml
lifecycle:
  maxDurationMs: 15000        # 超时中断（毫秒），超时后审计记录 status=timeout
  maxTokens: 10000            # token 预算上限（基于输入输出体积估算）
  maxConcurrent: 1            # 最大并发实例数
  degradeOn: timeout | error | both   # 降级策略
```

- `maxDurationMs`：code handler 也会被 AbortSignal 打断，不仅限于 LLM 模式。
- `degradeOn`：决定中断时是否发送信号。`timeout` 时不发送（子系统未完成，无有效信号）；`error`/`both` 时发送中断信号。
- `maxTokens`：按 `HeuristicTokenEstimator` 口径估算。执行前若输入估算已超预算会直接失败；LLM 路径在返回后仍会按真实 usage 再校验。超出时按 `degradeOn` 策略处理。

---

## 5. 条件触发（condition / conditionRef）

### 5.1 声明式 condition

```yaml
sense:
  source: eventBus
  filter:
    events: [step.end]
    condition: "step.count % 10 === 0"
```

- 变量来源随 sense 模式而不同：
  - **event 模式**：SenseContext 顶层字段（`sessionLifecycle` / `idleMs` / `lastInteractionAt` / `extractionStatus` / `agentId` / `sessionId`）由事件负载映射，可直接引用（如 `sessionLifecycle === 'recent'`）；`eventData.x` 读事件负载；其余标识符回落到 `ctx.metrics['id']`。
  - **schedule 模式**：上下文**只有** metrics——请用指标键：`step.count`（主循环逐轮注入）与 `session.idle.ms` / `session.lifecycle.*` / `session.extraction.*`（由 SessionLifecycleBridge 维护，已接入 `SubsystemRuntime`）。
- 支持多变量、点号分隔的 key。
- 与 `conditionRef` **互斥**。

### 5.2 代码引用 conditionRef

```yaml
sense:
  source: eventBus
  filter:
    events: [session.lifecycle.updated]
    conditionRef: "./handler.ts:shouldExtract"
```

- 格式：`<modulePath>:<exportName>`
- 函数签名：`(ctx: SenseContext) => boolean | Promise<boolean>`
- 框架会动态 import 并缓存首次加载结果。
- 与 `condition` **互斥**。

### 5.3 schedule 定时感知

```yaml
sense:
  source: schedule
  interval: 60000          # 毫秒，必须 >= 1000
  isolation: structured
  filter:
    condition: "step.count > 0"   # 可选
```

- `interval` 必填且 ≥ 1000ms，否则注册失败。
- 到点后复用与 eventBus 相同的冷却期、传播深度、condition / conditionRef 与 `onTrigger`。
- `unregister` / `dispose` 会拆除对应定时器。
- cron 语法为独立议题，尚未接入主路径。

---

## 6. 循环防护（emits 声明）

### 6.1 为什么需要 emits

子系统通过 EventBus 信号互相触发时，可能形成循环：A → B → A。框架在注册时做静态检测。

### 6.2 声明方式

```yaml
sense:
  filter:
    events: [session.lifecycle.updated]
    emits: [memory.steward.backfilled]     # 该子系统可能产生的事件类型
```

或在顶层声明（优先级更高）：

```yaml
emits: [memory.steward.backfilled]
sense:
  filter:
    events: [session.lifecycle.updated]
```

### 6.3 通配符

LLM 驱动的子系统无法静态确定产出事件时，可声明通配符：

```yaml
emits: ["*"]   # 可能产生任意已监听事件（保守参与多节点环检测）
```

- `*` **不会**因「自环」被拒（eventBus 监听 + `emits: ['*']` 可正常注册）。
- `*` **仍会**因与其它子系统构成多节点环而被拒。
- 能精确写出事件类型时，优先写具体 `emits`。

### 6.4 检测行为

- 注册时构建 emits → listen 依赖图。
- 自环：`listen ∩ emit` 具体事件重叠即拒绝。
- 多节点环：按依赖图 DFS，发现则拒绝并返回路径。
- 三层叠加防护：静态检测（启动时）+ 深度限制（运行时，默认 5）+ 冷却期（单个子系统，默认 5 秒）。

---

## 7. 自定义工具（tools.definitions）

### 7.1 四种模式

```yaml
tools:
  mode: none | subset | full | custom
```

| 模式 | 语义 |
|------|------|
| `none` | 无工具（默认） |
| `subset` | 从进程工具全集（全局注册 ∪ 各 agent 挂载）中选子集（需 `names`；名单在总线上缺失时显式报错，不静默跳过） |
| `full` | 进程工具全集（全局注册 ∪ 各 agent 挂载）。子系统服务所有 agent，**不**跟随单一 agent 的 `tools.allow` |
| `custom` | 完全自定义工具集（需 `definitions`） |

### 7.2 通过代码注册

```typescript
import { SubsystemRuntime } from '@octopi-agent/engine';

runtime.register({
  id: 'my-sub',
  // ...
  tools: {
    mode: 'custom',
    definitions: [
      {
        definition: {
          name: 'analyze',
          description: '分析内容',
          parameters: {
            type: 'object',
            properties: {
              text: { type: 'string', description: '输入文本' },
            },
            required: ['text'],
          },
        },
        handler: async (args, ctx) => {
          return { result: `analyzed: ${args.text}` };
        },
      },
    ],
  },
});
```

### 7.3 通过 YAML 声明

```yaml
tools:
  mode: custom
  definitions:
    - name: analyze
      description: "分析内容"
      parameters:
        type: object
        properties:
          text:
            type: string
            description: "输入文本"
        required: [text]
```

> **注意**：YAML 声明的 definitions 不含运行时 handler。如果 LLM 调用了该工具，会抛出 "does not have a runtime handler" 错误。完整的 custom tool 需要通过代码注册，或在 `scripts/` 中提供可执行脚本。

### 7.4 code handler 的 LLM 能力（llmPort）

框架**始终**向 `handler(input, deps)` 注入统一 LLM 端口与认知 prompt，无需在 `runtimeInject` 中声明：

| deps 键 | 常量 | 含义 |
|---------|------|------|
| `llmPort` | `DEP_LLM_PORT` | 统一 LLM 端口：`chat()` + 完整 fallback 链 |
| `__subsystem_prompt__` | `DEP_SUBSYSTEM_PROMPT` | `SUBSYSTEM.md` 正文 |
| `__resolved_model__` | `DEP_RESOLVED_MODEL` | 解析后的主模型名 |
| `__resolved_models__` | `DEP_RESOLVED_MODELS` | `{ primary, fallback, fromLevel }` |

```typescript
import type { SubsystemLLMPort } from '@octopi-agent/engine';

export async function handler(input, deps) {
  const port = deps.llmPort as SubsystemLLMPort;
  // 默认 system = SUBSYSTEM.md；可按调用覆盖
  const res = await port.chat({
    messages: [{ role: 'user', content: '从这段对话提取记忆…' }],
    // systemPrompt: '临时覆盖',
    // model: 'mini',
    temperature: 0.3,
    maxTokens: 2048,
  });
  // res.content / res.usage
}
```

`runtimeInject.requires` 仍用于业务依赖（如 `memoryStore`）。`modelProvider`（**主** provider 实例）可继续使用；新代码优先 `llmPort`。

**模型解析（`think.model` / `llmPort.chat({ model })`）**：

| 引用格式 | 含义 |
|---------|------|
| 级别名（`mini` / `standard` / `pro`；`summary` 仅为保留名，用于 fail-loud） | `models.level` 的 primary + fallback 链。级别名未配置时**直接报错**（`unresolved_model_level`），不会把别名当模型名发给 provider。 |
| `provider/model` | 调用打到**具名 provider**（`models.providers`）。名字未注册时回退主 provider 并告警。 |
| 裸模型名 | 主 provider + 该模型名。 |
| 省略 | 已配置则用 `standard` 级别；否则用主 provider 的 `defaultModel`。 |

**API trigger**：`SubsystemRuntime.trigger(id, senseCtx?)` → `{ triggered, status }`。可传 `eventData.bundle` 等 Sense 覆盖；`status` 为 run 终态（`failed`/`timeout` ≠ 业务成功）。

**implementation 语义**：`code` = handler 自己编排（可调 `llmPort`）；`llm`/`hybrid` = 框架用同一套模型解析跑 Agent loop。

---

## 8. npm 子系统分发

### 8.1 命名规范

- 官方：`@octopi-agent/subsystem-<name>`
- 社区：`octopi-subsystem-<name>`

### 8.2 包结构

```
@octopi-agent/subsystem-safety-guard/
├── package.json          # name: "@octopi-agent/subsystem-safety-guard"
├── config.yaml
├── SUBSYSTEM.md
├── handler.ts
└── references/
```

### 8.3 使用方式

```sh
npm install @octopi-agent/subsystem-safety-guard
```

框架在启动时自动扫描 `node_modules/` 下符合命名规范的包，与项目级/用户级/框架级子系统合并加载。

---

## 9. 会话隔离与销毁

```yaml
session:
  mode: ephemeral | persistent
  scope: global | agent | session
  ttl: "24h"
```

| scope | 语义 |
|-------|------|
| `global` | 所有 Agent、所有 Session 共享一个持久会话 |
| `agent` | 同一 Agent 跨 Session 共享 |
| `session` | 每个主 Session 独立 |

`session.scope=session` 的子系统会话会在主会话结束时（收到 `session.ended` 事件）自动清理，避免跨会话污染。

---

## 10. 审计记录

每次执行都会写入审计记录（无论成功失败）。审计根目录缺省为 `<OCTOPI_HOME>/audit`；可在 `octopi.json` 用 `subsystems.auditDir` 覆盖，或设 `subsystems.auditDir: false` 显式关闭审计。路径：

```
<auditRoot>/[agentId/]<subsystemId>/<date>.jsonl
```

关键字段：

| 字段 | 说明 |
|------|------|
| `status` | `success / failed / timeout / degraded` |
| `input` | 子系统输入快照 |
| `output` | 子系统输出（失败时可能为空） |
| `signals` | 发出的信号列表 |
| `acts` | 执行的直接行动列表 |
| `tokenUsage` | token 消耗（成功路径基于输入输出体积估算） |
| `durationMs` | 执行时长 |
| `sessionKey` | 会话标识 |

