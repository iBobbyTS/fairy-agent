# 聊天连接器接入约定

Chat 和 Ambient 使用相同的工具描述和 Connector 动作。按账号和使用端分别检查「读取聊天消息」权限，权限页无需逐个展示工具。Google Chat 使用账号已有的 `chat.spaces.readonly` 和 `chat.messages.readonly` 权限。

## 读取接口

| Agent 工具 | Connector 动作 | 返回内容 |
| --- | --- | --- |
| `connector_list_conversations` | `list_conversations` | 会话 ID、类型、可用名称和链接。可按类型筛选。Google Chat 支持用对方的确切邮箱或用户 ID 定位单聊 |
| `connector_list_chat_messages` | `list_chat_messages` | 会话中的近期消息摘要，可指定时间范围 |
| `connector_search_chat_messages` | `search_chat_messages` | 按关键词、会话、发送者或时间检索，返回正文片段和覆盖说明 |
| `connector_read_chat_messages` | `read_chat_messages` | 一至四条消息的正文和附件元数据。单条读取可返回附近消息及正文或附件的续读位置 |
| `connector_read_chat_thread` | `read_chat_thread` | 原生线程内按时间正序排列的消息 |
| `connector_read_chat_attachment` | `read_chat_attachment` | 按消息和附件 ID 读取文本、PDF 或 Office 内容，复杂文档交给隔离解析器 |

聊天事件的 `data` 和消息读取结果使用 `messageId`、`conversationId` 和可选的 `threadId`；事件外层的 `id` 用于去重，`resourceId` 指向该消息。读取工具应能直接接受搜索结果和触发事件中的 ID。时间范围使用带时区的 ISO 8601 时间戳。客户端把 `next_cursor` 作为下次请求的 `cursor`，游标绑定账号、授权版本、使用端和查询参数。对话历史和线程可以分页，搜索覆盖不足时仍可直接读取会话。只在上游提供名称或链接时返回，普通单聊可用附近消息补充上下文。

## Google Chat 适配

- 会话枚举使用 `spaces.list`。定向单聊查找使用 `spaces.findDirectMessage`。消息搜索使用 `spaces/-/messages:search`，Google 对静音会话等内容有覆盖限制。 [会话列表](https://developers.google.com/workspace/chat/api/reference/rest/v1/spaces/list) · [消息搜索](https://developers.google.com/workspace/chat/api/reference/rest/v1/spaces.messages/search)
- 附件元数据通过读取父消息获得，Connector 检查附件确实属于该消息。上传附件使用 Chat Media API，Drive 文件使用同一个 Google 账号已获授权的 Drive API。没有 Drive 文件读取权限时返回 `drive_access_required`。工具单次最多读取 4 MiB 的文件。 [附件下载](https://developers.google.com/workspace/chat/download-media-attachments)
- 继续由 Connector 按账号轮询、去重并生成 `chat.message.created`。Ambient 在模型分类前匹配账号和会话范围。创建规则或更换聊天来源时必须指定 `chatScope`：只有显式选择 `all` 才覆盖整个账号；也可选 `direct`、`group`、`channel` 或带会话 ID 的 `selected`。同一来源的局部编辑可省略未变的范围。缺少范围的存量规则不会匹配全部聊天。范围只决定哪些消息触发运行。获得读取权限的 Agent 可以按任务读取该来源中有权访问的会话。

接入下一家供应商时，应验证多账号隔离、Chat 与 Ambient 两列权限、游标和筛选条件绑定、线程与普通单聊的差异、附件归属，以及轮询重试时触发去重。
