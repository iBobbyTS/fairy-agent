# Fairy Chat

Chat owns conversation APIs, the embedded browser client, scheduled tasks, memory and workspace resources. It runs on DeepSeek Harness and preserves the `agent-chat` Compose project and its persistent volume on the NAS.

- [Local development, APIs and product behavior](services/chat/README.md)
- [Build, upload, deploy and roll back on the NAS](services/chat/executor/deploy/README.md)
- [Shared DSH base image](packages/dsh-runtime/README.md)

Run `npm ci`, `npm run check`, `npm run build` and `npm test` from this checkout with Node 24 or later. The workspace lock includes versioned copies of the Portal navigation contract and UI theme under `packages/`. Updates to those copies follow the matching release in [web-frontend](https://github.com/fairy-agent-system/web-frontend).

### Connected accounts

In the Chat interop overlay, set `FAIRY_CONNECTOR_URL` and a dedicated `FAIRY_CHAT_CONNECTOR_TOKEN` shared with Connector. Enable the desired operations per account in the Chat column in Fairy. Interactive chats can search and read Gmail or Outlook mail, create and edit drafts, send new mail, replies, reply-all, forwards and saved drafts directly when requested, read and edit personal Outlook appointments, and read Google Chat. Read email, Create email drafts, and Send email are separate account permissions. Scheduled and Ambient-delegated Chat runs do not load these tools.
