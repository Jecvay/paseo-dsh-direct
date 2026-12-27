# paseo-dsh-direct

[English](README.md) | 中文

面向 [Paseo](https://github.com/getpaseo/paseo) 的 [DeepSeek Harness](https://github.com/deepseek-ai/deepseek-harness)（`dsh`）原生直连插件——让你在 Paseo 桌面端、Web、iOS 和 Android 上直接驱动本机 `dsh`，获得流式思考输出、原生计划审批、子代理管理、工具图片展示与实时统计指标。

`Paseo >= 0.16.0` · `dsh 0.4.x` · `npm:paseo-dsh-direct` · [MIT 许可](LICENSE)

![DeepSeek Harness 直连版在 Paseo 中的界面：计划审批卡、模型与权限控制栏、回合与会话指标、子代理模型选择器](assets/readme/showcase.png)

## 安装

请先在运行 Paseo daemon 的机器上安装 `dsh`（`0.4.x`），支持 macOS、Linux 和 Windows。Windows 上若 `PATH` 中没有 `dsh`，插件会自动探测已安装的 DSH Desktop 内置 `dsh`。

用 npm 安装时，运行 `npm install -g @deepseek-ai/dsh@0.4.0-rc.1`，Node 版本须满足 `^24.22.3 || >=26.13.1`。仍在使用 dsh 0.3.x 时请把插件固定到 `npm:paseo-dsh-direct@0.3.3`。

在 Paseo 中打开 **Settings → Plugins → Install Plugin**，粘贴任一来源：

- **npm（最新版，推荐）：** `npm:paseo-dsh-direct`
- **Paseo 插件注册表（已审核版本）：** `jecvay/paseo-dsh-direct` —— [官方展示页](https://paseo.sh/plugins/jecvay/paseo-dsh-direct)，安装展示页固定的已审核版本（命令行：`paseo plugin add jecvay/paseo-dsh-direct`）
- **Git：** `https://github.com/Jecvay/paseo-dsh-direct`

更新插件需在 daemon 所在机器上执行以下命令（App 插件菜单没有更新入口）。npm 安装跟随所选 dist-tag（默认 `latest`），Git 安装跟随远端默认分支；注册表安装停留在展示页固定的版本，展示页更新后才会前移。

```bash
paseo plugin update paseo-dsh-direct --check   # 检查是否有新版本
paseo plugin update paseo-dsh-direct --yes     # 安装可用的版本
```

<details>
<summary>开启 <code>pluginsEnabled</code> 与从源码安装</summary>

- **Daemon 未开启插件加载：** 在 Paseo `config.json` 顶层设置 `"pluginsEnabled": true`，然后执行 `paseo daemon reload`。
- **命令行安装指定 Git ref：**
  ```bash
  paseo plugin install github:Jecvay/paseo-dsh-direct --ref <tag-or-commit>
  ```
- **从本地源码安装：**
  ```bash
  git clone https://github.com/Jecvay/paseo-dsh-direct.git
  cd paseo-dsh-direct
  paseo plugin install "$PWD"
  paseo plugin ls
  paseo provider models dsh-pi
  ```

</details>

更多命令行安装方式与环境变量见[开发与验证指南](docs/plugin-guide.md)，完整版本规则与实测矩阵见[兼容性说明](docs/compatibility.md)。

## 为什么叫 Direct

其他 `dsh` 接入方案大多走 ACP，那是一套所有 agent 都能用的通用协议；实际用起来往往会丢掉运行时特性，流式输出、审批和会话体验都不够好用。本插件不走 ACP，直接原生对接 `dsh`，让 `dsh` 的各种行为都能按 Paseo 自己的方式完整呈现：

| 能力 | Paseo 原生体验 |
|---|---|
| **流式输出与思考** | 回复和思考过程按增量流畅输出，不会被切成一段一段；多子代理并发流会自动合并限流，避免 WebSocket / Relay 抖动或卡顿。 |
| **工具、计划与图片** | 工具审批卡、用户问答卡、完整 Markdown 计划审批卡（`Approve` / `Keep planning`）、图片与文件输入，以及工具返回图片（如 `read_image`）的内联渲染。 |
| **原生子代理（Subagents）** | DSH 子代理直接映射到 Paseo 的子会话轨道、侧边面板与父级启动卡片，并支持在设置页按模型筛选子代理可用列表。 |
| **智能体团队（Agent Teams）** | DSH 原生 Agent Teams 模式可在 Paseo 会话设置中为已打开的会话开关（会话空闲时），也可在插件设置中决定新会话沿用 DSH profile 默认值、开启或关闭；profile 未挂载 Agent Teams 服务时不显示会话开关。 |
| **会话与运行时管理** | 导入并恢复本机已有 DSH 会话且保留原生会话 ID。支持空闲安全回收，确认无待处理代理、后台任务、目标、收件箱或提醒时才释放进程。 |
| **命令与 MCP** | DSH 斜杠命令（`/compact`、`/plan`、`/goal` 等）与用户技能直接进入 Paseo 的 `/` 菜单；Paseo 的 stdio 与 streamable HTTP MCP 服务器自动挂载进 DSH。 |
| **用量与指标** | 实时 token 与上下文占用表（压缩后立即回落），并提供目标、计划模式、权限与压缩时间线卡片。Paseo 0.17.2+ 在单轮完成后展示模型、耗时、token 与缓存命中率，会话详情展示累计轮次与总量。 |

## 使用与配置

新建对话时选择 **DeepSeek Harness**（Provider ID 为 `dsh-pi`）。本机已有原生 DSH 会话可通过 Paseo 的 **Import session** 导入并续聊。

默认 DSH profile 是 `paseo-dsh-direct`。全新安装会基于 DSH 官方 `web` 模板创建它（位于 `~/.dsh/profiles/paseo-dsh-direct`，设置了 `$DSH_HOME` 时在其下），不修改 Paseo 或 DSH 核心。早先版本创建的 `paseo` profile 仍是 web 模板组成、且没有已知其他适配器的 bridge 时继续沿用，升级不会搬动或复制你的配置；不符合这条规则的旧 profile 保持原样，插件改用 `paseo-dsh-direct`，并在 stderr 说明一次。模型路由、默认模型与权限预设写在生效 profile 的 `cordis.patch.yml` 中；要改用新名字的步骤见[运行配置](docs/plugin-guide.md#运行配置)。profile 之间不共享 provider：要复用 DSH Desktop 的 `desktop` profile 或其它 profile 里配置的第三方模型，把其中的 `llm-pi-ai` 与 `agent-default-model` 条目合并进生效 profile，详见[复用其它 profile 的第三方模型](docs/plugin-guide.md#复用其它-profile-的第三方模型)。插件不能直接启动 `desktop` profile。

在 Paseo 的 **Settings → Plugins** 中打开插件行上的设置按钮即可调整运行配置（连接设置对新启动的桥接生效，Agent Teams 默认值对新会话生效）：

| 设置项 | 作用 |
|---|---|
| **Executable** | 指定 `dsh` 命令或绝对路径；设置 `PASEO_DSH_EXECUTABLE` 时以环境变量优先。 |
| **Profile** | 指定使用的 DSH profile（默认 `paseo-dsh-direct`；早先版本创建的合格 `paseo` profile 继续沿用）；设置 `PASEO_DSH_DIRECT_PROFILE` 时优先，旧名 `PASEO_DSH_PROFILE` 仍然可用、仅在新名未设置时生效。显式指定的 profile 不会自动创建。 |
| **在 Provider 名称中显示插件作者** | 默认关闭。开启后，当前宿主的 Provider 列表和会话切换提示显示 `DeepSeek Harness (Jecvay)`。 |
| **Startup timeout** | 启动 `dsh` 后等待桥接就绪信号的秒数（`1`–`600`，默认 `15`）。冷启动较慢时可设 `120`–`300`，但 Paseo 自身的首次连接时限仍可能先生效。等待范围与宿主时限详见[服务端架构](docs/server-architecture.md#桥接就绪等待与宿主时限)。 |
| **Agent Teams** | 在「Agent Teams」区域设置「新会话的智能体团队」：可选择沿用 DSH profile 的 `agent-team` 默认值、开启或关闭。点击同一区域的「保存设置」后对新会话生效。已打开的会话可在空闲时于会话设置中单独切换。 |
| **Subagents** | 通过 **Edit models** 按模型名或提供方搜索并勾选子代理可用模型。profile 未显式配置子代理模型时，首次初始化默认全选，后续新增模型需手动勾选，详见[客户端架构](docs/client-architecture.md#设置页)。 |

**`dsh` 查找顺序：** `PASEO_DSH_EXECUTABLE` → 设置页（`Executable`）→ Paseo 配置 `agents.providers.dsh-pi.command` → `PATH` 中的 `dsh`（Windows 无 `PATH` 命中时自动回退至 DSH Desktop 内置 `dsh`）。

> **提示：** 若原生会话正被其他 DSH 客户端（如终端界面）占用，请先在原客户端释放，再从 Paseo 导入或恢复。

## 版本与兼容性

- 插件版本号的 `major.minor` 跟随支持的 DSH 线（`0.4.x` ↔ `dsh 0.4.*`），`patch` 为插件独立发布计数。
- 最低要求 Paseo `0.16.0`。新宿主特性（`0.17.2+` 回合与会话指标）通过能力协商按需启用，在旧版本 Paseo 上自动降级。

完整版本策略与实测记录见[兼容性说明](docs/compatibility.md)。

## 开发

```bash
npm ci
npm run setup:hooks
npm run verify:generated
npm run typecheck
npm test
npm run verify:package
npm run verify:notes
npm run verify:docs
```

**文档导航：** [文档总索引](docs/README.zh.md) · [兼容性说明](docs/compatibility.md) · [插件开发与验证](docs/plugin-guide.md) · [服务端架构](docs/server-architecture.md) · [客户端架构](docs/client-architecture.md) · [Alpha 验收规范](docs/alpha-acceptance.md)

## 许可

[MIT](LICENSE)
