---
description: "Lightweight local execution agent that connects outbound to a cloud Device Hub with strict root confinement."
kind: "package-bundle"
---

# @deepseek-ai/dsh-experimental-device-runner

English | [中文](README.zh.md)

## Summary

`@deepseek-ai/dsh-experimental-device-runner` runs on a developer's laptop or workstation and opens an outbound WebSocket tunnel to a cloud `@deepseek-ai/dsh-experimental-device-hub`. It reuses `@deepseek-ai/dsh-fs-local` and `@deepseek-ai/dsh-subprocess-local` behind a realpath root fence so the cloud Host can only read, edit, or execute commands inside explicitly authorized directories.

## Table of Contents

- [Use this package](#use-this-package)
- [Understand the implementation](#understand-the-implementation)
- [Further Exploration](#further-exploration)
- [Model Experience](#model-experience)
- [Known Limitations and Deferred Work](#known-limitations-and-deferred-work)

-----

<a id="use-this-package"></a>
## Use this package

Pair a device with a one-time pairing code generated in the cloud Web UI via the supported `dsh` headless patch, or embed `DeviceRunner` programmatically from the `./runner` subpath.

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
## Understand the implementation

<details>
<summary>Implementation internals — click to expand</summary>

| File | Role |
|---|---|
| [`src/config.ts`](src/config.ts) | `0600` credential config storage (`~/.dsh-runner/config.json`) |
| [`src/bash-detect.ts`](src/bash-detect.ts) | Cross-platform POSIX `bash` executable detection (macOS/Linux native, Windows Git Bash / WSL) |
| [`src/root-fence.ts`](src/root-fence.ts) | Symlink-resolving realpath root containment guard rejecting traversal and symlink escapes (`DEVICE_ROOT_DENIED`) |
| [`src/rpc-handler.ts`](src/rpc-handler.ts) | Dispatch for `roots.*`, `fs.*`, and `proc.*` RPCs with disconnect process-group teardown |
| [`src/runner.ts`](src/runner.ts) | Pairing exchange, outbound WebSocket loop, heartbeat watchdog, and exponential backoff reconnect |

</details>

-----

<a id="further-exploration"></a>
## Further Exploration

- [Device Protocol](../device-protocol/README.md)
- [Device Hub](../device-hub/README.md)
- [Execution Router](../execution-router/README.md)

-----

<a id="model-experience"></a>
## Model Experience

Indirectly, through the cloud Host tools whose remote filesystem and subprocess RPCs execute on the paired developer machine.

#### KV Cache effect

No direct effect.

## Known Limitations and Deferred Work

<a id="known-limitations-and-deferred-work"></a>

- Phase 1 targets POSIX `bash` (native on macOS/Linux, Git Bash on Windows); native PowerShell and single-file SEA packaging are deferred.

<a id="dev-note"></a>
### Dev Note

<details>
<summary>Working context for maintainers — click to expand</summary>

This Dev Note is working context for maintainers and is explicitly non-authoritative.

Run `pnpm exec tsx scripts/build-device-runner-bundle.ts` to produce a standalone `dsh-runner.mjs` bundle with `node-pty` and `@vscode/ripgrep`.

</details>
