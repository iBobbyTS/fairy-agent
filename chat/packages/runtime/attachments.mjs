import { createHash, randomUUID } from 'node:crypto';
import { constants, lstatSync } from 'node:fs';
import { link, mkdir, open, unlink } from 'node:fs/promises';
import { join } from 'node:path';
import { buffer } from 'node:stream/consumers';

class AttachmentError extends Error {}

function validName(name) {
  return typeof name === 'string' && name.trim() && name !== '.' && name !== '..' && !/[\x00-\x1f/\\]/.test(name);
}

function digestOf(ref) {
  if (typeof ref?.attachmentId !== 'string' || !/^sha256:[a-f0-9]{64}$/.test(ref.attachmentId) ||
      !Number.isSafeInteger(ref.bytes) || ref.bytes < 0 || !validName(ref.name)) {
    throw new AttachmentError('Invalid attachment reference.');
  }
  return ref.attachmentId.slice(7);
}

// Read dimensions without decoding pixels. Never infer the format from a filename.
function dimensions(data, mediaType) {
  const tag = offset => data.toString('latin1', offset, offset + 4);
  if (mediaType === 'image/png' && data.length >= 33 && data.readBigUInt64BE() === 0x89504e470d0a1a0an &&
      data.readUInt32BE(8) === 13 && tag(12) === 'IHDR') {
    return [data.readUInt32BE(16), data.readUInt32BE(20)];
  }
  if (mediaType === 'image/gif' && data.length >= 13 && /^GIF8[79]a$/.test(data.toString('latin1', 0, 6))) {
    return [data.readUInt16LE(6), data.readUInt16LE(8)];
  }
  if (mediaType === 'image/webp' && tag(0) === 'RIFF' && tag(8) === 'WEBP' && data.length >= 25) {
    if (tag(12) === 'VP8L' && data[20] === 0x2f) {
      const size = data.readUInt32LE(21);
      return [(size & 0x3fff) + 1, ((size >>> 14) & 0x3fff) + 1];
    }
    if (data.length >= 30 && tag(12) === 'VP8X') return [data.readUIntLE(24, 3) + 1, data.readUIntLE(27, 3) + 1];
    if (data.length >= 30 && tag(12) === 'VP8 ' && data.readUIntBE(23, 3) === 0x9d012a) {
      return [data.readUInt16LE(26) & 0x3fff, data.readUInt16LE(28) & 0x3fff];
    }
  }
  if (mediaType === 'image/jpeg' && data[0] === 0xff && data[1] === 0xd8) {
    let offset = 2;
    while (offset + 4 <= data.length && data[offset++] === 0xff) {
      while (data[offset] === 0xff) offset++;
      const marker = data[offset++];
      if (offset + 2 > data.length || marker === 0xda || marker === 0xd9) break;
      const size = data.readUInt16BE(offset);
      if (size < 2 || offset + size > data.length) break;
      if (size >= 8 && marker >= 0xc0 && marker <= 0xcf && ![0xc4, 0xc8, 0xcc].includes(marker)) {
        return [data.readUInt16BE(offset + 5), data.readUInt16BE(offset + 3)];
      }
      offset += size;
    }
  }
  return [];
}

function imageInfo(data, mediaType) {
  const [width, height] = dimensions(data, mediaType);
  if (!width || !height || width * height > 100_000_000) throw new AttachmentError('Invalid or oversized image.');
  return { mediaType, width, height };
}

export class LocalAttachmentStore {
  #directory;
  #memory = new Map();
  imageLimits = Object.freeze({ maxImageBytes: 50 * 1024 ** 2, maxImagesPerMessage: 20, maxMessageImageBytes: 200 * 1024 ** 2 });

  constructor({ home } = {}) {
    if (home) this.#directory = join(home, 'attachments');
  }

  isAttachmentError(error) { return error instanceof AttachmentError; }

  fileHostPath(ref) {
    if (!this.#directory) return;
    // The display name is metadata only; the verified digest is the entire key.
    const path = join(this.#directory, digestOf(ref));
    const file = lstatSync(path, { throwIfNoEntry: false });
    if (file?.isFile() && file.size === ref.bytes) return path;
  }

  async saveFile({ name, data, signal }) {
    return this.saveFileStream({ name, data: [Buffer.from(data)], signal });
  }

  async saveFileStream({ name, data, signal }) {
    signal?.throwIfAborted();
    if (!validName(name)) throw new AttachmentError('Invalid attachment name.');
    const hash = createHash('sha256');
    const chunks = [];
    let bytes = 0;
    let file, temporary;
    if (this.#directory) {
      await mkdir(this.#directory, { recursive: true, mode: 0o700 });
      temporary = join(this.#directory, `.${randomUUID()}.partial`);
      file = await open(temporary, 'wx', 0o600);
    }
    try {
      for await (const chunk of data) {
        signal?.throwIfAborted();
        const copy = Buffer.from(chunk);
        hash.update(copy);
        bytes += copy.length;
        if (file) await file.writeFile(copy, { signal });
        else chunks.push(copy);
      }
      const digest = hash.digest('hex');
      const ref = { attachmentId: `sha256:${digest}`, name, bytes };
      signal?.throwIfAborted();
      if (file) {
        await file.chmod(0o400);
        await file.sync();
        signal?.throwIfAborted();
        // Publish only complete data. Concurrent writers may share a blob, but
        // neither can ever truncate or replace an existing visible file.
        try { await link(temporary, join(this.#directory, digest)); }
        catch (error) {
          if (error.code !== 'EEXIST' || !this.fileHostPath(ref)) throw error;
        }
      } else if (!this.#memory.has(digest)) {
        this.#memory.set(digest, Buffer.concat(chunks, bytes));
      }
      return ref;
    } finally {
      if (file) {
        try { await file.close(); }
        finally { await unlink(temporary); }
      }
    }
  }

  async *readFileStream(ref, signal) {
    signal?.throwIfAborted();
    const digest = digestOf(ref);
    if (!this.#directory) {
      const bytes = this.#memory.get(digest);
      if (!bytes || bytes.length !== ref.bytes) throw new AttachmentError('Missing attachment.');
      yield Buffer.from(bytes);
      return;
    }
    const path = this.fileHostPath(ref);
    if (!path) throw new AttachmentError('Missing attachment.');
    const file = await open(path, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
    const hash = createHash('sha256');
    try {
      for await (const chunk of file.createReadStream({ signal, autoClose: false })) {
        hash.update(chunk);
        yield chunk;
      }
      if (hash.digest('hex') !== digest) throw new AttachmentError('Corrupt attachment.');
    } finally { await file.close(); }
  }

  async saveImage({ name = 'image', mediaType, data, signal }) {
    signal?.throwIfAborted();
    if (!(data instanceof Uint8Array) || data.byteLength > this.imageLimits.maxImageBytes) {
      throw new AttachmentError('Invalid or oversized image.');
    }
    const bytes = Buffer.from(data);
    const info = imageInfo(bytes, mediaType);
    return { ...await this.saveFileStream({ name, data: [bytes], signal }), ...info };
  }

  async readImage(ref, signal) {
    if (ref?.bytes > this.imageLimits.maxImageBytes) throw new AttachmentError('Oversized image.');
    const data = await buffer(this.readFileStream(ref, signal));
    return { ref: { ...ref, ...imageInfo(data, ref.mediaType) }, data };
  }
}
