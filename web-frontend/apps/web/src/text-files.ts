// Which files of the library are plain text that the page opens for writing, and how their bytes are read. Markdown
// is rendered as a document is and edited a block at a time. Every other text file is shown as it is, unrendered.

// A file up to this size is read whole, to be shown and written.
export const maxTextBytes = 512 * 1024;
// How much of a file is read to tell whether it is text at all.
export const sampleBytes = 8192;

// Types of files that are text although their type does not say so.
const textTypes = new Set([
  'application/json', 'application/ld+json', 'application/geo+json', 'application/xml', 'application/javascript',
  'application/typescript', 'application/x-yaml', 'application/yaml', 'application/toml', 'application/x-sh',
  'application/xhtml+xml', 'application/sql', 'application/graphql', 'image/svg+xml',
]);
const markdownName = /\.(?:md|markdown)$/i;
// The extensions of text files, lowercased. A name without an extension is one itself, as "README" and "Makefile".
const textNames = new Set([
  'txt', 'text', 'log', 'csv', 'tsv', 'json', 'jsonl', 'json5', 'jsonc', 'yaml', 'yml', 'toml', 'ini', 'cfg', 'conf',
  'config', 'properties', 'env', 'xml', 'svg', 'html', 'htm', 'xhtml', 'css', 'scss', 'less', 'js', 'mjs', 'cjs', 'jsx',
  'ts', 'tsx', 'mts', 'cts', 'py', 'pyi', 'rb', 'go', 'rs', 'java', 'kt', 'kts', 'swift', 'c', 'h', 'cc', 'cpp', 'cxx',
  'hpp', 'hh', 'cs', 'sh', 'bash', 'zsh', 'fish', 'ps1', 'psm1', 'sql', 'graphql', 'gql', 'vue', 'svelte', 'astro',
  'tex', 'bib', 'rst', 'org', 'adoc', 'diff', 'patch', 'eml', 'ics', 'vcf', 'lock', 'gitignore', 'gitattributes',
  'dockerfile', 'makefile', 'license', 'readme', 'editorconfig', 'npmrc', 'prettierrc', 'eslintrc', 'babelrc',
]);
const binaryNames = new Set([
  'png', 'jpg', 'jpeg', 'gif', 'webp', 'avif', 'ico', 'bmp', 'tif', 'tiff', 'heic', 'psd', 'pdf', 'zip', 'gz', 'tgz',
  'tar', '7z', 'rar', 'bz2', 'xz', 'zst', 'doc', 'docx', 'xls', 'xlsx', 'ppt', 'pptx', 'odt', 'ods', 'odp', 'mp3',
  'wav', 'm4a', 'ogg', 'opus', 'flac', 'aac', 'mp4', 'webm', 'mov', 'ogv', 'woff', 'woff2', 'ttf', 'otf', 'eot',
  'exe', 'dll', 'so', 'dylib', 'class', 'jar', 'wasm', 'bin', 'dat', 'db', 'sqlite', 'parquet', 'iso', 'dmg', 'pkg',
]);

export type FileKind = 'markdown' | 'text' | 'binary' | 'unknown';
// What the Chat service can name a file as, and what the page shows a file as: the kind the service states, or the
// kind the page works out from the name and type of a file where an older service states none.
export type PreviewKind = 'pdf' | 'office' | 'image' | 'audio' | 'video' | 'text' | 'unknown';
export type FilePreview = PreviewKind | 'binary';
export type TextEncoding = 'utf-8' | 'utf-16le' | 'utf-16be';
const previewKinds = new Set<PreviewKind>(['pdf', 'office', 'image', 'audio', 'video', 'text', 'unknown']);

// What a file is by its name and by its type, before anything of it is read. The service names a file by its name
// too, so the name decides where the two disagree.
// The extension of a name, lowercased. A name without one is one itself, as "README" and "Makefile" are.
export function extensionOf(name: string) {
  const dot = name.lastIndexOf('.');
  return (dot < 0 ? name : name.slice(dot + 1)).toLowerCase();
}

export function fileKind(name: string, mediaType?: string): FileKind {
  if (markdownName.test(name)) return 'markdown';
  const type = mediaType?.split(';')[0].trim();
  const extension = extensionOf(name);
  // A name that says which text it is comes before the type it was uploaded with, which a rename leaves behind.
  if (textNames.has(extension)) return 'text';
  if (type === 'text/markdown') return 'markdown';
  if (type && (type.startsWith('text/') || textTypes.has(type))) return 'text';
  if (textNames.has(extension)) return 'text';
  if (binaryNames.has(extension)) return 'binary';
  return 'unknown';
}

export function isMarkdown(name: string, mediaType?: string) {
  return fileKind(name, mediaType) === 'markdown';
}

export function declaredPreviewKind(value: unknown): PreviewKind | undefined {
  return typeof value === 'string' && previewKinds.has(value as PreviewKind) ? value as PreviewKind : undefined;
}

// What the page shows a file as when the service states no preview kind (older data): its type first, then the name
// that says which document it is, and what its name and type say about text.
function namedPreview(name: string, mediaType?: string): FilePreview {
  const type = mediaType?.split(';')[0].trim();
  if (type?.startsWith('image/')) return 'image';
  if (type?.startsWith('audio/')) return 'audio';
  if (type?.startsWith('video/')) return 'video';
  if (type === 'application/pdf' || /\.pdf$/i.test(name)) return 'pdf';
  if (/\.(docx|xlsx|pptx)$/i.test(name)) return 'office';
  const kind = fileKind(name, mediaType);
  return kind === 'markdown' || kind === 'text' ? 'text' : kind === 'binary' ? 'binary' : 'unknown';
}

// What the page shows a file as. The service states the kind where it knows it; a kind the service calls unknown is
// read by the page to see whether it is text, also where the name reads like that of a binary file.
export function filePreview(name: string, mediaType?: string, previewKind?: unknown): FilePreview {
  const stated = declaredPreviewKind(previewKind);
  if (stated && stated !== 'unknown') return stated;
  const named = namedPreview(name, mediaType);
  return stated === 'unknown' && named === 'binary' ? 'unknown' : named;
}

const binaryControls = /[\u0000-\u0008\u000b\u000e-\u001f\u007f-\u009f]/u;

// The text of bytes that are text, in the encoding they were read with. A byte order mark stays in the text, so that
// it is written back. Bytes that are not text answer with nothing. A sample of a longer file may end inside a
// character, which is not held against it.
export function decodeText(bytes: Uint8Array, whole = true): {text: string; encoding: TextEncoding} | undefined {
  // A PDF begins with kilobytes that read as text.
  if (bytes.length >= 5 && String.fromCharCode(...bytes.subarray(0, 5)) === '%PDF-') return;
  const encoding = bytes[0] === 0xff && bytes[1] === 0xfe ? 'utf-16le' : bytes[0] === 0xfe && bytes[1] === 0xff ? 'utf-16be' : 'utf-8';
  try {
    return {text: new TextDecoder(encoding, {fatal: true, ignoreBOM: true}).decode(bytes, {stream: !whole}), encoding};
  } catch {
    // Bytes that are not text in their encoding are not read as text.
  }
}

// Text in the encoding and with the byte order mark it was read with, so that a file is written back as it came.
export function encodeText(text: string, encoding: TextEncoding = 'utf-8', bom = false): Uint8Array<ArrayBuffer> {
  if (encoding === 'utf-8') return new TextEncoder().encode((bom ? '\ufeff' : '') + text);
  const bytes = new Uint8Array((bom ? 2 : 0) + text.length * 2);
  let at = 0;
  if (bom) {
    bytes[0] = encoding === 'utf-16le' ? 0xff : 0xfe;
    bytes[1] = encoding === 'utf-16le' ? 0xfe : 0xff;
    at = 2;
  }
  for (let index = 0; index < text.length; index++, at += 2) {
    const code = text.charCodeAt(index);
    if (encoding === 'utf-16le') { bytes[at] = code & 0xff; bytes[at + 1] = code >>> 8; }
    else { bytes[at] = code >>> 8; bytes[at + 1] = code & 0xff; }
  }
  return bytes;
}

// The text of bytes for showing alone. What is not text in its encoding is shown as well as it can be, and is never
// written back.
export function looseText(bytes: Uint8Array, whole = true): string {
  return decodeText(bytes, whole)?.text ?? new TextDecoder('utf-8', {ignoreBOM: true}).decode(bytes, {stream: !whole});
}

// Whether bytes that neither a name nor a type calls text read as text. A UTF-16 file says so by its byte order mark.
export function readsAsText(sample: Uint8Array): boolean {
  const decoded = decodeText(sample, false);
  return Boolean(decoded && !binaryControls.test(decoded.text));
}

// The line ends a text was written with. They are not what a field of the page keeps, so they are put back on save.
export function lineEnds(text: string): '\r\n' | '\n' {
  return text.includes('\r\n') ? '\r\n' : '\n';
}

export function fileSizeText(bytes: number, language: string) {
  const [value, unit] = bytes < 1024 ? [bytes, 'byte'] : bytes < 1024 * 1024 ? [bytes / 1024, 'kilobyte'] : [bytes / (1024 * 1024), 'megabyte'];
  return new Intl.NumberFormat(language, {style: 'unit', unit, maximumFractionDigits: 1}).format(value);
}
