import { createHash } from 'node:crypto';
import { addAbortListener } from 'node:events';
import { request as requestHttp } from 'node:http';
import { request as requestHttps } from 'node:https';
import { pipeline } from 'node:stream/promises';
import { setTimeout as delay } from 'node:timers/promises';
import { executorBrokerTarget } from './broker-target.mjs';

// The client of the execution broker, shared by every product that runs native commands: Chat and Ambient.
// It owns the wire protocol and nothing else. A product decides which conversation a workspace belongs to, who may
// read an input, and where a delivered file goes, and passes those decisions in as functions.

const basename = /^[a-zA-Z0-9][a-zA-Z0-9._-]{0,127}$/;
const generationPattern = /^[a-z0-9-]{1,48}$/;
const digestPattern = /^[a-f0-9]{64}$/;
const metadataLimit = 4 * 1024 * 1024;
const transferTimeout = 30 * 60_000;
export const transferFileLimit = 10 * 1024 ** 3;
const allowedStatuses = new Set(['exited', 'timed_out', 'cancelled', 'unknown', 'output_limit']);

export class BrokerError extends Error {
  constructor(status) {
    super('The execution request was rejected.');
    this.status = status;
  }
}

export function hash(...parts) {
  return createHash('sha256').update(JSON.stringify(parts)).digest('hex');
}

export function isWorkspaceGeneration(value) {
  return typeof value === 'string' && generationPattern.test(value);
}

export function isSafeFilename(name) {
  return typeof name === 'string' && basename.test(name) && !/[\r\n]/.test(name);
}

function object(value) {
  if (!value || typeof value !== 'object' || Array.isArray(value)) throw new Error('Invalid response from the execution service.');
  return value;
}

function isBytes(value) {
  return typeof value === 'number' && Number.isSafeInteger(value) && value >= 0 && value <= transferFileLimit;
}

export function parseScope(value, isValidId) {
  const { state, generation, inputs, reason } = value;
  if ((state !== 'none' && state !== 'active' && state !== 'destroyed') ||
      (state === 'none' ? generation !== null : !isWorkspaceGeneration(generation)) || !Array.isArray(inputs) || inputs.length > 256) {
    throw new Error('Invalid workspace state from the execution service.');
  }
  const checked = inputs.map(candidate => {
    const input = object(candidate);
    if (typeof input.id !== 'string' || !isValidId(input.id) ||
        typeof input.alias !== 'string' || !basename.test(input.alias) || !isBytes(input.bytes)) {
      throw new Error('Invalid workspace input from the execution service.');
    }
    return { id: input.id, alias: input.alias, bytes: input.bytes };
  });
  if (new Set(checked.map(input => input.alias)).size !== checked.length) {
    throw new Error('Invalid workspace inputs from the execution service.');
  }
  return { generation: generation, state, inputs: checked,
    ...(typeof reason === 'string' && /^[a-zA-Z0-9 _-]{1,72}$/.test(reason) && { reason }) };
}

export function isOutputDigest(value) {
  return typeof value === 'string' && digestPattern.test(value);
}

export function isTransferBytes(value) {
  return isBytes(value);
}

function contentLength(response, expected) {
  if (response.headers['content-length'] !== String(expected)) {
    response.destroy();
    throw new Error('The execution output size changed.');
  }
}

async function untilAbort(read, signal) {
  signal.throwIfAborted();
  const interrupted = Promise.withResolvers();
  using abort = addAbortListener(signal, () => interrupted.reject(signal.reason));
  return await Promise.race([read(), interrupted.promise]);
}

async function* checkedOutput(source, output, signal) {
  const digest = createHash('sha256');
  let bytes = 0;
  for await (const chunk of source) {
    signal.throwIfAborted();
    bytes += chunk.length;
    if (bytes > output.bytes) throw new Error('The execution output size changed.');
    digest.update(chunk);
    yield chunk;
  }
  signal.throwIfAborted();
  if (bytes !== output.bytes) throw new Error('The execution output ended before its declared size.');
  if (digest.digest('hex') !== output.sha256) throw new Error('The execution output failed SHA-256 verification.');
}

export function createBrokerClient(env) {
  const target = () => executorBrokerTarget(env);
  async function exchange(method, path, signal, timeoutMs, body, length) {
    const lifetime = AbortSignal.any([signal, AbortSignal.timeout(timeoutMs)]);
    const config = await untilAbort(target, lifetime);
    lifetime.throwIfAborted();
    const headers = { Accept: 'application/json' };
    if (typeof body === 'string') {
      headers['Content-Type'] = 'application/json';
      headers['Content-Length'] = Buffer.byteLength(body);
    } else if (body !== undefined) {
      headers['Content-Type'] = 'application/octet-stream';
      headers['Content-Length'] = length;
    }
    const options = { method, path, headers, signal: lifetime, agent: false };
    let input;
    const output = new Promise((resolve, reject) => {
      const receive = res => {
        if (!res.statusCode || res.statusCode < 200 || res.statusCode >= 300) {
          res.destroy();
          reject(new BrokerError(res.statusCode ?? 503));
        } else resolve(res);
      };
      const req = config.backend === 'container'
        ? requestHttp({ ...options, socketPath: config.socketPath }, receive)
        : requestHttps(config.origin, { ...options, ...config.tlsOptions }, receive);
      req.once('error', reject);
      if (typeof body === 'string' || body === undefined) req.end(body);
      else input = pipeline(body, req, { signal: lifetime });
    });
    if (!input) return output;
    const [response] = await Promise.all([output, input]);
    return response;
  }
  async function json(method, path, signal, body, bytes, timeout = 5000) {
    const encoded = body === undefined ? undefined : bytes === undefined ? JSON.stringify(body) : body;
    const response = await exchange(method, path, signal, timeout, encoded, bytes);
    const chunks = [];
    let size = 0;
    for await (const chunk of response) {
      size += chunk.length;
      if (size > metadataLimit) throw new Error('The execution service returned too much metadata.');
      chunks.push(chunk);
    }
    return size ? object(JSON.parse(Buffer.concat(chunks).toString('utf8'))) : {};
  }
  return {
    async ready(signal) {
      const info = await json('GET', '/readyz', signal, undefined, undefined, 2500);
      if (info.ready !== true || info.protocol !== 1 || info.backend !== (await target()).backend) return null;
      return {
        network: info.backend === 'vmm' && info.network === 'public-ipv4' ? 'public-ipv4' : 'offline',
        turnWorkspace: info.workspaceLifetime === 'turn',
      };
    },
    json,
    async open(path, bytes, signal) {
      const response = await exchange('GET', path, signal, transferTimeout);
      contentLength(response, bytes);
      return response;
    },
  };
}

// The address of a workspace and of an operation on the broker.
export const scopePath = scope => '/v1/scopes/' + scope;
export const opPath = operation => '/v1/operations/' + operation;

// An ID that names a delivered file: derived from the operation and the name, so the same output read twice keeps
// one identity.
export function deliveryId(operationId, outputName) {
  const id = hash(operationId, outputName);
  return id.slice(0, 8) + '-' + id.slice(8, 12) + '-4' + id.slice(13, 16) +
    '-8' + id.slice(17, 20) + '-' + id.slice(20, 32);
}

export async function readScope(client, scope, signal, isValidId, filesGeneration) {
  if (filesGeneration !== undefined && !isWorkspaceGeneration(filesGeneration)) throw new Error('Invalid workspace generation.');
  const path = scopePath(scope) + (filesGeneration ? '/files/' + filesGeneration : '');
  const reply = await client.json('GET', path, signal);
  const result = parseScope(reply, isValidId);
  if (filesGeneration && result.state === 'active' && result.generation === filesGeneration &&
      Array.isArray(reply.files) && reply.files.length <= 16 && reply.files.every(isSafeFilename)) {
    result.files = reply.files;
  }
  return result;
}

// The declared outputs of a finished operation. Each opens its bytes with the size and the digest checked.
export function collectOutputs(client, operation, outputs, result, signal) {
  const seen = new Set();
  return (result.outputs ?? []).map(item => {
    const { name, bytes, sha256 } = object(item);
    if (typeof name !== 'string' || !outputs.includes(name) || seen.has(name) ||
        typeof bytes !== 'number' || !isBytes(bytes) || !isOutputDigest(sha256)) {
      throw new Error('The execution service returned an unexpected output.');
    }
    seen.add(name);
    const declared = { name, bytes, sha256 };
    return { ...declared, id: deliveryId(operation, name),
      async open() {
        const source = await client.open(opPath(operation) + '/outputs/' + encodeURIComponent(name), bytes, signal);
        return checkedOutput(source, declared, signal);
      },
    };
  });
}

// The reason a command did not run, as the product that asked for it states it.
export function executionFailure(error, { runRequested, finished, operationAborted }) {
  if (operationAborted) return new Error('Native execution was cancelled.');
  if (error instanceof BrokerError || error instanceof SyntaxError ||
      (error instanceof Error && ('code' in error || error.name === 'TimeoutError'))) {
    if (error instanceof BrokerError && error.status === 409) {
      return new Error('The native workspace or operation changed. Check whether it was destroyed before retrying.');
    }
    const failed = new Error('Native execution could not complete.' +
      (runRequested && !finished ? ' A disconnected command may have started.' : ''));
    // The status stays on the error, so a product can name what the broker refused without parsing a message.
    if (error instanceof BrokerError) failed.status = error.status;
    return failed;
  }
  return error;
}

// Runs one command in its workspace: the workspace is read, the inputs are bound and uploaded under a lease that is
// renewed while the command runs, and the command ends with its result. Every step is authorized before it starts,
// so a product can stop a command the moment access to one of its files is withdrawn.
export async function runInWorkspace(client, options) {
  const { scope, operationId, command, signal } = options;
  const stopRenewal = new AbortController();
  let started = false;
  let finished = false;
  let runRequested = false;
  let leaseFailure;
  let renewal;
  let released = false;
  let handedOver = false;
  try {
    const authorize = async (checkSignal = signal) => {
      checkSignal.throwIfAborted();
      await options.authorize(checkSignal);
      checkSignal.throwIfAborted();
    };
    await authorize();
    started = true;
    const prepared = await client.json('POST', '/v1/prepare', signal, {
      scope, operationId, recreate: options.recreate === true, expectedGeneration: options.expectedGeneration ?? null,
      inputs: options.inputs.map(({ id, alias, bytes }) => ({ id, alias, bytes })),
      outputs: options.outputs.map(name => ({ name })), command, timeoutSeconds: options.timeoutSeconds,
    }, undefined, options.prepareTimeoutMs);
    if (prepared.operationId !== operationId || !isWorkspaceGeneration(prepared.generation) || !Array.isArray(prepared.missing) ||
        prepared.missing.length > options.inputs.length || new Set(prepared.missing).size !== prepared.missing.length) {
      throw new Error('Invalid execution preparation response.');
    }
    await authorize();
    // The product records the generation that was admitted, so a later call finds the same workspace.
    await options.onAdmitted?.(prepared.generation);
    const leaseSignal = AbortSignal.any([signal, stopRenewal.signal]);
    const confirmLease = async () => {
      try {
        await authorize(leaseSignal);
        const reply = await client.json('POST', opPath(operationId) + '/renew', leaseSignal, {});
        if (reply.ok !== true) throw new Error('Invalid native execution lease response.');
      } catch (error) {
        if (leaseSignal.aborted) throw error;
        leaseFailure = new Error('Native execution stopped because its authorization lease could not be confirmed.');
        stopRenewal.abort();
        // The product stops the operation it is tracking, as it does when a command is cancelled.
        await options.onLeaseLost?.().catch(() => undefined);
        throw leaseFailure;
      }
    };
    await confirmLease();
    renewal = (async () => {
      try {
        while (!leaseSignal.aborted) {
          await delay(options.leaseRenewMs ?? 10_000, undefined, { signal: leaseSignal, ref: false });
          await confirmLease();
        }
      } catch {
        // confirmLease already stopped the operation when renewal failed.
      }
    })();
    for (const alias of prepared.missing) {
      const item = options.inputs.find(input => input.alias === alias);
      if (!item) throw new Error('The execution service requested an unexpected input.');
      await authorize();
      const digest = createHash('sha256');
      let size = 0;
      async function* bytes() {
        for await (const chunk of await item.open()) {
          signal.throwIfAborted();
          size += chunk.length;
          if (size > item.bytes) throw new Error('An execution input changed size.');
          digest.update(chunk);
          yield chunk;
        }
        if (size !== item.bytes) throw new Error('An execution input changed size.');
      }
      const transferred = await client.json('PUT', opPath(operationId) + '/inputs/' + encodeURIComponent(item.alias),
        signal, bytes(), item.bytes, transferTimeout);
      if (transferred.bytes !== item.bytes || !isOutputDigest(transferred.sha256) || transferred.sha256 !== digest.digest('hex')) {
        throw new Error('An execution input failed its integrity check.');
      }
    }
    await authorize();
    runRequested = true;
    const result = object(await client.json('POST', opPath(operationId) + '/run', signal, undefined, undefined, 14 * 60_000));
    finished = true;
    await authorize();
    if (result.generation !== prepared.generation || typeof result.status !== 'string' || !allowedStatuses.has(result.status) ||
        (result.exitCode !== null && (!Number.isInteger(result.exitCode) || result.exitCode < 0 || result.exitCode > 255)) ||
        typeof result.stdout !== 'string' || typeof result.stderr !== 'string' || !Array.isArray(result.outputs) ||
        result.outputs.length > options.outputs.length) throw new Error('Invalid native execution result.');
    const execution = {
      generation: result.generation, status: result.status, exitCode: result.exitCode,
      stdout: result.stdout, stderr: result.stderr, outputs: result.outputs,
    };
    // The renewal keeps running while the product publishes the outputs: the broker expires an operation whose
    // lease lapses, and a delivered file is still being read from it. The product ends it when it is done.
    const done = async () => {
      if (released) return;
      released = true;
      stopRenewal.abort();
      await renewal;
    };
    // The declared outputs are named before the lease passes over. A result the broker cannot describe throws here,
    // where the finally below still ends the lease, exactly as any other failure does.
    const outputs = collectOutputs(client, operationId, options.outputs, execution, signal);
    // The command finished, so the lease passes to the product with the outcome, and ends when it calls done().
    // The finally below then leaves the renewal running.
    handedOver = true;
    return { generation: prepared.generation, result: execution, outputs, done };
  } catch (error) {
    if (leaseFailure) throw leaseFailure;
    throw executionFailure(error, { runRequested, finished, operationAborted: signal.aborted });
  } finally {
    // Anything but a successful hand-over ends the lease here: a failure, a cancellation, or an output the broker
    // could not describe. A command that did not finish is also withdrawn from the broker.
    if (!handedOver) {
      stopRenewal.abort();
      await renewal;
      if (started && !finished) {
        await client.json('DELETE', opPath(operationId), AbortSignal.timeout(10_000)).catch(() => undefined);
      }
    }
  }
}
