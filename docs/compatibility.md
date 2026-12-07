# 兼容性与版本管理

## 版本号规则

插件版本号 `major.minor.patch` 的 `major.minor` 跟随 DSH：插件 `0.1.x` 线支持 DSH `0.1.*`，插件 `0.2.x` 线支持 DSH `0.2.*`。最后一位 `patch` 是插件自己的发布计数，不跟 DSH 走。DSH 的预发布后缀（`-rc.N`、`-alpha.N`）不参与匹配，只看 `major.minor`：DSH `0.1.7-rc.2` 属于 `0.1` 线。插件自身的版本号只在 `package.json` 里手工维护；`server/generated-version.ts` 由 `npm run build` 生成，勿手改。每次发布打 git tag `vX.Y.Z`（如 `v0.1.1`）。

插件启动时对实际使用的 DSH 可执行文件跑一次 `--version`（结果按可执行文件路径缓存，同一进程内不重复探测），与插件自身版本线比对：

- **一致**：无提示。
- **不一致**（DSH 的 `major.minor` 线与插件不同）或**未确认**（探测超时、DSH 进程非 0 退出、或输出解析不出版本号）：插件照常启动和使用，只在 Paseo 时间线里显示一条警告，同时写一行到 stderr 日志。插件从不因为版本线不符拒绝启动——能否真正工作由 DSH 握手和运行时接口决定，见下方「DSH 契约」。

## npm 发布与 dist-tag

插件以包名 `paseo-dsh-direct`（无 scope）发布到 npm。当前最新 dsh 线（`main` 分支）发布为 `latest`；更早的 dsh 线（如 `rel/0.1`）发布时带 `--tag dsh-<major.minor>`（如 `dsh-0.1`），装法是 `npm:paseo-dsh-direct@dsh-<major.minor>`。发布流程见 [AGENTS.md](../AGENTS.md)「发布到 npm」。

Paseo Settings 里的 Install Plugin 输入框没有 Git ref 字段，粘贴 Git 地址总是装 `main` 分支（当前 dsh 线）；要装旧线的 Git tag，须用命令行 `paseo plugin install <url> --ref <tag>`。npm 来源不受这个限制——dist-tag 直接写在 `npm:<package>@<tag>` 里，Settings 输入框和命令行都能用。

## Alpha 运行组合

| 插件版本线 | 已实测的 DSH 版本 | 获取方式 |
|---|---|---|
| `0.2.x` | `0.2.2-rc.5`（隔离 Paseo 0.14 生命周期集成、Paseo 0.16 与 0.20 后台任务观测与停止交互）；`0.2.1-rc.4`（握手、目录、历史读取、隔离 Paseo 0.14 集成）；`0.2.1-rc.2`（安装方式见下）；`0.2.0-rc.2` 与回合级能力在 `0.2.0-rc.1` 下实测 | `npm:paseo-dsh-direct`，或 Git `main` |
| `0.1.x` | `0.1.7-rc.2` | `npm:paseo-dsh-direct@dsh-0.1`，或 Git 分支 `rel/0.1` |

DSH `0.2.1-rc.4` 的桥接 smoke 已通过：握手、10 个模型、495 条原生历史摘要读取及正常关闭。既有 provider 能力在 SDK `0.14.0` 与 `0.11.0` 的真实发布包上交叉验证过能力协商；`session.metrics` 来自 `0.17.3` 开发类型并复用同一协商，旧宿主不提供该能力时插件不发会话指标事件。隔离的 Paseo `0.17.3` Daemon 与随桌面版打包的 `0.17.3` Web 渲染器已显示回合指标弹层（Model/Elapsed/Tokens/Cache）和上下文详情（Turns/Tokens/Cache），页面刷新后仍在；真实安装的桌面客户端、手机端和用户自己的 Daemon 尚未验证。在隔离的 Paseo `0.14.0` Daemon（真实 `@getpaseo/server`/`client` `0.14.0`、真实 DSH `0.2.1-rc.4` 及 `0.2.2-rc.5`、loopback 脚本模型、临时 Paseo/DSH home）中验证了：两个插件子进程编译并 `running`、完整模型回合、空闲时安全查询返回可回收、DSH 后台任务运行期间拒绝回收、任务结束后同步回收并关闭 DSH 子进程、回收后下一条消息与 `agent.reload()` 都恢复同一原生 `sessionId`；`agent.session_open` 注入的外部 MCP server 与每 agent 工具经 `session.open.config.mcpServers` 出现在模型可见工具中。该 E2E 用注入时钟快进一小时触发回收，不使用真实等待或远端模型。隔离的 Paseo `0.16.0` 与 `0.20.0` Daemon 及对应预编译 Web 渲染器在 DSH `0.2.2-rc.5` 上验证了桌面与窄屏后台任务胶丸、实时输出、常驻日志面板（`0.16.0` 右侧 Explorer 栏与 `0.20.0` 桌面右侧并排分屏）与停止交互（详情见 [后台任务决策记录](../.agents/notes/implemented/feature/2026-12-07-paseo-background-jobs-ui.md) 与 [常驻日志面板决策记录](../.agents/notes/implemented/feature/2026-12-08-paseo-background-jobs-panel.md)）；真实桌面端安装包与手机真机界面尚未实测。隔离 DSH home 的原生子代理设置 E2E 验证初始化、持久化、过期草稿拒绝及会话策略保留，不调用模型。

Paseo 验证基线为 `0.14.0`（隔离 Daemon：插件加载、真实回合、空闲安全查询、后台任务否决、回收与恢复）与 `0.12.0`（插件安装、加载、provider 可用性、诊断与模型目录，Daemon 运行于 Node.js `24`），此前的基线 `0.11.2`（Node.js `22`）结论仍有效；回合级验证在 Paseo `0.9.2`、Node.js `24.13.0` 下完成。手机真机界面尚未实测；官方移动客户端使用的 Daemon 接口已验证。

**0.2 线**：在 DSH `0.2.1-rc.2` 下用 `npm run smoke:bridge` 验证了桥接握手、模型/preset 目录与 `session.list`（真实历史 350+ 会话）；该版本包源码里 `compaction/summary` 已写入压缩影子价格、`contextPressure` 投影已带 `projectedTokens`，上下文圆环据此在压缩后即时更新（真实压缩会话未复测）。真实回合由贡献者 @rayzart 在 0.2.7 用 dsh `0.2.1-rc.2` 加 Paseo `0.11.4`（DeepSeek 账号登录）验证：诊断报可用、模型目录可列出、真实回合完成；`/compact`、`/plan` 与真实远端模型下的审批、问答和恢复没有该组合的完整复测记录，Windows 脚本模型验证范围见下文。在 DSH `0.2.0-rc.2` 下验证了握手、目录与 `session.list`，并在 Paseo `0.11.2` 的 Daemon 内验证了：本地目录安装并加载（插件名 `DeepSeek Harness`、图标被接受、插件日志无错误）、`dsh-pi` 列出且可用、模型目录加载；`PASEO_DSH_EXECUTABLE` 指向不存在的路径时，`paseo provider diagnostic dsh-pi` 报告不可用并给出 `Could not run "<path> --version"…` 的说明。`0.2.0-rc.2` 下的真实回合、工具调用、审批、问答、`/compact`、`/plan` 与会话恢复也没有复测。

在 DSH `0.2.0-rc.1` 下，用插件真实的 provider 路径（`createDshProvider` + `launchDshBridge`，不经 Paseo Daemon）和真实模型验证了：自动创建 `paseo` profile、模型/preset/权限目录、含 bash 工具调用的真实回合、工具审批允许/拒绝、问答应答/拒绝、斜杠目录含 `/compact` 与 `/plan`、关闭后按持久化句柄恢复会话并继续对话；`npm run smoke:bridge -- --prompt` 通过，DSH 子进程不监听 TCP 端口、不开浏览器。该 `0.2.0-rc.1` 组合没有图片与文件附件、MCP、中断及 Daemon 重启恢复的完整复测记录；其他组合的已验证范围分别列出。

**Windows 验证范围**：DSH Desktop `0.2.1-rc.2` 与 Paseo `0.13.0-beta.1` 的贡献者实测覆盖插件加载和 Provider 可用性；隔离 Daemon 与 DSH home 使用 loopback 脚本模型，验证目录、增量文本、含逗号的选择及自由文本答案、`read-only` 权限下写入请求的审批允许/拒绝（核对实际文件）、中断后继续、Provider 重载后保持原生会话身份和模型错误。另有 stdio MCP 精确预批准、PowerShell 后台任务输出和原生子代理向父会话交付结果的验证。日常 Daemon 的真实模型完成文件读取，DeepSeek 账号模型完成原生网页搜索。该证据对应 [PR #82](https://github.com/Jecvay/paseo-dsh-direct/pull/82) 的修复 checkout，不代表 `0.2.14` 已在 Windows 完整复测；也不验证附件、真实压缩、整 Daemon 重启恢复或独立子会话界面。

**桌面采样范围**：插件 `0.2.13`、Paseo `0.13.2` 与 DSH `0.2.1-rc.2` 的用户采样确认 `read` 卡片展示路径及读取窗口、`read_image` 卡片分类、含逗号的单选与手输答案，以及新会话启动即关闭后的桥接清理。采样不能扩展为全部工具卡、多选/拒答、启动中停止 Daemon 或手机真机的验证。

推荐的 DSH `0.2.1-rc.2` 用 `npm install @deepseek-ai/dsh@0.2.1-rc.2` 即可正常安装；`0.2.0-rc.2` 与 `0.2.0-rc.1` 同样可装。

mise 2026.9.8 的 npm 后端装 `@deepseek-ai/dsh@0.2.0-rc.1` 会报 peer 依赖解析不收敛（`aube install failed: ... peer-context fixed-point did not converge`）；改用 npm 装即可，全局 `npm install -g @deepseek-ai/dsh@0.2.0-rc.2`，或装到独立目录后用 `PASEO_DSH_EXECUTABLE` 指过去。

**0.1 线**：`v0.1.2` 在 DSH `0.1.7-rc.2` 下验证了自动创建 `paseo` profile、模型/preset/权限目录、真实模型与工具调用、思考输出、原生历史导入、停止后继续对话、Daemon 重启恢复及正常关闭；桥接层用真实模型还验证过 system prompt 追加、文件附件、stdio MCP 工具、斜杠命令与技能、`/compact`、`/plan`、权限切换。0.1 线从 `v0.1.3` 起修复了工具审批和问答请求被 web 模板的 `api-remotes` 行转给浏览器端、送不到 Paseo、回合一直等待的问题：`v0.1.1` 加载失败不可安装，`v0.1.2` 有这个问题，`v0.1.3` 在 DSH `0.1.7-rc.2` 下实测审批允许/拒绝、问答应答/拒答四项通过。权限预设为 `danger-full-access`（不发起审批）、模型也不调用提问工具时，旧版本不受这个问题影响。

Paseo `0.11.2` 下已验证本机 Daemon 启动、插件安装与加载、清单名称与图标、provider 可用性（含不可用诊断）与模型目录；真实文字对话与真实工具调用（工具卡完整收敛）在 Paseo `0.9.2` 下验证，在 `0.11.2` 下没有复测。早期 `0.8.0` / `0.9.1` 组合的历史验证结论不因此失效。Paseo 0.11 的插件总开关 `pluginsEnabled` 默认为关闭，须在 `config.json` 顶层设为 `true` 后插件才会加载。Paseo daemon 的 `PATH` 在启动时固定，升级 DSH 后须 `paseo daemon stop` 再 `paseo daemon start`；`paseo daemon restart` 不刷新环境。

DSH 保持用户原有安装，插件不自动升级或替换它。插件只需要 DSH 本身，默认 profile 由 DSH 官方 `web` 模板生成，不依赖第三方 DSH 扩展包。

## 宿主契约

[paseo-plugin.json](../paseo-plugin.json) 声明 `requirements.paseo: ">=0.11.0"`，开发类型依赖固定为 `@getpaseo/plugin@0.17.3`，可选 peer 依赖 `@getpaseo/client`、`@getpaseo/protocol` 同为 `0.17.3`。最低版本声明是加载条件，不代表所有更高宿主版本均经过测试。清单带 `name` 与 `icon`（均要求 Paseo 0.11.0 及以上）；Paseo 0.8 至 0.10 的用户安装 `npm:paseo-dsh-direct@0.2.1`。

Provider 注册了 `status()`：Paseo 0.11 及以上列出 Provider 时，用 `PASEO_DSH_EXECUTABLE`（未设置则取 `PATH` 里的 `dsh`）运行 `--version`（结果按可执行路径缓存；Paseo 配置了 `agents.providers.dsh-pi.command` 时探测该命令）。`dsh` 无法运行时报告不可用并给出原因；`major.minor` 线与插件不一致时仍报告可用，附带与会话时间线相同的版本线警告。可用时还会在诊断中报告当前生效的桥接启动等待（`15s (default)` 或 `<n>s (plugin setting)`）。Provider 注册 `command: ["dsh"]`，详见 [服务端架构](server-architecture.md#dsh-的选择)。`paseo-plugin.json` 的 `name` 为 `DeepSeek Harness Direct`，`icon` 指向仓库根的 256x256 透明底 PNG `dsh.png`（由彩色标志 `dsh-logo.svg` 渲染，图形是取自 dsh 网页前端 favicon 的 DeepSeek 鲸鱼，`@deepseek-ai/dsh-web-frontend`，MIT）。清单还通过 `translations` 为注册表的 `zh-CN` 列表提供名称与简介（`DeepSeek Harness 直连版`），该字段由插件注册表读取，Paseo 本身忽略；并通过 `media` 声明 `assets/media/` 下的三张 16:9 商店截图，Paseo 0.11.0 起支持该字段，因此最低版本仍为 `0.11.0`。Provider 的 `icon` 是 `dsh.svg`，一个用 `currentColor` 的单色图形，因为 Paseo 以主题文字色绘制 provider 图标。

插件注册 `dsh-pi`，不会覆盖名为 `dsh` 的既有自定义 Provider。

Paseo 0.14 的空闲回收通过协商 `session.can_stop_runtime` 接入。只有 Provider 与 DSH 检查都确认没有待处理工作，才允许宿主释放持久会话运行时；缺少必需检查接口、检查失败或查询期间有新活动时保留进程。旧宿主自动忽略该能力，普通会话沿用原协议。实际关闭仍执行启动期清理与桥接释放，详情见 [空闲运行时回收](server-architecture.md#空闲运行时回收)。

Paseo 0.16 及以上的后台任务观测与控制通过运行期特性探测接入：服务端无条件注册 `dsh.jobs.stop` RPC，并在宿主导出 `defineSubscription` 时注册 `dsh.jobs.summaries`、`dsh.jobs.agent`、`dsh.jobs.output` 三个订阅；客户端在宿主提供 `client.subscribe` 与 `client.addComposerPill` 时按 `(workspaceId, agentId)` 注册 `Jobs` 胶丸（按钮 ID `dsh-jobs`，图标 `Terminal`），并在 `client.subscribe`、`client.addComposerPill` 与 `client.addAgentPanel` 均存在、且当前工作区提供 `client.workspaceLayout` 或 `client.openPanel` 时注册 `dsh-job` 常驻日志面板（Paseo 0.20 及以上通过 `workspaceLayout(workspaceId).open` 携带 `{ agentId, jobId }` 与 `beside` 布局打开，桌面端首次打开呈右侧并排分屏、已有标签页在原位置聚焦，手机和触屏平板由宿主映射到主面板；Paseo 0.19.0 至 0.19.3 参数被拒后以 `{ agentId }` 重试 `beside` 布局并从内存存储读取 `jobId`；Paseo 0.16 至 0.18（或 `workspaceLayout(workspaceId).open` 失败且宿主提供 `client.openPanel` 时）回退调用 `client.openPanel` 在右侧 Explorer 栏打开）。Paseo 0.11 至 0.15 不提供插件订阅接口，插件跳过订阅与后台任务界面注册，Provider、时间线卡片、设置页与空闲回收功能照常加载运行，清单声明 `requirements.paseo: ">=0.11.0"`。详见 [后台任务胶丸与常驻面板](client-architecture.md#后台任务胶丸与常驻面板) 与 [后台任务观测与控制](server-architecture.md#后台任务观测与控制)。

## DSH 契约

插件握手使用自己的 `protocolVersion: 1`。DSH 的内部服务契约由当前验证版本确定；缺少所需服务或方法、无法加载 profile、会话被占用时，操作应报告错误。

模型、provider 路由和 preset id 从实际 profile 查询，不把示例名称写死为所有用户通用的模型列表。复用 DSH 的凭证存储和配置；环境变量由宿主传入，不复制进插件源码。

DSH 的界面扩展不会自动变成 Paseo 界面，具体范围见 [客户端呈现](client-architecture.md)。

## Alpha 功能边界

支持文字、图片与文件输入，正文/思考流、工具卡片、审批与用户问答、模型/preset/思考/权限/计划模式选择、中断、压缩卡片和原生历史恢复。profile 中的运行时扩展照常加载，只有服务浏览器界面的几行在启动时禁用（清单见 [服务端架构](server-architecture.md)）。

图片与上传文件存入 DSH 附件库后随消息发送；当前模型声明不接受图片时，提示词明确报错。工具结果里的图片（如 `read_image`）写到本地缓存目录后显示在时间线里。DSH 未提供 `attachments.readImage` 时不显示这类图片，回合照常进行。PR、issue、代码评审等 Paseo 上下文附件以文字发送。归档由 Paseo 管理，不改动 DSH 原生会话。

Paseo 为会话提供的 system prompt 追加到该 agent 的 DSH system prompt；`session.open.config.mcpServers` 中的 MCP server（stdio 与 streamable HTTP，含 Paseo 0.14 每 agent 工具与会话打开钩子注入项）挂载到该会话的 DSH 进程，工具名为 `mcp__<server>__<tool>`；tool policy 预先批准的 MCP 工具不再弹出审批。SSE 类型的 MCP server 明确报错。不持久化的会话写入该会话进程的临时目录，关闭时删除，不进入 DSH 历史。达到输出上限、被插件拦截或因进程中止未完成的回合显示警告。

当前不支持会话回退。Paseo 保存的 provider options 只接受本插件声明的 `permissionPreset` 与 `planMode`；其他键或类型不符会显式报错。新建会话使用这两个保存的值，显式设置优先；已存 preset 在当前 profile 中不存在时忽略，profile 没有 `/plan` 命令时不启用计划模式。恢复已有会话时以 DSH 记录的计划与权限状态为准。DSH profile 本身已有的配置仍由 DSH 管理。Paseo 的 `/` 目录列出 DSH 已注册命令（如 `/compact`、`/goal`、`/plan`）和用户可调用的技能；只属于终端界面的命令（如 `/model`、`/sessions`）不在其中。Paseo 会话标题与 DSH 标题仅在新建时同步，后续 Paseo 改名不会写回原生历史。会话回退与改名受 Paseo 插件宿主限制，理由见 [回退与改名同步决策](../.agents/notes/rejected/feature/2026-09-24-paseo-rewind-and-rename-sync.md)。

## 安装、更新与发行

从 npm 来源安装时，Paseo 用宿主的 npm 获取包本身（本包没有 production dependencies），随后编译随包提供的 TypeScript；Git 与本地目录来源同样不运行插件级构建。`paseo-plugin.json` 没有 `build` 命令。

npm 包与 Git 仓库都直接包含 `server/generated-bridge.ts` 和 `server/generated-version.ts`。任何进入 bridge bundle 的源码（含其 import）或版本号变化后，运行 `npm run build` 并提交这两个生成文件；`verify:generated` 检查它们与源码一致，`verify:package` 从 tarball 安装并检查产物。仓库的 `package-lock.json` 只固定开发依赖，不进入 npm 包，也不需要随插件安装。

本地源码安装及重载见 [开发与验证](plugin-guide.md)。Git 来源写 `github:owner/repository` 或完整 Git 地址；Paseo 0.11 起不带前缀的 `owner/slug` 通过插件注册表解析，`jecvay/paseo-dsh-direct` 是[官方展示页](https://paseo.sh/plugins/jecvay/paseo-dsh-direct)的注册表 ID，安装的是该展示页固定的已审核版本。Git 或 npm 安装可指定已存在的 tag、commit 或 dist-tag：

```bash
paseo plugin install github:Jecvay/paseo-dsh-direct --ref <tag-or-commit>
paseo plugin install npm:paseo-dsh-direct@<version-or-tag>
paseo plugin update paseo-dsh-direct
```

发行前执行 [Alpha 验收规范](alpha-acceptance.md)，记录实际验证的版本和能力。版本号规则见上文「版本号规则」一节；依赖探活、单元测试或文档门禁不能替代真实对话验证。
