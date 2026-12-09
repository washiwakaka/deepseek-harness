# 多人多模型协作与云端/本机双模执行架构说明

[English](COLLABORATION.md) | 中文

- **仓库地址**：[https://github.com/washiwakaka/deepseek-harness](https://github.com/washiwakaka/deepseek-harness)
- **体验 Tag**：`dawang-v0.2.3-collab.1`（基于上游 `dsh 0.2.3-alpha.4`）
- **启用配置**：[`packages/experimental/collaboration-profile/cordis.patch.yml`](packages/experimental/collaboration-profile/cordis.patch.yml)

本 Fork 在**零侵入 `agent-loop`** 的前提下，完全基于 Cordis 插件体系将 DeepSeek Harness（`dsh`）扩展为一套面向团队落地的**多人多模型协作房间 + 云端/本机双模执行平台**。不加载该 patch 时，原版单机 DSH 的行为保持完全不变。

## 1. 要解决的核心问题

单人本机使用 DeepSeek Harness 非常顺畅，但当需要部署一套云端共享实例，让研发、产品、设计、运营在同一平台协同工作时，会立刻遇到两个结构性矛盾：

1. **多人共用同一条线性 AI 对话流必然刷屏并污染上下文。** 当不同成员在同一条消息流里追问细节、对比多个模型、执行多步排障时，既会互相打断，又会把大量过程日志灌进后续模型上下文；而如果彻底拆成互不相通的个人会话，团队讨论与结论又无法沉淀和复用。
2. **团队协作需要云端统一入口，但研发代码与环境必须留在研发本机。** 研发的本地代码仓、构建工具链和本机 stdio MCP 服务不可能全部迁移到共享云服务器；与此同时，在同一个云端平台上协作的产品、运营等非研发人员既不需要、也不应当访问任何本地文件或云端宿主机 Shell，暴露宿主机文件系统与终端既多余又危险。

## 2. 核心思想与设计理念

整套方案围绕四条核心原则展开：

- **理念一：主房间沉淀共识，私有分支隔离试错（Room + Fork Branch + Explicit Publish）** — 单人创建者直接发言时保持直聊主模型的默认体验；一旦 `@真人` 拉人形成 2 人及以上共享房间，普通发言仅作为团队人类聊天写入 Session 日志，**不触发模型、不消耗 token**。任意成员 `@一个或多个模型`（或显式指定跨工作区目标）时，Host 按该分支上次同步的水位线（`watermark`）增量编译房内新增上下文，自动 **Fork 出归属发起人的独立子 Session（私有分支）**。发起人在私有分支里自由多轮追问、改代码、跑测试、甚至分支内再 `@模型` 开子分支或切换工作区；直到产出满意结果后，再点击「推送到房间」仅将单条精选回复显式回写到共享房间。所有房间成员、消息、分支归属与水位线全部作为 Session 事件落盘，严格遵守 `Model-visible ⟺ logged`。
- **理念二：控制面集中云端，执行面留在开发者本机（Cloud Control Plane + Local Execution Plane）** — 一套云端 Host 按 `Workspace` 动态切换两种执行模式：面向非研发与纯讨论的**纯云端工作区**不绑定本地目录，自动对模型隐藏全部本地文件、Shell 与设备 MCP 工具；面向研发的**本机设备工作区**通过开发者本机运行的独立单文件 `dsh-runner.mjs` 主动发起出站 HTTPS/WSS 反向隧道，无需公网 IP、无需在研发机器克隆整套仓库，将 `fs`、`subprocess`、`sandbox`、`fileReferences` 与本机 stdio MCP 透明转发回研发本机授权目录执行，**源码始终留在研发电脑**。
- **理念三：全链路纵深隔离与默认拒绝（Fail-Closed）** — 认证鉴权、房间成员隔离、业务线模型白名单、工作区与插件属主隔离均默认拒绝。多人同房协作访问某位研发的本机设备工作区时，仅设备拥有者本人可执行文件写入、Shell 命令与设备 MCP 调用；同房其他成员（访客）触发 Agent 时，路由器在工具层与执行层硬拦截所有写操作与命令执行（默认仅允许按配置只读），且权限错误、设备离线或隧道异常一律 Fail-Closed，绝不静默回退到云端宿主机。本机 `dsh-runner` 对每个目标路径（含尚未创建的叶路径）向上回溯至最深已存在祖先目录执行 `realpath` 校验，严格锁死在授权白名单目录内，防止路径穿越与符号链接逃逸；凭据以 `0600` 权限落盘，断连或中止时立即销毁全部活动子进程、终端、文件监听与本地 MCP 中继。
- **理念四：一切皆插件，零侵入核心循环** — 全部身份、房间协作、反向隧道与执行路由能力均以 14 个独立实验包（`@deepseek-ai/dsh-experimental-*`）实现，由一份 `cordis.patch.yml` 声明式装配，不修改核心 `agent-loop`。

## 3. 五层总体架构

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

## 4. 三大核心子系统详解

### 4.1 多人多模型协作引擎（`collaboration`）

#### 房间生命周期与发送路由（`send-routing.ts`）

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

`decideRoomSendRoute` 中的精确路由规则如下：

- 单人创建者且未包含任何 `@` 时，直接向主模型发起对话。
- 单人创建者在本工作区仅 `@` 单个模型时，若匹配当前主模型则直聊；若当前会话尚未选定主模型，则先选定该模型再直聊。
- 只要包含 `@真人`、处于 2 人及以上多人房间且无 `@`、非创建者发言、`@` 多个模型、或显式指定跨工作区目标，均走房间消息路径；其中包含 `@模型` 时自动为发起人 Fork 独立私有分支执行。

#### 事件溯源与投影折叠（`projection.ts`）

`collaboration` 不维护旁路数据库，全部房间状态通过 5 类 Session 事件持久化，并由 `CollaborationProjection` 确定性折叠：

- `collaboration/occupant` 与 `collaboration/occupant-removed`：记录房间成员变更并置位 `everOccupied`，防止成员全部移出后的历史房间被陌生人重新认领。
- `collaboration/message`：记录人类房内消息与从分支显式回流发布的结论消息。
- `collaboration/branch-opened`：记录父消息关联、子分支 `SessionId`、分支属主（`childOwners`）及绑定工作区（`childWorkspaces`）。
- `collaboration/actor-invoked`：推进每个分支对应的房内水位线（`watermarks`），保证后续续聊仅增量编译新增讨论。
- Seeded 子分支折叠时会继承祖先的 `collaboration/message` 以保留完整上下文，而 `occupants`、`children`、`watermarks` 与分支链接严格局部隔离在当前 Session 内。

### 4.2 Per-Session 执行路由与反向隧道（`execution-router`、`device-hub`、`device-runner`）

#### 声明式接管执行面

`cordis.patch.yml` 在启动时禁用 4 个单机默认本地提供方（`fs-sandbox`、`subprocess`、`sandbox`、`file-reference-local`），转而挂载 `ExecutionRouterService`，注册路由版 `ctx.fs`（`RoutingFileSystem`）、`ctx.subprocess`（`RoutingSubprocessRuntime`）、`ctx.sandbox`（`RoutingSandboxProvider`）与 `ctx.fileReferences`（`RoutingFileReferenceService`）。

每轮执行开始时，`execution-router` 根据当前 Session 的工作区绑定与触发者解析路由策略，通过 `runWithExecutionRoute` 将 `ExecutionRouteContext` 绑定到 `AsyncLocalStorage`。所有下游内置工具与派生 Subagent 无需修改签名即可透明分发，`remapPlaceholderPath` 会自动将云端占位目录路径重写为本机设备的 `remoteRoot`。

#### 执行与隔离矩阵

| 工作区模式 / 访问者 | 工具裁剪（`agent.ctx.tools.restrict`） | 执行目标（`fs` / `subprocess` / `sandbox`） | 工作目录与 System Prompt 注入 |
| :--- | :--- | :--- | :--- |
| **纯云端工作区**（任何成员） | 自动隐藏 `read`、`write`、`edit`、`apply_patch`、`glob`、`grep`、`bash`、`pwsh`、`terminal`、`device_mcp_list`、`device_mcp_call` | 禁止本地宿主机执行，仅保留云端与远程 MCP 工具 | 屏蔽云端宿主机占位路径，明确告知模型处于纯云端环境 |
| **本机设备工作区**（**设备拥有者本人**） | 完整开放文件读写、搜索、Shell、终端与设备 MCP 工具 | 经 `DeviceFileSystemAdapter` 与 `DeviceSubprocessAdapter` 通过 WSS 隧道转发至设备拥有者本机 | 自动映射工作目录为本机 `remoteRoot`，注入本机 OS 与 Shell 信息 |
| **本机设备工作区**（**同房非拥有者访客**） | 硬拦截 `write`、`edit`、`apply_patch`、`bash`、`pwsh`、`terminal`、`device_mcp_call`；只读工具可按配置开放 | 仅放行允许的只读操作；任何写操作、命令执行、权限不足、设备离线或隧道异常**一律 Fail-Closed**，绝不回退云端宿主机 | 在 System Prompt 中显式注入访客只读限制 |

#### 本机 `dsh-runner` 隧道与安全围栏

- **独立单文件分发**：`scripts/build-device-runner-bundle.ts` 可将 `device-runner` 打包为可独立搬运的单文件 `dsh-runner.mjs`（附带 Node 24/26 SEA 配置），研发本机无需克隆整套仓库。
- **一次性配对与出站 WSS**：云端 Web 端签发 5 分钟有效一次性配对码（`DSH-XXXX-XXXX`）；本机经 `POST /api/device-tunnel/pair` 换取 Bearer Token 并以 `0600` 权限落盘（默认 `~/.dsh-runner/config.json`），随后主动建立到 `/api/device-tunnel` 的出站 WSS 长连接（15 秒心跳，45 秒租约超时）。
- **本机根目录硬围栏（`root-fence.ts`）**：所有文件系统与子进程路径均先经 `realpath` 规范化（尚未创建的叶路径向上回溯至最深已存在祖先目录）再校验授权白名单，阻止路径穿越与符号链接逃逸。
- **跨平台 Shell 与本地 MCP 中继**：`bash-detect.ts` 在 macOS/Linux 探测 POSIX `bash`，在 Windows 优先探测 Git Bash 并回退到 `pwsh`/`powershell`；`RunnerMcpRelay` 通过隧道桥接本地 stdio MCP 服务；断连或中止时立即清理活动子进程、终端、文件监听与本地 MCP 中继。

### 4.3 多用户身份与 Fail-Closed 权限体系（`identity`、`access-policy.ts`）

- **账号、角色与业务线**：`identity` 将密码账号存储在凭据存储中，区分 `seedAdmin`、`admin` 与普通 `member` 角色，支持管理员按业务线（Line）配置成员可见与可 `@` 的模型白名单。
- **Fail-Closed `remoteAccess` 策略**：`collaboration/src/access-policy.ts` 为未登录浏览器、普通成员、管理员与 `seedAdmin` 明确列举允许的 RPC 端点与转发事件，未知操作默认拒绝。
- **资源归属隔离**：单人会话仅创建者可见；共享房间仅 `occupants` 可见；私有分支仅分支属主可写与发布；工作区仅对创建/打开者或包含其可读活跃会话的成员可见；第三方插件管理遵守安装者归属隔离。

## 5. 核心模块清单（14 个实验包）

| 分层 | 包名（`@deepseek-ai/dsh-experimental-*`） | 核心职责与当前边界 |
| :--- | :--- | :--- |
| **身份与权限** | `identity`、`identity-oauth-github`、`api-identity`、`client-ui-identity` | 本地密码账号、`seedAdmin` / `admin` / 普通成员角色、业务线模型白名单、Session / Workspace 与插件安装者隔离。注：`identity-oauth-github` 当前仅向登录方式注册表公示 `{ id: 'github', kind: 'oauth' }`，GitHub OAuth 回调授权流程尚未实现 |
| **多人协作** | `collaboration`、`api-collaboration`、`client-ui-collaboration` | 5 类协作 Session 事件（`collaboration/message`、`branch-opened`、`actor-invoked`、`occupant`、`occupant-removed`）与 `CollaborationProjection`、水位线增量编译器、前端发送路由（`decideRoomSendRoute`）、私有分支与显式发布回流、全端点 `access-policy` |
| **双模执行与隧道** | `device-protocol`、`device-hub`、`device-runner`、`execution-router`、`api-device`、`client-ui-device` | 隧道帧协议、云端配对与 WSS Hub、独立本机 Runner（含 `root-fence`、`bash-detect`、`RunnerMcpRelay`）、基于 `AsyncLocalStorage` 的 Per-Session 执行路由器、设备与双模工作区 UI |
| **一键组合** | `collaboration-profile` | 提供 `cordis.patch.yml`，禁用默认本地执行提供方并按序装配上述全部插件 |

## 6. 快速体验（Tag：`dawang-v0.2.3-collab.1`）

### 6.1 检出体验版本并构建

```sh
git clone https://github.com/washiwakaka/deepseek-harness.git
cd deepseek-harness
git checkout dawang-v0.2.3-collab.1
pnpm install
pnpm run build
```

### 6.2 启动带多人协作与双模执行路由的 Web 服务

```sh
pnpm dsh web --patch packages/experimental/collaboration-profile/cordis.patch.yml
```

`cordis.patch.yml` 内置了本地演示种子账号（`superadmin / Superadmin123` 与 `admin / Admin12345`），用于快速本地验证。部署到公共环境前请先修改配置中的默认密码。

### 6.3 打包并在研发本机运行 `dsh-runner.mjs`

先打包可独立分发的单文件本机 Runner（无需在研发机克隆仓库）：

```sh
pnpm exec tsx scripts/build-device-runner-bundle.ts --out dist/dsh-device-runner
```

在云端 Web 端「设备」面板点击连接新设备获取 5 分钟一次性配对码（`DSH-XXXX-XXXX`），然后在研发本机执行首次配对并启动出站反向隧道（凭据以 `0600` 写入 `~/.dsh-runner/config.json`）：

```sh
DSH_RUNNER_HUB=https://your-dsh-host.example.com \
DSH_RUNNER_CODE=DSH-XXXX-XXXX \
DSH_RUNNER_ROOTS=/path/to/your/repo \
DSH_RUNNER_NAME=dev-laptop \
node dist/dsh-device-runner/dsh-runner.mjs
```

后续重连直接运行即可，会自动复用已保存的 `0600` 凭据：

```sh
node dist/dsh-device-runner/dsh-runner.mjs
```
