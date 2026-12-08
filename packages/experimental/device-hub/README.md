---
description: "Cloud Host service managing paired developer devices, reverse WebSocket tunnels, workspace bindings, and remote FS/subprocess adapters."
kind: "package-reference"
---

# @deepseek-ai/dsh-experimental-device-hub

English | [中文](README.zh.md)

## Summary

`@deepseek-ai/dsh-experimental-device-hub` provides the `ctx.deviceHub` Cordis service on the cloud Host. It issues one-time pairing codes, exchanges them over `POST /api/device-tunnel/pair` for hashed device tokens, accepts outbound reverse WebSocket tunnels at `/api/device-tunnel`, persists workspace-to-device bindings outside core workspace tables, and constructs `FileSystem` and `SubprocessRuntime` adapters backed by a live paired device.

## Table of Contents

- [Use this package](#use-this-package)
- [Understand the implementation](#understand-the-implementation)
- [Further Exploration](#further-exploration)
- [Model Experience](#model-experience)
- [Known Limitations and Deferred Work](#known-limitations-and-deferred-work)

-----

<a id="use-this-package"></a>
## Use this package

Mount `@deepseek-ai/dsh-experimental-device-hub` alongside `@deepseek-ai/dsh-host-webserver` and `@deepseek-ai/dsh-experimental-execution-router`. Configure `storeDir`, `pairingTtlMs`, `heartbeatIntervalMs`, and `leaseTimeoutMs` through `cordis.yml` or the collaboration bundle patch.

-----

<a id="understand-the-implementation"></a>
## Understand the implementation

<details>
<summary>Implementation internals — click to expand</summary>

| File | Role |
|---|---|
| [`src/index.ts`](src/index.ts) | `DeviceHubService`, HTTP pairing route, and WS upgrade handler |
| [`src/store.ts`](src/store.ts) | Atomic `0600` JSON persistence for paired devices (`devices.json`) and workspace bindings (`workspace-bindings.json`) |
| [`src/connection.ts`](src/connection.ts) | Multiplexed RPC framing, stream routing, cancellation, and heartbeat lease supervision |
| [`src/fs-adapter.ts`](src/fs-adapter.ts) | `FileSystem` adapter forwarding operations over RPC to a paired device |
| [`src/subprocess-adapter.ts`](src/subprocess-adapter.ts) | `SubprocessRuntime` adapter with bounded tail buffers and remote cancel/terminate propagation |

</details>

-----

<a id="further-exploration"></a>
## Further Exploration

- [Device Protocol](../device-protocol/README.md)
- [Device Runner](../device-runner/README.md)
- [Execution Router](../execution-router/README.md)
- [Device Remote API](../api-device/README.md)

-----

<a id="model-experience"></a>
## Model Experience

Indirectly, through `@deepseek-ai/dsh-experimental-execution-router` and the tool packages whose file and subprocess calls travel across the device tunnel.

#### KV Cache effect

No direct effect.

## Known Limitations and Deferred Work

<a id="known-limitations-and-deferred-work"></a>

- Single-instance in-memory tunnel registry; multi-replica sticky routing is deferred.

<a id="dev-note"></a>
### Dev Note

<details>
<summary>Working context for maintainers — click to expand</summary>

This Dev Note is working context for maintainers and is explicitly non-authoritative.

Device credentials are stored as SHA-256 hashes alongside device metadata in `DeviceStore`.

</details>
