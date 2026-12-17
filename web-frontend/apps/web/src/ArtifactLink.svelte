<script lang="ts">
  import {onDestroy} from 'svelte';
  import {artifactHref, copyText} from './artifact-links.ts';
  import type {ArtifactTarget} from './artifact-api.ts';
  import {language, translate} from './i18n/index.ts';
  import {artifactText} from './i18n/artifacts.ts';
  import Icon from './Icon.svelte';

  // The document editor saves before it hands out its target, so a document that was never saved gets a link too.
  let {target}: {target: () => ArtifactTarget | undefined | Promise<ArtifactTarget | undefined>} = $props();
  let copied = $state(false);
  let failed = $state(false);
  let timer: ReturnType<typeof setTimeout> | undefined;
  let t = $derived((key: keyof typeof artifactText) => translate($language, artifactText[key]));

  async function copy() {
    const value = await target();
    if (!value) return;
    failed = !(await copyText(artifactHref(value)));
    copied = !failed;
    clearTimeout(timer);
    timer = setTimeout(() => { copied = false; failed = false; }, 2000);
  }

  onDestroy(() => clearTimeout(timer));
</script>

<button type="button" class="tool-row" onclick={copy}><Icon name={copied ? 'check' : 'link'} />{t('copyLink')}</button>
{#if copied || failed}<p class="artifact-note tool-note" role="status">{t(failed ? 'copyLinkFailed' : 'linkCopied')}</p>{/if}

<style>
  .tool-note{padding:2px 8px;font-size:12px}
</style>
