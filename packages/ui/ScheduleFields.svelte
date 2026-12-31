<script lang="ts">
  import TimeText from './TimeText.svelte';
  import {localizedMonths, localizedWeekdays, scheduleInput, scheduleOrdinals, scheduleText, scheduleUnits, translate} from './schedule.ts';
  import type {Language, Schedule, ScheduleUnit} from './schedule.ts';

  let {schedule = $bindable(), locale, preview}: {
    schedule: Schedule; locale: Language; preview: (schedule: Schedule) => Promise<{occurrences: string[]}>;
  } = $props();
  const zonesId = $props.id();
  let exhausted = $state(false);
  let occurrences = $state<string[]>([]);
  let previewError = $state<'invalidZone' | 'previewFailed'>();
  let previewZone = $state('UTC');
  let zoneField = $state<HTMLInputElement>();
  const maxDay = $derived(schedule.unit === 'year' && schedule.month ? new Date(Date.UTC(2000, schedule.month, 0)).getUTCDate() : 31);
  let previewLoading = $state(false);
  const t = (key: keyof typeof scheduleText) => translate(locale, scheduleText[key]);
  const months = $derived(localizedMonths(locale));
  const weekdays = $derived(localizedWeekdays(locale));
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
    zoneField?.setCustomValidity('');
    const snapshot = scheduleInput($state.snapshot(schedule));
    exhausted = false;
    let current = true;
    occurrences = [];
    previewError = undefined;
    const valid = Number.isInteger(snapshot.interval) && snapshot.interval > 0 &&
      Boolean(snapshot.startDate && snapshot.time && snapshot.timeZone) &&
      (snapshot.unit !== 'week' || Boolean(snapshot.weekdays?.length));
    previewLoading = valid;
    if (!valid) return;
    try {
      new Intl.DateTimeFormat(locale, {timeZone: snapshot.timeZone});
    } catch {
      previewError = 'invalidZone';
      zoneField?.setCustomValidity(t('invalidZone'));
      previewLoading = false;
      return;
    }
    const timer = setTimeout(async () => {
      try {
        const result = await preview(snapshot);
        if (current) {
          previewZone = snapshot.timeZone;
          occurrences = result.occurrences;
          exhausted = !occurrences.length;
        }
      } catch {
        if (current) previewError = 'previewFailed';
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
  <label class="setting-field"><span>{t('repeatUnit')}</span>
    <select bind:value={schedule.unit}>
      {#each units as value (value)}<option {value}>{translate(locale, scheduleUnits[value])}</option>{/each}
    </select>
  </label>
  {#if schedule.unit !== 'once'}
    <label class="setting-field"><span>{t('repeatEvery')}</span>
      <input type="number" min="1" max="100000" step="1" required bind:value={schedule.interval} />
    </label>
  {/if}
</div>
<div class="start">
  <label class="setting-field"><span>{t('startDate')}</span><input type="date" required bind:value={schedule.startDate} /></label>
  <label class="setting-field"><span>{t('time')}</span><input type="time" required bind:value={schedule.time} /></label>
  <label class="setting-field"><span>{t('timeZone')}</span>
    <input bind:this={zoneField} list={zonesId} required spellcheck="false" bind:value={schedule.timeZone} />
    <datalist id={zonesId}>
      {#each timeZones as zone (zone)}<option value={zone}></option>{/each}
    </datalist>
  </label>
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
      <label class="setting-field"><span>{t('runOn')}</span>
        <select bind:value={schedule.monthMode}>
          <option value="day">{t('dayOfMonth')}</option>
          <option value="last">{t('lastDayOfMonth')}</option>
          <option value="weekday">{t('weekdayOfMonth')}</option>
        </select>
      </label>
    {:else}
      <label class="setting-field"><span>{t('month')}</span>
        <select bind:value={schedule.month}>
          {#each months as month, index (index)}<option value={index + 1}>{month}</option>{/each}
        </select>
      </label>
    {/if}
    {#if schedule.unit === 'year' || schedule.monthMode === 'day'}
      <label class="setting-field"><span>{t('day')}</span><input type="number" min="1" max={maxDay} step="1" required bind:value={schedule.day} /></label>
    {/if}
  </div>
  {#if schedule.unit === 'month' && schedule.monthMode === 'weekday'}
    <div class="frequency">
      <label class="setting-field"><span>{t('occurrence')}</span>
        <select bind:value={schedule.ordinal}>
          {#each ordinals as value (value)}<option {value}>{translate(locale, scheduleOrdinals[value])}</option>{/each}
        </select>
      </label>
      <label class="setting-field"><span>{t('weekday')}</span>
        <select bind:value={schedule.weekday}>
          {#each weekdays as day, index (index)}<option value={index + 1}>{day}</option>{/each}
        </select>
      </label>
    </div>
  {/if}
{/if}
<section class="preview" aria-label={t('nextRuns')} aria-live="polite">
  <strong>{t('nextRuns')}</strong>
  {#if previewLoading}<p>{t('calculating')}</p>
  {:else if previewError}<p role="alert">{t(previewError)}</p>
  {:else if exhausted}<p>{t('noFuture')}</p>
  {:else if occurrences.length}
    <ol>{#each occurrences as time (time)}<li><TimeText value={time} timeZone={previewZone} {locale} /></li>{/each}</ol>
  {:else}<p>{t('completeSchedule')}</p>{/if}
</section>

<style>
  .setting-field {display:grid;gap:.38rem;min-width:0}
  input:not([type="checkbox"]),select {box-sizing:border-box;width:100%;min-width:0;min-height:2.35rem;font:inherit;color:inherit;background:var(--agent-page);border:1px solid var(--agent-border);border-radius:.5rem;padding:.4rem .6rem}
  select {text-overflow:ellipsis}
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
  @media(max-width:520px){.start {grid-template-columns:repeat(2,minmax(0,1fr))}.start > :last-child {grid-column:1/-1}}
</style>
