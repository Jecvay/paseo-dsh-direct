# 决策记录: 在 Paseo 中开关 DSH Agent Teams

Status: implemented

## 问题

DSH 的 Agent Teams 模式（共享任务板与 Team 策略提示词）默认关闭，原生 DSH 界面在根会话菜单里提供「Use Agent Teams」开关。此前 Paseo 的 `paseo-dsh-direct` 桥接从不启用或暴露该模式：即使 DSH profile 挂载了 `agentTeams` 服务，Paseo 会话也拿不到 `team_task_*` 工具和 Team 策略提示词，用户无法在 Paseo 里打开原生 Agent Teams，也无法为新会话设置默认值。

## 决定

插件在桥接协议、Provider 和设置页三层接入原生 Agent Teams，同时保持旧 DSH 与旧 Paseo 宿主可用：

1. **桥接能力与协议**：`bridge.initialize` 在 profile 挂载 `agentTeams` 服务时声明 `capabilities.teamMode: true`，否则为 false（旧桥接没有该字段）；`session.open` 接受可选 `teamMode`，桥接在创建或恢复会话后按传入值调用 `agentTeams.setEnabled`，并在结果中返回当前选择；`session.configure` 接受可选 `teamMode` 并返回当前选择。Provider 只在新会话下发 `teamMode`，恢复会话不传值并读取原生持久选择。缺少该服务的 profile 上，Provider 不下发 `teamMode`，直接发给桥接的 `teamMode` 请求返回明确错误。所有新增字段均为可选，旧 DSH 缺少服务时降级为没有开关。
2. **Provider 会话开关**：当桥接声明 `teamMode` 能力时，`configState` 增加 `teamMode` 布尔开关，值来自打开结果与 `team/mode` 事件；切换时经 `session.configure` 调用桥接。新会话的 `teamMode` 优先取显式设置，其次取设置页 `agentTeamsDefault`，都未设置时不传该字段，沿用 DSH profile 的 `agent-team` 默认值。恢复会话不转发存储值，直接读取原生会话持久化的 `team/mode` 选择，避免旧的 Paseo 配置覆盖 DSH 历史。
3. **设置页默认值**：`DSH_SETTINGS` 增加可选 `agentTeamsDefault`，设置页新增「Agent Teams」区域与开关。开关保存 true/false 时显式覆盖新会话默认值；从未保存该字段时保持未设置，沿用 DSH profile 默认值。设置页每次保存都保留已保存的值，不会因保存连接设置而无意覆盖。

协议与数据流说明见 [服务端架构](../../../../docs/server-architecture.md) 和 [客户端架构](../../../../docs/client-architecture.md)。

## 考虑过的其他做法

- **只通过 profile patch 设置 `agent-team.defaultEnabled: true`**：无需改插件，但只能全局默认开启，不能在 Paseo 界面逐会话开关或显示当前状态，用户还得手改 DSH profile。
- **只提供设置页默认值，不加会话开关**：实现更小，但运行中的会话无法切换，也无法反映原生 DSH 或其他客户端写入的 `team/mode` 选择；设置页默认值只对新会话生效。
- **复用 DSH 斜杠命令切换**：DSH 原生 UI 直接调用 `agentTeams.setEnabled` 而不是命令；桥接直接调用同一服务方法，能保证状态检查、持久化与工具/提示词同步走 DSH 自己的路径。
- **恢复会话时也转发存储的 `teamMode`**：会让 Paseo 的旧配置覆盖原生会话的持久选择，与权限预设和计划模式在恢复时的处理不一致；选择只在新建会话时下发，恢复时读取原生状态。
- **把 Team 能力作为必需握手项**：旧 DSH 或精简 profile 没有 `agentTeams` 服务时会拒绝连接，破坏兼容性；改为可选能力后旧环境只隐藏开关。

## 后果

支持 Agent Teams 的 DSH profile 在 Paseo 会话设置中显示「Agent Teams」开关，切换后立即写入原生 `team/mode` 事件，模型下一步即获得共享任务板工具与 Team 策略提示词；原生 DSH 或其他客户端改变选择时，Paseo 开关同步更新。设置页可以统一决定新会话是否默认启用；恢复会话保留原生选择。缺少 `agentTeams` 服务的 profile 行为不变，只是不显示开关。新会话默认值通过已有的配置读取路径在打开会话时生效，不改变桥接启动缓存键或已有连接。

## 怎么验证的

- `npm run typecheck` 四路类型检查通过。
- `npm test` 全量通过：本地 0.3.3 基线 423 项（420 通过，3 项环境门控跳过），合入上游 0.4.0 的 PR 分支 422 项（419 通过，3 项跳过）。新增桥接 `teamMode` 能力/开关/错误路径（含服务查找抛错与缺失能力时省略结果字段）、Provider 开关与事件同步、显式设置/宿主默认/未设置的优先级、恢复会话省略存储值与事件回退、无服务 profile 忽略存储值并拒绝配置、设置页默认值合并和配置校验测试。
- `npm run build` 重新生成桥接产物，`npm run verify:generated` 通过。
- 用生成的桥接对真实 DSH `0.3.0-rc.4` 与 `paseo-dsh-direct` profile 实测：初始化返回 `capabilities.teamMode: true`；`session.open { teamMode: true }` 返回 `teamMode: true` 并写入 `team/mode { enabled: true }`；`session.configure { teamMode: false }` 返回 `teamMode: false` 并追加 `team/mode { enabled: false }`；关闭后恢复同一会话仍返回 `teamMode: true` 并保留 `team/mode` 事件。
- 四路 simplify 审查（simplify-bridge、simplify-provider、simplify-client、simplify-tests-docs）检查同一候选 diff：桥接侧合并 `agentTeams` 查询并删除重复校验与辅助函数；Provider 侧合并 `teamMode` 解析、复用设置键集合与配置读取闭包；客户端修正设置提示措辞与文档表述；测试侧补充优先级、默认值、恢复省略、能力缺失和异常查找覆盖，并同步更新兼容性文档、旧决策记录与中文 `OVERVIEW.zh-CN.md`。上述修改后重跑构建、类型检查、测试与门禁。
