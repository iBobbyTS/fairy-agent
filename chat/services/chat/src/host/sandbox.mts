import { artifactItems, checkOutputs, outputDeclarations, outputItems, reference, type Output, type PublishedFile } from './execution-files.mjs';
import { request } from 'node:http';
import { Readable } from 'node:stream';
import { DELIVERY_PREFIX, fileIdPattern } from './files.mjs';
import { displayTableFilename, isDisplayTables, maxDisplayTableBytes, type DisplayTable } from './display-table.mjs';
import { defineTool } from '../../../../packages/runtime/tools.mjs';

export const PYTHON_TOOL = 'run_python';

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
  if (input.outputs.includes(displayTableFilename) || input.inputs.some(file => file.name === displayTableFilename)) {
    throw new Error('Choose ordinary filenames.');
  }
  if (new Set(input.inputs.map(file => file.name)).size !== input.inputs.length) {
    throw new Error('Choose distinct input aliases.');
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
              (!result.ok && typeof result.reason !== 'string') ||
              (result.tables !== undefined && (!result.ok || !isDisplayTables(result.tables)))) {
            throw new Error('The Python sandbox returned an invalid result.');
          }
          const remaining = new Set(input.outputs);
          for (const file of result.files ?? []) {
            if (!remaining.delete(file.name)) throw new Error('Unexpected Python output.');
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

export function pythonTool(socketPath: string, files?: {
  input(sessionId: string, ids: string[]): Promise<TransferFile[]>;
  validateOutput(output: Output): string | void;
  export(output: Output, data: Buffer, signal: AbortSignal, sessionId?: string): Promise<PublishedFile>;
}, publishTables?: (tables: DisplayTable[]) => string) {
  return defineTool({
    name: PYTHON_TOOL,
    description: 'Run Python 3.14 for calculations and in-memory data analysis. Each call is fresh: standard library only, no pip, network, Pillow, openpyxl, or matplotlib. /work is empty except for files explicitly passed in inputs (2 MiB total per direction). Use run_container when available for images, spreadsheets, plots, larger files, and packages. Print short results to stdout. To show a table directly in the chat, use `from fairy_display import display_table` and `display_table(rows, columns=[...], title="...")` with up to 200 rows and 32 columns. If you already have a pandas-style DataFrame, use `display_dataframe(frame, title="...")` from the same module. Do not repeat tables displayed by Python in your answer. Pass accessible file revision IDs with aliases to read them under /work. Write final files under /work and declare them in outputs. Other files and variables disappear after the call.',
    parameters: {
      code: { type: 'string', required: true, description: 'Python source to execute, up to 32 KiB.' },
      inputs: { type: 'array', items: { type: 'object', properties: { revision_id: { type: 'string', required: true },
        alias: { type: 'string', required: true } }, additionalProperties: false }, description: 'File revisions and unique ASCII basenames in /work, at most 2 MiB total.' },
      outputs: { type: 'array', items: outputItems, description: 'Only these files in /work are published, at most 2 MiB total.' },
    },
    output: {
      schema: { type: 'object', properties: { text: { type: 'string', required: true }, tableId: { type: 'string' }, artifacts: { type: 'array', items: artifactItems, required: true } },
        additionalProperties: false },
      render: (_args, result) => [{ type: 'text', text: result.artifacts.length ? result.text + '\n' + JSON.stringify({ artifacts: result.artifacts }) : result.text }],
      presentationMeta: (_args, result) => ({ kind: 'chat-python-deliveries', fileIds: result.artifacts.map(item => item.revision_id),
        ...(result.tableId && { tableId: result.tableId }) }),
    },
    async execute({ code, inputs = [], outputs = [] }, { signal, agent }) {
      if (!code.trim() || code.includes('\0') || Buffer.byteLength(code) > 32 * 1024) {
        throw new Error('Enter Python source up to 32 KiB without null bytes.');
      }
      if (inputs.length > 6 || outputs.length > 6) throw new Error('Select up to six input and six output files.');
      const declared = outputDeclarations(outputs, { checks: true });
      const ids = inputs.map(item => item.revision_id);
      if (ids.some(id => !fileIdPattern.test(id)) || (ids.length && (!files || !agent))) throw new Error('Choose valid file revision IDs.');
      const transferred = ids.length && files && agent ? await files.input(agent.id, ids) : [];
      for (const [i, item] of inputs.entries()) transferred[i].name = item.alias;
      const result = await run(socketPath, { code, inputs: transferred, outputs: declared.map(item => item.name) }, signal);
      const output = [result.stdout, result.stderr && 'stderr:\n' + result.stderr].filter(Boolean).join('\n')
        .replaceAll(DELIVERY_PREFIX, 'Python output — ' + DELIVERY_PREFIX);
      if (!result.ok) throw new Error([result.reason, output].filter(Boolean).join('\n'));
      if ((result.files?.length ?? 0) !== declared.length) throw new Error('Missing declared output. No files published.');
      const pending = [];
      for (const item of result.files ?? []) {
        if (!files) throw new Error('Chat file storage is unavailable.');
        const declaration = declared.find(entry => entry.name === item.name)!;
        const title = files.validateOutput(declaration) ?? declaration.title ?? item.name;
        const data = Buffer.from(item.data, 'base64');
        // Buffer tolerates invalid base64. Only the empty string represents a zero-byte output.
        if (!data.length && item.data !== '') throw new Error('Invalid Python output. No files published.');
        pending.push({ declaration, title, data, bytes: data.length, open: async () => Readable.from([data]) });
      }
      const checks = await checkOutputs(pending, signal, process.env.CHAT_DOCUMENT_SOCKET);
      const artifacts = [];
      const deliveries = [];
      for (const [index, { declaration, data }] of pending.entries()) {
        signal.throwIfAborted();
        const saved = await files!.export(declaration, data, signal, agent?.id);
        deliveries.push(checks[index]);
        artifacts.push(reference(saved));
        deliveries.push('Delivered ' + saved.name + ' (revision ' + saved.id + ').');
      }
      if (deliveries.length) deliveries.push('Read a delivered file with artifact_read and its ID.');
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
export async function pythonStep(socketPath: string, options: {
  code: unknown;
  // A library file by ID, with the name it enters /work under.
  inputs: { id: string; name: string }[];
  outputs: (string | Output)[];
  readInput(id: string): Promise<{ name: string; data: Buffer }>;
  validateOutput(output: Output): void;
  exportFile(output: Output, data: Buffer): Promise<PublishedFile>;
}, signal: AbortSignal): Promise<{ text: string; fileIds: string[]; artifacts: ReturnType<typeof reference>[] }> {
  const { code, inputs, outputs } = options;
  if (typeof code !== 'string' || !code.trim() || code.includes('\0') || Buffer.byteLength(code) > 32 * 1024) {
    throw new Error('Enter Python source up to 32 KiB without null bytes.');
  }
  if (!Array.isArray(inputs) || !Array.isArray(outputs) || inputs.length > 6 || outputs.length > 6) {
    throw new Error('Select up to six input and six output files.');
  }
  const declared = outputDeclarations(outputs);
  const transferred: TransferFile[] = [];
  let total = 0;
  for (const item of inputs) {
    if (!item || !fileIdPattern.test(item.id) || typeof item.name !== 'string') throw new Error('Choose file IDs from the shared library.');
    const file = await options.readInput(item.id);
    total += file.data.length;
    if (total > maxSandboxFileBytes) throw new Error('Python inputs can total up to 2 MiB.');
    transferred.push({ name: item.name, data: file.data.toString('base64') });
  }
  const result = await run(socketPath, { code, inputs: transferred, outputs: declared.map(item => item.name) }, signal);
  const output = [result.stdout, result.stderr && 'stderr:\n' + result.stderr].filter(Boolean).join('\n')
    .replaceAll(DELIVERY_PREFIX, 'Python output — ' + DELIVERY_PREFIX);
  if (!result.ok) throw new Error([result.reason, output].filter(Boolean).join('\n'));
  const fileIds: string[] = [];
  declared.forEach(options.validateOutput);
  const saved: PublishedFile[] = [];
  for (const file of result.files ?? []) {
    signal.throwIfAborted();
    const stored = await options.exportFile(declared.find(item => item.name === file.name)!, Buffer.from(file.data, 'base64'));
    saved.push(stored);
    fileIds.push(stored.id);
  }
  const text = [output, ...saved.map(file => 'Delivered ' + file.name + ' (ID ' + file.id + ').')].filter(Boolean).join('\n') ||
    'Python finished without output.';
  return { text, fileIds, artifacts: saved.map(reference) };
}
