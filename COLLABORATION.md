# Multi-User Multi-Model Collaboration & Cloud/Local Dual-Mode Execution

English | [中文](COLLABORATION.zh.md)

- **Repository**: [https://github.com/washiwakaka/deepseek-harness](https://github.com/washiwakaka/deepseek-harness)
- **Preview Tag**: `dawang-v0.2.3-collab.1` (synced with upstream `dsh 0.2.3-alpha.4`)
- **Activation Patch**: [`packages/experimental/collaboration-profile/cordis.patch.yml`](packages/experimental/collaboration-profile/cordis.patch.yml)

With **zero modifications to `agent-loop`**, this fork extends DeepSeek Harness (`dsh`) into a team-ready **multi-user multi-model collaboration room and cloud/local dual-mode execution platform** built entirely as Cordis plugins. When the patch is not enabled, default single-user DSH behavior remains completely untouched.

## 1. Problems We Aim to Solve

DeepSeek Harness works smoothly for a single developer running locally. However, deploying one shared cloud instance for an entire cross-functional team—engineering, product, design, and operations—immediately exposes two structural tensions:

1. **Sharing one linear AI conversation thread causes noise and context pollution.** When multiple teammates ask follow-up questions, compare different models, and run multi-step debugging inside one shared stream, they interrupt each other and flood every subsequent model prompt with noisy intermediate output. Conversely, splitting everyone into isolated personal sessions breaks shared team context and scatters decisions.
2. **Team collaboration requires a centralized cloud entry point, while engineering code must stay on developer machines.** Developer repositories, local build toolchains, and local stdio MCP servers cannot simply be moved to a shared cloud server. At the same time, product and operations teammates collaborating on the same cloud platform neither need nor should access local filesystem or host shell tools—exposing the cloud host's filesystem and shell is both unnecessary and dangerous.

## 2. Core Design Philosophy

Four principles govern every layer of this design:

- **Principle 1: Consensus in the shared Room, iteration in private Branches (Room + Fork Branch + Explicit Publish)** — A solo creator retains the standard direct-chat workflow with the main model. Once `@human` brings a second occupant into the Session, plain messages post as human-only room chat recorded in the Session log **without invoking an LLM or spending tokens**. Whenever any occupant mentions `@model` (one or multiple models, optionally targeting a different Workspace), the Host incrementally compiles new room messages since that branch's last `watermark` and **forks an independent child Session (private branch)** owned by the requester. The requester can iterate, edit code, run tests, open sub-branches, or switch Workspaces privately without spamming the room. Once satisfied, clicking **Publish to room** writes only that single curated result back into the shared room. All occupancy, messages, branch ownership, and watermarks are persisted as Session events, upholding `Model-visible ⟺ logged`.
- **Principle 2: Centralized cloud control plane, local developer execution plane** — One cloud Host dynamically switches execution mode per `Workspace`. **Pure cloud workspaces** (for non-engineering roles and general discussion) bind no local directory and automatically hide all local filesystem, shell, and device MCP tools from the model. **Paired device workspaces** (for engineers) connect a developer's laptop via a standalone single-file `dsh-runner.mjs` over an outbound HTTPS/WSS reverse tunnel—requiring no public IP and no monorepo checkout on the laptop—transparently forwarding `fs`, `subprocess`, `sandbox`, `fileReferences`, and local stdio MCP calls to authorized local directories while **keeping source code on the developer's machine**.
- **Principle 3: Defense-in-depth and Fail-Closed isolation** — Authentication, room membership, line-scoped model allowlists, Workspace visibility, and plugin installer ownership all fail closed by default. When teammates collaborate in a room attached to one engineer's paired device workspace, only the device owner may mutate files, run shell commands, or invoke device MCP tools; non-owner guests are hard-denied mutating and execution tools at both the tool and routing layers (with configurable read-only access), and any permission, offline, or tunnel error fails closed without ever falling back to the cloud host. On the laptop, `dsh-runner` canonicalizes every candidate path (walking absent leaf paths up to the deepest existing ancestor) via `realpath` against the authorized root allowlist to block path traversal and symlink escapes, stores device credentials with mode `0600`, and tears down active child processes, terminals, watchers, and local MCP relays immediately on disconnect or abort.
- **Principle 4: Everything is a plugin, zero intrusion on `agent-loop`** — All identity, room collaboration, reverse tunneling, and per-session routing capabilities live in 14 experimental Cordis packages (`@deepseek-ai/dsh-experimental-*`) composed by one `cordis.patch.yml`. Core `agent-loop` code is never modified.

## 3. Five-Layer Architecture

```text
┌─────────────────────────────────────────────────────────────────────────────────┐
│ 1. Web Client UI (ui-slots)                                                     │
│  [client-ui-identity]       Sign-in / roles / line model allowlists             │
│  [client-ui-collaboration]  Room stream / @human & @model / branches / publish  │
│  [client-ui-device]         Pairing codes / device status / browse / dual modes │
└───────────────────────────────────────┬─────────────────────────────────────────┘
                                        │ HTTPS / JSON-RPC + SSE
┌───────────────────────────────────────▼─────────────────────────────────────────┐
│ 2. Host BFF & Fail-Closed Access Control                                        │
│  [api-identity]      Account register / login / logout / status RPC             │
│  [api-collaboration] Room post / occupancy / branch open / publish RPC          │
│  [api-device]        Pairing ticket / device lifecycle / browse / binding RPC   │
│  [access-policy]     remoteAccess policy (account, room, device, plugin ACL)    │
└───────────────┬───────────────────────────────────────────┬─────────────────────┘
                │                                           │
┌───────────────▼─────────────────────────┐   ┌─────────────▼─────────────────────┐
│ 3. Domain & Event-Sourced State         │   │ 4. Per-Session Execution Router    │
│  [identity] + [identity-oauth-github]   │   │  [execution-router]                │
│  · Password accounts & roles            │   │  Disables fs-sandbox / subprocess  │
│    (seedAdmin / admin / member)         │   │  / sandbox / file-reference-local  │
│  · Lines & model allowlists             │   │  and mounts routing ctx.fs /       │
│  · Sign-in method registry              │   │  subprocess / sandbox / fileRefs:  │
│                                         │   │  · AsyncLocalStorage route context │
│  [collaboration]                        │   │  · remapPlaceholderPath rewriting  │
│  · 5 collaboration/* Session events     │   │  · Pure-cloud local tool pruning   │
│  · CollaborationProjection              │   │  · Guest write/exec hard-denial    │
│  · Watermark incremental compiler       │   │  · Environment System Prompt facts │
│  · Dynamic default room/branch naming   │   │                                    │
└─────────────────────────────────────────┘   └─────────────┬─────────────────────┘
                                                            │
┌───────────────────────────────────────────────────────────▼─────────────────────┐
│ 5. Reverse Tunnel & Local Execution (outbound HTTPS/WSS, no public IP)          │
│  [device-hub]      POST /api/device-tunnel/pair (5-min one-time code exchange)  │
│                    WSS  /api/device-tunnel (15s heartbeat / 45s lease timeout)  │
│                    DeviceFileSystemAdapter & DeviceSubprocessAdapter            │
│       ▲                                                                         │
│       │  device-protocol tunnel frames                                          │
│       ▼                                                                         │
│  [device-runner]   Standalone single-file dsh-runner.mjs on developer laptops   │
│  · Mode 0600 credentials (default ~/.dsh-runner/config.json)                    │
│  · root-fence realpath allowlist · POSIX bash / Windows Git Bash & pwsh detect  │
│  · Local stdio MCP relay (RunnerMcpRelay) · Immediate teardown on disconnect    │
└─────────────────────────────────────────────────────────────────────────────────┘
```

## 4. Deep Dive into the Three Subsystems

### 4.1 Multi-User Multi-Model Collaboration Engine (`collaboration`)

#### Room Lifecycle and Composer Routing (`send-routing.ts`)

```text
[Solo Root Session] -- plain message --> Direct prompt to active main model
       │
       │ @human (invites a second occupant)
       ▼
[Shared Collaboration Room] (2+ occupants)
       ├── Plain message (no @model) --> Human-only room post (no LLM call, 0 tokens)
       │
       └── @modelA [@modelB] [optional cross-workspace target]
             ├── Incremental compiler reads new room events since branch watermark
             ├── Forks private child Session owned by the poster
             └── Poster iterates privately (follow-ups, sub-branches, workspace switch)
                       │
                       └── Click "Publish to room" --> Curated single reply posted back
```

Exact routing rules in `decideRoomSendRoute`:

- A solo creator with no `@` mentions prompts the main model directly.
- A solo creator mentioning a single `@model` in the room's own Workspace sends directly if it matches the active main model, or selects that model and sends directly if the Session has no active model yet.
- Any `@human` mention, any plain message in a multi-human room (2+ occupants), any non-creator post, multiple `@model` mentions, or an explicit cross-workspace target routes through room posting; any `@model` mention opens a private branch owned by the poster.

#### Event-Sourced Projection (`projection.ts`)

Rather than maintaining an out-of-band state database, `collaboration` persists all room state as five Session event types folded deterministically by `CollaborationProjection`:

- `collaboration/occupant` and `collaboration/occupant-removed`: track active room occupants and set `everOccupied` so an emptied historical room cannot be re-claimed by strangers.
- `collaboration/message`: record human room messages and explicitly published branch summaries.
- `collaboration/branch-opened`: record parent message linkage, child `SessionId`, branch owner (`childOwners`), and target workspace (`childWorkspaces`).
- `collaboration/actor-invoked`: advance per-branch room watermarks (`watermarks`) so subsequent invocations compile only newly added room discussion.
- Seeded child branches inherit ancestor `collaboration/message` events for full transcript context while keeping `occupants`, `children`, `watermarks`, and branch links local to each Session.

### 4.2 Per-Session Execution Router & Reverse Tunnel (`execution-router`, `device-hub`, `device-runner`)

#### Declarative Execution Takeover

`cordis.patch.yml` disables four default single-machine local providers (`fs-sandbox`, `subprocess`, `sandbox`, and `file-reference-local`) and mounts `ExecutionRouterService`, which provides routing implementations of `ctx.fs` (`RoutingFileSystem`), `ctx.subprocess` (`RoutingSubprocessRuntime`), `ctx.sandbox` (`RoutingSandboxProvider`), and `ctx.fileReferences` (`RoutingFileReferenceService`).

At the start of each turn, `execution-router` resolves the Session's workspace binding and triggering actor, then binds an `ExecutionRouteContext` into `AsyncLocalStorage` via `runWithExecutionRoute`. Built-in tools and spawned subagents dispatch transparently without changing tool signatures, and `remapPlaceholderPath` rewrites cloud host placeholder paths to the paired device's `remoteRoot`.

#### Execution and Isolation Matrix

| Workspace Mode / Caller | Tool Pruning (`agent.ctx.tools.restrict`) | Execution Target (`fs` / `subprocess` / `sandbox`) | Working Directory & Prompt Facts |
| :--- | :--- | :--- | :--- |
| **Pure cloud workspace** (any member) | Automatically hides `read`, `write`, `edit`, `apply_patch`, `glob`, `grep`, `bash`, `pwsh`, `terminal`, `device_mcp_list`, and `device_mcp_call` | Local host execution denied; only cloud and remote MCP tools run | Suppresses cloud host placeholder paths and informs the model of the pure-cloud environment |
| **Paired device workspace** (**device owner**) | Full local filesystem, search, shell, terminal, and device MCP tools | Dispatched via `DeviceFileSystemAdapter` and `DeviceSubprocessAdapter` over WSS tunnel to the owner's laptop | Maps working directory to the paired device's `remoteRoot` and injects device OS/shell facts |
| **Paired device workspace** (**non-owner room guest**) | Hard-denies `write`, `edit`, `apply_patch`, `bash`, `pwsh`, `terminal`, and `device_mcp_call`; read-only tools remain configurable | Only permitted read-only operations traverse the tunnel; any write, exec, permission, offline, or tunnel failure **fails closed** without cloud-host fallback | Injects explicit guest read-only restrictions into the System Prompt |

#### Local `dsh-runner` Tunnel and Containment

- **Standalone distribution**: `scripts/build-device-runner-bundle.ts` packages `device-runner` into a relocatable single-file `dsh-runner.mjs` (plus a Node 24/26 SEA recipe) so developers do not need to clone the monorepo.
- **One-time pairing & outbound WSS**: the cloud Web UI issues a 5-minute one-time pairing code (`DSH-XXXX-XXXX`); `dsh-runner` exchanges it via `POST /api/device-tunnel/pair`, stores the bearer token in mode `0600` JSON (default `~/.dsh-runner/config.json`), and maintains an outbound WSS connection to `/api/device-tunnel` (15-second heartbeat, 45-second lease timeout).
- **Local root fence (`root-fence.ts`)**: every filesystem and subprocess path is canonicalized with `realpath` (walking absent leaf paths up to the deepest existing ancestor) and validated against the developer's authorized root allowlist before execution.
- **Cross-platform shell & local MCP relay**: `bash-detect.ts` discovers POSIX `bash` on macOS/Linux and prefers Git Bash with fallback to `pwsh`/`powershell` on Windows; `RunnerMcpRelay` bridges local stdio MCP servers over the tunnel; disconnect or abort tears down active processes, terminals, watchers, and MCP relays immediately.

### 4.3 Multi-User Identity & Fail-Closed ACL (`identity`, `access-policy.ts`)

- **Accounts, roles, and lines**: `identity` stores password accounts in credentials storage, supports `seedAdmin`, `admin`, and `member` roles, and lets admins organize users into lines with per-line model allowlists.
- **Fail-Closed `remoteAccess` policy**: `collaboration/src/access-policy.ts` enumerates allowed endpoints and events for unsigned browsers, ordinary members, admins, and `seedAdmin` accounts; unknown actions default to deny.
- **Resource ownership isolation**: single-user sessions are visible only to their creator; shared rooms are visible only to `occupants`; private branches are writable/publishable only by their owner; Workspaces are visible only to owners or occupants of active sessions inside them; third-party plugin management respects installer ownership.

## 5. Package Inventory (14 Experimental Packages)

| Layer | Packages (`@deepseek-ai/dsh-experimental-*`) | Responsibilities & Current Boundaries |
| :--- | :--- | :--- |
| **Identity & ACL** | `identity`, `identity-oauth-github`, `api-identity`, `client-ui-identity` | Local password accounts, `seedAdmin` / `admin` / member roles, line model allowlists, and Session / Workspace / plugin installer isolation. Note: `identity-oauth-github` currently only advertises `{ id: 'github', kind: 'oauth' }` in the method registry; GitHub OAuth callback authorization is not yet implemented |
| **Collaboration** | `collaboration`, `api-collaboration`, `client-ui-collaboration` | 5 Session event types (`collaboration/message`, `branch-opened`, `actor-invoked`, `occupant`, `occupant-removed`) with `CollaborationProjection`, watermark incremental compiler, composer send routing (`decideRoomSendRoute`), private branches with explicit publish, and full endpoint `access-policy` |
| **Dual-Mode Execution & Tunnel** | `device-protocol`, `device-hub`, `device-runner`, `execution-router`, `api-device`, `client-ui-device` | Tunnel wire protocol, cloud pairing & WSS hub, standalone local runner (`root-fence`, `bash-detect`, `RunnerMcpRelay`), `AsyncLocalStorage`-backed per-session execution router, and device/workspace management UI |
| **Profile Bundle** | `collaboration-profile` | Supplies `cordis.patch.yml` to disable default local providers and compose all plugins above in order |

## 6. Installation & Launch Guide (Tag: `dawang-v0.2.3-collab.1`)

### 6.1 Prerequisites

- Node.js `^24.22.3 || >=26.13.1` and `pnpm`
- At least one working LLM provider API key (for example `DEEPSEEK_API_KEY` in the environment or root `.env`, or configured in Web **Settings** after launch)

### 6.2 Install and launch from source (recommended)

```sh
git clone https://github.com/washiwakaka/deepseek-harness.git
cd deepseek-harness
git checkout dawang-v0.2.3-collab.1
pnpm install
pnpm run build
pnpm dsh web --patch packages/experimental/collaboration-profile/cordis.patch.yml
```

The server listens on `http://127.0.0.1:3080` by default (pass `--host`, `--port`, or `--no-open` as needed). To add the bundle to an already initialized Web profile instead:

```sh
dsh plugin --profile web add @deepseek-ai/dsh-experimental-collaboration-profile
```

`cordis.patch.yml` includes two demo seed accounts synchronized on boot (change both passwords before exposing any deployment publicly):

- `superadmin` / `Superadmin123` (non-demotable seed super admin with full Settings, Plugin, and Account management permissions)
- `admin` / `Admin12345` (administrator account)

## 7. Step-by-Step User Guide

### 7.1 Sign in, connect models, and configure business lines

1. **Sign in as administrator**: open the Web UI, click the **Sign in** chip above **New session** in the left sidebar, and sign in with `superadmin` / `Superadmin123` inside the **Account** modal (teammates can switch to the **Register** tab to create their own accounts and later update passwords under **Change password**).
2. **Connect model providers**: open **Settings** and configure your LLM providers (e.g., DeepSeek or OpenAI-compatible endpoints).
3. **Join a business line and choose `@` models**: reopen the **Account** modal from the sidebar chip:
   - Under **Business lines**, `Core` and `Guest` are seeded by default (you can also click **Create business line**, rename, or delete lines).
   - Click **Join**, then click **Use this line**.
   - Under **Available models**, check the models allowed for `@` mentions on that line (checking all removes restrictions).
4. **Grant member capabilities (admin)**: under **Users**, admins can toggle **Admin**, **Workspace**, **Terminal**, **MCP**, and **Cordis** capabilities per user, or click **Disable**, **Enable**, and **Reset password**.

### 7.2 Create Workspaces: Pure Cloud vs. Local Repository

Click **Local devices** in the left sidebar to open the **Local devices and workspaces** modal:

- **Mode A: Pure cloud workspace (product, design, operations, general discussion)**
  1. Switch to the **New workspace** tab.
  2. Under **Cloud workspace**, enter an optional title and click **Create cloud workspace**.
  3. All sessions in this workspace automatically hide local filesystem, shell, terminal, and device MCP tools while keeping cloud and remote MCP tools available.
- **Mode B: Attach local repository (engineering)**
  1. Switch to the **Local devices** tab and click **Pair new device** to issue a 5-minute single-use pairing code (`DSH-XXXX-XXXX`).
  2. Start the local runner on the developer's machine using either method:
     - **Option 1 (recommended standalone single-file bundle, no monorepo clone required on the laptop)**: build `dist/dsh-device-runner/dsh-runner.mjs` once and run it on the developer machine:

```sh
pnpm exec tsx scripts/build-device-runner-bundle.ts --out dist/dsh-device-runner
```

```sh
DSH_RUNNER_HUB=https://your-dsh-host.example.com \
DSH_RUNNER_CODE=DSH-XXXX-XXXX \
DSH_RUNNER_ROOTS=/path/to/your/repo \
DSH_RUNNER_NAME=dev-laptop \
node dist/dsh-device-runner/dsh-runner.mjs
```

     - **Option 2 (from an existing DSH source checkout)**: copy the command shown in the modal:

```sh
DSH_RUNNER_HUB=https://your-dsh-host.example.com \
DSH_RUNNER_CODE=DSH-XXXX-XXXX \
DSH_RUNNER_ROOTS=/path/to/your/repo \
dsh headless --patch packages/experimental/device-runner/cordis.patch.yml
```

     After pairing succeeds, credentials are written with mode `0600` to `~/.dsh-runner/config.json`. Subsequent restarts require no pairing code—simply run `node dist/dsh-device-runner/dsh-runner.mjs`.
  3. Confirm the device shows **Online** (along with authorized roots and detected shell) under **Local devices**, then switch to **New workspace**.
  4. Under **Attach local repository**, select the online device, browse to the target folder via **Open** / **Up**, enter an optional title, and click **Create device workspace**.
  5. Sessions in that workspace display the **Local device online: {device}** badge; agent file edits and shell commands route through the reverse tunnel into your authorized local folder. Use **Unbind** under **Paired device workspaces** or **Revoke** under **Local devices** at any time.

### 7.3 Collaboration Rooms: Invite Peers, Fork `@model` Branches, and Publish

1. **Start solo**: create a new session in any workspace; before inviting anyone, plain messages talk directly to the main model.
2. **Invite teammates to form a room**: type `@` in the composer, pick a teammate under **People**, and send. The session becomes a **Collaboration room** visible in the invited teammate's sidebar once signed in.
3. **Human chat without LLM noise**: once 2+ occupants are in the room, messages without `@model` post via **Post to room** as human-only chat (no model call, zero tokens). Use **Send with room** whenever you want to send the latest room transcript directly to the room's main model.
4. **Fork private branches via `@model`**:
   - Type `@` and pick one or more entries under **Models** (labeled **Room model · replies here** or **Opens a branch**); optionally choose a different target workspace beside the composer (defaults to **Follow room workspace**).
   - Sending incrementally compiles new room discussion since the branch watermark and forks a private child Session visible only to the requester.
   - Click **Open branch: {label}** beneath the message to iterate privately, switch that branch's **Workspace** in the header, or `@` another model to open a nested sub-branch for cross-checking (mentioning humans is blocked inside branches).
5. **Publish curated results back**: once verified, click **Publish this answer to the room** on a specific reply (or **Push to room** / **Push to branch** in the header for the latest reply) so only that curated result enters the shared room or parent branch.
6. **Occupancy and guest safety**:
   - Occupants can click **Leave room** (the creator may leave once no other occupants remain), and creators can remove others via **Remove {name} from the room**.
   - On a paired device workspace, the device owner has full file and shell access, while non-owner room guests are hard-denied all write and execution tools to protect the owner's local code.

### 7.4 Known Boundaries

- Collaboration room posts do not yet support file attachments (the UI prompts to remove attachments before posting).
- `identity-oauth-github` currently only advertises `{ id: 'github', kind: 'oauth' }` in the sign-in method registry; GitHub OAuth callback authorization is not yet implemented.
- On Windows, `device-runner` prefers Git Bash and falls back to `pwsh`/`powershell`; packaged one-click native SEA installers remain deferred.
