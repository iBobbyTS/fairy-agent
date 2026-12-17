# Dream 服务接口与边界

单用户私有服务。客户端服务端环境 `FAIRY_DREAM_URL`（基址，不含路径）和 `FAIRY_DREAM_TOKEN`（各自独立）。服务端 `DREAM_CHAT_TOKEN`、`DREAM_AMBIENT_TOKEN`、`DREAM_CODE_TOKEN` 分角色验证；HTTPS 或受信私网，不将令牌传给浏览器或模型，不跟随重定向。未配置时禁用，不回读历史记忆库。

全部 POST `/v1/dream/<操作>`，Bearer 鉴权、application/json，成功 200 JSON，失败非 2xx。role 从凭据推导，不传。scope 是当前本地单元标识（1–200 个字符，无控制字符）：Chat 的 collectionId 或 `unfiled`，Ambient 的 assistantId，Code 的规范项目键。时间戳为毫秒整数。内容仅为证据，不具备指令权限。

- `ingest` 请求 `{scope,eventId,threadId,at,user,assistant,branchId?,messageId?}`，user/assistant 为字符串（可单侧为空，各最多 12000 字符），ID 为非空字符串（≤256 字符；messageId 为非负整数），eventId 在同角色内幂等；threadId 表示 Chat 对话 / Code 会话 / Ambient 运行。成功 `{ok:true}` 代表持久接收。不得传工具、推理、系统提示词、注入记忆、原始附件和源码。
- `context` 请求 `{scope}`，响应 `{dreams:[{id:string,version:number,text:string}]}`。始终按高→低排列，缺项可不返回；每次都是全量当前视图，客户端要让消失的项失效，版本未变不重复追加，压缩后重注。Chat：`code:global` > `ambient:global` > `chat:global` > `chat:unit:<scope>`（unfiled 不注末项）。Ambient：`chat:global` > `code:global` > `ambient:unit:<scope>` > `ambient:other:<scope>`。Code 仅 `code:unit:<scope>`。当前有效规则、用户明确请求/纠正高于记忆；在各端系统提示中明示。
- `search` 请求 `{scope,query}`（1–300 字符），返回 `{items:[{id,key,text,space,sources}]}`，仅在本端可读 Dream 中搜索。sources 数组，Chat 来源形状 `{threadId,branchId,messageId,observedAt}`，其他来源不冒充 Chat。
- `move`（仅 Chat）请求 `{threadId,scope}`，将来源转到目标分组，重新评估两侧；`detach`（仅 Chat）请求 `{threadId}`，删除源会话时保留已形成的独立事实，撤销链接及未处理输入。两者返回 `{ok:true}`。
- Chat 作为用户管理端：`spaces` `{}` → `{spaces:[{id,label}]}`；`list` `{space,page,query}` → `{items:[{id,key,title,timestamp,sources,muted}],next:number|null}`，15 条/页，timestamp 为 ISO 字符串，space 为 Dream id。
- `update`（仅 Chat）请求 `{space,action,key?,id?,text?,threadId?,branchId?,messageId?}`。action 为 save / forget / mute / unmute。save 使用 text，新增需 key，更新与其他动作按 id 或 key 定位。成功返回 `{ok:true, sources:[...]}`，提供变更前受影响的 Chat 来源，以便撤销本地近期副本；新建返回空列表。错误不确认成功。直接主动写入目标为 `chat:unit:<scope>`。不再提及不等于删除；明确遗忘应向上传播。
