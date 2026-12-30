# AGENTS.md

单仓的 `platform-docs/` 保存 Fairy 平台的架构、需求、发布与生产记录。以下命令从单仓根目录执行。

## 本机调试

- 本机调试时把所有服务放在同一个 Docker 虚拟机里。用 `platform-docs/local-stack/fairy-stack.sh up` 部署：它启动 Colima 的 `fairy` 虚拟机（docker context `colima-fairy`），在其中运行全部 Compose 项目，并在本机启动 Portal（<http://127.0.0.1:8780>）。不要按服务再创建独立的 Colima profile 或虚拟机。
- 镜像随源码自动重建，不需要手动构建。修改组件后再次运行 `platform-docs/local-stack/fairy-stack.sh up` 即可；细节见 [local-stack/README.md](local-stack/README.md)。
- 本机与生产的差异只写在 `platform-docs/local-stack/compose/*.local.yaml`。新增环境变量、端口或共享资源时同步更新那里的覆盖文件和 `platform-docs/local-stack/fairy-stack.sh`。
- 各服务的数据卷在虚拟机内；密钥和本机设置在工作区根目录的 `.fairy-stack/local.env`，不要复制进任何仓库或文档。
- 向数据卷恢复数据前先停掉对应项目。

## 生产发布约束

- 部署、升级、回退、恢复或排查生产时，先读 [fairy-deploy](.agents/skills/fairy-deploy/SKILL.md)，按[发布手册](docs/release.md)和[生产台账](docs/production.md)确定实际范围。部署请求不自动授权 Git 提交、推送、跨环境复制凭据、重启 NAS、恢复或删除数据。
- 先做只读预检，明确空闲窗口和可用回退点。检查失败或结果不明就暂停切换；不以关闭 TLS、备份、探针、功能或访问控制换取通过。先用只读证据定位，不在生产反复停启试错；同一失败两次必须改用能区分原因的调查。
- 不把临时包当作新的发布标准。发现临时配置、脚本或线上状态与源码不同，记录差异和影响，先解决不兼容再覆盖；实际切换、自动回退或中断后都要核实运行版本、数据卷和用户入口。
- 容器 Healthy 或 CI 成功都不单独代表上线。更新生产台账并归档脱敏证据，区分已验证、未验证和主动未启用的功能。未获 Git 授权时只改工作树。
