# Issue #119: 给默认 DSH profile 换一个插件自己的名字

基线: `7edcaa21f0661aa7241c0afb7afde99f86ea45d2`；目标线: `main`（0.3 线，拟发 0.3.1）。

结论：新装用户的默认 profile 改为插件自己的 `paseo-dsh-direct`；已有 web 模板 `paseo` profile 的升级用户继续沿用原 profile，不搬动、不复制、不删除任何文件。

## 问题

Issue: https://github.com/Jecvay/paseo-dsh-direct/issues/119

报告者 menduo 问：插件默认创建的 DSH profile 叫 `paseo`，太通用，容易和别的插件冲突；能不能默认就带唯一前缀，例如 `jecvay-paseo`？

这不是假想。至少三个 Paseo↔DSH 适配器把默认 profile 定为 `paseo`：

- 本仓：缺失时执行 `dsh --profile paseo --from-default-profile web --dump-config`。
- [`liuxing7954/paseo-dsh`](https://github.com/liuxing7954/paseo-dsh)（npm `paseo-dsh` 0.2.27，2026-12-11）：`server/bootstrap.ts` 的 `profileName()` 返回 `paseo`，并把自己的 `dsh-paseo-bridge` 写进该 profile 的 `node_modules`。
- [`renat3u/dsh-paseo`](https://github.com/renat3u/dsh-paseo)：launcher 的 `DEFAULT_PROFILE = "paseo"`，向同一 profile 追加 `@deepseek-ai/dsh-paseo` bundle。

三方都把 `$DSH_HOME/profiles/paseo` 当自己的地盘，但期望的 bundle 组成不同；先创建者决定组成，后装者可能静默不生效，或两个 bridge 同时挂进一个 DSH 进程。`paseo` 也不是 DSH 随附模板名（随附为 `web`、`headless`、`acp`、`sdk`、`sdk-preset`、`sdk-minimal`），没有保留或占用规则可以依赖。

本项目负责：插件自己选择、创建并启动哪个 DSH profile。默认名是插件行为的一部分，避免与同类插件共用是合理责任。上游 DSH 不提供 profile 注册表、锁或重命名命令，不能指望上游解决。

不在本次范围：替用户搬迁已有 profile 目录、修改 `liuxing7954/paseo-dsh` 等其他插件、为 Paseo 增加资源命名协议。

规模：普通修改。不改变 Direct 通信机制、协议帧、前后端边界、外部运行时依赖或最低支持版本。

### 三路证据（2026-12-14 访问）

- **官方**：Paseo 的文档身份是插件 manifest `id` / 安装 ID，注册表用 `owner/slug`；没有“按作者前缀命名外部资源”的约定。DSH `resolveProfileDir` 只拒绝空名、`/`、`\`、`.`、`..`、`node_modules`，`paseo-dsh-direct` 合法且不是随附名；DSH 没有重命名命令，`--from-default-profile` 会替换并清空目标 profile（`dsh/src/profile-boot.ts`、`dsh-app-boot/src/profile.ts`，dsh 0.3.0-rc.1）。结论：文档支持用插件 ID 做唯一名，但不支持静默改动用户已有 profile。
- **社区**：同类适配器的默认值是“每个工具自己的名字”（`paseo-harness` 用 `paseo-harness`，`ds-hu` 用 `acp-plus`）或用 DSH 随附 profile；`paseo` 只在 DSH 适配器小圈子里撞名。迁移默认目录的常见做法是新名优先、旧目录存在时保留/复制、不删除；用目录签名判断归属是常见做法（`package.json`、`CACHEDIR.TAG`）。没找到两个 Paseo-DSH 插件共用 `paseo` 的公开事故报告，这是“未发现”，不是“不存在”。
- **本项目**：2026-09-28 去 pi-tui 依赖时新建了 `paseo` profile，没有迁移旧目录（`.agents/notes/implemented/process/2026-09-26-drop-pi-tui-dependency.md`）；issue #9 加了 profile 设置项但没有讨论默认名唯一性；没有关于改名或否决改名的记录。profile 外有全局 sessions、credentials、storages；profile 内有用户层 `cordis.patch.yml`（模型路由、默认模型、权限预设、子代理选模）和可能已装的 profile 依赖，直接新建空 profile 会让升级用户丢失这些配置。

三路的分歧在“老用户怎么办”：官方与项目证据都指出不能静默搬迁或清空用户数据；社区证据说明可以用 profile 组成判断它是不是本插件在用的 web 模板 profile。采取的办法是：新默认名只用于“新建”，已存在的 web 模板 `paseo` 继续沿用，不做任何文件移动或复制。

2026-12-14 报告者追加：`PASEO_DSH_PROFILE` 也是通用前缀，多个 Paseo→DSH 适配器共用同一个 Daemon 环境时无法只给本插件指定 profile；希望改用插件专属的环境变量名。已核实的同类插件 `liuxing7954/paseo-dsh` 与 `renat3u/dsh-paseo` 目前分别读 `DSH_PASEO_PROFILE` / `DSH_PASEO_DSH`，没有直接撞名，但 `PASEO_DSH_*` 仍是“Paseo 到 DSH”这一整类插件的公共命名空间。处理方式：新增 `PASEO_DSH_DIRECT_PROFILE`，继续读取旧名以保证已有环境不变，两者同时设置时新名优先。

## 提案

### 改什么，数据如何流动

1. `shared/profile.ts`（新）：`DEFAULT_PROFILE = "paseo-dsh-direct"`、`LEGACY_PROFILE = "paseo"`。放 `shared/` 是因为服务端、桥接 bundle 和客户端设置页都要用同一个名字。
2. `server/default-profile.ts`（新）：`resolveDefaultProfile(env, warn?)`。
   - `$DSH_HOME/profiles/paseo-dsh-direct` 有 `package.json` → 用它。
   - 否则，`profiles/paseo` 的 `package.json` 中 `dsh.profile.bundles` 同时包含 `@deepseek-ai/dsh-base` 与 `@deepseek-ai/dsh-web-app`，且不含其他适配器的 `dsh-paseo-bridge` / `@deepseek-ai/dsh-paseo` → 沿用 `paseo`。这是本插件历史上创建 web 模板 profile 的签名，也覆盖用户在该 profile 里追加过其他 bundle 的情况；bridge bundle 排除规则避免把另一适配器的 profile 当作自己的，否则两个 bridge 会挂进同一个 DSH 进程。
   - 其余情况（目录不存在、没有 manifest、manifest 读不出、组成属于其他适配器）→ 用 `paseo-dsh-direct`，随后按现有逻辑创建；被忽略的旧 profile 向 stderr 说明一次。
   - 只读判断，不复制、不移动、不删除任何目录。
3. `server/dsh-config.ts`：`currentDshConfigured` 在 env / 设置页都未指定 profile 时，用上面的解析结果填入 `profile` 和 `profileIsDefault`，让 cache key、子代理设置 token、桥启动参数拿到同一个生效 profile。解析用的 env 由 `index.server.ts` 传入该次调用对应的 Paseo launch env（provider 环境 + 会话环境），provider 的 `configured(launch)`、目录缓存键和 `status()` 都用同一份快照，缺省为 `process.env`。目录缓存键加入生效的 `$DSH_HOME`，避免同名 profile 在不同 home 复用同一份目录。
4. `server/bridge-client.ts`：`launchDshBridge` 只在没有显式 profile 时解析默认值，并用实际启动环境；`ensureDshProfile` 增加 `create` 参数，只有默认 profile 缺失时才从 `web` 模板创建，显式指定的 profile 仍按文档报错。`resolveDshHome` 移到 `server/dsh-home.ts`，bridge-client 继续 re-export，避免模块环。
5. `server/dsh/service.ts` 与重新生成的 `server/generated-bridge.ts`：桥内部 fallback 从字面量 `"paseo"` 改为共享常量。
6. `client/settings-screen.tsx`：Profile 输入框 placeholder 与新默认名一致，hint 说明老 `paseo` 会继续沿用。
7. `server/plugin-env.ts`（新）：`PROFILE_ENV = "PASEO_DSH_DIRECT_PROFILE"`、`LEGACY_PROFILE_ENV = "PASEO_DSH_PROFILE"`，以及 `PLUGIN_OWNED_ENV` 与会话环境的过滤名单。`server/dsh-config.ts` 按“新名 → 旧名 → 设置页 → 默认 profile”的顺序合并；旧名保留，已有 Daemon 环境无需修改。`scripts/smoke-bridge.ts` 与 e2e helper 同样优先读新名。
8. 文档与 CHANGELOG：当前事实改为 `paseo-dsh-direct` 默认 + 老 `paseo` 沿用规则；环境变量表同时列出新名与旧名。给出手工迁移方法（新建新 profile、复制用户层 `cordis.patch.yml`、重装 profile 内额外插件，旧目录保留回滚）。CHANGELOG 0.3.1 说明升级不需要改配置，已有 `paseo` 的用户行为不变。

### 施工顺序

1. 共享常量与 `resolveDefaultProfile`，补单元测试：新目录优先、web 模板 `paseo` 沿用、外来 bundle 不沿用、manifest 损坏不沿用、只有 `paseo-dsh-direct` 的干净 home 创建新 profile。
2. 接入 `currentDshConfigured`、`launchDshBridge`、`subagentSettingsTargetKey` 调用链；更新 `settings-wiring`、`dsh-config`、`bridge-client` 测试，确认缓存键与子代理设置 token 使用同一生效 profile。
3. 更新桥内 fallback、客户端设置页、全部现行文档与 CHANGELOG；升 0.3.1 并重新生成 `server/generated-bridge.ts`、`server/generated-version.ts`。
4. 补环境变量优先级测试：新名覆盖旧名、旧名仍然生效、空白值按未设置处理、会话环境不能覆盖两个名字；真实 dsh smoke 用新名选择一个已有 profile。
5. 跑 `npm run build`、`typecheck`、`test`、`verify:generated`、`verify:notes`、`verify:docs`；新 home 下做一次真实启动验收（不调用模型），确认创建的是 `paseo-dsh-direct`；在本机已有 `paseo` 的 home 下确认沿用且模型目录不变。

### 兼容与回退

- 已显式设置 `PASEO_DSH_DIRECT_PROFILE`、旧名 `PASEO_DSH_PROFILE` 或设置页 Profile 的用户完全不受影响；新名优先于旧名，旧名继续可用；显式指定缺失仍报错，不自动创建。
- 老用户只要 `paseo` 仍是 web 模板组成，默认继续使用它，不丢模型路由、默认模型、权限预设和子代理选模；新装用户得到 `paseo-dsh-direct`。外来组成或 manifest 损坏的 `paseo` 不会被接管，插件会说明并改用新默认名。
- 只有 `paseo-dsh-direct` 在目录缺失或为空时才会自动创建；沿用的 `paseo` 不会被重建，非空但没有 `package.json` 的目录不会被 `--from-default-profile` 替换。
- 不提高最低 Paseo / dsh 版本，不改协议；已创建的 `paseo-dsh-direct` 会留在磁盘，不破坏任何东西。回退到 0.3.0 时旧版本不认识新默认名，会新建空的 `paseo`，且不读 `PASEO_DSH_DIRECT_PROFILE`；要继续用新 profile，回退时显式设置 `PASEO_DSH_PROFILE=paseo-dsh-direct` 或设置页 Profile。
- 不自动更新用户本机 CLI、daemon 或已安装插件；合并与发布需本人批准。

## 考虑过的其他做法

- **直接把默认名改成 `paseo-dsh-direct`，老用户也新建空 profile**：名字统一，但所有升级用户丢失模型路由和权限配置，custom relay 用户可能直接没有可用模型。否决。
- **把 `profiles/paseo` 重命名为新名字**：保留全部配置，但 DSH 没有重命名语义；`.pnpm-workspace-state-v1.json` 记录绝对路径，CUA 授权按 profile 真实路径哈希，upstream-skills 缓存按 profile 名分层，第三方插件还可能记住旧名。更严重的是会拿走可能属于其他适配器的目录。否决。
- **复制 `paseo` 到新名字，旧目录保留**：不破坏别人，也能保留配置；但复制 profile 的 `node_modules`/pnpm 状态不一定自洽，且留下两份会分叉的配置，用户改错文件时很难发现。动态沿用旧 profile 更简单，也完全不动文件。否决。
- **让老用户继续用 `paseo`，但复制其 `cordis.patch.yml`**：只在创建新 profile 时需要；老用户本来就不切换，没必要复制。不做。
- **只改文档，让大家自己设 profile**：issue 要的是默认行为；设置项已经存在但需要手动，等于没解决。
- **叫 `jecvay-paseo`**：符合报告者举例，但把长期用户数据绑到个人名字，官方也没有作者前缀约定；`paseo-dsh-direct` 与插件 ID/包名/安装 ID 一致，迁移或转手都不用改名。
- **维持现状 `paseo`**：零成本，但新装用户继续和至少两个同类适配器撞名，而且越晚改，存量越大。

## 怎么算做完

- 干净 `DSH_HOME`：首次启动创建 `profiles/paseo-dsh-direct`，桥 handshake 的 `profile` 为 `paseo-dsh-direct`。
- 已有本插件 web 模板 `paseo`：默认沿用 `paseo`，不创建新目录，模型目录与子代理设置仍可读；设置页留空时也如此。
- 已有外来 `paseo`（fixture 用 `[dsh-base, dsh-paseo-bridge]`，以及 `[dsh-base, dsh-web-app, @deepseek-ai/dsh-paseo]`）：不沿用，创建 `paseo-dsh-direct`。
- 显式 env / 设置页指定 profile：优先，缺失时仍报错。
- `PASEO_DSH_DIRECT_PROFILE` 选中已有 profile；旧名 `PASEO_DSH_PROFILE` 仍然生效；两者同时设置时新名优先；会话环境不能覆盖其中任何一个。
- `npm run build`、`typecheck`、`test`、`verify:generated`、`verify:package`、`verify:notes`、`verify:docs` 通过；四路 simplify 与独立 review 完成；CI 在最终 HEAD 上通过。
- 单元测试覆盖：新目录优先、web 模板 `paseo` 沿用、带其他 bundle 的 web 模板沿用、外来 bridge bundle 不沿用、manifest 不可读不沿用、默认目录无 manifest、非空目录或文件目标不被替换、显式 profile 不自动创建、会话环境不能改 DSH home/profile、启动环境里的 `PASEO_DSH_DIRECT_PROFILE` 经 `index.server.ts` 传到桥启动选项、缓存键随 profile 与 DSH home 变化。
- 候选 PR 与图解就绪，向本人请求合并与发布批准；未获批准不合并、不发布。

## 风险

- 无法区分“本插件创建的 web 模板 `paseo`”和“另一个也只用 web 模板、没有加自己 bundle 的适配器创建的 `paseo`”；这类同名同组成的情况会被沿用。它与现状一致，不会新增破坏，但也不能解决这一小类冲突。已知的 `dsh-paseo-bridge` / `@deepseek-ai/dsh-paseo` 组成会排除。
- 沿用规则依赖 `package.json` 的 bundle 列表；用户手动改坏 manifest 时会退回新默认，需要按文档手工迁移。
- 新名字只降低撞名概率，DSH 没有注册表能保证唯一。
- 设置读取为 `invalid` 或失败时按未设置处理，此时有显式 profile 的用户也会落到默认解析；这是既有行为，本次不改。
- 真实 Paseo 客户端上的设置页文案与老用户升级体验需要人眼确认；本轮只做可自动验证的部分。

## 实现与验证结果

- 候选实现：`shared/profile.ts`（默认名与旧名）、`server/default-profile.ts`（只读解析与一次性 stderr 说明）、`server/dsh-home.ts`、`server/plugin-env.ts`（专属 profile 变量与旧名回退）；`index.server.ts` / `server/provider.ts` 让默认值查找跟着请求的 launch 环境；`ensureDshProfile` 用 `createIfMissing` 区分默认 profile 与显式 profile。桥内部 fallback、客户端设置页、smoke 与 e2e helper 同步更新。
- 真实 dsh `0.3.0-rc.1` 在临时 DSH home 跑了 7 次 `npm run smoke:bridge`（不调用模型）：干净 home 创建 `profiles/paseo-dsh-direct` 并报告该 profile；已有 web 模板 `paseo` 时报告 `paseo` 且不创建新目录；已有 `dsh-paseo-bridge` 组成时打印未接管说明并报告 `paseo-dsh-direct`；`PASEO_DSH_DIRECT_PROFILE`、旧名 `PASEO_DSH_PROFILE`、新名优先（旧名指向不存在 profile）、空白新名回退旧名各启动一次并报告 `smoke-direct`。
- smoke 与 e2e helper 直接调用 `profileFromEnv`，与插件侧共用同一份变量优先级实现；`currentDshConfigured` 直调验证新名优先、旧名回退、两者都未设置时落到默认 `paseo-dsh-direct`。
- `server/settings-wiring.test.ts` 走真实 `index.server.ts` 打包路径，验证启动环境里的 `PASEO_DSH_DIRECT_PROFILE` 选中已有 profile，且不自动创建或替换它。
- `npm test`（410 项，407 通过、3 跳过）、`typecheck`、`verify:generated`、`verify:package`、`verify:notes`、`verify:docs` 通过。
- Profile 阶段未在真实客户端验收设置页。

## 在 Provider 名称中显示插件作者

报告者还需要在 Providers 列表和会话切换提示里区分同名插件。设置页提供「在 Provider 名称中显示插件作者」，默认关闭，开启后显示 `DeepSeek Harness (Jecvay)`。

Paseo 在插件启动时同步注册 Provider，宿主配置支持单独覆盖显示名。设置页通过 RPC 只读写当前宿主 `dsh-pi` 的 label，Provider ID、会话和 DSH profile 各自保持独立。Paseo 负责保存设置并更新 Provider 列表。宿主已自定义名称或用同一 ID 配置其他 Provider 时，开关禁用。验收覆盖初始状态、双向切换、已有自定义名称和其他 Provider 配置的保留。

在隔离的 Paseo 0.16.0 和 0.21.2 daemon 上验证了默认关闭、开启和关闭后的名称、其他配置保留及默认 profile 创建。React 组件交互测试覆盖设置页开关读写、自定义名称保护和读取失败重试。Paseo 0.21.2 的会话切换提示读取同一份 Provider 快照。
