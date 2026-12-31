# Issue #130: 让长耗时斜杠命令不再提前超时，并在命令执行期间保持可取消

结论：给 `session.command` 独立的 30 分钟请求时限；命令启动 2 秒后仍未返回时，先把它上报为活动回合，让 Paseo 的发送请求正常结束，命令完成、失败或取消时恰好结算一次并刷新命令列表。这样 `/compact` 等长命令可以跑完，期间用户仍能停止，短命令保持原样。

Issue: https://github.com/Jecvay/paseo-dsh-direct/issues/130
基线: `5a0f1ac27fa02c7f239a4273572cf005bf27ca9e`；目标线: `main`（候选拟发 0.4.2，当前 `0.4.1`）。

## 问题

报告者在插件 0.4.1、Paseo 0.23.2、DSH 0.4.0-rc.2、本机 OpenAI 兼容模型上对一个约 39 万条历史、约 66.6 万 token 的会话执行 `/compact`。DSH 需要等压缩完成才回复命令，实测耗时 154.4 秒；插件 `runCommand()` 调 `session.command` 时没有传超时，继承桥接默认的 30 秒，于是 30 秒就报 `DSH bridge request timed out: session.command`。即使把桥接时限拉长，Paseo 自己的发送请求也会在 150 秒（Paseo 0.21/0.23 客户端）或 120 秒（0.21/0.23 Daemon 的 run-start 等待）先结束，所以必须让发送请求在命令完成前得到“活动回合”确认。

本项目负责把 DSH 原生命令适配成 Paseo 的提示、回合和终态：桥接请求时限、何时发出 `session.prompt_result`、何时开始和结束回合都由 `server/` 决定。DSH 的 `/compact` 在维护任务里运行、不产生模型回合，这本身不是 DSH 缺陷；插件需要接受这种长命令语义。

范围：只改插件的命令分发与回合结算，不改 DSH/Paseo、不改桥接协议或帧格式、不引入新依赖、不提高最低支持版本。规模判断：普通修复，不加 `wait-human`，不需要长期决定记录；方案留在本文件。

### 三路证据（访问日期 2026-12-31）

- **官方（Paseo 0.23.2 / 0.21.2 / 0.16.0 与 DSH 0.4.0-rc.2）**：
  - Paseo Provider 契约：`send()` 接收输入后异步发事件；协议时限由 Provider 自己负责；每个 `clientMessageId` 恰好一个 `session.prompt_result`；`prompt_result {type:"turn", turnId}` 后必须有恰好一个同 `turnId` 的 `session.turn` 终态（`completed`/`failed`/`canceled`）；命令既可以像普通回合那样返回 `turn`，也可以只完成副作用返回 `completed`。固定源码见 [providers.md](https://github.com/getpaseo/paseo/blob/c5fe6c9d1b3555a069217630cb24a47bd1f29877/public-docs/plugins/providers.md#L279-L312)、[provider.ts](https://github.com/getpaseo/paseo/blob/c5fe6c9d1b3555a069217630cb24a47bd1f29877/packages/plugin/src/server/provider.ts#L878-L898) 与 [Muse `/compact`](https://github.com/getpaseo/paseo/blob/c5fe6c9d1b3555a069217630cb24a47bd1f29877/plugins/muse-provider/server/commands.ts#L38-L47)。
  - Paseo 0.23.2 安装包与源码：`ProviderRuntimeSession.prompt()` 一直等到对应 `prompt_result`；`result.type:"turn"` 会把 `turnId` 记入 `activeTurnIds`，任意非 `started` 的 `session.turn` 才按 `turnId` 删除；收到 `prompt_result {type:"turn"}` 后不再有宿主发送时限。发送侧客户端等待 150 秒；Daemon 等待 run start 在 0.21/0.23 是 120 秒、在 0.16 是 60 秒；0.16 客户端发送默认 60 秒。三者都远大于 2 秒提前确认窗口。中断后 Paseo 只再等约 2 秒让回合结算，因此取消必须由插件直接结算，不能等长命令 RPC 自己返回。
  - DSH 0.4.0-rc.2 安装包：`commands.execute()` 先追加 `command/run`，再调用处理器，结算后追加 `command/done`；两者都是日志事件，不包在回合里。`/compact` 经 `agent.runMaintenance()` 执行，公开状态始终保持 `idle`，不会产生 `turn/start`、`turn/end` 或 `running` 状态；成功时依次有 `compaction/start`、`compaction/summary`、`compaction/end`、`command/done`，RPC 返回 `{kind:"success", running:false}`，预期失败返回 `{kind:"error", text}`。`session.cancel` 会中止命令的 `AbortSignal`；`commands.execute()` 的 `withAbort` 会在中止时立即拒绝，即使处理器忽略信号。桥接请求超时只丢弃插件的等待，不会取消 DSH 命令。
- **社区**：
  - [Paseo #7920](https://github.com/getpaseo/paseo/issues/7920) / [PR #7921](https://github.com/getpaseo/paseo/pull/7921)：ACP 适配器过早结束 `/compact` 回合导致后续消息取消压缩；改成保持压缩回合打开。经验：终止跟踪必须绑定具体命令回合，不能留下永远活动的回合或影响下一个正常回合。
  - [Paseo PR #11152](https://github.com/getpaseo/paseo/pull/11152) 与 [PR #9774](https://github.com/getpaseo/paseo/pull/9774)：取消必须恰好结算一次，迟到的响应/拒绝不能与取消竞争出第二个终态；不要复用已结束的回合 ID，否则会出现幽灵活动回合。本仓 `dsh-command-${clientMessageId}` 由 Paseo 每次发送生成的新 `clientMessageId` 决定，继续使用同一 ID 贯穿确认与终态，保证只发一次。
  - [ACP issue #2285](https://github.com/agentclientprotocol/agent-client-protocol/issues/2285)：提前确认后，后续失败必须通过回合终态报告，不能再修改原提示结果；对应本项目提前确认后不能再发第二个 `prompt_result`。
  - [Codex #61052](https://github.com/openai/codex/issues/61052) 与 [OpenCode #53914](https://github.com/anomalyco/opencode/issues/53914)：提前确认需要稳定关联 ID，且“命令 RPC 返回”不等于“命令唤起的回合结束”。本仓用真实 DSH 回合信号（`turn/start`、`running` 状态、`turn/end`）继续判断是否真的产生了模型回合。
  - [Paseo #12316](https://github.com/getpaseo/paseo/issues/12316) 等记录说明宿主有硬编码的 30 秒插件 RPC 时限；沿用 issue #81 的“按方法单独放宽度量”做法，不全局放大默认超时。
- **本项目**：
  - issue #81 已用 `DshBridge.request(method, params, timeoutMs)` 给 `session.list` 单独的 `LIST_SESSIONS_TIMEOUT_MS = 120_000`，保留默认 30 秒；本次沿用同一模式。当前 `runCommand()` 在 `server/provider.ts:1085-1114` 调用 `session.command` 时没有传超时，继承 `server/bridge-client.ts:52` 的 30 秒。
  - issue #101 引入的 `Dispatch`、`dispatch.deferred`、`turnMeasurement`、`acceptTurn`、`finishTurn` 负责“终态在 RPC 返回前到达就先存起来、只结算一次”和回合指标：完成回合计 `Turns` 与 footer 指标，失败/取消不计。`docs/server-architecture.md:160-162` 写明每回合恰好一个终态、斜杠命令当前行为以及指标计时规则。
  - issue #108/PR #109 已确认宿主 30 秒外层 RPC 时限和“超时不取消底层任务”的语义；issue #116/PR #117 要求关闭/故障时每个活动回合恰好结算一次并清理桥接。历史上没有专门处理 `/compact` 或 `session.command` 超时的 issue/PR。
  - 冲突裁决一：DSH 明确 `/compact` 不消耗模型回合，且 `Turns` 在恢复会话时按原生 `turn/end` 重新计数。若把提前确认产生的合成命令回合计入 `Turns`，同一会话重开后数字会回退。因此只有“命令确实唤起了 DSH 回合”才走原 `finishTurn()` 与指标；没有 DSH 回合的合成命令回合只发终态，不增加 `Turns`，不带 footer 指标。
  - 冲突裁决二：DSH 把 `/compact` 的预期失败作为正常 RPC 结果 `{kind:"error", text}` 返回，并已发出 `command/done` 错误通知；提前确认后的这种结果仍按回合完成结算（错误由已有通知展示），避免同一错误显示两次。只有 RPC 拒绝、超时和用户取消才分别结算为失败或取消。
  - 冲突裁决三：真实 DSH 回合时间必须来自 DSH `turn/start`/`turn/end`，不能被 2 秒确认时间污染。提前确认本身不启动计时；若之后出现真实 `turn/start`，再按该事件时间建立计时并走正常 `finishTurn()`。

## 提案

### 术语

- **宽限窗口**：命令 RPC 发出后的 2 秒（`COMMAND_ACK_GRACE_MS`），用于让普通短命令走原有路径。
- **提前确认（ack）**：宽限窗口到期命令仍未返回时，向 Paseo 发出 `prompt_result {type:"turn"}` 和 `session.turn started`，让发送请求结束；此后不再发第二个 `prompt_result`。
- **合成命令回合**：提前确认产生、但没有观察到任何真实 DSH 回合信号（`turn/start`、`turn/end` 或 `running` 状态）的回合；它只存在于 Paseo 的活动状态里，用来表示命令仍在执行。
- **真实 DSH 回合**：提前确认前后收到 `turn/start`、`turn/end` 或 `running` 状态的回合；它沿用现有 DSH 回合逻辑与指标。

### 改什么，数据如何流动

1. **独立命令时限与超时识别**（`server/bridge-client.ts`）：
   - 新增 `SESSION_COMMAND_TIMEOUT_MS = 30 * 60_000`，与 `DEFAULT_REQUEST_TIMEOUT_MS`、`LIST_SESSIONS_TIMEOUT_MS` 并列；仅 `runCommand()` 的 `session.command` 请求使用它。`setPlanMode()` 是会话打开时的快速 `/plan` 开关，保留默认 30 秒时限。
   - 请求超时改为抛出 `BridgeRequestTimeoutError`（错误文本保持 `DSH bridge request timed out: <method>` 不变），让 Provider 能可靠区分命令超过 30 分钟和其他桥接失败。超时后由 Provider 用独立的短时限（`COMMAND_CANCEL_TIMEOUT_MS = 5_000`）尽力发一次 `session.cancel`；失败忽略，不阻塞失败回合结算。
2. **命令分发的状态与归属**（`server/provider.ts`）：
   - `Dispatch` 区分普通提示与命令两种变体；命令变体携带 `commandTurnId`（`dsh-command-<clientMessageId>`）、`acknowledged`、`observedTurn`（收到过真实 DSH `turn/start`、`turn/end` 或 `running` 状态）与 `ackTimer`。`beginDispatch()` 清空 `cancelRequested`，避免上一次取消遗留到下一次输入；`releaseDispatch()` 清计时器，只有仍持有 `session.dispatch` 时才释放它，并仅在没有活动回合时清 `turnMeasurement` 与 `cancelRequested`。
   - `runCommand()` 启动 `session.command` 请求（30 分钟时限）并立即挂好成功/失败处理器（避免计时器先赢后出现未处理拒绝），再与 2 秒计时器竞速。**前台路径只负责宽限前结束的情况**；**提前确认后由后台 watcher 接管清理与结算**，前台 `runCommand()` 直接返回以释放 `session.lane`。
   - 判断合成回合的辅助条件：`dispatch.kind === "command" && dispatch.acknowledged && !dispatch.observedTurn && session.activeTurnId === dispatch.commandTurnId`。
   - `acceptTurn()`/`startTurn()` 增加可选“是否启动计时”和“是否保留取消标记”参数：普通提示和宽限前结束的命令保持启动计时；提前确认传 `measure: false`，让之后的真实 `turn/start` 能按 DSH 事件时间建立计时；若提前确认时取消请求仍在途，保留 `cancelRequested`，由取消结果或命令结果结算。宽限前已收到 `dispatch.deferred` 的提前确认仍先发 `started` 再用已有终态结算（该终态来自真实 DSH 回合，仍走 `finishTurn()`）。
   - 事件路由：
     - `turn/start`：若存在命令 dispatch，标记 `observedTurn = true`；若尚无 `turnMeasurement`，按事件时间建立计时；仅当当前没有活动回合，且没有 dispatch 或该 dispatch 已提前确认时，才启动 DSH 自主回合（避免吞掉命令唤起的后续回合）。
     - `turn/end`：命令 dispatch 同时标记 `observedTurn = true`；只有“没有活动回合且存在未提前确认的 dispatch”才写入 `dispatch.deferred`；否则走 `finishTurn()`（真实 DSH 回合，正常计指标和 `Turns`）。
     - `session.status` 的 `running`：标记 `sawRunning`，命令 dispatch 同时标记 `observedTurn = true`（只有 `turn/start` 会按事件时间建立计时；仅有 `running` 状态的真实回合仍会增加 `Turns`，但可能没有 footer 计时）；`idle` 时若仍是“没有观察到真实回合的合成命令回合”，忽略这次状态（`/compact` 维护任务保持 `idle`，不能据此提前结束）；否则沿用现有 `finishTurn()` 或为未确认 dispatch 记录终态。
     - `session.interrupt`：设置 `cancelRequested` 并发送 `session.cancel`。取消成功后，如果当前是没有观察到真实回合的合成命令回合，立即 `finishCommandTurn(canceled)` 并释放该命令 dispatch，满足 Paseo 约 2 秒的中断结算等待，下一条提示不用等迟到的命令 RPC；真实 DSH 回合仍等它的 `turn/end`/`idle` 结算。取消 RPC 失败时清掉本次 `cancelRequested` 并沿用现有请求失败路径，不伪报已停止；此时若命令仍在运行且已过宽限窗口，活动回合继续有效，等命令结果结算。
     - 取消状态在 `beginDispatch()`/`releaseDispatch()`/终态结算时清理；取消在宽限前完成并使命令 RPC 失败时维持原 `prompt_result failed` 路径；若宽限到期时取消请求仍在途，仍先确认活动回合，随后按取消成功或失败的结果结算。
3. **结算规则（后台 watcher）**：
   - RPC 最终返回或拒绝后先清理计时器并释放本次 `dispatch`；若会话已关闭，或该回合已被 DSH 事件结算（`activeTurnId` 不是本次命令回合），只做清理，不再发事件。
   - 仍在本次合成命令回合上：
     - RPC 拒绝：超时先按 `COMMAND_CANCEL_TIMEOUT_MS` 尽力发 `session.cancel`。若已观察到真实 DSH 回合（`dispatch.observedTurn`），不立即覆盖回合，等 `turn/end`/`idle` 走 `finishTurn()`；否则按 `cancelRequested` 结算合成回合为 `canceled` 或 `failed`（带错误信息），并刷新命令列表。
     - RPC 返回且 `result.running`、`dispatch.sawRunning` 或 `dispatch.observedTurn` 为真：说明命令唤起了真实 DSH 回合，保持回合打开，交给后续 `turn/end`/`idle` 走 `finishTurn()`；本次 RPC 结果只清理 dispatch。
     - 否则是不产生回合的命令（如 `/compact`）：按 `cancelRequested` 结算为 `canceled`，否则 `completed`（包含 `result.kind:"error"` 的预期失败）。之后刷新命令列表。
   - 新增 `finishCommandTurn()`：只发 `session.turn` 终态、清 `activeTurnId`/`cancelRequested`/`turnMeasurement` 并触发一次命令列表刷新；不增加 `turnsCompleted`、不发 footer/会话指标。真实 DSH 回合继续用 `finishTurn()`。
   - 命令已提前确认、其 RPC 尚未结束且尚未观察到真实 DSH 回合时，Paseo 可能发来 `steer`：`promptSession()` 的 steer 路径直接以 `prompt_result failed` 拒绝（提示等待命令结束），不向空闲的 DSH agent 发 `session.steer`。
   - 会话关闭/桥接故障：关闭或故障发生在提前确认前时，待定请求被拒绝，前台仍发出唯一一次 `prompt_result failed`，不产生回合；发生在提前确认后时，由现有 `closeSession()`/`failSession()` 发出唯一的 `canceled`/`failed` 终态，后台 watcher 只清理，不再发事件。两处都清除提前确认计时器，避免关闭后再冒出回合。

### 命令时序对照表

| 时刻 / 事件 | `prompt_result` | `session.turn` | dispatch / lane | 计时与指标 |
|---|---|---|---|---|
| 命令开始 | 无 | 无 | 记录 dispatch，阻塞新输入；lane 被占用 | 2 秒宽限计时开始 |
| 宽限内 RPC 成功且未唤醒回合 | `completed`（含 `kind:"error"`） | 无 | 清 dispatch，释放 lane，刷新命令列表 | 无回合指标 |
| 宽限内 RPC 成功且 `running`/`sawRunning` | `turn` | `started`，之后由 DSH 事件结束 | 清 dispatch，释放 lane | 沿用现有 DSH 回合计时 |
| 宽限内 RPC 拒绝 | `failed` | 无 | 清 dispatch，释放 lane | 无；超时则尽力取消命令 |
| 2 秒到期，仍在运行且无活动回合（含取消请求在途） | `turn`（只一次） | `started`（不启动计时；在途取消保留标记） | 保留 dispatch 与活动回合，释放 lane | 等待真实事件、取消结果或 RPC 结算 |
| 提前确认后出现 `turn/start`/`turn/end`/`running` | 无第二个结果 | 同一 `turnId` 继续 | 标记真实回合，dispatch 在 RPC 返回时清理（若尚未返回） | 由 `turn/start` 时间建立计时，后续 `finishTurn()` 计 `Turns` |
| 提前确认后 RPC 成功且无真实回合 | 无第二个结果 | 一次 `completed`/`canceled`（合成） | 清 dispatch | 不加 `Turns`、无 footer 指标；刷新命令列表 |
| 提前确认后 RPC 拒绝且无真实回合 | 无第二个结果 | 一次 `failed`/`canceled`（合成） | 清 dispatch | 超时先尽力取消 DSH 命令；刷新命令列表 |
| 提前确认后已观察到真实回合、RPC 又拒绝 | 无第二个结果 | 不覆盖，等 `turn/end`/`idle` 结算 | 清 dispatch，保留活动回合 | 真实回合按 DSH 事件结算；超时仍尽力取消 DSH 命令 |
| 提前确认后 DSH 真实回合先结束 | 无第二个结果 | 由 `finishTurn()` 结束一次 | dispatch 保留到迟到 RPC 返回再清；迟到 RPC 不再发终态 | 按真实 DSH 回合计指标 |
| 提前确认后用户停止 | 无第二个结果 | 合成回合立即 `canceled`；真实回合等 DSH 结束为 `canceled` | 合成回合立即释放 dispatch（下一条提示可进入）；真实回合由 RPC 结束清理 | 无指标；刷新命令列表 |
| 提前确认前/后关闭或故障 | 确认前发一次 `failed` 或连接关闭；确认后无新结果 | 确认后由关闭/故障发一次 `canceled`/`failed` | 计时器同步清除；dispatch 由迟到回调释放且只清理 | 无指标 |

### 施工顺序

1. 在 `server/bridge-client.ts` 增加 `SESSION_COMMAND_TIMEOUT_MS`、`BridgeRequestTimeoutError`，保持原有错误文本。
2. 改 `server/provider.ts` 的 `Dispatch`、`runCommand`、事件路由、`finishCommandTurn`、清理与取消结算，落实上表；`setPlanMode` 保持默认时限。
3. 更新 `server/provider.test.ts`（假桥闸门/结果/失败/可变的命令表与 mock timers）覆盖上表与边界，不改无关回归。
4. 更新 `docs/server-architecture.md`、版本号、`CHANGELOG.md`，运行 `npm run build` 与全部门禁。
5. 做四路 simplify、独立 code review、隔离真实 DSH/Paseo 验证，修订后补 SVG 图解、PR 和总结评论，向本人请求合并与发布批准。

### 文档

`docs/server-architecture.md` 更新为当前事实：`session.command` 有 30 分钟独立时限；2 秒宽限后仍未结束则上报为活动回合，期间可停止，完成/失败/取消后恰好结算并刷新命令列表；命令唤起的真实 DSH 回合仍按 DSH 回合计时与 `Turns`，已观察到真实回合后命令 RPC 失败也不覆盖其终态；不产生 DSH 回合的合成命令回合不进入回合指标，RPC 返回 `kind:"error"` 时按完成结算并由 `command/done` 通知展示错误；提前确认且尚无真实 DSH 回合时拒绝 steer；停止合成回合立即结算为取消；宽限内取消请求在途时也先确认回合，取消失败则按命令结果结算；超时只尽力取消 DSH 命令并按是否已请求停止结算为取消或失败。

### 落地与验证结果

- 实现已按提案落地；四路 simplify 以候选提交 `f5dfce2` 为对象，按代码结构、测试、文档、边界回归四个角度审查并在 `ab850bc`、`38d1ca9` 及后续提交中落实：显式区分提示/命令 dispatch、补齐同步抛错和取消失败清理、取消合成回合时立即释放 dispatch、连接关闭清理计时器、真实回合信号优先于命令 RPC 失败、合并真实/合成回合终态公共逻辑，并补齐对应测试与文档。独立 code review 未发现阻断问题，提出的两个生命周期边角（宽限内取消请求在途时取消失败、真实回合出现后命令 RPC 拒绝）已修复并补充测试。
- 验证结果：`npm run build`、`npm run typecheck`、`npm test`（441 项：438 通过，3 项需环境变量跳过）、`npm run verify:generated`、`npm run verify:notes`、`npm run verify:docs`、`npm run verify:package`、`git diff --check` 均通过。
- 真实环境：隔离临时 home/profile 下的 dsh 0.4.0-rc.2 子代理设置 E2E 通过；Paseo 0.16.0、0.21.2、0.22.4 各自与真实 dsh 0.4.0-rc.2 的隔离宿主 E2E 通过；Paseo 0.21.2 与 dsh 0.4.0-rc.2 的计划审核 E2E 通过。另用同一宿主脚本在临时允许 Paseo 0.23.2 的条件下运行通过（仓库测试允许列表未改）。
- 未验证：报告者本机 OpenAI 兼容模型与 154 秒长压缩、真实桌面/手机界面、真实 30 分钟超时（只有模拟计时器单测）、Paseo 0.23.2 未纳入仓库正式宿主测试矩阵。

### 兼容与回退

- 不新增协议字段、不改桥接帧格式、不改 `client/`/`shared/`、不提高 Paseo 最低版本（仍 `>=0.16.0`）或 DSH 线；提前确认只使用 0.16 起就有的 `prompt_result {type:"turn"}` 与 `session.turn` 事件。2 秒窗口远小于 0.16 的 60 秒和 0.21/0.23 的 120/150 秒上限。
- 命令结果、错误通知和真实 DSH 回合的指标与恢复计数保持现状；只有不产生 DSH 回合的长命令会多出一个合成活动回合（终态后不留在 `Turns`/指标里）。
- 回退只需撤回候选分支或继续使用 0.4.1；没有持久化数据格式变化，不改用户 DSH profile 或本机正在用的插件。

## 考虑过的其他做法

- **只把 `session.command` 时限调长**：30 秒错误消失，但 Paseo 0.16 在 60 秒、0.21/0.23 在 120/150 秒仍会先结束发送请求，长压缩仍失败。不采用。
- **收到命令立刻确认回合（不设 2 秒宽限）**：所有短命令都会变成一条活动回合，改变普通 `/plan`、`/permission` 等命令的界面与指标。不采用。
- **全局提高桥接默认请求时限**：会让所有 RPC 都等 30 分钟，掩盖其他真实故障；沿用 #81 的按方法时限。不采用。
- **把合成命令回合完全按普通 DSH 回合计数和计指标**：恢复会话后 `Turns` 按原生 `turn/end` 重新计算，会把 `/compact` 多算的一次抹掉；且 DSH 明确命令不消耗模型回合。不采用。
- **RPC 返回 `{kind:"error"}` 时结算为失败回合**：DSH 预期失败已经有 `command/done` 错误通知，再发失败回合会重复展示同一错误，并与短命令（返回错误结果仍按完成）不一致。不采用。
- **依赖 `command/done` 通知而不是 RPC 结果结算**：`command/done` 不携带 `running` 信息，也覆盖不了桥接超时、传输失败或迟到事件；以 RPC 结果为主，DSH 回合事件处理真正唤醒的回合。不采用。
- **继续让 `runCommand()` 占用 session lane 直到命令结束**：长命令期间 steer、配置和新提示的拒绝都要排队等 154 秒，Paseo 侧请求会超时；确认后释放 lane，由 dispatch/activeTurnId 继续拒绝并发输入。不采用。

## 怎么算做完

- 单测覆盖：`session.command` 只由 `runCommand` 使用 30 分钟时限而 `setPlanMode` 保持默认；真实桥接的超时请求以 `BridgeRequestTimeoutError` 拒绝且桥接仍可用；纯命令在 RPC 同步抛错时释放 dispatch 且后续提示可用；短命令保持 `completed`/无回合；2 秒提前确认只发一次 `turn` 与 `started`，RPC 完成后只发一次 `completed`/`canceled`、刷新命令列表、不增加 `Turns` 且无 footer 指标，发布后 lane 可继续接收普通提示；合成回合中 `session.status idle` 不会提前结束回合；`command/done` 先于 RPC 到达不会提前结束合成回合；`kind:"error"` 结果在确认后按完成结算；确认前失败仍为 `prompt_result failed` 且无回合；确认后失败/超时只发一次 `failed`，超时尽力发一次带 5 秒上限的 `session.cancel`，即使取消请求失败也正常结算；确认后取消立即结算一次 `canceled` 并释放 dispatch，下一条提示可立即进入，迟到 RPC 不改状态；取消发生在宽限前时计时器不再启动回合，且连续两条命令不会被遗留取消状态影响；取消 RPC 失败时回合保持活动并可正常完成；取消请求在宽限后方失败时仍已确认活动回合并可正常完成；提前确认期间 steer 被拒绝、新提示被拒绝、`session.interrupt` 可立即调用、`session.can_stop_runtime` 返回 false；命令唤起的真实回合在宽限前、宽限后、`turn/end` 早于 RPC 返回三种时序下都只有一个 `started` 与一个终态，其中宽限后与 `turn/end` 早于 RPC 返回两种时序断言 footer 的 Elapsed 从 DSH `turn/start` 时间起算（宽限后同时断言会话 `Turns` 为 1）；已观察到真实回合后命令 RPC 拒绝不会覆盖真实终态；关闭/故障发生在确认前和确认后都只有一个应有终态、计时器清理、无未处理拒绝和迟到事件。
- `npm run build`、`npm run typecheck`、`npm test`、`npm run verify:generated`、`npm run verify:notes`、`npm run verify:docs`、`npm run verify:package` 通过；`git diff --check` 干净。
- 在隔离临时 home/profile 用真实 dsh 0.4.0-rc.2 验证命令路径与关闭清理；在已安装的 Paseo 0.16.0、0.21.2、0.22.4 宿主隔离 E2E 中确认不回归（Paseo 0.23.2 若一并验证则记录版本与结果，未覆盖的版本如实列为未验证）。真实报告者的本机模型、154 秒压缩和移动端界面无法在本机复现，明确记录为未验证。
- 四路 simplify 与独立 code review 完成并处理阻断问题；SVG 图解与 PR 纳入最终提交；issue 评论仅面向报告者说明修复与版本；向本人请示合并与发布并取得对当前完整 HEAD 的明确批准后，才合并并核验 Actions/npm/dist-tag/tag/tarball。

## 风险

- 30 分钟上限仍很宽；超时后只尽力发 `session.cancel`，若 DSH 未能及时清理，下一次命令可能短暂收到 `A DSH command is already running`；文档如实描述，不把它说成一定清理完成。
- 取消依赖 DSH 立即拒绝被中止的命令（其 `withAbort` 源码已确认）；若真实 DSH 的取消路径比预期慢，合成回合会先按取消结算，但 DSH 侧清理仍可能稍后完成。
- 真实报告者的本机 OpenAI 兼容模型、39 万条历史会话和 154 秒压缩无法在本机复现；本机以受控单测和隔离宿主/真实 DSH 能覆盖的范围为准，不声称复现了该时长。
- 取消发生在宽限前时沿用原有失败提示，不合成回合；提前确认后的 `kind:"error"` 预期失败按回合完成处理，错误只由 `command/done` 通知展示。这些都是有意的行为选择。
- 交付注记：PR #127（issue #126）当前也拟发 0.4.2；两个候选不会同时原样合入，后合并的一方需按当时 `main` 调整版本并重新确认。
