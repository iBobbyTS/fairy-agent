<script lang="ts">
  import TimeText from '@agent/ui/TimeText.svelte';
  import { language } from './i18n';
  import Icon from './Icon.svelte';
  import type { ScheduleCard } from './api';
  import { chatTitle, collectionNames } from './chat-places';

  let { task, apiBase }: { task: ScheduleCard; apiBase: string } = $props();

  // The names of the project, group or chat the target stores as an ID. Two cards that differ only there read
  // apart once they are read; a lookup that fails leaves the ID in place of the name.
  type Place = { name?: string | null; title?: string | null };
  let place = $state.raw<Place>({});
  const targetKey = $derived(JSON.stringify(task.target));
  let lookedUp = '';
  $effect(() => {
    const key = targetKey;
    if (key === lookedUp) return;
    lookedUp = key;
    place = {};
    const target = task.target;
    if (target?.kind === 'new_chat' && target.organization !== 'none' && target.collectionId) {
      const id = target.collectionId;
      void collectionNames(apiBase).then(names => { place = { name: names[id] ?? null }; }, () => { place = { name: null }; });
    } else if (target?.kind === 'thread') {
      void chatTitle(apiBase, target.threadId).then(title => { place = { title }; }, () => { place = { title: null }; });
    }
  });

  // A name that was read is shown. One that was not found leaves its ID, and until the lookup ends the kind alone.
  function named(value: string | null | undefined, id: string, kind: string, withName: (name: string) => string, byId: (id: string) => string) {
    if (value) return withName(value);
    if (value === null) return byId(id.length > 12 ? id.slice(0, 8) : id);
    return kind;
  }

  const locale = $derived($language === 'zh-CN' ? 'zh-CN' : 'en');
  const zh = $derived($language === 'zh-CN');
  const heading = $derived(task.action === 'created' ? (zh ? '已创建定时任务' : 'Scheduled task created')
    : task.action === 'edited' ? (zh ? '已更新定时任务' : 'Scheduled task updated')
    : (zh ? '已删除定时任务' : 'Scheduled task deleted'));
  const target = $derived.by(() => {
    if (!task.target) return zh ? '每次新建对话' : 'A new chat for every run';
    if (task.target.kind === 'thread') return named(place.title, task.target.threadId,
      zh ? '在已有对话中运行' : 'Runs in an existing chat',
      title => zh ? `在已有对话「${title}」中运行` : `Runs in the existing chat “${title}”`,
      id => zh ? `在已有对话 · ${id} 中运行` : `Runs in an existing chat · ${id}`);
    if (task.target.kind === 'ambient') return zh ? '在 Ambient 助手中运行' : 'Runs in an Ambient assistant';
    const { collectionId } = task.target;
    const filed = task.target.organization === 'none' || !collectionId ? (zh ? '不分组' : 'not filed')
      : task.target.organization === 'group'
        ? named(place.name, collectionId, zh ? '归入群组' : 'filed in a group',
          name => zh ? `归入群组「${name}」` : `filed in the group “${name}”`, id => zh ? `归入群组 · ${id}` : `filed in a group · ${id}`)
        : named(place.name, collectionId, zh ? '归入项目' : 'filed in a project',
          name => zh ? `归入项目「${name}」` : `filed in the project “${name}」`, id => zh ? `归入项目 · ${id}` : `filed in a project · ${id}`);
    return zh ? `每次新建对话「${task.target.title}」，${filed}` : `A new chat “${task.target.title}” every run, ${filed}`;
  });
  const cadence = $derived.by(() => {
    const schedule = task.schedule;
    if (!schedule) return '';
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
    {#if cadence}<small>{cadence}</small>{/if}
    <small>{#if next}{next}{:else}{zh ? '下次运行：' : 'Next run: '}<TimeText value={task.nextRunAt} timeZone={task.schedule?.timeZone} locale={$language} />{#if task.schedule?.timeZone} ({task.schedule.timeZone}){/if}{/if}</small>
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
