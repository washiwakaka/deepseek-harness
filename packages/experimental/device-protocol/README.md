---
description: "Wire protocol, branded IDs, RPC schemas, and cross-platform path helpers for paired local device execution."
kind: "package-reference"
---

# @deepseek-ai/dsh-experimental-device-protocol

English | [中文](README.zh.md)

## Summary

`@deepseek-ai/dsh-experimental-device-protocol` defines the shared TypeScript and Zod wire contract between the cloud Host (`@deepseek-ai/dsh-experimental-device-hub`) and a developer's local runner (`@deepseek-ai/dsh-experimental-device-runner`). It exports branded IDs, structured `DeviceError` codes, WebSocket multiplexing frames, RPC request/response schemas for `roots.*`, `fs.*`, and `proc.*`, and cross-platform root containment helpers.

## Table of Contents

- [Use this package](#use-this-package)
- [Understand the implementation](#understand-the-implementation)
- [Further Exploration](#further-exploration)
- [Model Experience](#model-experience)
- [Known Limitations and Deferred Work](#known-limitations-and-deferred-work)

-----

<a id="use-this-package"></a>
## Use this package

Import branded IDs, error types, Zod schemas, and path helpers directly from the package root.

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
## Understand the implementation

<details>
<summary>Implementation internals — click to expand</summary>

| File | Role |
|---|---|
| [`src/types.ts`](src/types.ts) | Branded IDs (`DeviceId`, `PairingCode`, `TunnelRequestId`, `TunnelStreamId`), `DevicePlatform`, `AuthorizedRoot`, `DeviceRecord`, `DeviceWorkspaceBinding`, and `DeviceError` |
| [`src/path.ts`](src/path.ts) | Cross-platform path containment and `file://` URL conversion for POSIX and Windows paths |
| [`src/rpc.ts`](src/rpc.ts) | Zod schemas for `roots.*`, `fs.*`, and `proc.*` RPC calls |
| [`src/frames.ts`](src/frames.ts) | WebSocket multiplexing frames (`hello`, `hello.ack`, `ping`, `pong`, `roots.updated`, `rpc.req`, `rpc.res`, `rpc.cancel`, `stream.data`, `stream.end`) |

</details>

-----

<a id="further-exploration"></a>
## Further Exploration

- [Device Hub](../device-hub/README.md)
- [Device Runner](../device-runner/README.md)
- [Execution Router](../execution-router/README.md)
- [Experimental packages](../README.md)

-----

<a id="model-experience"></a>
## Model Experience

None, as this package only defines wire schemas and path utilities and registers no prompts, tools, or session events.

#### KV Cache effect

No direct effect.

## Known Limitations and Deferred Work

<a id="known-limitations-and-deferred-work"></a>

- Protocol version 1 covers filesystem operations and non-interactive subprocess execution; interactive PTY streams are deferred to a later version.

<a id="dev-note"></a>
### Dev Note

<details>
<summary>Working context for maintainers — click to expand</summary>

This Dev Note is working context for maintainers and is explicitly non-authoritative.

All wire schemas validate frames at the tunnel boundary using `zod`.

</details>
