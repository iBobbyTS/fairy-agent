import { HttpError } from './http.mjs';
import { isSafeFilename } from '../../executor/client.mjs';
import { pythonParameters, outputGuidance, renderDelivery } from '../../../../packages/runtime/execution-files.mjs';
import { artifactItems, checkOutputs, outputDeclarations, reference, resourceByRevision,
  type Output, type PublishedFile, type PythonOutput } from './execution-files.mjs';
import { request } from 'node:http';
import { Readable } from 'node:stream';
import { fileIdPattern } from './files.mjs';
import { displayTableFilename, isDisplayTables, maxDisplayTableBytes, type DisplayTable } from './display-table.mjs';
import { defineTool } from '../../../../packages/runtime/tools.mjs';

export const PYTHON_TOOL = 'run_python';
export const PYTHON_DELIVERY = 'chat-python-deliveries';

interface SandboxResult {
  ok: boolean;
  stdout: string;
  stderr: string;
  reason?: string;
  files?: TransferFile[];
  tables?: DisplayTable[];
}

interface TransferFile { name: string; data: string }
export const maxSandboxFileBytes = 2 * 1024 * 1024;

export function run(socketPath: string, input: { code: string; inputs: TransferFile[]; outputs: string[] }, signal: AbortSignal): Promise<SandboxResult> {
  if (!input.outputs.every(isSafeFilename) || input.inputs.some(file => !isSafeFilename(file.name)) ||
      input.outputs.includes(displayTableFilename) || input.inputs.some(file => file.name === displayTableFilename)) {
    throw new HttpError(400, 'Choose ordinary filenames.');
  }
  if (new Set(input.inputs.map(file => file.name)).size !== input.inputs.length) {
    throw new HttpError(400, 'Choose distinct input aliases.');
  }
  const body = JSON.stringify(input);
  return new Promise((resolve, reject) => {
    const req = request({
      socketPath, path: '/python', method: 'POST',
      headers: { 'Content-Type': 'application/json', 'Content-Length': Buffer.byteLength(body) },
      signal: AbortSignal.any([signal, AbortSignal.timeout(6500)]),
    }, res => {
      let size = 0;
      const chunks: Buffer[] = [];
      res.on('data', (chunk: Buffer) => {
        size += chunk.length;
        if (size > Math.ceil(maxSandboxFileBytes * 4 / 3) + 128 * 1024 + maxDisplayTableBytes) req.destroy(new Error('Sandbox response exceeded its limit.'));
        else chunks.push(chunk);
      });
      res.once('error', reject);
      res.once('end', () => {
        try {
          const result = JSON.parse(Buffer.concat(chunks).toString());
          if (res.statusCode === 503) throw new Error('The Python sandbox is busy. Try again shortly.');
          if (res.statusCode !== 200 || typeof result?.ok !== 'boolean' ||
              typeof result.stdout !== 'string' || typeof result.stderr !== 'string' ||
              (!result.ok && typeof result.reason !== 'string') || (result.files !== undefined && !Array.isArray(result.files)) ||
              (result.tables !== undefined && (!result.ok || !isDisplayTables(result.tables)))) {
            throw new Error('The Python sandbox returned an invalid result.');
          }
          const remaining = new Set(input.outputs);
          for (const file of result.files ?? []) {
            if (!remaining.delete(file?.name)) throw new HttpError(400, 'Unexpected Python output.');
          }
          resolve(result);
        } catch (error) {
          reject(error);
        }
      });
    });
    req.once('error', () => reject(new Error('The Python sandbox is unavailable or the run was cancelled.')));
    req.end(body);
  });
}

interface PythonPublisher {
  validateOutput(output: Output): string | void;
  exportBatch(outputs: PythonOutput[], signal: AbortSignal, sessionId?: string): Promise<PublishedFile[]>;
}

// Chat and Ambient use the same sandbox, validator and publication barrier. Only the input source,
// destination metadata and optional Chat display tables differ.
async function deliverPython(result: SandboxResult, declared: Output[], files: PythonPublisher | undefined,
  signal: AbortSignal, sessionId?: string) {
  const output = [result.stdout, result.stderr && 'stderr:\n' + result.stderr].filter(Boolean).join('\n');
  if (!result.ok) throw new HttpError(400, [result.reason, output].filter(Boolean).join('\n'));
  if ((result.files?.length ?? 0) !== declared.length) throw new HttpError(400, 'Missing declared output. No files published.');
  const deliveries: string[] = [];
  const saved: PublishedFile[] = [];
  if (declared.length) {
    if (!files) throw new Error('Chat file storage is unavailable.');
    let total = 0;
    const pending = (result.files ?? []).map(item => {
      const declaration = declared.find(entry => entry.name === item.name)!;
      const title = files.validateOutput(declaration) ?? declaration.title ?? item.name;
      const data = Buffer.from(typeof item.data === 'string' ? item.data : '', 'base64');
      total += data.length;
      if (data.toString('base64') !== item.data || total > maxSandboxFileBytes) {
        throw new HttpError(400, 'Invalid Python output. No files published.');
      }
      return { declaration, title, data, bytes: data.length, open: async () => Readable.from([data]) };
    });
    const checks = await checkOutputs(pending, signal, process.env.CHAT_DOCUMENT_SOCKET);
    signal.throwIfAborted();
    saved.push(...await files.exportBatch(pending, signal, sessionId));
    for (const [index, file] of saved.entries()) deliveries.push(checks[index], `Delivered ${file.name} (revision ${file.id}).`);
    deliveries.push('Read a delivered file with artifact_read and its ID.');
  }
  return { output, deliveries, artifacts: saved.map(reference) };
}

export function pythonTool(socketPath: string, files?: PythonPublisher & {
  input(sessionId: string, ids: string[]): Promise<TransferFile[]>;
}, publishTables?: (tables: DisplayTable[]) => string) {
  return defineTool({
    name: PYTHON_TOOL,
    description: 'Run Python 3.14 for calculations and in-memory data analysis. Each call is fresh: standard library only, no pip, network, Pillow, openpyxl, or matplotlib. /work is empty except for files explicitly passed in inputs (2 MiB total per direction). Use run_container when available for images, spreadsheets, plots, larger files, and packages. Print short results to stdout. To show a table directly in the chat, use `from fairy_display import display_table` and `display_table(rows, columns=[...], title="...")` with up to 200 rows and 32 columns. If you already have a pandas-style DataFrame, use `display_dataframe(frame, title="...")` from the same module. Do not repeat tables displayed by Python in your answer. Pass accessible file revision IDs with aliases to read them under /work. Write final files under /work and declare them in outputs. Other files and variables disappear after the call. ' + outputGuidance,
    parameters: pythonParameters,
    output: {
      schema: { type: 'object', properties: { text: { type: 'string', required: true }, tableId: { type: 'string' }, artifacts: { type: 'array', items: artifactItems, required: true } },
        additionalProperties: false },
      render: renderDelivery,
      presentationMeta: (_args, result) => ({
        kind: PYTHON_DELIVERY, fileIds: result.artifacts.map(item => item.revision_id),
        resourceByRevision: resourceByRevision(result.artifacts), ...(result.tableId && { tableId: result.tableId }),
      }),
    },
    async execute({ code, inputs = [], outputs = [] }, { signal, agent }) {
      if (!code.trim() || code.includes('\0') || Buffer.byteLength(code) > 32 * 1024) {
        throw new HttpError(400, 'Enter Python source up to 32 KiB without null bytes.');
      }
      if (inputs.length > 6 || outputs.length > 6) throw new HttpError(400, 'Select up to six input and six output files.');
      const declared = outputDeclarations(outputs);
      const ids = inputs.map(item => item.revision_id);
      if (ids.some(id => !fileIdPattern.test(id)) || (ids.length && (!files || !agent))) throw new Error('Choose valid file revision IDs.');
      const transferred = ids.length && files && agent ? await files.input(agent.id, ids) : [];
      for (const [i, item] of inputs.entries()) transferred[i].name = item.alias;
      const result = await run(socketPath, { code, inputs: transferred, outputs: declared.map(item => item.name) }, signal);
      const { output, deliveries, artifacts } = await deliverPython(result, declared, files, signal, agent?.id);
      let tableId: string | undefined;
      let tableSummary = '';
      const count = result.tables?.length ?? 0;
      if (count && result.tables && publishTables) {
        signal.throwIfAborted();
        tableId = publishTables(result.tables);
        tableSummary = count === 1 ? 'Displayed 1 table in the chat.' : `Displayed ${count} tables in the chat.`;
      }
      return { artifacts, text: [output, tableSummary, ...deliveries].filter(Boolean).join('\n') || 'Python finished without output.',
        ...(tableId && { tableId }) };
    },
  });
}

// One Python step for a product without a file store of its own. It has the limits and the checks of the Chat tool,
// with the shared library in place of the chat's files, and returns no display tables: only text and delivered files.
export async function pythonStep(socketPath: string, options: PythonPublisher & {
  code: unknown;
  // A library file by ID, with the name it enters /work under.
  inputs: { id: string; name: string }[];
  outputs: Output[];
  readInput(id: string): Promise<{ name: string; data: Buffer }>;
}, signal: AbortSignal): Promise<{ text: string; fileIds: string[]; artifacts: ReturnType<typeof reference>[] }> {
  const { code, inputs, outputs } = options;
  if (typeof code !== 'string' || !code.trim() || code.includes('\0') || Buffer.byteLength(code) > 32 * 1024) {
    throw new HttpError(400, 'Enter Python source up to 32 KiB without null bytes.');
  }
  if (!Array.isArray(inputs) || !Array.isArray(outputs) || inputs.length > 6 || outputs.length > 6) {
    throw new HttpError(400, 'Select up to six input and six output files.');
  }
  const declared = outputDeclarations(outputs);
  const transferred: TransferFile[] = [];
  let total = 0;
  for (const item of inputs) {
    if (!item || !fileIdPattern.test(item.id) || typeof item.name !== 'string') throw new HttpError(400, 'Choose file IDs from the shared library.');
    const file = await options.readInput(item.id);
    total += file.data.length;
    if (total > maxSandboxFileBytes) throw new HttpError(400, 'Python inputs can total up to 2 MiB.');
    transferred.push({ name: item.name, data: file.data.toString('base64') });
  }
  const result = await run(socketPath, { code, inputs: transferred, outputs: declared.map(item => item.name) }, signal);
  const { output, deliveries, artifacts } = await deliverPython(result, declared, options, signal);
  const text = [output, ...deliveries].filter(Boolean).join('\n') || 'Python finished without output.';
  return { text, fileIds: artifacts.map(item => item.revision_id), artifacts };
}
