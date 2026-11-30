# 决策记录: 随包发布生成的桥接模块，取消安装时构建

Status: implemented

## 问题

官方 Paseo 插件注册表要求：安装插件时若执行会安装依赖的准备命令，产物必须带锁定依赖树的锁文件；缺锁文件是打包阻塞项（[REVIEW.md](https://github.com/getpaseo/plugins/blob/main/REVIEW.md)，2026-11-27）。此前本仓的 `paseo-plugin.json` 在安装时执行 `npm install --include=dev`，现场安装约 385 个构建依赖；npm 又不发布 `package-lock.json`，所以 `0.2.25` 的 npm 包里没有任何锁文件。

改用 `npm-shrinkwrap.json` + `npm ci` 能补上锁，但 npm 12.2.3 的 `npm ci` 拒绝只含 shrinkwrap 的包：执行 `npm ci` 会报 `EUSAGE: ... can only install with an existing package-lock.json`（2026-11-27 用 npm 12.2.3 实测）。安装时构建因此同时受注册表规则和 npm 版本行为影响。

## 决定

桥接与版本模块在发布前生成、随仓库提交并放进 npm 包，安装时不运行插件级构建：

- `server/generated-bridge.ts`（多行模板字符串格式）与 `server/generated-version.ts` 由 `npm run build` 生成，`.gitattributes` 将两者标为 `linguist-generated=true`；`package.json` 的 `files` 包含它们，`.gitignore` 不再忽略，`dist/` 仍作本地中间产物。
- `paseo-plugin.json` 不声明 `build`，`package.json` 不声明 `postinstall` 及其他生命周期脚本；开发者显式运行 `npm run setup:hooks` 安装提交钩子。
- `index.server.ts` 用局部结构类型描述宿主发现接口，不再依赖干净安装目录缺失的 `@getpaseo/client`；`server/module-boundary.test.ts` 通过 `ts.preProcessFile` 限制随包源码仅引用宿主提供的包。
- CI 与 Publish 运行 `verify:generated`（`git ls-files` + `node scripts/build.mjs --check` 只读内存比对）确保生成物与源码一致，运行 `verify:package` 从打包 tarball 按 Paseo 参数做干净安装并检查 manifest、生成物与入口可达相对导入图。
- Paseo 安装 npm、注册表、Git 或本地目录来源时都直接编译随包提供的 TypeScript，不运行插件级 npm 依赖安装或构建；npm 与注册表来源仍由 Paseo 用宿主 npm 获取包本身。

## 考虑过的其他做法

- **shrinkwrap + `npm ci` 保留安装时构建**：改动更小，审查政策也接受带锁的 dev 构建；但 npm 12.2.3 不支持 shrinkwrap，使用该版本执行这条 build 会安装失败，而且每次安装仍要下载几百个包。放弃。
- **只在发布 CI 里临时生成 shrinkwrap**：仓库只保留 `package-lock.json`；同样受 npm 12.2.3 的 `npm ci` 行为影响，手工发布和 tag 兜底容易漏步骤。放弃。
- **保留 `npm install` 并只补锁文件**：安装仍可改写依赖树，审查者无法确认装的就是被审的那棵。放弃。
- **只提交 Git 来源，不修 npm 包**：README 推荐 npm，现网用户主要从 npm 更新；把 npm 产物留在不合规状态与官方注册表准备目标不符。放弃。

## 后果

- 彻底消除了安装期的 385 包未锁定依赖解析与 npm 版本/锁文件耦合，npm、注册表、Git 与本地目录安装路径统一且更快。
- `paseo-dsh-direct@0.2.26` 一次性通过官方插件注册表审查并上线为 [`jecvay/paseo-dsh-direct`](https://paseo.sh/plugins/jecvay/paseo-dsh-direct)（Providers 分类，[审查记录](https://github.com/getpaseo/plugins/pull/3517)）；审查中确认了多行生成的 `server/generated-bridge.ts` 可读且与随包 `server/dsh/*` 源码对应。
- 代价是仓库和 npm 包包含约 70KB 的预生成 `server/generated-bridge.ts`，桥接源码或版本号变动时必须同步运行 `npm run build` 并提交生成物；多行模板字符串、`linguist-generated=true` 与只读 `verify:generated` 门禁将维护成本和过期风险压到最低。

## 怎么验证的

- PR [#105](https://github.com/Jecvay/paseo-dsh-direct/pull/105) 经四路 simplify 与 CI（`verify:generated`、四项 `typecheck`、355 项单测中 352 通过 / 3 环境跳过、`verify:notes`、`verify:docs`、npm 11 与 npm 12 下的 `verify:package`）后合入 `main`（合并提交 `4774141`），经 [Publish #46029135414](https://github.com/Jecvay/paseo-dsh-direct/actions/runs/46029135414) 发布 `0.2.26`（带 Sigstore provenance）并推送 tag `v0.2.26`。
- 在 Paseo `0.17.5` daemon 上用精确 npm 版本 `npm:paseo-dsh-direct@0.2.26` 实测升级与干净安装：安装目录 `node_modules/` 仅含 `paseo-dsh-direct` 单包且无安装期构建，`paseo plugin ls` 状态为 `running`，`paseo provider models dsh-pi` 正常返回模型列表。
- 提交至 [getpaseo/plugins#3516](https://github.com/getpaseo/plugins/issues/3516) 后经 [PR #3517](https://github.com/getpaseo/plugins/pull/3517) 批准合并，注册表页返回 200；README 与安装文档通过 PR [#106](https://github.com/Jecvay/paseo-dsh-direct/pull/106) 补充了官方注册表来源。执行与确认记录见 [issue #104](https://github.com/Jecvay/paseo-dsh-direct/issues/104)。
