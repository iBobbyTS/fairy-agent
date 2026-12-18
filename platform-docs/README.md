# Fairy 平台

Fairy 是个人使用的 Chat、后台任务及远程 DSH 工作台。

- [平台架构](docs/agent-platform-architecture.md)
- [平台功能注册表](features.yaml) · [配置和查询](#平台功能注册表)
- [需求规格](docs/agent-platform-requirements.md)
- [组件发布和生产切换](docs/release.md)
- [NAS 重启和发布故障恢复](docs/nas-recovery.md)
- [当前生产版本](docs/production.md)
- [审计范围和稳定要求](docs/audit.md)
- [本机一键部署](local-stack/README.md)

[统一工作区与源码来源](../README.md) · [多端设计](docs/client-architecture.md)。生产连接与部署组合仍以发布记录为准。

## 平台功能注册表

[features.yaml](features.yaml) 是本机和生产共用的功能目录。这里只登记公开元数据和变量名，不保存实际凭据。业务服务仍决定功能如何执行；注册表不替代账号授权、健康检查或发布门槛。

### 环境配置路径

配置目录位于单仓的 `platform-docs/config`，不随运行命令的位置变化。首次使用可复制模板，已有文件不要覆盖：

```sh
cd platform-docs/config
cp -n features.example.yaml features.local.yaml
cp -n features.example.yaml features.production.yaml
```

| 文件 | 用途 | Git |
| --- | --- | --- |
| [config/features.example.yaml](config/features.example.yaml) | 开关示例，程序不会加载 | 提交 |
| `config/features.local.yaml` | 本机启动、预览和运行状态对照 | 忽略 |
| `config/features.production.yaml` | 操作机上的生产期望值、显式开关导出和检查对照 | 忽略 |
| [config/.env.example](config/.env.example) | 共享凭据空模板；实际值仍在工作区根目录 `.env`（0600） | 只提交模板 |

私有文件可以缺省，`switches: {}` 表示不覆盖。只读取所选环境，不回退到示例或另一环境。把空映射改为 `switches: {chat.resumable: true}` 即可指定开关。只接受已登记的布尔开关；不能开启 `fixed_off` 项。配置要求与实际状态分别显示为 `requested` 和 `status`，缺少依赖时即使要求开启也可能不可用。

本机 `explicit_only` 项仅允许在私有 YAML 显式开启，忽略 Shell 与旧环境中的同名开关，见[本机功能接入](local-stack/README.md#功能开关与接入)。其他开关按固定限制、显式 YAML、同名 Shell 变量、`local.env`、公共默认值的顺序取值（从高到低）。生产部署仍由 NAS 上各项目的 Compose 和私有 env 控制。`python3 -B platform-docs/deploy/feature_registry.py --environment production --env chat` 只导出所选服务明确指定的 `名称=0/1`，供发布时核对和应用；不会连接或修改 NAS。只改操作机的 YAML 不会改变线上状态。

### 校验和查询

在工作区根目录执行（Python 3.9+，建议使用虚拟环境）：

```sh
python3 -m pip install -r platform-docs/deploy/requirements.txt
python3 -B platform-docs/deploy/feature_registry.py --environment production
platform-docs/local-stack/fairy-stack.sh features --planned
```

- `feature_registry.py --environment local|production` 离线校验并导出该环境的 JSON 定义，不连接任何服务，也不代表实际开启状态。
- [本机命令](local-stack/README.md#功能开关与接入)对比运行容器与下次启动配置。`environments.local.fixed_off` 只约束本机渲染；本机开关未设置时用 `default`。
- 在已授权的 [NAS 检查](docs/release.md)中，可给 `deploy/check.py` 增加 `--features`，按生产策略输出脱敏统计。沿用原有清单，不额外访问容器；未采集的服务（例如 Memory）记为未知。该选项不修改生产配置，不改变原有发布检查条件，NAS 不需要安装 Python 扩展包。

新增功能时，以稳定 ID 登记 `name`、`category` 和 `service`。`switch` 和布尔 `default` 成对出现，开关只有 `1` 表示开启；`env` 列出本服务必需的非空环境变量，`peers` 列出还需观测的服务，`requires` 列出必须同时开启的功能 ID，声明顺序不限。特殊条件用 [白名单校验器](deploy/feature_rules.py) 的 `validator` 名称，不执行 YAML 表达式。重复键、未知引用和循环依赖均拒绝加载。

[编辑器 Schema](features.schema.json) 由 [加载器](deploy/feature_registry.py) 的模型生成。变更字段结构或校验器集合后，用 `python3 -B platform-docs/deploy/feature_registry.py --schema > platform-docs/features.schema.json` 更新。
私有配置的 [Schema](config/features.schema.json) 通过同一加载器的 `--override-schema` 生成。
