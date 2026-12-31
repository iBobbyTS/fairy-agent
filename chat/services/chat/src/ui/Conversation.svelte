<script lang="ts">
  import { language, t } from './i18n';
  import TimeText from '@agent/ui/TimeText.svelte';
  import { handoffState } from './handoff';
  import { chatText } from './locale-text';
  import { flushSync, onDestroy, tick, untrack, type Snippet } from 'svelte';
  import {
    availableChoice, canRetryRequest, messageOf, request, readDraft, storeDraft, type ChatFile, type DraftArtifact, type ForkResult, type SentArtifact, type MessageRow, type ModelCatalog, type ModelChoice,
    type RowArtifact,
    type Branch, type Outcome, type Snapshot, type Thread, type TranscriptPage,
  } from './api';
  import IconButton from './IconButton.svelte';
  import Icon from './Icon.svelte';
  import type { IconName } from './icons';
  import Composer from './Composer.svelte';
  import AssistantContent from './AssistantContent.svelte';
  import { forkAttempt, hasForkDestination, hasTurnDestination, pendingForks, pendingTurns, rememberFork, rememberTurn,
    saveBranchWidgets, type PendingFork, type TurnRequest } from './widget-state';
  import FileCards from './FileCards.svelte';
  import FilePreview from './FilePreview.svelte';
  import { chatFileText, chatFileUrl } from './file-links';
  import AssistantNotice from './AssistantNotice.svelte';
  import Markdown from './Markdown.svelte';
  import PythonTables from './PythonTables.svelte';
  import ScheduleCard from './ScheduleCard.svelte';
  import Question from './Question.svelte';
  import { versionsAt, type MessageVersions, type VersionAnchor } from './message-versions';
  import { highlightSearchTarget, type SearchTarget } from './search-highlight';
  import { referenceHref, splitChatReferences } from './chat-references';
  import { artifactEditRequest } from './artifact-request';
  import { artifactKey } from './artifact-links';

  let { header, path, apiBase, catalog, onThread, onMetadata, onFork, branches, branchId, preferred, versionAnchor, onVersion, requestedMessage, onFiles,
    firstMessage, firstChoice, onFirstMessage, onMemoryPreferences, notice }: {
    header: Snippet;
    path: string;
    requestedMessage?: SearchTarget;
    apiBase: string;
    catalog: ModelCatalog | null;
    onThread: (thread: Thread) => void;
    onMetadata: (title: string, collectionId: string | null) => void;
    onFork: (result: ForkResult) => void;
    branches: Branch[];
    branchId: string;
    preferred: string[];
    versionAnchor?: VersionAnchor;
    onVersion: (id: string, anchor: VersionAnchor) => void;
    onFiles?: (attach: (file: ChatFile) => void) => void;
    firstMessage?: Extract<MessageRow, { role: 'user' }>;
    firstChoice?: ModelChoice;
    onFirstMessage?: () => void;
    onMemoryPreferences?: () => void;
    // Something outside this conversation that the user should see where they work, with what can be done about it.
    notice?: { text: string; action?: { label: string; run: () => void } };
  } = $props();

  const statusLabels: Partial<Record<Outcome, string>> = $derived({
    failed: $t(chatText.theTurnFailed),
    stopped: $t(chatText.turnStopped),
    interrupted: $t(chatText.turnInterrupted),
    blocked: $t(chatText.theTurnWasBlocked),
    limited: $t(chatText.theAnswerReachedTheOutputLimit),
  });

  function workLabel(durationMs: number | null) {
    if (durationMs == null) return $t(chatText.workLog);
    const seconds = Math.floor(durationMs / 1000);
    const hours = Math.floor(seconds / 3600);
    const minutes = Math.floor(seconds / 60) % 60;
    const duration = $language === 'zh-CN'
      ? `${hours ? hours + ' 小时 ' : ''}${hours || minutes ? minutes + ' 分 ' : ''}${seconds % 60} 秒`
      : `${hours ? hours + 'h ' : ''}${hours || minutes ? minutes + 'm ' : ''}${seconds % 60}s`;
    return $t(chatText.workedForDuration, { duration });
  }

  let snapshot = $state.raw<Snapshot | null>(null);
  let earlier = $state.raw<Snapshot['rows'] | null>(null);
  let earlierBefore = $state<number | null>(null);
  let detached = $state.raw<TranscriptPage>();
  let loadingHistory = $state(false);
  let historyRequest: AbortController | undefined;
  let sought: SearchTarget | VersionAnchor | undefined;
  const tailRows = $derived(snapshot?.rows);
  const rows = $derived(detached?.rows ?? (earlier && tailRows ? [...earlier, ...tailRows] : tailRows ?? []));
  const optimisticRow = $derived(firstMessage && !tailRows?.some(row => row.role === 'user') ? firstMessage : undefined);
  const before = $derived(detached ? detached.before : earlier ? earlierBefore : snapshot?.before ?? null);
  const after = $derived(detached?.after ?? null);
  const draftKey = untrack(() => path ? 'chat-draft:' + path : '');
  const restoredDraft = draftKey ? readDraft(draftKey) : { text: '', files: [], artifacts: [] };
  let input = $state(restoredDraft.text);
  let attachments = $state<ChatFile[]>(restoredDraft.files);
  let artifacts = $state<DraftArtifact[]>(restoredDraft.artifacts);
  $effect(() => { if (draftKey) storeDraft(draftKey, input, attachments, artifacts); });
  let edit = $state<{ id: number; text: string; hasFiles: boolean } | null>(null);
  let editor = $state<HTMLTextAreaElement>();
  type PendingMessage = Snapshot['queued'][number];
  let queuedEdit = $state<{ item: PendingMessage; text: string }>();
  let queueEditor = $state<HTMLTextAreaElement>();
  let queueList = $state<HTMLOListElement>();
  const pendingMessages = $derived.by(() => {
    const items = [
      ...(snapshot?.steering ?? []).map(item => ({ item, status: 'inserting' as const })),
      ...(snapshot?.queued ?? []).map(item => ({ item, status: 'queued' as const })),
    ];
    const current = queuedEdit?.item;
    const gone = current && !items.some(entry => entry.item.id === current.id);
    return gone ? [...items, { item: current, status: 'left' as const }] : items;
  });
  const editFormId = $props.id();
  let choice = $state<ModelChoice | null>(null);
  let copied = $state<number | null>(null);
  let error = $state.raw<{ text: string; retry?: () => void; version?: number } | null>(null);
  let connected = $state(false);
  let posting = $state(false);
  let continuedTurn = $state<number | null>(null);
  let log = $state<HTMLDivElement>();
  let transcript = $state<HTMLDivElement>();
  let conversationWidth = $state(0);
  let panelWidth = $state(0);
  let viewportWidth = $state(0);
  const widthKey = 'agent-chat:conversation-width';
  const minContentWidth = 560;
  // Leave space for both handles and the transcript's scroll gutters.
  const maxContentWidth = $derived(panelWidth - 104);
  const canResize = $derived(viewportWidth >= 800 && panelWidth >= 740);
  let preferredWidth = $state<number>();
  let dragWidth = $state<number>();
  let widthDrag: { pointerId: number; startX: number; startWidth: number } | undefined;
  const contentWidth = $derived(dragWidth ?? preferredWidth);

  $effect(() => {
    try {
      const saved = Number(localStorage.getItem(widthKey));
      if (Number.isFinite(saved) && saved >= minContentWidth) preferredWidth = saved;
    } catch {}
  });

  function clampWidth(value: number) {
    return Math.round(Math.min(maxContentWidth, Math.max(minContentWidth, value)));
  }

  function saveWidth(value: number) {
    preferredWidth = clampWidth(value);
    try { localStorage.setItem(widthKey, String(preferredWidth)); } catch {}
  }

  function startWidthDrag(event: PointerEvent & { currentTarget: HTMLElement }) {
    if (!event.isPrimary || event.button !== 0 || !transcript || widthDrag) return;
    event.preventDefault();
    event.currentTarget.setPointerCapture(event.pointerId);
    widthDrag = { pointerId: event.pointerId, startX: event.clientX, startWidth: transcript.clientWidth };
    dragWidth = widthDrag.startWidth;
  }

  function moveWidthDrag(event: PointerEvent, direction: number, done = false) {
    const drag = widthDrag;
    if (!drag || drag.pointerId !== event.pointerId) return;
    const distance = (event.clientX - drag.startX) * direction;
    const width = clampWidth(drag.startWidth + distance * 2);
    if (done) {
      if (canResize && width !== drag.startWidth) saveWidth(width);
      cancelWidthDrag(event);
    } else {
      dragWidth = width;
    }
  }

  function cancelWidthDrag(event?: PointerEvent) {
    if (event && widthDrag?.pointerId !== event.pointerId) return;
    widthDrag = undefined;
    dragWidth = undefined;
  }

  $effect(() => { if (!canResize) cancelWidthDrag(); });

  function resizeByKey(event: KeyboardEvent, direction: number) {
    if (!transcript || widthDrag) return;
    const step = event.shiftKey ? 64 : 16;
    const current = transcript.clientWidth;
    const next = event.key === 'ArrowRight' ? current + step * direction
      : event.key === 'ArrowLeft' ? current - step * direction
      : event.key === 'Home' ? minContentWidth
      : event.key === 'End' ? maxContentWidth : undefined;
    if (next === undefined) return;
    event.preventDefault();
    if (clampWidth(next) !== current) saveWidth(next);
  }

  function scrollFromHandle(event: WheelEvent) {
    if (!log || event.ctrlKey || !event.deltaY) return;
    const scale = event.deltaMode === WheelEvent.DOM_DELTA_PAGE ? log.clientHeight
      : event.deltaMode === WheelEvent.DOM_DELTA_LINE ? Number.parseFloat(getComputedStyle(log).lineHeight) || 16 : 1;
    log.scrollBy(0, event.deltaY * scale);
  }

  let preview = $state.raw<{ url: string; file?: ChatFile; previewUrl?: string }>();
  let previewTrigger: HTMLElement | undefined;

  function openPreview(url: string, file?: ChatFile, previewUrl?: string) {
    if (document.activeElement instanceof HTMLElement) previewTrigger = document.activeElement;
    preview = { url, file, previewUrl };
  }

  function closePreview() {
    const trigger = previewTrigger;
    preview = undefined;
    previewTrigger = undefined;
    void tick().then(() => trigger?.focus({ preventScroll: true }));
  }

  $effect(() => {
    const element = transcript;
    if (!element) return;
    function selectFileLink(event: MouseEvent) {
      if (event.defaultPrevented || event.button !== 0 || event.metaKey || event.ctrlKey || event.shiftKey || event.altKey
        || !(event.target instanceof Element)) return;
      const link = event.target.closest<HTMLAnchorElement>('a[href]:not([download])');
      const url = link && chatFileUrl(apiBase, link.href);
      if (!url) return;
      event.preventDefault();
      const pathname = url.split('?')[0];
      openPreview(pathname, rows.flatMap(row => row.role === 'user' || row.role === 'delivery' ? row.files ?? [] : [])
        .find(file => pathname.endsWith('/' + file.id)), url.includes('?') ? url : undefined);
    }
    element.addEventListener('click', selectFileLink);
    return () => element.removeEventListener('click', selectFileLink);
  });
  let atBottom = untrack(() => !versionAnchor && requestedMessage === undefined);
  let positioned = false;
  let showJump = $state(false);
  let foundMessage: SearchTarget | undefined;
  let highlightUntil = 0;
  // A row that a link to a message opens: one of the user or the assistant, or the card of a document an answer delivered.
  const opensRow = (row: Snapshot['rows'][number]) => row.role === 'user' || row.role === 'assistant' || row.role === 'artifact';
  const searchMessageText = $derived.by(() => {
    const id = requestedMessage?.messageId;
    const row = id === undefined ? undefined : rows.find(row => row.id === id && opensRow(row));
    if (row?.role === 'user' || row?.role === 'assistant') return row.text;
    if (row?.role === 'artifact') return row.artifact.title ?? '';
  });
  $effect(() => {
    const hit = requestedMessage;
    if (!hit) {
      foundMessage = undefined;
      return;
    }
    if (searchMessageText === undefined || !transcript || !log || edit?.id === hit.messageId) return;
    const box = log;
    const messages = transcript;
    let cancelled = false;
    let clear: (() => void) | undefined;
    let timer: ReturnType<typeof setTimeout> | undefined;
    void tick().then(() => {
      if (cancelled) return;
      const target = messages.querySelector<HTMLElement>(`[data-message="${hit.messageId}"]`);
      if (!target) return;
      const firstJump = foundMessage !== hit;
      const now = performance.now();
      if (firstJump) highlightUntil = now + 5000;
      const remaining = highlightUntil - now;
      if (remaining <= 0) return;
      const result = highlightSearchTarget(target, hit.keyword);
      clear = result.clear;
      timer = setTimeout(result.clear, remaining);
      if (!firstJump) return;
      foundMessage = hit;
      atBottom = false;
      box.scrollTop += result.top - box.getBoundingClientRect().top - box.clientHeight * .35;
    });
    return () => {
      cancelled = true;
      clearTimeout(timer);
      clear?.();
    };
  });

  $effect(() => {
    // The parent keys Conversation by branch path. List refreshes keep this stream alive.
    const endpoint = untrack(() => path);
    if (!endpoint) return;
    const stream = new EventSource(endpoint + '/events?tail=1');
    stream.onmessage = event => {
      const view: Snapshot = JSON.parse(event.data);
      const previous = snapshot;
      const from = view.replaceFrom ?? 0;
      if (from > 0 && previous) view.rows = [...previous.rows.slice(0, from), ...view.rows];
      if (from === previous?.rows.length && from === view.rows.length) view.rows = previous.rows;
      if (!detached && (earlier || !atBottom) && previous && previous.before !== view.before && view.before !== null) {
        if (!earlier) earlierBefore = previous.before;
        earlier = [...(earlier ?? []), ...previous.rows.filter(row => row.id < view.before!)];
      }
      snapshot = view;
      if (firstMessage) {
        if (view.rows.some(row => row.role === 'user')) onFirstMessage?.();
        else if (!view.busy && view.outcome === 'failed') {
          if (!input && !attachments.length && !artifacts.length) {
            input = firstMessage.text;
            attachments = firstMessage.files ?? [];
            artifacts = firstMessage.artifacts ?? [];
          }
          onFirstMessage?.();
        }
      }
      if (typeof view.title === 'string') onMetadata(view.title, view.collectionId);
      connected = true;
    };
    stream.onerror = () => connected = false;
    return () => {
      stream.close();
      historyRequest?.abort();
    };
  });

  let seenPublication: number | undefined;
  $effect(() => {
    if (!snapshot || !log || detached) return;
    const last = snapshot.rows.at(-1);
    if (snapshot.busy && last?.role === 'assistant' && last.partial && last.id !== seenPublication) {
      seenPublication = last.id;
      // A publication appears all at once. Do not skip its opening screen.
      const answer = transcript?.querySelector<HTMLElement>(`[data-message="${last.id}"]`);
      if (atBottom && answer && answer.offsetHeight > log.clientHeight) {
        atBottom = false;
        showJump = true;
        log.scrollTop += answer.getBoundingClientRect().top - log.getBoundingClientRect().top - 12;
        return;
      }
    }
    if (atBottom) log.scrollTop = log.scrollHeight;
  });

  function atTarget(items: Snapshot['rows'], target: SearchTarget | VersionAnchor) {
    return 'messageId' in target
      ? items.some(row => opensRow(row) && row.id === target.messageId)
      : items.some(row => (row.role === 'user' || row.role === 'assistant') && row.role === target.role && row.boundary === target.boundary);
  }

  $effect(() => {
    const target = requestedMessage ?? versionAnchor;
    if (!target || !snapshot || target === sought || atTarget(rows, target) || snapshot.before === null) return;
    sought = target;
    void historyPage('messageId' in target ? { message: target.messageId } : { boundary: target.boundary }, 'seek');
  });

  async function historyPage(cursor: Record<string, number>, direction: 'older' | 'newer' | 'seek') {
    historyRequest?.abort();
    const controller = new AbortController();
    historyRequest = controller;
    loadingHistory = true;
    error = null;
    const oldHeight = log?.scrollHeight ?? 0;
    const oldScroll = log?.scrollTop ?? 0;
    const params = new URLSearchParams(Object.entries(cursor).map(([key, id]) => [key, String(id)]));
    try {
      const page = await request<TranscriptPage>(path + '/history?' + params, undefined, 'GET', controller.signal);
      if (controller.signal.aborted) return;
      atBottom = false;
      showJump = true;
      if (direction === 'older' && detached) {
        detached = { ...detached, before: page.before, rows: [...page.rows, ...detached.rows] };
      } else if (direction === 'older') {
        earlier = [...page.rows, ...earlier ?? []];
        earlierBefore = page.before;
      } else if (page.after !== null) {
        detached = direction === 'newer' && detached
          ? { ...detached, after: page.after, rows: [...detached.rows, ...page.rows] }
          : page;
      } else {
        const prior = direction === 'newer' ? detached : undefined;
        const combined = [...prior?.rows ?? [], ...page.rows];
        earlier = snapshot?.before == null ? null : combined.filter(row => row.id < snapshot!.before!);
        earlierBefore = prior ? prior.before : page.before;
        detached = undefined;
      }
      await tick();
      if (direction === 'older' && log && !controller.signal.aborted) log.scrollTop = oldScroll + log.scrollHeight - oldHeight;
    } catch (cause) {
      if (!controller.signal.aborted) error = { text: messageOf(cause), version: snapshot?.version, retry: () => void historyPage(cursor, direction) };
    } finally {
      if (historyRequest === controller) {
        historyRequest = undefined;
        loadingHistory = false;
      }
    }
  }

  async function jumpLatest() {
    historyRequest?.abort();
    detached = undefined;
    earlier = null;
    atBottom = true;
    showJump = false;
    await tick();
    if (log) log.scrollTop = log.scrollHeight;
  }

  $effect(() => {
    const anchor = versionAnchor;
    if (positioned || !anchor || !snapshot || !log) return;
    const box = log;
    let cancelled = false;
    void tick().then(() => {
      if (cancelled || !transcript) return;
      const target = transcript.querySelector<HTMLElement>(
        `[data-turn="${anchor.boundary}"][data-role="${anchor.role}"] .ac-versions`,
      );
      if (!target) return;
      positioned = true;
      box.scrollTop += target.getBoundingClientRect().top - box.getBoundingClientRect().top - anchor.offset;
      const button = target.querySelector<HTMLButtonElement>(`button[data-direction="${anchor.direction}"]:enabled`) ??
        target.querySelector<HTMLButtonElement>('button:enabled');
      button?.focus({ preventScroll: true });
    });
    return () => { cancelled = true; };
  });

  $effect(() => {
    if (!transcript || !log) return;
    const observer = new ResizeObserver(() => {
      if (log && atBottom && !detached) log.scrollTop = log.scrollHeight;
    });
    observer.observe(transcript);
    return () => observer.disconnect();
  });

  $effect(() => {
    if (copied === null) return;
    const timer = setTimeout(() => copied = null, 1600);
    return () => clearTimeout(timer);
  });

  let unresolved = $state.raw(untrack(() => pendingForks(path)));
  let turns = $state.raw(untrack(() => pendingTurns(path)));
  let mounted = true;
  onDestroy(() => { mounted = false; });

  async function post(send: () => Promise<void>, retry: () => void) {
    if (posting) return;
    posting = true;
    const version = snapshot?.version;
    error = null;
    try {
      await send();
    } catch (cause) {
      error = { text: messageOf(cause), version, retry: canRetryRequest(cause) ? retry : undefined };
    } finally {
      posting = false;
    }
  }

  function perform<T>(action: string, body: object, onSuccess?: (result: T) => void, method = 'POST') {
    return post(async () => {
      const result = await request<T>(path + '/' + action, body, method);
      onSuccess?.(result);
    }, () => void perform(action, body, onSuccess, method));
  }

  type ForkRequest = TurnRequest | { mode: 'fork'; messageId: number } | { mode: 'retry'; messageId: number };

  function forkMessage(body: ForkRequest, retry?: PendingFork) {
    return post(async () => {
      const widgetVersions = await saveBranchWidgets(path);
      if (!mounted || widgetVersions === false) return;
      if (widgetVersions === 'hidden') throw new Error($t(chatText.reviewEarlierInteraction));
      if (widgetVersions === 'changed') throw new Error($t(chatText.saveInteractiveBeforeFork));
      const { mode, messageId } = body;
      const payload = Object.keys(widgetVersions).length ? { ...body, widgetVersions } : body;
      // Retrying a failed generation is a distinct host operation, not a replay of an edit.
      const attempt = mode === 'retry' ? undefined : forkAttempt(widgetVersions, retry);
      function clear() {
        if (mode === 'fork') unresolved = rememberFork(path, messageId);
        else turns = rememberTurn(path, messageId);
      }
      if (mode !== 'retry') {
        if (!attempt) {
          clear();
          throw new Error($t(mode === 'fork' ? chatText.forkSnapshotChanged : chatText.turnSnapshotChanged));
        }
        if (mode === 'fork') unresolved = rememberFork(path, messageId, attempt);
        else turns = rememberTurn(path, messageId, { ...attempt, body });
      }
      let result: ForkResult;
      try {
        result = await request<ForkResult>(path + '/fork', attempt ? { ...payload, operationId: attempt.operationId } : payload,
          'POST', attempt ? AbortSignal.timeout(15000) : undefined);
      } catch (cause) {
        const status = cause instanceof Error && 'status' in cause ? cause.status : undefined;
        if (attempt) {
          // A gateway error or a lost body says nothing about the original commit. A
          // concurrent retry can also hit the parent lock while the first POST finishes.
          if (!mounted || typeof status !== 'number' || status === 408 || status >= 500 || canRetryRequest(cause) ||
              (retry && status === 409)) return;
          clear();
        }
        if (status === 412) throw new Error($t(chatText.retryChangedInteraction));
        throw cause;
      }
      if (attempt) {
        if (!mounted || !(body.mode === 'fork' || body.mode === 'retry' ? hasForkDestination(result)
          : hasTurnDestination(result, path, branchId, body))) return;
        clear();
      }
      onFork(result);
    }, () => void forkMessage(body, retry));
  }

  async function copy(row: MessageRow, text = row.text) {
    try {
      await navigator.clipboard.writeText(text);
      error = null;
      copied = row.id;
    } catch {
      error = { text: $t(chatText.clipboardUnavailable) };
    }
  }

  function startEdit(row: MessageRow) {
    flushSync(() => edit = { id: row.id, text: row.text, hasFiles: row.role === 'user' && Boolean(row.files?.length || row.artifacts?.length) });
    editor?.focus({ preventScroll: true });
  }

  function cancelEdit(messageId: number) {
    flushSync(() => edit = null);
    transcript?.querySelector<HTMLElement>(`[data-message="${messageId}"] button[data-icon="edit"]`)?.focus({ preventScroll: true });
  }

  function startQueuedEdit(item: PendingMessage) {
    flushSync(() => queuedEdit = { item, text: item.text });
    queueEditor?.focus({ preventScroll: true });
  }

  function closeQueuedEdit(id: string) {
    if (queuedEdit?.item.id !== id) return;
    flushSync(() => queuedEdit = undefined);
    queueList?.querySelector<HTMLElement>(`[data-queue-id="${CSS.escape(id)}"] button[data-icon="edit"]`)?.focus({ preventScroll: true });
  }

  function saveQueuedEdit(event: SubmitEvent, item: PendingMessage) {
    event.preventDefault();
    if (disabled || queuedEdit?.item.id !== item.id || (!queuedEdit.text.trim() && !item.files.length && !item.artifacts?.length) ||
        !snapshot?.queued.some(entry => entry.id === item.id)) return;
    void perform('queue/' + item.id, { text: queuedEdit.text }, () => closeQueuedEdit(item.id), 'PATCH');
  }

  function navigateVersion(event: MouseEvent, row: MessageRow, direction: VersionAnchor['direction'], id?: string) {
    if (!log || !id || row.boundary === undefined) return;
    const pager = (event.currentTarget as HTMLButtonElement).closest('.ac-versions');
    if (!pager) return;
    const offset = pager.getBoundingClientRect().top - log.getBoundingClientRect().top;
    onVersion(id, { boundary: row.boundary, role: row.role, offset, direction });
  }

  type DocumentResult = Extract<Snapshot['rows'][number], { role: 'artifact' | 'save-error' }>;
  type DisplayedRow = {
    row: Exclude<Snapshot['rows'][number], { role: 'delivery' }>;
    key: string; streaming?: boolean; placeholder?: boolean; pager?: MessageVersions; files?: ChatFile[];
    documents?: DocumentResult[]; continued?: boolean; copyText?: string; pagerRow?: MessageRow;
  };
  const transcriptRows = $derived.by(() => {
    let userId: number | undefined;
    let unanswered: number | undefined;
    let answerIndex = 0;
    const answerKey = () => 'answer:' + userId + ':' + answerIndex++;
    const versions = new Map<number, ReturnType<typeof versionsAt>>();
    const items: DisplayedRow[] = [];
    const answers = new Map<number, DisplayedRow>();
    let deliveries: ChatFile[] = [];
    function takeDeliveries() {
      const files = deliveries;
      deliveries = [];
      return files;
    }
    function pagerFor(row: MessageRow) {
      if (row.boundary === undefined || (row.role === 'user' && row.steering)) return;
      let forRole = versions.get(row.boundary);
      if (!forRole) {
        forRole = versionsAt(branches, branchId, preferred, row.boundary);
        versions.set(row.boundary, forRole);
      }
      return forRole(row.role);
    }
    function pendingAnswer(text: string): DisplayedRow | undefined {
      const row: MessageRow = { id: -1, role: 'assistant', text, boundary: unanswered, canRegenerate: false };
      const pager = pagerFor(row);
      if (text || pager || deliveries.length) return { row, key: userId === undefined ? 'draft' : 'answer:' + userId + ':' + answerIndex,
        streaming: Boolean(text), placeholder: !text, pager, files: deliveries };
    }
    for (const row of rows) {
      if (row.role === 'user') {
        const pending = pendingAnswer('');
        if (pending) {
          items.push(pending);
          deliveries = [];
        }
        userId = row.id;
        unanswered = row.boundary;
        answerIndex = 0;
      }
      if (row.role === 'delivery') {
        deliveries.push(...row.files);
        continue;
      }
      if ((row.role === 'artifact' || row.role === 'save-error') && row.settledFor !== undefined) {
        const owner = answers.get(row.settledFor);
        if (owner) {
          (owner.documents ??= []).push(row);
          continue;
        }
      }
      if (row.role === 'assistant' && row.boundary === unanswered) unanswered = undefined;
      const key = row.role === 'assistant' && userId !== undefined ? answerKey() : 'message:' + row.id;
      const item: DisplayedRow = { row, key, pager: row.role === 'user' || row.role === 'assistant' ? pagerFor(row) : undefined };
      if (row.role === 'assistant') {
        item.files = takeDeliveries();
        const prior = row.continuationOf === undefined ? undefined : answers.get(row.continuationOf);
        if (prior?.row.role === 'assistant') {
          // Keep each section's anchor and widget storage; only the last has controls.
          prior.continued = true;
          item.copyText = (prior.copyText ?? prior.row.text) + '\n\n' + row.text;
          item.pagerRow = prior.pagerRow ?? prior.row;
          item.pager = prior.pager;
        }
        answers.set(row.id, item);
      }
      items.push(item);
    }
    return { items, pendingAnswer };
  });
  const displayedRows = $derived.by(() => {
    const draft = detached ? '' : snapshot?.draft ?? '';
    const last = transcriptRows.items.at(-1);
    if (draft && last?.row.role === 'assistant' && snapshot?.busy && last.row.id === snapshot.draftOwner) {
      const row = { ...last.row, text: last.row.text + '\n\n' + draft };
      return [...transcriptRows.items.slice(0, -1), { ...last, row, streaming: true }];
    }
    const pending = transcriptRows.pendingAnswer(draft);
    if (optimisticRow) return [{ row: optimisticRow, key: 'first-message' }, ...transcriptRows.items];
    return pending ? [...transcriptRows.items, pending] : transcriptRows.items;
  });

  const currentAnswer = $derived(detached ? undefined : snapshot?.answerId);
  const busy = $derived(snapshot?.busy ?? Boolean(optimisticRow));
  const showActivity = $derived(!detached && busy && !snapshot?.interactions.length);
  const activityLabel = $derived(showActivity && snapshot?.reasoning ? $t(chatText.thinking) : $t(chatText.working));
  const showStandaloneActivity = $derived(showActivity && (snapshot?.reasoning || !snapshot?.draft?.trim()) &&
    !tailRows?.some(row => row.role === 'work' && row.active));
  const continueTurn = $derived(!busy ? snapshot?.continueTurn ??
    (snapshot?.outcome === 'limited' ? snapshot.limitedTurn : null) : null);
  const retryTurn = $derived(!busy ? snapshot?.retryTurn ?? null : null);
  const turnStatus = $derived(!busy && snapshot?.outcome ? statusLabels[snapshot.outcome] : undefined);
  const retryRequest = $derived(error && error.version === snapshot?.version ? error.retry : undefined);
  const turnActions = $derived.by(() => {
    const resume = continueTurn;
    const retry = retryTurn;
    const actions: { label: string; run: () => void }[] = [];
    if (resume !== null) actions.push({ label: $t(chatText.continue), run: () => continueAnswer(resume) });
    if (retry !== null) actions.push({
      label: $t(chatText.retry), run: () => void forkMessage({ mode: 'retry', messageId: retry, ...modelPayload }),
    });
    return actions;
  });
  const disabled = $derived(!connected || posting);
  const shownChoice = $derived(availableChoice(catalog, choice) ?? availableChoice(catalog, firstChoice) ??
    availableChoice(catalog, { model: snapshot?.model ?? '', effort: snapshot?.reasoningEffort ?? '' }) ??
    availableChoice(catalog, { model: catalog?.defaultModel ?? '', effort: '' }) ?? { model: '', effort: '' });
  const modelPayload = $derived(shownChoice.model ? {
    model: shownChoice.model,
    ...(shownChoice.effort ? { reasoningEffort: shownChoice.effort } : {}),
  } : {});

  function sendMessage(text: string, onSent?: () => void, files: ChatFile[] = [], sent: SentArtifact[] = []) {
    if (disabled || edit || (!text.trim() && !files.length && !sent.length)) return;
    if (detached) void jumpLatest();
    else {
      atBottom = true;
      showJump = false;
    }
    void perform<Thread>('messages', { text, files: files.map(file => file.id), artifacts: sent, ...modelPayload }, thread => {
      onThread(thread);
      onSent?.();
    });
  }

  function send() {
    const text = input;
    sendMessage(text, () => {
      if (input === text) input = '';
      attachments = [];
      artifacts = [];
      storeDraft(draftKey, input, attachments, artifacts);
    }, attachments, artifacts);
  }

  function continueAnswer(turn: number) {
    if (disabled || busy || edit) return;
    atBottom = true;
    showJump = false;
    void perform('continue', { turn, ...modelPayload }, () => continuedTurn = turn);
  }

  function followup(message: string, values?: Record<string, unknown>) {
    const context = values && Object.keys(values).length ? '\n\nForm values: ' + JSON.stringify(values) : '';
    sendMessage(message + (context.length <= 4000 ? context : ''));
  }

  function saveEdit(event: SubmitEvent, messageId: number) {
    event.preventDefault();
    if (!disabled && !busy && edit?.id === messageId && (edit.text.trim() || edit.hasFiles)) {
      void forkMessage({ mode: 'edit', messageId, text: edit.text, ...modelPayload });
    }
  }

  function prepareArtifactEdit(event: Event) {
    if (!location.hash.startsWith('#chat')) return;
    const next = artifactEditRequest(event);
    if (!next) return;
    input = [input.trim(), next].filter(Boolean).join('\n\n');
    void tick().then(() => artifactComposer?.focus());
  }
  let artifactComposer = $state<HTMLTextAreaElement>();
  $effect(() => {
    document.addEventListener('fairy:edit-artifact', prepareArtifactEdit);
    return () => document.removeEventListener('fairy:edit-artifact', prepareArtifactEdit);
  });
</script>

{#snippet documentResult(row: DocumentResult)}
  {#if row.role === 'save-error'}
    <AssistantNotice alert text={$language === 'zh-CN' ? `未能保存对“${row.title}”的修改，请重新尝试。` : `Changes to “${row.title}” were not saved. Please try again.`} />
  {:else}
    {@const label = row.artifact.kind === 'email_draft' ? ($language === 'zh-CN' ? '邮件草稿' : 'Email draft') : ($language === 'zh-CN' ? '文档' : 'Document')}
    <button type="button" class="ac-file ac-artifact-card"
      onclick={() => document.dispatchEvent(new CustomEvent('fairy:open-artifact', { detail: row.artifact }))}
      ondblclick={() => document.dispatchEvent(new CustomEvent('fairy:pin-artifact', { detail: row.artifact }))}>
      <span class="ac-file-symbol"><Icon name="file" /></span>
      <span class="ac-file-info"><strong>{row.artifact.title || label}</strong>
        {#if row.artifact.title}<small>{label}</small>{/if}
      </span>
      <Icon name="next" />
    </button>
  {/if}
{/snippet}

{#snippet activity(icon?: IconName, label?: string)}
  <span class="ac-activity" class:ac-work={!icon} role="status">
    <Icon name={icon ?? (snapshot?.reasoning ? 'thinking' : 'terminal')} />
    <span class:ac-work-active={showActivity}>{label ?? activityLabel}</span>
  </span>
{/snippet}

{#snippet replyNotice()}
  {#if showStandaloneActivity}
    {@render activity()}
  {:else if !detached && turnStatus && (continueTurn === null || continueTurn !== continuedTurn)}
    <AssistantNotice text={turnStatus} disabled={disabled || Boolean(edit)} actions={turnActions} />
  {/if}
{/snippet}

{#snippet versionPager(row: MessageRow, pager: MessageVersions)}
  <div class="ac-versions" role="group" aria-label={row.role === 'user' ? $t(chatText.messageVersions) : $t(chatText.answerVersions)}>
    <button type="button" class="ac-icon" aria-label={$t(chatText.previousVersion)} data-direction="previous"
      disabled={disabled || !pager.previous} onclick={event => navigateVersion(event, row, 'previous', pager.previous)}>
      <Icon name="previous" />
    </button>
    <span>{pager.index} / {pager.total}</span>
    <button type="button" class="ac-icon" aria-label={$t(chatText.nextVersion)} data-direction="next"
      disabled={disabled || !pager.next} onclick={event => navigateVersion(event, row, 'next', pager.next)}>
      <Icon name="next" />
    </button>
  </div>
{/snippet}

<svelte:window bind:innerWidth={viewportWidth} />
<div class="ac-conversation" class:ac-conversation-split={preview && conversationWidth >= 760} bind:clientWidth={conversationWidth}>
<div class="ac-conversation-main" class:ac-resizable={canResize} bind:clientWidth={panelWidth}
  style:--ac-preferred-width={contentWidth === undefined ? undefined : `${contentWidth}px`}
  style:--ac-max-width={canResize ? `${maxContentWidth}px` : undefined}>
{@render header()}
<div class="ac-log-frame">
<div class="ac-log" bind:this={log} onscroll={event => {
  const box = event.currentTarget;
  atBottom = !detached && box.scrollHeight - box.scrollTop - box.clientHeight < 90;
  showJump = !atBottom;
}}>
  <div class="ac-transcript ac-content-width" bind:this={transcript}>
    {#if before !== null}
      <div class="ac-history-page">
        <button class="ac-text-button" type="button" disabled={loadingHistory}
          onclick={() => before !== null && historyPage({ before }, 'older')}>{$t(chatText.loadEarlierMessages)}</button>
      </div>
    {/if}
    {#if !displayedRows.length && !turnStatus}
      <div class="ac-thread-empty">
        <h2>{snapshot ? $t(chatText.whatCanIHelpWith) : $t(chatText.connecting)}</h2>
      </div>
    {/if}
    <ol class="ac-rows" aria-label={$t(chatText.messages)}>
      {#each displayedRows as { row, key, streaming = false, placeholder, pager, files, documents, continued, copyText, pagerRow } (key)}
        {#if row.role === 'work'}
          <li class="ac-work">
            {#if row.active && showActivity && !row.draft && row.items.length === 1 && row.items[0].role === 'tool' && row.items[0].status === 'running'}
              {@render activity(row.items[0].activity, row.items[0].description)}
            {:else}
              <details open={row.active}>
                <summary>
                  {#if row.active}
                    {@const running = row.items.findLast(item => item.role === 'tool' && item.status === 'running')}
                    {@render activity(running?.role === 'tool' ? running.activity : undefined)}
                  {:else}
                    {workLabel(row.durationMs)}
                  {/if}
                  <Icon name="down" />
                </summary>
                <ol class="ac-work-items">
                  {#each row.items as item (item.id)}
                    {#if item.role === 'tool'}
                      <li class="ac-tool">
                        <Icon name={item.activity ?? 'terminal'} />
                        <div>{item.description}{#if item.status === 'failed'}{' '}<span>· {$t(chatText.failed)}</span>{/if}</div>
                      </li>
                    {:else}
                      <li><Markdown text={item.text} /></li>
                    {/if}
                  {/each}
                  {#if row.draft}<li><Markdown text={row.draft} /></li>{/if}
                </ol>
              </details>
            {/if}
          </li>
        {:else if row.role === 'tables'}
          <li class="ac-message ac-assistant ac-python-tables">
            <PythonTables endpoint={path + '/tables/' + row.id} onLoad={() => {
              if (atBottom && log) log.scrollTop = log.scrollHeight;
            }} />
          </li>
        {:else if row.role === 'artifact' || row.role === 'save-error'}
          <li class="ac-message ac-assistant" data-message={row.id}>{@render documentResult(row)}</li>
        {:else if row.role === 'memory-forgotten'}
          <li class="ac-message ac-assistant" data-message={row.id}>
            <AssistantNotice text={$t(chatText.memoryForgotten)}
              action={onMemoryPreferences ? { label: $t(chatText.editMemoryPreferences), run: onMemoryPreferences } : undefined} />
          </li>
        {:else if row.role === 'handoffs'}
          <li class="ac-message ac-assistant" data-message={row.id}>
            {#each row.tasks as task (task.requestId)}
              <div class="ac-file ac-handoff">
                <strong>{task.module === 'code' ? 'Code' : 'Ambient'}</strong>
                <span>{task.title}</span>
                <small>{handoffState(task.state, $language)}</small>
                {#if task.href}<a href={task.href}>{$language === 'zh-CN' ? '打开任务' : 'Open task'} ↗</a>{/if}
              </div>
            {/each}
          </li>
        {:else if row.role === 'scheduled'}
          <li class="ac-message ac-assistant" data-message={row.id}>
            <ScheduleCard task={row.task} apiBase={apiBase} />
          </li>
        {:else}
          {@const turn = turns[row.id]}
          {@const editing = row.role === 'user' && edit?.id === row.id ? edit : null}
          {@const ownsTurn = row.role === 'assistant' && row.id === currentAnswer}
          <li class={'ac-message ac-' + row.role} data-turn={pagerRow?.boundary ?? row.boundary} data-message={row.id >= 0 ? row.id : undefined} data-role={row.role}>
            <span class="ac-sr-only">{row.role === 'user' ? $t(chatText.you) : $t(chatText.assistant)}</span>
              {#if row.role === 'user'}
                {#if row.files?.length}<FileCards {apiBase} files={row.files} onPreview={openPreview} />{/if}
                {#if row.artifacts?.length}
                  {#each row.artifacts as artifact (artifactKey(artifact))}
                    {@const label = $t(artifact.kind === 'email_draft' ? chatText.emailDraft : chatText.document)}
                    <button type="button" class="ac-file ac-artifact-card"
                      onclick={() => document.dispatchEvent(new CustomEvent('fairy:open-artifact', { detail: artifact.kind === 'email_draft'
                        ? artifact : { kind: 'document', id: artifact.id, title: artifact.title } }))}
                      ondblclick={() => document.dispatchEvent(new CustomEvent('fairy:pin-artifact', { detail: artifact.kind === 'email_draft'
                        ? artifact : { kind: 'document', id: artifact.id, title: artifact.title } }))}>
                      <span class="ac-file-symbol"><Icon name="file" /></span>
                      <span class="ac-file-info"><strong>{artifact.title || label}</strong>
                        {#if artifact.title}<small>{label}</small>{/if}
                      </span>
                      <Icon name="next" />
                    </button>
                  {/each}
                {/if}
                {#if row.text || editing}
                  <div class="ac-user-text" class:ac-user-text-editing={editing}>
                    <span class="ac-user-text-content">{#if row.text}{#each splitChatReferences(row.text) as reference}{#if reference.threadId}<a href={referenceHref(reference, row.chatReferences)} class="ac-chat-reference">{reference.text}</a>{:else}{#each chatFileText(apiBase, reference.text) as part}{#if part.url}<a href={part.url}>{part.text}</a>{:else}{part.text}{/if}{/each}{/if}{/each}{:else}{$t(chatText.addAMessage)}{/if}</span>
                    {#if editing}
                      <textarea aria-label={$t(chatText.editMessage)} form={editFormId} bind:this={editor} bind:value={editing.text}
                        maxlength="8000" rows="1" placeholder={row.text ? undefined : $t(chatText.addAMessage)}
                        onkeydown={event => {
                          if (event.key === 'Escape' && !event.isComposing) {
                            event.preventDefault();
                            event.stopPropagation();
                            cancelEdit(row.id);
                          }
                        }}></textarea>
                    {/if}
                  </div>
                {/if}
               {:else if !placeholder}<AssistantContent text={row.text} {apiBase} {streaming} partial={row.partial} storageKey={'chat-openui:' + path + '/' + key} statePath={row.id >= 0 ? path + '/widgets/' + row.id : undefined}
                 onFollowup={followup} />{/if}
              {#if files?.length}<FileCards {apiBase} {files} delivery onPreview={openPreview} />{/if}
              {#if row.role === 'assistant' && row.historySources?.length}
                <ul class="ac-history-sources" aria-label={$t(chatText.conversationSources)}>
                  {#each row.historySources as source (source.id)}
                    <li><a href={'#chat/' + source.threadId + '/' + source.branchId + '/' + source.messageId}>
                      {source.id} · {source.title}
                    </a></li>
                  {/each}
                </ul>
              {/if}
              {#if row.role === 'assistant' && row.savedMemory}
                <div class="ac-deliveries">
                  <div class="ac-file ac-memory-card">
                    <span class="ac-file-symbol"><Icon name="check" /></span>
                    <div class="ac-file-info">
                      <div class="ac-memory-label">{$t(chatText.memorySaved)}</div>
                      <div class="ac-memory-content">{row.savedMemory}</div>
                    </div>
                  </div>
                </div>
              {/if}
              {#each documents ?? [] as doc (doc.id)}
                <div class="ac-deliveries" data-message={doc.id}>{@render documentResult(doc)}</div>
              {/each}
              {#if ownsTurn}{@render replyNotice()}{/if}
              {#if row.role === 'assistant' && !row.partial && !streaming && !placeholder && !continued && !(ownsTurn && busy) && row.checks?.length}
                <details class="ac-answer-checks" data-answer-checks data-check-count={row.checks.length}>
                  <summary>
                    <Icon name="next" />
                    {$t(chatText.answerChecksSummary, { count: row.checks.length })}
                  </summary>
                  <ul>
                    {#each row.checks as check}
                      <li data-check-kind={check.kind} data-check-line={check.line}>
                        {$t(check.kind === 'calculation' ? chatText.calculationCheck : check.kind === 'range' ? chatText.intervalCheck : chatText.dateCheck, {
                          line: check.line, expected: check.expected, actual: check.actual,
                        })}
                      </li>
                    {/each}
                  </ul>
                </details>
              {/if}
              {#if !continued && !(ownsTurn && busy) && ((!streaming && !placeholder) || pager)}
              <div class="ac-message-actions" class:ac-message-actions-editing={editing}>
                {#if !streaming && !placeholder}
                <IconButton icon={copied === row.id ? 'check' : 'copy'}
                  label={copied === row.id ? $t(chatText.copied) : $t(chatText.copy)} onclick={() => copy(row, copyText)} />
                {#if row.role === 'user' && row.canEdit}
                  <IconButton icon="edit" label={$t(chatText.edit)} disabled={disabled || busy} onclick={() => startEdit(row)} />
                {/if}
                {#if row.role === 'assistant' && row.canRegenerate}
                  <IconButton icon="retry" label={$t(chatText.retry)} disabled={disabled || busy} onclick={() =>
                    forkMessage({ mode: 'regenerate', messageId: row.id, ...modelPayload })} />
                {/if}
                {#if row.role === 'assistant' && (row.canRegenerate || row.canFork)}
                  <IconButton icon="fork" label={$t(chatText.fork)} disabled={disabled || busy} onclick={() =>
                    forkMessage({ mode: 'fork', messageId: row.id })} />
                {/if}
                {#if row.role === 'user' && row.steering}<span class="ac-queue-status" role="img" aria-label={$t(chatText.insertedIntoReply)} title={$t(chatText.insertedIntoReply)}><Icon name="send" /></span>{/if}
                <TimeText value={row.time} locale={$language} class="ac-message-time" />
                {/if}
                {#if pager}{@render versionPager(pagerRow ?? row, pager)}{/if}
                {#if editing}
                  <form id={editFormId} class="ac-edit-actions" onsubmit={event => saveEdit(event, row.id)}>
                    <button class="ac-text-button" type="button" onclick={() => cancelEdit(row.id)}>{$t(chatText.cancel)}</button>
                    <button class="ac-text-button ac-primary" disabled={disabled || busy || (!editing.text.trim() && !editing.hasFiles)}>{$t(turn ? chatText.sendNewVersion : chatText.saveAndSend)}</button>
                  </form>
                {/if}
              </div>
              {/if}
              {#if turn && !posting}
                <AssistantNotice text={$t(turn.body.mode === 'edit' ? chatText.editUnknown : chatText.regenerationUnknown)} alert disabled={disabled || busy}
                  actions={[
                    { label: $t(turn.body.mode === 'edit' ? chatText.retryEdit : chatText.retryRegeneration), run: () => void forkMessage(turn.body, turn) },
                    { label: $t(chatText.dismiss), run: () => turns = rememberTurn(path, row.id) },
                  ]} />
              {/if}
              {#if row.role === 'assistant' && !posting && unresolved[row.id]}
                <AssistantNotice text={$t(chatText.forkUnknown)} alert disabled={disabled || busy}
                  action={{ label: $t(chatText.retryFork), run: () => void forkMessage({ mode: 'fork', messageId: row.id }, unresolved[row.id]) }} />
              {/if}
          </li>
        {/if}
      {/each}
      {#if showStandaloneActivity && currentAnswer === undefined}
        <li>{@render activity()}</li>
      {/if}
    </ol>
    {#if after !== null}
      <div class="ac-history-page">
        <button class="ac-text-button" type="button" disabled={loadingHistory}
          onclick={() => after !== null && historyPage({ after }, 'newer')}>{$t(chatText.loadNewerMessages)}</button>
      </div>
    {/if}
    {#each detached ? [] : snapshot?.interactions ?? [] as item (item.id)}
      {#if item.kind === 'question'}
        <Question {disabled} questions={item.questions} answer={body => perform('interactions/' + item.id, body)} />
      {/if}
    {/each}
    {#if currentAnswer === undefined && !showStandaloneActivity}{@render replyNotice()}{/if}
    {#if !connected && snapshot}<AssistantNotice text={$t(chatText.reconnecting)} />{/if}
    {#if error}
      <AssistantNotice text={error.text} alert {disabled}
        action={retryRequest ? { label: retryTurn === null ? $t(chatText.retry) : $t(chatText.retryRequest), run: retryRequest } : undefined} />
    {/if}
    {#if notice}<AssistantNotice text={notice.text} alert action={notice.action} />{/if}
  </div>
  {#if canResize}
    {#each [-1, 1] as direction}
      <!-- svelte-ignore a11y_no_noninteractive_tabindex, a11y_no_noninteractive_element_interactions (A resizable separator is focusable and keyboard-operated.) -->
      <div class="ac-width-handle" class:ac-width-handle-left={direction === -1} class:ac-width-dragging={dragWidth !== undefined}
        role="separator" tabindex="0" aria-label={direction === -1 ? $t(chatText.resizeChatFromLeft) : $t(chatText.resizeChatFromRight)}
        aria-orientation="vertical" aria-valuemin={minContentWidth} aria-valuemax={maxContentWidth}
        aria-valuenow={Math.min(contentWidth ?? 768, maxContentWidth)}
        onpointerdown={startWidthDrag} onpointermove={event => moveWidthDrag(event, direction)}
        onpointerup={event => moveWidthDrag(event, direction, true)} onpointercancel={cancelWidthDrag}
        onlostpointercapture={cancelWidthDrag} onkeydown={event => resizeByKey(event, direction)} onwheel={scrollFromHandle}></div>
    {/each}
  {/if}
</div>
</div>

<div class="ac-dock">
  {#if showJump}
    <IconButton icon="jump" label={$t(chatText.jumpToLatest)} class="ac-jump" onclick={jumpLatest} />
  {/if}
  <div class="ac-content-width">
    {#if pendingMessages.length}
      <ol class="ac-message-queue" aria-label={$t(chatText.pendingMessages)} bind:this={queueList}>
        {#each pendingMessages as { item, status } (item.id)}
          {@const queued = status === 'queued'}
          {@const editing = queuedEdit?.item.id === item.id ? queuedEdit : undefined}
          {@const preview = item.text || [item.files.map(file => file.name), item.artifacts?.map(artifact => artifact.title)].flat().filter(Boolean).join(', ')}
          {@const label = queued ? $t(chatText.queued) : status === 'inserting' ? $t(chatText.pendingInsertion) : $t(chatText.leftQueue)}
          <li data-queue-id={item.id}>
            <span class="ac-queue-status" role="img" aria-label={label} title={label}><Icon name={queued ? 'queued' : 'send'} /></span>
            {#if editing}
              <form class="ac-queue-editor" onsubmit={event => saveQueuedEdit(event, item)}>
                <div>
                  <textarea aria-label={$t(chatText.editQueuedMessage)} bind:this={queueEditor} bind:value={editing.text}
                    rows="1" maxlength="8000" placeholder={$t(chatText.addAMessage)}
                    onkeydown={event => {
                      if (event.key === 'Escape' && !event.isComposing) {
                        event.preventDefault();
                        event.stopPropagation();
                        closeQueuedEdit(item.id);
                      }
                    }}></textarea>
                  {#if !queued}<small role="status">{$t(chatText.queueEditRetained)}</small>{/if}
                </div>
                <IconButton icon="check" label={$t(chatText.saveQueuedMessage)} type="submit"
                  disabled={disabled || !queued || (!editing.text.trim() && !item.files.length && !item.artifacts?.length)} />
                <IconButton icon="close" label={$t(chatText.cancelEditingQueuedMessage)} disabled={posting} onclick={() => closeQueuedEdit(item.id)} />
              </form>
            {:else}
              <p title={preview}>{preview}</p>
              {#if queued}
                <IconButton icon="edit" label={$t(chatText.editQueuedMessage)} disabled={disabled || Boolean(queuedEdit)}
                  onclick={() => startQueuedEdit(item)} />
                <IconButton icon="send" label={$t(chatText.sendNow)} disabled={disabled || !snapshot?.canSteer}
                  onclick={() => void perform('queue/' + item.id + '/send', {})} />
              {/if}
              <IconButton icon="close" label={$t(chatText.removePendingMessage)} {disabled}
                onclick={() => void perform('queue/' + item.id, {}, undefined, 'DELETE')} />
            {/if}
          </li>
        {/each}
      </ol>
    {/if}
    <Composer onDraft={draftKey ? (text, files, linked) => storeDraft(draftKey, text, files, linked) : undefined} {apiBase} bind:files={attachments} bind:artifacts={artifacts} bind:value={input} bind:textarea={artifactComposer} {catalog} choice={shownChoice} onModel={value => choice = value} onSend={() => send()}
      excludeThreadId={path.split('/').at(-3)} disabled={disabled || Boolean(edit)} readOnly={!path} {busy} {onFiles}
      onStop={snapshot?.canStop ? () => void perform('stop', {}) : undefined} />
  </div>
</div>

<style>
  .ac-handoff { display: flex; flex-wrap: wrap; align-items: baseline; gap: .4rem .75rem; }
  .ac-handoff span { flex: 1 1 14rem; overflow-wrap: anywhere; }
  .ac-handoff small { opacity: .8; }
  .ac-handoff a { color: inherit; }
  .ac-log-frame { position: relative; display: flex; flex-direction: column; flex: 1; min-height: 0; }
  .ac-resizable { --ac-content: min(var(--ac-preferred-width, 48rem), var(--ac-max-width)); }
  .ac-resizable .ac-log { scrollbar-gutter: stable both-edges; }
  .ac-width-handle {
    position: absolute;
    inset-block: 0;
    inset-inline-start: calc(50% + var(--ac-content) / 2 + 10px);
    width: 14px;
    cursor: col-resize;
    touch-action: none;
  }
  .ac-width-handle-left {
    inset-inline-start: auto;
    inset-inline-end: calc(50% + var(--ac-content) / 2 + 10px);
  }
  .ac-width-handle::after {
    content: '';
    position: absolute;
    inset: 50% auto auto 50%;
    width: 2px;
    height: 32px;
    border-radius: 2px;
    background: var(--agent-text-muted);
    opacity: 0;
    transform: translate(-50%, -50%);
  }
  .ac-width-handle:is(:hover, :focus-visible, .ac-width-dragging)::after { opacity: 1; }
  .ac-width-handle:focus-visible { outline: none; }
  .ac-width-handle:focus-visible::after { outline: 2px solid var(--agent-text); outline-offset: 2px; }
  .ac-history-page { display: flex; justify-content: center; margin-block: .45rem .85rem; }
  .ac-chat-reference { text-underline-offset: .2em; }
  .ac-message-queue { max-height: 7rem; overflow: auto; margin: 0 .25rem .45rem; padding: .15rem .35rem; list-style: none; border: 1px solid var(--agent-border); border-radius: .8rem; background: var(--agent-surface); }
  .ac-message-queue li { display: flex; align-items: center; gap: .4rem; padding: .15rem .25rem; }
  .ac-queue-status { display: inline-flex; flex: none; color: var(--agent-text-muted); }
  .ac-queue-status svg { width: 1rem; height: 1rem; }
  .ac-queue-editor { display: flex; align-items: center; gap: .4rem; flex: 1; min-width: 0; }
  .ac-queue-editor > div { display: grid; flex: 1; min-width: 0; }
  .ac-queue-editor textarea {
    width: 100%;
    padding: .15rem .25rem;
    border: 0;
    border-radius: .3rem;
    background: transparent;
    font: inherit;
    font-size: .84rem;
    resize: none;
  }
  .ac-queue-editor small { color: var(--agent-text-muted); font-size: .72rem; }
  .ac-message-queue li p { flex: 1; min-width: 0; overflow: hidden; text-overflow: ellipsis; white-space: nowrap; margin: .08rem 0; font-size: .84rem; }
</style>
</div>
{#if preview}
  {#key preview.url}
    <FilePreview url={preview.url} previewUrl={preview.previewUrl} file={preview.file} modal={conversationWidth < 760} onClose={closePreview} />
  {/key}
{/if}
</div>
