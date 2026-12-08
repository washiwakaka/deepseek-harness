---
description: "通过鉴权 Web Remote 暴露本机设备管理、配对码签发、远端授权目录浏览与双模式工作区创建接口。"
kind: "package-reference"
---

# @deepseek-ai/dsh-experimental-api-device

[English](README.md) | 中文

## 概述

`device` Remote 让浏览器客户端查询当前账号的配对本机设备、生成一次性配对码、解绑设备、浏览在线设备的授权目录、创建「纯云端工作区」或「本机设备工作区」，以及查看与解除工作区设备绑定。

## 目录

- [使用本包](#use-this-package)
- [理解实现](#understand-the-implementation)
- [进一步探索](#further-exploration)
- [模型体验](#model-experience)
- [已知限制与延期工作](#known-limitations-and-deferred-work)

-----

<a id="use-this-package"></a>
## 使用本包

将 `@deepseek-ai/dsh-experimental-api-device` 与 `@deepseek-ai/dsh-experimental-device-hub` 及 `@deepseek-ai/dsh-api-gateway` 一同挂载。所有接口位于 `device` Typert 命名空间下，按当前登录账号鉴权。

-----

<a id="understand-the-implementation"></a>
## 理解实现

<details>
<summary>实现内部 — 点击展开</summary>

| 文件 | 作用 |
|---|---|
| [`src/types.ts`](src/types.ts) | 面向浏览器的 DTO 类型（`DeviceSummary`、`PairingCodeResult`、`DeviceWorkspaceBindingSummary`、`CreateWorkspaceResult`） |
| [`src/index.ts`](src/index.ts) | `DeviceController`：基于 `ctx.deviceHub` 与 `ctx.workspaceRegistry` 暴露 `@Remote` 方法 |

</details>

-----

<a id="further-exploration"></a>
## 进一步探索

- [Device Hub](../device-hub/README.zh.md)
- [Device Client UI](../client-ui-device/README.zh.md)
- [协作房间组合包](../collaboration-profile/README.zh.md)

-----

<a id="model-experience"></a>
## 模型体验

无直接模型输入。本 Remote 仅服务于浏览器端的设备与工作区管理。

#### KV Cache 影响

无直接效果。

## 已知限制与延期工作

<a id="known-limitations-and-deferred-work"></a>

- 修改 `@Remote` 方法签名后需执行 `pnpm exec tsx scripts/generate-typert.ts` 重新生成 Typert 胶水代码。

<a id="dev-note"></a>
### 开发备注

<details>
<summary>维护者工作上下文 — 点击展开</summary>

本 Dev Note 为维护者工作上下文，明确不具权威约束力。

所有设备 RPC 均通过 `ctx.identity.currentAccount()` 校验已登录归属者身份。

</details>
