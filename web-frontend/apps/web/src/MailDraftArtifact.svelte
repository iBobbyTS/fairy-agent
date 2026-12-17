<script lang="ts">
  import {onMount} from 'svelte';
  import {
    ArtifactError, loadDraft, saveDraft, sendDraft, sameOriginFileUrl, providerDraftUrl,
    type ArtifactEdit, type ArtifactListItem, type DraftBody, type DraftEdit, type DraftSendStatus, type MailDraft,
  } from './artifact-api.ts';
  import ArtifactColumns from './ArtifactColumns.svelte';
  import ArtifactLink from './ArtifactLink.svelte';
  import Icon from './Icon.svelte';
  import ArtifactAsk from './ArtifactAsk.svelte';
  import ArtifactList from './ArtifactList.svelte';
  import MailDraftBody from './MailDraftBody.svelte';
  import {language, translate} from './i18n/index.ts';
  import {artifactText} from './i18n/artifacts.ts';
  import {documentName} from './artifact-names.ts';

  let {accountId, draftId, onEdit, onClose, onChange, toolsOpen = false, onToolsChange = () => {}, sheet = false, onSheetChange = () => {}, onLayout = () => {}}: {
    accountId: string; draftId: string;
    onEdit: (edit: ArtifactEdit) => void; onClose: () => void;
    // Called after a save, and with renamed once a name was changed.
    onChange: (renamed?: boolean) => void;
    // The tools column beside the draft is shared by every open artifact. Its button stands in the bar of the panel,
    // which also opens the sheet the tools become where the columns do not fit.
    toolsOpen?: boolean; onToolsChange?: (open: boolean) => void;
    sheet?: boolean; onSheetChange?: (open: boolean) => void; onLayout?: (compact: boolean) => void;
  } = $props();
  const formatAddresses = (list: string[] | undefined) => list?.join(', ') ?? '';
  const addBudget = 15 * 1024 * 1024;
  type Addition = {id: string; name: string; mediaType: string; bytes: number; blob: Blob};

  let t = $derived((key: keyof typeof artifactText, values?: Record<string, string | number>) =>
    translate($language, artifactText[key], values));
  let record = $state<MailDraft>();
  let initialBody = $state<DraftBody>();
  let to = $state('');
  let cc = $state('');
  let bcc = $state('');
  let subject = $state('');
  let editedBody = $state<DraftBody>();
  let additions = $state<Addition[]>([]);
  let removals = $state<string[]>([]);
  let loading = $state(true);
  let writing = $state(false);
  let sending = $state(false);
  let picking = $state(false);
  let importing = $state(false);
  let closing = $state(false);
  let moreAddresses = $state(false);
  let error = $state<'loadError' | 'saveError' | 'notFoundDraft' | 'attachmentError' | 'attachmentLimit' | 'sendError' | 'sendNotSent'>();
  let conflict = $state(false);
  let status = $state<DraftSendStatus>();
  let uploader = $state<HTMLInputElement>();
  let timer: ReturnType<typeof setTimeout> | undefined;
  let controller: AbortController | undefined;
  let alive = true;
  let locked = $derived(sending || loading || Boolean(status));
  let available = $derived(Boolean(record && record.canEdit !== false && !locked));
  let mailbox = $derived(providerDraftUrl(record?.webLink));
  let existing = $derived(record?.attachments.filter(file => !removals.includes(file.id)) ?? []);
  let dirty = $derived(Boolean(record && (
    to !== formatAddresses(record.to) || cc !== formatAddresses(record.cc) || bcc !== formatAddresses(record.bcc) ||
    subject !== record.subject ||
    (editedBody && (editedBody.format !== record.body.format || editedBody.content !== record.body.content)) ||
    additions.length || removals.length
  )));
  let invalidAddress = $derived(Boolean(record && ([[to, record.to], [cc, record.cc], [bcc, record.bcc]] as const)
    .some(([text, originals]) => text !== formatAddresses(originals) && addresses(text)
      .some(address => !/^[^\s@<>]+@[^\s@<>]+$/.test(address)))));
  let canSend = $derived(Boolean(record?.canSend && !locked && !conflict && !writing && !importing &&
    !invalidAddress && (addresses(to).length || addresses(cc).length || addresses(bcc).length)));

  function apply(draft: MailDraft) {
    record = draft;
    initialBody = draft.body;
    to = formatAddresses(draft.to);
    cc = formatAddresses(draft.cc);
    bcc = formatAddresses(draft.bcc);
    subject = draft.subject;
    editedBody = undefined;
    additions = [];
    removals = [];
    moreAddresses = Boolean(cc || bcc);
    conflict = false;
    status = undefined;
  }

  async function load() {
    if (controller) controller.abort();
    const request = new AbortController();
    controller = request;
    loading = true;
    error = undefined;
    const checking = Boolean(status);
    try {
      const response = await loadDraft(accountId, draftId, request.signal);
      if (!alive || request.signal.aborted) return;
      if (response.draft) {
        // The service returns the draft only when its ledger holds no sent or unconfirmed send, so this check confirms
        // that nothing was sent and editing can resume.
        apply(response.draft);
        if (checking) error = 'sendNotSent';
      } else {
        const {status: next, id, threadId} = response;
        status = {status:next, id, threadId};
      }
    } catch (reason) {
      if (!alive || request.signal.aborted) return;
      error = reason instanceof ArtifactError && reason.status === 404 ? 'notFoundDraft' : 'loadError';
    } finally {
      if (alive && !request.signal.aborted) loading = false;
    }
  }

  onMount(() => {
    void load();
    return () => {
      alive = false;
      controller?.abort();
      clearTimeout(timer);
    };
  });

  function addresses(text: string) {
    return (text.match(/"(?:\\.|[^"\\])*"\s*<[^>]+>|[^,;\n]+/g) ?? [])
      .map(value => (/<([^>]+)>/.exec(value)?.[1] ?? value).trim())
      .filter(Boolean);
  }

  function toBase64(blob: Blob) {
    return new Promise<string>((resolve, reject) => {
      const reader = new FileReader();
      reader.onload = () => {
        if (typeof reader.result === 'string') resolve(reader.result.slice(reader.result.indexOf(',') + 1));
        else reject(new Error('The attachment could not be read.'));
      };
      reader.onerror = () => reject(reader.error);
      reader.readAsDataURL(blob);
    });
  }

  async function persist(): Promise<boolean> {
    clearTimeout(timer);
    if (!record || writing || loading || status || conflict || importing || invalidAddress) return false;
    if (!dirty) return true;
    writing = true;
    error = undefined;
    const current = record;
    const captured = {to, cc, bcc, subject, editedBody};
    const add = [...additions];
    const remove = [...removals];
    try {
      const patch: DraftEdit = {
        version:current.version,
        ...(captured.to !== formatAddresses(current.to) ? {to:addresses(captured.to)} : {}),
        ...(captured.cc !== formatAddresses(current.cc) ? {cc:addresses(captured.cc)} : {}),
        ...(captured.bcc !== formatAddresses(current.bcc) ? {bcc:addresses(captured.bcc)} : {}),
        ...(captured.subject !== current.subject ? {subject:captured.subject} : {}),
        ...(captured.editedBody && (captured.editedBody.format !== current.body.format ||
          captured.editedBody.content !== current.body.content) ? {body:captured.editedBody} : {}),
        ...(add.length ? {addAttachments: await Promise.all(add.map(async file => ({
          name:file.name, mediaType:file.mediaType, contentBase64:await toBase64(file.blob),
        })))} : {}),
        ...(remove.length ? {removeAttachmentIds:remove} : {}),
      };
      const {draft} = await saveDraft(accountId, draftId, patch);
      if (!alive) return false;
      record = draft;
      if (to === captured.to) to = formatAddresses(draft.to);
      if (cc === captured.cc) cc = formatAddresses(draft.cc);
      if (bcc === captured.bcc) bcc = formatAddresses(draft.bcc);
      if (subject === captured.subject) subject = draft.subject;
      if (editedBody === captured.editedBody) editedBody = undefined;
      additions = additions.filter(file => !add.some(saved => saved.id === file.id));
      removals = removals.filter(id => !remove.includes(id));
      onChange();
      return true;
    } catch (reason) {
      if (reason instanceof ArtifactError && reason.status === 409) conflict = true;
      else error = 'saveError';
      return false;
    } finally {
      writing = false;
    }
  }

  $effect(() => {
    if (!dirty || loading || writing || sending || status || conflict || error || importing || invalidAddress) return;
    timer = setTimeout(() => void persist(), 1300);
    return () => clearTimeout(timer);
  });

  function append(blobs: {name: string; blob: Blob}[]) {
    const total = blobs.reduce((sum, file) => sum + file.blob.size, additions.reduce((sum, file) => sum + file.bytes, 0));
    if (total > addBudget || additions.length + blobs.length > 12) {
      error = 'attachmentLimit';
      return false;
    }
    additions = [...additions, ...blobs.map(({name, blob}) => ({
      id:crypto.randomUUID(), name, mediaType:blob.type.split(';')[0] || 'application/octet-stream', bytes:blob.size, blob,
    }))];
    error = undefined;
    return true;
  }

  function upload(event: Event) {
    const target = event.currentTarget;
    if (!(target instanceof HTMLInputElement)) return;
    const selected = Array.from(target.files ?? []);
    if (selected.length) append(selected.map(blob => ({name:blob.name, blob})));
    target.value = '';
  }

  async function pick(item: Exclude<ArtifactListItem, {kind:'email_draft'}>) {
    if (importing || writing || sending || !available) return;
    if (item.kind === 'file' && item.bytes !== undefined && item.bytes > addBudget) {
      error = 'attachmentLimit';
      return;
    }
    importing = true;
    error = undefined;
    try {
      const path = item.kind === 'file'
        ? sameOriginFileUrl(item.downloadUrl)
        : '/api/chat/artifacts/' + encodeURIComponent(item.id) + '/content?revisionId=' + encodeURIComponent(item.revisionId);
      if (!path) throw new Error('Resource unavailable');
      const response = await fetch(path, {credentials:'same-origin', redirect:'error', signal:AbortSignal.timeout(30_000)});
      if (!response.ok) throw new Error('Resource unavailable');
      const length = Number(response.headers.get('content-length') ?? '0');
      const left = addBudget - additions.reduce((sum, file) => sum + file.bytes, 0);
      if (length > left) { error = 'attachmentLimit'; await response.body?.cancel(); return; }
      const reader = response.body?.getReader();
      if (!reader) throw new Error('Resource unavailable');
      const chunks: Uint8Array<ArrayBuffer>[] = [];
      let size = 0;
      while (true) {
        const {done, value} = await reader.read();
        if (done) break;
        size += value.byteLength;
        if (size > left) { error = 'attachmentLimit'; await reader.cancel(); return; }
        chunks.push(new Uint8Array(value));
      }
      const filename = item.kind === 'document' ? documentName(item.title) : item.title;
      const blob = new Blob(chunks, {type:response.headers.get('content-type') ?? 'application/octet-stream'});
      if (alive && append([{name:filename.replace(/[\\/]/g, '-'), blob}])) picking = false;
    } catch {
      if (alive) error = 'attachmentError';
    } finally {
      importing = false;
    }
  }

  async function send() {
    if (!canSend || !record) return;
    sending = true;
    error = undefined;
    try {
      if (!await persist() || dirty || !record) return;
      status = await sendDraft(accountId, draftId, record.version, crypto.randomUUID());
      onChange();
    } catch (reason) {
      if (reason instanceof ArtifactError && reason.status === 409) {
        // A conflicting send may already have reached the mailbox. Load its status before retrying.
        status = {status:'pending'};
        if (record) {
          try {
            const response = await loadDraft(accountId, draftId);
            if (response.draft) { status = undefined; conflict = true; }
            else status = response;
          } catch { /* Keep the send outcome unconfirmed. */ }
        }
      } else if (!(reason instanceof ArtifactError) || reason.status >= 500 || reason.status === 408) {
        status = {status:'pending'};
      } else {
        error = 'sendError';
      }
    } finally {
      sending = false;
    }
  }

  async function ask(instruction: string) {
    if (dirty && (!await persist() || dirty)) return;
    onEdit({kind:'email_draft', accountId, draftId, instruction});
  }

  export function requestClose() {
    if (writing || sending || importing) return;
    if (picking) { picking = false; return; }
    if (dirty) closing = true;
    else onClose();
  }

  function checkSend() {
    if (loading) return;
    void load();
  }

  function savedBody(body: DraftBody) {
    editedBody = body;
    clearEditError();
  }

  function clearEditError() {
    if (error === 'saveError' || error === 'sendError' || error === 'sendNotSent') error = undefined;
  }

  function size(file: {bytes: number}) {
    if (!Number.isFinite(file.bytes)) return '';
    const unit = file.bytes >= 1_048_576 ? 'megabyte' : 'kilobyte';
    return new Intl.NumberFormat($language, {style:'unit', unit, maximumFractionDigits:1}).format(
      file.bytes / (unit === 'megabyte' ? 1_048_576 : 1024),
    );
  }
</script>

  <ArtifactColumns open={toolsOpen} onOpenChange={onToolsChange} sheet={sheet} onSheetChange={onSheetChange} onLayout={onLayout}
    label={t('draftTools')}>
    {#snippet content()}
      {#if status}
        <div class="artifact-alert send-status" role="status">
          <p>{t(status.status === 'sent' ? 'sent' : 'pending')}</p>
          {#if error}<p>{t(error)}</p>{/if}
          <div class="artifact-actions">
            {#if status.status !== 'sent'}
              <button type="button" class="artifact-btn" disabled={loading} onclick={checkSend}>{t(loading ? 'loading' : 'checkSend')}</button>
            {/if}
            {#if mailbox}<a href={mailbox} class="artifact-btn quiet" target="_blank" rel="noopener noreferrer">{t('openMailbox')}</a>{/if}
          </div>
        </div>
      {:else if loading && !record}
        <p class="artifact-note" role="status">{t('loading')}</p>
      {:else if !record || !initialBody}
        <div class="artifact-alert" role="status">
          <p>{t(error ?? 'unavailable')}</p>
          <button type="button" class="artifact-btn quiet" onclick={load}>{t('retry')}</button>
        </div>
      {:else}
        <div class="mail-draft" aria-busy={loading || sending || importing}>
          {#if closing}
            <div class="artifact-alert" role="status">
              <p>{t('discardPrompt')}</p>
              <div class="artifact-actions">
                <button type="button" class="artifact-btn quiet" onclick={() => closing = false}>{t('cancel')}</button>
                <button type="button" class="artifact-btn" onclick={onClose}>{t('discard')}</button>
                <button type="button" class="artifact-btn primary" disabled={writing || conflict || invalidAddress}
                  onclick={async () => { if (await persist() && !dirty) onClose(); }}>{t('save')}</button>
              </div>
            </div>
          {/if}
          {#if conflict}
            <div class="artifact-alert" role="alert">
              <p>{t('conflict')}</p>
              <button type="button" class="artifact-btn" onclick={load}>{t('reloadLatest')}</button>
            </div>
          {/if}
          {#if error}
            <div class="artifact-alert" role="alert">
              <p>{t(error)}</p>
              {#if error === 'saveError'}<button type="button" class="artifact-btn" onclick={persist}>{t('retry')}</button>{/if}
            </div>
          {/if}
          {#if picking}
            <section class="file-picker" aria-label={t('fromLibrary')}>
              <div class="artifact-actions picker-title">
                <h3>{t('fromLibrary')}</h3>
                <button type="button" class="artifact-btn quiet artifact-end" disabled={importing} onclick={() => picking = false}>{t('cancel')}</button>
              </div>
              <ArtifactList onPick={pick} disabled={importing} />
            </section>
          {/if}
          <div class="mail-form" hidden={picking}>
            <div class="mail-fields">
              <div class="mail-row">
                <span>{t('from')}</span><strong>{record.from}</strong>
                <small>{record.provider === 'gmail' ? 'Gmail' : 'Outlook'}</small>
              </div>
              <div class="mail-row">
                <label for="draft-to">{t('to')}</label>
                <input id="draft-to" autocomplete="off" maxlength="4096" bind:value={to} oninput={clearEditError} readonly={!available}
                  placeholder={t('addressHint')} />
                <button type="button" class="artifact-btn quiet" aria-expanded={moreAddresses} onclick={() => moreAddresses = !moreAddresses}>
                  {t('showCc')}
                </button>
              </div>
              {#if moreAddresses}
                <div class="mail-row">
                  <label for="draft-cc">{t('cc')}</label><input id="draft-cc" autocomplete="off" maxlength="4096" bind:value={cc} oninput={clearEditError} readonly={!available} />
                </div>
                <div class="mail-row">
                  <label for="draft-bcc">{t('bcc')}</label><input id="draft-bcc" autocomplete="off" maxlength="4096" bind:value={bcc} oninput={clearEditError} readonly={!available} />
                </div>
              {/if}
              <div class="mail-row">
                <label for="draft-subject">{t('subject')}</label>
                <input id="draft-subject" maxlength="512" bind:value={subject} oninput={clearEditError} readonly={!available || record.isReply} />
              </div>
            </div>
            <div>
              {#if record.bodyEditable === false}<p class="artifact-note">{t('unsupportedBody')}</p>{/if}
              <MailDraftBody body={initialBody} attachments={record.attachments} readonly={!available || record.bodyEditable === false}
                onInput={savedBody} />
            </div>
            {#if existing.length || additions.length}
              <section class="attachment-list" aria-label={t('attachments')}>
                {#each existing as file (file.id)}
                  <div class="attachment">
                    <Icon name="attachment" /><span title={file.name}>{file.name}</span><small>{size(file)}</small>
                    <button type="button" class="artifact-btn quiet" disabled={!available || writing || Boolean(file.inline)}
                      aria-label={t('removeAttachment', {name:file.name})} onclick={() => {
                        removals = [...removals, file.id];
                        error = undefined;
                      }}><Icon name="close" /></button>
                  </div>
                {/each}
                {#each additions as file (file.id)}
                  <div class="attachment">
                    <Icon name="attachment" /><span title={file.name}>{file.name}</span><small>{size(file)}</small>
                    <button type="button" class="artifact-btn quiet" disabled={!available || writing}
                      aria-label={t('removeAttachment', {name:file.name})} onclick={() => {
                        additions = additions.filter(value => value.id !== file.id);
                        error = undefined;
                      }}><Icon name="close" /></button>
                  </div>
                {/each}
              </section>
            {/if}
            <div class="artifact-actions attachment-actions">
              <input type="file" multiple hidden bind:this={uploader} onchange={upload} />
              <button type="button" class="artifact-btn quiet" disabled={!available || writing} onclick={() => uploader?.click()}>
                <Icon name="attachment" />{t('upload')}
              </button>
              <button type="button" class="artifact-btn quiet" disabled={!available || writing} onclick={() => picking = true}>
                <Icon name="artifacts" />{t('fromLibrary')}
              </button>
            </div>
            {#if record.canEdit !== false}
              <ArtifactAsk onAsk={ask} disabled={locked || writing || conflict || record.bodyEditable === false} />
            {/if}
            <footer class="draft-footer">
              {#if !record.canSend}<p class="artifact-note">{t('noSendPermission')}</p>{/if}
              {#if invalidAddress}<p class="artifact-note" role="status">{t('invalidAddress')}</p>{/if}
              <div class="artifact-actions">
                <small aria-live="polite" class="artifact-note">{writing ? t('saving') : dirty ? t('unsaved') : t('saved')}</small>
                <div class="artifact-end artifact-actions">
                  {#if mailbox}
                    <a href={mailbox} class="artifact-btn quiet" target="_blank" rel="noopener noreferrer"><Icon name="external" />{t('openMailbox')}</a>
                  {/if}
                  <button type="button" class="artifact-btn primary" disabled={!canSend} title={canSend || writing || sending ? undefined
                    : t(record.canSend ? invalidAddress ? 'invalidAddress' : 'missingRecipients' : 'noSendPermission')} onclick={send}>
                    <Icon name="send" />{t(sending ? 'sending' : 'send')}
                  </button>
                </div>
              </div>
            </footer>
          </div>
        </div>
      {/if}
    {/snippet}
    {#snippet tools()}
      <ArtifactLink target={() => ({kind: 'email_draft', accountId, draftId, title: record?.subject})} />
    {/snippet}
  </ArtifactColumns>

<style>
  .mail-draft,.mail-form{display:grid;grid-template-columns:minmax(0,1fr);gap:10px;min-width:0}
  .mail-form[hidden]{display:none}
  .mail-fields{display:grid}
  .mail-row{display:flex;min-height:44px;align-items:center;gap:10px;border-bottom:1px solid var(--agent-border-soft);font-size:14px}
  .mail-row > label,.mail-row > span{flex:0 0 54px;color:var(--agent-text-muted);font-size:13px}
  .mail-row input,.mail-row strong{flex:1;min-width:0;color:var(--agent-text);font:inherit;background:none;border:none;padding:5px 0;overflow-wrap:anywhere}
  .mail-row input{min-height:38px;font-size:16px}
  .mail-row small{color:var(--agent-text-muted);font-size:12px}
  .mail-row .artifact-btn{padding-inline:6px}
  .attachment-list{display:flex;flex-wrap:wrap;gap:6px}
  .attachment{display:flex;align-items:center;gap:6px;min-width:0;max-width:100%;background:var(--agent-surface);
    border-radius:10px;padding:2px 5px 2px 10px;color:var(--agent-text);font-size:13px}
  .attachment > span{min-width:0;overflow:hidden;text-overflow:ellipsis;white-space:nowrap}
  .attachment small{color:var(--agent-text-muted);white-space:nowrap}
  .attachment :global(svg){width:15px;height:15px;flex:none}
  .attachment .artifact-btn{min-width:30px;min-height:30px;padding:2px}
  .attachment-actions{gap:2px}
  .draft-footer{border-top:1px solid var(--agent-border-soft);padding-top:7px}
  .draft-footer .artifact-note{padding:3px 0}
  .picker-title h3{font-size:15px;margin:0}
  .picker-title{margin-bottom:8px}
  .send-status p{font-size:14px}
  @media(max-width:480px){
    .mail-row{gap:7px}
    .mail-row > label,.mail-row > span{flex-basis:45px}
    .mail-row .artifact-btn{font-size:12px}
  }
</style>
