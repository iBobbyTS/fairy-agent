# Fairy 生产版本

最近一次联合发布：2026-12-25 UTC，NAS 候选为本机 `main` 的 `18f9cd7`，随后独立发布了 Code 网络路由 `bc78a8a831f3bda2e8a06b042fc15eb836ed78a3`。各组件的构建来源见下表。流程见[发布手册](release.md)。

| 组件 | 实际运行版本 | 验收 |
| --- | --- | --- |
| Chat、沙箱、文档转发 | `18f9cd7`，独立 `compose.interop.yaml` | 执行池及文档后置检查通过；模型接口 200，返回两个模型，默认 `deepseek-v4.1-flash`。 |
| Model Management | `models-e92a48df4df1` | 模型配置已应用，保留 Chat、Ambient 默认分配；Memory 暂未选定模型。 |
| Ambient | `e92a48df4df1-e92a48df4df1` | 与最终 Chat 的 DSH 基础配置摘要一致。助手与来源接口通过，无已配置助手。 |
| Connector | `e92a48df4df1` | 账号列表读回成功。OAuth 未启用。 |
| Memory | `29db72e`，首次安装 | 仅 NAS 回环 `127.0.0.1:8782`，容器内及回环管理接口 200。未连接用户 Dream 数据源。 |
| VMM | 常驻文档客机 `e92a48d`（解析镜像 `sha256:e2291721560a70273f3cd76262468a78276393913d76bd6c95b8d5a62a470ea1`），Node 24.22.3、Docker 29.2.1 | 原 mTLS 和任务镜像不变。相同单页 PDF 生产 index/verify 均 200。原池控制器和模板未重装。 |
| Cloudflare Worker | `7c828ff6-5dc6-4a56-9af7-7cbdb305273f`，标签 `bc78a8a`，流量 100% | Wrangler 正式发布；VPC、匿名 Access 和登录态 Portal 10/10 通过，Chat 模块与 NAS 摘要一致。未推送，没有同 SHA 的 GitHub Actions 或 Workers Builds 结果。 |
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

## 互联与回退边界

- 同一 NAS Tunnel 的四个绑定：`NAS_CHAT` → `127.0.0.1:8781`、`NAS_MODELS` → `model-management:8782`、`NAS_AMBIENT` → `fairy-ambient:8784`、`NAS_CONNECTOR` → `fairy-connector:8789`。绑定 ID 以 Web 仓的 `wrangler.jsonc` 为准。Code 跨服务委派凭据未配置。
- Chat `previous` 指向 `f9d1401`；`agent-chat-backup-18f9cd7-ddd345f84904` 的 COMPLETE、SHA256SUMS 已核对。文档客机前版 `20261201-231ff88-vmm`。需先回退依赖 verify 的 Chat，再回退客机。
- 前一模型管理 `models-17e267361726`、Ambient `af881abb8989`、Connector `cee64e7c5cad`。配置与服务卷备份位于 NAS 私有归档 `fairy-release-e92a48d-20261224-1738-verified`。回退 Chat 时必须同时核对配套模型投影，旧版 Chat 在新版投影下曾返回 503。不要把代码回退当作数据库回退。
- Code 双设备发布前，PC 1 单设备版为 `1952fc96-530e-49c1-882e-417bfef9012f`，无私网入口的基线为 `b7c2aeb6-990e-4164-ae33-e9d8adc19550`。回退前核实 Access、绑定与票据兼容性。回退或下线先撤销受影响的签发目录，再停相应设备入口。
- 首次切换在 DSM 重建容器时超出外层 420 秒，自动回退与原 Compose 插件曾短暂并发。修复后启用独立进程组，外层预算 900 秒，健康等待仍为 180 秒。复发风险仍取决于磁盘延迟；保留两轮日志和部署证据：`fairy-full-deploy-20261224-1720`。

## 验证边界

- 未发送模型请求、未实测 OAuth 刷新、邮件收发、Office 交付或 NAS 重启。首次 Memory 回环探测在启动时连接重置，随后内外两处 200，容器重启数为零。
- 生产未配置 Microsoft / Google OAuth 和 Code 委派。Code 自动连接依次选择 LAN、VPN、云端。家庭以太网与指定 VPN 地址分别受限；不对外发布 Bridge 或 Desktop。本机用户级维护服务负责证书续期和局域网地址变化检查，详情见[私网接入](../../web-frontend/docs/direct-access.md)。

## 早期验收（不代表当前版本）

生产停机验收会话见 [DeepSeek Flash 真实对话](https://fairy.ibobby.app/#chat/0c26ee7b-2342-4446-93d1-b96d1b4380b8)。验收后模型管理恢复健康。研究侧车也在最终发布中通过健康检查。

域名切换验收见 [新入口的 DeepSeek Flash 对话](https://fairy.ibobby.app/#chat/c1042b86-b226-4f7a-8485-5edb52b148a2)。同批上传的 Chat `20261202-ca14afb` 未切换。DSM 不支持跨这两个容器挂载执行 reflink，停机复制入口又未通过卷占用检查。原 Chat 已恢复，并重新启动专用 Tunnel 以加入 Chat 当前的网络命名空间。刷新后可以读取验收会话，NAS 上的文档解析通过合成 PDF 检查。
