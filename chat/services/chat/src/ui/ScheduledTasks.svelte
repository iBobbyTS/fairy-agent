<script lang="ts">
  import { language, t } from './i18n';
  import { chatText } from './locale-text';
  import { onMount } from 'svelte';
  import TimeText from '@agent/ui/TimeText.svelte';
  import ScheduleFields from '@agent/ui/ScheduleFields.svelte';
  import ScheduleTargetFields from '@agent/ui/ScheduleTarget.svelte';
  import { describeSchedule, formTarget, newSchedule, ownerLabel, runStatus, scheduleInput, scheduleText, taskKey, taskTarget,
    type ManagedTask as ScheduledTask, type Schedule, type ScheduleTarget, type TaskList } from '@agent/ui/schedule.ts';
  import { messageOf, request } from './api';
  import { chatTitle, collectionNames } from './chat-places';
  import { describeTaskTarget, type TaskPlaces } from './scheduled-target';
  import { ambientAssistantsPath, assistantNamesOf } from './ambient-assistants';

  let { base, openChat }: { base: string; openChat?: (id: string) => void } = $props();

  const path = $derived(base + '/tasks');
  // Portal exposes the Ambient assistant list next to Chat. Standalone Chat has no such route.
  const assistantsPath = $derived(ambientAssistantsPath(base));
  let assistantNames = $state.raw<Record<string, string>>({});
  const assistants = $derived(Object.entries(assistantNames).map(([id, name]) => ({ id, name })));
  let assistantsRequested = false;
  let unavailable = $state<TaskList['unavailable']>();
  let targetComplete = $state(false);
  let entries = $state<ScheduledTask[]>([]);
  let selectedId = $state<string | null>(null);
  let selected = $derived(entries.find(task => taskKey(task) === selectedId));
  let loaded = $state(false);
  let pending = $state(false);
  let error = $state('');
  let confirming = $state<string | null>(null);
  let form = $state<{ id?: string; name: string; prompt: string; schedule: Schedule; target: ScheduleTarget; assistantId?: string } | null>(null);
  let version = 0;

  async function loadAssistantNames() {
    if (assistantsRequested) return;
    assistantsRequested = true;
    try {
      assistantNames = assistantNamesOf(await request<unknown>(assistantsPath, undefined, 'GET', AbortSignal.timeout(5000)));
    } catch {
      assistantsRequested = false;
      // The target keeps its assistant ID when there is no Ambient API to ask.
    }
  }

  // The names of the project, group or chat the selected task names by ID. Two tasks that differ only there read
  // apart once they are read; a lookup that fails leaves the ID in place of the name.
  let places = $state.raw<TaskPlaces>({});
  let placeRequest = 0;
  let placeKey = '';
  $effect(() => {
    const target = selected?.target;
    const api = base;
    const key = target ? JSON.stringify([selected?.id, target]) : '';
    if (key === placeKey) return;
    placeKey = key;
    places = {};
    if (!target) return;
    const version = ++placeRequest;
    const settle = (value: TaskPlaces) => { if (version === placeRequest) places = value; };
    if (target.kind === 'new_chat' && target.organization !== 'none') {
      const id = target.collectionId;
      void collectionNames(api).then(names => settle({ collectionName: names[id] ?? null }), () => settle({ collectionName: null }));
    } else if (target.kind === 'thread') {
      void chatTitle(api, target.threadId).then(title => settle({ chatTitle: title }), () => settle({ chatTitle: null }));
    }
  });

  function owner(task: ScheduledTask) {
    return ownerLabel(task, assistantNames[task.assistantId ?? '']);
  }

  async function refresh(signal?: AbortSignal) {
    const requestVersion = ++version;
    try {
      const result = await request<TaskList>(path + '/all', undefined, 'GET', signal);
      if (requestVersion !== version) return;
      unavailable = result.unavailable;
      entries = result.tasks;
      if (entries.some(task => task.owner === 'ambient' || task.target.kind === 'ambient')) void loadAssistantNames();
      if (selectedId && !entries.some(task => taskKey(task) === selectedId) && !form) selectedId = null;
      loaded = true;
    } catch (cause) {
      if (!signal?.aborted && requestVersion === version) error = messageOf(cause);
    }
  }

  onMount(() => {
    const controller = new AbortController();
    void refresh(controller.signal);
    const interval = setInterval(() => {
      if (!document.hidden && !pending && !form && !confirming) void refresh(controller.signal);
    }, 5000);
    return () => {
      controller.abort();
      clearInterval(interval);
    };
  });

  function show(id: string | null) {
    selectedId = id;
    form = null;
    confirming = null;
    error = '';
  }

  function edit(task?: ScheduledTask) {
    error = '';
    confirming = null;
    void loadAssistantNames();
    targetComplete = false;
    form = task ? { id: taskKey(task), name: task.name, prompt: task.prompt, assistantId: task.assistantId,
      schedule: { ...newSchedule(), ...task.schedule }, target: formTarget(task.target) } :
      { name: '', prompt: '', schedule: newSchedule(), target: { module: 'chat', title: '', organization: 'none' } };
  }

  async function mutate(action: () => Promise<unknown>, done: () => void = () => {}) {
    if (pending) return;
    pending = true;
    error = '';
    version++;
    try {
      await action();
      done();
      await refresh();
    } catch (cause) {
      error = messageOf(cause);
      await refresh();
    } finally {
      pending = false;
    }
  }

  function save(event: SubmitEvent) {
    event.preventDefault();
    const item = form;
    if (!item || !targetComplete) return;
    const input = { name: item.name, prompt: item.prompt, schedule: scheduleInput(item.schedule),
      target: taskTarget(item.target, item.assistantId) };
    let id = item.id;
    void mutate(async () => {
      const task = await request<ScheduledTask>(path + '/' + (id ?? 'chat'), input, id ? 'PATCH' : 'POST');
      id = taskKey(task);
    }, () => show(id ?? null));
  }

  function status(task: ScheduledTask) {
    if (['running', 'queued'].includes(task.runs[0]?.status)) return runStatus($language, task.runs[0].status);
    if (task.nextRunAt !== null) return $t(chatText.scheduled);
    if (task.runs[0] && task.schedule.unit === 'once' && task.enabled) return runStatus($language, task.runs[0].status);
    return $t(chatText.paused);
  }
</script>

{#snippet chatLink(id: string, label: string)}
  <a href={'#chat/' + id} onclick={event => {
    if (openChat && !event.metaKey && !event.ctrlKey && !event.shiftKey && !event.altKey) {
      event.preventDefault();
      openChat(id);
    }
  }}>{label}</a>
{/snippet}

<section class="task-panel agent-theme" aria-label={$t(chatText.scheduledTasks)} aria-busy={pending}>
  <header>
    <h1>{$t(chatText.scheduledTasks)}</h1>
    {#if !form && !selected}
      <button type="button" class="primary" disabled={pending} onclick={() => edit()}>{$t(chatText.newTask)}</button>
    {:else if !form}
      <button type="button" disabled={pending} onclick={() => show(null)}>{$t(chatText.allTasks)}</button>
    {/if}
  </header>
  {#if unavailable}<p role="status" class="small">{$t(unavailable === 'chat' ? scheduleText.chatUnavailable : scheduleText.ambientUnavailable)}</p>{/if}
  {#if error}<p role="alert" class="error">{error}</p>{/if}
  {#if form}
    <form onsubmit={save}>
      <h3>{form.id ? $t(chatText.editTask) : $t(chatText.newTask)}</h3>
      {#if form.id && selected}<p class="small">{$t(scheduleText.owner)} · {owner(selected)}</p>{/if}
      <label>{$t(chatText.taskName)} <input bind:value={form.name} required maxlength="120" disabled={pending} /></label>
      <label>{$t(chatText.instruction)} <textarea bind:value={form.prompt} required maxlength="8000" rows="5" disabled={pending}></textarea></label>
      <fieldset disabled={pending}>
        <ScheduleFields bind:schedule={form.schedule} locale={$language}
          preview={schedule => request(path + '/preview', { schedule })} />
        <ScheduleTargetFields bind:target={form.target} assistantId={form.assistantId} {assistants}
          defaultTitle={form.id ? '' : form.name.trim()}
          locale={$language} chatBase={base} read={request} oncomplete={value => { targetComplete = value; }} />
      </fieldset>
      <footer class="form-actions">
        <button type="button" disabled={pending} onclick={() => { form = null; }}>{$t(chatText.cancel)}</button>
        <button class="primary" type="submit" disabled={pending || !targetComplete || (form.schedule.unit === 'week' && !form.schedule.weekdays?.length)}>
          {form.id ? $t(chatText.save) : $t(chatText.createTask)}
        </button>
      </footer>
    </form>
  {:else if selected}
    {@const running = ['running', 'queued'].includes(selected.runs[0]?.status)}
    {@const destination = describeTaskTarget(selected.target, $t,
      selected.target.kind === 'ambient' ? assistantNames[selected.target.assistantId] : undefined, places)}
    <article>
      <h3>{selected.name}</h3>
      <p class="small">{owner(selected)} · {status(selected)} · {describeSchedule($language, selected.schedule)}</p>
      {#if selected.nextRunAt !== null}
        <p class="small">{$t(chatText.nextRun)} <TimeText value={selected.nextRunAt} timeZone={selected.schedule.timeZone} locale={$language} /></p>
      {/if}
      <p class="small">{destination.text}{#if destination.assistantHref} · <a href={destination.assistantHref}
        title={destination.assistantId}>{destination.assistantName}</a>{/if}{#if destination.threadId} · {@render chatLink(destination.threadId, $t(chatText.openTargetChat))}{/if}</p>
      <p class="instruction">{selected.prompt}</p>
      {#if selected.sourceThreadId}{@render chatLink(selected.sourceThreadId, $t(chatText.openSourceChat))}{/if}
      {#if confirming === taskKey(selected)}
        <p>{$t(chatText.confirmDeleteTask)}</p>
        <footer>
          <button type="button" disabled={pending} onclick={() => { confirming = null; }}>{$t(chatText.cancel)}</button>
          <button type="button" class="danger" disabled={pending} onclick={() => {
            void mutate(() => request(path + '/' + confirming, undefined, 'DELETE'), () => show(null));
          }}>{$t(chatText.deleteTask)}</button>
        </footer>
      {:else}
        <footer>
          {#if selected.schedule.unit !== 'once' || selected.nextRunAt !== null || !selected.enabled}
            <button type="button" disabled={pending || running} onclick={() => {
              const { enabled } = selected!;
              void mutate(() => request(path + '/' + taskKey(selected!), { enabled: !enabled }, 'PATCH'));
            }}>{$t(selected.enabled ? chatText.pause : chatText.resume)}</button>
          {/if}
          <button type="button" disabled={pending || running} onclick={() => edit(selected)}>{$t(chatText.edit)}</button>
          <button type="button" disabled={pending || running} class="danger"
            onclick={() => { confirming = taskKey(selected!); }}>{$t(chatText.delete)}</button>
        </footer>
      {/if}
    </article>
    <h3>{$t(chatText.runHistory)}</h3>
    {#if selected.runs.length}
      <ul class="run-history">
        {#each selected.runs as run (run.id)}
          <li>
            <span>{runStatus($language, run.status)} · <TimeText value={run.startedAt ?? run.dueAt} timeZone={selected.schedule.timeZone} locale={$language} /></span>
            {#if run.threadId}{@render chatLink(run.threadId, $t(chatText.openResult))}{/if}
            {#if run.detail}<small>{run.detail}</small>{/if}
          </li>
        {/each}
      </ul>
    {:else}<p class="small">{$t(scheduleText.noRuns)}</p>{/if}
  {:else if !loaded}
    <p role="status">{error ? $t(chatText.couldNotLoadScheduledTasks) : $t(chatText.loadingTasks)}</p>
    {#if error}<button type="button" onclick={() => { error = ''; void refresh(); }}>{$t(chatText.retry)}</button>{/if}
  {:else if !entries.length}
    <p class="small">{$t(chatText.noScheduledTasks)}</p>
  {:else}
    <ul class="tasks">
      {#each entries as task (taskKey(task))}
        <li>
          <button type="button" class="task-row" onclick={() => show(taskKey(task))}>
            <span><strong>{task.name}</strong><small>{owner(task)} · {describeSchedule($language, task.schedule)}</small></span>
            <span class="small">{status(task)}</span>
          </button>
        </li>
      {/each}
    </ul>
  {/if}
</section>

<style>
  .task-panel { min-width: 0; color: var(--agent-text); }
  header, footer { display: flex; align-items: center; gap: 0.55rem; flex-wrap: wrap; }
  header { justify-content: space-between; margin-bottom: 1rem; }
  footer { margin-top: 1rem; }
  .form-actions { justify-content: flex-end; }
  h3 { margin: 0 0 .5rem; }
  header h1 { margin: 0; font-size: 1.625rem; }
  p { margin: .45rem 0; }
  ul { list-style: none; margin: 0; padding: 0; }
  button, input, textarea {
    min-width: 0;
    font: inherit;
    border: 1px solid var(--agent-border);
    color: inherit;
    background: var(--agent-page);
    border-radius: .5rem;
    padding: .4rem .65rem;
  }
  button { cursor: pointer; }
  button:hover { background: var(--agent-hover); }
  button:disabled { cursor: not-allowed; opacity: .55; }
  .primary { background: var(--agent-action); color: var(--agent-on-action); }
  .primary:hover { background: var(--agent-action-hover); }
  .danger, .error { color: light-dark(#a12323, #ffb4ae); }
  .small, small { color: var(--agent-text-muted); font-size: .85rem; overflow-wrap: anywhere; }
  .task-row, .run-history li {
    width: 100%;
    display: flex;
    align-items: baseline;
    justify-content: space-between;
    gap: .5rem;
    text-align: left;
    padding: .75rem .5rem;
    border: 0;
    border-bottom: 1px solid var(--agent-border);
    border-radius: 0;
    overflow-wrap: anywhere;
  }
  .task-row > span:first-child { display: grid; gap: .25rem; }
  .task-row > span:last-child { text-align: end; }
  form, form > label { display: grid; gap: .38rem; min-width: 0; }
  form { gap: .75rem; }
  fieldset { display: grid; min-width: 0; margin: 0; gap: .75rem; border: 0; padding: 0; }
  textarea { resize: vertical; }
  .instruction { padding: .75rem; border-radius: .45rem; background: var(--agent-surface); white-space: pre-wrap; overflow-wrap: anywhere; }
  article { margin-bottom: 1.25rem; }
  .run-history li { flex-wrap: wrap; }
  .run-history small { flex-basis: 100%; }
  a { color: var(--agent-text); text-underline-offset: .18em; }
</style>
