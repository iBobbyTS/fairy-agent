# Fairy 审计范围

Fairy 是单用户平台。现有入口、用户数据和恢复方式以[需求规格](agent-platform-requirements.md)和[发布手册](release.md)为准。

- 未经授权的访问应在 Cloudflare Access 被拦截。已有 iOS 安装和 Web 链接继续能进入同一平台。
- Chat 的对话、分支、附件版本和记忆由 Chat 管理。升级或回滚组件时要验证原有可见数据和权限。
- Mac 和 PC 分别提供 DSH Code 及已配置的 Port Forward。插件通过手动安装更新。
- 文档解析和执行环境使用隔离客机。共享执行能力时，访问范围仍由调用服务、会话和文件授权决定。
- Chat 和 Ambient 共享 Fairy 运行时源码，但各有独立进程、数据卷、权限和模型投影。核查模型管理不会把 Codex 刷新令牌写入投影。
- NAS 发布产物在另一台机器构建。生产应用和恢复由操作者触发。发布验证覆盖受影响的端到端行为。

单仓内的跨组件检查包括 Gateway 与 Chat、Gateway 与设备 Bridge、iOS 与 Access、Chat 与执行池及解析器，以及构建产物、NAS 持久数据和恢复流程。同时核对 Ambient、Connector 和 Chat 共享产物库的调用契约。审计默认使用源码、构建产物和隔离环境证据，访问生产需要该次任务的明确授权。
