<script lang="ts">
  import {tick, untrack} from 'svelte';
  import ConversationLayout from '@agent/ui/ConversationLayout.svelte';
  import MessageInput from '@agent/ui/MessageInput.svelte';
  import TimeText from '@agent/ui/TimeText.svelte';
  import '@agent/ui/composer.css';
  import '@agent/ui/sidebar.css';
  import SettingsLayout from './SettingsLayout.svelte';
  import PageHeader from './PageHeader.svelte';
  import AmbientPreset from './AmbientPreset.svelte';
  import {assistantSettingsPages} from './settings/assistant.ts';
  import SettingsActions from './settings/SettingsActions.svelte';
  import SettingsField from './settings/SettingsField.svelte';
  import SettingsNavigation from './settings/SettingsNavigation.svelte';
  import SettingsSection from './settings/SettingsSection.svelte';
  import AmbientGeneral from './AmbientGeneral.svelte';
  import AmbientRules from './AmbientRules.svelte';
  import AmbientScheduleCard from './AmbientScheduleCard.svelte';
  import Icon from './Icon.svelte';
  import MarkdownText from './MarkdownText.svelte';
  import {language, translate} from './i18n/index.ts';
  import {ambientErrorMessage, ambientStatus, ambientTranslator} from './i18n/ambient.ts';
  import {artifactText} from './i18n/artifacts.ts';
  import {ArtifactError, loadArtifact, loadDraft, uploadFile, type UploadedFile} from './artifact-api.ts';
  import {artifactLinks, withoutArtifactLinks} from './artifact-links.ts';
  import {attachmentPayload, clipboardFiles, confirmUploadBytes, maxAmbientAttachments, postAttachmentMessage, remainingAttachmentSlots, uploadedTarget} from './ambient-upload.ts';
  import {artifactCardKey, errorText, newOpenArtifacts, requestJson, routeId} from './ambient-api.ts';
  import type {Assistant, AssistantArtifact, AssistantMessage} from './ambient-api.ts';

  let {active, assistantId, desktop, panelOpen = false, settings, onSelect, onTitle}: {
    active: boolean; assistantId: string; desktop: boolean; panelOpen?: boolean; settings?: string;
    onSelect: (id: string) => void; onTitle: (title: string) => void;
  } = $props();
  import type {Delegation} from './ambient-api.ts';
  let assistants = $state<Assistant[]>([]);
  let messages = $state<AssistantMessage[]>([]);
  let delegations = $state<Delegation[]>([]);
  const t = $derived(ambientTranslator($language));
  const at = $derived((key: keyof typeof artifactText, values?: Record<string, string>) =>
    translate($language, artifactText[key], values));
  const settingsPages = $derived(assistantSettingsPages.map(page => ({...page, title: translate($language, page.title)})));
  const settingsGroups = $derived([['', settingsPages]] as const);
  const inSettings = $derived(settings !== undefined);
  const category = $derived(settingsPages.find(({id}) => id === settings));
  const backToCategories = $derived(!desktop && Boolean(category));
  const view = $derived(inSettings ? category?.id : 'conversation');
  const conversationHref = $derived('#ambient/' + routeId(assistantId));
  const settingsHref = $derived(conversationHref + '/settings');
  let savedScroll = 0;
  let restoreScroll = false;
  let editing = $state(false);
  let ruleEditing = $state<string | null>(null);
  let rulesPanel = $state<ReturnType<typeof AmbientRules>>();
  let preset = $state<import('./ambient-api.ts').AssistantPreset>('personal');
  let newName = $state('');
  let instruction = $state('');
  let loading = $state(true);
  let pending = $state(false);
  let serviceError = $state('');
  let messageError = $state('');
  let error = $state('');
  let draft = $state('');
  let replyTo = $state('');
  let scrollArea = $state<HTMLDivElement>();
  const selected = $derived(assistants.find(item => item.id === assistantId));
  const assistantPath = $derived('/api/ambient/assistants/' + routeId(assistantId));
  let messageReads = 0;
  let editor = $state<HTMLDialogElement>();
  // A pasted internal link or an uploaded file waits as an attachment instead of staying in the text.
  interface Attachment {
    target: AssistantArtifact;
    title?: string;
    unavailable?: boolean;
  }
  interface Upload {
    id: number;
    file: File;
    owner: string;
    epoch: number;
    confirmed: boolean;
    percent: number;
    state: 'uploading' | 'failed';
    error?: string;
    controller: AbortController;
  }
  let attached = $state<Attachment[]>([]);
  let uploads = $state.raw<Upload[]>([]);
  let largeFiles = $state.raw<File[]>([]);
  let largeDialog = $state<HTMLDialogElement>();
  let fileInput = $state<HTMLInputElement>();
  let uploadError = $state('');
  let uploadCounter = 0;
  let conversationEpoch = 0;
  let largeOwner = '';
  let largeEpoch = 0;
  const attachmentName = (item: Attachment) =>
    item.unavailable ? at('artifactUnavailable') : item.title || at(item.target.kind);

  $effect(() => {
    if (editing && editor && !editor.open) editor.showModal();
  });

  $effect(() => {
    if (active && largeFiles.length && largeDialog && !largeDialog.open) largeDialog.showModal();
    else if ((!active || !largeFiles.length) && largeDialog?.open) largeDialog.close();
  });

  async function getAssistants() {
    const response = await requestJson<{assistants: Assistant[]}>('/api/ambient/assistants');
    assistants = response.assistants;
  }
  $effect(() => {
    if (!active) return;
    loading = true;
    serviceError = '';
    let current = true;
    void requestJson<{assistants: Assistant[]}>('/api/ambient/assistants').then(result => {
      if (current) assistants = result.assistants;
    }).catch(failure => {
      if (current) serviceError = errorText(failure);
    }).finally(() => {
      if (current) loading = false;
    });
    const timer = setInterval(() => {
      if (document.visibilityState === 'visible') void requestJson<{assistants: Assistant[]}>('/api/ambient/assistants')
        .then(result => { if (current) assistants = result.assistants; }).catch(() => {});
    }, 10000);
    return () => { current = false; clearInterval(timer); };
  });

  $effect(() => {
    onTitle(active && selected ? selected.name : '');
  });

  $effect(() => {
    const id = assistantId;
    conversationEpoch++;
    messages = [];
    delegations = [];
    draft = '';
    replyTo = '';
    attached = [];
    // Uploads belong to the assistant and the visit that started them. Leaving it aborts them and drops their result.
    untrack(() => clearUploads());
    editing = false;
    ruleEditing = null;
    savedScroll = 0;
    restoreScroll = false;
    error = '';
    messageError = '';
    if (!id) messageReads++;
  });

  $effect(() => {
    if (view === 'general') error = '';
    if (view !== 'triggers') ruleEditing = null;
  });

  $effect.pre(() => {
    if (inSettings && scrollArea?.clientHeight) {
      savedScroll = scrollArea.scrollTop;
      restoreScroll = true;
    }
  });

  // A card that just appeared with open: true opens the panel once; an initial load only establishes the baseline.
  // The baseline is read from the rendered messages, but reading them must not make this load part of the polling effect.
  async function loadMessages(id: string, initial = false) {
    const read = ++messageReads;
    const previous = new Set(messages.flatMap(message => (message.artifacts ?? []).map(artifactCardKey)));
    try {
      const response = await requestJson<{messages: AssistantMessage[]}>('/api/ambient/assistants/' + routeId(id) + '/messages');
      if (read !== messageReads || id !== assistantId || !active || view !== 'conversation') return;
      const follow = initial || !scrollArea || scrollArea.scrollHeight - scrollArea.scrollTop - scrollArea.clientHeight < 60;
      messages = response.messages;
      if (!initial && document.visibilityState === 'visible') {
        for (const artifact of newOpenArtifacts(response.messages, previous)) {
          document.dispatchEvent(new CustomEvent('fairy:open-artifact', {detail: artifact}));
        }
      }
      const lastMessageAt = messages.at(-1)?.createdAt;
      if (lastMessageAt) assistants = assistants.map(item => item.id === id ? {...item, lastMessageAt} : item);
      messageError = '';
      if (follow) {
        await tick();
        if (scrollArea && id === assistantId && !inSettings) {
          scrollArea.scrollTop = restoreScroll ? savedScroll : scrollArea.scrollHeight;
          restoreScroll = false;
        }
      }
    } catch (failure) {
      if (read === messageReads && id === assistantId && active) messageError = errorText(failure);
    }
  }

  $effect(() => {
    const id = assistantId;
    if (!active || !id || view !== 'conversation') return;
    // The load reads the current messages for its baseline; tracked, every response would restart the effect and the polling.
    untrack(() => void loadMessages(id, true));
    const timer = setInterval(() => {
      if (document.visibilityState === 'visible') void loadMessages(id);
    }, 2500);
    return () => clearInterval(timer);
  });

  $effect(() => {
    const id = assistantId;
    if (!active || !id || view !== 'delegations') return;
    let current = true;
    async function reload() {
      try {
        const result = await requestJson<{delegations: Delegation[]}>('/api/ambient/assistants/' + routeId(id) + '/delegations');
        if (current) {
          delegations = result.delegations;
          error = '';
        }
      } catch (failure) {
        if (current) error = errorText(failure);
      }
    }
    void reload();
    const timer = setInterval(() => {
      if (document.visibilityState === 'visible') void reload();
    }, 5000);
    return () => {
      current = false;
      clearInterval(timer);
    };
  });

  // An image makes its reply taller after the conversation was scrolled. A view that was at the end stays there.
  function followImages(node: HTMLElement) {
    const onLoad = (event: Event) => {
      const image = event.target;
      if (!(image instanceof HTMLImageElement)) return;
      const distance = node.scrollHeight - node.scrollTop - node.clientHeight;
      if (distance <= 60 + image.offsetHeight) node.scrollTop = node.scrollHeight;
    };
    // The load event of an image does not bubble, so it is caught on the way down.
    node.addEventListener('load', onLoad, true);
    return {destroy: () => node.removeEventListener('load', onLoad, true)};
  }

  function followupLink(item: Delegation) {
    const hash = item.href?.replace(/^[/]#/, '#');
    if (hash?.startsWith('#' + item.target.module + '/') && /^#(?:chat|code)[/][a-zA-Z0-9_-]+(?:[/][a-zA-Z0-9_-]+)?$/.test(hash)) return hash;
  }

  function startAssistant() {
    error = '';
    preset = 'personal';
    newName = '';
    instruction = '';
    editing = true;
  }

  async function saveAssistant(event: SubmitEvent) {
    event.preventDefault();
    if (pending || !newName.trim()) return;
    pending = true;
    error = '';
    try {
      const result = await requestJson<{assistant: Assistant}>('/api/ambient/assistants',
        'POST', {name: newName.trim(), preset, instruction: instruction.trim()});
      await getAssistants();
      editing = false;
      onSelect(result.assistant.id);
    } catch (failure) {
      error = errorText(failure);
    } finally {
      pending = false;
    }
  }

  async function saveGeneral(changes: Partial<Assistant>) {
    if (pending) return false;
    const id = assistantId;
    pending = true;
    error = '';
    try {
      await requestJson(assistantPath, 'PATCH', changes);
      await getAssistants();
      return true;
    } catch (failure) {
      if (assistantId === id) error = errorText(failure);
      return false;
    } finally {
      pending = false;
    }
  }

  async function removeAssistant() {
    if (pending || !selected || !confirm(t('confirmAssistantRemoval', {name: selected.name}))) return;
    pending = true;
    error = '';
    try {
      await requestJson(assistantPath, 'DELETE');
      onSelect('');
      await getAssistants();
    } catch (failure) {
      error = errorText(failure);
    } finally {
      pending = false;
    }
  }

  async function send(event?: SubmitEvent) {
    event?.preventDefault();
    const sending = attached;
    const id = selected?.id;
    const epoch = conversationEpoch;
    if (pending || uploads.length || largeFiles.length || !id || (!draft.trim() && !sending.length) ||
      sending.some(item => item.unavailable)) return;
    pending = true;
    messageError = '';
    try {
      if (sending.length) {
        await postAttachmentMessage(assistantPath + '/messages', {
          text: draft.trim(), ...(replyTo ? {replyTo} : {}),
          artifacts: sending.map(item => attachmentPayload(item.target)),
        });
      } else {
        await requestJson(assistantPath + '/messages', 'POST', {text: draft.trim(), ...(replyTo ? {replyTo} : {})});
      }
      if (assistantId === id && epoch === conversationEpoch) {
        draft = '';
        replyTo = '';
        attached = [];
        uploadError = '';
        await loadMessages(id, true);
      }
    } catch (failure) {
      if (assistantId === id && epoch === conversationEpoch) messageError = errorText(failure);
    } finally {
      pending = false;
    }
  }

  function paste(event: ClipboardEvent & {currentTarget: HTMLTextAreaElement}) {
    const plain = event.clipboardData?.getData('text/plain') ?? '';
    const files = clipboardFiles(event.clipboardData);
    const links = artifactLinks(plain);
    if (files.length && !plain) event.preventDefault();
    else if (links.length) event.preventDefault();
    if (files.length) addFiles(files);
    const field = event.currentTarget;
    if (!plain || !field || !links.length) return;
    // The rest of the pasted text takes the place of the selection, as a paste would have written it.
    const rest = withoutArtifactLinks(plain, links);
    const start = field.selectionStart;
    const end = field.selectionEnd;
    draft = draft.slice(0, start) + rest + draft.slice(end);
    for (const link of links) attach(link.target);
    void tick().then(() => {
      field.focus();
      field.setSelectionRange(start + rest.length, start + rest.length);
    });
  }

  function attach(target: AssistantArtifact) {
    if (attached.some(item => artifactCardKey(item.target) === artifactCardKey(target))) return;
    if (!remainingAttachmentSlots(attached.length, uploads.length, largeFiles.length)) {
      uploadError = t('attachmentsFull', {count: maxAmbientAttachments});
      return;
    }
    const entry: Attachment = {target};
    attached = [...attached, entry];
    void nameAttachment(entry, assistantId, conversationEpoch);
  }

  // The attachment shows the name of its artifact. One that no longer exists stays and keeps the message from
  // being sent until it is removed.
  async function nameAttachment(entry: Attachment, owner = assistantId, epoch = conversationEpoch) {
    let title: string | undefined;
    let unavailable = false;
    try {
      if (entry.target.kind === 'email_draft') {
        const result = await loadDraft(entry.target.accountId, entry.target.draftId);
        title = result.draft?.subject;
        unavailable = !result.draft;
      } else {
        title = (await loadArtifact(entry.target.id, entry.target.revisionId)).title;
      }
    } catch (failure) {
      if (!(failure instanceof ArtifactError) || failure.status !== 404) return;
      unavailable = true;
    }
    // The state wraps its items, so the entry is found by the artifact it names.
    if (owner !== assistantId || epoch !== conversationEpoch) return;
    const key = artifactCardKey(entry.target);
    attached = attached.map(item => artifactCardKey(item.target) === key ? {...entry, title, unavailable} : item);
  }

  function clearUploads() {
    for (const item of uploads) item.controller.abort();
    uploads = [];
    largeFiles = [];
    largeOwner = '';
    largeEpoch = 0;
    uploadError = '';
  }

  function addFiles(items: FileList | File[] | null | undefined, confirmed = false) {
    if (!items || pending) return;
    const files = Array.from(items).filter(file => !uploads.some(item => item.file === file));
    if (!files.length) return;
    uploadError = '';
    const slots = remainingAttachmentSlots(attached.length, uploads.length, largeFiles.length);
    if (!slots) {
      uploadError = t('attachmentsFull', {count: maxAmbientAttachments});
      return;
    }
    const accepted = files.slice(0, slots);
    if (accepted.length < files.length) uploadError = t('attachmentsFull', {count: maxAmbientAttachments});
    const large: File[] = [];
    for (const file of accepted) {
      if (!confirmed && file.size > confirmUploadBytes) large.push(file);
      else queueUpload(file, confirmed);
    }
    if (large.length) {
      if (!largeFiles.length) {
        largeOwner = assistantId;
        largeEpoch = conversationEpoch;
      }
      largeFiles = [...largeFiles, ...large];
    }
  }

  function queueUpload(file: File, confirmed: boolean) {
    const item: Upload = {
      id: ++uploadCounter, file, owner: assistantId, epoch: conversationEpoch, confirmed,
      percent: 0, state: 'uploading', controller: new AbortController(),
    };
    uploads = [...uploads, item];
    void beginUpload(item);
  }

  async function beginUpload(item: Upload) {
    const controller = item.controller;
    const current = () => assistantId === item.owner && conversationEpoch === item.epoch
      && uploads.some(entry => entry.id === item.id && entry.controller === controller);
    try {
      const result = await uploadFile(item.file, {
        confirmed: item.confirmed,
        signal: controller.signal,
        onProgress: percent => {
          if (!current()) return;
          uploads = uploads.map(entry => entry.id === item.id ? {...entry, percent} : entry);
        },
      });
      if (!current()) return;
      uploads = uploads.filter(entry => entry.id !== item.id);
      addUploaded(result);
    } catch (failure) {
      if (!current()) return;
      if (!item.confirmed && failure instanceof ArtifactError && failure.status === 428) {
        uploads = uploads.filter(entry => entry.id !== item.id);
        if (!largeFiles.length) {
          largeOwner = item.owner;
          largeEpoch = item.epoch;
        }
        largeFiles = [...largeFiles, item.file];
        return;
      }
      uploads = uploads.map(entry => entry.id === item.id ? {
        ...entry, state: 'failed', error: uploadErrorMessage(item.file, failure),
      } : entry);
    }
  }

  function addUploaded(result: UploadedFile) {
    const target = uploadedTarget(result);
    if (attached.some(item => artifactCardKey(item.target) === artifactCardKey(target))) return;
    if (attached.length >= maxAmbientAttachments) {
      uploadError = t('attachmentsFull', {count: maxAmbientAttachments});
      return;
    }
    attached = [...attached, {target, title: result.name}];
  }

  function uploadErrorMessage(file: File, failure: unknown) {
    return at('uploadFailed', {name: file.name}) +
      (failure instanceof ArtifactError && failure.detail ? ' ' + failure.detail : '');
  }

  function chooseFiles(event: Event) {
    const input = event.currentTarget as HTMLInputElement;
    if (input.files) addFiles(input.files);
    input.value = '';
  }

  function removeUpload(item: Upload) {
    item.controller.abort();
    uploads = uploads.filter(entry => entry.id !== item.id);
    uploadError = '';
  }

  function retryUpload(item: Upload) {
    if (pending) return;
    const retry: Upload = {...item, controller: new AbortController(), percent: 0, state: 'uploading', error: undefined};
    uploads = uploads.map(entry => entry.id === item.id ? retry : entry);
    void beginUpload(retry);
  }

  function finishLargeUpload(event: SubmitEvent) {
    event.preventDefault();
    const files = largeFiles;
    const owner = largeOwner;
    const epoch = largeEpoch;
    largeFiles = [];
    largeOwner = '';
    largeEpoch = 0;
    if (largeDialog?.open) largeDialog.close();
    if (event.submitter instanceof HTMLButtonElement && event.submitter.value === 'upload' &&
      assistantId === owner && conversationEpoch === epoch) {
      addFiles(files, true);
    }
  }

  function dragOver(event: DragEvent) {
    if (event.dataTransfer?.types.includes('Files')) event.preventDefault();
  }

  function dropFiles(event: DragEvent) {
    if (!event.dataTransfer?.files.length) return;
    event.preventDefault();
    addFiles(event.dataTransfer.files);
  }

  function prepareArtifactEdit(event: Event) {
    if (!active || !selected || inSettings) return;
    const value = (event as CustomEvent).detail;
    if (!value || typeof value.instruction !== 'string' || !value.instruction.trim()) return;
    let target;
    if (value.kind === 'document' && typeof value.id === 'string') {
      target = `Edit this document artifact (ID ${JSON.stringify(value.id)}). Read its current version before editing.`;
    } else if (value.kind === 'email_draft' && typeof value.accountId === 'string' && typeof value.draftId === 'string') {
      target = `Edit this email draft (source ID ${JSON.stringify(value.accountId + ':mail')}, draft ID ${JSON.stringify(value.draftId)}). Read the draft before editing. Keep it in the drafts folder.`;
    }
    if (!target) return;
    draft = [draft.trim(), target, value.instruction.trim()].filter(Boolean).join('\n\n');
    void tick().then(() => scrollArea?.parentElement?.querySelector('textarea')?.focus());
  }

  $effect(() => {
    document.addEventListener('fairy:edit-artifact', prepareArtifactEdit);
    return () => document.removeEventListener('fairy:edit-artifact', prepareArtifactEdit);
  });
</script>

<ConversationLayout narrow={!desktop} listVisible={desktop ? !panelOpen : !assistantId} class="ambient-layout">
  <!-- The list has to leave the layout when the panel opens; a collapsed grid column alone would stack it above the conversation. -->
  <nav class="assistant-list fairy-sidebar" class:desktop aria-label={t('assistants')} hidden={desktop ? Boolean(panelOpen) : Boolean(assistantId)}>
    <h2 class="fairy-sidebar-title">{t('ambient')}</h2>
    <button type="button" class="new-assistant" disabled={loading || Boolean(serviceError)} onclick={startAssistant}>
      <Icon name="new" /> {t('newAssistant')}
    </button>
    {#if loading}<p role="status" class="list-caption">{t('loadingAssistants')}</p>{/if}
    {#if serviceError}<p role="alert" class="ambient-feedback list-caption">{ambientErrorMessage($language, serviceError)}</p>{/if}
    {#if !loading && !assistants.length && !serviceError}
      <p class="list-caption">{t('noAssistants')}</p>
    {/if}
    {#each assistants as item (item.id)}
      <a href={'#ambient/' + routeId(item.id)} class="assistant-link"
        class:active-item={assistantId === item.id} aria-current={assistantId === item.id ? 'page' : undefined}>
        <span class="list-row-icon"><Icon name="ambient" /></span>
        <span class="assistant-name">{item.name}</span>
        {#if item.lastMessageAt}<TimeText value={item.lastMessageAt} locale={$language} label={t('lastMessage')} class="list-row-time" />{/if}
      </a>
    {/each}
  </nav>

  <section class="assistant-pane" aria-label={selected?.name ?? t('conversation')} hidden={!desktop && !assistantId}>
    {#if selected}
      {#if !inSettings}
        <PageHeader title={selected.name} {desktop} backHref={desktop ? undefined : '#ambient'} backLabel={t('backToAssistants')}>
          {#snippet actions()}
            <a class="icon-btn" href={settingsHref}
              aria-label={t('assistantSettings')} title={t('assistantSettings')}><Icon name="more" /></a>
          {/snippet}
        </PageHeader>
      {/if}
      {#if error && !editing && !inSettings}<p class="ambient-feedback assistant-error" role="alert">{ambientErrorMessage($language, error)}</p>{/if}
      <div class="conversation-content" hidden={inSettings}>
        <div class="assistant-scroll" bind:this={scrollArea} use:followImages>
          <div class="assistant-messages">
            {#if !messages.length && !messageError}<p class="ambient-muted">{t('startConversation', {name: selected.name})}</p>{/if}
            {#each messages as message (message.id)}
              <article class="assistant-message" class:user-message={message.role === 'user'}>
                <div class="message-heading">
                  <strong>{message.role === 'user' ? t('you') : selected.name}</strong>
                  <TimeText value={message.createdAt} locale={$language} />
                </div>
                {#if message.text && !message.error}
                  <MarkdownText text={message.text} />
                {:else if message.text}<p>{message.text}</p>
                {:else if message.pending}<p class="ambient-muted" role="status">{t('working')}</p>{/if}
                {#if message.delegation}
                  {@const item = message.delegation}
                  {@const href = followupLink(item)}
                  <div class="ambient-handoff">
                    <strong>{t(item.target.module === 'code' ? 'code' : 'chat')}</strong>
                    {#if item.target.workspaceId}<span>{item.target.workspaceId}</span>{/if}
                    <span>{ambientStatus($language, item.state)}</span>
                    {#if href}<a {href}>{t(item.target.module === 'code' ? 'openCode' : 'openChat')} ↗</a>{/if}
                  </div>
                  {#if item.instruction}<p class="ambient-muted">{item.instruction.slice(0, 160)}</p>{/if}
                  {#if item.error}<p role="alert">{ambientErrorMessage($language, item.error)}</p>{/if}
                {/if}
                {#if message.schedule}<AmbientScheduleCard schedule={message.schedule} assistantId={selected.id} />{/if}
                {#each message.artifacts ?? [] as artifact}
                  {@const label = translate($language, artifactText[artifact.kind])}
                  <button type="button" class="ambient-artifact"
                    onclick={() => document.dispatchEvent(new CustomEvent('fairy:open-artifact', {detail: artifact}))}
                    ondblclick={() => document.dispatchEvent(new CustomEvent('fairy:pin-artifact', {detail: artifact}))}>
                    <span><strong>{artifact.title || label}</strong>{#if artifact.title}<small>{label}</small>{/if}</span>
                    <Icon name="chevron" />
                  </button>
                {/each}
                {#if message.needsReply}
                  <button type="button" class="ambient-secondary" onclick={() => replyTo = message.id}>{t('reply')}</button>
                {/if}
              </article>
            {/each}
          </div>
        </div>
        <form class="assistant-composer" onsubmit={send} ondragover={dragOver} ondrop={dropFiles}>
          {#if messageError}<p role="alert" class="ambient-feedback">{ambientErrorMessage($language, messageError)}</p>{/if}
          {#if replyTo}
            <div class="ambient-toolbar ambient-muted"><span>{t('replyingTo', {name: selected.name})}</span>
              <button type="button" class="ambient-secondary" onclick={() => replyTo = ''}>{t('clearReply')}</button></div>
          {/if}
          {#if uploadError}<p role="alert" class="ambient-feedback">{uploadError}</p>{/if}
          <div class="fairy-composer assistant-draft">
            {#if attached.length || uploads.length}
              <div class="ambient-attachments" aria-label={at('attachments')}>
                {#each attached as item (artifactCardKey(item.target))}
                  {@const name = attachmentName(item)}
                  <div class="ambient-attachment" class:unavailable={item.unavailable}>
                    <button type="button" class="ambient-attachment-open" title={name}
                      onclick={() => document.dispatchEvent(new CustomEvent('fairy:open-artifact', {detail: item.target}))}
                      ondblclick={() => document.dispatchEvent(new CustomEvent('fairy:pin-artifact', {detail: item.target}))}>
                      <Icon name={item.target.kind === 'email_draft' ? 'mail' : item.target.kind === 'file' ? 'artifact-file' : 'artifact-document'} />
                      <span title={name}>{name}</span>
                    </button>
                    <button type="button" class="ambient-remove" disabled={pending} aria-label={at('removeAttachment', {name})}
                      title={at('removeAttachment', {name})} onclick={() => { attached = attached.filter(other => artifactCardKey(other.target) !== artifactCardKey(item.target)); uploadError = ''; }}>
                      <Icon name="close" />
                    </button>
                  </div>
                {/each}
                {#each uploads as item (item.id)}
                  <div class="ambient-attachment ambient-upload" class:unavailable={item.state === 'failed'}>
                    <span class="ambient-upload-name" title={item.file.name}>{item.file.name}</span>
                    {#if item.state === 'failed'}
                      <span class="ambient-upload-error" role="status">{item.error}</span>
                      <button type="button" class="ambient-upload-retry" disabled={pending}
                        aria-label={t('retryUploadName', {name: item.file.name})} onclick={() => retryUpload(item)}>{t('retryUpload')}</button>
                    {:else}
                      <progress max="100" value={item.percent} aria-label={t('uploadingName', {name: item.file.name})}></progress>
                      <span class="ambient-upload-percent">{item.percent}%</span>
                    {/if}
                    <button type="button" class="ambient-remove" disabled={pending}
                      aria-label={at('removeAttachment', {name: item.file.name})}
                      title={at('removeAttachment', {name: item.file.name})} onclick={() => removeUpload(item)}>
                      <Icon name="close" />
                    </button>
                  </div>
                {/each}
              </div>
            {/if}
            <MessageInput aria-label={t('message')} placeholder={t('messageAssistant', {name: selected.name})} bind:value={draft}
              onpaste={paste} onSend={() => void send()} />
            <input type="file" multiple hidden bind:this={fileInput} onchange={chooseFiles} />
            <button type="button" class="composer-attach" disabled={pending} aria-label={t('attachFiles')}
              title={t('attachFiles')} onclick={() => fileInput?.click()}><Icon name="attachment" /></button>
            <button type="submit" class="composer-send" aria-label={t('send')}
              disabled={pending || uploads.length > 0 || largeFiles.length > 0 || (!draft.trim() && !attached.length) || attached.some(item => item.unavailable)}>
              <Icon name="send" />
            </button>
          </div>
        </form>
      </div>
      {#if inSettings}
        {#snippet triggerActions()}
          <button class="icon-btn" type="button" aria-label={t('addTrigger')} title={t('addTrigger')}
            onclick={() => void rulesPanel?.addTrigger()}><Icon name="add" /></button>
        {/snippet}
        <SettingsLayout title={selected.name} suffix={category?.title ?? t('settings')} selected={category?.id}
          headerActions={view === 'triggers' && rulesPanel && ruleEditing === null ? triggerActions : undefined}
          backHref={backToCategories ? settingsHref : conversationHref}
          backLabel={backToCategories ? t('backToSettings') : t('backToConversation')} {desktop}>
          {#snippet navigation()}
            <SettingsNavigation label={t('assistantSettings')} groups={settingsGroups} selected={category?.id} baseHref={settingsHref} />
          {/snippet}
          {#if view === 'general'}
            {#key selected.id}
              <AmbientGeneral assistant={selected} {pending} error={editing ? '' : ambientErrorMessage($language, error)} onSave={saveGeneral} />
            {/key}
            <SettingsActions placement="separated">
              <button type="button" class="setting-button danger" disabled={pending} onclick={removeAssistant}>{t('removeAssistant')}</button>
            </SettingsActions>
          {:else if view === 'triggers'}
            {#key selected.id}<AmbientRules assistantId={selected.id} bind:this={rulesPanel} bind:editing={ruleEditing} />{/key}
          {:else if view === 'delegations'}
            <SettingsSection>
              {#if !delegations.length}<p class="setting-hint">{t('noDelegations')}</p>{/if}
              {#each delegations as item (item.requestId)}
                {@const href = followupLink(item)}
                <SettingsSection surface title={(t(item.target.module === 'code' ? 'code' : 'chat')) + (item.target.deviceId ? ' · ' + item.target.deviceId : '')}>
                  {#snippet actions()}<span class="setting-hint">{ambientStatus($language, item.state)}</span>{/snippet}
                  {#if item.instruction}<p class="setting-hint">{item.instruction}</p>{/if}
                  {#if item.target.workspaceId}<p class="setting-hint">{item.target.workspaceId}</p>{/if}
                  {#if item.error}<p class="setting-feedback">{ambientErrorMessage($language, item.error)}</p>{/if}
                  {#if href}<a {href}>{t(item.target.module === 'code' ? 'openCode' : 'openChat')}</a>{/if}
                </SettingsSection>
              {/each}
            </SettingsSection>
          {/if}
        </SettingsLayout>
      {/if}
    {:else if assistantId && !loading}
      <p class="empty" role="status">{serviceError ? ambientErrorMessage($language, serviceError) : t('assistantNotFound')}</p>
    {:else if !loading && assistants.length}
      <p class="empty">{t('chooseAssistant')}</p>
    {/if}
  </section>
</ConversationLayout>

{#if editing && active}
    <dialog bind:this={editor} class="ambient-card ambient-dialog" aria-labelledby="assistant-editor-title"
      oncancel={event => { if (pending) event.preventDefault(); else editing = false; }}>
      <form class="setting-form" onsubmit={saveAssistant}>
        <h2 id="assistant-editor-title">{t('newAssistant')}</h2>
        <SettingsField label={t('name')}><input type="text" bind:value={newName} required maxlength="120" /></SettingsField>
        <AmbientPreset bind:value={preset} disabled={pending} />
      <SettingsField label={t('instructions')}>
          <textarea rows="5" maxlength="8000" bind:value={instruction}
            placeholder={t('instructionsPlaceholder')}></textarea>
        </SettingsField>
        {#if error}<p class="ambient-feedback" role="alert">{ambientErrorMessage($language, error)}</p>{/if}
        <SettingsActions>
          <button type="submit" class="setting-button" disabled={pending || !newName.trim()}>{t('create')}</button>
          <button type="button" class="setting-button secondary" disabled={pending} onclick={() => editing = false}>{t('cancel')}</button>
        </SettingsActions>
      </form>
    </dialog>
{/if}

{#if active && largeFiles.length}
  <dialog bind:this={largeDialog} class="ambient-card ambient-dialog"
    aria-labelledby="ambient-upload-confirmation-title" oncancel={() => { largeFiles = []; largeOwner = ''; }}>
    <form method="dialog" class="setting-form" onsubmit={finishLargeUpload}>
      <h2 id="ambient-upload-confirmation-title">{t('confirmLargeUpload')}</h2>
      <p>{t('largeUploadWarning')}</p>
      <ul class="ambient-large-files">
        {#each largeFiles as file, index (index + ':' + file.name)}
          <li>{file.name} <span>({(file.size / 1024 ** 2).toFixed(1)} MiB)</span></li>
        {/each}
      </ul>
      <SettingsActions>
        <button class="setting-button secondary" value="cancel">{t('cancel')}</button>
        <button class="setting-button" value="upload">{at('upload')}</button>
      </SettingsActions>
    </form>
  </dialog>
{/if}

<style>
  .ambient-handoff { display: flex; flex-wrap: wrap; align-items: center; gap: .4rem .8rem; overflow-wrap: anywhere; }
  .ambient-handoff a { color: inherit; }
  .ambient-artifact {
    display: flex;
    align-items: center;
    justify-content: space-between;
    gap: .75rem;
    width: min(100%, 26rem);
    padding: .65rem .8rem;
    margin-top: .55rem;
    border: 1px solid var(--agent-border, #424242);
    border-radius: .65rem;
    background: var(--agent-surface, transparent);
    color: inherit;
    text-align: start;
    cursor: pointer;
  }
  .ambient-artifact span { display: grid; overflow-wrap: anywhere; }
  .ambient-artifact small { opacity: .75; }
  .ambient-artifact :global(svg) { inline-size: 1rem; block-size: 1rem; flex: none; }
  .assistant-list {overflow-y:auto;padding:10px var(--fairy-sidebar-padding)}
  .assistant-list.desktop {border-right:1px solid var(--agent-border-soft)}
  .new-assistant {display:flex;align-items:center;gap:10px;width:100%;min-height:var(--fairy-sidebar-row-height);padding:0 var(--fairy-sidebar-row-padding);border:0;
    border-radius:8px;color:var(--agent-text);background:transparent;font:inherit;text-align:start;cursor:pointer}
  .new-assistant :global(svg) {width:18px;height:18px}
  .new-assistant:hover:not(:disabled) {background:var(--agent-hover)}
  .new-assistant:disabled {opacity:.6}
  .ambient-dialog h2 {margin:0;font-size:17px}
  .assistant-list .list-caption {margin-inline:8px}
  .assistant-link {display:flex;align-items:center;gap:10px;min-height:var(--fairy-sidebar-row-height);padding:0 var(--fairy-sidebar-row-padding);border-radius:8px;color:var(--agent-text);text-decoration:none}
  .assistant-link .list-row-icon {flex:none;width:28px;height:28px;border-radius:8px}
  .assistant-link .list-row-icon :global(svg) {width:17px;height:17px}
  .assistant-link .assistant-name {overflow:hidden;text-overflow:ellipsis;white-space:nowrap;font-weight:600;flex:1}
  .assistant-link:hover,.active-item {background:var(--agent-selected)}
  .assistant-pane {display:flex;min-height:0;min-width:0;flex-direction:column}
  .conversation-content {display:flex;flex:1;min-height:0;flex-direction:column}
  .composer-send {display:grid;place-items:center;flex:none;width:38px;height:38px;border:0;border-radius:50%;
    background:var(--agent-action);color:var(--agent-on-action);cursor:pointer}
  .composer-send:disabled {background:var(--agent-subtle);color:var(--agent-text-muted);cursor:default}
  .composer-send :global(svg) {width:19px;height:19px}
  .composer-attach {display:grid;place-items:center;flex:none;width:38px;height:38px;padding:0;border:0;border-radius:50%;
    background:transparent;color:var(--agent-text-muted);cursor:pointer}
  .composer-attach:hover:not(:disabled) {background:var(--agent-hover);color:var(--agent-text)}
  .composer-attach:disabled {opacity:.5;cursor:default}
  .composer-attach :global(svg) {width:18px;height:18px}
  .assistant-scroll {flex:1;min-height:0;overflow-y:auto;overscroll-behavior:contain}
  .assistant-messages,.assistant-composer {width:min(100%,760px);margin-inline:auto;padding:12px clamp(12px,4vw,24px)}
  .assistant-messages {display:grid;gap:12px}
  .assistant-message {justify-self:start;max-width:min(90%,620px);min-width:0;padding:9px 13px;background:var(--agent-surface);border-radius:14px}
  .assistant-message p {margin:4px 0;white-space:pre-wrap;overflow-wrap:anywhere}
  .user-message {justify-self:end;background:var(--agent-selected)}
  .message-heading {display:flex;align-items:baseline;gap:7px;font-size:13px}
  .message-heading :global(time) {color:var(--agent-text-muted);font-size:12px}
  .assistant-composer {flex:none}
  .assistant-draft {flex-wrap:wrap;border-radius:1.25rem}
  .ambient-attachments {flex:0 0 100%;display:flex;flex-wrap:wrap;gap:6px;padding:.15rem 0 .2rem}
  .ambient-attachment {
    display:flex;align-items:center;gap:6px;min-width:0;max-width:100%;min-height:32px;padding-inline:.55rem .15rem;
    border-radius:8px;background:var(--agent-subtle);color:var(--agent-text);font-size:.85rem;
  }
  .ambient-attachment-open {
    display:flex;align-items:center;gap:6px;min-width:0;padding:0;border:0;background:none;color:inherit;font:inherit;cursor:pointer;
  }
  .ambient-attachment-open > span {min-width:0;overflow:hidden;text-overflow:ellipsis;white-space:nowrap}
  .ambient-attachment-open:hover > span {text-decoration:underline}
  .ambient-attachment.unavailable .ambient-attachment-open > span {color:var(--agent-text-muted)}
  .ambient-attachment :global(svg) {width:15px;height:15px;flex:none}
  .ambient-upload {flex-wrap:wrap}
  .ambient-upload-name {min-width:0;max-width:11rem;overflow:hidden;text-overflow:ellipsis;white-space:nowrap}
  .ambient-upload progress {width:72px;height:8px;accent-color:var(--agent-action)}
  .ambient-upload-percent {color:var(--agent-text-muted);font-variant-numeric:tabular-nums}
  .ambient-upload-error {max-width:20rem;overflow-wrap:anywhere}
  .ambient-upload.unavailable .ambient-upload-name {color:var(--agent-text-muted)}
  .ambient-upload-retry {padding:0;border:0;background:none;color:var(--agent-text);font:inherit;text-decoration:underline;cursor:pointer}
  .ambient-upload-retry:disabled {opacity:.5;cursor:default}
  .ambient-remove {
    display:grid;place-items:center;flex:none;width:28px;height:28px;padding:0;border:0;border-radius:50%;
    background:transparent;color:var(--agent-text-muted);cursor:pointer;
  }
  .ambient-remove:hover:not(:disabled) {background:var(--agent-hover);color:var(--agent-text)}
  .assistant-error {margin:8px 12px}
  .ambient-dialog {width:min(calc(100vw - 32px),420px);color:var(--agent-text)}
  .ambient-dialog::backdrop {background:#0009}
  .ambient-large-files {margin:0;padding-inline-start:1.2rem;max-height:12rem;overflow:auto;overflow-wrap:anywhere}
</style>
