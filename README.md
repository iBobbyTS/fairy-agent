# Fairy

统一开发工作区，保留组件私有依赖锁、构建上下文和独立发布。当前版本是本地源码迁移，不会自动接管生产或原工作区。

## 开发

要求 Node `^24.22.3 || >=26.13.1`、npm、Python 及 [平台依赖](platform-docs/deploy/requirements.txt)。从单仓根目录运行：

```sh
./fairy install           # 新 checkout：逐组件 npm ci，重建依赖；不启动服务
./fairy check             # 共享输入、类型、设备插件、Chat Docker 上下文
./fairy test --contracts  # 重新编译 Chat Host，验证 MM → Chat、Ambient 和共享生成器
./fairy build             # 构建 Chat、模型面板、Portal 及本机模块
./fairy test              # 组件与平台离线测试；含可选 Chat 浏览器用例，不含 Portal 端到端、真机及生产
```

`./fairy test` 包含平台部署与本地栈的离线测试，需安装平台 Python 依赖、`docker-compose` 和 `docker compose`（Compose v2 或更高版本），并可解析 `colima-fairy` 上下文。测试仅用 Compose 解析配置，不启动虚拟机或容器。直接运行平台测试前先执行 `./fairy sync`。

`./fairy sync` 从 [packages](packages/ui/README.md) 生成 Chat 和 Web 显式导出的共享源码。进入组件运行底层脚本或直接准备 Docker 上下文前先同步；`node tools/shared.mjs check` 只读检查。[Memory](memory/services/memory/README.md) 是纯 Python 服务，`./fairy test` 直接运行其单元测试，不需要 npm 构建。Chat 测试会尝试启动本机 Chrome、Chromium 或 WebKit，未安装时相关用例可能跳过；核对测试结果中的跳过项。Portal 浏览器验证另见 [Web](web-frontend/README.md)，iOS 仍走[原生构建入口](ios-app/apps/ios/README.md)。

[Chat](chat/README.md) 和 [Ambient](ambient/README.md) 在各自的 Node 进程内加载 [Fairy 运行时](chat/packages/runtime/index.mjs)，共用 Chat 锁定的运行时依赖和执行客户端。两者的 `FAIRY_HOME`、数据卷和模型投影各自独立。[模型管理](model-management/README.md) 单独运行，负责凭据刷新和投影。只有设备端 Code 插件依赖 DSH Desktop。

## 联调与交付

- [平台配置](platform-docs/README.md) · [本机联调](platform-docs/local-stack/README.md) · [组件发布](platform-docs/docs/release.md)。`./fairy features --planned` 预览已配置的本机环境；`./fairy dev` 会实际启动 Colima、容器和 Portal。
- **已有环境先核对状态位置。** 此仓不会复制原工作区的 `.env`、私有功能 YAML 或 `.fairy-stack`。同一 Colima profile 中旧卷仍存在；不要用新密钥连接旧数据，也不要让两个工作区同时控制同一组服务。切换前先确认原状态、私密配置和回退路径。
- [架构](platform-docs/docs/agent-platform-architecture.md) · [多端设计](platform-docs/docs/client-architecture.md)。本次不迁移前端框架、不变更远端或发布目标。不要将单仓根作为 Docker 构建或发布归档上下文。

## 导入记录

导入提交 `096ead1` 保留每个原目录树及文件模式，原提交历史仍在来源仓。`.github` 组织介绍位于 `organization/`；根 `.github/workflows` 为单仓工作流。Chat、Ambient、Web 取自 `feature/semantic-search`，其余为各自主线。

| 来源 | 导入 SHA |
| --- | --- |
| `ambient` | `4a720a80f1e8555c877cadfde9b4e484a2f3526f` |
| `chat` | `92d4aaf3595628355d48b2aa9d29c419f90536c6` |
| `connector` | `747138651e6055e30ee3f689be24271171189155` |
| `dsh-remote-host` | `105c10b5653f8a183cb711f97bd9f23168ee07e4` |
| `ios-app` | `aff4130f33ce60d4ca24c2231954407d19aed4b4` |
| `memory` | `e94eacf7169e52ba138d0690356300989fe0cd29` |
| `model-management` | `ffca4093adc9f5ed1f8ba177b4b6b976827620e1` |
| `platform-docs` | `ed8ae91d3b1751b2cad14979104eac3ca2092e49` |
| `web-frontend` | `58d9f138bae47db3d2fe3bbbf313c1da03e3285a` |
| `.github` | `4f7e105a2e5c159c9991f4dd7476884fd99893f0` |

## 许可证

除[第三方声明](THIRD_PARTY_NOTICES.md)列出的 Thesys Open Intelligent UI 上游代码外，本仓库的原创代码与文档采用 [MIT + NO CLAUDE License (MITNC-1.0)](LICENSE)。`chat/services/chat/src/openui/` 的 Thesys 代码及 `chat/services/chat/src/host/openui-media/` 中对应部分继续适用原有 MIT 许可；各组件第三方依赖仍适用各自的许可证。
