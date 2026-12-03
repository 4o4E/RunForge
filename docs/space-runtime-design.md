# 空间与外部运行平台设计

> 状态：已确认设计基线。
>
> 本文合并此前 Issue 正文及后续 review 决策，作为空间、Cordis 插件、外部调用、
> 权限、workspace、恢复和观测的单一执行基线。此前评论中与本文冲突的 `next_run`、
> 内存 `next_step` 和“Provider 观测已经完整存在”等描述不再适用。

## 1. 目标与首版边界

RunForge 要从仅服务 Web 对话的 Agent 应用，演进为可由多个可信应用接入的通用 Agent
运行平台。核心只认识 tenant、space、thread、run、调用方、能力和事件，不包含任何接入
应用专属的身份字段、消息协议或业务提示词。

首版边界已经确定：

- 单个 RunForge 活动实例，不建设多 worker、分布式队列或跨实例接管。
- 外部调用方和服务端 Cordis 插件均为可信代码；模型不能安装、升级或热改插件。
- 不部署 DSH，也不复用 DSH 的 Agent loop、配置文件或容器。
- 暂不实现 CPU、内存、磁盘配额、计费和套餐。
- 继续复用现有 `thread -> run -> step`、Agent loop、上下文压缩、Store、工具、skill、
  MCP、Web 页面和重启恢复能力。
- 保持压缩不变式：step 响应与工具结果原文不覆盖，`tool_call` 与 `tool_result` 不拆对，内存
  drop 不落库。

## 2. 核心模型

### 2.1 Tenant 与 Space

space 归属于 tenant，是一套可动态更新的运行配置和权限边界。space 没有独立 owner。

空间至少有两种模式：

- `web`：由 Web 用户创建和继续对话，保留 `ask_user`。
- `external`：由外部调用方创建和操作任务，Web 侧内容与执行只读，不提供 `ask_user`；租户管理员可维护共享对话元信息及生命周期。

空间配置包含：

- 完整系统提示词模板和可信调用方提示词策略。
- 模型、模型参数和上下文预算。
- 允许使用的 Cordis 插件、skill、MCP、工具和运行时能力。
- 页面展示模式、外部调用权限和 `next_step` 策略。
- workspace 模式和附件策略。

空间配置直接更新并递增 `config_version`，thread 不固定空间配置版本。每个 run 在创建事务
中保存当时的完整有效配置副本；run 进入任何非终态后，重启恢复、回答、继续生成都使用该
副本。下一次新 run 自动读取空间的最新配置。

空间管理按概览、编辑、提示词、任务用量组织标签页，external 空间另外提供调用方标签页。
概览显示当前默认模型，仅从空间允许且租户当前可用的模型中选择。概览切换直接保存
`model.defaultModelRef`，服务端合并其他现行配置；编辑标签页的默认模型随表单一起保存。
允许模型列表提供“全选可用模型”，取消当前默认模型后必须重新选择才能保存，不自动替换。
业务插件在概览中按激活顺序只读展示名称、说明与标识，选择和排序由编辑标签页管理。
同一空间内切换标签页保留尚未提交的编辑草稿，其他标签页的保存只同步未编辑字段。
提示词面板按已保存的配置版本重新读取动态占位符，预览使用最新能力配置并保留未保存的模板草稿。

任务用量标签页的每日图表按每次运行的发起日（北京时间）归属，正常续聊分别计算任务，
展示该日任务累计 Token、每任务平均/最大/最小与输入缓存率；主 Agent、子 Agent、失败与重试
均计入所属运行，跨日消耗仍属于该运行的发起日，运行中的补充输入仍属于原任务。
统计定义、权限及模型/存储图表见[用量与存储分析](usage-and-storage-analysis.md)。

#### 系统提示词模板

空间保存一个完整的 `promptTemplate` 字符串。创建空间时按空间模式复制默认内容，保存后由空间
独立维护。管理员直接编辑完整模板，不使用模板列表、提示词分块、启用状态或顺序配置。

模板可以引用受控动态值，例如 workspace 路径、沙箱设置、Skill/MCP 目录、运行资源
和外部可信指令。保存配置时拒绝未知或格式错误的占位符。管理接口返回完整占位符目录及当前
空间对应的内容；前端完成替换并实时展示预览。Skill 的管理预览只读取空间勾选的内置 Skill
和业务插件，实际运行按接纳时的配置副本装配。旧空间升级后内置 Skill 默认空选，不重新选择业务插件。

已发布旧配置中的 `systemPrompt` 会与对应模式的默认内容组合成完整模板，转换后保存为单一模板。

Skill 和 MCP 的可用目录通过系统提示进入上下文，用户消息保持原始内容。Skill 激活后，其说明保留在当前 run 的系统上下文中；MCP 激活后提供对应工具定义。新 run 不沿用历史激活状态。
Goal 由 `update_plan` 的完整工具结果表达，普通请求不增加 Goal system 消息；触发上下文摘要时，
最新 Goal 写入摘要。

### 2.2 Default Space

创建 tenant 时，在同一个事务中完成：

1. 创建 tenant 和首个 owner。
2. 从系统模板复制该 tenant 的独立配置。
3. 创建 Web 空间，并把它写入 tenant 的 `default_space_id`。

default 空间删除时必须同时选择同租户的另一个 Web 空间作为新 default；空间 ID 不可修改，
名称和其他配置均可更新。创建时会把当时可用的模型、
工具、MCP 和运行时能力复制成完整配置，之后与创建模板保持独立。业务插件初始为空，由管理员
明确选择。

旧 thread 只回填到所属 tenant 的 default 空间。thread、run、step、message 和 event 内容均
不搬迁、不复制；旧 `default` 租户改为 `tn_` ID 时，仅将原有用户级 workspace 目录移动到
新租户目录，文件内容保持不变。

### 2.3 Execution User

外部空间必须从本 tenant 的 active 用户中选择 `execution_user_id`。它只用于兼容现有
`tenantId + userId` 执行 scope、凭证和资源归属，不产生空间所有权或管理权限。

- Web 空间没有统一 execution user；每个 Web thread 仍归创建它的真实用户。
- 外部调用方不能指定、覆盖或冒充 execution user。
- 外部 thread 创建时复制空间当前的 `execution_user_id` 到 thread，之后不可修改。
- 修改空间 execution user 只影响之后创建的新 thread。
- execution user 被 disabled 后，空间不能创建新 thread；已有 thread 不能创建新 run，但
  已经运行的 run 可以使用既有配置副本完成或恢复。

执行归属与查看授权必须分开：执行路径使用 thread 的归属用户；Web 只读查看先检查空间
管理角色或可见用户名单，再走专用只读 Store 查询，不能把查看者冒充成 execution user。

## 3. 标识与 URL

### 3.1 Web

tenant 由登录身份确定，不出现在 URL。`tenantId`、`spaceId` 和 `threadId` 都由服务端使用
雪花 ID + Base62 生成，分别使用 `tn_`、`sp_`、`th_` 前缀。`default` 是初始名称，不承担
ID 语义。

- `/`：统一用户入口和会话列表。
- `/{spaceId}`：空间入口和新建对话。
- `/{threadId}`：具体对话；前端读取会话后选择其所属空间。

不增加 `/s` 或 `/chat`。后端必须按登录身份校验 space 属于当前 tenant，并校验 thread 的
用户归属与空间可见权限；不匹配统一按不存在处理。`/api`、`/settings`、`/admin`、
`/sys-admin` 等保留路径优先于动态 ID 路由。

### 3.2 外部入口

外部 HTTP 和后端给外部应用推送事件的 WebSocket 共用一个秘密 URL：

```text
POST /api/external/{uuidToken}
WS   /api/external/{uuidToken}
```

URL 只包含 UUID Token 这一个动态段，不加入 tenant、space、thread 或 run ID。服务端通过
Token hash 反查 caller、tenant、space 和权限。

- Token 与公开的 `sp_` ID 分开，只保存 hash，明文仅创建时返回。
- 支持过期、吊销、轮换、最后使用时间和审计。
- 一个空间可给不同调用方签发多个 Token。
- 只允许 HTTPS/WSS；网关、访问日志和 APM 必须隐藏秘密路径段。

## 4. 权限和可见性

- tenant owner/admin 都是空间管理员；system admin 通过独立系统控制面管理任意 tenant 的
  空间，但不能冒充租户用户。
- `created_by` 仅用于审计，不产生所有权。
- tenant owner/admin 始终可见本 tenant 的所有空间。
- 普通用户只有出现在空间可见用户列表中时才能看到该空间；空列表表示仅管理员可见。
- 用户被 disabled 时即使仍在名单中也不能访问，恢复后原授权继续生效。
- 外部空间的消息、文件和执行在 Web 中始终只读。对话页保留输入区域和运行状态展示，包括实际运行模型、
  上下文占用、Plan、进度和实时流式事件；输入框、模型选择、附件、发送、继续、回答、取消、
  分支和用户输入修改全部禁用。这些限制由 API 强制，不只依赖按钮状态。
- external 共享对话的置顶、重命名、归档、恢复和永久删除只允许当前数据库身份为 owner/admin 的租户管理员；
  普通可见成员继续只读。管理动作对所有查看者生效，不赋予消息、运行分支或文件写入权限。
  永久删除沿用先归档的约束，停止相关运行后清理数据库、外部产物和该对话工作目录，不跟随共享链接。
  Web 对话继续只由所属用户管理，不因同属一个可见空间而向其他用户开放。
- system admin 查看内容必须走独立、留痕的审计路径，不能进入普通用户会话列表。

空间删除会永久删除其 thread、run、文件、事件、审计、外部调用方和 Token。删除当前 default
空间时必须同时选择同一 tenant 下另一个 Web 空间作为新的 default；只剩一个空间时，应通过
删除 tenant 处理完整生命周期。

## 5. 外部协议

### 5.1 Command 协议

外部 HTTP 请求体用 `operation` 区分操作，首版至少支持：

- `run.create`
- `run.append`
- `run.get`
- `run.cancel`
- `artifact.upload`
- `artifact.get`

请求保存通用来源信息，例如应用 ID、外部会话引用、触发引用、关联引用和外部事件 ID，
不加入特定消息平台字段。可信调用方指令使用独立字段，并受空间配置控制；普通 input 不能
伪装成 system message。

操作语义固定为：

- `run.create`：创建新 thread 和首个 run；`title` 必填并由调用方维护，外部 thread 不执行模型标题生成。
- `run.create` 与普通 `run.append` 可选携带 `toolLoading: { mode: 'on_demand', initialTools: string[] }`。
  服务端只接受属于该 space `capabilities.tools` 的初始工具，并把策略写入本次 run 的空间配置副本；
  不增加数据库字段。启用后每轮只向模型提供初始工具、已按需激活工具和 `tools_activate`，
  系统提示只列工具名称及简短用途，不携带未激活工具 schema。模型在已有资料和工具足够时直接答复，
  只有缺少明确能力时才按目录请求工具；激活状态写入 `runs.metadata.runtime.activatedToolNames`，
  下一轮才生效，恢复时按 run 配置副本重新校验。MCP 仍通过原有 `mcp_activate` 流程激活。
  `tools_activate.names` 只能使用当前目录中的 RunForge 工具名；Skill、调用方资料或 SDK 中的业务能力名称不属于该目录，应按对应 Skill 的说明通过脚本或 SDK 调用。无效格式或未授权名称以工具错误结果返回模型，整批不激活，模型可修正后继续；不扩大空间授权，运行环境与存储异常仍向外传播。
  普通 Web、未指定该字段的 external run 保持原工具 schema 行为。`next_step` 不能修改当前 run 策略。
  external 空间的 `ask_user` 仍由 schema 和执行入口双重禁用，不能通过按需加载启用。
- `run.append`：向已有 thread 创建下一 run；如果指定 `delivery=next_step`，则改为向当前
  活动 run 持久化待注入输入。
- `run.get`：读取 caller 有权访问的 run、状态和结果。
- `run.cancel`：取消 caller 有权操作的活动 run。
- `artifact.upload/get`：上传或读取当前 caller/space 的附件资源。

所有写操作都携带幂等键。唯一范围为 caller + operation + idempotency key，并保存规范化
请求 hash；同键同请求返回原回执，同键不同请求返回幂等冲突。外部会话引用和外部事件 ID
另设 caller 范围内的唯一约束，避免协议重放制造重复 thread 或输入。

### 5.2 Caller 自己维护后续队列

RunForge 不维护 `next_run` 队列，也不增加 `queued` run 状态。一个 thread 同时只能有一个
活动 run：

- `threads.active_run_id` 继续表示当前对话分支叶子，不复用为执行锁。
- thread 新增独立的 `executing_run_id` 状态槽，表示当前唯一的非终态 run。
- 创建 run 时使用 Prisma 短事务：先创建 pending run，再执行条件更新
  `executing_run_id IS NULL -> 新 run ID`；更新数量为 0 时回滚并返回冲突。
- run 终态事务只在 `executing_run_id` 仍等于当前 run 时清空，避免旧 run 清掉新 run。
- 已有活动 run 时返回 `RUN_ACTIVE`，同时返回当前 run ID 和状态。
- `RUN_ACTIVE` 不消费幂等键；调用方等待终态后可以使用同一键重试。
- 不使用长事务、显式行锁或轮询等待 run 完成。

两个并发请求使用相同幂等键时只创建一个 run；使用不同键时只能一个成功，另一个得到
`RUN_ACTIVE`。

### 5.3 可靠的 `next_step`

`delivery=next_step` 是当前 run 内的特殊追加，不是后续 run 队列。只在空间策略允许、目标
run 仍为活动状态且属于当前 caller 时接受。

追加内容不能只保存在内存中。新增持久化的 `run_inputs`：

- 接纳事务同时写入外部幂等请求和 `run_inputs(status='pending')`，成功后才能返回已接受。
- 接纳事务对 run 的输入版本做条件更新，只有仍允许接收外部输入的活动 run 才能成功；
  与终态收口竞争时由数据库条件更新决定唯一顺序。
- executor 在一个完整 step 结束后、下一次 LLM provider 调用前，按确定顺序读取 pending
  输入，在同一事务中写入 user message 并标记 `applied`。
- 如果模型本轮准备结束 run，先用条件更新关闭外部输入接纳，再读取 pending 输入；有输入
  时恢复接纳并继续下一 step，没有输入时才进入终态。
- 服务重启后，恢复逻辑重新加载 pending 输入，不会发生“请求已确认但内容丢失”。
- 取消 run 时未应用输入标记为 `canceled`，保留审计。

这一设计替代此前“不新增注入表、进程退出允许丢失”的方案。

### 5.4 外部空间不支持 `ask_user`

- 外部空间发给模型的工具 schema 不包含 `ask_user`。
- 工具执行入口再次按 space mode 拒绝调用，不能只依赖提示词或 schema 隐藏。
- 外部空间系统规则要求信息不足时采用合理假设，或在最终结果说明缺失信息，不进入
  `waiting_for_user`。
- Web 空间继续保留现有 `ask_user` 和回答流程。

### 5.5 WebSocket

外部 SDK 建立 WebSocket 后发送订阅消息，run ID 和 cursor 不放在 URL：

```json
{
  "type": "subscribe",
  "runId": "ru_xxx",
  "cursor": 123
}
```

cursor 是当前服务进程内该 run 的实时事件序号，只覆盖尚未完成的 step。重连同一进程时
可以续传内存事件；服务重启后调用方通过 `run.get` 和完成 step 的聚合历史恢复状态，不回放
原始流式分片。Web JWT WebSocket 与外部 UUID Token WebSocket 是两套鉴权入口，不能混用。

服务端确认订阅后先返回当前位置，再把每条实时事件连同 cursor 放入统一事件帧：

```json
{ "type": "subscribed", "runId": "ru_xxx", "cursor": 123 }
{ "type": "event", "runId": "ru_xxx", "cursor": 124, "event": { "type": "step_start", "step": 2 } }
```

首次订阅可省略 cursor，按 `0` 读取当前内存中的未完成 step。调用方只在完整收到事件帧后
保存该帧 cursor；run 进入 final/error/user_question 终点后以正常关闭帧结束连接。订阅消息无效时返回
`type=error` 并关闭，Token 无效或 run
不属于当前 caller 时只按无权访问关闭，不泄露资源是否存在。

## 6. 附件与 Artifact

外部调用方不提交宿主机路径。附件先通过 `artifact.upload` 上传，获得无路径语义的
artifact ID；`run.create` 或 `run.append` 只引用 artifact ID。

- artifact 归属于 caller 和 space，可在 thread 创建前暂存。
- 请求接纳时校验归属、状态、大小、MIME 和数量限制。
- materialize 时由服务端选择安全文件名并写入目标 thread workspace。
- 同一 artifact 默认只能 materialize 到其 caller/space 下的 thread。
- 上传和 materialize 都必须支持幂等；空间删除后相关 artifact 一并永久删除。
- 数据库保存元数据和归属，文件内容继续使用受控文件存储，不把大文件写入 JSONB。

Web 现有文件上传接口保持不变；外部 artifact 契约是其上层资源协议，不接受任意 path。

首版 `artifact.upload` 使用现有 command JSON 入口，字段为 `idempotencyKey`、`name`、
`mimeType`、`contentBase64`、`metadata` 和通用 `source`，单个文件上限 25 MiB。`name` 只接受
文件名，不接受目录或宿主机路径。成功后返回 `ar_` ID 和元数据；`artifact.get` 以该 ID
读取同一 caller 的资源并返回 `contentBase64`。内容存入 RunForge 受控文件存储，数据库仅
保存不透明 storage key、归属和元数据。

`run.create` 与 `run.append` 可携带去重后的 `artifactIds`，单次最多 20 个。接纳事务会同时
校验 caller、space、`staged` 状态和单文件 25 MiB 上限，并把 artifact 绑定到本次
thread/run；同一 artifact 不能被另一个输入再次绑定。服务端把引用转换成现有
`[[file:{...}]]` 内部文件 token，目标路径固定为 `uploads/{artifactId}-{safeName}`，调用方
不能指定实际路径。`runs.input` 和 `run_inputs.content` 保留调用方原文，artifact 关系/ID
单独持久化；写入模型消息时再派生内部 token。executor 在第一次 Provider 调用前
materialize 初始附件；`next_step` 在应用为持久化 user message 后、加入内存上下文和下一次
Provider 调用前 materialize。文件写入和状态更新都可重试，进程在两者之间退出不会产生
半文件或丢失引用。

## 7. Workspace

- 所有空间的 thread 使用 `/w/<spaceId>/c/<threadId>` 独立可写目录。旧会话目录中的文件不自动迁移，消息和用量记录保持原样。
- 用户跨会话文件直接存放在独立持久卷 `/u/<userId>`，不移动旧用户 workspace 或会话文件。Web run 使用所属用户目录；external 空间由管理员通过 `external.allowUserFiles` 决定是否让新 run 读写其 execution user 的目录，默认关闭。空间配置在 run 接纳时固化，修改开关不改变已经接纳的 run；切换 execution user 后，旧 thread 的新 run 不再挂载旧用户目录。
- 提示词占位符 `{{user.filesRoot}}` 在本次 run 已通过 bwrap 挂载用户目录时为绝对路径 `/u/<userId>`，否则为“已禁用”。文件工具与 shell 仅能访问当前用户目录，不自动访问其他会话；Web 文件入口独立按登录用户授权。
- 空间根目录中的 `.skills`、`.plugins`、`.agents` 只保存服务端管理的只读资源。thread 中的受控相对链接只指向当前运行选定的版本，不开放其他 thread 的文件。
- 调用方不能提交或修改真实 workspace 路径。
- thread 创建后不能迁移到其他 space。
- 文件 API、shell、Office 预览、artifact 和签名分享都先从数据库校验 thread 归属，再由
  服务端计算路径。
- 文件工具按真实路径检查读写边界；bwrap 只挂载当前 thread、已选托管资源与锁定的业务插件快照。
- 空间允许的 skill/plugin 由空间配置装配，不从其他 thread 的工作目录发现。

当前实现约定：Web 文件接口使用 `threadId` 作为逻辑上下文参数，而不是接收真实目录。
服务端先校验当前用户是否能访问该 thread/space，再按上述规则计算 workspace。Web 空间的文件写入仍要求
thread 属于当前用户，空间可见不代表能查看其他用户的 Web thread；external 空间允许可见
用户读取产物，但拒绝文件写入和 Web shell。签名分享在非 default 空间会把 `threadId`
纳入 HMAC，防止同一路径的链接被换到另一个 thread 重放。

## 8. Cordis 插件和能力注册

Cordis 只负责业务插件的服务依赖和生命周期，不替换 Agent loop、Store、模型调用和事件
状态机。接入方式为：

```text
进程 Cordis 根上下文
  -> space config version 上下文
    -> run 子上下文
```

- 实施时精确固定 Cordis 版本，并通过 RunForge adapter 隔离上游 API 变化。
- 插件声明 ID、版本、配置 schema、必需/可选服务和贡献能力。
- 保存空间配置和接纳 run 时解析缺失依赖、循环和冲突，失败时拒绝启动。
- run 固定插件版本与内容 hash；非终态 run 所需旧版本在完成前不能卸载。
- run 子上下文结束时释放监听器、定时器、MCP 连接和其他资源。
- 不允许通过修改进程全局 skill 目录或 MCP 客户端列表切换空间能力。
- 工具/MCP 权限既限制发送给模型的 schema，也在实际执行入口检查。

内置运行能力继续使用强类型 ID，例如 `llm`、`image`、`video`、
`datasource.credentials`。Cordis 插件贡献的业务能力使用 namespaced string ID，例如
`plugin-id.capability-id`，由动态 registry 校验。不能因为新增插件能力而修改 RunForge 核心
固定枚举。

## 9. Secret

长期 LLM、MCP、数据源和插件 secret 继续保存在 tenant 配置数据库，不通过外部 SDK 传递。

- 长期 secret 的唯一隔离维度是 `tenant + key -> 当前唯一值`，不增加 user、space、run
  维度，也不保存历史版本。
- run 配置副本和 `plugin_lock` 不复制 secret 明文或版本，只固定业务插件及其声明；每次
  使用时读取该 tenant 的当前值。
- 更新 secret 后，后续读取立即使用新值；使用旧值的 MCP 长连接必须关闭并重连。
- 服务端可信 Cordis 插件通过内部 `SecretService` 和本 run 的 `WORKLOAD_TOKEN` 取得 tenant
  当前 Secret。
- 经过审核的 Skill 脚本通过 run-scoped `WORKLOAD_TOKEN` 调用 Workload SDK；服务端从 token
  推导 tenant、space 和 run，SDK 不接受脚本提交 tenantId、spaceId 或插件 ID。
- 数据库临时账号、LLM 代理 API Key 等自动轮换能力属于短期运行资源，不作为长期 secret
  存储；脚本通过 Workload SDK 申请并在 run 结束时释放或失效。
- 记录读取审计，但不记录 secret 明文。
- 不把所有 secret 自动注入脚本环境；脚本按 key 主动读取。插件声明只用于管理员配置、
  必填检查和说明，不构成插件级 Secret 权限；同一 run 的可信脚本共享一个 token。
- secret 不进入模型上下文、工具 schema、工具参数、Provider 请求 body、事件或普通日志。

## 10. Store 和访问边界

现有 Store 把资源归属和查看权限都压在 `{tenantId, userId}` 中。空间改造后拆成：

- `ExecutionScope`：运行时内部使用，从 thread 的 tenant/user 归属推导。
- `ActorContext`：HTTP/WebSocket 当前调用者身份，包括 tenant user、system admin、external
  caller、workload token。
- `SpaceAccessService`：统一判断管理、只读查看、外部操作和审计权限。

普通读写 Store 继续自行过滤归属，不依赖调用方“已经检查过”。外部空间 Web 只读需要新增
按 tenant + space 查询的专用方法，并且只能在 `SpaceAccessService` 授权后调用；不能把
管理员或可见用户伪装成 execution user。

新的空间代码不能在 API handler 中直接使用数据库 pool。业务查询通过 Store/repository，
事务和原生约束集中在持久化层，为 Prisma 迁移保留边界。

## 11. Provider 观测

当前数据库已经保存：

- run 的 input、output、status 和 error。
- step 边界。
- 实际进入 RunForge 上下文的 message、tool call 和 tool result。
- 每个完成 step 的 reasoning、正文、usage、结束原因和时间聚合。

这些记录可以回答“某个 run/step 在 RunForge 内发生了什么”，但单独使用它们不能完整回答
“上游 LLM API 每一次 HTTP attempt 实际收到了什么”：

- AI SDK 会把中立 message、tool schema 和 provider options 翻译成供应商 wire body；
  step 聚合保存模型响应，messages 索引组织输入与派生上下文。
- SDK 或调用层发生重试时，一个 step 可能产生多个 HTTP attempt；step 聚合没有 attempt
  ID，也无法区分各次请求。
- 当前没有保存最终序列化后的请求 body、Provider response/request ID 和每个 attempt 的
  状态。
- `llm_delta` 是实时传输分片，只写入本地 run trace，不等同于 LLM API 发给后端的某一次
  原始流，也不能区分重试前后的流。
- OpenTelemetry 是外部 trace，不是本项目数据库中的可追溯记录。

因此已在现有 run/step/message 之上实现两层 Provider 记录：

- `provider_invocations`：一次逻辑模型调用，关联 tenant、space、thread、run、step、调用
  用途、provider、model、逻辑请求和最终标准化聚合结果。调用用途至少区分主 Agent、
  标题、压缩摘要和 subagent。
- `provider_attempts`：一次由 RunForge 发起的真实 HTTP attempt，保存最终 URL、实际请求
  body、开始/结束时间、HTTP 状态、Provider response ID、标准化观测响应、
  finish reason、usage、错误和关联 invocation；不保存请求头。

AI SDK 的 OpenAI、OpenAI-compatible、Anthropic provider 都支持注入自定义 `fetch`。
AI SDK 在这里仅负责协议转换、流解析和工具调用组装，不拥有 RunForge 的重试、审计和
状态语义：

1. AI SDK provider 设置 `maxRetries=0`，禁用 SDK 内部重试。
2. RunForge 的 `ProviderRunner` 在创建 invocation 后，根据统一重试策略显式创建和执行每个
   attempt。
3. 每个 attempt 使用绑定当前 attempt ID 的 observing fetch。AI SDK 完成协议转换后，
   observing fetch 从克隆的 Request 读取最终 body，不消费真正发往上游的请求流。
4. observing fetch 原样发送请求，并以透传式 stream tap 记录 LLM API 返回给后端的原始流；
   tap 不改写数据、不提前消费响应，也不把请求头写入数据库或文件日志。
5. attempt 保存 HTTP 状态、Provider response ID、标准化观测结果、解析错误、传输错误和耗时。
6. AI SDK 返回后，ProviderRunner 保存标准化的 content、reasoning、tool calls、finish reason
   和 usage，并决定成功、失败或创建下一次 attempt。
7. 流式请求只有在尚未向 Agent runtime 发布任何增量时才允许自动重试；已经发布部分流后
   的失败作为当前 attempt 和 invocation 失败处理，避免重复输出。

三种协议共用 AI SDK Provider，并接入同一个 ProviderRunner/observer。所有重试都由 RunForge
统一控制，`steps.result` 与 `steps.tool_results` 是上下文响应的权威来源，`messages` 保留输入、摘要和顺序索引。

本地文件按 `logs/traces/<runId>/YYYY-MM-DD.jsonl` 记录 LLM API trace 和实时运行事件，保留
30 天；跨天直接写入新文件。数据库 invocation/attempt 记录不由该清理任务删除。

当前实现覆盖主 Agent、标题生成、上下文压缩摘要、subagent 和 run-scoped LLM capability。
管理端模型列表探测和测试对话不属于 run，不写入这两张 run 关联表。attempt 错误分为
`http`、`transport`、`parse` 和 `runtime`，便于区分上游状态码、传输中断、响应解析失败和
本地运行错误。

Provider 完整原始流会在单次调用期间于内存中聚合，仅写入 30 日 JSONL，不进入数据库。这是为了满足
逐 attempt 完整复盘的已确认要求；首版单实例且暂不做资源配额，因此本阶段不增加截断、
采样或异步对象存储。该成本必须在后续容量验收中按真实长响应继续观察。

## 12. Prisma 实施顺序

项目已切换到 Node.js 24 和 Prisma 7.10.0。现有结构已经建立 Prisma baseline，空间改造会
触及的 thread/run/message/settings/auth 查询已迁到 Prisma；fork 历史复制、subagent、
shell、push subscription、数据源账号池及 runtime capability 的原生 SQL 暂时保留，并与
Prisma 共用同一个 `pg.Pool`。这些边界会按空间阶段实际涉及范围继续收口。

已确认 Prisma 是空间数据库改造的前置阶段：

1. Cordis 隔离原型已先行完成，不依赖数据库迁移。
2. Prisma baseline、生成客户端和空间前置 Store/repository 边界迁移已完成。
3. 空间新表和后续业务查询直接基于 Prisma 实现，不再新增散落的 `pool.query()`。

本需求当前不依赖手写部分唯一索引或显式行锁：

- default space 由 tenant 的 `default_space_id` 关系表达，不使用 `is_default=true` 的部分
  唯一索引作为唯一性来源。
- 一个 thread 一个活动 run 由独立 `executing_run_id` 状态槽和条件更新表达。
- 外部幂等键、Token hash、可见用户等使用 Prisma 普通 `@unique` 或复合 `@@unique`。
- 并发创建和终态清理由 Prisma 事务内的条件 `updateMany` 实现 CAS，不调用
  `SELECT ... FOR UPDATE`。

只有后续出现 Prisma schema 确实不能表达、且不能用状态槽/CAS 正确建模的数据库约束时，
才单独评审原生 SQL migration；它不再是空间改造的默认前提。

## 13. 数据改动清单

具体字段名可以在实现时随 Prisma schema 调整，但职责和约束固定：

1. `spaces`
   - tenant 归属、模式、名称、execution user、配置和配置版本。
   - tenant 通过 `default_space_id` 指向唯一 default 空间。
2. `space_visible_users`
   - 普通用户可见名单；管理员不需要写入。
3. `external_callers` 与 `external_tokens`
   - 调用方身份、space grant、Token hash、过期、吊销、轮换和审计。
4. `threads`
   - 增加 `space_id`、通用来源、不可变 execution user/workspace 归属和
     `executing_run_id` 状态槽。
5. `runs`
   - 增加完整空间配置副本、`config_version`、插件 lock、来源引用、外部输入接纳状态和
     输入版本。
6. `external_requests`
   - 幂等键、请求 hash、operation、状态和稳定回执。
7. `run_inputs`
   - `next_step` 待注入内容及 pending/applied/canceled 状态。
8. `artifacts`
   - 外部附件和产物的 caller/space/thread/run 归属、存储 key、MIME、大小和状态。
9. `provider_invocations` 与 `provider_attempts`
   - 逻辑模型调用和真实 HTTP attempt 的完整关联。
10. `workload_secret_access_logs`
    - workload token 读取 tenant Secret 的 run/step/token/key 和结果，不保存 Secret 值。

迁移只追加新 migration，不改写已经执行的旧迁移。旧 thread 回填 default space 时不移动
历史内容或 workspace。

## 14. 分阶段开发计划

### 阶段 0：Cordis 隔离原型

- 固定版本并建立 adapter。
- 两个并发空间加载不同插件和 MCP。
- 验证依赖解析、配置隔离、动态能力注册、旧版本恢复和 dispose 清理。
- 不改 Agent loop 和数据库业务状态。

### 阶段 1：Prisma 基础

- ✅ baseline 现有数据库，保留数据和已有 ID。
- ✅ 明确 Prisma schema、CAS 事务和 Store/repository 迁移边界。
- ✅ 迁移空间改造会触及的 thread/run/message/event/settings/auth 查询。

### 阶段 2：空间与身份数据模型

- 增加空间、可见用户、caller/Token、幂等、run input、artifact、插件 registry 和 Provider
  观测实体。
- 创建 default 空间并回填旧 thread。
- 实现 execution user、永久删除级联关系和一个 thread 一个活动 run 的数据库约束。

### 阶段 3：配置、权限和内部能力

- 实现 tenant 模板复制、空间配置校验、提示词模板预览和 run 快照。
- 实现 `SpaceAccessService`，拆开执行归属与查看权限。
- 实现 Cordis 插件依赖解析、动态能力 registry、SecretService 和 workload token 授权。

### 阶段 4：外部 HTTP、Artifact 与 WebSocket

- 实现 UUID Token 单入口和 command 协议。
- 实现幂等回执、`RUN_ACTIVE`、artifact 上传/materialize。
- 实现进程内 cursor 的外部 WebSocket 实时推送；完成态由 `run.get` 和 step 聚合恢复。

### 阶段 5：运行时装配与恢复

- 从 run 快照装配提示词、模型、预算、插件、skill、MCP 和工具。
- 外部空间双重禁用 `ask_user`。
- 实现持久化 `next_step`，覆盖终态竞态、取消和重启恢复。
- 保持上下文压缩和消息原文不变式。

### 阶段 6：Workspace 与文件能力

- 所有空间统一使用 `/w/<spaceId>/c/<threadId>` 独立可写目录，空间托管资源只读。
- ✅ 文件、shell、预览、artifact 和分享统一走 thread 归属校验。

### 阶段 7：Web 页面

- 统一入口下增加空间选择和来源展示。
- 空间使用 `/{spaceId}`，具体对话使用 `/{threadId}`。
- 外部空间只读；增加空间配置、用户可见名单、execution user、永久删除和 Token 管理。

### 阶段 8：Provider 观测和本地 trace

- ✅ 实现 RunForge 自己的 ProviderRunner 重试状态机，并关闭 SDK 内部重试。
- ✅ 三种 AI SDK 协议接入 observing fetch 和流式 tap。
- ✅ 保存逻辑请求、invocation/attempt、wire body、原始流聚合和标准化响应，不保存请求头。
- ✅ 实现按 run/自然日分片的本地 JSONL trace 和 30 天清理；数据库记录独立保留。

### 阶段 9：端到端验收与文档更新

- ✅ default Web 空间和两个不同外部模拟应用完成同链路验收，两个外部 run 并发执行。
- ✅ 验证权限、配置副本、execution user、插件/MCP/文件隔离和永久删除；插件/MCP 隔离由
  Cordis 并发空间验收覆盖，其余边界由空间运行端到端脚本覆盖。
- ✅ 验证 `RUN_ACTIVE`、幂等并发、可靠 `next_step`、取消和重启恢复。
- ✅ 验证外部空间不出现 `ask_user`。
- ✅ 验证进程内 WebSocket cursor、artifact、Provider attempt 和 30 天 trace。
- ✅ 更新系统设计、空间运行设计和分阶段实施记录。

可重复执行入口为 `pnpm --filter server verify:space-runtime`；验收矩阵和证据见
[空间运行端到端验收日志](impl-log/space-runtime-e2e.md)。

## 15. 验收重点

- 旧 thread 仅增加 default space 归属，历史内容和用户级 workspace 不变。
- tenant owner/admin 始终可见空间，普通用户严格按名单可见。
- 外部 caller 与 Web viewer 权限不串用，外部空间 Web 始终只读。
- 不同 space 的提示词、插件、skill、MCP、工具、secret、文件和上下文不串用。
- 空间配置更新不影响已经接纳的 run，新 run 使用新配置。
- execution user 变更不迁移旧 thread；disabled 后的行为符合第 2.3 节。
- 缺依赖、循环、冲突或旧插件版本缺失时，在运行前明确失败。
- 同一 thread 不产生两个活动 run；幂等重试不重复创建或重复副作用。
- 已确认的 `next_step` 在服务重启后不丢失、不重复应用。
- Provider 记录能够回答每个 step 实际产生了几次 LLM API 请求、每次发送了什么 wire
  body、收到哪些原始流、标准化结果是什么以及 RunForge 为什么重试。
- 本地 trace 超过 30 天被清理，数据库完成态记录不受影响。

## 16. 改动点与对应决策索引

1. 新增 space：使用 `sp_` 雪花 ID，tenant 隐含在登录身份中。
2. Web 路由：空间使用 `/{spaceId}`，具体对话使用 `/{threadId}`，依靠 `sp_`、`th_` 前缀识别实体。
3. default space：tenant 创建时复制完整配置并创建；名称和配置可以修改，ID 不可修改；删除时必须指定新的 default Web 空间。
4. 旧 thread：只回填 default space，不迁移对话内容、ID 或用户级 workspace。
5. 空间配置更新：直接更新；run 创建时保存副本，thread 不固定旧版本。
6. 外部执行身份：空间选择 execution user，thread 创建后固化，调用方不能冒充。
7. 查看权限：管理员始终可见，普通用户使用明确名单；外部空间 Web 只读。
8. 空间删除：永久删除全部关联记录和文件；删除当前 default 空间时原子切换新的 default Web 空间。
9. 外部鉴权：单一 UUID 秘密 URL，Token hash 落库，不在 URL 增加 tenant/space/run。
10. 外部 HTTP：单端点 command 协议，写操作强制幂等。
11. 外部 WebSocket：同一 UUID URL upgrade，订阅消息携带 run ID 和当前进程内 cursor。
12. 后续 run：caller 自己排队；服务端不维护 `next_run`，活动冲突返回 `RUN_ACTIVE`。
13. `next_step`：使用持久化 `run_inputs`，支持幂等、终态竞态和重启恢复。
14. 外部问答：外部空间从 schema 和执行入口双重禁用 `ask_user`。
15. Artifact：外部输入只引用 artifact ID，不接收宿主机路径。
16. Workspace：所有空间统一使用 `/w/<spaceId>/c/<threadId>`，空间托管资源按内容版本只读共享。
17. Cordis：仅负责可信业务插件依赖和生命周期，不建立第二套 Agent runtime。
18. 动态能力：内置能力保持强类型，插件能力使用 registry 管理 namespaced ID。
19. Secret：长期 secret 按 tenant + key 只保存当前值，run 不保存明文或版本；一个 run
    使用同一 `WORKLOAD_TOKEN` 按 key 获取 Secret 和短期资源，插件声明只用于配置提示，
    更新后立即生效。
20. Store 权限：拆开执行归属和查看授权，禁止通过冒充 execution user 读取。
21. Provider 观测：使用 run 元数据、step 聚合与消息索引，由 RunForge ProviderRunner 控制重试，
    invocation/attempt 记录逻辑请求、wire body 和标准化观测，原始流仅进入文件日志。
22. 部署：首版单实例、可信应用，不做多 worker、配额和计费。
23. Prisma：在 Cordis 原型后、空间数据模型前完成 baseline；唯一性和并发优先使用 Prisma
    约束、状态槽和 CAS，不预设依赖手写 SQL 或显式行锁。
