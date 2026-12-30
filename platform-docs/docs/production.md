# Fairy 生产版本

最近一次联合发布：2026-12-25 UTC，NAS 业务服务基于本机 `main` 的 `18f9cd7`；随后独立发布 Code 双入口 `bc78a8a` 和全站网络组件 `727dc412689bc6c56fd020088760e71ccff4a46f`。各组件的构建来源见下表。流程见[发布手册](release.md)。

| 组件 | 实际运行版本 | 验收 |
| --- | --- | --- |
| Chat、沙箱、文档转发 | `18f9cd7`，独立 `compose.interop.yaml` | 执行池及文档后置检查通过；模型接口 200，返回两个模型，默认 `deepseek-v4.1-flash`。 |
| Model Management | `models-e92a48df4df1` | 模型配置已应用，保留 Chat、Ambient 默认分配；Memory 暂未选定模型。 |
| Ambient | `e92a48df4df1-e92a48df4df1` | 与最终 Chat 的 DSH 基础配置摘要一致。助手与来源接口通过，无已配置助手。 |
| Connector | `e92a48df4df1` | 账号列表读回成功。OAuth 未启用。 |
| Memory | `29db72e`，首次安装 | 仅 NAS 回环 `127.0.0.1:8782`，容器内及回环管理接口 200。未连接用户 Dream 数据源。 |
| VMM | 常驻文档客机 `e92a48d`（解析镜像 `sha256:e2291721560a70273f3cd76262468a78276393913d76bd6c95b8d5a62a470ea1`），Node 24.22.3、Docker 29.2.1 | 原 mTLS 和任务镜像不变。相同单页 PDF 生产 index/verify 均 200。原池控制器和模板未重装。 |
| Cloudflare Worker | `4e43558a-cb4c-4ce0-ac90-3cf120ab99d4`，标签 `727dc412689b`，流量 100% | Wrangler 正式发布，保留原 VPC、Access 与四个 Code 目标。自动、仅 LAN、仅 VPN、仅云端各通过登录态 Portal 10/10；Chat 模块摘要与 NAS 一致。未推送，无同 SHA 的 GitHub Actions 或 Workers Builds 验收。 |
| NAS 私网 Gateway、Relay | `fairy/nas-network:727dc412689b`，首次启用 | 新增两条 TLS 入口。NAS 实测家庭 LAN 与 Tailscale 转发，匿名业务请求 401、错误 Origin 403、Bridge 404。七个业务页面的请求均为 200；Code 两台设备自动选择 LAN。没有重建 Chat、Tunnel 或 DSH。 |
| NAS 证书管理 | `fairy-certificates`：隔离的 `issuer`、`publisher` 和本机安装 timer | 2026-12-25 UTC 接管 NAS、Mac 1、PC 1。NAS 完成注册、六条 DNS 读回和真实 DNS-01 TXT 创建/解析/清理；双节点 LAN、VPN 同步及原链安装通过。两容器零重启，Portal 10/10，六入口 TLS 挑战均 200。 |
| Windows DSH | 插件 `0.5.1`，Bridge ready | 原 DSH 未重启。PC 1 的 LAN / VPN 独立监听，用户登录时启动；Chrome 的 LAN、VPN 页面、会话与状态均返回 200，Windows 确认 LAN 连接使用物理网卡地址。 |
| Mac DSH / iOS | Mac 插件 `0.4.7`，iOS 沿用已安装版本 | Mac 1 用户级 LAN / VPN 入口已上线，LAN 页面及会话列表通过；已构建 `0.5.1` 插件包与 SideStore IPA，未安装、未重启。 |

## NAS 镜像配置摘要（linux/amd64）

| 服务 | SHA-256（Docker 配置 ID，不是 OCI manifest） |
| --- | --- |
| `agent-nas/chat:18f9cd7` | `sha256:b99b5ae681229dba6351e3556d890f43ba5c3c3140f645b11e89e4a358c03ce8` |
| `agent-nas/documents:18f9cd7` | `sha256:669bfaa2a8765b3fd68885b4ab6f15e06ac36fd7b33353aeb4214ed098432bae` |
| `agent-nas/sandbox:18f9cd7` | `sha256:ec0aeb07a509f6c90344d7179a118ec69c7083a1a19e892d69ffdfedef8b376b` |
| `cloudflare/cloudflared:2026.10.7` | `sha256:5436e6763af2b3fb02aad5f5caebf4291e2bded1ea89b8cae774a06f55f91110` |
| `fairy/ambient:e92a48df4df1-e92a48df4df1` | `sha256:2f65cfa6c658ec8e81fa8fbf78a882af257f848fb7d9f2a80ebfb99868089f21` |
| `fairy/connector:e92a48df4df1` | `sha256:b9901ee4573e1e2e6d90c969fc1c898e5ea2a41760a664a9e0e960b1b3254d29` |
| `fairy/model-management:models-e92a48df4df1` | `sha256:c32b08f47ab791299310d5cff97dd38e6952b7092025e33e57e4f2c0200a9cf8` |
| `fairy-memory:29db72e` | `sha256:4d099c10d4649ae28018ff0093ee9f408ac1d6fe1f48df3ecce347ad74468311` |
| `fairy/nas-network:727dc412689b` | `sha256:d822a7e5de2a47689a29cad144746731dd5fce5e0cf8570c20d4b4edb98ea905` |
| `fairy/certificate-runtime:py313-acme5.12.1`（仅离线依赖，运行配置独立） | `sha256:86a5d7e83b132af678a31e511f4d97b9df2b4b13fd1e38fc0e38a2232267cb13` |

## 互联与回退边界

- 全站私网回退点：Worker `7c828ff6-5dc6-4a56-9af7-7cbdb305273f`（`bc78a8a`，仅 Code 双入口）。先核对恢复四个 Code 目标与签名配置，再停用本次 NAS 专属 TCP 9443 和 `fairy-nas-network` 项目。回退后刷新 Portal 和 Service Worker；不回滚 NAS 业务数据。
- [NAS 网关](../../web-frontend/docs/direct-access.md) 加入现有 Chat 网络命名空间；重建 Chat 容器后需重建 Gateway 并复验。LAN 绑定固定家庭地址；VPN 通过同机 Tailscale Serve PROXY v1 仅放行 Mac 1、PC 1。两条入口共用 NAS 密钥与 DNS-01 证书（2027-03-25 UTC 到期）。
- 证书由 NAS 独立维护，不依赖 Mac 登录。`fairy-certificates` 位于 NAS `/volume1/docker/fairy-certificates`，Python 运行镜像只装依赖，NAS 私有目录的挂载脚本与登记表是运行配置，不属于 Worker 版本。操作机留存脱敏验收和安装源 `nas-certificates-20261224-2150`；部署时核实运行配置摘要。签发容器单独只读挂载原有 Cloudflare Token，ACME 账户在 NAS 新建。原 Mac 工作区 Token 未删除；轮换凭据须同步更新 NAS 并重新创建签发容器。
- 签发器每 6 小时检查 3 个固定 CSR，剩余 30 天时通过 Let’s Encrypt DNS-01 续签，失败 1 小时重试。节点离线不影响签发，设备私钥不出本机。`fairy-certificate-install.timer` 每 15 分钟调用原 NAS 安装器，验证、原子换链、HUP、双入口复核，失败恢复旧链。现有证书未到期，未强制重新签发；未演练 NAS 重启。
- Mac 的 `app.ibobby.fairy.mac1-certificate-sync` 和 Windows 的 `Fairy Code PC1 Certificate Sync` 登录及每 10 分钟访问 NAS HTTPS 9444（家庭 LAN 优先，VPN 回退），使用独立节点凭据并固定 NAS 公钥。同步客户端核验域名、密钥及有效期后保留上版并原子换链；现有 Code 入口自行热加载。签发器只接受近期家庭网卡来源，变更 A 记录前核对受管记录、目标 TLS 和登记公钥；VPN 地址和 NAS 地址保持固定。轮换设备密钥须重登 CSR，轮换 NAS 密钥还须同步更新两端公钥固定值。
- 回退时先停止 NAS 签发和安装 timer、两端同步客户端，确认最新证书链后再恢复旧 Mac 的 `app.ibobby.fairy.{nas,mac1,pc1}-maintenance`（原配置保留，已卸载并禁用）。只关闭新增 9444 转发，勿清空原 9443。证书管理中断不影响已安装证书有效期间的直连。
- 首版 `60cd676` 镜像的程序文件继承构建目录 0600，UID 1000 无法读取，未切换 Worker。`727dc41` 固定程序只读权限，隔离启动和上线验收通过。DSM 内核忽略两个新容器的 `pids_limit`。操作机证据：`nas-release-20261224-2108`。
- 同一 NAS Tunnel 的四个绑定：`NAS_CHAT` → `127.0.0.1:8781`、`NAS_MODELS` → `model-management:8782`、`NAS_AMBIENT` → `fairy-ambient:8784`、`NAS_CONNECTOR` → `fairy-connector:8789`。核对绑定 ID 时参照 [Web 部署配置](../../web-frontend/wrangler.jsonc)。Code 跨服务委派凭据未配置。
- Chat `previous` 指向 `f9d1401`；`agent-chat-backup-18f9cd7-ddd345f84904` 的 COMPLETE、SHA256SUMS 已核对。文档客机前版 `20261201-231ff88-vmm`。需先回退依赖 verify 的 Chat，再回退客机。
- 前一模型管理 `models-17e267361726`、Ambient `af881abb8989`、Connector `cee64e7c5cad`。配置与服务卷备份位于 NAS 私有归档 `fairy-release-e92a48d-20261224-1738-verified`。回退 Chat 时必须同时核对配套模型投影，旧版 Chat 在新版投影下曾返回 503。不要把代码回退当作数据库回退。
- Code 双设备发布前，PC 1 单设备版为 `1952fc96-530e-49c1-882e-417bfef9012f`，无私网入口的基线为 `b7c2aeb6-990e-4164-ae33-e9d8adc19550`。回退前核实 Access、绑定与票据兼容性。回退或下线先撤销受影响的签发目录，再停相应设备入口。
- 首次切换在 DSM 重建容器时超出外层 420 秒，自动回退与原 Compose 插件曾短暂并发。修复后启用独立进程组，外层预算 900 秒，健康等待仍为 180 秒。复发风险仍取决于磁盘延迟；保留两轮日志和部署证据：`fairy-full-deploy-20261224-1720`。

## 验证边界

- 未发送模型请求、未实测 OAuth 刷新、邮件收发、Office 交付或 NAS 重启。首次 Memory 回环探测在启动时连接重置，随后内外两处 200，容器重启数为零。
- 生产未配置 Microsoft / Google OAuth 和 Code 委派。NAS 和 Code 独立选择 LAN、VPN、云端，登录和可执行资源仍经 Portal。Chat 当前未启用独立 Access JWT 校验或分片上传；私网由 Portal Access 签发与 NAS 网关验票，不将 Chat 回环服务公开。未在生产发起写入、断网演练或重启测试。

## 早期验收（不代表当前版本）

生产停机验收会话见 [DeepSeek Flash 真实对话](https://fairy.ibobby.app/#chat/0c26ee7b-2342-4446-93d1-b96d1b4380b8)。验收后模型管理恢复健康。研究侧车也在最终发布中通过健康检查。

域名切换验收见 [新入口的 DeepSeek Flash 对话](https://fairy.ibobby.app/#chat/c1042b86-b226-4f7a-8485-5edb52b148a2)。同批上传的 Chat `20261202-ca14afb` 未切换。DSM 不支持跨这两个容器挂载执行 reflink，停机复制入口又未通过卷占用检查。原 Chat 已恢复，并重新启动专用 Tunnel 以加入 Chat 当前的网络命名空间。刷新后可以读取验收会话，NAS 上的文档解析通过合成 PDF 检查。
