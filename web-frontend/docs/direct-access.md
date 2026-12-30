# Fairy · LAN、VPN 与云端访问

设置和 Code 共用一个连接偏好，无法识别的已存偏好必须手动重选，选择前不会尝试任何路径。自动模式为每个目标（NAS、Mac、PC）独立选择 LAN → VPN → 云端；一个目标不可达不影响其他目标。LAN 不依赖 VPN，两种私网模式仍需联网进行 Portal Access 认证。VPN 不保证底层链路无中继。

## NAS 业务请求（可选，默认不启用）

Portal 的 Service Worker 统一接管受控页面的 `/api/chat`（含产物、记忆和个性化）、`/api/ambient`、`/api/connectors` 和 `/api/platform/models`。页面继续使用同源 URL，不单独探测或拼接私网地址。每个标签页共用一个 NAS 会话，并发请求共用签发和续期。响应流直接转发，上传按单次请求体转成 Blob 保留长度，超大文件优先使用分片。失败不会重发写请求。切换模式影响后续请求，不迁移已打开的流。

登录、页面和可执行模块、OAuth 回调、通知、端口转发和浏览器导航（含新标签、PDF iframe 和导航型下载）不走 NAS 私网代理。记忆设置只通过 `/api/chat/memory` 管理主题，浏览器不能直接访问内部服务。浏览器须支持 Service Worker 并允许本地网络访问。无法启动 Service Worker 时自动模式使用云端；强制私网模式须由用户确认改用云端。

### 接入条件

1. 沿用下方 HTTPS、签名公钥与防火墙要求。为 NAS 分配同站且不同主机名的 `nas:lan` 和 `nas:vpn` 两个入口。分别提供受限的私网地址和 TLS 证书，禁止公网转发。
2. 在 NAS 私有目录执行 `node services/gateway/direct.mjs nas-keys <私有目录>`（从 `web-frontend/` 运行，Node 24+，已 `npm ci`）。`decrypt.jwk` 只留在 NAS，通过 `FAIRY_NAS_DECRYPT_FILE` 指定；`encrypt.jwk` 公钥内容配置到 Worker 的 `FAIRY_NAS_ENCRYPTION_JWK`。Worker 将原始 Access 断言用 JWE 加密后放入签名票据，浏览器拿不到明文。NAS 仅在目标、挑战和签名验证通过后解密，Chat 仍自行校验原断言与资源所有者。
3. NAS 按下表分别配置 `lan` 和 `vpn` 进程，各运行 `npm run direct:serve -- nas`，另注入 `FAIRY_NAS_DECRYPT_FILE`、`FAIRY_INTEROP_TOKEN`、`MODEL_ADMIN_TOKEN`。监听进程须能访问与现有 Tunnel 相同的固定上游（Chat 回环 8781、`model-management:8782`、`fairy-ambient:8784`、`fairy-connector:8789`）。容器部署需共享 Chat 网络命名空间，在容器内绑定具体私网地址，通过受限的端口映射或 TCP 透传接入；不要把 Chat 回环端口直接发布到 LAN。
4. 确认各入口可达、无凭据访问被拒绝后，才向 Worker `FAIRY_DIRECT_ORIGINS` 的原有 JSON **追加** `nas:lan`、`nas:vpn` 键及对应 HTTPS Origin。Portal 和 `/sw.js` 使用同一目录；不要覆盖 Code 目标。未配置 NAS 时不注册额外的私网代理。

本机验证：从 `web-frontend/` 执行 `npm run build:shell && node tests/nas-browser.mjs`。使用 Chrome、OpenSSL、临时 HTTPS 和真实票据交换；模拟 Access 身份和四个后端响应，不连接生产 NAS。

### NAS 不停机接入（Chat 网络命名空间）

`services/gateway/nas/compose.yaml` 用两个非特权进程分离 TLS 和主机网络。Gateway 加入现有 Chat 容器的网络命名空间，只监听挂载目录中的 `lan.sock` 和 `vpn.sock`；Relay 只挂载该目录，不读取密钥。Chat **重建**后需重建 Gateway 以重新加入新命名空间。证书原子更新后给 Gateway 发送 HUP，不断开已有连接。

从已安装锁定依赖的 Web 目录构建：将 `services/gateway/nas/gateway.mjs` 用 `node_modules/.bin/esbuild` 以 `--bundle --packages=bundle --platform=node --target=node24 --format=esm` 输出到独立构建目录的 `gateway.mjs`，仅再放入同目录的 `relay.mjs` 与 `Dockerfile`。构建 `linux/amd64` 镜像 `fairy/nas-network:<提交>`。Compose 目录下的 `private/` 和 `sockets/` 仅供 UID 1000 使用，父目录仅 root 可访问。`private/` 提供 `verify.jwk`、`decrypt.jwk`、`fullchain.pem`、`nas.key` 和包含 `interopToken`、`modelToken` 的 `services.json`，只从 NAS 本地现有生产配置生成。

Compose 变量指定发布标签、Portal 与两条私网 Origin、家庭 LAN 地址和逗号分隔的 VPN 客户端 IPv4。`FAIRY_LAN_BIND:9443` 只接受家庭 `192.168.0.0/24`。VPN 仅允许配置的 Tailscale 对端；由同机受信任的 `tailscale serve --bg --tcp=9443 --proxy-protocol=1 tcp://127.0.0.1:19443` 透传 TLS，不能用 Funnel，不能将 PROXY 端口发布到网卡。不影响其他 Serve 配置。下线时先撤销 Portal 目录，再仅关闭对应的 Serve TCP 端口和此 Compose 项目。

## 本机打开 Fairy → 本机 Code

使用完整仓库和根目录要求的 Node 版本。从 `web-frontend/` 运行，首次需要 `npm ci`。本机 Desktop 及现有 [Bridge](../../dsh-remote-host/README.md) 须已就绪。

```sh
npm run direct:local
```

打开终端打印的一次性链接（两分钟内使用，不要转发），选择对应电脑。Windows 默认 `pc1`，macOS 默认 `mac1`。回环 Portal 在 `127.0.0.1:8780`，设备入口在 `127.0.0.1:8791`，与占用同一端口的开发预览不可同时运行。按 Ctrl+C 停止。首次兑换后，在同一个浏览器可以直接重新打开 `http://127.0.0.1:8780/#code`，最长 8 小时，重启服务需要新链接。

这是使用 LAN 路由的 Code 专用本地验收入口，使用真实 Portal 构建、真实设备和临时签名密钥，不使用公网 Access、VPC、通知或其他后端。仅此入口允许双端 HTTP 回环；本机进程及同主机其他端口应受信（Cookie 不隔离端口）。不要做端口转发或发布到 LAN。常规 `dev:portal` 的模拟 Access 无签发权限。默认读取 `~/.dsh-cloudflare/bridge.key`，Bridge 固定回环；非默认配置使用 `FAIRY_BRIDGE_KEY_FILE` 与 `FAIRY_BRIDGE_PORT`。

自动验证（先停止上述本机预览，Chrome 已安装）：

```sh
npm run build:shell
node --test tests/direct*.test.mjs
node tests/direct-local.mjs
```

单测含临时 HTTPS 证书、模拟 Access 和隔离设备，需 OpenSSL。最后一项才会读取本机实际会话列表和事件，并打开 Code 页面，确认 WebSocket 双向传输和下一轮状态刷新；不会提交会话消息。测试浏览器使用独立上下文，限制页面 HTTP 访问到本次两个回环入口，不需要停止现有 Tunnel。

## 私网 HTTPS 入口（需另行配置）

1. 为每个入口分配不同的 HTTPS 主机名，例如 `pc1.lan.example.com`、`pc1.vpn.example.com`。前者解析到物理网卡的局域网地址，后者解析到 VPN 接口。首选内网解析；若使用公共 DNS 的仅 DNS 记录，私有地址会公开，部分网络还会过滤此类响应。禁用 CDN 代理，确保对应地址稳定或有受限的自动更新。域名与 Portal 同站，不得与现有入口共用主机。可以使用覆盖两主机名的同一张 DNS-01 证书。不要把 Bridge 或 Desktop 改为对外监听。
2. 在受信任的管理环境用 `node services/gateway/direct.mjs keys <私有目录>` 一次性生成签发与验证 JWK。目录必须已存在、位于仓库外且限当前用户访问。`signing.jwk` 仅作为 Worker secret `FAIRY_DIRECT_SIGNING_JWK` 的内容，绝不分发给设备。仅把 `verify.jwk` 交给设备。不同环境分开签发，不要将密钥加入版本库或日志。
3. 每条路径分别用 Node 运行 `npm run direct:serve -- pc1` 或 `npm run direct:serve -- mac1`，配置下列环境变量。启动前确保防火墙仅允许必要的私网客户端访问。服务不自动注册开机启动，不更改现有 Bridge、Tunnel、DNS 或防火墙。

| 设备环境变量 | 示例或用途 |
| --- | --- |
| `FAIRY_DIRECT_ROUTE` | `lan` 或 `vpn`，必须与签发目标后缀一致 |
| `FAIRY_DIRECT_ORIGIN` | `https://pc1.lan.example.com:9443` 或 `https://pc1.vpn.example.com:9443`，无末尾斜杠 |
| `FAIRY_DIRECT_BIND` | 具体私有 IPv4 地址，例如 `192.168.1.25`，不支持通配监听 |
| `FAIRY_PORTAL_ORIGIN` | `https://fairy.example.com`，精确匹配签发方和允许的父页面 |
| `FAIRY_DIRECT_VERIFY_FILE` | 验证公钥 JWK 路径 |
| `FAIRY_DIRECT_CERT_FILE` / `FAIRY_DIRECT_KEY_FILE` | 设备 TLS 证书链与私钥 PEM 路径 |

4. Worker 保留已有的 hostname Access、VPC 绑定、各设备 Bridge Key 和通知服务。设置 `FAIRY_DIRECT_ACCESS_AUD` 为 Portal Access 应用实际 AUD，设置 `FAIRY_DIRECT_ORIGINS` 为 JSON 字符串，例如 `{"code:pc1:lan":"https://pc1.lan.example.com:9443","code:pc1:vpn":"https://pc1.vpn.example.com:9443"}`。仅列出确实已准备好的设备。当前与原 Code 一样，已授权的 Portal 用户可访问同一组设备；仅适用于 Portal 和 Code 准入策略一致的部署。不要让权限更宽的 Portal 签发 Code 票据。

## 路由与授权边界

- 仅初始挑战不可达才尝试下一条路径；明确的 HTTP 错误、票据签发或兑换失败、已打开页面的刷新失败都不会触发降级。浏览器可能把网络权限拒绝、CORS 和网络中断都报告为不可达。选择仅 LAN、仅 VPN 或仅云端时不尝试其他路径。设备目标必须带 `:lan` 或 `:vpn` 后缀，监听端必须显式配置匹配的 `FAIRY_DIRECT_ROUTE`。
- 浏览器向设备请求挑战值，Portal Worker 通过 Access 验证受众与身份后，为指定目标、入口、主体和挑战签发 30 秒单次票据。私网入口验证签名并消费挑战，签发 15 分钟 HttpOnly、Secure、SameSite=Strict、仅本主机的 Cookie。活跃 Portal 重新签发续期；没有续期时到期关闭 WebSocket。Access 撤权不保证立即断开已有本地会话，独立标签页需保留 Portal 以续期。
- 设备状态、启动、会话列表、历史、页面、插件、文件与 WebSocket 共用所选路径。Bridge Key 仅由服务端注入。浏览器不能借此访问 `/bridge/*`、Port Forward 或委派控制接口。通知仍由 Cloudflare 独立轮询并推送，通知元数据仍会经过 Tunnel。
- 下线时先移除相应 Worker 直连目录项，再关闭对应监听器；已有客户端可手动选云端。已保存的仅 LAN 或仅 VPN 策略不会静默回退。
