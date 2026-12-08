---
description: "Expose paired device management, one-time pairing codes, remote root browsing, and dual-mode workspace creation through the authenticated Web Remote."
kind: "package-reference"
---

# @deepseek-ai/dsh-experimental-api-device

English | [中文](README.zh.md)

## Summary

The `device` Remote lets browser clients list the signed-in user's paired devices, generate one-time pairing codes, revoke devices, browse authorized roots on an online device, create Pure Cloud Workspaces or Paired Local Device Workspaces, list workspace bindings, and unbind device workspaces.

## Table of Contents

- [Use this package](#use-this-package)
- [Understand the implementation](#understand-the-implementation)
- [Further Exploration](#further-exploration)
- [Model Experience](#model-experience)
- [Known Limitations and Deferred Work](#known-limitations-and-deferred-work)

-----

<a id="use-this-package"></a>
## Use this package

Mount `@deepseek-ai/dsh-experimental-api-device` alongside `@deepseek-ai/dsh-experimental-device-hub` and `@deepseek-ai/dsh-api-gateway`. All methods live under the `device` Typert namespace and authenticate via the active Web session principal.

-----

<a id="understand-the-implementation"></a>
## Understand the implementation

<details>
<summary>Implementation internals — click to expand</summary>

| File | Role |
|---|---|
| [`src/types.ts`](src/types.ts) | Public DTOs returned to browser clients (`DeviceSummary`, `PairingCodeResult`, `DeviceWorkspaceBindingSummary`, `CreateWorkspaceResult`) |
| [`src/index.ts`](src/index.ts) | `DeviceController` exposing `@Remote` RPC methods over `ctx.deviceHub` and `ctx.workspaceRegistry` |

</details>

-----

<a id="further-exploration"></a>
## Further Exploration

- [Device Hub](../device-hub/README.md)
- [Device Client UI](../client-ui-device/README.md)
- [Collaboration room bundle](../collaboration-profile/README.md)

-----

<a id="model-experience"></a>
## Model Experience

None, as this Remote only manages paired devices, live status streams, and workspace bindings for the browser UI.

#### KV Cache effect

No direct effect.

## Known Limitations and Deferred Work

<a id="known-limitations-and-deferred-work"></a>

- Run `pnpm exec tsx scripts/generate-typert.ts` after changing `@Remote` method signatures to refresh generated Typert stubs.

<a id="dev-note"></a>
### Dev Note

<details>
<summary>Working context for maintainers — click to expand</summary>

This Dev Note is working context for maintainers and is explicitly non-authoritative.

All device RPCs enforce signed-in ownership through `ctx.identity.currentAccount()`.

</details>
