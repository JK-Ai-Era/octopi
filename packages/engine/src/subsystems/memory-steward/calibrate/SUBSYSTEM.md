# Memory Steward Calibrate

本子系统**不提取内容**，只维护召回相关性门控的校准与计量（OP-RECALL-1 P3，规格
`arch/recall-relevance-gate.md` §3.1/§3.3）：

1. **陈旧判定 → 重算**：`memoryStore.calibrationStaleStatus()`（换签名 / 题库 /
   分位 / 语料 ≥1.5× / 超 14 天）为真时调 `computeRecallFloor()` 重测地板。惰性
   触发（检索路径）已覆盖活跃部署；本批任务是空闲部署的兜底，兼作失败后的重试面
   （不受检索侧 10 分钟退避限制）。
2. **遥测汇总**：`recallTelemetryStats()` 报近 7 天 `near_miss` / `anchor_bypass`
   计数与 top-1 余弦分布桶——只读汇总，不写命题层。

无校准能力的 store（InMemory 等）静默跳过，不算失败。signal.channel 仅 event，
不注入主会话。
