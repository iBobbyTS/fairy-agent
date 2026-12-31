# Fairy Chat NAS 发布与回滚

生产使用 Linux amd64 VMM 客机。按轮执行池可兼管一台按需唤醒的文档机；未配置时保留直连文档机能力。管理员在 DSM 创建并启动客机。发布脚本为已配置且通过就绪检查的 VMM 默认启用 `run_container`。在 NAS 的 `.env` 设置 `CHAT_EXEC_ENABLED=0` 可显式停用。发布会读取该配置，并保留 `.env` 和 `.env.tunnel` 的原始文件。

首次创建客机、私网地址和自动启动策略后，由具备部署授权的 SSH 账号执行初始化。生产证书建议由独立私有 CA 签发。向 Chat 提供客户端证书与私钥，向客机提供服务端证书、私钥、CA 和客户端证书指纹。CA 私钥留在发证端。

## 在 NAS 之外构建和上传 Chat

从单仓根目录执行本节命令，先提交 Chat 及其共享构建输入。构建机需要 Git、Node.js 24+、Python 3 和支持 `linux/amd64` 的 Docker Buildx。Apple Silicon 可使用已启用 amd64 模拟的 Colima。`build` 自动从根 `packages/` 同步共享源，Docker 上下文仅为 `chat/`；导出前复核生成副本、单仓提交以及 `chat/`、`tools/shared.mjs` 和实际共享导出源的清洁状态。归档记录固定架构、Compose 配置、镜像 ID、单仓提交和 SHA-256 校验表。下列 SSH 命令分别上传镜像、切换 Compose，应用时复用已安装的 VMM 连接与生产配置。

```sh
node tools/shared.mjs sync chat
deploy=chat/services/chat/executor/deploy
release=$(git rev-parse --short HEAD)
bundle=".agent-work/tmp/chat-release-$(date +%Y%m%d-%H%M)/nas-$release"

python3 -B "$deploy/build_nas.py" check-context
python3 -B "$deploy/build_nas.py" build "$release" "$bundle"
python3 -B "$deploy/build_nas.py" check "$bundle"
# 先在工作区完成全栈预检，核对上一版本、维护窗口及授权；以下命令会更改 NAS。
bash "$deploy/release.sh" nas-upload agent-nas "$bundle"
bash "$deploy/release.sh" nas-apply agent-nas "$bundle" /volume1/docker/agent-chat
```

上传前校验归档，上传后用 NAS 上的架构和镜像 ID 核对结果。`nas-apply` 上传配置并在 NAS 上复核其 SHA-256，再使用本地已加载的镜像执行 VMM 预检、数据备份和健康检查。已存在的相同镜像可重复上传。同名标签指向其他镜像时使用新的发布名。保留上一版镜像和发布产物，便于切回。未改动的 sandbox 和 documents relay 可复用本机构建机上与上一版 `nas.json` 镜像 ID 匹配的镜像。将 `--reuse-companions /path/to/previous/nas.json` 加到构建命令。

在新 NAS 上先安装模型管理组件并创建 Chat 使用的模型配置与私网，准备独立文档解析客机和客户端 TLS。然后创建 Chat 项目目录及其私有 `.env`、`.env.tunnel`，使用含 `vmmUrl` 和 TLS 的 NAS 配置包调用 `nas-apply`。原版 Chat、历史数据卷和 Compose 文件都无需事先安装。上面的构建包仅包含连接器模板，首次部署使用下一节的 `assemble.py nas` 补入连接器设置。

需要调整 NAS 连接器地址、TLS 或执行池时，用下节的 `assemble.py nas` 生成单独的应用配置包。上传镜像仍使用原构建包，`nas-apply` 使用新生成的配置包。凭据和证书始终通过私有渠道提供。配置包与镜像构建包均保存在操作机的本地私有目录。

## 互联安装与独立安装

构建包及 `assemble.py nas` 均携带 `compose.interop.yaml`，两类包必须有 `SHA256SUMS` 清单，覆盖全部 Compose 模板和配置文件。配置包携带的客户端 TLS 文件也要列入清单。**模板存在本身不启用互联**。在已准备好 `fairy-services` 外部桥接网络的 NAS，使用项目私有 `.env.interop`（普通文件、0600）选择互联模式。只能写互联参数，不放 `CHAT_*`、Docker 设置或其他服务的密钥。`FAIRY_INTEROP_TOKEN` 与 Ambient、Connector、Worker 一致；`FAIRY_CHAT_CONNECTOR_TOKEN` 只与 Connector 一致，两项不同且各至少 32 字符。密钥不进入镜像、快照或发布包。

- 启用时自动按 `compose.yaml` → `compose.nas.yaml` → `compose.executor-vmm.yaml`（已装 VMM）→ `compose.interop.yaml` 应用，按 `.env`、`.env.interop` 顺序传给 Compose。要求支持多 `--env-file`，DSM 2.20.1 已验证参数可用。`.env.tunnel` 只给 Tunnel。不要打印完整 `compose config`。
- 仅使用独立互联模板。三模板发布包、合并式网络配置或缺清单的包均拒绝使用，不自动转换已安装配置。已安装互联却缺凭据、网络或别名不对、误发布主机端口时，在备份切换前拒绝。独立安装未配置 `.env.interop`，不会因调用端环境变量意外启用。
- 独立与互联快照都要求 Compose 的 `SHA256SUMS` 及三项镜像 ID 的 `images.json`。按已核实的快照恢复对应模式，不补文件。若原版本未接入服务，先评估 Ambient、Connector 与 Worker 的联动回退。该操作不会回退密钥或数据库。
- DSM `nproc` 针对宿主同一 UID 的线程总数；新增同 UID 容器前核算 Node、探针并发和沙箱余量。当前 NAS 的 sandbox/documents 为 112/128，本机沿用独立覆盖。

### 检查与计时

`check-context` 核对 UI exports 和共享执行器输入白名单，不能替代 Buildx。备份无法 reflink 时，Docker stop 返回后最多等待 15 秒观察卷占用收敛；归档前后仍须只剩只读助手。Compose 启动的宿主命令预算为 900 秒，健康等待仍为 180 秒；切换后两个独立 `exec` 各计时、外层各 120 秒，应用自身的网络超时未延长。外层超时先结束本次命令及其 Compose 插件进程组，再触发回退，须留存第一个错误和最终运行镜像。

配套[全栈预检与验收](../../../../../platform-docs/docs/release.md)；NAS 重启时按[恢复手册](../../../../../platform-docs/docs/nas-recovery.md)逐项核实依赖。

## 准备新版 VMM 客机或连接器配置

以下本地命令以单仓的 `chat/` 为工作目录，先在单仓根运行 `node tools/shared.mjs sync chat`。

在操作机准备经过来源验证的官方 Node.js v24 Linux x64 归档和 Docker **29.2.1** amd64 静态归档，固定各自 SHA-256。构建任务镜像并保存 `docker image save` 归档。客机上的离线解析容器使用 `services/chat/Dockerfile` 的 `documents` target。NAS 的 `agent-nas/documents:<release>` 标签使用同一 Dockerfile 的 `documents-relay` target，负责转发 Unix socket 请求。NAS 上预载三个发布镜像标签 `agent-nas/{chat,sandbox,documents}:<release>`。可将内容未变的 sidecar 用其已验证的镜像 ID 加上新标签。

```sh
deploy=services/chat/executor/deploy
python3 -B "$deploy/tls.py" /private/path/executor-tls 10.10.1.20 --dns executor-vm.internal
python3 -B "$deploy/assemble.py" guest /private/path/guest-bundle release.json \
  node-v24-linux-x64.tar.xz docker-29.2.1.tgz task.tar.gz /private/path/executor-tls/server \
  --node-sha256 "$NODE_SHA256" --docker-sha256 "$DOCKER_SHA256" \
  --documents-image /private/path/documents.tar.gz
python3 -B "$deploy/assemble.py" nas /private/path/nas-bundle nas.json \
  --tls /private/path/executor-tls/chat
```

`release.json` 配置示例

```json
{
  "release": "candidate-1",
  "nodeVersion": "v24.22.3",
  "imageId": "sha256:<64 hexadecimal digits>",
  "documentsImageId": "sha256:<guest documents image ID>",
  "listenHost": "10.10.1.20",
  "chatPeerIp": "10.10.1.2",
  "port": 8443,
  "clientFingerprint256": "<SHA-256 fingerprint from tls-endpoint.json>",
  "cpuSet": "0",
  "slotCount": 1,
  "maxConcurrent": 1,
  "workBytes": 4294967296,
  "totalInputBytes": 16106127360
}
```

`chatPeerIp` 用客机实际看到的 NAS 源 IP。常见 Docker bridge 会使用 NAS 出口地址。工作盘按槽预分配固定大小，默认一槽 4 GiB，输入预算另计。首次准备还需为镜像和系统预留空间。已有工作槽的尺寸和数量由持久配置校验。

文档服务独立于任务工作区、任务公网配置和 `CHAT_EXEC_ENABLED`。客机运行按镜像 ID 固定的断网解析容器，只挂载专用通信卷并使用临时文件系统。NAS Chat 继续通过原 Unix socket 调用索引、读取和 Office 预览，转发器复用 VMM 双向 TLS 连接访问 `POST /v1/document`。现有附件、资源 ID 和索引可以继续使用。客机解析器不可用时请求报告不可用。先应用客机发布，再从 NAS 使用候选转发镜像检查 `GET /v1/documents/readyz`。联动回滚时先核对 NAS 与客机版本，再恢复对应组件。

打开任务公网访问时，在 VMM 的 `release.json` 增加

```json
{
  "publicNetwork": {
    "uplink": "ens3",
    "blockedPublicIpv4": []
  }
}
```

`uplink` 填该专用客机的 IPv4 出口网卡。若边界路由器会把公网 IPv4 回流到 NAS 或其他内部服务，将相关公网地址或网段填入 `blockedPublicIpv4`，或在边界路由器禁止回流。若地址会动态改变，应在路由器禁止回流。公网模式可使用任意公网 IPv4 目的端口，不发布容器端口，DNS 走公网解析器。它拒绝任务到客机本机、其他任务、私网、运营商共享网段和链路本地地址的流量。此模式要求 `nftables` 和配套的新任务镜像。用 `guest-bootstrap` 为现有客机安装缺失的系统工具，再应用相同发布流程。省略该字段时任务保持离线，包括直接通过 NAS Container Manager 执行的路径。

任务网络的 nftables 规则和桥接网络由 VMM broker 的启动前步骤配置，规则只在这台专用客机上创建。不要在它上面部署其他需要 IPv4 转发的服务。broker 在就绪检查和创建任务前核对规则，验证失败时拒绝执行。回滚到旧发布后使用离线任务模板。公网环境里直接运行 `pip install` 或 `git clone`。Python 环境随 `/work` 复用，客机和 NAS 的凭据没有挂载给任务。

`nas.json` 配置示例

```json
{
  "release": "candidate-1",
  "vmmUrl": "https://executor-vm.internal:8443",
  "chatUid": 1000,
  "imageIds": {
    "chat": "sha256:<64 hexadecimal digits>",
    "sandbox": "sha256:<64 hexadecimal digits>",
    "documents": "sha256:<64 hexadecimal digits>"
  }
}
```

例中的值应替换为该部署的实际配置。NAS 发布使用不可变的镜像配置 SHA-256。Docker classic 存储将它显示为 `.Id`，containerd 存储在镜像描述符中提供它。NAS 还核对候选 Compose 实际引用的镜像。任务镜像 digest 和归档校验和各有用途。

## 应用和回滚

群晖 VMM 首次安装可以使用 `vmm-seed/seed-disk.py` 为经过校验的 Debian 云磁盘注入私有 NoCloud 配置。随后由管理员在 DSM 导入磁盘、选择存储和网络、配置 VirtIO 网卡并启动客机。DSM 禁止 SSH 转发时，`vmm-seed/authorize-nas.py` 可在已联网、已安装 Guest Agent 的指定客机里追加 NAS 专用的部署公钥。它固定 SSH 主机指纹，并把专用私钥留在 NAS 管理员的私有目录。引导镜像和 seed 可能携带客机主机私钥，需要在私有目录内处理。

客机的创建、开机和关机由管理员单独操作。日常发布入口只部署客机服务与 Chat 配置。

SSH Host alias 须预先设置地址、端口和可信 host key，且具备用于此次发布的非交互 sudo。可用 `CHAT_EXEC_SSH_CONFIG` 指定独立的 SSH 配置文件。执行代码、镜像和运行时的安装属于管理员权限。发布入口使用 SSH 临时目录，只转交该角色需要的 TLS 文件。首次 Debian 客机可以用 `guest-bootstrap` 安装缺失的系统依赖并初始化运行时、固定 ext4 工作槽和 systemd 单元。日常发布用 `guest-apply`，复用原有账本和工作盘。

```sh
bash "$deploy/release.sh" guest-bootstrap agent-vmm /private/path/guest-bundle
bash "$deploy/release.sh" nas-apply agent-nas /private/path/nas-bundle /volume1/docker/agent-chat
```

客机启动时重建 loop 挂载并核对 backing file。broker 只监听私网 IP，systemd 单元将 IP 流量限制到配置的 NAS 地址，broker 继续核对双向 TLS 和客户端指纹。NAS 发布检查 Compose 项目和开关，再用新 Chat 镜像做带客户端证书的就绪探测。切换前（含停机升级），Chat 项目先把当前 Compose 配置和镜像摘要写入上一版快照，校验快照与镜像清单并把文件和目录落盘，再原子更新并回读核对 `previous` 指针；指针写失败或快照不可用则不切换，首次安装不建立快照。磁盘配置与运行中的 Chat 不一致时（上一次切换在装入候选配置后中断），未经健康检查的候选配置不作为回退目标：脚本改用与运行镜像一致的已保存版本，`previous` 指针保持不变，应用失败也回到该版本；找不到这样的版本则拒绝应用，需先回退或恢复运行版本的 Compose 文件。应用失败时恢复之前的 Compose 配置。`nas-rollback` 可在 Chat 已停止时启动已保存的上一版，启动前核对指针与快照（拒绝符号链接、缺失文件和损坏的镜像清单）、项目归属、镜像和现有卷；回退保留该快照，可重复回到同一版。

```sh
bash "$deploy/release.sh" guest-rollback agent-vmm
bash "$deploy/release.sh" nas-rollback agent-nas /volume1/docker/agent-chat
```

NAS 在切换 Compose 前为现有 Chat 卷创建一致性归档。支持 reflink 时，脚本短暂停写，严格按 CoW 捕获独立快照，然后恢复 Chat，再压缩和校验 `chat-data.tar.gz`。快速捕获最多等待 20 秒，独立 watchdog 尝试在发布进程中断后恢复暂停的原容器。存储拒绝 reflink 时，脚本安排停机、捕获未压缩的 `chat-data.tar`、重启原容器，然后校验。归档与校验没有随文件大小增长而触发的固定时限。非 CoW 存储需要根据卷大小预留停机时间和空间。备份期间请避免在 NAS 上手动启动 Chat 或挂载这个卷为可写。

Chat 已运行过的项目（存在项目容器、已保存版本或备份卷）在数据卷不可见时拒绝停机升级和回退，需先恢复经校验的备份，避免 Compose 新建空卷后启动空白系统；没有这些痕迹的首次安装不受影响。

每次尝试使用独立的 root 私有 Docker 卷 `agent-chat-backup-<release>-<attempt>`。只有包含 `COMPLETE`、且 `SHA256SUMS` 校验通过的归档可用于恢复。Compose 回滚会先归档现有卷，然后用它启动上一版镜像。恢复历史数据时，使用只读挂载备份核对归档，在单独空卷还原并用对应版本离线验证，再安排生产数据切换。备份移除由操作者单独处理。

已有 VMM 连接器的 NAS 可以省略 `vmmUrl` 和 `--tls` 以复用安装好的地址及证书。首次部署生产文档转发器需要配置 VMM 连接器。

已配置连接器的发布默认启用执行器。发布前和切换后都会探测 VMM，就绪检查失败会中止或回滚。设为 `CHAT_EXEC_ENABLED=0` 后重应用 Compose 可停用执行工具。使用文档转发器的发布仍会独立检查客机文档服务。完整 10 GiB 压测通过隔离 Chat 实例运行 [冒烟脚本](../../scripts/smoke-executor.mjs) 并显式设置 `CHAT_EXEC_SMOKE_10GIB=1`。

## 按轮克隆执行 VM

执行池空闲时不创建待机 VM，模型请求、服务启动和健康探针都不会开机。首个 `run_container` 才从封存模板分配克隆、开机和签发独立 mTLS 身份，同轮复用工作区，交付后回收。

工作区数、开机数和内存仍由 `vmm-pool.defaults.json` 控制。满载排队，不以空闲预热机占用开机配额。异常退出由原账本回收。

无法确认已删除的槽位会持久化隔离并保留配额，控制器重启后仍跟踪它。其余槽位在容量允许时继续服务。双向 TLS 的 `/readyz` 包含 `pool.admission`（`available`、`queued`、`blocked`）、`pool.standby` 和 `pool.quarantined`。正常满载仍可排队，隔离槽占满本池时才返回 503。DSM 延迟出现的克隆经独占名称、UUID 和网卡确认后清理。

1. 在独立 VMM 私有网络中建立一台专用 Linux 客机，安装 QEMU Guest Agent，再初始化一份全新的执行器客机发布。其 `release.json` 设 `poolMember: true`，排除文档镜像，工作槽和命令并发均设为 1。该客机用于制备模板，严禁处理真实任务。
2. 在该客机内以 root 运行 `python3 -I -B vmm-clone-guest.py seal`，然后在 DSM 关机，关闭自动启动，命名为 `agent-exec-template-v1`，描述填入 `Agent Chat one-turn executor template v1`。确认只有一张接入私有 VMM 交换机的 VirtIO 网卡。
3. 在 NAS 安装已校验的 Node v24 和本目录的 `install-vmm-pool.py`。以 `vmm-pool.example.json` 配置监听 TLS、专用的克隆证书 CA、模板 UUID 和可分配地址。将签发密钥留在 NAS，目录仅 root 可读。新路径使用独立 SQLite 文件。预留的地址只能交给克隆控制器分配。
4. 启动 `chat-executor-pool.service`，确认 `/readyz` 返回 `workspaceLifetime: turn`、`standby: none`，DSM 中没有新克隆。实测一个作用域内两步复用，结束后验证 DSM 和账本均已回收，另一轮使用不同 UUID。
5. 在 `nas.json` 设置 `poolUrl`。启用下述按需文档服务时将 `vmmUrl` 同样指向控制器，文档代理与 Chat 的客户端身份需获该控制器授权。未启用时 `vmmUrl` 仍指向独立文档机。

### 文档 VM 按需启动

在池私有配置里可选填 `documentGuest`。`id`、`name`、`description`、`networkId`、`mac` 必须来自独立文档机（单 VirtIO 网卡、DSM 自启关闭）；`host`、`port` 是该机私有 IPv4 和 HTTPS 端口。`serverFingerprint256` 为服务器证书的 64 位小写十六进制 SHA-256；`caFile`、`certFile`、`keyFile` 为控制器向该机认证所用的绝对路径。不能填池监听地址或执行模板。证书续签时同步更新指纹。

检查 `/v1/documents/readyz` 只核验管理面身份与可用状态，不承诺客机正在运行。只有合法 `/v1/document` 请求才可取得租约、冷启动并通过 TLS 验证解析器。并发请求复用一次启动，最后一个请求结束后空闲约 90 秒优雅关机。验收需在关机状态下发送合成 PDF 的 index/verify，检查结果及 DSM 回落至 shutdown；反复调用健康探针应不唤醒。未确认电源状态或证书时不转发，不自动强制关机。

## DSM 私有交换机

执行池可接到专用的 VMM 私有交换机。当前脚本使用 `10.231.86.0/28` 为 VM 提供固定地址，`10.231.86.16/30` 用于 NAS 控制通道。采用前应确认这两个网段与 NAS 的 LAN、Docker、VPN 及其他路由均不重叠。保持私有交换机只连接执行 VM。

`vmm-private-network.sh` 在独立 Linux 网络命名空间内配置网关与过滤。管理连接限于配置的 NAS 地址和 TCP 22、8443。客机公网 IPv4 出口经两级 NAT，过滤私网、链路本地地址和已观测到的公网回流地址。DSM 重载宿主防火墙可能暂时移除最外层 NAT，隔离规则仍在命名空间内生效。

将网络脚本和 `vmm-private-bridge.py` 安装到属于 root 的持久目录，在 `/etc/chat-executor-private-net.conf` 配置 `CHAT_EXEC_NETWORK_HOME`、`CHAT_EXEC_NETWORK_ID`、`CHAT_EXEC_NETWORK_UPLINK` 和 `CHAT_EXEC_NETWORK_ADMIN_IP`。使用配套的 systemd 服务和定时器，修复 DSM 重启或 VMM 重新创建桥接接口后的连接。刷新服务通过公网回显更新已观测的公网 IP。查询失败时关闭客机公网出口。生产验收应在 NAS 重启后复测固定 IP、TLS、公网出口和对 NAS 及 LAN 的隔离。

2026-12-02 的 DS1522+ 重启记录（Edmonton 时间）：13:15:24 已进入关机流程，13:17:34 内核启动，13:19:58 Tailscale 套件标记为运行，13:21:02 首次重新连上 SSH，13:21:39 Virtualization 套件就绪，13:24:25 Docker 就绪，13:25:19 验证文档解析可用。Cloudflare Tunnel 当时未自动启动，手动启动后在 13:25:44 注册成功。以后主动重启先给 SSH 约 6 分钟、整套生产服务约 10 分钟，再根据实际问题排查。SSH 能连后单独检查 Docker、Chat、文档解析和 Tunnel。

## 常驻客机验收

在同一台 Synology NAS 上，Debian 13 客机使用 2 vCPU、4 GiB 内存、64 GiB 虚拟盘、Docker 29.2.1 和 Node 24.22.3。从 NAS 上 Chat 的 Docker 网络通过双向 TLS 预检后，验证了无客户端证书的请求被拒绝。停止续租后，观测到正在运行的任务约 43 秒内退出，旧租约无法恢复。

独立 Chat 使用真实 DeepSeek 完成 10 GiB 文件交接和读取。Chat 首次上传 53.78 秒，触发工具至摘要校验完成 246.36 秒。下一轮复用工作目录，刷新和 fork 取得同一份交付物。验收期间对 Chat Host 的一次内存采样约为 301 MiB。测试客户端另做回环复验，完整流式发送 10 GiB 的峰值驻留内存约 63 MiB。

初次部署时 Chat 发布为 `20261201-executor-r3`，常驻客机调度器使用 `20261201-executor-r3-broker1`。切换前备份卷为 `agent-chat-backup-20261201-executor-r3-60edb33802d6`，旧 Compose 配置和镜像经过回滚预检。备份通过 SHA-256 校验，并在禁网临时卷中成功恢复。旧版镜像从临时卷启动并提供了模型与会话接口。当次生产容器健康，VMM 双向 TLS 预检通过，外部未授权访问返回 302。`.env` 和 `.env.tunnel` 的摘要前后一致，功能开关当时为 `0`。

生产文档迁移使用发布 `20261201-docvmm1`。NAS 上原解析服务切换到 mTLS 转发镜像，客机复用了同一份原解析镜像。生产 Chat 使用合成 PDF、DOCX、XLSX、PPTX 验证索引与工具读取，并验证三种 Office 预览。暂存索引在第 12 页关闭并重新打开后，成功搜索到第 14 页的 OCR 文本。客机解析容器实测为 UID 1000、只读根、无网络、seccomp 模式 2。此次发布时执行工具已启用，任务网络保持离线。

本地部署脚本测试

```sh
cd services/chat/executor/deploy
python3 -B -m unittest -v test_deploy.py
```
