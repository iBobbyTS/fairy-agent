import assert from 'node:assert/strict';
import test from 'node:test';
import { setImmediate } from 'node:timers/promises';
import { fixture, attachmentStore, testModel, artifactDriver, brief } from './service-fixture.mjs';

test('Ambient creates an editable document once per call and shows its saved revision', async t => {
  const sent = [];
  const f = fixture({async run(turn) {
    for (let i = 0; i < 2; i++) await turn.artifactAction('create', { title: 'Plan', markdown: 'Body', operationId: 'fake' }, turn.signal, 'same');
    return 'Done';
  }}, [], {async chat(path, request) {
    if (path !== '/internal/v1/artifacts') return;
    sent.push(request);
    return {id:'doc', kind:'document', revisionId:'rev', versionId:'rev', title:'Plan', replayed:sent.length > 1};
  }});
  t.after(() => f.close());
  const owner = f.service.createAssistant({name:'Writer'});
  f.service.enqueueUser(owner.id, {text: 'Write'});
  await t.waitFor(() => assert.equal(sent.length, 2));
  assert.deepEqual(sent[0], sent[1]);
  assert.match(sent[0].operationId, /^[a-f0-9]{64}$/);
  assert.equal(sent[0].source.assistantId, owner.id);
  assert.deepEqual(f.service.messages(owner.id).flatMap(m => m.artifacts ?? []).map(c => c.revisionId), ['rev']);
});

test('Ambient searches the shared catalog and shows the card of a document it edited', async t => {
  const calls = [];
  const delivered = { id: 'document-1', kind: 'document', title: 'Report', revisionId: 'revision-3' };
  const first = { ...delivered, revisionId: 'revision-2', versionId: 'group-1', changed: true };
  const receipts = [first, { ...first, ...delivered }, { ...first, replayed: true }];
  const edit = { id: 'document-1', old_string: 'the source', new_string: 'the sources', baseRevisionId: 'revision-1' };
  let runId;
  const fixtureRun = fixture({
    async run(turn) {
      const result = await turn.artifactAction('search', { query: 'project file', content: true }, turn.signal);
      assert.deepEqual(result.items, [{ title: 'project file.pdf', kind: 'file' }]);
      runId = turn.run.id;
      await turn.artifactAction('edit', { ...edit, editSessionId: 'fake', operationId: 'fake' }, turn.signal, 'first');
      await turn.artifactAction('edit', { id: edit.id, text: 'revised', baseRevisionId: 'revision-2' }, turn.signal, 'second');
      await turn.artifactAction('edit', edit, turn.signal, 'first');
      return 'Report is ready.';
    },
  }, [], {
    async chat(path, request) {
      if (path === '/internal/v1/personalization') return;
      calls.push([path, request]);
      return request.action === 'search' ? { search_type: 'exact_text', items: [{ title: 'project file.pdf', kind: 'file' }] } : receipts.shift();
    },
  });
  t.after(() => fixtureRun.close());
  const assistant = fixtureRun.service.createAssistant({ name: 'Work' });
  fixtureRun.service.enqueueUser(assistant.id, { text: 'Write a report' });
  await setImmediate();
  const [search, initial, next, replay] = calls;
  assert.deepEqual(search, ['/internal/v1/artifacts', { action: 'search', query: 'project file', content: true }]);
  assert.ok(runId);
  assert.match(initial[1].operationId, /^[a-f0-9]{64}$/);
  assert.deepEqual(initial, ['/internal/v1/artifacts', { ...edit, action: 'edit', editSessionId: runId, operationId: initial[1].operationId }]);
  assert.equal(next[1].editSessionId, runId);
  assert.notEqual(next[1].operationId, initial[1].operationId);
  assert.deepEqual(replay, initial);
  assert.deepEqual(fixtureRun.service.messages(assistant.id).flatMap(message => message.artifacts ?? []), [delivered]);
});

test('separate runs using the same edit call ID never share identities or announce old saves', async t => {
  const requests = [];
  const f = fixture({ async run(turn) {
    await turn.artifactAction('edit', { id: 'doc', text: 'same', baseRevisionId: 'base' }, turn.signal, 'call-1');
    return 'No new save.';
  } }, [], { async chat(path, request) {
    if (path === '/internal/v1/personalization') return;
    requests.push(request);
    return { id: 'doc', kind: 'document', title: 'Report', revisionId: 'existing', versionId: 'group',
      ...(requests.length === 1 ? { changed: false } : { changed: true, replayed: true }) };
  } });
  t.after(() => f.close());
  const owner = f.service.createAssistant({ name: 'Work' });
  f.service.enqueueUser(owner.id, { text: 'Revise' });
  await setImmediate();
  f.service.enqueueUser(owner.id, { text: 'Revise again' });
  await setImmediate();
  assert.equal(requests.length, 2);
  assert.notEqual(requests[0].editSessionId, requests[1].editSessionId);
  assert.notEqual(requests[0].operationId, requests[1].operationId);
  assert.equal(f.service.messages(owner.id).some(message => message.artifacts), false);
});

test('an uncertain edit needs a fresh read before another write and never posts an unconfirmed card', async t => {
  const calls = [];
  const fields = { id: 'doc', text: 'new', baseRevisionId: 'old' };
  const doc = { id: 'doc', kind: 'document', title: 'Report', revisionId: 'latest', versionId: 'group' };
  const errors = [];
  const f = fixture({ async run(turn) {
    const edit = callId => turn.artifactAction('edit', fields, turn.signal, callId).catch(error => errors.push(error.message));
    await edit();
    await edit('timeout');
    await turn.artifactAction('read', { id: fields.id, revisionId: 'old' }, turn.signal);
    await edit('blind');
    await turn.artifactAction('read', { id: fields.id }, turn.signal);
    await edit('incomplete');
    return 'Could not confirm the edit.';
  } }, [], { async chat(path, request) {
    if (path === '/internal/v1/personalization') return;
    calls.push(request.action);
    if (calls.length === 1) throw new Error('timeout');
    return doc;
  } });
  t.after(() => f.close());
  const owner = f.service.createAssistant({ name: 'Work' });
  f.service.enqueueUser(owner.id, { text: 'Revise' });
  await setImmediate();
  assert.deepEqual(calls, ['edit', 'read', 'read', 'edit']);
  assert.equal(errors.length, 4);
  assert.match(errors[0], /call ID/);
  for (const message of errors.slice(1)) assert.match(message, /unknown.*artifact_read/);
  assert.equal(f.service.messages(owner.id).some(message => message.artifacts), false);
});

test('artifact_open adds an artifact card through the run artifact action', async t => {
  const saved = {
    projection: process.env.AMBIENT_MODEL_PROJECTION,
    provider: process.env.AMBIENT_MODEL_PROVIDER,
    model: process.env.AMBIENT_MODEL,
  };
  delete process.env.AMBIENT_MODEL_PROJECTION;
  process.env.AMBIENT_MODEL_PROVIDER = 'test';
  process.env.AMBIENT_MODEL = 'test-model';
  const controller = new AbortController();
  const calls = [];
  const { driver, registered, agent } = artifactDriver(async () => {
    const open = registered.find(item => item.name === 'artifact_open');
    assert.ok(open, 'artifact_open is registered');
    assert.match(open.description, /adding a card/);
    assert.match(open.description, /artifact panel/);
    assert.match(open.description, /artifact_search or artifact_read/);
    assert.match(open.description, /artifact_read, or the connector draft tools/);
    assert.deepEqual(open.parameters, { type: 'object', additionalProperties: false,
      properties: { id: { type: 'string' }, revision_id: { type: 'string' } }, required: ['id'] });
    await assert.rejects(() => open.execute({}, { agent, signal: controller.signal }));
    await open.execute({ id: 'doc-1', revision_id: 'revision-1' }, { agent, signal: controller.signal });
    await open.execute({ id: 'doc-1' }, { agent, signal: controller.signal });
  });
  t.after(async () => {
    await driver.close();
    for (const [key, value] of [['AMBIENT_MODEL_PROJECTION', saved.projection],
      ['AMBIENT_MODEL_PROVIDER', saved.provider], ['AMBIENT_MODEL', saved.model]]) {
      if (value === undefined) delete process.env[key]; else process.env[key] = value;
    }
  });
  await driver.run({
    assistant: { id: 'assistant-1', name: 'Work' },
    run: { id: 'run-1', kind: 'message' },
    instruction: 'Open the report',
    availableSources: [],
    signal: controller.signal,
    async artifactAction(action, fields, signal) {
      calls.push({ action, fields, signal });
      return { id: 'doc-1', kind: 'document', title: 'Report', revisionId: 'revision-1' };
    },
  });
  assert.deepEqual(calls.map(({ action, fields }) => ({ action, fields })), [
    { action: 'open', fields: { id: 'doc-1', revisionId: 'revision-1' } },
    { action: 'open', fields: { id: 'doc-1', revisionId: undefined } },
  ]);
  assert.ok(calls.every(call => call.signal === controller.signal));
});

test('artifact_open requests an open and registers opened cards for each artifact kind', async t => {
  const requests = [];
  const responses = new Map([
    ['doc-1', { id: 'doc-1', kind: 'document', title: 'Report', revisionId: 'revision-2', mediaType: 'text/markdown' }],
    ['file-9', { id: 'file-9', kind: 'file', title: 'plan.pdf', revisionId: 'file-9', mediaType: 'application/pdf' }],
    ['draft-7', { id: 'draft-7', kind: 'email_draft', accountId: 'acct-1', draftId: 'draft-7', title: 'Hello' }],
    ['no-id', { kind: 'file', title: 'Broken' }],
  ]);
  const f = fixture({ async run(turn) {
    await turn.artifactAction('open', { id: 'doc-1' }, turn.signal);
    await turn.artifactAction('open', { id: 'doc-1', revisionId: 'revision-2' }, turn.signal);
    await turn.artifactAction('open', { id: 'file-9' }, turn.signal);
    await turn.artifactAction('open', { id: 'draft-7' }, turn.signal);
    await turn.artifactAction('open', { id: 'no-id' }, turn.signal);
    await turn.artifactAction('open', { id: 'absent' }, turn.signal);
    return 'Opened three artifacts.';
  } }, [], {
    async chat(path, body) {

      if (path === '/internal/v1/personalization') return;
      requests.push([path, body]);
      return responses.get(body.id);
    },
  });
  t.after(() => f.close());
  const assistant = f.service.createAssistant({ name: 'Work' });
  f.service.enqueueUser(assistant.id, { text: 'Open the report' });
  await setImmediate();
  assert.deepEqual(requests, [
    ['/internal/v1/artifacts', { id: 'doc-1', action: 'open' }],
    ['/internal/v1/artifacts', { id: 'doc-1', revisionId: 'revision-2', action: 'open' }],
    ['/internal/v1/artifacts', { id: 'file-9', action: 'open' }],
    ['/internal/v1/artifacts', { id: 'draft-7', action: 'open' }],
    ['/internal/v1/artifacts', { id: 'no-id', action: 'open' }],
    ['/internal/v1/artifacts', { id: 'absent', action: 'open' }],
  ]);
  const messages = f.service.messages(assistant.id);
  assert.deepEqual(messages.map(message => [message.role, message.text, message.artifacts?.length ?? 0, 'pending' in message]), [
    ['user', 'Open the report', 0, false],
    ['assistant', '', 1, false], ['assistant', '', 1, false], ['assistant', '', 1, false],
    ['assistant', 'Opened three artifacts.', 0, false],
  ]);
  // Opening the same artifact again updates its message instead of adding another card.
  assert.deepEqual(messages.flatMap(message => message.artifacts ?? []), [
    { kind: 'document', id: 'doc-1', revisionId: 'revision-2', title: 'Report', open: true },
    { kind: 'file', id: 'file-9', revisionId: 'file-9', title: 'plan.pdf', open: true },
    { kind: 'email_draft', accountId: 'acct-1', draftId: 'draft-7', title: 'Hello', open: true },
  ]);
});

test('artifact cards are messages of their own and the working message stays last', async t => {
  const snapshots = [];
  let f;
  f = fixture({ async run(turn) {
    await turn.artifactAction('open', { id: 'doc-1' }, turn.signal);
    snapshots.push(f.service.messages(turn.assistant.id).filter(message => message.role === 'assistant'));
    turn.notify('Opening the plan as well.', false);
    await turn.artifactAction('open', { id: 'file-1' }, turn.signal);
    await turn.artifactAction('open', { id: 'doc-1', revisionId: 'revision-2' }, turn.signal);
    snapshots.push(f.service.messages(turn.assistant.id).filter(message => message.role === 'assistant'));
    turn.notify('Both artifacts are ready.', true);
    return 'Done';
  } }, [], {
    async chat(path, body) {

      if (path === '/internal/v1/personalization') return;
      return body.id === 'doc-1'
        ? { id: 'doc-1', kind: 'document', title: 'Report', revisionId: body.revisionId ?? 'revision-1' }
        : { id: 'file-1', kind: 'file', title: 'plan.pdf', revisionId: 'file-1' };
    },
  });
  t.after(() => f.close());
  const assistant = f.service.createAssistant({ name: 'Work' });
  f.service.enqueueUser(assistant.id, { text: 'Open both' });
  await setImmediate();
  const shape = message => [message.text, message.pending ?? false, message.artifacts?.map(artifact => artifact.id + '@' + artifact.revisionId)];
  assert.deepEqual(snapshots[0].map(shape), [['', false, ['doc-1@revision-1']], ['', true, undefined]]);
  assert.deepEqual(snapshots[1].map(shape), [
    ['', false, ['doc-1@revision-2']], ['Opening the plan as well.', false, undefined],
    ['', false, ['file-1@file-1']], ['', true, undefined],
  ]);
  // Opening the first artifact again updates its own message, so the first card keeps its identity.
  assert.equal(snapshots[1][0].id, snapshots[0][0].id);
  assert.deepEqual(brief(f.service.messages(assistant.id)), [
    ['user', 'Open both', false], ['assistant', '', false], ['assistant', 'Opening the plan as well.', false],
    ['assistant', '', false], ['assistant', 'Both artifacts are ready.', false],
  ]);
});
test('a scheduled run writes its first notification as a message after the artifact card', async t => {
  const f = fixture({ async run(turn) {
    await turn.artifactAction('open', { id: 'doc-1' }, turn.signal);
    turn.notify('The report is ready.');
    turn.notify('A later notification.');
  } }, [], {
    async chat() { return { id: 'doc-1', kind: 'document', title: 'Report', revisionId: 'revision-1' }; },
  });
  t.after(() => f.close());
  const owner = f.service.createAssistant({ name: 'Work' });
  const rule = await f.service.createRule(owner.id, { type: 'schedule', task: 'Check the report',
    schedule: { unit: 'minute', interval: 1, startDate: '2026-12-02', time: '09:00', timeZone: 'UTC' } });
  f.service.manualRun(owner.id, rule.id);
  await setImmediate();
  const messages = f.service.messages(owner.id);
  assert.equal(messages.length, 2);
  assert.deepEqual(messages[0].artifacts, [
    { kind: 'document', id: 'doc-1', revisionId: 'revision-1', title: 'Report', open: true },
  ]);
  assert.equal(messages[1].text, 'The report is ready.');
  assert.equal('artifacts' in messages[1], false);
  assert.ok(messages.every(message => !('pending' in message)));
  assert.equal(f.service.runs(owner.id, rule.id)[0].status, 'completed');
});

test('a scheduled run with only artifact cards settles a message with empty text', async t => {
  const f = fixture({ async run(turn) {
    await turn.artifactAction('open', { id: 'doc-1' }, turn.signal);
    return 'Private run result.';
  } }, [], {
    async chat() { return { id: 'doc-1', kind: 'document', title: 'Report', revisionId: 'revision-1' }; },
  });
  t.after(() => f.close());
  const owner = f.service.createAssistant({ name: 'Work' });
  const rule = await f.service.createRule(owner.id, { type: 'schedule', task: 'Check the report',
    schedule: { unit: 'minute', interval: 1, startDate: '2026-12-02', time: '09:00', timeZone: 'UTC' } });
  f.service.manualRun(owner.id, rule.id);
  await setImmediate();
  const messages = f.service.messages(owner.id);
  assert.equal(messages.length, 1);
  assert.equal(messages[0].text, '');
  assert.equal('pending' in messages[0], false);
  assert.equal(messages[0].artifacts.length, 1);
  assert.equal(f.service.runs(owner.id, rule.id)[0].status, 'completed');
});

test('a run shows at most twelve opened artifacts as their own messages', async t => {
  const warnings = [];
  const f = fixture({ async run(turn) {
    for (let index = 1; index <= 13; index++) await turn.artifactAction('open', { id: 'doc-' + index }, turn.signal);
    return 'Opened.';
  } }, [], {
    async chat(path, body) {

      if (path === '/internal/v1/personalization') return; return { id: body.id, kind: 'document', title: body.id, revisionId: 'r' }; },
  }, undefined, { warn: message => warnings.push(message) });
  t.after(() => f.close());
  const assistant = f.service.createAssistant({ name: 'Work' });
  f.service.enqueueUser(assistant.id, { text: 'Open everything' });
  await setImmediate();
  const messages = f.service.messages(assistant.id);
  assert.equal(messages.filter(message => message.artifacts?.length).length, 12);
  assert.deepEqual(messages.at(-2).artifacts[0].id, 'doc-12');
  assert.equal(messages.at(-1).text, 'Opened.');
  assert.deepEqual(warnings, ['Ambient run ' + messages[1].runId + ' opened more artifacts than it can show.']);
});

test('artifact_read lists document groups, expands a version and pins an intermediate save', async t => {
  testModel(t);
  const calls = [];
  const group = { id: 'last', versionId: 'group', title: 'Report', startedAt: 10, createdAt: 20, createdBy: 'ambient', saveCount: 2 };
  const history = { resource_id: 'doc', current_revision_id: 'latest', revisions: [group], nextOffset: null };
  const saves = { ...history, revisions: [{ ...group, saveCount: 1 }, { ...group, id: 'first', createdAt: 10, saveCount: 1 }] };
  const doc = { id: 'doc', kind: 'document', revisionId: 'first', versionId: 'group', markdown: 'First draft' };
  const harness = artifactDriver(async () => {
    const read = harness.registered.find(item => item.name === 'artifact_read');
    const get = async args => JSON.parse((await read.execute({ id: 'doc', ...args }, { agent: harness.agent })).text);
    const listed = await get({ list_revisions: true });
    assert.deepEqual(listed, history);
    const expanded = await get({ list_revisions: true, version_id: listed.revisions[0].versionId, offset: 0 });
    assert.deepEqual(expanded, saves);
    assert.deepEqual(await get({ revision_id: expanded.revisions[1].id }), doc);
  });
  t.after(() => harness.driver.close());
  await harness.driver.run({ assistant: { id: 'assistant-1', name: 'Work' }, run: { id: 'run-1', kind: 'message' }, instruction: 'Read history',
    availableSources: [], signal: new AbortController().signal,
    async artifactAction(action, fields) {
      assert.equal(action, 'read');
      calls.push(JSON.parse(JSON.stringify(fields)));
      return fields.list_revisions ? fields.version_id ? saves : history : doc;
    },
  });
  assert.deepEqual(calls, [
    { id: 'doc', list_revisions: true, imageModel: false },
    { id: 'doc', list_revisions: true, version_id: 'group', offset: 0, imageModel: false },
    { id: 'doc', revisionId: 'first', imageModel: false },
  ]);
});

test('artifact_read passes located reads with imageModel and saves inline PNG locally', async t => {
  testModel(t);
  const calls = [];
  const png = Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==', 'base64');
  const base64 = png.toString('base64');
  const encoded = base64.slice(0, 24);
  const store = attachmentStore();
  const clean = fields => Object.fromEntries(Object.entries(fields).filter(([, value]) => value !== undefined));
  const seeing = artifactDriver(async () => {
    const read = seeing.registered.find(item => item.name === 'artifact_read');
    assert.deepEqual(Object.keys(read.parameters.properties), ['id', 'revision_id', 'list_revisions', 'version_id', 'offset', 'page', 'sheet', 'range', 'image', 'bbox', 'ocr', 'at_seconds', 'transcribe']);
    assert.match(read.parameters.properties.at_seconds.description, /seconds/);
    assert.match(read.parameters.properties.ocr.description, /Chinese and English/);
    assert.match(read.description, /64 MiB/);
    assert.match(read.description, /ffmpeg/);
    const exec = { agent: seeing.agent, signal: new AbortController().signal };
    await read.execute({ id: 'file-1', list_revisions: true, offset: 30 }, exec);
    const located = await read.execute({ id: 'file-1', page: 2, sheet: 'Sheet1', range: 'A1:B2', ocr: true }, exec);
    assert.equal(located.image, undefined);
    assert.deepEqual(JSON.parse(located.text), { id: 'file-1', kind: 'file', text: 'Page 2' });
    const viewed = await read.execute({ id: 'file-1', page: 3, image: 1 }, exec);
    assert.deepEqual(JSON.parse(viewed.text), { id: 'file-1', kind: 'file', text: 'Page 3' });
    assert.doesNotMatch(viewed.text, new RegExp(encoded));
    const ref = JSON.parse(viewed.image);
    assert.equal(ref.attachmentId, store.images[0].ref.attachmentId);
    assert.deepEqual(store.images[0].data, png);
    const parts = read.output.render({}, viewed);
    assert.deepEqual(parts.map(part => part.type), ['text', 'image']);
    assert.equal(parts[1].attachment.attachmentId, ref.attachmentId);
    const media = await read.execute({ id: 'file-1', at_seconds: 5, transcribe: true, ocr: true }, exec);
    assert.equal(JSON.parse(media.text).transcript, 'A short spoken sentence.');
    assert.doesNotMatch(media.text, new RegExp(encoded));
    assert.ok(media.image);
    await assert.rejects(() => read.execute({ id: 'file-1' }, { agent: { id: 'other' } }), /unavailable/);
  }, { async resolveModelInfo(provider, model) { assert.deepEqual([provider, model], ['test', 'test-model']); return { inputModalities: ['text', 'image'] }; } },
  { attachments: store });
  t.after(() => seeing.driver.close());
  await seeing.driver.run({ assistant: { id: 'assistant-1', name: 'Work' }, run: { id: 'run-1', kind: 'message' }, instruction: 'Read it',
    availableSources: [], signal: new AbortController().signal,
    async artifactAction(action, fields) {
      calls.push([action, clean(fields)]);
      if (fields.at_seconds !== undefined) return { id: 'file-1', kind: 'file', transcript: 'A short spoken sentence.', nextSeconds: 35, imageData: base64 };
      return fields.image !== undefined ? { id: 'file-1', kind: 'file', text: 'Page 3', imageData: base64 }
        : { id: 'file-1', kind: 'file', text: 'Page ' + fields.page };
    },
  });
  assert.deepEqual(calls, [
    ['read', { id: 'file-1', list_revisions: true, offset: 30, imageModel: true }],
    ['read', { id: 'file-1', page: 2, sheet: 'Sheet1', range: 'A1:B2', ocr: true, imageModel: true }],
    ['read', { id: 'file-1', page: 3, image: 1, imageModel: true }],
    ['read', { id: 'file-1', at_seconds: 5, transcribe: true, ocr: true, imageModel: true }],
  ]);
  // A model that cannot view images gets no image part even when the service returns imageData. The binary is
  // dropped from the text as well, and PDF image/bbox requests still stop before reaching the library.
  const plainStore = attachmentStore();
  const plainFields = [];
  const plain = artifactDriver(async () => {
    const read = plain.registered.find(item => item.name === 'artifact_read');
    await assert.rejects(() => read.execute({ id: 'file-1', bbox: [0, 0, 10, 10] }, { agent: plain.agent }), /image-capable model/);
    const result = await read.execute({ id: 'file-1', ocr: true }, { agent: plain.agent });
    assert.deepEqual(JSON.parse(result.text), { id: 'file-1', kind: 'file', text: 'OCR text' });
    assert.equal(result.image, undefined);
    assert.doesNotMatch(result.text, new RegExp(encoded));
  }, {}, { attachments: plainStore });
  t.after(() => plain.driver.close());
  await plain.driver.run({ assistant: { id: 'assistant-2', name: 'Work' }, run: { id: 'run-2', kind: 'message' }, instruction: 'Read it',
    availableSources: [], signal: new AbortController().signal,
    async artifactAction(action, fields) {
      plainFields.push(clean(fields));
      return { id: 'file-1', kind: 'file', text: 'OCR text', imageData: base64 };
    } });
  assert.deepEqual(plainFields, [{ id: 'file-1', ocr: true, imageModel: false }]);
  assert.equal(plainStore.images.length, 0);
});
