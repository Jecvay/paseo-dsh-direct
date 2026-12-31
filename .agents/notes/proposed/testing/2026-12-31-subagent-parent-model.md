# 决策记录: 验证 DSH 子代理动态授权与首次初始化

Status: proposed

## 问题

[DSH 0.4.1 alpha 的授权逻辑](https://github.com/deepseek-ai/deepseek-harness/blob/dsh-v0.4.1-alpha.1/packages/subagent/tool-subagent/src/model-selection-settings.ts) 支持 allowParentModel。显式列表为空时，父模型或默认模型仍可能可用。插件的 server/dsh/subagent-settings.ts 会拒绝启用状态下的空列表，首次初始化判断也未检查这个字段。

## 提案

在隔离 profile 上验证仅配置父模型、同时配置固定默认值、手动名单和旧格式四种情况。对照实际委派结果及设置页的读写，检查首次启动是否擅自扩大授权。先验证上游发行版的设置接口，再决定如何呈现动态授权。

## 考虑过的其他做法

直接放宽空列表校验改动小，但旧版本会拒绝该设置。自动展开父模型便于复用列表界面，但父模型切换后列表就会失准。

## 怎么算做完

在新旧 DSH 各验证一次首次启动、切换父模型、保存设置和重启。已有授权不被覆盖，实际可委派模型与设置页说明一致。
