import { currentText } from './i18n';
import { chatText } from './locale-text';
import type { ChatFile } from './api';

type Target = { projectId: string; replace?: string };
type Phase = 'checking' | 'uploading' | 'finishing';
type Session = { id: string; offset: number };
type Result = { file?: ChatFile };
type Retry = { key: string; token: string; path?: string };
const fileRetries = new WeakMap<File, Map<string, Retry>>();
interface Options {
  apiBase: string;
  file: File;
  confirmed: boolean;
  target?: Target;
  signal?: AbortSignal;
  onProgress: (phase: Phase, percent: number) => void;
}

class UploadFailure extends Error {
  constructor(readonly status: number, message: string) {
    super(message);
  }
}

async function json<T>(response: Response): Promise<T> {
  const result = await response.json().catch(() => null);
  if (!response.ok || !result || typeof result !== 'object') {
    const detail = typeof result?.error === 'string' ? result.error : undefined;
    throw new UploadFailure(response.status, detail ?? (response.status === 403
      ? currentText(chatText.signInAgainThenRetryTheUpload) : currentText(chatText.uploadFailedRetryToResume)));
  }
  return result as T;
}

function hex(bytes: Uint8Array) {
  return Array.from(bytes, byte => byte.toString(16).padStart(2, '0')).join('');
}

async function inspect(file: File, partBytes: number, signal: AbortSignal, progress: Options['onProgress']) {
  const subtle = globalThis.crypto?.subtle;
  if (!subtle) throw new Error(currentText(chatText.resumableUploadsRequireASecureBrowserConnection));
  const digestBytes = new Uint8Array(Math.ceil(file.size / partBytes) * 32);
  progress('checking', 0);
  for (let offset = 0; offset < file.size; offset += partBytes) {
    signal.throwIfAborted();
    const end = Math.min(offset + partBytes, file.size);
    const digest = await subtle.digest('SHA-256', await file.slice(offset, end).arrayBuffer());
    digestBytes.set(new Uint8Array(digest), offset / partBytes * 32);
    progress('checking', Math.round(end / file.size * 100));
  }
  signal.throwIfAborted();
  const manifest = hex(new Uint8Array(await subtle.digest('SHA-256', digestBytes)));
  return { manifest, digestBytes };
}

function retryKey(key: string, renew = false) {
  const generated = crypto.randomUUID();
  try {
    const prior = !renew && localStorage.getItem(key);
    if (prior) return prior;
    localStorage.setItem(key, generated);
  } catch { /* Private browsing can disable draft persistence. */ }
  return generated;
}

function clearRetry(key: string, token: string) {
  try {
    if (localStorage.getItem(key) === token) localStorage.removeItem(key);
  } catch { /* The tab can still complete the upload without local storage. */ }
}

function validateOffset(offset: unknown, size: number, partBytes: number): number {
  if (typeof offset !== 'number' || !Number.isSafeInteger(offset) || offset < 0 || offset > size ||
      (offset !== size && offset % partBytes !== 0)) {
    throw new Error(currentText(chatText.theUploadServerReturnedAnInvalidOffset));
  }
  return offset;
}

async function waitToRetry(signal: AbortSignal) {
  await new Promise<void>((resolve, reject) => {
    signal.throwIfAborted();
    const timer = setTimeout(() => {
      signal.removeEventListener('abort', abort);
      resolve();
    }, 750);
    function abort() {
      clearTimeout(timer);
      reject(signal.reason);
    }
    signal.addEventListener('abort', abort, { once: true });
  });
}

function uploadBlob(method: string, path: string, blob: Blob, signal: AbortSignal, onProgress: (loaded: number) => void,
  digest?: string): Promise<unknown> {
  return new Promise((resolve, reject) => {
    signal.throwIfAborted();
    const xhr = new XMLHttpRequest();
    xhr.open(method, path);
    xhr.responseType = 'json';
    if (digest) xhr.setRequestHeader('x-chat-part-sha256', digest);
    const abort = () => xhr.abort();
    signal.addEventListener('abort', abort, { once: true });
    xhr.upload.onprogress = event => onProgress(event.loaded);
    xhr.onload = () => {
      if (xhr.status >= 200 && xhr.status < 300) resolve(xhr.response);
      else reject(new UploadFailure(xhr.status, typeof xhr.response?.error === 'string' ? xhr.response.error :
        xhr.status === 403 ? currentText(chatText.signInAgainThenRetryTheUpload) : currentText(chatText.uploadFailedRetryToResume)));
    };
    xhr.onerror = xhr.ontimeout = () => reject(new Error(currentText(chatText.uploadInterruptedRetryToResume)));
    xhr.onabort = () => reject(signal.reason);
    xhr.onloadend = () => signal.removeEventListener('abort', abort);
    xhr.send(blob);
  });
}

export function startUpload(options: Options) {
  const { apiBase, file, confirmed, target, onProgress } = options;
  const controller = new AbortController();
  const signal = options.signal ? AbortSignal.any([options.signal, controller.signal]) : controller.signal;
  const uploadsPath = apiBase + '/resources/uploads';
  const targetParams = new URLSearchParams();
  if (target) targetParams.set('projectId', target.projectId);
  if (target?.replace) targetParams.set('replace', target.replace);
  const targetQuery = targetParams.size ? '?' + targetParams : '';
  const fileTarget = uploadsPath + targetQuery;
  const attempts = fileRetries.get(file) ?? new Map<string, Retry>();
  fileRetries.set(file, attempts);
  let retry = attempts.get(fileTarget);
  let cancelled = false;
  let delivered = false;
  let deletion: Promise<void> | undefined;

  function forget() {
    if (!retry) return;
    clearRetry(retry.key, retry.token);
    if (attempts.get(fileTarget) === retry) attempts.delete(fileTarget);
  }

  async function discard() {
    const path = retry?.path;
    if (!path || delivered) return;
    deletion ??= (async () => {
      // The previous body can still be unwinding after the browser aborts it.
      for (let tryNumber = 0; tryNumber < 3; tryNumber++) {
        const response = await fetch(path, { method: 'DELETE', signal: AbortSignal.timeout(5000) });
        if (response.ok || response.status === 404 || response.status === 410) {
          forget();
          return;
        }
        if (response.status !== 409) return;
        await waitToRetry(AbortSignal.timeout(3000));
      }
    })().catch(() => { /* The server will expire staging if it is unreachable. */ });
    await deletion;
  }

  async function once(): Promise<ChatFile> {
    onProgress('checking', 0);
    const capability = await fetch(uploadsPath + '/capabilities', { signal });
    if (capability.status === 404) {
      onProgress('uploading', 0);
      const query = new URLSearchParams({ name: file.name });
      if (confirmed) query.set('confirmLarge', '1');
      if (target?.replace) query.set('replace', target.replace);
      const wholeFile = target ? apiBase + '/collections/' + target.projectId + '/sources' : apiBase + '/files';
      const result = await uploadBlob('POST', wholeFile + '?' + query, file, signal,
        loaded => onProgress('uploading', file.size ? Math.round(loaded / file.size * 100) : 100)) as ChatFile | null;
      if (!result?.id) throw new Error(currentText(chatText.theUploadServerDidNotReturnAFile));
      return result;
    }
    const { partBytes } = await json<{ partBytes: number }>(capability);
    if (partBytes !== 16 * 1024 ** 2) throw new Error(currentText(chatText.theUploadServerUsesAnUnsupportedPartSize));
    const { manifest, digestBytes } = await inspect(file, partBytes, signal, onProgress);
    const key = 'chat-upload:' + JSON.stringify([fileTarget, file.name, file.size, manifest]);
    if (retry?.key !== key) {
      retry = { key, token: retryKey(key) };
      attempts.set(fileTarget, retry);
    }
    const body = JSON.stringify({ name: file.name, bytes: file.size, manifest, confirmed, ...target });
    const create = (token: string) => {
      signal.throwIfAborted();
      // Let the short create settle so an explicit cancellation can discard its returned session.
      return fetch(uploadsPath, { method: 'POST', signal: AbortSignal.timeout(15000),
        headers: { 'content-type': 'application/json', 'idempotency-key': token }, body });
    };
    let response = await create(retry.token);
    if (response.status === 410) {
      retry.token = retryKey(key, true);
      retry.path = undefined;
      response = await create(retry.token);
    }
    const session = await json<Session>(response);
    if (typeof session.id !== 'string' || !/^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/.test(session.id)) {
      throw new Error(currentText(chatText.theUploadServerReturnedAnInvalidSession));
    }
    const sessionPath = uploadsPath + '/' + session.id;
    const path = sessionPath + targetQuery;
    retry.path = path;
    signal.throwIfAborted();
    let offset = validateOffset(session.offset, file.size, partBytes);
    while (offset < file.size) {
      signal.throwIfAborted();
      const start = offset;
      const end = Math.min(start + partBytes, file.size);
      onProgress('uploading', Math.floor(start / file.size * 100));
      const report = (loaded: number) => onProgress('uploading', Math.min(99, Math.floor((start + loaded) / file.size * 100)));
      const part = start / partBytes;
      const digest = hex(digestBytes.subarray(part * 32, (part + 1) * 32));
      let state: Session;
      try {
        state = await uploadBlob('PUT', sessionPath + '/parts/' + start + targetQuery,
          file.slice(start, end), signal, report, digest) as Session;
      } catch (error) {
        if (!(error instanceof UploadFailure) || error.status !== 409) throw error;
        state = await json<Session>(await fetch(path, { signal }));
        if (state.offset < end) throw error;
      }
      offset = validateOffset(state?.offset, file.size, partBytes);
      if (offset < end) throw new Error(currentText(chatText.theServerDidNotConfirmTheUploadedPart));
    }
    onProgress('finishing', 100);
    for (;;) {
      const finish = await fetch(sessionPath + '/complete' + targetQuery, { method: 'POST', signal });
      const result = await json<Result>(finish);
      if (finish.status === 202) {
        await waitToRetry(signal);
      } else if (result.file?.id) {
        return result.file;
      } else {
        throw new Error(currentText(chatText.theUploadServerDidNotReturnAFile));
      }
    }
  }

  const completion = once().then(result => {
    signal.throwIfAborted();
    delivered = true;
    forget();
    return result;
  }).finally(() => {
    if (cancelled) void discard();
  });

  return {
    completion,
    abort: () => controller.abort(),
    cancel() {
      cancelled = true;
      controller.abort();
      void discard();
    },
  };
}
