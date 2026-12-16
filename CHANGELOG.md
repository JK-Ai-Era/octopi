# Changelog

Entries of the **current minor** only; every completed minor segment is archived under
[`changelog/`](./changelog/) (see the index at the end). New entries are prepended at the top
of the entry section — write rules live in `AGENTS.md` → Changelog Discipline.

---

## v0.155.0 (2026-12-17)

### Changed (BREAKING)

- **旧 `agentRuntime.schedule` 兼容层删净**（大哥拍板「可删」，废弃路径收口）：
  schema `agentRuntime.schedule` 键与 gateway 兼容加载分支（只读执行 + 启动告警）
  全部删除——**旧配置不再执行**。存量 `octopi.json` 残留走配置未知键政策（启动
  告警不阻断，不自动改写用户文件），任务请在 WebUI「定时任务」重建为
  `~/.octopi/jobs/` 文件。`ScheduleSource` 组件本体保留（公开导出的通用
  TriggerSource），仅移除配置驱动的挂载入口。文档同步：`arch/jobs.md` §2.4、
  `docs/jobs.md`/`docs/jobs.zh.md` Migration 段（中英同改）。

---

## v0.154.0 (2026-12-17)

### Changed (BREAKING)

- **过渡兼容删净**（大哥拍板「不留过渡兼容，别给后续开发留坑」）：`JobNotifySpec`
  收敛为 `{ instances?: string[]; template }` 唯一形状——旧 `{channel,target}`、单数
  `instance`、`none` 魔法值一律**校验层显式拒**（`notify.* is removed`，历史任务文件
  请迁移为 instances；存量已迁一次）。`isLegacyNotify`/`resolveJobNotifyRoute`
  （单数兼容面）删除；任务通知**一律走 `sendViaEndpoint` 单源发送链**（直发 adapter
  旁路删除——过护栏+租户闸+出站记录，历史「发送历史静默缺行」缺口随删净关闭）；
  WebUI `notifyLegacy` 往返面与 legacy 提示删除；`job_create`/`job_update` 工具
  schema 不再声明 notify 参数（人类绑定闸：agent 不得代选通知端点）。

### Added

- **jobs create 归属显式入参**（multi-tenancy §3 写入面落地）：`tenantId`/`ownerUserId`
  创建即写入任务文件（此前 registry.create 丢弃归属恒容缺 default）——REST
  `JobInputDto` 显式传、agent 工具 = actor 归属随桥传入（gateway 按
  `AgentDefinition.tenantId` 填充，agent 不可寻 fail-loud）、WebUI 宿主面 = DEFAULT
  （宿主资产语义）。**归属创建即定不可改**（update/工具面与 UPDATABLE_FIELDS 对称）。

### Fixed

- 删除端点的引用检查改为 `notify.instances` 匹配（review H1：旧键检查失效曾让
  `endpoint_in_use` 静默放行）；Jobs 详情页按 instances 渲染通知（review M3：唯一
  形状任务恒显示「不通知」的回归）；`notify` 非对象输入 fail-loud（review L3）；
  错误码映射删 `notify_target_missing` 残留；DTO/WebUI 删净 legacy 字段与魔法值。
- 评审 del-1636104b（2H/6M/4L）全处置；登记缺口：`sendJobNotification` gateway 全链
  测试未覆盖、`ownerUserId` 无 agent 侧取源（AgentDefinition 仅 tenantId）。

---

## v0.153.1 (2026-12-17)

### Fixed

- **发送租户闸**（OP-MSG-1 残留收口，大哥拍板「补上」；`arch/multi-tenancy.md` §9）：
  `sendViaEndpoint` 发送点执法「调用方租户 == 渠道租户锚」——凭证纪律「租户只引
  自己的」落到出站链。归属口径：工具发送=会话归属、job 通知=任务归属（ownership
  单源容缺 default）、test=调用方纪律豁免（唯一入口在宿主认证闸内）；归属不可判
  **fail-closed 拒发**，且缺失（`sender_tenant_unknown`）与读取失败
  （`sender_tenant_unavailable`）分账（review M3）。闸前移至端点状态/限速检查前
  （review L1：跨租户调用不得借错误差异探测端点状态、不耗限速计数）；对外错误
  脱敏（review L2：租户 id/渠道名只进 daemon 日志不进错误文本）；新错误码归入
  job 通知「护栏类不重试」（review L3）。
- `channelTenant()` 单源锚查询（review L6；「有锚才写」账面语义显式分离）。

### Notes

- 已知窗口/例外（`open-problems.md` OP-MSG-1 残留）：job 归属写入面后置（`jobs
  create` 归属显式入参未落地，job 归属暂恒 default）；legacy `{channel,target}`
  旧形状任务通知不经出站链/闸（迁移过渡形态既有 give-up）。
- 测试：发送租户闸钉组 6 条（跨租户拒发零出站记录/同租户放行/fail-closed 分支
  全钉/test 双语义豁免/await 挂起无泄漏/工具入参无法伪造 kind）+ 双 DEFAULT 常量
  漂移哨兵；setup await 化消除播种时序脆弱（review M4）。

---

## v0.153.0 (2026-12-17)

### Added

- **批 C `resume-origin` 回复路由**（`arch/outbound-messaging.md` §5；大哥 2026-12-17
  重开 v2 提前实施）：端点 `replyPolicy="resume-origin"` 全量生效——沿 messageRef
  唤醒**源头会话**续跑（`sentBySessionId`，不是回复到达时的"当前"会话），
  **会话自己的 agent 续跑不换脑**（`overrideAgentId` 贯通 dispatch/插件裁决/广播/
  晚到回复全部消费点，review M1）。内容锚点行与 trigger 同源（`replyDispatchPayload`
  共享，平行值对称）；ReplyLog 新 `resumed` 去向 + `resumeSessionId`。
- **resume-origin fail-closed 三显式去向**：源头会话/agent 不可寻 →
  `no-origin-session`（不复活空会话）；会话加载失败 → `origin-load-failed`
  （review L1：不冒充"不存在"）；会话租户 ≠ 渠道租户 → `tenant-mismatch`
  （review M3：与 `read_replies` 租户收口同口径的跨租户注入闸）。
- WebUI：回复策略下拉三值（"回到发起会话续跑"）+ 收件箱 `resumed` 词条与
  machine reason 直显（review L7：未续跑原因不再吞成"收件箱"）。

### Fixed

- 压制序对 resume-origin 同样生效：L1 认领优先、late-reply/await-degraded 强制
  inbox 覆盖策略、target-only 身份闸（含群聊 conversationId==target 护栏）；
  `acceptReplyFrom:"anyone"` 显式放行（有钉）。
- `EndpointReplyPolicy` 联合单源（types.ts 定义 + reply-router re-export + gateway
  引用，review L3）；endpoint-summary/SDK 保持刻意镜像边界。
- 测试真锁（review M2/M6）：`handleInboundMessage` 全链接线钉（fake runtime 断言
  Trigger 走源头会话 + 源头 agent）、`resolveSessionAgent` 三分支钉、租户闸集成钉、
  群聊护栏钉。

### Notes

- give-ups（§8 新增）：resume 多轮续跑不绑定对话（后续无锚点消息仍走对话默认会话，
  待拍板）；发送侧跨租户缺口（`sendViaEndpoint` 无端点-会话租户闸，批 A 既有，
  `open-problems.md` OP-MSG-1 残留）；附件跨会话可读性（trigger 同病）；历史
  reason `policy-not-implemented` 只写值残留（读侧透传）。

---

## v0.152.0 (2026-12-17)

### Added

- **批 B-3 await 时序**（`arch/outbound-messaging.md` §4）：`send_message` 加
  `awaitReply`/`timeout`（严格闸：布尔/正有限数/≤1h fail-loud、timeout 依赖
  awaitReply；缺省 5min 单源常量）——工具调用挂起到答案进**工具结果槽**；
  超时 `reply: null` + 显式标注（绝不假完成）。
- **PendingQuestionStore 等待面**：`waitFor`（answered/timeout/released 三态，
  计时器 unref、超时翻转状态不留尸体）+ `attachMessageRef`（先占单飞后发送、
  ref 回填）+ `byMessageRef`（任意状态查询）+ 终态裁剪（48h）+ 入参防御。
- **降级承诺兑现**（`converted_to_inbox` 标签 → 机制）：通道忙/单飞冲突降级的
  消息落账 `awaitDegraded`，其**引用回复强制进 inbox**（路由层压制端点策略——
  trigger 不得起新 run）；问题已 settled 的后续引用回复落 `late-reply` 强制
  inbox（§4「后续回复全进收件箱」兑现）。
- **单源主权判定 `isSovereignActive`**：入站 L2 与 await 通道忙共用同一会话
  历史事实源（`conversationSessions` 定位映射 + 归一化键）。
- await 引导语「（引用回复此条即可 / quote-reply this message）」（已含不重复；
  模型原文留痕 `requestedContent` 审计字段）。

### Fixed

- **已送达但记账失败不再诱导重发**（review M3）：`DeliveredUnaccountedError`
  结构化（delivered 事实随错误走）——有 ref 继续挂起、结果带
  `delivered_but_unaccounted`；无 ref 撤挂起但如实报已送达。
- **L3 占位窗口不认领**（review M1）：messageRef 未挂（问题未发出）的挂起
  不得被答非所问地认领。
- 发送硬预算（review M4）：adapter.send 悬挂不永久占单飞（30s 预算，timeout
  语义 = 等回复时长，发送后起算）。
- 忙判定与 L2 双事实源合一（review H1）：删 inboundActivity（答案认领不再把
  对话标忙、长 run 后不再假空闲）；对话键归一（review L1）。
- `waitFor` 入参防御（review L4：Infinity/NaN 不再被 setTimeout 静默钳制）；
  degraded 收紧为联合类型（review L5）。

---

## v0.151.0 (2026-12-16)

### Added

- **批 B-2 回复路由与收件箱**（`arch/outbound-messaging.md` §3/§5）：
  - **三层裁决 `reply-router`**：L1 锚点认领（pending question 先于端点策略）>
    端点策略（inbox/trigger；resume-origin 显式拒）> L2 主权透传 >
    L3 唯一挂起 auto-attributed。**显式锚点失配 = unlinked 进收件箱可见**——
    不落 L2 透传、不落 L3 认领（review H1）；**身份口径（acceptReplyFrom，
    缺省 target-only）对认领面同样生效**（review H2）。
  - **ReplyLog**（`notifications/replies.jsonl`，0600/目录 0700）：回复全量去向
    留痕（claimed/triggered/inbox）+ `unlinked` 可见性面；`toReplyLogView`
    脱敏单源映射（工具面/管理面同形状）；损坏行错误只报行号（review M1）；
    并列排序后落账优先；租户读闸（`tenantGateAllows` 同源，review H3）。
  - **PendingQuestionStore**（单飞约束 + first-wins 认领；批 B-3 await 时序消费）。
  - **`read_replies` 工具**：按 messageRef/端点拉取收件箱（默认只列未消费面；
    includeConsumed 看全量）；入参严格闸；errors 随行上浮；按调用会话租户收口。
  - **管理面收件箱**：`GET /notifications/replies`（未认证 redactContent：
    正文/展示名不出）+ `OctopiClient.listNotificationReplies` + WebUI
    `ReplyInboxPanel`（加载态不假空、错误上浮）。
  - gateway `applyReplyRouting`：replyPolicy/acceptReplyFrom 消费 + trigger
    新会话（`${sessionKey}:reply:*`）+ 内容锚点行（确定性事实：原消息摘录+
    任务锚「来自任务 Y」）+ `metadata.reply` 结构化留痕；收尾归因（晚到回复/
    标题/发送裁决/合成终态）统一走新会话键。

### Fixed

- trigger 去向延迟落账（review M5）：dispatch 结果已知才记账——失败如实
  `inbox/trigger-failed`，不假记 `triggered`。
- claim 的 replyRef 与落账 ref 同源（review M3：挂起答案可回查留痕记录）。
- L3/端点缺失场景的归因不再恒记 non-target（review M4：按问题归属对话判）。
- 主权判定 fail-safe（review M9）：会话**加载失败**按有主权处理（不误推进 L3
  认领）；「会话不存在」是另一态（无主权）。
- `extraMetadata` 收窄为 `reply` 一族（review L4：跨层契约不给覆盖核心键的能力）；
  `PluginChannelAdapterLike` 等 SPI 声明同步；`limit` 查询参数透传（review L1）；
  `includeConsumed` 布尔严格闸（review L3）。

### Give-ups (arch/outbound-messaging.md §8)

- 挂起问题存储为 gateway 进程内存态：重启丢挂起/跨进程不共享（B-3 超时兜底）。

---

## v0.150.1 (2026-12-16)

### Added

- **批 B-1 回复关联**（`arch/outbound-messaging.md` §2）：回复锚点两族 SPI
  （`ChannelMessage.replyTo { messageId?, quotedText? }` + 出站对偶回执
  `ChannelSendReceipt.providerMessageId`）+ **两级匹配关联器**
  `reply-correlator.ts`（message-id 直连 > quoted-text 包含匹配 > 会话时间窗
  兜底 > unlinked；显式锚点失配/歧义**绝不**落兜底——宁可 unlinked 可见，不
  启发式错路由）。
- 三渠道锚点提取：feishu（reply message_id 一等 `replyTo` + `SendResult.messageId`
  回执）；weixin（`ref_msg.svr_id`/`message_item.msg_id` → messageId——协议原文
  证实收发均可锚、优于原「无原生 id」假设，quotedText 降为兜底；`sendmessage`
  响应 `message_id` 回执；uint64 id（>2^53）引号化保真解析 `parseJsonPreservingIds`，
  字符串边界感知、畸形 JSON 如实 fail）；email（sendMail 回执 messageId + 解析
  提取 `In-Reply-To`）。
- gateway 出站记录填充 `providerMessageId`（sendViaEndpoint 回执捕获；trim 后
  落盘，纯空白视为无回执）。
- Message-ID 尖括号归一收敛关联器比较点单源（mailparser/nodemailer 括号形态
  与裸 id 同域）。

### Fixed

- 关联器时间窗契约：`ctx.at` 须与 `sentAt` 同时钟（gateway 本地时刻）；id 直连
  不受时间窗限制（id 唯一性即确定性）。
- SPI 契约声明同步（review M2）：`PluginChannelAdapterLike.send`、feishu
  `.d.mts`、plugin-ecosystem 导出面；`docs/plugin-system.md` + `.zh.md` 补
  回复锚点契约（中英同 commit）。
- weixin `ref_msg` id 提取对空串/0 缺省占位正确回落 `message_item.msg_id`
  （review M3）。

### Give-ups (arch/outbound-messaging.md §8)

- 普通会话回复不进出站记录（引用对话回复 L1 无锚、如实 unlinked；L2 主权会话覆盖）。
- weixin 引用片段（`partial_text`）不重建；平铺 text 形状为社区来源仅进兜底。

---

## v0.150.0 (2026-12-16)

### Added

- **`send_message` 通用发送工具**（`arch/outbound-messaging.md` 批 A 发送面）：
  agent 指定通知端点向人发消息（配对 = 发送授权，只发已配对端点）；返回不透明
  `messageRef`（`msg-*`，不回 target 等 PII）。run 侧工具定义 + `message_tool_call` /
  `messageToolResult` 跨通道配对（与 `job_*` 同构）+ gateway 执行器接线。
- **单源发送链 `sendViaEndpoint`**：端点护栏（enabled/配对/限速）→ adapter 发送 →
  限速记账 → 出站记录。jobs 通知 / `send_message` / 测试发送共用一条链，无第二真相源。
- **OutboundLog 出站记录**（`~/.octopi/notifications/outbound.jsonl`，0600）：
  messageRef 锚点（回复关联批 B 用）+ 发送历史（时间/端点/结果/错误，target 脱敏）。
  **配对码消息绝不进记录**（明文码不落盘红线）。
- **端点 `replyPolicy`/`acceptReplyFrom` 字段**（批 A 落存储/校验/投影/表单，批 B 消费）：
  `inbox|trigger`（`resume-origin` 显式拒——v2 后置 not_implemented，不静默回落）/
  `target-only|anyone`；WebUI 端点编辑表单两下拉 + 「批 B 生效」提示。

### Fixed

- jobs 通知 legacy `{channel,target}` 路径语义收准：直发 adapter（过渡只读兼容），
  缺口已显式登记 `arch/outbound-messaging.md` §8 give-ups（不静默）。
- 护栏类错误（端点不可发/限速/渠道缺失）不再进重试环（重试不改变结果）。

### Changed

- 测试发送改走单源发送链（同护栏同记账同出站记录；allowUnpaired 保持配对前后均可用）。
- 发送/记账失败语义分明：已送达后的记账失败报 `outbound_log_append_failed` /
  `rate_record_failed`（明示 message WAS delivered），绝不回写 failed 掩盖送达、
  不因记账失败重发造成用户重复收信。

---

## v0.149.1 (2026-12-16)

### Added

- **schema 驱动通用配置表单**（`arch/plugins-distribution.md` §3 schema 三消费①）：
  `SchemaForm` 渲染器按 manifest `configSchema` 渲染平铺标量/enum/多行列表/嵌套
  JSON 子编辑框；「高级（JSON）」双向定格切换（解析失败阻止切换并报错，不丢
  用户编辑）；集成页 generic 编辑分支接入，无 schema 贡献恒 JSON 降级。
- **写路径 schema 校验**（三消费②）：渠道实例 create/update 挂
  `validateChannelOptions`（Ajv fail-loud），投影下发 `configSchema`/`secretOptions`
  作表单数据源。
- **两层校验语义**：`validatePluginConfig` 增加 partial 面（`configSchemaDescribesChannelOptions`
  按贡献面裁决）——channel 贡献的 schema 住实例级 `channels[].options`（required
  生效），插件级 `plugins.entries.<id>.config` 可部分提供；provider/tool 贡献 full。

### Fixed

- **feishu 加载失败事故**：configSchema 的 `required:['appId']`（实例级语义）曾
  在插件级空配置上炸加载——required 归实例级校验，插件级走 partial。
- **secretOptions 明文泄漏**（review H1）：投影对声明键打码（RedactedSecret 视图，
  明文不进浏览器）；密码框永不回显现值（「留空保持」）；提交占位经
  `resolveEchoPlaceholders` 恢复现值，占位绝不落盘成真配置。
- **SchemaForm 多行/JSON 字段不可增量输入**（review H2/H3）：textarea 改草稿态，
  末尾换行/JSON 中间态不再被规范化回弹吞字。
- 编辑模态关闭即清 schema 表单草稿（review M4，#20 同源红线）；
  `additionalProperties:false` 空 properties schema 不再被空壳早退绕过（review M5）；
  混合贡献（channels+providers）校验保守取 full（review M6）；
  `__proto__` 等危险键过滤防原型污染（review L2）。

### Changed

- **schema.default 语义**：仅作表单提示（placeholder），不填充不提交——显示与
  提交一致，运行时缺省以插件实现为准。
- 两层配置语义措辞收准：引擎不做插件级/实例级隐式合并，优先级由插件自决
  （review M1）。

### Added

- **插件两轨道制**（拍板 2026-12-15，权威规格 `arch/plugins-distribution.md`）：
  factory（`plugins/<id>/` 随引擎分发，判据=产品承诺+SPI 锁步）与 deployed
  （examples/ 或安装进 `OCTOPI_HOME/plugins`，install/sync 更新 + doctor 体检）；
  部署插件标准配置面 = manifest `configSchema` 驱动通用表单（后续分期）。
- **同 id 裁决**（§4）：factory 与部署副本同 id 时 factory 胜出，部署副本拒绝
  注册并告警可退役（原「双双杀」只保留给部署副本互相撞 id，防冒名顶替）；
  `PluginLoaderConfig.factoryRoot` 为判定单源（可注入）。

### Changed

- **weixin / feishu 转正出厂**：源迁 `plugins/weixin`、`plugins/feishu`，
  随引擎构建分发、与引擎锁步更新（原 examples/plugins 手动部署副本无声漂移
  三周的事故根治）。weixin 零依赖直拷；feishu 的 `@larksuiteoapi/node-sdk`
  构建期 esbuild bundle 内联（41MB node_modules 不进 dist）。
- `copy-engine-assets`：factory 插件拷贝跳过 `node_modules/`；声明了
  runtime dependencies 的插件自动 bundle entry（「依赖零或构建期打包」门槛）。

## v0.148.8 (2026-12-15)

### Added

- **新建渠道实例放开 weixin/feishu**：类型下拉可选（原「暂只支持手动编辑
  配置文件」禁用态移除）；weixin 零配置创建（只需实例名，凭据随「扫码配对」
  落库），feishu 最简表单（App ID + App Secret，secret 只进凭证库）；email
  向导不变。
- **端点 target「从最近会话选择」**：weixin adapter 入站消息采集最近会话
  （状态文件环形 20 条，随 cursor save 落盘、重登保留）；SPI 新增可选
  `ChannelAdapter.listConversations?()` + `ChannelConversation`（SDK
  type-only 单源镜像）；`GET /channels/instances/:name/conversations`
  管理面只读（无 SPI 渠道返回空列表，UI 回落手动填写）；端点表单下拉选择
  即填 target，placeholder 给出格式（email=收件地址；weixin=conversationId）。

### Changed

- **「配对」词条按语义拆分**（zh/en/jobs 全对齐）：渠道实例的扫码登录统一叫
  「扫码配对」；端点的配对码流统一叫「发送授权」（发授权码/确认授权/待授权），
  杜绝两个「配对」撞名误导。

### Fixed

- Review 修正（del-8263b632，1 high + 3 medium + 4 low 全处置）：微信 token
  过期重登会清空 `recent_conversations`（服务端配对响应无该字段被误当清空
  授权）——改为缺字段沿用内存现状，历史会话不因重登蒸发（+重登保留钉）；
  `GET /channels/instances/:name/conversations` 无认证裸露 conversationId
  （PII）——未认证部署 503 拒绝（对齐端点读面 PII 口径）；最近会话查询失败
  与「无数据」不再混淆（失败提示上浮，手动填写照常）；SDK 契约漂移 fail-loud
  （缺 `data.conversations` 抛错不装空）；feishu 校验改用实例域错误文案
  （不再误报「端点名/渠道/目标必填」）；weixin 创建提示补「重启服务后」；
  jobs `notifyEmpty` 英文补同步；+3 组回归钉（重登保留/feishu 分支/失败态）。

## v0.148.7 (2026-12-15)

### Added

- **weixin 渠道多实例化**（拍板 2026-12-15）：每个微信 bot 一个渠道实例
  （`channels/weixin-*.json`）——状态文件按实例名派生、轮询/配对独立；旧单实例
  状态文件自动收养（`migrateSingleInstanceState`，幂等）。
- **渠道实例配对面**：SPI `ChannelAdapter.pair?()`（可选）+ `POST
  /channels/instances/:name/pair`（写类闸）——WebUI「配对」按钮直达主进程活实例
  本地渲染 QR（扫码目标不出外）；`pairable` 能力标记随渠道状态投影透出。
  `weixin_pair` 工具的跨进程「no live instance」病就此消解（配对=管理面操作）。

### Changed

- **weixin_pair 工具降级为 `weixin_status`**（状态查询，`host-read`）：读持久化
  状态+凭证库报告配对状态与 WebUI 配对指引——工具不再驱动配对（跨进程无实例可取
  是常态，不是错误）。
- **修复：weixin vault token 撞 key**——多实例共享 secrets namespace 时第二个
  bot 配对会覆盖第一个的 `bot_token`；现按 `bot_token.<channelName>` 分 key，
  旧共享 key 由 `weixin` 实例收养迁移（+双 bot 隔离回归钉）。
- `getChannelStatuses` / 渠道实例投影 / SDK DTO 增加 `pairable`（SPI pair() 探测）；
  `channel_not_pairable` 映射 400。

### Fixed

- Review 修正（del-e4c72e0b，2 major + 缺口）：旧单实例态迁移归属只认 `weixin`
  实例（防 weixin-2 偷走旧配对）；`weixin_status` 的 `instance` 入参按实例名约束
  校验（封路径穿越）；配对态判定与 adapter 同源（token + baseurl 信任域）、vault
  不可读如实报 `unknown`（不装 not_paired）、尊重自定义 statePath、legacy 待迁移
  只读提示；+7 组回归钉（迁移归属/穿越/判据/自定义路径/legacy vault 收养/
  factory 派生/gateway 配对 API 404-400-穿透）。

### Added

- **email_reply 线程归并字段**：`fetchMessage` 返回 `messageId` / `references`
  （References 头按 mailparser 归一化语义逐元素拆分，类型声明同步）——回复邮件
  串线 In-Reply-To/References 头 + 原引用链保留，多引用不并成整串（+回归钉）。
- **渠道实例编辑按钮 + 三形态编辑表单**（拍板 2026-12-15）：集成中心实例详情头「编辑」
  ——email 实例=向导字段回显（含白名单/IMAP 段，补 QQ 邮箱收信配置场景）；builtin
  实例=网络面（host/port/path/corsOrigins）+ API 密钥（`${…}` 引用原样存 / 明文入
  凭证库）；其余插件=options JSON + 可选密钥。密钥留空=不改动。

### Changed

- **builtin 控制台渠道护栏**：`http`（type 形）实例不可删除、不可创建通知端点
  （删除=监听鉴权静默降级而非断连，不给这条路径）；判据单源
  `channels/types.isBuiltinChannel`，删除面（config-apply）与端点面
  （EndpointService create/update 改 channel）同护栏，WebUI 按钮不渲染并明示原因。
  渠道实例投影新增 `builtin` 标记与网络面回显字段（SDK DTO 同步）。
- 渠道实例网络面更新校验 fail-loud（端口 1-65535、path 以 / 开头、corsOrigins
  字符串数组）；插件实例传网络字段显式拒绝（不静默忽略）。

## v0.148.5 (2026-12-15)

### Changed

- **渠道配置全迁出（拍板：不留兼容层）**：`octopi.json` `channels[]` 退役——schema 删键、
  装配/邮件工具/管理面删 legacy 读路径，`~/.octopi/channels/` 成为唯一真源。启动发现
  残留响亮告警（指引迁移，不读取不生效）；配置写回把 `channels` 当未知键 fail-loud
  （防老键回流）。行为变化：legacy 条目不再占名、不进管理视图。
- **`octopi migrate channels`**（一次性显式迁移，可重跑）：逐条迁入 channels/ 文件
  （含内置 `http` 渠道），明文 apiKey 自动入凭证库 `channel-<name>`（vault 先行+失败
  回滚零残留）并存 `${cred:…}` 引用；全部成功才从 octopi.json 删键（.bak 备份）；
  坏条目逐条 FAILED、残留保留可修复重跑；`--dry-run` 只报告。
- store 形态扩展：`type|plugin` 恰好其一（对称 ChannelConfigSchema）+ 顶层网络字段
  （port/host/path/corsOrigins），内置 http 渠道由此入 store；`resolveListenPort`
  （serve stop 等早路径）的 http 端口源同步换轨 channels/。
- 迁移命令装载 `~/.octopi/.env`（loadOctopiEnvFile 时机约束）：vault 主密钥
  （`OCTOPI_CREDENTIALS_KEY[_FILE]`）经 .env 部署时 CLI 迁移才能解开凭证库——
  实测发现的缺口，+回归钉。

## v0.148.4 (2026-12-15)

### Fixed

- 批次独立 review（del-c6a6771b，3H/4M/4L）全 11 条处置：
  - **H1 密钥红线可绕**：`${VAR:-default}` 默认值明文可落文件 → 引用形态白名单收紧为
    精确 `${cred:NAME}` / `${VAR}`（默认值形态/非法形态一律拒，含 API 与手改双通道）。
  - **H2 坏源静默**：工具路径丢弃 badPaths/损坏 legacy → 全量上浮（`email_accounts` 带
    `badPaths` 字段、解析错误带坏源清单、legacy 损坏与 ENOENT 区分）；坏账号不连坐。
  - **H3 展开静默**：`${VAR}` 缺失不再静默空串/字面量——缺失 fail-loud，展开值进打码
    注册表；残留 `${...}` 非法形态拒。
  - **M1 刷新失效**：SMTP shim 随记录重建（闭包旧密钥不再抵消"每次刷新"）。
  - **M2 乐观锁盲区**：聚合 hash 纳入文件名与坏源行（改名/坏文件可感知）；update/delete
    传 per-file CAS；返回 hash 口径统一写后重读。
  - **M3 双实现漂移**：密钥形态键判定收敛单源（channels/types，Set∪正则取严），
    gateway/插件/文件校验三处同口径。
  - **M4 归属未贯通**：sources 映射补 ownerUserId；view 投影带归属。
  - **L1** 构造期 chmod 拒 symlink（不跟随收紧链接目标）；**L2** 有效名判定单源
    （effectiveChannelName）+ 视图单条容错（坏 legacy 名不再打崩 500）；**L3** 测试缝
    声明前移；**L4** 删死代码 resolveEmailAccount + 测试密钥改真 `${VAR}` 形态
    （原 `${ENV:...}` 从不被展开——假密钥当字面量穿测试，review 点名属实）。
- 显式后置记档：jobs/notifications 的 create 归属显式入参（现经手改文件带入）随
  registry 收编一次做（arch/channels-store.md §7 口径）。

## v0.148.3 (2026-12-15)

### Added

- 集成页向导加「收件人白名单」（批次步 5）：textarea 按行进 `options.contacts.allow`
  （容空行/首尾空白；留空不产生键，靠 180 天历史积累兜底）；hint 说明授权语义。中英文案
  同步（i18n 完整性钉）。+1 测试钉（白名单按行落 payload）。

## v0.148.2 (2026-12-15)

### Fixed

- **邮件工具跨进程修复**（批次步 4）：会话 run 的工具执行在 run-serve-child 子进程，主进程
  渠道装配的进程内注册表跨不过该边界（v0.147.8 `email_accounts` 空表根因）。工具账号来源
  换为 channels/ 文件真源（∪ octopi.json legacy，同名真源优先）+ `${ENV}/${cred:}` 凭证库
  单源展开（明文仅驻内存）；发送走自建 SMTP（即用即连 shim，健康如实报 dormant 不冒充
  running）；进程内注册表/工厂 wrapper 删净。联系人历史/限速计数/审计本走文件系统，天然
  跨进程零改动。测试改文件源注入（OCTOPI_HOME 隔离 + `${ENV}` 密钥 + 连接缝），
  weixin_pair 同病核实记档（arch/channels-store.md §8，待实测后单独立项）。

## v0.148.1 (2026-12-15)

### Added

- 归属双字段铺满三域（批次步 3）：jobs（JobDefinition）/ notifications
  （NotificationEndpoint）补 `tenantId`+`ownerUserId`（读侧容缺=default，显式带入，
  非法键拒）。判定收敛**单一实现** `activation/ownership.ts`（channels/jobs/notifications
  同源消费，域错误各自包装）；顺带收紧纯点段拒绝（`.`/`..` 会成路径形态——键正则的
  真缺口，测试钉住）。+3 三域同形钉。

## v0.148.0 (2026-12-15)

### Added

- **渠道账号资源化**（大功能批次开段；arch/channels-store.md，大哥 2026-12-15 三连拍板）：
  - `~/.octopi/channels/` 一渠道实例一文件（声明真源）：`ChannelStore` CRUD（hash 乐观锁、
    0600 先收紧后写、lstat 拒 symlink、先校验后落盘、未知键不丢）+ 双源归集
    `mergeChannelEntries`（channels/ 真源 ∪ octopi.json 只读兼容，同名真源优先+告警）。
  - **归属双字段**（对齐 multi-tenancy §3）：`tenantId`+`ownerUserId`，读侧容缺=默认归属，
    隔离语义后置 registry 收编时启用。
  - **密钥红线**：`apiKeyRef` 只许 `${cred:}/${ENV}` 引用形态，明文落文件直接拒（含手改
    塞入 → load errors 清单 fail-loud）；凭证写序 v0.147.2 语义原样迁移（新名 vault 先行
    +失败回滚零残留；换密文件先行）。
  - daemon 装配改双源读（store 密钥走 expandEnvPlaceholders+vault-ref 单源展开；
    legacy 有内容即打「只读兼容将移除」启动告警）；config-apply 渠道 CRUD 换轨
    ChannelStore（写回不再碰 octopi.json；legacy 条目管理面只读、操作 fail-loud 提示
    迁移）；API 乐观锁=双源聚合 hash（语义等价原全局锁）。
  - `docs/domains.yaml` 登记 activation/channels 模块目录。+13 测试钉
    （store 8 + 归集 1 + channel-admin 适配 4）。

### Noted

- 批次剩余（同批后续 patch）：jobs/notifications 补归属字段、跨进程修复（run-serve-child
  工具读 channels/+凭证库自建连接——email 工具空表根因）、集成页白名单字段、weixin_pair
  同病核实。

## v0.147.12 (2026-12-15)

### Added

- 邮件 P2 步 D · 发送工具面 + 第二级授权（arch/email.md §5，安全敏感面，独立 review
  del-1da03498 全 16 条处置）：
  - `email_send` / `email_reply`（线程归并 In-Reply-To/References、reply-all 逐人继承），
    适配器新增 `sendEnvelope`（完整信封，与通知 send 语义显式分离）。
  - 授权内核 `send-guard.mjs`：三模式（默认 recipients-known，账号级>全局>缺省，非法值
    fail-loud）；无条件升格优先于模式（护栏：收件人超阈/附件超限/可执行类型/限速，never
    也升格）；unattended 无审批者一律 deny fail-loud；未知模式 fail-closed。
  - 已知往来人 `contacts.mjs`：白名单（地址/@域名/裸域名，含子域）∪ 180 天历史；收信
    （email_read/email_reply）与发信成功双向积累；历史=授权依据（损坏 fail-loud、拒未来
    时间戳、哈希文件名防撞名、lstat 拒 symlink、随机后缀临时文件防并发覆盖）。
  - HITL：confirmEffect 审批预览（账号/收件人/主题/正文摘要/附件清单）；审批通道异常
    同 deny 口径记账。
  - 发送审计并轨 `audit/notifications.jsonl`（0600、lstat 拒 symlink、先收紧后写）；
    限速计数与审计**解耦**（独立计数文件，审计写失败不再让限速 fail-open）；发送成功后
    记账失败如实标注（contactHistoryError/counterError/auditError），绝不把已发出翻成 failed。
  - 附件路径闸：lstat 拒 symlink/非常规 + realpath 复核包含（防 symlink 逃逸外发）；
    context.cwd 缺失 fail-loud；参数形态严格校验（不静默丢弃）。
  - 读回面：DETAIL_ALLOWED_KEYS 补 email 事件键（含 reasons），设置页发送记录可查
    拒绝/升格理由。+24 测试钉（授权矩阵/地址簿/审计/线程回复/路径闸）。

### Noted

- 显式 give-up（review 处置注记，arch/email.md §9）：Windows ACL 不覆盖（与
  ensureStateDir 同口径）；approve_session/approve_always 直调宿主回调降级为一次性
  approve（保守不放大授权，引擎 HitlDecisionCache 接线留档）；限速判定-发送间并发
  （TOCTOU）未做跨调用原子化（单进程低并发，记档）；审计字段截断但未做内容脱敏
  （excerpt 120 码点，符合设计「内容摘要」）。

## v0.147.11 (2026-12-15)

### Added

- 邮件 P2 步 C · `email_attachment_get` 附件取件工具：按文件名（精确匹配优先，纯数字文件名不
  被误当索引）或索引取附件，经 `fileEffects` 落工作区（undo 记账；fileEffects 缺失拒绝执行），
  默认 `attachments/` 目录。安全闸：附件名消毒为 basename（`../evil.exe` 类穿越归零）、path
  参数拒绝对路径与 `..`；找不到附件 fail-loud 并列出现有清单。内容抽取链式复用内置
  `document_read`（不扩 PluginApi）。取件与读信共用唯一取件路径 `fetchParsedMessage`（消除
  双份 fetch+parse）。+5 测试钉。

## v0.147.10 (2026-12-15)

### Fixed

- 模态框按钮被挤出视口（实测反馈：缩放比例略大时「取消/保存」够不着且页面无法滚动）：
  dialog-panel 补 `max-height: calc(100vh - 32px)` 限高 + 纵向 flex，dialog-body 补
  `flex:1 / min-height:0 / overflow-y:auto`——表单长时面板内滚动，标题与操作按钮固定可见。
  修复覆盖所有模态（实例表单 / 端点表单 / 强确认框）。

## v0.147.9 (2026-12-15)

### Added

- 集成页「新建渠道实例」表单补 IMAP 收信段：IMAP 登录用户 / IMAP 服务器（留空=只发不收）/
  IMAP 端口 / TLS 隐式（993 默认），类型标签改「email（SMTP/IMAP 收发邮件）」，地址文案改
  「邮箱地址」（双协议共用一套密码/授权码的语义对齐）。IMAP 端口校验 fail-loud；未填服务器
  不产生 options.imap 键。中英文案同步（i18n 完整性钉）。+1 测试钉（IMAP 落配置 + 留空断言）。

### Noted

- 全量并发下 `tests/harness/escalation-p4.test.ts` 偶发 flaky（特权子进程 stdout 丢样，
  单跑绿）：与改动无因果链，复跑全量两次确认；如再现需给该测试加子进程 stdout 重试/同步闸。

## v0.147.8 (2026-12-15)

### Added

- 邮件 P2 步 B · IMAP 只读工具面：`email_accounts`（账号/健康清单）、`email_search`（信封搜索
  新→旧分页）、`email_read`（正文归一纯文本 + 附件清单，只读不置已读——imapflow fetch 全走
  BODY.PEEK 已核源码）、`email_modify`（已读/旗标/移动，服务器侧显式变更唯一入口）。多账号经
  工厂闭包注册表定位（实例名点名/单账号自动/未知 fail-loud 列可用名）；无 IMAP 配置的账号用读
  工具 fail-loud。charset（QQ/163 GBK）经 mailparser 实证解码正确；正文上限可参数化，超限如实
  标 truncated。`plugins/email/mailbox.mjs`（per-op 短连接：connect→work→logout，清理口径对称
  probeImap）。manifest 登记工具贡献。+9 测试钉（含分页排序回归）。

## v0.147.7 (2026-12-14)

### Added

- 邮件 P2 步 A · IMAP 连接层（`plugins/email/imap.mjs`）：`buildImapOptions`（对称
  buildSmtpOptions：密钥只走 apiKey、协议日志恒关不可配置开启）、IMAP 活探针 `probeImap`
  （connect 含登录 → logout，清理失败如实附带 detail）、渠道 `check()` 升级双探针
  （SMTP verify + IMAP login，配了 `options.imap` 才探，SMTP 侧先失败不触 IMAP）。
  options 校验升级：`imap` 必须是含 host 的对象、新增 `imapUser` 白名单；`imapflow` +
  `mailparser` 依赖进 `packages/engine`（GBK 编码由 mailparser charset 覆盖，步 B 实测）。
  arch/email.md §9 记 P2 实施拆步与接口决策。+8 测试钉。

## v0.147.6 (2026-12-14)

### Fixed

- 通知端点复选行布局二次修复：v0.147.5 的单 class 规则被 `.jobs-form-grid label`（更高特异性）
  覆盖，checkbox 仍被甩到名字上方；改用 `.jobs-form-grid label.jobs-notify-row` 钉死横向 +
  左对齐（一个端点一行，checkbox 与名字同排）。

## v0.147.5 (2026-12-14)

### Fixed

- 任务通知端点复选行样式：checkbox 不再被 `jobs-form-grid label` 的纵向布局甩到名字上方
  独占一行（新增 `jobs-notify-row` 横向行类）。
- 任务表单端点列表 fail-loud（实测反馈"配的邮箱端点没有在选项中"的排查修复）：端点文件损坏/
  不合规此前被静默丢弃（`errors` 未渲染）、拉取失败被 `.catch(() => {})` 吞成"没有端点"——
  两者均无声缺项，看起来像端点丢了。现错误上浮显示（含文件路径与原因）、拉取失败显式报错、
  空列表显示"去集成页添加并配对"引导。+2 回归钉。

## v0.147.4 (2026-12-14)

### Added

- **任务通知多渠道复选**：`notify = { instances: [端点id...], template }`——一次运行的结果通知可
  同时发多个端点，**逐端点独立发送、独立成败**（一个失败/未配对/超限不连坐其余；per-endpoint
  错误带端点 id 聚合进 notifyError）。单数 `instance` 归一化兼容（编辑保存升级为 instances）。

### Changed

- **任务通知只选已配对端点**（落实 2026-12-10 拍板「选端点实例、不填渠道参数」的 UI 残留）：
  通知渠道单选 + 「目标会话 ID 必填」输入整个移除，改为端点复选列表（未配对/停用置灰并显示
  原因；配对授权闸不被手填目标绕过；「往哪发」单一事实源=端点注册表）。legacy `{channel,target}`
  旧任务只读兼容：未动 notify 保存原样回写（不丢目标），勾选端点即显式替换；已删除端点的实例
  值显式显示 missing 且 round-trip 不吞。

### Tests

- `tests/jobs-notify-spec.test.ts` 追加 2 钉（instances 校验：坏 id/重复/互斥 fail-loud；
  单数归一 + 多路由独立成败）；`JobsJobForm.test.tsx` 重写为多选语义（8 用例：三形状往返/
  legacy 替换/missing 保留/复选受控/置灰矩阵）。

## v0.147.3 (2026-12-14)

### Changed

- **端点职责收敛：结果模板归任务侧**（大哥拍板：发送端点只管"发"，不该管"发什么"）。审计发现
  端点注册表上的 `template`（brief/full）是个死字段——发送渲染只读 `jobs.notify.template`，
  端点模板从不影响发送，却在端点表单里以「结果模板」误导用户。现从端点面整个移除
  （types/registry/service 更新面白名单/EndpointSummaryDto/SDK 输入/WebUI 表单/i18n）；
  内容控制留在定时任务表单的「结果模板」（brief=简报 / full=全文），该处一直是生效语义。
  兼容：存量端点文件的 `template` 残留键被忽略（不炸、不复活），回归钉覆盖。

## v0.147.2 (2026-12-14)

### Fixed

- **创建渠道实例 500 `credential_ref_unresolved`**（QQ 邮箱实测报障）：config 写前校验会展开
  `${cred:}` 引用，但旧写序（凭证库在 config 写成功后才落）意味着新实例的引用在校验时必然
  解析失败——v0.146.6 修写前校验 blocker 时的时序盲区（当时测试钉只覆盖"凭证已存在"场景）。
  修复=写序编排按凭证名分流（`writeConfigWithCredential`）：**新凭证名 vault 先行**（config
  写失败即删除新名回滚=零变化，失败域仍响亮）；**换密同名已存在保持 config 先行**
  （del-12d3576e #3 语义不变：config 失败不触碰现役密钥）。回归钉走真 FileConfigService 全链
  （创建成功 + config 失败回滚零残留）。

### Changed

- 邮箱密钥文案补授权模式说明：标签改「密码 / 授权码 / 应用专用密码」，hint 说明 QQ/163 填
  SMTP/IMAP 授权码、Gmail/Outlook 填应用专用密码（都不是登录密码）。授权码/应用专用密码在
  协议层就是 SMTP AUTH 凭据，现有密码通道直接支持，仅文案未说清。

## v0.147.1 (2026-12-14)

### Changed

- **集成页布局重设计（Master-Detail）**：从平铺长滚动流改为左=渠道实例列表（健康总览 + 类型筛选）
  /右=选中实例的端点与驱动占位（arch/integrations-ux.md §2 信息架构落地）。所有表单（新建实例/
  端点/编辑/配对码）模态化，不再内联展开；空态引导卡指向新流程；≤720px 左栏折叠为横向滚动。
  新增 `integration-*` CSS 骨架（此前误借 `jobs-*` 幽灵类导致裸 div 渲染，是"看着乱"的视觉主因）。

### Added

- **发送记录时间线**：集成页新增只读「发送记录」区，从 `audit/notifications.jsonl` 读回
  （`readNotificationAudit` 与 append 同文件单源；detail 白名单：变更字段名/reason/计数等
  非码键，`code/codeHash/codeSalt` 与嵌套对象绝不透出）。新路由 `GET /notifications/audit`
  （未认证 503——审计运营信息按 A2 host 认证面口径不给匿名）+ SDK `listNotificationAuditLog`。
  已知 give-up：坏行跳过在时间线不可见（JSONL 无轮转，见 arch §3.1/§8）。

### Fixed

- 读回安全面加固（独立 review del-0421ec40，27 条全处置）：审计读回 limit 钳位（负数/0 不再
  绕过上限反取全量）、lstat 先行识破悬空符号链接、JSON null/数字行不再炸整条时间线、错误串
  不含服务器路径。
- SDK `listNotificationEndpoints` 透传 `errors`（损坏端点文件的 fail-loud 错误此前被吞，UI
  永远显示不到）。
- 渠道实例加载失败不再静默降级成"无实例"（保留上一份数据与乐观锁 hash，显式报错）；端点/
  实例/配对三个模态内部显示错误（配对失败原因此前藏在遮罩后，用户看不到会误烧锁定次数）。
- 向导端口非法输入 fail-loud（不再静默改写 587）；提交用表单选中的 plugin；取消建号清空草稿
  （密码不残留）；筛选切换后选中态与右栏一致；发码后配对弹窗同步新状态；空态文案改实例语义。

### Tests

- 新增 `tests/notification-audit-readback.test.ts`（6 红线钉：limit 钳位/detail 白名单/坏行
  跳过/非常规文件拒绝且无路径/悬空链接/缺文件）+ `tests/gateway-notification-endpoints.test.ts`
  追加 3 钉（未认证 503/认证后 200 且钳位/故障 500 无路径）。集成页测试重写对齐 Master-Detail
  + 模态交互（6 用例，行为红线保持：凭证落地、配对 6 位闸、删除确认、乐观锁 hash）。

## v0.147.0 (2026-12-14)

### feat(integrations): channel-instance management (configure email accounts in the UI)

The structural gap behind "nowhere to configure email": channel instances
(`channels[]` entries = integration accounts) had no management write surface —
the Integrations page could only manage endpoints. Now:

- **Channel-instance CRUD API** (`/channels/instances*`): list (redacted
  projection — only `set`/`ref` shape for secrets, never values), create,
  update (name immutable), delete (endpoint reference check → `channel_in_use`
  fail-loud), and an active probe (`check()` — reports `not_active` for
  unregistered instances instead of pretending). Writes go through
  `ConfigAdminPort` (optimistic lock + full validation + backup + atomic
  write) behind the console write gate, audited to `audit/config.jsonl`.
  The http console channel entry is not manageable here (refused).
- **Secrets through the credential vault** (frozen policy "密钥只走 apiKey/
  凭证通道"): the wizard's password field is stored AES-GCM in
  `credentials.db` under `channel-<name>`; the config keeps only
  `apiKey: "${cred:channel-<name>}"`. New `${cred:NAME}` reference syntax
  resolved at config-expansion time by a sync vault resolver
  (`vault-ref.ts`, three secret modes: encrypted/env/file) which also
  registers plaintext into the secret-registry so scrubbing covers it.
  `${ENV}` placeholders unchanged; expansion order is env-first-then-cred so
  a password containing `${...}` is never re-expanded. Unresolved refs fail
  loud (`credential_ref_unresolved`) — secrets never silently become empty.
- **Integrations page channel-instance section**: email wizard (instance
  name / From / SMTP host+port+TLS / login user / password), instance list
  with runtime state + secret shape + check + delete, restart-required
  notice (channel adapters register at startup — honest "activates after
  restart" instead of a half hot-reload). feishu/weixin wizard deferred with
  an explicit "edit config manually" hint.

Explicit deferrals recorded in `arch/integrations-ux.md` §7: save-time probe
(F1's "保存即体检" is physically unavailable before the adapter registers),
IM-channel wizards (F2), instance edit form, and vault-entry cleanup on
instance delete (orphans are re-pairable, vault stays 0700+encrypted).

Hardening (independent review del-12d3576e: 1 blocker + 7 major + 7 minor/nit,
all dispositioned): the config write-validation pipeline
(`FileConfigService.writeNow`) now resolves `${cred:}` refs — the blocker:
previously any persisted ref made ALL later config writes fail (regression pin
through the real pipeline, both directions); resolved plaintext is registered
in the secret-registry so scrubbing actually covers it; vault writes moved
AFTER successful config writes inside a serialization lock (failed updates
never rotate the live password; concurrent creates can't cross-bind secrets);
`options` rejects secret-shaped keys recursively; lookup/duplicate checks use
the effective registration name (`name ?? plugin`); `apiKey` refs are
restricted to the instance's own `${cred:channel-<name>}` or `${ENV}`
(cross-binding arbitrary credentials into an SMTP channel is refused); expired
vault credentials refuse to resolve; placeholder expansion is single-pass (env
values can no longer inject `${cred:}` lookups; `${cred:-x}` fails loud
instead of silently defaulting); every expansion site is wired (doctor,
config-hot-apply paths — the earlier deferral is gone); delete passes
`expectedHash`; channel audit entries carry hashBefore/backupPath rollback
anchors. Known gaps named by review: router-gate pins for the 5 new routes and
a webui check-flow pin (same harness limits as before).

Tests: `tests/config-cred-ref.test.ts` (4: three modes, no re-expansion,
fail-loud), `tests/channel-admin.test.ts` (13: vault/redaction/secret-registry
scrubbing/reference check/conflict/http refusal/secret-shaped options/
effective-name collision/cross-binding refusal/expiry/failed-update
non-rotation/FileConfigService end-to-end), webui pins (email wizard payload,
delete flow).

## v0.146.8 (2026-12-14)

### fix(webui): integrations page conceptual framing + channel-instance visibility bug

Conceptual correction (user review of the live page): the「集成」page's
business is **configuring and managing outbound / inbound message channels** —
"picking a notification target for scheduled-job results" is the Jobs page's
business and the copy wrongly claimed it. Subtitle/empty-hint rewritten
(zh/en) around the channel-integration framing: channel instances (one
mailbox / one bot) are the first-class object; outbound endpoints are the
"where to" targets beneath them (delivery targets for notifications such as
scheduled-job results, selected on the Jobs page); inbound arrives with the
connections hub (P2/P3).

Bug fix (the "button does nothing" report): channel-instance groups were
rendered only when `endpoints.length > 0 || creating` — with no endpoints and
the form closed, the groups (and their "+ New endpoint" buttons) vanished
entirely, coupling the page's first-class object to "has endpoints / form
open". Groups now render unconditionally; the group button gives visible
feedback (flash naming the pre-filled instance + scroll to the form).
Regression pin in `IntegrationsWorkspace.test.tsx` (groups visible with zero
endpoints, click pre-fills the channel select, flash shown).

Channel-instance configuration (adding email accounts in the UI) is the
follow-on chunk: channels-admin write path + per-type forms — tracked as the
next step under arch/integrations-ux.md.

## v0.146.7 (2026-12-14)

### refactor(gateway): endpoint projection/DTO compile-time single source; webui regression pins

Closes the two secondary follow-ups from review del-6d10bdcf.

**#12 — projection/DTO coupling**: `EndpointSummary` (gateway
`endpoint-summary.ts`) is now the single source of the API projection shape;
the SDK `EndpointSummaryDto` is a type alias of it (silent drift is a compile
error). `projectEndpointSummary` is fully typed and the five `as unknown as`
double casts in gateway accessors are gone; accessor return types are
tightened to `EndpointSummary`. The function's input is a structural mirror
(`EndpointRecordInput`) rather than engine imports — the webui type program
resolves package sources directly and must stay browser-clean (mirror
compatibility is compile-checked at gateway call sites; documented in the
module header). Projection output for validated records is field-identical to
before; malformed input now fails loud instead of silently defaulting
(documented give-up).

**#18 — webui regression pins** (the component-test harness already existed
under `packages/webui`; the earlier "no harness" note was wrong — the gap was
the missing tests): `JobsJobForm.test.tsx` pins the `instance:<id>` edit
round-trip (the historical silent data-loss bug), the legacy `{channel,target}`
read-only compat, unknown/deleted-endpoint fallback option, and the
unpaired/disabled option grey-out. `IntegrationsWorkspace.test.tsx` pins the
pairing-code input gate (empty code can't submit; 6 digits submits with the
right args) via an SDK-module stub, typed against `EndpointSummaryDto`.

Hardening (independent review del-8fadf492, 6 findings dispositioned):
redundant root devDependencies reverted (jsdom/testing-library were already
declared in `packages/webui`; duplicate jsdom majors + lockfile churn removed);
test fixtures typed without double casts; verify-button located by accessible
name instead of CSS class.

## v0.146.6 (2026-12-14)

### feat(notifications): structured audit trail (closes the §3.1 GIVE-UP)

`EndpointService` emits security events through an injected `options.audit`
sink (service stays I/O-free): endpoint lifecycle (`endpoint_created/
updated/deleted`), unauthorized-update attempts (`update_refused`), the full
pairing state machine (`pairing_issued/send_failed/issue_refused/verified/
verify_refused/code_mismatch/expired/voided`) and `send_denied_rate_limit`.
Update audits carry changed field names only (PII minimization); `pairing_voided`
fires only when a pairing actually existed; channel error text is scrubbed of
the plaintext code and carries the rollback outcome before landing in audit.
Gateway appends JSONL to `<OCTOPI_HOME>/audit/notifications.jsonl` via
`restrictToOwner` (single-source permissions: POSIX chmod / Windows icacls) —
**tighten before write** (no world-readable window; pre-existing permissive
`audit/` dirs from init are tightened on first write), symlink/non-regular
targets refused. Sink failures degrade loudly (warn, never block the primary
operation). Explicit exclusions recorded in `arch/notification-endpoints.md`
§3.1 (`endpoint_in_use` refusals, registry conflicts, create-validation —
daemon log lines only).

Hardening (independent review del-5446a6f5, 9 findings dispositioned):
verifyPairing `locked`/`not_pending` refusals now audited (were invisible);
audit path hardening moved off hand-rolled chmod onto `restrictToOwner`;
false `pairing_voided`/`endpoint_updated` events eliminated; async sink
rejections no longer escape the degradation guard. New tests
(`tests/notification-endpoint-audit.test.ts`, 6): event sequence, no-code-
material (plaintext + hash + salt), refusal events, dir-drift tightening,
symlink refusal, sink-failure semantics.

## v0.146.5 (2026-12-14)

### feat(webui/gateway): notification-endpoint management surface (P1 step 5)

WebUI gains a top-level「集成」page (`IntegrationsWorkspace`) grouped by channel
instance: endpoint CRUD with hash optimistic-lock editing, the pairing-code
flow (send / enter code / re-send), test send, enable-disable, and rate-limit
limits — honest state labels that surface `expired`/`locked` from the pairing
state machine instead of hiding them behind server strings. The jobs form now
offers endpoint instances in the notify select with **unpaired/disabled entries
greyed out** (design `arch/notification-endpoints.md` §3.2), and keeps the
`instance:<id>` round-trip for unknown/deleted endpoints (regression guard).

REST (`/notifications/endpoints*`) + SDK client methods (module-scope DTOs).
Hardening (independent review del-6d10bdcf, 19 findings dispositioned):

- **critical fix**: `PATCH` no longer spreads arbitrary body fields —
  `EndpointService.update` enforces a field whitelist at the boundary
  (`pairing`/`rateWindow`/`createdAt` were writable through the update path,
  silently defeating the pairing authorization gate). Unknown keys fail loud.
- Unauthenticated reads redact `target` (recipient PII, A2 口径); load errors
  from corrupt endpoint files surface like `listJobErrors` instead of silently
  dropping entries; delete performs the mandated reference check on
  `job.notify.instance` (`endpoint_in_use` fail-loud); empty PATCH / empty
  pairing code are rejected; error mapping now distinguishes 409/429/404/500;
  test sends are rate-limit accounted; create validates required fields and
  generates collision-resistant ids; usage counters normalize to their
  rate-limit windows; pairing material stripping is a shared pure function
  (`endpoint-summary.ts`, single source) with a regression test
  (`tests/gateway-notification-endpoints.test.ts`: gate/projection/redaction/
  whitelist/error mapping).

## v0.146.4 (2026-12-14)

### feat(jobs): notification selection migrates to endpoint instances (P1 step 4)

`JobNotifySpec` gains the `instance` shape — `notify = { "instance": "endpoint-*",
"template" }` replaces `{channel, target}` (design `arch/notification-endpoints.md`
§4). Resolution (`notifications/resolve-notify.ts`) routes instance-shaped jobs
through the endpoint registry with **two gates**: the endpoint must be `enabled`
AND paired (pairing-code authorization means nothing without this闸); legacy
`{channel,target}` keeps working verbatim with a `JobService.open` startup
warning (all hosts, not just gateway) and **no implicit rewrite**. Every
resolution failure is a loud `notifyError` (`endpoint_not_found` /
`endpoint_not_paired` / `endpoint_disabled` / `endpoint_invalid: <id>: <reason>` /
`notify_target_missing` / `endpoint_registry_unavailable`) — never a silent skip.
Endpoint-level `rateLimit` is now **enforced** on the send path (persisted
hour/day windows, checked outside the retry loop, counted on success only).

Hardening (independent review del-968e6e76, all 12 findings dispositioned):
the WebUI job form and SDK DTO no longer silently erase `instance` on edit (the
old round-trip dropped it and the job quietly stopped notifying — pinned by the
form's `instance:<id>` encoding); validation fails loud on malformed notify
input (`{instance: ''}`, stray `target`, non-string fields) instead of
downgrading to "none"; `instance` ids are shape-checked at save time
(`ENDPOINT_ID_RE` single-sourced in `notifications/types.ts`, reused by jobs);
`contentHash` extracted to `harness/shared/hash.ts` (breaks the latent
jobs↔notifications cycle); the job-tool guard now covers bare `target` and the
schema description documents `template` again; design-doc section cites fixed
(§4).

Tests: 9 notify-shape/resolution cases (incl. pending-pairing, disabled,
corrupt file, registry-missing) + 2 rate-limit cases (window rollover, perDay
independence).

### fix(activation): real permission tightening for jobs/ and notifications/ registries

Owner-only access for job prompts and endpoint files is now **enforced**, not
requested: both registries call `restrictToOwner` (the single cross-platform
exit in `packages/engine/src/file-mode.ts` — POSIX chmod, Windows icacls) at
construction and on every write. This closes the upgrade hole where
`mkdirSync(mode:)` leaves pre-existing dirs/files untouched (loosened legacy
`~/.octopi/jobs` and `~/.octopi/notifications` are re-tightened at startup;
per-file failures warn loudly instead of vanishing) and the Windows hole where
raw `mode` bits do nothing. Job writes also gained unique tmp names (the fixed
`.tmp` staging could be clobbered by a concurrent writer). Pinned by
`tests/registry-file-mode.test.ts` using the repo's cross-platform mode
assertion helper (real artifact checks incl. the loose-legacy upgrade
scenario). Approved by the product owner 2026-12-14 (「jobs 文件权限同化成
0700/0600」); the notifications registry shares the same root shape and is
tightened in the same stroke.

### feat(plugins): email factory channel adapter — SMTP send-side (P1 step 3)

New factory plugin `plugins/email` (shipped read-only via `dist/plugins`):
per-account SMTP send-side adapter — one `channels[]` instance per mailbox
(`channels[].name` is the channel label), recipients from `conversationId`
(comma-separated), subject/html via `reply.metadata`, send failures degrade
`status()` and rethrow. The Channel SPI gains an optional `check():
Promise<ChannelAdapterStatus>` — an active connectivity probe for management
surfaces (settings 体检; never called from health polling), documented in
`docs/plugin-system.md` (+`.zh.md`). `nodemailer` joins `@octopi-agent/engine`
dependencies.

Hardening (independent review del-e4cbccb2, all 15 findings dispositioned):
the entry now honors the real PluginLoader contract `export default { id,
register }` (the previous `{ activate }` shape never registered on the actual
loading path — pinned by a gold-path `PluginLoader.discover()` test); the
secrets red line scans **any depth** (`auth: { pass }`, `tls.passphrase`, … all
rejected — secrets only via `apiKey`), unknown option keys fail loud;
`check()` reports `degraded` whenever `verify()` does not confirm connectivity
(nodemailer returns `false` instead of throwing on transports without verify —
the old code reported `running` without probing); lifecycle state is no longer
conflated with probe results (`check()` is a pure probe; `stop()` clears
`detail`; a send success no longer flips a never-started adapter to `running`);
subject fallback handles empty content and truncates without splitting
surrogates. Tests: 10 cases incl. real-loader gold path and `buildSmtpOptions`
auth-wiring pin.

### feat(notifications): notification endpoint registry + pairing-code authorization

New `activation/notifications` module (email-integration P1 step 2, design at
`arch/notification-endpoints.md` §3/§3.1): `EndpointRegistry` — one endpoint per
file under `~/.octopi/notifications/endpoint-*.json` (hash optimistic lock,
atomic unique-tmp+rename writes, unknown JSON keys preserved, dir 0700 / files
0600, clock injectable) — plus `EndpointService`, the pairing-code authorization
state machine: 6-digit code delivered only through the channel callback (never
returned, persisted, or logged), scrypt-hashed per-code salt, 10-minute expiry,
5 wrong attempts lock 15 minutes **and refuse re-issue during cooldown** (a
resend used to reset the counter, voiding the lock), target changes void pairing,
and a failed delivery rolls `pending` back so no undelivered code is left on
disk. The public `PairingIssue` projection carries no pairing material.

Hardening (independent review del-a0d00632, all findings dispositioned):
endpoint ids are containment-checked through a shared single-source path guard
(`harness/shared/paths/resolve-contained-file.ts`) on every registry entry —
`read`/`update`/`delete` used to accept `../` ids and could reach any
endpoint-shaped file; `updatedAt` no longer fabricates a fresh timestamp on
every read (it round-trips); ids are persisted and filename-mismatched `id`
fields fail loud. The same containment guard is applied to `JobRegistry.pathOf`
(same root shape). Honest lock wording: detected conflicts fail loud;
cross-process undetected races remain last-writer-wins (true CAS needs file
locks — documented give-up).

`docs/domains.yaml` registers `activation/notifications` (catalog CI); docs
change-log rows added in both languages. Tests: 17 new cases covering traversal,
lock cooldown, re-issue, expiry, rollback, conflicts, and timestamp round-trip.

### feat(engine): channel instance names — one plugin contribution, many channel instances

`channels[]` gains an optional `name`: each entry resolves to a **channel instance name**
(`channels[].name`, falling back to the plugin contribution id) which is the channel label,
the Gateway registry key, and the instance-registry label. Several `channels` entries may now
share one `plugin` contribution (e.g. two feishu bots under one plugin id) with independent
lifecycle and health entries; unnamed entries keep the legacy single-instance behavior exactly.

Guards are symmetric with contribution-id rules: instance names must match the contribution-id
shape and may not take built-in labels (`http`, `ws`); `type` routes reject `name` outright
(no silent ignore). The instance table now records accepted adapters under the instance name,
so multi-instance contributions no longer retire each other (previously two instances of one
contribution silently superseded the first live one). `getContributionInstance` keeps its v1
exactly-one semantics — multi-instance plugins capture per-instance handles in the factory
closure. Renaming an existing unnamed entry breaks references keyed by the old label
(`channelBindings` / job notify) — startup now says so explicitly (manual migration, no
implicit rewrite).

Docs: `docs/plugin-system.md` (+ `.zh.md`) contract sections updated in both languages;
`arch/plugin-system-v1.md` records the P5b addendum. Housekeeping: completed minor segments
v0.142–v0.145 archived to `changelog/` per Changelog Discipline (backlog left by prior commits).

---

## Index


| Segment | Location |
|---------|----------|
| v0.146 | this file (current) |
| v0.145 | [changelog/v0.145.md](./changelog/v0.145.md) |
| v0.144 | [changelog/v0.144.md](./changelog/v0.144.md) |
| v0.143 | [changelog/v0.143.md](./changelog/v0.143.md) |
| v0.142 | [changelog/v0.142.md](./changelog/v0.142.md) |
| v0.141 | [changelog/v0.141.md](./changelog/v0.141.md) |
| v0.140 | [changelog/v0.140.md](./changelog/v0.140.md) |
| v0.139 | [changelog/v0.139.md](./changelog/v0.139.md) |
| v0.138 | [changelog/v0.138.md](./changelog/v0.138.md) |
| v0.137 | [changelog/v0.137.md](./changelog/v0.137.md) |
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
