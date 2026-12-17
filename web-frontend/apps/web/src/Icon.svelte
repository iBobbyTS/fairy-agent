<script lang="ts">
  const paths = {
    artifacts: '<rect x="4" y="6" width="16" height="14" rx="2"/><path d="M4 10h16M9 4h6M9 15h6"/>',
    'artifact-document': '<path d="M9 3H6a2 2 0 0 0-2 2v14a2 2 0 0 0 2 2h12a2 2 0 0 0 2-2V9l-6-6H9z"/><path d="M14 3v6h6M8 13h8m-8 4h8"/>',
    'artifact-file': '<path d="M6 3h8l6 6v10a2 2 0 0 1-2 2H6a2 2 0 0 1-2-2V5a2 2 0 0 1 2-2zM14 3v6h6"/>',
    attachment: '<path d="m9 13.5 6.4-6.4a2.2 2.2 0 0 1 3.1 3.1l-7.7 7.7a4 4 0 0 1-5.7-5.7l7.6-7.6"/>',
    mail: '<rect x="3" y="5.5" width="18" height="13" rx="2"/><path d="m3.5 7 8.5 6 8.5-6"/>',
    close: '<path d="m6 6 12 12M18 6 6 18"/>',
    'close-all': '<path d="M9 3h10a2 2 0 0 1 2 2v10"/><rect x="3" y="9" width="12" height="12" rx="2"/><path d="m6 12 6 6m0-6-6 6"/>',
    download: '<path d="M12 3v12m-4-4 4 4 4-4M5 17v3h14v-3"/>',
    upload: '<path d="M12 15V3m-4 4 4-4 4 4M5 17v3h14v-3"/>',
    search: '<circle cx="10.5" cy="10.5" r="5.5"/><path d="m14.5 14.5 4 4"/>',
    settings: '<circle cx="12" cy="12" r="3"/><path d="m10 3-.6 2.4-1.8 1.1-2.4-.7-2 3.4L5 11v2l-1.8 1.8 2 3.4 2.4-.7 1.8 1.1.6 2.4h4l.6-2.4 1.8-1.1 2.4.7 2-3.4L19 13v-2l1.8-1.8-2-3.4-2.4.7-1.8-1.1L14 3z"/>',
    chat: '<path d="M21 11.6a8.4 8.4 0 0 1-8.6 8.4 9.2 9.2 0 0 1-3.6-.7L3.4 21l1.7-5.1a8.3 8.3 0 0 1-1-4A8.4 8.4 0 0 1 12.6 3a8.4 8.4 0 0 1 8.4 8.6Z"/>',
    code: '<path d="m9 7.5-4.5 4.5L9 16.5m6-9 4.5 4.5-4.5 4.5"/>',
    ambient: '<circle cx="12" cy="12" r="2.1"/><path d="M12 6.2a5.8 5.8 0 0 1 5.8 5.8M12 2.6A9.4 9.4 0 0 1 21.4 12M12 17.8A5.8 5.8 0 0 1 6.2 12M12 21.4A9.4 9.4 0 0 1 2.6 12"/>',
    'port-forward': '<path d="M4 7h12m-4-4 4 4-4 4M20 17H8m4-4-4 4 4 4"/>',
    menu: '<path d="M4 8h16M4 16h11"/>',
    sidebar: '<rect x="3" y="4.5" width="18" height="15" rx="2"/><path d="M9 4.5v15"/>',
    more: '<circle cx="5" cy="12" r="1"/><circle cx="12" cy="12" r="1"/><circle cx="19" cy="12" r="1"/>',
    add: '<path d="M12 5v14M5 12h14"/>',
    send: '<path d="M12 19V5m-6 6 6-6 6 6"/>',
    new: '<path d="M12 4H6a2 2 0 0 0-2 2v12a2 2 0 0 0 2 2h12a2 2 0 0 0 2-2v-6 M11 13l1-4 6-6 3 3-6 6z"/>',
    device: '<rect x="3" y="4.5" width="18" height="12" rx="2"/><path d="M8 20h8m-4-3.5V20"/>',
    model: '<path d="M4 7h16M4 17h16"/><circle cx="9" cy="7" r="2.5" fill="var(--agent-raised)"/><circle cx="15" cy="17" r="2.5" fill="var(--agent-raised)"/>',
    personalization: '<path d="m4 20 4.5-1 11-11-3.5-3.5-11 11L4 20Zm9.5-13.5L17 10"/>',
    memory: '<path d="M6 4h12v16l-6-4-6 4z"/>',
    tasks: '<circle cx="12" cy="12" r="8.5"/><path d="M12 7.5V12l3 2"/>',
    notifications: '<path d="M6 10a6 6 0 1 1 12 0v4l2 3H4l2-3v-4Zm4 10h4"/>',
    connectors: '<path d="M10 4v5m4-5v5M8 9h8v3a4 4 0 0 1-8 0V9Zm4 7v4"/>',
    chevron: '<path d="m9 6 6 6-6 6"/>',
    external: '<path d="M13 5h6v6m0-6-9 9m7-1v6H5V7h6"/>',
    back: '<path d="m15 5-7 7 7 7"/>',
    tools: '<rect x="3" y="4.5" width="18" height="15" rx="2"/><path d="M15 4.5v15"/>',
  edit: '<path d="m4 20 4.5-1 11-11-3.5-3.5-11 11L4 20Zm9.5-13.5L17 10"/>',
    link: '<path d="M10 13a5 5 0 0 0 7.54.54l3-3a5 5 0 0 0-7.07-7.07l-1.72 1.71M14 11a5 5 0 0 0-7.54-.54l-3 3a5 5 0 0 0 7.07 7.07l1.71-1.71"/>',
    check: '<path d="m5 12 4 4L19 6"/>',
  };
  let {name}: {name: keyof typeof paths} = $props();
</script>

<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.7" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">
  {@html paths[name]}
</svg>
