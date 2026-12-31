<script lang="ts">
  import {scheduleText, translate, type Language, type ScheduleTarget} from './schedule.ts';
  // Where each occurrence of a scheduled task runs: in an Assistant, in an existing chat, or in a new chat that the
  // task names and files. The chats and the groups and projects come from Chat, through the routes the Portal already
  // exposes.
  let {target = $bindable(), assistantId, assistants, oncomplete, locale, chatBase, read, defaultTitle = ''}: {
    target: ScheduleTarget;
    // The Assistant that owns this rule, which is the default place to run.
    assistantId?: string;
    locale: Language;
    chatBase: string;
    defaultTitle?: string;
    read: <T>(path: string) => Promise<T>;
    assistants: {id: string; name: string}[];
    // Whether the place that is chosen is complete, so the form knows when it can be saved.
    oncomplete?: (complete: boolean) => void;
  } = $props();
  const t = (key: keyof typeof scheduleText) => translate(locale, scheduleText[key]);
  type Place = 'here' | 'assistant' | 'thread' | 'new_chat';
  // The form of the target, kept apart from its details so switching does not carry stale fields. It is read
  // once, when the form opens: it is where this task already runs, and a later change of Assistant must not
  // rewrite what the user chose.
  // svelte-ignore state_referenced_locally
  const initial = target;
  const filing = initial.module === 'chat' && 'title' in initial ? initial : undefined;
  // svelte-ignore state_referenced_locally
  let place = $state<Place>(initial.module === 'ambient' ? (initial.assistant_id && initial.assistant_id !== assistantId ? 'assistant' : 'here') : 'thread_id' in initial ? 'thread' : 'new_chat');
  let otherAssistant = $state(initial.module === 'ambient' ? initial.assistant_id ?? '' : '');
  let threadId = $state('thread_id' in initial ? initial.thread_id : '');
  let title = $state(filing?.title ?? '');
  const chatTitle = $derived(title.trim() || defaultTitle.trim());
  let organization = $state<'none' | 'group' | 'project'>(filing?.organization ?? 'none');
  let collectionId = $state(filing?.collection_id ?? '');

  type Collection = {id: string; kind: 'project' | 'group'; name: string};
  type Chat = {id: string; title: string; archived: boolean};
  let chats = $state.raw<Chat[]>([]);
  let collections = $state.raw<Collection[]>([]);
  let loading = $state(false);
  let error = $state(false);

  // Only fetch the chosen destination. A failed Chat lookup must not block local schedules or filing.
  const source = $derived(place === 'thread' ? 'threads' : place === 'new_chat' && organization !== 'none' ? 'collections' : undefined);
  $effect(() => {
    const kind = source;
    let current = true;
    error = false;
    loading = Boolean(kind);
    if (!kind) return;
    async function load() {
      if (kind === 'collections') {
        const rows = await read<Collection[]>(chatBase + '/collections');
        if (current) collections = rows;
        return;
      }
      const rows = new Map<string, Chat>();
      let offset = 0;
      while (current) {
        const page = await read<{items: Chat[]; next: number | null}>(chatBase + '/threads?limit=200&offset=' + offset);
        if (!current) return;
        for (const item of page.items) rows.set(item.id, item);
        if (page.next === null) break;
        if (!Number.isSafeInteger(page.next) || page.next <= offset) throw Error('Invalid chat page');
        offset = page.next;
      }
      chats = [...rows.values()];
    }
    void load().catch(() => {
      if (current) error = true;
    }).finally(() => { if (current) loading = false; });
    return () => { current = false; };
  });

  // Every change writes the whole target, so the form never sends a field of a place it left. A place that is
  // not complete yet writes nothing: the form cannot be saved until it is, and the target stays a whole one.
  $effect(() => {
    if (place === 'here') target = {module: 'ambient'};
    else if (place === 'assistant' && otherAssistant) target = {module: 'ambient', assistant_id: otherAssistant};
    else if (place === 'thread' && threadId) target = {module: 'chat', thread_id: threadId};
    else if (place === 'new_chat' && chatTitle) {
      target = {module: 'chat', title: chatTitle, organization,
        ...(organization !== 'none' && collectionId ? {collection_id: collectionId} : {})};
    }
  });

  const choices = $derived(collections.filter(item => item.kind === (organization === 'project' ? 'project' : 'group')));
  const liveChats = $derived(chats.filter(item => !item.archived));
  // The task cannot be saved until the place it names is complete.
  const complete = $derived(place === 'here' || (place === 'assistant' && assistants.some(item => item.id === otherAssistant && item.id !== assistantId)) ||
    (!loading && !error && ((place === 'thread' && liveChats.some(item => item.id === threadId)) ||
    (place === 'new_chat' && Boolean(chatTitle) && (organization === 'none' || choices.some(item => item.id === collectionId))))));
  $effect(() => { oncomplete?.(complete); });
</script>

<label class="setting-field"><span>{t('runsWhere')}</span>
  <select value={place} onchange={event => { place = event.currentTarget.value as Place; }}>
    {#if assistantId}<option value="here">{t('runsHere')}</option>{/if}
    {#if assistants.some(item => item.id !== assistantId) || place === 'assistant'}<option value="assistant">{t(assistantId ? 'runsInAssistant' : 'assistant')}</option>{/if}
    <option value="thread">{t('runsInChat')}</option>
    <option value="new_chat">{t('newChatEveryRun')}</option>
  </select>
</label>
{#if place === 'assistant'}
  <label class="setting-field"><span>{t('assistant')}</span>
    <select required bind:value={otherAssistant}>
      <option value="" disabled>{t('chooseAssistant')}</option>
      {#each assistants.filter(item => item.id !== assistantId) as item (item.id)}
        <option value={item.id}>{item.name}</option>
      {/each}
    </select>
  </label>
{:else if place === 'thread'}
  <label class="setting-field"><span>{t('chat')}</span>
    <select required bind:value={threadId}>
      <option value="" disabled>{loading ? t('loadingChats') : t('chooseChat')}</option>
      {#each liveChats as item (item.id)}<option value={item.id}>{item.title}</option>{/each}
    </select>
  </label>
  {#if !loading && !liveChats.length && !error}<p class="setting-hint">{t('noChats')}</p>{/if}
{:else if place === 'new_chat'}
  <label class="setting-field"><span>{t('chatTitle')}</span><input type="text" required={!defaultTitle} placeholder={defaultTitle} maxlength="120" bind:value={title} /></label>
  <label class="setting-field"><span>{t('fileIn')}</span>
    <select bind:value={organization} onchange={() => { collectionId = ''; }}>
      <option value="none">{t('filedNone')}</option>
      <option value="group">{t('filedGroup')}</option>
      <option value="project">{t('filedProject')}</option>
    </select>
  </label>
  {#if organization !== 'none'}
    <label class="setting-field"><span>{t(organization === 'project' ? 'project' : 'group')}</span>
      <select required bind:value={collectionId}>
        <option value="" disabled>{loading ? t('loadingChats') : t('chooseCollection')}</option>
        {#each choices as item (item.id)}<option value={item.id}>{item.name}</option>{/each}
      </select>
    </label>
  {/if}
{/if}
{#if error}<p role="alert" class="setting-feedback">{t('targetFailed')}</p>{/if}

<style>
  .setting-field {display:grid;gap:.38rem;min-width:0}
  input,select {box-sizing:border-box;width:100%;min-width:0;min-height:2.35rem;font:inherit;color:inherit;background:var(--agent-page);border:1px solid var(--agent-border);border-radius:.5rem;padding:.4rem .6rem}
  select {text-overflow:ellipsis}
  .setting-feedback {color:light-dark(#a12323, #ffb4ae)}
  p {margin:0}
</style>
