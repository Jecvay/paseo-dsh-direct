# 决策记录: 为 DSH 后台任务增加右侧常驻日志面板与跨版本分屏回退

Status: implemented

## 问题

[后台任务胶丸与停止控制](2026-12-07-paseo-background-jobs-ui.md) 通过输入框上方的 `Jobs` 胶丸和临时弹层解决了后台任务可见性与停止控制问题，但弹层高度受限且覆盖对话区域；用户点击回输入框继续对话或切换焦点时弹层即收起，不适合一边对话一边持续盯看 dev server、监听脚本或长耗时构建任务的实时日志。

Paseo 不同版本提供的面板打开与参数传递接口存在三档差异：

- Paseo 0.20 及以上在 `addAgentPanel` 支持自定义 `params` schema，并可通过 `workspaceLayout(workspaceId).open({ panelId, params: { agentId, jobId } }, { placement: { type: "beside" } })` 打开并排分屏（手机和触屏平板上由宿主映射到主面板）。
- Paseo 0.19.0 至 0.19.3 已提供 `workspaceLayout(workspaceId).open` 和 `{ placement: { type: "beside" } }`，但宿主以严格的 `z.strictObject({ agentId })` 校验代理面板参数，传入额外 `jobId` 会直接抛错。
- Paseo 0.16 至 0.18 没有 `workspaceLayout`，仅提供 `client.openPanel(panelId, { workspaceId, agentId, location: "explorer" })`，不能携带自定义 `jobId` 参数。

## 决定

在保持 `paseo-plugin.json` 的 `requirements.paseo: ">=0.11.0"` 与 `@getpaseo/plugin@0.17.3` 开发依赖不变的前提下，为 Paseo 0.16 及以上注册常驻代理面板 `dsh-job`（标题 `Jobs`，图标 `Terminal`，支持 `workspace` 与 `explorer` 两种位置，参数 schema 为 `z.object({ jobId: z.string().optional() })`），并按宿主能力做三档适配：

1. **三档打开与回退链路（`client/background-jobs-pill.tsx`）**：仅在宿主提供 `client.addAgentPanel` 且当前工作区实际存在可用打开方法（`workspaceLayout(workspaceId)?.open` 或 `client.openPanel`）时展示弹层内的 `Panel` 入口并允许点击任务摘要打开面板。点击后先尝试打开面板；成功后写入客户端每 agent 的内存选中存储 `SelectedJobStore` 并关闭弹层，全部打开路径失败时弹层保留并显示失败提示：
   - Paseo 0.20 及以上：调用 `workspaceLayout(workspaceId).open({ panelId: "dsh-job", params: { agentId, jobId } }, { placement: { type: "beside" } })`。
   - Paseo 0.19.0 至 0.19.3：上述调用因严格参数校验同步抛错时，自动以 `{ agentId }` 重试（代码也防御性处理异步拒绝） `beside` 布局打开，由面板从 `SelectedJobStore` 读取 `jobId`，仍保持与 Paseo 原生 Subagents 一致的并排分屏体验。
   - Paseo 0.16 至 0.18（或 `workspaceLayout.open` 两次均失败且宿主提供 `client.openPanel` 时）：回退调用 `client.openPanel("dsh-job", { workspaceId, agentId, location: "explorer" })` 在右侧 Explorer 栏打开同一面板并读取 `SelectedJobStore`。
2. **选中项同步与持久状态（`client/background-jobs-model.ts`、`client/background-jobs-panel.tsx`）**：复用 `dsh.jobs.agent`、`dsh.jobs.output`、`dsh.jobs.stop` 既有服务端订阅与 RPC，不改动服务端或桥接协议。面板结合 `SelectedJobStore`、`params.jobId`、`revision` 与 `tab.state`（`{ jobId, appliedRevision, runtimeId }`）解析当前选中任务：新标签页或宿主 `revision` 递增高于 `appliedRevision` 时优先应用显式 `params.jobId`，避免旧内存选择覆盖新请求；用户在面板内点击任务切换条切换任务时同步写入 `SelectedJobStore` 与 `tab.state`，在应用刷新后即使宿主将 `revision` 重置为 `0`（`revision < appliedRevision`），仍保留用户最后查看的任务并将 `appliedRevision` 重新归基到 `0`，使刷新后的下一次显式打开仍可正常切换；`SelectedJobStore` 也记录选中项所属 `runtimeId`，面板只接受与当前运行代次一致的条目；会话退出或轮换时仍按 agent 清理。标签页状态里的 `runtimeId` 与当前运行代次不一致时，旧 `jobId` 作废并以当前任务替换，同时把旧 `params.jobId` 消费到当前 `revision`，避免下一帧把它当作新打开重新应用。目标任务已不在列表时回退到首个活动任务或最新已结束任务，并在面板内提示原任务已不可用。
3. **共享界面与布局（`client/background-jobs-shared-ui.tsx`、`client/background-jobs-popover.tsx`）**：将任务订阅、1 秒计时、停止防重、状态徽标、断流提示与 32 KiB 非消费输出视图抽离为共享模块；弹层继续保留一键展开折叠预览，常驻面板以全高滚动视图（`flex: 1, minHeight: 0`）展示最多 6 行命令预览、多任务切换条、实时日志与停止按钮。

## 考虑过的其他做法

1. **将插件最低版本提升到 Paseo `>=0.19.0` 或 `>=0.20.0` 并升级 SDK 依赖**：可直接依赖 `workspaceLayout` 类型与自定义面板参数，但会放弃 0.11 至 0.18（或 0.19）宿主，违背 [最低版本规则](../process/2026-10-11-raise-version-floors-only-on-real-incompatibility.md)。
2. **在 Paseo 0.19.x 抛错时直接回退到 Explorer 栏**：会令 0.19.0 至 0.19.3 用户无法使用宿主已具备的 `beside` 分屏；仅在参数被拒后用 `{ agentId }` 重试一次 `beside`，即可让 0.19.x 与 0.20+ 获得一致的分屏行为。
3. **为每个 `jobId` 单独声明 `identity` 打开多个标签页**：单会话同时运行多个短任务时会迅速堆积已结束的空白日志标签页；保持每 agent 单一常驻面板配合顶部多任务切换条更可控。

## 后果

- 桌面端 Paseo 0.19 及以上用户首次打开常驻面板时会在聊天框右侧并排分屏展示（已有标签页在原位置聚焦，手机与触屏平板由宿主映射到主面板）；Paseo 0.16 至 0.18 用户自动在右侧 Explorer 栏打开同一面板；Paseo 0.11 至 0.15 保持原样降级。
- 常驻面板打开且选中支持读取输出的任务时会按需订阅 `dsh.jobs.output`（最多 32 KiB 滚动尾部），关闭面板或切换到不可读任务时停止轮询。
- 本决策取代 [后台任务胶丸与停止控制](2026-12-07-paseo-background-jobs-ui.md) 中「不注册独立 `addAgentPanel`」的替代方案结论；胶丸生命周期、服务端与桥接设计保持不变，弹层新增 `Panel` 入口并复用共享组件。

## 怎么验证的

通过 `npm run verify:generated`、四组 `typecheck`、全量单元测试（`server/background-jobs-client.test.ts` 的纯函数覆盖 `SelectedJobStore`、`readJobTabState`、`resolvePanelJobSelection`、`pickSelectedJob`、会话退役与 `runtimeId` 轮换清理及跨 runtime 的 `tab.state` 失效回退，以及 Paseo `0.11–0.15`、缺 `addAgentPanel`、缺打开接口、缺 `workspaceLayout.open`、`0.16–0.18` Explorer、`0.19.x` 严格参数重试 `beside`、`0.20+` `beside` 含参数与同步/异步回退七档宿主测试；React 挂载后的 `tab.state` 实际写入、运行代次轮换后的替换重写与弹层关闭时序未纳入 `node:test`，浏览器实测只覆盖面板打开与 Stop，未覆盖运行代次轮换）、笔记与文档门禁以及 npm 11 / npm 12 双版本 `verify:package`。隔离 Linux Docker 实测覆盖 Paseo `0.14.0` 生命周期 E2E（真实 DSH `0.2.2-rc.5`，25.0 s 通过）以及 Paseo `0.16.0` 与 `0.20.0` 官方预编译 Web 渲染器（无头 Chromium）：点击弹层 `Panel` 按钮后，`0.16.0` 在右侧 Explorer 栏打开 `>_ Jobs` 常驻面板、`0.20.0` 在聊天框右侧并排分屏打开 `>_ Jobs` 常驻面板并全高流式输出；在常驻面板内点击 `Stop` 后状态转为 `Stopped`（`signal: SIGTERM; cancelled by the user`）、输入框胶丸自动收起、右侧日志面板保持打开，且 DSH 同步向左侧会话投递取消通知（0 条控制台与页面错误）。详细版本矩阵见 [兼容性说明](../../../../docs/compatibility.md)。
