<script lang="ts">
  import {untrack} from 'svelte';
  import TimeText from '@agent/ui/TimeText.svelte';
  import {errorText, requestJson, routeId} from './ambient-api.ts';
  import {authorizeConnector, connectorName, connectorProvider, sourceKinds, type Account, type AccountPatch, type ConnectorConsumer, type Permission, type PollInterval} from './connectors.ts';
  import {ambientErrorMessage} from './i18n/ambient.ts';
  import {language} from './i18n/index.ts';
  import {settingsTranslator, type SettingsKey} from './i18n/settings.ts';
  import SettingsActions from './settings/SettingsActions.svelte';
  import SettingsField from './settings/SettingsField.svelte';
  import SettingsRow from './settings/SettingsRow.svelte';
  import SettingsSection from './settings/SettingsSection.svelte';

  let {account, onSaved, onDisconnect}: {
    account: Account;
    onSaved: (account: Account) => void;
    onDisconnect: (id: string) => void;
  } = $props();
  let t = $derived(settingsTranslator($language));
  let labelDraft = $state(untrack(() => account.label));
  let pending = $state(0);
  let action = $state(false);
  let error = $state<SettingsKey>();
  let detail = $state('');
  let queue = Promise.resolve();
  // A change that could not be saved, by the setting it was for. It stays until that setting is saved or the user
  // sets it aside: a later change that succeeds, to this setting or to another, says nothing about it.
  type Failure = {id: string; label: () => string; key: SettingsKey; detail: string};
  let failures = $state.raw<Failure[]>([]);
  // To ask again for a change that was refused, as it was asked for.
  const retries = new Map<string, () => void>();
  let path = $derived('/api/connectors/accounts/' + routeId(account.id));
  let provider = $derived(connectorProvider(account));
  const intervals = $derived<PollInterval[]>(provider === 'outlook' ? ['pollIntervalMinutes', 'calendarPollIntervalMinutes'] : ['pollIntervalMinutes']);
  const intervalLabel = (key: PollInterval) => t(key === 'calendarPollIntervalMinutes' ? 'calendarPollInterval'
    : provider === 'outlook' ? 'mailPollInterval' : 'pollInterval');
  let permissionKeys = $derived<Permission[]>(provider === 'outlook' ? ['mailRead', 'mailDraft', 'mailSend', 'calendarRead', 'calendarWrite']
    : provider === 'gmail' ? ['mailRead', 'mailDraft', 'mailSend'] : ['chatRead']);
  const consumers = ['chat', 'ambient'] as const;
  let permissions = $derived<Record<ConnectorConsumer, Partial<Record<Permission, boolean>>>>({
    chat: account.chatPermissions ?? {},
    ambient: account.permissions ?? {mailRead: true, mailDraft: true, mailSend: account.allowAutoReply, calendarRead: true},
  });

  function fail(key: SettingsKey, cause: unknown) {
    error = key;
    detail = errorText(cause);
  }

  const permissionLabel = (consumer: ConnectorConsumer, key: Permission) =>
    t(consumer === 'chat' ? 'connectorChat' : 'connectorAmbient') + ' · ' + t(key);

  function save(id: string, label: () => string, patch: AccountPatch, restore: () => void) {
    const url = path;
    pending++;
    queue = queue.then(async () => {
      try {
        const result = await requestJson<{account: Account}>(url, 'PATCH', patch);
        failures = failures.filter(item => item.id !== id);
        retries.delete(id);
        onSaved(result.account);
      } catch (cause) {
        // The control goes back to what is saved. The change that was refused stays reported for its setting.
        restore();
        retries.set(id, () => save(id, label, patch, restore));
        failures = [...failures.filter(item => item.id !== id), {id, label, key: 'accountSaveFailed', detail: errorText(cause)}];
      } finally {
        pending--;
      }
    });
  }

  function dismiss(id: string) {
    retries.delete(id);
    failures = failures.filter(item => item.id !== id);
  }

  function saveName(input: HTMLInputElement) {
    const label = input.value.trim();
    labelDraft = label || account.label;
    if (label) save('label', () => t('accountName'), {label}, () => {
      if (labelDraft === label) labelDraft = account.label;
    });
  }

  function saveInterval(key: PollInterval, input: HTMLInputElement) {
    const minutes = input.valueAsNumber;
    const restore = () => { input.value = String(account[key] ?? ''); };
    if (!input.checkValidity() || !Number.isInteger(minutes)) {
      restore();
      return;
    }
    save(key, () => intervalLabel(key), {[key]: minutes}, () => {
      if (input.valueAsNumber === minutes) restore();
    });
  }

  async function changePermission(consumer: ConnectorConsumer, key: Permission, input: HTMLInputElement) {
    const checked = input.checked;
    if (key === 'calendarWrite' && checked && !account.calendarWriteGranted) {
      input.checked = Boolean(permissions[consumer][key]);
      await connect({consumer, calendarWrite: true});
      return;
    }
    if (provider === 'gmail' && (key === 'mailDraft' || key === 'mailSend') && checked && !account.mailWriteGranted) {
      input.checked = Boolean(permissions[consumer][key]);
      await connect({consumer, mailWrite: key === 'mailDraft' ? 'draft' : 'send'});
      return;
    }
    save(consumer + ':' + key, () => permissionLabel(consumer, key), {consumer, permissions: {[key]: checked}}, () => {
      if (input.checked === checked) input.checked = Boolean(permissions[consumer][key]);
    });
  }

  async function connect(options?: Parameters<typeof authorizeConnector>[2]) {
    if (action) return;
    action = true;
    error = undefined;
    try {
      await queue;
      await authorizeConnector(provider, account.id, options);
    } catch (cause) {
      action = false;
      fail('connectFailed', cause);
    }
  }

  async function disconnect() {
    if (action || !confirm(t('confirmDisconnect', {email: account.email}))) return;
    action = true;
    error = undefined;
    try {
      await queue;
      await requestJson(path, 'DELETE');
      onDisconnect(account.id);
    } catch (cause) {
      fail('accountDisconnectFailed', cause);
    } finally {
      action = false;
    }
  }

  function blurOnEnter(event: KeyboardEvent & {currentTarget: HTMLInputElement}) {
    if (event.key === 'Enter' && !event.isComposing) event.currentTarget.blur();
  }
</script>

<div class="account-panel" aria-label={connectorName(provider) + ' · ' + account.email}>
  <p class="account-identity">
    <span class="account-service">{connectorName(provider)}</span>
    <span class="account-email">{account.email}</span>
  </p>
  {#if error}<p class="setting-feedback" role="alert">{t(error)} {ambientErrorMessage($language, detail)}</p>{/if}
  {#each failures as failure (failure.id)}
    <!-- One failed change stays here, with what it was for, until it is saved or set aside. -->
    <p class="setting-feedback" role="alert">{t(failure.key)} {t('changeKeptPrevious', {label: failure.label()})}
      {ambientErrorMessage($language, failure.detail)}
      {#if retries.has(failure.id)}
        <button type="button" class="setting-button secondary" disabled={pending > 0} onclick={() => retries.get(failure.id)?.()}>{t('retry')}</button>
      {/if}
      <button type="button" class="setting-button secondary" onclick={() => dismiss(failure.id)}>{t('dismiss')}</button>
    </p>
  {/each}
  <SettingsSection surface>
    <SettingsRow stacked>
      <SettingsField label={t('accountName')}>
        <input type="text" bind:value={labelDraft} maxlength="128" required disabled={action}
          onchange={event => saveName(event.currentTarget)} onkeydown={blurOnEnter} />
      </SettingsField>
    </SettingsRow>
    {#each intervals as key (key)}
      {@const minutes = account[key]}
      <SettingsRow stacked>
        <SettingsField label={intervalLabel(key)}>
          <input type="number" name={key} value={minutes} min="1" max="1440" step="1" required disabled={action}
            onchange={event => saveInterval(key, event.currentTarget)} onkeydown={blurOnEnter} />
        </SettingsField>
      </SettingsRow>
    {/each}
    {#each sourceKinds(provider) as kind}
      {@const source = account.sources?.find(item => item.kind === kind)}
      <SettingsRow>
        <span>{t(kind === 'mail' ? 'mailLastSync' : kind === 'chat' ? 'chatLastSync' : 'calendarLastSync')}</span>
        <span class="sync-time">
          {#if source?.lastSyncAt}<TimeText value={source.lastSyncAt} locale={$language} />
          {:else}{t('notSynced')}{/if}
        </span>
      </SettingsRow>
      {#if source?.error}<p class="setting-feedback" role="status">{source.error}</p>{/if}
    {/each}
  </SettingsSection>
  <SettingsSection surface>
    {#if provider !== 'google-chat'}
      <!-- Ambient sends what Chat sends. The row below is the same permission for both, so this says what it means. -->
      <p class="setting-hint permission-note">{t('ambientMailSendNote')}</p>
    {/if}
    <table class="permission-table" aria-label={t('allowedOperations')}>
      <thead>
        <tr>
          <th scope="col">{t('allowedOperations')}</th>
          {#each consumers as consumer (consumer)}
            <th scope="col">{t(consumer === 'chat' ? 'connectorChat' : 'connectorAmbient')}</th>
          {/each}
        </tr>
      </thead>
      <tbody>
        {#each permissionKeys as key (key)}
          <tr>
            <th scope="row">{t(key)}</th>
            {#each consumers as consumer (consumer)}
              <td>
                <label class="permission-toggle">
                  <input type="checkbox" aria-label={t(consumer === 'chat' ? 'connectorChat' : 'connectorAmbient') + ' · ' + t(key)}
                    checked={permissions[consumer][key]} disabled={action || account.status === 'reauthorize' ||
                      (consumer === 'chat' ? !account.chatPermissions : !account.permissions)}
                    onchange={event => void changePermission(consumer, key, event.currentTarget)} />
                </label>
                {#if failures.some(item => item.id === consumer + ':' + key)}<small class="permission-unsaved">{t('notSaved')}</small>{/if}
              </td>
            {/each}
          </tr>
        {/each}
      </tbody>
    </table>
  </SettingsSection>
  {#if pending}<p class="setting-hint" role="status">{t('saving')}</p>{/if}
  {#if account.status === 'reauthorize'}<p class="setting-feedback">{t('resumeAccount')}</p>{/if}
  <SettingsActions placement="separated">
    {#if account.status === 'reauthorize'}
      <button type="button" class="setting-button secondary" disabled={action} onclick={() => void connect()}>{t('reconnect')}</button>
    {/if}
    <button type="button" class="setting-button danger" disabled={action} onclick={() => void disconnect()}>{t('disconnect')}</button>
  </SettingsActions>
</div>

<style>
  .account-panel {width:min(100%,48rem);margin-inline:auto;padding:clamp(14px,3vw,34px);display:grid;gap:16px}
  .account-panel > p {margin:0}
  .account-identity {display:flex;flex-wrap:wrap;gap:4px 10px;align-items:baseline;font-size:.875rem}
  .account-service {color:var(--agent-text-muted)}
  .account-email {font-weight:600;overflow-wrap:anywhere}
  .sync-time {text-align:end;color:var(--agent-text-muted);overflow-wrap:anywhere}
  .permission-note {margin:0;padding:0 1rem 4px}
  .permission-table {width:100%;border-collapse:collapse;font-size:.875rem}
  .permission-table thead {color:var(--agent-text-muted)}
  .permission-table th,.permission-table td {padding:0.75rem 0.625rem;border-bottom:1px solid var(--agent-border-soft)}
  .permission-table tr:last-child td,.permission-table tbody tr:last-child th {border-bottom:0}
  .permission-table th:first-child {text-align:start;padding-inline-start:1rem}
  .permission-table th:not(:first-child),.permission-table td {text-align:center;width:clamp(3.5rem,13vw,6rem)}
  .permission-table tbody th {font-weight:normal}
  .permission-table td {padding:.2rem .35rem}
  .permission-toggle {display:inline-grid;place-items:center;min-width:44px;min-height:44px;border-radius:8px;cursor:pointer}
  .permission-toggle:hover {background:var(--agent-hover)}
  .permission-toggle:has(input:disabled) {cursor:default;background:none}
  .permission-table input {display:inline-block;margin:0;vertical-align:middle;accent-color:var(--agent-action);width:18px;height:18px;cursor:pointer}
  .permission-table input:disabled {cursor:default}
  .permission-unsaved {display:block;color:var(--agent-text-muted);font-size:.72rem;line-height:1.1}

</style>
