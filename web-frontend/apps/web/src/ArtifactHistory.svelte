<script lang="ts">
  import {tick, untrack} from 'svelte';
  import TimeText from '@agent/ui/TimeText.svelte';
  import {documentText, fileText, compareSaves, type ArtifactText, type ArtifactVersion, type ArtifactWhere} from './artifact-text.ts';
  import {documentName} from './artifact-names.ts';
  import {language, translate} from './i18n/index.ts';
  import {artifactText} from './i18n/artifacts.ts';
  import Icon from './Icon.svelte';

  let {where, current, selected, disabled, onselect}: {
    where: ArtifactWhere; current: string; selected: ArtifactText; disabled: boolean;
    onselect: (revisionId: string) => void;
  } = $props();
  let t = $derived((key: keyof typeof artifactText, values?: Record<string, string>) =>
    translate($language, artifactText[key], values));
  let groups = $state<ArtifactVersion[]>();
  // The document may have advanced in a different editor since this one loaded its base.
  let head = $derived(where.file ? current : groups?.[0]?.revisionId);
  let comparable = $derived(!where.file && groups && (groups.length > 1 || (groups[0]?.saveCount ?? 0) > 1));
  let failed = $state(false);
  let retry = $state(0);
  let expanded = $state<Partial<Record<string, Promise<ArtifactVersion[]>>>>({});
  let picks = $state<{entry: ArtifactVersion; group: number; point: number}[]>([]);
  let dialog = $state<HTMLDialogElement>();
  let comparison = $state<ReturnType<typeof compareSaves>>();

  // A new head can extend an existing group. Discard both levels together, not when previewing a save.
  $effect(() => {
    void current;
    void retry;
    groups = undefined;
    failed = false;
    expanded = {};
    picks = [];
    let active = true;
    (where.file ? fileText : documentText).versions(where).then(
      items => { if (active) groups = items; },
      () => { if (active) failed = true; },
    );
    return () => { active = false; };
  });

  // A message pins an immutable save. Open its group only when that save isn't already visible at the top level.
  $effect(() => {
    const id = selected.versionId;
    const group = id && groups?.find(item => item.versionId === id);
    if (id && group && group.revisionId !== selected.revisionId) {
      untrack(() => { expanded[id] ??= documentText.versions(where, id); });
    }
  });

  function locate(node: HTMLButtonElement, chosen: boolean) {
    function reveal(active: boolean) {
      if (active) void tick().then(() => node.scrollIntoView({block: 'nearest'}));
    }
    reveal(chosen);
    return {update: reveal};
  }

  function toggle(id: string) {
    if (expanded[id]) delete expanded[id];
    else expanded[id] = documentText.versions(where, id);
  }

  function maker(entry: ArtifactVersion) {
    return entry.maker === 'user' ? t('byUser') : entry.maker === 'chat' ? t('byChat')
      : entry.maker === 'ambient' ? t('byAmbient') : '';
  }

  // Several saves can fall in one minute, including on earlier days. Keep the clock visible for those too.
  let clock = $derived(new Intl.DateTimeFormat($language, {dateStyle: 'short', timeStyle: 'medium', hourCycle: 'h23'}));
  function stamp(entry: ArtifactVersion, range = false) {
    if (entry.at === undefined) return '';
    const end = new Date(entry.at);
    return range && entry.startedAt !== undefined && (entry.saveCount ?? 1) > 1
      ? clock.formatRange(new Date(entry.startedAt), end) : clock.format(end);
  }

  function compare() {
    // Commit order, not selection order or timestamp precision, determines which side is newer.
    const [older, newer] = [...picks].sort((a, b) => b.group - a.group || b.point - a.point);
    comparison = compareSaves(where, older.entry, newer.entry);
    dialog?.showModal();
  }
</script>

{#snippet row(entry: ArtifactVersion, group: number, point = 0)}
  {@const chosen = entry.revisionId === selected.revisionId}
  {@const checked = picks.some(item => item.entry.revisionId === entry.revisionId)}
  {@const name = documentName(entry.title)}
  <div class="save-row">
    <button type="button" class="tool-row version document" title={name} {disabled} aria-current={chosen}
      data-revision-id={entry.revisionId} use:locate={chosen && head !== entry.revisionId}
      onclick={() => onselect(entry.revisionId)}>
      <span>{name}</span>
      <small>{[entry.revisionId === head ? t('current') : '', maker(entry), entry.saveCount === 1 ? t('oneSave') : ''].filter(Boolean).join(' · ')}</small>
      <small>{stamp(entry, true)}</small>
      {#if entry.restoredFrom}
        <small title={entry.restoredFrom}>{t('restoredFrom', {source: entry.restoredFrom.slice(0, 8)})}</small>
      {/if}
    </button>
    {#if comparable}
      <input type="checkbox" aria-label={t('selectSave', {name: name + ' · ' + stamp(entry)})} {checked}
        disabled={disabled || (!checked && picks.length === 2)}
        onchange={() => picks = checked ? picks.filter(item => item.entry.revisionId !== entry.revisionId)
          : [...picks, {entry, group, point}]} />
    {/if}
  </div>
{/snippet}

{#if comparable}
  <div class="artifact-actions compare-actions">
    <button type="button" class="artifact-btn" disabled={disabled || picks.length !== 2} onclick={compare}>
      {t('compare')} ({picks.length}/2)
    </button>
    {#if picks.length}<button class="artifact-btn quiet" type="button" onclick={() => picks = []}>{t('cancel')}</button>{/if}
  </div>
  <dialog bind:this={dialog} aria-label={t('compareSaves')} onclose={() => comparison = undefined}>
    <div class="artifact-actions">
      <strong>{t('compareSaves')}</strong>
      <button type="button" class="artifact-btn artifact-end" onclick={() => dialog?.close()}>{t('close')}</button>
    </div>
    {#if comparison}
      {#await comparison}
        <p role="status">{t('loading')}</p>
      {:then result}
        <p class="removed">− {result.before.title} · {stamp(result.before)}</p>
        <p class="added">+ {result.after.title} · {stamp(result.after)}</p>
        {#if !result.changes.length}<p>{t('sameBody')}</p>{/if}
        {#each result.changes as part}
          <pre class:added={part.added} class:removed={part.removed}>{part.value}</pre>
        {/each}
      {:catch}
        <p role="alert">{t('loadError')}</p>
      {/await}
    {/if}
  </dialog>
{/if}

<div class="versions" role="group" aria-label={t('versions')}>
  {#if failed}
    <p role="alert">{t('loadError')} <button class="artifact-btn quiet" type="button" onclick={() => retry++}>{t('retry')}</button></p>
  {:else if !groups}
    <p role="status">{t('loading')}</p>
  {:else}
    {#each groups as entry, index (entry.revisionId)}
      {#if where.file}
        <button type="button" class="tool-row version file" {disabled} onclick={() => onselect(entry.revisionId)}>
          <span>{entry.title}</span>
          <small>{#if entry.revisionId === current}{t('current')}{:else}{maker(entry)}{#if maker(entry) && entry.at !== undefined} · {/if}{#if entry.at === undefined}{t('version', {number: String(entry.ordinal)})}{:else}<TimeText value={entry.at} locale={$language} />{/if}{/if}</small>
        </button>
      {:else}
        {@const id = entry.versionId}
        {@const saves = id && expanded[id]}
        {@render row(entry, index)}
        {#if id && entry.saveCount && entry.saveCount > 1}
          <button type="button" class="tool-row tool-expander saves" aria-expanded={!!saves} onclick={() => toggle(id)}>
            <span>{t('saveCount', {count: String(entry.saveCount)})}</span><Icon name="chevron" />
          </button>
          {#if saves}
            <div class="points">
              {#await saves}
                <p role="status">{t('loading')}</p>
              {:then points}
                {#each points as point, rank (point.revisionId)}
                  {#if point.revisionId !== entry.revisionId}{@render row(point, index, rank + 1)}{/if}
                {/each}
              {:catch}
                <p role="alert">{t('loadError')} <button type="button" class="artifact-btn quiet"
                  onclick={() => expanded[id] = documentText.versions(where, id)}>{t('retry')}</button></p>
              {/await}
            </div>
          {/if}
        {/if}
      {/if}
    {/each}
  {/if}
</div>

<style>
  .versions{max-height:min(46vh,380px);overflow:auto;display:grid;grid-template-columns:minmax(0,1fr);gap:1px;padding-inline-start:12px}
  .file{justify-content:space-between}
  .version span{min-width:0;overflow:hidden;text-overflow:ellipsis;white-space:nowrap}
  .version small{flex:none;color:var(--agent-text-muted)}
  .versions p{margin:0;padding:6px 8px;font-size:13px;color:var(--agent-text-muted)}
  .save-row{display:flex;align-items:center;gap:4px}
  .save-row input{flex:none;width:16px;height:16px;cursor:pointer}
  .document{display:grid;gap:2px;grid-template-columns:minmax(0,1fr)}
  .document[aria-current=true]{background:var(--agent-selected)}
  .document small,.saves{font-size:12px;overflow-wrap:anywhere}
  .points{padding-inline-start:8px;border-inline-start:1px solid var(--agent-border)}
  .compare-actions{padding:4px 12px}
  dialog{width:min(48rem,94vw);max-height:85dvh;padding:16px;border:1px solid var(--agent-border);border-radius:12px;
    background:var(--agent-raised);color:var(--agent-text);overflow:auto;overflow-wrap:anywhere}
  dialog::backdrop{background:var(--agent-scrim)}
  dialog p,pre{padding:4px 8px;margin:0}
  dialog .artifact-actions{margin-bottom:10px}
  pre{white-space:pre-wrap;font:13px/1.5 ui-monospace,SFMono-Regular,Menlo,monospace}
  .removed{background:color-mix(in srgb,var(--agent-danger) 12%,transparent)}
  .added{background:light-dark(#e1f5e6,#143c2a)}
  pre.removed::before{content:'− '}
  pre.added::before{content:'+ '}
</style>
