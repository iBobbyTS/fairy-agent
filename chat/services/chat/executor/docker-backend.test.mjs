import assert from 'node:assert/strict';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import test from 'node:test';
import { createDockerBackend, DockerBackendUnavailable } from './docker-backend.mjs';

const imageId = `sha256:${'a'.repeat(64)}`;
const containerId = 'b'.repeat(64);
const settings = {
  imageId, instanceId: 'instance-1', inputRoot: '/trusted/staged', cpuSet: '0,2-3',
  slots: [{ id: 'slot-1', uid: 61_010, root: '/trusted/sandbox/slot-1' }],
  verifyMounts: async () => true,
};
const operation = {
  slotId: 'slot-1', generationId: 'generation-1', operationId: 'operation-1',
  command: "printf '%s\\n' '$HOME `literal`'", timeoutMs: 1_000,
  mounts: {
    input: '/trusted/staged/generation-1/input', work: '/trusted/sandbox/slot-1/work',
    output: '/trusted/sandbox/slot-1/ops/operation-1/out',
  },
};
const info = { SecurityOptions: ['name=seccomp,profile=builtin', 'name=apparmor'], OSType: 'linux',
  MemoryLimit: true, SwapLimit: true, CPUSet: true, PidsLimit: true, Runtimes: { runc: {} } };
const image = { Id: imageId, Os: 'linux', Config: { Volumes: null } };
const state = { StartedAt: '2026-01-01T00:00:00Z', Status: 'exited', Running: false, Pid: 0, ExitCode: 0 };

function processResult(overrides = {}) {
  return { code: 0, stdout: '', stderr: '', stdoutTruncated: false, stderrTruncated: false, ...overrides };
}

function simulated(responses = {}) {
  const calls = [];
  const invoke = async (args, options) => {
    const command = args[0] === 'info' || args[0] === '--version' ? args[0] : args[1];
    calls.push({ command, args, options });
    const response = responses[command];
    if (typeof response === 'function') return response(args, options);
    if (response) return processResult(response);
    switch (command) {
      case 'info': return processResult({ stdout: JSON.stringify(info) });
      case '--version': return processResult({ stdout: 'Docker version 29.2.1, build test' });
      case 'inspect': return processResult({ stdout: JSON.stringify(args[0] === 'image' ? image : state) });
      case 'create': return processResult({ stdout: `${containerId}\n` });
      case 'start': return processResult({ stdout: 'command output', stderr: 'command warning' });
      case 'rm': return processResult({ stdout: `${containerId}\n` });
      default: throw new Error(`Unexpected command ${command}`);
    }
  };
  return { calls, invoke };
}

test('launches only a fixed hardened container with exact scoped mounts and stdin command', async () => {
  const { calls, invoke } = simulated();
  let verified = false;
  const backend = createDockerBackend({ ...settings, verifyMounts: request => {
    assert.deepEqual(request, { slot: settings.slots[0], mounts: operation.mounts,
      operationId: operation.operationId, generationId: operation.generationId });
    assert.equal(calls.some(call => call.command === 'create'), false);
    verified = true;
    return true;
  } }, invoke);
  const result = await backend.run(operation);
  assert.equal(verified, true);
  assert.deepEqual(result, { status: 'exited', started: true, exitCode: 0, stdout: 'command output',
    stderr: 'command warning', stdoutTruncated: false, stderrTruncated: false, cleanupConfirmed: true });
  const create = calls.find(call => call.command === 'create');
  assert.equal(create.options.timeoutMs, 30_000);
  assert.equal(calls.find(call => call.command === 'info').options.timeoutMs, 5_000);
  const next = flag => create.args[create.args.indexOf(flag) + 1];
  assert.equal(next('--name'), 'chat-exec-instance-1-operation-1');
  assert.equal(next('--pull'), 'never');
  assert.equal(next('--runtime'), 'runc');
  assert.equal(next('--network'), 'none');
  assert.equal(next('--ipc'), 'private');
  assert.equal(next('--cgroupns'), 'private');
  assert.equal(next('--cap-drop'), 'ALL');
  assert.equal(next('--user'), '61010:61010');
  assert.equal(next('--cpuset-cpus'), '0,2-3');
  assert.equal(next('--memory'), String(1024 ** 3));
  assert.equal(next('--memory-swap'), next('--memory'));
  assert.equal(next('--pids-limit'), '64');
  assert.equal(next('--log-driver'), 'none');
  assert.ok(create.args.includes('--read-only'));
  assert.ok(create.args.includes('--init'));
  assert.ok(create.args.includes('--no-healthcheck'));
  assert.ok(create.args.includes('no-new-privileges=true'));
  assert.ok(create.args.includes('apparmor=docker-default'));
  assert.ok(create.args.includes('nproc=64:64'));
  assert.ok(create.args.includes('core=0:0'));
  assert.deepEqual(create.args.filter((_, index, args) => args[index - 1] === '--mount'), [
    `type=bind,src=${operation.mounts.input},dst=/input,bind-propagation=rprivate,bind-recursive=disabled,readonly`,
    `type=bind,src=${operation.mounts.work},dst=/work,bind-propagation=rprivate,bind-recursive=disabled`,
    `type=bind,src=${operation.mounts.output},dst=/out,bind-propagation=rprivate,bind-recursive=disabled`,
  ]);
  assert.deepEqual(create.args.slice(-6), ['--entrypoint', '/usr/bin/python3', imageId, '-I', '-B', '/opt/chat-executor/runner.py']);
  for (const call of calls) assert.ok(!call.args.includes(operation.command));
  assert.equal(calls.find(call => call.command === 'start').options.stdin, operation.command);
  assert.equal(calls.find(call => call.command === 'start').options.timeoutMs, operation.timeoutMs);
  assert.equal(calls.at(-1).options.timeoutMs, 30_000);
  assert.deepEqual(calls.at(-1).args, ['container', 'rm', '--force', containerId]);
});

test('public networking requires a verified network ID and a compatible fixed image', async () => {
  const networkId = 'c'.repeat(64);
  const custom = simulated({ inspect: args => processResult({ stdout: JSON.stringify(args[0] === 'image'
    ? { ...image, Config: { ...image.Config, Labels: { 'app.chat.executor.environment': 'public-v1' } } }
    : state) }) });
  for (const verifyPublicNetwork of [async () => undefined, async () => 'network-by-name']) {
    const backend = createDockerBackend({ ...settings, verifyPublicNetwork }, custom.invoke);
    await assert.rejects(() => backend.run(operation), error => error.reason === 'public_network');
  }
  assert.equal(custom.calls.some(call => call.command === 'create'), false);
  const old = createDockerBackend({ ...settings, verifyPublicNetwork: async () => networkId }, simulated().invoke);
  await assert.rejects(() => old.run(operation), error => error.reason === 'public_image');

  const backend = createDockerBackend({ ...settings, verifyPublicNetwork: async () => networkId }, custom.invoke);
  await backend.run(operation);
  const { args } = custom.calls.find(call => call.command === 'create');
  assert.equal(args[args.indexOf('--network') + 1], networkId);
  assert.equal(args.at(-1), '--public-internet');
  assert.ok(args.includes('--read-only'));
  assert.ok(args.includes('net.ipv6.conf.all.disable_ipv6=1'));
  assert.ok(args.some(arg => arg.includes('dst=/etc/resolv.conf,') && arg.endsWith(',readonly')));
  assert.ok(!args.includes('--privileged') && !args.includes('--publish') && !args.includes('--add-host'));
});

test('Docker 24 uses a non-recursive bind on every source and gates the explicit nproc fallback', async () => {
  const { calls, invoke } = simulated({ info: { stdout: JSON.stringify({ ...info, PidsLimit: false }) },
    '--version': { stdout: 'Docker version 24.0.2, build test' } });
  await assert.rejects(() => createDockerBackend(settings, invoke).run(operation), { reason: 'pids' });
  assert.equal(calls.some(call => call.command === 'create'), false);
  await createDockerBackend({ ...settings, allowNprocFallback: true }, invoke).run(operation);
  const args = calls.find(call => call.command === 'create').args;
  assert.equal(args.includes('--pids-limit'), false);
  assert.ok(args.includes('nproc=64:64'));
  assert.equal(args.filter(arg => arg.includes('bind-nonrecursive')).length, 3);
});

test('rejects weakened seccomp, missing kernel limits, implicit image volumes and unverified mounts', async () => {
  for (const missing of [['SecurityOptions', ['name=apparmor']], ['SecurityOptions', ['name=seccomp,profile=unconfined']],
    ['CPUSet', false], ['MemoryLimit', false], ['SwapLimit', false]]) {
    const { calls, invoke } = simulated({ info: { stdout: JSON.stringify({ ...info, [missing[0]]: missing[1] }) } });
    await assert.rejects(() => createDockerBackend(settings, invoke).run(operation), DockerBackendUnavailable);
    assert.equal(calls.some(call => call.command === 'create'), false);
  }
  const volume = simulated({ inspect: { stdout: JSON.stringify({ ...image, Config: { Volumes: { '/hidden': {} } } }) } });
  await assert.rejects(() => createDockerBackend(settings, volume.invoke).run(operation), { reason: 'image' });
  assert.equal(volume.calls.some(call => call.command === 'create'), false);
  const { calls, invoke } = simulated();
  const backend = createDockerBackend({ ...settings, verifyMounts: async () => { throw new Error('private host path'); } }, invoke);
  await assert.rejects(() => backend.run(operation), { message: 'Native execution is unavailable.', reason: 'mounts' });
  assert.equal(calls.some(call => call.command === 'create'), false);
});

test('rejects malformed identities, daemon options, untrusted mount paths and invalid commands', async () => {
  const { calls, invoke } = simulated();
  assert.throws(() => createDockerBackend({ ...settings, slots: [...settings.slots, { id: 'slot-2', uid: 61_010, root: '/other' }] }, invoke), /dedicated UIDs/);
  assert.throws(() => createDockerBackend({ ...settings, inputRoot: '/trusted/sandbox' }, invoke), /disjoint roots/);
  assert.throws(() => createDockerBackend({ ...settings, inputRoot: '/trusted/staged,bind-propagation=rshared' }, invoke), /Invalid native/);
  assert.throws(() => createDockerBackend({ ...settings, inputRoot: '/trusted/staged\n' }, invoke), /Invalid native/);
  assert.throws(() => createDockerBackend({ ...settings, imageId: 'runner:latest' }, invoke), /Invalid native/);
  const backend = createDockerBackend(settings, invoke);
  await assert.rejects(() => backend.run({ ...operation, slotId: 'unknown' }), /operation identity/);
  await assert.rejects(() => backend.run({ ...operation, operationId: 'operation-1\n' }), /operation identity/);
  await assert.rejects(() => backend.run({ ...operation, generationId: '../etc' }), /operation identity/);
  await assert.rejects(() => backend.run({ ...operation, mounts: { ...operation.mounts, input: '/trusted/staged' } }), /operation mounts/);
  await assert.rejects(() => backend.run({ ...operation, mounts: { ...operation.mounts, output: '/trusted/sandbox/slot-1/ops/operation-0/out' } }), /operation mounts/);
  for (const command of ['', '\0x', '\ud800', '中'.repeat(22000)]) await assert.rejects(() => backend.run({ ...operation, command }), /command or time limit/);
  assert.deepEqual(calls, []);
});

test('cancellation before create has no side effects, cancellation after create removes only the exact ID', async () => {
  const preAborted = simulated();
  const skipped = await createDockerBackend(settings, preAborted.invoke).run({ ...operation, signal: AbortSignal.abort() });
  assert.deepEqual([skipped.status, skipped.started, skipped.cleanupConfirmed], ['cancelled', false, true]);
  assert.deepEqual(preAborted.calls, []);
  const controller = new AbortController();
  const { calls, invoke } = simulated({ create: () => {
    controller.abort();
    return processResult({ stdout: containerId });
  } });
  const result = await createDockerBackend(settings, invoke).run({ ...operation, signal: controller.signal });
  assert.deepEqual([result.status, result.started, result.cleanupConfirmed], ['cancelled', false, true]);
  assert.equal(calls.some(call => call.command === 'start'), false);
  assert.deepEqual(calls.at(-1).args, ['container', 'rm', '--force', containerId]);
});

test('timeout, cancellation and stream overflow immediately request removal of the owned ID', async () => {
  for (const interrupted of ['timed_out', 'cancelled', 'output_limit']) {
    const { calls, invoke } = simulated({ start: { code: null, interrupted, stdout: 'unconfirmed debug data' } });
    const result = await createDockerBackend(settings, invoke).run(operation);
    assert.deepEqual([result.status, result.started, result.cleanupConfirmed], [interrupted, null, true]);
    assert.equal(result.stdout, '');
    assert.equal(calls.at(-2).command, 'start');
    assert.deepEqual(calls.at(-1).args, ['container', 'rm', '--force', containerId]);
  }
});

test('lost create and cleanup acknowledgements fence further storage operations', async () => {
  const uncertainCreate = simulated({ create: { code: null, interrupted: 'timed_out', stdout: 'untrusted-id' } });
  const failed = await createDockerBackend(settings, uncertainCreate.invoke).run(operation);
  assert.deepEqual([failed.status, failed.started, failed.cleanupConfirmed], ['unknown', false, false]);
  assert.equal(uncertainCreate.calls.at(-1).command, 'create');

  const uncertainRemove = simulated({ rm: () => { throw new Error('transport interrupted'); } });
  const ran = await createDockerBackend(settings, uncertainRemove.invoke).run(operation);
  assert.deepEqual([ran.started, ran.cleanupConfirmed], [true, false]);
  assert.deepEqual(uncertainRemove.calls.at(-1).args, ['container', 'rm', '--force', containerId]);
});

test('requires daemon-confirmed exit before reporting execution and preserves a real nonzero exit', async () => {
  const { invoke } = simulated({ start: { code: 9, stdout: 'partial output' }, inspect: args =>
    processResult({ stdout: JSON.stringify(args[0] === 'image' ? image : { ...state, ExitCode: 9 }) }) });
  const result = await createDockerBackend(settings, invoke).run(operation);
  assert.deepEqual([result.status, result.exitCode, result.stdout, result.cleanupConfirmed], ['exited', 9, 'partial output', true]);

  const ambiguous = simulated({ start: { code: 9, stderr: 'trusted host path' } });
  const lost = await createDockerBackend(settings, ambiguous.invoke).run(operation);
  assert.deepEqual([lost.status, lost.started, lost.stderr, lost.cleanupConfirmed], ['unknown', null, '', true]);
});

test('real subprocess plumbing sends stdin until EOF and applies stream and wall-time bounds', async t => {
  const root = await mkdtemp('/tmp/chat-exec-docker-test-');
  t.after(() => rm(root, { recursive: true, force: true }));
  const dockerPath = `${root}/docker`;
  await writeFile(dockerPath, `#!${process.execPath}
const args = process.argv.slice(4);
if (args[0] === 'info') console.log(${JSON.stringify(JSON.stringify(info))});
else if (args[0] === '--version') console.log('Docker version 29.2.1, build test');
else if (args[0] === 'image') console.log(${JSON.stringify(JSON.stringify(image))});
else if (args[1] === 'create' || args[1] === 'rm') console.log(${JSON.stringify(containerId)});
else if (args[1] === 'inspect') console.log(${JSON.stringify(JSON.stringify(state))});
else if (args[1] === 'start') {
  process.stdin.setEncoding('utf8');
  let command = '';
  process.stdin.on('data', chunk => { command += chunk; });
  process.stdin.on('end', () => {
    if (command === 'slow') setTimeout(() => {}, 30_000);
    else if (command === 'overflow') process.stdout.write('o'.repeat(4_096));
    else {
      process.stdout.write(command);
      process.stderr.write('diagnostic');
    }
  });
} else process.exitCode = 1;
`, { mode: 0o700 });
  const backend = createDockerBackend({ ...settings, dockerPath, maxOutputBytes: 8, maxStreamBytes: 100 });
  const success = await backend.run({ ...operation, command: 'payload survives stdin EOF' });
  assert.deepEqual([success.status, success.stdout, success.stderr, success.stdoutTruncated, success.stderrTruncated],
    ['exited', 'payload ', 'diagnost', true, true]);
  const flooded = await backend.run({ ...operation, command: 'overflow' });
  assert.deepEqual([flooded.status, flooded.cleanupConfirmed], ['output_limit', true]);
  const timed = await backend.run({ ...operation, command: 'slow', timeoutMs: 40 });
  assert.deepEqual([timed.status, timed.cleanupConfirmed], ['timed_out', true]);
});
