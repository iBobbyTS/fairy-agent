# NAS 重启或发布失败后的恢复

适用于已经安装的 Fairy。先按[发布手册](release.md)记录当前版本，确认是否仍在回滚或启动中。以下检查不要求重启 NAS；任何开机、安装、停止、回滚或数据恢复都先确认影响及授权。故障期间预检失败是证据，不是继续升级的许可。

## 先观察

从工作区运行 `python3 -B platform-docs/deploy/check.py smoke --scope nas --nas agent-nas`。主机刚重启时，SSH、Docker、VMM 和业务服务会分批就绪；按实际状态判断，不用固定等待时间代替检查。以下是登录 DSM 后的只读命令。

```sh
D=/usr/local/bin/docker
sudo -n "$D" ps -a --filter label=com.docker.compose.project=agent-chat --format "{{.Names}} {{.Image}} {{.Status}}"
sudo -n "$D" ps -q --no-trunc --filter volume=agent-chat_data
sudo -n systemctl show pkgctl-Virtualization.service chat-executor-private-net.timer chat-executor-pool.service -p Id -p ActiveState -p Result
sudo -n test -x /opt/chat-executor-pool/node && sudo -n test -s /opt/chat-executor-pool/executor/vmm-pool.mjs
sudo -n "$D" exec agent-chat-chat-1 node /app/services/chat/scripts/check-executor.mjs
sudo -n "$D" exec agent-chat-documents-1 node /app/runtime/documents-relay.mjs --check-local
```

## 按最先失败的位置处理

| 现象 | 判定与恢复边界 |
| --- | --- |
| SSH 正常但 Docker 不通 | 先看 Container Manager、卷和磁盘。DSM 非交互 SSH 可能没有 Docker 的 PATH，使用上面的绝对路径。不要新建空数据卷。 |
| 执行池拒绝连接 | 区分 systemd 单元已启用和进程实际存活。核对 `/opt/chat-executor-pool`、`/etc/chat-executor-pool` 和 `/var/lib/chat-executor-pool`。程序缺失时先确认无活动回合和待认领克隆，保留 TLS、配置、SQLite 账本。经授权后从已核对的 Chat 提交用 `install-vmm-pool.py` 和校验过的 Linux amd64 Node 24 恢复，不覆盖账本或重发证书。DSM 的 `/tmp` 可能不可执行，使用专用 root 私有可执行暂存目录。 |
| 执行池正常，文档解析失败 | 在 DSM 按身份、网卡和用途核对常驻 `agent-executor` 文档客机，不要启动密封模板、旧 worker 或 canary。核对常驻客机网络与 mTLS；经授权恢复客机后复测 `--check-local`。私网刷新服务为 oneshot，正常结束后 inactive 不等于异常，检查 timer、最近结果及实际路由。 |
| NAS 返回 200，外网 Chat 模块不可用 | 检查 Tunnel 是否运行、是否共享**当前** Chat 容器的网络命名空间；再检查实际 VPC 目标和 Access。若绑定旧容器，按已安装 Compose 文件和环境重建该 Tunnel，不改公开端口或 Access 策略。 |
| `Invalid cross-device link` 或卷仍占用 | reflink 不可用时发布工具会停写并做离线归档。等 Docker 从占用清单移除旧容器；只允许归档助手只读占用。仍有其他使用者时查明来源，不跳过备份。确认原 Chat 已恢复且未暂停。只有 `COMPLETE` 和 SHA-256 都通过的归档才可用。 |
| 容器 Healthy 后回退 | 保留第一次失败的命令、探针耗时、Docker 事件和资源水位。区分宿主 `compose exec` 超时、Node 启动失败和真实应用响应超时。DSM `nproc` 按 UID 累计，旧 Research 可能占用同一预算；先确认归属、依赖和回滚需要，不批量删除孤儿或卷。 |
| 启用 Dream 后记忆不可用 | 先核对 `fairy-memory` 项目、`fairy-memory_memory-data` 卷和 `DREAM_DB_PATH=/data/dream.sqlite3`。回环或私网 `GET /health` 应返回 `200 {"ok":true}`。若健康但 Settings → Memory 不可用，核对 Chat 到 Memory 的私网地址与 Chat 角色凭据；归纳异常另查 `fairy-models_memory` 的只读挂载、权限和分配。不要把令牌或记忆正文写入日志。 |
| Worker 发布后服务 503 | 对照 Worker 真实版本、`NAS_*` 绑定、服务密钥是否一致、模型投影和 OAuth 是否启用。未配置 OAuth 时不能连接账号；不能拿开发占位值冒充生产凭据。 |

Memory 只打开指定的 Dream 库，不从旧文件回填。异常空库先核对挂载与版本，不要把旧文件改名替代新库。确需恢复时，经授权先停止写入并停掉对应项目，保留现场，从格式兼容、校验通过的完整离线卷备份恢复并保留属主和权限。确保同一数据库只运行一个调度器。

## 恢复验收

1. 核对 `previous` 快照、镜像 ID 和现有卷。失败后已自动回退时不要再盲目执行一次回滚。手动回退遵循 [Chat 手册](https://github.com/fairy-agent-system/chat/blob/main/services/chat/executor/deploy/README.md)；回退至互联前的旧版会中断新服务依赖，先确认兼容组合和维护窗口。
2. 复跑全栈 `smoke` 和登录态浏览器检查，核对模型、会话、文档、执行池、Tunnel、Connector 与 Ambient；启用 Dream 时另验私网健康检查及 Portal 记忆设置；工作负载稳定后再复核重启次数。以可用版本和未恢复项更新台账。
3. 记录本次是否真正在重启后验证过自动恢复。恢复一次服务不证明它能跨重启存活；不得为了补证据自行重启生产。
