# Changelog

Entries of the **current minor** only; every completed minor segment is archived under
[`changelog/`](./changelog/) (see the index at the end). New entries are prepended at the top
of the entry section — write rules live in `AGENTS.md` → Changelog Discipline.

---

## v0.137.1 (2026-12-03)

### feat(providers): volcengine-ark factory plugin + anthropic-compat dialect mechanism

- **火山方舟 thinking 方言适配**（出厂插件 `plugins/volcengine-ark`，`plugin: "volcengine-ark"`）：
  Anthropic 协议端点（`/api/plan`、`/api/coding`）的 `thinking.type` + `output_config.effort`
  wire——off → `thinking:{type:'disabled'}`（deepseek / kimi 实测真关），低/中/高 →
  `enabled` + effort `low`/`high`/`max`（顶档对顶档带映射，三家有效档位带一致）。
  **GLM-5.x 始终思考**（`thinking.type:'disabled'` 400 = 本插件立项现场）：off 不可表达，
  显式降档 `low` 并告警（`options.unexpressible:'throw'` 可改 fail-loud）。
- **实测纠偏**（17 探针打真实 `/api/plan`，两处官方文档被推翻，预设以实测为准）：
  kimi-k3.x 接受 `thinking.disabled` 且真关（文档注「不使用 thinking 参数」误导）；
  deepseek-v4.x 的 `output_config.effort:'none'` **不**真关思考（文档称 none→关），
  off 形状必须走 `thinking.disabled`。证据与方言矩阵见插件 README 与
  `arch/thinking-level.md` 续二。
- **机制**：`@octopi-agent/engine/plugin-sdk/anthropic-compat`
  （`integration/providers/anthropic-compat-provider.ts`：per-family thinking 片段、
  `unexpressible: clamp-lowest|throw`、按模型名正则选家族；厂商插件只带预设常量）。
  `anthropic.ts` 抽出 `buildThinkingWire` 缝合点——默认标准 Anthropic 形状逐字保持
  （thinking-level 既有 18 用例不改自过）。**能力声明按模型细化**：
  `ModelProvider.getThinkingLevels(modelName?)` 增可选模型名（多方言 provider 的可表达集
  按模型而异；glm 无 off，UI 档位裁剪随之精确），resolver 合成层已接。
- **api+plugin 叠加（2026-12-03 大哥拍板）**：`api`（协议族，anthropic-messages /
  openai-completions）与 `plugin`（方言叠加）从「恰好其一」放宽为「可同设、至少其一」——
  schema superRefine 与 `createProviderFromConfig` 工厂同闸改宽。`PluginProviderFactoryContext`
  新增可选 `api`，插件工厂按协议族分支：volcengine-ark 双线（anthropic-messages →
  anthropic-compat 家族方言；openai-completions（`/api/v3`）→ openai-compat 片段，off 不发
  形状）；**deepseek 同步双分支**——anthropic 线（`api.deepseek.com/anthropic`）探针实测
  接受全部标准形状（disabled 真关 / enabled+budget_tokens 可用 / budget≥max_tokens 不报
  400），走 anthropic-compat **空家族** = 内置标准 wire，openai 线保持既有方言；两机制
  构造器各加协议族守卫（配错 fail-loud）。anthropic-compat `families` 放宽可空（空方言集 =
  标准形状回落的正当表达）。预设表：deepseek 预设补 `api: openai-completions`，其
  anthropic 接入方式与方舟 agent-plan / coding-plan anthropic 方式补对应 `plugin` 叠加。
  WebUI 模型设置页改版：API 协议下拉对所有 provider 可见（插件 provider 不再只读锁死），
  新增「适配插件」字段（datalist 建议出厂贡献，留空 = 内置适配器）；`testProvider`
  模型发现按 api 协议族探测，**纯 plugin 无 api 的存量接线按插件注册声明的
  `defaultApi` 回落**（`PluginProviderRegistration.defaultApi` 新字段：工厂内部分支
  的诚实镜像——volcengine-ark 声明 anthropic-messages、deepseek 声明
  openai-completions；未声明的插件仍 fail-loud 拒绝探测）；example 增 volcengine-ark
  叠加示例。向后兼容：仅 `plugin` 的旧接线仍合法（方舟 anthropic 线缺省语义不变）。
- 测试：`plugin-provider-volcengine-ark.test.ts` 17 用例（解析 fail-loud / 方言映射 /
  显式降档与去重告警 / 三家族预设端到端 / api 叠加双线与守卫 / 空家族回落 /
  defaultApi 注册声明）；deepseek 双分支端到端用例；config-apply 探测用例
  （defaultApi 回落 → degraded、未声明 fail-loud）；路由用例改叠加语义；
  全量 6316 passed / 9 skipped，lint、五包 build、arch/check-sync 绿。
- 已知限制：thinking 块（含 signature）多轮回传未做（方舟现容忍，与 anthropic 既有
  遗留同项，单独立项）；doubao 家族未探针不预设（`options.families` 可扩）。

---

## v0.137.0 (2026-12-02)

### chore(release): open v0.137 minor — archive v0.136 segment

- **Minor bump 0.136.37 → 0.137.0**（五包 lockstep：octopi-agent 与
  @octopi-agent/{core,engine,gateway,webui}）。
- **v0.136 段归档**：33 条（2026-11-27 – 2026-12-02）原文迁至
  [`changelog/v0.136.md`](./changelog/v0.136.md)；索引表 v0.136 行由
  `this file (current)` 改指向归档文件，v0.137 接任 current。
- 本条目即新 minor 段首条；后续条目按 Changelog Discipline 顶部前置。

---

## Index


| Segment | Location |
|---------|----------|
| v0.137 | this file (current) |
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
