<script lang="ts">
  import TimeText from '@agent/ui/TimeText.svelte';
  import { language, t } from './i18n';
  import { describeSchedule } from '@agent/ui/schedule.ts';
  import Icon from './Icon.svelte';
  import type { ScheduleCard } from './api';
  import { chatTitle, collectionNames } from './chat-places';
  import { describeTaskTarget, type TaskPlaces } from './scheduled-target';

  let { task, apiBase }: { task: ScheduleCard; apiBase: string } = $props();

  // The names of the project, group or chat the target stores as an ID. Two cards that differ only there read
  // apart once they are read; a lookup that fails leaves the ID in place of the name.
  let place = $state.raw<TaskPlaces>({});
  const targetKey = $derived(JSON.stringify(task.target));
  let lookedUp = '';
  $effect(() => {
    const key = targetKey;
    if (key === lookedUp) return;
    lookedUp = key;
    place = {};
    const target = task.target;
    if (target.kind === 'new_chat' && target.organization !== 'none') {
      const id = target.collectionId;
      void collectionNames(apiBase).then(names => { place = { collectionName: names[id] ?? null }; }, () => { place = { collectionName: null }; });
    } else if (target.kind === 'thread') {
      void chatTitle(apiBase, target.threadId).then(title => { place = { chatTitle: title }; }, () => { place = { chatTitle: null }; });
    }
  });

  const zh = $derived($language === 'zh-CN');
  const heading = $derived(task.action === 'created' ? (zh ? '已创建定时任务' : 'Scheduled task created')
    : task.action === 'edited' ? (zh ? '已更新定时任务' : 'Scheduled task updated')
    : (zh ? '已删除定时任务' : 'Scheduled task deleted'));
  const destination = $derived(describeTaskTarget(task.target, $t, undefined, place));
  const owner = $derived('owner' in task && task.owner === 'ambient' ? 'Ambient' : 'Chat');
  const next = $derived.by(() => {
    if (task.action === 'deleted') return zh ? '任务已删除，不会再运行' : 'This task no longer runs';
    if (!task.enabled) return zh ? '已暂停' : 'Paused';
    if (!task.nextRunAt) return zh ? '没有下一次运行' : 'No next run';
    return '';
  });
</script>

<div class="ac-file ac-schedule-card">
  <span class="ac-file-symbol"><Icon name="queued" /></span>
  <span class="ac-file-info">
    <strong>{heading}：{task.name}</strong>
    <small>{owner} · {destination.text}{#if destination.assistantName} · {destination.assistantName}{/if}</small>
    <small>{describeSchedule($language, task.schedule)}</small>
    <small>{#if next}{next}{:else}{zh ? '下次运行：' : 'Next run: '}<TimeText value={task.nextRunAt} timeZone={task.schedule.timeZone} locale={$language} />{/if}</small>
    <span class="ac-schedule-prompt">{task.prompt}</span>
  </span>
</div>

<style>
  .ac-schedule-card { align-items: flex-start; width: min(100%, 27rem); padding: .65rem .8rem; }
  .ac-schedule-card .ac-file-info { display: grid; gap: .1rem; overflow-wrap: anywhere; }
  .ac-schedule-card small { color: var(--agent-text-muted); }
  .ac-schedule-prompt {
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
