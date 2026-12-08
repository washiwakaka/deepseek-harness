---
description: "Browser UI plugin for managing paired local devices, pairing codes, and dual-mode cloud/device workspaces."
kind: "package-reference"
---

# @deepseek-ai/dsh-experimental-client-ui-device

English | [中文](README.zh.md)

## Summary

`@deepseek-ai/dsh-experimental-client-ui-device` contributes a sidebar footer trigger and modal panel to the Web client. Users can generate one-time pairing codes, copy runner commands, inspect online/offline paired devices, revoke devices, create Pure Cloud Workspaces, or bind an online device's authorized folder as a local code workspace.

## Table of Contents

- [Use this package](#use-this-package)
- [Understand the implementation](#understand-the-implementation)
- [Further Exploration](#further-exploration)
- [Model Experience](#model-experience)
- [Known Limitations and Deferred Work](#known-limitations-and-deferred-work)

-----

<a id="use-this-package"></a>
## Use this package

Mount `@deepseek-ai/dsh-experimental-client-ui-device` together with `@deepseek-ai/dsh-experimental-api-device` via the collaboration profile bundle. Clicking **Local devices** in the sidebar footer opens the device and workspace management dialog.

-----

<a id="understand-the-implementation"></a>
## Understand the implementation

<details>
<summary>Implementation internals — click to expand</summary>

| File | Role |
|---|---|
| [`src/index.ts`](src/index.ts) | Host plugin registering the client module with `ctx.frontendPlugins` |
| [`src/client/mount.ts`](src/client/mount.ts) | Client mount registering 8-locale dictionaries and the `sidebar.footer.action` entry |
| [`src/client/store.ts`](src/client/store.ts) | Reactive store communicating with `device` Typert Remote methods |
| [`src/client/DevicePanel.tsx`](src/client/DevicePanel.tsx) | Modal dialog with paired devices tab and dual-mode workspace creation tab |
| [`locale/`](locale/) | Localized copy across `zh`, `en`, `ja`, `es`, `fr`, `de`, `ru`, and `pt` |

</details>

-----

<a id="further-exploration"></a>
## Further Exploration

- [Device Remote API](../api-device/README.md)
- [Device Hub](../device-hub/README.md)
- [Collaboration room bundle](../collaboration-profile/README.md)

-----

<a id="model-experience"></a>
## Model Experience

None, as this package only renders browser UI controls and invokes the `device` Remote API without submitting model input.

#### KV Cache effect

No direct effect.

## Known Limitations and Deferred Work

<a id="known-limitations-and-deferred-work"></a>

- Reconnecting after a full WebSocket transport drop relies on the next dialog open or Refresh button if the follow stream ends before transport recovery.

<a id="dev-note"></a>
### Dev Note

<details>
<summary>Working context for maintainers — click to expand</summary>

This Dev Note is working context for maintainers and is explicitly non-authoritative.

`mount.ts` guards snapshot writes with a monotonic generation counter so stale responses never overwrite a newly signed-in account.

</details>
