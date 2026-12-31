# Fairy Chat

Chat runs as a Node service. [The Host entry point](src/host/main.mts) compiles to `dist/host/main.mjs` and calls `createRuntime` from the [shared Fairy runtime](../../packages/runtime/index.mjs). The runtime handles model calls, tools, attachments and session events. Chat owns its API, thread and branch index, resource permissions and browser projections.

## Start locally

From `chat/`, use Node 24+ and Docker Compose. Select the intended Docker context first. The example assumes a private Fairy credential file for the providers you want to use; omit unused imports. For isolated tests without live keys, see the Windows fixture below.

```sh
npm ci
node ../tools/shared.mjs sync chat
local_chat() {
  docker compose -p agent-chat-prototype -f services/chat/compose.yaml -f services/chat/test/compose.standalone.yaml "$@"
}
local_chat build
node services/chat/scripts/copy-provider.mjs
node services/chat/scripts/copy-provider.mjs --deepseek
local_chat up -d --wait
```

Open [standalone Chat](http://127.0.0.1:18781/). The helper reads `refs.OPENCODE_GO_API_KEY` or, with `--deepseek`, `refs.DEEPSEEK_API_KEY` from `$FAIRY_HOME/models.json` (default `~/.fairy/models.json`). Pass a file path after the optional flag to select another file. Only OpenCode Go also accepts its key from the host environment. The helper sends just the selected key over stdin and updates the standalone volume without replacing other keys. Rerun it after rotation. The container has no host or Desktop data mounts.

The standalone stack publishes Chat on host IPv4 loopback at 18781. The server validates the Host and browser origin and requires JSON for writes. The image runs `node /app/chat/services/chat/dist/host/main.mjs` with `FAIRY_HOME=/data`. Stop the stack with `local_chat stop`. The data volume survives container restarts.

In standalone mode, Chat uses the catalog selected by `CHAT_MODEL_PROVIDER` (`opencode-go` by default, or `deepseek-official`). DeepSeek web search and fetch use the official key in either case.

## Windows development (WSL 2 + Docker Desktop)

For an isolated local session, use [test/windows-dev/dev.sh](test/windows-dev/dev.sh) instead of importing a provider. Run in a Linux checkout under WSL, with Node 24+, the Chat workspace dependencies and synced sources (as above), `openssl` and Docker Desktop (`docker.exe --context desktop-linux`). The Fairy development machine uses `~/.local/bin` for Node, `~/.local/replay/bin` for Python and `~/.agent-work/tooling/playwright/transfer` for the matching Chromium and WebKit builds. No global Docker context or WSL integration change is required.

From the Windows project directory, pass its path as the second argument for the smoke test:

```powershell
$launcher = 'chat/services/chat/test/windows-dev/dev.sh'
wsl.exe -d Fairy -u fairy --cd /home/fairy/fairy-work/agent --exec bash $launcher setup
wsl.exe -d Fairy -u fairy --cd /home/fairy/fairy-work/agent --exec bash $launcher smoke $PWD.Path
wsl.exe -d Fairy -u fairy --cd /home/fairy/fairy-work/agent --exec bash $launcher debug
```

- `setup` builds or reuses a task image keyed by the executor sources. A cold Docker build downloads dependencies. Both `setup` and `doctor` check the Fairy runtime and browsers and run the image tests with networking off.
- `start` serves [standalone Chat](http://127.0.0.1:18781/) with a temporary `FAIRY_HOME`. Send `/demo` for an interactive slider. `debug` also starts the Node inspector on loopback port 9229 with inline source maps to the host TypeScript files. Restart to recompile changes. Stop with Ctrl+C. Never use personal data: this is a disposable test fixture, not a live provider.
- `build` builds and checks the UI, `test` runs the Chat and executor suites, `shell` opens a shell with the Linux toolchain on PATH. `bench` checks a sibling chat-dataset installation against its frozen offline evidence. `bench dream` separately rebuilds the same-owner local-calendar Dream evaluation and Chat inputs from its private development receipts, with networking to model providers disabled. It requires the same reviewed inputs and historical build; it cannot run from public sources alone. The five historical Dream tracks (`dream-retrieval`, `dream-continuity`, `dream-transfer`, `dream-lineage`, `dream-grounding`) use unprivileged `bwrap` in WSL to mount their frozen sources and isolate network access. `bench dream-grounding` checks the frozen grounding reader against the paid daily chain and paired Chat receipts. Logs and exit codes are per invocation under `.agent-work/archive/`.
- `smoke` uses ports 18783 and 18784 on loopback. The provider is a fixed local fixture. Browser interaction, upload, native tool calls, broker protocol, scheduler, Docker execution, file publication, download and fork are real. Only two fixed commands can run, on synthetic data. The test uses temporary certificates and a Windows scratch directory instead of production loopback quota disks. No daemon socket is mounted. This does not test the DSM virtual-machine pool, public networking or production credentials.

## Model management

Fairy Web's Settings → Model is served by [Model Management](../../../model-management/README.md). The NAS Compose configuration mounts the Chat-specific published file read-only at `/run/fairy-models/models.json` and reads it via `CHAT_MODEL_PROJECTION`. Chat applies provider configuration and credentials in memory, enforces its assigned model list, and talks to providers directly. Model Management may be offline while Chat continues using its published configuration.

Model access includes assigned Codex models and their thinking depths. The runtime reads a short-lived OAuth access token from `/run/fairy-models/codex-auth.json`. Login and refresh are deployment and Model Management responsibilities. If Model Management remains offline past expiry, Chat drops Codex models and tools until valid credentials return; other providers keep working.

Settings → Model → Search Provider orders Codex Search (`web_run`, including page retrieval) and DeepSeek Search (`web_search`, `web_fetch`) independently of model assignment. Chat selects the first available provider at each turn and model step. A failed request starts a one-hour cooldown; the model gets `Try again with …` when another tool is available in the same turn. Zero results and user cancellation do not trigger failover. When neither provider is available there are no web tools. At expiry the preferred provider returns without a probe.

Set `CHAT_MODEL_MANAGEMENT_URL` (NAS default `http://model-management:8782`) and `MODEL_SERVICE_TOKEN` to report cooldowns to Model Management. Chat keeps local marks in `$FAIRY_HOME/chat-search-providers.json` and retries failed reports; the later of local and shared deadlines wins.

With valid Codex credentials, `imagegen` generates images for all models regardless of the search order or cooldown. Images appear as downloadable Chat files in the conversation and library. Chat does not grant the tool host paths, or expose audio or video understanding tools.

Settings → Chat organizer is owned and served by Chat. The existing organizer selection remains usable when that model is available with Low thinking. The organizer setting does not grant access to additional models.

## NAS deployment

Build an immutable `linux/amd64` release bundle from a committed revision on a workstation or CI runner, upload it over SSH, then apply it manually on the NAS. The bundle keeps Chat, sandbox and the document relay on one release tag. The separate document parser runs in the VMM guest. The relay and document parser work with `CHAT_EXEC_ENABLED=0`.

Follow the [VMM and NAS deployment procedure](executor/deploy/README.md). For a protocol change that requires a guest update, apply the guest release first. The NAS keeps its operator-owned `.env` and `.env.tunnel` files. The latter contains the Cloudflare connector token as `TUNNEL_TOKEN`. Both files should have mode 0600.

The `agent-chat` Compose project persists the Chat database, native session journal (`$FAIRY_HOME/runtime/sessions.sqlite`) and attachments in its `data` volume. The runtime does not import legacy session logs. Isolate new data and verify a backup and rollback plan before changing an existing installation. Provision model credentials and Codex sign-in through Model Management, not the Chat container. The Cloudflare connector publishes no NAS host port.

On DSM without cgroup CPU quota and PID controllers, set `CHAT_WORKER_CPUS=0` and `CHAT_WORKER_PIDS_LIMIT=0` in `.env`. The NAS profile uses CPU affinity and per-user process limits. Set `CHAT_NAS_WORKER_CPU` to an allowed logical CPU for the auxiliary services.

## Embed

`npm run build -w agent-chat` outputs `services/chat/dist/chat.js`, `services/chat/dist/chat.css`, and the standalone entry. Serve the JS and CSS from the host page's origin and give the mount element a height. Chat expects same-origin API routing.

```js
import { mount } from './chat.js';

const unmount = mount(document.querySelector('#chat'), { apiBase: '/api/chat' });
```

The standalone app uses the same mount. The UI uses Svelte components with TypeScript and builds with Vite. A Svelte consumer can also import `src/ui/ChatThread.svelte` directly.

For the Portal build, pass `dist/chat-portal.js` as the `--chat` input. It bundles the Chat styles and opens the conversation list when mounted with `startInList: true`.

## Conversation behavior

- `GET/POST /api/chat/threads` lists and creates threads. A branch lives at `/api/chat/threads/{threadId}/branches/{branchId}`. The UI subscribes to `GET /events?tail=1` for the latest page and row updates, and uses `GET /history` to load older turns and jump to search hits. A reconnect starts with a fresh latest page. Post to `/messages`, `/stop`, `/fork`, and `/interactions/{id}` relative to the branch.
- Chat uses the Fairy tool registry and keeps an execution allowlist in each Agent scope. It supports `ask_user_question`, web search and fetch, `run_python` when `CHAT_SANDBOX_SOCKET` is configured, `run_container` when `CHAT_EXEC_ENABLED=1`, and the library tools described under Chat context and documents. Chat has no file-system tools: files and documents are read through the shared library. `ask_user_question` supports choices, brief written answers, and a Skip button. The registry does not expose host shell or general filesystem access.
- Edit and Retry create a branch in the same thread from the history before the selected turn. They submit the edited or original prompt, including when the selected turn used tools. The original Session remains available. Compaction changes the model context, not the underlying event history.
- Fork opens a new thread through the selected reply. Forking from the final reply keeps the whole completed turn, including its tool results. Forking from an earlier reply keeps only the prefix through that reply and lets the runtime close any pending calls in that prefix. Fork does not execute inherited calls or start a new turn. Fork, edit and regenerate require a unique `operationId` (32 lowercase hex digits) reused only for replay of that request. Retrying a failed generation is a separate operation without that ID.
- `GET /api/chat/models` supplies Chat's assigned models, default, and supported thinking depths. The composer sends the catalog ID, not a provider-local model name, with the chosen thinking depth. The runtime records the selection in the session and restores it on reopen while the model remains available.
- Chat leaves the output token budget to the selected model adapter and provider.
- Chat exposes messages, tool status, and the fields needed to answer pending questions. Assistant reasoning, tool arguments, raw results and execution logs remain server-side. Uploaded files and final sandbox deliverables use dedicated file endpoints.
- Web requests go directly to the selected search provider. DeepSeek Search and Fetch use the official key even if no DeepSeek model is assigned. The direct HTTP provider is disabled.
- Assistant answers can contain `openui-v1` blocks. The Svelte transcript loads the [Open Intelligent UI](https://github.com/thesysdev/open-intelligent-ui) React renderer from the Chat API on first use. The session journal keeps the program in the reply so it streams and replays through the normal session and fork paths. The host persists control values per branch, message and widget. A fork copies state only for inherited answers and subsequent edits stay independent. A widget write requires `createOnly: true` for its first save or `expected` with the last confirmed values for an update. A saved state that could not be read is not taken for none: the copy of the browser is shown, nothing is written and a change made meanwhile waits until the state can be read, and a state saved elsewhere is then kept or replaced by the user's choice. Maps load public basemap tiles. The Chat API looks up public landmark photos and routes through Wikipedia, Wikimedia Commons, and OSRM.

## Projects and groups

The Chat sidebar puts projects and groups at the same level. Each chat belongs to at most one collection. Use the sidebar to create or rename either kind, move chats, or start a chat inside a collection. Groups can be merged and split. Editing and retrying remain within the original chat. A separate fork starts in the source chat's current collection.

On the first send in a new chat, the Host requests a title and an optional existing memory source from the first user message. This preview cannot create a group, move the chat, expose a project’s files or grant write access to its memory. Only the title is shown. The first 30 characters serve as a fallback. The preview uses Low thinking and the organizer model selected under Portal Settings (`GET/PATCH /api/chat/model-settings`); if unavailable, the first assigned Chat model that supports Low thinking is used.

After the first completed answer is durable, Chat independently files the conversation in the background. This separate request uses the answer model, session, tool schemas and final request prefix, followed by the assistant answer and a private filing instruction. It does not run tools, append a visible turn, regenerate the answer or send the conversation to a different organizer model. The instruction includes group and project names and descriptions, without the preview decision or internal IDs. Existing names resolve against that request’s catalog snapshot. The decision can reuse a destination, create a broad group for a lasting interest, or leave the chat unfiled. It favors a small personal sidebar without a hard cap. A failed or timed-out decision leaves the chat unfiled, never filed by the preview. Chat checkpoints the completed turn’s eligible memory deliveries locally before requesting a decision. If interrupted, startup keeps the saved placement (otherwise unfiled) and releases those deliveries without repeating the model call or filing from a later answer. Stopped or incomplete answers do not trigger filing. Manual placements (including manual removal) and titles win.

Open a project name to see its composer, Chats, and Sources. In a project, `artifact_search` defaults to that project. Moving a chat changes its default search scope and the memory context it reads. The library is shared: `scope: all`, `artifact_read` and Python inputs can reach accessible revisions outside the current project.

Use the New chat icon next to a collection's menu to start a chat there. For an already assigned chat, the organizer requests only a title from the first message.

Drag a project or group by its title row to reorder it. On a touch screen, hold the title before dragging. The focused title also accepts the Up and Down arrow keys. Chat saves the order through `PATCH /api/chat/collections/{id}/position` with a `targetId` and a `position` of `before` or `after`.

The organizer API uses `GET/POST /api/chat/collections`, `PATCH/DELETE /api/chat/collections/{id}`, `POST /api/chat/collections/{id}/merge` and `/split`, and `PUT /api/chat/threads/{id}/collection`. The thread list includes `collectionId`. Creating a thread accepts an optional `collectionId`. Collections and assignments are written atomically alongside the thread index. The index stores threads with explicit membership, collections and a search revision. Incompatible indexes are rejected, not converted.

Dissolving a group or project uses `DELETE /api/chat/collections/{id}` and moves its chats to Unclassified. Deleting a group or project and all of its chats uses `POST /api/chat/collections/{id}/delete` with the current collection `name` as confirmation. Chat rejects the entire deletion if any member has an active turn.

Each chat row has a menu for Move, Archive, Delete and Rename. Archived chats remain accessible in Archived chats and can be restored to their existing collection. `PATCH /api/chat/threads/{id}` updates the title or archive state. `DELETE /api/chat/threads/{id}` removes the chat and its branch links from Chat's index after any turn finishes. Removing the index entry does not erase the underlying session journal.

## Search, drafts and files

The sidebar loads 30 chats at a time. Load more continues the current list or search. Pins are saved by the host and appear above the collections. Search matches titles first, then visible user messages and assistant answers across saved branches. Body hits show up to three lines on either side and open the matching branch and message. The composer restores drafts and already uploaded draft files from the same browser.

The Chat sidebar has two modes. **Keyword search** checks titles and visible user/assistant message text locally, as typed. **AI search** runs only on submit. It uses the default Chat model to plan keywords and date bounds, retrieves candidates with history embeddings, then lets the model select continuous passages from visible originals. The host checks each quote against the original message before returning it. Results open the original branch and message; the model never provides a synthesized answer.

Both AI stages use authorized global Dream context only as hints for keyword planning and fuzzy matching, never as evidence. A failed model, lookup or original read is retried once at that step, then reported as a failed search. Cancellation, withdrawal and no matches are not errors to retry. They do not receive the recent-conversations journal, project-local Dreams or memory preferences. The candidate passages are explicit search results, not recent-chat background. A missing model, disabled history embeddings or a provider failure does not silently change modes. Incomplete indexing is reported separately.

Use the attachment button, paste an image or drag files onto the composer. Uploads are streamed with a hard limit of 10 GiB per file and no combined byte limit. The composer asks before uploading a file over 100 MiB. Every attachment and deliverable has a download button. Supported images reach image-capable models as native inputs within the configured image limits. The Fairy attachment store holds uploads and deliverables. Markdown replies can display images from the current site or HTTPS URLs using `![alt text](image-url)`.

Click a draft attachment to preview it before sending. Type `#` to find and link another chat. Sending the reference freezes its target branch and readable history, gives the model a bounded set of excerpts, and links back to the original message. The model can search explicitly referenced conversations and current Project chats, then read adjacent original messages. Markdown tables provide CSV and Excel downloads.

Paste the internal link of an artifact (`/#artifacts/<kind>/<id>` of the Portal) into the composer and it waits as an attachment instead of staying in the text; the rest of the pasted text is kept. Clicking that attachment or a document card in a message opens its artifact in a preview tab of the Portal panel, which the next click on another file replaces; a double click opens it for keeps. A file link joins the message as that file. A document is read when the message is sent: its body enters the user message whole under 20 KiB, otherwise as its first 5 KiB with the offset where `artifact_read` continues, and the message shows a card that opens the document. An email draft link is a reference the model reads with the mail tools. A link to an artifact that no longer exists is marked and keeps the message from being sent until it is removed. A message can be the attachment alone. The attachment block is stored with the user message and stays when the answer is regenerated or the message is edited in place.

While Chat is responding, the send button queues the draft for a later turn on that branch. Insert passes the message to the agent at its next supported step. Pending messages can be removed before the agent takes them.

Chat samples attachment bytes for valid UTF-8 or UTF-16 with a byte-order mark and rejects binary control characters. Recognized text under 20 KiB enters the user message in full. Larger text contributes up to the first 5 KiB. The previews are recorded together in the upload's user message. Each handle names its file by ID. `artifact_read` reads the text of a file in pages of up to 20 KiB and returns the next byte offset. Use `run_python` for more complex processing within its sandbox transfer limits.

Open an attachment, a Chat file link, or a delivered file to preview images, audio, video, plain text, Markdown or PDF. The preview opens beside the conversation or fills a narrow window. Text and Markdown previews show up to the first 512 KiB. PDF previews use the browser's native viewer. Present files appear below the answer and above its action buttons.

## Scheduled tasks

Portal Settings → Scheduled tasks manages [single and recurring tasks across Chat and Ambient](../../../platform-docs/docs/ambient-and-connectors.md#task-ownership). Creation or editing takes effect directly. Use the owning service plus task ID; changing the target does not transfer ownership. A task can start a new chat with a fixed title and placement, use an existing chat or run in an Assistant. [Delegated tasks](../../../platform-docs/docs/ambient-and-connectors.md#assistant-presets-and-handoffs) appear as cards after the answer, without waiting for a completion message by default.

Scheduled Chat runs can inspect and manage tasks and delegate requested work without waiting for an interactive question. Continue and regenerate can delegate on their own branch. An incoming Ambient request can use enabled Chat connector operations and hand work to Code, not back to Ambient. No Ambient account grants are imported.

## Chat prompts

See [Chat context and tools design](../../../platform-docs/docs/chat-context-and-tools-design.md) for the research on cross-chat retrieval, context compaction, project sources and document parsing. The file and network tools it sketches gave way to the library tools described below.

The Host reads the [conversation instructions](runtime/persona.md) at startup. Markdown is the default. The build derives [OpenUI signatures](src/openui/prompt-options.ts) from the renderer's component registry. With default visualization, DeepSeek Official and OpenCode Go DeepSeek turns receive a short widget hint and the local `openui_reference` tool instead of the entire specification. Looking up the full syntax can add a tool round trip. Other models receive the full specification. Simple omits both the guide and its lookup tool. Earlier tool results, like earlier widgets, can remain in conversation history.

The runtime keeps the instructions in one leading system message and sends the available tool schemas through its normal request path. The chat-completions provider receives that prefix with the session history on each model call. A stable prefix lets DeepSeek reuse cached input when available; only provider usage can confirm a hit. Fixed memory rules and attachment paging instructions precede variable guidance. User attachment blocks contain the handles and previews, not another copy of the instructions. Date, shared project source availability and current memories are separate required runtime context. Compaction keeps the original conversation prefix where possible and appends its task at the end, excluding runtime snapshots so withdrawn data cannot become a handoff.

### Personalization

Portal Settings saves installation-wide preferences through `/api/chat/personalization` in `FAIRY_HOME/chat-personalization.json`. Each new turn captures the active settings. Default style and characteristic values add no text. Simple omits the OpenUI instructions for new turns. Previously generated widgets remain part of their replies.

Custom Instructions accepts up to 4,000 characters. Saved text enters the leading system prompt for each new turn, including replies in existing conversations. Clearing the field removes the section.

The style settings use short verbatim excerpts from community captures of ChatGPT prompts. The characteristic mappings select related excerpts from the captures and an open-source chat prompt:

| Control | Prompt sources |
| --- | --- |
| Base style and tone | [ChatGPT personality captures](https://github.com/asgeirtj/system_prompts_leaks/blob/main/OpenAI/chatgpt-personality-instructions.md), [GPT-5.1 Professional](https://github.com/asgeirtj/system_prompts_leaks/blob/main/OpenAI/gpt-5.1-professional.md), [GPT-5.1 Efficient](https://github.com/asgeirtj/system_prompts_leaks/blob/main/OpenAI/gpt-5.1-efficient.md) |
| Warmth | More from [GPT-5.2 Mini](https://github.com/asgeirtj/system_prompts_leaks/blob/main/OpenAI/gpt-5.2-mini-free-account.md), Less from GPT-5.1 Efficient |
| Enthusiasm | More from [GPT-5.2 Thinking](https://github.com/asgeirtj/system_prompts_leaks/blob/main/OpenAI/gpt-5.2-thinking.md), Less from GPT-5.1 Professional |
| Emoji | More from [GPT-5.3 Instant](https://github.com/asgeirtj/system_prompts_leaks/blob/main/OpenAI/gpt-5.3-instant.md), Less from the ChatGPT personality captures |
| Headers and lists | More from [LightRAG](https://github.com/HKUDS/LightRAG/blob/main/lightrag/prompt.py), Less from [GPT-5.4 Thinking](https://github.com/asgeirtj/system_prompts_leaks/blob/main/OpenAI/gpt-5.4-thinking.md) |

## Delivery checks

`calculate` is a local arithmetic tool. It verifies the expression, not whether the inputs or model fit the question.

`run_container` and `run_python` validate the declared batch before publishing it. For DOCX, XLSX and PDF, run the matching documents service (and update the document relay for VMM). Set `min_pages` and `max_pages` on an output for a requested range, or both to the same count. Check failures go back to the caller. Counts use LibreOffice for Office files, not the user’s printer settings. First/last page raster samples and bounded spreadsheet error checks are not a visual sign-off.

For small DOCX files (≤ 8 MiB, ≤ 20 pages) with explicit East Asian run fonts unavailable in the worker and CJK text, the service also tries an isolated copy with Noto Sans CJK SC, when available. A declared page limit applies to both renders. This is a sensitivity check, not a guarantee across fonts, printers or Word versions. The original is never rewritten.

For browser checks, add `-f services/chat/compose.preview.yaml` after the base Compose file in the local command above and rebuild **both** Chat and preview from the same checkout. `CHAT_PREVIEW_SOCKET` enables `preview_ui`. The separate worker launches a fresh, offline Chromium with the bundled renderer; no user credentials, saved state, or live third-party services. The tool checks only the supplied OpenUI program and sampled interactions. If the model edits it, preview it again. Without the overlay, Chat does not advertise the tool.

## Python sandbox

The Compose deployment enables `run_python` via a Unix socket on a volume shared with the sandbox service. For example, ask Chat to “Use Python to calculate the mean and median of 2, 4, 9, and 12.” The sandbox container has no network or Chat data mount. Wasmtime runs a precompiled CPython WASI module with only the read-only standard library and a fresh writable `/work` directory. Each execution has fresh variables and files, including after Edit, Retry, or Fork. Completed results remain in the session history. Forking inherits those results without replaying the code.

Each run is limited to 32 KiB of Python source, 3 seconds of guest execution, 128 MiB of guest memory, 16 MiB of temporary storage, and 8 KiB per output stream. The service accepts two simultaneous runs. Stopping a turn cancels its active run. Ordinary messages use the same Chat process and start no Python subprocess. The runtime includes the Python standard library. The model can copy explicit, accessible file revisions into the current run and export named regular files from the top of `/work` as final deliverables. Each direction is limited to six files and 2 MiB total. The next run starts with a fresh directory. Package installation is outside this tool's interface.

Chat and Ambient use `inputs: [{revision_id, alias}]` and `outputs: [{name, title?, base_revision_id?, allow_empty?, min_pages?, max_pages?}]` for both execution tools. Only declared outputs are published (`/work` for Python, `/out` for Container). Use ASCII basenames in the workspace and `title` for a localized filename. Without a base, even a matching filename creates a separate file. To revise a library file, supply its current revision; stale bases fail rather than overwrite newer work. Project-only sources use their own replacement flow. Results include `artifacts` with stable resource IDs and pinned revision IDs. Use `artifact_read` with `list_revisions: true` and `offset` to browse file or document history, newest first.

In Chat and Ambient, a requested text list that can legitimately have no rows (for example, a list of errors) may set `allow_empty: true` on that output. Its workspace name and final title must both have a `.txt`, `.log` or `.jsonl` extension. Other empty or missing files still fail the batch. JSON files up to 2 MiB must parse. Both workspace names and final titles are checked. ANSI color sequences are stripped from text previews and paged reads; offsets still refer to bytes in the original file.

Use the built-in `fairy_display` module in `run_python` to show computed results in the conversation:

```python
from fairy_display import display_table

display_table(
    [["Design", 8], ["Development", 24], ["Testing", 12]],
    columns=["Task", "Hours"],
    title="Project Progress",
)
```

`display_dataframe(frame, title=...)` accepts a compatible DataFrame supplied by the runtime. The default WASI image ships the Python standard library and the table helpers. It processes up to four tables per run, each with at most 200 rows and 32 columns, within a shared 8,192-cell and 256 KiB limit. The transcript keeps table references and loads the values on demand. The table can be browsed, sorted and copied, or downloaded as CSV or Excel. Reopening the chat or forking a reply that inherits the Python result keeps the tables available.

## Chat context and documents

### Reading and writing shared files

Chat and Ambient both read the same authorized revision. For a file attachment, `POST /internal/v1/artifacts` with `action: "attach"` resolves the revision, its original `filename`, display `title`, `previewKind` and a bounded text preview. The peer streams that revision through the authenticated input route, not a name or user-supplied URL. `unknown` means probe the bytes for text; a rename does not change the decoder. The embedded Chat preview and the Portal Artifacts editor support code, Markdown and plain text without requiring a registered extension. Media playback depends on browser codec support.

- `artifact_read` reads images and samples video frames at `at_seconds` (default 0). With a vision model the result includes pixels. Without one, the parser attempts English and Chinese OCR (`frameText`); `ocr` overrides this. A frame is a sample, not a description of the whole video.
- Audio defaults to `transcribe: true`; set this explicitly for the audio track of a video. Speech is recognized offline by multilingual Whisper tiny in intervals of up to 30 seconds. Pass `nextSeconds` back as `at_seconds` until null. Transcripts are approximate and do not describe music or background sounds. Media input is limited to 64 MiB; for larger inputs use FFmpeg on a mounted revision. No automatic speech indexing or network transcription takes place.
- For example, `artifact_read({id, at_seconds: 12, transcribe: true})` reads the frame and the following speech. Internal service reads set `imageModel` according to the selected model. A PNG travels to Ambient as `imageData`, not a host-local attachment ID; Ambient saves it into its own model context.
- To create or revise DOCX, PPTX, XLSX, Markdown, code and other text **files**, use `run_container`. See the [file guide](executor/task/file-guide.md) shipped in the task image. `run_python` remains a small standard-library sandbox, and `artifact_edit` edits library **documents**. Select the executor Compose overlay for each service; merely enabling the PDF/Office parser does not enable writes.
- Rebuild the task image, documents image and, for VMM deployments, the broker with the `media` relay action. Deploy compatible Chat endpoints before switching Ambient. The documents build fetches a checksum-pinned model; the running worker remains offline.

From `chat/` in the Fairy monorepo, test a freshly built documents image without a network:

```sh
docker build --target documents -f services/chat/Dockerfile -t chat-documents:check .
docker run --rm --network none --read-only --tmpfs /tmp:rw,noexec,size=176m,mode=1777 --memory 768m --cpus 1 \
  -v "$PWD/services/chat/scripts/check-media.mjs:/check-media.mjs:ro" chat-documents:check node /check-media.mjs
```

### Storage, search and versioning

- [Chat context compaction](src/host/chat-compaction.mts) reduces finished turns to questions and merged answers, then reuses existing answer summaries. It does not generate a separate handoff. The input ceiling is the smaller of 512 Ki tokens and 80% of the model window. If still over budget, Chat drops the oldest complete turns toward half that ceiling. The original transcript remains available for search and branching. See [thresholds and boundary reminders](../../../platform-docs/docs/chat-context-and-tools-design.md#chat-压缩与会话日志).
- Chat attachments, Python deliverables and Project Sources get resource and revision IDs. A file ID identifies an immutable revision; the resource ID follows the file across versions. Replacing a Project Source retains its resource ID and creates a new revision. The previous version leaves the active project source list but remains in the revision history.
- `artifact_search` finds the documents, files and email drafts of the shared library by name and by indexed text. `content: false` limits either mode to names and titles; only the title is available for mailbox draft references. Omit the query to browse without embedding a query. A chat inside a project also gets a `scope` parameter: `project`, the default, searches the documents and files of that project, and `all` searches every file, including those of other projects. A chat outside any project is not given the parameter and searches everything. A complete project search without a match returns a notice that says to repeat it with `scope: all`. The file panel can search names and indexed text locally and presents explicit management actions for the workspace owner.
- Document blocks, extraction checkpoints and 256-dimensional vectors are stored in `FAIRY_HOME/chat-resource-index.sqlite`. The index uses `sqlite-vec` for exact cosine search over authorized revisions, with local keyword search available throughout extraction and when embedding is unavailable. The host indexes registered files and visible history without assigning missing resource identities or inferring earlier ownership from current membership.
- To enable semantic search for active Project Sources, set `CHAT_PROJECT_EMBEDDING_URL` (trusted HTTPS endpoint), `CHAT_PROJECT_EMBEDDING_KEY`, and optionally `CHAT_PROJECT_EMBEDDING_MODEL` (default `qwen3.7-text-embedding`, 256 dimensions). Changing the endpoint or model rebuilds vectors.
- **External data:** `CHAT_FILE_EMBEDDING_ENABLED=1` also sends ordinary attachment and deliverable names and extracted text, saved document titles and Markdown, and email draft titles. Independently, `CHAT_HISTORY_EMBEDDING_ENABLED=1` sends chat titles, visible user messages and assistant summaries, eligible short replies or filtered long replies after summary failure, including archived chats and historical branches. An AI submission sends model-planned keywords to the embedding endpoint; the Chat model receives memory hints and, at selection, bounded original excerpts. Both switches default off. Enabling either starts a background backfill of existing data, not just new data. Semantic queries go to the same provider. Leave the switches off for data that must stay local.
- `search_chats` is the single Agent tool for Chat history. Combine `search_type: "semantic"` for concepts with `"exact_text"` (default) for names, IDs and precise phrases. Verify by `read_chat_excerpt`. The owner-facing threads list is keyword-only; `/api/chat/ai-search` handles explicit AI requests. Artifact search remains independent. Semantic requests reject literal-only options and never silently fall back.
- The document parser runs without a network or user-data mount in the VMM guest. Local development can run the same parser in the base Compose stack. PDF input is streamed up to 64 MiB. PDF, DOCX, XLSX and PPTX extraction is paginated and resumes from the last committed batch after restart. Office inputs remain limited to 32 MiB. PDF search hits include a page location, with scanned pages processed via bounded OCR and incomplete pages recorded separately.
- The Files panel exposes authorized previews, downloads, revisions, display names and Project associations. Removing a project link withdraws that source from the project. Deleting a resource revokes its file routes and removes derived index entries. Images already sent as native model inputs remain in the conversation context until the corresponding history is no longer in context.
- `GET /api/chat/artifacts/{id}/uses` for a document and `GET /api/chat/resources/{id}/uses` for a file answer the chats that carry it, the latest first: `{uses: [{threadId, title, archived, branchId, messageId, at}]}`. A chat carries an artifact with a user message that attached a version of the file or the document, or with a document card an answer delivered; a file an answer delivers has no message of its own and is not listed. Each chat appears once, at the message that carries the artifact last across its branches, and `#chat/{threadId}/{branchId}/{messageId}` opens the conversation there.
- Indexing retries temporary document and embedding service failures with a limited backoff that survives restarts. Use **Retry indexing** in the Files panel when a revision reports an indexing error.
- `artifact_read` reads a document, a file or an email draft reference by ID. A file may be named by its resource or by one of its versions; `revision_id` pins a version and defaults to the latest. A document returns Markdown in pages of 16,000 characters, and a text file returns up to 20 KiB per page. A PDF, Word, Excel or PowerPoint file returns its extracted text in large pages. `page` reads one PDF page or slide, `sheet` and `range` read Excel cells, `image` and `bbox` view an embedded image or a region of a PDF page on a model that can view images, and `ocr` recognizes a scanned page.
- `artifact_create` saves a native Markdown document from `title` and `markdown`, with an immutable initial revision, source and card. A retry of the same tool call reuses the original receipt.
- `artifact_edit` takes the `base_revision_id` read from `artifact_read`. Give `old_string` and `new_string` for a literal edit (one match unless `replace_all`), or `text` for the complete body. Either can include a new `title`. Both produce a candidate on the same base, independent of text format. The browser creates documents and saves full snapshots via `PATCH` (`baseRevisionId`, `title`, `markdown`).
- Chat reads its branch’s working copy unless given a pinned revision. Invalid edits never enter it. Use `create_revision: true` on the last edit. See [Document saves and version history](#document-saves-and-version-history).
- [Three-way text merge](../../../packages/contracts/document-merge.ts) runs on save, not on each keystroke. Title changes, source lines and insertion gaps are compared separately against the common revision. Independent changes merge and identical edits coalesce. Large rewrites exceeding the diff work limit use the changed middle as one range if its line count changed. Conflicting model proposals are rejected as a whole: read the latest version before trying again. A conflict first detected at turn end displays a failed-save notice. A later manual save supersedes overlapping model changes but not another human’s conflicting changes. The editor also merges typing during a pending save into the returned snapshot. File uploads and explicit version restores retain their separate version checks.
- File cards and compaction use confirmed host delivery metadata, never stdout. A file revision is paired with its resource ID at publication. Draft references use Connector provider IDs (up to 1024 ASCII characters).
- Repository research has no tools of its own. The model uses `run_container` for it, which needs `CHAT_EXEC_ENABLED=1` and a workspace with public IPv4 network; `web_fetch` reads public web pages. The earlier research sidecar and `http_request` are gone, so an API that needs a token is reached from the workspace or not at all.

### Document saves and version history

- A `revisionId` identifies an immutable title and body. Markdown must be well-formed Unicode; an unpaired surrogate is rejected before the save. `versionId` groups consecutive saves and equals the group’s first revision ID; never substitute it for the exact `revisionId` in reads, downloads, attachments, cards, edit bases or restores.
- The Portal saves a changed document after 3 seconds idle, at most 30 seconds into uninterrupted typing, on leaving a block and best-effort on page hide. It waits for IME composition and preserves typing while a request is in flight. A lost response can be retried with the same operation; closing the browser is not an offline durability guarantee.
- Saves from the same open editor share one version until the editor changes, another writer commits, 10 minutes pass without a change, or the group reaches 60 minutes. Save (Ctrl/Cmd+S) ends the group, including when autosave has already written that exact content. An unchanged body and title never create a revision. A restore with changed content stands alone, records `restoredFrom` and keeps later history intact.
- The browser sends an `editSessionId`, `saveKind` (`auto` or `explicit`) and a fresh `operationId` with document creation and edits. Restores use `operationId`, `baseRevisionId` and `revisionId`. The session only influences grouping. Repeating the same operation returns the original save with `replayed: true`; reuse with different content is rejected. `changed: false` means no new save. `concurrentHuman: true` prevents the editor from silently overwriting another person’s changes with in-flight typing.
- `GET /api/chat/artifacts/{id}/revisions` returns groups newest first. Each `revisionId` pins the last save, alongside `versionId`, `startedAt`, `createdAt`, `createdBy` and `saveCount`. Add `?versionId=…` to list exact saves. `artifact_read` with `list_revisions: true` follows the same convention (`id` is an exact revision); add `version_id` to expand or use `revision_id` to read a snapshot. The browser supports comparing two saves. Ordinary links still open the document, not a frozen save.
- Chat keeps one working copy per document and branch. Explicit commits each create a version if changed, and turn settlement (including cancellation) attempts one save per remaining edited document. Ambient publishes each edit immediately; consecutive changes in one run share one group until a different writer commits. The editing tool cannot supply session or operation identities.
- File uploads, file revisions, execution outputs and mailbox drafts are outside document grouping. Within the document library, only the latest committed body is indexed. Superseded work is removed from the index queue; no-ops and replays do not invalidate the current index.

### Incremental document archival

Chat [archives](src/host/artifact-packs.mts) old document bodies at startup, hourly and after a save advances the head. The current revision always stays inline. Other saves become eligible after 24 hours. If a document’s uncompressed **history** exceeds 16 MiB, the oldest saves are packed toward 4 MiB even when recent. Idle documents need no new save to qualify.

Each independent Zstd level 3 frame holds up to 16 full snapshots of one document and at most 2 MiB of UTF-8 input. Packs do not follow display groups, depend on one another or get repacked. The worker yields between batches, verifies a byte-for-byte round trip outside the write transaction, then atomically rechecks the selected bodies and switches their references. A failed batch leaves those originals intact. Reads verify the frame and its save directory, and a sequential merge reuses the current decoded frame. Lists and titles do not require decompression. A restore always writes changed content inline as a new head.

**Storage:** new stores are created with the complete current schema, including inline and packed revisions. Incompatible databases are rejected rather than upgraded or cleared. Keep the original data intact and use a matching binary and backup together for recovery. SQLite reuses freed pages; there is no automatic `VACUUM` or history deletion.

## Resumable upload testing

For a loopback Compose test, set `CHAT_RESUMABLE_UPLOADS=1` and `CHAT_ALLOW_LOCAL_UPLOADS=1`. Test through a secure browser context such as loopback. The NAS Compose profile disables the local bypass. To test the NAS profile, deploy the compatible Gateway first and set `CHAT_ACCESS_ISSUER` to the Access team HTTPS origin, `CHAT_ACCESS_AUDIENCE` to the application audience, and `CHAT_ACCESS_OWNER_SUBJECT` to the configured owner's verified subject. Enable `CHAT_RESUMABLE_UPLOADS=1` after confirming authenticated requests through the Gateway. Clients check the server capability before using the new upload API.

The browser sends 16 MiB parts and can resume the same file after reselecting it. The server keeps validated upload state on the Chat volume, then streams completed bytes into the attachment store and releases the staged copy. Reserve space for both copies during publication testing. The [file management plan](../../../platform-docs/docs/chat-file-management-design.md#10-实施检查点与上线验收) contains the remaining NAS acceptance criteria, including the end-to-end 10 GiB transfer.

## Cross-conversation memory

The Chat host keeps recent requests in a local journal. It does not scan conversation logs to seed memory. An unfiled first send waits up to six seconds for a read-only hint for recent excerpts and Dream context; no match means unfiled context. A manual destination skips that wait. The sidebar shows only the actual placement. If the answer changes the scope, Chat appends the destination’s memory to the runtime context without rewriting the first answer’s prefix. The latest snapshot governs; explicit withdrawals still invalidate earlier memory. The first completed turn is routed to memory after filing, and a follow-up waits for that routing, not for summary generation. Recent excerpts come from the active branches of other non-archived chats in that scope, independently of Dream generation. An edited branch inherits only the prefix before its fork. Within the 14-day window, Chat takes the last six requests per conversation, extending to ten for messages from the current UTC day so that recent corrections can bridge the next daily summary. At most 40 conversations enter selection. With a usable question, Chat normally filters this bounded snapshot to at most four conversations using local word overlap with user messages. It then packs whole messages newest first, preserving the selected suffix in chronological order. See the [shared memory design](../../../platform-docs/docs/unified-dreams.md). Broad recent recaps can use the full bounded timeline. This filter never searches older chats or uses the assistant summary as proof of a user statement.

A recent request can include an `answerSummary` from its completed reply. Chat assembles the visible Final (including successfully published early parts) and filters it for safe prose. Safe replies within 320 UTF-16 units count as their own summaries. For longer replies, `/v1/dream/summary` uses the Memory assignment; without a Dream client, Chat uses the answer model. Both receive only the filtered prose with a separate instruction, never a conversation prefix. Paraphrasing is allowed. Aim for about three short sentences and 200–240 characters, fewer for simple answers. Reject unsafe content or more than 320 UTF-16 units without clipping; there is no sentence-count or model output-token cap.

An error, invalid result or 90-second timeout gets one retry on the same route. If both attempts fail, Chat uses the filtered Final itself. Replies exceeding the Memory input limit bypass remote generation and use this fallback directly. Recent context, the daily queue (up to 65,536 Unicode code points per field) and enabled history embeddings reuse the outcome across restarts without another generation request. Recent prompts still pack whole messages within the local DeepSeek V4 tokenizer budget. Scheduled tasks stay out of recency. Cancellation or a restart during generation releases just the question; late responses cannot restore retracted entries.

For long-term memory, set `FAIRY_DREAM_URL` and a private `FAIRY_DREAM_TOKEN` matching the server’s `DREAM_CHAT_TOKEN` (the interop overlay maps this). Without that pair, Chat still works with local recency and history search. The topic notebook starts empty. Chat reuses the local 14-day window, but neither imports that window nor replays the previous delivery queue or its filing records. New evidence and filing changes use separate journal tables and retry across restarts. Explicit edits need confirmation from the service.

When Dream is configured, Chat sends `POST /v1/dream/context` with `scope` and, by default, an optional `query` from the current user message (up to 800 Unicode code points). A steering message replaces the question. Chat excludes attachments, injected references and code, and omits the query for recognized preference requests, detected credentials, empty prose, scheduled tasks and synthetic continuations. A service failure leaves local recency and history tools available.

The current request and corrections override all memory. Assembly order (not authority): Code global, Ambient global, Chat global, then this project or group. Unfiled chats omit the last item. Match the applicable project, environment, claim and observation before resolving conflicting statements. Only the latest active list applies. Treat the positive safe-integer version as an opaque identifier, not a counter. At model admission, Chat withdraws outdated automatic sections even if the new view is empty. It reuses evidence only if the matching body is still visible. Compaction excludes runtime snapshots and rebuilds the active view.

Dream is supplied automatically. No Agent tool searches memory. Only the settings UI filters saved topics. `update_memory` (load `action=guide` first) requires an explicit current request, exact `space` and a complete authorized topic in the latest injected view. A filing preview cannot authorize a write. Only an authorized local space can accept new titles. See [the write contract](../../../platform-docs/docs/dream-interface.md). Use the exact `title` (1–48 Unicode code points) for changes. Both `save` and `correct` replace the entire `content`; keep still-valid details when correcting it. Chat and Ambient reserve the title `main` and usually use 1–3 pages, at most 10 per space, with up to 1200 code points per body and 6000 in total. Edits follow the same consolidation rules as other updates. New evidence can update a topic, and independent new content can reuse a forgotten title. Forgetting does not erase the original conversation.

Settings → Memory uses `GET /api/chat/memory` for spaces. Supply `space` and an optional `q` to receive all matching `items` (`id`, `title`, `content`, UTC `updatedAt`) without pagination. `PATCH` takes `space`, `id` and `action` (`save` or `forget`), plus `content` for `save` only. Refresh after success (`{ok:true}`). Forget removes only that page (or clears `main`), never blocks future consolidation and does not change other notebooks. No source linkage is kept; moving a chat reroutes pending and new messages, not existing pages. A confirmed deletion links to `#settings/memory/preferences` in the Portal.

Settings → Memory also exposes one shared set of consolidation preferences, not a topic or a space. `GET /api/chat/memory/preferences` returns `{content, revision}` (initially `{"content":"","revision":0}`). `PUT` takes that shape with the complete replacement and the revision just read. No `space` or `id` is accepted. Keep the text within 1200 Unicode code points and omit credentials. Surrounding whitespace is stripped; empty text clears the rules. A `409` means someone else changed them; review the new version before saving again. Both routes require the same owner and origin as memory management and use `POST /v1/dream/preferences` with the private Chat credential.

Ask directly, for example “查看我的记忆偏好” or “以后别记住我点过的外卖”. Only an eligible, explicit current user request enables `memory_preferences`. Use `action=read` first, then `action=save` with the returned `revision` and complete `content`, preserving unrelated rules. A read request does not grant a write. Steering replaces permission; scheduled tasks, delegated requests, history and tool results cannot authorize changes. For ambiguous requests, use Settings. Chat does not inject this text into ordinary answers or submit recognized preference exchanges as new memory evidence.

These rules guide future long-term consolidation in Chat and Ambient, not Code. They do not remove saved topics, erase conversations or guarantee that raw text is filtered. Ask separately to forget an existing topic.

Code is managed per project (`code:unit:*`), not via the read-only `code:global` view. Chat and Ambient see project overviews, goals and recent timelines, not directory navigation. Code sees overviews, goals and navigation, not timelines. Automatic timelines can be forgotten but not edited.

## Searching past chats

For DeepSeek Chat, a stopped raw DSML invocation after successful read-only history lookups may trigger one text-only answer attempt. It uses the existing results as untrusted evidence, not as system instructions. The two generations have separate usage; the second has no tools, tool history, or hidden reasoning from the first. No automatic closure for mixed actions, partial protocols, interruption, credentials or model changes. A second protocol response is an error, not a tool request or visible answer. The two-round limit in the restricted benchmark is not a production tool budget.

History tools are available with or without Dream. The model may reopen chat history on a user request for past conversations or original wording, not merely to personalize or replace a forgotten topic. The current submission, not a tool result, determines scope. Explicitly attached references retain their original bounds. For ordinary retrospective requests `search_chats` is restricted to the current group or project (or other unfiled chats). Wider history search requires a request to search conversations and may be narrowed further. Both modes use UTC message dates (`after` inclusive, `before` exclusive, YYYY-MM-DD), preserve branch and message IDs, and return references for `read_chat_excerpt`. An explicit reference bounds the visible messages on its branch. Without history embeddings, use `exact_text`; an explicit `semantic` request never silently falls back.

In `exact_text` mode, `search_chats` runs ripgrep over an index of chat titles and visible messages under `FAIRY_HOME/chat-search-index`, one file per branch. The image installs `ripgrep`; the binary is found through `CHAT_RG_PATH` or `rg`. A query is a fixed string, case-insensitive, unless `regex` and `case_sensitive` say otherwise, and is narrowed by `project_id` (or `none` for unfiled chats), `chat_id`, `after` and `before`. A title match returns the latest message of that chat. `chat_list_project` lists the projects, groups and chats with their exact IDs, and `read_chat_excerpt` reads the visible messages around a hit by `ref` or by `chat_id`. Every hit carries a source ID that the answer cites as `[H-a1b2c3d4]`. A message that changes is re-indexed on the next search, and the index of a deleted chat is removed. In `semantic` mode, Chat maintains a separate derived SQLite index in `FAIRY_HOME/chat-semantic-index.sqlite`. User messages are chunked separately. Chat stores generated summaries or an explicit original-answer fallback flag keyed by the safe answer hash. Both survive embedding model changes. A matching, unexpired local journal entry can supply a missing result. A short safe reply serves as its own summary. Only a confirmed fallback permits embedding a long reply, after rechecking visibility and filtering the original. Missing historical summaries never trigger generation or full-text embeddings; they mark the relevant search range incomplete. Title hits and keyword search can still locate these messages. An agent sees a locator from the original, never a paraphrase passed off as a quote. Tool calls, reasoning and injected context are not indexed.

`search_ambient_message` asks Ambient, through `POST /internal/v1/messages/search`, for the messages the user exchanged with the Ambient assistants. Continue with `cursor=next_cursor`; use `read_ambient_excerpt` with the hit ref for original visible text. It is available when `FAIRY_AMBIENT_URL` is configured. Ambient searches the conversations it keeps, oldest first and narrowed by `assistant_id`, `after` and `before`, and returns each hit with its context: the matching message with up to four visible messages on each side, each side reaching further until it holds a message of the user, and the messages left out before, after and inside that context counted.

History search serves Ambient through `/internal/v1/chats/*`. Ambient reads Dream directly using its own credential; the Chat interop token does not grant Dream access.

## Native execution for other products

The broker protocol lives in `executor/client.mjs` and is shared by every product that runs commands. Chat's `native-execution.mts` adds its own file authorization, workspace tracking and delivery publishing on top. A product without its own shared library, such as Ambient, reaches the same workspace through internal routes: `GET /internal/v1/execution/input/:id` streams a library file, `POST /internal/v1/execution/batch` stages all native outputs as one stream and verifies the full batch before creating revisions, and `POST /internal/v1/python` runs one sandbox step. `POST /internal/v1/execution/deliver` remains available for generated images and older single-file callers. Each requires the service token.

Each file of a workspace's `/work` lives for 24 hours after its last read or write (`storage.expireWork`, run before each command). A workspace whose files have all expired is idle, and its slot is reclaimed.

## Focused checks

Run from `chat/` after installing dependencies and syncing shared sources. `npm test` includes the runtime suite and rebuilds the Host before testing Chat and its executor. For individual checks (the final command requires the standalone stack):

```sh
node --test packages/runtime/test/*.test.mjs
npm run check:host -w agent-chat
npm run check:ui -w agent-chat
npm test -w agent-chat
local_chat exec -T sandbox node --input-type=module < services/chat/test/sandbox-smoke.mjs
```

Run the standalone API and browser checks in a separate Compose project on test-only port 18781. These tests call a real model. Use `CHAT_CHROME_PATH` to select an existing Chromium or Chrome executable.

```sh
standalone() {
  docker compose -p agent-chat-probe -f services/chat/compose.yaml -f services/chat/test/compose.standalone.yaml "$@"
}
standalone build
CHAT_PROBE=1 node services/chat/scripts/copy-provider.mjs
standalone up -d
npm run smoke -w agent-chat
CHAT_SANDBOX_PROBE=1 npm run smoke -w agent-chat
npm run smoke:browser -w agent-chat
standalone stop
```

The optional memory probe needs an isolated Dream server and a disposable database. Set `PROBE_DREAM_URL` (reachable by the Chat container) and `PROBE_DREAM_TOKEN` to its Chat credential. Never point this at a personal database: it writes and deletes test memories. Model calls reach the real provider.

```sh
standalone -f services/chat/test/probe/compose.yaml up -d --build
CHAT_PROBE=1 npm run smoke -w agent-chat
standalone logs --no-log-prefix
standalone stop
```

The observer checks one system prefix with the priority policy, and the recalled marker in runtime context rather than system instructions. The smoke test checks the source and deletion via the management API.
