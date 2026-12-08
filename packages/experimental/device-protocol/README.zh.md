---
description: "云端 Host 与本机执行代理之间的通信协议、品牌 ID、RPC Schema 与跨平台路径工具。"
kind: "package-reference"
---

# @deepseek-ai/dsh-experimental-device-protocol

[English](README.md) | 中文

## 概述

`@deepseek-ai/dsh-experimental-device-protocol` 定义云端 Host（`@deepseek-ai/dsh-experimental-device-hub`）与研发本机代理（`@deepseek-ai/dsh-experimental-device-runner`）共享的 TypeScript 与 Zod 线缆契约。它导出品牌 ID、结构化 `DeviceError` 错误码、WebSocket 多路复用帧、`roots.*` / `fs.*` / `proc.*` RPC Schema，以及跨平台目录围栏判断辅助函数。

## 目录

- [使用本包](#use-this-package)
- [理解实现](#understand-the-implementation)
- [进一步探索](#further-exploration)
- [模型体验](#model-experience)
- [已知限制与延期工作](#known-limitations-and-deferred-work)

-----

<a id="use-this-package"></a>
## 使用本包

直接从包入口导入品牌 ID、错误类型、Zod Schema 与路径辅助函数。

```ts
import {
  DEVICE_PROTOCOL_VERSION,
  DeviceError,
  DeviceId,
  TunnelFrameSchema,
  isPathWithinRoots,
} from '@deepseek-ai/dsh-experimental-device-protocol'
```

-----

<a id="understand-the-implementation"></a>
## 理解实现

<details>
<summary>实现内部 — 点击展开</summary>

| 文件 | 作用 |
|---|---|
| [`src/types.ts`](src/types.ts) | 品牌 ID（`DeviceId`、`PairingCode`、`TunnelRequestId`、`TunnelStreamId`）、`DevicePlatform`、`AuthorizedRoot`、`DeviceRecord`、`DeviceWorkspaceBinding` 与 `DeviceError` |
| [`src/path.ts`](src/path.ts) | 面向 POSIX 与 Windows 路径的跨平台目录包含检查与 `file://` URL 转换 |
| [`src/rpc.ts`](src/rpc.ts) | `roots.*`、`fs.*` 与 `proc.*` RPC 调用的 Zod Schema |
| [`src/frames.ts`](src/frames.ts) | WebSocket 多路复用帧（`hello`、`hello.ack`、`ping`、`pong`、`roots.updated`、`rpc.req`、`rpc.res`、`rpc.cancel`、`stream.data`、`stream.end`） |

</details>

-----

<a id="further-exploration"></a>
## 进一步探索

- [Device Hub](../device-hub/README.zh.md)
- [Device Runner](../device-runner/README.zh.md)
- [Execution Router](../execution-router/README.zh.md)
- [实验性包](../README.zh.md)

-----

<a id="model-experience"></a>
## 模型体验

无直接模型输入。本包只定义线缆协议与路径工具，不注册提示词、工具或会话事件。

#### KV Cache 影响

无直接效果。

## 已知限制与延期工作

<a id="known-limitations-and-deferred-work"></a>

- 协议 v1 覆盖文件读写与非交互式子进程执行；交互式 PTY 流式终端留待后续版本支持。

<a id="dev-note"></a>
### 开发备注

<details>
<summary>维护者工作上下文 — 点击展开</summary>

本 Dev Note 为维护者工作上下文，明确不具权威约束力。

所有隧道线缆帧均在边界处通过 `zod` schema 严格校验。

</details>
