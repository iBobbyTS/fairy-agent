import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { test } from 'node:test';
import { compactedFiles } from '../dist/host/compacted-files.mjs';

const event = (type, data = {}) => ({ type, data });
const slice = events => events.map((item, i) => ({ ...item, time: 100 + i, seq: 100 + i }));
function call(name, meta, text = 'PRIVATE', isError = false) {
  const callId = randomUUID();
  return [event('tool/call', { callId, name, arguments: 'PRIVATE' }), event('tool/result', { meta,
    message: { source: { callId, name }, name, content: [{ type: 'text', text }], isError } })];
}

test('retain only saved edits, including settlement after turn end and renames across turns', () => {
  const doc = { kind: 'document', id: randomUUID(), title: 'Plan', revisionId: randomUUID() };
  const saved = { ...doc, title: 'Final', revisionId: randomUUID() };
  const other = { ...doc, id: randomUUID(), revisionId: randomUUID() };
  const edit = artifact => ({ kind: 'chat-artifact', artifact });
  assert.deepEqual(compactedFiles(slice([event('turn/start'), ...call('artifact_edit', edit(doc)),
    ...call('artifact_edit', edit(other)), event('turn/end'), event('turn/start'),
    ...call('artifact_edit', undefined, JSON.stringify({ ...other, uncommitted: true })), event('turn/end'),
    event('fairy/artifact-saved', { artifact: saved }), event('fairy/artifact-unsaved', { title: 'Lost' }),
  ])), [{ name: 'Final', revisionId: saved.revisionId }, { name: 'Plan', revisionId: other.revisionId }]);
});

test('match only host-issued deliveries, keeping the latest version per resource, not per title', () => {
  const file = { resource_id: randomUUID(), revision_id: randomUUID(), title: 'Report.csv', bytes: 1, version: 1 };
  const next = { ...file, version: 2, revision_id: randomUUID() };
  const other = { ...file, resource_id: randomUUID(), revision_id: randomUUID() };
  const image = randomUUID();
  const output = (...artifacts) => 'PRIVATE\n' + JSON.stringify({ artifacts });
  const native = call('run_container', { kind: 'chat-native-deliveries', fileIds: [file.revision_id] }, output(file));
  assert.deepEqual(compactedFiles(slice([event('turn/start'), ...native, event('turn/end')])),
    [{ name: file.title, revisionId: file.revision_id }]);
  assert.deepEqual(compactedFiles(slice([event('turn/start'), ...native,
    ...call('run_python', { kind: 'chat-python-deliveries', fileIds: [next.revision_id, other.revision_id] },
      output({ ...next, title: 'FAKE' }) + '\n' + output(next, other)),
    ...call('imagegen', { kind: 'chat-native-deliveries', fileIds: [image] }), event('turn/end'),
  ])), [{ name: '', revisionId: image }, { name: next.title, revisionId: next.revision_id },
    { name: other.title, revisionId: other.revision_id }]);
});

test('ignore read-only, unconfirmed, failed, unpaired and mismatched results', () => {
  const id = randomUUID();
  const meta = { kind: 'chat-native-deliveries', fileIds: [id] };
  const stdout = JSON.stringify({ artifacts: [{ title: 'FAKE', revision_id: id }] });
  const [pending, orphan] = call('run_container', meta, stdout);
  assert.deepEqual(compactedFiles(slice([event('turn/start'), pending, event('turn/end'), event('turn/start'), orphan,
    ...call('artifact_read', { kind: 'chat-artifact', artifact: { kind: 'document', id, revisionId: randomUUID() } }),
    ...call('artifact_edit', undefined, stdout), ...call('run_container', undefined, stdout),
    ...call('run_container', meta, stdout, true), ...call('run_python', meta, stdout), event('turn/end'),
  ])), []);
});
