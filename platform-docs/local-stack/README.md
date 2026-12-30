# 本机一键部署

在 Fairy 单仓根目录执行。`fairy-stack.sh` 把全部 Compose 项目跑在同一台 Colima 虚拟机（profile `fairy`）里，并在本机启动 Portal。

**从旧工作区切换时先确认数据卷和设置。** 新目录不会隔离已有虚拟机或数据卷。先用原入口停掉旧栈，再显式选择原状态目录（若单仓就在旧工作区下，可在单仓根执行 `export FAIRY_STACK_HOME="$(cd .. && pwd -P)/.fairy-stack"`）。上一级已有 `.fairy-stack/local.env` 而所选状态目录尚未初始化时，脚本拒绝创建新密钥。不要为旧卷生成新密钥，尤其是 Connector 加密密钥。`FAIRY_STACK_HOME` 不改变开发凭据来源：另行确认单仓根的 `.env` 已按下文配置，脚本不会自动读取或复制上一级 `.env`。

```sh
python3 -m pip install -r platform-docs/deploy/requirements.txt  # 首次安装，建议使用虚拟环境
platform-docs/local-stack/fairy-stack.sh up
```

然后打开 <http://localhost:8780>。全新环境首次运行会创建虚拟机、构建全部镜像并生成密钥；之后按组件复用镜像。本机需要 Git、Colima、Docker CLI（含 Compose）、Python 3.9+ 和满足 Model Management 要求的 Node（带 npm）。

## 命令

| 命令 | 作用 |
| --- | --- |
| `up` | 启动虚拟机，构建缺少的镜像和 Portal 资源，按依赖顺序启动全部项目，启动 Portal |
| `build` | 用当前源码重新构建全部镜像和 Portal 资源，再启动 |
| `down` | 停止 Portal 和全部项目，数据卷保留 |
| `restart` | `down` 后 `up` |
| `codex-login [--force]` | 在部署机浏览器登录本机 Model Management，已有登录时跳过，`--force` 重新授权 |
| `status` | 列出容器状态和本机地址 |
| `features [--planned] [--json]` | 按注册表列出运行中或下次启动的功能配置、原因和统计 |
| `logs PROJECT` | 跟随一个项目的日志 |
| `compose PROJECT ARGS` | 对一个项目执行任意 `docker compose` 命令 |

`PROJECT` 取 `chat`、`model-management`、`memory`、`connector` 或 `ambient`。

## 功能开关与接入

```sh
platform-docs/local-stack/fairy-stack.sh features                  # 当前运行容器
platform-docs/local-stack/fairy-stack.sh features --planned        # 下次启动，修改配置后可先预览
platform-docs/local-stack/fairy-stack.sh features --planned --json # 用稳定 ID 读取结果
```

两种查询都不会启动、重建或重启服务。`features` 读取 `colima-fairy` 的运行容器，缺少相关容器时记为未知。`--planned` 需要已初始化的本机配置，沿用启动时的凭据渲染和 Compose 覆盖，在私有临时目录生成环境文件，用占位镜像标签和 CPU 范围解析配置，不覆盖现有 env。两者都支持 `--json`，只输出配置状态和原因，不输出凭据值。

**开启表示满足对应的配置条件**，不检查镜像版本、账号授权、模型分配或服务可用性。HTTP 来源项只表示 Compose 已传入来源配置；Dream 指 Memory 至少配置了一个客户端令牌（预览只看现有设置，不会生成首次启动的令牌）；Code 委派按 Chat 和 Ambient 两端都已配置计算。

从[配置模板](../config/features.example.yaml)创建 `platform-docs/config/features.local.yaml`，在 `switches` 下设置布尔项。预览后运行 `up` 生效。以下配置只用于本机，不修改 NAS。

- **语义检索**：将可信的 HTTPS `CHAT_PROJECT_EMBEDDING_URL` 和可选的 `CHAT_PROJECT_EMBEDDING_MODEL` 写入 `.fairy-stack/local.env`。密钥来自根 `.env` 的开发组。启用项目资料检索后，可分别开启 `chat.file-search`、`chat.history-search`。
  - **启用前确认外发范围和费用。** 查询和已有内容都可能发送到向量服务。文件检索包括附件与交付物的名称和提取文本、文档标题和正文、邮件草稿标题。历史检索包括归档会话与历史分支中的标题、可见用户消息、助手摘要，以及符合条件的短答或摘要失败后经过过滤的回复正文。详见 [Chat 存储与检索](../../chat/services/chat/README.md#storage-search-and-versioning)。
  - Chat 的 AI 搜索和会话语义检索需要 `chat.history-search`。空索引可从当前可见内容建立；结构不匹配的历史索引不会自动转换，语义检索不可用时可另发 `exact_text` 请求。
- **断点续传**：没有 Access 身份的本机测试需在私有 YAML 中同时指定 `chat.resumable: true` 和 `chat.local-uploads: true`。后者仅在本机叠加层生效，不接受 Shell 或旧环境文件单独开启。仅在可信本机使用，不对局域网发布端口或转发到公网。
- **隔离执行器**：私有 YAML 显式设置 `chat.exec` 和/或 `ambient.exec` 为 `true`。首次启动会构建任务镜像，并通过 `colima ssh` 在 `fairy` 虚拟机内以 root 设置独立的临时 systemd 服务和 ext4 稀疏工作盘。每端一个槽、1 GiB 工作盘和 1 GiB 总输入上限，仅挂载本端 Unix socket。任务断网，不使用 VMM 全局转发规则；构建可联网。探针失败时中止，不回退到宿主执行。`down` 停止受管执行器并保留卷与工作盘。虚拟机重启后重新执行 `up`。
- **Code 委派**：在 `.fairy-stack/local.env` 配置 `FAIRY_CODE_URL=http://host.lima.internal:8790` 和独立随机 `FAIRY_CODE_TOKEN`，按[本机设备格式](../../web-frontend/README.md#local-code-delegation-optional)创建 `.fairy-stack/code-devices.json`（0600）。`up` 管理 Mac 回环网关，`status` 检查进程。只转交已受信设备的 DSH 注册工作区；生产 VPC 绑定不会自动出现在本机。
- **Code Dream** 与委派相互独立。Memory 需要 `DREAM_CODE_TOKEN`，每台设备还需[支持 Dream 的 Desktop 插件和进程环境](../../dsh-remote-host/README.md#optional-code-dream-integration)。仅本机使用时 Desktop 端 URL 为 `http://127.0.0.1:8782`，其他设备需独立安全通道。

[平台功能注册表](../features.yaml)统一定义功能 ID、条件、开关和依赖。环境策略、校验和导出见[使用说明](../README.md#平台功能注册表)。

## 工作方式

**镜像跟源码走。** `up`、`build` 和 `restart` 构建前从单仓根运行 `node tools/shared.mjs sync`，功能预览不做同步。镜像标签按组件目录里 Git 跟踪及未忽略的新文件的路径、内容和可执行位计算，和单仓提交号无关。Chat 与 Web 还计入根 `packages/ui` 的共享源码和 `packages/contracts/chat.ts`。Memory 仅构建 Python 服务，不消费共享 UI。Ambient 的标签同时包含 Chat 摘要，因为它从 Chat 构建上下文读取 Fairy 运行时、锁文件和执行器客户端。

**沿用各组件的生产 Compose 文件。** 项目名、共享网络、数据卷和健康检查与 NAS 一致。本机差异只在 `compose/*.local.yaml`：

- 运行本机构建的镜像，而不是 NAS 上的发布标签。
- 关闭 Cloudflare Tunnel（`production-only` profile）。
- 文档解析直接在 Chat 项目内运行，不经 VMM 转发。
- 辅助服务使用全部 CPU。
- 去掉 NAS 的每用户线程上限（`ulimits.nproc`）。它按用户名统计整台宿主，同用户的容器会互相挤占；本机用 Compose 文件里按容器生效的 `pids_limit`。
- 对宿主发布的端口只绑定回环地址。Portal 通过 Chat 管理记忆，不直接访问 Memory。

**共享资源自动创建。** 网络 `fairy-services`、内部网络 `fairy-models`，以及 Model management 写入的卷 `fairy-models_chat`、`fairy-models_ambient` 和 `fairy-models_memory`。

**Portal 在宿主机运行。** 它是 web-frontend 的 Worker，由 `wrangler dev` 以本地模式启动（`wrangler.portal-local.jsonc`），通过回环端口访问各服务。`chat`、`model-management`、`model-management/web`、`web-frontend` 分别安装依赖。首次没有依赖戳、锁文件或包清单变化、Node 版本变化或必需模块缺失时，在对应目录重新运行 `npm ci` 并重建 Portal 资源；缺少最终资源也会重建。

`MODEL_ADMIN_TOKEN` 或 `FAIRY_INTEROP_TOKEN` 轮换后运行 `up`，脚本会重启本目录受管的 Portal，原子更新 `web-frontend/.dev.vars`（0600，Git 忽略）。令牌不进命令行、镜像标签或构建戳。遇到未知 PID 或端口占用时，先核对原进程和状态目录；脚本不会按端口杀进程。日志在状态目录的 `portal.log`。

| 地址 | 用途 |
| --- | --- |
| <http://localhost:8780> | Portal |
| <http://127.0.0.1:8781/api/chat> | Chat API |
| <http://localhost:8780/#settings/memory> | Portal 记忆设置（经 Chat Host） |
| <http://127.0.0.1:8782/health> | Dream 健康检查（启用时返回 `200 {"ok":true}`） |
| <http://127.0.0.1:8783> | Model management 管理 API（需要 `MODEL_ADMIN_TOKEN`） |

## 本机配置和密钥

单仓根目录 `.env`（0600）的字段和生产同步命令见[凭据分发](../docs/release.md#凭据分发)。本机只读取开发组和共享 OAuth 客户端。每次启动按 Compose 模板重新生成各项目的私有 env 文件。已有 Portal 进程首次切换到 localhost 回调时用 `restart`。开发端用 `http://localhost:8780` 注册回调，原有 127.0.0.1 入口也可用。

首次运行默认生成 `<单仓根>/.fairy-stack/local.env`（权限 0600，不进 Git），Chat 和 Connector 共用独立的 `FAIRY_CHAT_CONNECTOR_TOKEN`。已有配置缺少必需令牌或整组 Dream 角色字段时启动失败，不追加、不轮换。可用 `FAIRY_STACK_HOME` 指定本机状态目录的绝对路径。

- `MODEL_ADMIN_TOKEN`、`FAIRY_INTEROP_TOKEN`、`MODEL_SERVICE_TOKEN`：自动生成的随机值。`MODEL_SERVICE_TOKEN` 供 Chat 和 Ambient 向 Model management 上报搜索供应商的冷却。
- 仅创建全新设置时，生成三个独立的 [Dream](../docs/dream-interface.md) 角色令牌 `DREAM_CHAT_TOKEN`、`DREAM_AMBIENT_TOKEN`、`DREAM_CODE_TOKEN`。已有任一字段（含空值）则不补齐、不轮换。Chat 和 Ambient 各自只收到本端令牌；Code 设备需单独配置。清空某端令牌可停用该端；要关闭 Dream，保留三行并将值清空，再执行 `up`，脚本停止 Memory、保留数据卷，其他服务照常启动。不要删除全部三行。
- 未保存指派时默认精确选择订阅 `openai-codex:gpt-6.3-astra`、优先 `high`。需先在 Model Management 完成 Codex 登录。已有指派（含关闭）优先；可在 Settings → Model 的 Memory 列更改模型和推理档位。显式 `MODEL_SEED_MEMORY_FROM_CHAT=1` 可从 Chat 初始化；独立部署无投影时才用 `DREAM_API_URL`、`DREAM_MODEL`、`DREAM_API_KEY`。
- `CONNECTOR_ENCRYPTION_KEY`：自动生成。修改后 Connector 已加密的数据无法读取。
- `MODEL_DEFAULT_PROVIDER`：Model management 首次启动时分配给 Chat 的模型来源，留空用服务默认值。之后在 Portal 的 Settings → Model 里调整。
- `MODEL_DEFAULT_MEMORY_MODEL` 可指定完整目录 ID，优先于从 Chat 初始化；显式空值关闭初始化。
- Memory 直接打开 `DREAM_DB_PATH=/data/dream.sqlite3`；文件不存在时新建空库，不读取或回填旧库。无需向 Memory 提供向量服务配置或密钥；Chat 的语义检索单独配置。

本机服务启动后执行 `platform-docs/local-stack/fairy-stack.sh codex-login`，按浏览器提示完成授权。Settings → Model 管理模型权限、默认模型和搜索顺序。生产和本机各自授权，刷新令牌只保存在各自的模型管理卷里。


## 数据

| 卷 | 内容 |
| --- | --- |
| `agent-chat_data` | 会话、线程索引、附件和 Chat 的独立模型凭据 |
| `agent-chat_document-socket` 等 | Chat 内部服务的通信套接字，可随时重建 |
| `fairy-model-management_data` | 供应商密钥、Codex 凭据、模型分配和搜索冷却状态 |
| `fairy-models_chat`、`fairy-models_ambient` | 发布给 Chat 和 Ambient 的模型配置、搜索策略和短期 Codex access token |
| `fairy-models_memory` | 发布给 Memory 的 Dream 模型配置 |
| `fairy-connector_connector-data` | Connector 账户、加密凭证和轮询进度 |
| `fairy-ambient_ambient-data` | Assistant、触发规则和运行记录 |
| `fairy-memory_memory-data` | Dream 数据库（容器内 `/data/dream.sqlite3`） |

`down` 和 `restart` 不删除卷。向卷里恢复数据前先停掉对应项目，否则服务会以空数据启动并覆盖刚恢复的文件。复制时用 `tar` 保留属主：

```sh
docker --context colima-fairy run --rm --user 0 -v agent-chat_data:/from:ro --entrypoint tar fairy-local/chat:<标签> -C /from -cf - . > chat-data.tar
```

旧镜像标签会留在虚拟机里，可用 `docker --context colima-fairy image prune` 清理。
