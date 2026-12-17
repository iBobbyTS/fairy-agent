<script lang="ts">
  import {errorText} from './ambient-api.ts';
  import {authorizeConnector, groupAccounts, type Account, type ConnectorGroup} from './connectors.ts';
  import Icon from './Icon.svelte';
  import ResourceRow from './ResourceRow.svelte';
  import {ambientErrorMessage} from './i18n/ambient.ts';
  import {language} from './i18n/index.ts';
  import {settingsTranslator} from './i18n/settings.ts';

  let {provider, accounts, loading, loadError}: {provider: ConnectorGroup; accounts: Account[]; loading: boolean; loadError?: string} = $props();
  let connecting = $state(false);
  let failed = $state(false);
  let detail = $state('');
  let t = $derived(settingsTranslator($language));

  async function connect() {
    if (connecting) return;
    connecting = true;
    failed = false;
    detail = '';
    try {
      await authorizeConnector(provider);
    } catch (error) {
      connecting = false;
      failed = true;
      detail = errorText(error);
    }
  }
</script>

<section class="resource-list" aria-label={t('connectedAccounts')}>
  <ResourceRow label={t(connecting ? 'connecting' : 'bindAccount')} icon="add"
    disabled={connecting || loading || loadError !== undefined} onclick={() => void connect()} />
  {#if failed}
    <p class="setting-feedback" role="alert">{t('connectFailed')} {ambientErrorMessage($language, detail)}</p>
  {/if}
  {#if loading}<p class="setting-hint" role="status">{t('loadingAccounts')}</p>
  {:else if loadError !== undefined}
    <p class="setting-feedback" role="alert">{t('accountLoadFailed')} {ambientErrorMessage($language, loadError)}</p>
  {:else if !accounts.length}<p class="setting-hint">{t('noAccounts')}</p>{/if}
  {#each groupAccounts(accounts) as [account] (account.id)}
    <ResourceRow label={account.email} subtitle={account.label} inlineSubtitle icon="connectors" href={'#connectors/' + provider + '/' + account.id}>
      {#snippet accessory()}<Icon name="chevron" />{/snippet}
    </ResourceRow>
  {/each}
</section>
