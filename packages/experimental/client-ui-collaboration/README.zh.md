---
description: "在 overlay 加载后显示协作房间的聊天行、标题栏标记，并将主输入框发送统一路由到协作房间。"
kind: "package-reference"
---

# @deepseek-ai/dsh-experimental-client-ui-collaboration

[English](README.md) | 中文

## 概述

本包是协作房间的 Web 展示：标题栏标记、持久 `collaboration/message` 的 Chat 行、Composer 中列出真人与设置模型的 `@` 菜单，以及统一的 `conversation/before-send` 发送路由。在根房间中，房主独处发纯文本，或在默认工作区只 `@` 房间当前主模型时会直接向主会话 Agent 提问；多人房间纯文本、`@真人` 邀请、`@其他模型` 或多模型、自定义工作区及被邀请成员的发送均走 `collaboration.postMessage`。在自己拥有的分支内，不带模型 chip 的消息发给该分支 Agent，带模型 chip 的改走 `collaboration.postBranchMessage` 开子分支。

## 目录

- [使用本包](#use-this-package)
- [理解实现](#understand-the-implementation)
- [进一步探索](#further-exploration)
- [模型体验](#model-experience)
- [已知限制与延期工作](#known-limitations-and-deferred-work)
- [开发备注](#dev-note)

-----

<a id="use-this-package"></a>
## 使用本包

通过 [`@deepseek-ai/dsh-experimental-collaboration-profile`](../collaboration-profile/README.zh.md) 挂载。Web Client loader 加载 `/client` 导出；Host 导出是空的。

启用协作房间组合包后请重启：

```sh
dsh plugin --profile web add @deepseek-ai/dsh-experimental-collaboration-profile
```

当打开的 Session 的 collaboration 投影已加载时，标题栏标记还会列出该房间的真实占用者；创建人可以在名单上移除另一位占用者，占用者也可以离开（创建人须等房间里没有其他人）。会话标题左侧会显示「协作房间」以及 `listActors` 返回的占用者名。登录在 identity 侧栏入口，不在这个标记里。没有 Session 或空白 Session 时这个控件仍然可见。换一个已注册真人登录会恢复该真人上次的 Session：Host ACL 让 Alice 的房间对 Bob 不可见，直到 Alice `@` Bob 并发帖；管理员能列出全部 Session，但不能写自己未占用的房间；Bob 若还没有自己的 Session，主面板为空，等他自己新建。之后 Bob 才能打开、分支和发帖。遗留空房间不进列表，直到有人调用 `claimRoom`。已有的 `collaboration/message` 事件会画成带名字的行，四种气泡四种底色：发送/`user/message` 仍用 Chat 气泡 token，当前测试真人的房间帖用 overlay 中性底，其他真人用 warn 色，AI 房间帖用 success 色。助手回复仍是 Chat 默认、靠左。在根房间 Session 中，回车和主发送按钮走统一路由：房主单人发纯文本，或在默认工作区只 `@` 房间当前主模型（多人房间中也同样直答，并由服务端 `agent/pre-step` 自动注入房间新增对话与已发布 AI 卡片）时直接向主会话 Agent 提问；多人房间纯文本聊天、`@真人` 邀请、`@其他模型` 或多模型、切到跨工作区目标，以及被邀请成员的一切发送均走 `collaboration.postMessage`。输入框右侧不展示额外发送按钮，房间内仅保留目标工作区选择器，自己拥有的分支内仅保留「推送到房间 / 推送到父分支」。走 `postMessage` 的模型 chip 和其他真人 chip 会变成 `mentions`；提及真人即邀请该占用者，提及模型会编译房间上下文并在该模型的独立分支中开始工作。Composer 的 `@` 先列出其他真人，再列出当前真人可用的设置模型，可按名字搜索，然后是会话、文件和文件夹；房主在默认工作区的根房间里打开 `@` 时，当前主模型会置顶并标注「主模型 · 直接回答」，其余模型标注「分叉回答」。`@` 在草稿里空白之后的任何位置都能打开。选中用户或模型会插入 chip，供下一次发送使用。AI 房间行会标明回答来自哪个模型。@ 分叉模型不会离开房间 Session；侧边栏只把该模型的分支（标题 `{模型} · {房间}`）给发起 @ 的真人看，并归在房间下面。发起 @ 的真人从分支发布后，最新 assistant 文本才进入房间。房间内触发分叉的 `@` 模型发送在 Remote 未返回时显示 Chat 的「深度求索中」动效。在自己拥有的分支内，不带模型 chip 的回车和发送继续直接与分支 Agent 对话；带模型 chip 时改走 `collaboration.postBranchMessage` 开启子分支。

-----

<a id="understand-the-implementation"></a>
## 理解实现

<details>
<summary>实现内部 — 点击展开</summary>

Client 导出先挂载生成的 collaboration Remote，再通过 Cordis effect 注册 locale 词典、一个 `order: -10` 的 `@` source（名为 `models`）、`conversation.header.leading` 标记、按 key 的 Chat 渲染器、`conversation.input.right` 上的控件、`conversation/before-send` 发送拦截器，以及 `sidebar.session.row.trailing` 上的多人标记——让房间在侧栏里和普通会话、分支区分开。标题栏标记用 `listActors` 拉占用者，写入 `ActorRosterStore`。存在 `ctx.identitySession` 时跟那个已登录账号，不再用 Config 真人开关。会话可见性由 Host ACL 决定，Client 不再过滤侧栏。切换真人等于换一套视图：恢复该真人上次的 Session；没有则 `clearSession`，不会留下上一个人的会话。`@` 候选项从 `listActors` 取其他真人，并按当前真人调用 `listMentionModels`；`mentionContextForSession` 会结合房间占用者、目标工作区与 `ctx.modelDirectories`（缺省时回退到 `modelSelection` 投影），为默认工作区内的房主把当前主模型置顶并标注直接回答提示，其余模型标注分叉回答。Conversation Definition 匹配 `collaboration/message` 和 `collaboration/actor-invoked`。消息建成带 `actorId` 的 `collaboration-message` Chat node，好按当前测试真人摆位置。invoke 会在房间里开一行思考行，一直留到那个 AI 的已发布回复回到房间；工作本身仍留在分支上，直到「推送到房间」。页面刷新后也会给「推送到房间」：按钮用 `collaboration/branchInfo` 问 Host 当前 Session 是不是分支，不只靠这个 Client 的内存记录；`isNestedBranch` 在当前 Session 本身是子分支时把发布文案切到父分支。`conversation/before-send` 监听将根房间路由委托给 `decideRoomSendRoute`：子代理会话原样放行；自己拥有的提及分支内，不带模型 chip 的草稿放行给分支 Agent，带模型 chip 的改走 `collaboration.postBranchMessage` 开启子分支；根房间中，房主独处纯文本以及房主在默认工作区单 `@` 房间当前主模型直接放行给主会话 Agent（房间尚无可用模型时先通过 `ModelDirectory.select` 切换），而多人房间纯文本、`@真人` 邀请、`@其他模型`/多模型、跨工作区目标以及被邀请成员的一切发送改走 `collaboration.postMessage`（提及模型时打开花名册的 `thinking` 动效）。`conversation.input.right` 上的 `RoomPostButton` 不再渲染多余的发送按钮，仅在分支内渲染「推送到房间 / 父分支」、在房间内渲染目标工作区选择器。释放插件 fiber 会去掉全部注册和 Remote 挂载。

</details>

-----

<a id="further-exploration"></a>
## 进一步探索

- [协作房间组合包](../collaboration-profile/README.zh.md)
- [协作 Host](../collaboration/README.zh.md)
- [协作 Remote](../api-collaboration/README.zh.md)
- [新增协作房间](../../../docs/cookbook/adding-a-collaboration-room.zh.md)
- [实验性包](../README.zh.md)

-----

<a id="model-experience"></a>
## 模型体验

无，因为未被提及的房间帖不进入 Agent；之后的模型可见内容由 Host 提及编译负责。

#### KV Cache 影响

无直接效果；之后的模型可见内容由 Host 提及编译负责。

## 已知限制与延期工作

<a id="known-limitations-and-deferred-work"></a>

- 登录 UI 在 `client-ui-identity`；本标记只在该 session 存在时显示已登录显示名。
- Composer 的 `@` 在用户和模型之后仍会列出会话和文件。
- 标题栏标记只在打开的 Session 的 collaboration 投影已加载时列出房间占用者，还不是完整的成员面板。

<a id="dev-note"></a>
### 开发备注

<details>
<summary>给维护者的工作上下文 — 点击展开</summary>

本开发备注是给维护者的工作上下文，明确不具权威性。

本包通过 `ctx.remote.collaboration.postMessage` 将房间草稿发到房间，并通过 `ctx.remote.collaboration.postBranchMessage` 在分支内发起跨模型子分支。

</details>
