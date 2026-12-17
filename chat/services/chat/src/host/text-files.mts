import { constants } from 'node:fs';
import { open, type FileHandle } from 'node:fs/promises';

const fullTextThreshold = 20 * 1024;
const previewBytes = 5 * 1024;
const readBytes = fullTextThreshold;
const binaryControls = /[\u0000-\u0008\u000b\u000e-\u001f\u007f-\u009f]/u;

type TextFormat = { encoding: 'utf-8' | 'utf-16le' | 'utf-16be'; bom: number };

function formatOf(bytes: Buffer): TextFormat {
  if (bytes[0] === 0xff && bytes[1] === 0xfe) return { encoding: 'utf-16le', bom: 2 };
  if (bytes[0] === 0xfe && bytes[1] === 0xff) return { encoding: 'utf-16be', bom: 2 };
  const bom = bytes[0] === 0xef && bytes[1] === 0xbb && bytes[2] === 0xbf ? 3 : 0;
  return { encoding: 'utf-8', bom };
}

function decode(bytes: Buffer, format: TextFormat, more: boolean) {
  try {
    const value = new TextDecoder(format.encoding, { fatal: true, ignoreBOM: true }).decode(bytes, { stream: more });
    if (!binaryControls.test(value)) return value;
  } catch {
    // Invalid byte sequences are not treated as text.
  }
}

async function readAt(file: FileHandle, position: number, length: number) {
  const buffer = Buffer.alloc(length);
  let used = 0;
  while (used < length) {
    const { bytesRead } = await file.read(buffer, used, length - used, position + used);
    if (!bytesRead) break;
    used += bytesRead;
  }
  return buffer.subarray(0, used);
}

async function withTextFile<T>(path: string, size: number,
  use: (file: FileHandle, format: TextFormat, sample: Buffer, text: string) => Promise<T> | T) {
  const file = await open(path, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
  try {
    const entry = await file.stat();
    if (!entry.isFile() || entry.size !== size) return;
    const sample = await readAt(file, 0, Math.min(size, fullTextThreshold));
    // PDFs may start with several kilobytes of ASCII before their binary streams.
    if (sample.subarray(0, 5).toString('latin1') === '%PDF-') return;
    const format = formatOf(sample);
    const text = decode(sample.subarray(format.bom), format, size > sample.length);
    if (text !== undefined) return await use(file, format, sample, text);
  } finally {
    await file.close();
  }
}

export function textPreview(path: string, size: number) {
  return withTextFile(path, size, (_file, format, sample, text) => {
    if (size < fullTextThreshold) return { text, nextOffset: null };
    const start = sample.subarray(format.bom, previewBytes);
    const preview = decode(start, format, true);
    if (preview !== undefined) return { text: preview, nextOffset: endOffset(preview, format, format.bom) };
  });
}

function endOffset(text: string, format: TextFormat, offset: number) {
  return offset + (format.encoding === 'utf-8' ? Buffer.byteLength(text, 'utf8') : text.length * 2);
}

export function readTextPage(path: string, size: number, offset: number) {
  return withTextFile(path, size, async (file, format, _sample, text) => {
    const start = Math.max(offset, format.bom);
    const page = offset === 0 ? text : decode(
      await readAt(file, start, Math.min(size - start, readBytes)), format, start + readBytes < size);
    if (page === undefined) return;
    const end = endOffset(page, format, start);
    return { text: page, nextOffset: end < size ? end : null };
  });
}
