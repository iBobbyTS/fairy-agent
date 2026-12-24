import type { IncomingMessage, ServerResponse } from 'node:http';
import { Readable } from 'node:stream';
import type { Context } from '@deepseek-ai/cordis';
import type { AgentHandle } from '@deepseek-ai/dsh-agent';
import type { ChatFile } from './files.mjs';
import { sidecar, SidecarError } from './sidecar.mjs';
import { HttpError } from './http.mjs';

const maxOffice = 32 * 1024 * 1024;
const maxPdf = 64 * 1024 * 1024;
const office = /\.(docx|xlsx|pptx)$/i;
export const structuredDocument = (name: string) => office.test(name) || /\.pdf$/i.test(name);
type MediaKind = 'image' | 'audio' | 'video';
export function previewKind({ name, mediaType }: ChatFile): MediaKind | 'pdf' | 'office' | 'text' | 'unknown' {
  if (office.test(name)) return 'office';
  if (mediaType === 'application/pdf' || /\.pdf$/i.test(name)) return 'pdf';
  const family = mediaType.split('/')[0];
  return family === 'image' || family === 'audio' || family === 'video' || family === 'text' ? family : 'unknown';
}

type Options = DocumentLocation & { action: string; cursor?: number; kind?: MediaKind; visual?: boolean };
type ReadFile = (file: ChatFile) => Promise<Buffer>;
type StreamFile = (file: ChatFile) => Readable;
export type DocumentSource = { file: ChatFile; read: ReadFile; stream?: StreamFile };
// A located read of a structured document: a PDF page or slide, an Excel sheet and range, an embedded image, a page region.
export type DocumentLocation = { page?: number; offset?: number; image?: number; bbox?: number[]; sheet?: string; range?: string; ocr?: boolean;
  atSeconds?: number; transcribe?: boolean };
export type DocumentChunks = {
  items?: { location: string; text: string }[];
  error?: string;
  partial?: boolean;
  next?: number | null;
  pageCount?: number;
  pages?: { page: number; status: 'text' | 'ocr' | 'empty' | 'ocr_failed' | 'truncated' }[];
};

function checkSize(bytes: number, isPdf: boolean) {
  if (bytes > (isPdf ? maxPdf : maxOffice)) {
    throw new Error(`Document processing accepts ${isPdf ? 'PDF files of at most 64 MiB' : 'Office files of at most 32 MiB'}.`);
  }
}

// Delivery runs before the file has a catalog ID. Do not cache it as an indexed attachment.
export async function verifyDocument(socket: string | undefined, kind: string, bytes: number,
  open: () => Promise<AsyncIterable<Buffer>>, signal: AbortSignal) {
  checkSize(bytes, kind === 'pdf');
  if (!socket) throw new Error('Document verification is unavailable.');
  const stream = Readable.from(await open());
  let report;
  try {
    const headers = { 'x-document-options': Buffer.from(JSON.stringify({ action: 'verify' })).toString('base64url') };
    const response = await sidecar(socket, '/document', { stream, bytes }, AbortSignal.any([signal, AbortSignal.timeout(58_000)]),
      { limit: 16 * 1024, headers });
    report = JSON.parse(response.toString());
  } catch (error) {
    signal.throwIfAborted();
    if (error instanceof SidecarError && error.status === 503) throw error;
    throw new Error('Document verification could not complete. Check the file format, complexity and service availability.');
  } finally {
    stream.destroy();
  }
  if (typeof report?.error === 'string') throw new Error(report.error);
  if (report?.kind !== kind || !Number.isSafeInteger(report.pageCount) || report.pageCount < 1 || report.pageCount > 1000 ||
      !report.structure || typeof report.structure !== 'object' || !Array.isArray(report.errors) ||
      !Array.isArray(report.renderedPages) || !report.renderedPages.includes(1) || !report.renderedPages.includes(report.pageCount)) {
    throw new Error(`Expected a ${kind.toUpperCase()} verification report. Check the file extension and document service version.`);
  }
  return report;
}

export function createDocuments(socket: string, ctx: Context) {
  async function run(file: ChatFile, read: ReadFile, options: Options, signal: AbortSignal, stream?: StreamFile) {
    const isPdf = /\.pdf$/i.test(file.name);
    if (options.action === 'media' && file.bytes > maxPdf) {
      throw new HttpError(413, 'Media reads accept up to 64 MiB. Use run_container and ffmpeg to extract a smaller sample.');
    }
    if (options.action !== 'media') checkSize(file.bytes, isPdf);
    const requestSignal = AbortSignal.any([signal, AbortSignal.timeout(58_000)]);
    const limit = options.action === 'preview' ? maxOffice : 12 * 1024 * 1024;
    const headers: Record<string, string> = { 'x-document-options': Buffer.from(JSON.stringify(options)).toString('base64url') };
    const cacheable = isPdf && options.action === 'index' && file.bytes > 0 &&
      /^[a-f0-9-]{36}$/.test(file.id);
    if (cacheable) {
      headers['x-document-source'] = `${file.id}:${file.bytes}`;
      if (options.cursor) {
        // A stopped or restarted sidecar may have discarded its previous input.
        // Looking up the temp copy first avoids sending the whole PDF for each batch.
        try {
          return await sidecar(socket, '/document', Buffer.alloc(0), requestSignal, {
            limit, headers: { ...headers, 'x-document-reuse': '1' },
          });
        } catch (error) {
          if (!(error instanceof SidecarError) || error.status !== 409) throw error;
        }
      }
    }
    requestSignal.throwIfAborted();
    return sidecar(socket, '/document', stream ? { stream: stream(file), bytes: file.bytes } : await read(file),
      requestSignal, { limit, headers });
  }

  async function parse(file: ChatFile, read: ReadFile, options: Options, signal: AbortSignal, stream?: StreamFile) {
    const result = JSON.parse((await run(file, read, options, signal, stream)).toString());
    if (typeof result.error === 'string') throw new Error(result.error);
    return result;
  }

  // Attachment IDs are local to a DSH host. Only the authenticated peer receives encoded pixels.
  async function pixels(image: string, name: string, inline: boolean) {
    if (inline) return { imageData: image };
    return { image: await ctx.attachments.saveImage({ mediaType: 'image/png', data: Buffer.from(image, 'base64'), name }) };
  }

  return {
    async media(source: DocumentSource, kind: MediaKind, location: DocumentLocation, signal: AbortSignal,
      visual: boolean, inline: boolean) {
      const { atSeconds = 0, transcribe, ocr } = location;
      const { image, media, streams, durationSeconds, frameText, transcript, sampleSeconds, nextSeconds, visualUnavailable, speechUnavailable } =
        await parse(source.file, source.read, { action: 'media', kind, visual, atSeconds, transcribe, ocr }, signal, source.stream)
          .catch(error => {
            signal.throwIfAborted();
            if (error instanceof HttpError) throw error;
            if (error instanceof SidecarError && error.status === 503) throw new HttpError(503, error.message);
            throw new HttpError(422, 'Cannot decode this media sample. Check at_seconds or inspect the file with ffprobe in run_container.');
          });
      return { media, streams, durationSeconds, atSeconds, frameText, transcript, sampleSeconds, nextSeconds, visualUnavailable, speechUnavailable,
        ...(visual && image ? await pixels(image, 'sample.png', inline) : {}) };
    },
    async index(file: ChatFile, read: ReadFile, signal: AbortSignal, { cursor = 0 }: { cursor?: number } = {},
      stream?: StreamFile): Promise<DocumentChunks> {
      if (!Number.isSafeInteger(cursor) || cursor < 0) throw new Error('Invalid document index cursor.');
      const result: DocumentChunks & { kind?: string } = await parse(file, read, { action: 'index', cursor }, signal, stream);
      if (result.kind === 'pdf' && result.pageCount === undefined) {
        throw new Error('Update the document service before indexing PDF files in batches.');
      }
      if (result.next !== undefined && result.next !== null &&
          (!Number.isSafeInteger(result.next) || result.next <= cursor)) {
        throw new Error('The document service returned an invalid index cursor.');
      }
      return result;
    },
    async preview(req: IncomingMessage, res: ServerResponse, file: ChatFile, read: ReadFile, authorize?: () => void, stream?: StreamFile) {
      if (!office.test(file.name)) throw new HttpError(415, 'File is not an Office document.');
      const cancel = new AbortController();
      res.once('close', () => cancel.abort());
      try {
        const data = await run(file, read, { action: 'preview' }, cancel.signal, stream);
        authorize?.();
        if (!data.subarray(0, 5).equals(Buffer.from('%PDF-'))) throw new Error('Invalid preview.');
        res.writeHead(200, { 'content-type': 'application/pdf', 'content-length': data.length,
          'content-disposition': 'inline', 'cache-control': 'no-store', 'x-content-type-options': 'nosniff' });
        if (req.method === 'HEAD') res.end();
        else res.end(data);
      } catch (error) {
        if (error instanceof HttpError) throw error;
        if (!res.destroyed) throw new HttpError(422, 'Office preview is unavailable.');
      }
    },
    // Whether the route can inspect an image. Viewing PDF images and regions is refused otherwise.
    async viewable(agent: AgentHandle['agent'] | undefined, signal: AbortSignal) {
      if (!agent) return false;
      const selection = agent.session.requestHeader()?.config ?? agent.options;
      const model = selection.provider && selection.model
        ? await ctx.llm.resolveModelInfo(selection.provider, selection.model, signal) : undefined;
      return Boolean(model?.inputModalities?.includes('image'));
    },
    // One located place in a PDF, Word, Excel or PowerPoint file: a page or slide, a cell range, an embedded image or
    // a region of a page. The caller authorizes the file before and after.
    async read(source: DocumentSource, location: DocumentLocation, signal: AbortSignal, imageModel = true, inline = false) {
      const { page = 1, offset = 0, image: imageNumber = 1, sheet = '', range = '', bbox } = location;
      if (!Number.isSafeInteger(page) || page < 1 || page > 1000 || !Number.isSafeInteger(offset) ||
        offset < 0 || offset > 100_000 || !Number.isSafeInteger(imageNumber) || imageNumber < 1 || imageNumber > 100 ||
        sheet.length > 100 || range.length > 40 || (bbox && (bbox.length !== 4 || bbox.some(value => !Number.isFinite(value))))) {
        throw new Error('Use a valid page, image, range or offset.');
      }
      const action = bbox ? 'region' : location.image !== undefined ? 'image' : 'read';
      if (action !== 'read' && !imageModel) throw new Error('Choose an image-capable model to inspect PDF images.');
      if ((action === 'image' && !location.image) || (action === 'region' && bbox?.length !== 4)) {
        throw new Error('Supply the image number or a four-coordinate PDF bounding box.');
      }
      const { image, ...result } = await parse(source.file, source.read,
        { action, page, offset, image: imageNumber, sheet, range, bbox, ocr: location.ocr }, signal, source.stream);
      const text = JSON.stringify({ file: source.file.name, ...result });
      if (Buffer.byteLength(text) > 96 * 1024) throw new Error('This location is too large. Request a narrower range.');
      if (!image) return { text };
      return { text, ...await pixels(image, 'document-page-' + page + '.png', inline) };
    },
  };
}
