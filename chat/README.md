# Fairy Chat

Chat owns conversation APIs, the embedded browser client, scheduled tasks, memory and workspace resources. Its Node entry point creates a Fairy runtime in the Chat process. The NAS Compose project is `agent-chat`. Use the current schema or an empty store; the host does not convert existing data.

- [Local development, APIs and product behavior](services/chat/README.md)
- [Build, upload, deploy and roll back on the NAS](services/chat/executor/deploy/README.md)
- [Fairy runtime](packages/runtime/index.mjs) — ESM source shared with Ambient. The [Chat manifest](package.json) and lockfile supply `@earendil-works/pi-ai` and `ajv`; no separate runtime build is needed.

From `chat/`, run `npm ci`, `npm run check`, `npm run build` and `npm test`. The root [workspace](../README.md) owns shared source; `node ../tools/shared.mjs sync chat` prepares the isolated Docker context.

### Code delegation

Set both `FAIRY_CODE_URL` and `FAIRY_CODE_TOKEN` for Code handoffs. The shared service credential cannot authorize Code requests.

### Connected accounts

In the Chat interop overlay, set `FAIRY_CONNECTOR_URL` and a dedicated `FAIRY_CHAT_CONNECTOR_TOKEN` shared with Connector. Enable the desired operations per account in the Chat column in Fairy. Interactive chats can search and read Gmail or Outlook mail, create and edit drafts, send new mail, replies, reply-all, forwards and saved drafts directly when requested, read and edit personal Outlook appointments, and read Google Chat. Read email, Create email drafts, and Send email are separate account permissions. Scheduled Chat runs use the configured account permissions without an interactive confirmation. Ambient-delegated Chat runs do not load these tools.
