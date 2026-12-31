import assert from 'node:assert/strict';
import test from 'node:test';
import { setImmediate } from 'node:timers/promises';
import { HttpError } from '../src/interop.mjs';
import { fixture, attachmentStore, chatInputOf, testModel, artifactDriver } from './service-fixture.mjs';

test('a message carries attached artifacts, and a document is read when the message is sent', async t => {
  const doc = '0c4c1e7a-9d3b-4f62-9b17-2f5a1f0e8a11';
  const file = '7c53d0e1-2f6a-4b57-9a83-13579bdf2460';
  const missing = '11111111-1111-4111-8111-111111111111';
  const account = '0b5c5e2a-4b1e-4c84-9e39-1f6f0f9c2a11';
  const calls = [];
  const runs = [];
  const bodies = new Map([[doc, '# Plan\n\nShort.']]);
  const attachments = attachmentStore();
  const fileBytes = 'plan bytes';
  const f = fixture({ async run(turn) {
    runs.push({ instruction: turn.instruction, attachments: turn.run.attachments });
    return 'Done';
  } }, [], {
    async chat(path, body) {

      if (path === '/internal/v1/personalization') return;
      calls.push(body);
      if (body.id === missing) throw new HttpError(404, 'Document not found.');
      if (body.action === 'attach') return { id: body.id, kind: 'file', title: 'plan.pdf', filename: 'original.pdf',
        revisionId: body.id, resourceId: account, bytes: Buffer.byteLength(fileBytes), mediaType: 'text/plain',
        previewKind: 'text', preview: { text: 'plan bytes', nextOffset: null } };
      const markdown = bodies.get(body.id);
      // A page holds 16,000 characters; the second page ends the body two thousand characters later.
      return { id: body.id, kind: 'document', title: 'Plan', revisionId: 'rev-4',
        markdown: body.offset === undefined ? markdown.slice(0, 16_000) : markdown.slice(16_000),
        nextOffset: body.offset === undefined && markdown.length > 16_000 ? 16_000 : null };
    },
  }, undefined, undefined, { attachments, chatInput: chatInputOf(fileBytes) });
  t.after(() => f.close());
  const { service } = f;
  const owner = service.createAssistant({ name: 'Work' });

  // The document body is small: the model receives all of it after the task text.
  const first = await service.enqueueUser(owner.id, { text: '', artifacts: [{ kind: 'document', id: doc, title: 'Old title' }] });
  await setImmediate();
  assert.deepEqual(calls, [{ action: 'read', id: doc }]);
  assert.deepEqual(first.artifacts, [{ kind: 'document', id: doc, revisionId: 'rev-4', title: 'Old title' }]);
  assert.deepEqual(runs, [{ instruction: '', attachments: [
    { kind: 'document', id: doc, revisionId: 'rev-4', title: 'Old title', markdown: '# Plan\n\nShort.' },
  ] }]);
  const notice = 'The Assistant finished without sending a reply. Ask again if you still need one.';
  assert.deepEqual(service.messages(owner.id).map(message => [message.role, message.text, message.artifacts?.length ?? 0]),
    [['user', '', 1], ['assistant', notice, 0]]);

  // A body over 20 KiB sends its beginning and the offset where the rest continues, read from the same version.
  bodies.set(doc, 'a'.repeat(16_000) + 'b'.repeat(6_000));
  runs.length = 0;
  await service.enqueueUser(owner.id, { text: 'Summarize', artifacts: [{ kind: 'document', id: doc }] });
  await setImmediate();
  assert.deepEqual(calls.slice(-2), [{ action: 'read', id: doc }, { action: 'read', id: doc, revisionId: 'rev-4', offset: 16_000 }]);
  const truncated = runs[0].attachments[0];
  assert.equal(truncated.markdown, 'a'.repeat(5 * 1024));
  assert.equal(truncated.truncated, true);
  assert.equal(truncated.nextOffset, 5 * 1024);
  assert.equal(truncated.title, 'Plan');

  // A file is resolved and read at send time: its preview and pinned bytes fill the handle and the model blocks,
  // while the conversation card keeps only the small fields the UI needs.
  runs.length = 0;
  await service.enqueueUser(owner.id, { text: 'See these', artifacts: [
    { kind: 'file', id: file }, { kind: 'email_draft', accountId: account, draftId: 'draft-1' },
  ] });
  await setImmediate();
  assert.deepEqual(calls.at(-1), { action: 'attach', id: file });
  const visible = service.messages(owner.id).at(-2).artifacts;
  assert.deepEqual(visible, [
    { kind: 'file', id: file, revisionId: file, title: 'plan.pdf', mediaType: 'text/plain' },
    { kind: 'email_draft', accountId: account, draftId: 'draft-1' },
  ]);
  assert.equal('preview' in visible[0], false);
  assert.equal('localFile' in visible[0], false);
  const attachedFile = runs[0].attachments[0];
  assert.equal(attachedFile.revisionId, file);
  assert.equal(attachedFile.filename, 'original.pdf');
  assert.deepEqual(attachedFile.preview, { text: 'plan bytes', nextOffset: null });
  assert.equal(attachedFile.localFile.name, 'original.pdf');
  assert.equal(attachedFile.localFile.bytes, Buffer.byteLength(fileBytes));
  assert.equal(attachments.files.length, 1);
  assert.equal(attachments.files[0].bytes.toString(), fileBytes);

  // A document that cannot be read fails the request and nothing is stored.
  const before = service.messages(owner.id).length;
  await assert.rejects(service.enqueueUser(owner.id, { text: 'Read this', artifacts: [{ kind: 'document', id: missing }] }),
    { status: 404 });
  await assert.rejects(service.enqueueUser(owner.id, { text: 'Read this', artifacts: [{ kind: 'document', id: 'not-an-id' }] }),
    { status: 400 });
  await assert.rejects(service.enqueueUser(owner.id, { text: 'Read this', artifacts: Array(9).fill({ kind: 'file', id: file }) }),
    { status: 400 });
  assert.throws(() => service.enqueueUser(owner.id, { text: '' }), { status: 400 });
  assert.equal(service.messages(owner.id).length, before);
});

test('a message with artifacts that arrives during a turn steers it with the same content', async t => {
  const doc = '0c4c1e7a-9d3b-4f62-9b17-2f5a1f0e8a11';
  const steered = [];
  let release = () => {};
  const f = fixture({ async run(turn) {
    turn.attachSteer(value => { steered.push(value); return true; });
    turn.notify('Working on it.', false);
    await new Promise(resolve => { release = resolve; });
    turn.notify('All set.', true);
    return 'Done';
  } }, [], {
    async chat(path, body) {

      if (path === '/internal/v1/personalization') return;
      return body.action === 'read' ? { id: body.id, kind: 'document', title: 'Plan', revisionId: 'rev-4', markdown: 'Body', nextOffset: null } : {};
    },
  });
  t.after(() => f.close());
  const { service } = f;
  const owner = service.createAssistant({ name: 'Work' });
  service.enqueueUser(owner.id, { text: 'First' });
  await setImmediate();
  await service.enqueueUser(owner.id, { text: 'And this one', artifacts: [{ kind: 'document', id: doc }] });
  assert.equal(steered.length, 1);
  assert.equal(steered[0].text, 'And this one');
  assert.deepEqual(steered[0].attachments, [{ kind: 'document', id: doc, revisionId: 'rev-4', title: 'Plan', markdown: 'Body' }]);
  // A steered message gets no reply of its own, so it is the newest message.
  assert.deepEqual(service.messages(owner.id).at(-1).artifacts, [{ kind: 'document', id: doc, revisionId: 'rev-4', title: 'Plan' }]);
  release();
  await setImmediate();
});

test('the model receives attached artifacts as a block after the task text, also when steering', async t => {
  testModel(t);
  const attachments = [{ kind: 'document', id: '0c4c1e7a-9d3b-4f62-9b17-2f5a1f0e8a11', revisionId: 'rev-4', title: 'Plan', markdown: '# Plan' }];
  const { driver, followed, steered } = artifactDriver(async () => {
    assert.equal(steering({ text: 'And this one', attachments }), true);
  });
  t.after(() => driver.close());
  let steering;
  await driver.run({
    assistant: { id: 'assistant-1', name: 'Work' },
    run: { id: 'run-1', kind: 'message', attachments },
    instruction: 'Summarize',
    availableSources: [],
    signal: new AbortController().signal,
    attachSteer(handle) { steering = handle; },
    detachSteer() { steering = undefined; },
    notify() { return { delivered: true }; },
  });
  const context = block => block.type === 'text' && block.text.startsWith('[Artifacts the user attached to this message]\n');
  assert.equal(followed[0].content[0].text, 'Summarize');
  const block = followed[0].content.find(context);
  assert.ok(block, 'the attachment block follows the task text');
  assert.ok(block.text.endsWith(JSON.stringify(attachments[0])));
  assert.match(block.text, /artifact_read/);
  assert.equal(steered[0].content.filter(context).length, 1);
  assert.equal(steered[0].content[0].text, 'And this one');
});

test('file attachments reach the model as handles and native blocks for empty text and steering', async t => {
  testModel(t);
  const fileId = '7c53d0e1-2f6a-4b57-9a83-13579bdf2460';
  const store = attachmentStore();
  const image = { attachmentId: 'sha256:' + 'a'.repeat(64), mediaType: 'image/png', bytes: 12, width: 1, height: 1, name: 'chart.png' };
  const file = { attachmentId: 'sha256:' + 'b'.repeat(64), name: 'chart.png', bytes: 12 };
  const attachment = { kind: 'file', id: fileId, revisionId: fileId, title: 'Chart', filename: 'chart.png',
    bytes: 12, mediaType: 'image/png', preview: { text: 'pixels', nextOffset: null }, localFile: file, localImage: image };
  let steering;
  const seeing = artifactDriver(async () => {
    assert.equal(steering({ text: '', attachments: [attachment] }), true);
  }, { async resolveModelInfo() { return { inputModalities: ['text', 'image'] }; } }, { attachments: store });
  t.after(() => seeing.driver.close());
  await seeing.driver.run({ assistant: { id: 'assistant-1', name: 'Work' },
    run: { id: 'run-1', kind: 'message', attachments: [attachment] }, instruction: '', availableSources: [],
    signal: new AbortController().signal, attachSteer(handle) { steering = handle; }, detachSteer() { steering = undefined; },
    notify() { return { delivered: true }; } });
  for (const message of [seeing.followed[0], seeing.steered[0]]) {
    assert.ok(message.content[0].text.startsWith('Chat attachment handles:\n'));
    assert.match(message.content[0].text, /"preview":\{"text":"pixels","nextOffset":null\}/);
    assert.deepEqual(JSON.parse(message.content[0].text.split('\n')[1]), { id: fileId, name: 'chart.png',
      bytes: 12, mediaType: 'image/png', revisionId: fileId, preview: { text: 'pixels', nextOffset: null } });
    assert.equal(message.content[0].text.includes('localFile'), false);
    assert.deepEqual(message.content[1], { type: 'image', attachment: image });
  }
  // Without vision the same file is a native file block, not an image block.
  const plain = artifactDriver(async () => {}, {}, { attachments: store });
  t.after(() => plain.driver.close());
  await plain.driver.run({ assistant: { id: 'assistant-2', name: 'Work' },
    run: { id: 'run-2', kind: 'message', attachments: [attachment] }, instruction: '', availableSources: [],
    signal: new AbortController().signal });
  assert.equal(plain.followed[0].content[0].type, 'text');
  assert.deepEqual(plain.followed[0].content[1], { type: 'file', attachment: file });
});

test('an answer to a main Agent question carries a file in the conversation, not event history', async t => {
  const fileId = '7c53d0e1-2f6a-4b57-9a83-13579bdf2460';
  const store = attachmentStore();
  const runs = [];
  const f = fixture({
    async classify() { return { decision: 'ask' }; },
    async run(turn) {
      if (turn.classification) turn.ask({ question: 'Proceed?' }, 'ask');
      else runs.push(turn.run);
      return 'Done';
    },
  }, [{ cursor: 2, id: 'new', sourceId: 'outlook-main:mail', occurredAt: '2026-12-02T09:01Z' }], {
    async chat(path, body) {
      if (path === '/internal/v1/personalization') return;
      if (body.action === 'attach') return { id: fileId, kind: 'file', title: 'Scan', filename: 'scan.txt',
        revisionId: fileId, resourceId: '0b5c5e2a-4b1e-4c84-9e39-1f6f0f9c2a11', bytes: 12,
        mediaType: 'text/plain', previewKind: 'text', preview: { text: 'answer bytes', nextOffset: null } };
      return undefined;
    },
  }, undefined, undefined, { attachments: store, chatInput: chatInputOf('answer bytes') });
  t.after(() => f.close());
  const work = f.service.createAssistant({ name: 'Work' });
  const rule = await f.service.createRule(work.id, { type: 'connector', sourceId: 'outlook-main:mail',
    mustWhen: 'Needs a response', mustTask: 'Summarize' });
  f.advance(120_000);
  await f.service.syncEvents();
  await setImmediate();
  const question = f.service.messages(work.id).find(message => message.kind === 'question');
  await f.service.enqueueUser(work.id, { text: 'Use this scan', replyTo: question.id, artifacts: [{ kind: 'file', id: fileId }] });
  await setImmediate();
  assert.equal(runs.length, 1);
  assert.equal(runs[0].attachments[0].revisionId, fileId);
  assert.equal(runs[0].attachments[0].filename, 'scan.txt');
  assert.ok(runs[0].attachments[0].localFile);
  const history = f.service.runs(work.id, rule.id);
  assert.equal(history.length, 1);
  assert.equal(history[0].status, 'completed');
  assert.equal('clarificationAttachments' in history[0], false);
  assert.equal('attachments' in history[0], false);
  assert.doesNotMatch(JSON.stringify(history), /preview|localFile|answer bytes/);
  const reply = f.service.messages(work.id).filter(message => message.role === 'user').at(-1);
  assert.deepEqual(reply.artifacts, [{ kind: 'file', id: fileId, revisionId: fileId, title: 'Scan', mediaType: 'text/plain' }]);
  assert.equal('preview' in reply.artifacts[0], false);
});
