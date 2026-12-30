<script lang="ts">
  import {onMount} from 'svelte';
  import {DocumentSaves, SaveTimer} from './document-save.ts';
  import ArtifactHistory from './ArtifactHistory.svelte';
  import DOMPurify from 'dompurify';
  import TimeText from '@agent/ui/TimeText.svelte';
  import {
    ArtifactError, fileLeavesWithSave, leavesWithSave, renameFile,
    type ArtifactEdit, type ArtifactFileRecord, type ArtifactTarget, type ArtifactUse,
  } from './artifact-api.ts';
  import {chatMessageHash} from './artifact-links.ts';
  import {documentText, fileBytes, fileText, type ArtifactText, type ArtifactWhere} from './artifact-text.ts';
  import {language, translate} from './i18n/index.ts';
  import {artifactText} from './i18n/artifacts.ts';
  import {documentName, documentStem} from './artifact-names.ts';
  import {fileSizeText, isMarkdown} from './text-files.ts';
  import {caretOf, markdownBlocks, replaceBlock, type BlockAim, type MarkdownBlock} from './markdown-blocks.ts';
  import ArtifactAsk from './ArtifactAsk.svelte';
  import ArtifactColumns from './ArtifactColumns.svelte';
  import {codeEditor} from './code-editor.ts';
  import ArtifactLink from './ArtifactLink.svelte';
  import ArtifactRename from './ArtifactRename.svelte';
  import ArtifactUses from './ArtifactUses.svelte';
  import Icon from './Icon.svelte';

  let {id, revisionId, file, onEdit, onClose, onChange, toolsOpen = false, onToolsChange = () => {}, sheet = false, onSheetChange = () => {}, onLayout = () => {}, onTitle = () => {}}: {
    id?: string; revisionId?: string;
    // A plain text file of the library, opened for writing as a document is. Every save of it is a version of the file.
    file?: ArtifactFileRecord;
    onEdit: (edit: ArtifactEdit) => void;
    onClose: () => void;
    // Called after a save, and with renamed once a name was changed.
    onChange: (renamed?: boolean) => void;
    // The tools column beside the editor is shared by every open artifact. Its button stands in the bar of the panel,
    // which also opens the sheet the tools become where the columns do not fit.
    toolsOpen?: boolean; onToolsChange?: (open: boolean) => void;
    sheet?: boolean; onSheetChange?: (open: boolean) => void; onLayout?: (compact: boolean) => void;
    // The name of the document, once it was changed.
    onTitle?: (title: string) => void;
  } = $props();
  let t = $derived((key: keyof typeof artifactText, values?: Record<string, string>) =>
    translate($language, artifactText[key], values));
  // A document that was never named carries this name, with the extension every document is shown with.
  let untitled = $derived(documentName(t('untitled')));
  const instance = $props.id();
  let targetId = $state<string>();
  let record = $state<ArtifactText>();
  let original = $state<ArtifactText>();
  let title = $state('');
  let text = $state('');
  let version = $state<string>();
  const saves = new DocumentSaves();
  const timer = new SaveTimer();
  let uncertain = $state(false);
  let composing = $state(false);
  let composed: (() => void) | undefined;
  let restoreRequest: {base: string; revision: string; operationId: string} | undefined;
  let showVersions = $state(false);
  let loading = $state(true);
  let writing = $state(false);
  let closing = $state(false);
  let error = $state<'loadError' | 'saveError' | 'restoreError'>();
  let conflict = $state(false);
  let alive = true;
  let requestGeneration = 0;
  let queued = false; // File saves still follow defocus alone.
  let settling: Promise<void> | undefined;
  let bodyField = $state<HTMLElement>();
  let sourceField = $state<HTMLTextAreaElement>();

  // The document reads as its rendered blocks. The block that is being edited stands at its own place as its Markdown
  // source, and joins the document when it is left.
  let active = $state<{index: number; start: number; end: number; trailing: string}>();
  let draft = $state('');
  // The hint stands on a page that nothing was written in and that was never saved. It does not come back once
  // something was, so a block that is cleared leaves an empty line to write on and not a hint over what was deleted.
  let typed = $state(false);
  // The blocks as they were when the block was opened. They keep their places while the block is edited.
  let opened: MarkdownBlock[] = [];
  // Where the caret goes once the editor of a block is on the page.
  let caret = $state<{offset: number; top?: number}>();
  // A text file that is not Markdown is one field of its own text, unrendered. A document, and a file of Markdown,
  // read as their rendered blocks.
  let plain = $derived(Boolean(file && !isMarkdown(title, file.mediaType)));
  let store = $derived(file ? fileText : documentText);
  let kept = $derived<ArtifactWhere>({id: targetId ?? '', file});
  let body = $derived(plain ? draft : active ? replaceBlock(text, active, draft) : text);
  let rendered = $derived(markdownBlocks(text).map(sanitized));
  let blocks = $derived(active ? opened : rendered);
  let dirty = $derived(uncertain || (!file && conflict) || title !== (record?.title ?? '') || body !== (record?.text ?? ''));
  let historical = $derived(Boolean(version && version !== original?.revisionId));
  // An unconfirmed operation, a conflict or unfinished IME input cannot safely be sent on exit.
  let stranded = $derived(!historical && (file
    ? dirty && !conflict && !fileLeavesWithSave(fileBytes(record, body))
    : writing || dirty && (composing || conflict || uncertain || error === 'saveError' || !leavesWithSave(title.trim() || untitled, body))));

  const cleaned = new Map<string, string>();
  // Only what Markdown produces is kept, and nothing is loaded from another address.
  function sanitized(block: MarkdownBlock): MarkdownBlock {
    let html = cleaned.get(block.html);
    if (html === undefined) {
      html = DOMPurify.sanitize(block.html, {
        USE_PROFILES: {html:true}, FORBID_TAGS:['form','input','style','img','video','audio'], FORBID_ATTR:['style','src','srcset'],
      });
      cleaned.set(block.html, html);
    }
    return {...block, html};
  }

  function apply(value: ArtifactText) {
    timer.cancel();
    saves.reject();
    uncertain = false;
    restoreRequest = undefined;
    record = original = value;
    targetId = value.id;
    title = value.title;
    text = value.text;
    // The field of a text file holds what the file holds. It is set here and not where the file changes, so that what
    // is typed while a save is running is kept.
    if (file && !isMarkdown(value.title, file.mediaType)) draft = value.text;
    active = undefined;
    cleaned.clear();
    version = undefined;
    conflict = false;
    error = undefined;
  }

  async function load() {
    if (!targetId) {
      loading = false;
      return true;
    }
    loading = true;
    error = undefined;
    const generation = ++requestGeneration;
    try {
      const latest = await store.load(kept);
      if (!alive || generation !== requestGeneration) return false;
      apply(latest);
      // A document opens the version it was asked for. A file opens the version that is current, whatever version
      // named it.
      if (!file && revisionId) {
        if (revisionId !== latest.revisionId && !await selectVersion(revisionId)) return false;
        showVersions = true;
        onToolsChange(true);
      }
      return true;
    } catch {
      if (alive && generation === requestGeneration) error = 'loadError';
      return false;
    } finally {
      if (alive && generation === requestGeneration) loading = false;
    }
  }

  // The client disconnects when its page is left or stops being visible, as on a phone that changes apps. The
  // browser can report a save that is sent at that moment as failed although it delivered it, so one leaving sends
  // one save: a second would write the same changes again, and would create a new document a second time.
  let left = false;

  function leaving() {
    if (left) return;
    left = true;
    automatic(false);
  }

  function hide() {
    if (document.visibilityState === 'hidden') leaving();
    else left = false;
  }

  onMount(() => {
    targetId = file?.resourceId ?? id;
    void load();
    const leave = () => leaving();
    const press = () => { pressed = true; };
    const release = () => {
      pressed = false;
      if (!held) return;
      // The block is left once the click of that pointer has landed, because committing it can move what is under
      // the pointer. A pointer that is released without a click is not made to wait for one.
      window.addEventListener('click', landed);
      landing = setTimeout(landed, 400);
    };
    const landed = () => {
      clearTimeout(landing);
      window.removeEventListener('click', landed);
      if (held) leaveSource();
    };
    window.addEventListener('pagehide', leave);
    window.addEventListener('pointerdown', press, true);
    window.addEventListener('pointerup', release, true);
    window.addEventListener('pointercancel', release, true);
    window.addEventListener('blur', release);
    document.addEventListener('visibilitychange', hide);
    void document.fonts.ready.then(() => { if (alive && sourceField) size(sourceField); });
    return () => {
      alive = false;
      timer.cancel();
      composed?.();
      window.removeEventListener('pagehide', leave);
      window.removeEventListener('pointerdown', press, true);
      window.removeEventListener('pointerup', release, true);
      window.removeEventListener('pointercancel', release, true);
      window.removeEventListener('blur', release);
      window.removeEventListener('click', landed);
      clearTimeout(landing);
      document.removeEventListener('visibilitychange', hide);
    };
  });

  // Keep typing in the same block when a merged reply moves it. If the draft now spans different
  // blocks or cannot be located unambiguously, show the merged source as rendered blocks instead.
  function showMerged(merged: string) {
    text = merged;
    if (!active) return;
    const value = draft.replace(/\n+$/, '');
    const matches = rendered.filter(block => block.raw === value + block.trailing);
    if (matches.length !== 1) {
      active = undefined;
      return;
    }
    const {start, end, trailing} = matches[0];
    const index = rendered.indexOf(matches[0]);
    if (active.index !== index && sourceField && document.activeElement === sourceField) {
      caret = {offset: sourceField.selectionStart};
    }
    opened = rendered;
    active = {index, start, end, trailing};
  }

  const currentDraft = () => ({title: title.trim() || untitled, text: body});

  async function writeDocument() {
    for (let item; (item = saves.next(record));) {
      const {title: name, text: content, request} = item;
      const saved = record
        ? await documentText.save(record, name, content, request)
        : await documentText.create(name, content, request);
      // Moving a block can discard an IME pre-edit. Wait for the final input before merging.
      if (alive && composing) await new Promise<void>(resolve => { composed = resolve; });
      if (!alive) return false;
      uncertain = false;
      const merged = saves.accept(saved, currentDraft());
      if (!merged) {
        conflict = true;
        saves.reject();
        return false;
      }
      if (merged.text !== body) showMerged(merged.text);
      title = merged.title;
      const nameChanged = record ? saved.title !== record.title : saved.title !== untitled;
      record = original = saved;
      targetId = saved.id;
      if (nameChanged) onTitle(saved.title);
      if (saved.changed !== false || nameChanged) onChange(nameChanged);
    }
    return true;
  }

  async function persist(explicit = false): Promise<boolean> {
    if (!alive || loading || conflict || historical || composing) return false;
    timer.cancel();
    if (!file) {
      if (!dirty && !writing) {
        if (explicit) saves.endVersion();
        return Boolean(record);
      }
      saves.enqueue(currentDraft(), explicit);
      // The running writer will consume this snapshot after applying the previous receipt.
      if (writing) return false;
    } else {
      if (writing || !record) return false;
      if (!dirty) return true;
    }
    writing = true;
    error = undefined;
    let settled!: () => void;
    settling = new Promise<void>(resolve => { settled = resolve; });
    try {
      if (!file) return await writeDocument();
      const saved = await fileText.save(record!, title, body);
      if (!alive) return false;
      record = original = saved;
      targetId = saved.id;
      onChange(false);
      return true;
    } catch (reason) {
      if (!file) {
        // Validation and concurrency errors reject the candidate. A timeout, broken connection
        // or server error can hide a committed save: replay exactly that operation first.
        uncertain = !(reason instanceof ArtifactError && reason.status >= 400 && reason.status < 500 && reason.status !== 408);
        if (!uncertain) saves.reject();
        timer.cancel();
      }
      if (reason instanceof ArtifactError && reason.status === 409) conflict = true;
      else error = 'saveError';
      return false;
    } finally {
      writing = false;
      settling = undefined;
      settled();
      if (queued) {
        queued = false;
        if (alive && dirty) void persist();
      }
    }
  }

  async function settle() {
    while (settling) await settling;
  }

  function automatic(later: boolean) {
    if (file && writing) queued ||= later;
    else if (file || error !== 'saveError') void persist();
  }

  function explicitSave() {
    // A click on Save also blurs the block. Capture it once, as an explicit submission.
    if (held) { held = false; commit(); }
    return persist(true);
  }

  function schedule() {
    if (file || !alive || conflict || historical || loading) return;
    if (!dirty && !writing) timer.cancel();
    else timer.input(() => automatic(true));
  }

  function input() {
    if (file) return;
    if (error === 'saveError' && !uncertain) error = undefined;
    // Svelte updates the bound value after the input handler.
    queueMicrotask(schedule);
  }

  function finishComposition() {
    if (!composing) return;
    composing = false;
    composed?.();
    composed = undefined;
    queueMicrotask(schedule);
  }

  // A pointer that is still pressed may be about to choose where the focus goes. The block that is left waits until
  // that click has landed, because committing it can move what is under the pointer.
  let pressed = false;
  let held = false;
  let landing: ReturnType<typeof setTimeout> | undefined;

  function commit() {
    if (!active) return;
    text = body;
    active = undefined;
  }

  function leaveSource() {
    held = false;
    commit();
    automatic(document.visibilityState === 'visible');
  }

  // An action that waits for a save first lets a block that was just left join the document.
  function flush() {
    if (held) leaveSource();
  }

  // Any defocus of the block that is edited leaves it: the block joins the document and a version is written.
  function defocus(event: FocusEvent) {
    // Moving the editor to a different index while restoring its caret also blurs the old textarea.
    if (event.target !== sourceField || !active || caret || composing) return;
    leaveOrHold();
  }

  // The field of a text file is left the same way, with nothing to tell by what lost the focus.
  function leaveOrHold() {
    if (pressed) held = true;
    else leaveSource();
  }

  function confirmLeave(event: BeforeUnloadEvent) {
    event.preventDefault();
    event.returnValue = '';
  }

  $effect(() => {
    if (!stranded) return;
    window.addEventListener('beforeunload', confirmLeave);
    return () => window.removeEventListener('beforeunload', confirmLeave);
  });

  // The name of a file belongs to the file as a whole, so it changes without a version of what the file holds. The
  // block that is being edited joins the file first, and a save that is running ends first.
  async function renameAsFile(value: string): Promise<string | undefined> {
    flush();
    await settle();
    if (!record || !alive || writing || conflict || historical) return t('saveError');
    try {
      await renameFile(record.id, value);
    } catch (reason) {
      return reason instanceof ArtifactError && reason.detail ? reason.detail : t('renameError');
    }
    if (!alive) return;
    const named = {...record, title: value};
    record = original = named;
    title = value;
    // A file of Markdown that is renamed to other text is its Markdown as text from then on.
    if (!isMarkdown(value, file?.mediaType)) draft = text;
    onTitle(value);
    onChange(true);
  }

  // The name is changed from the tools column, and is stored as the field shows it, with its extension. Renaming is
  // a save like any other: it waits for a save that is running, and writes the name with what the document holds as
  // a version of its own. A name that was cleared closes the field without a save, and so does one that only drops or
  // adds the extension: the document is shown with the extension either way.
  async function rename(value: string): Promise<string | undefined> {
    if (file) return renameAsFile(value);
    if (!documentStem(value).trim() || documentStem(value) === documentStem(title)) return;
    flush();
    await settle();
    if (!alive || writing || conflict || historical) return t('saveError');
    title = value;
    if (await persist() && !dirty) return;
    return t('saveError');
  }

  // Closing right after editing meets the save that leaving the editor started. It ends first, so a document that
  // saved closes at once instead of asking.
  export async function requestClose() {
    flush();
    await settle();
    if (!alive || writing || composing) return;
    if (dirty && !historical) closing = true;
    else onClose();
  }

  // A panel may be waiting on other documents while this one receives more input.
  export function readyToLeave() {
    return alive && !dirty && !writing && !composing && !conflict && error !== 'saveError' && error !== 'restoreError';
  }

  // A new preview must not evict a pending or failed draft. The user can still retry or discard it.
  export async function canReplace(): Promise<boolean> {
    flush();
    await settle();
    if (!alive || writing || composing || conflict || error === 'saveError' || error === 'restoreError') return false;
    if (dirty && !historical && !await persist()) return false;
    return readyToLeave();
  }

  // A card can name another exact save of an already open document. Its old head may no longer be current.
  export async function openRevision(next?: string): Promise<boolean> {
    if (file || !alive) return false;
    if (!next) {
      if (historical || (loading && (revisionId || record))) return openLatest();
      return true;
    }
    if (!await selectVersion(next, true)) return false;
    showVersions = true;
    onToolsChange(true);
    return true;
  }

  async function selectVersion(next: string, refreshHead = false): Promise<boolean> {
    if (!targetId) return false;
    flush();
    await settle();
    if (!alive || writing) return false;
    if (conflict || composing || (dirty && !historical && (error === 'saveError' || !await persist() || dirty))) return false;
    commit();
    const generation = ++requestGeneration;
    loading = true;
    try {
      const [value, latest] = await Promise.all([store.load(kept, next), refreshHead ? store.load(kept) : original]);
      if (!alive || generation !== requestGeneration) return false;
      if (refreshHead && latest && latest.title !== original?.title) onTitle(latest.title);
      original = latest;
      record = value;
      title = value.title;
      text = value.text;
      // A plain text file that is only read stands as the version that was chosen says.
      if (file && !isMarkdown(value.title, file.mediaType)) draft = value.text;
      version = next === latest?.revisionId ? undefined : next;
      error = undefined;
      return true;
    } catch {
      if (alive && generation === requestGeneration) error = 'loadError';
      return false;
    } finally {
      if (alive && generation === requestGeneration) loading = false;
    }
  }

  async function openLatest() {
    if (!targetId || writing || composing) return false;
    const generation = ++requestGeneration;
    loading = true;
    try {
      const latest = await store.load(kept);
      if (!alive || generation !== requestGeneration) return false;
      if (!file && title !== latest.title) onTitle(latest.title);
      apply(latest);
      return true;
    } catch {
      if (alive && generation === requestGeneration) error = 'loadError';
      return false;
    } finally {
      if (alive && generation === requestGeneration) loading = false;
    }
  }

  // The version history stays open after a choice. On a phone the sheet closes instead, so the chosen version shows.
  function chooseVersion(next: string, after?: () => void) {
    if (!file || next !== original?.revisionId) {
      void selectVersion(next, !file).then(shown => { if (shown) after?.(); });
    } else if (historical) {
      void openLatest();
    } else {
      after?.();
    }
  }

  async function toggleVersions() {
    if (showVersions || file || historical) {
      showVersions = !showVersions;
      return;
    }
    flush();
    await settle();
    if (!alive || conflict || composing || writing || error === 'saveError') return;
    if (dirty && (!await persist() || dirty)) return;
    if (alive) showVersions = true;
  }

  // A chat that carries the artifact opens at the message that carries it last. What is written is saved first, as
  // before any other action of the tools, and the page stays where it is where that save did not go through.
  async function openUse(use: ArtifactUse, tools: {compact: boolean; close: () => void}, element: HTMLButtonElement) {
    const hash = chatMessageHash(use);
    if (!hash || composing) return;
    flush();
    // A block that still holds the focus, as in a browser that gives none to a clicked button, is left as by a defocus.
    if (active) {
      commit();
      automatic(true);
    }
    await settle();
    if (alive && dirty && !historical && !conflict && error !== 'saveError') await persist();
    await settle();
    if (!alive || (dirty && !historical)) return;
    // On a phone the tools are a sheet over the page, which goes first.
    if (tools.compact) tools.close();
    // The artifact itself may be a sheet over its conversation, which goes as well.
    if (element.closest('dialog.artifact-panel-mobile')) onClose();
    location.hash = hash;
  }

  async function restore() {
    if (!targetId || !version || !original || writing || loading) return;
    writing = true;
    try {
      if (!file && (restoreRequest?.base !== original.revisionId || restoreRequest.revision !== version)) {
        restoreRequest = {base: original.revisionId, revision: version, operationId: crypto.randomUUID()};
      }
      const saved = file ? await fileText.restore(original, version)
        : await documentText.restore(original, version, restoreRequest!.operationId);
      if (alive) {
        const renamed = !file && saved.title !== original.title;
        apply(saved);
        if (renamed) onTitle(saved.title);
        onChange(renamed);
      }
    } catch {
      if (alive) error = 'restoreError';
    } finally {
      writing = false;
    }
  }

  async function ask(instruction: string) {
    flush();
    await settle();
    if (!alive || file || conflict || composing || error === 'saveError') return;
    if (dirty && !await persist()) return;
    if (targetId && original && !dirty) onEdit({kind:'document', id:targetId, revisionId:original.revisionId, instruction});
  }

  function download() {
    const link = document.createElement('a');
    // What the page holds is saved under the name the library shows.
    // A text file is written with its encoding, byte order mark and line ends; a document keeps those of the page.
    const content = file ? fileBytes(record, body) : body;
    link.href = URL.createObjectURL(new Blob([content], {type: plain ? 'text/plain;charset=utf-8' : 'text/markdown;charset=utf-8'}));
    link.download = (file ? title : documentName(title.trim() || untitled)).replace(/[\\/]/g, '-');
    link.click();
    setTimeout(() => URL.revokeObjectURL(link.href), 60_000);
  }

  // A link names the saved document. One that was never saved is saved first, and unsaved edits go with it.
  async function linkTarget(): Promise<ArtifactTarget | undefined> {
    flush();
    await settle();
    if (!alive || writing || conflict || composing || (!file && error === 'saveError')) return;
    if (!record || dirty) {
      if (historical || !await persist() || dirty) return;
    }
    // A file is linked by the version that is current, as a conversation reads the version that a link names.
    return targetId
      ? file ? {kind: 'file', id: original?.revisionId ?? targetId, title: original?.title}
        : {kind: 'document', id: targetId, title: original?.title}
      : undefined;
  }

  // The time of the last save, as the tools column shows it.
  let savedAt = $derived(record?.updatedAt ?? record?.savedAt);

  // An editor is as tall as what is written in it, so the page scrolls and the editor never does.
  function size(field: HTMLTextAreaElement) {
    field.style.height = '0px';
    field.style.height = field.scrollHeight + 'px';
  }

  $effect(() => {
    const field = sourceField;
    if (!field || plain) return;
    size(field);
    const observer = new ResizeObserver(() => size(field));
    observer.observe(field);
    return () => observer.disconnect();
  });

  $effect(() => {
    void draft;
    if (plain) return;
    if (sourceField) size(sourceField);
  });

  $effect(() => {
    if (draft) typed = true;
  });

  // The kinds of block that take more writing at their end. A click below any other block starts a new one.
  const continuous = new Set(['paragraph', 'heading', 'list']);

  // A block shows its source from the click on. The caret goes where the block was clicked. A block that is not
  // named is a new one at the end of the document.
  function start(chosen: MarkdownBlock | undefined, where: number | BlockAim, top?: number) {
    // The block that is left may not be what it was opened as, so it moves the blocks that follow it.
    const moved = chosen && active && chosen.start >= active.end ? body.length - text.length : 0;
    flush();
    // The block that is left for another one is left as by any defocus: it joins the document and writes a version.
    const focused = document.activeElement === sourceField;
    commit();
    if (focused) automatic(document.visibilityState === 'visible');
    const index = chosen ? rendered.findIndex(entry => entry.start === chosen.start + moved) : rendered.length;
    if (index < 0) return;
    const block = rendered[index];
    opened = rendered;
    active = block
      ? {index, start: block.start, end: block.end, trailing: block.trailing}
      : {index, start: text.length, end: text.length, trailing: ''};
    draft = block ? block.raw.slice(0, block.raw.length - block.trailing.length) : '';
    caret = {offset: typeof where === 'number' ? where : caretOf(block, where), top};
  }

  function blockElement(target: Node | null): HTMLElement | undefined {
    for (let node = target; node?.parentElement; node = node.parentElement) {
      if (node.parentElement === bodyField) return node as HTMLElement;
    }
    return undefined;
  }

  // What was clicked inside a block: an item of a list, a row of a table, or a child of a quotation.
  function aim(target: HTMLElement): BlockAim {
    const item = target.closest('li');
    if (item) {
      const path: number[] = [];
      let node: Element | null = item;
      while (node?.parentElement && /^(UL|OL)$/.test(node.parentElement.tagName)) {
        const list: Element = node.parentElement;
        path.unshift([...list.children].indexOf(node));
        node = list.parentElement?.tagName === 'LI' ? list.parentElement : null;
      }
      return {item: path};
    }
    const row = target.closest('tr');
    // A table in Markdown counts its row of alignments after its header.
    if (row?.parentElement) return {row: row.sectionRowIndex + (row.parentElement.tagName === 'TBODY' ? 2 : 0)};
    const quote = target.closest('blockquote');
    if (quote) {
      for (let node = target; node.parentElement; node = node.parentElement) {
        if (node.parentElement === quote) return {inner: [...quote.children].indexOf(node)};
      }
    }
    return {};
  }

  // A link that leaves the app opens a new tab, because a phone has no way back into it.
  function follow(event: Event, link: Element) {
    const href = link.getAttribute('href') ?? '';
    if (!href || href.startsWith('#')) return;
    event.preventDefault();
    window.open(href, '_blank', 'noopener,noreferrer');
  }

  // A pointer that lands beside the block being edited keeps that block focused, so that a click there goes on
  // writing in it. A pointer that lands on another block moves the focus out as usual.
  function holdBody(event: MouseEvent) {
    if (active && event.target !== sourceField && !blockElement(event.target as Node | null)) event.preventDefault();
  }

  // A click opens the block it lands on. A link is followed, and text that is being selected is read.
  function clickBody(event: MouseEvent) {
    const target = event.target as HTMLElement;
    const link = target.closest('a[href]');
    if (link) {
      follow(event, link);
      return;
    }
    if (historical || loading || composing || !bodyField || target === sourceField) return;
    if (String(window.getSelection?.() ?? '')) return;
    const child = blockElement(target);
    if (child) {
      const index = [...bodyField.children].indexOf(child);
      // The line that was clicked stays under the pointer once it shows its source.
      start(blocks[index], aim(target), (target.closest('li') ?? child).getBoundingClientRect().top);
      return;
    }
    // A click beside the blocks goes to the one it is nearest to. From below a block it continues that block at its
    // end, unless that block is complete: then the document grows by one.
    const children = [...bodyField.children];
    const last = children.length - 1;
    let above = -1;
    children.forEach((node, at) => { if (node.getBoundingClientRect().top <= event.clientY) above = at; });
    if (above < 0) start(blocks[0], 0);
    else if (active?.index === above) {
      sourceField?.focus();
      sourceField?.setSelectionRange(draft.length, draft.length);
    } else if (!continuous.has(blocks[above].token.type)) start(above < last ? blocks[above + 1] : undefined, 0);
    else start(blocks[above], blocks[above].raw.length - blocks[above].trailing.length);
  }

  // The document can be reached by keyboard: Enter opens its first block.
  function keyBody(event: KeyboardEvent) {
    if (!file && !historical && (event.ctrlKey || event.metaKey) && !event.altKey && event.key.toLowerCase() === 's') {
      event.preventDefault();
      if (!event.isComposing && !event.repeat) void explicitSave();
      return;
    }
    if (event.target !== bodyField || historical || loading || active) return;
    if (event.key !== 'Enter' && event.key !== ' ') return;
    event.preventDefault();
    // The caret goes where the writing in the first block begins.
    if (blocks.length) start(blocks[0], {});
  }

  // A document without content opens with an empty block to write in.
  $effect(() => {
    if (plain || loading || historical || active || body.trim()) return;
    opened = [];
    active = {index: 0, start: 0, end: 0, trailing: ''};
    draft = '';
  });

  // How far the line of an offset is below the top of its editor. The editor shows the lines before that line for a
  // moment. They end with the line break of the caret's line, and an editor is never shorter than one line.
  function lineTop(field: HTMLTextAreaElement, offset: number): number {
    const value = field.value;
    const line = parseFloat(getComputedStyle(field).lineHeight);
    field.value = value.slice(0, value.lastIndexOf('\n', offset - 1) + 1);
    field.style.minHeight = '0px';
    size(field);
    const lines = Math.round(field.scrollHeight / line);
    field.value = value;
    field.style.minHeight = '';
    size(field);
    return Math.max(0, lines - 1) * line;
  }

  function frame(element: HTMLElement): {node: Element; top: number; bottom: number} {
    for (let node = element.parentElement; node; node = node.parentElement) {
      if (!/auto|scroll/.test(getComputedStyle(node).overflowY) || node.scrollHeight <= node.clientHeight) continue;
      const box = node.getBoundingClientRect();
      return {node, top: box.top, bottom: box.bottom};
    }
    return {node: document.scrollingElement ?? document.documentElement, top: 0, bottom: window.innerHeight};
  }

  // The line that was clicked stays where it was on the screen. A caret that arrives another way is brought into view.
  function place(field: HTMLTextAreaElement, offset: number, clicked?: number) {
    const view = frame(field);
    const kept = view.node.scrollTop;
    const top = field.getBoundingClientRect().top + lineTop(field, offset);
    // Showing the lines before the caret moved it to the end of the text.
    field.setSelectionRange(offset, offset);
    view.node.scrollTop = kept;
    const wanted = clicked === undefined
      ? Math.min(Math.max(top, view.top + 24), view.bottom - 80)
      : Math.min(Math.max(clicked, view.top + 8), view.bottom - 80);
    view.node.scrollTop = kept + top - wanted;
  }

  $effect(() => {
    const field = sourceField;
    const task = caret;
    if (!field || !task) return;
    caret = undefined;
    field.focus();
    field.setSelectionRange(task.offset, task.offset);
    place(field, task.offset, task.top);
  });
</script>

<ArtifactColumns open={toolsOpen} onOpenChange={onToolsChange} sheet={sheet} onSheetChange={onSheetChange} onLayout={onLayout}
  label={t('documentTools')}>
  {#snippet content()}
    <div class="document-shell" aria-busy={loading}>
      {#if closing}
        <div class="artifact-alert" role="status">
          <p>{t('discardPrompt')}</p>
          <div class="artifact-actions">
            <button type="button" class="artifact-btn quiet" onclick={() => closing = false}>{t('cancel')}</button>
            <button type="button" class="artifact-btn" onclick={onClose}>{t('discard')}</button>
            <button type="button" class="artifact-btn primary" disabled={writing || conflict}
              onclick={async () => { if (await explicitSave() && !dirty) onClose(); }}>{t('save')}</button>
          </div>
        </div>
      {/if}
      {#if conflict}
        <div class="artifact-alert" role="alert">
          <p>{t('conflict')}</p>
          <button type="button" class="artifact-btn" onclick={openLatest}>{t('reloadLatest')}</button>
        </div>
      {/if}
      {#if error}
        <div class="artifact-alert" role="alert">
          <p>{t(error)}</p>
          {#if error === 'saveError'}<button type="button" class="artifact-btn" onclick={() => void persist()}>{t('retry')}</button>{/if}
        </div>
      {/if}
      {#if historical}
        <div class="artifact-alert">
          <p>{t('oldVersion')}{#if !file} {t('restoreHint')}{/if}</p>
          <div class="artifact-actions">
            <button type="button" class="artifact-btn" disabled={loading || writing} onclick={openLatest}>{t('openCurrent')}</button>
            <button type="button" class="artifact-btn primary" disabled={loading || writing} onclick={restore}>
              {t(writing ? 'restoring' : 'restore')}
            </button>
          </div>
        </div>
      {/if}
      {#if plain}
        <!-- A text file that is not Markdown is its own text, in one field. A version that is only read stands as it
             was saved. -->
        {#if historical}
          <pre class="file-text">{text}</pre>
        {:else if record}
          {#await codeEditor() then {default: Editor}}
            <Editor name={title} value={draft} language={$language} label={t('fileContent')}
              onchange={written => draft = written} onleave={leaveOrHold} onsave={() => void persist()} />
          {:catch}
            <p class="artifact-note" role="status">{t('loadError')}</p>
          {/await}
        {:else if !error}
          <p class="artifact-note" role="status">{t('loading')}</p>
        {/if}
      {:else}
      {#snippet editor()}
        <textarea class="doc-source" bind:this={sourceField} bind:value={draft} onfocusout={defocus} oninput={input}
          oncompositionstart={() => { if (!file) composing = true; }} oncompositionend={finishComposition}
          maxlength="1000000" spellcheck="true" aria-label={t('markdown')} placeholder={record || typed ? undefined : t('bodyPlaceholder')}></textarea>
      {/snippet}
      <!-- svelte-ignore a11y_no_noninteractive_tabindex (The document is reached with Tab.) -->
      <!-- svelte-ignore a11y_no_noninteractive_element_interactions (Enter opens it for writing. Its blocks are content, not controls.) -->
      <div class="document-body" bind:this={bodyField} role="region" aria-label={t('body')}
        aria-describedby={active || historical ? undefined : instance + '-hint'}
        tabindex={active || historical ? -1 : 0}
        onmousedown={holdBody} onclick={clickBody} onkeydown={keyBody}>
        {#each blocks as block, index (index)}
          {#if active && active.index === index}{@render editor()}{:else}<div class="doc-block">{@html block.html}</div>{/if}
        {/each}
        {#if active && active.index >= blocks.length}{@render editor()}{/if}
      </div>
      <p class="visually-hidden" id={instance + '-hint'}>{t('bodyHint')}</p>
      {/if}
      <div class="artifact-actions status">
        <small class="artifact-note" aria-live="polite">
          {#if !historical}
            {#if writing}{t('saving')}
            {:else if dirty}{t('unsaved')}
            {:else if !file && record}{t('saved')}{#if savedAt} <TimeText value={savedAt} locale={$language} />{/if}
            {/if}
          {/if}
        </small>
        {#if !historical && (dirty || !file && record)}
          <button type="button" class="artifact-btn quiet artifact-end" onclick={() => void explicitSave()}
            disabled={loading || conflict || composing || Boolean(file && writing)}>{t(dirty || writing ? 'save' : 'endVersion')}</button>
        {/if}
      </div>
      {#if !file && !historical && (record || dirty)}
        <ArtifactAsk onAsk={ask} disabled={conflict || loading} />
      {/if}
    </div>
  {/snippet}
  {#snippet tools(close)}
    {#if savedAt}
      <p class="tools-saved">{t('lastSaved')} <TimeText value={savedAt} locale={$language} /></p>
    {/if}
    {#if record?.bytes ?? file?.bytes}
      <p class="artifact-note tool-note">{t('fileSize', {size: fileSizeText(record?.bytes ?? file?.bytes ?? 0, $language)})}</p>
    {/if}
    <!-- The document holds its text alone, so its name is changed here. -->
    <ArtifactRename name={() => (file ? title : documentName(title)) || untitled} label={t('rename')} fieldLabel={t('name')}
      maxlength={file ? 240 : 200} keepExtension disabled={historical || conflict || loading} apply={rename} />
    <button type="button" class="tool-row" disabled={!body} onclick={download}>
      <Icon name="download" />{t('download')}
    </button>
    <ArtifactLink target={linkTarget} />
    {#if record}
      <button type="button" class="tool-row tool-expander" aria-expanded={showVersions} onclick={toggleVersions}>
        <Icon name="tasks" /><span>{t('versions')}</span><Icon name="chevron" />
      </button>
      {#if showVersions && original && (!close.compact || sheet)}
        <ArtifactHistory where={kept} current={original.revisionId} selected={record} disabled={loading || writing || conflict}
          onselect={next => chooseVersion(next, close.compact ? close.close : undefined)} />
      {/if}
      {#if targetId}
        <ArtifactUses kind={file ? 'file' : 'document'} id={targetId} active={close.compact ? sheet : toolsOpen}
          onopen={(use, element) => void openUse(use, close, element)} />
      {/if}
    {/if}
  {/snippet}
</ArtifactColumns>

<style>
  /* The document, and then its state. A short document reaches the bottom of the pane. */
  .document-shell{display:flex;flex-direction:column;height:100%;min-width:0;gap:10px}
  .document-body{
    flex:1 0 auto;min-width:0;color:var(--agent-text);font-size:15px;line-height:1.65;overflow-wrap:anywhere;cursor:text;
  }
  .document-body:focus-visible{outline:2px solid var(--agent-border);outline-offset:6px;border-radius:4px}
  /* The blocks follow one another like the paragraphs of a page. Every block is one element of the page, whatever
     it renders, so the block that is clicked is found at its place. */
  .document-body > :global(*){margin:0}
  .document-body > :global(:not(:first-child)){margin-top:.7em}
  .document-body > :global(:has(> :is(h1,h2,h3,h4,h5,h6)):not(:first-child)){margin-top:1.6em}
  .document-body > :global(:has(> :is(h1,h2,h3)) + *){margin-top:.4em}
  .doc-block{min-width:0}
  .doc-block > :global(*){margin:0}
  .doc-block > :global(* + *){margin-top:.7em}
  .document-body :global(h1){font-size:1.45em;line-height:1.25;font-weight:700;letter-spacing:-.012em}
  .document-body :global(h2){font-size:1.25em;line-height:1.28;font-weight:680}
  .document-body :global(h3){font-size:1.1em;line-height:1.3;font-weight:650}
  .document-body :global(:is(h4,h5,h6)){font-weight:650}
  .document-body :global(:is(ul,ol)){padding-inline-start:1.6em}
  .document-body :global(li > :is(ul,ol)){margin-top:.15em}
  .document-body :global(li > p){margin:.35em 0}
  .document-body :global(li::marker){color:var(--agent-text-muted)}
  .document-body :global(blockquote){padding-inline-start:1em;border-inline-start:3px solid var(--agent-border);color:var(--agent-text-muted)}
  .document-body :global(blockquote > :first-child){margin-top:0}
  .document-body :global(blockquote > :last-child){margin-bottom:0}
  .document-body :global(a){color:inherit;text-decoration:underline;text-underline-offset:.15em}
  .document-body :global(code){
    font:.9em/1.5 ui-monospace,SFMono-Regular,Menlo,monospace;padding:.12em .35em;border-radius:4px;
    background:color-mix(in srgb,var(--agent-text) 8%,transparent);
  }
  .document-body :global(pre){
    max-width:100%;overflow:auto;padding:.7em .9em;border:1px solid var(--agent-border);border-radius:9px;
    background:var(--agent-surface);line-height:1.5;
  }
  .document-body :global(pre code){padding:0;background:none;font-size:.88em}
  .document-body :global(table){display:block;max-width:100%;overflow:auto;border-collapse:collapse;font-size:.95em}
  .document-body :global(:is(th,td)){border:1px solid var(--agent-border);padding:.4em .75em;text-align:start}
  .document-body :global(th){background:var(--agent-subtle);font-weight:650}
  .document-body :global(hr){border:0;border-top:1px solid var(--agent-border)}
  /* The source of the block that is being edited. It grows with what is written in it. */
  .doc-source{
    display:block;width:100%;min-height:1.65em;margin:0;padding:0;border:0;background:none;color:var(--agent-text);
    font:inherit;font-size:inherit;line-height:inherit;resize:none;overflow:hidden;outline:none;
  }
  .doc-source::placeholder{color:var(--agent-text-muted)}
  .file-text{margin:0;padding:12px;max-height:min(70vh,640px);overflow:auto;border:1px solid var(--agent-border);border-radius:9px;
    background:var(--agent-surface);font:14px/1.56 ui-monospace,SFMono-Regular,Menlo,monospace;white-space:pre-wrap;overflow-wrap:anywhere}
  .tool-note{padding:2px 8px;font-size:12px;white-space:nowrap}
  .status .artifact-note{padding:0;min-height:19px}
  .tools-saved{margin:0;padding:2px 8px 6px;font-size:12px;color:var(--agent-text-muted);white-space:nowrap}
  .visually-hidden{position:absolute;clip-path:inset(50%);height:1px;width:1px;overflow:hidden;white-space:nowrap}
</style>
