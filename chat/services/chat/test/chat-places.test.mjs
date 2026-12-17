import assert from 'node:assert/strict';
import { test } from 'node:test';
import { chatTitle, collectionNames } from '../src/ui/chat-places.ts';

test('the names of collections and chats are read once, and a lookup that failed is asked again', async () => {
  const calls = [];
  let fail = false;
  const respond = value => new Response(JSON.stringify(value), { status: 200, headers: { 'content-type': 'application/json' } });
  globalThis.fetch = async (path, options) => {
    calls.push([path, options?.method]);
    if (fail) return new Response(JSON.stringify({ error: 'offline' }), { status: 503 });
    if (path.endsWith('/collections')) return respond([{ id: 'p1', name: 'Official project' }, { id: 'g1', name: 'Team' }]);
    if (path === '/api/chat/threads/gone') return new Response(JSON.stringify({ error: 'Thread not found.' }), { status: 404 });
    if (path === '/api/chat/threads/untitled') return respond({ id: 't2', title: '  ' });
    return respond({ id: 't1', title: 'Weekly sync' });
  };
  try {
    assert.deepEqual(await collectionNames('/api/chat'), { p1: 'Official project', g1: 'Team' });
    await collectionNames('/api/chat');
    assert.equal(calls.length, 1, 'a second card reuses what was read');
    assert.equal(await chatTitle('/api/chat', 't1'), 'Weekly sync');
    assert.equal(await chatTitle('/api/chat', 'untitled'), null, 'a chat without a title has no name to show');
    await assert.rejects(chatTitle('/api/chat', 'gone'), { status: 404 }, 'a missing chat is not a name');
    fail = true;
    await assert.rejects(collectionNames('/api/other'), { status: 503 });
    fail = false;
    assert.deepEqual(await collectionNames('/api/other'), { p1: 'Official project', g1: 'Team' },
      'a lookup that failed is not kept as an answer');
  } finally {
    delete globalThis.fetch;
  }
});
