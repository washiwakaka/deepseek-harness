---
description: "按会话动态路由 FileSystem、SubprocessRuntime、SandboxProvider、工具集与环境提示词（纯云端工作区 vs 本机配对设备）。"
kind: "package-reference"
---

# @deepseek-ai/dsh-experimental-execution-router

[English](README.md) | 中文

## 概述

`@deepseek-ai/dsh-experimental-execution-router` 基于 `AsyncLocalStorage` 提供按会话路由的 `ctx.fs`、`ctx.subprocess` 与 `ctx.sandbox`。纯云端工作区会话自动隐藏本地文件与命令行工具；本机配对设备工作区将工具调用透明路由至绑定的研发本机，并在协作房间内强制执行访客读写 ACL。

## 目录

- [使用本包](#use-this-package)
- [理解实现](#understand-the-implementation)
- [进一步探索](#further-exploration)
- [模型体验](#model-experience)
- [已知限制与延期工作](#known-limitations-and-deferred-work)

-----

<a id="use-this-package"></a>
## 使用本包

在 profile patch 中禁用基础 `fs-sandbox`、`subprocess` 与 `sandbox`，并同时挂载 `@deepseek-ai/dsh-experimental-device-hub` 与 `@deepseek-ai/dsh-experimental-execution-router`。可通过插件配置调整 `allowGuestReadOnOwnerDevice` 与 `cloudHiddenTools`。

-----

<a id="understand-the-implementation"></a>
## 理解实现

<details>
<summary>实现内部 — 点击展开</summary>

| 文件 | 作用 |
|---|---|
| [`src/context.ts`](src/context.ts) | `AsyncLocalStorage<ExecutionRouteContext>`（`runWithExecutionRoute` / `currentExecutionRoute`） |
| [`src/routing-fs.ts`](src/routing-fs.ts) | `RoutingFileSystem`：在远端设备适配器与独立本地 fallback 之间动态分发 |
| [`src/routing-subprocess.ts`](src/routing-subprocess.ts) | `RoutingSubprocessRuntime`：动态分发子进程调用 |
| [`src/routing-sandbox.ts`](src/routing-sandbox.ts) | `RoutingSandboxProvider`：远端路由交由本机围栏把关，本地 fallback 保留沙箱 |
| [`src/index.ts`](src/index.ts) | `ExecutionRouterService`：挂载 `working-directory/access`、`tools/execute`、`tools/pre-execute`、`agent/created` 与 `systemPrompt` |

</details>

-----

<a id="further-exploration"></a>
## 进一步探索

- [Device Hub](../device-hub/README.zh.md)
- [Device Runner](../device-runner/README.zh.md)
- [协作房间组合包](../collaboration-profile/README.zh.md)

-----

<a id="model-experience"></a>
## 模型体验

### 执行环境段落

#### 模型可见内容

注册动态 `execution-router/environment` 系统提示词段落，向模型如实说明当前会话处于「纯云端工作区」（无本地文件与命令工具）还是「已配对本机研发设备」（含在线/离线状态、平台、远端工作目录与 bash 路径）。同时将 `working-directory:current` 改写为本机设备的 `remoteRoot`（在纯云端工作区中则移除），并通过 `agent.ctx.tools.restrict({ deny })` 在纯云端工作区隐藏本地文件与命令行工具。

##### 环境段落示例

```markdown
## Execution Environment
- Workspace mode: Pure Cloud Workspace (no local repository or developer device attached).
- Local filesystem and shell tools are disabled in this workspace. Use the available cloud tools, MCP integrations, web tools, and uploaded attachments.
```

#### Token 影响

每个会话为环境说明增加约 40–70 个 token；同时在纯云端工作区隐藏本地文件与命令行工具定义，可净减少数百个 token 的提示词开销。

#### KV Cache 影响

只要会话的工作区绑定与设备在线状态不变，系统提示词在多轮对话中保持稳定；仅在设备上下线切换时更新该段落。

## 已知限制与延期工作

<a id="known-limitations-and-deferred-work"></a>

- 协作房间内对非设备主人访客强制只读（硬拒绝写文件与命令执行），且阻止访客私有分支静默继承房主的本机设备绑定。

<a id="dev-note"></a>
### 开发备注

<details>
<summary>维护者工作上下文 — 点击展开</summary>

本 Dev Note 为维护者工作上下文，明确不具权威约束力。

直连工作区查询在无权限或设备离线时严格 fail-closed（抛出 `DEVICE_ACCESS_DENIED` / `DEVICE_OFFLINE`），绝不回退到云端宿主机。

</details>
