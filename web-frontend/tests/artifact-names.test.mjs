import test from 'node:test';
import assert from 'node:assert/strict';
import {documentName, documentStem, fileStem} from '../apps/web/src/artifact-names.ts';

test('a document is named as the Markdown file it is, whatever its stored title keeps', () => {
  assert.equal(documentName('Weekly plan'), 'Weekly plan.md');
  assert.equal(documentName('README.md'), 'README.md');
  assert.equal(documentName('Plan.MD'), 'Plan.MD');
  assert.equal(documentName('v1.2 plan'), 'v1.2 plan.md');
  assert.equal(documentName(''), '');
  assert.equal(documentStem('Weekly plan.md'), 'Weekly plan');
  assert.equal(documentStem('Weekly plan.MD'), 'Weekly plan');
  assert.equal(documentStem('Weekly plan'), 'Weekly plan');
  assert.equal(documentStem('.md'), '');
});

test('a file is named without its last extension, and a leading dot belongs to the name', () => {
  assert.equal(fileStem('notes.txt'), 'notes');
  assert.equal(fileStem('weekly.plan.md'), 'weekly.plan');
  assert.equal(fileStem('Makefile'), 'Makefile');
  assert.equal(fileStem('.env'), '.env');
});

