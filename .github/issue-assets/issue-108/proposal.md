# Issue #108: 让启动超时失败可自助恢复，并能核对生效值

Issue: https://github.com/Jecvay/paseo-dsh-direct/issues/108
基线: `0edb5ddf9fb2458a2d7dd8c30fc9de1a96550441`；目标线: `main`（插件 `0.2.x` / dsh `0.2.x`）。

## 问题

报告者在 Windows 11 上测得 dsh 冷启动到 `bridge.ready` 需要 22–45 秒，超过插件默认的 15 秒启动等待。他用本机看门狗把 `startupTimeoutSeconds` 写成 300 秒来维持使用，但担心从插件市场安装或切换安装来源后设置被重置，而界面和错误信息都不会告诉他要重新设置。这个排查环节属于插件职责：插件的设置页、超时错误和 Provider 诊断都由本仓实现。

本次范围：

- 超时错误点名 `Startup timeout` 设置和可调范围；到达 600 秒上限时改为说明可能另有原因；
- 设置页提示慢速冷启动可能需要 120–300 秒，并说明 Paseo 自身的首次连接时限仍可能先生效；
- `paseo provider diagnostic dsh-pi` 的可用诊断报告当前生效值；
- 文档说明 Paseo 按安装保存设置、卸载会删除设置，以及切换来源前先记录、安装后重新填写。

不在本次范围：提高默认值、平台自适应默认、失败自动重试、跨安装迁移设置、增加环境变量或第二份设置存储。这些要么与已有决定冲突，要么属于 Paseo 宿主的安装生命周期。

### 三路证据

核对日期：2026-12-07。三路由独立 subagent 只读调查，主 agent 复核关键源码。

- **官方 Paseo**：设置目录按插件 ID 拼接为 `$PASEO_HOME/plugin-settings/<pluginId>/<settingsId>.json`，插件拿到的是 `plugin-settings/<pluginId>`；写入使用 `{version, values}` 信封和原子替换。更新、重载、停用、daemon 重启保留设置；[移除安装会删除整个设置目录](https://github.com/getpaseo/paseo/blob/c3e234c/packages/server/src/server/plugins/index.ts)，同 ID 重装从默认值开始，同 ID 换来源会被拒绝而不是合并（[插件参考](https://paseo.sh/docs/plugins/reference)）。因此报告者遇到的“市场安装后 300 秒没了”与卸载/重装或新 `--id` 一致，是宿主生命周期行为，插件无法恢复已删除的目录。Provider 处于 available 时，`status().diagnostic` 只进入 Troubleshooting 的诊断报告，不会变成常驻告警；unavailable 时才把第一行当作行内错误。开发 SDK `@getpaseo/plugin@0.17.3` 的类型里没有 `docsUrl`，因此不借它提高最低版本。
- **官方 DSH**：`dsh` 的公开 CLI 只有 `--profile`、`--from-default-profile`、`--patch`、`--dump-config` 等，没有可用的快速启动或预热参数；本次不改 DSH，也不声称修好冷启动本身。
- **社区**：Claude Code 的 MCP 启动超时因只报 `timed out after 5000ms` 而让用户集中报 issue，维护者后来把默认值提高并暴露 `MCP_TIMEOUT`（[#424](https://github.com/anthropics/claude-code/issues/424)）；Zed 的外部 ACP agent 固定 30 秒初始化在 Windows 上大面积失败（[#43819](https://github.com/zed-industries/zed/issues/43819)）；`hydra-acp` 的同类 15 秒错误实际是路径解析错误，单纯延长等待不会解决（[#9](https://github.com/smagnuso/hydra-acp/issues/9)）。这些案例支持“错误要点名可调项、同时说明延长不等于修复”，不支持静默重试或自动延长。Ollama 的加载超时是有进展才续期的 stall detection，本仓没有可用的启动进展信号，无法照搬。Paseo 上游 [#5792](https://github.com/getpaseo/paseo/issues/5792) 记录了同 ID 重装丢设置，其修复 PR [#5793](https://github.com/getpaseo/paseo/pull/5793) 未合并；这进一步说明迁移应由宿主解决。
- **本项目**：[PR #91](https://github.com/Jecvay/paseo-dsh-direct/pull/91) 与[决定记录](../../../.agents/notes/implemented/feature/2026-11-07-configurable-bridge-startup-timeout.md)已经决定保留 15 秒默认、拒绝固定提高默认值、环境变量和失败后自动重试。此次不推翻这些决定。现有超时错误只在 `server/bridge-client.ts` 的 `waitUntilReady` 生成；设置提示在 `client/settings-screen.tsx`；Provider `status()` 已读取设置，适合把生效值并入诊断。

## 提案

### 改什么，数据如何流动

1. `server/bridge-client.ts`：就绪超时错误保留实际毫秒数，并追加一句“慢速机器可在 DeepSeek Harness 插件设置里调整 Startup timeout（1–600 秒）后重试”；已在上限时不再建议调高，改为说明桥接可能另有故障。不在错误里回显设置原文。
2. `client/settings-screen.tsx`：`Startup timeout` 提示补充“慢速冷启动（例如 Windows）可能需要 120–300 秒”，并提示 Paseo 可能仍会先结束首次连接。
3. `server/provider.ts`：`status()` 把已读取的 `startupTimeoutMs` 传给 `dshStatus`；可用时诊断增加一行 `Bridge startup timeout: 15s (default)` 或 `<n>s (plugin setting)`。不可用时该行放在原有失败原因之后，不改变第一行错误。Provider 连接、桥接启动和默认值都不变。
4. 文档与版本：更新 `docs/server-architecture.md`、`docs/client-architecture.md`、`docs/en/installation.md`、README/OVERVIEW 的中英文说明；在 `docs/en/installation.md` 说明设置按安装保存、卸载会删除、切换来源前先记录；`CHANGELOG.md` 增加 0.2.28，`package.json`/锁文件升到 0.2.28，重新生成版本模块。

数据流没有新增状态：设置仍由 Paseo 保存，服务端每次起桥和每次 `status()` 热读；错误文本与诊断行只读取同一个 `startupTimeoutMs`。

### 施工顺序

1. 改错误文本、设置提示、Provider 诊断及对应单元测试。
2. 更新文档、changelog、版本和生成物。
3. 跑 build、四个 typecheck、完整测试、notes/docs 门禁与生成物检查。
4. 四路 simplify、独立 code review、风格审查；生成 SVG 图解并在 issue 发布修复说明。
5. 推送候选分支、开 PR、等最终 HEAD 的 CI；之后向本人请求合并与发布批准。

### 兼容与回退

- 不提高 Paseo/dsh 最低版本，不改 Provider 协议、设置 schema 或前后端边界。
- 所有改动是文本与诊断展示，旧宿主忽略或原样显示新增诊断行；没有数据迁移。
- 回退只需还原这些提交，不涉及已保存设置或运行中的桥接。

## 考虑过的其他做法

- **提高默认值到 60 或 120 秒**：与已决定“保留 15 秒、把更长等待留给显式选择”冲突；且只把失败推迟，无法适配不同机器。不选。
- **Windows 平台自动放宽默认值**：共享常量会被客户端 bundle 引用，平台判断会造成客户端提示与服务端默认分叉；一台机器的样本也不足以改全平台默认。不选。
- **失败后自动重试或自动延长**：已有决定否决，可能增加子进程与生命周期竞态；`hydra-acp` 的案例说明等待更久可能仍无效。不选。
- **插件自建设置副本以跨安装恢复**：会绕过 Paseo 的设置入口并另造存储层；官方没有身份迁移机制，宿主删除设置是明确行为。改为文档说明和可自助恢复的错误。不选。
- **设置 120–300 秒是否与宿主 30 秒外层时限冲突**：Paseo 0.11/0.14/0.15.3/0.17.3/0.19.3 对 `provider.connect` 和普通插件 RPC 有 30 秒外层时限，但对已连接后的 `session.open` 没有同类计时器；提示明确“首次连接仍可能被宿主结束”，文档保留版本、源码依据和限制说明，不承诺端到端等待。报告者的 300 秒设置在其环境中可用，本次不改变这个事实的适用范围。

## 怎么算做完

- 单元测试覆盖：就绪超时错误在常规值包含设置名、调整建议与范围，在 600 秒上限说明可能另有原因；Provider 可用诊断报告默认 15 秒和已保存 15/300 秒，区分 default 与 plugin setting；不可用诊断第一行仍是 dsh 不可用原因，并附带生效值；版本不匹配警告仍保留。
- `npm run build`、`npm run typecheck`、`npm test`、`npm run verify:generated`、`npm run verify:notes`、`npm run verify:docs` 通过，最终 HEAD 的 CI 通过。
- 候选 PR、proposal、SVG 图解和面向报告者的 issue 评论齐备；评论不写审批话术，也不承诺已发布。
- 合入与发布需要本人对精确 HEAD、版本 `0.2.28`、`main` 和 `latest` 的明确批准；批准后由既有 Publish 工作流发布并核实 Actions、npm 精确版本、dist-tag、远端 tag 和 tarball。发布后按两次人决定流程请求最终体验结案。

## 风险

- 未在 Windows 11 上复现 22–45 秒冷启动；本次只保证失败信息可操作、生效值可核对，不承诺 120–300 秒一定能让每台慢机器成功。
- 120–300 秒可能超过宿主 `provider.connect` 的 30 秒外层时限；该限制已在架构文档说明，提示不承诺所有路径都能等待完整窗口。
- Provider 可用诊断多一行文本；按 Paseo 文档它只进入诊断报告，不改变可用状态。旧版本宿主若未渲染该行，只是看不到生效值，不影响连接。
- 设置按安装保存、卸载即删除是 Paseo 行为；本次只记录并指导重新填写，跨安装迁移仍留给上游。
