# 决策记录: 从 DSH Desktop 按需导入模型

Status: implemented

## 问题

Desktop 和 Paseo 使用独立的 DSH profile。用户在 Desktop 配好的第三方模型需要手工合并到插件 profile 才能在 Paseo 使用。设置页能让用户在写入前看清选择、冲突和凭证状态。[工单 #126](https://github.com/Jecvay/paseo-dsh-direct/issues/126) · [工单 #133](https://github.com/Jecvay/paseo-dsh-direct/issues/133)

## 决定

插件在同一个 DSH home 内提供一次性导入。用户主动打开只读预览，从空选区勾选供应商或模型，再确认写入当前 profile。Desktop 和 Paseo 复用同一份 DSH 凭证存储，预览只显示凭证可用状态。导入范围限于选中的 `llm-pi-ai` 配置。

供应商级配置或模型目录类型不一致时，保留已有供应商。替换供应商可能改变其所有已配置模型的请求端点。供应商级配置相符时才按 ID 合并显式模型列表，同 ID 配置冲突只允许用户明确替换对应模型。

目标写入使用 `configEditor.edit`。DSH 在持有文件锁时调用验证回调，插件在回调中重读源、目标与 home patch，拒绝使用旧预览。配置写入和 Paseo 模型目录刷新各自确认结果，因为刷新失败不代表写入失败。 [实现记录](../../../../.github/issue-assets/issue-133/proposal.md)

## 考虑过的其他做法

- 自动读取并同步可以省去选择步骤，但两个 profile 的独立修改容易互相覆盖。保留 [DSH 0.4 基线决定](../architecture/2026-12-27-dsh-04-line.md) 的手工迁移路径与 Desktop 独占边界。
- 整份复制能保留 Desktop 全部配置，但会带入无关服务、权限和可能的凭证。让插件启动 `desktop` 也会与 Desktop 争用该 profile。
- `settings.mutate` 提供 revision，但插件需要在文件锁内核对来自三份文件的预览版本。直接写 YAML 还会重复 DSH 的校验、原子写入和回滚逻辑。

## 后果

两份模型配置可独立维护。后续改动可重新导入或手工合并。导入可能触发 DSH 热加载，`llm-pi-ai` 块内注释可能丢失。缺少 DSH 解析器或可写配置时设置页显示不可用。 [使用与限制](../../../../docs/plugin-guide.md#复用其它-profile-的第三方模型)
