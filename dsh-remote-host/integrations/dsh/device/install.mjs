import { execFileSync } from 'node:child_process';
import { existsSync, mkdirSync, readFileSync, renameSync, rmSync, writeFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const repo = fileURLToPath(new URL('../../../', import.meta.url));
const arguments_ = process.argv.slice(2);
const directoryArgument = arguments_.shift();
if (!directoryArgument) throw Error('Usage: install.mjs <registry directory> [git] [--rollback <commit> | --resume]');
const directory = resolve(directoryArgument);
const sha = /^[0-9a-f]{40}$/;
let git = 'git';
let action = 'install';
let rollbackTarget;
let gitProvided = false;
for (let index = 0; index < arguments_.length; index += 1) {
  const argument = arguments_[index];
  if (argument === '--rollback') {
    if (action !== 'install') throw Error('Only one rollback or resume action may be requested');
    action = 'rollback';
    rollbackTarget = arguments_[index + 1];
    if (!rollbackTarget || rollbackTarget.startsWith('--')) throw Error('--rollback requires a commit');
    index += 1;
  } else if (argument === '--resume' || argument === '--unlock' || argument === '--resume-updates') {
    if (action !== 'install') throw Error('Only one rollback or resume action may be requested');
    action = 'resume';
  } else if (argument.startsWith('--')) {
    throw Error('Unknown option: ' + argument);
  } else if (gitProvided) {
    throw Error('Unexpected argument: ' + argument);
  } else {
    git = argument;
    gitProvided = true;
  }
}
const run = (cwd, ...args) => execFileSync(git, ['-C', cwd, ...args], {encoding: 'utf8', windowsHide: true}).trim();
const checkout = run(repo, 'rev-parse', '--show-toplevel');
const prefix = run(repo, 'rev-parse', '--show-prefix');
if (prefix && prefix !== 'dsh-remote-host/') throw Error('Unsupported bridge checkout layout');
const seed = run(repo, 'rev-parse', 'HEAD');
let rollbackCommit;
if (action === 'rollback') {
  rollbackCommit = sha.test(rollbackTarget)
    ? rollbackTarget
    : run(repo, 'rev-parse', '--verify', rollbackTarget + '^{commit}');
  if (!sha.test(rollbackCommit)) throw Error('The rollback target is not a commit: ' + rollbackTarget);
}
// The deployment source is fixed at enrollment and is never provided by the dashboard.
const origin = run(repo, 'remote', 'get-url', 'origin');
const configPath = join(directory, 'bridge.config.json');
const config = JSON.parse(readFileSync(configPath, 'utf8'));
if (!config.sharedKey || !config.dashboardHost) throw Error('Existing bridge configuration is required');
const supervisorSource = run(repo, 'show', seed + ':./device/supervisor.mjs');
if (supervisorSource.length === 0) throw Error('Install from a committed deployment release');
// Keep the old monorepo updater and its Git worktrees available for rollback.
const updates = join(directory, 'bridge-updates');
const cache = join(updates, 'repository');
const pinPath = join(updates, 'pin.json');
mkdirSync(updates, {recursive: true, mode: 0o700});
if (!existsSync(cache)) {
  run(repo, 'clone', '--no-local', '--no-checkout', '--', checkout, cache);
  run(cache, 'update-ref', 'refs/heads/device-seed', seed);
  run(cache, 'symbolic-ref', 'HEAD', 'refs/heads/device-seed');
  run(cache, 'remote', 'set-url', 'origin', origin);
} else if (run(cache, 'remote', 'get-url', 'origin') !== origin) {
  throw Error('The managed updater is already enrolled with a different Git origin');
} else if (Boolean(run(cache, 'ls-tree', '-d', 'HEAD', '--', 'dsh-remote-host')) !== Boolean(prefix)) {
  throw Error('The managed updater is already enrolled with a different repository layout');
}
if (rollbackCommit) {
  try { run(cache, 'cat-file', '-e', rollbackCommit + '^{commit}'); }
  catch { throw Error('Rollback commit ' + rollbackCommit + ' is not in the managed bridge repository'); }
}
config.git = git;
writeAtomic(configPath, JSON.stringify(config));
const supervisor = join(updates, 'supervisor.mjs');
writeAtomic(supervisor, supervisorSource + '\n');
if (action === 'rollback') {
  writeAtomic(pinPath, JSON.stringify({commit: rollbackCommit, lockedAt: new Date().toISOString()}));
  console.log('Managed bridge pinned to', rollbackCommit + '; automatic main updates are paused');
} else if (action === 'resume') {
  rmSync(pinPath, {force: true});
  console.log('Managed bridge update lock cleared; automatic main updates may resume');
} else {
  console.log('Managed bridge enrolled at', seed);
}

function writeAtomic(file, content) {
  const temporary = file + '.install';
  writeFileSync(temporary, content, {mode: 0o600});
  renameSync(temporary, file);
}
