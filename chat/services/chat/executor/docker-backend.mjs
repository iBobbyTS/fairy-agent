import { spawn } from 'node:child_process';
import { posix } from 'node:path';

const idPattern = /^[a-z0-9][a-z0-9-]{0,47}(?![\s\S])/;
const digestPattern = /^sha256:[a-f0-9]{64}(?![\s\S])/;
const containerIdPattern = /^[a-f0-9]{64}$/;
const controlTimeoutMs = 5_000;
const lifecycleTimeoutMs = 30_000;
const controlOutputBytes = 128 * 1024;
const emptyResult = { exitCode: null, stdout: '', stderr: '', stdoutTruncated: false, stderrTruncated: false };

export class DockerBackendUnavailable extends Error {
  constructor(reason) {
    super('Native execution is unavailable.');
    this.name = 'DockerBackendUnavailable';
    this.reason = reason;
  }
}

function safePath(path) {
  return typeof path === 'string' && /^\/(?:[A-Za-z0-9_@.-]+\/)*[A-Za-z0-9_@.-]+(?![\s\S])/.test(path)
    && path === posix.normalize(path) && !path.endsWith('/.') && !path.endsWith('/..');
}

function contained(root, path) {
  return path === root || path.startsWith(`${root}/`);
}

function configFor(source) {
  const { dockerPath = '/usr/local/bin/docker', socketPath = '/var/run/docker.sock', imageId, instanceId,
    inputRoot, slots, cpuSet, memoryBytes = 1024 ** 3, tmpBytes = 32 * 1024 ** 2, processLimit = 64,
    maxOutputBytes = 64 * 1024, maxStreamBytes = 4 * 1024 ** 2, maxTimeoutMs = 600_000,
    allowNprocFallback = false, verifyMounts, verifyPublicNetwork } = source;
  const within = (value, min, max) => Number.isSafeInteger(value) && value >= min && value <= max;
  if (!safePath(dockerPath) || !safePath(socketPath) || !safePath(inputRoot) || typeof verifyMounts !== 'function'
    || typeof imageId !== 'string' || !digestPattern.test(imageId)
    || typeof instanceId !== 'string' || !idPattern.test(instanceId)
    || typeof cpuSet !== 'string' || cpuSet.length > 256 || !/^\d{1,4}(?:-\d{1,4})?(?:,\d{1,4}(?:-\d{1,4})?)*(?![\s\S])/.test(cpuSet)
    || !within(memoryBytes, 64 * 1024 ** 2, 128 * 1024 ** 3) || !within(tmpBytes, 1024 ** 2, memoryBytes / 4)
    || !within(processLimit, 8, 256) || !within(maxOutputBytes, 1, 1024 ** 2)
    || !within(maxStreamBytes, maxOutputBytes, 16 * 1024 ** 2) || !within(maxTimeoutMs, 1, 600_000)
    || typeof allowNprocFallback !== 'boolean' || (verifyPublicNetwork !== undefined && typeof verifyPublicNetwork !== 'function')
    || !Array.isArray(slots) || slots.length === 0 || slots.length > 128) {
    throw new TypeError('Invalid native execution configuration.');
  }
  const slotMap = new Map();
  const usedUids = new Set();
  const roots = [inputRoot];
  for (const slot of slots) {
    if (typeof slot?.id !== 'string' || !idPattern.test(slot.id) || slotMap.has(slot.id)
      || !within(slot.uid, 20_000, 65_533) || usedUids.has(slot.uid) || !safePath(slot.root)
      || roots.some(root => contained(root, slot.root) || contained(slot.root, root))) {
      throw new TypeError('The execution slots require disjoint roots and dedicated UIDs.');
    }
    slotMap.set(slot.id, Object.freeze({ id: slot.id, uid: slot.uid, root: slot.root }));
    usedUids.add(slot.uid);
    roots.push(slot.root);
  }
  return { dockerPath, socketPath, imageId, instanceId, inputRoot, slotMap, cpuSet, memoryBytes, tmpBytes,
    processLimit, maxOutputBytes, maxStreamBytes, maxTimeoutMs, allowNprocFallback, verifyMounts, verifyPublicNetwork };
}

function capture(limit) {
  const buffer = Buffer.alloc(limit);
  let bytes = 0;
  return {
    add(chunk) {
      if (bytes < limit) chunk.copy(buffer, bytes, 0, Math.min(chunk.length, limit - bytes));
      bytes += chunk.length;
    },
    text: () => buffer.toString('utf8', 0, Math.min(bytes, limit)),
    truncated: () => bytes > limit,
  };
}

function dockerInvoker({ dockerPath, socketPath }) {
  // A fixed daemon endpoint and empty CLI home keep login, proxy, context and plugin config out of the child.
  return (args, { stdin, signal, timeoutMs, maxOutputBytes, maxStreamBytes }) => new Promise(resolve => {
    if (signal?.aborted) {
      resolve({ ...emptyResult, code: null, interrupted: 'cancelled' });
      return;
    }
    const stdout = capture(maxOutputBytes);
    const stderr = capture(maxOutputBytes);
    const child = spawn(dockerPath, ['--host', `unix://${socketPath}`, ...args], {
      stdio: ['pipe', 'pipe', 'pipe'],
      cwd: '/',
      env: { HOME: '/nonexistent', DOCKER_CONFIG: '/nonexistent', PATH: '/usr/sbin:/usr/bin:/sbin:/bin', LANG: 'C' },
    });
    let streamBytes = 0;
    let interrupted;
    const interrupt = reason => {
      if (interrupted) return;
      interrupted = reason;
      child.kill('SIGKILL');
    };
    const addOutput = target => chunk => {
      target.add(chunk);
      streamBytes += chunk.length;
      if (streamBytes > maxStreamBytes) interrupt('output_limit');
    };
    child.stdout.on('data', addOutput(stdout));
    child.stderr.on('data', addOutput(stderr));
    child.stdin.on('error', () => {});
    child.once('error', () => { interrupted ??= 'unknown'; });
    const cancel = () => interrupt('cancelled');
    const timer = setTimeout(() => interrupt('timed_out'), timeoutMs);
    signal?.addEventListener('abort', cancel, { once: true });
    child.once('close', code => {
      clearTimeout(timer);
      signal?.removeEventListener('abort', cancel);
      resolve({ code, interrupted, stdout: stdout.text(), stderr: stderr.text(),
        stdoutTruncated: stdout.truncated(), stderrTruncated: stderr.truncated() });
    });
    child.stdin.end(stdin);
  });
}

function parsedOutput(result) {
  if (result.code !== 0 || result.interrupted || result.stdoutTruncated) return null;
  try { return JSON.parse(result.stdout); } catch { return null; }
}

function features(info) {
  const options = Array.isArray(info?.SecurityOptions) ? info.SecurityOptions : [];
  const seccomp = options.some(option => typeof option === 'string' && /^name=seccomp(?:,profile=builtin)?$/.test(option));
  if (!seccomp) throw new DockerBackendUnavailable('seccomp');
  if (info.OSType !== 'linux' || !info.MemoryLimit || !info.SwapLimit || !info.CPUSet || !info.Runtimes?.runc) {
    throw new DockerBackendUnavailable('kernel_limits');
  }
  return { pids: info.PidsLimit === true, appArmor: options.includes('name=apparmor') };
}

function fixedTemplate(config, profile, slot, operationId, mounts) {
  const bind = (src, dst, readOnly = false) => `type=bind,src=${src},dst=${dst},bind-propagation=rprivate,${profile.bindOption}${readOnly ? ',readonly' : ''}`;
  return ['container', 'create', '--name', `chat-exec-${config.instanceId}-${operationId}`,
    '--label', `app.chat.executor.instance=${config.instanceId}`, '--label', `app.chat.executor.operation=${operationId}`,
    '--pull', 'never', '--runtime', 'runc', '--restart', 'no', '--no-healthcheck', '--hostname', 'chat-executor',
    '--interactive', '--attach', 'stdin', '--attach', 'stdout', '--attach', 'stderr', '--init',
    '--network', profile.networkId ?? 'none',
    ...(profile.networkId ? ['--dns', '1.1.1.1', '--dns', '9.9.9.9', '--sysctl', 'net.ipv6.conf.all.disable_ipv6=1',
      '--mount', bind('/run/chat-executor-engine/public-resolv.conf', '/etc/resolv.conf', true)] : []),
    '--ipc', 'private', '--cgroupns', 'private', '--read-only', '--cap-drop', 'ALL',
    '--security-opt', 'no-new-privileges=true', ...(profile.appArmor ? ['--security-opt', 'apparmor=docker-default'] : []),
    '--user', `${slot.uid}:${slot.uid}`, '--workdir', '/work', '--log-driver', 'none',
    '--cpuset-cpus', config.cpuSet, '--memory', String(config.memoryBytes), '--memory-swap', String(config.memoryBytes),
    ...(profile.pids ? ['--pids-limit', String(config.processLimit)] : []),
    '--ulimit', `nproc=${config.processLimit}:${config.processLimit}`, '--ulimit', 'nofile=512:512',
    '--ulimit', 'core=0:0', '--shm-size', String(config.tmpBytes),
    '--tmpfs', `/tmp:rw,noexec,nosuid,nodev,size=${config.tmpBytes},mode=0700,uid=${slot.uid},gid=${slot.uid}`,
    '--mount', bind(mounts.input, '/input', true), '--mount', bind(mounts.work, '/work'), '--mount', bind(mounts.output, '/out'),
    '--entrypoint', '/usr/bin/python3', config.imageId, '-I', '-B', '/opt/chat-executor/runner.py',
    ...(profile.networkId ? ['--public-internet'] : [])];
}

function taskRequest(config, request) {
  const { operationId, generationId, slotId, mounts, command, timeoutMs, signal } = request;
  const slot = config.slotMap.get(slotId);
  if (!slot || typeof operationId !== 'string' || !idPattern.test(operationId)
    || typeof generationId !== 'string' || !idPattern.test(generationId)) {
    throw new TypeError('Invalid execution operation identity.');
  }
  const expectedMounts = Object.freeze({ input: `${config.inputRoot}/${generationId}/input`,
    work: `${slot.root}/work`, output: `${slot.root}/ops/${operationId}/out` });
  if (!mounts || Object.entries(expectedMounts).some(([key, path]) => mounts[key] !== path)) {
    throw new TypeError('Invalid execution operation mounts.');
  }
  if (typeof command !== 'string' || !command.isWellFormed() || command.includes('\0')
    || command.length === 0 || Buffer.byteLength(command) > 64 * 1024
    || !Number.isSafeInteger(timeoutMs) || timeoutMs < 1 || timeoutMs > config.maxTimeoutMs
    || (signal !== undefined && !(signal instanceof AbortSignal))) {
    throw new TypeError('Invalid execution command or time limit.');
  }
  return { operationId, generationId, slot, mounts: expectedMounts, command, timeoutMs, signal };
}

function cancelledBeforeStart() {
  return { ...emptyResult, status: 'cancelled', started: false, cleanupConfirmed: true };
}

/** Private adapter for a broker that owns and fences each operation and its work disk. */
export function createDockerBackend(settings, invoke) {
  const config = configFor(settings);
  const call = invoke ?? dockerInvoker(config);
  const control = async (args, timeoutMs = controlTimeoutMs) => {
    try {
      return await call(args, { timeoutMs,
        maxOutputBytes: controlOutputBytes, maxStreamBytes: controlOutputBytes });
    } catch {
      return { ...emptyResult, code: null, interrupted: 'unknown' };
    }
  };

  async function assertReady() {
    const info = parsedOutput(await control(['info', '--format', '{{json .}}']));
    if (!info) throw new DockerBackendUnavailable('daemon');
    const capabilities = features(info);
    if (!capabilities.pids && !config.allowNprocFallback) throw new DockerBackendUnavailable('pids');
    const version = await control(['--version']);
    const cliMajor = Number(/^Docker version (\d+)\./.exec(version.stdout)?.[1]);
    if (version.code !== 0 || version.interrupted || !(cliMajor >= 24)) throw new DockerBackendUnavailable('docker_cli');
    const image = parsedOutput(await control(['image', 'inspect', '--format', '{{json .}}', config.imageId]));
    if (image?.Id !== config.imageId || image.Os !== 'linux' || !image.Config || Object.keys(image.Config.Volumes ?? {}).length) {
      throw new DockerBackendUnavailable('image');
    }
    let networkId;
    if (config.verifyPublicNetwork) {
      if (image.Config.Labels?.['app.chat.executor.environment'] !== 'public-v1') {
        throw new DockerBackendUnavailable('public_image');
      }
      networkId = await Promise.resolve().then(config.verifyPublicNetwork).catch(() => undefined);
      if (typeof networkId !== 'string' || !containerIdPattern.test(networkId)) {
        throw new DockerBackendUnavailable('public_network');
      }
    }
    return { ...capabilities, networkId, bindOption: cliMajor >= 25 ? 'bind-recursive=disabled' : 'bind-nonrecursive' };
  }

  async function run(request) {
    const task = taskRequest(config, request);
    if (task.signal?.aborted) return cancelledBeforeStart();
    const profile = await assertReady();
    const verified = await Promise.resolve().then(() => config.verifyMounts({ slot: task.slot, mounts: task.mounts,
      operationId: task.operationId, generationId: task.generationId })).catch(() => false);
    if (task.signal?.aborted) return cancelledBeforeStart();
    if (verified !== true) throw new DockerBackendUnavailable('mounts');

    // Complete the bounded create request independently of abort. Its exact ID is needed for safe cleanup.
    // These calls commit daemon metadata to disk. A busy guest can take longer
    // than the read-only probes, especially immediately after staging input.
    const created = await control(fixedTemplate(config, profile, task.slot, task.operationId, task.mounts), lifecycleTimeoutMs);
    const id = created.stdout.trim();
    if (created.code !== 0 || created.interrupted || created.stdoutTruncated || !containerIdPattern.test(id)) {
      // The broker must reconcile a possibly-created container by the persisted operation labels.
      return { ...emptyResult, status: 'unknown', started: false, cleanupConfirmed: false };
    }

    let result = { ...emptyResult, status: 'unknown', started: null };
    let cleanupConfirmed = false;
    try {
      if (task.signal?.aborted) result = cancelledBeforeStart();
      else {
        const execution = await call(['container', 'start', '--attach', '--interactive', id], {
          stdin: task.command, signal: task.signal, timeoutMs: task.timeoutMs,
          maxOutputBytes: config.maxOutputBytes, maxStreamBytes: config.maxStreamBytes,
        });
        if (execution.interrupted) result = { ...result, status: execution.interrupted };
        else {
          const state = parsedOutput(await control(['container', 'inspect', '--format', '{{json .State}}', id]));
          const started = typeof state?.StartedAt === 'string' && !state.StartedAt.startsWith('0001-');
          const stopped = started && state.Status === 'exited' && state.Running === false && state.Pid === 0;
          if (stopped && Number.isInteger(state.ExitCode) && state.ExitCode >= 0 && state.ExitCode <= 255
            && execution.code === state.ExitCode) {
            result = { status: 'exited', started: true, exitCode: state.ExitCode, stdout: execution.stdout,
              stderr: execution.stderr, stdoutTruncated: execution.stdoutTruncated, stderrTruncated: execution.stderrTruncated };
          }
        }
      }
    } catch {
      // Loss of the attach channel provides no evidence that the command never ran.
    } finally {
      // Docker removes the PID namespace and any remaining processes before acknowledging this request.
      const removed = await control(['container', 'rm', '--force', id], lifecycleTimeoutMs);
      cleanupConfirmed = removed.code === 0 && !removed.interrupted;
    }
    return { ...result, cleanupConfirmed };
  }

  return Object.freeze({ assertReady, run });
}
