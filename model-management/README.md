# Fairy Model Management

Fairy Model Management (MM) is the only service that stores deployment credentials, refreshes Codex OAuth and publishes model and search settings. Chat, Ambient and Memory read separate private volumes and call providers directly. The Model panel controls access and search order, never keys or sign-in.

## Run and test

Use Node `^24.22.3 || >=26.13.1`. The Node service runs directly from `src/main.mjs`. The tests start an isolated Fairy service with synthetic keys and a fixture for upstream discovery. They do not need a live account.

```sh
npm ci
npm ci --prefix web
npm run check --prefix web
npm run build --prefix web
npm test
```

Optional browser regression after building: run `node test/panel-browser.mjs` with `PLAYWRIGHT_MODULE` set to an absolute path to an existing Playwright ES module and, if using an installed Chrome, `PLAYWRIGHT_CHANNEL=chrome`. It mounts the actual panel with intercepted, synthetic settings responses, checks the PATCH bodies and exercises Codex selection, effort-only edits, model switching, search order, stale edits and retry without contacting a deployment.

Run `npm start` with private, writable directories. For local use, bind to `127.0.0.1`. The deployment supplies settings via a root-only `.env`; to rotate a key, replace it there and reapply the deployment. Blank or omitted keys do **not** erase saved credentials. Never put credentials in a release archive, panel request or log.

| Variable | Meaning |
| --- | --- |
| `FAIRY_HOME` | Required private directory, `/data` in Docker. Contains `.credentials.yaml`, `.openai-codex-auth.json`, `model-assignments.json` and `search-provider-state.json`. |
| `MODEL_ADMIN_TOKEN` | Required Gateway bearer, 32–512 printable non-space ASCII characters. |
| `MODEL_SERVICE_TOKEN` | Optional separate Chat/Ambient bearer with the same constraints. Without it global failure reporting returns 503. |
| `OPENCODE_GO_API_KEY`, `DEEPSEEK_API_KEY` | Nonempty values overwrite the same-named API key references on startup. |
| `MODEL_DEFAULT_PROVIDER`, `MODEL_DEFAULT_MODEL` | Initial Chat provider and preferred upstream model. Defaults to OpenCode Go and `deepseek-v4.1-flash` (`deepseek-flash` for `deepseek-official`). Ambient starts empty. |
| `MODEL_DEFAULT_MEMORY_MODEL` | Initial Memory catalogue ID. Unset defaults to `openai-codex:gpt-6.3-astra`. An explicitly empty value disables it. A qualified ID must match exactly; an unmatched ID selects nothing. For migration, a bare `DREAM_MODEL` can also resolve to a unique compatible completions model, never to a subscription. Saved choices, including empty, always win. |
| `MODEL_SEED_MEMORY_FROM_CHAT` | `1` seeds a new configuration from the exact compatible initial Chat default instead of Codex, only when `MODEL_DEFAULT_MEMORY_MODEL` is unset. This does not populate legacy assignment files. |
| `MODEL_CHAT_OUTPUT_DIR`, `MODEL_AMBIENT_OUTPUT_DIR`, `MODEL_MEMORY_OUTPUT_DIR` | Three distinct directories; defaults `/projections/chat`, `/projections/ambient`, `/projections/memory`. |
| `MODEL_BIND`, `MODEL_PORT` | HTTP listener, defaults `0.0.0.0:8782`. |
| `MODEL_CATALOG_RETRY_MS`, `MODEL_PANEL` | Initial publication/catalogue retry delay (30000 ms, doubled on further failures to at most five minutes) and optional panel path (default `web/dist/panel.js`). |

## Private data and Codex CLI

Reuse the existing private volume as `FAIRY_HOME`; do not run two managers against one volume. The service reads the version-1 `refs` map in `.credentials.yaml`, preserving unrelated records when rotating keys. Only nonblank environment values change the saved keys. Credential files must be regular, owner-only files (mode `0600`). Back up the volume before upgrades. Old profile directories are neither loaded nor removed.

On a workstation with `FAIRY_HOME` set, use `node src/codex-cli.mjs login` to open the default browser (`open` on macOS, `xdg-open` on Linux) and complete the localhost:1455 callback. `status --json` checks the local credential lifetime only (0 signed in, 1 signed out, 2 read failure). `refresh` exchanges a rotating token under the same lock as automatic refresh. `import` reads a complete, unexpired version-1 private OAuth document from stdin; `logout` removes the local credential. These commands never print credentials or authorization URLs. Use the deployment helper below rather than sharing a refresh token between installations.

## HTTP contracts

Use `Authorization: Bearer <token>` and `Content-Type: application/json` for writes. Settings never include provider secrets.

| Method and route | Authorization | Contract |
| --- | --- | --- |
| `GET /health` | None | 503 before publication or while saved configuration is not applied. |
| `GET /v1/settings` | Admin | `{catalog, providers:[{id,name}], assignments:{chat,ambient,memory}, assignmentRevision, searchProviders:{order,items:[{id,name,available,unavailableUntil}]}, applied}`. Providers are read-only. |
| `PATCH /v1/settings` | Admin | Returns the same shape as GET. Send `{assignments}` with optional `assignmentRevision` and/or `searchProviders:{order}`, only `{searchProviders:{order}}`, or only `{retryPublish:true}`. |
| `POST /v1/search-providers/unavailable` | Service | `{provider:"codex" or "deepseek",until:epoch_ms}`. Returns `{search}` after persisting the latest deadline and republishing. Missing/invalid bearer: 401. No service token configured: 503. |
| `POST /v1/providers` | Removed | 404. Provision credentials at deployment. |
| `GET, HEAD /panel.js` | Admin | Standalone Model settings bundle exporting `mountModelSettings`. |

### Saving settings

Each assignment is `{models:[id,...],defaultModel:id|null}`; nonempty selections require a selected default. Chat needs an available model when the catalogue is nonempty. A request containing `assignments` always goes through assignment validation, even when it also changes search. Send the opaque `assignmentRevision` from GET with assignment edits; an intervening assignment change returns 409 without saving either change. Legacy full PATCH requests without a revision remain unconditional. Omitting `searchProviders` preserves the latest order.

Dream and chat summaries use the Memory default. In Model access, check the desired model under Memory, choose its default and select Dream reasoning effort. The catalogue marks `memorySupported` for signed-in Codex models and compatible chat-completions routes with a valid positive integer `contextWindow` from the resolved model. Optional `assignments.memory.reasoningEffort` must match an `efforts[].id` of that default, not just another selected model. `memoryDefaultEffort` prefers `high`, then an available model default. No effort selector appears for models without selectable efforts. Changing the default resets the effort; clearing all Memory models disables the assignment.

For a search-only edit omit `assignments` entirely. The service preserves the latest saved assignments, even when a selected Memory model cannot currently be enumerated. If there is **no assignment file yet**, the first save requires a healthy catalogue and validates and saves the automatic defaults alongside the order so older servers can still read the file. An incomplete catalogue returns 400 without creating the file. Search-only edits to an existing legacy file do not materialize its missing Memory field. A publication retry uses the latest saved settings, not the panel snapshot.

### Search and authorization

One global order defaults to `["codex","deepseek"]`. It is an explicit selection: `["deepseek"]` never falls back to Codex and `[]` disables search. Duplicates collapse to the first occurrence. `items` lists only configured providers; the panel keeps absent IDs in their slots when reordering and offers configured providers outside the order separately for explicit addition.

Codex Search requires a signed-in, unexpired credential without a reauthorization requirement. DeepSeek Search requires the official key, regardless of inference assignments. `available` describes credentials; `unavailableUntil` is a separate cooldown, in milliseconds since the Unix epoch, or `null`.

Consumers choose the first available provider outside cooldown each turn. After a failed provider request they can switch on the next step, report the one-hour deadline, and merge local failures after an MM outage. Zero results are not failures. Expired marks are ignored on read/publication; consumers resume directly at expiry without probing. No available provider means no search or fetch tools.

MM checks local OAuth status at startup and when the private credential file changes, and schedules the next check from the earliest of the credential expiry, the 20-minute refresh window, the five-minute usage probe and a bounded failure retry. It refreshes below 20 minutes remaining, checks usage for reauthorization on a new access token and at most every five minutes otherwise, and republishes on changes. Refresh, read and probe failures back off from 15 seconds up to the normal cadence; transport failures never revoke a still-valid credential. A local check every minute catches changes missed by file notifications. No consumer can refresh; if MM stops, the last published files remain usable until their credentials expire.

## Read-only projections

Mount only the corresponding volume in each consumer, read-only. MM publishes via atomic rename as UID 1000. Chat and Ambient use `0600` files in `0700` directories. The Memory directory is `1000:10001` with mode `2750` so new `0640` files inherit the Memory runtime’s GID 10001. Revisions and catalogue IDs are opaque.

| Volume | Contents |
| --- | --- |
| `fairy-models_chat` | `models.json` and, while authorized, `codex-auth.json` for Chat. |
| `fairy-models_ambient` | Same format for Ambient, with its own inference assignments. |
| `fairy-models_memory` | Only `models.json`, atomically replaced. `model` is the upstream ID. An empty or unavailable assignment publishes `{revision:"",url:"",model:"",apiKey:""}`. |

Chat and Ambient `models.json` contain `{revision,catalog:{defaultModel,models},providers,search}`. An empty catalogue has default `""`. Model entries include `contextWindow`, `inputModalities`, `efforts` and `defaultEffort`. Each provider record may contain `profile`, `credentialRef` and `apiKey`. The official DeepSeek key is always included when configured, even without an assigned DeepSeek model. Selected `openai-codex` has an empty record. The separate `codex-auth.json` is an external-refresh document `{version:1,credential:{type:"oauth",access,expires,accountId}}`, never a refresh or ID token. Both applications receive it for search and image generation even without assigned Codex models. Loss of authorization removes that file and Codex models.

`search` is `{order,providers:{codex,deepseek},cooldownMs:3600000}`. Each search provider contains only `{available,unavailableUntil}`.

For `openai-codex`, Memory receives `{revision,provider:"openai-codex",model,contextWindow,reasoningEffort,credential:{type:"oauth",access,expires,accountId}}`. Only the current, unexpired subscription is published. Token rotation changes the revision; sign-out or reauthorization clears the projection. There is no separate auth file, refresh token or API key. A missing subscription never selects a namesake from another provider.

Otherwise Memory receives `{revision,url,modelId,model,contextWindow,apiKey,reasoningEffort?}` without OAuth credentials. The resolved pi-ai `openai-completions` route uses the configured `baseURL` or the model catalogue `baseUrl`, trimmed of trailing slashes, plus `/chat/completions`. For the configured OpenCode Go models this is `https://opencode.ai/inference/go/openai/v1/chat/completions`. DeepSeek Official uses its OpenAI-compatible `https://api.deepseek.com/v1/chat/completions`, not the Anthropic Messages route.

Memory uses 80% of `contextWindow` as the input budget. Publish this projection before upgrading Memory. The completions `modelId` is the catalogue identity, not the upstream name. An old projection without a window cannot be used offline.

An enumeration failure retains previously published selected models while other providers continue to update. A reachable provider removing a model removes it from the projection. Pending writes and enumeration failures retry automatically with bounded exponential backoff and stop once a complete publication succeeds. When publication fails after settings were saved, `applied` is false until the files catch up.

## Deployment

Follow the [NAS instructions](deploy/README.md) to build and apply a verified Linux amd64 release. Run `deploy/release.sh codex-login SSH_HOST` on the operator machine. It skips an existing signed-in session; append `--force` to reauthorize. Complete browser OAuth locally (localhost:1455); the script validates the temporary login, transfers the document over SSH stdin to the running MM container, verifies `status --json` there, and removes the temporary private home. Do not redirect OAuth credentials or URLs into logs.

Only the authenticated Gateway should expose settings. The private `fairy-models` network carries internal traffic; the default bridge provides API egress. Compose publishes no host port.
