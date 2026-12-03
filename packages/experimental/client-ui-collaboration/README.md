---
description: "Show collaboration-room chat rows, a header badge, and room-routed composer sending."
kind: "package-reference"
---

# @deepseek-ai/dsh-experimental-client-ui-collaboration

English | [中文](README.zh.md)

## Summary

This package is the Web presentation for collaboration rooms: a header badge, Chat rows for durable `collaboration/message` events, a composer `@` menu for humans and Settings models, and unified `conversation/before-send` routing. In root rooms, the creator prompts the main Agent directly when alone without `@` mentions or when mentioning only the active room model on its default Workspace; multi-human plain chat, `@human` invites, other or multiple models, custom Workspaces, and invited members route through `collaboration.postMessage`. Inside owned branches, plain drafts prompt the branch Agent while model chips open sub-branches via `collaboration.postBranchMessage`.

## Table of Contents

- [Use this package](#use-this-package)
- [Understand the implementation](#understand-the-implementation)
- [Further Exploration](#further-exploration)
- [Model Experience](#model-experience)
- [Known Limitations and Deferred Work](#known-limitations-and-deferred-work)
- [Dev Note](#dev-note)

-----

<a id="use-this-package"></a>
## Use this package

Mount it from [`@deepseek-ai/dsh-experimental-collaboration-profile`](../collaboration-profile/README.md). The Web Client loader mounts the `/client` export; the Host export is inert.

Enable the collaboration-profile bundle, then restart:

```sh
dsh plugin --profile web add @deepseek-ai/dsh-experimental-collaboration-profile
```

Left of the session title, the conversation header shows Collaboration room and occupant names from `listActors`. Sign-in is the identity sidebar chip, not this badge. The control stays visible with no Session and on a blank Session. Signing in as another registered human restores that human's last Session: Host ACL hides Alice's room from Bob until Alice `@`s Bob and posts; an admin lists every Session and does not write rooms they do not occupy; Bob with no Session of their own sees an empty main panel until they create one. Then Bob can open it, fork, and post. Leftover empty rooms stay off the list until someone calls `claimRoom`. When the collaboration projection for the open Session is loaded, the header badge also lists that room's actual occupants; the creator can remove another occupant from that list, and an occupant can leave (the creator only once nobody else remains). Existing `collaboration/message` events render as named rows with four bubble fills: Send/`user/message` keeps the Chat bubble token, the selected human’s room posts use the overlay fill, other humans use the warn tint, and AI room posts use the success tint. Assistant replies stay the Chat default on the left. In a root room Session, Enter and the primary Send button use one unified send path: when the room creator is alone and sends plain text, or mentions only the room's active main model in the room's default Workspace (including in a multi-human room, where `agent/pre-step` injects unseen room chat and published AI cards), the draft prompts the main Agent directly; plain chat in a multi-human room, `@human` invites, `@otherModel` or multi-model mentions, cross-workspace targets, and every send from an invited member route through `collaboration.postMessage`. The composer right slot keeps only the target workspace picker in rooms and Push to room / Push to parent branch inside an owned branch. Model chips and other-human chips routed through `postMessage` become `mentions`; a human mention invites that occupant, and a model mention compiles room context and starts that model on its own branch. Composer `@` lists other humans then Settings models this human may use, searchable by name, then sessions, then files and folders; for the creator in a root room on the default Workspace, the active room model is pinned first and labeled as replying here while other models are labeled as opening a branch. `@` opens after whitespace anywhere in the draft. Picking a person or a model inserts a chip for the next send. AI room rows show which model wrote the answer. @ a branch model keeps you on the room Session; the sidebar nests that model's branch, titled `{model} · {room}`, under the room for the mentioning human only. That human publishes from the branch when they want the latest assistant text on the room. Sending a room draft with `@` model mentions that open branches shows Chat’s Deep diving shimmer while the Remote call is in flight. Inside an owned branch, Enter and Send without model chips talk directly to that branch Agent; mentioning models in a branch routes to `collaboration.postBranchMessage` to open sub-branches.

-----

<a id="understand-the-implementation"></a>
## Understand the implementation

<details>
<summary>Implementation internals — click to expand</summary>

The Client export mounts the generated collaboration Remote, then registers locale dictionaries, an `@` source named `models` at `order: -10`, the `conversation.header.leading` badge, keyed Chat renderers, a `conversation.input.right` control, a `conversation/before-send` interceptor, and a `sidebar.session.row.trailing` users mark that tells a room's sidebar row from ordinary Sessions and branches, through Cordis effects. The header badge loads occupants from `listActors` into an `ActorRosterStore`. When `ctx.identitySession` is present, it follows that signed-in account instead of the Config human switch. Session visibility is Host ACL, not a Client sidebar filter. Switching humans treats the next human as a fresh view: it restores that human's last Session or calls `clearSession` when they have none, and does not keep the previous human's conversation. `@` candidates load other humans from `listActors` and Settings models from `listMentionModels` for that human; `mentionContextForSession` inspects room occupancy, target Workspace, and `ctx.modelDirectories` (falling back to the `modelSelection` projection) so the creator sees the active room model pinned first with a direct-reply hint and other models annotated as opening a branch. The Conversation Definitions match `collaboration/message` and `collaboration/actor-invoked`. A message builds a `collaboration-message` Chat node that includes `actorId` so the row can sit against the selected test human. An invoke starts a room thinking row that stays until that AI's published room line arrives; the work itself stays on the branch until Push to room. Push to room is also offered after a page reload: the button asks the Host (`collaboration/branchInfo`) whether the open Session is a branch instead of relying only on this Client's memory, and `isNestedBranch` switches the publish labels to the parent branch when the open Session is itself a sub-branch. The `conversation/before-send` listener delegates root-room routing to `decideRoomSendRoute`: subagent Sessions pass through untouched; owned mention branches pass plain drafts through to the branch Agent and route model chips through `collaboration.postBranchMessage`; in root rooms, creator solo plain drafts and creator single-model mentions targeting the active main model on the default Workspace pass through directly (auto-selecting the model via `ModelDirectory.select` when the room has no routable model yet), while multi-human plain chat, `@human` invites, `@otherModel` / multi-model mentions, cross-workspace targets, and every submission from invited members route through `collaboration.postMessage` (setting the roster `thinking` flag when models are mentioned). In `conversation.input.right`, `RoomPostButton` renders only Push to room / parent branch on owned branches and the target workspace picker in rooms, omitting extra send buttons. Disposing the plugin fiber removes every registration and the Remote mount.

</details>

-----

<a id="further-exploration"></a>
## Further Exploration

- [Collaboration room bundle](../collaboration-profile/README.md)
- [Collaboration Host](../collaboration/README.md)
- [Collaboration Remote](../api-collaboration/README.md)
- [Adding a collaboration room](../../../docs/cookbook/adding-a-collaboration-room.md)
- [Experimental packages](../README.md)

-----

<a id="model-experience"></a>
## Model Experience

None, as unmentioned room posts stay off Agents; Host mention compile owns later model-visible text.

#### KV Cache effect

No direct effect; Host mention compile owns later model-visible use.

## Known Limitations and Deferred Work

<a id="known-limitations-and-deferred-work"></a>

- Sign-in UI lives on `client-ui-identity`; this badge only shows the signed-in name when that session is present.
- Composer `@` still lists sessions and files after people and models.
- The header badge lists room occupants only when the collaboration projection for the open Session has loaded; it is not a full roster panel.

<a id="dev-note"></a>
### Dev Note

<details>
<summary>Working context for maintainers — click to expand</summary>

This Dev Note is working context for maintainers and is explicitly non-authoritative.

This package routes room drafts through `ctx.remote.collaboration.postMessage` and branch cross-checks through `ctx.remote.collaboration.postBranchMessage`.

</details>
