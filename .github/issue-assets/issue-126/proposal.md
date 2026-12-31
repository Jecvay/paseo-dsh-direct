# Issue #126: 模型目录只列出当前 profile 可用的模型并修正默认模型回退

结论：修复插件模型目录把未配置的 DSH 默认模型追加进列表的问题，让 Provider 页面与子代理设置都只显示当前 profile 实际可用的模型，并让新会话默认落到可用模型上；Kimi 等第三方模型不显示是 DSH profile 隔离，按已有文档说明引导报告者把配置合并进生效 profile，不自动改写用户 profile。

Issue: https://github.com/Jecvay/paseo-dsh-direct/issues/126
基线: `5a0f1ac27fa02c7f239a4273572cf005bf27ca9e`；目标线: `main`（拟发 0.4.2）。

## 问题

报告者使用 DSH 0.4.0-rc.1、Paseo 0.22.4 和 `paseo-dsh-direct@0.4.0`：

- 在 DSH Desktop 里添加的 Kimi（`https://api.moonshot.cn/v1`、OpenAI Chat Completions）模型，在 Paseo 插件里完全看不到；开始对话会落到 `deepseek-official`。内置第三方供应商能列出模型但对话提示 API 密钥无效，自定义供应商在 DSH 里正常。
- 插件设置的子代理模型列表显示 DeepSeek Account 下的 2 个模型；Paseo 的 Provider 页面却显示 3 个，多出未配置 API 密钥的 `deepseek-official/deepseek-flash`。报告者明确认为 Provider 不应提供这个模型。

本项目负责把 DSH 当前 profile 的模型目录如实呈现给 Paseo，不应显示当前 profile 并未提供的模型，也不应把新会话指向未配置的默认模型。第三方 provider 配置写在各自 DSH profile 里，插件默认启动自己的 web 模板 profile；报告者 Desktop 里的 Kimi 配置位于 `desktop` profile，插件不能启动该保留 profile，也不应自动改写用户 profile。内置 Kimi 供应商提示密钥无效属于 DSH/pi-ai 的端点与凭据配置问题，插件不改 Kimi 端点或密钥。

规模判断：普通修复。只改模型目录构建与默认模型选择，不改通信机制、协议帧、前后端边界、外部依赖、最低支持版本或 profile 归属规则，不加 `wait-human`。

### 三路证据（访问日期 2026-12-28）

- **官方（Paseo 0.22.4 与 DSH 0.4.0-rc.1）**：
  - Paseo Provider 插件文档与 `@getpaseo/plugin` 0.21.2 的 `ProviderCatalog` 契约：`models` 是供选择的模型列表，`defaultModel` 是其中某个模型的 id；Paseo 0.22.4 取默认时用 `(models.find(isDefault) ?? models[0])?.id`，不会凭空创建缺失模型。
  - 本地安装的 DSH 0.4.0-rc.1 源码显示：`deepseek-official`（API-key 路由）缺少密钥时 `listModels()` 返回 `[]`；`deepseek-account` 未登录时也返回 `[]`，登录后返回账号模型；`llm-pi-ai` 的已配置路由缺少 `apiKeyEnv` 凭据时返回 `[]`，配置可见时返回该路由的模型。DSH 自己的 `buildModelCatalog()` 会过滤空 provider 分组，从不把未列出的默认模型追加进目录。
  - DSH 的 `agent-default-model` 独立于目录状态，web 模板默认是 `deepseek-official/deepseek-flash`；只有 DSH Web 界面在账号登录成功时调用 `ModelController.initializeDefaultModel()` 才会改默认。插件不会运行这一步。
  - DSH profile 之间不继承 `cordis.patch.yml`；`desktop` 由 DSH Desktop 独占，CLI 拒绝启动。已安装 pi-ai 的内置 `moonshotai` 指向 `https://api.moonshot.ai/v1`，`moonshotai-cn` 指向 `https://api.moonshot.cn/v1`，`kimi-coding` 指向 `https://api.kimi.com/coding/v1`；内置路由的模型列表来自静态目录，列出模型不代表密钥端点匹配。这是 DSH 侧行为。
- **社区**：
  - Orca issue #61894 与 PR #61906 记录了同类问题：DSH Desktop 的 provider 存在 `desktop` profile，其他 profile 启动时读不到；Orca 采用只读合并缺失路由并通过 `--patch` 临时注入，不改用户文件。相关后续 Orca #57788 显示空目录时静默回退到单个硬编码默认模型会让问题更难发现。
  - Blanit 的 Paseo DSH 插件采用显式同步和目录刷新；cc-switch 的 DSH 集成文档说明跨 profile 共享的是 `.credentials.yaml` 引用而不是模型路由，并警告 home 层 patch 会覆盖 profile 配置。
  - Paseo 相关 issue（#6309/#6311 空目录与默认模型、#7139 显示所选模型实际运行默认、#7490 保留历史模型显示与请求资格分离）都表明：选择器不应展示不可用模型，也不应静默用别的模型顶替，恢复的历史模型应继续保留。
- **本项目**：
  - `server/dsh/service.ts` 的 `catalog()` 在循环 `llm.listProviders()/listModels()` 之后，无条件把 `agentDefaultModel.currentSelection()` 追加进 `models`（第 982–996 行）；`server/dsh/subagent-settings.ts` 用同样的发现逻辑却不追加，因此两边出现 3 与 2 的差异。
  - `server/provider.ts` 的 `buildCatalog()` 把该追加项映射为 Paseo 模型并设为 `defaultModel`；`selectModel()` 在请求的模型不在目录时也会回退到 `source.defaultModel`（第 2150–2159 行）；桥接 `performOpen()` 再以 `params.model ?? savedModel ?? agentDefaultModel.currentSelection()` 解析新会话模型（`service.ts:1527-1531`），于是回退到未配置的 `deepseek-official`。
  - issue #123 / PR #124 已经决定不自动改写用户 profile、不启动 `desktop` profile，并在 `docs/en/installation.md` 与 `docs/plugin-guide.md` 写明把 `llm-pi-ai` 和 `agent-default-model` 合并进生效 profile 或改选其他 web 模板 profile 的步骤；#123 的实现没有改动模型目录逻辑。
  - 本地隔离验证（DSH 0.4.0-rc.1，临时 `DSH_HOME`，无凭据）：新建 web 模板 profile 后桥接目录只有 1 个 `deepseek-official/deepseek-flash`；Kimi 供应商只写在 `desktop` profile 时仍只有该幽灵项；把 `llm-pi-ai` 与默认模型合并进插件 profile 并让凭据可见后，6 个 Kimi 模型全部列出。复现结果与源码分析一致。

冲突裁决：社区有自动合并或直接复用 `desktop` profile 的方案，但本项目已有“不自动改写用户 profile、不启动保留 profile”的决定，且报告者可直接按既有文档合并配置；本次只修插件的模型目录/默认模型缺陷，不把自动导入并入这次修复。

## 实现

### 改了什么，数据如何流动

通俗地说：目录里只放当前 profile 真能用的模型；新会话要选默认模型时，先从这些可用模型里选，不再去拿配置里那个可能没配好的默认值。

1. **目录构建**：`server/dsh/service.ts` 的 `catalog()` 只由 `llm.listProviders()` 与 `llm.listModels()` 构建 `models`，删除把未列出的默认模型补进列表的分支（这个未配置却被补进来的默认模型就是报告者看到的“幽灵模型”）。目录建好后记录解析结果，空目录与尚未构建区分开。
2. **默认模型解析**：把“按可用目录解析默认模型”抽成不依赖实例状态的纯函数：配置的默认 `provider/model` 仍在目录中则沿用（保留其配置的推理档位）；否则优先取同一 provider 在目录中的第一个模型并丢弃旧推理档位；再否则取目录第一个模型并丢弃旧推理档位；目录为空则返回 `undefined`。由此保证非空目录时 `defaultModel` 一定在 `models` 中，空目录时为 `undefined`。
3. **打开会话**：`performOpen()` 的新会话（以及没有 `savedModel` 的恢复会话）使用解析出的目录默认模型，不再直接取原始 `agentDefaultModel`；仅在这两者都没有时才按需构建目录，显式模型和恢复的原生 `savedModel` 不触发目录发现。没有可用模型时返回明确错误，说明当前 profile 没有可用模型。恢复会话有原生 `savedModel` 时继续原样使用，即使它不在目录中也不替换；Provider 的会话配置与“只改推理档位”的配置也保留该模型，不因目录里没有它而换成别的模型。
4. **`server/provider.ts` 的 `selectModel()`**：请求的模型 id 在目录中就用它，并保留原有显式推理档位转发；否则目录非空时使用已列出的 `defaultModel`（确实在目录中时）或 `models[0]`；目录为空直接返回 `undefined`，不再回退到目录外的旧默认对象。回退到别的模型时丢弃不兼容的旧推理档位，只有该模型声明了该档位才保留；若回退目标就是配置的目录默认模型，沿用它的配置档位。
5. **生成物与测试**：重新运行 `npm run build` 更新 `server/generated-bridge.ts`。补充单测：
   - 目录：未配置默认模型不进入列表；配置默认仍在目录时保留默认与档位；同 provider 有可用模型时优先同 provider 且丢弃旧档位；跨 provider 回退到首个可用模型；空目录不产生幽灵项且新会话报明确错误。
   - 会话：未先 `bridge.initialize` 直接打开新会话也能按目录解析；恢复会话保留目录外的历史 `savedModel`；恢复会话没有 `savedModel` 时回退到目录默认。
   - Provider：目录不含幽灵模型且 `defaultModel` 在目录内；新会话或 `session.configure` 传入目录外旧 id 时实际发送回退模型并丢弃不兼容档位；空目录时不发送幽灵模型。
   - 用真实 DSH 0.4.0-rc.1 在临时 `DSH_HOME` 复核无凭据、账号/自定义 provider 配置后的目录与打开会话行为。
6. **文档与版本材料**：先用 `npm version 0.4.2 --no-git-tag-version` 同步 `package.json` 与 `package-lock.json`，再运行 `npm run build` 同时生成 `server/generated-bridge.ts` 与 `server/generated-version.ts`，并跑 `verify:generated`。`CHANGELOG.md` 顶部增加 0.4.2 面向用户的说明（不再显示未配置的默认模型，新会话会落到可用模型；第三方模型仍需按已有文档合并配置）；`docs/server-architecture.md` 补充模型目录只列目录实际返回模型、默认模型从目录解析的当前事实，`docs/compatibility.md` 与 `docs/en/compatibility.md` 同步说明 Provider 列表行为。不修改“不自动改写 profile”的既有文档边界。

### 落地记录

1. 方案经独立 subagent 审阅，并按其意见把默认模型解析抽成纯函数、避免 `session.open` 无条件构建目录、明确空目录早期错误与推理档位过滤规则。
2. 完成 `server/dsh/service.ts`、`server/provider.ts` 与对应单测，重新生成 `server/generated-bridge.ts`、`server/generated-version.ts` 并更新文档、changelog 与 0.4.2 版本号。
3. 四路 simplify 以代码、文档/测试、仓库约定、边界回归四个角度审查候选；落实了延迟目录解析、目录缓存只在完整构建后写入、`findModel` 复用、默认模型配置档位保留、回退档位过滤、恢复目录外模型在 Provider 配置与只改档位时的保留、测试夹具合并与文档措辞收窄。独立 code review 无阻断问题，随后复查了“会话配置记录实际应用档位”的小修复并通过。
4. 在隔离 `DSH_HOME` 用真实 dsh 0.4.0-rc.1 验证目录行为，运行 Paseo 0.16.0、0.21.2 宿主 E2E、全量单测和全部门禁。
5. 图解纳入候选，推送候选分支后开 PR（正文用 `Refs #126`，不写自动关单），向本人请求对当前完整候选的合并与发布批准。

### 兼容与回退

- 不改协议字段、不提高 Paseo 最低版本（`>=0.16.0`）、不改变 DSH 0.4 版本线或 profile 选择规则；0.3 线用户继续固定 `@0.3.3`。
- 已存在的恢复会话保留 DSH 原生记录的模型、preset 与推理档位；仅新会话与显式配置变更使用目录中可用模型。
- 回退只需撤回候选分支或安装旧版本；没有数据格式变更，也不改写用户 DSH profile。
- 风险：若某个旧 provider 仅靠 `listModels` 抛错但默认模型实际可用，修复后目录可能变空；当前 0.4 线的 DeepSeek 与 pi-ai 在缺凭据时都返回空数组，不会抛错，且 DSH 自身目录也不显示这类模型。若目录为空，新会话会给出可操作错误而不是尝试未配置模型。

## 考虑过的其他做法

- **保留追加但只在 `listModels` 抛错时追加**：报告者的未配置 provider 真实行为是返回空数组（本地实测已确认），无法解决幽灵模型，且仍会让目录与子代理设置不一致。不采用。
- **只删追加、不改默认模型与回退**：Provider 列表不再多出幽灵项，但 Paseo 的默认模型、`selectModel` 回退和桥接 `performOpen` 仍可能把未列出的默认模型传给 DSH，报告者“回退到 deepseek-official”的问题仍在。不采用。
- **自动读取或合并 `desktop`/其它 profile 的 provider 配置**：能免去手工合并，但写入用户配置或引入跨 profile 解析与冲突风险，违背 #123 已确认边界；本次以既有文档和 issue 说明解决报告者的 Kimi 配置问题。不采用（若以后要做，应单独讨论方向）。
- **把插件默认 profile 指到 `desktop`**：DSH CLI 明确拒绝保留的 `desktop` profile，且会与 Desktop 竞争 profile 所有权。不采用。
- **在插件里修改 Kimi/Moonshot 端点或密钥读取**：属于 DSH/pi-ai 的 provider 配置，插件不读密钥、不改端点。不采用。

## 验证结果

- `npm run build`、`npm run typecheck`、`npm test`（436 项，433 通过、3 项需环境变量跳过）、`npm run verify:generated`、`npm run verify:notes`、`npm run verify:docs`、`npm run verify:package` 均通过；`git diff --check` 无问题。
- 新增单测覆盖：未配置默认模型不进入目录、配置默认仍在时保留默认与档位、同 provider/跨 provider 回退并丢弃旧档位、空目录无幽灵项且新会话报明确错误、未 `bridge.initialize` 时按需解析与显式模型不触发目录发现、恢复会话保留目录外历史模型及无 `savedModel` 时回退、Provider 映射目录与默认 id、`session.open`/`session.configure` 回退与档位过滤、目录默认档位保留、恢复目录外模型仅改档位不换模型。
- 隔离真实 dsh 0.4.0-rc.1（临时 `DSH_HOME`）：无凭据时桥接目录没有任何模型（修复前只有幽灵 `deepseek-official/deepseek-flash`）；Kimi 供应商只写在 `desktop` profile 时仍不可见（profile 隔离）；把 `llm-pi-ai` 与默认模型合并进插件 profile 并让凭据可见后列出全部 6 个 Kimi 模型，打开新会话确认使用首个 Kimi 模型作为默认。
- Paseo 0.16.0、0.21.2 与真实 dsh 0.4.0-rc.1 的隔离宿主 E2E 均通过；Paseo 0.22.4 的插件目录/默认模型契约已核对源码，本轮未重跑其宿主 E2E。
- 尚未验证：真实 DSH Desktop 桌面界面、真实 DeepSeek 账号登录、真实 Moonshot 端点与收费模型、手机端渲染。合并和发布仍需本人对当前完整 HEAD、版本与分支的明确批准，发布后核验 Actions/npm/dist-tag/tag/tarball 再结案。

## 风险

- 未直接检查报告者的 DSH home 与 profile 配置；Kimi 内置供应商端点/密钥问题依据本机 DSH 源码与公开资料推断，答复中按最可能原因给出可核查步骤，不冒充已在其机器复现。
- 真实 DeepSeek 账号登录、真实 Moonshot 端点和收费模型受环境与密钥限制，无法在本轮实测；本地以 DSH 源码、隔离 profile 和脚本模型验证。
