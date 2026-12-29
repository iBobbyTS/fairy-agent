# Shared Memory service

## Dream service

The service is a single-owner private backend. Set `MEMORY_SERVICE_TOKEN` for the existing API. Enable Dream with distinct random bearer tokens (`DREAM_CHAT_TOKEN`, `DREAM_AMBIENT_TOKEN`, `DREAM_CODE_TOKEN`, at least 24 characters each; omit unused roles). The Chat credential also authorizes owner management.

Set `MEMORY_MODEL_PROJECTION` to the read-only [Model Management projection](../../../model-management/README.md#read-only-projections). The interop override mounts it at `/run/fairy-models/models.json`. Each consolidation or long-answer extraction rereads the selected model and reasoning effort. Codex uses an unexpired access-only subscription credential and a fixed Responses URL. Only Model Management can refresh it. Missing or invalid projections never fall back to another provider; consolidation stays pending.

Without a projection, configure a compatible chat-completions endpoint through `DREAM_API_URL`, `DREAM_MODEL`, `DREAM_API_KEY` and optionally `DREAM_REASONING_EFFORT`. Without role credentials the Dream endpoints are unavailable.

Use HTTPS to the model (or loopback for an isolated fixture). For OpenCode Go an example endpoint is `https://opencode.ai/inference/go/v1/chat/completions` with `deepseek-v4.1-flash`. The model receives eligible text, including the bounded previous state in that scope; only configure a provider authorized to process that information.

Use `compose.interop.yaml` after the server image overlay to join the existing private `fairy-services` network as `fairy-memory:8782`. Restrict the ingress to `/v1/dream/` with HTTPS for remote clients, never expose `/admin/`, the legacy API or the internal listener to the internet. Clients use an origin in `FAIRY_DREAM_URL` and their own role token in `FAIRY_DREAM_TOKEN`. They require no model key.

Dream uses a separate SQLite file next to `MEMORY_DB_PATH` (suffix `.dreams`). Run one service and scheduler per file: wake notifications are local to the store instance. On first upgrade, Dream converts existing UTC day counters to their original cutoff timestamps. Older versions cannot interpret these new counters.

Daily processing starts at server-local midnight, including on 23- and 25-hour days. Inputs exactly at midnight belong to the new day. Both Compose files bind the Docker host’s `/etc/localtime` read-only; the file must exist. If the host replaces the file or retargets its symlink, recreate the container to pick up the new binding.

At startup and after writes or a forced refresh, the scheduler reads the next deadline from SQLite and runs overdue work immediately. While waiting it rechecks the local clock at least once a second to catch clock or visible time zone changes, without polling SQLite. With no pending work it waits indefinitely. A pass merges eligible units before parents and retries incomplete passes after five minutes. Other-Assistant projections are refreshed only when read on wake. A successful pass discards raw pending inputs; deletion here is logical, not secure erasure of backups or database pages. No legacy fact migration or history backfill. Manage Dreams in Chat settings.

Dream does not set an output token cap or retry truncated answers immediately. Only complete JSON is eligible. The provider can still stop generation. A provider socket timeout (240 seconds), evidence checks and prompt size controls are independent of output tokens.

Before upgrading, back up the Dream database and stop older writers. On first open this version adds nullable expiry, pending-receipt and event-disposition columns plus retirement watermarks. Old positional inserts are incompatible; restore the backup to roll back. Existing permanent blocks remain in force, and missing historical dispositions are not reconstructed. See [coverage, renewal and expiry](../../../platform-docs/docs/unified-dreams.md#写入覆盖与过期).

## Current state and relevance

See [the shared contract](../../../platform-docs/docs/dream-interface.md) and [state and retirement rules](../../../platform-docs/docs/unified-dreams.md). Current Dream databases add metadata columns in place on first open. Older items stay searchable; the service does not reread transcripts or import the independent legacy store. Upgrade Memory before sending the optional context query: older servers reject unknown fields.

For semantic retrieval, explicitly configure a trusted HTTPS `DREAM_EMBEDDING_URL`, `DREAM_EMBEDDING_KEY` and optional `DREAM_EMBEDDING_MODEL` (default `qwen3.7-text-embedding`, 256 dimensions). This is an opt-in external data path. Context requests send the eligible question and missing visible document texts. Day-end maintenance embeds active topics and text in all enabled Dream spaces. The unfiled inbox uses local per-turn and aggregate matches plus recent thread context, without additional consolidation query embeddings. It omits repeated topic and source-time fields from the selected prior items sent to the model; local revision checks still use full records. For a named Chat project or group with more than 24 prior records, consolidation can also embed up to ten distinct 800-code-point user excerpts from the current batch to retrieve related prior facts. No lookup keys, assistant turns, source links, or reasoning are included as separate inputs.

Only active document vectors are stored in the Dream SQLite database (256 little-endian floats each). Within a profile, identical topic/body documents share both a provider request and one physical vector; the fact and each projection retain independently revocable ownership. On first open the old per-fact vector table is migrated in a transaction, without re-embedding. Conflicting vector bytes for the same profile and digest abort the migration. The last owner releases its vector; freed pages can be reused, not necessarily returned to the OS. New Chat citations also record which side supplied the verified span; legacy and ambiguous spans have no speaker assignment. Neither quoted text nor speaker labels enter vector documents. Older positional source inserts are incompatible with the new column. Back up the database before upgrading; older writers expect a table instead of the new `fact_vectors` read view and require the pre-upgrade backup for rollback. Changing topic/text, muting or deleting invalidates the row transactionally. The embedding profile includes URL, model, dimensions and text format; another profile cannot reuse old vectors. Query vectors are not saved. Protect database backups as private data.

With complete embeddings, ranking combines lexical and trained similarity without a separate concept score. See [selection and estimated-token budgets](../../../platform-docs/docs/unified-dreams.md#按需装入的预算). Reads use a 2.1 s deadline including queueing; incomplete indexes or provider failure fall back to local terms and bilingual concepts. Failed embedding requests trigger a 30-second cooldown without retrying generation. A subsequent lookup or maintenance pass can fill gaps. No matching non-core items means no filler.

## Legacy store and local development

Memory runs on Python and SQLite. The standalone management page uses Svelte and TypeScript. The Python server serves the built assets on its configured admin origin (local Compose default: http://127.0.0.1:8782/).

Docker Compose builds the page as part of the image. Use `docker compose -f services/memory/compose.yaml up -d --build` from the repository root with `MEMORY_SERVICE_TOKEN` set. For local Python development, build the static assets with Node 24+ before opening the page or running the HTTP tests.

```sh
npm ci
npm run check -w agent-memory-ui
npm run build -w agent-memory-ui
(cd services/memory && python3 -m unittest discover -s tests)
```

`POST /v1/retrieve/chat` is an internal, bearer-authenticated endpoint. It expects `query`, `branch` (two UUIDs in `threadId/branchId` form), and the boolean `includeShared`. It searches enabled records with the `chat:<threadId>/<branchId>/` source prefix. With `includeShared` enabled it also searches records explicitly stored with the `chat-shared:` prefix in the same service scope.

`POST /v1/memories` uses `sourceRef` as an idempotency key within the caller's scope. Replaying a write returns the stored resource. If the administrator deleted that resource, replays return HTTP 410 across restarts. Give a genuinely new memory its own source reference. Retrieval matches whole non-Chinese words and Chinese text fragments, including mixed queries.

## Web color standard

The grayscale palette shared by Portal, Chat, and Memory follows the browser's light or dark preference. Both modes use the same roles in [the shared color tokens](../../packages/ui/colors.css).

| Role | Tokens |
| --- | --- |
| Page canvas and secondary areas | `--agent-page`, `--agent-surface` |
| Popovers and filled controls | `--agent-raised` |
| Subtle fills, hover and selection | `--agent-subtle`, `--agent-hover`, `--agent-selected` |
| Quiet separators, dividers and visible control boundaries | `--agent-border-soft`, `--agent-border`, `--agent-border-strong` |
| Text, metadata and placeholders | `--agent-text`, `--agent-text-muted` |
| Primary buttons and keyboard focus | `--agent-action`, `--agent-on-action`, `--agent-action-hover`, `--agent-focus` |
| Overlays and elevation | `--agent-scrim`, `--agent-shadow`, `--agent-shadow-soft` |

Use labels, icon shapes, underlines, or font weight to convey state. Keep normal text at 4.5:1 contrast or higher and essential control boundaries and focus indicators at 3:1 or higher against adjacent colors. Use color for data only when it distinguishes meaningful categories, such as multiple series in one chart. Preserve the colors of photos and user-provided visuals.

The Portal, Chat, and Memory builds read the shared tokens directly. If a page color changes, update the corresponding static browser theme metadata as well.
