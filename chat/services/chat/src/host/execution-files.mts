import { extname } from 'node:path';
import { buffer } from 'node:stream/consumers';
import { verifyDocument } from './documents.mjs';
import { fileIdPattern, type ChatFile, type createFiles } from './files.mjs';
import { HttpError } from './http.mjs';
import type { createResourceLibrary } from './resource-library.mjs';
import type { Producer } from './resource-catalog.mjs';

export type Output = { name: string; title?: string; base_revision_id?: string; allow_empty?: boolean; min_pages?: number; max_pages?: number };
export type PublishedFile = ChatFile & { version: number };
export const outputItems = {
  type: 'object', additionalProperties: false, properties: {
    name: { type: 'string', required: true, description: 'ASCII basename in the execution directory.' },
    title: { type: 'string', description: 'Display filename with extension. Defaults to the previous filename or name.' },
    base_revision_id: { type: 'string', description: 'Current file revision to update. Omit to create a separate file. A stale base is refused.' },
    allow_empty: { type: 'boolean', description: 'Only for user-requested lists that may be empty. Name and title must both use .txt, .log or .jsonl.' },
    min_pages: { type: 'integer', description: 'Minimum rendered pages (DOCX, XLSX or PDF). For an exact count set both page limits.' },
    max_pages: { type: 'integer', description: 'Maximum rendered pages (DOCX, XLSX or PDF). Set when the user requests a page limit.' },
  },
} as const;

export const artifactItems = {
  type: 'object', additionalProperties: false, properties: {
    resource_id: { type: 'string', required: true }, revision_id: { type: 'string', required: true },
    title: { type: 'string', required: true }, version: { type: 'integer', required: true }, bytes: { type: 'integer', required: true },
  },
} as const;

export function reference(file: PublishedFile) {
  return { resource_id: file.resourceId!, revision_id: file.id, title: file.name, version: file.version, bytes: file.bytes };
}

// Keep UI delivery order in fileIds; only host-published revisions can identify a resource for compaction.
export function resourceByRevision(artifacts: readonly ReturnType<typeof reference>[]) {
  return Object.fromEntries(artifacts.map(item => [item.revision_id, item.resource_id]));
}

export function outputDeclarations(items: (Output | string)[], { checks = false } = {}) {
  const fields = ['name', 'title', 'base_revision_id'];
  if (checks) fields.push('allow_empty', 'min_pages', 'max_pages');
  const names = new Set<string>();
  const bases = new Set<string>();
  return items.map(item => {
    const output = typeof item === 'string' ? { name: item } : item;
    if (!output || typeof output.name !== 'string' || !output.name || names.has(output.name) ||
        Object.keys(output).some(key => !fields.includes(key))) {
      throw new HttpError(400, 'Declare each output filename once.');
    }
    const { min_pages: min, max_pages: max } = output;
    if ([min, max].some(n => n !== undefined && (!Number.isSafeInteger(n) || n < 1 || n > 1000)) ||
        (min !== undefined && max !== undefined && min > max)) {
      throw new HttpError(400, 'Choose ordered page limits between 1 and 1000.');
    }
    const { title, base_revision_id: base } = output;
    if (title !== undefined && (typeof title !== 'string' || !title.trim() || title.length > 240 || /[\x00-\x1f/\\]/.test(title) || title === '.' || title === '..')) {
      throw new HttpError(400, 'Use a valid output title.');
    }
    if (base !== undefined && (typeof base !== 'string' || !fileIdPattern.test(base) || bases.has(base))) {
      throw new HttpError(400, 'Choose a distinct current revision for each output.');
    }
    names.add(output.name);
    if (base) bases.add(base);
    return output;
  });
}

interface Candidate {
  declaration: Output;
  title: string;
  bytes: number;
  open: () => Promise<AsyncIterable<Buffer>>;
}

// A cheap failure rejects the batch. Only reorder checks, never reports or publication.
export async function checkOutputs(files: Candidate[], signal: AbortSignal, socket: string | undefined,
  authorize?: () => Promise<void>) {
  const jobs = files.map((file, index) => {
    const extensions = [file.title, file.declaration.name].map(value => extname(value.trim()).slice(1).toLowerCase());
    const kind = extensions.find(ext => ['docx', 'xlsx', 'pdf'].includes(ext));
    return { file, index, extensions, kind, render: Boolean(kind && file.bytes) };
  });
  const checks: string[] = [];
  // Native execution authorizes the initial batch before resolving its titles.
  // Recheck after each async check, before opening the next output.
  jobs.sort((a, b) => Number(a.render) - Number(b.render));
  for (const [position, job] of jobs.entries()) {
    if (position > 0 && authorize) await authorize();
    checks[job.index] = await checkOutput(job.file, job.extensions, job.kind, signal, socket);
  }
  return checks;
}

async function checkOutput({ declaration: output, bytes, open }: Candidate, extensions: string[], kind: string | undefined,
  signal: AbortSignal, socket: string | undefined) {
  signal.throwIfAborted();
  const { name, min_pages: min, max_pages: max } = output;
  try {
    if (!bytes) {
      if (output.allow_empty === true && min === undefined && max === undefined &&
          extensions.every(ext => ['txt', 'log', 'jsonl'].includes(ext))) {
        return `Empty text file: ${name}.`;
      }
      throw new Error('Empty file.');
    }
    if (kind) {
      const report = await verifyDocument(socket, kind, bytes, open, signal);
      const summary = JSON.stringify(report);
      if (report.errors.length) throw new Error(summary);
      if ((min !== undefined && report.pageCount < min) || (max !== undefined && report.pageCount > max)) {
        throw new Error(`Rendered page count: ${report.pageCount}; expected ${min ?? 1}–${max ?? 1000}. ${summary}`);
      }
      const alternate = report.structure.fontProbe?.pageCount;
      if (alternate !== undefined && ((min !== undefined && alternate < min) || (max !== undefined && alternate > max))) {
        throw new Error(`Font substitution produced ${alternate} pages. Adjust spacing or use the fallback explicitly. ${summary}`);
      }
      return `Document check ${name}: ${summary}`;
    }
    if (min !== undefined || max !== undefined) throw new Error('Page limits require a DOCX, XLSX or PDF.');
    if (extensions.includes('json') && bytes <= 2 * 1024 * 1024) {
      const data = await buffer(await open());
      try { JSON.parse(data.toString('utf8').replace(/^\uFEFF/, '')); } catch { throw new Error('Invalid JSON.'); }
      return `JSON syntax checked: ${name}.`;
    }
    // Unknown formats still get the nonempty check and the normal transfer integrity checks.
    return `Nonempty file: ${name} (${bytes} bytes).`;
  } catch (error) {
    signal.throwIfAborted();
    throw new Error(`Output check failed for ${name}: ${error instanceof Error ? error.message : 'Unknown error.'} ` +
      'No files published. Correct the output and retry with the requested limits.');
  }
}

// Staging may take minutes. Check the base after staging, synchronously with the catalog write.
export function executionPublisher(files: ReturnType<typeof createFiles>, library: ReturnType<typeof createResourceLibrary>) {
  function outputTitle(output: Output) {
    return output.title ?? (output.base_revision_id ? files.info(output.base_revision_id).name : output.name);
  }
  function title(output: Output) {
    const base = output.base_revision_id;
    if (base) library.replaceable(base);
    return outputTitle(output);
  }
  return {
    outputTitle,
    title,
    publish(ref: Parameters<typeof files.saveOutput>[0], output: Output, actor: 'chat' | 'ambient', producer: Producer, id?: string) {
      const file = files.saveOutput(ref, id, output.base_revision_id, actor, producer, title(output));
      return { ...file, version: library.revisions(file.resourceId!).files.length };
    },
  };
}
