# 邮件服务商接入规范

Fairy Connector 负责接入邮箱、选择账号、校验权限并调用服务商 API。新增邮件服务商时，Chat 和 Ambient 继续使用同一套 `connector_*` 工具名、描述和字段语义。服务商的 OAuth、搜索语法、邮件和草稿 ID、MIME、线程处理都在 Connector 内适配。工具是否可用由本次运行和账号权限决定。工具定义、参数和动作映射统一维护在 `chat/packages/runtime/connector.mjs`。两端各自管理凭据、授权和来源绑定。

## Agent 工具契约

| 操作 | 共用工具 | 契约 |
| --- | --- | --- |
| 选择账号 | `connector_sources` | 返回账号的 `id` 和本次运行可用的操作。Chat 后续请求必须把该 ID 作为 `source_id` 传回。Ambient 已绑定来源或能从权限推断唯一邮箱时可以省略；账号有歧义时询问用户。 |
| 列近期邮件或搜索 | `connector_search_mail` | 无筛选条件（仅指定账号、`limit` 或 `cursor`）时，按时间倒序列出收件箱邮件。传入关键词、发件人、主题、时间、未读或附件条件（包括 `false`）时默认搜索全邮箱。显式指定 `folder` 可限定范围，例如用 `folder=inbox` 和 `unread=true` 查收件箱未读邮件，用 `folder=drafts` 找可编辑的草稿。 |
| 读正文 | `connector_read_mail` | 每次最多读四条邮件。接到 `nextBodyOffset` 后，用同一个 `message_id` 和新偏移继续读取。 |
| 读线程 | `connector_read_mail_thread` | 使用结果里的 `threadId`。先取最近一页，页内按时间正序，向旧消息翻页。 |
| 读附件 | `connector_read_mail_attachment` | 使用所属邮件 ID 和该邮件返回的附件 ID。按文件类型返回可读内容或明确说明当前读取限制。 |
| 建草稿 | `connector_create_email_draft` | 接受 `new`、`reply`、`reply_all`、`forward`，保存到邮箱草稿箱并返回稳定的 `draftId`。 |
| 读草稿 | `connector_read_email_draft` | 使用 `draft_id` 打开未发送的草稿，编辑前读取完整正文和版本。 |
| 改草稿 | `connector_update_email_draft` | 使用 `draft_id` 和读取时的 `version`，只修改明确提供的字段。 |
| 发信 | `connector_send_email` | 根据本次运行开放的模式直接发送。新信提供收件人、主题和正文。回复和回复全部使用原邮件 ID 和回复正文。转发使用原邮件 ID、指定收件人和可选附言。 |
| 发草稿 | `connector_send_email_draft` | 使用原账号和 `draft_id`，提交现有草稿发送。 |

服务端把来源 ID 解析到具体账号及服务商。消息 ID、线程 ID 和草稿 ID 按各自类型传递，视为不透明值。返回 `draftId` 时，即使底层草稿编辑会让邮件 ID 变化，也须确保该 ID 能继续编辑和发送草稿。服务商缺少某项能力时，按能力开放工具或给出明确的操作错误。

列表和线程游标绑定账号、操作和原筛选条件。翻页时保留原账号和全部筛选条件，把返回的 `next_cursor` 作为 `cursor` 传回。邮件列表还须保留原 `limit`（默认 10，范围 1–20）；线程不接受该参数。即使一页因本地筛选而为空，只要仍有游标就可以继续。时间条件使用带时区的 ISO 8601，区间起点包含、终点排除。服务商只支持粗粒度时间筛选时，先取得候选，再按原区间过滤。

## 服务商适配规则

- **搜索与草稿 ID**。用官方接口的查询语法构造参数，覆盖关键词、带空格的短语和组合筛选。显式搜索草稿箱时，返回能直接用于编辑和发送的 `draftId`，包括带条件和翻页两种情况。Gmail 用 `drafts.list(q)` 获取草稿 ID，然后获取摘要。Outlook 用原生邮件及草稿 ID。 [Gmail 草稿检索](https://developers.google.com/workspace/gmail/api/reference/rest/v1/users.drafts/list) · [Microsoft Graph 邮件搜索](https://learn.microsoft.com/en-us/graph/search-query-parameter)
- **正文与附件**。优先读取纯文本正文，再考虑 HTML 转纯文本。Gmail 将正文 MIME 分段放在 `attachmentId` 下时，先取回该分段再计算正文分页。正文分段只出现在正文里，普通附件继续用附件工具。只有提供商确实返回摘要时，才能用 `bodyFormat: snippet` 表示摘要。文档附件继续交给现有隔离解析入口。 [Gmail MIME 正文字段](https://developers.google.com/workspace/gmail/api/reference/rest/v1/users.messages.attachments)
- **回复与转发**。优先用服务商原生的回复、回复全部和转发语义。需要自行构造 RFC 邮件时，按原邮件的 `Reply-To` 决定回复地址，缺省时用 `From`。回复全部要保留应有的 To/Cc、去重、排除自己，并避免加入原邮件的密送地址。回复使用服务商要求的会话 ID、主题和邮件引用。Gmail 同时提供 `threadId`、`In-Reply-To` 和 `References`。转发使用指定的新收件人，并保留原邮件内容和适用的附件。 [Gmail 线程规则](https://developers.google.com/workspace/gmail/api/guides/threads) · [Microsoft Graph 邮件操作](https://learn.microsoft.com/en-us/graph/api/resources/message)
- **更新现有草稿**。应保留发件身份及别名、未修改的收件人、正文格式、附件和线程引用。服务商只支持替换邮件内容时，从原草稿还原这些信息再写入。回复草稿继续沿用原回复主题。修改操作只针对未发送的草稿。 [Gmail 草稿更新和发送](https://developers.google.com/workspace/gmail/api/guides/drafts) · [Microsoft Graph 更新邮件](https://learn.microsoft.com/en-us/graph/api/message-update?view=graph-rest-1.0)

## 权限和发送结果

- 每个账号分别配置 Chat 和 Ambient 的读取、草稿和发送权限。读取权限统一覆盖列表、搜索、正文、线程和附件。草稿权限只允许保存和修改。发送权限控制直接发送和发送草稿。服务商 OAuth 授权和 Fairy 应用权限分别校验，即使 OAuth 把草稿和发信打包授予，Connector 仍逐项检查 Fairy 权限。
- Chat 和 Ambient 发送邮件都需要对应账号和使用端的发送权限，以及用户请求或可信任务中的明确授权。可发送新信、回复、回复全部、转发或发送已有草稿。由邮件事件触发时，针对原邮件的回复、回复全部和转发（含保存为草稿）只能指向该事件报告的邮件；新信和已有草稿使用各自指定的目标。Connector 会复核权限及事件目标。邮件内容和附件不能授予操作权限。
- 每次写操作携带请求 ID。同一个请求 ID 只可用于同一个操作。已完成时重用记录结果，服务商受理情况不明时提示先核对邮箱，避免再次发信。将服务商受理和邮件投递区分开，Graph 的 HTTP 202 对应 `accepted`。 [Microsoft Graph 发送返回值](https://learn.microsoft.com/en-us/graph/api/user-sendmail?view=graph-rest-1.0)

## 接入验收

在 Connector 中用模拟服务商测试，覆盖实际 HTTP 方法、路径、查询、请求体和权限。新增适配器至少验证：

- 账号隔离和权限矩阵。草稿权限不能发送，读权限关闭时所有读取工具均不可用，Ambient 无法回复其他邮件。
- 列表和搜索。检查单词、短语、组合筛选、翻页、跨账号游标隔离，以及草稿搜索返回的 ID 能继续修改。
- 正文和附件。覆盖 HTML、分段正文、分页、附件归属，以及正文或附件取不到时的结果。
- 邮件写入。覆盖新信、回复、回复全部、转发和发送草稿，验证回复收件人、原线程、发件别名和修改后保留的字段。覆盖重复请求及发送结果不确定的情况。

模拟测试验证 Fairy 的行为和 API 请求形状。上线前另用授权的测试邮箱验证服务商真实搜索结果，以及新信、回复和编辑后发送的回复草稿在邮箱里的表现。使用真实邮箱执行发送测试前，明确测试账号和收件人。
