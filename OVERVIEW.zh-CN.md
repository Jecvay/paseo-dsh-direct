# DeepSeek Harness 直连版（Paseo 插件）

将本地 DeepSeek Harness（`dsh`）作为 Paseo 的原生智能体提供方接入。Paseo 桌面端、Web、iOS 和 Android 都能直接驱动本机 `dsh`：回复和思考过程流式显示，计划和工具调用可在 Paseo 里审批，子代理、工具返回的图片和用户提问都以原生方式呈现，会话生命周期也由 Paseo 管理，不需要经过通用 ACP 适配器。

## 运行要求

- Paseo 0.16.0 或更高版本。
- 在运行 Paseo daemon 的机器上已安装并配置 DeepSeek Harness `dsh`（`0.4.x`；模型 API 密钥与配置由 `dsh` 从自身配置读取）。在 Windows 上，若 `PATH` 中没有 `dsh`，插件会自动探测已安装的 DSH Desktop 内置 `dsh`。

## 核心能力

- **流式输出与思考**：助手正文和思考过程按增量流式输出；并发会话的流式输出会合并发送，多个子代理同时运行时也能保持流畅。
- **工具审批、任务清单、计划审批与图片**：支持工具调用审批、任务清单原生展示（`todo_write` 映射为 Paseo 任务胶丸与进度行）、工具返回图片内联展示（如 `read_image`）、完整 Markdown 计划审批卡，以及在 Paseo 界面直接回应 `dsh` 的用户提问。
- **原生子代理（Subagents）**：DSH 子代理直接展示在 Paseo 的子会话轨道、面板与父级启动卡片中，并可在插件设置页选择子代理可用的模型。
- 在插件设置页预览并选择同一 DSH home 下 DSH Desktop 的供应商和模型。[导入步骤](https://github.com/Jecvay/paseo-dsh-direct/blob/main/docs/plugin-guide.md#复用其它-profile-的第三方模型)
- **会话与运行控制**：支持新建、导入、恢复、取消与关闭会话并保留原生 DSH 会话 ID；可在 Paseo 界面直接切换模型、预设（preset）、思考强度、权限模式、计划模式与 Agent Teams。
- **命令与 MCP 透传**：将 DSH 斜杠命令与技能映射至 Paseo 的 `/` 菜单，并把 Paseo 的 stdio 与 streamable HTTP MCP 服务器挂载进 DSH。
- **用量与指标**：在 Paseo 的用量区显示 token 与上下文窗口占用，提供目标、计划模式、权限与压缩时间线卡片；在 Paseo 0.17.2 及以上版本还会显示回合指标（模型、耗时、token、缓存命中率）和会话指标（累计回合数、token、缓存命中率）。
- **提供方品牌标识**：在 Paseo 的提供方列表中显示 DSH 名称与图标。
- **空闲安全回收**：仅在 DSH 报告没有待处理工作（运行中的智能体、收件箱消息、维护任务、后台作业、子代理完成通知、目标或提醒）时才允许 Paseo 回收空闲会话进程；再次发送消息会自动恢复同一原生 DSH 会话。

## 进程与环境说明

- **子进程**：插件为每个活跃会话启动一个 `dsh` 子进程（在查询模型目录、会话历史、子代理设置或导入 DSH Desktop 模型时也会短时启动），加载随包提供的轻量桥接插件并通过 stdio 通信。
- **可执行文件查找顺序**：依次检查环境变量 `PASEO_DSH_EXECUTABLE`、DeepSeek Harness 设置页的 `Executable` 字段、Paseo 配置 `agents.providers.dsh-pi.command`，以及 `PATH` 中的 `dsh`（Windows 上回退至 DSH Desktop 内置 `dsh`）。
- **Profile**：默认 profile 是 `paseo-dsh-direct`。全新安装运行 `dsh --profile paseo-dsh-direct`；当 `<DSH_HOME>/profiles/paseo-dsh-direct` 不存在时，插件会运行一次 `dsh --profile paseo-dsh-direct --from-default-profile web --dump-config` 来创建它。早先版本创建的 `paseo` profile 仍是 web 模板组成、且没有已知其他适配器的 bridge 时继续沿用，升级不会搬动配置；不符合这条规则的旧 profile 保持原样，插件改用 `paseo-dsh-direct` 并向 stderr 写一行说明（`DSH_HOME` 默认 `~/.dsh`）。设置环境变量 `PASEO_DSH_DIRECT_PROFILE`（旧名 `PASEO_DSH_PROFILE` 仍然生效）或 DeepSeek Harness 设置页的 `Profile` 字段（环境变量优先）可改用其他已有 profile；若所选 profile 不存在，会直接报错，不会自动创建。
- **插件读取的环境变量**：`PASEO_DSH_EXECUTABLE`、`PASEO_DSH_DIRECT_PROFILE`（优先）、`PASEO_DSH_PROFILE`（旧名）与 `DSH_HOME`（用于定位 profile 目录）。
- 在设置页配置可执行文件、profile、桥接启动超时、Agent Teams 默认值和子代理模型。连接设置对新桥接生效。[设置页](https://github.com/Jecvay/paseo-dsh-direct/blob/main/docs/client-architecture.md#设置页)
- **传递给 `dsh` 的环境**：子进程继承 Paseo daemon 的环境变量，以及 Paseo 传入的提供方（provider）或会话级环境变量。
- **网络行为**：插件本身不发起任何网络请求，模型 API 请求均由 `dsh` 按用户自身配置发出。
