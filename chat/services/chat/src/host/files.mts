import { randomUUID } from 'node:crypto';
import { constants, createReadStream } from 'node:fs';
import { open, readFile, stat } from 'node:fs/promises';
import type { IncomingMessage, ServerResponse } from 'node:http';
import { pipeline } from 'node:stream/promises';
import type { AttachmentStore, FileAttachmentRef, ImageAttachmentRef, SaveImageAttachment } from '@deepseek-ai/dsh-attachment';
import { chatData } from './chat-data.mjs';
import { HttpError } from './http.mjs';
import { readTextPage, textPreview } from './text-files.mjs';
import { confirmFileBytes, maxFileBytes } from './upload-limits.mjs';
import type { createResourceCatalog, Producer, RevisionActor } from './resource-catalog.mjs';

export const fileIdPattern = /^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/;
const imageTypes = new Set(['image/png', 'image/jpeg', 'image/gif', 'image/webp']);
const mediaTypes: Record<string, string> = {
  png: 'image/png', jpg: 'image/jpeg', jpeg: 'image/jpeg', gif: 'image/gif',
  webp: 'image/webp', avif: 'image/avif', ico: 'image/x-icon', bmp: 'image/bmp', tif: 'image/tiff', tiff: 'image/tiff',
  mp3: 'audio/mpeg', wav: 'audio/wav', m4a: 'audio/mp4', ogg: 'audio/ogg',
  opus: 'audio/ogg', flac: 'audio/flac', aac: 'audio/aac',
  oga: 'audio/ogg', aif: 'audio/aiff', aiff: 'audio/aiff', wma: 'audio/x-ms-wma', weba: 'audio/webm',
  mp4: 'video/mp4', webm: 'video/webm', mov: 'video/quicktime', ogv: 'video/ogg',
  mkv: 'video/x-matroska', avi: 'video/x-msvideo', m4v: 'video/mp4', mpg: 'video/mpeg', mpeg: 'video/mpeg',
  txt: 'text/plain', md: 'text/markdown', markdown: 'text/markdown', pdf: 'application/pdf',
};
interface StoredFile {
  displayName?: string;
  ref: FileAttachmentRef;
  mediaType: string;
}

export interface ChatFile {
  id: string;
  name: string;
  bytes: number;
  mediaType: string;
  resourceId?: string;
  revisionId?: string;
}

export const DELIVERY_PREFIX = 'Chat deliverable: ';
const ATTACHMENT_PREFIX = 'Chat attachment handles:\n';

// The files of a message as the model receives them: one line per file with its ID, which artifact_read reads.
export function attachmentContext(files: (ChatFile & { preview?: { text: string; nextOffset: number | null } })[]) {
  const instructions = files.some(file => file.preview && file.preview.nextOffset !== null)
    ? 'To read a complete file with a partial preview, call artifact_read with its id and offset set to nextOffset, and repeat until nextOffset is null. Use run_container for larger files and native tools, or run_python for small calculations, when available.\n'
    : '';
  return ATTACHMENT_PREFIX + instructions + files.map(file => JSON.stringify(file)).join('\n');
}

export function isAttachmentContext(text: string) {
  return text.startsWith(ATTACHMENT_PREFIX);
}

export function deliveryIds(text: string) {
  return text.split('\n').flatMap(line => {
    const id = line.slice(DELIVERY_PREFIX.length);
    return line.startsWith(DELIVERY_PREFIX) && fileIdPattern.test(id) ? [id] : [];
  });
}

export function createFiles(directory: string, store: AttachmentStore, catalog?: ReturnType<typeof createResourceCatalog>,
  onUpload?: (file: ChatFile) => void) {
  const files = chatData<StoredFile>(directory, true);
  const images = chatData<ImageAttachmentRef>(directory + '-images');
  const messages = chatData<string[]>(directory + '-messages');

  function lookup(id: string) {
    const file = fileIdPattern.test(id) && !catalog?.removed(id) ? files.read(id) : undefined;
    if (!file) throw new HttpError(404, 'File not found.');
    return file;
  }

  function info(id: string): ChatFile {
    const file = lookup(id);
    const metadata = { id, name: file.displayName ?? file.ref.name, bytes: file.ref.bytes, mediaType: storedType(file) };
    const revision = catalog?.lookup(id) ?? catalog?.register(metadata);
    return revision ? { ...metadata, resourceId: revision.resourceId, revisionId: revision.revisionId } : metadata;
  }

  function typeOf(name: string) {
    const dot = name.lastIndexOf('.');
    const ext = dot < 0 ? '' : name.slice(dot + 1).toLowerCase();
    return Object.hasOwn(mediaTypes, ext) ? mediaTypes[ext] : 'application/octet-stream';
  }

  function storedType(file: StoredFile) {
    return file.mediaType === 'application/octet-stream' ? typeOf(file.displayName ?? file.ref.name) : file.mediaType;
  }

  // Every version of a file records who made it, so the history of a file reads as one timeline across the
  // user, Chat and Ambient. A file linked from an older message, or read before it was recorded, states no maker.
  function save(ref: FileAttachmentRef, id: string = randomUUID(), replaces?: string, createdBy?: RevisionActor, producer?: Producer, displayName = ref.name) {
    const mediaType = typeOf(displayName);
    const metadata = { id, name: displayName, bytes: ref.bytes, mediaType };
    if (replaces || createdBy) catalog?.register(metadata, { replaces, createdBy, producer });
    // The underlying attachment path includes ref.name. A presentation title is not a storage rename.
    files.write(id, { ref, mediaType, ...(displayName !== ref.name && { displayName }) });
    const file = info(id);
    if (createdBy === 'user') onUpload?.(file);
    return file;
  }

  async function upload(req: IncomingMessage, name: string, confirmed: boolean, replaces?: string) {
    if (!name.trim() || name.length > 240 || /[\u0000-\u001f/\\]/.test(name)) {
      throw new HttpError(400, 'Use a valid filename.');
    }
    function checkSize(size: number) {
      if (size > maxFileBytes) throw new HttpError(413, 'Files can be up to 10 GiB each.');
      if (size > confirmFileBytes && !confirmed) throw new HttpError(428, 'Confirm uploads over 100 MiB.');
    }
    checkSize(Number(req.headers['content-length']));
    const controller = new AbortController();
    const abort = () => controller.abort();
    req.once('aborted', abort);
    async function* bytes() {
      let size = 0;
      for await (const chunk of req.iterator({ destroyOnReturn: false }) as AsyncIterable<Buffer>) {
        size += chunk.length;
        try {
          checkSize(size);
        } catch (error) {
          controller.abort(error);
          throw error;
        }
        yield chunk;
      }
    }
    try {
      return save(await store.saveFileStream({ name, data: bytes(), signal: controller.signal }), undefined, replaces, 'user');
    } catch (error) {
      if (controller.signal.reason instanceof HttpError) throw controller.signal.reason;
      throw error;
    } finally {
      req.off('aborted', abort);
    }
  }

  function pathFor(file: StoredFile) {
    const path = store.fileHostPath(file.ref);
    if (!path) throw new HttpError(404, 'File not available.');
    return path;
  }

  async function serve(req: IncomingMessage, res: ServerResponse, id: string, preview: boolean, authorize?: () => void) {
    const file = lookup(id);
    const { bytes } = file.ref;
    const name = file.displayName ?? file.ref.name;
    const mediaType = storedType(file);
    const path = pathFor(file);
    const entry = await stat(path).catch((error: NodeJS.ErrnoException) => {
      if (error.code !== 'ENOENT') throw error;
    });
    if (!entry?.isFile() || entry.size !== bytes) throw new HttpError(404, 'File not available.');
    authorize?.();
    const etag = '"' + id + '"';
    res.setHeader('ETag', etag);
    if (req.headers['if-none-match']?.split(',').some(value => value.trim().replace(/^W\//, '') === etag || value.trim() === '*')) {
      res.writeHead(304);
      return res.end();
    }
    const canPreview = preview && mediaType !== 'application/octet-stream';
    const disposition = (canPreview ? 'inline' : 'attachment') + "; filename*=UTF-8''" +
      encodeURIComponent(name).replace(/[!'()*]/g, char => '%' + char.charCodeAt(0).toString(16));
    res.setHeader('Content-Disposition', disposition);
    const isPdf = canPreview && mediaType === 'application/pdf';
    const type = mediaType.startsWith('text/') ? 'text/plain; charset=utf-8' : mediaType;
    res.setHeader('Content-Type', canPreview ? type : 'application/octet-stream');
    res.setHeader('Content-Security-Policy', isPdf ? "default-src 'none'; frame-ancestors 'self'" : "default-src 'none'; sandbox");
    res.setHeader('Accept-Ranges', 'bytes');
    let start = 0;
    let end = bytes - 1;
    const range = req.headers['if-range'] === undefined || req.headers['if-range'] === etag ? req.headers.range : undefined;
    if (range) {
      const match = /^bytes=(\d*)-(\d*)$/.exec(range);
      if (match?.[1]) {
        start = Number(match[1]);
        if (match[2]) end = Math.min(end, Number(match[2]));
      } else if (match?.[2]) {
        start = Math.max(0, bytes - Number(match[2]));
      } else {
        start = bytes;
      }
      if (!Number.isSafeInteger(start) || start >= bytes || start > end) {
        res.writeHead(416, { 'Content-Range': 'bytes */' + bytes });
        return res.end();
      }
      res.setHeader('Content-Range', `bytes ${start}-${end}/${bytes}`);
    }
    res.writeHead(range ? 206 : 200, { 'Content-Length': end - start + 1 });
    if (!bytes || req.method === 'HEAD') return res.end();
    await pipeline(createReadStream(path, { start, end }), res);
  }

  async function image(id: string) {
    const file = lookup(id);
    if (!imageTypes.has(file.mediaType)) return;
    const saved = images.read(id);
    if (saved) return saved;
    if (file.ref.bytes > store.imageLimits.maxImageBytes) return;
    try {
      const ref = await store.saveImage({ name: file.displayName ?? file.ref.name,
        mediaType: file.mediaType as SaveImageAttachment['mediaType'], data: await readFile(pathFor(file)) });
      images.write(id, ref);
      return ref;
    } catch (error) {
      if (store.isAttachmentError(error)) return;
      throw error;
    }
  }

  return {
    info, upload, serve, image,
    saveOutput: save,
    available(id: string) {
      return fileIdPattern.test(id) && !catalog?.removed(id) && Boolean(files.read(id));
    },
    linkHandle(id: string, ref: FileAttachmentRef) {
      if (!fileIdPattern.test(id) || catalog?.removed(id)) throw new HttpError(404, 'File not found.');
      if (!files.read(id)) files.write(id, { ref, mediaType: typeOf(ref.name) });
      return info(id);
    },
    stream(id: string) { return createReadStream(pathFor(lookup(id))); },
    async secureStream(id: string) {
      const file = lookup(id);
      const fd = await open(pathFor(file), constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
      try {
        const info = await fd.stat();
        if (!info.isFile() || info.size !== file.ref.bytes) throw new HttpError(404, 'File not available.');
        lookup(id);
        return fd.createReadStream();
      } catch (error) {
        await fd.close();
        throw error;
      }
    },
    stageOutput(name: string, data: AsyncIterable<Buffer>, signal: AbortSignal) {
      return store.saveFileStream({ name, data, signal });
    },
    async importUpload(id: string, name: string, data: AsyncIterable<Buffer>, replaces?: string, signal?: AbortSignal) {
      if (files.read(id)) {
        const existing = info(id);
        if (existing.name !== name || (replaces && catalog && catalog.lookup(id)?.parentRevisionId !== replaces)) {
          throw new HttpError(409, 'The upload conflicts with a stored file.');
        }
        onUpload?.(existing);
        return existing;
      }
      return save(await store.saveFileStream({ name, data, signal }), id, replaces, 'user');
    },
    discard(id: string) { files.remove(id); },
    previewText(id: string) {
      const file = lookup(id);
      return textPreview(pathFor(file), file.ref.bytes);
    },
    readText(id: string, offset: number) {
      const file = lookup(id);
      if (offset > file.ref.bytes) throw new Error('The offset is past the end of the file.');
      return readTextPage(pathFor(file), file.ref.bytes, offset);
    },
    original: (id: string) => lookup(id).ref,
    // A file a Chat turn delivers, from run_python.
    async export(name: string, data: Buffer) { return save(await store.saveFile({ name, data }), undefined, undefined, 'chat'); },
    // A file another product delivers, streamed, as a native workspace publishes its outputs. The maker names who
    // delivered it, so the library shows it as their version.
    async deliver(name: string, data: AsyncIterable<Buffer>, createdBy: RevisionActor, signal: AbortSignal) {
      return save(await store.saveFileStream({ name, data, signal }), undefined, undefined, createdBy);
    },
    async read(id: string) { return readFile(pathFor(lookup(id))); },
    assign(message: string, ids: string[]) { if (ids.length) messages.write(message, ids); },
    hasRemovedAttachment(message: string) {
      return Boolean(catalog && messages.read(message)?.some(id => catalog.removed(id)));
    },
    forMessage(message: string) {
      const ids = messages.read(message) ?? [];
      return catalog ? ids.filter(id => !catalog.removed(id)) : ids;
    },
  };
}
