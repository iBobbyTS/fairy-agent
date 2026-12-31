import { isOutputDigest, isSafeFilename, isTransferBytes } from '../../executor/client.mjs';
import { Readable } from 'node:stream';
import type { FileAttachmentRef } from '../../../../packages/runtime/attachments.mjs';
import { extname } from 'node:path';
import { buffer } from 'node:stream/consumers';
import { verifyDocument } from './documents.mjs';
import { reference, validateOutputs, type Output } from '../../../../packages/runtime/execution-files.mjs';
import type { ChatFile, createFiles } from './files.mjs';
import { HttpError } from './http.mjs';
import type { createResourceLibrary } from './resource-library.mjs';
import type { Producer } from './resource-catalog.mjs';

export { artifactItems, type Output } from '../../../../packages/runtime/execution-files.mjs';
export type PublishedFile = ChatFile & { version: number };

export { reference };

// Keep UI delivery order in fileIds; only host-published revisions can identify a resource for compaction.
export function resourceByRevision(artifacts: readonly ReturnType<typeof reference>[]) {
  return Object.fromEntries(artifacts.map(item => [item.revision_id, item.resource_id]));
}

export function outputDeclarations(items: Output[]) {
  return validateOutputs(items, message => new HttpError(400, message));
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
    throw new HttpError(400, `Output check failed for ${name}: ${error instanceof Error ? error.message : 'Unknown error.'} ` +
      'No files published. Correct the output and retry with the requested limits.');
  }
}

export interface PythonOutput { declaration: Output; data: Buffer }
type StagedOutput = { declaration: Output; ref: FileAttachmentRef };

// The manifest is bounded by six safe basenames, digests and display titles. Stream the concatenated
// file bodies into the immutable attachment store, without buffering large deliveries in memory.
export async function stageExecutionBatch(files: ReturnType<typeof createFiles>, encoded: string,
  data: AsyncIterable<Buffer>, signal: AbortSignal): Promise<StagedOutput[]> {
  const invalid = () => new HttpError(400, 'Invalid execution batch. No files published.');
  let manifest;
  try { manifest = JSON.parse(Buffer.from(encoded, 'base64url').toString()); } catch { throw invalid(); }
  if (!Array.isArray(manifest) || !manifest.length || manifest.length > 6 || manifest.some(item =>
    !isSafeFilename(item?.declaration?.name) || !isTransferBytes(item.bytes) || !isOutputDigest(item.sha256))) throw invalid();
  const declarations = outputDeclarations(manifest.map(item => item.declaration));
  const source = data[Symbol.asyncIterator]();
  let pending: Buffer = Buffer.alloc(0);
  async function* take(bytes: number) {
    while (bytes) {
      signal.throwIfAborted();
      if (!pending.length) {
        const next = await source.next();
        if (next.done) throw invalid();
        pending = next.value;
      }
      const chunk = pending.subarray(0, bytes);
      pending = pending.subarray(chunk.length);
      bytes -= chunk.length;
      yield chunk;
    }
  }
  const staged = [];
  for (const [index, declaration] of declarations.entries()) {
    const { bytes, sha256 } = manifest[index];
    const ref = await files.stageOutput(declaration.name, take(bytes), signal);
    if (ref.bytes !== bytes || ref.attachmentId !== 'sha256:' + sha256) throw invalid();
    staged.push({ ref, declaration });
  }
  if (pending.length || !(await source.next()).done) throw invalid();
  return staged;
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
  function publish(ref: FileAttachmentRef, output: Output, actor: 'chat' | 'ambient', producer: Producer, id?: string) {
    const file = files.saveOutput(ref, id, output.base_revision_id, actor, producer, title(output));
    return { ...file, version: library.revisions(file.resourceId).files.length };
  }
  function publishBatch(staged: StagedOutput[], actor: 'chat' | 'ambient', producer: Producer, signal: AbortSignal) {
    signal.throwIfAborted();
    // No await between validating every base and registering the batch: a late conflict must not
    // publish earlier members. Never trust a title resolved before staging or rendering.
    for (const item of staged) title(item.declaration);
    return staged.map(({ ref, declaration }) => publish(ref, declaration, actor, producer));
  }
  async function publishPython(outputs: PythonOutput[], actor: 'chat' | 'ambient', signal: AbortSignal) {
    const staged = [];
    for (const { declaration, data } of outputs) {
      const ref = await files.stageOutput(declaration.name, Readable.from([data]), signal);
      staged.push({ ref, declaration });
    }
    return publishBatch(staged, actor, 'run_python', signal);
  }
  async function deliverNative(staged: StagedOutput[], signal: AbortSignal) {
    const checks = await checkOutputs(staged.map(({ declaration, ref }) => ({
      declaration, title: title(declaration), bytes: ref.bytes, open: async () => files.readStaged(ref, signal),
    })), signal, process.env.CHAT_DOCUMENT_SOCKET);
    const saved = publishBatch(staged, 'ambient', 'run_container', signal);
    return { checks, saved };
  }
  return { outputTitle, title, publish, publishPython, deliverNative };
}
