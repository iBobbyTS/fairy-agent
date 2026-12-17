<script lang="ts">
  import { language, t } from './i18n';
  import { chatText } from './locale-text';
  import '@agent/ui/sidebar.css';
  import ConversationLayout from '@agent/ui/ConversationLayout.svelte';
  import TimeText from '@agent/ui/TimeText.svelte';
  import type { ChatNavigation } from '@agent/contracts/chat';
  import { tick, untrack } from 'svelte';
  import { on } from 'svelte/events';
  import { SvelteMap } from 'svelte/reactivity';
  import { availableChoice, canRetryRequest, messageOf, request, readDraft, storeDraft, type AiSearchResult, type AiSearchStep, type AiSource, type ChatFile, type Collection, type DraftArtifact, type ForkResult, type MessageRow, type ModelCatalog, type ModelChoice, type ResourceScope, type RowArtifact, type SearchType, type Selection, type Thread, type ThreadPage, type Highlight } from './api';
  import AiSearch from './AiSearch.svelte';
  import Conversation from './Conversation.svelte';
  import Composer from './Composer.svelte';
  import FileLibrary from './FileLibrary.svelte';
  import AssistantNotice from './AssistantNotice.svelte';
  import Icon from './Icon.svelte';
  import IconButton from './IconButton.svelte';
  import OrganizerDialog, { type OrganizerAction } from './OrganizerDialog.svelte';
  import ProjectPage from './ProjectPage.svelte';
  import ThreadActions, { type ThreadAction } from './ThreadActions.svelte';
  import type { VersionAnchor } from './message-versions';
  import { artifactEditRequest } from './artifact-request';
  import { artifactKey } from './artifact-links';
  import { artifactPanelOpen } from './artifact-panel';
  import { anchoredBranch, parseChatLocation, recordsLanding } from './chat-location';

  let { apiBase = '/api/chat', startInList = false, navigationTarget, syncLocation = false, desktopQuery, onPortalNavigation }: {
    apiBase?: string;
    startInList?: boolean;
    navigationTarget?: HTMLElement;
    syncLocation?: boolean;
    desktopQuery?: MediaQueryList;
    onPortalNavigation?: (state: ChatNavigation) => void;
  } = $props();

  const base = $derived(apiBase.replace(/\/$/, ''));
  const storageKey = $derived('agent-chat:' + base);
  let threads = $state.raw<Thread[]>([]);
  let focusedThread = $state.raw<Thread>();
  let requestedMessage = $state.raw<import('./search-highlight').SearchTarget>();
  let nextPage = $state<number | null>(null);
  let searchItems = $state.raw<Thread[]>([]);
  let searchNext = $state<number | null>(null);
  let searching = $state(false);
  let searchIncomplete = $state(false);
  let searchError = $state('');
  let searchType = $state<SearchType>('exact_text');
  type AiRun = { step: number; inFlight?: boolean; result?: AiSearchResult; error?: string };
  const aiRuns = new SvelteMap<string, AiRun>();
  let aiEnabled = $state(false);
  let searchCatalog = $state.raw<{ api: string; revision: number }>();
  let deletedSearchThreads = $state.raw(new Set<string>());
  let paging = $state(false);
  let pagingRequest = 0;
  let dialogThreads = $state.raw<Thread[]>();
  const pageSize = 30;
  let collections = $state.raw<Collection[]>([]);
  type CollectionPosition = { targetId: string; position: 'before' | 'after' };
  type CollectionGesture = {
    id: string; input: 'pointer' | 'touch'; identifier: number;
    summary: HTMLElement; history: HTMLElement; x: number; y: number; startedAt: number;
  };
  let collectionGesture: CollectionGesture | undefined;
  let draggingCollection = $state<string>();
  let suppressCollectionClick: HTMLElement | undefined;
  let collectionDrop = $state.raw<CollectionPosition>();
  let savingCollectionOrder = $state(false);
  let collectionScrollFrame = 0;
  let organizerAction = $state.raw<OrganizerAction | null>(null);
  let draftCollectionId = $state<string>();
  let projectId = $state<string>();
  let fileLibrary = $state.raw<{
    scope: ResourceScope;
    navigation: number;
    attach: (file: ChatFile) => void;
  }>();
  let fileLibraryRevision = $state(0);
  let fileLibraryOpener: HTMLElement | undefined;
  let historyRevision = 0;
  let catalog = $state.raw<ModelCatalog | null>(null);
  let selection = $state.raw<Selection | null>(null);
  let preferred = $state.raw<string[]>([]);
  // Selections reach the server in the background. This holds one until the thread list carries it.
  let visits = $state.raw<Record<string, string[]>>({});
  let versionAnchor = $state.raw<VersionAnchor>();
  let showList = $state(untrack(() => startInList));
  let loading = $state(true);
  let creating = $state(false);
  let error = $state('');
  let loadError = $state('');
  let loadAttempt = $state(0);
  let createError = $state<{ text: string; draft: string; retry: boolean; projectId?: string } | null>(null);
  let navigation = $state(0);
  let width = $state(960);
  let drawerOpen = $state(untrack(() => startInList && !onPortalNavigation));
  let desktopHistoryOpen = $state(true);
  let historyOpener: HTMLElement | undefined;
  let historyButton = $state<HTMLButtonElement>();
  let newChatButton = $state<HTMLButtonElement>();
  let composer = $state<HTMLTextAreaElement>();
  let projectComposer = $state<HTMLTextAreaElement>();
  const homeDraftKey = untrack(() => 'chat-draft:' + base + '/new');
  const savedDraft = readDraft(homeDraftKey);
  let draft = $state(savedDraft.text);
  let attachments = $state<ChatFile[]>(savedDraft.files);
  let artifacts = $state<DraftArtifact[]>(savedDraft.artifacts);
  $effect(() => storeDraft(homeDraftKey, draft, attachments, artifacts));
  let filter = $state('');
  const aiQuery = $derived(filter.trim());
  const aiMode = $derived(aiEnabled && Boolean(aiQuery));
  const searchRevision = $derived(searchCatalog?.api === base ? searchCatalog.revision : undefined);
  const aiRun = $derived(aiRuns.get(aiKey(base, aiQuery, searchRevision)));
  const aiResult = $derived.by(() => {
    const result = aiRun?.result;
    if (!result || !deletedSearchThreads.size) return result;
    const sources = result.sources.filter(source => !deletedSearchThreads.has(source.threadId));
    const ids = new Set(sources.map(source => source.id));
    const claims = result.claims.filter(claim => claim.citations.every(id => ids.has(id)));
    return { ...result, sources, claims };
  });
  let firstThread: { thread: Thread; draftKey: string; collectionId?: string } | undefined;
  let optimistic = $state.raw<{ navigation: number; row: Extract<MessageRow, { role: 'user' }>; choice: ModelChoice }>();
  const firstMessage = $derived(optimistic?.navigation === navigation ? optimistic : undefined);
  let choice = $state<ModelChoice | null>(null);

  let portalDesktop = $state(untrack(() => desktopQuery?.matches));
  $effect(() => {
    const query = desktopQuery;
    if (!query) return;
    const sync = () => { portalDesktop = query.matches; };
    sync();
    query.addEventListener('change', sync);
    return () => query.removeEventListener('change', sync);
  });
  const compact = $derived(portalDesktop === undefined ? width < 740 : !portalDesktop);
  const sidebarOpen = $derived(compact ? drawerOpen : desktopHistoryOpen && !$artifactPanelOpen);
  const canReorderCollections = $derived(collections.length > 1 && !filter.trim());
  const shownChoice = $derived(availableChoice(catalog, choice) ??
    availableChoice(catalog, { model: catalog?.defaultModel ?? '', effort: '' }) ?? { model: '', effort: '' });
  const visibleThreads = $derived(filter.trim() ? searchItems : threads);
  const archivedThreads = $derived(visibleThreads.filter(item => item.archived));
  const activeThreads = $derived(visibleThreads.filter(item => !item.archived));
  const pinnedThreads = $derived(activeThreads.filter(item => item.pinned));
  const organizedHistory = $derived.by(() => {
    const grouped = new Map(collections.map(collection => [collection.id, [] as Thread[]]));
    const unclassified: Thread[] = [];
    for (const thread of activeThreads) {
      if (thread.pinned) continue;
      const members = thread.collectionId && grouped.get(thread.collectionId);
      if (members) members.push(thread);
      else unclassified.push(thread);
    }
    return { unclassified, grouped };
  });
  const draftCollection = $derived(collections.find(item => item.id === draftCollectionId));
  const activeProject = $derived(collections.find(item => item.id === projectId && item.kind === 'project'));
  const projects = $derived(collections.filter(item => item.kind === 'project'));
  const historyId = $props.id();

  const selectedThread = $derived(threads.find(item => item.id === selection?.threadId) ??
    (focusedThread?.id === selection?.threadId ? focusedThread : undefined));
  const conversation = $derived(selectedThread && selection && !showList ? {
    thread: selectedThread,
    branchId: selection.branchId,
    path: `${base}/threads/${selectedThread.id}/branches/${selection.branchId}`,
  } : null);

  function openFileLibrary(scope: ResourceScope, attach: (file: ChatFile) => void) {
    fileLibraryOpener = document.activeElement instanceof HTMLElement ? document.activeElement : undefined;
    fileLibrary = { scope, navigation, attach };
    if (!collections.length) {
      const api = base;
      void request<Collection[]>(api + '/collections').then(value => {
        if (api === base && !collections.length) collections = value;
      }).catch(() => {});
    }
  }

  function closeFileLibrary() {
    fileLibrary = undefined;
    const opener = fileLibraryOpener;
    fileLibraryOpener = undefined;
    void tick().then(() => opener?.focus({ preventScroll: true }));
  }

  function writeThreadLocation(threadId: string, replace = false) {
    if (!syncLocation) return;
    const current = location.hash;
    if (startInList && current !== '#chat' && !current.startsWith('#chat/')) return;
    const next = threadId ? '#chat/' + threadId : '#chat';
    if (current === next || (!current && !threadId)) return;
    if (replace) history.replaceState(history.state, '', next);
    else history.pushState(null, '', next);
  }

  function restoreSelection(items: Thread[], threadId?: string, recordDefault = true) {
    let saved: Selection | null = null;
    try { saved = JSON.parse(localStorage.getItem(storageKey) ?? 'null'); } catch {}
    const thread = items.find(item => item.id === (threadId ?? saved?.threadId));
    focusedThread = thread;
    const order = thread ? orderOf(thread) : [];
    // The branch this browser had open counts as the last selection of a chat whose preference was never recorded.
    const opened = thread?.branches.find(item => thread.id === saved?.threadId && item.id === saved.branchId);
    const branch = opened && (!order.length || order[0] === opened.id) ? opened
      : thread && preferredBranch(thread, order);
    preferred = thread && branch ? [branch.id, ...order.filter(id => id !== branch.id)] : [];
    if (recordDefault && thread && branch && !order.length) remember(thread.id, preferred);
    versionAnchor = undefined;
    selection = thread && branch ? { threadId: thread.id, branchId: branch.id } : null;
    return selection;
  }

  function readThreadLocation(items: Thread[], refreshOnMiss = false) {
    const hash = location.hash;
    const target = parseChatLocation(hash);
    if (target?.kind === 'project') {
      showProject(target.projectId, false);
      return;
    }
    if (hash === '#chat' || hash.startsWith('#chat/')) projectId = undefined;
    if (hash.startsWith('#chat/')) {
      const threadId = target?.kind === 'thread' ? target.threadId : undefined;
      requestedMessage = undefined;
      if (threadId && restoreSelection(items, threadId, false)) {
        const order = focusedThread ? orderOf(focusedThread) : [];
        const anchor = target?.kind === 'thread' && focusedThread
          ? anchoredBranch(focusedThread, order, target) : undefined;
        if (anchor) {
          selection = { threadId, branchId: anchor.branchId };
          preferred = anchor.order;
          try { localStorage.setItem(storageKey, JSON.stringify(selection)); } catch {}
          if (anchor.messageId !== undefined) requestedMessage = { messageId: anchor.messageId, keyword: '' };
        }
        // Record the branch the user landed on once, after a link that names one has been applied.
        if (focusedThread && recordsLanding(order, anchor)) remember(threadId, preferred);
        navigation++;
        showList = false;
        drawerOpen = false;
      } else if (refreshOnMiss && threadId) {
        const startedOn = ++navigation;
        void request<Thread>(base + '/threads/' + threadId).then(item => {
          if (location.hash !== hash || navigation !== startedOn) return;
          readThreadLocation([item]);
        }).catch(cause => {
          if (location.hash !== hash || navigation !== startedOn) return;
          error = messageOf(cause);
          openList();
        });
      } else {
        writeThreadLocation('', true);
        openList();
      }
    } else if (hash === '#chat' || (!startInList && !hash)) {
      if (onPortalNavigation) showPortalHome();
      else openList();
    }
  }

  // The server keeps the branches the user opened, most recent first. Scheduled tasks and delegations use the first.
  function visitedBranches(threadId: string): string[] {
    const thread = threads.find(item => item.id === threadId);
    return thread ? orderOf(thread) : visits[threadId] ?? [];
  }
  function orderOf(thread: Thread): string[] {
    const saved = thread.visitedBranches ?? [];
    const local = visits[thread.id];
    return local && local[0] !== saved[0] ? local : saved;
  }
  // The server keeps the branch the user opened last, and a delegation or a scheduled task that names no branch
  // lands there. The writes of one chat follow each other, and each carries the latest choice, so a slow earlier
  // request cannot replace a later one. A choice that could not be saved stays in view until it is saved.
  type BranchWrite = { order: string[]; wanted: number; sent: number; queue: Promise<void> };
  const branchWrites = new Map<string, BranchWrite>();
  let unsavedBranch = $state.raw<{ threadId: string }>();
  function remember(threadId: string, order: string[]) {
    visits = { ...visits, [threadId]: order };
    const api = base;
    const entry = branchWrites.get(threadId) ?? { order: [], wanted: 0, sent: 0, queue: Promise.resolve() };
    entry.order = order;
    entry.wanted++;
    branchWrites.set(threadId, entry);
    entry.queue = entry.queue.then(async () => {
      if (entry.sent === entry.wanted) return;
      const wanted = entry.sent = entry.wanted;
      try {
        const thread = await request<Thread>(api + '/threads/' + threadId, { branchId: entry.order[0] }, 'PATCH');
        // The list then agrees with what the server saved.
        threads = threads.map(item => item.id === thread.id ? { ...item, visitedBranches: thread.visitedBranches } : item);
        if (unsavedBranch?.threadId === threadId) unsavedBranch = undefined;
      } catch (cause) {
        // A newer choice is waiting and is sent next: its result is what counts. A chat that is gone has no branch to save.
        if (entry.wanted === wanted && (cause as { status?: number } | null)?.status !== 404) unsavedBranch = { threadId };
      }
    });
  }

  function retryBranch() {
    const failed = unsavedBranch;
    const order = failed && visits[failed.threadId];
    if (!failed || !order?.length) return;
    unsavedBranch = undefined;
    remember(failed.threadId, order);
  }
  const branchNotice = $derived(unsavedBranch ? { text: $t(chatText.branchChoiceUnsaved),
    action: { label: $t(chatText.retry), run: retryBranch } } : undefined);

  function preferredBranch(thread: Thread, visits = orderOf(thread)) {
    const branchById = new Map(thread.branches.map(branch => [branch.id, branch]));
    return branchById.get(visits.find(id => branchById.has(id)) ?? '') ?? thread.branches[0];
  }

  function select(threadId: string, branchId: string, anchor?: VersionAnchor) {
    projectId = undefined;
    const value = { threadId, branchId };
    focusedThread = threads.find(item => item.id === threadId) ??
      (focusedThread?.id === threadId ? focusedThread : searchItems.find(item => item.id === threadId));
    navigation++;
    versionAnchor = anchor;
    requestedMessage = undefined;
    preferred = [branchId, ...visitedBranches(threadId).filter(id => id !== branchId)];
    selection = value;
    showList = false;
    remember(threadId, preferred);
    try { localStorage.setItem(storageKey, JSON.stringify(value)); } catch {}
    writeThreadLocation(threadId);
  }

  async function openHistory() {
    if (!compact && !onPortalNavigation) return;
    historyOpener = document.activeElement instanceof HTMLElement ? document.activeElement : undefined;
    if (compact) drawerOpen = true;
    else desktopHistoryOpen = true;
    await tick();
    newChatButton?.focus();
  }

  async function closeHistory() {
    drawerOpen = false;
    if (!compact && onPortalNavigation) desktopHistoryOpen = false;
    await tick();
    (historyButton ?? historyOpener)?.focus();
  }

  function showPortalHome() {
    navigation++;
    selection = null;
    projectId = undefined;
    showList = true;
    drawerOpen = false;
  }

  function portalLeftAction() {
    if (conversation || firstMessage || activeProject) {
      showPortalHome();
      writeThreadLocation('', true);
      void openHistory();
    } else if (sidebarOpen) void closeHistory();
    else void openHistory();
  }

  function openList() {
    navigation++;
    showList = true;
    void openHistory();
  }

  function showProject(id: string, navigate = true) {
    createError = null;
    navigation++;
    projectId = id;
    selection = null;
    showList = true;
    draftCollectionId = undefined;
    filter = '';
    if (compact) void closeHistory();
    if (navigate) writeThreadLocation('project/' + id);
  }

  async function openProjectComposer(id: string) {
    showProject(id);
    await tick();
    projectComposer?.focus();
  }

  function openProjectChat(thread: Thread) {
    const branch = preferredBranch(thread);
    if (!branch) return;
    update(thread);
    select(thread.id, branch.id);
    if (compact) void closeHistory();
  }

  async function newChat(collectionId?: string) {
    if (creating) return;
    projectId = undefined;
    navigation++;
    selection = null;
    showList = true;
    draftCollectionId = collectionId;
    filter = '';
    error = '';
    createError = null;
    firstThread = undefined;
    try { localStorage.removeItem(storageKey); } catch {}
    writeThreadLocation('');
    if (compact) drawerOpen = false;
    await tick();
    composer?.focus();
  }

  function keyboardInHistory(event: KeyboardEvent & { currentTarget: HTMLElement }) {
    if (!compact || !drawerOpen) return;
    if (event.key === 'Escape') {
      if (event.currentTarget.querySelector('.ac-thread-menu:popover-open')) return;
      event.stopPropagation();
      void closeHistory();
    } else if (event.key === 'Tab' && !startInList) {
      const items = [...event.currentTarget.querySelectorAll<HTMLElement>('button:enabled, input:enabled, summary')]
        .filter(item => item.getClientRects().length);
      const first = items[0], last = items.at(-1);
      if (event.shiftKey && document.activeElement === first) { event.preventDefault(); last?.focus(); }
      if (!event.shiftKey && document.activeElement === last) { event.preventDefault(); first?.focus(); }
    }
  }

  $effect(() => {
    const target = navigationTarget;
    if (!target) return;
    const home = onPortalNavigation ? showPortalHome : openList;
    const toggleHistory = () => { desktopHistoryOpen = !desktopHistoryOpen; };
    const create = () => { void newChat(); };
    const manage = () => { if (activeProject) void manageCollection(activeProject); };
    target.addEventListener('agent-chat:show-list', home);
    target.addEventListener('agent-chat:header-left', portalLeftAction);
    target.addEventListener('agent-chat:toggle-history', toggleHistory);
    target.addEventListener('agent-chat:new-chat', create);
    target.addEventListener('agent-chat:manage-project', manage);
    return () => {
      target.removeEventListener('agent-chat:show-list', home);
      target.removeEventListener('agent-chat:header-left', portalLeftAction);
      target.removeEventListener('agent-chat:toggle-history', toggleHistory);
      target.removeEventListener('agent-chat:new-chat', create);
      target.removeEventListener('agent-chat:manage-project', manage);
    };
  });

  $effect(() => {
    function prepare(event: Event) {
      if (!location.hash.startsWith('#chat') || conversation || firstMessage) return;
      const next = artifactEditRequest(event);
      if (!next) return;
      if (activeProject) showPortalHome();
      draft = [draft.trim(), next].filter(Boolean).join('\n\n');
      void tick().then(() => composer?.focus());
    }
    document.addEventListener('fairy:edit-artifact', prepare);
    return () => document.removeEventListener('fairy:edit-artifact', prepare);
  });

  $effect(() => {
    onPortalNavigation?.({
      title: conversation?.thread.title ?? (firstMessage ? $t(chatText.newChat) : activeProject?.name ?? $t(chatText.chat)),
      detail: Boolean(conversation || firstMessage || activeProject),
      sidebarOpen,
      project: !firstMessage && Boolean(activeProject),
      creating,
      threadId: conversation?.thread.id,
    });
  });

  $effect(() => {
    if (!syncLocation) return;
    const onHashChange = () => {
      if (!loading) readThreadLocation(threads, true);
    };
    window.addEventListener('hashchange', onHashChange);
    return () => window.removeEventListener('hashchange', onHashChange);
  });

  $effect(() => {
    loadAttempt;
    let current = true;
    loading = true;
    loadError = '';
    collections = [];
    selection = null;
    showList = startInList;
    const api = base;
    void request<ThreadPage>(listUrl(api)).then(async page => {
      if (!current) return;
      acceptSearchRevision(api, page.searchRevision);
      const items = [...page.items];
      threads = page.items;
      nextPage = page.next;
      if (!onPortalNavigation && (!syncLocation || !location.hash.startsWith('#chat/'))) {
        let saved: Selection | null = null;
        try { saved = JSON.parse(localStorage.getItem(storageKey) ?? 'null'); } catch {}
        if (saved?.threadId && !items.some(item => item.id === saved?.threadId)) {
          const thread = await request<Thread>(api + '/threads/' + saved.threadId).catch(() => undefined);
          if (thread) items.push(thread);
        }
      }
      if (!current) return;
      if (syncLocation && (location.hash.startsWith('#chat/') || location.hash === '#chat')) {
        if (startInList && !onPortalNavigation && location.hash === '#chat') restoreSelection(items);
        readThreadLocation(items, true);
      } else {
        const restored = restoreSelection(items);
        if (restored && !startInList) writeThreadLocation(restored.threadId, true);
      }
    }).catch(cause => {
      if (current) loadError = messageOf(cause);
    }).finally(() => {
      if (current) loading = false;
    });
    if (syncLocation && location.hash.startsWith('#chat/project/')) {
      void request<Collection[]>(api + '/collections').then(value => {
        if (current) collections = value;
      }).catch(cause => {
        if (current) loadError = messageOf(cause);
      });
    }
    return () => { current = false; };
  });

  $effect(() => {
    loadAttempt;
    const api = base;
    catalog = null;
    let pending: AbortController | undefined;
    function refreshModels() {
      pending?.abort();
      const controller = pending = new AbortController();
      void request<ModelCatalog>(api + '/models', undefined, 'GET', controller.signal).then(value => {
        if (!controller.signal.aborted) catalog = value;
      }).catch(() => {});
    }
    window.addEventListener('fairy:models-changed', refreshModels);
    refreshModels();
    return () => {
      pending?.abort();
      window.removeEventListener('fairy:models-changed', refreshModels);
    };
  });

  $effect(() => {
    if (loading || !sidebarOpen) return;
    let current = true;
    let timer: ReturnType<typeof setTimeout>;
    const api = base;
    const target = navigationTarget;
    async function refresh() {
      if (!document.hidden && !target?.closest('[hidden]')) {
        try {
          await refreshHistory(api, () => current);
        } catch {
          // Keep the current list while the connection recovers.
        }
      }
      if (current) timer = setTimeout(refresh, 10000);
    }
    // Keep the poll tied to sidebar visibility, not to the list it refreshes.
    void untrack(refresh);
    return () => {
      current = false;
      clearTimeout(timer);
    };
  });

  $effect(() => {
    if (!sidebarOpen) return;
    return resetCollectionDrag;
  });

  function listUrl(api: string, offset = 0, query = '', limit = pageSize, mode: SearchType = 'exact_text') {
    return api + '/threads?' + new URLSearchParams({
      limit: String(limit), offset: String(offset), q: query,
      // An empty query only browses the list. Semantic search never embeds it.
      search_type: query ? mode : 'exact_text',
    });
  }

  function matchesSearchType(page: ThreadPage, mode: SearchType) {
    return mode === 'semantic'
      ? page.search_type === 'semantic'
      : page.search_type === undefined || page.search_type === 'exact_text';
  }

  function aiKey(api: string, query: string, revision: number | undefined) {
    return JSON.stringify([api, revision, query]);
  }

  function acceptSearchRevision(api: string, revision: number) {
    if (api !== base || !Number.isSafeInteger(revision) || (searchCatalog?.api === api && searchCatalog.revision >= revision)) return;
    aiRuns.clear();
    deletedSearchThreads = new Set();
    searchCatalog = { api, revision };
  }

  async function advanceAiSearch(api: string, query: string, revision: number) {
    if (!aiMode || query !== aiQuery || api !== base || revision !== searchRevision) return;
    const key = aiKey(api, query, revision);
    const run = aiRuns.get(key);
    if (run?.inFlight || run?.result || run?.error) return;
    const step = run?.step ?? 0;
    aiRuns.set(key, { step, inFlight: true });
    try {
      const state = await request<AiSearchStep>(api + '/ai-search', {
        query, timeZone: Intl.DateTimeFormat().resolvedOptions().timeZone, revision, step,
      });
      if (state.kind === 'changed') {
        acceptSearchRevision(api, state.revision);
      } else if (api === base && revision === searchRevision) {
        if (state.kind === 'pending') aiRuns.set(key, { step: state.step });
        if (state.kind === 'done') aiRuns.set(key, { step, result: state.result });
        if (state.kind === 'failed') aiRuns.set(key, { step, error: state.error });
      }
    } catch (cause) {
      if (api === base && revision === searchRevision) aiRuns.set(key, { step, error: messageOf(cause) });
    }
  }

  $effect(() => {
    const api = base;
    const query = aiQuery;
    const revision = searchRevision;
    const run = aiRun;
    if (!aiMode || revision === undefined || run?.inFlight || run?.result || run?.error) return;
    const timer = setTimeout(() => { void advanceAiSearch(api, query, revision); }, run ? 0 : 200);
    return () => clearTimeout(timer);
  });

  async function openAiSource(source: AiSource) {
    const startedOn = navigation;
    const result = aiResult;
    const thread = await request<Thread>(base + '/threads/' + source.threadId);
    if (!aiMode || startedOn !== navigation || result !== aiResult) return;
    if (!thread.branches.some(branch => branch.id === source.branchId)) throw new Error($t(chatText.searchResultUnavailable));
    focusedThread = thread;
    select(thread.id, source.branchId);
    requestedMessage = { messageId: source.messageId, keyword: source.excerpt.find(part => part.match)?.text ?? '' };
    if (compact) void closeHistory();
  }

  $effect(() => {
    const query = filter.trim();
    const mode = searchType;
    const ai = aiMode;
    const api = base;
    pagingRequest++;
    paging = false;
    searchItems = [];
    searchNext = null;
    searchIncomplete = false;
    searchError = '';
    searching = Boolean(query) && !ai;
    if (!query || ai) return;
    let current = true;
    const timer = setTimeout(() => {
      void request<ThreadPage>(listUrl(api, 0, query, pageSize, mode)).then(page => {
        if (!current) return;
        if (!matchesSearchType(page, mode)) {
          searchError = $t(chatText.chatSearchUnavailable);
          return;
        }
        acceptSearchRevision(api, page.searchRevision);
        searchItems = page.items;
        searchNext = page.next;
        searchIncomplete = page.incomplete === true;
      }).catch(cause => {
        if (current) searchError = messageOf(cause);
      }).finally(() => {
        if (current) searching = false;
      });
    }, 200);
    return () => { current = false; clearTimeout(timer); };
  });

  async function loadMore() {
    if (paging) return;
    const query = filter.trim();
    const mode: SearchType = query ? searchType : 'exact_text';
    const offset = query ? searchNext : nextPage;
    if (offset === null) return;
    const revision = historyRevision;
    const requestId = ++pagingRequest;
    if (query) searchError = '';
    paging = true;
    try {
      const api = base;
      const page = await request<ThreadPage>(listUrl(api, offset, query, pageSize, mode));
      if (requestId !== pagingRequest) return;
      if (query !== filter.trim() || (query ? mode !== searchType : revision !== historyRevision)) return;
      if (!matchesSearchType(page, mode)) {
        if (query) searchError = $t(chatText.chatSearchUnavailable);
        else error = $t(chatText.chatSearchUnavailable);
        return;
      }
      acceptSearchRevision(api, page.searchRevision);
      const existing = query ? searchItems : threads;
      const combined = [...existing, ...page.items.filter(item => !existing.some(previous => previous.id === item.id))];
      if (query) {
        searchItems = combined;
        searchNext = page.next;
        searchIncomplete = searchIncomplete || page.incomplete === true;
      } else {
        threads = combined;
        nextPage = page.next;
      }
    } catch (cause) {
      if (requestId === pagingRequest && query === filter.trim() && (query ? mode === searchType : revision === historyRevision)) {
        if (query) searchError = messageOf(cause);
        else error = messageOf(cause);
      }
    } finally {
      if (requestId === pagingRequest) paging = false;
    }
  }

  async function refreshHistory(api: string, current = () => true) {
    if (paging) return;
    const revision = ++historyRevision;
    const count = Math.max(pageSize, nextPage ?? threads.length);
    const allCollections = await request<Collection[]>(api + '/collections');
    const items: Thread[] = [];
    let next: number | null = 0;
    while (next !== null && items.length < count) {
      const page: ThreadPage = await request<ThreadPage>(listUrl(api, next, '', Math.min(count - items.length, 500)));
      if (current()) acceptSearchRevision(api, page.searchRevision);
      items.push(...page.items);
      next = page.next;
    }
    if (current() && api === base && revision === historyRevision && !paging) {
      if (!savingCollectionOrder) collections = allCollections;
      threads = items;
      nextPage = next;
    }
  }

  async function manageCollection(collection: Collection) {
    try {
      dialogThreads = await request<Thread[]>(base + '/threads?' + new URLSearchParams({ collection: collection.id }));
      organizerAction = { type: 'manage', collection };
    } catch (cause) {
      error = messageOf(cause);
    }
  }

  async function saveCollectionPosition(id: string, drop: CollectionPosition) {
    if (savingCollectionOrder) return;
    const api = base;
    savingCollectionOrder = true;
    error = '';
    try {
      const order = await request<Collection[]>(api + '/collections/' + id + '/position', drop, 'PATCH');
      if (api === base) {
        historyRevision++;
        collections = order;
      }
    } catch (cause) {
      if (api === base) error = messageOf(cause);
    } finally {
      savingCollectionOrder = false;
    }
  }

  function armCollectionDrag(summary: HTMLElement, id: string, input: CollectionGesture['input'],
    identifier: number, x: number, y: number, startedAt: number) {
    if (!canReorderCollections || savingCollectionOrder || collectionGesture) return;
    const history = summary.closest<HTMLElement>('.ac-history');
    if (!history) return;
    suppressCollectionClick = undefined;
    collectionGesture = { id, input, identifier, summary, history, x, y, startedAt };
  }

  function startCollectionPointer(event: PointerEvent & { currentTarget: HTMLElement }, id: string) {
    if (event.pointerType === 'touch' || !event.isPrimary || event.button !== 0) return;
    armCollectionDrag(event.currentTarget, id, 'pointer', event.pointerId, event.clientX, event.clientY, event.timeStamp);
    if (collectionGesture?.input === 'pointer' && collectionGesture.identifier === event.pointerId) {
      event.currentTarget.setPointerCapture(event.pointerId);
    }
  }

  function moveCollectionPointer(event: PointerEvent) {
    const gesture = collectionGesture;
    if (gesture?.input !== 'pointer' || gesture.identifier !== event.pointerId) return;
    if (!draggingCollection && Math.hypot(event.clientX - gesture.x, event.clientY - gesture.y) < 5) return;
    moveCollectionDrag(gesture, event.clientX, event.clientY);
  }

  function endCollectionPointer(event: PointerEvent) {
    const gesture = collectionGesture;
    if (gesture?.input !== 'pointer' || gesture.identifier !== event.pointerId) return;
    if (draggingCollection) suppressCollectionClick = gesture.summary;
    finishCollectionDrag(event.type === 'pointerup', event.clientX, event.clientY);
  }

  function collectionTouch(summary: HTMLElement, id: string) {
    const cleanup = [
      on(summary, 'touchstart', event => {
        if (event.touches.length !== 1) return;
        const touch = event.changedTouches[0];
        armCollectionDrag(summary, id, 'touch', touch.identifier, touch.clientX, touch.clientY, event.timeStamp);
      }),
      on(summary, 'touchmove', event => {
        const gesture = collectionGesture;
        if (gesture?.input !== 'touch' || gesture.summary !== summary) return;
        const touch = Array.from(event.changedTouches).find(item => item.identifier === gesture.identifier);
        if (!touch) return;
        if (!draggingCollection && Math.hypot(touch.clientX - gesture.x, touch.clientY - gesture.y) < 5) return;
        if (event.touches.length !== 1 || !event.cancelable || event.timeStamp - gesture.startedAt < 350) {
          resetCollectionDrag();
          return;
        }
        event.preventDefault();
        moveCollectionDrag(gesture, touch.clientX, touch.clientY);
      }, { passive: false }),
      on(summary, 'touchend', event => {
        const gesture = collectionGesture;
        if (gesture?.input !== 'touch' || gesture.summary !== summary) return;
        const touch = Array.from(event.changedTouches).find(item => item.identifier === gesture.identifier);
        if (!touch) return;
        finishCollectionDrag(true, touch.clientX, touch.clientY);
      }),
      on(summary, 'touchcancel', () => {
        if (collectionGesture?.input === 'touch' && collectionGesture.summary === summary) resetCollectionDrag();
      }),
      on(summary, 'contextmenu', event => {
        if (collectionGesture?.input === 'touch' && collectionGesture.summary === summary) event.preventDefault();
      }),
    ];
    return { destroy() {
      cleanup.forEach(dispose => dispose());
      if (collectionGesture?.summary === summary) resetCollectionDrag();
    } };
  }

  function collectionTarget(x: number, y: number, source: string): CollectionPosition | undefined {
    const row = document.elementFromPoint(x, y)?.closest<HTMLElement>('[data-collection-id]');
    const targetId = row?.dataset.collectionId;
    if (!row || !targetId || targetId === source) return;
    const bounds = row.getBoundingClientRect();
    return { targetId, position: y < bounds.top + bounds.height / 2 ? 'before' : 'after' };
  }

  function moveCollectionDrag({ id, history }: CollectionGesture, x: number, y: number) {
    draggingCollection = id;
    cancelAnimationFrame(collectionScrollFrame);
    const bounds = history.getBoundingClientRect();
    const inside = x >= bounds.left && x <= bounds.right && y >= bounds.top && y <= bounds.bottom;
    const speed = inside && y < bounds.top + 28 ? -8 : inside && y > bounds.bottom - 28 ? 8 : 0;
    function updateTarget() {
      collectionDrop = collectionTarget(x, y, id);
      if (!speed) return;
      const previous = history.scrollTop;
      history.scrollTop += speed;
      if (history.scrollTop !== previous) collectionScrollFrame = requestAnimationFrame(updateTarget);
    }
    updateTarget();
  }

  function resetCollectionDrag() {
    cancelAnimationFrame(collectionScrollFrame);
    collectionGesture = undefined;
    draggingCollection = undefined;
    collectionDrop = undefined;
  }

  function finishCollectionDrag(accept: boolean, x: number, y: number) {
    const id = draggingCollection;
    const drop = accept && id ? collectionTarget(x, y, id) : undefined;
    resetCollectionDrag();
    if (id && drop) void saveCollectionPosition(id, drop);
  }

  function clickCollectionSummary(event: MouseEvent & { currentTarget: HTMLElement }) {
    if (event.detail && suppressCollectionClick === event.currentTarget) {
      event.preventDefault();
      suppressCollectionClick = undefined;
    }
  }

  async function keyboardCollectionMove(event: KeyboardEvent & { currentTarget: HTMLElement }, id: string) {
    if (!canReorderCollections || (event.key !== 'ArrowUp' && event.key !== 'ArrowDown')) return;
    event.preventDefault();
    if (savingCollectionOrder || draggingCollection) return;
    const index = collections.findIndex(item => item.id === id);
    const up = event.key === 'ArrowUp';
    const target = collections[index + (up ? -1 : 1)];
    if (!target) return;
    const summary = event.currentTarget;
    await saveCollectionPosition(id, { targetId: target.id, position: up ? 'before' : 'after' });
    await tick();
    if (document.activeElement === document.body) summary.focus();
  }

  async function organizerSaved(deletedThreadIds?: string[], removedCollectionId?: string) {
    error = '';
    if (removedCollectionId) {
      collections = collections.filter(item => item.id !== removedCollectionId);
      if (draftCollectionId === removedCollectionId) draftCollectionId = undefined;
    }
    if (deletedThreadIds?.length) {
      const deleted = new Set(deletedThreadIds);
      historyRevision++;
      deletedSearchThreads = new Set([...deletedSearchThreads, ...deleted]);
      threads = threads.filter(item => !deleted.has(item.id));
      searchItems = searchItems.filter(item => !deleted.has(item.id));
      if (focusedThread && deleted.has(focusedThread.id)) focusedThread = undefined;
      if ((selection && deleted.has(selection.threadId)) || (firstThread && deleted.has(firstThread.thread.id))) await newChat();
    }
    try {
      await refreshHistory(base);
    } catch (cause) {
      error = messageOf(cause);
    }
  }

  async function threadAction(type: ThreadAction, thread: Thread) {
    if (type !== 'archive' && type !== 'pin') {
      dialogThreads = undefined;
      organizerAction = { type, thread };
      return;
    }
    error = '';
    try {
      update(await request<Thread>(base + '/threads/' + thread.id, type === 'pin' ? { pinned: !thread.pinned } : { archived: !thread.archived }, 'PATCH'));
    } catch (cause) {
      error = messageOf(cause);
    }
  }

  function update(thread: Thread) {
    acceptSearchRevision(base, thread.searchRevision);
    historyRevision++;
    if (selection?.threadId === thread.id || !focusedThread) focusedThread = thread;
    threads = (threads.some(item => item.id === thread.id)
      ? threads.map(item => item.id === thread.id ? thread : item)
      : [thread, ...threads]).sort((a, b) => Number(Boolean(b.pinned)) - Number(Boolean(a.pinned)));
    searchItems = searchItems.map(item => item.id === thread.id ? { ...thread, hit: item.hit } : item);
  }

  async function create(text = draft, submittedFiles = attachments, project?: Collection, submittedArtifacts = artifacts) {
    if (creating || (!text.trim() && !submittedFiles.length && !submittedArtifacts.length)) return;
    const startedOn = navigation;
    const api = base;
    const collectionId = project?.id ?? draftCollectionId;
    const draftKey = project ? 'chat-draft:' + api + '/project/' + project.id : homeDraftKey;
    const { model, effort } = shownChoice;
    const files = [...submittedFiles];
    // The message carries each artifact by its ID. The row shows documents and drafts; a file joins as a file.
    const linked = submittedArtifacts.map(item => ({ ...(item.kind === 'email_draft'
      ? { kind: 'email_draft' as const, accountId: item.accountId, draftId: item.draftId }
      : { kind: item.kind, id: item.id }), ...(item.title ? { title: item.title } : {}) }));
    const shown = linked.filter((item): item is RowArtifact => item.kind !== 'file');
    storeDraft(draftKey, text, files, submittedArtifacts);
    createError = null;
    creating = true;
    optimistic = { navigation: startedOn, choice: { model, effort },
      row: { id: -1, role: 'user', text: text.trim(), files, artifacts: shown, time: Date.now(), canEdit: false } };
    try {
      const thread = firstThread?.draftKey === draftKey && firstThread.collectionId === collectionId
        ? firstThread.thread : await request<Thread>(api + '/threads', collectionId ? { collectionId } : {});
      acceptSearchRevision(api, thread.searchRevision);
      firstThread = { thread, draftKey, collectionId };
      const branchId = thread.branches[0].id;
      const updated = await request<Thread>(
        api + '/threads/' + thread.id + '/branches/' + branchId + '/messages',
        { text, files: files.map(file => file.id), artifacts: linked, ...(model ? { model } : {}), ...(effort ? { reasoningEffort: effort } : {}) },
      );
      update(updated);
      if (navigation === startedOn) {
        select(thread.id, branchId);
        if (optimistic) optimistic = { ...optimistic, navigation };
      } else {
        optimistic = undefined;
      }
      firstThread = undefined;
      const sameFiles = (current: ChatFile[]) => current.length === files.length &&
        current.every((file, index) => file.id === files[index].id);
      const sameArtifacts = (current: DraftArtifact[]) => current.length === submittedArtifacts.length &&
        current.every((item, index) => artifactKey(item) === artifactKey(submittedArtifacts[index]));
      if (project) {
        const saved = readDraft(draftKey);
        if (saved.text === text && sameFiles(saved.files) && sameArtifacts(saved.artifacts)) storeDraft(draftKey, '', []);
      } else if (draft === text && sameFiles(attachments) && sameArtifacts(artifacts)) {
        draft = '';
        attachments = [];
        artifacts = [];
        storeDraft(draftKey, draft, attachments, artifacts);
      }
    } catch (cause) {
      optimistic = undefined;
      if (navigation === startedOn) {
        createError = { text: messageOf(cause), draft: text, retry: canRetryRequest(cause), projectId: project?.id };
      }
    } finally {
      creating = false;
    }
  }

  function finishFork(startedOn: number) {
    return (result: ForkResult) => {
      update(result.thread);
      if (navigation === startedOn) select(result.thread.id, result.branchId);
    };
  }
</script>

{#snippet highlighted(parts: Highlight[])}
  {#each parts as part}{#if part.match}<strong>{part.text}</strong>{:else}{part.text}{/if}{/each}
{/snippet}

{#snippet historyRows(items: Thread[])}
  {#each items as item (item.id)}
    <div class="ac-history-row">
      <button class="ac-history-chat" type="button" title={item.title} aria-current={conversation?.thread.id === item.id ? 'page' : undefined}
        disabled={creating} onclick={() => {
          focusedThread = item;
          select(item.id, item.hit?.branchId ?? (item.id === selection?.threadId ? selection.branchId : preferredBranch(item).id));
          if (item.hit?.messageId !== undefined) {
            const keyword = item.hit.excerpt?.flat().find(part => part.match)?.text ?? '';
            requestedMessage = { messageId: item.hit.messageId, keyword };
          }
          if (compact) void closeHistory();
        }}>
        <span class="ac-history-label">
          <span class:ac-match-title={item.hit?.title}>{#if item.hit?.title}{@render highlighted(item.hit.title)}{:else}{item.title}{/if}</span>
          {#if item.hit?.excerpt}
            <span class="ac-search-excerpt">
              {#each item.hit.excerpt as line}
                {@const match = line.findIndex(part => part.match)}
                {#if item.hit.excerpt.length === 1}
                  <span class="ac-search-paragraph">{@render highlighted(line)}</span>
                {:else if match < 0}
                  <span class="ac-search-line">{@render highlighted(line)}</span>
                {:else}
                  <span class="ac-search-line ac-search-hit">
                    {#if match > 0}<span class="ac-search-before">{@render highlighted(line.slice(0, match))}</span>{/if}
                    <strong>{line[match].text}</strong>
                    <span>{@render highlighted(line.slice(match + 1))}</span>
                  </span>
                {/if}
              {/each}
            </span>
          {/if}
        </span><TimeText value={item.lastCompletedAt} locale={$language} class="list-row-time" />
      </button>
      <ThreadActions thread={item} onAction={type => { void threadAction(type, item); }} />
    </div>
  {/each}
{/snippet}

<div class={'ac agent-theme ' + (startInList ? 'ac-embedded' : 'ac-local')} bind:clientWidth={width}>
  <ConversationLayout class="ac-layout" narrow={compact} listVisible={sidebarOpen}>
    {#if compact && sidebarOpen}
      <button type="button" tabindex="-1" class="ac-backdrop" aria-label={$t(chatText.dismissChatHistory)} onclick={closeHistory}></button>
    {/if}
    {#if sidebarOpen}
      <aside class="ac-sidebar fairy-sidebar" id={historyId} aria-label={$t(chatText.chatHistory)} role={compact && !startInList ? 'dialog' : 'complementary'}
        aria-modal={(compact && !startInList) || undefined} onkeydown={keyboardInHistory}>
        <h2 class="fairy-sidebar-title">{$t(chatText.chat)}</h2>
        <button bind:this={newChatButton} class="ac-nav-action" type="button" onclick={() => newChat()} disabled={creating}><Icon name="new" /> {$t(chatText.newChat)}</button>
        <label class="ac-search"><Icon name="search" />
          <input type="search" aria-label={$t(chatText.searchTitlesAndMessages)} maxlength="120" placeholder={$t(chatText.searchChats)} bind:value={filter} />
        </label>
        <div class="ac-search-mode" role="group" aria-label={$t(chatText.searchMode)}>
          <button type="button" aria-pressed={searchType === 'exact_text'} onclick={() => { searchType = 'exact_text'; }}>{$t(chatText.exactTextSearch)}</button>
          <button type="button" aria-pressed={searchType === 'semantic'} onclick={() => { searchType = 'semantic'; }}>{$t(chatText.semanticSearch)}</button>
        </div>
        <div class="ac-history">
          {#if filter.trim()}
            <nav aria-label={$t(chatText.searchResults)}>
              {#key filter.trim()}
                <AiSearch enabled={aiEnabled} busy={!aiResult && !aiRun?.error} error={aiRun?.error} result={aiResult}
                  onToggle={() => { aiEnabled = !aiEnabled; }} onOpen={openAiSource} />
              {/key}
              {#if !aiMode}
                {#if searchError}<p class="ac-search-note" role="alert">{searchError}</p>{/if}
                {#if searching}<p role="status">{$t(chatText.searchingChats)}</p>{/if}
                {#if searchIncomplete}<p class="ac-search-note" role="status">{$t(chatText.searchIncomplete)}</p>{/if}
                {@render historyRows(searchItems)}
              {/if}
            </nav>
          {:else}
          {#if pinnedThreads.length}
            <div class="ac-history-title">{$t(chatText.pinned)}</div>
            <nav aria-label={$t(chatText.pinnedChats)}>{@render historyRows(pinnedThreads)}</nav>
            <hr class="ac-history-divider" />
          {/if}
          <div class="ac-history-heading">
            <div class="ac-history-title">{$t(chatText.projectsAndGroups)}</div>
            <IconButton icon="plus" label={$t(chatText.newCollection)} onclick={() => { organizerAction = { type: 'create' }; }} />
          </div>
          {#if !filter.trim() || visibleThreads.length}
            {#each collections as collection, index (collection.id)}
              {@const members = organizedHistory.grouped.get(collection.id) ?? []}
              {#if !filter.trim() || members.length}
                {#if index > 0}<hr class="ac-history-divider" />{/if}
                <div class="ac-collection" data-collection-id={collection.id}
                  data-drop={collectionDrop?.targetId === collection.id ? collectionDrop?.position : undefined}>
                  {#key Boolean(filter.trim())}
                  <details open>
                    <summary title={collection.name}
                      data-reorderable={canReorderCollections || undefined}
                      data-dragging={draggingCollection === collection.id || undefined}
                      aria-keyshortcuts={canReorderCollections ? 'ArrowUp ArrowDown' : undefined}
                      use:collectionTouch={collection.id}
                      onpointerdown={event => startCollectionPointer(event, collection.id)}
                      onpointermove={moveCollectionPointer} onpointerup={endCollectionPointer}
                      onpointercancel={endCollectionPointer} onlostpointercapture={endCollectionPointer}
                      onclick={clickCollectionSummary} onkeydown={event => keyboardCollectionMove(event, collection.id)}>
                      <Icon name="down" />
                      <Icon name={collection.kind === 'project' ? 'project' : 'folder'} />
                      <span>{collection.name}</span>
                    </summary>
                    <nav aria-label={collection.name}>
                      {@render historyRows(members)}
                    </nav>
                  </details>
                  {/key}
                  <div class="ac-collection-actions">
                    <IconButton icon="more" label={$t(collection.kind === 'project' ? chatText.manageProjectName : chatText.manageGroupName, { name: collection.name })}
                      onclick={() => void manageCollection(collection)} />
                    <IconButton icon="new" label={$t(chatText.newChatInName, { name: collection.name })}
                      disabled={creating} onclick={() => collection.kind === 'project' ? openProjectComposer(collection.id) : newChat(collection.id)} />
                  </div>
                </div>
              {/if}
            {/each}
            {#if !collections.length || organizedHistory.unclassified.length}
              {#if collections.length}
                <hr class="ac-history-divider" />
              {:else}
                <div class="ac-history-title">{$t(chatText.yourChats)}</div>
              {/if}
              <nav aria-label={$t(chatText.threads)}>{@render historyRows(organizedHistory.unclassified)}</nav>
            {/if}
          {/if}
          {/if}
          {#if !aiMode && (filter.trim() ? searchNext : nextPage) !== null}
            <button type="button" class="ac-nav-action" disabled={paging} onclick={loadMore}>{paging ? $t(chatText.loading) : $t(chatText.loadMoreChats)}</button>
            {#if !filter.trim()}<hr class="ac-history-divider" />{/if}
          {/if}
          {#if !filter.trim() && archivedThreads.length}
            <details class="ac-archived">
              <summary class="ac-history-title"><Icon name="down" /> {$t(chatText.archivedChats)}</summary>
              <nav aria-label={$t(chatText.archivedChats)}>{@render historyRows(archivedThreads)}</nav>
            </details>
          {/if}
          {#if loading}<p>{$t(chatText.loadingChats)}</p>
          {:else if !visibleThreads.length && !searching && !error && !searchError && !searchIncomplete && !aiMode}<p>{filter.trim() ? $t(chatText.noMatchingChats) : $t(chatText.noChatsYet)}</p>{/if}
          {#if error}<p role="alert">{error}</p>{/if}
          {#if branchNotice}<AssistantNotice text={branchNotice.text} alert action={branchNotice.action} />{/if}
        </div>
      </aside>
    {/if}
    <section class="ac-main" aria-label={$t(chatText.chat)} inert={compact && sidebarOpen}>
      {#snippet chatHeader()}
        {#if !compact && (!onPortalNavigation || conversation)}
          <header class="ac-header">
            <div class="ac-header-left">
              {#if !sidebarOpen && !onPortalNavigation}
                <button bind:this={historyButton} type="button" class="ac-icon" aria-label={$t(chatText.showHistory)} title={$t(chatText.showHistory)}
                  aria-controls={historyId} aria-expanded="false" onclick={openHistory}><Icon name="sidebar" /></button>
              {/if}
              {#if conversation}
                <h1 class="ac-thread-title" title={conversation.thread.title}>{conversation.thread.title}</h1>
              {:else if firstMessage}
                <h1 class="ac-thread-title">{$t(chatText.newChat)}</h1>
              {/if}
            </div>
          </header>
        {/if}
      {/snippet}
      {#if conversation || firstMessage}
        {#key conversation?.path}
          <Conversation header={chatHeader} {requestedMessage} path={conversation?.path ?? ''} apiBase={base} {catalog} onThread={update} onFork={finishFork(navigation)}
            firstMessage={firstMessage?.row} firstChoice={firstMessage?.choice} onFirstMessage={() => optimistic = undefined}
            onTitle={title => {
              const thread = conversation?.thread;
              if (thread && thread.title !== title) update({ ...thread, title });
            }}
            branches={conversation?.thread.branches ?? []} branchId={conversation?.branchId ?? ''} {preferred} {versionAnchor}
            onFiles={conversation ? attach => openFileLibrary('chat', attach) : undefined}
            onVersion={(id, anchor) => { if (conversation) select(conversation.thread.id, id, anchor); }}
            notice={unsavedBranch?.threadId === conversation?.thread.id ? branchNotice : undefined} />
        {/key}
      {:else if activeProject}
        {#key activeProject.id}
          <ProjectPage apiBase={base} project={activeProject} {catalog} choice={shownChoice} showHeader={!onPortalNavigation || !compact}
            bind:textarea={projectComposer} onFiles={attach => openFileLibrary('project', attach)} {fileLibraryRevision}
            onModel={value => choice = value} goToChat={openProjectChat} manage={() => void manageCollection(activeProject!)}
            onSend={(text, files, linked) => void create(text, files, activeProject!, linked)} sendDisabled={creating}
            sendError={createError?.projectId === activeProject.id ? createError.text : undefined} />
        {/key}
      {:else}
        <div class="ac-home">
          <div class="ac-home-content ac-content-width">
            <h1>{draftCollection ? $t(chatText.newChatInName, { name: draftCollection.name }) : $t(chatText.whatCanIHelpWith)}</h1>
            <Composer apiBase={base} bind:files={attachments} bind:value={draft} bind:textarea={composer} {catalog} choice={shownChoice} onModel={value => choice = value}
              onSend={() => void create()} onFiles={attach => openFileLibrary(draftCollection?.kind === 'project' ? 'project' : 'personal', attach)}
              bind:artifacts={artifacts} onDraft={(text, files, linked) => storeDraft(homeDraftKey, text, files, linked)}
              disabled={creating || loading} />
            <div class="ac-home-feedback">
              {#if createError && !createError.projectId}
                <AssistantNotice text={createError.text} alert disabled={creating || loading}
                  action={createError.retry && createError.draft === draft ? { label: $t(chatText.retry), run: () => void create() } : undefined} />
              {:else if loadError}
                <AssistantNotice text={loadError} alert action={{ label: $t(chatText.retry), run: () => loadAttempt++ }} />
              {:else if loading}
                <AssistantNotice text={$t(chatText.loadingChats)} />
              {/if}
            </div>
          </div>
        </div>
      {/if}
      {#if compact && !sidebarOpen}
        <div class="ac-mobile-actions" role="group" aria-label={$t(chatText.chatActions)}>
          <IconButton icon="sidebar" label={$t(chatText.chatHistory)} onclick={openHistory} />
          <IconButton icon="new" label={$t(chatText.newChat)} onclick={() => newChat()} disabled={creating} />
          {#if activeProject}
            <IconButton icon="more" label={$t(chatText.manageProject)} onclick={() => void manageCollection(activeProject!)} />
          {/if}
        </div>
      {/if}
    </section>
  </ConversationLayout>
  {#if organizerAction}
    <OrganizerDialog action={organizerAction} {collections} threads={organizerAction.type === 'manage' ? dialogThreads ?? [] : threads} {base}
      onClose={() => organizerAction = null} onSaved={organizerSaved} />
  {/if}
  {#if fileLibrary && fileLibrary.navigation === navigation}
    <FileLibrary apiBase={base} threadId={conversation?.thread.id} branchId={conversation?.branchId}
      projectId={activeProject?.id ?? conversation?.thread.collectionId ?? (draftCollection?.kind === 'project' ? draftCollection.id : undefined)}
      {projects} initialScope={fileLibrary.scope} onClose={closeFileLibrary} onChange={() => fileLibraryRevision++}
      onAttach={fileLibrary.attach} />
  {/if}
</div>
