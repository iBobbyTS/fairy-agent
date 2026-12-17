<script lang="ts">
  import { onMount } from 'svelte';
  import { request } from './api';
  import { t } from './i18n';
  import { chatText } from './locale-text';
  import Icon from './Icon.svelte';

  type ArtifactRecord = {
    id: string;
    kind: 'document' | 'email_draft' | 'file';
    title?: string;
    revisionId?: string;
    mediaType?: string;
    accountId?: string;
    draftId?: string;
  };

  let { id, open, streaming = false, apiBase }: {
    id: string;
    open: boolean;
    streaming?: boolean;
    apiBase: string;
  } = $props();

  let record = $state<ArtifactRecord>();
  let unavailable = $state(false);
  let opened = false;

  const label = $derived(unavailable ? $t(chatText.artifactUnavailable)
    : record?.kind === 'email_draft' ? $t(chatText.emailDraft)
    : record?.kind === 'file' ? $t(chatText.file) : $t(chatText.document));

  onMount(() => {
    let current = true;
    void request<ArtifactRecord>(apiBase + '/artifacts/' + encodeURIComponent(id)).then(value => {
      if (!current) return;
      record = value;
      // Open once when a card arrives in a visible streaming answer.
      if (open && streaming && document.visibilityState === 'visible' && !opened) {
        opened = true;
        show(value);
      }
    }).catch(() => {
      if (current) unavailable = true;
    });
    return () => { current = false; };
  });

  function show(value: ArtifactRecord, keep = false) {
    const detail = value.kind === 'file'
      ? { kind: 'file', id: value.revisionId ?? value.id, revisionId: value.revisionId, title: value.title, mediaType: value.mediaType }
      : value.kind === 'email_draft'
        ? { kind: 'email_draft', accountId: value.accountId, draftId: value.draftId, title: value.title }
        : { kind: 'document', id: value.id, revisionId: value.revisionId, title: value.title };
    document.dispatchEvent(new CustomEvent(keep ? 'fairy:pin-artifact' : 'fairy:open-artifact', { detail }));
  }
</script>

<button type="button" class="ac-file ac-artifact-card" disabled={!record} onclick={() => record && show(record)}
  ondblclick={() => record && show(record, true)}>
  <span class="ac-file-symbol"><Icon name="file" /></span>
  <span class="ac-file-info"><strong>{record?.title || label}</strong>
    {#if record?.title}<small>{label}</small>{/if}
  </span>
  <Icon name="next" />
</button>
