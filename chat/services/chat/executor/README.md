# Chat 原生执行器

默认执行路径是同一台 NAS 上的 VMM Linux 客机。Chat Host、调度器和 Docker 任务镜像通过独立协议接入。加载执行器的 Compose 配置后默认启用 `run_container`，可用 `CHAT_EXEC_ENABLED=0` 显式关闭。工具仅在所选后端就绪时提供给模型。 [完整开发计划](../../../docs/chat-run-container-development-plan.md)

在 Chat 配置按轮克隆控制器后，有开机配额时，控制器保持一台从关机模板克隆出的待命 VM。每轮首次调用接管待命机，同一轮复用工作区，交付完成后销毁 VM。文档解析使用独立常驻客机。

VMM 支持由部署配置开启公网 IPv4。任务仍在独立的低权限容器里运行，私网、宿主和任务之间均由客机防火墙隔离。公网模式下可直接运行 `python`、`pip install` 和 `git clone`，Python 虚拟环境随工作盘跨调用复用。直接容器路径继续禁网。 [部署配置](deploy/README.md)

## 选择执行后端

| `CHAT_EXEC_BACKEND` | 连接方式 | 输入文件 |
| --- | --- | --- |
| `vmm`（默认） | Chat 通过私网的双向 TLS 连接客机调度器。Docker socket 留在客机。 | Chat 核准文件版本后向客机流式传输，客机保存一份可复用的只读副本。 |
| `container` | 调度器与 Chat 在同一宿主，使用私有 Unix socket。部署前验证 seccomp、配额及其他隔离限制。 | 通过 Unix socket 流式交接。同卷 reflink 优化是后续工作。 |

默认值在环境变量留空或未设置时生效。后端无法连接或隔离检查失败时，所选后端不可用。切换后端由部署者显式设置。当前 NAS 的 DSM Docker 未通过 seccomp 检查。

调度器部署后，可从 Chat 所在环境运行 `npm run check:executor --workspace agent-chat`。它只查询所选后端的 `GET /readyz`，要求返回协议版本 `1`、对应的 `backend` 和 `ready: true`。通过预检属于接入条件之一，生产启用还要完成计划中的端到端验收。

| 配置 | 用途 |
| --- | --- |
| `CHAT_EXEC_VMM_URL` | VMM 后端的 HTTPS origin，例如 `https://executor-vm.internal:8443`。证书需覆盖所用主机名。 |
| `CHAT_EXEC_VMM_CA_FILE` | 校验客机服务证书的 CA 文件绝对路径。 |
| `CHAT_EXEC_VMM_CERT_FILE`、`CHAT_EXEC_VMM_KEY_FILE` | Chat 客户端证书和私钥文件的绝对路径。以只读文件注入。 |
| `CHAT_EXEC_SOCKET` | 显式选择 `container` 后使用的 socket 绝对路径，默认 `/run/chat-executor/executor.sock`。 |

## 部署

在执行端用 Node.js 24 或更高版本运行 broker，使它和本地 Docker daemon 从同一个挂载命名空间验证目录。配置文件由 root 持有。为 broker 单独准备 SQLite 目录、输入暂存根和预挂载的工作槽。每个工作槽是独立的限额 ext4 loop 文件系统，使用 `nodev,nosuid`，处理任务的 UID 由各槽独占。输入暂存盘另留足空间接收完整的 10 GiB 文件。保存临时盘的文件系统也需要保留容量水位。

```json
{
  "backend": "vmm",
  "listen": {
    "host": "10.10.1.20",
    "port": 8443,
    "caFile": "/etc/chat-executor/ca.pem",
    "certFile": "/etc/chat-executor/server.pem",
    "keyFile": "/etc/chat-executor/server.key",
    "clientFingerprint256": "<Chat client certificate SHA-256 fingerprint>"
  },
  "dbPath": "/var/lib/chat-executor/state/ledger.sqlite",
  "docker": {
    "dockerPath": "/usr/bin/docker",
    "imageId": "<local immutable sha256 image ID>",
    "instanceId": "chat-executor",
    "inputRoot": "/var/lib/chat-executor/input",
    "slots": [{ "id": "slot-0", "uid": 61100, "root": "/var/lib/chat-executor/slots/slot-0" }],
    "cpuSet": "0"
  },
  "limits": { "maxConcurrent": 1, "maxEnvironments": 1, "workBytes": 4294967296, "totalInputBytes": 16106127360 }
}
```

按实际私网地址、证书和 Docker 资源预算填写配置。先在执行端加载任务镜像，再运行 `node services/chat/executor/broker.mjs /etc/chat-executor/broker.json`。生产部署用系统服务托管进程。VMM 私网仅向 Chat 开放调度端口，VM 的 Docker socket 和 NAS 共享目录留在各自的权限边界内。

Chat Compose 与常规文件叠加 `compose.executor-vmm.yaml`，设置 `CHAT_EXEC_VMM_URL` 和 `CHAT_EXEC_CLIENT_TLS_DIR`。可以在 Chat 容器内运行 `node /app/services/chat/scripts/check-executor.mjs`，按部署实际挂载的客户端证书做预检。NAS 发布脚本在应用默认启用配置前验证就绪状态。如果显式部署 DSM 路径，broker 改用 `backend: "container"` 和 `listen.socketPath`，Chat 改叠加 `compose.executor-container.yaml`。socket 的组权限需要匹配 Chat 容器读取权限。

## 联调

在独立的测试 Chat 数据卷配置真实模型凭据，再运行 `node services/chat/scripts/smoke-executor.mjs`。脚本核对模型触发的附件哈希、工作区复用和刷新及 fork 后的下载。配置按轮克隆控制器时，设置 `CHAT_EXEC_SMOKE_TURN_VM=1`，验证同一轮复用和下一轮工作区为空。加 `CHAT_EXEC_SMOKE_10GIB=1` 会向该测试 Chat 发送 10 GiB 合成附件。为 Chat 保存的原件、执行端输入副本及测试运行预留磁盘空间。

## 2026-12-01 隔离探测

| 检查 | DS1522+，DSM Linux 4.4.302+、Docker 24、cgroup v1 | 本地 Linux 6.8、Docker 29、cgroup v2 |
| --- | --- | --- |
| seccomp | Docker 只报告 AppArmor，任务进程缺少 `Seccomp` 字段，闸门拒绝准入 | 实测过滤模式 2 |
| AppArmor 与进程权限 | `docker-default (enforce)`，解除全部 capabilities，非零 UID/GID，`setpriv` 确认 no-new-privileges | 通过相同检查 |
| CPU、内存和交换 | 亲和性限定为 CPU 0，内存上限 128 MiB，内存含交换上限也为 128 MiB | 单核亲和性、128 MiB 内存、0 交换 |
| 进程上限 | 缺少 pids 控制器，专属 UID 配合硬 `RLIMIT_NPROC=16` 允许 9 个休眠子进程，拦截另外 11 次启动 | 使用同一 `RLIMIT_NPROC` 探针得到相同结果 |
| 挂载和网络 | 只读根，16 MiB `/tmp`，无生产挂载，仅私有回环 | 通过相同检查 |
| 工作盘 | 待验证实际部署后端 | 64 MiB ext4 测试盘的 `/work` 和 `/out` 共用硬上限，写满后返回 `ENOSPC`。清空测试文件后另测 inode 用尽。首个容器销毁后，第二个容器可读取保留文件。 |
| CoW 输入 | 先前使用 16 MiB 合成文件在同一 Chat Btrfs 数据卷内实测 reflink，目标位于该数据卷外时返回 `EXDEV`。10 GiB 端到端尚待测量。 | 挂载、复制路径和性能按部署平台验收 |

群晖主机已有 Virtual Machine Manager 套件和 KVM 设备节点。默认路径需在正式 Linux 客机上验证 Docker 隔离，再单独验收授权文件传输、撤回和 10 GiB 输入的读写成本。 [Docker seccomp 文档](https://docs.docker.com/engine/security/seccomp/) · [群晖 VMM 兼容性](https://www.synology.com/en-us/dsm/packages/Virtualization)

## 重跑探针

`container.sh` 使用已加载、无隐式挂载卷的 Node 镜像。提供空闲探针 UID 和有效 CPU ID。退出码 `2` 表示至少一项隔离能力未通过。脚本可通过 stdin 交给远端 `sh -s`，NAS 上可追加 `--sudo` 使用 `/usr/local/bin/docker`。

```sh
sh services/chat/executor/probe/container.sh LOCAL_NODE_IMAGE_ID 61123 0
```

`workspace-slot.sh` 在可丢弃的 Linux Docker 虚拟机用临时 ext4 磁盘测试硬空间上限、inode 上限和保留行为。运行需要 root、loop 和 ext4 支持。

```sh
sudo sh services/chat/executor/probe/workspace-slot.sh LOCAL_NODE_IMAGE_ID
```

## 构建固定任务镜像

```sh
docker build --platform linux/amd64 -t agent-chat-executor-task:dev services/chat/executor/task
python3 -B -m unittest discover -s services/chat/executor/task -p 'test_runner.py'
node --test services/chat/executor/docker-backend.test.mjs
docker run --rm --platform linux/amd64 --network none --read-only --cap-drop=ALL \
  --security-opt=no-new-privileges --tmpfs /tmp:rw,noexec,size=128m,mode=1777 \
  -v "$PWD/services/chat/executor/task/test_image.py:/test_image.py:ro" \
  --entrypoint /usr/bin/python3 agent-chat-executor-task:dev -I -B /test_image.py
```

构建时从 Debian 和 PyPI 安装工具并生成 `/opt/chat-executor/capabilities.json`。镜像内的[文件操作指南](task/file-guide.md)供 Chat 和 Ambient 通过 `run_container` 查阅。上面的离线测试检查 Office 创建、修改和重开，PDF 提取、中文字体与音视频处理；它直接调用镜像内的 Python，不验证代理调度。

运行时入口先检查 seccomp、no-new-privileges 和 Linux capabilities，通过后才接收 Shell 程序。日常使用可用 `python3 -m venv --system-site-packages /work/venv` 在工作盘上保留临时依赖并访问预装库。

## 本地执行验收

在隔离的 Linux 6.8 Docker 环境，从 Docker 后端调用 Linux/amd64 候选镜像。合成任务验证了只读输入、ExifTool 写入及回读 JPEG 标签、pandas 生成 Excel 并由 openpyxl 回读、Clang 编译并反汇编 AArch64 目标文件，以及 FFmpeg 编码和 FFprobe 读取视频。后续容器读到了前一任务保留的 `/work` 文件。非零退出码、超时、输出超限和活动任务取消均得到预期结果，Docker 确认回收后才清理测试工作盘。

Chat 的 `npm test` 共 112 项通过，任务 runner 另有 9 项通过。DeepSeek Flash 在独立 Chat 连续两轮使用真实 Docker 执行器，覆盖 1 MiB 合成附件的哈希交付、`/work` 复用、刷新和 fork 后取得同一交付文件。

NAS 实测使用临时 Linux/KVM 客机、2 vCPU、3 GiB 内存和固定 Docker 29.2.1。独立 Chat 接收并保存 10,737,418,240 字节的合成附件耗时 60.90 秒。单独的 NAS→客机 mTLS 传输验证耗时 252.24 秒，约 40.6 MiB/s，发送端与接收端 SHA-256 一致。换用固定版运行时后，调度器重启保留了 Chat 已导入的输入。真实 DeepSeek 调用令容器完整读取 10 GiB，交付的摘要与独立读回的 Chat 原件一致，该回合耗时 224.68 秒。下一轮 37.94 秒复用 `/work`，刷新和 fork 均能下载同一交付物。临时客机使用群晖的 KVM 引擎和专用测试盘。

在同一客机上，隔离探针逐项检查任务 UID、仅回环接口、只读输入、1 GiB 内存、零交换、64 个进程和单核亲和性，并确认任务中没有数据根、NAS 共享目录、Docker socket 或 KVM 设备。探针完成后下载交付文件核对了执行标记。

Host 在续租前复核当前文件授权。活动授权默认 45 秒，失联后客机自行停止执行、阻止交付并回收失效工作区。空闲工作区继续按原 TTL 保留。broker 对从已验证文件描述符读出的产物记录 SHA-256，Chat 在提交附件前通过流式接收独立校验摘要。回归覆盖了双向 TLS 断开后的租约到期和同长度但内容不同的交付文件。

常驻 VMM 客机、备份、发布和回滚使用 [部署自动化](deploy/README.md)。NAS 的现有功能开关由操作者管理，发布脚本保留开关的有效值。
