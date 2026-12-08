---
description: "Per-session execution router switching FileSystem, SubprocessRuntime, SandboxProvider, tools, and prompts between pure cloud workspaces and paired local devices."
kind: "package-reference"
---

# @deepseek-ai/dsh-experimental-execution-router

English | [中文](README.zh.md)

## Summary

`@deepseek-ai/dsh-experimental-execution-router` provides session-scoped `ctx.fs`, `ctx.subprocess`, and `ctx.sandbox` implementations backed by `AsyncLocalStorage`. Sessions in pure cloud workspaces automatically hide local filesystem and shell tools, while sessions in paired device workspaces route tool operations to the bound developer device and enforce collaboration guest ACLs.

## Table of Contents

- [Use this package](#use-this-package)
- [Understand the implementation](#understand-the-implementation)
- [Further Exploration](#further-exploration)
- [Model Experience](#model-experience)
- [Known Limitations and Deferred Work](#known-limitations-and-deferred-work)

-----

<a id="use-this-package"></a>
## Use this package

Disable the base `fs-sandbox`, `subprocess`, and `sandbox` entries in a profile patch and mount `@deepseek-ai/dsh-experimental-device-hub` together with `@deepseek-ai/dsh-experimental-execution-router`. Configure `allowGuestReadOnOwnerDevice` and `cloudHiddenTools` via plugin config.

-----

<a id="understand-the-implementation"></a>
## Understand the implementation

<details>
<summary>Implementation internals — click to expand</summary>

| File | Role |
|---|---|
| [`src/context.ts`](src/context.ts) | `AsyncLocalStorage<ExecutionRouteContext>` (`runWithExecutionRoute` / `currentExecutionRoute`) |
| [`src/routing-fs.ts`](src/routing-fs.ts) | `RoutingFileSystem` delegating to the paired device adapter or isolated local fallback |
| [`src/routing-subprocess.ts`](src/routing-subprocess.ts) | `RoutingSubprocessRuntime` delegating subprocess calls |
| [`src/routing-sandbox.ts`](src/routing-sandbox.ts) | `RoutingSandboxProvider` passing through remote commands while confining local fallback calls |
| [`src/index.ts`](src/index.ts) | `ExecutionRouterService` hooks for `working-directory/access`, `tools/execute`, `tools/pre-execute`, `agent/created`, and `systemPrompt` |

</details>

-----

<a id="further-exploration"></a>
## Further Exploration

- [Device Hub](../device-hub/README.md)
- [Device Runner](../device-runner/README.md)
- [Collaboration room bundle](../collaboration-profile/README.md)

-----

<a id="model-experience"></a>
## Model Experience

### Execution Environment Section

#### What the model sees

Registers a dynamic `execution-router/environment` system prompt section stating whether the current session runs in a Pure Cloud Workspace (without local file or shell tools) or on a Paired Local Developer Device (including online/offline status, platform, remote workspace root, and bash path). Also rewrites `working-directory:current` to the paired device's `remoteRoot` (or omits it in Pure Cloud Workspaces) and hides local filesystem and shell tools in Pure Cloud Workspaces via `agent.ctx.tools.restrict({ deny })`.

##### Example environment section

```markdown
## Execution Environment
- Workspace mode: Pure Cloud Workspace (no local repository or developer device attached).
- Local filesystem and shell tools are disabled in this workspace. Use the available cloud tools, MCP integrations, web tools, and uploaded attachments.
```

#### Token effect

Adds roughly 40–70 tokens for the environment section per session, while removing local filesystem and shell tool definitions in Pure Cloud Workspaces reduces prompt overhead by several hundred tokens.

#### KV Cache effect

Stable across turns within a session as long as the workspace binding and device online status remain unchanged; flipping device connectivity updates only the environment section.

## Known Limitations and Deferred Work

<a id="known-limitations-and-deferred-work"></a>

- Collaboration guest ACL enforces read-only access on the room owner's paired device and prevents guest private branches from silently inheriting the owner's device binding.

<a id="dev-note"></a>
### Dev Note

<details>
<summary>Working context for maintainers — click to expand</summary>

This Dev Note is working context for maintainers and is explicitly non-authoritative.

Direct workspace lookups fail closed with `DEVICE_ACCESS_DENIED` / `DEVICE_OFFLINE` rather than falling back to the cloud host.

</details>
