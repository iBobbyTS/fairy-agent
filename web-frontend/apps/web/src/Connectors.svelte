<script lang="ts">
  import {onMount} from 'svelte';
  import {errorText, requestJson} from './ambient-api.ts';
  import {authorizeConnector, connectorGroups, connectorProviders, connectorProvider, connectorName, connectorGroup, groupAccounts, type ConnectorProvider, type Account} from './connectors.ts';
  import Icon from './Icon.svelte';
  import ConnectorAccount from './ConnectorAccount.svelte';
  import ConnectorAccounts from './ConnectorAccounts.svelte';
  import OverviewLayout from './OverviewLayout.svelte';
  import PageHeader from './PageHeader.svelte';
  import ResourceRow from './ResourceRow.svelte';
  import {ambientErrorMessage} from './i18n/ambient.ts';
  import {language, translate} from './i18n/index.ts';
  import {portalText} from './i18n/portal.ts';
  import {settingsTranslator} from './i18n/settings.ts';

  let {page, accountId, desktop}: {page: string; accountId: string; desktop: boolean} = $props();
  let service = $derived(connectorProviders.find(item => item.id === page));
  let provider = $derived(connectorGroups.find(item => item.id === (service ? connectorGroup(service.id) : page)));
  let accounts = $state<Account[]>([]);
  let providerAccounts = $derived(accounts.filter(account => connectorGroup(connectorProvider(account)) === provider?.id));
  let selected = $derived(providerAccounts.find(account => account.id === accountId && (!service || connectorProvider(account) === service.id)));
  let linked = $derived(groupAccounts(providerAccounts).find(group => group.some(account => account.id === accountId)) ?? []);
  let connecting = $state(false);
  let connectError = $state<string>();
  let callbackError = $state(false);
  let loading = $state(true);
  let loadError = $state<string>();
  let t = $derived(settingsTranslator($language));
  let nav = $derived.by(() => {
    const locale = $language;
    return (key: keyof typeof portalText) => translate(locale, portalText[key]);
  });

  async function refresh() {
    accounts = (await requestJson<{accounts: Account[]}>('/api/connectors/accounts')).accounts;
  }

  function replaceAccount(saved: Account) {
    accounts = accounts.map(account => account.id === saved.id ? saved : account);
  }

  function removeAccount(id: string) {
    accounts = accounts.filter(account => account.id !== id);
    location.hash = '#connectors';
  }

  async function connectService(id: ConnectorProvider, account: Account) {
    if (connecting) return;
    connecting = true;
    connectError = undefined;
    try {
      await authorizeConnector(id, undefined, {anchorId: account.id});
    } catch (error) {
      connectError = errorText(error);
      connecting = false;
    }
  }

  onMount(() => {
    const url = new URL(location.href);
    callbackError = url.searchParams.get('connector') === 'error';
    if (callbackError) {
      url.searchParams.delete('connector');
      history.replaceState(history.state, '', url);
    }
    const dismiss = () => { callbackError = false; connectError = undefined; };
    window.addEventListener('hashchange', dismiss);
    void refresh().catch(error => { loadError = errorText(error); }).finally(() => { loading = false; });
    return () => window.removeEventListener('hashchange', dismiss);
  });
</script>

{#if page === 'add'}
  <PageHeader title={nav('addConnector')} {desktop} backHref="#connectors" backLabel={nav('backToConnectors')} />
  <section class="resource-list" aria-label={nav('supportedConnectors')}>
    {#each connectorGroups as item (item.id)}
      <ResourceRow label={item.name} icon="connectors" href={'#connectors/' + item.id}>
        {#snippet accessory()}<Icon name="chevron" />{/snippet}
      </ResourceRow>
    {/each}
  </section>
{:else if provider && accountId}
  <PageHeader title={service?.name ?? selected?.email ?? provider.name} {desktop}
    backHref={service && selected ? '#connectors/' + provider.id + '/' + selected.id : '#connectors'}
    backLabel={service && selected ? t('backToConnectorAccount') : nav('backToConnectors')} />
  {#if selected && service}
    {#key selected.id}
      <ConnectorAccount account={selected} onSaved={replaceAccount} onDisconnect={removeAccount} />
    {/key}
  {:else if selected}
    <section class="resource-list" aria-label={t('connectorServices')}>
      {#each provider.services as id (id)}
        {@const entry = linked.find(account => connectorProvider(account) === id)}
        {#if entry}
          <ResourceRow label={connectorName(id)} icon="connectors" subtitle={t(entry.status === 'reauthorize' ? 'reconnect' : 'connectorAuthorized')}
            href={'#connectors/' + id + '/' + entry.id}>
            {#snippet accessory()}<Icon name="chevron" />{/snippet}
          </ResourceRow>
        {:else}
          <ResourceRow label={connectorName(id)} subtitle={t('authorizeConnectorService')} icon="connectors"
            disabled={connecting} onclick={() => void connectService(id, selected!)} />
        {/if}
      {/each}
      {#if connectError}<p class="setting-feedback" role="alert">{t('connectFailed')} {ambientErrorMessage($language, connectError)}</p>{/if}
    </section>
  {:else}
    <p class="list-caption" role={loadError ? 'alert' : 'status'}>{loading ? t('loadingAccounts')
      : loadError !== undefined ? t('accountLoadFailed') + ' ' + ambientErrorMessage($language, loadError)
      : t('accountMissing')}</p>
  {/if}
{:else if provider}
  <PageHeader title={provider.name} {desktop} backHref="#connectors/add" backLabel={nav('backToCatalog')} />
  {#key provider.id}
    {#if callbackError}<p class="list-caption setting-feedback" role="alert">{t('connectFailed')}</p>{/if}
    <ConnectorAccounts provider={provider.id} accounts={providerAccounts} {loading} {loadError} />
  {/key}
{:else}
  <PageHeader title={nav('connectors')} {desktop}>
    {#snippet actions()}
      <a class="icon-btn" href="#connectors/add" aria-label={nav('addConnector')} title={nav('addConnector')}><Icon name="add" /></a>
    {/snippet}
  </PageHeader>
  <OverviewLayout label={nav('connectors')}>
    {#snippet status()}
      {#if loading}
        <p class="list-caption" role="status">{t('loadingAccounts')}</p>
      {:else if loadError !== undefined}
        <p class="list-caption" role="alert">{t('accountLoadFailed')} {ambientErrorMessage($language, loadError)}</p>
      {:else if !accounts.length}
        <p class="list-caption">{nav('noConnectors')}</p>
      {/if}
    {/snippet}
    {#snippet cards()}
      {#each groupAccounts(accounts) as [account] (account.id)}
        {@const group = connectorGroups.find(item => item.id === connectorGroup(connectorProvider(account)))!}
        <ResourceRow label={group.name} icon="connectors" subtitle={account.email} href={'#connectors/' + group.id + '/' + account.id}>
          {#snippet accessory()}<Icon name="chevron" />{/snippet}
        </ResourceRow>
      {/each}
    {/snippet}
  </OverviewLayout>
{/if}
