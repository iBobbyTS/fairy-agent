<script lang="ts">
  import {onMount, untrack} from 'svelte';
  import {language, type Language} from './i18n/index.ts';
  import {settingsTranslator, type SettingsKey} from './i18n/settings.ts';
  import SettingsActions from './settings/SettingsActions.svelte';
  import SettingsRow from './settings/SettingsRow.svelte';
  import SettingsSection from './settings/SettingsSection.svelte';

  let {active = false}: {active?: boolean} = $props();
  let subscription: PushSubscription | null = null;
  let registration: ServiceWorkerRegistration | undefined;
  let publicKey: Uint8Array<ArrayBuffer>;
  let updating = false;
  let subscriptionLanguage: Language | undefined;
  let languageUpdate = Promise.resolve();
  let registered = $state(false);
  let disabled = $state(true);
  let testing = $state(false);
  let status = $state<SettingsKey>('notificationsChecking');
  let t = $derived(settingsTranslator($language));

  async function api(action: string, current?: PushSubscription | null, locale?: Language) {
    const response = await fetch('/api/notifications/' + action, current ? {
      method: 'POST', headers: {'content-type': 'application/json'},
      body: JSON.stringify({subscription: current.toJSON(), language: locale}),
    } : {});
    if (!response.ok) throw Error();
    return response.json();
  }

  async function registerSubscription(current: PushSubscription) {
    await languageUpdate;
    const locale = $language;
    await api('subscribe', current, locale);
    subscriptionLanguage = locale;
    registered = true;
    status = 'notificationsEnabled';
  }

  $effect(() => {
    const locale = $language;
    const current = subscription;
    if (!registered || !current) return;
    languageUpdate = languageUpdate.then(async () => {
      if (!registered || current !== subscription || locale !== $language || locale === subscriptionLanguage) return;
      await api('language', current, locale);
      subscriptionLanguage = locale;
    }).catch(() => { /* Existing notifications still work. Refresh retries the update. */ });
  });

  async function refreshStatus() {
    if (updating || testing) return;
    const supported = 'serviceWorker' in navigator && 'PushManager' in window && 'Notification' in window;
    const standalone = matchMedia('(display-mode: standalone)').matches
      || (navigator as Navigator & {standalone?: boolean}).standalone;
    const ios = /iPhone|iPod|iPad/.test(navigator.userAgent);
    if (!supported || (ios && !standalone)) {
      status = ios ? 'notificationsInstall' : 'notificationsUnsupported';
      return;
    }

    updating = true;
    disabled = true;
    try {
      // Prepare the registration and key before a tap so the permission prompt retains the gesture.
      if (!registration) {
        const [ready, key] = await Promise.all([
          navigator.serviceWorker.register('/sw.js', {scope: '/'}).then(() => navigator.serviceWorker.ready),
          api('key'),
        ]);
        publicKey = Uint8Array.from(atob(key.publicKey.replace(/-/g, '+').replace(/_/g, '/')), character => character.charCodeAt(0));
        registration = ready;
      }
      subscription = await registration.pushManager.getSubscription();
      registered = false;
      if (subscription) {
        await registerSubscription(subscription);
      } else {
        status = Notification.permission === 'denied' ? 'notificationsDenied' : 'notificationsMainTask';
      }
      disabled = false;
    } catch {
      status = 'notificationsLoadError';
    } finally {
      updating = false;
    }
  }

  onMount(() => { void refreshStatus(); });
  $effect(() => {
    if (active) untrack(() => { void refreshStatus(); });
  });

  async function toggle() {
    if (!registration || updating || testing) return;
    updating = true;
    disabled = true;
    try {
      if (registered && subscription) {
        await api('unsubscribe', subscription);
        registered = false;
        await subscription.unsubscribe();
        subscription = null;
        status = 'notificationsOff';
      } else {
        const permission = await Notification.requestPermission();
        if (permission !== 'granted') {
          status = 'notificationsAllow';
          return;
        }
        subscription = await registration.pushManager.subscribe({userVisibleOnly: true, applicationServerKey: publicKey});
        await registerSubscription(subscription);
      }
    } catch {
      status = 'notificationsServiceError';
    } finally {
      updating = false;
      disabled = false;
    }
  }

  async function sendTest() {
    testing = true;
    try {
      await api('test', subscription, $language);
      status = 'notificationsTestSent';
    } catch {
      status = 'notificationsServiceError';
    } finally {
      testing = false;
    }
  }
</script>

<SettingsSection surface>
  <SettingsRow>
    <div>
      <label id="notifications-label" for="notifications-enable">{t('notificationsEnable')}</label>
      <p class="setting-hint" id="notifications-status" role="status">{t(status)}</p>
    </div>
    <button type="button" class="notification-switch" id="notifications-enable" role="switch" aria-checked={registered}
      aria-labelledby="notifications-label" aria-describedby="notifications-status" {disabled} onclick={toggle}></button>
  </SettingsRow>
  <SettingsRow stacked hidden={!registered}>
    <SettingsActions>
      <button type="button" class="setting-button" id="notifications-test" disabled={disabled || testing} onclick={sendTest}>{t('notificationsTest')}</button>
    </SettingsActions>
  </SettingsRow>
</SettingsSection>
