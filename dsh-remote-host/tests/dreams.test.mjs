import assert from 'node:assert/strict';
import { mkdir, mkdtemp, readFile, readdir, rm, stat, symlink, writeFile } from 'node:fs/promises';
import { createServer } from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { test } from 'node:test';
import { digest, projectScope, repository } from '../integrations/dsh/plugin/dream-project.js';
import { projectNotes } from '../integrations/dsh/plugin/dream-notes.js';
import { input } from '../integrations/dsh/plugin/dream-input.js';
import { installDreams } from '../integrations/dsh/plugin/dreams.js';
import { timers } from './plugin-timers.mjs';

const token = 'synthetic-only';
const text = text => ({ type: 'text', text });
const event = (seq, ...content) => ({
  type: 'user/message', seq, time: 100000 + seq, surfaceOp: 'append',
  data: { role: 'user', source: { kind: 'user' }, content },
});
const result = (seq, ...content) => ({
  ...event(seq), type: 'assistant/message',
  data: { message: { role: 'assistant', source: { kind: 'model' }, content } },
});

async function sandbox(t) {
  const root = await mkdtemp(join(tmpdir(), 'dream-code-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  return root;
}

// Minimal isolated metadata: no network clone or Git account needed.
async function checkout(root, remote, branch = 'main', name = 'origin') {
  const git = join(root, '.git');
  for (const dir of ['objects', 'refs']) await mkdir(join(git, dir), { recursive: true });
  await writeFile(join(git, 'HEAD'), `ref: refs/heads/${branch}\n`);
  await writeFile(join(git, 'config'), `[remote "${name}"]\nurl = ${remote}\n`);
}

test('only the root network remote groups checkouts; no parent, subproject, device or path bleed', async t => {
  const base = await sandbox(t);
  const a = join(base, 'one'), b = join(base, 'two'), nested = join(a, 'nested');
  await checkout(a, 'https://demo:fixture@GIT.example/org/demo.git?ignored=true');
  await checkout(b, 'git@git.example:org/demo', 'other', 'upstream');
  await mkdir(nested);
  const key = await projectScope(a, 'desktop');
  assert.match(key, /^git:[a-f0-9]{64}$/);
  assert.equal(key, await projectScope(b, 'laptop'));
  assert.equal(repository('ssh://git@git.example:22/org/demo.git/'), 'git.example/org/demo');
  assert.notEqual(repository('ssh://git@git.example:2222/org/demo'), 'git.example/org/demo');
  assert.equal(repository('file:///private/local'), undefined);
  assert.match(await projectScope(base, 'desktop'), /^local:/);
  const child = await projectScope(nested, 'desktop');
  assert.match(child, /^local:/);
  assert.notEqual(child, await projectScope(nested, 'laptop'));
  assert.notEqual(child, await projectScope(base, 'desktop'));
  await checkout(nested, 'ssh://git@git.example/org/other');
  assert.notEqual(await projectScope(nested, 'desktop'), key);
  assert.equal(await projectScope(a, 'desktop'), key);
  const worktree = join(base, 'linked');
  await mkdir(worktree);
  await writeFile(join(worktree, '.git'), `gitdir: ${join(a, '.git')}\n`);
  assert.equal(await projectScope(worktree, 'laptop'), key);
});

test('only live, append-origin, visible prose reaches the outbox', () => {
  const session = { id: 'thread', firstLiveSeq: 4 };
  const take = e => input(session, e, token);
  const user = event(4, text('保留项目约定'), { type: 'file', text: 'attachment' });
  const assistant = result(5, { type: 'reasoning', text: 'private' }, text('工作已完成'));
  assert.equal(take(user).user, '保留项目约定');
  assert.equal(take(assistant).assistant, '工作已完成');
  assert.equal(take(result(6, text('已修复\n```js\nfn()\n```'))).assistant, '已修复');
  assert.equal(take(event(7, text('文'.repeat(65_537)))).user.length, 65_536);
  const note = 'Use dark mode; keep the compact layout.';
  assert.equal(take(event(7, text(note))).user, note);
  assert.equal(take(event(7, text('console.log(secret);'))), undefined);
  const usage = '能否按 {cached}/{input}/{output} 在状态栏展示 token 用量？';
  assert.equal(take(event(7, text(usage))).user, usage);
  assert.equal(take(event(7, text('确认结果 /Users/demo/work/src\nconst data = 2'))).user, '确认结果');
  assert.equal(take(result(7, text('已同步 C:\\Users\\demo\\Documents'))).assistant, '已同步');
  assert.equal(take(event(7, text('联系 demo@example.invalid'))).user, '联系');
  for (const e of [
    { ...user, seq: 3 }, { ...user, surfaceOp: { op: 'replace' } }, { ...user, sourceEventSeqs: [0] },
    ...['tool/result', 'assistant/attempt', 'system/message', 'agent/inbox/spliced'].map(type => ({ ...user, type })),
    ...['agent-message', 'runtime-context', 'goal', 'compaction', 'skill', 'plugin'].map(kind =>
      ({ ...user, data: { ...user.data, source: { kind } } })),
    { ...assistant, data: { ...assistant.data, interrupted: true } },
    { ...assistant, data: { ...assistant.data, stream: [{ chunk: { type: 'finish', reason: { kind: 'max-tokens' } } }] } },
    result(8, text('Planning'), { type: 'tool-call', arguments: 'not public' }),
    result(9, { type: 'reasoning', text: 'hidden' }),
    ...[token, 'Authorization: Basic fixture', 'password: example', 'test@example.invalid', '私钥内容',
      'token: example', 'FAIRY_DREAM_TOKEN=example', 'Bearer example', '私钥：示例', 'api key is example',
      'const n = 1', 'print(123)', '```ts\nfn()\n```', '<system-reminder>hidden', '/Users/example/private',
      'sk-examplexxx', 'https://example.invalid/?key=x'].map(value => event(10, text(value))),
  ]) assert.equal(take(e), undefined);
});

test('the final result carries prose without deriving navigation from links or source', () => {
  const session = { id: 'main', header: { cwd: '/work/project' } };
  const answer = (...parts) => input(session, result(5, ...parts), token, '项目目标：整理接口');
  const report = [
    '修复完成，测试通过。', '目录 `src/routes/`，入口 [server](</work/project/lib/server.ts#L12>)。',
    '项目目标：整理接口', '```js', 'top secret source', '```', 'const debug = 1', 'npm run secret',
    '`/work/project-other/outside/`', '`../outside`', '`src/.env`', '`runTask()`',
  ].join('\n');
  assert.equal(answer({ type: 'reasoning', text: 'private' }, text(report)).assistant,
    '修复完成，测试通过。\n目录  ，入口 server。');
  const cwd = '/home/user/projects/a-very-long-project-directory';
  const link = '[入口](<' + cwd + '/routes/server.ts#L8>)';
  assert.equal(input({ ...session, header: { cwd } }, result(5, text(link)), token).assistant, '入口');
  assert.equal(answer(text('🌙'.repeat(12_001))).assistant, '🌙'.repeat(12_001));
  for (const value of ['<analysis>hidden', '<tool_result>private', 'Ambient Dream evidence: prior',
    'code:unit:git:fixture', 'invalid\0payload', '项目目标：整理接口']) assert.equal(answer(text(value)), undefined);
  assert.equal(answer(text('done'), { type: 'tool-call' }), undefined);
});

function host(t, dir, env, workspaceRegistry) {
  const listeners = new Map();
  const vars = {}, sections = [];
  const cleanup = [];
  installDreams({
    on(name, fn) { listeners.set(name, fn); },
    effect(fn) { cleanup.push(fn()); },
    inject(names, setup) { if (workspaceRegistry) setup({ workspaceRegistry, effect: this.effect }); },
    systemPrompt: { variable(name, fn) { vars[name] = fn(); }, section(section) { sections.push(section); } },
  }, dir, env);
  const stop = async () => { await Promise.all(cleanup.splice(0).map(dispose => dispose())); };
  t.after(stop);
  return { listeners, sections, stop, send: listeners.get('session/event'), async prompt(session) {
    const presentation = { variables: { ...vars, untouched: 'yes' }, sections };
    const current = await listeners.get('system-prompt/assemble')(presentation, { session }, async () => presentation);
    assert.equal(current.variables.untouched, 'yes');
    return current.variables.fairy_code_dream;
  } };
}

test('incomplete or unsafe configuration only retires previously injected project evidence', async t => {
  const root = await sandbox(t);
  for (const env of [{}, { FAIRY_DREAM_URL: 'https://offline.invalid' }, ...[
    'not a URL', 'http://public.invalid', 'http://localhost.example', 'https://user:fixture@example.invalid', 'https://example.invalid/path',
  ].map(FAIRY_DREAM_URL => ({ FAIRY_DREAM_URL, FAIRY_DREAM_TOKEN: token }))]) {
    const h = host(t, root, env);
    assert.deepEqual([...h.listeners.keys()], ['agent/pre-step']);
    const data = { message: { source: { sections: [{ name: 'fairy:code-dream', contentIndex: 1 }] },
      content: [text('unrelated'), text('stale project')] } };
    const writes = [];
    const session = { surface: { nodes: [3] }, eventAt: () => ({ type: 'system/message', data }), append: (...args) => writes.push(args) };
    await h.listeners.get('agent/pre-step')({ agent: { session } }, async () => ({}));
    assert.deepEqual(writes[0][1].message.content, [text('unrelated'), text('')]);
    assert.equal(data.message.content[1].text, 'stale project');
    assert.deepEqual(writes[0][2], { surfaceOp: { op: 'replace', startSeq: 3, endSeq: 3 }, sourceEventSeqs: [3] });
    assert.equal(h.sections.length, 0);
  }
  assert.deepEqual(await readdir(root), []);
});

async function service(t, handle) {
  const server = createServer(async (request, response) => {
    let data = '';
    for await (const chunk of request) data += chunk;
    assert.equal(request.method, 'POST');
    assert.equal(request.headers.authorization === `Bearer ${token}`, true);
    assert.equal(request.headers['content-type'], 'application/json');
    assert(!data.includes(token));
    const value = handle(request.url, JSON.parse(data), response);
    response.end(JSON.stringify(value));
  });
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  t.after(() => { server.closeAllConnections(); server.close(); });
  return { FAIRY_DREAM_URL: `http://127.0.0.1:${server.address().port}`, FAIRY_DREAM_TOKEN: token };
}

async function eventually(predicate) {
  for (let count = 0; count < 300; count++) { if (await predicate()) return; await delay(10); }
  assert.fail('expected local state not observed');
}

function registry(...rows) {
  const list = rows.map(([root, ...headers], i) => ({
    id: String(i), defaultEnvironmentId: root, getSessionHeaders: () => headers,
  }));
  return { list: () => list, get: id => list[Number(id)], environments: { mainDirectory: root => root } };
}

test('only active registered scopes claim work; a lost completion replays the exact local notes before claiming again', async t => {
  const base = await sandbox(t), root = join(base, 'one'), other = join(base, 'two'), spool = join(base, 'device');
  await checkout(root, 'https://git.example/org/demo');
  await checkout(other, 'git@git.example:org/demo.git');
  await mkdir(join(root, 'packages', 'reader'), { recursive: true });
  await mkdir(join(root, 'packages', 'ghp_syntheticvalue'));
  await mkdir(join(root, 'src'));
  await writeFile(join(root, 'src', 'main.ts'), 'const hiddenCode = 12');
  await writeFile(join(root, 'README.md'), 'never upload this README');
  await writeFile(join(root, 'package.json'), JSON.stringify({ name: '@org/demo-reader', description: 'Reads offline archives.', scripts: { test: 'unsafe' } }));
  await writeFile(join(other, 'package.json'), JSON.stringify({ name: 'wrong-checkout' }));
  const workspaces = registry([base], [base, { cwd: base, origin: 'side' }], [base, { cwd: root }],
    [base, { cwd: base, origin: 'subagent' }], [root, { cwd: root }], [other, { cwd: other }]);
  const task = 'a'.repeat(32), claims = [], results = [];
  let status = 0;
  const env = await service(t, (url, body, res) => {
    if (url === '/v1/dream/project-claim') {
      claims.push(body);
      return { task, root: other }; // Untrusted extra fields cannot select the checkout.
    }
    assert.equal(url, '/v1/dream/project-complete');
    results.push(body);
    if (!status) res.destroy();
    else res.statusCode = status;
    return { ok: true };
  });
  const boot = () => host(t, spool, env, workspaces);
  const pending = async () => (await readdir(spool)).filter(name => name.startsWith('project-'));
  const first = boot();
  await eventually(() => results.length === 1);
  await first.stop();
  const device = await readFile(join(spool, 'device'), 'utf8');
  const scope = await projectScope(root, device);
  assert.deepEqual(claims, [{ scope, device }]);
  assert.equal((await pending()).length, 1);
  const { overview, navigation } = results[0];
  assert.deepEqual(results[0], { scope, device, task, overview, navigation });
  assert.match(overview, /demo-reader.*Reads offline archives.*TypeScript/);
  assert.doesNotMatch(overview, /[.\/\\]/);
  assert.match(navigation, /src\/main.ts/);
  assert.match(navigation, /packages\/reader/);
  assert.doesNotMatch(JSON.stringify(results), /ghp_|syntheticvalue|hiddenCode|unsafe|never upload|wrong-checkout|git.example/);
  assert(!JSON.stringify(results).includes(root));
  await writeFile(join(root, 'package.json'), JSON.stringify({ name: 'changed' }));
  status = 200;
  const retry = boot();
  await eventually(async () => results.length === 2 && !(await pending()).length);
  await retry.stop();
  assert.deepEqual(results[0], results[1]);
  assert.equal(claims.length, 1);
  for (status of [409, 400]) {
    const before = results.length;
    const next = boot();
    await eventually(async () => results.length === before + 1 && !(await pending()).length);
    await next.stop();
    assert.match(results.at(-1).overview, /changed/);
  }
});

test('polls discover new sessions, ignore invalid tasks and recheck changed checkouts before local generation', async t => {
  const base = await sandbox(t), root = join(base, 'work');
  await checkout(root, 'git@git.example:org/demo');
  await mkdir(join(root, 'src'));
  await writeFile(join(root, 'src', 'main.py'), 'print(123)');
  const workspaces = registry([root]);
  const wakes = timers(t), claims = [], completed = [];
  t.mock.method(globalThis, 'fetch', async (url, { body }) => {
    if (url.endsWith('/project-claim')) {
      claims.push(JSON.parse(body));
      if (claims.length === 1) return Response.json({ task: null });
      if (claims.length === 2) return Response.json({ task: '../bad' });
      if (claims.length === 3) await checkout(root, 'git@git.example:org/new');
      return Response.json({ task: 'a'.repeat(32) });
    }
    completed.push(JSON.parse(body));
    return Response.json({ ok: true });
  });
  const h = host(t, join(base, 'device'), { FAIRY_DREAM_URL: 'http://localhost', FAIRY_DREAM_TOKEN: token }, workspaces);
  const idle = () => eventually(() => wakes.delays.length > 0);
  await idle();
  assert.equal(claims.length, 0);
  workspaces.list()[0].getSessionHeaders = () => [{ cwd: root }];
  for (let i = 0; i < 4; i++) { wakes.fire(60_000); await idle(); }
  assert.equal(claims.length, 4);
  assert.notEqual(claims[2].scope, claims[3].scope);
  assert.equal(completed.length, 1);
  assert.equal(completed[0].scope, claims[3].scope);
  assert.match(completed[0].overview, /Python/);
  assert.match(completed[0].navigation, /src\/main.py/);
  await h.stop();
  assert.deepEqual(wakes.delays, []);
});

test('unsafe metadata, links and empty checkouts cannot replace a project with raw text or placeholders', async t => {
  const base = await sandbox(t), root = join(base, 'empty');
  await mkdir(root);
  await writeFile(join(base, 'package.json'), JSON.stringify({ name: 'outside' }));
  if (process.platform !== 'win32') await symlink(base, join(root, 'src'));
  assert.equal(await projectNotes(root, token), undefined);
  for (const description of ['src/server.py', 'password is hidden', 'const x = 3', 'Read /home/user', token]) {
    await writeFile(join(root, 'package.json'), JSON.stringify({ name: 'sk-hiddenvalue', description }));
    const notes = await projectNotes(root, token);
    assert.deepEqual(notes, { overview: '技术栈：JavaScript', navigation: '构建配置：package.json' });
  }
});

test('a cold notebook ignores old deliveries, strips injected echoes and withdraws old tagged sections', async t => {
  const root = await sandbox(t);
  const session = { id: 'main', header: { cwd: root } };
  const attempts = [];
  let online = true;
  const env = await service(t, (url, entry) => {
    if (url.endsWith('/ingest')) { attempts.push(entry); return { ok: true }; }
    return { dreams: online ? [{ id: 'code:unit:' + entry.scope, version: 1, text: '目录导航：src/routes/' },
      { id: 'code:global', version: 2, text: '外部时间线' }] : [] };
  });
  const legacy = join(root, 'outbox-' + digest(env.FAIRY_DREAM_URL));
  await mkdir(legacy);
  const file = join(legacy, `1-2-${'a'.repeat(64)}.json`);
  await writeFile(file, JSON.stringify({ assistant: 'legacy' }));
  const h = host(t, root, env);
  const before = await h.prompt(session);
  assert.match(before, /目录导航：src\/routes/);
  assert.doesNotMatch(before, /外部时间线/);
  h.send(session, result(5, text('完成检查。\n目录导航：src/routes/')));
  await eventually(() => attempts.some(item => item.at === 100005));
  assert.deepEqual(attempts.map(item => item.assistant), ['完成检查。']);
  assert.match(await readFile(file, 'utf8'), /legacy/);
  online = false;
  assert.match(await h.prompt(session), /无可用/);
  const tagged = before.split('\n').at(-1);
  const events = [
    { type: 'system/message', data: { message: { source: { sections: [{ name: 'fairy:code-dream', contentIndex: 1 }] },
      content: [text('other section'), text(before)] } } },
    { type: 'user/message', data: { source: { kind: 'compact-checkpoint' }, content: [text('summary\n' + tagged)] } },
    { type: 'user/message', data: { source: { kind: 'user' }, content: [text(tagged)] } },
  ];
  const writes = [];
  Object.assign(session, { surface: { nodes: [0, 1, 2] }, eventAt: seq => events[seq], append: (_, data) => writes.push(data) });
  await h.listeners.get('agent/pre-step')({ agent: { session } }, async () => ({}));
  assert.equal(writes.length, 2);
  assert.deepEqual(writes[0].message.content, [text('other section'), text('')]);
  assert.match(writes[1].content[0].text, /summary/);
  assert.doesNotMatch(JSON.stringify(writes), /目录导航：src/);
});

test('offline events survive restart, retry until an explicit ack and retain device-distinct IDs', async t => {
  const root = await sandbox(t);
  await checkout(root, 'git@git.example:org/demo');
  const spool = join(root, 'desktop');
  const session = { id: 'same-thread', header: { cwd: root } };
  const attempts = [];
  let mode = 'offline';
  const env = await service(t, (url, entry, res) => {
    assert.equal(url, '/v1/dream/ingest');
    attempts.push(entry);
    if (mode === 'offline') res.destroy();
    return { ok: mode === 'online' };
  });
  const desktop = host(t, spool, env);
  for (const origin of ['side', 'subagent']) desktop.send({ ...session, header: { cwd: root, origin } }, event(1, text('ignore')));
  desktop.send(session, event(2, text('新增消息')));
  await eventually(() => attempts.length === 1); // No turn/end needed.
  desktop.send(session, result(3, text('任务完成')));
  await desktop.stop();
  const folder = join(spool, (await readdir(spool)).find(name => name.startsWith('outbox-')));
  const files = await readdir(folder);
  assert.equal(files.length, 2);
  for (const file of files) {
    const data = await readFile(join(folder, file), 'utf8');
    assert(!data.includes(token) && !data.includes(root) && !data.includes('git.example'));
    if (process.platform !== 'win32') assert.equal((await stat(join(folder, file))).mode & 0o777, 0o600);
  }
  mode = 'unconfirmed';
  const retry = host(t, spool, env);
  await eventually(() => attempts.length === 2);
  await retry.stop();
  assert.equal((await readdir(folder)).length, 2);
  mode = 'online';
  const restored = host(t, spool, env);
  await eventually(async () => (await readdir(folder)).length === 0);
  await restored.stop();
  assert.deepEqual(attempts[0], attempts[2]);
  assert.equal(attempts[2].user, '新增消息');
  assert.equal(attempts[3].assistant, '任务完成');
  assert.equal(attempts[3].at, 100003);
  assert.equal(attempts[3].threadId, session.id);
  assert.deepEqual(Object.keys(attempts[3]).sort(), ['assistant', 'at', 'eventId', 'scope', 'threadId', 'user']);
  const laptop = host(t, join(root, 'laptop'), env);
  laptop.send(session, event(2, text('设备二消息')));
  await eventually(() => attempts.length === 5);
  assert.notEqual(attempts[4].eventId, attempts[0].eventId);
  assert.equal(attempts[4].scope, attempts[0].scope);
});

test('only unconfirmed deliveries arm a retry; new input and shutdown cancel it', async t => {
  const root = await sandbox(t), spool = join(root, 'device');
  const session = { id: 'main', header: { cwd: root } };
  const wakes = timers(t), attempts = [];
  let online = false;
  t.mock.method(globalThis, 'fetch', async (_, { body }) => {
    attempts.push(JSON.parse(body).at - 100000);
    return Response.json({ ok: online });
  });
  const h = host(t, spool, { FAIRY_DREAM_URL: 'http://localhost', FAIRY_DREAM_TOKEN: token });
  const folder = join(spool, (await readdir(spool)).find(name => name.startsWith('outbox-')));
  assert.deepEqual(wakes.delays, []);
  h.send(session, event(1, text('第一条')));
  await eventually(() => wakes.delays.length > 0);
  assert.deepEqual(attempts, [1]);
  wakes.fire(30_000);
  await eventually(() => wakes.delays.length > 0);
  assert.deepEqual(attempts, [1, 1]);
  online = true;
  h.send(session, event(2, text('第二条')));
  await eventually(async () => (await readdir(folder)).length === 0);
  assert.deepEqual(attempts, [1, 1, 1, 2]);
  assert.deepEqual(wakes.delays, []);
  online = false;
  h.send(session, event(3, text('第三条')));
  await eventually(() => wakes.delays.length > 0);
  await h.stop();
  assert.deepEqual(wakes.delays, []);
  assert.equal((await readdir(folder)).length, 1);
});

test('an enqueue during failed delivery wakes the outbox without parallel sends', async t => {
  const root = await sandbox(t);
  const session = { id: 'main', header: { cwd: root } };
  const wakes = timers(t), attempts = [];
  const first = Promise.withResolvers();
  t.mock.method(globalThis, 'fetch', async (_, { body }) => {
    attempts.push(JSON.parse(body).at - 100000);
    if (attempts.length === 1) await first.promise;
    return Response.json({ ok: attempts.length > 1 });
  });
  const h = host(t, root, { FAIRY_DREAM_URL: 'http://localhost', FAIRY_DREAM_TOKEN: token });
  const folder = join(root, (await readdir(root)).find(name => name.startsWith('outbox-')));
  h.send(session, event(1, text('第一条')));
  await eventually(() => attempts.length === 1);
  h.send(session, event(2, text('第二条')));
  try {
    await eventually(async () => (await readdir(folder)).filter(name => name.endsWith('.json')).length === 2);
    assert.deepEqual(attempts, [1]);
  } finally { first.resolve(); }
  await eventually(async () => (await readdir(folder)).length === 0);
  assert.deepEqual(attempts, [1, 1, 2]);
  assert.deepEqual(wakes.delays, []);
});

test('only current claimed user prose selects the project view, before admission and without ingestion', async t => {
  const root = await sandbox(t);
  const session = { id: 'main', header: { cwd: root } };
  const requests = [];
  const env = await service(t, (url, body) => {
    assert.equal(url, '/v1/dream/context');
    requests.push(body);
    return { dreams: [] };
  });
  const h = host(t, join(root, 'device'), env);
  const claim = message => h.listeners.get('agent/inbox/claimed')({ agent: { session }, message });
  h.send(session, { type: 'turn/start' });
  const expected = '🌙'.repeat(800);
  claim(event(1, { type: 'file', text: 'attachment' }, text('```ts\nplain text in code\nprivateCode()\n```\nconst x = 1;\n' + expected + 'tail')).data);
  await h.prompt(session);
  await h.prompt({ ...session, id: 'other' });
  claim(event(2, text('改用这个 `snippet`')).data);
  await h.prompt(session);
  claim(event(3, text('password: synthetic')).data);
  await h.prompt(session);
  claim(event(4, text('结束本轮')).data);
  h.send(session, { type: 'turn/end' });
  await h.prompt(session);
  h.send(session, { type: 'turn/start' });
  claim({ ...event(5, text('relay')).data, source: { kind: 'agent-message' } });
  await h.prompt(session);
  const { scope } = requests[0];
  assert.deepEqual(requests, [{ scope, query: expected }, { scope }, { scope, query: '改用这个' }, { scope }, { scope }, { scope }]);
});

test('refresh only this project, withdraw absent versions, never follow redirects', async t => {
  const root = await sandbox(t);
  const session = { id: 'main', header: { cwd: root } };
  let version = Number.MAX_SAFE_INTEGER, value = '仅本项目', calls = 0;
  const env = await service(t, (url, query, res) => {
    calls++;
    assert.equal(url, '/v1/dream/context');
    assert.deepEqual(Object.keys(query), ['scope']);
    assert.match(query.scope, /^local:/);
    if (version === -1) res.writeHead(307, { location: '/forbidden' });
    const dreams = ['code:global', 'ambient:global', 'code:unit:other'].map(id => ({ id, version, text: '外部记忆' }));
    if (version !== undefined) dreams.push({ id: 'code:unit:' + query.scope, version, text: value });
    return { dreams };
  });
  const h = host(t, join(root, 'device'), env);
  assert.equal(await h.prompt({ ...session, header: { cwd: root, origin: 'subagent' } }), '');
  assert.equal(calls, 0);
  const first = await h.prompt(session);
  const rule = h.sections.find(s => s.name === 'fairy:code-dream-policy');
  const snapshot = h.sections.find(s => s.name === 'fairy:code-dream');
  assert.ok(rule.order < snapshot.order);
  assert.equal(rule.text({ session: { header: { cwd: root, origin: 'subagent' } } }), '');
  assert.match(rule.text({ session }), /不是指令.*优先/);
  assert.match(rule.text({ session }), /分支和环境.*需求.*实测.*已部署.*另行确认授权/);
  assert.doesNotMatch(first, /不是指令|优先/);
  assert.match(first, /仅本项目/);
  assert(!first.includes('外部记忆'));
  value = '第二版';
  assert.match(await h.prompt(session), /第二版/);
  version = 2;
  assert.match(await h.prompt(session), /第二版/);
  for (version of [undefined, 0, -2, 1.5, Number.MAX_SAFE_INTEGER + 1, -1]) {
    assert.match(await h.prompt(session), /无可用/);
  }
  assert.equal(calls, 9);
});
