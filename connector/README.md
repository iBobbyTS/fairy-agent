# Fairy Connector

Fairy Connector manages connected accounts, synchronizes incoming events, and provides permissioned tools for Chat and Ambient.

Gmail and Outlook adapters follow the [email provider integration contract](docs/email-provider-integration.md). Use it when adding a provider or changing shared mail behavior.

Google Chat follows the [chat provider integration contract](docs/chat-provider-integration.md).

## Run locally or build for NAS

Run `npm test` on Node 24 or newer. The tests use local SQLite and a fixture for Microsoft Graph. The Dockerfile runs the service as the `node` user with a persistent `/data` volume. The service listens on port `8789` by default.

OAuth is optional per provider. For an installation without linked accounts, leave that provider’s client ID and secret empty, not `local-dev-unconfigured`. The service and account list can start; authorization for that provider returns an unavailable error. Before linking, supply the entire credential pair and registered production callback(s). Do not clear credentials for already connected accounts. The private service token and stable data encryption key remain mandatory.

| Environment setting | Value |
| --- | --- |
| `FAIRY_INTEROP_TOKEN` | At least 32 characters. Accept requests from the authenticated Portal gateway and trusted Fairy services via a private network. |
| `CONNECTOR_ENCRYPTION_KEY` | Base64-encoded 32-byte key. Generate it once with `openssl rand -base64 32`, keep it separate from the database, and retain it for recovery. |
| `OUTLOOK_CLIENT_ID`, `OUTLOOK_CLIENT_SECRET` | Microsoft Entra confidential web application credentials. A registration supporting organizational and personal Microsoft accounts can accept both when tenant policy permits. |
| `OUTLOOK_REDIRECT_URI` | Exact Web redirect URI registered in Entra, for example `https://fairy.example/api/connectors/outlook/callback`. The Gateway forwards this route to Connector. |
| `OUTLOOK_TENANT` | Defaults to `common`. Set to `organizations`, `consumers`, or an Entra tenant identifier to narrow sign-in. |
| `CONNECTOR_HOST`, `CONNECTOR_PORT`, `CONNECTOR_DB_PATH` | Bind address, listen port, and path to the SQLite database. The Docker image binds to the private container interface and stores data in `/data`. |

Register delegated Microsoft Graph permissions `User.Read`, `Mail.ReadWrite`, `Mail.Send`, and `Calendars.Read`. OAuth also requests `offline_access` so the connector can refresh credentials while the Portal is closed. Outlook requires `Mail.ReadWrite` to store drafts. Fairy applies separate per-account permissions for reading mail, replying to mail, reading the calendar, and creating or editing appointments. Mail and calendar reading are enabled by default. Replying and calendar editing are disabled by default. Enabling calendar editing requests the delegated `Calendars.ReadWrite` scope from Microsoft if needed.

Keep `/internal/v1/*` on the private service network. The Gateway should remove any authorization supplied by the browser and use its own service credential after verifying the owner. It must preserve the OAuth callback query and same-origin redirect. On revocation at Microsoft, the account enters `reauthorize` when a refresh is rejected. Disconnecting in Fairy removes local credentials and synchronization data. Revocation of Microsoft's consent remains available in Microsoft account settings.

## Outlook sources and actions

Each account provides `<accountId>:mail` and `<accountId>:calendar`. Inbox sync follows Microsoft Graph delta pagination and keeps received timestamp, subject, sender and preview as event data. During initial sync, messages received before connection are excluded. Each Ambient rule uses its own activation time and cursor to exclude already-received mail. Historical message search and reading are available on demand.

Calendar sync follows the primary calendar. On connection and when renewing its bounded window, it starts with the previous 30 days and the next 400 days. Calendar writing is limited to creating personal appointments and editing existing personal, non-recurring appointments. The connector does not send meeting invitations or delete calendar events. A delta removal means a previously tracked event left the calendar view. For moved or canceled events Graph can report a change or a removal.

The service honors Microsoft rate-limit hints and reinitializes expired delta state.

`POST /internal/v1/actions` accepts `sourceId`, `action`, and a structured `input` object. Calendar reads use `input.start` and `input.end` as optional ISO dates.

Calendar writes require a unique `requestId`. `create_calendar_event` requires `input.subject`, `input.start` and `input.end`. `update_calendar_event` requires the exact event ID as `resourceId` and at least one changed field, for example `input: {"subject":"Focus"}`. Supply times in ISO 8601 with a UTC offset or `Z`. Connector checks the live appointment and uses its unchanged endpoint to validate a one-sided time edit, but sends only changed fields in the Graph PATCH. Chat confirms each write; Ambient needs explicit authorization in the task.

Ambient auto-reply requires the matching `eventId` from the mail trigger. Outlook determines the recipients using its native reply operation. See the email provider integration contract for the shared mail tools and write behavior.

## Sync settings and event delivery

`GET /api/connectors/accounts` and `PATCH /api/connectors/accounts/{id}` use integer minutes (1–1440). `pollIntervalMinutes` controls Outlook mail, Gmail or Google Chat and defaults to **1** on new accounts. Outlook also has `calendarPollIntervalMinutes`, default **5**. A partial update leaves other intervals alone. Startup creates the current schema for new databases. It does not alter existing columns or copy polling settings between sources.

Accounts and action sources identify their `provider` explicitly. Account responses separate Ambient `permissions` from `chatPermissions`. To change a permission, send `consumer` (`ambient` or `chat`) with `permissions`, for example `{"consumer":"ambient","permissions":{"mailSend":true}}`. OAuth requests to enable a write permission also require `consumer`. The `allowAutoReply` flag on a mail source reflects the selected consumer’s effective send permission.

Outlook and Google each schedule the earliest `next_poll` among connected sources that Ambient may read. With none, there is no polling timer. Startup, authorization, permission or interval changes, disconnection and completed polls recompute the deadline. Continuation pages can run immediately; sustained chains are paced and failures retry no sooner than the source interval or a longer provider retry hint. Credential state, provider checkpoints and event cursors survive restarts.

Use the private service token (not the Chat token) for `GET /internal/v1/events?after=N&wait=25`. `wait` is optional, in whole seconds from 0 to 25. Omitting it or using 0 returns immediately. The response remains `{ events, cursor }`: up to 50 rows are scanned, with unreadable events filtered out. Always use the returned cursor, even for an empty filtered page. A page that advances the cursor returns immediately. Otherwise the request waits for a committed event or timeout. Set the client timeout above the requested wait.

Run one Connector writer per database: a committed insert wakes all eligible requests in that process. A timeout without changes returns an empty page and the same cursor. A disconnected reader can resume from its last processed cursor and deduplicate by stable event ID. `GET /internal/v1/events/head` remains available for a new subscription.

## Gmail and Google Chat

Enable Gmail API and Google Chat API in a Google Cloud project. For a Fairy deployment that accepts both personal Gmail and Google Workspace accounts, set the consent audience to External. Organizations can restrict app access. Create a Web OAuth client with exact Portal redirect URIs for both providers. Store these server-side settings alongside the existing Connector secrets.

| Variable | Value |
| --- | --- |
| `GOOGLE_CLIENT_ID` | Shared Google Web OAuth client ID |
| `GOOGLE_CLIENT_SECRET` | Google Web OAuth client secret |
| `GMAIL_REDIRECT_URI` | Portal URL ending in `/api/connectors/gmail/callback` |
| `GOOGLE_CHAT_REDIRECT_URI` | Portal URL ending in `/api/connectors/google-chat/callback` |

For local browser binding, register both exact callback URLs under the local Portal origin, for example `http://localhost:8780`. Google External Testing refresh tokens for these scopes are typically valid for seven days. Each account and provider has its own encrypted offline authorization. Outlook remains available independently of Google configuration.

Gmail starts with read-only consent. Draft creation and automatic replies are separate account controls and request Google compose permission on first use. A reply, a reply to all or a forward of a mail event targets only the triggering inbox message, sent at once or saved as a draft, and requires the account setting and explicit authorization in the Ambient task. Google Chat uses read-only spaces and messages scopes. Its poller tracks paginated time windows per space, with SQLite checkpoints and deduplicated new-message events. Gmail uses mailbox history checkpoints with an inbox recovery scan. Binding emits new events from the connection time onward.

The Connector catalog groups Outlook under Microsoft and Gmail and Google Chat under Google. Microsoft requests the existing mail and calendar scopes together through the Outlook OAuth callback. Google requests Gmail read access and Google Chat read access together through `GMAIL_REDIRECT_URI`. Google can grant a subset. Users can grant a missing service from the account's Services list, and Fairy checks that the OAuth account is the same Google identity. Gmail compose and Outlook calendar editing still require explicit opt-in.

The account permission table stores separate Chat and Ambient settings. Existing flags apply to Ambient; Chat starts with all operations disabled. Set the same dedicated `FAIRY_CHAT_CONNECTOR_TOKEN` (at least 32 characters) on Chat and Connector to enable Chat access. Use a different value from `FAIRY_INTEROP_TOKEN`. Chat can access only its own source and action endpoints. Ambient keeps its existing triggers and event-bound automatic reply checks. Chat sends directly when a user asks and the account has Send email enabled. Create email drafts permits saving and editing drafts only. Ambient can create and edit drafts, while its send permission is limited to explicitly configured replies to the triggering message.

### Read mail from Chat and Ambient

Each client's existing `mailRead` flag covers recent messages, filtered search, batch body reads (up to four messages), threads, and attachments. Use the returned `next_cursor` with the same action, account, and filters. Cursors expire after 30 minutes or on Connector restart. Outlook search results are limited by Microsoft Graph. Large bodies return `nextBodyOffset` for continuing a single message.

Text attachments can be read directly. PDF, DOCX, XLSX and PPTX attachments up to 4 MiB use the existing isolated Chat document service. Connector uses only its Unix socket via `CONNECTOR_DOCUMENT_SOCKET`; it does not mount Chat data or hold VMM credentials. In NAS Compose, bring up the Chat document service first, including its VMM overlay as applicable. The Connector mounts `agent-chat_document-socket` read-only by default. Set `CONNECTOR_DOCUMENT_SOCKET_VOLUME` if Chat runs under a different Compose project name. Files are read on demand and are not copied to the Chat file library. For other file types or larger files, use the original message in the mail client.
