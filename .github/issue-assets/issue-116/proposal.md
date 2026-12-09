# Issue #116: 让每个 DSH bridge 始终有所有者，并在失去所有者时回收

Issue: [Jecvay/paseo-dsh-direct#116](https://github.com/Jecvay/paseo-dsh-direct/issues/116)
候选 PR: [Jecvay/paseo-dsh-direct#117](https://github.com/Jecvay/paseo-dsh-direct/pull/117)
基线: `c8bfe9a`（`origin/main`，0.2.30）；目标线: `main`（0.2 线）。

## 问题

报告者在 Paseo 0.20.2 + 插件 0.2.30 + dsh 0.2.2 / Windows 上，一个工作日累积 11–15 个 `dsh --profile paseo` 子进程，合计约 3 GB；重启 daemon 后清零并重新增长。日志里同一 agent 一天出现 4–5 次 `Agent resumed from persistence`，但 `Deleting agent ... from registry` 之后没有对应的会话关闭记录。

本项目的服务端适配器拥有每个会话的 DSH 子进程，因此子进程生命周期是插件责任。当前实现有三个缺口：

1. `openSession` 直接覆盖 `sessions` 里的同名条目，旧 bridge 只会在被覆盖后失去引用。
2. `failSession` 把会话标成 `closed` 却留在 map 里；`isProviderSessionIdle` 要求 `!closed`，于是 `session.can_stop_runtime` 永远回答不可停，重新打开又会被 `Session already exists` 拒绝。
3. `ProviderConnection.close()` 只遍历当时仍在 map 里的 bridge；已经丢失引用的 bridge 不会被关闭。

Windows 宿主异常退出也不会连带结束 stdio 子进程，因此仅靠 `provider.close()` 不够。

本次范围是会话 bridge 的所有权、故障会话恢复与宿主退出兜底；不改 DSH 协议、不改 Paseo 版本下限、不做用户本机更新。

## 提案

### 改什么，数据如何流动

- `createConnection` 增加 `trackedBridges`：本连接创建的每个 bridge 都登记，`close()` 关闭集合内全部 bridge，而不是按 `sessions` 现算。
- 所有 bridge 退出路径统一走带记忆的 `closeBridge`：打开失败、故障、替换和正常关闭都只关一次；`failSession` 不再绕过这条路径。
- `bridge-client.ts` 用模块级集合登记运行中的子进程；插件 worker 进程 `exit` 时统一 `SIGKILL`，覆盖没有走 `provider.close()` 的退出。硬杀（TerminateProcess / SIGKILL）不执行 JS，依靠子进程读到 stdin EOF 后自行退出。
- 已 `closed` 的会话直接回答 `can_stop_runtime: true`；`session.open` 允许替换已关闭的旧条目，`retireClosedSession` 先关闭旧 bridge，再创建新 bridge。
- `closeSession` 对已关闭会话跳过原生 `session.close` 请求，但仍关闭 bridge 并清理。
- 并发打开同一 id 时在注册前检查冲突，只留一个会话并关闭输家的 bridge；关闭与替换都按会话身份判断，旧 close 晚到时不能删除或误报新打开的会话。

### 施工顺序

1. 在 `server/provider.ts` 建立连接级 bridge 登记与回收，补齐故障会话的 `can_stop_runtime` 和重开路径。
2. 在 `server/bridge-client.ts` 登记子进程并安装退出钩子。
3. 在 `server/provider.test.ts` 覆盖故障会话重开、can-stop、已关闭会话关闭、关闭/重开竞态。
4. 跑构建、类型检查、全量测试、生成物、笔记、文档与打包门禁。
5. 准备 0.2.31 版本与 changelog，贴 issue 图解并请本人批准合并与发布。

### 兼容与回退

- 不改变 Paseo 协议版本、DSH 协议或最低支持版本；旧宿主不协商 `session.can_stop_runtime` 时不走新分支。
- 正常会话打开、提示、关闭路径保持原行为；没有增加运行期扫描器。
- 回退方式为撤销候选分支；没有数据迁移或不可逆状态。

## 考虑过的其他做法

- 只保留 `trackedBridges` + 退出钩子，不做运行期巡检：这是最终选择。现行代码里每个删除会话或丢弃 bridge 的位置都同步调用 `closeBridge`，所以不需要第二个扫描器；巡检无法在现有测试里制造出“已失去所有者但仍登记”的状态，留下会变成不可验证的死代码。若真实环境复测仍看到增长，再按可测试的方式补运行期回收。
- 只用 60 秒巡检、不登记连接级集合：巡检本身需要一份“创建过什么”的集合；登记集合同时让 `close()` 不再依赖 map 的瞬时状态。巡检需要一个可注入的触发器才能测试，本轮没有引入。
- 不改故障会话语义、只加退出钩子：无法解释并修复 `can_stop_runtime` 永久拒绝与重开被拒，报告者遇到的 agent 卡死仍会存在。

## 怎么算做完

- 故障会话回答 `canStop: true`，并能用新的 bridge 重新打开；旧 bridge 被关闭。
- 已关闭会话执行 `session.close` 时不向死 bridge 发请求，仍发出 `session.closed` 与 `request.completed`。
- 旧 close 晚于新 open 完成时，新会话仍可接受提示。
- 两个并发 open 争同一 id 时，只发出一个 `session.opened`，输家的 bridge 被关闭。
- 构建、类型检查、全量测试、生成物、笔记、文档与打包门禁通过。
- 候选 PR 带图解与总结；合并与 0.2.31 发布由本人明确批准后执行。

## 风险

- 没有运行期巡检；如果还存在本轮未识别的丢失所有者路径，残留子进程只能等到连接关闭或 worker 退出时清理。真实环境进程数复测是判断是否需要补巡检的依据。
- Windows 上宿主被强制结束（TerminateProcess）时 Node 不会执行 `exit` 钩子；本改动覆盖普通崩溃与正常退出，不承诺硬杀宿主后的子进程清理（依赖 stdin EOF 的实际表现尚未在 Windows 复测）。
- 集成验证依赖真实 Paseo/DSH 环境；本轮以单元测试与类型/构建门禁为主，发布后再请报告者确认实际进程数。
