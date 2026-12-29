import assert from 'node:assert/strict';
import { link, lstat, mkdtemp, mkdir, readdir, readFile, symlink, utimes, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { expireWork, listWork } from './storage.mjs';

// Each file of /work lives for the TTL after its own last read or write. The tests set the times a file carries, so
// they do not wait for a clock: the sweep reads the times and decides.
const hour = 60 * 60_000;
const ttl = 24 * hour;

async function work(t) {
  const root = await mkdtemp(join(tmpdir(), 'executor-work-'));
  t.after(() => import('node:fs/promises').then(fs => fs.rm(root, { recursive: true, force: true })));
  return root;
}

// Sets every time the filesystem keeps, so a file reads as last used at exactly this moment.
async function aged(path, at) {
  const seconds = Math.floor(at / 1000);
  const nanoseconds = (at % 1000) * 1e6;
  await utimes(path, at / 1000, at / 1000);
  return { seconds, nanoseconds };
}

test('work hints list only live top-level regular basenames without renewing or removing files', async t => {
  const root = await work(t);
  const { dev, uid } = await lstat(root, { bigint: true });
  const now = Date.now() + 2 * ttl;
  const fresh = join(root, 'draft.txt');
  await writeFile(fresh, 'not read');
  await utimes(fresh, 1, (now - hour) / 1000);
  const before = await lstat(fresh, { bigint: true });
  for (const name of ['expired.txt', 'private.txt', 'tmp', '.secret', 'a\nb']) {
    const path = join(root, name);
    await writeFile(path, 'x');
    if (name !== 'expired.txt') await utimes(path, 1, now / 1000);
  }
  await link(join(root, 'private.txt'), join(root, 'alias.txt'));
  await symlink(fresh, join(root, 'shortcut'));
  await mkdir(join(root, 'dir'));
  await writeFile(join(root, 'dir/nested.txt'), 'x');
  await utimes(join(root, 'dir/nested.txt'), 1, now / 1000);
  const entries = await readdir(root);
  assert.deepEqual(await listWork(root, uid, dev, ttl, now), ['draft.txt']);
  assert.deepEqual(await readdir(root), entries);
  assert.equal((await lstat(fresh, { bigint: true })).atimeNs, before.atimeNs);
  const redirected = join(await work(t), 'work');
  await symlink(root, redirected);
  await assert.rejects(listWork(redirected, uid, dev, ttl, now), { code: 'storage_unavailable' });
});

test('work hints bound the number of returned names', async t => {
  const root = await work(t);
  const { dev, uid } = await lstat(root, { bigint: true });
  for (let i = 0; i < 20; i++) await writeFile(join(root, `file-${i}`), '');
  assert.equal((await listWork(root, uid, dev, ttl, Date.now())).length, 16);
});

test('a file outlives the TTL on its own last use, and one that was used stays', async t => {
  const root = await work(t);
  const now = 1_800_000_000_000;
  await writeFile(join(root, 'fresh.txt'), 'kept');
  await writeFile(join(root, 'old.txt'), 'gone');
  await utimes(join(root, 'old.txt'), (now - ttl - hour) / 1000, (now - ttl - hour) / 1000);
  await utimes(join(root, 'fresh.txt'), (now - hour) / 1000, (now - hour) / 1000);
  const newest = await expireWork(root, ttl, now);
  assert.deepEqual((await readdir(root)).sort(), ['fresh.txt']);
  assert.equal(await readFile(join(root, 'fresh.txt'), 'utf8'), 'kept');
  // The newest use of what remains is reported, an hour ago.
  assert.equal(newest, now - hour);
});

test('a read renews a file: the access time is the use the TTL follows', async t => {
  const root = await work(t);
  const now = 1_800_000_000_000;
  await writeFile(join(root, 'read-lately.txt'), 'x');
  // Written two days ago, read an hour ago.
  const written = (now - 2 * ttl - hour) / 1000;
  await utimes(join(root, 'read-lately.txt'), (now - hour) / 1000, written);
  await expireWork(root, ttl, now);
  assert.deepEqual(await readdir(root), ['read-lately.txt']);
});

test('a directory goes once it is empty and old, and takes its expired files with it', async t => {
  const root = await work(t);
  const now = 1_800_000_000_000;
  await mkdir(join(root, 'old-dir'));
  await writeFile(join(root, 'old-dir', 'a.txt'), 'a');
  await utimes(join(root, 'old-dir', 'a.txt'), (now - ttl - hour) / 1000, (now - ttl - hour) / 1000);
  await mkdir(join(root, 'live-dir'));
  await writeFile(join(root, 'live-dir', 'b.txt'), 'b');
  // The live file was used an hour ago, as the clock of this test reckons it.
  await utimes(join(root, 'live-dir', 'b.txt'), (now - hour) / 1000, (now - hour) / 1000);
  const newest = await expireWork(root, ttl, now);
  assert.deepEqual(await readdir(root), ['live-dir']);
  // A directory that keeps a live file counts as used by that file.
  assert.equal(newest, now - hour);
});

test('the environment of a workspace stays while a command uses it', async t => {
  const root = await work(t);
  const now = 1_800_000_000_000;
  for (const name of ['home', 'tmp', 'venv']) {
    await mkdir(join(root, name));
    await writeFile(join(root, name, 'state'), 'state');
    await utimes(join(root, name, 'state'), (now - 3 * ttl) / 1000, (now - 3 * ttl) / 1000);
  }
  const newest = await expireWork(root, ttl, now);
  assert.deepEqual((await readdir(root)).sort(), ['home', 'tmp', 'venv']);
  assert.equal(await readFile(join(root, 'venv', 'state'), 'utf8'), 'state');
  // The environment counts as in use, so a workspace that has only its environment is not idle.
  assert.equal(newest, now);
});

test('a symbolic link is removed and never followed', async t => {
  const root = await work(t);
  const outside = await work(t);
  await writeFile(join(outside, 'outside.txt'), 'safe');
  const now = 1_800_000_000_000;
  await writeFile(join(root, 'target.txt'), 'x');
  await utimes(join(root, 'target.txt'), (now - ttl - hour) / 1000, (now - ttl - hour) / 1000);
  await symlink(join(outside, 'outside.txt'), join(root, 'link'));
  await expireWork(root, ttl, now);
  assert.deepEqual(await readdir(root), []);
  assert.equal(await readFile(join(outside, 'outside.txt'), 'utf8'), 'safe');
});

test('a file dated after the clock is kept: the TTL never expires what it cannot yet have outlived', async t => {
  const root = await work(t);
  const now = 1_000_000_000_000;
  await writeFile(join(root, 'future.txt'), 'x');
  const newest = await expireWork(root, ttl, now);
  assert.deepEqual(await readdir(root), ['future.txt']);
  assert.ok(newest > now);
});

test('a workspace with nothing left reports no use, and a missing directory is not an error', async t => {
  const root = await work(t);
  const now = 1_800_000_000_000;
  assert.equal(await expireWork(root, ttl, now), 0);
  await writeFile(join(root, 'gone.txt'), 'x');
  await utimes(join(root, 'gone.txt'), (now - 2 * ttl) / 1000, (now - 2 * ttl) / 1000);
  assert.equal(await expireWork(root, ttl, now), 0);
  assert.deepEqual(await readdir(root), []);
  // A directory that is not there sweeps nothing and fails nothing.
  assert.equal(await expireWork(join(root, 'missing'), ttl, now), 0);
});
