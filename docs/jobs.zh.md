# 定时任务（Jobs）

Job 是主 Agent 的**配置级周期任务**：按 cron 或周期触发，无人值守执行一段提示词——
每次点火是一个独立 Run。它与 `timer_*` / `schedule_*`（会话级、Agent 自发起）分工不同：
Job 在配置里、跨会话存续，在 WebUI 管理。

## 数据模型

```text
~/.octopi/
  jobs/job-<id>.json   # 明真源（一任务一文件，人可手改）
  jobs.db              # 运行投影（job_runs + 已读态；唯一写者 JobService）
```

任务文件含 `name`、`enabled`、`agentId`、`model`（`"inherit"` 或模型 id）、
`schedule`（`{"cron": "0 9 * * *"}` 或 `{"every": "30m"}`）、`session` 略、
`prompt`、`notify`、`catchUp`、`onOverlap` 与 `createdBy` 溯源。文件写入走临时文件
+ rename 原子落盘 + hash 乐观锁；重写时保留手写未知键。

**排程护栏**：最小点火间隔 5 分钟（`* * * * *` 显式报错拒绝），另有每小时点火预算。
非法任务文件在 WebUI 式展示并跳过——绝不静默"修好"。

**会话策略**：

- `ephemeral` —— 每次执行新会话，跑完自动归档（执行会话不出现在工作台历史列表）。
- `fixed` —— 固定会话；每次**成功**执行后自动压缩（失败保留现场供排查）。若下次
  点火时上次压缩尚未落定，直接开跑不等待。

## 执行语义

点火**先记账再 dispatch**（at-most-once）。上次 Run 未结束又到点时，本次记 `skipped`
（`onOverlap: skip`）。`runNow`（WebUI 钮 / REST / 具）立即 ack、后台结算——
结果落 `job_runs`。连续失败 N 次（默认 3）任务自动暂停并留下显式标记。

定时 Run 是**无人值守**回合：`ask_user` fail-loud 拒答、确认闸 fail-fast——没有人在
看，任何"等人"路径都是死锁。

## 结果通知

每次执行完成即是一条通知（由 `job_runs` 派生，无第二真相源），出现在 WebUI 通知
铃铛。任务可另选 IM 渠道推送结果（`brief` 简报或 `full` 全文）。推送失败重试一次，
仍失败记 `notifyError` 到执行记录——绝不连坐 Run 本身。渠道选择器自动枚举已注册
渠道（含插件渠道）。

## Agent 具

Agent 可管理自己的任务：`job_list`、`job_get`、`job_create`、`job_update`、
`job_run_now`。创建限自（`createdBy: "agent:<id>"` 溯源），跨 agent 管理拒绝。
`tools.allow/ask/deny` 略照常生效。

## WebUI

顶栏**「定时任务」**页：列表展示节奏、下次点火与上次状态；详情区含执行历史（折叠
展开看每次执行的完整会话回放）与「立即执行」。表单实时校验 cron 并预览未来 3 次
点火时间。

## 迁移

旧的 `agentRuntime.schedule` 配置**已删除**（2026-12-17）：配置键不复存在，旧条目不再执行。
`octopi.json` 里的残留会触发未知键启动告警（不会自动改写你的配置文件）；请把这些条目
重建为 `~/.octopi/jobs/` 文件（WebUI 表单或手写 JSON）。

另见：[会话日程](session-schedules.zh.md)（会话级、Agent 自发起的定时器）。