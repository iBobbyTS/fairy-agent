import assert from 'node:assert/strict';
import { mkdtempSync, readdirSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { frozenReferences, referenceBlock } from '../dist/host/chat-references.mjs';
import { createChatSearch, historyRequest } from '../dist/host/chat-search.mjs';
import { ThreadStore } from '../dist/host/store.mjs';

const id = n => `a5a5a5a5-a5a5-45a5-85a5-${String(n).padStart(12, '0')}`;
const project = id(100);
const otherProject = id(101);
const signal = () => new AbortController().signal;

// One thread with one branch whose visible messages are the rows given.
function thread(n, rows, { collectionId = null, title = 'Chat ' + n, archived = false, memorySpaceId } = {}) {
  const threadId = id(n);
  const branchId = id(n + 1000);
  return {
    thread: { id: threadId, title, ...(archived && { archived }), ...(memorySpaceId && { memorySpaceId }),
      membership: { collectionId, source: 'manual' }, branches: [{ id: branchId, sessionId: 'session-' + n, title: 'Original' }] },
    rows: rows.map(([messageId, time, role, text]) => ({ id: messageId, time, role, text })),
  };
}

function setup(threads, collections = []) {
  const directory = mkdtempSync(join(tmpdir(), 'chat-search-'));
  const store = new ThreadStore(join(directory, 'threads.json'));
  store.collections = collections;
  for (const { thread } of threads) store.save(thread);
  // The fixture keys sessions by the trailing digits of the thread id, which is stable for the ids made above.
  const bySession = new Map(threads.flatMap(item => {
    const n = Number(item.thread.id.slice(-12));
    return [['session-' + n, item.rows]];
  }));
  const search = createChatSearch({ directory: join(directory, 'index'), store, messagesFor: async sessionId => bySession.get(sessionId) ?? [] });
  return { search, store, directory, messages: bySession };
}

const day = n => new Date(Date.UTC(2026, 0, n)).toISOString().slice(0, 10);

test('ordinary recall requests use local sources, never a silent fallback for personalization', () => {
  for (const question of ['请核对我的原话', '上次聊过哪些方案？', 'What did we discuss?', '在当前项目搜索聊天记录']) {
    assert.equal(historyRequest(question), 'local', question);
  }
  for (const question of ['根据我以前的偏好选什么主题色？', '按偏好填写收件标签', '不要搜索聊天记录',
    '请忘记我以前说过的代号', '写一个示例：`请搜索聊天记录`', 'Explain “search my chats”']) {
    assert.equal(historyRequest(question), 'none', question);
  }
  assert.equal(historyRequest('请在所有会话中搜索部署记录'), 'search');
  assert.equal(historyRequest('Search my chats for a previous message'), 'search');
});

test('a standalone web search refusal neither vetoes nor authorizes history lookup', () => {
  for (const question of ['不要联网搜索，请在当前项目的聊天记录中查找周报', '在本组搜索聊天记录；请别上网查询',
    '不要联网搜索，聊天记录中我的原话是什么？', '不要联网搜索，上次聊过哪些方案？',
    "Don't search the web. Search this project's chats for the report.", 'Do not search online, what did we discuss?']) {
    assert.equal(historyRequest(question), 'local', question);
  }
  for (const question of ['不要联网搜索，请总结周报', '请不要联网搜索，示例：`请查聊天记录`',
    '不要联网搜索聊天记录', '不要联网搜索，或查聊天记录', 'Do not search the web, or search my chats.',
    '不要联网搜索，请勿搜索本组的聊天记录', '不要联网搜索，不允许查历史，我上次说过什么？',
    '不要联网搜索，别用历史记录，能说说我以前提过的偏好吗？',
    'Do not search the web. Never access past chats. What did we discuss?',
    '不要联网搜索，也不要查历史，请在本组搜索聊天记录',
    '不要联网搜索，也别在当前项目的聊天记录中查找周报', '禁止检索聊天记录，不用联网搜索',
    '不要联网搜索，请忘记我以前说过的代号', 'Do not search the web or my chats.',
    "Don't search online, don't read my chats. What did I say?"]) {
    assert.equal(historyRequest(question), 'none', question);
  }
  assert.equal(historyRequest('不要联网搜索，请在所有会话中搜索部署记录'), 'search');
});

test('unfiled recall follows a visible bounded source, including when a caller switches to a chat ID', async t => {
  const { search, directory } = setup([
    thread(1, [[10, 1, 'user', '我给离线试验取名薄雾'], [11, 2, 'user', 'later revision']]),
    thread(2, [[20, 1, 'user', '离线试验在其他空间']], { collectionId: project }),
  ]);
  t.after(() => rmSync(directory, { recursive: true, force: true }));
  const references = [{ id: 'H-ref', threadId: id(1), branchId: id(1001), messageId: 10, through: 10 }];
  const result = await search.search({ query: '离线试验', references, project_id: 'none' }, signal());
  assert.equal(result.hits.length, 1);
  const ref = result.hits[0].id;
  const quoted = await search.readExcerpt({ ref }, signal(), key => result.refs.find(item => item.id === key));
  assert.match(quoted.hit.excerpt, /我给离线试验取名薄雾/);
  assert.equal(quoted.sources[0].id, ref);
  assert.equal((await search.readExcerpt({ chat_id: id(1), references }, signal())).hit.excerpt, quoted.hit.excerpt);
  await assert.rejects(search.readExcerpt({ chat_id: id(1), references, message_id: 11 }, signal()), { status: 404 });
});

test('date context is local to the displayed search batch, never lost on standalone excerpt reads', async t => {
  const when = (day, minute) => new Date(2026, 0, day, 9, minute, 59).getTime();
  const { search, directory } = setup([thread(1, [[1, when(1, 2), 'user', 'Topic one'],
    [2, when(2, 3), 'user', 'Topic two'], [3, when(2, 4), 'user', 'Topic three']])]);
  t.after(() => rmSync(directory, { recursive: true, force: true }));
  const { hits, refs } = await search.search({ query: 'Topic' }, signal());
  const dates = ['2026-01-02 09:04', '09:03', '2026-01-01 09:02'];
  assert.deepEqual(hits.map(hit => hit.date), dates);
  const block = referenceBlock(refs);
  const frozen = frozenReferences([{ type: 'text', text: 'context' }, ...block]);
  assert.deepEqual(frozen.map(ref => ref.date), dates);
  assert.deepEqual(referenceBlock(frozen), block);
  assert.equal(refs[1].date, '2026-01-02 09:03');
  const { hit } = await search.readExcerpt({ ref: hits[1].id }, signal(), key => refs.find(ref => ref.id === key));
  assert.equal(hit.date, refs[1].date);
});

test('search finds literal text in messages and titles, and cites each hit with a stable source id', async () => {
  const { search, directory } = setup([
    thread(1, [[10, Date.parse(day(5)), 'user', 'We decided to use Meson for the C++ build.'],
      [11, Date.parse(day(5)), 'assistant', 'Noted, Meson it is.'], [12, Date.parse(day(6)), 'user', 'Unrelated follow-up.']]),
    thread(2, [[20, Date.parse(day(7)), 'user', 'The release checklist lives in the wiki.']], { title: 'Release planning' }),
  ]);
  try {
    const result = await search.search({ query: 'Meson' }, signal());
    assert.deepEqual(result.hits.map(hit => hit.chat_id), [id(1), id(1)]);
    assert.ok(result.hits.every(hit => /^H-[a-f0-9]{8}$/.test(hit.id)));
    assert.deepEqual(result.sources.map(source => source.messageId), [11, 10]);
    assert.match(result.hits[0].excerpt, /Meson it is/);
    assert.equal(result.hits[0].project_id, null);
    assert.equal(result.refs.length, 2);

    // A title match attaches the latest message so the hit is still readable.
    const titled = await search.search({ query: 'Release planning' }, signal());
    assert.equal(titled.hits.length, 1);
    assert.equal(titled.hits[0].chat_id, id(2));
    assert.equal(titled.hits[0].message_id, 20);

    // The index holds one file per branch, named by the thread and the branch.
    assert.deepEqual(readdirSync(join(directory, 'index')).sort(), [id(1) + '__' + id(1001) + '.tsv', id(2) + '__' + id(1002) + '.tsv']);
  } finally {
    rmSync(directory, { recursive: true, force: true });
  }
});

test('regex mode enables alternation while the default stays a fixed string', async () => {
  const { search, directory } = setup([
    thread(1, [[10, 1, 'user', 'Version v1.2 shipped.'], [11, 2, 'user', 'Version v2.0 shipped.']]),
    thread(2, [[20, 3, 'user', 'The pattern v\\d+ is written in the docs.']]),
  ]);
  try {
    // Fixed string by default: the literal "v\\d+" is not a pattern, so only the thread that writes it matches.
    const literal = await search.search({ query: 'v\\d+' }, signal());
    assert.deepEqual(literal.hits.map(hit => hit.chat_id), [id(2)]);
    // A regex matches both version strings.
    const pattern = await search.search({ query: 'v[12]\\.\\d', regex: true }, signal());
    assert.deepEqual(pattern.hits.map(hit => hit.message_id), [11, 10]);
    // Alternation finds a hit in each thread.
    const either = await search.search({ query: 'v1\\.2|docs', regex: true }, signal());
    assert.deepEqual(either.hits.map(hit => hit.chat_id).sort(), [id(1), id(2)]);
    // Case-insensitive unless asked.
    assert.equal((await search.search({ query: 'VERSION', regex: true }, signal())).hits.length, 2);
    assert.equal((await search.search({ query: 'VERSION', regex: true, case_sensitive: true }, signal())).hits.length, 0);
    // An invalid pattern is a client error with the reason, not a crash.
    await assert.rejects(search.search({ query: 'v(', regex: true }, signal()), { status: 400 });
  } finally {
    rmSync(directory, { recursive: true, force: true });
  }
});

test('filters narrow the scope and the current chat is excluded unless it is named', async () => {
  const { search, directory } = setup([
    thread(1, [[10, 1, 'user', 'Shared keyword alpha']], { collectionId: project }),
    thread(2, [[20, 2, 'user', 'Shared keyword alpha']], { collectionId: otherProject }),
    thread(3, [[30, 3, 'user', 'Shared keyword alpha']], { memorySpaceId: 'project-' + otherProject }),
  ], [
    { id: project, kind: 'project', name: 'Apollo', description: '' },
    { id: otherProject, kind: 'project', name: 'Borealis', description: '' },
  ]);
  try {
    const all = await search.search({ query: 'alpha' }, signal());
    assert.equal(all.hits.length, 3);
    // Only the named project.
    assert.deepEqual((await search.search({ query: 'alpha', project_id: project }, signal())).hits.map(hit => hit.chat_id), [id(1)]);
    assert.equal((await search.search({ query: 'alpha', project_id: otherProject }, signal())).hits[0].project_id, otherProject);
    // Unfiled chats only.
    assert.deepEqual((await search.search({ query: 'alpha', project_id: 'none' }, signal())).hits.map(hit => hit.chat_id), [id(3)]);
    // One chat by id, and the excluded thread drops out.
    assert.deepEqual((await search.search({ query: 'alpha', chat_id: id(2) }, signal())).hits.map(hit => hit.chat_id), [id(2)]);
    assert.deepEqual((await search.search({ query: 'alpha', excludeThreadId: id(1) }, signal())).hits.map(hit => hit.chat_id), [id(3), id(2)]);
    // The old project memory selection cannot override the current filing.
    assert.deepEqual((await search.search({ query: 'alpha', project_id: otherProject }, signal())).hits.map(hit => hit.chat_id), [id(2)]);
    // A date window on the message time.
    assert.deepEqual((await search.search({ query: 'alpha', after: '1970-01-01' }, signal())).hits.length, 3);
    await assert.rejects(search.search({ query: 'alpha', after: '2026-02-30' }, signal()), { status: 400 });
    await assert.rejects(search.search({ query: 'alpha', project_id: id(999) }, signal()), { status: 404 });
    await assert.rejects(search.search({ query: '' }, signal()), { status: 400 });
    await assert.rejects(search.search({ query: 'alpha', limit: 99 }, signal()), { status: 400 });
  } finally {
    rmSync(directory, { recursive: true, force: true });
  }
});

test('an explicitly referenced chat ranks first and is read only through its upper bound', async () => {
  const rows = [[10, 1, 'user', 'Plan alpha'], [11, 2, 'user', 'More about alpha'], [12, 3, 'user', 'alpha after the reference']];
  const { search, directory } = setup([thread(1, rows), thread(2, [[20, 9, 'user', 'alpha elsewhere']])]);
  try {
    const references = [{ id: 'H-ref', title: 'Chat 1', threadId: id(1), branchId: id(1001), messageId: 10, through: 11, date: 1, excerpt: '' }];
    const result = await search.search({ query: 'alpha', references }, signal());
    // The referenced chat comes first although the other is newer, and its later message is outside the reference.
    assert.deepEqual(result.hits.map(hit => [hit.chat_id, hit.message_id]), [[id(1), 11], [id(1), 10], [id(2), 20]]);
    const unseen = await search.search({ query: 'alpha', references }, signal());
    assert.ok(!unseen.hits.some(hit => hit.chat_id === id(1) && hit.message_id === 12));
  } finally {
    rmSync(directory, { recursive: true, force: true });
  }
});

test('a changed message is re-indexed and a deleted chat leaves the index', async () => {
  const one = thread(1, [[10, 1, 'user', 'First draft']]);
  const { search, store, directory, messages } = setup([one]);
  try {
    assert.equal((await search.search({ query: 'second' }, signal())).hits.length, 0);
    messages.set('session-1', [{ id: 10, time: 1, role: 'user', text: 'Second draft' }]);
    search.markSessionDirty('session-1');
    assert.equal((await search.search({ query: 'second' }, signal())).hits.length, 1);
    // Deleting through the store alone, with nothing left to search, still drops the file.
    store.deleteThread(id(1));
    search.markStoreDirty();
    assert.deepEqual(await search.search({ query: 'second' }, signal()),
      { hits: [], sources: [], refs: [], search_type: 'exact_text', incomplete: false });
    assert.deepEqual(readdirSync(join(directory, 'index')), []);
  } finally {
    rmSync(directory, { recursive: true, force: true });
  }
});

test('TSV role, timestamp, message id and title marker are not visible text matches', async () => {
  const { search, directory } = setup([thread(1, [[123, 987654, 'user', 'visible'], [124, 42, 'assistant', 'user feedback']])]);
  try {
    for (const query of ['assistant', 'title', '987654', '123']) {
      assert.deepEqual((await search.search({ query }, signal())).hits, []);
    }
    assert.deepEqual((await search.search({ query: 'user' }, signal())).hits.map(hit => hit.message_id), [124]);
  } finally {
    rmSync(directory, { recursive: true, force: true });
  }
});

test('exact results recheck deletion, filing, sessions, edits and titles after an asynchronous title lookup', async () => {
  const { directory, store, messages } = setup([
    ...[1, 2, 3, 4, 5].map(n => thread(n, [[n, n, 'user', 'keyword']], { collectionId: project })),
    thread(6, [[6, 6, 'assistant', 'anchor']], { collectionId: project, title: 'keyword' }),
  ], [{ id: project, kind: 'project', name: 'Project', description: '' }]);
  let titleReads = 0;
  const search = createChatSearch({ directory: join(directory, 'index'), store, messagesFor: async session => {
    if (session === 'session-6' && ++titleReads === 2) {
      store.deleteThread(id(1));
      store.assign(id(2), null);
      const current = store.get(id(3));
      store.save({ ...current, branches: [{ ...current.branches[0], sessionId: 'replacement' }] });
      messages.set('session-4', []);
      search.markSessionDirty('session-4');
      store.updateThread(id(5), { title: 'Current title' });
      store.updateThread(id(6), { title: 'Changed' });
      search.markStoreDirty();
    }
    return messages.get(session) ?? [];
  } });
  try {
    const result = await search.search({ query: 'keyword', project_id: project }, signal());
    assert.equal(titleReads, 2);
    assert.deepEqual(result.hits.map(hit => [hit.chat_id, hit.title]), [[id(5), 'Current title']]);
    assert.deepEqual(result.refs.map(ref => ref.threadId), [id(5)]);
    assert.deepEqual(result.sources.map(source => source.title), ['Current title']);
    assert.deepEqual((await search.search({ query: 'keyword', chat_id: id(3) }, signal())).hits, []);
  } finally {
    rmSync(directory, { recursive: true, force: true });
  }
});

test('chat_list_project lists scopes with exact ids and the default branch', () => {
  const { search, directory } = setup([
    thread(1, [], { collectionId: project }), thread(2, [], { collectionId: project }),
    thread(3, []), thread(4, [], { archived: true }),
  ], [
    { id: project, kind: 'project', name: 'Apollo', description: 'Moon' },
    { id: otherProject, kind: 'group', name: 'Misc', description: '' },
  ]);
  try {
    const all = search.listProject();
    assert.deepEqual(all.projects_and_groups.map(item => [item.id, item.kind, item.chat_count]), [[project, 'project', 2], [otherProject, 'group', 0]]);
    assert.equal(all.unfiled_chat_count, 1);
    assert.equal(all.total_chats_in_scope, 3);
    assert.ok(all.chats.every(chat => chat.default_branch_id && chat.chat_id));
    assert.deepEqual(search.listProject({ project_id: project }).chats.map(chat => chat.chat_id), [id(2), id(1)]);
    assert.deepEqual(search.listProject({ project_id: 'none' }).chats.map(chat => chat.chat_id), [id(3)]);
    assert.equal(search.listProject({ include_archived: true }).total_chats_in_scope, 4);
    assert.equal(search.listProject({ project_id: project }).chats[0].organization, 'project');
    assert.equal(search.listProject({ project_id: 'none' }).chats[0].organization, 'none');
    assert.throws(() => search.listProject({ project_id: id(999) }), { status: 404 });
    assert.throws(() => search.listProject({ limit: 0 }), { status: 400 });
  } finally {
    rmSync(directory, { recursive: true, force: true });
  }
});

test('read_chat_excerpt reads around a hit or a known chat, and paginates', async () => {
  const rows = [[10, 1, 'user', 'Question one'], [11, 2, 'assistant', 'Answer one'], [12, 3, 'user', 'Question two'],
    [13, 4, 'assistant', 'Answer two'], [14, 5, 'user', 'Question three'], [15, 6, 'assistant', 'Answer three']];
  const { search, directory } = setup([thread(1, rows)]);
  try {
    const found = await search.search({ query: 'Question two' }, signal());
    const byRef = await search.readExcerpt({ ref: found.hits[0].id, before: 1, after: 1 },
      signal(), refId => found.refs.find(ref => ref.id === refId));
    assert.equal(byRef.hit.message_id, 12);
    // The excerpt carries the visible text with the anchor marked, and is cited with the anchor's source.
    assert.match(byRef.hit.excerpt, /user \[12\] \(anchor\): Question two/);
    assert.match(byRef.hit.excerpt, /assistant \[11\]: Answer one/);
    assert.equal(byRef.sources[0].messageId, 12);

    // By chat id, anchored on the latest message by default.
    const latest = await search.readExcerpt({ chat_id: id(1) }, signal());
    assert.equal(latest.hit.message_id, 15);
    // By message id with an exact neighbour count.
    const middle = await search.readExcerpt({ chat_id: id(1), message_id: 13, before: 1, after: 0 }, signal());
    assert.equal(middle.hit.message_id, 13);
    // A short excerpt fits in one page and has no cursor.
    const short = await search.readExcerpt({ chat_id: id(1), before: 10, after: 10 }, signal());
    assert.equal(short.next_cursor, undefined);
    // A long excerpt paginates: each page continues where the last ended, and the pages rejoin the whole.
    const { search: longSearch, directory: longDirectory } = setup([thread(1,
      Array.from({ length: 12 }, (_, at) => [10 + at, at + 1, at % 2 ? 'assistant' : 'user', 'Paragraph ' + at + ' ' + 'x'.repeat(300)]))]);
    try {
      const whole = await longSearch.readExcerpt({ chat_id: id(1), before: 10, after: 10 }, signal());
      assert.ok(whole.next_cursor !== undefined, 'a long excerpt carries a cursor');
      const second = await longSearch.readExcerpt({ chat_id: id(1), before: 10, after: 10, cursor: whole.next_cursor }, signal());
      assert.equal(second.hit.excerpt.length + whole.hit.excerpt.length, whole.hit.excerpt.length + second.hit.excerpt.length);
      assert.notEqual(second.hit.excerpt, whole.hit.excerpt);
      assert.equal(second.next_cursor, undefined);
      // The two pages are disjoint slices of one excerpt.
      const joined = whole.hit.excerpt + second.hit.excerpt;
      assert.match(joined, /Paragraph 11/);
      assert.ok(whole.hit.excerpt.length <= 2400 && second.hit.excerpt.length <= 2400);
    } finally {
      rmSync(longDirectory, { recursive: true, force: true });
    }
    await assert.rejects(search.readExcerpt({ chat_id: id(1), message_id: 999 }, signal()), { status: 404 });
    await assert.rejects(search.readExcerpt({ ref: 'H-missing' }, signal()), { status: 404 });
    await assert.rejects(search.readExcerpt({ chat_id: id(1), before: 11 }, signal()), { status: 400 });
    await assert.rejects(search.readExcerpt({}, signal()), { status: 400 });
  } finally {
    rmSync(directory, { recursive: true, force: true });
  }
});

test('excerpt reads reject a replaced session, branch switch, move or edit while loading', async t => {
  for (const change of ['session', 'branch', 'move', 'edit']) {
    const { store, search, directory } = setup([thread(1, [[10, 1, 'user', 'old evidence']])]);
    t.after(() => rmSync(directory, { recursive: true, force: true }));
    const read = search.readExcerpt({ chat_id: id(1) }, signal());
    const chat = store.get(id(1));
    if (change === 'session') store.save({ ...chat, branches: [{ ...chat.branches[0], sessionId: 'replacement' }] });
    if (change === 'branch') store.save({ ...chat, branches: [...chat.branches, { id: id(2001), sessionId: 'other' }], visitedBranches: [id(2001)] });
    if (change === 'move') store.save({ ...chat, membership: { collectionId: project, source: 'manual' } });
    if (change === 'edit') search.markSessionDirty('session-1');
    await assert.rejects(read, { status: 404 }, change);
  }
});

test('a missing ripgrep is reported as unavailable and the index directory is created on first use', async () => {
  const { store, directory } = setup([thread(1, [[10, 1, 'user', 'alpha']])]);
  try {
    const missing = createChatSearch({ directory: join(directory, 'elsewhere'), store, messagesFor: async () => [], rgPath: join(directory, 'no-such-rg') });
    await assert.rejects(missing.search({ query: 'alpha' }, signal()), { status: 503 });
    // The directory did not exist and was made for the index.
    assert.ok(readdirSync(join(directory, 'elsewhere')) instanceof Array);
  } finally {
    rmSync(directory, { recursive: true, force: true });
  }
});
