<script lang="ts">
  import { language, t } from './i18n';
  import { chatText } from './locale-text';
  import { onMount } from 'svelte';
  import TimeText from '@agent/ui/TimeText.svelte';
  import { Dropdown } from '@ibobbyts/svelte-ui-utils/dropdown';
  import '@ibobbyts/svelte-ui-utils/style.css';
  import { messageOf, request } from './api';
  import type { ScheduledTask, TaskSchedule } from '../host/scheduled-tasks.mjs';
  import { chatTitle, collectionNames } from './chat-places';
  import { describeTaskTarget, type TaskPlaces } from './scheduled-target';
  import { ambientAssistantsPath, assistantNamesOf } from './ambient-assistants';

  let { base, openChat }: { base: string; openChat?: (id: string) => void } = $props();

  const frequencies = $derived([{ value: 'once', label: $t(chatText.once) }, { value: 'daily', label: $t(chatText.daily) }, { value: 'weekly', label: $t(chatText.weekly) }]);
  const days = $derived.by(() => {
    const format = new Intl.DateTimeFormat($language, { weekday: 'short', timeZone: 'UTC' });
    return Array.from({ length: 7 }, (_, index) => format.format(Date.UTC(2024, 0, index + 7)));
  });
  const path = $derived(base + '/tasks');
  // Portal exposes the Ambient assistant list next to Chat. Standalone Chat has no such route.
  const assistantsPath = $derived(ambientAssistantsPath(base));
  let assistantNames = $state.raw<Record<string, string>>({});
  let assistantsRequested = false;
  let entries = $state<ScheduledTask[]>([]);
  let selectedId = $state<string | null>(null);
  let selected = $derived(entries.find(task => task.id === selectedId));
  let loaded = $state(false);
  let pending = $state(false);
  let error = $state('');
  let confirming = $state<string | null>(null);
  let form = $state<{ id?: string; name: string; prompt: string; schedule: TaskSchedule } | null>(null);
  let version = 0;

  async function loadAssistantNames() {
    if (assistantsRequested) return;
    assistantsRequested = true;
    try {
      assistantNames = assistantNamesOf(await request<unknown>(assistantsPath, undefined, 'GET', AbortSignal.timeout(5000)));
    } catch {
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

  $effect(() => {
    if (selected?.target.kind === 'ambient') void loadAssistantNames();
  });

  function newSchedule(): TaskSchedule {
    return { frequency: 'daily', time: '09:00', timeZone: Intl.DateTimeFormat().resolvedOptions().timeZone,
      date: '', weekdays: [] };
  }

  async function refresh(signal?: AbortSignal) {
    const requestVersion = ++version;
    try {
      const result = await request<ScheduledTask[]>(path, undefined, 'GET', signal);
      if (requestVersion !== version) return;
      entries = result;
      if (selectedId && !entries.some(task => task.id === selectedId) && !form) selectedId = null;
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
    form = task ? { id: task.id, name: task.name, prompt: task.prompt,
      schedule: { ...task.schedule, weekdays: [...task.schedule.weekdays ?? []] } } :
      { name: '', prompt: '', schedule: newSchedule() };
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
    if (!item) return;
    const input = { name: item.name, prompt: item.prompt, schedule: item.schedule,
      ...(!item.id && { target: { kind: 'new_chat', title: 'Scheduled · ' + item.name.trim(), organization: 'none' } }) };
    let id = item.id;
    void mutate(async () => {
      const task = await request<ScheduledTask>(id ? path + '/' + id : path, input, id ? 'PATCH' : 'POST');
      id = task.id;
    }, () => show(id ?? null));
  }

  function usedWeekday(index: number, checked: boolean) {
    if (!form) return;
    const values = form.schedule.weekdays ?? [];
    form.schedule.weekdays = checked ? [...values, index] : values.filter(day => day !== index);
  }

  function scheduleLabel(schedule: TaskSchedule) {
    if (schedule.frequency === 'once') return $t(chatText.oneTimeSchedule, { date: schedule.date ?? '', time: schedule.time, zone: schedule.timeZone });
    const recurrence = schedule.frequency === 'daily' ? $t(chatText.everyDay) : new Intl.ListFormat($language).format(schedule.weekdays?.map(day => days[day]) ?? []);
    return $t(chatText.recurringSchedule, { recurrence, time: schedule.time, zone: schedule.timeZone });
  }

  function status(task: ScheduledTask) {
    if (task.runs[0]?.status === 'running') return $t(chatText.running);
    if (task.nextRunAt !== null) return $t(chatText.scheduled);
    if (task.runs[0] && task.schedule.frequency === 'once' && task.enabled) return runLabels[task.runs[0].status];
    return $t(chatText.paused);
  }

  const runLabels = $derived({ running: $t(chatText.running), completed: $t(chatText.completed), failed: $t(chatText.failed), interrupted: $t(chatText.interrupted) });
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
  {#if error}<p role="alert" class="error">{error}</p>{/if}
  {#if form}
    <form onsubmit={save}>
      <h3>{form.id ? $t(chatText.editTask) : $t(chatText.newTask)}</h3>
      <label>{$t(chatText.taskName)} <input bind:value={form.name} required maxlength="100" disabled={pending} /></label>
      <label>{$t(chatText.instruction)} <textarea bind:value={form.prompt} required maxlength="8000" rows="5" disabled={pending}></textarea></label>
      <div class="schedule-fields">
        <div class="field">
          <span>{$t(chatText.frequency)}</span>
          <Dropdown options={frequencies} value={form.schedule.frequency} ariaLabel={$t(chatText.frequency)} disabled={pending}
            onChange={value => {
              if (form && (value === 'once' || value === 'daily' || value === 'weekly')) form.schedule.frequency = value;
            }} />
        </div>
        <label>{$t(chatText.time)} <input type="time" bind:value={form.schedule.time} required disabled={pending} /></label>
        {#if form.schedule.frequency === 'once'}
          <label>{$t(chatText.date)} <input type="date" bind:value={form.schedule.date} required disabled={pending} /></label>
        {/if}
        <label>{$t(chatText.timeZone)} <input bind:value={form.schedule.timeZone} required maxlength="80"
          placeholder="America/Edmonton" disabled={pending} /></label>
      </div>
      {#if form.schedule.frequency === 'weekly'}
        <fieldset>
          <legend>{$t(chatText.days)}</legend>
          {#each days as day, index (day)}
            <label><input type="checkbox" checked={form.schedule.weekdays?.includes(index)} disabled={pending}
              onchange={event => usedWeekday(index, event.currentTarget.checked)} />{day}</label>
          {/each}
        </fieldset>
      {/if}
      <footer class="form-actions">
        <button type="button" disabled={pending} onclick={() => { form = null; }}>{$t(chatText.cancel)}</button>
        <button class="primary" type="submit" disabled={pending || (form.schedule.frequency === 'weekly' && !form.schedule.weekdays?.length)}>
          {form.id ? $t(chatText.save) : $t(chatText.createTask)}
        </button>
      </footer>
    </form>
  {:else if selected}
    {@const running = selected.runs[0]?.status === 'running'}
    {@const destination = describeTaskTarget(selected.target, $t,
      selected.target.kind === 'ambient' ? assistantNames[selected.target.assistantId] : undefined, places)}
    <article>
      <h3>{selected.name}</h3>
      <p class="small">{status(selected)} · {scheduleLabel(selected.schedule)}</p>
      {#if selected.nextRunAt !== null}
        <p class="small">{$t(chatText.nextRun)} <TimeText value={selected.nextRunAt} timeZone={selected.schedule.timeZone} locale={$language} /></p>
      {/if}
      <p class="small">{destination.text}{#if destination.assistantHref} · <a href={destination.assistantHref}
        title={destination.assistantId}>{destination.assistantName}</a>{/if}{#if destination.threadId} · {@render chatLink(destination.threadId, $t(chatText.openTargetChat))}{/if}</p>
      <p class="instruction">{selected.prompt}</p>
      {#if selected.sourceThreadId}{@render chatLink(selected.sourceThreadId, $t(chatText.openSourceChat))}{/if}
      {#if confirming === selected.id}
        <p>{$t(chatText.confirmDeleteTask)}</p>
        <footer>
          <button type="button" disabled={pending} onclick={() => { confirming = null; }}>{$t(chatText.cancel)}</button>
          <button type="button" class="danger" disabled={pending} onclick={() => {
            void mutate(() => request(path + '/' + confirming, undefined, 'DELETE'), () => show(null));
          }}>{$t(chatText.deleteTask)}</button>
        </footer>
      {:else}
        <footer>
          {#if selected.schedule.frequency !== 'once' || selected.nextRunAt !== null || !selected.enabled}
            <button type="button" disabled={pending || running} onclick={() => {
              const { id, enabled } = selected!;
              void mutate(() => request(path + '/' + id, { enabled: !enabled }, 'PATCH'));
            }}>{$t(selected.enabled ? chatText.pause : chatText.resume)}</button>
          {/if}
          <button type="button" disabled={pending || running} onclick={() => edit(selected)}>{$t(chatText.edit)}</button>
          <button type="button" disabled={pending || running} class="danger"
            onclick={() => { confirming = selected!.id; }}>{$t(chatText.delete)}</button>
        </footer>
      {/if}
    </article>
    {#if selected.runs.length}
      <h3>{$t(chatText.runHistory)}</h3>
      <ul class="run-history">
        {#each selected.runs as run (run.id)}
          <li>
            <span>{runLabels[run.status]} · <TimeText value={run.startedAt} timeZone={selected.schedule.timeZone} locale={$language} /></span>
            {#if run.threadId}{@render chatLink(run.threadId, $t(chatText.openResult))}{/if}
            {#if run.detail}<small>{run.detail}</small>{/if}
          </li>
        {/each}
      </ul>
    {/if}
  {:else if !loaded}
    <p role="status">{error ? $t(chatText.couldNotLoadScheduledTasks) : $t(chatText.loadingTasks)}</p>
    {#if error}<button type="button" onclick={() => { error = ''; void refresh(); }}>{$t(chatText.retry)}</button>{/if}
  {:else if !entries.length}
    <p class="small">{$t(chatText.noScheduledTasks)}</p>
  {:else}
    <ul class="tasks">
      {#each entries as task (task.id)}
        <li>
          <button type="button" class="task-row" onclick={() => show(task.id)}>
            <span><strong>{task.name}</strong><small>{scheduleLabel(task.schedule)}</small></span>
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
  form, .field, form > label, .schedule-fields > label { display: grid; gap: .38rem; min-width: 0; }
  form { gap: .75rem; }
  .schedule-fields { display: grid; grid-template-columns: repeat(auto-fit, minmax(min(100%, 9.5rem), 1fr)); gap: .55rem; }
  fieldset { display: flex; gap: .5rem; flex-wrap: wrap; border: 1px solid var(--agent-border); border-radius: .5rem; }
  fieldset label { display: inline-flex; align-items: center; gap: .2rem; }
  textarea { resize: vertical; }
  .instruction { padding: .75rem; border-radius: .45rem; background: var(--agent-surface); white-space: pre-wrap; overflow-wrap: anywhere; }
  article { margin-bottom: 1.25rem; }
  .run-history li { flex-wrap: wrap; }
  .run-history small { flex-basis: 100%; }
  a { color: var(--agent-text); text-underline-offset: .18em; }
</style>
