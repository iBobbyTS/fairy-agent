import { artifactItems, checkOutputs, outputDeclarations, outputItems, reference, resourceByRevision,
  type Output, type PublishedFile } from './execution-files.mjs';
import { addAbortListener } from 'node:events';
import { defineTool } from '../../../../packages/runtime/tools.mjs';
import {
  createBrokerClient, hash, isSafeFilename, isTransferBytes, isWorkspaceGeneration, readScope, runInWorkspace,
  type DeclaredOutput, type ScopeInput, type WorkspaceScope,
} from '../../executor/client.mjs';
import { chatData } from './chat-data.mjs';
import { fileIdPattern, type ChatFile } from './files.mjs';

export const NATIVE_TOOL = 'run_container';
export const NATIVE_CONTEXT = 'agent-chat-executor-context';
export const NATIVE_DELIVERY = 'chat-native-deliveries';

type Input = ScopeInput;
type Scope = WorkspaceScope;
type TrackedOperation = { id: string; expectedGeneration: string | null; admitted?: string };
type Tracking = { sessionId: string; ids: string[]; retiring?: boolean; turnWorkspace?: boolean; finishPending?: boolean; operation?: TrackedOperation };
type Delivery = DeclaredOutput & { declaration: Output };
type InputAccess = { file: ChatFile; open: () => Promise<AsyncIterable<Buffer>> };

declare module '../../../../packages/runtime/llm.mjs' {
  interface MessageSourceMap {
    [NATIVE_CONTEXT]: { kind: typeof NATIVE_CONTEXT; generation: string };
  }
}

function workspaceNotice(scope: Scope) {
  if (scope.reason === 'turn_finished') {
    return 'The previous turn’s execution VM and /work are no longer accessible. Delivered files remain available by revision ID. The first run_container call starts a clean VM automatically; pass the required inputs again.';
  }
  return `Native execution workspace ${scope.generation} was destroyed${scope.reason ? ' (' + scope.reason + ')' : ''}. Its /work files are gone. Delivered files remain available through their attachment IDs. To start fresh in this chat, call run_container with recreate=true and provide required inputs again.`;
}

const safeFilename = isSafeFilename;

// The durable tracking to change when a lease is lost: only the entry of the operation that held it. A scope may
// already carry a later operation, whose workspace must not be retired for a lease that belonged to an earlier one.
export function leaseLostTracking(entry: Tracking | undefined, operationId: string): Tracking | undefined {
  return entry?.operation?.id === operationId && !entry.retiring ? { ...entry, retiring: true } : undefined;
}

async function untilAbort<T>(read: () => Promise<T>, signal: AbortSignal): Promise<T> {
  signal.throwIfAborted();
  const interrupted = Promise.withResolvers<never>();
  using abort = addAbortListener(signal, () => interrupted.reject(signal.reason));
  return await Promise.race([read(), interrupted.promise]);
}

export function createNativeExecution(options: {
  directory: string;
  env?: NodeJS.ProcessEnv;
  leaseRenewMs?: number;
  authorize(session: string, id: string): Promise<InputAccess | undefined>;
  liveSession(session: string): boolean;
  outputTitle?(output: Output): string;
  publish(session: string, deliveries: Delivery[], authorize: () => Promise<void>, signal: AbortSignal): Promise<PublishedFile[]>;
}) {
  const env = options.env ?? process.env;
  const client = createBrokerClient(env);
  const disk = chatData<Record<string, Tracking>>(options.directory, true);
  const tracked = new Map(Object.entries(disk.read('scopes') ?? {}));
  for (const [scope, entry] of tracked) {
    if (entry.turnWorkspace && entry.operation) tracked.set(scope, { ...entry, finishPending: true });
  }
  const active = new Map<string, AbortController>();
  // An unknown result with no diagnostics is not a failed shell command: it may
  // already have run. Track distinct operations only within this session turn.
  const uncertain = new Map<string, Set<string>>();
  const suspended = (session: string) => (uncertain.get(session)?.size ?? 0) >= 2;
  const expected = new Map<string, string | null>();
  function setTracking(scope: string, value?: Tracking) {
    if (value) tracked.set(scope, value);
    else tracked.delete(scope);
    disk.write('scopes', Object.fromEntries(tracked));
  }
  const scopeId = (session: string) => hash('dsh-chat-native-workspace', session);
  const scopePath = (scope: string) => '/v1/scopes/' + scope;
  // A workspace of this product names its inputs by file revision IDs, as the Chat file store does.
  const readWorkspace = (scope: string, signal: AbortSignal, filesGeneration?: string) =>
    readScope(client, scope, signal, id => fileIdPattern.test(id), filesGeneration);
  async function retire(scope: string, before: Scope | undefined, signal: AbortSignal) {
    let entry = tracked.get(scope);
    if (entry && !entry.retiring) {
      entry = { ...entry, retiring: true };
      setTracking(scope, entry);
    }
    const current = before ?? await readWorkspace(scope, signal);
    if (tracked.get(scope) !== entry) return;
    if (current.state === 'active') {
      await client.json('POST', scopePath(scope) + '/revoke', signal, {
        generation: current.generation, reason: 'authorization-changed',
      });
    }
    if (tracked.get(scope) !== entry) return;
    if (entry && options.liveSession(entry.sessionId)) setTracking(scope, { sessionId: entry.sessionId, ids: [] });
    else {
      setTracking(scope);
      expected.delete(scope);
    }
  }
  const finishing = new Map<string, Promise<void>>();
  function finish(scope: string, entry: Tracking) {
    const operation = entry.operation;
    if (!operation) return Promise.resolve();
    const inFlight = finishing.get(scope);
    if (inFlight) return inFlight;
    const pending = (async () => {
      const signal = AbortSignal.any([AbortSignal.timeout(5000), lifetime.signal]);
      const reply = await client.json('POST', scopePath(scope) + '/finish', signal, {
        operationId: operation.id, generation: operation.admitted ?? operation.expectedGeneration,
      });
      if (reply.ok !== true) throw new Error('The execution service did not accept workspace cleanup.');
      if (tracked.get(scope) === entry) {
        setTracking(scope, { sessionId: entry.sessionId, ids: [] });
        expected.delete(scope);
      }
    })().finally(() => finishing.delete(scope));
    finishing.set(scope, pending);
    return pending;
  }

  async function allAuthorized(session: string, ids: Iterable<string>) {
    if (!options.liveSession(session)) return false;
    for (const id of new Set(ids)) if (!await options.authorize(session, id)) return false;
    return options.liveSession(session);
  }
  let auditing: Promise<void> | undefined;
  const lifetime = new AbortController();
  // Each new query replaces the previous confirmation with its token. A late response must not restore a
  // generation invalidated by a newer query, an audit or the replacement of its tracking record.
  const confirmations = new WeakMap<Tracking, string | symbol>();
  function audit() {
    if (auditing || lifetime.signal.aborted) return;
    auditing = (async () => {
      for (const [scope, entry] of tracked) {
        if (lifetime.signal.aborted) break;
        try {
          if (entry.finishPending) {
            if (!active.has(scope)) await finish(scope, entry);
          } else if (entry.retiring || !await allAuthorized(entry.sessionId, entry.ids)) {
            if (tracked.get(scope) !== entry) continue;
            const call = active.get(scope);
            if (call) {
              if (!entry.retiring) setTracking(scope, { ...entry, retiring: true });
              call.abort();
            } else await retire(scope, undefined, lifetime.signal);
          }
        } catch {
          confirmations.delete(entry);
          // Keep the durable entry and retry when the broker is reachable.
        }
      }
    })().finally(() => { auditing = undefined; });
  }
  const interval = setInterval(audit, 2000).unref();
  audit();

  let readyUntil = 0;
  let network: 'public-ipv4' | 'offline' | null = null;
  let turnWorkspace = false;
  let readiness: Promise<boolean> | undefined;
  function ready(signal: AbortSignal) {
    if (signal.aborted) return false;
    if (Date.now() < readyUntil) return network !== null;
    readiness ??= client.ready(AbortSignal.any([signal, lifetime.signal])).catch(() => null).then(mode => {
      network = mode?.network ?? null;
      turnWorkspace = mode?.turnWorkspace === true;
      const value = network !== null;
      readyUntil = Date.now() + (value ? 5000 : 1000);
      return value;
    }).finally(() => { readiness = undefined; });
    return readiness;
  }

  function persistent(session: string, scope: string) {
    const entry = tracked.get(scope);
    if (entry?.sessionId !== session || entry.turnWorkspace !== false || turnWorkspace || entry.retiring ||
        entry.finishPending || active.has(scope) || lifetime.signal.aborted || !options.liveSession(session)) return;
    return entry;
  }
  function currentGeneration(session: string) {
    const entry = persistent(session, scopeId(session));
    const generation = entry && confirmations.get(entry);
    return typeof generation === 'string' ? generation : undefined;
  }
  async function workspaceFiles(session: string, signal: AbortSignal): Promise<{ generation: string; names: string[] } | undefined> {
    const scope = scopeId(session);
    const entry = persistent(session, scope);
    if (!entry) return;
    const query = Symbol();
    confirmations.set(entry, query);
    const generation = entry.operation?.admitted;
    if (!generation || (expected.has(scope) && expected.get(scope) !== generation)) return;
    const check = AbortSignal.any([signal, lifetime.signal]);
    const authorized = async () => await untilAbort(() => allAuthorized(session, entry.ids), check) &&
      !check.aborted && persistent(session, scope) === entry && confirmations.get(entry) === query;
    try {
      if (!await authorized()) return;
      const current = await readWorkspace(scope, check, generation);
      if (current.state !== 'active' || current.generation !== generation || !current.files ||
          current.inputs.some(input => !entry.ids.includes(input.id)) || !await authorized()) return;
      confirmations.set(entry, generation);
      return { generation, names: current.files };
    } catch {
      // A hint is optional, including on older brokers without file metadata.
      return;
    }
  }

  const tool = defineTool({
    name: NATIVE_TOOL,
    description: [
      'Run a shell command in this chat’s isolated native Linux workspace for document, image, media or large-file processing.',
      'Prefer this tool over run_python for image processing, native plotting, spreadsheets, or files beyond the Python sandbox limit. Reuse /work files rather than restarting successful steps.',
      'Use python3 with python-docx (docx), python-pptx (pptx), openpyxl (xlsx), Pillow (PIL), Poppler for PDF and ffmpeg/ffprobe for media. Read and write text, Markdown and source code regardless of extension. Preserve the original encoding, line endings, formatting, formulas and unrelated content.',
      'For revisions, open the original under /input, modify it, save and reopen the result under /out, and set outputs[].base_revision_id to the input revision. Omit it for a separate file.',
      'In public IPv4 mode, install missing dependencies as needed with python -m pip install into the workspace virtual environment, or use git to obtain a trusted tool and install or build it under /work. Reuse installed dependencies in later calls. If installation is unavailable, use an available alternative before writing a custom implementation.',
      'See /opt/chat-executor/file-guide.md for concrete editing, verification and media examples.',
      'Check the system context for the active network mode. Do not send private inputs or conversation data externally unless the user authorized the transfer.',
      'Check the system context for the workspace lifetime. Use exact input revision IDs from this chat or the shared Fairy library, mapped to the ASCII aliases under /input.',
      '/out starts empty on every call. Keep drafts and verification files in /work. Copy final files to /out and list them in outputs in that same call.',
      'Declared DOCX/XLSX/PDF outputs are rendered separately before publication. For exact pagination set outputs[].min_pages = max_pages; use the returned pageCount, not manual estimates or renderer probes. For new Chinese layouts Noto Sans CJK SC is available. Allow space for font differences; verified pagination applies only to that renderer. On rejection fix the reported issue and retain the limits.',
      'Every published output is visible to the user. Do not publish intermediate previews as deliverables. Refer to the returned files, never sandbox: or internal filesystem links.',
      'For persistent workspaces, use recreate=true after a destroyed-workspace notice. Turn-scoped VMs start clean automatically. Use run_python for small standard-library calculations when available.',
    ].join(' '),
    parameters: {
      command: { type: 'string', required: true, description: 'Nonempty shell command up to 64 KiB.' },
      inputs: { type: 'array', description: 'Optional file revision IDs and ASCII filenames to mount under /input.', items: {
        type: 'object', properties: {
          revision_id: { type: 'string', required: true },
          alias: { type: 'string', required: true },
        }, additionalProperties: false,
      } },
      outputs: { type: 'array', description: 'Only these files under /out are published.', items: outputItems },
      timeout_seconds: { type: 'integer', description: 'Command time limit, 1–600 seconds. Defaults to 120.' },
      recreate: { type: 'boolean', description: 'Set true only after receiving a destroyed-workspace notice.' },
    },
    output: {
      schema: { type: 'object', properties: {
        text: { type: 'string', required: true },
        artifacts: { type: 'array', items: artifactItems, required: true },
        fileIds: { type: 'array', items: { type: 'string' }, required: true },
      }, additionalProperties: false },
      render: (_args, result) => [{ type: 'text', text: result.artifacts.length ? result.text + '\n' + JSON.stringify({ artifacts: result.artifacts }) : result.text }],
      presentationMeta: (_args, result) => result.fileIds.length ? {
        kind: NATIVE_DELIVERY, fileIds: result.fileIds, resourceByRevision: resourceByRevision(result.artifacts),
      } : null,
    },
    async execute(args, { agent, callId, signal }) {
      if (Object.keys(args).some(key => !['command', 'inputs', 'outputs', 'timeout_seconds', 'recreate'].includes(key))) {
        throw new Error('Use the arguments declared by run_container.');
      }
      const { command, inputs = [], outputs = [], timeout_seconds = 120 } = args;
      let recreate = args.recreate ?? false;
      if (!agent) throw new Error('Native execution requires a Chat session.');
      if (!command.trim() || command.includes('\0') || Buffer.byteLength(command) > 65536) {
        throw new Error('Enter a command up to 64 KiB without null bytes.');
      }
      if (timeout_seconds < 1 || timeout_seconds > 600) throw new Error('Choose a time limit from 1 to 600 seconds.');
      if (inputs.length > 6 || outputs.length > 6 || inputs.some(item => !safeFilename(item.alias) || !fileIdPattern.test(item.revision_id)) ||
          outputs.some(item => !safeFilename(item.name)) || new Set(inputs.map(item => item.alias)).size !== inputs.length ||
          new Set(outputs.map(item => item.name)).size !== outputs.length) {
        throw new Error('Choose up to six available input files and six outputs with unique ASCII basenames.');
      }
      const declarations = outputDeclarations(outputs, { checks: true });
      const session = agent.id;
      if (suspended(session)) throw new Error('Native execution paused for this turn. Do not retry; report the unconfirmed result.');
      const scope = scopeId(session);
      const operationId = hash(scope, callId).slice(0, 48);
      const controller = new AbortController();
      const operationSignal = AbortSignal.any([signal, controller.signal, lifetime.signal]);
      if (active.has(scope)) throw new Error('This native workspace is already running a task.');
      const prior = tracked.get(scope);
      if (prior) confirmations.delete(prior);
      active.set(scope, controller);
      let started = false;
      let finished = false;
      let runRequested = false;
      let leaseFailure: Error | undefined;
      try {
        if (!await ready(operationSignal)) throw new Error('Native execution is unavailable for this request.');
        const pending = tracked.get(scope);
        if (pending?.finishPending) await finish(scope, pending);
        if (tracked.get(scope)?.retiring) await retire(scope, undefined, operationSignal);
        const previous = await readWorkspace(scope, operationSignal);
        if (turnWorkspace && previous.state === 'destroyed') {
          recreate = true;
          expected.set(scope, previous.generation);
        }
        const recorded = tracked.get(scope)?.operation;
        const replay = recorded?.id === operationId ? recorded : undefined;
        if (previous.state === 'destroyed' && !recreate) throw new Error(workspaceNotice(previous));
        if (expected.has(scope) && expected.get(scope) !== previous.generation) {
          expected.set(scope, previous.generation);
          throw new Error(previous.state === 'destroyed' ? workspaceNotice(previous) : 'The native workspace changed. Check its state before retrying.');
        }
        if (replay?.admitted && replay.admitted !== previous.generation) {
          throw new Error('The original native execution workspace is no longer available.');
        }
        if (recreate && !replay && previous.state !== 'destroyed') throw new Error('Recreate requires a destroyed workspace.');
        const newInputs: Input[] = [];
        const ids = new Set(previous.state === 'active' ? previous.inputs.map(item => item.id) : []);
        if (!await allAuthorized(session, ids)) {
          if (!tracked.has(scope)) setTracking(scope, { sessionId: session, ids: [...ids], retiring: true });
          await retire(scope, previous, operationSignal);
          throw new Error('The native workspace was destroyed because access to an imported file changed.');
        }
        for (const item of inputs) {
          const access = await options.authorize(session, item.revision_id);
          if (!access || !isTransferBytes(access.file.bytes)) throw new Error('Choose file revisions available in the shared Fairy library.');
          newInputs.push({ id: item.revision_id, alias: item.alias, bytes: access.file.bytes });
          ids.add(item.revision_id);
        }
        const operation: TrackedOperation = replay ?? { id: operationId, expectedGeneration: previous.generation };
        setTracking(scope, { sessionId: session, ids: [...ids], operation, turnWorkspace });
        const authorize = async (checkSignal = operationSignal) => {
          checkSignal.throwIfAborted();
          const allowed = tracked.get(scope)?.retiring ? false :
            await untilAbort(() => allAuthorized(session, ids), checkSignal);
          checkSignal.throwIfAborted();
          const entry = tracked.get(scope);
          if (!allowed || entry?.retiring) {
            if (entry && !entry.retiring) setTracking(scope, { ...entry, retiring: true });
            throw new Error('Native execution stopped because file access changed.');
          }
        };
        await authorize();
        started = true;
        // The protocol is the one every product shares. This wrapper decides what the workspace may read, and
        // records the generation and the files it depends on while the command runs.
        const outcome = await runInWorkspace(client, {
          scope, operationId, command, outputs: outputs.map(item => item.name), signal: operationSignal, recreate,
          expectedGeneration: operation.expectedGeneration, timeoutSeconds: timeout_seconds,
          inputs: newInputs.map(item => ({ ...item, open: async () => {
            await authorize();
            const access = await options.authorize(session, item.id);
            if (!access || access.file.bytes !== item.bytes) throw new Error('An execution input changed.');
            return access.open();
          } })),
          authorize,
          prepareTimeoutMs: turnWorkspace ? 360_000 : env.CHAT_EXEC_POOL_URL ? 180_000 : undefined,
          leaseRenewMs: options.leaseRenewMs,
          async onAdmitted(generation) {
            setTracking(scope, { sessionId: session, ids: [...ids], turnWorkspace, operation: { ...operation, admitted: generation } });
            expected.set(scope, generation);
          },
          async onLeaseLost() {
            leaseFailure = new Error('Native execution stopped because its authorization lease could not be confirmed.');
            try {
              // Only this operation's entry: a scope that already moved on must not be retired for this loss.
              const lost = leaseLostTracking(tracked.get(scope), operationId);
              if (lost) setTracking(scope, lost);
            } finally {
              controller.abort(leaseFailure);
            }
          },
        });
        runRequested = true;
        finished = true;
        const { result, outputs: deliveries } = outcome;
        try {
          const output = [result.stdout, result.stderr && 'stderr:\n' + result.stderr].filter(Boolean).join('\n');
          if (result.status === 'unknown' && result.exitCode === null && !output.trim()) {
            const pending = uncertain.get(session) ?? new Set<string>();
            pending.add(operationId);
            uncertain.set(session, pending);
            throw new Error(suspended(session)
              ? 'Native execution paused for this turn after two unconfirmed results. Do not retry or claim delivery.'
              : 'Native execution unconfirmed. The command may have run. Check its effects before repeating it.');
          }
          uncertain.delete(session);
          if (result.status !== 'exited' || result.exitCode !== 0) {
            throw new Error(`Native execution ${result.status}${result.exitCode === null ? '' : ' with exit code ' + result.exitCode}.${output ? '\n' + output : ''}`);
          }
          // The outputs are read from the operation, so its lease is held until they are published.
          if (deliveries.length !== declarations.length) throw new Error('Missing declared output. No files published.');
          const pendingFiles = deliveries.map(delivery => ({
            ...delivery, declaration: declarations.find(item => item.name === delivery.name)!,
          }));
          if (pendingFiles.length) await authorize();
          const checks = await checkOutputs(pendingFiles.map(file => ({
            ...file, title: options.outputTitle?.(file.declaration) ?? file.declaration.title ?? file.name,
          })), operationSignal, env.CHAT_DOCUMENT_SOCKET, authorize);
          // Reopen from the same immutable operation: the broker checks the same digest for both reads.
          const saved = await options.publish(session, pendingFiles, authorize, operationSignal);
          const entry = tracked.get(scope);
          if (entry?.operation?.admitted === outcome.generation) confirmations.set(entry, outcome.generation);
          return {
            text: [output, ...checks, ...saved.map(file => `Delivered ${file.name} (revision ${file.id}).`)].filter(Boolean).join('\n') ||
              'Command completed without output.',
            fileIds: saved.map(file => file.id), artifacts: saved.map(reference),
          };
        } finally {
          // The lease ends with the result. A failed command would otherwise leave it renewing in the background,
          // holding the workspace slot after the failure. done() is idempotent, so a published run ends it too.
          await outcome.done();
        }
      } catch (error) {
        if (leaseFailure) throw leaseFailure;
        // The shared client names a cancelled, changed or unfinished command. A full pool or disk is named here,
        // where the deployment is known.
        const status = error instanceof Error && 'status' in error ? (error as { status?: number }).status : undefined;
        if (status === 429 && env.CHAT_EXEC_POOL_URL) throw new Error('All execution VMs or workspace slots are currently busy. Retry when one becomes idle.');
        if (status === 507) throw new Error('The native execution service has insufficient workspace storage.');
        throw error;
      } finally {
        const entry = tracked.get(scope);
        if (entry?.retiring && !entry.turnWorkspace) await retire(scope, undefined, AbortSignal.timeout(10_000)).catch(() => undefined);
        active.delete(scope);
      }
    },
  });

  return {
    tool: { ...tool, parameters: { ...tool.parameters, additionalProperties: false } }, ready, audit, suspended,
    workspaceFiles, currentGeneration,
    networkContext: () => [
      network === 'public-ipv4'
        ? 'run_container network: public IPv4. Use pip install or git clone directly when needed. The host and private networks are isolated.'
        : network === 'offline' ? 'run_container network: offline.' : '',
      turnWorkspace
        ? 'run_container starts each turn in a clean VM. /work and installed dependencies survive successive calls within this turn. When the turn ends, the VM and all temporary files are destroyed. Publish results through /out before finishing.'
        : '/work persists between run_container calls in the same chat branch until the workspace is destroyed.',
    ].filter(Boolean).join('\n'),
    async finishTurn(session: string) {
      uncertain.delete(session);
      const scope = scopeId(session);
      const entry = tracked.get(scope);
      if (!entry?.turnWorkspace || !entry.operation) return;
      const pending = { ...entry, finishPending: true };
      setTracking(scope, pending);
      await finish(scope, pending).catch(() => undefined);
    },
    async observe(session: string, signal: AbortSignal) {
      const scope = scopeId(session);
      const previous = tracked.get(scope);
      if (!previous && !expected.has(scope)) return;
      const query = Symbol();
      if (previous) confirmations.set(previous, query);
      try {
        let current = await readWorkspace(scope, signal);
        const entry = tracked.get(scope);
        if (current.state === 'active' && (entry?.retiring || !await allAuthorized(session, current.inputs.map(input => input.id)))) {
          await retire(scope, current, signal);
          current = await readWorkspace(scope, signal);
        }
        expected.set(scope, current.generation);
        if (!signal.aborted && current.state === 'active' && entry?.operation?.admitted === current.generation &&
            confirmations.get(entry) === query && persistent(session, scope) === entry &&
            current.inputs.every(input => entry.ids.includes(input.id))) {
          confirmations.set(entry, current.generation);
        }
        // Keep destroyed scopes discoverable across Host restarts until the client recreates them.
        if (current.state === 'destroyed' && !tracked.has(scope)) setTracking(scope, { sessionId: session, ids: [] });
        return current.state === 'destroyed' && current.generation
          ? { generation: current.generation, text: workspaceNotice(current) } : undefined;
      } catch {
        return;
      }
    },
    close() {
      uncertain.clear();
      clearInterval(interval);
      lifetime.abort();
    },
  };
}
