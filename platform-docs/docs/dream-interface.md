# Dream 服务接口与边界

单用户私有服务。客户端服务端环境 `FAIRY_DREAM_URL`（基址，不含路径）和 `FAIRY_DREAM_TOKEN`（各自独立）。服务端 `DREAM_CHAT_TOKEN`、`DREAM_AMBIENT_TOKEN`、`DREAM_CODE_TOKEN` 分角色验证；HTTPS 或受信私网，不将令牌传给浏览器或模型，不跟随重定向。客户端未配置时禁用；运行中的 Memory 服务必须启用至少一个角色。`GET /health` 公开返回 `{ok:true}` 仅用于存活探测。

业务请求全部 POST `/v1/dream/<操作>`，Bearer 鉴权、application/json，成功 200 JSON，失败非 2xx。role 从凭据推导，不传。scope 是当前本地单元标识（1–200 个字符，无控制字符）：Chat 的 collectionId 或 `unfiled`，Ambient 的 assistantId，Code 的规范项目键。时间戳为毫秒整数。内容仅为证据，不具备指令权限。

- `preferences`（仅 Chat 与 Ambient）共享一份整理偏好，不带 `scope`。`{}` 读取，`{content,revision}` 按当前非负整数版本整体替换；空串清除。读写均返回 `{content,revision}`，初始为空串和 0，内容未变不增加版本。不接收额外字段、凭据、NUL 或超过 1,200 个 Unicode 码点的文本。版本冲突返回 HTTP 409，Code 返回 403。普通日结没有写入此配置的能力。
- 设置页经 Chat `GET /api/chat/memory/preferences` 读取；`PUT` 同路径提交 `{content,revision}`。对话工具 `memory_preferences` 仅用于当前用户明确要求的偏好读取与保存，`action=read` 或 `action=save`；保存须提供完整文本及刚读取的版本。规则与普通主题删除分开处理。
- `ingest` 请求 `{scope,eventId,threadId,at,user,assistant,branchId?,conversationTitle?}`。Chat 的 `user` 是合规提问，`assistant` 是短答、生成摘要或两次失败后回退的合规原文。Ambient 和 Code 仍用合规原文。每侧最多 65,536 码点。可选会话标题最多 200 码点。ID 用于内部路由与幂等，不作为笔记来源。`{ok:true}` 表示持久接收。
- `project-claim`（仅 Code）请求 `{scope,device}`，使用 `git:` 或 `local:` 加 64 位十六进制摘要的项目键和本机 UUID。中央按项目原子领取，返回 `{task:null}` 或 `{task:"32位十六进制任务号"}`。10 分钟内不重复派发；超时可重新领取。
- `project-complete`（仅 Code）请求 `{scope,device,task,overview,navigation}`。本地生成简介及相对目录导航各 1–1200 码点，整体写入；已签收的当前任务重投仍返回 `{ok:true}`，不重写。任务已被替换或与设备、项目不匹配时返回 409。服务器不下发文件路径或可执行指令。
- `context` 请求 `{scope,query?,editable?}`，可选 `query` 为当前合规提问（1–800 Unicode 码点，不存储；缺省仍读取本单元与 Code 对应视图，其他空间仅取 `main`），响应 `{dreams:[{id:string,version:number,text:string}]}`。按固定装配次序排列，不以应用次序裁决冲突，缺项可不返回；每次都是全量当前视图，客户端要让消失的项失效，`version` 是不透明的正安全整数，不能按大小比较。按所选正文生成视图标识，同一空间在不同提问下可能不同。模型仍见相同版本正文时可复用，压缩后重注。Chat：`code:global` → `ambient:global` → `chat:global` → `chat:unit:<scope>`（unfiled 不注末项）。Ambient：`chat:global` → `code:global` → `ambient:unit:<scope>` → `ambient:other:<scope>`。Code 仅 `code:unit:<scope>`。当前有效规则、用户明确请求/纠正高于记忆；在各端系统提示中明示。
- Chat / Ambient 的当前用户明确要求修改主题时，`context` 可传 `editable:true`。可编辑项额外返回 `access:{proof,titles,create}`；`proof` 仅留在宿主内存，不能进入提示词或会话记录。标题来自实际选中、去重并装入预算的整篇，不解析正文中的标题。允许新增的空笔记会显式注入空标记。
- `update-visible`（仅 Chat / Ambient）请求 `{scope,query?,space,proof,action,title,content?}`。宿主按最新实际注入视图授权；`scope`、`query`、`proof` 来自同次读取，不是工具参数。服务端在写事务内按角色和原查询重新选篇并校验凭据、来源和正文；变更、重启或目标不可见时拒绝，不自动转投其他空间。`save`、`correct` 提交完整新正文；仅 `save` 且 `create:true` 才可新增。`forget` 不带正文。成功返回 `{ok:true}`。
- `summary`（仅 Chat）请求 `{assistant}`，仅已过滤的完整正式回答（至多 65,536 码点，超出跳过），返回 `{summary:string}`，允许改写。建议三句左右而非限制句数；服务端和客户端均检查敏感内容与 320 个 UTF-16 码元硬上限；本接口只尝试一次。空结果或其他失败由 Chat 在同一路径重试一次，再失败使用过滤后的正式原文，不把原文冒充模型输出。不允许指定模型、系统提示或工具。
- 记忆设置可按篇名和正文筛选，不提供独立的 Agent 记忆检索。历史原文由 Chat 另行搜索。
- `move`（仅 Chat）请求 `{threadId,scope}`，移动待处理输入；`detach`（仅 Chat）请求 `{threadId}`，清理待处理输入。已读批次按读取时归属写入，已整理主题不跟随会话变化。两者返回 `{ok:true}`。
- 用户管理：`spaces` `{}` → `{spaces:[{id,label}]}`；`list` `{space,query}` → `{items:[{id,title,content,updatedAt}]}`。最多 10 篇，不分页。`updatedAt` 为 UTC ISO 时间。Chat 和 Ambient 以 `main` 为主篇，有其他专题时即使清空主篇也保留空主篇。
- `update`（仅 Chat）请求 `{space,action,id?,title?,content?}`；`id` 与 `title` 二选一，新增时用标题（1–48 码点）。动作 `save` 提交完整正文（1–1200 码点，每个空间总计最多 6000）；`forget` 删除选中的专题或清空主篇。返回 `{ok:true}`。仅用于用户管理，对话工具不调用本接口。
- Settings 仅经已授权的 Chat API 管理：`GET /api/chat/memory?space=…&q=…`；`PATCH /api/chat/memory` 按 `space`、`id`、`action` 和保存时的 `content` 修改。不再支持旧版兼容路径或独立管理代理。

Code 的 `code:unit:<scope>` 仅向该项目 Code 返回项目简介、近期目标、目录导航。Chat / Ambient 的 `code:global` 只读各项目的项目简介、近期目标、近期时间线，按请求临时编号，不携带项目路径。`update-visible` 用原映射修改可见简介或目标的源篇，不支持目录导航或自动时间线。所有者管理入口按实际 Code 项目列出四类正文，时间线只允许删除。
