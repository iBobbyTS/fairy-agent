import assert from 'node:assert/strict';
import { test } from 'node:test';
import { closedFence, parseArtifactDirective } from '../src/ui/artifact-directive.ts';

const id = '6f1b0c9a-7d24-4f83-9a1e-5b2c8e0d4a37';

test('reads the artifact ID and open flag from a directive block', () => {
  assert.deepEqual(parseArtifactDirective('id: ' + id + '\nopen: true'), { id, open: true });
});

test('opens only when open is exactly true', () => {
  assert.deepEqual(parseArtifactDirective('id: ' + id), { id, open: false });
  assert.equal(parseArtifactDirective('id: ' + id + '\nopen: false').open, false);
  assert.equal(parseArtifactDirective('id: ' + id + '\nopen: yes').open, false);
  assert.equal(parseArtifactDirective('id: ' + id + '\nopen: TRUE').open, false);
  assert.equal(parseArtifactDirective('id: ' + id + '\nopen:').open, false);
});

test('requires a non-empty artifact ID', () => {
  assert.equal(parseArtifactDirective(''), undefined);
  assert.equal(parseArtifactDirective('open: true'), undefined);
  assert.equal(parseArtifactDirective('id:\nopen: true'), undefined);
  assert.equal(parseArtifactDirective('id:   \nopen: true'), undefined);
});

test('ignores unrelated keys and prose lines', () => {
  assert.deepEqual(parseArtifactDirective('# Launch notes\nrevision: v2\nid: ' + id + '\nnotes: see above\nopen: true'),
    { id, open: true });
});

test('tolerates surrounding whitespace and key case', () => {
  assert.deepEqual(parseArtifactDirective('  ID :  ' + id + '  \n\tOpen:\ttrue  '), { id, open: true });
});

test('tells a finished directive fence from a streaming one', () => {
  assert.equal(closedFence('```artifact\nid: ' + id + '\n```\n'), true);
  assert.equal(closedFence('```artifact\nid: ' + id + '\n```'), true);
  assert.equal(closedFence('```artifact\nid: ' + id), false);
  assert.equal(closedFence('```artifact\n'), false);
  assert.equal(closedFence('```artifact\nid: ' + id + '\n``'), false);
  assert.equal(closedFence('```artifact\nid: ' + id + '\n``` tail'), false);
  assert.equal(closedFence('~~~artifact\nid: ' + id + '\n~~~'), true);
  assert.equal(closedFence('````artifact\nid: ' + id + '\n```'), false);
});
