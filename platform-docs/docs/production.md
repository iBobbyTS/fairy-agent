# Fairy 生产版本

最近一次联合发布：2026-12-15 UTC。以下是**实际运行版本**，不是各仓的最新 HEAD。更新时以 [发布和验收步骤](release.md) 为准，保留未参与发布的设备记录。

2026-12-16 的模型与搜索凭据重构尚未应用到下表生产版本，也未完成下方[未上线的新基线](#未上线的新基线)中的验证；发布步骤见[发布手册](release.md)。

| 组件 | 已核对的生产版本 | 确认方式 |
| --- | --- | --- |
| NAS Chat、沙箱、文档转发 | `f9d1401b4645ffdc165cb9b67013adfa996aebc7`，三个镜像同标签 `f9d1401`；备份工具来自 `5ea6e12`。 | 18 个会话可读，Chat 模块公网与源站摘要一致；文档就绪、Python 计算及 VMM 探针通过。旧 Research 已停止保留。 |
| Model Management | `models-17e267361726` | 健康检查和模型配置读回通过，保留原 Chat 分配。 |
| Ambient | `af881abb8989`，Chat 基础 `f9d1401` | `opencode-go/deepseek-v4.1-flash` 已分配，模型投影、助手、来源和执行池可用。未发起真实推理。 |
| Connector | `cee64e7c5cad` | 账号列表和内部来源接口可用。Microsoft、Google OAuth 未配置，不能据此认定授权或收发邮件成功。 |
| VMM | 执行池恢复自 Chat `f9d1401`，Node `24.24.0`；常驻文档客机沿用原版。 | 池和文档探针通过；未验证 DSM 重启后的自动恢复。 |
| Cloudflare Worker | Web `e668fa1e3b31880c04680dce6076c263e21c093e`，版本 `63e252f2-90b5-4b24-bcbb-332bfcc784ab`，100%。 | [Workers Builds](https://dash.cloudflare.com/5a8bdb9e69f0982d8017d1b334bc7708/workers/services/view/dsh-cloudflare-devices/production/builds/0302a27b-22dc-49b5-8d18-063e4cfcf368) 成功，[GitHub Actions](https://github.com/fairy-agent-system/web-frontend/actions/runs/49475862398) 同提交复跑成功。3 个入口匿名跳转，登录态 10 项只读检查通过。 |
| Mac DSH | Bridge `c3d16c0`，插件 `0.4.3` | 新 Code 域名可打开 DSH 会话列表，Mac 回环无密钥请求返回 403。Mac 本地 1013 端口拒绝连接，服务恢复后再验收。新插件仍按手动安装。 |
| PC DSH | 原 Bridge 和插件 | 新 Code 域名可打开会话列表，新 Port Forward 域名可打开 8766 的 AUAV 页面。新版 Windows Bridge 尚未安装。 |
| iOS | Fairy `0.1.3`，源码 `722fb45` | IPA 使用同一 Bundle ID，嵌入新主入口，构建和归档完整性通过。旧版安装仍使用退役域名，需要更新至 0.1.3。真机更新待验收。 |

## NAS 镜像配置摘要（linux/amd64）

| 服务 | SHA-256（Docker 配置 ID，不是 OCI manifest） |
| --- | --- |
| `agent-nas/chat:f9d1401` | `sha256:fc62e4c6665d59f499bd261c81b57092fe66ef0f62688c1dcd55bf090913070f` |
| `agent-nas/documents:f9d1401` | `sha256:abe00aab0669b32218eb4140c2c6dd5c37c36f115225cd3c497c581456a6ed7c` |
| `agent-nas/sandbox:f9d1401` | `sha256:8cde4b1ac1cba36ce29768619a81bf3a34fe68468c5e9f4d7b68c7221e4a0231` |
| `cloudflare/cloudflared:2026.10.7` | `sha256:5436e6763af2b3fb02aad5f5caebf4291e2bded1ea89b8cae774a06f55f91110` |
| `fairy/ambient:af881abb8989` | `sha256:e356c7f6211037ebc2ddcf6f0a82ee72ecf126bfdb55c8db7c08336d5c7a2487` |
| `fairy/connector:cee64e7c5cad` | `sha256:5183bb084f4456fbfd540a261a53ea546f1a980005d0e2eec7e33aa8833dae71` |
| `fairy/model-management:models-17e267361726` | `sha256:ddb0410092ded9fd169eedb284fe0322384d00a1ea2a027f988f23b2814a4178` |

## 互联与回退边界

- 同一 NAS Tunnel 的四个绑定：`NAS_CHAT` → `127.0.0.1:8781`、`NAS_MODELS` → `model-management:8782`、`NAS_AMBIENT` → `fairy-ambient:8784`、`NAS_CONNECTOR` → `fairy-connector:8789`。绑定 ID 以 Web 仓的 `wrangler.jsonc` 为准。Code 跨服务委派凭据未配置。
- 此次使用包含互联配置的合并版 `compose.nas.yaml` 和计时版操作脚本。下次升级需要保留 `.env.interop`、`fairy-services`、`fairy-chat` 别名和线程预算。**不能只覆盖基础模板**。不要将后续仓库修复误记为已在生产切换。
- 前一 Chat 为 `20261202-bdb18d6`（无互联），切换前备份 `agent-chat-backup-f9d1401-3735f38be4a6` 的完成标记与 SHA-256 已核对；未演练真实恢复。前一模型管理 `models-4497f46c17b7`。Ambient 与 Connector 为首次上线，无前一生产版本。
- 前一 Web 代码版 `df63d67a-423b-4c7b-a4c2-d2bde87cbe50`；中间的 `20630166-700e-433a-884b-acee67fd57a3` 仅为 Secret Change。回退先确认绑定及密钥兼容性。
- 首次 CI 在 Ambient 轮询间隔断言失败，同 SHA 复跑通过，未证明时序波动已消除。切换期间一次文档后置检查外层超时导致自动回退，重试通过不证明唯一根因。详见操作机归档 `deploy-time-format-20261214-2315`。

## 未上线的新基线

2026-12-16 的模型与搜索凭据重构尚未应用到当前生产，上方版本仍是 2026-12-15 的联合发布记录。它把 Model Management 变为 provider key 与 Codex OAuth 凭据的唯一持有者和刷新者，发布 `fairy-models_chat`、`fairy-models_ambient`、`fairy-models_memory` 三份只读投影（Memory 是第三个投影面）；Model 面板只剩 Model access 与全局 Search Provider 排序。发布所需的 `codex-login`、`MODEL_SERVICE_TOKEN`、provider key env 与 Memory 投影卷见[发布手册](release.md)的首次安装步骤。在按实际发布完成切换和验收前，不得把实现提交或本地检查当成已上线。

- **未验证：** 新 Model Management、Chat、Ambient 镜像在 NAS 上的实测，部署机上真实浏览器 OAuth 的 `codex-login`，线上 Codex access token 刷新，以及 Chat、Ambient、Memory 的跨服务联调均未实测；生产实际启用状态须按发布记录重新确认。
- **主动未启用：** 仍不实现模型网关，Chat、Ambient 与 Memory 分别直连供应商；`audio_understanding`、`video_understanding`、Fast Mode 与代理不开放；Code 的模型与凭据、Connector 的 Outlook OAuth 不在本次范围。
- **新基线行为（待生产验证）：** Search Provider 由全局顺序选择 Codex Search（`web_run`，含抓取）或 DeepSeek Search（`web_search` 与 `web_fetch`）；首选请求失败时同一轮换入第二选项并冷却一小时，到期后直接换回首选；`imagegen` 在 Codex 登录有效时对所有 Chat/Ambient 模型开放并作为附件交付。

## 早期验收（不代表当前版本）

生产停机验收会话见 [DeepSeek Flash 真实对话](https://fairy.ibobby.app/#chat/0c26ee7b-2342-4446-93d1-b96d1b4380b8)。验收后模型管理恢复健康。研究侧车也在最终发布中通过健康检查。

域名切换验收见 [新入口的 DeepSeek Flash 对话](https://fairy.ibobby.app/#chat/c1042b86-b226-4f7a-8485-5edb52b148a2)。同批上传的 Chat `20261202-ca14afb` 未切换。DSM 不支持跨这两个容器挂载执行 reflink，停机复制入口又未通过卷占用检查。原 Chat 已恢复，并重新启动专用 Tunnel 以加入 Chat 当前的网络命名空间。刷新后可以读取验收会话，NAS 上的文档解析通过合成 PDF 检查。
