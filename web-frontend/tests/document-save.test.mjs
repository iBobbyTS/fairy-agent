import assert from 'node:assert/strict';
import test from 'node:test';
import {DocumentSaves, SaveTimer} from '../apps/web/src/document-save.ts';

test('one clock saves after 3 idle seconds or 30 seconds of continuous input, then disarms', t => {
  t.mock.timers.enable({apis: ['setTimeout']});
  const timer = new SaveTimer();
  let count = 0;
  const input = () => timer.input(() => count++);
  const tick = ms => t.mock.timers.tick(ms);
  input(); tick(2999); input(); tick(2999);
  assert.equal(count, 0);
  tick(1); tick(30_000);
  assert.equal(count, 1);
  for (let i = 0; i < 15; i++) { input(); tick(2_000); }
  assert.equal(count, 2);
  input(); timer.cancel(); tick(30_000);
  assert.equal(count, 2);
});

const draft = text => ({title: 'Plan', text});

test('a lost create receipt is replayed before subsequent autosaves, without changing the operation', () => {
  const saves = new DocumentSaves();
  saves.enqueue(draft('One'), false);
  const create = saves.next();
  saves.enqueue(draft('Two'), false);
  saves.enqueue(draft('Three'), false);
  assert.deepEqual(saves.next(), create);
  const saved = draft('One');
  assert.deepEqual(saves.accept(saved, draft('Three')), draft('Three'));
  const update = saves.next(saved);
  assert.equal(update.text, 'Three');
  assert.equal(update.request.editSessionId, create.request.editSessionId);
  assert.notEqual(update.request.operationId, create.request.operationId);
  saves.accept(update, draft('Three'));
  assert.equal(saves.next(update), undefined);
});

test('a queued explicit boundary and subsequent input both inherit the merged title and text', () => {
  const saves = new DocumentSaves();
  saves.enqueue(draft('One'), false);
  const first = saves.next();
  saves.enqueue(draft('Two'), true);
  saves.enqueue(draft('Three'), false);
  const reply = {title: 'Team', text: 'Added by Chat\nOne'};
  const live = saves.accept(reply, draft('Three'));
  assert.deepEqual(live, {title: 'Team', text: 'Added by Chat\nThree'});
  const end = saves.next(reply);
  assert.equal(end.text, 'Added by Chat\nTwo');
  assert.equal(end.title, 'Team');
  assert.equal(end.request.saveKind, 'explicit');
  assert.equal(first.request.editSessionId, end.request.editSessionId);
  saves.accept(end, live);
  const after = saves.next(end);
  assert.equal(after.text, live.text);
  assert.notEqual(after.request.editSessionId, end.request.editSessionId);
});

test('ending the in-flight draft or the current saved version never resubmits it', () => {
  const saves = new DocumentSaves();
  saves.enqueue(draft('One'), false);
  const first = saves.next();
  saves.enqueue(draft('One'), true);
  assert.equal(first.request.saveKind, 'auto');
  saves.accept(first, draft('Two'));
  assert.equal(saves.next(first), undefined);
  saves.enqueue(draft('Two'), false);
  const second = saves.next(first);
  assert.notEqual(second.request.editSessionId, first.request.editSessionId);
  saves.accept(second, draft('Two'));
  saves.endVersion();
  saves.endVersion();
  assert.equal(saves.next(second), undefined);
  saves.enqueue(draft('Three'), false);
  assert.notEqual(saves.next(second).request.editSessionId, second.request.editSessionId);
});

test('conflicting human edits during a save do not overwrite newer typing', () => {
  const saves = new DocumentSaves();
  saves.enqueue(draft('One\nTwo'), false);
  saves.next();
  const live = draft('One\nMine');
  assert.equal(saves.accept({...draft('One\nTheirs'), concurrentHuman: true}, live), undefined);
  assert.equal(live.text, 'One\nMine');
});

test('divergent human title changes conflict without replacing the local name', () => {
  const saves = new DocumentSaves();
  saves.enqueue(draft('Body'), false);
  saves.next();
  const live = {title: 'Mine', text: 'Body'};
  assert.equal(saves.accept({title: 'Theirs', text: 'Body', concurrentHuman: true}, live), undefined);
  assert.equal(live.title, 'Mine');
});
