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

function decode(bytes: Buffer, format: TextFormat, offset: number, more: boolean) {
  try {
    const value = new TextDecoder(format.encoding, { fatal: true, ignoreBOM: true }).decode(bytes, { stream: more });
    // Leave an incomplete SGR sequence for the next page. Offsets count original bytes, not visible text.
    const source = more ? value.replace(/\x1b(?:\[[0-9;:]*)?$/u, '') : value;
    const text = source.replace(/\x1b\[[0-9;:]*m/gu, '');
    if (binaryControls.test(text) || (more && !source)) return;
    return { text, nextOffset: more ? endOffset(source, format, offset) : null };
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
  use: (file: FileHandle, format: TextFormat, sample: Buffer, page: { text: string; nextOffset: number | null }) => Promise<T> | T) {
  const file = await open(path, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
  try {
    const entry = await file.stat();
    if (!entry.isFile() || entry.size !== size) return;
    const sample = await readAt(file, 0, Math.min(size, fullTextThreshold));
    // PDFs may start with several kilobytes of ASCII before their binary streams.
    if (sample.subarray(0, 5).toString('latin1') === '%PDF-') return;
    const format = formatOf(sample);
    const page = decode(sample.subarray(format.bom), format, format.bom, size > sample.length);
    if (page) return await use(file, format, sample, page);
  } finally {
    await file.close();
  }
}

export function textPreview(path: string, size: number) {
  return withTextFile(path, size, (_file, format, sample, page) => {
    if (size < fullTextThreshold) return page;
    return decode(sample.subarray(format.bom, previewBytes), format, format.bom, true);
  });
}

function endOffset(text: string, format: TextFormat, offset: number) {
  return offset + (format.encoding === 'utf-8' ? Buffer.byteLength(text, 'utf8') : text.length * 2);
}

export function readTextPage(path: string, size: number, offset: number) {
  return withTextFile(path, size, async (file, format, _sample, page) => {
    if (offset === 0) return page;
    const start = Math.max(offset, format.bom);
    const bytes = await readAt(file, start, Math.min(size - start, readBytes));
    return decode(bytes, format, start, start + bytes.length < size);
  });
}
