<script lang="ts" module>
  import type { Collection, Thread } from './api';

  export type OrganizerAction =
    | { type: 'create' }
    | { type: 'manage'; collection: Collection }
    | { type: 'move' | 'rename' | 'delete-thread'; thread: Thread };
</script>

<script lang="ts">
  import { t } from './i18n';
  import { chatText } from './locale-text';
  import { onMount, untrack } from 'svelte';
  import { messageOf, request } from './api';

  let { action, collections, threads, base, onClose, onSaved }: {
    action: OrganizerAction;
    collections: Collection[];
    threads: Thread[];
    base: string;
    onClose: () => void;
    onSaved: (deletedThreadIds?: string[], removedCollectionId?: string) => Promise<void>;
  } = $props();

  let dialog: HTMLDialogElement;
  const collection = untrack(() => action.type === 'manage' ? action.collection : undefined);
  const thread = untrack(() => 'thread' in action ? action.thread : undefined);
  let mode = $state<OrganizerAction['type'] | 'merge' | 'split' | 'delete' | 'dissolve'>(untrack(() => action.type));
  let kind = $state<Collection['kind']>('project');
  let name = $state(collection?.name ?? thread?.title ?? '');
  let description = $state(collection?.description ?? '');
  let destination = $state(thread?.collectionId ?? '');
  let chosen = $state<string[]>([]);
  let confirmation = $state('');
  let pending = $state(false);
  let error = $state('');
  const labelId = $props.id();
  const members = $derived(threads.filter(item => item.collectionId === collection?.id));
  const collectionKind = collection?.kind ?? 'group';
  const deletionUnconfirmed = $derived(mode === 'delete' && confirmation !== collection?.name);
  const otherGroups = $derived(collections.filter(item => item.kind === 'group' && item.id !== collection?.id));
  const collectionPath = $derived(base + '/collections/' + collection?.id);
  const threadPath = $derived(base + '/threads/' + thread?.id);
  const titles = $derived({
    create: $t(chatText.newCollection), manage: $t(collectionKind === 'project' ? chatText.manageProject : chatText.manageGroup),
    move: $t(chatText.moveChat), merge: $t(chatText.mergeGroup), split: $t(chatText.splitGroup),
    delete: $t(collectionKind === 'project' ? chatText.deleteProject : chatText.deleteGroup), dissolve: $t(collectionKind === 'project' ? chatText.dissolveProject : chatText.dissolveGroup),
    rename: $t(chatText.renameChat), 'delete-thread': $t(chatText.deleteChat),
  });

  onMount(() => {
    dialog.showModal();
  });

  function changeMode(next: typeof mode) {
    mode = next;
    name = next === 'split' ? '' : collection?.name ?? '';
    description = next === 'split' ? '' : collection?.description ?? '';
    destination = '';
    chosen = [];
    confirmation = '';
    error = '';
  }

  async function submit(event: SubmitEvent) {
    event.preventDefault();
    if (pending || deletionUnconfirmed) return;
    pending = true;
    error = '';
    try {
      let deletedThreadIds: string[] | undefined;
      let removedCollectionId: string | undefined;
      if (mode === 'create') await request(base + '/collections', { kind, name, description });
      if (mode === 'manage') await request(collectionPath, { name, description }, 'PATCH');
      if (mode === 'move') await request(threadPath + '/collection',
        { collectionId: destination || null }, 'PUT');
      if (mode === 'rename') await request(threadPath, { title: name }, 'PATCH');
      if (mode === 'delete-thread' && thread) {
        await request(threadPath, undefined, 'DELETE');
        deletedThreadIds = [thread.id];
      }
      if (mode === 'merge') {
        await request(collectionPath + '/merge', { collectionId: destination });
        removedCollectionId = collection?.id;
      }
      if (mode === 'split') await request(collectionPath + '/split', { threadIds: chosen, name, description });
      if (mode === 'delete') {
        const result = await request<{ deletedThreadIds: string[] }>(collectionPath + '/delete', { name: confirmation });
        deletedThreadIds = result.deletedThreadIds;
        removedCollectionId = collection?.id;
      }
      if (mode === 'dissolve') {
        await request(collectionPath, undefined, 'DELETE');
        removedCollectionId = collection?.id;
      }
      await onSaved(deletedThreadIds, removedCollectionId);
      dialog.close();
    } catch (cause) {
      error = messageOf(cause);
    } finally {
      pending = false;
    }
  }
</script>

<dialog class="ac-organizer-dialog" aria-labelledby={labelId} bind:this={dialog} onclose={onClose}
  oncancel={event => { if (pending) event.preventDefault(); }}>
  <h2 id={labelId}>{titles[mode]}</h2>
  <form onsubmit={submit}>
    {#if mode === 'create'}
      <fieldset class="ac-organizer-kind">
        <legend>{$t(chatText.type)}</legend>
        <label><input type="radio" value="project" bind:group={kind} /> {$t(chatText.project)}</label>
        <label><input type="radio" value="group" bind:group={kind} /> {$t(chatText.group)}</label>
      </fieldset>
    {/if}
    {#if mode === 'create' || mode === 'manage' || mode === 'split'}
      <label class="ac-organizer-field">{$t(chatText.name)}<input required maxlength="80" bind:value={name} /></label>
      <label class="ac-organizer-field">{$t(chatText.description)}<textarea maxlength="500" rows="2" bind:value={description}></textarea></label>
    {/if}
    {#if mode === 'rename'}
      <label class="ac-organizer-field">{$t(chatText.name)}<input required maxlength="120" bind:value={name} /></label>
    {/if}
    {#if mode === 'move' || mode === 'merge'}
      <fieldset class="ac-organizer-choices">
        <legend>{mode === 'move' ? $t(chatText.moveTo) : $t(chatText.mergeInto)}</legend>
        {#if mode === 'move'}<label><input type="radio" value="" bind:group={destination} /> {$t(chatText.unclassified)}</label>{/if}
        {#each (mode === 'move' ? collections : otherGroups) as item (item.id)}
          <label>
            <input type="radio" value={item.id} bind:group={destination} />
            <span>{item.name}</span><small>{item.kind === 'project' ? $t(chatText.project) : $t(chatText.group)}</small>
          </label>
        {/each}
      </fieldset>
    {/if}
    {#if mode === 'split'}
      <fieldset class="ac-organizer-choices">
        <legend>{$t(chatText.chatsToMoveIntoTheNewGroup)}</legend>
        {#each members as member (member.id)}
          <label><input type="checkbox" value={member.id} bind:group={chosen} /><span>{member.title}</span></label>
        {/each}
      </fieldset>
    {/if}
    {#if mode === 'delete'}
      <p>{$t(chatText.deleteCollectionAndChats, { name: collection?.name ?? '' })}</p>
      <label class="ac-organizer-field">{$t(chatText.confirmCollectionName, { kind: $t(collectionKind === 'project' ? chatText.project : chatText.group).toLowerCase() })}
        <input required maxlength="80" autocomplete="off" spellcheck="false" bind:value={confirmation} />
      </label>
    {/if}
    {#if mode === 'dissolve'}<p>{$t(chatText.dissolveCollection, { name: collection?.name ?? '' })}</p>{/if}
    {#if mode === 'delete-thread'}<p>{$t(chatText.confirmDeleteChat, { name: thread?.title ?? '' })}</p>{/if}
    {#if mode === 'merge'}<p>{$t(chatText.mergeCollectionSummary, { name: collection?.name ?? '' })}</p>{/if}
    {#if mode === 'manage' && collection}
      <div class="ac-organizer-tools">
        {#if collectionKind === 'group'}
          <button class="ac-subtle" type="button" disabled={pending || !otherGroups.length} onclick={() => changeMode('merge')}>{$t(chatText.merge)}</button>
          <button class="ac-subtle" type="button" disabled={pending || members.length < 2} onclick={() => changeMode('split')}>{$t(chatText.split)}</button>
        {/if}
        <button class="ac-subtle" type="button" disabled={pending} onclick={() => changeMode('dissolve')}>{titles.dissolve}</button>
        <button class="ac-subtle ac-organizer-danger" type="button" disabled={pending} onclick={() => changeMode('delete')}>{$t(chatText.delete)}</button>
      </div>
    {/if}
    {#if error}<p role="alert">{error}</p>{/if}
    <div class="ac-organizer-footer">
      {#if mode === 'split' || mode === 'merge' || mode === 'delete' || mode === 'dissolve'}
        <button class="ac-subtle" type="button" disabled={pending} onclick={() => changeMode('manage')}>{$t(chatText.back)}</button>
      {/if}
      <button class="ac-subtle" type="button" disabled={pending} onclick={() => dialog.close()}>{$t(chatText.cancel)}</button>
      <button class="ac-organizer-submit" class:ac-organizer-danger={mode === 'delete'} type="submit"
        disabled={pending || deletionUnconfirmed || (mode === 'merge' && !destination) ||
        (mode === 'split' && (!chosen.length || chosen.length >= members.length))}>
        {mode === 'move' ? $t(chatText.move) : mode === 'merge' ? $t(chatText.mergeGroups) : mode === 'create' ? $t(chatText.create) :
          mode === 'manage' || mode === 'rename' ? $t(chatText.save) : titles[mode]}
      </button>
    </div>
  </form>
</dialog>
