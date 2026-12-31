<script lang="ts">
  import TimeText from '@agent/ui/TimeText.svelte';
  import Icon from './Icon.svelte';
  import type {ScheduleCardView} from './ambient-api.ts';
  import {language} from './i18n/index.ts';
  import {describeSchedule} from './i18n/ambient.ts';
  import {ambientScheduleTranslator} from './i18n/ambient-schedule.ts';
  import {assistantName, chatCollections, chatTitle, placeName} from './task-places.ts';

  // A scheduled task the model saved in this conversation. It is a card of its own, as an opened artifact is: the
  // task, when it runs, where, and what was done to it.
  let {schedule, assistantId}: {schedule: ScheduleCardView; assistantId: string} = $props();
  const t = $derived(ambientScheduleTranslator($language));
  // The names of the project, group, chat or Assistant the target stores as an ID. Two cards that differ only there
  // read apart once they are read; a name that cannot be read leaves the ID in place of the name.
  let names = $state.raw<{collection?: string | null; title?: string | null; assistant?: string | null}>({});
  const targetKey = $derived(JSON.stringify(schedule.target));
  let lookedUp = '';
  $effect(() => {
    const key = targetKey;
    if (key === lookedUp) return;
    lookedUp = key;
    names = {};
    const target = schedule.target;
    if (schedule.action !== 'deleted' && target.module === 'chat') {
      if (target.threadId) {
        void chatTitle(target.threadId).then(title => { names = {...names, title}; }, () => { names = {...names, title: null}; });
      } else if (target.newChat && target.newChat.organization !== 'none' && target.newChat.collectionId) {
        const id = target.newChat.collectionId;
        void chatCollections().then(value => { names = {...names, collection: value.find(item => item.id === id)?.name ?? null}; },
          () => { names = {...names, collection: null}; });
      }
    }
    if (target.module === 'ambient' && target.assistantId && target.assistantId !== assistantId) {
      void assistantName(target.assistantId).then(name => { names = {...names, assistant: name}; }, () => { names = {...names, assistant: null}; });
    }
  });
  const heading = $derived(schedule.action === 'created' ? t('created') : schedule.action === 'edited' ? t('edited') : t('deleted'));
  const where = $derived.by(() => {
    if (schedule.action === 'deleted') return t('noLongerRuns');

    const target = schedule.target;
    if (target.module === 'ambient') {
      if (!target.assistantId || target.assistantId === assistantId) return t('runsHere');
      return placeName(t, 'runsInAssistant', 'runsInAssistantNamed', 'runsInAssistant', names.assistant, target.assistantId, 'name');
    }
    if (target.threadId) return placeName(t, 'runsInChat', 'runsInChatNamed', 'runsInChatMissing', names.title, target.threadId, 'title');
    const project = target.newChat?.organization === 'project';
    const kind = project ? 'filedProject' : target.newChat?.organization === 'group' ? 'filedGroup' : 'filedNone';
    const collection = target.newChat?.collectionId ?? '';
    const filed = !collection ? t(kind)
      : placeName(t, kind, project ? 'filedProjectNamed' : 'filedGroupNamed',
        project ? 'filedProjectMissing' : 'filedGroupMissing', names.collection, collection, 'name');
    return t('newChat', {title: target.newChat?.title ?? '', filed});
  });
</script>
<div class="ambient-schedule-card" class:deleted={schedule.action === 'deleted'}>
  <div class="card-head">
    <span class="card-icon"><Icon name="tasks" /></span>
    <strong>{heading}：{schedule.name}</strong>
  </div>
  <small>{schedule.owner === 'chat' ? 'Chat' : 'Ambient'} · {where}</small>
  <small>{describeSchedule($language, schedule.schedule)}</small>
  {#if schedule.action !== 'deleted' && !schedule.enabled}<small>{t('paused')}</small>{/if}
  {#if schedule.action !== 'deleted' && schedule.enabled && schedule.nextRunAt}<small>{t('nextRun')} · <TimeText value={schedule.nextRunAt} timeZone={schedule.schedule.timeZone} locale={$language} /></small>{/if}
  <span class="card-task">{schedule.task}</span>
</div>

<style>
  .ambient-schedule-card {
    display: grid;
    gap: .1rem;
    width: min(100%, 27rem);
    margin-top: .55rem;
    padding: .65rem .8rem;
    border: 1px solid var(--agent-border, #424242);
    border-radius: .65rem;
    background: var(--agent-surface, transparent);
    overflow-wrap: anywhere;
  }
  .ambient-schedule-card.deleted {opacity: .7}
  .card-head {display: flex; align-items: center; gap: .5rem}
  .card-icon {display: grid; place-items: center; flex: none}
  .card-icon :global(svg) {width: 1rem; height: 1rem}
  .ambient-schedule-card small {color: var(--agent-text-muted)}
  .card-task {
    display: -webkit-box;
    -webkit-box-orient: vertical;
    -webkit-line-clamp: 3;
    line-clamp: 3;
    overflow: hidden;
    margin-block-start: .15rem;
    white-space: pre-wrap;
    font-size: .82rem;
  }
</style>
