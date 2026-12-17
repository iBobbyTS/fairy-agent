import assert from 'node:assert/strict';
import { test } from 'node:test';
import {placeName} from '../apps/web/src/task-places.ts';

const words = {
  kind: 'filed in a project', named: 'filed in the project “{name}”', missing: 'filed in a project that cannot be found · {id}',
};
const read = (key, values = {}) => words[key].replace(/\{(\w+)\}/g, (token, name) => values[name] ?? token);

test('a destination shows its name, else the ID it keeps, else its kind alone until the name is read', () => {
  const id = 'b1b1b1b1-2222-4333-8444-555566667777';
  assert.equal(placeName(read, 'kind', 'named', 'missing', 'Apollo', id, 'name'), 'filed in the project “Apollo”');
  assert.equal(placeName(read, 'kind', 'named', 'missing', null, id, 'name'),
    'filed in a project that cannot be found · ' + id.slice(0, 8));
  // An ID that is short already is shown whole.
  assert.equal(placeName(read, 'kind', 'named', 'missing', null, 'project-9', 'name'), 'filed in a project that cannot be found · project-9');
  // A name that is not read yet is not a name that was not found.
  assert.equal(placeName(read, 'kind', 'named', 'missing', undefined, id, 'name'), 'filed in a project');
});
