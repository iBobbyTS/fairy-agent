<script lang="ts">
  import ArtifactDocument from './ArtifactDocument.svelte';
  import ArtifactFile from './ArtifactFile.svelte';
  import ArtifactList from './ArtifactList.svelte';
  import MailDraftArtifact from './MailDraftArtifact.svelte';
  import Icon from './Icon.svelte';
  import {ArtifactError, loadArtifact, loadDraft, type ArtifactEdit, type ArtifactTarget} from './artifact-api.ts';
  import {documentName} from './artifact-names.ts';
  import {artifactTabKey} from './artifact-tabs.ts';
  import {artifactText} from './i18n/artifacts.ts';
  import {language, translate} from './i18n/index.ts';

  let {targets, active, preview, desktop, creating = false, page = false, onSelect = () => {}, onClose, onOpen, onCloseCreating, onCloseAll, onEdit, onChange, toolsOpen = false, onToolsChange = () => {}}: {
    targets: ArtifactTarget[];
    active: number;
    // The index of the one tab a single click opened for now, when there is one.
    preview?: number;
    desktop: boolean;
    creating?: boolean;
    // The artifact page: this is the main column beside the list. Desktop always shows it, and the phone header returns to the list.
    page?: boolean;
    onSelect?: (target: ArtifactTarget) => void;
    onClose: (target: ArtifactTarget) => void;
    onOpen: (target: ArtifactTarget, preview?: boolean) => void;
    onCloseCreating: () => void;
    onCloseAll: () => void;
    onEdit: (edit: ArtifactEdit) => void;
    // Called after a save, and with renamed after a name was changed, so the list shows it at once.
    onChange: (renamed?: boolean) => void;
    // Whether the tools column shows beside an artifact. One state serves every open artifact.
    toolsOpen?: boolean;
    onToolsChange?: (open: boolean) => void;
  } = $props();

  let t = $derived((key: keyof typeof artifactText, values?: Record<string, string>) =>
    translate($language, artifactText[key], values));
  let resolved = $state<Record<string, {title?: string; unavailable?: boolean}>>({});
  type Editor = {
    requestClose: () => void;
    canReplace?: () => Promise<boolean>;
    readyToLeave?: () => boolean;
    openRevision?: (revisionId?: string) => Promise<boolean>;
  };
  let editors = $state<Record<string, Editor>>({});
  let creatingEditor = $state<ReturnType<typeof ArtifactDocument>>();
  let picking = $state(false);
  let dialog = $state<HTMLDialogElement>();
  let tabList = $state<HTMLDivElement>();
  const resolving = new Set<string>();
  let current = $derived(targets[active]);
  // The button of the tools column stands in the bar of the panel, above the content: at the end of the tab bar, or
  // in the header on a phone. Where the tools open as a sheet, it opens the sheet of the artifact that is shown.
  let sheet = $state<string>();
  let compact = $state<Record<string, boolean>>({});
  // The name given to a document that is being created, until it is closed and opened from the list.
  let creatingTitle = $state<string>();
  let creatingLabel = $derived(creatingTitle ? documentName(creatingTitle) : t('newDocument'));
  let shownKey = $derived(creating ? 'creating' : current ? artifactTabKey(current) : undefined);
  let sideBySide = $derived(Boolean(shownKey && !compact[shownKey]));
  let toolsShown = $derived(sideBySide ? toolsOpen : sheet === shownKey);

  $effect(() => {
    if (!creating) creatingTitle = undefined;
  });
  // The artifact page has the list beside its main column, so its tab bar has no add button and is not shown without a tab.
  let untabbed = $derived(page && !creating && !targets.length);

  $effect(() => {
    for (const target of targets) resolveTarget(target);
  });

  $effect(() => {
    const element = dialog;
    if (!element) return;
    if (!element.open) element.showModal();
    return () => {
      if (element.open) element.close();
    };
  });

  $effect(() => {
    // Keep the active tab in view when a new artifact opens at the end of a full tab bar.
    void active;
    void creating;
    tabList?.querySelector<HTMLElement>('[aria-selected="true"]')?.scrollIntoView({block: 'nearest', inline: 'nearest'});
  });

  async function resolveTarget(target: ArtifactTarget) {
    const key = artifactTabKey(target);
    if (resolving.has(key) || resolved[key]) return;
    if (target.kind === 'email_draft') {
      // Draft titles come from the draft itself, but a stored title avoids a connector round trip.
      resolved = {...resolved, [key]: target.title ? {title: target.title} : {}};
      if (target.title) return;
    }
    resolving.add(key);
    try {
      if (target.kind === 'email_draft') {
        const result = await loadDraft(target.accountId, target.draftId);
        resolved = {...resolved, [key]: result.draft?.subject ? {title: result.draft.subject} : {}};
      } else {
        const value = await loadArtifact(target.id, target.revisionId);
        // A save can report the merged title before this initial lookup returns.
        if (target.kind === 'document' && resolved[key]) return;
        resolved = {...resolved, [key]: {title: value.title}};
      }
    } catch (reason) {
      if (target.kind === 'document' && resolved[key]) return;
      resolved = {...resolved, [key]: reason instanceof ArtifactError && reason.status === 404 ? {unavailable: true} : {}};
    }
  }

  // The name a tab carries is the one the artifact last reported, as it is the one a rename changed. A document is
  // named with the extension of a Markdown file, which the title it is stored with does not always keep.
  function targetTitle(target: ArtifactTarget | undefined) {
    if (!target) return t('library');
    const title = resolved[artifactTabKey(target)]?.title || target.title;
    return title ? (target.kind === 'document' ? documentName(title) : title) : t(target.kind);
  }

  function toggleTools() {
    if (!shownKey) return;
    if (sideBySide) onToolsChange(!toolsOpen);
    else sheet = toolsShown ? undefined : shownKey;
  }

  // What an artifact needs for its tools: the state of the column that every artifact shares, and the sheet and the
  // layout of its own.
  function toolsFor(key: string) {
    return {
      toolsOpen, onToolsChange,
      sheet: sheet === key,
      onSheetChange: (open: boolean) => { sheet = open ? key : undefined; },
      onLayout: (value: boolean) => { if (compact[key] !== value) compact = {...compact, [key]: value}; },
    };
  }

  function renamed(key: string, title: string) {
    resolved = {...resolved, [key]: {title}};
  }

  function targetIcon(target: ArtifactTarget): 'mail' | 'artifact-file' | 'artifact-document' {
    return target.kind === 'email_draft' ? 'mail' : target.kind === 'file' ? 'artifact-file' : 'artifact-document';
  }

  // A click on a card is a new request, even if an earlier click named the same revision: the editor may
  // since have returned to latest. Pinning the tab itself is not a request to navigate.
  export async function prepareOpen(target: ArtifactTarget, replacing?: ArtifactTarget) {
    const pending = replacing ? editors[artifactTabKey(replacing)]?.canReplace?.()
      : target.kind === 'document' && !targets.includes(target)
        ? editors[artifactTabKey(target)]?.openRevision?.(target.revisionId) : undefined;
    if (pending && !await pending) return false;
    return !creating || !creatingEditor || creatingEditor.canReplace();
  }

  // A module switch unmounts every tab, not just the one on screen. Wait for their writers
  // together, then check again in case the user typed while another document was saving.
  export function settleDocuments() {
    const documents = targets.filter(target => target.kind === 'document');
    return Promise.all([creatingEditor?.canReplace(),
      ...documents.map(target => editors[artifactTabKey(target)]?.canReplace?.())]);
  }

  export function canLeave() {
    if (creatingEditor && !creatingEditor.readyToLeave()) return false;
    const blocked = targets.find(target => target.kind === 'document' && editors[artifactTabKey(target)]?.readyToLeave?.() === false);
    if (!blocked) return true;
    picking = false;
    if (creating) onCloseCreating();
    onSelect(blocked);
    return false;
  }

  function close(target: ArtifactTarget) {
    const key = artifactTabKey(target);
    const index = targets.findIndex(item => artifactTabKey(item) === key);
    if ((!creating && index === active || target.kind === 'document') && editors[key]) editors[key].requestClose();
    else onClose(target);
  }

  function pick(target: ArtifactTarget, preview?: boolean) {
    picking = false;
    onOpen(target, preview);
  }

  function closeCreating() {
    if (creatingEditor) creatingEditor.requestClose();
    else onCloseCreating();
  }

  // The button beside the tools button in the artifact page's tab bar closes every tab, each as its own close button
  // does. An unsaved document keeps its tab even when a different tab is visible.
  function closeAll() {
    for (const target of targets) close(target);
    if (creating) closeCreating();
  }

  // Both phone layouts must let the editor finish saving or ask about an unsaved draft.
  function leave() {
    picking = false;
    const editor = current && editors[artifactTabKey(current)];
    if (creating && creatingEditor) closeCreating();
    else if (creating) onCloseCreating();
    else if (editor) editor.requestClose();
    else onCloseAll();
  }
</script>

{#snippet toolsButton(header: boolean)}
  {#if shownKey && !picking}
    <button type="button" class="{header ? 'panel-action' : 'tab-new'} tools-toggle" aria-expanded={toolsShown}
      aria-haspopup={sideBySide ? undefined : 'dialog'}
      aria-label={t(toolsShown ? 'hideTools' : 'showTools')} title={t(toolsShown ? 'hideTools' : 'showTools')}
      onclick={toggleTools}><Icon name="tools" /></button>
  {/if}
{/snippet}

{#snippet body()}
  <div class="artifact-body">
    {#if creating}
      <div class="artifact-pane" role="tabpanel" aria-label={creatingLabel}>
        <ArtifactDocument bind:this={creatingEditor} onClose={onCloseCreating} onEdit={onEdit} {onChange} {...toolsFor('creating')}
          onTitle={title => creatingTitle = title} />
      </div>
    {/if}
    <div class="artifact-panes" hidden={picking || creating}>
      {#each targets as target, index (artifactTabKey(target))}
        {@const key = artifactTabKey(target)}
        <div class="artifact-pane" role="tabpanel" aria-label={targetTitle(target)} hidden={index !== active}>
          {#if resolved[key]?.unavailable}
            <div class="artifact-unavailable" role="status">
              <p>{t('artifactUnavailable')}</p>
              <button type="button" class="artifact-btn" onclick={() => close(target)}>{t('close')}</button>
            </div>
          {:else if target.kind === 'email_draft'}
            <MailDraftArtifact bind:this={editors[key]} accountId={target.accountId} draftId={target.draftId}
              onClose={() => onClose(target)} onEdit={onEdit} {onChange} {...toolsFor(key)} />
          {:else if target.kind === 'file'}
            <ArtifactFile bind:this={editors[key]} id={target.id} revisionId={target.revisionId} {...toolsFor(key)} {onChange}
              onClose={() => onClose(target)} onEdit={onEdit} onTitle={title => renamed(key, title)} />
          {:else}
            <ArtifactDocument bind:this={editors[key]} id={target.id} revisionId={target.revisionId}
              onClose={() => onClose(target)} onEdit={onEdit} {onChange} {...toolsFor(key)}
              onTitle={title => renamed(key, title)} />
          {/if}
        </div>
      {/each}
    </div>
    {#if page && !creating && !picking && !targets.length}
      <div class="artifact-empty" role="status">
        <p>{t('nothingOpen')}</p>
      </div>
    {/if}
    {#if picking}
      <div class="artifact-picker">
        <ArtifactList embedded onOpen={pick} />
      </div>
    {/if}
  </div>
{/snippet}

{#if desktop}
  <aside class="artifact-panel" class:page class:untabbed aria-label={t('openArtifacts')}>
    {#if !untabbed}
      <div class="artifact-tabbar">
        <div class="artifact-tabs" role="tablist" aria-label={t('openArtifacts')} bind:this={tabList}>
          {#each targets as target, index (artifactTabKey(target))}
            <div class="artifact-tab" class:active={!creating && index === active} class:preview={!creating && index === preview}>
              <button type="button" role="tab" aria-selected={!creating && index === active} title={targetTitle(target)}
                onclick={() => onSelect(target)} ondblclick={() => onOpen(target, false)}>
                <Icon name={targetIcon(target)} /><span>{targetTitle(target)}</span>
              </button>
              <button type="button" class="tab-close" aria-label={t('closeTab', {name: targetTitle(target)})}
                title={t('closeTab', {name: targetTitle(target)})} onclick={() => close(target)}><Icon name="close" /></button>
            </div>
          {/each}
          {#if creating}
            <div class="artifact-tab active">
              <span class="artifact-tab-label"><Icon name="artifact-document" /><span>{creatingLabel}</span></span>
              <button type="button" class="tab-close" aria-label={t('closeTab', {name: creatingLabel})}
                title={t('closeTab', {name: creatingLabel})} onclick={closeCreating}><Icon name="close" /></button>
            </div>
          {/if}
        </div>
        {#if !page}
          <button type="button" class="tab-new" aria-expanded={picking}
            aria-label={t(picking ? 'close' : 'openArtifact')} title={t(picking ? 'close' : 'openArtifact')}
            onclick={() => picking = !picking}><Icon name={picking ? 'close' : 'add'} /></button>
        {/if}
        {#if page && (targets.length || creating)}
          <button type="button" class="tab-new" aria-label={t('closeAllTabs')} title={t('closeAllTabs')}
            onclick={closeAll}><Icon name="close-all" /></button>
        {/if}
        {@render toolsButton(false)}
      </div>
    {/if}
    {@render body()}
  </aside>
{:else if page}
  <section class="artifact-panel-mobile page" aria-labelledby="artifact-panel-heading">
    <header class="artifact-panel-header">
      <button type="button" class="panel-action" aria-label={t('backToLibrary')} title={t('backToLibrary')}
        onclick={leave}><Icon name="back" /></button>
      <h2 id="artifact-panel-heading" title={creating ? creatingLabel : targetTitle(current)}>
        {creating ? creatingLabel : targetTitle(current)}
      </h2>
      {@render toolsButton(true)}
    </header>
    {@render body()}
  </section>
{:else}
  <dialog class="artifact-panel-mobile" bind:this={dialog} aria-labelledby="artifact-panel-heading"
    oncancel={event => { event.preventDefault(); leave(); }}>
    <header class="artifact-panel-header">
      <h2 id="artifact-panel-heading" title={picking ? t('pickArtifact') : creating ? creatingLabel : targetTitle(current)}>
        {picking ? t('pickArtifact') : creating ? creatingLabel : targetTitle(current)}
      </h2>
      <button type="button" class="panel-action" aria-expanded={picking}
        aria-label={t(picking ? 'close' : 'openArtifact')} title={t(picking ? 'close' : 'openArtifact')}
        onclick={() => picking = !picking}><Icon name={picking ? 'close' : 'add'} /></button>
      {@render toolsButton(true)}
      <button type="button" class="panel-action" aria-label={t('close')} title={t('close')}
        onclick={leave}><Icon name="close" /></button>
    </header>
    {@render body()}
  </dialog>
{/if}

<style>
  .artifact-panel{
    display:grid;grid-template-rows:auto minmax(0,1fr);min-width:0;min-height:0;
    border-inline-start:1px solid var(--agent-border);background:var(--agent-page);
  }
  /* The artifact page fills the main column, so it has no dividing border and keeps editing to a readable width. */
  .artifact-panel.page{flex:1;border-inline-start:0}
  .artifact-panel.untabbed{grid-template-rows:minmax(0,1fr)}
  .artifact-panel.page .artifact-panes,.artifact-panel.page .artifact-body > .artifact-pane,
  .artifact-panel.page .artifact-empty{width:min(100%,62rem);margin-inline:auto}
  .artifact-tabbar{
    display:flex;align-items:center;gap:6px;min-width:0;padding:6px 8px;
    border-bottom:1px solid var(--agent-border-soft);
  }
  .artifact-tabs{display:flex;align-items:center;gap:4px;flex:1;min-width:0;overflow-x:auto;scrollbar-width:thin}
  .artifact-tab{display:flex;align-items:center;flex:none;max-width:230px;border-radius:9px;background:var(--agent-surface)}
  .artifact-tab.active{background:var(--agent-selected)}
  .artifact-tab [role=tab]{
    display:flex;align-items:center;gap:6px;min-width:0;max-width:190px;padding:7px 4px 7px 9px;border:0;border-radius:9px 0 0 9px;
    background:none;color:var(--agent-text-muted);font:inherit;font-size:13px;text-align:start;cursor:pointer;
  }
  .artifact-tab.active [role=tab]{color:var(--agent-text);font-weight:600}
  /* A tab a single click opened for now is named in italic, as a tab another file will take the place of. */
  .artifact-tab.preview [role=tab]{font-style:italic}
  .artifact-tab [role=tab] span,.artifact-tab-label span{min-width:0;overflow:hidden;text-overflow:ellipsis;white-space:nowrap}
  .artifact-tab-label{
    display:flex;align-items:center;gap:6px;min-width:0;max-width:190px;padding:7px 4px 7px 9px;
    color:var(--agent-text);font-size:13px;font-weight:600;
  }
  .artifact-tab-label :global(svg){width:16px;height:16px;flex:none}
  .artifact-tab :global(svg){width:16px;height:16px;flex:none}
  .tab-close{
    display:grid;place-items:center;flex:none;width:26px;height:26px;margin-inline-end:3px;padding:0;
    border:0;border-radius:7px;background:transparent;color:var(--agent-text-muted);cursor:pointer;
  }
  .tab-close:hover,.panel-action:hover,.tab-new:hover{background:var(--agent-hover);color:var(--agent-text)}
  .tab-close :global(svg){width:14px;height:14px}
  .tab-new{
    display:grid;place-items:center;flex:none;width:32px;height:32px;padding:0;border:0;border-radius:9px;
    background:var(--agent-surface);color:var(--agent-text-muted);cursor:pointer;
  }
  .tab-new :global(svg),.panel-action :global(svg){width:18px;height:18px}
  /* The button names no tool, so whether the tools are open is what its look says. */
  .tools-toggle[aria-expanded=true]{background:var(--agent-selected);color:var(--agent-text)}
  .artifact-body{
    display:flex;flex-direction:column;min-height:0;overflow:auto;overscroll-behavior:contain;
    padding:clamp(12px,3vw,23px) max(16px,env(safe-area-inset-right)) calc(16px + env(safe-area-inset-bottom)) max(16px,env(safe-area-inset-left));
  }
  /* A pane is as tall as the body, so an artifact that is shorter than the page can still fill it. */
  .artifact-panes{display:flex;flex-direction:column;flex:1;min-width:0;min-height:0}
  .artifact-pane{display:flex;flex-direction:column;flex:1 0 auto;min-width:0}
  .artifact-panes[hidden],.artifact-pane[hidden]{display:none}
  .artifact-unavailable{display:grid;gap:10px;justify-items:start;padding:16px 0;color:var(--agent-text-muted)}
  .artifact-unavailable p{margin:0;font-size:14px}
  .artifact-empty{
    display:grid;flex:none;justify-items:center;align-content:center;min-height:min(46vh,360px);padding:24px;
    color:var(--agent-text-muted);text-align:center;
  }
  .artifact-empty p{margin:0;font-size:15px}
  .artifact-picker{flex:none;min-width:0}
  .artifact-panel-mobile[open]{
    position:fixed;inset:var(--vv-top,0px) 0 auto auto;margin:0;display:grid;grid-template-rows:auto minmax(0,1fr);
    width:100%;max-width:none;height:var(--vvh,100dvh);max-height:none;padding:0;border:0;
    background:var(--agent-page);color:var(--agent-text);overflow:hidden;
  }
  .artifact-panel-mobile::backdrop{background:color-mix(in srgb,var(--agent-scrim) 52%,transparent)}
  /* The phone artifact page is the content itself, under the list, rather than a dialog over a conversation. */
  .artifact-panel-mobile.page{display:flex;flex-direction:column;flex:1;min-width:0;min-height:0;color:var(--agent-text)}
  .artifact-panel-mobile.page .artifact-body{flex:1}
  .artifact-panel-header{
    display:flex;align-items:center;gap:6px;
    padding:calc(6px + env(safe-area-inset-top)) max(10px,env(safe-area-inset-right)) 6px max(16px,env(safe-area-inset-left));
    border-bottom:1px solid var(--agent-border-soft);
  }
  .artifact-panel-header h2{
    flex:1;min-width:0;margin:0;overflow:hidden;text-overflow:ellipsis;white-space:nowrap;
    font-size:17px;font-weight:650;line-height:1.3;
  }
  .panel-action{
    display:grid;place-items:center;flex:none;width:40px;height:40px;padding:0;border:0;border-radius:11px;
    background:transparent;color:var(--agent-text);cursor:pointer;
  }
</style>
