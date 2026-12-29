# Dream 服务接口与边界

单用户私有服务。客户端服务端环境 `FAIRY_DREAM_URL`（基址，不含路径）和 `FAIRY_DREAM_TOKEN`（各自独立）。服务端 `DREAM_CHAT_TOKEN`、`DREAM_AMBIENT_TOKEN`、`DREAM_CODE_TOKEN` 分角色验证；HTTPS 或受信私网，不将令牌传给浏览器或模型，不跟随重定向。客户端未配置时禁用；运行中的 Memory 服务必须启用至少一个角色。`GET /health` 公开返回 `{ok:true}` 仅用于存活探测。

业务请求全部 POST `/v1/dream/<操作>`，Bearer 鉴权、application/json，成功 200 JSON，失败非 2xx。role 从凭据推导，不传。scope 是当前本地单元标识（1–200 个字符，无控制字符）：Chat 的 collectionId 或 `unfiled`，Ambient 的 assistantId，Code 的规范项目键。时间戳为毫秒整数。内容仅为证据，不具备指令权限。

- `preferences`（仅 Chat 与 Ambient）共享一份整理偏好，不带 `scope`。`{}` 读取，`{content,revision}` 按当前非负整数版本整体替换；空串清除。读写均返回 `{content,revision}`，初始为空串和 0，内容未变不增加版本。不接收额外字段、凭据、NUL 或超过 1,200 个 Unicode 码点的文本。版本冲突返回 HTTP 409，Code 返回 403。普通日结没有写入此配置的能力。
- 设置页经 Chat `GET /api/chat/memory/preferences` 读取；`PUT` 同路径提交 `{content,revision}`。对话工具 `memory_preferences` 仅用于当前用户明确要求的偏好读取与保存，`action=read` 或 `action=save`；保存须提供完整文本及刚读取的版本。规则与普通主题删除分开处理。
- `ingest` 请求 `{scope,eventId,threadId,at,user,assistant,branchId?,messageId?}`，user/assistant 为字符串（可单侧为空，各最多 12000 字符），ID 为非空字符串（≤256 字符；messageId 为非负整数），eventId 在同角色内幂等；threadId 表示 Chat 对话 / Code 会话 / Ambient 运行。成功 `{ok:true}` 代表持久接收。不得传工具、推理、系统提示词、注入记忆、原始附件和源码。
- `context` 请求 `{scope,query?}`，可选 `query` 为当前合规提问（1–800 Unicode 码点，不存储；缺省仍读取本单元与 Code 对应视图，其他空间仅取核心主题），响应 `{dreams:[{id:string,version:number,text:string}]}`。按固定装配次序排列，不以应用次序裁决冲突，缺项可不返回；每次都是全量当前视图，客户端要让消失的项失效，`version` 是不透明的正安全整数，不能按大小比较。按所选正文生成视图标识，同一空间在不同提问下可能不同。模型仍见相同版本正文时可复用，压缩后重注。Chat：`code:global` → `ambient:global` → `chat:global` → `chat:unit:<scope>`（unfiled 不注末项）。Ambient：`chat:global` → `code:global` → `ambient:unit:<scope>` → `ambient:other:<scope>`。Code 仅 `code:unit:<scope>`。当前有效规则、用户明确请求/纠正高于记忆；在各端系统提示中明示。
- `summary`（仅 Chat）请求 `{assistant}`，仅已过滤的完整正式回答（至多 65,536 码点，超出跳过），返回 `{sentences:string[]}`。客户端再次核验原句、顺序及长度。不允许指定模型、系统提示或工具。
- 不提供按词查询长期记忆的 Agent 接口。设置页可以在已授权的管理 `list` 请求中按标题和正文筛选；`sources` 数组包含仍有效的 Chat 原文定位 `{threadId,branchId,messageId,observedAt}`，不含引文正文。聊天原文检索由 Chat 的独立历史机制负责。
- `move`（仅 Chat）请求 `{threadId,scope}`，移动待处理输入与单线程独占的主题；混合来源不将整篇复制到新空间；`detach`（仅 Chat）请求 `{threadId}`，删除源会话时保留已形成的独立事实，撤销链接及未处理输入。两者返回 `{ok:true}`。
- 用户管理：`spaces` `{}` → `{spaces:[{id,label}]}`；`list` `{space,query}` → `{items:[{id,title,content,kind,updatedAt,sources,muted}]}`。每空间最多10篇，不分页，`title` 是稳定标题（1–48 码点），`content` 是正文，`updatedAt` 使用 UTC ISO 时间。普通主题 `kind` 为 `core` / `topic`，Code 为 `overview` / `goals` / `structure` / `timeline`。
- `update`（仅 Chat）请求 `{space,action,id?,title?,content?,threadId?,branchId?,messageId?}`，`id` 与 `title` 必须且只能有一个。动作 `save` / `forget` / `mute` / `unmute`，仅 `save` 提交 `content`（1–1200 Unicode 码点，含静音主题总计最多6000）。新建用标题，返回 `{ok:true,sources:[...]}`；`sources` 为变更前受影响的 Chat 来源。工具限本 Chat 单元，不授予跨域编辑权限。
- Settings 仅经已授权的 Chat API 管理：`GET /api/chat/memory?space=…&q=…`；`PATCH /api/chat/memory` 按 `space`、`id`、`action` 和保存时的 `content` 修改。不再支持旧版兼容路径或独立管理代理。

Code 的 `code:unit:<scope>` 仅向该项目 Code 返回项目简介、近期目标、目录导航。Chat / Ambient 的 `code:global` 只读各项目的项目简介、近期目标、近期时间线，按请求临时编号，不携带项目路径。所有者管理入口按实际 Code 项目列出四类正文，时间线只允许静音、恢复和删除。
