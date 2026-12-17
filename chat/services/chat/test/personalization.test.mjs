import assert from 'node:assert/strict';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { loadPersonalization, personalizationPrompt } from '../dist/host/personalization.mjs';

test('personalization preserves defaults and persists only valid changes', t => {
  const dir = mkdtempSync(join(tmpdir(), 'chat-personalization-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const path = join(dir, 'preferences.json');
  const settings = loadPersonalization(path);
  const before = settings.get();
  assert.equal(personalizationPrompt(before), '');
  settings.update({ tone: 'Candid', warmth: 'More' });
  settings.update({ visualization: 'Simple' });
  assert.throws(() => settings.update({ headers: 'Simple' }), { status: 400 });
  assert.throws(() => settings.update({ memory: 'Default' }), { status: 400 });
  assert.deepEqual(settings.get(), { ...before, tone: 'Candid', warmth: 'More', visualization: 'Simple' });
  assert.deepEqual(loadPersonalization(path).get(), settings.get());
  assert.match(personalizationPrompt(settings.get()), /plainspoken and direct/);
  assert.match(personalizationPrompt(settings.get()), /subtle humor and warmth/);
  assert.equal(before.visualization, 'Default');
});

test('custom instructions load with existing settings and are optional in the leading prompt', t => {
  const dir = mkdtempSync(join(tmpdir(), 'chat-custom-instructions-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const path = join(dir, 'preferences.json');
  writeFileSync(path, JSON.stringify({ visualization: 'Simple' }));
  const settings = loadPersonalization(path);
  assert.equal(settings.get().customInstructions, '');
  const text = 'Use Mandarin.\nStart with {{literal}}.';
  settings.update({ customInstructions: text });
  assert.throws(() => settings.update({ customInstructions: ['invalid'] }), { status: 400 });
  assert.throws(() => settings.update({ customInstructions: 'x'.repeat(4001) }), { status: 400 });
  const saved = loadPersonalization(path).get();
  assert.equal(saved.visualization, 'Simple');
  assert.equal(personalizationPrompt(saved), '## Custom Instructions\n\n' + text);
  assert.equal(personalizationPrompt(settings.update({ customInstructions: '' })), '');
});
