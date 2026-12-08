---
description: "云端 Host 服务：管理配对本机设备、反向 WebSocket 隧道、工作区绑定及远端文件/子进程适配器。"
kind: "package-reference"
---

# @deepseek-ai/dsh-experimental-device-hub

[English](README.md) | 中文

## 概述

`@deepseek-ai/dsh-experimental-device-hub` 在云端 Host 上提供 `ctx.deviceHub` Cordis 服务。它签发一次性配对码，通过 `POST /api/device-tunnel/pair` 换取加盐哈希存储的设备令牌，在 `/api/device-tunnel` 接收本机主动发起的反向 WebSocket 长连接，在不修改核心工作区表的前提下独立持久化工作区与设备绑定，并为在线设备构造 `FileSystem` 与 `SubprocessRuntime` 远端适配器。

## 目录

- [使用本包](#use-this-package)
- [理解实现](#understand-the-implementation)
- [进一步探索](#further-exploration)
- [模型体验](#model-experience)
- [已知限制与延期工作](#known-limitations-and-deferred-work)

-----

<a id="use-this-package"></a>
## 使用本包

将 `@deepseek-ai/dsh-experimental-device-hub` 与 `@deepseek-ai/dsh-host-webserver` 及 `@deepseek-ai/dsh-experimental-execution-router` 一同挂载。可通过 `cordis.yml` 或协作组合包 patch 配置 `storeDir`、`pairingTtlMs`、`heartbeatIntervalMs` 与 `leaseTimeoutMs`。

-----

<a id="understand-the-implementation"></a>
## 理解实现

<details>
<summary>实现内部 — 点击展开</summary>

| 文件 | 作用 |
|---|---|
| [`src/index.ts`](src/index.ts) | `DeviceHubService`、HTTP 配对路由与 WS 升级处理 |
| [`src/store.ts`](src/store.ts) | `0600` 原子写入设备清单（`devices.json`）与工作区绑定（`workspace-bindings.json`） |
| [`src/connection.ts`](src/connection.ts) | 多路复用 RPC 帧收发、流式输出路由、取消传播与心跳租约监控 |
| [`src/fs-adapter.ts`](src/fs-adapter.ts) | 将 `FileSystem` 接口通过 RPC 转发到配对设备的适配器 |
| [`src/subprocess-adapter.ts`](src/subprocess-adapter.ts) | 带尾部环形缓冲与远程强杀传播的 `SubprocessRuntime` 适配器 |

</details>

-----

<a id="further-exploration"></a>
## 进一步探索

- [Device Protocol](../device-protocol/README.zh.md)
- [Device Runner](../device-runner/README.zh.md)
- [Execution Router](../execution-router/README.zh.md)
- [Device Remote API](../api-device/README.zh.md)

-----

<a id="model-experience"></a>
## 模型体验

无直接模型输入。本包负责转发由 `@deepseek-ai/dsh-experimental-execution-router` 路由的远端工具操作。

#### KV Cache 影响

无直接效果。

## 已知限制与延期工作

<a id="known-limitations-and-deferred-work"></a>

- 当前隧道连接表位于单实例内存；多副本有状态路由留待后续支持。

<a id="dev-note"></a>
### 开发备注

<details>
<summary>维护者工作上下文 — 点击展开</summary>

本 Dev Note 为维护者工作上下文，明确不具权威约束力。

设备令牌以 SHA-256 哈希形式随设备元数据一起持久化在 `DeviceStore` 中。

</details>
