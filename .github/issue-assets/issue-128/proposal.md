# Issue #128: 把 DSH 任务清单显示成 Paseo 原生任务胶丸与进度行

结论：模型在 DSH 中更新任务清单时，Paseo 会直接显示原生任务胶丸和进度行，不再显示原始 JSON 工具卡。做法是在 `server/timeline.ts` 的时间线转换器里把 DSH 的 `todo/write` 事件转换成 Paseo 原生 `todo` 条目，并隐藏正常的 `todo_write` 工具卡；工具参数校验失败时仍保留失败卡和原始输入。改动只在服务端，不改通信协议、客户端界面或 Paseo 最低支持版本。

Issue: https://github.com/Jecvay/paseo-dsh-direct/issues/128
PR: https://github.com/Jecvay/paseo-dsh-direct/pull/129
基线: `5a0f1ac27fa02c7f239a4273572cf005bf27ca9e`；目标分支: `main`。版本号待定：当前 `0.4.2` 候选 PR #127 仍在等待发布决定，本候选尚未写入版本号与 `CHANGELOG`，避免占用同一版本。

## 问题

DSH 在 `standard`、`ptc` 和 `cordis` 预设中默认挂载 `@deepseek-ai/dsh-tool-todo`。模型调用 `todo_write` 时，DSH 会向当前会话追加一份完整的任务清单事件 `todo/write`。0.4.1 插件没有读取并转换成 Paseo 原生任务条目（下称“投影”），因此：

- Paseo 0.16.0 起原生支持 `todo` 时间线条目，但插件没有提供数据，输入框上方没有 `X/Y tasks` 胶丸，时间线也没有任务进度行；
- 每次 `todo_write` 只显示为通用 `Todo write` 工具卡，内容是原始 JSON，让对话里多出无关内容。

这属于本项目的适配职责：插件负责把 DSH 事件映射到 Paseo 原生时间线；DSH 事件和工具参数已经通过既有桥接进入插件，不需要修改通信机制、协议帧、前后端边界或最低支持版本。规模判断：普通功能适配，按常规流程处理。

## 事实与依据

- **官方定义**：本地安装的 DSH 0.4.0-rc.1/0.4.0-rc.2 `@deepseek-ai/dsh-tool-todo` 规定任务条目包含 `content` 与 `status`（`pending` / `in_progress` / `completed`），`todo/write` 事件带完整 `todos` 数组；`standard`、`ptc`、`cordis` 默认允许多个任务同时处于进行中。插件校验去掉首尾空白后非空且不重复的内容，保留三种状态和并行的进行中任务。PTC `run_code` 内部调用 `todo_write` 时也向会话追加同一事件，没有顶层 `tool/call`。
- **Paseo 宿主**：`@getpaseo/plugin` 与 `@getpaseo/protocol` 的 `ProviderTimelineItem` 支持 `{ type: "todo", id, items: [{ id?, text, status?, completed, activeForm? }] }`，Paseo 0.16.0 与 0.21.2 都包含该定义。Paseo 只把最新一份清单显示在输入框上方；写入空清单会清空胶丸，但会直接覆盖上一张历史进度卡，而不是新增一条清空记录。
- **本仓现状**：实时事件和历史回放走同一个转换器；`history: "skip"` 时只处理不重放的状态，不会预填已显示清单，因此首次实时写入不会被历史记录吞掉；子代理各有独立转换器，只显示自己的清单；插件在收到持久事件前会先把缓冲的流式片段发给宿主。决策记录见 `.agents/notes/implemented/feature/2026-12-30-paseo-todo-list.md`。
- **本轮复核范围**：PR #129 已包含实现、单测与文档验证记录；本轮独立核对官方定义与 DSH 源码、复核全部改动和相关调用位置、复跑全部检查与自动化测试，并修复一处重试时复用调用编号导致旧卡片没有收尾的问题。本轮未重复网络社区调研，也未重跑 Docker 实测或 Playwright 界面验证。

## 实现

1. **显示任务清单**：收到合法的 `todo/write` 后发出 Paseo 原生 `todo` 条目（`{ type: "todo", id: "todo:<seq>", items }`），去掉首尾空白后的任务内容同时作为稳定 `id` 和显示文本。清单没变化不重复发送；无效清单直接忽略并保留上一份清单。开始或结束一轮对话都不会自动发出空数组，只有模型明确写入空清单才清空胶丸，避免覆盖历史进度卡。
2. **隐藏正常的 `todo_write` 工具卡**：只精确匹配 `todo_write`，不影响 `mcp__*__todo_write` 等 MCP 工具；在流式参数、助手消息、工具调用和成功结果各阶段只维护内部状态，不向 Paseo 发卡片。工具名还没确定时先暂存参数，新尝试开始或放弃时清掉旧参数，避免占位卡和两次调用的参数拼在一起。工具参数校验失败（`isError: true`）时仍发出失败卡并保留原始输入 `{ raw }`，失败卡使用带结果序号的一次性显示编号，避免同回合复用调用编号时被合并。
3. **中断、重试与隔离**：只从仍在运行的同一调用继承状态；没真正显示过的隐藏或匿名调用在回合结束或桥接故障时不会补发“幽灵”失败卡。历史压缩产生的替换结果按原结果序号核对，忽略对已结算 `todo_write` 的替换。新调用复用正在显示的旧卡片编号时，先把旧卡片标为失败再隐藏新调用，避免旧卡一直转圈。
4. **范围**：不改 `shared/bridge-protocol.ts`、客户端、`paseo-plugin.json` 的 `>=0.16.0` 下限、版本号或 `CHANGELOG`；文档与决策记录补充当前转换规则。Agent Teams 共享任务板（`team/task`、`team_task_*`）保持独立，不会混进单会话任务清单。

## 验证结果

- 当前候选提交执行：`npm run verify:generated`、`npm run typecheck`（4 个目标）、`npm test`（438 项：435 通过、0 失败、3 项因环境条件跳过）、`npm run verify:notes`、`npm run verify:docs`、`npm run verify:package` 全部通过。
- 新增单测覆盖：三种状态与稳定任务 ID、去重与无效清单、流式与持久阶段隐藏正常 `todo_write`、参数校验失败保留原始输入、工具名确定前的参数暂存与重试清理、跨步骤/同回合复用调用编号与旧卡片收尾、历史压缩替换、PTC 子调用、显式清空、跳过与重放历史、子代理隔离。
- 原 PR 记录（对应原提交 `3f575ebc567a164bc6fb9f2deb37b1f65ea4096e`，本轮未重跑）：隔离 Linux Docker 中真实 DSH 0.4.0-rc.1 与 Paseo 0.16.0/0.21.2 的端到端测试通过；Paseo 0.21.2 官方 Web 渲染器上的桌面与移动端 Playwright 检查通过，并保存修改前后截图。当前候选新增的调用编号复用修复未包含在这些早期实测中，只由回归单测覆盖。
- 尚未验证：本轮未重新运行 Docker 实测或 Playwright 界面验证；真实收费模型不在本次验证范围。合并与发布尚未进行，待维护者确认最终提交、版本和目标分支；发布后核对 CI、npm 包、tag 与安装包，再关闭 issue。

## 风险与回退

- 改动集中在 `server/timeline.ts` 与测试、文档，不涉及持久化格式或宿主版本升级；回退只需撤回候选分支或安装旧版本。
- 若模型长期不再调用 `todo_write`，Paseo 会继续显示上一份清单，直到模型显式写入空清单或新清单；这与 issue 的验收要求一致，避免每轮对话结束时覆盖历史卡片。
- 仅使用 Agent Teams 共享任务板的会话不会在原生任务胶丸中显示共享任务；该能力需另行设计。
