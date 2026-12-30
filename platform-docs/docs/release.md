# Fairy 的组件发布

源码以 [Fairy 单仓](../../README.md) 的一个提交为准。发布范围按组件选择，镜像、Worker 和设备安装包分别验收、回退。生产当前运行的版本以[生产台账](production.md)和现场核验为准；历史 SHA 属于当时的来源，不是本次候选。

单仓尚未绑定生产发布。**不要把本地提交、推送或 CI 通过视为上线。** 涉及外部构建时，先确认目标、源码绑定、触发分支、工作目录及发布授权；不能证明构建使用了所选源码时停止。

Fairy 只有一套长期开着的生产环境，允许在空闲时短暂停机。本机开发环境也用来联调需要同时验证的组件。

| 组件 | 发布入口 | 回滚入口 |
| --- | --- | --- |
| Web 与 Gateway | 在 `web-frontend/` 构建 Portal 和 Worker。发布前按 [Web 手册][Web] 核实 Cloudflare Workers Builds 的实际绑定。 | Cloudflare Worker 的上一可用部署。 |
| Chat | 在操作机从已提交的源码构建 `linux/amd64` 镜像和校验清单，手动上传并在 NAS 应用。Chat UI、API 和 NAS sidecar 使用同一个 Chat 发布版本。 | 按 [Chat 发布手册][ChatDeploy] 执行 NAS 回滚。涉及数据格式时，按备份恢复步骤单独处理数据。 |
| Model Management | [构建脚本](../../model-management/deploy/release.sh)要求整个单仓工作树干净；以 `model-management/` 为上下文跨机构建 `linux/amd64` 镜像，手动上传后通过[模型管理发布脚本](../../model-management/deploy/README.md)应用。它持有并刷新凭据，向 `fairy-models_chat`、`fairy-models_ambient` 与 `fairy-models_memory` 发布只读投影；Web 通过现有 NAS Tunnel 的独立 VPC Service 加载只管理 Model access 与 Search Provider 的面板。 | 使用已保存的上一发布产物重新应用，保留凭据与模型分配数据卷。Chat、Ambient 与 Memory 只读消费各自最后一次投影，模型调用仍由各服务直连供应商。 |
| 执行池和文档解析 | 按需从 `chat/` 发布，分别记录模板、控制器和解析器版本。改动执行池时先等已有执行回合结束。 | 按 [Chat 发布手册][ChatDeploy] 选择对应控制器、模板或解析器发布。 |
| Connector | 私网 NAS Compose、独立数据卷和稳定加密密钥，见[接入手册](ambient-and-connectors.md#nas-and-devices)。 | 恢复上一镜像和 Compose 配置，沿用原卷与密钥。 |
| Ambient | 从相同提交的 `chat/` 命名上下文取用运行时、锁定依赖和执行客户端，在 NAS 独立部署。 | 恢复上版镜像和覆盖配置，核对模型投影、执行池与互联契约。 |
| DSH Remote Host | 从 `dsh-remote-host/` 构建插件压缩包，在 Mac 和 PC 的 DSH 插件管理器手动安装。Bridge 与插件记录各自的版本。 | 手动安装前一插件包或恢复前一 Bridge 发布。 |
| iOS | 在 Mac 构建 SideStore IPA，在 iPhone 上手动安装，沿用现有 Bundle ID。 | 保存上一版 IPA，按 SideStore 的安装流程切回。 |
| Memory | 启用 Dream 时，异机构建 `linux/amd64` Python 服务镜像，手动应用；记忆设置随 Chat 发布。 | 核对服务、客户端及库格式，按已验证的程序与数据快照组合回退。回退镜像不恢复数据，见 [NAS 恢复手册](nas-recovery.md)。 |

每次记录单仓候选 SHA，以及各组件实际生效的源码版本和镜像 ID、Worker 版本 ID 或文件校验和。按台记录 Mac 和 PC 的安装结果。切换后用对应的实际入口验收，例如 Portal 里的 Chat 流、文档预览或设备 WebSocket、Port Forward。接入端口、凭据和环境配置留在相应机器。

部署按改动范围执行。本机验证受影响的接口。需要一起改变 Chat 与 VMM 协议时，预留可回滚的组合，安排一次维护窗口按依赖切换。涉及协议变化时同步核验 iOS 和设备端版本；未更新的设备不得依赖旧接口。

## 凭据分发

在工作区根目录维护私有 `.env`（0600，每行一项 `名称=值`），执行 `python3 -B platform-docs/deploy/credentials.py check` 检查字段是否已填。检查只读本机文件，输出配置状态，不验证供应商账户。应用内令牌和加密密钥由各环境独立保管。

| 根目录字段 | 接收方 | 用途 |
| --- | --- | --- |
| `deepseek_{develop,production}`、`opencodego_{develop,production}` | Model Management | 本机选 develop，NAS 选 production，写入 `DEEPSEEK_API_KEY`、`OPENCODE_GO_API_KEY`，再按分配发布投影 |
| `modelstudio_api_key_{develop,production}` | Chat | 仅更新 `CHAT_PROJECT_EMBEDDING_KEY`。各环境保留原有 URL、模型和附件开关。缺少 URL 时向量化关闭 |
| `OUTLOOK_CLIENT_ID`、`OUTLOOK_CLIENT_SECRET`、`GOOGLE_CLIENT_ID`、`GOOGLE_CLIENT_SECRET` | Connector | 两环境共用各自的应用凭据，邮箱授权与令牌各自保存 |
| `OUTLOOK_REDIRECT_URI` | 本机 Connector | 本机默认源为 `http://localhost:8780`。生产从 `web-frontend/wrangler.jsonc` 的 `APP_HOST` 生成 HTTPS 地址 |

回调路径为 `/api/connectors/{outlook,gmail,google-chat}/callback`。按实际接入服务在供应商后台登记完整回调。Google 联合授权走 Gmail 回调，单独补授 Google Chat 还需登记对应回调。

完成下方预检后，在切换相应组件前逐个同步。示例中的 `agent-nas` 是 SSH 别名，也可指定 `--port` 或设置 `FAIRY_NAS_SSH_PORT`，两套脚本都支持 `FAIRY_NAS_SSH_CONFIG`。

```sh
python3 -B platform-docs/deploy/credentials.py sync model-management --nas agent-nas
python3 -B platform-docs/deploy/credentials.py sync model-management --nas agent-nas --apply
```

组件可选 `model-management`、`chat`、`connector`。预览也会通过 SSH 标准输入将选中组件的生产字段送到 NAS 内存比对。仅 `--apply` 写盘，预览和写入都要求以 root 执行、项目目录和现有 `.env` 为 root 私有，且所选密钥齐全。属主不符时拒绝，不变更权限。变更时原子替换并保留一份 `.env.before-credentials`，其他设置原样保留。同步后按对应组件的发布步骤重新应用 Compose，检查运行配置和业务探针。失败时先恢复对应私有 env 再应用上一版，模型管理已写入卷的密钥需用有效旧值重新初始化。首次安装先按下方步骤创建各项目的内部令牌和私有文件。Codex 按首次安装步骤单独登录。

## 日常发布顺序

维护检查工具时，在工作区根目录运行 `python3 -B -m unittest discover -v -s platform-docs/deploy`（需要 `docker-compose`）和 `python3 -B -m unittest discover -v -s chat/services/chat/executor/deploy -p test_deploy.py`。测试使用临时目录和合成配置，不操作 NAS。

本节针对已有的互联生产环境。先读[生产台账](production.md)确定当前版本、回退点和可选功能，再列出这次实际要改的服务。首次开通和故障恢复不是日常升级，见下文及 [NAS 恢复手册](nas-recovery.md)。

### 1. 只读预检

在 Fairy 单仓根目录执行。操作机需要 Python 3.9+、Git、curl、已按锁文件安装依赖的 `web-frontend/`、已登录的 Wrangler、可信 SSH 主机密钥和 NAS 非交互管理权限。使用已配置的 SSH 别名 `agent-nas`，或从本机指引取得 `--nas HOST --port PORT`。不在文档中记录口令、凭据值或一次性授权链接。

```sh
python3 -B platform-docs/deploy/check.py preflight --nas agent-nas
# 只发布 Web：仍检查全栈依赖，但源码检查限于 Web 及其共享输入
python3 -B platform-docs/deploy/check.py preflight --nas agent-nas --repo web-frontend
```

- `--repo` 选择候选组件，可重复指定 `chat`、`ambient`、`connector`、`model-management`、`memory`、`web-frontend`。不指定时，全栈预检默认检查除 Memory 外的五个组件。指定后只检查所列候选和相关依赖；联合发布涉及 Memory 时应显式列全候选。
- 预检从单仓根读取一次 `HEAD`，检查候选目录内的已跟踪改动和未忽略的新文件。Web 和 Chat 还检查 `tools/shared.mjs`、实际导出的根共享源与生成副本。选择 Ambient 或提供 `--chat-bundle` 时会一并检查 Chat。可用 `node tools/shared.mjs inputs web-frontend` 或 `node tools/shared.mjs inputs chat` 查看共享输入。
- `--scope nas` 或 `--scope edge` 只排查相应一侧，不能代替联合发布前的全栈检查。进程退出非零表示阻断；保留完整日志和退出码，不把管道末端的成功当作发布成功。
- NAS 端通过 SSH 在内存中比对**已安装 Compose 与运行容器**的镜像、环境、网络别名、挂载及线程限制，检查专用网络、Tunnel 命名空间、VMM、文档代理及服务间 GET。预检还核对卷占用、池账本与剩余空间。只输出差异字段，不输出环境值；不运行 `up`、重启、写数据库或发送模型请求。
- Cloudflare 端检查实际承接流量的 Worker、VPC 绑定和目标、密钥名称、域名及三个未登录入口的 Access 跳转。若授权失效，先由操作者完成登录。配置使用当前严格 JSON 格式的 `wrangler.jsonc`；解析失败不放行。
- **还需人工确认**：没有未结束的 Chat 回合、Ambient 任务、即将触发的定时任务或并发发布；空闲执行池不代表业务空闲。可用空间应覆盖镜像、现有数据卷完整未压缩归档及余量，脚本的 1 GiB 下限不代表容量足够。核对上版镜像、配置、备份和恢复负责人。缺少本次所需能力时，即使只显示 warning 也要停。

### 2. 冻结、构建与切换

1. 在单仓根目录用 `git rev-parse HEAD` 核对预检记录的候选 SHA，记录相关差异和运行摘要。构建前运行 `./fairy sync` 和 `node tools/shared.mjs check`。根 `packages/` 有变更时验证全部受影响的消费者；共享运行时、锁定依赖或执行客户端有变更时同时验证 Chat 与 Ambient。用 Colima 从同一候选构建 `linux/amd64` 包，使用组件目录而非单仓根作为镜像上下文，核对镜像 ID、架构、SHA-256 和 Compose。Chat 先运行 `python3 -B chat/services/chat/executor/deploy/build_nas.py check-context` 及[发布测试][ChatDeploy]。
2. 若有 Chat 候选，在上传前沿用原预检参数并加上 `--chat-bundle "$bundle"`。核对包清单和独立互联模板，确认 `build.json` 的 `sourceCommit` 等于候选 `HEAD`。检查候选相对当前生产的变更，尤其是网络、连接器、卷、功能开关、资源限制和数据格式；脚本不会转换已有数据。首次切换到 Fairy 运行时时，先用隔离数据卷验证。Chat 与 Ambient 不导入旧宿主会话；保留旧卷、镜像和配置，并独立核对既有索引与会话的关联。未确认数据处置方案和回退点时不要切换。
3. 只切换本次需要的组件：模型管理和 VMM 协议依赖先就绪 → Memory（启用 Dream 时）→ Chat、沙箱、文档代理与 Tunnel → Connector → Ambient → Worker。Chat 用 [NAS 发布入口][ChatDeploy]，不从 `.env` 的旧 `CHAT_RELEASE` 推断当前版本。等待最终退出码和发布后探针，不能在 `Healthy` 时提前宣布成功。
4. [Ambient 与 Connector 发布步骤](ambient-and-connectors.md#nas-and-devices)包含首次配置、构建依赖和私网地址。逐项验证再继续。Web 在 `web-frontend/` 运行 `WORKERS_CI=1 npm run deploy -- --dry-run` 验证构建契约。按 [Web 手册][Web] 核实已授权发布路径，确认待发布差异、构建来源和触发范围。不得为发布 Web 默认推送单仓分支或改绑生产。分别核验 GitHub Actions 的候选提交、Workers Builds 的实际源码、Worker 版本及流量；Secret Change 或 dry-run 不能证明代码已上线。

### 3. 发布后验收

```sh
# 变量来自已核验的候选包和 Cloudflare 版本，不是构建任务 ID；仅提供本次涉及的版本参数。
python3 -B platform-docs/deploy/check.py smoke --nas agent-nas \
  --chat-bundle "$bundle" --expect-worker "$worker_version" \
  --expect-image "ambient=$ambient_digest" --expect-image "connector=$connector_digest"
```

启用 Dream 时另行核对 Memory 的实际镜像、数据卷和只读模型投影。通过回环或私网检查 `GET /health` 返回 `200 {"ok":true}`；这不验证令牌、模型或数据。再按[接口说明](dream-interface.md)核对已接入角色和 Portal 的 Settings → Memory，不能用全栈 `smoke` 替代。

`smoke` 不要求工作树干净。未传版本参数时仅验证运行状态和配置一致性，不能证明目标版本上线。`--expect-image` 使用 `服务名=sha256:…`，对比 NAS 实际镜像配置 ID。

在已登录的生产 Portal 标签中运行[只读浏览器冒烟脚本](../deploy/portal-smoke.js)，要求 `ok: true`，并将 Chat 模块 SHA-256 与 NAS 输出 `chat_js_sha256` 对照。再刷新验证本次变更页面。未登录、接口返回登录 HTML、无模型分配均不算通过。不要导出 Cookie 或把真实对话、邮件、模型密钥写入日志。有外部副作用的操作另行授权。

记录时间（UTC）、单仓候选 SHA、各组件实际生效版本、镜像摘要、Worker 版本及流量、备份卷、回退点、实际验证和未测项。更新[生产台账](production.md)，私有证据另存工作区归档。若失败，先确认自动回退结果，再决定是否需要组件手册中的手动回滚；配置回滚不会倒回业务数据。

## 首次安装与设备入口

新 NAS 先应用 Model Management，让它创建独立的私有卷、内部网络和 `fairy-models_chat`、`fairy-models_ambient`、`fairy-models_memory` 三个投影卷。模型设置只经部署配置与部署机登录：

1. 在仅 root 可读的 `/volume1/docker/fairy-model-management/.env` 设置 `OPENCODE_GO_API_KEY`、`DEEPSEEK_API_KEY`（可只配置需要的来源）以及随机 `MODEL_SERVICE_TOKEN`（Chat、Ambient 共用同一值）；需要指定 Dream 初始模型时设 `MODEL_DEFAULT_MEMORY_MODEL`。重新应用 Model Management 发布使 env 生效；留空不会抹掉已保存的 key。
2. 在部署机使用 Node `^24.22.3 || >=26.13.1` 和模型管理的锁定依赖。从单仓根目录执行下面的命令。脚本在临时 `FAIRY_HOME` 中运行[模型管理登录工具](../../model-management/src/codex-cli.mjs)，校验临时状态，经 SSH/stdin 把凭据导入运行中的 Model Management 容器（`$FAIRY_HOME/.openai-codex-auth.json`，0600），在容器内再次核验 `status --json`，并删除临时登录目录。默认已登录时跳过，`--force` 重新授权。操作者在部署机上的浏览器完成登录（本地回环地址），不把授权 URL 或凭据写入日志或发布包。

   ```sh
   npm ci --prefix model-management  # 已执行 ./fairy install 时可跳过
   model-management/deploy/release.sh codex-login "${NAS_HOST:?SSH host alias}"
   ```

3. 从 Web 的 Model 面板配置 Chat、Ambient、Memory 的模型权限、默认模型与 Search Provider 顺序；面板不再提供供应商密钥或 Codex 登录。按 Chat 发布手册引导 Chat，配置与 NAS 的 Worker 绑定。Chat 与 Ambient 的部署环境都设同一个 `MODEL_SERVICE_TOKEN`，并分别使用 `CHAT_MODEL_MANAGEMENT_URL` 与 `AMBIENT_MODEL_MANAGEMENT_URL`（NAS 默认均为 `http://model-management:8782`）向 Model Management 上报搜索冷却。
4. Chat、Ambient 分别只读挂载自己的投影卷（`fairy-models_chat`、`fairy-models_ambient`）；启用中的独立 Memory 通过 `compose.interop.yaml` 只读挂载 `fairy-models_memory`，并设 `MEMORY_MODEL_PROJECTION=/run/fairy-models/models.json`。投影缺失或无效时等待恢复，不回退到环境变量。复用已有卷前，在隔离副本确认模型指派、会话索引和数据库均符合候选格式。新版不会自动转换旧数据；不匹配时暂停切换，保留原卷。Chat 的会话和 organizer 配置仍由 Chat 保存。
5. 启用 [Dream](unified-dreams.md) 时，使用独立 `fairy-memory_memory-data` 卷，直接打开 `DREAM_DB_PATH=/data/dream.sqlite3`。新库不导入旧记忆；切换前确认备份、回退组合及数据处置授权。Memory 至少配置一个非空角色令牌，`DREAM_CHAT_TOKEN`、`DREAM_AMBIENT_TOKEN`、`DREAM_CODE_TOKEN` 必须各自独立，只给对应受信客户端。Chat 持有所有者管理权限，浏览器只调用 Chat API；不将 `/v1/dream/*` 暴露给 Portal、设备页面或公网。

部署中验证设置可保存、Chat 能选中已分配模型，以及 Model Management 停止期间 Chat、Ambient、Memory 继续使用最后一次投影完成工作（Codex 仅到 access token 过期前）。Model Management 的备份与恢复见其发布手册。

尚未实测：上述模型凭据集中化基线的 NAS 镜像与卷、部署机上的真实浏览器 OAuth、线上 Codex access token 刷新，以及 Chat、Ambient、Memory 的跨服务联调均未做生产实测；在按实际发布记录完成验收前，不能记为已上线或已验证。

设备隔离发布前，先把 Code 和 Port Forward 的独立 hostname 加入现有 Portal Access 应用，再把两个 hostname 配到同一个 Worker 的独立路由。按 [Web 手册][Web] 验证未授权访问被拒、设备与转发链接使用各自的专用域名、Portal 同名路径返回 404，以及设备 Origin 对 Portal API 的隔离。先发布注入 Bridge Key 的 Worker，再逐台更新 Mac 和 PC 的 Bridge。更新 Windows Tunnel 时保留现有 VPC Service 和 Tunnel，公开 ingress 使用 404。验收 Code 的页面和 WebSocket，再验收原有 Port Forward。

生产入口为 `fairy.ibobby.app`，设备与转发分别使用 `code.fairy.ibobby.app` 和 `forward.fairy.ibobby.app`。三者都由原 Access 应用精确匹配，Chat 继续使用该应用的 audience。旧的 `agent.ibobby.app` 已停用。浏览器通知绑定到网站 origin，在新入口重新开启。iOS 的 Portal 和 Access 主机名在 [iOS 项目配置](../../ios-app/apps/ios/project.yml) 中设置。

[Web] · [Chat] · [Model Management] · [DSH Remote Host] · [iOS] · [Memory]

[Web]: ../../web-frontend/README.md
[Chat]: ../../chat/README.md
[ChatDeploy]: ../../chat/services/chat/executor/deploy/README.md
[Model Management]: ../../model-management/README.md
[DSH Remote Host]: ../../dsh-remote-host/README.md
[iOS]: ../../ios-app/README.md
[Memory]: ../../memory/README.md
