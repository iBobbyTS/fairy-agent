import {encodeDraftId} from './artifact-links.ts';
import {declaredPreviewKind, maxTextBytes, type PreviewKind} from './text-files.ts';

// A file is named by a version of it, and is the file it stays as through its versions by its resource.
export type ArtifactTarget =
  | {kind: 'document'; id: string; revisionId?: string; title?: string}
  | {kind: 'file'; id: string; revisionId?: string; resourceId?: string; title?: string}
  | {kind: 'email_draft'; accountId: string; draftId: string; title?: string};

export type ArtifactEdit = ArtifactTarget & {instruction: string};

type ArtifactLabel = {
  id: string; title: string; updatedAt?: string | number; at?: number; excerpt?: string;
  projectId?: string; projectIds?: string[]; threadId?: string;
  source?: {assistantId?: string; assistantName?: string; projectId?: string; threadId?: string};
};

export type ArtifactListItem = ArtifactLabel & (
  | {kind: 'document'; revisionId: string}
  | {kind: 'file'; revisionId: string; resourceId: string; mediaType?: string; bytes?: number; downloadUrl?: string; previewUrl?: string;
      filename?: string; previewKind: PreviewKind}
  | {kind: 'email_draft'; accountId: string; draftId: string}
);

export type ArtifactDocument = ArtifactLabel & {
  kind: 'document'; revisionId: string; versionId: string; markdown: string; changed?: boolean;
  concurrentHuman?: true; replayed?: true;
};
export type DocumentSave = {editSessionId: string; operationId: string; saveKind: 'auto' | 'explicit'};
export type ArtifactFileRecord = ArtifactLabel & {
  kind: 'file'; revisionId: string; resourceId: string; mediaType?: string; bytes?: number; downloadUrl: string;
  previewUrl?: string;
  // The name the file was uploaded under, where the name of the library is its renamed title.
  filename?: string;
  previewKind: PreviewKind;
};
type FileVersion = {
  resourceId: string; revisionId: string; previewKind: PreviewKind; name: string;
  createdBy?: ArtifactMaker; versionAt?: number;
};
// Who made a version: the user in the app, a Chat turn, or an Ambient run.
export type ArtifactMaker = 'user' | 'chat' | 'ambient';
export type ArtifactRecord = ArtifactDocument | ArtifactFileRecord
  | (ArtifactLabel & {kind: 'email_draft'; accountId: string; draftId: string});
export type ArtifactRevision = {
  revisionId: string; versionId: string; title: string; createdAt: string | number; createdBy?: ArtifactMaker;
  startedAt: string | number; saveCount: number; restoredFrom?: string | null;
};

export type DraftBody = {format: 'text' | 'html'; content: string};
export type DraftAttachment = {id: string; name: string; mediaType: string; bytes: number; inline?: boolean; contentId?: string; previewDataUrl?: string};
export type DraftEdit = Partial<Pick<MailDraft, 'to' | 'cc' | 'bcc' | 'subject' | 'body'>> & {
  version: string;
  addAttachments?: {name: string; mediaType: string; contentBase64: string}[];
  removeAttachmentIds?: string[];
};

export interface MailDraft {
  accountId: string;
  draftId: string;
  draftKey: string;
  provider: 'gmail' | 'outlook';
  from: string;
  to: string[];
  cc: string[];
  bcc: string[];
  subject: string;
  body: DraftBody;
  attachments: DraftAttachment[];
  version: string;
  threadId?: string;
  webLink?: string;
  canSend: boolean;
  canEdit?: boolean;
  bodyEditable?: boolean;
  isReply?: boolean;
}

export interface DraftSendStatus {
  status: 'accepted' | 'pending' | 'sent';
  id?: string;
  threadId?: string;
}

export class ArtifactError extends Error {
  readonly status: number;
  readonly detail?: string;
  constructor(status: number, detail?: string) {
    super('Artifact request returned ' + status + (detail ? ': ' + detail : ''));
    this.status = status;
    this.detail = detail;
  }
}

export function artifactTarget(value: unknown): ArtifactTarget | undefined {
  if (!value || typeof value !== 'object' || !('kind' in value)) return;
  const title = 'title' in value && typeof value.title === 'string' && value.title.length > 0 && value.title.length <= 300
    ? {title: value.title} : {};
  const kind = value.kind;
  if ((kind === 'document' || kind === 'file') && 'id' in value && typeof value.id === 'string' && value.id.length <= 160) {
    const revisionId = 'revisionId' in value && typeof value.revisionId === 'string' && value.revisionId.length <= 160
      ? value.revisionId : undefined;
    return {kind, id: value.id, ...(revisionId ? {revisionId} : {}), ...title};
  }
  if (kind === 'email_draft' && 'accountId' in value && 'draftId' in value &&
      typeof value.accountId === 'string' && /^[a-f0-9-]{36}$/i.test(value.accountId) &&
      typeof value.draftId === 'string' && value.draftId.length > 0 && value.draftId.length <= 1024) {
    return {kind: 'email_draft', accountId: value.accountId, draftId: value.draftId, ...title};
  }
}

// Browsers keep sending a request while its page closes only when it is small, and drop larger ones.
const keepaliveLimit = 60 * 1024;

async function request<T>(path: string, method = 'GET', body?: unknown, signal?: AbortSignal, keepalive = false): Promise<T> {
  const payload = body === undefined ? undefined : JSON.stringify(body);
  const deadline = AbortSignal.timeout(method === 'GET' ? 25_000 : 65_000);
  const response = await fetch(path, {
    method, credentials: 'same-origin', cache: 'no-store',
    signal: signal ? AbortSignal.any([deadline, signal]) : deadline,
    headers: {accept: 'application/json', ...(payload === undefined ? {} : {'content-type': 'application/json'})},
    ...(payload === undefined ? {} : {body: payload}),
    ...(keepalive && payload !== undefined && new Blob([payload]).size <= keepaliveLimit ? {keepalive: true} : {}),
  });
  return await checked<T>(response);
}

async function checked<T>(response: Response): Promise<T> {
  if (!response.ok) {
    // The service states its reason where it has one, as the name a file may not take.
    const reason = await response.json().catch(() => undefined) as {error?: unknown} | undefined;
    throw new ArtifactError(response.status, reason && typeof reason.error === 'string' ? reason.error : undefined);
  }
  return await response.json() as T;
}

const catalog = '/api/chat/artifacts';

const documentPath = (id: string, revisionId?: string) => catalog + '/' + encodeURIComponent(id) +
  (revisionId ? '?revisionId=' + encodeURIComponent(revisionId) : '');

export type ArtifactSearchType = 'exact_text' | 'semantic';
export type ArtifactListPage = {
  items: ArtifactListItem[]; nextOffset: number | null; search_type: ArtifactSearchType; incomplete?: boolean;
};

// A document is listed under a name that ends in the Markdown extension, which the title the library searches by
// does not always keep. A search by such a name leaves the extension out, and so finds the document either way.
// An empty query only browses the library, so it never asks the service to embed anything.
export async function listArtifacts(query = '', offset = 0, signal?: AbortSignal, searchType: ArtifactSearchType = 'exact_text') {
  const text = query.trim();
  const search = text.replace(/\.md$/i, '').trim() || text;
  const type = search && searchType === 'semantic' ? 'semantic' : 'exact_text';
  const page = await request<ArtifactListPage>(
    catalog + '?' + new URLSearchParams({q: search, offset: String(offset), search_type: type}),
    'GET', undefined, signal);
  if (page.search_type !== type) throw new ArtifactError(502, 'search_type_mismatch');
  for (const item of page.items) if (item.kind === 'file') validateFile(item);
  return page;
}

function validId(value: unknown): value is string {
  return typeof value === 'string' && value.trim().length > 0;
}

function validateFile(file: Pick<ArtifactFileRecord, 'resourceId' | 'revisionId' | 'previewKind'>) {
  if (!validId(file?.resourceId) || !validId(file.revisionId) || !declaredPreviewKind(file.previewKind)) {
    throw new ArtifactError(502, 'invalid_file_record');
  }
}

export async function loadArtifact(id: string, revisionId?: string) {
  const item = await request<ArtifactRecord>(documentPath(id, revisionId));
  if (item.kind === 'file') validateFile(item);
  return item;
}
export const loadDocument = (id: string, revisionId?: string) => request<ArtifactDocument>(documentPath(id, revisionId));
// Allow for the full PATCH envelope, including the three UUIDs and the longer save kind, before leaving the page.
const uuidLength = '0'.repeat(36);
export const leavesWithSave = (title: string, markdown: string) => new Blob([JSON.stringify({
  baseRevisionId: uuidLength, title, markdown, editSessionId: uuidLength, operationId: uuidLength, saveKind: 'explicit',
})]).size <= keepaliveLimit;
export const createDocument = (title: string, markdown: string, save: DocumentSave) =>
  request<ArtifactDocument>(catalog, 'POST', {title, markdown, ...save}, undefined, true);
export const saveDocument = (id: string, baseRevisionId: string, title: string, markdown: string, save: DocumentSave) =>
  request<ArtifactDocument>(documentPath(id), 'PATCH', {baseRevisionId, title, markdown, ...save}, undefined, true);
export const listRevisions = (id: string, versionId?: string) => request<{items: ArtifactRevision[]}>(
  documentPath(id) + '/revisions' + (versionId ? '?versionId=' + encodeURIComponent(versionId) : ''));

// A link may name only a revision. Resolve its resource before matching a tab.
export async function fileResourceId(id: string): Promise<string> {
  const meta = await request<FileVersion>(
    '/api/chat/resource-revisions/' + encodeURIComponent(id) + '/content?meta');
  validateFile(meta);
  if (meta.revisionId !== id) throw new ArtifactError(502, 'invalid_file_revision');
  return meta.resourceId;
}
export const renameFile = (resourceId: string, name: string) =>
  request<{name: string}>('/api/chat/resources/' + encodeURIComponent(resourceId), 'PATCH', {name});
export const restoreDocument = (id: string, baseRevisionId: string, revisionId: string, operationId: string) =>
  request<ArtifactDocument>(documentPath(id) + '/restore', 'POST', {baseRevisionId, revisionId, operationId});

// The bytes of a file, whole where it is no larger than the limit and otherwise its first part.
export async function readFileBytes(record: {bytes?: number; downloadUrl: string; previewUrl?: string}, limit = maxTextBytes) {
  const url = sameOriginFileUrl(record.previewUrl ?? record.downloadUrl);
  if (!url) throw new ArtifactError(404);
  const limited = (record.bytes ?? 0) > limit;
  const response = await fetch(url, {
    credentials: 'same-origin', cache: 'no-store', signal: AbortSignal.timeout(20_000),
    ...(limited ? {headers: {range: 'bytes=0-' + (limit - 1)}} : {}),
  });
  // A file that is read in part was cut where it was asked to be.
  if (!response.ok || (limited && response.status !== 206)) throw new ArtifactError(response.status);
  const bytes = new Uint8Array(await response.arrayBuffer());
  // A file with no stated size cannot be known to be over the limit before it is read: keep what the limit allows.
  if (bytes.length > limit) return {bytes: bytes.subarray(0, limit), truncated: true};
  return {bytes, truncated: limited};
}

// A chat that carries a file or a document, at the message of it that comes last in that chat.
export type ArtifactUse = { threadId: string; title: string; archived: boolean; branchId: string; messageId: number; at: number };

// The chats that carry an artifact, the one that carried it last first. A document is asked for by its ID and a file by
// the resource its versions are versions of.
export const listArtifactUses = (target: { kind: 'document' | 'file'; id: string }, signal?: AbortSignal) =>
  request<{ uses: ArtifactUse[] }>((target.kind === 'document' ? catalog : '/api/chat/resources') + '/' + encodeURIComponent(target.id) +
    '/uses', 'GET', undefined, signal);

// The versions of a file, the one that is current first.
export async function listFileVersions(resourceId: string) {
  const result = await request<{files: FileVersion[]}>('/api/chat/resources/' + encodeURIComponent(resourceId) + '/revisions');
  if (!Array.isArray(result.files) || !result.files.length) throw new ArtifactError(502, 'invalid_file_versions');
  for (const file of result.files) {
    validateFile(file);
    if (file.resourceId !== resourceId || !validId(file.name)) throw new ArtifactError(502, 'invalid_file_version');
  }
  return result;
}

// A file is saved as a new version of itself: the upload names the version it replaces, so the file keeps its
// resource, its link and its place in the library. It is saved under the name the library shows for it. A file that
// one project holds as a source is replaced in that project, as its own page replaces a source, so the project reads
// the new version. A save in flight when the page is left still arrives, unless it is too large for that.
export const fileLeavesWithSave = (text: Uint8Array<ArrayBuffer> | string) => new Blob([text]).size <= keepaliveLimit;
export async function saveFileVersion(name: string, replace: string, text: Uint8Array<ArrayBuffer> | string, project?: string): Promise<UploadedFile> {
  const payload = new Blob([text], {type: 'text/plain;charset=utf-8'});
  const target = project ? '/api/chat/collections/' + encodeURIComponent(project) + '/sources?' : '/api/chat/files?';
  const response = await fetch(target + new URLSearchParams({name, replace}), {
    method: 'POST', credentials: 'same-origin', cache: 'no-store', signal: AbortSignal.timeout(65_000),
    headers: {'content-type': 'text/plain;charset=utf-8'}, body: payload,
    ...(payload.size <= keepaliveLimit ? {keepalive: true} : {}),
  });
  const saved = await checked<UploadedFile>(response);
  // The 201 answer is the receipt of the version this request accepted. Do not read the record back to learn the
  // current version: that read can fail or see a newer save, which would either block this save or let the next
  // save replace another writer's version without the service refusing it. The next base is the version written here.
  if (!isUploadReceipt(saved)) throw new ArtifactError(502, 'invalid_upload_receipt');
  return saved;
}

export type UploadedFile = {id: string; name: string; bytes: number; mediaType: string; resourceId: string; revisionId: string};

function isUploadReceipt(value: Partial<UploadedFile> | null): value is UploadedFile {
  return validId(value?.id) && validId(value.resourceId) && validId(value.revisionId) && validId(value.name)
    && typeof value.mediaType === 'string' && Number.isSafeInteger(value.bytes) && value.bytes! >= 0;
}

// A file joins the library through the Chat file store, which also offers it to Chat and Ambient. The library lists it from there.
export function uploadFile(file: File, options: {confirmed?: boolean; signal?: AbortSignal; onProgress?: (percent: number) => void} = {}) {
  return new Promise<UploadedFile>((resolve, reject) => {
    // XMLHttpRequest reports upload progress; fetch cannot without a duplex stream that not every browser provides.
    const xhr = new XMLHttpRequest();
    const abort = () => xhr.abort();
    xhr.open('POST', '/api/chat/files?' + new URLSearchParams({name: file.name, ...(options.confirmed ? {confirmLarge: '1'} : {})}));
    xhr.responseType = 'json';
    options.signal?.addEventListener('abort', abort, {once: true});
    xhr.upload.onprogress = event => {
      if (event.lengthComputable) options.onProgress?.(Math.round(event.loaded / Math.max(1, event.total) * 100));
    };
    xhr.onload = () => {
      const result: unknown = xhr.response;
      const record = result as Partial<UploadedFile> | null;
      const detail = result && typeof result === 'object' && 'error' in result && typeof result.error === 'string'
        ? result.error : undefined;
      if (xhr.status < 200 || xhr.status >= 300) {
        reject(new ArtifactError(xhr.status, detail));
      } else if (isUploadReceipt(record)) resolve(record);
      else reject(new ArtifactError(502, 'invalid_upload_receipt'));
    };
    xhr.onerror = xhr.onabort = () => reject(new ArtifactError(xhr.status));
    xhr.onloadend = () => options.signal?.removeEventListener('abort', abort);
    xhr.send(file);
  });
}

export function sameOriginFileUrl(raw: string | undefined) {
  if (!raw) return;
  try {
    const url = new URL(raw, location.origin);
    if (url.origin !== location.origin || !/^\/api\/chat\/(?:files|resource-revisions|artifacts)\//.test(url.pathname)) return;
    return url.pathname + url.search + url.hash;
  } catch { /* The resource is no longer available. */ }
}

function draftPath(accountId: string, draftId: string) {
  return '/api/connectors/accounts/' + encodeURIComponent(accountId) + '/drafts/' + encodeDraftId(draftId);
}

export const loadDraft = (accountId: string, draftId: string, signal?: AbortSignal) =>
  request<{draft: MailDraft} | ({draft: null} & DraftSendStatus)>(draftPath(accountId, draftId), 'GET', undefined, signal);
export const saveDraft = (accountId: string, draftId: string, patch: DraftEdit) =>
  request<{draft: MailDraft}>(draftPath(accountId, draftId), 'PATCH', patch);
export const sendDraft = (accountId: string, draftId: string, version: string, requestId: string) =>
  request<DraftSendStatus>(draftPath(accountId, draftId) + '/send', 'POST', {version, requestId});

export function providerDraftUrl(raw: string | undefined) {
  if (!raw) return;
  try {
    const url = new URL(raw);
    if (url.protocol === 'https:' && ['mail.google.com','outlook.office.com','outlook.office365.com','outlook.live.com'].includes(url.hostname) &&
        !url.username && !url.password) return url.href;
  } catch { /* Ignore an unavailable deep link. */ }
}
