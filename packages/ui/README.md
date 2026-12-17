# Fairy UI

此目录是 Chat、Web 和 Memory 的共享主题及组件源。组件保留自己的 npm 锁和工作区导出清单，以便在各自的 Docker 上下文独立构建。
在根目录运行 `node tools/shared.mjs sync`，只生成各组件显式导出的文件；`node tools/shared.mjs check` 只校验。不要修改生成副本。
增加导出时同步消费者的 package.json 和对应 Dockerfile.dockerignore，并运行根目录检查与构建。
