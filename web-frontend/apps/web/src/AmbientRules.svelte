<script lang="ts">
  import {onMount, tick} from 'svelte';
  import TimeText from '@agent/ui/TimeText.svelte';
  import Icon from './Icon.svelte';
  import ScheduleFields from '@agent/ui/ScheduleFields.svelte';
  import ScheduleTargetFields from '@agent/ui/ScheduleTarget.svelte';
  import {formTarget, newSchedule, ownerLabel, scheduleInput, taskKey, taskTarget,
    type ManagedTask, type TaskList} from '@agent/ui/schedule.ts';
  import SettingsActions from './settings/SettingsActions.svelte';
  import SettingsField from './settings/SettingsField.svelte';
  import SettingsSection from './settings/SettingsSection.svelte';
  import {errorText, requestJson, routeId} from './ambient-api.ts';
  import {language, type Language} from './i18n/index.ts';
  import {ambientErrorMessage, ambientSourceLabel, ambientStatus, ambientTranslator, describeSchedule} from './i18n/ambient.ts';
  import {ambientScheduleTranslator} from './i18n/ambient-schedule.ts';
  import {chatCollections, chatTitle, placeName} from './task-places.ts';
  import type {ChatScope, ConnectorConversation, EventRule, Rule, RuleInput, RuleRun, Schedule, ScheduleTarget, Source} from './ambient-api.ts';

  let {assistantId, editing = $bindable()}: {assistantId: string; editing: string | null} = $props();
  const t = $derived(ambientTranslator($language));
  const st = $derived(ambientScheduleTranslator($language));
  const path = $derived('/api/ambient/assistants/' + routeId(assistantId) + '/rules');
  const schedules = '/api/ambient/schedules';
  let rules = $state<Rule[]>([]);
  let unavailable = $state<TaskList['unavailable']>();
  let taskName = $state('');
  let editedTask = $state<ManagedTask>();

  function ruleKey(rule: Rule) {
    return rule.type === 'schedule' ? taskKey(rule) : rule.id;
  }

  function rulePath(rule: Rule) {
    return rule.type === 'schedule' ? schedules + '/' + taskKey(rule) : path + '/' + routeId(rule.id);
  }

  function owner(task: ManagedTask) {
    return ownerLabel(task, assistants.find(item => item.id === task.assistantId)?.name);
  }

  let sources = $state<Source[]>([]);
  let assistants = $state<{id: string; name: string}[]>([]);
  let loading = $state(true);
  let pending = $state(false);
  let error = $state('');
  let sourceError = $state('');
  let viewHistory = $state('');
  let runs = $state<RuleRun[]>([]);
  let runLoading = $state(false);
  let mustOpen = $state(true);
  let askOpen = $state(false);
  let ignoreOpen = $state(false);
  let kind = $state<RuleInput['type']>('schedule');
  let enabled = $state(true);
  let task = $state('');
  let triggerType = $state<HTMLSelectElement>();
  const emptySourceRule = {sourceId: '', mustWhen: '', mustTask: '', askWhen: '', askTask: '', ignoreWhen: ''};
  let connectorRule = $state({...emptySourceRule});
  let schedule = $state<Schedule>(newSchedule());
  // Where a scheduled task runs.
  let target = $state<ScheduleTarget>({module: 'ambient'});
  let targetComplete = $state(true);
  const incompleteSchedule = $derived(kind === 'schedule' && (!targetComplete || (schedule.unit === 'week' && !schedule.weekdays?.length)));
  const sourceChoices = $derived(sources.filter(source => source.readEnabled === true &&
    !rules.some(rule => rule.type === 'connector' && rule.sourceId === source.id && rule.id !== editing)));
  const missingSource = $derived(Boolean(connectorRule.sourceId && !sourceChoices.some(source => source.id === connectorRule.sourceId)));
  // The names of the projects, groups and chats that the rules name by ID. Two tasks that differ only there read
  // apart once they are read; a name that cannot be read leaves the ID in place of the name.
  type Places = {collections: Record<string, string> | null; titles: Record<string, string | null>};
  let names = $state.raw<Places>({collections: null, titles: {}});
  const chatTargets = $derived(rules.flatMap(rule => rule.type === 'schedule' && rule.target.kind !== 'ambient'
    ? [formTarget(rule.target)] : []));
  let lookedUp = '';
  $effect(() => {
    const targets = chatTargets;
    const key = JSON.stringify(targets);
    if (key === lookedUp) return;
    lookedUp = key;
    names = {collections: null, titles: {}};
    if (targets.some(target => 'organization' in target && target.organization !== 'none' && target.collection_id)) {
      void chatCollections().then(value => {
        names = {...names, collections: Object.fromEntries(value.map(item => [item.id, item.name]))};
      }, () => { names = {...names, collections: {}}; });
    }
    for (const target of targets) {
      if (!('thread_id' in target)) continue;
      const id = target.thread_id;
      void chatTitle(id).then(title => { names = {...names, titles: {...names.titles, [id]: title}}; },
        () => { names = {...names, titles: {...names.titles, [id]: null}}; });
    }
  });

  const isChatSource = $derived(sourceChoices.some(source => source.id === connectorRule.sourceId && source.kind === 'chat'));
  let scopeMode = $state<ChatScope['mode'] | ''>('');
  let selectedIds = $state<string[]>([]);
  let savedNames = $state<Record<string, string>>({});
  let conversations = $state<ConnectorConversation[]>([]);
  let nextConversationCursor = $state<string | null>(null);
  let conversationsLoaded = $state(false);
  let conversationsLoading = $state(false);
  let conversationsError = $state('');
  let participant = $state('');
  let noMatchingDirectMessage = $state(false);
  let conversationRequest = 0;

  function resetConversations() {
    conversationRequest++;
    conversations = [];
    nextConversationCursor = null;
    conversationsLoaded = false;
    conversationsLoading = false;
    conversationsError = '';
    participant = '';
    noMatchingDirectMessage = false;
  }

  async function loadConversations(cursor?: string, byParticipant?: string) {
    const request = ++conversationRequest;
    conversationsLoading = true;
    conversationsError = '';
    const params = new URLSearchParams({source: connectorRule.sourceId});
    if (cursor) params.set('cursor', cursor);
    if (byParticipant) params.set('participant', byParticipant);
    try {
      const result = await requestJson<{conversations: ConnectorConversation[]; next_cursor: string | null}>(
        '/api/ambient/sources/conversations?' + params);
      if (request !== conversationRequest) return;
      const merged = new Map(conversations.map(item => [item.id, item]));
      for (const item of result.conversations) {
        merged.set(item.id, {...item, name: item.name || merged.get(item.id)?.name});
      }
      conversations = [...merged.values()];
      if (byParticipant) noMatchingDirectMessage = !result.conversations.length;
      else {
        nextConversationCursor = result.next_cursor;
        conversationsLoaded = true;
      }
    } catch (failure) {
      if (request === conversationRequest) conversationsError = errorText(failure);
    } finally {
      if (request === conversationRequest) conversationsLoading = false;
    }
  }

  function setScope(mode: ChatScope['mode']) {
    scopeMode = mode;
    if (mode === 'selected' && !conversationsLoaded && !conversationsLoading) void loadConversations();
  }

  function setConversation(id: string, checked: boolean) {
    selectedIds = checked ? [...selectedIds, id] : selectedIds.filter(selected => selected !== id);
  }

  function describeRule(locale: Language, rule: Rule) {
    if (rule.type === 'schedule') return rule.name || rule.prompt.slice(0, 60);
    const source = sources.find(item => item.id === rule.sourceId);
    return source ? ambientSourceLabel(locale, source) : ambientTranslator(locale)('disconnectedSource');
  }

  async function refreshRules() {
    const result = await requestJson<TaskList & {events: EventRule[]}>(schedules + '/all');
    unavailable = result.unavailable;
    rules = [
      ...result.tasks.map(task => ({...task, type: 'schedule' as const})),
      ...result.events.filter(rule => rule.assistantId === assistantId),
    ];
  }

  async function refreshSources() {
    sourceError = '';
    try {
      const result = await requestJson<{sources: Source[]}>('/api/ambient/sources');
      if (result.sources.some(source => !['outlook', 'gmail', 'google-chat'].includes(source.provider))) {
        throw Error('Invalid connector source');
      }
      sources = result.sources;
    } catch (failure) {
      sourceError = errorText(failure);
    }
  }

  onMount(() => {
    void refreshSources();
    // The Assistants a task can be sent to. A failure leaves the choice out, as a missing source does.
    void requestJson<{assistants: {id: string; name: string}[]}>('/api/ambient/assistants')
      .then(result => { assistants = result.assistants; }).catch(() => {});
    void refreshRules().catch(failure => error = errorText(failure)).finally(() => loading = false);
  });

  function edit(rule?: Rule) {
    mustOpen = true;
    askOpen = false;
    ignoreOpen = false;
    kind = rule?.type ?? 'schedule';
    enabled = rule?.enabled ?? true;
    connectorRule = rule?.type === 'connector' ? {
      sourceId: rule.sourceId, mustWhen: rule.mustWhen, mustTask: rule.mustTask,
      askWhen: rule.askWhen, askTask: rule.askTask, ignoreWhen: rule.ignoreWhen,
    } : {...emptySourceRule};
    const scope = rule?.type === 'connector' ? rule.chatScope : undefined;
    scopeMode = scope?.mode ?? '';
    savedNames = scope?.mode === 'selected' ? {...scope.conversationNames} : {};
    selectedIds = scope?.mode === 'selected' ? [...scope.conversationIds] : [];
    resetConversations();
    if (scopeMode === 'selected') void loadConversations();
    schedule = rule?.type === 'schedule' ? {...newSchedule(), ...rule.schedule} : newSchedule();
    editedTask = rule?.type === 'schedule' ? rule : undefined;
    taskName = editedTask?.name ?? '';
    target = editedTask ? formTarget(editedTask.target) : {module: 'ambient'};
    targetComplete = true;
    task = editedTask?.prompt ?? '';
    viewHistory = '';
    editing = rule ? ruleKey(rule) : '';
  }

  export async function addTrigger() {
    if (editing !== null) return;
    edit();
    await tick();
    triggerType?.focus();
  }

  async function change(action: () => Promise<unknown>) {
    if (pending) return;
    pending = true;
    error = '';
    try {
      await action();
      await refreshRules();
    } catch (failure) {
      error = errorText(failure);
    } finally {
      pending = false;
    }
  }

  function save(event: SubmitEvent) {
    event.preventDefault();
    const id = editing;
    if (id === null || incompleteSchedule) return;
    if (kind === 'connector' && (missingSource || !connectorRule.sourceId || (isChatSource && !scopeMode))) return;
    const chatScope: ChatScope | undefined = isChatSource && scopeMode
      ? scopeMode === 'selected' ? {
        mode: 'selected', conversationIds: selectedIds,
        conversationNames: Object.fromEntries(selectedIds.flatMap(id => {
          const name = conversations.find(item => item.id === id)?.name || savedNames[id];
          return name ? [[id, name]] : [];
        })),
      } : {mode: scopeMode}
      : undefined;
    void change(async () => {
      if (kind === 'schedule') {
        const body = {name: taskName.trim() || task.trim().slice(0, 60), prompt: task.trim(), enabled,
          schedule: scheduleInput(schedule), target: taskTarget(target, editedTask?.assistantId ?? assistantId)};
        if (editedTask) await requestJson(schedules + '/' + taskKey(editedTask), 'PATCH', body);
        else await requestJson(schedules + '/ambient', 'POST', {...body, assistantId});
      } else {
        await requestJson(id ? path + '/' + routeId(id) : path, id ? 'PATCH' : 'POST',
          {type: kind, ...connectorRule, enabled, chatScope});
      }
      editing = null;
    });
  }

  // Where a task runs, with the name of what it names by ID. Until a name is read the kind alone is said.
  function targetLabel(where: ScheduleTarget) {
    if (where.module === 'ambient') {
      if (!where.assistant_id || where.assistant_id === assistantId) return st('runsHere');
      const name = assistants.find(item => item.id === where.assistant_id)?.name;
      return name ? st('runsInAssistantNamed', {name}) : st('runsInAssistant') + ' · ' + where.assistant_id;
    }
    if ('thread_id' in where) {
      const title = names.titles[where.thread_id];
      return placeName(st, 'runsInChat', 'runsInChatNamed', 'runsInChatMissing', title === undefined ? undefined : title, where.thread_id, 'title');
    }
    const project = where.organization === 'project';
    const kind = project ? 'filedProject' : where.organization === 'group' ? 'filedGroup' : 'filedNone';
    const collection = 'collection_id' in where && where.collection_id ? where.collection_id : '';
    const name = collection && names.collections ? names.collections[collection] ?? null : undefined;
    const filed = !collection ? st(kind)
      : placeName(st, kind, project ? 'filedProjectNamed' : 'filedGroupNamed',
        project ? 'filedProjectMissing' : 'filedGroupMissing', name, collection, 'name');
    return st('newChat', {title: 'title' in where ? where.title : '', filed});
  }

  function remove(rule: Rule) {
    if (!confirm(t('confirmTriggerRemoval'))) return;
    void change(async () => {
      await requestJson(rulePath(rule), 'DELETE');
      if (viewHistory === ruleKey(rule)) viewHistory = '';
    });
  }

  async function history(rule: Rule) {
    const ruleId = ruleKey(rule);
    if (viewHistory === ruleId) {
      viewHistory = '';
      return;
    }
    runs = [];
    viewHistory = ruleId;
    runLoading = true;
    await refreshHistory(ruleId);
  }

  async function refreshHistory(ruleId: string) {
    try {
      const rule = rules.find(item => ruleKey(item) === ruleId);
      if (!rule) return;
      if (rule.type === 'schedule') {
        const task = await requestJson<ManagedTask>(rulePath(rule));
        if (viewHistory === ruleId) runs = task.runs.map(run => ({...run, scheduledAt: run.dueAt, result: run.detail}));
      } else {
        const response = await requestJson<{runs: RuleRun[]}>(rulePath(rule) + '/runs');
        if (viewHistory === ruleId) runs = response.runs;
      }
    } catch (failure) {
      if (viewHistory === ruleId) error = errorText(failure);
    } finally {
      if (viewHistory === ruleId) runLoading = false;
    }
  }

  $effect(() => {
    const ruleId = viewHistory;
    if (!ruleId) return;
    const timer = setInterval(() => {
      if (document.visibilityState === 'visible') void refreshHistory(ruleId);
    }, 4000);
    return () => clearInterval(timer);
  });
</script>

<SettingsSection title={editing === null ? undefined : editing ? t('editTrigger') : t('newTrigger')}>
  {#if unavailable}<p role="status" class="setting-hint">{st(unavailable === 'chat' ? 'chatUnavailable' : 'ambientUnavailable')}</p>{/if}
  {#if error && editing === null}<p role="alert" class="setting-feedback">{ambientErrorMessage($language, error)}</p>{/if}
  {#if editing !== null}
    <form class="setting-form" onsubmit={save} aria-label={editing ? t('editTrigger') : t('newTrigger')}>
      <SettingsField label={t('triggerType')}>
        <select bind:this={triggerType} bind:value={kind} disabled={Boolean(editing)}>
          <option value="schedule">{t('schedule')}</option><option value="connector">{t('connector')}</option>
        </select>
      </SettingsField>
      {#if kind === 'schedule'}
        {#if editedTask}<p class="setting-hint">{st('owner')} · {owner(editedTask)}</p>{/if}
        <SettingsField label={st('taskName')}><input type="text" maxlength="120" bind:value={taskName} /></SettingsField>
        <ScheduleFields bind:schedule locale={$language}
          preview={schedule => requestJson(schedules + '/preview', 'POST', {schedule})} />
        <ScheduleTargetFields bind:target assistantId={editedTask && editedTask.assistantId !== assistantId ? undefined : assistantId}
          locale={$language} chatBase="/api/chat" read={requestJson} {assistants} oncomplete={value => { targetComplete = value; }} />
        <SettingsField label={t('task')}><textarea rows="4" bind:value={task} required maxlength="8000"></textarea></SettingsField>
      {:else}
        <SettingsField label={t('source')}>
          <select required value={connectorRule.sourceId} onchange={event => {
            connectorRule.sourceId = event.currentTarget.value;
            scopeMode = '';
            selectedIds = [];
            savedNames = {};
            resetConversations();
          }}>
            <option value="" disabled>{t('selectSource')}</option>
            {#if missingSource}<option value={connectorRule.sourceId}>{t('disconnectedSource')}</option>{/if}
            {#each sourceChoices as source (source.id)}<option value={source.id}>{ambientSourceLabel($language, source)}</option>{/each}
          </select>
        </SettingsField>
        {#if sourceError}<p role="status">{ambientErrorMessage($language, sourceError)}</p>{/if}
        {#if !sourceChoices.length}
          <a href="#connectors">{t('manageConnections')}</a>
        {/if}
        {#if isChatSource}
          <SettingsField label={t('chatScope')}>
            <select required value={scopeMode} onchange={event => setScope(event.currentTarget.value as ChatScope['mode'])}>
              <option value="" disabled>{t('selectChatScope')}</option>
              <option value="all">{t('chatScopeAll')}</option>
              <option value="direct">{t('chatScopeDirect')}</option>
              <option value="group">{t('chatScopeGroup')}</option>
              <option value="channel">{t('chatScopeChannel')}</option>
              <option value="selected">{t('chatScopeSelected')}</option>
            </select>
          </SettingsField>
          {#if scopeMode === 'selected'}
            <div class="conversation-lookup">
              <SettingsField label={t('chatScopeParticipant')}>
                <input type="text" inputmode="email" bind:value={participant} oninput={() => noMatchingDirectMessage = false}
                  onkeydown={event => {
                    if (event.key === 'Enter') {
                      event.preventDefault();
                      if (!conversationsLoading && participant.includes('@')) {
                        void loadConversations(undefined, participant.trim());
                      }
                    }
                  }} />
              </SettingsField>
              <button type="button" class="setting-button" disabled={!participant.includes('@') || conversationsLoading}
                onclick={() => void loadConversations(undefined, participant.trim())}>{t('chatScopeFind')}</button>
            </div>
            {#if noMatchingDirectMessage}<p role="status">{t('chatScopeNoMatch')}</p>{/if}
            <div class="conversation-choices">
              {#each [...selectedIds.filter(id => !conversations.some(item => item.id === id)).map(id => ({id, name: savedNames[id]})), ...conversations] as item (item.id)}
                <label class="conversation-option">
                  <input type="checkbox" checked={selectedIds.includes(item.id)}
                    disabled={selectedIds.length >= 100 && !selectedIds.includes(item.id)}
                    onchange={event => setConversation(item.id, event.currentTarget.checked)} />
                  <span>{item.name || savedNames[item.id] || item.id}</span>
                </label>
              {/each}
            </div>
            {#if conversationsLoading}<p role="status">{t('chatScopeLoading')}</p>{/if}
            {#if conversationsError}<p role="alert">{ambientErrorMessage($language, conversationsError)}</p>{/if}
            {#if conversationsLoaded && !conversations.length && !selectedIds.length}<p role="status">{t('chatScopeEmpty')}</p>{/if}
            {#if !conversationsLoading && (!conversationsLoaded || nextConversationCursor)}
              <button type="button" class="setting-button" onclick={() => void loadConversations(nextConversationCursor ?? undefined)}>
                {t(conversationsLoaded ? 'chatScopeMore' : 'chatScopeLoad')}
              </button>
            {/if}
          {/if}
        {/if}
        <div class="rule-branches">
          <details bind:open={mustOpen}>
            <summary>
              <span class="branch-title">{t('mustTakeOver')}</span>
              {#if !mustOpen}<span class="branch-preview">{connectorRule.mustWhen || (connectorRule.mustTask ? t('taskConfigured') : t('noTaskConfigured'))}</span>{/if}
              <Icon name="chevron" />
            </summary>
            <div class="branch-fields">
              <SettingsField label={t('whenThisHappens')}><textarea bind:value={connectorRule.mustWhen} rows="2" maxlength="4000"></textarea></SettingsField>
              <SettingsField label={t('whatToDo')}><textarea bind:value={connectorRule.mustTask} rows="3" maxlength="8000"></textarea></SettingsField>
            </div>
          </details>
          <details bind:open={askOpen}>
            <summary>
              <span class="branch-title">{t('ask')}</span>
              {#if !askOpen}<span class="branch-preview">{connectorRule.askWhen || (connectorRule.askTask ? t('taskConfigured') : t('noTaskConfigured'))}</span>{/if}
              <Icon name="chevron" />
            </summary>
            <div class="branch-fields">
              <p class="setting-hint">{t('askHint')}</p>
              <SettingsField label={t('whenThisHappens')}><textarea bind:value={connectorRule.askWhen} rows="2" maxlength="4000"></textarea></SettingsField>
              <SettingsField label={t('askTask')}><textarea bind:value={connectorRule.askTask} rows="3" maxlength="8000"></textarea></SettingsField>
            </div>
          </details>
          <details bind:open={ignoreOpen}>
            <summary>
              <span class="branch-title">{t('ignore')}</span>
              {#if !ignoreOpen}<span class="branch-preview">{connectorRule.ignoreWhen || t('noTaskConfigured')}</span>{/if}
              <Icon name="chevron" />
            </summary>
            <div class="branch-fields">
              <SettingsField label={t('whenToIgnore')}><textarea bind:value={connectorRule.ignoreWhen} rows="2" maxlength="4000"></textarea></SettingsField>
            </div>
          </details>
        </div>
      {/if}
      <SettingsField label={t('enabled')} inline><input type="checkbox" bind:checked={enabled} /></SettingsField>
      {#if error}<p role="alert" class="setting-feedback">{ambientErrorMessage($language, error)}</p>{/if}
      <SettingsActions placement="sticky">
        <button type="submit" class="setting-button" disabled={pending || incompleteSchedule || (kind === 'connector' && (!connectorRule.sourceId || missingSource || (isChatSource && (!scopeMode || (scopeMode === 'selected' && !selectedIds.length)))))}>{t('save')}</button>
        <button type="button" class="setting-button secondary" disabled={pending} onclick={() => { editing = null; error = ''; }}>{t('cancel')}</button>
      </SettingsActions>
    </form>
  {:else if loading}
    <p role="status">{t('loadingTriggers')}</p>
  {:else if !rules.length && !error}
    <p class="setting-hint">{t('noTriggers')}</p>
  {/if}

  {#if editing === null}
    {#each rules as rule (ruleKey(rule))}
      <SettingsSection title={describeRule($language, rule)} surface>
        {#if rule.type === 'schedule'}
          <p class="setting-hint">{owner(rule)} · {describeSchedule($language, rule.schedule)}</p>
          <p class="rule-description">{rule.prompt}</p>
          <p class="setting-hint">{targetLabel(formTarget(rule.target))}</p>
          {#if rule.enabled && rule.nextRunAt}
            <p class="setting-hint">{t('nextRun')} · <TimeText value={rule.nextRunAt} timeZone={rule.schedule.timeZone} locale={$language} /></p>
          {/if}
        {/if}
        {#if !rule.enabled}<p class="setting-hint">{t('paused')}</p>{/if}
        <SettingsActions>
          <button type="button" class="setting-button secondary" disabled={pending} onclick={() => edit(rule)}>{t('edit')}</button>
          <button type="button" class="setting-button secondary" disabled={pending} onclick={() => void change(() =>
            requestJson(rulePath(rule), 'PATCH', {enabled: !rule.enabled}))}>{rule.enabled ? t('pause') : t('resume')}</button>
          {#if rule.type === 'schedule' && rule.owner === 'ambient' && rule.assistantId}
            <button type="button" class="setting-button secondary" disabled={pending} onclick={() => void change(async () => {
              await requestJson('/api/ambient/assistants/' + routeId(rule.assistantId!) + '/rules/' + routeId(rule.id) + '/run', 'POST', {});
              viewHistory = '';
              await history(rule);
            })}>{t('runNow')}</button>
          {/if}
          <button type="button" class="setting-button secondary" aria-expanded={viewHistory === ruleKey(rule)} onclick={() => void history(rule)}>{t('runHistory')}</button>
          <button type="button" class="setting-button danger" disabled={pending} onclick={() => remove(rule)}>{t('delete')}</button>
        </SettingsActions>
        {#if viewHistory === ruleKey(rule)}
          {#if runLoading}<p role="status">{t('loadingHistory')}</p>
          {:else if !runs.length}<p class="setting-hint">{t('noRuns')}</p>
          {:else}
            <ol class="runs">
              {#each runs as run (run.id)}
                <li>
                  <span>{ambientStatus($language, run.status)}</span>
                  <TimeText value={run.startedAt ?? run.scheduledAt ?? run.createdAt} locale={$language}
                    timeZone={rule.type === 'schedule' ? rule.schedule.timeZone : undefined} />
                  {#if run.threadId}<a href={'#chat/' + routeId(run.threadId)}>{st('openResult')}</a>{/if}
                  {#if run.error || run.result}<p>{run.error ? ambientErrorMessage($language, run.error) : ambientErrorMessage($language, run.result ?? '')}</p>{/if}
                </li>
              {/each}
            </ol>
          {/if}
        {/if}
      </SettingsSection>
    {/each}
  {/if}
</SettingsSection>

<style>
  .conversation-lookup {
    display: flex;
    flex-wrap: wrap;
    align-items: end;
    gap: .5rem;
  }
  .conversation-lookup :global(.setting-field) {
    flex: 1 1 12rem;
    min-inline-size: 0;
  }
  .conversation-choices {
    display: grid;
    max-block-size: 16rem;
    overflow: auto;
  }
  .conversation-option {
    display: flex;
    align-items: center;
    min-block-size: 2.5rem;
    gap: .65rem;
    overflow-wrap: anywhere;
  }
  .rule-description {white-space:pre-wrap;overflow-wrap:anywhere}
  .rule-branches {min-width:0;border-block:1px solid var(--agent-border-soft)}
  .rule-branches details + details {border-top:1px solid var(--agent-border-soft)}
  summary {display:grid;grid-template-columns:minmax(0,1fr) auto;align-items:center;gap:3px 12px;padding:10px 8px;min-height:44px;cursor:pointer;list-style:none}
  summary::-webkit-details-marker {display:none}
  summary:hover {background:var(--agent-hover)}
  summary :global(svg) {grid-column:2;grid-row:1 / span 2;width:16px;height:16px;color:var(--agent-text-muted)}
  details[open] summary :global(svg) {transform:rotate(90deg)}
  .branch-title {font-weight:600}
  .branch-preview {grid-column:1;color:var(--agent-text-muted);font-size:13px;white-space:nowrap;text-overflow:ellipsis;overflow:hidden}
  .branch-fields {display:grid;gap:12px;padding:0 8px 14px}
  .branch-fields :global(textarea) {field-sizing:content;min-height:64px;max-height:260px}
  .runs {padding-inline-start:20px;margin-bottom:0;font-size:14px}
  .runs li {padding:4px 0}
  .runs p {overflow-wrap:anywhere;white-space:pre-wrap}
  .runs :global(time) {margin-inline-start:6px;color:var(--agent-text-muted)}
</style>
