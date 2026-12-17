<script lang="ts">
  import {language, translate} from './i18n/index.ts';
  import {artifactText} from './i18n/artifacts.ts';
  import Icon from './Icon.svelte';

  let {disabled = false, onAsk}: {disabled?: boolean; onAsk: (instruction: string) => void} = $props();
  let shown = $state(false);
  let instruction = $state('');
  let t = $derived((key: keyof typeof artifactText) => translate($language, artifactText[key]));
</script>

{#if shown}
  <form class="artifact-ask" onsubmit={event => {
    event.preventDefault();
    if (instruction.trim() && !disabled) onAsk(instruction.trim());
  }}>
    <label class="artifact-field">
      <span>{t('instruction')}</span>
      <textarea bind:value={instruction} rows="2" maxlength="4000"></textarea>
    </label>
    <div class="artifact-actions">
      <button type="button" class="artifact-btn quiet" onclick={() => shown = false}>{t('cancel')}</button>
      <button type="submit" class="artifact-btn" disabled={!instruction.trim() || disabled}>{t('continueInChat')}</button>
    </div>
  </form>
{:else}
  <button type="button" class="artifact-btn quiet" {disabled} onclick={() => shown = true}>
    <Icon name="personalization" />{t('askFairy')}
  </button>
{/if}
