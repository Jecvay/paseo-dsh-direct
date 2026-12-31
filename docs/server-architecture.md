# 服务端架构

`paseo-dsh-direct` 注册 Paseo Direct Provider `dsh-pi`，显示为 `DeepSeek Harness`。插件标识为 `paseo-dsh-direct`。服务端入口是 `index.server.ts`；实现位于 `server/`，跨进程契约位于 `shared/`。

## 运行边界

运行链路为 Paseo Daemon → 插件服务端 → DSH 子进程 → 默认的 `paseo-dsh-direct` profile。插件不修改 Paseo 或 DSH 核心。

默认 profile 是 `paseo-dsh-direct`，由 DSH 官方 `web` 模板生成：bundle 为 `@deepseek-ai/dsh-base` 与 `@deepseek-ai/dsh-web-app`，后者自带 `standard`、`ptc`、`minimal`、`cordis` 四个 agent preset。启动前 `server/bridge-client.ts` 检查 `$DSH_HOME/profiles/<profile>`（`$DSH_HOME` 为空或未设置时是 `~/.dsh`，解析方式与 DSH 相同）；只有目录里存在 `package.json` 才算已有 profile。未显式指定 profile 时，`server/default-profile.ts` 决定生效默认值：`profiles/paseo-dsh-direct` 已存在就用它；否则若早先版本创建的 `profiles/paseo` 仍是 web 模板组成（`package.json` 的 `dsh.profile.bundles` 含上述两个 bundle，且不含插件已知的 `dsh-paseo-bridge`、`@deepseek-ai/dsh-paseo` 两个其他适配器 bridge bundle），继续用 `paseo`，升级用户无需迁移；manifest 不可读或组成属于已知其他适配器时不沿用，并向 stderr 写一行说明。两者都没有时用 `paseo-dsh-direct`，并在目标目录缺失或为空时执行一次 `dsh --profile paseo-dsh-direct --from-default-profile web --dump-config` 创建它（60 秒超时，输出丢弃）。这条命令会替换目标目录，所以目录非空但没有 `package.json` 时报错保留，不自动执行。`PASEO_DSH_DIRECT_PROFILE`（旧名 `PASEO_DSH_PROFILE` 仍生效）或设置页指定的 profile 缺失时直接报错并给出创建命令，不自动创建。模型路由、默认模型和权限预设属于用户层 `cordis.patch.yml`；插件默认不改这些字段，只通过子代理选模和用户确认的「从 DSH Desktop 导入」写入当前 profile。各 profile 的模型配置互相隔离；DSH Desktop 保留的 `desktop` profile 不能由插件启动，插件在启动前直接报错并提示从设置页导入、手工合并模型配置，或改用其它 web 模板 profile。

DSH 桥接以 Cordis 插件形式运行在 DSH 内部。启动时生成临时 patch，先禁用 web 模板里服务浏览器界面的五行，再加载桥接；桥接从同一临时 patch 接收 `session.open.config.mcpServers`，通过 DSH 的 `McpClientHost` 挂载，并保留每个服务器的注册句柄；不持久化的会话把 `session-persistence-jsonl` 的 `root` 覆盖到该进程的临时目录，关闭桥接时随目录删除。子代理选模设置与用户确认的 Desktop 模型导入通过下述 DSH 原生设置服务持久化，其余用户配置保持原样；导入只读取 Desktop profile，不改动它。

| 禁用的行 | 原本作用 | 为什么一并禁用 |
|---|---|---|
| `web-startup` | 解析 web 启动参数，提供 `webStartup` 服务 | 桥接就是这个 profile 的界面，不需要网页 |
| `webserver` | 绑定 HTTP 端口（默认 3080） | 启动审计把它列为必需行，缺 `webStartup` 会让 DSH 启动失败 |
| `web-runtime` | 托管前端、打印 URL、按配置打开浏览器 | 依赖前两行 |
| `connection` | 把网关挂到 webserver 的 `/api` | 启动审计把它列为必需行，缺 `webRuntime` 会让 DSH 启动失败 |
| `api-remotes` | 把工具审批（`approval/request`）和问答（`user-questions/request`）等宿主事件经网关转给浏览器端 | 它排在桥接前面接下审批和问答；没有浏览器连着时请求一直等待，桥接收不到 |

DSH 的启动审计忽略被禁用的必需行，所以禁用这五行后 DSH 正常启动，不监听任何 TCP 端口，也不打开浏览器。依赖它们的浏览器端插件行（如 `file-upload`、`client-hmr`、`open-in-app`）停在等待状态，DSH 在 stderr 打一条「entries did not activate」提示，不影响桥接。preset 行和会话、工具相关的行不受影响。`appReady` 与 `appExit` 由 DSH 启动器提供，桥接在 `appReady` 之后开始读 stdin。浏览器端界面插件不等同于 Paseo 前端功能。

模型目录和历史发现使用独立桥接；每个活动 Paseo 会话拥有自己的 DSH 子进程，接收宿主提供的会话环境变量。关闭会话时释放对应子进程。

智能体执行循环属于 DSH。profile 的扩展注册照常运行，DSH 自带的浏览器界面不在本链路中执行。

桥接通过官方 DSH 服务访问会话、agent、presets、模型、实时输出与交互请求。它不直接改写持久会话文件，也不在 Paseo 进程中加载另一套 DSH 运行时。

## Provider 可用性

Provider 注册 `command: ["dsh"]` 与 `status()`。

### dsh 的选择

Paseo 在 `status` 与 `connect` 请求里带 `launch`（`command`、`args`、`env`）：`command` 是 Daemon 解析后的可执行路径，默认值来自注册的 `command`，可被 Paseo 配置 `agents.providers.dsh-pi.command` 与 `env` 覆盖；`env` 是 Daemon 持有的完整环境（含覆盖项，已去掉父会话变量）。旧版 Daemon 或独立调用不带 `launch`。

`resolveDshLaunch` 按以下顺序选可执行文件：

1. 非空的 `PASEO_DSH_EXECUTABLE`：显式环境变量是最具体的信号，已有安装继续生效；此时 `launch.args` 属于被覆盖的命令，不使用。
2. 设置页（`shared/settings.ts` 的 `DSH_SETTINGS`）里非空的 `executable`，处理同上。
3. `launch.command`，`launch.args` 排在 dsh 自己的参数（`--profile` 等）之前。
4. `PATH` 里的 `dsh`。

profile 的顺序是非空的 `PASEO_DSH_DIRECT_PROFILE`（未设置时用旧名 `PASEO_DSH_PROFILE`）、设置页里非空的 `profile`、生效的默认 profile（`paseo-dsh-direct`；早先版本的 web 模板 `paseo` 存在时沿用它）。`server/plugin-env.ts` 定义这两个变量名，`server/dsh-config.ts` 的 `mergeDshConfigured` 把环境变量和设置页合并成一份 `DshConfigured`（空串与纯空白都算未设置），`currentDshConfigured` 再用 `resolveDefaultProfile` 补上未指定的默认值，所以桥启动参数、目录缓存键和子代理设置 token 使用同一个 profile。默认值查找使用桥实际启动的那份环境（Paseo 解析出的 provider 环境）。会话的 `config.env` 可以传普通变量，但不能改 `DSH_HOME`、`PASEO_DSH_EXECUTABLE`、`PASEO_DSH_DIRECT_PROFILE` 或 `PASEO_DSH_PROFILE`，所以目录发现与会话桥始终使用同一个 home 和 profile。目录缓存键也包含生效的 `$DSH_HOME`，避免同一个 profile 名在不同 home 之间复用目录。`index.server.ts` 用 `server.registerSettings(DSH_SETTINGS)` 注册设置，并在每次起桥、`status()` 和计算目录缓存键时重新 `read()`，所以改动只作用于新会话与新的目录发现，已运行的桥不受影响。设置的状态为 `invalid` 或读取失败时按未设置处理，并向 stderr 写一行说明。同一份合并结果还携带设置页的 `agentTeamsDefault`：Provider 在创建新会话时用它决定默认的 Agent Teams 状态；字段未设置时由 DSH profile 的 `agent-team` 默认值决定。

`getCatalogCacheKey` 的键由范围（全局或工作区 `cwd`）、生效的启动命令加参数、生效的 profile 与 provider 环境的 `$DSH_HOME` 组成，因此改动 profile、可执行文件或 DSH home 后，新的目录发现不会复用旧结果。目录发现按 provider 环境计算，不使用某个会话的 `config.env`。

### 桥接就绪等待与宿主时限

`server/dsh-config.ts` 的 `parseStartupTimeoutSeconds` 解析设置页字段 `startupTimeoutSeconds`，接受 1–600 整数秒，留空或纯空白使用共享常量 `DEFAULT_STARTUP_TIMEOUT_SECONDS` 的 15 秒默认；没有对应环境变量。非法文本只忽略这一项，其余字段照常生效，stderr 只记录固定错误原因，不回显输入。600 秒是策略上限。

`index.server.ts` 的 Provider `createBridge`、子代理设置 `open` 和模型导入 `open` 三处起桥入口都重新读取设置并传给 `launchDshBridge`。因此设置作用于所有新桥接：会话创建/恢复、目录/历史发现、子代理设置读写与模型导入预览/写入。模型导入使用轻量初始化：跳过 `subagentSettings.initialize()` 与完整目录构建。已运行的桥接不变；启动超时不参与目录缓存键。

| 阶段 | 时限 | 与设置的关系 |
|---|---|---|
| 缺失的默认 profile 创建 | 60 秒 | 位于起桥前，独立计时 |
| `--dump-config` 行检查 | 20 秒 | 位于起桥前，独立计时 |
| 桥接进程 spawn → 收到 `bridge.ready` | 默认 15 秒，显式 1–600 秒 | `startupTimeoutMs` 传给 `waitUntilReady` |
| `bridge.initialize` 请求 | 30 秒 | 位于 ready 后，独立计时 |

超过就绪窗口时报 `DSH bridge did not become ready within <n>ms`，并在同一错误里提示在插件设置中调整 `Startup timeout`（1–600 秒）后重试；等待已经设为 600 秒上限时，错误改为说明桥接可能另有故障，不再建议继续调高。随后走桥接清理路径。Provider 状态诊断会列出当前生效的桥接启动等待（默认值或插件设置），可用 `paseo provider diagnostic dsh-pi` 核对保存的值是否生效。收到 ready 仅结束就绪等待，后续初始化和会话打开仍须完成。连接关闭会等待已接收的启动完成并清理取得的桥接，因此较长就绪等待也可能延长连接关闭。插件卸载、宿主断开或终止信号会先取消尚未完成的启动，终止自己创建的启动进程并等待临时目录清理；已完成启动的桥接仍由 Provider 的既有关闭路径释放。

Paseo 的以下固定版本在 `packages/server/src/server/plugins/runtime.ts` 中为 `provider.connect` 与普通插件 RPC 设置 30 秒外层时限：

| Paseo 版本 | 固定源码 |
|---|---|
| 0.16.0 | [runtime.ts](https://github.com/getpaseo/paseo/blob/v0.16.0/packages/server/src/server/plugins/runtime.ts) |
| 0.21.2 | [runtime.ts](https://github.com/getpaseo/paseo/blob/v0.21.2/packages/server/src/server/plugins/runtime.ts) |
| 0.22.4 | [runtime.ts](https://github.com/getpaseo/paseo/blob/v0.22.4/packages/server/src/server/plugins/runtime.ts) |
| 0.23.2 | [runtime.ts](https://github.com/getpaseo/paseo/blob/v0.23.2/packages/server/src/server/plugins/runtime.ts) |

这些版本中，已连接的 `session.open` 事件路径没有同类外层计时器。目录发现经 Provider connect，子代理设置读写经普通插件 RPC；它们可能先触及宿主的 30 秒时限，不能用 600 秒设置承诺端到端等待。首次连接超过 30 秒时，宿主会在插件等待窗口结束前报 `Plugin provider connection timed out`，这条消息不点名 `Startup timeout`；更大的设置只对连接建立后的新桥接生效。RPC 超时不保证取消底层 task，子代理设置保存可能稍后提交，重试前应重新读取并核对当前状态。

插件启动的每个 dsh 进程（建 profile、`--dump-config` 行检查、起桥、`--version` 探测）都经 `spawnDsh`（`server/dsh-spawn.ts`）启动，它用 `resolveDshSpawn` 定出最终的 `command` / `args` / `env`。非 Windows 平台原样透传。Windows 上 npm 只为 `dsh` 生成 `dsh.cmd` / `dsh.ps1` 包装脚本：Node 不经 shell 不按 PATHEXT 找 `.cmd`、也拒绝直接 spawn `.cmd`，`.ps1` 包装脚本在 stdin 为管道时等 EOF 才启动。命令解析到这类包装脚本（显式路径，或按大小写不敏感的 `PATH` 查找、同目录无 `dsh.exe`/`dsh.com`）时，按包装脚本所在布局改为执行它内部执行的命令：

- npm：包装脚本目录下有 `node_modules/@deepseek-ai/dsh/lib/bin.js` 时执行 `node <bin.js> <args...>`，包装脚本旁有 `node.exe` 时用它。
- DSH Desktop：包装脚本是 `<安装目录>\resources\runtime\cli\bin\dsh.cmd`（Desktop 菜单 Manage dsh Command… 注册进用户 `PATH` 的那个），或命令直接指向 `<安装目录>\DeepSeek Harness.exe` 时，以 `ELECTRON_RUN_AS_NODE=1` 执行 `DeepSeek Harness.exe --expose-internals <安装目录>\resources\app.asar\dsh\node_modules\@deepseek-ai\dsh-desktop-host\lib\cli.js <args...>`。这个 CLI 与 npm dsh 是同一实现（`runCli`），版本与 Desktop 相同，共用 DSH home。

Paseo 在调用插件之前就按 `PATH` 解析注册的 `command`，找不到就报 `dsh not found on PATH`。所以 Windows 上 `PATH` 里没有 `dsh`、而 Desktop 装在默认位置 `%LOCALAPPDATA%\Programs\DeepSeek Harness` 时，插件加载时注册的 `command` 是 Desktop 的 `DeepSeek Harness.exe`（`defaultDshCommand`），否则是 `dsh`。不经 Paseo 解析的启动（没有 `launch`）同样在 `dsh` 找不到时回退到这个位置。`PATH` 上的 dsh 始终优先于 Desktop。其余情况（`.exe` 等真实可执行文件、识别不出的布局）原样透传。不用 `shell: true`：参数会失去转义，`kill()` 也只杀到 `cmd.exe`。

桥接子进程的环境以 `launch.env` 为底（没有 `launch` 时用 `process.env`），再叠加会话环境变量。`status()` 对同一请求的 `launch` 套用同一顺序，对解析出的命令加参数运行 `--version`，结果按命令与参数缓存，探测使用 `launch.env`。无法运行时返回不可用，并提示安装 dsh、设置 `agents.providers.dsh-pi.command`、在插件设置页填写 `dsh executable` 或设置 `PASEO_DSH_EXECUTABLE`，然后重启 Daemon；`major.minor` 线与插件不一致时返回可用并附与会话时间线相同的警告。

### 子代理模型设置

`shared/subagent-settings.ts` 定义设置页 RPC；`server/subagent-settings.ts` 为每次读写启动并关闭独立桥接。启动参数沿用 Provider 发现时 Paseo 解析出的 command、args 和 env，再按现有优先级应用插件设置。草稿 token 绑定有效命令、参数、DSH home 和 profile，切换配置源后拒绝旧草稿。

`server/dsh/subagent-settings.ts` 使用 `settings.describe`、`configEditor.configuration` 和 `settings.mutate` 读写 DSH 的 `subagent-model-selection-settings`，不在 Paseo 设置中保存第二份列表。桥接初始化时，只有原始有效配置没有显式的子代理模型设置（包括 `defaultModel`） 才默认选中当前成功返回的全部模型并开启；目录为空时不写，部分提供方失败由页面列出。已有配置保留，新增模型不自动加入。缺少原生可写设置的 profile 返回不支持；初始化失败不影响普通会话，但设置页显示错误。

每次写入同时保存开关和精确的 provider/model 列表。跨桥接的 token 是配置内容与源文件身份的 hash；保存先比较 token，再用当前桥接的 DSH revision 写入，由 DSH 文件锁内的重读与 revision 检查处理并发修改。DSH 在每次委派时读取生效的设置。设置通过 profile 传播到各会话进程，保存成功和其他进程读到新值之间可能有延迟。

### 从 DSH Desktop 导入模型

`shared/model-import.ts` 定义预览、写入和刷新三个设置页 RPC。预览和写入复用 Paseo 已解析的启动设置。插件还未观察到该设置时，预览先尝试查询 Provider 可用性，仍未取得则提示打开 Paseo 的模型列表再试。预览版本绑定到生效的启动设置。预览和写入使用轻量桥接，跳过 profile 创建、子代理选模初始化和目录构建。

写入成功和显式刷新都会更新模型目录代次。目录缓存键包含代次，复用的 Provider 连接在下次查询时只重开短期目录桥，活动会话桥接继续运行。客户端在写入后另调 `model-import.refresh`，复用 `refreshLaunch(paseo)` 刷新 Paseo 模型目录。刷新和桥接关闭异常分别处理，写入成功仍按成功报告。

`server/dsh/model-import.ts` 通过实际 DSH 安装的 `parseEntryYaml` 只读解析同一 DSH home 下的 Desktop patch，提取 `llm-pi-ai.providers` 和 `@deepseek-ai/dsh-llm-pi-ai/provider` 插入行。动态表达式不会执行。含动态表达式、字面密钥、请求头或 URL 用户信息、查询、片段的源条目不可导入。凭证服务只用于查询可用状态，RPC 不返回凭证值或掩码。源与目标指向同一文件时拒绝导入。共享 home patch 覆盖 `llm-pi-ai`、目标的 `llm-pi-ai` 使用动态表达式或自定义插入行时，拒绝整体导入。目标或 home patch 的单独 provider 行只阻止对应路由。缺少解析器或可写配置时，预览显示不可用。

合并底稿使用 `configEditor.configuration()` 返回的原始配置。供应商级字段或模型目录类型有冲突时保留原条目，防止改变已有模型的端点等配置。匹配的显式列表按模型 ID 合并，覆盖冲突模型需明确确认。重复导入无变化时跳过写入。`configEditor.edit` 加锁后调用验证回调，重读 Desktop 源文件、目标 profile 和 home patch，按预览版本拒绝已更改的配置。DSH 完成校验、原子替换、失败回滚与热加载。错误通过固定分类返回，原始 YAML 与 DSH 错误留在边界内。替换 `llm-pi-ai` 的 `config` 节点可能丢失块内注释。 [导入步骤](plugin-guide.md#复用其它-profile-的第三方模型)

### 漂移防护

DSH 内部契约随版本变化。桥接启动有两道检查，任一失败都使连接失败并写明原因：

- **profile 行检查**：profile 就绪后运行 `dsh --profile <profile> --dump-config`，断言禁用清单里的每一行（`web-startup`、`webserver`、`web-runtime`、`connection`、`api-remotes`）都在输出中；缺行时报错，点名缺失的行与 dsh 版本。禁用不存在的行不会报错，改名后的行会让浏览器界面与桥接并存，所以必须先断言。dump 失败或无输出时没有证据，检查放行，由真正的启动报告错误。
- **握手检查**：`bridge.initialize` 的 `missing` 列出桥接依赖而 DSH 未提供的服务与方法（`agents.get/create/resume`、`sessionQuery.listSessions/readSession/observeSession`、`agentPresets.list/resolve/mount/select`、`llm.listProviders/listModels`），插件据此拒绝连接并列出缺项和 dsh 版本。字段缺省表示没有缺项，`protocolVersion` 保持 1。

其他行是否也监听 `approval/request` 与 `user-questions/request`，无法从配置输出静态判断，Cordis 也不提供监听者枚举，因此不检查；真实 dsh 的审批与问答往返由 `server/e2e-interaction.test.ts` 覆盖（需要 `DEEPSEEK_API_KEY` 与可运行的 `dsh`，否则跳过）。

## 桥接资源

`server/dsh/bridge.ts` 构建为 `dist/dsh-bridge.mjs`，同时生成嵌入服务端 bundle 的源码字符串。启动器把该资源写入专用临时目录，再通过绝对路径加载。资源定位不依赖 Paseo Daemon 的工作目录。

构建依赖由 `package-lock.json` 固定；生成的桥接模块随源码提交并包含在 npm 包中，安装时不运行构建。桥接使用 Node 内置模块、DSH 已加载的服务，以及从实际 DSH 安装中解析的官方模型选择 helper；不额外安装另一份 DSH 运行时。

## 协议

stdio 使用只按 LF 分帧的 JSON-RPC 2.0（行尾 CR 剥离，U+2028/U+2029 保留在帧内）。stdout 承载协议，诊断写入 stderr；dsh 自身也会往 stdout 写日志行（例如模型目录加载完成的提示），客户端对解析不出协议对象的帧只在 stderr 记录长度与摘要后跳过，不算协议失败。握手检查插件自己的 `protocolVersion`；该版本与 DSH 包版本相互独立。

| 请求 | 用途 |
|---|---|
| `bridge.initialize` | 确认桥接版本与能力（含 profile 是否支持 `teamMode`），初始化未配置的子代理模型列表，读取模型和 preset 目录 |
| `subagent.settings.read` | 读取原生子代理设置、模型目录及加载失败的提供方 |
| `subagent.settings.save` | 校验草稿版本并原子保存子代理开关和模型列表 |
| `model-import.preview` | 只读预览 Desktop profile 的供应商/模型、冲突与凭证状态（轻量桥接，不写配置） |
| `model-import.apply` | 校验预览版本并通过 DSH 原生设置一次合并选中的 `llm-pi-ai` 供应商/模型 |
| `session.list` | 查询原生持久会话摘要，支持 `cwd` 过滤、`query` 标题/ID 匹配与 `limit` 截断；标题折叠只作用于返回的行并按桥接进程缓存 |
| `session.read` | 只读读取原生历史 |
| `session.open` | 创建会话或通过 DSH 官方恢复接口接管会话；新会话可带 `teamMode`，恢复会话沿用原生持久选择 |
| `session.prompt` | 将用户输入（文字、图片、文件）交给对应 agent |
| `session.steer` | 向活动回合补充引导输入；可带 `clientMessageId`，桥接据此把提交该输入的 `user/message` 与宿主已提交消息关联 |
| `session.configure` | 修改当前会话的模型、preset、思考、权限与 Agent Teams 选择 |
| `session.rename` | 设置原生会话标题 |
| `session.commands` | 列出会话可用的 DSH 命令与用户可调用技能 |
| `session.command` | 通过 DSH 命令服务执行一条已注册命令 |
| `session.cancel` | 取消当前工作 |
| `session.can_stop_runtime` | 只读检查当前会话运行时能否安全释放，返回 `{ canStop }` |
| `session.jobs.list` | 查询当前根会话、已跟踪本地子代理及无主共享的 DSH 后台任务列表 |
| `session.jobs.output` | 以非消费方式按绝对字节偏移读取指定任务的保留输出分片 |
| `session.jobs.kill` | 以 `cancelled by the user` 为原因停止指定任务并立即刷新任务列表 |
| `session.close` | 释放会话和写租约 |
| `interaction.respond` | 回复审批或用户问答 |
| `bridge.shutdown` | 清理运行时并结束桥接 |

持久事件、实时 assistant stream、agent 状态、用量、后台任务列表和交互请求使用不同通知。持久事件负责重放和最终事实；实时流负责逐步显示正文、思考和工具参数，不能以历史日志通知替代。`session.event` 通知在携带已关联 steer 输入时，信封上多一个可选的 `clientMessageId`；该字段只随通知传递，不写入 DSH 会话。`session.jobs` 通知监听 `ctx.jobs.events` 的生命周期变化（忽略纯输出事件），按根会话以 100 ms 窗口合并推送，避免短耗时前台 `bash` 调用引起界面闪烁。

### 后台任务观测与控制

`shared/background-jobs.ts` 定义 `dsh.jobs.summaries`、`dsh.jobs.agent`、`dsh.jobs.output` 三个插件订阅与 `dsh.jobs.stop` RPC。`index.server.ts` 注册订阅处理器。

`server/provider.ts` 在 `session.open` 阶段从宿主传入的 `config.env` 读取 `PASEO_AGENT_ID` 与可选的 `PASEO_WORKSPACE_ID`，以本次打开分配的 `session.paseoId` 作为 `runtimeId` 向 `server/background-jobs.ts` 的 `BackgroundJobsHub` 登记会话桥接，并在打开失败、会话关闭、桥接故障与连接关闭四条退出路径上按 `runtimeId` 精确注销（不会误删重开后的新代次）。输出订阅与停止请求都携带 `(agentId, runtimeId, jobId)` 围栏，且直接访问当前活动桥接而不排入 `session.lane`，既防止旧弹层或常驻面板的迟到停止命中重载后的新桥接，也能在模型回合运行期间立即停止任务。输出预览仅在前端弹层展开某行或常驻日志面板选中可读任务时按 250 ms 间隔与 `session.jobs` 事件唤醒拉取 `session.jobs.output`，在服务端裁剪并保持最新的 32 KiB 文本快照；无输出订阅时不产生额外轮询。

## Paseo 呈现契约

- 模型和 preset 目录通过 Paseo `catalog` 提供；模型只列出当前 profile 的 DSH `llm.listModels()` 实际返回的项，不补入未配置的默认模型。默认模型同样从可用目录中选择：配置的默认仍在目录中时保留它，否则优先同 provider 的第一个可用模型，再否则取目录第一个模型；新会话不发送目录外的模型，恢复会话沿用 DSH 记录的原生模型。模型目录优先展示该模型在 profile 中配置的默认推理档位，其次使用模型自身的默认档位。已提交的选择通过 `session.config` 回传。
- 用户消息与 `session.prompt_result` 回填同一个 `clientMessageId`，以合并客户端乐观输入。
- 工作中补充的输入（`session.steer`）也回填 `clientMessageId`：宿主先记录一条已提交消息，桥接在自己分配的消息 UUID 对应的原生 `user/message` 提交时于通知信封附上该 ID，两者合并为一条并保留原生 `messageId`，不产生第二条气泡。
- 桥接在 `agent.steer` 之前登记该关联，因此原生事件早于 RPC 回执也能命中。排队后被 DSH 丢弃的输入不产生原生消息，其关联在 DSH 的 `agent/inbox/discarded` 通知或会话关闭时清除。关联只随桥接存活、不写入 DSH 会话；历史回放只含原生 ID，因此从历史重建的时间线每条输入仍只有一行。
- 提示词内容按原顺序传给桥接：图片以 base64 经 `attachments.saveImage` 存为 DSH 图片块，上传文件由桥接按本机路径读取、经 `attachments.saveFile` 存为文件块；PR、issue、代码评审等上下文附件按 Paseo 的文字格式展开。当前模型的 `inputModalities` 不含图片时拒绝图片提示词。用户气泡以 `[image]`、`[file: 名称]` 标记附件。
- 回放历史时，`turn/end` 的失败原因显示为错误条目；`max-tokens`、`blocked`、`interrupted` 结束的回合在直播与回放中都显示为警告通知。
- `compaction/start` 与 `compaction/end` 显示为同一张压缩卡片（进行中 → 完成），`compaction/summary` 提供被压缩的 token 数；由命令发起的压缩标记为手动，失败另显示错误通知。
- Paseo 的 system prompt 在 agent `setup` 中以 agent 作用域的 `systemPrompt.section`（order 10100）追加；桥接按注册句柄核对正在执行的工具定义。确认服务器且能还原原始工具名的实时调用和审批附带 MCP 身份；恢复历史时沿用 DSH 记录的工具名。精确预批准在桥接审批钩子中生效；其他请求交给宿主裁决。
- 计划模式以设置开关呈现（会话存在 `/plan` 命令时）：开关执行 DSH `/plan` 或 `/plan off`，开关状态跟随 `plan/mode` 事件，包括计划被批准后 DSH 自行退出。`exit_plan_mode` 的 `plan` 参数投影为原生 Markdown 计划工具卡，实时与历史回放使用同一映射。单个、非多选、正文非空且有两个不同有效选项的 `plan-review` 问题使用原生计划审批，正文通过 `input.plan`、`metadata.planText` 和计划 detail 传递，批准标签由 `intent.approve` 指定。Approve 与 Keep planning 分别回复 DSH 原批准选项与另一选项；明确中断、普通拒绝和未知动作取消问题。桥接使用 DSH 原生问答取消错误格式，使计划工具结束当前回合，不将取消当成工具故障再次调用模型。其他问题组保留普通问答 UI；原生计划卡不另加文字反馈输入框。
- 会话任务清单由 DSH 持久事件 `todo/write` 映射为 Paseo 原生 `todo` 时间线条目，同时覆盖标准工具调用与 PTC `run_code` 子调用。外层 `id` 为 `todo:<seq>`，内层条目以去首尾空白后的 `content` 作为 `id` 与 `text`，保留 `pending`、`in_progress`、`completed` 三态与并发进行中项。
  - 连续顺序、内容与状态完全相同的快照跳过重发，非法快照静默忽略并保留上一份清单；`turn/start` 与 `turn/end` 不主动清空，仅在模型显式写入 `todos: []` 时发出空清单。子代理会话的 `todo/write` 仅投影到子会话自身时间线，不改写根会话任务计数；Agent Teams 共享任务板（`team/task` 与 `team_task_*` 工具）保持独立工具卡，不混入单会话 `todo` 流。
  - 精确名称为 `todo_write` 的运行中与成功调用不发出冗余工具卡。尚无非空工具名的流式 `tool-call-delta` 与无名工具块暂缓发卡，直至确定名称；尝试放弃或新尝试开始时清空未结算缓冲与未定稿流式继承。顶层 `todo_write` 报错时以含结果 `seq` 的展示 ID 发出失败工具卡并保留 `{ raw }` 包装（PTC 子调用错误沿用 `run_code` 展示）。压缩器对旧工具结果的单条替换只改变模型上下文，时间线保留原工具输出。
- Agent Teams 以会话设置开关呈现（仅当桥接初始化声明 `capabilities.teamMode`，即 profile 挂载 `agentTeams` 服务时）：会话空闲时开关写入 `session.configure` 的 `teamMode`，桥接调用 `agentTeams.setEnabled` 写入原生 `team/mode` 事件，并随 `team/mode` 事件同步当前值。新会话的 `session.open` 携带 `teamMode`：显式设置优先，未设置时使用设置页 `agentTeamsDefault`（未设置则沿用 profile 的 `agent-team` 默认值）；恢复会话不转发存储值，直接读取原生会话的持久选择。profile 缺少 `agentTeams` 时能力为假、不显示会话开关，新建会话时 Provider 不下发 `teamMode`；直接发给桥接的 `teamMode` 配置请求由桥接拒绝。
- 流式增量只携带本次新增文本与独立 item id，正文分片共用块级 `messageId`，由宿主的相邻合并拼接成同一条消息，避免重复传输累计全文。宿主把同一 id 的文本视为累计快照并按前缀切差额，非累计分片复用同一 id 会丢失重复缩进或相同前缀分片。定稿消息只补发流式尚未覆盖的尾部，并与流式分片共用 `messageId`。
  - `server/stream-coalescer.ts` 按会话桶做前沿直发 + 120 ms 窗口合并，根会话与子会话共用：`assistant_message` 按同 `messageId` 拼接、`reasoning` 按同块前缀拼接、`tool_call` 按 `callId` 只留最新状态，并把参数 JSON 解析延迟到 flush 时（`TimelineProjector.materializeToolCall`）。
  - 流结束、持久事件、状态切换、交互请求、子代理关联与会话关闭/故障前先强制排空对应会话的缓冲；未打开的子会话流只缓存在 `pendingEvents`，会话关闭或桥接失败时直接丢弃。
- 工具状态映射为原生工具卡片，审批和用户问答通过原生交互事件传递。`subagent` 与 `subagent_fork` 工具调用映射为 `sub_agent` 工具卡片（带预设或类型、描述及从工具结果提取的 `childSessionId`）。协商出 `session.subsession` 时，桥接按 `session/created` 与 `subagent/catalog` 跟踪归属当前根会话的子代理，排除 `origin: side` 的侧栏对话，过滤 `fork` 继承的前缀事件（`seq < inheritedEventCount`），在拿到 `subagent/descriptor` 或首个子会话事件时发出 `restoration: "parent"` 的子会话 `session.opened`（关联父工具调用 `toolCallId`、预设标题与任务描述），并转发子会话自己的 `timeline.item` 与 `session.turn`；历史回放按 `session.open` 返回的 `subagents` 快照恢复子会话时间线与终态。未协商 `session.subsession` 的宿主只保留父时间线上的 `sub_agent` 工具卡片。子会话投影剥离 DSH 自动追加的父 agent 回传指引尾部，并将父会话通过 `send_message` 发往子会话的中继消息还原为子会话用户气泡；子会话的 token 用量不覆盖根会话的用量读数。工具结果里的图片由桥接进程读出并写成内容寻址的文件，插件为每张图发一条 markdown 图片助手消息，Paseo 据此显示内联图片并提供打开已保存图片的入口。
- DSH 会话投影 `tokenUsage` 或 `contextPressure` 变化时以及回合结束时，桥接发 `session.usage` 通知，插件转为 Paseo 的 usage 事件：未命中缓存的输入、缓存命中输入与输出 token 是会话累计值，另带上下文已用与上限 token。上下文已用优先取 `contextPressure` 的 `projectedTokens`（压缩结束即更新），字段不存在时回退到最近一次请求的 `pressureTokens`。投影停止更新时剔除该项读数，其余投影继续上报。全零的初始值与未变的值不发送；DSH 不提供 `sessionProjections` 服务时不上报用量。
- 协商出 `session.metrics` 时，插件按 Paseo 0.17.2 起的提供方指标协议上报：完成回合的 `session.turn` 带 `Model`、`Elapsed`、`Tokens`（未命中缓存输入与输出）和 `Cache`（缓存命中比例）；会话级 `session.metrics` 带 `Turns`、累计 `Tokens` 和累计 `Cache`。计时取 DSH `turn/start` 与 `turn/end` 事件时间，prompt/command RPC 返回不参与；超过 2 秒宽限后上报为活动回合的命令只有出现真实 DSH `turn/start` 后才按该事件建立计时，没有 DSH 回合的合成命令回合不带 footer 指标，也不增加 `Turns`。turn token 是会话打开快照或回合起点累计值到回合结束累计值的差，没有可用基线时首条 token 读数作为基线。失败与取消回合不带 footer 指标，也不计入 `Turns`；`max-tokens`、`blocked`、`interrupted` 等带警告的结束按完成处理。DSH 缺 `cacheWriteTokens` 或读数不完整时省略对应行，不补零。`session.open` 的 `usage` 是打开时的整会话累计值；旧宿主未协商该能力时不发 `session.metrics`，`session.turn` 上新增的可选字段由旧宿主丢弃。
- 只将真实用户来源的消息显示为用户气泡，运行时注入的上下文和技能目录不冒充用户输入。
- 每个已开始的回合有且仅有一个完成、失败或取消终态。真实 DSH 回合的失败终态携带 `turn/end` 记录的 LLM 失败信息（消息、错误码、HTTP 状态与 request id）；合成命令回合因 RPC 失败时携带桥接或 RPC 的错误消息。
- 非 Paseo 发起的 DSH 回合（如 `/goal` 续跑、DSH 在同一运行期内连续消化的排队输入）以 `turn/start` 为起点上报为自主回合，由 `turn/end` 或 agent 转入空闲结束。
- DSH `permission/preset` 事件（`/permission` 或其他来源）同步更新 Paseo 的权限设置。
- 斜杠目录通过 `session.commands` 提供，会话打开、回合结束和命令执行后刷新；同名时已注册命令优先于技能。已注册命令经 `session.command` 执行，该请求使用 30 分钟独立时限。命令在 2 秒宽限内返回时沿用原有行为：返回时 agent 仍在运行（如 `/plan <消息>`）则作为本次输入的回合上报，否则按不产生回合的命令完成。超过 2 秒仍未返回时，插件先把它上报为活动回合（`dsh-command-<clientMessageId>`），让 Paseo 的发送请求结束并保持可停止；随后 RPC 完成、失败或取消时恰好结算一次并刷新命令列表。若期间收到真实 DSH 回合信号（`turn/start`、`turn/end` 或 `running` 状态），按真实 DSH 回合上报 `Turns`；出现 `turn/start` 时按该事件时间上报 footer 指标；命令 RPC 失败时若已观察到真实 DSH 回合，不用合成回合覆盖终态，仍由 `turn/end` 或 `idle` 结算。没有 DSH 回合的合成命令回合不计入回合指标，RPC 返回 `kind:"error"` 的预期失败按回合完成结算，错误文本由已有的 `command/done` 通知展示。命令已提前上报、其 RPC 尚未结束且尚无真实 DSH 回合时拒绝 steer，也拒绝新的普通提示；停止合成命令回合会立即结算为取消并释放该命令，无需等待被中止的命令 RPC。宽限窗口内取消请求尚未返回时也会先确认活动回合：取消成功即结算取消，取消失败则清除取消标记并按命令结果结算。超时后尽力发送带 5 秒上限的 `session.cancel`（取消请求失败也不影响结算），并按是否已请求停止结算为取消或失败。其 `command/run` 显示为用户输入，`command/done` 的结果文本显示为通知。技能调用作为以 `/<技能名>` 开头的普通用户消息发送，由 DSH 注入技能正文。
- 协商出 `timeline.plugin` 时，`TimelineProjector` 把计划模式、权限预设和目标变化投影为 Paseo 插件时间线条目（`pluginId` 为 `paseo-dsh-direct`，即 `paseo-plugin.json` 的 id，不是 provider 标识 `dsh-pi`；版本 1；契约与 zod schema 在 `shared/timeline-cards.ts`，客户端渲染见 [客户端架构](client-architecture.md)）。未协商该能力时不发这些条目，也不退化成通知。直播与历史回放走同一个 `projectEvent`，条目 id 由事件 `seq` 派生（`plan-mode:<seq>`、`permission-preset:<seq>`、`goal:<seq>`、`goal-continue:<seq>`），重复回放不产生重复条目。
  - `plan-mode` `{active}`：仅当值与投影器已知值不同时发出，初始已知值为关闭。
  - `permission-preset` `{preset}`：投影器见到的第一条 `permission/preset`（会话初始化时必有）只作基线；之后仅在预设变化时发出。
  - `goal` `{operation, objective?, round?, maxRounds?, reason?}`：每个 `goal/change` 操作（create、edit、pause、resume、complete、block、clear）发一条，但 `/goal` 命令执行期间（`command/run` 名为 `goal` 到对应 `command/done` 之间）产生的变更不发：DSH 已在该命令自己的输出里报告了结果（Goal created/updated/paused/resumed/cleared）。模型的 goal 工具和回合驱动器（含 complete、block、自动暂停）产生的变更不在命令执行期间，照常发条目；`objective` 取目标本身，`clear` 取按目标 id 记住的目标，`block` 的 `reason` 取 `blockedReason.message`。来源为 `goal` 且 `round >= 1` 的 `user/message`（目标自动续跑）发 `operation: "continue"`，带记住的目标与上限；`round` 为 0 的初始目标消息不发条目。条目不改变该消息本身的显示与隐藏。
  - 不回放历史就恢复会话时，`seed(events)` 用 `session.open.events` 无声地写入已知的计划模式、权限预设和目标，使第一条直播变化与正确的旧值比较。

## 历史与一致性

Paseo 的 Import session 入口查询 DSH 原生历史。Provider 持久化数据保存原生 DSH session id；恢复沿用同一身份与存储。

历史查询使用官方只读接口，写入通过 agent 的恢复与生命周期接口。DSH 写租约负责排除同时写入：被另一个 TUI 或进程占用的会话不能强行接管。

权限选项来自官方 permission preset 目录。会话级切换沿用 DSH `/permission` 命令，写入原生会话事件，不修改全局默认值。`danger-full-access` 的 `never` 审批策略表示不发起审批，并非自动允许所有需要额外授权的操作。

## 空闲运行时回收

Provider 在连接和会话层协商 `session.can_stop_runtime`。宿主在确认会话可回收且达到空闲时限后可以释放可恢复运行时。查询只判断能否释放，实际关闭仍由宿主发起。已失败或已开始关闭的会话直接回答可停止，不让故障 bridge 永久钉住运行时；其余会话按下一段的检查决定。

Provider 先确认会话已就绪、开启持久化且没有活动回合、分发、交互或进行中的操作，再请求桥接检查 DSH 内部工作。关闭桥接会退出整个 DSH 进程，因此 `server/dsh/runtime-safety.ts` 检查该进程内全部 agent 的执行状态、inbox、活动目标及已注册调度，并对每个活动 agent 分别调用 `jobs.list(agent.id)`（补充检查 `jobs.list()`）覆盖主会话、子代理、自定义 profile 自行启动的工作以及无主任务；桥接还按全进程 `jobs.events` 维护尚未结算的任务集合，覆盖 agent 已注销但任务仍在收尾的窗口。调度检查读取完整的 `schedule.catalog()`；只有全部条目处于 `paused` 或 `ended` 且无正在执行的任务才放行。服务存在但查询不可用时保留进程。`subagent/start` 到 `subagent/end` 之间的全部原生子代理运行也阻止回收，包括不在本地 agent 表里或无法归属会话的外部后端。子代理完成通知送达父会话、收尾结束后才解除该项保护。

桥接的必需检查接口（如 `agents.list`、`jobs.list` 与 agent inbox）缺失、读取失败或仍有工作时返回 `canStop: false`，不影响普通会话。Provider 在查询结束后重新核对会话及活动状态；查询期间出现新活动时不放行。超时、无效响应与查询失败均不能作为安全停止的依据。成功仅回复同名事件及原请求和会话标识，不另发 `request.completed`。

Paseo 提供的每 agent 工具和会话打开钩子注入的 MCP server 统一进入 `session.open.config.mcpServers`，沿用本插件的 MCP 挂载与 `toolPolicy` 预批准路径。插件无需另一套工具传输协议。

## 关闭与错误

连接关闭会等待已接收的会话启动请求与已取得的桥接完成清理；启动过程中取得的桥接同样关闭，并发关闭共享同一个清理 promise。每个会话桥接在创建时登记到所属连接，连接关闭会关闭全部已登记桥接，不依赖会话映射的瞬时内容。桥接故障后会话仍保留在映射中，供宿主查询安全停止；同一 id 再次打开时先静默关闭旧 bridge，再创建新 bridge。失败会话的关闭请求不再发给已断开的 bridge。插件 worker 经正常退出或未捕获异常退出时，仍在运行的 bridge 子进程统一收到 `SIGKILL`；硬杀宿主时依靠子进程读到 stdin EOF 后自行退出。

请求超时、协议失败和进程退出须结束挂起请求。关闭时先请求桥接释放 agent、等待持久化清理；无法正常退出的子进程采用有界终止。活动回合、工具和交互不能在进程退出后保留永久运行状态。

插件卸载、宿主 IPC 断开（`disconnect`）与终止信号（`SIGTERM`、`SIGINT`）共用 `index.server.ts` 的清理路径：取消未完成的桥接启动、释放后台任务订阅与状态（`BackgroundJobsHub.dispose`）、收尾子代理设置桥接、关闭全部已建立的 Provider 连接，并等待正在建立的连接结束（启动取消后晚到的连接会立即关闭），以释放会话写租约。宿主断开或收到终止信号时，插件 worker 在清理完成后主动退出，最多等待 10 秒；正常卸载由宿主调用同一清理函数，清理完成后由宿主结束 worker（理由见 [断开清理决策](../.agents/notes/implemented/bug-fix/2026-11-19-close-bridges-on-worker-disconnect.md)）。

空闲回收的取舍见 [安全停止决策](../.agents/notes/implemented/architecture/2026-10-31-paseo-idle-runtime-safety.md)，桥接与 profile 的其他理由见 `.agents/notes/implemented/`；行为验收见 [Alpha 验收规范](alpha-acceptance.md)。
