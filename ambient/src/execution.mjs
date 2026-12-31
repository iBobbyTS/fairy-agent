import { containerParameters, executionFiles, nativeBatch, nativeReceipt, outputGuidance, pythonParameters, validateOutputs } from '../../chat/packages/runtime/execution-files.mjs';
import { randomUUID } from 'node:crypto';
import { Readable } from 'node:stream';
import {
  createBrokerClient, hash, isSafeFilename, isTransferBytes, readScope, runInWorkspace, scopePath,
} from '../executor/client.mjs';

// Native execution for an Ambient Assistant. The protocol is the one Chat uses; what differs is the workspace and
// the file store. One workspace belongs to one Assistant and to no other, and the shared Fairy library stands in
// for the file store Ambient does not have: an input is a library file, a delivered file becomes one.
export const NATIVE_TOOL = 'run_container';
const fileIdPattern = /^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/;

function expected(message) {
  return Object.assign(new Error(message), { expected: true });
}

const revision = value => typeof value === 'string' && fileIdPattern.test(value);
const declared = (item, fields) => item && typeof item === 'object' && !Array.isArray(item) &&
  Object.keys(item).every(key => Object.hasOwn(fields, key));

function transfers({ inputs = [], outputs = [] }) {
  if (!Array.isArray(inputs) || !Array.isArray(outputs) || inputs.length > 6 || outputs.length > 6 ||
      inputs.some(item => !declared(item, executionFiles.inputs.items.properties) ||
        !revision(item.revision_id) || !isSafeFilename(item.alias)) ||
      outputs.some(item => !declared(item, executionFiles.outputs.items.properties) || !isSafeFilename(item.name) ||
        (item.title !== undefined && typeof item.title !== 'string') ||
        (item.base_revision_id !== undefined && !revision(item.base_revision_id)))) {
    throw expected('Choose up to six library files as inputs and six outputs with unique ASCII basenames and distinct revision targets.');
  }
  if (new Set(inputs.map(item => item.alias)).size !== inputs.length) throw expected('Use unique input aliases.');
  return { inputs: inputs.map(({ revision_id, alias }) => ({ id: revision_id, alias })), outputs: validateOutputs(outputs, expected) };
}

async function deliveryError(response, fallback) {
  if (response.status === 409) return expected('The file changed. Read its current revision before retrying with a new base_revision_id.');
  const reason = await response.json().catch(() => null);
  return expected(typeof reason?.error === 'string' ? reason.error : fallback);
}

export async function deliveredFile(response) {
  return validateFile(await response.json());
}

function validateFile(file) {
  if (!revision(file?.revisionId) || !revision(file.resourceId) || !Number.isSafeInteger(file.version) || file.version < 1) {
    throw new Error('The shared library returned an invalid file.');
  }
  return file;
}

// `chat` turns an internal path of Chat into its absolute URL.
export function createAmbientExecution({ env = process.env, chat }) {
  const client = createBrokerClient(env);
  let network;
  let turnWorkspace = false;
  let readiness;
  let readyUntil = 0;
  const headers = () => ({ authorization: 'Bearer ' + env.FAIRY_INTEROP_TOKEN });

  // Whether the broker is there, and what kind of network and workspace it offers.
  async function ready(signal) {
    if (signal.aborted) return false;
    if (Date.now() < readyUntil) return network !== undefined;
    readiness ??= client.ready(signal).catch(() => null).then(mode => {
      network = mode?.network;
      turnWorkspace = mode?.turnWorkspace === true;
      const value = network !== undefined;
      readyUntil = Date.now() + (value ? 5000 : 1000);
      return value;
    }).finally(() => { readiness = undefined; });
    return readiness;
  }

  function context() {
    const networkInfo = network === 'public-ipv4'
      ? 'run_container network: public IPv4. Install missing dependencies with python3 -m pip install into the workspace virtual environment.'
      : network === 'offline' ? 'run_container network: offline.' : '';
    return turnWorkspace ? networkInfo + ' The VM and /work survive only within this turn. Publish results through /out.' : networkInfo;
  }

  // Finish is independent of the cancelled command. Only a failed cleanup needs a timer;
  // never let the next turn use an earlier VM while its cleanup is pending.
  const pending = new Map();
  let closing = false;
  function finish(operation) {
    if (operation.finishing) return operation.finishing;
    const { scope, operationId, generation } = operation;
    clearTimeout(operation.retry);
    pending.set(scope, operation);
    operation.finishing = client.json('POST', scopePath(scope) + '/finish', AbortSignal.timeout(5000), {
      operationId, generation,
    }).then(reply => {
      if (reply.ok !== true) throw new Error('The execution service did not accept workspace cleanup.');
      pending.delete(scope);
    }).catch(() => {
      operation.finishing = undefined;
      if (!closing) operation.retry = setTimeout(() => finish(operation), 2000).unref();
    });
    return operation.finishing;
  }

  // A library file as the workspace reads it. The content is fetched from Chat when the broker asks for it.
  function input(id) {
    return {
      file: { id },
      async open() {
        const response = await fetch(chat('/internal/v1/execution/input/' + id), {
          headers: headers(), redirect: 'error', signal: AbortSignal.timeout(30 * 60_000),
        });
        if (!response.ok || !response.body) throw expected('An input file is unavailable.');
        return Readable.fromWeb(response.body);
      },
    };
  }

  return {
    ready,
    context,
    async finishTurn(workspace) {
      if (workspace?.operation) await finish(workspace.operation);
    },
    // The Python tool of this product: the sandbox step of Chat, reached through Chat, with the shared library for
    // its files. Each call is a fresh run with no network, as it is in Chat.
    python: {
      name: 'run_python',
      description: 'Run Python 3 in a WASI sandbox for calculations and in-memory data analysis. Each call is fresh, with only the Python standard library, a temporary /work directory, and no network. Inputs and outputs are limited to 2 MiB each. Print short results to stdout. To read files of the shared Fairy library, pass their IDs with the ASCII names they enter /work under. To deliver files, write them under /work and list their basenames in outputs; each delivered file joins the shared library with a card in this conversation. Use run_container for python-docx, python-pptx, openpyxl, Pillow, ffmpeg or other installed packages. ' + outputGuidance,
      parameters: pythonParameters,
      // Runs the step for one run of an Assistant. It answers the text and the IDs of the files it delivered.
      async run(args, signal) {
        if (Object.keys(args).some(key => !['code', 'inputs', 'outputs'].includes(key))) {
          throw expected('Use the arguments declared by run_python.');
        }
        const { code } = args;
        const { inputs, outputs } = transfers(args);
        const response = await fetch(chat('/internal/v1/python'), {
          method: 'POST',
          headers: { ...headers(), 'content-type': 'application/json' },
          body: JSON.stringify({ code, inputs: inputs.map(({ id, alias }) => ({ id, name: alias })), outputs }),
          redirect: 'error',
          signal: AbortSignal.any([signal, AbortSignal.timeout(7 * 60_000)]),
        });
        if (!response.ok) throw await deliveryError(response, 'Python could not run.');
        const result = await response.json();
        if (!Array.isArray(result?.fileIds) || !Array.isArray(result.artifacts) || result.fileIds.length !== outputs.length ||
            result.artifacts.length !== outputs.length || result.fileIds.some((id, i) => !revision(id) || result.artifacts[i]?.revision_id !== id)) {
          throw expected('Invalid Python result.');
        }
        return result;
      },
    },
    tool: {
      name: NATIVE_TOOL,
      description: [
        'Run a shell command in the isolated native Linux workspace of this Assistant, for document, image, media or large-file processing.',
        'The workspace is this Assistant’s own. /work keeps files between calls within this turn. Turn-scoped VMs are destroyed at turn end, so deliver results through /out before finishing. Check what is available before installing dependencies. Use python3, not python: offline images may not have a python alias.',
        'The workspace has python-docx for DOCX, python-pptx for PPTX, openpyxl for XLSX, Pillow for images, and ffmpeg/ffprobe for audio and video, and can read or write plain text and source code files of every kind. Preserve the formatting of existing documents, and keep versions: read a current revision and pass it as base_revision_id when delivering an update rather than overwriting it.',
        'Read /opt/chat-executor/file-guide.md for working examples of reading and writing Office, text, PDF, image, audio and video files. run_python is a WASI sandbox with only the Python standard library; use run_container for python-docx, python-pptx, openpyxl, Pillow and ffmpeg work.',
        'Use exact file IDs from the shared Fairy library, mapped to the ASCII aliases under /input. Write deliverables under /out and list each filename in outputs; each delivered file joins the shared library with a card in this conversation.',
        outputGuidance,
        'In public IPv4 mode, install missing dependencies with python3 -m pip install into the workspace virtual environment. Do not send private inputs or conversation data externally unless the user authorized the transfer.',
      ].join(' '),
      parameters: containerParameters,
      // The caller names the run: the Assistant whose workspace this is, how it reads a library file, and a check
      // that the run is still the one in progress.
      async execute(args, exec, turn) {
        if (!turn) throw expected('This tool is unavailable.');
        if (Object.keys(args).some(key => !['command', 'inputs', 'outputs', 'timeout_seconds', 'recreate'].includes(key))) {
          throw expected('Use the arguments declared by run_container.');
        }
        const { command, timeout_seconds = 120 } = args;
        const { inputs, outputs } = transfers(args);
        if (typeof command !== 'string' || !command.trim() || command.includes('\0') || Buffer.byteLength(command) > 65536) {
          throw expected('Enter a command up to 64 KiB without null bytes.');
        }
        if (!Number.isInteger(timeout_seconds) || timeout_seconds < 1 || timeout_seconds > 600) {
          throw expected('Choose a time limit from 1 to 600 seconds.');
        }
        if (!await ready(exec.signal)) throw expected('Native execution is unavailable for this request.');
        const assistant = turn.assistantId;
        if (typeof assistant !== 'string' || !assistant) throw expected('This tool needs an Assistant.');
        // One workspace per Assistant. The domain of the hash is this product's, so no Chat branch shares it.
        const scope = hash('ambient-assistant-workspace', assistant);
        const workspace = turnWorkspace ? turn.workspace : undefined;
        if (turnWorkspace && !workspace) throw expected('This tool needs an active workspace turn.');
        const cleanup = pending.get(scope);
        if (cleanup) {
          await finish(cleanup);
          if (pending.has(scope)) throw expected('The previous workspace is still being cleaned up.');
        }
        const operationId = hash(scope, exec.callId ?? randomUUID()).slice(0, 48);
        const previous = await readScope(client, scope, exec.signal, id => fileIdPattern.test(id));
        const recreate = args.recreate === true || (!!workspace && previous.state === 'destroyed');
        if (previous.state === 'destroyed' && !recreate) {
          throw expected('The workspace of this Assistant was destroyed. Its /work files are gone. Call run_container with recreate=true to start fresh.');
        }
        if (recreate && previous.state !== 'destroyed') throw expected('Recreate requires a destroyed workspace.');
        // The input's size comes from the library, and is read once per upload.
        const sizes = new Map();
        async function sizeOf(id) {
          if (!sizes.has(id)) {
            const value = await turn.artifactAction('open', { id }, exec.signal);
            if (value?.kind !== 'file' || !isTransferBytes(value.bytes)) throw expected('Choose files of the shared library as inputs.');
            sizes.set(id, value.bytes);
          }
          return sizes.get(id);
        }
        for (const item of inputs) await sizeOf(item.id);

        // Record the fence before prepare: cancellation can lose its reply after the pool has cloned a VM.
        const operation = { scope, operationId, generation: previous.generation };
        if (workspace) workspace.operation = operation;
        const outcome = await runInWorkspace(client, {
          scope, operationId, command, recreate, expectedGeneration: previous.generation,
          prepareTimeoutMs: workspace ? 360_000 : env.CHAT_EXEC_POOL_URL ? 180_000 : undefined,
          onAdmitted(generation) { operation.generation = generation; },
          inputs: inputs.map(item => ({ id: item.id, alias: item.alias, bytes: sizes.get(item.id), open: () => input(item.id).open() })),
          outputs: outputs.map(item => item.name),
          timeoutSeconds: timeout_seconds,
          signal: exec.signal,
          // The run that asked for this command must still be the one in progress.
          authorize: async signal => {
            signal.throwIfAborted();
            if (turn.live() !== true) throw expected('The run that asked for this command has ended.');
          },
        });
        const { result, outputs: deliveries } = outcome;
        try {
          const output = [result.stdout, result.stderr && 'stderr:\n' + result.stderr].filter(Boolean).join('\n');
          if (result.status !== 'exited' || result.exitCode !== 0) {
            throw new Error(`Native execution ${result.status}${result.exitCode === null ? '' : ' with exit code ' + result.exitCode}.${output ? '\n' + output : ''}`);
          }
          const batch = nativeBatch(outputs, deliveries);
          if (!batch.length) return nativeReceipt(output, [], []);
          const manifest = batch.map(({ declaration, bytes, sha256 }) => ({ declaration, bytes, sha256 }));
          async function* content() {
            for (const delivery of deliveries) {
              if (!turn.live()) throw expected('The run that asked for this command has ended.');
              yield* await delivery.open();
            }
          }
          const response = await fetch(chat('/internal/v1/execution/batch'), {
            method: 'POST', headers: { ...headers(), 'content-type': 'application/octet-stream',
              'x-fairy-outputs': Buffer.from(JSON.stringify(manifest)).toString('base64url'),
              'x-fairy-file-producer': NATIVE_TOOL },
            body: content(), duplex: 'half', redirect: 'error',
            signal: AbortSignal.any([exec.signal, AbortSignal.timeout(10 * 60_000)]),
          });
          if (!response.ok) throw await deliveryError(response, 'The batch could not be stored in the shared library.');
          const { saved, checks } = await response.json();
          if (!Array.isArray(saved) || saved.length !== deliveries.length || !Array.isArray(checks) ||
              checks.length !== saved.length || checks.some(check => typeof check !== 'string')) {
            throw expected('Invalid native execution receipt.');
          }
          saved.forEach(validateFile);
          return nativeReceipt(output, checks, saved);
        } finally {
          await outcome.done();
        }
      },
    },
    async close() {
      closing = true;
      await Promise.all([...pending.values()].map(finish));
    },
  };
}
