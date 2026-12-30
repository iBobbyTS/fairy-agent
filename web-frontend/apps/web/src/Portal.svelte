<script lang="ts">
  import {onMount, tick, untrack} from 'svelte';
  import ArtifactList from './ArtifactList.svelte';
  import ArtifactPanel from './ArtifactPanel.svelte';
  import ConversationLayout from '@agent/ui/ConversationLayout.svelte';
  import TimeText from '@agent/ui/TimeText.svelte';
  import '@agent/ui/sidebar.css';
  import {ArtifactError, artifactTarget, fileResourceId, uploadFile, type ArtifactEdit, type ArtifactTarget} from './artifact-api.ts';
  import {artifactLinkTarget} from './artifact-links.ts';
  import {
    addArtifactTab, artifactTabKey, closeArtifactTab, mergeArtifactTab, previewArtifactTab, readArtifactTabs, replacedDocument,
    writeArtifactTabs, type ArtifactTabStorage,
  } from './artifact-tabs.ts';
  import './artifact.css';
  import {createActivityReader} from './activity.ts';
  import {createCodeClient} from './direct-client.ts';
  import {routes, saveConnectionMode, type ConnectionMode} from './connection.ts';
  import {nasStatus, setNasMode} from './nas-connection.ts';
  import AppShell from './AppShell.svelte';
  import OverviewLayout from './OverviewLayout.svelte';
  import PageHeader from './PageHeader.svelte';
  import Ambient from './Ambient.svelte';
  import Connectors from './Connectors.svelte';
  import DeviceRow from './DeviceRow.svelte';
  import EmbeddedChat from './EmbeddedChat.svelte';
  import Icon from './Icon.svelte';
  import ResourceRow from './ResourceRow.svelte';
  import Settings from './Settings.svelte';
  import {settingsById, settingsPanelTitle} from './settings/registry.ts';
  import {assistantSettingsPages} from './settings/assistant.ts';
  import type {ChatNavigation, Device, DeviceSummary, PortalProps} from './types.ts';
  import {language, translate, type Translation} from './i18n/index.ts';
  import {portalText} from './i18n/portal.ts';
  import {artifactText} from './i18n/artifacts.ts';

  const tabs = ['chat', 'code', 'ambient', 'artifacts', 'port-forward', 'connectors', 'settings'] as const;
  type Tab = typeof tabs[number];
  // A phone reaches these pages through More, a page of its own whose tab stays selected on each of them. A computer
  // keeps a tab for each and has no More page.
  const morePages = ['artifacts', 'port-forward', 'connectors', 'settings'] as const satisfies readonly Tab[];
  const phoneTabs = ['chat', 'code', 'ambient', 'more'] as const;
  const deviceStates = new Map<string, Translation>([
    ['connecting', portalText.connecting],
    ['direct_error', portalText.direct_error],
    ['ready', portalText.ready],
    ['app_stopped', portalText.app_stopped],
    ['host_starting', portalText.host_starting],
    ['connector_offline', portalText.connector_offline],
    ['not_configured', portalText.not_configured],
    ['bridge_error', portalText.bridge_error],
  ]);
  let t = $derived.by(() => {
    const locale = $language;
    return (key: keyof typeof portalText, values?: Record<string, string | number>) =>
      translate(locale, portalText[key], values);
  });
  interface ForwardedService {
    device: string;
    title: string;
    port: number;
    url: string;
  }

  let {devices: initialDevices, chat, nas, initialMode}: PortalProps & {initialMode: ConnectionMode} = $props();
  // Removing the last private destination must not silently undo a saved private-only policy.
  const savedMode = untrack(() => initialMode);
  let modeSaveFailed = $state(false);
  const hasDirect = untrack(() => !!nas || initialDevices.some(d => d.lanOrigin || d.vpnOrigin)
    || (initialDevices.length > 0 && !['auto', 'cloud'].includes(savedMode)));
  let connectionMode = $state<ConnectionMode>(hasDirect ? savedMode : 'auto');
  let client: ReturnType<typeof createCodeClient> | undefined;
  const pendingStatus = new Set<Device>();
  let refreshFailed = $state(false);
  const activity = createActivityReader(deviceRequest);
  let devices = $state<Device[]>([]);
  let current = $state('');
  let targetSession = $state('');
  let tab = $state<Tab | 'more'>('code');
  let settingsId = $state('');
  let connectorPage = $state('');
  let connectorAccount = $state('');
  let assistantId = $state('');
  let assistantSettings = $state<string>();
  let assistantTitle = $state('');
  let artifactRefresh = $state(0);
  let artifactChanged = false;
  let artifactPanel = $state<ReturnType<typeof ArtifactPanel>>();
  let artifactRequest = 0;
  let artifactTabs = $state<ArtifactTarget[]>([]);
  let artifactActive = $state(0);
  // The tab a single click opened for now; another single click takes its place and a double click keeps it.
  let artifactPreview = $state<number>();
  let artifactScope = $state('');
  let artifactCreating = $state(false);
  let artifactMobile = $state<{scope: string; target: ArtifactTarget}>();
  let artifactShelfOpen = $state(true);
  let artifactLink = $state<ArtifactTarget>();
  // The tools column beside an artifact is open until it is closed for this session.
  let artifactToolsOpen = $state(true);
  let fileInput = $state<HTMLInputElement>();
  let uploading = $state<{percent: number}>();
  let uploadError = $state('');
  let desktopBefore = false;
  let panelWasVisible = false;
  let lastConversation = '#chat';
  let settingsPage = $derived(settingsById.get(settingsId));
  let selected = $derived(devices.find(device => device.id === current));
  let chatNavigation = $state<ChatNavigation>();
  let desktop = $state(false);
  let desktopQuery = $state<MediaQueryList>();
  let historyLabel = $derived(t(tab === 'artifacts'
    ? artifactShelfOpen ? 'closeArtifactSidebar' : 'openArtifactSidebar'
    : chatNavigation?.sidebarOpen ? 'closeChatSidebar' : 'openChatSidebar'));
  let at = $derived((key: keyof typeof artifactText, values?: Record<string, string | number>) =>
    translate($language, artifactText[key], values));
  let moduleTitle = $derived(t(tab));
  let barTabs = $derived(desktop ? [...tabs] : [...phoneTabs]);
  let barSelected = $derived(!desktop && morePages.some(id => id === tab) ? 'more' : tab);
  let sessionLimit = $state(30);
  let codeSessions = $derived(devices.flatMap(device => (device.sessions ?? []).map(session => ({device, session})))
    .sort((a, b) => Number(b.session.running) - Number(a.session.running) || b.session.updatedAt - a.session.updatedAt));
  let heading = $derived(selected?.sessions?.find(session => session.id === targetSession)?.title
    ?? selected?.label ?? (settingsPage ? settingsPanelTitle($language, settingsPage) : undefined)
    ?? (tab === 'chat' ? chatNavigation?.title : undefined)
    ?? (tab === 'ambient' ? assistantTitle || undefined : undefined) ?? moduleTitle);
  let scopeKey = $derived.by(() => {
    if (tab === 'chat') return chatNavigation?.threadId ? 'chat:' + chatNavigation.threadId : undefined;
    if (tab === 'ambient') return assistantId && assistantSettings === undefined ? 'ambient:' + assistantId : undefined;
    if (tab === 'artifacts') return 'library';
    return undefined;
  });
  let panelVisible = $derived(Boolean(scopeKey) && (desktop
    ? artifactCreating || (artifactScope === scopeKey && artifactTabs.length > 0)
    : artifactCreating || artifactMobile?.scope === scopeKey));
  let panelTargets = $derived(desktop ? artifactTabs : artifactMobile ? [artifactMobile.target] : []);
  let panelActive = $derived(desktop ? artifactActive : 0);
  // The artifact page has the Chat structure: its list is the sidebar and the main column always shows the open artifacts.
  // Chat and Ambient keep the side panel, which opens once their own sidebar has given way.
  let sidePanel = $derived(desktop && panelVisible && tab !== 'artifacts');
  let overlayPanel = $derived(!desktop && panelVisible && tab !== 'artifacts');
  let libraryMobileOpen = $derived(!desktop && tab === 'artifacts' && panelVisible);
  // The list column leaves the grid when it is collapsed; a hidden-by-grid column alone would stack it above the content.
  let shelfVisible = $derived(desktop ? artifactShelfOpen : !libraryMobileOpen);
  let detail = $derived(Boolean(current || settingsPage || assistantSettings || connectorPage || (tab === 'chat' && chatNavigation?.detail)
    || libraryMobileOpen));
  let frame: HTMLIFrameElement;
  let chatView = $state<ReturnType<typeof EmbeddedChat>>();
  let syncing = false;
  let generation = 0;
  let launching = $state(false);
  let launchError = $state<'launchFailed' | 'launchTimeout'>();
  let forwardStatus = $state<'forwardLoading' | 'forwardMissing' | 'forwardPartial' | 'forwardEmpty' | 'forwardFailed'>();
  let services = $state<ForwardedService[]>([]);
  let forwardLoading = false;
  // The gateway may name the computers whose port list failed. A gateway without the field still shows the notice.
  let forwardUnavailableIds = $state<string[]>([]);
  let forwardUnavailableDevices = $derived(forwardUnavailableIds
    .map(id => devices.find(device => device.id === id)?.label ?? id));

  async function selectTab(id: Tab | 'more') {
    if (!await route('#' + id)) return;
    if (id === 'chat') chatView?.dispatch('show-list');
  }

  // The rail button opens the sidebar of the module that has one: Chat history or the artifact list.
  function toggleSidebar() {
    if (tab === 'artifacts') artifactShelfOpen = !artifactShelfOpen;
    else if (tab === 'chat') chatView?.dispatch('toggle-history');
  }

  function artifactStorage(): ArtifactTabStorage | undefined {
    try {
      return localStorage;
    } catch {
      return undefined;
    }
  }

  function artifactTabsRecord() {
    return {tabs: artifactTabs, active: artifactActive, ...(artifactPreview === undefined ? {} : {preview: artifactPreview})};
  }

  function persistArtifactTabs() {
    if (!desktop || !artifactScope) return;
    writeArtifactTabs(artifactStorage(), artifactScope, artifactTabsRecord(), desktop);
  }

  // The phone record is memory-only; entering desktop merges its single target into the frozen record.
  function syncArtifactScope(scope: string, wide: boolean) {
    const widthChanged = wide !== desktopBefore;
    const scopeChanged = scope !== artifactScope;
    if (!widthChanged && !scopeChanged) return;
    artifactRequest++;
    desktopBefore = wide;
    if (scopeChanged) artifactCreating = false;
    if (!wide) {
      const seed = widthChanged && !scopeChanged ? artifactTabs[artifactActive] : undefined;
      artifactTabs = [];
      artifactActive = 0;
      artifactPreview = undefined;
      artifactScope = scope;
      if (seed) artifactMobile = {scope, target: seed};
      else if (artifactMobile && artifactMobile.scope !== scope) artifactMobile = undefined;
      return;
    }
    const stored = readArtifactTabs(artifactStorage(), scope, wide);
    if (scope && artifactMobile?.scope === scope) {
      const merged = mergeArtifactTab(stored, artifactMobile.target);
      artifactTabs = merged.tabs;
      artifactActive = merged.active;
      artifactPreview = merged.preview;
      writeArtifactTabs(artifactStorage(), scope, merged, wide);
    } else {
      artifactTabs = stored.tabs;
      artifactActive = stored.active;
      artifactPreview = stored.preview;
    }
    artifactMobile = undefined;
    artifactScope = scope;
  }

  // A file is opened as the item it stays through its versions: its tab is kept by its resource. A target that
  // carries none, as one from a link or from a conversation, has it read once before the file opens.
  // The clicks of a double click reach the file before the first read of its resource is back. They all ask for
  // the same file, so one read answers them all.
  const fileResources = new Map<string, Promise<string>>();
  function fileResource(id: string) {
    let pending = fileResources.get(id);
    if (!pending) {
      pending = fileResourceId(id);
      fileResources.set(id, pending);
      void pending.catch(() => { if (fileResources.get(id) === pending) fileResources.delete(id); });
    }
    return pending;
  }

  // A single click opens the artifact in the one preview tab that the next single click replaces; an explicit open
  // (a link, an upload, a double click) keeps the tab until it is closed.
  async function openArtifactTarget(target: ArtifactTarget, preview = true) {
    const scope = scopeKey;
    if (!scope) return;
    const request = ++artifactRequest;
    if (target.kind === 'file' && !target.resourceId) {
      const resourceId = await fileResource(target.id).catch(() => undefined);
      if (request !== artifactRequest) return;
      if (resourceId) target = {...target, resourceId};
    }
    const record = preview ? previewArtifactTab(artifactTabsRecord(), target) : addArtifactTab(artifactTabsRecord(), target);
    const previous = desktop ? artifactTabs[artifactPreview ?? -1] : artifactMobile?.target;
    const replacing = replacedDocument(previous, desktop ? record.tabs : [target]);
    // While a save finishes, another click or a scope change can supersede this open.
    if (artifactPanel && !await artifactPanel.prepareOpen(target, replacing)) {
      if (request === artifactRequest && !artifactCreating) selectArtifactTarget(replacing ?? target);
      return;
    }
    if (request !== artifactRequest || scope !== scopeKey) return;
    artifactCreating = false;
    if (!desktop) {
      artifactMobile = {scope, target};
      return;
    }
    artifactTabs = record.tabs;
    artifactActive = record.active;
    artifactPreview = record.preview;
    persistArtifactTabs();
  }

  function selectArtifactTarget(target: ArtifactTarget) {
    if (!desktop) return;
    const index = artifactTabs.findIndex(item => artifactTabKey(item) === artifactTabKey(target));
    if (index < 0) return;
    artifactRequest++;
    artifactActive = index;
    persistArtifactTabs();
  }

  function closeArtifactTarget(target: ArtifactTarget) {
    artifactRequest++;
    if (!desktop) {
      artifactMobile = undefined;
      return;
    }
    const index = artifactTabs.findIndex(item => artifactTabKey(item) === artifactTabKey(target));
    if (index < 0) return;
    const record = closeArtifactTab(artifactTabsRecord(), index);
    artifactTabs = record.tabs;
    artifactActive = record.active;
    artifactPreview = record.preview;
    persistArtifactTabs();
  }

  function closeArtifactPanel() {
    artifactRequest++;
    artifactCreating = false;
    if (!desktop) {
      artifactMobile = undefined;
      return;
    }
    artifactTabs = [];
    artifactActive = 0;
    artifactPreview = undefined;
    persistArtifactTabs();
  }

  // Upload file sends each chosen file to the Chat file store. The library lists it from there, and the first one opens.
  async function uploadFiles(event: Event) {
    const input = event.currentTarget as HTMLInputElement;
    const files = Array.from(input.files ?? []);
    input.value = '';
    uploadError = '';
    let uploaded = false;
    for (const file of files) {
      uploading = {percent: 0};
      try {
        const send = (confirmed = false) => uploadFile(file, {confirmed, onProgress: percent => { uploading = {percent}; }});
        let record: Awaited<ReturnType<typeof send>>;
        try {
          record = await send();
        } catch (reason) {
          // The service asks for a decision before it accepts a file over 100 MiB.
          if (!(reason instanceof ArtifactError) || reason.status !== 428) throw reason;
          if (!confirm(at('confirmLargeUpload', {name: file.name}))) break;
          record = await send(true);
        }
        if (!uploaded) openArtifactTarget({kind: 'file', id: record.revisionId, resourceId: record.resourceId, title: record.name}, false);
        uploaded = true;
      } catch (reason) {
        uploadError = at('uploadFailed', {name: file.name}) +
          (reason instanceof ArtifactError && reason.detail ? ' ' + reason.detail : '');
        break;
      }
    }
    uploading = undefined;
    if (uploaded) artifactRefresh++;
  }

  function openArtifactEvent(event: Event) {
    if (!(event instanceof CustomEvent)) return;
    const target = artifactTarget(event.detail);
    if (target) openArtifactTarget(target);
  }

  // A double click on an attachment card opens its artifact for keeps.
  function pinArtifactEvent(event: Event) {
    if (!(event instanceof CustomEvent)) return;
    const target = artifactTarget(event.detail);
    if (target) openArtifactTarget(target, false);
  }

  $effect(() => {
    const wide = desktop;
    const scope = scopeKey ?? '';
    untrack(() => syncArtifactScope(scope, wide));
  });

  // A link to one artifact opens it once the artifact page has taken over its own tabs. The address returns to the
  // page itself, so reloading or going back does not open the artifact again.
  $effect(() => {
    const target = artifactLink;
    if (!target || tab !== 'artifacts' || artifactScope !== scopeKey) return;
    untrack(() => {
      artifactLink = undefined;
      history.replaceState(history.state, '', '#artifacts');
      openArtifactTarget(target, false);
    });
  });

  $effect(() => {
    const open = tab === 'chat' && panelVisible;
    chatView?.setArtifactPanel?.(open);
  });

  $effect(() => {
    const visible = panelVisible;
    untrack(() => {
      if (panelWasVisible && !visible && artifactChanged) {
        artifactRefresh++;
        artifactChanged = false;
      }
      panelWasVisible = visible;
    });
  });

  // A save shows in the list once the panel is not in the way. A name that was changed shows at once, as the
  // list is where the name is read.
  function artifactSaved(renamed?: boolean) {
    artifactChanged = true;
    if (renamed) artifactRefresh++;
  }

  async function editArtifact(edit: ArtifactEdit) {
    if (tab !== 'ambient' && tab !== 'chat') {
      if (!await route(lastConversation)) return;
      await tick();
    }
    if (tab === 'ambient' && assistantId && assistantSettings === undefined) {
      document.dispatchEvent(new CustomEvent('fairy:edit-artifact', {detail:edit}));
    } else {
      if (tab !== 'chat') {
        if (!await route('#chat')) return;
        await tick();
      }
      chatView?.editArtifact(edit);
    }
  }

  function openDevice(id: string, sessionId?: string) {
    history.pushState({dshDetail: true}, '', '#code/' + id + (sessionId ? '/' + sessionId : ''));
    route();
  }

  function frameUrl(device: Device) {
    return device.ui && targetSession ? device.ui + '?dshSession=' + targetSession : device.ui;
  }

  function showFrame(force = false) {
    const url = selected?.state === 'ready' ? frameUrl(selected) : null;
    if (!url) {
      if (frame.hasAttribute('src')) frame.removeAttribute('src');
      return;
    }
    if (force || frame.getAttribute('src') !== url) {
      frame.style.visibility = 'hidden';
      if (hasDirect) frame.allow = framePermissions + (selected?.route && selected.route !== 'cloud' ? '; local-network' : '');
      frame.src = url;
    }
    if (targetSession && location.hash === '#code/' + current + '/' + targetSession) {
      history.replaceState(history.state, '', '#code/' + current);
    }
  }

  function syncFrameKeyboard() {
    const viewport = window.visualViewport;
    if (!selected?.ui || !frame.hasAttribute('src')) return;
    const open = Boolean(viewport && viewport.scale === 1 && viewport.height > 0 &&
      document.documentElement.clientHeight - viewport.height >= 100);
    frame.contentWindow?.postMessage({type: 'fairy-device-keyboard', open}, new URL(selected.ui).origin);
  }

  const framePermissions = 'clipboard-read; clipboard-write; fullscreen; web-share';

  function deviceRequest(device: Device, path: string, options: RequestInit) {
    return client ? client.request(device, path, options) : fetch(path, options);
  }

  function initDevices() {
    client?.cancel();
    if (hasDirect) client = createCodeClient(initialDevices, connectionMode);
    devices = initialDevices.map(device => ({
      ...device, lastCompletedAt: activity.cachedCompletion(device.id),
      ...(hasDirect ? {state: 'connecting', ui: null, route: routes(device, connectionMode, !!device.ui)[0]} : {}),
    }));
  }

  function changeMode(input: HTMLSelectElement) {
    const mode = input.value as ConnectionMode;
    modeSaveFailed = !saveConnectionMode(mode);
    if (modeSaveFailed) {
      input.value = connectionMode;
      return;
    }
    connectionMode = mode;
    setNasMode(mode);
    generation++;
    initDevices();
    if (tab === 'code') void sync();
  }

  function updateStatus(device: Device, value: DeviceSummary) {
    Object.assign(device, {restartStatus: null}, value);
    if (device.state !== 'ready') {
      device.runningTasks = null;
      device.sessions = undefined;
      device.activityUnavailable = false;
    }
  }

  // Probe each target independently. A slow peer or cloud cannot block opening or renewing another device.
  async function syncDevice(device: Device, retry = false) {
    const activeClient = client;
    if (!activeClient || pendingStatus.has(device)) return;
    pendingStatus.add(device);
    const pinned = selected === device && frame.hasAttribute('src') ? device.route : undefined;
    if (retry) {
      launchError = undefined;
      if (!pinned) device.state = 'connecting';
    }
    const value = await activeClient.status(device.id, pinned);
    pendingStatus.delete(device);
    if (activeClient !== client) return;
    if (selected === device && pinned && pinned !== 'cloud' && frame.hasAttribute('src') && value.state !== 'ready') {
      refreshFailed = true;
      return;
    }
    updateStatus(device, value);
    if (selected === device) {
      refreshFailed = false;
      showFrame(retry);
    } else if (!current && tab === 'code') {
      const activeGeneration = generation;
      const route = device.route;
      await activity.read(device, () => generation === activeGeneration && !document.hidden
        && device.route === route && device.state === 'ready');
    }
  }

  async function sync() {
    if (client) {
      if (tab === 'code') await Promise.all((selected ? [selected] : devices).map(device => syncDevice(device)));
      return;
    }
    if (syncing) return;
    syncing = true;
    const initialGeneration = generation;
    try {
      const response = await fetch('/api/devices', {
        credentials: 'same-origin', headers: {accept: 'application/json'}, signal: AbortSignal.timeout(10000),
      });
      if (!response.ok) throw Error('Device status request failed');
      const list: DeviceSummary[] = await response.json();
      for (const value of list) {
        const device = devices.find(item => item.id === value.id);
        if (device) updateStatus(device, value);
      }
      if (current) showFrame();
      else if (tab === 'code') {
        const activeGeneration = generation;
        await Promise.all(devices.map(device => activity.read(device, () => generation === activeGeneration && !document.hidden)));
      }
    } catch {
      for (const device of devices) {
        device.state = 'connector_offline';
        device.runningTasks = null;
        device.sessions = undefined;
        device.activityUnavailable = false;
      }
      if (current) showFrame();
    } finally {
      syncing = false;
      if (initialGeneration !== generation && !current && tab === 'code' && !document.hidden) void sync();
    }
  }

  async function launch() {
    if (!selected || launching) return;
    const target = selected;
    const id = current;
    launching = true;
    launchError = undefined;
    try {
      const response = await deviceRequest(target, '/api/devices/' + id + '/start', {
        method: 'POST', headers: {'content-type': 'application/json'}, body: '{}', credentials: 'same-origin',
      });
      if (!response.ok) throw Error('DSH start request failed');
      for (let attempt = 0; attempt < 26; attempt++) {
        await new Promise(resolve => setTimeout(resolve, 2000));
        if (client && selected !== target) return;
        await sync();
        if (devices.find(device => device.id === id)?.state === 'ready') return;
      }
      if (selected === target) launchError = 'launchTimeout';
    } catch {
      if (selected === target) launchError = 'launchFailed';
    } finally {
      launching = false;
    }
  }

  async function loadForward() {
    if (forwardLoading) return;
    forwardLoading = true;
    forwardStatus = 'forwardLoading';
    forwardUnavailableIds = [];
    try {
      const response = await fetch('/api/port-forward', {signal: AbortSignal.timeout(8000)});
      if (!response.ok) throw Error('Forwarded ports request failed');
      const result: {services: ForwardedService[]; unavailable: boolean; unavailableDevices: string[]} = await response.json();
      if (!Array.isArray(result.services) || !Array.isArray(result.unavailableDevices) ||
          !result.unavailableDevices.every(id => typeof id === 'string' && id.length > 0) ||
          result.unavailable !== (result.unavailableDevices.length > 0)) throw Error('Invalid forwarded ports response');
      const parts = location.hash.slice(1).split('/');
      const requested = parts[0] === 'port-forward' && parts.length > 1;
      if (requested && parts.length === 3) {
        const service = result.services.find(({device, port}) => device === parts[1] && String(port) === parts[2]);
        if (service) {
          history.replaceState(null, '', '#port-forward');
          location.assign(service.url);
          return;
        }
      }
      services = result.services;
      forwardUnavailableIds = result.unavailableDevices;
      forwardStatus = requested ? 'forwardMissing'
        : result.unavailable ? 'forwardPartial'
        : services.length ? undefined : 'forwardEmpty';
    } catch {
      forwardStatus = 'forwardFailed';
    } finally {
      forwardLoading = false;
    }
  }

  function openForward(event: MouseEvent, service: ForwardedService) {
    if (event.button !== 0 || event.ctrlKey || event.metaKey || event.shiftKey || event.altKey) return;
    event.preventDefault();
    location.assign(service.url);
  }

  // Buttons request a replacement; browser history and links have changed the hash already.
  // Do not unmount a panel until all of its document writes have settled. A newer navigation
  // or artifact selection supersedes a slow one, including any focus change on failure.
  async function route(replace?: string) {
    const hash = replace ?? location.hash;
    const request = ++artifactRequest;
    const panel = artifactPanel;
    const [module, assistant, page] = hash.slice(1).split('/');
    const leavingPanel = module !== tab || (tab === 'ambient' && (assistant !== assistantId || page === 'settings'));
    if (panel && leavingPanel) {
      const previous = tab === 'artifacts' ? '#artifacts' : lastConversation;
      await panel.settleDocuments();
      if (request !== artifactRequest || panel !== artifactPanel || !panel.canLeave()) {
        if (!replace && location.hash === hash) history.replaceState(history.state, '', previous);
        return false;
      }
    }
    if (replace) history.replaceState(null, '', replace);
    const parts = location.hash.slice(1).split('/');
    const next = parts[0] === 'code' && devices.some(device => device.id === parts[1]) ? parts[1] : '';
    if (next !== current) {
      launchError = undefined;
      refreshFailed = false;
      // Recheck the session before navigating the frame, even if the list cached a ready response.
      const opening = client && devices.find(device => device.id === next);
      if (opening) opening.state = 'connecting';
    }
    current = next;
    targetSession = current && parts.length === 3 && /^[A-Za-z0-9_-]{1,200}$/.test(parts[2]) ? parts[2] : '';
    tab = parts[0] === 'more' ? 'more' : tabs.find(id => id === parts[0]) ?? 'code';
    connectorPage = tab === 'connectors' && ['add', 'microsoft', 'google', 'outlook', 'gmail', 'google-chat'].includes(parts[1]) ? parts[1] : '';
    connectorAccount = connectorPage && connectorPage !== 'add' && /^[\w-]{1,64}$/.test(parts[2] ?? '') ? parts[2] : '';
    settingsId = tab === 'settings' ? parts[1] ?? '' : '';
    assistantId = tab === 'ambient' && /^[A-Za-z0-9_-]{1,200}$/.test(parts[1] ?? '') ? parts[1] : '';
    const linked = parts[0] === 'artifacts' ? artifactLinkTarget(location.href) : undefined;
    if (linked) artifactLink = linked;
    assistantSettings = assistantId && parts[2] === 'settings'
      ? assistantSettingsPages.find(({id}) => id === parts[3])?.id ?? ''
      : undefined;
    if (tab === 'chat' || (tab === 'ambient' && assistantId && assistantSettings === undefined)) {
      lastConversation = location.hash;
    }
    generation++;
    showFrame(Boolean(targetSession));
    if (tab === 'code') void sync();
    if (tab === 'port-forward') void loadForward();
    return true;
  }

  $effect(() => { document.title = heading + ' · Fairy'; });

  // A computer has no More page. Its address, which a link from a phone carries, opens Code there, as it does when the
  // window is widened while More is open.
  $effect(() => {
    if (desktop && tab === 'more') untrack(() => route('#code'));
  });

  onMount(() => {
    initDevices();
    const query = window.matchMedia('(min-width: 740px)');
    desktopQuery = query;
    function syncDesktop() { desktop = query.matches; }
    syncDesktop();
    query.addEventListener('change', syncDesktop);
    let raf = 0;
    const viewport = window.visualViewport;
    function syncViewport() {
      if (!viewport || viewport.scale !== 1 || viewport.height <= 0) return;
      const root = document.documentElement;
      const height = viewport.height;
      // iOS can pan the visual viewport independently when focusing inside
      // the frame. Follow only the pan that fits inside the layout viewport;
      // when the full height is visible, rubber-band scroll cannot move us.
      const top = Math.min(Math.max(0, viewport.offsetTop), Math.max(0, root.clientHeight - height));
      root.style.setProperty('--vvh', height + 'px');
      root.style.setProperty('--vv-top', top + 'px');
      syncFrameKeyboard();
    }
    function queueViewport() {
      if (!raf) raf = requestAnimationFrame(() => { raf = 0; syncViewport(); });
    }
    function syncVisible() {
      if (!document.hidden) void sync();
    }
    viewport?.addEventListener('resize', queueViewport);
    viewport?.addEventListener('scroll', queueViewport);
    window.addEventListener('resize', queueViewport);
    const hashChanged = () => route();
    window.addEventListener('hashchange', hashChanged);
    document.addEventListener('visibilitychange', syncVisible);
    document.addEventListener('fairy:open-artifact', openArtifactEvent);
    document.addEventListener('fairy:pin-artifact', pinArtifactEvent);
    syncViewport();
    route();
    const interval = setInterval(syncVisible, 30000);
    return () => {
      generation++;
      client?.cancel();
      client = undefined;
      cancelAnimationFrame(raf);
      clearInterval(interval);
      query.removeEventListener('change', syncDesktop);
      viewport?.removeEventListener('resize', queueViewport);
      viewport?.removeEventListener('scroll', queueViewport);
      window.removeEventListener('resize', queueViewport);
      window.removeEventListener('hashchange', hashChanged);
      document.removeEventListener('visibilitychange', syncVisible);
      document.removeEventListener('fairy:open-artifact', openArtifactEvent);
      document.removeEventListener('fairy:pin-artifact', pinArtifactEvent);
    };
  });
</script>

{#snippet connectionSettings(id = 'connection-mode')}
  {#if hasDirect}
    <label class="connection-settings">
      {t('connection')}
      <select {id} value={connectionMode} onchange={event => changeMode(event.currentTarget)}>
        <option value="auto">{t('auto')}</option>
        <option value="lan">{t('lanOnly')}</option>
        <option value="vpn">{t('vpnOnly')}</option>
        <option value="cloud">{t('cloudOnly')}</option>
      </select>
      {#if modeSaveFailed}<span role="alert">{t('storageUnavailable')}</span>{/if}
      {#if nas && $nasStatus}<span data-nas-route={$nasStatus}>NAS · {t($nasStatus)}</span>{/if}
    </label>
  {/if}
{/snippet}

{#snippet deviceCards()}
  {#each devices as device (device.id)}
    <DeviceRow {device} open={() => openDevice(device.id)} />
  {:else}
    <p class="list-caption">{t('noDevices')}</p>
  {/each}
{/snippet}

{#snippet recentSessions()}
    <section aria-label={t('recentSessions')}>
      <h2 class="resource-heading">{t('recentSessions')}</h2>
      {#each codeSessions.slice(0, sessionLimit) as {device, session} (device.id + ':' + session.id)}
        <ResourceRow label={session.title} icon="code" subtitle={[session.project, device.label].filter(Boolean).join(' · ')}
          onclick={() => openDevice(device.id, session.id)}>
          {#snippet time()}<TimeText value={session.updatedAt} locale={$language} label={t('lastActivity')} class="list-row-time" />{/snippet}
          {#snippet accessory()}{#if session.running}<span class="session-active">{t('running')}</span>{/if}{/snippet}
        </ResourceRow>
      {/each}
      {#if codeSessions.length > sessionLimit}
        <button type="button" class="resource-more" onclick={() => sessionLimit += 30}>{t('moreSessions')}</button>
      {/if}
    </section>
{/snippet}

{#snippet forwardCards()}
    {#each services as service (service.device + ':' + service.port)}
      <ResourceRow label={service.title} icon="port-forward"
        subtitle={t('port', {port: service.port}) + ' · ' + (devices.find(device => device.id === service.device)?.label ?? service.device)}
        href={'/#port-forward/' + service.device + '/' + service.port} onclick={event => openForward(event, service)}>
        {#snippet accessory()}<Icon name="external" />{/snippet}
      </ResourceRow>
    {/each}
{/snippet}

<AppShell {desktop}>
  <div class="stage">
    <main class="stage-content" class:with-panel={sidePanel}>
      <section class="view" data-view="chat" hidden={tab !== 'chat' || Boolean(current)}>
        <EmbeddedChat bind:this={chatView} active={tab === 'chat'} {chat} {desktopQuery} onNavigation={state => chatNavigation = state} />
      </section>
      <section class="view" data-view="code" hidden={tab !== 'code' || Boolean(current)}>
        {#if codeSessions.length}
          <OverviewLayout label={t('devices')} cards={deviceCards} status={connectionSettings} children={recentSessions} />
        {:else}
          <OverviewLayout label={t('devices')} cards={deviceCards} status={connectionSettings} />
        {/if}
      </section>
      <section class="view" data-view="ambient" hidden={tab !== 'ambient' || Boolean(current)}>
        <Ambient active={tab === 'ambient'} {assistantId} {desktop} panelOpen={desktop && panelVisible} settings={assistantSettings}
          onSelect={id => route('#ambient' + (id ? '/' + encodeURIComponent(id) : ''))}
          onTitle={title => assistantTitle = title} />
      </section>
      {#if tab === 'artifacts'}
        <section class="view artifact-library" data-view="artifacts" aria-label={t('artifacts')}>
          <h1 class="visually-hidden">{t('artifacts')}</h1>
          <ConversationLayout narrow={!desktop} listVisible={shelfVisible} class="artifact-layout">
            <aside class="artifact-shelf fairy-sidebar" class:desktop hidden={!shelfVisible}>
              <h2 class="fairy-sidebar-title">{t('artifacts')}</h2>
              <button type="button" class="shelf-new" onclick={() => { artifactRequest++; artifactCreating = true; }}>
                <Icon name="add" />{at('newDocument')}
              </button>
              <button type="button" class="shelf-new" disabled={Boolean(uploading)} onclick={() => fileInput?.click()}>
                <Icon name="upload" />{at(uploading ? 'uploading' : 'uploadFile', uploading ? {percent: uploading.percent} : undefined)}
              </button>
              {#if uploadError}<p class="artifact-alert" role="alert">{uploadError}</p>{/if}
              <input type="file" multiple hidden bind:this={fileInput} onchange={uploadFiles} />
              <ArtifactList sidebar refreshKey={artifactRefresh} active={panelTargets[panelActive]} onOpen={openArtifactTarget} />
            </aside>
            <section class="artifact-main" aria-label={at('openArtifacts')} hidden={!desktop && !libraryMobileOpen}>
              <ArtifactPanel bind:this={artifactPanel} page targets={panelTargets} active={panelActive} preview={artifactPreview} {desktop} creating={artifactCreating}
                onSelect={selectArtifactTarget} onClose={closeArtifactTarget} onOpen={openArtifactTarget}
                onCloseCreating={() => artifactCreating = false} onCloseAll={closeArtifactPanel}
                onEdit={editArtifact} onChange={artifactSaved}
                toolsOpen={artifactToolsOpen} onToolsChange={open => artifactToolsOpen = open} />
            </section>
          </ConversationLayout>
        </section>
      {/if}
      <section class="view" data-view="port-forward" hidden={tab !== 'port-forward' || Boolean(current)}>
        <OverviewLayout label={t('forwardServices')} cards={forwardCards}>
          {#snippet status()}
            {#if forwardStatus}
              <div class="forward-status" role={forwardStatus === 'forwardFailed' ? 'alert' : 'status'}>
                <p>{t(forwardStatus)}</p>
                {#if forwardStatus !== 'forwardLoading' && forwardUnavailableDevices.length}
                  <p class="forward-devices">{t('forwardUnavailableDevices', {devices: forwardUnavailableDevices.join(', ')})}</p>
                {/if}
                {#if forwardStatus !== 'forwardLoading'}
                  <div class="forward-actions">
                    <button type="button" class="forward-action" onclick={() => void loadForward()}>{t('forwardRetry')}</button>
                    <a class="forward-action" href="#code">{t('forwardDevices')}</a>
                  </div>
                {/if}
              </div>
            {/if}
          {/snippet}
        </OverviewLayout>
      </section>
      {#if tab === 'connectors'}
        <section class="view" data-view="connectors">
          <Connectors page={connectorPage} accountId={connectorAccount} {desktop} />
        </section>
      {/if}
      <section class="view" data-view="settings" hidden={tab !== 'settings'}>
        <Settings current={settingsPage} {chat} {desktop} network={nas ? connectionSettings : undefined} />
      </section>
      {#if tab === 'more' && !desktop}
        <section class="view" data-view="more">
          <PageHeader title={t('more')} {desktop} />
          <section class="resource-list" aria-label={t('more')}>
            {#each morePages as id (id)}
              <ResourceRow label={t(id)} icon={id} href={'#' + id}>
                {#snippet accessory()}<Icon name="chevron" />{/snippet}
              </ResourceRow>
            {/each}
          </section>
        </section>
      {/if}
      <section id="detail" aria-label={t('deviceDetails')} hidden={!current}>
        <header class="device-detail-bar" class:routed={hasDirect}>
          <button type="button" class="icon-btn" id="back" aria-label={t('backToDevices')} onclick={() => route('#code')}><Icon name="back" /></button>
          <h1 id="title" title={heading}>{heading}</h1>
          {#if selected?.route}
            <div class="route-info">
              <span data-route={selected.route}>{t(selected.route)}</span>
              {#if selected.state !== 'not_configured' && selected.state !== 'connecting'}
                <button type="button" id="retry-device" onclick={() => selected && syncDevice(selected, true)}>{t('retryDevice')}</button>
              {/if}
            </div>
          {/if}
          {#if selected?.state === 'ready' && selected.ui}
            <a class="icon-btn topbar-action" href={frameUrl(selected)} target="_blank" rel="noopener noreferrer"
              aria-label={t('openCode')}><Icon name="external" /></a>
          {/if}
        </header>
        {#if refreshFailed}<div class="refresh-failed" role="status">{t('refreshFailed')}</div>{/if}
        <div class="pane" id="pane-frame" hidden={selected?.state !== 'ready'}>
          <iframe bind:this={frame} class="frame" id="frame" title={selected ? 'DSH · ' + selected.label : 'DSH'}
            allow={framePermissions}
            sandbox="allow-same-origin allow-scripts allow-forms allow-downloads allow-popups allow-popups-to-escape-sandbox"
            onload={event => {
              const target = event.currentTarget;
              if (target instanceof HTMLIFrameElement && target.hasAttribute('src')) {
                target.style.visibility = 'visible';
                syncFrameKeyboard();
              }
            }}></iframe>
        </div>
        <div class="pane" id="pane-state" hidden={selected?.state === 'ready'}>
          <div class="state-card">
            <p id="state-text">{launchError ? t(launchError)
              : translate($language, deviceStates.get(selected?.state ?? '') ?? portalText.unknownState)}</p>
            <button type="button" class="btn" id="launch-btn" hidden={selected?.state !== 'app_stopped'} disabled={launching} onclick={launch}>
              {t(launching ? 'launching' : 'launchDsh')}
            </button>
          </div>
        </div>
      </section>
      {#if sidePanel}
        <ArtifactPanel bind:this={artifactPanel} targets={panelTargets} active={panelActive} preview={artifactPreview} {desktop} creating={artifactCreating}
          onSelect={selectArtifactTarget} onClose={closeArtifactTarget} onOpen={openArtifactTarget}
          onCloseCreating={() => artifactCreating = false} onCloseAll={closeArtifactPanel}
          onEdit={editArtifact} onChange={artifactSaved}
          toolsOpen={artifactToolsOpen} onToolsChange={open => artifactToolsOpen = open} />
      {/if}
    </main>
  </div>
  {#snippet navigation()}
  <div class="tabbar" hidden={!desktop && detail && (tab !== 'chat' || !chatNavigation?.sidebarOpen)}>
    {#if desktop}
      <button type="button" class="rail-history" aria-label={historyLabel} title={historyLabel}
        aria-expanded={tab === 'artifacts' ? artifactShelfOpen : tab === 'chat' ? Boolean(chatNavigation?.sidebarOpen) : undefined}
        disabled={tab !== 'artifacts' && (tab !== 'chat' || !chatNavigation)} onclick={toggleSidebar}>
        <Icon name="sidebar" />
      </button>
    {/if}
    <div class="tabbar-tabs" role="tablist" aria-label={t('navigation')} aria-orientation={desktop ? 'vertical' : 'horizontal'}>
      {#each barTabs as id (id)}
        {@const label = t(id)}
        <button type="button" class="tab" role="tab" data-tab={id} aria-label={label} title={desktop ? label : undefined}
          aria-selected={id === barSelected} onclick={() => selectTab(id)}>
          <Icon name={id} /><span>{label}</span>
        </button>
      {/each}
    </div>
  </div>
  {/snippet}
</AppShell>

{#if overlayPanel}
  <ArtifactPanel bind:this={artifactPanel} targets={panelTargets} active={panelActive} preview={artifactPreview} {desktop} creating={artifactCreating}
    onClose={closeArtifactTarget} onOpen={openArtifactTarget}
    onCloseCreating={() => artifactCreating = false} onCloseAll={closeArtifactPanel}
    onEdit={editArtifact} onChange={artifactSaved}
    toolsOpen={artifactToolsOpen} onToolsChange={open => artifactToolsOpen = open} />
{/if}

<style>
  .connection-settings,.route-info{display:flex;align-items:center;gap:8px;color:var(--agent-text-muted);font-size:13px}
  .connection-settings{margin-bottom:12px;flex-wrap:wrap}
  .connection-settings select,.route-info button{
    font:inherit;color:var(--agent-text);background:var(--agent-raised);border:1px solid var(--agent-border-soft);
    border-radius:10px;min-height:40px;padding:0 10px;cursor:pointer;
  }
  .device-detail-bar.routed{grid-template-columns:44px minmax(0,1fr) auto 44px}
  .routed .topbar-action{grid-column:4}
  .refresh-failed{font-size:13px;color:var(--agent-text-muted);text-align:center;padding:6px}
  /* The artifact page shares the Chat layout: a fixed list column and a main column that fills the rest. */
  .artifact-library{overflow:hidden}
  .artifact-shelf{
    display:flex;flex-direction:column;min-height:0;
    padding:.625rem var(--fairy-sidebar-padding) .5rem;
  }
  .artifact-shelf.desktop{border-right:1px solid var(--agent-border-soft)}
  .shelf-new{
    display:flex;align-items:center;gap:.65rem;min-height:var(--fairy-sidebar-row-height);padding:0 var(--fairy-sidebar-row-padding);
    border:0;border-radius:10px;background:transparent;color:var(--agent-text);font:inherit;font-size:var(--fairy-sidebar-font-size);
    text-align:start;cursor:pointer;
  }
  .shelf-new:hover{background:var(--agent-hover)}
  .shelf-new :global(svg){width:18px;height:18px;flex:none}
  .shelf-new:disabled{opacity:.48;cursor:default}
  .artifact-shelf .artifact-alert{margin:.5rem 0 0}
  .artifact-main{display:flex;flex-direction:column;min-width:0;min-height:0}
  .visually-hidden{position:absolute;width:1px;height:1px;margin:-1px;padding:0;overflow:hidden;clip-path:inset(50%);white-space:nowrap;border:0}
  .forward-status{
    display:grid;gap:10px;margin:18px 20px;padding:14px;border:1px solid var(--agent-border-soft);
    border-radius:12px;background:var(--agent-surface);
  }
  .forward-status p{margin:0;color:var(--agent-text-muted);font-size:13px;overflow-wrap:anywhere}
  .forward-devices{color:var(--agent-text)}
  .forward-actions{display:flex;flex-wrap:wrap;gap:8px}
  .forward-action{
    display:inline-flex;align-items:center;justify-content:center;min-height:44px;padding:8px 14px;
    border:1px solid var(--agent-border-soft);border-radius:8px;background:var(--agent-raised);
    color:var(--agent-text);font:inherit;font-size:13px;text-decoration:none;cursor:pointer;
  }
  .forward-action:hover{background:var(--agent-hover)}
</style>
