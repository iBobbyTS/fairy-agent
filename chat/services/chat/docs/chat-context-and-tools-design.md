# Chat 上下文、Project 资料与工具设计

> 2026-12-10 更新：模型侧的文件读取、检索与文档编辑已统一为共享产物库的 `artifact_read`、`artifact_search`、`artifact_edit`。本文里按工作区路径读文件、`search_project`、`http_request` 的设计没有落地或已移除，仓库研究改走 `run_container`。现行工具见 [README](../README.md) 的 Chat context and documents。

## 引用会话与按需搜索

输入区的 `#` 选择器只创建带目标会话 ID 的链接。后续做上下文接入时，为引用存储原会话、所选分支、消息锚点和标题快照。发送时固定目标分支和可读上界，引用不会因原会话继续聊天而悄悄变化。

- **用户引用整条会话**。首轮给模型标题、日期、引用目标及相关片段。建议默认每条引用 1,200 tokens，本轮所有引用合计最多 4,000 tokens。优先按当前问题找片段，宽泛的“继续聊这个”则先提供最近一组完整问答和已有摘要。选中特定消息时优先保留该消息原文，再加前后各一条消息。附件只传元信息和受控读取入口。预算是起始值，按首篇证据命中率、原文读取次数、首字延迟及输入 tokens 调整。
- **运行时先找位置，再读原文**。`search_chats({query, within?, chat_id?, after?, before?, limit?})` 返回小批候选，每条含题名、匹配原文、日期、分支和消息定位符。默认先查用户已引用的会话与当前 Project。只有用户明确要求跨 Project 查找时才扩大范围。服务端从当前用户、会话和 Project 推导权限，并在读取定位符时重新核验。返回的摘录始终视为证据。
- **缩小范围再展开**。`read_chat_excerpt({ref, before?, after?, cursor?})` 默认返回命中消息与相邻各一条可见消息，长单条按 token 预算分页。只传用户原话和可见的 Assistant 最终回答，引用链接跳到具体分支和消息。查询使用专有名称、数字、原话或日期时避免改写丢失细节。复杂问题先按子问题查询，拿到实体后再查下一跳。结果不足时给出相关的日期或会话提示，避免循环扩大搜索。
- 首版给每轮一个共享预算，例如最多 3 次查询、一次 6 条证据，读取按 1,500 tokens 分页。给模型返回 `next_cursor` 并允许只读选中的结果。用户主动引用、原始会话证据、长期记忆条目是三类不同来源。长期记忆可提供检索线索，引用应指向原始证据。

Claude 已把历史搜索作为用户可见的工具调用。Open WebUI 同时提供工作区历史搜索和模型发起的历史搜索，可对照工具入口与回链。 [Claude Chat Search](https://support.claude.com/en/articles/11817273-use-claude-s-chat-search-and-memory-to-build-on-previous-context) · [Open WebUI History & Search](https://docs.openwebui.com/features/chat-conversations/chat-features/history-search/)

## Chat 压缩与 DSH

会话摘要应保留用户当前目标、关键原话和要求、已确认结论及纠正、专有名词和数值、相关文件或证据定位、未回答问题和待确认事项。给用户纠正和最新决定单独标记。把引用内容与工具输出标为历史证据。跑偏的过程、过时方案、已被覆盖的指令和冗长工具输出只保留仍需使用的结论及来源。Coding 默认摘要里的文件修改清单、构建状态和命令历史只在对用户真正有用时保留。

建议摘要指令：用当前对话的语言生成交接摘要。保留会影响下一次回答的用户原话、限制、已确认事实、纠正、决定、未决问题及证据的位置。区分用户陈述、助理推断与外部资料。合并旧摘要，移除已被纠正或过期的内容。仅输出摘要，保留必要引文并保持可追溯。

- **触发**。优先用请求前预算判断，计入即将发送的用户输入、图片、附件摘录、工具及输出预留。普通回合每次先估算，只有跨阈值才做摘要。用户切到小窗口模型、上传大附件或一个工具步骤突然带入大结果时要在对应请求前检查。空闲时的回合间压缩可选，仅在下一次请求大概率触发时用于平滑首字延迟。已经在空闲期生成的 checkpoint 复用，避免同一区域重复压缩。
- **当前 DSH 版本**。项目固定的 `0.2.2-rc.1` 自带 `agent/pre-step` 压力检查、切模型前检查和提供方确认溢出后的恢复。压力检查测量最新已持久化的请求，准备中的新输入随后才写入，因而本轮大输入仍需单独定价。默认指令面向 coding，由 `BasicCompaction.summarize()` 定制，没有普通 YAML 字段配置指令。Chat profile 当前关闭了该插件。启用前要让 Chat 的回放和搜索过滤合成 checkpoint，并加编辑、重新生成和 fork 跨压缩点的回归。
- **重新注入**。压缩用合成的 `<compacted-summary>` 消息替换被选中区间，保留近期未压缩消息原文。被替换的旧用户消息仍在 session journal，DSH 不会自动把它们逐条重注入模型。准备中的当前输入在压缩及请求准备结束后正常写入一次。需要恢复细节时应按定位符读取原始历史。

参考 [本项目安装的 DSH Compaction 说明](../node_modules/@deepseek-ai/dsh-compaction-basic/README.md) · [DSH Agent Loop](../node_modules/@deepseek-ai/dsh-agent-loop/README.md) · [Anthropic threshold compaction](https://platform.claude.com/docs/en/build-with-claude/compaction-threshold)。

## Project 搜索与文件管理

Project Sources 的文件归 Project 所有，上传、预览、下载、移除的 HTTP 路由都携带 Project ID。首版给 Project Chat 的工具按当前归属提供文件清单与读取能力。会话移出项目后，后续请求无法继续读取旧项目的文件。此前已用于回答的正文属于会话历史。遇到曾引用但已撤回的资料应显示来源不可用。

下一步设计 `search_project({query, kind, file_ids?, limit})`，`kind` 为 `chat` 或 `file`。返回带文件版本和原文位置的结果。查询默认覆盖当前 Project 的已授权来源。文件按文档结构分块，建立可过滤的标题、全文和向量索引，上传时后台异步处理，前端可查看处理状态和错误。替换文件生成新版本，删除立即取消索引可见性，下载和读取在服务端再次校验。Agent 先按文件名和关键词找文件，然后按页、段落、工作表范围或幻灯片读取小片段。把生成的交付物加入 Sources、以新版本替换、删除共享来源，应通过可审阅的用户动作。 [ChatGPT Projects](https://help.openai.com/en/articles/10169521-projects-in-chatgpt) · [Claude Project RAG](https://support.claude.com/en/articles/11473015-retrieval-augmented-generation-rag-for-projects)

## 文档处理

把“可预览”和“模型可读取”各自落在对应接口。使用隔离的后台转换器，输出带位置的文本块、图片句柄与元信息，按需读或加入索引。文件类型按内容识别，解析时限制解压体积、页数、像素、耗时及内存，保留原件用于下载。禁用宏和外部链接解析。

| 格式 | 建议的处理路径 |
| --- | --- |
| PDF | 可选文本按页提取，保留阅读顺序和坐标。列出每页图片的 bbox、资源标识、页号与重复出现位置，对选中图片提取嵌入图像，记录一基页号与坐标系。保留蒙版，内联图和矢量图走区域渲染。扫描件按需 OCR 并标记。模型仅在多模态路由且用户问题依赖图片时收到选中的图像，答复回指页号。PyMuPDF 常用且有双许可证，嵌入前应选定许可策略，文本与位图抽取也可先评估 pypdf 与 PDF.js。 |
| Word | `python-docx` 依文档顺序提取段落/标题/表格和关系中的内嵌图片。定位用标题路径加段号，页码由转换后的 PDF 提供。需要版面预览时复用 DSH 已有 LibreOffice provider 或 kit。 |
| Excel | `openpyxl` 按需读取工作表和范围，区分公式与缓存数值，保留日期、单位、合并单元格。定位用类似 `Sheet1!B3:F20` 的地址。原始公式以文本表示，分析大表时先列工作表、表头及规模，再取样或在隔离环境运行统计。 |
| PowerPoint | `python-pptx` 提取幻灯片、形状、表格、图片和演讲者备注，输出幻灯片号和形状位置。根据问题读取原始图片或转 PDF 裁剪选中的图表，避免把整套页面一次交给多模态模型。 |

第一阶段应验证中文文本、旋转页、扫描件、图片重复引用、表格公式和缓存值、幻灯片备注，以及文件删除和跨 Project 的权限。 [PyMuPDF 页面](https://pymupdf.readthedocs.io/en/latest/page.html) · [图片提取](https://pymupdf.readthedocs.io/en/latest/recipes-images.html) · [python-docx](https://python-docx.readthedocs.io/en/latest/api/document.html) · [openpyxl](https://openpyxl.readthedocs.io/en/stable/optimized.html) · [python-pptx](https://python-pptx.readthedocs.io/en/stable/api/slides.html) · [DSH Office to PDF](../node_modules/@deepseek-ai/dsh-office-to-pdf/README.md)

## HTTP 与 GitHub

1. **HTTP**。普通网页读取已经可以走 DeepSeek Fetch。确实需要 API 请求时，在独立出网代理上提供结构化 `http_request`，首版只接用户授权的 HTTPS 来源，开放 GET/HEAD 并限定请求与响应大小、总时长和并发。每跳校验域名、解析地址及连接目标，拒绝内网与主机地址。代理仅允许固定参数和少量请求头，认证由代理按授权来源绑定，日志去掉认证与敏感参数。具有外部副作用的请求单独走可审核的工具。libcurl 的协议和重定向选项只覆盖协议约束，目标网络约束由代理和网络策略共同执行。
2. **GitHub**。先接 GitHub App 与用户选择的仓库，默认只读。结构化工具提供仓库元信息、读取指定 ref 的文件、Issues 和 PR 查询。优先用 GitHub REST API。安装令牌由服务端短时签发，限定仓库、权限并按用户授权求交集。工具结果只回传必要内容与永久链接。
3. **Git 命令行**。允许固定语义的克隆、fetch、log、show、diff，由独立临时工作区的受限执行器构造参数，仓库 URL 由 GitHub 授权对象生成。执行器使用干净配置和限定网络，禁止仓库自带的 hooks、递归子模块、自定义传输、外部 diff 与凭据助手，设置时间和磁盘预算，清理工作区。凭据由独立进程按目的地提供，用户文件和 Python 沙箱无法读取。写入、推送和 PR 创建用单独能力，仅在界面中明确目标仓库和分支并确认后执行。

参考 [libcurl 协议限制](https://curl.se/libcurl/c/CURLOPT_PROTOCOLS_STR.html) · [GitHub App 安装身份](https://docs.github.com/en/apps/creating-github-apps/authenticating-with-a-github-app/authenticating-as-a-github-app-installation) · [Git 配置](https://git-scm.com/docs/git-config)。
