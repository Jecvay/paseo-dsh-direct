# 插件开发与验证

## 开发环境

使用 npm、Paseo 0.16.0 及以上，以及已安装的 dsh 0.4.x。dsh 0.4.0-rc.1 的 npm 版本要求 Node 满足 `^24.22.3 || >=26.13.1`。具体实测版本与边界见 [兼容性说明](compatibility.md)。

```bash
npm ci
npm run setup:hooks
npm run verify:generated
npm run typecheck
npm test
npm run verify:package
npm run verify:notes
npm run verify:docs
```

`build` 编译 DSH 桥接并生成供服务端导入的源码模块。生成物随仓库提交，也包含在 npm 包中，安装时不运行插件级构建；任何进入 bridge bundle 的源码（含其 import）或版本号变化后，运行 `npm run build` 并提交两个生成文件，`verify:generated` 检查它们与源码一致。`verify:package` 从 npm tarball 安装并检查产物。CI 与 Publish 执行同一组检查。

## 目录与导入

- `index.server.ts` 注册 Provider，`server/` 包含 Node 端实现。
- `server/dsh/` 在 DSH 子进程内部执行，通过官方 `ctx` 服务访问运行时。
- `index.client.tsx` 和 `client/` 仅使用跨端接口，不能调用 Node 或 DOM API。
- `shared/` 只包含跨端类型与纯协议定义。
- `scripts/` 是开发与构建工具，不由前端导入。

Paseo 编译器检查客户端、服务端和共享模块边界。分层 TypeScript 检查用于尽早发现类型错误；仅有 TypeScript 文件后缀不能保证跨端兼容。

## Provider 事件约束

1. `send()` 接收请求，结果通过 `onEvent()` 发出；响应携带对应的 request id。
2. `catalog` 描述创建会话前的模型与模式选择；`session.config` 表示该会话实际提交的配置。
3. 用户消息回填 `clientMessageId`，与 `session.prompt_result` 对应。
4. 正文与思考逐片发送新增文本，每片使用独立 item id；正文分片共用块级 `messageId`，由 Paseo 合并相邻分片。定稿只补发尚未流出的尾部；没有流式记录的历史消息发送全文。
5. 每个 started turn 恰好有一个终态；进程崩溃也必须终结活动回合、工具和交互。
6. Provider 只声明实际实现的能力；不支持的输入明确失败，不静默丢弃图片、配置或交互。
7. `session.can_stop_runtime` 仅在协商出该能力时处理。成功回复同名事件，带原 `requestId`、`sessionId` 与布尔值 `canStop`；失败回复 `request.failed`，不回复 `request.completed`。查询不停止进程、不取消任务、不修改会话。
8. 空闲查询同时检查 Provider 和 DSH 内部工作，查询期间出现新活动时拒绝回收。缺少必需检查接口、响应不合法或超时都不能被当成可安全停止。连接关闭仍须等待启动中的会话和桥接完成清理。

## 本机安装

在项目目录完成检查后执行；仅当改动进入 bridge bundle 的源码（含其 import）或版本号时，先运行 `npm run build` 并提交生成物。

```bash
paseo plugin install "$PWD"
paseo plugin ls
paseo provider models dsh-pi
```

若已启用的插件仍显示 `disabled`，请在 Paseo 的 `config.json` 中将 `pluginsEnabled` 设为 `true`，然后执行 `paseo daemon reload`。保留配置文件中的其他字段。

插件和 Provider 是两个标识：插件管理使用 `paseo-dsh-direct`，会话操作使用 `dsh-pi`。本地源码更新后，只有改动进入 bridge bundle 的源码或版本号时才需要重新构建；其余改动直接重载：

```bash
paseo plugin reload paseo-dsh-direct
```

Git、npm 与注册表安装都通过 `paseo plugin update paseo-dsh-direct` 更新；注册表安装跟随展示页固定的已审核版本，展示页更新后才会前移。安装固定版本时使用已发布的 Git tag 或 commit；本地构建成功不代表远端已存在同名 tag。

重载或激活更新会停止旧插件及其 Provider 连接，当前回合也会中断。若当前 agent 正由 `dsh-pi` 驱动，应从会话外的终端执行更新或重载；持久会话随后可以恢复，但正在执行的工具不能据此视为完成。源码加载用 `paseo plugin reload`，无需为此重启整个 Daemon。

CLI 更新请求超时或连接中断时，先核对 Daemon 的实际结果，不立即重装：

```bash
paseo plugin ls --json
paseo plugin logs paseo-dsh-direct
paseo provider diagnostic dsh-pi
```

`currentRevision` 已是目标版本、插件状态为 `running`，且 Provider 诊断可用，表示安装与发现检查通过；真实对话仍需另测。CLI 等待结束不等于 Daemon 已停止构建，是否重试以插件状态和日志为准。

## 发布验证与排障

发布流程以 [AGENTS.md](../AGENTS.md#日常-ops) 和 `.github/workflows/publish.yml` 为准。发布前逐项核对 [Alpha 验收规范](alpha-acceptance.md)。维护分支只使用 `rel/<major.minor>`；发布 PR 分支使用不匹配 `rel/*` 的名称，避免与维护线的发布触发规则混淆。

Publish 成功后，分别核对 npm 的版本、dist-tag 和远端 tag（将 `X.Y.Z` 换为本次版本）：

```bash
npm view paseo-dsh-direct@X.Y.Z version dist-tags --json
git ls-remote --tags origin refs/tags/vX.Y.Z
```

若 npm 尚未查到新版本，先查看 Publish 日志中的发布与推送 tag 结果，再重新查询；节点同步延迟可能短暂返回旧信息。不要仅因一次 `ETARGET` 或旧 `latest` 结果就再次发布。

版本已存在但 dist-tag 不正确时，重新运行对应分支的 Publish：工作流用 `npm dist-tag add` 校正 `latest` 或 `dsh-<major.minor>`，不重复发布同一版本。工作流为 OIDC dist-tag 操作升级 npm；现行实现要求 npm 11.21 及以上。Trusted Publisher 的 Allowed actions 需允许 `npm publish` 和 `npm dist-tag`。

删除误发 dist-tag 若在 OIDC 下报 `E401`，可由维护者使用交互式 npm 登录与网页授权后执行 `npm dist-tag rm <package> <tag>`；不要因此添加长期令牌或改动正确的 dist-tag。

## 运行配置

同时安装多个 DSH 插件时，可在本插件设置页打开「在 Provider 名称中显示插件作者」。开关默认关闭，开启后当前宿主显示 `DeepSeek Harness (Jecvay)`。如果宿主已为这个 Provider 配置其他名称，设置页保留该名称并禁用开关。

默认启动 `dsh --profile paseo-dsh-direct`，使用 Daemon 可见的 DSH home（`$DSH_HOME`，未设置时为 `~/.dsh`）与凭证。默认 profile 的目录不存在或为空时，插件执行一次 `dsh --profile paseo-dsh-direct --from-default-profile web --dump-config`。目录非空但缺少 `package.json` 时，插件报错并保留目录。模型路由、默认模型和权限预设保存在生效 profile 的 `cordis.patch.yml`。在 Paseo 的 **Settings → Plugins** 打开插件设置页可修改 `Executable` 和 `Profile`。留空使用默认值，同项环境变量优先。连接设置对新启动的桥接生效。

| 环境变量 | 用途 |
|---|---|
| `PASEO_DSH_EXECUTABLE` | DSH 可执行文件路径；设置后优先于设置页和下面的 Paseo 配置 |
| `PASEO_DSH_DIRECT_PROFILE` | 改用另一个已存在的 web 模板 profile，默认 `paseo-dsh-direct`（早先的 `paseo` 存在时沿用）；优先于设置页；指定的 profile 缺失时直接报错，不自动创建；不能使用 `desktop` 或非 web 模板 |
| `PASEO_DSH_PROFILE` | 早先版本的 profile 变量名，仍然生效；与 `PASEO_DSH_DIRECT_PROFILE` 同时设置时以后者为准 |

早先版本把 profile 建在 `$DSH_HOME/profiles/paseo`（默认 `~/.dsh`）。若该目录仍是 web 模板组成、且没有装 `dsh-paseo-bridge` 或 `@deepseek-ai/dsh-paseo` 这两个已知的其他 Paseo-to-DSH 适配器 bridge bundle，升级后插件继续使用它，不需要迁移；manifest 读不出或组成属于已知其他适配器时插件改用新默认名，并向 stderr 说明。要让本插件改用独立名字：

1. 在与 Daemon 相同的 `DSH_HOME` 下操作（未设置时用 `${DSH_HOME:-$HOME/.dsh}`）。若 `$DSH_HOME/profiles/paseo-dsh-direct` 不存在，运行 `dsh --profile paseo-dsh-direct --from-default-profile web --dump-config` 创建它；`--from-default-profile` 会替换并清空已存在的目标 profile，不要对已有目录执行。插件已经自动创建过新 profile 时跳过这一步。
2. 把 `$DSH_HOME/profiles/paseo/cordis.patch.yml` 复制到新 profile 的同名文件（旧 profile 没有这个文件时跳过）；模型路由、默认模型与权限预设都在这里。
3. 旧 profile 里用 `dsh plugin --profile paseo add` 装过额外插件时，改用 `dsh plugin --profile paseo-dsh-direct add` 装进新 profile。

旧目录保留可回滚；确认新 profile 正常后再自行删除。

### 复用其它 profile 的第三方模型

在 Paseo 的 **Settings → Plugins** 打开本插件设置页，在「从 DSH Desktop 导入」点击「预览」。导入仅支持与 Paseo Daemon 使用同一个 DSH home 的 Desktop 配置，源文件是该 home 下的 `profiles/desktop/cordis.patch.yml`。预览只读取源配置，默认不选任何项目。勾选需要的供应商或模型并确认，插件将选中项合并到生效 profile 的 `llm-pi-ai`。

- 供应商设置相同且双方都有显式模型列表时，按模型 ID 补充缺失项。同 ID 的模型配置不同时，需明确确认才会替换冲突模型。供应商级设置（如端点）不同，或一边使用内置目录、一边使用显式列表时，预览显示不能合并，保留目标供应商。新供应商若使用内置目录，按供应商整项导入。
- Desktop 源文件、凭证存储、默认模型和权限均保留原样。导入沿用 `apiKeyEnv` 引用，预览只显示凭证可用状态。凭证缺失时仍可导入，先在 DSH 配置凭证，模型才会出现在 Paseo 的列表中。
- 含动态表达式、字面密钥、请求头或带用户信息、查询参数、片段的 URL 的来源显示不可用。共享 home patch 覆盖 `llm-pi-ai`、目标配置含动态表达式，或其他 provider 行占用同一路由时，按预览提示处理。技术边界见[服务端架构](server-architecture.md#从-dsh-desktop-导入模型)。
- 如果目标配置文件是符号链接，请直接编辑链接指向的文件。
- 预览只显示端点的协议与主机，导入会保留原地址。如果供应商把密钥放在网址路径里，请在目标配置中手工设置该供应商。
- 预览后源文件、目标 profile 或 home patch 有变动时，重新预览后再导入。导入时请先完成对配置文件的手工编辑。手工编辑器与脚本可能绕过 DSH 文件锁。写入成功后 Paseo 单独刷新模型列表，刷新失败时可只重试刷新。DSH 可能热加载配置，目标 `llm-pi-ai` 配置块内的注释可能丢失。

**手动合并**。从其他 profile 复用模型时，可手工合并：

1. 先确认 Paseo daemon 实际使用的 DSH home（其环境里的 `$DSH_HOME`，未设置时为 `~/.dsh`）以及当前生效的 profile：默认是 `paseo-dsh-direct`，沿用旧 `paseo` 时是 `paseo`，也可能是设置页 `Profile` 或 `PASEO_DSH_DIRECT_PROFILE` 指定的 profile。若该 profile 还不存在，注意插件只自动创建自己的默认 profile：自定义 profile 名要在 Daemon 的 `DSH_HOME` 下运行 `dsh --profile <profile> --from-default-profile web --dump-config`；`web` 这类官方内置 profile 运行一次 `dsh --profile web --dump-config` 即可初始化。然后把需要的条目（通常是 `llm-pi-ai` 的 provider 配置和 `agent-default-model`）从 Desktop 或其它 profile 合并进生效 profile 的 `cordis.patch.yml`，保留目标文件里已有的条目。不要整份覆盖目标文件，不要复制 profile 目录或 `package.json`，也不要复制 desktop/UI/CUA 专用行。同名 patch 条目会整体替换该行 `config`；目标文件已有 `llm-pi-ai` 时，把所有需要的 provider 合并进同一个 `providers` 映射。
2. 在 DSH 模型设置页保存过的密钥位于同一 DSH home 下的 `.credentials.yaml`，该 home 中的 profile 可直接使用，不必再导出环境变量。如果 Desktop 与 Paseo daemon 使用不同的 DSH home，这个文件不共享：需要在 daemon 的 home 里也保存密钥，或让两边使用同一个 home。未存入该文件的 `apiKeyEnv` 引用会回退到环境变量（或 DSH home 下的 `.env`），须保证 Paseo daemon 环境可见。DSH 0.4 不再提供部分旧的内置模型，旧配置若报模型错误需要删除失效条目。
3. 直接编辑当前 profile 可能被 DSH 热加载，运行中的会话也会受影响，建议空闲时修改。插件设置、环境变量和 Paseo provider 配置的改动作用于新桥接；改环境变量或 Paseo 配置后需重启 Daemon。用 Paseo 模型列表或 `paseo provider models dsh-pi` 确认。源 profile 里安装过的额外 DSH 插件，需要用 `dsh plugin --profile <profile> add` 装进生效 profile。

也可以不复制，改在插件设置页的 `Profile` 或 `PASEO_DSH_DIRECT_PROFILE` 中选择另一个已有的 web 模板 profile。不能选择 `desktop`：dsh 把这个名字保留给 DSH Desktop，CLI 拒绝启动；`acp`、`headless` 等非 web 模板 profile 缺少插件需要禁用的界面行，会被拒绝并给出说明；也不要指向其他 Paseo-to-DSH 适配器的 profile。

Provider 注册了 `command: ["dsh"]`，也可以在 Paseo 配置里覆盖，不必设环境变量：

```json
{ "agents": { "providers": { "dsh-pi": { "command": ["/opt/dsh/bin/dsh"], "env": { "DSH_HOME": "/srv/dsh" } } } } }
```

`dsh` 的选择顺序：`PASEO_DSH_EXECUTABLE`，设置页的 `dsh executable`，Paseo 解析出的 `command`，`PATH` 里的 `dsh`。环境变量和 Paseo 配置的改动需重启 Daemon。Windows 上 npm 生成的 `dsh.cmd` / `dsh.ps1` 和 DSH Desktop 注册的 `dsh` 都能用；只装了 DSH Desktop 时不必另装 dsh，`PATH` 上没有 `dsh` 时插件用 Desktop 默认安装位置自带的 dsh。`PATH` 上的 dsh 优先于 Desktop。

Paseo 提供的会话环境变量传入该会话的 DSH 子进程。已有历史恢复优先保留原生模型、preset、思考和权限配置；恢复后可通过 Paseo 的会话配置主动调整。

`DSH_SETTINGS_E2E=1 npx tsx --test server/subagent-settings.e2e.test.ts` 使用临时 DSH home 验证子代理模型设置与会话委派，不请求远端模型、不写真实 profile。测试后关闭全部桥接。

`DSH_MODEL_IMPORT_E2E=1 npx tsx --test server/model-import.e2e.test.ts` 在临时 DSH home 中使用模拟 Desktop 配置和测试凭证，不调用远端模型。用 `PASEO_DSH_EXECUTABLE` 指定 dsh 0.4 可执行文件或其安装目录下的包装脚本。

`npm run smoke:bridge` 构建桥接并验证真实 profile 的目录、历史读取和关闭，不调用模型；默认 profile 不存在时会先创建它，未配置子代理模型时会执行首次全选初始化。`npm run smoke:bridge -- --prompt` 额外创建测试会话、调用模型并恢复历史，会产生模型用量。

Daemon 集成 E2E 在 Linux 上使用 Paseo 0.16.0、0.21.2、0.22.4 或 0.23.2 和真实的 dsh 0.4。`PASEO_HOST_SERVER` 指向已安装的 `@getpaseo/server` 包目录；测试不下载依赖。先执行 `npm run build`，再运行：

```bash
PASEO_HOST_E2E=1 PASEO_HOST_SERVER=/abs/preinstalled/@getpaseo/server PASEO_DSH_EXECUTABLE=/abs/preinstalled/dsh npx --no-install tsx --test scripts/paseo-host.e2e.test.ts
```

测试使用临时 Paseo 与 DSH home，以及仅监听 loopback 的脚本模型服务，不请求远端模型。具体断言以 `scripts/paseo-host.e2e.test.ts` 为准，实测范围记录在 [兼容性说明](compatibility.md)。未设置 `PASEO_HOST_E2E=1` 时跳过该测试；单元测试通过不代表这项集成验证已完成。

计划审核的隔离集成测试使用预先安装的 Paseo 0.16.0、0.21.2、0.22.4 或 0.23.2，搭配 dsh 0.4.x，覆盖完整正文、批准后退出计划模式、继续规划后重提、中断及历史恢复。仅 Linux 运行，不调用远端模型，不修改当前 daemon 或用户 profile。先构建，再将以下路径替换为实际安装位置；dsh 使用真实可执行文件，不使用依赖用户 home 配置的版本管理器 shim：

```bash
PASEO_PLAN_REVIEW_E2E=1 PASEO_PLAN_REVIEW_SERVER=/abs/preinstalled/@getpaseo/server PASEO_DSH_EXECUTABLE=/abs/preinstalled/dsh npx --no-install tsx --test scripts/plan-review.e2e.test.ts
```

`PASEO_PLAN_REVIEW_SERVER` 指向服务端包目录，测试由其依赖解析配套客户端。测试在临时 home 中启动独立宿主及 DSH，使用 loopback 脚本模型；未设置开关时跳过。此验收覆盖宿主数据和真实工具往返，不包括浏览器或手机渲染。

## 测试数据

单元测试使用合成协议帧、临时目录和可控的子进程。真实 profile 检查只读查询既有历史；模型、工具、中断和恢复测试使用专用会话。

DSH 会话写锁由原生运行时拥有。不要删除 `.lock` 文件来强行恢复正在另一个客户端使用的会话，也不要把生成的新 session id 当成恢复原会话的替代。

## 官方参考

- [Paseo Provider 开发指南](https://paseo.sh/docs/plugins/providers)
- [Paseo Direct Provider 示例](https://github.com/getpaseo/paseo/tree/main/plugin-examples/provider-direct)
- [DSH 0.4.0-rc.1 源码](https://github.com/deepseek-ai/deepseek-harness/tree/dsh-v0.4.0-rc.1)
