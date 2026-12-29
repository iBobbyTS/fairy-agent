# Agent Platform — 接入层重构与原型验证计划

> 2026-11-25 原型记录，保留当时的计划、约束与本机验收结果。当前目录、构建与发布方式见 [仓库说明](../README.md)。
> 原型中的 Memory 页面、构建产物与代理设计均已下线，不再作为接入或验收依据。现行入口是 Portal 的 Settings → Memory，见 [Dream 服务接口](dream-interface.md)。
> 依据：[需求规格](agent-platform-requirements.md) · [架构与设计](agent-platform-architecture.md)

**执行约束（已确认）：** Tunnel 本地 `origin` 已切换为 `git@github.com:iBobbyTS/agent-cf-tunnel.git`。本轮 Chat 和联调用 Memory 仅在本机 Docker / Colima 跑，不部署 NAS、不暴露到局域网；可使用本机配置的 `opencode-go/deepseek-v4.1-flash`。Memory 为可关闭、默认关闭的最小原型，不做完整可靠性。三仓库使用 `external-subagent` 的 `impl_large` 实现，按用户要求不进行 plan review / code review，由主代理独立执行验收。

本机验收通过后，将完整体验接入现有 `agent.ibobby.app`，沿用已有 Cloudflare Access，不增改 Access 配置；本机验收阶段不修改线上。线上验收不以仅能打开静态壳为完成条件。

## 范围与现状

- **`agent-cf-tunnel`** 是现有 Portal/接入层的本地目录，Git 远端仍为 [`dsh-cf-direct`](https://github.com/iBobbyTS/dsh-cf-direct)。按现有仓库增量重构，不改远端名、生产域名、设备安装方式或更新通道。现有 [Worker 入口](https://github.com/iBobbyTS/agent-cf-tunnel/blob/c44ec31678a8324034386c075bd3d9ee5a17a23a/worker/src/index.js#L61-L85) 同时服务 Access、代理、PWA、通知和 Shell，当前 [Wrangler 配置](https://github.com/iBobbyTS/agent-cf-tunnel/blob/c44ec31678a8324034386c075bd3d9ee5a17a23a/wrangler.jsonc) 没有 Static Assets 绑定。
- **`agent-chat`**（架构文档中的 `dsh-chat`）和 **`agent-shared`** 当前是空目录。现有 [Desktop 插件](https://github.com/iBobbyTS/agent-cf-tunnel/blob/c44ec31678a8324034386c075bd3d9ee5a17a23a/plugin/index.js#L8-L19) 只作为 DSH 插件接入参考，不能证明 Chat API、精确分支或记忆注入可用。下文命令和接口是拟实现的交付入口，不代表已有能力。
- 本轮验证三个问题：① 静态 Portal 能否保留现有设备接入并隔离业务数据；② 独立 UI 能否通过 DSH 插件真实运行、恢复并分叉会话，只收到精简事件；③ 独立 Memory 能否在正确作用域里自动影响回答，停机时不拖垮 Chat。完整 Chat 产品及生产切换不在本轮范围。

## agent-cf-tunnel：保留现有接入，拆出可组合的 Portal

1. **先固定旧行为。** 用现有 [测试定义](https://github.com/iBobbyTS/agent-cf-tunnel/blob/c44ec31678a8324034386c075bd3d9ee5a17a23a/.github/workflows/test.yml#L33-L54) 记录 Worker、Bridge、浏览器和打包结果；记录设备启动、Code iframe HTTP/WS、Session 深链接、Port Forward、通知、下载、Service Worker 的路径归属。沿用现有 `/devices/*`、`/port-forward/*`、`/api/devices`、`/api/port-forward`、通知路径和 `#code/...` 链接；hash 兼容由客户端处理。先保住行为，再拆边界，不重写 macOS/Windows Bridge、Desktop 插件或通知 Durable Object。
2. **先试认证和隔离，再替换 Shell。** 在独立预览配置里组合极小静态页面、深链接、测试 API 和流。优先验证现有 `ctx.access` 在新路由覆盖下是否有效；若不成立，再评估显式验证 Access JWT（签名、issuer、audience、有效期）。已登录用户可直接刷新深链接；未登录请求不能获得受保护页面或业务接口，未知 API 返回 API 错误而非 SPA HTML。现有 Code 和 Port Forward 是同源方案；在接入真实 Chat/Memory 数据前，先用独立 Origin 或证明等效隔离，确认设备/转发页面不能读取业务 API、触发业务写操作或通过跨 frame 消息越权。若隔离会打断现有设备代理且短期无法解决，预览仅使用隔离的样例数据，旧接入照常运行，不在同源下开放真实业务接口。
3. **只拆两个实用接缝。** 把浏览器 Shell/导航/PWA 与 Worker 的认证/路由/代理分开；继续复用已有 Code、Port Forward、通知实现。保留 Chat、Code、Ambient、Port Forward 导航入口，Ambient 使用明确的占位。Shell 注入最小资源导航接口，按固定构建产物组合 `ChatThread` 和 Memory 管理页；Chat、Memory 的业务 UI 仍由各自项目维护。无需引入运行时模块联邦或新的组件发布平台。

**验收与证据：** 本地跑 `npm run test:build` 和相关独立回归脚本，并对实际 Wrangler bundle 做 dry run；以真实 Access 预览验证登录前后、静态资源、API 路由、Chat 流不被缓冲、真实设备 WebSocket 和附件下载。对照当前设备行为，检查启动、通知跳转、Port Forward、并行设备标签及 iPhone PWA 的键盘、滚动、安全区和返回。没有预览权限或相关设备时，把实机项标成未验证，不能用 mock 作为通过证据。现有 [Workers Builds 和设备更新说明](https://github.com/iBobbyTS/agent-cf-tunnel/blob/c44ec31678a8324034386c075bd3d9ee5a17a23a/README.md#L94-L110) 指向 `main`，不向该分支推送，也不改生产 Cloudflare 配置来验证原型。

## agent-chat：先证明 DSH 能撑住 Chat 的会话语义

1. **用独立测试 Profile 做 Host 探针。** 固定当前测试所用 DSH 版本与构建来源，不改正在使用的 Desktop Profile。验证插件能注册受保护的专用 API、创建 Session、调模型启动真实 Turn、读取历史和实时事件、响应审批/提问、访问受控附件，以及把完成态和分支点映射到 DSH 记录。顺手核对模型调用前是否有可传入记忆的受支持扩展点，Turn 结束后是否能订阅允许采集的正式内容。记录可复用接口及哪些仍依赖内部实现；Host 路径不通时不拿模拟后端或 UI 来替代结论。
2. **打通一条真实对话。** 独立 React 页面只做会话列表、文本输入、流式回答、停止与重开恢复，导出可嵌入的 `ChatThread`。Host 给历史与实时使用同一个字段白名单：正式内容、工具 description、必要状态、审批/提问；工具参数、结果、长日志、思考正文不默认传，已结束事件才可按需授权读取已记录且可展示的详情。用一条真实 Turn 验证切换/刷新后快照与后续更新不重复、不遗漏；用一个无害工具和真实审批检查实际 HTTP / 流载荷。优先试 SSE；以 DSH 能力、恢复行为和 Worker 验证结果决定是否改用 WebSocket，不复用会向浏览器广播全量事件的原生流。
3. **单独验证编辑/重新生成的真实分支。** Chat 持有 Thread、Branch、版本和到 DSH Session 的映射；DSH 持有运行记录。用包含独特标记的多轮测试对话，分别验证编辑历史用户消息、从原父上下文重新生成、切回原分支。用上下文快照或请求观测确认新分支不含分叉点之后的内容，不只看模型措辞；加测一次包含工具轨迹/摘要压缩的会话。先试原生 Fork，不足再试 Host 层受支持的上下文重建；无法证明正确时标记具体不支持的输入、暂不开放对应分支操作。原执行副作用不回滚；原型只用无害工具，不把可能重复写入的动作设成自动重放。

**验收与证据：** 不经 Portal、关闭浏览器后 DSH 仍能完成 Turn，重开可恢复；稍后以同一个组件嵌入 Portal 并打开同一 Thread。保存脱敏的 History、实时帧及已完成详情样本，验证展开前无详情请求、未完成详情不可读，审批仍能完成。保存两个分支的 ID、父上下文及结果，证明旧分支未被覆盖。测试资料和最短运行步骤随原型交付。

## agent-shared：用一个持久化 Memory 服务验证自动注入

1. **做一个可独立启动的服务。** 单服务、SQLite 持久化、独立测试数据卷；首版只保存记忆 ID、内容、来源引用、作用域和启用状态，不复制 Chat 全部历史。先做受控写入、检索、管理 API，再做同一套最小管理组件（按作用域查看来源、停用/删除），可以独立打开且可挂入 Portal Settings。先用确定性检索，不引入向量数据库、Embedding 服务或 LLM 归纳。管理端身份和 Chat 服务身份分开；服务端在检索时按授权作用域筛选，仅允许 Chat 可用的显式样例作用域，另设一条模拟 Ambient 私有记忆做反例，不需要 Ambient Runtime。
2. **验证真实写入与读取。** 由 Shared 维护 DSH Memory 适配器，使用 Chat Profile 中的真实 Host 接入点。先用管理 API 写样例记录隔离验证检索与注入；再用一条测试对话里的显式“请记住……”作为确定性采集规则，通过真实完成事件写入，按来源 ID 去重。下一轮用户无需调用工具：模型调用前有限时地检索并注入少量授权记忆；记录只含必要状态，不把注入内容变成 Chat 默认事件或 Code Reference。若官方扩展点不可用，可先试 Chat Adapter 的受控注入接缝作为临时方案；手动往用户消息拼文本不算自动注入通过。
3. **验证失效和降级。** 两个作用域各放可区分的标记，确认只有授权记忆进入模型上下文；停用/删除后新一轮不再注入该条记忆。重启 Shared 后活动记录仍可查，停掉服务或模拟超时后 Chat 仍正常运行；观察模型输入及服务状态，不只凭回答碰巧命中。停用只影响后续检索，不会擦除已经写进历史回答的内容。分支、来源撤销、复杂共享/冲突策略另行设计。

**验收与证据：** 一条真实 Chat 流程完成“采集 → 持久化 → 后续 Turn 自动使用 → 管理停用 → 不再注入”，同时通过私有记忆不可见、未授权访问被拒和服务停机三项反例。若只验证了 API/管理页，要明确自动采集、注入是否分别通过，不以 SDK mock 当作 DSH 联调结果。

## 执行顺序与联调闸门

| 顺序 | 可以并行做什么 | 何时继续 |
| --- | --- | --- |
| 起步 | Portal 保存旧行为基线并验证预览 Access/Origin；Chat 优先做真实 Host、精简投影、分支与记忆扩展点探针；Shared 独立完成最小存储与作用域 API | 不等某一仓库的完整实现。先记录 DSH 能力和 Cloudflare 安全边界；没通过的路径用替代方案或缩小原型，不扩散到其他模块。 |
| 局域网闭环 | Chat 独立 UI 跑真实 DSH；Shared 通过内部服务身份接入真实 Turn | 联调只约定必要的 Thread 引用（稳定 ID/版本）、对话状态与精简事件、Memory 的来源引用和检索/管理边界。用 Colima 和 `docker-compose` 测试内部网络、测试卷持久化及重启，不依赖 Cloudflare。 |
| Portal 预览闭环 | 按固定版本组合 Chat 和 Memory UI；预览域经 Tunnel/VPC 连接测试后端 | 仅在 Access、Origin 隔离和旧路由回归通过后开放预览业务 API。Memory 只代理管理操作，内部检索/采集不暴露给浏览器；需要首轮真实 NAS 验证时使用独立测试卷与测试数据。 |

跨产品资源类型由 Shared 持有，导航能力由 Portal 持有，后端不依赖 Portal。整个平台的通过条件不是“页面能打开”，而是能以可重复步骤观察真实 DSH 执行及恢复、浏览器数据边界、记忆注入/撤销，以及设备接入无回归。保留按环境区分的通过、失败和未验证结果，生产发布另行确认。

**暂不实现：** 完整 Project/Group 自动组织、双搜索、Intelligent UI 和完整附件体验；通用 Memory 权限模型、语义提取和公共平台化服务；Ambient Runtime/调度/双向委派和完整 Code Reference 客户端。当前只在 Thread/版本、资源导航和数据投影中保留必要接缝，不先实现未来消费者。

## 本机验收结果（2026-11-25）

- **Portal：** 独立复跑了 Worker / Bridge、业务代理检查和生产配置 dry run；已有深链接、PWA、通知等浏览器回归有本地证据。实际 Wrangler 本机预览加载了 Chat 与 Memory 构建产物，不使用生产绑定。
- **Chat：** 独立以 Docker 中的真实 DSH 和配置的模型验证 SSE、客户端断开后继续、历史编辑与重新生成、原分支保留、审批/提问、停止、完成后按需读取详情。具有工具活动、压缩或未成功 Turn 的分支不开放编辑与重新生成；未实现 Chat 附件 UI/API。
- **Memory：** 独立验证作用域、持久化和管理。跨仓验收从真实 Portal 对话写入随机合成代码，新 Thread 只凭对应名称召回该代码；Portal 停用后新 Thread 不再召回；停掉 Memory 容器仍能完成真实 Chat Turn。运行配置默认关闭 Memory；此联调实例显式开启了 Memory。
- **当时的运行位置：** Portal 与独立原型均只监听本机回环。Chat 的浏览器入口统一为 8780，后端 8781 只在容器内部监听。当前入口及启动命令见 [本机联调说明](../local-stack/README.md)。
- **原始证据**随当时工作区的本机日志保存，路径为 `.agent-work/tmp/agent-platform-prototype/`，包括 `tunnel-accept.log`、`chat-native-accept.log` 和 `full-portal-accept.log`。
- **Cloudflare：** 尚未变更线上 Worker、域名、Access、设备配置或数据。本机通过不等同于云端通过；线上体验需要后端位置和路由确认，以及保留现有 Access 的前提下验证设备/转发不与业务数据形成不安全的同源访问。
