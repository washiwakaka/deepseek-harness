# Agent Note: Cloud Host with reverse-tunnel local device runner

Status: proposed

English | [中文](2026-12-04-cloud-host-remote-device-runner.zh.md)

## Problem

When DeepSeek Harness Web runs on a central cloud server with multi-user identity and collaboration rooms, two distinct user workflows collide on the same Host process. Product managers only need cloud-side tools such as Feishu MCP and uploaded attachments without touching server or local disk files, whereas developers need the cloud Agent to read and edit repositories and run shell commands on their own laptops behind corporate NAT. Running Host-local `fs-sandbox` and `subprocess-local` exposes only the server filesystem, and replacing the cloud Host with per-developer LiveShare hosts splits product and engineering into separate entry points while taking shared rooms offline whenever a laptop sleeps.

## Proposal

Keep one central cloud Web Host (with `identity`, `collaboration`, and cloud MCP) and add an experimental low-intrusion reverse-tunnel execution layer composed through `cordis.patch.yml`, leaving `packages/workspace/workspace`, `agent-loop`, and model-facing tool schemas unchanged in Phase 1.

Workspaces split cleanly into two modes tracked outside the core workspace store:

- **Cloud-only workspace (default for product users)**: no local device binding; a per-session tool visibility policy hides local filesystem and shell tools (`read`, `edit`, `write`, `apply_patch`, `glob`, `grep`, `bash`, `pwsh`, `terminal`) so the model sees only cloud MCP tools (such as Feishu), web tools, and uploaded attachments while saving system and tool tokens.
- **Bound device workspace (for developers)**: linked in a `device-hub` sidecar mapping (`workspaceId -> { deviceId, remoteRoot, ownerAccountId, platform }`) while the core `WorkspaceRegistry` holds a lightweight empty placeholder directory so existing sidebar, Session, and collaboration-room code stays unchanged.

Developers run a lightweight local agent (`dsh-runner`) that dials outbound WSS to the cloud Host using a paired device token and exposes only explicitly authorized root directories. Cloud Host replaces `fs-sandbox`, `subprocess`, and `sandbox` in the overlay with routing facades backed by `AsyncLocalStorage`, forwarding file operations (cross-platform on macOS, Linux, and Windows) and shell execution (POSIX `bash` on macOS/Linux and Git Bash or WSL2 on Windows in Phase 1) over the active device tunnel. In collaboration rooms, guests are restricted to read-only inspection or plain discussion on another owner's device; all writes and shell commands on a device are hard-denied for non-owners.

## Package topology

All Phase 1 packages live under `packages/experimental/` and wire in via `collaboration-profile/cordis.patch.yml` (or a dedicated overlay patch):

| Package | Role | Key dependencies |
|---|---|---|
| `@deepseek-ai/dsh-experimental-device-protocol` | Shared wire protocol: WS frame types, handshake, pairing payloads, heartbeat lease, cancellation, and Zod validation for `roots.*`, `fs.*`, and `proc.*` RPCs | `zod`, `@deepseek-ai/dsh-fs` error codes |
| `@deepseek-ai/dsh-experimental-device-hub` | Cloud Host service: registers HTTP pairing and WSS `/api/device-tunnel` upgrade routes on `ctx.webServer`, persists `DeviceRecord` and `workspaceId -> device` bindings, manages live tunnels, and exposes `DeviceFileSystemAdapter` / `DeviceSubprocessAdapter` | `@deepseek-ai/dsh-host-webserver`, `@deepseek-ai/dsh-experimental-identity`, `@deepseek-ai/dsh-fs`, `@deepseek-ai/dsh-subprocess` |
| `@deepseek-ai/dsh-experimental-execution-router` | Cloud routing layer: binds per-call `ExecutionRouteContext` in `tools/execute` via `AsyncLocalStorage`, provides `RoutingFileSystem` (`ctx.fs`), `RoutingSubprocessRuntime` (`ctx.subprocess`), `RoutingSandbox` (`ctx.sandbox`), cloud-only tool filtering, collaboration device ACL in `tools/pre-execute`, and `cwd` translation | `@deepseek-ai/dsh-fs-sandbox`, `@deepseek-ai/dsh-subprocess-local`, `@deepseek-ai/dsh-sandbox-local`, `@deepseek-ai/dsh-experimental-device-hub` |
| `@deepseek-ai/dsh-experimental-api-device` | Typert Remote namespace (`remote.device`): list owned devices, mint 5-minute single-use pairing codes, revoke devices, browse exposed device roots, and create or inspect bound device workspaces | `@deepseek-ai/dsh-typert-protocol`, `@deepseek-ai/dsh-api-remote-access`, `@deepseek-ai/dsh-experimental-device-hub` |
| `@deepseek-ai/dsh-experimental-client-ui-device` | Web client UI (8 locales): "My local devices" manager, one-click copy pairing command, "Cloud workspace / Local device folder" create flow, and online/offline workspace indicators | `@deepseek-ai/dsh-client-ui-renderer`, `@deepseek-ai/dsh-client-locale`, `@deepseek-ai/dsh-experimental-api-device` |
| `@deepseek-ai/dsh-experimental-device-runner` | Local developer CLI (`dsh-runner connect` / `dsh-runner start`): outbound WSS client, root-directory containment guard, local `fs-sandbox` + `subprocess-local` executor, lease-expiry process-group cleanup, and local audit log | `@deepseek-ai/dsh-fs-sandbox`, `@deepseek-ai/dsh-subprocess-local`, `@deepseek-ai/dsh-experimental-device-protocol` |

## Execution steps

Execute one step at a time and pass every listed check before advancing. If implementation uncovers a mismatch with existing hooks or assumptions, update this plan before proceeding so the plan stays authoritative.

### Step 0: Freeze pre-flight seams and baseline

- Inspect and confirm the exact Cordis entry ids in `packages/bundle/base/cordis.patch.yml` (`fs-sandbox`, `subprocess`, `sandbox`, `working-directory`), `ctx.webServer` HTTP/upgrade hooks in `packages/host/webserver/src/index.ts`, and `ctx.tools` per-agent restriction hooks in `packages/core/tools/src/`.
- Confirm workspace placeholder root convention under `$DSH_HOME/device-workspaces/<workspaceId>` and device state storage under `$DSH_HOME/devices/`.
- Confirm `packages/experimental/collaboration-profile/cordis.patch.yml` overlay strategy so default `web` profile remains untouched when the experimental bundle is not enabled.
- Verification: `git status` clean and baseline collaboration tests pass.

### Step 1: Build `@deepseek-ai/dsh-experimental-device-protocol`

- Define branded `DeviceId`, `PairingCode`, `TunnelStreamId`, and `ProtocolVersion = 1`.
- Define multiplexed JSON + binary-safe (base64/chunked) frame schemas: `hello` / `hello.ack` (including `platform`, `shellKind`, `roots`, `maxFrameBytes`, `heartbeatMs`, `leaseMs`), `ping` / `pong`, `roots.updated`, `rpc.req` / `rpc.res`, `rpc.cancel`, `stream.data` / `stream.end`.
- Define Zod schemas for `roots.list`, `roots.browse`, all `FileSystem` operations (`fs.resolve`, `fs.stat`, `fs.lstat`, `fs.readText`, `fs.stream`, `fs.readBytes`, `fs.readByteRange`, `fs.listDir`, `fs.writeText`, `fs.writeBytes`, `fs.editText`, `fs.patchText`, `fs.deleteFile`, `fs.moveFile`), and `proc.which` / `proc.spawn` / `proc.signal`.
- Define deterministic error codes (`DEVICE_OFFLINE`, `DEVICE_DISCONNECTED`, `DEVICE_ROOT_DENIED`, `DEVICE_PAIRING_INVALID`, `DEVICE_REVOKED`, `DEVICE_PROTOCOL_MISMATCH`) and `FsError` mapping without assuming POSIX-only paths.
- Verification: unit tests covering schema encode/decode, invalid frame rejection, path-independent validation, and `pnpm run typecheck`.

### Step 2: Build `@deepseek-ai/dsh-experimental-device-hub` (cloud tunnel, auth, and adapters)

- Persist `DeviceRecord` (storing only `sha256(deviceToken)`, never plaintext) and `WorkspaceDeviceBinding` (`workspaceId -> { deviceId, remoteRoot, ownerAccountId, platform }`) with atomic writes and file locking.
- Register `POST /api/device-tunnel/pair` (exchanges single-use 5-minute pairing code for `deviceId` + `deviceToken`) and WSS upgrade route `/api/device-tunnel` (authenticates `Bearer <deviceToken>`, rejects revoked devices with close code `4003`) on `ctx.webServer`.
- Implement connection registry `Map<DeviceId, LiveDeviceTunnel>` with heartbeat monitoring, backpressure/frame-size caps, pending RPC cancellation on `AbortSignal`, and immediate `DEVICE_DISCONNECTED` rejection of all in-flight calls on disconnect (never auto-retrying side-effectful calls).
- Implement `DeviceFileSystemAdapter` (preserving `targetKey` + `WeakMap<FsTarget, DeviceId>` and platform-aware `contains` for both `/` and `\`) and `DeviceSubprocessAdapter` (streaming stdout/stderr chunks, forwarding `AbortSignal` to `proc.signal`, scrubbing cloud secrets via `scrubbedParentEnv()`).
- Verification: unit and local loopback WS tests for pairing, duplicate/expired code refusal, token revocation (`4003`), heartbeat timeout cleanup, concurrent RPC multiplexing, and `FsError` preservation.

### Step 3: Build `@deepseek-ai/dsh-experimental-device-runner` (local developer CLI)

- Implement `dsh-runner connect --server <url> --code <code> --root <dir>...` (pairs, saves credentials in `~/.dsh-runner/credentials.json` with `0600` permissions, then starts tunnel) and `dsh-runner start [--root <dir>...]` (reuses saved credentials, exponential backoff reconnect `1s..30s`, halts reconnect on `4003` revoked).
- Enforce local root containment before every `fs.*` and `proc.spawn(cwd)`: resolve realpath on the developer machine and reject any target or symlink outside the explicitly configured `roots` with `DEVICE_ROOT_DENIED`.
- Back `fs.*` with `@deepseek-ai/dsh-fs-sandbox` (cross-platform macOS/Linux/Windows) and `proc.*` with `@deepseek-ai/dsh-subprocess-local` (POSIX `bash` on macOS/Linux; locate Git Bash or WSL `bash` on Windows, failing with a clear setup hint if absent).
- Enforce heartbeat lease expiry: if the tunnel drops or misses `leaseMs`, send `SIGTERM -> killGraceMs -> SIGKILL` to every spawned process group so no orphan processes survive disconnect.
- Emit concise local terminal audit lines for every file mutation and shell invocation, and cleanly terminate all children on `SIGINT` / `SIGTERM`.
- Verification: loopback end-to-end tests against `device-hub` verifying `readText` / `editText` / `writeText` / `patchText` / `deleteFile` / `moveFile`, `../` and symlink escape blocking, `proc.spawn` streaming + mid-flight `AbortSignal` kill, and lease-expiry orphan cleanup.

### Step 4: Build `@deepseek-ai/dsh-experimental-execution-router` (routing facades and access policies)

- Create `AsyncLocalStorage<ExecutionRouteContext>` (`{ sessionId, workspaceId, target, callerAccountId }`) populated inside a `tools/execute` waterfall listener and `agent/pre-step` / `workingDirectory` resolution so concurrent sessions never cross-route.
- Implement `RoutingFileSystem` (`ctx.fs`), `RoutingSubprocessRuntime` (`ctx.subprocess`), and `RoutingSandbox` (`ctx.sandbox`):
  - For bound device workspaces: delegate to `deviceHub.fsFor(deviceId)` and `deviceHub.subprocessFor(deviceId)`, translating the Session's placeholder `cwd` to `binding.remoteRoot` so the model always sees the developer's real local path.
  - For unbound (cloud-only) workspaces: delegate internal/system reads to cloud local backend, and refuse model-triggered local filesystem/shell mutations.
- Hide local filesystem and shell tools (`read`, `edit`, `write`, `apply_patch`, `glob`, `grep`, `bash`, `pwsh`, `terminal`) on cloud-only sessions via `ctx.tools` per-agent restriction so product sessions expose only cloud MCP (such as Feishu), web tools, and attachments.
- Inject execution-target facts into `systemPrompt` (cloud-only mode vs bound device `platform`, `shellKind`, and real `remoteRoot`).
- Enforce collaboration device ACL in `tools/pre-execute`: when `target.kind === 'device'` and `callerAccountId !== target.ownerAccountId`, allow read-only tools (`read`, `read_image`, `glob`, `grep`) only when allowed by policy and hard-deny all mutating file tools and shell commands with a clear localized reason.
- Verification: multi-session concurrency tests proving Session A (cloud-only) sees no local tools, Session B (Alice's device) reads/edits/runs bash on Alice's runner, Session C (Bob's device) routes exclusively to Bob's runner, and Bob inside Alice's collaboration room is hard-denied on `edit`/`write`/`bash`.

### Step 5: Build `@deepseek-ai/dsh-experimental-api-device` (Typert Remote API)

- Expose `remote.device` methods gated by `remoteAccess` and `identity`:
  - `listDevices()`: returns only the signed-in user's devices with live online status and exposed `roots`.
  - `createPairingCode()`: generates a 5-minute single-use code plus ready-to-copy CLI command using the server's public URL.
  - `revokeDevice({ deviceId })`: revokes the token and closes any active tunnel (owner or admin).
  - `browseDeviceRoots({ deviceId, path? })`: lists authorized roots or subdirectories inside an authorized root (owner only).
  - `createDeviceWorkspace({ deviceId, remoteRoot, title? })`: verifies ownership and root containment, creates the empty cloud placeholder directory, registers the Workspace through `workspaceController`, and records the `workspaceId -> device` binding atomically.
  - `listWorkspaceBindings()`: returns device binding and live online/offline status for visible workspaces, plus live event stream on `device/status-changed`.
- Verification: host RPC tests covering owner isolation (Bob cannot browse or bind Alice's device), admin revocation, and workspace deletion cleanup (deleting a workspace removes its sidecar binding).

### Step 6: Build `@deepseek-ai/dsh-experimental-client-ui-device` (Web UI across 8 locales)

- Register localized dictionaries (`zh`, `en`, `ja`, `es`, `fr`, `de`, `ru`, `pt`) with sentence-case English copy; pass `verify-client-ui-i18n`.
- Add "Local devices" entry in the sidebar/account area showing bound devices (name, OS icon, online/offline badge, exposed roots, revoke button) and a "Connect local device" modal with one-click copy command and automatic connected state transition.
- Enhance workspace creation flow with two clear paths:
  - **Cloud workspace** (zero setup, tailored for Feishu / cloud MCP and attachments);
  - **Local device folder** (select online device → browse authorized root/subfolder → create workspace).
- Render subtle device indicators and offline banners on bound device workspaces so users can still read history, chat in collaboration rooms, or call cloud MCP while offline, and see a clear reconnect prompt if local tools are invoked.
- Verification: client unit tests (100% coverage on new routing/store logic), `verify-client-ui-i18n`, `verify-export-jsdoc`, and full `pnpm run build && pnpm run typecheck`.

### Step 7: Wire overlay composition and collaboration safeguards

- Add the new experimental packages to `packages/experimental/collaboration-profile/cordis.patch.yml` (or a composable `device-runner-profile` patch) replacing `fs-sandbox`, `subprocess`, and `sandbox` with `execution-router`.
- Ensure collaboration branch creation by a guest in a room bound to the creator's device defaults the guest's private branch to a cloud workspace (or the guest's own selected workspace), never silently binding the creator's laptop.
- Update package READMEs (`README.md`, `README.zh.md`, `README.i18n.yaml`) and pass doc gates.
- Verification: default `web` profile isolation check (unaffected without overlay) + full collaboration and device test suites.

### Step 8: Real-browser and real-runner end-to-end verification

- Launch an isolated cloud Web Host (with mock LLM SSE server + collaboration + device runner overlay) and a real `dsh-runner` process targeting a temporary local repository directory.
- Verify with Playwright in light mode, dark mode, and narrow viewport (capturing screenshots for visual inspection):
  1. Product user signs in → creates a cloud-only workspace → verifies local fs/bash tools are hidden while cloud tools work cleanly.
  2. Developer signs in → generates pairing code → connects `dsh-runner` → creates a local device workspace → sends a task that runs `read`, `edit`, and `bash` → verifies real files on local disk changed and `bash` output streamed back.
  3. Developer stops `dsh-runner` → verifies sidebar shows offline indicator, history remains readable, and a local tool call fails cleanly without crashing the server; restarting `dsh-runner` restores online status automatically.
  4. Developer invites product user into the device-bound collaboration room → verifies product user can read discussion and room replies, while any attempt by product user to trigger file writes or shell commands on developer's machine is hard-denied.

### Step 9: Hardening and Phase 2 backlog (deferred until Phase 1 ships)

- Defer until Phase 1 is proven in daily team use:
  - Native Windows `pwsh` dynamic tool switching (`tool-pwsh` when target `platform === 'win32'`).
  - Interactive persistent terminals (`term.*` frames wired to `terminal-panel`).
  - Single-binary SEA packaging for `dsh-runner` (macOS / Windows / Linux).
  - `@` file mention completion bridged over `roots.browse` / `fs.listDir`.
  - Local stdio MCP passthrough over the same WSS device tunnel.

## Security and collaboration matrix

| Action | Device owner (Alice) | Room guest (Bob) | Admin |
|---|---|---|---|
| Read chat history and room messages | Allowed | Allowed once invited | Per existing ACL |
| Run cloud MCP (e.g. Feishu) in room | Allowed | Allowed | Allowed |
| Trigger read-only local tools (`read`, `glob`, `grep`) on Alice's device | Allowed | Read-only (configurable per room, default read-only) | Read-only only |
| Trigger mutating local file tools (`edit`, `write`, `delete`) on Alice's device | Allowed (normal sandbox/approval) | Hard-denied | Hard-denied |
| Trigger shell commands (`bash`) on Alice's device | Allowed (normal sandbox/approval) | Hard-denied | Hard-denied |
| Open `@otherModel` private branch | May bind Alice's device or cloud | Defaults to cloud or Bob's own device, never Alice's | Same as guest |
| Revoke Alice's device token | Allowed | Denied | Allowed (incident response) |

## Alternatives considered

**Deeply rewrite core `packages/workspace/workspace` in Phase 1.** Rejected for MVP: modifying non-experimental workspace persistence triggers schema migrations, 100% core coverage rework across existing workspace consumers, and high upstream merge conflict risk. Keeping device bindings in an experimental sidecar table with empty cloud placeholder directories delivers the same user workflow at roughly half the cost and can migrate into core later once proven.

**Browser File System Access API bridge only.** Rejected as the developer solution: browsers cannot spawn `git`, test runners, compilers, or local toolchains, and only Chromium offers full read/write support with fragile reload permissions.

**Decentralized LiveShare mode (full Host on every developer machine + separate Relay server).** Rejected for this team workflow: it splits product and engineering into separate entry points, forces building and operating an external Relay server and enterprise LLM gateway, conflicts with the existing centralized collaboration-room workflow, and takes shared rooms offline whenever a developer closes their laptop.

**Require native Windows PowerShell (`tool-pwsh`) in Phase 1.** Deferred to Phase 2: file tools (`fs-sandbox`) already work cross-platform on Windows in Phase 1, and Windows developers with Git Bash or WSL2 can run `bash` immediately without introducing per-session `tool-bash` vs `tool-pwsh` schema swapping in the first milestone.

## Acceptance criteria

- Product users on the cloud Host can create a zero-install cloud workspace whose sessions expose cloud tools (such as Feishu MCP) and hide local filesystem and shell tools.
- Developers can pair a laptop via a 5-minute single-use code, connect `dsh-runner` over outbound WSS through NAT, and bind an authorized local folder as a workspace in the Web UI.
- Cloud Agent `read`, `edit`, `write`, `apply_patch`, `glob`, `grep`, and `bash` execute on the developer's machine inside the authorized root while reporting the developer's real local paths to the model.
- Path traversal (`../`), out-of-root symlinks, expired pairing codes, revoked tokens, and cloud-secret env forwarding are deterministically blocked.
- Disconnecting `dsh-runner` terminates in-flight child process groups on lease expiry, rejects pending cloud calls cleanly without auto-retry, and keeps chat history accessible in the Web UI.
- In collaboration rooms over a device workspace, invited guests are hard-denied from executing file mutations or shell commands on the owner's device.
- Default `web` profile behavior and existing test suites remain unaffected when the overlay is disabled.

## Risks

- **Reverse-proxy idle WebSocket timeouts**: Nginx/Caddy default 60s read timeouts can drop tunnels; mitigated by a 10s–15s application-level `ping`/`pong` heartbeat and deployment checklist notes.
- **Peripheral plugins reading `workspace.path` directly on the Host**: plugins outside `ctx.fs`/`ctx.subprocess` (such as `@` file reference indexing or git status badges) will see the empty placeholder directory on the cloud Host in Phase 1 until bridged in Phase 2; mitigated by graceful empty-directory handling and explicit Phase 2 backlog tracking.
- **Symlink TOCTOU races on developer machines**: path validation followed by open can race against local processes swapping a symlink; mitigated by reusing `dsh-fs-sandbox` containment checks and documenting the same standing caveat as LiveShare.
- **Multi-user concurrent `AsyncLocalStorage` propagation**: third-party or timer-detached callbacks inside a tool could drop async context if not bound; mitigated by also binding `FsTarget -> DeviceId` in a `WeakMap` at `resolve()` time and passing explicit execution options on `subprocess.spawn`.
