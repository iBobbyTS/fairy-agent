# Fairy 平台 — 架构与设计

> [统一工作区](../../README.md) · [多端演进](client-architecture.md) · [发布手册](release.md)
>
> 配套文档 [Fairy 平台需求](agent-platform-requirements.md)
>
> 文档记录当前仓库与客户端边界。跨产品记忆以[统一记忆说明](unified-dreams.md)为准；生产状态另见发布记录。

## 1. 架构目标

构建统一入口、独立运行、按需互联、选择性共享的个人 AI 工作平台：

- Chat 以 ChatGPT 的用户体验为参考，采用 DSH 作为 Agent 执行底层。
- Code 保留各电脑已有的 DSH Desktop 及本地工作环境。
- Ambient 与 Chat 共用 DSH 基础镜像，各自运行一个原生 profile。
- 独立 Python Memory 按产品角色提供 Dream。Chat 管理近期摘录及长期记忆的用户入口。
- Portal 提供统一 WebApp、认证、远程连接与跨模块导航。iOS 客户端通过同一个 Portal 提供这些入口。

### 1.1 设计原则

| 原则 | 设计约束 |
| --- | --- |
| DSH Native First | 优先复用 DSH Runtime、Session、工具、模型路由和插件生命周期；尽量不修改 DSH Core。 |
| Headless First | Chat 和 Ambient 的业务操作不依赖浏览器页面或前端组件存活。 |
| Product Independence | Chat、Ambient、Code 各有数据所有权、独立生命周期与配置。 |
| Runtime-agnostic services | 公共服务使用明确的接口，独立于具体运行时和产品。 |
| Local First, Remote Accessible | 权威业务数据保存在自己的 NAS 或电脑；Cloudflare 负责接入及分发，不承担核心 Agent 业务。 |
| Explicit Interoperability | 跨产品协作通过显式资源引用、任务委派与授权接口，不直接共享运行时内部状态。 |
| Selective Context Sharing | 不默认共享全部历史、工具记录和记忆；按用途与权限读取。 |
| Progressive Data Loading | 实时仅传输必要内容，完成后的执行详情及附件按需获取。 |
| Single Source of Truth | 每类业务数据有唯一权威所有者；不创建相互竞争的状态系统。 |
| Modular, Not Microservices | 逻辑解耦优先，仓库、插件、进程、容器边界不强制一一对应。 |
| Demand-driven Extraction | 新公共服务只有存在实际跨产品需求才提取，不提前搭建通用调度中心或消息总线。 |
| Future Integration | 现在定义足以支持未来接入的边界，而不提前锁定尚未设计的 Ambient 与记忆模型。 |

## 2. 整体架构

```mermaid
flowchart TB
    Browser["Browser / PWA"] --> Portal["Portal · Cloudflare Access + Worker"]
    iOS["iOS · SwiftUI / WebKit"] --> Portal
    Portal -->|Chat API / Stream| Chat["Chat · NAS Docker · DSH Host Plugins"]
    Portal -->|Ambient API| Ambient["Ambient · NAS Docker"]
    Portal -->|Connector API| Connector["Connector · NAS Docker"]
    Ambient -->|fairy-services| Connector
    Portal -->|Code iframe via Tunnel| Code["Code · DSH Desktop on each computer"]
    Portal -->|Web service proxy| Ports["Port Forward · computer services"]
    Chat -->|Chat 证据和管理| Memory["Memory · Dream API"]
    Ambient -->|独立助手活动| Memory
    Code -->|当前项目新增会话| Memory
    Chat <-->|fairy-services| Ambient
    Chat -->|fairy-services| Connector
    Code -.->|Future read-only Chat Reference API| Chat
```

Chat、Gateway 和设备 Bridge 各自运行。虚线标出可选本地路径和未来的产品互联。

### 2.1 仓库

[Fairy 单仓](../../README.md)统一开发源码；组件保留独立构建、运行身份和回滚边界。以下路径相对仓库根，线上版本仍以生产台账为准。

| 目录 | 职责 |
| --- | --- |
| [`web-frontend`](../../web-frontend) | Svelte Portal、Cloudflare Worker、路由、通知 |
| [`ios-app`](../../ios-app) | SwiftUI 壳、WKWebView、Cloudflare Access 登录 |
| [`chat`](../../chat) | Chat UI、Host、资源与记忆接入、NAS 环境、文档解析、执行器及 DSH 基础镜像 |
| [`memory`](../../memory) | 独立构建的 Python Dream 服务及 SQLite 持久化 |
| [`model-management`](../../model-management) | Fairy 全系统唯一的模型与搜索凭据持有者、Codex OAuth 刷新者与分发者：持有部署时写入的 provider key、Codex 登录、模型分配和搜索顺序，向 Chat、Ambient、Memory 发布只读投影。Model 面板只管理 Model access 与 Search Provider。 |
| [`dsh-remote-host`](../../dsh-remote-host) | Mac 和 Windows 设备桥接、DSH 插件及平台安装工具 |
| `platform-docs`、`organization` | 平台需求、架构与发布说明，以及组织入口 |
| `ambient`、`connector` | 独立的助理与触发器服务、外部账号与事件服务。文件和交付继续由 Chat 管理。 |

Ambient 使用 Chat 构建的固定版本 DSH 基础镜像和同一提交的执行客户端。Chat 和 Ambient 各自启动原生 DSH profile，使用独立进程和数据卷。

### 2.2 技术栈和发布边界

JS/TS 组件使用各自的 npm 锁文件。Web 与 Chat 使用 Svelte、TypeScript 与 Vite。DSH 插件按现有宿主的 ESM 装载方式构建。独立 Memory 保留 Python 与 SQLite。iOS 使用 XcodeGen 生成 Xcode 工程，由独立脚本构建 SideStore IPA。

Gateway 与 Portal 壳由 Cloudflare Worker 发布。生产 Chat API、Chat 浏览器模块和模型设置通过各自的 NAS 绑定访问。Chat、文档与执行器、模型管理分别使用 NAS Compose 或其控制器的版本化发布。独立 Memory 使用自己的镜像和数据卷。DSH 插件由用户手动更新。参见[发布手册](release.md)。

Model Management 是 Fairy 全系统唯一的模型与搜索凭据持有者、刷新者和分发者。部署时把 provider key 写入它的 DSH 凭据库并持有 Codex OAuth 凭据；它每 60 秒检查 Codex 登录，在 access token 距过期不足 20 分钟时刷新。它向 `fairy-models_chat`、`fairy-models_ambient` 和 `fairy-models_memory` 三个卷发布只读投影：前两份（0600，uid 1000）包含模型目录、provider 配置、Search Provider 顺序与冷却状态以及只含短期 access token 的 `codex-auth.json`（不可用时删除），第三份（0640，Memory 通过专用组只读）只发布 Dream 选用的模型、上下文窗口、推理档位和调用所需配置，使用完整的模型端点和 API 密钥或短期 Codex 授权。Chat、Ambient 与 Memory 各自只读挂载对应卷，直连供应商；消费者拿不到 Codex refresh token，也不经过模型网关。Model Management 停机时，各服务沿用最后一次投影继续工作，Codex 能力在 access token 过期后等待它恢复。

Chat 与 Ambient 在每个新轮次和每个模型步前，按全局顺序选择首个可用的 Search Provider；首选请求失败时在同一轮切到下一选项并冷却一小时，到期后下一步直接换回。Codex 登录有效时，`imagegen` 对所有 Chat 与 Ambient 模型开放并作为会话附件交付，不写工作区；`audio_understanding` 与 `video_understanding` 不开放。Chat、Ambient 与 Model Management 固定使用 DSH `0.3.0-rc.2`（Cordis ~4.2.0），运行时要求 Node `^24.22.3 || >=26.13.1`。Chat 与 Ambient 通过 `AgentToolRegistry` 按轮次设置受限工具并在步骤或轮次结束时清空（`0.3.0-rc.2` 不再按旧式 `tools.register({when})` 过滤）；`web-deepseek-api` 使用 `searchApiKeyEnv` 与 `fetchApiKeyEnv` 读取搜索凭据，`apiKeyEnv` 会被忽略。Codex 模型、Codex Search 与 `imagegen` 由 `dsh-codex` fork 提供，其中 `credentialRefresh: external`、`searchPolicy: external` 与 `imagegenOutput: attachment` 为 opt-in，默认行为保持不变；fork 导出 `refreshOpenAICodexCredential()` 与 `refresh --json` 供所有者刷新，并用 `searchEnabled()`、`searchReady()` 暴露当前搜索偏好与就绪状态。

### Agent 运行时选择

当前保留固定版本的 DSH，不把 Desktop 的升级节奏绑定到服务端。Fairy 已拥有任务调度、项目归属、授权决策、检索和记忆，但替换 DSH 不只是更换推理 SDK。Chat 的分叉依赖会话日志边界和继承事件，记忆撤回与压缩依赖可见事件面；Ambient 的常驻会话按轮次装载授权工具。设备的工作区、委派和通知还依赖 Desktop 的服务。为消除插件接口变动而同时替换它们，会把一次适配变成历史数据、权限和副作用重放问题。

Memory 直接消费模型投影，不需要 Agent 循环。模型接口或设备插件需单独升级时，以各自版本上的实际调用和隔离会话验证为准。如果固定版本阻塞必要功能或不能满足安全要求，再评估切换。替代实现的关键对照是历史会话恢复与精确分叉、工具权限按轮撤回、压缩后不复活已移除内容、恢复时不重放外部写入。

提示词优先稳定不随任务改变的规则，随后是模型、助手、授权和任务相关内容。Chat 的日期、资料可用状态与自动记忆属于运行时快照。Ambient 的普通任务只在输入中出现；处理 Connector 事件或子任务结果时，可信任务单独放在系统段，外部内容只作证据。Code 在固定规则及工具说明之后单独注入本项目笔记。缓存复用不得以保留失效材料为代价，实际命中量以供应商回执为准。

## 3. 组件依赖与客户端边界

### 3.1 共享源码

- [共享 UI](../../packages/ui/README.md) 是 Portal 和 Chat 的主题来源。构建按各组件的导出清单生成输入。
- [Portal–Chat 契约](../../packages/contracts/chat.ts) 定义挂载、语言及导航类型；生产者、消费者独立构建，仍需验证混版本行为。
- Portal 注入导航能力并装载 Chat 构建的浏览器模块。Chat 自己维护会话和渲染，独立运行时使用自己的导航；各服务通过公开 API 访问同伴服务的数据。
- 共享契约保持低依赖。产品组件通过 Portal 注入的导航完成跨界面交互；各运行时的内部类型、持久化模型和会话控制器由对应产品维护。
- 规划中的 Ambient 自己管理 Assistant、调度和任务状态。它使用共用 DSH 基础镜像并挂载自己的数据卷；Chat 与 Ambient 可以通过各自的 API 委派任务。
- Wrangler 配置由 `web-frontend` 维护。设备安装入口由 `dsh-remote-host` 维护。

### 3.2 iOS 客户端

当前 IPA 使用 SwiftUI 管理持久化 WKWebView，加载生产 Portal。Cloudflare Access 将主页面导航到团队登录域时，打开系统 Safari 视图，以便使用系统 passkey 面板。通过该视图登录时，Portal 继续使用同一个浏览器会话。客户端当前没有注册 JavaScript 消息桥接，Chat、Code 和 Port Forward 均使用 Portal 的页面。

登录后回到无 Safari 工具栏的界面，需要单独验证 Access 登录会话与 WKWebView 的衔接。后续 Web 和 SwiftUI 可共享设计变量、路由和经版本化的协议，各自使用平台组件。附件选择、预览和系统分享是原生能力的候选。

启用桥接前，先把可调用原生能力的 Portal 与 DSH、端口转发内容放在独立的浏览器 Origin 下。原生侧只处理受信主 frame 的明确请求，设备及转发页面通过无桥接视图访问。

## 4. Chat 的架构选型

### 4.1 最终基线：独立前端 + DSH Host Plugin

早期方案曾考虑通过 DSH Client Slot 替换现有 UI。考虑到最终需求包括精简数据传输、历史分支、第一方记忆、独立会话组织以及跨产品 Thread 弹窗，当前推荐基线更新为：

```mermaid
flowchart TD
    UI["Chat UI · Svelte / TypeScript"]
    Client["Chat Client API / State Store"]
    Host["Chat Host Plugin"]
    Core["Conversation / Branch / Organizer / Search / Reference / Delegation"]
    Stream["Compact Stream Projection + Completed Detail API"]
    Adapter["DSH Adapter"]
    DSH["DSH Runtime · Agent Loop / Session / Tools / Model Routing"]
    UI --> Client --> Host
    Host --> Core
    Host --> Stream
    Core --> Adapter
    Stream --> Adapter
    Adapter --> DSH
```

Chat 服务通过 DSH 插件接入 DSH 生命周期。Chat UI 可独立运行，也可作为浏览器模块挂载到 Portal。

可以复用 DSH 原有客户端中适合独立使用的模型、会话和流式状态逻辑，但不能无条件依赖会向浏览器广播完整事件的原生数据流。是否能直接复用某些 Client Service，必须通过实际源码和网络协议验证。

参考项目（仅作为组件/实现参考，并非既定依赖）：

- [`assistant-ui`](https://github.com/assistant-ui/assistant-ui)：参考 Composer、Thread、消息操作和外部状态适配。
- [`vercel/chatbot`](https://github.com/vercel/chatbot)：完整轻量 Chat UI、流式及结构化渲染的参考。
- [`LibreChat`](https://github.com/LibreChat-AI/LibreChat)：完整聊天产品功能参考，不默认整体 fork 其服务器及数据模型。
- DSH 原生客户端、客户端插件示例，以及早期讨论过的 `dsh-focus-chat`、`dsh-better-sidebar` 等：研究会话投影、插件生命周期、渲染与交互扩展。

不预先锁定整仓 fork 或某个组件库。选择时需验证许可证、可独立嵌入、状态适配、流式渲染及第三方工具卡片支持，不假定原生 Slot 注册的组件可以无损迁移。

### 4.2 前端模块

| 模块 | 职责 |
| --- | --- |
| App Shell（Chat 内部） | Chat 自身侧栏、导航、布局；外层 Portal 不重复实现 |
| Conversation Timeline | 消息顺序、分组、分支导航、分页、自动滚动和长列表渲染 |
| Message Renderer Registry | Markdown、数学公式、代码、媒体、附件、结构化内容、Intelligent UI |
| Execution Renderer | 最小工具描述、运行状态、完成后的详情展开及审批交互 |
| Message Actions | 编辑、重新生成、复制、引用等操作 |
| Composer | 草稿、文本、附件、模型与推理强度、排队和插入消息、运行控制和 `@Assistant` 委派 |
| Organizer UI | Project / Group 列表、手动管理及自动分类结果 |
| Search UI | 普通匹配、AI 搜索、搜索结果及消息定位 |
| Auxiliary Panels | 文件/媒体预览、结构化内容与设置等 |

UI 应输出可单独嵌入的组件，例如 `ChatApp`、`ChatThread`、`ChatSidebar`、`ChatComposer`、`ChatSearch`，而非只能在某个固定路由下运行的单体页面。`ChatThread` 必须可以在 Ambient 的资源弹窗中复用。

### 4.3 Host 业务模块

| 模块 | 职责与依赖 |
| --- | --- |
| `conversation` | Chat Thread 的生命周期、权威会话映射及消息定位 |
| `dsh-adapter` | 与 DSH Session、Agent、模型路由、工具、事件和附件交互 |
| `branching` | 历史编辑、重新生成、分支及版本关联 |
| `streaming` | 向 UI 提供精简历史及实时数据投影；仅允许按需读已完成事件详情 |
| `organizer` | Collection、自动命名/归类、人工覆盖策略 |
| `search` | Chat 普通匹配与语义索引、检索、来源定位 |
| `attachments` | 附件管理与访问控制，必要时复用 DSH 已有能力 |
| `reference` | 提供内容受限的 Chat Thread 读取接口 |
| `delegation` | 提交任务、接收委派及状态跟踪 |
| `contracts` | Chat 维护自己的内部数据定义，并从 `packages/contracts` 使用公共契约 |
| Chat Memory | Chat Host 选择单元、维护近期上下文、提交证据及代理管理 |

产品模块通过明确的服务接口交互，可利用 DSH/Cordis 的 Service 注册与注入机制（具体可行性待验证）。不通过读取其他模块私有数据库表来实现协作。

## 5. 数据所有权与会话模型

### 5.1 权威数据划分

| 数据 | 所有者 |
| --- | --- |
| DSH 原生运行记录、Session 执行状态 | DSH Runtime，由 Chat Adapter 使用 |
| Chat Thread、版本树、Thread 与 Session 的映射 | Chat |
| Project、Group、成员关系、人工分类策略 | Chat |
| Chat 普通及 AI 搜索索引 | Chat（派生数据） |
| Ambient Assistant、任务、调度、原始工作记录 | Ambient |
| 跨产品长期记忆、版本、证据关系和角色视图 | Memory 服务 |
| 模型与搜索凭据、Codex OAuth 刷新令牌、模型分配和全局搜索顺序 | Model Management；Chat 与 Ambient 只保留各自投影与本地冷却标记 |
| 浏览器导航、设备代理、远程访问及推送接入状态 | Portal |
| 电脑本地开发文件与 Code 会话 | 各电脑 DSH |

Chat 的数据投影、搜索索引及必要的分支记录可以持久化，但不能让前端、Chat 自有存储和 DSH Session 同时各自无约束地决定同一个运行状态。必须明确每个字段和状态的权威来源，并通过事件/快照恢复派生视图。

### 5.2 Thread 与 Branch

建议保留以下逻辑实体（字段为契约设计方向，非最终数据库 Schema）：

```text
Thread
  id
  title
  current_branch_id
  collection_membership
  created_at / updated_at

Branch
  id
  thread_id
  parent_branch_id
  fork_point
  runtime_session_ref
  revision

Message
  id
  branch / parent relationship
  role
  actor_ref / provenance
  ordered content parts
  status

ExecutionEvent
  id
  execution_ref
  kind
  description
  status
  completed_at
  detail_ref
```

这些实体用于表达 Chat 的产品语义，不要求把所有 DSH 原始事件复制到自建数据库。DSH 的 Turn、Step、Tool Call、Subagent 等语义通过 Adapter 和投影保留，不应强行压缩成普通 user/assistant 字符串。

历史编辑和重新生成均建立新分支，从对应父上下文执行，保留原有结果。UI 通过版本导航切换分支；外部引用能够固定到特定版本。原执行产生的外部副作用不会随分支切换自动回滚。

重要待验证：原生 Session Fork 能否满足精确历史位置的分叉；如果不能，需要通过 Host 层重建或导入必要上下文。应验证摘要压缩、工具调用关联和执行状态如何影响分支重建，并明确旧分支对索引和记忆的影响。不能只修改展示层消息记录。

## 6. Project / Group 的统一组织模型

使用统一的 `Collection` 抽象，而不是两套平行的会话归类系统。

```text
Collection
  id
  name
  description
  kind: project | group
  created_by
  classification_policy

CollectionMembership
  thread_id
  collection_id
  assignment_source
  manual_override / classification_lock (候选字段)
```

Project 与 Group 平级。系统保留 `kind` 以执行权限、区别功能；自动分类模型不获取这个字段或其他刻意区分类型的元数据。

```mermaid
flowchart TD
    A["新建或待整理 Thread"] --> B["准备会话语义描述"]
    B --> C["展开所有可参与分类的 Project / Group"]
    C --> D["统一候选：ID、名称、描述"]
    D --> E["AI 判断归属或建议新集合"]
    E --> F{"匹配已有候选？"}
    F -->|是| G["Host 验证并归类"]
    F -->|否| H["Host 可创建 Group"]
    G --> I["尊重人工修正与锁定"]
    H --> I
```

模型只负责语义判断，Host 负责执行和授权。模型不得创建 Project；人工决定应受保护。无论归类至 Project 还是 Group，都不自动扩大资源/记忆权限，不在运行中静默改变 Agent 配置。Project 具体专属能力、成员关系基数及重新分类机制仍待详细设计。

## 7. 搜索与记忆检索的分工

Chat 内部维护对其用户可见历史的搜索能力：

- 普通匹配搜索使用全文索引、子串/关键词等确定性方式，不必调用 LLM。
- 用户主动提交 AI 搜索后，模型以授权的全局长期 Dream 辅助关键词规划，Embedding 召回候选，模型按可见原文逐字选段。两轮均不注入近期会话。只返回可定位的原文，不生成综合回答。
- 每个结果带有可解析的 Thread、Branch 和 Message 标识，能定位原始内容。
- 根据历史修改、分支选择、删除、归档等事件更新或失效索引；对过期来源和可见范围进行明确处理。

Agent 只通过 `search_chats` 进行聊天历史检索，推荐把语义召回与关键词核对结合，再用 `read_chat_excerpt` 阅读原文。聊天语义索引使用标题、用户消息与助手生成式摘要或合规短答，关键词搜索保留助手可见全文。长期 Dream 独立装配，不向 Agent 提供单独的主题检索工具。详见[统一记忆](unified-dreams.md)。

## 8. 精简事件流与完成后详情加载

### 8.1 数据投影边界

在 Chat Host 或专用服务层完成精简投影，而不是让前端先下载完整 DSH 事件再折叠。

```mermaid
flowchart LR
    DSH["DSH Event / History Source"] --> P["Host Projection"]
    P --> C["Compact Timeline / Stream"]
    C --> UI["Chat UI"]
    DSH --> Detail["Completed Event Detail Reader"]
    UI -->|User expands completed event| Detail
    Detail -->|Authorized snapshot| UI
```

默认时间线与实时流只包含用户消息、正式回答的增量、工具 description、必要状态，以及审批/提问等必要交互。思考正文、工具调用参数、结果和长日志默认均不传输。

### 8.2 API 形态（示意）

```http
GET /threads/{threadId}/timeline
GET /threads/{threadId}/stream
GET /executions/{executionId}/events/{eventId}/detail
```

- 历史和实时使用同一精简投影视角，避免首次加载历史时绕过过滤。
- 详情接口只返回指定且已经完成的事件，并实施 Thread / 事件级授权。
- 对于未完成事件，返回不可展开状态；不订阅该事件的详细实时数据。
- 若某类思考记录在 DSH 或 Provider 中不存在，则明确不可用，不生成伪造的推理内容。
- 失败或中断的事件何时算已结束且可读取，需在状态契约中定义。
- 审批与 Agent 必要用户提问应使用独立事件类型，携带完成交互所需的必要数据，而非泄露全部工具执行细节。

保留单一精简实时事件流，不再设计 `execution.details.stream` 或实时详细模式。具体传输可选择 SSE 或 WebSocket；需要验证 DSH 事件来源、重连游标、历史分页和快照/增量一致性。

验收通过捕获 HTTP、SSE/WebSocket 流量和浏览器持有数据进行，不以页面是否视觉折叠为唯一标准。

## 9. Intelligent UI 与附件扩展边界

Intelligent UI 是 Message Content Part 的扩展，与 Thread 权威状态分离。建议使用独立 Parser、Renderer Registry、受控 Action Interface 和必要的沙箱边界。

组件可以呈现图表、表单、输入项、结构化卡片，并在明确的动作类型下回传用户操作。持久化和历史回放需保存可重建的结构化内容/版本；不得因为加载一条历史消息就自动执行具有副作用的动作。

不默认执行任意模型生成的 HTML/JS，也不让生成组件访问通用认证凭据、其他产品状态或 NAS 文件系统。允许的组件、DSL、交互动作及沙箱方案待专项设计。

附件应使用统一资源引用及受控上传/读取/下载接口，避免把大型附件正文混在实时消息事件中。对多模态模型输入、文件大小、预览格式和授权的实现优先评估 DSH 可复用能力。

Chat 文件的生命周期、版本和权限、检索、NAS 迁移及上线验收见 [Chat 文件管理试生产方案](chat-file-management-design.md)。

## 10. 跨系统公共契约

运行接口与部署配置见 [Ambient、Outlook 与跨系统委派](ambient-and-connectors.md)。下文保留初始设计背景。

现在定义资源引用与委派的最小交互语义，不提前开发中央 Agent Registry、Task Broker 或通用消息总线。接口名与字段以下均为示意。

### 10.1 ResourceRef 与身份

```ts
type ResourceRef = {
  type: string;           // e.g. chat.thread, ambient.assistant
  instanceId: string;
  id: string;
  revision?: string;
};

type ActorRef = {
  type: 'user' | 'chat' | 'ambient.assistant' | 'code' | 'service';
  instanceId?: string;
  id: string;
};
```

实际契约需支持稳定 ID、目标实例、资源类型、版本和来源。服务认证身份由后端验证，不能仅相信请求正文中自称的 `actorId`。资源标识不是授权凭证。协议设计应能容纳多个 Ambient Assistant，不假定只有一个常驻 Agent。

### 10.2 Delegation

```ts
type DelegationMode = 'track' | 'handoff';

type DelegationRequest = {
  requestId: string;      // 幂等关联标识
  source: ActorRef;
  sourceResource?: ResourceRef;
  target: ResourceRef;
  instruction: string;
  contextRefs?: ResourceRef[];
  mode: DelegationMode;
};

type DelegationStatus = {
  id: string;
  state: 'accepted' | 'queued' | 'running' | 'completed' | 'failed' | 'cancelled';
  targetResource?: ResourceRef;
  executionRef?: string;
  error?: string;
};
```

这些字段定义的是方向，不是最终发布的协议。调用方可按产品需要使用 `createConversation`、`requestTurn` 或目标 Assistant 的任务接口。委派需要实际启动/安排目标回答；没有触发模型的消息追加不是当前必需的公开操作。

状态跟踪需由服务层持久化任务关联，支持断线恢复、请求去重、错误传播、重试与明确的取消语义。目标系统决定自己的内部运行方式；来源系统不必持续占用 LLM 等待结果。需要避免重复委派或意外的循环执行。

#### Ambient → Chat：track

```mermaid
sequenceDiagram
    participant U as User
    participant A as Ambient Assistant
    participant C as Chat Host
    participant UI as Ambient UI / Portal
    U->>A: 提出复杂问题
    A->>C: createConversation 或 requestTurn
    C-->>A: 已接受，返回任务/Thread 引用
    A-->>UI: 显示等待状态
    C->>C: 执行 Chat Turn
    C-->>A: 完成状态及目标 Thread
    A-->>UI: 显示完成卡片与链接
    U->>UI: 点击链接
    UI->>UI: 打开可交互 ChatThread 弹窗
```

Ambient 不需要把 Chat 的完整回答作为自己的下一次模型输入。目标 Chat 继续拥有对话及其运行记录。用户打开目标 Thread 后可以直接与 Chat 交流。

#### Chat → Ambient：handoff

```mermaid
sequenceDiagram
    participant U as User
    participant C as Chat
    participant A as Ambient Assistant
    participant UI as Ambient UI
    U->>C: 这个任务之后让 @江浙上海 接管
    C->>A: 提交任务并触发回答
    A-->>C: 接收确认
    C-->>U: 已交接
    A->>A: 独立执行
    A-->>UI: 回答用户或更新任务
```

Chat 不跟踪或处理 Ambient 最终回答来继续自身模型调用。必要的投递失败或接受状态可以反馈给用户；目标回答归 Ambient。`@Assistant` 的发现、选择及上下文打包细节留待后续实际集成。

### 10.3 Code → Chat Reference

仅定义受限的对话内容接口，和 DSH Session 导出接口分开。

```ts
type ChatReference = {
  instanceId: string;
  threadId: string;
  branchId?: string;
  revision?: string;
  messageRange?: { from?: string; to?: string };
};
```

读取结果只包含用户消息、Assistant 正式回答及必要的顺序、身份/来源和版本元数据；不包含思考过程、工具调用、参数、结果、系统提示词、隐藏上下文或其他运行记录。具体内容 Part（如附件正文或 Intelligent UI）应按显式授权及读取需求另行定义，不默认导出所有关联资源。

Chat Host 必须采用字段/内容类型 allowlist 生成结果。Code 不得先获取完整事件再过滤。支持用户指定 Thread 的内容读取以及固定版本引用；不会自动将整个 Chat 历史注入 Code 每次模型请求。Code 端未来可通过 `@chat` 或相应工具接入，具体交互未决定。

## 11. 跨会话上下文与 Dream 服务

Chat 本地维护同组近期提问和回答摘要，复用同一份摘要投递日结与语义索引。Memory 整理各空间的主题笔记，不保留引文、来源或依赖图。产品保留各自的原始数据。近期消息不等待模型归纳，长期记忆接口故障不阻塞普通对话。

Portal 的记忆管理通过 Chat Host 访问 Dream。Memory 只提供按角色鉴权的 `/v1/dream/*` 和 `GET /health`，不发布浏览器资源。自动分类只在同一所有者的可见范围内选择上下文，不能授予工具、文件或跨用户访问权限。

使用顺序、更新与撤销语义见[统一记忆](unified-dreams.md)，字段、身份和错误处理见[服务接口](dream-interface.md)。

### 公共服务的未来扩展

潜在公共服务包括 Model Gateway、Embedding、Knowledge Base、Resource / Agent Registry、公共 Task Delegation、Event Service、Notification Service 等。服务拆分取决于实际共享需求和业务边界。

当前不要实现这些预想服务，不需要通用服务注册中心、中央任务调度器、消息总线或统一数据库。公共 Interop Contract Package 可以现在定义，但具体跨 Agent 执行逻辑仍由 Chat 和 Ambient 自己承担。

模型与搜索凭据的集中持有、刷新和投影分发已由 Model Management 承担；这不改变不实现模型网关的结论，Chat、Ambient 与 Memory 仍直接调用供应商。

## 12. Portal 前端组合与资源导航

### 12.1 客户端集成

| 模块 | 集成方式 |
| --- | --- |
| Chat | Svelte + TypeScript 浏览器模块，由 Portal 按需挂载；保留独立入口 |
| Ambient | Portal 页面入口，独立运行时待定 |
| Memory | Portal Settings 挂载 Chat 的记忆设置，Chat Host 持有管理凭据 |
| Code | 嵌入设备的 DSH Desktop UI |
| Port Forward | 经 Worker 代理设备上的目标 Web 服务 |

Portal 壳与 Chat 浏览器模块各自构建，运行时通过约定入口组合。根 npm workspaces 统一 JS/TS 依赖安装和基础资产。更新 Chat 或 Gateway 时保持 API 及浏览器模块契约兼容。

### 12.2 Portal SDK

```ts
interface PortalAPI {
  navigate(resource: ResourceRef): void;
  open(resource: ResourceRef): void;
  closeOverlay(): void;
}
```

当 Ambient 调用 `portal.open({ type: 'chat.thread', ... })` 时，Portal Resource Router 解析资源类型，按需加载 Chat 提供的 Thread 组件并呈现在弹窗中。产品之间不直接操作对方的组件状态，也不要求相互导入具体实现。

Portal 控制顶部/底部导航、资源弹窗、返回行为、键盘与滚动布局。产品组件管理自己的业务状态。独立运行的 Chat 或 Ambient 可以使用本地导航适配器，不硬依赖 Portal 实际运行。

## 13. 部署、网络与路由

### 13.1 部署拓扑

| 部件 | 部署位置 |
| --- | --- |
| Portal 壳 | Cloudflare Worker 及其打包资源；支持本地预览 |
| Gateway Worker | Cloudflare，保留 Access、代理、路由、通知接入 |
| Chat Host 与 Chat 浏览器模块 | NAS Docker，使用带版本的镜像和独立持久化卷 |
| Model Management | NAS Docker，持有 provider key、Codex OAuth 凭据、模型分配与 Search Provider 状态并刷新 Codex access token；向 Chat、Ambient、Memory 发布三个只读投影卷，经现有 NAS Tunnel 提供只管理 Model access 与搜索顺序的面板 |
| 独立 Memory | 私网 Python 服务，使用独立数据卷，直接打开 `/data/dream.sqlite3` |
| iOS | SideStore 安装的独立 IPA，经 Cloudflare Access 打开 Portal |
| Ambient、Connector | NAS Docker 独立项目，通过私网与 Chat 互联 |
| NAS 接入 | Cloudflare Tunnel/VPC 提供必要的后端连接 |
| Code / Port Forward | 每电脑自己的 Tunnel、Bridge、DSH Desktop 及配置 |

生产 Gateway 通过 NAS Tunnel/VPC 代理 Chat API、实时流、Chat 浏览器模块、模型管理、Ambient 与 Connector。Chat 持有会话和近期上下文，Memory 持有长期记忆。运行版本和可选能力见[生产台账](production.md)。

所有权威数据应有持久化存储、备份和恢复策略。数据库、卷布局、容器编排及 NAS 资源预算在各服务详细设计时确定，不让多个容器直接并发操作同一 SQLite 文件作为共享协议。

### 13.2 路由建议（示意）

| 路径 | 目标 |
| --- | --- |
| `/chat/*` | Portal SPA 的 Chat 路由 |
| `/ambient/*` | Portal SPA 的 Ambient 路由 |
| `/code/*` | Code 设备导航 |
| `/port-forward/*` | Port Forward 导航 |
| `/#settings/memory` | Portal 中的 Chat 记忆设置 |
| `/api/chat/*` | NAS Chat Host API/Stream |
| `/api/ambient/*` | NAS Ambient API/Stream |
| `/api/chat/memory` | Chat Host 的记忆设置 API；浏览器不直连 Dream |
| `/api/devices/*` | 电脑设备状态与授权控制 |
| `/devices/*` | DSH Desktop UI 代理（现有路径基础，Origin 策略待定） |
| `/forward/*` | 端口转发代理（现有路径迁移与 Origin 策略待定） |

不要求维持示例中的所有路径文字不变。重构要兼容既有深链接（包括现有 hash 路由）、设备控制、通知跳转和 Port Forward 行为，或者提供明确迁移。API 路由不可被 SPA fallback 吞掉；附件下载与 WS/SSE 需经过专门验证。

### 13.3 认证与信任边界

- 浏览器入口延续 Cloudflare Access；Worker 和后端必须验证适当的认证凭据与授权，不只依靠前端路由隐藏接口。
- 现有 Gateway 使用 Cloudflare Access。修改公网路由或资源分发方式时，回归匿名访问拦截、授权访问和已有设备入口。
- NAS 内部服务之间使用独立的服务身份和最小权限，不复用浏览器 Cookie，也不让请求正文中的身份字段代替认证。
- 电脑上的 Reference Client 可评估通过受限 Cloudflare Access 服务身份访问 Chat Reference；仅授予必要读取权限，不能获得完整 Chat 管理能力。
- Code 和 Port Forward 使用各自独立于 Portal 的 Origin，分别受 Access 保护。Portal 通过 Chat API 管理记忆，通过 Model API 管理模型分配。设备 Origin 仅提供其对应的转发内容。Gateway 向设备 Bridge 的普通 HTTP 和 WebSocket 请求附加设备密钥。
- Portal 跨 Frame 消息应校验来源、消息类型及权限；普通页面不得拥有任意跨模块命令权限。
- 当前 Worker、Bridge 的现有密钥保管、认证注入、反向代理和通知安全机制应在重构中保留；不要将电脑本地 Host Token、Tunnel Token 或私有记录暴露给浏览器和仓库。

生产 Origin、Access 策略和 Bridge 更新顺序见[发布手册](release.md)。设备和转发应用仍需按其开放能力配置相应信任边界。

## 14. 工程组织与验证

构建入口见 [仓库说明](../README.md)。Web、Gateway、Chat、独立 Memory、设备插件与 iOS 分别验证各自的产物，并按对应环境安排发布和回退。Git 布局迁移与运行环境中的数据、配置和凭据管理是独立操作。

Gateway 和 Portal 壳变更需运行 Worker 及浏览器回归，并以 Wrangler dry run 检查打包。Chat 保留独立 Host 和浏览器构建及测试。独立 Memory 验证 Python HTTP 接口、角色隔离、持久化和健康检查。设备 Bridge 检查 Mac 和 Windows 更新兼容性、插件包和原始下载路径。iOS 使用 Xcode 和 XcodeGen 构建 IPA；对登录、流式对话、设备 DSH 和 Port Forward 的实际行为，按需要安排真机验收。

任务委派、Code Reference、Ambient Runtime 与原生桥接由各自的后续设计和验收推进。

### 14.1 关键测试矩阵

| 测试领域 | 必须验证 |
| --- | --- |
| DSH 兼容性 | Session / Turn / Fork、插件生命周期、模型路由、审批、附件、实际可用记录 |
| 凭据与搜索切换 | Model Management 持有并刷新凭据；Chat/Ambient/Memory 只读投影；MM 离线沿用；搜索顺序、失败同轮切换与一小时冷却、恢复后直接换回；Codex 未登录或失效时目录与工具消失；imagegen 附件交付，音视频不开放 |
| 数据投影 | 历史与实时均不发送详细思考/工具内容；完成后单独读取；无实时详细订阅 |
| 历史与分支 | 精确父上下文、分支切换、原记录保留、工具副作用不被误称已回滚 |
| 组织与检索 | 不向分类模型传 Project/Group 类型；AI 禁建 Project；索引更新及来源跳转 |
| Memory | 自动注入、作用域隔离、管理及撤销、服务停机时产品行为 |
| Interop | 来源身份、幂等、委派状态、目标链接、拒绝未授权读取、禁止泄露内部执行数据 |
| Portal | 认证、API 路由与 SPA fallback、WS/SSE、跨模块弹窗、独立 Origin/同源威胁 |
| 旧功能回归 | 现有电脑桥接、设备状态、启动、Code iframe、Port Forward、推送、移动端 |
| 部署与升级 | 持久化、重启恢复、插件/前端/API 版本兼容、失败回退 |

## 15. 已确定、推荐基线和待验证决策

| 事项 | 当前状态 |
| --- | --- |
| 源码与发布 | `fairy-agent-system` 下按组件分仓，保留历史和独立发布边界 |
| Memory | 服务端统一 Dream，Chat 单独维护近期用户消息 |
| 运行位置 | Chat、Ambient、Connector 在 NAS Docker；Code 在各电脑 |
| Chat 基于 DSH 插件，模块解耦 | 已明确 |
| Project / Group 平级及统一分类候选 | 已明确 |
| 普通匹配 + AI 搜索 | 已明确 |
| 历史编辑与重新生成需自行实现 | 已明确 |
| 精简传输，只允许完成后的事件详情加载 | 已明确；废弃实时详细模式 |
| Code Reference 只读用户消息与 Assistant 正式回答 | 已明确；禁止思考及工具调用 |
| Ambient → Chat 等待并提供 Thread 链接，反向交接不等最终回答 | 已明确 |
| Memory 第一方无感使用、Chat 设置、选择性共享 | 统一私人助手，按产品角色组合不同视图 |
| Chat 独立 Svelte UI + TypeScript DSH Host Plugin | 可独立运行，也可通过 Portal 挂载 |
| Chat/Ambient 原生 SPA 组合，Code iframe，Port Forward 代理 | 当前推荐架构基线 |
| Portal / Chat 前端组合 | Portal 壳在 Worker 发布；生产 Chat 浏览器模块由 NAS 提供 |
| 共享源码 | `packages/ui` 持有 Web 设计变量；`packages/contracts` 持有跨组件契约 |
| iOS | SideStore IPA 使用 SwiftUI 和 Portal，Access 登录按需使用系统 Safari 视图 |
| 具体数据库、UI 库、DSL、事件传输方式 | 尚未选型 |
| DSH 可精确重建分支、在 Host 层过滤完整事件及注册 API 的能力 | 待源码和原型验证；不是已实现能力 |
| Ambient 调度、Code 与 Chat 全量历史互联 | 独立于 Dream 能力 |

原型阶段的约束和结果保存在 [接入层重构与原型验证计划](agent-platform-prototype-plan.md)。
