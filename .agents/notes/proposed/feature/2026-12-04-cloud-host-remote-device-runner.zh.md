# Agent Note: Cloud Host with reverse-tunnel local device runner

Status: proposed

[English](2026-12-04-cloud-host-remote-device-runner.md) | 中文

## 问题

当 DeepSeek Harness Web 部署在云端中心服务器并启用多用户账号与协作房间时，两类典型诉求会在同一个 Host 进程上发生冲突。产品经理只需要云端工具（例如飞书 MCP 和上传附件），无需触碰服务器或本机硬盘文件；而研发需要云端 Agent 在自己处于公司内网/NAT 后的电脑上读写代码仓库并运行本地命令。直接运行 Host 本地的 `fs-sandbox` 与 `subprocess-local` 只能操作服务器目录；如果改成每台研发电脑各跑完整 Host 的 LiveShare 模式，又会把产品与研发割裂成两套入口，并且研发一合盖，共享房间和历史记录就整体离线。

## 提案

保留统一的云端 Web Host（承载 `identity`、`collaboration` 和云端 MCP），通过 `cordis.patch.yml` 组合一套低侵入实验性反向隧道执行层；Phase 1 不改动 `packages/workspace/workspace`、`agent-loop` 和任何模型侧 Tool Schema。

工作区在核心存储之外清晰分成两种模式：

- **纯云端工作区（产品默认）**：不绑定任何本机设备；通过会话级工具可见性策略隐藏本地文件与命令工具（`read`、`edit`、`write`、`apply_patch`、`glob`、`grep`、`bash`、`pwsh`、`terminal`），让模型只看到云端 MCP（如飞书）、Web 工具和上传附件，同时节省系统与工具 Token。
- **本机设备工作区（研发使用）**：在 `device-hub` 独立映射表（`workspaceId -> { deviceId, remoteRoot, ownerAccountId, platform }`）中记录绑定关系，核心 `WorkspaceRegistry` 只持有轻量空占位目录，从而让现有侧栏、Session 与协作房间逻辑原样复用。

研发在本机运行轻量代理（`dsh-runner`），持配对换取的设备令牌向云端 Host 发起出站 WSS 长连接，且仅暴露用户显式授权的根目录。云端 Host 在 overlay 中用基于 `AsyncLocalStorage` 的动态路由门面替换 `fs-sandbox`、`subprocess` 和 `sandbox`，将文件操作（跨平台支持 macOS、Linux、Windows）与命令行执行（Phase 1 支持 macOS/Linux 原生 `bash` 以及 Windows 下的 Git Bash / WSL2）转发至对应设备隧道。在协作房间中，访客对房主本机仅限只读查看或纯讨论，所有本机写文件与命令执行对非设备主人一律硬拒绝。

## 分包拓扑

Phase 1 全部新增包位于 `packages/experimental/` 下，通过 `collaboration-profile/cordis.patch.yml`（或独立 overlay patch）接入：

| 包名 | 职责角色 | 核心依赖 |
|---|---|---|
| `@deepseek-ai/dsh-experimental-device-protocol` | 共享线协议：WS 帧类型、握手、配对载荷、心跳租约、取消信号，以及 `roots.*`、`fs.*`、`proc.*` RPC 的 Zod 校验 | `zod`、`@deepseek-ai/dsh-fs` 错误码 |
| `@deepseek-ai/dsh-experimental-device-hub` | 云端 Host 服务：在 `ctx.webServer` 上注册配对 HTTP 路由与 WSS `/api/device-tunnel` 升级路由，持久化 `DeviceRecord` 与 `workspaceId -> device` 绑定，维护活跃隧道池，并提供 `DeviceFileSystemAdapter` / `DeviceSubprocessAdapter` | `@deepseek-ai/dsh-host-webserver`、`@deepseek-ai/dsh-experimental-identity`、`@deepseek-ai/dsh-fs`、`@deepseek-ai/dsh-subprocess` |
| `@deepseek-ai/dsh-experimental-execution-router` | 云端动态路由层：在 `tools/execute` 通过 `AsyncLocalStorage` 绑定每次调用的 `ExecutionRouteContext`，提供 `RoutingFileSystem`（`ctx.fs`）、`RoutingSubprocessRuntime`（`ctx.subprocess`）、`RoutingSandbox`（`ctx.sandbox`）、纯云端工具裁剪、`tools/pre-execute` 协作设备 ACL 以及 `cwd` 路径映射 | `@deepseek-ai/dsh-fs-sandbox`、`@deepseek-ai/dsh-subprocess-local`、`@deepseek-ai/dsh-sandbox-local`、`@deepseek-ai/dsh-experimental-device-hub` |
| `@deepseek-ai/dsh-experimental-api-device` | Typert Remote 命名空间（`remote.device`）：列出本人设备、签发 5 分钟一次性配对码、吊销设备、浏览设备授权根目录、创建/查询本机设备工作区 | `@deepseek-ai/dsh-typert-protocol`、`@deepseek-ai/dsh-api-remote-access`、`@deepseek-ai/dsh-experimental-device-hub` |
| `@deepseek-ai/dsh-experimental-client-ui-device` | Web 前端 UI（8 语种）：「我的本机设备」管理面板、一键复制配对命令、「云端工作区 / 本机目录」创建流程、工作区在线/离线状态标识 | `@deepseek-ai/dsh-client-ui-renderer`、`@deepseek-ai/dsh-client-locale`、`@deepseek-ai/dsh-experimental-api-device` |
| `@deepseek-ai/dsh-experimental-device-runner` | 研发本机轻量代理 CLI（`dsh-runner connect` / `dsh-runner start`）：出站 WSS 客户端、根目录强白名单沙箱、本地 `fs-sandbox` + `subprocess-local` 执行器、租约超时进程组清理与本地审计日志 | `@deepseek-ai/dsh-fs-sandbox`、`@deepseek-ai/dsh-subprocess-local`、`@deepseek-ai/dsh-experimental-device-protocol` |

## 可执行分步实施清单

严格按步骤逐项推进，每一步通过对应验收后再进入下一步。实施中如发现既有钩子或前提与本计划存在偏差，先回写优化本计划再继续，确保文档始终与真实实现一致。

### Step 0：冻结前置接线点与基线

- 核对 `packages/bundle/base/cordis.patch.yml` 中的目标条目 ID（`fs-sandbox`、`subprocess`、`sandbox`、`working-directory`）、`packages/host/webserver/src/index.ts` 的 HTTP/Upgrade 扩展钩子，以及 `packages/core/tools/src/` 的按 Agent 工具裁剪钩子。
- 约定云端占位工作区路径 `$DSH_HOME/device-workspaces/<workspaceId>` 与设备持久化目录 `$DSH_HOME/devices/`。
- 确认 `packages/experimental/collaboration-profile/cordis.patch.yml` 的 overlay 组合策略，确保未启用实验组合包时默认 `web` profile 行为零变化。
- 验收：`git status` 干净，协作相关基线测试全绿。

### Step 1：开发 `@deepseek-ai/dsh-experimental-device-protocol`

- 定义品牌类型 `DeviceId`、`PairingCode`、`TunnelStreamId` 及 `ProtocolVersion = 1`。
- 定义多路复用 JSON 与二进制安全（base64/分块）帧 Schema：`hello` / `hello.ack`（含 `platform`、`shellKind`、`roots`、`maxFrameBytes`、`heartbeatMs`、`leaseMs`）、`ping` / `pong`、`roots.updated`、`rpc.req` / `rpc.res`、`rpc.cancel`、`stream.data` / `stream.end`。
- 定义 `roots.list`、`roots.browse`、完整 `FileSystem` 操作集（`fs.resolve`、`fs.stat`、`fs.lstat`、`fs.readText`、`fs.stream`、`fs.readBytes`、`fs.readByteRange`、`fs.listDir`、`fs.writeText`、`fs.writeBytes`、`fs.editText`、`fs.patchText`、`fs.deleteFile`、`fs.moveFile`）以及 `proc.which` / `proc.spawn` / `proc.signal` 的 Zod 校验。
- 定义确定性错误码（`DEVICE_OFFLINE`、`DEVICE_DISCONNECTED`、`DEVICE_ROOT_DENIED`、`DEVICE_PAIRING_INVALID`、`DEVICE_REVOKED`、`DEVICE_PROTOCOL_MISMATCH`）及 `FsError` 映射，禁止写死 POSIX 单平台路径假设。
- 验收：覆盖帧编解码、非法载荷拒绝、跨平台路径校验的单测通过，`pnpm run typecheck` 通过。

### Step 2：开发 `@deepseek-ai/dsh-experimental-device-hub`（云端隧道、鉴权与适配器）

- 实现 `DeviceRecord`（仅存 `sha256(deviceToken)`，绝不存明文）与 `WorkspaceDeviceBinding`（`workspaceId -> { deviceId, remoteRoot, ownerAccountId, platform }`）的原子写与文件锁持久化。
- 在 `ctx.webServer` 上注册 `POST /api/device-tunnel/pair`（5 分钟一次性配对码换取 `deviceId` + `deviceToken`）与 WSS 升级路由 `/api/device-tunnel`（校验 `Bearer <deviceToken>`，对已吊销设备返回关闭码 `4003`）。
- 实现连接池 `Map<DeviceId, LiveDeviceTunnel>`：心跳监控、帧大小与背压上限、`AbortSignal` 实时传播 `rpc.cancel`、断线瞬间将全部在途调用以 `DEVICE_DISCONNECTED` 立即失败（绝不自动重试有副作用的写/命令操作）。
- 实现 `DeviceFileSystemAdapter`（保留 `targetKey` + `WeakMap<FsTarget, DeviceId>`，按目标设备平台处理 `/` 与 `\` 的 `contains` 判断）与 `DeviceSubprocessAdapter`（流式 stdout/stderr、取消信号转 `proc.signal`、经 `scrubbedParentEnv()` 剥离云端密钥）。
- 验收：单测与本机回环 WS 测试覆盖配对、过期/重复配对码拒绝、Token 吊销（`4003`）、心跳超时断开、多路并发 RPC 与 `FsError` 透传。

### Step 3：开发 `@deepseek-ai/dsh-experimental-device-runner`（研发本机轻量代理 CLI）

- 实现 `dsh-runner connect --server <url> --code <code> --root <dir>...`（配对、以 `0600` 权限落盘 `~/.dsh-runner/credentials.json` 并建立隧道）与 `dsh-runner start [--root <dir>...]`（复用已存凭证、`1s..30s` 指数退避重连，收到 `4003` 吊销时停止重连）。
- 每次 `fs.*` 与 `proc.spawn(cwd)` 执行前强制做本机根目录围栏校验：在本机解析 `realpath`，拒绝任何位于授权 `roots` 之外的路径或软链接逃逸，返回 `DEVICE_ROOT_DENIED`。
- `fs.*` 复用 `@deepseek-ai/dsh-fs-sandbox`（跨平台支持 macOS/Linux/Windows）；`proc.*` 复用 `@deepseek-ai/dsh-subprocess-local`（macOS/Linux 用原生 `bash`；Windows 查找 Git Bash 或 WSL `bash`，缺失时给出明确安装提示）。
- 实现租约超时自动清理：若隧道断开或超过 `leaseMs` 未收到云端心跳，向全部由云端拉起的活跃子进程组发送 `SIGTERM -> killGraceMs -> SIGKILL`，杜绝断网后遗留失控进程。
- 在本机终端输出简洁实时审计日志（每次改文件与执行命令一行），并在收到 `SIGINT` / `SIGTERM` 时彻底清理全部子进程。
- 验收：回环集成测试对接 `device-hub`，验证 `readText` / `editText` / `writeText` / `patchText` / `deleteFile` / `moveFile`、`../` 与软链接逃逸拦截、`proc.spawn` 流式输出与中途 `AbortSignal` 强杀、租约超时进程组清理。

### Step 4：开发 `@deepseek-ai/dsh-experimental-execution-router`（云端动态路由与权限策略）

- 建立 `AsyncLocalStorage<ExecutionRouteContext>`（`{ sessionId, workspaceId, target, callerAccountId }`），在 `tools/execute` waterfall 与 `agent/pre-step` / `workingDirectory` 解析处绑定当前会话目标，确保多用户并发会话零串台。
- 实现 `RoutingFileSystem`（`ctx.fs`）、`RoutingSubprocessRuntime`（`ctx.subprocess`）与 `RoutingSandbox`（`ctx.sandbox`）：
  - 已绑定本机设备的工作区：委派给 `deviceHub.fsFor(deviceId)` 与 `deviceHub.subprocessFor(deviceId)`，并把 Session 的云端占位 `cwd` 映射为 `binding.remoteRoot`，让模型始终看到开发者本机真实路径。
  - 未绑定的纯云端工作区：系统内部只读维持云端后端，拒绝模型触发的本地文件写与命令执行。
- 通过 `ctx.tools` 的按 Agent 裁剪能力，在纯云端会话上直接隐藏本地文件与命令工具（`read`、`edit`、`write`、`apply_patch`、`glob`、`grep`、`bash`、`pwsh`、`terminal`），让产品会话仅暴露飞书等云端 MCP、Web 工具与附件。
- 在 `systemPrompt` 中注入当前执行环境事实（纯云端模式 vs 本机设备的 `platform`、`shellKind` 与真实 `remoteRoot`）。
- 在 `tools/pre-execute` 强制执行协作房间设备 ACL：当 `target.kind === 'device'` 且 `callerAccountId !== target.ownerAccountId` 时，仅允许策略放行的只读工具（`read`、`read_image`、`glob`、`grep`），对一切本机写文件工具与命令行工具一律硬拒绝并返回本地化提示。
- 验收：多会话并发测试证明：会话 A（纯云端）看不到本地文件/命令工具；会话 B（Alice 设备）读写与 bash 精准落在 Alice 代理；会话 C（Bob 设备）精准落在 Bob 代理；Bob 在 Alice 协作房间内触发 `edit`/`write`/`bash` 被硬拒绝。

### Step 5：开发 `@deepseek-ai/dsh-experimental-api-device`（Typert Remote 接口）

- 暴露受 `remoteAccess` 与 `identity` 保护的 `remote.device` 方法：
  - `listDevices()`：仅返回当前登录用户自己的设备列表、实时在线状态及已暴露 `roots`。
  - `createPairingCode()`：生成 5 分钟一次性配对码，并拼出基于服务器公网地址的一键复制 CLI 命令。
  - `revokeDevice({ deviceId })`：吊销设备令牌并立即关闭活跃隧道（设备主人或管理员）。
  - `browseDeviceRoots({ deviceId, path? })`：浏览已授权根目录或其子目录（仅限设备主人）。
  - `createDeviceWorkspace({ deviceId, remoteRoot, title? })`：校验归属与根目录围栏，在云端创建空占位目录，通过 `workspaceController` 注册工作区，并原子写入 `workspaceId -> device` 绑定。
  - `listWorkspaceBindings()`：返回可见工作区的设备绑定及在/离线状态，并推送 `device/status-changed` 实时事件。
- 验收：Host RPC 测试覆盖属主隔离（Bob 不能浏览或绑定 Alice 的设备）、管理员吊销，以及删除工作区时自动清理对应侧边绑定记录。

### Step 6：开发 `@deepseek-ai/dsh-experimental-client-ui-device`（8 语种前端 UI）

- 注册全 8 语种词典（`zh`、`en`、`ja`、`es`、`fr`、`de`、`ru`、`pt`），英文采用 sentence case，通过 `verify-client-ui-i18n`。
- 在侧栏/账号区新增「我的本机设备」入口，展示设备列表（名称、系统图标、在线/离线徽标、授权目录、移除按钮）以及「连接本机」弹窗（一键复制命令，代理连上后自动切换为已连接状态）。
- 升级创建工作区流程为两条清晰路径：
  - **云端工作区**（零安装，面向飞书/云端 MCP 与附件）；
  - **本机目录**（选在线设备 → 浏览授权根目录/子目录 → 创建工作区）。
- 在侧栏本机工作区展示轻量设备标识与离线提示：设备离线时仍可浏览历史会话、在房间里聊天或调用云端 MCP，仅在调用本机工具时展示清晰重连引导。
- 验收：前端单测（新增路由/状态模块 100% 覆盖）、`verify-client-ui-i18n`、`verify-export-jsdoc` 及全量 `pnpm run build && pnpm run typecheck`。

### Step 7：组合 overlay 接线与协作防呆

- 将新增实验包接入 `packages/experimental/collaboration-profile/cordis.patch.yml`（或可组合的 `device-runner-profile` patch），用 `execution-router` 替换 `fs-sandbox`、`subprocess` 和 `sandbox`。
- 确保协作房间内访客 `@其他模型` 开私有分支时，默认绑定到云端工作区或访客自己选定的工作区，绝不静默挂载房主的本机设备。
- 补齐各包中英双语 README（`README.md`、`README.zh.md`、`README.i18n.yaml`）并通过文档门禁。
- 验收：默认 `web` profile 隔离校验通过 + 协作与设备全套测试通过。

### Step 8：真机浏览器 + 真实代理端到端验收

- 启动独立隔离云端 Web Host（本地模拟 LLM SSE 服务 + collaboration + device runner overlay）与真实 `dsh-runner` 进程（指向临时本地代码仓库目录）。
- 使用 Playwright 在亮色、暗色和窄屏下逐项验证并截图自查：
  1. 产品账号登录 → 创建纯云端工作区 → 确认本地文件/命令工具被隐藏、云端工具正常工作。
  2. 研发账号登录 → 生成配对码 → 本机启动 `dsh-runner` → 创建本机设备工作区 → 发送触发 `read`、`edit`、`bash` 的任务 → 验证本机硬盘真实文件已修改、命令输出流式回传。
  3. 手动停掉 `dsh-runner` → 验证侧栏显示离线状态、历史聊天可正常查看、调用本机工具给出清晰离线提示且不拖垮云端；重启 `dsh-runner` 后自动恢复在线。
  4. 研发邀请产品进入绑定本机设备的协作房间 → 验证产品可正常看讨论与房间回复，且产品尝试触发写文件或执行命令时被硬拒绝。

### Step 9：生产加固与 Phase 2 演进项（待 Phase 1 稳定后推进）

- 明确延后至 Phase 2 的能力：
  - Windows 原生 `pwsh` 按会话动态工具切换（`platform === 'win32'` 时切换 `tool-pwsh`）。
  - 交互式持久终端（`term.*` 帧对接 `terminal-panel`）。
  - `dsh-runner` 单文件 SEA 可执行分发包（macOS / Windows / Linux）。
  - `@` 文件补全通过 `roots.browse` / `fs.listDir` 桥接本机目录。
  - 在同一条 WSS 隧道上复用透传研发本机私有 stdio MCP。

## 安全与协作房间权限矩阵

| 操作 | 设备主人（Alice） | 房间访客（Bob） | 管理员（Admin） |
|---|---|---|---|
| 查看聊天历史与房间消息 | 允许 | 受邀进房后允许 | 按既有 ACL 允许 |
| 在房间内调用云端 MCP（如飞书） | 允许 | 允许 | 允许 |
| 触发 Alice 本机只读工具（`read`、`glob`、`grep`） | 允许 | 只读（可按房间配置，默认只读） | 仅只读 |
| 触发 Alice 本机写文件工具（`edit`、`write`、`delete`） | 允许（走正常沙箱/审批） | 硬拒绝 | 硬拒绝 |
| 触发 Alice 本机命令行工具（`bash`） | 允许（走正常沙箱/审批） | 硬拒绝 | 硬拒绝 |
| 发起 `@其他模型` 开私有分支 | 可绑定 Alice 设备或云端 | 默认云端或 Bob 自己设备，绝不挂 Alice 本机 | 同访客 |
| 吊销 Alice 的设备令牌 | 允许 | 拒绝 | 允许（安全响应） |

## 考虑过的替代方案

**Phase 1 直接深度改造核心包 `packages/workspace/workspace`。** 在 MVP 阶段否决：修改非实验核心持久化模型会触发持久化迁移、全仓消费者 100% 覆盖率返工，以及后续同步上游时的高合并冲突成本。通过实验性侧边绑定表配合云端空占位目录，能以约一半成本交付完整体验，验证成熟后再视需要沉入核心。

**仅做浏览器 File System Access API 文件桥接。** 作为研发方案否决：浏览器无法拉起 `git`、测试运行器、编译器和本地工具链，且仅 Chromium 内核具备完整读写能力，刷新页面后授权易丢失。

**去中心化 LiveShare 模式（每台研发电脑跑完整 Host + 自建中继服务器）。** 在当前团队场景下否决：会把产品和研发拆成两套入口，需要额外从零建设并运维外部 Relay 服务与企业 LLM 网关，与已建成的中心化协作房间工作流割裂，且研发合盖即导致共享房间离线。

**Phase 1 同步要求支持 Windows 原生 PowerShell（`tool-pwsh`）。** 延期至 Phase 2：文件工具层（`fs-sandbox`）在 Phase 1 即可跨平台支持 Windows，Windows 研发通过 Git Bash 或 WSL2 可直接跑 `bash`，无需在首期引入按会话动态切换 `tool-bash` 与 `tool-pwsh` Schema 的额外复杂度。

## 验收标准

- 产品用户在云端 Host 上可零安装创建纯云端工作区，会话仅暴露飞书等云端工具并隐藏本地文件与命令行工具。
- 研发可通过 5 分钟一次性配对码绑定本机，经由出站 WSS 穿透 NAT 连接 `dsh-runner`，并在 Web UI 中把本机授权目录建为工作区。
- 云端 Agent 的 `read`、`edit`、`write`、`apply_patch`、`glob`、`grep`、`bash` 全部在研发本机授权根目录内真实执行，且模型始终看到研发本机真实路径。
- `../` 路径穿越、目录外软链接逃逸、过期配对码、已吊销令牌及云端密钥环境变量泄漏均被确定性拦截。
- 断开 `dsh-runner` 后租约超时自动清理残留子进程组，云端在途调用立即明确失败（不自动重试），Web 端历史记录仍正常可读。
- 协作房间绑定某人本机设备时，受邀访客对房主本机的写文件与命令执行一律硬拒绝。
- 未启用 overlay 时，默认 `web` profile 行为与既有测试全部不受影响。

## 风险

- **反向代理 WebSocket 空闲断连**：Nginx/Caddy 默认 60 秒读超时会掐断空闲隧道；通过 10–15 秒应用层 `ping`/`pong` 心跳与部署配置指引缓解。
- **周边插件在云端直接读取 `workspace.path`**：绕过 `ctx.fs`/`ctx.subprocess` 的插件（如 `@` 文件索引或 Git 状态徽标）在 Phase 1 只会看到云端空占位目录；通过空目录安全降级并在 Phase 2 逐项桥接缓解。
- **本机软链接 TOCTOU 竞态**：先校验路径再打开文件在极端情况下可能被本机并发替换软链接；通过复用 `dsh-fs-sandbox` 校验并在文档中保持与 LiveShare 一致的安全提示缓解。
- **多用户并发 `AsyncLocalStorage` 上下文丢失**：工具内部异步定时器或第三方回调可能脱离 async 上下文；通过在 `resolve()` 阶段用 `WeakMap` 绑定 `FsTarget -> DeviceId` 并在 `subprocess.spawn` 显式透传目标参数做双保险。
