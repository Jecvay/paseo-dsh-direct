# Issue #133 实现记录 · 从 DSH Desktop 导入模型

0.4.3 候选在 Paseo 插件设置页提供一次性导入。Desktop 和 Paseo Daemon 使用同一个 DSH home 时，用户可以主动预览 Desktop 里的供应商与模型，从空选区勾选并确认。写入只合并选中的 `llm-pi-ai` 配置，Desktop 源文件、凭证存储、默认模型和权限保留原样。 [工单 #133](https://github.com/Jecvay/paseo-dsh-direct/issues/133) · [图解](summary.svg) · [使用步骤](../../../docs/plugin-guide.md#复用其它-profile-的第三方模型)

基线为 `2f08f63a80afbb0955fb19b31aab799b4a1a529b`，目标分支为 `main`。候选发布需由维护者确认对应提交和版本。

## 实现

- **主动预览**。预览和应用沿用 Paseo 已解析的 DSH 启动设置。尚无启动设置时，预览先尝试查询 Provider 可用性。专用桥接跳过 profile 创建、子代理选模初始化和目录构建。预览用 DSH 自带解析器读取同一 DSH home 下的 Desktop 配置。页面显示供应商、模型、冲突和凭证可用状态。动态表达式、字面密钥、请求头或带用户信息、查询、片段的 URL 会使来源不可导入。
- **保留已有供应商**。供应商级字段不相同，或模型目录类型不相容时，界面显示不能合并，以免改变现有模型的端点等设置。相同供应商设置下，显式列表按模型 ID 合并，同 ID 配置不同需要明确确认才替换该模型。新内置目录供应商按整项导入。重复导入没有变化时跳过写入。
- **锁内核对版本**。`configEditor.edit` 在持有 DSH 文件锁时调用验证回调。回调重读 Desktop 源、目标 profile 和 home patch，并核对预览版本。版本还与生效的 DSH 启动设置绑定。共享 home patch 覆盖、目标配置含动态表达式或同路由 provider 插入行时，按影响范围拒绝导入。DSH 校验和原子写入失败时保留原配置。 [服务端架构](../../../docs/server-architecture.md#从-dsh-desktop-导入模型)
- **单独刷新**。写入成功与显式刷新都会更新目录代次和缓存键。Paseo 复用 Provider 连接时只需重开短期目录桥，活动会话连接继续运行。客户端另调 `model-import.refresh` 更新 Paseo 的目录，失败时可单独重试。写入结果不明或预览过期时，从重新预览开始。 [客户端架构](../../../docs/client-architecture.md#设置页)

Paseo 的最低版本仍为 0.16.0，DSH 保持 0.4 版本线，插件未增加运行时依赖。缺少 DSH 解析器或原生编辑接口时设置页提示不可用。需要撤回导入内容时，在目标 `cordis.patch.yml` 恢复相应 `llm-pi-ai` 条目，已确认替换的模型需从原配置恢复。 [决策记录](../../../.agents/notes/implemented/feature/2026-12-31-import-desktop-models.md)

## 三路调研来源

来源于 2026-12-31 UTC 核实。

- **官方**。Paseo 的插件设置与 Provider 接口支持预览、提交和重新发现，宿主的普通 RPC 有独立时限。DSH 0.4 的 profile 各自保存模型路由，同一 home 共享凭证。rc.2 安装包源码提供原生配置编辑、文件锁与凭证状态接口。 [Paseo Provider 文档](https://paseo.sh/docs/plugins/providers) · [插件 SDK 参考](https://paseo.sh/docs/reference/plugins) · [Paseo v0.23.2 源码](https://github.com/getpaseo/paseo/blob/v0.23.2/packages/server/src/server/plugins/runtime.ts) · [DSH 供应商指南](https://deepseek-harness.github.io/deepseek-harness/en/guide/providers) · [DSH 0.4.0-rc.2 安装包](https://www.npmjs.com/package/@deepseek-ai/dsh/v/0.4.0-rc.2)
- **社区**。cc-switch 的 DSH 集成提供识别配置遮挡与冲突的参考，Blanit 的适配器提供设置页导入入口的参考。Orca 的导入问题说明了搬运供应商配置可能影响现有账号和端点。 [cc-switch DSH 集成](https://github.com/farion1231/cc-switch/blob/60e977cdca622636e9b0a7400de2b8a85625a070/docs/deepseek-harness-integration-zh.md) · [Blanit 的适配器](https://github.com/blanit/paseo-dsh-native-provider/blob/d0fe1379ecdb82baf333109da6b9d3325b5602c4/README.md) · [Orca #16298](https://github.com/stablyai/orca/issues/16298)
- **本项目**。DSH 0.4 基线决定保留 Desktop 独占和手工迁移路径。此次只增加用户确认的一次性导入，沿用子代理设置的短期桥接模式，由插件现有的目录刷新入口更新模型列表。 [工单 #123](https://github.com/Jecvay/paseo-dsh-direct/issues/123) · [工单 #126](https://github.com/Jecvay/paseo-dsh-direct/issues/126) · [DSH 0.4 基线决定](../../../.agents/notes/implemented/architecture/2026-12-27-dsh-04-line.md) · [子代理设置实现](../../../server/subagent-settings.ts)

## 候选验证

本地类型、生成物、文档、笔记、npm 包和常规测试通过。DSH 0.4.0-rc.1 和 0.4.0-rc.2 的隔离导入测试覆盖合并、冲突、版本检查、失败保留和旧会话的模型选择。Paseo 0.16.0 和 0.23.2 的隔离宿主验证了导入后模型进入宿主目录，且未勾选的模型未出现。隔离测试使用合成配置和本地脚本服务。真实 Desktop 安装路径、桌面界面、手机端渲染与真实远端模型仍待验证。 [验收标准](../../../docs/alpha-acceptance.md) · [验证命令](../../../docs/plugin-guide.md#运行配置)

四路简化审查检查了本次基线上的首个完整候选。服务端审查去掉了桥接中误带的依赖并合并写入分支。客户端审查收拢了选中状态、错误和重试入口，补齐内联预览。测试审查删去重复夹具，补上原生加锁回调与目录失效回归。文档审查收窄了凭证、平台和刷新验证的表述。独立审查补上启动后核对写入目标、动态启停配置的拒绝路径和模型目录恢复入口。手工编辑器与脚本可能绕过 DSH 文件锁，导入时应先结束手工编辑。
