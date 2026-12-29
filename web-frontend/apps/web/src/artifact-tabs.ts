import type {ArtifactTarget} from './artifact-api.ts';

// Browser-local record of open artifact tabs per Chat thread, Ambient assistant, or the artifact library.
// The module is pure: callers inject storage, and passing desktop = false makes every read and write a no-op so
// phone-width sessions never touch the record.
export const artifactTabsKey = 'fairy:artifact-tabs:v1';

export type ArtifactTabStorage = Pick<Storage, 'getItem' | 'setItem'>;

export interface ArtifactTabsRecord {
  tabs: ArtifactTarget[];
  active: number;
  // The one tab a single click opened for now. Another single click replaces it; opening a tab for keeps (a double
  // click) clears this. Absent when every tab stays until it is closed.
  preview?: number;
}

export function emptyArtifactTabs(): ArtifactTabsRecord {
  return {tabs: [], active: 0};
}

// A file is one item however many versions it has: once its resource is known, that is what its tab is keyed by.
export function artifactTabKey(target: ArtifactTarget) {
  if (target.kind === 'email_draft') return 'email_draft:' + target.accountId + ':' + target.draftId;
  if (target.kind === 'file' && target.resourceId) return 'file:resource:' + target.resourceId;
  return target.kind + ':' + target.id;
}

export function sameArtifactTarget(one: ArtifactTarget, two: ArtifactTarget) {
  // A tab of a file that was kept before its resource was known is the tab of that file.
  return artifactTabKey(one) === artifactTabKey(two) ||
    one.kind === 'file' && two.kind === 'file' && one.id === two.id && Boolean(one.resourceId) !== Boolean(two.resourceId);
}

// A document keeps one editor, but an explicit open replaces its requested save point (or returns to latest).
function known(open: ArtifactTarget, target: ArtifactTarget): ArtifactTarget {
  if (open.kind === 'document' && target.kind === 'document' && open.revisionId !== target.revisionId) return target;
  if (open.kind !== 'file') return target.title && !open.title ? {...open, title: target.title} : open;
  const resourceId = target.kind === 'file' ? target.resourceId ?? open.resourceId : open.resourceId;
  const title = open.title ?? target.title;
  return resourceId === open.resourceId && title === open.title ? open
    : {...open, ...(resourceId ? {resourceId} : {}), ...(title ? {title} : {})};
}

function reopened(record: ArtifactTabsRecord, target: ArtifactTarget, index: number) {
  const open = known(record.tabs[index], target);
  return open === record.tabs[index] ? record.tabs
    : record.tabs.map((item, position) => position === index ? open : item);
}

export function addArtifactTab(record: ArtifactTabsRecord, target: ArtifactTarget): ArtifactTabsRecord {
  const index = record.tabs.findIndex(item => sameArtifactTarget(item, target));
  if (index >= 0) {
    const tabs = reopened(record, target, index);
    // Choosing a tab to open for keeps takes it out of the one place another single click replaces.
    return withPreview({tabs, active: index}, record.preview === index ? undefined : record.preview);
  }
  return {...record, tabs: [...record.tabs, target], active: record.tabs.length};
}

// A single click opens the artifact in the one preview tab: the next single click replaces it instead of leaving it
// behind. A target that is already open is shown where it is, and keeps the place it has.
export function previewArtifactTab(record: ArtifactTabsRecord, target: ArtifactTarget): ArtifactTabsRecord {
  const index = record.tabs.findIndex(item => sameArtifactTarget(item, target));
  if (index >= 0) {
    const tabs = target.kind === 'document' ? reopened(record, target, index) : record.tabs;
    return {...record, tabs, active: index};
  }
  const preview = record.preview !== undefined && record.preview >= 0 && record.preview < record.tabs.length
    ? record.preview : record.tabs.length;
  if (preview < record.tabs.length) {
    const tabs = record.tabs.map((item, position) => position === preview ? target : item);
    return {...record, tabs, active: preview};
  }
  return {...record, tabs: [...record.tabs, target], active: preview, preview};
}

// Only a document disappearing from the panel needs to finish saving before another preview can take its place.
export function replacedDocument(preview: ArtifactTarget | undefined, next: ArtifactTarget[]) {
  if (preview?.kind === 'document' && !next.some(item => sameArtifactTarget(item, preview))) return preview;
}

function withPreview(record: ArtifactTabsRecord, preview: number | undefined): ArtifactTabsRecord {
  const next: ArtifactTabsRecord = {tabs: record.tabs, active: record.active};
  if (preview !== undefined) next.preview = preview;
  return next;
}

export function activateArtifactTab(record: ArtifactTabsRecord, index: number): ArtifactTabsRecord {
  return index >= 0 && index < record.tabs.length ? {...record, active: index} : record;
}

export function closeArtifactTab(record: ArtifactTabsRecord, index: number): ArtifactTabsRecord {
  if (index < 0 || index >= record.tabs.length) return record;
  const tabs = record.tabs.filter((_, position) => position !== index);
  if (!tabs.length) return emptyArtifactTabs();
  let active = record.active;
  if (index < active) active--;
  else if (index === active) active = Math.max(0, index - 1);
  const preview = record.preview === undefined || record.preview === index ? undefined
    : record.preview > index ? record.preview - 1 : record.preview;
  return withPreview({tabs, active: Math.min(active, tabs.length - 1)}, preview);
}

// A phone-width session keeps a single open target in memory; returning to desktop merges it into the frozen record.
export function mergeArtifactTab(record: ArtifactTabsRecord, target: ArtifactTarget | undefined): ArtifactTabsRecord {
  return target ? addArtifactTab(record, target) : record;
}

export function readArtifactTabs(storage: ArtifactTabStorage | undefined, scopeKey: string,
  desktop = true): ArtifactTabsRecord {
  if (!desktop || !storage || !scopeKey) return emptyArtifactTabs();
  let stored: unknown;
  try {
    stored = JSON.parse(storage.getItem(artifactTabsKey) ?? '');
  } catch {
    return emptyArtifactTabs();
  }
  if (!stored || typeof stored !== 'object' || Array.isArray(stored)) return emptyArtifactTabs();
  const value = (stored as Record<string, unknown>)[scopeKey];
  if (!value || typeof value !== 'object' || Array.isArray(value)) return emptyArtifactTabs();
  const record = value as {tabs?: unknown; active?: unknown; preview?: unknown};
  const tabs = Array.isArray(record.tabs) ? record.tabs.map(parseArtifactTab).filter((tab): tab is ArtifactTarget => Boolean(tab)) : [];
  if (!tabs.length) return emptyArtifactTabs();
  const active = typeof record.active === 'number' && Number.isInteger(record.active) && record.active >= 0 && record.active < tabs.length
    ? record.active : 0;
  const preview = typeof record.preview === 'number' && Number.isInteger(record.preview) && record.preview >= 0 && record.preview < tabs.length
    ? record.preview : undefined;
  return withPreview({tabs, active}, preview);
}

export function writeArtifactTabs(storage: ArtifactTabStorage | undefined, scopeKey: string,
  record: ArtifactTabsRecord, desktop = true) {
  if (!desktop || !storage || !scopeKey) return;
  let all: Record<string, unknown> = {};
  try {
    const stored = JSON.parse(storage.getItem(artifactTabsKey) ?? '{}');
    if (stored && typeof stored === 'object' && !Array.isArray(stored)) all = stored as Record<string, unknown>;
  } catch {
    // A corrupted record is replaced by this write.
  }
  if (record.tabs.length) all[scopeKey] = {tabs: record.tabs, active: record.active, ...(record.preview === undefined ? {} : {preview: record.preview})};
  else delete all[scopeKey];
  try {
    storage.setItem(artifactTabsKey, JSON.stringify(all));
  } catch {
    // Storage can be full or blocked; the open tabs still work for this session.
  }
}

function parseArtifactTab(value: unknown): ArtifactTarget | undefined {
  if (!value || typeof value !== 'object') return;
  const record = value as Record<string, unknown>;
  const title = typeof record.title === 'string' && record.title.length > 0 && record.title.length <= 300
    ? record.title : undefined;
  if (record.kind === 'document' || record.kind === 'file') {
    if (typeof record.id !== 'string' || !record.id || record.id.length > 160) return;
    const revisionId = typeof record.revisionId === 'string' && record.revisionId.length <= 160 ? record.revisionId : undefined;
    const resourceId = record.kind === 'file' && typeof record.resourceId === 'string' && record.resourceId.length <= 160
      ? record.resourceId : undefined;
    return {kind: record.kind, id: record.id, ...(revisionId ? {revisionId} : {}), ...(resourceId ? {resourceId} : {}), ...(title ? {title} : {})};
  }
  if (record.kind === 'email_draft' &&
      typeof record.accountId === 'string' && /^[a-f0-9-]{36}$/i.test(record.accountId) &&
      typeof record.draftId === 'string' && record.draftId.length > 0 && record.draftId.length <= 1024) {
    return {kind: 'email_draft', accountId: record.accountId, draftId: record.draftId, ...(title ? {title} : {})};
  }
}
