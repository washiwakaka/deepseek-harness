---
description: "带严格根目录围栏的本机轻量执行代理：主动出站连接云端 Device Hub 执行代码读写与命令。"
kind: "package-bundle"
---

# @deepseek-ai/dsh-experimental-device-runner

[English](README.md) | 中文

## 概述

`@deepseek-ai/dsh-experimental-device-runner` 运行在研发本机，主动向云端 `@deepseek-ai/dsh-experimental-device-hub` 发起反向 WebSocket 隧道。它在 `realpath` 根目录硬围栏之后复用 `@deepseek-ai/dsh-fs-local` 与 `@deepseek-ai/dsh-subprocess-local`，确保云端 Host 只能在显式授权的目录内读写文件与执行命令。

## 目录

- [使用本包](#use-this-package)
- [理解实现](#understand-the-implementation)
- [进一步探索](#further-exploration)
- [模型体验](#model-experience)
- [已知限制与延期工作](#known-limitations-and-deferred-work)

-----

<a id="use-this-package"></a>
## 使用本包

使用云端 Web UI 生成的一次性配对码通过 `dsh` headless overlay 直接启动本机代理，或从 `./runner` 子路径以编程方式嵌入 `DeviceRunner`。

```sh
DSH_RUNNER_HUB=https://hub.example.com DSH_RUNNER_CODE=XXXX-XXXX DSH_RUNNER_ROOTS=/Users/me/projects/demo \
  dsh headless --patch packages/experimental/device-runner/cordis.patch.yml
```

```ts
import { DeviceRunner, pairDeviceWithHub } from '@deepseek-ai/dsh-experimental-device-runner/runner'

const config = await pairDeviceWithHub({
  hubUrl: 'https://hub.example.com',
  pairingCode: 'XXXX-XXXX',
  deviceName: 'My MacBook',
  roots: [{ path: '/Users/me/projects/demo', label: 'demo' }],
})

const runner = new DeviceRunner({ config })
await runner.start()
```

-----

<a id="understand-the-implementation"></a>
## 理解实现

<details>
<summary>实现内部 — 点击展开</summary>

| 文件 | 作用 |
|---|---|
| [`src/config.ts`](src/config.ts) | `0600` 权限凭据配置存储（`~/.dsh-runner/config.json`） |
| [`src/bash-detect.ts`](src/bash-detect.ts) | 跨平台 POSIX `bash` 探测（macOS/Linux 原生，Windows Git Bash / WSL） |
| [`src/root-fence.ts`](src/root-fence.ts) | 解析符号链接的 `realpath` 根目录硬围栏，拦截目录穿越与符号链接逃逸（`DEVICE_ROOT_DENIED`） |
| [`src/rpc-handler.ts`](src/rpc-handler.ts) | `roots.*`、`fs.*` 与 `proc.*` RPC 分发及断连子进程组自动强杀 |
| [`src/runner.ts`](src/runner.ts) | 配对换票、出站 WebSocket 隧道、心跳监控与指数退避重连 |

</details>

-----

<a id="further-exploration"></a>
## 进一步探索

- [Device Protocol](../device-protocol/README.zh.md)
- [Device Hub](../device-hub/README.zh.md)
- [Execution Router](../execution-router/README.zh.md)

-----

<a id="model-experience"></a>
## 模型体验

无直接模型输入。本代理仅按云端 Host 的 RPC 请求在本机授权目录内执行文件与子进程操作。

#### KV Cache 影响

无直接效果。

## 已知限制与延期工作

<a id="known-limitations-and-deferred-work"></a>

- 第一阶段统一 POSIX `bash`（macOS/Linux 原生、Windows Git Bash）；原生 PowerShell 与单文件 SEA 打包留待后续阶段。

<a id="dev-note"></a>
### 开发备注

<details>
<summary>维护者工作上下文 — 点击展开</summary>

本 Dev Note 为维护者工作上下文，明确不具权威约束力。

执行 `pnpm exec tsx scripts/build-device-runner-bundle.ts` 可构建附带 `node-pty` 与 `@vscode/ripgrep` 的独立 `dsh-runner.mjs` 产物。

</details>
