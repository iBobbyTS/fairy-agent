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
  ])), [{ revisionId: saved.revisionId }, { revisionId: other.revisionId }]);
});

test('retain the latest confirmed revision per resource across execution tools, in batch order', () => {
  const resource = randomUUID();
  const first = randomUUID();
  const next = randomUUID();
  const other = randomUUID();
  const image = randomUUID();
  const native = call('run_container', { kind: 'chat-native-deliveries', fileIds: [first],
    resourceByRevision: { [first]: resource } });
  const python = call('run_python', { kind: 'chat-python-deliveries', fileIds: [next, other],
    resourceByRevision: { [next]: resource, [other]: randomUUID(), [randomUUID()]: randomUUID() } },
    JSON.stringify({ artifacts: [{ revision_id: other, resource_id: resource, title: 'FAKE' }] }));
  assert.deepEqual(compactedFiles(slice([event('turn/start'), ...native, ...python,
    ...call('imagegen', { kind: 'chat-native-deliveries', fileIds: [image] }), event('turn/end'),
  ])), [{ revisionId: image }, { revisionId: next }, { revisionId: other }]);
});

test('older confirmed deliveries retain their revisions even if stdout claims they share a resource', () => {
  const fileIds = [randomUUID(), randomUUID()];
  const resource_id = randomUUID();
  const stdout = JSON.stringify({ artifacts: fileIds.map(revision_id => ({ resource_id, revision_id })) });
  const native = call('run_container', { kind: 'chat-native-deliveries', fileIds }, stdout);
  assert.deepEqual(compactedFiles(slice([event('turn/start'), ...native, event('turn/end')])),
    fileIds.map(revisionId => ({ revisionId })));
});

test('ignore read-only, unconfirmed, failed, unpaired and mismatched results', () => {
  const id = randomUUID();
  const meta = { kind: 'chat-native-deliveries', fileIds: [id], resourceByRevision: { [id]: randomUUID() } };
  const stdout = JSON.stringify({ artifacts: [{ title: 'FAKE', revision_id: id }] });
  const [pending, orphan] = call('run_container', meta, stdout);
  assert.deepEqual(compactedFiles(slice([event('turn/start'), pending, event('turn/end'), event('turn/start'), orphan,
    ...call('artifact_read', { kind: 'chat-artifact', artifact: { kind: 'document', id, revisionId: randomUUID() } }),
    ...call('artifact_edit', undefined, stdout), ...call('run_container', undefined, stdout),
    ...call('run_container', meta, stdout, true), ...call('run_python', meta, stdout),
    ...call('run_python', { ...meta, kind: 'chat-python-deliveries' }, stdout, true),
    ...call('imagegen', { kind: meta.kind, fileIds: [id] }, stdout, true),
    ...call('run_container', { ...meta, fileIds: [] }, stdout),
    ...call('run_container', { ...meta, resourceByRevision: { [id]: 'invalid' } }, stdout), event('turn/end'),
  ])), []);
});
