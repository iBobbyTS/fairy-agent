# Dream service

The service is a single-owner private backend. Set at least one of `DREAM_CHAT_TOKEN`, `DREAM_AMBIENT_TOKEN` and `DREAM_CODE_TOKEN`. Use distinct random bearer tokens of at least 24 characters each; omit unused roles. Startup fails if no role is configured. Only Chat has cross-space topic management access. Chat and Ambient share a separate, revision-checked consolidation preference via `POST /v1/dream/preferences`. Code cannot read or write it.

`GET /health` is an unauthenticated liveness check returning `{"ok":true}`. It does not contact the model. All Dream operations use authenticated JSON `POST` requests under `/v1/dream/`. Management lists return the full matching set of topics without pagination. See the [HTTP contract](../../../platform-docs/docs/dream-interface.md).

## Configuration

Set `MEMORY_MODEL_PROJECTION` to the read-only [Model Management projection](../../../model-management/README.md#read-only-projections). The interop override mounts it at `/run/fairy-models/models.json`. Each consolidation or long-answer extraction rereads the selected model and reasoning effort. Codex uses an unexpired access-only subscription credential and a fixed Responses URL. Only Model Management can refresh it. Missing or invalid projections never fall back to another provider; consolidation stays pending.

Without a projection, configure a compatible chat-completions endpoint through `DREAM_API_URL`, `DREAM_MODEL`, `DREAM_API_KEY` and optionally `DREAM_REASONING_EFFORT`.

Use HTTPS to the model (or loopback for an isolated fixture). For OpenCode Go an example endpoint is `https://opencode.ai/inference/go/v1/chat/completions` with `deepseek-v4.1-flash`. The model receives eligible text, including the bounded previous state in that scope; only configure a provider authorized to process that information.

The Python entry point (`python3 -m memory` from this directory) defaults to `127.0.0.1:8782`. Both local and NAS Compose publish this port on loopback only. Layer `compose.interop.yaml` over the base or NAS configuration to join the existing private `fairy-services` network as `fairy-memory:8782`. Restrict remote ingress to `/v1/dream/` over HTTPS. Clients use an origin in `FAIRY_DREAM_URL` and their own role token in `FAIRY_DREAM_TOKEN`. They require no model key.

## Storage and scheduling

`DREAM_DB_PATH` is the SQLite file itself: `/data/dream.sqlite3` in the image, `data/dream.sqlite3` by default outside it. Start with a fresh database. No old store, outbox or transcript is imported. Stop old writers first and coordinate the service, clients and settings UI at cutover. The offline `memory/migrate.py` tool is not included in the service image. See [user controls and cutover](../../../platform-docs/docs/unified-dreams.md#用户控制与切换) for the procedure. Run only one service and scheduler per database; wake notifications are local to the store. The 14-day recent Chat window and source transcripts are independent of this file.

Daily processing starts at server-local midnight, including on 23- and 25-hour days. Inputs exactly at midnight belong to the new day. Both Compose files bind the Docker host’s `/etc/localtime` read-only; the file must exist. If the host replaces the file or retargets its symlink, recreate the container to pick up the new binding.

At startup and after writes or a forced refresh, the scheduler reads the next deadline from SQLite and runs overdue work immediately. While waiting it rechecks the local clock at least once a second to catch clock or visible time zone changes, without polling SQLite. With no pending work it waits indefinitely. A pass merges eligible units before parents and retries incomplete passes after five minutes. Other-Assistant projections are refreshed only when read on wake. A successful pass discards raw pending inputs; deletion here is logical, not secure erasure of backups or database pages.

Dream does not set an output token cap or retry truncated answers immediately. Only complete JSON is eligible. The provider can still stop generation. A provider socket timeout (240 seconds), evidence checks and prompt size controls are independent of output tokens.

## Current state and relevance

See [notebook semantics](../../../platform-docs/docs/unified-dreams.md). Daily synthesis receives the entire unmuted notebook and up to 32 new events per batch. It rewrites only affected articles. Each notebook allows 10 titles and 6,000 Unicode code points of text, including muted articles. Individual articles are limited to 1,200 code points. An over-limit proposal must be corrected before acknowledging the batch. Topic selection is local; Dream has no embedding credentials, vector index, or historical Q&A archive. Chat history search remains separate. Edited and generated topics use the same storage, recall and revision rules. A shared preference is the first data field on Chat and Ambient consolidation requests only, not a topic or an authorization. Older in-flight results cannot commit after the preference changes. Do not rely on it to redact raw messages or remove existing records.

Code stores shared overview and goals, internal navigation and a public timeline per project. A read-time projection replaces the stored Code global rollup. Each local Monday, the last daily batch also summarizes the completed Monday–Sunday week. With no pending input, a nonempty week gets one weekly-only request; sealed weeks are never fed back. Midnight maintenance otherwise expires old weeks locally and keeps the three most recent closed dates in detail, including dates already summarized. See [calendar boundaries and visibility](../../../platform-docs/docs/unified-dreams.md#code同一项目的两种读法). Owners can edit shared/internal articles and mute or remove any article, but not directly rewrite the timeline.
