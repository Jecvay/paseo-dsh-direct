# 决策记录: 在 Paseo 输入框轨道提供 DSH 后台任务胶丸与停止控制

Status: implemented

## 问题

DeepSeek Harness（`dsh`）允许模型通过 `bash` 工具的 `run_in_background` 参数或前台超时转后台机制运行长耗时后台任务（注册在 `ctx.jobs` 中）。在主回合结束并回到空闲状态后，这些后台任务继续在 DSH 子进程内执行，但 Paseo 截至 0.20.0 仍未在第三方 Direct Provider 协议（`@getpaseo/plugin/server/provider`）中开放原生 `session.background_work` 与 `session.stop_background_work` 契约，用户在 Paseo 桌面端、Web 端与移动端界面中既看不到当前仍有后台任务运行，也无法查看实时输出或单独停止某个任务。

同时，DSH 0.2.2 的两项运行时细节导致原有空闲回收检查失准：一是 `@deepseek-ai/dsh-jobs-local` 的 `jobs.list(caller?)` 省略 `caller` 时只返回无主任务，漏检归属根 agent 与子代理的运行中任务；二是 `schedule.list()` 改为返回全宿主机分页对象 `{ items, shown, total, limit, offset }`，旧代码按数组判定导致空闲回收在无定时任务时仍持续否决。

## 决定

插件保持 `paseo-plugin.json` 的最低宿主版本 `requirements.paseo: ">=0.11.0"` 与当前 `0.17.3` SDK 依赖，通过桥接协议扩展、服务端实时订阅和客户端 Composer Pill 为 Paseo 0.16 及以上宿主提供后台任务观测与控制，并在 0.11 至 0.15 宿主上自动降级：

1. **桥接层任务查询、输出读取与停止（`shared/bridge-protocol.ts`、`server/dsh/bridge.ts`、`server/dsh/service.ts`）**：桥接协议提供 `session.jobs.list`、`session.jobs.output`、`session.jobs.kill` 三个 JSON-RPC 请求与 `session.jobs` 通知。`BridgeService` 仅聚合当前根会话、已跟踪本地子代理以及无主任务，按 `ctx.jobs.events.subscribe({ owners: "all" })` 监听生命周期事件（忽略纯输出事件），按根会话以 100 ms 窗口合并推送，使短于 100 ms 的前台 `bash` 调用在完成即移除时不触发胶丸闪烁。输出读取调用非消费接口 `jobs.readAt(id, fromByte, caller)`，不推进模型的 `job_output` 游标；停止任务调用 `jobs.kill(id, caller, "cancelled by the user")`，与 DSH 原生人工停止语义一致，使所属 agent 仍能收到取消完成通知。
2. **服务端身份关联与代次围栏（`shared/background-jobs.ts`、`server/background-jobs.ts`、`server/provider.ts`、`index.server.ts`）**：`openSession` 从宿主传入的 `session.open.config.env` 读取 `PASEO_AGENT_ID` 与可选的 `PASEO_WORKSPACE_ID`，以每次会话打开分配的 `session.paseoId` 作为 `runtimeId` 登记到 `BackgroundJobsHub`。停止请求与输出订阅必须携带 `(agentId, runtimeId, jobId)` 并直达活动桥接，绕开 `session.lane` 以便回合进行中即可立即停止任务，同时阻止旧弹层或常驻面板的迟到请求误杀重载后新桥接上的同名任务。服务端按需轮询 `session.jobs.output`（仅当弹层展开某行输出或常驻日志面板选中可读任务时启动 250 ms 拉取并随 `session.jobs` 事件唤醒），在服务端拼装上限 32 KiB 的滚动尾部文本，客户端不依赖 Node `Buffer`。
3. **跨版本兼容与客户端交互（`client/background-jobs-model.ts`、`client/background-jobs-pill.tsx`、`client/background-jobs-popover.tsx`、`client/background-jobs-shared-ui.tsx`、`index.client.tsx`）**：`shared/background-jobs.ts` 使用兼容构造器生成 `PluginSubscriptionContract`，不在模块顶层求值调用 `@getpaseo/plugin` 的运行时 `defineSubscription`；服务端检查 `defineSubscription` 导出、客户端检查 `client.subscribe` 与 `client.addComposerPill`，在 Paseo 0.11 至 0.15 上跳过后台任务界面注册而不影响 Provider 与空闲回收检查。在 Paseo 0.16 及以上，客户端经 `dsh.jobs.summaries` 全局轻量订阅按 `(workspaceId, agentId)` 注册 `Terminal` 图标的 `Jobs` Composer Pill；更新时只变更 `label`、`visible`，不传 `behavior`，避免重建弹层或触发宿主自动关闭；最后一个运行中任务结束时，若用户正打开弹层查看结果，保持胶丸与弹层可见直到关闭。弹层外层自备内边距与限高 `ScrollView`，兼顾 Paseo 0.16 的宿主内边距容器、Paseo 0.20 的零边距裸画布以及移动端底部抽屉。
4. **空闲回收检查（`server/dsh/runtime-safety.ts`）**：同步检查阶段遍历全部活动 agent 调用 `jobs.list(agent.id)` 并补充检查 `jobs.list()`，同时按全进程 `jobs.events` 维护未结算任务集合以覆盖 agent 注销后的收尾窗口；调度检查优先调用全量无分页的 `schedule.catalog()`（仅允许明确的 `paused`、`ended` 与 DSH 0.2.1 遗留的 `inactive` 且无 `executionActive` 的条目），缺少 `catalog()` 时只接受旧版 `schedule.list()` 的数组返回；分页对象等其他形状无法确认，按有活动调度拒绝回收。完整规则见 [安全停止决策](../architecture/2026-10-31-paseo-idle-runtime-safety.md)。

## 考虑过的其他做法

1. **把 `paseo-plugin.json` 最低要求提升到 `>=0.16.0`**：可以直接顶层调用 `defineSubscription`，但会让 Paseo 0.11 至 0.15 用户无法安装本插件及获取 DSH 0.2.2 空闲回收修复，并破坏仓库内 Paseo 0.14 生命周期集成测试，违背 [最低版本规则](../process/2026-10-11-raise-version-floors-only-on-real-incompatibility.md)。
2. **改用 Paseo 0.20 的声明式 `addComposerPillItem` 或独立 `addAgentPanel`**：`addComposerPillItem` 仅 0.20 起提供，会丢弃 0.16 至 0.19 用户；独立面板需要额外维护分屏定位与关闭生命周期，在弹层内提供可折叠的 32 KiB 输出预览已足够完成查看与停止任务。（其中「不注册独立 `addAgentPanel`」这点已被 [后台任务右侧常驻日志面板](2026-12-08-paseo-background-jobs-panel.md) 取代——现已在 Paseo 0.16 及以上注册 `dsh-job` 常驻面板，0.19 及以上按 `beside` 布局打开，0.16 至 0.18 回退到右侧 Explorer 栏；弹层内折叠输出预览继续保留。）
3. **在弹层中一并管理 `ctx.schedule` 定时任务**：默认 profile 的 JSON 存储在多桥接进程间共用 `$DSH_HOME/storages/schedule.json` 且无跨进程写锁，单个会话桥接无法安全归属或并发改写全局定时任务，因此弹层仅管理 `ctx.jobs`，定时任务只保留在空闲回收的保守检查中。
4. **把后台任务读取与停止排入 Provider 的 `session.lane`**：前台回合运行期间 `session.lane` 处于占用状态，排队会导致用户无法在回合进行中实时停止卡住的命令。

## 后果

- Paseo 0.16 及以上的桌面端、Web 端与移动端用户在 DSH 运行后台任务或长耗时命令时，会在输入框上方看到实时计数的 `Jobs` 胶丸，点击后可查看耗时、状态、来源（主会话、子代理或共享）、实时滚动输出，并单独停止任务；停止后 DSH 仍向所属 agent 递送取消完成通知。
- Paseo 0.11 至 0.15 宿主不注册任务订阅与胶丸，原有对话、设置页、时间线卡片与空闲回收能力照常工作。
- DSH 0.2.2 及以上版本的空闲运行时回收可正确放行无活跃调度的空闲会话，同时拦截归属任意活动 agent 或无主的运行中任务。
- Paseo 将插件 RPC 与订阅归入 `daemon.manage` 权限；初始 `dsh.jobs.summaries` 订阅因权限被拒时客户端静默消费拒绝且不显示胶丸，已打开的弹层在 `dsh.jobs.agent`、`dsh.jobs.output` 或 `dsh.jobs.stop` 遇到权限或连接异常时明确展示错误与断流提示，不将其伪装为零个任务或仍在实时更新。
- 未来若 Paseo 上游在 `ProviderEvent` 与 `ProviderInput` 正式开放原生 `session.background_work` 协议，可按能力协商平滑迁移，不破坏现有桥接协议。

## 怎么验证的

通过 `npm run build`、四组 `typecheck`、全量单元测试（含 `runtime-safety.test.ts`、`service.test.ts`、`background-jobs.test.ts`、`background-jobs-client.test.ts`、`settings-wiring.test.ts`、`client-icons.test.ts`）、笔记与文档门禁以及双版本 npm 包检查（`verify:package` 与 `npm@12`）。隔离 Linux Docker 实测覆盖 Paseo 0.14.0 生命周期 E2E（真实 DSH 0.2.2-rc.5，29.6 s 通过）以及 Paseo 0.16.0 / 0.20.0 官方预编译 Web 渲染器交互实测（真实 DSH 0.2.2-rc.5、loopback 脚本模型与无头 Chromium）：主回合结束后后台 `bash` 任务在输入框上方显示 `1 job` 胶丸，桌面端（`1440×900`）弹层与窄屏移动端（`390×844`）底部抽屉均正确展示任务状态、实时耗时与非消费流式输出预览，点击 `Stop` 后状态转为 `Stopped`（`signal: SIGTERM; cancelled by the user`）、弹层保持打开供复核且 DSH 向会话投递取消通知（0 条控制台错误）；具体版本矩阵见 [兼容性说明](../../../../docs/compatibility.md)。
