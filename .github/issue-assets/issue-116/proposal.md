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
- 每 60 秒扫描一次：不属于 discovery bridge、任一 `sessions[*].bridge` 或 `openingBridges` 的 bridge 视为失去所有者，关闭并写一行 stderr。正常连接不会命中。
- `bridge-client.ts` 用模块级集合登记运行中的子进程；宿主进程 `exit` 时统一 `SIGKILL`，覆盖没有走 `provider.close()` 的退出。
- 已 `closed` 的会话直接回答 `can_stop_runtime: true`；`session.open` 允许替换已关闭的旧条目，`retireSession` 先关闭旧 bridge，再创建新 bridge。
- `closeSession` 对已关闭会话跳过原生 `session.close` 请求，但仍关闭 bridge 并清理。
- 关闭与替换都按会话身份判断：旧 close 晚到时不能删除新打开的会话；`openSession` 在异步分发后重新检查旧条目是否仍可替换。

### 施工顺序

1. 在 `server/provider.ts` 建立连接级 bridge 登记与回收，补齐故障会话的 `can_stop_runtime` 和重开路径。
2. 在 `server/bridge-client.ts` 登记子进程并安装退出钩子。
3. 在 `server/provider.test.ts` 覆盖故障会话重开、can-stop、已关闭会话关闭、关闭/重开竞态。
4. 跑构建、类型检查、全量测试、生成物、笔记、文档与打包门禁。
5. 准备 0.2.31 版本与 changelog，贴 issue 图解并请本人批准合并与发布。

### 兼容与回退

- 不改变 Paseo 协议版本、DSH 协议或最低支持版本；旧宿主不协商 `session.can_stop_runtime` 时不走新分支。
- 正常会话打开、提示、关闭路径保持原行为；巡检只处理没有所有者的 bridge。
- 回退方式为撤销候选分支；没有数据迁移或不可逆状态。

## 考虑过的其他做法

- 只保留 `trackedBridges` + 退出钩子，不做巡检：能保证 daemon 退出时收尸，但运行期间失去所有者的子进程仍会积累到下次重启。报告者观察到的正是工作日内增长，因此保留运行期回收。
- 只用 60 秒巡检、不登记连接级集合：巡检本身需要一份“创建过什么”的集合，登记集合同时让 `close()` 不再依赖 map 的瞬时状态。
- 不改故障会话语义、只加退出钩子：无法解释并修复 `can_stop_runtime` 永久拒绝与重开被拒，报告者遇到的 agent 卡死仍会存在。

## 怎么算做完

- 故障会话回答 `canStop: true`，并能用新的 bridge 重新打开；旧 bridge 被关闭。
- 已关闭会话执行 `session.close` 时不向死 bridge 发请求，仍发出 `session.closed` 与 `request.completed`。
- 旧 close 晚于新 open 完成时，新会话仍可接受提示。
- 构建、类型检查、全量测试、生成物、笔记、文档与打包门禁通过。
- 候选 PR 带图解与总结；合并与 0.2.31 发布由本人明确批准后执行。

## 风险

- 巡检是兜底而不是正常路径；如果未来新增“先创建 bridge、稍后登记会话”的合法流程，需要同步更新所有者判定。
- Windows 上宿主被强制结束（TerminateProcess）时 Node 不会执行 `exit` 钩子；本改动覆盖普通崩溃与正常退出，不承诺硬杀宿主后的子进程清理。
- 集成验证依赖真实 Paseo/DSH 环境；本轮以单元测试与类型/构建门禁为主，发布后再请报告者确认实际进程数。
