import { randomUUID } from 'node:crypto';
import { Readable } from 'node:stream';
import {
  createBrokerClient, hash, isOutputDigest, isSafeFilename, isTransferBytes, isWorkspaceGeneration, readScope,
  runInWorkspace, BrokerError,
} from '../executor/client.mjs';

// Native execution for an Ambient Assistant. The protocol is the one Chat uses; what differs is the workspace and
// the file store. One workspace belongs to one Assistant and to no other, and the shared Fairy library stands in
// for the file store Ambient does not have: an input is a library file, a delivered file becomes one.
export const NATIVE_TOOL = 'run_container';
const fileIdPattern = /^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/;
const transferFileLimit = 10 * 1024 ** 3;

function expected(message) {
  return Object.assign(new Error(message), { expected: true });
}

const executionFiles = {
  inputs: { type: 'array', description: 'Library revisions to read under unique ASCII basenames.', items: {
    type: 'object', additionalProperties: false, properties: {
      revision_id: { type: 'string', required: true }, alias: { type: 'string', required: true },
    },
  } },
  outputs: { type: 'array', description: 'Only these files are published. Omit base_revision_id for a new file.', items: {
    type: 'object', additionalProperties: false, properties: {
      name: { type: 'string', required: true, description: 'ASCII output basename.' },
      title: { type: 'string', description: 'Display filename with extension. Defaults to the previous filename or name.' },
      base_revision_id: { type: 'string', description: 'Current file revision to update. A stale base is refused.' },
    },
  } },
};

function transfers(args) {
  const inputs = (args.inputs ?? []).map(item => ({ id: item?.revision_id ?? item?.id, alias: item?.alias ?? item?.name }));
  const outputs = (args.outputs ?? []).map(item => typeof item === 'string' ? { name: item } : item);
  const bases = outputs.flatMap(item => item?.base_revision_id === undefined ? [] : [item.base_revision_id]);
  if (inputs.length > 6 || outputs.length > 6 || inputs.some(item => !isSafeFilename(item.alias) || !fileIdPattern.test(item.id)) ||
      outputs.some(item => !item || !isSafeFilename(item.name)) || new Set(inputs.map(item => item.alias)).size !== inputs.length ||
      new Set(outputs.map(item => item.name)).size !== outputs.length || new Set(bases).size !== bases.length ||
      bases.some(id => !fileIdPattern.test(id))) {
    throw expected('Choose up to six library files as inputs and six outputs with unique ASCII basenames and distinct revision targets.');
  }
  return { inputs, outputs };
}

function sourceHeader(assistantId, assistantName) {
  // HTTP header values must remain ASCII; JSON.parse restores the original name.
  return JSON.stringify({ assistantId, assistantName }).replace(/[^\x00-\x7f]/g, char =>
    '\\u' + char.charCodeAt(0).toString(16).padStart(4, '0'));
}

// `chat` turns an internal path of Chat into its absolute URL; `token` is the service token both products share.
export function createAmbientExecution({ env = process.env, chat, logger = console }) {
  const client = createBrokerClient(env);
  const scopes = new Map();
  let network;
  let readiness;
  let readyUntil = 0;
  const headers = () => ({ authorization: 'Bearer ' + env.FAIRY_INTEROP_TOKEN });

  // Whether the broker is there, and what kind of network and workspace it offers.
  async function ready(signal) {
    if (signal.aborted) return false;
    if (Date.now() < readyUntil) return network !== undefined;
    readiness ??= client.ready(signal).catch(() => null).then(mode => {
      network = mode?.network;
      const value = network !== undefined;
      readyUntil = Date.now() + (value ? 5000 : 1000);
      return value;
    }).finally(() => { readiness = undefined; });
    return readiness;
  }

  function context() {
    return network === 'public-ipv4'
      ? 'run_container network: public IPv4. Install missing dependencies with python3 -m pip install into the workspace virtual environment.'
      : network === 'offline' ? 'run_container network: offline.' : '';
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
    // The Python tool of this product: the sandbox step of Chat, reached through Chat, with the shared library for
    // its files. Each call is a fresh run with no network, as it is in Chat.
    python: {
      name: 'run_python',
      description: 'Run Python 3 in a WASI sandbox for calculations and in-memory data analysis. Each call is fresh, with only the Python standard library, a temporary /work directory, and no network. Inputs and outputs are limited to 2 MiB each. Print short results to stdout. To read files of the shared Fairy library, pass their IDs with the ASCII names they enter /work under. To deliver files, write them under /work and list their basenames in outputs; each delivered file joins the shared library with a card in this conversation. Use run_container for python-docx, python-pptx, openpyxl, Pillow, ffmpeg or other installed packages.',
      parameters: {
        code: { type: 'string', required: true, description: 'Python source to execute, up to 32 KiB.' },
        ...executionFiles,
      },
      // Runs the step for one run of an Assistant. It answers the text and the IDs of the files it delivered.
      async run(turn, args, signal) {
        if (Object.keys(args).some(key => !['code', 'inputs', 'outputs'].includes(key))) {
          throw expected('Use the arguments declared by run_python.');
        }
        const { code, outputs = [] } = args;
        const inputs = transfers(args).inputs.map(({ id, alias }) => ({ id, name: alias }));
        const response = await fetch(chat('/internal/v1/python'), {
          method: 'POST',
          headers: { ...headers(), 'content-type': 'application/json' },
          body: JSON.stringify({ code, inputs, outputs, source: { assistantId: turn.assistantId, assistantName: turn.assistantName } }),
          redirect: 'error',
          signal: AbortSignal.any([signal, AbortSignal.timeout(60_000)]),
        });
        if (!response.ok) {
          const reason = await response.json().catch(() => null);
          throw expected(typeof reason?.error === 'string' ? reason.error : 'Python could not run.');
        }
        const result = await response.json();
        return { ...result, artifacts: result.artifacts ?? [] };
      },
    },
    tool: {
      name: NATIVE_TOOL,
      description: [
        'Run a shell command in the isolated native Linux workspace of this Assistant, for document, image, media or large-file processing.',
        'The workspace is this Assistant’s own: its /work keeps files between calls, and each file lives for 24 hours after it was last read or written. Check what is available before installing dependencies. Use python3, not python: offline images may not have a python alias.',
        'The workspace has python-docx for DOCX, python-pptx for PPTX, openpyxl for XLSX, Pillow for images, and ffmpeg/ffprobe for audio and video, and can read or write plain text and source code files of every kind. Preserve the formatting of existing documents, and keep versions: read a current revision and pass it as base_revision_id when delivering an update rather than overwriting it.',
        'Read /opt/chat-executor/file-guide.md for working examples of reading and writing Office, text, PDF, image, audio and video files. run_python is a WASI sandbox with only the Python standard library; use run_container for python-docx, python-pptx, openpyxl, Pillow and ffmpeg work.',
        'Use exact file IDs from the shared Fairy library, mapped to the ASCII aliases under /input. Write deliverables under /out and list each filename in outputs; each delivered file joins the shared library with a card in this conversation.',
        'In public IPv4 mode, install missing dependencies with python3 -m pip install into the workspace virtual environment. Do not send private inputs or conversation data externally unless the user authorized the transfer.',
      ].join(' '),
      parameters: {
        command: { type: 'string', required: true, description: 'Nonempty shell command up to 64 KiB.' },
        ...executionFiles,
        timeout_seconds: { type: 'integer', description: 'Command time limit, 1–600 seconds. Defaults to 120.' },
        recreate: { type: 'boolean', description: 'Set true only after a destroyed-workspace notice.' },
      },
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
        const operationId = hash(scope, exec.callId ?? randomUUID()).slice(0, 48);
        let recreate = args.recreate === true;
        const previous = await readScope(client, scope, exec.signal, id => fileIdPattern.test(id));
        if (previous.state === 'destroyed' && !recreate) {
          throw expected('The workspace of this Assistant was destroyed. Its /work files are gone. Call run_container with recreate=true to start fresh.');
        }
        if (recreate && previous.state !== 'destroyed') throw expected('Recreate requires a destroyed workspace.');
        const known = new Set(previous.state === 'active' ? previous.inputs.map(item => item.id) : []);
        const staged = inputs.map(item => ({ id: item.id, alias: item.alias }));
        const ids = [...new Set([...known, ...staged.map(item => item.id)])];
        for (const item of inputs) known.add(item.id);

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
        scopes.set(scope, { assistant, ids });

        const outcome = await runInWorkspace(client, {
          scope, operationId, command, recreate, expectedGeneration: previous.generation,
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
        let saved;
        try {
          const output = [result.stdout, result.stderr && 'stderr:\n' + result.stderr].filter(Boolean).join('\n');
          if (result.status !== 'exited' || result.exitCode !== 0) {
            throw new Error(`Native execution ${result.status}${result.exitCode === null ? '' : ' with exit code ' + result.exitCode}.${output ? '\n' + output : ''}`);
          }
          if (result.outputs.length > outputs.length) throw new Error('Invalid native execution result.');
          saved = [];
          for (const delivery of deliveries) {
            if (!isOutputDigest(delivery.sha256) || !isTransferBytes(delivery.bytes)) throw new Error('The execution service returned an unexpected output.');
            // A delivered file joins the shared library under this Assistant, and is shown as its card.
            const response = await fetch(chat('/internal/v1/execution/deliver'), {
              method: 'POST',
              headers: {
                ...headers(),
                'content-type': 'application/octet-stream',
                'x-fairy-file-name': delivery.name,
                'x-fairy-output': encodeURIComponent(JSON.stringify(outputs.find(item => item.name === delivery.name))),
                'x-fairy-file-source': sourceHeader(assistant, turn.assistantName),
              },
              body: Readable.toWeb(Readable.from(await delivery.open())),
              duplex: 'half',
              redirect: 'error',
              signal: AbortSignal.any([exec.signal, AbortSignal.timeout(10 * 60_000)]),
            });
            if (response.status === 409) throw expected('The file changed. Read its current revision before retrying with a new base_revision_id.');
            if (!response.ok) throw new Error('A delivered file could not be stored in the shared library.');
            const file = await response.json();
            if (!fileIdPattern.test(file.id)) throw new Error('The shared library returned an invalid file.');
            saved.push(file);
          }
          const text = [output, ...saved.map(file => `Delivered ${file.name} (ID ${file.id}).`)].filter(Boolean).join('\n') ||
            'Command completed without output.';
          const artifacts = saved.filter(file => file.resourceId && file.version).map(file => ({
            resource_id: file.resourceId, revision_id: file.id, title: file.name, version: file.version, bytes: file.bytes,
          }));
          return { text, fileIds: saved.map(file => file.id), artifacts };
        } finally {
          await outcome.done();
        }
      },
    },
    async close() {},
  };
}
