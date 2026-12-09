# Cognition Steward Consolidate

巩固批：legacy 候选保守 keep_split → merge_llm_adjudication（kind≠ / embedding_band 候选 LLM 裁决 merge/keep_split/drop，≤10/批）→ 衰减 → 晋升 → GC。

LLM 仅用于合并裁决（`chatForCompleteOutput` 完整性语义，失败 fail-loud）；Memory 只读（命题摘要为裁决输入）；不写 Memory/Wisdom。
未实现步骤见 handler SKIPPED_STEPS（causal_candidate 转正 / counter_evidence / Wisdom 信号 / anchor:missing GC 全链）。anchor:missing **保守子集已落地**（applyDecay：支撑命题行全部消亡的幽灵节点 GC + 部分悬空清洗 memory_ids；软删支撑算存活）；规格全链的「源卸载 → Memory anchors 标 missing → 概念随锚死」anchors 标记写入侧未实现，完成度声明从实保留 skip。
本文仅作认知指令占位（think.implementation=code）。
