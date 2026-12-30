<script lang="ts">
  import TimeText from '@agent/ui/TimeText.svelte';
  import { language, t } from './i18n';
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

  const locale = $derived($language === 'zh-CN' ? 'zh-CN' : 'en');
  const zh = $derived($language === 'zh-CN');
  const heading = $derived(task.action === 'created' ? (zh ? '已创建定时任务' : 'Scheduled task created')
    : task.action === 'edited' ? (zh ? '已更新定时任务' : 'Scheduled task updated')
    : (zh ? '已删除定时任务' : 'Scheduled task deleted'));
  const target = $derived(describeTaskTarget(task.target, $t, undefined, place).text);
  const cadence = $derived.by(() => {
    const schedule = task.schedule;
    if (schedule.frequency === 'once') {
      return zh ? `${schedule.date ?? ''} ${schedule.time} 运行一次` : `Once on ${schedule.date ?? ''} at ${schedule.time}`;
    }
    if (schedule.frequency === 'weekly') {
      const names = new Intl.DateTimeFormat(locale, { weekday: 'short', timeZone: 'UTC' });
      // January 4, 2026 was a Sunday, which is weekday 0.
      const days = (schedule.weekdays ?? []).map(day => names.format(new Date(Date.UTC(2026, 0, 4 + day)))).join(zh ? '、' : ', ');
      return zh ? `每周${days} ${schedule.time}` : `Weekly on ${days} at ${schedule.time}`;
    }
    return zh ? `每天 ${schedule.time}` : `Daily at ${schedule.time}`;
  });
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
    <small>{target}</small>
    <small>{cadence}</small>
    <small>{#if next}{next}{:else}{zh ? '下次运行：' : 'Next run: '}<TimeText value={task.nextRunAt} timeZone={task.schedule.timeZone} locale={$language} /> ({task.schedule.timeZone}){/if}</small>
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
