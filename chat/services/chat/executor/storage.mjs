import { createHash, randomUUID } from 'node:crypto';
import { constants } from 'node:fs';
import { chmod, chown, lstat, mkdir, open, opendir, readdir, readFile, rename, rm, statfs, unlink } from 'node:fs/promises';
import { posix } from 'node:path';
import { Transform, Writable } from 'node:stream';
import { pipeline } from 'node:stream/promises';

const GiB = 1024 ** 3;
const leafPattern = /^[A-Za-z0-9][A-Za-z0-9._-]{0,127}(?![\s\S])/;
const safeTreePath = /^\/(?:[A-Za-z0-9_@.-]+\/)*[A-Za-z0-9_@.-]+(?![\s\S])/;
const safeId = /^[a-z0-9][a-z0-9-]{0,47}(?![\s\S])/;
const rootFlag = constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_DIRECTORY;
const fileFlags = constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK;

export class ExecutorStorageError extends Error {
  constructor(status, code) {
    super(code);
    this.status = status;
    this.code = code;
  }
}

function unavailable() {
  return new ExecutorStorageError(503, 'storage_unavailable');
}

function id(value) {
  if (typeof value !== 'string' || !safeId.test(value)) throw unavailable();
  return value;
}

function leaf(value) {
  if (typeof value !== 'string' || !leafPattern.test(value)) throw unavailable();
  return value;
}

function treePath(value) {
  if (typeof value !== 'string' || !safeTreePath.test(value) || posix.normalize(value) !== value ||
      value.endsWith('/.') || value.endsWith('/..')) throw unavailable();
  return value;
}

async function tryStat(path) {
  return lstat(path).catch(error => {
    if (error.code !== 'ENOENT') throw error;
  });
}

// Validate each ancestor with lstat. An unprivileged task cannot replace any
// path component above its own mounted directory.
export async function assertTrustedTree(path) {
  treePath(path);
  let current = '';
  for (const component of path.slice(1).split('/')) {
    current += `/${component}`;
    const info = await lstat(current);
    if (!info.isDirectory() || info.uid !== 0 || (info.mode & 0o022) !== 0) throw unavailable();
  }
}

function below(root, child) {
  return child.startsWith(`${root}/`);
}

function mountFields(text) {
  return text.trim().split('\n').map(line => {
    const [left, right] = line.split(' - ');
    const [, , device, root, path, flags] = left.split(' ');
    const [type, source] = right.split(' ');
    return {
      device, root, type, source, flags: flags.split(','),
      path: path.replace(/\\([0-7]{3})/g, (_, octal) => String.fromCharCode(parseInt(octal, 8))),
    };
  });
}

function mountDevice(stat) {
  const dev = stat.dev;
  const major = ((dev >> 8n) & 0xfffn) | ((dev >> 32n) & 0xfffff000n);
  const minor = (dev & 0xffn) | ((dev >> 12n) & 0xffffff00n);
  return `${major}:${minor}`;
}

async function assertSlot(slot, mounts, workBytes) {
  await assertTrustedTree(slot.root);
  const exact = mounts.filter(entry => entry.path === slot.root);
  const mount = exact[0];
  if (exact.length !== 1 || mount.type !== 'ext4' || mount.root !== '/' ||
      !/^\/dev\/loop[0-9]+$/.test(mount.source) || !/^\d+:\d+$/.test(mount.device) ||
      !['rw', 'nosuid', 'nodev'].every(flag => mount.flags.includes(flag)) ||
      mounts.some(entry => below(slot.root, entry.path) || (entry !== mount && entry.device === mount.device))) {
    throw unavailable();
  }
  const info = await lstat(slot.root, { bigint: true });
  if (mountDevice(info) !== mount.device) throw unavailable();
  const device = `/sys/dev/block/${mount.device}`;
  const [size, backingFile] = await Promise.all([
    readFile(`${device}/size`, 'utf8'),
    readFile(`${device}/loop/backing_file`, 'utf8'),
  ]);
  if (!/^\d+$/.test(size.trim()) || !backingFile.trim() ||
      BigInt(size.trim()) * 512n > BigInt(workBytes) || BigInt(size.trim()) === 0n) throw unavailable();
  return info.dev;
}

async function syncDirectory(path) {
  const handle = await open(path, rootFlag);
  try { await handle.sync(); } finally { await handle.close(); }
}

async function assertTaskDirectory(path, uid, dev) {
  const info = await lstat(path, { bigint: true });
  if (!info.isDirectory() || info.uid !== BigInt(uid) || info.dev !== dev) throw unavailable();
}

// How long a file of /work survives its last read or write. It is renewed by the access itself: the time of a file
// is the latest of when it was written, renamed or read.
const defaultWorkTtlMs = 24 * 60 * 60_000;
// The sweep walks a bounded number of entries, so a workspace that was filled with files cannot hold a command.
const maxSweepEntries = 50_000;
// The directories a command makes on its own: they are the environment and not the work, so they stay while the
// workspace is in use.
const keptWorkEntries = new Set(['home', 'tmp', 'venv']);

// The last time a file was used, in milliseconds, from the times the filesystem keeps. A time that is not a whole
// second is read from the nanoseconds the bigint stat carries.
function lastUsedMs(info, nowMs) {
  const at = Number(info.atimeNs ?? info.atimeMs * 1e6) / 1e6;
  const mt = Number(info.mtimeNs ?? info.mtimeMs * 1e6) / 1e6;
  const ct = Number(info.ctimeNs ?? info.ctimeMs * 1e6) / 1e6;
  return Math.max(at, mt, ct, 0);
}

// Called only with an idle slot held by the scheduler. Do not open files, walk subdirectories or sweep expired
// entries: even a read would renew a file. Bound directory traversal independently of the number of usable names.
export async function listWork(work, uid, device, ttlMs, nowMs) {
  await assertTaskDirectory(work, uid, device);
  const names = [];
  let visited = 0;
  for await (const child of await opendir(work)) {
    if (++visited > 128) break;
    if (!child.isFile() || !leafPattern.test(child.name) || keptWorkEntries.has(child.name)) continue;
    const info = await lstat(posix.join(work, child.name), { bigint: true });
    if (!info.isFile() || info.nlink !== 1n || info.dev !== device || info.uid !== BigInt(uid) ||
        lastUsedMs(info, nowMs) < nowMs - ttlMs) continue;
    names.push(child.name);
    if (names.length === 16) break;
  }
  return names.sort();
}

// Removes the files of a /work that have outlived the TTL, each on the time of its own last use, and returns the
// newest use among those that remain. Only regular files and directories below work are touched: nothing is
// followed, and nothing outside work is reached. A directory goes once it is empty and old.
export async function expireWork(work, ttlMs, nowMs) {
  let entries = 0;
  // Returns the newest use among the entries that remain under this directory, or 0 when it holds none. Each
  // directory keeps its own maximum: what a sibling holds says nothing about whether this one is still in use.
  async function walk(directory, depth) {
    let newest = 0;
    if (depth > 32 || entries >= maxSweepEntries) return 0;
    const children = await readdir(directory, { withFileTypes: true }).catch(() => []);
    for (const child of children) {
      if (++entries >= maxSweepEntries) return 0;
      const path = posix.join(directory, child.name);
      if (child.isSymbolicLink()) {
        // A link is not followed and holds nothing: it goes with the file it named.
        await unlink(path).catch(() => {});
        continue;
      }
      if (keptWorkEntries.has(child.name) && directory === work) {
        newest = Math.max(newest, nowMs);
        continue;
      }
      const info = await lstat(path, { bigint: true }).catch(() => undefined);
      if (!info) continue;
      if (info.isDirectory()) {
        // A directory is as old as what it holds. Its own time counts for nothing: removing an expired file
        // updates it, which would keep an emptied directory forever.
        const inner = await walk(path, depth + 1);
        if (inner < nowMs - ttlMs) await rm(path, { recursive: true, force: true }).catch(() => {});
        else newest = Math.max(newest, inner);
        continue;
      }
      const used = lastUsedMs(info, nowMs);
      if (used < nowMs - ttlMs) await unlink(path).catch(() => {});
      else newest = Math.max(newest, used);
    }
    return newest;
  }
  return await walk(work, 0);
}

function sizedTransfer(bytes, digest) {
  let received = 0;
  return new Transform({
    transform(chunk, _encoding, callback) {
      received += chunk.length;
      if (received > bytes) return callback(new ExecutorStorageError(400, 'input_size_mismatch'));
      digest.update(chunk);
      callback(null, chunk);
    },
    flush(callback) {
      callback(received === bytes ? null : new ExecutorStorageError(400, 'input_size_mismatch'));
    },
  });
}

function writeToHandle(handle) {
  async function writeChunk(chunk) {
    let offset = 0;
    while (offset < chunk.length) {
      const { bytesWritten } = await handle.write(chunk, offset, chunk.length - offset);
      if (bytesWritten === 0) throw new ExecutorStorageError(507, 'input_disk_full');
      offset += bytesWritten;
    }
  }
  return new Writable({
    write(chunk, _encoding, done) { void writeChunk(chunk).then(() => done(), done); },
  });
}

/** Broker-side files. Only confirmed stopped task trees are read or retired. */
export function createExecutorStorage({ inputRoot, slots, workBytes = 4 * GiB,
  minFreeInputBytes = 512 * 1024 ** 2, workTtlMs = defaultWorkTtlMs, recover } = {}) {
  treePath(inputRoot);
  if (!Number.isSafeInteger(workBytes) || workBytes < 16 * 1024 ** 2 ||
      !Number.isSafeInteger(minFreeInputBytes) || minFreeInputBytes < 0 ||
      !Number.isSafeInteger(workTtlMs) || workTtlMs < 1000 ||
      !Array.isArray(slots) || slots.length === 0 || typeof recover !== 'function') throw unavailable();
  for (const slot of slots) {
    id(slot.id);
    treePath(slot.root);
    if (!Number.isInteger(slot.uid) || slot.uid < 20_000 || slot.uid > 65_533) throw unavailable();
  }
  let activeTransferBytes = 0;
  const mounts = async () => mountFields(await readFile('/proc/self/mountinfo', 'utf8'));
  const inputFor = generation => `${inputRoot}/${id(generation)}/input`;
  const ownerFor = slot => `${slot.root}/.executor-generation`;
  const workFor = slot => `${slot.root}/work`;
  const opFor = (slot, operationId) => `${slot.root}/ops/${id(operationId)}`;

  async function assertInputRoot(entries) {
    await assertTrustedTree(inputRoot);
    if (entries.some(entry => below(inputRoot, entry.path))) throw unavailable();
  }

  function configuredSlot(slot) {
    const actual = slots.find(item => item.id === slot.id);
    if (actual?.root !== slot.root || actual.uid !== slot.uid) throw unavailable();
    return actual;
  }

  async function assertOwns(generation, slot, allowMissing = false) {
    const owner = ownerFor(slot);
    const value = await tryStat(owner);
    if (allowMissing && !value) return false;
    if (!value?.isFile() || value.uid !== 0 || value.nlink !== 1 ||
        value.size !== id(generation).length || await readFile(owner, 'utf8') !== generation) throw unavailable();
    return true;
  }

  async function assertReady() {
    const entries = await mounts();
    await assertInputRoot(entries);
    await Promise.all(slots.map(slot => assertSlot(slot, entries, workBytes)));
  }

  async function provision(generation, proposedSlot) {
    const slot = configuredSlot(proposedSlot);
    const input = inputFor(generation);
    const entries = await mounts();
    await assertInputRoot(entries);
    await assertSlot(slot, entries, workBytes);
    if ((await Promise.all([workFor(slot), `${slot.root}/ops`, posix.dirname(input)].map(tryStat))).some(Boolean)) {
      throw unavailable();
    }
    const owner = await open(ownerFor(slot), 'wx', 0o600);
    try { await owner.writeFile(generation); await owner.sync(); } finally { await owner.close(); }
    await syncDirectory(slot.root);
    await mkdir(posix.dirname(input), { mode: 0o700 });
    await mkdir(input, { mode: 0o555 });
    await chmod(input, 0o555);
    await mkdir(`${slot.root}/ops`, { mode: 0o700 });
    await mkdir(workFor(slot), { mode: 0o700 });
    await chown(workFor(slot), slot.uid, slot.uid);
    await syncDirectory(posix.dirname(input));
    await syncDirectory(inputRoot);
    await syncDirectory(slot.root);
  }

  async function teardown(generation, proposedSlot) {
    const slot = configuredSlot(proposedSlot);
    const entries = await mounts();
    await assertInputRoot(entries);
    await assertSlot(slot, entries, workBytes);
    const paths = [workFor(slot), `${slot.root}/ops`, posix.dirname(inputFor(generation))];
    if (!await assertOwns(generation, slot, true)) {
      if ((await Promise.all(paths.map(tryStat))).some(Boolean)) throw unavailable();
      return;
    }
    for (const path of paths) await rm(path, { recursive: true, force: true });
    await syncDirectory(inputRoot);
    await unlink(ownerFor(slot));
    await syncDirectory(slot.root);
  }

  async function input(generation, proposedSlot, alias, bytes, source, signal) {
    const slot = configuredSlot(proposedSlot);
    const dir = inputFor(generation);
    const target = `${dir}/${leaf(alias)}`;
    if (!Number.isSafeInteger(bytes) || bytes < 0 || bytes > 10 * GiB) {
      throw new ExecutorStorageError(413, 'input_too_large');
    }
    const entries = await mounts();
    await assertInputRoot(entries);
    await assertSlot(slot, entries, workBytes);
    await assertOwns(generation, slot);
    await assertTrustedTree(dir);
    if (await tryStat(target)) throw new ExecutorStorageError(409, 'input_publish_unknown');
    activeTransferBytes += bytes;
    const staging = `${dir}/.partial-${randomUUID()}`;
    let published = false;
    let handle;
    try {
      const fs = await statfs(dir, { bigint: true });
      if (fs.bavail * fs.bsize < BigInt(activeTransferBytes) + BigInt(minFreeInputBytes)) {
        throw new ExecutorStorageError(507, 'input_disk_full');
      }
      handle = await open(staging, 'wx', 0o400);
      const digest = createHash('sha256');
      await pipeline(source, sizedTransfer(bytes, digest), writeToHandle(handle), { signal });
      await handle.chmod(0o444);
      await handle.sync();
      await handle.close();
      handle = undefined;
      signal?.throwIfAborted();
      await rename(staging, target);
      published = true;
      await syncDirectory(dir);
      return { bytes, sha256: digest.digest('hex') };
    } catch (error) {
      if (published) throw new ExecutorStorageError(503, 'input_publish_unknown');
      if (error.code === 'ENOSPC' || error.code === 'EDQUOT') throw new ExecutorStorageError(507, 'input_disk_full');
      throw error;
    } finally {
      activeTransferBytes -= bytes;
      if (handle) await handle.close().catch(() => {});
      if (!published) await unlink(staging).catch(error => {
        if (error.code !== 'ENOENT') throw new ExecutorStorageError(503, 'input_publish_unknown');
      });
    }
  }

  async function verifyMounts({ slot: proposedSlot, mounts: paths, operationId, generationId }) {
    const slot = configuredSlot(proposedSlot);
    const entries = await mounts();
    await assertInputRoot(entries);
    const device = await assertSlot(slot, entries, workBytes);
    await assertOwns(generationId, slot);
    const op = opFor(slot, operationId);
    if (paths.input !== inputFor(generationId) || paths.work !== workFor(slot) ||
        paths.output !== `${op}/out`) return false;
    await assertTrustedTree(paths.input);
    await assertTrustedTree(op);
    await assertTaskDirectory(paths.work, slot.uid, device);
    await assertTaskDirectory(paths.output, slot.uid, device);
    return true;
  }

  async function prepareRun(generation, proposedSlot, operationId) {
    const slot = configuredSlot(proposedSlot);
    const op = opFor(slot, operationId);
    const entries = await mounts();
    await assertInputRoot(entries);
    const device = await assertSlot(slot, entries, workBytes);
    await assertOwns(generation, slot);
    const input = inputFor(generation);
    const work = workFor(slot);
    const output = `${op}/out`;
    await assertTrustedTree(input);
    await assertTrustedTree(posix.dirname(op));
    await assertTaskDirectory(work, slot.uid, device);
    // Each file of /work lives for the TTL after its own last use, so a workspace in use keeps what it uses and
    // loses what it has not touched. The command that follows sees what survived. The newest use is returned, so
    // the idle clock of the workspace follows its files rather than the command that happens to run.
    const lastUsed = await expireWork(work, workTtlMs, Date.now());
    await mkdir(op, { mode: 0o700 });
    await mkdir(output, { mode: 0o700 });
    await chown(output, slot.uid, slot.uid);
    await syncDirectory(op);
    await syncDirectory(posix.dirname(op));
    return { input, work, output, lastUsed };
  }

  async function workspaceFiles(generation, proposedSlot) {
    const slot = configuredSlot(proposedSlot);
    const device = await assertSlot(slot, await mounts(), workBytes);
    await assertOwns(generation, slot);
    return listWork(workFor(slot), slot.uid, device, workTtlMs, Date.now());
  }

  async function openCheckedOutput(generation, proposedSlot, operationId, name) {
    const slot = configuredSlot(proposedSlot);
    const device = await assertSlot(slot, await mounts(), workBytes);
    await assertOwns(generation, slot);
    const op = opFor(slot, operationId);
    await assertTrustedTree(op);
    await assertTaskDirectory(`${op}/out`, slot.uid, device);
    const handle = await open(`${op}/out/${leaf(name)}`, fileFlags)
      .catch(() => { throw new ExecutorStorageError(404, 'invalid_output'); });
    try {
      const info = await handle.stat({ bigint: true });
      if (!info.isFile() || info.nlink !== 1n || info.dev !== device || info.uid !== BigInt(slot.uid) ||
          info.size > BigInt(Math.min(workBytes, 10 * GiB))) throw new ExecutorStorageError(404, 'invalid_output');
      return { handle, bytes: Number(info.size) };
    } catch (error) {
      await handle.close();
      throw error;
    }
  }

  async function recordOutputs(generation, slot, operationId, names, signal) {
    const result = [];
    const buffer = Buffer.allocUnsafe(1024 * 1024);
    for (const entry of names) {
      signal?.throwIfAborted();
      const name = typeof entry === 'string' ? entry : entry.name;
      const { handle, bytes } = await openCheckedOutput(generation, slot, operationId, name);
      try {
        const digest = createHash('sha256');
        let offset = 0;
        while (offset < bytes) {
          signal?.throwIfAborted();
          const { bytesRead } = await handle.read(buffer, 0, Math.min(buffer.length, bytes - offset), offset);
          if (!bytesRead) throw new ExecutorStorageError(404, 'invalid_output');
          digest.update(buffer.subarray(0, bytesRead));
          offset += bytesRead;
        }
        signal?.throwIfAborted();
        if ((await handle.stat()).size !== bytes) throw new ExecutorStorageError(404, 'invalid_output');
        result.push({ name, bytes, sha256: digest.digest('hex') });
      } finally {
        await handle.close();
      }
    }
    return result;
  }

  async function openOutput(generation, slot, operationId, name, expectedBytes) {
    const { handle, bytes } = await openCheckedOutput(generation, slot, operationId, name);
    if (bytes !== expectedBytes) {
      await handle.close();
      throw new ExecutorStorageError(404, 'invalid_output');
    }
    return { bytes, stream: handle.createReadStream() };
  }

  return Object.freeze({ assertReady, provision, teardown, input, verifyMounts, prepareRun, workspaceFiles,
    recordOutputs, openOutput, recover });
}
