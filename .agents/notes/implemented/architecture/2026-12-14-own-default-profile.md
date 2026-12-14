# 决策记录: 默认 DSH profile 改用插件自己的名字

Status: implemented

## 问题

插件默认创建并启动名为 `paseo` 的 DSH profile（这个 profile 的由来见[去除 pi-tui 依赖](../process/2026-09-26-drop-pi-tui-dependency.md)）。这个普通词不是 DSH 的随附模板名，也没有占用规则；至少 `liuxing7954/paseo-dsh` 与 `renat3u/dsh-paseo` 也把默认 profile 定成 `paseo`，并各自往里加自己的 bridge bundle。谁先创建，谁就决定 profile 的 bundle 组成；后装的一方可能静默不生效，或让两个 bridge 挂进同一个 DSH 进程。issue #119 要求默认名带上唯一前缀，例如作者名。

DSH 没有 profile 注册表、锁或重命名命令；`--from-default-profile` 会替换并清空目标 profile，profile 目录还牵着 pnpm 绝对路径、CUA 授权路径哈希、按 profile 名分层的缓存和第三方记录。因此不能在升级时静默搬动或重建用户已有的 profile。

## 决定

默认 profile 是 `paseo-dsh-direct`，与插件 ID、npm 包名和 Paseo 安装 ID 一致。新装在 `$DSH_HOME/profiles/paseo-dsh-direct` 用 DSH 官方 `web` 模板创建。

`server/default-profile.ts` 决定未显式指定 profile 时的生效值，只读判断：

- `paseo-dsh-direct` 已有 manifest → 用它。
- 否则，早先版本创建的 `paseo` 有 manifest、bundle 含 `@deepseek-ai/dsh-base` 与 `@deepseek-ai/dsh-web-app`，且不含 `dsh-paseo-bridge` / `@deepseek-ai/dsh-paseo` → 继续用 `paseo`。升级用户的模型路由、默认模型、权限预设和子代理选模因此原样保留。
- 其余情况 → 用 `paseo-dsh-direct`；旧 `paseo` 存在但不被接管时向 stderr 说明一次。

显式 profile 覆盖改用插件专属的 `PASEO_DSH_DIRECT_PROFILE`：环境变量优先于设置页的 `Profile`，设置页又优先于默认值；早先版本的 `PASEO_DSH_PROFILE` 继续读取，两者同时设置时新名优先。这样另一个 Paseo→DSH 适配器即使也按 `PASEO_DSH_*` 命名，也不会通过这个新变量选中本插件的 profile（旧名仍是共享命名空间，见后果）。显式指定缺失的 profile 只报错，不自动创建。默认值查找使用 Paseo 解析出的 provider 环境；会话的 `config.env` 不能改 `DSH_HOME`、`PASEO_DSH_EXECUTABLE` 或两个 profile 变量，所以目录发现与会话桥使用同一个 home 和 profile。目录缓存键包含生效的 profile 和 `$DSH_HOME`。桥内部的 profile fallback 也用 `shared/profile.ts` 的同一个常量。环境变量名集中在 `server/plugin-env.ts`。

只有 `paseo-dsh-direct` 在目标目录缺失或为空时才会自动创建；沿用的 `paseo` 不会被重建，非空但没有 `package.json` 的目录也不会被 `--from-default-profile` 清空。

## 考虑过的其他做法

- **直接把默认名改掉，所有用户新建空 profile**：实现最简单，但升级用户丢失模型路由、默认模型、权限与子代理选模；custom relay 用户可能直接没有可用模型。否决。
- **把 `profiles/paseo` 重命名成新名字**：保留全部配置，但 DSH 没有重命名语义；pnpm 工作区状态、CUA 授权、按 profile 名分层的缓存和第三方插件记录都按旧名字/旧路径保存，而且会把可能属于其他适配器的目录一起拿走。否决。
- **把旧 profile 复制到新名字**：不破坏别人，也能保留配置；但 `node_modules`、pnpm 状态和 symlink 不一定自洽，还会留下两份会分叉的配置。动态沿用旧 profile 更简单，也完全不动文件。否决。
- **只改文档，让用户自己设 profile**：设置项已经存在，但默认行为不变，issue #119 的撞名没有被解决。
- **叫 `jecvay-paseo`**：符合报告者的举例，但把长期用户数据绑到个人名字；Paseo 与 DSH 的文档身份都是插件 ID/包名，不是作者前缀。
- **沿用任何存在的 `paseo`**：如果它是另一个适配器围绕自己的 bundle 建的，启动它会把两个 bridge 挂进同一个 DSH 进程。必须做组成检查。
- **维持 `paseo`**：零成本，但新装用户继续与至少两个同类适配器撞名，而且越晚改存量越大。

## 后果

- 新装用户不再与 `liuxing7954/paseo-dsh`、`renat3u/dsh-paseo` 共用 profile。
- 老用户默认行为不变，不需要迁移；代价是默认名在磁盘上可能仍是 `paseo`，设置页与文档必须解释“新默认名 + 旧 profile 沿用”两条规则。
- 只能识别已知的两个外来 bridge bundle。另一个只用 web 模板、不改 bundle 的适配器仍无法区分；这是剩余风险，不新增破坏。
- `manifest` 不可读的旧 `paseo` 不会被接管；用户会收到一行 stderr 提示，需要按文档手工迁移。
- 回退到 0.3.0 时旧版本不认识新默认名，会新建空的 `paseo`，也不读 `PASEO_DSH_DIRECT_PROFILE`；要继续用新 profile，回退时显式设置 `PASEO_DSH_PROFILE=paseo-dsh-direct` 或设置页 `Profile`。
- `PASEO_DSH_PROFILE` 进入兼容读取而不是删除：删掉会让已有 Daemon 环境在升级后悄悄换 profile，代价大于保留一个旧名字。
- 兼容期内旧名仍与同类适配器共享：有人为其他适配器设置 `PASEO_DSH_PROFILE` 时，本插件仍会读它并可能换 profile；确认没有 Daemon 环境使用旧名后，才能删除这个兼容读取。
- 升级迁移的手工步骤写在 [运行配置](../../../../docs/plugin-guide.md#运行配置) 与 [安装说明](../../../../docs/en/installation.md#start-a-conversation)：先建新 profile，再复制用户层 `cordis.patch.yml`，最后在新 profile 里重装旧 profile 装的额外插件。

## 怎么验证的

- `server/default-profile.test.ts` 覆盖：新 home、web 模板 `paseo` 沿用、带额外 bundle 的 web 模板沿用、外来 bridge bundle 不沿用、manifest 不可读不沿用、新默认目录优先。
- `server/dsh-config.test.ts` 覆盖 profile 覆盖的优先级（`PASEO_DSH_DIRECT_PROFILE` → `PASEO_DSH_PROFILE` → 设置页）、空白值按未设置、未指定 profile 时填入生效默认值、显式 profile 跳过查找。
- `server/bridge-client.test.ts` 覆盖默认 profile 缺失时只创建一次、显式 profile 缺失报错、没有 manifest 的目录不算已有 profile。
- `server/bridge-client.test.ts` 还覆盖非空但无 manifest 的目录不会被替换、会话环境不能覆盖 DSH home、executable 与两个 profile 变量，且 provider 环境里的同名值会保留。
- `server/provider.test.ts` 覆盖目录缓存键随生效 profile 和 `$DSH_HOME` 变化，并确认 `configured` 拿到请求的 launch。
- `server/settings-wiring.test.ts` 走真实 `index.server.ts` 打包路径，验证启动环境里的 `PASEO_DSH_DIRECT_PROFILE` 选中已有 profile，且不自动创建或替换它。
- 用真实 dsh 0.3.0-rc.1 在临时 DSH home 跑了 `npm run smoke:bridge`（不调用模型）：干净 home 创建 `profiles/paseo-dsh-direct` 并报告该 profile；已有 web 模板 `paseo` 时报告 `paseo` 且不创建新目录；已有 `dsh-paseo-bridge` 组成时打印未接管说明、报告 `paseo-dsh-direct`；`PASEO_DSH_DIRECT_PROFILE` 与旧名 `PASEO_DSH_PROFILE` 各选中一次已有 profile。
- `currentDshConfigured` 直调验证新名优先、旧名回退、两者都未设置时落到默认 `paseo-dsh-direct`。
- 完整 `npm test`、`typecheck`、`verify:generated`、`verify:package`、`verify:notes`、`verify:docs` 通过。
- 真实 Paseo 客户端上的设置页文案和升级体验未在本轮自动验收，留给本人确认。
