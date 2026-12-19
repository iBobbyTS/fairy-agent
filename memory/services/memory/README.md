# Shared Memory service

## Dream service

The service is a single-owner private backend. Set `MEMORY_SERVICE_TOKEN` for the existing API. Enable Dream with distinct random bearer tokens (`DREAM_CHAT_TOKEN`, `DREAM_AMBIENT_TOKEN`, `DREAM_CODE_TOKEN`, at least 24 characters each; omit unused roles). The Chat credential also authorizes owner management.

Configure models through Model Management when available: set `MEMORY_MODEL_PROJECTION` to the read-only projection JSON file with string fields `revision`, `url`, `model` and `apiKey`. The service rereads and validates it before each Dream pass, so key rotation and model changes apply without restarting. A missing, unreadable or invalid file (including missing or empty fields) makes the model unavailable for that pass and follows the normal retry path; it never logs the key. The `compose.interop.yaml` override mounts the externally managed read-only `fairy-models_memory` volume at `/run/fairy-models` and sets `MEMORY_MODEL_PROJECTION=/run/fairy-models/models.json`.

Without a projection, the service falls back to `DREAM_API_URL` (the complete OpenAI-compatible chat completions URL), `DREAM_MODEL` and `DREAM_API_KEY` for the selected provider. Do not put credentials in browser code. The same URL requirements apply to both sources. Without role credentials the Dream endpoints are unavailable.

Use HTTPS to the model (or loopback for an isolated fixture). For OpenCode Go an example endpoint is `https://opencode.ai/inference/go/v1/chat/completions` with `deepseek-v4.1-flash`. The model receives eligible text, including the previous summary in that scope; only configure a provider authorized to process that information.

Use `compose.interop.yaml` after the server image overlay to join the existing private `fairy-services` network as `fairy-memory:8782`. Restrict the ingress to `/v1/dream/` with HTTPS for remote clients, never expose `/admin/`, the legacy API or the internal listener to the internet. Clients use an origin in `FAIRY_DREAM_URL` and their own role token in `FAIRY_DREAM_TOKEN`. They require no model key.

Dream uses a separate SQLite file next to `MEMORY_DB_PATH` (suffix `.dreams`). Run one service and scheduler per file: wake notifications are local to the store instance. At startup and after writes or a forced refresh, the scheduler reads the next deadline from SQLite. With no pending work it waits indefinitely. A pass checks closed UTC days, merges eligible units before parents, and retries incomplete passes after five minutes. Other-Assistant projections are refreshed only when read on wake. A successful pass discards raw pending inputs; deletion here is logical, not secure erasure of backups or database pages. No legacy fact migration or history backfill. Manage Dreams in Chat settings.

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
