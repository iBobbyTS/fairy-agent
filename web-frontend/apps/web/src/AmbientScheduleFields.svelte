<script lang="ts">
  import TimeText from '@agent/ui/TimeText.svelte';
  import SettingsField from './settings/SettingsField.svelte';
  import {errorText, requestJson} from './ambient-api.ts';
  import {language, translate} from './i18n/index.ts';
  import {ambientErrorMessage, ambientTranslator, localizedMonths, localizedWeekdays, scheduleOrdinals, scheduleUnits} from './i18n/ambient.ts';
  import type {Schedule, ScheduleUnit} from './ambient-api.ts';

  let {schedule = $bindable()}: {schedule: Schedule} = $props();
  let occurrences = $state<string[]>([]);
  let previewError = $state('');
  let previewLoading = $state(false);
  const t = $derived(ambientTranslator($language));
  const months = $derived(localizedMonths($language));
  const weekdays = $derived(localizedWeekdays($language));
  const units = Object.keys(scheduleUnits) as ScheduleUnit[];
  const ordinals = [1, 2, 3, 4, 5, -1] as const;
  const timeZones = [...new Set(['UTC', Intl.DateTimeFormat().resolvedOptions().timeZone, ...Intl.supportedValuesOf('timeZone')])];

  function toggleDay(day: number, checked: boolean) {
    const days = new Set(schedule.weekdays ?? []);
    if (checked) days.add(day);
    else days.delete(day);
    schedule.weekdays = [...days].sort((a, b) => a - b);
  }

  $effect(() => {
    const snapshot = $state.snapshot(schedule);
    let current = true;
    occurrences = [];
    previewError = '';
    const valid = Number.isInteger(snapshot.interval) && snapshot.interval > 0 &&
      Boolean(snapshot.startDate && snapshot.time && snapshot.timeZone) &&
      (snapshot.unit !== 'week' || Boolean(snapshot.weekdays?.length));
    previewLoading = valid;
    if (!valid) return;
    const timer = setTimeout(async () => {
      try {
        const result = await requestJson<{occurrences: string[]}>('/api/ambient/schedules/preview', 'POST', {schedule: snapshot});
        if (current) occurrences = result.occurrences;
      } catch (error) {
        if (current) previewError = errorText(error);
      } finally {
        if (current) previewLoading = false;
      }
    }, 300);
    return () => {
      current = false;
      clearTimeout(timer);
    };
  });
</script>

<div class="frequency">
  <SettingsField label={t('repeatUnit')}>
    <select bind:value={schedule.unit}>
      {#each units as value (value)}<option {value}>{translate($language, scheduleUnits[value])}</option>{/each}
    </select>
  </SettingsField>
  <SettingsField label={t('repeatEvery')}>
    <input type="number" min="1" step="1" required bind:value={schedule.interval} />
  </SettingsField>
</div>
<div class="start">
  <SettingsField label={t('startDate')}><input type="date" required bind:value={schedule.startDate} /></SettingsField>
  <SettingsField label={t('time')}><input type="time" required bind:value={schedule.time} /></SettingsField>
  <SettingsField label={t('timeZone')}>
    <input list="ambient-time-zones" required spellcheck="false" bind:value={schedule.timeZone} />
    <datalist id="ambient-time-zones">
      {#each timeZones as zone (zone)}<option value={zone}></option>{/each}
    </datalist>
  </SettingsField>
</div>
{#if schedule.unit === 'week'}
  <fieldset>
    <legend>{t('daysOfWeek')}</legend>
    <div class="weekday-options">
      {#each weekdays as day, index (index)}
        <label class="day"><input type="checkbox" checked={schedule.weekdays?.includes(index + 1)}
          onchange={event => toggleDay(index + 1, event.currentTarget.checked)} />{day}</label>
      {/each}
    </div>
  </fieldset>
{:else if schedule.unit === 'month' || schedule.unit === 'year'}
  <div class="frequency">
    {#if schedule.unit === 'month'}
      <SettingsField label={t('runOn')}>
        <select bind:value={schedule.monthMode}>
          <option value="day">{t('dayOfMonth')}</option>
          <option value="last">{t('lastDayOfMonth')}</option>
          <option value="weekday">{t('weekdayOfMonth')}</option>
        </select>
      </SettingsField>
    {:else}
      <SettingsField label={t('month')}>
        <select bind:value={schedule.month}>
          {#each months as month, index (index)}<option value={index + 1}>{month}</option>{/each}
        </select>
      </SettingsField>
    {/if}
    {#if schedule.unit === 'year' || schedule.monthMode === 'day'}
      <SettingsField label={t('day')}><input type="number" min="1" max="31" step="1" required bind:value={schedule.day} /></SettingsField>
    {/if}
  </div>
  {#if schedule.unit === 'month' && schedule.monthMode === 'weekday'}
    <div class="frequency">
      <SettingsField label={t('occurrence')}>
        <select bind:value={schedule.ordinal}>
          {#each ordinals as value (value)}<option {value}>{translate($language, scheduleOrdinals[value])}</option>{/each}
        </select>
      </SettingsField>
      <SettingsField label={t('weekday')}>
        <select bind:value={schedule.weekday}>
          {#each weekdays as day, index (index)}<option value={index + 1}>{day}</option>{/each}
        </select>
      </SettingsField>
    </div>
  {/if}
{/if}
<section class="preview" aria-label={t('nextRuns')} aria-live="polite">
  <strong>{t('nextRuns')}</strong>
  {#if previewLoading}<p>{t('calculating')}</p>
  {:else if previewError}<p role="alert">{ambientErrorMessage($language, previewError)}</p>
  {:else if occurrences.length}
    <ol>{#each occurrences as time (time)}<li><TimeText value={time} timeZone={schedule.timeZone} locale={$language} /></li>{/each}</ol>
  {:else}<p>{t('completeSchedule')}</p>{/if}
</section>

<style>
  .frequency,.start {display:grid;grid-template-columns:repeat(2,minmax(0,1fr));gap:10px}
  .start {grid-template-columns:repeat(3,minmax(0,1fr))}
  fieldset {margin:0;padding:6px 10px 10px;border:1px solid var(--agent-border);border-radius:8px;min-width:0}
  legend {padding-inline:5px}
  .weekday-options {display:flex;flex-wrap:wrap;gap:8px 12px}
  .day {display:flex;align-items:center;gap:4px;font-size:14px}
  .preview {padding:10px 12px;border:1px solid var(--agent-border);border-radius:8px;color:var(--agent-text-muted);font-size:14px}
  .preview strong {color:var(--agent-text)}
  .preview p {margin:5px 0 0}
  .preview ol {margin:5px 0 0;padding-inline-start:22px}
  @media(max-width:520px){.start {grid-template-columns:repeat(2,minmax(0,1fr))}.start > :global(:last-child) {grid-column:1/-1}}
</style>
