# Fairy UI

`ConversationLayout.svelte`, `MessageInput.svelte`, `TimeText.svelte`, `time-format.ts`, `composer.css` and `sidebar.css` are shared with the independently built Chat frontend. This directory is the source. Chat keeps a source snapshot in its existing `packages/ui` workspace so NAS cross-builds and Worker builds need only their own checkout. When updating shared files, copy the shared files into Chat's workspace, update its exports if needed, and verify both builds. The current snapshot uses the existing private workspace package version.
