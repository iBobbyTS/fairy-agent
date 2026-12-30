# 多端前端演进：共享 Web 应用、独立系统能力

## 当前实现与本次边界

Portal 与 Chat 均使用 Svelte 5、TypeScript 和 Vite。Chat 保留自己的 Markdown、KaTeX 及 React OpenUI 渲染器。Portal 通过 [ChatModule](../../packages/contracts/chat.ts) 挂载浏览器模块，NAS 仍能独立发布 Chat。共享主题和输入组件只有[一个来源](../../packages/ui/README.md)，构建产物分别交付。iOS 继续通过 [Swift 外壳](../../ios-app/apps/ios/Sources/AgentApp.swift) 打开 Portal。本次不迁移渲染器、不打包离线应用、不改变授权或部署拓扑。

## 后续独立迁移的判断依据

优先验证 Web 和 iOS。先用真实 iPhone 比较现有 WKWebView 与 Capacitor 原型，验证下表再决定是否替换外壳。Android 可复用移动容器，macOS 和 Windows 可评估 Tauri；目前不安装这些依赖，也不假设 WebKit 与 WebView2 行为一致。

| 边界 | Web 与原生验证 |
| --- | --- |
| 登录和会话 | Access 首次挑战、过期、取消、注销、冷启动。系统 Safari 与 WebView 不是同一个 Cookie 存储；不能靠复制 Cookie、把密钥传给 JS 或放宽 Origin 解决。 |
| 服务与流 | 浏览器同源、候选本地资源 Origin 和独立 Code/转发域分别验证 API、WebSocket、流恢复。使用协议一致的客户端和服务打开历史会话；版本不符时拒绝请求并提示更新。 |
| 显示与输入 | 同一份 Markdown、OpenUI、公式及 Artifact 交互样例，测试动态高度、键盘遮挡、安全区域、返回、失焦保存、后台恢复。断连后先确认上次提交的版本。 |
| 设备能力 | 首个确需原生的场景再提取文件保存、分享、通知或深链接口；浏览器适配器保留回退。只让受信页面调用显式能力，校验来源、用户动作和输入，不向外部文档与 iframe 暴露通用桥。 |

迁移候选先并行产出同一业务界面的浏览器版和 iOS 版。完成真机验证、客户端与服务版本核验及回滚演练后，才考虑将 Chat UI 改为前端构建时组合。服务端始终决定会话、文件和工具权限；共享客户端类型不等于授权。
