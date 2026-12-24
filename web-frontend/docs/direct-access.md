# Fairy Direct · Code 私网访问

连接按目标选择。`code:pc1`、`code:mac1` 各自使用一条路径，没有全局网络判断。Direct 表示浏览器直达设备私有入口，不保证底层物理链路无中继。DNS、VPN、Tailscale 和子网路由由操作系统及网络管理员管理。NAS 等模块尚未接入。

## 本机打开 Fairy → 本机 Code

使用完整仓库和根目录要求的 Node 版本。从 `web-frontend/` 运行，首次需要 `npm ci`。本机 Desktop 及现有 [Bridge](../../dsh-remote-host/README.md) 须已就绪。

```sh
npm run direct:local
```

打开终端打印的一次性链接（两分钟内使用，不要转发），选择对应电脑。Windows 默认 `pc1`，macOS 默认 `mac1`。回环 Portal 在 `127.0.0.1:8780`，设备入口在 `127.0.0.1:8791`，与占用同一端口的开发预览不可同时运行。按 Ctrl+C 停止。首次兑换后，在同一个浏览器可以直接重新打开 `http://127.0.0.1:8780/#code`，最长 8 小时，重启服务需要新链接。

这是 Code 专用本地验收入口，使用真实 Portal 构建、真实设备和临时签名密钥，不使用公网 Access、VPC、通知或其他后端。仅此入口允许双端 HTTP 回环；本机进程及同主机其他端口应受信（Cookie 不隔离端口）。不要做端口转发或发布到 LAN。常规 `dev:portal` 的模拟 Access 无签发权限。默认读取 `~/.dsh-cloudflare/bridge.key`，Bridge 固定回环；非默认配置使用 `FAIRY_BRIDGE_KEY_FILE` 与 `FAIRY_BRIDGE_PORT`。

自动验证（先停止上述本机预览，Chrome 已安装）：

```sh
npm run build:shell
node --test tests/direct*.test.mjs
node tests/direct-local.mjs
```

单测含临时 HTTPS 证书、模拟 Access 和隔离设备，需 OpenSSL。最后一项才会读取本机实际会话列表和事件，并打开 Code 页面，确认 WebSocket 双向传输和下一轮状态刷新；不会提交会话消息。测试浏览器使用独立上下文，限制页面 HTTP 访问到本次两个回环入口，不需要停止现有 Tunnel。

## 私网 HTTPS 入口（需另行配置）

1. 每台电脑使用独立的私有 DNS 名称，如 `pc1.direct.example.com`、`mac1.direct.example.com`，由内网解析到该设备的私有接口。用与 Portal 同站点、不同主机的 HTTPS 域名，避免第三方 Cookie 限制。该名称不能代理到 Cloudflare，不能与现有 Code、Portal、Port Forward 共用主机。用浏览器信任且匹配域名的证书，例如通过 DNS-01 签发。访问本机也要能解析和到达这个接口。不要将 Bridge 或 Desktop 改成对外监听。
2. 在受信任的管理环境用 `node services/gateway/direct.mjs keys <私有目录>` 一次性生成签发与验证 JWK。目录必须已存在、位于仓库外且限当前用户访问。`signing.jwk` 仅作为 Worker secret `FAIRY_DIRECT_SIGNING_JWK` 的内容，绝不分发给设备。仅把 `verify.jwk` 交给设备。不同环境分开签发，不要将密钥加入版本库或日志。
3. 设备用 Node 运行 `npm run direct:serve -- pc1` 或 `npm run direct:serve -- mac1`，配置下列环境变量。启动前确保防火墙仅允许必要的私网客户端访问。服务不自动注册开机启动，不更改现有 Bridge、Tunnel、DNS 或防火墙。

| 设备环境变量 | 示例或用途 |
| --- | --- |
| `FAIRY_DIRECT_ORIGIN` | `https://pc1.direct.example.com:9443`，无末尾斜杠，端口也是监听端口 |
| `FAIRY_DIRECT_BIND` | 具体私有 IPv4 地址，例如 `192.168.1.25`，不支持通配监听 |
| `FAIRY_PORTAL_ORIGIN` | `https://fairy.example.com`，精确匹配签发方和允许的父页面 |
| `FAIRY_DIRECT_VERIFY_FILE` | 验证公钥 JWK 路径 |
| `FAIRY_DIRECT_CERT_FILE` / `FAIRY_DIRECT_KEY_FILE` | 设备 TLS 证书链与私钥 PEM 路径 |

4. Worker 保留已有的 hostname Access、VPC 绑定、各设备 Bridge Key 和通知服务。设置 `FAIRY_DIRECT_ACCESS_AUD` 为 Portal Access 应用实际 AUD，设置 `FAIRY_DIRECT_ORIGINS` 为 JSON 字符串，例如 `{"code:pc1":"https://pc1.direct.example.com:9443","code:mac1":"https://mac1.direct.example.com:9443"}`。仅列出确实已准备好的设备。当前与原 Code 一样，已授权的 Portal 用户可访问同一组设备；仅适用于 Portal 和 Code 准入策略一致的部署。不要让权限更宽的 Portal 签发 Code 票据。

## 路由与授权边界

- 自动模式只在初始直连探测不可达时尝试云端。浏览器可能把权限拒绝、CORS 和网络错误都报告为探测不可达。明确的 HTTP 错误、签发或兑换失败不会自动改走云端。要求数据不走 Tunnel 时选「仅直连」。选择保存在当前浏览器。保持已打开的直连页面，不因为一次刷新失败而改走云端；重试或返回列表重新选择。
- 浏览器向设备请求挑战值，Portal Worker 通过 Access 验证受众与身份后，为指定目标、入口、主体和挑战签发 30 秒单次票据。私网入口验证签名并消费挑战，签发 15 分钟 HttpOnly、Secure、SameSite=Strict、仅本主机的 Cookie。活跃 Portal 重新签发续期；没有续期时到期关闭 WebSocket。Access 撤权不保证立即断开已有本地会话，独立标签页需保留 Portal 以续期。
- 设备状态、启动、会话列表、历史、页面、插件、文件与 WebSocket 共用所选路径。Bridge Key 仅由服务端注入。浏览器不能借此访问 `/bridge/*`、Port Forward 或委派控制接口。通知仍由 Cloudflare 独立轮询并推送，通知元数据仍会经过 Tunnel。
- 下线时先移除相应 Worker 直连目录项，再关闭对应监听器；已有客户端可手动选云端。已保存的仅直连策略不会静默回退。
