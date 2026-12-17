# 本机一键部署

`fairy-stack.sh` 把 Fairy 的全部 Compose 项目跑在同一台 Colima 虚拟机（profile `fairy`）里，并在本机启动 Portal。

```sh
python3 -m pip install -r platform-docs/deploy/requirements.txt  # 首次安装，建议使用虚拟环境
platform-docs/local-stack/fairy-stack.sh up
```

然后打开 <http://localhost:8780>。首次运行会创建虚拟机、构建全部镜像并生成密钥；之后只构建源码有变化的仓库。本机需要 Colima、Docker CLI（含 Compose）、Python 3.9+ 和满足 Model Management 要求的 Node（带 npm）。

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

**开启表示满足对应的配置条件**，不检查镜像版本、账号授权、模型分配或服务可用性。HTTP 来源项只表示 Compose 已传入来源配置；Dream 指 Memory 至少配置了一个客户端令牌；Code 委派按 Chat 和 Ambient 两端都已配置计算。

从[配置模板](../config/features.example.yaml)创建 `platform-docs/config/features.local.yaml`，在 `switches` 下设置 `chat.file-search`、`chat.history-search`、`chat.resumable` 等布尔项。未指定时仍兼容 Shell 和 `.fairy-stack/local.env` 的旧开关。文件和历史语义检索还依赖 HTTPS `CHAT_PROJECT_EMBEDDING_URL` 和开发组密钥。预览无误后执行 `up` 生效。本机不启用原生执行器和本地上传绕过。

[平台功能注册表](../features.yaml)统一定义功能 ID、条件、开关和依赖。环境策略、校验和导出见[使用说明](../README.md#平台功能注册表)。

## 工作方式

**镜像跟源码走。** 每个镜像的标签是仓库的提交号，有未提交改动时再加上改动内容的摘要。源码变了，下次 `up` 只重建那个仓库，没变的直接复用。Ambient 依赖 Chat 仓库的 `dsh-base`，两者任一变化都会重建它。

**沿用各仓库的生产 Compose 文件。** 项目名、共享网络、数据卷和健康检查与 NAS 一致。本机差异只在 `compose/*.local.yaml`：

- 运行本机构建的镜像，而不是 NAS 上的发布标签。
- 关闭 Cloudflare Tunnel（`production-only` profile）。
- 文档解析直接在 Chat 项目内运行，不经 VMM 转发。
- 辅助服务使用全部 CPU。
- 去掉 NAS 的每用户线程上限（`ulimits.nproc`）。它按用户名统计整台宿主，同用户的容器会互相挤占；本机用 Compose 文件里按容器生效的 `pids_limit`。
- 服务端口发布到宿主回环地址，供 Portal 访问。

**共享资源自动创建。** 网络 `fairy-services`、内部网络 `fairy-models`，以及 Model management 写入的卷 `fairy-models_chat`、`fairy-models_ambient` 和 `fairy-models_memory`。

**Portal 在宿主机运行。** 它是 web-frontend 的 Worker，由 `wrangler dev` 以本地模式启动（`wrangler.portal-local.jsonc`），通过回环端口访问各服务。工具会重建 Chat 和 Model 面板的前端包，并把两个本地密钥写进 `web-frontend/.dev.vars`（该仓库已忽略此文件），不出现在进程参数里。日志在 `.fairy-stack/portal.log`。

| 地址 | 用途 |
| --- | --- |
| <http://localhost:8780> | Portal |
| <http://127.0.0.1:8781/api/chat> | Chat API |
| <http://127.0.0.1:8782> | Memory 管理页 |
| <http://127.0.0.1:8783> | Model management 管理 API（需要 `MODEL_ADMIN_TOKEN`） |

## 本机配置和密钥

工作区根目录 `.env`（0600）的字段和生产同步命令见[凭据分发](../docs/release.md#凭据分发)。本机只读取开发组和共享 OAuth 客户端。每次启动按 Compose 模板重新生成各项目的私有 env 文件。已有 Portal 进程首次切换到 localhost 回调时用 `restart`，之后换密钥用 `up`。开发端用 `http://localhost:8780` 注册回调，原有 127.0.0.1 入口也可用。

首次运行生成 `<工作区>/.fairy-stack/local.env`（权限 0600，不进任何仓库），已有文件缺少 `FAIRY_CHAT_CONNECTOR_TOKEN` 时补一个独立随机值供 Chat 与 Connector 共用。可用 `FAIRY_STACK_HOME` 改本机状态目录。

- `MODEL_ADMIN_TOKEN`、`FAIRY_INTEROP_TOKEN`、`MEMORY_SERVICE_TOKEN`、`MODEL_SERVICE_TOKEN`：自动生成的随机值。`MODEL_SERVICE_TOKEN` 供 Chat 和 Ambient 向 Model management 上报搜索供应商的冷却。
- Dream 默认关闭。按[接口说明](../docs/dream-interface.md)在本机私有设置里填写各端独立的 `DREAM_CHAT_TOKEN`、`DREAM_AMBIENT_TOKEN`、`DREAM_CODE_TOKEN`（可只填启用端，不能与旧服务令牌复用）。Dream 的模型来自 Model management 发布给 Memory 的投影：在 Settings → Model 的 Memory 列选择模型，或用 `MODEL_DEFAULT_MEMORY_MODEL` 初始化；`DREAM_API_URL`、`DREAM_MODEL`、`DREAM_API_KEY` 只在没有投影的独立部署里生效。不自动读取桌面凭据，已存在的设置文件不会自动补值。
- `CONNECTOR_ENCRYPTION_KEY`：自动生成。修改后 Connector 已加密的数据无法读取。
- `MODEL_DEFAULT_PROVIDER`：Model management 首次启动时分配给 Chat 的模型来源，留空用服务默认值。之后在 Portal 的 Settings → Model 里调整。
- `MODEL_DEFAULT_MEMORY_MODEL`：尚未保存 Memory 分配时用它初始化（例如 Dream 原先使用的模型）。之后在 Settings → Model 的 Memory 列调整。

本机服务启动后执行 `platform-docs/local-stack/fairy-stack.sh codex-login`，按浏览器提示完成授权。Settings → Model 管理模型权限、默认模型和搜索顺序。生产和本机各自授权，刷新令牌只保存在各自的模型管理卷里。


## 数据

| 卷 | 内容 |
| --- | --- |
| `agent-chat_data` | 会话、线程索引、附件和 Chat 的 DSH 凭证 |
| `agent-chat_document-socket` 等 | Chat 内部服务的通信套接字，可随时重建 |
| `fairy-model-management_data` | 供应商密钥、Codex 凭据、模型分配和搜索冷却状态 |
| `fairy-models_chat`、`fairy-models_ambient` | 发布给 Chat 和 Ambient 的模型配置、搜索策略和短期 Codex access token |
| `fairy-models_memory` | 发布给 Memory 的 Dream 模型配置 |
| `fairy-connector_connector-data` | Connector 账户、加密凭证和轮询进度 |
| `fairy-ambient_ambient-data` | Assistant、触发规则和运行记录 |
| `fairy-memory_memory-data` | Memory 数据库 |

`down` 和 `restart` 不删除卷。向卷里恢复数据前先停掉对应项目，否则服务会以空数据启动并覆盖刚恢复的文件。复制时用 `tar` 保留属主：

```sh
docker --context colima-fairy run --rm --user 0 -v agent-chat_data:/from:ro --entrypoint tar fairy-local/chat:<标签> -C /from -cf - . > chat-data.tar
```

旧镜像标签会留在虚拟机里，可用 `docker --context colima-fairy image prune` 清理。
