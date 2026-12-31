# 决策记录: 将 DSH 会话任务清单映射为 Paseo 原生任务列表

Status: implemented

## 问题

DeepSeek Harness（`dsh`）在 `standard`、`ptc` 和 `cordis` 预设中默认挂载 `@deepseek-ai/dsh-tool-todo`，模型调用 `todo_write` 时向当前会话追加整表快照事件 `todo/write`。此前插件未投影该事件，`todo_write` 在时间线里只显示为通用 `unknown` 工具卡（内容为原始 JSON），输入框上方也不会出现原生 `X/Y tasks` 胶丸和任务进度行。

## 决定

插件在 `server/timeline.ts` 的 `TimelineProjector` 中将 DSH 持久事件 `todo/write` 映射为 Paseo 原生 `timeline.item`（`type: "todo"`）。该路径复用既有的桥接转发、流式合并、历史回放与子会话隔离机制，不改动桥接协议、客户端代码或 `paseo >=0.16.0` 最低宿主版本：

1. **以 `todo/write` 持久事件为唯一清单来源**：只在收到合法的 `todo/write` 事件时发出 `{ type: "todo", id: "todo:<seq>", items }`。内层条目以去首尾空白后的 `content` 作为稳定 `id` 与 `text`，保留 `pending`、`in_progress`、`completed` 三态及并发 `in_progress`。连续两次顺序、内容与状态完全一致的快照跳过重发；缺失 `todos` 数组、空内容、重复内容或非法状态的快照静默忽略并保留上一份清单。该路径同时覆盖标准工具调用与 PTC `run_code` 内部子调用。
2. **隐藏正常 `todo_write` 工具卡，保留顶层真实错误**：精确匹配工具名 `todo_write`，在流式 delta、`assistant/message`、`tool/call` 和成功 `tool/result` 阶段只维护内部调用记录，不向 Paseo 发卡。尚无非空名称的流式 `tool-call-delta`（及无名工具块）先缓冲参数，不提前发占位卡；尝试失败或新尝试开始时清空未结算缓冲，且只从仍在运行的同 ID 调用继承状态。未发出过的调用在 `turn/end` 或桥接故障时不补造幽灵失败卡；顶层 `todo_write` 的 `tool/result` 报错（`isError: true`）时发出失败卡并保留 `{ raw }` 包装，避免 Paseo 前端兜底解析器误把被拒入参解析成有效清单（PTC 子调用错误沿用 `run_code` 展示）。同时按已结算的原始结果序号忽略压缩裁剪器追加的 `surfaceOp.op === "replace"` 替换结果，防止跨回合或复用 `callId` 时重复或错发失败卡。
3. **跨回合保留与显式清空**：不在 `turn/start` 或 `turn/end` 自动发送空数组，保留最近一次清单直至模型写入新清单；模型显式调用 `todo_write({ todos: [] })` 时照实发出 `items: []` 清空任务胶丸。`seed()` 不预填已发送清单基线，避免 `history: "skip"` 路径中未向宿主展示过的历史吞掉首次实时写入。
4. **保持子会话隔离与 Agent Teams 独立**：子代理会话各自拥有独立 `TimelineProjector` 且已过滤 `fork` 继承前缀，其 `todo/write` 仅投影到子代理面板时间线，不污染根会话计数。Agent Teams 共享任务板（`team/task` 与 `team_task_*` 工具）维持独立语义与原有工具卡。

## 考虑过的其他做法

1. **把 Agent Teams 的 `team/task` 与 `todo/write` 一起折叠进 Paseo `type: "todo"`**：DSH 开启 Agent Teams 时并不停用 `todo_write`，根会话可以同时使用个人清单与共享任务板，而 Paseo 在 Daemon 转换时会剥离外层 `todo.id`，每个会话仅有一份 `agentTasks` 槽位与一条 `todo_list` 差分链。混投会导致两套任务互相覆盖、计数来回跳变，且丢失负责人、依赖阻塞与写范围信息。
2. **在 `turn/start` 自动发送 `items: []` 以跟随 DSH 原生 `todos` 投影重置**：Paseo 前端在收到空数组时不会新建清空条目，而是原地覆写上一张历史 `TodoListCard` 的 `items` 为空数组，破坏历史进度行展开内容。保留最近清单并仅在显式 `todos: []` 时清空与 Paseo 其他内置 Provider 行为一致。
3. **从 `tool/call` 的 `todo_write` 入参投影任务列表**：流式参数不完整，被 DSH 拒绝的非法调用也会落 `tool/call` 但不落 `todo/write`，且 PTC `run_code` 子调用没有顶层 `todo_write` `tool/call`。直接投影持久事件 `todo/write` 可一次规避这三类偏差。

## 后果

- Paseo 桌面端、Web 端与移动端用户在 DSH 调用 `todo_write`（含 PTC 预设）时，输入框上方会实时显示 `X/Y tasks` 胶丸与任务清单弹层，时间线呈现原生任务进度行，不再堆叠原始 `todo_write` JSON 工具卡。顶层 `todo_write` 参数校验失败时仍可见清晰错误卡；PTC 内部子调用错误沿用 `run_code` 展示。
- 新回合若未再次写入清单，Paseo 会继续显示上一回合的最后清单，直到模型写入新清单或显式传空数组清空。
- 仅使用 Agent Teams 共享任务板而不调用 `todo_write` 的会话不会在原生 `tasks` 胶丸中展示共享任务；该需求如需支持，需另行评估独立展示形态。

## 怎么验证的

1. **本地门禁与单测**：
   - `npm run verify:generated`、`npm run typecheck`（`shared` / `server` / `client` / `scripts`）、`npm run verify:notes`（36 篇活跃笔记、2 篇归档）、`npm run verify:docs`（57 篇文档、95 处引用）、`npm run verify:package` 与 `npx --yes npm@12 run verify:package` 全部通过。
   - `npm test` 438 项测试中 435 项通过、0 项失败、3 项 E2E 条件跳过；新增测试覆盖 `todo/write` 三态投影与去重、非法快照忽略、流式与定稿阶段隐藏正常 `todo_write`、匿名流式增量缓冲与重试清理、跨步骤复用 `callId` 隔离（含已展示卡片被隐藏的 `todo_write` 复用时结算为失败）、压缩裁剪 `surfaceOp.op === "replace"` 精确去重、顶层失败保留 `{ raw }` 包装、PTC `run_code` 子调用、显式清空、`history: "skip"` / `"replay"`、流式合并排空以及子代理与 `subagent_fork` 隔离。
2. **四路 `code-simplify` 与 Codex 交叉审查**：
   - 四路独立只读 `code-simplify` 审查收敛了匿名参数缓冲与工具卡构造，消除了匿名转命名延迟详情残留和终止状态泄漏，并拆分完善了单测与中英文文档表述。
   - Codex 交叉审查（第 3、4 轮只读复审）复现并协助修复了 7 处状态与身份隔离缺陷：跨步骤复用 `callId` 导致的幽灵失败卡与旧状态继承、同回合失败重试导致的无名与具名流式参数串接、正向与反向复用 `callId` 后的裁剪替换错配、匿名直达结果继承已结算 `todo_write`，以及同回合复用 ID 时 Paseo 前端按 `(turnId, callId)` 合并失败卡（现为一次性顶层 `todo_write` 失败卡附带结果 `seq` 展示 ID）。
3. **隔离 Linux Docker 真实宿主与界面验证**（`dsh@0.4.0-rc.1` + 回环脚本模型，零真实凭证）：
   - `PASEO_HOST_E2E=1` 执行 `scripts/paseo-host.e2e.test.ts` 通过 Paseo `0.16.0`（27.8 s）与 Paseo `0.21.2`（22.7 s）双版本回归。
   - 基于 Paseo `0.21.2` 官方 Web 渲染器（`app-dist`）与 Playwright Chromium 对比 `v0.4.1` 基线与当前分支。基线版本仅展示原始 `Todo write` JSON 工具卡，输入框上方无任务胶丸；当前分支展示时间线原生进度行（`Created 4 tasks`、`Completed`、`Started`）与输入框上方 `2/4 tasks` 胶丸，桌面端清单弹层与 `390×844` 移动端底部抽屉均正常渲染且无原始 `Todo write` 工具卡。非法重复入参会保留 `Todo write` 失败卡而不覆盖原有 `2/4 tasks` 清单，显式写入 `todos: []` 后胶丸清空；全程 0 `pageerror`、0 `console.error`。
