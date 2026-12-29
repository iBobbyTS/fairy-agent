# Agent Platform — 需求规格

> 记录 Fairy 各组件及既有客户端的行为要求。
>
> 配套文档 [Agent Platform — 架构与设计](agent-platform-architecture.md)
>
> 范围包括 DSH Chat、统一 WebApp、iOS 客户端及未来的 Ambient / Code 互联。

## 1. 产品目标与范围

构建一个自托管的个人 AI 工作平台。以 ChatGPT Chat 的交互体验为参考，以 DeepSeek Harness（DSH）为 Chat 的执行底层，沿用现有 Portal 和 Gateway，使 Chat、Code、Ambient 在同一入口中协作。

目标不只是复刻 ChatGPT 的外观，还包括完整的会话组织、双搜索、历史消息编辑和重新生成、第一方记忆、精简的 Agent 执行过程，以及跨工作模式的任务委派与资源引用。

### 1.1 产品入口

| 入口 | 定位 | 运行位置 |
| --- | --- | --- |
| Chat | 用户主动发起的问答、讨论、分析和通用 Agent 任务 | 群晖 NAS Docker，DSH Host |
| Code | 各电脑上的原生 DSH Desktop，处理本地开发任务 | macOS / Windows 等各自的电脑 |
| Ambient | 多个面向不同用途的常驻 Assistant，处理持续性、主动性和定时任务 | 群晖 NAS Docker，运行时待定 |
| Port Forward | 访问各电脑上选定的 Web 服务 | 现有远程代理与电脑端连接 |
| WebApp Shell | 上述入口的统一导航、访问和跨模块界面 | Cloudflare / 浏览器 PWA |
| iOS | 通过同一 Portal 提供移动入口，原生系统能力按需增加 | SwiftUI / SideStore |

Chat、Code、Ambient 是平级工作环境，而不是某一模式内部的子功能。Port Forward 是接入工具；WebApp Shell 是入口，不承担各产品的业务逻辑。

### 1.2 当前阶段与文档状态

- **明确需求**：用户已提出或明确修正的功能与约束，优先遵循。
- **设计基线**：此前讨论形成、目前未被否定的合理功能和实现方向；细节可在后续设计中调整。
- **未来范围**：现在需要考虑接口及架构边界，但不要求完成整套功能。
- **待定事项**：没有足够信息确定的具体技术或产品策略，不能作为已完成的能力。

平台包括 Portal、Chat DSH Host 及前端、Ambient、独立 Memory 服务、设备 Bridge 和最小 iOS 客户端。Code 项目记忆不是将指定 Chat Thread 原文提供给 Code 的 Reference 客户端。

## 2. Chat 核心体验

### 2.1 会话导航与管理（CHAT-NAV）

**明确需求：** Chat 应有会话列表，并具备自动命名、自动分组、普通搜索和 AI 搜索等组织能力。不能仅复刻传统按时间排序的 Chat 列表。

设计基线：

- 新建、打开、切换、重命名和管理会话。
- 支持会话历史、历史分页、定位到指定消息，以及会话恢复。
- 支持手动整理、固定、归档、删除等基本管理操作；批量操作、标签、回收站等可按需要逐步扩展。
- 桌面与移动端拥有适合各自空间的导航界面；移动端可收起侧栏。
- 会话拥有稳定标识，允许从其他模块或通知直接打开指定 Thread。
- 会话管理及执行不依赖某个浏览器页面持续打开。

### 2.2 Project 与 Group（CHAT-ORG）

**明确需求：** Project 和 Group 平级。Project 必须由人创建；Group 可以由 AI 创建。自动分组时将所有符合条件的 Project 和 Group 展开为统一候选集合，分组模型看到的候选没有 Project / Group 的类型区分。

| 行为 | Project | Group |
| --- | --- | --- |
| 人工创建 | 是 | 是（设计基线） |
| AI 自动创建 | 禁止 | 允许 |
| 作为自动归类目标 | 是 | 是 |
| 会话导航层级 | 平级 | 平级 |
| 传给分类模型的候选类型字段 | 不传 | 不传 |
| 专属文件、配置、指令 | 可在后续定义 | 不因分组自动获得 |

详细需求：

- 自动分组是跨会话的语义组织能力，不等价于自动命名，也不等价于关键词标签。
- AI 应优先在已有 Project / Group 中寻找合适归属；没有合适目标时可以创建 Group，但不能创建 Project。
- 用户能够人工修正归属、重命名、合并或拆分 Group；应避免自动整理覆盖人工决定。
- 不因 AI 自动归类而授予新的工具权限、文件访问权限或记忆访问权限。
- Project 的配置及记忆生效规则应与单纯的导航归类区分；不得静默修改已经运行中的 Agent 的上下文。

首轮执行前完成归类；记忆归属随手动调整而改变。多标签、周期性重新分类和 Group 升级不属于本次记忆调整。

### 2.3 双搜索（CHAT-SEARCH）

**明确需求：** 同时提供普通匹配搜索和 AI 搜索，二者均为正式产品能力。

| 普通搜索 | AI 搜索 |
| --- | --- |
| 关键词、精确匹配、部分匹配 | 自然语言和语义匹配 |
| 搜索标题、消息正文等 | 跨会话查找相关讨论、决策和信息 |
| 结果可预测，不需要 LLM | 模型生成关键词，向量召回，再由模型选择经验证的原文 |
| 搜索可见消息全文 | 两次模型请求均注入可见长期记忆，不注入近期会话 |

设计基线：两个模式可共用搜索入口与基础索引，但具有独立的行为。搜索结果必须能定位到原始 Thread 和具体消息。用户入口不直接暴露纯向量模式；AI 搜索返回可追溯原文，不生成综合回答。中文搜索应被支持。

搜索以用户可见对话为主要语料，不应默认将思考正文、工具参数等内部执行记录作为普通 Chat 搜索内容。历史分支的索引、可见范围、更新和失效规则需明确；编辑、删除、归档不能造成意外的数据泄露或陈旧引用。

### 2.4 消息流与内容渲染（CHAT-RENDER）

**明确需求：** 消息流需要支持流式渲染、数学公式、代码块和 Intelligent UI，并具备完整的附件能力。

设计基线：

- 普通用户消息与 Assistant 正式回答，按会话时间线显示。
- Markdown、列表、表格、链接、引用、行内代码、代码块、语法高亮和复制代码。
- 行内及块级数学公式。
- 图片、文档及其他受支持附件的展示、预览、下载；按媒体类型使用适当渲染器。
- 支持结构化内容和 Intelligent UI，不把所有输出强行转换为一段 Markdown。
- 支持流式文本、未闭合 Markdown / 代码块 / 公式的增量呈现；避免布局跳动、闪烁和全历史重复渲染。
- 支持自动滚动与用户阅读历史时的滚动保持；长会话需要分页及必要的渲染性能优化。
- 支持空状态、加载中、失败、中断和恢复等状态。

### 2.5 Intelligent UI（CHAT-GENUI）

Intelligent UI 是消息内容的一种正式类型，不是聊天界面之外的孤立演示。

设计基线：支持受控的图表、表单、按钮、输入组件、结构化结果卡片和其他交互式内容。组件可拥有本地状态，并通过受控操作回传用户输入；需要明确组件的持久化、历史回放、版本及安全边界。模型生成内容不能直接获得任意浏览器执行权限、文件权限或平台管理权限。

待定：采用何种 DSL、组件库、持久化格式，是否以及如何支持沙箱中的自定义应用。

### 2.6 输入区和附件（CHAT-COMPOSER）

设计基线：

- 多行文本输入、发送、停止生成、键盘快捷键、会话草稿。
- 模型选择和推理强度。模型执行复用 DSH 底层模型路由。
- 选择、粘贴、拖拽附件，展示上传状态、移除、重试和预览。
- 模型运行中可继续输入。排队的消息在下一轮发送，插入的消息在当前运行的可用步骤边界交给模型。保留停止生成操作。
- 支持跨系统 Assistant 引用及任务委派入口（例如 `@江浙上海`）。

待定：提示词库及高级每会话参数的具体范围。

### 2.7 编辑与重新生成（CHAT-BRANCH）

**明确需求：** 自行实现历史用户消息编辑和 Assistant 回复重新生成；当前不能依赖 DSH 提供完整的 ChatGPT 式原生功能。

- 编辑某条历史用户消息，需要从该位置建立新的后续上下文，而不是只修改 UI 显示。
- 重新生成某次回复，需要在对应父上下文重新执行模型/Agent；不能把它当成普通的追加消息。
- 原有历史版本应当保留，支持切换分支；新版本与旧版本不能相互覆盖。
- 消息和分支必须有稳定标识，使外部引用能定位到明确的版本。
- 重新生成或编辑不会自动撤销此前已经执行的外部工具副作用，例如文件修改、发送消息或外部 API 写操作；危险的重复执行需要明确处理。

技术待验证：DSH 能否从指定历史位置重建上下文、创建 Fork 或导入所需消息和运行记录；如需额外 Host 适配，则由 Chat 插件实现，不能只靠前端伪造分支。

### 2.8 执行过程与详情（CHAT-EXEC）

**明确需求：** 默认界面不能展示所有思考过程及工具调用细节。简洁不是 CSS 隐藏，而是从传输层避免发送不必要的数据。此前设想的实时详细模式已取消。

| 数据 | 简洁实时消息流 | 已完成事件按需展开 |
| --- | --- | --- |
| 用户消息、Assistant 正式回答 | 传输；回答流式更新 | 正常历史记录 |
| 思考正文 | 不传输 | 仅已完成、可获得且允许展示的记录 |
| 工具调用 description | 传输；作为工具调用的默认展示 | 可保留 |
| 工具名以外的调用细节、参数、结果、日志 | 不默认传输 | 已完成后按需读取 |
| 执行状态 | 最小必要状态 | 可提供详细记录 |
| 审批、Agent 的必要用户提问、错误提示 | 必须保留必要实时交互 | 历史按需查看 |

补充约束：

- 仅提供已经完成的思考事件或工具调用的展开功能；不提供未完成事件的详情实时订阅。
- 默认工具调用只显示 description，以及 UI 所需的最小状态；完成后才提供展开入口。
- 展开一条事件时，Host 按需返回该事件的详情。折叠、未展开、预加载历史列表时不应提前传输详情。
- 可以将多个工具调用或 Subagent 事件适当聚合，避免时间线被低层事件淹没。
- 用户审批等必要交互不能因精简模式而消失。审批所需内容属于独立交互数据，而不是默认工具详情泄露。
- 只能展示 DSH / Provider 实际记录、允许访问的思考数据；不要求重建不可获得的内部推理。

验收应检查真实网络数据，而不只是检查页面是否隐藏了文字。

### 2.9 其他 Chat 基础能力（CHAT-BASE）

设计基线包括响应式布局、可访问性、快捷键、错误处理、断线重连、页面刷新后恢复执行状态、会话切换时的状态一致性、附件与代码预览、设置等。消息操作除编辑和重新生成外，可包括复制、引用、反馈、导出等；具体范围按实际需要逐步确定。

### 2.10 模型与搜索凭据（MODEL-ACCESS）

**明确需求：** Model Management 是 Fairy 全系统唯一的模型与搜索凭据持有者、刷新者与分发者。供应商配置、provider key 与 Codex 登录都在部署时完成；前端 Model 面板只管理各应用的模型权限、默认模型与搜索供应商顺序。provider key 从部署环境写入 Model Management 的凭据库，Codex 的浏览器 OAuth 在部署机完成并由部署脚本传入 Model Management 容器；轮换 key 或重新授权均重跑部署步骤。升级后已保存的 key 与模型分配继续生效。

- 面板只保留 Model access 与 Search Provider，不再提供 Model providers、API key 或 Codex 登录。Model access 分 Chat、Ambient、Memory 三列，各自选择模型与默认模型；Memory 仅可分配具备有效上下文窗口的受支持模型，含已登录的 Codex。Search Provider 是一份可拖拽的全局顺序，只读展示可用状态；调整后所有会话从下一轮起按新顺序执行。
- Model Management 向三个独立的 Docker 卷发布只读投影，Chat、Ambient、Memory 各自只读挂载对应卷。Chat/Ambient 投影包含模型目录、provider 配置、搜索策略与只含短期 access token 的 Codex 凭据；Memory 投影包含选中模型、推理档位、`contextWindow` 和对应的调用凭据，见[模型投影](../../model-management/README.md#read-only-projections)。消费者永远拿不到 Codex refresh token。Chat、Ambient 与 Memory 直连供应商，不实现模型网关。
- Search Provider 包括 Codex（`web_run`，含抓取）与 DeepSeek（`web_search` 与 `web_fetch`）。DeepSeek 的可用性只取决于是否配置 DeepSeek 官方 key，与模型分配无关。每个新轮次和每个模型步前按当前顺序选择第一个可用项；两个都不可用时不给搜索与抓取工具。
- 首选请求失败（网络错误、超时、HTTP 非 2xx 含 401/429；用户 abort 与零结果不算）时，失败结果追加面向模型的 `Try again with {下一工具名称}`，同一轮下一步换入第二选项，且 Chat 与 Ambient 都将该 provider 标记一小时不可用；每次失败重新计时。冷却到期后下一步直接换回首选，不探测。不可用标记在本地持久化并尽力上报 Model Management；Model Management 不可达时本地保留，恢复后合并，取最晚的恢复时间。
- 在 Codex 登录有效时，`imagegen` 对所有 Chat 与 Ambient 模型开放，复用 Codex 凭据，生成图片作为会话附件交付并可查看、下载，不写工作区。`audio_understanding` 与 `video_understanding` 不进入 Chat/Ambient 的允许列表。
- Model Management 停机时，Chat、Ambient、Memory 继续使用最后一次投影工作；Codex 只在 access token 过期前可用，过期后至 Model Management 恢复前不可用，其他 provider 不受影响。Codex 处于 signed-out 或 reauth-required 时，Codex Search 缺席、Codex 模型从目录消失、`imagegen` 不可用；重跑部署登录步骤恢复。

## 3. 记忆系统（SHARED-MEMORY）

统一私人助手按产品、工作单元整理证据，按使用端组合上下文。不同产品不重复巩固彼此注入的记忆。原始历史、任务及索引保留在各自产品。服务端保留主题正文、整理偏好及必要的调度和去重信息；暂存的生成输入成功后清理。

普通聊天自动使用适用记忆，服务失败不阻止聊天。用户可以查看、搜索、纠正、删除或更新未来整理偏好，不需要每轮手动加载工具。取消项目共享/独立空间开关。自动分组不授予新权限。详细行为、优先级与验收依据见[统一记忆](unified-dreams.md)。

## 4. Ambient 的产品方向（AMBIENT）

**明确需求：** Ambient 是规划中的常驻 Agent 工作环境，复用 Chat 所用的 DSH 基础镜像，采用独立 profile、进程、数据和由 Model Management 发布的只读凭据投影。具体调度机制留待实现。

- 支持多个用途独立的 Assistant，而不是只有一个全局常驻 Assistant。
- 预期用途包括江浙上海事务、APS 工作、游戏信息整合、日常事务处理等。
- 每个 Assistant 应有独立身份；各自的任务、配置、运行状态和私有/共享记忆规则可以不同。
- 用户可以与某个 Ambient Assistant 聊天，并把 Chat 和 Ambient 之间的任务委派作为自然交互的一部分。
- Ambient 与 Chat 部署在同一 NAS 上的 Docker 环境中，但生命周期及业务数据相互独立。

未来详细设计才确定定时任务、事件驱动、自主任务循环、Assistant 的创建与配置、Worker 管理、运行状态展示、通知、任务权限和执行框架适配。当前阶段只需让 Chat 不阻碍这些能力的接入。

## 5. Chat ↔ Ambient 任务委派（INTEROP-DELEGATION）

双向委派是当前明确的跨产品交互需求。它不是两个产品之间无条件同步消息，也不是共享一个 DSH Session。

### 5.1 Ambient → Chat：委派复杂问题并等待结果

用户与某个 Ambient Assistant 讨论一个比较复杂的问题，Assistant 判断更适合交给 Chat 回答：

1. Ambient 调用 `createConversation` 创建新的 Chat Thread 并启动回答，或者调用 `requestTurn` 向已有 Chat Thread 提交新一轮任务并触发执行。
2. Ambient 界面显示正在等待 Chat 回答的状态或动画。
3. Chat 独立执行任务；Ambient 无须维持一个占用 LLM 的等待请求。
4. Chat 完成后，Ambient 界面显示完成状态和目标 Thread 链接。
5. 点击链接可以在当前 Ambient 界面弹出 Chat Thread，也可进入完整 Chat 界面继续交流。

需要保留任务来源、目标 Thread 和对应执行的关联关系，并处理失败、超时、中断及断线恢复等基本异常。

### 5.2 Chat → Ambient：交接后续任务

用户在 Chat Thread 中表达“这个任务之后让 `@江浙上海` 接管”之类的请求：

1. Chat 向指定 Ambient Assistant 提交消息及必要的任务上下文，并触发 Ambient 的回答/执行。
2. Chat 可显示任务已交接或接受的确认。
3. Ambient 的后续回答直接面向用户，在 Ambient 界面显示。
4. Chat 不需要等待、分析或转述 Ambient 的最终回答；不会为此额外启动一轮 Chat 模型调用。

这是交接任务，而不是把目标 Assistant 的完整运行上下文返回给 Chat。提交的上下文范围和权限必须明确。

### 5.3 当前不要求的能力

不将“仅向 Thread 投递一条消息但不触发模型”作为当前必需接口；此前提出的 `appendMessage` 仅为未来可能的扩展。也不要求自动同步全部聊天记录、统一调度中心或多个 Agent 在同一 Thread 内无限循环委派。

## 6. Code → Chat Reference（INTEROP-REFERENCE）

**明确需求：** 在电脑上运行的 DSH（Code）可以引用用户指定的 Chat Thread。相关工具应能够获取该 Chat 的用户消息和 Assistant 正式回答。

| 内容 | 是否允许进入 Code Reference |
| --- | --- |
| 用户可见的用户消息 | 是 |
| 用户可见的 Assistant 正式回答 | 是 |
| 必要的会话标识、消息顺序及版本信息 | 可提供 |
| 思考过程 | 完全不进入 Code |
| 工具调用、参数及工具结果 | 完全不进入 Code |
| 系统提示词、内部记忆注入及运行时执行记录 | 不提供 |

- 通过 Chat 的受限资源接口获取内容，而非读取 DSH 内部 Session 全量记录或整个数据库。
- 需要明确用户所引用的是哪个 Thread、分支及消息范围；支持稳定版本的引用是设计基线，避免历史编辑影响既有引用的可追溯性。
- Reference 不是把 Chat Agent 的执行状态导入 Code，也不意味着 Code 自动拥有访问全部 Chat 的权限。
- 先在 Chat 侧准备接口和内容边界。完整 Code 端工具插件与记忆接入留待后续设计。

## 7. 统一 WebApp、远程访问与部署（PORTAL）

### 7.1 明确需求与现有基础

Fairy 在 [fairy-agent-system](https://github.com/fairy-agent-system) 下按组件维护。保留现有服务身份和数据，单套生产允许在空闲时短暂重启。生产入口见[发布手册](release.md)。

- WebApp 基础入口仅管理统一导航、路由、远程访问及跨模块界面，不直接实现 Chat 的业务 UI。
- 保留 Chat / Code / Ambient / Port Forward 入口。Code 继续接入各电脑现有的 DSH Desktop；Port Forward 继续访问各电脑选定的 Web 服务。
- Chat、Ambient 的复杂前后端独立开发；两者后端都运行于群晖 NAS Docker。
- 统一 WebApp 支持从 Ambient 或 Chat 打开其他模块的资源，包括在 Ambient 中弹出 Chat Thread。
- 延续现有 Cloudflare Access、Tunnel/VPC、HTTP/WebSocket 代理、设备状态、必要的 Desktop 启动与通知、Port Forward 等已有功能，重构不应无意造成回归。
- 延续移动端/PWA 体验，包括移动键盘、滚动、安全区域、返回导航和文件下载。iOS 通过 SideStore 安装，复用 Portal，支持通过 Cloudflare Access 登录。原生桥接分阶段接入。

### 7.2 部署设计基线

- Chat 与 Ambient 的 UI 作为原生模块集成到统一 SPA，而非用 iframe 作为主要集成方式；仍保留独立构建和局域网运行的能力。
- Code 继续采用 iframe 嵌入原生 DSH Desktop UI；Port Forward 保留代理和直接页面打开方式。
- Worker 发布 Portal 壳，经 NAS Tunnel/VPC 访问生产 Chat 的浏览器模块、API 和实时连接。
- NAS 上 Chat 与 Ambient 使用同一 DSH 基础镜像，各自启动原生 profile 并使用独立数据卷。两者可通过内部网络协作。
- NAS 镜像由操作机按目标架构构建，通过 SSH 或私有传输上传，生产应用由操作者触发。Worker 由 Web 仓 `main` 自动发布。DSH 插件手动更新。
- 后端服务间使用独立服务身份和访问权限；与浏览器登录认证分开。
- Code、Port Forward 与含有记忆/Chat 数据的 WebApp 需要明确 Origin 和信任边界；iframe 本身不能充当安全隔离的保证。

## 8. 工程与架构约束（ENG）

**明确需求：** Chat 的开发以 DSH 插件为基础，内部最好拆分为解耦模块，而不是一个庞大的插件或直接修改 DSH Core。

设计基线：

- 复用 DSH Agent Loop、模型路由、工具、Session、插件生态等适合复用的能力。
- Chat 后端以 Host Plugin 实现自身服务及专用 API；独立前端消费 Chat 的精简数据投影。
- UI 与业务服务分离；所有核心业务功能应可在无 UI 的情况下运行。
- 支持局域网本地访问和经 Cloudflare 的远程访问，Cloudflare 不是 Chat 或 Ambient 的强制运行依赖。
- 逻辑模块、DSH 插件包、仓库和 Docker 容器不强制一一对应。优先模块化，避免过早微服务化。
- Chat、Ambient、Portal 和独立 Memory 通过公开接口协作，各自管理内部状态和数据库。
- 记忆、远程接入及未来的其他公共服务应有明确所有者；共享服务不变成所有产品都依赖的万能业务中心。

### 8.1 组件边界

仓库、工作目录和发布归属见[架构文档](agent-platform-architecture.md#21-仓库)。

各运行组件应保留独立构建、配置、发布和回退路径。现有 Cloudflare 和设备更新入口需与已安装版本兼容。当前 iOS 版本通过系统 Safari 视图完成需要 passkey 的 Access 登录，在该视图内使用登录会话。接入原生桥接前，受信 Portal 必须与设备内容和被转发页面分属不同浏览器 Origin。

## 9. 验收重点与未定范围

| 需求场景 | 最小验收结果 |
| --- | --- |
| 新 Thread 自动组织 | 统一 Project/Group 候选；AI 可归类且不能创建 Project；人工决定不被无意覆盖 |
| 普通与 AI 搜索 | 两种检索语义不同；结果可以定位原始消息 |
| 流式消息 | Markdown、公式、代码与结构化内容正确呈现，切换/刷新可恢复 |
| 编辑/重新生成 | 新分支使用正确的历史上下文，旧分支保留 |
| 精简执行 | 网络中不默认出现思考正文、工具参数/结果；仅完成后按需查询；审批不受影响 |
| 记忆 | 可自动使用、独立管理、选择性共享；关闭时 Chat 基本可运行 |
| Ambient 委派（未来联调） | 等待状态、完成链接及 Thread 弹出；反向交接无需 Chat 等待最终回答 |
| Code 引用（未来联调） | 只取得授权的用户消息、Assistant 正式回答及必要元数据；无思考或工具记录 |
| Portal | 统一导航，独立模块构建，原有 Code/Port Forward 及远程访问不回归 |

仍待专项设计的范围包括 Ambient Runtime 和调度、完整 Code Reference 客户端、跨产品记忆共享及 Web Origin 隔离。iOS 接入原生桥接和移除登录后的 Safari 工具栏也分别安排验证。
