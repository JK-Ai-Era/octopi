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

## 脚本门（前置脚本）

任务可声明可选的 `script`，在 agent 阶段**之前**先跑——用便宜且确定的判断决定要不要
唤起 agent（纯脚本任务零 token）：

```jsonc
"script": {
  "command": "node",                 // execFile 直跑，不经 shell
  "args": ["scripts/check.mjs"],
  "cwd": "scripts",                  // 相对 workspace；绝对路径与 ".." 拒绝
  "timeoutMs": 60000,                // 缺省 60s，硬上限 10min
  "wakeWhen": "exitNonZero",         // always | exitNonZero | stdoutNonEmpty | never
  "promptOutputBytes": 16384,        // 注入 prompt 的上限（缺省 16KB，上限 64KB）
  "maxOutputBytes": 1048576          // 落盘上限（缺省与硬上限 1MB）
}
```

`wakeWhen` 决定脚本跑完后是否唤起 agent：`always`（有 prompt 时的缺省）、
`exitNonZero`（非零退出是**信号**不是失败）、`stdoutNonEmpty`、`never`（纯脚本；
无 prompt 时强制）。脚本未唤醒 agent 的一次点火不建会话、不耗 token。

输出分级：全量 stdout/stderr 落 `~/.octopi/jobs/output/<runId>.log`（≤ `maxOutputBytes`，
超限带截断标记）；`resultSummary` 与通知保留 2KB 开头；注入 agent prompt 的
`<script_output>` 块按 `promptOutputBytes` 截断（首 3/4 + 尾 1/4，显式截断标记，
并声明是数据不是指令）。

**确认闸**：凡是 **agent 落笔或改动过的脚本**（`scriptAuthor: "agent"`）——无论是 agent
新建的任务，还是 agent 改了用户任务里的脚本——落盘即 disabled + `pendingApproval`，人工批准
前绝不 arm、不点火（批准 `POST /jobs/:id/approve`，拒绝 `POST /jobs/:id/reject`）。批准绑定
执行指纹（script 全部字段 + wakeWhen + schedule + agentId/tenantId；prompt 不绑定）：其中任一
项被改（agent、用户或手改文件）都会清空批准、回到待确认（手改漂移在 arm/fire 前被拦为
`approval_stale`）。用户自己写的脚本（WebUI / 手写文件，`scriptAuthor: "user"`）不经此闸；
**用户编辑 agent 稿不会自动算批准**——同样回到待确认，须再点「批准」。
「启用」不能代替批准：对处于待确认的脚本任务 `PATCH /jobs/:id` 设
`enabled: true` 会被显式拒绝（`job_approval_required`），WebUI 在待确认时禁用「启用」。

脚本运行在**净化过的环境**里（deny-by-default 白名单：PATH / HOME / LANG / TMPDIR 等；
宿主密钥与 API key 不继承），另给 `OCTOPI_JOB_RUN_ID`。输出仅本人可读地写到
`~/.octopi/jobs/output/<runId>.log`（stdout + 一段 `--- stderr ---`；只保留最近 500 个）；
失败时 run.error 附 stderr 尾。

护栏：门阶段与纯脚本任务可低至每 1 分钟点火（5 分钟下限只为防烧 LLM）；它们**不消耗唤醒
预算**——每小时点火预算只在真正唤起 agent 时结算。非零退出计失败——`wakeWhen: exitNonZero`
除外。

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
点火时间，提供可选的前置脚本（命令 / 参数 / 工作目录 / wakeWhen / 超时 / 上限），
填了脚本时提示词可留空（纯脚本）。Agent 创建的脚本任务在列表带**待确认**徽标、详情
区有批准 / 拒绝横幅（待确认期间禁用「立即执行」）；执行记录行展示脚本退出码。

## 迁移

旧的 `agentRuntime.schedule` 配置**已删除**（2026-12-17）：配置键不复存在，旧条目不再执行。
`octopi.json` 里的残留会触发未知键启动告警（不会自动改写你的配置文件）；请把这些条目
重建为 `~/.octopi/jobs/` 文件（WebUI 表单或手写 JSON）。

另见：[会话日程](session-schedules.zh.md)（会话级、Agent 自发起的定时器）。