# Issue #123: 支持 dsh 0.4 并说明复用已有第三方模型配置

结论：发布 0.4.0 插件版本线以支持 dsh 0.4.x；不改动用户 profile，通过文档说明如何把 DSH Desktop 等现有 profile 的模型 provider 配置合并进插件 profile，并把选择保留 `desktop` 或非 web 模板 profile 时的错误改成可执行提示。

Issue: https://github.com/Jecvay/paseo-dsh-direct/issues/123
基线: `de75becba60defd8f60adf14bd8affc40aa33df1`；目标线: `main`（拟发 0.4.0）。

## 问题

报告者使用 DSH Desktop 自带的 `dsh 0.4.0-rc.1`，Paseo 0.22.4 安装 `paseo-dsh-direct@0.3.3` 后看到版本线警告：插件 0.3.x 只声明支持 dsh 0.3.x。报告者的模型来自 Desktop 里配置的第三方 provider，没有官方 DeepSeek API Key；改用默认 `acp` profile 时只看到官方 `deepseek-flash`。报告者问两件事：会不会发布支持 dsh 0.4.x 的 Direct 插件版本，以及怎样复用现有 profile 里的第三方 provider 和模型、或者怎样迁移/指定 profile。

本项目负责把 DSH 会话和模型目录适配到 Paseo，插件版本线按既定规则跟随 dsh 的 `major.minor`；dsh 0.4 是 npm 当前 `latest`，不切到 0.4 线会让新装用户持续看到错误提示。第三方模型读不到是 DSH 本身的 profile 隔离和插件默认新建 `paseo-dsh-direct` 共同造成的，插件负责把配置方法讲清楚并在常见误用处给出可执行提示；自动改写用户 profile 不在本仓已有边界内。

规模判断：普通修改，不涉及通信机制、协议帧、前后端边界、外部运行时依赖或最低 Paseo 版本变化，因此不加 `wait-human`。版本线切换到 0.4 按现有版本线决策执行，并用一篇架构记录说明基线。

### 三路证据（访问日期 2026-12-27）

- **官方（DSH 0.4 与 Paseo）**：上游 `dsh-v0.4.0-rc.1`（`a27af8b2726eccfcbdbffc1c79b5100248bb81bc`，2026-12-26）相对 0.3.0-rc.5 的升级指南列出 `ctx.agentLoop.create` 移除、JobEvent 增加 `detached`、事件监听参数不再接受 boolean、Cordis 关联键改冒号、辅助模型配置等变化；逐项核对插件调用面后没有破坏必需服务或方法，插件已经使用 `ctx.agents.create()` 和 `{ prepend: true }`。CLI 参数、`web` 模板、插件需要禁用的 5 个 web 界面行（`web-startup`、`webserver`、`web-runtime`、`connection`、`api-remotes`）与 Node 要求（`^24.22.3 || >=26.13.1`）未变。官方 providers 文档确认模型/provider 写在活跃 profile 的 `cordis.patch.yml`；`apiKeyEnv` 是凭据引用，先读跨 profile 共享的 `$DSH_HOME/.credentials.yaml`，再回退环境变量。Desktop 独占 `desktop` profile，CLI 明确拒绝启动它。Paseo 官方插件文档没有多线约定，模型目录由插件自己返回。
- **社区（同类适配器经验）**：`liuxing7954/paseo-dsh` 的安装说明让用户读取已有 profile 的 `cordis.patch.yml` 复用 baseURL、apiKeyEnv 和模型 id 再写入自己的 profile；`Vincent-the-gamer/paseo-dsh-desktop` 直接复用 `desktop` profile，但依赖 Electron `app.asar` 内部模块并绕过 CLI 守卫，维护成本高；`yulewang56/paseo-dsh-acp` 明确说明 `acp` 与 `web` 的第三方模型配置互相独立；`overlabbed` 与 `ds-hu/dsh-tailcat-remote` 的经验表明硬断点适合按 dsh 线发版，而不是把两条线塞进同一版本号。Paseo 注册表每个条目只钉一个精确版本，不能同时代表两条 dsh 线。
- **本项目**：[版本线决策](../../../.agents/notes/implemented/architecture/2026-09-28-version-line-follows-dsh.md)规定插件 `major.minor` 跟随 dsh 线，版本不一致只警告；[默认 profile 决策](../../../.agents/notes/implemented/architecture/2026-12-14-own-default-profile.md)明确不移动、不复制用户已有 profile，默认新建 `paseo-dsh-direct`，显式覆盖用 `PASEO_DSH_DIRECT_PROFILE` 或设置页 `Profile`；[0.3 基线决策](../../../.agents/notes/implemented/architecture/2026-12-13-dsh-03-paseo-016.md)说明上一轮切换先例，0.2 用户固定 `0.2.31`。现有 docs 已有旧 `paseo` 迁移步骤，但没有说明如何复用 Desktop 或其它 profile 的第三方模型，也没有说明非 web 模板 profile 与 `desktop` 保留名会被插件或 dsh 拒绝。issue 历史中没有相同问题或未完成候选。

冲突裁决：社区有直接复用 `desktop` profile 的另类方案，但官方 CLI 已禁止启动该 profile，且它依赖 Electron 私有包，不作为本仓路径；采用“复制 provider 配置到插件 web 模板 profile，或显式选择另一个 web 模板 profile”，不自动改写用户配置。

## 提案

### 改什么，数据如何流动

1. **切到 0.4 版本线**：`package.json`/`package-lock.json` 升到 `0.4.0`，重新生成 `server/generated-version.ts`；`CHANGELOG.md` 顶部说明支持 dsh 0.4.x、验证基线 0.4.0-rc.1、0.3 用户固定 `@0.3.3`。更新 `AGENTS.md` 的当前线说明与全部现行文档（README、OVERVIEW、兼容性、安装、开发指南、英文文档）中的 dsh 线、安装版本、Node 要求与官方源码链接。最低 Paseo 保持 `>=0.16.0`，开发 SDK 保持 `@getpaseo/plugin@0.21.2`。
2. **运行时提示与类型同步**：`server/dsh/host.ts` 的 `HostJobEvent` 补上 0.4 的 `detached` 变体；现有 jobs 订阅已把这类非终态事件当作活跃作业处理，因此只是类型同步，无运行时行为变化。`server/bridge-client.ts` 在检查 profile 目录之前，按去空白、不区分大小写识别 dsh 保留的 `desktop` profile 并直接报错，不论目标目录是否存在都给出可执行提示：插件不能启动 Desktop 的 profile；应把需要的 provider 配置合并进插件 profile，或清空设置页 `Profile` 并取消 `PASEO_DSH_DIRECT_PROFILE`/`PASEO_DSH_PROFILE` 以使用插件自己的 profile。`assertSurfaceRowsPresent` 的失败文案补充说明需要 web 模板 profile 以及可从其它 profile 迁移模型配置，覆盖误选 `acp` 等模板的情况。`server/version-line.ts` 注释示例改为 0.4。
3. **配置方法文档**：在英文安装文档与中文开发指南的“运行配置/开始对话”增加“复用其它 profile 的第三方模型 / Share model providers with other DSH profiles”小节，并在两份 README 摘要与链接：
   - 模型路由属于 profile 自身，`paseo-dsh-direct` 从 web 模板新建，与 Desktop 的 `desktop` profile 或 `acp` profile 互相隔离。
   - 推荐做法：把现有 profile（Desktop 对应 `$DSH_HOME/profiles/desktop/cordis.patch.yml`，`DSH_HOME` 默认 `~/.dsh`）中的 `llm-pi-ai` provider 行和 `agent-default-model` **合并**到生效 profile 的 `cordis.patch.yml` 已有 YAML 数组里，不要整份覆盖目标文件；不要复制 Desktop 的 `package.json`、整个 profile 目录或 desktop/ui/cua 专用行。同名条目的 patch 会整体替换该行配置，复制时须带完整 `config` 和全部需要的 provider。保存在共享 `$DSH_HOME/.credentials.yaml` 里的密钥跨 profile 可直接使用（Desktop 界面保存的密钥就是这种形式）；只有未存入凭据文件、仅通过环境提供的 `apiKeyEnv` 才要求该变量在 Paseo daemon 环境可见。额外 DSH 插件需按新 profile 重新安装。
   - 设置页改动对新桥接与新会话生效，修改环境变量或 Paseo provider 配置后需重启 daemon；已运行会话保持原进程。
   - 另一做法：在插件设置 `Profile` 或 `PASEO_DSH_DIRECT_PROFILE` 选择另一个已经存在的 web 模板 profile；不能用 `desktop`（dsh 保留给 Desktop，CLI 拒绝启动），`acp`/`headless` 等非 web 模板缺少插件需要的界面行；不要指向其他适配器的 profile。
   - 配置改动只作用于新会话/新目录发现，已运行会话保持原进程；验证方式为查看 Paseo 模型列表或 `paseo provider models dsh-pi`。提醒 0.4 的 pi-ai 模型目录有删除项，旧配置中已移除的模型需要按 DSH 升级指南清理。
4. **测试与验收**：补充桌面保留 profile 预检（目录存在与缺失、大小写和空白变体、默认与沿用旧 profile 目标路径）和界面行提示文案的单测；修正 `server/subagent-settings.e2e.test.ts` 通过 `providerLaunch.env` 传入清理后的环境、隔离 `HOME` 与 `DSH_HOME` 和测试密钥（会话 `env` 会过滤插件拥有的 `DSH_HOME`，而 `providerLaunch.env` 会整体替代父进程环境，必须保留 `PATH` 等必要变量）；把 Paseo 宿主与计划审批 E2E 的 dsh 版本断言更新为 0.4，并先用 Paseo 0.22.4（以及 0.16.0/0.21.2 若本机可装）实际运行，通过才加入允许列表并写入兼容性文档；不通过则记录原因并保持原允许列表。

### 施工顺序

1. 写 0.4 决策记录与本文施工材料。
2. 改代码与单测，更新文档与版本材料，构建生成物。
3. 四路 simplify、独立 code review、按审查修订。
4. 在隔离 DSH home 用真实 dsh 0.4.0-rc.1 验证：自动建默认 profile、握手无缺项、第三方 provider 配置复制后的模型目录（含推理档位）、完整回合、恢复、子代理设置读写；运行 Paseo 0.22.4 宿主与计划审批 E2E、全部门禁。
5. 做 SVG 图解，提交、推送独立分支、开 PR 并贴 issue 总结，等待 CI 后请本人批准合并与发布。

### 兼容与回退

- 不改协议、DSH 数据、Paseo 要求或默认 profile 规则；0.4 插件继续只声明 0.4 线，0.3 用户固定旧版本即可，不静默迁移任何 profile。回退只需撤回候选分支或安装旧版本；无数据格式变更。
- 0.4 仍是 `rc.1`，若后续 rc 破坏桥接，继续按现有版本线规则开新一轮修复。

## 考虑过的其他做法

- **自动发现并合并 `desktop`/其它 profile 的 provider 配置**：能省掉用户手工复制，但会写用户配置、需要解析/合并 YAML 并处理冲突与 0.4 模型目录删除项；还与“不搬动/不复制用户 profile”的既有决定冲突。否决，先以文档和明确提示解决。
- **直接启动 `desktop` profile（社区 hack）**：可以自动继承 Desktop 模型与配置，但 dsh 0.4 CLI 明确拒绝，需要依赖 Electron `app.asar` 内部实现，并与 Desktop 的应用生命周期和 profile 所有权竞争。否决。
- **推荐 `$DSH_HOME/cordis.patch.yml` 全局层**：官方支持且对全部 profile 生效，但优先级高于 profile 层，会覆盖 Desktop 以后在界面保存的同名配置，容易造成“界面改了不生效”。不作为主推方法。
- **只升版本号不改文档/提示**：解决版本线告警，但报告者的第二个问题仍无答案，且误选 `desktop`/`acp` 时仍看到原始报错。不采用。
- **不升级、让用户切回 dsh 0.3**：不需要代码改动，但 dsh 0.4 已是 npm `latest`，Desktop 用户会持续撞墙。不采用。

## 怎么算做完

- 在空 `DSH_HOME` 用 dsh 0.4.0-rc.1 自动创建 `paseo-dsh-direct` profile，bridge 初始化无 `missing`，五个禁用行检查通过。
- 在隔离 home 复制含 `llm-pi-ai` 的 profile patch 到插件 profile：仅把密钥写入共享 `.credentials.yaml`（daemon 环境不设该变量）时模型目录列出全部第三方模型与推理档位；改用环境变量提供同一引用时也列出；两者都缺失时目录只剩 profile 配置的默认模型兜底。断言基于可观察的模型 id 列表。
- 使用本地 loopback 脚本模型（不调用收费模型、不使用真实密钥）在真实 dsh 0.4.0-rc.1 上完成一轮对话、流式事件、历史读取与恢复、命令列表、子代理设置读写、空闲回收查询和 jobs 列表；Paseo E2E 通过并记录实际 Paseo 版本。
- 选择 `desktop`/`Desktop` profile（无论目录是否存在）得到合并配置与清空变量的可执行指引；选择缺少 web 行的 profile 得到可理解错误；新单测覆盖。
- `npm run build`、`typecheck`、`test`、`verify:generated`、`verify:package`、`verify:notes`、`verify:docs` 全部通过；文档与 CHANGELOG 更新；PR 正文不自动关单；issue 贴出图解与修复说明；向本人请求合并与发布批准，发布核验后按既定两次人决定流程请求最终体验结案。

## 风险

- dsh 0.4.0-rc.1 仍是候选版，后续 rc 可能出现新的内部接口变化；本轮只以该版本实测为准。
- 无法在本机实测 macOS/Windows 上的 DSH Desktop 真实 profile 与路径；Desktop 取配置的说明基于官方文档与 0.4 源码，需在发布说明中如实标注未实测平台。
- 复制旧 profile 的 provider 配置可能在 0.4 遇到 pi-ai 删除模型或新辅助模型行为；已在文档提醒按 DSH 升级指南清理。
- 0.4.0 发布后 npm `latest` 会指向 0.4，注册表展示页仍固定在已审核版本，直到展示页更新；仍在 dsh 0.3 的用户需要按文档固定 `npm:paseo-dsh-direct@0.3.3`，changelog/README 需醒目说明。
