import assert from 'node:assert/strict';
import { test } from 'node:test';
import { describeTaskTarget } from '../src/ui/scheduled-target.ts';
import { ambientAssistantsPath, assistantNamesOf } from '../src/ui/ambient-assistants.ts';

const text = (message, values = {}) => message.en.replace(/\{(\w+)\}/g, (token, key) => String(values[key] ?? token));
const threadId = '3f2a9c41-7d5e-4b8a-9c21-2d4e6f8a0b13';

test('a task detail names the chat an occurrence runs in', () => {
  assert.deepEqual(describeTaskTarget({ kind: 'thread', threadId }, text),
    { text: 'Runs in an existing chat', threadId });
  assert.deepEqual(describeTaskTarget({ kind: 'ambient', assistantId: threadId }, text),
    { text: 'Runs in an Ambient assistant', assistantId: threadId, assistantName: '3f2a9c41',
      assistantHref: '#ambient/' + threadId });
});

test('an Ambient target names its assistant and stays distinct without a name lookup', () => {
  const other = 'aaaaaaaa-1111-4111-8111-111111111111';
  const named = describeTaskTarget({ kind: 'ambient', assistantId: threadId }, text, '  Work assistant  ');
  assert.equal(named.assistantName, 'Work assistant');
  assert.equal(named.assistantHref, '#ambient/' + threadId, 'the target link names the exact assistant');
  const unnamed = describeTaskTarget({ kind: 'ambient', assistantId: other }, text);
  assert.notEqual(named.assistantName, unnamed.assistantName, 'two assistants stay distinguishable by ID');
  assert.equal(unnamed.assistantId, other);
  assert.equal(unnamed.assistantHref, '#ambient/' + other);
});

test('the assistant list sits beside the Chat API on the same origin', () => {
  assert.equal(ambientAssistantsPath('/api/chat'), '/api/ambient/assistants');
  assert.equal(ambientAssistantsPath('/api/chat/'), '/api/ambient/assistants');
  assert.equal(ambientAssistantsPath('https://fairy.example/api/chat'), 'https://fairy.example/api/ambient/assistants');
});

test('assistant names are read from the Ambient list when it is reachable', () => {
  assert.deepEqual(assistantNamesOf({ assistants: [
    { id: 'a', name: ' Work ' }, { id: 'b', name: '   ' }, { id: 3, name: 'Bad' }, { name: 'No id' },
  ] }), { a: 'Work' });
  assert.deepEqual(assistantNamesOf(null), {});
  assert.deepEqual(assistantNamesOf({}), {});
});

test('a task detail names the new chat it will create and its filing', () => {
  assert.equal(describeTaskTarget({ kind: 'new_chat', title: 'Weekly brief', organization: 'project', collectionId: threadId }, text).text,
    'Runs in a new chat for every run: “Weekly brief”, in a project');
  assert.equal(describeTaskTarget({ kind: 'new_chat', title: 'Notes', organization: 'group', collectionId: threadId }, text).text,
    'Runs in a new chat for every run: “Notes”, in a group');
  assert.equal(describeTaskTarget({ kind: 'new_chat', title: 'Notes', organization: 'none', collectionId: null }, text).text,
    'Runs in a new chat for every run: “Notes”, not filed');
  assert.equal(describeTaskTarget({ kind: 'new_chat', title: '', organization: 'none', collectionId: null }, text).text,
    'Runs in a new chat for every run: “New chat”, not filed');
});

test('a task saved before targets existed runs in a new unfiled chat', () => {
  assert.deepEqual(describeTaskTarget(undefined, text), { text: 'Runs in a new chat for every run, not filed' });
});

test('two tasks filed in different projects or groups read apart once their names are read', () => {
  const other = 'bbbbbbbb-1111-4111-8111-111111111111';
  const task = { kind: 'new_chat', title: '周报', organization: 'project', collectionId: threadId };
  // Until the name is read, and for a task that names no collection, the kind alone is said.
  const generic = 'Runs in a new chat for every run: “周报”, in a project';
  assert.equal(describeTaskTarget(task, text).text, generic);
  assert.equal(describeTaskTarget({ ...task, collectionId: null }, text, undefined, { collectionName: 'Official' }).text, generic);
  const place = collectionName => describeTaskTarget(task, text, undefined, { collectionName }).text;
  assert.equal(place('Official project'), 'Runs in a new chat for every run: “周报”, in the project “Official project”');
  assert.equal(describeTaskTarget({ ...task, collectionId: other }, text, undefined, { collectionName: 'Internal project' }).text,
    'Runs in a new chat for every run: “周报”, in the project “Internal project”');
  assert.equal(describeTaskTarget({ ...task, organization: 'group' }, text, undefined, { collectionName: 'Team' }).text,
    'Runs in a new chat for every run: “周报”, in the group “Team”');
  // A collection that is gone, or a name that could not be read, leaves its ID so that two tasks stay apart.
  const missing = describeTaskTarget(task, text, undefined, { collectionName: null }).text;
  assert.equal(missing, 'Runs in a new chat for every run: “周报”, in a project · ' + threadId.slice(0, 8));
  assert.notEqual(missing, describeTaskTarget({ ...task, collectionId: other }, text, undefined, { collectionName: null }).text);
  assert.equal(describeTaskTarget({ ...task, organization: 'group' }, text, undefined, { collectionName: null }).text,
    'Runs in a new chat for every run: “周报”, in a group · ' + threadId.slice(0, 8));
});

test('a task that runs in an existing chat names it, or keeps its ID when the chat is gone', () => {
  const target = { kind: 'thread', threadId };
  assert.deepEqual(describeTaskTarget(target, text, undefined, { chatTitle: 'Weekly sync' }),
    { threadId, text: 'Runs in the existing chat “Weekly sync”' });
  assert.deepEqual(describeTaskTarget(target, text, undefined, { chatTitle: null }),
    { threadId, text: 'Runs in an existing chat · ' + threadId.slice(0, 8) });
});
