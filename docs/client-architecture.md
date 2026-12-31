# 客户端呈现

Provider 在 Paseo 中默认显示为 `DeepSeek Harness`，标识为 `dsh-pi`。手机、桌面和 Web 使用 Paseo 原生新建对话、时间线、权限与历史导入界面。

## 原生界面

模型、preset 和权限预设来自 DSH profile 的官方目录，Provider 通过 `catalog` 和 `session.config` 提供选择与当前值。正文、思考、工具执行、任务清单、审批和用户问答映射为 Paseo 原生事件，无需在前端解析 DSH 日志。DSH 单会话 `todo/write` 快照呈现为输入框上方的 Paseo 原生 `tasks` 胶丸（可展开清单弹层）与时间线任务进度行；子会话任务清单仅在对应子代理面板时间线中展示。时间线呈现密度由 Paseo 的外观设置（工具调用显示：摘要/完整详情）控制；插件不注册时间线变换（transformer），自己呈现的只有下文的插件时间线卡片。

会话历史从 Paseo 的 Import session 入口导入；已有会话继续使用原生 DSH 标识。手机端使用同一个 Daemon 安装的插件，不需要另外安装 DSH 或 npm 包。

DSH 原生子代理在父会话时间线里呈现为 `sub_agent` 启动卡片；协商出 `session.subsession` 时，子会话通过 Paseo 原生 Subagents 轨道与子代理面板展示自身时间线和回合状态，子代理与父会话之间的内部回传指引及跨 agent 中继前缀不会直接暴露为父会话聊天气泡。

## 设置页

设置页通过 Paseo 的 `useTranslation` 跟随客户端语言，支持简体中文、英语、日语、韩语、西班牙语、法语、巴西葡萄牙语、俄语和阿拉伯语。缺少翻译时使用英语。模型名称、路径、profile 名称及宿主返回的诊断信息保留原文。插件详情页顶部的名称和简介由 Paseo 根据安装来源和插件目录信息展示。

插件在 Paseo 设置里注册 `DeepSeek Harness` 页（`client/settings-screen.tsx`，图标 `Settings`）。「连接」区域通过 SDK 的 `useSettings(DSH_SETTINGS)` 读写「可执行文件」「配置名称」和「启动超时」，设置定义在 `shared/settings.ts`，保存范围是当前宿主。`Executable`、`Profile` 留空表示不设置，对应环境变量优先；`Profile` 留空时生效的是插件的默认 profile（新装为 `paseo-dsh-direct`，早先版本的合格 `paseo` 继续沿用），输入框占位符显示新默认名。「Agent Teams」区域用 `SettingsSelect` 控制新会话默认值，三态为沿用 DSH profile 默认值（未保存 `agentTeamsDefault`）、开启（`true`）与关闭（`false`）；未触碰时保存保留已保存字段，选择沿用 profile 默认值会显式清除已保存字段。两个区域共用同一份保存文档，由 Agent Teams 区域内的「保存设置」一次写入；该选择只影响新会话。

「在 Provider 名称中显示插件作者」默认关闭。开启后，Paseo 在当前宿主的 Provider 列表和会话切换提示中显示 `DeepSeek Harness (Jecvay)`。开关只更新 Paseo 为 `dsh-pi` 保存的显示名。用户在宿主上配置了其他名称时，设置页禁用开关。

`Startup timeout` 是桥接就绪等待，接受 1–600 整数秒，留空或纯空白用默认 15 秒，没有环境变量覆盖。冷启动较慢时可设为 120–300 秒，Paseo 自身的连接时限仍然适用。非法值只忽略这一项，其他字段照常生效。保存后对所有新桥接生效，涵盖会话创建/恢复、目录/历史发现和子代理设置读写；运行中的桥接不变。该窗口只覆盖 spawn 到 `bridge.ready`，前置 profile 创建（60 秒）、配置检查（20 秒）和后续 `bridge.initialize`（30 秒）各有独立时限；较长等待也可能延长连接关闭等待。600 秒是策略上限。当前生效值由 Provider 状态诊断报告，可用 `paseo provider diagnostic dsh-pi` 核对。Paseo 0.16.0、0.21.2、0.22.4 和 0.23.2 对 Provider connect 设 30 秒外层时限；更大的设置只作用于连接建立后的新桥接（例如 `session.open`），首次连接仍可能在 30 秒被宿主结束，且宿主的连接超时消息不会点名该设置。

当桥接初始化声明 `teamMode` 能力（profile 挂载 `agentTeams` 服务）时，Provider 的会话设置新增「Agent Teams」开关。开关值跟随会话打开结果与原生 `team/mode` 事件；会话空闲时切换会向桥接发送 `session.configure` 的 `teamMode`。新会话默认值取显式设置，未设置时取设置页的 `agentTeamsDefault`，再未设置时沿用 DSH profile 的 `agent-team` 默认值；恢复会话沿用原生会话的持久选择。profile 不支持时不显示会话开关，新建会话不下发 `teamMode`；直接经 `session.configure` 发来的 `teamMode` 由桥接拒绝。

连接设置按 Paseo 插件 ID（安装记录）保存，位于 `plugin-settings/<插件 ID>/dsh.json`；默认安装 ID 为 `paseo-dsh-direct`。原地更新、重载、停用和 daemon 重启保留设置；Paseo 拒绝在已有 ID 上安装第二个来源。要切换来源，必须先移除现有安装，而移除会删除该 ID 的设置目录。移除前记下需要的 `Startup timeout`，装好新来源后重新填写；用新的 `--id` 安装会得到独立安装和默认设置，不会复用旧值。插件无法迁移已被宿主删除的设置。

Paseo 0.16.0、0.21.2、0.22.4 和 0.23.2 对 Provider connect 和普通插件 RPC 设有 30 秒外层时限，设置更长的桥接等待不保证目录发现、子代理设置或模型导入操作能等待同样长的时间。RPC 超时不保证取消底层任务，子代理设置保存或模型导入可能稍后提交；重试前应重新读取并核对状态。已连接的 `session.open` 事件路径没有同类计时器。设置选择顺序及固定版本源码依据见[服务端架构](server-architecture.md#桥接就绪等待与宿主时限)。

「从 DSH Desktop 导入」由用户打开预览后才读取配置，初始选择为空。界面区分无法合并的供应商和可明确确认覆盖的同 ID 模型冲突，凭证只显示可用状态。写入成功后，客户端另发 RPC 刷新 Paseo 模型列表并支持单独重试。预览过期或写入结果不明时，界面提示重新预览。错误映射到本地化提示。编辑器使用宿主弹窗，缺少 `Modal` 或 `Modal.Content` 时以内联方式展开。 [导入步骤](plugin-guide.md#复用其它-profile-的第三方模型) · [写入规则](server-architecture.md#从-dsh-desktop-导入模型)

「子代理」区域通过插件 RPC 读取当前 DSH profile 的模型目录和原生子代理设置。设置页显示启用状态、已选与可用模型数量；点击「编辑模型」 打开宿主弹窗。宽屏使用居中对话框，窄屏使用底部抽屉，编辑内容在弹窗内滚动。关闭弹窗保留搜索条件和未保存的选择，摘要提示未保存的修改；加载失败、配置冲突与不可用模型等提示在设置页和编辑区均可见。客户端未提供 `Modal` 或 `Modal.Content` 时，使用默认收起的内联编辑区，点击「编辑模型」 展开、`Close editor` 收起。

编辑区内，模型按提供方分组，可搜索名称、ID 和提供方，逐项勾选、全选或清空；全选和清空作用于全部模型，不受搜索过滤影响。目录里消失的已选模型仍显示并可移除。关闭选模开关保留列表；开启时至少选择一个模型。

当 profile 未显式配置子代理模型时，首次初始化选择当时可用的全部模型；已有配置（包括显式关闭和空列表）不会被覆盖，后续新增模型需要手动选择。部分提供方加载失败会显示提示，其模型恢复后也不会自动加入。支持选模的 preset 在每次委派时读取当前设置，已打开和恢复的会话在各自的 DSH 进程收到更新后生效。切换 profile 或其他客户端修改设置后，旧草稿不能直接覆盖新值，须放弃修改并刷新。列表与保存使用 TanStack Query；表单使用 Paseo 跨端设置控件；各分区使用 Paseo 原生 `SettingsCard` 和随主题字号缩放的标题。可执行文件路径单独占一行。

## 后台任务胶丸与常驻面板

在 Paseo 0.16 及以上宿主中，插件通过全局轻量订阅 `dsh.jobs.summaries` 跟踪当前宿主内各 DSH 会话的活动后台任务数，并按 `(workspaceId, agentId)` 通过 `client.addComposerPill` 在输入框上方轨道注册 `Jobs` 胶丸（按钮 ID `dsh-jobs`，图标 `Terminal`，位于 `client/background-jobs-pill.tsx` 与 `client/background-jobs-model.ts`）；宿主提供 `client.subscribe`、`client.addComposerPill` 与 `client.addAgentPanel`，且当前工作区提供 `client.workspaceLayout` 或 `client.openPanel` 时，插件注册 `dsh-job` 常驻日志面板（`client/background-jobs-panel.tsx`，支持 `workspace` 与 `explorer` 两种位置）。

当会话存在运行中或停止中的任务时，胶丸显示任务计数（如 `1 job`、`2 jobs`）；点击后在桌面与 Web 端打开锚定弹层，在移动端打开底部抽屉（`client/background-jobs-popover.tsx`）。弹层通过 `dsh.jobs.agent` 订阅该会话及已跟踪本地子代理的实时任务列表（含无主共享任务标注），展示命令文本、状态徽标、实时耗时、来源标签与进度或终态说明，并将已结束任务收拢到 `Recent` 区域。展开某行输出时按需订阅 `dsh.jobs.output`，以非消费方式展示最多 32 KiB 的滚动尾部输出；只有一个任务时默认展开输出预览。当当前工作区存在可用面板打开接口时，点击任务摘要或 `Panel` 按钮会打开 `dsh-job` 常驻日志面板，成功后将选中 `jobId` 写入客户端每 agent 内存存储并关闭弹层；全部打开路径失败时弹层保留并显示失败提示：Paseo 0.20 及以上通过 `workspaceLayout(workspaceId).open({ panelId: "dsh-job", params: { agentId, jobId } }, { placement: { type: "beside" } })` 打开（桌面端首次打开在聊天框右侧并排分屏，已有标签页在原位置聚焦，手机和触屏平板由宿主映射到主面板）；Paseo 0.19.0 至 0.19.3 仅接受 `{ agentId }` 参数，参数被拒后自动以 `{ agentId }` 重试 `beside` 布局并从内存存储读取 `jobId`；Paseo 0.16 至 0.18（或 `workspaceLayout.open` 失败且宿主提供 `client.openPanel` 时）回退调用 `client.openPanel("dsh-job", { workspaceId, agentId, location: "explorer" })` 在右侧 Explorer 栏打开同一面板。常驻面板内支持多任务切换（并通过 `tab.state` 记录选中任务、应用重载代次与运行代次；运行代次变化后旧任务作废，目标任务不在列表时回退到首个活动任务或最新已结束任务并提示）、全高实时日志查看与单独停止。点击 `Stop` 调用 `dsh.jobs.stop` 停止该任务，期间按钮置灰防重并展示 `Stopping…`。如果用户在打开弹层期间停止或等完了最后一个运行中任务，胶丸与弹层保持可见直到用户主动关闭弹层，避免在读取终态与输出时画面突然消失。Paseo 将插件订阅与 RPC 归入 `daemon.manage` 权限：初始 `dsh.jobs.summaries` 订阅被拒时不显示胶丸；已打开的弹层与面板在 `dsh.jobs.agent`、`dsh.jobs.output` 或 `dsh.jobs.stop` 遇到权限或连接异常时展示错误与断流提示，不伪装成零个任务。服务端关联与停止语义见 [服务端架构](server-architecture.md#后台任务观测与控制)。

## 时间线卡片

插件用 `addTimelineRenderer` 注册三种单行卡片（`client/timeline-cards.tsx`，版本 1，schema 来自 `shared/timeline-cards.ts`，与服务端共用）：`plan-mode`（"Plan mode on/off"）、`permission-preset`（"Permission preset: <名称>"）和 `goal`（"Goal set/edited/paused/resumed/completed/blocked/cleared"，自动续跑显示为 "Goal continued (round N/M)"，设置、编辑和阻塞带目标或原因；`/goal` 命令引起的变更不出卡片，因为 DSH 已在命令输出里显示）。卡片用 `@getpaseo/plugin/client/ui` 的行组件，跟随宿主主题。与设置页、后台任务胶丸及常驻面板的清理函数合并返回。服务端何时发出这些条目见 [服务端架构](server-architecture.md)。

## 跨端边界

客户端入口不启动进程、不访问文件系统、不依赖 `window`、`document` 或 HTML 标签。运行时和凭证留在 Daemon 主机。

图标为插件目录中的自包含 SVG。客户端专属扩展需要使用 Paseo 插件 SDK 和 React Native 组件，并通过宿主构建边界检查。

## DSH 界面扩展范围

默认 profile 由 DSH 官方 `web` 模板生成，运行时配置和扩展注册照常加载，打开浏览器界面的几行在启动时禁用。注册成功不代表该扩展在 Paseo 中具备功能；依赖浏览器或终端界面的回调与呈现需要另行适配。浏览器端的界面插件、终端菜单、快捷键和主题属于 DSH 自己界面的能力，不会自动转换成 Paseo 手机组件。
