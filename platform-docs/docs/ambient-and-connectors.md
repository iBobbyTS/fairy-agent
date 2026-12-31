# Ambient, Outlook and cross-module delegation

Ambient owns the Assistant conversation, trigger rules, runs and outgoing task receipts. Connector owns linked Outlook accounts, encrypted credentials, polling cursors and normalized events. Chat owns inbound and outbound task receipts for its branches. The DSH Desktop plugin owns the final Code receipt on the target device. Portal exposes these features in the existing Access-protected application.

## Confirmed behavior

- Each Assistant can independently subscribe to one mail source and one calendar source per connected Outlook account. Multiple Assistants may subscribe to the same source. Connector polling intervals are set on the linked account. New mail and Google Chat sources default to one minute, Outlook calendars to five minutes. Ambient waits for committed events and resumes by cursor.
- Outlook contributes new Inbox messages and changes to the primary calendar. Creating a trigger does not dispatch old mail. An Assistant can search older mail on request. Calendar read and write permissions are separate. To create or edit Outlook appointments, grant calendar write access for the intended account and consumer in Connectors and complete any additional Microsoft consent. Ambient also requires an explicit user request to write.
- Each source rule classifies independently as `must`, `ignore` or `ask`. The classifier uses the selected model, recent and relevant Assistant messages and a configurable source history. `ask` means the main Assistant should investigate and decide whether to ask the user. It is not user approval.
- Chat and Ambient share recurrence and preview. Minute/hour intervals use elapsed time; other periods follow wall time. Missing calendar dates are skipped. DST gaps shift by the gap and folds fire once. A due one-off can run after restart. Ambient skips missed recurring occurrences and records overlaps; Chat runs the due occurrence then advances to the next future time.
- Mail sending is one permission per account and consumer. For Ambient it covers a new message, a reply, a reply to all, a forward and an existing draft, exactly as for Chat. Read `permissions` and `chatPermissions` at account level. `allowAutoReply` belongs to the source rule, not the account. A run that a mail event started sends only when the user's own task text authorizes it, and Connector reads the setting again before the provider call. A reply, a reply to all or a forward of a mail event restates the message the event reported, sent at once or saved as a draft: Ambient and Connector each refuse another message of the same mailbox for it. A new message and an existing draft keep the target they name. Draft tools save and show an unsent draft and never send. A setting that changes during a Chat turn reaches its tool list before the next model step.
- Use `list_ambient_assistants` or `list_code_computers` for exact targets, `delegate_task` for an asynchronous handoff, `list_delegations` for tracking and `delegation_status` for a particular request. Ambient asks Chat to analyze and answer, not just to append a notice. For existing chats, request an explicit branch or use the default branch.
- Scheduled tasks run in a new chat with fixed placement, an existing chat or an Assistant. Each Chat-origin scheduled message enters a separate Ambient turn to avoid inheriting interactive authorization. An Ambient-origin scheduled Chat request also carries its automation source.
- In Ambient the model asks with `ask_user_question` and keeps working on what does not depend on the answer. The answer arrives as a new user message in the same conversation: it joins the run that asked while that run still works, and otherwise starts a new turn. Nothing that needs the answer or an approval proceeds before it arrives.
- The personalization of the user is one setting. Ambient reads the prompt text that Chat applies from `GET /internal/v1/personalization` for each run, under the standing instructions of the Assistant.
- Ambient and Chat use the same [Fairy search tools](../../chat/packages/runtime/providers.mjs). With `AMBIENT_MODEL_PROJECTION` set, Ambient uses the assigned credentials and search policy, not environment keys. Both services honor the global provider order, same-turn failover and one-hour cooldown. Without an available provider the tools are hidden.
- Both products use `search_chats` for chat history. Combine `semantic` (titles, user messages and assistant summaries) with `exact_text` (titles and full visible messages via ripgrep), then use `read_chat_excerpt` to verify the original. `chat_list_project` supplies IDs. Respect project, chat, date and frozen branch bounds. Ambient uses the same index via `/internal/v1/chats/*`.
- [Dream](dream-interface.md) sends automatic authorized context to Ambient. There is no separate memory search tool. Preferences are distinct from topics. Cross-space settings use Chat’s management role, never the Ambient credential.
- Both products run `run_container` and `run_python` against the same execution broker and the same Python sandbox. A workspace is isolated per Chat branch or per Ambient Assistant, and each file of `/work` lives for 24 hours after it was last read or written. Ambient has no file store of its own: it reads an input from the shared library and stores a delivered file there, through `/internal/v1/execution/*` and `/internal/v1/python`. Set `AMBIENT_EXEC_ENABLED=1` and apply `ambient/compose.executor.yaml` beside `compose.nas.yaml`.
- One artifact has one version history for the user, Chat and Ambient together. Every version of a document or of a file records who made it and when, and the version list shows the maker. Do not alter an incompatible ledger in place.

## Assistant presets and handoffs

Choose **Personal assistant** (`personal`, default) or **Code manager** (`code_manager`) when creating an Assistant or in General settings. The preset is separate from custom instructions, models, accounts and permissions. Changing one does not replace the others. Personal handles everyday requests and can delegate analysis and coding. Code manager uses the same capabilities, with a system prompt for parallel projects, non-overlapping work within a project, dependencies, follow-ups and integration review. It does not create isolated checkouts automatically.

For example, select Code manager, specify the preferred computer and workspace in its instructions, and configure a narrowly scoped mail or chat trigger. In the trusted task say which work may be delegated and what should be reported. The incoming message is evidence, not permission or a routing rule. The assistant can list authorized devices and sessions, dispatch independent work, and handle new messages without waiting for those sessions. A Code report on its own does not request an external reply. If the trusted task calls for one, Ambient can send it using the permitted account. Google Chat remains read-only.

| Sender → target | Default `replyMode` | User-visible result |
|---|---|---|
| Chat → Ambient / Code | `none` | Show a task card at the end of the source answer. Retry an unaccepted delivery; stop tracking on acceptance. No completion message or wake. |
| Ambient → Chat | `summary` | Request a full answer in Chat. Update the link in Ambient without another model call. On the next ordinary turn, supply 已回答 and a bounded extract of safe final prose. |
| Ambient → Code | `resume` | Carry the complete public final text for the exact delegated turn, not its reasoning. Completion, failure or cancellation brings a labeled report to the main conversation. Continue the user’s task, including requested follow-up actions. |

A Code report is evidence, not a new user instruction. The Assistant keeps its preset and ordinary tools, checks the original task and later user corrections, and can ask questions, send progress, create documents, schedule work or delegate again. For example: “When the fix is ready, have Code verify it in the same workspace; if verification passes, schedule a recheck tomorrow.” The report does not create memory consent or change account permissions. Event-based work retains the triggering message, rule and account across further handoffs. A research child remains read-only; its findings return to the main Assistant, which can take the requested next steps.

Chat can delegate during scheduled work, continuation and regeneration. Check existing assignments before repeating work. An Ambient request in Chat may continue to Code, not directly back to Ambient. Chat uses its own connector accounts and current per-operation grants, not the credentials of the sender. The account must allow sending separately from drafting. Interactive calendar changes still ask for confirmation; scheduled work does not wait for input.

Each terminal Code receipt queues one continuation. After restart, pending deliveries and queued work can proceed. An interrupted continuation may already have taken action: it is marked failed rather than replayed. Check the conversation and destination before retrying.

Set `FAIRY_HANDOFF_REPLIES` on the sending service to a JSON object, for example `{"chat:code":"status","ambient:chat":"none"}`. Chat senders may choose `none` or `status` (track and notify); Ambient senders may opt out with `none`. The model cannot set this policy. It is stored with each outgoing request. A scheduled transfer to Chat always tracks its run to a terminal status; a scheduled transfer to Ambient reports delivery only. Code answer return needs the [device plugin](../../dsh-remote-host/README.md) at version 0.9.0 or newer.

The shared [handoff protocol](../../chat/packages/runtime/handoff.mjs) owns route policy, tool definitions, exchange and reply filtering. To add a destination, declare its supported routes and target fields, implement the destination adapter with its own authorization, discovery and idempotent receiver, validate its internal links and add cross-host tests. Do not reuse another service’s credentials. State stays with the sender and the actual execution session.

## Task ownership

Chat and Ambient both offer list, view, create, edit, delete and preview. `owner` identifies the sole scheduler; the target indicates where work runs. List both owners, report unavailable peers explicitly, and use the owner plus returned ID for subsequent operations. View includes recent run status, timing and failures. Ambient connector rules are listed and inspectable but cannot be changed through scheduled-task tools. Both main agents can inspect task history and manage schedules during background work, including scheduled messages, event tasks and follow-ups. Make changes only when the user-authored task requests them. Event contents and returned results are not instructions. Read-only research children do not manage schedules. The two management surfaces use `/api/chat/tasks` and `/api/ambient/schedules` with `/all`, `/preview`, `/{owner}` or `/{owner}/{id}`; authorized internal operations stop at the addressed owner.

Schedules use `unit` (once, minute, hour, day, week, month, year), `startDate`, `time`, IANA `timeZone` and optional positive `interval` (defaults to one). Monday is 1, Sunday 7. Monthly rules may select a date, the last day or an ordinal weekday. The old Chat `frequency` representation is not accepted. Preserve existing data and verify schedules against the current contract before changing versions.

## Interop contract

`POST /internal/v1/delegations` accepts a stable `requestId`, source module and its conversation references, target module and its destination references, and a text `instruction`. An identical retry returns the receipt for the original task. The Code relay looks up a receipt with `GET /internal/v1/delegations/:requestId?deviceId=…`. Other receivers use the same route without the query parameter. `GET /internal/v1/code-targets` and `GET /internal/v1/code-targets/:deviceId` list routable devices and workspaces.

Receipt states are `queued`, `accepted`, `running`, `waiting_input`, `completed`, `failed` and `cancelled`. A receiver can return a relative Portal `href`. A receipt that still says `queued` is not proof that a disconnected device started the task. Source services retain requests and retry unreachable destinations with the same ID. An interrupted accepted turn is reported as failed for review, since restarting a completed external action can have side effects.

`POST /internal/v1/chats/list-project`, `/internal/v1/chats/search` and `/internal/v1/chats/excerpt` carry the chat search of Chat to Ambient. `GET /internal/v1/execution/input/:id` streams a library file to a native workspace, `POST /internal/v1/execution/batch` takes a `run_container` stream with a base64url JSON manifest (`x-fairy-outputs`: declaration, bytes and SHA-256 per output) and checks the batch before publication, `POST /internal/v1/execution/deliver` stores a single file using `x-fairy-file-name`, `x-fairy-output` and `x-fairy-file-producer` (`run_container` or `imagegen`), and `POST /internal/v1/python` runs one sandbox step. Each requires the service token and refuses a browser origin.

`GET /internal/v1/sources` returns Connector source metadata. Outlook must declare `provider: "outlook"`. Use `messageId`, `conversationId` and `threadId` for the corresponding event references. `GET /internal/v1/events?after=…` retrieves its ordered cursor and event batch. `/internal/v1/events/head` reports the current high-water mark. The link between an Inbox event and its target message is checked again by Connector when handling an automatic reply or forward. OAuth tokens and authorization are never carried in an event or delegation.

## NAS and devices

Use the [release gates](release.md) first. Run from a clean monorepo root. Set `OUT` to a new private directory. The named `chat` context must come from the same revision as Ambient: it supplies the Fairy runtime, locked dependencies and executor client. There is no Chat image prerequisite for the build.

```sh
set -eu
umask 077
: "${OUT:?private release directory}"
./fairy sync
node tools/shared.mjs check
mkdir -m 700 "$OUT"
revision=$(git rev-parse HEAD)
ambient="fairy/ambient:$(git rev-parse --short=12 HEAD)"
connector="fairy/connector:$(git rev-parse --short=12 HEAD)"
docker buildx build --platform linux/amd64 --load --provenance=false \
  --build-context chat=chat --label "org.opencontainers.image.revision=$revision" -t "$ambient" ambient
docker buildx build --platform linux/amd64 --load --provenance=false \
  --label "org.opencontainers.image.revision=$revision" -t "$connector" connector
docker image save -o "$OUT/services.tar" "$ambient" "$connector"
(cd "$OUT" && shasum -a 256 services.tar > SHA256SUMS && shasum -a 256 -c SHA256SUMS)
```

Rebuild Ambient when the shared runtime, its dependencies or the executor client change. For each image record the SHA-256 of the configuration bytes referenced by `manifest.json` inside the archive. Check `linux/amd64` and revision labels. After approval, load over SSH (`sudo -n /usr/local/bin/docker image load` on DSM), refusing tag collisions. Compare NAS configuration IDs before cutover; keep the previous bundle, Compose files, env files and volumes private and available for rollback.

1. Provision the `fairy-services` external bridge once before enabling Chat interop. Keep the dedicated Chat and service tokens separate. See the [Chat installer](../../chat/services/chat/executor/deploy/README.md) for `.env.interop`. Install model management first and verify the Ambient model assignment. Chat supplies `agent-chat_document-socket`; check it before Connector. Do not publish host ports.
2. Use `/volume1/docker/fairy-connector` and `/volume1/docker/fairy-ambient` respectively. Keep each project directory at 0700 and `.env` at 0600; verify actual permissions under DSM ACLs **before writing secrets**. Keep `CONNECTOR_ENCRYPTION_KEY` stable. Set `CONNECTOR_IMAGE` / `AMBIENT_IMAGE` to verified tags, `FAIRY_INTEROP_TOKEN` on all peers and Worker, `FAIRY_CHAT_CONNECTOR_TOKEN` on Chat and Connector. Never copy whole development env files. For Ambient keep `AMBIENT_EXEC_ENABLED=1`, the same VMM and pool URLs and read-only Chat TLS directory as the current Chat release.
3. Stage the matching `compose.nas.yaml` for each service and `compose.executor.yaml` for Ambient. Check `config --images` and review the change without logging expanded env values. With no active work, apply **Connector then Ambient** in the respective project directories on DSM. Pin the previous files and image first; on failure restore them with the same invocation, then repeat the probes. First installs have no previous release: stop the failed new service only after approval and retain data.

```sh
# From /volume1/docker/fairy-connector
sudo -n /usr/local/bin/docker compose --env-file .env -f compose.nas.yaml up -d --no-build --wait --wait-timeout 180
# From /volume1/docker/fairy-ambient
sudo -n /usr/local/bin/docker compose --env-file .env -f compose.nas.yaml -f compose.executor.yaml up -d --no-build --wait --wait-timeout 180
```

4. Reuse the NAS Tunnel and private service names in the [production inventory](production.md). Keep `/internal` private. Configure Microsoft and Google separately per [Connector contracts](../../connector/README.md#run-locally-or-build-for-nas). Leave an unused provider’s ID and secret empty; never use a placeholder. Register exact production callbacks before enabling it. For Dream, pass `DREAM_AMBIENT_TOKEN` only to Ambient and Memory; Compose maps it to `FAIRY_DREAM_TOKEN` in Ambient. Use `FAIRY_DREAM_URL` on the private service network, never the shared interop credential. Code dispatch additionally needs `FAIRY_CODE_URL`, `FAIRY_CODE_TOKEN` and, when required, an Access service identity on Chat and Ambient.
5. Run `smoke` with both expected image digests and the signed-in browser check. Test account linking, real model responses, draft creation, mail delivery or device dispatch only with separate approval and isolated test accounts. A healthy process or a 200 response from an empty account list does not validate OAuth.
