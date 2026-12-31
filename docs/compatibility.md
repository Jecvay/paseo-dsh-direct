# 兼容性与版本管理

## 版本号规则

插件 0.4.x 支持 dsh 0.4.x，要求 Paseo 0.16.0 及以上。插件的 patch 独立计数，dsh 只按主次版本匹配，发布号里的 `-rc.N` 后缀（如 `0.4.0-rc.1`）不参与匹配。插件在启动时探测可执行文件的版本，版本线不同或读取失败时在诊断和时间线里提示。桥接握手会检查 profile 的必需服务。

## npm 发布与 dist-tag

当前发行线使用 npm 的 `latest`。继续使用 dsh 0.3.x 时可固定安装 `npm:paseo-dsh-direct@0.3.3`；使用 dsh 0.2.x 时可固定安装 `npm:paseo-dsh-direct@0.2.31`。发行流程见 [AGENTS.md](../AGENTS.md)。

## Alpha 运行组合

Linux Daemon 已验证 dsh `0.4.0-rc.1` 搭配 Paseo `0.16.0`、`0.21.2` 和 `0.22.4`，以及 dsh `0.4.0-rc.2` 搭配 Paseo `0.23.2`。用 npm 安装这两个 dsh 版本时，Node 须满足 `^24.22.3 || >=26.13.1`。测试使用隔离的 home 和本地脚本模型，覆盖 MCP 工具注入、Jobs 实时输出与停止、空闲回收与恢复、计划审批与中断。新版组合还验证任务清单回放和超过 30 秒的手动压缩。0.4 线的桌面及手机界面尚未实测；Desktop profile 的目录布局与合并步骤依据 DSH 0.4 文档和源码，尚未在真实 Desktop 安装上验证。执行方式见[开发与验证](plugin-guide.md)。

## 宿主契约

清单声明 `requirements.paseo: ">=0.16.0"`，开发 SDK 为 `@getpaseo/plugin@0.21.2`。后台任务通过订阅推送。日志面板在 0.16–0.18 使用 Explorer，在 0.19 使用并排布局，0.20 起直接传入任务 ID。回合完成时会附上可用的回合指标。宿主协商 `session.metrics` 后，插件还会发送会话累计指标。详见[客户端架构](client-architecture.md)。

## DSH 契约

插件握手使用自己的 `protocolVersion: 1`。DSH 的内部服务契约由当前验证版本确定；缺少所需服务或方法、无法加载 profile、会话被占用时，操作应报告错误。

模型、provider 路由和 preset id 从实际 profile 查询，不把示例名称写死为所有用户通用的模型列表；Provider 页面只列出该 profile 模型目录实际返回的模型，未配置的默认模型不会出现在列表中，新会话也从该目录选默认模型。DSH 各 profile 的模型配置互相隔离，复用 DSH Desktop 或其它 profile 的第三方模型需要按[运行配置](plugin-guide.md#复用其它-profile-的第三方模型)合并配置或指定 profile。复用 DSH 的共享凭证存储与当前 profile 的配置；环境变量由宿主传入，不复制进插件源码。

DSH 的界面扩展不会自动变成 Paseo 界面，具体范围见 [客户端呈现](client-architecture.md)。

## Alpha 功能边界

支持文字、图片与文件输入，正文/思考流、工具卡片、会话任务清单、审批与用户问答、模型/preset/思考/权限/计划模式/Agent Teams 选择、中断、压缩卡片和原生历史恢复。profile 中的运行时扩展照常加载，只有服务浏览器界面的几行在启动时禁用（清单见 [服务端架构](server-architecture.md)）。

图片与上传文件存入 DSH 附件库后随消息发送；当前模型声明不接受图片时，提示词明确报错。工具结果里的图片（如 `read_image`）写到本地缓存目录后显示在时间线里。DSH 未提供 `attachments.readImage` 时不显示这类图片，回合照常进行。会话任务清单（`todo/write`）映射为 Paseo 原生任务胶丸与时间线进度行；Agent Teams 共享任务板（`team/task` 与 `team_task_*` 工具）维持原有工具卡。PR、issue、代码评审等 Paseo 上下文附件以文字发送。归档由 Paseo 管理，不改动 DSH 原生会话。

Paseo 为会话提供的 system prompt 追加到该 agent 的 DSH system prompt；`session.open.config.mcpServers` 中的 MCP server（stdio 与 streamable HTTP，含每 agent 工具与会话打开钩子注入项）挂载到该会话的 DSH 进程，工具名为 `mcp__<server>__<tool>`；经桥接确认身份且精确预批准的 MCP 工具可直接运行。SSE 类型的 MCP server 明确报错。不持久化的会话写入该会话进程的临时目录，关闭时删除，不进入 DSH 历史。达到输出上限、被插件拦截或因进程中止未完成的回合显示警告。

当前不支持会话回退。Paseo 保存的 provider options 只接受本插件声明的 `permissionPreset`、`planMode` 与 `teamMode`；其他键或类型不符会显式报错。新建会话使用这些保存的值，显式设置优先；已存 preset 在当前 profile 中不存在时忽略，profile 没有 `/plan` 命令时不启用计划模式；Agent Teams 默认值依次取显式设置、设置页 `agentTeamsDefault`、DSH profile 的 `agent-team` 默认值。profile 缺少 Agent Teams 服务时不显示会话开关，新建会话不下发 team-mode 设置，打开会话时忽略保存的 team-mode 选择，并拒绝 team-mode 配置请求。恢复已有会话时以 DSH 记录的计划、权限与 Agent Teams 状态为准。DSH profile 本身已有的配置仍由 DSH 管理。Paseo 的 `/` 目录列出 DSH 已注册命令（如 `/compact`、`/goal`、`/plan`）和用户可调用的技能；只属于终端界面的命令（如 `/model`、`/sessions`）不在其中。Paseo 会话标题与 DSH 标题仅在新建时同步，后续 Paseo 改名不会写回原生历史。会话回退与改名受 Paseo 插件宿主限制，理由见 [回退与改名同步决策](../.agents/notes/rejected/feature/2026-09-24-paseo-rewind-and-rename-sync.md)。

## 安装、更新与发行

从 npm 来源安装时，Paseo 用宿主的 npm 获取包本身（本包没有 production dependencies），随后编译随包提供的 TypeScript；Git 与本地目录来源同样不运行插件级构建。`paseo-plugin.json` 没有 `build` 命令。

npm 包与 Git 仓库都直接包含 `server/generated-bridge.ts` 和 `server/generated-version.ts`。任何进入 bridge bundle 的源码（含其 import）或版本号变化后，运行 `npm run build` 并提交这两个生成文件；`verify:generated` 检查它们与源码一致，`verify:package` 从 tarball 安装并检查产物。仓库的 `package-lock.json` 只固定开发依赖，不进入 npm 包，也不需要随插件安装。

本地源码安装及重载见 [开发与验证](plugin-guide.md)。Git 来源写 `github:owner/repository` 或完整 Git 地址；不带前缀的 `owner/slug` 通过插件注册表解析，`jecvay/paseo-dsh-direct` 是[官方展示页](https://paseo.sh/plugins/jecvay/paseo-dsh-direct)的注册表 ID，安装的是该展示页固定的已审核版本。Git 或 npm 安装可指定已存在的 tag、commit 或 dist-tag：

```bash
paseo plugin install github:Jecvay/paseo-dsh-direct --ref <tag-or-commit>
paseo plugin install npm:paseo-dsh-direct@<version-or-tag>
paseo plugin update paseo-dsh-direct
```

发行前执行 [Alpha 验收规范](alpha-acceptance.md)，记录实际验证的版本和能力。版本号规则见上文「版本号规则」一节；依赖探活、单元测试或文档门禁不能替代真实对话验证。
