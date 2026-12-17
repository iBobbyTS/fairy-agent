import assert from 'node:assert/strict';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { test } from 'node:test';
import { createDelegations, internalAuthorized, DELEGATION_NOTICE } from '../dist/host/delegations.mjs';
import { project } from '../dist/host/projection.mjs';

async function eventually(condition) {
  for (let attempt = 0; attempt < 320; attempt++) {
    if (condition()) return;
    await delay(10);
  }
  assert.fail('Delegation was not processed');
}

const source = { threadId: 'chat-thread', branchId: 'chat-branch' };
const ambient = { module: 'ambient', assistantId: 'work' };

test('Ambient notice is model-free, persists its receipt, and dedupes the same ID', async t => {
  const path = await mkdtemp(join(tmpdir(), 'fairy-chat-inbound-'));
  t.after(() => rm(path, { recursive: true, force: true }));
  const seen = [];
  const callbacks = { point: () => source, notice: () => {}, async deliver(request, create) {
    seen.push(request.target.mode);
    assert.equal(create, true);
    return 'completed';
  } };
  const env = { FAIRY_INTEROP_TOKEN: 'secret' };
  const request = { requestId: 'notice1', source: { module: 'ambient', assistantId: 'work' },
    target: { module: 'chat' }, instruction: 'Outlook summary' };
  const adapter = createDelegations(path, callbacks, env);
  assert.equal(internalAuthorized('Bearer secret', env.FAIRY_INTEROP_TOKEN), true);
  assert.equal(internalAuthorized('Bearer wrong', env.FAIRY_INTEROP_TOKEN), false);
  const receipt = adapter.accept(request);
  assert.equal(receipt.state, 'queued');
  assert.deepEqual(adapter.accept(request), receipt);
  assert.throws(() => adapter.accept({ ...request, instruction: 'Different content' }), { status: 409 });
  const cancel = adapter.start();
  t.after(cancel);
  await eventually(() => adapter.get('notice1')?.state === 'completed');
  cancel();
  assert.deepEqual(seen, ['notice']);
  assert.deepEqual(createDelegations(path, callbacks, env).accept(request), { ...receipt, state: 'completed' });
  const result = project([{ seq: 2, time: 20, type: DELEGATION_NOTICE,
    data: { requestId: 'notice1', text: 'From Ambient' } }], { busy: false, canStop: false, draft: null, interactions: [] });
  assert.equal(result.rows[0].text, 'From Ambient');
  assert.equal(result.rows[0].canRegenerate, false);
});

test('Chat queues both destinations, acknowledges completion in the origin, and retains offline Code task', async t => {
  const path = await mkdtemp(join(tmpdir(), 'fairy-chat-outbound-'));
  t.after(() => rm(path, { recursive: true, force: true }));
  const seen = [];
  const notices = [];
  const callbacks = { point: () => source, deliver: async () => 'completed',
    async notice(ref, requestId, text) { notices.push({ ref, requestId, text }); } };
  const adapter = createDelegations(path, callbacks,
    { FAIRY_INTEROP_TOKEN: 'secret', FAIRY_AMBIENT_URL: 'http://ambient', FAIRY_CODE_URL: 'https://portal', FAIRY_CODE_TOKEN: 'code-secret' },
    async (url, options) => {
      const task = JSON.parse(options.body);
      seen.push(task);
      if (url.hostname === 'portal') {
        assert.equal(options.headers.get('Authorization'), 'Bearer code-secret');
        return Response.json({ error: 'device_offline' }, { status: 503 });
      }
      return Response.json({ requestId: task.requestId, state: 'completed', href: '/#ambient/work' });
    });
  const a = adapter.enqueue(source, ambient, 'Summarize the weekly plan');
  const code = { module: 'code', deviceId: 'mac1', workspaceId: 'repo' };
  const b = adapter.enqueue(source, code, 'Summarize test status');
  assert.equal(a.state, 'queued');
  assert.deepEqual(adapter.enqueue(source, code, 'Summarize test status'), b);
  const cancel = adapter.start();
  t.after(cancel);
  await eventually(() => notices.length === 1);
  assert.equal(seen.length, 2);
  assert.equal(adapter.get(b.requestId, source).state, 'queued');
  assert.equal(adapter.get(b.requestId, { ...source, branchId: 'other' }), undefined);
  assert.match(notices[0].text, /#ambient\/work/);
});

test('a scheduled task of Ambient fixes the title and the filing of every chat it starts', async t => {
  const path = await mkdtemp(join(tmpdir(), 'chat-schedule-inbound-'));
  t.after(() => rm(path, { recursive: true, force: true }));
  const seen = [];
  const callbacks = { point: () => source, notice() {}, async deliver(request, create, _report, options) {
    seen.push({ create, options });
    return 'completed';
  } };
  const adapter = createDelegations(path, callbacks, { FAIRY_INTEROP_TOKEN: 'secret' });
  const request = { requestId: 'schedule1', source: { module: 'ambient', assistantId: 'work' },
    target: { module: 'chat', mode: 'request', newChat: { title: 'Morning brief', organization: 'none' }, name: 'Briefing' },
    instruction: 'Summarize the release' };
  const receipt = adapter.accept(request);
  assert.match(receipt.href, /^#chat\/[A-Za-z0-9-]+\/[A-Za-z0-9-]+$/);
  assert.deepEqual(adapter.accept(request), receipt, 'a repeated occurrence with the same ID is not delivered twice');
  assert.throws(() => adapter.accept({ ...request, target: { ...request.target, name: 'Other' } }), { status: 409 });
  const deliverTo = (target, requestId) => adapter.accept({ ...request, requestId, target: { module: 'chat', mode: 'request', ...target } });
  assert.throws(() => deliverTo({ newChat: { title: 'Brief', organization: 'team' } }, 's2'), /filed/);
  assert.throws(() => deliverTo({ newChat: { organization: 'none' } }, 's3'), /instruction must be/);
  assert.throws(() => deliverTo({ newChat: { title: 'Brief', organization: 'group' } }, 's4'), /group or project/);
  assert.throws(() => deliverTo({ threadId: 'thread-1', newChat: { title: 'Brief', organization: 'none' } }, 's5'), { status: 400 });
  deliverTo({ newChat: { title: 'Plan', organization: 'project', collectionId: 'project-1' } }, 's6');
  const named = deliverTo({ threadId: 'thread-1', name: 'Review' }, 's7');
  assert.equal(named.href, '#chat/chat-thread/chat-branch', 'a task for an existing chat lands on the default branch');
  const cancel = adapter.start();
  t.after(cancel);
  await eventually(() => ['schedule1', 's6', 's7'].every(id => adapter.get(id)?.state === 'completed'));
  assert.deepEqual(seen, [
    { create: true, options: { opening: { title: 'Morning brief', organization: 'none' }, name: 'Briefing' } },
    { create: true, options: { opening: { title: 'Plan', organization: 'project', collectionId: 'project-1' } } },
    { create: false, options: { name: 'Review' } },
  ].map(item => JSON.parse(JSON.stringify(item))));
});
