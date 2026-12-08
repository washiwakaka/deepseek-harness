---
description: "浏览器端 UI 插件：管理配对本机设备、一次性配对码与纯云端/本机双模式工作区。"
kind: "package-reference"
---

# @deepseek-ai/dsh-experimental-client-ui-device

[English](README.md) | 中文

## 概述

`@deepseek-ai/dsh-experimental-client-ui-device` 为 Web 客户端贡献侧栏底部入口与管理弹窗。用户可生成一次性配对码、一键复制配对命令、查看在线/离线设备列表、解绑设备、一键新建纯云端工作区，或从在线本机设备的授权目录创建代码仓库工作区。

## 目录

- [使用本包](#use-this-package)
- [理解实现](#understand-the-implementation)
- [进一步探索](#further-exploration)
- [模型体验](#model-experience)
- [已知限制与延期工作](#known-limitations-and-deferred-work)

-----

<a id="use-this-package"></a>
## 使用本包

通过协作组合包将 `@deepseek-ai/dsh-experimental-client-ui-device` 与 `@deepseek-ai/dsh-experimental-api-device` 一同挂载。点击侧栏底部的「本机设备」即可打开设备与工作区管理弹窗。

-----

<a id="understand-the-implementation"></a>
## 理解实现

<details>
<summary>实现内部 — 点击展开</summary>

| 文件 | 作用 |
|---|---|
| [`src/index.ts`](src/index.ts) | Host 插件：向 `ctx.frontendPlugins` 注册客户端模块 |
| [`src/client/mount.ts`](src/client/mount.ts) | 客户端挂载：注册 8 语种词典与 `sidebar.footer.action` 入口 |
| [`src/client/store.ts`](src/client/store.ts) | 响应式状态管理，调用 `device` Typert Remote 接口 |
| [`src/client/DevicePanel.tsx`](src/client/DevicePanel.tsx) | 双标签管理弹窗（我的本机设备 / 新建工作区） |
| [`locale/`](locale/) | 覆盖 `zh`、`en`、`ja`、`es`、`fr`、`de`、`ru`、`pt` 的多语言词典 |

</details>

-----

<a id="further-exploration"></a>
## 进一步探索

- [Device Remote API](../api-device/README.zh.md)
- [Device Hub](../device-hub/README.zh.md)
- [协作房间组合包](../collaboration-profile/README.zh.md)

-----

<a id="model-experience"></a>
## 模型体验

无直接模型输入。本包仅提供浏览器端交互控件并调用 `device` Remote 接口。

#### KV Cache 影响

无直接效果。

## 已知限制与延期工作

<a id="known-limitations-and-deferred-work"></a>

- 若 WebSocket 传输完全中断导致实时订阅流结束，可在下次打开弹窗或点击「刷新」时重新拉取状态。

<a id="dev-note"></a>
### 开发备注

<details>
<summary>维护者工作上下文 — 点击展开</summary>

本 Dev Note 为维护者工作上下文，明确不具权威约束力。

`mount.ts` 通过单调递增的 generation 计数器保护快照写入，防止旧账号晚到响应覆盖新登录账号状态。

</details>
